import type { JsonObject, Sql } from "../../ports.ts";
import { v2QueueId } from "../../queue-v2-identity.ts";
import type { V2BackendResult, V2Execution, V2Form } from "../types.ts";
import {
  AT_LEAST_ONCE_QUEUE_FORM_URL,
  parseAtLeastOnceQueueSpec,
  validateAtLeastOnceQueueUpdate,
} from "./at-least-once-queue.ts";
import {
  ownsV1QueueClaim,
  ownsV2QueueClaim,
  snapshotV2QueueClaim,
  V1_QUEUE_CLAIM_SQL,
  V1_QUEUE_FORM_URL,
  V2_QUEUE_CLAIM_SQL,
  v1QueueClaimParams,
  v2QueueClaimParams,
} from "./queue-operation-claim.ts";

export const V2_QUEUE_BACKEND_ID = "selfhost-v2-at-least-once-queue-sql-v1";
export const V1_QUEUE_BACKEND_ID = "takoform-v1-at-least-once-queue-sql-v1";
export function v1QueueId(resourceUid: string): string {
  return `tfv1q:${resourceUid}`;
}
const PAGE = 64;
const DB_NOW_MS =
  "(CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER))";
const UNDELIVERED_RETENTION_SQL = `NOT EXISTS (
  SELECT 1 FROM queue_v2_batch_settlements receipt
  JOIN queue_v2_batch_executions execution
    ON execution.batch_id = receipt.batch_id
   AND execution.reservation_token = receipt.execution_reservation_token
   AND execution.queue_id = receipt.queue_id
   AND execution.consumer_uid = receipt.consumer_id
   AND execution.consumer_generation = receipt.generation
   AND execution.lease_token = receipt.lease_token
  WHERE receipt.queue_id = message.queue_id
    AND receipt.message_id = message.message_id
    AND receipt.lease_token = message.lease_token
    AND execution.state IN ('send_authorized','retired')
)`;
const UNKNOWN: V2BackendResult = {
  kind: "unknown",
  code: "queue_unconfirmed",
  message: "The Queue operation is not yet confirmed",
};

function emptyPrivateInputs(inputs: Readonly<Record<string, string>> | undefined): void {
  if (inputs === undefined) return;
  if (inputs === null || typeof inputs !== "object" || Array.isArray(inputs)) {
    throw new TypeError("AtLeastOnceQueue private inputs must be empty");
  }
  const prototype = Object.getPrototypeOf(inputs);
  if (
    (prototype !== Object.prototype && prototype !== null) ||
    Reflect.ownKeys(inputs).length !== 0
  ) {
    throw new TypeError("AtLeastOnceQueue private inputs must be empty");
  }
}

/**
 * The Queue namespace is the Resource UID on the selected ledger. Messages
 * live under a UID-derived internal ID and every destructive step is fenced
 * by the accepted Operation.
 */
export function createAtLeastOnceQueueForm(options: {
  readonly sql: Sql;
  readonly targetKey: string;
  readonly ledgerMode?: "v1" | "v2";
  readonly backendId?: string;
}): V2Form {
  const {
    sql,
    targetKey,
    ledgerMode = "v2",
    backendId = ledgerMode === "v1" ? V1_QUEUE_BACKEND_ID : V2_QUEUE_BACKEND_ID,
  } = options;
  if (!sql || typeof targetKey !== "string" || targetKey.length === 0) {
    throw new TypeError("Queue SQL and targetKey are required");
  }
  if (typeof backendId !== "string" || backendId.length === 0) {
    throw new TypeError("AtLeastOnceQueue backendId is required");
  }
  const formUrl = ledgerMode === "v1" ? V1_QUEUE_FORM_URL : AT_LEAST_ONCE_QUEUE_FORM_URL;
  const claimSql = ledgerMode === "v1" ? V1_QUEUE_CLAIM_SQL : V2_QUEUE_CLAIM_SQL;
  const claimParams = ledgerMode === "v1" ? v1QueueClaimParams : v2QueueClaimParams;
  const ownsClaim = ledgerMode === "v1" ? ownsV1QueueClaim : ownsV2QueueClaim;
  const queueIdFor = ledgerMode === "v1" ? v1QueueId : v2QueueId;

  async function run(execution: V2Execution): Promise<V2BackendResult> {
    if (
      execution.form !== formUrl ||
      execution.backendId !== backendId ||
      execution.targetKey !== targetKey
    )
      return UNKNOWN;
    const claim = snapshotV2QueueClaim(execution);
    const queueId = queueIdFor(execution.resourceUid);
    const spec = parseAtLeastOnceQueueSpec(execution.spec);
    if (!(await ownsClaim(sql, claim))) return UNKNOWN;
    if (execution.action === "update") {
      // Current retention applies to already admitted messages, measured from
      // each original acceptance time. Work is bounded and resumable without
      // a second cursor; a row already changed to this value is not reselected.
      const write = await sql.run(
        `UPDATE selfhost_queue_messages
         SET expires_at_ms = enqueued_at_ms + ? * 1000
         WHERE rowid IN (
           SELECT message.rowid FROM selfhost_queue_messages message
           WHERE message.queue_id = ? AND message.expires_at_ms > ${DB_NOW_MS}
             AND message.expires_at_ms <> message.enqueued_at_ms + ? * 1000
             AND ${UNDELIVERED_RETENTION_SQL}
           ORDER BY message_id LIMIT ?
         ) AND ${claimSql}`,
        [
          spec.messageRetentionSeconds,
          queueId,
          spec.messageRetentionSeconds,
          PAGE,
          ...claimParams(claim),
        ],
      );
      if (write.changes > 0) return { kind: "continue" };
    } else if (execution.action === "delete") {
      const write = await sql.run(
        `DELETE FROM selfhost_queue_messages
         WHERE rowid IN (
           SELECT rowid FROM selfhost_queue_messages WHERE queue_id = ?
           ORDER BY message_id LIMIT ?
         ) AND ${claimSql}`,
        [queueId, PAGE, ...claimParams(claim)],
      );
      if (write.changes > 0) return { kind: "continue" };
    }
    if (!(await ownsClaim(sql, claim))) return UNKNOWN;
    const remaining = await sql.query(
      execution.action === "delete"
        ? "SELECT 1 FROM selfhost_queue_messages WHERE queue_id = ? LIMIT 1"
        : `SELECT 1 FROM selfhost_queue_messages message WHERE message.queue_id = ?
           AND message.expires_at_ms > ${DB_NOW_MS}
           AND message.expires_at_ms <> message.enqueued_at_ms + ? * 1000
           AND ${UNDELIVERED_RETENTION_SQL} LIMIT 1`,
      execution.action === "delete" ? [queueId] : [queueId, spec.messageRetentionSeconds],
    );
    if (!(await ownsClaim(sql, claim))) return UNKNOWN;
    if (remaining.length > 0) return { kind: "continue" };
    return {
      kind: "complete",
      observed: { queueExists: execution.action !== "delete" } satisfies JsonObject,
      output: {},
    };
  }

  return {
    validateCreate(spec) {
      parseAtLeastOnceQueueSpec(spec);
    },
    validateUpdate(previous, spec) {
      validateAtLeastOnceQueueUpdate(previous, spec);
    },
    privateInputs: {
      validateCreate(_spec, inputs) {
        emptyPrivateInputs(inputs);
      },
      validateUpdate(_previous, _spec, inputs) {
        emptyPrivateInputs(inputs);
      },
    },
    backend: { id: backendId, targetKey, execute: run, reconcile: run },
  };
}

export async function observeV1AtLeastOnceQueue(
  sql: Sql,
  identity: {
    readonly principal: string;
    readonly space: string;
    readonly resourceUid: string;
    readonly targetKey: string;
    readonly backendId: string;
  },
): Promise<{ readonly queueExists: boolean; readonly messageCount?: number }> {
  const { principal, space, resourceUid, targetKey, backendId } = identity;
  if (space !== principal.replace(/^org:/u, "")) {
    return { queueExists: false };
  }
  const backendResourceId = JSON.stringify(["v2", backendId, targetKey]);
  const live = await sql.query(
    `SELECT uid FROM tf_v1_resources
     WHERE uid = ? AND principal = ? AND form_url = ? AND backend_id = ?
       AND target_key = uid AND deleted_at IS NULL
       AND confirmed_generation IS NOT NULL
     LIMIT 1`,
    [resourceUid, principal, V1_QUEUE_FORM_URL, backendResourceId],
  );
  if (live.length === 0) return { queueExists: false };
  const rows = await sql.query(
    "SELECT count(*) AS message_count FROM selfhost_queue_messages WHERE queue_id = ?",
    [v1QueueId(resourceUid)],
  );
  const count = Number(rows[0]?.message_count);
  return {
    queueExists: true,
    ...(Number.isSafeInteger(count) && count >= 0 ? { messageCount: count } : {}),
  };
}
