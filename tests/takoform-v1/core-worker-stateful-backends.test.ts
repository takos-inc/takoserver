import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  admitV1WorkerInvocation,
  applyTakoformV1ArtifactCustodySchema,
  applyTakoformV1Schema,
  applyTakoformV1StatefulSchema,
  applyTakoformV1WorkersSchema,
  armV1WorkerInvocationSqliteDrain,
  authorizeV1WorkerInvocationSend,
  claimV1WorkerCronMatch,
  completeV1WorkerCronMatch,
  confirmV1WorkerNativeEffect,
  countActiveV1WorkerInvocations,
  createTakoformV1Host,
  createTakoformV1NativeBackends,
  createV1ActorNamespaceSqlGraphReader,
  createV2WorkflowResourceAuthority,
  type EdgeFormKind,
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
  observeV1QueueConsumer,
  type Resource,
  readActiveV1CustomDomainByHostname,
  readActiveV1WorkerDeployment,
  readV1ArtifactFileBytes,
  readV1ArtifactManifestAndDigests,
  readV1CustomDomain,
  readV1WorkerCronMatch,
  readV1WorkerInvocation,
  readV1WorkerNativeEffect,
  readV1WorkerVersionConfiguredInputs,
  recordV1WorkerNativeEffectIntent,
  resolveV1WorkerVersionGraph,
  retireV1WorkerInvocation,
  sealV1WorkerVersionConfiguredInputs,
  stageV1WorkerNativeDeletion,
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
import { executeSqliteMigrationStatements } from "../../src/migrate-sqlite.ts";
import { createMemoryObjectStore } from "../../src/objects-mem.ts";
import type { JsonObject, Sql } from "../../src/ports.ts";
import { createSqliteSql } from "../../src/sql-sqlite.ts";
import { WORKER_BUNDLE_BACKEND_ID } from "../../src/takoform-v2/forms/worker-bundle-backend.ts";
import { MODULE_WORKER_LIFECYCLE_BACKEND_ID } from "../../src/takoform-v2/module-worker-lifecycle-backend.ts";
import {
  createSQLiteMigrationApplicationNativePort,
  readSQLiteMigrationLedger,
} from "../../src/takoform-v2/sqlite-migration-application-native.ts";
import type { V2Backend, V2Execution } from "../../src/takoform-v2/types.ts";
import { migratedDatabase } from "../helpers/migrated-database.ts";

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
  const liveLease = Date.now() + 60_000;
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
      leaseUntilMs: liveLease,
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
  expect(await fenceExpiredV1WorkerInvocations(sql, { workerUid: "wrk-1" })).toBe(0);
  expect(
    await countActiveV1WorkerInvocations(sql, { principal: owner.principal, workerUid: "wrk-1" }),
  ).toBe(1);

  // Simulate DO eviction -> lease expires -> fenceExpiredV1WorkerInvocations unblocks drain!
  db.prepare("UPDATE tf_v1_worker_invocations SET lease_until_ms = ? WHERE invocation_id = ?").run(
    Date.now() - 1000,
    "inv-1",
  );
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
    leaseUntilMs: Date.now() + 60_000,
  });
  await authorizeV1WorkerInvocationSend(sql, {
    invocationId: "inv-drain-1",
    custodyToken: "cust-drain-1",
  });

  const { operation: wrkDelOp } = await fixture.host.core.deleteResource(owner, workerUid, key(1));
  // Active invocation keeps ModuleWorker DELETE pending
  expect(await fixture.host.runNext()).toMatchObject({ id: wrkDelOp.id, status: "pending" });

  // Expire invocation lease -> next pass fences invocation to lease_expired_fenced and succeeds!
  db.prepare("UPDATE tf_v1_worker_invocations SET lease_until_ms = ? WHERE invocation_id = ?").run(
    Date.now() - 1000,
    "inv-drain-1",
  );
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
