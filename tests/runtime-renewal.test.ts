import { expect, test } from "bun:test";
import { advanceWalletStatements } from "../src/billing/ledger.ts";
import { YEN } from "../src/billing/wallet.ts";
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
