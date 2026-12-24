import type { CollectionRail, CollectionReceipt, Store } from "../src/index.ts";
import { get, put } from "../src/storage/transaction.ts";
import { amount } from "../src/settlement/money.ts";
import { fixture, first, next, later } from "./threshold-contract.ts";

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function cardFixture(store: Store, organization = "card", minimum = 500_000) {
  const f = fixture(store, organization);
  const original = f.options.terms(organization);
  if (original.collectionMode !== "threshold-v1") throw new Error("Missing threshold catalog");
  f.options.terms = () => ({ ...original, cardMinimumMicros: minimum });
  const settleExact = (id: string, micros: number, submicros = 0) =>
    store.transact(organization, () =>
      f.ledger.settleTransaction(f.who, organization, id, micros, f.clock.at, submicros),
    );
  const spend = async (id: string, micros: number, submicros = 0) => {
    await f.reserve(id, micros, submicros);
    return settleExact(id, micros, submicros);
  };
  return { ...f, spend, settleExact };
}

// Recover an already paid final transfer and then close a second period
// with no final transfer at all. The processor has its own transactions.
export async function cardContract(store: Store, organization: string, phase: "seed" | "resume") {
  const f = cardFixture(store, organization);
  const payments = () => store.transact(organization, () => get<string[]>("test-card", "debits"));
  const rail: CollectionRail = {
    lookup: (key) => store.transact(organization, () => get<CollectionReceipt>("test-card", key)),
    async collect(request) {
      const event = await store.transact(organization, function* () {
        check(request.organization === organization, "Foreign customer");
        check(
          amount(request.amount) % 1_000_000n === 0n && amount(request.amount) >= 50_000_000n,
          "Invalid card transfer",
        );
        check(!(yield* get("test-card", request.externalKey)), "Resubmitted transfer");
        const paid = (yield* get<string[]>("test-card", "debits")) ?? [];
        const event: CollectionReceipt = {
          ...request,
          eventId: `evt-card-${paid.length}`,
          outcome: "paid",
        };
        yield* put("test-card", request.externalKey, event);
        yield* put("test-card", "debits", [...paid, request.amount]);
        return event;
      });
      if (request.amount === "0.5" && phase === "seed") throw new Error("Final response lost");
      return event;
    },
  };
  if (phase === "seed") {
    const order = await f.quote();
    check(
      order.terms.cardMinimumMicros === 500_000 && order.consent.cardMinimumMicros === 500_000,
      "Unpinned card terms",
    );
    await f.approve(order);
    await f.advance(rail);
    await f.spend("before", 10_305_000, 1);
    await f.advance(rail);
    f.clock.at = "2026-02-01T12:00:00.000Z";
    await f.cancel("stop-1");
    await f.advance(rail);
    check(
      (await payments())?.join() === "2,10" && !(await f.funded()),
      "Early final or missing stop",
    );
    f.clock.at = "2026-02-04T12:00:00.000Z";
    await f.approve(await f.quote());
    check(await f.funded(), "Reactivation lost base");
    await f.spend("after", 200_000, 10);
    f.clock.at = "2026-02-05T12:00:00.000Z";
    await f.cancel("stop-2");
    await f.advance(rail);
    check((await payments())?.join() === "2,10", "Duplicate base or premature settlement");
    check(
      (await f.current()).collection?.uncollectedUsage === "0.50500011",
      "Precision lost before close",
    );
    f.clock.at = next;
    await f.advance(rail);
    const summary = (await f.current()).collection;
    check(summary?.state === "pending" && summary.pendingAmount === "0.5", "Missing pending final");
    check(
      summary.closingPeriod?.start === first && summary.closingPeriod.end === next,
      "Pending payment not bound to old window",
    );
    check((await f.usage()).thresholdStatements?.length === 0, "Unconfirmed close");
    return;
  }
  f.clock.at = "2026-02-28T12:01:00.000Z";
  await f.advance(rail);
  await f.advance(rail);
  const invoice = await f.ledger.close(f.who, organization, first, f.clock.at);
  check(
    invoice.usageMicros === 10_505_000 &&
      invoice.usageSubmicros === 11 &&
      invoice.totalMicros === 12_500_000 &&
      invoice.totalSubmicros === undefined &&
      invoice.cardAdjustment?.subcent === "0.00500011" &&
      invoice.cardAdjustment.belowMinimum === "0" &&
      invoice.cardAdjustment.final &&
      invoice.payment === "paid",
    "First period misapplied",
  );
  const firstPage = await f.ledger.statementPage(f.who, organization, Date.parse(first), 0);
  check(
    firstPage.statement.total === "12.5" &&
      firstPage.statement.paymentCount === 3 &&
      firstPage.payments.map((item) => item.appliedAmount).join() === "2,10,0.5",
    "Missing card allocations",
  );
  await f.approve(await f.quote());
  await f.advance(rail);
  check(await f.funded(), "Missing new period");
  await f.spend("small", 499_999, 99);
  f.clock.at = "2026-03-01T12:00:00.000Z";
  await f.cancel("stop-3");
  await f.advance(rail);
  f.clock.at = later;
  await f.advance(rail);
  await f.advance(rail);
  const secondPage = await f.ledger.statementPage(f.who, organization, Date.parse(next), 0);
  const s = secondPage.statement;
  check(
    s.managementAmount === "0.49999999" &&
      s.total === "2" &&
      s.paymentCount === 1 &&
      s.cardAdjustment?.subcent === "0.00999999" &&
      s.cardAdjustment.belowMinimum === "0.49" &&
      s.cardAdjustment.final &&
      secondPage.payments.length === 1,
    "Duplicate or incorrect minimum adjustment",
  );
  const closed = await f.usage();
  check(
    closed.thresholdStatements?.length === 2 && closed.thresholdStatements[1]?.total === "12.5",
    "Prior statement changed",
  );
  check((await payments())?.join() === "2,10,0.5,2", "Unexpected actual card transfers");
}
