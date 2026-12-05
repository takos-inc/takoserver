import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  adaptV2BackendToV1,
  admitV1WorkerInvocation,
  applyTakoformV1ArtifactCustodySchema,
  applyTakoformV1CustodySchema,
  applyTakoformV1Schema,
  applyTakoformV1StatefulSchema,
  applyTakoformV1WorkersSchema,
  armV1WorkerInvocationSqliteDrain,
  authorizeV1WorkerInvocationSend,
  claimV1WorkerCronMatch,
  clearV1WorkerVersionConfiguredInputs,
  completeV1WorkerCronMatch,
  confirmV1WorkerNativeEffect,
  countActiveV1WorkerInvocations,
  createTakoformV1Host,
  createTakoformV1NativeBackends,
  createV1ActorNamespaceBackend,
  createV1ActorNamespaceSqlGraphReader,
  createV1DurableWorkflowBackend,
  createV2WorkflowResourceAuthority,
  type EdgeFormKind,
  edgeBackendSpace,
  fenceExpiredV1WorkerInvocations,
  EDGE_FORM_URLS as forms,
  isEdgeCron,
  listV1WorkerNativeDeletions,
  listV1WorkerNativeEffectsForResource,
  markV1CustomDomainDeleted,
  markV1WorkerCronMatchDispatched,
  markV1WorkerInvocationSqliteDrained,
  markV1WorkerNativeDeletionDeleted,
  nextEdgeCronMatchAt,
  observeV1ModuleWorker,
  observeV1QueueConsumer,
  parseTakoformV1ApplicationConfig,
  type Resource,
  readActiveV1CustomDomainByHostname,
  readActiveV1WorkerDeployment,
  readV1ArtifactFileBytes,
  readV1ArtifactManifestAndDigests,
  readV1CustomDomain,
  readV1CustomDomainForPrincipal,
  readV1WorkerCronMatch,
  readV1WorkerInvocation,
  readV1WorkerNativeEffect,
  readV1WorkerVersionConfiguredInputs,
  recordV1WorkerInvocationTailReceipt,
  recordV1WorkerNativeEffectIntent,
  renewV1WorkerInvocationLease,
  resolveV1WorkerVersionGraph,
  retireV1WorkerInvocation,
  sealV1WorkerVersionConfiguredInputs,
  stageV1WorkerNativeDeletion,
  TAKOFORM_V1_CUSTODY_SCHEMA_SQL,
  TAKOFORM_V1_CUSTODY_SCHEMA_STATEMENTS,
  TAKOFORM_V1_EDGE_KV_CUSTODY_SCHEMA,
  TAKOFORM_V1_STATEFUL_SCHEMA_SQL,
  TAKOFORM_V1_WORKERS_SCHEMA_SQL,
  type TakoformV1NativeBackendOptions,
  upsertV1CustomDomain,
  V1_DURABLE_WORKFLOW_FORM_URL,
  V1_QUEUE_CONSUMER_BACKEND_ID,
  v1QueueId,
  v1WorkflowLiveSql,
  v1WorkflowReadySql,
  workflowLiveSqlForAuthority,
  workflowReadySqlForAuthority,
} from "@takoserver/core/takoform-v1";
import { buildApp } from "../../src/app.ts";
import { executeSqliteMigrationStatements } from "../../src/migrate-sqlite.ts";
import { createMemoryObjectStore } from "../../src/objects-mem.ts";
import type { JsonObject, Sql } from "../../src/ports.ts";
import { createSqliteSql } from "../../src/sql-sqlite.ts";
import { TAKOFORM_V1_ARTIFACT_CUSTODY_SCHEMA } from "../../src/takoform-v2/forms/artifact-custody.ts";
import { createQueueConsumerForm } from "../../src/takoform-v2/forms/queue-consumer-backend.ts";
import { WORKER_BUNDLE_BACKEND_ID } from "../../src/takoform-v2/forms/worker-bundle-backend.ts";
import { MODULE_WORKER_LIFECYCLE_BACKEND_ID } from "../../src/takoform-v2/module-worker-lifecycle-backend.ts";
import {
  createSQLiteMigrationApplicationNativePort,
  readSQLiteMigrationLedger,
} from "../../src/takoform-v2/sqlite-migration-application-native.ts";
import type { V2Backend, V2Execution } from "../../src/takoform-v2/types.ts";
import { migratedDatabase } from "../helpers/migrated-database.ts";
import { TEST_TAKOFORM_V2_CONFIG } from "../helpers/takoform-v2-config.ts";

const owner = { principal: "org:alice", label: null };
const targetKey = "v1-core-target";
const leaseMs = 30_000;
const key = (expectedGeneration?: number) => ({
  idempotencyKey: crypto.randomUUID(),
  ...(expectedGeneration === undefined ? {} : { expectedGeneration }),
});
const sha256Hex = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const sha256Digest = (bytes: Uint8Array | string) => `sha256:${sha256Hex(bytes)}` as const;

async function initDb(db: Database): Promise<Sql> {
  db.exec("PRAGMA foreign_keys = ON");
  const sql = createSqliteSql(db);
  await applyTakoformV1Schema(sql);
  await applyTakoformV1ArtifactCustodySchema(sql);
  await applyTakoformV1WorkersSchema(sql);
  await applyTakoformV1StatefulSchema(sql);
  return sql;
}

function seedResourceAndOp(
  db: Database,
  input: {
    readonly uid: string;
    readonly opId: string;
    readonly formUrl: string;
    readonly action?: "create" | "update" | "delete";
    readonly generation?: number;
    readonly leaseToken?: string;
    readonly leaseUntilMs?: number;
    readonly status?: "pending" | "succeeded" | "failed";
    readonly dispatchPossible?: 0 | 1;
    readonly phase?: "pending" | "idle" | "deleting" | "error";
    readonly specJson?: string;
  },
) {
  const now = new Date().toISOString();
  const action = input.action ?? "create";
  const generation = input.generation ?? 1;
  const leaseToken = input.leaseToken ?? "lease-live";
  const leaseUntilMs = input.leaseUntilMs ?? Date.now() + 60_000;
  const status = input.status ?? "pending";
  const dispatchPossible = input.dispatchPossible ?? 1;
  const phase = input.phase ?? (action === "delete" ? "deleting" : "pending");
  const specJson = input.specJson ?? "{}";
  const existing = db.prepare("SELECT uid FROM tf_v1_resources WHERE uid = ?").get(input.uid);
  if (!existing) {
    db.prepare(
      `INSERT INTO tf_v1_resources
         (uid, principal, form_url, name, generation, phase, spec_json, observed_json, output_json,
          last_operation, busy_operation, created_at, backend_id, target_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, '{}', '{}', ?, ?, ?, ?, ?)`,
    ).run(
      input.uid,
      owner.principal,
      input.formUrl,
      `name-${input.uid}`,
      generation,
      phase,
      specJson,
      input.opId,
      status === "pending" ? input.opId : null,
      now,
      JSON.stringify(["v2", "test-backend", targetKey]),
      input.uid,
    );
  } else {
    db.prepare(
      `UPDATE tf_v1_resources
       SET generation = ?, phase = ?, spec_json = ?, last_operation = ?, busy_operation = ?
       WHERE uid = ?`,
    ).run(
      generation,
      phase,
      specJson,
      input.opId,
      status === "pending" ? input.opId : null,
      input.uid,
    );
  }
  db.prepare(
    `INSERT INTO tf_v1_operations
       (id, principal, resource_uid, action, generation, status, reconciling, effect,
        created_at, updated_at, retain_until_ms, accepted_spec_json, backend_key,
        lease_token, lease_until_ms, dispatch_possible)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.opId,
    owner.principal,
    input.uid,
    action,
    generation,
    status,
    status === "succeeded" ? "complete" : "none",
    now,
    now,
    Date.now() + 3600_000,
    specJson,
    input.opId,
    status === "pending" ? leaseToken : null,
    status === "pending" ? leaseUntilMs : null,
    dispatchPossible,
  );
}

function createHostFixture(
  sql: Sql,
  options: Omit<TakoformV1NativeBackendOptions, "sql" | "targetKey">,
  initialNow = Date.now(),
) {
  let now = initialNow;
  const clock = () => new Date(now);
  const host = createTakoformV1Host({
    ...createTakoformV1NativeBackends({ sql, targetKey, clock, ...options }),
    sql,
    objects: createMemoryObjectStore(),
    cursorKey: new Uint8Array(32),
    clock,
    baseUrl: "https://host.example.com/v1",
    auth: { authenticate: async () => owner, authorize: async () => true },
    leaseMs,
    autoExecute: false,
  });
  return {
    host,
    setNow(ms: number) {
      now = ms;
    },
    advanceLease() {
      now += leaseMs + 1;
    },
    async create(kind: EdgeFormKind, spec: JsonObject, name: string) {
      const { operation } = await host.core.createResource(
        owner,
        { form: forms[kind], name, spec },
        key(),
      );
      let settled = await host.runNext();
      for (let i = 0; i < 8 && settled && settled.status === "pending"; i++) {
        settled = await host.runNext();
      }
      expect(settled).toMatchObject({ id: operation.id, status: "succeeded" });
      return operation;
    },
    async update(resourceUid: string, spec: JsonObject, generation: number) {
      const accepted = await host.core.updateResource(
        owner,
        resourceUid,
        { spec, force: true },
        key(generation),
      );
      if (!("operation" in accepted)) throw new Error("Expected update Operation");
      let settled = await host.runNext();
      for (let i = 0; i < 8 && settled && settled.status === "pending"; i++) {
        settled = await host.runNext();
      }
      expect(settled).toMatchObject({ id: accepted.operation.id, status: "succeeded" });
      return accepted.operation;
    },
    async remove(resourceUid: string, generation: number) {
      const { operation } = await host.core.deleteResource(owner, resourceUid, key(generation));
      let settled = await host.runNext();
      for (let i = 0; i < 8 && settled && settled.status === "pending"; i++) {
        settled = await host.runNext();
      }
      return { operation, settled };
    },
    async refresh(resourceUid: string): Promise<Resource> {
      const response = await host.fetch(
        new Request(`https://host.example.com/v1/resources/${resourceUid}?refresh=true`),
      );
      expect(response.status).toBe(200);
      return (await response.json()) as Resource;
    },
  };
}

test("0002 and 0003 migrations match canonical SQL, stay under 100KB, and apply idempotently", async () => {
  const workersFile = readFileSync(
    new URL("../../migrations-takoform-v1/0002_takoform_v1_workers.sql", import.meta.url),
    "utf8",
  );
  const statefulFile = readFileSync(
    new URL("../../migrations-takoform-v1/0003_takoform_v1_stateful.sql", import.meta.url),
    "utf8",
  );
  expect(workersFile).toBe(TAKOFORM_V1_WORKERS_SCHEMA_SQL);
  expect(statefulFile).toBe(TAKOFORM_V1_STATEFUL_SCHEMA_SQL);
  expect(Buffer.byteLength(workersFile, "utf8")).toBeLessThan(100_000);
  expect(Buffer.byteLength(statefulFile, "utf8")).toBeLessThan(100_000);

  using db = migratedDatabase(100);
  db.exec("PRAGMA foreign_keys = ON");
  const sql = createSqliteSql(db);
  await applyTakoformV1Schema(sql);
  executeSqliteMigrationStatements(db, workersFile);
  executeSqliteMigrationStatements(db, statefulFile);
  // Idempotent re-application
  await applyTakoformV1WorkersSchema(sql);
  await applyTakoformV1StatefulSchema(sql);
  expect(await sql.query("PRAGMA foreign_key_check")).toEqual([]);
});

test("0004 custody migration matches canonical artifact + EdgeKV DDL, and raw SQL 0001..0100 + v1 0001..0004 create all startup probe tables", async () => {
  expect(TAKOFORM_V1_CUSTODY_SCHEMA_STATEMENTS).toEqual([
    ...TAKOFORM_V1_ARTIFACT_CUSTODY_SCHEMA,
    ...TAKOFORM_V1_EDGE_KV_CUSTODY_SCHEMA,
  ]);
  const custodyFile = readFileSync(
    new URL("../../migrations-takoform-v1/0004_takoform_v1_custody.sql", import.meta.url),
    "utf8",
  );
  expect(custodyFile).toBe(TAKOFORM_V1_CUSTODY_SCHEMA_SQL);
  expect(Buffer.byteLength(custodyFile, "utf8")).toBeLessThan(100_000);

  // Apply migrations/0001..0100 and migrations-takoform-v1/0001..0004 from raw SQL files ONLY
  // (ZERO programmatic apply*Schema calls!).
  using db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  const coreMigrationsDir = new URL("../../migrations/", import.meta.url);
  const coreMigrationFiles = readdirSync(coreMigrationsDir)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  expect(coreMigrationFiles).toHaveLength(100);
  expect(coreMigrationFiles[0]).toBe("0001_runtime_storage.sql");
  expect(coreMigrationFiles[99]).toBe("0100_hosted_on_demand.sql");
  for (const name of coreMigrationFiles) {
    executeSqliteMigrationStatements(db, readFileSync(new URL(name, coreMigrationsDir), "utf8"));
  }

  const v1MigrationsDir = new URL("../../migrations-takoform-v1/", import.meta.url);
  const v1MigrationFiles = readdirSync(v1MigrationsDir)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  expect(v1MigrationFiles).toEqual([
    "0001_takoform_v1.sql",
    "0002_takoform_v1_workers.sql",
    "0003_takoform_v1_stateful.sql",
    "0004_takoform_v1_custody.sql",
    "0005_takoform_v1_indexes.sql",
  ]);
  for (const name of v1MigrationFiles) {
    executeSqliteMigrationStatements(db, readFileSync(new URL(name, v1MigrationsDir), "utf8"));
  }

  const requiredTables = [
    "tf_v1_resources",
    "tf_v1_operations",
    "tf_v1_idempotency",
    "tf_v1_allowances",
    "tf_v1_artifact_owners",
    "tf_v1_artifact_chunks",
    "tf_v1_artifact_progress",
    "tf_v1_edge_kv_native_custody",
    "tf_v1_worker_native_effects",
    "tf_v1_worker_native_deletions",
    "tf_v1_worker_version_configured_inputs",
    "tf_v1_worker_invocations",
    "tf_v1_worker_cron_matches",
    "tf_v1_custom_domains",
    "tf_v1_queue_clock_cursors",
    "tf_v1_actor_namespace_custody",
    "tf_v1_workflow_custody",
  ].sort();

  const existingTables = (
    db
      .query(
        `SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN (${requiredTables.map(() => "?").join(", ")}) ORDER BY name`,
      )
      .all(...requiredTables) as { name: string }[]
  ).map((row) => row.name);
  expect(existingTables).toEqual(requiredTables);

  const custodyTriggers = (
    db
      .query(
        `SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name LIKE 'tf_v1_artifact_%' ORDER BY name`,
      )
      .all() as { name: string }[]
  ).map((row) => row.name);
  expect(custodyTriggers).toHaveLength(9);

  const edgeKvIndexes = (
    db
      .query(
        `SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'tf_v1_edge_kv_native_custody' AND name LIKE 'tf_v1_edge_kv_%' ORDER BY name`,
      )
      .all() as { name: string }[]
  ).map((row) => row.name);
  expect(edgeKvIndexes).toEqual([
    "tf_v1_edge_kv_native_id",
    "tf_v1_edge_kv_one_create",
    "tf_v1_edge_kv_planned_title",
    "tf_v1_edge_kv_resource_action",
  ]);

  // Idempotent re-application via programmatic helper after raw SQL migration
  const sql = createSqliteSql(db);
  await applyTakoformV1CustodySchema(sql);
  expect(await sql.query("PRAGMA foreign_key_check")).toEqual([]);
});

test("0002 SQL triggers enforce lease fencing, configured-input terminal GC, lease_expired_fenced, and active domain uniqueness", async () => {
  using db = migratedDatabase(100);
  const sql = await initDb(db);

  seedResourceAndOp(db, { uid: "wrk-1", opId: "op-wrk-1", formUrl: forms.ModuleWorker });
  seedResourceAndOp(db, { uid: "ver-1", opId: "op-ver-1", formUrl: forms.WorkerVersion });
  seedResourceAndOp(db, { uid: "dep-1", opId: "op-dep-1", formUrl: forms.WorkerDeployment });
  seedResourceAndOp(db, { uid: "cron-1", opId: "op-cron-1", formUrl: forms.WorkerCronTrigger });
  seedResourceAndOp(db, { uid: "dom-1", opId: "op-dom-1", formUrl: forms.WorkerCustomDomain });
  seedResourceAndOp(db, { uid: "dom-2", opId: "op-dom-2", formUrl: forms.WorkerCustomDomain });

  const digest = sha256Digest("bundle-closure-1");

  // 1. Native effects: stale lease token & expired lease rejected
  expect(
    await recordV1WorkerNativeEffectIntent(sql, {
      operationId: "op-ver-1",
      resourceUid: "ver-1",
      principal: owner.principal,
      generation: 1,
      nativeIdentity: "v1w-script-abc",
      closureDigest: digest,
      leaseToken: "wrong-lease",
    }),
  ).toBe("conflict");

  // Expire lease in DB -> rejected by trigger
  db.prepare("UPDATE tf_v1_operations SET lease_until_ms = ? WHERE id = ?").run(
    Date.now() - 1000,
    "op-ver-1",
  );
  expect(
    await recordV1WorkerNativeEffectIntent(sql, {
      operationId: "op-ver-1",
      resourceUid: "ver-1",
      principal: owner.principal,
      generation: 1,
      nativeIdentity: "v1w-script-abc",
      closureDigest: digest,
      leaseToken: "lease-live",
    }),
  ).toBe("conflict");

  // Restore active lease -> intent recorded, idempotent replay, then confirmed
  db.prepare("UPDATE tf_v1_operations SET lease_until_ms = ? WHERE id = ?").run(
    Date.now() + 60_000,
    "op-ver-1",
  );
  expect(
    await recordV1WorkerNativeEffectIntent(sql, {
      operationId: "op-ver-1",
      resourceUid: "ver-1",
      principal: owner.principal,
      generation: 1,
      nativeIdentity: "v1w-script-abc",
      closureDigest: digest,
      leaseToken: "lease-live",
    }),
  ).toBe("recorded");
  expect(
    await recordV1WorkerNativeEffectIntent(sql, {
      operationId: "op-ver-1",
      resourceUid: "ver-1",
      principal: owner.principal,
      generation: 1,
      nativeIdentity: "v1w-script-abc",
      closureDigest: digest,
      leaseToken: "lease-live",
    }),
  ).toBe("already_recorded");
  expect(
    await confirmV1WorkerNativeEffect(sql, {
      operationId: "op-ver-1",
      leaseToken: "wrong-lease",
      confirmedReceipt: "rcpt-1",
    }),
  ).toBe(false);
  expect(
    await confirmV1WorkerNativeEffect(sql, {
      operationId: "op-ver-1",
      leaseToken: "lease-live",
      confirmedReceipt: "rcpt-1",
    }),
  ).toBe(true);
  expect(await readV1WorkerNativeEffect(sql, "op-ver-1")).toMatchObject({
    state: "confirmed",
    confirmedReceipt: "rcpt-1",
    nativeIdentity: "v1w-script-abc",
  });
  expect(
    await listV1WorkerNativeEffectsForResource(sql, {
      principal: owner.principal,
      resourceUid: "ver-1",
    }),
  ).toHaveLength(1);
  // Effects are append-only (no DELETE)
  await expect(
    sql.run("DELETE FROM tf_v1_worker_native_effects WHERE operation_id = 'op-ver-1'"),
  ).rejects.toThrow(/tf_v1_worker_native_effect_immutable/);

  // 2. Configured inputs: lease-fenced insert + auto-GC on terminal op status
  expect(
    await sealV1WorkerVersionConfiguredInputs(sql, {
      operationId: "op-ver-1",
      resourceUid: "ver-1",
      principal: owner.principal,
      sealedJson: JSON.stringify({ keyId: "k1", ciphertext: "abc" }),
      leaseToken: "stale-lease",
    }),
  ).toBe(false);
  expect(
    await sealV1WorkerVersionConfiguredInputs(sql, {
      operationId: "op-ver-1",
      resourceUid: "ver-1",
      principal: owner.principal,
      sealedJson: JSON.stringify({ keyId: "k1", ciphertext: "abc" }),
      leaseToken: "lease-live",
    }),
  ).toBe(true);
  expect(await readV1WorkerVersionConfiguredInputs(sql, "op-ver-1")).toMatchObject({
    resourceUid: "ver-1",
    sealedJson: JSON.stringify({ keyId: "k1", ciphertext: "abc" }),
  });
  // Transition operation to succeeded -> trigger auto-GCs configured inputs!
  db.prepare(
    "UPDATE tf_v1_operations SET status = 'succeeded', effect = 'complete', lease_token = NULL, lease_until_ms = NULL WHERE id = 'op-ver-1'",
  ).run();
  expect(await readV1WorkerVersionConfiguredInputs(sql, "op-ver-1")).toBeNull();

  // Also test auto-GC on failed status
  seedResourceAndOp(db, {
    uid: "ver-2",
    opId: "op-ver-2",
    formUrl: forms.WorkerVersion,
  });
  expect(
    await sealV1WorkerVersionConfiguredInputs(sql, {
      operationId: "op-ver-2",
      resourceUid: "ver-2",
      principal: owner.principal,
      sealedJson: JSON.stringify({ keyId: "k2", ciphertext: "def" }),
      leaseToken: "lease-live",
    }),
  ).toBe(true);
  db.prepare(
    "UPDATE tf_v1_operations SET status = 'failed', effect = 'none', error_code = 'err', error_message = 'failed', lease_token = NULL, lease_until_ms = NULL WHERE id = 'op-ver-2'",
  ).run();
  expect(await readV1WorkerVersionConfiguredInputs(sql, "op-ver-2")).toBeNull();

  // 3. Native deletions: lease-fenced stage + mark deleted
  seedResourceAndOp(db, {
    uid: "ver-1",
    opId: "op-ver-1-del",
    formUrl: forms.WorkerVersion,
    action: "delete",
    generation: 2,
    leaseToken: "del-lease",
  });
  expect(
    await stageV1WorkerNativeDeletion(sql, {
      operationId: "op-ver-1-del",
      nativeIdentity: "v1w-script-abc",
      resourceUid: "ver-1",
      principal: owner.principal,
      leaseToken: "wrong-del-lease",
    }),
  ).toBe("conflict");
  expect(
    await stageV1WorkerNativeDeletion(sql, {
      operationId: "op-ver-1-del",
      nativeIdentity: "v1w-script-abc",
      resourceUid: "ver-1",
      principal: owner.principal,
      leaseToken: "del-lease",
    }),
  ).toBe("staged");
  expect(
    await markV1WorkerNativeDeletionDeleted(sql, {
      operationId: "op-ver-1-del",
      nativeIdentity: "v1w-script-abc",
      leaseToken: "del-lease",
    }),
  ).toBe(true);
  expect(
    await listV1WorkerNativeDeletions(sql, { operationId: "op-ver-1-del", state: "deleted" }),
  ).toHaveLength(1);

  // 4. Invocations: send_authorized + sqlite_drain_state='pending' + lease_expired_fenced
  const shortLease = Date.now() + 250;
  expect(
    await admitV1WorkerInvocation(sql, {
      invocationId: "inv-1",
      custodyToken: "cust-1",
      principal: owner.principal,
      targetKey,
      workerUid: "wrk-1",
      deploymentUid: "dep-1",
      deploymentGeneration: 1,
      versionUid: "ver-1",
      versionGeneration: 1,
      versionOperationId: "op-ver-1",
      nativeIdentity: "v1w-script-abc",
      closureDigest: digest,
      confirmedReceipt: "rcpt-1",
      ingressKind: "endpoint",
      leaseUntilMs: shortLease,
    }),
  ).toBe("admitted");
  expect(
    await authorizeV1WorkerInvocationSend(sql, { invocationId: "inv-1", custodyToken: "cust-1" }),
  ).toBe(true);
  expect(
    await armV1WorkerInvocationSqliteDrain(sql, { invocationId: "inv-1", custodyToken: "cust-1" }),
  ).toBe(true);
  // Cannot retire while sqlite_drain_state is pending
  expect(
    await retireV1WorkerInvocation(sql, {
      invocationId: "inv-1",
      custodyToken: "cust-1",
      retirementReceiptDigest: sha256Digest("retire-1"),
    }),
  ).toBe(false);
  // Cannot fence while lease is still active!
  await expect(
    sql.run(
      "UPDATE tf_v1_worker_invocations SET phase = 'lease_expired_fenced', retired_at_ms = ? WHERE invocation_id = 'inv-1'",
      [Date.now()],
    ),
  ).rejects.toThrow(/tf_v1_worker_invocation_transition_invalid/);
  // C1: Decreasing lease_until_ms on an active invocation is forbidden by trigger!
  await expect(
    sql.run(
      "UPDATE tf_v1_worker_invocations SET lease_until_ms = ? WHERE invocation_id = 'inv-1'",
      [Date.now() - 1000],
    ),
  ).rejects.toThrow(/tf_v1_worker_invocation_transition_invalid/);
  expect(await fenceExpiredV1WorkerInvocations(sql, { workerUid: "wrk-1" })).toBe(0);
  expect(
    await countActiveV1WorkerInvocations(sql, { principal: owner.principal, workerUid: "wrk-1" }),
  ).toBe(1);

  // Wait for short real lease to expire -> fenceExpiredV1WorkerInvocations unblocks drain!
  await Bun.sleep(320);
  expect(await fenceExpiredV1WorkerInvocations(sql, { workerUid: "wrk-1" })).toBe(1);
  expect(await readV1WorkerInvocation(sql, "inv-1")).toMatchObject({
    phase: "lease_expired_fenced",
    bodyState: "aborted",
  });
  expect(
    await countActiveV1WorkerInvocations(sql, { principal: owner.principal, workerUid: "wrk-1" }),
  ).toBe(0);

  // Also test clean retirement path after sqlite drain completes
  expect(
    await admitV1WorkerInvocation(sql, {
      invocationId: "inv-2",
      custodyToken: "cust-2",
      principal: owner.principal,
      targetKey,
      workerUid: "wrk-1",
      deploymentUid: "dep-1",
      deploymentGeneration: 1,
      versionUid: "ver-1",
      versionGeneration: 1,
      versionOperationId: "op-ver-1",
      nativeIdentity: "v1w-script-abc",
      closureDigest: digest,
      confirmedReceipt: "rcpt-1",
      ingressKind: "cron",
      leaseUntilMs: Date.now() + 60_000,
    }),
  ).toBe("admitted");
  expect(
    await authorizeV1WorkerInvocationSend(sql, { invocationId: "inv-2", custodyToken: "cust-2" }),
  ).toBe(true);
  expect(
    await armV1WorkerInvocationSqliteDrain(sql, { invocationId: "inv-2", custodyToken: "cust-2" }),
  ).toBe(true);
  expect(
    await markV1WorkerInvocationSqliteDrained(sql, {
      invocationId: "inv-2",
      custodyToken: "cust-2",
    }),
  ).toBe(true);
  expect(
    await retireV1WorkerInvocation(sql, {
      invocationId: "inv-2",
      custodyToken: "cust-2",
      retirementReceiptDigest: sha256Digest("retire-2"),
    }),
  ).toBe(true);

  // 5. Cron match claim -> dispatched -> succeeded
  const minute = Math.floor(Date.now() / 60_000) * 60_000;
  expect(
    await claimV1WorkerCronMatch(sql, {
      triggerUid: "cron-1",
      scheduledMinuteMs: minute,
      leaseToken: "cron-lease-1",
    }),
  ).toBe("claimed");
  expect(
    await claimV1WorkerCronMatch(sql, {
      triggerUid: "cron-1",
      scheduledMinuteMs: minute,
      leaseToken: "cron-lease-2",
    }),
  ).toBe("already_claimed");
  expect(
    await markV1WorkerCronMatchDispatched(sql, {
      triggerUid: "cron-1",
      scheduledMinuteMs: minute,
      leaseToken: "cron-lease-1",
      invocationId: "inv-2",
    }),
  ).toBe(true);
  expect(
    await completeV1WorkerCronMatch(sql, {
      triggerUid: "cron-1",
      scheduledMinuteMs: minute,
      leaseToken: "cron-lease-1",
      status: "succeeded",
    }),
  ).toBe(true);
  expect(
    await readV1WorkerCronMatch(sql, { triggerUid: "cron-1", scheduledMinuteMs: minute }),
  ).toMatchObject({ status: "succeeded", invocationId: "inv-2" });

  // 6. Custom domain active hostname uniqueness + reuse after soft-delete
  await upsertV1CustomDomain(sql, {
    resourceUid: "dom-1",
    principal: owner.principal,
    hostname: "app.example.com",
    cloudflareHostnameId: "cf-ch-1",
    status: "active",
    sslStatus: "active",
    verificationRecords: [{ type: "TXT", name: "_cf.app.example.com", value: "tok" }],
  });
  await expect(
    upsertV1CustomDomain(sql, {
      resourceUid: "dom-2",
      principal: owner.principal,
      hostname: "app.example.com",
      status: "pending",
      sslStatus: "initializing",
    }),
  ).rejects.toThrow(/UNIQUE/);
  expect(await readActiveV1CustomDomainByHostname(sql, "app.example.com")).toMatchObject({
    resourceUid: "dom-1",
    cloudflareHostnameId: "cf-ch-1",
  });
  expect(
    await markV1CustomDomainDeleted(sql, { resourceUid: "dom-1", principal: owner.principal }),
  ).toBe(true);
  expect(await readActiveV1CustomDomainByHostname(sql, "app.example.com")).toBeNull();
  await upsertV1CustomDomain(sql, {
    resourceUid: "dom-2",
    principal: owner.principal,
    hostname: "app.example.com",
    status: "pending",
    sslStatus: "pending_validation",
  });
  expect(await readV1CustomDomain(sql, "dom-2")).toMatchObject({
    resourceUid: "dom-2",
    hostname: "app.example.com",
    deletedAtMs: null,
  });
});

test("0003 SQL triggers reject stale leases on actor and workflow custody tables", async () => {
  using db = migratedDatabase(100);
  const sql = await initDb(db);
  seedResourceAndOp(db, { uid: "wrk-s1", opId: "op-wrk-s1", formUrl: forms.ModuleWorker });
  seedResourceAndOp(db, { uid: "act-s1", opId: "op-act-s1", formUrl: forms.ActorNamespace });
  seedResourceAndOp(db, { uid: "wf-s1", opId: "op-wf-s1", formUrl: forms.DurableWorkflow });

  // Wrong lease rejected
  await expect(
    sql.run(
      `INSERT INTO tf_v1_actor_namespace_custody
         (namespace_uid, principal, worker_uid, class_name, state, generation, operation_id, lease_token, updated_at_ms)
       VALUES ('act-s1', ?, 'wrk-s1', 'RoomActor', 'registered', 1, 'op-act-s1', 'wrong-lease', ?)`,
      [owner.principal, Date.now()],
    ),
  ).rejects.toThrow(/tf_v1_actor_namespace_custody_writer_fenced/);

  await expect(
    sql.run(
      `INSERT INTO tf_v1_workflow_custody
         (workflow_uid, principal, worker_uid, class_name, state, generation, operation_id, lease_token, updated_at_ms)
       VALUES ('wf-s1', ?, 'wrk-s1', 'OrderWorkflow', 'registered', 1, 'op-wf-s1', 'wrong-lease', ?)`,
      [owner.principal, Date.now()],
    ),
  ).rejects.toThrow(/tf_v1_workflow_custody_writer_fenced/);

  // Valid lease succeeds
  await sql.run(
    `INSERT INTO tf_v1_actor_namespace_custody
       (namespace_uid, principal, worker_uid, class_name, state, generation, operation_id, lease_token, updated_at_ms)
     VALUES ('act-s1', ?, 'wrk-s1', 'RoomActor', 'registered', 1, 'op-act-s1', 'lease-live', ?)`,
    [owner.principal, Date.now()],
  );
  await sql.run(
    `INSERT INTO tf_v1_workflow_custody
       (workflow_uid, principal, worker_uid, class_name, state, generation, operation_id, lease_token, updated_at_ms)
     VALUES ('wf-s1', ?, 'wrk-s1', 'OrderWorkflow', 'registered', 1, 'op-wf-s1', 'lease-live', ?)`,
    [owner.principal, Date.now()],
  );
  // Deleting active registered rows is forbidden
  await expect(
    sql.run("DELETE FROM tf_v1_actor_namespace_custody WHERE namespace_uid = 'act-s1'"),
  ).rejects.toThrow(/tf_v1_actor_namespace_custody_active_immutable/);
  await expect(
    sql.run("DELETE FROM tf_v1_workflow_custody WHERE workflow_uid = 'wf-s1'"),
  ).rejects.toThrow(/tf_v1_workflow_custody_active_immutable/);
  // Queue clock cursor upsert works
  await sql.run(
    "INSERT INTO tf_v1_queue_clock_cursors (clock_key, last_queue_id, updated_at_ms) VALUES ('default', 'tfv1q:q1', ?)",
    [Date.now()],
  );
  expect(
    await sql.query(
      "SELECT last_queue_id FROM tf_v1_queue_clock_cursors WHERE clock_key = 'default'",
    ),
  ).toEqual([{ last_queue_id: "tfv1q:q1" }]);
});

test("ModuleWorker, WorkerCronTrigger (:00Z & scheduleReady), publication helpers, and invocation lease_expired_fenced retirement work end-to-end", async () => {
  using db = migratedDatabase(100);
  const sql = await initDb(db);

  const workerCode = new TextEncoder().encode(
    "export default { fetch() { return new Response('ok'); }, scheduled() {}, queue() {} };",
  );
  const manifest = new TextEncoder().encode(
    JSON.stringify({
      entrypoint: "index.mjs",
      files: [
        {
          path: "index.mjs",
          url: "https://artifacts.example.com/index.mjs",
          mediaType: "application/javascript+module",
          sha256: sha256Hex(workerCode),
        },
      ],
    }),
  );
  const blobs = new Map<string, Uint8Array>([
    ["https://artifacts.example.com/worker-manifest.json", manifest],
    ["https://artifacts.example.com/index.mjs", workerCode],
  ]);

  let cronProviderReady = true;
  const versionBackend: V2Backend = {
    id: "wfp-v1-worker-version",
    targetKey,
    async execute(input) {
      if (input.action === "delete") return { kind: "complete", observed: {}, output: {} };
      await recordV1WorkerNativeEffectIntent(sql, {
        operationId: input.operationId,
        leaseToken: input.leaseToken,
        principal: input.principal,
        resourceUid: input.resourceUid,
        generation: input.generation,
        nativeIdentity: "v1w-script-drain",
        closureDigest: sha256Digest(workerCode),
      });
      await confirmV1WorkerNativeEffect(sql, {
        operationId: input.operationId,
        leaseToken: input.leaseToken,
        confirmedReceipt: "rcpt-drain",
      });
      return {
        kind: "complete",
        observed: { ready: true, resolvedBindings: true, bundleVerified: true },
        output: {},
      };
    },
    async reconcile(input) {
      return this.execute(input);
    },
  };
  const deploymentBackend: V2Backend = {
    id: "wfp-v1-worker-deployment",
    targetKey,
    async execute(input) {
      if (input.action === "delete") return { kind: "complete", observed: {}, output: {} };
      const versions = (
        input.spec.versions as readonly {
          readonly workerVersion: { readonly resourceUid: string };
          readonly weight: number;
        }[]
      ).map((entry) => ({
        resourceUid: entry.workerVersion.resourceUid,
        weight: entry.weight,
      }));
      return {
        kind: "complete",
        observed: { ready: true, active: true, selectedVersions: versions },
        output: {},
      };
    },
    async reconcile(input) {
      return this.execute(input);
    },
  };
  const endpointBackend: V2Backend = {
    id: "wfp-v1-worker-endpoint",
    targetKey,
    async execute(input) {
      if (input.action === "delete") return { kind: "complete", observed: {}, output: {} };
      const hostname = `${input.resourceUid}.workers.example.com`;
      return {
        kind: "complete",
        observed: { tlsReady: true, activeDeploymentRouteReady: true },
        output: { hostname, url: `https://${hostname}/` },
      };
    },
    async reconcile(input) {
      return this.execute(input);
    },
  };
  const customDomainBackend: V2Backend = {
    id: "wfp-v1-worker-custom-domain",
    targetKey,
    async execute(input) {
      if (input.action === "delete") return { kind: "complete", observed: {}, output: {} };
      const hostname = String(input.spec.hostname);
      return {
        kind: "complete",
        observed: {
          tlsReady: true,
          activeDeploymentRouteReady: true,
          dnsControlVerified: true,
        },
        output: { hostname, url: `https://${hostname}/` },
      };
    },
    async reconcile(input) {
      return this.execute(input);
    },
  };

  const fixture = createHostFixture(sql, {
    artifactSource: {
      async read(req) {
        const found = blobs.get(req.url);
        if (!found) throw new Error("missing artifact");
        return found;
      },
    },
    moduleWorker: true,
    workerVersion: {
      backend: versionBackend,
      observe: async () => ({
        observed: { ready: true, resolvedBindings: true, bundleVerified: true },
        output: {},
      }),
    },
    workerDeployment: {
      backend: deploymentBackend,
      observe: async (ctx) => ({
        observed: ctx.resource.observed,
        output: {},
      }),
    },
    workerEndpoint: {
      backend: endpointBackend,
      observe: async (ctx) => ({
        observed: { tlsReady: true, activeDeploymentRouteReady: true },
        output: ctx.resource.output,
      }),
    },
    workerCustomDomain: {
      backend: customDomainBackend,
      observe: async (ctx) => ({
        observed: { tlsReady: true, activeDeploymentRouteReady: true, dnsControlVerified: true },
        output: ctx.resource.output,
      }),
    },
    workerCronTrigger: {
      verifyScheduleReady: async () => cronProviderReady,
    },
  });

  const workerOp = await fixture.create("ModuleWorker", {}, "my-worker");
  const workerUid = workerOp.resourceUid;
  expect((await fixture.host.core.getResource(owner, workerUid)).observed).toEqual({
    activeDeploymentUid: null,
    ready: false,
  });

  const bundleOp = await fixture.create(
    "WorkerBundle",
    {
      artifact: {
        url: "https://artifacts.example.com/worker-manifest.json",
        sha256: sha256Hex(manifest),
      },
    },
    "my-bundle",
  );
  const versionOp = await fixture.create(
    "WorkerVersion",
    {
      worker: { resourceUid: workerUid },
      bundle: { resourceUid: bundleOp.resourceUid },
      handlers: ["fetch", "scheduled", "queue"],
    },
    "my-version",
  );
  const depOp = await fixture.create(
    "WorkerDeployment",
    {
      worker: { resourceUid: workerUid },
      versions: [{ workerVersion: { resourceUid: versionOp.resourceUid }, weight: 10000 }],
    },
    "my-deployment",
  );

  // Refresh ModuleWorker -> observes activeDeploymentUid & ready: true
  const refreshedWorker = await fixture.refresh(workerUid);
  expect(refreshedWorker.observed).toEqual({
    activeDeploymentUid: depOp.resourceUid,
    ready: true,
  });

  // Verify publication-state readers
  const activeDep = await readActiveV1WorkerDeployment(sql, {
    principal: owner.principal,
    workerUid,
  });
  expect(activeDep).toMatchObject({
    deploymentUid: depOp.resourceUid,
    active: true,
    ready: true,
  });
  const versionGraph = await resolveV1WorkerVersionGraph(sql, {
    principal: owner.principal,
    versionUid: versionOp.resourceUid,
  });
  expect(versionGraph?.bundle?.artifact.manifestSha256).toBe(sha256Hex(manifest));
  const artifactInfo = await readV1ArtifactManifestAndDigests(sql, {
    principal: owner.principal,
    resourceUid: bundleOp.resourceUid,
    formUrl: forms.WorkerBundle,
  });
  expect(artifactInfo?.files[0]?.path).toBe("index.mjs");
  const rawFileBytes = await readV1ArtifactFileBytes(sql, {
    resourceUid: bundleOp.resourceUid,
    fileIndex: 0,
    expectedSha256: sha256Hex(workerCode),
  });
  expect(new TextDecoder().decode(rawFileBytes ?? new Uint8Array())).toContain("scheduled()");

  // WorkerEndpoint & WorkerCustomDomain pass validateEdgeSnapshot
  const epOp = await fixture.create(
    "WorkerEndpoint",
    { worker: { resourceUid: workerUid } },
    "my-endpoint",
  );
  expect((await fixture.refresh(epOp.resourceUid)).observed).toEqual({
    tlsReady: true,
    activeDeploymentRouteReady: true,
  });
  const cdOp = await fixture.create(
    "WorkerCustomDomain",
    { worker: { resourceUid: workerUid }, hostname: "api.example.com" },
    "my-domain",
  );
  expect((await fixture.refresh(cdOp.resourceUid)).output).toEqual({
    hostname: "api.example.com",
    url: "https://api.example.com/",
  });

  // WorkerCronTrigger: nextMatchAt ends with :00Z and matches expression!
  const cronOp = await fixture.create(
    "WorkerCronTrigger",
    { worker: { resourceUid: workerUid }, cron: "*/5 * * * *" },
    "my-cron",
  );
  const cronRes = await fixture.host.core.getResource(owner, cronOp.resourceUid);
  expect(cronRes.observed.cron).toBe("*/5 * * * *");
  expect(cronRes.observed.timezone).toBe("UTC");
  expect(cronRes.observed.scheduleReady).toBe(true);
  expect(typeof cronRes.observed.nextMatchAt).toBe("string");
  expect((cronRes.observed.nextMatchAt as string).endsWith(":00Z")).toBe(true);
  expect(isEdgeCron("*/5 * * * *", new Date(cronRes.observed.nextMatchAt as string))).toBe(true);
  expect(nextEdgeCronMatchAt("0 0 31 2 *", Date.UTC(2026, 0, 1))).toBeNull();

  // When schedule provider reports not ready, refresh omits nextMatchAt
  cronProviderReady = false;
  const unreadyCron = await fixture.refresh(cronOp.resourceUid);
  expect(unreadyCron.observed).toEqual({
    cron: "*/5 * * * *",
    timezone: "UTC",
    scheduleReady: false,
  });

  // Clean up dependents, then verify an active invocation holds ModuleWorker DELETE until lease expires
  expect((await fixture.remove(cronOp.resourceUid, 1)).settled?.status).toBe("succeeded");
  expect((await fixture.remove(cdOp.resourceUid, 1)).settled?.status).toBe("succeeded");
  expect((await fixture.remove(epOp.resourceUid, 1)).settled?.status).toBe("succeeded");
  expect((await fixture.remove(depOp.resourceUid, 1)).settled?.status).toBe("succeeded");
  expect((await fixture.remove(versionOp.resourceUid, 1)).settled?.status).toBe("succeeded");

  await admitV1WorkerInvocation(sql, {
    invocationId: "inv-drain-1",
    custodyToken: "cust-drain-1",
    principal: owner.principal,
    targetKey,
    workerUid,
    deploymentUid: depOp.resourceUid,
    deploymentGeneration: 1,
    versionUid: versionOp.resourceUid,
    versionGeneration: 1,
    versionOperationId: versionOp.id,
    nativeIdentity: "v1w-script-drain",
    closureDigest: sha256Digest(workerCode),
    confirmedReceipt: "rcpt-drain",
    ingressKind: "endpoint",
    leaseUntilMs: Date.now() + 250,
  });
  await authorizeV1WorkerInvocationSend(sql, {
    invocationId: "inv-drain-1",
    custodyToken: "cust-drain-1",
  });

  const { operation: wrkDelOp } = await fixture.host.core.deleteResource(owner, workerUid, key(1));
  // Active invocation keeps ModuleWorker DELETE pending
  expect(await fixture.host.runNext()).toMatchObject({ id: wrkDelOp.id, status: "pending" });

  // Let short real invocation lease expire -> next pass fences invocation to lease_expired_fenced and succeeds!
  await Bun.sleep(320);
  fixture.advanceLease();
  expect(await fixture.host.runNext()).toMatchObject({ id: wrkDelOp.id, status: "succeeded" });
  expect(await readV1WorkerInvocation(sql, "inv-drain-1")).toMatchObject({
    phase: "lease_expired_fenced",
  });
});

test("QueueConsumer (ledgerMode: v1 + tfv1q: + observe + update + delete) works end-to-end", async () => {
  using db = migratedDatabase(100);
  const sql = await initDb(db);

  const workerCode = new TextEncoder().encode("export default { queue() {} };");
  const manifest = new TextEncoder().encode(
    JSON.stringify({
      entrypoint: "queue.mjs",
      files: [
        {
          path: "queue.mjs",
          url: "https://artifacts.example.com/queue.mjs",
          mediaType: "application/javascript+module",
          sha256: sha256Hex(workerCode),
        },
      ],
    }),
  );
  const blobs = new Map<string, Uint8Array>([
    ["https://artifacts.example.com/q-manifest.json", manifest],
    ["https://artifacts.example.com/queue.mjs", workerCode],
  ]);

  const fixture = createHostFixture(sql, {
    artifactSource: {
      async read(req) {
        const found = blobs.get(req.url);
        if (!found) throw new Error("missing");
        return found;
      },
    },
    queueSql: true,
    queueConsumer: true,
    moduleWorker: true,
    workerVersion: {
      backend: {
        id: "wfp-v1-version-q",
        targetKey,
        execute: async (i) =>
          i.action === "delete"
            ? { kind: "complete", observed: {}, output: {} }
            : {
                kind: "complete",
                observed: { ready: true, resolvedBindings: true, bundleVerified: true },
                output: {},
              },
        reconcile: async (i) =>
          i.action === "delete"
            ? { kind: "complete", observed: {}, output: {} }
            : {
                kind: "complete",
                observed: { ready: true, resolvedBindings: true, bundleVerified: true },
                output: {},
              },
      },
      observe: async () => ({
        observed: { ready: true, resolvedBindings: true, bundleVerified: true },
        output: {},
      }),
    },
    workerDeployment: {
      backend: {
        id: "wfp-v1-dep-q",
        targetKey,
        execute: async (i) =>
          i.action === "delete"
            ? { kind: "complete", observed: {}, output: {} }
            : {
                kind: "complete",
                observed: {
                  ready: true,
                  active: true,
                  selectedVersions: (
                    i.spec.versions as readonly {
                      readonly workerVersion: { readonly resourceUid: string };
                      readonly weight: number;
                    }[]
                  ).map((v) => ({ resourceUid: v.workerVersion.resourceUid, weight: v.weight })),
                },
                output: {},
              },
        reconcile: async (i) =>
          i.action === "delete"
            ? { kind: "complete", observed: {}, output: {} }
            : {
                kind: "complete",
                observed: {
                  ready: true,
                  active: true,
                  selectedVersions: (
                    i.spec.versions as readonly {
                      readonly workerVersion: { readonly resourceUid: string };
                      readonly weight: number;
                    }[]
                  ).map((v) => ({ resourceUid: v.workerVersion.resourceUid, weight: v.weight })),
                },
                output: {},
              },
      },
      observe: async (ctx) => ({ observed: ctx.resource.observed, output: {} }),
    },
  });

  const queueOp = await fixture.create(
    "AtLeastOnceQueue",
    { deliveryDelaySeconds: 0, messageRetentionSeconds: 3600 },
    "jobs",
  );
  const dlqOp = await fixture.create(
    "AtLeastOnceQueue",
    { deliveryDelaySeconds: 0, messageRetentionSeconds: 7200 },
    "jobs-dlq",
  );
  const workerOp = await fixture.create("ModuleWorker", {}, "q-worker");
  const bundleOp = await fixture.create(
    "WorkerBundle",
    {
      artifact: {
        url: "https://artifacts.example.com/q-manifest.json",
        sha256: sha256Hex(manifest),
      },
    },
    "q-bundle",
  );
  const versionOp = await fixture.create(
    "WorkerVersion",
    {
      worker: { resourceUid: workerOp.resourceUid },
      bundle: { resourceUid: bundleOp.resourceUid },
      handlers: ["queue"],
    },
    "q-version",
  );
  await fixture.create(
    "WorkerDeployment",
    {
      worker: { resourceUid: workerOp.resourceUid },
      versions: [{ workerVersion: { resourceUid: versionOp.resourceUid }, weight: 10000 }],
    },
    "q-deploy",
  );

  const consumerSpec: JsonObject = {
    queue: { resourceUid: queueOp.resourceUid },
    worker: { resourceUid: workerOp.resourceUid },
    maxBatchSize: 10,
    maxBatchTimeoutSeconds: 5,
    maxConcurrency: 4,
    maxRetries: 3,
    retryDelaySeconds: 10,
    deadLetterQueue: { resourceUid: dlqOp.resourceUid },
  };
  const consumerOp = await fixture.create("QueueConsumer", consumerSpec, "jobs-consumer");

  // Custody row uses tfv1q:<uid>
  const custodyRows = await sql.query(
    "SELECT queue_id, consumer_id, state, max_retries, dead_letter_queue_id FROM queue_consumer_custody WHERE queue_id = ?",
    [v1QueueId(queueOp.resourceUid)],
  );
  expect(custodyRows).toEqual([
    {
      queue_id: v1QueueId(queueOp.resourceUid),
      consumer_id: consumerOp.resourceUid,
      state: "active",
      max_retries: 3,
      dead_letter_queue_id: v1QueueId(dlqOp.resourceUid),
    },
  ]);

  // Direct observer + ?refresh=true
  expect(
    await observeV1QueueConsumer(
      sql,
      {
        principal: owner.principal,
        space: "alice",
        resourceUid: consumerOp.resourceUid,
        targetKey,
        backendId: V1_QUEUE_CONSUMER_BACKEND_ID,
      },
      consumerSpec,
    ),
  ).toEqual({ queueExists: true, workerExists: true, consumerAttached: true });
  expect((await fixture.refresh(consumerOp.resourceUid)).observed).toEqual({
    queueExists: true,
    workerExists: true,
    consumerAttached: true,
  });

  // Update policy -> generation increments cleanly
  await fixture.update(
    consumerOp.resourceUid,
    { ...consumerSpec, maxRetries: 5, retryDelaySeconds: 20 },
    1,
  );
  expect(
    await sql.query(
      "SELECT generation, state, max_retries, retry_delay_seconds FROM queue_consumer_custody WHERE queue_id = ?",
      [v1QueueId(queueOp.resourceUid)],
    ),
  ).toEqual([{ generation: 2, state: "active", max_retries: 5, retry_delay_seconds: 20 }]);

  // Delete consumer -> tombstone
  expect((await fixture.remove(consumerOp.resourceUid, 2)).settled?.status).toBe("succeeded");
  expect(
    await sql.query("SELECT state FROM queue_consumer_custody WHERE queue_id = ?", [
      v1QueueId(queueOp.resourceUid),
    ]),
  ).toEqual([{ state: "tombstone" }]);
});

test("SQLiteMigrationApplication (ledgerMode: v1 + tf_v1_artifact_* + observe + drift detection) works end-to-end", async () => {
  using db = migratedDatabase(100);
  const sql = await initDb(db);

  // Target tenant SQLite database (real node:sqlite DatabaseSync)
  const tenantDbs = new Map<string, DatabaseSync>();
  const ensureTenantDb = (uid: string) => {
    let target = tenantDbs.get(uid);
    if (!target) {
      target = new DatabaseSync(":memory:");
      target.exec(`CREATE TABLE IF NOT EXISTS _takoform_sqlite_migrations (
        sequence INTEGER PRIMARY KEY,
        path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        operation_id TEXT NOT NULL
      )`);
      tenantDbs.set(uid, target);
    }
    return target;
  };

  const sql1 = new TextEncoder().encode("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);");
  const sql2 = new TextEncoder().encode("CREATE INDEX notes_body ON notes (body);");
  const migManifest = new TextEncoder().encode(
    JSON.stringify({
      files: [
        {
          path: "0001_notes.sql",
          url: "https://artifacts.example.com/0001_notes.sql",
          mediaType: "application/sql",
          sha256: sha256Hex(sql1),
        },
        {
          path: "0002_notes_idx.sql",
          url: "https://artifacts.example.com/0002_notes_idx.sql",
          mediaType: "application/sql",
          sha256: sha256Hex(sql2),
        },
      ],
    }),
  );
  const blobs = new Map<string, Uint8Array>([
    ["https://artifacts.example.com/mig-manifest.json", migManifest],
    ["https://artifacts.example.com/0001_notes.sql", sql1],
    ["https://artifacts.example.com/0002_notes_idx.sql", sql2],
  ]);

  const migrationPort = createSQLiteMigrationApplicationNativePort({
    async withAuthorizedDatabase({ resourceUid, stillAuthorized, use }) {
      if (!(await stillAuthorized())) throw new Error("unauthorized");
      return await use(ensureTenantDb(resourceUid));
    },
  });

  const fixture = createHostFixture(sql, {
    artifactSource: {
      async read(req) {
        const found = blobs.get(req.url);
        if (!found) throw new Error("missing");
        return found;
      },
    },
    sqliteStore: {
      targetKey,
      async ensureCreated(input) {
        ensureTenantDb(input.resourceUid);
        return "present";
      },
      async inspect(input) {
        return tenantDbs.has(input.resourceUid) ? "present" : "absent";
      },
      async ensureDeleted(input) {
        tenantDbs.get(input.resourceUid)?.close();
        tenantDbs.delete(input.resourceUid);
        return "absent";
      },
      async observe(id) {
        return tenantDbs.has(id.resourceUid) ? "present" : "absent";
      },
    },
    sqliteMigrationApplication: {
      migrationPort,
      async readAppliedLedger({ databaseUid }) {
        const target = tenantDbs.get(databaseUid);
        if (!target) return null;
        return readSQLiteMigrationLedger(target).map((row) => ({
          path: row.path,
          sha256: row.sha256,
        }));
      },
    },
  });

  const dbOp = await fixture.create("SQLiteDatabase", {}, "app-db");
  const setOp = await fixture.create(
    "SQLiteMigrationSet",
    {
      artifact: {
        url: "https://artifacts.example.com/mig-manifest.json",
        sha256: sha256Hex(migManifest),
      },
    },
    "app-migrations",
  );
  const appOp = await fixture.create(
    "SQLiteMigrationApplication",
    {
      database: { resourceUid: dbOp.resourceUid },
      migrationSet: { resourceUid: setOp.resourceUid },
    },
    "app-mig-apply",
  );

  const expectedEntries = [
    { path: "0001_notes.sql", sha256: sha256Hex(sql1) },
    { path: "0002_notes_idx.sql", sha256: sha256Hex(sql2) },
  ];
  const appliedResource = await fixture.host.core.getResource(owner, appOp.resourceUid);
  expect(appliedResource.observed).toEqual({
    databaseUid: dbOp.resourceUid,
    migrationSetUid: setOp.resourceUid,
    ready: true,
    appliedEntries: expectedEntries,
    targetEntries: expectedEntries,
  });
  // Verify user table actually exists in target DB!
  const targetDb = ensureTenantDb(dbOp.resourceUid);
  targetDb.exec("INSERT INTO notes (body) VALUES ('hello')");
  expect(targetDb.prepare("SELECT body FROM notes").all()).toEqual([{ body: "hello" }]);

  // Refresh confirms ready: true
  expect((await fixture.refresh(appOp.resourceUid)).observed).toMatchObject({ ready: true });

  // Drift detection: alter applied ledger -> refresh detects ready: false with exact appliedEntries!
  targetDb.exec("DELETE FROM _takoform_sqlite_migrations WHERE sequence = 2");
  const drifted = await fixture.refresh(appOp.resourceUid);
  expect(drifted.observed).toEqual({
    databaseUid: dbOp.resourceUid,
    migrationSetUid: setOp.resourceUid,
    ready: false,
    appliedEntries: expectedEntries.slice(0, 1),
    targetEntries: expectedEntries,
  });

  // Delete relationship leaves database table untouched
  expect((await fixture.remove(appOp.resourceUid, 1)).settled?.status).toBe("succeeded");
  expect(targetDb.prepare("SELECT body FROM notes").all()).toEqual([{ body: "hello" }]);
  targetDb.close();
});

test("ActorNamespace and DurableWorkflow v1 backends + SQL graph + workflow v1 authority work end-to-end", async () => {
  using db = migratedDatabase(100);
  const sql = await initDb(db);

  const registeredActors = new Set<string>();
  let actorCounts = { activeActorCount: 3, pendingAlarmCount: 1, openSocketCount: 2 };
  const registeredWorkflows = new Set<string>();
  let wfCounts = {
    queued: 1,
    running: 2,
    sleeping: 3,
    waiting: 4,
    complete: 5,
    errored: 0,
    terminated: 1,
  };

  const fixture = createHostFixture(sql, {
    moduleWorker: true,
    actorNamespace: {
      async register(input) {
        registeredActors.add(`${input.namespaceUid}:${input.className}`);
        return "registered";
      },
      async unregister(input) {
        registeredActors.delete(`${input.namespaceUid}:${input.className}`);
        return "unregistered";
      },
      async observeCounts() {
        return { ready: true, ...actorCounts };
      },
    },
    durableWorkflow: {
      async register(input) {
        registeredWorkflows.add(`${input.workflowUid}:${input.className}`);
        return "registered";
      },
      async unregister(input) {
        registeredWorkflows.delete(`${input.workflowUid}:${input.className}`);
        return "unregistered";
      },
      async observeInstanceCounts() {
        return { ready: true, instanceCounts: wfCounts };
      },
    },
  });

  const workerOp = await fixture.create("ModuleWorker", {}, "stateful-worker");
  const actorOp = await fixture.create(
    "ActorNamespace",
    { worker: { resourceUid: workerOp.resourceUid }, className: "ChatRoom" },
    "chat-rooms",
  );
  const wfOp = await fixture.create(
    "DurableWorkflow",
    { worker: { resourceUid: workerOp.resourceUid }, className: "BillingFlow" },
    "billing-flow",
  );

  // ActorNamespace checks: registration, custody row, SQL graph reader, live refresh
  expect(registeredActors.has(`${actorOp.resourceUid}:ChatRoom`)).toBe(true);
  expect(
    await sql.query(
      "SELECT state, class_name FROM tf_v1_actor_namespace_custody WHERE namespace_uid = ?",
      [actorOp.resourceUid],
    ),
  ).toEqual([{ state: "registered", class_name: "ChatRoom" }]);
  const graphReader = createV1ActorNamespaceSqlGraphReader({ sql, targetKey });
  const graph = await graphReader.readGraph({
    principal: owner.principal,
    namespaceUid: actorOp.resourceUid,
  });
  expect(graph).toMatchObject({
    workerUid: workerOp.resourceUid,
    className: "ChatRoom",
    generation: 1,
  });
  if (!graph) throw new Error("Expected ActorNamespace SQL graph");
  expect(await graphReader.stillCurrent(graph)).toBe(true);
  expect(
    await graphReader.hasNamespaceAuthority({
      principal: owner.principal,
      namespaceUid: actorOp.resourceUid,
    }),
  ).toBe(true);

  actorCounts = { activeActorCount: 7, pendingAlarmCount: 2, openSocketCount: 5 };
  expect((await fixture.refresh(actorOp.resourceUid)).observed).toEqual({
    ready: true,
    activeActorCount: 7,
    pendingAlarmCount: 2,
    openSocketCount: 5,
  });

  // DurableWorkflow checks: registration, custody row, v1WorkflowLiveSql / v1WorkflowReadySql, live refresh
  expect(registeredWorkflows.has(`${wfOp.resourceUid}:BillingFlow`)).toBe(true);
  expect(
    await sql.query("SELECT state, class_name FROM tf_v1_workflow_custody WHERE workflow_uid = ?", [
      wfOp.resourceUid,
    ]),
  ).toEqual([{ state: "registered", class_name: "BillingFlow" }]);
  const wfAuthority = createV2WorkflowResourceAuthority(sql, { ledgerMode: "v1" });
  expect(V1_DURABLE_WORKFLOW_FORM_URL).toBe(forms.DurableWorkflow);
  expect(
    await sql.query(`SELECT 1 AS ok WHERE ${v1WorkflowLiveSql("?", "?")}`, [
      owner.principal,
      wfOp.resourceUid,
    ]),
  ).toEqual([{ ok: 1 }]);
  expect(
    await sql.query(`SELECT 1 AS ok WHERE ${v1WorkflowReadySql("?", "?")}`, [
      owner.principal,
      wfOp.resourceUid,
    ]),
  ).toEqual([{ ok: 1 }]);
  expect(
    await sql.query(
      `SELECT 1 AS ok WHERE ${workflowLiveSqlForAuthority(wfAuthority, "?", "?")} AND ${workflowReadySqlForAuthority(wfAuthority, "?", "?")}`,
      [owner.principal, wfOp.resourceUid, owner.principal, wfOp.resourceUid],
    ),
  ).toEqual([{ ok: 1 }]);

  wfCounts = { ...wfCounts, running: 9, complete: 42 };
  expect((await fixture.refresh(wfOp.resourceUid)).observed).toEqual({
    ready: true,
    instanceCounts: wfCounts,
  });

  // Delete both -> custody rows transition to unregistered & workflow authority stops matching
  expect((await fixture.remove(actorOp.resourceUid, 1)).settled?.status).toBe("succeeded");
  expect(registeredActors.size).toBe(0);
  expect(
    await sql.query("SELECT state FROM tf_v1_actor_namespace_custody WHERE namespace_uid = ?", [
      actorOp.resourceUid,
    ]),
  ).toEqual([{ state: "unregistered" }]);

  expect((await fixture.remove(wfOp.resourceUid, 1)).settled?.status).toBe("succeeded");
  expect(registeredWorkflows.size).toBe(0);
  expect(
    await sql.query("SELECT state FROM tf_v1_workflow_custody WHERE workflow_uid = ?", [
      wfOp.resourceUid,
    ]),
  ).toEqual([{ state: "unregistered" }]);
  expect(
    await sql.query(`SELECT 1 AS ok WHERE ${v1WorkflowLiveSql("?", "?")}`, [
      owner.principal,
      wfOp.resourceUid,
    ]),
  ).toEqual([]);
});

test("createTakoformV1NativeBackends rejects reusing v2 backend IDs and mismatched targetKeys", async () => {
  using db = migratedDatabase(100);
  const sql = await initDb(db);
  const noopBackend = (id: string, keyValue = targetKey): V2Backend => ({
    id,
    targetKey: keyValue,
    execute: async (_e: V2Execution) => ({ kind: "unknown" }),
    reconcile: async (_e: V2Execution) => ({ kind: "unknown" }),
  });
  const noopObserve = async () => ({ observed: {}, output: {} });

  expect(() =>
    createTakoformV1NativeBackends({
      sql,
      targetKey,
      moduleWorker: {
        backend: noopBackend(MODULE_WORKER_LIFECYCLE_BACKEND_ID),
        observe: noopObserve,
      },
    }),
  ).toThrow(TypeError);
  expect(() =>
    createTakoformV1NativeBackends({
      sql,
      targetKey,
      workerVersion: { backend: noopBackend(WORKER_BUNDLE_BACKEND_ID), observe: noopObserve },
    }),
  ).toThrow(TypeError);
  expect(() =>
    createTakoformV1NativeBackends({
      sql,
      targetKey,
      workerDeployment: {
        backend: noopBackend("wfp-v1-dep", "wrong-target"),
        observe: noopObserve,
      },
    }),
  ).toThrow(TypeError);
});

test("C1 + Private Audit C9: invocation SQL/TS monotonicity, confirmed-effect FK, and SQLite-drain/Tail-receipt deadlock break", async () => {
  using db = migratedDatabase(100);
  const sql = await initDb(db);
  const digest = sha256Digest("c1-c9-closure");

  seedResourceAndOp(db, {
    uid: "wrk-c9",
    opId: "op-wrk-c9",
    formUrl: forms.ModuleWorker,
    status: "succeeded",
    phase: "idle",
  });
  seedResourceAndOp(db, {
    uid: "dep-c9",
    opId: "op-dep-c9",
    formUrl: forms.WorkerDeployment,
    status: "succeeded",
    phase: "idle",
  });
  seedResourceAndOp(db, {
    uid: "ver-c9",
    opId: "op-ver-c9",
    formUrl: forms.WorkerVersion,
    leaseToken: "lease-c9",
  });
  // C1: Admit returns "conflict" when no confirmed tf_v1_worker_native_effects row exists (FK + trigger + TS check)
  expect(
    await admitV1WorkerInvocation(sql, {
      invocationId: "inv-no-effect",
      custodyToken: "cust-no-effect",
      principal: owner.principal,
      targetKey,
      workerUid: "wrk-c9",
      deploymentUid: "dep-c9",
      deploymentGeneration: 1,
      versionUid: "ver-c9",
      versionGeneration: 1,
      versionOperationId: "op-ver-c9",
      nativeIdentity: "v1w-c9",
      closureDigest: digest,
      confirmedReceipt: "rcpt-c9",
      ingressKind: "endpoint",
      leaseUntilMs: Date.now() + 60_000,
    }),
  ).toBe("conflict");

  // Record intent (not yet confirmed) -> admit still rejected with "conflict"!
  expect(
    await recordV1WorkerNativeEffectIntent(sql, {
      operationId: "op-ver-c9",
      leaseToken: "lease-c9",
      principal: owner.principal,
      resourceUid: "ver-c9",
      generation: 1,
      nativeIdentity: "v1w-c9",
      closureDigest: digest,
    }),
  ).toBe("recorded");
  expect(
    await admitV1WorkerInvocation(sql, {
      invocationId: "inv-unconfirmed",
      custodyToken: "cust-unconfirmed",
      principal: owner.principal,
      targetKey,
      workerUid: "wrk-c9",
      deploymentUid: "dep-c9",
      deploymentGeneration: 1,
      versionUid: "ver-c9",
      versionGeneration: 1,
      versionOperationId: "op-ver-c9",
      nativeIdentity: "v1w-c9",
      closureDigest: digest,
      confirmedReceipt: "rcpt-c9",
      ingressKind: "endpoint",
      leaseUntilMs: Date.now() + 60_000,
    }),
  ).toBe("conflict");

  // Confirm effect -> now admit succeeds!
  expect(
    await confirmV1WorkerNativeEffect(sql, {
      operationId: "op-ver-c9",
      leaseToken: "lease-c9",
      confirmedReceipt: "rcpt-c9",
    }),
  ).toBe(true);

  // Private Audit C9: Tail receipt arrives FIRST while sqlite_drain_state = 'pending',
  // then lease parks/expires, then SQLite drain confirms -> atomically transitions to phase = 'retired'!
  const shortLease = Date.now() + 250;
  expect(
    await admitV1WorkerInvocation(sql, {
      invocationId: "inv-c9-deadlock",
      custodyToken: "cust-c9-deadlock",
      principal: owner.principal,
      targetKey,
      workerUid: "wrk-c9",
      deploymentUid: "dep-c9",
      deploymentGeneration: 1,
      versionUid: "ver-c9",
      versionGeneration: 1,
      versionOperationId: "op-ver-c9",
      nativeIdentity: "v1w-c9",
      closureDigest: digest,
      confirmedReceipt: "rcpt-c9",
      ingressKind: "endpoint",
      leaseUntilMs: shortLease,
    }),
  ).toBe("admitted");
  expect(
    await authorizeV1WorkerInvocationSend(sql, {
      invocationId: "inv-c9-deadlock",
      custodyToken: "cust-c9-deadlock",
    }),
  ).toBe(true);
  expect(
    await armV1WorkerInvocationSqliteDrain(sql, {
      invocationId: "inv-c9-deadlock",
      custodyToken: "cust-c9-deadlock",
    }),
  ).toBe(true);

  const tailReceipt = sha256Digest("tail-receipt-c9");
  expect(
    await recordV1WorkerInvocationTailReceipt(sql, {
      invocationId: "inv-c9-deadlock",
      custodyToken: "cust-c9-deadlock",
      retirementReceiptDigest: tailReceipt,
    }),
  ).toEqual({ retired: false, awaitingSqliteDrain: true });

  const parked = await readV1WorkerInvocation(sql, "inv-c9-deadlock");
  expect(parked).toMatchObject({
    phase: "send_authorized",
    sqliteDrainState: "pending",
    retirementReceiptDigest: tailReceipt,
    bodyState: "closed",
  });
  expect(parked?.retiredAtMs).not.toBeNull();

  // Immutability: cannot overwrite retirement_receipt_digest or regress body_state from 'closed'!
  await expect(
    sql.run(
      "UPDATE tf_v1_worker_invocations SET retirement_receipt_digest = ? WHERE invocation_id = 'inv-c9-deadlock'",
      [sha256Digest("forged-receipt")],
    ),
  ).rejects.toThrow(/tf_v1_worker_invocation_transition_invalid/);
  await expect(
    sql.run(
      "UPDATE tf_v1_worker_invocations SET body_state = 'streaming' WHERE invocation_id = 'inv-c9-deadlock'",
    ),
  ).rejects.toThrow(/tf_v1_worker_invocation_transition_invalid/);

  // Wait for lease to elapse while parked waiting for SQLite drain -> markDrained STILL completes and retires atomically!
  await Bun.sleep(320);
  expect(
    await markV1WorkerInvocationSqliteDrained(sql, {
      invocationId: "inv-c9-deadlock",
      custodyToken: "cust-c9-deadlock",
    }),
  ).toBe(true);
  expect(await readV1WorkerInvocation(sql, "inv-c9-deadlock")).toMatchObject({
    phase: "retired",
    sqliteDrainState: "drained",
    retirementReceiptDigest: tailReceipt,
    bodyState: "closed",
  });

  // C1: Expired lease blocks active authorize/renew/armDrain/retire & body_state cannot regress streaming -> open
  const expLease = Date.now() + 200;
  expect(
    await admitV1WorkerInvocation(sql, {
      invocationId: "inv-c1-mono",
      custodyToken: "cust-c1-mono",
      principal: owner.principal,
      targetKey,
      workerUid: "wrk-c9",
      deploymentUid: "dep-c9",
      deploymentGeneration: 1,
      versionUid: "ver-c9",
      versionGeneration: 1,
      versionOperationId: "op-ver-c9",
      nativeIdentity: "v1w-c9",
      closureDigest: digest,
      confirmedReceipt: "rcpt-c9",
      ingressKind: "endpoint",
      leaseUntilMs: expLease,
    }),
  ).toBe("admitted");
  // Cannot renew with shorter lease
  expect(
    await renewV1WorkerInvocationLease(sql, {
      invocationId: "inv-c1-mono",
      custodyToken: "cust-c1-mono",
      leaseUntilMs: expLease - 1,
    }),
  ).toBe(false);
  // Advance body_state to 'streaming' then reject 'streaming' -> 'open'
  await sql.run(
    "UPDATE tf_v1_worker_invocations SET body_state = 'streaming' WHERE invocation_id = 'inv-c1-mono'",
  );
  await expect(
    sql.run(
      "UPDATE tf_v1_worker_invocations SET body_state = 'open' WHERE invocation_id = 'inv-c1-mono'",
    ),
  ).rejects.toThrow(/tf_v1_worker_invocation_transition_invalid/);

  await Bun.sleep(260);
  // Lease is now expired: active authorize/renew/retire MUST return false!
  expect(
    await authorizeV1WorkerInvocationSend(sql, {
      invocationId: "inv-c1-mono",
      custodyToken: "cust-c1-mono",
    }),
  ).toBe(false);
  expect(
    await renewV1WorkerInvocationLease(sql, {
      invocationId: "inv-c1-mono",
      custodyToken: "cust-c1-mono",
      leaseUntilMs: Date.now() + 60_000,
    }),
  ).toBe(false);
  expect(
    await retireV1WorkerInvocation(sql, {
      invocationId: "inv-c1-mono",
      custodyToken: "cust-c1-mono",
      retirementReceiptDigest: sha256Digest("late-retire"),
    }),
  ).toBe(false);
  // Reject setting retirement_receipt_digest or mutating lease_until_ms on lease_expired_fenced
  await expect(
    sql.run(
      "UPDATE tf_v1_worker_invocations SET phase = 'lease_expired_fenced', retired_at_ms = ?, retirement_receipt_digest = ? WHERE invocation_id = 'inv-c1-mono'",
      [Date.now(), sha256Digest("forged-fence-receipt")],
    ),
  ).rejects.toThrow();
  await expect(
    sql.run(
      "UPDATE tf_v1_worker_invocations SET phase = 'lease_expired_fenced', retired_at_ms = ?, lease_until_ms = ? WHERE invocation_id = 'inv-c1-mono'",
      [Date.now(), Date.now() + 1000],
    ),
  ).rejects.toThrow(/tf_v1_worker_invocation_transition_invalid/);
});

test("H3 & H6: ActorNamespace UPDATE succeeds without duplicate reference rows; custody claims 'registering' before runtime.register and fails closed without custody table", async () => {
  using db = migratedDatabase(100);
  const sql = await initDb(db);

  const workerCode = new TextEncoder().encode(
    "export class RoomV1 {} export class RoomV2 {} export default { fetch() { return new Response('ok'); } };",
  );
  const manifest = new TextEncoder().encode(
    JSON.stringify({
      entrypoint: "actor.mjs",
      files: [
        {
          path: "actor.mjs",
          url: "https://artifacts.example.com/actor-h3.mjs",
          mediaType: "application/javascript+module",
          sha256: sha256Hex(workerCode),
        },
      ],
    }),
  );
  const blobs = new Map<string, Uint8Array>([
    ["https://artifacts.example.com/actor-h3-manifest.json", manifest],
    ["https://artifacts.example.com/actor-h3.mjs", workerCode],
  ]);

  const observedStatesDuringRegister: string[] = [];
  const registeredActors = new Map<string, string>();
  let registerCalls = 0;

  const fixture = createHostFixture(sql, {
    artifactSource: {
      async read(req) {
        const found = blobs.get(req.url);
        if (!found) throw new Error("missing");
        return found;
      },
    },
    moduleWorker: true,
    actorNamespace: {
      async register(input) {
        registerCalls += 1;
        const rows = await sql.query(
          "SELECT state FROM tf_v1_actor_namespace_custody WHERE namespace_uid = ?",
          [input.namespaceUid],
        );
        observedStatesDuringRegister.push(String(rows[0]?.state ?? "missing"));
        registeredActors.set(input.namespaceUid, input.className);
        return "registered";
      },
      async unregister(input) {
        registeredActors.delete(input.namespaceUid);
        return "unregistered";
      },
      async observeCounts(input) {
        return {
          ready: registeredActors.has(input.namespaceUid),
          activeActorCount: 0,
          pendingAlarmCount: 0,
          openSocketCount: 0,
        };
      },
    },
    durableWorkflow: {
      async register() {
        return "registered";
      },
      async unregister() {
        return "unregistered";
      },
      async observeInstanceCounts() {
        return {
          ready: true,
          instanceCounts: {
            queued: 0,
            running: 0,
            sleeping: 0,
            waiting: 0,
            complete: 0,
            errored: 0,
            terminated: 0,
          },
        };
      },
    },
  });

  const workerOp = await fixture.create("ModuleWorker", {}, "actor-h3-wrk");
  const actorOp = await fixture.create(
    "ActorNamespace",
    { worker: { resourceUid: workerOp.resourceUid }, className: "RoomV1" },
    "rooms-h3",
  );
  // H6: Custody row MUST be in 'registering' BEFORE runtime.register executes, then 'registered' after!
  expect(observedStatesDuringRegister).toEqual(["registering"]);
  expect(
    await sql.query(
      "SELECT state, class_name FROM tf_v1_actor_namespace_custody WHERE namespace_uid = ?",
      [actorOp.resourceUid],
    ),
  ).toEqual([{ state: "registered", class_name: "RoomV1" }]);

  // H3: ActorNamespace UPDATE (when BOTH 'confirmed' and 'pending' reference rows coexist in tf_v1_resource_references!)
  // previously duplicated the join row and stalled in unknown; verify both graph reader & backend succeed cleanly!
  seedResourceAndOp(db, {
    uid: actorOp.resourceUid,
    opId: "op-actor-h3-upd",
    formUrl: forms.ActorNamespace,
    action: "update",
    generation: 2,
    leaseToken: "lease-actor-h3-upd",
    specJson: JSON.stringify({
      worker: { resourceUid: workerOp.resourceUid },
      className: "RoomV1",
    }),
  });
  db.prepare(
    "UPDATE tf_v1_resources SET confirmed_generation = 1, confirmed_spec_json = ? WHERE uid = ?",
  ).run(
    JSON.stringify({ worker: { resourceUid: workerOp.resourceUid }, className: "RoomV1" }),
    actorOp.resourceUid,
  );
  db.prepare(
    "INSERT OR IGNORE INTO tf_v1_resource_references (source_uid, principal, ref_set, target_uid) VALUES (?, ?, 'pending', ?)",
  ).run(actorOp.resourceUid, owner.principal, workerOp.resourceUid);
  expect(
    await sql.query(
      "SELECT ref_set FROM tf_v1_resource_references WHERE source_uid = ? ORDER BY ref_set ASC",
      [actorOp.resourceUid],
    ),
  ).toEqual([{ ref_set: "confirmed" }, { ref_set: "pending" }]);
  const h3Reader = createV1ActorNamespaceSqlGraphReader({ sql, targetKey });
  const h3Accepted = await h3Reader.readAcceptedOperationGraph(
    {
      principal: owner.principal,
      namespaceUid: actorOp.resourceUid,
    },
    {
      operationId: "op-actor-h3-upd",
      leaseToken: "lease-actor-h3-upd",
    },
  );
  expect(h3Accepted).not.toBeNull();
  const h3ActorBackend = createV1ActorNamespaceBackend({
    sql,
    targetKey,
    runtime: {
      async register(input) {
        registeredActors.set(input.namespaceUid, input.className);
        return "registered";
      },
      async unregister() {
        return "unregistered";
      },
      async observeCounts() {
        return { ready: true, activeActorCount: 0, pendingAlarmCount: 0, openSocketCount: 0 };
      },
    },
  });
  // Align resource backend_id with h3ActorBackend.id so claim check matches
  db.prepare("UPDATE tf_v1_resources SET backend_id = ? WHERE uid = ?").run(
    JSON.stringify(["v2", h3ActorBackend.id, targetKey]),
    actorOp.resourceUid,
  );
  const h3UpdateResult = await h3ActorBackend.execute({
    operationId: "op-actor-h3-upd",
    leaseToken: "lease-actor-h3-upd",
    backendKey: "op-actor-h3-upd",
    backendId: h3ActorBackend.id,
    targetKey,
    resourceUid: actorOp.resourceUid,
    principal: owner.principal,
    action: "update",
    generation: 2,
    form: forms.ActorNamespace,
    space: edgeBackendSpace(owner.principal),
    name: "rooms-h3",
    spec: { worker: { resourceUid: workerOp.resourceUid }, className: "RoomV1" },
    previousObserved: {
      ready: true,
      activeActorCount: 0,
      pendingAlarmCount: 0,
      openSocketCount: 0,
    },
    previousOutput: {},
  });
  expect(h3UpdateResult.kind).toBe("complete");
  // Settle the manual update op so subsequent tests run cleanly
  db.prepare(
    "UPDATE tf_v1_operations SET status = 'succeeded', effect = 'complete', lease_token = NULL, lease_until_ms = NULL, dispatch_possible = 0 WHERE id = 'op-actor-h3-upd'",
  ).run();
  db.prepare("UPDATE tf_v1_resources SET phase = 'idle', busy_operation = NULL WHERE uid = ?").run(
    actorOp.resourceUid,
  );

  // H6 + Round-3 H5: Duplicate (principal, worker_uid, class_name) fails synchronously at acceptance BEFORE calling runtime.register!
  const callsBeforeDup = registerCalls;
  await expect(
    fixture.host.core.createResource(
      owner,
      {
        form: forms.ActorNamespace,
        name: "rooms-dup",
        spec: { worker: { resourceUid: workerOp.resourceUid }, className: "RoomV1" },
      },
      key(),
    ),
  ).rejects.toMatchObject({ status: 409, problemName: "dependency-conflict" });
  expect(registerCalls).toBe(callsBeforeDup);

  // H6: Missing custody tables fail CLOSED (never call runtime.register!)
  using dbNoCustody = migratedDatabase(100);
  const sqlNoCustody = createSqliteSql(dbNoCustody);
  await applyTakoformV1Schema(sqlNoCustody);
  await applyTakoformV1WorkersSchema(sqlNoCustody);
  // Deliberately do NOT apply stateful custody schema!
  seedResourceAndOp(dbNoCustody, {
    uid: "wrk-nocust",
    opId: "op-wrk-nocust",
    formUrl: forms.ModuleWorker,
    status: "succeeded",
    phase: "idle",
  });
  seedResourceAndOp(dbNoCustody, {
    uid: "ns-nocust",
    opId: "op-ns-nocust",
    formUrl: forms.ActorNamespace,
    leaseToken: "lease-nocust",
    specJson: JSON.stringify({
      worker: { resourceUid: "wrk-nocust" },
      className: "Room",
      storage: "sqlite",
    }),
  });
  dbNoCustody
    .prepare(
      "INSERT INTO tf_v1_resource_references (source_uid, principal, ref_set, target_uid) VALUES ('ns-nocust', ?, 'pending', 'wrk-nocust')",
    )
    .run(owner.principal);
  let calledNoCustodyActor = false;
  const actorBackend = createV1ActorNamespaceBackend({
    sql: sqlNoCustody,
    targetKey,
    runtime: {
      async register() {
        calledNoCustodyActor = true;
        return "registered";
      },
      async unregister() {
        return "unregistered";
      },
      async observeCounts() {
        return { ready: false, activeActorCount: 0, pendingAlarmCount: 0, openSocketCount: 0 };
      },
    },
  });
  const noCustActorRes = await actorBackend.execute({
    operationId: "op-ns-nocust",
    leaseToken: "lease-nocust",
    backendKey: "op-ns-nocust",
    backendId: actorBackend.id,
    targetKey,
    resourceUid: "ns-nocust",
    principal: owner.principal,
    action: "create",
    generation: 1,
    form: forms.ActorNamespace,
    space: "default",
    name: "ns-nocust",
    spec: { worker: { resourceUid: "wrk-nocust" }, className: "Room", storage: "sqlite" },
    previousObserved: {},
    previousOutput: {},
  });
  expect(noCustActorRes.kind).toBe("unknown");
  expect(calledNoCustodyActor).toBe(false);

  seedResourceAndOp(dbNoCustody, {
    uid: "wf-nocust",
    opId: "op-wf-nocust",
    formUrl: forms.DurableWorkflow,
    leaseToken: "lease-wf-nocust",
    specJson: JSON.stringify({
      worker: { resourceUid: "wrk-nocust" },
      className: "OrderWf",
    }),
  });
  let calledNoCustodyWf = false;
  const wfBackend = createV1DurableWorkflowBackend({
    sql: sqlNoCustody,
    targetKey,
    runtime: {
      async register() {
        calledNoCustodyWf = true;
        return "registered";
      },
      async unregister() {
        return "unregistered";
      },
      async observeInstanceCounts() {
        return {
          ready: false,
          instanceCounts: {
            queued: 0,
            running: 0,
            sleeping: 0,
            waiting: 0,
            complete: 0,
            errored: 0,
            terminated: 0,
          },
        };
      },
    },
  });
  const noCustWfRes = await wfBackend.execute({
    operationId: "op-wf-nocust",
    leaseToken: "lease-wf-nocust",
    backendKey: "op-wf-nocust",
    backendId: wfBackend.id,
    targetKey,
    resourceUid: "wf-nocust",
    principal: owner.principal,
    action: "create",
    generation: 1,
    form: forms.DurableWorkflow,
    space: "default",
    name: "wf-nocust",
    spec: { worker: { resourceUid: "wrk-nocust" }, className: "OrderWf" },
    previousObserved: {},
    previousOutput: {},
  });
  expect(noCustWfRes.kind).toBe("unknown");
  expect(calledNoCustodyWf).toBe(false);
});

test("H4: QueueConsumer failed CREATE can be cleanly DELETEd unless active batches/leases exist", async () => {
  using db = migratedDatabase(100);
  const sql = await initDb(db);

  seedResourceAndOp(db, {
    uid: "q-h4",
    opId: "op-q-h4",
    formUrl: forms.AtLeastOnceQueue,
    status: "succeeded",
    phase: "idle",
  });
  const qid = v1QueueId("q-h4");
  // Seed a failed CREATE consumer (no queue_consumer_custody row!) and a live DELETE operation for it
  const qcSpec = {
    queue: { resourceUid: "q-h4" },
    worker: { resourceUid: "wrk-h4" },
    maxBatchSize: 10,
    maxBatchTimeoutSeconds: 5,
    maxConcurrency: 1,
    maxRetries: 3,
    retryDelaySeconds: 10,
  };
  seedResourceAndOp(db, {
    uid: "qc-failed-h4",
    opId: "op-qc-del-h4",
    formUrl: forms.QueueConsumer,
    action: "delete",
    leaseToken: "lease-qc-del-h4",
    specJson: JSON.stringify(qcSpec),
  });
  db.prepare(
    "UPDATE tf_v1_resources SET backend_id = ?, name = 'qc-failed-h4' WHERE uid = 'qc-failed-h4'",
  ).run(JSON.stringify(["v2", V1_QUEUE_CONSUMER_BACKEND_ID, targetKey]));

  const { backend } = createQueueConsumerForm({
    sql,
    targetKey,
    ledgerMode: "v1",
    backendId: V1_QUEUE_CONSUMER_BACKEND_ID,
  });
  const delExec: V2Execution = {
    operationId: "op-qc-del-h4",
    leaseToken: "lease-qc-del-h4",
    backendKey: "op-qc-del-h4",
    backendId: V1_QUEUE_CONSUMER_BACKEND_ID,
    targetKey,
    resourceUid: "qc-failed-h4",
    principal: owner.principal,
    action: "delete",
    generation: 1,
    form: forms.QueueConsumer,
    space: edgeBackendSpace(owner.principal),
    name: "qc-failed-h4",
    spec: {
      queue: { resourceUid: "q-h4" },
      worker: { resourceUid: "wrk-h4" },
      maxBatchSize: 10,
      maxBatchTimeoutSeconds: 5,
      maxConcurrency: 1,
      maxRetries: 3,
      retryDelaySeconds: 10,
    },
    previousObserved: {},
    previousOutput: {},
  };

  // Active leased message blocks DELETE even without custody row
  const nowMs = Date.now();
  await sql.run(
    `INSERT INTO selfhost_queue_messages
       (queue_id, message_id, body, enqueued_at_ms, visible_at_ms, expires_at_ms, deliveries, lease_token, lease_expires_at_ms, lease_consumer_id, lease_generation)
     VALUES (?, 'msg-h4-1', X'6869', ?, ?, ?, 1, 'lease-msg-h4', ?, 'qc-failed-h4', 1)`,
    [qid, nowMs, nowMs, nowMs + 60_000, nowMs + 60_000],
  );
  expect(await backend.execute(delExec)).toMatchObject({ kind: "unknown" });

  // Once message lease clears, failed CREATE consumer cleanly DELETEs!
  await sql.run("DELETE FROM selfhost_queue_messages WHERE message_id = 'msg-h4-1'");
  expect(await backend.execute(delExec)).toEqual({
    kind: "complete",
    observed: { consumerAttached: false },
    output: {},
  });
});

test("H7, H8, M6, L1, L2, L3, L4: immutable deletions, fenced inputs, live-lease replay, custom domain conflict/scoping, NUL checks, cron takeover, partial index", async () => {
  using db = migratedDatabase(100);
  const sql = await initDb(db);
  const digest = sha256Digest("h7-bundle");

  // L4: Partial expression index exists in sqlite_schema
  const idx = await sql.query(
    "SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'tf_v1_resources_active_worker_deployment'",
  );
  expect(idx).toHaveLength(1);

  // L1: Terminal GC trigger does NOT include 'cancelled'
  const gcTrigger = await sql.query(
    "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'tf_v1_worker_version_configured_inputs_terminal_gc'",
  );
  expect(String(gcTrigger[0]?.sql ?? "")).not.toContain("cancelled");

  // L2: fenceExpiredV1WorkerInvocations validates fencedAtMs
  await expect(
    fenceExpiredV1WorkerInvocations(sql, { workerUid: "wrk-x", fencedAtMs: -1 }),
  ).rejects.toThrow(RangeError);
  await expect(
    fenceExpiredV1WorkerInvocations(sql, { workerUid: "wrk-x", fencedAtMs: Number.NaN }),
  ).rejects.toThrow(RangeError);

  // H7: Deletion trigger + configured-input fence + live-lease idempotent replay guard
  seedResourceAndOp(db, {
    uid: "ver-h7",
    opId: "op-ver-h7",
    formUrl: forms.WorkerVersion,
    leaseToken: "lease-h7",
  });
  expect(
    await recordV1WorkerNativeEffectIntent(sql, {
      operationId: "op-ver-h7",
      leaseToken: "lease-h7",
      principal: owner.principal,
      resourceUid: "ver-h7",
      generation: 1,
      nativeIdentity: "v1w-h7",
      closureDigest: digest,
    }),
  ).toBe("recorded");
  // Replay with WRONG lease returns "conflict" even though row already exists!
  expect(
    await recordV1WorkerNativeEffectIntent(sql, {
      operationId: "op-ver-h7",
      leaseToken: "lease-wrong",
      principal: owner.principal,
      resourceUid: "ver-h7",
      generation: 1,
      nativeIdentity: "v1w-h7",
      closureDigest: digest,
    }),
  ).toBe("conflict");

  expect(
    await confirmV1WorkerNativeEffect(sql, {
      operationId: "op-ver-h7",
      leaseToken: "lease-h7",
      confirmedReceipt: "rcpt-h7",
    }),
  ).toBe(true);
  // Idempotent confirm replay with WRONG lease returns false!
  expect(
    await confirmV1WorkerNativeEffect(sql, {
      operationId: "op-ver-h7",
      leaseToken: "lease-wrong",
      confirmedReceipt: "rcpt-h7",
    }),
  ).toBe(false);

  // Seal configured inputs -> DELETE fenced while op is pending!
  expect(
    await sealV1WorkerVersionConfiguredInputs(sql, {
      operationId: "op-ver-h7",
      leaseToken: "lease-h7",
      resourceUid: "ver-h7",
      principal: owner.principal,
      sealedJson: '{"k":"v"}',
    }),
  ).toBe(true);
  await expect(
    sql.run("DELETE FROM tf_v1_worker_version_configured_inputs WHERE operation_id = 'op-ver-h7'"),
  ).rejects.toThrow(/tf_v1_worker_version_configured_inputs_active_immutable/);
  expect(await clearV1WorkerVersionConfiguredInputs(sql, "op-ver-h7")).toBe(false);

  // Stage native deletion on a delete op (on a separate resource so op-ver-h7 stays pending) -> BEFORE DELETE trigger makes deletions immutable!
  seedResourceAndOp(db, {
    uid: "ver-h7-del",
    opId: "op-ver-h7-del",
    formUrl: forms.WorkerVersion,
    action: "delete",
    generation: 2,
    leaseToken: "lease-h7-del",
  });
  expect(
    await stageV1WorkerNativeDeletion(sql, {
      operationId: "op-ver-h7-del",
      leaseToken: "lease-h7-del",
      principal: owner.principal,
      resourceUid: "ver-h7-del",
      nativeIdentity: "v1w-h7",
    }),
  ).toBe("staged");
  expect(
    await stageV1WorkerNativeDeletion(sql, {
      operationId: "op-ver-h7-del",
      leaseToken: "lease-wrong",
      principal: owner.principal,
      resourceUid: "ver-h7-del",
      nativeIdentity: "v1w-h7",
    }),
  ).toBe("conflict");
  await expect(
    sql.run("DELETE FROM tf_v1_worker_native_deletions WHERE operation_id = 'op-ver-h7-del'"),
  ).rejects.toThrow(/tf_v1_worker_native_deletion_immutable/);
  expect(
    await markV1WorkerNativeDeletionDeleted(sql, {
      operationId: "op-ver-h7-del",
      leaseToken: "lease-h7-del",
      nativeIdentity: "v1w-h7",
    }),
  ).toBe(true);
  expect(
    await markV1WorkerNativeDeletionDeleted(sql, {
      operationId: "op-ver-h7-del",
      leaseToken: "lease-wrong",
      nativeIdentity: "v1w-h7",
    }),
  ).toBe(false);

  // H8: Custom domain conflict throws on principal/hostname conflict, and principal-scoped reads enforce ownership!
  seedResourceAndOp(db, {
    uid: "cd-h8-1",
    opId: "op-cd-h8-1",
    formUrl: forms.WorkerCustomDomain,
    status: "succeeded",
    phase: "idle",
  });
  await upsertV1CustomDomain(sql, {
    resourceUid: "cd-h8-1",
    principal: "org:alice",
    hostname: "app.h8.example.com",
    status: "active",
    sslStatus: "active",
  });
  await expect(
    upsertV1CustomDomain(sql, {
      resourceUid: "cd-h8-1",
      principal: "org:bob",
      hostname: "app.h8.example.com",
      status: "active",
      sslStatus: "active",
    }),
  ).rejects.toThrow(/conflict/i);
  expect(
    await readV1CustomDomainForPrincipal(sql, { resourceUid: "cd-h8-1", principal: "org:alice" }),
  ).not.toBeNull();
  expect(
    await readV1CustomDomainForPrincipal(sql, { resourceUid: "cd-h8-1", principal: "org:bob" }),
  ).toBeNull();
  expect(await readV1CustomDomain(sql, "cd-h8-1", "org:bob")).toBeNull();

  // M6: NUL-byte injection rejected by SQL CHECK constraints
  await expect(
    upsertV1CustomDomain(sql, {
      resourceUid: "cd-nul",
      principal: "org:alice",
      hostname: "evil\u0000.example.com",
      status: "pending",
      sslStatus: "pending_validation",
    }),
  ).rejects.toThrow();
  await expect(
    sql.run(
      `INSERT INTO tf_v1_worker_native_effects
         (operation_id, resource_uid, principal, generation, native_identity, closure_digest, state, lease_token, updated_at_ms)
       VALUES ('op-nul', 'ver-h7', 'org:alice', 1, 'id\u0000x', ?, 'intent', 'lease', 1)`,
      [digest],
    ),
  ).rejects.toThrow();

  // L3: Cron match lease_until_ms + expired-lease takeover + terminal monotonicity
  seedResourceAndOp(db, {
    uid: "cron-l3",
    opId: "op-cron-l3",
    formUrl: forms.WorkerCronTrigger,
    status: "succeeded",
    phase: "idle",
  });
  const scheduledMinuteMs = Date.UTC(2026, 9, 1, 0, 5, 0);
  const shortCronLease = Date.now() + 200;
  expect(
    await claimV1WorkerCronMatch(sql, {
      triggerUid: "cron-l3",
      scheduledMinuteMs,
      leaseToken: "claim-1",
      leaseUntilMs: shortCronLease,
    }),
  ).toBe("claimed");
  expect(
    await readV1WorkerCronMatch(sql, { triggerUid: "cron-l3", scheduledMinuteMs }),
  ).toMatchObject({ attempt: 1, status: "claimed", leaseToken: "claim-1" });
  // Live claim blocks takeover!
  expect(
    await claimV1WorkerCronMatch(sql, {
      triggerUid: "cron-l3",
      scheduledMinuteMs,
      leaseToken: "claim-2",
      leaseUntilMs: Date.now() + 60_000,
    }),
  ).toBe("already_claimed");
  // After lease expires, new worker takes over and increments attempt -> 2!
  await Bun.sleep(260);
  expect(
    await claimV1WorkerCronMatch(sql, {
      triggerUid: "cron-l3",
      scheduledMinuteMs,
      leaseToken: "claim-2",
      leaseUntilMs: Date.now() + 60_000,
    }),
  ).toBe("claimed");
  expect(
    await readV1WorkerCronMatch(sql, { triggerUid: "cron-l3", scheduledMinuteMs }),
  ).toMatchObject({ attempt: 2, status: "claimed", leaseToken: "claim-2" });
  expect(
    await completeV1WorkerCronMatch(sql, {
      triggerUid: "cron-l3",
      scheduledMinuteMs,
      leaseToken: "claim-2",
      status: "succeeded",
    }),
  ).toBe(true);
  // Terminal 'succeeded' cannot transition back!
  await expect(
    sql.run(
      "UPDATE tf_v1_worker_cron_matches SET status = 'claimed' WHERE trigger_uid = 'cron-l3' AND scheduled_minute_ms = ?",
      [scheduledMinuteMs],
    ),
  ).rejects.toThrow(/tf_v1_worker_cron_match_transition_invalid/);
});

test("M5, M7, M8, L5: partial snapshot forwarding, DB-clock buildApp default, confirmed.spec observers + 503 parse errors + unconfirmed migration app, and ready=false activeDeploymentUid", async () => {
  using db = migratedDatabase(100);
  const sql = await initDb(db);
  const clock = () => new Date();
  const objects = createMemoryObjectStore();

  // M5: adaptV2BackendToV1 forwards and validates observed & output on result.kind === 'partial'
  const partialBackend = adaptV2BackendToV1(
    {
      id: "test-partial-backend",
      targetKey,
      async execute() {
        return {
          kind: "partial",
          code: "partial_failure",
          message: "partial mutation recorded",
          observed: { queueExists: true, messageCount: 0 },
          output: {},
        };
      },
      async reconcile() {
        return { kind: "unknown" };
      },
    },
    {
      observe: async () => ({ observed: {}, output: {} }),
    },
  );
  const queueResource: Resource = {
    uid: "res-m5",
    form: forms.AtLeastOnceQueue,
    name: "q-m5",
    clientReference: null,
    generation: 1,
    confirmed: null,
    observedAt: null,
    phase: "pending",
    spec: { deliveryDelaySeconds: 0, messageRetentionSeconds: 3600 },
    observed: {},
    output: {},
    lastOperation: "op-m5",
    lastError: null,
    createdAt: clock().toISOString(),
  };
  const partialResult = await partialBackend.create({
    principal: owner,
    resource: queueResource,
    operation: {
      id: "op-m5",
      resourceUid: "res-m5",
      action: "create",
      generation: 1,
      status: "pending",
      reconciling: false,
      effect: "none",
      createdAt: clock().toISOString(),
      updatedAt: clock().toISOString(),
    },
    privateInputs: {},
    sql,
    objects,
    clock,
  });
  expect(partialResult).toMatchObject({
    status: "failed",
    effect: "partial",
    observed: { queueExists: true, messageCount: 0 },
    output: {},
  });

  // L5: observeV1ModuleWorker preserves activeDeploymentUid when active: true, ready: false
  seedResourceAndOp(db, {
    uid: "wrk-l5",
    opId: "op-wrk-l5",
    formUrl: forms.ModuleWorker,
    status: "succeeded",
    phase: "idle",
  });
  db.prepare(
    "UPDATE tf_v1_resources SET confirmed_generation = 1, confirmed_spec_json = '{}' WHERE uid = 'wrk-l5'",
  ).run();
  const depSpecJson = JSON.stringify({ worker: { resourceUid: "wrk-l5" }, versions: [] });
  db.prepare(
    `INSERT INTO tf_v1_resources
       (uid, principal, form_url, name, generation, confirmed_generation, confirmed_spec_json,
        phase, spec_json, observed_json, output_json,
        last_operation, busy_operation, created_at, backend_id, target_key)
     VALUES ('dep-l5', ?, ?, 'dep-l5', 1, 1, ?, 'idle', ?, ?, '{}', 'op-dep-l5', NULL, ?, ?, 'dep-l5')`,
  ).run(
    owner.principal,
    forms.WorkerDeployment,
    depSpecJson,
    depSpecJson,
    JSON.stringify({ active: true, ready: false, selectedVersions: [] }),
    new Date().toISOString(),
    JSON.stringify(["v2", "dep-backend", targetKey]),
  );
  expect(
    await observeV1ModuleWorker(sql, {
      principal: owner.principal,
      space: edgeBackendSpace(owner.principal),
      resourceUid: "wrk-l5",
      targetKey,
    }),
  ).toEqual({
    activeDeploymentUid: "dep-l5",
    ready: false,
  });

  // M8: QueueConsumer observer parse errors throw 503 temporarilyUnavailable,
  // and WorkerCronTrigger/ActorNamespace/DurableWorkflow/QueueConsumer observers prefer confirmed.spec!
  const nativeBackends = createTakoformV1NativeBackends({
    sql,
    targetKey,
    queueConsumer: true,
    workerCronTrigger: { verifyScheduleReady: async () => true },
    sqliteMigrationApplication: {
      migrationPort: {
        async withAuthorizedMigrationSession() {
          throw new Error("unused in observer test");
        },
      },
      readAppliedLedger: async () => [],
    },
  });
  // QueueConsumer observer throws 503 on malformed spec instead of leaking raw parse error
  const qcObserver = nativeBackends.v2Observers[forms.QueueConsumer];
  expect(qcObserver).toBeDefined();
  await expect(
    qcObserver?.({
      principal: owner,
      resource: {
        uid: "qc-bad",
        form: forms.QueueConsumer,
        name: "qc-bad",
        clientReference: null,
        generation: 1,
        confirmed: null,
        observedAt: null,
        phase: "idle",
        spec: { invalid: true },
        observed: {},
        output: {},
        lastOperation: "op-qc-bad",
        lastError: null,
        createdAt: clock().toISOString(),
      },
      sql,
      objects,
      clock,
    }),
  ).rejects.toMatchObject({ status: 503 });

  // WorkerCronTrigger observer uses confirmed.spec rather than unconfirmed pending spec
  const cronObserver = nativeBackends.v2Observers[forms.WorkerCronTrigger];
  expect(cronObserver).toBeDefined();
  const cronSnap = await cronObserver?.({
    principal: owner,
    resource: {
      uid: "cron-m8",
      form: forms.WorkerCronTrigger,
      name: "cron-m8",
      clientReference: null,
      generation: 2,
      confirmed: {
        generation: 1,
        spec: { worker: { resourceUid: "wrk-l5" }, cron: "*/5 * * * *" },
      },
      observedAt: null,
      phase: "pending",
      spec: { worker: { resourceUid: "wrk-l5" }, cron: "0 * * * *" },
      observed: {},
      output: {},
      lastOperation: "op-cron-m8",
      lastError: null,
      createdAt: clock().toISOString(),
    },
    sql,
    objects,
    clock,
  });
  expect(cronSnap?.observed.cron).toBe("*/5 * * * *");

  // Unconfirmed SQLiteMigrationApplication with unverified SQLiteMigrationSet returns {} instead of failing
  const migAppObserver = nativeBackends.v2Observers[forms.SQLiteMigrationApplication];
  expect(migAppObserver).toBeDefined();
  const migSnap = await migAppObserver?.({
    principal: owner,
    resource: {
      uid: "mapp-m8",
      form: forms.SQLiteMigrationApplication,
      name: "mapp-m8",
      clientReference: null,
      generation: 1,
      confirmed: null,
      observedAt: null,
      phase: "pending",
      spec: {
        database: { resourceUid: "db-missing" },
        migrationSet: { resourceUid: "mset-unverified" },
      },
      observed: {},
      output: {},
      lastOperation: "op-mapp-m8",
      lastError: null,
      createdAt: clock().toISOString(),
    },
    sql,
    objects,
    clock,
  });
  expect(migSnap).toEqual({ observed: {}, output: {} });

  // M7: buildApp without ports.clock passes no clock to createTakoformV1Application -> useDbClock stays enabled!
  using dbM7 = migratedDatabase(100);
  const rawSqlM7 = createSqliteSql(dbM7);
  await applyTakoformV1Schema(rawSqlM7);
  const seenSql: string[] = [];
  const spySqlM7: Sql = {
    async query(statement, params) {
      seenSql.push(statement);
      return await rawSqlM7.query(statement, params);
    },
    async run(statement, params) {
      seenSql.push(statement);
      return await rawSqlM7.run(statement, params);
    },
    async batch(statements) {
      for (const s of statements) seenSql.push(s.sql);
      return await rawSqlM7.batch(statements);
    },
  };
  const parsedV1 = parseTakoformV1ApplicationConfig(JSON.stringify({ publicForms: true }), {
    TAKOSERVER_TAKOFORM_V1_CURSOR_KEY: Buffer.alloc(32, 0x11).toString("base64url"),
  });
  if (!parsedV1) throw new Error("v1 config missing");
  const appNoClock = buildApp({
    sql: spySqlM7,
    // clock deliberately omitted!
    objects: createMemoryObjectStore(),
    identity: {
      async verify() {
        throw new Error("unused");
      },
    },
    settlement: {
      async verify() {
        throw new Error("unused");
      },
    },
    publicOrigin: "https://m7.takoserver.test",
    forms: [],
    hostForms: [],
    offerings: [],
    v2: TEST_TAKOFORM_V2_CONFIG,
    v1: parsedV1,
    v1SimulateMissingBackends: true,
  });
  const disc = await appNoClock.fetch(
    new Request("https://m7.takoserver.test/.well-known/takoform"),
  );
  expect(disc.status).toBe(200);
  // Claiming pending operations through the v1 host uses DB_NOW_MS (max(?, CAST(strftime...))) because useDbClock=true!
  await appNoClock.tickTakoformV1();
  expect(
    seenSql.some((statement) => statement.includes("max(?, (CAST(strftime('%s', 'now')")),
  ).toBe(true);

  // Contrast: when ports.clock IS explicitly provided, buildApp forwards it and v1 uses JS clock instead of DB_NOW_MS!
  seenSql.length = 0;
  const appWithClock = buildApp({
    sql: spySqlM7,
    clock: () => new Date(),
    objects: createMemoryObjectStore(),
    identity: {
      async verify() {
        throw new Error("unused");
      },
    },
    settlement: {
      async verify() {
        throw new Error("unused");
      },
    },
    publicOrigin: "https://m7.takoserver.test",
    forms: [],
    hostForms: [],
    offerings: [],
    v2: TEST_TAKOFORM_V2_CONFIG,
    v1: parsedV1,
    v1SimulateMissingBackends: true,
  });
  await appWithClock.tickTakoformV1();
  expect(
    seenSql.some((statement) => statement.includes("max(?, (CAST(strftime('%s', 'now')")),
  ).toBe(false);
});
