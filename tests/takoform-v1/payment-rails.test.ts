import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { HoldReceipt } from "../../src/org-billing.ts";
import type { JsonObject } from "../../src/ports.ts";
import { createSqliteSql } from "../../src/sql-sqlite.ts";
import {
  createInMemoryPaymentRailAdapters,
  createOrgWalletPaymentRailAdapter,
  createStripeCheckoutPaymentRailAdapter,
  type OrgWalletRailDependencies,
  type PaymentRailJournal,
  type StripeCheckoutSessionStatus,
} from "../../src/takoform-v1/payment-rails.ts";
import { applyTakoformV1Schema } from "../../src/takoform-v1/schema.ts";
import { createTakoformV1SettlementEngine } from "../../src/takoform-v1/settlement-engine.ts";
import { createTakoformV1Store } from "../../src/takoform-v1/store.ts";
import type {
  Allowance,
  TakoformV1PaymentAttemptContext,
  TakoformV1PaymentRailAdapter,
} from "../../src/takoform-v1/types.ts";

const principal = { principal: "org", label: "Test organization" };
const context = (attemptId: string): TakoformV1PaymentAttemptContext => ({
  principal,
  allowanceId: "allowance",
  attemptId,
  idempotencyKey: attemptId,
});
const start = Date.parse("2026-12-04T00:00:00Z");
const instant = (seconds: number) => new Date(start + seconds * 1000).toISOString();
const confirmed = { status: "confirmed", receiptUrl: null } as const;
const pending = { status: "pending", nextAction: null } as const;

function allowance(method: string, chargedAmount = "0"): Allowance {
  return {
    id: "allowance",
    method,
    asset: "USD",
    billingModel: "prepaid",
    status: "active",
    clientReference: null,
    maxAmount: "4",
    availableAmount: "4",
    chargedAmount,
    heldAmount: "0",
    billedAmount: "0",
    windowStartedAt: instant(0),
    windowSeconds: 100,
    windowExpiresAt: instant(100),
    stoppedAt: null,
    nextAction: null,
    receiptUrl: null,
    failureMessage: null,
    settlement: null,
    createdAt: instant(0),
  };
}

function journalFixture() {
  const rows = new Map<string, JsonObject>();
  const journal: PaymentRailJournal = {
    async read(key) {
      return rows.get(key) ?? null;
    },
    async write(key, value) {
      rows.set(key, value);
    },
    async list(prefix) {
      return [...rows]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => ({ key, value }));
    },
  };
  return { journal, rows };
}

function finiteWallet(expiresAt: string | (() => string)) {
  const { journal } = journalFixture();
  const holds = new Map<string, HoldReceipt>();
  function read(reference: string) {
    const receipt = holds.get(reference);
    if (!receipt) throw new Error("missing hold");
    return receipt;
  }
  const billing: OrgWalletRailDependencies["billing"] = {
    async hold(input) {
      if (!holds.has(input.reference))
        holds.set(input.reference, {
          organizationId: input.organizationId,
          reference: input.reference,
          amountMicros: input.amountMicros,
          status: "live",
          moneyPolicy: "usd-micros-v2",
          workspaceRef: null,
          attributionPeriodStart: null,
          attributionPeriodEnd: null,
          pricingRevision: "test",
          capturedMicros: 0,
          releasedMicros: 0,
          actualMicros: null,
          createdAt: instant(0),
          expiresAt: typeof expiresAt === "string" ? expiresAt : expiresAt(),
          closedAt: null,
        });
      return read(input.reference);
    },
    async readHold(_org, reference) {
      return read(reference);
    },
    async capture() {
      throw new Error("unused");
    },
    async release(_org, reference) {
      const receipt = read(reference);
      const released = {
        ...receipt,
        status: "released" as const,
        releasedMicros: receipt.amountMicros,
      };
      holds.set(reference, released);
      return released;
    },
  };
  const rail = createOrgWalletPaymentRailAdapter({
    billing,
    journal,
    organizationId: (p) => p.principal,
    pricingRevision: "test",
    settlementBufferSeconds: 20,
  });
  return { rail, holds };
}

test("bounded wallet funding returns the actual activation limit and checks all backing on extension", async () => {
  const { rail, holds } = finiteWallet(instant(130));
  const a = allowance(rail.support.method);
  const open = context("open");
  const proof = { ...confirmed, activationDeadline: instant(10) };
  expect(
    await rail.open(open, {
      method: a.method,
      asset: a.asset,
      maxAmount: a.maxAmount,
      windowSeconds: 100,
    }),
  ).toEqual(proof);
  // A delayed replay sees the same limit and cannot release backing accepted earlier.
  expect(await rail.reconcile(open, a)).toEqual(proof);
  expect(await rail.fund(context("extension"), a, { extendSeconds: 10 })).toEqual(confirmed);
  expect(await rail.reconcile(context("extension"), a)).toEqual(confirmed);
  for (const request of [{ extendSeconds: 11 }, { addAmount: "1", extendSeconds: 11 }]) {
    expect(await rail.fund(context("long-extension"), a, request)).toMatchObject({
      status: "failed",
    });
  }
  expect([...holds.values()].map((h) => h.status)).toEqual(["live"]);
});

test("both prepaid rails extend without moving funds and absorb a legacy sub-micro charge at close", async () => {
  for (const kind of ["wallet", "checkout"] as const) {
    const rails = createInMemoryPaymentRailAdapters({ balances: { org: "4" } });
    const rail = rails[kind];
    const a = allowance(rail.support.method, "0.00000199");
    const open = context("open");
    const result = await rail.open(open, {
      method: a.method,
      asset: a.asset,
      maxAmount: a.maxAmount,
      windowSeconds: 100,
    });
    if (kind === "checkout") {
      expect(result.status).toBe("pending");
      rails.completeAttempt(open.attemptId);
    }
    expect((await rail.reconcile(open, a)).status).toBe("confirmed");
    const before = rails.getWalletBalance("org");
    const extension = context("extension");
    expect(await rail.fund(extension, a, { extendSeconds: 1 })).toEqual(confirmed);
    expect(await rail.reconcile(extension, a)).toEqual(confirmed);
    expect(rails.getWalletBalance("org")).toBe(before);
    expect(rails.attempts.size).toBe(kind === "checkout" ? 1 : 0);
    expect(rail.settlementQuantum).toBe("0.000001");
    const close = context("close");
    expect(await rail.close(close, a)).toEqual(confirmed);
    expect(await rail.close(close, a)).toEqual(confirmed);
    expect(rails.getWalletBalance("org")).toBe(kind === "checkout" ? "7.999999" : "3.999999");
  }
});

function checkoutFixture(
  journal: PaymentRailJournal,
  redirect: string,
  initial: StripeCheckoutSessionStatus,
) {
  let status = initial;
  let sessions = 0;
  const credits: string[] = [];
  const rail = createStripeCheckoutPaymentRailAdapter({
    journal,
    organizationId: (p) => p.principal,
    successUrl: "https://example.com/success",
    cancelUrl: "https://example.com/cancel",
    stripe: {
      async createCheckoutSession() {
        sessions++;
        return { id: "session", url: redirect };
      },
      async getCheckoutSessionStatus() {
        return status;
      },
    },
    async credit(input) {
      credits.push(input.amount);
    },
  });
  return {
    rail,
    credits,
    sessions: () => sessions,
    setStatus(next: StripeCheckoutSessionStatus) {
      status = next;
    },
  };
}

test("checkout tracks an in-flight payment through close even when the redirect is unsafe", async () => {
  const fixture = checkoutFixture(journalFixture().journal, "http://localhost/internal", {
    status: "pending",
  });
  const a = allowance(fixture.rail.support.method);
  expect(
    await fixture.rail.open(context("open"), { method: a.method, asset: a.asset, maxAmount: "4" }),
  ).toEqual(pending);
  expect(await fixture.rail.close(context("close"), a)).toEqual(pending);
  expect(fixture.credits).toEqual([]);
  fixture.setStatus({ status: "paid", amountCents: 400, currency: "usd" });
  expect(await fixture.rail.close(context("close"), a)).toEqual(confirmed);
  expect(await fixture.rail.reconcile(context("close"), a)).toEqual(confirmed);
  expect(fixture.credits).toEqual(["4"]);
  expect(fixture.sessions()).toBe(1);
});

test("checkout diagnostics are allowlisted on first failure and legacy journal replay", async () => {
  const detail = "sensitive internal provider diagnostic";
  for (const [status, safe] of [
    ["failed", "Payment checkout failed"],
    ["expired", "Payment checkout expired"],
    ["cancelled", "Payment checkout cancelled"],
  ] as const) {
    const { journal, rows } = journalFixture();
    const fixture = checkoutFixture(journal, "https://example.com/pay", { status, detail });
    const a = allowance(fixture.rail.support.method);
    const open = context("open");
    await fixture.rail.open(open, { method: a.method, asset: a.asset, maxAmount: "4" });
    expect(await fixture.rail.reconcile(open, a)).toEqual({ status: "failed", detail: safe });
    expect(JSON.stringify([...rows.values()])).not.toContain(detail);
    for (const [key, row] of rows) rows.set(key, { ...row, detail });
    expect(await fixture.rail.reconcile(open, a)).toEqual({ status: "failed", detail: safe });
  }
});

test("a failure before journaling leaves the original checkout command recoverable", async () => {
  const { journal } = journalFixture();
  let fail = true;
  const fixture = checkoutFixture(
    {
      ...journal,
      async write(key, value) {
        if (fail) {
          fail = false;
          throw new Error("journal unavailable");
        }
        await journal.write(key, value);
      },
    },
    "https://example.com/pay",
    { status: "paid" },
  );
  const a = allowance(fixture.rail.support.method);
  const request = { method: a.method, asset: a.asset, maxAmount: "4" };
  await expect(fixture.rail.open(context("open"), request)).rejects.toThrow("journal unavailable");
  expect(fixture.sessions()).toBe(0);
  expect((await fixture.rail.open(context("open"), request)).status).toBe("pending");
  expect(await fixture.rail.reconcile(context("open"), a)).toEqual(confirmed);
  expect(fixture.sessions()).toBe(1);
});

async function withWalletEngine(
  rail: TakoformV1PaymentRailAdapter,
  clock: () => Date,
  run: (engine: ReturnType<typeof createTakoformV1SettlementEngine>) => Promise<void>,
) {
  const db = new Database(":memory:");
  try {
    const sql = createSqliteSql(db);
    await applyTakoformV1Schema(sql);
    const cursorKey = new Uint8Array(32).fill(5);
    const store = createTakoformV1Store({ sql, cursorKey, nowMs: () => clock().getTime() });
    await run(
      createTakoformV1SettlementEngine({
        sql,
        store,
        cursorKey,
        clock,
        auth: { authorize: async () => true },
        paymentRails: [rail],
        offerings: [],
        publicOfferings: true,
        termsUrl: "https://example.com/terms",
        taxMode: "exclusive",
        reconcileLimitSeconds: 1,
        usageDelayLimitSeconds: 1,
      }),
    );
  } finally {
    db.close();
  }
}

const openMutation = () => ({
  idempotencyKey: crypto.randomUUID(),
  requestFingerprint: {
    method: "POST",
    routePath: "/allowances",
    queryCanonical: "",
    expectedGeneration: null,
    bodyFingerprint: "same-finite-open",
    privateInputsHmac: "empty",
  },
});

test("a late wallet open compensates and hides the rejected Allowance, then accepts a retry with sufficient backing", async () => {
  let expiry = instant(130);
  const { rail, holds } = finiteWallet(() => expiry);
  let now = 0;
  const clock = () => new Date(instant(now));
  const delayed: TakoformV1PaymentRailAdapter = {
    ...rail,
    async open(context, request) {
      const result = await rail.open(context, request);
      now = 11;
      return result;
    },
  };
  await withWalletEngine(delayed, clock, async (engine) => {
    const key = openMutation();
    const request = {
      method: rail.support.method,
      asset: "USD",
      maxAmount: "4",
      windowSeconds: 100,
    };
    await expect(engine.openAllowance(principal, request, key)).rejects.toMatchObject({
      status: 402,
    });
    expect((await engine.listAllowances(principal)).items).toEqual([]);
    expect([...holds.values()].map((h) => h.status)).toEqual(["released"]);
    expiry = instant(131);
    const retry = await engine.openAllowance(principal, request, key);
    expect(retry.allowance).toMatchObject({
      status: "active",
      windowStartedAt: instant(11),
      windowExpiresAt: instant(111),
    });
    expect([...holds.values()].map((h) => h.status)).toEqual(["released", "live"]);
  });
});

test("a stale concurrent wallet confirmation cannot release a hold that activated on time", async () => {
  const { rail, holds } = finiteWallet(instant(130));
  let now = 0;
  let first = true;
  const received = Promise.withResolvers<TakoformV1PaymentAttemptContext>();
  const resume = Promise.withResolvers<void>();
  const racing: TakoformV1PaymentRailAdapter = {
    ...rail,
    async open(context, request) {
      const result = await rail.open(context, request);
      if (first) {
        first = false;
        received.resolve(context);
        await resume.promise;
      }
      return result;
    },
  };
  await withWalletEngine(
    racing,
    () => new Date(instant(now)),
    async (engine) => {
      const request = {
        method: rail.support.method,
        asset: "USD",
        maxAmount: "4",
        windowSeconds: 100,
      };
      const opening = engine.openAllowance(principal, request, openMutation());
      const accepted = await received.promise;
      try {
        now = 10;
        expect(
          await engine.completePendingFunding(principal, accepted.allowanceId, accepted.attemptId),
        ).toMatchObject({
          status: "active",
          windowStartedAt: instant(10),
          windowExpiresAt: instant(110),
        });
      } finally {
        now = 11;
        resume.resolve();
      }
      expect((await opening).allowance.status).toBe("active");
      expect([...holds.values()].map((h) => h.status)).toEqual(["live"]);
    },
  );
});
