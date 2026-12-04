import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createMemoryObjectStore } from "../../src/objects-mem.ts";
import type { JsonObject } from "../../src/ports.ts";
import { createSqliteSql } from "../../src/sql-sqlite.ts";
import { createTakoformV1CoreEngine } from "../../src/takoform-v1/core-engine.ts";
import { EDGE_FORM_URLS, EDGE_METER_URLS } from "../../src/takoform-v1/edge-catalog.ts";
import {
  createSimulatedEdgeBackend,
  listEdgeFormDefinitions,
  type SimulatedEdgeTarget,
  type TakoformV1EdgeFormSpec,
} from "../../src/takoform-v1/edge-forms.ts";
import {
  createInMemoryPaymentRailAdapters,
  TAKOFORM_V1_PAYMENT_METHODS,
} from "../../src/takoform-v1/payment-rails.ts";
import { TakoformV1Error } from "../../src/takoform-v1/problem.ts";
import { applyTakoformV1Schema } from "../../src/takoform-v1/schema.ts";
import { createTakoformV1SettlementEngine } from "../../src/takoform-v1/settlement-engine.ts";
import { createTakoformV1Store } from "../../src/takoform-v1/store.ts";
import type {
  Offering,
  PrincipalInfo,
  TakoformV1PrincipalAuth,
} from "../../src/takoform-v1/types.ts";
import { ownGet } from "../../src/takoform-v1/validation.ts";

const alice: PrincipalInfo = { principal: "org-alice", label: "Alice" };
const bob: PrincipalInfo = { principal: "org-bob", label: "Bob" };
const cursorKey = new Uint8Array(32).fill(41);
const startMs = Date.parse("2026-12-04T12:00:00Z");
const baseUrl = "https://host.example.test/v1";
const form = EDGE_FORM_URLS.EdgeKVNamespace;
const meter = EDGE_METER_URLS["kv-reads"];
const termsUrl = "https://host.example.test/terms";
const paid: Offering = {
  id: "Standard",
  revision: "v1",
  form,
  pricing: "metered",
  asset: "USD",
  taxMode: "exclusive",
  billingPrecision: 2,
  exitGraceSeconds: 60,
  termsUrl,
  acceptedMethods: [
    TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
    TAKOFORM_V1_PAYMENT_METHODS.stripeCheckout,
  ],
  components: [
    { kind: "action", id: "create", action: "create", price: "2" },
    { kind: "action", id: "update", action: "update", price: "1" },
    { kind: "metered", id: "reads", meter, unitPrice: "1", unitQuantity: "3" },
  ],
};
const historical: Offering = { ...paid, revision: "v0" };
const free: Offering = {
  ...paid,
  id: "free",
  pricing: "free",
  acceptedMethods: [],
  components: [],
};
const offeringRef = ({ id, revision }: Offering) => ({ id, revision });
const namespace = (name: string) => ({ form, name, spec: {} });

const databases: Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

type CoreOptions = Parameters<typeof createTakoformV1CoreEngine>[0];
type SettlementOptions = Parameters<typeof createTakoformV1SettlementEngine>[0];
async function fixture(authorize: TakoformV1PrincipalAuth["authorize"] = async () => true) {
  const db = new Database(":memory:");
  databases.push(db);
  const sql = createSqliteSql(db);
  await applyTakoformV1Schema(sql);
  let now = startMs;
  const clock = () => new Date(now);
  const newStore = () =>
    createTakoformV1Store({
      sql,
      cursorKey,
      privateInputsSealKey: new Uint8Array(32).fill(17),
      nowMs: () => now,
    });
  const store = newStore();
  const objects = createMemoryObjectStore();
  const rails = createInMemoryPaymentRailAdapters({ balances: { [alice.principal]: "1000" } });
  const backend = createSimulatedEdgeBackend();
  const forms = listEdgeFormDefinitions();
  const makeSettlement = (overrides: Partial<SettlementOptions> = {}) =>
    createTakoformV1SettlementEngine({
      store,
      sql,
      cursorKey,
      clock,
      auth: { authorize },
      offerings: [free, paid],
      historicalOfferings: [historical],
      paymentRails: [rails.wallet, rails.checkout],
      forms,
      publicOfferings: true,
      taxMode: "exclusive",
      termsUrl,
      reconcileLimitSeconds: 30,
      usageDelayLimitSeconds: 1,
      ...overrides,
    });
  const makeCore = (overrides: Partial<CoreOptions> = {}) =>
    createTakoformV1CoreEngine({
      store,
      sql,
      objects,
      clock,
      backend,
      forms,
      authorize,
      cursorKey,
      baseUrl,
      autoExecute: false,
      privateInputs: true,
      publicForms: true,
      login: true,
      leaseMs: 1000,
      verificationUrl: "https://host.example.test/approve",
      ...overrides,
    });
  return {
    sql,
    store,
    newStore,
    makeCore,
    makeSettlement,
    rails,
    clock,
    advance(ms: number) {
      now += ms;
    },
  };
}

// Each call represents a new HTTP envelope. Reusing the returned object replays that envelope.
function write(method = "POST", routePath = "/resources", expectedGeneration?: number) {
  const idempotencyKey = crypto.randomUUID();
  return {
    idempotencyKey,
    ...(expectedGeneration !== undefined ? { expectedGeneration } : {}),
    requestFingerprint: {
      method,
      routePath,
      queryCanonical: "",
      expectedGeneration: expectedGeneration?.toString() ?? null,
      bodyFingerprint: idempotencyKey,
      privateInputsHmac: "digest-of-omitted-private-inputs",
    },
  };
}
const updateKey = (uid: string, generation: number) =>
  write("PUT", `/resources/${uid}`, generation);
const deleteKey = (uid: string, generation: number) =>
  write("DELETE", `/resources/${uid}`, generation);
const billingKey = (uid: string, generation: number) =>
  write("POST", `/resources/${uid}/billing`, generation);
const openKey = () => write("POST", "/allowances");
const fundKey = (id: string) => write("POST", `/allowances/${id}/fund`);
const closeKey = (id: string) => write("POST", `/allowances/${id}/close`);
function requireValue<T>(value: T | null | undefined): T {
  if (value === undefined || value === null) throw new Error("Expected fixture value");
  return value;
}
async function problem(promise: Promise<unknown>, status: number, problemName: string) {
  await expect(promise).rejects.toMatchObject({ status, problemName });
}

describe("Core Resource and Operation lifecycle", () => {
  test("publishes Discovery and paginates the visible Form catalog with filter-bound cursors", async () => {
    const { makeCore } = await fixture();
    const core = makeCore();
    expect(await core.getDiscovery()).toMatchObject({
      api: "takoform.com/v1",
      baseUrl,
      publicForms: true,
      login: true,
      privateInputs: true,
    });
    expect(await core.getMe(alice)).toEqual(alice);
    const first = await core.listForms({ limit: 1 });
    const cursor = requireValue(first.nextCursor);
    const ordered = listEdgeFormDefinitions()
      .map((f) => f.form)
      .sort();
    expect(first.items.map((f) => f.form)).toEqual(ordered.slice(0, 1));
    expect((await core.listForms({ cursor, limit: 2 })).items.map((f) => f.form)).toEqual(
      ordered.slice(1, 3),
    );
    await problem(core.listForms({ cursor, limit: 1, form }), 400, "invalid-request");
    await problem(core.listForms({ interface: "invalid", limit: 1 }), 400, "invalid-request");
  });

  test("create, no-op, force, observe missing target, delete, replay and reuse name", async () => {
    const { makeCore, advance } = await fixture();
    const state = new Map<string, SimulatedEdgeTarget>();
    const core = makeCore({ backend: createSimulatedEdgeBackend({ state }) });
    const create = write();
    const input = { ...namespace("lifecycle"), clientReference: "case 🌱" };
    const accepted = await core.createResource(alice, input, create);
    const { resourceUid: uid, id } = accepted.operation;
    expect(accepted).toMatchObject({
      status: 202,
      operation: { status: "pending", action: "create", generation: 1 },
    });
    expect(await core.getResource(alice, uid)).toMatchObject({ phase: "pending", confirmed: null });
    await expect(core.getResource(alice, uid, { refresh: true })).rejects.toMatchObject({
      status: 409,
      problemName: "resource-busy",
      operationId: id,
    });
    expect((await core.createResource(alice, input, create)).operation.id).toBe(id);
    expect(await core.runNextOperation()).toMatchObject({ id, status: "succeeded" });
    expect((await core.createResource(alice, input, create)).status).toBe(200);
    const idle = await core.getResource(alice, uid);
    expect(idle).toMatchObject({
      phase: "idle",
      generation: 1,
      confirmed: { generation: 1, spec: idle.spec },
    });
    const noop = updateKey(uid, 1);
    expect(await core.updateResource(alice, uid, { spec: {} }, noop)).toMatchObject({
      status: 204,
    });
    expect((await core.listOperations(alice, { limit: 10, resourceUid: uid })).items).toHaveLength(
      1,
    );
    expect((await core.getResource(alice, uid)).generation).toBe(1);
    const update = await core.updateResource(
      alice,
      uid,
      { spec: {}, force: true },
      updateKey(uid, 1),
    );
    expect(update).toMatchObject({ status: 202, operation: { generation: 2, action: "update" } });
    await core.runNextOperation();
    expect(await core.updateResource(alice, uid, { spec: {} }, noop)).toMatchObject({
      status: 204,
    });
    state.delete(uid);
    advance(1000);
    const observed = await core.getResource(alice, uid, { refresh: true });
    expect(observed).toMatchObject({
      generation: 2,
      confirmed: { generation: 2, spec: {} },
      observed: { namespaceExists: false },
      observedAt: new Date(startMs + 1000).toISOString(),
    });
    const del = deleteKey(uid, 2);
    expect(await core.deleteResource(alice, uid, del)).toMatchObject({
      status: 202,
      operation: { action: "delete", generation: 3 },
    });
    await core.runNextOperation();
    await problem(core.getResource(alice, uid), 404, "not-found");
    expect(await core.deleteResource(alice, uid, del)).toMatchObject({
      status: 200,
      operation: { status: "succeeded" },
    });
    expect((await core.createResource(alice, input, write())).operation.resourceUid).not.toBe(uid);
  });

  test("preserves URI visibility and rejects malformed bodies, query filters and stale generations", async () => {
    const { makeCore } = await fixture(
      async (_principal, action) => action.kind !== "resource.delete",
    );
    const core = makeCore();
    const r = await core.createResource(alice, namespace("private"), write());
    const uid = r.operation.resourceUid;
    await core.runNextOperation();
    await problem(core.getResource(bob, uid), 404, "not-found");
    await problem(core.getOperation(bob, r.operation.id), 404, "not-found");
    await problem(core.updateResource(bob, uid, { spec: {} }, updateKey(uid, 1)), 404, "not-found");
    await problem(core.deleteResource(bob, uid, deleteKey(uid, 1)), 404, "not-found");
    await problem(core.deleteResource(alice, uid, deleteKey(uid, 1)), 403, "forbidden");
    expect((await core.listResources(bob, { limit: 10 })).items).toEqual([]);
    await problem(
      core.updateResource(alice, uid, { spec: {} }, updateKey(uid, 2)),
      412,
      "generation-mismatch",
    );
    await problem(
      core.createResource(alice, { ...namespace("bad"), unexpected: true }, write()),
      400,
      "invalid-request",
    );
    await problem(
      core.updateResource(alice, uid, { spec: {}, settlement: {} }, updateKey(uid, 1)),
      400,
      "invalid-request",
    );
    await problem(
      core.createResource(alice, { ...namespace("bad"), extensions: { bad: {} } }, write()),
      400,
      "invalid-request",
    );
    await problem(
      core.createResource(alice, { ...namespace("bad"), privateInputs: { secret: 17 } }, write()),
      400,
      "invalid-request",
    );
    await problem(core.listResources(alice, { form: "invalid", limit: 5 }), 400, "invalid-request");
    await problem(
      core.listOperations(alice, { resourceUid: "invalid id", limit: 5 }),
      400,
      "invalid-request",
    );
  });

  test("checks live reference targets, isolates invisible references and blocks deleting a referenced Resource", async () => {
    const actions: string[] = [];
    const { makeCore } = await fixture(async (_, action) => {
      if (action.kind === "resource.reference") actions.push(action.target.uid);
      return true;
    });
    const core = makeCore();
    const worker = (
      await core.createResource(
        alice,
        { form: EDGE_FORM_URLS.ModuleWorker, name: "worker", spec: {} },
        write(),
      )
    ).operation.resourceUid;
    const actor = {
      form: EDGE_FORM_URLS.ActorNamespace,
      name: "actor",
      spec: { worker: { resourceUid: worker }, className: "Counter" },
    };
    await problem(core.createResource(alice, actor, write()), 409, "dependency-conflict");
    expect(await core.runNextOperation()).toMatchObject({ status: "succeeded" });
    await problem(core.createResource(bob, actor, write()), 422, "reference-not-found");
    const created = await core.createResource(alice, actor, write());
    expect(actions).toContain(worker);
    await problem(
      core.deleteResource(alice, worker, deleteKey(worker, 1)),
      409,
      "dependency-conflict",
    );
    expect(
      (await core.listResources(alice, { references: worker, limit: 4 })).items.map((r) => r.uid),
    ).toEqual([created.operation.resourceUid]);
    expect(await core.runNextOperation()).toMatchObject({ status: "succeeded" });
    await problem(
      core.deleteResource(alice, worker, deleteKey(worker, 1)),
      409,
      "dependency-conflict",
    );
  });

  test("rejects cycles through confirmed and unresolved edges, then clears unresolved edges on success", async () => {
    const { makeCore, store } = await fixture();
    // The probe's link-node fixture supplies reciprocal edges, which the Edge graph cannot express.
    const linkUrl = "https://forms.publisher.example/link-node/1.0.0";
    const linkRule = { path: "next", forms: [linkUrl], immutable: false, mutatesTarget: false };
    const link: TakoformV1EdgeFormSpec = {
      form: linkUrl,
      update: true,
      privateInputs: false,
      interfaces: [],
      references: [linkRule],
      normalizeSpec: (spec) => spec,
      validateUpdate() {},
      extractReferences(spec) {
        const target = ownGet(ownGet(spec, "next"), "resourceUid");
        return typeof target === "string"
          ? [{ ...linkRule, allowedForms: [linkUrl], resourceUid: target }]
          : [];
      },
    };
    let fail = false;
    const completed = {
      status: "succeeded",
      effect: "complete",
      observed: {},
      output: {},
    } as const;
    const backend = createSimulatedEdgeBackend({
      onCreate: () => completed,
      onUpdate: () =>
        fail
          ? {
              status: "failed",
              effect: "partial",
              error: { code: "execution_failed", message: "Partial update." },
            }
          : completed,
    });
    const core = makeCore({ forms: [link], backend });
    const node = async (name: string, spec: JsonObject = {}) => {
      const { operation } = await core.createResource(
        alice,
        { form: linkUrl, name, spec },
        write(),
      );
      await core.runNextOperation();
      return operation.resourceUid;
    };
    const a = await node("a");
    const b = await node("b");
    const from = await node("source", { next: { resourceUid: a } });
    await problem(
      core.updateResource(alice, a, { spec: { next: { resourceUid: from } } }, updateKey(a, 1)),
      422,
      "invalid-spec",
    );
    fail = true;
    await core.updateResource(
      alice,
      from,
      { spec: { next: { resourceUid: b } } },
      updateKey(from, 1),
    );
    expect(await store.getReferenceTargets(alice.principal, from, ["pending"])).toEqual([b]);
    await core.runNextOperation();
    expect(await store.getReferenceTargets(alice.principal, from, ["confirmed"])).toEqual([a]);
    expect(await store.getReferenceTargets(alice.principal, from, ["unresolved"])).toEqual([b]);
    await problem(
      core.updateResource(alice, b, { spec: { next: { resourceUid: from } } }, updateKey(b, 1)),
      422,
      "invalid-spec",
    );
    await problem(core.deleteResource(alice, b, deleteKey(b, 1)), 409, "dependency-conflict");
    fail = false;
    await core.updateResource(alice, from, { spec: {} }, updateKey(from, 2));
    await core.runNextOperation();
    expect(
      await store.getReferenceTargets(alice.principal, from, [
        "confirmed",
        "pending",
        "unresolved",
      ]),
    ).toEqual([]);
  });
});

describe("private inputs and crash recovery", () => {
  const privateSpec = {
    image: `registry.example.test/app@sha256:${"a".repeat(64)}`,
    httpPort: 8080,
    healthPath: "/health",
    workloadRevision: "r1",
    requiredSensitiveVars: ["API_KEY"],
  };
  const secret = "sentinel-that-must-never-appear-on-the-wire";
  const body = {
    form: EDGE_FORM_URLS.Container,
    name: "sealed",
    spec: privateSpec,
    privateInputs: { API_KEY: secret },
  };

  test("binds idempotency to secret contents and expires queued inputs before backend dispatch", async () => {
    let dispatched = 0;
    const { makeCore, store, advance } = await fixture();
    const core = makeCore({
      privateInputsTtlSeconds: 1,
      backend: createSimulatedEdgeBackend({
        onCreate: (_, proceed) => {
          dispatched++;
          return proceed();
        },
      }),
    });
    const options = { idempotencyKey: crypto.randomUUID() };
    const { operation } = await core.createResource(alice, body, options);
    const uid = operation.resourceUid;
    expect(await store.getPrivateInputs(alice.principal, uid, "staged")).toEqual(
      body.privateInputs,
    );
    await problem(
      core.createResource(
        alice,
        { ...body, privateInputs: { API_KEY: "different-secret" } },
        options,
      ),
      409,
      "idempotency-conflict",
    );
    expect(JSON.stringify([operation, await core.getResource(alice, uid)])).not.toContain(secret);
    advance(1001);
    expect(await core.runNextOperation()).toMatchObject({
      id: operation.id,
      status: "failed",
      effect: "none",
      error: { code: "private_inputs_expired" },
    });
    expect(dispatched).toBe(0);
    expect(await core.getResource(alice, uid)).toMatchObject({
      phase: "error",
      confirmed: null,
      lastError: { code: "private_inputs_expired", effect: "none" },
    });
    expect(await store.getPrivateInputs(alice.principal, uid, "staged")).toBeNull();
  });

  test("keeps confirmed secrets after a failed replacement and redacts raw backend diagnostics", async () => {
    const { makeCore, store } = await fixture();
    const backend = createSimulatedEdgeBackend({
      onUpdate: () => ({
        status: "failed",
        effect: "none",
        error: { code: "execution_failed", message: `backend echoed ${secret}` },
      }),
    });
    const core = makeCore({ backend });
    const { operation } = await core.createResource(alice, body, write());
    await core.runNextOperation();
    const uid = operation.resourceUid;
    expect(await store.getPrivateInputs(alice.principal, uid, "confirmed")).toEqual(
      body.privateInputs,
    );
    await core.updateResource(
      alice,
      uid,
      { spec: privateSpec, privateInputs: { API_KEY: "replacement" } },
      updateKey(uid, 1),
    );
    const failed = await core.runNextOperation();
    const resource = await core.getResource(alice, uid);
    expect(resource).toMatchObject({
      phase: "error",
      confirmed: { generation: 1 },
      lastError: { effect: "none" },
    });
    expect(await store.getPrivateInputs(alice.principal, uid, "confirmed")).toEqual(
      body.privateInputs,
    );
    expect(JSON.stringify([failed, resource])).not.toContain(secret);
  });

  test("rejects backend snapshots carrying private inputs during dispatch and refresh", async () => {
    const { makeCore, advance } = await fixture();
    const backend = createSimulatedEdgeBackend({
      onCreate: async (_, proceed) => {
        await proceed();
        return {
          status: "succeeded",
          effect: "complete",
          observed: {},
          output: { nested: [{ diagnostic: `upstream returned ${secret}.` }] },
        };
      },
      onObserve: () => ({
        observed: { nested: { privateInputs: { API_KEY: secret } } },
        output: {},
      }),
    });
    const core = makeCore({ backend });
    const { operation } = await core.createResource(alice, body, {
      idempotencyKey: crypto.randomUUID(),
    });
    expect(await core.runNextOperation()).toMatchObject({
      status: "pending",
      effect: "unknown",
      reconciling: true,
    });
    expect(JSON.stringify(await core.getResource(alice, operation.resourceUid))).not.toContain(
      secret,
    );
    advance(1001);
    expect(await core.runNextOperation()).toMatchObject({ status: "succeeded" });
    const before = await core.getResource(alice, operation.resourceUid);
    await problem(
      core.getResource(alice, operation.resourceUid, { refresh: true }),
      503,
      "temporarily-unavailable",
    );
    expect(await core.getResource(alice, operation.resourceUid)).toEqual(before);
  });

  test("stage cleanup cannot dispatch a missing private input or silently fall back to confirmed values", async () => {
    let dispatches = 0;
    const { makeCore, store } = await fixture();
    const core = makeCore({
      backend: createSimulatedEdgeBackend({
        onCreate: (_, proceed) => {
          dispatches++;
          return proceed();
        },
      }),
    });
    const { operation } = await core.createResource(alice, body, {
      idempotencyKey: crypto.randomUUID(),
    });
    await store.deleteStagedPrivateInputs(alice.principal, operation.resourceUid);
    expect(await core.runNextOperation()).toMatchObject({
      status: "failed",
      effect: "none",
      error: { code: "private_inputs_expired" },
    });
    expect(dispatches).toBe(0);
  });
  test("a new worker reconciles an abandoned dispatch fence with unknown effect and never redispatches", async () => {
    const { makeCore, store, clock, newStore, advance } = await fixture();
    const { operation } = await makeCore().createResource(alice, body, write());
    // Stop the first worker at the persisted fence, before it can acknowledge the target.
    const time = clock().getTime();
    const claim = requireValue(
      await store.claimNextPendingOperation(time, 1000, "abandoned-worker"),
    );
    expect(
      await store.markOperationDispatchPossible(claim.operation.id, claim.leaseToken, time),
    ).toBe(true);
    let reconciliations = 0,
      dispatches = 0;
    const backend = createSimulatedEdgeBackend({
      onCreate: (_, proceed) => {
        dispatches++;
        return proceed();
      },
      onReconcile: (ctx) => {
        reconciliations++;
        expect(ctx.operation).toMatchObject({
          id: operation.id,
          status: "pending",
          reconciling: true,
          effect: "unknown",
        });
        expect(Object.hasOwn(ctx, "privateInputs")).toBe(false);
        return { status: "succeeded", effect: "complete", observed: { ready: true }, output: {} };
      },
    });
    const recovered = makeCore({ backend, store: newStore(), privateInputsTtlSeconds: 1 });
    advance(1001);
    expect(await recovered.runNextOperation()).toMatchObject({
      id: operation.id,
      status: "succeeded",
    });
    expect([dispatches, reconciliations]).toEqual([0, 1]);
    expect((await recovered.getResource(alice, operation.resourceUid)).phase).toBe("idle");
  });

  test("a target-confirmed timeout fence releases the action hold", async () => {
    const { makeCore, makeSettlement, advance } = await fixture();
    const settlement = makeSettlement();
    const backend = createSimulatedEdgeBackend({
      onCreate: () => ({ status: "pending", effect: "unknown" }),
      onReconcile: () => ({
        status: "failed",
        effect: "unknown",
        fenced: true,
        error: { code: "operation_timeout", message: "Target confirms fencing." },
      }),
    });
    const core = makeCore({ settlement, backend, limits: { operationTimeoutSeconds: 2 } });
    const { allowance } = await settlement.openAllowance(alice, walletInput(), openKey());
    const { operation } = await core.createResource(alice, bound("timeout", allowance.id), write());
    expect(await core.runNextOperation()).toMatchObject({
      status: "pending",
      effect: "unknown",
      reconciling: true,
    });
    advance(3000);
    expect(await core.runNextOperation()).toMatchObject({
      id: operation.id,
      status: "failed",
      effect: "unknown",
      error: { code: "operation_timeout" },
      settlement: { status: "released" },
    });
    expect(await settlement.getAllowance(alice, allowance.id)).toMatchObject({
      chargedAmount: "0",
      heldAmount: "0",
      availableAmount: "10",
    });
  });
});

describe("direct login", () => {
  test("one-time collection, durable session identity, current flag, and revocation", async () => {
    const { makeCore, newStore } = await fixture();
    const core = makeCore();
    const pending = await core.startLogin({ clientName: "fixture" });
    expect(pending).toMatchObject({ status: "pending" });
    expect(new URL(pending.verificationUrl).origin).toBe(new URL(baseUrl).origin);
    expect(pending.verificationUrl).not.toContain(pending.pollSecret);
    await problem(core.pollLogin(pending.id, { pollSecret: "wrong" }), 404, "not-found");
    await problem(core.pollLogin("unknown", { pollSecret: pending.pollSecret }), 404, "not-found");
    const poll = { pollSecret: pending.pollSecret };
    expect(await core.pollLogin(pending.id, poll)).toMatchObject({
      status: "pending",
      id: pending.id,
    });
    await core.approveLogin(pending.id, { ...alice, actor: "A" });
    const restarted = makeCore({ store: newStore() });
    const result = await restarted.pollLogin(pending.id, poll);
    if (result.status !== "approved") throw new Error("Expected authorized login");
    const token = result.credential.token;
    expect(token).toMatch(/^[A-Za-z0-9._~+/-]{32,}=*$/);
    expect(result.session).toMatchObject({
      current: true,
      principal: alice.principal,
      actor: "A",
      clientName: "fixture",
    });
    await problem(core.pollLogin(pending.id, poll), 404, "not-found");
    const authenticated = requireValue(await core.authenticateLoginToken(token));
    expect(authenticated).toMatchObject({ ...alice, actor: "A", sessionId: result.session.id });
    const sessions = await core.listLoginSessions(authenticated, { limit: 10 });
    expect(sessions.items).toHaveLength(1);
    expect(sessions.items[0]).toMatchObject({ current: true, id: result.session.id });
    expect(JSON.stringify(sessions)).not.toContain(token);
    await problem(core.revokeLoginSession(bob, result.session.id), 404, "not-found");
    expect(await core.revokeLoginSession(authenticated, result.session.id)).toEqual({
      revoked: true,
    });
    expect(await restarted.authenticateLoginToken(token)).toBeNull();
    await problem(core.revokeLoginSession(alice, result.session.id), 404, "not-found");
  });

  test("denied logins do not issue credentials and expiry still applies after approval", async () => {
    const { makeCore, advance, clock } = await fixture();
    const core = makeCore();
    const denied = await core.startLogin();
    await core.denyLogin(denied.id);
    expect(await core.pollLogin(denied.id, { pollSecret: denied.pollSecret })).toEqual({
      id: denied.id,
      status: "denied",
    });
    const waiting = await core.startLogin();
    await core.approveLogin(waiting.id, alice);
    advance(Date.parse(waiting.expiresAt) - clock().getTime() + 1);
    const expiration = await core
      .pollLogin(waiting.id, { pollSecret: waiting.pollSecret })
      .catch((err: unknown) => {
        expect(err).toMatchObject({ status: 404, problemName: "not-found" });
        return { id: waiting.id, status: "expired" };
      });
    expect(expiration).toMatchObject({ status: "expired" });
  });
});

function walletInput(maxAmount = "10") {
  return {
    method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
    asset: "USD",
    maxAmount,
    windowSeconds: 120,
  };
}
const bound = (name: string, allowanceId: string) => ({
  ...namespace(name),
  settlement: { offering: offeringRef(paid), allowanceId },
});

describe("Settlement catalogs, allowance validation and replay", () => {
  test("rejects nonzero exclusive tax on either prepaid rail during startup", async () => {
    const { makeSettlement, rails } = await fixture();
    for (const rail of [rails.wallet, rails.checkout]) {
      const options = { paymentRails: [rail], offerings: [], historicalOfferings: [] };
      expect(() => makeSettlement({ ...options, taxRate: "0.1" })).toThrow(
        /Prepaid Payment Methods require inclusive tax or a zero tax rate/,
      );
      expect(() =>
        makeSettlement({ ...options, taxMode: "inclusive", taxRate: "0.1" }),
      ).not.toThrow();
    }
  });

  test("freezes the exact tax-inclusive invoice total across rail close retries", async () => {
    const { makeCore, makeSettlement, rails, sql } = await fixture();
    const collected: (string | undefined)[] = [];
    const invoice = {
      ...rails.invoice,
      close: async (...args: Parameters<typeof rails.invoice.close>) => {
        collected.push(args[2]);
        if (collected.length === 1) return { status: "pending", nextAction: null } as const;
        return rails.invoice.close(...args);
      },
    };
    const options = {
      paymentRails: [invoice],
      offerings: [{ ...paid, acceptedMethods: [invoice.support.method] }],
      historicalOfferings: [],
      usageDelayLimitSeconds: 0,
    };
    const settlement = makeSettlement({ ...options, taxRate: "0.1" });
    const core = makeCore({ settlement });
    const { allowance } = await settlement.openAllowance(
      alice,
      { method: invoice.support.method, asset: "USD", maxAmount: "10" },
      openKey(),
    );
    await core.createResource(alice, bound("tax-close", allowance.id), write());
    await core.runNextOperation();
    const key = closeKey(allowance.id);
    expect((await settlement.closeAllowance(alice, allowance.id, key)).status).toBe(202);
    const restarted = makeSettlement({ ...options, taxRate: "0.2" });
    const closed = await restarted.closeAllowance(alice, allowance.id, key);
    expect(closed).toMatchObject({
      status: 200,
      allowance: { settlement: { finalAmount: "2", billedAmount: "2", taxAmount: "0.2" } },
    });
    expect(collected).toEqual(["2.2", "2.2"]);
    expect(await sql.query("SELECT total_scaled FROM tf_v1_receipts WHERE kind='invoice'")).toEqual(
      [{ total_scaled: "220000000" }],
    );
  });

  test("public and private catalog cursors, immutable historical revisions, and pinned bindings", async () => {
    const { makeSettlement, makeCore } = await fixture();
    const settlement = makeSettlement();
    expect(settlement.getSettlementDiscovery()).toMatchObject({
      publicOfferings: true,
      taxMode: "exclusive",
      termsUrl,
      reconcileLimitSeconds: 30,
      usageDelayLimitSeconds: 1,
    });
    const first = await settlement.listOfferings({ limit: 1 });
    expect(first.items.map((o) => o.id)).toEqual([paid.id]);
    const cursor = requireValue(first.nextCursor);
    expect((await settlement.listOfferings({ principal: bob, limit: 1, cursor })).items).toEqual([
      free,
    ]);
    await problem(settlement.listOfferings({ form, limit: 1, cursor }), 400, "invalid-request");
    for (const query of [{ form: "broken" }, { interface: "broken" }])
      await problem(settlement.listOfferings({ ...query, limit: 1 }), 400, "invalid-request");
    expect(await settlement.getOfferingRevision(paid.id, historical.revision)).toEqual(historical);
    const privateCatalog = makeSettlement({ publicOfferings: false });
    const privatePage = await privateCatalog.listOfferings({ principal: alice, limit: 1 });
    await problem(
      privateCatalog.listOfferings({
        principal: bob,
        limit: 1,
        cursor: requireValue(privatePage.nextCursor),
      }),
      400,
      "invalid-request",
    );
    await problem(privateCatalog.listOfferings({ limit: 1 }), 401, "unauthenticated");
    const core = makeCore({ settlement });
    await problem(
      core.createResource(
        alice,
        { ...namespace("retired"), settlement: { offering: offeringRef(historical) } },
        write(),
      ),
      409,
      "offering-changed",
    );
    await problem(
      core.createResource(
        alice,
        { ...namespace("unknown"), settlement: { offering: { id: "missing", revision: "v1" } } },
        write(),
      ),
      422,
      "reference-not-found",
    );
    await problem(
      core.createResource(
        alice,
        {
          ...namespace("bad-free"),
          settlement: { offering: offeringRef(free), allowanceId: "unexpected" },
        },
        write(),
      ),
      422,
      "invalid-spec",
    );
    const missing = await core.createResource(alice, namespace("missing"), write()).then(
      () => null,
      (err: unknown) => err,
    );
    if (!(missing instanceof TakoformV1Error))
      throw new Error("Expected a Settlement binding problem");
    expect([
      [400, "invalid-request"],
      [422, "invalid-spec"],
    ]).toContainEqual([missing.status, missing.problemName]);
    const { allowance } = await settlement.openAllowance(alice, walletInput(), openKey());
    const retired = makeSettlement({
      offerings: [free, { ...paid, revision: "v2" }],
      historicalOfferings: [paid],
    });
    const pinned = (await core.createResource(alice, bound("pinned", allowance.id), write()))
      .operation.resourceUid;
    await core.runNextOperation();
    const afterRetirement = makeCore({ settlement: retired });
    expect(
      await afterRetirement.updateResource(
        alice,
        pinned,
        { spec: {}, force: true },
        updateKey(pinned, 1),
      ),
    ).toMatchObject({ status: 202 });
    await afterRetirement.runNextOperation();
    expect(
      (
        await retired.changeResourceBilling(
          alice,
          pinned,
          { allowanceId: allowance.id },
          billingKey(pinned, 2),
        )
      ).resource.settlement?.offering,
    ).toEqual(offeringRef(paid));
  });

  test("checks funding authority, method, currency, range, Unicode client reference, and expiry before 9999", async () => {
    const { makeSettlement, advance } = await fixture(
      async (principal) => principal.principal === alice.principal,
    );
    const settlement = makeSettlement();
    const valid = walletInput();
    await problem(settlement.openAllowance(bob, valid, openKey()), 403, "forbidden");
    await problem(
      settlement.openAllowance(alice, { ...valid, method: "bad" }, openKey()),
      400,
      "invalid-request",
    );
    await problem(
      settlement.openAllowance(alice, { ...valid, asset: "usd" }, openKey()),
      400,
      "invalid-request",
    );
    await problem(
      settlement.openAllowance(alice, { ...valid, asset: "EUR" }, openKey()),
      422,
      "invalid-spec",
    );
    await problem(
      settlement.openAllowance(alice, { ...valid, maxAmount: "0" }, openKey()),
      422,
      "invalid-spec",
    );
    await problem(
      settlement.openAllowance(
        alice,
        { ...valid, method: "https://pay.example.test/missing" },
        openKey(),
      ),
      422,
      "invalid-spec",
    );
    await problem(
      settlement.openAllowance(alice, { ...valid, clientReference: "🌱".repeat(129) }, openKey()),
      400,
      "invalid-request",
    );
    expect(
      (
        await settlement.openAllowance(
          alice,
          { ...valid, clientReference: "🌱".repeat(128) },
          openKey(),
        )
      ).status,
    ).toBe(200);
    await problem(
      settlement.listAllowances(alice, { status: "invalid", limit: 1 }),
      400,
      "invalid-request",
    );
    const asset = "https://issuer.example.test/assets/credit";
    expect((await settlement.listAllowances(alice, { asset })).items).toEqual([]);
    expect((await settlement.listOfferings({ asset })).items).toEqual([]);
    for (const params of [{ asset: "usd" }, { method: "bad" }])
      await problem(
        settlement.listAllowances(alice, { ...params, limit: 3 }),
        400,
        "invalid-request",
      );
    advance(Date.parse("9999-12-31T23:59:58Z") - startMs);
    await problem(
      settlement.openAllowance(alice, { ...valid, windowSeconds: 3 }, openKey()),
      422,
      "invalid-spec",
    );
  });

  test("sync open, extend, terminal readback, and attempt-specific close and open replay", async () => {
    const { makeSettlement, advance, clock } = await fixture();
    const settlement = makeSettlement();
    const open = openKey(),
      input = walletInput();
    const { allowance, status } = await settlement.openAllowance(alice, input, open);
    expect(status).toBe(200);
    expect(allowance).toMatchObject({
      status: "active",
      maxAmount: "10",
      availableAmount: "10",
      heldAmount: "0",
      chargedAmount: "0",
      billedAmount: "0",
      settlement: null,
      stoppedAt: null,
      nextAction: null,
    });
    const id = allowance.id;
    await problem(settlement.getAllowance(bob, id), 404, "not-found");
    advance(2000);
    const funding = await settlement.fundAllowance(
      alice,
      id,
      { addAmount: "3", extendSeconds: 8 },
      fundKey(id),
    );
    expect(funding).toMatchObject({
      status: 200,
      allowance: {
        id,
        maxAmount: "13",
        windowSeconds: 128,
        windowExpiresAt: new Date(startMs + 128000).toISOString(),
      },
    });
    const close = closeKey(id);
    const result = await settlement.closeAllowance(alice, id, close);
    expect(result).toMatchObject({
      status: 200,
      allowance: {
        id,
        status: "closed",
        stoppedAt: clock().toISOString(),
        settlement: {
          closeReason: "client_requested",
          finalAmount: "0",
          billedAmount: "0",
          refundedAmount: "13",
        },
      },
    });
    expect(await settlement.closeAllowance(alice, id, close)).toEqual(result);
    expect(await settlement.openAllowance(alice, input, open)).toEqual(result);
    await problem(
      settlement.closeAllowance(alice, id, closeKey(id)),
      409,
      "allowance-state-conflict",
    );
    const summary = await settlement.getBillingSummary(alice, {});
    expect(summary).toMatchObject({
      principal: alice.principal,
      currencies: [
        { asset: "USD", estimatedSpend: "0", activeAllowances: 0, availableBalance: "0" },
      ],
    });
    expect(summary.latestReceipts.some((receipt) => receipt.kind === "funding")).toBe(true);
  });
});

describe("asynchronous funding and cancellation", () => {
  test("bounded reconciliation advances expired windows and pending funding without reads", async () => {
    const { makeSettlement, rails, sql, advance } = await fixture();
    const settlement = makeSettlement();
    const finite = await settlement.openAllowance(
      alice,
      { method: rails.wallet.support.method, asset: "USD", maxAmount: "10", windowSeconds: 60 },
      openKey(),
    );
    advance(1_000);
    const pending = await settlement.openAllowance(
      alice,
      { method: rails.checkout.support.method, asset: "USD", maxAmount: "10" },
      openKey(),
    );
    expect(pending.status).toBe(202);
    const [attempt] = await sql.query(
      "SELECT attempt_id FROM tf_v1_allowance_fundings WHERE allowance_id=?",
      [pending.allowance.id],
    );
    rails.completeAttempt(String(attempt?.attempt_id));
    advance(60_000);
    const state = async (id: string) =>
      (await sql.query("SELECT state FROM tf_v1_allowances WHERE id=?", [id]))[0]?.state;
    expect(await settlement.reconcilePendingAllowances(1)).toBe(1);
    expect(await state(finite.allowance.id)).toBe("closed");
    expect(await state(pending.allowance.id)).toBe("pending");
    expect(await settlement.reconcilePendingAllowances(1)).toBe(1);
    expect(await state(pending.allowance.id)).toBe("active");
    expect(await settlement.reconcilePendingAllowances(1)).toBe(0);
  });

  const checkout = { ...walletInput(), method: TAKOFORM_V1_PAYMENT_METHODS.stripeCheckout };
  test("checkout replays its own pending/failed/confirmed attempt even after another top-up succeeds", async () => {
    const { makeSettlement, rails } = await fixture();
    const settlement = makeSettlement();
    const open = openKey();
    const opened = await settlement.openAllowance(alice, checkout, open);
    const id = opened.allowance.id;
    expect(opened).toMatchObject({
      status: 202,
      allowance: {
        maxAmount: "0",
        windowStartedAt: null,
        windowExpiresAt: null,
        nextAction: { kind: "redirect" },
      },
    });
    const attempt = () =>
      requireValue(
        [...rails.attempts.values()].find(
          (attempt) => attempt.allowanceId === id && attempt.status === "pending",
        ),
      ).attemptId;
    expect(await settlement.openAllowance(alice, checkout, open)).toEqual(opened);
    expect(rails.attempts.size).toBe(1);
    rails.completeAttempt(attempt());
    expect(await settlement.getAllowance(alice, id)).toMatchObject({
      id,
      status: "active",
      nextAction: null,
      availableAmount: "10",
      failureMessage: null,
    });
    expect((await settlement.openAllowance(alice, checkout, open)).status).toBe(200);
    const failed = fundKey(id);
    const input = { addAmount: "1", extendSeconds: 10 };
    const topup = await settlement.fundAllowance(alice, id, input, failed);
    expect(topup).toMatchObject({
      status: 202,
      allowance: { status: "active", maxAmount: "10", nextAction: { kind: "redirect" } },
    });
    expect(await settlement.fundAllowance(alice, id, input, failed)).toEqual(topup);
    await problem(
      settlement.fundAllowance(alice, id, input, fundKey(id)),
      409,
      "allowance-state-conflict",
    );
    const first = attempt();
    rails.failAttempt(first, "Payment declined");
    await settlement.reconcileAllowance(alice, id);
    await problem(settlement.fundAllowance(alice, id, input, failed), 402, "payment-failed");
    const good = fundKey(id);
    expect((await settlement.fundAllowance(alice, id, input, good)).status).toBe(202);
    const second = attempt();
    expect(second).not.toBe(first);
    rails.completeAttempt(second);
    await settlement.completePendingFunding(alice, id, second);
    expect(await settlement.fundAllowance(alice, id, input, good)).toMatchObject({
      status: 200,
      allowance: {
        status: "active",
        availableAmount: "11",
        windowSeconds: 130,
        nextAction: null,
        failureMessage: null,
      },
    });
    await problem(settlement.fundAllowance(alice, id, input, failed), 402, "payment-failed");
  });

  test("closing pending initial funding burns the open attempt without resurrecting the Allowance", async () => {
    const { makeSettlement, rails } = await fixture();
    const settlement = makeSettlement();
    const open = openKey();
    const { allowance } = await settlement.openAllowance(alice, checkout, open);
    const attempt = requireValue([...rails.attempts.values()][0]);
    const id = allowance.id;
    const close = closeKey(id);
    expect(await settlement.closeAllowance(alice, id, close)).toMatchObject({
      status: 202,
      allowance: { status: "closing", maxAmount: "0", heldAmount: "0", nextAction: null },
    });
    await problem(settlement.openAllowance(alice, checkout, open), 402, "payment-failed");
    rails.completeAttempt(attempt.attemptId);
    await settlement.reconcileAllowance(alice, id);
    expect((await settlement.getAllowance(alice, id)).status).toBe("closed");
    expect((await settlement.closeAllowance(alice, id, close)).status).toBe(200);
    expect(rails.getWalletBalance(alice.principal)).toBe("1010");
    await problem(settlement.openAllowance(alice, checkout, open), 402, "payment-failed");
  });

  test("readable replay redacts checkout actions when the caller has since lost funding permission", async () => {
    let allowFunding = true;
    const { makeSettlement } = await fixture(
      async (_, action) =>
        allowFunding || (action.kind !== "allowance.create" && action.kind !== "allowance.fund"),
    );
    const settlement = makeSettlement();
    const key = openKey();
    const { allowance } = await settlement.openAllowance(alice, checkout, key);
    expect(allowance.nextAction?.kind).toBe("redirect");
    allowFunding = false;
    expect((await settlement.getAllowance(alice, allowance.id)).nextAction).toBeNull();
    expect(await settlement.openAllowance(alice, checkout, key)).toMatchObject({
      status: 202,
      allowance: { id: allowance.id, nextAction: null },
    });
    await problem(settlement.openAllowance(alice, checkout, openKey()), 403, "forbidden");
  });
});

describe("billing, action holds, metering boundaries and protected exit", () => {
  test("protects a late first confirmation when the worker first observes window expiry", async () => {
    const { makeCore, makeSettlement, advance, clock } = await fixture();
    const settlement = makeSettlement();
    const core = makeCore({ settlement });
    const { allowance } = await settlement.openAllowance(
      alice,
      { ...walletInput(), windowSeconds: 1 },
      openKey(),
    );
    const { operation } = await core.createResource(
      alice,
      bound("late-window", allowance.id),
      write(),
    );
    advance(5000);
    expect(await core.runNextOperation()).toMatchObject({ status: "succeeded" });
    expect((await core.getResource(alice, operation.resourceUid)).settlement).toMatchObject({
      paused: false,
      exitDeadline: new Date(clock().getTime() + 1000 * paid.exitGraceSeconds).toISOString(),
    });
  });

  test("drains a pending hold before final close and starts exit grace only after late Resource confirmation", async () => {
    const { makeCore, makeSettlement, advance, clock, store } = await fixture();
    const settlement = makeSettlement(),
      core = makeCore({ settlement });
    const { allowance } = await settlement.openAllowance(alice, walletInput(), openKey());
    const id = allowance.id;
    const { operation } = await core.createResource(alice, bound("late-confirm", id), write());
    expect(operation.settlement).toEqual({ allowanceId: id, holdAmount: "2", status: "held" });
    const uid = operation.resourceUid;
    const close = closeKey(id);
    const result = await settlement.closeAllowance(alice, id, close);
    expect(result).toMatchObject({
      status: 202,
      allowance: {
        status: "closing",
        stoppedAt: clock().toISOString(),
        heldAmount: "2",
        chargedAmount: "0",
      },
    });
    expect((await core.getResource(alice, uid)).settlement?.exitDeadline).toBeNull();
    expect(await settlement.closeAllowance(alice, id, close)).toEqual(result);
    advance(3000);
    expect(await core.runNextOperation()).toMatchObject({
      status: "succeeded",
      settlement: { status: "captured" },
    });
    // Verify automatic finalization before any GET can run lazy reconciliation.
    expect((await store.getAllowance(alice.principal, id))?.status).toBe("closed");
    expect((await core.getResource(alice, uid)).settlement).toMatchObject({
      exitDeadline: new Date(startMs + 63000).toISOString(),
      paused: false,
    });
    expect(await settlement.closeAllowance(alice, id, close)).toMatchObject({
      status: 200,
      allowance: {
        status: "closed",
        chargedAmount: "2",
        heldAmount: "0",
        billedAmount: "2",
        settlement: { finalAmount: "2", refundedAmount: "8" },
      },
    });
    const usage = await settlement.listAllowanceUsage(alice, id, { limit: 10 });
    expect(usage.items).toHaveLength(1);
    expect(usage.items[0]).toMatchObject({
      kind: "action",
      operationId: operation.id,
      componentId: "create",
      amount: "2",
      periodStart: null,
      periodEnd: null,
      meter: null,
      quantity: null,
    });
    expect(
      (await core.deleteResource(alice, uid, deleteKey(uid, 1))).operation.settlement,
    ).toBeUndefined();
    expect(await core.runNextOperation()).toMatchObject({ action: "delete", status: "succeeded" });
  });

  test("a single reading partitions across a billing switch, exact switch points use the new binding, and replay is atomic", async () => {
    const { makeCore, makeSettlement, advance, clock } = await fixture();
    const settlement = makeSettlement(),
      core = makeCore({ settlement });
    const first = (await settlement.openAllowance(alice, walletInput(), openKey())).allowance;
    const second = (await settlement.openAllowance(alice, walletInput(), openKey())).allowance;
    const { operation } = await core.createResource(alice, bound("metered", first.id), write());
    const resourceUid = operation.resourceUid,
      created = clock().toISOString();
    const change = { allowanceId: second.id };
    await problem(
      settlement.changeResourceBilling(alice, resourceUid, change, billingKey(resourceUid, 1)),
      409,
      "resource-busy",
    );
    await core.runNextOperation();
    advance(3000);
    const boundary = clock().toISOString();
    const key = billingKey(resourceUid, 1);
    await problem(
      settlement.changeResourceBilling(alice, resourceUid, change, billingKey(resourceUid, 42)),
      412,
      "generation-mismatch",
    );
    expect(await settlement.changeResourceBilling(alice, resourceUid, change, key)).toMatchObject({
      status: 200,
      resource: {
        generation: 2,
        settlement: { allowanceId: second.id, paused: false, exitDeadline: null },
      },
    });
    expect(
      (await settlement.changeResourceBilling(alice, resourceUid, change, key)).resource.generation,
    ).toBe(2);
    expect(
      await core.updateResource(alice, resourceUid, { spec: {} }, updateKey(resourceUid, 2)),
    ).toMatchObject({ status: 204 });
    expect((await settlement.listAllowanceUsage(alice, second.id, { limit: 10 })).items).toEqual(
      [],
    );
    const record = (periodStart: string, periodEnd: string, quantity: string, dedupeKey: string) =>
      settlement.recordMeteredUsage({
        principal: alice,
        resourceUid,
        meter,
        periodStart,
        periodEnd,
        quantity,
        dedupeKey,
      });
    advance(3000);
    const end = clock().toISOString();
    // Meter supplies exact quantities for each half-open subinterval, including delayed readings.
    await record(boundary, boundary, "1", "switch-point");
    await record(created, boundary, "1", "before-switch");
    await record(created, boundary, "1", "before-switch");
    await record(boundary, end, "2", "after-switch");
    expect(await record(created, end, "3", "straddling-reading")).toBe(true);
    expect(await record(created, end, "3", "straddling-reading")).toBe(false);
    expect((await settlement.getAllowance(alice, first.id)).chargedAmount).toBe("2.67");
    expect((await settlement.getAllowance(alice, second.id)).chargedAmount).toBe("1.68");
    const close = closeKey(second.id);
    const stop = await settlement.closeAllowance(alice, second.id, close);
    expect(stop.allowance).toMatchObject({ status: "closing", stoppedAt: end });
    advance(500);
    // Six of seven units fall before stoppedAt. They enter the same tariff bucket
    // as four units already recorded from boundary to end.
    await record(boundary, clock().toISOString(), "7", "partial-stop");
    advance(500);
    expect((await settlement.closeAllowance(alice, second.id, close)).allowance).toMatchObject({
      status: "closed",
      settlement: { finalAmount: "3.68" },
    });
    await expect(record(end, clock().toISOString(), "2", "after-stop")).rejects.toThrow();
    const usage = await settlement.listAllowanceUsage(alice, second.id, { limit: 10, resourceUid });
    expect(usage.items.map((u) => u.amount).sort()).toEqual(["0.34", "0.67", "0.67", "2"]);
    expect(
      usage.items.every((u) => u.kind === "metered" && u.offering.revision === paid.revision),
    ).toBe(true);
    expect(await settlement.getBillingSummary(alice, {})).toMatchObject({
      principal: alice.principal,
      currencies: [
        {
          asset: "USD",
          estimatedSpend: "6.35",
          billedSpend: "3.68",
          availableBalance: "7.33",
          activeAllowances: 1,
        },
      ],
    });
    expect(
      (
        await settlement.changeResourceBilling(
          alice,
          resourceUid,
          { offering: offeringRef(free), allowanceId: null },
          billingKey(resourceUid, 2),
        )
      ).resource.settlement,
    ).toMatchObject({
      offering: offeringRef(free),
      allowanceId: null,
      paused: false,
      exitDeadline: null,
    });
  });

  test("metered overflow respects outstanding holds, exact fills, reactivation, and historical stopped intervals", async () => {
    const { makeCore, makeSettlement, advance, clock } = await fixture();
    const settlement = makeSettlement();
    const backend = createSimulatedEdgeBackend({
      onUpdate: () => ({
        status: "failed",
        effect: "none",
        error: { code: "execution_failed", message: "No effect." },
      }),
    });
    const core = makeCore({ settlement, backend });
    const id = (await settlement.openAllowance(alice, walletInput("4"), openKey())).allowance.id;
    const { operation } = await core.createResource(alice, bound("held", id), write());
    const uid = operation.resourceUid;
    await core.runNextOperation();
    await core.updateResource(alice, uid, { spec: {}, force: true }, updateKey(uid, 1));
    const sample = (quantity: string, key: string, point = clock().toISOString()) =>
      settlement.recordMeteredUsage({
        principal: alice,
        resourceUid: uid,
        meter,
        quantity,
        periodStart: point,
        periodEnd: point,
        dedupeKey: key,
      });
    advance(1000);
    await sample("12", "overflow-with-hold");
    expect(await settlement.getAllowance(alice, id)).toMatchObject({
      status: "active",
      heldAmount: "1",
      availableAmount: "0",
      stoppedAt: null,
    });
    expect(await core.runNextOperation()).toMatchObject({
      status: "failed",
      effect: "none",
      settlement: { status: "released" },
    });
    expect(await settlement.getAllowance(alice, id)).toMatchObject({
      status: "active",
      heldAmount: "0",
      availableAmount: "1",
    });
    advance(1000);
    await sample("3", "exact-fill");
    await sample("0", "zero-at-cap");
    expect(await settlement.getAllowance(alice, id)).toMatchObject({
      status: "active",
      availableAmount: "0",
      stoppedAt: null,
    });
    advance(1000);
    await sample("1", "trigger-stop");
    const stopped = clock().toISOString();
    expect(await settlement.getAllowance(alice, id)).toMatchObject({
      status: "exhausted",
      chargedAmount: "4",
      availableAmount: "0",
      stoppedAt: stopped,
      heldAmount: "0",
    });
    expect((await core.getResource(alice, uid)).settlement).toMatchObject({
      paused: false,
      exitDeadline: new Date(clock().getTime() + 60000).toISOString(),
    });
    advance(2000);
    const resumed = await settlement.fundAllowance(alice, id, { addAmount: "3" }, fundKey(id));
    expect(resumed.allowance).toMatchObject({
      status: "active",
      stoppedAt: null,
      availableAmount: "3",
    });
    expect((await core.getResource(alice, uid)).settlement).toMatchObject({
      paused: false,
      exitDeadline: null,
    });
    await expect(sample("1", "late-stopped", stopped)).rejects.toThrow();
    await sample("30", "exhaust-again");
    const deleted = await core.deleteResource(alice, uid, deleteKey(uid, 2));
    expect(deleted.operation.settlement).toBeUndefined();
    expect(await core.runNextOperation()).toMatchObject({ action: "delete", status: "succeeded" });
  });

  test("expires finite windows at their cutoff while preserving grandfathered Core resources", async () => {
    const { makeCore, makeSettlement, advance } = await fixture();
    const preSettlement = makeCore();
    const original = (
      await preSettlement.createResource(alice, namespace("grandfathered"), write())
    ).operation.resourceUid;
    await preSettlement.runNextOperation();
    const settlement = makeSettlement(),
      core = makeCore({ settlement });
    await core.updateResource(alice, original, { spec: {}, force: true }, updateKey(original, 1));
    expect(await core.runNextOperation()).toMatchObject({ status: "succeeded" });
    expect((await core.getResource(alice, original)).settlement).toBeUndefined();
    const id = (
      await settlement.openAllowance(alice, { ...walletInput(), windowSeconds: 5 }, openKey())
    ).allowance.id;
    const { operation } = await core.createResource(alice, bound("expires", id), write());
    await core.runNextOperation();
    advance(10000);
    expect(await settlement.getAllowance(alice, id)).toMatchObject({
      status: "closed",
      stoppedAt: new Date(startMs + 5000).toISOString(),
      settlement: { closeReason: "expired", finalAmount: "2" },
    });
    expect((await core.getResource(alice, operation.resourceUid)).settlement?.exitDeadline).toBe(
      new Date(startMs + 65000).toISOString(),
    );
  });
});

test("cross-route key conflicts hide unreadable results and disclosed outcomes replay with read-only permissions", async () => {
  let canCreate = true,
    canReadOperation = true;
  const { makeCore, makeSettlement } = await fixture(async (_, action) => {
    if (action.kind === "resource.create") return canCreate;
    if (action.kind === "operation.read") return canReadOperation;
    return true;
  });
  const settlement = makeSettlement();
  const core = makeCore({ settlement });
  const create = write();
  const input = { ...namespace("visible"), settlement: { offering: offeringRef(free) } };
  const created = await core.createResource(alice, input, create);
  await core.runNextOperation();
  canCreate = false;
  expect(await core.createResource(alice, input, create)).toMatchObject({
    status: 200,
    operation: { id: created.operation.id },
  });
  await problem(core.createResource(alice, input, write()), 403, "forbidden");
  // Reuse the same global key for a distinct route. Only a caller who can
  // still read the prior Operation may learn that its key conflicts.
  const collision = { ...openKey(), idempotencyKey: create.idempotencyKey };
  await expect(settlement.openAllowance(alice, walletInput(), collision)).rejects.toMatchObject({
    status: 409,
    problemName: "idempotency-conflict",
    operationId: created.operation.id,
  });
  canReadOperation = false;
  await problem(settlement.openAllowance(alice, walletInput(), collision), 404, "not-found");
});

test("a retired payment method cannot fund, but its existing Allowance can still close", async () => {
  const { makeSettlement, rails } = await fixture();
  const first = makeSettlement();
  const { allowance } = await first.openAllowance(alice, walletInput(), openKey());
  const retired = makeSettlement({
    paymentRails: [rails.checkout],
    retiredPaymentRails: [rails.wallet],
    offerings: [free],
    historicalOfferings: [paid],
  });
  await problem(
    retired.fundAllowance(alice, allowance.id, { addAmount: "1" }, fundKey(allowance.id)),
    409,
    "allowance-state-conflict",
  );
  expect(await retired.closeAllowance(alice, allowance.id, closeKey(allowance.id))).toMatchObject({
    status: 200,
    allowance: { status: "closed", settlement: { refundedAmount: "10" } },
  });
});

test("update:false rejects even unchanged spec without an Operation and failed refresh retains stored state", async () => {
  const { makeCore } = await fixture();
  const immutable = requireValue(listEdgeFormDefinitions().find((f) => f.form === form));
  const unavailable = createSimulatedEdgeBackend({
    onObserve: () => {
      throw new Error("Target unavailable");
    },
  });
  const core = makeCore({ forms: [{ ...immutable, update: false }], backend: unavailable });
  const { operation } = await core.createResource(alice, namespace("immutable"), write());
  await core.runNextOperation();
  const uid = operation.resourceUid,
    before = await core.getResource(alice, uid);
  await problem(
    core.updateResource(alice, uid, { spec: {} }, updateKey(uid, 1)),
    422,
    "invalid-spec",
  );
  await expect(core.getResource(alice, uid, { refresh: true })).rejects.toMatchObject({
    status: 503,
    problemName: "temporarily-unavailable",
    retryAfter: 1,
  });
  expect(await core.getResource(alice, uid)).toEqual(before);
  expect(
    (await core.listOperations(alice, { limit: 1, resourceUid: uid })).items.map((op) => op.id),
  ).toEqual([operation.id]);
});

test("scheduled execution converges without polling the execution backend from GET", async () => {
  const { makeCore } = await fixture();
  const scheduled: Promise<void>[] = [];
  let creates = 0;
  const backend = createSimulatedEdgeBackend({
    onCreate: (_, proceed) => {
      creates++;
      return proceed();
    },
  });
  const core = makeCore({
    backend,
    scheduleExecution: (work) => {
      scheduled.push(work);
    },
  });
  const { status, operation } = await core.createResource(alice, namespace("scheduled"), write());
  expect(status).toBe(202);
  expect(scheduled).toHaveLength(1);
  await Promise.all(scheduled);
  expect((await core.getOperation(alice, operation.id)).status).toBe("succeeded");
  expect(creates).toBe(1);
  expect(await core.drainPendingOperations()).toBe(0);
});

test("persists the original funding intent before rail dispatch and anchors close-key retention at completion", async () => {
  const { makeSettlement, makeCore, clock, sql, store, rails, advance } = await fixture();
  const key = openKey();
  const wallet = {
    ...rails.wallet,
    open: async (...args: Parameters<typeof rails.wallet.open>) => {
      const [context] = args;
      const reserved = await sql.query(
        "SELECT status, kind FROM tf_v1_allowance_fundings WHERE principal=? AND allowance_id=? AND attempt_id=?",
        [context.principal.principal, context.allowanceId, context.attemptId],
      );
      expect(reserved).toEqual([{ status: "pending", kind: "open" }]);
      expect(
        (
          await store.checkIdempotency(
            alice.principal,
            key.idempotencyKey,
            key.requestFingerprint,
            clock().getTime(),
          )
        ).kind,
      ).toBe("hit");
      return rails.wallet.open(...args);
    },
  };
  const settlement = makeSettlement({
    paymentRails: [wallet, rails.checkout],
    replayWindowSeconds: 2,
  });
  const core = makeCore({ settlement });
  const { allowance } = await settlement.openAllowance(alice, walletInput(), key);
  const close = closeKey(allowance.id);
  await core.createResource(alice, bound("closing-with-hold", allowance.id), write());
  expect((await settlement.closeAllowance(alice, allowance.id, close)).status).toBe(202);
  advance(2200);
  expect((await settlement.closeAllowance(alice, allowance.id, close)).status).toBe(202);
  await core.runNextOperation();
  advance(1900);
  expect(await settlement.closeAllowance(alice, allowance.id, close)).toMatchObject({
    status: 200,
    allowance: { status: "closed", billedAmount: "2" },
  });
});

test("immediate decline leaves the key retryable, accepted async failure replays its 402", async () => {
  const { makeSettlement, rails } = await fixture();
  const settlement = makeSettlement();
  const syncKey = openKey(),
    input = walletInput();
  rails.setWalletBalance(alice.principal, "0");
  await problem(settlement.openAllowance(alice, input, syncKey), 402, "payment-failed");
  expect((await settlement.listAllowances(alice)).items).toEqual([]);
  expect((await settlement.getBillingSummary(alice)).currencies).toEqual([]);
  rails.setWalletBalance(alice.principal, "10");
  expect(await settlement.openAllowance(alice, input, syncKey)).toMatchObject({
    status: 200,
    allowance: { status: "active" },
  });
  const asyncKey = openKey(),
    checkout = { ...input, method: rails.checkout.support.method };
  const { allowance } = await settlement.openAllowance(alice, checkout, asyncKey);
  const attempt = requireValue(
    [...rails.attempts.values()].find((x) => x.allowanceId === allowance.id),
  );
  rails.failAttempt(attempt.attemptId, "Card declined");
  expect(await settlement.getAllowance(alice, allowance.id)).toMatchObject({
    status: "closed",
    maxAmount: "0",
    settlement: { closeReason: "funding_failed" },
  });
  await expect(settlement.openAllowance(alice, checkout, asyncKey)).rejects.toMatchObject({
    status: 402,
    problemName: "payment-failed",
    detail: "Payment authorization declined",
  });
});

test("records the exact 18-digit invoice cap and rounds an above-safe-integer quantity using the pinned revision", async () => {
  const { makeCore, makeSettlement, rails, clock } = await fixture();
  const invoice = rails.invoice;
  const large: Offering = {
    ...paid,
    acceptedMethods: [invoice.support.method],
    components: [
      { kind: "metered", id: "reads", meter, unitPrice: "0.00000001", unitQuantity: "1" },
    ],
    billingPrecision: 8,
  };
  const settlement = makeSettlement({
    paymentRails: [invoice],
    offerings: [large],
    historicalOfferings: [],
  });
  const core = makeCore({ settlement });
  const { allowance } = await settlement.openAllowance(
    alice,
    { method: invoice.support.method, asset: "USD", maxAmount: "999999999999999999.99999999" },
    openKey(),
  );
  const { operation } = await core.createResource(alice, bound("large", allowance.id), write());
  await core.runNextOperation();
  const point = clock().toISOString();
  await settlement.recordMeteredUsage({
    principal: alice,
    resourceUid: operation.resourceUid,
    meter,
    quantity: "9007199254740993",
    periodStart: point,
    periodEnd: point,
    dedupeKey: "exact-meter",
  });
  expect(await settlement.getAllowance(alice, allowance.id)).toMatchObject({
    chargedAmount: "90071992.54740993",
    availableAmount: "999999999909928007.45259006",
  });
});

test("reconciliation after the financial deadline cannot recapture a released hold on late success", async () => {
  const { makeCore, makeSettlement, advance } = await fixture();
  const settlement = makeSettlement({ reconcileLimitSeconds: 2 });
  const backend = createSimulatedEdgeBackend({
    onCreate: async (_, proceed) => {
      await proceed();
      return { status: "pending", effect: "unknown" };
    },
  });
  const core = makeCore({ settlement, backend, limits: { operationTimeoutSeconds: 60 } });
  const { allowance } = await settlement.openAllowance(alice, walletInput(), openKey());
  const { operation } = await core.createResource(
    alice,
    bound("late-success", allowance.id),
    write(),
  );
  expect(await core.runNextOperation()).toMatchObject({
    status: "pending",
    settlement: { status: "held" },
  });
  advance(3000);
  expect(await settlement.getAllowance(alice, allowance.id)).toMatchObject({
    heldAmount: "0",
    availableAmount: "10",
    chargedAmount: "0",
  });
  expect(await core.getOperation(alice, operation.id)).toMatchObject({
    status: "pending",
    settlement: { status: "released" },
  });
  expect(await core.runNextOperation()).toMatchObject({
    status: "succeeded",
    settlement: { status: "released" },
  });
  expect((await settlement.listAllowanceUsage(alice, allowance.id, { limit: 10 })).items).toEqual(
    [],
  );
});

test("a restart recovers the same rail identity on either side of the first dispatch", async () => {
  for (const afterPayment of [false, true]) {
    const { makeSettlement, rails, newStore } = await fixture();
    const identities: string[] = [];
    const wallet = {
      ...rails.wallet,
      open: async (...args: Parameters<typeof rails.wallet.open>) => {
        identities.push(args[0].attemptId);
        if (identities.length === 1) {
          if (afterPayment) await rails.wallet.open(...args);
          throw new Error("Dropped the first request or its acknowledgement");
        }
        return rails.wallet.open(...args);
      },
    };
    const options = { paymentRails: [wallet, rails.checkout] };
    const key = openKey(),
      input = walletInput();
    const interrupted = await makeSettlement(options).openAllowance(alice, input, key);
    expect(interrupted).toMatchObject({
      status: 202,
      allowance: { maxAmount: "0", status: "pending" },
    });
    const recovered = makeSettlement({ ...options, store: newStore() });
    expect(await recovered.getAllowance(alice, interrupted.allowance.id)).toMatchObject({
      maxAmount: "10",
      status: "active",
    });
    expect(identities).toHaveLength(2);
    expect(identities[0]).toBe(identities[1]);
    expect((await recovered.openAllowance(alice, input, key)).status).toBe(200);
    // Wallet holds stay reserved until close. Exactly one reservation is released.
    await recovered.closeAllowance(
      alice,
      interrupted.allowance.id,
      closeKey(interrupted.allowance.id),
    );
    expect(rails.getWalletBalance(alice.principal)).toBe("1000");
  }
});

test("buffered meter intake drains valid pre-stop readings before closing the financial ledger", async () => {
  let drained = false;
  const { makeCore, makeSettlement, clock, advance } = await fixture();
  const settlement = makeSettlement({
    usageDelayLimitSeconds: 10,
    meteringDrained: async () => drained,
  });
  const core = makeCore({ settlement });
  const { allowance } = await settlement.openAllowance(alice, walletInput(), openKey());
  const { operation } = await core.createResource(alice, bound("drain", allowance.id), write());
  await core.runNextOperation();
  const start = clock().toISOString();
  advance(1000);
  const close = closeKey(allowance.id),
    stop = clock().toISOString();
  expect((await settlement.closeAllowance(alice, allowance.id, close)).status).toBe(202);
  await settlement.recordMeteredUsage({
    principal: alice,
    resourceUid: operation.resourceUid,
    meter,
    quantity: "3",
    periodStart: start,
    periodEnd: stop,
    dedupeKey: "drained",
  });
  expect((await settlement.getAllowance(alice, allowance.id)).status).toBe("closing");
  drained = true;
  expect(await settlement.closeAllowance(alice, allowance.id, close)).toMatchObject({
    status: 200,
    allowance: { status: "closed", settlement: { finalAmount: "3" } },
  });
});

test("a restart with shorter replay limits honors the window promised before completion", async () => {
  const { makeCore, makeSettlement, rails, advance } = await fixture();
  const original = makeCore({ limits: { replayWindowSeconds: 20 } });
  const key = write();
  const body = namespace("retained");
  const { operation } = await original.createResource(alice, body, key);
  const checkout = { ...walletInput(), method: rails.checkout.support.method };
  const open = openKey();
  const { allowance } = await makeSettlement({ replayWindowSeconds: 20 }).openAllowance(
    alice,
    checkout,
    open,
  );
  const attempt = requireValue(
    [...rails.attempts.values()].find((item) => item.allowanceId === allowance.id),
  );
  advance(15000);
  const core = makeCore({ limits: { replayWindowSeconds: 1 } });
  const settlement = makeSettlement({ replayWindowSeconds: 1 });
  await core.runNextOperation();
  rails.completeAttempt(attempt.attemptId);
  await settlement.completePendingFunding(alice, allowance.id, attempt.attemptId);
  advance(6000);
  expect(await core.createResource(alice, body, key)).toMatchObject({
    status: 200,
    operation: { id: operation.id, status: "succeeded" },
  });
  expect(await settlement.openAllowance(alice, checkout, open)).toMatchObject({
    status: 200,
    allowance: { id: allowance.id, status: "active" },
  });
});

test("a top-up dispatch interrupted before the rail journal cannot escape a financially closed Allowance", async () => {
  const { makeSettlement, rails } = await fixture();
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let calls = 0;
  const wallet = {
    ...rails.wallet,
    fund: async (...args: Parameters<typeof rails.wallet.fund>) => {
      if (++calls > 1) throw new Error("Rail transport unavailable during recovery");
      started.resolve();
      await release.promise;
      return rails.wallet.fund(...args);
    },
  };
  const settlement = makeSettlement({ paymentRails: [wallet, rails.checkout] });
  const { allowance } = await settlement.openAllowance(alice, walletInput(), openKey());
  const fund = fundKey(allowance.id);
  const inFlight = settlement.fundAllowance(alice, allowance.id, { addAmount: "2" }, fund);
  await started.promise;
  try {
    const close = await settlement.closeAllowance(alice, allowance.id, closeKey(allowance.id));
    expect(close.allowance).toMatchObject({ status: "closing", settlement: null });
    expect(rails.getWalletBalance(alice.principal)).toBe("990");
  } finally {
    release.resolve();
  }
  await problem(inFlight, 402, "payment-failed");
  expect(await settlement.getAllowance(alice, allowance.id)).toMatchObject({
    status: "closed",
    settlement: { refundedAmount: "12" },
  });
  expect(rails.getWalletBalance(alice.principal)).toBe("1000");
});

test("admission rechecks Payment Method amount and window ceilings after competing top-up confirmation", async () => {
  let raced: (() => Promise<void>) | undefined;
  const { makeSettlement, rails } = await fixture(async (_, action) => {
    if (action.kind === "allowance.fund" && raced) {
      const run = raced;
      raced = undefined;
      await run();
    }
    return true;
  });
  const wallet = {
    ...rails.wallet,
    support: { ...rails.wallet.support, maxAmount: "12", maxWindowSeconds: 125 },
  };
  const settlement = makeSettlement({ paymentRails: [wallet, rails.checkout] });
  for (const [first, second] of [
    [{ addAmount: "2" }, { addAmount: "1" }],
    [{ extendSeconds: 4 }, { extendSeconds: 2 }],
  ] as const) {
    const { allowance } = await settlement.openAllowance(alice, walletInput(), openKey());
    raced = async () => {
      expect(
        (await settlement.fundAllowance(alice, allowance.id, first, fundKey(allowance.id))).status,
      ).toBe(200);
    };
    await problem(
      settlement.fundAllowance(alice, allowance.id, second, fundKey(allowance.id)),
      422,
      "invalid-spec",
    );
  }
});

test("idempotent open racing another actor of the same Principal rechecks winner visibility", async () => {
  const limited = { ...alice, actor: "restricted" };
  let another: (() => Promise<void>) | undefined;
  const { makeSettlement } = await fixture(async (p, action) => {
    if (action.kind === "allowance.create" && p.actor === "restricted" && another) {
      const run = another;
      another = undefined;
      await run();
    }
    return p.actor !== "restricted" || action.kind !== "allowance.read";
  });
  const settlement = makeSettlement();
  const key = openKey();
  another = async () => {
    await settlement.openAllowance(alice, walletInput(), key);
  };
  await problem(
    settlement.openAllowance(limited, walletInput("11"), {
      ...openKey(),
      idempotencyKey: key.idempotencyKey,
    }),
    404,
    "not-found",
  );
  expect((await settlement.listAllowances(alice)).items).toHaveLength(1);
});

test("late expiry starts cancellation replay retention at actual observation time", async () => {
  const { makeSettlement, rails, advance, clock, sql } = await fixture();
  const settlement = makeSettlement({ replayWindowSeconds: 2 });
  const open = await settlement.openAllowance(
    alice,
    { ...walletInput(), method: rails.checkout.support.method, windowSeconds: 2 },
    openKey(),
  );
  const attempt = requireValue([...rails.attempts.values()][0]);
  rails.completeAttempt(attempt.attemptId);
  await settlement.getAllowance(alice, open.allowance.id);
  const fund = fundKey(open.allowance.id);
  expect(
    (await settlement.fundAllowance(alice, open.allowance.id, { addAmount: "1" }, fund)).status,
  ).toBe(202);
  advance(12000);
  expect(await settlement.getAllowance(alice, open.allowance.id)).toMatchObject({
    status: "closing",
    stoppedAt: new Date(startMs + 2000).toISOString(),
  });
  const [registered] = await sql.query(
    "SELECT retain_until_ms FROM tf_v1_idempotency WHERE principal=? AND key=?",
    [alice.principal, fund.idempotencyKey],
  );
  expect(Number(registered?.retain_until_ms)).toBeGreaterThanOrEqual(clock().getTime() + 2000);
  await problem(
    settlement.fundAllowance(alice, open.allowance.id, { addAmount: "1" }, fund),
    402,
    "payment-failed",
  );
});

test("an action exactly spending its last hold leaves the Allowance active", async () => {
  const { makeSettlement, makeCore } = await fixture();
  const actions = { ...paid, components: paid.components.filter((c) => c.kind === "action") };
  const settlement = makeSettlement({ offerings: [actions], usageDelayLimitSeconds: 0 });
  expect(settlement.getSettlementDiscovery().usageDelayLimitSeconds).toBe(1);
  const core = makeCore({ settlement });
  const { allowance } = await settlement.openAllowance(alice, walletInput("2"), openKey());
  await core.createResource(alice, bound("exact-action", allowance.id), write());
  expect(await core.runNextOperation()).toMatchObject({ settlement: { status: "captured" } });
  expect(await settlement.getAllowance(alice, allowance.id)).toMatchObject({
    status: "active",
    heldAmount: "0",
    availableAmount: "0",
    stoppedAt: null,
  });
  expect(
    (await settlement.closeAllowance(alice, allowance.id, closeKey(allowance.id))).status,
  ).toBe(200);
});

test("publication rejects action or metered charges finer than the accepted rail's quantum", async () => {
  const { makeSettlement, rails } = await fixture();
  const wallet = { ...rails.wallet, settlementQuantum: "0.000001" };
  const options = { paymentRails: [wallet, rails.checkout] };
  for (const c of [
    { kind: "action", id: "create", action: "create", price: "0.00000001" },
    { kind: "metered", id: "reads", meter, unitPrice: "0.000001", unitQuantity: "100" },
  ] as const) {
    const o = { ...paid, billingPrecision: 8, components: [c] };
    expect(() => makeSettlement({ ...options, offerings: [o] })).toThrow("Invalid active Offering");
  }
  expect(() =>
    makeSettlement({ ...options, offerings: [{ ...paid, billingPrecision: 2 }] }),
  ).not.toThrow();
});

test("the last hold capture exhausts only when metering previously incurred unpaid overflow", async () => {
  const { makeCore, makeSettlement, advance, clock } = await fixture();
  const settlement = makeSettlement(),
    core = makeCore({ settlement });
  const { allowance } = await settlement.openAllowance(alice, walletInput("4"), openKey());
  const { operation } = await core.createResource(alice, bound("last-hold", allowance.id), write());
  await core.runNextOperation();
  const uid = operation.resourceUid;
  await core.updateResource(alice, uid, { spec: {}, force: true }, updateKey(uid, 1));
  advance(1000);
  const instant = clock().toISOString();
  await settlement.recordMeteredUsage({
    principal: alice,
    resourceUid: uid,
    meter,
    quantity: "12",
    periodStart: instant,
    periodEnd: instant,
    dedupeKey: "unpaid",
  });
  expect(await settlement.getAllowance(alice, allowance.id)).toMatchObject({
    status: "active",
    availableAmount: "0",
    heldAmount: "1",
    stoppedAt: null,
  });
  advance(1000);
  await core.runNextOperation();
  expect(await settlement.getAllowance(alice, allowance.id)).toMatchObject({
    status: "exhausted",
    heldAmount: "0",
    chargedAmount: "4",
    stoppedAt: clock().toISOString(),
  });
});

test("each half of a crossing metered interval rounds its cumulative quantity just once", async () => {
  const { makeCore, makeSettlement, advance, clock } = await fixture();
  const cents: Offering = {
    ...paid,
    components: [{ kind: "metered", id: "reads", meter, unitPrice: "0.007", unitQuantity: "1000" }],
  };
  const settlement = makeSettlement({ offerings: [cents], usageDelayLimitSeconds: 0 });
  const core = makeCore({ settlement });
  const a = (await settlement.openAllowance(alice, walletInput("2"), openKey())).allowance;
  const b = (await settlement.openAllowance(alice, walletInput("2"), openKey())).allowance;
  const { operation } = await core.createResource(alice, bound("round-per-bucket", a.id), write());
  await core.runNextOperation();
  const start = clock().toISOString();
  advance(30000);
  await settlement.changeResourceBilling(
    alice,
    operation.resourceUid,
    { allowanceId: b.id },
    billingKey(operation.resourceUid, 1),
  );
  advance(30000);
  const periodEnd = clock().toISOString();
  const sample = (quantity: string, dedupeKey: string) =>
    settlement.recordMeteredUsage({
      principal: alice,
      resourceUid: operation.resourceUid,
      meter,
      quantity,
      periodStart: start,
      periodEnd,
      dedupeKey,
    });
  for (const [i, qty, ceiling] of [
    [1, "500", "0.01"],
    [2, "500", "0.01"],
    [3, "2000", "0.02"],
    [4, "2", "0.02"],
  ] as const) {
    await sample(qty, String(i));
    for (const id of [a.id, b.id])
      expect((await settlement.getAllowance(alice, id)).chargedAmount).toBe(ceiling);
  }
  const closed = await settlement.closeAllowance(alice, b.id, closeKey(b.id));
  expect(closed).toMatchObject({ status: 200, allowance: { settlement: { finalAmount: "0.02" } } });
});

test("a slower synchronous decline cannot erase a 202 open already returned by a racing replay", async () => {
  const { makeSettlement, rails } = await fixture();
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let calls = 0;
  const wallet = {
    ...rails.wallet,
    open: async () => {
      if (++calls === 1) {
        entered.resolve();
        await release.promise;
        return { status: "failed", detail: "Funding unavailable" } as const;
      }
      return { status: "pending", nextAction: null } as const;
    },
  };
  const settlement = makeSettlement({ paymentRails: [wallet, rails.checkout] });
  const key = openKey(),
    first = settlement.openAllowance(alice, walletInput(), key);
  await entered.promise;
  const pending = await settlement.openAllowance(alice, walletInput(), key);
  expect(pending.status).toBe(202);
  release.resolve();
  await problem(first, 402, "payment-failed");
  expect(await settlement.getAllowance(alice, pending.allowance.id)).toMatchObject({
    status: "closed",
    failureMessage: "Funding unavailable",
  });
  await problem(settlement.openAllowance(alice, walletInput(), key), 402, "payment-failed");
  expect(calls).toBe(2);
});

test("a replay that returns 202 for a top-up before its first response preserves the eventual decline", async () => {
  const { makeSettlement, rails } = await fixture();
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let calls = 0;
  const wallet = {
    ...rails.wallet,
    fund: async () => {
      calls++;
      entered.resolve();
      await release.promise;
      return { status: "failed", detail: "Top-up declined" } as const;
    },
  };
  const settlement = makeSettlement({ paymentRails: [wallet, rails.checkout] });
  const { allowance } = await settlement.openAllowance(alice, walletInput(), openKey());
  const key = fundKey(allowance.id),
    topup = () => settlement.fundAllowance(alice, allowance.id, { addAmount: "2" }, key);
  const first = topup();
  await entered.promise;
  expect((await topup()).status).toBe(202);
  release.resolve();
  await problem(first, 402, "payment-failed");
  await problem(topup(), 402, "payment-failed");
  expect(calls).toBe(1);
});

test("historical Stripe failure details stay private on Allowance reads and 402 replay", async () => {
  const { makeSettlement, rails, sql } = await fixture();
  const settlement = makeSettlement(),
    key = openKey(),
    input = { ...walletInput(), method: rails.checkout.support.method };
  const { allowance } = await settlement.openAllowance(alice, input, key);
  const attempt = requireValue([...rails.attempts.values()][0]);
  rails.failAttempt(attempt.attemptId, "declined");
  await settlement.getAllowance(alice, allowance.id);
  const legacy = "provider diagnostic previously persisted";
  await sql.run("UPDATE tf_v1_allowances SET failure_message=? WHERE id=?", [legacy, allowance.id]);
  await sql.run("UPDATE tf_v1_idempotency SET response_json=? WHERE principal=? AND key=?", [
    JSON.stringify({ detail: legacy }),
    alice.principal,
    key.idempotencyKey,
  ]);
  expect((await settlement.getAllowance(alice, allowance.id)).failureMessage).toBe(
    "Payment checkout failed",
  );
  expect((await settlement.listAllowances(alice)).items[0]?.failureMessage).toBe(
    "Payment checkout failed",
  );
  await expect(settlement.openAllowance(alice, input, key)).rejects.toMatchObject({
    status: 402,
    detail: "Payment checkout failed",
  });
});
