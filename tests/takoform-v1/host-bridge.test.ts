import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createMemoryObjectStore } from "../../src/objects-mem.ts";
import { createSqliteSql } from "../../src/sql-sqlite.ts";
import { parseTakoformV1ApplicationConfig } from "../../src/takoform-v1/config.ts";
import { EDGE_FORM_URLS } from "../../src/takoform-v1/edge-catalog.ts";
import { adaptV2BackendToV1, getEdgeFormDefinition } from "../../src/takoform-v1/edge-forms.ts";
import {
  createTakoformV1Application,
  createTakoformV1Host,
  type TakoformV1HostOptions,
} from "../../src/takoform-v1/host.ts";
import { applyTakoformV1Schema } from "../../src/takoform-v1/schema.ts";
import type { Operation, TakoformV1FormBackend } from "../../src/takoform-v1/types.ts";
import { createWorkerBundleForm } from "../../src/takoform-v2/forms/worker-bundle-backend.ts";
import { createInternalV2ModuleWorkerForm } from "../../src/takoform-v2/module-worker-lifecycle-backend.ts";

const baseUrl = "https://takoserver.example/v1";
const principal = { principal: "bridge-test", label: null };
const absentWorker = { observed: { activeDeploymentUid: null, ready: false }, output: {} };
const observed = async () => absentWorker;

function options(db: Database, form: string = EDGE_FORM_URLS.ModuleWorker): TakoformV1HostOptions {
  const definition = getEdgeFormDefinition(form);
  if (!definition) throw new TypeError("Unknown test Form");
  return {
    baseUrl,
    auth: { authenticate: async () => principal, authorize: async () => true },
    sql: createSqliteSql(db),
    cursorKey: new Uint8Array(32).fill(71),
    objects: createMemoryObjectStore(),
    forms: [definition],
  };
}

test("the concrete v2 ledger backends are rejected before publishing a v1 catalog", () => {
  using db = new Database(":memory:");
  const base = options(db);
  const targetKey = "native-test";
  const moduleWorker = createInternalV2ModuleWorkerForm({
    sql: base.sql,
    targetKey,
    retirement: { observeRetired: async () => ({ kind: "unknown" }) },
    serving: { observeServing: async () => ({ kind: "unknown" }) },
  });
  const workerBundle = createWorkerBundleForm({
    sql: base.sql,
    targetKey,
    source: { read: async () => new Uint8Array() },
  });
  for (const [form, concrete] of [
    [EDGE_FORM_URLS.ModuleWorker, moduleWorker],
    [EDGE_FORM_URLS.WorkerBundle, workerBundle],
  ] as const) {
    expect(() => adaptV2BackendToV1(concrete.backend, { observe: observed })).toThrow(/v2 ledger/);
    expect(() =>
      createTakoformV1Host({
        ...options(db, form),
        v2Backends: { [form]: concrete.backend },
        v2Observers: { [form]: observed },
      }),
    ).toThrow(/v2 ledger/);
  }
});

test("a native bridge must supply its own live observer at registration", () => {
  using db = new Database(":memory:");
  const form = EDGE_FORM_URLS.ModuleWorker;
  const native = {
    id: "native-module-identity",
    targetKey: "test-target",
    execute: async () => ({ kind: "complete" as const, ...absentWorker }),
    reconcile: async () => ({ kind: "complete" as const, ...absentWorker }),
  };
  expect(() => createTakoformV1Host({ ...options(db), v2Backends: { [form]: native } })).toThrow(
    /live .*observer/,
  );
  expect(() =>
    createTakoformV1Application({
      ...options(db),
      v2Backends: { [form]: native },
      v2Observers: { [form]: observed },
    }),
  ).toThrow(/requires ensureOperationAlarm/);
});

test("implicit Forms catalogs contain only registered backends", async () => {
  using db = new Database(":memory:");
  const { forms, ...base } = options(db);
  if (!forms) throw new Error("missing fixture Forms");
  const backend = {
    id: "native-module-identity",
    targetKey: "test-target",
    execute: async () => ({ kind: "complete" as const, ...absentWorker }),
    reconcile: async () => ({ kind: "complete" as const, ...absentWorker }),
  };
  const empty = createTakoformV1Host({ ...base, publicForms: true, autoExecute: false });
  expect((await empty.core.listForms({})).items).toEqual([]);
  const partial = createTakoformV1Host({
    ...base,
    publicForms: true,
    autoExecute: false,
    v2Backends: new Map([["ModuleWorker", backend]]),
    v2Observers: { [EDGE_FORM_URLS.ModuleWorker]: observed },
  });
  expect((await partial.core.listForms({})).items.map(({ form }) => form)).toEqual([
    EDGE_FORM_URLS.ModuleWorker,
  ]);
  expect(() => createTakoformV1Host({ ...base, forms })).toThrow(/Missing real .* backend/);
});

test("embedded v1 mounts reject reserved route prefixes", () => {
  const env = { TAKOSERVER_TAKOFORM_V1_CURSOR_KEY: "A".repeat(43) };
  for (const prefix of ["/v1", "/apis", "/auth", "/.well-known"]) {
    for (const basePath of [prefix, `${prefix}/nested`])
      expect(() => parseTakoformV1ApplicationConfig(JSON.stringify({ basePath }), env)).toThrow();
  }
  for (const basePath of ["/", "/openapi.json"])
    expect(() => parseTakoformV1ApplicationConfig(JSON.stringify({ basePath }), env)).toThrow();
  expect(parseTakoformV1ApplicationConfig("{}", env)?.basePath).toBe("/takoform/v1");
  for (const basePath of ["/takoform", "/v1-tools"])
    expect(parseTakoformV1ApplicationConfig(JSON.stringify({ basePath }), env)?.basePath).toBe(
      basePath,
    );
});

function submit(host: ReturnType<typeof createTakoformV1Host>, key: string = crypto.randomUUID()) {
  return host.fetch(
    new Request(`${baseUrl}/resources`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify({ form: EDGE_FORM_URLS.ModuleWorker, name: "worker", spec: {} }),
    }),
  );
}

function pendingBackend(calls: string[]): TakoformV1FormBackend {
  const execute = async () => {
    calls.push("execute");
    return { status: "pending", effect: "unknown" } as const;
  };
  return {
    create: execute,
    update: execute,
    delete: execute,
    async reconcile() {
      calls.push("reconcile");
      return { status: "succeeded", effect: "complete", ...absentWorker };
    },
    observe: observed,
  };
}

test("the next scheduled alarm reconciles pending work after the accepting Host is gone", async () => {
  using db = new Database(":memory:");
  const base = options(db);
  await applyTakoformV1Schema(base.sql);
  const calls: string[] = [];
  let now = 1_700_000_000_000;
  let deadline = Number.POSITIVE_INFINITY;
  const background: Promise<void>[] = [];
  const config = {
    ...base,
    leaseMs: 25,
    clock: () => new Date(now),
    backend: pendingBackend(calls),
    ensureOperationAlarm: async (due: number) => {
      deadline = Math.min(deadline, due);
    },
    waitUntil: (work: Promise<void>) => {
      background.push(work);
    },
  };
  const response = await submit(createTakoformV1Application(config));
  expect(response.status).toBe(202);
  const operation = (await response.json()) as Operation;
  await Promise.all(background);
  expect(calls).toEqual(["execute"]);
  expect(deadline).toBe(now);
  const cold = createTakoformV1Application(config);
  deadline = Number.POSITIVE_INFINITY;
  expect(await cold.alarm()).toBe(0);
  expect(deadline).toBe(now + 25);
  now += 25;
  deadline = Number.POSITIVE_INFINITY;
  expect(await cold.alarm()).toBe(1);
  expect(deadline).toBe(Number.POSITIVE_INFINITY);
  expect(await cold.core.getOperation(principal, operation.id)).toMatchObject({
    status: "succeeded",
  });
  expect(calls).toEqual(["execute", "reconcile"]);
});

test("a failed alarm registration is retryable under the original operation key", async () => {
  using db = new Database(":memory:");
  const base = options(db);
  await applyTakoformV1Schema(base.sql);
  const calls: string[] = [];
  const background: Promise<void>[] = [];
  let available = false;
  let callsToScheduler = 0;
  const host = createTakoformV1Host({
    ...base,
    backend: pendingBackend(calls),
    waitUntil: (work) => {
      background.push(work);
    },
    ensureOperationAlarm: async () => {
      // The safety sweep is registered; only the post-admission wake fails.
      if (++callsToScheduler > 1 && !available) throw new Error("scheduler offline");
    },
  });
  const key = crypto.randomUUID();
  const interrupted = await submit(host, key);
  expect(interrupted.status).toBe(503);
  const [registered] = await base.sql.query("SELECT id FROM tf_v1_operations");
  expect(registered?.id).toBeString();
  const waiting = await host.fetch(new Request(`${baseUrl}/operations/${registered?.id}`));
  expect(waiting.status).toBe(200);
  expect(calls).toHaveLength(0);
  available = true;
  const retried = await submit(host, key);
  expect(retried.status).toBe(202);
  expect(await retried.json()).toMatchObject({ id: registered?.id });
  await Promise.all(background);
  expect(calls).toEqual(["execute"]);
});

test("admission primes a recurring durable wake before its SQL commit", async () => {
  using db = new Database(":memory:");
  const base = options(db);
  await applyTakoformV1Schema(base.sql);
  const calls: string[] = [];
  let now = 1_700_000_000_000;
  let deadline = 0;
  let first = true;
  const config = {
    ...base,
    clock: () => new Date(now),
    leaseMs: 25,
    backend: pendingBackend(calls),
    ensureOperationAlarm: async (due: number) => {
      if (first) {
        // This read occurs before the resource admission can make a durable row.
        expect(await base.sql.query("SELECT id FROM tf_v1_operations")).toEqual([]);
        first = false;
      }
      deadline = due;
    },
  };
  const accepted = await createTakoformV1Host(config).core.createResource(
    principal,
    {
      form: EDGE_FORM_URLS.ModuleWorker,
      name: "unacknowledged",
      spec: {},
    },
    { idempotencyKey: crypto.randomUUID() },
  );
  expect(accepted.status).toBe(202);
  expect(calls).toEqual([]);
  expect(deadline).toBe(now + 60_000);
  // The accepting isolate never gets to issue an immediate HTTP wake.
  now = deadline;
  const recovered = createTakoformV1Host(config);
  expect(await recovered.alarm()).toBe(1);
  expect(calls).toEqual(["execute"]);
  now = deadline;
  expect(await recovered.alarm()).toBe(1);
  expect(calls).toEqual(["execute", "reconcile"]);
});
