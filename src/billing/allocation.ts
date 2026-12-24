import { requireRuntimeRate } from "./approved-rates.ts";
import type { Principal } from "../core/access.ts";
import { canonical, identifier } from "../core/json.ts";
import type { Resource } from "../core/model.ts";
import type { RecordState } from "../core/records.ts";
import { invalid, invalidSpec, notFound, Problem } from "../core/problem.ts";
import type { MeterReading, Settlement, StoredMeteredHold } from "../settlement/domain.ts";
import {
  MAX_METER_WINDOW_MS,
  type MeterWindowMs,
  validMeterWindowMs,
} from "../settlement/interval.ts";
import { amount, ceilCharge, decimal } from "../settlement/money.ts";
import type { OfferingRef, UsageRecord } from "../settlement/model.ts";
import { get, put, scan, type Store, type Transaction } from "../storage/transaction.ts";
import {
  type BillingLedger,
  finishMeasurement,
  releaseReservation,
  type Period,
  type Reservation,
} from "./ledger.ts";
import { ATTRIBUTION, type Attribution } from "./attribution.ts";
import { atoms, split } from "./fraction.ts";

const ALLOCATION = "billing-meter-allocation";
const RANGE = "billing-meter-range";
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
};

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
function* replayAllocation(grant: RuntimeGrant, windowMs: MeterWindowMs): Transaction<Reservation> {
  const { request, appId, reservedMicros, reservedSubmicros, priceVersion } = grant;
  const id = billingId(request.id);
  const hold = yield* get<StoredMeteredHold>("settlement_meter_hold", request.id);
  const reservation = yield* get<Reservation>("billing-reservation", id);
  const attribution = yield* get<Attribution>(ATTRIBUTION, id);
  if (hold?.status === "released" || reservation?.status === "released")
    throw new Problem(409, "idempotency-conflict");
  if (hold && (hold.windowMs ?? 60_000) !== windowMs)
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
  return reservation;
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
      return yield* replayAllocation(previous, windowMs);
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
    const prefix = rangeHourPrefix(request);
    let after: string | null = null;
    while (true) {
      const rows: { key: string; value: RuntimeGrantRequest }[] = yield* scan(
        RANGE,
        prefix,
        after,
        256,
      );
      if (
        rows.some(
          (row) =>
            row.value.id !== request.id &&
            row.value.allowanceId === request.allowanceId &&
            canonical(row.value.offering) === canonical(request.offering) &&
            row.value.periodStart < request.periodEnd &&
            row.value.periodEnd > request.periodStart,
        )
      )
        throw new Problem(409, "idempotency-conflict");
      if (rows.length < 256) break;
      after = rows.at(-1)?.key ?? null;
    }
    const attribution = {
      allowanceId: request.allowanceId,
      uid: request.resourceUid,
    } satisfies Attribution;
    yield* put(ATTRIBUTION, reservationId, attribution);
    yield* put(ALLOCATION, request.id, grant);
    yield* put(RANGE, rangeKey(request), request);
    return reservation;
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
    const wasHeld = yield* ensureHeldRate(id, grant);
    const usage = yield* this.settlement.recordMeteredAgainstHold(id, trustedReading, now);
    if (
      !usage ||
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
      if (wasHeld) yield* put(RANGE, key, clipped);
    }
    const measured = ceilCharge(
      trustedReading.quantity,
      grant.unitPrice,
      grant.unitQuantity,
      grant.precision,
    );
    const cap = atoms(grant.reservedMicros, grant.reservedSubmicros);
    if (charge !== (measured < cap ? measured : cap)) throw new Error("Metered charge invariant");
    return { usage, reservation, absorbedAmount: decimal(measured - charge) };
  }
}
