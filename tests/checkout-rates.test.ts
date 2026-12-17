import { expect, test } from "bun:test";
import {
  SubscriptionCheckout,
  type CheckoutOptions,
  type CheckoutOrder,
  type CheckoutApproval,
  type CheckoutTerms,
} from "../src/billing/checkout.ts";
import { BillingLedger, type Service } from "../src/billing/ledger.ts";
import { createAccountApi } from "../src/billing/http.ts";
import { RuntimeMeterAllocator } from "../src/billing/allocation.ts";
import { createManagementApi } from "../src/billing/management.ts";
import { validCheckoutTerms } from "../src/billing/rates.ts";
import { Host, HostKeys, Settlement, type Offering, type Authorize } from "../src/index.ts";
import { canonical } from "../src/core/json.ts";
import { get, put, scan } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";
import { form, key, operation, target } from "./host-contract.ts";

const org = "checked-prices";
const buyer = { organization: org, actor: "buyer", sessionId: null };
const at = "2026-12-01T00:00:00.000Z";
const base = "https://host.example.test/v1";
const method = "https://example.test/postpaid/1.0.0";
const ref = { id: "hosting", revision: "r1" };
const regular = {
  currency: "USD",
  taxMode: "inclusive",
  priceVersion: "sale-1",
  billingPeriod: "utc-monthly-anniversary",
  minimumMicros: 100_000,
} as const;
const meter = "https://example.test/meters/requests/1.0.0";
function offering(price = "0.00000017", revision = "r1"): Offering {
  return {
    ...ref,
    revision,
    form: form.form,
    asset: "USD",
    taxMode: "inclusive",
    pricing: "metered",
    billingPrecision: 6,
    exitGraceSeconds: 60,
    acceptedMethods: [method],
    termsUrl: "https://example.test/terms",
    components: [
      { kind: "action", id: "update", action: "update", price: "0.5" },
      { kind: "metered", id: "requests", meter, unitQuantity: "10", unitPrice: price },
      { kind: "action", id: "create", action: "create", price: "0.25" },
    ],
  };
}
function profile(offers: Offering[] = [offering()], active = [ref]) {
  return new Settlement({
    offerings: offers,
    active,
    methods: [
      {
        method,
        asset: "USD",
        billingModel: "postpaid",
        minAmount: "0.01",
        maxAmount: "100",
        supportsStanding: true,
        maxWindowSeconds: 3600,
        supportsTopUp: true,
        refundPolicy: "none",
        autonomous: true,
      },
    ],
    taxMode: "inclusive",
    reconcileLimitSeconds: 60,
    usageDelayLimitSeconds: 60,
  });
}
const authorize: Authorize = function* () {
  yield* get("test", "rights");
  return { write: true, billing: true };
};
function approval(order: CheckoutOrder): CheckoutApproval {
  return {
    orderId: order.id,
    accepted: true,
    services: order.services,
    terms: order.terms,
    consent: order.consent,
  };
}
const selected = (services: Service[] = ["management", "runtime"]) => ({
  services,
  maximumMicros: 3_000_000,
  paymentMethodId: "checked-method",
});

function fixture() {
  const store = memoryStore();
  const ledger = new BillingLedger(store, authorize);
  const management = {
    priceVersion: regular.priceVersion,
    runnerUnit: "minute",
    stateUnit: "MiB-hour",
    runnerUnitMicros: 720,
    stateUnitMicros: 23,
  };
  let now = at;
  let sequence = 0;
  const checkout = (domain = profile()) =>
    new SubscriptionCheckout(store, authorize, {
      now: () => now,
      terms: () => regular,
      management: () => management,
      newOrderId: () => `order-${++sequence}`,
      paymentMethodUsable: function* () {
        yield* get("test", "method");
        return true;
      },
      runtime: {
        domain,
        method,
        hostOrigin: new URL(base).origin,
        backingConfirmed: function* () {
          yield* get("test", "approval");
          return true;
        },
      },
    } satisfies CheckoutOptions);
  const client = (domain?: Settlement, maxRequestBytes?: number) => {
    const api = createAccountApi({
      baseUrl: base,
      ledger,
      checkout: checkout(domain),
      now: () => now,
      maxRequestBytes,
      authenticate: async () => ({ principal: buyer, credential: "bearer", audience: "service" }),
    });
    return async (path: string, input?: unknown, requestId?: string) =>
      api(
        new Request(`${base}/account/${path}`, {
          method: input === undefined ? "GET" : "POST",
          headers: {
            Authorization: "Bearer fixture",
            "Content-Type": "application/json",
            ...(requestId ? { "Idempotency-Key": requestId } : {}),
          },
          body: input === undefined ? undefined : JSON.stringify(input),
        }),
      );
  };
  const api = createManagementApi({
    baseUrl: base,
    store,
    ledger,
    priceCatalog: () => management,
    now: () => now,
    verifyMachineCredential: async () => ({
      audience: "management-metering",
      sourceId: "fixture",
      principal: buyer,
    }),
    ownsWork: function* () {
      yield* get("test", "owns");
      return true;
    },
    verifyMeasurement: function* (_actor, _work, units) {
      yield* get("test", "reading");
      return units === 2;
    },
  });
  const work = (path: string, input?: unknown) =>
    api(
      new Request(`${base}/management/metering/quotes${path}`, {
        method: "POST",
        headers: {
          Authorization: "Bearer fixture",
          ...(input ? { "Content-Type": "application/json" } : {}),
        },
        body: input ? JSON.stringify(input) : undefined,
      }),
    );
  return {
    store,
    ledger,
    management,
    checkout,
    client,
    work,
    setTime(value: string) {
      now = value;
    },
  };
}
const conflict = { code: "billing-conflict" };

test("orders pin both management units and exactly the selected postpaid Offering components", async () => {
  const f = fixture();
  const o = offering();
  const inactive = { ...offering(), id: "absent" };
  const spare = { ...offering(), id: "also-available" };
  const free = {
    ...offering(),
    id: "free",
    components: [],
    pricing: "free" as const,
    acceptedMethods: [],
  };
  const trial = f.checkout(
    profile(
      [o, inactive, free, spare],
      [ref, { id: free.id, revision: free.revision }, { id: spare.id, revision: spare.revision }],
    ),
  );
  const order = await trial.quote(buyer, org, selected());
  const terms = order.terms;
  if (!("rates" in terms)) throw new Error("missing rates");
  expect(terms.rates.management).toEqual({
    runner: { unit: "minute", unitMicros: 720 },
    state: { unit: "MiB-hour", unitMicros: 23 },
  });
  expect(terms.rates.runtime?.map((p) => p.id)).toEqual(["also-available", "hosting"]);
  const expected = terms.rates.runtime?.[1];
  expect(expected?.components.map((c) => c.id)).toEqual(["create", "requests", "update"]);
  expect(expected?.components[1]).toEqual({
    kind: "metered",
    id: "requests",
    meter,
    unitQuantity: "10",
    unitPrice: "0.00000017",
  });
  expect(validCheckoutTerms(terms, order.services)).toBe(true);
  expect(validCheckoutTerms(terms, ["runtime"])).toBe(false);
  for (const bad of [
    { ...terms, prices: {} },
    { ...terms, rates: { ...terms.rates, management: { state: terms.rates.management?.state } } },
    { ...terms, rates: { ...terms.rates, management: { ...terms.rates.management, state: null } } },
    { ...terms, rates: { ...terms.rates, runtime: [expected, expected] } },
    { ...terms, rates: { ...terms.rates, runtime: [{ ...expected, billingPrecision: 8 }] } },
    {
      ...terms,
      rates: {
        ...terms.rates,
        runtime: [
          { ...expected, components: [{ ...expected?.components[1], unitPrice: "0.000000001" }] },
        ],
      },
    },
  ])
    expect(validCheckoutTerms(bad, order.services)).toBe(false);
  const management = await trial.quote(buyer, org, selected(["management"]));
  expect(management.terms).toEqual({ ...regular, rates: { management: terms.rates.management } });
  const runtime = await trial.quote(buyer, org, selected(["runtime"]));
  if (!("rates" in runtime.terms)) throw new Error("missing runtime rates");
  expect(Object.keys(runtime.terms.rates)).toEqual(["runtime"]);
  expect(runtime.terms.runtimeAllowance?.maximumAmount).toBe("3");
  f.management.stateUnitMicros++;
  expect((await trial.status(buyer, org, order.id)).state).toBe("expired");
  await expect(trial.approve(buyer, org, approval(order))).rejects.toMatchObject(conflict);
  expect((await trial.current(buyer, org)).consent).toBeNull();
  f.management.stateUnitMicros--;
  await expect(
    f.checkout(profile([offering("0.00000018")])).approve(buyer, org, approval(runtime)),
  ).rejects.toMatchObject(conflict);
  expect((await trial.current(buyer, org)).consent).toBeNull();
  // Changing only an unselected service cannot invalidate consent.
  f.management.runnerUnitMicros++;
  expect((await trial.approve(buyer, org, approval(runtime))).state).toBe("approved");
});

test("old approved orders remain readable and replayable, and only outstanding orders need a fresh request", async () => {
  const f = fixture();
  const checkout = f.checkout();
  const accepted = await checkout.quote(buyer, org, selected(), "legacy-approved");
  const pending = await checkout.quote(buyer, org, selected(), "legacy-pending");
  await checkout.approve(buyer, org, approval(accepted));
  const legacy = (order: CheckoutOrder): CheckoutTerms => ({
    ...regular,
    runtimeAllowance: order.terms.runtimeAllowance,
    prices: {
      management: { unit: "minute", unitMicros: 720 },
      runtime: { unit: "action", unitMicros: 250_000 },
    },
  });
  await f.store.transact(org, function* () {
    for (const { id } of [accepted, pending]) {
      const stored = yield* get<CheckoutOrder>("billing-checkout-order", id);
      if (!stored) throw new Error("missing persisted order");
      stored.terms = legacy(stored);
      if (stored.status === "approved") stored.approval = canonical(approval(stored));
      yield* put("billing-checkout-order", id, stored);
    }
  });
  const post = f.client(profile([offering("3")]));
  const status = await post(`orders/${accepted.id}`);
  const current = (await status.json()) as { order: CheckoutOrder; state: string };
  expect(current.state).toBe("approved");
  expect(current.order.terms).toEqual(legacy(accepted));
  const before = await checkout.current(buyer, org);
  const replay = await post(`orders/${accepted.id}/approve`, approval(current.order));
  expect(replay.status).toBe(200);
  expect(await checkout.current(buyer, org)).toEqual(before);
  expect((await f.store.transact(org, () => profile().allowances(true))).length).toBe(1);
  const unapproved = await checkout.status(buyer, org, pending.id);
  expect(unapproved.state).toBe("expired");
  expect((await post(`orders/${pending.id}/approve`, approval(unapproved.order))).status).toBe(409);
  const same = await checkout.quote(buyer, org, selected(), "legacy-pending");
  expect(same.id).toBe(pending.id);
  expect(same.terms).toEqual(legacy(pending));
  f.setTime("2026-12-01T00:01:00.000Z");
  await checkout.cancel(buyer, org, { service: "management", operationId: "cancel-old" });
  const fresh = await checkout.quote(buyer, org, selected(["management"]), "replacement");
  expect(fresh.id).not.toBe(pending.id);
  expect("rates" in fresh.terms).toBe(true);
  expect((await post(`orders/${accepted.id}/approve`, approval(current.order))).status).toBe(200);
  expect((await checkout.current(buyer, org)).active.management).toBe(false);
  expect((await checkout.approve(buyer, org, approval(fresh))).active.management).toBe(true);
});

test("runner-only approval excludes State and rejects adding it under the same version", async () => {
  const f = fixture();
  const checkout = f.checkout();
  const { stateUnit, stateUnitMicros } = f.management;
  Reflect.deleteProperty(f.management, "stateUnit");
  Reflect.deleteProperty(f.management, "stateUnitMicros");
  const order = await checkout.quote(buyer, org, selected(["management"]));
  expect("rates" in order.terms && order.terms.rates.management).toEqual({
    runner: { unit: "minute", unitMicros: 720 },
  });
  await checkout.approve(buyer, org, approval(order));
  const work = (meter: string) => f.work("", { workId: meter, appId: "site", meter, maxUnits: 3 });
  expect((await work("hosted-state")).status).toBe(409);
  const runner = await work("hosted-runner");
  expect(runner.status).toBe(201);
  const { id } = (await runner.json()) as { id: string };
  expect((await f.work(`/${id}/reserve`)).status).toBe(200);
  Object.assign(f.management, { stateUnit, stateUnitMicros });
  expect((await work("hosted-state")).status).toBe(409);
  expect((await checkout.status(buyer, org, order.id)).order.terms).toEqual(order.terms);
});

test("same-version state repricing refuses new work but preserves reserved management usage", async () => {
  const f = fixture();
  const checkout = f.checkout();
  const order = await checkout.quote(buyer, org, selected(["management"]));
  await checkout.approve(buyer, org, approval(order));
  const work = (workId: string) =>
    f.work("", { workId, appId: "site", meter: "hosted-state", maxUnits: 3 });
  const first = await work("state1");
  const second = await work("state2");
  expect(first.status).toBe(201);
  const a = (await first.json()) as { id: string };
  const b = (await second.json()) as { id: string };
  const reserve = (id: string) => f.work(`/${id}/reserve`);
  expect((await reserve(a.id)).status).toBe(200);
  f.management.stateUnitMicros++;
  expect((await work("state3")).status).toBe(409);
  expect((await reserve(b.id)).status).toBe(409);
  f.management.stateUnitMicros--;
  f.management.stateUnit = "GiB-hour";
  expect((await reserve(b.id)).status).toBe(409);
  Reflect.deleteProperty(f.management, "stateUnit");
  Reflect.deleteProperty(f.management, "stateUnitMicros");
  expect((await reserve(b.id)).status).toBe(409);
  const finish = () => f.work(`/${a.id}/finalize`, { units: 2 });
  expect(await (await finish()).json()).toMatchObject({ unitMicros: 23, settledMicros: 46 });
  expect((await finish()).status).toBe(200);
  expect(await f.ledger.usageBreakdown(buyer, org, at)).toMatchObject({
    usageMicros: 46,
    reservedMicros: 0,
  });
});

test("changed or newly active rates cannot charge, switch, or reserve against existing approval", async () => {
  const f = fixture();
  const checkout = f.checkout();
  const order = await checkout.quote(buyer, org, selected(["runtime"]));
  await checkout.approve(buyer, org, approval(order));
  const { id: allowanceId } = await checkout.runtimeAuthorization(buyer, org);
  const keys = await HostKeys.fromBytes(new Uint8Array(32).fill(1), new Uint8Array(32).fill(2));
  const host = (domain: Settlement) =>
    new Host({
      store: f.store,
      keys,
      forms: [form],
      capacity: 12,
      profile: domain,
      authorize,
      clock: () => Date.parse(at),
      accounting: { ledger: f.ledger, priceVersion: regular.priceVersion, appFor: () => "site" },
    });
  const original = profile();
  const sameIdDifferentRate = profile([offering("0.001")]);
  const fresh = { id: ref.id, revision: "r2" };
  const switched = profile([offering(), offering("0.001", "r2")], [fresh]);
  const create = (domain: Settlement) =>
    host(domain).mutate(buyer, key("create"), {
      action: "create",
      body: {
        form: form.form,
        name: "test",
        spec: { value: "first" },
        settlement: { allowanceId, offering: ref },
      },
    });
  await expect(create(sameIdDifferentRate)).rejects.toMatchObject(conflict);
  const op = operation(await create(original));
  expect(op.settlement?.holdAmount).toBe("0.25");
  await host(original).dispatch(org, op.id, target);
  const uid = op.resourceUid;
  expect(operation(await create(sameIdDifferentRate)).id).toBe(op.id);
  await expect(
    host(sameIdDifferentRate).mutate(buyer, key("changed-price"), {
      action: "update",
      uid,
      generation: 1,
      body: { spec: { value: "new" } },
    }),
  ).rejects.toMatchObject(conflict);
  await expect(
    host(switched).switchBilling(buyer, key("switch"), uid, 1, { offering: fresh, allowanceId }),
  ).rejects.toMatchObject(conflict);
  expect((await host(original).read(buyer, uid)).generation).toBe(1);
  const request = {
    id: "usage-ticket",
    resourceUid: uid,
    allowanceId,
    offering: ref,
    componentId: "requests",
    maxQuantity: "100",
    periodStart: "2026-12-01T00:00:10.000Z",
    periodEnd: "2026-12-01T00:00:20.000Z",
    reservedAt: at,
  };
  const meterFor = (domain: Settlement) =>
    new RuntimeMeterAllocator(f.store, f.ledger, domain, regular.priceVersion, () => "site");
  await expect(meterFor(sameIdDifferentRate).reserve(buyer, org, request)).rejects.toMatchObject(
    conflict,
  );
  expect((await f.ledger.usageBreakdown(buyer, org, at)).reservedMicros).toBe(0);
  const reserved = await meterFor(original).reserve(buyer, org, request);
  expect(reserved.reservedMicros).toBe(2);
  const recordedAt = "2026-12-01T00:00:21.000Z";
  const settle = () =>
    meterFor(sameIdDifferentRate).record(
      org,
      request.id,
      {
        measurementId: "measurement",
        resourceUid: uid,
        componentId: request.componentId,
        periodStart: request.periodStart,
        periodEnd: request.periodEnd,
        quantity: "55",
        recordedAt,
      },
      recordedAt,
    );
  const result = await settle();
  expect(result.usage?.amount).toBe("0.000001");
  expect(await settle()).toEqual(result);
  expect(await f.ledger.usageBreakdown(buyer, org, recordedAt)).toMatchObject({
    usageMicros: 250001,
    reservedMicros: 0,
  });
});

test("large exact approval round trips without raising the quote request limit or persisting an unusable quote", async () => {
  const f = fixture();
  const offers = Array.from({ length: 60 }, (_, i) => ({ ...offering(), id: `paid-${i}` }));
  const rates = profile(
    offers,
    offers.map(({ id, revision }) => ({ id, revision })),
  );
  const small = f.client(rates, 4096);
  const replayKey = key("checkout-wire-limit");
  const quote = selected(["runtime"]);
  expect((await small("quotes", quote, replayKey)).status).toBe(422);
  expect(await f.store.transact(org, () => scan("billing-checkout-order", "", null, 1))).toEqual(
    [],
  );
  const api = f.client(rates);
  const large = await api("quotes", quote, replayKey);
  expect(large.status).toBe(201);
  const order = (await large.json()) as CheckoutOrder;
  const approved = approval(order);
  expect(new TextEncoder().encode(JSON.stringify(approved)).length).toBeGreaterThan(16_384);
  const path = `orders/${order.id}/approve`;
  expect((await api(path, approved)).status).toBe(200);
  expect((await api(path, approved)).status).toBe(200);
});
