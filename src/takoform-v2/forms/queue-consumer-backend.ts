import type { JsonObject, Sql } from "../../ports.ts";
import { createQueueCustody } from "../../queue-custody.ts";
import { v2QueueId } from "../../queue-v2-identity.ts";
import type { V2BackendResult, V2Execution, V2Form } from "../types.ts";
import type { V2WorkerCurrentServingResolution } from "../worker-publication-state.ts";
import {
  prepareV2QueueConsumerAdmission,
  type V2QueueConsumerCapability,
} from "../worker-queue-admission.ts";
import { cancelV2QueueConsumerBatchesBeforeSend } from "../worker-queue-cancellation.ts";
import {
  AT_LEAST_ONCE_QUEUE_FORM_URL,
  type AtLeastOnceQueueSpec,
  parseAtLeastOnceQueueSpec,
} from "./at-least-once-queue.ts";
import { v1QueueId } from "./at-least-once-queue-backend.ts";
import {
  parseQueueConsumerSpec,
  QUEUE_CONSUMER_FORM_URL,
  type QueueConsumerSpec,
  queueConsumerReferences,
  validateQueueConsumerUpdate,
} from "./queue-consumer.ts";
import {
  ownsV1QueueClaim,
  ownsV2QueueClaim,
  snapshotV2QueueClaim,
  V1_QUEUE_CLAIM_SQL,
  V1_QUEUE_CONSUMER_FORM_URL,
  V1_QUEUE_FORM_URL,
  V2_QUEUE_CLAIM_SQL,
  v1QueueClaimParams,
  v2QueueClaimParams,
} from "./queue-operation-claim.ts";

export const V2_QUEUE_CONSUMER_BACKEND_ID = "selfhost-v2-queue-consumer-sql-v1";
export const V1_QUEUE_CONSUMER_BACKEND_ID = "takoform-v1-queue-consumer-sql-v1";
const V1_MODULE_WORKER_FORM_URL = "https://edge.forms.takoform.com/forms/ModuleWorker/1.0.0/";
const V1_WORKER_DEPLOYMENT_FORM_URL =
  "https://edge.forms.takoform.com/forms/WorkerDeployment/1.0.0/";
const V1_WORKER_VERSION_FORM_URL = "https://edge.forms.takoform.com/forms/WorkerVersion/1.0.0/";
const UNKNOWN: V2BackendResult = {
  kind: "unknown",
  code: "attachment_unconfirmed",
  message: "The Queue attachment is not yet confirmed",
};

interface QueueTarget {
  readonly queueId: string;
  readonly spec: AtLeastOnceQueueSpec;
}

interface CustodyRow {
  readonly consumer_id: string;
  readonly generation: number;
  readonly state: "active" | "retiring" | "tombstone";
  readonly max_retries: number;
  readonly retry_delay_seconds: number;
  readonly dead_letter_queue_id: string | null;
  readonly dead_letter_delivery_delay_seconds: number | null;
  readonly dead_letter_retention_seconds: number | null;
}

function emptyPrivateInputs(inputs: Readonly<Record<string, string>> | undefined): void {
  if (inputs === undefined) return;
  if (inputs === null || typeof inputs !== "object" || Array.isArray(inputs))
    throw new TypeError("QueueConsumer private inputs must be empty");
  const prototype = Object.getPrototypeOf(inputs);
  if (
    (prototype !== Object.prototype && prototype !== null) ||
    Reflect.ownKeys(inputs).length !== 0
  )
    throw new TypeError("QueueConsumer private inputs must be empty");
}

async function settledQueue(
  sql: Sql,
  execution: V2Execution,
  uid: string,
): Promise<QueueTarget | null> {
  const rows = await sql.query(
    `SELECT resource.spec_json, resource.observed_json FROM tf_v2_resources resource
     JOIN tf_v2_operations op ON op.id = resource.last_operation
     WHERE resource.uid = ? AND resource.principal = ? AND resource.space = ?
       AND resource.target_key = ? AND resource.form_url = ?
       AND resource.deleted_at IS NULL AND resource.phase = 'idle'
       AND resource.busy_operation IS NULL AND resource.generation = resource.observed_generation
       AND op.resource_uid = resource.uid AND op.status = 'succeeded' AND op.effect = 'complete'
       AND op.action IN ('create','update') AND op.generation = resource.generation
       AND op.accepted_spec_json = resource.spec_json LIMIT 2`,
    [uid, execution.principal, execution.space, execution.targetKey, AT_LEAST_ONCE_QUEUE_FORM_URL],
  );
  if (rows.length !== 1) return null;
  try {
    const row = rows[0];
    if (!row || JSON.parse(String(row.observed_json)).queueExists !== true) return null;
    return {
      queueId: v2QueueId(uid),
      spec: parseAtLeastOnceQueueSpec(JSON.parse(String(row.spec_json))),
    };
  } catch {
    return null;
  }
}

async function currentCustody(sql: Sql, queueId: string): Promise<CustodyRow | null> {
  const rows = await sql.query(
    `SELECT consumer_id, generation, state, max_retries, retry_delay_seconds,
            dead_letter_queue_id, dead_letter_delivery_delay_seconds,
            dead_letter_retention_seconds
     FROM queue_consumer_custody WHERE queue_id = ? LIMIT 2`,
    [queueId],
  );
  return rows.length === 1 ? (rows[0] as unknown as CustodyRow) : null;
}

function samePolicy(row: CustodyRow, spec: QueueConsumerSpec, dlq: QueueTarget | null): boolean {
  return (
    row.max_retries === spec.maxRetries &&
    row.retry_delay_seconds === spec.retryDelaySeconds &&
    row.dead_letter_queue_id === (dlq?.queueId ?? null) &&
    row.dead_letter_delivery_delay_seconds === (dlq?.spec.deliveryDelaySeconds ?? null) &&
    row.dead_letter_retention_seconds === (dlq?.spec.messageRetentionSeconds ?? null)
  );
}

function policyParams(
  spec: QueueConsumerSpec,
  dlq: QueueTarget | null,
): (string | number | null)[] {
  return [
    spec.maxRetries,
    spec.retryDelaySeconds,
    dlq?.queueId ?? null,
    dlq?.spec.deliveryDelaySeconds ?? null,
    dlq?.spec.messageRetentionSeconds ?? null,
  ];
}

async function settledV1Queue(
  sql: Sql,
  execution: V2Execution,
  uid: string,
): Promise<QueueTarget | null> {
  const rows = await sql.query(
    `SELECT confirmed_spec_json, observed_json FROM tf_v1_resources
     WHERE uid = ? AND principal = ? AND form_url = ?
       AND deleted_at IS NULL AND confirmed_generation IS NOT NULL
       AND phase <> 'deleting'
     LIMIT 2`,
    [uid, execution.principal, V1_QUEUE_FORM_URL],
  );
  if (rows.length !== 1) return null;
  try {
    const row = rows[0];
    if (!row || JSON.parse(String(row.observed_json)).queueExists !== true) return null;
    return {
      queueId: v1QueueId(uid),
      spec: parseAtLeastOnceQueueSpec(JSON.parse(String(row.confirmed_spec_json))),
    };
  } catch {
    return null;
  }
}

async function hasV1ScheduledQueueWorker(
  sql: Sql,
  principal: string,
  workerUid: string,
): Promise<boolean> {
  const workerRows = await sql.query(
    `SELECT uid FROM tf_v1_resources
     WHERE uid = ? AND principal = ? AND form_url = ?
       AND deleted_at IS NULL AND confirmed_generation IS NOT NULL AND phase <> 'deleting'
     LIMIT 2`,
    [workerUid, principal, V1_MODULE_WORKER_FORM_URL],
  );
  if (workerRows.length !== 1) return false;
  const deploymentRows = await sql.query(
    `SELECT observed_json FROM tf_v1_resources
     WHERE principal = ? AND form_url = ?
       AND deleted_at IS NULL AND confirmed_generation IS NOT NULL AND phase <> 'deleting'
       AND json_extract(confirmed_spec_json, '$.worker.resourceUid') = ?
       AND json_extract(observed_json, '$.active') = 1
       AND json_extract(observed_json, '$.ready') = 1
     LIMIT 2`,
    [principal, V1_WORKER_DEPLOYMENT_FORM_URL, workerUid],
  );
  if (deploymentRows.length !== 1) return false;
  let selected: unknown;
  try {
    selected = JSON.parse(String(deploymentRows[0]?.observed_json)).selectedVersions;
  } catch {
    return false;
  }
  if (!Array.isArray(selected) || selected.length === 0) return false;
  for (const item of selected) {
    const versionUid =
      item && typeof item === "object" && !Array.isArray(item)
        ? (item as Record<string, unknown>).resourceUid
        : undefined;
    if (typeof versionUid !== "string") return false;
    const versionRows = await sql.query(
      `SELECT confirmed_spec_json, observed_json FROM tf_v1_resources
       WHERE uid = ? AND principal = ? AND form_url = ?
         AND deleted_at IS NULL AND confirmed_generation IS NOT NULL AND phase <> 'deleting'
       LIMIT 2`,
      [versionUid, principal, V1_WORKER_VERSION_FORM_URL],
    );
    if (versionRows.length !== 1) return false;
    try {
      const versionSpec = JSON.parse(String(versionRows[0]?.confirmed_spec_json)) as Record<
        string,
        unknown
      >;
      const versionObserved = JSON.parse(String(versionRows[0]?.observed_json)) as Record<
        string,
        unknown
      >;
      const handlers = versionSpec.handlers;
      if (
        versionObserved.ready !== true ||
        !Array.isArray(handlers) ||
        !handlers.includes("queue")
      ) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

/** Unmounted internal manager; public support waits for native Queue transport. */
export function createQueueConsumerForm(options: {
  readonly sql: Sql;
  readonly targetKey: string;
  readonly capability?: V2QueueConsumerCapability;
  readonly ledgerMode?: "v1" | "v2";
  readonly backendId?: string;
}): V2Form {
  const {
    sql,
    targetKey,
    capability,
    ledgerMode = "v2",
    backendId = ledgerMode === "v1" ? V1_QUEUE_CONSUMER_BACKEND_ID : V2_QUEUE_CONSUMER_BACKEND_ID,
  } = options;
  const v1 = ledgerMode === "v1";
  const queueCustody = createQueueCustody({ sql });
  if (!sql || typeof targetKey !== "string" || !targetKey || (!v1 && !capability))
    throw new TypeError("QueueConsumer SQL, target, and capability are required");
  if (typeof backendId !== "string" || !backendId)
    throw new TypeError("QueueConsumer backendId is required");
  const formUrl = v1 ? V1_QUEUE_CONSUMER_FORM_URL : QUEUE_CONSUMER_FORM_URL;
  const claimSql = v1 ? V1_QUEUE_CLAIM_SQL : V2_QUEUE_CLAIM_SQL;
  const claimParams = v1 ? v1QueueClaimParams : v2QueueClaimParams;
  const ownsClaim = v1 ? ownsV1QueueClaim : ownsV2QueueClaim;
  const queueIdFor = v1 ? v1QueueId : v2QueueId;

  async function run(execution: V2Execution): Promise<V2BackendResult> {
    if (
      execution.form !== formUrl ||
      execution.backendId !== backendId ||
      execution.targetKey !== targetKey
    )
      return UNKNOWN;
    const claim = snapshotV2QueueClaim(execution, ledgerMode);
    const spec = parseQueueConsumerSpec(execution.spec);
    const queueId = queueIdFor(spec.queue.resourceUid);
    if (!(await ownsClaim(sql, claim))) return UNKNOWN;

    let serving: Extract<V2WorkerCurrentServingResolution, { kind: "ready" }> | null = null;
    let queue: QueueTarget | null = null;
    let dlq: QueueTarget | null = null;
    if (execution.action !== "delete") {
      queue = v1
        ? await settledV1Queue(sql, execution, spec.queue.resourceUid)
        : await settledQueue(sql, execution, spec.queue.resourceUid);
      dlq = spec.deadLetterQueue
        ? v1
          ? await settledV1Queue(sql, execution, spec.deadLetterQueue.resourceUid)
          : await settledQueue(sql, execution, spec.deadLetterQueue.resourceUid)
        : null;
      if (!queue || (spec.deadLetterQueue && !dlq)) return UNKNOWN;
      if (capability) {
        const result = await capability.observeCurrentServing({
          workerUid: spec.worker.resourceUid,
          principal: execution.principal,
          space: execution.space,
          targetKey: execution.targetKey,
        });
        if (result.kind !== "ready") return UNKNOWN;
        const snapshot = result.snapshot;
        if (
          snapshot.worker.uid !== spec.worker.resourceUid ||
          snapshot.worker.principal !== execution.principal ||
          snapshot.worker.space !== execution.space ||
          !snapshot.deployment ||
          snapshot.deployment.versions.length === 0 ||
          snapshot.deployment.versions.some(
            (version) => !version.spec.handlers.includes("queue"),
          ) ||
          !(await result.stillCurrent())
        )
          return UNKNOWN;
        serving = result;
      } else if (
        !(await hasV1ScheduledQueueWorker(sql, execution.principal, spec.worker.resourceUid))
      ) {
        return UNKNOWN;
      }
    }
    if (!(await ownsClaim(sql, claim))) return UNKNOWN;

    if (execution.action !== "create") {
      const refunded = await cancelV2QueueConsumerBatchesBeforeSend(sql, claim);
      if (refunded > 0) return { kind: "continue" };
    }

    const row = await currentCustody(sql, queueId);
    if (execution.action === "create") {
      if (!row || row.state === "tombstone") {
        const nextGeneration = row ? row.generation + 1 : 1;
        if (!Number.isSafeInteger(nextGeneration)) return UNKNOWN;
        const params = policyParams(spec, dlq);
        const write = row
          ? await sql.run(
              `UPDATE queue_consumer_custody SET consumer_id = ?, generation = ?, state = 'active',
                 max_retries = ?, retry_delay_seconds = ?, dead_letter_queue_id = ?,
                 dead_letter_delivery_delay_seconds = ?, dead_letter_retention_seconds = ?,
                 retirement_started_at_ms = NULL
               WHERE queue_id = ? AND consumer_id = ? AND generation = ? AND state = 'tombstone'
                 AND NOT EXISTS (SELECT 1 FROM selfhost_queue_messages WHERE queue_id = ? AND lease_token IS NOT NULL)
                 AND NOT EXISTS (SELECT 1 FROM queue_v2_batch_executions execution
                   WHERE execution.consumer_uid = ?
                     AND execution.state IN ('reserved','registered','send_authorized'))
                 AND ${claimSql}`,
              [
                execution.resourceUid,
                nextGeneration,
                ...params,
                queueId,
                row.consumer_id,
                row.generation,
                queueId,
                execution.resourceUid,
                ...claimParams(claim),
              ],
            )
          : await sql.run(
              `INSERT INTO queue_consumer_custody
                 (queue_id,consumer_id,generation,state,max_retries,retry_delay_seconds,
                  dead_letter_queue_id,dead_letter_delivery_delay_seconds,dead_letter_retention_seconds)
               SELECT ?, ?, 1, 'active', ?, ?, ?, ?, ?
               WHERE ${claimSql}
                 AND NOT EXISTS (SELECT 1 FROM queue_consumer_custody WHERE queue_id = ?)
                 AND NOT EXISTS (SELECT 1 FROM selfhost_queue_messages WHERE queue_id = ? AND lease_token IS NOT NULL)`,
              [queueId, execution.resourceUid, ...params, ...claimParams(claim), queueId, queueId],
            );
        if (write.changes !== 1) return UNKNOWN;
      } else if (
        row.state !== "active" ||
        row.consumer_id !== execution.resourceUid ||
        !samePolicy(row, spec, dlq)
      ) {
        return UNKNOWN;
      }
    } else {
      if (!row || row.consumer_id !== execution.resourceUid) {
        if (execution.action !== "delete") return UNKNOWN;
        const lingering = await sql.query(
          `SELECT 1 AS busy
           WHERE EXISTS (
             SELECT 1 FROM queue_v2_batch_executions execution
             WHERE execution.consumer_uid = ?
               AND execution.state IN ('reserved', 'registered', 'send_authorized')
           )
           OR EXISTS (
             SELECT 1 FROM selfhost_queue_messages
             WHERE queue_id = ? AND lease_consumer_id = ? AND lease_token IS NOT NULL
           )
           OR NOT (${claimSql})`,
          [execution.resourceUid, queueId, execution.resourceUid, ...claimParams(claim)],
        );
        if (lingering.length > 0 || !(await ownsClaim(sql, claim))) return UNKNOWN;
        return { kind: "complete", observed: { consumerAttached: false }, output: {} };
      }
      if (execution.action === "update" && row.state === "active" && samePolicy(row, spec, dlq)) {
        // A same-spec PUT is a new Host generation but has no new custody policy.
      } else if (row.state === "tombstone") {
        if (execution.action !== "delete") return UNKNOWN;
      } else {
        if (row.state === "active") {
          const begun = await sql.run(
            `UPDATE queue_consumer_custody SET state = 'retiring', retirement_started_at_ms = ?
             WHERE queue_id = ? AND consumer_id = ? AND generation = ? AND state = 'active'
               AND ${claimSql}`,
            [Date.now(), queueId, row.consumer_id, row.generation, ...claimParams(claim)],
          );
          if (begun.changes !== 1) return UNKNOWN;
        }
        // Retiring generations cannot enter the normal claim loop. Reap only
        // their expired exact leases under this accepted Operation's SQL
        // lease; a send-authorized handler remains untouched until its native
        // terminal/physical-absence receipt retires the execution.
        try {
          await queueCustody.reapRetiredV2({
            queueId,
            consumerId: row.consumer_id,
            generation: row.generation,
            limit: 32,
            operationClaim: claim,
          });
        } catch {
          return UNKNOWN;
        }
        const replacementGeneration = row.generation + 1;
        if (!Number.isSafeInteger(replacementGeneration)) return UNKNOWN;
        const replacement = execution.action === "update";
        const write = await sql.run(
          replacement
            ? `UPDATE queue_consumer_custody
               SET consumer_id = ?, generation = ?, state = 'active',
                   max_retries = ?, retry_delay_seconds = ?, dead_letter_queue_id = ?,
                   dead_letter_delivery_delay_seconds = ?, dead_letter_retention_seconds = ?,
                   retirement_started_at_ms = NULL
               WHERE queue_id = ? AND consumer_id = ? AND generation = ? AND state = 'retiring'
                 AND NOT EXISTS (SELECT 1 FROM selfhost_queue_messages
                   WHERE queue_id = ? AND lease_consumer_id = ? AND lease_generation = ? AND lease_token IS NOT NULL)
                AND NOT EXISTS (SELECT 1 FROM queue_custody_transfer_notices
                   WHERE source_queue_id = ? AND source_consumer_id = ? AND source_generation = ?)
                 AND NOT EXISTS (SELECT 1 FROM queue_v2_batch_executions execution
                   WHERE execution.consumer_uid = ?
                     AND execution.state IN ('reserved','registered','send_authorized'))
                 AND ${claimSql}`
            : `UPDATE queue_consumer_custody SET state = 'tombstone', retirement_started_at_ms = NULL
               WHERE queue_id = ? AND consumer_id = ? AND generation = ? AND state = 'retiring'
                 AND NOT EXISTS (SELECT 1 FROM selfhost_queue_messages
                   WHERE queue_id = ? AND lease_consumer_id = ? AND lease_generation = ? AND lease_token IS NOT NULL)
                AND NOT EXISTS (SELECT 1 FROM queue_custody_transfer_notices
                   WHERE source_queue_id = ? AND source_consumer_id = ? AND source_generation = ?)
                 AND NOT EXISTS (SELECT 1 FROM queue_v2_batch_executions execution
                   WHERE execution.consumer_uid = ?
                     AND execution.state IN ('reserved','registered','send_authorized'))
                 AND ${claimSql}`,
          replacement
            ? [
                execution.resourceUid,
                replacementGeneration,
                ...policyParams(spec, dlq),
                queueId,
                row.consumer_id,
                row.generation,
                queueId,
                row.consumer_id,
                row.generation,
                queueId,
                row.consumer_id,
                row.generation,
                execution.resourceUid,
                ...claimParams(claim),
              ]
            : [
                queueId,
                row.consumer_id,
                row.generation,
                queueId,
                row.consumer_id,
                row.generation,
                queueId,
                row.consumer_id,
                row.generation,
                execution.resourceUid,
                ...claimParams(claim),
              ],
        );
        if (write.changes !== 1) {
          if (!(await ownsClaim(sql, claim))) return UNKNOWN;
          return { kind: "continue" };
        }
      }
    }
    const final = await currentCustody(sql, queueId);
    if (!(await ownsClaim(sql, claim)) || (serving && !(await serving.stillCurrent())))
      return UNKNOWN;
    if (
      v1 &&
      !capability &&
      execution.action !== "delete" &&
      !(await hasV1ScheduledQueueWorker(sql, execution.principal, spec.worker.resourceUid))
    ) {
      return UNKNOWN;
    }
    const attached = execution.action !== "delete";
    if (
      !final ||
      final.consumer_id !== execution.resourceUid ||
      (attached && (final.state !== "active" || !samePolicy(final, spec, dlq))) ||
      (!attached && final.state !== "tombstone")
    )
      return UNKNOWN;
    return {
      kind: "complete",
      observed: attached
        ? { queueExists: true, workerExists: true, consumerAttached: true }
        : { consumerAttached: false },
      output: {},
    };
  }

  return {
    validateCreate(spec) {
      parseQueueConsumerSpec(spec);
    },
    validateUpdate(previous, spec) {
      validateQueueConsumerUpdate(previous, spec);
    },
    references(spec) {
      return queueConsumerReferences(parseQueueConsumerSpec(spec));
    },
    ...(capability
      ? {
          prepareAdmission(input) {
            return prepareV2QueueConsumerAdmission({
              capability,
              principal: input.principal,
              space: input.space,
              targetKey,
              spec: input.spec,
            });
          },
        }
      : {}),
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

/** Live observer for QueueConsumer/1.0.0/ on the v1 ledger. */
export async function observeV1QueueConsumer(
  sql: Sql,
  identity: {
    readonly principal: string;
    readonly space: string;
    readonly resourceUid: string;
    readonly targetKey: string;
    readonly backendId: string;
  },
  specInput: JsonObject,
): Promise<{
  readonly queueExists: boolean;
  readonly workerExists: boolean;
  readonly consumerAttached: boolean;
}> {
  if (identity.space !== identity.principal.replace(/^org:/u, "")) {
    return { queueExists: false, workerExists: false, consumerAttached: false };
  }
  const spec = parseQueueConsumerSpec(specInput);
  const [queueRows, workerRows, custody] = await Promise.all([
    sql.query(
      `SELECT observed_json FROM tf_v1_resources
       WHERE uid = ? AND principal = ? AND form_url = ?
         AND deleted_at IS NULL AND confirmed_generation IS NOT NULL
       LIMIT 1`,
      [spec.queue.resourceUid, identity.principal, V1_QUEUE_FORM_URL],
    ),
    sql.query(
      `SELECT uid FROM tf_v1_resources
       WHERE uid = ? AND principal = ? AND form_url = ?
         AND deleted_at IS NULL AND confirmed_generation IS NOT NULL
       LIMIT 1`,
      [spec.worker.resourceUid, identity.principal, V1_MODULE_WORKER_FORM_URL],
    ),
    currentCustody(sql, v1QueueId(spec.queue.resourceUid)),
  ]);
  let queueExists = false;
  if (queueRows.length === 1) {
    try {
      queueExists = JSON.parse(String(queueRows[0]?.observed_json)).queueExists === true;
    } catch {
      queueExists = false;
    }
  }
  const workerExists = workerRows.length === 1;
  const consumerAttached =
    custody !== null && custody.consumer_id === identity.resourceUid && custody.state === "active";
  return { queueExists, workerExists, consumerAttached };
}
