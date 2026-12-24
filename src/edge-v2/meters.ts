import { parseTimestamp } from "../core/time.ts";
import { type MeterWindowMs, validMeterWindowMs } from "../settlement/interval.ts";
import {
  EDGE_V2_ACTOR_NAMESPACE_FORM,
  EDGE_V2_CONTAINER_FORM,
  EDGE_V2_CRON_TRIGGER_FORM,
  EDGE_V2_KV_NAMESPACE_FORM,
  EDGE_V2_OBJECT_BUCKET_FORM,
  EDGE_V2_QUEUE_CONSUMER_FORM,
  EDGE_V2_QUEUE_FORM,
  EDGE_V2_SQLITE_DATABASE_FORM,
  EDGE_V2_SQLITE_MIGRATION_FORM,
  EDGE_V2_WORKER_FORM,
} from "./catalog.ts";

const METER_BASE = "https://edge.forms.takoform.com/meters/";
const METER_V2 = "/2.0.0";

export const EDGE_REQUESTS_METER = `${METER_BASE}edge-requests${METER_V2}`;
export const COMPUTE_CPU_MS_METER = `${METER_BASE}compute-cpu-ms${METER_V2}`;
export const CONTAINER_MILLI_VCPU_SECONDS_METER = `${METER_BASE}container-milli-vcpu-seconds${METER_V2}`;
export const CONTAINER_MEMORY_MIB_SECONDS_METER = `${METER_BASE}container-memory-mib-seconds${METER_V2}`;
export const ACTOR_ACTIVE_MIB_SECONDS_METER = `${METER_BASE}actor-active-mib-seconds${METER_V2}`;
export const STORAGE_BYTE_SECONDS_METER = `${METER_BASE}storage-byte-seconds${METER_V2}`;
export const STORAGE_READS_METER = `${METER_BASE}storage-reads${METER_V2}`;
export const STORAGE_WRITES_METER = `${METER_BASE}storage-writes${METER_V2}`;
export const EGRESS_BYTES_METER = `${METER_BASE}egress-bytes${METER_V2}`;

export type EdgeV2MeterUrl =
  | typeof EDGE_REQUESTS_METER
  | typeof COMPUTE_CPU_MS_METER
  | typeof CONTAINER_MILLI_VCPU_SECONDS_METER
  | typeof CONTAINER_MEMORY_MIB_SECONDS_METER
  | typeof ACTOR_ACTIVE_MIB_SECONDS_METER
  | typeof STORAGE_BYTE_SECONDS_METER
  | typeof STORAGE_READS_METER
  | typeof STORAGE_WRITES_METER
  | typeof EGRESS_BYTES_METER;

export interface EdgeV2MeterDefinition {
  readonly url: EdgeV2MeterUrl;
  readonly slug: string;
  readonly kind: "event" | "duration";
  readonly forms: readonly string[];
}

export const EDGE_V2_METERS: readonly EdgeV2MeterDefinition[] = Object.freeze([
  {
    url: EDGE_REQUESTS_METER,
    slug: "edge-requests",
    kind: "event",
    forms: [
      EDGE_V2_WORKER_FORM,
      EDGE_V2_QUEUE_CONSUMER_FORM,
      EDGE_V2_CRON_TRIGGER_FORM,
      EDGE_V2_ACTOR_NAMESPACE_FORM,
    ],
  },
  {
    url: COMPUTE_CPU_MS_METER,
    slug: "compute-cpu-ms",
    kind: "duration",
    forms: [EDGE_V2_WORKER_FORM, EDGE_V2_ACTOR_NAMESPACE_FORM, EDGE_V2_CONTAINER_FORM],
  },
  {
    url: CONTAINER_MILLI_VCPU_SECONDS_METER,
    slug: "container-milli-vcpu-seconds",
    kind: "duration",
    forms: [EDGE_V2_CONTAINER_FORM],
  },
  {
    url: CONTAINER_MEMORY_MIB_SECONDS_METER,
    slug: "container-memory-mib-seconds",
    kind: "duration",
    forms: [EDGE_V2_CONTAINER_FORM],
  },
  {
    url: ACTOR_ACTIVE_MIB_SECONDS_METER,
    slug: "actor-active-mib-seconds",
    kind: "duration",
    forms: [EDGE_V2_ACTOR_NAMESPACE_FORM],
  },
  {
    url: STORAGE_BYTE_SECONDS_METER,
    slug: "storage-byte-seconds",
    kind: "duration",
    forms: [
      EDGE_V2_SQLITE_DATABASE_FORM,
      EDGE_V2_KV_NAMESPACE_FORM,
      EDGE_V2_OBJECT_BUCKET_FORM,
      EDGE_V2_ACTOR_NAMESPACE_FORM,
      EDGE_V2_CONTAINER_FORM,
    ],
  },
  {
    url: STORAGE_READS_METER,
    slug: "storage-reads",
    kind: "event",
    forms: [
      EDGE_V2_SQLITE_DATABASE_FORM,
      EDGE_V2_SQLITE_MIGRATION_FORM,
      EDGE_V2_KV_NAMESPACE_FORM,
      EDGE_V2_OBJECT_BUCKET_FORM,
      EDGE_V2_QUEUE_CONSUMER_FORM,
      EDGE_V2_ACTOR_NAMESPACE_FORM,
    ],
  },
  {
    url: STORAGE_WRITES_METER,
    slug: "storage-writes",
    kind: "event",
    forms: [
      EDGE_V2_SQLITE_DATABASE_FORM,
      EDGE_V2_SQLITE_MIGRATION_FORM,
      EDGE_V2_KV_NAMESPACE_FORM,
      EDGE_V2_OBJECT_BUCKET_FORM,
      EDGE_V2_QUEUE_FORM,
      EDGE_V2_QUEUE_CONSUMER_FORM,
      EDGE_V2_ACTOR_NAMESPACE_FORM,
    ],
  },
  {
    url: EGRESS_BYTES_METER,
    slug: "egress-bytes",
    kind: "event",
    forms: [EDGE_V2_WORKER_FORM, EDGE_V2_OBJECT_BUCKET_FORM, EDGE_V2_CONTAINER_FORM],
  },
]);

export const EDGE_V2_METER_URLS: readonly EdgeV2MeterUrl[] = Object.freeze(
  EDGE_V2_METERS.map((m) => m.url),
);

const METER_BY_URL = new Map<string, EdgeV2MeterDefinition>(EDGE_V2_METERS.map((m) => [m.url, m]));

export function isEdgeV2MeterUrl(url: string): url is EdgeV2MeterUrl {
  return METER_BY_URL.has(url);
}

export function edgeV2MeterDefinition(url: string): EdgeV2MeterDefinition | undefined {
  return METER_BY_URL.get(url);
}

export interface AlignedMeterWindow {
  readonly startMs: number;
  readonly endMs: number;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly windowMs: MeterWindowMs;
}

/** Standard alignment is 1-hour UTC (`3_600_000` ms); 15m and 1m sub-buckets also partition 1h cleanly. */
export function alignMeterWindow(
  timestampMs: number,
  windowMs: MeterWindowMs = 3_600_000,
): AlignedMeterWindow {
  if (!Number.isFinite(timestampMs) || !validMeterWindowMs(windowMs)) {
    throw new RangeError("Invalid meter timestamp or windowMs");
  }
  const startMs = Math.floor(timestampMs / windowMs) * windowMs;
  const endMs = startMs + windowMs;
  return {
    startMs,
    endMs,
    periodStart: new Date(startMs).toISOString(),
    periodEnd: new Date(endMs).toISOString(),
    windowMs,
  };
}

export function assertAlignedMeterWindow(periodStart: string, periodEnd: string): MeterWindowMs {
  const start = parseTimestamp(periodStart);
  const end = parseTimestamp(periodEnd);
  if (!start || !end) throw new RangeError("Invalid meter window timestamp");
  const diff = end.ms - start.ms;
  if (!validMeterWindowMs(diff) || start.ms % diff !== 0) {
    throw new RangeError("Meter window must align to exact UTC 1m, 15m, or 1h boundaries");
  }
  return diff;
}

export const MAX_USAGE_QUANTITY = 999_999_999_999_999_999n;
const USAGE_QUANTITY_RE = /^(?:0|[1-9][0-9]{0,17})$/;

export function isValidUsageQuantity(value: string): boolean {
  return USAGE_QUANTITY_RE.test(value);
}

export function formatUsageQuantity(quantity: number | bigint): string {
  const big =
    typeof quantity === "bigint"
      ? quantity
      : BigInt(assertNonNegativeSafeInt(quantity, "quantity"));
  if (big < 0n || big > MAX_USAGE_QUANTITY) {
    throw new RangeError("UsageRecord.quantity must be an integer in 0..999999999999999999");
  }
  return big.toString(10);
}

function assertNonNegativeSafeInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`);
  }
  return value;
}

const MUTATING_OR_DDL_RE =
  /^(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|VACUUM|REINDEX|ANALYZE|ATTACH|DETACH)\b/i;

function stripSqlCommentsAndStrings(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (ch === "-" && next === "-") {
      const nl = sql.indexOf("\n", i + 2);
      if (nl === -1) break;
      out += " ";
      i = nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end === -1) break;
      out += " ";
      i = end + 2;
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += " ";
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += " ";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Returns true when the leading SQL statement keyword mutates rows or schema (DDL/DML, including CTE writes). */
export function isMutatingOrDdlSql(sql: string): boolean {
  let s = sql;
  for (;;) {
    s = s.trimStart();
    if (s.startsWith("--")) {
      const nl = s.indexOf("\n");
      if (nl === -1) return false;
      s = s.slice(nl + 1);
      continue;
    }
    if (s.startsWith("/*")) {
      const end = s.indexOf("*/");
      if (end === -1) return false;
      s = s.slice(end + 2);
      continue;
    }
    break;
  }
  if (MUTATING_OR_DDL_RE.test(s)) return true;
  if (/^WITH\b/i.test(s)) {
    return /\b(?:INSERT|UPDATE|DELETE|REPLACE)\b/i.test(stripSqlCommentsAndStrings(s));
  }
  return false;
}

/** `ceil(measuredCpuMicros / 1000)` per execution or sampling window. */
export function computeCpuMs(measuredCpuMicros: number): number {
  if (!Number.isFinite(measuredCpuMicros) || measuredCpuMicros < 0) {
    throw new RangeError("measuredCpuMicros must be non-negative");
  }
  const out = Math.ceil(measuredCpuMicros / 1000);
  return assertNonNegativeSafeInt(out === 0 ? 0 : out, "computeCpuMs");
}

/** `ceil(sum(activeMillis * round(realizedCpu * 1000)) / 1000)` where 1000 = 1 vCPU-second. */
export function containerMilliVcpuSeconds(
  instances: readonly { readonly activeMillis: number; readonly realizedCpu: number }[],
): number {
  let totalMilliVcpuMs = 0;
  for (const instance of instances) {
    if (
      !Number.isFinite(instance.activeMillis) ||
      instance.activeMillis < 0 ||
      !Number.isFinite(instance.realizedCpu) ||
      instance.realizedCpu < 0
    ) {
      throw new RangeError("Invalid container instance telemetry");
    }
    totalMilliVcpuMs += instance.activeMillis * Math.round(instance.realizedCpu * 1000);
  }
  return assertNonNegativeSafeInt(Math.ceil(totalMilliVcpuMs / 1000), "containerMilliVcpuSeconds");
}

/** `ceil(sum(activeMillis * realizedMemoryMb) / 1000)` for allocated Container memory duration. */
export function containerMemoryMiBSeconds(
  instances: readonly { readonly activeMillis: number; readonly realizedMemoryMb: number }[],
): number {
  let totalMiBMs = 0;
  for (const instance of instances) {
    if (
      !Number.isFinite(instance.activeMillis) ||
      instance.activeMillis < 0 ||
      !Number.isFinite(instance.realizedMemoryMb) ||
      instance.realizedMemoryMb < 0
    ) {
      throw new RangeError("Invalid container memory telemetry");
    }
    totalMiBMs += instance.activeMillis * instance.realizedMemoryMb;
  }
  return assertNonNegativeSafeInt(Math.ceil(totalMiBMs / 1000), "containerMemoryMiBSeconds");
}

/** `ceil(sum(activeMillis * realizedMemoryMb) / 1000)` for active non-hibernated Actor duration. */
export function actorActiveMiBSeconds(
  spans: readonly { readonly activeMillis: number; readonly realizedMemoryMb: number }[],
): number {
  let totalMiBMs = 0;
  for (const span of spans) {
    if (
      !Number.isFinite(span.activeMillis) ||
      span.activeMillis < 0 ||
      !Number.isFinite(span.realizedMemoryMb) ||
      span.realizedMemoryMb < 0
    ) {
      throw new RangeError("Invalid actor active duration telemetry");
    }
    totalMiBMs += span.activeMillis * span.realizedMemoryMb;
  }
  return assertNonNegativeSafeInt(Math.ceil(totalMiBMs / 1000), "actorActiveMiBSeconds");
}

/** KV billable unit count scaled to 4 KiB blocks (`max(1, ceil(bytes / 4096))`). */
export function kvUnits4KiB(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes < 0) {
    throw new RangeError("KV byte size must be a non-negative finite number");
  }
  return bytes <= 0 ? 1 : assertNonNegativeSafeInt(Math.ceil(bytes / 4096), "kvUnits4KiB");
}

/** Queue billable unit count scaled to 64 KiB chunks (`max(1, ceil(bytes / 65536))`). */
export function queueUnits64KiB(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes < 0) {
    throw new RangeError("Queue byte size must be a non-negative finite number");
  }
  return bytes <= 0 ? 1 : assertNonNegativeSafeInt(Math.ceil(bytes / 65536), "queueUnits64KiB");
}

/** Exact `BigInt` `ceil(averageStoredBytes * intervalMs / 1000)` bounded by `MAX_USAGE_QUANTITY`. */
export function storageByteSecondsBigInt(
  averageStoredBytes: bigint | number,
  intervalMs: bigint | number,
): bigint {
  const bytesBig =
    typeof averageStoredBytes === "bigint"
      ? averageStoredBytes
      : Number.isSafeInteger(averageStoredBytes)
        ? BigInt(averageStoredBytes)
        : null;
  const msBig =
    typeof intervalMs === "bigint"
      ? intervalMs
      : Number.isSafeInteger(intervalMs)
        ? BigInt(intervalMs)
        : null;
  if (bytesBig === null || msBig === null || bytesBig < 0n || msBig < 0n) {
    throw new RangeError("Invalid storage byte-seconds integer inputs");
  }
  const out = (bytesBig * msBig + 999n) / 1000n;
  if (out > MAX_USAGE_QUANTITY) {
    throw new RangeError("storageByteSeconds exceeds MAX_USAGE_QUANTITY");
  }
  return out;
}

/** `ceil(averageStoredBytes * intervalSeconds)` over `[periodStart, periodEnd)`. */
export function storageByteSeconds(averageStoredBytes: number, intervalMs: number): number {
  if (
    !Number.isFinite(averageStoredBytes) ||
    averageStoredBytes < 0 ||
    !Number.isFinite(intervalMs) ||
    intervalMs < 0
  ) {
    throw new RangeError("Invalid storage byte-seconds inputs");
  }
  if (Number.isSafeInteger(averageStoredBytes) && Number.isSafeInteger(intervalMs)) {
    const exact = storageByteSecondsBigInt(averageStoredBytes, intervalMs);
    if (exact > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new RangeError("storageByteSeconds exceeds Number.MAX_SAFE_INTEGER");
    }
    return Number(exact);
  }
  return assertNonNegativeSafeInt(
    Math.ceil((averageStoredBytes * intervalMs) / 1000),
    "storageByteSeconds",
  );
}

export interface MeterSplitPart {
  readonly startMs: number;
  readonly endMs: number;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly quantity: number;
}

/**
 * Splits event-count meters (`edge-requests`, `storage-reads`, `storage-writes`, `egress-bytes`) across
 * boundary timestamps `cutsMs` strictly by event timestamp (`< T` vs `>= T`).
 */
export function splitEventMeter(
  events: readonly { readonly atMs: number; readonly quantity: number }[],
  windowStartMs: number,
  windowEndMs: number,
  cutsMs: readonly number[],
): MeterSplitPart[] {
  if (
    !Number.isSafeInteger(windowStartMs) ||
    !Number.isSafeInteger(windowEndMs) ||
    windowEndMs <= windowStartMs
  ) {
    throw new RangeError("Invalid event meter window");
  }
  const boundaries = [
    windowStartMs,
    ...[...new Set(cutsMs.filter((t) => t > windowStartMs && t < windowEndMs))].sort(
      (a, b) => a - b,
    ),
    windowEndMs,
  ];
  const sums = new Array<number>(boundaries.length - 1).fill(0);
  for (const event of events) {
    assertNonNegativeSafeInt(event.quantity, "event.quantity");
    if (event.atMs < windowStartMs || event.atMs >= windowEndMs) {
      throw new RangeError("Event timestamp lies outside meter window");
    }
    let idx = boundaries.length - 2;
    for (let i = 0; i < boundaries.length - 1; i += 1) {
      const lo = boundaries[i]!;
      const hi = boundaries[i + 1]!;
      if (event.atMs >= lo && event.atMs < hi) {
        idx = i;
        break;
      }
    }
    sums[idx] = assertNonNegativeSafeInt((sums[idx] ?? 0) + event.quantity, "part quantity");
  }
  return sums.map((quantity, i) => ({
    startMs: boundaries[i]!,
    endMs: boundaries[i + 1]!,
    periodStart: new Date(boundaries[i]!).toISOString(),
    periodEnd: new Date(boundaries[i + 1]!).toISOString(),
    quantity,
  }));
}

export interface MeterSplitQuantityPart {
  readonly startMs: number;
  readonly endMs: number;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly quantity: string;
}

/**
 * Exact Hamilton largest-remainder integer allocation over active sub-intervals
 * (`totalMs = sum(activePartMs)`). Supports full 18-digit `UsageRecord.quantity`
 * (`0..999999999999999999`), guarantees every part is >= 0 even when `0 < Q < k`,
 * and guarantees exact sum === `totalQuantity`. Ties in remainder break by longest
 * interval duration first, then earliest index.
 */
export function splitProportionalUsageQuantity(
  totalQuantity: bigint,
  intervals: readonly { readonly startMs: number; readonly endMs: number }[],
): MeterSplitQuantityPart[] {
  if (totalQuantity < 0n || totalQuantity > MAX_USAGE_QUANTITY) {
    throw new RangeError("totalQuantity must be in 0..999999999999999999");
  }
  if (intervals.length === 0) {
    if (totalQuantity !== 0n) {
      throw new RangeError("Cannot allocate non-zero quantity to 0 intervals");
    }
    return [];
  }
  const durations = intervals.map((iv) => {
    if (
      !Number.isSafeInteger(iv.startMs) ||
      !Number.isSafeInteger(iv.endMs) ||
      iv.endMs < iv.startMs
    ) {
      throw new RangeError("Invalid split interval");
    }
    return BigInt(iv.endMs - iv.startMs);
  });
  const activeIndices: number[] = [];
  let totalActiveMs = 0n;
  for (let i = 0; i < durations.length; i += 1) {
    const dur = durations[i]!;
    if (dur > 0n) {
      activeIndices.push(i);
      totalActiveMs += dur;
    }
  }
  const quantities = new Array<bigint>(intervals.length).fill(0n);
  if (totalQuantity > 0n) {
    if (activeIndices.length === 0 || totalActiveMs <= 0n) {
      throw new RangeError("Cannot allocate non-zero quantity with zero active duration");
    }
    const remainders: Array<{ readonly idx: number; readonly rem: bigint }> = [];
    let allocated = 0n;
    for (const idx of activeIndices) {
      const numerator = totalQuantity * durations[idx]!;
      const floorShare = numerator / totalActiveMs;
      const rem = numerator % totalActiveMs;
      quantities[idx] = floorShare;
      allocated += floorShare;
      remainders.push({ idx, rem });
    }
    const leftover = Number(totalQuantity - allocated);
    remainders.sort((a, b) => {
      if (b.rem !== a.rem) return b.rem > a.rem ? 1 : -1;
      const durA = durations[a.idx]!;
      const durB = durations[b.idx]!;
      if (durB !== durA) return durB > durA ? 1 : -1;
      const startA = intervals[a.idx]!.startMs;
      const startB = intervals[b.idx]!.startMs;
      if (startA !== startB) return startA - startB;
      return a.idx - b.idx;
    });
    for (let i = 0; i < leftover; i += 1) {
      const targetIdx = remainders[i]!.idx;
      quantities[targetIdx] = quantities[targetIdx]! + 1n;
    }
  }
  return intervals.map((iv, i) => ({
    startMs: iv.startMs,
    endMs: iv.endMs,
    periodStart: new Date(iv.startMs).toISOString(),
    periodEnd: new Date(iv.endMs).toISOString(),
    quantity: formatUsageQuantity(quantities[i]!),
  }));
}

/**
 * Splits duration/storage-integral meters (`compute-cpu-ms`, `container-milli-vcpu-seconds`,
 * `container-memory-mib-seconds`, `actor-active-mib-seconds`, `storage-byte-seconds`) using exact Hamilton largest-remainder integer allocation over
 * active sub-intervals whose parts are always non-negative and sum strictly to `totalQuantity`.
 */
export function splitProportionalMeter(
  totalQuantity: number,
  intervals: readonly { readonly startMs: number; readonly endMs: number }[],
): MeterSplitPart[] {
  assertNonNegativeSafeInt(totalQuantity, "totalQuantity");
  return splitProportionalUsageQuantity(BigInt(totalQuantity), intervals).map((part) => ({
    startMs: part.startMs,
    endMs: part.endMs,
    periodStart: part.periodStart,
    periodEnd: part.periodEnd,
    quantity: Number(part.quantity),
  }));
}

export interface EdgeMeterReading {
  readonly organization: string;
  readonly resourceUid: string;
  readonly meter: EdgeV2MeterUrl;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly quantity: number;
}

/** In-memory accumulator for recording and draining aligned Edge v2 Meter buckets. */
export class EdgeV2MeterCollector {
  private readonly buckets = new Map<string, EdgeMeterReading>();
  private readonly windowMs: MeterWindowMs;

  constructor(windowMs: MeterWindowMs = 3_600_000) {
    if (!validMeterWindowMs(windowMs)) throw new RangeError("Invalid meter windowMs");
    this.windowMs = windowMs;
  }

  record(
    organization: string,
    resourceUid: string,
    meter: EdgeV2MeterUrl,
    quantity: number,
    atMs: number,
  ): void {
    assertNonNegativeSafeInt(quantity, "quantity");
    if (quantity === 0) return;
    const window = alignMeterWindow(atMs, this.windowMs);
    const key = `${organization}\0${resourceUid}\0${meter}\0${window.periodStart}`;
    const existing = this.buckets.get(key);
    if (existing) {
      this.buckets.set(key, {
        ...existing,
        quantity: assertNonNegativeSafeInt(existing.quantity + quantity, "accumulated quantity"),
      });
    } else {
      this.buckets.set(key, {
        organization,
        resourceUid,
        meter,
        periodStart: window.periodStart,
        periodEnd: window.periodEnd,
        quantity,
      });
    }
  }

  snapshot(): EdgeMeterReading[] {
    return [...this.buckets.values()].sort(
      (a, b) =>
        a.periodStart.localeCompare(b.periodStart) ||
        a.organization.localeCompare(b.organization) ||
        a.resourceUid.localeCompare(b.resourceUid) ||
        a.meter.localeCompare(b.meter),
    );
  }

  drainClosed(nowMs: number): EdgeMeterReading[] {
    const drained: EdgeMeterReading[] = [];
    for (const [key, reading] of this.buckets) {
      if (Date.parse(reading.periodEnd) <= nowMs) {
        drained.push(reading);
        this.buckets.delete(key);
      }
    }
    return drained.sort(
      (a, b) =>
        a.periodStart.localeCompare(b.periodStart) ||
        a.organization.localeCompare(b.organization) ||
        a.resourceUid.localeCompare(b.resourceUid) ||
        a.meter.localeCompare(b.meter),
    );
  }
}
