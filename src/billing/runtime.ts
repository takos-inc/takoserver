import type { Principal } from "../core/access.ts";
import type { Operation, Resource } from "../core/model.ts";
import { Problem } from "../core/problem.ts";
import { amount } from "../settlement/money.ts";

import { get, put, type Transaction } from "../storage/transaction.ts";
import {
  type BillingLedger,
  finishMeasurement,
  releaseReservation,
  runtimeAvailable,
} from "./ledger.ts";

export type RuntimeAccounting = {
  ledger: BillingLedger;
  priceVersion: string;
  appFor: (organization: string, resource: Resource) => string;
};
import { ATTRIBUTION, type Attribution } from "./attribution.ts";
function toMicros(value: string): number {
  const n = amount(value);
  if (n % 100n !== 0n || n / 100n > BigInt(Number.MAX_SAFE_INTEGER))
    throw new Problem(422, "invalid-spec");
  return Number(n / 100n);
}

// Optional commercial policy. The Host's Core and Settlement remain usable independently.
export function* reserveAction(
  accounting: RuntimeAccounting,
  p: Principal,
  r: Resource,
  op: Operation,
): Transaction<void> {
  if (!op.settlement) {
    if (
      op.action !== "delete" &&
      r.settlement?.allowanceId &&
      !(yield* runtimeAvailable(op.createdAt, accounting.priceVersion))
    ) {
      throw new Problem(409, "billing-limit");
    }
    return;
  }
  const charge = op.settlement;
  yield* accounting.ledger.reserveTransaction(p, p.organization, {
    id: op.id,
    service: "runtime",
    meter: "resource",
    at: op.createdAt,
    priceVersion: accounting.priceVersion,
    amountMicros: toMicros(charge.holdAmount),
    appId: accounting.appFor(p.organization, r),
  });
  yield* put(ATTRIBUTION, op.id, {
    allowanceId: charge.allowanceId,
    uid: r.uid,
  } satisfies Attribution);
}
export function* settleAction(op: Operation, at: string): Transaction<void> {
  if (!op.settlement) return;
  const original = yield* get<Attribution>(ATTRIBUTION, op.id);
  if (!original) return;
  if (
    original.uid !== op.resourceUid ||
    original.allowanceId !== op.settlement.allowanceId ||
    op.settlement.status === "held"
  )
    throw new Error("Invalid billing attribution");
  if (op.settlement.status === "released") {
    yield* releaseReservation(op.id);
    return;
  }
  yield* finishMeasurement(op.id, toMicros(op.settlement.holdAmount), at);
}
