import { expect, test } from "bun:test";
import { RuntimeMeterAllocator, type RuntimeGrantRequest } from "../src/billing/allocation.ts";
import { SubscriptionCheckout, type CheckoutOptions } from "../src/billing/checkout.ts";
import { BINDING, type Grant } from "../src/billing/runtime-renewal.ts";
import { BillingLedger } from "../src/billing/ledger.ts";
import type { Authorize } from "../src/core/access.ts";
import { Settlement, type MeterReading } from "../src/settlement/domain.ts";
import type { Offering } from "../src/settlement/model.ts";
import { get, put } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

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

for (const mode of ["renew", "end-after-both", "recover-activation"] as const)
  test(`exact USD metering, billing and allowance lifecycle: ${mode}`, async () => {
    const store = memoryStore();
    const ledger = new BillingLedger(store, authorize);
    const settlement = new Settlement({
      currency: "USD",
      collectionMode: "threshold-v1",
      offerings: [offering],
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
    let clock = first;
    const replenishments: string[] = [];
    const payments: string[] = [];
    let backing = true,
      orderCounter = 0;
    const checkout = new SubscriptionCheckout(store, authorize, {
      now: () => clock,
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
        priceVersion: "usd-v1",
        billingPeriod: "utc-monthly-anniversary",
      }),
      collection: { maximumUncollectedMicros: 20_000_000 },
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
      maximumMicros: 4_000_000,
      paymentMethodId: "method_1",
    });
    expect(order.terms.runtimeAllowance).toMatchObject({
      maximumAmount: "2",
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
      clock = "2026-01-14T00:02:00.000Z";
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
        at: clock,
        appId: "app_1",
        amountMicros: 10000,
      });
      await ledger.settle(buyer, org, "runner", 10000, clock);
      await checkout.cancel(buyer, org, { service: "runtime", operationId: "stop_r" });
      expect(await ledger.serviceFunded(buyer, org, "management", clock)).toBe(true);
      await checkout.advanceCollection(org, rail);
      expect(payments).toEqual(["2"]);
      clock = "2026-01-14T00:02:01.000Z";
      await checkout.cancel(buyer, org, { service: "management", operationId: "stop_m" });
      await checkout.advanceCollection(org, rail);
      expect(payments).toEqual(["2", "0.01000053"]);
      const confirm = () =>
        store.transact(org, () =>
          settlement.confirmClose(grant.allowanceId, clock, true, true, "0.00000053", "0", null),
        );
      await expect(confirm()).rejects.toMatchObject({ code: "allowance-state-conflict" });
      clock = next;
      await checkout.advanceCollection(org, rail);
      expect((await ledger.invoice(buyer, org, first)).totalMicros).toBe(2010000);
      expect((await ledger.invoice(buyer, org, first)).totalSubmicros).toBe(53);
      expect((await confirm()).status).toBe("closed");
      expect(payments).toEqual(["2", "0.01000053"]);
      expect(replenishments).toEqual([]);
      return;
    }
    clock = next;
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
