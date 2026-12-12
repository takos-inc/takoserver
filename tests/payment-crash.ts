import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { BillingLedger, type Consent } from "../src/billing/ledger.ts";
import {
  collectPostpaidInvoice,
  type PaymentRail,
  type PaymentReceipt,
} from "../src/billing/payment.ts";
import type { Authorize, Principal } from "../src/core/access.ts";
import type { Store, Transaction } from "../src/storage/transaction.ts";
import { withPostgres } from "../scripts/postgres-test.ts";

const organization = "payment-crash-test-org";
const periodStart = "2026-01-31T12:30:00.000Z";
const intentKey = "payment-intent-crash-test";
const principal: Principal = { organization, actor: "owner", sessionId: null };
const consent: Consent = {
  currency: "USD",
  taxMode: "inclusive",
  minimumMicros: 1_000_000,
  maximumMicros: 5_000_000,
  priceVersion: "mock-1",
  paymentMethodId: "test-postpaid",
};
const authorize: Authorize = function* () {
  yield { op: "get", bucket: "payment-test", key: "grant" };
  return { write: true, billing: true };
};

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function waitReady(child: ChildProcess): Promise<void> {
  if (!child.stdout) throw new Error("payment child stdout is unavailable");
  const lines = createInterface({ input: child.stdout });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      lines.close();
      reject(new Error("timed out waiting for durable payment rail effect"));
    }, 15_000);
    child.once("error", () => {
      clearTimeout(timer);
      lines.close();
      reject(new Error("payment child failed to start"));
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      lines.close();
      reject(new Error(`payment child exited before receipt: ${code ?? signal}`));
    });
    lines.on("line", (line) => {
      if (line === "READY receipt-persisted") {
        clearTimeout(timer);
        lines.close();
        resolve();
      }
    });
  });
}

async function killOwned(child: ChildProcess): Promise<void> {
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("payment child did not exit within 5 seconds")),
        5_000,
      );
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    },
  );
  if (!child.kill("SIGKILL")) throw new Error("failed to SIGKILL the owned payment test child");
  const result = await exit;
  assert(result.signal === "SIGKILL", `expected SIGKILL, got ${result.signal ?? result.code}`);
}

function launch(url: string): ChildProcess {
  return spawn(process.execPath, ["run", "tests/payment-child.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      TAKO_TEST_PG_URL: url,
      TAKO_PAYMENT_ORGANIZATION: organization,
      TAKO_PAYMENT_PERIOD: periodStart,
      TAKO_PAYMENT_INTENT: intentKey,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function value(store: Store, bucket: string, key: string): Promise<string | undefined> {
  return store.transact(organization, function* (): Transaction<string | undefined> {
    const rows = yield { op: "get", bucket, key };
    return rows[0]?.value;
  });
}

await withPostgres(async (initialStore, restart, connectInfo) => {
  let store = initialStore;
  let ledger = new BillingLedger(store, authorize);
  await ledger.consent(principal, organization, "consent-payment", consent);
  await ledger.start(principal, organization, "start-runtime", "runtime", periodStart);
  const before = await ledger.close(
    principal,
    organization,
    periodStart,
    "2026-02-28T12:30:00.000Z",
  );
  assert(
    before.payment === "unprepared" && before.totalMicros > 0,
    "test invoice must be collectible",
  );

  const child = launch(connectInfo());
  try {
    await waitReady(child);
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null)
      await killOwned(child).catch(() => {});
    throw error;
  }
  await killOwned(child);

  store = await restart();
  ledger = new BillingLedger(store, authorize);
  const rail: PaymentRail = {
    async lookup(externalKey) {
      const serialized = await value(store, "test-payment-rail-receipt", externalKey);
      return serialized ? (JSON.parse(serialized) as PaymentReceipt) : null;
    },
    async collect() {
      throw new Error("recovery must look up the durable effect before any retry");
    },
  };

  const paid = await collectPostpaidInvoice(
    ledger,
    principal,
    organization,
    periodStart,
    intentKey,
    rail,
  );
  assert(
    paid.payment === "paid" && paid.paymentIntentKey === intentKey,
    "relaunch reconciles the persisted invoice intent",
  );
  assert(paid.totalMicros === before.totalMicros, "reconciliation preserves the invoice total");

  const receiptRow = await store.transact(organization, function* (): Transaction<
    string | undefined
  > {
    const rows = yield {
      op: "scan",
      bucket: "test-payment-rail-receipt",
      prefix: "pay_",
      after: null,
      limit: 10,
    };
    return rows[0]?.value;
  });
  assert(receiptRow !== undefined, "durable mock rail receipt must exist");
  const externalReceipt = JSON.parse(receiptRow) as PaymentReceipt;
  assert(externalReceipt.outcome === "paid", "external mock rail result must be paid");
  assert(
    Number(await value(store, "test-payment-rail-effects", "total")) === 1,
    "external simulated effect must occur once",
  );
  assert(
    Number(await value(store, "test-payment-rail-attempts", externalReceipt.externalKey)) === 1,
    "same external intent must not be retried",
  );

  const paymentEvents = await store.transact(organization, function* (): Transaction<string[]> {
    const rows = yield {
      op: "scan",
      bucket: "billing-payment-event",
      prefix: "",
      after: null,
      limit: 10,
    };
    return rows.map((row) => row.value);
  });
  const committedEvents = paymentEvents.filter((event) => event.includes(intentKey));
  assert(committedEvents.length === 1, "invoice payment result must be recorded exactly once");

  const replay = await collectPostpaidInvoice(
    ledger,
    principal,
    organization,
    periodStart,
    intentKey,
    {
      async lookup() {
        throw new Error("paid replay must not query the rail");
      },
      async collect() {
        throw new Error("paid replay must not collect again");
      },
    },
  );
  assert(replay.payment === "paid", "paid invoice remains terminal");
  assert(
    Number(await value(store, "test-payment-rail-effects", "total")) === 1,
    "replay creates no duplicate external effect",
  );
});

console.log("PostgreSQL payment crash recovery test passed");
