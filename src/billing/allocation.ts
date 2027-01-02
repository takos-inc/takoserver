import type { Principal } from "../core/access.ts";
import { canonical, identifier } from "../core/json.ts";
import type { Resource } from "../core/model.ts";
import { invalid, invalidSpec, notFound, Problem } from "../core/problem.ts";
import type { RecordState } from "../core/records.ts";
import { parseTimestamp } from "../core/time.ts";
import { STORAGE_BYTE_SECONDS_METER } from "../edge-v2/meters.ts";
import {
  type MeterReading,
  type Settlement,
  type StorageMeterReading,
  type StoredMeteredHold,
  storageIntegral,
} from "../settlement/domain.ts";
import {
  MAX_METER_WINDOW_MS,
  type MeterWindowMs,
  validMeterWindowMs,
} from "../settlement/interval.ts";
import type { OfferingRef, UsageRecord } from "../settlement/model.ts";
import { amount, ceilCharge, decimal } from "../settlement/money.ts";
import { get, put, type Store, scan, type Transaction } from "../storage/transaction.ts";
import { requireRuntimeRate } from "./approved-rates.ts";
import { ATTRIBUTION, type Attribution } from "./attribution.ts";
import { atoms, split } from "./fraction.ts";
import {
  type BillingLedger,
  finishMeasurement,
  type Period,
  type Reservation,
  releaseReservation,
} from "./ledger.ts";

const ALLOCATION = "billing-meter-allocation";
const RANGE = "billing-meter-range";
const RANGE_HEAD = "billing-meter-range-head";
const PAIR = "billing-meter-pair";
// Keep this persisted bucket shared so either disposition claims an evidence ID once.
const REJECTED_EVIDENCE = "billing-meter-rejected-evidence";
export type RuntimeGrantRequest = {
  id: string;
  resourceUid: string;
  allowanceId: string;
  offering: OfferingRef;
  componentId: string;
  maxQuantity: string;
  periodStart: string;
  periodEnd: string;
  reservedAt: string;
};
type RuntimeGrant = {
  request: RuntimeGrantRequest;
  appId: string;
  meter: string;
  unitPrice: string;
  unitQuantity: string;
  precision: number;
  priceVersion: string;
  reservedMicros: number;
  reservedSubmicros?: number;
};
export type RuntimeMeterResult = {
  usage: UsageRecord;
  reservation: Reservation;
  absorbedAmount: string;
  /** The reading came after the reservation was given up. Nothing was charged,
   * and `usage` is not part of the ledger. */
  waived?: true;
};
export type RuntimePairedMeterResult = {
  first: UsageRecord;
  second: UsageRecord;
  reservation: Reservation;
  absorbedFirst: string;
  absorbedSecond: string;
  absorbedAmount: string;
  waived?: true;
};
type RuntimePair = {
  id: string;
  first: RuntimeGrantRequest;
  second: RuntimeGrantRequest;
  appId: string;
  priceVersion: string;
  reservationId: string;
  rates: readonly [
    { unitPrice: string; unitQuantity: string },
    { unitPrice: string; unitQuantity: string },
  ];
  precision: number;
  funding?: "full" | "available";
  heldComponents?: readonly [string, string];
  heldAmount: string;
  status: "held" | "settled" | "rejected" | "waived";
  readings?: readonly [MeterReading, MeterReading];
  result?: RuntimePairedMeterResult;
  rejection?: { evidenceId: string; recordedAt: string; reservation: Reservation };
  waiver?: {
    evidenceId: string;
    recordedAt: string;
    reservation: Reservation;
    /** The measurement never arrived in time. A late one is taken without a charge. */
    overdue?: true;
  };
};

const PAIR_RESERVATION = "meter_pair_";

/** What a late reading would have added. The customer pays nothing for it. */
function waivedUsage(
  request: RuntimeGrantRequest,
  meter: string,
  quantity: string,
  reading: Pick<MeterReading, "periodEnd" | "recordedAt">,
  reservation: Reservation,
): UsageRecord {
  return {
    id: `usg_waived_${request.id}`,
    allowanceId: request.allowanceId,
    resourceUid: request.resourceUid,
    operationId: null,
    offering: request.offering,
    kind: "metered",
    componentId: request.componentId,
    meter,
    quantity,
    periodStart: request.periodStart,
    periodEnd: reading.periodEnd,
    asset: reservation.currency ?? "USD",
    amount: "0",
    recordedAt: reading.recordedAt,
  };
}
/** The owner of a reservation that was given up must still be able to finish. */
function* waivedReading(
  grant: RuntimeGrant,
  reading: Pick<MeterReading, "periodEnd" | "recordedAt">,
  quantity: string,
): Transaction<RuntimeMeterResult | null> {
  const { request } = grant;
  const hold = yield* get<StoredMeteredHold>("settlement_meter_hold", request.id);
  if (hold?.status !== "released" || !hold.waiverEvidenceId) return null;
  const reservation = yield* get<Reservation>("billing-reservation", billingId(request.id));
  if (reservation?.status !== "released") throw new Error("Incomplete metered waiver");
  return {
    usage: waivedUsage(request, grant.meter, quantity, reading, reservation),
    reservation,
    absorbedAmount: "0",
    waived: true,
  };
}

function moneyParts(value: bigint) {
  if (value <= 0n) invalidSpec();
  return split(value);
}
function billingId(id: string): string {
  const value = `meter_${id}`;
  if (!identifier(value)) invalid();
  return value;
}
function originalRate(id: string, grant: RuntimeGrant, hold: StoredMeteredHold) {
  const { request, meter, unitQuantity, unitPrice, precision, reservedMicros, reservedSubmicros } =
    grant;
  const rate = {
    componentId: request.componentId,
    meter,
    unitQuantity,
    unitPrice,
    billingPrecision: precision,
  };
  if (hold.heldRate !== undefined && canonical(hold.heldRate) !== canonical(rate))
    throw new Error("Metered rate mismatch");
  if (
    hold.id !== id ||
    request.id !== id ||
    hold.resourceUid !== request.resourceUid ||
    hold.allowanceId !== request.allowanceId ||
    hold.componentId !== request.componentId ||
    canonical(hold.offering) !== canonical(request.offering) ||
    hold.periodStart !== request.periodStart ||
    hold.periodEnd !== request.periodEnd ||
    hold.reservedAt !== request.reservedAt ||
    (hold.status === "held" && (hold.reading !== null || hold.record !== null)) ||
    !meter ||
    (precision !== 6 && precision !== 8) ||
    (precision === 6 && reservedSubmicros !== undefined) ||
    amount(hold.amount) !== atoms(reservedMicros, reservedSubmicros) ||
    ceilCharge(request.maxQuantity, unitPrice, unitQuantity, precision) !== amount(hold.amount)
  )
    throw new Error("Legacy metered hold does not match allocation");
  return rate;
}

// Early funded windows already stored the trusted price on the allocation.
// Restore it only after matching the original hold and its full money trail.
function* ensureHeldRate(id: string, grant: RuntimeGrant): Transaction<boolean> {
  const hold = yield* get<StoredMeteredHold>("settlement_meter_hold", id);
  if (hold?.status !== "held") return false;
  const heldRate = originalRate(id, grant, hold);
  if (!hold.heldRate)
    yield* put("settlement_meter_hold", id, { ...hold, heldRate } satisfies StoredMeteredHold);
  return true;
}

// A prior allocation is a readback. Never recreate a missing half of the
// reservation pair or evaluate a later price catalog to replay its receipt.
function* verifiedAllocation(
  grant: RuntimeGrant,
  windowMs?: MeterWindowMs,
): Transaction<{
  reservation: Reservation;
  hold: StoredMeteredHold;
  period: Period;
  range: RuntimeGrantRequest;
}> {
  const { request, appId, reservedMicros, reservedSubmicros, priceVersion } = grant;
  const id = billingId(request.id);
  const hold = yield* get<StoredMeteredHold>("settlement_meter_hold", request.id);
  const reservation = yield* get<Reservation>("billing-reservation", id);
  const attribution = yield* get<Attribution>(ATTRIBUTION, id);
  if (hold?.status === "released" || reservation?.status === "released")
    throw new Problem(409, "idempotency-conflict");
  if (hold && windowMs !== undefined && (hold.windowMs ?? 60_000) !== windowMs)
    throw new Problem(409, "idempotency-conflict");
  if (
    !hold ||
    !reservation ||
    !attribution ||
    reservation.id !== id ||
    reservation.service !== "runtime" ||
    reservation.meter !== "resource" ||
    reservation.appId !== appId ||
    reservation.priceVersion !== priceVersion ||
    reservation.reservedAt !== request.periodStart ||
    reservation.reservedMicros !== reservedMicros ||
    reservation.reservedSubmicros !== reservedSubmicros ||
    attribution.allowanceId !== request.allowanceId ||
    attribution.uid !== request.resourceUid ||
    !(
      (hold.status === "held" && reservation.status === "reserved") ||
      (hold.status === "settled" && reservation.status === "settled")
    )
  )
    throw new Error("Incomplete metered allocation");
  originalRate(request.id, grant, hold);
  const period = yield* get<Period>("billing-period", reservation.periodStart);
  const range = yield* get<RuntimeGrantRequest>(RANGE, rangeKey(request));
  if (
    !period ||
    request.periodStart < period.start ||
    request.periodEnd > period.end ||
    !range ||
    (hold.status === "held" && canonical(range) !== canonical(request))
  )
    throw new Error("Incomplete metered allocation");
  return { reservation, hold, period, range };
}

function rangePrefix(request: RuntimeGrantRequest): string {
  const startMs = Date.parse(request.periodStart);
  if (!Number.isFinite(startMs)) invalid();
  const minute = new Date(Math.floor(startMs / 60000) * 60000).toISOString();
  return `${request.resourceUid}:${request.componentId}:${minute}:`;
}
function rangeHourPrefix(request: RuntimeGrantRequest): string {
  const startMs = Date.parse(request.periodStart);
  if (!Number.isFinite(startMs)) invalid();
  const hourIso = new Date(
    Math.floor(startMs / MAX_METER_WINDOW_MS) * MAX_METER_WINDOW_MS,
  ).toISOString();
  const hour = hourIso.slice(0, hourIso.indexOf(":") + 1);
  return `${request.resourceUid}:${request.componentId}:${hour}`;
}
function rangeKey(request: RuntimeGrantRequest): string {
  return `${rangePrefix(request)}${request.periodStart}:${request.id}`;
}
type RangeHead = { key: string; end: string; ambiguous?: true; otherEnd?: string };
function* checkRange(request: RuntimeGrantRequest, sequential: boolean): Transaction<void> {
  const prefix = rangeHourPrefix(request);
  const head = yield* get<RangeHead>(RANGE_HEAD, prefix);
  if (sequential && head) {
    if (head.end > request.periodStart) throw new Problem(409, "idempotency-conflict");
    return;
  }
  let after: string | null = null;
  let latest = head?.end ?? "";
  while (true) {
    const rows: { key: string; value: RuntimeGrantRequest }[] = yield* scan(
      RANGE,
      prefix,
      after,
      256,
    );
    for (const row of rows) {
      if (row.value.periodEnd > latest) latest = row.value.periodEnd;
      if (
        row.value.id !== request.id &&
        row.value.allowanceId === request.allowanceId &&
        canonical(row.value.offering) === canonical(request.offering) &&
        row.value.periodStart < request.periodEnd &&
        row.value.periodEnd > request.periodStart
      )
        throw new Problem(409, "idempotency-conflict");
    }
    if (rows.length < 256) break;
    after = rows.at(-1)?.key ?? null;
  }
  // A first sequential admission bootstraps the hour from legacy ranges once.
  if (sequential && latest > request.periodStart) throw new Problem(409, "idempotency-conflict");
}
function* advanceRangeHead(request: RuntimeGrantRequest, create: boolean): Transaction<void> {
  const prefix = rangeHourPrefix(request);
  const head = yield* get<RangeHead>(RANGE_HEAD, prefix);
  if ((create && !head) || (head && request.periodEnd > head.end))
    yield* put(RANGE_HEAD, prefix, {
      key: rangeKey(request),
      end: request.periodEnd,
    } satisfies RangeHead);
  else if (head && request.periodEnd === head.end && head.key !== rangeKey(request))
    yield* put(RANGE_HEAD, prefix, { ...head, ambiguous: true } satisfies RangeHead);
  else if (
    head &&
    request.periodEnd < head.end &&
    head.key !== rangeKey(request) &&
    (!head.otherEnd || request.periodEnd > head.otherEnd)
  )
    yield* put(RANGE_HEAD, prefix, { ...head, otherEnd: request.periodEnd } satisfies RangeHead);
}
function* clipRangeHead(request: RuntimeGrantRequest, end: string): Transaction<void> {
  const prefix = rangeHourPrefix(request);
  const head = yield* get<RangeHead>(RANGE_HEAD, prefix);
  if (head?.key === rangeKey(request) && head.end === request.periodEnd && !head.ambiguous)
    yield* put(RANGE_HEAD, prefix, {
      ...head,
      end: head.otherEnd && head.otherEnd > end ? head.otherEnd : end,
    } satisfies RangeHead);
}

/** Internal adapter boundary. appFor derives attribution from Host-owned resource state. */
export class RuntimeMeterAllocator {
  constructor(
    private readonly store: Store,
    private readonly ledger: BillingLedger,
    private readonly settlement: Settlement,
    private readonly priceVersion: string,
    private readonly appFor: (organization: string, resource: Resource) => string,
  ) {}

  async reserve(
    principal: Principal,
    organization: string,
    request: RuntimeGrantRequest,
    windowMs: MeterWindowMs = 60_000,
  ): Promise<Reservation> {
    const captured = structuredClone(request);
    return this.store.transact(organization, () =>
      this.reserveTransaction(principal, organization, captured, windowMs),
    );
  }

  /** Trusted readback of one original, pinned meter grant in the caller's
   * organization transaction. The caller owns authentication and ownership. */
  *readAllocationTransaction(
    request: RuntimeGrantRequest,
    windowMs: MeterWindowMs = 60_000,
  ): Transaction<{
    reservation: Reservation;
    appId: string;
    meter: string;
    unitPrice: string;
    unitQuantity: string;
    precision: number;
    priceVersion: string;
    periodEnd: string;
  }> {
    if (!identifier(request.id)) invalid();
    if (!validMeterWindowMs(windowMs)) invalidSpec();
    const grant = yield* get<RuntimeGrant>(ALLOCATION, request.id);
    if (!grant) notFound();
    if (canonical(grant.request) !== canonical(request))
      throw new Problem(409, "idempotency-conflict");
    const { reservation, hold, range } = yield* verifiedAllocation(grant, windowMs);
    let expectedRange = request;
    if (hold.status === "settled") {
      const { reading, record } = hold;
      if (
        !reading ||
        !record ||
        reading.resourceUid !== request.resourceUid ||
        reading.componentId !== request.componentId ||
        reading.periodStart !== request.periodStart ||
        reading.periodEnd < request.periodStart ||
        reading.periodEnd > request.periodEnd ||
        record.resourceUid !== request.resourceUid ||
        record.allowanceId !== request.allowanceId ||
        canonical(record.offering) !== canonical(request.offering) ||
        record.componentId !== request.componentId ||
        record.kind !== "metered" ||
        record.operationId !== null ||
        record.meter !== grant.meter ||
        record.quantity !== reading.quantity ||
        record.periodStart !== request.periodStart ||
        record.periodEnd !== reading.periodEnd ||
        record.recordedAt !== reading.recordedAt ||
        record.asset !== (reservation.currency ?? "USD") ||
        amount(record.amount) !== atoms(reservation.settledMicros, reservation.settledSubmicros)
      )
        throw new Error("Incomplete metered allocation");
      const measurement = yield* get<{
        kind: string;
        reading: MeterReading;
        recordId: string;
      }>("settlement_measurement", reading.measurementId);
      const usage = yield* get<UsageRecord>(
        "usage",
        `${record.allowanceId}:${record.recordedAt}:${record.id}`,
      );
      if (
        !measurement ||
        measurement.kind !== "single" ||
        measurement.recordId !== record.id ||
        canonical(measurement.reading) !== canonical(reading) ||
        !usage ||
        canonical(usage) !== canonical(record)
      )
        throw new Error("Incomplete metered allocation");
      expectedRange = { ...request, periodEnd: reading.periodEnd };
    }
    if (canonical(range) !== canonical(expectedRange))
      throw new Error("Incomplete metered allocation");
    return {
      reservation,
      appId: grant.appId,
      meter: grant.meter,
      unitPrice: grant.unitPrice,
      unitQuantity: grant.unitQuantity,
      precision: grant.precision,
      priceVersion: grant.priceVersion,
      periodEnd: range.periodEnd,
    };
  }

  /** Trusted read-only replay of the two original grants in an organization transaction.
   * Authentication and ownership belong to the caller. */
  *readPairedAllocationTransaction(
    id: string,
    first: RuntimeGrantRequest,
    second: RuntimeGrantRequest,
    windowMs: MeterWindowMs = 60_000,
  ): Transaction<{
    reservation: Reservation;
    appId: string;
    first: { meter: string; unitPrice: string; unitQuantity: string };
    second: { meter: string; unitPrice: string; unitQuantity: string };
    precision: number;
    priceVersion: string;
    periodEnd: string;
    heldComponents: readonly [string, string];
    heldAmount: string;
  }> {
    if (!identifier(id)) invalid();
    if (!validMeterWindowMs(windowMs)) invalidSpec();
    const pair = yield* get<RuntimePair>(PAIR, id);
    if (!pair) notFound();
    if (pair.status === "rejected" || pair.status === "waived")
      throw new Problem(409, "idempotency-conflict");
    if (canonical(pair.first) !== canonical(first) || canonical(pair.second) !== canonical(second))
      throw new Problem(409, "idempotency-conflict");
    const reservation = yield* get<Reservation>("billing-reservation", pair.reservationId);
    const a = yield* get<StoredMeteredHold>("settlement_meter_hold", first.id);
    const b = yield* get<StoredMeteredHold>("settlement_meter_hold", second.id);
    if ((a && (a.windowMs ?? 60_000) !== windowMs) || (b && (b.windowMs ?? 60_000) !== windowMs))
      throw new Problem(409, "idempotency-conflict");
    const attribution = yield* get<Attribution>(ATTRIBUTION, pair.reservationId);
    const period = reservation && (yield* get<Period>("billing-period", reservation.periodStart));
    if (
      !reservation ||
      !a ||
      !b ||
      !attribution ||
      !period ||
      pair.id !== id ||
      pair.reservationId !== `meter_pair_${id}` ||
      first.id === second.id ||
      first.resourceUid !== second.resourceUid ||
      first.allowanceId !== second.allowanceId ||
      canonical(first.offering) !== canonical(second.offering) ||
      first.componentId === second.componentId ||
      first.periodStart !== second.periodStart ||
      first.periodEnd !== second.periodEnd ||
      first.reservedAt !== second.reservedAt ||
      ((pair.funding ?? "full") !== "full" && pair.funding !== "available") ||
      (pair.funding === "available" && !pair.heldComponents) ||
      (pair.funding === "available" &&
        (pair.precision !== 8 || reservation.collectionMode !== "threshold-v1")) ||
      (pair.precision !== 6 && pair.precision !== 8) ||
      pair.rates.length !== 2 ||
      (pair.heldComponents && pair.heldComponents.length !== 2) ||
      reservation.id !== pair.reservationId ||
      reservation.service !== "runtime" ||
      reservation.meter !== "resource" ||
      reservation.appId !== pair.appId ||
      reservation.priceVersion !== pair.priceVersion ||
      reservation.reservedAt !== first.periodStart ||
      reservation.periodStart !== period.start ||
      atoms(reservation.reservedMicros, reservation.reservedSubmicros) !==
        amount(pair.heldAmount) ||
      attribution.uid !== first.resourceUid ||
      attribution.allowanceId !== first.allowanceId ||
      pair.rejection ||
      pair.waiver ||
      first.periodStart < period.start ||
      first.periodEnd > period.end ||
      !(
        (pair.status === "held" &&
          reservation.status === "reserved" &&
          a.status === "held" &&
          b.status === "held") ||
        (pair.status === "settled" &&
          reservation.status === "settled" &&
          a.status === "settled" &&
          b.status === "settled")
      )
    )
      throw new Error("Incomplete paired allocation");
    const originalAmounts: readonly [string, string] = pair.heldComponents ?? [
      decimal(
        ceilCharge(
          first.maxQuantity,
          pair.rates[0].unitPrice,
          pair.rates[0].unitQuantity,
          pair.precision,
        ),
      ),
      decimal(
        ceilCharge(
          second.maxQuantity,
          pair.rates[1].unitPrice,
          pair.rates[1].unitQuantity,
          pair.precision,
        ),
      ),
    ];
    const requests = [first, second] as const;
    const holds = [a, b] as const;
    for (const index of [0, 1] as const) {
      const request = requests[index];
      const hold = holds[index];
      const rate = pair.rates[index];
      if (
        !hold ||
        !rate ||
        !hold.heldRate ||
        hold.id !== request.id ||
        hold.resourceUid !== request.resourceUid ||
        hold.allowanceId !== request.allowanceId ||
        hold.componentId !== request.componentId ||
        canonical(hold.offering) !== canonical(request.offering) ||
        hold.periodStart !== request.periodStart ||
        hold.periodEnd !== request.periodEnd ||
        hold.reservedAt !== request.reservedAt ||
        (hold.windowMs ?? 60_000) !== windowMs ||
        hold.amount !== originalAmounts[index] ||
        !hold.heldRate.meter ||
        canonical(hold.heldRate) !==
          canonical({
            componentId: request.componentId,
            meter: hold.heldRate.meter,
            unitPrice: rate.unitPrice,
            unitQuantity: rate.unitQuantity,
            billingPrecision: pair.precision,
          }) ||
        hold.rejectionEvidenceId ||
        hold.waiverEvidenceId ||
        hold.releasedAt
      )
        throw new Error("Incomplete paired allocation");
    }
    if (
      amount(originalAmounts[0]) + amount(originalAmounts[1]) !== amount(pair.heldAmount) ||
      originalAmounts.some((value, index) => {
        const request = requests[index];
        const rate = pair.rates[index];
        return (
          !request ||
          !rate ||
          amount(value) < ceilCharge("1", rate.unitPrice, rate.unitQuantity, pair.precision) ||
          amount(value) >
            ceilCharge(request.maxQuantity, rate.unitPrice, rate.unitQuantity, pair.precision)
        );
      }) ||
      ((pair.funding ?? "full") === "full" &&
        [0, 1].some((index) => {
          const rate = pair.rates[index];
          const request = requests[index];
          return (
            !rate ||
            !request ||
            originalAmounts[index] !==
              decimal(
                ceilCharge(request.maxQuantity, rate.unitPrice, rate.unitQuantity, pair.precision),
              )
          );
        }))
    )
      throw new Error("Incomplete paired allocation");
    let periodEnd = first.periodEnd;
    if (pair.status === "held") {
      if (
        pair.readings ||
        pair.result ||
        a.reading !== null ||
        b.reading !== null ||
        a.record !== null ||
        b.record !== null
      )
        throw new Error("Incomplete paired allocation");
    } else {
      const readings = pair.readings;
      const result = pair.result;
      if (
        !readings ||
        !result ||
        !a.reading ||
        !b.reading ||
        !a.record ||
        !b.record ||
        canonical(readings[0]) !== canonical(a.reading) ||
        canonical(readings[1]) !== canonical(b.reading) ||
        canonical(result.first) !== canonical(a.record) ||
        canonical(result.second) !== canonical(b.record) ||
        canonical(result.reservation) !== canonical(reservation)
      )
        throw new Error("Incomplete paired allocation");
      periodEnd = readings[0].periodEnd;
      if (
        periodEnd < first.periodStart ||
        periodEnd > first.periodEnd ||
        readings[1].periodEnd !== periodEnd ||
        readings[0].recordedAt !== readings[1].recordedAt ||
        readings[0].recordedAt < periodEnd ||
        readings[0].measurementId === readings[1].measurementId
      )
        throw new Error("Incomplete paired allocation");
      let total = 0n;
      for (const index of [0, 1] as const) {
        const request = requests[index];
        const hold = holds[index];
        const reading = readings[index];
        const record = index === 0 ? result.first : result.second;
        const measurement = yield* get<{ kind: string; reading: MeterReading; recordId: string }>(
          "settlement_measurement",
          reading.measurementId,
        );
        const usage = yield* get<UsageRecord>(
          "usage",
          `${record.allowanceId}:${record.recordedAt}:${record.id}`,
        );
        if (
          reading.resourceUid !== request.resourceUid ||
          reading.componentId !== request.componentId ||
          reading.periodStart !== request.periodStart ||
          record.resourceUid !== request.resourceUid ||
          record.allowanceId !== request.allowanceId ||
          canonical(record.offering) !== canonical(request.offering) ||
          record.componentId !== request.componentId ||
          record.kind !== "metered" ||
          record.operationId !== null ||
          record.meter !== hold.heldRate?.meter ||
          record.quantity !== reading.quantity ||
          record.periodStart !== request.periodStart ||
          record.periodEnd !== periodEnd ||
          record.recordedAt !== reading.recordedAt ||
          record.asset !== (reservation.currency ?? "USD") ||
          !measurement ||
          measurement.kind !== "single" ||
          measurement.recordId !== record.id ||
          canonical(measurement.reading) !== canonical(reading) ||
          !usage ||
          canonical(usage) !== canonical(record)
        )
          throw new Error("Incomplete paired allocation");
        total += amount(record.amount);
      }
      const actualFirst = ceilCharge(
        readings[0].quantity,
        pair.rates[0].unitPrice,
        pair.rates[0].unitQuantity,
        pair.precision,
      );
      const actualSecond = ceilCharge(
        readings[1].quantity,
        pair.rates[1].unitPrice,
        pair.rates[1].unitQuantity,
        pair.precision,
      );
      const settled = atoms(reservation.settledMicros, reservation.settledSubmicros);
      const firstCharge = actualFirst < settled ? actualFirst : settled;
      if (
        total !== settled ||
        amount(result.first.amount) !== firstCharge ||
        amount(result.second.amount) !== settled - firstCharge ||
        amount(result.absorbedFirst) !== actualFirst - amount(result.first.amount) ||
        amount(result.absorbedSecond) !== actualSecond - amount(result.second.amount) ||
        amount(result.absorbedAmount) !== actualFirst + actualSecond - settled ||
        amount(result.absorbedAmount) !==
          atoms(reservation.absorbedMicros, reservation.absorbedSubmicros)
      )
        throw new Error("Incomplete paired allocation");
    }
    for (const request of requests) {
      const range = yield* get<RuntimeGrantRequest>(RANGE, rangeKey(request));
      if (!range || canonical(range) !== canonical({ ...request, periodEnd }))
        throw new Error("Incomplete paired allocation");
    }
    const firstRate = a.heldRate;
    const secondRate = b.heldRate;
    if (!firstRate || !secondRate) throw new Error("Incomplete paired allocation");
    return {
      reservation,
      appId: pair.appId,
      first: { meter: firstRate.meter, ...pair.rates[0] },
      second: { meter: secondRate.meter, ...pair.rates[1] },
      precision: pair.precision,
      priceVersion: pair.priceVersion,
      periodEnd,
      heldComponents: [originalAmounts[0], originalAmounts[1]],
      heldAmount: pair.heldAmount,
    };
  }

  *reserveTransaction(
    principal: Principal,
    organization: string,
    request: RuntimeGrantRequest,
    windowMs: MeterWindowMs = 60_000,
  ): Transaction<Reservation> {
    yield* this.ledger.authorizeTransaction(principal, organization);
    if (
      !identifier(request.id) ||
      !identifier(request.resourceUid) ||
      !identifier(request.allowanceId) ||
      !identifier(request.componentId) ||
      !identifier(this.priceVersion)
    )
      invalid();
    if (!validMeterWindowMs(windowMs)) invalidSpec();
    const previous = yield* get<RuntimeGrant>(ALLOCATION, request.id);
    if (previous && canonical(previous.request) !== canonical(request))
      throw new Problem(409, "idempotency-conflict");
    const state = yield* get<RecordState>("resource", request.resourceUid);
    if (!state?.resource.confirmed) invalidSpec();
    const appId = this.appFor(organization, state.resource);
    if (!identifier(appId)) invalid();
    if (previous) {
      if (previous.appId !== appId) throw new Problem(409, "idempotency-conflict");
      return (yield* verifiedAllocation(previous, windowMs)).reservation;
    }
    // These records are created together. A partial restore must not turn
    // a replay into a new allocation at a potentially different price.
    const reservationId = billingId(request.id);
    if (
      (yield* get("billing-reservation", reservationId)) ||
      (yield* get("settlement_meter_hold", request.id)) ||
      (yield* get(ATTRIBUTION, reservationId)) ||
      (yield* get(RANGE, rangeKey(request)))
    )
      throw new Error("Incomplete metered allocation");
    const offering = this.settlement.offering(request.offering);
    if (
      offering.pricing !== "metered" ||
      offering.asset !== (this.settlement.config.currency ?? "USD") ||
      (offering.billingPrecision !== 6 &&
        !(
          this.settlement.config.collectionMode === "threshold-v1" &&
          offering.asset === "USD" &&
          offering.billingPrecision === 8
        ))
    )
      invalidSpec();
    const component = offering.components.find(
      (c) => c.kind === "metered" && c.id === request.componentId,
    );
    if (component?.kind !== "metered" || amount(component.unitPrice) === 0n) invalidSpec();
    const reserved = moneyParts(
      ceilCharge(
        request.maxQuantity,
        component.unitPrice,
        component.unitQuantity,
        offering.billingPrecision,
      ),
    );
    const grant: RuntimeGrant = {
      request,
      appId,
      meter: component.meter,
      unitPrice: component.unitPrice,
      unitQuantity: component.unitQuantity,
      precision: offering.billingPrecision,
      priceVersion: this.priceVersion,
      reservedMicros: reserved.micros,
      ...(reserved.submicros ? { reservedSubmicros: reserved.submicros } : {}),
    };
    yield* requireRuntimeRate(organization, this.priceVersion, request.allowanceId, offering);
    const reservation = yield* this.ledger.reserveMeteredWindow(
      principal,
      organization,
      {
        id: reservationId,
        service: "runtime",
        meter: "resource",
        appId,
        at: request.periodStart,
        priceVersion: this.priceVersion,
        amountMicros: reserved.micros,
        ...(reserved.submicros ? { amountSubmicros: reserved.submicros } : {}),
      },
      request.reservedAt,
    );
    if ((reservation.currency ?? "USD") !== offering.asset) invalidSpec();
    const period = yield* get<Period>("billing-period", reservation.periodStart);
    if (!period || request.periodEnd > period.end) invalidSpec(); // Meter must split at the exact monthly boundary.
    yield* this.settlement.reserveMeteredHold(
      request.id,
      request.allowanceId,
      decimal(atoms(reserved.micros, reserved.submicros)),
      request.resourceUid,
      request.componentId,
      request.offering,
      request.periodStart,
      request.periodEnd,
      request.reservedAt,
      windowMs,
    );
    // Every valid windowMs (1m/15m/60m) divides 1h and stays inside one UTC hour,
    // so scanning the full hour prefix detects overlaps across mixed window sizes.
    yield* checkRange(request, false);
    const attribution = {
      allowanceId: request.allowanceId,
      uid: request.resourceUid,
    } satisfies Attribution;
    yield* put(ATTRIBUTION, reservationId, attribution);
    yield* put(ALLOCATION, request.id, grant);
    yield* put(RANGE, rangeKey(request), request);
    yield* advanceRangeHead(request, false);
    return reservation;
  }

  /** One monetary reservation covers two immutable component rates. This
   * permits the final measured mix to use the whole pre-authorized amount. */
  *reservePairedTransaction(
    principal: Principal,
    organization: string,
    id: string,
    first: RuntimeGrantRequest,
    second: RuntimeGrantRequest,
    windowMs: MeterWindowMs = 60_000,
    funding: "full" | "available" = "full",
  ): Transaction<Reservation> {
    yield* this.ledger.authorizeTransaction(principal, organization);
    if (
      !identifier(id) ||
      !validMeterWindowMs(windowMs) ||
      (funding !== "full" && funding !== "available") ||
      !identifier(first.id) ||
      !identifier(second.id) ||
      first.id === second.id ||
      first.resourceUid !== second.resourceUid ||
      first.allowanceId !== second.allowanceId ||
      canonical(first.offering) !== canonical(second.offering) ||
      first.componentId === second.componentId ||
      first.periodStart !== second.periodStart ||
      first.periodEnd !== second.periodEnd ||
      first.reservedAt !== second.reservedAt ||
      [first, second].some(
        (r) =>
          !identifier(r.resourceUid) || !identifier(r.allowanceId) || !identifier(r.componentId),
      )
    )
      invalid();
    const reservationId = `meter_pair_${id}`;
    if (!identifier(reservationId)) invalid();
    const prior = yield* get<RuntimePair>(PAIR, id);
    if (prior) {
      if (prior.status === "rejected" || prior.status === "waived")
        throw new Problem(409, "idempotency-conflict");
      if (
        canonical(prior.first) !== canonical(first) ||
        canonical(prior.second) !== canonical(second) ||
        (prior.funding ?? "full") !== funding
      )
        throw new Problem(409, "idempotency-conflict");
      const reservation = yield* get<Reservation>("billing-reservation", reservationId);
      const a = yield* get<StoredMeteredHold>("settlement_meter_hold", first.id);
      const b = yield* get<StoredMeteredHold>("settlement_meter_hold", second.id);
      const attribution = yield* get<Attribution>(ATTRIBUTION, reservationId);
      if (
        !reservation ||
        !a ||
        !b ||
        !attribution ||
        attribution.allowanceId !== first.allowanceId ||
        attribution.uid !== first.resourceUid ||
        reservation.id !== reservationId ||
        reservation.service !== "runtime" ||
        reservation.meter !== "resource" ||
        reservation.reservedAt !== first.periodStart ||
        atoms(reservation.reservedMicros, reservation.reservedSubmicros) !==
          amount(prior.heldAmount) ||
        amount(a.amount) + amount(b.amount) !== amount(prior.heldAmount) ||
        (a.windowMs ?? 60_000) !== windowMs ||
        (b.windowMs ?? 60_000) !== windowMs ||
        a.id !== first.id ||
        b.id !== second.id ||
        a.resourceUid !== first.resourceUid ||
        b.resourceUid !== second.resourceUid ||
        a.allowanceId !== first.allowanceId ||
        b.allowanceId !== second.allowanceId ||
        a.componentId !== first.componentId ||
        b.componentId !== second.componentId ||
        a.periodStart !== first.periodStart ||
        b.periodStart !== second.periodStart ||
        a.periodEnd !== first.periodEnd ||
        b.periodEnd !== second.periodEnd ||
        a.reservedAt !== first.reservedAt ||
        b.reservedAt !== second.reservedAt ||
        !a.heldRate ||
        !b.heldRate ||
        a.heldRate.unitPrice !== prior.rates[0].unitPrice ||
        b.heldRate.unitPrice !== prior.rates[1].unitPrice ||
        a.heldRate.unitQuantity !== prior.rates[0].unitQuantity ||
        b.heldRate.unitQuantity !== prior.rates[1].unitQuantity ||
        a.heldRate.billingPrecision !== prior.precision ||
        b.heldRate.billingPrecision !== prior.precision ||
        prior.appId !== reservation.appId ||
        reservation.priceVersion !== prior.priceVersion ||
        canonical(a.offering) !== canonical(first.offering) ||
        canonical(b.offering) !== canonical(second.offering) ||
        a.amount !==
          (prior.heldComponents?.[0] ??
            decimal(
              ceilCharge(
                first.maxQuantity,
                prior.rates[0].unitPrice,
                prior.rates[0].unitQuantity,
                prior.precision,
              ),
            )) ||
        b.amount !==
          (prior.heldComponents?.[1] ??
            decimal(
              ceilCharge(
                second.maxQuantity,
                prior.rates[1].unitPrice,
                prior.rates[1].unitQuantity,
                prior.precision,
              ),
            )) ||
        (prior.status === "held" &&
          (a.status !== "held" || b.status !== "held" || reservation.status !== "reserved")) ||
        (prior.status === "settled" &&
          (a.status !== "settled" || b.status !== "settled" || reservation.status !== "settled"))
      )
        throw new Error("Incomplete paired allocation");
      return reservation;
    }
    if (
      (yield* get("billing-reservation", reservationId)) ||
      (yield* get("settlement_meter_hold", first.id)) ||
      (yield* get("settlement_meter_hold", second.id))
    )
      throw new Error("Incomplete paired allocation");
    const state = yield* get<RecordState>("resource", first.resourceUid);
    if (!state?.resource.confirmed) invalidSpec();
    const appId = this.appFor(organization, state.resource);
    if (!identifier(appId)) invalid();
    const offering = this.settlement.offering(first.offering);
    if (
      offering.pricing !== "metered" ||
      offering.asset !== (this.settlement.config.currency ?? "USD") ||
      (offering.billingPrecision !== 6 &&
        !(
          this.settlement.config.collectionMode === "threshold-v1" &&
          offering.asset === "USD" &&
          offering.billingPrecision === 8
        ))
    )
      invalidSpec();
    const component = (request: RuntimeGrantRequest) =>
      offering.components.find((c) => c.kind === "metered" && c.id === request.componentId);
    const a = component(first),
      b = component(second);
    if (
      a?.kind !== "metered" ||
      b?.kind !== "metered" ||
      amount(a.unitPrice) === 0n ||
      amount(b.unitPrice) === 0n
    )
      invalidSpec();
    const costA = ceilCharge(
      first.maxQuantity,
      a.unitPrice,
      a.unitQuantity,
      offering.billingPrecision,
    );
    const costB = ceilCharge(
      second.maxQuantity,
      b.unitPrice,
      b.unitQuantity,
      offering.billingPrecision,
    );
    yield* requireRuntimeRate(organization, this.priceVersion, first.allowanceId, offering);
    let heldA = costA,
      heldB = costB;
    if (funding === "available") {
      if (
        this.settlement.config.collectionMode !== "threshold-v1" ||
        offering.billingPrecision !== 8
      )
        invalidSpec();
      const allowance = yield* this.settlement.allowance(true, first.allowanceId);
      const ledgerAvailable = yield* this.ledger.remainingMeteredAtomsTransaction(
        principal,
        organization,
        this.priceVersion,
        first.periodStart,
        first.reservedAt,
      );
      const available = amount(allowance.availableAmount);
      const cap = [costA + costB, available, ledgerAvailable].reduce((a, b) => (a < b ? a : b));
      const minimumA = ceilCharge("1", a.unitPrice, a.unitQuantity, offering.billingPrecision);
      const minimumB = ceilCharge("1", b.unitPrice, b.unitQuantity, offering.billingPrecision);
      if (costA < minimumA || costB < minimumB || cap < minimumA + minimumB)
        throw new Problem(409, "billing-limit");
      heldA = costA < cap - minimumB ? costA : cap - minimumB;
      heldB = cap - heldA;
    }
    const reserved = moneyParts(heldA + heldB);
    const reservation = yield* this.ledger.reserveMeteredWindow(
      principal,
      organization,
      {
        id: reservationId,
        service: "runtime",
        meter: "resource",
        appId,
        at: first.periodStart,
        priceVersion: this.priceVersion,
        amountMicros: reserved.micros,
        ...(reserved.submicros ? { amountSubmicros: reserved.submicros } : {}),
      },
      first.reservedAt,
    );
    if ((reservation.currency ?? "USD") !== offering.asset) invalidSpec();
    const period = yield* get<Period>("billing-period", reservation.periodStart);
    if (!period || first.periodEnd > period.end) invalidSpec();
    for (const [request, cost] of [
      [first, heldA],
      [second, heldB],
    ] as const) {
      yield* this.settlement.reserveMeteredHold(
        request.id,
        request.allowanceId,
        decimal(cost),
        request.resourceUid,
        request.componentId,
        request.offering,
        request.periodStart,
        request.periodEnd,
        request.reservedAt,
        windowMs,
      );
      yield* checkRange(request, funding === "available");
    }
    yield* put(ATTRIBUTION, reservationId, {
      allowanceId: first.allowanceId,
      uid: first.resourceUid,
    } satisfies Attribution);
    yield* put(RANGE, rangeKey(first), first);
    yield* put(RANGE, rangeKey(second), second);
    yield* advanceRangeHead(first, funding === "available");
    yield* advanceRangeHead(second, funding === "available");
    yield* put(PAIR, id, {
      id,
      first,
      second,
      appId,
      priceVersion: this.priceVersion,
      reservationId,
      rates: [
        { unitPrice: a.unitPrice, unitQuantity: a.unitQuantity },
        { unitPrice: b.unitPrice, unitQuantity: b.unitQuantity },
      ],
      precision: offering.billingPrecision,
      funding,
      heldComponents: [decimal(heldA), decimal(heldB)],
      heldAmount: decimal(heldA + heldB),
      status: "held",
    } satisfies RuntimePair);
    return reservation;
  }

  /** Exact final readings draw from the pair's one pre-funded monetary cap.
   * A missing reading keeps both component holds and the ledger hold intact. */
  *recordPairedTransaction(
    id: string,
    firstReading: MeterReading,
    secondReading: MeterReading,
    now: string,
  ): Transaction<RuntimePairedMeterResult> {
    if (!identifier(id)) invalid();
    const pair = yield* get<RuntimePair>(PAIR, id);
    if (!pair) notFound();
    if (pair.status === "rejected" || (pair.status === "waived" && !pair.waiver?.overdue))
      throw new Problem(409, "idempotency-conflict");
    if (pair.status === "settled") {
      if (
        !pair.readings ||
        !pair.result ||
        canonical(pair.readings) !== canonical([firstReading, secondReading])
      )
        throw new Problem(409, "idempotency-conflict");
      const a = yield* get<StoredMeteredHold>("settlement_meter_hold", pair.first.id);
      const b = yield* get<StoredMeteredHold>("settlement_meter_hold", pair.second.id);
      const reservation = yield* get<Reservation>("billing-reservation", pair.reservationId);
      if (
        a?.status !== "settled" ||
        b?.status !== "settled" ||
        reservation?.status !== "settled" ||
        !a.record ||
        !b.record ||
        canonical(a.reading) !== canonical(firstReading) ||
        canonical(b.reading) !== canonical(secondReading) ||
        canonical(a.record) !== canonical(pair.result.first) ||
        canonical(b.record) !== canonical(pair.result.second) ||
        canonical(reservation) !== canonical(pair.result.reservation)
      )
        throw new Error("Incomplete paired settlement");
      return pair.result;
    }
    if (
      firstReading.resourceUid !== pair.first.resourceUid ||
      secondReading.resourceUid !== pair.second.resourceUid ||
      firstReading.componentId !== pair.first.componentId ||
      secondReading.componentId !== pair.second.componentId ||
      firstReading.periodStart !== pair.first.periodStart ||
      secondReading.periodStart !== pair.second.periodStart ||
      firstReading.periodEnd !== secondReading.periodEnd ||
      firstReading.periodEnd > pair.first.periodEnd ||
      firstReading.recordedAt !== secondReading.recordedAt
    )
      invalidSpec();
    if (pair.waiver) {
      const { reservation } = pair.waiver;
      const a = yield* get<StoredMeteredHold>("settlement_meter_hold", pair.first.id);
      const b = yield* get<StoredMeteredHold>("settlement_meter_hold", pair.second.id);
      if (!a?.heldRate || !b?.heldRate) throw new Error("Incomplete paired waiver allocation");
      return {
        first: waivedUsage(
          pair.first,
          a.heldRate.meter,
          firstReading.quantity,
          firstReading,
          reservation,
        ),
        second: waivedUsage(
          pair.second,
          b.heldRate.meter,
          secondReading.quantity,
          secondReading,
          reservation,
        ),
        reservation,
        absorbedFirst: "0",
        absorbedSecond: "0",
        absorbedAmount: "0",
        waived: true,
      };
    }
    const measured =
      ceilCharge(
        firstReading.quantity,
        pair.rates[0].unitPrice,
        pair.rates[0].unitQuantity,
        pair.precision,
      ) +
      ceilCharge(
        secondReading.quantity,
        pair.rates[1].unitPrice,
        pair.rates[1].unitQuantity,
        pair.precision,
      );
    const records = yield* this.settlement.recordPairedMeteredAgainstHolds(
      { id: pair.first.id, reading: firstReading },
      { id: pair.second.id, reading: secondReading },
      now,
    );
    const measuredParts = split(measured);
    const reservation = yield* finishMeasurement(
      pair.reservationId,
      measuredParts.micros,
      firstReading.recordedAt,
      measuredParts.submicros,
    );
    const applied = atoms(reservation.settledMicros, reservation.settledSubmicros);
    if (
      reservation.appId !== pair.appId ||
      reservation.priceVersion !== pair.priceVersion ||
      amount(records.first.amount) + amount(records.second.amount) !== applied ||
      records.absorbedAmount !== decimal(measured - applied)
    )
      throw new Error("Paired metered charge mismatch");
    for (const request of [pair.first, pair.second]) {
      if (firstReading.periodEnd < request.periodEnd) {
        const key = rangeKey(request);
        const range = yield* get<RuntimeGrantRequest>(RANGE, key);
        if (!range || canonical(range) !== canonical(request))
          throw new Error("Paired metered range missing");
        yield* put(RANGE, key, { ...request, periodEnd: firstReading.periodEnd });
        yield* clipRangeHead(request, firstReading.periodEnd);
      }
    }
    const result: RuntimePairedMeterResult = {
      first: records.first,
      second: records.second,
      reservation,
      absorbedFirst: decimal(
        ceilCharge(
          firstReading.quantity,
          pair.rates[0].unitPrice,
          pair.rates[0].unitQuantity,
          pair.precision,
        ) - amount(records.first.amount),
      ),
      absorbedSecond: decimal(
        ceilCharge(
          secondReading.quantity,
          pair.rates[1].unitPrice,
          pair.rates[1].unitQuantity,
          pair.precision,
        ) - amount(records.second.amount),
      ),
      absorbedAmount: records.absorbedAmount,
    };
    yield* put(PAIR, id, {
      ...pair,
      status: "settled",
      readings: [firstReading, secondReading],
      result,
    } satisfies RuntimePair);
    return result;
  }

  /** Internal-only terminal path for a broker-authenticated native SQL rejection
   * with proven atomic rollback. Unknown exceptions must keep the pair held. */
  *releaseRejectedPairTransaction(
    pairId: string,
    evidenceId: string,
    recordedAt: string,
  ): Transaction<Reservation> {
    return yield* this.releaseTerminalPairTransaction(pairId, evidenceId, recordedAt, "rejection");
  }

  /** @internal A trusted operator may release a dispatched pair only after the
   * physical database is durably disposed, its circuit is fenced, and the
   * loss has been accepted. No native usage measurement is inferred. */
  *waiveDispatchedPairTransaction(
    pairId: string,
    evidenceId: string,
    recordedAt: string,
  ): Transaction<Reservation> {
    return yield* this.releaseTerminalPairTransaction(pairId, evidenceId, recordedAt, "waiver");
  }

  /** When the window of a runtime reservation ends. Null if it is not held, or
   * belongs to no meter of this allocator. */
  *openWindowEnd(reservation: Reservation): Transaction<string | null> {
    if (reservation.status !== "reserved" || reservation.service !== "runtime") return null;
    const { id } = reservation;
    const pair = id.startsWith(PAIR_RESERVATION)
      ? yield* get<RuntimePair>(PAIR, id.slice(PAIR_RESERVATION.length))
      : null;
    if (pair?.reservationId === id) return pair.first.periodEnd;
    const grant = id.startsWith("meter_")
      ? yield* get<RuntimeGrant>(ALLOCATION, id.slice("meter_".length))
      : null;
    return grant?.request.periodEnd ?? null;
  }

  /** Give up a measurement that never arrived, so that it cannot hold the
   * customer's money or keep the month open for ever. The customer pays nothing
   * for it. The caller decides how long to wait after the window. A reading that
   * still arrives is accepted without a charge. */
  *waiveOverdueTransaction(reservationId: string, recordedAt: string): Transaction<Reservation> {
    if (!identifier(reservationId)) invalid();
    const timestamp = parseTimestamp(recordedAt);
    if (!timestamp) invalid();
    const reservation = yield* get<Reservation>("billing-reservation", reservationId);
    if (!reservation) notFound();
    const pairId = reservationId.startsWith(PAIR_RESERVATION)
      ? reservationId.slice(PAIR_RESERVATION.length)
      : null;
    const pair = pairId ? yield* get<RuntimePair>(PAIR, pairId) : null;
    if (pairId && pair?.reservationId === reservationId) {
      if (pair.waiver?.overdue) return reservation;
      // The reservation itself is the evidence: it is given up at most once.
      return yield* this.releaseTerminalPairTransaction(
        pairId,
        reservationId,
        timestamp.canonical,
        "waiver",
        true,
      );
    }
    const id = reservationId.slice("meter_".length);
    const grant = yield* get<RuntimeGrant>(ALLOCATION, id);
    if (!grant || billingId(id) !== reservationId) notFound();
    const hold = yield* get<StoredMeteredHold>("settlement_meter_hold", id);
    if (hold?.status === "released" && hold.waiverEvidenceId === reservationId)
      return yield* releaseReservation(reservationId);
    yield* verifiedAllocation(grant);
    if (timestamp.canonical < grant.request.periodEnd) invalidSpec();
    yield* this.settlement.waiveMeteredHold(id, reservationId, timestamp.canonical);
    return yield* releaseReservation(reservationId);
  }

  private *releaseTerminalPairTransaction(
    pairId: string,
    evidenceId: string,
    recordedAt: string,
    disposition: "rejection" | "waiver",
    overdue = false,
  ): Transaction<Reservation> {
    if (!identifier(pairId) || !identifier(evidenceId)) invalid();
    const timestamp = parseTimestamp(recordedAt);
    if (!timestamp) invalid();
    recordedAt = timestamp.canonical;
    const pair = yield* get<RuntimePair>(PAIR, pairId);
    if (!pair) notFound();
    const evidence = yield* get<{
      pairId: string;
      reservationId: string;
      recordedAt: string;
      kind?: "rejection" | "waiver";
    }>(REJECTED_EVIDENCE, evidenceId);
    const reservation = yield* get<Reservation>("billing-reservation", pair.reservationId);
    const first = yield* get<StoredMeteredHold>("settlement_meter_hold", pair.first.id);
    const second = yield* get<StoredMeteredHold>("settlement_meter_hold", pair.second.id);
    const attribution = yield* get<Attribution>(ATTRIBUTION, pair.reservationId);
    if (
      !reservation ||
      !first ||
      !second ||
      !attribution ||
      pair.id !== pairId ||
      pair.first.id === pair.second.id ||
      pair.first.resourceUid !== pair.second.resourceUid ||
      pair.first.allowanceId !== pair.second.allowanceId ||
      canonical(pair.first.offering) !== canonical(pair.second.offering) ||
      pair.first.componentId === pair.second.componentId ||
      pair.first.periodStart !== pair.second.periodStart ||
      pair.first.periodEnd !== pair.second.periodEnd ||
      pair.first.reservedAt !== pair.second.reservedAt ||
      pair.reservationId !== `meter_pair_${pairId}` ||
      reservation.id !== pair.reservationId ||
      reservation.service !== "runtime" ||
      reservation.meter !== "resource" ||
      reservation.appId !== pair.appId ||
      reservation.priceVersion !== pair.priceVersion ||
      reservation.reservedAt !== pair.first.periodStart ||
      atoms(reservation.reservedMicros, reservation.reservedSubmicros) !==
        amount(pair.heldAmount) ||
      attribution.uid !== pair.first.resourceUid ||
      attribution.allowanceId !== pair.first.allowanceId ||
      first.id !== pair.first.id ||
      second.id !== pair.second.id ||
      first.resourceUid !== pair.first.resourceUid ||
      second.resourceUid !== pair.second.resourceUid ||
      first.allowanceId !== pair.first.allowanceId ||
      second.allowanceId !== pair.second.allowanceId ||
      first.componentId !== pair.first.componentId ||
      second.componentId !== pair.second.componentId ||
      canonical(first.offering) !== canonical(pair.first.offering) ||
      canonical(second.offering) !== canonical(pair.second.offering) ||
      first.periodStart !== pair.first.periodStart ||
      second.periodStart !== pair.second.periodStart ||
      first.periodEnd !== pair.first.periodEnd ||
      second.periodEnd !== pair.second.periodEnd ||
      first.reservedAt !== pair.first.reservedAt ||
      second.reservedAt !== pair.second.reservedAt ||
      !first.heldRate ||
      !second.heldRate ||
      first.heldRate.unitPrice !== pair.rates[0].unitPrice ||
      second.heldRate.unitPrice !== pair.rates[1].unitPrice ||
      first.heldRate.unitQuantity !== pair.rates[0].unitQuantity ||
      second.heldRate.unitQuantity !== pair.rates[1].unitQuantity ||
      first.heldRate.billingPrecision !== pair.precision ||
      second.heldRate.billingPrecision !== pair.precision ||
      first.amount !==
        (pair.heldComponents?.[0] ??
          decimal(
            ceilCharge(
              pair.first.maxQuantity,
              pair.rates[0].unitPrice,
              pair.rates[0].unitQuantity,
              pair.precision,
            ),
          )) ||
      second.amount !==
        (pair.heldComponents?.[1] ??
          decimal(
            ceilCharge(
              pair.second.maxQuantity,
              pair.rates[1].unitPrice,
              pair.rates[1].unitQuantity,
              pair.precision,
            ),
          )) ||
      amount(first.amount) + amount(second.amount) !== amount(pair.heldAmount)
    )
      throw new Error(
        disposition === "waiver"
          ? "Incomplete paired waiver allocation"
          : "Incomplete paired rejection allocation",
      );
    if (recordedAt < (disposition === "waiver" ? pair.first.periodEnd : pair.first.periodStart))
      invalidSpec();
    if (pair.status === (disposition === "waiver" ? "waived" : "rejected")) {
      const receipt = disposition === "waiver" ? pair.waiver : pair.rejection;
      if (
        receipt?.evidenceId !== evidenceId ||
        receipt.recordedAt !== recordedAt ||
        (disposition === "waiver" ? pair.rejection !== undefined : pair.waiver !== undefined) ||
        pair.readings !== undefined ||
        pair.result !== undefined ||
        evidence?.pairId !== pairId ||
        evidence.reservationId !== pair.reservationId ||
        evidence.recordedAt !== recordedAt ||
        (evidence.kind ?? "rejection") !== disposition ||
        reservation.status !== "released" ||
        reservation.settledMicros !== 0 ||
        reservation.absorbedMicros !== 0 ||
        canonical(reservation) !== canonical(receipt.reservation) ||
        first.status !== "released" ||
        second.status !== "released" ||
        first.waiverEvidenceId !== (disposition === "waiver" ? evidenceId : undefined) ||
        second.waiverEvidenceId !== (disposition === "waiver" ? evidenceId : undefined) ||
        first.rejectionEvidenceId !== (disposition === "rejection" ? evidenceId : undefined) ||
        second.rejectionEvidenceId !== (disposition === "rejection" ? evidenceId : undefined) ||
        first.releasedAt !== recordedAt ||
        second.releasedAt !== recordedAt ||
        first.reading !== null ||
        second.reading !== null ||
        first.record !== null ||
        second.record !== null
      )
        throw new Problem(409, "idempotency-conflict");
      for (const request of [pair.first, pair.second]) {
        const range = yield* get<RuntimeGrantRequest>(RANGE, rangeKey(request));
        if (
          !range ||
          canonical(range) !==
            canonical(
              disposition === "waiver" ? request : { ...request, periodEnd: request.periodStart },
            )
        )
          throw new Error(
            disposition === "waiver"
              ? "Incomplete paired waiver range"
              : "Incomplete paired rejection range",
          );
      }
      return reservation;
    }
    if (
      pair.status !== "held" ||
      evidence ||
      pair.rejection ||
      pair.waiver ||
      pair.readings ||
      pair.result ||
      reservation.status !== "reserved" ||
      first.status !== "held" ||
      second.status !== "held" ||
      first.reading !== null ||
      second.reading !== null ||
      first.record !== null ||
      second.record !== null ||
      first.rejectionEvidenceId ||
      second.rejectionEvidenceId ||
      first.waiverEvidenceId ||
      second.waiverEvidenceId
    )
      throw new Problem(409, "idempotency-conflict");
    for (const request of [pair.first, pair.second]) {
      const range = yield* get<RuntimeGrantRequest>(RANGE, rangeKey(request));
      if (!range || canonical(range) !== canonical(request))
        throw new Error(
          disposition === "waiver"
            ? "Paired waiver range missing"
            : "Paired rejection range missing",
        );
    }
    if (disposition === "waiver")
      yield* this.settlement.waiveDispatchedPairedMeteredHolds(
        pair.first.id,
        pair.second.id,
        evidenceId,
        recordedAt,
      );
    else
      yield* this.settlement.releaseRejectedPairedMeteredHolds(
        pair.first.id,
        pair.second.id,
        evidenceId,
        recordedAt,
      );
    const released = yield* releaseReservation(pair.reservationId);
    if (disposition === "rejection")
      for (const request of [pair.first, pair.second]) {
        yield* put(RANGE, rangeKey(request), { ...request, periodEnd: request.periodStart });
        yield* clipRangeHead(request, request.periodStart);
      }
    yield* put(REJECTED_EVIDENCE, evidenceId, {
      pairId,
      reservationId: pair.reservationId,
      recordedAt,
      kind: disposition,
    });
    yield* put(PAIR, pairId, {
      ...pair,
      status: disposition === "waiver" ? "waived" : "rejected",
      ...(disposition === "waiver"
        ? {
            waiver: {
              evidenceId,
              recordedAt,
              reservation: released,
              ...(overdue ? { overdue: true as const } : {}),
            },
          }
        : { rejection: { evidenceId, recordedAt, reservation: released } }),
    } satisfies RuntimePair);
    return released;
  }

  /** The trusted selector must have fenced this grant and proven that no
   * billable execution or unresolved subhold remains. Settlement checks
   * the issuer's durable cutoff and refuses an already-started window. */
  *releaseUnstartedTransaction(id: string, stoppedAt: string): Transaction<Reservation> {
    if (!identifier(id)) invalid();
    const grant = yield* get<RuntimeGrant>(ALLOCATION, id);
    if (!grant) notFound();
    if (stoppedAt > grant.request.periodStart) invalidSpec();
    yield* this.settlement.releaseUnstartedMeteredHold(id, stoppedAt);
    return yield* releaseReservation(billingId(id));
  }

  /** Call only with an authenticated executor's final measurement, including a proven zero. */
  async record(
    organization: string,
    id: string,
    trustedReading: MeterReading,
    now: string,
  ): Promise<RuntimeMeterResult> {
    return this.store.transact(organization, () => this.recordTransaction(id, trustedReading, now));
  }

  *recordTransaction(
    id: string,
    trustedReading: MeterReading,
    now: string,
  ): Transaction<RuntimeMeterResult> {
    if (!identifier(id)) invalid();
    const grant = yield* get<RuntimeGrant>(ALLOCATION, id);
    if (!grant) notFound();
    if (
      trustedReading.resourceUid !== grant.request.resourceUid ||
      trustedReading.componentId !== grant.request.componentId ||
      trustedReading.periodStart !== grant.request.periodStart ||
      trustedReading.periodEnd > grant.request.periodEnd
    )
      invalidSpec();
    const late = yield* waivedReading(grant, trustedReading, trustedReading.quantity);
    if (late) return late;
    const wasHeld = yield* ensureHeldRate(id, grant);
    const usage = yield* this.settlement.recordMeteredAgainstHold(id, trustedReading, now);
    if (!usage) throw new Error("Metered attribution invariant");
    const measured = ceilCharge(
      trustedReading.quantity,
      grant.unitPrice,
      grant.unitQuantity,
      grant.precision,
    );
    return yield* this.finishReading(id, grant, wasHeld, trustedReading, usage, measured);
  }

  /** @internal Direct trusted runtime boundary. An authenticated storage
   * meter proves the integral; this adapter never accepts a monetary amount. */
  *recordStorageTransaction(
    id: string,
    trustedReading: StorageMeterReading,
    now: string,
  ): Transaction<RuntimeMeterResult> {
    if (
      !identifier(id) ||
      !trustedReading ||
      typeof trustedReading !== "object" ||
      Array.isArray(trustedReading)
    )
      invalid();
    const keys = Object.keys(trustedReading).sort();
    if (
      canonical(keys) !==
      canonical(
        [
          "measurementId",
          "resourceUid",
          "componentId",
          "byteMilliseconds",
          "periodStart",
          "periodEnd",
          "recordedAt",
        ].sort(),
      )
    )
      invalid();
    const grant = yield* get<RuntimeGrant>(ALLOCATION, id);
    if (!grant) notFound();
    if (
      grant.meter !== STORAGE_BYTE_SECONDS_METER ||
      trustedReading.resourceUid !== grant.request.resourceUid ||
      trustedReading.componentId !== grant.request.componentId ||
      trustedReading.periodStart !== grant.request.periodStart ||
      trustedReading.periodEnd > grant.request.periodEnd
    )
      invalidSpec();
    const late = yield* waivedReading(
      grant,
      trustedReading,
      ((storageIntegral(trustedReading.byteMilliseconds) + 999n) / 1000n).toString(),
    );
    if (late) return late;
    const { hold, period, range: previousRange } = yield* verifiedAllocation(grant);
    const expectedRange =
      hold.status === "settled" && hold.reading
        ? { ...grant.request, periodEnd: hold.reading.periodEnd }
        : grant.request;
    if (!previousRange || canonical(previousRange) !== canonical(expectedRange))
      throw new Error("Incomplete storage allocation range");
    if (!hold.heldRate) throw new Error("Storage hold lacks its pinned rate");
    const wasHeld = hold.status === "held";
    const { usage, measuredCharge } = yield* this.settlement.recordStorageMeteredAgainstHold(
      id,
      trustedReading,
      now,
      {
        start: period.start,
        end: period.end,
        priceVersion: grant.priceVersion,
        maxQuantity: grant.request.maxQuantity,
      },
    );
    return yield* this.finishReading(
      id,
      grant,
      wasHeld,
      trustedReading,
      usage,
      amount(measuredCharge),
    );
  }

  private *finishReading(
    id: string,
    grant: RuntimeGrant,
    wasHeld: boolean,
    trustedReading: Pick<MeterReading, "periodEnd" | "recordedAt">,
    usage: UsageRecord,
    measured: bigint,
  ): Transaction<RuntimeMeterResult> {
    if (
      usage.meter !== grant.meter ||
      usage.allowanceId !== grant.request.allowanceId ||
      canonical(usage.offering) !== canonical(grant.request.offering)
    )
      throw new Error("Metered attribution invariant");
    const charge = amount(usage.amount);
    const charged = split(charge);
    const reservation = yield* finishMeasurement(
      billingId(id),
      charged.micros,
      trustedReading.recordedAt,
      charged.submicros,
    );
    if (trustedReading.periodEnd < grant.request.periodEnd) {
      const key = rangeKey(grant.request);
      const clipped = { ...grant.request, periodEnd: trustedReading.periodEnd };
      // A replay must observe the committed cutoff. Never rewrite a
      // missing or mismatched range from a previously settled reading.
      const range = yield* get<RuntimeGrantRequest>(RANGE, key);
      if (!range || canonical(range) !== canonical(wasHeld ? grant.request : clipped))
        throw new Error("Inconsistent metered cutoff");
      if (wasHeld) {
        yield* put(RANGE, key, clipped);
        yield* clipRangeHead(grant.request, trustedReading.periodEnd);
      }
    }
    const cap = atoms(grant.reservedMicros, grant.reservedSubmicros);
    if (charge !== (measured < cap ? measured : cap)) throw new Error("Metered charge invariant");
    return { usage, reservation, absorbedAmount: decimal(measured - charge) };
  }
}
