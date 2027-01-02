import { canonical, identifier } from "../core/json.ts";
import type { Operation } from "../core/model.ts";
import { invalid, invalidSpec, notFound, Problem } from "../core/problem.ts";
import type { RecordState } from "../core/records.ts";
import { parseTimestamp } from "../core/time.ts";
import { STORAGE_BYTE_SECONDS_METER } from "../edge-v2/meters.ts";
import { validAssetCode } from "../http/urls.ts";
import { get, put, remove, scan, type Transaction } from "../storage/transaction.ts";
import { type Binding, type MeterWindowMs, meterInterval, validMeterWindowMs } from "./interval.ts";
import type {
  Allowance,
  Offering,
  OfferingRef,
  OperationSettlement,
  PaymentMethod,
  ReceiptSummary,
  ResourceSettlement,
  SettlementConfig,
  UsageRecord,
} from "./model.ts";
import { amount, ceilCharge, cumulativeCharge, decimal, MAX_CAP } from "./money.ts";

const EXPIRY_INDEX = "settlement_expiry";
/** Allowances that ended but have no final settlement yet, and why they ended. */
const CLOSE = "settlement_close";
function expiryIndexKey(windowExpiresAt: string, id: string): string {
  return `${windowExpiresAt}:${id}`;
}
/** Maintain the O(1)/O(limit) expiry index for active/exhausted finite Allowances. */
export function* syncAllowanceExpiry(
  id: string,
  previousExpiresAt: string | null,
  next: Pick<Allowance, "status" | "windowExpiresAt">,
): Transaction<void> {
  const nextExpiresAt =
    (next.status === "active" || next.status === "exhausted") && next.windowExpiresAt !== null
      ? next.windowExpiresAt
      : null;
  if (previousExpiresAt !== null && previousExpiresAt !== nextExpiresAt) {
    yield* remove(EXPIRY_INDEX, expiryIndexKey(previousExpiresAt, id));
  }
  if (nextExpiresAt !== null && nextExpiresAt !== previousExpiresAt) {
    yield* put(EXPIRY_INDEX, expiryIndexKey(nextExpiresAt, id), id);
  }
}

type Replay = {
  digest: string;
  profile: "settlement";
  kind: "open" | "fund" | "close" | "switch";
  id: string;
};
type Open = {
  method: string;
  asset: string;
  maxAmount: string;
  windowSeconds?: number | null;
  clientReference?: string;
  extensions?: Record<string, unknown>;
};
type Fund = { addAmount?: string; extendSeconds?: number; extensions?: Record<string, unknown> };
export type MeterReading = {
  measurementId: string;
  resourceUid: string;
  componentId: string;
  quantity: string;
  periodStart: string;
  periodEnd: string;
  recordedAt: string;
};
/** Raw byte × millisecond evidence from an authenticated runtime meter. */
export type StorageMeterReading = Omit<MeterReading, "quantity"> & {
  byteMilliseconds: string;
};
type StorageScope = {
  resourceUid: string;
  componentId: string;
  meter: string;
  offering: OfferingRef;
  priceVersion: string;
  unitPrice: string;
  unitQuantity: string;
  billingPrecision: number;
  billingPeriodStart: string;
  billingPeriodEnd: string;
};
type StorageCursor = {
  scope: StorageScope;
  lastEnd: string;
  byteMilliseconds: string;
  quantity: string;
  charge: string;
};
type StorageProof = {
  scopeKey: string;
  evidence: StorageMeterReading;
  previousByteMilliseconds: string;
  quantity: string;
  measuredCharge: string;
};
const STORAGE_CURSOR = "settlement_storage_cursor";
const STORAGE_PROOF = "settlement_storage_proof";
const STORAGE_ANCHOR = "settlement_storage_anchor";
export function storageIntegral(value: string): bigint {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,28})$/.test(value)) invalid();
  return BigInt(value);
}
function storageTotals(scope: StorageScope, integral: bigint) {
  const quantity = (integral + 999n) / 1000n;
  const charge = cumulativeCharge(
    quantity,
    scope.unitPrice,
    scope.unitQuantity,
    scope.billingPrecision,
  );
  if (charge > MAX_CAP) invalidSpec();
  return { quantity, charge };
}
export type MeterPart = {
  periodStart: string;
  periodEnd: string;
  quantity: string;
  componentId?: string;
};
export type MeteredHold = {
  id: string;
  allowanceId: string;
  amount: string;
  resourceUid: string;
  componentId: string;
  offering: OfferingRef;
  periodStart: string;
  periodEnd: string;
  reservedAt: string;
  windowMs?: MeterWindowMs;
  status: "held" | "settled" | "released";
  releasedAt?: string;
  reading: MeterReading | null;
  record: UsageRecord | null;
};
type HeldMeterRate = {
  componentId: string;
  meter: string;
  unitPrice: string;
  unitQuantity: string;
  billingPrecision: number;
};
export type StoredMeteredHold = MeteredHold & {
  heldRate?: HeldMeterRate;
  rejectionEvidenceId?: string;
  waiverEvidenceId?: string;
};
type StoredActionHold = OperationSettlement & {
  uid: string;
  offering: OfferingRef;
  action: "create" | "update";
  expiresAt: string;
  at: string;
  heldComponentId?: string;
};
function publicMeteredHold(hold: StoredMeteredHold): MeteredHold {
  const {
    heldRate: _heldRate,
    rejectionEvidenceId: _rejectionEvidenceId,
    waiverEvidenceId: _waiverEvidenceId,
    ...publicHold
  } = hold;
  return publicHold;
}

function problem(status: number, code: string): never {
  throw new Problem(status, code);
}
function timestamp(value: string): number {
  const parsed = parseTimestamp(value);
  if (!parsed) invalid();
  return parsed.ms;
}
function normalizeTimestamp(value: string): string {
  const parsed = parseTimestamp(value);
  if (!parsed) invalid();
  return parsed.canonical;
}
function addSeconds(value: string, seconds: number): string {
  const time = timestamp(value) + seconds * 1000;
  if (!Number.isSafeInteger(time) || time > Date.parse("9999-12-31T23:59:59.999Z")) invalidSpec();
  return new Date(time).toISOString();
}
function refKey(ref: OfferingRef) {
  return `${ref.id}/${ref.revision}`;
}
function validKey(key: string) {
  if (!/^[A-Za-z0-9._:-]{16,128}$/.test(key)) invalid();
}
function validRef(ref: OfferingRef) {
  if (!identifier(ref.id) || !identifier(ref.revision)) invalid();
}
function validAmount(value: string) {
  const n = amount(value);
  if (n > MAX_CAP) invalidSpec();
  return n;
}
function updateBalance(a: Allowance) {
  const left = amount(a.maxAmount) - amount(a.chargedAmount) - amount(a.heldAmount);
  if (left < 0n || amount(a.billedAmount) > amount(a.chargedAmount))
    throw new Error("Allowance accounting invariant");
  a.availableAmount = decimal(left);
}
function ensureBilling(billing: boolean) {
  if (!billing) problem(403, "forbidden");
}
function readable(a: Allowance, billing: boolean): Allowance {
  if (!billing) problem(403, "forbidden");
  return structuredClone(a);
}
function fromRow(a: Allowance | null): Allowance {
  return a ?? notFound();
}
function period(now: string) {
  const d = new Date(timestamp(now));
  const first = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
  const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString();
  return { first, end };
}

/** The configuration is a published, immutable catalogue. Revisions cannot be mutated in place. */
export class Settlement {
  readonly offerings: readonly Offering[];
  readonly methods: readonly PaymentMethod[];
  private readonly revisions = new Map<string, Offering>();
  private readonly active = new Map<string, Offering>();
  constructor(readonly config: SettlementConfig) {
    const currency = config.currency ?? "USD";
    if (currency !== "USD" && currency !== "JPY") throw new Error("Invalid settlement currency");
    if (
      config.collectionMode !== undefined &&
      (currency !== "USD" || config.collectionMode !== "threshold-v1")
    )
      throw new Error("Invalid settlement collection mode");
    if (
      !Number.isInteger(config.reconcileLimitSeconds) ||
      config.reconcileLimitSeconds < 1 ||
      !Number.isInteger(config.usageDelayLimitSeconds) ||
      config.usageDelayLimitSeconds < 1
    )
      throw new Error("Invalid settlement timing");
    this.offerings = structuredClone(config.offerings);
    this.methods = structuredClone(config.methods);
    const methods = new Set<string>();
    for (const m of this.methods) {
      if (
        m.billingModel !== "postpaid" ||
        m.asset !== currency ||
        methods.has(`${m.method}/${m.asset}`) ||
        validAmount(m.minAmount) > validAmount(m.maxAmount) ||
        (currency === "JPY" &&
          (amount(m.minAmount) % 100n !== 0n || amount(m.maxAmount) % 100n !== 0n))
      )
        throw new Error("Invalid payment method");
      methods.add(`${m.method}/${m.asset}`);
    }
    for (const o of this.offerings) {
      const key = refKey(o);
      if (
        this.revisions.has(key) ||
        o.taxMode !== config.taxMode ||
        o.asset !== currency ||
        !Number.isInteger(o.billingPrecision) ||
        (o.billingPrecision !== 6 &&
          !(
            currency === "USD" &&
            config.collectionMode === "threshold-v1" &&
            o.billingPrecision === 8
          )) ||
        !Number.isSafeInteger(o.exitGraceSeconds) ||
        o.exitGraceSeconds < 1
      )
        throw new Error("Invalid Offering");
      const ids = new Set<string>(),
        actions = new Set<string>(),
        meters = new Set<string>();
      for (const c of o.components) {
        if (ids.has(c.id)) throw new Error("Duplicate component");
        ids.add(c.id);
        if (c.kind === "action") {
          if (actions.has(c.action)) throw new Error("Duplicate action");
          actions.add(c.action);
          amount(c.price);
          if (currency === "JPY" && amount(c.price) % 100n !== 0n)
            throw new Error("Invalid JPY action precision");
          if (o.pricing !== "metered" && amount(c.price) !== 0n)
            throw new Error("Priced free or included Offering");
        } else {
          if (meters.has(c.meter) || !/^[1-9][0-9]{0,17}$/.test(c.unitQuantity))
            throw new Error("Invalid meter");
          meters.add(c.meter);
          amount(c.unitPrice);
          if (o.pricing !== "metered" && amount(c.unitPrice) !== 0n)
            throw new Error("Priced free or included Offering");
        }
      }
      if (
        new Set(o.acceptedMethods).size !== o.acceptedMethods.length ||
        (o.pricing !== "free" && o.acceptedMethods.length === 0)
      )
        throw new Error("Invalid accepted methods");
      this.revisions.set(key, o);
    }
    for (const ref of config.active) {
      const o = this.revisions.get(refKey(ref));
      if (
        !o ||
        this.active.has(o.id) ||
        o.acceptedMethods.some((m) => !methods.has(`${m}/${o.asset}`))
      )
        throw new Error("Invalid active Offering");
      this.active.set(o.id, o);
    }
  }
  listing(
    filters: { form?: string; interface?: string; asset?: string; pricing?: string } = {},
  ): Offering[] {
    if (
      (filters.asset && !validAssetCode(filters.asset)) ||
      (filters.pricing && !(["metered", "free", "included"] as string[]).includes(filters.pricing))
    )
      invalid();
    return [...this.active.values()]
      .filter(
        (o) =>
          (!filters.form || o.form === filters.form) &&
          (!filters.asset || o.asset === filters.asset) &&
          (!filters.pricing || o.pricing === filters.pricing),
      )
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((o) => structuredClone(o));
  }
  offering(ref: OfferingRef): Offering {
    return structuredClone(this.revisions.get(refKey(ref)) ?? notFound());
  }
  private candidate(form: string, ref: OfferingRef, newBinding: boolean): Offering {
    validRef(ref);
    const published = this.revisions.get(refKey(ref));
    if (!published) {
      if (this.active.has(ref.id)) problem(409, "offering-changed");
      problem(422, "reference-not-found");
    }
    if (newBinding && this.active.get(ref.id)?.revision !== ref.revision)
      problem(409, "offering-changed");
    if (published.form !== form) invalidSpec();
    return published;
  }
  /** Call after Core replay/no-op checks and before creating the Operation. */
  *preflight(
    organization: string,
    form: string,
    binding: { offering: OfferingRef; allowanceId?: string | null },
    current: ResourceSettlement | null,
    action: "create" | "update" | "switch",
    confirmed: boolean,
    now: string,
  ): Transaction<{ settlement: ResourceSettlement; holdAmount: string }> {
    now = normalizeTimestamp(now);
    const fresh = !current || refKey(current.offering) !== refKey(binding.offering);
    const o = this.candidate(form, binding.offering, fresh);
    const allowanceId = binding.allowanceId ?? null;
    if (o.pricing !== "free" && allowanceId === null) invalidSpec();
    if (allowanceId !== null) {
      if (!identifier(allowanceId)) invalid();
      const a = yield* get<Allowance>("allowance", allowanceId);
      if (!a) problem(422, "reference-not-found");
      if (a.status !== "active" || (a.windowExpiresAt && a.windowExpiresAt <= now))
        problem(409, "allowance-state-conflict");
      if (a.asset !== o.asset || !o.acceptedMethods.includes(a.method)) invalidSpec();
      if (
        o.pricing === "included" &&
        !this.config.includedEligible?.(organization, binding.offering)
      )
        problem(403, "forbidden");
      const priced =
        action === "switch"
          ? null
          : o.components.find(
              (c) =>
                c.kind === "action" &&
                c.action === (action === "create" || !confirmed ? "create" : "update"),
            );
      const cost = priced?.kind === "action" ? amount(priced.price) : 0n;
      const available = amount(a.availableAmount);
      if (
        available < cost ||
        (o.components.some((c) => c.kind === "metered" && amount(c.unitPrice) > 0n) &&
          available <= cost)
      )
        problem(409, "allowance-exhausted");
      return {
        settlement: {
          allowanceId,
          offering: binding.offering,
          exitGraceSeconds: o.exitGraceSeconds,
          exitDeadline: null,
          paused: false,
        },
        holdAmount: decimal(cost),
      };
    }
    return {
      settlement: {
        allowanceId: null,
        offering: binding.offering,
        exitGraceSeconds: o.exitGraceSeconds,
        exitDeadline: null,
        paused: false,
      },
      holdAmount: "0",
    };
  }
  *reserve(allowanceId: string | null, holdAmount: string): Transaction<void> {
    if (!allowanceId || amount(holdAmount) === 0n) return;
    const a = fromRow(yield* get<Allowance>("allowance", allowanceId));
    if (a.status !== "active") problem(409, "allowance-state-conflict");
    a.heldAmount = decimal(amount(a.heldAmount) + amount(holdAmount));
    updateBalance(a);
    yield* put("allowance", a.id, a);
  }
  /** A bounded metering grant. The caller composes this with its monthly reservation. */
  *reserveMeteredHold(
    id: string,
    allowanceId: string,
    holdAmount: string,
    resourceUid: string,
    componentId: string,
    offering: OfferingRef,
    periodStart: string,
    periodEnd: string,
    now: string,
    windowMs: MeterWindowMs = 60_000,
  ): Transaction<MeteredHold> {
    if (
      !identifier(id) ||
      !identifier(allowanceId) ||
      !identifier(resourceUid) ||
      !identifier(componentId)
    )
      invalid();
    validRef(offering);
    if (!validMeterWindowMs(windowMs)) invalidSpec();
    const start = timestamp(periodStart),
      end = timestamp(periodEnd),
      at = timestamp(now);
    periodStart = normalizeTimestamp(periodStart);
    periodEnd = normalizeTimestamp(periodEnd);
    now = normalizeTimestamp(now);
    if (
      at > start ||
      end <= start ||
      end - start > windowMs ||
      Math.floor(start / windowMs) !== Math.floor((end - 1) / windowMs)
    )
      invalidSpec();
    const requested = {
      id,
      allowanceId,
      amount: holdAmount,
      resourceUid,
      componentId,
      offering,
      periodStart,
      periodEnd,
      reservedAt: now,
      ...(windowMs !== 60_000 ? { windowMs } : {}),
    };
    const prior = yield* get<StoredMeteredHold>("settlement_meter_hold", id);
    if (prior) {
      if (prior.status === "released") problem(409, "idempotency-conflict");
      const {
        status: _status,
        reading: _reading,
        record: _record,
        heldRate: _heldRate,
        rejectionEvidenceId: _rejectionEvidenceId,
        waiverEvidenceId: _waiverEvidenceId,
        ...original
      } = prior;
      if (canonical(original) !== canonical(requested)) problem(409, "idempotency-conflict");
      return publicMeteredHold(prior);
    }
    const cost = validAmount(holdAmount);
    if (cost <= 0n) invalidSpec();
    const resource = yield* get<RecordState>("resource", resourceUid);
    const binding = yield* get<Binding>("settlement_binding", resourceUid);
    if (
      !resource?.resource.confirmed ||
      !resource.resource.createdAt ||
      periodStart < resource.resource.createdAt ||
      !binding
    )
      invalidSpec();
    const segment = binding.segments.find(
      (s) => s.at <= periodStart && (!s.end || periodEnd <= s.end),
    );
    if (
      !segment ||
      segment.allowanceId !== allowanceId ||
      canonical(segment.offering) !== canonical(offering)
    )
      invalidSpec();
    if (
      (binding.deleteIntervals ?? []).some(
        (i) => periodStart < (i.end ?? "9999-12-31T23:59:59.999Z") && periodEnd > i.start,
      )
    )
      invalidSpec();
    const published = this.offering(offering);
    const component = published.components.find(
      (c) => c.kind === "metered" && c.id === componentId,
    );
    if (
      published.pricing !== "metered" ||
      component?.kind !== "metered" ||
      amount(component.unitPrice) <= 0n ||
      cost % 10n ** BigInt(8 - published.billingPrecision) !== 0n
    )
      invalidSpec();
    const heldRate: HeldMeterRate = {
      componentId: component.id,
      meter: component.meter,
      unitPrice: component.unitPrice,
      unitQuantity: component.unitQuantity,
      billingPrecision: published.billingPrecision,
    };
    const a = fromRow(yield* get<Allowance>("allowance", allowanceId));
    if (
      a.status !== "active" ||
      (a.windowExpiresAt && periodEnd > a.windowExpiresAt) ||
      (a.stoppedAt && periodEnd > a.stoppedAt) ||
      cost > amount(a.availableAmount)
    )
      problem(409, "allowance-exhausted");
    // A stop interval cannot be funded by another grant, even after a later top-up.
    let after: string | null = null;
    while (true) {
      const rows: { key: string; value: { start: string; end: string | null } }[] = yield* scan(
        "settlement_stop",
        `${allowanceId}:`,
        after,
        256,
      );
      if (
        rows.some(
          (row) =>
            periodStart < (row.value.end ?? "9999-12-31T23:59:59.999Z") &&
            periodEnd > row.value.start,
        )
      )
        invalidSpec();
      if (rows.length < 256) break;
      after = rows.at(-1)?.key ?? null;
    }
    a.heldAmount = decimal(amount(a.heldAmount) + cost);
    updateBalance(a);
    const hold: StoredMeteredHold = {
      ...requested,
      status: "held",
      reading: null,
      record: null,
      heldRate,
    };
    yield* put("allowance", a.id, a);
    yield* put("settlement_meter_hold", id, hold);
    return publicMeteredHold(hold);
  }
  /** Private executor proof only. A grant stopped before its first instant
   * cannot emit even a zero reading inside the stopped period. Keep its ID
   * terminal and return only the unspent capacity, without creating usage. */
  *releaseUnstartedMeteredHold(id: string, stoppedAt: string): Transaction<void> {
    if (!identifier(id)) invalid();
    stoppedAt = normalizeTimestamp(stoppedAt);
    const hold = yield* get<StoredMeteredHold>("settlement_meter_hold", id);
    if (!hold) notFound();
    if (hold.status === "released") {
      if (hold.releasedAt !== stoppedAt || hold.rejectionEvidenceId || hold.waiverEvidenceId)
        problem(409, "idempotency-conflict");
      return;
    }
    const a = fromRow(yield* get<Allowance>("allowance", hold.allowanceId));
    if (
      hold.status !== "held" ||
      hold.reading !== null ||
      hold.record !== null ||
      stoppedAt > hold.periodStart ||
      (yield* meterInterval(hold, hold.windowMs ?? 60_000)).end !== stoppedAt
    )
      problem(409, "allowance-state-conflict");
    if (amount(a.heldAmount) < amount(hold.amount)) throw new Error("Metered hold invariant");
    a.heldAmount = decimal(amount(a.heldAmount) - amount(hold.amount));
    updateBalance(a);
    yield* put("allowance", a.id, a);
    yield* put("settlement_meter_hold", id, {
      ...hold,
      status: "released",
      releasedAt: stoppedAt,
    } satisfies StoredMeteredHold);
  }

  /** @internal Give up a measurement that never arrived. The caller decides how
   * long it waits after the window. This does not assert that nothing was used. */
  *waiveMeteredHold(id: string, evidenceId: string, recordedAt: string): Transaction<void> {
    if (!identifier(id) || !identifier(evidenceId)) invalid();
    recordedAt = normalizeTimestamp(recordedAt);
    const hold = yield* get<StoredMeteredHold>("settlement_meter_hold", id);
    if (!hold) notFound();
    if (
      hold.status !== "held" ||
      hold.reading !== null ||
      hold.record !== null ||
      recordedAt < hold.periodEnd
    )
      problem(409, "allowance-state-conflict");
    const a = fromRow(yield* get<Allowance>("allowance", hold.allowanceId));
    if (amount(a.heldAmount) < amount(hold.amount)) throw new Error("Metered hold invariant");
    a.heldAmount = decimal(amount(a.heldAmount) - amount(hold.amount));
    updateBalance(a);
    yield* put("allowance", a.id, a);
    yield* put("settlement_meter_hold", id, {
      ...hold,
      status: "released",
      releasedAt: recordedAt,
      waiverEvidenceId: evidenceId,
    } satisfies StoredMeteredHold);
  }

  /** Trusted executor proved the native batch was rejected atomically. This
   * releases money without emitting a fabricated zero-unit measurement. */
  *releaseRejectedPairedMeteredHolds(
    firstId: string,
    secondId: string,
    evidenceId: string,
    recordedAt: string,
  ): Transaction<void> {
    yield* this.releasePairedMeteredHolds(firstId, secondId, evidenceId, recordedAt, "rejection");
  }

  /** @internal Only after a durable physical database disposition, circuit
   * fence, and operator acceptance. This does not assert zero native usage. */
  *waiveDispatchedPairedMeteredHolds(
    firstId: string,
    secondId: string,
    evidenceId: string,
    recordedAt: string,
  ): Transaction<void> {
    yield* this.releasePairedMeteredHolds(firstId, secondId, evidenceId, recordedAt, "waiver");
  }

  private *releasePairedMeteredHolds(
    firstId: string,
    secondId: string,
    evidenceId: string,
    recordedAt: string,
    disposition: "rejection" | "waiver",
  ): Transaction<void> {
    if (
      !identifier(firstId) ||
      !identifier(secondId) ||
      firstId === secondId ||
      !identifier(evidenceId)
    )
      invalid();
    recordedAt = normalizeTimestamp(recordedAt);
    const first = yield* get<StoredMeteredHold>("settlement_meter_hold", firstId);
    const second = yield* get<StoredMeteredHold>("settlement_meter_hold", secondId);
    if (!first || !second) notFound();
    if (
      first.status !== "held" ||
      second.status !== "held" ||
      first.rejectionEvidenceId !== undefined ||
      second.rejectionEvidenceId !== undefined ||
      first.waiverEvidenceId !== undefined ||
      second.waiverEvidenceId !== undefined ||
      first.releasedAt !== undefined ||
      second.releasedAt !== undefined ||
      first.reading !== null ||
      second.reading !== null ||
      first.record !== null ||
      second.record !== null ||
      !first.heldRate ||
      !second.heldRate ||
      first.allowanceId !== second.allowanceId ||
      first.resourceUid !== second.resourceUid ||
      canonical(first.offering) !== canonical(second.offering) ||
      first.periodStart !== second.periodStart ||
      first.periodEnd !== second.periodEnd ||
      first.reservedAt !== second.reservedAt ||
      first.componentId === second.componentId ||
      recordedAt < (disposition === "waiver" ? first.periodEnd : first.periodStart)
    )
      problem(409, "allowance-state-conflict");
    const allowance = fromRow(yield* get<Allowance>("allowance", first.allowanceId));
    const released = amount(first.amount) + amount(second.amount);
    if (amount(allowance.heldAmount) < released)
      throw new Error(
        disposition === "waiver"
          ? "Paired waiver hold invariant"
          : "Paired rejected hold invariant",
      );
    allowance.heldAmount = decimal(amount(allowance.heldAmount) - released);
    updateBalance(allowance);
    yield* put("allowance", allowance.id, allowance);
    for (const hold of [first, second])
      yield* put("settlement_meter_hold", hold.id, {
        ...hold,
        status: "released",
        releasedAt: recordedAt,
        ...(disposition === "waiver"
          ? { waiverEvidenceId: evidenceId }
          : { rejectionEvidenceId: evidenceId }),
      } satisfies StoredMeteredHold);
  }

  /** A trusted final reading consumes the grant once. Unknown execution leaves it held. */
  *recordMeteredAgainstHold(
    id: string,
    reading: MeterReading,
    now: string,
  ): Transaction<UsageRecord | null> {
    return yield* this.recordMeteredAgainstHoldInternal(id, reading, now);
  }
  private *recordMeteredAgainstHoldInternal(
    id: string,
    reading: MeterReading,
    now: string,
    storageCharge?: bigint,
  ): Transaction<UsageRecord | null> {
    if (!identifier(id)) invalid();
    now = normalizeTimestamp(now);
    const normalizedReading: MeterReading = {
      ...reading,
      periodStart: normalizeTimestamp(reading.periodStart),
      periodEnd: normalizeTimestamp(reading.periodEnd),
      recordedAt: normalizeTimestamp(reading.recordedAt),
    };
    const hold = yield* get<StoredMeteredHold>("settlement_meter_hold", id);
    if (!hold) notFound();
    if (hold.status === "released") problem(409, "idempotency-conflict");
    if (hold.status === "settled") {
      if (canonical(hold.reading) !== canonical(normalizedReading))
        problem(409, "idempotency-conflict");
      return hold.record;
    }
    if (
      normalizedReading.resourceUid !== hold.resourceUid ||
      normalizedReading.componentId !== hold.componentId ||
      normalizedReading.periodStart !== hold.periodStart ||
      normalizedReading.periodEnd > hold.periodEnd ||
      normalizedReading.recordedAt < normalizedReading.periodEnd
    )
      invalidSpec();
    if (!hold.heldRate) throw new Error("Legacy metered hold lacks pinned rate");
    if (yield* get("settlement_measurement", normalizedReading.measurementId))
      problem(409, "idempotency-conflict");
    const a = fromRow(yield* get<Allowance>("allowance", hold.allowanceId));
    if (amount(a.heldAmount) < amount(hold.amount)) throw new Error("Metered hold invariant");
    a.heldAmount = decimal(amount(a.heldAmount) - amount(hold.amount));
    updateBalance(a);
    yield* put("allowance", a.id, a);
    const record = yield* this.recordMeteredInternal(
      normalizedReading,
      now,
      hold,
      undefined,
      storageCharge,
    );
    if (
      !record ||
      record.allowanceId !== hold.allowanceId ||
      canonical(record.offering) !== canonical(hold.offering)
    )
      throw new Error("Metered attribution invariant");
    hold.status = "settled";
    hold.reading = normalizedReading;
    hold.record = record;
    yield* put("settlement_meter_hold", id, hold);
    return record;
  }

  /** @internal Authenticate the source of this evidence before calling. The
   * held rate, period and prior integral determine the charge; no amount is
   * accepted from the caller. A proof row fences old single-meter records. */
  *recordStorageMeteredAgainstHold(
    id: string,
    evidence: StorageMeterReading,
    now: string,
    period: { start: string; end: string; priceVersion: string; maxQuantity: string },
  ): Transaction<{ usage: UsageRecord; measuredCharge: string }> {
    if (!identifier(id)) invalid();
    const normalized: StorageMeterReading = {
      ...evidence,
      periodStart: normalizeTimestamp(evidence.periodStart),
      periodEnd: normalizeTimestamp(evidence.periodEnd),
      recordedAt: normalizeTimestamp(evidence.recordedAt),
    };
    const raw = storageIntegral(normalized.byteMilliseconds);
    const hold = yield* get<StoredMeteredHold>("settlement_meter_hold", id);
    if (!hold) notFound();
    if (hold.status === "released") problem(409, "idempotency-conflict");
    if (
      !hold.heldRate ||
      hold.heldRate.meter !== STORAGE_BYTE_SECONDS_METER ||
      !identifier(period.priceVersion) ||
      !/^[1-9][0-9]{0,17}$/.test(period.maxQuantity) ||
      hold.periodStart < period.start ||
      hold.periodEnd > period.end ||
      (normalized.periodStart === normalized.periodEnd && raw !== 0n) ||
      normalized.resourceUid !== hold.resourceUid ||
      normalized.componentId !== hold.componentId ||
      normalized.periodStart !== hold.periodStart ||
      normalized.periodEnd > hold.periodEnd ||
      normalized.periodEnd < normalized.periodStart ||
      normalized.recordedAt < normalized.periodEnd
    )
      invalidSpec();
    const scope: StorageScope = {
      resourceUid: hold.resourceUid,
      componentId: hold.componentId,
      meter: hold.heldRate.meter,
      offering: hold.offering,
      priceVersion: period.priceVersion,
      unitPrice: hold.heldRate.unitPrice,
      unitQuantity: hold.heldRate.unitQuantity,
      billingPrecision: hold.heldRate.billingPrecision,
      billingPeriodStart: period.start,
      billingPeriodEnd: period.end,
    };
    const scopeKey = canonical(scope);
    const cursor = yield* get<StorageCursor>(STORAGE_CURSOR, scopeKey);
    const anchor = yield* get<StorageScope>(STORAGE_ANCHOR, scopeKey);
    const proof = yield* get<StorageProof>(STORAGE_PROOF, id);
    const maxQuantity = BigInt(period.maxQuantity);
    if (hold.status === "settled") {
      if (
        !proof ||
        !cursor ||
        !anchor ||
        proof.scopeKey !== scopeKey ||
        canonical(proof.evidence) !== canonical(normalized) ||
        canonical(cursor.scope) !== scopeKey
      )
        problem(409, "idempotency-conflict");
      const before = storageIntegral(proof.previousByteMilliseconds);
      const after = before + raw;
      const { quantity: beforeQuantity, charge: chargeBefore } = storageTotals(scope, before);
      const { quantity: afterQuantity, charge: chargeAfter } = storageTotals(scope, after);
      if (
        raw > maxQuantity * 1000n ||
        canonical(anchor) !== scopeKey ||
        afterQuantity - beforeQuantity > maxQuantity ||
        proof.quantity !== (afterQuantity - beforeQuantity).toString() ||
        proof.measuredCharge !== decimal(chargeAfter - chargeBefore) ||
        storageIntegral(cursor.byteMilliseconds) < after ||
        cursor.lastEnd < normalized.periodEnd
      )
        throw new Error("Storage replay proof mismatch");
      const usage = yield* this.recordMeteredAgainstHoldInternal(
        id,
        { ...normalized, quantity: proof.quantity },
        now,
      );
      if (!usage) throw new Error("Storage replay lost usage");
      return { usage, measuredCharge: proof.measuredCharge };
    }
    if (proof) throw new Error("Incomplete storage settlement");
    if (raw > maxQuantity * 1000n) invalidSpec();
    if ((cursor === null) !== (anchor === null))
      throw new Error("Incomplete storage cumulative history");
    if (anchor && canonical(anchor) !== scopeKey)
      throw new Error("Storage cumulative anchor mismatch");
    if (cursor && canonical(cursor.scope) !== scopeKey)
      throw new Error("Storage cumulative scope mismatch");
    if (cursor && normalized.periodStart < cursor.lastEnd) invalidSpec();
    const priorRaw = cursor ? storageIntegral(cursor.byteMilliseconds) : 0n;
    const { quantity: priorQuantity, charge: priorCharge } = storageTotals(scope, priorRaw);
    if (
      cursor &&
      (cursor.quantity !== priorQuantity.toString() || cursor.charge !== decimal(priorCharge))
    )
      throw new Error("Storage cumulative money mismatch");
    const cumulative = priorRaw + raw;
    const { quantity, charge: totalCharge } = storageTotals(scope, cumulative);
    const deltaQuantity = quantity - priorQuantity;
    if (deltaQuantity > maxQuantity) invalidSpec();
    const measuredCharge = totalCharge - priorCharge;
    if (measuredCharge < 0n || measuredCharge > amount(hold.amount)) invalidSpec();
    const usage = yield* this.recordMeteredAgainstHoldInternal(
      id,
      { ...normalized, quantity: deltaQuantity.toString() },
      now,
      measuredCharge,
    );
    if (!usage) throw new Error("Storage settlement lost usage");
    if (!anchor) yield* put(STORAGE_ANCHOR, scopeKey, scope);
    yield* put(STORAGE_CURSOR, scopeKey, {
      scope,
      lastEnd: normalized.periodEnd,
      byteMilliseconds: cumulative.toString(),
      quantity: quantity.toString(),
      charge: decimal(totalCharge),
    } satisfies StorageCursor);
    yield* put(STORAGE_PROOF, id, {
      scopeKey,
      evidence: normalized,
      previousByteMilliseconds: priorRaw.toString(),
      quantity: deltaQuantity.toString(),
      measuredCharge: decimal(measuredCharge),
    } satisfies StorageProof);
    return { usage, measuredCharge: decimal(measuredCharge) };
  }
  /** One immutable pair of component rates shares its already held exposure.
   * Only the trusted paired allocator may call this, in the same transaction
   * as the single BillingLedger reservation settlement. */
  *recordPairedMeteredAgainstHolds(
    first: { id: string; reading: MeterReading },
    second: { id: string; reading: MeterReading },
    now: string,
  ): Transaction<{ first: UsageRecord; second: UsageRecord; absorbedAmount: string }> {
    if (!identifier(first.id) || !identifier(second.id) || first.id === second.id) invalid();
    now = normalizeTimestamp(now);
    const normalize = (reading: MeterReading): MeterReading => ({
      ...reading,
      periodStart: normalizeTimestamp(reading.periodStart),
      periodEnd: normalizeTimestamp(reading.periodEnd),
      recordedAt: normalizeTimestamp(reading.recordedAt),
    });
    const aReading = normalize(first.reading),
      bReading = normalize(second.reading);
    const a = yield* get<StoredMeteredHold>("settlement_meter_hold", first.id);
    const b = yield* get<StoredMeteredHold>("settlement_meter_hold", second.id);
    if (!a || !b) notFound();
    if (a.status === "settled" || b.status === "settled") {
      if (
        a.status !== "settled" ||
        b.status !== "settled" ||
        !a.record ||
        !b.record ||
        !a.heldRate ||
        !b.heldRate ||
        canonical(a.reading) !== canonical(aReading) ||
        canonical(b.reading) !== canonical(bReading)
      )
        problem(409, "idempotency-conflict");
      const measured =
        ceilCharge(
          aReading.quantity,
          a.heldRate.unitPrice,
          a.heldRate.unitQuantity,
          a.heldRate.billingPrecision,
        ) +
        ceilCharge(
          bReading.quantity,
          b.heldRate.unitPrice,
          b.heldRate.unitQuantity,
          b.heldRate.billingPrecision,
        );
      return {
        first: a.record,
        second: b.record,
        absorbedAmount: decimal(measured - amount(a.record.amount) - amount(b.record.amount)),
      };
    }
    if (
      a.status !== "held" ||
      b.status !== "held" ||
      !a.heldRate ||
      !b.heldRate ||
      a.reading !== null ||
      b.reading !== null ||
      a.record !== null ||
      b.record !== null ||
      a.allowanceId !== b.allowanceId ||
      a.resourceUid !== b.resourceUid ||
      canonical(a.offering) !== canonical(b.offering) ||
      a.periodStart !== b.periodStart ||
      a.periodEnd !== b.periodEnd ||
      a.reservedAt !== b.reservedAt ||
      a.componentId === b.componentId ||
      aReading.resourceUid !== a.resourceUid ||
      bReading.resourceUid !== b.resourceUid ||
      aReading.componentId !== a.componentId ||
      bReading.componentId !== b.componentId ||
      aReading.periodStart !== a.periodStart ||
      bReading.periodStart !== b.periodStart ||
      aReading.periodEnd > a.periodEnd ||
      bReading.periodEnd > b.periodEnd ||
      aReading.periodEnd !== bReading.periodEnd ||
      aReading.recordedAt !== bReading.recordedAt ||
      aReading.recordedAt < aReading.periodEnd ||
      aReading.recordedAt > now ||
      aReading.measurementId === bReading.measurementId
    )
      invalidSpec();
    const firstActual = ceilCharge(
      aReading.quantity,
      a.heldRate.unitPrice,
      a.heldRate.unitQuantity,
      a.heldRate.billingPrecision,
    );
    const secondActual = ceilCharge(
      bReading.quantity,
      b.heldRate.unitPrice,
      b.heldRate.unitQuantity,
      b.heldRate.billingPrecision,
    );
    const cap = amount(a.amount) + amount(b.amount);
    const charged = firstActual + secondActual < cap ? firstActual + secondActual : cap;
    const firstCharge = firstActual < charged ? firstActual : charged;
    const secondCharge = charged - firstCharge;
    const allowance = fromRow(yield* get<Allowance>("allowance", a.allowanceId));
    if (amount(allowance.heldAmount) < cap) throw new Error("Paired hold invariant");
    allowance.heldAmount = decimal(amount(allowance.heldAmount) - cap);
    updateBalance(allowance);
    yield* put("allowance", allowance.id, allowance);
    const firstRecord = yield* this.recordMeteredInternal(aReading, now, a, firstCharge);
    const secondRecord = yield* this.recordMeteredInternal(bReading, now, b, secondCharge);
    if (
      !firstRecord ||
      !secondRecord ||
      amount(firstRecord.amount) !== firstCharge ||
      amount(secondRecord.amount) !== secondCharge ||
      firstRecord.allowanceId !== a.allowanceId ||
      secondRecord.allowanceId !== b.allowanceId ||
      canonical(firstRecord.offering) !== canonical(a.offering) ||
      canonical(secondRecord.offering) !== canonical(b.offering)
    )
      throw new Error("Paired meter charge invariant");
    yield* put("settlement_meter_hold", first.id, {
      ...a,
      status: "settled",
      reading: aReading,
      record: firstRecord,
    } satisfies StoredMeteredHold);
    yield* put("settlement_meter_hold", second.id, {
      ...b,
      status: "settled",
      reading: bReading,
      record: secondRecord,
    } satisfies StoredMeteredHold);
    return {
      first: firstRecord,
      second: secondRecord,
      absorbedAmount: decimal(firstActual + secondActual - charged),
    };
  }
  /** Persist the binding at the same transaction boundary as Core resource acceptance. */
  *acceptBinding(
    uid: string,
    settlement: ResourceSettlement,
    now: string,
    holdAmount: string,
    operationId: string,
    action: "create" | "update",
  ): Transaction<OperationSettlement | null> {
    now = normalizeTimestamp(now);
    const old = yield* get<Binding>("settlement_binding", uid);
    if (!old) {
      yield* put("settlement_binding", uid, {
        current: settlement,
        segments: [{ at: now, allowanceId: settlement.allowanceId, offering: settlement.offering }],
        deleteAt: null,
        deleteIntervals: [],
        firstConfirmedAt: null,
      } satisfies Binding);
    }
    yield* this.reserve(settlement.allowanceId, holdAmount);
    if (amount(holdAmount) === 0n) return null;
    const hold: OperationSettlement = {
      allowanceId: settlement.allowanceId as string,
      holdAmount,
      status: "held",
    };
    const o = this.offering(settlement.offering);
    const component = o.components.find(
      (c) => c.kind === "action" && c.action === action && amount(c.price) === amount(holdAmount),
    );
    if (component?.kind !== "action") throw new Error("Held action component missing");
    const expiresAt = addSeconds(now, this.config.reconcileLimitSeconds);
    yield* put("settlement_due", expiresAt + ":" + operationId, operationId);
    yield* put("settlement_hold", operationId, {
      expiresAt,
      ...hold,
      uid,
      offering: settlement.offering,
      action,
      at: now,
      heldComponentId: component.id,
    } satisfies StoredActionHold);
    return hold;
  }
  *readBinding(uid: string): Transaction<ResourceSettlement | null> {
    return (yield* get<Binding>("settlement_binding", uid))?.current ?? null;
  }
  *cutoff(uid: string, now: string): Transaction<void> {
    now = normalizeTimestamp(now);
    const b = yield* get<Binding>("settlement_binding", uid);
    if (b && !b.deleteAt) {
      b.deleteAt = now;
      b.deleteIntervals ??= [];
      b.deleteIntervals.push({ start: now, end: null });
      yield* put("settlement_binding", uid, b);
    }
  }
  /** A succeeded recovery PUT closes the stopped interval; a failed PUT must not call this. */
  *clearCutoff(uid: string, now: string): Transaction<void> {
    now = normalizeTimestamp(now);
    const b = yield* get<Binding>("settlement_binding", uid);
    if (!b?.deleteAt) return;
    if (now < b.deleteAt) invalidSpec();
    b.deleteIntervals ??= [];
    const open = b.deleteIntervals.findLast((i) => i.end === null);
    if (open) open.end = now;
    else b.deleteIntervals.push({ start: b.deleteAt, end: now });
    b.deleteAt = null;
    yield* put("settlement_binding", uid, b);
  }
  /** Preserve usable export time across Host-imposed blocking or delivery outage. */
  *extendExit(uid: string, until: string): Transaction<ResourceSettlement | null> {
    until = normalizeTimestamp(until);
    const b = yield* get<Binding>("settlement_binding", uid);
    if (!b) return null;
    const state = yield* get<RecordState>("resource", uid);
    if (!state?.resource.confirmed || !b.current.allowanceId) return b.current;
    const a = yield* get<Allowance>("allowance", b.current.allowanceId);
    if (!a?.stoppedAt) return b.current;
    if (!b.current.exitDeadline || until > b.current.exitDeadline) {
      b.current.exitDeadline = until;
      yield* put("settlement_binding", uid, b);
    }
    return b.current;
  }
  /**
   * Trusted Host-side refresh/export outage hook. The caller first authorizes
   * the attempt and supplies its original Allowance; a delayed result must not
   * extend a different binding or revive an already expired exit window.
   * Repeating the same observation is a no-op after the first durable write.
   */
  *extendHostDelay(
    uid: string,
    allowanceId: string | null,
    generation: number,
    startedAt: string,
    endedAt: string,
  ): Transaction<ResourceSettlement | null> {
    const start = timestamp(startedAt);
    const end = timestamp(endedAt);
    startedAt = normalizeTimestamp(startedAt);
    endedAt = normalizeTimestamp(endedAt);
    if (end < start) invalidSpec();
    const b = yield* get<Binding>("settlement_binding", uid);
    if (!b) return null;
    if (
      !allowanceId ||
      b.current.allowanceId !== allowanceId ||
      !b.current.exitDeadline ||
      startedAt > b.current.exitDeadline
    )
      return b.current;
    const state = yield* get<RecordState>("resource", uid);
    const a = yield* get<Allowance>("allowance", allowanceId);
    if (!state?.resource.confirmed || state.resource.generation !== generation || !a?.stoppedAt)
      return b.current;
    return yield* this.extendExit(uid, addSeconds(endedAt, b.current.exitGraceSeconds));
  }
  /** Call when a pending Operation is finally unblocked; grants a fresh full exit interval. */
  *releaseBlock(uid: string, unblockedAt: string): Transaction<ResourceSettlement | null> {
    const b = yield* get<Binding>("settlement_binding", uid);
    return yield* this.extendExit(
      uid,
      b ? addSeconds(unblockedAt, b.current.exitGraceSeconds) : unblockedAt,
    );
  }
  private pauses(form: string): boolean {
    return this.config.pausedForms?.includes(form) ?? false;
  }
  private *markStopped(a: Allowance, at: string): Transaction<void> {
    let after: string | null = null;
    while (true) {
      const rows: { key: string; value: Binding }[] = yield* scan(
        "settlement_binding",
        "",
        after,
        256,
      );
      for (const row of rows) {
        const b = row.value;
        if (b.current.allowanceId !== a.id) continue;
        const state = yield* get<RecordState>("resource", row.key);
        if (!state?.resource.confirmed) continue;
        const start = b.firstConfirmedAt && b.firstConfirmedAt > at ? b.firstConfirmedAt : at;
        const deadline = addSeconds(start, b.current.exitGraceSeconds);
        const paused = this.pauses(state.resource.form);
        const later = !b.current.exitDeadline || b.current.exitDeadline < deadline;
        if (later) b.current.exitDeadline = deadline;
        if (later || b.current.paused !== paused) {
          b.current.paused = paused;
          yield* put("settlement_binding", row.key, b);
        }
      }
      if (rows.length < 256) break;
      after = rows.at(-1)?.key ?? null;
    }
  }
  private *resumeBindings(allowanceId: string): Transaction<void> {
    let after: string | null = null;
    while (true) {
      const rows: { key: string; value: Binding }[] = yield* scan(
        "settlement_binding",
        "",
        after,
        256,
      );
      for (const row of rows)
        if (row.value.current.allowanceId === allowanceId) {
          row.value.current.exitDeadline = null;
          row.value.current.paused = false;
          yield* put("settlement_binding", row.key, row.value);
        }
      if (rows.length < 256) break;
      after = rows.at(-1)?.key ?? null;
    }
  }
  private *confirmBinding(uid: string, now: string): Transaction<void> {
    const b = yield* get<Binding>("settlement_binding", uid);
    if (!b) return;
    if (!b.firstConfirmedAt) b.firstConfirmedAt = now;
    if (b.current.allowanceId) {
      const a = yield* get<Allowance>("allowance", b.current.allowanceId);
      if (a?.stoppedAt) {
        const start = now > a.stoppedAt ? now : a.stoppedAt;
        const deadline = addSeconds(start, b.current.exitGraceSeconds);
        if (!b.current.exitDeadline || b.current.exitDeadline < deadline)
          b.current.exitDeadline = deadline;
        const state = yield* get<RecordState>("resource", uid);
        b.current.paused = state !== null && this.pauses(state.resource.form);
      }
    }
    yield* put("settlement_binding", uid, b);
  }
  /** Core calls once on final Operation evidence; an unresolved outcome keeps the hold. */
  *complete(
    operationId: string,
    resourceUid: string,
    succeeded: boolean,
    now: string,
  ): Transaction<OperationSettlement | null> {
    now = normalizeTimestamp(now);
    const operation = yield* get<Operation>("operation", operationId);
    if (succeeded && operation && operation.action !== "delete")
      yield* this.confirmBinding(resourceUid, now);
    if (operation && operation.action !== "delete") yield* this.releaseBlock(resourceUid, now);
    const hold = yield* get<StoredActionHold>("settlement_hold", operationId);
    if (!hold) return null;
    if (hold.status !== "held")
      return { allowanceId: hold.allowanceId, holdAmount: hold.holdAmount, status: hold.status };
    if (hold.uid !== resourceUid) throw new Error("Hold ownership mismatch");
    const a = fromRow(yield* get<Allowance>("allowance", hold.allowanceId));
    a.heldAmount = decimal(amount(a.heldAmount) - amount(hold.holdAmount));
    if (succeeded && now <= hold.expiresAt) {
      a.chargedAmount = decimal(amount(a.chargedAmount) + amount(hold.holdAmount));
      // Old holds need their original catalogue entry; new holds carry the
      // trusted component selected in the acceptance transaction.
      const componentId =
        hold.heldComponentId ??
        this.offering(hold.offering).components.find(
          (c) =>
            c.kind === "action" &&
            c.action === hold.action &&
            amount(c.price) === amount(hold.holdAmount),
        )?.id;
      if (!componentId) throw new Error("Held action component missing");
      const record: UsageRecord = {
        id: `usg_${operationId}`,
        allowanceId: a.id,
        resourceUid,
        operationId,
        offering: hold.offering,
        kind: "action",
        componentId,
        meter: null,
        quantity: null,
        periodStart: null,
        periodEnd: null,
        asset: a.asset,
        amount: hold.holdAmount,
        recordedAt: now,
      };
      yield* put("usage", `${a.id}:${now}:${record.id}`, record);
    }
    hold.status = succeeded && now <= hold.expiresAt ? "captured" : "released";
    updateBalance(a);
    yield* put("allowance", a.id, a);
    yield* put("settlement_hold", operationId, hold);
    yield* remove("settlement_due", hold.expiresAt + ":" + operationId);
    return { allowanceId: a.id, holdAmount: hold.holdAmount, status: hold.status };
  }
  /** Release overdue holds without claiming an Operation's execution outcome. */
  *releaseExpiredHolds(
    now: string,
    limit = 64,
    releaseBudget?: (op: Operation, at: string) => Transaction<void>,
  ): Transaction<number> {
    now = normalizeTimestamp(now);
    const rows = yield* scan<string>("settlement_due", "", null, limit);
    let count = 0;
    for (const { key, value: id } of rows) {
      if (key.slice(0, 24) >= now) break;
      const hold = yield* get<OperationSettlement & { expiresAt: string }>("settlement_hold", id);
      if (hold?.status !== "held" || hold.expiresAt >= now)
        throw new Error("Invalid action deadline");
      const a = fromRow(yield* get<Allowance>("allowance", hold.allowanceId));
      a.heldAmount = decimal(amount(a.heldAmount) - amount(hold.holdAmount));
      updateBalance(a);
      hold.status = "released";
      const op = yield* get<Operation>("operation", id);
      if (op) {
        if (op.status !== "pending" || op.settlement?.status !== "held")
          throw new Error("Invalid pending hold");
        op.settlement.status = "released";
        op.updatedAt = now;
        if (releaseBudget) yield* releaseBudget(op, now);
        yield* put("operation", id, op);
      }
      yield* put("allowance", a.id, a);
      yield* put("settlement_hold", id, hold);
      yield* remove("settlement_due", key);
      count++;
    }
    return count;
  }
  /** Core must update Resource.generation in the same transaction. */
  *switchBinding(
    organization: string,
    uid: string,
    form: string,
    binding: { offering: OfferingRef; allowanceId?: string | null },
    now: string,
  ): Transaction<ResourceSettlement> {
    now = normalizeTimestamp(now);
    const prior = yield* get<Binding>("settlement_binding", uid);
    const { settlement } = yield* this.preflight(
      organization,
      form,
      binding,
      prior?.current ?? null,
      "switch",
      true,
      now,
    );
    const segments = prior?.segments ?? [];
    const last = segments.at(-1);
    if (last && !last.end) last.end = now;
    segments.push({ at: now, allowanceId: settlement.allowanceId, offering: settlement.offering });
    const state = yield* get<RecordState>("resource", uid);
    yield* put("settlement_binding", uid, {
      current: settlement,
      segments,
      deleteAt: prior?.deleteAt ?? null,
      deleteIntervals: prior?.deleteIntervals ?? [],
      firstConfirmedAt: prior?.firstConfirmedAt ?? (state?.resource.confirmed ? now : null),
    } satisfies Binding);
    return settlement;
  }
  *recordMetered(reading: MeterReading, now: string): Transaction<UsageRecord | null> {
    return yield* this.recordMeteredInternal(reading, now);
  }
  private *recordMeteredInternal(
    reading: MeterReading,
    now: string,
    grant?: StoredMeteredHold,
    sharedCap?: bigint,
    storageCharge?: bigint,
  ): Transaction<UsageRecord | null> {
    const capAmount = sharedCap ?? (grant && amount(grant.amount));
    reading = {
      ...reading,
      periodStart: normalizeTimestamp(reading.periodStart),
      periodEnd: normalizeTimestamp(reading.periodEnd),
      recordedAt: normalizeTimestamp(reading.recordedAt),
    };
    now = normalizeTimestamp(now);
    if (
      reading.periodStart > reading.periodEnd ||
      reading.recordedAt < reading.periodEnd ||
      reading.recordedAt > now ||
      !identifier(reading.resourceUid) ||
      !identifier(reading.measurementId)
    )
      invalid();
    const previous = yield* get<{ kind?: "single" | "parts"; reading: MeterReading }>(
      "settlement_measurement",
      reading.measurementId,
    );
    if (previous) {
      if (previous.kind === "parts" || canonical(previous.reading) !== canonical(reading))
        problem(409, "idempotency-conflict");
      return null;
    }
    const b = yield* get<Binding>("settlement_binding", reading.resourceUid);
    const resource = yield* get<RecordState>("resource", reading.resourceUid);
    // A successful DELETE removes the live Resource, but a previously
    // funded hold already proved its creation and confirmation. Only that
    // exact hold may settle a historical interval ending by the stored cut.
    const deletedAfterHold =
      grant !== undefined &&
      grant.status === "held" &&
      resource === null &&
      b?.deleteAt != null &&
      reading.periodStart < b.deleteAt &&
      reading.periodEnd <= b.deleteAt;
    if (
      !b ||
      (!deletedAfterHold &&
        (!resource?.resource.confirmed ||
          !resource.resource.createdAt ||
          reading.periodStart < resource.resource.createdAt))
    )
      invalidSpec();
    const point = reading.periodStart === reading.periodEnd;
    if (
      (b.deleteIntervals ?? []).some((i) =>
        point
          ? reading.periodStart >= i.start &&
            reading.periodStart < (i.end ?? "9999-12-31T23:59:59.999Z")
          : reading.periodStart < (i.end ?? "9999-12-31T23:59:59.999Z") &&
            reading.periodEnd > i.start,
      )
    )
      invalidSpec();
    const segment = b.segments.find(
      (s) =>
        s.at <= reading.periodStart &&
        (!s.end || (reading.periodStart < s.end && reading.periodEnd <= s.end)),
    );
    if (!segment) invalidSpec(); // Meter provider must supply exact boundary-partitioned quantities.
    if (
      grant &&
      (segment.allowanceId !== grant.allowanceId ||
        canonical(segment.offering) !== canonical(grant.offering))
    )
      invalidSpec();
    if (segment.allowanceId === null) {
      yield* put("settlement_measurement", reading.measurementId, { kind: "single", reading });
      return null;
    }
    if (grant && !grant.heldRate) throw new Error("Legacy metered hold lacks pinned rate");
    const published = grant ? null : this.offering(segment.offering);
    const component = published?.components.find(
      (c) => c.kind === "metered" && c.id === reading.componentId,
    );
    if (component && component.kind !== "metered") invalidSpec();
    const rate: HeldMeterRate | null =
      grant?.heldRate ??
      (component && published
        ? {
            componentId: component.id,
            meter: component.meter,
            unitPrice: component.unitPrice,
            unitQuantity: component.unitQuantity,
            billingPrecision: published.billingPrecision,
          }
        : null);
    if (!rate || rate.componentId !== reading.componentId) invalidSpec();
    const a = fromRow(yield* get<Allowance>("allowance", segment.allowanceId));
    if (
      a.status === "closed" ||
      (a.stoppedAt &&
        (point ? reading.periodStart >= a.stoppedAt : reading.periodEnd > a.stoppedAt)) ||
      (a.windowExpiresAt &&
        (point ? reading.periodStart >= a.windowExpiresAt : reading.periodEnd > a.windowExpiresAt))
    )
      invalidSpec();
    let stopAfter: string | null = null;
    let historical: {
      key: string;
      value: { start: string; end: string | null; remaining?: string };
    } | null = null;
    while (true) {
      const stops: {
        key: string;
        value: { start: string; end: string | null; remaining?: string };
      }[] = yield* scan("settlement_stop", `${a.id}:`, stopAfter, 256);
      if (
        stops.some((s) =>
          point
            ? reading.periodStart >= s.value.start &&
              reading.periodStart < (s.value.end ?? "9999-12-31T23:59:59.999Z")
            : reading.periodStart < (s.value.end ?? "9999-12-31T23:59:59.999Z") &&
              reading.periodEnd > s.value.start,
        )
      )
        invalidSpec();
      for (const stop of stops)
        if (
          stop.value.start >= reading.periodEnd &&
          now >= stop.value.start &&
          (!historical || stop.value.start < historical.value.start)
        )
          historical = stop;
      if (stops.length < 256) break;
      stopAfter = stops.at(-1)?.key ?? null;
    }
    const precap =
      storageCharge ??
      ceilCharge(reading.quantity, rate.unitPrice, rate.unitQuantity, rate.billingPrecision);
    const available = amount(a.availableAmount);
    // A grant issued before the stop owns its held slice. The stop snapshot tracks
    // only unheld headroom and must not take that slice or receive it back.
    const historicalHeadroom =
      capAmount !== undefined
        ? capAmount
        : historical
          ? amount(historical.value.remaining ?? "0")
          : available;
    const charge = [precap, available, historicalHeadroom, capAmount ?? precap].reduce((a, b) =>
      a < b ? a : b,
    );
    const id = `usg_${crypto.randomUUID()}`;
    const record: UsageRecord = {
      id,
      allowanceId: a.id,
      resourceUid: reading.resourceUid,
      operationId: null,
      offering: segment.offering,
      kind: "metered",
      componentId: rate.componentId,
      meter: rate.meter,
      quantity: reading.quantity,
      periodStart: reading.periodStart,
      periodEnd: reading.periodEnd,
      asset: a.asset,
      amount: decimal(charge),
      recordedAt: reading.recordedAt,
    };
    a.chargedAmount = decimal(amount(a.chargedAmount) + charge);
    if (historical && capAmount === undefined) {
      historical.value.remaining = decimal(historicalHeadroom - charge);
      yield* put("settlement_stop", historical.key, historical.value);
    }
    if (
      capAmount === undefined &&
      precap > available &&
      amount(a.heldAmount) === 0n &&
      a.status === "active"
    ) {
      a.status = "exhausted";
      a.stoppedAt = now;
      yield* put("settlement_stop", `${a.id}:${now}`, { start: now, end: null, remaining: "0" });
      yield* this.markStopped(a, now);
    }
    updateBalance(a);
    yield* put("usage", `${a.id}:${reading.recordedAt}:${id}`, record);
    yield* put("settlement_measurement", reading.measurementId, {
      kind: "single",
      reading,
      recordId: id,
    });
    yield* put("allowance", a.id, a);
    return record;
  }
  /** Meter-supplied exact integer quantities for a boundary-spanning reading. */
  *recordMeteredParts(
    reading: MeterReading,
    parts: MeterPart[],
    now: string,
  ): Transaction<UsageRecord[]> {
    reading = {
      ...reading,
      periodStart: normalizeTimestamp(reading.periodStart),
      periodEnd: normalizeTimestamp(reading.periodEnd),
      recordedAt: normalizeTimestamp(reading.recordedAt),
    };
    now = normalizeTimestamp(now);
    parts = parts.map((p) => ({
      ...p,
      periodStart: normalizeTimestamp(p.periodStart),
      periodEnd: normalizeTimestamp(p.periodEnd),
    }));
    if (
      !identifier(reading.measurementId) ||
      parts.length < 1 ||
      parts.length > 256 ||
      !/^(0|[1-9][0-9]{0,17})$/.test(reading.quantity) ||
      reading.recordedAt < reading.periodEnd ||
      reading.recordedAt > now
    )
      invalid();
    const replay = yield* get<{
      kind: "single" | "parts";
      reading: MeterReading;
      parts?: MeterPart[];
      records?: UsageRecord[];
    }>("settlement_measurement", reading.measurementId);
    if (replay) {
      if (
        replay.kind !== "parts" ||
        canonical(replay.reading) !== canonical(reading) ||
        canonical(replay.parts) !== canonical(parts)
      )
        problem(409, "idempotency-conflict");
      return replay.records ?? [];
    }
    const binding = yield* get<Binding>("settlement_binding", reading.resourceUid);
    const resource = yield* get<RecordState>("resource", reading.resourceUid);
    if (
      !binding ||
      !resource?.resource.confirmed ||
      !resource.resource.createdAt ||
      reading.periodStart < resource.resource.createdAt
    )
      invalidSpec();
    const boundaries = new Set([reading.periodStart, reading.periodEnd]);
    const deleteGaps: { start: string; end: string | null }[] = [
      ...(binding.deleteIntervals ?? []),
    ];
    const stopped = new Map<string, { start: string; end: string | null }[]>();
    const addBoundary = (at: string | null) => {
      if (at && at > reading.periodStart && at < reading.periodEnd) boundaries.add(at);
    };
    for (const segment of binding.segments) {
      addBoundary(segment.at);
      addBoundary(segment.end ?? null);
    }
    for (const gap of deleteGaps) {
      addBoundary(gap.start);
      addBoundary(gap.end);
    }
    for (const allowanceId of new Set(
      binding.segments.map((s) => s.allowanceId).filter((v): v is string => v !== null),
    )) {
      const a = yield* get<Allowance>("allowance", allowanceId);
      const relevant = binding.segments.filter((s) => s.allowanceId === allowanceId);
      const addScoped = (at: string | null) => {
        if (at && relevant.some((s) => at >= s.at && (!s.end || at <= s.end))) addBoundary(at);
      };
      addScoped(a?.windowExpiresAt ?? null);
      const ranges: { start: string; end: string | null }[] = [];
      let after: string | null = null;
      while (true) {
        const rows: { key: string; value: { start: string; end: string | null } }[] = yield* scan(
          "settlement_stop",
          `${allowanceId}:`,
          after,
          256,
        );
        for (const row of rows) {
          ranges.push(row.value);
          addScoped(row.value.start);
          addScoped(row.value.end);
        }
        if (rows.length < 256) break;
        after = rows.at(-1)?.key ?? null;
      }
      stopped.set(allowanceId, ranges);
    }
    const edges = [...boundaries].sort();
    if (reading.periodStart === reading.periodEnd) {
      if (
        parts.length !== 1 ||
        parts[0]?.periodStart !== reading.periodStart ||
        parts[0]?.periodEnd !== reading.periodEnd
      )
        invalid();
    } else if (
      parts.length !== edges.length - 1 ||
      parts.some((p, i) => p.periodStart !== edges[i] || p.periodEnd !== edges[i + 1])
    )
      invalidSpec();
    let cursor = reading.periodStart,
      total = 0n;
    for (const p of parts) {
      timestamp(p.periodStart);
      timestamp(p.periodEnd);
      if (
        p.periodStart !== cursor ||
        p.periodEnd < p.periodStart ||
        !/^(0|[1-9][0-9]{0,17})$/.test(p.quantity)
      )
        invalid();
      total += BigInt(p.quantity);
      cursor = p.periodEnd;
    }
    if (cursor !== reading.periodEnd || total !== BigInt(reading.quantity)) invalid();
    const records: UsageRecord[] = [];
    for (const [index, p] of parts.entries()) {
      const segment = binding.segments.find(
        (s) => s.at <= p.periodStart && (!s.end || p.periodStart < s.end),
      );
      if (!segment) invalidSpec();
      const gaps = [
        ...deleteGaps,
        ...(segment.allowanceId ? (stopped.get(segment.allowanceId) ?? []) : []),
      ];
      const skipped = gaps.some((g) =>
        p.periodStart === p.periodEnd
          ? p.periodStart >= g.start && p.periodStart < (g.end ?? "9999-12-31T23:59:59.999Z")
          : p.periodStart >= g.start && p.periodEnd <= (g.end ?? "9999-12-31T23:59:59.999Z"),
      );
      if (skipped) continue;
      const sub: {
        measurementId: string;
        resourceUid: string;
        componentId: string;
        quantity: string;
        periodStart: string;
        periodEnd: string;
        recordedAt: string;
      } = {
        ...reading,
        measurementId: `mpart_${crypto.randomUUID()}_${index}`,
        componentId: p.componentId ?? reading.componentId,
        quantity: p.quantity,
        periodStart: p.periodStart,
        periodEnd: p.periodEnd,
      };
      const result = yield* this.recordMetered(sub, now);
      if (result) records.push(result);
    }
    yield* put("settlement_measurement", reading.measurementId, {
      kind: "parts",
      reading,
      parts,
      records,
    });
    return records;
  }
  *open(
    billing: boolean,
    key: string,
    digest: string,
    id: string,
    body: Open,
    now: string,
    backed: boolean,
    funding = true,
  ): Transaction<Allowance> {
    validKey(key);
    now = normalizeTimestamp(now);
    ensureBilling(billing);
    const replay = yield* get<Replay | { digest: string }>("replay", key);
    if (replay) {
      if (
        replay.digest !== digest ||
        !("profile" in replay) ||
        replay.profile !== "settlement" ||
        replay.kind !== "open"
      )
        problem(409, "idempotency-conflict");
      const existing = fromRow(yield* get<Allowance>("allowance", replay.id));
      return funding ? existing : { ...existing, nextAction: null };
    }
    if (!funding) problem(403, "forbidden");
    if (
      !identifier(id) ||
      (body.clientReference !== undefined &&
        (Array.from(body.clientReference).length > 128 || !body.clientReference.isWellFormed()))
    )
      invalid();
    const m = this.methods.find((m) => m.method === body.method && m.asset === body.asset);
    if (!m) invalidSpec();
    const cap = validAmount(body.maxAmount);
    if (body.asset === "JPY" && cap % 100n !== 0n) invalidSpec();
    if (cap < amount(m.minAmount) || cap > amount(m.maxAmount)) invalidSpec();
    const duration = body.windowSeconds ?? null;
    if (
      duration === null
        ? !m.supportsStanding
        : !Number.isSafeInteger(duration) ||
          duration < 1 ||
          (m.maxWindowSeconds !== null && duration > m.maxWindowSeconds)
    )
      invalidSpec();
    if (!backed) problem(402, "payment-failed");
    const a: Allowance = {
      id,
      asset: body.asset,
      method: body.method,
      billingModel: "postpaid",
      clientReference: body.clientReference ?? null,
      status: "active",
      maxAmount: body.maxAmount,
      chargedAmount: "0",
      heldAmount: "0",
      availableAmount: body.maxAmount,
      billedAmount: "0",
      windowSeconds: duration,
      windowStartedAt: duration === null ? null : now,
      windowExpiresAt: duration === null ? null : addSeconds(now, duration),
      stoppedAt: null,
      nextAction: null,
      receiptUrl: null,
      failureMessage: null,
      settlement: null,
      createdAt: now,
    };
    if (yield* get("allowance", id)) throw new Error("Allowance identifier collision");
    yield* put("allowance", id, a);
    yield* syncAllowanceExpiry(id, null, a);
    yield* put("replay", key, { digest, profile: "settlement", kind: "open", id } satisfies Replay);
    return a;
  }
  *fund(
    billing: boolean,
    key: string,
    digest: string,
    id: string,
    body: Fund,
    now: string,
    backed: boolean,
    funding = true,
    approvedCap?: string,
  ): Transaction<Allowance> {
    validKey(key);
    now = normalizeTimestamp(now);
    ensureBilling(billing);
    const a = fromRow(yield* get<Allowance>("allowance", id));
    const replay = yield* get<Replay | { digest: string }>("replay", key);
    if (replay) {
      if (
        replay.digest !== digest ||
        !("profile" in replay) ||
        replay.profile !== "settlement" ||
        replay.kind !== "fund" ||
        replay.id !== id
      )
        problem(409, "idempotency-conflict");
      return funding ? a : { ...a, nextAction: null };
    }
    if (!funding) problem(403, "forbidden");
    if (
      (a.status !== "active" && a.status !== "exhausted") ||
      (a.windowExpiresAt && a.windowExpiresAt <= now)
    )
      problem(409, "allowance-state-conflict");
    const add = body.addAmount === undefined ? 0n : validAmount(body.addAmount);
    if (a.asset === "JPY" && add % 100n !== 0n) invalidSpec();
    const extend = body.extendSeconds ?? 0;
    if ((add === 0n && extend === 0) || !Number.isSafeInteger(extend) || extend < 0) invalidSpec();
    const m = this.methods.find((m) => m.method === a.method && m.asset === a.asset);
    if (add > 0n) {
      if (!m) problem(409, "allowance-state-conflict");
      if (
        !m.supportsTopUp ||
        add < amount(m.minAmount) ||
        add > amount(m.maxAmount) ||
        amount(a.availableAmount) + add > amount(m.maxAmount) ||
        amount(a.maxAmount) + add > MAX_CAP
      )
        invalidSpec();
    }
    const previousExpiresAt = a.windowExpiresAt;
    if (extend > 0) {
      if (!a.windowExpiresAt || !a.windowStartedAt) invalidSpec();
      const end = addSeconds(a.windowExpiresAt, extend);
      const seconds = (timestamp(end) - timestamp(a.windowStartedAt)) / 1000;
      if (m?.maxWindowSeconds !== null && m && seconds > m.maxWindowSeconds) invalidSpec();
      a.windowExpiresAt = end;
      a.windowSeconds = seconds;
    }
    if (!backed) problem(402, "payment-failed");
    if (approvedCap !== undefined && amount(a.maxAmount) + add > amount(approvedCap)) {
      problem(409, "allowance-state-conflict");
    }
    a.maxAmount = decimal(amount(a.maxAmount) + add);
    updateBalance(a);
    yield* this.reactivateFunded(a, now);
    yield* put("allowance", id, a);
    yield* syncAllowanceExpiry(id, previousExpiresAt, a);
    yield* put("replay", key, { digest, profile: "settlement", kind: "fund", id } satisfies Replay);
    return a;
  }
  /** Shared sync and async reactivation after a confirmed increase in headroom. */
  *reactivateFunded(a: Allowance, now: string): Transaction<void> {
    if (a.status === "exhausted" && amount(a.availableAmount) > 0n) {
      a.status = "active";
      a.stoppedAt = null;
      let after: string | null = null,
        open:
          | { key: string; value: { start: string; end: string | null; remaining?: string } }
          | undefined;
      while (true) {
        const rows: {
          key: string;
          value: { start: string; end: string | null; remaining?: string };
        }[] = yield* scan("settlement_stop", `${a.id}:`, after, 256);
        open = rows.find((r) => r.value.end === null);
        if (open || rows.length < 256) break;
        after = rows.at(-1)?.key ?? null;
      }
      if (open) yield* put("settlement_stop", open.key, { ...open.value, end: now });
      yield* this.resumeBindings(a.id);
    }
  }
  *close(
    billing: boolean,
    key: string,
    digest: string,
    id: string,
    now: string,
    funding = true,
  ): Transaction<Allowance> {
    validKey(key);
    now = normalizeTimestamp(now);
    ensureBilling(billing);
    const a = fromRow(yield* get<Allowance>("allowance", id));
    const replay = yield* get<Replay | { digest: string }>("replay", key);
    if (replay) {
      if (
        replay.digest !== digest ||
        !("profile" in replay) ||
        replay.profile !== "settlement" ||
        replay.kind !== "close" ||
        replay.id !== id
      )
        problem(409, "idempotency-conflict");
      return funding ? a : { ...a, nextAction: null };
    }
    if (!funding) problem(403, "forbidden");
    if (a.status === "closed") problem(409, "allowance-state-conflict");
    if (a.status === "active") {
      a.stoppedAt = now;
      yield* put("settlement_stop", `${a.id}:${now}`, {
        start: now,
        end: null,
        remaining: a.availableAmount,
      });
      yield* this.markStopped(a, now);
    }
    const previousExpiresAt = a.windowExpiresAt;
    a.status = "closing";
    yield* put("allowance", id, a);
    yield* syncAllowanceExpiry(id, previousExpiresAt, a);
    if (!(yield* get(CLOSE, id))) yield* put(CLOSE, id, { reason: "client_requested", at: now });
    yield* put("replay", key, {
      digest,
      profile: "settlement",
      kind: "close",
      id,
    } satisfies Replay);
    return a; // 202 until explicit metering drain and payment confirmation.
  }
  /** Transition finite Allowances at their exact window boundary. Completion is separate. */
  *expire(now: string, limit = Infinity): Transaction<number> {
    now = normalizeTimestamp(now);
    let count = 0;
    while (count < limit) {
      const batch = Number.isFinite(limit) ? Math.min(256, limit - count) : 256;
      const rows: { key: string; value: string }[] = yield* scan(EXPIRY_INDEX, "", null, batch);
      if (!rows.length) break;
      for (const row of rows) {
        if (count >= limit) break;
        if (row.key.slice(0, 24) > now) return count;
        yield* remove(EXPIRY_INDEX, row.key);
        const a = yield* get<Allowance>("allowance", row.value);
        if (
          !a?.windowExpiresAt ||
          a.windowExpiresAt > now ||
          a.status === "closed" ||
          a.status === "closing"
        )
          continue;
        if (a.status === "active") {
          a.stoppedAt = a.windowExpiresAt;
          yield* put("settlement_stop", `${a.id}:${a.stoppedAt}`, {
            start: a.stoppedAt,
            end: null,
            remaining: a.availableAmount,
          });
          yield* this.markStopped(a, a.stoppedAt);
        }
        const activeFundingId = yield* get<string>("settlement_funding_active", a.id);
        if (activeFundingId) {
          const attempt = yield* get<{ status: string; detail: string | null }>(
            "settlement_funding",
            activeFundingId,
          );
          if (!attempt) throw new Error("Missing active funding attempt");
          attempt.status = "cancelled";
          attempt.detail = "Funding was cancelled";
          yield* put("settlement_funding", activeFundingId, attempt);
          yield* remove("settlement_funding_active", a.id);
          a.nextAction = null;
        }
        a.status = "closing";
        yield* put("allowance", a.id, a);
        yield* put(CLOSE, a.id, { reason: "expired", at: a.windowExpiresAt });
        count++;
      }
      if (rows.length < batch) break;
    }
    return count;
  }
  /** Earliest UTC millisecond when an active or exhausted finite Allowance reaches windowExpiresAt. */
  *nextExpiry(): Transaction<number | null> {
    const [row] = yield* scan<string>(EXPIRY_INDEX, "", null, 1);
    if (!row) return null;
    const deadline = Date.parse(row.key.slice(0, 24));
    if (!Number.isSafeInteger(deadline)) throw new Error("Invalid allowance expiry deadline");
    return deadline;
  }
  /** When nothing is held, an ended Allowance closes once the published delay
   * for late usage is over. Null while a hold is open: the transaction that
   * settles it decides the next deadline. The card pays at the end of the billing
   * month, which may be weeks later, and then completes the settlement. */
  private closesAt(a: Allowance | null): number | null {
    if (
      a?.status !== "closing" ||
      !a.stoppedAt ||
      amount(a.heldAmount) !== 0n ||
      (this.config.collectionMode !== "threshold-v1" &&
        amount(a.billedAmount) !== amount(a.chargedAmount))
    )
      return null;
    return timestamp(a.stoppedAt) + this.config.usageDelayLimitSeconds * 1000;
  }
  /** Issue the final settlement of every ended Allowance whose usage is complete. */
  *finishClosing(now: string, limit = Infinity): Transaction<number> {
    now = normalizeTimestamp(now);
    let count = 0;
    let after: string | null = null;
    while (count < limit) {
      const rows: { key: string; value: unknown }[] = yield* scan(CLOSE, "", after, 256);
      for (const { key } of rows) {
        const a: Allowance | null = yield* get<Allowance>("allowance", key);
        const at = this.closesAt(a);
        if (!a || at === null || at > timestamp(now)) continue;
        yield* this.confirmClose(key, now, true, true, a.billedAmount, "0", a.receiptUrl);
        if (++count >= limit) break;
      }
      if (rows.length < 256) break;
      after = rows.at(-1)?.key ?? null;
    }
    return count;
  }
  /** The time of the next close that needs nothing but time. */
  *nextClose(): Transaction<number | null> {
    let next: number | null = null;
    let after: string | null = null;
    while (true) {
      const rows: { key: string; value: unknown }[] = yield* scan(CLOSE, "", after, 256);
      for (const { key } of rows) {
        const at = this.closesAt(yield* get<Allowance>("allowance", key));
        if (at !== null && (next === null || at < next)) next = at;
      }
      if (rows.length < 256) return next;
      after = rows.at(-1)?.key ?? null;
    }
  }
  /** Operator-owned billing calls only after metering drain and real rail/credit settlement evidence. */
  *confirmClose(
    id: string,
    now: string,
    drained: boolean,
    confirmed: boolean,
    billedAmount: string,
    taxAmount: string,
    receiptUrl: string | null,
  ): Transaction<Allowance> {
    now = normalizeTimestamp(now);
    const a = fromRow(yield* get<Allowance>("allowance", id));
    if (a.status !== "closing" || !drained || !confirmed || amount(a.heldAmount) !== 0n)
      problem(409, "allowance-state-conflict");
    // The threshold collector alone says what is billed, also after this.
    if (
      this.config.collectionMode === "threshold-v1" &&
      amount(billedAmount) !== amount(a.billedAmount)
    )
      problem(409, "allowance-state-conflict");
    if (amount(billedAmount) > amount(a.chargedAmount)) invalidSpec();
    const newlyBilled = amount(billedAmount) - amount(a.billedAmount);
    if (newlyBilled < 0n) invalidSpec();
    const intent = yield* get<{ reason: "client_requested" | "expired" | "host_terminated" }>(
      CLOSE,
      id,
    );
    a.billedAmount = billedAmount;
    a.settlement = {
      settledAt: now,
      closeReason: intent?.reason ?? "host_terminated",
      finalAmount: a.chargedAmount,
      taxAmount,
      billedAmount,
      refundedAmount: "0",
      receiptUrl,
    };
    a.receiptUrl = receiptUrl;
    a.status = "closed";
    updateBalance(a);
    if (newlyBilled > 0n)
      yield* put("settlement_billed", `${now}:${id}`, {
        issuedAt: now,
        asset: a.asset,
        amount: decimal(newlyBilled),
      });
    yield* put("allowance", id, a);
    yield* remove(CLOSE, id);
    yield* syncAllowanceExpiry(id, a.windowExpiresAt, a);
    return a;
  }
  *allowance(billing: boolean, id: string): Transaction<Allowance> {
    return readable(fromRow(yield* get<Allowance>("allowance", id)), billing);
  }
  *allowances(
    billing: boolean,
    after: string | null = null,
    limit = 100,
  ): Transaction<Allowance[]> {
    ensureBilling(billing);
    return (yield* scan<Allowance>("allowance", "", after, limit)).map((r) => r.value);
  }
  *usage(
    billing: boolean,
    id: string,
    after: string | null = null,
    limit = 100,
  ): Transaction<UsageRecord[]> {
    ensureBilling(billing);
    if (!(yield* get("allowance", id))) notFound();
    return (yield* scan<UsageRecord>("usage", `${id}:`, after, limit)).map((r) => r.value);
  }
  *summary(
    billing: boolean,
    principal: string,
    now: string,
  ): Transaction<{
    principal: string;
    periodStart: string;
    periodEnd: string;
    asOf: string;
    currencies: {
      asset: string;
      estimatedSpend: string;
      billedSpend: string;
      availableBalance: string;
      activeAllowances: number;
    }[];
    latestReceipts: ReceiptSummary[];
  }> {
    ensureBilling(billing);
    now = normalizeTimestamp(now);
    const { first, end } = period(now);
    const currency = this.config.currency ?? "USD";
    let available = 0n,
      estimated = 0n,
      billed = 0n,
      active = 0;
    let after: string | null = null;
    while (true) {
      const rows: { key: string; value: Allowance }[] = yield* scan<Allowance>(
        "allowance",
        "",
        after,
        256,
      );
      for (const row of rows) {
        if (row.value.asset === currency && row.value.status === "active") {
          available += amount(row.value.availableAmount);
          active++;
        }
      }
      if (rows.length < 256) break;
      after = rows.at(-1)?.key ?? null;
    }
    after = null;
    while (true) {
      const rows: { key: string; value: UsageRecord }[] = yield* scan<UsageRecord>(
        "usage",
        "",
        after,
        256,
      );
      for (const row of rows) {
        if (
          row.value.asset === currency &&
          row.value.recordedAt >= first &&
          row.value.recordedAt < end
        )
          estimated += amount(row.value.amount);
      }
      if (rows.length < 256) break;
      after = rows.at(-1)?.key ?? null;
    }
    after = null;
    while (true) {
      const rows: { key: string; value: { issuedAt: string; asset: string; amount: string } }[] =
        yield* scan("settlement_billed", "", after, 256);
      for (const row of rows) {
        if (row.value.asset === currency && row.value.issuedAt >= first && row.value.issuedAt < end)
          billed += amount(row.value.amount);
      }
      if (rows.length < 256) break;
      after = rows.at(-1)?.key ?? null;
    }
    if (available > MAX_CAP || estimated > MAX_CAP || billed > MAX_CAP)
      throw new Error("Summary bound exceeded");
    const latestReceipts: ReceiptSummary[] = [];
    after = null;
    while (latestReceipts.length < 10) {
      const rows: { key: string; value: ReceiptSummary }[] = yield* scan<ReceiptSummary>(
        "settlement_receipt",
        "",
        after,
        100,
      );
      for (const row of rows) {
        if (row.value.asset === currency) latestReceipts.push(row.value);
        if (latestReceipts.length === 10) break;
      }
      if (rows.length < 100) break;
      after = rows.at(-1)?.key ?? null;
    }
    return {
      principal,
      periodStart: first,
      periodEnd: end,
      asOf: now,
      currencies:
        active || estimated || billed
          ? [
              {
                asset: currency,
                estimatedSpend: decimal(estimated),
                billedSpend: decimal(billed),
                availableBalance: decimal(available),
                activeAllowances: active,
              },
            ]
          : [],
      latestReceipts,
    };
  }
}
