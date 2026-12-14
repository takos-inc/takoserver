import { get, put, remove } from "../src/storage/transaction.ts";
import type { CheckoutOrder } from "../src/billing/checkout.ts";
import { expect, test } from "bun:test";
import {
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
  await expect(f.reserve("new", 1)).rejects.toThrow();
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
