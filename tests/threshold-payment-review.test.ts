import { expect, test } from "bun:test";
import type { CollectionRail, CollectionReceipt, CollectionRequest } from "../src/index.ts";
import { collectionHead } from "../src/billing/collection.ts";
import { fixture, next, agreement } from "./threshold-contract.ts";
import { memoryStore } from "./memory.ts";
import { get } from "../src/storage/transaction.ts";

function rig() {
  const f = fixture(memoryStore());
  const methods = new Set(["mock", "new", "third"]);
  f.options.paymentMethodUsable = function* (_principal, _organization, method) {
    return methods.has(method) && !(yield* get("test", "revoked-method"));
  };
  let outcome: CollectionReceipt["outcome"] = "paid";
  const receipts = new Map<string, CollectionReceipt>();
  const debits: CollectionRequest[] = [];
  const rail: CollectionRail = {
    async lookup(key) {
      return receipts.get(key) ?? null;
    },
    async collect(request) {
      const existing = receipts.get(request.externalKey);
      if (existing) return existing;
      const receipt = { ...request, eventId: `event-${receipts.size}`, outcome };
      receipts.set(request.externalKey, receipt);
      debits.push(request);
      return receipt;
    },
  };
  return {
    ...f,
    methods,
    rail,
    receipts,
    debits,
    setOutcome(value: typeof outcome) {
      outcome = value;
    },
  };
}

test("scheduler releases only a confirmed waived renewal after cancellation and closes once", async () => {
  for (const { usage, withFloor, declineAfterCancellation } of [
    { usage: 0, withFloor: false, declineAfterCancellation: false },
    { usage: 500_000, withFloor: true, declineAfterCancellation: true },
    { usage: 999_999, withFloor: true, declineAfterCancellation: false },
    { usage: 5_001, withFloor: true, declineAfterCancellation: true },
  ]) {
    const f = rig();
    if (withFloor) {
      f.options.terms = () => ({
        currency: "USD",
        collectionMode: "threshold-v1",
        taxMode: "inclusive",
        minimumMicros: 0,
        monthlyBaseMicros: 2_000_000,
        thresholdMicros: 10_000_000,
        cardMinimumMicros: 1_000_000,
        priceVersion: "new-usd",
        billingPeriod: "utc-monthly-anniversary",
      });
    }
    const order = await f.quote();
    await f.approve(order);
    await f.advance(f.rail);
    if (usage) {
      f.clock.at = "2026-01-31T12:01:00.000Z";
      await f.reserve("waived-tail", usage);
      await f.settle("waived-tail", usage);
    }
    f.clock.at = next;
    f.setOutcome(declineAfterCancellation ? "pending" : "failed");
    await f.advance(f.rail);
    if (!declineAfterCancellation) {
      expect(await f.checkout.collectionDueInMs("org")).toBeNull();
      await f.advance(f.rail);
      expect(f.debits).toHaveLength(2);
    }
    await f.cancel();
    if (declineAfterCancellation) {
      expect(await f.checkout.collectionDueInMs("org")).toBeGreaterThan(0);
      const pending = f.debits.at(-1);
      if (!pending) throw new Error("Missing renewal attempt");
      f.receipts.set(pending.externalKey, {
        ...pending,
        eventId: "definitive-decline",
        outcome: "failed",
      });
      await f.advance(f.rail);
    }
    const head = await f.store.transact("org", () => collectionHead());
    expect(head).toMatchObject({ sequence: 2, outstanding: 2 });
    expect((await f.current()).collection?.recent[0]).toMatchObject({
      kind: "renewal",
      status: "failed",
    });
    expect(await f.checkout.collectionDueInMs("org")).toBe(0);
    expect(await f.store.transact("org", () => collectionHead())).toEqual(head);
    await expect(f.quote()).rejects.toMatchObject({ code: "billing-conflict" });
    expect(f.debits).toHaveLength(2);
    await f.advance(f.rail);
    expect(await f.checkout.collectionDueInMs("org")).toBeNull();
    expect((await f.store.transact("org", () => collectionHead()))?.outstanding).toBeNull();
    expect((await f.current()).collection?.recent[0]).toMatchObject({
      kind: "renewal",
      status: "failed",
    });
    const invoice = await f.ledger.invoice(f.who, "org", "2026-01-31T12:00:00.000Z");
    expect(invoice.totalMicros).toBe(2_000_000);
    expect(invoice.payment).toBe("paid");
    await f.advance(f.rail);
    expect(f.debits).toHaveLength(2);
    expect((await f.quote()).id).toBeString();
  }

  const activation = rig();
  activation.setOutcome("failed");
  const order = await activation.quote();
  await activation.approve(order);
  await activation.advance(activation.rail);
  expect(await activation.checkout.collectionDueInMs("org")).toBeNull();
  await activation.advance(activation.rail);
  await expect(activation.quote()).rejects.toMatchObject({ code: "billing-conflict" });
  expect(activation.debits).toHaveLength(1);
});

test("active card review is charge-free, authorized, and fences stale quotes and ABA", async () => {
  const f = rig();
  const order = await f.quote();
  await f.approve(order);
  await f.advance(f.rail);
  expect(await f.checkout.reviewThresholdPayment(f.who, "org", null)).toBeNull();
  expect(await f.checkout.reviewThresholdPayment(f.who, "org", "mock")).toBeNull();
  const firstReview = await f.checkout.reviewThresholdPayment(f.who, "org", "new");
  expect(firstReview).toMatchObject({
    kind: "replace",
    priorPaymentMethodId: "mock",
    paymentMethodId: "new",
    charge: null,
    active: { management: true, runtime: false },
  });
  if (!firstReview) throw new Error("Missing replacement review");
  const stale = await f.checkout.reviewThresholdPayment(f.who, "org", "third");
  if (!stale) throw new Error("Missing stale review");
  await expect(
    f.checkout.applyThresholdPayment({ ...f.who, actor: "other" }, "org", firstReview),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    f.checkout.applyThresholdPayment({ ...f.who, organization: "other" }, "org", firstReview),
  ).rejects.toMatchObject({ status: 403 });
  await f.checkout.applyThresholdPayment(f.who, "org", firstReview);
  expect((await f.current()).consent?.paymentMethodId).toBe("new");
  expect((await f.checkout.approve(f.who, "org", agreement(order))).state).toBe("approved");
  expect(f.debits).toHaveLength(1);
  expect((await f.checkout.reviewThresholdPayment(f.who, "org", "third"))?.revision).toBe(
    firstReview.revision + 1,
  );
  await expect(f.checkout.applyThresholdPayment(f.who, "org", firstReview)).rejects.toMatchObject({
    code: "billing-conflict",
  });
  await expect(f.checkout.applyThresholdPayment(f.who, "org", stale)).rejects.toMatchObject({
    code: "billing-conflict",
  });
  const back = await f.checkout.reviewThresholdPayment(f.who, "org", "mock");
  if (!back) throw new Error("Missing reverse review");
  await f.checkout.applyThresholdPayment(f.who, "org", back);
  expect((await f.current()).consent?.paymentMethodId).toBe("mock");
  await expect(f.checkout.applyThresholdPayment(f.who, "org", firstReview)).rejects.toMatchObject({
    code: "billing-conflict",
  });
  f.methods.delete("new");
  expect(await f.checkout.reviewThresholdPayment(f.who, "org", "new")).toBeNull();
});

test("only a confirmed failed activation can be retried, with exact review and one new attempt", async () => {
  const f = rig();
  f.setOutcome("failed");
  const order = await f.quote();
  await f.approve(order);
  expect(await f.checkout.reviewThresholdPayment(f.who, "org", null)).toBeNull();
  expect(await f.checkout.reviewThresholdPayment(f.who, "org", "new")).toBeNull();
  await f.advance(f.rail);
  expect((await f.checkout.reviewThresholdPayment(f.who, "org", null))?.charge).toEqual({
    kind: "activation",
    amount: "2",
  });
  const retry = await f.checkout.reviewThresholdPayment(f.who, "org", "new");
  expect(retry).toMatchObject({
    kind: "retry",
    priorPaymentMethodId: "mock",
    paymentMethodId: "new",
    charge: { kind: "activation", amount: "2" },
    failedAttempt: {
      item: { sequence: 1, status: "failed" },
      request: { paymentMethodId: "mock" },
    },
  });
  if (!retry) throw new Error("Missing failure review");
  const forged = { ...retry, charge: null };
  await expect(f.checkout.applyThresholdPayment(f.who, "org", forged)).rejects.toMatchObject({
    code: "billing-conflict",
  });
  await f.checkout.applyThresholdPayment(f.who, "org", retry);
  await expect(f.checkout.applyThresholdPayment(f.who, "org", retry)).rejects.toMatchObject({
    code: "billing-conflict",
  });
  const head = await f.store.transact("org", () => collectionHead());
  expect(head?.sequence).toBe(2);
  f.setOutcome("paid");
  await f.advance(f.rail);
  expect((await f.checkout.approve(f.who, "org", agreement(order))).state).toBe("approved");
  expect((await f.current()).consent?.paymentMethodId).toBe("new");
  expect(f.debits.map((d) => [d.paymentMethodId, d.amount])).toEqual([
    ["mock", "2"],
    ["new", "2"],
  ]);
});

test("cancelled failed renewal reviews only its collectible tail, never a waived base", async () => {
  const f = rig();
  const order = await f.quote();
  await f.approve(order);
  await f.advance(f.rail);
  f.clock.at = "2026-01-31T12:01:00.000Z";
  await f.reserve("usage", 2_500_000);
  await f.settle("usage", 2_500_000);
  f.clock.at = next;
  f.setOutcome("failed");
  await f.advance(f.rail);
  const beforeCancellation = await f.checkout.reviewThresholdPayment(f.who, "org", "new");
  expect(beforeCancellation?.charge).toEqual({ kind: "renewal", amount: "4.5" });
  await f.cancel();
  if (!beforeCancellation) throw new Error("Missing renewal review");
  await expect(
    f.checkout.applyThresholdPayment(f.who, "org", beforeCancellation),
  ).rejects.toMatchObject({ code: "billing-conflict" });
  const review = await f.checkout.reviewThresholdPayment(f.who, "org", null);
  expect(review).toMatchObject({ kind: "retry", charge: { kind: "final", amount: "2.5" } });
  if (!review) throw new Error("Missing tail review");
  await f.checkout.applyThresholdPayment(f.who, "org", review);
  f.setOutcome("paid");
  await f.advance(f.rail);
  expect(f.debits.map((d) => d.amount)).toEqual(["2", "4.5", "2.5"]);

  const g = rig();
  const renewal = await g.quote();
  await g.approve(renewal);
  await g.advance(g.rail);
  g.clock.at = next;
  g.setOutcome("failed");
  await g.advance(g.rail);
  await g.cancel();
  expect(await g.checkout.reviewThresholdPayment(g.who, "org", null)).toBeNull();
  expect(await g.checkout.reviewThresholdPayment(g.who, "org", "new")).toBeNull();
});

test("an active threshold decline can replace its card; action-required cannot", async () => {
  const f = rig();
  const order = await f.quote();
  await f.approve(order);
  await f.advance(f.rail);
  f.clock.at = "2026-01-31T12:01:00.000Z";
  await f.reserve("threshold", 10_000_000);
  await f.settle("threshold", 10_000_000);
  f.setOutcome("action-required");
  await f.advance(f.rail);
  expect(await f.checkout.reviewThresholdPayment(f.who, "org", "new")).toBeNull();
  expect(await f.checkout.reviewThresholdPayment(f.who, "org", null)).toBeNull();
  expect(f.debits).toHaveLength(2);

  const g = rig();
  const activated = await g.quote();
  await g.approve(activated);
  await g.advance(g.rail);
  g.clock.at = "2026-01-31T12:01:00.000Z";
  await g.reserve("threshold", 10_000_000);
  await g.settle("threshold", 10_000_000);
  g.setOutcome("failed");
  await g.advance(g.rail);
  const review = await g.checkout.reviewThresholdPayment(g.who, "org", "new");
  expect(review?.charge).toEqual({ kind: "threshold", amount: "10" });
  if (!review) throw new Error("Missing threshold review");
  await g.checkout.applyThresholdPayment(g.who, "org", review);
  g.setOutcome("paid");
  await g.advance(g.rail);
  expect((await g.current()).consent?.paymentMethodId).toBe("new");
  expect(g.debits.map((d) => [d.paymentMethodId, d.amount])).toEqual([
    ["mock", "2"],
    ["mock", "10"],
    ["new", "10"],
  ]);
});
