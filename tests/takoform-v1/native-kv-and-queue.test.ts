import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  applyTakoformV1EdgeKvCustodySchema,
  applyTakoformV1Schema,
  createTakoformV1Host,
  createTakoformV1NativeBackends,
  createV2EdgeKvNativeCustody,
  type EdgeFormKind,
  EDGE_FORM_URLS as forms,
  type Resource,
  type TakoformV1NativeBackendOptions,
} from "@takoserver/core/takoform-v1";
import { createMemoryObjectStore } from "../../src/objects-mem.ts";
import type { JsonObject } from "../../src/ports.ts";
import { v2QueueId } from "../../src/queue-v2-identity.ts";
import { createSqliteSql } from "../../src/sql-sqlite.ts";
import {
  observeV1AtLeastOnceQueue,
  V1_QUEUE_BACKEND_ID,
} from "../../src/takoform-v2/forms/at-least-once-queue-backend.ts";
import { EDGE_KV_NAMESPACE_LIMITS } from "../../src/takoform-v2/forms/edge-kv-namespace.ts";
import type { V2Backend, V2BackendResult, V2Execution } from "../../src/takoform-v2/types.ts";
import { migratedDatabase } from "../helpers/migrated-database.ts";

const owner = { principal: "org:alice", label: null };
const space = "alice";
const targetKey = 'native-v1/"target"';
const leaseMs = 30_000;
const key = (expectedGeneration?: number) => ({
  idempotencyKey: crypto.randomUUID(),
  ...(expectedGeneration === undefined ? {} : { expectedGeneration }),
});
const ledgerId = (backendId: string) => JSON.stringify(["v2", backendId, targetKey]);

async function initialize(db: Database) {
  db.exec("PRAGMA foreign_keys = ON");
  const sql = createSqliteSql(db);
  await applyTakoformV1Schema(sql);
  await applyTakoformV1EdgeKvCustodySchema(sql);
  return sql;
}

function nativeHost(options: Omit<TakoformV1NativeBackendOptions, "targetKey">) {
  let now = Date.now();
  const host = createTakoformV1Host({
    ...createTakoformV1NativeBackends({ ...options, targetKey }),
    sql: options.sql,
    objects: createMemoryObjectStore(),
    cursorKey: new Uint8Array(32),
    clock: () => new Date(now),
    baseUrl: "https://host.example.com/v1",
    auth: { authenticate: async () => owner, authorize: async () => true },
    leaseMs,
    autoExecute: false,
  });
  return {
    host,
    advanceLease() {
      now += leaseMs + 1;
    },
    async create(kind: EdgeFormKind, spec: JsonObject = {}, name: string = kind.toLowerCase()) {
      const { operation } = await host.core.createResource(
        owner,
        { form: forms[kind], name, spec },
        key(),
      );
      expect(await host.runNext()).toMatchObject({ id: operation.id, status: "succeeded" });
      return operation;
    },
    async update(resourceUid: string, spec: JsonObject, generation: number) {
      const accepted = await host.core.updateResource(
        owner,
        resourceUid,
        { spec, force: true },
        key(generation),
      );
      if (!("operation" in accepted)) throw new Error("Update did not issue an Operation");
      return accepted.operation;
    },
    refresh(resourceUid: string) {
      return host.fetch(
        new Request(`https://host.example.com/v1/resources/${resourceUid}?refresh=true`),
      );
    },
  };
}

test("native v1 EdgeKVNamespace claims, settles, refreshes and deletes the exact provider identity", async () => {
  using db = migratedDatabase(100);
  const sql = await initialize(db);
  // Prove that an expired lease is rejected even if the caller's clock lags.
  const custody = createV2EdgeKvNativeCustody({ sql, ledgerMode: "v1", now: () => new Date(0) });
  const backendId = "cloudflare-v1-kv";
  const nativeId = "a".repeat(32);
  const closureDigest = `sha256:${"b".repeat(64)}` as const;
  const native = new Set<string>();
  const readIds: string[] = [];
  let blockDelete = false;
  const observations = (namespaceExists: boolean): V2BackendResult => ({
    kind: "complete",
    observed: { namespaceExists, ...EDGE_KV_NAMESPACE_LIMITS },
    output: {},
  });
  async function run(execution: V2Execution): Promise<V2BackendResult> {
    if (execution.action === "create") {
      const intent = { execution, plannedTitle: execution.name, closureDigest };
      const lease = db
        .prepare("SELECT lease_until_ms, reconciling FROM tf_v1_operations WHERE id = ?")
        .get(execution.operationId) as {
        lease_until_ms: number;
        reconciling: number;
      };
      expect(lease.reconciling).toBe(0);
      expect(
        await custody.grantCreate({
          ...intent,
          execution: { ...execution, leaseToken: "stale" },
        }),
      ).toBe("conflict");
      expect(
        await custody.grantCreate({
          ...intent,
          execution: { ...execution, space: "wrong-space" },
        }),
      ).toBe("conflict");
      const setLease = db.prepare("UPDATE tf_v1_operations SET lease_until_ms = ? WHERE id = ?");
      setLease.run(Date.now() - 1000, execution.operationId);
      expect(await custody.grantCreate(intent)).toBe("conflict");
      setLease.run(lease.lease_until_ms, execution.operationId);
      expect(await custody.grantCreate(intent)).toBe("granted");
      expect(await custody.grantCreate(intent)).toBe("already_granted");
      const id = execution.name === "kv" ? nativeId : "c".repeat(32);
      native.add(id);
      expect(
        await custody.acknowledgeCreate({ ...intent, nativeId: id, receipt: "create-ack" }),
      ).toBe(true);
      const proof = { ...intent, nativeId: id, receipt: "create-readback" };
      setLease.run(Date.now() - 1000, execution.operationId);
      expect(await custody.confirmCreate(proof)).toBe(false);
      setLease.run(lease.lease_until_ms, execution.operationId);
      expect(await custody.confirmCreate(proof)).toBe(true);
      return observations(true);
    }
    if (execution.action === "update") {
      expect(await custody.confirmedForUpdate(execution)).toMatchObject({ nativeId });
      return observations(native.has(nativeId));
    }
    const prepared = await custody.prepareDelete(execution);
    if (blockDelete) {
      expect(prepared).toBeNull();
      expect(
        await custody.grantDelete(execution, {
          nativeId,
          plannedTitle: "kv",
          closureDigest,
          sourceOperationId: created.id,
          sourceGeneration: 1,
        }),
      ).toEqual({ kind: "conflict" });
      return { kind: "unknown" };
    }
    if (prepared === null) throw new Error("KV delete lost its identity");
    expect(await custody.grantDelete(execution, prepared)).toMatchObject({
      kind: "granted",
      nativeId,
    });
    expect(native.delete(prepared.nativeId)).toBe(true);
    expect(await custody.acknowledgeDelete(execution, "delete-ack")).toBe(true);
    expect(
      await custody.confirmAbsent({ ...execution, leaseToken: "stale" }, "absence-readback"),
    ).toBe(false);
    expect(await custody.confirmAbsent(execution, "absence-readback")).toBe(true);
    expect(await custody.inspectDelete(execution)).toEqual({
      kind: "confirmed_absent",
      receipt: "absence-readback",
    });
    return observations(false);
  }
  const backend: V2Backend = { id: backendId, targetKey, execute: run, reconcile: run };
  const fixture = nativeHost({
    sql,
    kvBackend: {
      backend,
      async observe(identity) {
        const current = await custody.readCurrentNativeIdentity({ ...identity, backendId });
        if (!current) return "absent";
        readIds.push(current.nativeId);
        return native.has(current.nativeId) ? "present" : "absent";
      },
    },
  });
  const { host } = fixture;
  const created = await fixture.create("EdgeKVNamespace", {}, "kv");
  const uid = created.resourceUid;
  const identity = { principal: owner.principal, space, targetKey, backendId, resourceUid: uid };
  const expected = {
    nativeId,
    plannedTitle: "kv",
    closureDigest,
    sourceOperationId: created.id,
    sourceGeneration: 1,
  };
  expect(await custody.readCurrentNativeIdentity(identity)).toEqual(expected);
  expect(await custody.readCurrentNativeIdentity({ ...identity, space: "bob" })).toBeNull();
  expect(await custody.readCurrentNativeIdentity({ ...identity, targetKey: "foreign" })).toBeNull();
  const settled = { ...identity, sourceOperationId: created.id, generation: 1 };
  expect(await custody.readSettledTarget(settled)).toMatchObject({
    nativeId,
    sourceCreateOperationId: created.id,
    confirmedReceipt: "create-readback",
  });
  native.delete(nativeId);
  const response = await fixture.refresh(uid);
  expect(response.status).toBe(200);
  expect(((await response.json()) as Resource).observed).toMatchObject({ namespaceExists: false });
  expect(readIds).toEqual([nativeId]);
  expect(await custody.readSettledTarget(settled)).toBeNull();
  native.add(nativeId);

  const updated = await fixture.update(uid, {}, 1);
  expect(await host.runNext()).toMatchObject({ id: updated.id, status: "succeeded" });
  expect(
    await custody.readSettledTarget({ ...settled, sourceOperationId: updated.id, generation: 2 }),
  ).toMatchObject({
    nativeId,
    sourceCreateOperationId: created.id,
  });

  const referrer = await fixture.create("EdgeKVNamespace", {}, "referrer");
  // Exercise the custody fence itself even if a reference appears after Host acceptance.
  const addReference = () =>
    db
      .prepare(`INSERT INTO tf_v1_resource_references
    (source_uid, principal, ref_set, target_uid) VALUES (?, ?, 'confirmed', ?)`)
      .run(referrer.resourceUid, owner.principal, uid);
  addReference();
  await expect(host.core.deleteResource(owner, uid, key(2))).rejects.toMatchObject({ status: 409 });
  db.prepare("DELETE FROM tf_v1_resource_references WHERE source_uid = ?").run(
    referrer.resourceUid,
  );
  const { operation: deletion } = await host.core.deleteResource(owner, uid, key(2));
  blockDelete = true;
  addReference();
  expect(await host.runNext()).toMatchObject({ id: deletion.id, status: "pending" });
  expect(native.has(nativeId)).toBe(true);
  expect(
    await sql.query("SELECT 1 FROM tf_v1_edge_kv_native_custody WHERE action = 'delete'"),
  ).toEqual([]);
  // A reference from a tombstoned resource does not block reconciliation.
  db.prepare("UPDATE tf_v1_resources SET deleted_at = ? WHERE uid = ?").run(
    new Date().toISOString(),
    referrer.resourceUid,
  );
  blockDelete = false;
  fixture.advanceLease();
  expect(await host.runNext()).toMatchObject({ id: deletion.id, status: "succeeded" });
  expect(await custody.readCurrentNativeIdentity(identity)).toBeNull();
  expect((await fixture.refresh(uid)).status).toBe(404);
  expect(await sql.query("SELECT 1 FROM tf_v2_edge_kv_native_custody")).toEqual([]);
  expect(await sql.query("PRAGMA foreign_key_check")).toEqual([]);
});

test("v1 SQL queue refreshes live messages and resumes paged retention and deletion", async () => {
  using db = migratedDatabase(100);
  const sql = await initialize(db);
  let expireBeforeWrite: { statement: string; operationId: string } | undefined;
  const fixture = nativeHost({
    queueSql: true,
    sql: {
      ...sql,
      async run(statement, params) {
        if (expireBeforeWrite && statement.startsWith(expireBeforeWrite.statement)) {
          await sql.run("UPDATE tf_v1_operations SET lease_until_ms = ? WHERE id = ?", [
            Date.now() - 1000,
            expireBeforeWrite.operationId,
          ]);
          expireBeforeWrite = undefined;
        }
        return sql.run(statement, params);
      },
    },
  });
  const { host } = fixture;
  const created = await fixture.create("AtLeastOnceQueue", { messageRetentionSeconds: 3600 });
  const uid = created.resourceUid;
  const queueId = v2QueueId(uid);
  expect(
    await sql.query("SELECT backend_id, target_key FROM tf_v1_resources WHERE uid = ?", [uid]),
  ).toEqual([{ backend_id: ledgerId(V1_QUEUE_BACKEND_ID), target_key: uid }]);
  const enqueued = Date.now();
  const oldExpiry = enqueued + 3_600_000;
  const newExpiry = enqueued + 7_200_000;
  const insert = db.prepare(`INSERT INTO selfhost_queue_messages
    (queue_id, message_id, body, enqueued_at_ms, visible_at_ms, expires_at_ms)
    VALUES (?, ?, ?, ?, ?, ?)`);
  for (let n = 0; n < 130; n++)
    insert.run(queueId, `m-${n}`, new Uint8Array([n]), enqueued, enqueued, oldExpiry);
  insert.run("other-queue", "unrelated", new Uint8Array(), enqueued, enqueued, oldExpiry);

  const update = await fixture.update(uid, { messageRetentionSeconds: 7200 }, 1);
  const count = db.prepare(
    "SELECT COUNT(*) AS count FROM selfhost_queue_messages WHERE queue_id = ? AND expires_at_ms = ?",
  );
  expireBeforeWrite = { statement: "UPDATE selfhost_queue_messages", operationId: update.id };
  expect(await host.runNext()).toMatchObject({ id: update.id, status: "pending" });
  expect(count.get(queueId, oldExpiry)).toEqual({ count: 130 });
  fixture.advanceLease();
  for (const changed of [64, 128, 130]) {
    expect(await host.runNext()).toMatchObject({
      id: update.id,
      status: "pending",
      effect: "partial",
    });
    expect(count.get(queueId, newExpiry)).toEqual({ count: changed });
    fixture.advanceLease();
  }
  expect(await host.runNext()).toMatchObject({ id: update.id, status: "succeeded" });
  const response = await fixture.refresh(uid);
  expect(response.status).toBe(200);
  expect(((await response.json()) as Resource).observed).toEqual({
    queueExists: true,
    messageCount: 130,
  });
  const { operation: deletion } = await host.core.deleteResource(owner, uid, key(2));
  expireBeforeWrite = {
    statement: "DELETE FROM selfhost_queue_messages",
    operationId: deletion.id,
  };
  expect(await host.runNext()).toMatchObject({ id: deletion.id, status: "pending" });
  expect(count.get(queueId, newExpiry)).toEqual({ count: 130 });
  fixture.advanceLease();
  for (const remaining of [66, 2, 0]) {
    expect(await host.runNext()).toMatchObject({
      id: deletion.id,
      status: "pending",
      effect: "partial",
    });
    expect(count.get(queueId, newExpiry)).toEqual({ count: remaining });
    fixture.advanceLease();
  }
  expect(await host.runNext()).toMatchObject({ id: deletion.id, status: "succeeded" });
  expect((await fixture.refresh(uid)).status).toBe(404);
  expect(await sql.query("SELECT queue_id, expires_at_ms FROM selfhost_queue_messages")).toEqual([
    { queue_id: "other-queue", expires_at_ms: oldExpiry },
  ]);
  expect(await sql.query("SELECT 1 FROM tf_v2_operations")).toEqual([]);
});

test("SQL queue observation uses the custom backend identity and fails when native SQL is missing", async () => {
  using db = migratedDatabase(100);
  const sql = await initialize(db);
  const backendId = "custom-queue-sql";
  const fixture = nativeHost({ sql, queueSql: { backendId } });
  const created = await fixture.create("AtLeastOnceQueue", { messageRetentionSeconds: 60 });
  const identity = {
    principal: owner.principal,
    space,
    targetKey,
    backendId,
    resourceUid: created.resourceUid,
  };
  expect(await observeV1AtLeastOnceQueue(sql, identity)).toEqual({
    queueExists: true,
    messageCount: 0,
  });
  expect(
    await observeV1AtLeastOnceQueue(sql, { ...identity, backendId: V1_QUEUE_BACKEND_ID }),
  ).toEqual({ queueExists: false });
  expect(await observeV1AtLeastOnceQueue(sql, { ...identity, space: "wrong-space" })).toEqual({
    queueExists: false,
  });
  db.exec("DROP TABLE selfhost_queue_messages");
  await expect(observeV1AtLeastOnceQueue(sql, identity)).rejects.toThrow(/selfhost_queue_messages/);
  expect((await fixture.refresh(created.resourceUid)).status).toBe(503);
});

test("custom bucket and SQLite backend IDs reach the v1 ledger and native stores exactly", async () => {
  using db = migratedDatabase(100);
  const sql = await initialize(db);
  const bucketBackendId = "cloudflare-data-owner";
  const sqliteBackendId = "cloudflare-sqlite-node";
  const bucketCreates: unknown[] = [];
  const sqliteCreates: V2Execution[] = [];
  const fixture = nativeHost({
    sql,
    bucketBackendId,
    sqliteBackendId,
    bucketStore: {
      async create(input) {
        bucketCreates.push(input);
        return "ready";
      },
      reconcileCreate: async () => "ready",
      observe: async () => "ready",
      delete: async () => "deleted",
    },
    sqliteStore: {
      targetKey,
      async ensureCreated(input) {
        sqliteCreates.push(input);
        return "present";
      },
      inspect: async () => "present",
      ensureDeleted: async () => "absent",
      observe: async () => "present",
    },
  });
  const bucket = await fixture.create("ObjectBucket");
  const sqlite = await fixture.create("SQLiteDatabase");
  for (const [operation, backendId] of [
    [bucket, bucketBackendId],
    [sqlite, sqliteBackendId],
  ] as const) {
    expect(
      await sql.query("SELECT backend_id FROM tf_v1_resources WHERE uid = ?", [
        operation.resourceUid,
      ]),
    ).toEqual([{ backend_id: ledgerId(backendId) }]);
  }
  expect(bucketCreates).toEqual([
    {
      operationId: bucket.id,
      identity: {
        resourceUid: bucket.resourceUid,
        principal: owner.principal,
        space,
        targetKey,
        backendId: bucketBackendId,
      },
    },
  ]);
  expect(sqliteCreates).toMatchObject([
    {
      operationId: sqlite.id,
      resourceUid: sqlite.resourceUid,
      principal: owner.principal,
      space,
      targetKey,
      backendId: sqliteBackendId,
      form: forms.SQLiteDatabase,
    },
  ]);
});

test("native options reject overlapping KV and queue implementations or a different KV target", () => {
  using db = migratedDatabase(100);
  const options = { sql: createSqliteSql(db), targetKey };
  const kvBackend = {
    backend: {
      id: "kv",
      targetKey,
      execute: async () => ({ kind: "unknown" as const }),
      reconcile: async () => ({ kind: "unknown" as const }),
    },
    observe: async () => "absent" as const,
  };
  const kvStore = {
    create: async () => "ready" as const,
    reconcileCreate: async () => "ready" as const,
    observe: async () => "absent" as const,
    delete: async () => "deleted" as const,
  };
  const queue = {
    ensure: async () => "present" as const,
    remove: async () => "absent" as const,
    observe: async () => null,
  };
  expect(() => createTakoformV1NativeBackends({ ...options, kvBackend, kvStore })).toThrow(
    TypeError,
  );
  expect(() =>
    createTakoformV1NativeBackends({
      ...options,
      kvBackend: { ...kvBackend, backend: { ...kvBackend.backend, targetKey: "other" } },
    }),
  ).toThrow(TypeError);
  expect(() => createTakoformV1NativeBackends({ ...options, queue, queueSql: true })).toThrow(
    TypeError,
  );
});
