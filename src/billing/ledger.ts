import { issueStanding, accrueStanding } from "./invoice.ts";
import type { Authorize, Principal } from "../core/access.ts";
import { canonical, identifier } from "../core/json.ts";
import { Problem, invalid, notFound } from "../core/problem.ts";
import { get, put, remove, scan, type Store, type Transaction } from "../storage/transaction.ts";

export type Service = "management" | "runtime";
export type Meter = "hosted-runner" | "hosted-state" | "resource";
export type Consent = {
  currency: "USD";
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
};
export type Period = {
  start: string;
  end: string;
  closed: boolean;
  usageMicros: number;
  reservedMicros: number;
  byService: Record<Service, UsageAmounts>;
  byApp: Record<string, UsageAmounts>;
  lineCount: number;
};
export type UsageAmounts = { usageMicros: number; reservedMicros: number };
export type UsageBreakdown = {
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
  id: string;
  service: Service;
  meter: Meter;
  appId: string | null;
  at: string;
  priceVersion: string;
  amountMicros: number;
};
export type Invoice = {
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
  }[];
  payment: "unprepared" | "pending" | "failed" | "paid";
  paymentIntentKey: string | null;
};
export type BillingView = {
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
function billable(account: Account, start: string, end: string): boolean {
  return Object.values(account.intervals).some((intervals) =>
    intervals.some((i) => i.start < end && (i.stop === null || i.stop > start)),
  );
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
  field: keyof UsageAmounts,
  delta: number,
): void {
  if (!p.byService || !p.byApp) conflict();
  const serviceAmounts = p.byService[service];
  const nextService = add(serviceAmounts[field], delta);
  if (nextService < 0) conflict();
  serviceAmounts[field] = nextService;
  if (appId !== null) {
    let appAmounts = Object.hasOwn(p.byApp, appId) ? p.byApp[appId] : undefined;
    if (!appAmounts) {
      appAmounts = emptyAmounts();
      p.byApp[appId] = appAmounts;
    }
    const nextApp = add(appAmounts[field], delta);
    if (nextApp < 0) conflict();
    appAmounts[field] = nextApp;
  }
}
const DELINQUENT = "billing-delinquent",
  LINES = "billing-lines";
export function* blocked(): Transaction<boolean> {
  return (yield* scan(DELINQUENT, "", null, 1)).length > 0;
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
    (yield* blocked())
  )
    return false;
  const period = yield* loadPeriod(a, at);
  return !period.closed && add(period.usageMicros, period.reservedMicros) < a.consent.maximumMicros;
}

export function* activeOrderId(service: Service): Transaction<string | null> {
  const a = yield* account();
  const interval = a.intervals[service].at(-1);
  if (!interval || interval.stop !== null || interval.orderId === undefined) conflict();
  return interval.orderId;
}

// Quotes and approvals must agree on which terms may change. Check interval
// boundaries even when the clock moves back before a previous activation.
function* purchaseAccount(
  consent: Consent,
  services: Service[],
  at: string,
): Transaction<Account | null> {
  const a = yield* get<Account>(ACCOUNT, "current");
  if (!a) return null;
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

export function* activateCheckout(
  consent: Consent,
  services: Service[],
  at: string,
  expectedRevision: number,
  orderId: string,
): Transaction<void> {
  requiredId(orderId);
  instant(at);
  if (!services.length || new Set(services).size !== services.length) invalid();
  for (const service of services) ensureService(service);
  requiredId(consent.priceVersion);
  requiredId(consent.paymentMethodId);
  micros(consent.minimumMicros, true);
  micros(consent.maximumMicros, true);
  if (
    consent.currency !== "USD" ||
    consent.taxMode !== "inclusive" ||
    consent.maximumMicros < consent.minimumMicros
  )
    invalid();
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
  a.revision = (a.revision ?? 0) + 1;
  yield* put(ACCOUNT, "current", a);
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
      requiredId(value.priceVersion);
      requiredId(value.paymentMethodId);
      micros(value.minimumMicros, true);
      micros(value.maximumMicros, true);
      if (
        value.currency !== "USD" ||
        value.taxMode !== "inclusive" ||
        value.maximumMicros < value.minimumMicros
      )
        invalid();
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
    micros(input.amountMicros, true);
    const a = yield* account();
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
    if (yield* blocked()) throw new Problem(409, "payment-delinquent");
    const p = yield* loadPeriod(a, input.at);
    if (p.closed) conflict();
    if (
      Math.max(
        a.consent.minimumMicros,
        add(add(p.usageMicros, p.reservedMicros), input.amountMicros),
      ) > a.consent.maximumMicros
    )
      budget();
    const reservation: Reservation = {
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
    p.reservedMicros = add(p.reservedMicros, input.amountMicros);
    bumpBreakdown(p, input.service, input.appId, "reservedMicros", input.amountMicros);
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
  ): Transaction<Reservation> {
    yield* auth(this.authorize, principal, organization, false);
    return yield* finishMeasurement(id, measuredMicros, recordedAt);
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
      const active = {
        management: activeAt(a.intervals.management, at),
        runtime: activeAt(a.intervals.runtime, at),
      };
      return {
        consent: a.consent,
        active,
        period: p,
        projectedMicros:
          p && billable(a, p.start, p.end)
            ? Math.max(a.consent.minimumMicros, add(p.usageMicros, p.reservedMicros))
            : 0,
        blocked: yield* blocked(),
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
      const billablePeriod = p ? billable(a, p.start, p.end) : false;
      const usageMicros = p?.usageMicros ?? 0;
      const reservedMicros = p?.reservedMicros ?? 0;
      const sum = add(usageMicros, reservedMicros);
      return {
        asOf: at,
        period: p ? { start: p.start, end: p.end } : null,
        active,
        usageMicros,
        reservedMicros,
        projectedMicros: billablePeriod ? Math.max(a.consent.minimumMicros, sum) : 0,
        minimumAdjustmentMicros: billablePeriod ? Math.max(0, a.consent.minimumMicros - sum) : 0,
        byService: p?.byService ?? emptyServiceAmounts(),
        byApp: p?.byApp ?? {},
        blocked: yield* blocked(),
      };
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
      instant(periodStart);
      instant(at);
      const a = yield* account();
      if (!a.anchor || periodBounds(a.anchor, periodStart).start !== periodStart) invalid();
      const p = yield* loadPeriod(a, periodStart);
      if (at < p.end || p.reservedMicros !== 0) conflict();
      const existing = yield* get<Invoice>(INVOICE, periodStart);
      if (existing) return existing;
      p.closed = true;
      const adjustment = billable(a, p.start, p.end)
        ? Math.max(0, a.consent.minimumMicros - p.usageMicros)
        : 0;
      if (
        add(p.byService.management.usageMicros, p.byService.runtime.usageMicros) !== p.usageMicros
      )
        conflict();
      const first = yield* readLines(p.start, 0, p.lineCount, 64);
      const invoice: Invoice = {
        periodStart: p.start,
        periodEnd: p.end,
        usageMicros: p.usageMicros,
        minimumAdjustmentMicros: adjustment,
        totalMicros: add(p.usageMicros, adjustment),
        ...first,
        lineCount: p.lineCount,
        payment: "unprepared",
        paymentIntentKey: null,
      };
      if (invoice.totalMicros > a.consent.maximumMicros) conflict();
      const url = receiptUrl?.(organization, periodStart) ?? null;
      if (
        url !== null &&
        (!url.startsWith("https://") || new URL(url).username || new URL(url).password)
      )
        invalid();
      yield* issueStanding(invoice, at, url);
      yield* put(PERIOD, periodStart, p);
      yield* put(INVOICE, periodStart, invoice);
      return invoice;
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
      if (invoice.paymentIntentKey !== intentKey || invoice.totalMicros === 0) conflict();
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
  p.reservedMicros -= r.reservedMicros;
  bumpBreakdown(p, r.service, r.appId, "reservedMicros", -r.reservedMicros);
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
): Transaction<Reservation> {
  requiredId(id);
  micros(measuredMicros);
  instant(recordedAt);
  const r = yield* get<Reservation>(RESERVATION, id);
  if (!r) notFound();
  if (recordedAt < r.reservedAt) invalid();
  const request = canonical({ measuredMicros, recordedAt });
  if (r.status !== "reserved") {
    if (r.status === "settled" && r.settlementRequest === request) return r;
    conflict();
  }
  const p = yield* get<Period>(PERIOD, r.periodStart);
  if (!p || p.closed) conflict();
  r.status = "settled";
  r.settlementRequest = request;
  r.settledMicros = Math.min(r.reservedMicros, measuredMicros);
  r.absorbedMicros = measuredMicros - r.settledMicros;
  p.reservedMicros -= r.reservedMicros;
  p.usageMicros = add(p.usageMicros, r.settledMicros);
  bumpBreakdown(p, r.service, r.appId, "reservedMicros", -r.reservedMicros);
  bumpBreakdown(p, r.service, r.appId, "usageMicros", r.settledMicros);
  p.lineCount = add(p.lineCount, 1);
  yield* put(LINES, lineKey(p.start, p.lineCount), {
    operationId: id,
    service: r.service,
    meter: r.meter,
    appId: r.appId,
    amountMicros: r.settledMicros,
  } satisfies Invoice["lines"][number]);
  if (r.service === "runtime" && r.settledMicros > 0)
    yield* accrueStanding(p.start, id, r.settledMicros);
  yield* put(RESERVATION, id, r);
  yield* put(PERIOD, p.start, p);
  return r;
}
