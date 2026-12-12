import { expect, test } from "bun:test";
import { BillingLedger, type Consent } from "../src/billing/ledger.ts";
import {
  collectPostpaidInvoice,
  type PaymentRail,
  type PaymentReceipt,
} from "../src/billing/payment.ts";
import type { Authorize, Principal } from "../src/core/access.ts";
import { get } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const periodStart = "2026-01-31T12:30:00.000Z";
const consent: Consent = {
  currency: "USD",
  taxMode: "inclusive",
  minimumMicros: 1_000_000,
  maximumMicros: 5_000_000,
  priceVersion: "mock-1",
  paymentMethodId: "mock-pm",
};
const authorize: Authorize = function* () {
  yield* get("payment-test", "grant");
  return { write: true, billing: true };
};

async function invoiceFixture(organization: string) {
  const principal: Principal = { organization, actor: "owner", sessionId: null };
  const ledger = new BillingLedger(memoryStore(), authorize);
  await ledger.consent(principal, organization, "consent-payment", consent);
  await ledger.start(principal, organization, "start-runtime", "runtime", periodStart);
  const invoice = await ledger.close(
    principal,
    organization,
    periodStart,
    "2026-02-28T12:30:00.000Z",
  );
  expect(invoice.totalMicros).toBe(1_000_000);
  return ledger;
}

test("intent is durable before collection and paid invoices are terminal", async () => {
  const organization = "payment-coordinator-test";
  const principal: Principal = { organization, actor: "owner", sessionId: null };
  const ledger = await invoiceFixture(organization);
  const calls: string[] = [];
  let providerKey = "";
  const rail: PaymentRail = {
    async lookup(key) {
      providerKey = key;
      calls.push(`lookup:${key}`);
      return null;
    },
    async collect(invoice, key) {
      expect(key).toBe(providerKey);
      calls.push(`collect:${key}`);
      expect(invoice.payment).toBe("pending");
      expect(invoice.paymentIntentKey).toBe("intent-stable");
      return { externalKey: key, eventId: "event-paid-1", outcome: "paid" };
    },
  };

  const paid = await collectPostpaidInvoice(
    ledger,
    principal,
    organization,
    periodStart,
    "intent-stable",
    rail,
  );
  expect(paid.payment).toBe("paid");
  expect(paid.paymentIntentKey).toBe("intent-stable");
  expect(calls).toHaveLength(2);
  expect(calls[0]).toMatch(/^lookup:pay_/);
  expect(calls[1]).toBe(`collect:${providerKey}`);

  const replay = await collectPostpaidInvoice(
    ledger,
    principal,
    organization,
    periodStart,
    "intent-stable",
    {
      async lookup() {
        throw new Error("paid invoice should not call provider lookup");
      },
      async collect() {
        throw new Error("paid invoice should not collect again");
      },
    },
  );
  expect(replay.payment).toBe("paid");
  await expect(
    collectPostpaidInvoice(ledger, principal, organization, periodStart, "different-intent", rail),
  ).rejects.toMatchObject({ code: "billing-conflict" });
});

test("lost response stays pending and relaunch reconciles the same intent before retry", async () => {
  const organization = "payment-relaunch-test";
  const principal: Principal = { organization, actor: "owner", sessionId: null };
  const ledger = await invoiceFixture(organization);
  const receipts = new Map<string, PaymentReceipt>();
  const calls: string[] = [];
  const rail: PaymentRail = {
    async lookup(key) {
      calls.push(`lookup:${key}`);
      return receipts.get(key) ?? null;
    },
    async collect(invoice, key) {
      calls.push(`collect:${key}`);
      expect(invoice.paymentIntentKey).toBe("intent-relaunch");
      receipts.set(key, { externalKey: key, eventId: "event-durable", outcome: "paid" });
      throw new Error("simulated lost provider response after durable effect");
    },
  };

  const pending = await collectPostpaidInvoice(
    ledger,
    principal,
    organization,
    periodStart,
    "intent-relaunch",
    rail,
  );
  expect(pending.payment).toBe("pending");
  expect(pending.paymentIntentKey).toBe("intent-relaunch");

  const resumed = await collectPostpaidInvoice(
    ledger,
    principal,
    organization,
    periodStart,
    "intent-relaunch",
    rail,
  );
  expect(resumed.payment).toBe("paid");
  expect(calls).toHaveLength(3);
  expect(calls[0]).toMatch(/^lookup:pay_/);
  expect(calls[1]).toBe(calls[0]?.replace("lookup:", "collect:"));
  expect(calls[2]).toBe(calls[0]);
});

test("provider lookup uncertainty never triggers a collection attempt", async () => {
  const organization = "payment-unknown-test";
  const principal: Principal = { organization, actor: "owner", sessionId: null };
  const ledger = await invoiceFixture(organization);
  let collectionAttempts = 0;
  const rail: PaymentRail = {
    async lookup() {
      throw new Error("provider lookup unavailable");
    },
    async collect() {
      collectionAttempts += 1;
      return { externalKey: "unexpected", eventId: "unexpected", outcome: "paid" };
    },
  };

  const result = await collectPostpaidInvoice(
    ledger,
    principal,
    organization,
    periodStart,
    "intent-unknown",
    rail,
  );
  expect(result.payment).toBe("pending");
  expect(collectionAttempts).toBe(0);
});

test("the same caller intent is scoped to different organizations", async () => {
  const keys = new Set<string>();
  for (const organization of ["payment-scope-a", "payment-scope-b"]) {
    const principal: Principal = { organization, actor: "owner", sessionId: null };
    const ledger = await invoiceFixture(organization);
    const rail: PaymentRail = {
      async lookup(externalKey) {
        keys.add(externalKey);
        return null;
      },
      async collect(_invoice, externalKey) {
        keys.add(externalKey);
        return { externalKey, eventId: `event-${organization}`, outcome: "paid" };
      },
    };
    await collectPostpaidInvoice(
      ledger,
      principal,
      organization,
      periodStart,
      "same-caller-intent",
      rail,
    );
  }
  expect(keys.size).toBe(2);
});
