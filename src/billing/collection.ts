import { canonical, identifier } from "../core/json.ts";
import { Problem, invalid } from "../core/problem.ts";
import { amount, decimal } from "../settlement/money.ts";
import { get, put, scan, type Transaction } from "../storage/transaction.ts";
import { atoms } from "./fraction.ts";
import type { Consent, Period } from "./ledger.ts";
import { isThreshold, wholeCents, type ThresholdTerms } from "./rates.ts";
import { indexStatementPayment } from "./threshold-statements.ts";

export type CollectionItem = {
  sequence: number;
  kind: "activation" | "threshold" | "renewal" | "final";
  status: "pending" | "paid" | "failed" | "action-required" | "voided";
  amount: string;
  usageAmount: string;
  baseMicros: number;
  usagePeriodStart: string | null;
  basePeriodStart: string | null;
  createdAt: string;
  settledAt: string | null;
};
export type ThresholdSummary = {
  collectionMode: "threshold-v1";
  monthlyBaseMicros: number;
  thresholdMicros: number;
  cardMinimumMicros?: number;
  state: "unstarted" | "current" | "pending" | "failed" | "action-required" | "due";
  /** Prior funded window whose payments or final measurements remain open. */
  closingPeriod?: { start: string; end: string };
  basePaidMicros: number;
  collectedUsage: string;
  uncollectedUsage: string;
  pendingAmount: string;
  recent: CollectionItem[];
};
export type CollectionRequest = {
  externalKey: string;
  organization: string;
  paymentMethodId: string;
  amount: string;
  currency: "USD";
};
export type CollectionReceipt = CollectionRequest & {
  eventId: string;
  outcome: "paid" | "failed" | "action-required" | "pending";
};
export interface CollectionRail {
  /** null is proof of absence. A timeout or ambiguous result must throw. */
  lookup(externalKey: string): Promise<CollectionReceipt | null>;
  /** Atomically idempotent on externalKey. Never round or truncate the amount. */
  collect(request: CollectionRequest): Promise<CollectionReceipt>;
}

type Enrollment = { orderId: string; approval: string; approvedAt: string };
export type CollectionHead = {
  organization: string;
  limitMicros: number;
  sequence: number;
  currentStart: string | null;
  outstanding: number | null;
  enrollment: Enrollment | null;
  due: boolean;
};
export type Attempt = {
  item: CollectionItem;
  paidEventId?: string;
  /** A provider-confirmed pending intent cannot subsequently be absent. */
  observedPending?: true;
  lookupAfter?: number;
  submissionAuthorizedAt?: string;
  request: CollectionRequest;
  /** Pins the approved agreement, not the mutable sales catalog. */
  consent: Consent & ThresholdTerms;
};
type Funding = {
  start: string;
  baseSequence: number;
  paidUsage: string;
};

export const POLL_MS = 60_000;
const HEAD = "billing-collection-v1";
const HISTORY = "billing-collection-history-v1";
const FUNDING = "billing-collection-funding-v1";
const EVENTS = "billing-collection-event-v1";
const KEY = "current";

function conflict(): never {
  throw new Problem(409, "billing-conflict");
}
function historyKey(sequence: number) {
  if (!Number.isSafeInteger(sequence) || sequence <= 0) conflict();
  return String(Number.MAX_SAFE_INTEGER - sequence).padStart(16, "0");
}
export function* collectionHead(): Transaction<CollectionHead | null> {
  const h = yield* get<CollectionHead>(HEAD, KEY);
  if (
    h &&
    (!identifier(h.organization) ||
      !Number.isSafeInteger(h.sequence) ||
      h.sequence < 1 ||
      !Number.isSafeInteger(h.limitMicros) ||
      h.limitMicros <= 0 ||
      (h.outstanding !== null && h.outstanding !== h.sequence) ||
      (h.currentStart !== null && !utc(h.currentStart)) ||
      (h.enrollment !== null &&
        (h.currentStart !== null ||
          h.outstanding === null ||
          !identifier(h.enrollment.orderId) ||
          !utc(h.enrollment.approvedAt) ||
          !h.enrollment.approval)) ||
      (h.currentStart === null && h.due) ||
      typeof h.due !== "boolean")
  )
    conflict();
  return h;
}
export function* requiredHead(organization?: string): Transaction<CollectionHead> {
  const head = yield* collectionHead();
  if (!head || (organization !== undefined && head.organization !== organization)) conflict();
  return head;
}
export function* collectionBlocked(): Transaction<boolean> {
  const h = yield* collectionHead();
  return !!h && (h.outstanding !== null || h.due || h.enrollment !== null);
}
/** A charge that is not settled yet, or was refused, stops no work that the
 * month already pays for: its amount stays part of the open exposure, so
 * `limitMicros` ends unpaid use. A first payment opens nothing before it is paid. */
export function* collectionStopsWork(): Transaction<boolean> {
  const h = yield* collectionHead();
  return !!h && h.enrollment !== null;
}
function utc(value: unknown): value is string {
  return (
    typeof value === "string" &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}
function verifyAttempt(row: Attempt, sequence: number): void {
  const { item, request, consent } = row;
  const activation = item.kind === "activation";
  const renewal = item.kind === "renewal";
  const base = activation || renewal;
  const terminal = item.status === "paid" || item.status === "failed" || item.status === "voided";
  if (
    item.sequence !== sequence ||
    !["activation", "threshold", "renewal", "final"].includes(item.kind) ||
    !["pending", "action-required", "failed", "paid", "voided"].includes(item.status) ||
    !isThreshold(consent) ||
    !wholeCents(consent.maximumMicros) ||
    consent.maximumMicros < consent.monthlyBaseMicros ||
    consent.taxMode !== "inclusive" ||
    !identifier(consent.priceVersion) ||
    !identifier(request.organization) ||
    !identifier(request.paymentMethodId) ||
    request.paymentMethodId !== consent.paymentMethodId ||
    request.currency !== "USD" ||
    request.amount !== item.amount ||
    !identifier(request.externalKey) ||
    !utc(item.createdAt) ||
    (terminal
      ? !utc(item.settledAt) || item.settledAt < item.createdAt
      : item.settledAt !== null) ||
    (item.status === "paid" ? !identifier(row.paidEventId) : row.paidEventId !== undefined) ||
    (item.status === "voided" &&
      (!renewal || row.submissionAuthorizedAt !== undefined || row.observedPending)) ||
    (row.submissionAuthorizedAt !== undefined &&
      (!renewal ||
        !utc(row.submissionAuthorizedAt) ||
        row.submissionAuthorizedAt < item.createdAt)) ||
    (row.lookupAfter !== undefined &&
      (terminal ||
        !Number.isSafeInteger(row.lookupAfter) ||
        row.lookupAfter < Date.parse(item.createdAt))) ||
    (row.observedPending !== undefined && row.observedPending !== true) ||
    (base ? !utc(item.basePeriodStart) : item.basePeriodStart !== null) ||
    (activation ? item.usagePeriodStart !== null : !utc(item.usagePeriodStart)) ||
    item.baseMicros !== (base ? consent.monthlyBaseMicros : 0)
  )
    conflict();
  const usage = amount(item.usageAmount);
  const total = usage + atoms(item.baseMicros);
  if (
    total <= 0n ||
    item.amount !== decimal(total) ||
    item.usageAmount !== decimal(usage) ||
    total > atoms(consent.maximumMicros) ||
    (consent.cardMinimumMicros !== undefined &&
      (total < atoms(consent.cardMinimumMicros) || total % 1_000_000n !== 0n)) ||
    (activation && usage !== 0n) ||
    (item.kind === "threshold"
      ? usage !== atoms(consent.thresholdMicros)
      : usage >= atoms(consent.thresholdMicros))
  )
    conflict();
}
function* loadAttempt(sequence: number): Transaction<Attempt> {
  const row = yield* get<Attempt>(HISTORY, historyKey(sequence));
  if (!row) conflict();
  verifyAttempt(row, sequence);
  return row;
}
function* verifyPaidReceipt(row: Attempt): Transaction<void> {
  if (
    !identifier(row.paidEventId) ||
    (yield* get<string>(EVENTS, row.paidEventId)) !==
      canonical({
        key: historyKey(row.item.sequence),
        receipt: { ...row.request, eventId: row.paidEventId, outcome: "paid" },
      })
  )
    conflict();
}

/** Internal offline read for a fenced organization. The caller must provide
 * an independent pre-restore sequence and keep writes stopped across pages.
 * Pass the last returned sequence as the exclusive cursor, stopping at 1. */
export function* collectionRecoveryPage(
  organization: string,
  expectedSequence: number,
  before?: number,
): Transaction<Attempt[]> {
  const limit = 64;
  if (
    !identifier(organization) ||
    !Number.isSafeInteger(expectedSequence) ||
    expectedSequence < 0 ||
    (before !== undefined &&
      (!Number.isSafeInteger(before) ||
        before < 2 ||
        before >= expectedSequence ||
        (expectedSequence - before + 1) % limit !== 0))
  )
    conflict();

  const head = yield* collectionHead();
  if (
    expectedSequence === 0
      ? !!head
      : !head || head.organization !== organization || head.sequence !== expectedSequence
  )
    conflict();
  if (head && before === undefined) yield* currentAttempt(head);

  const remaining = before === undefined ? expectedSequence : before - 1;
  // Reading one extra key detects both gaps and trailing rows, even when
  // the final page is full. The next page verifies its own receipts.
  const rows = yield* scan<Attempt>(
    HISTORY,
    "",
    before === undefined ? null : historyKey(before),
    limit + 1,
  );
  if (rows.length !== Math.min(limit + 1, remaining)) conflict();
  const attempts: Attempt[] = [];
  for (const [i, { key, value }] of rows.entries()) {
    const sequence = remaining - i;
    if (key !== historyKey(sequence) || value.request.organization !== organization) conflict();
    if (i === limit) break;
    verifyAttempt(value, sequence);
    const { status } = value.item;
    if ((status === "pending" || status === "action-required") && head?.outstanding !== sequence)
      conflict();
    if (status === "paid") yield* verifyPaidReceipt(value);
    attempts.push(value);
  }
  return attempts;
}

export function* currentAttempt(head: CollectionHead): Transaction<Attempt | null> {
  if (head.outstanding === null) return null;
  const a = yield* loadAttempt(head.outstanding);
  if (
    a.request.organization !== head.organization ||
    a.item.status === "voided" ||
    a.item.usagePeriodStart !== head.currentStart ||
    (a.item.kind === "activation") !== (head.enrollment !== null) ||
    a.consent.thresholdMicros > head.limitMicros
  )
    conflict();
  return a;
}
export function* collectionEnrollment(
  orderId: string,
  approval?: string,
): Transaction<"collecting" | "payment-failed" | null> {
  const h = yield* collectionHead();
  if (!h?.enrollment || h.enrollment.orderId !== orderId) return null;
  if (approval !== undefined && h.enrollment.approval !== approval) conflict();
  const pending = yield* currentAttempt(h);
  if (pending?.item.kind !== "activation") conflict();
  return pending.item.status === "failed" ? "payment-failed" : "collecting";
}
export function periodUsage(p: Period) {
  return atoms(p.usageMicros, p.usageSubmicros);
}
export function periodHeld(p: Period) {
  return atoms(p.reservedMicros, p.reservedSubmicros);
}
export function* fundingFor(p: Period, consent: ThresholdTerms | Consent): Transaction<Funding> {
  if (
    !isThreshold(consent) ||
    p.collectionMode !== "threshold-v1" ||
    p.baseChargeMicros !== consent.monthlyBaseMicros
  )
    conflict();
  const funding = yield* get<Funding>(FUNDING, p.start);
  if (!funding || funding.start !== p.start || amount(funding.paidUsage) > periodUsage(p))
    conflict();
  const base = yield* loadAttempt(funding.baseSequence);
  if (
    base.item.status !== "paid" ||
    base.item.basePeriodStart !== p.start ||
    base.item.baseMicros !== p.baseChargeMicros ||
    base.consent.thresholdMicros !== consent.thresholdMicros ||
    base.consent.cardMinimumMicros !== consent.cardMinimumMicros
  )
    conflict();
  return funding;
}
export function* outstandingUsage(p: Period, consent: Consent): Transaction<bigint> {
  return periodUsage(p) - amount((yield* fundingFor(p, consent)).paidUsage);
}
// The full monthly cap and permitted open exposure are independent. The latter
// may be smaller than the cap and includes in-flight work as well as usage.
// Usage inside an unpaid charge is uncollected until the charge is confirmed.
export function* checkExposure(p: Period, consent: Consent, extra: bigint): Transaction<void> {
  const h = yield* requiredHead();
  if (h.currentStart !== p.start || h.enrollment) conflict();
  if (extra > (yield* remainingExposure(h, p, consent))) throw new Problem(409, "billing-limit");
}
export function* remainingExposure(
  h: CollectionHead,
  p: Period,
  consent: Consent,
): Transaction<bigint> {
  return atoms(h.limitMicros) - (yield* outstandingUsage(p, consent)) - periodHeld(p);
}
export function* updateCollectionDue(p: Period, consent: Consent): Transaction<void> {
  const h = yield* requiredHead();
  if (!isThreshold(consent) || h.currentStart !== p.start) conflict();
  const due = (yield* outstandingUsage(p, consent)) >= atoms(consent.thresholdMicros);
  if (due !== h.due) yield* put(HEAD, KEY, { ...h, due });
}
export function* enqueueCollection(
  h: CollectionHead,
  consent: Consent,
  at: string,
  kind: CollectionItem["kind"],
  usagePeriodStart: string | null,
  usage: bigint,
  basePeriodStart: string | null,
): Transaction<Attempt> {
  if (
    h.outstanding !== null ||
    !isThreshold(consent) ||
    h.limitMicros < consent.thresholdMicros ||
    (usage > 0n && !usagePeriodStart) ||
    usage < 0n ||
    (usagePeriodStart !== null && usagePeriodStart !== h.currentStart) ||
    (kind === "threshold" &&
      (usage !== atoms(consent.thresholdMicros) || basePeriodStart !== null)) ||
    (kind === "activation" && (usage !== 0n || !h.enrollment || !basePeriodStart)) ||
    (kind === "renewal" && !basePeriodStart) ||
    (kind === "final" && basePeriodStart !== null)
  )
    conflict();
  const baseMicros = basePeriodStart ? consent.monthlyBaseMicros : 0;
  const total = usage + atoms(baseMicros);
  if (total <= 0n || (basePeriodStart && (yield* get(FUNDING, basePeriodStart)))) conflict();
  const sequence = h.sequence + 1;
  const key = historyKey(sequence);
  if (yield* get(HISTORY, key)) conflict();
  const item: CollectionItem = {
    sequence,
    kind,
    status: "pending",
    amount: decimal(total),
    usageAmount: decimal(usage),
    baseMicros,
    usagePeriodStart,
    basePeriodStart,
    createdAt: at,
    settledAt: null,
  };
  const attempt: Attempt = {
    item,
    consent,
    request: {
      externalKey: `collect_${crypto.randomUUID()}`,
      organization: h.organization,
      paymentMethodId: consent.paymentMethodId,
      amount: item.amount,
      currency: "USD",
    },
  };
  verifyAttempt(attempt, sequence);
  h.sequence = sequence;
  h.outstanding = sequence;
  yield* put(HISTORY, key, attempt);
  yield* put(HEAD, KEY, h);
  return attempt;
}
export function* enrollCollection(
  organization: string,
  consent: Consent,
  limitMicros: number,
  start: string,
  enrollment: Enrollment,
): Transaction<void> {
  if (
    !isThreshold(consent) ||
    !Number.isSafeInteger(limitMicros) ||
    limitMicros < consent.thresholdMicros
  )
    invalid();
  const h = (yield* collectionHead()) ?? {
    organization,
    limitMicros,
    sequence: 0,
    currentStart: null,
    outstanding: null,
    enrollment: null,
    due: false,
  };
  if (h.organization !== organization || h.currentStart || h.outstanding || h.enrollment || h.due)
    conflict();
  h.enrollment = enrollment;
  h.limitMicros = limitMicros;
  yield* enqueueCollection(h, consent, enrollment.approvedAt, "activation", null, 0n, start);
}

// A retry is an operator recovery decision after a definitive decline. An
// ambiguous attempt can only be looked up with its original external key.
export function* retryDeclined(
  organization: string,
  sequence: number,
  at: string,
  continuing: boolean,
  expectedConsent?: Consent,
  paymentMethodId?: string,
): Transaction<boolean> {
  if (paymentMethodId !== undefined && !identifier(paymentMethodId)) invalid();
  const h = yield* requiredHead(organization);
  const a = yield* currentAttempt(h);
  if (
    !a ||
    a.item.sequence !== sequence ||
    a.item.status !== "failed" ||
    !a.item.settledAt ||
    at < a.item.settledAt
  )
    conflict();
  if (
    expectedConsent &&
    canonical({ ...expectedConsent, priceVersion: a.consent.priceVersion }) !== canonical(a.consent)
  )
    conflict();
  const consent = paymentMethodId !== undefined ? { ...a.consent, paymentMethodId } : a.consent;
  h.outstanding = null;
  // A failed renewal did not fund another month. Cancellation revokes
  // consent to charge that base again, but not the previous month's usage.
  if (a.item.kind === "renewal" && !continuing) {
    const due = amount(a.item.usageAmount);
    if (
      due &&
      (consent.cardMinimumMicros === undefined || due >= atoms(consent.cardMinimumMicros))
    ) {
      yield* enqueueCollection(h, consent, at, "final", a.item.usagePeriodStart, due, null);
      return true;
    }
    yield* put(HEAD, KEY, h);
    return false;
  }
  yield* enqueueCollection(
    h,
    consent,
    at,
    a.item.kind,
    a.item.usagePeriodStart,
    amount(a.item.usageAmount),
    a.item.basePeriodStart,
  );
  return true;
}

// Abandon a definitively failed activation when no service is active,
// preserving append-only collection history while clearing the enrollment.
export function* abandonFailedActivationAttempt(
  organization: string,
  sequence: number,
  at: string,
): Transaction<{ orderId: string }> {
  const h = yield* requiredHead(organization);
  const a = yield* currentAttempt(h);
  if (
    !a ||
    a.item.sequence !== sequence ||
    a.item.kind !== "activation" ||
    a.item.status !== "failed" ||
    !a.item.settledAt ||
    at < a.item.settledAt ||
    !h.enrollment ||
    h.currentStart !== null ||
    h.due
  )
    conflict();
  const orderId = h.enrollment.orderId;
  h.outstanding = null;
  h.enrollment = null;
  yield* put(HEAD, KEY, h);
  return { orderId };
}
export function* clearCollectionPeriod(organization: string, start: string): Transaction<void> {
  const h = yield* requiredHead(organization);
  if (h.outstanding !== null || h.enrollment || h.currentStart !== start || h.due) conflict();
  yield* put(HEAD, KEY, { ...h, currentStart: null });
}

// The last cancellation and first authorization to submit a renewal race
// in the same organization transaction. Once authorized, its result must
// be reconciled with the same key even if the browser closes the services.
export function* authorizeRenewalSubmission(attempt: Attempt, at: string): Transaction<boolean> {
  const h = yield* requiredHead(attempt.request.organization);
  if (h.outstanding !== attempt.item.sequence) return false;
  const row = yield* currentAttempt(h);
  if (
    !row ||
    row.item.kind !== "renewal" ||
    canonical(row.request) !== canonical(attempt.request) ||
    at < row.item.createdAt
  )
    conflict();
  if (row.item.status !== "pending" || row.observedPending) return false;
  if (!row.submissionAuthorizedAt) {
    row.submissionAuthorizedAt = at;
    yield* put(HISTORY, historyKey(row.item.sequence), row);
  }
  return true;
}

export function* voidUnsubmittedRenewal(at: string): Transaction<void> {
  const h = yield* requiredHead();
  const row = yield* currentAttempt(h);
  if (
    !row ||
    row.item.kind !== "renewal" ||
    row.item.status !== "pending" ||
    row.submissionAuthorizedAt ||
    row.observedPending
  )
    return;
  if (at < row.item.createdAt) conflict();
  row.item.status = "voided";
  row.item.settledAt = at;
  delete row.lookupAfter;
  yield* put(HISTORY, historyKey(row.item.sequence), row);
  yield* put(HEAD, KEY, { ...h, outstanding: null });
}

export async function resolveAttempt(
  attempt: Attempt,
  rail: CollectionRail,
  beforeRenewal: () => Promise<boolean>,
): Promise<CollectionReceipt | null> {
  const request = attempt.request;
  if (attempt.item.status === "failed") return null;
  let receipt: CollectionReceipt | null;
  try {
    receipt = await rail.lookup(request.externalKey);
  } catch {
    return null;
  }
  if (receipt === null) {
    // A challenge or pending transfer confirms that the attempt exists.
    // A later contradictory absence must never result in resubmission.
    if (attempt.item.status === "action-required" || attempt.observedPending) return null;
    if (attempt.item.kind === "renewal" && !(await beforeRenewal())) return null;
    try {
      receipt = await rail.collect(structuredClone(request));
    } catch {
      // Nothing has been released. Only a later lookup can disambiguate.
      return null;
    }
  }
  if (
    !receipt ||
    !identifier(receipt.eventId) ||
    receipt.externalKey !== request.externalKey ||
    receipt.paymentMethodId !== request.paymentMethodId ||
    receipt.amount !== request.amount ||
    receipt.currency !== request.currency ||
    receipt.organization !== request.organization ||
    !["paid", "pending", "action-required", "failed"].includes(receipt.outcome)
  )
    conflict();
  // Persist only the verified projection. Provider responses can contain
  // data that does not belong in the operator ledger.
  return { ...request, eventId: receipt.eventId, outcome: receipt.outcome };
}

export type CollectionEffect = { item: CollectionItem; enrollment: Enrollment | null };
export function* confirmAttempt(
  attempt: Attempt,
  receipt: CollectionReceipt | null,
  at: string,
): Transaction<void> {
  const h = yield* requiredHead(attempt.request.organization);
  const row = yield* loadAttempt(attempt.item.sequence);
  if (
    canonical(row.request) !== canonical(attempt.request) ||
    canonical(row.consent) !== canonical(attempt.consent) ||
    at < row.item.createdAt
  )
    conflict();
  const key = historyKey(row.item.sequence);
  if (!receipt) {
    if (
      h.outstanding === row.item.sequence &&
      row.item.status !== "paid" &&
      row.item.status !== "failed"
    ) {
      row.lookupAfter = Date.parse(at) + POLL_MS;
      yield* put(HISTORY, key, row);
    }
    return;
  }
  if (row.item.status === "voided" || (row.item.kind === "renewal" && !row.submissionAuthorizedAt))
    conflict();
  const event = canonical({ key, receipt });
  const prior = yield* get<string>(EVENTS, receipt.eventId);
  if (prior !== null && prior !== event) conflict();
  if (row.item.status === "paid" || row.item.status === "failed") {
    if (receipt.outcome === "paid" && row.item.status === "failed") conflict();
    return;
  }
  if (h.outstanding !== row.item.sequence) conflict();
  if (prior === null && receipt.outcome !== "pending") yield* put(EVENTS, receipt.eventId, event);
  const item = row.item;
  if (receipt.outcome === "pending") {
    row.observedPending = true;
  } else {
    item.status = receipt.outcome;
  }
  if (item.status === "pending" || item.status === "action-required") {
    row.lookupAfter = Date.parse(at) + POLL_MS;
  } else {
    delete row.lookupAfter;
    item.settledAt = at;
  }
  if (item.status === "paid") row.paidEventId = receipt.eventId;
  yield* put(HISTORY, key, row);
}

// The receipt is durable before we try to release the spending fence. A
// failure to activate a service or renew an Allowance cannot erase a payment.
export function* applyConfirmed(
  organization: string,
  sequence: number,
  baseStart: (kind: CollectionItem["kind"]) => Transaction<string>,
): Transaction<CollectionEffect | null> {
  const h = yield* requiredHead(organization);
  if (h.outstanding !== sequence) return null;
  const row = yield* currentAttempt(h);
  if (row?.item.status !== "paid") return null;
  const item = row.item;
  yield* verifyPaidReceipt(row);
  if (item.usagePeriodStart) {
    if (item.usagePeriodStart !== h.currentStart) conflict();
    const p = yield* get<Period>("billing-period", item.usagePeriodStart);
    if (!p || p.closed) conflict();
    const funding = yield* fundingFor(p, row.consent);
    const total = amount(funding.paidUsage) + amount(item.usageAmount);
    if (total > periodUsage(p)) conflict();
    funding.paidUsage = decimal(total);
    yield* put(FUNDING, p.start, funding);
    if (amount(item.usageAmount) > 0n)
      yield* indexStatementPayment(p.start, item, "usage", amount(item.usageAmount));
    h.due = periodUsage(p) - total >= atoms(row.consent.thresholdMicros);
  }
  const enrollment = h.enrollment;
  if ((item.kind === "activation") !== !!enrollment) conflict();
  if (item.basePeriodStart) {
    const start = yield* baseStart(item.kind);
    item.basePeriodStart = start;
    yield* put(HISTORY, historyKey(sequence), row);
    if (h.due || (yield* get(FUNDING, start))) conflict();
    yield* put(FUNDING, start, {
      start,
      baseSequence: item.sequence,
      paidUsage: "0",
    } satisfies Funding);
    yield* indexStatementPayment(start, item, "base", atoms(item.baseMicros));
    h.currentStart = start;
  }
  h.outstanding = null;
  h.enrollment = null;
  yield* put(HEAD, KEY, h);
  return { item, enrollment };
}

export function* collectionSummary(
  organization: string,
  terms: ThresholdTerms,
  now: string,
): Transaction<ThresholdSummary> {
  const h = yield* collectionHead();
  const summary: ThresholdSummary = {
    collectionMode: "threshold-v1",
    monthlyBaseMicros: terms.monthlyBaseMicros,
    thresholdMicros: terms.thresholdMicros,
    ...(terms.cardMinimumMicros !== undefined
      ? { cardMinimumMicros: terms.cardMinimumMicros }
      : {}),
    state: "unstarted",
    basePaidMicros: 0,
    collectedUsage: "0",
    uncollectedUsage: "0",
    pendingAmount: "0",
    recent: [],
  };
  if (!h) return summary;
  if (h.organization !== organization) conflict();
  if (h.currentStart) {
    const p = yield* get<Period>("billing-period", h.currentStart);
    if (!p) conflict();
    const f = yield* fundingFor(p, terms);
    if (now >= p.end) summary.closingPeriod = { start: p.start, end: p.end };
    summary.basePaidMicros = terms.monthlyBaseMicros;
    summary.collectedUsage = f.paidUsage;
    summary.uncollectedUsage = decimal(periodUsage(p) - amount(f.paidUsage));
    summary.state = h.due || now >= p.end ? "due" : "current";
  }
  const pending = yield* currentAttempt(h);
  if (pending) {
    if (pending.item.status === "paid") {
      // Recovery is still applying the confirmed payment locally.
      summary.state = "pending";
      const paid = amount(pending.item.usageAmount);
      if (paid > amount(summary.uncollectedUsage)) conflict();
      summary.collectedUsage = decimal(amount(summary.collectedUsage) + paid);
      summary.uncollectedUsage = decimal(amount(summary.uncollectedUsage) - paid);
    } else {
      if (pending.item.status === "voided") conflict();
      summary.state = pending.item.status;
      if (pending.item.status !== "failed") summary.pendingAmount = pending.item.amount;
    }
  }
  const recent = yield* scan<Attempt>(HISTORY, "", null, 20);
  if (recent.length !== Math.min(20, h.sequence)) conflict();
  for (const [i, row] of recent.entries()) {
    if (
      row.key !== historyKey(h.sequence - i) ||
      row.value.item.sequence !== h.sequence - i ||
      row.value.request.organization !== organization
    )
      conflict();
    verifyAttempt(row.value, h.sequence - i);
    const {
      sequence,
      kind,
      status,
      amount: total,
      usageAmount,
      baseMicros,
      usagePeriodStart,
      basePeriodStart,
      createdAt,
      settledAt,
    } = row.value.item;
    summary.recent.push({
      sequence,
      kind,
      status,
      amount: total,
      usageAmount,
      baseMicros,
      usagePeriodStart,
      basePeriodStart,
      createdAt,
      settledAt,
    });
  }
  return summary;
}

export function* collectionSummaryFromHistory(
  organization: string,
  now: string,
): Transaction<ThresholdSummary | null> {
  const h = yield* collectionHead();
  if (!h) return null;
  if (h.organization !== organization) conflict();
  const latest = yield* loadAttempt(h.sequence);
  if (latest.request.organization !== organization) conflict();
  return yield* collectionSummary(organization, latest.consent, now);
}
