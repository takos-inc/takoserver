import { expect, test } from "bun:test";
import { type RuntimeGrantRequest, RuntimeMeterAllocator } from "../src/billing/allocation.ts";
import { type CheckoutOptions, SubscriptionCheckout } from "../src/billing/checkout.ts";
import { BillingLedger } from "../src/billing/ledger.ts";
import { BINDING, type Grant } from "../src/billing/runtime-renewal.ts";
import type { Authorize } from "../src/core/access.ts";
import { STORAGE_BYTE_SECONDS_METER } from "../src/edge-v2/meters.ts";
import { type MeterReading, Settlement } from "../src/settlement/domain.ts";
import type { Offering } from "../src/settlement/model.ts";
import { ceilCharge } from "../src/settlement/money.ts";
import { get, put } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

test("an opted paired hold uses remaining monthly budget at exact submicro precision", async () => {
  const f = await meteredAccount("card");
  await f.ledger.reserve(buyer, org, {
    id: "prior_monthly_hold",
    service: "runtime",
    meter: "resource",
    appId: "other_app",
    at: start,
    priceVersion: "usd-v1",
    amountMicros: 12_999_998,
  });
  const a = { ...f.request("adaptive_reads", "requests"), maxQuantity: "1000" };
  const b = { ...f.request("adaptive_cpu", "cpu"), maxQuantity: "1000" };
  await expect(
    f.store.transact(org, () =>
      f.allocator.reservePairedTransaction(buyer, org, "adaptive_pair", a, b),
    ),
  ).rejects.toMatchObject({ code: "billing-limit" });
  const reservation = await f.store.transact(org, () =>
    f.allocator.reservePairedTransaction(buyer, org, "adaptive_pair", a, b, 60_000, "available"),
  );
  expect(reservation.reservedMicros).toBe(2);
  expect(
    await f.store.transact(org, () =>
      f.allocator.readPairedAllocationTransaction("adaptive_pair", a, b),
    ),
  ).toMatchObject({ reservation, heldAmount: "0.000002", periodEnd: end });
  expect(
    (await f.store.transact(org, () => f.settlement.allowance(true, f.grant.allowanceId)))
      .heldAmount,
  ).toBe("0.000002");
  expect(
    await f.store.transact(org, () =>
      f.allocator.reservePairedTransaction(buyer, org, "adaptive_pair", a, b, 60_000, "available"),
    ),
  ).toEqual(reservation);
  await expect(
    f.store.transact(org, () =>
      f.allocator.reservePairedTransaction(buyer, org, "adaptive_pair", a, b),
    ),
  ).rejects.toMatchObject({ code: "idempotency-conflict" });
  const denied = new RuntimeMeterAllocator(
    f.store,
    new BillingLedger(f.store, function* () {
      yield* get("test", "denied");
      return { write: false, billing: false };
    }),
    f.settlement,
    "usd-v1",
    () => "app_1",
  );
  await expect(
    f.store.transact(org, () =>
      denied.reservePairedTransaction(buyer, org, "adaptive_pair", a, b, 60_000, "available"),
    ),
  ).rejects.toMatchObject({ code: "forbidden" });
  const cutoff = "2026-01-14T00:00:15.000Z";
  const firstReading = {
    ...f.reading("adaptive_reads", "requests"),
    quantity: "0",
    periodEnd: cutoff,
  };
  const secondReading = { ...f.reading("adaptive_cpu", "cpu"), quantity: "1", periodEnd: cutoff };
  const settled = await f.store.transact(org, () =>
    f.allocator.recordPairedTransaction("adaptive_pair", firstReading, secondReading, end),
  );
  expect(settled.absorbedAmount).toBe("0");
  expect(settled.second.amount).toBe("0.00000003");
  expect(
    await f.store.transact(org, () =>
      f.allocator.readPairedAllocationTransaction("adaptive_pair", a, b),
    ),
  ).toMatchObject({ reservation: settled.reservation, heldAmount: "0.000002", periodEnd: cutoff });
  const followingEnd = "2026-01-14T00:00:30.000Z";
  const nextA = {
    ...f.request("next_reads", "requests"),
    maxQuantity: "1000",
    periodStart: cutoff,
    periodEnd: followingEnd,
    reservedAt: cutoff,
  };
  const nextB = {
    ...f.request("next_cpu", "cpu"),
    maxQuantity: "1000",
    periodStart: cutoff,
    periodEnd: followingEnd,
    reservedAt: cutoff,
  };
  let rangeScans = 0;
  const nextReservation = await f.store.transact(org, function* () {
    const tx = f.allocator.reservePairedTransaction(
      buyer,
      org,
      "next_pair",
      nextA,
      nextB,
      60_000,
      "available",
    );
    let step = tx.next();
    while (!step.done) {
      if (step.value.op === "scan" && step.value.bucket === "billing-meter-range") rangeScans++;
      step = tx.next(yield step.value);
    }
    return step.value;
  });
  expect(nextReservation.reservedMicros).toBe(1);
  expect(rangeScans).toBe(0);
  const rejectedAt = "2026-01-14T00:00:16.000Z";
  const rejected = await f.store.transact(org, () =>
    f.allocator.releaseRejectedPairTransaction("next_pair", "native_atomic_rollback_1", rejectedAt),
  );
  expect(rejected.status).toBe("released");
  const laterA = { ...nextA, id: "later_reads", periodStart: rejectedAt, reservedAt: rejectedAt };
  const laterB = { ...nextB, id: "later_cpu", periodStart: rejectedAt, reservedAt: rejectedAt };
  let laterScans = 0;
  await f.store.transact(org, function* () {
    const tx = f.allocator.reservePairedTransaction(
      buyer,
      org,
      "later_pair",
      laterA,
      laterB,
      60_000,
      "available",
    );
    let step = tx.next();
    while (!step.done) {
      if (step.value.op === "scan" && step.value.bucket === "billing-meter-range") laterScans++;
      step = tx.next(yield step.value);
    }
    return step.value;
  });
  expect(laterScans).toBe(0);
});

test("adaptive paired admission respects collection exposure and both minimum priced units", async () => {
  const f = await meteredAccount("card", 10_000_000);
  await f.ledger.reserve(buyer, org, {
    id: "prior_exposure_hold",
    service: "runtime",
    meter: "resource",
    appId: "other_app",
    at: start,
    priceVersion: "usd-v1",
    amountMicros: 9_999_998,
  });
  const a = { ...f.request("exposure_reads", "requests"), maxQuantity: "1000" };
  const b = { ...f.request("exposure_cpu", "cpu"), maxQuantity: "1000" };
  const reservation = await f.store.transact(org, () =>
    f.allocator.reservePairedTransaction(buyer, org, "exposure_pair", a, b, 60_000, "available"),
  );
  expect(reservation.reservedMicros).toBe(2);
  const g = await meteredAccount("card");
  await g.ledger.reserve(buyer, org, {
    id: "too_little_headroom",
    service: "runtime",
    meter: "resource",
    appId: "other_app",
    at: start,
    priceVersion: "usd-v1",
    amountMicros: 12_999_999,
    amountSubmicros: 50,
  });
  const before = await g.ledger.usageBreakdown(buyer, org, start);
  const ga = { ...g.request("minimum_reads", "requests"), maxQuantity: "1000" };
  const gb = { ...g.request("minimum_cpu", "cpu"), maxQuantity: "1000" };
  await expect(
    g.store.transact(org, () =>
      g.allocator.reservePairedTransaction(buyer, org, "min_pair", ga, gb, 60_000, "available"),
    ),
  ).rejects.toMatchObject({ code: "billing-limit" });
  const after = await g.ledger.usageBreakdown(buyer, org, start);
  expect(after.reservedMicros).toBe(before.reservedMicros);
  expect(await g.store.transact(org, () => get("billing-meter-pair", "min_pair"))).toBeNull();
});

test("dispatched waiver releases the exact X.8 hold without usage or collection", async () => {
  const f = await meteredAccount("card");
  const a = f.request("waiver_reads", "requests");
  const b = f.request("waiver_cpu", "cpu");
  const reserved = await f.store.transact(org, () =>
    f.allocator.reservePairedTransaction(buyer, org, "waiver_pair", a, b),
  );
  expect(reserved.reservedMicros).toBe(0);
  expect(reserved.reservedSubmicros).toBe(53);
  expect((await f.ledger.usageBreakdown(buyer, org, start)).reservedSubmicros).toBe(53);
  const released = await f.store.transact(org, () =>
    f.allocator.waiveDispatchedPairTransaction("waiver_pair", "accepted_loss_1", end),
  );
  expect(released.status).toBe("released");
  expect((await f.ledger.usageBreakdown(buyer, org, start)).reservedSubmicros ?? 0).toBe(0);
  expect((await f.ledger.usageBreakdown(buyer, org, start)).usageMicros).toBe(0);
  const allowance = await f.store.transact(org, () =>
    f.settlement.allowance(true, f.grant.allowanceId),
  );
  expect(allowance.heldAmount).toBe("0");
  expect(allowance.chargedAmount).toBe("0");
});

const org = "usd-precision";
const buyer = { organization: org, actor: "owner", sessionId: null };
const first = "2026-01-14T00:00:00.000Z";
const start = "2026-01-14T00:00:10.000Z";
const end = "2026-01-14T00:00:20.000Z";
const next = "2026-02-14T00:00:00.000Z";
const method = "https://example.test/postpaid/1.0.0";
const ref = { id: "runtime", revision: "r1" };
const offering: Offering = {
  ...ref,
  form: "https://example.test/form/1.0.0",
  pricing: "metered",
  asset: "USD",
  taxMode: "inclusive",
  billingPrecision: 8,
  components: [
    {
      id: "requests",
      kind: "metered",
      meter: "https://example.test/meter/requests",
      unitQuantity: "1000000",
      unitPrice: "0.50",
    },
    {
      id: "cpu",
      kind: "metered",
      meter: "https://example.test/meter/cpu",
      unitQuantity: "1000000",
      unitPrice: "0.03",
    },
  ],
  exitGraceSeconds: 60,
  acceptedMethods: [method],
  termsUrl: "https://example.test/terms",
};
const authorize: Authorize = function* () {
  yield* get("test", "authorization");
  return { write: true, billing: true };
};

async function meteredAccount(
  mode: "renew" | "end-after-both" | "recover-activation" | "card",
  exposureMicros = 20_000_000,
  selectedOffering: Offering = offering,
) {
  const store = memoryStore();
  const ledger = new BillingLedger(store, authorize);
  const settlement = new Settlement({
    currency: "USD",
    collectionMode: "threshold-v1",
    offerings: [selectedOffering],
    active: [ref],
    methods: [
      {
        method,
        asset: "USD",
        billingModel: "postpaid",
        minAmount: "0",
        maxAmount: "100",
        supportsStanding: true,
        maxWindowSeconds: null,
        supportsTopUp: true,
        refundPolicy: "none",
        autonomous: true,
      },
    ],
    taxMode: "inclusive",
    reconcileLimitSeconds: 60,
    usageDelayLimitSeconds: 60,
  });
  const clock = { at: first };
  const replenishments: string[] = [];
  const payments: string[] = [];
  let backing = true,
    orderCounter = 0;
  const checkout = new SubscriptionCheckout(store, authorize, {
    now: () => clock.at,
    newOrderId: () => `order_${++orderCounter}`,
    management: () => ({
      priceVersion: "usd-v1",
      runnerUnit: "runner-minute",
      runnerUnitMicros: 10000,
      stateUnit: "state-86400000000000-byte-ms",
      stateUnitMicros: 1,
    }),
    terms: () => ({
      currency: "USD",
      collectionMode: "threshold-v1",
      taxMode: "inclusive",
      minimumMicros: 0,
      monthlyBaseMicros: 2_000_000,
      thresholdMicros: 10_000_000,
      ...(mode === "card" ? { cardMinimumMicros: 500_000 } : {}),
      priceVersion: "usd-v1",
      billingPeriod: "utc-monthly-anniversary",
    }),
    collection: { maximumUncollectedMicros: exposureMicros },
    paymentMethodUsable: function* () {
      yield* get("test", "method");
      return true;
    },
    runtime: {
      domain: settlement,
      method,
      hostOrigin: "https://host.example.test",
      backingConfirmed: function* () {
        yield* get("test", "backing");
        return backing;
      },
      replenishmentConfirmed: function* (_organization, _order, request) {
        replenishments.push(request.addAmount);
        yield* get("test", "replenishment");
        return true;
      },
    },
  } as CheckoutOptions);
  const rail = {
    async lookup() {
      return null;
    },
    async collect(request: {
      externalKey: string;
      organization: string;
      amount: string;
      currency: "USD";
      paymentMethodId: string;
    }) {
      payments.push(request.amount);
      return { ...request, eventId: crypto.randomUUID(), outcome: "paid" as const };
    },
  };
  const order = await checkout.quote(buyer, org, {
    services: ["runtime"],
    maximumMicros: mode === "card" ? 15_000_000 : 4_000_000,
    paymentMethodId: "method_1",
  });
  expect(order.terms.runtimeAllowance).toMatchObject({
    maximumAmount: mode === "card" ? "13" : "2",
    renewal: "monthly-usage-v1",
  });
  const approved = await checkout.approve(buyer, org, {
    orderId: order.id,
    accepted: true,
    services: order.services,
    terms: order.terms,
    consent: order.consent,
  });
  expect(approved.state).toBe("collecting");
  if (mode === "recover-activation") {
    backing = false;
    await expect(checkout.advanceCollection(org, rail)).rejects.toMatchObject({
      code: "payment-failed",
    });
    expect(await ledger.serviceFunded(buyer, org, "runtime", first)).toBe(false);
    const waiting = (await checkout.current(buyer, org)).collection;
    expect(waiting?.recent[0]?.status).toBe("paid");
    expect(waiting?.pendingAmount).toBe("0");
    backing = true;
  }
  await checkout.advanceCollection(org, rail);
  expect(payments).toEqual(["2"]);
  const grant = await store.transact(org, () => get<Grant>(BINDING, "current"));
  if (!grant) throw new Error("Expected approved runtime grant");
  await store.transact(org, function* () {
    const admitted = yield* settlement.preflight(
      org,
      offering.form,
      { offering: ref, allowanceId: grant.allowanceId },
      null,
      "create",
      false,
      first,
    );
    yield* settlement.acceptBinding(
      "res_1",
      admitted.settlement,
      first,
      admitted.holdAmount,
      "create_1",
      "create",
    );
    yield* put("resource", "res_1", {
      resource: { uid: "res_1", createdAt: first, confirmed: { generation: 1, spec: {} } },
    });
  });
  const allocator = new RuntimeMeterAllocator(store, ledger, settlement, "usd-v1", () => "app_1");
  const request = (id: string, componentId: string): RuntimeGrantRequest => ({
    id,
    resourceUid: "res_1",
    allowanceId: grant.allowanceId,
    offering: ref,
    componentId,
    maxQuantity: "1",
    periodStart: start,
    periodEnd: end,
    reservedAt: first,
  });
  const reading = (id: string, componentId: string): MeterReading => ({
    measurementId: `reading_${id}`,
    resourceUid: "res_1",
    componentId,
    quantity: "1",
    periodStart: start,
    periodEnd: end,
    recordedAt: end,
  });
  return {
    store,
    ledger,
    settlement,
    clock,
    replenishments,
    payments,
    checkout,
    rail,
    grant,
    allocator,
    request,
    reading,
  };
}

for (const mode of ["renew", "end-after-both", "recover-activation"] as const)
  test(`exact USD metering, billing and allowance lifecycle: ${mode}`, async () => {
    const {
      store,
      ledger,
      settlement,
      clock,
      replenishments,
      payments,
      checkout,
      rail,
      grant,
      allocator,
      request,
      reading,
    } = await meteredAccount(mode);
    const requestReservation = await allocator.reserve(buyer, org, request("req_1", "requests"));
    const cpuReservation = await allocator.reserve(buyer, org, request("cpu_1", "cpu"));
    expect(requestReservation).toMatchObject({ reservedMicros: 0, reservedSubmicros: 50 });
    expect(cpuReservation).toMatchObject({ reservedMicros: 0, reservedSubmicros: 3 });
    expect(await allocator.reserve(buyer, org, request("req_1", "requests"))).toEqual(
      requestReservation,
    );
    const requests = await allocator.record(org, "req_1", reading("req_1", "requests"), end);
    const cpu = await allocator.record(org, "cpu_1", reading("cpu_1", "cpu"), end);
    expect(requests.usage.amount).toBe("0.0000005");
    expect(cpu.usage.amount).toBe("0.00000003");
    expect(requests.reservation).toMatchObject({ settledMicros: 0, settledSubmicros: 50 });
    expect(cpu.reservation).toMatchObject({ settledMicros: 0, settledSubmicros: 3 });
    expect(await allocator.record(org, "req_1", reading("req_1", "requests"), end)).toEqual(
      requests,
    );
    const zeroStart = "2026-01-14T00:01:10.000Z";
    const zeroEnd = "2026-01-14T00:01:20.000Z";
    const zeroGrant = {
      ...request("zero_1", "requests"),
      periodStart: zeroStart,
      periodEnd: zeroEnd,
    };
    expect(await allocator.reserve(buyer, org, zeroGrant)).toMatchObject({
      reservedMicros: 0,
      reservedSubmicros: 50,
    });
    const zero = await allocator.record(
      org,
      "zero_1",
      {
        ...reading("zero_1", "requests"),
        periodStart: zeroStart,
        periodEnd: zeroEnd,
        recordedAt: zeroEnd,
        quantity: "0",
      },
      zeroEnd,
    );
    expect(zero.usage.amount).toBe("0");
    expect(zero.reservation).toMatchObject({ settledMicros: 0, status: "settled" });
    expect(
      (await store.transact(org, () => settlement.allowance(true, grant.allowanceId))).heldAmount,
    ).toBe("0");
    const period = (await ledger.view(buyer, org, end)).period;
    expect(period).toMatchObject({ usageMicros: 0, usageSubmicros: 53, reservedMicros: 0 });
    if (mode === "end-after-both") {
      clock.at = "2026-01-14T00:02:00.000Z";
      const add = await checkout.quote(buyer, org, {
        services: ["management"],
        maximumMicros: 4000000,
        paymentMethodId: "method_1",
      });
      expect(
        (
          await checkout.approve(buyer, org, {
            orderId: add.id,
            accepted: true,
            services: add.services,
            terms: add.terms,
            consent: add.consent,
          })
        ).active,
      ).toEqual({ management: true, runtime: true });
      expect(payments).toEqual(["2"]);
      await ledger.reserve(buyer, org, {
        id: "runner",
        meter: "hosted-runner",
        service: "management",
        priceVersion: "usd-v1",
        at: clock.at,
        appId: "app_1",
        amountMicros: 10000,
      });
      await ledger.settle(buyer, org, "runner", 10000, clock.at);
      await checkout.cancel(buyer, org, { service: "runtime", operationId: "stop_r" });
      expect(await ledger.serviceFunded(buyer, org, "management", clock.at)).toBe(true);
      await checkout.advanceCollection(org, rail);
      expect(payments).toEqual(["2"]);
      clock.at = "2026-01-14T00:02:01.000Z";
      await checkout.cancel(buyer, org, { service: "management", operationId: "stop_m" });
      await checkout.advanceCollection(org, rail);
      expect(payments).toEqual(["2", "0.01000053"]);
      const run = <T>(work: Parameters<typeof store.transact<T>>[1]) => store.transact(org, work);
      const ended = () => run(() => settlement.allowance(true, grant.allowanceId));
      await expect(
        run(() =>
          settlement.confirmClose(grant.allowanceId, clock.at, true, true, "0.00000053", "0", null),
        ),
      ).rejects.toMatchObject({ code: "allowance-state-conflict" });
      // It closes on its complete usage, weeks before the month is billed.
      const closes = new Date((await run(() => settlement.nextClose())) ?? 0).toISOString();
      expect(closes < next).toBe(true);
      expect(await run(() => settlement.finishClosing(closes))).toBe(1);
      const final = { settledAt: closes, finalAmount: "0.00000053" };
      expect(await ended()).toMatchObject({
        status: "closed",
        billedAmount: "0",
        settlement: { ...final, billedAmount: "0", receiptUrl: null },
      });
      clock.at = next;
      await checkout.advanceCollection(org, rail);
      expect((await ledger.invoice(buyer, org, first)).totalMicros).toBe(2010000);
      expect((await ledger.invoice(buyer, org, first)).totalSubmicros).toBe(53);
      expect(await ended()).toMatchObject({
        status: "closed",
        billedAmount: "0.00000053",
        settlement: { ...final, billedAmount: "0.00000053" },
      });
      expect(payments).toEqual(["2", "0.01000053"]);
      expect(replenishments).toEqual([]);
      return;
    }
    clock.at = next;
    await checkout.advanceCollection(org, rail);
    const invoice = await ledger.invoice(buyer, org, first);
    expect(invoice).toMatchObject({
      usageMicros: 0,
      usageSubmicros: 53,
      totalMicros: 2_000_000,
      totalSubmicros: 53,
      lineCount: 3,
    });
    expect(invoice.lines.map((line) => line.amountSubmicros ?? 0).sort((a, b) => a - b)).toEqual([
      0, 3, 50,
    ]);
    expect(payments).toEqual(["2", "2.00000053"]);
    expect(
      (await store.transact(org, () => settlement.allowance(true, grant.allowanceId))).billedAmount,
    ).toBe("0.00000053");
    expect(replenishments).toEqual(["0.00000053"]);
    const renewed = await store.transact(org, () => get<Grant>(BINDING, "current"));
    expect(renewed?.monthly?.replenishedAmount).toBe("0.00000053");
  });

// The management charges are whole Runner minutes ($10.48, then $0.01).
// Each request adds 50 hundredths of a microdollar and each CPU ms adds 3.
// The last cent straddles the processor minimum by one stored unit.
for (const sample of [
  {
    requests: "19998",
    cpu: "33",
    runtime: "0.00999999",
    residual: "0.49999999",
    subcent: "0.00999999",
    belowMinimum: "0.49",
    total: "12",
  },
  {
    requests: "19997",
    cpu: "50",
    runtime: "0.01",
    residual: "0.5",
    subcent: "0",
    belowMinimum: "0",
    total: "12.5",
  },
  {
    requests: "19999",
    cpu: "17",
    runtime: "0.01000001",
    residual: "0.50000001",
    subcent: "0.00000001",
    belowMinimum: "0",
    total: "12.5",
  },
] as const)
  test(`combined card residual ${sample.residual} is rounded once after both services stop and management resumes`, async () => {
    const {
      clock,
      checkout,
      ledger,
      rail,
      payments,
      allocator,
      request,
      reading,
      settlement,
      store,
      grant,
    } = await meteredAccount("card");
    for (const component of ["requests", "cpu"] as const) {
      const id = `combined_${component}`;
      const quantity = sample[component];
      const reserved = { ...request(id, component), maxQuantity: quantity };
      await allocator.reserve(buyer, org, reserved);
      const measured = { ...reading(id, component), quantity };
      const settled = await allocator.record(org, id, measured, end);
      expect(await allocator.record(org, id, measured, end)).toEqual(settled);
    }
    const startManagement = async (runtime: boolean) => {
      const order = await checkout.quote(buyer, org, {
        services: ["management"],
        maximumMicros: 15_000_000,
        paymentMethodId: "method_1",
      });
      expect(order.consent.cardMinimumMicros).toBe(500_000);
      const approved = await checkout.approve(buyer, org, {
        orderId: order.id,
        accepted: true,
        services: order.services,
        terms: order.terms,
        consent: order.consent,
      });
      expect(approved.active).toEqual({ management: true, runtime });
    };
    const spend = async (id: string, minutes: number) => {
      const amountMicros = minutes * 10_000;
      await ledger.reserve(buyer, org, {
        id,
        meter: "hosted-runner",
        service: "management",
        priceVersion: "usd-v1",
        at: clock.at,
        appId: "app_1",
        amountMicros,
      });
      await ledger.settle(buyer, org, id, amountMicros, clock.at);
    };

    clock.at = "2026-01-14T00:02:00.000Z";
    await startManagement(true);
    await spend("before", 1048);
    clock.at = "2026-01-15T00:00:00.000Z";
    await checkout.advanceCollection(org, rail);
    expect(payments).toEqual(["2", "10"]);
    await checkout.cancel(buyer, org, { service: "runtime", operationId: "stop_runtime" });
    await checkout.cancel(buyer, org, { service: "management", operationId: "stop_first" });
    await checkout.advanceCollection(org, rail);
    expect(payments).toEqual(["2", "10"]);
    expect((await ledger.usageBreakdown(buyer, org, clock.at)).thresholdStatements).toEqual([]);

    clock.at = "2026-01-19T00:00:00.000Z";
    await startManagement(false);
    await spend("after", 1);
    clock.at = "2026-01-19T00:01:01.000Z";
    await checkout.cancel(buyer, org, { service: "management", operationId: "stop_again" });
    await checkout.advanceCollection(org, rail);
    expect(payments).toEqual(["2", "10"]);
    expect((await checkout.current(buyer, org)).collection?.uncollectedUsage).toBe(sample.residual);

    clock.at = next;
    await checkout.advanceCollection(org, rail);
    await checkout.advanceCollection(org, rail);
    const expected = sample.total === "12" ? ["2", "10"] : ["2", "10", "0.5"];
    expect(payments).toEqual(expected);
    const page = await ledger.statementPage(buyer, org, Date.parse(first), 0);
    expect(page.statement).toMatchObject({
      start: first,
      end: next,
      baseMicros: 2_000_000,
      managementAmount: "10.49",
      runtimeAmount: sample.runtime,
      total: sample.total,
      paymentCount: expected.length,
      cardAdjustment: {
        minimumMicros: 500_000,
        thresholdMicros: 10_000_000,
        final: true,
        subcent: sample.subcent,
        belowMinimum: sample.belowMinimum,
      },
    });
    expect(page.payments.map((line) => line.appliedAmount)).toEqual(expected);
    const closed = await store.transact(org, () =>
      settlement.confirmClose(grant.allowanceId, clock.at, true, true, sample.runtime, "0", null),
    );
    expect(closed.status).toBe("closed");
    expect(await ledger.statementPage(buyer, org, Date.parse(first), 0)).toEqual(page);
  });

test("one-byte hourly storage uses one 10^-8 USD atom, with the 30-day rate pinned", async () => {
  const storageOffering: Offering = {
    ...offering,
    components: [
      {
        id: "storage",
        kind: "metered",
        meter: STORAGE_BYTE_SECONDS_METER,
        unitQuantity: "2592000",
        unitPrice: "0.00000001",
      },
    ],
  };
  const f = await meteredAccount("renew", 20_000_000, storageOffering);
  const firstHour = Date.parse("2026-01-14T01:00:00.000Z");
  let total = 0n;
  for (let hour = 0; hour < 48; hour++) {
    const from = new Date(firstHour + hour * 3_600_000).toISOString();
    const to = new Date(firstHour + (hour + 1) * 3_600_000).toISOString();
    const id = `storage_hour_${hour}`;
    await f.allocator.reserve(
      buyer,
      org,
      {
        ...f.request(id, "storage"),
        maxQuantity: "3600",
        periodStart: from,
        periodEnd: to,
      },
      3_600_000,
    );
    const result = await f.store.transact(org, () =>
      f.allocator.recordStorageTransaction(
        id,
        {
          measurementId: `reading_${id}`,
          resourceUid: "res_1",
          componentId: "storage",
          byteMilliseconds: "3600000",
          periodStart: from,
          periodEnd: to,
          recordedAt: to,
        },
        to,
      ),
    );
    total += BigInt(result.usage.amount === "0.00000001" ? 1 : 0);
    if (hour === 0) expect(result.usage.amount).toBe("0.00000001");
    else expect(result.usage.amount).toBe("0");
  }
  expect(total).toBe(1n);
  expect(ceilCharge("2592000", "0.00000001", "2592000", 8)).toBe(1n);
  expect(
    (await f.store.transact(org, () => f.settlement.allowance(true, f.grant.allowanceId)))
      .chargedAmount,
  ).toBe("0.00000001");
});
