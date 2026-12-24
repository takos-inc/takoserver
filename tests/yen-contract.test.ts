import { expect, test } from "bun:test";
import { SubscriptionCheckout, type CheckoutCatalog } from "../src/billing/checkout.ts";
import { createAccountApi } from "../src/billing/http.ts";
import { createManagementApi } from "../src/billing/management.ts";
import { ATTRIBUTION } from "../src/billing/attribution.ts";
import { accrueStanding, issueStanding } from "../src/billing/invoice.ts";
import { reserveAction } from "../src/billing/runtime.ts";
import { validCheckoutTerms } from "../src/billing/rates.ts";
import { BillingLedger, type Invoice } from "../src/billing/ledger.ts";
import type { Operation, Resource } from "../src/core/model.ts";
import { creditWallet } from "../src/billing/wallet.ts";
import { Settlement } from "../src/settlement/domain.ts";
import type { UsageRecord } from "../src/settlement/model.ts";
import { get, put, scan } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const at = "2026-12-14T00:00:00.000Z";
const principal = { organization: "yen-org", actor: "buyer", sessionId: "session" };
const method = "https://example.test/postpaid/1.0.0";
const terms: CheckoutCatalog = {
  currency: "JPY",
  minimumMicros: 0,
  monthlyBaseMicros: 100_000_000,
  taxMode: "inclusive",
  priceVersion: "yen-1",
  billingPeriod: "utc-monthly-anniversary",
};
const authorize = function* () {
  yield* [];
  return { write: true, billing: true };
};
function fixture() {
  const store = memoryStore();
  const domain = new Settlement({
    currency: "JPY",
    taxMode: "inclusive",
    reconcileLimitSeconds: 60,
    usageDelayLimitSeconds: 60,
    active: [{ id: "hosting", revision: "r1" }],
    offerings: [
      {
        id: "hosting",
        revision: "r1",
        form: "https://example.test/form/1.0.0",
        pricing: "metered",
        asset: "JPY",
        taxMode: "inclusive",
        billingPrecision: 6,
        components: [
          { id: "create", kind: "action", action: "create", price: "1" },
          {
            id: "requests",
            kind: "metered",
            meter: "https://example.test/meter/1.0.0",
            unitQuantity: "1",
            unitPrice: "0.000001",
          },
        ],
        exitGraceSeconds: 60,
        acceptedMethods: [method],
        termsUrl: "https://example.test/terms",
      },
    ],
    methods: [
      {
        method,
        asset: "JPY",
        billingModel: "postpaid",
        minAmount: "1",
        maxAmount: "1000",
        supportsStanding: true,
        maxWindowSeconds: 3600,
        supportsTopUp: true,
        refundPolicy: "none",
        autonomous: true,
      },
    ],
  });
  const checkout = new SubscriptionCheckout(store, authorize, {
    now: () => at,
    newOrderId: () => "yen-order-1",
    terms: () => terms,
    management: () => ({
      currency: "JPY",
      priceVersion: "yen-1",
      runnerUnit: "runner-minute",
      stateUnit: "MiB-hour",
      runnerUnitMicros: 1_000_000,
      stateUnitMicros: 2,
    }),
    paymentMethodUsable: function* () {
      yield* [];
      return true;
    },
    runtime: {
      domain,
      method,
      hostOrigin: "https://host.example.test",
      backingConfirmed: function* () {
        yield* [];
        return true;
      },
    },
  });
  return { store, domain, checkout, ledger: new BillingLedger(store, authorize) };
}

test("JPY terms require an explicit whole-yen base and matching allowance asset", () => {
  const rates = {
    management: {
      runner: { unit: "minute", unitMicros: 1 },
      state: { unit: "byte", unitMicros: 2 },
    },
  };
  const valid = { ...terms, rates };
  expect(validCheckoutTerms(valid, ["management"])).toBe(true);
  expect(validCheckoutTerms({ ...valid, monthlyBaseMicros: 100_000_001 }, ["management"])).toBe(
    false,
  );
  expect(validCheckoutTerms({ ...valid, minimumMicros: 1 }, ["management"])).toBe(false);
  expect(validCheckoutTerms({ ...valid, currency: "USD" }, ["management"])).toBe(false);
  expect(validCheckoutTerms({ ...valid, extra: true }, ["management"])).toBe(false);
  const f = fixture();
  const original = f.domain.methods[0];
  if (!original) throw new Error("Missing test method");
  expect(
    () =>
      new Settlement({
        ...f.domain.config,
        methods: [{ ...original, asset: "USD" }],
      }),
  ).toThrow();
  expect(
    () =>
      new Settlement({
        ...f.domain.config,
        methods: [{ ...original, minAmount: "0.00000001" }],
      }),
  ).toThrow();
  const offered = f.domain.config.offerings[0];
  if (!offered) throw new Error("Missing test Offering");
  expect(
    () =>
      new Settlement({
        ...f.domain.config,
        offerings: [
          {
            ...offered,
            components: [{ id: "create", kind: "action", action: "create", price: "0.00000001" }],
          },
        ],
      }),
  ).toThrow();
});

test("funded JPY checkout quotes full prices and opens runtime headroom after base", async () => {
  const f = fixture();
  await f.store.transact(principal.organization, function* () {
    yield* creditWallet({
      organization: principal.organization,
      operationId: "credit-1",
      paymentId: "test-payment-1",
      currency: "JPY",
      amountMicros: 300_000_000,
    });
  });
  const before = await f.checkout.current(principal, principal.organization);
  expect(before.consent).toBeNull();
  expect(before.wallet?.currency).toBe("JPY");
  await expect(
    f.checkout.quote(principal, principal.organization, {
      services: ["management", "runtime"],
      maximumMicros: 100_000_000,
      paymentMethodId: "pm-a",
    }),
  ).rejects.toMatchObject({ status: 400 });
  const order = await f.checkout.quote(principal, principal.organization, {
    services: ["management", "runtime"],
    maximumMicros: 200_000_000,
    paymentMethodId: "pm-a",
  });
  expect(order.consent.monthlyBaseMicros).toBe(100_000_000);
  expect(order.terms.runtimeAllowance).toMatchObject({ asset: "JPY", maximumAmount: "100" });
  expect("rates" in order.terms && order.terms.rates.runtime?.[0]?.components.length).toBe(2);
  const tampered = structuredClone(order.terms);
  if (tampered.currency === "JPY") tampered.monthlyBaseMicros = 101_000_000;
  await expect(
    f.checkout.approve(principal, principal.organization, {
      orderId: order.id,
      accepted: true,
      services: order.services,
      terms: tampered,
      consent: order.consent,
    }),
  ).rejects.toMatchObject({ status: 409 });
  const approved = await f.checkout.approve(principal, principal.organization, {
    orderId: order.id,
    accepted: true,
    services: order.services,
    terms: order.terms,
    consent: order.consent,
  });
  expect(approved.state).toBe("approved");
  expect((await f.checkout.current(principal, principal.organization)).wallet?.balanceMicros).toBe(
    200_000_000,
  );
  const grant = await f.checkout.runtimeAuthorization(principal, principal.organization);
  expect(grant).toMatchObject({ asset: "JPY", maximumAmount: "100", chargeAllowed: true });
});

test("account HTTP exposes funded JPY status and rejects altered consent fields", async () => {
  const f = fixture();
  const baseUrl = "https://host.example.test/api/v1";
  const csrf = "yen-csrf-token-01234567890123456789";
  const fetch = createAccountApi({
    baseUrl,
    checkout: f.checkout,
    ledger: f.ledger,
    authenticate: async () => ({
      principal,
      audience: "web" as const,
      credential: "cookie" as const,
      csrfToken: csrf,
    }),
    now: () => at,
  });
  const request = (path: string, body?: unknown) =>
    fetch(
      new Request(`${baseUrl}/account${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Origin: "https://host.example.test",
          Cookie: "session=trusted",
          "X-CSRF-Token": csrf,
          "Idempotency-Key": "yen-quote-000001",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const newUsage = await request("/usage");
  expect(newUsage.status).toBe(200);
  expect(await newUsage.json()).toMatchObject({
    currency: "JPY",
    period: null,
    baseChargeMicros: 0,
    usageMicros: 0,
    projectedMicros: 0,
  });
  const status = await request("/status");
  expect(status.status).toBe(200);
  expect(await status.json()).toMatchObject({
    consent: null,
    wallet: { currency: "JPY", balanceMicros: 0, monthlyBaseMicros: 100_000_000 },
  });
  const quoted = await request("/quotes", {
    services: ["management"],
    maximumMicros: 100_000_000,
    paymentMethodId: "pm-a",
  });
  expect(quoted.status).toBe(201);
  const order = (await quoted.json()) as {
    id: string;
    services: ["management"];
    terms: object;
    consent: Record<string, unknown>;
  };
  const approval = {
    orderId: order.id,
    accepted: true,
    services: order.services,
    terms: order.terms,
    consent: order.consent,
  };
  expect(
    (
      await request(`/orders/${order.id}/approve`, {
        ...approval,
        consent: { ...order.consent, monthlyBaseMicros: 0 },
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await request(`/orders/${order.id}/approve`, {
        ...approval,
        consent: { ...order.consent, currency: "USD" },
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await request(`/orders/${order.id}/approve`, {
        ...approval,
        consent: { ...order.consent, extra: true },
      })
    ).status,
  ).toBe(400);
});

test("JPY free work needs a paid runtime subscription while deletion remains available", async () => {
  const f = fixture();
  const resource = { uid: "resource-1", settlement: null } as unknown as Resource;
  const operation = {
    id: "op-1",
    action: "create",
    createdAt: at,
    settlement: null,
  } as unknown as Operation;
  const accounting = {
    currency: "JPY" as const,
    ledger: f.ledger,
    priceVersion: terms.priceVersion,
    appFor: () => "app-1",
  };
  await expect(
    f.store.transact(principal.organization, () =>
      reserveAction(accounting, principal, resource, operation),
    ),
  ).rejects.toMatchObject({ status: 409, code: "billing-limit" });
  await f.store.transact(principal.organization, () =>
    reserveAction(accounting, principal, resource, { ...operation, action: "delete" }),
  );
});

test("JPY runtime authorization and zero-price work stop when only the base was funded", async () => {
  const f = fixture();
  await f.store.transact(principal.organization, () =>
    creditWallet({
      organization: principal.organization,
      operationId: "base-only-credit",
      paymentId: "base-only-payment",
      currency: "JPY",
      amountMicros: 100_000_000,
    }),
  );
  const order = await f.checkout.quote(principal, principal.organization, {
    services: ["runtime"],
    maximumMicros: 200_000_000,
    paymentMethodId: "pm-a",
  });
  await f.checkout.approve(principal, principal.organization, {
    orderId: order.id,
    accepted: true,
    services: order.services,
    terms: order.terms,
    consent: order.consent,
  });
  expect(
    (await f.checkout.current(principal, principal.organization)).wallet?.availableMicros,
  ).toBe(0);
  await expect(
    f.checkout.runtimeAuthorization(principal, principal.organization),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    f.store.transact(principal.organization, () =>
      reserveAction(
        {
          currency: "JPY",
          ledger: f.ledger,
          priceVersion: terms.priceVersion,
          appFor: () => "app-1",
        },
        principal,
        { uid: "res-1", settlement: null } as unknown as Resource,
        {
          id: "free-op",
          action: "create",
          createdAt: at,
          settlement: null,
        } as unknown as Operation,
      ),
    ),
  ).rejects.toMatchObject({ status: 409, code: "billing-limit" });
});

test("Settlement JPY summary excludes historical USD usage and receipts", async () => {
  const f = fixture();
  const usage: UsageRecord = {
    id: "usage-1",
    allowanceId: "allowance-1",
    resourceUid: "resource-1",
    operationId: "op-1",
    offering: { id: "hosting", revision: "r1" },
    kind: "action",
    componentId: "create",
    meter: null,
    quantity: null,
    periodStart: null,
    periodEnd: null,
    asset: "JPY",
    amount: "1",
    recordedAt: at,
  };
  await f.store.transact(principal.organization, function* () {
    yield* put("usage", "jpy", usage);
    yield* put("usage", "usd", { ...usage, id: "usage-2", asset: "USD", amount: "100" });
    yield* put("settlement_billed", "jpy", { issuedAt: at, asset: "JPY", amount: "2" });
    yield* put("settlement_billed", "usd", { issuedAt: at, asset: "USD", amount: "200" });
    yield* put("settlement_receipt", "1:usd", {
      id: "usd",
      kind: "invoice",
      issuedAt: at,
      asset: "USD",
      subtotal: "200",
      taxAmount: "0",
      total: "200",
      url: null,
    });
    yield* put("settlement_receipt", "2:jpy", {
      id: "jpy",
      kind: "invoice",
      issuedAt: at,
      asset: "JPY",
      subtotal: "2",
      taxAmount: "0",
      total: "2",
      url: null,
    });
  });
  const summary = await f.store.transact(principal.organization, () =>
    f.domain.summary(true, principal.organization, at),
  );
  expect(summary.currencies).toEqual([
    {
      asset: "JPY",
      estimatedSpend: "1",
      billedSpend: "2",
      availableBalance: "0",
      activeAllowances: 0,
    },
  ]);
  expect(summary.latestReceipts.map((receipt) => receipt.id)).toEqual(["jpy"]);
});

test("trusted JPY management quote reserves and settles against the funded wallet", async () => {
  const f = fixture();
  await f.store.transact(principal.organization, () =>
    creditWallet({
      organization: principal.organization,
      operationId: "management-credit",
      paymentId: "management-payment",
      currency: "JPY",
      amountMicros: 300_000_000,
    }),
  );
  const order = await f.checkout.quote(principal, principal.organization, {
    services: ["management"],
    maximumMicros: 200_000_000,
    paymentMethodId: "pm-a",
  });
  await f.checkout.approve(principal, principal.organization, {
    orderId: order.id,
    accepted: true,
    services: order.services,
    terms: order.terms,
    consent: order.consent,
  });
  const baseUrl = "https://host.example.test/api/v1";
  const api = createManagementApi({
    baseUrl,
    store: f.store,
    ledger: f.ledger,
    now: () => "2026-12-14T00:00:01.000Z",
    verifyMachineCredential: async () => ({
      audience: "management-metering",
      principal,
      sourceId: "hosted-management",
    }),
    priceCatalog: () => ({
      currency: "JPY",
      priceVersion: "yen-1",
      runnerUnit: "runner-minute",
      stateUnit: "MiB-hour",
      runnerUnitMicros: 1_000_000,
      stateUnitMicros: 2,
    }),
    ownsWork: function* () {
      yield* [];
      return true;
    },
    verifyMeasurement: function* () {
      yield* [];
      return true;
    },
  });
  const request = (path: string, body?: unknown) =>
    api(
      new Request(`${baseUrl}/management/metering/quotes${path}`, {
        method: "POST",
        headers: {
          Authorization: "Bearer machine",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const quoted = await request("", {
    workId: "yen-work-1",
    appId: "app-1",
    meter: "hosted-runner",
    maxUnits: 2,
  });
  expect(quoted.status).toBe(201);
  const quote = (await quoted.json()) as { id: string; currency: string; maximumMicros: number };
  expect(quote).toMatchObject({ currency: "JPY", maximumMicros: 2_000_000 });
  expect((await request(`/${quote.id}/reserve`)).status).toBe(200);
  expect((await request(`/${quote.id}/finalize`, { units: 1 })).status).toBe(200);
  expect((await f.checkout.current(principal, principal.organization)).wallet?.balanceMicros).toBe(
    199_000_000,
  );
});

test("standing resource receipt uses JPY and excludes wallet base and management", async () => {
  const f = fixture();
  const periodStart = at;
  const invoice: Invoice = {
    currency: "JPY",
    baseChargeMicros: 100_000_000,
    periodStart,
    periodEnd: "2027-01-14T00:00:00.000Z",
    usageMicros: 3_000_000,
    minimumAdjustmentMicros: 0,
    totalMicros: 103_000_000,
    lineCount: 1,
    nextLine: null,
    lines: [],
    payment: "paid",
    paymentIntentKey: null,
  };
  await f.store.transact(principal.organization, function* () {
    const a = yield* f.domain.open(
      true,
      "open-yen-receipt-0001",
      "digest",
      "allowance-1",
      {
        method,
        asset: "JPY",
        maxAmount: "100",
      },
      at,
      true,
    );
    a.chargedAmount = "2";
    yield* put("allowance", a.id, a);
    yield* put(ATTRIBUTION, "resource-op", { allowanceId: a.id, uid: "resource-1" });
    yield* accrueStanding(periodStart, "resource-op", 2_000_000);
    yield* issueStanding(invoice, at, null);
  });
  const receipt = await f.store.transact(principal.organization, function* () {
    return (yield* scan<{ asset: string; total: string }>("settlement_receipt", "", null, 10))[0]
      ?.value;
  });
  expect(receipt).toMatchObject({ asset: "JPY", total: "2" });
  const allowance = await f.store.transact(principal.organization, () =>
    get<{ billedAmount: string }>("allowance", "allowance-1"),
  );
  expect(allowance?.billedAmount).toBe("2");
});

test("readback follows approved yen terms when the sales catalog raises the base or changes currency", async () => {
  const f = fixture();
  const org = principal.organization;
  await f.store.transact(org, () =>
    creditWallet({
      organization: org,
      amountMicros: 500_000_000,
      currency: "JPY",
      operationId: "deposit",
      paymentId: "confirmed",
    }),
  );
  const order = await f.checkout.quote(principal, org, {
    services: ["management"],
    maximumMicros: 200_000_000,
    paymentMethodId: "pm-a",
  });
  const ack = {
    orderId: order.id,
    accepted: true as const,
    terms: order.terms,
    services: order.services,
    consent: order.consent,
  };
  const approval = await f.checkout.approve(principal, org, ack);
  const original = await f.checkout.current(principal, org);
  expect(original.wallet).toMatchObject({
    monthlyBaseMicros: 100_000_000,
    balanceMicros: 400_000_000,
  });
  const changed: CheckoutCatalog[] = [
    {
      ...terms,
      currency: "JPY",
      minimumMicros: 0,
      monthlyBaseMicros: 150_000_000,
      priceVersion: "new-yen",
    },
    {
      currency: "USD",
      minimumMicros: 2_000_000,
      taxMode: "inclusive",
      priceVersion: "new-usd",
      billingPeriod: "utc-monthly-anniversary",
    },
  ];
  for (const catalog of changed) {
    const reopened = new SubscriptionCheckout(f.store, authorize, {
      now: () => at,
      terms: () => catalog,
      paymentMethodUsable: function* () {
        yield* [];
        return true;
      },
    });
    expect(await reopened.current(principal, org)).toEqual({ ...original, quoteUnavailable: true });
    expect(await reopened.approve(principal, org, ack)).toEqual(approval);
  }
  expect((await f.ledger.usageBreakdown(principal, org, at)).projectedMicros).toBe(100_000_000);
});
