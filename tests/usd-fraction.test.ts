import { expect, test } from "bun:test";
import { accrueStanding, issueStanding } from "../src/billing/invoice.ts";
import { ATTRIBUTION } from "../src/billing/attribution.ts";
import { split } from "../src/billing/fraction.ts";
import {
  BINDING,
  initialCycle,
  postRuntimeCharge,
  replenishRuntime,
  type Grant,
} from "../src/billing/runtime-renewal.ts";
import type { CheckoutOptions, CheckoutOrder } from "../src/billing/checkout.ts";
import type { Invoice } from "../src/billing/ledger.ts";
import { Settlement } from "../src/settlement/domain.ts";
import { amount, decimal } from "../src/settlement/money.ts";
import type {
  Allowance,
  Offering,
  PaymentMethod,
  SettlementConfig,
} from "../src/settlement/model.ts";
import { get, put, scan } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const start = "2026-01-14T00:00:00.000Z";
const next = "2026-02-14T00:00:00.000Z";
const method = "https://example.test/postpaid/1.0.0";
const offering: Offering = {
  id: "fractional",
  revision: "r1",
  form: "https://example.test/form/1.0.0",
  pricing: "metered",
  asset: "USD",
  taxMode: "inclusive",
  billingPrecision: 8,
  components: [
    {
      id: "requests",
      kind: "metered",
      meter: "https://example.test/meter/1.0.0",
      unitQuantity: "1",
      unitPrice: "0.00000001",
    },
  ],
  exitGraceSeconds: 60,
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
  maxWindowSeconds: null,
  supportsTopUp: true,
  refundPolicy: "none",
  autonomous: true,
};
const config: SettlementConfig = {
  currency: "USD",
  collectionMode: "threshold-v1",
  offerings: [offering],
  active: [{ id: offering.id, revision: offering.revision }],
  methods: [payment],
  taxMode: "inclusive",
  reconcileLimitSeconds: 60,
  usageDelayLimitSeconds: 60,
};

test("eight-place Offering is accepted only for the new USD collection mode", () => {
  expect(
    new Settlement(config).offering({ id: offering.id, revision: offering.revision }),
  ).toMatchObject({ billingPrecision: 8 });
  expect(() => new Settlement({ ...config, collectionMode: undefined })).toThrow(
    "Invalid Offering",
  );
  expect(
    () =>
      new Settlement({
        ...config,
        currency: "JPY",
        methods: [{ ...payment, asset: "JPY" }],
        offerings: [{ ...offering, asset: "JPY" }],
      }),
  ).toThrow("Invalid settlement collection mode");
});

test("metered hold and UsageRecord preserve a one-atom charge", async () => {
  const store = memoryStore();
  const settlement = new Settlement(config);
  const ref = { id: offering.id, revision: offering.revision };
  const periodStart = "2026-01-14T00:00:10.000Z";
  const periodEnd = "2026-01-14T00:00:20.000Z";
  await store.transact("org", function* () {
    yield* settlement.open(
      true,
      "open_fractional_1",
      "digest",
      "alw_1",
      { method, asset: "USD", maxAmount: "0.0000001" },
      start,
      true,
    );
    const admitted = yield* settlement.preflight(
      "org",
      offering.form,
      { offering: ref, allowanceId: "alw_1" },
      null,
      "create",
      false,
      start,
    );
    yield* settlement.acceptBinding(
      "res_1",
      admitted.settlement,
      start,
      admitted.holdAmount,
      "create_1",
      "create",
    );
    yield* put("resource", "res_1", {
      resource: { uid: "res_1", createdAt: start, confirmed: { generation: 1, spec: {} } },
    });
    yield* settlement.reserveMeteredHold(
      "hold_1",
      "alw_1",
      "0.00000001",
      "res_1",
      "requests",
      ref,
      periodStart,
      periodEnd,
      start,
    );
  });
  const usage = await store.transact("org", () =>
    settlement.recordMeteredAgainstHold(
      "hold_1",
      {
        measurementId: "reading_1",
        resourceUid: "res_1",
        componentId: "requests",
        quantity: "1",
        periodStart,
        periodEnd,
        recordedAt: periodEnd,
      },
      periodEnd,
    ),
  );
  expect(usage?.amount).toBe("0.00000001");
  const allowance = await store.transact("org", () => settlement.allowance(true, "alw_1"));
  expect(allowance.chargedAmount).toBe("0.00000001");
  expect(allowance.heldAmount).toBe("0");
});

test("standing invoice and monthly history retain hundredths of a micro", async () => {
  const store = memoryStore();
  const allowance = {
    id: "alw_1",
    asset: "USD",
    billingModel: "postpaid",
    status: "active",
    chargedAmount: "0.00000001",
    billedAmount: "0",
  } as Allowance;
  await store.transact("org", function* () {
    yield* put("allowance", allowance.id, allowance);
    yield* put(ATTRIBUTION, "op_1", { allowanceId: allowance.id, uid: "res_1" });
    yield* put(BINDING, "current", {
      orderId: "order_1",
      allowanceId: allowance.id,
      monthly: initialCycle(start),
    } satisfies Grant);
    yield* accrueStanding(start, "op_1", 0, "USD", 1);
  });
  const invoice = {
    periodStart: start,
    usageMicros: 0,
    usageSubmicros: 1,
  } as Invoice;
  await store.transact("org", () => issueStanding(invoice, next, null));
  const result = await store.transact("org", function* () {
    return {
      allowance: yield* get<Allowance>("allowance", "alw_1"),
      grant: yield* get<Grant>(BINDING, "current"),
      receipts: yield* scan<{ total: string }>("settlement_receipt", "", null, 10),
    };
  });
  expect(result.allowance?.billedAmount).toBe("0.00000001");
  expect(result.grant?.monthly?.current).toBe("0.00000001");
  expect(result.receipts[0]?.value.total).toBe("0.00000001");
  await store.transact("org", function* () {
    yield* postRuntimeCharge("alw_1", next, 0, 2);
    yield* postRuntimeCharge("alw_1", start, 0, 3);
  });
  const rolled = await store.transact("org", () => get<Grant>(BINDING, "current"));
  expect(rolled?.monthly).toMatchObject({
    earlier: "0.00000004",
    current: "0.00000002",
    replenishedAmount: "0",
  });
});

test("USD renewal replenishes finalized earlier atoms once and excludes the current period", async () => {
  const store = memoryStore();
  const settlement = new Settlement(config);
  const order: CheckoutOrder = {
    id: "order_1",
    organization: "org",
    services: ["runtime"],
    terms: {
      currency: "USD",
      collectionMode: "threshold-v1",
      taxMode: "inclusive",
      minimumMicros: 0,
      monthlyBaseMicros: 2_000_000,
      thresholdMicros: 10_000_000,
      priceVersion: "usd-v1",
      billingPeriod: "utc-monthly-anniversary",
      rates: { runtime: [] },
      runtimeAllowance: { method, asset: "USD", maximumAmount: "2", renewal: "monthly-usage-v1" },
    },
    consent: {
      currency: "USD",
      collectionMode: "threshold-v1",
      taxMode: "inclusive",
      minimumMicros: 0,
      monthlyBaseMicros: 2_000_000,
      thresholdMicros: 10_000_000,
      maximumMicros: 4_000_000,
      priceVersion: "usd-v1",
      paymentMethodId: "method_1",
    },
    createdAt: start,
    expiresAt: next,
    accountRevision: 0,
    status: "approved",
    approvedAt: start,
    approval: "fixture",
  };
  const confirmed: string[] = [];
  const runtime = {
    domain: settlement,
    method,
    hostOrigin: "https://host.example.test",
    backingConfirmed: function* () {
      yield* [];
      return true;
    },
    replenishmentConfirmed: function* (_organization, _order, request) {
      yield* [];
      confirmed.push(request.addAmount);
      return true;
    },
  } satisfies NonNullable<CheckoutOptions["runtime"]>;
  await store.transact("org", function* () {
    yield* settlement.open(
      true,
      "open_fractional_2",
      "digest",
      "alw_1",
      { method, asset: "USD", maxAmount: "2" },
      start,
      true,
    );
    yield* put(BINDING, "current", {
      orderId: order.id,
      allowanceId: "alw_1",
      monthly: initialCycle(start),
    } satisfies Grant);
    yield* put(BINDING, `order.${order.id}`, { allowanceId: "alw_1" });
  });
  async function charge(value: string, period: string) {
    await store.transact("org", function* () {
      const allowance = yield* get<Allowance>("allowance", "alw_1");
      if (!allowance) throw new Error("Missing Allowance");
      allowance.chargedAmount = decimal(amount(allowance.chargedAmount) + amount(value));
      allowance.availableAmount = decimal(
        amount(allowance.maxAmount) - amount(allowance.chargedAmount),
      );
      yield* put("allowance", allowance.id, allowance);
      const charge = split(amount(value));
      yield* postRuntimeCharge("alw_1", period, charge.micros, charge.submicros);
    });
  }
  await charge("0.00000053", start);
  const replenish = () =>
    store.transact("org", () => replenishRuntime(runtime, order, next, next, false));
  expect(await replenish()).toBe(true);
  expect(confirmed).toEqual(["0.00000053"]);
  expect((await store.transact("org", () => settlement.allowance(true, "alw_1"))).maxAmount).toBe(
    "2.00000053",
  );
  expect(await replenish()).toBe(true);
  expect(confirmed).toHaveLength(1);
  await charge("0.00000001", next);
  expect(await replenish()).toBe(true);
  expect(confirmed).toHaveLength(1);
  await charge("0.00000002", start);
  expect(await replenish()).toBe(true);
  expect(confirmed).toEqual(["0.00000053", "0.00000002"]);
});
