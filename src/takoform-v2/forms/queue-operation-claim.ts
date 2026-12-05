import { canonicalJson } from "../../json.ts";
import type { Sql } from "../../ports.ts";
import {
  V1_QUEUE_OPERATION_CLAIM_SQL,
  V2_QUEUE_CLAIM_SQL,
  type V2QueueOperationClaim,
  v1QueueOperationClaimParams,
  v2QueueOperationClaimParams,
} from "../../queue-v2-operation-claim.ts";
import type { V2Execution } from "../types.ts";

export const V1_QUEUE_FORM_URL = "https://edge.forms.takoform.com/forms/AtLeastOnceQueue/1.0.0/";
export const V1_QUEUE_CONSUMER_FORM_URL =
  "https://edge.forms.takoform.com/forms/QueueConsumer/1.0.0/";

export { V2_QUEUE_CLAIM_SQL } from "../../queue-v2-operation-claim.ts";

export interface V2QueueClaim extends V2QueueOperationClaim {
  readonly action: V2Execution["action"];
}

export function snapshotV2QueueClaim(
  execution: V2Execution,
  ledgerMode?: "v1" | "v2",
): V2QueueClaim {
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
    rawSpecJson: JSON.stringify(execution.spec),
    ...(ledgerMode === undefined ? {} : { ledgerMode }),
  };
}

export const v2QueueClaimParams: (claim: V2QueueClaim) => (string | number)[] =
  v2QueueOperationClaimParams;

/** Predicate for the v1 ledger; v1 Operations stay pending after dispatch. */
export const V1_QUEUE_CLAIM_SQL = V1_QUEUE_OPERATION_CLAIM_SQL;

export const v1QueueClaimParams: (claim: V2QueueClaim) => (string | number)[] =
  v1QueueOperationClaimParams;

export async function ownsV2QueueClaim(sql: Sql, claim: V2QueueClaim): Promise<boolean> {
  const rows = await sql.query(`SELECT 1 WHERE ${V2_QUEUE_CLAIM_SQL}`, v2QueueClaimParams(claim));
  return rows.length === 1;
}

/** Space is derived from principal in v1, so reject mismatched v2 contexts first. */
export async function ownsV1QueueClaim(sql: Sql, claim: V2QueueClaim): Promise<boolean> {
  if (
    claim.space !== claim.principal.replace(/^org:/u, "") ||
    (claim.form !== V1_QUEUE_FORM_URL && claim.form !== V1_QUEUE_CONSUMER_FORM_URL)
  )
    return false;
  const rows = await sql.query(`SELECT 1 WHERE ${V1_QUEUE_CLAIM_SQL}`, v1QueueClaimParams(claim));
  return rows.length === 1;
}
