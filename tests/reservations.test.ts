import { describe, expect, test } from "bun:test";
import { memoryStore } from "./memory.ts";
import {
  confirmCapacity,
  confirmDomain,
  configureCapacityPool,
  normalizeHostname,
  pinCapacity,
  pinDomain,
  releaseCapacity,
  releaseDomain,
  reserveCapacity,
  reserveDomain,
  type ReservationOwner,
} from "../src/core/reservations.ts";
import type { Problem } from "../src/core/problem.ts";

const ownerA: ReservationOwner = { organization: "org-a", operationId: "op-0001", generation: 1 };
const ownerB: ReservationOwner = { organization: "org-b", operationId: "op-0002", generation: 1 };
const requestA = "request-domain-0001";
const requestB = "request-domain-0002";

function expectProblem(promise: Promise<unknown>, status: number, code: string) {
  return expect(promise).rejects.toMatchObject({ status, code } satisfies Partial<Problem>);
}

describe("cross-organization reservations", () => {
  test("normalizes valid DNS names and rejects non-hostname input", () => {
    expect(normalizeHostname("API.Example.NET.")).toBe("api.example.net");
    for (const name of [
      "example",
      "*.example.net",
      "https://example.net",
      "example.net:443",
      "example..net",
      "example.net..",
      "192.0.2.1",
      "例.example",
      "-bad.example",
      "a".repeat(64) + ".example",
    ]) {
      expect(() => normalizeHostname(name)).toThrow();
    }
  });

  test("serializes one hostname across organizations and makes request retries tuple-stable", async () => {
    const store = memoryStore();
    const first = await reserveDomain(store, "API.Example.NET.", requestA, ownerA);
    expect(first.hostname).toBe("api.example.net");
    expect(first.state).toBe("provisional");
    expect(await reserveDomain(store, "api.example.net", requestA, ownerA)).toEqual(first);
    await expectProblem(
      reserveDomain(store, "api.example.net", requestA, ownerB),
      409,
      "idempotency-conflict",
    );
    await expectProblem(
      reserveDomain(store, "api.example.net", requestB, ownerB),
      409,
      "dependency-conflict",
    );

    const pinned = await pinDomain(store, "api.example.net", requestA, ownerA);
    expect(pinned.state).toBe("pinned");
    const confirmed = await confirmDomain(store, "api.example.net", requestA, ownerA);
    expect(confirmed.state).toBe("confirmed");
    await expectProblem(
      releaseDomain(store, "api.example.net", requestA, ownerA, {
        kind: "not-accepted",
        ...ownerA,
      }),
      409,
      "dependency-conflict",
    );
    const released = await releaseDomain(store, "api.example.net", requestA, ownerA, {
      kind: "fenced-retired",
      ...ownerA,
    });
    expect(released.state).toBe("released");
    const next = await reserveDomain(store, "api.example.net", requestB, ownerB);
    expect(next.owner).toEqual(ownerB);
    expect(
      (
        await releaseDomain(store, "api.example.net", requestA, ownerA, {
          kind: "fenced-retired",
          ...ownerA,
        })
      ).state,
    ).toBe("released");
    expect((await reserveDomain(store, "api.example.net", requestB, ownerB)).state).toBe(
      "provisional",
    );
  });

  test("does not free an uncertain domain reservation by age or by an unaccepted proof after pin", async () => {
    const store = memoryStore();
    await reserveDomain(store, "jobs.example.net", requestA, ownerA);
    await pinDomain(store, "jobs.example.net", requestA, ownerA);
    await expectProblem(
      releaseDomain(store, "jobs.example.net", requestA, ownerA, {
        kind: "not-accepted",
        ...ownerA,
      }),
      409,
      "dependency-conflict",
    );
    await expectProblem(
      reserveDomain(store, "jobs.example.net", requestB, ownerB),
      409,
      "dependency-conflict",
    );
  });

  test("atomically reserves the final capacity slot and makes capacity retries idempotent", async () => {
    const store = memoryStore();
    await configureCapacityPool(store, "workers-west", 3);
    const outcomes = await Promise.allSettled([
      reserveCapacity(store, "workers-west", "request-capacity-001", ownerA, 3),
      reserveCapacity(store, "workers-west", "request-capacity-002", ownerB, 3),
    ]);
    expect(outcomes.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter(({ status }) => status === "rejected")).toHaveLength(1);
    const winnerId =
      outcomes[0]?.status === "fulfilled" ? "request-capacity-001" : "request-capacity-002";
    const winner = outcomes[0]?.status === "fulfilled" ? ownerA : ownerB;
    const first = await reserveCapacity(store, "workers-west", winnerId, winner, 3);
    expect(first.state).toBe("provisional");
    await reserveCapacity(store, "workers-west", winnerId, winner, 3);
    await expectProblem(
      reserveCapacity(store, "workers-west", winnerId, winner, 2),
      409,
      "idempotency-conflict",
    );
    await expectProblem(
      configureCapacityPool(store, "workers-west", 2),
      409,
      "dependency-conflict",
    );

    await pinCapacity(store, "workers-west", winnerId, winner);
    await expectProblem(
      releaseCapacity(store, "workers-west", winnerId, winner, { kind: "not-accepted", ...winner }),
      409,
      "dependency-conflict",
    );
    await releaseCapacity(store, "workers-west", winnerId, winner, {
      kind: "fenced-retired",
      ...winner,
    });
    await configureCapacityPool(store, "workers-west", 3);
    const nextId = "request-capacity-003";
    await reserveCapacity(store, "workers-west", nextId, ownerB, 3);
    await releaseCapacity(store, "workers-west", winnerId, winner, {
      kind: "fenced-retired",
      ...winner,
    });
    await expectProblem(
      reserveCapacity(store, "workers-west", "request-capacity-004", ownerA, 1),
      429,
      "rate-limited",
    );
    await pinCapacity(store, "workers-west", nextId, ownerB);
    expect(await confirmCapacity(store, "workers-west", nextId, ownerB)).toMatchObject({
      state: "confirmed",
      units: 3,
    });
  });

  test("releases a provisional capacity reservation only with matching not-accepted proof", async () => {
    const store = memoryStore();
    await configureCapacityPool(store, "db-nodes", 2);
    const id = "request-capacity-101";
    await reserveCapacity(store, "db-nodes", id, ownerA, 2);
    await expectProblem(
      releaseCapacity(store, "db-nodes", id, ownerB, { kind: "not-accepted", ...ownerB }),
      409,
      "idempotency-conflict",
    );
    expect(
      (await releaseCapacity(store, "db-nodes", id, ownerA, { kind: "not-accepted", ...ownerA }))
        .state,
    ).toBe("released");
    await reserveCapacity(store, "db-nodes", "request-capacity-102", ownerB, 2);
  });
});
