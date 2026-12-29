import { expect, test } from "bun:test";
import {
  SubscriptionCheckout,
  type CheckoutApproval,
  type CheckoutOptions,
  type CheckoutCatalog,
} from "../src/billing/checkout.ts";
import { BillingLedger } from "../src/billing/ledger.ts";
import { openYenWallet } from "../src/billing/wallet.ts";
import type { Authorize, Principal } from "../src/core/access.ts";
import { get, put } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const owner: Principal = { organization: "org", actor: "owner", sessionId: "session-a" };
const other: Principal = { organization: "other", actor: "owner", sessionId: "session-b" };
const terms: CheckoutCatalog = {
  currency: "USD",
  taxMode: "inclusive",
  minimumMicros: 2_000_000,
  priceVersion: "test-revision-1",
  billingPeriod: "utc-monthly-anniversary",
};
const authorize: Authorize = function* (principal) {
  return (
    (yield* get<{ write: boolean; billing: boolean }>("test-rights", principal.actor)) ?? {
      write: true,
      billing: true,
    }
  );
};
function fixture() {
  const store = memoryStore();
  let now = "2026-01-31T12:30:00.000Z";
  let currentTerms = structuredClone(terms);
  let id = 0;
  const options: CheckoutOptions = {
    now: () => now,
    newOrderId: () => `order-${++id}`,
    ttlSeconds: 60,
    management: () => ({
      priceVersion: currentTerms.priceVersion,
      runnerUnit: "runner-minute",
      stateUnit: "MiB-hour",
      runnerUnitMicros: 300,
      stateUnitMicros: 8,
    }),
    terms: () => currentTerms,
    paymentMethodUsable: function* (_principal, _organization, method) {
      return (yield* get<boolean>("test-payment-method", method)) ?? false;
    },
  };
  const checkout = new SubscriptionCheckout(store, authorize, options);
  return {
    store,
    checkout,
    ledger: new BillingLedger(store, authorize),
    setTime: (value: string) => {
      now = value;
    },
    setTerms: (value: CheckoutCatalog) => {
      currentTerms = value;
    },
  };
}
async function allow(f: ReturnType<typeof fixture>) {
  await f.store.transact("org", function* () {
    yield* put("test-payment-method", "pm-a", true);
  });
}

test("trusted workspace scope restores only its own live quote and hides an unavailable retained method", async () => {
  const f = fixture();
  await f.store.transact("org", function* () {
    yield* put("test-payment-method", "pm-a", true);
    yield* put("test-payment-method", "pm-b", true);
  });
  const scope = "workspace-b";
  const unscoped = await f.checkout.quote(
    owner,
    "org",
    {
      services: ["management"],
      maximumMicros: 4_000_000,
      paymentMethodId: "pm-b",
    },
    "request-unscoped-001",
  );
  await expect(f.checkout.status(owner, "org", unscoped.id, scope)).rejects.toMatchObject({
    status: 404,
  });
  const quote = await f.checkout.quote(
    owner,
    "org",
    {
      services: ["management"],
      maximumMicros: 4_000_000,
      paymentMethodId: "pm-b",
    },
    "request-original-0001",
    65_536,
    scope,
  );
  expect((await f.checkout.context(owner, "org", scope)).pendingOrderId).toBe(quote.id);
  expect((await f.checkout.context(owner, "org", "workspace-a")).pendingOrderId).toBeNull();
  await expect(f.checkout.status(owner, "org", quote.id, "workspace-a")).rejects.toMatchObject({
    status: 404,
  });
  await expect(
    f.checkout.approve(owner, "org", approval(quote), "workspace-a"),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    f.checkout.quote(
      owner,
      "org",
      {
        services: ["management"],
        maximumMicros: 4_000_000,
        paymentMethodId: "pm-b",
      },
      "request-original-0001",
      65_536,
      "workspace-a",
    ),
  ).rejects.toMatchObject({ status: 404 });
  await f.checkout.approve(owner, "org", approval(quote), scope);
  expect((await f.checkout.context(owner, "org", scope)).pendingOrderId).toBeNull();
  expect(await f.checkout.context(owner, "org", scope)).toEqual({
    paymentMethodId: "pm-b",
    paymentMethodUnavailable: false,
    pendingOrderId: null,
  });
  await f.store.transact("org", function* () {
    yield* put("test-payment-method", "pm-b", false);
  });
  expect(await f.checkout.context(owner, "org", scope)).toEqual({
    paymentMethodId: null,
    paymentMethodUnavailable: true,
    pendingOrderId: null,
  });
  expect((await f.checkout.context(other, "other", scope)).pendingOrderId).toBeNull();
});
function approval(order: Awaited<ReturnType<SubscriptionCheckout["quote"]>>): CheckoutApproval {
  return {
    orderId: order.id,
    accepted: true,
    services: order.services,
    terms: order.terms,
    consent: order.consent,
  };
}

test("quote is an expiring, organization-bound order and does not start billing", async () => {
  const f = fixture();
  await allow(f);
  expect(await f.checkout.current(owner, "org")).toEqual({
    consent: null,
    active: { management: false, runtime: false },
    anchor: null,
  });
  expect(await f.ledger.usageBreakdown(owner, "org", "2026-01-31T12:30:00.000Z")).toEqual({
    asOf: "2026-01-31T12:30:00.000Z",
    period: null,
    active: { management: false, runtime: false },
    usageMicros: 0,
    reservedMicros: 0,
    projectedMicros: 0,
    minimumAdjustmentMicros: 0,
    byService: {
      management: { usageMicros: 0, reservedMicros: 0 },
      runtime: { usageMicros: 0, reservedMicros: 0 },
    },
    byApp: {},
    blocked: false,
  });
  const order = await f.checkout.quote(owner, "org", {
    services: ["runtime", "management"],
    maximumMicros: 10_000_000,
    paymentMethodId: "pm-a",
  });
  expect(order.services).toEqual(["management", "runtime"]);
  expect(order.consent.minimumMicros).toBe(2_000_000);
  expect(
    await f.store.transact("org", function* () {
      return yield* get("billing-account", "current");
    }),
  ).toBeNull();
  expect((await f.checkout.status(owner, "org", order.id)).state).toBe("pending");
  await expect(f.checkout.status(other, "org", order.id)).rejects.toMatchObject({
    code: "forbidden",
  });
  await expect(f.checkout.status(other, "other", order.id)).rejects.toMatchObject({
    code: "not-found",
  });
  f.setTime("2026-01-31T12:31:00.000Z");
  expect((await f.checkout.status(owner, "org", order.id)).state).toBe("expired");
  await expect(f.checkout.approve(owner, "org", approval(order))).rejects.toMatchObject({
    code: "billing-conflict",
  });
  expect((await f.checkout.current(owner, "org")).active.runtime).toBe(false);
});

test("exact explicit consent activates both services atomically with one minimum", async () => {
  const f = fixture();
  await allow(f);
  const order = await f.checkout.quote(owner, "org", {
    services: ["management", "runtime"],
    maximumMicros: 2_000_000,
    paymentMethodId: "pm-a",
  });
  await expect(
    f.checkout.approve(owner, "org", { ...approval(order), accepted: false as true }),
  ).rejects.toMatchObject({ code: "invalid-request" });
  await expect(
    f.checkout.approve(owner, "org", {
      ...approval(order),
      consent: { ...order.consent, maximumMicros: 10_000_000 },
    }),
  ).rejects.toMatchObject({ code: "billing-conflict" });
  expect((await f.checkout.current(owner, "org")).consent).toBeNull();
  expect((await f.checkout.approve(owner, "org", approval(order))).active).toEqual({
    management: true,
    runtime: true,
  });
  expect((await f.ledger.view(owner, "org", "2026-01-31T12:30:00.000Z")).projectedMicros).toBe(
    2_000_000,
  );
  f.setTime("2026-02-01T12:30:00.000Z");
  expect((await f.checkout.approve(owner, "org", approval(order))).state).toBe("approved");
  expect((await f.checkout.current(owner, "org")).active).toEqual({
    management: true,
    runtime: true,
  });
  expect(
    (await f.ledger.close(owner, "org", "2026-01-31T12:30:00.000Z", "2026-03-01T12:30:00.000Z"))
      .totalMicros,
  ).toBe(2_000_000);
});

test("stale prices, revoked payment method and lost billing membership reject approval", async () => {
  const f = fixture();
  await allow(f);
  const order = await f.checkout.quote(owner, "org", {
    services: ["runtime"],
    maximumMicros: 10_000_000,
    paymentMethodId: "pm-a",
  });
  f.setTerms({
    ...terms,
    priceVersion: "test-revision-2",
  });
  await expect(f.checkout.approve(owner, "org", approval(order))).rejects.toMatchObject({
    code: "billing-conflict",
  });
  f.setTerms(terms);
  await f.store.transact("org", function* () {
    yield* put("test-payment-method", "pm-a", false);
  });
  await expect(f.checkout.approve(owner, "org", approval(order))).rejects.toMatchObject({
    code: "payment-method-forbidden",
  });
  await f.store.transact("org", function* () {
    yield* put("test-payment-method", "pm-a", true);
    yield* put("test-rights", "owner", { write: true, billing: false });
  });
  await expect(f.checkout.approve(owner, "org", approval(order))).rejects.toMatchObject({
    code: "forbidden",
  });
  await f.store.transact("org", function* () {
    yield* put("test-rights", "owner", { write: true, billing: true });
  });
  expect((await f.checkout.approve(owner, "org", approval(order))).state).toBe("approved");
});

test("simultaneous device orders fence the losing approval and cancellation fences stale quotes", async () => {
  const f = fixture();
  await allow(f);
  const [first, second] = await Promise.all([
    f.checkout.quote(owner, "org", {
      services: ["runtime"],
      maximumMicros: 10_000_000,
      paymentMethodId: "pm-a",
    }),
    f.checkout.quote({ ...owner, sessionId: "session-b" }, "org", {
      services: ["runtime"],
      maximumMicros: 10_000_000,
      paymentMethodId: "pm-a",
    }),
  ]);
  const results = await Promise.allSettled([
    f.checkout.approve(owner, "org", approval(first)),
    f.checkout.approve({ ...owner, sessionId: "session-b" }, "org", approval(second)),
  ]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
  f.setTime("2026-01-31T12:30:01.000Z");
  const stopped = await f.checkout.cancel(owner, "org", {
    operationId: "cancel-1",
    service: "runtime",
  });
  expect(
    await f.checkout.cancel(owner, "org", { operationId: "cancel-1", service: "runtime" }),
  ).toEqual(stopped);
  expect((await f.checkout.current(owner, "org")).active.runtime).toBe(false);
  const losing = results[0].status === "rejected" ? first : second;
  await expect(f.checkout.approve(owner, "org", approval(losing))).rejects.toMatchObject({
    code: "billing-conflict",
  });
  const fresh = await f.checkout.quote(owner, "org", {
    services: ["runtime"],
    maximumMicros: 10_000_000,
    paymentMethodId: "pm-a",
  });
  expect((await f.checkout.approve(owner, "org", approval(fresh))).active.runtime).toBe(true);
});

test("one-sided cancellation preserves the other service and an existing contract is not bought twice", async () => {
  const f = fixture();
  await allow(f);
  const first = await f.checkout.quote(owner, "org", {
    services: ["runtime"],
    maximumMicros: 10_000_000,
    paymentMethodId: "pm-a",
  });
  await f.checkout.approve(owner, "org", approval(first));
  await expect(
    f.checkout.quote(owner, "org", {
      services: ["runtime"],
      maximumMicros: 10_000_000,
      paymentMethodId: "pm-a",
    }),
  ).rejects.toMatchObject({ code: "billing-conflict" });
  const management = await f.checkout.quote(owner, "org", {
    services: ["management"],
    maximumMicros: 10_000_000,
    paymentMethodId: "pm-a",
  });
  expect((await f.checkout.approve(owner, "org", approval(management))).active).toEqual({
    management: true,
    runtime: true,
  });
  f.setTime("2026-01-31T12:30:01.000Z");
  await f.checkout.cancel(owner, "org", {
    operationId: "cancel-management",
    service: "management",
  });
  expect((await f.checkout.current(owner, "org")).active).toEqual({
    management: false,
    runtime: true,
  });
  expect((await f.ledger.view(owner, "org", "2026-01-31T12:30:01.000Z")).projectedMicros).toBe(
    2_000_000,
  );
});

test("guarded cancellation cannot stop a replacement order and replays only the original intent", async () => {
  const f = fixture();
  await allow(f);
  const request = {
    services: ["management" as const],
    maximumMicros: 10_000_000,
    paymentMethodId: "pm-a",
  };
  const first = await f.checkout.quote(owner, "org", request);
  await f.checkout.approve(owner, "org", approval(first));
  f.setTime("2026-01-31T12:30:01.000Z");
  await expect(
    f.checkout.cancel(owner, "org", {
      operationId: "wrong-order",
      service: "management",
      expectedOrderId: "unknown-order",
    }),
  ).rejects.toMatchObject({ code: "billing-conflict" });
  expect((await f.checkout.current(owner, "org")).active.management).toBe(true);
  const original = await f.checkout.cancel(owner, "org", {
    operationId: "cancel-first",
    service: "management",
    expectedOrderId: first.id,
  });
  expect(original).toEqual({ service: "management", stoppedAt: "2026-01-31T12:30:01.000Z" });
  f.setTime("2026-01-31T12:30:02.000Z");
  const second = await f.checkout.quote(owner, "org", request);
  await f.checkout.approve(owner, "org", approval(second));
  expect(
    await f.checkout.cancel(owner, "org", {
      operationId: "cancel-first",
      service: "management",
      expectedOrderId: first.id,
    }),
  ).toEqual(original);
  for (const attempt of [
    { operationId: "stale-confirmation", expectedOrderId: first.id },
    { operationId: "cancel-first", expectedOrderId: second.id },
    { operationId: "cancel-first" },
  ]) {
    await expect(
      f.checkout.cancel(owner, "org", { service: "management", ...attempt }),
    ).rejects.toMatchObject({ code: "billing-conflict" });
  }
  expect((await f.checkout.current(owner, "org")).active.management).toBe(true);
  await f.store.transact("org", function* () {
    yield* put("test-rights", "owner", { write: false, billing: true });
  });
  await expect(
    f.checkout.cancel(owner, "org", {
      operationId: "cancel-first",
      service: "management",
      expectedOrderId: first.id,
    }),
  ).rejects.toMatchObject({ code: "forbidden" });
});

test("a pending order for the other service cannot approve after cancellation", async () => {
  const f = fixture();
  await allow(f);
  const runtime = await f.checkout.quote(owner, "org", {
    services: ["runtime"],
    maximumMicros: 10_000_000,
    paymentMethodId: "pm-a",
  });
  await f.checkout.approve(owner, "org", approval(runtime));
  const management = await f.checkout.quote(owner, "org", {
    services: ["management"],
    maximumMicros: 10_000_000,
    paymentMethodId: "pm-a",
  });
  f.setTime("2026-01-31T12:30:01.000Z");
  await f.checkout.cancel(owner, "org", { operationId: "cancel-runtime", service: "runtime" });
  await expect(f.checkout.approve(owner, "org", approval(management))).rejects.toMatchObject({
    code: "billing-conflict",
  });
  expect((await f.checkout.current(owner, "org")).active).toEqual({
    management: false,
    runtime: false,
  });
});

test("quote request ID returns the same order after time and price advance", async () => {
  const f = fixture();
  await allow(f);
  const request = {
    services: ["runtime" as const],
    maximumMicros: 10_000_000,
    paymentMethodId: "pm-a",
  };
  const first = await f.checkout.quote(owner, "org", request, "request-1");
  f.setTime("2026-01-31T12:32:00.000Z");
  f.setTerms({ ...terms, priceVersion: "test-revision-2" });
  expect(await f.checkout.quote(owner, "org", request, "request-1")).toEqual(first);
  await expect(
    f.checkout.quote(owner, "org", { ...request, maximumMicros: 2_000_000 }, "request-1"),
  ).rejects.toMatchObject({ code: "billing-conflict" });
  expect((await f.checkout.status(owner, "org", first.id)).state).toBe("expired");
  expect((await f.checkout.current(owner, "org")).consent).toBeNull();
});

test("usage breakdown maintains product and runtime app totals through reserve, settle and release", async () => {
  const f = fixture();
  await allow(f);
  const order = await f.checkout.quote(owner, "org", {
    services: ["management", "runtime"],
    maximumMicros: 10_000_000,
    paymentMethodId: "pm-a",
  });
  await f.checkout.approve(owner, "org", approval(order));
  const at = "2026-01-31T12:30:00.000Z";
  await f.ledger.reserve(owner, "org", {
    id: "management-1",
    service: "management",
    meter: "hosted-runner",
    appId: null,
    at,
    priceVersion: terms.priceVersion,
    amountMicros: 500_000,
  });
  await f.ledger.reserve(owner, "org", {
    id: "runtime-a",
    service: "runtime",
    meter: "resource",
    appId: "app-a",
    at,
    priceVersion: terms.priceVersion,
    amountMicros: 1_000_000,
  });
  await f.ledger.reserve(owner, "org", {
    id: "runtime-b",
    service: "runtime",
    meter: "resource",
    appId: "app-b",
    at,
    priceVersion: terms.priceVersion,
    amountMicros: 1_000_000,
  });
  await f.ledger.settle(owner, "org", "management-1", 500_000, at);
  await f.ledger.settle(owner, "org", "runtime-a", 1_000_000, at);
  await f.ledger.release(owner, "org", "runtime-b");
  const view = await f.ledger.usageBreakdown(owner, "org", at);
  expect(view).toMatchObject({
    asOf: at,
    period: { start: at, end: "2026-02-28T12:30:00.000Z" },
    active: { management: true, runtime: true },
    usageMicros: 1_500_000,
    reservedMicros: 0,
    projectedMicros: 2_000_000,
    minimumAdjustmentMicros: 500_000,
    byService: {
      management: { usageMicros: 500_000, reservedMicros: 0 },
      runtime: { usageMicros: 1_000_000, reservedMicros: 0 },
    },
    byApp: {
      "app-a": { usageMicros: 1_000_000, reservedMicros: 0 },
      "app-b": { usageMicros: 0, reservedMicros: 0 },
    },
  });
  await f.ledger.reserve(owner, "org", {
    id: "runtime-b-2",
    service: "runtime",
    meter: "resource",
    appId: "app-b",
    at,
    priceVersion: terms.priceVersion,
    amountMicros: 1_000_000,
  });
  expect(await f.ledger.usageBreakdown(owner, "org", at)).toMatchObject({
    projectedMicros: 2_500_000,
    minimumAdjustmentMicros: 0,
    byApp: { "app-b": { usageMicros: 0, reservedMicros: 1_000_000 } },
  });
  await f.ledger.reserve(owner, "org", {
    id: "runtime-prototype-key",
    service: "runtime",
    meter: "resource",
    appId: "constructor",
    at,
    priceVersion: terms.priceVersion,
    amountMicros: 10,
  });
  expect(
    Object.entries((await f.ledger.usageBreakdown(owner, "org", at)).byApp).find(
      ([id]) => id === "constructor",
    )?.[1],
  ).toEqual({
    usageMicros: 0,
    reservedMicros: 10,
  });
});

test("rejoining on a new catalog preserves common terms and fences time, replay and racing approvals", async () => {
  const f = fixture();
  await allow(f);
  await f.store.transact("org", () => put("test-payment-method", "pm-b", true));
  const input = { paymentMethodId: "pm-a", maximumMicros: 3_000_000 };
  const quote = (id: string, changes: Partial<typeof input> = {}) =>
    f.checkout.quote(owner, "org", { ...input, ...changes, services: ["management"] }, id);
  const initial = await f.checkout.quote(owner, "org", { ...input, services: ["runtime"] });
  const accept = (order: typeof initial) => f.checkout.approve(owner, "org", approval(order));
  await accept(initial);
  const next = { ...terms, priceVersion: "test-revision-2" };
  f.setTerms(next);
  const conflict = { code: "billing-conflict" };
  await expect(quote("other-running")).rejects.toMatchObject(conflict);
  const stopped = "2026-01-31T12:30:10.000Z";
  f.setTime(stopped);
  await f.checkout.cancel(owner, "org", { service: "runtime", operationId: "stop" });
  f.setTime("2026-01-31T12:29:59.999Z");
  await expect(quote("before-start")).rejects.toMatchObject(conflict);
  f.setTime("2026-01-31T12:30:09.999Z");
  await expect(quote("before-stop")).rejects.toMatchObject(conflict);
  f.setTime(stopped);
  await expect(quote("new-limit", { maximumMicros: 4_000_000 })).rejects.toMatchObject(conflict);
  await expect(quote("new-method", { paymentMethodId: "pm-b" })).rejects.toMatchObject(conflict);
  f.setTerms({ ...next, minimumMicros: next.minimumMicros + 1 });
  await expect(quote("new-minimum")).rejects.toMatchObject(conflict);
  f.setTerms(next);
  await expect(
    f.ledger.consent(owner, "org", "direct", {
      ...initial.consent,
      priceVersion: next.priceVersion,
    }),
  ).rejects.toMatchObject(conflict);
  const fresh = await quote("again");
  const other = await quote("other-device");
  expect(fresh.consent).toEqual({ ...initial.consent, priceVersion: next.priceVersion });
  expect((await f.checkout.current(owner, "org")).consent).toEqual(initial.consent);
  await expect(accept({ ...fresh, consent: initial.consent })).rejects.toMatchObject(conflict);
  f.setTerms(terms);
  await expect(accept(fresh)).rejects.toMatchObject(conflict);
  f.setTerms(next);
  expect((await accept(fresh)).active).toEqual({ management: true, runtime: false });
  await expect(accept(other)).rejects.toMatchObject(conflict);
  expect((await f.checkout.status(owner, "org", other.id)).state).toBe("expired");
  expect((await accept(initial)).order.consent).toEqual(initial.consent);
  expect((await quote("again")).id).toBe(fresh.id);
  expect(await f.checkout.current(owner, "org")).toEqual({
    consent: fresh.consent,
    anchor: initial.createdAt,
    active: { management: true, runtime: false },
  });
  f.setTerms({ ...next, priceVersion: "test-revision-3" });
  await expect(
    f.checkout.quote(owner, "org", { ...input, services: ["runtime"] }),
  ).rejects.toMatchObject(conflict);
});

test("an incoming yen wallet closes unapproved dollar quotes before a provider reply", async () => {
  const f = fixture();
  await allow(f);
  const scope = "workspace";
  const request = {
    services: ["management" as const],
    maximumMicros: 4_000_000,
    paymentMethodId: "pm-a",
  };
  const order = await f.checkout.quote(owner, "org", request, "early-dollar", 65_536, scope);
  expect((await f.checkout.context(owner, "org", scope)).pendingOrderId).toBe(order.id);
  await f.store.transact("org", () => openYenWallet("org"));
  expect((await f.checkout.status(owner, "org", order.id, scope)).state).toBe("expired");
  expect((await f.checkout.context(owner, "org", scope)).pendingOrderId).toBeNull();
  expect(await f.checkout.current(owner, "org")).toMatchObject({
    consent: null,
    quoteUnavailable: true,
    wallet: { currency: "JPY", monthlyBaseMicros: null, balanceMicros: 0 },
  });
  await expect(f.checkout.approve(owner, "org", approval(order), scope)).rejects.toMatchObject({
    status: 409,
  });
  await expect(f.checkout.quote(owner, "org", request)).rejects.toMatchObject({ status: 409 });
  await expect(f.ledger.consent(owner, "org", "usd-direct", order.consent)).rejects.toMatchObject({
    status: 409,
  });
  const usage = await f.ledger.usageBreakdown(owner, "org", "2026-01-31T12:30:00.000Z");
  expect(usage).toMatchObject({
    currency: "JPY",
    usageMicros: 0,
    projectedMicros: 0,
    period: null,
    active: { management: false, runtime: false },
    walletHistory: { statements: [], funding: [] },
  });
  await expect(f.checkout.quote(other, "other", request)).rejects.toMatchObject({ status: 403 });
  await f.store.transact("other", () => put("test-payment-method", "pm-a", true));
  expect((await f.checkout.quote(other, "other", request)).terms.currency).toBe("USD");
});

test("dollar agreements and replay stay readable if a newer catalog sells only yen", async () => {
  const f = fixture();
  await allow(f);
  const request = {
    services: ["management" as const],
    maximumMicros: 4_000_000,
    paymentMethodId: "pm-a",
  };
  const order = await f.checkout.quote(owner, "org", request);
  const approved = await f.checkout.approve(owner, "org", approval(order));
  const prior = await f.checkout.current(owner, "org");
  expect(prior.consent?.currency).toBe("USD");
  f.setTerms({
    currency: "JPY",
    taxMode: "inclusive",
    minimumMicros: 0,
    monthlyBaseMicros: 100_000_000,
    billingPeriod: "utc-monthly-anniversary",
    priceVersion: "yen-prices",
  });
  expect(await f.checkout.current(owner, "org")).toEqual({ ...prior, quoteUnavailable: true });
  expect(await f.checkout.approve(owner, "org", approval(order))).toEqual(approved);
  await expect(f.store.transact("org", () => openYenWallet("org"))).rejects.toMatchObject({
    status: 409,
  });
  expect((await f.checkout.current(owner, "org")).wallet).toBeUndefined();
});
