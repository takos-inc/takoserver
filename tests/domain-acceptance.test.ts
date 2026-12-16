import { describe, expect, test } from "bun:test";
import { Host } from "../src/core/host.ts";
import { HostKeys } from "../src/core/keys.ts";
import type { Form, Mutation } from "../src/core/model.ts";
import { Problem } from "../src/core/problem.ts";
import { normalizeHostname, releaseDomain, reserveDomain } from "../src/core/reservations.ts";
import type { Store } from "../src/storage/transaction.ts";
import { get } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const formUrl = "https://edge.forms.takoform.com/forms/WorkerCustomDomain/1.0.0/";
const form = (reject?: () => boolean): Form => ({
  form: formUrl,
  listed: true,
  update: true,
  privateInputs: false,
  interfaces: [],
  validate(spec) {
    if (typeof spec.hostname !== "string" || Object.keys(spec).length !== 1)
      throw new Problem(422, "invalid-spec");
    return { spec: { hostname: normalizeHostname(spec.hostname) }, references: [] };
  },
  *admit() {
    yield* get("test", "noop");
    if (reject?.()) throw new Problem(409, "dependency-conflict");
  },
});
const request = (name: string, hostname: string): Mutation => ({
  action: "create",
  body: { form: formUrl, name, spec: { hostname } },
});
const key = (name: string) => `domain-test-${name}-0000001`;
async function fixture(
  organization: string,
  store: Store,
  reservations: Store,
  suppliedForm = form(),
  clock: () => number = Date.now,
) {
  const keys = await HostKeys.fromBytes(new Uint8Array(32).fill(14), new Uint8Array(32).fill(15));
  const principal = { organization, actor: "test", sessionId: null };
  const host = new Host({
    store,
    domainReservations: reservations,
    keys,
    forms: [suppliedForm],
    capacity: 10,
    clock,
    authorize: function* () {
      yield* get("test", "noop");
      return { write: true, billing: false };
    },
  });
  return { host, principal };
}

describe("durable custom-domain admission", () => {
  test("reserves normalized hostname before acceptance and replays exact operation", async () => {
    const store = memoryStore(),
      reservations = memoryStore();
    const a = await fixture("org-a", store, reservations);
    const b = await fixture("org-b", store, reservations);
    const input = request("first", "API.Example.NET.");
    const first = await a.host.mutate(a.principal, key("first"), input);
    expect(first.status).toBe(202);
    expect(await a.host.mutate(a.principal, key("first"), input)).toEqual(first);
    await expect(
      b.host.mutate(b.principal, key("other"), request("other", "api.example.net")),
    ).rejects.toMatchObject({ status: 409, code: "dependency-conflict", operationId: undefined });
    expect(
      (await a.host.read(a.principal, first.status === 204 ? "" : first.body.resourceUid)).spec,
    ).toEqual({ hostname: "api.example.net" });
  });

  test("response loss after commit resolves from receipt without a second UID", async () => {
    const backing = memoryStore(),
      reservations = memoryStore();
    let disconnect = true;
    const lossy: Store = {
      async transact(org, run) {
        const value = await backing.transact(org, run);
        if (
          disconnect &&
          typeof value === "object" &&
          value !== null &&
          "status" in value &&
          value.status === 202
        ) {
          disconnect = false;
          throw new Error("response lost after commit");
        }
        return value;
      },
    };
    const a = await fixture("org-a", lossy, reservations);
    const input = request("first", "api.example.net");
    const result = await a.host.mutate(a.principal, key("lost"), input);
    expect(result.status).toBe(202);
    expect(await a.host.mutate(a.principal, key("lost"), input)).toEqual(result);
  });

  test("rejected acceptance releases only its provisional claim", async () => {
    const store = memoryStore(),
      reservations = memoryStore();
    let reject = true;
    const a = await fixture(
      "org-a",
      store,
      reservations,
      form(() => {
        const value = reject;
        reject = false;
        return value;
      }),
    );
    const b = await fixture("org-b", store, reservations);
    await expect(
      a.host.mutate(a.principal, key("reject"), request("first", "api.example.net")),
    ).rejects.toMatchObject({ status: 409, code: "dependency-conflict" });
    const second = await b.host.mutate(
      b.principal,
      key("second"),
      request("second", "api.example.net"),
    );
    expect(second.status).toBe(202);
    await expect(
      a.host.mutate(a.principal, key("reject"), request("first", "api.example.net")),
    ).rejects.toMatchObject({ status: 409, code: "dependency-conflict" });
  });

  test("maintenance fences an abandoned preaccept intent and frees its hostname", async () => {
    const store = memoryStore(),
      backing = memoryStore();
    let now = 1_000;
    let disconnect = true;
    const reservations: Store = {
      async transact(owner, run) {
        const value = await backing.transact(owner, run);
        if (
          disconnect &&
          typeof value === "object" &&
          value !== null &&
          "state" in value &&
          value.state === "provisional"
        ) {
          disconnect = false;
          throw new Error("reservation response lost");
        }
        return value;
      },
    };
    const a = await fixture("org-a", store, reservations, form(), () => now);
    await expect(
      a.host.mutate(a.principal, key("crash"), request("first", "api.example.net")),
    ).rejects.toThrow();
    expect(await a.host.nextMaintenance("org-a")).toBe(61_000);
    now += 61_000;
    expect((await a.host.maintain("org-a")).more).toBe(false);
    const b = await fixture("org-b", store, backing);
    expect(
      (await b.host.mutate(b.principal, key("after"), request("second", "api.example.net"))).status,
    ).toBe(202);
  });

  test("a released tombstone blocks a late stale reserve", async () => {
    const reservations = memoryStore();
    const owner = { organization: "org-a", operationId: "op_late_000000001", generation: 1 };
    await releaseDomain(reservations, "api.example.net", owner.operationId, owner, {
      kind: "not-accepted",
      ...owner,
    });
    expect(
      (await reserveDomain(reservations, "api.example.net", owner.operationId, owner)).state,
    ).toBe("released");
    expect(
      (
        await reserveDomain(reservations, "api.example.net", "op_fresh_0000001", {
          organization: "org-b",
          operationId: "op_fresh_0000001",
          generation: 1,
        })
      ).state,
    ).toBe("provisional");
  });

  test("same-key concurrent calls retain one operation through takeover", async () => {
    const store = memoryStore(),
      backing = memoryStore();
    const reserved = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let firstReserve = true;
    const reservations: Store = {
      async transact(owner, run) {
        const value = await backing.transact(owner, run);
        if (
          firstReserve &&
          typeof value === "object" &&
          value !== null &&
          "state" in value &&
          value.state === "provisional"
        ) {
          firstReserve = false;
          reserved.resolve();
          await release.promise;
        }
        return value;
      },
    };
    const a = await fixture("org-a", store, reservations);
    const input = request("first", "api.example.net");
    const pending = a.host.mutate(a.principal, key("race"), input);
    // Start takeover only after the first call has reserved the hostname.
    // A single microtask yield cannot order asynchronous digest operations.
    await Promise.race([
      reserved.promise,
      pending.then(() => {
        throw new Error("first call never paused at its provisional claim");
      }),
    ]);
    const second = await a.host
      .mutate(a.principal, key("race"), input)
      .finally(() => release.resolve());
    expect(await pending).toEqual(second);
  });

  test("effect-free failure reacquires on recovery PUT without changing UID or generation on conflict", async () => {
    const store = memoryStore(),
      reservations = memoryStore();
    const a = await fixture("org-a", store, reservations);
    const b = await fixture("org-b", store, reservations);
    const initial = await a.host.mutate(
      a.principal,
      key("initial"),
      request("first", "api.example.net"),
    );
    if (initial.status === 204) throw new Error("expected operation");
    const { id, resourceUid: uid } = initial.body;
    await a.host.dispatch("org-a", id, {
      async execute() {
        return { status: "failed", effect: "none", fenced: true, code: "dns_verification_failed" };
      },
      async reconcile() {
        return { status: "unknown" };
      },
      async observe() {
        throw new Error("unused");
      },
    });
    const failed = await a.host.operation(a.principal, id);
    expect(failed).toMatchObject({ status: "failed", effect: "none" });
    const acceptedElsewhere = await b.host.mutate(
      b.principal,
      key("other"),
      request("second", "api.example.net"),
    );
    expect(acceptedElsewhere.status).toBe(202);
    const update: Mutation = {
      action: "update",
      uid,
      generation: 1,
      body: { spec: { hostname: "API.EXAMPLE.NET." } },
    };
    await expect(a.host.mutate(a.principal, key("recovery"), update)).rejects.toMatchObject({
      status: 409,
      code: "dependency-conflict",
    });
    expect(await a.host.read(a.principal, uid)).toMatchObject({
      uid,
      generation: 1,
      phase: "error",
    });
    expect(
      await a.host.mutate(a.principal, key("initial"), request("first", "api.example.net")),
    ).toMatchObject({ status: 200, body: { id, resourceUid: uid, effect: "none" } });
    const deletion = await a.host.mutate(a.principal, key("delete-after-none"), {
      action: "delete",
      uid,
      generation: 1,
    });
    if (deletion.status === 204) throw new Error("expected operation");
    await a.host.dispatch("org-a", deletion.body.id, {
      async execute() {
        return {
          status: "succeeded",
          observation: {
            observed: {},
            output: {},
            observedAt: new Date().toISOString(),
          },
        };
      },
      async reconcile() {
        return { status: "unknown" };
      },
      async observe() {
        throw new Error("unused");
      },
    });
    expect(await a.host.operation(a.principal, deletion.body.id)).toMatchObject({
      status: "succeeded",
    });
    const c = await fixture("org-c", store, reservations);
    await expect(
      c.host.mutate(c.principal, key("third"), request("third", "api.example.net")),
    ).rejects.toMatchObject({ status: 409, code: "dependency-conflict" });
  });

  test("DELETE settlement retains occupancy until a failed global release is retried", async () => {
    const store = memoryStore(),
      backing = memoryStore();
    let now = 1_000;
    let failRelease = false;
    const reservations: Store = {
      async transact(owner, run) {
        if (failRelease) {
          failRelease = false;
          throw new Error("global store unavailable");
        }
        return backing.transact(owner, run);
      },
    };
    const a = await fixture("org-a", store, reservations, form(), () => now);
    const b = await fixture("org-b", store, reservations, form(), () => now);
    const created = await a.host.mutate(
      a.principal,
      key("delete-create"),
      request("first", "api.example.net"),
    );
    if (created.status === 204) throw new Error("expected operation");
    const uid = created.body.resourceUid;
    const target = {
      async execute() {
        return {
          status: "succeeded" as const,
          observation: {
            observed: {},
            output: {},
            observedAt: new Date(now).toISOString(),
          },
        };
      },
      async reconcile() {
        return { status: "unknown" as const };
      },
      async observe() {
        throw new Error("unused");
      },
    };
    await a.host.dispatch("org-a", created.body.id, target);
    const deletion = await a.host.mutate(a.principal, key("delete"), {
      action: "delete",
      uid,
      generation: 1,
    });
    if (deletion.status === 204) throw new Error("expected operation");
    failRelease = true;
    await a.host.dispatch("org-a", deletion.body.id, target);
    expect(await a.host.operation(a.principal, deletion.body.id)).toMatchObject({
      status: "succeeded",
      action: "delete",
    });
    await expect(
      b.host.mutate(b.principal, key("blocked"), request("other", "api.example.net")),
    ).rejects.toMatchObject({ status: 409, code: "dependency-conflict" });
    expect(await a.host.nextMaintenance("org-a")).toBe(61_000);
    now += 61_000;
    await a.host.maintain("org-a");
    expect(
      (await b.host.mutate(b.principal, key("accepted"), request("other", "api.example.net")))
        .status,
    ).toBe(202);
  });

  test("target retirement cannot free occupancy before organization settlement commits", async () => {
    const backing = memoryStore(),
      reservations = memoryStore();
    let failSettlement = false;
    const store: Store = {
      async transact(org, run) {
        if (failSettlement) {
          failSettlement = false;
          throw new Error("organization settlement unavailable");
        }
        return backing.transact(org, run);
      },
    };
    const a = await fixture("org-a", store, reservations);
    const b = await fixture("org-b", store, reservations);
    const created = await a.host.mutate(
      a.principal,
      key("retire-create"),
      request("first", "api.example.net"),
    );
    if (created.status === 204) throw new Error("expected operation");
    const target = {
      async execute(job: { action: string }) {
        if (job.action === "delete") failSettlement = true;
        return {
          status: "succeeded" as const,
          observation: {
            observed: {},
            output: {},
            observedAt: new Date().toISOString(),
          },
        };
      },
      async reconcile() {
        return {
          status: "succeeded" as const,
          observation: {
            observed: {},
            output: {},
            observedAt: new Date().toISOString(),
          },
        };
      },
      async observe() {
        throw new Error("unused");
      },
    };
    await a.host.dispatch("org-a", created.body.id, target);
    const deletion = await a.host.mutate(a.principal, key("retire"), {
      action: "delete",
      uid: created.body.resourceUid,
      generation: 1,
    });
    if (deletion.status === 204) throw new Error("expected operation");
    await expect(a.host.dispatch("org-a", deletion.body.id, target)).rejects.toThrow();
    await expect(
      b.host.mutate(b.principal, key("premature"), request("other", "api.example.net")),
    ).rejects.toMatchObject({ status: 409, code: "dependency-conflict" });
    expect(await a.host.operation(a.principal, deletion.body.id)).toMatchObject({
      status: "pending",
    });
    await a.host.dispatch("org-a", deletion.body.id, target);
    expect(await a.host.operation(a.principal, deletion.body.id)).toMatchObject({
      status: "succeeded",
    });
    expect(
      (await b.host.mutate(b.principal, key("after-retire"), request("other", "api.example.net")))
        .status,
    ).toBe(202);
  });

  test("duplicate terminal dispatch and old CREATE replay cannot disturb a new owner", async () => {
    const store = memoryStore(),
      reservations = memoryStore();
    let now = Date.parse("2026-12-12T00:00:00.000Z");
    const a = await fixture("org-a", store, reservations, form(), () => now);
    const b = await fixture("org-b", store, reservations);
    const c = await fixture("org-c", store, reservations);
    const input = request("first", "api.example.net");
    const created = await a.host.mutate(a.principal, key("duplicate-create"), input);
    if (created.status === 204) throw new Error("expected operation");
    const success = () => ({
      status: "succeeded" as const,
      observation: {
        observed: {},
        output: {},
        observedAt: new Date(now).toISOString(),
      },
    });
    await a.host.dispatch("org-a", created.body.id, {
      async execute() {
        return success();
      },
      async reconcile() {
        return success();
      },
      async observe() {
        throw new Error("unused");
      },
    });
    const deletion = await a.host.mutate(a.principal, key("duplicate-delete"), {
      action: "delete",
      uid: created.body.resourceUid,
      generation: 1,
    });
    if (deletion.status === 204) throw new Error("expected operation");
    let beganFirst!: () => void, beganSecond!: () => void;
    let finishFirst!: () => void, finishSecond!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      beganFirst = resolve;
    });
    const secondStarted = new Promise<void>((resolve) => {
      beganSecond = resolve;
    });
    const firstGate = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    const secondGate = new Promise<void>((resolve) => {
      finishSecond = resolve;
    });
    const target = {
      async execute() {
        beganFirst();
        await firstGate;
        return success();
      },
      async reconcile() {
        beganSecond();
        await secondGate;
        return success();
      },
      async observe() {
        throw new Error("unused");
      },
    };
    const first = a.host.dispatch("org-a", deletion.body.id, target);
    await firstStarted;
    expect(await a.host.dispatch("org-a", deletion.body.id, target)).toBeUndefined();
    now += 30_000;
    const duplicate = a.host.dispatch("org-a", deletion.body.id, target);
    await secondStarted;
    finishFirst();
    await first;
    expect(
      (await b.host.mutate(b.principal, key("new-owner"), request("new", "api.example.net")))
        .status,
    ).toBe(202);
    finishSecond();
    await duplicate;
    expect(await a.host.mutate(a.principal, key("duplicate-create"), input)).toMatchObject({
      status: 200,
      body: { id: created.body.id },
    });
    await expect(
      c.host.mutate(c.principal, key("third-owner"), request("third", "api.example.net")),
    ).rejects.toMatchObject({ status: 409, code: "dependency-conflict" });
  });

  test("a foreign mutation cannot accept with an active domain admission key", async () => {
    const store = memoryStore(),
      global = memoryStore();
    let loseReserve = true;
    const lossy: Store = {
      async transact(owner, run) {
        const value = await global.transact(owner, run);
        if (
          loseReserve &&
          typeof value === "object" &&
          value !== null &&
          "state" in value &&
          value.state === "provisional"
        ) {
          loseReserve = false;
          throw new Error("lost reserve response");
        }
        return value;
      },
    };
    const a = await fixture("org-a", store, lossy);
    const sharedKey = key("foreign");
    await expect(
      a.host.mutate(a.principal, sharedKey, request("domain", "api.example.net")),
    ).rejects.toThrow();
    const keys = await HostKeys.fromBytes(new Uint8Array(32).fill(14), new Uint8Array(32).fill(15));
    const foreign = new Host({
      store,
      keys,
      capacity: 10,
      forms: [
        {
          form: "https://fixtures.example/foreign/1.0.0/",
          listed: true,
          update: false,
          privateInputs: false,
          interfaces: [],
          validate(spec) {
            return { spec, references: [] };
          },
        },
      ],
      authorize: function* () {
        yield* get("test", "noop");
        return { write: true, billing: false };
      },
    });
    await expect(
      foreign.mutate(a.principal, sharedKey, {
        action: "create",
        body: { form: "https://fixtures.example/foreign/1.0.0/", name: "foreign", spec: {} },
      }),
    ).rejects.toMatchObject({ status: 409, code: "idempotency-conflict" });
    await expect(
      reserveDomain(global, "api.example.net", "op_foreign_0000001", {
        organization: "org-b",
        operationId: "op_foreign_0000001",
        generation: 1,
      }),
    ).rejects.toMatchObject({ status: 409, code: "dependency-conflict" });
  });

  test("an earlier partial effect remains occupied after a later none failure", async () => {
    const store = memoryStore(),
      reservations = memoryStore();
    const a = await fixture("org-a", store, reservations);
    const b = await fixture("org-b", store, reservations);
    const created = await a.host.mutate(
      a.principal,
      key("partial-create"),
      request("first", "api.example.net"),
    );
    if (created.status === 204) throw new Error("expected operation");
    const uid = created.body.resourceUid;
    const target = {
      async execute(job: { action: string; generation: number }) {
        if (job.action === "delete")
          return {
            status: "succeeded" as const,
            observation: {
              observed: {},
              output: {},
              observedAt: new Date().toISOString(),
            },
          };
        return job.generation === 1
          ? { status: "failed" as const, effect: "partial" as const, fenced: true as const }
          : { status: "failed" as const, effect: "none" as const, fenced: true as const };
      },
      async reconcile() {
        return { status: "unknown" as const };
      },
      async observe() {
        throw new Error("unused");
      },
    };
    await a.host.dispatch("org-a", created.body.id, target);
    const recovery = await a.host.mutate(a.principal, key("partial-recovery"), {
      action: "update",
      uid,
      generation: 1,
      body: { spec: { hostname: "api.example.net" } },
    });
    if (recovery.status === 204) throw new Error("expected operation");
    await a.host.dispatch("org-a", recovery.body.id, target);
    await expect(
      b.host.mutate(b.principal, key("partial-blocked"), request("other", "api.example.net")),
    ).rejects.toMatchObject({ status: 409, code: "dependency-conflict" });
    const retry = await a.host.mutate(a.principal, key("partial-retry"), {
      action: "update",
      uid,
      generation: 2,
      body: { spec: { hostname: "api.example.net" } },
    });
    if (retry.status === 204) throw new Error("expected operation");
    await a.host.dispatch("org-a", retry.body.id, target);
    const deletion = await a.host.mutate(a.principal, key("partial-delete"), {
      action: "delete",
      uid,
      generation: 3,
    });
    if (deletion.status === 204) throw new Error("expected operation");
    await a.host.dispatch("org-a", deletion.body.id, target);
    expect(
      (
        await b.host.mutate(
          b.principal,
          key("partial-after-delete"),
          request("other", "api.example.net"),
        )
      ).status,
    ).toBe(202);
  });
});
