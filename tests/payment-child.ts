import postgres from "postgres";
import { BillingLedger } from "../src/billing/ledger.ts";
import {
  collectPostpaidInvoice,
  type PaymentRail,
  type PaymentReceipt,
} from "../src/billing/payment.ts";
import type { Authorize, Principal } from "../src/core/access.ts";
import { postgresStore } from "../src/storage/postgres.ts";
import type { Transaction } from "../src/storage/transaction.ts";

function requiredInput(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`missing ${name}`);
  return value;
}

const url = requiredInput("TAKO_TEST_PG_URL");
const organization = requiredInput("TAKO_PAYMENT_ORGANIZATION");
const periodStart = requiredInput("TAKO_PAYMENT_PERIOD");
const intentKey = requiredInput("TAKO_PAYMENT_INTENT");

const principal: Principal = { organization, actor: "owner", sessionId: null };
const authorize: Authorize = function* () {
  yield { op: "get", bucket: "payment-test", key: "grant" };
  return { write: true, billing: true };
};
const sql = postgres(url, { max: 3, connect_timeout: 3, idle_timeout: 5, onnotice: () => {} });
const store = await postgresStore(sql);
const ledger = new BillingLedger(store, authorize);

function waitForKill(): Promise<never> {
  return new Promise(() => {});
}

async function readReceipt(externalKey: string): Promise<PaymentReceipt | null> {
  return store.transact(organization, function* (): Transaction<PaymentReceipt | null> {
    const rows = yield { op: "get", bucket: "test-payment-rail-receipt", key: externalKey };
    return rows[0] ? (JSON.parse(rows[0].value) as PaymentReceipt) : null;
  });
}

const rail: PaymentRail = {
  lookup: readReceipt,
  async collect(invoice, externalKey) {
    if (invoice.payment !== "pending" || invoice.paymentIntentKey !== intentKey) {
      throw new Error("invoice intent was not committed before payment attempt");
    }
    const receipt = await store.transact(organization, function* (): Transaction<PaymentReceipt> {
      const prior = yield { op: "get", bucket: "test-payment-rail-receipt", key: externalKey };
      if (prior[0]) return JSON.parse(prior[0].value) as PaymentReceipt;
      const attempts = yield { op: "get", bucket: "test-payment-rail-attempts", key: externalKey };
      yield {
        op: "put",
        bucket: "test-payment-rail-attempts",
        key: externalKey,
        value: String(Number(attempts[0]?.value ?? "0") + 1),
      };
      const effects = yield { op: "get", bucket: "test-payment-rail-effects", key: "total" };
      yield {
        op: "put",
        bucket: "test-payment-rail-effects",
        key: "total",
        value: String(Number(effects[0]?.value ?? "0") + 1),
      };
      const saved: PaymentReceipt = { externalKey, eventId: "evt_test_payment_1", outcome: "paid" };
      yield {
        op: "put",
        bucket: "test-payment-rail-receipt",
        key: externalKey,
        value: JSON.stringify(saved),
      };
      return saved;
    });
    console.log("READY receipt-persisted");
    await waitForKill();
    return receipt;
  },
};

try {
  await collectPostpaidInvoice(ledger, principal, organization, periodStart, intentKey, rail);
} catch {
  console.error("payment crash child failed");
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 3 }).catch(() => {});
}
