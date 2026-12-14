import { expect, test } from "bun:test";
import {
  SubscriptionCheckout,
  type CheckoutOptions,
  type CheckoutOrder,
} from "../src/billing/checkout.ts";
import { settleAction, reserveAction } from "../src/billing/runtime.ts";
import { BillingLedger, advanceWalletStatements, type Service } from "../src/billing/ledger.ts";
import { creditWallet, YEN } from "../src/billing/wallet.ts";
import type { Operation, Resource } from "../src/core/model.ts";
import { Settlement } from "../src/settlement/domain.ts";
import { decimal } from "../src/settlement/money.ts";
import { get, put } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const organization = "renew-org";
const buyer = { organization, actor: "buyer", sessionId: "session" };
const first = "2026-01-14T00:00:00.000Z";
const work = "2026-01-14T00:00:01.000Z";
const completed = "2026-01-14T00:00:02.000Z";
const next = "2026-02-14T00:00:00.000Z";
const renewal = "2026-02-14T00:00:01.000Z";
const nextEnd = "2026-03-14T00:00:00.000Z";
const method = "https://example.test/postpaid/1.0.0";
const form = "https://example.test/form/1.0.0";
const offering = { id: "runtime", revision: "r1" };
const grant = function* () {
  yield* [];
  return { write: true, billing: true };
};
type Replenishment = {
  allowanceId: string;
  periodStart: string;
  previousMaximum: string;
  addAmount: string;
  maximumAmount: string;
};

function fixture(options: { optIn?: boolean; topUp?: boolean; price?: string } = {}) {
  const store = memoryStore();
  const ledger = new BillingLedger(store, grant);
  let clock = first;
  let confirmed = true;
  let orderId = 0;
  const calls: Replenishment[] = [];
  const domain = new Settlement({
    currency: "JPY",
    taxMode: "inclusive",
    reconcileLimitSeconds: 6_000_000,
    usageDelayLimitSeconds: 6_000_000,
    active: [offering],
    offerings: [
      {
        ...offering,
        form,
        pricing: "metered",
        asset: "JPY",
        taxMode: "inclusive",
        billingPrecision: 6,
        components: [
          { id: "create", kind: "action", action: "create", price: options.price ?? "80" },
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
        maxWindowSeconds: null,
        supportsTopUp: options.topUp ?? true,
        refundPolicy: "none",
        autonomous: true,
      },
    ],
  });
  const runtime = {
    domain,
    method,
    hostOrigin: "https://host.example.test",
    backingConfirmed: function* () {
      yield* [];
      return true;
    },
    ...(options.optIn === false
      ? {}
      : {
          replenishmentConfirmed: function* (
            _organization: string,
            _order: Readonly<CheckoutOrder>,
            request: Readonly<Replenishment>,
          ) {
            yield* [];
            calls.push(structuredClone(request));
            return confirmed;
          },
        }),
  };
  const checkoutOptions: CheckoutOptions = {
    now: () => clock,
    newOrderId: () => `order-${++orderId}`,
    terms: () => ({
      currency: "JPY",
      minimumMicros: 0,
      monthlyBaseMicros: 100 * YEN,
      taxMode: "inclusive",
      priceVersion: "yen-v1",
      billingPeriod: "utc-monthly-anniversary",
    }),
    paymentMethodUsable: function* () {
      yield* [];
      return true;
    },
    management: () => ({
      currency: "JPY",
      priceVersion: "yen-v1",
      runnerUnit: "runner-minute",
      stateUnit: "MiB-hour",
      runnerUnitMicros: 1,
      stateUnitMicros: 2,
    }),
    runtime,
  };
  const checkout = new SubscriptionCheckout(store, grant, checkoutOptions);
  const credit = (yen: number, operationId = `credit-${yen}`) =>
    store.transact(organization, () =>
      creditWallet({
        organization,
        operationId,
        paymentId: `payment-${operationId}`,
        currency: "JPY",
        amountMicros: yen * YEN,
      }),
    );
  const quote = (services: Service[] = ["runtime"]) =>
    checkout.quote(buyer, organization, {
      services,
      maximumMicros: 200 * YEN,
      paymentMethodId: "method-1",
    });
  const approve = (order: CheckoutOrder) =>
    checkout.approve(buyer, organization, {
      orderId: order.id,
      accepted: true,
      services: order.services,
      terms: order.terms,
      consent: order.consent,
    });
  const allowance = async (id: string) =>
    store.transact(organization, () => domain.allowance(true, id));
  const status = () => checkout.current(buyer, organization);
  const renew = () => checkout.renewWalletPeriod(organization);
  const advance = () => checkout.advanceWalletPeriod(organization);
  async function charge(grantId: string, id: string, micros: number, at = work) {
    const uid = `resource-${id}`;
    const operationId = `operation-${id}`;
    const resource = { uid, settlement: null } as unknown as Resource;
    const operation = {
      id: operationId,
      resourceUid: uid,
      action: "create",
      createdAt: at,
      settlement: null,
    } as unknown as Operation;
    await store.transact(organization, function* () {
      const prepared = yield* domain.preflight(
        organization,
        form,
        { offering, allowanceId: grantId },
        null,
        "create",
        false,
        at,
      );
      const held = yield* domain.acceptBinding(
        uid,
        prepared.settlement,
        at,
        prepared.holdAmount,
        operationId,
        "create",
      );
      if (!held) throw new Error("Expected an action hold");
      if (held.holdAmount !== decimal(BigInt(micros) * 100n))
        throw new Error("Unexpected held price");
      yield* reserveAction(
        { currency: "JPY", ledger, priceVersion: "yen-v1", appFor: () => "app-1" },
        buyer,
        resource,
        { ...operation, settlement: held },
      );
    });
    const settle = async (when: string) =>
      store.transact(organization, function* () {
        const captured = yield* domain.complete(operationId, uid, true, when);
        if (captured?.status !== "captured") throw new Error("Expected capture");
        yield* settleAction({ ...operation, settlement: captured }, when);
      });
    return { settle };
  }
  return {
    store,
    ledger,
    domain,
    checkout,
    calls,
    credit,
    quote,
    approve,
    allowance,
    status,
    renew,
    advance,
    charge,
    time: (at: string) => {
      clock = at;
    },
    backing: (value: boolean) => {
      confirmed = value;
    },
  };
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
