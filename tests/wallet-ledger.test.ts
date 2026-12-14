import { expect, test } from "bun:test";
import { creditWallet, resolveWalletReversal, walletStatus, YEN } from "../src/billing/wallet.ts";
import { BillingLedger } from "../src/billing/ledger.ts";
import { ORDER } from "../src/billing/approved-rates.ts";
import { createAccountApi } from "../src/billing/http.ts";
import { SubscriptionCheckout } from "../src/billing/checkout.ts";
import { Problem } from "../src/core/problem.ts";
import { get, remove, put } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";
import { base, walletContract, walletFixture } from "./wallet-contract.ts";

test("paid management and runtime use a single prepaid bill, also without Runner", async () => {
  await walletContract(memoryStore(), "jpy-owner");
});
test("two independent device requests cannot spend the last cash twice even with spare cap", async () => {
  const store = memoryStore(),
    org = "shared";
  const { owner, ledger, fund, wallet, activate, reserve, reverse, access } = walletFixture(
    store,
    org,
    500,
  );
  await fund(200);
  await activate(["management", "runtime"]);
  const results = await Promise.allSettled([
    reserve("one", "runtime", 100),
    reserve("two", "management", 100),
  ]);
  const rows = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  expect(rows).toHaveLength(1);
  expect(results.find((r) => r.status === "rejected")?.reason.code).toBe("wallet-insufficient");
  expect((await wallet()).availableMicros).toBe(0);
  await reverse(200);
  const at = "2026-02-02T00:00:00.000Z";
  expect(await access("management", at)).toBe(false);
  await expect(reserve("blocked", "management", 1, at)).rejects.toThrow("wallet-unavailable");
  await ledger.settle(owner, org, rows[0]!.id, 37 * YEN, at);
  expect(await wallet()).toMatchObject({
    suspended: true,
    reservedMicros: 0,
    deficitMicros: 137 * YEN,
  });
});
test("organization, receipt, kind, cap and arithmetic are checked before posting", async () => {
  const store = memoryStore(),
    org = "first",
    other = "other";
  const { owner, ledger, credit, fund, wallet, activate, consent } = walletFixture(store, org);
  await expect(fund(0.5)).rejects.toThrow("invalid-request");
  await fund(99);
  await expect(activate(["management"])).rejects.toThrow("wallet-insufficient");
  expect((await wallet()).balanceMicros).toBe(99 * YEN);
  expect(await store.transact(org, () => get("billing-account", "current"))).toBe(null);
  await expect(
    activate(["management"], 0, undefined, { ...consent, maximumMicros: base - 1 }),
  ).rejects.toThrow("invalid-request");
  await expect(
    store.transact(org, () => creditWallet({ ...credit(99), organization: other })),
  ).rejects.toThrow("wallet-conflict");
  await expect(
    store.transact(org, () => walletStatus(base, "2026-01-31T09:03:07.123Z", other)),
  ).rejects.toThrow("wallet-conflict");
  await expect(
    ledger.serviceFunded(owner, other, "management", "2026-02-01T00:00:00.000Z"),
  ).rejects.toThrow("forbidden");
  await expect(fund(Math.floor(Number.MAX_SAFE_INTEGER / YEN), "big")).rejects.toThrow(
    "invalid-request",
  );
  expect((await wallet()).balanceMicros).toBe(99 * YEN);
  expect((await walletFixture(store, other).wallet()).balanceMicros).toBe(0);
});
test("a paid period requires its matching debit even after restart or cancellation", async () => {
  const store = memoryStore(),
    org = "account";
  const { fund, activate, stop, wallet, consent } = walletFixture(store, org);
  await fund(500);
  await activate(["management"]);
  await stop("management", "2026-02-01T00:00:00.000Z");
  const now = "2026-02-02T00:00:00.000Z";
  await activate(["runtime"], 2, now, { ...consent, priceVersion: "february" });
  expect((await wallet()).balanceMicros).toBe(400 * YEN);
  await store.transact(org, () => remove("billing-wallet-base-v1", "2026-01-31T09:03:00.000Z"));
  const restarted = walletFixture(store, org);
  await expect(restarted.access("runtime", now)).rejects.toThrow("wallet-unavailable");
  await expect(restarted.renew(now)).rejects.toThrow("wallet-unavailable");
  expect((await restarted.wallet()).balanceMicros).toBe(400 * YEN);
});

test("management admission is a live membership read, independent from payer and Runner", async () => {
  const store = memoryStore(),
    organization = "members";
  let live = true;
  const member = function* () {
    yield* [];
    if (!live) throw new Problem(403, "forbidden");
    return { write: false, billing: false };
  };
  const { owner, activate, fund, stop, reverse } = walletFixture(store, organization);
  const principal = { ...owner, actor: "member" };
  const now = () => "2026-02-02T00:00:00.000Z";
  const baseUrl = "https://example.test/v1";
  const api = createAccountApi({
    ledger: new BillingLedger(store, member),
    checkout: new SubscriptionCheckout(store, member, {
      terms: () => {
        throw new Error("No checkout");
      },
      paymentMethodUsable: function* () {
        yield* [];
        throw new Error("No payment method lookup");
      },
    }),
    baseUrl,
    now,
    authenticate: async (req) => ({
      audience: req.headers.get("Authorization") === "Bearer admin" ? "service" : "mobile-read",
      principal,
      credential: "bearer",
    }),
  });
  const read = (path = "management-authorization", headers = {}) =>
    api(
      new Request(baseUrl + "/account/" + path, {
        headers: { Authorization: "Bearer member", ...headers },
      }),
    );
  const decision = async () => {
    const r = await read();
    expect(r.status).toBe(200);
    return r.json();
  };
  expect(await decision()).toEqual({ organization, management: false });
  await fund(200);
  await activate(["runtime"]);
  expect(await decision()).toEqual({ organization, management: false });
  await activate(["management"], 1);
  expect(await decision()).toEqual({ organization, management: true });
  expect((await read("status")).status).toBe(403);
  expect((await read("management-authorization", { Origin: "https://example.test" })).status).toBe(
    403,
  );
  expect((await read("management-authorization", { Authorization: "Bearer admin" })).status).toBe(
    403,
  );
  live = false;
  expect((await read()).status).toBe(403);
  live = true;
  await stop("management", "2026-02-01T00:00:00.000Z");
  expect(await decision()).toEqual({ organization, management: false });
  await activate(["management"], 3, "2026-02-01T00:01:00.000Z");
  await reverse(200);
  expect(await decision()).toEqual({ organization, management: false });
});

test("monthly renewal requires the original approval, skips inactive months and never rewinds", async () => {
  const store = memoryStore(),
    organization = "anniversary";
  const { owner, fund, wallet } = walletFixture(store, organization, 300);
  const grant = function* () {
    yield* [];
    return { billing: true, write: true };
  };
  let clock = "2026-01-31T11:55:14.000Z";
  const checkout = new SubscriptionCheckout(store, grant, {
    now: () => clock,
    terms: () => ({
      currency: "JPY",
      billingPeriod: "utc-monthly-anniversary",
      minimumMicros: 0,
      monthlyBaseMicros: base,
      priceVersion: "jp1",
      taxMode: "inclusive",
    }),
    paymentMethodUsable: function* () {
      yield* [];
      return true;
    },
    management: () => ({
      currency: "JPY",
      priceVersion: "jp1",
      runnerUnit: "minute",
      stateUnit: "MiB-hour",
      runnerUnitMicros: 1,
      stateUnitMicros: 2,
    }),
  });
  const renew = () => checkout.renewWalletPeriod(organization);
  expect(await renew()).toBeNull();
  await fund(400);
  await expect(
    checkout.quote(owner, organization, {
      services: ["runtime"],
      maximumMicros: 300 * YEN,
      paymentMethodId: "mock",
    }),
  ).rejects.toThrow("invalid-request");
  const order = await checkout.quote(owner, organization, {
    services: ["management"],
    maximumMicros: 300 * YEN,
    paymentMethodId: "mock",
  });
  const { order: approved } = await checkout.approve(owner, organization, {
    orderId: order.id,
    accepted: true,
    services: order.services,
    terms: order.terms,
    consent: order.consent,
  });
  expect(await renew()).toBe("2026-02-28T11:55:00.000Z");
  clock = "2026-03-31T11:55:00.000Z";
  await store.transact(organization, () =>
    put(ORDER, approved.id, { ...approved, approval: null }),
  );
  await expect(renew()).rejects.toThrow("billing-conflict");
  expect((await wallet(clock)).balanceMicros).toBe(300 * YEN);
  await store.transact(organization, () => put(ORDER, approved.id, approved));
  expect(await renew()).toBe("2026-04-30T11:55:00.000Z");
  expect((await wallet(clock)).balanceMicros).toBe(200 * YEN);
  clock = "2026-02-28T11:55:00.000Z";
  await expect(renew()).rejects.toThrow("wallet-conflict");
  expect((await wallet(clock)).balanceMicros).toBe(200 * YEN);
  clock = "2026-04-01T00:00:00.000Z";
  await checkout.cancel(owner, organization, {
    service: "management",
    operationId: "cancel-account",
  });
  expect(await renew()).toBeNull();
});

test("a cancellation at the anniversary shows exactly the debit committed before it", async () => {
  const at = "2026-02-28T09:03:00.000Z",
    end = "2026-03-31T09:03:00.000Z";
  for (const renewFirst of [false, true]) {
    const org = "owner";
    const { owner, ledger, fund, activate, stop, wallet, renew } = walletFixture(
      memoryStore(),
      org,
    );
    await fund(300);
    await activate(["management"]);
    if (renewFirst) expect(await renew(at)).toBe(end);
    await stop("management", at);
    expect(await renew(at)).toBeNull();
    const due = renewFirst ? base : 0;
    expect((await wallet(at)).balanceMicros).toBe(200 * YEN - due);
    const usage = await ledger.usageBreakdown(owner, org, at);
    expect(usage.active.management).toBe(false);
    expect(usage.baseChargeMicros).toBe(due);
    expect(usage.projectedMicros).toBe(due);
    expect((await ledger.view(owner, org, at)).projectedMicros).toBe(due);
    expect((await ledger.close(owner, org, at, end)).totalMicros).toBe(due);
  }
});

test("each reversed deposit needs independent resolution and full hold coverage without recreating credit", async () => {
  const store = memoryStore(),
    org = "reconciliation";
  const { fund, reverse, activate, wallet, reserve, access } = walletFixture(store, org);
  const at = "2026-02-02T00:00:00.000Z";
  const resolve = (name: string, reviewId: string, allowed = true) =>
    store.transact(org, () =>
      resolveWalletReversal(
        {
          organization: org,
          operationId: "fund-" + name,
          paymentId: "payment-" + name,
          reviewId,
        },
        function* () {
          yield* [];
          return allowed;
        },
      ),
    );
  await fund(300, "first");
  await fund(100, "second");
  await activate(["management"]);
  await reserve("held", "management", 25);
  await reverse(300, "first");
  await reverse(100, "second");
  expect(await wallet()).toMatchObject({
    suspended: true,
    deficitMicros: 100 * YEN,
    reservedMicros: 25 * YEN,
  });
  await expect(resolve("first", "review-a")).rejects.toThrow("wallet-unavailable");
  await fund(120, "new");
  await expect(resolve("first", "review-a")).rejects.toThrow("wallet-unavailable");
  await fund(80, "more");
  expect((await wallet()).availableMicros).toBe(0);
  await expect(resolve("first", "review-a", false)).rejects.toThrow("forbidden");
  await resolve("first", "review-a");
  await resolve("first", "review-a");
  expect(await access("management", at)).toBe(false);
  await expect(resolve("second", "review-a")).rejects.toThrow("wallet-conflict");
  await resolve("second", "review-b");
  expect(await access("management", at)).toBe(true);
  expect(await wallet()).toMatchObject({
    suspended: false,
    availableMicros: 75 * YEN,
    balanceMicros: 100 * YEN,
  });
  await reverse(80, "more");
  await resolve("second", "review-b");
  expect((await wallet()).suspended).toBe(true);
});
