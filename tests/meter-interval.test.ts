import { expect, test } from "bun:test";
import { RuntimeMeterAllocator, type RuntimeGrantRequest } from "../src/billing/allocation.ts";
import { BillingLedger } from "../src/billing/ledger.ts";
import type { Authorize, Principal } from "../src/core/access.ts";
import { Settlement } from "../src/settlement/domain.ts";
import {
  type Binding,
  MAX_METER_WINDOW_MS,
  METER_WINDOW_MS,
  type MeterWindowMs,
  meterInterval,
  validMeterWindowMs,
} from "../src/settlement/interval.ts";
import type { Allowance, Offering, PaymentMethod } from "../src/settlement/model.ts";
import { get, put } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const offering = { id: "worker-offer", revision: "r1" };
const allowanceId = "alw_interval_1";
const resourceUid = "res_interval_1";

async function seedStore(options?: {
  segmentAt?: string;
  segmentEnd?: string;
  stoppedAt?: string | null;
  windowExpiresAt?: string | null;
  deleteIntervals?: { start: string; end: string | null }[];
  stops?: { key: string; start: string; end: string | null }[];
}) {
  const store = memoryStore();
  const allowance: Allowance = {
    id: allowanceId,
    asset: "USD",
    method: "card",
    billingModel: "postpaid",
    clientReference: null,
    status: options?.stoppedAt ? "closing" : "active",
    maxAmount: "100.00000000",
    chargedAmount: "0.00000000",
    heldAmount: "0.00000000",
    availableAmount: "100.00000000",
    billedAmount: "0.00000000",
    windowSeconds: null,
    windowStartedAt: "2026-12-22T00:00:00.000Z",
    windowExpiresAt: options?.windowExpiresAt ?? null,
    stoppedAt: options?.stoppedAt ?? null,
    nextAction: null,
    receiptUrl: null,
    failureMessage: null,
    settlement: null,
    createdAt: "2026-12-22T00:00:00.000Z",
  };
  const binding: Binding = {
    current: {
      offering,
      allowanceId,
      exitGraceSeconds: 3600,
      paused: false,
      exitDeadline: null,
    },
    segments: [
      {
        at: options?.segmentAt ?? "2026-12-22T12:00:00.000Z",
        ...(options?.segmentEnd ? { end: options.segmentEnd } : {}),
        allowanceId,
        offering,
      },
    ],
    deleteAt: null,
    deleteIntervals: options?.deleteIntervals ?? [],
    firstConfirmedAt: "2026-12-22T12:00:00.000Z",
  };
  await store.transact("org_1", function* () {
    yield* put("allowance", allowanceId, allowance);
    yield* put("settlement_binding", resourceUid, binding);
    for (const s of options?.stops ?? []) {
      yield* put("settlement_stop", `${allowanceId}:${s.key}`, { start: s.start, end: s.end });
    }
  });
  return store;
}

async function allocatorFixture() {
  const anchor = "2026-12-22T11:59:00.000Z";
  const method = "https://example.test/postpaid/1.0.0";
  const form = "https://example.test/form/1.0.0";
  const meter = "https://example.test/meter/1.0.0";
  const ref = { id: "paid", revision: "r1" };
  const offer: Offering = {
    ...ref,
    form,
    pricing: "metered",
    asset: "USD",
    taxMode: "inclusive",
    billingPrecision: 6,
    components: [
      { id: "requests", kind: "metered", meter, unitQuantity: "1", unitPrice: "0.000001" },
    ],
    exitGraceSeconds: 86400,
    acceptedMethods: [method],
    termsUrl: "https://example.test/terms",
  };
  const payment: PaymentMethod = {
    method,
    asset: "USD",
    billingModel: "postpaid",
    minAmount: "0",
    maxAmount: "100",
    supportsStanding: true,
    maxWindowSeconds: 86400,
    supportsTopUp: true,
    refundPolicy: "none",
    autonomous: true,
  };
  const principal: Principal = { organization: "org", actor: "owner", sessionId: null };
  const authorize: Authorize = function* () {
    yield* get("test-grants", "current");
    return { write: true, billing: true };
  };
  const store = memoryStore();
  const settlement = new Settlement({
    offerings: [offer],
    active: [ref],
    methods: [payment],
    taxMode: "inclusive",
    reconcileLimitSeconds: 60,
    usageDelayLimitSeconds: 60,
  });
  const ledger = new BillingLedger(store, authorize);
  await ledger.consent(principal, "org", "consent_1", {
    currency: "USD",
    taxMode: "inclusive",
    minimumMicros: 1,
    maximumMicros: 10_000_000,
    priceVersion: "mock_1",
    paymentMethodId: "postpaid_1",
  });
  await ledger.start(principal, "org", "start_1", "runtime", anchor);
  await store.transact("org", () =>
    settlement.open(
      true,
      "open_key_12345678",
      "digest",
      "alw_1",
      { method, asset: "USD", maxAmount: "10" },
      anchor,
      true,
    ),
  );
  const prepared = await store.transact("org", () =>
    settlement.preflight(
      "org",
      form,
      { offering: ref, allowanceId: "alw_1" },
      null,
      "create",
      false,
      anchor,
    ),
  );
  await store.transact("org", () =>
    settlement.acceptBinding(
      "res_1",
      prepared.settlement,
      anchor,
      prepared.holdAmount,
      "create_1",
      "create",
    ),
  );
  await store.transact("org", () =>
    put("resource", "res_1", {
      resource: { uid: "res_1", createdAt: anchor, confirmed: { generation: 1, spec: {} } },
    }),
  );
  const allocator = new RuntimeMeterAllocator(store, ledger, settlement, "mock_1", () => "app_1");
  return { store, settlement, ledger, allocator, principal, ref };
}

test("validMeterWindowMs accepts only the closed set 60_000 | 900_000 | 3_600_000", () => {
  expect(METER_WINDOW_MS).toEqual([60_000, 900_000, 3_600_000]);
  expect(MAX_METER_WINDOW_MS).toBe(3_600_000);
  for (const ok of [60_000, 900_000, 3_600_000]) {
    expect(validMeterWindowMs(ok)).toBe(true);
  }
  for (const bad of [
    0,
    -60_000,
    30_000,
    120_000,
    300_000,
    1_800_000,
    7_200_000,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    "60000",
    "900000",
    null,
    undefined,
  ]) {
    expect(validMeterWindowMs(bad)).toBe(false);
  }
});

test("meterInterval aligns 1m (default), 15m, and 60m UTC windows and supports on-demand starts", async () => {
  const store = await seedStore();
  const baseReq = {
    resourceUid,
    allowanceId,
    offering,
    periodStart: "2026-12-22T12:15:00.000Z",
    reservedAt: "2026-12-22T12:14:50.000Z",
  };

  // Default 60_000 (1m) pre-funded
  expect(await store.transact("org_1", () => meterInterval(baseReq))).toEqual({
    start: "2026-12-22T12:15:00.000Z",
    end: "2026-12-22T12:16:00.000Z",
  });

  // Explicit 900_000 (15m) pre-funded
  expect(await store.transact("org_1", () => meterInterval(baseReq, 900_000))).toEqual({
    start: "2026-12-22T12:15:00.000Z",
    end: "2026-12-22T12:30:00.000Z",
  });

  // Explicit 3_600_000 (60m) pre-funded before hour boundary -> full UTC hour
  expect(
    await store.transact("org_1", () =>
      meterInterval(
        {
          resourceUid,
          allowanceId,
          offering,
          periodStart: "2026-12-22T12:00:00.000Z",
          reservedAt: "2026-12-22T11:59:50.000Z",
        },
        3_600_000,
      ),
    ),
  ).toEqual({
    start: "2026-12-22T12:00:00.000Z",
    end: "2026-12-22T13:00:00.000Z",
  });

  // On-demand mid-hour start (reservedAt === periodStart) -> exact remaining hour
  expect(
    await store.transact("org_1", () =>
      meterInterval(
        {
          resourceUid,
          allowanceId,
          offering,
          periodStart: "2026-12-22T12:14:50.000Z",
          reservedAt: "2026-12-22T12:14:50.000Z",
        },
        3_600_000,
      ),
    ),
  ).toEqual({
    start: "2026-12-22T12:14:50.000Z",
    end: "2026-12-22T13:00:00.000Z",
  });

  // Arbitrary mid-bucket start after reservedAt still mismatches periodStart
  expect(await store.transact("org_1", () => meterInterval(baseReq, 3_600_000))).toEqual({
    start: "2026-12-22T12:14:50.000Z",
    end: "2026-12-22T13:00:00.000Z",
  });

  // Invalid windowMs fails closed with invalid-spec Problem
  for (const bad of [0, -1, 30_000, 120_000, 300_000, 7_200_000, Number.NaN, "900000", null]) {
    await expect(
      store.transact("org_1", () => meterInterval(baseReq, bad as MeterWindowMs)),
    ).rejects.toThrow();
  }
});

test("meterInterval clamps 15m and 60m windows against segment bounds, stops, expirations, and deletions", async () => {
  const store = await seedStore({
    segmentAt: "2026-12-22T12:03:00.000Z",
    stoppedAt: "2026-12-22T12:11:30.000Z",
    windowExpiresAt: "2026-12-22T12:45:00.000Z",
    deleteIntervals: [{ start: "2026-12-22T12:20:00.000Z", end: null }],
    stops: [{ key: "s1", start: "2026-12-22T12:09:00.000Z", end: null }],
  });

  // 15m window: start clamped to segmentAt (12:03), end clamped to earliest stop (12:09)
  expect(
    await store.transact("org_1", () =>
      meterInterval(
        {
          resourceUid,
          allowanceId,
          offering,
          periodStart: "2026-12-22T12:03:00.000Z",
          reservedAt: "2026-12-22T12:03:00.000Z",
        },
        900_000,
      ),
    ),
  ).toEqual({
    start: "2026-12-22T12:03:00.000Z",
    end: "2026-12-22T12:09:00.000Z",
  });

  // 60m window stopped BEFORE periodStart -> end <= periodStart (unstarted hold releasable)
  expect(
    await store.transact("org_1", () =>
      meterInterval(
        {
          resourceUid,
          allowanceId,
          offering,
          periodStart: "2026-12-22T12:30:00.000Z",
          reservedAt: "2026-12-22T12:05:00.000Z",
        },
        3_600_000,
      ),
    ),
  ).toEqual({
    start: "2026-12-22T12:05:00.000Z",
    end: "2026-12-22T12:09:00.000Z",
  });
});

test("RuntimeMeterAllocator and Settlement reserve, prevent cross-size overlaps, replay-check, and settle 15m/60m windows", async () => {
  const { allocator, principal, ref, store, settlement } = await allocatorFixture();
  const makeReq = (
    id: string,
    periodStart: string,
    periodEnd: string,
    reservedAt: string,
  ): RuntimeGrantRequest => ({
    id,
    resourceUid: "res_1",
    allowanceId: "alw_1",
    offering: ref,
    componentId: "requests",
    maxQuantity: "10",
    periodStart,
    periodEnd,
    reservedAt,
  });

  // 15m window rejected under default 60_000 and invalid windowMs
  const q1 = makeReq(
    "grant_15m_q1",
    "2026-12-22T12:00:00.000Z",
    "2026-12-22T12:15:00.000Z",
    "2026-12-22T11:59:50.000Z",
  );
  await expect(allocator.reserve(principal, "org", q1)).rejects.toThrow();
  await expect(allocator.reserve(principal, "org", q1, 300_000 as MeterWindowMs)).rejects.toThrow();

  // Cross-bucket 15m window (12:10..12:20 crosses 12:15 boundary) rejected
  await expect(
    allocator.reserve(
      principal,
      "org",
      makeReq(
        "grant_cross",
        "2026-12-22T12:10:00.000Z",
        "2026-12-22T12:20:00.000Z",
        "2026-12-22T12:09:50.000Z",
      ),
      900_000,
    ),
  ).rejects.toThrow();

  // Valid 15m window reserves and replays idempotently only with the same windowMs
  const res15 = await allocator.reserve(principal, "org", q1, 900_000);
  expect(res15.status).toBe("reserved");
  expect((await allocator.reserve(principal, "org", q1, 900_000)).id).toBe(res15.id);
  await expect(allocator.reserve(principal, "org", q1, 3_600_000)).rejects.toThrow();

  // Overlapping 1m window inside [12:00, 12:15) MUST be rejected by hour-prefix range scan
  await expect(
    allocator.reserve(
      principal,
      "org",
      makeReq(
        "grant_overlap_1m",
        "2026-12-22T12:05:00.000Z",
        "2026-12-22T12:06:00.000Z",
        "2026-12-22T12:04:50.000Z",
      ),
      60_000,
    ),
  ).rejects.toThrow();

  // Settle the 15m window cleanly
  const settled15 = await allocator.record(
    "org",
    q1.id,
    {
      measurementId: "meas_15m_q1",
      resourceUid: "res_1",
      componentId: "requests",
      quantity: "4",
      periodStart: q1.periodStart,
      periodEnd: q1.periodEnd,
      recordedAt: "2026-12-22T12:15:01.000Z",
    },
    "2026-12-22T12:15:01.000Z",
  );
  expect(settled15.usage.quantity).toBe("4");
  expect(settled15.reservation.status).toBe("settled");

  // On-demand mid-hour 60m window in the next UTC hour [13:23:45Z, 14:00:00Z)
  const h2 = makeReq(
    "grant_60m_ondemand",
    "2026-12-22T13:23:45.000Z",
    "2026-12-22T14:00:00.000Z",
    "2026-12-22T13:23:45.000Z",
  );
  const res60 = await allocator.reserve(principal, "org", h2, 3_600_000);
  expect(res60.status).toBe("reserved");

  // Overlapping 15m window in [13:30, 13:45) inside the active on-demand 60m window rejected
  await expect(
    allocator.reserve(
      principal,
      "org",
      makeReq(
        "grant_overlap_15m",
        "2026-12-22T13:30:00.000Z",
        "2026-12-22T13:45:00.000Z",
        "2026-12-22T13:29:50.000Z",
      ),
      900_000,
    ),
  ).rejects.toThrow();

  // Unstarted 60m window in hour 15:00..16:00 released cleanly when stopped before start
  const h3 = makeReq(
    "grant_60m_future",
    "2026-12-22T15:00:00.000Z",
    "2026-12-22T16:00:00.000Z",
    "2026-12-22T14:59:50.000Z",
  );
  await allocator.reserve(principal, "org", h3, 3_600_000);
  await store.transact("org", () =>
    settlement.close(
      true,
      "close_key_12345678",
      "close_digest",
      "alw_1",
      "2026-12-22T14:59:55.000Z",
    ),
  );
  const released = await store.transact("org", () =>
    allocator.releaseUnstartedTransaction(h3.id, "2026-12-22T14:59:55.000Z"),
  );
  expect(released.status).toBe("released");
});
