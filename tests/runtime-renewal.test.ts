import { expect, test } from "bun:test";
import { type RuntimeGrantRequest, RuntimeMeterAllocator } from "../src/billing/allocation.ts";
import { type CheckoutOptions, SubscriptionCheckout } from "../src/billing/checkout.ts";
import { POLL_MS, type CollectionRail } from "../src/billing/collection.ts";
import { advanceWalletStatements, BillingLedger, type Service } from "../src/billing/ledger.ts";
import { BINDING, type Grant, postRuntimeCharge } from "../src/billing/runtime-renewal.ts";
import { YEN } from "../src/billing/wallet.ts";
import type { Authorize } from "../src/core/access.ts";
import { type MeterReading, Settlement } from "../src/settlement/domain.ts";
import type { Offering } from "../src/settlement/model.ts";
import { get, put } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";
import {
  buyer,
  completed,
  method,
  next,
  nextEnd,
  organization,
  renewal,
  renewalFixture,
} from "./runtime-renewal-fixture.ts";

function fixture(options?: Parameters<typeof renewalFixture>[1]) {
  return renewalFixture(memoryStore(), options);
}

test("approved renewal replenishes only prior charged JPY usage and replays once", async () => {
  const f = fixture();
  await f.credit(400);
  const order = await f.quote();
  expect(order.terms.runtimeAllowance).toMatchObject({
    asset: "JPY",
    maximumAmount: "100",
    renewal: "monthly-usage-v1",
  });
  await f.approve(order);
  expect(await f.status()).toMatchObject({
    runtimeRenewal: { policy: "monthly-usage-v1", replenishedAmount: "0" },
  });
  const grantId = (await f.checkout.runtimeAuthorization(buyer, organization)).id;
  const charged = await f.charge(grantId, "first", 80 * YEN);
  await charged.settle(completed);
  expect(await f.allowance(grantId)).toMatchObject({
    maxAmount: "100",
    chargedAmount: "80",
    availableAmount: "20",
  });
  f.time(renewal);
  expect(await Promise.all([f.renew(), f.renew()])).toEqual([nextEnd, nextEnd]);
  expect(await f.allowance(grantId)).toMatchObject({
    maxAmount: "180",
    chargedAmount: "80",
    availableAmount: "100",
  });
  expect(await f.status()).toMatchObject({
    runtimeRenewal: { policy: "monthly-usage-v1", replenishedAmount: "80" },
    wallet: { balanceMicros: 120 * YEN, fundedThrough: nextEnd },
  });
  expect(f.calls).toEqual([
    {
      allowanceId: grantId,
      periodStart: next,
      previousMaximum: "100",
      addAmount: "80",
      maximumAmount: "180",
    },
  ]);
  await (await f.charge(grantId, "same-period", 80 * YEN, "2026-02-14T00:00:02.000Z")).settle(
    "2026-02-14T00:00:03.000Z",
  );
  f.time("2026-02-14T00:00:04.000Z");
  expect(await f.renew()).toBe(nextEnd);
  expect((await f.allowance(grantId)).maxAmount).toBe("180");
  expect(f.calls).toHaveLength(1);
});

test("renewal policy is part of the exact approval echo", async () => {
  const f = fixture();
  await f.credit(300);
  const order = await f.quote();
  const changed = structuredClone(order.terms);
  if (!changed.runtimeAllowance) throw new Error("Expected runtime terms");
  (changed.runtimeAllowance as unknown as Record<string, unknown>).renewal = "other";
  await expect(
    f.checkout.approve(buyer, organization, {
      orderId: order.id,
      accepted: true,
      services: order.services,
      terms: changed,
      consent: order.consent,
    }),
  ).rejects.toMatchObject({ status: 409 });
  const removed = structuredClone(order.terms);
  if (!removed.runtimeAllowance) throw new Error("Expected runtime terms");
  delete (removed.runtimeAllowance as unknown as Record<string, unknown>).renewal;
  await expect(
    f.checkout.approve(buyer, organization, {
      orderId: order.id,
      accepted: true,
      services: order.services,
      terms: removed,
      consent: order.consent,
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect((await f.status()).consent).toBeNull();
  expect(await f.store.transact(organization, () => f.domain.allowances(true))).toEqual([]);
  await f.approve(order);
  expect((await f.status()).active.runtime).toBe(true);
});

test("legacy JPY order without opt-in retains its fixed lifetime Allowance", async () => {
  const f = fixture({ optIn: false });
  await f.credit(400);
  const order = await f.quote();
  expect(order.terms.runtimeAllowance).toEqual({
    method,
    asset: "JPY",
    maximumAmount: "100",
  });
  await f.approve(order);
  const grantId = (await f.checkout.runtimeAuthorization(buyer, organization)).id;
  const charged = await f.charge(grantId, "legacy", 80 * YEN);
  await charged.settle(completed);
  f.time(renewal);
  expect(await f.renew()).toBe(nextEnd);
  expect(await f.allowance(grantId)).toMatchObject({
    maxAmount: "100",
    chargedAmount: "80",
    availableAmount: "20",
  });
  expect(Object.hasOwn(await f.status(), "runtimeRenewal")).toBe(false);
  expect(f.calls).toEqual([]);
});

test("a method without top-up support cannot put renewal authority into the order", async () => {
  const f = fixture({ topUp: false });
  await f.credit(400);
  const order = await f.quote();
  expect(order.terms.runtimeAllowance).toEqual({ method, asset: "JPY", maximumAmount: "100" });
  await f.approve(order);
  const id = (await f.checkout.runtimeAuthorization(buyer, organization)).id;
  await (await f.charge(id, "no-topup", 80 * YEN)).settle(completed);
  f.time(renewal);
  expect(await f.advance()).toEqual({ end: nextEnd, retry: false });
  expect((await f.allowance(id)).maxAmount).toBe("100");
  expect(f.calls).toEqual([]);
});

test("declined backing and manually inflated Allowance never gain authorization", async () => {
  const denied = fixture();
  await denied.credit(400);
  await denied.approve(await denied.quote());
  const id = (await denied.checkout.runtimeAuthorization(buyer, organization)).id;
  await (await denied.charge(id, "declined", 80 * YEN)).settle(completed);
  denied.time(renewal);
  denied.backing(false);
  expect(await denied.advance()).toEqual({ end: nextEnd, retry: true });
  expect((await denied.allowance(id)).maxAmount).toBe("100");
  expect(await denied.status()).toMatchObject({
    wallet: { balanceMicros: 120 * YEN, fundedThrough: nextEnd },
    runtimeRenewal: { replenishedAmount: "0" },
  });
  denied.backing(true);
  expect(await denied.advance()).toEqual({ end: nextEnd, retry: false });
  expect((await denied.allowance(id)).maxAmount).toBe("180");
  expect((await denied.status()).wallet?.balanceMicros).toBe(120 * YEN);

  const tampered = fixture();
  await tampered.credit(400);
  await tampered.approve(await tampered.quote());
  const otherId = (await tampered.checkout.runtimeAuthorization(buyer, organization)).id;
  await (await tampered.charge(otherId, "tampered", 80 * YEN)).settle(completed);
  await tampered.store.transact(organization, function* () {
    const a = yield* get<{ maxAmount: string; availableAmount: string }>("allowance", otherId);
    if (!a) throw new Error("Missing Allowance");
    yield* put("allowance", otherId, { ...a, maxAmount: "101", availableAmount: "21" });
  });
  tampered.time(renewal);
  await expect(tampered.advance()).rejects.toMatchObject({ code: "billing-conflict" });
  expect((await tampered.allowance(otherId)).maxAmount).toBe("101");
  await expect(tampered.checkout.runtimeAuthorization(buyer, organization)).rejects.toMatchObject({
    status: 404,
  });
});

test("full usage blocks unfunded renewal, then one authority recovery debits one base", async () => {
  const f = fixture({ price: "100" });
  await f.credit(400);
  await f.approve(await f.quote());
  const id = (await f.checkout.runtimeAuthorization(buyer, organization)).id;
  await (await f.charge(id, "full", 100 * YEN)).settle(completed);
  expect((await f.allowance(id)).availableAmount).toBe("0");
  f.time(renewal);
  f.backing(false);
  await expect(f.advance()).rejects.toMatchObject({ code: "runtime-renewal-unavailable" });
  expect(await f.status()).toMatchObject({
    wallet: { balanceMicros: 200 * YEN, fundedThrough: next },
  });
  expect((await f.allowance(id)).maxAmount).toBe("100");
  f.backing(true);
  expect(await f.advance()).toEqual({ end: nextEnd, retry: false });
  expect(await f.allowance(id)).toMatchObject({
    maxAmount: "200",
    chargedAmount: "100",
    availableAmount: "100",
  });
  expect(await f.status()).toMatchObject({
    wallet: { balanceMicros: 100 * YEN, fundedThrough: nextEnd },
    runtimeRenewal: { replenishedAmount: "100" },
  });
  expect(await f.advance()).toEqual({ end: nextEnd, retry: false });
  expect((await f.allowance(id)).maxAmount).toBe("200");
  expect((await f.status()).wallet?.balanceMicros).toBe(100 * YEN);
});

test("an unused hold replenishes only after its delayed prior-period capture", async () => {
  const f = fixture({ price: "30" });
  await f.credit(400);
  await f.approve(await f.quote());
  const id = (await f.checkout.runtimeAuthorization(buyer, organization)).id;
  const pending = await f.charge(id, "delayed", 30 * YEN);
  expect(await f.allowance(id)).toMatchObject({ maxAmount: "100", heldAmount: "30" });
  f.time(renewal);
  expect(await f.renew()).toBe(nextEnd);
  expect((await f.allowance(id)).maxAmount).toBe("100");
  expect(f.calls).toEqual([]);
  await pending.settle("2026-02-14T00:00:02.000Z");
  expect((await f.allowance(id)).chargedAmount).toBe("30");
  await f.renew();
  expect(await f.allowance(id)).toMatchObject({
    maxAmount: "130",
    chargedAmount: "30",
    availableAmount: "100",
  });
  expect(f.calls).toHaveLength(1);
});

test("cancelled old grant and sub-minimum usage do not replenish", async () => {
  const tiny = fixture({ price: "0.5" });
  await tiny.credit(400);
  await tiny.approve(await tiny.quote());
  const tinyId = (await tiny.checkout.runtimeAuthorization(buyer, organization)).id;
  await (await tiny.charge(tinyId, "tiny", 500_000)).settle(completed);
  tiny.time(renewal);
  expect(await tiny.advance()).toEqual({ end: nextEnd, retry: false });
  expect((await tiny.allowance(tinyId)).maxAmount).toBe("100");

  const old = fixture();
  await old.credit(400);
  await old.approve(await old.quote(["management", "runtime"]));
  const oldId = (await old.checkout.runtimeAuthorization(buyer, organization)).id;
  await (await old.charge(oldId, "old", 80 * YEN)).settle(completed);
  old.time("2026-01-14T00:00:03.000Z");
  await old.checkout.cancel(buyer, organization, {
    operationId: "cancel-runtime",
    service: "runtime",
  });
  old.time(renewal);
  expect(await old.renew()).toBe(nextEnd);
  expect((await old.allowance(oldId)).maxAmount).toBe("100");
  expect(old.calls).toEqual([]);
});

test("an all-held runtime-only grant waits for real prior work before charging a new month", async () => {
  const f = fixture({ price: "100" });
  await f.credit(500);
  await f.approve(await f.quote());
  const id = (await f.checkout.runtimeAuthorization(buyer, organization)).id;
  const pending = await f.charge(id, "all-held", 100 * YEN);
  f.time(next);
  const deadline = Date.parse(next) + 900_000;
  const inspect = (when: string) => advanceWalletStatements(f.store, organization, when, 6_000_000);
  expect(await inspect(next)).toBe(deadline);
  await expect(f.advance()).rejects.toMatchObject({ code: "runtime-renewal-unavailable" });
  expect(await f.status()).toMatchObject({
    wallet: { balanceMicros: 400 * YEN, reservedMicros: 100 * YEN, fundedThrough: next },
  });
  expect(f.calls).toHaveLength(0);
  expect(await inspect(renewal)).toBe(deadline);
  await pending.settle(renewal);
  f.time(new Date(deadline).toISOString());
  expect(await inspect(new Date(deadline).toISOString())).toBe(Date.parse(next) + 6_000_000_000);
  expect(await f.advance()).toEqual({ end: nextEnd, retry: false });
  expect(await f.status()).toMatchObject({
    wallet: { balanceMicros: 200 * YEN, reservedMicros: 0, fundedThrough: nextEnd },
  });
  expect((await f.allowance(id)).availableAmount).toBe("100");
  expect(f.calls).toHaveLength(1);
  expect(
    (await f.ledger.usageBreakdown(buyer, organization, new Date(deadline).toISOString()))
      .walletHistory?.statements,
  ).toEqual([]);
});

test("management remains funded without replenishing a pending full runtime hold", async () => {
  const f = fixture({ price: "100" });
  await f.credit(500);
  await f.approve(await f.quote(["management", "runtime"]));
  const id = (await f.checkout.runtimeAuthorization(buyer, organization)).id;
  const pending = await f.charge(id, "all-held", 100 * YEN);
  f.time(next);
  expect(await f.advance()).toEqual({ end: nextEnd, retry: false });
  expect(await f.ledger.serviceFunded(buyer, organization, "management", renewal)).toBe(true);
  expect((await f.status()).wallet?.balanceMicros).toBe(300 * YEN);
  expect(f.calls).toHaveLength(0);
  await pending.settle(renewal);
  f.time(renewal);
  expect(await f.advance()).toEqual({ end: nextEnd, retry: false });
  expect((await f.status()).wallet?.balanceMicros).toBe(200 * YEN);
  expect((await f.allowance(id)).maxAmount).toBe("200");
  expect(f.calls).toHaveLength(1);
});

function usdThresholdRenewalFixture(options: { minAmount?: string } = {}) {
  const org = "usd-renew-org";
  const who = { organization: org, actor: "owner", sessionId: null };
  const startAt = "2026-01-14T00:00:00.000Z";
  const meterStart = "2026-01-14T00:00:10.000Z";
  const meterEnd = "2026-01-14T00:00:20.000Z";
  const secondMonth = "2026-02-14T00:00:00.000Z";
  const thirdMonth = "2026-03-14T00:00:00.000Z";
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
        unitQuantity: "1",
        unitPrice: "1",
      },
    ],
    exitGraceSeconds: 60,
    acceptedMethods: [method],
    termsUrl: "https://example.test/terms",
  };
  const store = memoryStore();
  const auth: Authorize = function* () {
    yield* get("test", "auth");
    return { write: true, billing: true };
  };
  const ledger = new BillingLedger(store, auth);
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
        minAmount: options.minAmount ?? "0",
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
  const clock = { at: startAt };
  let backing = true;
  let replenishOk = true;
  let orderCounter = 0;
  let onCollect: (() => void) | null = null;
  const payments: string[] = [];
  const checkout = new SubscriptionCheckout(store, auth, {
    now: () => clock.at,
    newOrderId: () => `usd_order_${++orderCounter}`,
    management: () => ({
      priceVersion: "usd-v1",
      runnerUnit: "runner-minute",
      runnerUnitMicros: 10_000,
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
      replenishmentConfirmed: function* () {
        yield* get("test", "replenishment");
        return replenishOk;
      },
    },
  } satisfies CheckoutOptions);
  const rail: CollectionRail = {
    async lookup() {
      return null;
    },
    async collect(request) {
      payments.push(request.amount);
      onCollect?.();
      return { ...request, eventId: crypto.randomUUID(), outcome: "paid" };
    },
  };
  const allocator = new RuntimeMeterAllocator(store, ledger, settlement, "usd-v1", () => "app_1");
  async function startServices(services: Service[], maximumMicros = 4_000_000) {
    const order = await checkout.quote(who, org, {
      services,
      maximumMicros,
      paymentMethodId: "pm_usd",
    });
    await checkout.approve(who, org, {
      orderId: order.id,
      accepted: true,
      services: order.services,
      terms: order.terms,
      consent: order.consent,
    });
    await checkout.advanceCollection(org, rail);
    const grant = await store.transact(org, () => get<Grant>(BINDING, "current"));
    if (!grant) throw new Error("Missing runtime grant");
    await store.transact(org, function* () {
      const admitted = yield* settlement.preflight(
        org,
        offering.form,
        { offering: ref, allowanceId: grant.allowanceId },
        null,
        "create",
        false,
        startAt,
      );
      yield* settlement.acceptBinding(
        "res_1",
        admitted.settlement,
        startAt,
        admitted.holdAmount,
        "create_1",
        "create",
      );
      yield* put("resource", "res_1", {
        resource: { uid: "res_1", createdAt: startAt, confirmed: { generation: 1, spec: {} } },
      });
    });
    return grant;
  }
  async function spendRuntime(allowanceId: string, id: string, quantity: string) {
    const req: RuntimeGrantRequest = {
      id,
      resourceUid: "res_1",
      allowanceId,
      offering: ref,
      componentId: "requests",
      maxQuantity: quantity,
      periodStart: meterStart,
      periodEnd: meterEnd,
      reservedAt: startAt,
    };
    const reading: MeterReading = {
      measurementId: `reading_${id}`,
      resourceUid: "res_1",
      componentId: "requests",
      quantity,
      periodStart: meterStart,
      periodEnd: meterEnd,
      recordedAt: meterEnd,
    };
    await allocator.reserve(who, org, req);
    await allocator.record(org, id, reading, meterEnd);
  }
  return {
    org,
    who,
    store,
    ledger,
    settlement,
    checkout,
    rail,
    clock,
    payments,
    startAt,
    secondMonth,
    thirdMonth,
    startServices,
    spendRuntime,
    allowance: (id: string) => store.transact(org, () => settlement.allowance(true, id)),
    setBacking: (value: boolean) => {
      backing = value;
    },
    setReplenishOk: (value: boolean) => {
      replenishOk = value;
    },
    setOnCollect: (fn: (() => void) | null) => {
      onCollect = fn;
    },
  };
}

test("USD threshold-v1 management+runtime paid renewal commits on deferred replenishment and completes on retry", async () => {
  const f = usdThresholdRenewalFixture();
  const grant = await f.startServices(["management", "runtime"]);
  await f.spendRuntime(grant.allowanceId, "full", "2");
  expect((await f.allowance(grant.allowanceId)).availableAmount).toBe("0");

  f.clock.at = f.secondMonth;
  f.setBacking(false);
  expect(await f.checkout.collectionDueInMs(f.org)).toBe(0);

  const retryAt = await f.checkout.advanceCollection(f.org, f.rail);
  expect(retryAt).toBe(Date.parse(f.secondMonth) + POLL_MS);
  expect(f.payments).toEqual(["2", "4"]);
  // Management stays funded and Month 1 closes cleanly despite deferred runtime replenishment.
  expect(await f.ledger.serviceFunded(f.who, f.org, "management", f.secondMonth)).toBe(true);
  expect((await f.ledger.invoice(f.who, f.org, f.startAt)).totalMicros).toBe(4_000_000);
  expect((await f.checkout.current(f.who, f.org)).collection?.state).toBe("current");
  expect((await f.allowance(grant.allowanceId)).maxAmount).toBe("2");
  expect((await f.allowance(grant.allowanceId)).availableAmount).toBe("0");
  await expect(f.checkout.runtimeAuthorization(f.who, f.org)).rejects.toMatchObject({
    status: 404,
  });

  // Alarm honors retry backoff, re-tries without charging, and completes once backing recovers.
  expect(await f.checkout.collectionDueInMs(f.org)).toBe(POLL_MS);
  f.clock.at = new Date(Date.parse(f.secondMonth) + 30_000).toISOString();
  expect(await f.checkout.collectionDueInMs(f.org)).toBe(30_000);
  f.clock.at = new Date(Date.parse(f.secondMonth) + POLL_MS).toISOString();
  expect(await f.checkout.collectionDueInMs(f.org)).toBe(0);
  expect(await f.checkout.advanceCollection(f.org, f.rail)).toBe(Date.parse(f.clock.at) + POLL_MS);
  expect(f.payments).toEqual(["2", "4"]);

  // Early wake before retryAfter honors backoff deterministically without running replenishment.
  f.setBacking(true);
  const secondRetryAt = Date.parse(f.clock.at) + POLL_MS;
  expect(await f.checkout.advanceCollection(f.org, f.rail)).toBe(secondRetryAt);
  expect((await f.allowance(grant.allowanceId)).maxAmount).toBe("2");

  // Once retryAfter elapses, deferred replenishment completes without charging again.
  f.clock.at = new Date(secondRetryAt).toISOString();
  expect(await f.checkout.advanceCollection(f.org, f.rail)).toBe(Date.parse(f.thirdMonth));
  expect(f.payments).toEqual(["2", "4"]);
  expect(await f.allowance(grant.allowanceId)).toMatchObject({
    status: "active",
    maxAmount: "4",
    chargedAmount: "2",
    availableAmount: "2",
  });
  expect((await f.checkout.runtimeAuthorization(f.who, f.org)).maximumAmount).toBe("4");
  expect(await f.checkout.collectionDueInMs(f.org)).toBe(
    Date.parse(f.thirdMonth) - Date.parse(f.clock.at),
  );
  // Repeating advanceCollection mid-period does not charge or replenish again.
  expect(await f.checkout.advanceCollection(f.org, f.rail)).toBe(Date.parse(f.thirdMonth));
  expect(f.payments).toEqual(["2", "4"]);
});

test("USD threshold-v1 runtime-only renewal blocks before charging when availableAmount is 0 and replenishment cannot run", async () => {
  const f = usdThresholdRenewalFixture();
  const grant = await f.startServices(["runtime"]);
  await f.spendRuntime(grant.allowanceId, "full", "2");
  expect((await f.allowance(grant.allowanceId)).availableAmount).toBe("0");

  f.clock.at = f.secondMonth;
  f.setBacking(false);
  expect(await f.checkout.collectionDueInMs(f.org)).toBe(POLL_MS);
  expect(await f.checkout.advanceCollection(f.org, f.rail)).toBe(
    Date.parse(f.secondMonth) + POLL_MS,
  );
  expect(f.payments).toEqual(["2"]);
  expect(await f.ledger.serviceFunded(f.who, f.org, "runtime", f.secondMonth)).toBe(false);
  expect((await f.checkout.current(f.who, f.org)).collection).toMatchObject({
    state: "due",
    uncollectedUsage: "2",
  });

  // Also blocked when backing is true but replenishmentConfirmed returns false.
  f.setBacking(true);
  f.setReplenishOk(false);
  expect(await f.checkout.collectionDueInMs(f.org)).toBe(POLL_MS);
  expect(await f.checkout.advanceCollection(f.org, f.rail)).toBe(
    Date.parse(f.secondMonth) + POLL_MS,
  );
  expect(f.payments).toEqual(["2"]);

  // Once replenishment authority is ready, renewal charges once and restores full headroom.
  f.setReplenishOk(true);
  expect(await f.checkout.collectionDueInMs(f.org)).toBe(0);
  expect(await f.checkout.advanceCollection(f.org, f.rail)).toBe(Date.parse(f.thirdMonth));
  expect(f.payments).toEqual(["2", "4"]);
  expect(await f.ledger.serviceFunded(f.who, f.org, "runtime", f.secondMonth)).toBe(true);
  expect(await f.allowance(grant.allowanceId)).toMatchObject({
    status: "active",
    maxAmount: "4",
    availableAmount: "2",
  });
  expect((await f.checkout.runtimeAuthorization(f.who, f.org)).maximumAmount).toBe("4");
});

test("USD threshold-v1 runtime-only paid renewal does not wedge if backing drops between prepare and commit", async () => {
  const f = usdThresholdRenewalFixture();
  const grant = await f.startServices(["runtime"]);
  await f.spendRuntime(grant.allowanceId, "full", "2");

  f.clock.at = f.secondMonth;
  // Backing passes pre-check, then flips to false as the card capture confirms.
  f.setOnCollect(() => f.setBacking(false));
  const retryAt = await f.checkout.advanceCollection(f.org, f.rail);
  f.setOnCollect(null);
  expect(retryAt).toBe(Date.parse(f.secondMonth) + POLL_MS);
  expect(f.payments).toEqual(["2", "4"]);
  expect((await f.ledger.invoice(f.who, f.org, f.startAt)).totalMicros).toBe(4_000_000);
  expect((await f.checkout.current(f.who, f.org)).collection?.state).toBe("current");
  await expect(f.checkout.runtimeAuthorization(f.who, f.org)).rejects.toMatchObject({
    status: 404,
  });

  // Recovery honors retryAfter backoff and completes replenishment without charging again.
  f.setBacking(true);
  expect(await f.checkout.advanceCollection(f.org, f.rail)).toBe(
    Date.parse(f.secondMonth) + POLL_MS,
  );
  f.clock.at = new Date(Date.parse(f.secondMonth) + POLL_MS).toISOString();
  expect(await f.checkout.advanceCollection(f.org, f.rail)).toBe(Date.parse(f.thirdMonth));
  expect(f.payments).toEqual(["2", "4"]);
  expect(await f.allowance(grant.allowanceId)).toMatchObject({
    status: "active",
    maxAmount: "4",
    availableAmount: "2",
  });
  expect((await f.checkout.runtimeAuthorization(f.who, f.org)).maximumAmount).toBe("4");
});

test("roll clears stale retryAfter when postRuntimeCharge advances into a later period", async () => {
  const f = usdThresholdRenewalFixture();
  const grant = await f.startServices(["management", "runtime"]);
  await f.spendRuntime(grant.allowanceId, "m1", "2");
  f.clock.at = f.secondMonth;
  f.setBacking(false);
  expect(await f.checkout.advanceCollection(f.org, f.rail)).toBe(
    Date.parse(f.secondMonth) + POLL_MS,
  );
  const deferred = await f.store.transact(f.org, () => get<Grant>(BINDING, "current"));
  expect(deferred?.monthly?.retryAfter).toBe(Date.parse(f.secondMonth) + POLL_MS);

  // Advancing into a later period via postRuntimeCharge clears the prior period's retryAfter.
  await f.store.transact(f.org, () => postRuntimeCharge(grant.allowanceId, f.thirdMonth, 100_000));
  const rolled = await f.store.transact(f.org, () => get<Grant>(BINDING, "current"));
  expect(rolled?.monthly).toEqual({
    periodStart: f.thirdMonth,
    earlier: "2",
    current: "0.1",
    replenishedAmount: "0",
  });
});
