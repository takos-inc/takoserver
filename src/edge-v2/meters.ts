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
  EDGE_V2_WORKER_FORM,
} from "./catalog.ts";

const METER_BASE = "https://edge.forms.takoform.com/meters/";
const METER_V2 = "/2.0.0";

export const EDGE_REQUESTS_METER = `${METER_BASE}edge-requests${METER_V2}`;
export const COMPUTE_CPU_MS_METER = `${METER_BASE}compute-cpu-ms${METER_V2}`;
export const CONTAINER_MILLI_VCPU_SECONDS_METER = `${METER_BASE}container-milli-vcpu-seconds${METER_V2}`;
export const STORAGE_BYTE_SECONDS_METER = `${METER_BASE}storage-byte-seconds${METER_V2}`;
export const STORAGE_OPERATIONS_METER = `${METER_BASE}storage-operations${METER_V2}`;
export const EGRESS_BYTES_METER = `${METER_BASE}egress-bytes${METER_V2}`;

export type EdgeV2MeterUrl =
  | typeof EDGE_REQUESTS_METER
  | typeof COMPUTE_CPU_MS_METER
  | typeof CONTAINER_MILLI_VCPU_SECONDS_METER
  | typeof STORAGE_BYTE_SECONDS_METER
  | typeof STORAGE_OPERATIONS_METER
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
    url: STORAGE_OPERATIONS_METER,
    slug: "storage-operations",
    kind: "event",
    forms: [
      EDGE_V2_SQLITE_DATABASE_FORM,
      EDGE_V2_KV_NAMESPACE_FORM,
      EDGE_V2_OBJECT_BUCKET_FORM,
      EDGE_V2_QUEUE_FORM,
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

function assertNonNegativeSafeInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`);
  }
  return value;
}

/** `ceil(measuredCpuMicros / 1000)` per execution or sampling window. */
export function computeCpuMs(measuredCpuMicros: number): number {
  if (!Number.isFinite(measuredCpuMicros) || measuredCpuMicros < 0) {
    throw new RangeError("measuredCpuMicros must be non-negative");
  }
  return assertNonNegativeSafeInt(Math.ceil(measuredCpuMicros / 1000), "computeCpuMs");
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
 * Splits event-count meters (`edge-requests`, `storage-operations`, `egress-bytes`) across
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

/**
 * Splits duration/storage-integral meters (`compute-cpu-ms`, `container-milli-vcpu-seconds`,
 * `storage-byte-seconds`) using exact non-zero-preserving time-proportional integer allocation
 * whose parts sum strictly to `totalQuantity`.
 */
export function splitProportionalMeter(
  totalQuantity: number,
  intervals: readonly { readonly startMs: number; readonly endMs: number }[],
): MeterSplitPart[] {
  assertNonNegativeSafeInt(totalQuantity, "totalQuantity");
  if (intervals.length === 0) {
    if (totalQuantity !== 0)
      throw new RangeError("Cannot allocate non-zero quantity to 0 intervals");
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
    return iv.endMs - iv.startMs;
  });
  const activeIndices: number[] = [];
  let totalActiveMs = 0;
  for (let i = 0; i < durations.length; i += 1) {
    const dur = durations[i]!;
    if (dur > 0) {
      activeIndices.push(i);
      totalActiveMs += dur;
    }
  }
  const quantities = new Array<number>(intervals.length).fill(0);
  if (totalQuantity > 0) {
    if (activeIndices.length === 0 || totalActiveMs <= 0) {
      throw new RangeError("Cannot allocate non-zero quantity with zero active duration");
    }
    if (totalQuantity < activeIndices.length) {
      // Assign 1 to the `totalQuantity` longest active sub-intervals (ties broken by last index)
      // so parts are non-negative integers summing exactly to totalQuantity.
      const ranked = [...activeIndices].sort((a, b) => durations[b]! - durations[a]! || b - a);
      for (let i = 0; i < totalQuantity; i += 1) {
        quantities[ranked[i]!] = 1;
      }
    } else {
      let sum = 0;
      for (const idx of activeIndices) {
        const floorShare = Math.floor((totalQuantity * durations[idx]!) / totalActiveMs);
        const share = floorShare === 0 ? 1 : floorShare;
        quantities[idx] = share;
        sum += share;
      }
      // If non-zero floor bumps caused sum > totalQuantity, trim surplus from parts > 1.
      if (sum > totalQuantity) {
        const reducible = [...activeIndices].sort(
          (a, b) => quantities[b]! - quantities[a]! || a - b,
        );
        for (const idx of reducible) {
          while (sum > totalQuantity && quantities[idx]! > 1) {
            quantities[idx] = quantities[idx]! - 1;
            sum -= 1;
          }
          if (sum === totalQuantity) break;
        }
      }
      // Place any remaining units on the final active sub-interval.
      const lastActive = activeIndices[activeIndices.length - 1]!;
      quantities[lastActive] = quantities[lastActive]! + (totalQuantity - sum);
    }
  }
  return intervals.map((iv, i) => ({
    startMs: iv.startMs,
    endMs: iv.endMs,
    periodStart: new Date(iv.startMs).toISOString(),
    periodEnd: new Date(iv.endMs).toISOString(),
    quantity: quantities[i]!,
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
