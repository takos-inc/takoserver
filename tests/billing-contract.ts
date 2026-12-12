import {
  BillingLedger,
  SubscriptionCheckout,
  createAccountApi,
  Host,
  HostKeys,
  Problem,
  Settlement,
  type Offering,
  type PaymentMethod,
  type Principal,
  type Store,
  type Authorize,
} from "../src/index.ts";
import { get } from "../src/storage/transaction.ts";
import { form, key, operation, rejectCode, target } from "./host-contract.ts";

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
export async function billingContract(store: Store, organization: string) {
  let now = "2026-01-31T12:30:34.567Z";
  const p: Principal = { organization, actor: "owner", sessionId: null };
  const authorize: Authorize = function* (actor) {
    if (yield* get("test", "billing-revoked")) throw new Problem(401, "unauthenticated");
    return { write: actor.actor === "owner", billing: true };
  };
  const ledger = new BillingLedger(
    store,
    authorize,
    (_org, period) => "https://billing.example/invoices/" + Date.parse(period),
  );
  const consent = {
    priceVersion: "mock-1",
    minimumMicros: 2_000_000,
    maximumMicros: 3_000_000,
    currency: "USD",
    taxMode: "inclusive",
    paymentMethodId: "test-postpaid",
  } as const;
  await rejectCode(
    ledger.consent({ ...p, actor: "viewer" }, organization, "consent", consent),
    "forbidden",
  );
  const checkout = new SubscriptionCheckout(store, authorize, {
    now: () => now,
    terms: () => ({
      currency: "USD",
      taxMode: "inclusive",
      minimumMicros: consent.minimumMicros,
      priceVersion: consent.priceVersion,
      billingPeriod: "utc-monthly-anniversary",
      prices: {
        management: { unit: "runner", unitMicros: 500000 },
        runtime: { unit: "update", unitMicros: 1000000 },
      },
    }),
    paymentMethodUsable: function* (_p, _org, id) {
      return id === consent.paymentMethodId && !(yield* get("test", "disabled"));
    },
  });
  const account = createAccountApi({
    baseUrl: "https://billing.example",
    checkout,
    ledger,
    now: () => now,
    authenticate: async () => ({ principal: p, credential: "bearer", audience: "service" }),
  });
  const bearer = crypto.randomUUID();
  async function request(path: string, body?: unknown, replay?: string) {
    return account(
      new Request(`https://billing.example/account/${path}`, {
        headers: {
          Authorization: `Bearer ${bearer}`,
          "Content-Type": "application/json",
          ...(replay ? { "Idempotency-Key": key(replay) } : {}),
        },
        method: body ? "POST" : "GET",
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
  }
  const input = {
    services: ["management", "runtime"],
    maximumMicros: consent.maximumMicros,
    paymentMethodId: consent.paymentMethodId,
  };
  const quote = await request("quotes", input, "checkout");
  check(quote.status === 201, "purchase quote");
  const order = (await quote.json()) as Awaited<ReturnType<typeof checkout.quote>>;
  check((await checkout.current(p, organization)).consent === null, "quote starts no service");
  const quoteReplay = await request("quotes", input, "checkout");
  check(
    ((await quoteReplay.json()) as { id: string }).id === order.id,
    "quote replay after response loss",
  );
  const approval = {
    orderId: order.id,
    accepted: true,
    services: order.services,
    terms: order.terms,
    consent: order.consent,
  };
  const approve = () => request(`orders/${order.id}/approve`, approval);
  check(
    (await Promise.all([approve(), approve()])).every((r) => r.status === 200),
    "one atomic two-service activation",
  );
  const method: PaymentMethod = {
    method: "https://example.test/method/1.0.0",
    asset: "USD",
    billingModel: "postpaid",
    minAmount: "0.01",
    maxAmount: "100",
    supportsStanding: true,
    maxWindowSeconds: 86400,
    supportsTopUp: true,
    refundPolicy: "none",
    autonomous: true,
  };
  const offer: Offering = {
    id: "paid",
    revision: "r1",
    form: form.form,
    pricing: "metered",
    asset: "USD",
    taxMode: "inclusive",
    billingPrecision: 6,
    components: [
      { id: "create", kind: "action", action: "create", price: "0.75" },
      { id: "update", kind: "action", action: "update", price: "1" },
    ],
    exitGraceSeconds: 86400,
    acceptedMethods: [method.method],
    termsUrl: "https://example.test/terms",
  };
  const offering = { id: offer.id, revision: offer.revision };
  const profile = new Settlement({
    offerings: [offer],
    active: [offering],
    methods: [method],
    taxMode: "inclusive",
    reconcileLimitSeconds: 60,
    usageDelayLimitSeconds: 60,
  });
  const a = await store.transact(organization, () =>
    profile.open(
      true,
      key("open"),
      "open-digest",
      "standing",
      { method: method.method, asset: "USD", maxAmount: "10" },
      now,
      true,
    ),
  );
  const keys = await HostKeys.fromBytes(new Uint8Array(32).fill(1), new Uint8Array(32).fill(2));
  const host = new Host({
    store,
    keys,
    forms: [form],
    capacity: 10,
    profile,
    authorize,
    clock: () => Date.parse(now),
    accounting: { ledger, priceVersion: "mock-1", appFor: () => "app-one" },
  });
  const management = {
    service: "management",
    meter: "hosted-runner",
    id: "run",
    appId: "app-one",
    priceVersion: "mock-1",
    amountMicros: 500_000,
    at: now,
  } as const;
  await ledger.reserve(p, organization, management);
  await ledger.settle(p, organization, "run", 500_000, now);
  const create = operation(
    await host.mutate(p, key("install"), {
      action: "create",
      body: {
        form: form.form,
        name: "billable",
        spec: { value: "first" },
        settlement: { offering, allowanceId: a.id },
      },
    }),
  );
  check(create.settlement?.status === "held", "both budgets reserved on create");
  await host.dispatch(organization, create.id, target);
  const uid = create.resourceUid;
  now = "2026-01-31T12:45:00.000Z";
  check(
    (await request("cancellations", { service: "management" }, "stop")).status === 200,
    "management contract cancelled",
  );
  const change = operation(
    await host.mutate(p, key("new"), {
      action: "update",
      uid,
      generation: 1,
      body: { spec: { value: "second" } },
    }),
  );
  await host.dispatch(organization, change.id, target);
  check(
    (await host.read(p, uid)).confirmed?.generation === 2,
    "runtime survives management cancellation",
  );
  await rejectCode(
    host.mutate(p, key("too-much"), {
      action: "update",
      uid,
      generation: 2,
      body: { spec: { value: "third" } },
    }),
    "billing-limit",
  );
  check(
    (await host.read(p, uid)).generation === 2,
    "budget rejection rolls back operation and hold",
  );
  const balance = () => store.transact(organization, () => profile.allowance(true, a.id));
  check((await balance()).heldAmount === "0", "no hold on rejection");
  const snapshot = await request("usage");
  const usage = (await snapshot.json()) as Awaited<ReturnType<typeof ledger.usageBreakdown>>;
  check(
    snapshot.status === 200 &&
      usage.projectedMicros === 2250000 &&
      usage.byService.runtime.usageMicros === 1750000 &&
      usage.byService.management.usageMicros === 500000,
    "public account usage matches the ledger",
  );
  const anchor = "2026-01-31T12:30:00.000Z";
  now = "2026-02-28T12:30:00.000Z";
  const bill = await ledger.close(p, organization, anchor, now);
  check(
    bill.totalMicros === 2250000 && bill.minimumAdjustmentMicros === 0 && bill.lines.length === 3,
    "single invoice includes both services once",
  );
  await ledger.close(p, organization, anchor, now);
  const closed = await balance();
  check(
    closed.status === "active" &&
      closed.billedAmount === "1.75" &&
      closed.availableAmount === "8.25" &&
      closed.receiptUrl !== null,
    "standing authorization preserves cumulative values",
  );
  const summary = await store.transact(organization, () =>
    profile.summary(true, organization, now),
  );
  check(
    summary.currencies[0]?.billedSpend === "1.75" && summary.latestReceipts.length === 1,
    "management fees stay outside Settlement",
  );
  await ledger.preparePayment(p, organization, anchor, "intent1");
  await ledger.recordPaymentEvent(p, organization, anchor, "intent1", "event1", "paid");
  check(
    (await ledger.recordPaymentEvent(p, organization, anchor, "intent1", "late", "failed"))
      .payment === "paid",
    "late decline cannot undo success",
  );
  const view = await ledger.view(p, organization, now);
  check(
    view.active.runtime && !view.active.management && view.projectedMicros === 2000000,
    "only remaining service renews",
  );

  const late = operation(
    await host.mutate(p, key("late-action"), {
      action: "update",
      uid,
      generation: 2,
      body: { spec: { value: "delayed" } },
    }),
  );
  await host.dispatch(organization, late.id, {
    ...target,
    async execute() {
      return { status: "unknown" };
    },
  });
  now = "2026-02-28T12:31:00.000Z";
  check((await host.maintain(organization)).released === 0, "hold remains through exact deadline");
  now = "2026-02-28T12:31:00.001Z";
  check((await host.maintain(organization)).released === 1, "release overdue hold once");
  check((await host.maintain(organization)).released === 0, "repeated maintenance is safe");
  const waiting = await host.operation(p, late.id);
  check(
    waiting.status === "pending" && waiting.settlement?.status === "released",
    "still reconciling after release",
  );
  check(
    (await balance()).heldAmount === "0" &&
      (await ledger.view(p, organization, now)).period?.reservedMicros === 0,
    "both budgets restored together",
  );
  now = "2026-02-28T12:32:00.000Z";
  await host.dispatch(organization, late.id, target);
  check(
    (await host.operation(p, late.id)).status === "succeeded" &&
      (await balance()).chargedAmount === "1.75",
    "late confirmation cannot recapture",
  );
}
