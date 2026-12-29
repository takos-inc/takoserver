import { expect, test } from "bun:test";
import type { CollectionRail, CollectionReceipt, CollectionRequest } from "../src/index.ts";
import { validCardStatement, cardClosing, cardUsageDue } from "../src/billing/card-settlement.ts";
import { validCheckoutAgreement, isThreshold } from "../src/billing/rates.ts";
import { amount, decimal } from "../src/settlement/money.ts";
import { memoryStore } from "./memory.ts";
import { first, next, later, agreement } from "./threshold-contract.ts";
import { cardFixture, cardContract } from "./card-contract.ts";

async function open(cap = 50_000_000, minimum = 500_000) {
  const f = cardFixture(memoryStore(), "org", minimum);
  let outcome: CollectionReceipt["outcome"] = "paid";
  const events = new Map<string, CollectionReceipt>();
  const attempts: CollectionRequest[] = [];
  const rail: CollectionRail = {
    async lookup(key) {
      return events.get(key) ?? null;
    },
    async collect(request) {
      const prior = events.get(request.externalKey);
      if (prior) return prior;
      const event = { ...request, outcome, eventId: crypto.randomUUID() };
      events.set(request.externalKey, event);
      attempts.push(request);
      return event;
    },
  };
  const order = await f.quote(cap);
  await f.approve(order);
  await f.advance(rail);
  f.clock.at = "2026-02-01T00:01:00.000Z";
  const statement = () => f.ledger.statementPage(f.who, f.organization, Date.parse(first), 0);
  const advance = () => f.advance(rail);
  return {
    ...f,
    order,
    attempts,
    rail,
    events,
    advance,
    statement,
    setOutcome(value: typeof outcome) {
      outcome = value;
    },
    transfers: () => attempts.map((t) => t.amount),
  };
}

test("the same restart contract covers a lost card capture and a later sub-minimum close", async () => {
  const store = memoryStore();
  await cardContract(store, "org", "seed");
  await cardContract(store, "org", "resume");
});

test("the processor minimum is bounded by base and threshold, explicit in the order, and immutable after approval", async () => {
  for (const value of [0, -10_000, 1, 499_999, 2_010_000, NaN, Number.MAX_SAFE_INTEGER]) {
    const invalid = cardFixture(memoryStore(), "org", value);
    await expect(invalid.quote()).rejects.toThrow();
  }
  const f = cardFixture(memoryStore(), "org");
  const order = await f.quote();
  expect(validCheckoutAgreement(order.terms, order.consent, order.services)).toBe(true);
  expect(
    validCheckoutAgreement(
      { ...order.terms, cardMinimumMicros: 510_000 },
      order.consent,
      order.services,
    ),
  ).toBe(false);
  expect(isThreshold({ ...order.terms, thresholdMicros: 490_000 })).toBe(false);
  const forged = structuredClone(agreement(order));
  delete forged.consent.cardMinimumMicros;
  await expect(f.checkout.approve(f.who, "org", forged)).rejects.toThrow();
  const approved = await open();
  const catalog = approved.options.terms("org");
  if (!isThreshold(catalog)) throw new Error("Requires threshold terms");
  approved.options.terms = () => ({ ...catalog, cardMinimumMicros: 600_000 });
  expect((await approved.current()).quoteUnavailable).toBe(true);
  expect((await approved.current()).collection?.cardMinimumMicros).toBe(500_000);
  expect((await approved.approve(approved.order)).state).toBe("approved");
  await approved.spend("test", 500_000);
  approved.clock.at = "2026-02-01T00:02:00.000Z";
  await approved.cancel();
  approved.clock.at = next;
  await approved.advance();
  await approved.advance();
  expect(approved.transfers()).toEqual(["2", "0.5"]);
});

test("monthly rounding follows aggregation across tiny lines and never replenishes the gross cap", async () => {
  const f = await open(2_010_000);
  await f.spend("a", 4_999, 99);
  await f.spend("b", 5_000);
  expect((await f.usage()).projectedSubmicros).toBe(99);
  await expect(f.reserve("over", 0, 2)).rejects.toMatchObject({ code: "billing-limit" });
  await f.spend("last", 0, 1);
  await expect(f.reserve("extra", 0, 1)).rejects.toMatchObject({ code: "billing-limit" });
  f.clock.at = next;
  await f.advance();
  expect(f.transfers()).toEqual(["2", "2.01"]);
  const s = await f.statement();
  expect(s.statement).toMatchObject({
    managementAmount: "0.01",
    total: "2.01",
    cardAdjustment: { subcent: "0", belowMinimum: "0", final: false },
  });
  expect(s.payments.map((p) => p.appliedAmount)).toEqual(["2", "0.01"]);
});

test("two sub-cent months do not accumulate, including while a reservation remains open", async () => {
  const f = await open();
  await f.reserve("held", 9_999, 99);
  f.clock.at = next;
  await f.advance();
  expect(f.transfers()).toEqual(["2"]);
  await f.settleExact("held", 9_999, 99);
  await f.advance();
  expect((await f.statement()).statement).toMatchObject({
    managementAmount: "0.00999999",
    total: "2",
    paymentCount: 1,
    cardAdjustment: { subcent: "0.00999999", belowMinimum: "0", final: false },
  });
  await f.spend("new", 9_999, 99);
  f.clock.at = later;
  await f.advance();
  expect(f.transfers()).toEqual(["2", "2", "2"]);
  expect((await f.usage()).thresholdStatements?.map((s) => s.total)).toEqual(["2", "2"]);
});

test("closing survives simultaneous alarms at both sides of a non-default payment floor", async () => {
  for (const [micros, sub, settled, waived] of [
    [0, 0, "0", "0"],
    [9_999, 99, "0", "0"],
    [299_999, 99, "0", "0.29"],
    [300_000, 0, "0.3", "0"],
    [300_000, 1, "0.3", "0"],
    [9_999_999, 99, "9.99", "0"],
  ] as const) {
    const f = await open(50_000_000, 300_000);
    if (micros || sub) await f.spend("usage", micros, sub);
    f.clock.at = "2026-02-01T00:02:00.000Z";
    await f.cancel();
    const alarm = () => f.checkout.collectionDueInMs("org");
    expect(await alarm()).toBe(Date.parse(next) - Date.parse(f.clock.at));
    await f.advance();
    expect(f.transfers()).toEqual(["2"]);
    f.clock.at = next;
    await Promise.all([f.advance(), f.advance()]);
    await f.advance();
    expect(await alarm()).toBeNull();
    const { statement, payments } = await f.statement();
    expect(statement.total).toBe(decimal(amount("2") + amount(settled)));
    expect(statement.cardAdjustment?.belowMinimum).toBe(waived);
    expect(f.transfers()).toEqual(settled === "0" ? ["2"] : ["2", settled]);
    expect(payments.map((p) => p.appliedAmount)).toEqual(f.transfers());
  }
});

test("a confirmed renewal decline and cancellation preserve the previous usage floor without another base", async () => {
  for (const micros of [499_999, 500_000]) {
    const f = await open();
    await f.spend("spent", micros, 99);
    f.clock.at = next;
    f.setOutcome("failed");
    await f.advance();
    await f.cancel();
    expect((await f.usage()).thresholdStatements).toHaveLength(0);
    expect((await f.current()).collection?.state).toBe("failed");
    await Promise.all([f.advance(), f.advance()]);
    if (micros === 499_999) {
      expect((await f.usage()).thresholdStatements).toHaveLength(1);
      expect((await f.statement()).statement).toMatchObject({
        total: "2",
        cardAdjustment: { final: true, subcent: "0.00999999", belowMinimum: "0.49" },
      });
      await expect(f.checkout.retryCollection("org", 2)).rejects.toMatchObject({
        code: "billing-conflict",
      });
    } else {
      expect((await f.usage()).thresholdStatements).toHaveLength(0);
      expect((await f.current()).collection?.state).toBe("failed");
      await f.checkout.retryCollection("org", 2);
    }
    f.setOutcome("paid");
    await f.advance();
    await f.advance();
    expect(f.transfers()).toEqual(micros === 499_999 ? ["2", "2.49"] : ["2", "2.5", "0.5"]);
    expect((await f.statement()).payments.map((p) => p.sequence)).toEqual(
      micros === 499_999 ? [1] : [1, 3],
    );
  }
});

test("a pending confirmation after cancellation is reconciled with the original split and paid once", async () => {
  const f = await open();
  await f.spend("spent", 499_999, 99);
  f.clock.at = next;
  f.setOutcome("pending");
  await f.advance();
  await f.cancel();
  const request = f.attempts[1]!;
  expect(request.amount).toBe("2.49");
  await f.advance();
  expect((await f.usage()).thresholdStatements).toHaveLength(0);
  f.events.set(request.externalKey, { ...request, outcome: "paid", eventId: "confirmed" });
  await f.advance();
  const { statement, payments } = await f.statement();
  expect(statement).toMatchObject({
    total: "2.49",
    cardAdjustment: { final: false, belowMinimum: "0", subcent: "0.00999999" },
  });
  expect(payments[1]).toMatchObject({ amount: "2.49", appliedAmount: "0.49", component: "usage" });
  f.clock.at = later;
  await f.advance();
  expect(f.transfers()).toEqual(["2", "2.49"]);
  expect((await f.usage()).thresholdStatements?.map((s) => s.total)).toEqual(["2", "2.49"]);
});

test("a quoted floor change makes an unapproved order stale", async () => {
  const f = cardFixture(memoryStore());
  const quote = await f.quote();
  const original = f.options.terms(f.organization);
  if (!isThreshold(original)) throw new Error("Missing threshold");
  f.options.terms = () => ({ ...original, cardMinimumMicros: 600_000 });
  expect((await f.checkout.status(f.who, f.organization, quote.id)).state).toBe("expired");
  await expect(f.approve(quote)).rejects.toMatchObject({ code: "billing-conflict" });
  expect((await f.quote()).consent.cardMinimumMicros).toBe(600_000);
});

test("the independent closing calculation rejects altered reductions and agrees with the transfer at exact boundaries", () => {
  let checks = 0;
  for (const minimumMicros of [10_000, 500_000, 2_000_000]) {
    const terms = {
      currency: "USD",
      collectionMode: "threshold-v1",
      minimumMicros: 0,
      monthlyBaseMicros: 2_000_000,
      thresholdMicros: 10_000_000,
      cardMinimumMicros: minimumMicros,
    } as const;
    for (const final of [true, false]) {
      for (const cents of [0, 1, 49, 50, 51, 199, 200, 201, 999]) {
        for (const fraction of [0n, 1n, 50n, 999_999n]) {
          const tail = BigInt(cents) * 1_000_000n + fraction;
          const usage = amount("30") + tail;
          const { adjustment, waived } = cardClosing(
            usage,
            minimumMicros,
            terms.thresholdMicros,
            final,
          );
          const net = amount("2") + usage - waived;
          expect(cardUsageDue(tail, terms, final)).toBe(tail - waived);
          expect(validCardStatement({ cardAdjustment: adjustment }, 2_000_000, usage, net)).toBe(
            true,
          );
          expect(
            validCardStatement(
              { cardAdjustment: { ...adjustment, subcent: "0.00" } },
              2_000_000,
              usage,
              net,
            ),
          ).toBe(false);
          expect(
            validCardStatement({ cardAdjustment: adjustment }, 2_000_000, usage, net + 1n),
          ).toBe(false);
          expect(waived).toBeLessThan(final ? BigInt(minimumMicros) * 100n : 1_000_000n);
          checks++;
        }
      }
    }
  }
  expect(checks).toBe(216);
});
