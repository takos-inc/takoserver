import { describe, expect, test } from "bun:test";
import { Host } from "../src/core/host.ts";
import { HostKeys } from "../src/core/keys.ts";
import type { Job, Operation, Resource } from "../src/core/model.ts";
import { checkDelete } from "../src/core/records.ts";
import { get, put, scan, type Store } from "../src/storage/transaction.ts";
import {
  beginDeploymentDeletion,
  nextDeploymentRetirementDueAt,
  reconcileDeploymentRetirements,
  recordRetirements,
  withDeploymentRetirement,
  WORKER_RETIREMENT_MS,
  type RetirementProof,
  type RetirementWork,
} from "../src/edge/deployment-retirement.ts";
import { createApplicationCatalog } from "../src/edge/fetch-forms.ts";
import { createFetchTarget } from "../src/edge/fetch-runtime.ts";
import { ACTIVE, INSTALLED, type Active, type Installed } from "../src/edge/selector-state.ts";
import { createStaticTarget } from "../src/edge/static-runtime.ts";
import {
  MODULE_WORKER_FORM,
  STATIC_ASSET_BUNDLE_FORM,
  WORKER_DEPLOYMENT_FORM,
  WORKER_VERSION_FORM,
} from "../src/edge/static-forms.ts";
import { memoryStore } from "./memory.ts";

const org = "owner",
  partition = "selector",
  worker = "worker",
  deployment = "deployment";
const ref = (resourceUid: string) => ({ resourceUid });
const spec = (...uids: string[]) => ({
  worker: ref(worker),
  versions: uids.map((uid, index) => ({
    workerVersion: ref(uid),
    weight: index ? 1 : 10000 - uids.length + 1,
  })),
});
function resource(previous: string[], next: string[], generation = 2): Resource {
  return {
    uid: deployment,
    form: WORKER_DEPLOYMENT_FORM,
    name: "deployment",
    clientReference: null,
    generation,
    confirmed: { generation: generation - 1, spec: spec(...previous) },
    observedAt: null,
    phase: "pending",
    spec: spec(...next),
    observed: {},
    output: {},
    lastOperation: "operation",
    lastError: null,
    createdAt: "2026-12-12T00:00:00.000Z",
  };
}
const form = withDeploymentRetirement({
  form: WORKER_DEPLOYMENT_FORM,
  listed: false,
  update: true,
  privateInputs: false,
  interfaces: [],
  validate: (value) => ({ spec: value, references: [] }),
});
const admit = form.admit;
const finish = form.finish;
if (!admit || !finish) throw new Error("Retirement hooks missing");
function proof(work: RetirementWork): RetirementProof {
  return {
    identity: work.identity,
    contextsThroughGeneration: work.identity.generation,
    contexts: "physically-terminated",
    streamsClosed: true,
    objectCommitsSettled: true,
    containerBodyUploadsStopped: true,
    previousOwnerFenced: true,
  };
}
const job: Job = {
  organization: org,
  operationId: "op-2",
  resourceUid: deployment,
  generation: 2,
  form: WORKER_DEPLOYMENT_FORM,
  action: "delete",
  spec: spec("A"),
};

describe("opt-in deployment retirement", () => {
  test("holds the removed Version before admission, survives confirmation, and releases only after proof", async () => {
    const management = memoryStore(),
      selector = memoryStore();
    const r = resource(["A"], ["B"]);
    await management.transact(org, () => admit(r, "update"));
    await expect(management.transact(org, () => checkDelete("A"))).rejects.toMatchObject({
      status: 409,
      code: "dependency-conflict",
    });
    const old: Active = {
      organization: org,
      uid: deployment,
      versions: [{ resourceUid: "A", weight: 10000 }],
    };
    await selector.transact(partition, () =>
      recordRetirements(org, deployment, worker, old, 1, new Set(["B"]), 1000),
    );
    const calls: boolean[] = [];
    let allow = false;
    const options = {
      management,
      operator: {
        async prove(work: RetirementWork, force: boolean) {
          calls.push(force);
          return allow ? proof(work) : null;
        },
      },
    };
    expect(
      await reconcileDeploymentRetirements(
        selector,
        partition,
        org,
        deployment,
        options,
        1000 + WORKER_RETIREMENT_MS,
      ),
    ).toBe(false);
    expect(calls).toEqual([true]);
    await expect(management.transact(org, () => checkDelete("A"))).rejects.toMatchObject({
      status: 409,
    });
    allow = true;
    expect(
      await reconcileDeploymentRetirements(
        selector,
        partition,
        org,
        deployment,
        options,
        1000 + WORKER_RETIREMENT_MS + 1,
      ),
    ).toBe(true);
    await management.transact(org, () => checkDelete("A"));
  });

  test("Version DELETE is a 409 before operation admission while a removed Version has a hold", async () => {
    const management = memoryStore();
    await management.transact(org, () => admit(resource(["A"], ["B"]), "update"));
    const version = {
      ...resource([], []),
      uid: "A",
      form: WORKER_VERSION_FORM,
      generation: 1,
      confirmed: { generation: 1, spec: {} },
      spec: {},
      phase: "idle" as const,
    };
    await management.transact(org, () =>
      put("resource", "A", {
        resource: version,
        confirmedRefs: [],
        stagedRefs: [],
        unresolved: [],
        secrets: null,
        staged: null,
      }),
    );
    const host = new Host({
      store: management,
      forms: [form],
      capacity: 10,
      keys: await HostKeys.fromBytes(new Uint8Array(32).fill(1), new Uint8Array(32).fill(2)),
      authorize: function* () {
        yield* get("auth", "noop");
        return { write: true, billing: false };
      },
    });
    await expect(
      host.mutate(
        { organization: org, actor: "member", sessionId: null },
        "retirement-delete-key",
        { action: "delete", uid: "A", generation: 1 },
      ),
    ).rejects.toMatchObject({ status: 409, code: "dependency-conflict" });
    expect(
      await management.transact(org, () => get("operation", version.lastOperation)),
    ).toBeNull();
  });

  test("A to B to A keeps both generation intents and rejects a mismatched proof", async () => {
    const management = memoryStore(),
      selector = memoryStore();
    await management.transact(org, () => admit(resource(["A"], ["B"], 2), "update"));
    await management.transact(org, () => admit(resource(["B"], ["A"], 3), "update"));
    const active = (versionUid: string): Active => ({
      organization: org,
      uid: deployment,
      versions: [{ resourceUid: versionUid, weight: 10000 }],
    });
    await selector.transact(partition, () =>
      recordRetirements(org, deployment, worker, active("A"), 1, new Set(["B"]), 100),
    );
    await selector.transact(partition, () =>
      recordRetirements(org, deployment, worker, active("B"), 2, new Set(["A"]), 200),
    );
    const rows = await selector.transact(partition, () =>
      scan<RetirementWork>("edge-deployment-retirement", `${org}:${deployment}:`, null, 20),
    );
    expect(rows.map(({ value }) => [value.identity.generation, value.identity.versionUid])).toEqual(
      [
        [1, "A"],
        [2, "B"],
      ],
    );
    const wrong = {
      management,
      operator: {
        async prove(work: RetirementWork) {
          return { ...proof(work), identity: { ...work.identity, workerUid: "foreign" } };
        },
      },
    };
    expect(
      await reconcileDeploymentRetirements(selector, partition, org, deployment, wrong, 300),
    ).toBe(false);
    await expect(management.transact(org, () => checkDelete("A"))).rejects.toMatchObject({
      status: 409,
    });
    await expect(management.transact(org, () => checkDelete("B"))).rejects.toMatchObject({
      status: 409,
    });
    expect(
      await reconcileDeploymentRetirements(
        selector,
        partition,
        org,
        deployment,
        { management, operator: { prove: async (work) => proof(work) } },
        400,
      ),
    ).toBe(true);
    await management.transact(org, () => checkDelete("A"));
    await management.transact(org, () => checkDelete("B"));
  });

  test("delete closes selection first, persists work across replay, and stays pending without physical proof", async () => {
    const management = memoryStore(),
      selector = memoryStore();
    const r = resource(["A"], ["A"]);
    await management.transact(org, () => admit(r, "delete"));
    const installed: Installed = {
      organization: org,
      uid: deployment,
      generation: 1,
      form: WORKER_DEPLOYMENT_FORM,
      spec: spec("A"),
      observation: {
        observed: {
          active: true,
          ready: true,
          selectedVersions: [{ resourceUid: "A", weight: 10000 }],
        },
        output: {},
        observedAt: "2026-12-12T00:00:00.000Z",
      },
    };
    await selector.transact(partition, function* () {
      yield* put(INSTALLED, deployment, installed);
      yield* put(ACTIVE, worker, {
        organization: org,
        uid: deployment,
        versions: [{ resourceUid: "A", weight: 10000 }],
      });
    });
    let allow = false;
    const operator = {
      async prove(work: RetirementWork) {
        return allow ? proof(work) : null;
      },
    };
    const target = () =>
      createStaticTarget({
        selector,
        partition,
        organization: org,
        now: () => 1000,
        storage: {
          openBlob: async () => null,
          putBlob: async () => {
            throw new Error("unused");
          },
        } as never,
        source: {} as never,
        suffix: "example.test",
        ready: async () => true,
        retirement: { management, operator },
      });
    expect(await target().execute(job, {})).toEqual({ status: "unknown" });
    expect(await selector.transact(partition, () => get(ACTIVE, worker))).toBeNull();
    expect(await target().reconcile(job)).toEqual({ status: "unknown" });
    await expect(management.transact(org, () => checkDelete("A"))).rejects.toMatchObject({
      status: 409,
    });
    allow = true;
    expect((await target().reconcile(job)).status).toBe("succeeded");
    expect((await target().reconcile(job)).status).toBe("succeeded");
    await management.transact(org, () => checkDelete("A"));
  });

  test("an inactive candidate adds no hold and a no-effect failure clears only its own hold", async () => {
    const management = memoryStore();
    await management.transact(org, () => admit(resource([], ["A"]), "create"));
    await management.transact(org, () => checkDelete("A"));
    const r = resource(["A"], ["B"]);
    await management.transact(org, () => admit(r, "update"));
    const op: Operation = {
      id: "op-2",
      resourceUid: deployment,
      action: "update",
      generation: 2,
      status: "failed",
      reconciling: false,
      effect: "none",
      createdAt: "2026-12-12T00:00:00.000Z",
      updatedAt: "2026-12-12T00:00:00.000Z",
    };
    await management.transact(org, () =>
      finish(r, op, {
        job: { ...job, action: "update" },
        result: { status: "failed", effect: "none", fenced: true },
      }),
    );
    await management.transact(org, () => checkDelete("A"));
  });

  test("wrong owner cannot begin a delete", async () => {
    const selector = memoryStore();
    await selector.transact(partition, () =>
      put(INSTALLED, deployment, {
        organization: "foreign",
        uid: deployment,
        generation: 1,
        form: WORKER_DEPLOYMENT_FORM,
        spec: spec("A"),
        observation: { observed: {}, output: {}, observedAt: "2026-12-12T00:00:00.000Z" },
      }),
    );
    expect(await selector.transact(partition, () => beginDeploymentDeletion(job, 100))).toBe(false);
    expect(await selector.transact(partition, () => get(ACTIVE, worker))).toBeNull();
  });

  test("an unpublished no-effect candidate can be deleted without operator work", async () => {
    const selector = memoryStore(),
      management = memoryStore();
    const target = createStaticTarget({
      selector,
      partition,
      organization: org,
      now: () => 1000,
      storage: {} as never,
      source: {} as never,
      suffix: "example.test",
      ready: async () => true,
      retirement: {
        management,
        operator: {
          prove: async () => {
            throw new Error("unexpected proof");
          },
        },
      },
    });
    expect((await target.execute(job, {})).status).toBe("succeeded");
    expect((await target.reconcile(job)).status).toBe("succeeded");
  });

  test("fenced lease proof needs every capability, lease boundary, and I/O completion", async () => {
    const management = memoryStore(),
      selector = memoryStore();
    await management.transact(org, () => admit(resource(["A"], ["B"]), "update"));
    const active: Active = {
      organization: org,
      uid: deployment,
      versions: [{ resourceUid: "A", weight: 10000 }],
    };
    await selector.transact(partition, () =>
      recordRetirements(org, deployment, worker, active, 1, new Set(["B"]), 100),
    );
    const partial = {
      management,
      operator: {
        prove: async (work: RetirementWork) => ({
          ...proof(work),
          contexts: "fenced-lease" as const,
          allCapabilitiesFenced: true as const,
        }),
      },
    };
    expect(
      await reconcileDeploymentRetirements(
        selector,
        partition,
        org,
        deployment,
        partial,
        100 + WORKER_RETIREMENT_MS,
      ),
    ).toBe(false);
    await expect(management.transact(org, () => checkDelete("A"))).rejects.toMatchObject({
      status: 409,
    });
    const complete = {
      management,
      operator: {
        prove: async (work: RetirementWork) => ({
          ...proof(work),
          contexts: "fenced-lease" as const,
          allCapabilitiesFenced: true as const,
          leaseExpiredOrRevoked: true as const,
        }),
      },
    };
    expect(
      await reconcileDeploymentRetirements(
        selector,
        partition,
        org,
        deployment,
        complete,
        100 + WORKER_RETIREMENT_MS + 1,
      ),
    ).toBe(true);
    await management.transact(org, () => checkDelete("A"));
  });

  test("a crash after proof preserves it and retries management hold release", async () => {
    const management = memoryStore(),
      selector = memoryStore();
    await management.transact(org, () => admit(resource(["A"], ["B"]), "update"));
    const active: Active = {
      organization: org,
      uid: deployment,
      versions: [{ resourceUid: "A", weight: 10000 }],
    };
    await selector.transact(partition, () =>
      recordRetirements(org, deployment, worker, active, 1, new Set(["B"]), 100),
    );
    let fail = true,
      proofs = 0;
    const interrupted: Store = {
      transact(owner, run) {
        if (fail) {
          fail = false;
          throw new Error("management unavailable");
        }
        return management.transact(owner, run);
      },
    };
    const operator = {
      prove: async (work: RetirementWork) => {
        proofs += 1;
        return proof(work);
      },
    };
    await expect(
      reconcileDeploymentRetirements(
        selector,
        partition,
        org,
        deployment,
        { management: interrupted, operator },
        200,
      ),
    ).rejects.toThrow("management unavailable");
    await expect(management.transact(org, () => checkDelete("A"))).rejects.toMatchObject({
      status: 409,
    });
    expect(
      await reconcileDeploymentRetirements(
        selector,
        partition,
        org,
        deployment,
        { management, operator },
        201,
      ),
    ).toBe(true);
    expect(proofs).toBe(1);
    await management.transact(org, () => checkDelete("A"));
  });
});

test("A stays weighted on a reconfiguration then leaves, so proof must retire A through the last generation", async () => {
  const management = memoryStore(),
    selector = memoryStore();
  const change = async (previous: string[], next: string[], generation: number) => {
    const r = resource(previous, next, generation);
    await management.transact(org, () => admit(r, "update"));
    const old: Active = {
      organization: org,
      uid: deployment,
      versions: previous.map((uid) => ({ resourceUid: uid, weight: 10000 / previous.length })),
    };
    await selector.transact(partition, () =>
      recordRetirements(
        org,
        deployment,
        worker,
        old,
        generation - 1,
        new Set(next),
        1000 * generation,
      ),
    );
  };
  await change(["A"], ["A", "B"], 2);
  await change(["A", "B"], ["B"], 3);
  for (const mode of ["earlier", "future", "mutated", "through"]) {
    const result = await reconcileDeploymentRetirements(
      selector,
      partition,
      org,
      deployment,
      {
        management,
        operator: {
          async prove(work) {
            expect(work.identity.versionUid).toBe("A");
            expect(work.identity.generation).toBe(2);
            if (mode === "mutated") work.identity.versionUid = "B";
            return {
              ...proof(work),
              contextsThroughGeneration: mode === "earlier" ? 1 : mode === "future" ? 3 : 2,
            };
          },
        },
      },
      4000,
    );
    expect(result).toBe(mode === "through");
    if (mode !== "through")
      await expect(management.transact(org, () => checkDelete("A"))).rejects.toMatchObject({
        status: 409,
      });
  }
  await management.transact(org, () => checkDelete("A"));
});

test("WorkerDeployment UPDATE drains v1 retirement hold via target.reconcileRetirements so v1 Version DELETE succeeds without deleting deployment", async () => {
  const management = memoryStore(),
    selector = memoryStore();
  const catalog = createApplicationCatalog({ retirement: true, sensitive: true });
  expect(catalog.find((f) => f.form === WORKER_VERSION_FORM)?.privateInputs).toBe(true);
  const listedForms = new Set([
    MODULE_WORKER_FORM,
    STATIC_ASSET_BUNDLE_FORM,
    WORKER_VERSION_FORM,
    WORKER_DEPLOYMENT_FORM,
  ]);
  const host = new Host({
    store: management,
    forms: catalog.map((f) => (listedForms.has(f.form) ? { ...f, listed: true } : f)),
    capacity: 20,
    keys: await HostKeys.fromBytes(new Uint8Array(32).fill(7), new Uint8Array(32).fill(8)),
    authorize: function* () {
      yield* get("auth", "noop");
      return { write: true, billing: true };
    },
  });
  const principal = { organization: org, actor: "owner", sessionId: null };
  let clock = 10_000;
  let allow = false;
  const observedForces: boolean[] = [];
  const bundleDigest = "a".repeat(64);
  const manifest = {
    manifestSha256: bundleDigest,
    fileCount: 1,
    totalBytes: 2,
    files: [{ path: "index.html", sha256: "b".repeat(64), mediaType: "text/html", byteSize: 2 }],
  };
  const target = createStaticTarget({
    selector,
    partition,
    organization: org,
    now: () => clock,
    storage: {
      beginBundle: async () => {
        throw new Error("unused");
      },
      openBlob: async () => null,
      openManifest: async () => manifest,
    },
    source: {} as never,
    resolveBundle: async () => manifest,
    suffix: "example.test",
    ready: async () => true,
    retirement: {
      management,
      operator: {
        async prove(work, force) {
          observedForces.push(force);
          return allow ? proof(work) : null;
        },
      },
    },
  });
  const create = async (name: string, formUrl: string, itemSpec: Record<string, unknown>) => {
    const result = await host.mutate(principal, `retirement-create-${name}`, {
      action: "create",
      body: {
        form: formUrl,
        name,
        spec: itemSpec,
      },
    });
    if (result.status !== 202) throw new Error("Expected 202 from create");
    const done = await host.dispatch(org, result.body.id, target);
    expect(done?.status).toBe("succeeded");
    return result.body.resourceUid;
  };
  const workerUid = await create("app", MODULE_WORKER_FORM, {});
  const bundleUid = await create("assets", STATIC_ASSET_BUNDLE_FORM, {
    artifact: { url: "https://assets.example/manifest.json", sha256: bundleDigest },
  });
  const versionSpec = {
    worker: ref(workerUid),
    handlers: [],
    assets: { bundle: ref(bundleUid), runWorkerFirst: false, notFoundHandling: "none" },
  };
  const v1 = await create("v1", WORKER_VERSION_FORM, versionSpec);
  const v2 = await create("v2", WORKER_VERSION_FORM, versionSpec);
  const dep = await create("dep", WORKER_DEPLOYMENT_FORM, {
    worker: ref(workerUid),
    versions: [{ workerVersion: ref(v1), weight: 10000 }],
  });
  expect(await target.nextRetirementDueAt()).toBeNull();

  // UPDATE WorkerDeployment from v1 -> v2 without deleting the deployment.
  clock = 20_000;
  const updateOp = await host.mutate(principal, "retirement-update-dep-v2", {
    action: "update",
    uid: dep,
    generation: 1,
    body: {
      spec: {
        worker: ref(workerUid),
        versions: [{ workerVersion: ref(v2), weight: 10000 }],
      },
    },
  });
  if (updateOp.status !== 202) throw new Error("Expected 202 from update");
  expect((await host.dispatch(org, updateOp.body.id, target))?.status).toBe("succeeded");

  // Pending retirement deadline is scheduled and blocks v1 WorkerVersion DELETE.
  expect(await target.nextRetirementDueAt()).toBe(20_000 + WORKER_RETIREMENT_MS);
  expect(await target.nextRetirementDueAt(dep)).toBe(20_000 + WORKER_RETIREMENT_MS);
  await expect(
    host.mutate(principal, "retirement-delete-v1-blocked", {
      action: "delete",
      uid: v1,
      generation: 1,
    }),
  ).rejects.toMatchObject({ status: 409, code: "dependency-conflict" });

  // Before proof is available, reconcileRetirements returns false and retains the hold.
  expect(await target.reconcileRetirements(25_000)).toBe(false);
  expect(observedForces).toEqual([false]);
  expect(await target.nextRetirementDueAt()).toBe(20_000 + WORKER_RETIREMENT_MS);
  await expect(
    host.mutate(principal, "retirement-delete-v1-still-blocked", {
      action: "delete",
      uid: v1,
      generation: 1,
    }),
  ).rejects.toMatchObject({ status: 409, code: "dependency-conflict" });

  // Once the operator proves retirement (here at/after deadline), reconcileRetirements releases the hold.
  allow = true;
  expect(await target.reconcileRetirements(20_000 + WORKER_RETIREMENT_MS)).toBe(true);
  expect(observedForces).toEqual([false, true]);
  expect(await target.nextRetirementDueAt()).toBeNull();

  // Now v1 WorkerVersion DELETE succeeds while WorkerDeployment stays live on v2.
  const deleteV1 = await host.mutate(principal, "retirement-delete-v1-allowed", {
    action: "delete",
    uid: v1,
    generation: 1,
  });
  if (deleteV1.status !== 202) throw new Error("Expected 202 from delete");
  expect((await host.dispatch(org, deleteV1.body.id, target))?.status).toBe("succeeded");
  const active = await selector.transact(partition, () => get<Active>(ACTIVE, workerUid));
  expect(active?.uid).toBe(dep);
  expect(active?.versions).toEqual([{ resourceUid: v2, weight: 10000 }]);
});

test("nextDeploymentRetirementDueAt picks earliest deadline across deployments, handles proven retries, rejects invalid IDs, and works through createFetchTarget", async () => {
  const management = memoryStore(),
    selector = memoryStore();
  const dep1 = "dep-one",
    dep2 = "dep-two";
  await management.transact(org, () => admit({ ...resource(["A"], ["B"]), uid: dep1 }, "update"));
  await management.transact(org, () => admit({ ...resource(["C"], ["D"]), uid: dep2 }, "update"));
  await selector.transact(partition, () =>
    recordRetirements(
      org,
      dep2,
      worker,
      { organization: org, uid: dep2, versions: [{ resourceUid: "C", weight: 10000 }] },
      1,
      new Set(["D"]),
      5_000,
    ),
  );
  await selector.transact(partition, () =>
    recordRetirements(
      org,
      dep1,
      worker,
      { organization: org, uid: dep1, versions: [{ resourceUid: "A", weight: 10000 }] },
      1,
      new Set(["B"]),
      2_000,
    ),
  );

  // Org-wide query picks the earliest deadline (dep1 at 2_000 + WORKER_RETIREMENT_MS).
  expect(await nextDeploymentRetirementDueAt(selector, partition, org)).toBe(
    2_000 + WORKER_RETIREMENT_MS,
  );
  expect(await nextDeploymentRetirementDueAt(selector, partition, org, dep2)).toBe(
    5_000 + WORKER_RETIREMENT_MS,
  );

  // Invalid/empty organization or deploymentUid fails closed with TypeError.
  const retirementOptions = {
    management,
    operator: { prove: async (work: RetirementWork) => proof(work) },
  };
  await expect(nextDeploymentRetirementDueAt(selector, partition, org, "")).rejects.toThrow(
    TypeError,
  );
  await expect(nextDeploymentRetirementDueAt(selector, partition, "")).rejects.toThrow(TypeError);
  await expect(
    reconcileDeploymentRetirements(selector, partition, org, "", retirementOptions, 10_000),
  ).rejects.toThrow(TypeError);
  await expect(
    reconcileDeploymentRetirements(selector, partition, "", dep1, retirementOptions, 10_000),
  ).rejects.toThrow(TypeError);

  // A proven work item that crashed before hold release reports publishedAt for immediate retry.
  let failOnce = true;
  const flakyManagement: Store = {
    transact(owner, run) {
      if (failOnce) {
        failOnce = false;
        throw new Error("temporary management error");
      }
      return management.transact(owner, run);
    },
  };
  await expect(
    reconcileDeploymentRetirements(
      selector,
      partition,
      org,
      dep2,
      { management: flakyManagement, operator: retirementOptions.operator },
      6_000,
    ),
  ).rejects.toThrow("temporary management error");
  expect(await nextDeploymentRetirementDueAt(selector, partition, org, dep2)).toBe(5_000);
  expect(await nextDeploymentRetirementDueAt(selector, partition, org)).toBe(5_000);

  // createFetchTarget forwards both nextRetirementDueAt and reconcileRetirements cleanly.
  const noopTarget = {
    execute: async () => ({ status: "unknown" as const }),
    reconcile: async () => ({ status: "unknown" as const }),
    observe: async () => ({ observed: {}, output: {}, observedAt: "2026-12-12T00:00:00.000Z" }),
  };
  const fetchTarget = createFetchTarget({
    selector,
    partition,
    organization: org,
    now: () => 10_000,
    storage: {
      beginBundle: async () => {
        throw new Error("unused");
      },
      openBlob: async () => null,
    },
    source: {} as never,
    suffix: "example.test",
    ready: async () => true,
    sqlite: noopTarget,
    prepared: async () => false,
    retirement: retirementOptions,
  });
  expect(await fetchTarget.nextRetirementDueAt()).toBe(5_000);
  await expect(fetchTarget.nextRetirementDueAt("")).rejects.toThrow(TypeError);
  await expect(fetchTarget.reconcileRetirements(10_000, "")).rejects.toThrow(TypeError);
  expect(await fetchTarget.reconcileRetirements()).toBe(true);
  expect(await fetchTarget.nextRetirementDueAt()).toBeNull();
  await management.transact(org, () => checkDelete("A"));
  await management.transact(org, () => checkDelete("C"));
});
