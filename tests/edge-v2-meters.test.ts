import { describe, expect, test } from "bun:test";
import {
  ACTOR_ACTIVE_MIB_SECONDS_METER,
  actorActiveMiBSeconds,
  alignMeterWindow,
  assertAlignedMeterWindow,
  COMPUTE_CPU_MS_METER,
  CONTAINER_MEMORY_MIB_SECONDS_METER,
  CONTAINER_MILLI_VCPU_SECONDS_METER,
  computeCpuMs,
  containerMemoryMiBSeconds,
  containerMilliVcpuSeconds,
  EDGE_REQUESTS_METER,
  EDGE_V2_METER_URLS,
  EDGE_V2_METERS,
  EdgeV2MeterCollector,
  EGRESS_BYTES_METER,
  formatUsageQuantity,
  isEdgeV2MeterUrl,
  isMutatingOrDdlSql,
  isValidUsageQuantity,
  kvUnits4KiB,
  MAX_USAGE_QUANTITY,
  queueUnits64KiB,
  STORAGE_BYTE_SECONDS_METER,
  STORAGE_READS_METER,
  STORAGE_WRITES_METER,
  splitEventMeter,
  splitProportionalMeter,
  splitProportionalUsageQuantity,
  storageByteSeconds,
  storageByteSecondsBigInt,
} from "../src/edge-v2/index.ts";

describe("Edge Forms 2.0.0 Meters", () => {
  test("defines exactly 9 normative Meter URLs without trailing slashes", () => {
    expect(EDGE_V2_METERS).toHaveLength(9);
    expect(EDGE_V2_METER_URLS).toEqual([
      "https://edge.forms.takoform.com/meters/edge-requests/2.0.0",
      "https://edge.forms.takoform.com/meters/compute-cpu-ms/2.0.0",
      "https://edge.forms.takoform.com/meters/container-milli-vcpu-seconds/2.0.0",
      "https://edge.forms.takoform.com/meters/container-memory-mib-seconds/2.0.0",
      "https://edge.forms.takoform.com/meters/actor-active-mib-seconds/2.0.0",
      "https://edge.forms.takoform.com/meters/storage-byte-seconds/2.0.0",
      "https://edge.forms.takoform.com/meters/storage-reads/2.0.0",
      "https://edge.forms.takoform.com/meters/storage-writes/2.0.0",
      "https://edge.forms.takoform.com/meters/egress-bytes/2.0.0",
    ]);
    for (const url of EDGE_V2_METER_URLS) {
      expect(isEdgeV2MeterUrl(url)).toBe(true);
      expect(url.endsWith("/")).toBe(false);
    }
  });

  test("aligns 1h, 15m, and 1m UTC windows strictly", () => {
    const ts = Date.UTC(2026, 11, 22, 14, 23, 45, 500);
    const hour = alignMeterWindow(ts);
    expect(hour.periodStart).toBe("2026-12-22T14:00:00.000Z");
    expect(hour.periodEnd).toBe("2026-12-22T15:00:00.000Z");
    expect(assertAlignedMeterWindow(hour.periodStart, hour.periodEnd)).toBe(3_600_000);

    const quarter = alignMeterWindow(ts, 900_000);
    expect(quarter.periodStart).toBe("2026-12-22T14:15:00.000Z");
    expect(quarter.periodEnd).toBe("2026-12-22T14:30:00.000Z");
    expect(assertAlignedMeterWindow(quarter.periodStart, quarter.periodEnd)).toBe(900_000);

    const minute = alignMeterWindow(ts, 60_000);
    expect(minute.periodStart).toBe("2026-12-22T14:23:00.000Z");
    expect(minute.periodEnd).toBe("2026-12-22T14:24:00.000Z");
    expect(assertAlignedMeterWindow(minute.periodStart, minute.periodEnd)).toBe(60_000);

    expect(() =>
      assertAlignedMeterWindow("2026-12-22T14:05:00.000Z", "2026-12-22T15:05:00.000Z"),
    ).toThrow(RangeError);
  });

  test("calculates CPU ms, container milli-vCPU-seconds, and storage byte-seconds", () => {
    expect(computeCpuMs(0)).toBe(0);
    expect(computeCpuMs(1)).toBe(1);
    expect(computeCpuMs(1000)).toBe(1);
    expect(computeCpuMs(1001)).toBe(2);

    expect(containerMilliVcpuSeconds([])).toBe(0);
    expect(
      containerMilliVcpuSeconds([
        { activeMillis: 1000, realizedCpu: 0.25 },
        { activeMillis: 2000, realizedCpu: 0.5 },
      ]),
    ).toBe(1250);
    expect(containerMilliVcpuSeconds([{ activeMillis: 1, realizedCpu: 0.25 }])).toBe(1);

    expect(storageByteSeconds(0, 3_600_000)).toBe(0);
    expect(storageByteSeconds(1024, 3_600_000)).toBe(3_686_400);
    expect(storageByteSeconds(1, 500)).toBe(1);

    expect(containerMemoryMiBSeconds([{ activeMillis: 2500, realizedMemoryMb: 512 }])).toBe(1280);
    expect(actorActiveMiBSeconds([{ activeMillis: 1500, realizedMemoryMb: 128 }])).toBe(192);
    expect(kvUnits4KiB(0)).toBe(1);
    expect(kvUnits4KiB(4096)).toBe(1);
    expect(kvUnits4KiB(12_288)).toBe(3);
    expect(queueUnits64KiB(0)).toBe(1);
    expect(queueUnits64KiB(65_536)).toBe(1);
    expect(queueUnits64KiB(130 * 1024)).toBe(3);
  });

  test("splits event meters strictly by < T vs >= T boundary", () => {
    const start = Date.UTC(2026, 11, 22, 14, 0, 0);
    const cut = Date.UTC(2026, 11, 22, 14, 30, 0);
    const end = Date.UTC(2026, 11, 22, 15, 0, 0);
    const parts = splitEventMeter(
      [
        { atMs: start, quantity: 3 },
        { atMs: cut - 1, quantity: 2 },
        { atMs: cut, quantity: 7 },
        { atMs: end - 1, quantity: 5 },
      ],
      start,
      end,
      [cut],
    );
    expect(parts.map((p) => p.quantity)).toEqual([5, 12]);
  });

  test("splits duration meters with exact Hamilton largest-remainder allocation and 18-digit UsageRecord.quantity", () => {
    const t0 = Date.UTC(2026, 11, 22, 14, 0, 0);
    // Tiny active tail (1 ms) with Q=10 allocates [10, 0] via exact largest remainder
    const parts = splitProportionalMeter(10, [
      { startMs: t0, endMs: t0 + 3_599_999 },
      { startMs: t0 + 3_599_999, endMs: t0 + 3_600_000 },
    ]);
    expect(parts.map((p) => p.quantity)).toEqual([10, 0]);
    expect(parts.reduce((acc, p) => acc + p.quantity, 0)).toBe(10);

    // Zero-duration interval gets 0; equal remainders break ties by earliest active index
    const three = splitProportionalMeter(10, [
      { startMs: t0, endMs: t0 + 1000 },
      { startMs: t0 + 1000, endMs: t0 + 1000 },
      { startMs: t0 + 1000, endMs: t0 + 2000 },
      { startMs: t0 + 2000, endMs: t0 + 3000 },
    ]);
    expect(three.map((p) => p.quantity)).toEqual([4, 0, 3, 3]);
    expect(three.reduce((acc, p) => acc + p.quantity, 0)).toBe(10);

    // Edge case: Q = 1 across k = 3 equal active intervals -> [1, 0, 0] (never negative!)
    const oneOfThree = splitProportionalMeter(1, [
      { startMs: t0, endMs: t0 + 1000 },
      { startMs: t0 + 1000, endMs: t0 + 2000 },
      { startMs: t0 + 2000, endMs: t0 + 3000 },
    ]);
    expect(oneOfThree.map((p) => p.quantity)).toEqual([1, 0, 0]);
    expect(oneOfThree.every((p) => p.quantity >= 0)).toBe(true);

    // Edge case: Q = 1 across unequal intervals -> largest remainder wins ([0, 1])
    const tiny = splitProportionalMeter(1, [
      { startMs: t0, endMs: t0 + 1000 },
      { startMs: t0 + 1000, endMs: t0 + 3000 },
    ]);
    expect(tiny.map((p) => p.quantity)).toEqual([0, 1]);

    // Edge Meters 2.0.0 §1.2 tie-break: equal remainders break by longest duration first, then earliest index
    // Q=2, durations [100, 300] => numerators [200, 600] / 400 => floors [0, 1], remainders [200, 200] -> ["0", "2"]
    const longestTie = splitProportionalUsageQuantity(2n, [
      { startMs: t0, endMs: t0 + 100 },
      { startMs: t0 + 100, endMs: t0 + 400 },
    ]);
    expect(longestTie.map((p) => p.quantity)).toEqual(["0", "2"]);

    // Full 18-digit UsageRecord.quantity (0..999999999999999999) exact Hamilton split
    expect(isValidUsageQuantity("0")).toBe(true);
    expect(isValidUsageQuantity("999999999999999999")).toBe(true);
    expect(isValidUsageQuantity("1000000000000000000")).toBe(false);
    expect(isValidUsageQuantity("01")).toBe(false);
    expect(formatUsageQuantity(MAX_USAGE_QUANTITY)).toBe("999999999999999999");
    expect(() => formatUsageQuantity(MAX_USAGE_QUANTITY + 1n)).toThrow(RangeError);
    expect(() => formatUsageQuantity(-1n)).toThrow(RangeError);

    const maxSplit = splitProportionalUsageQuantity(MAX_USAGE_QUANTITY, [
      { startMs: t0, endMs: t0 + 1_200_000 },
      { startMs: t0 + 1_200_000, endMs: t0 + 2_400_000 },
      { startMs: t0 + 2_400_000, endMs: t0 + 3_600_000 },
    ]);
    expect(maxSplit.map((p) => p.quantity)).toEqual([
      "333333333333333333",
      "333333333333333333",
      "333333333333333333",
    ]);
    expect(maxSplit.reduce((acc, p) => acc + BigInt(p.quantity), 0n)).toBe(MAX_USAGE_QUANTITY);
  });

  test("collects and drains closed UTC buckets across all 9 Meters", () => {
    const collector = new EdgeV2MeterCollector(3_600_000);
    const t1 = Date.UTC(2026, 11, 22, 14, 10, 0);
    const t2 = Date.UTC(2026, 11, 22, 15, 5, 0);
    collector.record("org-1", "res_w", EDGE_REQUESTS_METER, 4, t1);
    collector.record("org-1", "res_w", EDGE_REQUESTS_METER, 6, t1 + 1000);
    collector.record("org-1", "res_w", COMPUTE_CPU_MS_METER, 12, t1);
    collector.record("org-1", "res_c", CONTAINER_MILLI_VCPU_SECONDS_METER, 500, t1);
    collector.record("org-1", "res_c", CONTAINER_MEMORY_MIB_SECONDS_METER, 512, t1);
    collector.record("org-1", "res_a", ACTOR_ACTIVE_MIB_SECONDS_METER, 128, t1);
    collector.record("org-1", "res_db", STORAGE_BYTE_SECONDS_METER, 4096, t1);
    collector.record("org-1", "res_db", STORAGE_READS_METER, 2, t1);
    collector.record("org-1", "res_db", STORAGE_WRITES_METER, 3, t1);
    collector.record("org-1", "res_w", EGRESS_BYTES_METER, 2048, t2);

    const drained = collector.drainClosed(Date.UTC(2026, 11, 22, 15, 0, 0));
    expect(drained).toHaveLength(8);
    expect(drained.find((r) => r.meter === EDGE_REQUESTS_METER)?.quantity).toBe(10);
    expect(collector.snapshot()).toHaveLength(1);
    expect(collector.snapshot()[0]?.meter).toBe(EGRESS_BYTES_METER);
  });

  test("preserves exact BigInt storageByteSeconds precision, normalizes -0, classifies DDL/DML SQL, and breaks ties chronologically", () => {
    expect(storageByteSeconds(3_000_000_001, 3_600_001)).toBe(10_800_003_003_601);
    expect(storageByteSecondsBigInt(2_502_000_000_000n, 3_600_000n)).toBe(9_007_200_000_000_000n);
    expect(() => storageByteSeconds(2_502_000_000_000, 3_600_000)).toThrow(RangeError);
    expect(Object.is(computeCpuMs(-0), 0)).toBe(true);

    expect(isMutatingOrDdlSql("/* lead */ -- c\nCREATE TABLE t (id INT)")).toBe(true);
    expect(isMutatingOrDdlSql("  UPDATE t SET x = 1 WHERE id = 999")).toBe(true);
    expect(isMutatingOrDdlSql("SELECT * FROM t")).toBe(false);
    expect(isMutatingOrDdlSql("WITH c AS (SELECT 1) INSERT INTO t VALUES (1)")).toBe(true);
    expect(isMutatingOrDdlSql("WITH c AS (SELECT 'INSERT' AS s) SELECT * FROM c")).toBe(false);
    expect(isMutatingOrDdlSql('WITH "INSERT" AS (SELECT 1) SELECT * FROM "INSERT"')).toBe(false);
    expect(isMutatingOrDdlSql('WITH "t""x" AS (SELECT 1) DELETE FROM t')).toBe(true);

    // Unsorted intervals with equal remainders must allocate leftover to earliest startMs.
    const t0 = Date.UTC(2026, 11, 22, 10, 0, 0);
    const t1 = t0 + 60_000;
    const t2 = t1 + 60_000;
    const split = splitProportionalUsageQuantity(1n, [
      { startMs: t1, endMs: t2 },
      { startMs: t0, endMs: t1 },
    ]);
    expect(split[0]!.quantity).toBe("0");
    expect(split[1]!.quantity).toBe("1");
  });
});
