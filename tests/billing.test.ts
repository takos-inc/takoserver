import { expect, test } from "bun:test";
import { BillingLedger, periodBounds, type Consent, type Service } from "../src/billing/ledger.ts";
import type { Authorize, Principal } from "../src/core/access.ts";
import { Problem } from "../src/core/problem.ts";
import { get, put } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const start = "2026-01-31T12:30:00.000Z";
const consent: Consent = {
  currency: "USD",
  taxMode: "inclusive",
  minimumMicros: 2_000_000,
  maximumMicros: 10_000_000,
  priceVersion: "mock-1",
  paymentMethodId: "mock-pm",
};
const principal: Principal = { organization: "org", actor: "owner", sessionId: null };
const authorize: Authorize = function* () {
  yield { op: "get", bucket: "test-grants", key: "current" };
  return { write: true, billing: true };
};
const deny: Authorize = function* () {
  yield { op: "get", bucket: "test-grants", key: "current" };
  return { write: false, billing: false };
};
async function setup(services: Service[] = ["management", "runtime"]) {
  const ledger = new BillingLedger(memoryStore(), authorize);
  await ledger.consent(principal, "org", "consent-1", consent);
  for (const service of services)
    await ledger.start(principal, "org", `start-${service}`, service, start);
  return ledger;
}
function usage(id: string, service: Service, amountMicros: number, at = start) {
  return {
    id,
    service,
    meter: service === "runtime" ? ("resource" as const) : ("hosted-runner" as const),
    appId: service === "runtime" ? "app-a" : null,
    at,
    priceVersion: "mock-1",
    amountMicros,
  };
}
async function charged(ledger: BillingLedger, id: string, service: Service, amount: number) {
  await ledger.reserve(principal, "org", usage(id, service, amount));
  await ledger.settle(principal, "org", id, amount, start);
}
function code(error: unknown, wanted: string): boolean {
  return error instanceof Problem && error.code === wanted;
}

test("month-end anchor returns to the original day and UTC minute", () => {
  expect(periodBounds(start, "2026-02-28T12:30:00.000Z")).toEqual({
    start: "2026-02-28T12:30:00.000Z",
    end: "2026-03-31T12:30:00.000Z",
  });
  expect(periodBounds(start, "2026-03-31T12:29:00.000Z").start).toBe("2026-02-28T12:30:00.000Z");
});

test("consent alone creates no paid period; same-period restart adds no second minimum", async () => {
  const ledger = new BillingLedger(memoryStore(), authorize);
  await expect(
    ledger.start(principal, "org", "no-consent", "runtime", start),
  ).rejects.toMatchObject({ code: "not-found" });
  await ledger.consent(principal, "org", "consent-1", consent);
  expect((await ledger.view(principal, "org", start)).projectedMicros).toBe(0);
  await ledger.start(principal, "org", "start-1", "runtime", start);
  await ledger.stop(principal, "org", "stop-1", "runtime", "2026-02-01T12:30:00.000Z");
  await ledger.start(principal, "org", "start-2", "runtime", "2026-02-02T12:30:00.000Z");
  await ledger.start(principal, "org", "start-2", "runtime", "2026-02-02T12:30:00.000Z");
  expect(
    (await ledger.close(principal, "org", start, "2026-03-01T12:30:00.000Z")).totalMicros,
  ).toBe(2_000_000);
});

test("resource usage requires app attribution and approved price revision", async () => {
  const ledger = await setup(["runtime"]);
  await expect(
    ledger.reserve(principal, "org", { ...usage("missing-app", "runtime", 1), appId: null }),
  ).rejects.toMatchObject({ code: "invalid-request" });
  await expect(
    ledger.reserve(principal, "org", {
      ...usage("stale-price", "runtime", 1),
      priceVersion: "old",
    }),
  ).rejects.toMatchObject({ code: "billing-conflict" });
});

test("earlier invoice is stable when both services stopped and one restarts at next boundary", async () => {
  const ledger = await setup();
  await ledger.stop(principal, "org", "stop-management", "management", "2026-02-01T12:30:00.000Z");
  await ledger.stop(principal, "org", "stop-runtime", "runtime", "2026-02-01T12:30:00.000Z");
  expect((await ledger.view(principal, "org", "2026-02-28T12:30:00.000Z")).projectedMicros).toBe(0);
  await ledger.start(principal, "org", "restart-runtime", "runtime", "2026-02-28T12:30:00.000Z");
  await ledger.reserve(
    principal,
    "org",
    usage("second-period", "runtime", 500_000, "2026-02-28T12:30:00.000Z"),
  );
  await ledger.settle(principal, "org", "second-period", 500_000, "2026-02-28T12:30:00.000Z");
  expect(
    (await ledger.close(principal, "org", start, "2026-03-01T12:30:00.000Z")).totalMicros,
  ).toBe(2_000_000);
  const next = await ledger.close(
    principal,
    "org",
    "2026-02-28T12:30:00.000Z",
    "2026-04-01T12:30:00.000Z",
  );
  expect(next).toMatchObject({
    usageMicros: 500_000,
    minimumAdjustmentMicros: 1_500_000,
    totalMicros: 2_000_000,
  });
});

test("one minimum covers both services, with separate usage attribution", async () => {
  const ledger = await setup();
  await charged(ledger, "management-use", "management", 500_000);
  await charged(ledger, "runtime-use", "runtime", 1_000_000);
  await ledger.stop(principal, "org", "stop-management", "management", "2026-02-01T12:30:00.000Z");
  const view = await ledger.view(principal, "org", "2026-02-02T12:30:00.000Z");
  expect(view.active).toEqual({ management: false, runtime: true });
  const invoice = await ledger.close(principal, "org", start, "2026-03-01T12:30:00.000Z");
  expect(invoice).toMatchObject({
    usageMicros: 1_500_000,
    minimumAdjustmentMicros: 500_000,
    totalMicros: 2_000_000,
  });
  expect(invoice.lines).toEqual([
    {
      operationId: "management-use",
      service: "management",
      meter: "hosted-runner",
      appId: null,
      amountMicros: 500_000,
    },
    {
      operationId: "runtime-use",
      service: "runtime",
      meter: "resource",
      appId: "app-a",
      amountMicros: 1_000_000,
    },
  ]);
  expect((await ledger.invoice(principal, "org", start)).totalMicros).toBe(2_000_000);
});

test("usage above minimum is charged once and released capacity can be reused", async () => {
  const ledger = await setup();
  await charged(ledger, "management-use", "management", 1_000_000);
  await charged(ledger, "runtime-use", "runtime", 3_000_000);
  await ledger.reserve(principal, "org", usage("cancelled", "runtime", 1_000_000));
  await ledger.release(principal, "org", "cancelled");
  expect((await ledger.view(principal, "org", start)).period?.reservedMicros).toBe(0);
  const invoice = await ledger.close(principal, "org", start, "2026-03-01T12:30:00.000Z");
  expect(invoice).toMatchObject({
    usageMicros: 4_000_000,
    minimumAdjustmentMicros: 0,
    totalMicros: 4_000_000,
  });
  expect(invoice.lines).toHaveLength(2);
});

test("concurrent last slot admits once; exact retry and over-measurement cannot expand charge", async () => {
  const ledger = await setup(["runtime"]);
  await charged(ledger, "eight", "runtime", 8_000_000);
  await ledger.reserve(principal, "org", usage("one", "runtime", 1_000_000));
  const results = await Promise.allSettled([
    ledger.reserve(principal, "org", usage("last-a", "runtime", 1_000_000)),
    ledger.reserve(principal, "org", usage("last-b", "runtime", 1_000_000)),
  ]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(
    results.filter((r) => r.status === "rejected" && code(r.reason, "billing-limit")),
  ).toHaveLength(1);
  expect((await ledger.reserve(principal, "org", usage("one", "runtime", 1_000_000))).status).toBe(
    "reserved",
  );
  const settled = await ledger.settle(principal, "org", "one", 2_000_000, start);
  expect(settled).toMatchObject({ settledMicros: 1_000_000, absorbedMicros: 1_000_000 });
  expect((await ledger.settle(principal, "org", "one", 2_000_000, start)).settledMicros).toBe(
    1_000_000,
  );
  expect((await ledger.view(principal, "org", start)).projectedMicros).toBe(10_000_000);
});

test("meter record and billing reservation or settlement share one transaction", async () => {
  const store = memoryStore();
  const ledger = new BillingLedger(store, authorize);
  await ledger.consent(principal, "org", "consent-1", consent);
  await ledger.start(principal, "org", "start-runtime", "runtime", start);
  await store.transact("org", function* () {
    yield* put("test-meter", "usage-1", { state: "reserved" });
    return yield* ledger.reserveTransaction(
      principal,
      "org",
      usage("usage-1", "runtime", 1_000_000),
    );
  });
  await store.transact("org", function* () {
    yield* put("test-meter", "usage-1", { state: "settled" });
    return yield* ledger.settleTransaction(principal, "org", "usage-1", 1_000_000, start);
  });
  await expect(
    store.transact("org", function* () {
      yield* put("test-meter", "usage-2", { state: "reserved" });
      return yield* ledger.reserveTransaction(
        principal,
        "org",
        usage("usage-2", "runtime", 10_000_000),
      );
    }),
  ).rejects.toMatchObject({ code: "billing-limit" });
  expect(
    await store.transact("org", function* () {
      return yield* get("test-meter", "usage-2");
    }),
  ).toBeNull();
  expect(
    await store.transact("org", function* () {
      return yield* get<{ state: string }>("test-meter", "usage-1");
    }),
  ).toEqual({ state: "settled" });
});

test("stop bars new work but old reservation settles in its original period", async () => {
  const ledger = await setup(["runtime"]);
  await ledger.reserve(principal, "org", usage("late", "runtime", 1_000_000));
  await ledger.stop(principal, "org", "stop-runtime", "runtime", "2026-02-01T12:30:00.000Z");
  await expect(
    ledger.reserve(principal, "org", usage("backdated-after-stop", "runtime", 1_000_000)),
  ).rejects.toMatchObject({ code: "billing-conflict" });
  await expect(
    ledger.reserve(
      principal,
      "org",
      usage("after-stop", "runtime", 1_000_000, "2026-02-02T12:30:00.000Z"),
    ),
  ).rejects.toMatchObject({ code: "billing-conflict" });
  await expect(
    ledger.close(principal, "org", start, "2026-03-01T12:30:00.000Z"),
  ).rejects.toMatchObject({ code: "billing-conflict" });
  await ledger.settle(principal, "org", "late", 1_000_000, "2026-03-01T12:30:00.000Z");
  expect(
    (await ledger.close(principal, "org", start, "2026-03-01T12:30:00.000Z")).totalMicros,
  ).toBe(2_000_000);
  await expect(
    ledger.settle(principal, "org", "late", 2_000_000, "2026-03-01T12:30:00.000Z"),
  ).rejects.toMatchObject({ code: "billing-conflict" });
  const empty = await ledger.close(
    principal,
    "org",
    "2026-02-28T12:30:00.000Z",
    "2026-04-01T12:30:00.000Z",
  );
  expect(empty.totalMicros).toBe(0);
});

test("payment intent precedes mock collection and duplicate or reversed outcomes keep paid terminal", async () => {
  const ledger = await setup(["runtime"]);
  const invoice = await ledger.close(principal, "org", start, "2026-03-01T12:30:00.000Z");
  expect(invoice.payment).toBe("unprepared");
  await expect(
    ledger.recordPaymentEvent(principal, "org", start, "intent-1", "event-1", "failed"),
  ).rejects.toMatchObject({ code: "billing-conflict" });
  expect((await ledger.preparePayment(principal, "org", start, "intent-1")).payment).toBe(
    "pending",
  );
  expect(
    (await ledger.recordPaymentEvent(principal, "org", start, "intent-1", "event-1", "failed"))
      .payment,
  ).toBe("failed");
  await expect(
    ledger.reserve(principal, "org", usage("blocked", "runtime", 1, "2026-03-01T12:30:00.000Z")),
  ).rejects.toMatchObject({ code: "payment-delinquent" });
  expect(
    (await ledger.recordPaymentEvent(principal, "org", start, "intent-1", "event-2", "paid"))
      .payment,
  ).toBe("paid");
  expect(
    (await ledger.recordPaymentEvent(principal, "org", start, "intent-1", "event-1", "failed"))
      .payment,
  ).toBe("paid");
  await expect(ledger.preparePayment(principal, "org", start, "intent-2")).rejects.toMatchObject({
    code: "billing-conflict",
  });
  await expect(
    ledger.recordPaymentEvent(principal, "org", start, "intent-1", "event-1", "paid"),
  ).rejects.toMatchObject({ code: "billing-conflict" });
});

test("current grants and organization scope are checked even on retries", async () => {
  const store = memoryStore();
  const ledger = new BillingLedger(store, authorize);
  await ledger.consent(principal, "org", "consent-1", consent);
  await ledger.start(principal, "org", "start-runtime", "runtime", start);
  await ledger.reserve(principal, "org", usage("accepted", "runtime", 1));
  const revoked = new BillingLedger(store, deny);
  await expect(
    revoked.reserve(principal, "org", usage("accepted", "runtime", 1)),
  ).rejects.toMatchObject({ code: "forbidden" });
  await expect(
    ledger.reserve({ ...principal, organization: "other" }, "org", usage("accepted", "runtime", 1)),
  ).rejects.toMatchObject({ code: "forbidden" });
  await expect(
    ledger.reserve(principal, "org", usage("accepted", "runtime", 2)),
  ).rejects.toMatchObject({ code: "billing-conflict" });
});

test("invoice detail paginates independently from the immutable total", async () => {
  const ledger = await setup();
  for (let i = 0; i < 137; i++) await charged(ledger, `run-${i}`, "management", 20000);
  const bill = await ledger.close(principal, "org", start, "2026-03-01T12:30:00.000Z");
  expect(bill.lineCount).toEqual(137);
  expect(bill.totalMicros).toEqual(2740000);
  expect(bill.lines).toHaveLength(64);
  let next = bill.nextLine;
  const lines = [...bill.lines];
  while (next !== null) {
    const page = await ledger.invoiceLines(principal, "org", start, next);
    lines.push(...page.lines);
    next = page.nextLine;
  }
  expect(lines.map((line) => line.operationId)).toEqual(
    Array.from({ length: 137 }, (_, i) => `run-${i}`),
  );
  expect(lines.reduce((sum, line) => sum + line.amountMicros, 0)).toBe(bill.totalMicros);
  await expect(ledger.invoiceLines(principal, "org", start, 138)).rejects.toMatchObject({
    status: 400,
  });
});
