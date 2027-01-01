import { RuntimeMeterAllocator } from "../src/billing/allocation.ts";
import { BINDING, type Grant } from "../src/billing/runtime-renewal.ts";
import { get, put, remove } from "../src/storage/transaction.ts";
import type { CheckoutOrder } from "../src/billing/checkout.ts";
import { collectionRecoveryPage } from "../src/billing/collection.ts";
import { expect, test } from "bun:test";
import {
  BillingLedger,
  Settlement,
  SubscriptionCheckout,
  type CollectionReceipt,
  type CollectionRail,
  type CollectionRequest,
  createAccountApi,
  collectPostpaidInvoice,
} from "../src/index.ts";
import { openYenWallet } from "../src/billing/wallet.ts";
import type { StatementPayment, ThresholdStatement } from "../src/billing/threshold-statements.ts";
import { agreement, fixture, first, next, later, thresholdContract } from "./threshold-contract.ts";
import { memoryStore } from "./memory.ts";
const moment = "2026-01-31T12:01:00.000Z";
const second = "2026-01-31T12:02:00.000Z";
function rig(credit = 30_000_000) {
  const f = fixture(memoryStore(), "org", credit);
  const results = new Map<string, CollectionReceipt>();
  const debits: CollectionRequest[] = [];
  let drop = false;
  let outcome: CollectionReceipt["outcome"] = "paid";
  let unavailable = false;
  const rail: CollectionRail = {
    async lookup(key) {
      if (unavailable) throw new Error("Uncertain provider");
      return structuredClone(results.get(key) ?? null);
    },
    async collect(input) {
      const seen = results.get(input.externalKey);
      if (seen) return structuredClone(seen);
      const receipt = { ...input, eventId: `event-${results.size}`, outcome };
      results.set(input.externalKey, receipt);
      debits.push(input);
      if (drop) {
        drop = false;
        throw new Error("response lost");
      }
      return structuredClone(receipt);
    },
  };
  async function activate(cap?: number) {
    const order = await f.quote(cap);
    expect((await f.approve(order)).state).toBe("collecting");
    await f.advance(rail);
    expect(await f.funded()).toBe(true);
    if (f.clock.at === first) f.clock.at = moment;
    return order;
  }
  const spend = async (id: string, amount: number) => {
    await f.reserve(id, amount);
    return f.settle(id, amount);
  };
  return {
    ...f,
    rail,
    results,
    debits,
    activate,
    spend,
    drop() {
      drop = true;
    },
    setOutcome(value: typeof outcome) {
      outcome = value;
    },
    unavailable(flag: boolean) {
      unavailable = flag;
    },
  };
}
test("recover a lost $10 response before the rest of $23.40 and the next monthly base", async () => {
  const store = memoryStore();
  await thresholdContract(store, "org", "seed");
  await thresholdContract(store, "org", "resume");
});
test("initial base payment is not spendable until its exact receipt, including a lost reply and quote expiration", async () => {
  const f = rig();
  const order = await f.quote();
  const other = await f.quote();
  expect((await f.current()).collection?.state).toBe("unstarted");
  expect(f.debits).toEqual([]);
  const accepted = await f.approve(order);
  expect(accepted.active).toEqual({ management: false, runtime: false });
  await expect(f.approve(other)).rejects.toMatchObject({ code: "billing-conflict" });
  await expect(f.store.transact("org", () => openYenWallet("org"))).rejects.toMatchObject({
    code: "wallet-conflict",
  });
  await expect(f.reserve("no", 1)).rejects.toThrow();
  f.unavailable(true);
  await f.advance(f.rail);
  expect(f.debits.length).toBe(0);
  f.unavailable(false);
  f.drop();
  await f.advance(f.rail);
  f.clock.at = "2026-01-31T14:00:00.000Z";
  expect((await f.approve(order)).state).toBe("collecting");
  expect((await f.checkout.status(f.who, "org", order.id)).state).toBe("collecting");
  expect((await f.current()).collection).toMatchObject({
    state: "pending",
    basePaidMicros: 0,
    pendingAmount: "2",
  });
  await f.advance(f.rail);
  expect((await f.approve(order)).state).toBe("approved");
  expect((await f.current()).collection).toMatchObject({
    state: "current",
    basePaidMicros: 2_000_000,
    pendingAmount: "0",
  });
  expect((await f.usage()).projectedMicros).toBe(2_000_000);
  expect(f.debits.map((d) => d.amount)).toEqual(["2"]);
});
test("confirmed amount, not holds, crosses $9.99 to $10; a collection never resets the spending cap", async () => {
  const f = rig();
  await f.activate(12_000_000);
  await f.spend("charge", 9_990_000);
  await f.reserve("hold", 10_000);
  await f.advance(f.rail);
  expect(f.debits.length).toBe(1);
  expect((await f.usage()).projectedMicros).toBe(12_000_000);
  await f.settle("hold", 10_000);
  expect((await f.current()).collection?.state).toBe("due");
  await expect(f.reserve("third", 1)).rejects.toThrow();
  await Promise.all([f.advance(f.rail), f.advance(f.rail), f.advance(f.rail)]);
  await f.settle("hold", 10_000);
  expect(f.debits.map((d) => d.amount)).toEqual(["2", "10"]);
  expect((await f.current()).collection).toMatchObject({
    collectedUsage: "10",
    uncollectedUsage: "0",
  });
  await expect(f.reserve("third", 1)).rejects.toMatchObject({ code: "billing-limit" });
  f.clock.at = next;
  await f.advance(f.rail);
  expect(f.debits.map((d) => d.amount)).toEqual(["2", "10", "2"]);
  expect((await f.usage()).projectedMicros).toBe(2_000_000);
  await f.reserve("third", 1);
});
test("declines freeze new work and only a trusted explicit retry can attempt the same debt", async () => {
  const f = rig();
  f.setOutcome("failed");
  const order = await f.quote();
  await f.approve(order);
  await f.advance(f.rail);
  expect((await f.approve(order)).state).toBe("payment-failed");
  expect(await f.funded()).toBe(false);
  expect((await f.current()).collection?.state).toBe("failed");
  expect(await f.advance(f.rail)).toBeNull();
  expect(f.debits.length).toBe(1);
  await expect(f.checkout.retryCollection("org", 2)).rejects.toThrow();
  await f.checkout.retryCollection("org", 1);
  await expect(f.checkout.retryCollection("org", 1)).rejects.toThrow();
  f.setOutcome("paid");
  await f.advance(f.rail);
  expect(await f.funded()).toBe(true);
  expect(f.debits[0]?.externalKey).not.toBe(f.debits[1]?.externalKey);
  expect((await f.current()).collection?.recent.map((c) => [c.status, c.amount])).toEqual([
    ["paid", "2"],
    ["failed", "2"],
  ]);
  f.clock.at = moment;
  await f.spend("c", 10_000_000);
  f.setOutcome("failed");
  await f.advance(f.rail);
  expect((await f.usage()).blocked).toBe(true);
  f.clock.at = second;
  await f.cancel();
  expect((await f.current()).active.management).toBe(false);
  await f.checkout.retryCollection("org", 3);
  f.setOutcome("paid");
  await f.advance(f.rail);
  expect(await f.funded()).toBe(false);
  f.clock.at = next;
  await f.advance(f.rail);
  expect((await f.ledger.invoice(f.who, "org", first)).totalMicros).toBe(12_000_000);
});
test("require the matching account, currency, payment method, attempt, amount and unique event", async () => {
  const f = rig();
  const order = await f.quote();
  await f.approve(order);
  f.drop();
  await f.advance(f.rail);
  const [saved] = f.results.values();
  if (!saved) throw new Error("missing receipt");
  for (const change of [
    { externalKey: "other" },
    { amount: "1.99" },
    { currency: "JPY" },
    { paymentMethodId: "other" },
    { organization: "other" },
    { eventId: "" },
    { outcome: "unknown" },
  ]) {
    f.results.set(saved.externalKey, { ...saved, ...change } as CollectionReceipt);
    await expect(f.advance(f.rail)).rejects.toThrow();
    expect(await f.funded()).toBe(false);
  }
  f.results.set(saved.externalKey, saved);
  await f.advance(f.rail);
  f.clock.at = moment;
  await f.spend("c", 10_000_000);
  f.drop();
  await f.advance(f.rail);
  const current = Array.from(f.results.values())[1];
  if (!current) throw new Error("Missing threshold charge");
  f.results.set(current.externalKey, { ...current, eventId: saved.eventId });
  await expect(f.advance(f.rail)).rejects.toThrow();
  expect((await f.current()).collection?.pendingAmount).toBe("10");
  f.results.set(current.externalKey, current);
  await f.advance(f.rail);
  expect((await f.current()).collection?.collectedUsage).toBe("10");
});
test("an authentication challenge never gets a replacement attempt or duplicate capture", async () => {
  const f = rig();
  await f.activate();
  await f.spend("large", 10_100_000);
  f.setOutcome("action-required");
  await f.advance(f.rail);
  expect((await f.current()).collection).toMatchObject({
    state: "action-required",
    pendingAmount: "10",
    uncollectedUsage: "10.1",
  });
  await expect(f.checkout.retryCollection("org", 2)).rejects.toThrow();
  const challenge = Array.from(f.results.values())[1];
  if (!challenge) throw new Error("Missing challenge");
  f.results.delete(challenge.externalKey);
  await f.advance(f.rail);
  expect(f.debits.length).toBe(2);
  f.results.set(challenge.externalKey, { ...challenge, eventId: "solved", outcome: "paid" });
  await f.advance(f.rail);
  expect((await f.current()).collection).toMatchObject({
    state: "current",
    uncollectedUsage: "0.1",
  });
});
test("an unsettled charge keeps its whole exposure, and only the open-exposure limit stops work", async () => {
  for (const outcome of ["pending", "action-required", "failed"] as const) {
    const f = rig(25_000_000);
    await f.activate();
    await f.reserve("running", 11_000_000);
    await f.settle("running", 10_500_000);
    f.setOutcome(outcome);
    await f.advance(f.rail);
    expect((await f.current()).collection).toMatchObject({
      state: outcome,
      uncollectedUsage: "10.5",
    });
    expect((await f.usage()).blocked).toBe(true);
    expect(await f.funded()).toBe(true);
    // No new agreement and no changed terms meanwhile.
    await expect(f.quote()).rejects.toMatchObject({ code: "billing-conflict" });
    await f.reserve("more", 14_500_000);
    await expect(f.reserve("beyond", 0, 1)).rejects.toMatchObject({ code: "billing-limit" });
    await f.settle("more", 14_000_000);
    await f.reserve("last", 500_000);
    await expect(f.reserve("beyond", 0, 1)).rejects.toMatchObject({ code: "billing-limit" });
    await f.settle("last", 0);
    expect(f.debits.map((d) => d.amount)).toEqual(["2", "10"]);
    // The next month needs its own base, and the old charge comes first.
    f.clock.at = next;
    await f.advance(f.rail);
    expect(await f.funded()).toBe(false);
    await expect(f.reserve("next-month", 1)).rejects.toMatchObject({ code: "payment-required" });
    expect(f.debits).toHaveLength(2);
    // After the payment everything is charged once, and the service returns.
    f.setOutcome("paid");
    if (outcome === "failed") await f.checkout.retryCollection("org", 2);
    else {
      const open = Array.from(f.results.values())[1];
      if (!open) throw new Error("Missing charge");
      f.results.set(open.externalKey, { ...open, eventId: "settled", outcome: "paid" });
    }
    for (let i = 0; i < 4; i += 1) await f.advance(f.rail);
    expect(f.debits.map((d) => d.amount)).toEqual(
      outcome === "failed" ? ["2", "10", "10", "10", "6.5"] : ["2", "10", "10", "6.5"],
    );
    expect(await f.funded()).toBe(true);
    expect((await f.ledger.invoice(f.who, "org", first)).totalMicros).toBe(26_500_000);
  }
});
test("late holds keep the prior period open; the next base collects only the exact residual once", async () => {
  const f = rig();
  await f.activate();
  await f.spend("first", 9_999_999);
  await f.reserve("slow", 2);
  f.clock.at = next;
  expect(await f.funded()).toBe(false);
  await f.advance(f.rail);
  expect(f.debits.map((d) => d.amount)).toEqual(["2"]);
  await expect(f.reserve("next-work", 1)).rejects.toThrow();
  await f.settle("slow", 2);
  await f.advance(f.rail);
  await f.advance(f.rail);
  expect(f.debits.map((d) => d.amount)).toEqual(["2", "10", "2.000001"]);
  const invoice = await f.ledger.invoice(f.who, "org", first);
  expect(invoice).toMatchObject({
    usageMicros: 10_000_001,
    totalMicros: 12_000_001,
    minimumAdjustmentMicros: 0,
    baseChargeMicros: 2_000_000,
    payment: "paid",
  });
  // The legacy invoice collection entrypoint cannot debit it a second time.
  const replay = await collectPostpaidInvoice(f.ledger, f.who, "org", first, "legacy", {
    async lookup() {
      throw new Error("legacy lookup");
    },
    async collect() {
      throw new Error("legacy collection");
    },
  });
  expect(replay).toEqual(invoice);
  expect(await f.funded()).toBe(true);
});
test("cancel both and reopen in one period without paying another base or billing the same usage", async () => {
  const f = rig();
  await f.activate();
  await f.spend("job", 333_333);
  f.clock.at = second;
  await f.cancel();
  await f.advance(f.rail);
  expect(f.debits.map((d) => d.amount)).toEqual(["2", "0.333333"]);
  const again = await f.quote();
  expect((await f.approve(again)).state).toBe("approved");
  expect(await f.funded()).toBe(true);
  await f.spend("another", 222_222);
  f.clock.at = "2026-01-31T12:03:00.000Z";
  await f.cancel("stop-2");
  f.clock.at = next;
  await f.advance(f.rail);
  await f.advance(f.rail);
  expect(f.debits.map((d) => d.amount)).toEqual(["2", "0.333333", "0.222222"]);
  expect((await f.ledger.invoice(f.who, "org", first)).totalMicros).toBe(2_555_555);
  f.clock.at = later;
  await f.activate();
  expect(f.debits.map((d) => d.amount)).toEqual(["2", "0.333333", "0.222222", "2"]);
});
test("holds count toward exposure before threshold, carry fractional parts and still release exactly", async () => {
  const f = rig(10_000_000);
  await f.activate();
  await f.reserve("fraction", 0, 99);
  await f.reserve("again", 0, 2);
  expect(await f.usage()).toMatchObject({
    projectedMicros: 2_000_001,
    projectedSubmicros: 1,
    reservedMicros: 1,
    reservedSubmicros: 1,
  });
  await f.ledger.release(f.who, "org", "again");
  await f.store.transact("org", () =>
    f.ledger.settleTransaction(f.who, "org", "fraction", 0, f.clock.at, 75),
  );
  await f.reserve("rest", 9_999_999, 25);
  await expect(f.reserve("one-too-many", 0, 1)).rejects.toMatchObject({ code: "billing-limit" });
  const breakdown = await f.usage();
  expect(breakdown.projectedMicros).toBe(12_000_000);
  expect(breakdown.projectedSubmicros).toBeUndefined();
  expect(breakdown.byService.management).toMatchObject({
    usageMicros: 0,
    usageSubmicros: 75,
    reservedMicros: 9_999_999,
    reservedSubmicros: 25,
  });
  await f.store.transact("org", () =>
    f.ledger.settleTransaction(f.who, "org", "rest", 9_999_999, f.clock.at, 25),
  );
  await f.advance(f.rail);
  expect(f.debits.map((d) => d.amount)).toEqual(["2", "10"]);
  await f.reserve("fresh", 10_000_000);
});
test("the direct legacy ledger, altered terms, currency, cards and stale concurrent approvals cannot bypass consent", async () => {
  const f = rig();
  const order = await f.quote();
  await expect(f.ledger.consent(f.who, "org", "direct", order.consent)).rejects.toThrow();
  await expect(
    f.checkout.quote(f.who, "org", {
      services: ["management"],
      maximumMicros: 1_999_999,
      paymentMethodId: "mock",
    }),
  ).rejects.toThrow();
  const changed = agreement(structuredClone(order));
  changed.consent.thresholdMicros = 1;
  await expect(f.checkout.approve(f.who, "org", changed)).rejects.toThrow();
  const nextOrder = await f.quote();
  const race = await Promise.allSettled([f.approve(order), f.approve(nextOrder)]);
  expect(race.filter((row) => row.status === "fulfilled").length).toBe(1);
  await f.advance(f.rail);
  await expect(f.ledger.start(f.who, "org", "direct-start", "runtime", first)).rejects.toThrow();
  await expect(f.ledger.stop(f.who, "org", "direct-stop", "management", moment)).rejects.toThrow();
  expect(f.debits.length).toBe(1);
  const withdrawn = new SubscriptionCheckout(f.store, f.auth, {
    ...f.options,
    terms: () => ({
      currency: "USD",
      minimumMicros: 2_000_000,
      billingPeriod: "utc-monthly-anniversary",
      taxMode: "inclusive",
      priceVersion: "new-usd",
    }),
  });
  expect((await withdrawn.current(f.who, "org")).quoteUnavailable).toBe(true);
  expect((await withdrawn.approve(f.who, "org", agreement(order))).state).toBe("approved");
  expect(f.debits.length).toBe(1);
});
test("status and mobile reads expose no rail ID or payment method and do not initiate payment", async () => {
  const f = rig();
  const account = createAccountApi({
    baseUrl: "https://api.example/v1",
    checkout: f.checkout,
    ledger: f.ledger,
    now: () => f.clock.at,
    authenticate: async () => ({ principal: f.who, audience: "mobile-read", credential: "bearer" }),
  });
  const status = async () => {
    const res = await account(
      new Request("https://api.example/v1/account/status", {
        headers: { Authorization: "Bearer local" },
      }),
    );
    expect(res.status).toBe(200);
    return res.text();
  };
  expect(JSON.parse(await status()).collection).toMatchObject({
    monthlyBaseMicros: 2_000_000,
    thresholdMicros: 10_000_000,
    state: "unstarted",
  });
  await f.approve(await f.quote());
  expect(JSON.parse(await status()).collection.state).toBe("pending");
  expect(f.debits.length).toBe(0);
  await f.advance(f.rail);
  const text = await status();
  const [debit] = f.debits;
  if (!debit) throw new Error("Missing debit");
  expect(text).not.toContain(debit.externalKey);
  for (const key of ["paymentMethodId", "mock", "externalKey", "eventId", "approval"])
    expect(text).not.toContain(key);
  expect(JSON.parse(text).collection.recent).toHaveLength(1);
});

test("mobile reads a closed USD statement and split renewal without making a payment", async () => {
  const f = rig();
  const account = createAccountApi({
    baseUrl: "https://api.example/v1",
    checkout: f.checkout,
    ledger: f.ledger,
    now: () => f.clock.at,
    authenticate: async () => ({ principal: f.who, audience: "mobile-read", credential: "bearer" }),
  });
  const read = async (path: string) => {
    const response = await account(
      new Request(`https://api.example/v1/account${path}`, {
        headers: { Authorization: "Bearer local" },
      }),
    );
    return {
      status: response.status,
      body: (await response.json()) as {
        thresholdStatements: ThresholdStatement[];
        statement: ThresholdStatement;
        after: number;
        nextAfter: number | null;
        payments: StatementPayment[];
      },
    };
  };
  await f.activate();
  expect((await read("/usage")).body.thresholdStatements).toEqual([]);
  await f.spend("old-usage", 3_400_000);
  f.clock.at = next;
  await f.advance(f.rail);
  const before = f.debits.length;
  const usage = await read("/usage");
  expect(usage.status).toBe(200);
  expect(usage.body.thresholdStatements).toEqual([
    {
      start: first,
      end: next,
      baseMicros: 2_000_000,
      managementAmount: "3.4",
      runtimeAmount: "0",
      total: "5.4",
      paymentCount: 2,
    },
  ]);
  const detail = await read(`/statements/${Date.parse(first)}/0`);
  expect(detail.status).toBe(200);
  expect(detail.body as unknown).toEqual({
    statement: usage.body.thresholdStatements[0]!,
    after: 0,
    nextAfter: null,
    payments: [
      {
        sequence: 1,
        kind: "activation",
        settledAt: first,
        amount: "2",
        appliedAmount: "2",
        component: "base",
      },
      {
        sequence: 2,
        kind: "renewal",
        settledAt: next,
        amount: "5.4",
        appliedAmount: "3.4",
        component: "usage",
      },
    ],
  });
  expect((await read(`/statements/${Date.parse(first)}/1`)).body.payments).toEqual([
    detail.body.payments[1]!,
  ]);
  expect((await read(`/statements/${Date.parse(first)}/3`)).status).toBe(400);
  expect((await read(`/statements/${Date.parse(first)}/0?extra=1`)).status).toBe(404);
  expect(JSON.stringify(detail.body)).not.toMatch(/collect_|paymentMethodId|eventId|externalKey/);
  expect(f.debits).toHaveLength(before);
});

test("statement payment pagination keeps a stable oldest-first offset", async () => {
  const f = rig();
  await f.activate(250_000_000);
  for (let i = 0; i < 21; i++) {
    await f.spend(`meter-${i}`, 10_000_000);
    await f.advance(f.rail);
  }
  f.clock.at = next;
  await f.advance(f.rail);
  const firstPage = await f.ledger.statementPage(f.who, "org", Date.parse(first), 0);
  const lastPage = await f.ledger.statementPage(f.who, "org", Date.parse(first), 20);
  expect(firstPage.statement.paymentCount).toBe(22);
  expect(firstPage.payments).toHaveLength(20);
  expect(firstPage.nextAfter).toBe(20);
  expect(lastPage.payments.map((payment) => payment.sequence)).toEqual([21, 22]);
  expect(lastPage.nextAfter).toBeNull();
});

test("a delayed initial payment starts a new month on actual activation, not on the consent date", async () => {
  const f = rig();
  const order = await f.quote();
  await f.approve(order);
  f.setOutcome("action-required");
  await f.advance(f.rail);
  const proof = Array.from(f.results.values())[0];
  if (!proof) throw new Error("Missing activation charge");
  f.clock.at = "2026-03-09T03:45:12.000Z";
  f.results.set(proof.externalKey, { ...proof, eventId: "challenge-paid", outcome: "paid" });
  expect(await f.advance(f.rail)).toBe(Date.parse("2026-04-09T03:45:00.000Z"));
  expect(await f.funded()).toBe(true);
  expect((await f.current()).anchor).toBe("2026-03-09T03:45:00.000Z");
  expect((await f.current()).collection?.recent[0]?.basePeriodStart).toBe(
    "2026-03-09T03:45:00.000Z",
  );
  await f.advance(f.rail);
  expect(f.debits.map((v) => v.amount)).toEqual(["2"]);
});
test("a durable paid receipt survives local activation failure and recovery never touches the rail again", async () => {
  const f = rig();
  const order = await f.quote();
  await f.approve(order);
  const original = await f.store.transact("org", () =>
    get<CheckoutOrder>("billing-checkout-order", order.id),
  );
  expect(original?.id).toEqual(order.id);
  await f.store.transact("org", () => remove("billing-checkout-order", order.id));
  await expect(f.advance(f.rail)).rejects.toThrow();
  expect(await f.funded()).toBe(false);
  const paid = (await f.current()).collection;
  expect(paid?.recent[0]?.status).toBe("paid");
  expect(paid?.pendingAmount).toBe("0");
  expect(paid?.state).toBe("pending");
  f.clock.at = second;
  f.unavailable(true);
  await f.store.transact("org", () => put("billing-checkout-order", order.id, original));
  await f.advance(f.rail);
  expect(await f.funded()).toBe(true);
  expect(f.debits.length).toBe(1);
  expect((await f.current()).anchor).toBe(second);
});
test("an authorized public close cannot strand the scheduler immediately before renewal", async () => {
  const f = rig();
  await f.activate();
  f.clock.at = next;
  await expect(f.ledger.close(f.who, "org", first, next)).rejects.toThrow();
  await f.advance(f.rail);
  expect((await f.ledger.close(f.who, "org", first, next)).payment).toBe("paid");
  expect(await f.funded()).toBe(true);
});
test("a failed renewal followed by full cancellation can collect only the outstanding usage", async () => {
  const f = rig();
  await f.activate();
  await f.spend("final", 1230000);
  f.clock.at = next;
  f.setOutcome("failed");
  await f.advance(f.rail);
  expect((await f.current()).collection?.state).toBe("failed");
  await f.cancel();
  await f.checkout.retryCollection("org", 2);
  f.setOutcome("paid");
  await f.advance(f.rail);
  await f.advance(f.rail);
  expect(f.debits.map((r) => r.amount)).toEqual(["2", "3.23", "1.23"]);
  expect((await f.ledger.invoice(f.who, "org", first)).payment).toBe("paid");
  expect((await f.current()).active.management).toBe(false);
});

test("the local alarm read survives a restart, holds off ambiguous lookups and never submits on a contradictory absence", async () => {
  const f = rig();
  const due = () => new SubscriptionCheckout(f.store, f.auth, f.options).collectionDueInMs("org");
  expect(await due()).toBeNull();
  const order = await f.quote();
  expect(await due()).toBeNull();
  await f.approve(order);
  expect(await due()).toBe(0);
  expect(f.debits).toHaveLength(0);
  f.unavailable(true);
  await f.advance(f.rail);
  expect(await due()).toBe(60_000);
  f.clock.at = new Date(Date.parse(first) + 30_000).toISOString();
  expect(await due()).toBe(30_000);
  f.clock.at = moment;
  expect(await due()).toBe(0);
  f.unavailable(false);
  f.setOutcome("pending");
  await f.advance(f.rail);
  const [receipt] = f.results.values();
  if (!receipt) throw new Error("Missing accepted transfer");
  expect(await due()).toBe(60_000);
  f.results.delete(receipt.externalKey);
  f.clock.at = second;
  await f.advance(f.rail);
  expect(f.debits).toHaveLength(1);
  expect(await f.funded()).toBe(false);
  expect(await due()).toBe(60_000);
  f.results.set(receipt.externalKey, { ...receipt, eventId: "funded", outcome: "paid" });
  await f.advance(f.rail);
  expect(await f.funded()).toBe(true);
  expect(await due()).toBe(Date.parse(next) - Date.parse(first));
  await f.spend("work", 10_020_000);
  expect(await due()).toBe(0);
  await f.advance(f.rail);
  expect(await due()).toBe(60_000);
  const pending = Array.from(f.results.values())[1];
  if (!pending) throw new Error("Missing threshold debit");
  f.results.set(pending.externalKey, { ...pending, eventId: "declined", outcome: "failed" });
  await f.advance(f.rail);
  expect(await due()).toBeNull();
  await f.checkout.retryCollection("org", 2);
  expect(await due()).toBe(0);
  f.setOutcome("paid");
  await f.advance(f.rail);
  expect(await due()).toBeGreaterThan(60_000);
  f.clock.at = new Date(Date.parse(second) + 60_000).toISOString();
  await f.cancel();
  expect(await due()).toBe(0);
  await f.advance(f.rail);
  expect(f.debits.map((d) => d.amount)).toEqual(["2", "10", "10", "0.02"]);
  expect(await due()).toBeGreaterThan(60_000);
  f.clock.at = new Date(Date.parse(next) + 120_000).toISOString();
  expect(await due()).toBe(0);
  await f.advance(f.rail);
  expect(await due()).toBeNull();
});

test("last cancellation wins before a renewal is submitted, even during a slow lookup", async () => {
  for (const usage of [0, 1_234_567]) {
    const f = rig();
    await f.activate();
    if (usage) await f.spend("end", usage);
    f.clock.at = next;
    const lookup = Promise.withResolvers<null>();
    const started = Promise.withResolvers<void>();
    const alarm = f.advance({
      lookup: () => {
        started.resolve();
        return lookup.promise;
      },
      collect: f.rail.collect,
    });
    await started.promise;
    await f.cancel();
    lookup.resolve(null);
    await alarm;
    expect(f.debits.map((d) => d.amount)).toEqual(["2"]);
    const voided = (await f.current()).collection?.recent[0];
    expect(voided).toMatchObject({ kind: "renewal", status: "voided", settledAt: next });
    await expect(f.checkout.retryCollection("org", 2)).rejects.toThrow();
    await f.advance(f.rail);
    await f.advance(f.rail);
    expect(f.debits.map((d) => d.amount)).toEqual(usage ? ["2", "1.234567"] : ["2"]);
    expect((await f.current()).active.management).toBe(false);
    expect(await f.checkout.collectionDueInMs("org")).toBeNull();
  }
});

test("cancellation cannot erase a submitted renewal with a lost success response", async () => {
  const f = rig();
  await f.activate();
  await f.spend("end", 2_500_000);
  f.clock.at = next;
  f.drop();
  await f.advance(f.rail);
  expect(f.debits.map((d) => d.amount)).toEqual(["2", "4.5"]);
  await f.cancel();
  await f.advance(f.rail);
  const paid = await f.current();
  expect(paid.active.management).toBe(false);
  expect(paid.collection?.recent[0]).toMatchObject({
    kind: "renewal",
    status: "paid",
    amount: "4.5",
  });
  f.clock.at = later;
  await f.advance(f.rail);
  expect(f.debits.map((d) => d.amount)).toEqual(["2", "4.5"]);
  expect(await f.checkout.collectionDueInMs("org")).toBeNull();
});

test("abandonFailedActivation clears a declined initial activation so the org can leave or re-quote cleanly", async () => {
  const f = rig();
  f.options.paymentMethodUsable = function* (_p, _org, method) {
    yield* get("test", "method");
    return method === "mock" || method === "mock-2";
  };
  const order = await f.checkout.quote(
    f.who,
    "org",
    { services: ["management"], paymentMethodId: "mock", maximumMicros: 50_000_000 },
    undefined,
    65_536,
    "web",
  );
  await f.checkout.approve(f.who, "org", agreement(order), "web");

  // Pending and action-required activations cannot be abandoned.
  await expect(f.checkout.abandonFailedActivation("org", 1)).rejects.toMatchObject({
    code: "billing-conflict",
  });
  f.setOutcome("action-required");
  await f.advance(f.rail);
  await expect(f.checkout.abandonFailedActivation("org", 1)).rejects.toMatchObject({
    code: "billing-conflict",
  });

  // Mark definitively failed.
  const pending = Array.from(f.results.values())[0];
  if (!pending) throw new Error("Missing pending activation");
  f.results.set(pending.externalKey, { ...pending, eventId: "evt-declined", outcome: "failed" });
  await f.advance(f.rail);
  expect((await f.checkout.approve(f.who, "org", agreement(order), "web")).state).toBe(
    "payment-failed",
  );
  await expect(f.quote()).rejects.toMatchObject({ code: "billing-conflict" });
  await expect(f.cancel()).rejects.toMatchObject({ code: "billing-conflict" });

  // Abandoning clears enrollment and resets the uncommitted account while preserving history.
  expect(await f.checkout.abandonFailedActivation("org", 1)).toEqual({ orderId: order.id });
  await expect(f.checkout.abandonFailedActivation("org", 1)).rejects.toMatchObject({
    code: "billing-conflict",
  });
  expect(await f.current()).toMatchObject({
    consent: null,
    anchor: null,
    active: { management: false, runtime: false },
    collection: {
      state: "unstarted",
      basePaidMicros: 0,
      pendingAmount: "0",
    },
  });
  expect((await f.current()).collection?.recent).toHaveLength(1);
  expect((await f.checkout.status(f.who, "org", order.id, "web")).state).toBe("expired");
  await expect(f.checkout.approve(f.who, "org", agreement(order), "web")).rejects.toMatchObject({
    code: "billing-conflict",
  });
  expect(await f.checkout.context(f.who, "org", "web")).toEqual({
    paymentMethodId: null,
    paymentMethodUnavailable: false,
    pendingOrderId: null,
  });
  expect(await f.checkout.collectionDueInMs("org")).toBeNull();
  expect(await f.advance(f.rail)).toBeNull();
  expect(f.debits).toHaveLength(1);
  expect(await f.store.transact("org", () => collectionRecoveryPage("org", 1))).toHaveLength(1);
  // Currency exclusivity still holds after a USD collection attempt.
  await expect(f.store.transact("org", () => openYenWallet("org"))).rejects.toMatchObject({
    code: "wallet-conflict",
  });
  // Mode exclusivity also blocks legacy USD direct consent, legacy USD checkout, and JPY checkout.
  await expect(
    f.ledger.consent(f.who, "org", "legacy-consent", {
      currency: "USD",
      taxMode: "inclusive",
      minimumMicros: 2_000_000,
      maximumMicros: 10_000_000,
      priceVersion: "legacy-v1",
      paymentMethodId: "mock",
    }),
  ).rejects.toMatchObject({ code: "billing-conflict" });
  const legacyCheckout = new SubscriptionCheckout(f.store, f.auth, {
    ...f.options,
    terms: () => ({
      currency: "USD",
      minimumMicros: 2_000_000,
      billingPeriod: "utc-monthly-anniversary",
      taxMode: "inclusive",
      priceVersion: "new-usd",
    }),
  });
  await expect(
    legacyCheckout.quote(f.who, "org", {
      services: ["management"],
      paymentMethodId: "mock",
      maximumMicros: 10_000_000,
    }),
  ).rejects.toMatchObject({ code: "billing-conflict" });
  expect(await legacyCheckout.current(f.who, "org")).toMatchObject({
    consent: null,
    quoteUnavailable: true,
    availableServices: [],
    collection: { state: "unstarted", monthlyBaseMicros: 2_000_000 },
  });
  const yenCheckout = new SubscriptionCheckout(f.store, f.auth, {
    ...f.options,
    terms: () => ({
      currency: "JPY",
      minimumMicros: 0,
      monthlyBaseMicros: 100_000_000,
      billingPeriod: "utc-monthly-anniversary",
      taxMode: "inclusive",
      priceVersion: "yen-v1",
    }),
    management: () => ({
      currency: "JPY",
      priceVersion: "yen-v1",
      runnerUnit: "runner-minute",
      runnerUnitMicros: 10_000,
      stateUnit: "state-86400000000000-byte-ms",
      stateUnitMicros: 1,
    }),
  });
  await expect(
    yenCheckout.quote(f.who, "org", {
      services: ["management"],
      paymentMethodId: "mock",
      maximumMicros: 200_000_000,
    }),
  ).rejects.toMatchObject({ code: "billing-conflict" });
  const yenView = await yenCheckout.current(f.who, "org");
  expect(yenView).toMatchObject({
    consent: null,
    quoteUnavailable: true,
    availableServices: [],
    collection: { state: "unstarted", monthlyBaseMicros: 2_000_000 },
  });
  expect(yenView.wallet).toBeUndefined();

  // Customer can now create a fresh quote with a new payment method and cap.
  f.setOutcome("paid");
  const fresh = await f.checkout.quote(
    f.who,
    "org",
    { services: ["management"], paymentMethodId: "mock-2", maximumMicros: 20_000_000 },
    undefined,
    65_536,
    "web",
  );
  expect((await f.checkout.approve(f.who, "org", agreement(fresh), "web")).state).toBe(
    "collecting",
  );
  await f.advance(f.rail);
  expect(await f.funded()).toBe(true);
  expect((await f.current()).consent).toMatchObject({
    paymentMethodId: "mock-2",
    maximumMicros: 20_000_000,
  });
  expect(f.debits.map((d) => [d.paymentMethodId, d.amount])).toEqual([
    ["mock", "2"],
    ["mock-2", "2"],
  ]);
  expect(await f.store.transact("org", () => collectionRecoveryPage("org", 2))).toHaveLength(2);

  // Non-activation failed charges (threshold/renewal) cannot be abandoned.
  f.clock.at = moment;
  await f.spend("threshold-spend", 10_000_000);
  f.setOutcome("failed");
  await f.advance(f.rail);
  await expect(f.checkout.abandonFailedActivation("org", 3)).rejects.toMatchObject({
    code: "billing-conflict",
  });
});

test("abandonFailedActivation on a failed re-activation preserves historical account and invoices", async () => {
  const f = rig();
  await f.activate();
  await f.spend("m1", 1_000_000);
  f.clock.at = second;
  await f.cancel();
  await f.advance(f.rail);
  f.clock.at = next;
  await f.advance(f.rail);
  expect((await f.ledger.invoice(f.who, "org", first)).totalMicros).toBe(3_000_000);

  f.clock.at = later;
  const reopen = await f.quote();
  await f.approve(reopen);
  f.setOutcome("failed");
  await f.advance(f.rail);
  expect((await f.current()).collection?.state).toBe("failed");

  expect(await f.checkout.abandonFailedActivation("org", 3)).toEqual({ orderId: reopen.id });
  expect(await f.current()).toMatchObject({
    anchor: first,
    active: { management: false, runtime: false },
    collection: { state: "unstarted" },
  });
  expect((await f.ledger.invoice(f.who, "org", first)).totalMicros).toBe(3_000_000);
  // Customer is unblocked and can create a fresh re-activation quote.
  f.setOutcome("paid");
  const retryOrder = await f.quote();
  await f.approve(retryOrder);
  await f.advance(f.rail);
  expect(await f.funded()).toBe(true);
});

test("retryCollection supports optional replacement paymentMethodId across activation, threshold, renewal, final, and runtime", async () => {
  const f = rig();
  const allowedMethods = new Set(["mock", "mock-2", "mock-3", "mock-4"]);
  f.options.paymentMethodUsable = function* (_p, _org, method) {
    yield* get("test", "method");
    return allowedMethods.has(method);
  };

  // 1. Failed initial activation retried with replacement paymentMethodId.
  f.setOutcome("failed");
  const order = await f.quote();
  await f.approve(order);
  await expect(f.checkout.retryCollection("org", 1, "mock-2")).rejects.toMatchObject({
    code: "billing-conflict",
  });
  await f.advance(f.rail);
  await expect(f.checkout.retryCollection("org", 1, "bad id!")).rejects.toMatchObject({
    status: 400,
  });
  await f.checkout.retryCollection("org", 1, "mock-2");
  await expect(f.checkout.retryCollection("org", 1, "mock-2")).rejects.toMatchObject({
    code: "billing-conflict",
  });
  f.setOutcome("paid");
  await f.advance(f.rail);
  expect(await f.funded()).toBe(true);
  expect(f.debits.map((d) => [d.paymentMethodId, d.amount])).toEqual([
    ["mock", "2"],
    ["mock-2", "2"],
  ]);
  expect((await f.approve(order)).state).toBe("approved");
  expect((await f.current()).consent?.paymentMethodId).toBe("mock-2");
  expect((await f.checkout.context(f.who, "org")).paymentMethodId).toBe("mock-2");

  // 2. Failed threshold charge in Month 1 retried with mock-3 (base was paid with mock-2).
  f.clock.at = moment;
  await f.spend("hit-threshold", 10_000_000);
  f.setOutcome("failed");
  await f.advance(f.rail);
  await f.checkout.retryCollection("org", 3, "mock-3");
  f.setOutcome("paid");
  await f.advance(f.rail);
  expect((await f.current()).collection).toMatchObject({
    state: "current",
    collectedUsage: "10",
    uncollectedUsage: "0",
  });
  expect(f.debits.at(-1)?.paymentMethodId).toBe("mock-3");

  // 3. Month 2 renewal automatically uses the replaced mock-3 even though order1 had mock.
  await f.spend("tail", 1_500_000);
  f.clock.at = next;
  await f.advance(f.rail);
  expect(f.debits.at(-1)).toMatchObject({ paymentMethodId: "mock-3", amount: "3.5" });
  expect((await f.ledger.invoice(f.who, "org", first)).totalMicros).toBe(13_500_000);

  // 4. Month 3 renewal fails on mock-3, cancelled, then final usage retried with mock-4.
  await f.spend("m2-spend", 2_500_000);
  f.clock.at = later;
  f.setOutcome("failed");
  await f.advance(f.rail);
  await f.cancel();
  await f.checkout.retryCollection("org", 6, "mock-4");
  f.setOutcome("paid");
  await f.advance(f.rail);
  await f.advance(f.rail);
  expect(f.debits.at(-1)).toMatchObject({ paymentMethodId: "mock-4", amount: "2.5" });
  expect((await f.ledger.invoice(f.who, "org", next)).totalMicros).toBe(4_500_000);
  expect(await f.store.transact("org", () => collectionRecoveryPage("org", 7))).toHaveLength(7);
});

test("retryCollection does not replace paymentMethodId when a cancelled renewal waives its tail without enqueuing", async () => {
  const f = rig();
  await f.activate();
  f.clock.at = next;
  f.setOutcome("failed");
  await f.advance(f.rail);
  await f.cancel();
  await f.checkout.retryCollection("org", 2, "mock-unused");
  expect((await f.current()).consent?.paymentMethodId).toBe("mock");
  await f.advance(f.rail);
  expect(f.debits.map((d) => [d.paymentMethodId, d.amount])).toEqual([
    ["mock", "2"],
    ["mock", "2"],
  ]);
  expect((await f.ledger.invoice(f.who, "org", first)).totalMicros).toBe(2_000_000);
});

test("runtimeAuthorization and renewal callbacks receive effective replacement paymentMethodId after revoking the original card", async () => {
  const store = memoryStore();
  const org = "pm-runtime-org";
  const who = { organization: org, actor: "owner", sessionId: null };
  const auth = function* () {
    yield* get("test", "auth");
    return { write: true, billing: true };
  };
  const method = "https://example.test/postpaid/1.0.0";
  const ref = { id: "runtime", revision: "r1" };
  const offering = {
    ...ref,
    form: "https://example.test/form/1.0.0",
    pricing: "metered" as const,
    asset: "USD" as const,
    taxMode: "inclusive" as const,
    billingPrecision: 8 as const,
    components: [
      {
        id: "requests",
        kind: "metered" as const,
        meter: "https://example.test/meter/requests",
        unitQuantity: "1",
        unitPrice: "1",
      },
    ],
    exitGraceSeconds: 60,
    acceptedMethods: [method],
    termsUrl: "https://example.test/terms",
  };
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
  const usable = new Set(["pm-old", "pm-new"]);
  const seenBacking: [string, string | undefined][] = [];
  const seenReplenish: [string, string | undefined][] = [];
  let clock = first;
  const checkout = new SubscriptionCheckout(store, auth, {
    now: () => clock,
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
    paymentMethodUsable: function* (_p, _org, pm) {
      yield* get("test", "pm");
      return usable.has(pm);
    },
    runtime: {
      domain: settlement,
      method,
      hostOrigin: "https://host.example.test",
      backingConfirmed: function* (_org, order, effectivePaymentMethodId) {
        yield* get("test", "backing");
        seenBacking.push([order.consent.paymentMethodId, effectivePaymentMethodId]);
        return effectivePaymentMethodId !== undefined && usable.has(effectivePaymentMethodId);
      },
      replenishmentConfirmed: function* (_org, order, _req, effectivePaymentMethodId) {
        yield* get("test", "replenish");
        seenReplenish.push([order.consent.paymentMethodId, effectivePaymentMethodId]);
        return effectivePaymentMethodId !== undefined && usable.has(effectivePaymentMethodId);
      },
    },
  });
  const ledger = new BillingLedger(store, auth);
  let outcome: CollectionReceipt["outcome"] = "failed";
  const rail: CollectionRail = {
    async lookup() {
      return null;
    },
    async collect(request) {
      return { ...request, eventId: crypto.randomUUID(), outcome };
    },
  };
  const order = await checkout.quote(who, org, {
    services: ["runtime"],
    maximumMicros: 4_000_000,
    paymentMethodId: "pm-old",
  });
  await checkout.approve(who, org, agreement(order));
  await checkout.advanceCollection(org, rail);
  usable.delete("pm-old");
  await checkout.retryCollection(org, 1, "pm-new");
  outcome = "paid";
  await checkout.advanceCollection(org, rail);
  expect(await ledger.serviceFunded(who, org, "runtime", first)).toBe(true);
  expect((await checkout.runtimeAuthorization(who, org)).chargeAllowed).toBe(true);

  // Spend full $2 runtime headroom and renew in Month 2 with pm-old revoked.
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
      first,
    );
    yield* settlement.acceptBinding(
      "res_pm",
      admitted.settlement,
      first,
      admitted.holdAmount,
      "create_pm",
      "create",
    );
    yield* put("resource", "res_pm", {
      resource: { uid: "res_pm", createdAt: first, confirmed: { generation: 1, spec: {} } },
    });
  });
  const allocator = new RuntimeMeterAllocator(store, ledger, settlement, "usd-v1", () => "app_1");
  const meterStart = "2026-01-31T12:00:10.000Z";
  const meterEnd = "2026-01-31T12:00:20.000Z";
  await allocator.reserve(who, org, {
    id: "full-pm",
    resourceUid: "res_pm",
    allowanceId: grant.allowanceId,
    offering: ref,
    componentId: "requests",
    maxQuantity: "2",
    periodStart: meterStart,
    periodEnd: meterEnd,
    reservedAt: first,
  });
  await allocator.record(
    org,
    "full-pm",
    {
      measurementId: "reading_full_pm",
      resourceUid: "res_pm",
      componentId: "requests",
      quantity: "2",
      periodStart: meterStart,
      periodEnd: meterEnd,
      recordedAt: meterEnd,
    },
    meterEnd,
  );
  clock = next;
  await checkout.advanceCollection(org, rail);
  expect(await ledger.serviceFunded(who, org, "runtime", next)).toBe(true);
  expect((await checkout.runtimeAuthorization(who, org)).maximumAmount).toBe("4");
  // Order stays immutable ("pm-old") while callbacks receive active "pm-new".
  expect(seenBacking.slice(1).every(([orig, eff]) => orig === "pm-old" && eff === "pm-new")).toBe(
    true,
  );
  expect(seenReplenish.length).toBeGreaterThanOrEqual(2);
  expect(seenReplenish.every(([orig, eff]) => orig === "pm-old" && eff === "pm-new")).toBe(true);
});
