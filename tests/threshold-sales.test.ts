import { expect, test } from "bun:test";
import {
  createAccountApi,
  SubscriptionCheckout,
  type CheckoutOptions,
  type CollectionRail,
} from "../src/index.ts";
import { agreement, fixture, first, next } from "./threshold-contract.ts";
import { memoryStore } from "./memory.ts";

test("new sales depend on a current review, independently of existing subscriptions", async () => {
  const f = fixture(memoryStore());
  const seen: string[] = [];
  let enabled = true;
  const policy: NonNullable<CheckoutOptions["collection"]> = {
    maximumUncollectedMicros: 12_000_000,
    availableServices(organization, at) {
      seen.push(organization, at);
      if (!enabled) throw new Error("Review expired");
      return ["runtime", "management"];
    },
  };
  const checkout = new SubscriptionCheckout(f.store, f.auth, { ...f.options, collection: policy });
  const current = () => checkout.current(f.who, "org");
  const quote = () =>
    checkout.quote(f.who, "org", {
      services: ["management"],
      paymentMethodId: "mock",
      maximumMicros: 25_000_000,
    });
  // No approved runtime catalog exists here, even if the operator requests it.
  expect((await current()).availableServices).toEqual(["management"]);
  expect(seen).toEqual(["org", first]);
  const pending = await quote();
  enabled = false;
  expect((await current()).availableServices).toEqual([]);
  expect((await checkout.status(f.who, "org", pending.id)).state).toBe("expired");
  await expect(quote()).rejects.toMatchObject({ code: "billing-conflict" });
  await expect(checkout.approve(f.who, "org", agreement(pending))).rejects.toMatchObject({
    code: "billing-conflict",
  });
  expect((await current()).collection?.state).toBe("unstarted");

  enabled = true;
  const order = await quote();
  const approve = () => checkout.approve(f.who, "org", agreement(order));
  expect((await approve()).state).toBe("collecting");
  enabled = false;
  const charges: string[] = [];
  const rail: CollectionRail = {
    async lookup() {
      return null;
    },
    async collect(request) {
      charges.push(request.amount);
      return { ...request, eventId: crypto.randomUUID(), outcome: "paid" };
    },
  };
  await checkout.advanceCollection("org", rail);
  expect((await current()).availableServices).toEqual([]);
  expect((await current()).active.management).toBe(true);
  expect((await approve()).state).toBe("approved");
  f.clock.at = next;
  await checkout.advanceCollection("org", rail);
  expect(charges).toEqual(["2", "2"]);
  expect(await f.funded()).toBe(true);
  await checkout.cancel(f.who, "org", { service: "management", operationId: "stop" });
  expect((await current()).active.management).toBe(false);
  expect((await current()).collection?.recent).toHaveLength(2);
});

test("missing risk allowance or malformed sales selections can only disable new sales", async () => {
  const f = fixture(memoryStore());
  for (const policy of [
    undefined,
    { maximumUncollectedMicros: 9_000_000 },
    { maximumUncollectedMicros: 10_000_000, availableServices: () => [] as const },
    {
      maximumUncollectedMicros: 10_000_000,
      availableServices: () => ["management", "management"] as const,
    },
  ]) {
    const checkout = new SubscriptionCheckout(f.store, f.auth, {
      ...f.options,
      collection: policy,
    });
    expect((await checkout.current(f.who, "org")).availableServices).toEqual([]);
    await expect(
      checkout.quote(f.who, "org", {
        services: ["management"],
        paymentMethodId: "mock",
        maximumMicros: 3_000_000,
      }),
    ).rejects.toMatchObject({ code: "billing-conflict" });
  }
});

test("Runner-only status follows the approved order across catalog changes and cancellation", async () => {
  for (const runnerOnly of [true, false]) {
    const f = fixture(memoryStore());
    const legacy = f.options.management;
    if (!legacy) throw Error("missing fixture rates");
    const runner = () => ({
      priceVersion: "new-usd",
      runnerUnit: "runner-minute",
      runnerUnitMicros: 10_000,
    });
    f.options.management = runnerOnly ? runner : legacy;
    const order = await f.quote();
    await f.approve(order);
    expect(await f.current()).not.toHaveProperty("activeRunnerOnly");
    await f.advance({
      async lookup() {
        return null;
      },
      async collect(request) {
        return { ...request, eventId: crypto.randomUUID(), outcome: "paid" };
      },
    });
    f.options.management = runnerOnly ? legacy : runner;
    expect((await f.current()).activeRunnerOnly).toBe(runnerOnly ? true : undefined);
    f.clock.at = new Date(Date.parse(first) + 1000).toISOString();
    await f.cancel();
    expect(await f.current()).not.toHaveProperty("activeRunnerOnly");
  }
});

test("status shows the same initial rates as a quote, without ordering or requiring a payment method", async () => {
  const f = fixture(memoryStore());
  const baseUrl = "https://account.example/v1";
  let mobile = false;
  const api = createAccountApi({
    baseUrl,
    checkout: f.checkout,
    ledger: f.ledger,
    now: () => f.clock.at,
    authenticate: async () => ({
      principal: f.who,
      credential: "bearer",
      audience: mobile ? "mobile-read" : "service",
    }),
  });
  const status = async () => {
    const response = await api(
      new Request(baseUrl + "/account/status", { headers: { authorization: "Bearer fixture" } }),
    );
    expect(response.status).toBe(200);
    return (await response.json()) as { rateCard?: unknown; availableServices: string[] };
  };
  const eligible = f.options.paymentMethodUsable;
  let reads = 0;
  f.options.paymentMethodUsable = function* (...args) {
    reads++;
    return yield* eligible(...args);
  };
  const initial = await status();
  expect(initial.availableServices).toEqual(["management"]);
  expect(initial.rateCard).toMatchObject({
    monthlyBaseMicros: 2000000,
    thresholdMicros: 10000000,
    rates: { management: { runner: { unit: "runner-minute", unitMicros: 10000 } } },
  });
  expect(reads).toBe(0);
  expect(await f.funded()).toBe(false);
  mobile = true;
  expect((await status()).rateCard).toBeUndefined();
  mobile = false;
  const original = f.options.management!;
  f.options.management = (org) => ({ ...original(org), priceVersion: "wrong" });
  expect(await status()).toMatchObject({ availableServices: [], consent: null });
  f.options.management = original;
  const order = await f.quote();
  expect(initial.rateCard).toEqual(order.terms);
  await f.approve(order);
  expect((await status()).rateCard).toBeUndefined();
});
