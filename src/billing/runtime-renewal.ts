import { canonical } from "../core/json.ts";
import { Problem } from "../core/problem.ts";
import type { Allowance } from "../settlement/model.ts";
import { amount, decimal, MAX_CAP } from "../settlement/money.ts";
import { get, put, type Transaction } from "../storage/transaction.ts";
import type { CheckoutOptions, CheckoutOrder } from "./checkout.ts";
import type { CheckoutTerms } from "./rates.ts";
import { atoms } from "./fraction.ts";

export const BINDING = "billing-runtime-grant";
export const MONTHLY_USAGE = "monthly-usage-v1" as const;
type Terms = NonNullable<CheckoutTerms["runtimeAllowance"]>;
export type Replenishment = {
  allowanceId: string;
  periodStart: string;
  previousMaximum: string;
  addAmount: string;
  maximumAmount: string;
};
export type RenewalStatus = {
  policy: typeof MONTHLY_USAGE;
  replenishedAmount: string;
};
type Monthly = {
  periodStart: string;
  earlier: string;
  current: string;
  replenishedAmount: string;
};
export type Grant = { orderId: string; allowanceId: string; monthly?: Monthly };
function conflict(): never {
  throw new Problem(409, "billing-conflict");
}
function money(text: string) {
  if (typeof text !== "string" || !/^(?:0|[1-9][0-9]{0,25})(?:\.[0-9]{0,7}[1-9])?$/.test(text))
    conflict();
  const n = amount(text);
  if (n > MAX_CAP) conflict();
  return n;
}
function checked(state: Monthly) {
  if (
    !state ||
    typeof state.periodStart !== "string" ||
    state.periodStart.length !== 24 ||
    !Number.isFinite(Date.parse(state.periodStart)) ||
    new Date(state.periodStart).toISOString() !== state.periodStart
  )
    conflict();
  const earlier = money(state.earlier),
    current = money(state.current),
    restored = money(state.replenishedAmount);
  if (restored > earlier || earlier + current > MAX_CAP) conflict();
  return { earlier, current, restored };
}
function roll(state: Monthly, periodStart: string) {
  const { earlier, current } = checked(state);
  if (periodStart > state.periodStart) {
    state.periodStart = periodStart;
    state.earlier = decimal(earlier + current);
    state.current = "0";
  }
}
export function initialCycle(start: string): Monthly {
  return { periodStart: start, earlier: "0", current: "0", replenishedAmount: "0" };
}
// Advance only for a finalized attributed runtime charge. The JPY wallet
// consumes funds in the same transaction; USD collection may happen later.
// Keep delayed work in its original period even after a later month opens.
export function* postRuntimeCharge(
  id: string,
  period: string,
  micros: number,
  submicros = 0,
): Transaction<void> {
  const binding = yield* get<Grant>(BINDING, "current");
  if (!binding?.monthly || binding.allowanceId !== id) return;
  const state = binding.monthly;
  roll(state, period);
  const k = period < state.periodStart ? "earlier" : "current";
  state[k] = decimal(money(state[k]) + atoms(micros, submicros));
  checked(state);
  yield* put(BINDING, "current", binding);
}
export function* renewalStatus(): Transaction<RenewalStatus | undefined> {
  const grant = yield* get<Grant>(BINDING, "current");
  if (!grant?.monthly) return undefined;
  checked(grant.monthly);
  return { policy: MONTHLY_USAGE, replenishedAmount: grant.monthly.replenishedAmount };
}
// The immutable order supplies the initial ceiling. Only local, confirmed
// increases on this binding may augment it. An external /fund cannot
// silently expand an approval used by automatic serving or Direct Login.
export function matchesRuntimeCeiling(grant: Grant, terms: Terms, a: Allowance) {
  if (!grant.monthly) return !terms.renewal && a.maxAmount === terms.maximumAmount;
  if (
    terms.renewal !== MONTHLY_USAGE ||
    (terms.asset !== "JPY" && terms.asset !== "USD") ||
    a.asset !== terms.asset ||
    a.id !== grant.allowanceId ||
    a.method !== terms.method ||
    a.billingModel !== "postpaid" ||
    a.windowSeconds !== null ||
    a.windowExpiresAt !== null
  )
    return false;
  const { earlier, current, restored } = checked(grant.monthly);
  const max = money(terms.maximumAmount) + restored;
  return (
    max <= MAX_CAP &&
    a.maxAmount === decimal(max) &&
    money(a.chargedAmount) === earlier + current &&
    money(a.heldAmount) + money(a.availableAmount) + earlier + current === max
  );
}

// Only the issuer's clock and an authorized current billing period can call this.
// One Store transaction covers both the Settlement replay and the new ceiling.
export function* replenishRuntime(
  runtime: CheckoutOptions["runtime"],
  order: CheckoutOrder,
  periodStart: string,
  now: string,
  managementActive: boolean,
): Transaction<boolean> {
  const terms = order.terms.runtimeAllowance;
  if (!terms?.renewal) return true;
  if (
    terms.asset === "USD" &&
    (!("collectionMode" in order.terms) ||
      order.terms.collectionMode !== "threshold-v1" ||
      order.consent.currency !== "USD" ||
      !("monthlyBaseMicros" in order.terms) ||
      !Number.isSafeInteger(order.terms.monthlyBaseMicros) ||
      order.terms.monthlyBaseMicros <= 0 ||
      order.consent.monthlyBaseMicros !== order.terms.monthlyBaseMicros ||
      order.consent.maximumMicros <= order.terms.monthlyBaseMicros ||
      money(terms.maximumAmount) !==
        atoms(order.consent.maximumMicros - order.terms.monthlyBaseMicros))
  )
    conflict();
  const grant = yield* get<Grant>(BINDING, "current");
  if (
    terms.renewal !== MONTHLY_USAGE ||
    !grant?.monthly ||
    grant.orderId !== order.id ||
    periodStart < grant.monthly.periodStart
  )
    conflict();
  const link = yield* get<{ allowanceId: string }>(BINDING, "order." + order.id);
  if (!link || link.allowanceId !== grant.allowanceId) conflict();
  const a = yield* get<Allowance>("allowance", grant.allowanceId);
  if (!a || !matchesRuntimeCeiling(grant, terms, a)) conflict();
  const state = grant.monthly;
  const advanced = periodStart !== state.periodStart;
  roll(state, periodStart);
  if (advanced) yield* put(BINDING, "current", grant);
  const { earlier, restored } = checked(state);
  const add = earlier - restored;
  const blockedAtRenewal =
    advanced && !managementActive && (a.status !== "active" || money(a.availableAmount) === 0n);
  const defer = () => {
    // Avoid billing a new runtime-only month with no usable headroom
    // if its agreed replenishment cannot be confirmed.
    if (blockedAtRenewal) throw new Problem(409, "runtime-renewal-unavailable");
    return false;
  };
  // An unresolved old hold can consume the entire ceiling. It is neither
  // settled spend nor a reason to debit another unusable runtime-only month.
  if (add === 0n) return blockedAtRenewal ? defer() : true;
  if (
    !runtime?.replenishmentConfirmed ||
    runtime.method !== terms.method ||
    (a.status !== "active" && a.status !== "exhausted") ||
    a.nextAction !== null ||
    (yield* get("settlement_funding_active", a.id))
  )
    return defer();
  const method = runtime.domain.methods.find((m) => m.method === a.method && m.asset === a.asset);
  if (
    !method?.supportsTopUp ||
    !method.autonomous ||
    !method.supportsStanding ||
    method.billingModel !== "postpaid" ||
    runtime.domain.config.taxMode !== order.consent.taxMode
  )
    return defer();
  // Never round up or exceed a method limit. Small amounts accumulate
  // until another finalized prior period supplies the exact minimum increment.
  if (add < amount(method.minAmount)) return blockedAtRenewal ? defer() : true;
  const next = money(a.maxAmount) + add;
  if (
    next > MAX_CAP ||
    add > amount(method.maxAmount) ||
    money(a.availableAmount) + add > amount(method.maxAmount) ||
    add > money(terms.maximumAmount)
  )
    return defer();
  const request: Replenishment = {
    allowanceId: a.id,
    periodStart,
    previousMaximum: a.maxAmount,
    addAmount: decimal(add),
    maximumAmount: decimal(next),
  };
  if (
    (yield* runtime.backingConfirmed(order.organization, structuredClone(order))) !== true ||
    (yield* runtime.replenishmentConfirmed(
      order.organization,
      structuredClone(order),
      Object.freeze({ ...request }),
    )) !== true
  )
    return defer();
  const updated = yield* runtime.domain.fund(
    true,
    "monthly." + a.id + "." + next.toString(),
    canonical({ orderId: order.id, ...request }),
    a.id,
    { addAmount: request.addAmount },
    now,
    true,
  );
  state.replenishedAmount = state.earlier;
  if (
    updated.status !== "active" ||
    updated.stoppedAt !== null ||
    updated.maxAmount !== request.maximumAmount ||
    !matchesRuntimeCeiling(grant, terms, updated)
  )
    conflict();
  yield* put(BINDING, "current", grant);
  return true;
}
