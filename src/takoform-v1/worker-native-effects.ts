import { canonicalJson } from "../json.ts";
import type { JsonValue, Row, Sql, SqlParam } from "../ports.ts";
import { isIdentifier } from "./validation.ts";

const DB_NOW_MS =
  "(CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER))";
const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/u;
const MAX_DRAIN_PAGE = 64;

export type V1WorkerNativeEffectState = "intent" | "confirmed";
export type V1WorkerNativeDeletionState = "pending" | "deleted";
export type V1WorkerInvocationIngressKind =
  | "endpoint"
  | "custom_domain"
  | "service"
  | "cron"
  | "queue";
export type V1WorkerInvocationPhase =
  | "admitted"
  | "send_authorized"
  | "retired"
  | "lease_expired_fenced";
export type V1WorkerInvocationBodyState = "open" | "streaming" | "closed" | "aborted";
export type V1WorkerInvocationSqliteDrainState = "pending" | "drained";
export type V1WorkerCronMatchStatus = "claimed" | "dispatched" | "succeeded" | "failed";
export type V1CustomDomainStatus =
  | "pending"
  | "active"
  | "pending_deletion"
  | "moved"
  | "deleted"
  | "failed";
export type V1CustomDomainSslStatus =
  | "initializing"
  | "pending_validation"
  | "pending_issuance"
  | "pending_deployment"
  | "active"
  | "validation_timed_out"
  | "deleted"
  | "failed";

export interface V1WorkerNativeEffect {
  readonly operationId: string;
  readonly resourceUid: string;
  readonly principal: string;
  readonly generation: number;
  readonly nativeIdentity: string;
  readonly closureDigest: `sha256:${string}`;
  readonly confirmedReceipt: string | null;
  readonly state: V1WorkerNativeEffectState;
  readonly leaseToken: string;
  readonly updatedAtMs: number;
}

export interface V1WorkerNativeDeletion {
  readonly operationId: string;
  readonly nativeIdentity: string;
  readonly resourceUid: string;
  readonly principal: string;
  readonly state: V1WorkerNativeDeletionState;
  readonly leaseToken: string;
  readonly updatedAtMs: number;
}

export interface V1WorkerVersionConfiguredInputs {
  readonly operationId: string;
  readonly resourceUid: string;
  readonly principal: string;
  readonly sealedJson: string;
  readonly leaseToken: string;
  readonly updatedAtMs: number;
}

export interface V1WorkerInvocation {
  readonly invocationId: string;
  readonly custodyToken: string;
  readonly principal: string;
  readonly targetKey: string;
  readonly workerUid: string;
  readonly deploymentUid: string;
  readonly deploymentGeneration: number;
  readonly versionUid: string;
  readonly versionGeneration: number;
  readonly versionOperationId: string;
  readonly nativeIdentity: string;
  readonly closureDigest: `sha256:${string}`;
  readonly confirmedReceipt: string;
  readonly ingressKind: V1WorkerInvocationIngressKind;
  readonly phase: V1WorkerInvocationPhase;
  readonly leaseUntilMs: number;
  readonly bodyState: V1WorkerInvocationBodyState;
  readonly sqliteDrainState: V1WorkerInvocationSqliteDrainState | null;
  readonly retiredAtMs: number | null;
  readonly retirementReceiptDigest: `sha256:${string}` | null;
}

export interface V1WorkerCronMatch {
  readonly triggerUid: string;
  readonly scheduledMinuteMs: number;
  readonly leaseToken: string;
  readonly leaseUntilMs: number;
  readonly attempt: number;
  readonly status: V1WorkerCronMatchStatus;
  readonly invocationId: string | null;
  readonly updatedAtMs: number;
}

export interface V1CustomDomainRecord {
  readonly resourceUid: string;
  readonly principal: string;
  readonly hostname: string;
  readonly cloudflareHostnameId: string | null;
  readonly status: V1CustomDomainStatus;
  readonly sslStatus: V1CustomDomainSslStatus;
  readonly verificationRecords: readonly JsonValue[];
  readonly activeOperationId: string | null;
  readonly deletedAtMs: number | null;
  readonly updatedAtMs: number;
}

function validDigest(value: string): value is `sha256:${string}` {
  return SHA256_DIGEST.test(value);
}

function validV1NativeIdentity(value: string): boolean {
  return value.length >= 5 && value.length <= 255 && value.startsWith("v1w-");
}

function nonNegativeInt(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function positiveInt(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1;
}

function projectNativeEffect(row: Row): V1WorkerNativeEffect {
  return {
    operationId: String(row.operation_id),
    resourceUid: String(row.resource_uid),
    principal: String(row.principal),
    generation: Number(row.generation),
    nativeIdentity: String(row.native_identity),
    closureDigest: String(row.closure_digest) as `sha256:${string}`,
    confirmedReceipt: row.confirmed_receipt === null ? null : String(row.confirmed_receipt),
    state: String(row.state) as V1WorkerNativeEffectState,
    leaseToken: String(row.lease_token),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

function projectNativeDeletion(row: Row): V1WorkerNativeDeletion {
  return {
    operationId: String(row.operation_id),
    nativeIdentity: String(row.native_identity),
    resourceUid: String(row.resource_uid),
    principal: String(row.principal),
    state: String(row.state) as V1WorkerNativeDeletionState,
    leaseToken: String(row.lease_token),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

function projectConfiguredInputs(row: Row): V1WorkerVersionConfiguredInputs {
  return {
    operationId: String(row.operation_id),
    resourceUid: String(row.resource_uid),
    principal: String(row.principal),
    sealedJson: String(row.sealed_json),
    leaseToken: String(row.lease_token),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

function projectInvocation(row: Row): V1WorkerInvocation {
  return {
    invocationId: String(row.invocation_id),
    custodyToken: String(row.custody_token),
    principal: String(row.principal),
    targetKey: String(row.target_key),
    workerUid: String(row.worker_uid),
    deploymentUid: String(row.deployment_uid),
    deploymentGeneration: Number(row.deployment_generation),
    versionUid: String(row.version_uid),
    versionGeneration: Number(row.version_generation),
    versionOperationId: String(row.version_operation_id),
    nativeIdentity: String(row.native_identity),
    closureDigest: String(row.closure_digest) as `sha256:${string}`,
    confirmedReceipt: String(row.confirmed_receipt),
    ingressKind: String(row.ingress_kind) as V1WorkerInvocationIngressKind,
    phase: String(row.phase) as V1WorkerInvocationPhase,
    leaseUntilMs: Number(row.lease_until_ms),
    bodyState: String(row.body_state) as V1WorkerInvocationBodyState,
    sqliteDrainState:
      row.sqlite_drain_state === null
        ? null
        : (String(row.sqlite_drain_state) as V1WorkerInvocationSqliteDrainState),
    retiredAtMs: row.retired_at_ms === null ? null : Number(row.retired_at_ms),
    retirementReceiptDigest:
      row.retirement_receipt_digest === null
        ? null
        : (String(row.retirement_receipt_digest) as `sha256:${string}`),
  };
}

function validBoundedText(value: string, min: number, max: number): boolean {
  return value.length >= min && value.length <= max && !value.includes("\0");
}

async function hasLiveV1EffectLease(
  sql: Sql,
  input: {
    readonly operationId: string;
    readonly leaseToken: string;
    readonly actions: readonly ("create" | "update" | "delete")[];
    readonly resourceUid?: string;
    readonly principal?: string;
    readonly generation?: number;
  },
): Promise<boolean> {
  if (!input.operationId || !input.leaseToken || input.actions.length === 0) return false;
  const actionList = input.actions.map((action) => `'${action}'`).join(", ");
  const clauses = [
    "op.id = ?",
    "op.lease_token = ?",
    "op.status = 'pending'",
    "op.dispatch_possible = 1",
    `op.lease_until_ms > ${DB_NOW_MS}`,
    `op.action IN (${actionList})`,
    "r.principal = op.principal",
    "r.busy_operation = op.id",
    "r.last_operation = op.id",
    "r.generation = op.generation",
    "r.deleted_at IS NULL",
  ];
  const params: SqlParam[] = [input.operationId, input.leaseToken];
  if (input.resourceUid !== undefined) {
    clauses.push("op.resource_uid = ?");
    params.push(input.resourceUid);
  }
  if (input.principal !== undefined) {
    clauses.push("op.principal = ?");
    params.push(input.principal);
  }
  if (input.generation !== undefined) {
    clauses.push("op.generation = ?");
    params.push(input.generation);
  }
  const rows = await sql.query(
    `SELECT 1 FROM tf_v1_operations op
     JOIN tf_v1_resources r ON r.uid = op.resource_uid
     WHERE ${clauses.join(" AND ")}
     LIMIT 1`,
    params,
  );
  return rows.length === 1;
}

function projectCronMatch(row: Row): V1WorkerCronMatch {
  return {
    triggerUid: String(row.trigger_uid),
    scheduledMinuteMs: Number(row.scheduled_minute_ms),
    leaseToken: String(row.lease_token),
    leaseUntilMs: Number(row.lease_until_ms),
    attempt: Number(row.attempt),
    status: String(row.status) as V1WorkerCronMatchStatus,
    invocationId: row.invocation_id === null ? null : String(row.invocation_id),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

function projectCustomDomain(row: Row): V1CustomDomainRecord {
  const parsed: unknown = JSON.parse(String(row.verification_records_json));
  return {
    resourceUid: String(row.resource_uid),
    principal: String(row.principal),
    hostname: String(row.hostname),
    cloudflareHostnameId:
      row.cloudflare_hostname_id === null ? null : String(row.cloudflare_hostname_id),
    status: String(row.status) as V1CustomDomainStatus,
    sslStatus: String(row.ssl_status) as V1CustomDomainSslStatus,
    verificationRecords: Array.isArray(parsed) ? (parsed as JsonValue[]) : [],
    activeOperationId: row.active_operation_id === null ? null : String(row.active_operation_id),
    deletedAtMs: row.deleted_at_ms === null ? null : Number(row.deleted_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

export async function readV1WorkerNativeEffect(
  sql: Sql,
  operationId: string,
): Promise<V1WorkerNativeEffect | null> {
  const rows = await sql.query(
    `SELECT operation_id, resource_uid, principal, generation, native_identity,
            closure_digest, confirmed_receipt, state, lease_token, updated_at_ms
     FROM tf_v1_worker_native_effects WHERE operation_id = ? LIMIT 1`,
    [operationId],
  );
  return rows[0] ? projectNativeEffect(rows[0]) : null;
}

export async function listV1WorkerNativeEffectsForResource(
  sql: Sql,
  input: { readonly principal: string; readonly resourceUid: string; readonly limit?: number },
): Promise<readonly V1WorkerNativeEffect[]> {
  const limit = Math.max(1, Math.min(90, Math.trunc(input.limit ?? 64)));
  const rows = await sql.query(
    `SELECT operation_id, resource_uid, principal, generation, native_identity,
            closure_digest, confirmed_receipt, state, lease_token, updated_at_ms
     FROM tf_v1_worker_native_effects
     WHERE principal = ? AND resource_uid = ?
     ORDER BY generation DESC, operation_id DESC LIMIT ?`,
    [input.principal, input.resourceUid, limit],
  );
  return rows.map(projectNativeEffect);
}

export async function recordV1WorkerNativeEffectIntent(
  sql: Sql,
  input: {
    readonly operationId: string;
    readonly resourceUid: string;
    readonly principal: string;
    readonly generation: number;
    readonly nativeIdentity: string;
    readonly closureDigest: `sha256:${string}`;
    readonly leaseToken: string;
    readonly updatedAtMs?: number;
  },
): Promise<"recorded" | "already_recorded" | "conflict"> {
  const updatedAtMs = input.updatedAtMs ?? Date.now();
  if (
    !input.operationId ||
    !input.resourceUid ||
    !input.principal ||
    !positiveInt(input.generation) ||
    !validV1NativeIdentity(input.nativeIdentity) ||
    input.nativeIdentity.includes("\0") ||
    !validDigest(input.closureDigest) ||
    !validBoundedText(input.leaseToken, 1, 255) ||
    !nonNegativeInt(updatedAtMs)
  ) {
    return "conflict";
  }
  const hasLease = await hasLiveV1EffectLease(sql, {
    operationId: input.operationId,
    leaseToken: input.leaseToken,
    actions: ["create", "update"],
    resourceUid: input.resourceUid,
    principal: input.principal,
    generation: input.generation,
  });
  if (!hasLease) {
    return "conflict";
  }
  const existing = await readV1WorkerNativeEffect(sql, input.operationId);
  if (existing) {
    return existing.resourceUid === input.resourceUid &&
      existing.principal === input.principal &&
      existing.generation === input.generation &&
      existing.nativeIdentity === input.nativeIdentity &&
      existing.closureDigest === input.closureDigest
      ? "already_recorded"
      : "conflict";
  }
  try {
    const result = await sql.run(
      `INSERT INTO tf_v1_worker_native_effects
         (operation_id, resource_uid, principal, generation, native_identity,
          closure_digest, confirmed_receipt, state, lease_token, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, NULL, 'intent', ?, ?)`,
      [
        input.operationId,
        input.resourceUid,
        input.principal,
        input.generation,
        input.nativeIdentity,
        input.closureDigest,
        input.leaseToken,
        updatedAtMs,
      ],
    );
    return result.changes === 1 ? "recorded" : "conflict";
  } catch {
    if (
      !(await hasLiveV1EffectLease(sql, {
        operationId: input.operationId,
        leaseToken: input.leaseToken,
        actions: ["create", "update"],
        resourceUid: input.resourceUid,
        principal: input.principal,
        generation: input.generation,
      }))
    ) {
      return "conflict";
    }
    const after = await readV1WorkerNativeEffect(sql, input.operationId);
    if (
      after &&
      after.resourceUid === input.resourceUid &&
      after.principal === input.principal &&
      after.generation === input.generation &&
      after.nativeIdentity === input.nativeIdentity &&
      after.closureDigest === input.closureDigest
    ) {
      return "already_recorded";
    }
    return "conflict";
  }
}

export async function confirmV1WorkerNativeEffect(
  sql: Sql,
  input: {
    readonly operationId: string;
    readonly leaseToken: string;
    readonly confirmedReceipt: string;
    readonly updatedAtMs?: number;
  },
): Promise<boolean> {
  const updatedAtMs = input.updatedAtMs ?? Date.now();
  if (
    !input.operationId ||
    !validBoundedText(input.leaseToken, 1, 255) ||
    !validBoundedText(input.confirmedReceipt, 1, 512) ||
    !nonNegativeInt(updatedAtMs)
  ) {
    return false;
  }
  try {
    const result = await sql.run(
      `UPDATE tf_v1_worker_native_effects
       SET state = 'confirmed', confirmed_receipt = ?, lease_token = ?, updated_at_ms = ?
       WHERE operation_id = ? AND state = 'intent'`,
      [input.confirmedReceipt, input.leaseToken, updatedAtMs, input.operationId],
    );
    if (result.changes === 1) return true;
  } catch {
    return false;
  }
  const hasLease = await hasLiveV1EffectLease(sql, {
    operationId: input.operationId,
    leaseToken: input.leaseToken,
    actions: ["create", "update"],
  });
  if (!hasLease) return false;
  const existing = await readV1WorkerNativeEffect(sql, input.operationId);
  return existing?.state === "confirmed" && existing.confirmedReceipt === input.confirmedReceipt;
}

export async function listV1WorkerNativeDeletions(
  sql: Sql,
  input: {
    readonly operationId: string;
    readonly state?: V1WorkerNativeDeletionState;
    readonly limit?: number;
  },
): Promise<readonly V1WorkerNativeDeletion[]> {
  const limit = Math.max(1, Math.min(90, Math.trunc(input.limit ?? 64)));
  const rows = input.state
    ? await sql.query(
        `SELECT operation_id, native_identity, resource_uid, principal, state, lease_token, updated_at_ms
         FROM tf_v1_worker_native_deletions
         WHERE operation_id = ? AND state = ?
         ORDER BY native_identity ASC LIMIT ?`,
        [input.operationId, input.state, limit],
      )
    : await sql.query(
        `SELECT operation_id, native_identity, resource_uid, principal, state, lease_token, updated_at_ms
         FROM tf_v1_worker_native_deletions
         WHERE operation_id = ?
         ORDER BY native_identity ASC LIMIT ?`,
        [input.operationId, limit],
      );
  return rows.map(projectNativeDeletion);
}

export async function stageV1WorkerNativeDeletion(
  sql: Sql,
  input: {
    readonly operationId: string;
    readonly nativeIdentity: string;
    readonly resourceUid: string;
    readonly principal: string;
    readonly leaseToken: string;
    readonly updatedAtMs?: number;
  },
): Promise<"staged" | "already_staged" | "conflict"> {
  const updatedAtMs = input.updatedAtMs ?? Date.now();
  if (
    !input.operationId ||
    !validBoundedText(input.nativeIdentity, 1, 255) ||
    !input.resourceUid ||
    !input.principal ||
    !validBoundedText(input.leaseToken, 1, 255) ||
    !nonNegativeInt(updatedAtMs)
  ) {
    return "conflict";
  }
  const hasLease = await hasLiveV1EffectLease(sql, {
    operationId: input.operationId,
    leaseToken: input.leaseToken,
    actions: ["update", "delete"],
    resourceUid: input.resourceUid,
    principal: input.principal,
  });
  if (!hasLease) {
    return "conflict";
  }
  const existingRows = await sql.query(
    `SELECT operation_id, native_identity, resource_uid, principal, state, lease_token, updated_at_ms
     FROM tf_v1_worker_native_deletions
     WHERE operation_id = ? AND native_identity = ? LIMIT 1`,
    [input.operationId, input.nativeIdentity],
  );
  if (existingRows[0]) {
    const row = projectNativeDeletion(existingRows[0]);
    return row.resourceUid === input.resourceUid && row.principal === input.principal
      ? "already_staged"
      : "conflict";
  }
  try {
    const result = await sql.run(
      `INSERT INTO tf_v1_worker_native_deletions
         (operation_id, native_identity, resource_uid, principal, state, lease_token, updated_at_ms)
       VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
      [
        input.operationId,
        input.nativeIdentity,
        input.resourceUid,
        input.principal,
        input.leaseToken,
        updatedAtMs,
      ],
    );
    return result.changes === 1 ? "staged" : "conflict";
  } catch {
    return "conflict";
  }
}

export async function markV1WorkerNativeDeletionDeleted(
  sql: Sql,
  input: {
    readonly operationId: string;
    readonly nativeIdentity: string;
    readonly leaseToken: string;
    readonly updatedAtMs?: number;
  },
): Promise<boolean> {
  const updatedAtMs = input.updatedAtMs ?? Date.now();
  if (
    !input.operationId ||
    !validBoundedText(input.nativeIdentity, 1, 255) ||
    !validBoundedText(input.leaseToken, 1, 255) ||
    !nonNegativeInt(updatedAtMs)
  ) {
    return false;
  }
  try {
    const result = await sql.run(
      `UPDATE tf_v1_worker_native_deletions
       SET state = 'deleted', lease_token = ?, updated_at_ms = ?
       WHERE operation_id = ? AND native_identity = ? AND state = 'pending'`,
      [input.leaseToken, updatedAtMs, input.operationId, input.nativeIdentity],
    );
    if (result.changes === 1) return true;
  } catch {
    return false;
  }
  const hasLease = await hasLiveV1EffectLease(sql, {
    operationId: input.operationId,
    leaseToken: input.leaseToken,
    actions: ["update", "delete"],
  });
  if (!hasLease) return false;
  const rows = await sql.query(
    `SELECT state FROM tf_v1_worker_native_deletions
     WHERE operation_id = ? AND native_identity = ? LIMIT 1`,
    [input.operationId, input.nativeIdentity],
  );
  return rows[0]?.state === "deleted";
}

export async function sealV1WorkerVersionConfiguredInputs(
  sql: Sql,
  input: {
    readonly operationId: string;
    readonly resourceUid: string;
    readonly principal: string;
    readonly sealedJson: string;
    readonly leaseToken: string;
    readonly updatedAtMs?: number;
  },
): Promise<boolean> {
  const updatedAtMs = input.updatedAtMs ?? Date.now();
  if (
    !input.operationId ||
    !input.resourceUid ||
    !input.principal ||
    !validBoundedText(input.leaseToken, 1, 255) ||
    !validBoundedText(input.sealedJson, 2, 131_072) ||
    !nonNegativeInt(updatedAtMs)
  ) {
    return false;
  }
  try {
    JSON.parse(input.sealedJson);
  } catch {
    return false;
  }
  try {
    const result = await sql.run(
      `INSERT INTO tf_v1_worker_version_configured_inputs
         (operation_id, resource_uid, principal, sealed_json, lease_token, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(operation_id) DO UPDATE SET
         sealed_json = excluded.sealed_json,
         lease_token = excluded.lease_token,
         updated_at_ms = excluded.updated_at_ms`,
      [
        input.operationId,
        input.resourceUid,
        input.principal,
        input.sealedJson,
        input.leaseToken,
        updatedAtMs,
      ],
    );
    return result.changes === 1;
  } catch {
    return false;
  }
}

export async function readV1WorkerVersionConfiguredInputs(
  sql: Sql,
  operationId: string,
): Promise<V1WorkerVersionConfiguredInputs | null> {
  const rows = await sql.query(
    `SELECT operation_id, resource_uid, principal, sealed_json, lease_token, updated_at_ms
     FROM tf_v1_worker_version_configured_inputs WHERE operation_id = ? LIMIT 1`,
    [operationId],
  );
  return rows[0] ? projectConfiguredInputs(rows[0]) : null;
}

export async function clearV1WorkerVersionConfiguredInputs(
  sql: Sql,
  operationId: string,
): Promise<boolean> {
  try {
    const result = await sql.run(
      `DELETE FROM tf_v1_worker_version_configured_inputs
       WHERE operation_id = ?
         AND EXISTS (
           SELECT 1 FROM tf_v1_operations op
           WHERE op.id = tf_v1_worker_version_configured_inputs.operation_id
             AND op.status IN ('succeeded', 'failed')
         )`,
      [operationId],
    );
    return result.changes > 0;
  } catch {
    return false;
  }
}

export async function readV1WorkerInvocation(
  sql: Sql,
  invocationId: string,
): Promise<V1WorkerInvocation | null> {
  const rows = await sql.query(
    `SELECT invocation_id, custody_token, principal, target_key, worker_uid,
            deployment_uid, deployment_generation, version_uid, version_generation,
            version_operation_id, native_identity, closure_digest, confirmed_receipt,
            ingress_kind, phase, lease_until_ms, body_state, sqlite_drain_state,
            retired_at_ms, retirement_receipt_digest
     FROM tf_v1_worker_invocations WHERE invocation_id = ? LIMIT 1`,
    [invocationId],
  );
  return rows[0] ? projectInvocation(rows[0]) : null;
}

export async function admitV1WorkerInvocation(
  sql: Sql,
  input: {
    readonly invocationId: string;
    readonly custodyToken: string;
    readonly principal: string;
    readonly targetKey: string;
    readonly workerUid: string;
    readonly deploymentUid: string;
    readonly deploymentGeneration: number;
    readonly versionUid: string;
    readonly versionGeneration: number;
    readonly versionOperationId: string;
    readonly nativeIdentity: string;
    readonly closureDigest: `sha256:${string}`;
    readonly confirmedReceipt: string;
    readonly ingressKind: V1WorkerInvocationIngressKind;
    readonly leaseUntilMs: number;
    readonly bodyState?: V1WorkerInvocationBodyState;
  },
): Promise<"admitted" | "already_admitted" | "conflict"> {
  if (
    !validBoundedText(input.invocationId, 1, 128) ||
    !validBoundedText(input.custodyToken, 1, 128) ||
    !input.principal ||
    !validBoundedText(input.targetKey, 1, 255) ||
    !input.workerUid ||
    !input.deploymentUid ||
    !positiveInt(input.deploymentGeneration) ||
    !input.versionUid ||
    !positiveInt(input.versionGeneration) ||
    !validBoundedText(input.versionOperationId, 1, 128) ||
    !validBoundedText(input.nativeIdentity, 1, 255) ||
    !validDigest(input.closureDigest) ||
    !validBoundedText(input.confirmedReceipt, 1, 512) ||
    !nonNegativeInt(input.leaseUntilMs)
  ) {
    return "conflict";
  }
  const effect = await readV1WorkerNativeEffect(sql, input.versionOperationId);
  if (
    effect?.state !== "confirmed" ||
    effect.principal !== input.principal ||
    effect.resourceUid !== input.versionUid ||
    effect.generation !== input.versionGeneration ||
    effect.nativeIdentity !== input.nativeIdentity ||
    effect.closureDigest !== input.closureDigest ||
    effect.confirmedReceipt !== input.confirmedReceipt
  ) {
    return "conflict";
  }
  const existing = await readV1WorkerInvocation(sql, input.invocationId);
  if (existing) {
    return existing.custodyToken === input.custodyToken &&
      existing.principal === input.principal &&
      existing.workerUid === input.workerUid &&
      existing.deploymentUid === input.deploymentUid &&
      existing.deploymentGeneration === input.deploymentGeneration &&
      existing.versionUid === input.versionUid &&
      existing.versionGeneration === input.versionGeneration &&
      existing.versionOperationId === input.versionOperationId &&
      existing.nativeIdentity === input.nativeIdentity &&
      existing.closureDigest === input.closureDigest &&
      existing.confirmedReceipt === input.confirmedReceipt &&
      existing.ingressKind === input.ingressKind
      ? "already_admitted"
      : "conflict";
  }
  try {
    const result = await sql.run(
      `INSERT INTO tf_v1_worker_invocations
         (invocation_id, custody_token, principal, target_key, worker_uid,
          deployment_uid, deployment_generation, version_uid, version_generation,
          version_operation_id, native_identity, closure_digest, confirmed_receipt,
          ingress_kind, phase, lease_until_ms, body_state, sqlite_drain_state,
          retired_at_ms, retirement_receipt_digest)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'admitted', ?, ?, NULL, NULL, NULL)`,
      [
        input.invocationId,
        input.custodyToken,
        input.principal,
        input.targetKey,
        input.workerUid,
        input.deploymentUid,
        input.deploymentGeneration,
        input.versionUid,
        input.versionGeneration,
        input.versionOperationId,
        input.nativeIdentity,
        input.closureDigest,
        input.confirmedReceipt,
        input.ingressKind,
        input.leaseUntilMs,
        input.bodyState ?? "open",
      ],
    );
    return result.changes === 1 ? "admitted" : "conflict";
  } catch {
    return "conflict";
  }
}

export async function authorizeV1WorkerInvocationSend(
  sql: Sql,
  input: {
    readonly invocationId: string;
    readonly custodyToken: string;
    readonly leaseUntilMs?: number;
    readonly bodyState?: V1WorkerInvocationBodyState;
  },
): Promise<boolean> {
  if (!input.invocationId || !input.custodyToken) return false;
  if (input.leaseUntilMs !== undefined && !nonNegativeInt(input.leaseUntilMs)) return false;
  const nextLease = input.leaseUntilMs ?? null;
  try {
    const result = await sql.run(
      `UPDATE tf_v1_worker_invocations
       SET phase = 'send_authorized',
           lease_until_ms = COALESCE(?, lease_until_ms),
           body_state = COALESCE(?, body_state)
       WHERE invocation_id = ? AND custody_token = ? AND phase = 'admitted'
         AND lease_until_ms > ${DB_NOW_MS}
         AND (? IS NULL OR (? >= lease_until_ms AND ? > ${DB_NOW_MS}))`,
      [
        nextLease,
        input.bodyState ?? null,
        input.invocationId,
        input.custodyToken,
        nextLease,
        nextLease,
        nextLease,
      ],
    );
    return result.changes === 1;
  } catch {
    return false;
  }
}

export async function renewV1WorkerInvocationLease(
  sql: Sql,
  input: {
    readonly invocationId: string;
    readonly custodyToken: string;
    readonly leaseUntilMs: number;
    readonly bodyState?: V1WorkerInvocationBodyState;
  },
): Promise<boolean> {
  if (!input.invocationId || !input.custodyToken || !nonNegativeInt(input.leaseUntilMs)) {
    return false;
  }
  try {
    const result = await sql.run(
      `UPDATE tf_v1_worker_invocations
       SET lease_until_ms = ?, body_state = COALESCE(?, body_state)
       WHERE invocation_id = ? AND custody_token = ?
         AND phase IN ('admitted', 'send_authorized')
         AND lease_until_ms > ${DB_NOW_MS}
         AND ? >= lease_until_ms
         AND ? > ${DB_NOW_MS}`,
      [
        input.leaseUntilMs,
        input.bodyState ?? null,
        input.invocationId,
        input.custodyToken,
        input.leaseUntilMs,
        input.leaseUntilMs,
      ],
    );
    return result.changes === 1;
  } catch {
    return false;
  }
}

export async function armV1WorkerInvocationSqliteDrain(
  sql: Sql,
  input: { readonly invocationId: string; readonly custodyToken: string },
): Promise<boolean> {
  try {
    const result = await sql.run(
      `UPDATE tf_v1_worker_invocations
       SET sqlite_drain_state = 'pending'
       WHERE invocation_id = ? AND custody_token = ?
         AND phase = 'send_authorized' AND sqlite_drain_state IS NULL
         AND lease_until_ms > ${DB_NOW_MS}`,
      [input.invocationId, input.custodyToken],
    );
    return result.changes === 1;
  } catch {
    return false;
  }
}

export async function markV1WorkerInvocationSqliteDrained(
  sql: Sql,
  input: { readonly invocationId: string; readonly custodyToken: string },
): Promise<boolean> {
  try {
    const result = await sql.run(
      `UPDATE tf_v1_worker_invocations
       SET sqlite_drain_state = 'drained',
           phase = CASE WHEN retirement_receipt_digest IS NOT NULL THEN 'retired' ELSE phase END
       WHERE invocation_id = ? AND custody_token = ?
         AND phase = 'send_authorized' AND sqlite_drain_state = 'pending'
         AND (lease_until_ms > ${DB_NOW_MS} OR retirement_receipt_digest IS NOT NULL)`,
      [input.invocationId, input.custodyToken],
    );
    return result.changes === 1;
  } catch {
    return false;
  }
}

/**
 * Records a Tail retirement receipt on an active invocation.
 * - If SQLite drain is not armed or already drained, transitions directly to `retired`.
 * - If SQLite drain is still `pending`, records the immutable Tail receipt while keeping
 *   `phase = 'send_authorized'` so SQLite drain confirmation can complete and atomically
 *   transition the invocation to `retired` without circular deadlock.
 */
export async function recordV1WorkerInvocationTailReceipt(
  sql: Sql,
  input: {
    readonly invocationId: string;
    readonly custodyToken: string;
    readonly retiredAtMs?: number;
    readonly retirementReceiptDigest: `sha256:${string}`;
    readonly bodyState?: V1WorkerInvocationBodyState;
  },
): Promise<{ readonly retired: boolean; readonly awaitingSqliteDrain: boolean }> {
  const retiredAtMs = input.retiredAtMs ?? Date.now();
  if (
    !input.invocationId ||
    !input.custodyToken ||
    !nonNegativeInt(retiredAtMs) ||
    !validDigest(input.retirementReceiptDigest)
  ) {
    return { retired: false, awaitingSqliteDrain: false };
  }
  try {
    const direct = await sql.run(
      `UPDATE tf_v1_worker_invocations
       SET phase = 'retired',
           body_state = COALESCE(?, CASE WHEN body_state IN ('closed', 'aborted') THEN body_state ELSE 'closed' END),
           retired_at_ms = COALESCE(retired_at_ms, ?),
           retirement_receipt_digest = COALESCE(retirement_receipt_digest, ?)
       WHERE invocation_id = ? AND custody_token = ?
         AND phase IN ('admitted', 'send_authorized')
         AND (sqlite_drain_state IS NULL OR sqlite_drain_state = 'drained')
         AND (
           (retirement_receipt_digest IS NULL AND lease_until_ms > ${DB_NOW_MS})
           OR retirement_receipt_digest = ?
         )`,
      [
        input.bodyState ?? null,
        retiredAtMs,
        input.retirementReceiptDigest,
        input.invocationId,
        input.custodyToken,
        input.retirementReceiptDigest,
      ],
    );
    if (direct.changes === 1) {
      return { retired: true, awaitingSqliteDrain: false };
    }
    const parked = await sql.run(
      `UPDATE tf_v1_worker_invocations
       SET body_state = COALESCE(?, CASE WHEN body_state IN ('closed', 'aborted') THEN body_state ELSE 'closed' END),
           retired_at_ms = ?,
           retirement_receipt_digest = ?
       WHERE invocation_id = ? AND custody_token = ?
         AND phase = 'send_authorized'
         AND sqlite_drain_state = 'pending'
         AND retirement_receipt_digest IS NULL
         AND lease_until_ms > ${DB_NOW_MS}`,
      [
        input.bodyState ?? null,
        retiredAtMs,
        input.retirementReceiptDigest,
        input.invocationId,
        input.custodyToken,
      ],
    );
    if (parked.changes === 1) {
      return { retired: false, awaitingSqliteDrain: true };
    }
  } catch {
    return { retired: false, awaitingSqliteDrain: false };
  }
  const existing = await readV1WorkerInvocation(sql, input.invocationId);
  if (
    existing?.custodyToken === input.custodyToken &&
    existing.retirementReceiptDigest === input.retirementReceiptDigest
  ) {
    if (existing.phase === "retired") {
      return { retired: true, awaitingSqliteDrain: false };
    }
    if (existing.phase === "send_authorized" && existing.sqliteDrainState === "pending") {
      return { retired: false, awaitingSqliteDrain: true };
    }
  }
  return { retired: false, awaitingSqliteDrain: false };
}

export async function retireV1WorkerInvocation(
  sql: Sql,
  input: {
    readonly invocationId: string;
    readonly custodyToken: string;
    readonly retiredAtMs?: number;
    readonly retirementReceiptDigest: `sha256:${string}`;
    readonly bodyState?: V1WorkerInvocationBodyState;
  },
): Promise<boolean> {
  const retiredAtMs = input.retiredAtMs ?? Date.now();
  if (
    !input.invocationId ||
    !input.custodyToken ||
    !nonNegativeInt(retiredAtMs) ||
    !validDigest(input.retirementReceiptDigest)
  ) {
    return false;
  }
  try {
    const result = await sql.run(
      `UPDATE tf_v1_worker_invocations
       SET phase = 'retired',
           body_state = COALESCE(?, CASE WHEN body_state IN ('closed', 'aborted') THEN body_state ELSE 'closed' END),
           retired_at_ms = COALESCE(retired_at_ms, ?),
           retirement_receipt_digest = COALESCE(retirement_receipt_digest, ?)
       WHERE invocation_id = ? AND custody_token = ?
         AND phase IN ('admitted', 'send_authorized')
         AND (sqlite_drain_state IS NULL OR sqlite_drain_state = 'drained')
         AND (
           (retirement_receipt_digest IS NULL AND lease_until_ms > ${DB_NOW_MS})
           OR retirement_receipt_digest = ?
         )`,
      [
        input.bodyState ?? null,
        retiredAtMs,
        input.retirementReceiptDigest,
        input.invocationId,
        input.custodyToken,
        input.retirementReceiptDigest,
      ],
    );
    if (result.changes === 1) return true;
  } catch {
    return false;
  }
  const existing = await readV1WorkerInvocation(sql, input.invocationId);
  return (
    existing?.custodyToken === input.custodyToken &&
    existing.phase === "retired" &&
    existing.retirementReceiptDigest === input.retirementReceiptDigest
  );
}

/**
 * Transitions active invocations whose lease expired under DB time to
 * `lease_expired_fenced`, preventing evicted Invocation Owner DOs from
 * stranding `send_authorized` rows and blocking WorkerDeployment/ModuleWorker DELETE.
 */
export async function fenceExpiredV1WorkerInvocations(
  sql: Sql,
  input: {
    readonly principal?: string;
    readonly workerUid?: string;
    readonly deploymentUid?: string;
    readonly versionUid?: string;
    readonly fencedAtMs?: number;
    readonly limit?: number;
  } = {},
): Promise<number> {
  const fencedAtMs = input.fencedAtMs ?? Date.now();
  if (!nonNegativeInt(fencedAtMs)) {
    throw new RangeError("fencedAtMs must be a non-negative safe integer");
  }
  const limit = Math.max(1, Math.min(MAX_DRAIN_PAGE, Math.trunc(input.limit ?? MAX_DRAIN_PAGE)));
  const clauses = ["phase IN ('admitted', 'send_authorized')", `lease_until_ms <= ${DB_NOW_MS}`];
  const params: SqlParam[] = [];
  if (input.principal !== undefined) {
    clauses.push("principal = ?");
    params.push(input.principal);
  }
  if (input.workerUid !== undefined) {
    clauses.push("worker_uid = ?");
    params.push(input.workerUid);
  }
  if (input.deploymentUid !== undefined) {
    clauses.push("deployment_uid = ?");
    params.push(input.deploymentUid);
  }
  if (input.versionUid !== undefined) {
    clauses.push("version_uid = ?");
    params.push(input.versionUid);
  }
  const write = await sql.run(
    `UPDATE tf_v1_worker_invocations
     SET phase = 'lease_expired_fenced',
         body_state = CASE WHEN body_state = 'closed' THEN 'closed' ELSE 'aborted' END,
         retired_at_ms = COALESCE(retired_at_ms, ?)
     WHERE invocation_id IN (
       SELECT invocation_id FROM tf_v1_worker_invocations
       WHERE ${clauses.join(" AND ")}
       ORDER BY lease_until_ms ASC, invocation_id ASC
       LIMIT ?
     )`,
    [fencedAtMs, ...params, limit],
  );
  return write.changes;
}

export async function countActiveV1WorkerInvocations(
  sql: Sql,
  input: {
    readonly principal: string;
    readonly workerUid?: string;
    readonly deploymentUid?: string;
    readonly deploymentGeneration?: number;
    readonly versionUid?: string;
    readonly versionGeneration?: number;
  },
): Promise<number> {
  const clauses = ["principal = ?", "phase IN ('admitted', 'send_authorized')"];
  const params: SqlParam[] = [input.principal];
  if (input.workerUid !== undefined) {
    clauses.push("worker_uid = ?");
    params.push(input.workerUid);
  }
  if (input.deploymentUid !== undefined) {
    clauses.push("deployment_uid = ?");
    params.push(input.deploymentUid);
  }
  if (input.deploymentGeneration !== undefined) {
    clauses.push("deployment_generation = ?");
    params.push(input.deploymentGeneration);
  }
  if (input.versionUid !== undefined) {
    clauses.push("version_uid = ?");
    params.push(input.versionUid);
  }
  if (input.versionGeneration !== undefined) {
    clauses.push("version_generation = ?");
    params.push(input.versionGeneration);
  }
  const rows = await sql.query(
    `SELECT count(*) AS total FROM tf_v1_worker_invocations WHERE ${clauses.join(" AND ")}`,
    params,
  );
  const count = Number(rows[0]?.total ?? 0);
  return Number.isSafeInteger(count) && count >= 0 ? count : 0;
}

export async function readV1WorkerCronMatch(
  sql: Sql,
  input: { readonly triggerUid: string; readonly scheduledMinuteMs: number },
): Promise<V1WorkerCronMatch | null> {
  const rows = await sql.query(
    `SELECT trigger_uid, scheduled_minute_ms, lease_token, lease_until_ms, attempt, status, invocation_id, updated_at_ms
     FROM tf_v1_worker_cron_matches
     WHERE trigger_uid = ? AND scheduled_minute_ms = ? LIMIT 1`,
    [input.triggerUid, input.scheduledMinuteMs],
  );
  return rows[0] ? projectCronMatch(rows[0]) : null;
}

export async function claimV1WorkerCronMatch(
  sql: Sql,
  input: {
    readonly triggerUid: string;
    readonly scheduledMinuteMs: number;
    readonly leaseToken: string;
    readonly leaseUntilMs?: number;
    readonly updatedAtMs?: number;
  },
): Promise<"claimed" | "already_claimed"> {
  const updatedAtMs = input.updatedAtMs ?? Date.now();
  const leaseUntilMs = input.leaseUntilMs ?? updatedAtMs + 60_000;
  if (
    !isIdentifier(input.triggerUid) ||
    !nonNegativeInt(input.scheduledMinuteMs) ||
    input.scheduledMinuteMs % 60_000 !== 0 ||
    !validBoundedText(input.leaseToken, 1, 255) ||
    !nonNegativeInt(leaseUntilMs) ||
    !nonNegativeInt(updatedAtMs)
  ) {
    return "already_claimed";
  }
  const write = await sql.run(
    `INSERT OR IGNORE INTO tf_v1_worker_cron_matches
       (trigger_uid, scheduled_minute_ms, lease_token, lease_until_ms, attempt, status, invocation_id, updated_at_ms)
     SELECT ?, ?, ?, ?, 1, 'claimed', NULL, ?
     WHERE ? > ${DB_NOW_MS}`,
    [
      input.triggerUid,
      input.scheduledMinuteMs,
      input.leaseToken,
      leaseUntilMs,
      updatedAtMs,
      leaseUntilMs,
    ],
  );
  if (write.changes === 1) return "claimed";
  try {
    const takeover = await sql.run(
      `UPDATE tf_v1_worker_cron_matches
       SET lease_token = ?, lease_until_ms = ?, attempt = attempt + 1, updated_at_ms = ?
       WHERE trigger_uid = ? AND scheduled_minute_ms = ?
         AND status = 'claimed' AND lease_until_ms <= ${DB_NOW_MS}
         AND ? > ${DB_NOW_MS}`,
      [
        input.leaseToken,
        leaseUntilMs,
        updatedAtMs,
        input.triggerUid,
        input.scheduledMinuteMs,
        leaseUntilMs,
      ],
    );
    return takeover.changes === 1 ? "claimed" : "already_claimed";
  } catch {
    return "already_claimed";
  }
}

export async function markV1WorkerCronMatchDispatched(
  sql: Sql,
  input: {
    readonly triggerUid: string;
    readonly scheduledMinuteMs: number;
    readonly leaseToken: string;
    readonly invocationId: string;
    readonly updatedAtMs?: number;
  },
): Promise<boolean> {
  const updatedAtMs = input.updatedAtMs ?? Date.now();
  if (
    !validBoundedText(input.invocationId, 1, 128) ||
    !validBoundedText(input.leaseToken, 1, 255) ||
    !nonNegativeInt(updatedAtMs)
  ) {
    return false;
  }
  try {
    const write = await sql.run(
      `UPDATE tf_v1_worker_cron_matches
       SET status = 'dispatched', invocation_id = ?, updated_at_ms = ?
       WHERE trigger_uid = ? AND scheduled_minute_ms = ? AND lease_token = ?
         AND status = 'claimed' AND lease_until_ms > ${DB_NOW_MS}`,
      [
        input.invocationId,
        updatedAtMs,
        input.triggerUid,
        input.scheduledMinuteMs,
        input.leaseToken,
      ],
    );
    return write.changes === 1;
  } catch {
    return false;
  }
}

export async function completeV1WorkerCronMatch(
  sql: Sql,
  input: {
    readonly triggerUid: string;
    readonly scheduledMinuteMs: number;
    readonly leaseToken: string;
    readonly status: "succeeded" | "failed";
    readonly invocationId?: string | null;
    readonly updatedAtMs?: number;
  },
): Promise<boolean> {
  const updatedAtMs = input.updatedAtMs ?? Date.now();
  if (!validBoundedText(input.leaseToken, 1, 255) || !nonNegativeInt(updatedAtMs)) return false;
  try {
    const write = await sql.run(
      `UPDATE tf_v1_worker_cron_matches
       SET status = ?, invocation_id = COALESCE(?, invocation_id), updated_at_ms = ?
       WHERE trigger_uid = ? AND scheduled_minute_ms = ? AND lease_token = ?
         AND (status = 'dispatched' OR (status = 'claimed' AND lease_until_ms > ${DB_NOW_MS}))`,
      [
        input.status,
        input.invocationId ?? null,
        updatedAtMs,
        input.triggerUid,
        input.scheduledMinuteMs,
        input.leaseToken,
      ],
    );
    return write.changes === 1;
  } catch {
    return false;
  }
}

export async function readV1CustomDomain(
  sql: Sql,
  resourceUid: string,
  principal?: string,
): Promise<V1CustomDomainRecord | null> {
  const rows =
    principal === undefined
      ? await sql.query(
          `SELECT resource_uid, principal, hostname, cloudflare_hostname_id, status, ssl_status,
                  verification_records_json, active_operation_id, deleted_at_ms, updated_at_ms
           FROM tf_v1_custom_domains WHERE resource_uid = ? LIMIT 1`,
          [resourceUid],
        )
      : await sql.query(
          `SELECT resource_uid, principal, hostname, cloudflare_hostname_id, status, ssl_status,
                  verification_records_json, active_operation_id, deleted_at_ms, updated_at_ms
           FROM tf_v1_custom_domains WHERE resource_uid = ? AND principal = ? LIMIT 1`,
          [resourceUid, principal],
        );
  return rows[0] ? projectCustomDomain(rows[0]) : null;
}

export async function readV1CustomDomainForPrincipal(
  sql: Sql,
  input: { readonly resourceUid: string; readonly principal: string },
): Promise<V1CustomDomainRecord | null> {
  return await readV1CustomDomain(sql, input.resourceUid, input.principal);
}

export async function readActiveV1CustomDomainByHostname(
  sql: Sql,
  hostname: string,
): Promise<V1CustomDomainRecord | null> {
  const normalized = hostname.trim().toLowerCase();
  const rows = await sql.query(
    `SELECT resource_uid, principal, hostname, cloudflare_hostname_id, status, ssl_status,
            verification_records_json, active_operation_id, deleted_at_ms, updated_at_ms
     FROM tf_v1_custom_domains WHERE hostname = ? AND deleted_at_ms IS NULL LIMIT 1`,
    [normalized],
  );
  return rows[0] ? projectCustomDomain(rows[0]) : null;
}

export async function upsertV1CustomDomain(
  sql: Sql,
  input: {
    readonly resourceUid: string;
    readonly principal: string;
    readonly hostname: string;
    readonly cloudflareHostnameId?: string | null;
    readonly status: V1CustomDomainStatus;
    readonly sslStatus: V1CustomDomainSslStatus;
    readonly verificationRecords?: readonly JsonValue[];
    readonly activeOperationId?: string | null;
    readonly deletedAtMs?: number | null;
    readonly updatedAtMs?: number;
  },
): Promise<V1CustomDomainRecord> {
  const hostname = input.hostname.trim().toLowerCase();
  const updatedAtMs = input.updatedAtMs ?? Date.now();
  const verificationRecordsJson = canonicalJson([...(input.verificationRecords ?? [])]);
  const write = await sql.run(
    `INSERT INTO tf_v1_custom_domains
       (resource_uid, principal, hostname, cloudflare_hostname_id, status, ssl_status,
        verification_records_json, active_operation_id, deleted_at_ms, updated_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(resource_uid) DO UPDATE SET
       cloudflare_hostname_id = excluded.cloudflare_hostname_id,
       status = excluded.status,
       ssl_status = excluded.ssl_status,
       verification_records_json = excluded.verification_records_json,
       active_operation_id = excluded.active_operation_id,
       deleted_at_ms = excluded.deleted_at_ms,
       updated_at_ms = excluded.updated_at_ms
     WHERE tf_v1_custom_domains.principal = excluded.principal
       AND tf_v1_custom_domains.hostname = excluded.hostname`,
    [
      input.resourceUid,
      input.principal,
      hostname,
      input.cloudflareHostnameId ?? null,
      input.status,
      input.sslStatus,
      verificationRecordsJson,
      input.activeOperationId ?? null,
      input.deletedAtMs ?? null,
      updatedAtMs,
    ],
  );
  if (write.changes !== 1) {
    throw new Error("Custom domain upsert conflict");
  }
  const stored = await readV1CustomDomain(sql, input.resourceUid, input.principal);
  if (!stored || stored.principal !== input.principal || stored.hostname !== hostname) {
    throw new Error("Custom domain upsert failed");
  }
  return stored;
}

export async function markV1CustomDomainDeleted(
  sql: Sql,
  input: {
    readonly resourceUid: string;
    readonly principal: string;
    readonly deletedAtMs?: number;
    readonly updatedAtMs?: number;
  },
): Promise<boolean> {
  const nowMs = input.updatedAtMs ?? Date.now();
  const deletedAtMs = input.deletedAtMs ?? nowMs;
  const write = await sql.run(
    `UPDATE tf_v1_custom_domains
     SET status = 'deleted', ssl_status = 'deleted', active_operation_id = NULL,
         deleted_at_ms = ?, updated_at_ms = ?
     WHERE resource_uid = ? AND principal = ? AND deleted_at_ms IS NULL`,
    [deletedAtMs, nowMs, input.resourceUid, input.principal],
  );
  return write.changes === 1;
}
