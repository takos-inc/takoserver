import {
  BillingLedger,
  SubscriptionCheckout,
  createAccountApi,
  createManagementApi,
  type ManagementQuote,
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
import { get, put, remove } from "../src/storage/transaction.ts";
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
  let stateUnitMicros = 20;
  let priceVersion: string = consent.priceVersion;
  const catalog = () => ({
    priceVersion,
    runnerUnit: "runner",
    stateUnit: "MiB-hour",
    runnerUnitMicros: 500000,
    stateUnitMicros,
  });
  const checkout = new SubscriptionCheckout(store, authorize, {
    runtime: {
      domain: profile,
      hostOrigin: "https://host.example",
      method: method.method,
      backingConfirmed: function* (org, order) {
        return (
          org === organization &&
          order.organization === org &&
          order.consent.maximumMicros === 3000000 &&
          !!(yield* get("test", "approved." + order.id))
        );
      },
    },
    now: () => now,
    management: catalog,
    terms: () => ({
      currency: "USD",
      taxMode: "inclusive",
      minimumMicros: consent.minimumMicros,
      priceVersion,
      billingPeriod: "utc-monthly-anniversary",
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
    order.terms.runtimeAllowance?.maximumAmount === "3" &&
      order.terms.runtimeAllowance.method === method.method,
    "review includes exact standing terms",
  );
  check("rates" in order.terms, "checkout supplies a full rate table");
  const rates = order.terms.rates;
  check(
    rates.management?.runner.unitMicros === 500_000 &&
      rates.management.state?.unitMicros === stateUnitMicros &&
      rates.management.state.unit === "MiB-hour",
    "both management rates are pinned",
  );
  check(
    rates.runtime?.length === 1 &&
      rates.runtime[0]?.id === offering.id &&
      rates.runtime[0].revision === offering.revision &&
      rates.runtime[0].components.length === 2 &&
      rates.runtime[0].components.every(
        (part, index) => part.kind === "action" && part.price === (index === 0 ? "0.75" : "1"),
      ),
    "selected Offering and both action prices are pinned",
  );
  stateUnitMicros++;
  check((await approve()).status === 409, "stale state price is refused before funding");
  check(
    (await checkout.status(p, organization, order.id)).state === "expired",
    "stale pending order requires a fresh quote",
  );
  stateUnitMicros--;
  check((await request("runtime-authorization")).status === 404, "quotes grant no spending power");
  check((await approve()).status === 402, "backing is required");
  check(
    (await checkout.current(p, organization)).consent === null &&
      (await store.transact(organization, () => profile.allowances(true))).length === 0,
    "no activation or allowance on settlement refusal",
  );
  await store.transact(organization, () => put("test", "approved." + order.id, true));
  check(
    (
      await request(`orders/${order.id}/approve`, {
        ...approval,
        terms: {
          ...order.terms,
          runtimeAllowance: { ...order.terms.runtimeAllowance, maximumAmount: "4" },
        },
      })
    ).status === 409,
    "cannot raise spending by echo",
  );

  check(
    (await Promise.all([approve(), approve()])).every((r) => r.status === 200),
    "one atomic two-service activation",
  );
  stateUnitMicros++;
  check((await approve()).status === 200, "a different catalog cannot block an approved replay");
  const history = await checkout.status(p, organization, order.id);
  check(
    history.state === "approved" &&
      "rates" in history.order.terms &&
      history.order.terms.rates.management?.state?.unitMicros === 20,
    "approved order retains its original rate",
  );
  stateUnitMicros--;
  const authorization = await request("runtime-authorization");
  check(authorization.status === 200, "service reads grant only after approval");
  const a = (await authorization.json()) as Awaited<
    ReturnType<typeof checkout.runtimeAuthorization>
  >;
  check(
    a.hostOrigin === "https://host.example" &&
      a.principal === organization &&
      a.method === method.method &&
      a.maximumAmount === "3" &&
      a.chargeAllowed,
    "exact standing approval",
  );
  check(
    (await store.transact(organization, () => profile.allowances(true))).length === 1,
    "approval replay cannot duplicate allowance",
  );
  await store.transact(organization, () => put("test", "disabled", true));
  check(
    (await request("runtime-authorization")).status === 404,
    "disabled payment stops delegation",
  );
  await store.transact(organization, () => remove("test", "disabled"));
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
  check(
    (await checkout.runtimeAuthorization(p, organization)).id === a.id,
    "management cancellation preserves grant",
  );
  check(
    (
      await store.transact(organization, () =>
        checkout.runtimeAuthorizationTransaction(p, organization),
      )
    ).id === a.id,
    "the transaction-local grant matches the current contract",
  );
  await rejectCode(
    store.transact(organization, function* () {
      yield* put("test", "billing-revoked", true);
      return yield* checkout.runtimeAuthorizationTransaction(p, organization);
    }),
    "unauthenticated",
  );
  check(
    !(await store.transact(organization, () => get("test", "billing-revoked"))),
    "revoked approval cannot commit the surrounding transaction",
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
      closed.availableAmount === "1.25" &&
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
  await host.maintain(organization);
  check(
    (await host.nextMaintenance(organization)) === Date.parse("2026-02-28T12:31:00.001Z"),
    "release alarm follows the inclusive hold deadline",
  );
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
  check(
    (await request("cancellations", { service: "runtime" }, "stop-runtime")).status === 200,
    "runtime cancellation stops standing grant",
  );
  check(
    (await request("runtime-authorization")).status === 404 &&
      (await balance()).status === "closing",
    "no stale grant after cancellation",
  );
  check(
    (await approve()).status === 200 && (await request("runtime-authorization")).status === 404,
    "old approval replay never reactivates",
  );
  const exit = operation(
    await host.mutate(p, key("exit"), { action: "delete", uid, generation: 3 }),
  );
  await host.dispatch(organization, exit.id, target);
  check((await host.operation(p, exit.id)).status === "succeeded", "exit stays available");

  // Rejoin during the same billing period. Keep one settled measurement, one
  // outstanding reservation and one unreserved quote across the price change.
  const stateOrder = await checkout.quote(p, organization, { ...input, services: ["management"] });
  const echo = (o: typeof order) => ({
    orderId: o.id,
    accepted: true as const,
    services: o.services,
    terms: o.terms,
    consent: o.consent,
  });
  await checkout.approve(p, organization, echo(stateOrder));
  const machine = createManagementApi({
    baseUrl: "https://billing.example",
    ledger,
    store,
    priceCatalog: catalog,
    now: () => now,
    verifyMachineCredential: async () => ({
      audience: "management-metering",
      principal: p,
      sourceId: "state",
    }),
    ownsWork: function* (_identity, work) {
      return work.appId === "app-one" && !(yield* get("test", "revoked"));
    },
    verifyMeasurement: function* (_identity, _q, units) {
      return units === 2 && !(yield* get("test", "revoked"));
    },
  });
  const meter = (path: string, payload?: unknown) =>
    machine(
      new Request(`https://billing.example/management/metering/quotes${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      }),
    );
  const state = async (workId: string, reserve = true) => {
    const response = await meter("", {
      workId,
      appId: "app-one",
      meter: "hosted-state",
      maxUnits: 5,
    });
    check(response.status === 201, "state work quoted");
    const q = (await response.json()) as ManagementQuote;
    if (reserve) check((await meter(`/${q.id}/reserve`)).status === 200, "state work reserved");
    return q;
  };
  const finish = async (q: ManagementQuote, expected: number) => {
    const response = await meter(`/${q.id}/finalize`, { units: 2 });
    const result = (await response.json()) as ManagementQuote;
    check(
      response.status === 200 &&
        result.priceVersion === q.priceVersion &&
        result.settledMicros === expected,
      "measurement settles at its reserved rate",
    );
  };
  await finish(await state("before"), 40);
  const held = await state("held");
  const unfunded = await state("unfunded", false);
  now = "2026-02-28T12:33:00.000Z";
  await checkout.cancel(p, organization, { operationId: "stop-again", service: "management" });
  priceVersion = "mock-2";
  stateUnitMicros = 30;
  const originalKey = await request("quotes", input, "checkout");
  check(
    ((await originalKey.json()) as typeof order).id === order.id,
    "original key retains history",
  );
  const renewed = await request("quotes", input, "renewed");
  check(renewed.status === 201, "both contracts ended, new rates may be offered");
  const replacement = (await renewed.json()) as typeof order;
  check(
    replacement.id !== order.id &&
      "rates" in replacement.terms &&
      replacement.terms.rates.management?.state?.unitMicros === 30 &&
      replacement.terms.priceVersion === priceVersion,
    "fresh order shows new rates",
  );
  const resume = () => request(`orders/${replacement.id}/approve`, echo(replacement));
  check((await resume()).status === 402, "a new runtime allowance requires its own backing");
  const inactive = await checkout.current(p, organization);
  check(
    !inactive.active.management &&
      !inactive.active.runtime &&
      inactive.consent?.priceVersion === "mock-1",
    "failed approval leaves old consent intact",
  );
  await store.transact(organization, () => put("test", `approved.${replacement.id}`, true));
  check(
    (await resume()).status === 200 && (await resume()).status === 200,
    "new approval is replayable",
  );
  const renewedGrant = await checkout.runtimeAuthorization(p, organization);
  check(
    renewedGrant.id !== a.id &&
      (await approve()).status === 200 &&
      (await checkout.runtimeAuthorization(p, organization)).id === renewedGrant.id &&
      (await store.transact(organization, () => profile.allowances(true))).length === 2,
    "old approval cannot restore its allowance or open another one",
  );
  const current = await checkout.current(p, organization);
  const after = await ledger.usageBreakdown(p, organization, now);
  check(
    current.anchor === anchor &&
      current.consent?.priceVersion === priceVersion &&
      after.usageMicros === 40 &&
      after.reservedMicros === 100 &&
      after.period?.start === bill.periodEnd,
    "renewal preserves anniversary, usage and pending work",
  );
  await rejectCode(
    ledger.reserve(p, organization, {
      ...management,
      at: now,
      priceVersion,
      id: "cannot-reset-cap",
      amountMicros: consent.maximumMicros - 139,
    }),
    "billing-limit",
  );
  check(
    (await meter(`/${unfunded.id}/reserve`)).status === 409,
    "an old quote grants no new reservation",
  );
  await finish(held, 40);
  await finish(held, 40);
  await finish(await state("after"), 60);
  const invoice = await ledger.close(p, organization, bill.periodEnd, "2026-03-31T12:30:00.000Z");
  check(
    invoice.usageMicros === 140 &&
      invoice.lineCount === 3 &&
      invoice.totalMicros === consent.minimumMicros &&
      invoice.minimumAdjustmentMicros === consent.minimumMicros - 140,
    "single minimum across old and new prices",
  );
}
