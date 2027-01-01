import {
  BillingLedger,
  SubscriptionCheckout,
  type Authorize,
  type Store,
  type CheckoutOptions,
  type CollectionReceipt,
  type CollectionRail,
} from "../src/index.ts";
import type { CheckoutOrder } from "../src/billing/checkout.ts";
import { get, put } from "../src/storage/transaction.ts";

export const first = "2026-01-31T12:00:00.000Z";
export const next = "2026-02-28T12:00:00.000Z";
export const later = "2026-03-31T12:00:00.000Z";
export function agreement(order: CheckoutOrder) {
  return {
    orderId: order.id,
    accepted: true as const,
    services: order.services,
    terms: order.terms,
    consent: order.consent,
  };
}
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
export function fixture(store: Store, organization = "org", credit = 30_000_000) {
  const who = { organization, actor: "owner", sessionId: null };
  const clock = { at: first };
  const auth: Authorize = function* (p) {
    yield* get("test", "role");
    return { write: p.actor === "owner", billing: p.actor === "owner" };
  };
  const options: CheckoutOptions = {
    now: () => clock.at,
    collection: { maximumUncollectedMicros: credit },
    terms: () => ({
      currency: "USD",
      collectionMode: "threshold-v1",
      minimumMicros: 0,
      monthlyBaseMicros: 2_000_000,
      thresholdMicros: 10_000_000,
      billingPeriod: "utc-monthly-anniversary",
      taxMode: "inclusive",
      priceVersion: "new-usd",
    }),
    management: () => ({
      priceVersion: "new-usd",
      runnerUnit: "runner-minute",
      runnerUnitMicros: 10_000,
      stateUnit: "state-86400000000000-byte-ms",
      stateUnitMicros: 1,
    }),
    paymentMethodUsable: function* (_p, _org, method) {
      return method === "mock" && !(yield* get("test", "bad-method"));
    },
  };
  const ledger = new BillingLedger(store, auth);
  const checkout = new SubscriptionCheckout(store, auth, options);
  const reserve = (id: string, amountMicros: number, sub = 0) =>
    ledger.reserve(who, organization, {
      id,
      service: "management",
      meter: "hosted-runner",
      at: clock.at,
      priceVersion: "new-usd",
      appId: "application",
      amountMicros,
      ...(sub ? { amountSubmicros: sub } : {}),
    });
  const quote = (maximumMicros = 50_000_000) =>
    checkout.quote(who, organization, {
      services: ["management"],
      paymentMethodId: "mock",
      maximumMicros,
    });
  const approve = (order: CheckoutOrder) => checkout.approve(who, organization, agreement(order));
  const current = () => checkout.current(who, organization);
  const funded = () => ledger.serviceFunded(who, organization, "management", clock.at);
  const usage = () => ledger.usageBreakdown(who, organization, clock.at);
  const settle = (id: string, micros: number) =>
    ledger.settle(who, organization, id, micros, clock.at);
  const cancel = (id = "cancel") =>
    checkout.cancel(who, organization, { operationId: id, service: "management" });
  const advance = (rail: CollectionRail) => checkout.advanceCollection(organization, rail);
  return {
    store,
    who,
    organization,
    clock,
    ledger,
    checkout,
    options,
    auth,
    reserve,
    settle,
    quote,
    approve,
    current,
    funded,
    usage,
    cancel,
    advance,
  };
}

// The test rail commits to a different transaction before dropping a reply.
// Recovery gets a new service instance and only the durable records.
export async function thresholdContract(
  store: Store,
  organization: string,
  phase: "seed" | "resume",
) {
  const f = fixture(store, organization);
  const rail: CollectionRail = {
    lookup: (key) => store.transact(organization, () => get<CollectionReceipt>("test-remote", key)),
    async collect(request) {
      const outcome = await store.transact(organization, function* () {
        check(
          !(yield* get("test-remote", request.externalKey)),
          "A successful external transfer was resubmitted",
        );
        const index = (yield* get<string[]>("test-charges", "all")) ?? [];
        const receipt: CollectionReceipt = {
          ...request,
          eventId: `evt-${index.length}`,
          outcome: "paid",
        };
        yield* put("test-remote", request.externalKey, receipt);
        yield* put("test-charges", "all", [...index, request.amount]);
        return receipt;
      });
      if (request.amount === "10" && phase === "seed") throw new Error("Lost response");
      return outcome;
    },
  };
  if (phase === "seed") {
    const order = await f.quote(25_400_000);
    check((await f.approve(order)).state === "collecting", "Expected first payment");
    check(!(await f.funded()), "No access before first payment");
    await f.advance(rail);
    check(await f.funded(), "Missing confirmed service");
    await f.reserve("spend", 23_400_000);
    await f.settle("spend", 23_400_000);
    await f.advance(rail);
    const pending = (await f.current()).collection;
    check(
      pending?.pendingAmount === "10" && pending.uncollectedUsage === "23.4" && (await f.funded()),
      "Unknown payment must keep its entire exposure, inside the paid month",
    );
    return;
  }
  f.clock.at = next;
  await f.advance(rail);
  const mid = (await f.current()).collection;
  check(
    mid?.collectedUsage === "10" && mid.uncollectedUsage === "13.4" && !(await f.funded()),
    "First payment was not recovered exactly once",
  );
  await f.advance(rail);
  check(
    (await f.current()).collection?.uncollectedUsage === "3.4",
    "Second threshold not collected",
  );
  await f.advance(rail);
  const invoice = await f.ledger.invoice(f.who, organization, first);
  check(
    invoice.payment === "paid" &&
      invoice.totalMicros === 25_400_000 &&
      invoice.lineCount === 1 &&
      invoice.minimumAdjustmentMicros === 0,
    "Bad statement",
  );
  const statements = (await f.usage()).thresholdStatements;
  check(statements?.length === 1, "Missing closed threshold statement");
  const statement = statements[0];
  check(
    statement?.start === first &&
      statement.end === next &&
      statement.baseMicros === 2_000_000 &&
      statement.managementAmount === "23.4" &&
      statement.runtimeAmount === "0" &&
      statement.total === "25.4" &&
      statement.paymentCount === 4,
    "Incorrect threshold statement totals",
  );
  const detail = await f.ledger.statementPage(f.who, organization, Date.parse(first), 0);
  check(
    detail.after === 0 &&
      detail.nextAfter === null &&
      detail.payments
        .map((p) => `${p.sequence}:${p.component}:${p.amount}:${p.appliedAmount}`)
        .join(",") === "1:base:2:2,2:usage:10:10,3:usage:10:10,4:usage:5.4:3.4",
    "Incorrect threshold payment allocations",
  );
  const current = (await f.current()).collection;
  check(
    current?.basePaidMicros === 2_000_000 &&
      current.recent.length === 4 &&
      current.collectedUsage === "0" &&
      current.state === "current" &&
      (await f.funded()),
    "Bad renewal",
  );
  check((await f.usage()).projectedMicros === 2_000_000, "Renewal should reset only the period");
  await f.advance(rail);
  const charged = await store.transact(organization, () => get<string[]>("test-charges", "all"));
  check(charged?.join(",") === "2,10,10,5.4", "Missing or duplicate provider charge");
}
