import { expect, test } from "bun:test";
import {
  Settlement,
  type CollectionRail,
  type CollectionReceipt,
  type CollectionRequest,
} from "../src/index.ts";
import { ORDER } from "../src/billing/approved-rates.ts";
import type { CheckoutOrder } from "../src/billing/checkout.ts";
import { activeOrderId, type Period } from "../src/billing/ledger.ts";
import { BINDING, type Grant } from "../src/billing/runtime-renewal.ts";
import { get, put, scan } from "../src/storage/transaction.ts";
import { agreement, fixture, first, next } from "./threshold-contract.ts";
import { memoryStore } from "./memory.ts";

function rig(withRuntime = false) {
  const f = fixture(memoryStore());
  const payments: CollectionRequest[] = [];
  const receipts = new Map<string, CollectionReceipt>();
  const rail: CollectionRail = {
    async lookup(key) {
      return receipts.get(key) ?? null;
    },
    async collect(request) {
      const prior = receipts.get(request.externalKey);
      if (prior) return prior;
      const receipt = { ...request, eventId: `event-${payments.length}`, outcome: "paid" as const };
      receipts.set(request.externalKey, receipt);
      payments.push(request);
      return receipt;
    },
  };
  if (withRuntime) {
    const method = "https://example.test/postpaid/1.0.0";
    const ref = { id: "runtime", revision: "r1" };
    const domain = new Settlement({
      currency: "USD",
      collectionMode: "threshold-v1",
      taxMode: "inclusive",
      offerings: [
        {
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
        },
      ],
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
      reconcileLimitSeconds: 60,
      usageDelayLimitSeconds: 60,
    });
    f.options.runtime = {
      domain,
      method,
      hostOrigin: "https://host.example.test",
      backingConfirmed: function* () {
        yield* get("test", "backing");
        return true;
      },
      replenishmentConfirmed: function* () {
        yield* get("test", "replenishment");
        return true;
      },
    };
  }
  return { ...f, payments, rail };
}

test("funded management cap amendment permits later runtime at the same cap without a second base", async () => {
  const f = rig(true);
  const original = await f.quote(2_000_000);
  expect((await f.approve(original)).state).toBe("collecting");
  await f.advance(f.rail);
  expect(f.payments.map((payment) => payment.amount)).toEqual(["2"]);
  const approvedOriginal = await f.store.transact("org", () =>
    get<CheckoutOrder>(ORDER, original.id),
  );
  const review = await f.checkout.reviewThresholdCap(f.who, "org", 12_000_000);
  expect(review).toMatchObject({
    previousMaximumMicros: 2_000_000,
    maximumMicros: 12_000_000,
    active: { management: true, runtime: false },
    period: { start: first, end: next },
    activeOrders: { management: original.id, runtime: null },
  });
  if (!review) throw new Error("Missing cap review");
  expect(await f.checkout.inspectThresholdCap(f.who, "org", 15_000_000)).toBe(true);
  expect(await f.checkout.readThresholdCapReview(f.who, "org", 12_000_000)).toEqual(review);
  expect(await f.checkout.readThresholdCapReview(f.who, "org", 15_000_000)).toBeNull();
  await f.checkout.applyThresholdCap(f.who, "org", review);
  expect(await f.checkout.readThresholdCapReview(f.who, "org", 12_000_000)).toBeNull();
  await expect(f.checkout.applyThresholdCap(f.who, "org", review)).rejects.toMatchObject({
    code: "billing-conflict",
  });
  expect((await f.current()).consent?.maximumMicros).toBe(12_000_000);
  expect(await f.store.transact("org", () => get<CheckoutOrder>(ORDER, original.id))).toEqual(
    approvedOriginal,
  );
  expect((await f.checkout.approve(f.who, "org", agreement(original))).state).toBe("approved");

  f.options.paymentMethodUsable = function* (_principal, _organization, method) {
    yield* get("test", "card");
    return method === "mock" || method === "new";
  };
  const card = await f.checkout.reviewThresholdPayment(f.who, "org", "new");
  if (!card) throw new Error("Missing card review");
  await f.checkout.applyThresholdPayment(f.who, "org", card);
  expect((await f.current()).consent?.paymentMethodId).toBe("new");

  const runtime = await f.checkout.quote(f.who, "org", {
    services: ["runtime"],
    maximumMicros: 12_000_000,
    paymentMethodId: "new",
  });
  expect(runtime.terms.runtimeAllowance?.maximumAmount).toBe("10");
  expect((await f.checkout.approve(f.who, "org", agreement(runtime))).state).toBe("approved");
  expect(f.payments).toHaveLength(1);
  // While the runtime is active the limit can go up, but not down.
  expect(await f.checkout.inspectThresholdCap(f.who, "org", 15_000_000)).toBe(true);
  expect(await f.checkout.reviewThresholdCap(f.who, "org", 11_000_000)).toBeNull();

  f.clock.at = next;
  await f.advance(f.rail);
  expect(f.payments.map((payment) => payment.amount)).toEqual(["2", "2"]);
  expect(f.payments[1]?.paymentMethodId).toBe("new");
  expect((await f.ledger.invoice(f.who, "org", first)).totalMicros).toBe(2_000_000);
  expect((await f.current()).active).toEqual({ management: true, runtime: true });
  expect((await f.current()).consent?.maximumMicros).toBe(12_000_000);

  f.clock.at = "2026-02-28T12:00:01.000Z";
  const oldGrant = await f.store.transact("org", () => get<Grant>(BINDING, "current"));
  if (!oldGrant) throw new Error("Missing runtime binding");
  await f.checkout.cancel(f.who, "org", { operationId: "stop-runtime", service: "runtime" });
  const second = await f.checkout.reviewThresholdCap(f.who, "org", 15_000_000);
  expect(second?.active).toEqual({ management: true, runtime: false });
  if (!second) throw new Error("Missing second cap review");
  await f.checkout.applyThresholdCap(f.who, "org", second);
  const rejoin = await f.checkout.quote(f.who, "org", {
    services: ["runtime"],
    maximumMicros: 15_000_000,
    paymentMethodId: "new",
  });
  expect((await f.checkout.approve(f.who, "org", agreement(rejoin))).state).toBe("approved");
  expect(rejoin.terms.runtimeAllowance?.maximumAmount).toBe("13");
  expect(
    (await f.store.transact("org", () => get<Grant>(BINDING, "current")))?.allowanceId,
  ).not.toBe(oldGrant.allowanceId);
  expect(f.payments).toHaveLength(2);
  expect((await f.checkout.approve(f.who, "org", agreement(runtime))).state).toBe("approved");
  expect((await f.current()).consent?.maximumMicros).toBe(15_000_000);
});

test("approved limit history survives later changes without recording a session or payment credential", async () => {
  const f = rig();
  const order = await f.quote(2_000_000);
  await f.approve(order);
  await f.advance(f.rail);
  const person = { ...f.who, sessionId: "cap-session" };
  const history = () =>
    f.store.transact("org", () =>
      scan<Record<string, unknown>>("billing-threshold-cap-history", "", null, 8),
    );
  let previousMaximumMicros = 2_000_000;
  const accepted: Record<string, unknown>[] = [];
  for (const maximumMicros of [12_000_000, 15_000_000, 5_000_000]) {
    const review = await f.checkout.reviewThresholdCap(person, "org", maximumMicros);
    if (!review) throw new Error("Missing limit review");
    const issuedAt = f.clock.at;
    f.clock.at = new Date(Date.parse(issuedAt) + 1000).toISOString();
    await f.checkout.applyThresholdCap(person, "org", review);
    await expect(f.checkout.applyThresholdCap(person, "org", review)).rejects.toMatchObject({
      code: "billing-conflict",
    });
    accepted.push({
      previousMaximumMicros,
      maximumMicros,
      revision: review.revision + 1,
      actor: person.actor,
      reviewId: review.reviewId,
      issuedAt,
      acceptedAt: f.clock.at,
      period: { start: first, end: next },
      orderId: order.id,
      priceVersion: review.consent.priceVersion,
      currency: "USD",
      reviewDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    previousMaximumMicros = maximumMicros;
    const rows = (await history()).map((row) => row.value);
    expect(rows).toEqual(accepted);
    expect(new Set(rows.map((r) => r.reviewDigest)).size).toBe(rows.length);
    expect(JSON.stringify(rows)).not.toContain("cap-session");
    expect(JSON.stringify(rows)).not.toContain("mock");
  }
  expect(f.payments.length).toBe(1);
  expect((await f.current()).consent?.maximumMicros).toBe(5_000_000);
});

test("an expired limit review or an occupied revision leaves consent and audit evidence unchanged", async () => {
  const f = rig();
  await f.approve(await f.quote(5_000_000));
  await f.advance(f.rail);
  const review = await f.checkout.reviewThresholdCap(f.who, "org", 6_000_000);
  if (!review) throw new Error("Missing expiring review");
  f.clock.at = new Date(Date.parse(first) + 300_000).toISOString();
  expect(await f.checkout.readThresholdCapReview(f.who, "org", 6_000_000)).toBeNull();
  await expect(f.checkout.applyThresholdCap(f.who, "org", review)).rejects.toMatchObject({
    code: "billing-conflict",
  });
  const replacement = await f.checkout.reviewThresholdCap(f.who, "org", 6_000_000);
  if (!replacement) throw new Error("Missing fresh review");
  const key = String(replacement.revision + 1).padStart(16, "0");
  const bucket = "billing-threshold-cap-history";
  await f.store.transact("org", () => put(bucket, key, { previous: true }));
  await expect(f.checkout.applyThresholdCap(f.who, "org", replacement)).rejects.toMatchObject({
    code: "billing-conflict",
  });
  const prior = await f.store.transact("org", () => get<{ previous: boolean }>(bucket, key));
  expect(prior).toEqual({ previous: true });
  expect((await f.current()).consent?.maximumMicros).toBe(5_000_000);
  expect(f.payments.length).toBe(1);
});

test("cap review fences forgery, identity, changing authority, and exact held submicros", async () => {
  const f = rig();
  const order = await f.quote(5_000_000);
  await f.approve(order);
  await f.advance(f.rail);
  const review = await f.checkout.reviewThresholdCap(f.who, "org", 4_000_000);
  if (!review) throw new Error("Missing cap review");
  const replacement = await f.checkout.reviewThresholdCap(f.who, "org", 4_010_000);
  if (!replacement) throw new Error("Missing replacement review");
  await expect(f.checkout.applyThresholdCap(f.who, "org", review)).rejects.toMatchObject({
    code: "billing-conflict",
  });
  await expect(
    f.checkout.applyThresholdCap({ ...f.who, actor: "other" }, "org", replacement),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    f.checkout.applyThresholdCap({ ...f.who, organization: "other" }, "org", replacement),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    f.checkout.applyThresholdCap({ ...f.who, sessionId: "different" }, "org", replacement),
  ).rejects.toMatchObject({ code: "billing-conflict" });
  await expect(
    f.checkout.applyThresholdCap(f.who, "org", { ...replacement, maximumMicros: 6_000_000 }),
  ).rejects.toMatchObject({ code: "billing-conflict" });
  await f.reserve("held", 2_000_000, 1);
  expect(await f.checkout.reviewThresholdCap(f.who, "org", 4_000_000)).toBeNull();
  await expect(f.checkout.applyThresholdCap(f.who, "org", replacement)).rejects.toMatchObject({
    code: "billing-conflict",
  });
  expect((await f.current()).consent?.maximumMicros).toBe(5_000_000);
  const affordable = await f.checkout.reviewThresholdCap(f.who, "org", 4_010_000);
  if (!affordable) throw new Error("Missing affordable review");
  await f.checkout.applyThresholdCap(f.who, "org", affordable);
  expect((await f.current()).consent?.maximumMicros).toBe(4_010_000);
});

test("fully stopped funded agreement may revise its cap and rejoin without another base", async () => {
  const f = rig();
  const original = await f.quote(5_000_000);
  await f.approve(original);
  await f.advance(f.rail);
  f.clock.at = "2026-01-31T12:00:01.000Z";
  await f.cancel();
  const review = await f.checkout.reviewThresholdCap(f.who, "org", 7_000_000);
  expect(review?.active).toEqual({ management: false, runtime: false });
  if (!review) throw new Error("Missing stopped review");
  await f.checkout.applyThresholdCap(f.who, "org", review);
  const decision = await f.store.transact("org", () =>
    get<{
      capAmendment: { acceptedBy: string; acceptedAt: string; maximumMicros: number };
    }>("billing-account", "current"),
  );
  expect(decision?.capAmendment).toMatchObject({
    acceptedBy: "owner",
    acceptedAt: f.clock.at,
    maximumMicros: 7_000_000,
  });
  const rejoin = await f.quote(7_000_000);
  expect((await f.approve(rejoin)).state).toBe("approved");
  expect(f.payments).toHaveLength(1);
  expect((await f.checkout.approve(f.who, "org", agreement(original))).state).toBe("approved");
  expect(await f.store.transact("org", () => activeOrderId("management"))).toBe(rejoin.id);
  f.clock.at = next;
  await f.advance(f.rail);
  expect(f.payments.map((payment) => payment.amount)).toEqual(["2", "2"]);
});

test("missing card, due collection, and a backwards clock do not authorize a cap change", async () => {
  const f = rig();
  const order = await f.quote(20_000_000);
  await f.approve(order);
  await f.advance(f.rail);
  f.options.paymentMethodUsable = function* () {
    yield* get("test", "card");
    return false;
  };
  expect(await f.checkout.reviewThresholdCap(f.who, "org", 15_000_000)).toBeNull();
  f.options.paymentMethodUsable = function* () {
    yield* get("test", "card");
    return true;
  };
  const review = await f.checkout.reviewThresholdCap(f.who, "org", 15_000_000);
  if (!review) throw new Error("Missing cap review");
  f.clock.at = "2026-01-31T12:00:01.000Z";
  await f.reserve("later-hold", 1_000_000);
  f.clock.at = first;
  expect(await f.checkout.reviewThresholdCap(f.who, "org", 16_000_000)).toBeNull();
  await expect(f.checkout.applyThresholdCap(f.who, "org", review)).rejects.toMatchObject({
    code: "billing-conflict",
  });
  f.clock.at = "2026-01-31T12:00:02.000Z";
  await f.settle("later-hold", 1_000_000);
  await f.reserve("threshold", 9_000_000);
  await f.settle("threshold", 9_000_000);
  expect((await f.current()).collection?.state).toBe("due");
  expect(await f.checkout.reviewThresholdCap(f.who, "org", 16_000_000)).toBeNull();
});

test("a prior period found unresolved after review fences the cap amendment", async () => {
  const f = rig();
  const order = await f.quote(5_000_000);
  await f.approve(order);
  await f.advance(f.rail);
  f.clock.at = next;
  await f.advance(f.rail);
  const review = await f.checkout.reviewThresholdCap(f.who, "org", 6_000_000);
  if (!review) throw new Error("Missing next-period review");
  await f.store.transact("org", function* () {
    const previous = yield* get<Period>("billing-period", first);
    if (!previous?.closed) throw new Error("Missing closed previous period");
    yield* put("billing-period", first, { ...previous, closed: false });
  });
  expect(await f.checkout.inspectThresholdCap(f.who, "org", 6_000_000)).toBe(false);
  await expect(f.checkout.applyThresholdCap(f.who, "org", review)).rejects.toMatchObject({
    code: "billing-conflict",
  });
  expect((await f.current()).consent?.maximumMicros).toBe(5_000_000);
});
