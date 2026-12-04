import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createMemoryObjectStore } from "../../src/objects-mem.ts";
import type { JsonObject, Sql } from "../../src/ports.ts";
import { createSqliteSql } from "../../src/sql-sqlite.ts";
import {
  createTakoformV1CoreEngine,
  type TakoformV1CoreEngineOptions,
} from "../../src/takoform-v1/core-engine.ts";
import { EDGE_FORM_URLS as forms } from "../../src/takoform-v1/edge-catalog.ts";
import {
  createSimulatedEdgeBackend,
  listEdgeFormDefinitions,
} from "../../src/takoform-v1/edge-forms.ts";
import { applyTakoformV1Schema } from "../../src/takoform-v1/schema.ts";
import { createTakoformV1Store } from "../../src/takoform-v1/store.ts";

const owner = { principal: "alice", label: null };
const key = (expectedGeneration?: number) => ({
  idempotencyKey: crypto.randomUUID(),
  ...(expectedGeneration !== undefined && { expectedGeneration }),
});
async function fixture(db: Database, limits?: Partial<TakoformV1CoreEngineOptions["limits"]>) {
  const sql = createSqliteSql(db);
  await applyTakoformV1Schema(sql);
  let time = Date.parse("2026-12-04T10:00:00Z");
  const cursorKey = new Uint8Array(32).fill(7);
  const store = createTakoformV1Store({
    sql,
    cursorKey,
    privateInputsSealKey: cursorKey,
    nowMs: () => time,
  });
  const make = (options: Partial<TakoformV1CoreEngineOptions> = {}) =>
    createTakoformV1CoreEngine({
      store,
      sql,
      cursorKey,
      clock: () => new Date(time),
      objects: createMemoryObjectStore(),
      backend: createSimulatedEdgeBackend(),
      authorize: () => true,
      baseUrl: "https://host.test/v1",
      autoExecute: false,
      leaseMs: 100,
      ...(limits && { limits }),
      privateInputs: true,
      ...options,
    });
  return {
    sql,
    store,
    cursorKey,
    make,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

test("an expired unsent operation fails without dispatch, a dispatched operation remains busy until target evidence", async () => {
  using db = new Database(":memory:");
  const { make, advance } = await fixture(db, { operationTimeoutSeconds: 1 });
  let dispatches = 0;
  let fenced = false;
  const backend = createSimulatedEdgeBackend({
    onCreate: () => {
      dispatches++;
      return { status: "pending", effect: "unknown" };
    },
    onReconcile: (ctx) => {
      expect(ctx.timedOut).toBe(true);
      return {
        status: "failed",
        effect: "unknown",
        ...(fenced && { fenced: true }),
        error: { code: "execution_failed", message: "Uncertain." },
      };
    },
  });
  const core = make({ backend });
  expect(core.getDiscovery().limits.operationTimeoutSeconds).toBeUndefined();
  expect(
    make({ backend: { ...backend, supportsTargetFencing: true } }).getDiscovery().limits
      .operationTimeoutSeconds,
  ).toBe(1);
  const create = (name: string) =>
    core.createResource(owner, { form: forms.EdgeKVNamespace, name, spec: {} }, key());
  await create("unsent");
  advance(1000);
  expect(await core.runNext()).toMatchObject({
    status: "failed",
    effect: "none",
    error: { code: "operation_timeout" },
  });
  expect(dispatches).toBe(0);
  const { operation } = await create("sent");
  expect(await core.runNext()).toMatchObject({ status: "pending" });
  advance(1000);
  expect(await core.runNext()).toMatchObject({
    status: "pending",
    reconciling: true,
    effect: "unknown",
  });
  await expect(core.deleteResource(owner, operation.resourceUid, key(1))).rejects.toMatchObject({
    status: 409,
    problemName: "resource-busy",
  });
  fenced = true;
  advance(101);
  expect(await core.runNext()).toMatchObject({
    status: "failed",
    effect: "unknown",
    error: { code: "operation_timeout" },
  });
  expect(dispatches).toBe(1);
});

test("the default claim lease covers the public HTTPS artifact deadline", async () => {
  using db = new Database(":memory:");
  const { store, sql, cursorKey } = await fixture(db);
  const core = createTakoformV1CoreEngine({
    store,
    sql,
    cursorKey,
    clock: () => new Date("2026-12-04T10:00:00Z"),
    objects: createMemoryObjectStore(),
    backend: createSimulatedEdgeBackend({
      onCreate: () => ({ status: "pending", effect: "unknown" }),
    }),
    authorize: () => true,
    baseUrl: "https://host.test/v1",
    autoExecute: false,
  });
  const { operation } = await core.createResource(
    owner,
    { form: forms.EdgeKVNamespace, name: "default-lease", spec: {} },
    key(),
  );
  await core.runNext();
  const row = (
    await sql.query("SELECT lease_until_ms FROM tf_v1_operations WHERE id=?", [operation.id])
  )[0];
  expect(Number(row?.lease_until_ms) - Date.parse(operation.createdAt)).toBe(35_000);
});

test("an active backend keeps its SQL claim while a bounded read crosses the first lease", async () => {
  using db = new Database(":memory:");
  const { make, store, advance } = await fixture(db);
  let signalRenewal: (() => void) | undefined;
  const renewed = new Promise<void>((resolve) => {
    signalRenewal = resolve;
  });
  const originalRenew = store.renewOperationLease.bind(store);
  store.renewOperationLease = async (...args) => {
    const held = await originalRenew(...args);
    if (held) signalRenewal?.();
    return held;
  };
  const core = make({
    leaseMs: 120,
    backend: createSimulatedEdgeBackend({
      async onCreate(_ctx, apply) {
        advance(90);
        await Promise.race([
          renewed,
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("lease heartbeat did not run")), 1_000),
          ),
        ]);
        advance(90);
        return apply();
      },
    }),
  });
  await core.createResource(
    owner,
    { form: forms.EdgeKVNamespace, name: "renewed-lease", spec: {} },
    key(),
  );
  expect(await core.runNext()).toMatchObject({ status: "succeeded" });
});

test("a drain pumps cooperative passes with one token and releases the claim at its budget", async () => {
  using db = new Database(":memory:");
  const { make, sql } = await fixture(db);
  const tokens: unknown[] = [];
  const claim = async (id: string) =>
    (
      await sql.query(
        "SELECT lease_token,lease_until_ms,dispatch_possible,reconciling,effect FROM tf_v1_operations WHERE id=?",
        [id],
      )
    )[0];
  const backend = createSimulatedEdgeBackend({
    async onCreate(ctx, apply) {
      tokens.push((await claim(ctx.operation.id))?.lease_token);
      await apply();
      return { status: "pending", effect: "partial" };
    },
    async onReconcile(ctx, read) {
      tokens.push((await claim(ctx.operation.id))?.lease_token);
      return tokens.length === 17 ? read() : { status: "pending", effect: "partial" };
    },
  });
  const core = make({ backend });
  const { operation } = await core.createResource(
    owner,
    { form: forms.EdgeKVNamespace, name: "cooperative", spec: {} },
    key(),
  );
  expect(await core.drainPendingOperations()).toBe(1);
  expect(tokens).toHaveLength(16);
  expect(tokens[0]).toEqual(expect.any(String));
  expect(new Set(tokens).size).toBe(1);
  expect(await claim(operation.id)).toEqual({
    lease_token: null,
    lease_until_ms: Date.parse(operation.createdAt),
    dispatch_possible: 1,
    reconciling: 0,
    effect: "partial",
  });
  expect(await core.drainPendingOperations()).toBe(1);
  expect(tokens).toHaveLength(17);
  expect(tokens[16]).toEqual(expect.any(String));
  expect(tokens[16]).not.toBe(tokens[0]);
  expect(await core.getOperation(owner, operation.id)).toMatchObject({ status: "succeeded" });
});

test("unknown after cooperative progress keeps the full lease backoff", async () => {
  using db = new Database(":memory:");
  const { make, sql, advance } = await fixture(db);
  const core = make({
    backend: createSimulatedEdgeBackend({
      onCreate: () => ({ status: "pending", effect: "partial" }),
      onReconcile: () => {
        advance(25);
        return { status: "pending", effect: "unknown" };
      },
    }),
  });
  const { operation } = await core.createResource(
    owner,
    { form: forms.EdgeKVNamespace, name: "cooperative-unknown", spec: {} },
    key(),
  );
  expect(await core.runNext()).toMatchObject({
    status: "pending",
    effect: "unknown",
    reconciling: true,
  });
  expect(
    await sql.query("SELECT lease_token,lease_until_ms FROM tf_v1_operations WHERE id=?", [
      operation.id,
    ]),
  ).toEqual([
    { lease_token: expect.any(String), lease_until_ms: Date.parse(operation.createdAt) + 125 },
  ]);
  expect(await core.runNext()).toBeNull();
});

test("Container subset inheritance stages only declared values and keeps omitted fingerprints distinct", async () => {
  using db = new Database(":memory:");
  const { make, store, sql } = await fixture(db);
  const spec = {
    image: `registry.example.test/app@sha256:${"a".repeat(64)}`,
    httpPort: 8080,
    healthPath: "/health",
    workloadRevision: "r1",
    requiredSensitiveVars: ["FIRST", "SECOND"],
  };
  const inputs = { FIRST: "ready", SECOND: "sensitive-removed-value" };
  let fail = true;
  const core = make({
    backend: createSimulatedEdgeBackend({
      onUpdate: (ctx, proceed) => {
        expect(ctx.privateInputs).toEqual({ FIRST: "ready" });
        return fail
          ? {
              status: "failed",
              effect: "none",
              error: { code: "execution_failed", message: "Failed." },
            }
          : proceed();
      },
    }),
  });
  const { operation } = await core.createResource(
    owner,
    { form: forms.Container, name: "container", spec, privateInputs: inputs },
    key(),
  );
  // The ordinary boolean field named "ready" may coexist with a private value of "ready".
  expect(await core.runNext()).toMatchObject({ status: "succeeded" });
  const uid = operation.resourceUid;
  const update = { spec: { ...spec, requiredSensitiveVars: ["FIRST"] } };
  const firstKey = key(1);
  await core.updateResource(owner, uid, update, firstKey);
  await expect(
    core.updateResource(owner, uid, { ...update, privateInputs: { FIRST: "ready" } }, firstKey),
  ).rejects.toMatchObject({ status: 409, problemName: "idempotency-conflict" });
  expect(await store.getPrivateInputs(owner.principal, uid, "staged")).toEqual({ FIRST: "ready" });
  expect(
    JSON.stringify(await sql.query("SELECT sealed_json FROM tf_v1_private_inputs")),
  ).not.toContain(inputs.SECOND);
  expect(await core.runNext()).toMatchObject({ status: "failed" });
  expect(await store.getPrivateInputs(owner.principal, uid, "confirmed")).toEqual(inputs);
  fail = false;
  await core.updateResource(owner, uid, update, key(2));
  expect(await core.runNext()).toMatchObject({ status: "succeeded" });
  expect(await store.getPrivateInputs(owner.principal, uid, "confirmed")).toEqual({
    FIRST: "ready",
  });
});

test("caps normalized spec bytes before accepting work and bounds replacement snapshots before writing", async () => {
  using db = new Database(":memory:");
  const { make, sql } = await fixture(db);
  const core = make({
    backend: createSimulatedEdgeBackend({
      onObserve: () => ({ observed: { value: "x".repeat(1_900_000) }, output: {} }),
    }),
  });
  expect(core.getDiscovery().limits.maxRequestBytes).toBe(524288);
  expect(() => make({ limits: { maxRequestBytes: 750001 } })).toThrow();
  const oversized = {
    form: forms.WorkerVersion,
    name: "oversized",
    spec: {
      worker: { resourceUid: "worker" },
      bundle: { resourceUid: "bundle" },
      handlers: ["fetch"],
      vars: { DATA: Array(50).fill("字".repeat(5100)) },
    },
  };
  await expect(core.createResource(owner, oversized, key())).rejects.toMatchObject({
    status: 422,
    problemName: "invalid-spec",
  });
  expect(await sql.query("SELECT id FROM tf_v1_operations")).toHaveLength(0);
  const { operation } = await core.createResource(
    owner,
    { form: forms.EdgeKVNamespace, name: "ns", spec: {} },
    key(),
  );
  await core.runNext();
  const before = await core.getResource(owner, operation.resourceUid);
  await expect(
    core.getResource(owner, operation.resourceUid, { refresh: true }),
  ).rejects.toMatchObject({ status: 503 });
  expect(await core.getResource(owner, operation.resourceUid)).toEqual(before);
});

test("resource and operation list pages project visible rows with one query per batch", async () => {
  using db = new Database(":memory:");
  const { make, sql } = await fixture(db);
  let queries = 0;
  const counting: Sql = {
    ...sql,
    query: (...args) => {
      queries++;
      return sql.query(...args);
    },
  };
  const store = createTakoformV1Store({ sql: counting, cursorKey: new Uint8Array(32).fill(7) });
  const core = make({ sql: counting, store });
  for (let i = 0; i < 70; i++) {
    await core.createResource(
      owner,
      { form: forms.EdgeKVNamespace, name: `ns-${i}`, spec: {} },
      key(),
    );
  }
  queries = 0;
  expect((await core.listResources(owner)).items).toHaveLength(70);
  expect(queries).toBe(2);
  queries = 0;
  expect((await core.listOperations(owner)).items).toHaveLength(70);
  expect(queries).toBe(2);
});

test("WorkerDeployment admission reserves the Worker and serializes pending and serving attachments", async () => {
  using db = new Database(":memory:");
  const { make } = await fixture(db);
  const core = make();
  const create = (form: string, name: string, spec: JsonObject) =>
    core.createResource(owner, { form, name, spec }, key());
  const applied = async (form: string, name: string, spec: JsonObject) => {
    const { operation } = await create(form, name, spec);
    expect(await core.runNext()).toMatchObject({ id: operation.id, status: "succeeded" });
    return { resourceUid: operation.resourceUid };
  };
  const worker = await applied(forms.ModuleWorker, "worker", {});
  const otherWorker = await applied(forms.ModuleWorker, "other-worker", {});
  const bundle = await applied(forms.WorkerBundle, "bundle", {
    artifact: { url: "https://public.example.test/manifest", sha256: "a".repeat(64) },
  });
  const workerVersion = await applied(forms.WorkerVersion, "version", {
    worker,
    bundle,
    handlers: ["fetch", "scheduled", "queue"],
  });
  const versions = [{ workerVersion, weight: 10000 }];
  const conflict = { status: 409, problemName: "dependency-conflict" };
  await expect(
    create(forms.WorkerDeployment, "wrong-owner", { worker: otherWorker, versions }),
  ).rejects.toMatchObject(conflict);
  const dep = await create(forms.WorkerDeployment, "deployment", { worker, versions });
  await expect(
    create(forms.WorkerDeployment, "racing", { worker, versions }),
  ).rejects.toMatchObject(conflict);
  expect(await core.runNext()).toMatchObject({ id: dep.operation.id, status: "succeeded" });
  const deletion = () => core.deleteResource(owner, dep.operation.resourceUid, key(1));
  for (const [form, name, spec] of [
    [forms.WorkerEndpoint, "http", { worker }],
    [forms.WorkerCustomDomain, "domain", { worker, hostname: "api.example.test" }],
    [forms.WorkerCronTrigger, "cron", { worker, cron: "*/5 * * * *" }],
  ] as const) {
    const attachment = await create(form, name, spec);
    await expect(deletion()).rejects.toMatchObject(conflict);
    expect(await core.runNext()).toMatchObject({ status: "succeeded" });
    await expect(deletion()).rejects.toMatchObject(conflict);
    await core.deleteResource(owner, attachment.operation.resourceUid, key(1));
    await core.runNext();
  }
  await deletion();
  await expect(create(forms.WorkerEndpoint, "late-route", { worker })).rejects.toMatchObject({
    status: 409,
  });
});

test("a delayed native write cannot be overtaken after its SQL lease and operation timeout", async () => {
  using db = new Database(":memory:");
  const { make, advance } = await fixture(db, { operationTimeoutSeconds: 1 });
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const backend = createSimulatedEdgeBackend({
    async onCreate(_, apply) {
      entered.resolve();
      await resume.promise;
      return apply();
    },
  });
  const original = make({ backend });
  const recovery = make({ backend });
  const { operation } = await original.createResource(
    owner,
    {
      form: forms.ModuleWorker,
      name: "delayed",
      spec: {},
    },
    key(),
  );
  const late = original.runNext();
  await entered.promise;
  advance(1001);
  try {
    expect(await recovery.runNext()).toMatchObject({
      status: "pending",
      effect: "unknown",
      reconciling: true,
    });
    await expect(
      recovery.updateResource(owner, operation.resourceUid, { spec: {}, force: true }, key(1)),
    ).rejects.toMatchObject({ problemName: "resource-busy" });
  } finally {
    resume.resolve();
    await late;
  }
  advance(101);
  expect(await recovery.runNext()).toMatchObject({ id: operation.id, status: "succeeded" });
  expect((await recovery.getResource(owner, operation.resourceUid)).confirmed?.generation).toBe(1);
});

test("an unchanged WorkerVersion repairs undeclared secrets retained from an older ledger", async () => {
  using db = new Database(":memory:");
  const { make, store } = await fixture(db);
  const dispatched: Readonly<Record<string, string>>[] = [];
  const target = createSimulatedEdgeBackend({
    onUpdate(ctx, apply) {
      dispatched.push(ctx.privateInputs);
      return apply();
    },
  });
  // Seed the old Host's extra encrypted value while the native Version has only the declared key.
  const legacy = make({
    forms: listEdgeFormDefinitions().map((form) =>
      form.form === forms.WorkerVersion ? { ...form, validatePrivateInputs() {} } : form,
    ),
    backend: {
      ...target,
      create: (ctx) =>
        target.create(
          ctx.resource.form === forms.WorkerVersion
            ? { ...ctx, privateInputs: { TOKEN: "original-key" } }
            : ctx,
        ),
    },
  });
  const create = async (
    form: string,
    name: string,
    spec: JsonObject,
    privateInputs?: Record<string, string>,
  ) => {
    const { operation } = await legacy.createResource(
      owner,
      { form, name, spec, ...(privateInputs && { privateInputs }) },
      key(),
    );
    expect(await legacy.runNext()).toMatchObject({ id: operation.id, status: "succeeded" });
    return { resourceUid: operation.resourceUid };
  };
  const worker = await create(forms.ModuleWorker, "worker", {});
  const bundle = await create(forms.WorkerBundle, "bundle", {
    artifact: { url: "https://public.example.test/manifest", sha256: "a".repeat(64) },
  });
  const spec = { worker, bundle, handlers: ["fetch"], requiredSensitiveVars: ["TOKEN"] };
  const { resourceUid } = await create(forms.WorkerVersion, "version", spec, {
    TOKEN: "original-key",
    RETIRED: "obsolete-key",
  });
  const core = make({ backend: target });
  await expect(
    core.updateResource(
      owner,
      resourceUid,
      { spec: { ...spec, requiredSensitiveVars: [] } },
      key(1),
    ),
  ).rejects.toMatchObject({ status: 422 });
  await expect(
    core.updateResource(owner, resourceUid, { spec, privateInputs: { TOKEN: "rotated" } }, key(1)),
  ).rejects.toMatchObject({ status: 422 });
  expect(await core.updateResource(owner, resourceUid, { spec }, key(1))).toMatchObject({
    status: 202,
  });
  expect(await core.runNext()).toMatchObject({ status: "succeeded", generation: 2 });
  expect(dispatched).toEqual([{ TOKEN: "original-key" }]);
  expect(await store.getPrivateInputs(owner.principal, resourceUid, "confirmed")).toEqual({
    TOKEN: "original-key",
  });
  expect(await core.updateResource(owner, resourceUid, { spec }, key(2))).toEqual({ status: 204 });
});
