import { canonical } from "../core/json.ts";
import { Problem } from "../core/problem.ts";
import type { Allowance } from "../settlement/model.ts";
import { amount, decimal, MAX_CAP } from "../settlement/money.ts";
import { get, put, type Transaction } from "../storage/transaction.ts";
import type { CheckoutOptions, CheckoutOrder } from "./checkout.ts";
import type { CheckoutTerms } from "./rates.ts";
import { atoms } from "./fraction.ts";
import type { Consent } from "./ledger.ts";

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
  retryAfter?: number;
};
export type Grant = {
  orderId: string;
  allowanceId: string;
  monthly?: Monthly;
  /** Sum of the signed raises of the monthly limit since this order. Absent before the first. */
  raisedAmount?: string;
};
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
function monthlyLimit(grant: Grant, terms: Terms) {
  return money(terms.maximumAmount) + money(grant.raisedAmount ?? "0");
}
function checked(state: Monthly) {
  if (
    !state ||
    typeof state.periodStart !== "string" ||
    state.periodStart.length !== 24 ||
    !Number.isFinite(Date.parse(state.periodStart)) ||
    new Date(state.periodStart).toISOString() !== state.periodStart ||
    (state.retryAfter !== undefined &&
      (!Number.isSafeInteger(state.retryAfter) || state.retryAfter < Date.parse(state.periodStart)))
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
    delete state.retryAfter;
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
  const delta = atoms(micros, submicros);
  const k = period < state.periodStart ? "earlier" : "current";
  state[k] = decimal(money(state[k]) + delta);
  if (k === "earlier" && delta > 0n) delete state.retryAfter;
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
  const max = monthlyLimit(grant, terms) + restored;
  return (
    max <= MAX_CAP &&
    a.maxAmount === decimal(max) &&
    money(a.chargedAmount) === earlier + current &&
    money(a.heldAmount) + money(a.availableAmount) + earlier + current === max
  );
}

function* loadTarget(order: CheckoutOrder, periodStart: string) {
  const terms = order.terms.runtimeAllowance;
  if (!terms?.renewal) return null;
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
  const link = yield* get<{ allowanceId: string }>(BINDING, `order.${order.id}`);
  if (!link || link.allowanceId !== grant.allowanceId) conflict();
  const a = yield* get<Allowance>("allowance", grant.allowanceId);
  if (!a || !matchesRuntimeCeiling(grant, terms, a)) conflict();
  const state = grant.monthly;
  const { earlier: rawEarlier, current: rawCurrent, restored } = checked(state);
  const advanced = periodStart !== state.periodStart;
  const earlier = periodStart > state.periodStart ? rawEarlier + rawCurrent : rawEarlier;
  const add = earlier - restored;
  return { terms, grant, a, state, advanced, add };
}

function* evaluateEligibility(
  runtime: CheckoutOptions["runtime"],
  order: CheckoutOrder,
  periodStart: string,
  a: Allowance,
  add: bigint,
  most: bigint,
): Transaction<"unavailable" | "below-minimum" | { request: Replenishment; next: bigint }> {
  if (
    !runtime?.replenishmentConfirmed ||
    runtime.method !== a.method ||
    (a.status !== "active" && a.status !== "exhausted") ||
    a.nextAction !== null ||
    (yield* get("settlement_funding_active", a.id))
  )
    return "unavailable";
  const method = runtime.domain.methods.find((m) => m.method === a.method && m.asset === a.asset);
  if (
    !method?.supportsTopUp ||
    !method.autonomous ||
    !method.supportsStanding ||
    method.billingModel !== "postpaid" ||
    runtime.domain.config.taxMode !== order.consent.taxMode
  )
    return "unavailable";
  // Never round up or exceed a method limit. Small amounts accumulate
  // until another finalized prior period supplies the exact minimum increment.
  if (add < amount(method.minAmount)) return "below-minimum";
  const next = money(a.maxAmount) + add;
  if (
    next > MAX_CAP ||
    add > amount(method.maxAmount) ||
    money(a.availableAmount) + add > amount(method.maxAmount) ||
    add > most
  )
    return "unavailable";
  return {
    next,
    request: {
      allowanceId: a.id,
      periodStart,
      previousMaximum: a.maxAmount,
      addAmount: decimal(add),
      maximumAmount: decimal(next),
    },
  };
}

function* confirmed(
  runtime: CheckoutOptions["runtime"],
  order: CheckoutOrder,
  request: Replenishment,
  paymentMethodId = order.consent.paymentMethodId,
): Transaction<boolean> {
  return (
    !!runtime?.replenishmentConfirmed &&
    (yield* runtime.backingConfirmed(
      order.organization,
      structuredClone(order),
      paymentMethodId,
    )) === true &&
    (yield* runtime.replenishmentConfirmed(
      order.organization,
      structuredClone(order),
      Object.freeze({ ...request }),
      paymentMethodId,
    )) === true
  );
}

// Read-only pre-check before charging a new USD renewal period. Blocks a
// runtime-only renewal when no headroom remains and replenishment cannot run.
export function* canRenewRuntime(
  runtime: CheckoutOptions["runtime"],
  order: CheckoutOrder,
  periodStart: string,
  managementActive: boolean,
  effectivePaymentMethodId?: string,
): Transaction<boolean> {
  const target = yield* loadTarget(order, periodStart);
  if (!target) return true;
  const blockedAtRenewal =
    target.advanced &&
    !managementActive &&
    (target.a.status !== "active" || money(target.a.availableAmount) === 0n);
  if (!blockedAtRenewal) return true;
  if (target.add === 0n) return false;
  const eligible = yield* evaluateEligibility(
    runtime,
    order,
    periodStart,
    target.a,
    target.add,
    monthlyLimit(target.grant, target.terms),
  );
  if (typeof eligible === "string") return false;
  return yield* confirmed(runtime, order, eligible.request, effectivePaymentMethodId);
}

// Read-only check for deferred or late-arriving runtime replenishment in a
// funded threshold-v1 period. Sub-minimum carryovers intentionally wait.
export function* pendingRuntimeReplenishment(
  runtime: CheckoutOptions["runtime"],
  order: CheckoutOrder,
  periodStart: string,
): Transaction<{ retryAfter?: number } | null> {
  const target = yield* loadTarget(order, periodStart);
  if (!target || target.add === 0n) return null;
  const eligible = yield* evaluateEligibility(
    runtime,
    order,
    periodStart,
    target.a,
    target.add,
    monthlyLimit(target.grant, target.terms),
  );
  if (eligible === "below-minimum") return null;
  return target.state.retryAfter !== undefined ? { retryAfter: target.state.retryAfter } : {};
}

// Only the issuer's clock and an authorized current billing period can call this.
// One Store transaction covers both the Settlement replay and the new ceiling.
export function* replenishRuntime(
  runtime: CheckoutOptions["runtime"],
  order: CheckoutOrder,
  periodStart: string,
  now: string,
  managementActive: boolean,
  options?: { allowDeferral?: boolean; retryAfter?: number; paymentMethodId?: string },
): Transaction<boolean> {
  const target = yield* loadTarget(order, periodStart);
  if (!target) return true;
  const { terms, grant, a, state, advanced, add } = target;
  roll(state, periodStart);
  if (advanced) yield* put(BINDING, "current", grant);
  const blockedAtRenewal =
    !options?.allowDeferral &&
    advanced &&
    !managementActive &&
    (a.status !== "active" || money(a.availableAmount) === 0n);
  function* defer(): Transaction<boolean> {
    // Avoid billing a new runtime-only month with no usable headroom
    // if its agreed replenishment cannot be confirmed.
    if (blockedAtRenewal) throw new Problem(409, "runtime-renewal-unavailable");
    if (options?.retryAfter !== undefined) {
      state.retryAfter = options.retryAfter;
      checked(state);
      yield* put(BINDING, "current", grant);
    }
    return false;
  }
  function* completeNoOp(): Transaction<boolean> {
    if (state.retryAfter !== undefined) {
      delete state.retryAfter;
      yield* put(BINDING, "current", grant);
    }
    return true;
  }
  // An unresolved old hold can consume the entire ceiling. It is neither
  // settled spend nor a reason to debit another unusable runtime-only month.
  if (add === 0n) return blockedAtRenewal ? yield* defer() : yield* completeNoOp();
  const limit = monthlyLimit(grant, terms);
  const eligible = yield* evaluateEligibility(runtime, order, periodStart, a, add, limit);
  if (eligible === "unavailable") return yield* defer();
  if (eligible === "below-minimum")
    return blockedAtRenewal ? yield* defer() : yield* completeNoOp();
  const { request, next } = eligible;
  if (!runtime || !(yield* confirmed(runtime, order, request, options?.paymentMethodId)))
    return yield* defer();
  const updated = yield* runtime.domain.fund(
    true,
    `monthly.${a.id}.${next.toString()}`,
    canonical({ orderId: order.id, ...request }),
    a.id,
    { addAmount: request.addAmount },
    now,
    true,
  );
  state.replenishedAmount = state.earlier;
  delete state.retryAfter;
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

/** What a higher monthly limit adds to the running grant, or null when the
 * grant, the payment method or the operator does not permit it. The bounds are
 * those of a purchase: one amount and the whole new limit of the method. */
export function* runtimeRaise(
  runtime: CheckoutOptions["runtime"],
  order: CheckoutOrder,
  consent: Consent,
  maximumMicros: number,
  periodStart: string,
): Transaction<{ grant: Grant; limit: bigint; request: Replenishment } | null> {
  const terms = order.terms.runtimeAllowance;
  const base = consent.monthlyBaseMicros;
  const bound = yield* get<Grant>(BINDING, "current");
  const held = bound && (yield* get<Allowance>("allowance", bound.allowanceId));
  if (!terms || base === undefined || !held || !matchesRuntimeCeiling(bound, terms, held))
    return null;
  const target = yield* loadTarget(order, periodStart);
  if (!target) return null;
  const { grant, a } = target;
  const previous = monthlyLimit(grant, terms);
  const limit = atoms(maximumMicros - base);
  if (previous !== atoms(consent.maximumMicros - base) || limit <= previous) return null;
  const method = runtime?.domain.methods.find((m) => m.method === a.method && m.asset === a.asset);
  if (!method || limit > amount(method.maxAmount)) return null;
  const add = limit - previous;
  const eligible = yield* evaluateEligibility(runtime, order, periodStart, a, add, add);
  if (
    typeof eligible === "string" ||
    !(yield* confirmed(runtime, order, eligible.request, consent.paymentMethodId))
  )
    return null;
  return { grant, limit, request: eligible.request };
}

/** Widen the Allowance by exactly the signed raise of the monthly limit. The
 * caller changes the consent in the same Store transaction. */
export function* raiseRuntime(
  runtime: CheckoutOptions["runtime"],
  order: CheckoutOrder,
  consent: Consent,
  maximumMicros: number,
  periodStart: string,
  now: string,
): Transaction<void> {
  const raise = yield* runtimeRaise(runtime, order, consent, maximumMicros, periodStart);
  const terms = order.terms.runtimeAllowance;
  if (!raise || !runtime || !terms) conflict();
  const { grant, limit, request } = raise;
  const updated = yield* runtime.domain.fund(
    true,
    `raise.${request.allowanceId}.${money(request.maximumAmount).toString()}`,
    canonical({ orderId: order.id, ...request }),
    request.allowanceId,
    { addAmount: request.addAmount },
    now,
    true,
  );
  grant.raisedAmount = decimal(limit - money(terms.maximumAmount));
  if (
    updated.status !== "active" ||
    updated.stoppedAt !== null ||
    updated.maxAmount !== request.maximumAmount ||
    !matchesRuntimeCeiling(grant, terms, updated)
  )
    conflict();
  yield* put(BINDING, "current", grant);
}
