import type { Principal } from "../core/access.ts";
import type { Operation, Resource } from "../core/model.ts";
import { Problem } from "../core/problem.ts";
import { amount } from "../settlement/money.ts";

import { get, put, type Transaction } from "../storage/transaction.ts";
import {
  type BillingLedger,
  checkoutState,
  finishMeasurement,
  releaseReservation,
  runtimeAvailable,
} from "./ledger.ts";
import { walletStatus } from "./wallet.ts";
import { split } from "./fraction.ts";

export type RuntimeAccounting = {
  currency?: "USD" | "JPY";
  ledger: BillingLedger;
  priceVersion: string;
  appFor: (organization: string, resource: Resource) => string;
};
import { ATTRIBUTION, type Attribution } from "./attribution.ts";
function toMoneyParts(value: string): { micros: number; submicros: number } {
  const n = amount(value);
  return split(n);
}

// Optional commercial policy. The Host's Core and Settlement remain usable independently.
export function* reserveAction(
  accounting: RuntimeAccounting,
  p: Principal,
  r: Resource,
  op: Operation,
): Transaction<void> {
  if (accounting.currency === "JPY" && op.action !== "delete") {
    if (!(yield* runtimeAvailable(op.createdAt, accounting.priceVersion)))
      throw new Problem(409, "billing-limit");
    const current = yield* checkoutState(op.createdAt);
    const base = current.consent?.monthlyBaseMicros;
    if (current.consent?.currency !== "JPY" || base === undefined)
      throw new Problem(409, "billing-conflict");
    const wallet = yield* walletStatus(base, op.createdAt, p.organization);
    if (wallet.suspended || wallet.availableMicros <= 0) throw new Problem(409, "billing-limit");
  }
  if (!op.settlement) {
    if (
      accounting.currency !== "JPY" &&
      op.action !== "delete" &&
      r.settlement?.allowanceId &&
      !(yield* runtimeAvailable(op.createdAt, accounting.priceVersion))
    ) {
      throw new Problem(409, "billing-limit");
    }
    return;
  }
  const charge = op.settlement;
  if (accounting.currency === "JPY") {
    const allowance = yield* get<{ asset: string }>("allowance", charge.allowanceId);
    if (allowance?.asset !== "JPY") throw new Problem(409, "billing-conflict");
  }
  const held = toMoneyParts(charge.holdAmount);
  yield* accounting.ledger.reserveTransaction(p, p.organization, {
    id: op.id,
    service: "runtime",
    meter: "resource",
    at: op.createdAt,
    priceVersion: accounting.priceVersion,
    amountMicros: held.micros,
    ...(held.submicros ? { amountSubmicros: held.submicros } : {}),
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
  const settled = toMoneyParts(op.settlement.holdAmount);
  yield* finishMeasurement(op.id, settled.micros, at, settled.submicros);
}
