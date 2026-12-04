import { canonicalJson } from "../../json.ts";
import type { Sql } from "../../ports.ts";
import {
  V2_QUEUE_CLAIM_SQL,
  type V2QueueOperationClaim,
  v2QueueOperationClaimParams,
} from "../../queue-v2-operation-claim.ts";
import type { V2Execution } from "../types.ts";

export const V1_QUEUE_FORM_URL = "https://edge.forms.takoform.com/forms/AtLeastOnceQueue/1.0.0/";
const DB_NOW_MS =
  "(CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER))";

export { V2_QUEUE_CLAIM_SQL } from "../../queue-v2-operation-claim.ts";

export interface V2QueueClaim extends V2QueueOperationClaim {
  readonly action: V2Execution["action"];
}

export function snapshotV2QueueClaim(execution: V2Execution): V2QueueClaim {
  return {
    operationId: execution.operationId,
    leaseToken: execution.leaseToken,
    resourceUid: execution.resourceUid,
    principal: execution.principal,
    form: execution.form,
    space: execution.space,
    name: execution.name,
    backendId: execution.backendId,
    targetKey: execution.targetKey,
    backendKey: execution.backendKey,
    action: execution.action,
    generation: execution.generation,
    specJson: canonicalJson(execution.spec),
  };
}

export const v2QueueClaimParams: (claim: V2QueueClaim) => (string | number)[] =
  v2QueueOperationClaimParams;

/** Predicate for the v1 ledger; v1 Operations stay pending after dispatch. */
export const V1_QUEUE_CLAIM_SQL = `EXISTS (
  SELECT 1 FROM tf_v1_operations op
  JOIN tf_v1_resources resource ON resource.uid = op.resource_uid
  WHERE op.id = ? AND op.lease_token = ? AND op.resource_uid = ?
    AND op.principal = ? AND op.backend_key = ? AND op.action = ?
    AND op.generation = ? AND op.accepted_spec_json = ?
    AND op.status = 'pending' AND op.dispatch_possible = 1
    AND op.lease_until_ms > ${DB_NOW_MS}
    AND resource.uid = ? AND resource.principal = ? AND resource.form_url = ?
    AND resource.name = ? AND resource.generation = op.generation
    AND resource.spec_json = op.accepted_spec_json
    AND resource.last_operation = op.id AND resource.busy_operation = op.id
    AND resource.backend_id = ? AND resource.target_key = resource.uid
    AND resource.deleted_at IS NULL
)`;

export function v1QueueClaimParams(claim: V2QueueClaim): (string | number)[] {
  return [
    claim.operationId,
    claim.leaseToken,
    claim.resourceUid,
    claim.principal,
    claim.backendKey,
    claim.action,
    claim.generation,
    claim.specJson,
    claim.resourceUid,
    claim.principal,
    claim.form,
    claim.name,
    JSON.stringify(["v2", claim.backendId, claim.targetKey]),
  ];
}

export async function ownsV2QueueClaim(sql: Sql, claim: V2QueueClaim): Promise<boolean> {
  const rows = await sql.query(`SELECT 1 WHERE ${V2_QUEUE_CLAIM_SQL}`, v2QueueClaimParams(claim));
  return rows.length === 1;
}

/** Space is derived from principal in v1, so reject mismatched v2 contexts first. */
export async function ownsV1QueueClaim(sql: Sql, claim: V2QueueClaim): Promise<boolean> {
  if (claim.space !== claim.principal.replace(/^org:/u, "") || claim.form !== V1_QUEUE_FORM_URL)
    return false;
  const rows = await sql.query(`SELECT 1 WHERE ${V1_QUEUE_CLAIM_SQL}`, v1QueueClaimParams(claim));
  return rows.length === 1;
}
