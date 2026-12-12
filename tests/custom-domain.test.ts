import { describe, expect, test } from "bun:test";
import { releaseDomain, reserveDomain } from "../src/core/reservations.ts";
import type { Job, Resource } from "../src/core/model.ts";
import {
  createCustomDomainTarget,
  CustomDomainFailure,
  validDomainObserved,
  validateWorkerCustomDomainSpec,
  workerCustomDomainForm,
  WORKER_CUSTOM_DOMAIN_FORM,
  type CustomDomainAuthority,
  type DomainObserved,
} from "../src/edge/custom-domain.ts";
import { memoryStore } from "./memory.ts";

const spec = { hostname: "Api.Example.NET.", worker: { resourceUid: "worker" } };
const normalized = { hostname: "api.example.net", worker: { resourceUid: "worker" } };
const job = (
  operationId: string,
  generation = 1,
  action: Job["action"] = "create",
  organization = "org",
): Job => ({
  organization,
  resourceUid: "domain",
  operationId,
  generation,
  action,
  form: WORKER_CUSTOM_DOMAIN_FORM,
  spec: normalized,
});
const healthy = { dnsControlVerified: true, tlsReady: true, activeDeploymentRouteReady: true };
function fixture() {
  const store = memoryStore();
  const calls: string[] = [];
  let observed: DomainObserved | null = null;
  let verified = true;
  let deployment: Awaited<ReturnType<CustomDomainAuthority["httpDeployment"]>> = "ready";
  let failAt: "tls" | "route" | "route-partial" | "retire" | null = null;
  let fenced = true;
  const authority: CustomDomainAuthority = {
    async httpDeployment() {
      calls.push("deployment");
      return deployment;
    },
    async verifyDns() {
      calls.push("dns");
      return { verified };
    },
    async ensureTls() {
      calls.push("tls");
      if (failAt === "tls") throw new CustomDomainFailure("tls_unavailable", "none", true);
      observed = { dnsControlVerified: true, tlsReady: true, activeDeploymentRouteReady: false };
    },
    async ensureRoute() {
      calls.push("route");
      if (failAt === "route") throw new Error("lost response");
      if (failAt === "route-partial")
        throw new CustomDomainFailure("route_unavailable", "partial", true);
      observed = healthy;
    },
    async observe() {
      calls.push("observe");
      return observed;
    },
    async retire() {
      calls.push("retire");
      if (failAt === "retire") throw new Error("lost retirement response");
      observed = { dnsControlVerified: false, tlsReady: false, activeDeploymentRouteReady: false };
    },
    async fence() {
      calls.push("fence");
      return fenced;
    },
  };
  const target = createCustomDomainTarget({
    store,
    reservationStore: store,
    partition: "selector",
    authority,
    now: () => 1000,
  });
  return {
    store,
    calls,
    target,
    setVerified(v: boolean) {
      verified = v;
    },
    setObserved(v: DomainObserved | null) {
      observed = v;
    },
    setDeployment(v: typeof deployment) {
      deployment = v;
    },
    setFail(v: typeof failAt) {
      failAt = v;
    },
    setFenced(v: boolean) {
      fenced = v;
    },
  };
}

describe("WorkerCustomDomain 1.0.0", () => {
  test("hidden strict Form and canonical hostname with immutable worker", () => {
    expect(workerCustomDomainForm.listed).toBe(false);
    expect(validateWorkerCustomDomainSpec(spec, [], null).spec).toEqual(normalized);
    expect(validateWorkerCustomDomainSpec(spec, [], normalized).spec).toEqual(normalized);
    expect(workerCustomDomainForm.validate(spec, [], null).initialOutput).toEqual({
      hostname: "api.example.net",
      url: "https://api.example.net/",
    });
    for (const bad of [
      "example",
      "a..example.net",
      "*.example.net",
      "https://example.net",
      "example.net:443",
      "example.net..",
      "bücher.example",
      "1.2.3.4",
      "-a.example",
      "a-.example",
      "a".repeat(64) + ".example",
    ]) {
      expect(() => validateWorkerCustomDomainSpec({ ...spec, hostname: bad }, [], null)).toThrow();
    }
    expect(() => validateWorkerCustomDomainSpec({ ...spec, extra: true }, [], null)).toThrow();
    expect(() =>
      validateWorkerCustomDomainSpec(
        { ...spec, worker: { resourceUid: "worker", extra: true } },
        [],
        null,
      ),
    ).toThrow();
    expect(() => validateWorkerCustomDomainSpec(spec, ["secret"], null)).toThrow();
    expect(() =>
      validateWorkerCustomDomainSpec({ ...spec, worker: { resourceUid: "other" } }, [], normalized),
    ).toThrow();
  });

  test("closed, ordered DNS observations", () => {
    const records = [
      { type: "CNAME", name: "api.example.net", value: "ingress.example.net" },
      { type: "TXT", name: "_verify.api.example.net", value: "proof" },
    ];
    expect(validDomainObserved({ ...healthy, requiredDnsRecords: records })).toBe(true);
    expect(validDomainObserved({ requiredDnsRecords: [] })).toBe(false);
    expect(validDomainObserved({ requiredDnsRecords: [...records].reverse() })).toBe(false);
    expect(validDomainObserved({ requiredDnsRecords: [records[0], records[0]] })).toBe(false);
    expect(validDomainObserved({ requiredDnsRecords: [{ ...records[0], extra: 1 }] })).toBe(false);
    expect(
      validDomainObserved({
        requiredDnsRecords: [{ type: "TXT", name: "_.example.net", value: "x" }],
      }),
    ).toBe(false);
    expect(
      validDomainObserved({
        requiredDnsRecords: [{ type: "TXT", name: "_verify.example.net", value: "\u0000" }],
      }),
    ).toBe(false);
  });

  test("verifies control before TLS and route; replays and retires only attachment", async () => {
    const f = fixture();
    const create = job("op_create_12345678");
    const result = await f.target.execute(create, {});
    expect(result.status).toBe("succeeded");
    if (result.status === "succeeded") {
      expect(result.observation.output).toEqual({
        hostname: "api.example.net",
        url: "https://api.example.net/",
      });
      expect(result.observation.observed).toEqual(healthy);
    }
    expect(f.calls).toEqual(["deployment", "dns", "tls", "route", "observe"]);
    expect(await f.target.execute(create, {})).toEqual(result);
    expect(f.calls).toHaveLength(5);
    await expect(
      reserveDomain(f.store, "API.EXAMPLE.NET.", "request_other_12345678", {
        organization: "other",
        operationId: "op_other_12345678",
        generation: 1,
      }),
    ).rejects.toMatchObject({ status: 409, code: "dependency-conflict" });
    const update = job("op_update_12345678", 2, "update");
    expect((await f.target.execute(update, {})).status).toBe("succeeded");
    const resource: Resource = {
      uid: "domain",
      spec: normalized,
      form: WORKER_CUSTOM_DOMAIN_FORM,
      lastOperation: update.operationId,
      generation: 2,
      name: "domain",
      clientReference: null,
      confirmed: { generation: 2, spec: normalized },
      observedAt: null,
      phase: "idle",
      observed: healthy,
      output: { hostname: "api.example.net", url: "https://api.example.net/" },
      lastError: null,
      createdAt: new Date(1000).toISOString(),
    };
    expect((await f.target.observe("org", resource)).observed).toEqual(healthy);
    const deleted = await f.target.execute(job("op_delete_12345678", 3, "delete"), {});
    expect(deleted.status).toBe("succeeded");
    expect(f.calls.slice(-2)).toEqual(["retire", "observe"]);
    await expect(
      reserveDomain(f.store, "api.example.net", "request_other_12345678", {
        organization: "other",
        operationId: "op_other_12345678",
        generation: 1,
      }),
    ).rejects.toMatchObject({ status: 409 });
    await releaseDomain(
      f.store,
      "api.example.net",
      create.operationId,
      {
        organization: "org",
        operationId: create.operationId,
        generation: 1,
      },
      {
        kind: "fenced-retired",
        organization: "org",
        operationId: create.operationId,
        generation: 1,
      },
    );
    expect(
      (
        await reserveDomain(f.store, "api.example.net", "request_other_12345678", {
          organization: "other",
          operationId: "op_other_12345678",
          generation: 1,
        })
      ).state,
    ).toBe("provisional");
  });

  test("reuses the exact Host admission reservation", async () => {
    const f = fixture();
    const create = job("op_create_12345678");
    await reserveDomain(f.store, "API.EXAMPLE.NET.", create.operationId, {
      organization: create.organization,
      operationId: create.operationId,
      generation: create.generation,
    });
    expect((await f.target.execute(create, {})).status).toBe("succeeded");
    await expect(
      reserveDomain(f.store, "api.example.net", "request_other_12345678", {
        organization: "other",
        operationId: "op_other_12345678",
        generation: 1,
      }),
    ).rejects.toMatchObject({ status: 409, code: "dependency-conflict" });
  });

  test("DNS denial keeps the claim until Host settlement releases it", async () => {
    const f = fixture();
    f.setVerified(false);
    const create = job("op_create_12345678");
    const failed = await f.target.execute(create, {});
    expect(failed).toMatchObject({
      status: "failed",
      code: "dns_verification_failed",
      effect: "none",
      observation: {
        observed: {
          dnsControlVerified: false,
          tlsReady: false,
          activeDeploymentRouteReady: false,
        },
        output: { hostname: "api.example.net", url: "https://api.example.net/" },
      },
    });
    if (failed.status === "failed" && failed.observation)
      expect(
        workerCustomDomainForm.acceptsFailureObservation?.(create, failed, failed.observation),
      ).toBe(true);
    expect(f.calls).toEqual(["deployment", "dns"]);
    await expect(
      reserveDomain(f.store, "api.example.net", "request_other_12345678", {
        organization: "other",
        operationId: "op_other_12345678",
        generation: 1,
      }),
    ).rejects.toMatchObject({ status: 409 });
    await releaseDomain(
      f.store,
      "api.example.net",
      create.operationId,
      {
        organization: "org",
        operationId: create.operationId,
        generation: 1,
      },
      {
        kind: "fenced-retired",
        organization: "org",
        operationId: create.operationId,
        generation: 1,
      },
    );
    expect(
      (
        await reserveDomain(f.store, "api.example.net", "request_other_12345678", {
          organization: "other",
          operationId: "op_other_12345678",
          generation: 1,
        })
      ).state,
    ).toBe("provisional");
  });

  test("lost route response remains unknown until authoritative read confirms it", async () => {
    const f = fixture();
    const create = job("op_create_12345678");
    f.setFail("route");
    expect(await f.target.execute(create, {})).toEqual({ status: "unknown" });
    expect(await f.target.execute(create, {})).toEqual({ status: "unknown" });
    await expect(
      reserveDomain(f.store, "api.example.net", "request_other_12345678", {
        organization: "other",
        operationId: "op_other_12345678",
        generation: 1,
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await f.target.reconcile(create)).toEqual({ status: "unknown" });
    f.setObserved(healthy);
    expect((await f.target.reconcile(create)).status).toBe("succeeded");
    expect(f.calls.filter((c) => c === "route")).toHaveLength(1);
  });

  test("timeout needs a definitive fence and retains uncertain occupancy", async () => {
    const f = fixture();
    f.setFail("route");
    const create = job("op_create_12345678");
    await f.target.execute(create, {});
    f.setFenced(false);
    expect(await f.target.fence?.(create)).toEqual({ status: "unknown" });
    f.setFenced(true);
    expect(await f.target.fence?.(create)).toMatchObject({
      status: "failed",
      effect: "unknown",
      code: "backend_unavailable",
    });
    await expect(
      reserveDomain(f.store, "api.example.net", "request_other_12345678", {
        organization: "other",
        operationId: "op_other_12345678",
        generation: 1,
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  test("timeout before first execution fences it without external effects", async () => {
    const f = fixture();
    const create = job("op_create_12345678");
    expect(await f.target.fence?.(create)).toMatchObject({ status: "failed", effect: "none" });
    expect(await f.target.execute(create, {})).toMatchObject({ status: "failed", effect: "none" });
    expect(f.calls).toEqual([]);
    await expect(
      reserveDomain(f.store, "api.example.net", "request_other_12345678", {
        organization: "other",
        operationId: "op_other_12345678",
        generation: 1,
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  test("deployment mismatch fails before DNS/TLS and retains claim until settlement", async () => {
    const f = fixture();
    f.setDeployment("handler-mismatch");
    expect(await f.target.execute(job("op_create_12345678"), {})).toMatchObject({
      status: "failed",
      code: "handler_mismatch",
      effect: "none",
    });
    expect(f.calls).toEqual(["deployment", "observe"]);
    await expect(
      reserveDomain(f.store, "api.example.net", "request_other_12345678", {
        organization: "other",
        operationId: "op_other_12345678",
        generation: 1,
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  test("DELETE after a released no-effect CREATE cannot release a new owner", async () => {
    const f = fixture();
    const create = job("op_create_12345678");
    f.setVerified(false);
    expect((await f.target.execute(create, {})).status).toBe("failed");
    await releaseDomain(
      f.store,
      "api.example.net",
      create.operationId,
      {
        organization: "org",
        operationId: create.operationId,
        generation: 1,
      },
      {
        kind: "fenced-retired",
        organization: "org",
        operationId: create.operationId,
        generation: 1,
      },
    );
    const other = { organization: "other", operationId: "op_other_12345678", generation: 1 };
    expect(
      (await reserveDomain(f.store, "api.example.net", "request_other_12345678", other)).state,
    ).toBe("provisional");
    const deleted = await f.target.execute(job("op_delete_12345678", 2, "delete"), {});
    expect(deleted.status).toBe("succeeded");
    expect(f.calls).toEqual(["deployment", "dns", "observe"]);
    expect(
      (await reserveDomain(f.store, "api.example.net", "request_other_12345678", other)).state,
    ).toBe("provisional");
  });

  test("partial route failure and lost retirement keep occupancy", async () => {
    const f = fixture();
    const create = job("op_create_12345678");
    f.setFail("route-partial");
    expect(await f.target.execute(create, {})).toMatchObject({
      status: "failed",
      code: "route_unavailable",
      effect: "partial",
    });
    await expect(
      reserveDomain(f.store, "api.example.net", "request_other_12345678", {
        organization: "other",
        operationId: "op_other_12345678",
        generation: 1,
      }),
    ).rejects.toMatchObject({ status: 409 });
    f.setFail(null);
    expect((await f.target.execute(job("op_recover_12345678", 2, "update"), {})).status).toBe(
      "succeeded",
    );
    f.setFail("retire");
    const remove = job("op_delete_12345678", 3, "delete");
    expect(await f.target.execute(remove, {})).toEqual({ status: "unknown" });
    await expect(
      reserveDomain(f.store, "api.example.net", "request_other_12345678", {
        organization: "other",
        operationId: "op_other_12345678",
        generation: 1,
      }),
    ).rejects.toMatchObject({ status: 409 });
    f.setObserved({
      dnsControlVerified: false,
      tlsReady: false,
      activeDeploymentRouteReady: false,
    });
    expect((await f.target.reconcile(remove)).status).toBe("succeeded");
  });
});
