import type { Authorize, Principal } from "../core/access.ts";
import { canonical, identifier } from "../core/json.ts";
import { invalid, notFound, Problem } from "../core/problem.ts";
import { get, put, remove, type Store, scan, type Transaction } from "../storage/transaction.ts";
import { type CardAdjustment, cardClosing } from "./card-settlement.ts";
import {
  checkExposure,
  collectionBlocked,
  collectionStopsWork,
  collectionHead,
  enrollCollection,
  fundingFor,
  outstandingUsage,
  remainingExposure,
  periodHeld,
  periodUsage,
  requiredHead,
  updateCollectionDue,
  voidUnsubmittedRenewal,
} from "./collection.ts";
import { atoms, split } from "./fraction.ts";
import { accrueStanding, issueStanding } from "./invoice.ts";
import { isThreshold, wholeCents } from "./rates.ts";
import {
  recentThresholdStatements,
  sealThresholdStatement,
  type ThresholdStatement,
  thresholdStatementPage,
} from "./threshold-statements.ts";
import {
  acceptsYenWallet,
  finishWallet,
  fundWalletPeriod,
  hasWallet,
  requireBaseReceipt,
  reserveWallet,
  walletStatus,
  wholeYen,
} from "./wallet.ts";
import {
  issueWalletStatement,
  nextStatement,
  scheduleStatement,
  type WalletHistory,
  walletHistory,
} from "./wallet-history.ts";

export type Service = "management" | "runtime";
export type Meter = "hosted-runner" | "hosted-state" | "resource";
export type Consent = {
  currency: "USD" | "JPY";
  collectionMode?: "threshold-v1";
  thresholdMicros?: number;
  cardMinimumMicros?: number;
  monthlyBaseMicros?: number;
  taxMode: "inclusive";
  minimumMicros: number;
  maximumMicros: number;
  priceVersion: string;
  paymentMethodId: string;
};
// Missing orderId denotes an existing interval from before full-price
// orders. null is explicitly reserved for the independent direct-ledger API.
type Interval = { start: string; stop: string | null; orderId?: string | null };
type Account = {
  consent: Consent;
  revision?: number;
  anchor: string | null;
  intervals: Record<Service, Interval[]>;
  latestReservation: Record<Service, string | null>;
  // One current, explicitly approved cap amendment. Original orders and
  // collection attempts remain immutable; this only links the active orders
  // to the account's revised ceiling.
  capAmendment?: ThresholdCapAmendment;
};
export type ThresholdCapAmendment = {
  /** The active management order, or null, and the limit that order approved. */
  orderId: string | null;
  originalMaximumMicros: number;
  /** The active runtime order. Absent when none was active, and in older rows. */
  runtimeOrder?: { orderId: string; originalMaximumMicros: number };
  previousMaximumMicros: number;
  maximumMicros: number;
  acceptedBy: string;
  acceptedAt: string;
};
export type Period = {
  collectionMode?: "threshold-v1";
  usageSubmicros?: number;
  reservedSubmicros?: number;
  baseChargeMicros?: number;
  releasedMicros?: number;
  statementDue?: string;
  start: string;
  end: string;
  closed: boolean;
  usageMicros: number;
  reservedMicros: number;
  byService: Record<Service, UsageAmounts>;
  byApp: Record<string, UsageAmounts>;
  lineCount: number;
};
export type UsageAmounts = {
  usageMicros: number;
  reservedMicros: number;
  usageSubmicros?: number;
  reservedSubmicros?: number;
};
export type UsageBreakdown = {
  collectionMode?: "threshold-v1";
  usageSubmicros?: number;
  reservedSubmicros?: number;
  projectedSubmicros?: number;
  walletHistory?: WalletHistory;
  thresholdStatements?: ThresholdStatement[];
  currency?: "JPY";
  baseChargeMicros?: number;
  asOf: string;
  period: { start: string; end: string } | null;
  active: Record<Service, boolean>;
  usageMicros: number;
  reservedMicros: number;
  projectedMicros: number;
  minimumAdjustmentMicros: number;
  byService: Record<Service, UsageAmounts>;
  byApp: Record<string, UsageAmounts>;
  blocked: boolean;
};
export type Reservation = {
  collectionMode?: "threshold-v1";
  reservedSubmicros?: number;
  settledSubmicros?: number;
  absorbedSubmicros?: number;
  currency?: "JPY";
  id: string;
  periodStart: string;
  reservedAt: string;
  service: Service;
  meter: Meter;
  appId: string | null;
  priceVersion: string;
  reservedMicros: number;
  settledMicros: number;
  absorbedMicros: number;
  status: "reserved" | "settled" | "released";
  settlementRequest: string | null;
};
export type ReservationRequest = {
  amountSubmicros?: number;
  id: string;
  service: Service;
  meter: Meter;
  appId: string | null;
  at: string;
  priceVersion: string;
  amountMicros: number;
};
export type Invoice = {
  cardAdjustment?: CardAdjustment;
  collectionMode?: "threshold-v1";
  usageSubmicros?: number;
  totalSubmicros?: number;
  currency?: "JPY";
  baseChargeMicros?: number;
  periodStart: string;
  periodEnd: string;
  usageMicros: number;
  minimumAdjustmentMicros: number;
  totalMicros: number;
  lineCount: number;
  nextLine: number | null;
  lines: {
    operationId: string;
    service: Service;
    meter: Meter;
    appId: string | null;
    amountMicros: number;
    amountSubmicros?: number;
  }[];
  payment: "unprepared" | "pending" | "failed" | "paid";
  paymentIntentKey: string | null;
};
export type BillingView = {
  projectedSubmicros?: number;
  consent: Consent;
  active: Record<Service, boolean>;
  period: Period | null;
  projectedMicros: number;
  blocked: boolean;
};

const ACCOUNT = "billing-account",
  PERIOD = "billing-period",
  RESERVATION = "billing-reservation";
const IDEM = "billing-idempotency",
  INVOICE = "billing-invoice",
  PAYMENT_EVENT = "billing-payment-event";
function requiredId(value: string): void {
  if (!identifier(value)) invalid();
}
function micros(value: number, positive = false): void {
  if (!Number.isSafeInteger(value) || value < (positive ? 1 : 0)) invalid();
}
function add(a: number, b: number): number {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) invalid();
  return sum;
}
function instant(value: string): Date {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) invalid();
  return date;
}
function month(anchor: Date, offset: number): string {
  const first = new Date(
    Date.UTC(
      anchor.getUTCFullYear(),
      anchor.getUTCMonth() + offset,
      1,
      anchor.getUTCHours(),
      anchor.getUTCMinutes(),
    ),
  );
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(anchor.getUTCDate(), last));
  return first.toISOString();
}
export function periodBounds(anchor: string, at: string): { start: string; end: string } {
  const origin = instant(anchor),
    time = instant(at);
  if (time < origin) invalid();
  let offset =
    (time.getUTCFullYear() - origin.getUTCFullYear()) * 12 +
    time.getUTCMonth() -
    origin.getUTCMonth();
  if (month(origin, offset) > at) offset--;
  return { start: month(origin, offset), end: month(origin, offset + 1) };
}
function activeAt(intervals: Interval[], at: string): boolean {
  return intervals.some((i) => i.start <= at && (i.stop === null || at < i.stop));
}
function billable(account: Account, period: Period): boolean {
  // At the renewal instant a cancellation can follow a committed debit
  // with the same timestamp. The receipt, not interval overlap, determines
  // the prepaid fee. A cancellation committed first prevents that debit.
  if (account.consent.currency === "JPY" || isThreshold(account.consent))
    return period.baseChargeMicros !== undefined;
  return Object.values(account.intervals).some((intervals) =>
    intervals.some((i) => i.start < period.end && (i.stop === null || i.stop > period.start)),
  );
}
function validateConsent(consent: Consent) {
  requiredId(consent.priceVersion);
  requiredId(consent.paymentMethodId);
  micros(consent.maximumMicros, true);
  if (consent.taxMode !== "inclusive") invalid();
  if (isThreshold(consent)) {
    if (!wholeCents(consent.maximumMicros) || consent.maximumMicros < consent.monthlyBaseMicros)
      invalid();
    return;
  }
  if (
    Object.hasOwn(consent, "collectionMode") ||
    Object.hasOwn(consent, "thresholdMicros") ||
    Object.hasOwn(consent, "cardMinimumMicros")
  )
    invalid();
  if (consent.currency === "JPY") {
    if (
      consent.minimumMicros !== 0 ||
      !wholeYen(consent.monthlyBaseMicros) ||
      !wholeYen(consent.maximumMicros) ||
      consent.maximumMicros < consent.monthlyBaseMicros
    )
      invalid();
    return;
  }
  if (consent.currency !== "USD" || Object.hasOwn(consent, "monthlyBaseMicros")) invalid();
  micros(consent.minimumMicros, true);
  if (consent.maximumMicros < consent.minimumMicros) invalid();
}

function baseOf(consent: Consent): number {
  if (consent.currency !== "JPY" || !wholeYen(consent.monthlyBaseMicros)) conflict();
  return consent.monthlyBaseMicros;
}
function projected(a: Account, p: Period, amount: number) {
  return a.consent.currency === "JPY" || isThreshold(a.consent)
    ? add(p.baseChargeMicros ?? 0, amount)
    : Math.max(a.consent.minimumMicros, amount);
}
function* activatePeriod(a: Account, p: Period, organization?: string): Transaction<void> {
  if (isThreshold(a.consent)) {
    if (
      !organization ||
      (yield* hasWallet()) ||
      (yield* requiredHead(organization)).currentStart !== p.start
    )
      conflict();
    p.collectionMode = "threshold-v1";
    p.baseChargeMicros = a.consent.monthlyBaseMicros;
    yield* fundingFor(p, a.consent);
    yield* put(PERIOD, p.start, p);
    return;
  }
  if (a.consent.currency !== "JPY") {
    if (yield* hasWallet()) conflict();
    return;
  }
  if (!organization) conflict();
  yield* fundWalletPeriod(organization, p, baseOf(a.consent));
  if (!p.statementDue) yield* scheduleStatement(p);
  yield* put(PERIOD, p.start, p);
}

// A read never renews a subscription. An operator must debit the next base
// before admitting a new period, even when the organization uses no Runner.
function* periodFunded(a: Account, p: Period, at: string): Transaction<boolean> {
  if (isThreshold(a.consent)) {
    if (
      p.collectionMode !== "threshold-v1" ||
      at < p.start ||
      at >= p.end ||
      (yield* collectionStopsWork()) ||
      (yield* requiredHead()).currentStart !== p.start
    )
      return false;
    yield* fundingFor(p, a.consent);
    return true;
  }
  if (a.consent.currency !== "JPY") return true;
  const fee = baseOf(a.consent);
  if (p.baseChargeMicros !== fee || at < p.start || at >= p.end) return false;
  const wallet = yield* walletStatus(fee, at);
  if (wallet.suspended || wallet.fundedThrough !== p.end) return false;
  yield* requireBaseReceipt(p, fee);
  return true;
}

function ensureService(value: Service): void {
  if (value !== "management" && value !== "runtime") invalid();
}
function ensureMeter(service: Service, meter: Meter, appId: string | null): void {
  if (
    service === "runtime"
      ? meter !== "resource" || !appId
      : meter !== "hosted-runner" && meter !== "hosted-state"
  )
    invalid();
  if (appId !== null) requiredId(appId);
}
function denied(): never {
  throw new Problem(403, "forbidden");
}
function conflict(): never {
  throw new Problem(409, "billing-conflict");
}
function budget(): never {
  throw new Problem(409, "billing-limit");
}
function* auth(
  authorize: Authorize,
  principal: Principal,
  organization: string,
  billing: boolean,
  readOnly = false,
): Transaction<void> {
  if (!identifier(organization) || principal.organization !== organization) denied();
  const grants = yield* authorize(principal);
  if ((billing && !grants.billing) || (!readOnly && !grants.write)) denied();
}
function* account(): Transaction<Account> {
  const found = yield* get<Account>(ACCOUNT, "current");
  if (!found) notFound();
  return found;
}
function* idem(id: string, payload: unknown): Transaction<boolean> {
  requiredId(id);
  const encoded = canonical(payload),
    prior = yield* get<string>(IDEM, id);
  if (prior !== null) {
    if (prior !== encoded) conflict();
    return true;
  }
  yield* put(IDEM, id, encoded);
  return false;
}
function* loadPeriod(a: Account, at: string): Transaction<Period> {
  if (!a.anchor) notFound();
  const { start, end } = periodBounds(a.anchor, at);
  return (
    (yield* get<Period>(PERIOD, start)) ?? {
      start,
      end,
      closed: false,
      usageMicros: 0,
      reservedMicros: 0,
      byService: emptyServiceAmounts(),
      byApp: {},
      lineCount: 0,
    }
  );
}
function emptyAmounts(): UsageAmounts {
  return { usageMicros: 0, reservedMicros: 0 };
}
function emptyServiceAmounts(): Record<Service, UsageAmounts> {
  return { management: emptyAmounts(), runtime: emptyAmounts() };
}
function bumpBreakdown(
  p: Period,
  service: Service,
  appId: string | null,
  field: "usageMicros" | "reservedMicros",
  delta: bigint,
): void {
  if (!p.byService || !p.byApp) conflict();
  const increase = (record: UsageAmounts) => {
    const rest = field === "usageMicros" ? "usageSubmicros" : "reservedSubmicros";
    const value = atoms(record[field], record[rest]) + delta;
    if (value < 0n) conflict();
    const { micros, submicros } = split(value);
    record[field] = micros;
    if (submicros) record[rest] = submicros;
    else delete record[rest];
  };
  increase(p);
  increase(p.byService[service]);
  if (appId !== null) {
    let appAmounts = Object.hasOwn(p.byApp, appId) ? p.byApp[appId] : undefined;
    if (!appAmounts) {
      appAmounts = emptyAmounts();
      p.byApp[appId] = appAmounts;
    }
    increase(appAmounts);
  }
}
const DELINQUENT = "billing-delinquent",
  LINES = "billing-lines";
export function* blocked(): Transaction<boolean> {
  return (yield* scan(DELINQUENT, "", null, 1)).length > 0 || (yield* collectionBlocked());
}
/** Whether money owed stops the work of an approved service. `blocked()` also
 * covers an unsettled charge and refuses new agreements and changed terms. */
export function* workBlocked(): Transaction<boolean> {
  return (yield* scan(DELINQUENT, "", null, 1)).length > 0 || (yield* collectionStopsWork());
}
function lineKey(start: string, position: number) {
  return start + ":" + String(position).padStart(16, "0");
}
function* readLines(
  start: string,
  after: number,
  count: number,
  limit: number,
): Transaction<Pick<Invoice, "lines" | "nextLine">> {
  if (
    !Number.isSafeInteger(after) ||
    after < 0 ||
    after > count ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    invalid();
  const rows = yield* scan<Invoice["lines"][number]>(
    LINES,
    start + ":",
    lineKey(start, after),
    limit,
  );
  if (
    rows.length !== Math.min(limit, count - after) ||
    rows.some((row, i) => row.key !== lineKey(start, after + i + 1))
  )
    throw new Error("Missing invoice detail");
  return {
    lines: rows.map((row) => row.value),
    nextLine: after + rows.length < count ? after + rows.length : null,
  };
}

// Checkout composes these operations with an order in the same organization transaction.
// The revision fences approvals prepared before another purchase or cancellation.
export function* checkoutState(at: string): Transaction<{
  consent: Consent | null;
  active: Record<Service, boolean>;
  revision: number;
  anchor: string | null;
}> {
  instant(at);
  const a = yield* get<Account>(ACCOUNT, "current");
  return {
    consent: a?.consent ?? null,
    active: {
      management: a ? activeAt(a.intervals.management, at) : false,
      runtime: a ? activeAt(a.intervals.runtime, at) : false,
    },
    revision: a?.revision ?? 0,
    anchor: a?.anchor ?? null,
  };
}

// Used for new metered work even when the offering has no up-front action fee.
export function* runtimeAvailable(at: string, version: string): Transaction<boolean> {
  instant(at);
  const a = yield* get<Account>(ACCOUNT, "current");
  if (
    !a?.anchor ||
    a.consent.priceVersion !== version ||
    !activeAt(a.intervals.runtime, at) ||
    (yield* workBlocked())
  )
    return false;
  const period = yield* loadPeriod(a, at);
  if (period.closed || !(yield* periodFunded(a, period, at))) return false;
  if (isThreshold(a.consent))
    return (
      periodUsage(period) + periodHeld(period) + atoms(a.consent.monthlyBaseMicros) <
      atoms(a.consent.maximumMicros)
    );
  const used = add(period.usageMicros, period.reservedMicros);
  return (
    (a.consent.currency === "JPY" ? projected(a, period, used) : used) < a.consent.maximumMicros
  );
}

export function* activeOrderId(service: Service): Transaction<string | null> {
  const a = yield* account();
  const interval = a.intervals[service].at(-1);
  if (!interval || interval.stop !== null || interval.orderId === undefined) conflict();
  return interval.orderId;
}

export function* thresholdCapAmendment(): Transaction<ThresholdCapAmendment | null> {
  return (yield* get<Account>(ACCOUNT, "current"))?.capAmendment ?? null;
}

/** The limit that an active order approved, when the amendment names it. */
export function amendedMaximum(
  amendment: ThresholdCapAmendment | null | undefined,
  service: Service,
  orderId: string,
): number | null {
  const named = service === "management" ? amendment : amendment?.runtimeOrder;
  return named?.orderId === orderId ? named.originalMaximumMicros : null;
}

export function* thresholdCapClockCurrent(at: string): Transaction<boolean> {
  instant(at);
  const a = yield* get<Account>(ACCOUNT, "current");
  return (
    !!a &&
    (a.capAmendment === undefined ||
      (typeof a.capAmendment.acceptedAt === "string" &&
        Number.isFinite(Date.parse(a.capAmendment.acceptedAt)) &&
        new Date(a.capAmendment.acceptedAt).toISOString() === a.capAmendment.acceptedAt &&
        at >= a.capAmendment.acceptedAt)) &&
    Object.values(a.intervals).every((intervals) => {
      const last = intervals.at(-1);
      return !last || (last.start <= at && (last.stop === null || last.stop <= at));
    }) &&
    Object.values(a.latestReservation).every((last) => last === null || last <= at)
  );
}

export function* thresholdCapPriorPeriodSettled(
  anchor: string,
  start: string,
): Transaction<boolean> {
  if (start === anchor) return true;
  const previous = periodBounds(anchor, new Date(Date.parse(start) - 1).toISOString());
  const p = yield* get<Period>(PERIOD, previous.start);
  // A skipped empty month need not have a row. Any existing previous row must
  // have been fully closed before a new funded period is amended.
  return p === null || (p.closed && periodHeld(p) === 0n);
}

// The operator's private review/apply flow calls this in the same
// organization transaction as its current-permission and order checks.
// Usage is deliberately re-read here instead of being frozen into a review:
// leases may settle between review and apply.
export function* amendThresholdCap(
  at: string,
  expectedRevision: number,
  maximumMicros: number,
  orders: Record<Service, { id: string; originalMaximumMicros: number } | null>,
  acceptedBy: string,
): Transaction<void> {
  instant(at);
  const a = yield* account();
  if (
    !isThreshold(a.consent) ||
    !a.anchor ||
    at < a.anchor ||
    a.revision !== expectedRevision ||
    !wholeCents(maximumMicros) ||
    maximumMicros < a.consent.monthlyBaseMicros ||
    maximumMicros === a.consent.maximumMicros ||
    !identifier(acceptedBy) ||
    acceptedBy === "anonymous" ||
    !(yield* thresholdCapClockCurrent(at)) ||
    // The running Allowance can only grow.
    (orders.runtime !== null && maximumMicros < a.consent.maximumMicros) ||
    (yield* blocked())
  )
    conflict();
  for (const service of ["management", "runtime"] as const) {
    const order = orders[service];
    if (activeAt(a.intervals[service], at) !== (order !== null)) conflict();
    if (!order) continue;
    const last = a.intervals[service].at(-1);
    const original = amendedMaximum(a.capAmendment, service, order.id);
    if (
      !last ||
      last.stop !== null ||
      last.orderId !== order.id ||
      !identifier(order.id) ||
      order.originalMaximumMicros !== (original ?? a.consent.maximumMicros) ||
      (original !== null && a.capAmendment?.maximumMicros !== a.consent.maximumMicros)
    )
      conflict();
  }
  const bounds = periodBounds(a.anchor, at);
  if (!(yield* thresholdCapPriorPeriodSettled(a.anchor, bounds.start))) conflict();
  const h = yield* requiredHead();
  if (h.currentStart !== bounds.start || h.outstanding !== null || h.enrollment !== null || h.due)
    conflict();
  const p = yield* loadPeriod(a, at);
  if (p.closed || !(yield* periodFunded(a, p, at))) conflict();
  if (periodUsage(p) + periodHeld(p) + atoms(a.consent.monthlyBaseMicros) > atoms(maximumMicros))
    throw new Problem(409, "billing-limit");
  const next = expectedRevision + 1;
  if (!Number.isSafeInteger(next)) conflict();
  const previousMaximumMicros = a.consent.maximumMicros;
  a.consent = { ...a.consent, maximumMicros };
  a.revision = next;
  a.capAmendment = {
    orderId: orders.management?.id ?? null,
    originalMaximumMicros: orders.management?.originalMaximumMicros ?? previousMaximumMicros,
    ...(orders.runtime
      ? {
          runtimeOrder: {
            orderId: orders.runtime.id,
            originalMaximumMicros: orders.runtime.originalMaximumMicros,
          },
        }
      : {}),
    previousMaximumMicros,
    maximumMicros,
    acceptedBy,
    acceptedAt: at,
  };
  yield* put(ACCOUNT, "current", a);
}

// Quotes and approvals must agree on which terms may change. Check interval
// boundaries even when the clock moves back before a previous activation.
function* purchaseAccount(
  consent: Consent,
  services: Service[],
  at: string,
): Transaction<Account | null> {
  const a = yield* get<Account>(ACCOUNT, "current");
  if (!a) {
    if (consent.currency === "USD" && (yield* hasWallet())) conflict();
    if (consent.currency === "JPY" && !(yield* acceptsYenWallet())) conflict();
    if (!isThreshold(consent) && (yield* collectionHead()) !== null) conflict();
    return null;
  }
  if (canonical({ ...a.consent, priceVersion: consent.priceVersion }) !== canonical(consent))
    conflict();
  const changed = a.consent.priceVersion !== consent.priceVersion;
  if (changed && !a.anchor) conflict();
  const histories = changed
    ? Object.values(a.intervals)
    : services.map((service) => a.intervals[service]);
  for (const intervals of histories) {
    const last = intervals.at(-1);
    if (last && (last.stop === null || last.stop > at || last.start > at)) conflict();
  }
  return a;
}

export function* purchaseRevision(
  consent: Consent,
  services: Service[],
  at: string,
): Transaction<number> {
  return (yield* purchaseAccount(consent, services, at))?.revision ?? 0;
}

// Reserve the identity of a new agreement before the first external payment.
// No service interval or spending authority exists until activation commits.
export function* prepareThresholdPurchase(
  organization: string,
  consent: Consent,
  services: Service[],
  at: string,
  expectedRevision: number,
  orderId: string,
  approval: string,
  limitMicros: number,
): Transaction<boolean> {
  if (!isThreshold(consent)) invalid();
  validateConsent(consent);
  const existing = yield* purchaseAccount(consent, services, at);
  if ((existing?.revision ?? 0) !== expectedRevision || (yield* blocked())) conflict();
  const a: Account = existing ?? {
    consent,
    anchor: new Date(Math.floor(Date.parse(at) / 60000) * 60000).toISOString(),
    revision: 0,
    intervals: { management: [], runtime: [] },
    latestReservation: { management: null, runtime: null },
  };
  const p = yield* loadPeriod(a, at);
  if (p.closed) conflict();
  if (p.baseChargeMicros !== undefined) {
    if (!(yield* periodFunded(a, p, at))) conflict();
    return false;
  }
  if (existing && !(yield* collectionHead())) conflict();
  yield* enrollCollection(organization, consent, limitMicros, p.start, {
    orderId,
    approval,
    approvedAt: at,
  });
  if (!existing) yield* put(ACCOUNT, "current", a);
  return true;
}

export function* replaceThresholdPaymentMethod(
  paymentMethodId: string,
  invalidatePendingQuotes = false,
): Transaction<void> {
  requiredId(paymentMethodId);
  const a = yield* account();
  if (!isThreshold(a.consent)) conflict();
  const updated: Consent = { ...a.consent, paymentMethodId };
  validateConsent(updated);
  if (a.consent.paymentMethodId === paymentMethodId) return;
  a.consent = updated;
  // Active mandate changes fence quotes prepared against the prior card.
  // An initial activation retry retains its approved order's revision.
  if (invalidatePendingQuotes) {
    const next = (a.revision ?? 0) + 1;
    if (!Number.isSafeInteger(next)) conflict();
    a.revision = next;
  }
  yield* put(ACCOUNT, "current", a);
}

// Clear an uncommitted initial threshold account after a definitively failed
// activation is abandoned. Historical accounts retain their ledger and anchor.
export function* resetAbandonedActivation(at: string): Transaction<void> {
  instant(at);
  const a = yield* get<Account>(ACCOUNT, "current");
  if (
    !a ||
    !isThreshold(a.consent) ||
    activeAt(a.intervals.management, at) ||
    activeAt(a.intervals.runtime, at) ||
    a.intervals.management.some((i) => i.stop === null) ||
    a.intervals.runtime.some((i) => i.stop === null)
  )
    conflict();
  const hasHistory =
    a.intervals.management.length > 0 ||
    a.intervals.runtime.length > 0 ||
    a.latestReservation.management !== null ||
    a.latestReservation.runtime !== null ||
    (a.revision ?? 0) !== 0 ||
    (yield* scan(PERIOD, "", null, 1)).length > 0 ||
    (yield* scan(INVOICE, "", null, 1)).length > 0 ||
    (yield* scan(RESERVATION, "", null, 1)).length > 0;
  if (!hasHistory) yield* remove(ACCOUNT, "current");
}

// The initial period starts when the paid service can actually be opened,
// even when a challenge or a host outage lasts past the proposed renewal.
export function* fundedPeriodStart(now: string, initial: boolean): Transaction<string> {
  const a = yield* account();
  if (!a.anchor || !isThreshold(a.consent) || now < a.anchor) conflict();
  if (initial && !a.intervals.management.length && !a.intervals.runtime.length) {
    a.anchor = new Date(Math.floor(Date.parse(now) / 60000) * 60000).toISOString();
    yield* put(ACCOUNT, "current", a);
  }
  return periodBounds(a.anchor, now).start;
}

export function* openThresholdPeriod(organization: string, start: string): Transaction<Period> {
  const a = yield* account();
  if (!isThreshold(a.consent)) conflict();
  const p = yield* loadPeriod(a, start);
  if (p.start !== start || p.closed) conflict();
  yield* activatePeriod(a, p, organization);
  return p;
}

export function* thresholdPeriod(start: string): Transaction<Period> {
  const a = yield* account();
  if (!isThreshold(a.consent)) conflict();
  const p = yield* loadPeriod(a, start);
  if (p.start !== start || p.closed || p.collectionMode !== "threshold-v1") conflict();
  yield* fundingFor(p, a.consent);
  return p;
}

function checkReservationCurrency(p: Period, r: Reservation) {
  if (
    p.collectionMode !== r.collectionMode ||
    (r.currency === "JPY") !== (p.baseChargeMicros !== undefined && !p.collectionMode) ||
    (r.collectionMode && r.currency !== undefined) ||
    (!r.collectionMode && (r.reservedSubmicros || r.settledSubmicros || r.absorbedSubmicros))
  )
    conflict();
}

export function* activateCheckout(
  consent: Consent,
  services: Service[],
  at: string,
  expectedRevision: number,
  orderId: string,
  organization?: string,
): Transaction<void> {
  requiredId(orderId);
  instant(at);
  if (!services.length || new Set(services).size !== services.length) invalid();
  for (const service of services) ensureService(service);
  validateConsent(consent);
  let a = yield* purchaseAccount(consent, services, at);
  if ((a?.revision ?? 0) !== expectedRevision) conflict();
  if (!a) {
    a = {
      consent,
      revision: 0,
      anchor: null,
      intervals: { management: [], runtime: [] },
      latestReservation: { management: null, runtime: null },
    };
  }
  if (yield* blocked()) throw new Problem(409, "payment-delinquent");
  if (!a.anchor) a.anchor = new Date(Math.floor(Date.parse(at) / 60000) * 60000).toISOString();
  if (at < a.anchor) conflict();
  const p = yield* loadPeriod(a, at);
  if (p.closed) conflict();
  // Keep the anchor, usage, reservations and previous order links. Only an
  // exact approval in this transaction may adopt a replacement price version.
  a.consent = consent;
  yield* activatePeriod(a, p, organization);
  for (const service of services) a.intervals[service].push({ start: at, stop: null, orderId });
  a.revision = expectedRevision + 1;
  yield* put(ACCOUNT, "current", a);
}

export function* cancelCheckout(service: Service, at: string): Transaction<void> {
  ensureService(service);
  instant(at);
  const a = yield* account();
  const interval = a.intervals[service].at(-1);
  if (
    !interval ||
    interval.stop !== null ||
    at <= interval.start ||
    (a.latestReservation[service] !== null && at <= a.latestReservation[service])
  )
    conflict();
  const p = yield* loadPeriod(a, at);
  if (p.closed) conflict();
  interval.stop = at;
  if (
    isThreshold(a.consent) &&
    !activeAt(a.intervals.management, at) &&
    !activeAt(a.intervals.runtime, at)
  )
    yield* voidUnsubmittedRenewal(at);
  a.revision = (a.revision ?? 0) + 1;
  yield* put(ACCOUNT, "current", a);
}

// Internal scheduling primitive. The checkout re-reads the signed-off orders
// in this transaction. Only a current open interval can authorize a debit.
export function* renewActiveWallet(organization: string, at: string): Transaction<string | null> {
  instant(at);
  const a = yield* account();
  if (a.consent.currency !== "JPY" || !a.anchor || at < a.anchor) conflict();
  const open = Object.values(a.intervals).some((history) => {
    const last = history.at(-1);
    return last && last.stop === null && last.orderId && last.start <= at;
  });
  if (!open) return null;
  if (yield* blocked()) throw new Problem(409, "payment-delinquent");
  const p = yield* loadPeriod(a, at);
  if (p.closed) conflict();
  if (!(yield* periodFunded(a, p, at))) yield* activatePeriod(a, p, organization);
  return p.end;
}

export function* closePeriod(
  organization: string,
  periodStart: string,
  at: string,
  receiptUrl?: (organization: string, periodStart: string) => string,
  closeKind?: "renewal" | "final",
): Transaction<Invoice> {
  instant(periodStart);
  instant(at);
  const a = yield* account();
  if (!a.anchor || periodBounds(a.anchor, periodStart).start !== periodStart) invalid();
  const p = yield* loadPeriod(a, periodStart);
  if (at < p.end || periodHeld(p) !== 0n) conflict();
  const existing = yield* get<Invoice>(INVOICE, periodStart);
  if (existing) return existing;
  p.closed = true;
  const adjustment = billable(a, p) ? Math.max(0, a.consent.minimumMicros - p.usageMicros) : 0;
  const services = p.byService;
  if (
    atoms(services.management.usageMicros, services.management.usageSubmicros) +
      atoms(services.runtime.usageMicros, services.runtime.usageSubmicros) !==
    periodUsage(p)
  )
    conflict();
  const wallet = a.consent.currency === "JPY";
  const base = p.baseChargeMicros ?? 0;
  if (wallet && (base || p.usageMicros || p.lineCount))
    yield* requireBaseReceipt(p, baseOf(a.consent));
  const consent = a.consent;
  const threshold = isThreshold(consent);
  let card: ReturnType<typeof cardClosing> | undefined;
  if (threshold) {
    if (consent.cardMinimumMicros !== undefined) {
      if (!closeKind) conflict();
      card = cardClosing(
        periodUsage(p),
        consent.cardMinimumMicros,
        consent.thresholdMicros,
        closeKind === "final",
      );
    }
    // A failed or missing transfer cannot be converted into an adjustment.
    if ((yield* outstandingUsage(p, consent)) !== (card?.waived ?? 0n) || !base) conflict();
  } else if (!wallet && base !== 0) conflict();
  const total = split(periodUsage(p) + atoms(adjustment) + atoms(base) - (card?.waived ?? 0n));
  const first = yield* readLines(p.start, 0, p.lineCount, 64);
  const invoice: Invoice = {
    ...(wallet ? { currency: "JPY" as const, baseChargeMicros: base } : {}),
    ...(threshold ? { collectionMode: "threshold-v1" as const, baseChargeMicros: base } : {}),
    ...(card ? { cardAdjustment: card.adjustment } : {}),
    ...(p.usageSubmicros ? { usageSubmicros: p.usageSubmicros } : {}),
    ...(total.submicros ? { totalSubmicros: total.submicros } : {}),
    periodStart: p.start,
    periodEnd: p.end,
    usageMicros: p.usageMicros,
    minimumAdjustmentMicros: adjustment,
    totalMicros: total.micros,
    ...first,
    lineCount: p.lineCount,
    payment: wallet || threshold ? "paid" : "unprepared",
    paymentIntentKey: null,
  };
  if (periodUsage(p) + atoms(adjustment) + atoms(base) > atoms(a.consent.maximumMicros)) conflict();
  const url = receiptUrl?.(organization, periodStart) ?? null;
  if (
    url !== null &&
    (!url.startsWith("https://") || new URL(url).username || new URL(url).password)
  )
    invalid();
  yield* issueStanding(invoice, at, url);
  if (wallet && base > 0) yield* issueWalletStatement(p, invoice);
  if (threshold) yield* sealThresholdStatement(p, invoice);
  yield* put(PERIOD, periodStart, p);
  yield* put(INVOICE, periodStart, invoice);
  return invoice;
}

/** One prepaid close per invocation, with independent retries for unreported holds.
 * Internal operator clock only. An account read never invokes this operation. */
export async function advanceWalletStatements(
  store: Store,
  organization: string,
  at: string,
  delaySeconds: number,
): Promise<number | null> {
  const now = instant(at).getTime();
  if (
    !identifier(organization) ||
    !Number.isSafeInteger(delaySeconds) ||
    delaySeconds < 0 ||
    !Number.isSafeInteger(delaySeconds * 1000)
  )
    invalid();
  const retryMs = 15 * 60_000;
  const reportAt = (ticket: { end: string }) => {
    const ready = Date.parse(ticket.end) + delaySeconds * 1000;
    if (!Number.isSafeInteger(ready) || ready > 8_640_000_000_000_000) invalid();
    return ready;
  };
  // The first wake also checks whether old work is still using this
  // period’s headroom. A later ticket already stores its exact wake.
  const when = (ticket: { at: string; end: string }) =>
    ticket.at === ticket.end
      ? Math.min(reportAt(ticket), Date.parse(ticket.end) + retryMs)
      : Date.parse(ticket.at);
  return store.transact(organization, function* () {
    const due = yield* nextStatement();
    if (!due) return null;
    if (Date.parse(due.at) > now) return when(due);
    const current = yield* account();
    if (current.consent.currency !== "JPY") conflict();
    const p = yield* get<Period>(PERIOD, due.start);
    if (
      !p ||
      p.start !== due.start ||
      p.end !== due.end ||
      p.statementDue !== due.at ||
      p.closed ||
      !p.baseChargeMicros
    )
      conflict();
    const ready = reportAt(due);
    if (now < ready || p.reservedMicros !== 0) {
      // A reporting delay may span months. Surface late captures and releases
      // to the renewal driver within 15 minutes without closing a bill early.
      const deadline =
        now >= ready
          ? now + retryMs
          : p.byService.runtime.reservedMicros > 0
            ? Math.min(ready, now + retryMs)
            : ready;
      yield* scheduleStatement(p, new Date(deadline).toISOString());
      yield* put(PERIOD, p.start, p);
    } else {
      yield* closePeriod(organization, due.start, at);
    }
    const next = yield* nextStatement();
    return next ? Math.max(now + 250, when(next)) : null;
  });
}

export class BillingLedger {
  constructor(
    private readonly store: Store,
    private readonly authorize: Authorize,
    private readonly receiptUrl?: (organization: string, periodStart: string) => string,
  ) {}

  *authorizeTransaction(
    principal: Principal,
    organization: string,
    billing = false,
  ): Transaction<void> {
    yield* auth(this.authorize, principal, organization, billing);
  }

  async consent(
    principal: Principal,
    organization: string,
    operationId: string,
    value: Consent,
  ): Promise<Consent> {
    const authorize = this.authorize;
    return this.store.transact(organization, function* () {
      yield* auth(authorize, principal, organization, true);
      validateConsent(value);
      // A JPY subscription must be authorized by an exact priced order.
      if (
        value.currency !== "USD" ||
        isThreshold(value) ||
        (yield* hasWallet()) ||
        (yield* collectionHead()) !== null
      )
        conflict();
      const prior = yield* get<Account>(ACCOUNT, "current");
      if (prior) {
        if (canonical(prior.consent) !== canonical(value)) conflict();
        yield* idem(operationId, { type: "consent", value });
        return prior.consent;
      }
      yield* idem(operationId, { type: "consent", value });
      yield* put(ACCOUNT, "current", {
        consent: value,
        revision: 0,
        anchor: null,
        intervals: { management: [], runtime: [] },
        latestReservation: { management: null, runtime: null },
      } satisfies Account);
      return value;
    });
  }

  async start(
    principal: Principal,
    organization: string,
    operationId: string,
    service: Service,
    at: string,
  ): Promise<void> {
    const authorize = this.authorize;
    return this.store.transact(organization, function* () {
      yield* auth(authorize, principal, organization, true);
      ensureService(service);
      instant(at);
      const a = yield* account();
      if (yield* idem(operationId, { type: "start", service, at })) return;
      if (a.consent.currency === "JPY" || isThreshold(a.consent)) conflict();
      if (
        activeAt(a.intervals[service], at) ||
        a.intervals[service].some((i) => i.start > at || (i.stop !== null && i.stop > at))
      )
        conflict();
      if (!a.anchor) a.anchor = new Date(Math.floor(Date.parse(at) / 60000) * 60000).toISOString();
      if (at < a.anchor) conflict();
      const p = yield* loadPeriod(a, at);
      if (p.closed) conflict();
      a.intervals[service].push({ start: at, stop: null, orderId: null });
      a.revision = (a.revision ?? 0) + 1;
      yield* put(ACCOUNT, "current", a);
    });
  }

  async stop(
    principal: Principal,
    organization: string,
    operationId: string,
    service: Service,
    at: string,
  ): Promise<void> {
    const authorize = this.authorize;
    return this.store.transact(organization, function* () {
      yield* auth(authorize, principal, organization, true);
      ensureService(service);
      instant(at);
      const a = yield* account();
      if (yield* idem(operationId, { type: "stop", service, at })) return;
      if (isThreshold(a.consent)) conflict();
      const interval = a.intervals[service].at(-1);
      if (
        !interval ||
        interval.stop !== null ||
        at <= interval.start ||
        (a.latestReservation[service] !== null && at <= a.latestReservation[service])
      )
        conflict();
      const p = yield* loadPeriod(a, at);
      if (p.closed) conflict();
      interval.stop = at;
      a.revision = (a.revision ?? 0) + 1;
      yield* put(ACCOUNT, "current", a);
    });
  }

  async serviceFunded(principal: Principal, organization: string, service: Service, at: string) {
    return this.store.transact(organization, () =>
      this.serviceFundedTransaction(principal, organization, service, at),
    );
  }

  /** Recheck a service inside issuance of an already funded execution window.
   * Using the last reserved unit requires no additional spending headroom. */
  *serviceFundedTransaction(
    principal: Principal,
    organization: string,
    service: Service,
    at: string,
  ): Transaction<boolean> {
    yield* auth(this.authorize, principal, organization, false, true);
    ensureService(service);
    instant(at);
    const a = yield* get<Account>(ACCOUNT, "current");
    if (
      !a?.anchor ||
      at < a.anchor ||
      !activeAt(a.intervals[service], at) ||
      (yield* workBlocked())
    )
      return false;
    const p = yield* loadPeriod(a, at);
    return !p.closed && (yield* periodFunded(a, p, at));
  }

  async reserve(
    principal: Principal,
    organization: string,
    input: ReservationRequest,
  ): Promise<Reservation> {
    return this.store.transact(organization, () =>
      this.reserveTransaction(principal, organization, input),
    );
  }

  // Compose with a metering record inside the caller's organization transaction.
  *reserveTransaction(
    principal: Principal,
    organization: string,
    input: ReservationRequest,
  ): Transaction<Reservation> {
    return yield* this.reserveAt(principal, organization, input, input.at);
  }

  /** Internal allocator only. Budget belongs to the covered period, while the
   * cancellation clock advances at actual admission. The paired Settlement
   * hold still requires a final reading or a proven pre-start release. */
  *reserveMeteredWindow(
    principal: Principal,
    organization: string,
    input: ReservationRequest,
    fundedAt: string,
  ): Transaction<Reservation> {
    if (input.service !== "runtime" || input.meter !== "resource" || !input.id.startsWith("meter_"))
      invalid();
    return yield* this.reserveAt(principal, organization, input, fundedAt);
  }

  /** Internal threshold-v1 admission quote in 1e-8 USD units. The following
   * reservation must occur in the same organization transaction. */
  *remainingMeteredAtomsTransaction(
    principal: Principal,
    organization: string,
    priceVersion: string,
    at: string,
    fundedAt: string,
  ): Transaction<bigint> {
    yield* auth(this.authorize, principal, organization, false);
    instant(at);
    instant(fundedAt);
    if (fundedAt > at) invalid();
    const a = yield* account();
    if (!isThreshold(a.consent) || priceVersion !== a.consent.priceVersion) conflict();
    const interval = a.intervals.runtime.at(-1);
    if (!interval || interval.stop !== null || fundedAt < interval.start) conflict();
    if (yield* workBlocked()) throw new Problem(409, "payment-delinquent");
    const p = yield* loadPeriod(a, at);
    if (p.closed || !(yield* periodFunded(a, p, fundedAt)))
      throw new Problem(409, "payment-required");
    const monthly =
      atoms(a.consent.maximumMicros) -
      atoms(a.consent.monthlyBaseMicros) -
      periodUsage(p) -
      periodHeld(p);
    const h = yield* requiredHead(organization);
    if (h.currentStart !== p.start) conflict();
    const exposure = yield* remainingExposure(h, p, a.consent);
    const remaining = monthly < exposure ? monthly : exposure;
    return remaining > 0n ? remaining : 0n;
  }

  private *reserveAt(
    principal: Principal,
    organization: string,
    input: ReservationRequest,
    admittedAt: string,
  ): Transaction<Reservation> {
    yield* auth(this.authorize, principal, organization, false);
    requiredId(input.id);
    requiredId(input.priceVersion);
    ensureService(input.service);
    ensureMeter(input.service, input.meter, input.appId);
    instant(input.at);
    instant(admittedAt);
    if (admittedAt > input.at) invalid();
    const fingerprint = canonical(admittedAt === input.at ? input : { input, admittedAt });
    const requested = atoms(input.amountMicros, input.amountSubmicros);
    if (requested === 0n) invalid();
    const a = yield* account();
    const threshold = isThreshold(a.consent);
    if (!threshold && input.amountSubmicros !== undefined) invalid();
    const existing = yield* get<Reservation>(RESERVATION, input.id);
    if (existing) {
      const original = yield* get<string>(IDEM, `request.${input.id}`);
      if (original !== fingerprint) conflict();
      return existing;
    }
    const currentInterval = a.intervals[input.service].at(-1);
    if (
      input.priceVersion !== a.consent.priceVersion ||
      !currentInterval ||
      currentInterval.stop !== null ||
      admittedAt < currentInterval.start
    )
      conflict();
    if (yield* workBlocked()) throw new Problem(409, "payment-delinquent");
    const p = yield* loadPeriod(a, input.at);
    if (p.closed) conflict();
    if (isThreshold(a.consent)) {
      if (!(yield* periodFunded(a, p, admittedAt))) throw new Problem(409, "payment-required");
      if (
        periodHeld(p) + periodUsage(p) + requested + atoms(a.consent.monthlyBaseMicros) >
        atoms(a.consent.maximumMicros)
      )
        budget();
      yield* checkExposure(p, a.consent, requested);
    } else if (
      projected(a, p, add(add(p.usageMicros, p.reservedMicros), input.amountMicros)) >
      a.consent.maximumMicros
    )
      budget();
    if (a.consent.currency === "JPY") {
      if (admittedAt < p.start) throw new Problem(409, "wallet-renewal-required");
      // A subsequent release must remain representable even if all holds are returned.
      add(p.releasedMicros ?? 0, add(p.reservedMicros, input.amountMicros));
      yield* reserveWallet(organization, p, baseOf(a.consent), input.amountMicros);
    }
    const reservation: Reservation = {
      ...(a.consent.currency === "JPY" ? { currency: "JPY" as const } : {}),
      ...(threshold ? { collectionMode: "threshold-v1" as const } : {}),
      ...(input.amountSubmicros ? { reservedSubmicros: input.amountSubmicros } : {}),
      id: input.id,
      periodStart: p.start,
      reservedAt: input.at,
      service: input.service,
      meter: input.meter,
      appId: input.appId,
      priceVersion: input.priceVersion,
      reservedMicros: input.amountMicros,
      settledMicros: 0,
      absorbedMicros: 0,
      status: "reserved",
      settlementRequest: null,
    };
    bumpBreakdown(p, input.service, input.appId, "reservedMicros", requested);
    const latest = a.latestReservation[input.service];
    if (latest === null || admittedAt > latest) a.latestReservation[input.service] = admittedAt;
    yield* put(IDEM, `request.${input.id}`, fingerprint);
    yield* put(RESERVATION, input.id, reservation);
    yield* put(PERIOD, p.start, p);
    yield* put(ACCOUNT, "current", a);
    return reservation;
  }

  async settle(
    principal: Principal,
    organization: string,
    id: string,
    measuredMicros: number,
    recordedAt: string,
  ): Promise<Reservation> {
    return this.store.transact(organization, () =>
      this.settleTransaction(principal, organization, id, measuredMicros, recordedAt),
    );
  }

  *settleTransaction(
    principal: Principal,
    organization: string,
    id: string,
    measuredMicros: number,
    recordedAt: string,
    measuredSubmicros = 0,
  ): Transaction<Reservation> {
    yield* auth(this.authorize, principal, organization, false);
    return yield* finishMeasurement(id, measuredMicros, recordedAt, measuredSubmicros);
  }

  async release(principal: Principal, organization: string, id: string): Promise<Reservation> {
    return this.store.transact(organization, () =>
      this.releaseTransaction(principal, organization, id),
    );
  }

  *releaseTransaction(
    principal: Principal,
    organization: string,
    id: string,
  ): Transaction<Reservation> {
    yield* auth(this.authorize, principal, organization, false);
    return yield* releaseReservation(id);
  }

  async view(principal: Principal, organization: string, at: string): Promise<BillingView> {
    const authorize = this.authorize;
    return this.store.transact(organization, function* () {
      yield* auth(authorize, principal, organization, true, true);
      instant(at);
      const a = yield* account();
      const p = a.anchor && at >= a.anchor ? yield* loadPeriod(a, at) : null;
      const total = p ? split(periodUsage(p) + periodHeld(p)) : null;
      const active = {
        management: activeAt(a.intervals.management, at),
        runtime: activeAt(a.intervals.runtime, at),
      };
      return {
        consent: a.consent,
        active,
        period: p,
        projectedMicros: p && billable(a, p) && total ? projected(a, p, total.micros) : 0,
        ...(total?.submicros ? { projectedSubmicros: total.submicros } : {}),
        blocked:
          (yield* blocked()) ||
          (!!p && (active.management || active.runtime) && !(yield* periodFunded(a, p, at))),
      };
    });
  }

  async usageBreakdown(
    principal: Principal,
    organization: string,
    at: string,
  ): Promise<UsageBreakdown> {
    const authorize = this.authorize;
    return this.store.transact(organization, function* () {
      yield* auth(authorize, principal, organization, true, true);
      instant(at);
      const a = yield* get<Account>(ACCOUNT, "current");
      if (!a) {
        return {
          ...((yield* hasWallet())
            ? {
                currency: "JPY" as const,
                baseChargeMicros: 0,
                walletHistory: yield* walletHistory(),
              }
            : {}),
          asOf: at,
          period: null,
          active: { management: false, runtime: false },
          usageMicros: 0,
          reservedMicros: 0,
          projectedMicros: 0,
          minimumAdjustmentMicros: 0,
          byService: emptyServiceAmounts(),
          byApp: {},
          blocked: false,
        };
      }
      const active = {
        management: activeAt(a.intervals.management, at),
        runtime: activeAt(a.intervals.runtime, at),
      };
      const p = a.anchor && at >= a.anchor ? yield* loadPeriod(a, at) : null;
      const billablePeriod = p ? billable(a, p) : false;
      const usageMicros = p?.usageMicros ?? 0;
      const reservedMicros = p?.reservedMicros ?? 0;
      const total = split(
        atoms(usageMicros, p?.usageSubmicros) + atoms(reservedMicros, p?.reservedSubmicros),
      );
      const sum = total.micros;
      return {
        asOf: at,
        period: p ? { start: p.start, end: p.end } : null,
        active,
        usageMicros,
        reservedMicros,
        ...(isThreshold(a.consent)
          ? {
              collectionMode: "threshold-v1" as const,
              baseChargeMicros: p?.baseChargeMicros ?? 0,
              thresholdStatements: yield* recentThresholdStatements(),
            }
          : {}),
        ...(p?.usageSubmicros ? { usageSubmicros: p.usageSubmicros } : {}),
        ...(p?.reservedSubmicros ? { reservedSubmicros: p.reservedSubmicros } : {}),
        ...(total.submicros ? { projectedSubmicros: total.submicros } : {}),
        ...(a.consent.currency === "JPY"
          ? {
              currency: "JPY" as const,
              baseChargeMicros: p?.baseChargeMicros ?? 0,
              walletHistory: yield* walletHistory(),
            }
          : {}),
        projectedMicros: billablePeriod && p ? projected(a, p, sum) : 0,
        minimumAdjustmentMicros: billablePeriod ? Math.max(0, a.consent.minimumMicros - sum) : 0,
        byService: p?.byService ?? emptyServiceAmounts(),
        byApp: p?.byApp ?? {},
        blocked:
          (yield* blocked()) ||
          (!!p && (active.management || active.runtime) && !(yield* periodFunded(a, p, at))),
      };
    });
  }

  async statementPage(principal: Principal, organization: string, startMs: number, after: number) {
    const authorize = this.authorize;
    return this.store.transact(organization, function* () {
      yield* auth(authorize, principal, organization, true, true);
      return yield* thresholdStatementPage(startMs, after);
    });
  }

  async close(
    principal: Principal,
    organization: string,
    periodStart: string,
    at: string,
  ): Promise<Invoice> {
    const authorize = this.authorize;
    const receiptUrl = this.receiptUrl;
    return this.store.transact(organization, function* () {
      yield* auth(authorize, principal, organization, true);
      if (isThreshold((yield* account()).consent) && !(yield* get(INVOICE, periodStart)))
        conflict();
      return yield* closePeriod(organization, periodStart, at, receiptUrl);
    });
  }

  async preparePayment(
    principal: Principal,
    organization: string,
    periodStart: string,
    intentKey: string,
  ): Promise<Invoice> {
    const authorize = this.authorize;
    return this.store.transact(organization, function* () {
      yield* auth(authorize, principal, organization, true);
      requiredId(intentKey);
      instant(periodStart);
      const invoice = yield* get<Invoice>(INVOICE, periodStart);
      if (!invoice) notFound();
      if (invoice.currency === "JPY" || invoice.collectionMode) {
        if (invoice.payment !== "paid" || invoice.paymentIntentKey !== null) conflict();
        return invoice;
      }
      if (invoice.paymentIntentKey && invoice.paymentIntentKey !== intentKey) conflict();
      if (!invoice.paymentIntentKey) {
        if (yield* get("billing-intent", intentKey)) conflict();
        yield* put("billing-intent", intentKey, periodStart);
        invoice.paymentIntentKey = intentKey;
        invoice.payment = invoice.totalMicros === 0 ? "paid" : "pending";
        yield* put(INVOICE, periodStart, invoice);
      }
      return invoice;
    });
  }

  async recordPaymentEvent(
    principal: Principal,
    organization: string,
    periodStart: string,
    intentKey: string,
    eventId: string,
    outcome: "paid" | "failed",
  ): Promise<Invoice> {
    const authorize = this.authorize;
    return this.store.transact(organization, function* () {
      yield* auth(authorize, principal, organization, true);
      requiredId(intentKey);
      requiredId(eventId);
      instant(periodStart);
      if (outcome !== "paid" && outcome !== "failed") invalid();
      const invoice = yield* get<Invoice>(INVOICE, periodStart);
      if (!invoice) notFound();
      if (
        invoice.currency === "JPY" ||
        invoice.collectionMode ||
        invoice.paymentIntentKey !== intentKey ||
        invoice.totalMicros === 0
      )
        conflict();
      const prior = yield* get<string>(PAYMENT_EVENT, eventId);
      const event = canonical({ periodStart, intentKey, outcome });
      if (prior !== null && prior !== event) conflict();
      if (prior === null) yield* put(PAYMENT_EVENT, eventId, event);
      if (invoice.payment !== "paid") invoice.payment = outcome;
      if (invoice.payment === "failed") yield* put(DELINQUENT, periodStart, true);
      else yield* remove(DELINQUENT, periodStart);
      yield* put(INVOICE, periodStart, invoice);
      return invoice;
    });
  }

  async invoiceLines(
    principal: Principal,
    organization: string,
    periodStart: string,
    after = 0,
    limit = 64,
  ) {
    const authorize = this.authorize;
    return this.store.transact(organization, function* () {
      yield* auth(authorize, principal, organization, true, true);
      instant(periodStart);
      const invoice = yield* get<Invoice>(INVOICE, periodStart);
      if (!invoice) notFound();
      return yield* readLines(periodStart, after, invoice.lineCount, limit);
    });
  }

  async invoice(principal: Principal, organization: string, periodStart: string): Promise<Invoice> {
    const authorize = this.authorize;
    return this.store.transact(organization, function* () {
      yield* auth(authorize, principal, organization, true, true);
      instant(periodStart);
      const invoice = yield* get<Invoice>(INVOICE, periodStart);
      if (!invoice) notFound();
      return invoice;
    });
  }
}

// A cancelled hold returns capacity without creating a usage line.
export function* releaseReservation(id: string): Transaction<Reservation> {
  requiredId(id);
  const r = yield* get<Reservation>(RESERVATION, id);
  if (!r) notFound();
  if (r.status === "released") return r;
  if (r.status !== "reserved") conflict();
  const p = yield* get<Period>(PERIOD, r.periodStart);
  if (!p || p.closed) conflict();
  checkReservationCurrency(p, r);
  if (r.currency === "JPY") {
    p.releasedMicros = add(p.releasedMicros ?? 0, r.reservedMicros);
    yield* finishWallet(r.reservedMicros, 0);
  }
  bumpBreakdown(
    p,
    r.service,
    r.appId,
    "reservedMicros",
    -atoms(r.reservedMicros, r.reservedSubmicros),
  );
  r.status = "released";
  yield* put(RESERVATION, id, r);
  yield* put(PERIOD, p.start, p);
  return r;
}

// Only a confirmed internal receipt can finish an already authorized reservation.
export function* finishMeasurement(
  id: string,
  measuredMicros: number,
  recordedAt: string,
  measuredSubmicros = 0,
): Transaction<Reservation> {
  requiredId(id);
  micros(measuredMicros);
  instant(recordedAt);
  const r = yield* get<Reservation>(RESERVATION, id);
  if (!r) notFound();
  if (recordedAt < r.reservedAt) invalid();
  const measured = atoms(measuredMicros, measuredSubmicros);
  if (measuredSubmicros && !r.collectionMode) invalid();
  const request = canonical({
    measuredMicros,
    recordedAt,
    ...(measuredSubmicros ? { measuredSubmicros } : {}),
  });
  if (r.status !== "reserved") {
    if (r.status === "settled" && r.settlementRequest === request) return r;
    conflict();
  }
  const p = yield* get<Period>(PERIOD, r.periodStart);
  if (!p || p.closed) conflict();
  r.status = "settled";
  r.settlementRequest = request;
  const held = atoms(r.reservedMicros, r.reservedSubmicros);
  const applied = measured > held ? held : measured;
  const settled = split(applied),
    absorbed = split(measured - applied);
  r.settledMicros = settled.micros;
  if (settled.submicros) r.settledSubmicros = settled.submicros;
  r.absorbedMicros = absorbed.micros;
  if (absorbed.submicros) r.absorbedSubmicros = absorbed.submicros;
  checkReservationCurrency(p, r);
  if (r.currency === "JPY") {
    p.releasedMicros = add(p.releasedMicros ?? 0, r.reservedMicros - r.settledMicros);
    yield* finishWallet(r.reservedMicros, r.settledMicros);
  }
  bumpBreakdown(p, r.service, r.appId, "reservedMicros", -held);
  bumpBreakdown(p, r.service, r.appId, "usageMicros", applied);
  p.lineCount = add(p.lineCount, 1);
  yield* put(LINES, lineKey(p.start, p.lineCount), {
    operationId: id,
    service: r.service,
    meter: r.meter,
    appId: r.appId,
    amountMicros: r.settledMicros,
    ...(r.settledSubmicros ? { amountSubmicros: r.settledSubmicros } : {}),
  } satisfies Invoice["lines"][number]);
  if (r.service === "runtime" && applied > 0n)
    yield* accrueStanding(p.start, id, r.settledMicros, r.currency, r.settledSubmicros);
  if (r.collectionMode) yield* updateCollectionDue(p, (yield* account()).consent);
  yield* put(RESERVATION, id, r);
  yield* put(PERIOD, p.start, p);
  return r;
}
