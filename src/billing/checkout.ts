import type { Authorize, Principal } from "../core/access.ts";
import { canonical, identifier } from "../core/json.ts";
import type { Pending, RecordState } from "../core/records.ts";
import type { Job, Operation } from "../core/model.ts";
import { Problem, invalid, notFound } from "../core/problem.ts";
import type { Settlement } from "../settlement/domain.ts";
import type { ManagementPriceCatalog } from "./management.ts";
import {
  managementRates,
  isThreshold,
  runtimeRate,
  validCheckoutAgreement,
  validCheckoutTerms,
  wholeCents,
  type CheckoutCatalog,
  type CheckoutTerms,
  type CheckoutRates,
} from "./rates.ts";
export type {
  CheckoutCatalog,
  CheckoutRates,
  CheckoutTerms,
  ManagementRates,
  RuntimeRate,
} from "./rates.ts";
import { amount, decimal } from "../settlement/money.ts";
import { atoms } from "./fraction.ts";
import { get, put, remove, type Store, type Transaction } from "../storage/transaction.ts";
import {
  activateCheckout,
  prepareThresholdPurchase,
  replaceThresholdPaymentMethod,
  resetAbandonedActivation,
  activeOrderId,
  amendedMaximum,
  amendThresholdCap,
  renewActiveWallet,
  purchaseRevision,
  runtimeAvailable,
  cancelCheckout,
  checkoutState,
  periodBounds,
  blocked,
  thresholdCapAmendment,
  thresholdCapClockCurrent,
  thresholdCapPriorPeriodSettled,
  thresholdPeriod,
  type ThresholdCapAmendment,
  type Consent,
  type Service,
} from "./ledger.ts";
import {
  deliverServingStops,
  hasServingStops,
  nextServingSequence,
  queueServingStop,
  recordServingLease,
  servingWorker,
  candidateWorker,
  type ServingCandidate,
  type ServingLease,
  type ServingStop,
} from "./serving.ts";

import { activeRunnerOnly, ORDER } from "./approved-rates.ts";
import {
  abandonFailedActivationAttempt,
  collectionEnrollment,
  collectionHead,
  currentAttempt,
  collectionSummary,
  collectionSummaryFromHistory,
  collectionBlocked,
  periodHeld,
  periodUsage,
  retryDeclined,
  type ThresholdSummary,
  type CollectionHead,
  type Attempt,
  type CollectionRail,
} from "./collection.ts";
import { advanceThreshold, thresholdDueInMs } from "./collection-cycle.ts";
import {
  BINDING,
  MONTHLY_USAGE,
  type Grant,
  type RenewalStatus,
  type Replenishment,
  renewalStatus,
  matchesRuntimeCeiling,
  raiseRuntime,
  replenishRuntime,
  runtimeRaise,
  initialCycle,
} from "./runtime-renewal.ts";
import {
  acceptsYenWallet,
  hasWallet,
  walletBalance,
  walletStatus,
  wholeYen,
  type WalletStatus,
} from "./wallet.ts";
const ORIGIN = "billing-runtime-origin";
const REQUEST = "billing-checkout-request";
const PENDING = "billing-checkout-pending";
const ORDER_SCOPE = "billing-checkout-order-scope";
const CANCELLATION = "billing-checkout-cancellation";
const ABANDONED = "billing-checkout-abandoned";
const CAP_REVIEW = "billing-threshold-cap-review";
const CAP_HISTORY = "billing-threshold-cap-history";
const CAP_REVIEW_TTL_MS = 5 * 60_000;
const SERVICES: Service[] = ["management", "runtime"];

type RuntimeTerms = { method: string; asset: "USD" | "JPY"; maximumAmount: string };
export type RuntimeAuthorization = RuntimeTerms & {
  id: string;
  hostOrigin: string;
  principal: string;
  chargeAllowed: true;
};
export type QuoteRequest = {
  services: Service[];
  maximumMicros: number;
  paymentMethodId: string;
};
export type CheckoutOrder = {
  id: string;
  organization: string;
  services: Service[];
  terms: CheckoutTerms;
  consent: Consent;
  createdAt: string;
  expiresAt: string;
  accountRevision: number;
  status: "pending" | "approved";
  approvedAt: string | null;
  approval: string | null;
};
export type CheckoutApproval = {
  orderId: string;
  accepted: true;
  services: Service[];
  terms: CheckoutTerms;
  consent: Consent;
};
export type CheckoutStatus = {
  order: CheckoutOrder;
  state: "pending" | "expired" | "approved" | "collecting" | "payment-failed";
  active: Record<Service, boolean>;
};
export type CheckoutCurrent = {
  activeRunnerOnly?: true;
  collection?: ThresholdSummary;
  availableServices?: Service[];
  rateCard?: CheckoutTerms;
  consent: Consent | null;
  active: Record<Service, boolean>;
  anchor: string | null;
  quoteUnavailable?: true;
  wallet?: Omit<WalletStatus, "monthlyBaseMicros"> & { monthlyBaseMicros: number | null };
  runtimeRenewal?: RenewalStatus;
};
export type CheckoutContext = {
  paymentMethodId: string | null;
  paymentMethodUnavailable: boolean;
  pendingOrderId: string | null;
};
// Internal Account review. Every field is an immutable snapshot of the
// organization-local authority and failed charge; no provider event supplies
// a replacement payment method. Apply recomputes this entire value atomically.
export type ThresholdPaymentReview = Readonly<{
  kind: "replace" | "retry";
  organization: string;
  actor: string;
  sessionId: string | null;
  paymentMethodId: string;
  priorPaymentMethodId: string;
  charge: {
    kind: "activation" | "threshold" | "renewal" | "final";
    amount: string;
  } | null;
  consent: Readonly<Consent>;
  active: Readonly<Record<Service, boolean>>;
  revision: number;
  anchor: string;
  period: Readonly<{ start: string; end: string }>;
  activeOrders: Readonly<Record<Service, string | null>>;
  /** Without the usage of the month. It grows while the customer reads the
   * review, and would make every approval of a running agreement stale. */
  binding: Readonly<Omit<Grant, "monthly">> | null;
  head: Readonly<CollectionHead>;
  failedAttempt: Readonly<Attempt> | null;
}>;
// Private Account review. This is an exact authority snapshot, but deliberately
// excludes mutable usage and leases. Apply rechecks current exposure under the
// organization transaction before changing the ceiling.
export type ThresholdCapReview = Readonly<{
  reviewId: string;
  organization: string;
  actor: string;
  sessionId: string | null;
  previousMaximumMicros: number;
  maximumMicros: number;
  period: Readonly<{ start: string; end: string }>;
  active: Readonly<Record<Service, boolean>>;
  revision: number;
  consent: Readonly<Consent>;
  anchor: string;
  activeOrders: Readonly<Record<Service, string | null>>;
  amendment: Readonly<ThresholdCapAmendment> | null;
  head: Readonly<CollectionHead>;
}>;
export type CheckoutOptions = {
  // These callbacks are trusted, synchronous/local inputs. They must not perform I/O.
  terms: (organization: string) => CheckoutCatalog;
  // Explicit operator opt-in. Bound exposure separately from the customer's
  // monthly cap and the customer-visible collection interval.
  collection?: {
    maximumUncollectedMicros: number;
    /** Local sales review for new quotes and approvals only. */
    availableServices?: (organization: string, at: string) => readonly Service[];
  };
  management?: (organization: string) => ManagementPriceCatalog;
  paymentMethodUsable: (
    principal: Principal,
    organization: string,
    paymentMethodId: string,
  ) => Transaction<boolean>;
  runtime?: {
    domain: Settlement;
    method: string;
    hostOrigin: string;
    // Optional standing mandate for future months. Recheck the exact
    // cumulative increase against local funding and payer authority.
    replenishmentConfirmed?: (
      organization: string,
      order: Readonly<CheckoutOrder>,
      request: Readonly<Replenishment>,
      effectivePaymentMethodId?: string,
    ) => Transaction<boolean>;
    // Check a trusted, persisted postpaid approval covering this exact purchase.
    backingConfirmed: (
      organization: string,
      order: Readonly<CheckoutOrder>,
      effectivePaymentMethodId?: string,
    ) => Transaction<boolean>;
  };
  now?: () => string;
  ttlSeconds?: number;
  newOrderId?: () => string;
};

function conflict(): never {
  throw new Problem(409, "billing-conflict");
}
function isInstant(value: string): boolean {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}
function validId(value: unknown): asserts value is string {
  if (!identifier(value)) invalid();
}
function validMoney(value: number, positive = false): void {
  if (!Number.isSafeInteger(value) || value < (positive ? 1 : 0)) invalid();
}
function selected(services: Service[]): Service[] {
  if (
    !Array.isArray(services) ||
    !services.length ||
    new Set(services).size !== services.length ||
    services.some((service) => !SERVICES.includes(service))
  )
    invalid();
  return SERVICES.filter((service) => services.includes(service));
}
// New sales are an operator decision. Losing price, capacity or supply
// evidence cannot hide paid history or disable an existing service.
function availableForPurchase(
  options: CheckoutOptions,
  organization: string,
  catalog: CheckoutCatalog,
  at: string,
): Service[] {
  if (!isThreshold(catalog)) return SERVICES;
  const policy = options.collection;
  if (
    !policy ||
    !Number.isSafeInteger(policy.maximumUncollectedMicros) ||
    policy.maximumUncollectedMicros < catalog.thresholdMicros
  )
    return [];
  let allowed: readonly Service[];
  try {
    allowed = policy.availableServices ? policy.availableServices(organization, at) : SERVICES;
    if (
      !Array.isArray(allowed) ||
      new Set(allowed).size !== allowed.length ||
      allowed.some((s) => !SERVICES.includes(s))
    )
      return [];
  } catch {
    return [];
  }
  const available: Service[] = [];
  if (allowed.includes("management") && options.management) available.push("management");
  const runtime = options.runtime;
  if (
    allowed.includes("runtime") &&
    runtime &&
    runtime.replenishmentConfirmed &&
    runtime.domain.config.collectionMode === "threshold-v1" &&
    runtime.domain.config.currency === "USD"
  ) {
    const method = runtime.domain.methods.find(
      (m) => m.method === runtime.method && m.asset === "USD",
    );
    if (
      method?.autonomous &&
      method.supportsStanding &&
      method.supportsTopUp &&
      method.billingModel === "postpaid"
    ) {
      const rates = runtime.domain
        .listing({ pricing: "metered", asset: "USD" })
        .filter((o) => o.acceptedMethods.includes(runtime.method));
      if (rates.length && rates.every((o) => o.billingPrecision === 8)) available.push("runtime");
    }
  }
  return available;
}

function catalogTerms(
  options: CheckoutOptions,
  organization: string,
  services: Service[],
  base: CheckoutCatalog,
): CheckoutTerms {
  const threshold = isThreshold(base);
  if (
    threshold &&
    (!options.collection ||
      !Number.isSafeInteger(options.collection.maximumUncollectedMicros) ||
      options.collection.maximumUncollectedMicros < base.thresholdMicros)
  )
    invalid();
  const rates: CheckoutRates = {};
  if (services.includes("management")) {
    const catalog = options.management?.(organization);
    if (
      !catalog ||
      catalog.priceVersion !== base.priceVersion ||
      (catalog.currency ?? "USD") !== base.currency
    )
      invalid();
    rates.management = managementRates(catalog);
  }
  const runtime = options.runtime;
  if (services.includes("runtime")) {
    rates.runtime = runtime
      ? runtime.domain
          .listing({ pricing: "metered", asset: base.currency })
          .filter((o) => o.acceptedMethods.includes(runtime.method))
          .map((o) => runtimeRate(o, base.currency))
      : [];
  }
  const terms: CheckoutTerms = { ...base, rates };
  if (!validCheckoutTerms(terms, services) || terms.runtimeAllowance !== undefined) invalid();
  return terms;
}

function purchaseTerms(
  options: CheckoutOptions,
  organization: string,
  services: Service[],
  maximumMicros: number,
  base = options.terms(organization),
): CheckoutTerms {
  const terms = catalogTerms(options, organization, services, base);
  const threshold = isThreshold(base);
  const runtime = options.runtime;
  if (!runtime || !services.includes("runtime")) return terms;
  const origin = new URL(runtime.hostOrigin);
  const method = new URL(runtime.method);
  if (
    origin.protocol !== "https:" ||
    origin.origin !== runtime.hostOrigin ||
    method.protocol !== "https:" ||
    method.username ||
    method.password ||
    method.hash ||
    method.href !== runtime.method ||
    runtime.method.length > 2048
  )
    invalid();
  const entry = runtime.domain.methods.find(
    (m) => m.method === runtime.method && m.asset === base.currency,
  );
  if (
    threshold &&
    (runtime.domain.config.collectionMode !== "threshold-v1" ||
      runtime.domain.config.currency !== "USD" ||
      !entry?.supportsTopUp ||
      !runtime.replenishmentConfirmed)
  )
    invalid();
  const runtimeMicros =
    maximumMicros - (base.currency === "JPY" || threshold ? base.monthlyBaseMicros : 0);
  const cap = BigInt(runtimeMicros) * 100n;
  if (
    runtimeMicros <= 0 ||
    !entry?.autonomous ||
    !entry.supportsStanding ||
    entry.billingModel !== "postpaid" ||
    runtime.domain.config.taxMode !== base.taxMode ||
    cap < amount(entry.minAmount) ||
    cap > amount(entry.maxAmount)
  )
    invalid();
  return {
    ...terms,
    runtimeAllowance: {
      method: runtime.method,
      asset: base.currency,
      maximumAmount: decimal(cap),
      ...((base.currency === "JPY" || threshold) &&
      entry.supportsTopUp &&
      typeof runtime.replenishmentConfirmed === "function"
        ? { renewal: MONTHLY_USAGE }
        : {}),
    },
  };
}

// A pending quote may predate both a catalog change and the first
// confirmed wallet instruction. Never apply a limit in the old unit
// to the new catalog. Approved history bypasses this purchase-only check.
function* termsStillOffered(
  options: CheckoutOptions,
  order: CheckoutOrder,
  now: string,
): Transaction<boolean> {
  const catalog = options.terms(order.organization);
  const available = availableForPurchase(options, order.organization, catalog, now);
  if (
    order.services.some((service) => !available.includes(service)) ||
    catalog.currency !== order.consent.currency ||
    catalog.priceVersion !== order.consent.priceVersion
  )
    return false;
  if (
    catalog.currency === "USD"
      ? (yield* hasWallet()) || (!isThreshold(catalog) && (yield* collectionHead()) !== null)
      : !(yield* acceptsYenWallet()) ||
        catalog.monthlyBaseMicros !== order.consent.monthlyBaseMicros
  )
    return false;
  return (
    canonical(
      purchaseTerms(
        options,
        order.organization,
        order.services,
        order.consent.maximumMicros,
        catalog,
      ),
    ) === canonical(order.terms)
  );
}

function* authorize(
  grant: Authorize,
  principal: Principal,
  organization: string,
  write: boolean,
): Transaction<void> {
  if (!identifier(organization) || principal.organization !== organization)
    throw new Problem(403, "forbidden");
  const rights = yield* grant(principal);
  if (!rights.billing || (write && !rights.write)) throw new Problem(403, "forbidden");
}

function withoutUsage({ monthly: _monthly, ...grant }: Grant): Omit<Grant, "monthly"> {
  return grant;
}

function* thresholdPaymentReview(
  grant: Authorize,
  options: CheckoutOptions,
  principal: Principal,
  organization: string,
  requestedMethod: string | null,
  now: string,
): Transaction<ThresholdPaymentReview | null> {
  yield* authorize(grant, principal, organization, true);
  if (!options.collection) return null;
  const { consent, active, revision, anchor } = yield* checkoutState(now);
  if (!consent || !isThreshold(consent) || !anchor || (yield* hasWallet())) return null;
  const head = yield* collectionHead();
  if (!head || head.organization !== organization) return null;
  const failedAttempt = yield* currentAttempt(head);
  const failed =
    failedAttempt?.item.status === "failed" &&
    failedAttempt.item.settledAt !== null &&
    now >= failedAttempt.item.settledAt
      ? failedAttempt
      : null;
  let charge: ThresholdPaymentReview["charge"] = null;
  if (failed) {
    if (
      canonical({ ...consent, priceVersion: failed.consent.priceVersion }) !==
      canonical(failed.consent)
    )
      return null;
    if (failed.item.kind === "renewal" && !active.management && !active.runtime) {
      const tail = amount(failed.item.usageAmount);
      // A waived tail is not a retry and must not invite another charge.
      if (
        tail === 0n ||
        (consent.cardMinimumMicros !== undefined && tail < atoms(consent.cardMinimumMicros))
      )
        return null;
      charge = { kind: "final", amount: failed.item.usageAmount };
    } else {
      charge = { kind: failed.item.kind, amount: failed.item.amount };
    }
  } else if (
    requestedMethod === null ||
    requestedMethod === consent.paymentMethodId ||
    head.outstanding !== null ||
    head.enrollment !== null ||
    // After the agreement ended and its last bill is settled, no period is open.
    // The next agreement keeps the card of this one, so it can still change.
    (head.currentStart === null && (active.management || active.runtime)) ||
    head.due
  ) {
    return null;
  }
  const paymentMethodId = requestedMethod ?? consent.paymentMethodId;
  if (!(yield* options.paymentMethodUsable(principal, organization, paymentMethodId))) return null;
  const activeOrders: Record<Service, string | null> = {
    management: active.management ? yield* activeOrderId("management") : null,
    runtime: active.runtime ? yield* activeOrderId("runtime") : null,
  };
  if ((active.management && !activeOrders.management) || (active.runtime && !activeOrders.runtime))
    return null;
  const binding = yield* get<Grant>(BINDING, "current");
  if (head.enrollment) {
    const order = yield* get<CheckoutOrder>(ORDER, head.enrollment.orderId);
    if (
      !order ||
      order.organization !== organization ||
      order.status !== "pending" ||
      order.approval !== null ||
      order.approvedAt !== null ||
      (yield* get(ABANDONED, order.id)) !== null ||
      head.enrollment.approval !==
        canonical({
          orderId: order.id,
          accepted: true,
          services: order.services,
          terms: order.terms,
          consent: order.consent,
        })
    )
      return null;
    if (order.terms.runtimeAllowance) {
      const runtime = options.runtime;
      if (
        !runtime?.backingConfirmed ||
        !(yield* runtime.backingConfirmed(organization, structuredClone(order), paymentMethodId))
      )
        return null;
    }
  }
  if (active.runtime) {
    const runtime = options.runtime;
    const order = activeOrders.runtime
      ? yield* get<CheckoutOrder>(ORDER, activeOrders.runtime)
      : null;
    if (
      !runtime ||
      !order ||
      order.organization !== organization ||
      order.status !== "approved" ||
      !binding ||
      binding.orderId !== order.id ||
      !(yield* runtime.backingConfirmed(organization, structuredClone(order), paymentMethodId))
    )
      return null;
  } else if (binding) {
    return null;
  }
  return {
    kind: failed ? "retry" : "replace",
    organization,
    actor: principal.actor,
    sessionId: principal.sessionId,
    paymentMethodId,
    priorPaymentMethodId: consent.paymentMethodId,
    charge,
    consent,
    active,
    revision,
    anchor,
    period: periodBounds(anchor, now),
    activeOrders,
    binding: binding && withoutUsage(binding),
    head,
    failedAttempt: failed,
  };
}
function* pendingCapReview(now: string) {
  const pending = yield* get<{ issuedAt: string; encoded: string }>(CAP_REVIEW, "current");
  if (!pending || !isInstant(pending.issuedAt) || typeof pending.encoded !== "string") return null;
  const age = Date.parse(now) - Date.parse(pending.issuedAt);
  return age >= 0 && age < CAP_REVIEW_TTL_MS ? pending : null;
}

function* thresholdCapReview(
  grant: Authorize,
  options: CheckoutOptions,
  principal: Principal,
  organization: string,
  maximumMicros: number,
  now: string,
  reviewId: string,
): Transaction<ThresholdCapReview | null> {
  yield* authorize(grant, principal, organization, true);
  if (!identifier(principal.actor) || principal.actor === "anonymous")
    throw new Problem(403, "forbidden");
  if (!options.collection || !wholeCents(maximumMicros)) return null;
  const { consent, active, revision, anchor } = yield* checkoutState(now);
  if (
    !consent ||
    !isThreshold(consent) ||
    !anchor ||
    maximumMicros === consent.maximumMicros ||
    maximumMicros < consent.monthlyBaseMicros ||
    (yield* hasWallet()) ||
    (yield* blocked()) ||
    !(yield* thresholdCapClockCurrent(now)) ||
    !(yield* options.paymentMethodUsable(principal, organization, consent.paymentMethodId))
  )
    return null;
  const period = periodBounds(anchor, now);
  if (!(yield* thresholdCapPriorPeriodSettled(anchor, period.start))) return null;
  const head = yield* collectionHead();
  if (
    !head ||
    head.organization !== organization ||
    head.currentStart !== period.start ||
    head.outstanding !== null ||
    head.enrollment !== null ||
    head.due
  )
    return null;
  const row = yield* thresholdPeriod(period.start);
  if (
    row.start !== period.start ||
    row.end !== period.end ||
    periodUsage(row) + periodHeld(row) + atoms(consent.monthlyBaseMicros) > atoms(maximumMicros)
  )
    return null;
  const activeOrders = {
    management: active.management ? yield* activeOrderId("management") : null,
    runtime: active.runtime ? yield* activeOrderId("runtime") : null,
  };
  if (SERVICES.some((service) => active[service] && !activeOrders[service])) return null;
  const order = yield* recurringOrder(organization, consent, active, now, options.runtime);
  // While apps run, only a raise is possible: it widens their approved
  // Allowance too. A lower limit could not take back what it already approved.
  if (active.runtime) {
    if (
      !order ||
      !(yield* runtimeRaise(options.runtime, order, consent, maximumMicros, period.start))
    )
      return null;
  } else if (yield* get<Grant>(BINDING, "current")) return null;
  return {
    reviewId,
    organization,
    actor: principal.actor,
    sessionId: principal.sessionId,
    previousMaximumMicros: consent.maximumMicros,
    maximumMicros,
    period,
    active,
    revision,
    consent,
    anchor,
    activeOrders,
    amendment: yield* thresholdCapAmendment(),
    head,
  };
}
function resumeKey(principal: Principal, scope: string | undefined): string | null {
  if (scope === undefined) return null;
  if (typeof scope !== "string" || !/^[a-zA-Z0-9_.:-]{1,1032}$/.test(scope)) invalid();
  return JSON.stringify([principal.actor, scope]);
}
function* checkOrderScope(order: CheckoutOrder, key: string | null): Transaction<void> {
  const recorded = yield* get<string>(ORDER_SCOPE, order.id);
  // Pre-scope approved orders retain their original read and replay semantics.
  if (recorded === null && order.status === "approved") return;
  if (recorded !== key) notFound();
}
function stateOf(order: CheckoutOrder, now: string): CheckoutStatus["state"] {
  if (order.status === "approved") return "approved";
  return !("rates" in order.terms) || now >= order.expiresAt ? "expired" : "pending";
}

function* runtimeGrant(
  grant: Authorize,
  principal: Principal,
  organization: string,
  now: string,
  options: CheckoutOptions,
): Transaction<{ authorization: RuntimeAuthorization; periodEnd: number }> {
  yield* authorize(grant, principal, organization, true);
  const binding = yield* get<Grant>(BINDING, "current");
  const config = options.runtime;
  if (!binding || !config) notFound();
  const order = yield* get<CheckoutOrder>(ORDER, binding.orderId);
  const terms = order?.terms.runtimeAllowance;
  const current = yield* checkoutState(now);
  const methodId =
    order && isThreshold(order.consent) && current.consent && isThreshold(current.consent)
      ? current.consent.paymentMethodId
      : order?.consent.paymentMethodId;
  if (
    !order ||
    order.organization !== organization ||
    order.status !== "approved" ||
    !terms ||
    !methodId ||
    !validCheckoutAgreement(order.terms, order.consent, order.services) ||
    terms.asset !== order.consent.currency ||
    terms.method !== config.method ||
    (yield* get<string>(ORIGIN, order.id)) !== config.hostOrigin ||
    !(yield* runtimeAvailable(now, order.consent.priceVersion)) ||
    !(yield* options.paymentMethodUsable(principal, organization, methodId)) ||
    !(yield* config.backingConfirmed(organization, structuredClone(order), methodId))
  )
    notFound();
  if (order.consent.currency === "JPY") {
    const base = order.consent.monthlyBaseMicros;
    if (base === undefined) notFound();
    const wallet = yield* walletStatus(base, now, organization);
    if (wallet.suspended || wallet.availableMicros <= 0) notFound();
  }
  const allowance = yield* config.domain.allowance(true, binding.allowanceId);
  if (
    allowance.status !== "active" ||
    allowance.stoppedAt ||
    allowance.windowExpiresAt !== null ||
    allowance.method !== terms.method ||
    allowance.asset !== terms.asset ||
    !matchesRuntimeCeiling(binding, terms, allowance) ||
    amount(allowance.availableAmount) === 0n
  )
    notFound();
  const anchor = current.anchor;
  if (!anchor) notFound();
  return {
    authorization: {
      method: terms.method,
      asset: terms.asset,
      maximumAmount: allowance.maxAmount,
      id: allowance.id,
      hostOrigin: config.hostOrigin,
      principal: organization,
      chargeAllowed: true,
    },
    periodEnd: Date.parse(periodBounds(anchor, now).end),
  };
}

function* recurringOrder(
  organization: string,
  consent: Consent,
  active: Record<Service, boolean>,
  now: string,
  runtime: CheckoutOptions["runtime"],
): Transaction<CheckoutOrder | undefined> {
  let recurring: CheckoutOrder | undefined;
  const amendment = isThreshold(consent) ? yield* thresholdCapAmendment() : null;
  for (const service of SERVICES) {
    if (!active[service]) continue;
    const id = yield* activeOrderId(service);
    if (!id) conflict();
    const order = yield* get<CheckoutOrder>(ORDER, id);
    if (!order?.services.includes(service)) conflict();
    const original = amendedMaximum(amendment, service, id);
    if (
      order.id !== id ||
      order.organization !== organization ||
      order.status !== "approved" ||
      !order.approvedAt ||
      !isInstant(order.approvedAt) ||
      order.approvedAt > now ||
      (isThreshold(consent)
        ? canonical({
            ...order.consent,
            paymentMethodId: consent.paymentMethodId,
            ...(amendment &&
            original !== null &&
            original === order.consent.maximumMicros &&
            amendment.maximumMicros === consent.maximumMicros &&
            wholeCents(amendment.previousMaximumMicros) &&
            identifier(amendment.acceptedBy) &&
            amendment.acceptedBy !== "anonymous" &&
            isInstant(amendment.acceptedAt) &&
            amendment.acceptedAt <= now
              ? { maximumMicros: consent.maximumMicros }
              : {}),
          }) !== canonical(consent)
        : canonical(order.consent) !== canonical(consent)) ||
      !validCheckoutAgreement(order.terms, order.consent, order.services) ||
      order.approval !==
        canonical({
          orderId: id,
          accepted: true,
          services: order.services,
          terms: order.terms,
          consent: order.consent,
        })
    )
      conflict();
    if (service === "runtime" && order.terms.runtimeAllowance?.renewal) {
      if (!runtime || (yield* get<string>(ORIGIN, order.id)) !== runtime.hostOrigin) conflict();
      recurring = order;
    }
  }
  return recurring;
}

function* activateOrder(
  order: CheckoutOrder,
  encoded: string,
  now: string,
  options: CheckoutOptions,
  allowanceId: string,
  openKey: string,
  effectiveConsent = order.consent,
): Transaction<CheckoutStatus> {
  const organization = order.organization;
  yield* activateCheckout(
    effectiveConsent,
    order.services,
    now,
    order.accountRevision,
    order.id,
    organization,
  );
  const terms = order.terms.runtimeAllowance;
  if (terms) {
    const config = options.runtime;
    if (
      !config ||
      (yield* get<string>(ORIGIN, order.id)) !== config.hostOrigin ||
      (yield* get(BINDING, "current"))
    )
      conflict();
    if (
      !(yield* config.backingConfirmed(
        organization,
        structuredClone(order),
        effectiveConsent.paymentMethodId,
      ))
    )
      throw new Problem(402, "payment-failed");
    const opened = yield* config.domain.open(
      true,
      openKey,
      encoded,
      allowanceId,
      { method: terms.method, asset: terms.asset, maxAmount: terms.maximumAmount },
      now,
      true,
    );
    if (opened.id !== allowanceId || opened.status !== "active") conflict();
    const binding: Grant = { orderId: order.id, allowanceId };
    if (terms.renewal === MONTHLY_USAGE) {
      const { anchor } = yield* checkoutState(now);
      if (!anchor) conflict();
      binding.monthly = initialCycle(periodBounds(anchor, now).start);
    }
    yield* put(BINDING, "current", binding);
    yield* put(BINDING, `order.${order.id}`, { allowanceId });
  }
  order.status = "approved";
  order.approvedAt = now;
  order.approval = encoded;
  yield* put(ORDER, order.id, order);
  return { order, state: "approved", active: (yield* checkoutState(now)).active };
}

export class SubscriptionCheckout {
  private readonly now: () => string;
  private readonly newOrderId: () => string;
  private readonly ttlSeconds: number;

  constructor(
    private readonly store: Store,
    private readonly grant: Authorize,
    private readonly options: CheckoutOptions,
  ) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.newOrderId = options.newOrderId ?? (() => crypto.randomUUID());
    this.ttlSeconds = options.ttlSeconds ?? 900;
    if (!Number.isSafeInteger(this.ttlSeconds) || this.ttlSeconds < 1 || this.ttlSeconds > 86400)
      invalid();
  }

  async quote(
    principal: Principal,
    organization: string,
    request: QuoteRequest,
    requestId?: string,
    approvalLimit = 65_536,
    resumeScope?: string,
  ): Promise<CheckoutOrder> {
    const key = resumeKey(principal, resumeScope);
    request = structuredClone(request);
    const services = selected(request.services);
    validId(request.paymentMethodId);
    validMoney(request.maximumMicros, true);
    if (requestId !== undefined) validId(requestId);
    const encodedRequest = canonical({
      services,
      maximumMicros: request.maximumMicros,
      paymentMethodId: request.paymentMethodId,
    });
    const now = this.now();
    if (!isInstant(now)) invalid();
    const expiresAt = new Date(Date.parse(now) + this.ttlSeconds * 1000).toISOString();
    const id = this.newOrderId();
    validId(id);
    const grant = this.grant,
      options = this.options;
    return this.store.transact(organization, function* () {
      yield* authorize(grant, principal, organization, true);
      if (requestId !== undefined) {
        const prior = yield* get<{ request: string; orderId: string }>(REQUEST, requestId);
        if (prior) {
          if (prior.request !== encodedRequest) conflict();
          const existing = yield* get<CheckoutOrder>(ORDER, prior.orderId);
          if (!existing || existing.organization !== organization) conflict();
          yield* checkOrderScope(existing, key);
          return existing;
        }
      }
      if (yield* collectionBlocked()) conflict();
      const catalog = options.terms(organization);
      if (!isThreshold(catalog) && (yield* collectionHead()) !== null) conflict();
      const available = availableForPurchase(options, organization, catalog, now);
      if (services.some((service) => !available.includes(service))) conflict();
      const terms = purchaseTerms(options, organization, services, request.maximumMicros, catalog);
      if (request.maximumMicros < terms.minimumMicros) invalid();
      if (
        terms.currency === "JPY" &&
        (request.maximumMicros % 1_000_000 !== 0 || request.maximumMicros < terms.monthlyBaseMicros)
      )
        invalid();
      const consent: Consent = {
        currency: terms.currency,
        taxMode: terms.taxMode,
        minimumMicros: terms.minimumMicros,
        ...(terms.currency === "JPY" || isThreshold(terms)
          ? { monthlyBaseMicros: terms.monthlyBaseMicros }
          : {}),
        ...(isThreshold(terms)
          ? {
              collectionMode: terms.collectionMode,
              thresholdMicros: terms.thresholdMicros,
              ...(terms.cardMinimumMicros !== undefined
                ? { cardMinimumMicros: terms.cardMinimumMicros }
                : {}),
            }
          : {}),
        maximumMicros: request.maximumMicros,
        priceVersion: terms.priceVersion,
        paymentMethodId: request.paymentMethodId,
      };
      if (!validCheckoutAgreement(terms, consent, services)) invalid();
      if (!(yield* options.paymentMethodUsable(principal, organization, request.paymentMethodId)))
        throw new Problem(403, "payment-method-forbidden");
      const accountRevision = yield* purchaseRevision(consent, services, now);
      if (yield* get<CheckoutOrder>(ORDER, id)) conflict();
      const order: CheckoutOrder = {
        id,
        organization,
        services,
        terms,
        consent,
        createdAt: now,
        expiresAt,
        accountRevision,
        status: "pending",
        approvedAt: null,
        approval: null,
      };
      // Reject incomplete sales before writing an order that the Account API
      // could not accept for exact approval. Never truncate a rate table.
      const approval = { orderId: id, accepted: true, services, terms, consent };
      if (
        !Number.isSafeInteger(approvalLimit) ||
        approvalLimit < 1 ||
        new TextEncoder().encode(canonical(approval)).length > Math.min(approvalLimit, 65_536)
      )
        throw new Problem(422, "invalid-spec");
      if (terms.runtimeAllowance) yield* put(ORIGIN, id, options.runtime?.hostOrigin);
      yield* put(ORDER, id, order);
      if (key !== null) {
        yield* put(PENDING, key, id);
        yield* put(ORDER_SCOPE, id, key);
      }
      if (requestId !== undefined)
        yield* put(REQUEST, requestId, { request: encodedRequest, orderId: id });
      return order;
    });
  }

  async approve(
    principal: Principal,
    organization: string,
    approval: CheckoutApproval,
    resumeScope?: string,
  ): Promise<CheckoutStatus> {
    approval = structuredClone(approval);
    validId(approval.orderId);
    const allowanceId = crypto.randomUUID(),
      openKey = crypto.randomUUID();
    if (approval.accepted !== true) invalid();
    const now = this.now();
    if (!isInstant(now)) invalid();
    const grant = this.grant,
      options = this.options;
    return this.store.transact(organization, function* () {
      yield* authorize(grant, principal, organization, true);
      const order = yield* get<CheckoutOrder>(ORDER, approval.orderId);
      if (!order || order.organization !== organization) notFound();
      yield* checkOrderScope(order, resumeKey(principal, resumeScope));
      const encoded = canonical(approval);
      if (
        encoded !==
        canonical({
          orderId: order.id,
          accepted: true,
          services: order.services,
          terms: order.terms,
          consent: order.consent,
        })
      )
        conflict();
      if (!validCheckoutAgreement(order.terms, order.consent, order.services)) conflict();
      if (order.status === "approved") {
        if (order.approval !== encoded) conflict();
        return { order, state: "approved", active: (yield* checkoutState(now)).active };
      }
      const collecting = yield* collectionEnrollment(order.id, encoded);
      if (collecting)
        return { order, state: collecting, active: (yield* checkoutState(now)).active };
      if ((yield* get(ABANDONED, order.id)) !== null) conflict();
      if (now < order.createdAt || stateOf(order, now) !== "pending") conflict();
      if (!(yield* termsStillOffered(options, order, now))) conflict();
      if (
        !(yield* options.paymentMethodUsable(
          principal,
          organization,
          order.consent.paymentMethodId,
        ))
      )
        throw new Problem(403, "payment-method-forbidden");
      if (isThreshold(order.consent)) {
        const policy = options.collection;
        if (!policy) conflict();
        // Require backing and coverage before asking the payment rail.
        if (order.terms.runtimeAllowance) {
          const runtime = options.runtime;
          if (
            !runtime ||
            (yield* get<string>(ORIGIN, order.id)) !== runtime.hostOrigin ||
            (yield* get(BINDING, "current")) ||
            (yield* runtime.backingConfirmed(
              organization,
              structuredClone(order),
              order.consent.paymentMethodId,
            )) !== true
          )
            throw new Problem(402, "payment-failed");
        }
        if (
          yield* prepareThresholdPurchase(
            organization,
            order.consent,
            order.services,
            now,
            order.accountRevision,
            order.id,
            encoded,
            policy.maximumUncollectedMicros,
          )
        ) {
          return { order, state: "collecting", active: (yield* checkoutState(now)).active };
        }
      }
      return yield* activateOrder(order, encoded, now, options, allowanceId, openKey);
    });
  }

  /**
   * Organization-local scheduler for JPY. No remote call, catalog substitution,
   * card collection or customer-supplied amount is allowed during renewal.
   */
  async renewWalletPeriod(organization: string): Promise<string | null> {
    return (await this.advanceWalletPeriod(organization)).end;
  }
  async advanceWalletPeriod(organization: string): Promise<{ end: string | null; retry: boolean }> {
    validId(organization);
    const runtime = this.options.runtime;
    const now = this.now();
    if (!isInstant(now)) invalid();
    return this.store.transact(organization, function* () {
      const { consent, active, anchor } = yield* checkoutState(now);
      if (consent?.currency !== "JPY" || (!active.management && !active.runtime))
        return { end: null, retry: false };
      if (!anchor) conflict();
      const recurring = yield* recurringOrder(organization, consent, active, now, runtime);
      const end = yield* renewActiveWallet(organization, now);
      const retry = Boolean(
        end &&
          recurring &&
          !(yield* replenishRuntime(
            runtime,
            recurring,
            periodBounds(anchor, now).start,
            now,
            active.management,
          )),
      );
      return { end, retry };
    });
  }

  /** Read-only scheduling hint. No payment call or durable writes. */
  async collectionDueInMs(organization: string): Promise<number | null> {
    validId(organization);
    if (!this.options.collection) conflict();
    const options = this.options;
    return thresholdDueInMs(this.store, organization, this.now, {
      recurring: (consent, active, at) =>
        recurringOrder(organization, consent, active, at, options.runtime),
      runtime: options.runtime,
    });
  }

  /** Trusted organization scheduler only. At most one transfer after lookup.
   * Never runs on public HTTP paths or inside a local write barrier. */
  async advanceCollection(organization: string, rail: CollectionRail): Promise<number | null> {
    validId(organization);
    if (!this.options.collection) conflict();
    const options = this.options;
    return advanceThreshold(this.store, organization, this.now, rail, {
      recurring: (consent, active, at) =>
        recurringOrder(organization, consent, active, at, options.runtime),
      activate: (order, approval, at, effectiveConsent) =>
        activateOrder(
          order,
          approval,
          at,
          options,
          crypto.randomUUID(),
          crypto.randomUUID(),
          effectiveConsent,
        ),
      runtime: options.runtime,
    });
  }

  /** A trusted operator may retry a specific, definitively declined charge,
   * optionally replacing the payment method while preserving the consented terms. */
  async retryCollection(
    organization: string,
    sequence: number,
    paymentMethodId?: string,
  ): Promise<void> {
    validId(organization);
    if (paymentMethodId !== undefined) validId(paymentMethodId);
    if (!this.options.collection) conflict();
    const at = this.now();
    if (!isInstant(at)) invalid();
    await this.store.transact(organization, function* () {
      const { consent, active } = yield* checkoutState(at);
      if (!consent || !isThreshold(consent)) conflict();
      const enqueued = yield* retryDeclined(
        organization,
        sequence,
        at,
        active.management || active.runtime,
        consent,
        paymentMethodId,
      );
      if (enqueued && paymentMethodId !== undefined)
        yield* replaceThresholdPaymentMethod(paymentMethodId, active.management || active.runtime);
    });
  }

  /** Private Account flow: review a verified card or the existing failed mandate. */
  async reviewThresholdPayment(
    principal: Principal,
    organization: string,
    paymentMethodId: string | null,
  ): Promise<ThresholdPaymentReview | null> {
    if (paymentMethodId !== null) validId(paymentMethodId);
    const now = this.now();
    if (!isInstant(now)) invalid();
    const grant = this.grant,
      options = this.options;
    return this.store.transact(organization, () =>
      thresholdPaymentReview(grant, options, principal, organization, paymentMethodId, now),
    );
  }

  /** Apply only the exact Account-reviewed state; this never contacts the rail. */
  async applyThresholdPayment(
    principal: Principal,
    organization: string,
    expected: ThresholdPaymentReview,
  ): Promise<void> {
    if (!expected || typeof expected !== "object" || !identifier(expected.paymentMethodId))
      invalid();
    expected = structuredClone(expected);
    const now = this.now();
    if (!isInstant(now)) invalid();
    const grant = this.grant,
      options = this.options;
    await this.store.transact(organization, function* () {
      const current = yield* thresholdPaymentReview(
        grant,
        options,
        principal,
        organization,
        expected.paymentMethodId,
        now,
      );
      if (!current || canonical(current) !== canonical(expected)) conflict();
      if (current.kind === "replace") {
        if (current.charge !== null || current.failedAttempt !== null) conflict();
        yield* replaceThresholdPaymentMethod(current.paymentMethodId, true);
        return;
      }
      const attempt = current.failedAttempt;
      if (!attempt || !current.charge || !options.collection) conflict();
      const enqueued = yield* retryDeclined(
        organization,
        attempt.item.sequence,
        now,
        current.active.management || current.active.runtime,
        current.consent,
        current.paymentMethodId === current.priorPaymentMethodId
          ? undefined
          : current.paymentMethodId,
      );
      if (!enqueued) conflict();
      if (current.paymentMethodId !== current.priorPaymentMethodId)
        yield* replaceThresholdPaymentMethod(
          current.paymentMethodId,
          current.active.management || current.active.runtime,
        );
    });
  }

  /** Private Account flow for a revised USD monthly ceiling. No charge or
   * service change occurs during review or apply. While the runtime is active
   * only a raise is offered; it widens the running Allowance by the same amount
   * and leaves the approved orders as they were. */
  async inspectThresholdCap(
    principal: Principal,
    organization: string,
    maximumMicros: number,
  ): Promise<boolean> {
    validMoney(maximumMicros, true);
    const now = this.now();
    if (!isInstant(now)) invalid();
    const grant = this.grant,
      options = this.options;
    return this.store.transact(organization, function* () {
      return (
        (yield* thresholdCapReview(
          grant,
          options,
          principal,
          organization,
          maximumMicros,
          now,
          "inspection",
        )) !== null
      );
    });
  }

  /** Read the sole already issued review without generating a new nonce or
   * changing the accepted snapshot. Used immediately before private apply. */
  async readThresholdCapReview(
    principal: Principal,
    organization: string,
    maximumMicros: number,
  ): Promise<ThresholdCapReview | null> {
    validMoney(maximumMicros, true);
    const now = this.now();
    if (!isInstant(now)) invalid();
    const grant = this.grant,
      options = this.options;
    return this.store.transact(organization, function* () {
      yield* authorize(grant, principal, organization, true);
      const pending = yield* pendingCapReview(now);
      if (!pending) return null;
      const { encoded } = pending;
      let stored: ThresholdCapReview;
      try {
        stored = JSON.parse(encoded) as ThresholdCapReview;
      } catch {
        conflict();
      }
      if (!stored || !identifier(stored.reviewId) || stored.maximumMicros !== maximumMicros)
        return null;
      const current = yield* thresholdCapReview(
        grant,
        options,
        principal,
        organization,
        maximumMicros,
        now,
        stored.reviewId,
      );
      return current && canonical(current) === encoded ? current : null;
    });
  }

  async reviewThresholdCap(
    principal: Principal,
    organization: string,
    maximumMicros: number,
  ): Promise<ThresholdCapReview | null> {
    validMoney(maximumMicros, true);
    const now = this.now();
    if (!isInstant(now)) invalid();
    const reviewId = crypto.randomUUID();
    const grant = this.grant,
      options = this.options;
    return this.store.transact(organization, function* () {
      const review = yield* thresholdCapReview(
        grant,
        options,
        principal,
        organization,
        maximumMicros,
        now,
        reviewId,
      );
      if (review) yield* put(CAP_REVIEW, "current", { issuedAt: now, encoded: canonical(review) });
      else yield* remove(CAP_REVIEW, "current");
      return review;
    });
  }

  /** Apply an exact private review under the current organization authority.
   * Usage and holds are re-read atomically so a stale affordable review can
   * never authorize a ceiling below already incurred exposure. */
  async applyThresholdCap(
    principal: Principal,
    organization: string,
    expected: ThresholdCapReview,
  ): Promise<void> {
    if (!expected || typeof expected !== "object") invalid();
    validMoney(expected.maximumMicros, true);
    validId(expected.reviewId);
    expected = structuredClone(expected);
    const encoded = canonical(expected);
    const bytes = new TextEncoder().encode("threshold-cap-review-v1." + encoded);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const reviewDigest = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
    const now = this.now();
    if (!isInstant(now)) invalid();
    const grant = this.grant,
      options = this.options;
    await this.store.transact(organization, function* () {
      const current = yield* thresholdCapReview(
        grant,
        options,
        principal,
        organization,
        expected.maximumMicros,
        now,
        expected.reviewId,
      );
      const pending = yield* pendingCapReview(now);
      if (!current || !pending || canonical(current) !== encoded || pending.encoded !== encoded)
        conflict();
      const revision = current.revision + 1;
      const historyKey = String(revision).padStart(16, "0");
      if ((yield* get(CAP_HISTORY, historyKey)) !== null) conflict();
      const approved = function* (service: Service) {
        const id = current.activeOrders[service];
        if (id === null) return null;
        const order = yield* get<CheckoutOrder>(ORDER, id);
        if (!order || order.organization !== organization || order.status !== "approved")
          conflict();
        return order;
      };
      const management = yield* approved("management");
      const runtime = yield* approved("runtime");
      if (runtime)
        yield* raiseRuntime(
          options.runtime,
          runtime,
          current.consent,
          current.maximumMicros,
          current.period.start,
          now,
        );
      const limitOf = (order: CheckoutOrder | null) =>
        order && { id: order.id, originalMaximumMicros: order.consent.maximumMicros };
      yield* amendThresholdCap(
        now,
        current.revision,
        current.maximumMicros,
        { management: limitOf(management), runtime: limitOf(runtime) },
        current.actor,
      );
      // Retain one receipt per accepted change. The latest pointer alone
      // cannot explain an older charge after the next limit adjustment.
      yield* put(CAP_HISTORY, historyKey, {
        revision,
        actor: current.actor,
        reviewId: current.reviewId,
        reviewDigest,
        issuedAt: pending.issuedAt,
        acceptedAt: now,
        period: current.period,
        orderId: management?.id ?? null,
        ...(runtime ? { runtimeOrderId: runtime.id } : {}),
        priceVersion: current.consent.priceVersion,
        currency: current.consent.currency,
        previousMaximumMicros: current.previousMaximumMicros,
        maximumMicros: current.maximumMicros,
      });
      yield* remove(CAP_REVIEW, "current");
    });
  }

  /** A trusted operator may abandon a definitively failed activation when no
   * service is active, clearing the pending enrollment and resetting an
   * uncommitted initial account so the organization can leave or re-quote. */
  async abandonFailedActivation(
    organization: string,
    sequence: number,
  ): Promise<{ orderId: string }> {
    validId(organization);
    if (!this.options.collection) conflict();
    const at = this.now();
    if (!isInstant(at)) invalid();
    return this.store.transact(organization, function* () {
      if (yield* get(BINDING, "current")) conflict();
      const { orderId } = yield* abandonFailedActivationAttempt(organization, sequence, at);
      const order = yield* get<CheckoutOrder>(ORDER, orderId);
      if (!order || order.organization !== organization || order.status !== "pending") conflict();
      yield* resetAbandonedActivation(at);
      yield* put(ABANDONED, orderId, at);
      return { orderId };
    });
  }

  async runtimeAuthorization(
    principal: Principal,
    organization: string,
  ): Promise<RuntimeAuthorization> {
    return this.store.transact(
      organization,
      this.runtimeAuthorizationReader(principal, organization),
    );
  }

  /** Prepare immediately before the protected organization transaction.
   * Capture the same trusted time on every storage retry. Grant, account,
   * allowance, payment method and spend checks always read current rows. */
  runtimeAuthorizationReader(
    principal: Principal,
    organization: string,
  ): () => Transaction<RuntimeAuthorization> {
    const now = this.now(),
      grant = this.grant,
      options = this.options;
    const actor = structuredClone(principal);
    if (!isInstant(now)) invalid();
    return function* () {
      return (yield* runtimeGrant(grant, actor, organization, now, options)).authorization;
    };
  }

  /** Trusted management call; never exposed as a public Resource endpoint. */
  async servingLease(
    principal: Principal,
    organization: string,
    deploymentUid: string,
  ): Promise<ServingLease> {
    return this.issueServingLease(principal, organization, deploymentUid);
  }

  /** Trusted delivery adapter only, while the Host's original operation is claimed. */
  async prepareServing(principal: Principal, job: Job): Promise<ServingCandidate> {
    const input = structuredClone(job);
    return {
      operationId: input.operationId,
      lease: await this.issueServingLease(principal, input.organization, input.resourceUid, input),
    };
  }

  private async issueServingLease(
    principal: Principal,
    organization: string,
    deploymentUid: string,
    job?: Job,
  ): Promise<ServingLease> {
    validId(deploymentUid);
    const now = this.now(),
      grant = this.grant,
      options = this.options;
    if (!isInstant(now)) invalid();
    const issuedAt = Date.parse(now);
    return this.store.transact(organization, function* () {
      const { authorization, periodEnd } = yield* runtimeGrant(
        grant,
        principal,
        organization,
        now,
        options,
      );
      const state = yield* get<RecordState>("resource", deploymentUid);
      const resource = state?.resource;
      if (!resource || resource.uid !== deploymentUid) notFound();
      const operation =
        job || resource.phase === "error"
          ? yield* get<Operation>("operation", resource.lastOperation)
          : null;
      if (job && !(yield* get<Pending>("outbox", job.operationId))?.claimed) notFound();
      const assignment = job
        ? candidateWorker(resource, operation, job, authorization.id)
        : servingWorker(resource, operation, authorization.id);
      if (!assignment) notFound();
      const expiresAt = Math.min(issuedAt + 60_000, periodEnd);
      if (!Number.isSafeInteger(expiresAt) || expiresAt <= issuedAt) notFound();
      const lease: ServingLease = {
        organization,
        workerUid: assignment.workerUid,
        deploymentUid,
        generation: assignment.generation,
        allowanceId: authorization.id,
        issuedAt,
        expiresAt,
        sequence: yield* nextServingSequence(issuedAt),
      };
      yield* recordServingLease(lease);
      return lease;
    });
  }

  hasRuntimeStops(organization: string): Promise<boolean> {
    return hasServingStops(this.store, organization);
  }

  /** Trusted operator delivery. A rejected send leaves its stop durable for retry. */
  deliverRuntimeStops(
    organization: string,
    send: (stop: ServingStop) => Promise<void>,
    limit = 32,
  ): Promise<number> {
    return deliverServingStops(this.store, organization, send, limit);
  }

  async status(
    principal: Principal,
    organization: string,
    orderId: string,
    resumeScope?: string,
  ): Promise<CheckoutStatus> {
    validId(orderId);
    const now = this.now(),
      grant = this.grant,
      options = this.options;
    if (!isInstant(now)) invalid();
    return this.store.transact(organization, function* () {
      yield* authorize(grant, principal, organization, false);
      const order = yield* get<CheckoutOrder>(ORDER, orderId);
      if (!order || order.organization !== organization) notFound();
      yield* checkOrderScope(order, resumeKey(principal, resumeScope));
      const { active, revision } = yield* checkoutState(now);
      let state = (yield* collectionEnrollment(order.id)) ?? stateOf(order, now);
      if (
        state === "pending" &&
        ((yield* get(ABANDONED, order.id)) !== null ||
          revision !== order.accountRevision ||
          !(yield* termsStillOffered(options, order, now)))
      )
        state = "expired";
      return { order, state, active };
    });
  }

  async current(
    principal: Principal,
    organization: string,
    includeRateCard = false,
  ): Promise<CheckoutCurrent> {
    const now = this.now(),
      grant = this.grant,
      options = this.options;
    if (!isInstant(now)) invalid();
    return this.store.transact(organization, function* () {
      yield* authorize(grant, principal, organization, false);
      const { consent, active, anchor } = yield* checkoutState(now);
      // History, cancellation and wallet readback belong to the agreement
      // already in force, including its original base fee.
      const catalog = options.terms(organization);
      if (!consent && catalog.currency === "USD" && (yield* hasWallet())) {
        // Funds can arrive before a service is selected. Keep them visible
        // without inventing a monthly price from an incompatible catalog.
        return {
          consent,
          active,
          anchor,
          quoteUnavailable: true as const,
          wallet: { ...(yield* walletBalance(now, organization)), monthlyBaseMicros: null },
        };
      }
      if (!consent && !isThreshold(catalog) && (yield* collectionHead()) !== null) {
        const collection = yield* collectionSummaryFromHistory(organization, now);
        return {
          consent,
          active,
          anchor,
          quoteUnavailable: true as const,
          availableServices: [],
          ...(collection ? { collection } : {}),
        };
      }
      const changed =
        consent !== null &&
        (consent.currency !== catalog.currency ||
          consent.minimumMicros !== catalog.minimumMicros ||
          consent.collectionMode !== catalog.collectionMode ||
          consent.thresholdMicros !== catalog.thresholdMicros ||
          consent.cardMinimumMicros !== catalog.cardMinimumMicros ||
          consent.monthlyBaseMicros !== catalog.monthlyBaseMicros ||
          ((active.management || active.runtime) && consent.priceVersion !== catalog.priceVersion));
      const state = {
        consent,
        active,
        anchor,
        ...(changed ? { quoteUnavailable: true as const } : {}),
      };
      const terms = consent ?? catalog;
      if (isThreshold(terms)) {
        const runtimeRenewal = active.runtime ? yield* renewalStatus() : undefined;
        const runnerOnly =
          active.management &&
          consent &&
          (yield* activeRunnerOnly(organization, consent.priceVersion));
        const collection = yield* collectionSummary(organization, terms, now);
        const availableServices = changed
          ? []
          : availableForPurchase(options, organization, catalog, now);
        let rateCard: CheckoutTerms | undefined;
        if (
          includeRateCard &&
          !consent &&
          collection.state === "unstarted" &&
          availableServices.length
        ) {
          // Read the same catalog as quote(), before a method or spending cap exists.
          // A missing price must never hide account history or create a partial offer.
          try {
            const preview = catalogTerms(options, organization, availableServices, catalog);
            if (new TextEncoder().encode(canonical(preview)).length <= 65_536) rateCard = preview;
          } catch {
            // An inconsistent catalog cannot be offered for purchase.
          }
          if (!rateCard) availableServices.length = 0;
        }
        return {
          ...state,
          ...(runnerOnly ? { activeRunnerOnly: true as const } : {}),
          ...(runtimeRenewal ? { runtimeRenewal } : {}),
          availableServices,
          collection,
          ...(rateCard ? { rateCard } : {}),
        };
      }
      if (terms.currency === "JPY") {
        if (!wholeYen(terms.monthlyBaseMicros)) invalid();
        const runtimeRenewal = active.runtime ? yield* renewalStatus() : undefined;
        return {
          ...state,
          ...(runtimeRenewal ? { runtimeRenewal } : {}),
          wallet: yield* walletStatus(terms.monthlyBaseMicros, now, organization),
        };
      }
      return state;
    });
  }

  /** Purchase-only read. A missing trusted scope never discovers an order. */
  async context(
    principal: Principal,
    organization: string,
    resumeScope?: string,
  ): Promise<CheckoutContext> {
    const key = resumeKey(principal, resumeScope);
    const now = this.now(),
      grant = this.grant,
      options = this.options;
    if (!isInstant(now)) invalid();
    return this.store.transact(organization, function* () {
      yield* authorize(grant, principal, organization, true);
      const current = yield* checkoutState(now);
      const method = current.consent?.paymentMethodId ?? null;
      const usable =
        method === null || (yield* options.paymentMethodUsable(principal, organization, method));
      let pendingOrderId: string | null = null;
      if (key !== null) {
        const id = yield* get<string>(PENDING, key);
        const order = id ? yield* get<CheckoutOrder>(ORDER, id) : null;
        if (
          order &&
          order.id === id &&
          order.organization === organization &&
          (yield* get<string>(ORDER_SCOPE, order.id)) === key &&
          order.status === "pending" &&
          ((yield* collectionEnrollment(order.id)) ||
            ((yield* get(ABANDONED, order.id)) === null &&
              stateOf(order, now) === "pending" &&
              order.accountRevision === current.revision &&
              (yield* termsStillOffered(options, order, now))))
        )
          pendingOrderId = order.id;
      }
      return {
        paymentMethodId: usable ? method : null,
        paymentMethodUnavailable: method !== null && !usable,
        pendingOrderId,
      };
    });
  }

  async cancel(
    principal: Principal,
    organization: string,
    request: { operationId: string; service: Service; expectedOrderId?: string },
  ): Promise<{ service: Service; stoppedAt: string }> {
    request = structuredClone(request);
    validId(request.operationId);
    if (request.expectedOrderId !== undefined) validId(request.expectedOrderId);
    const closeKey = crypto.randomUUID(),
      config = this.options.runtime;
    selected([request.service]);
    const now = this.now(),
      grant = this.grant;
    if (!isInstant(now)) invalid();
    return this.store.transact(organization, function* () {
      yield* authorize(grant, principal, organization, true);
      const prior = yield* get<{
        service: Service;
        stoppedAt: string;
        expectedOrderId?: string;
      }>(CANCELLATION, request.operationId);
      if (prior) {
        if (prior.service !== request.service || prior.expectedOrderId !== request.expectedOrderId)
          conflict();
        return { service: prior.service, stoppedAt: prior.stoppedAt };
      }
      if (
        request.expectedOrderId !== undefined &&
        (yield* activeOrderId(request.service)) !== request.expectedOrderId
      )
        conflict();
      yield* cancelCheckout(request.service, now);
      if (request.service === "runtime") {
        const binding = yield* get<Grant>(BINDING, "current");
        if (binding) {
          if (!config) conflict();
          const existing = yield* config.domain.allowance(true, binding.allowanceId);
          if (existing.status !== "closed" && existing.status !== "closing") {
            yield* config.domain.close(true, closeKey, canonical(request), existing.id, now);
          }
          yield* queueServingStop(
            organization,
            binding.allowanceId,
            Date.parse(existing.stoppedAt ?? now),
            Date.parse(now),
          );
          yield* remove(BINDING, "current");
        }
      }
      const result = { service: request.service, stoppedAt: now };
      yield* put(CANCELLATION, request.operationId, {
        ...result,
        ...(request.expectedOrderId === undefined
          ? {}
          : { expectedOrderId: request.expectedOrderId }),
      });
      return result;
    });
  }
}
