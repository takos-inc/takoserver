import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { BillingLedger, type Consent } from "../src/billing/ledger.ts";
import { RuntimeMeterAllocator } from "../src/billing/allocation.ts";
import {
  collectPostpaidInvoice,
  type PaymentRail,
  type PaymentReceipt,
} from "../src/billing/payment.ts";
import type { Authorize, Principal } from "../src/core/access.ts";
import { Settlement } from "../src/settlement/domain.ts";
import type { Offering, PaymentMethod } from "../src/settlement/model.ts";
import { get, put } from "../src/storage/transaction.ts";
import type { Store, Transaction } from "../src/storage/transaction.ts";
import { withPostgres } from "../scripts/postgres-test.ts";

const organization = "payment-crash-test-org";
const periodStart = "2026-01-31T12:30:00.000Z";
const intentKey = "payment-intent-crash-test";
const secondPeriod = "2026-02-28T12:30:00.000Z";
const secondIntent = "payment-intent-cycle-two";
const resourceUid = "standing-metered-resource";
const allowanceId = "standing-metered-allowance";
const methodId = "https://example.test/postpaid/1.0.0";
const formId = "https://example.test/standing-form/1.0.0";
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

const method: PaymentMethod = {
  method: methodId,
  asset: "USD",
  billingModel: "postpaid",
  minAmount: "0",
  maxAmount: "100",
  supportsStanding: true,
  maxWindowSeconds: null,
  supportsTopUp: true,
  refundPolicy: "none",
  autonomous: true,
};
const offering: Offering = {
  id: "standing-metered",
  revision: "r1",
  form: formId,
  pricing: "metered",
  asset: "USD",
  taxMode: "exclusive",
  billingPrecision: 6,
  components: [
    {
      id: "units",
      kind: "metered",
      meter: "https://example.test/meter/1.0.0",
      unitQuantity: "1",
      unitPrice: "0.000001",
    },
  ],
  exitGraceSeconds: 60,
  acceptedMethods: [methodId],
  termsUrl: "https://example.test/terms",
};
const settlement = new Settlement({
  offerings: [offering],
  active: [{ id: offering.id, revision: offering.revision }],
  methods: [method],
  taxMode: "exclusive",
  reconcileLimitSeconds: 60,
  usageDelayLimitSeconds: 60,
});
function ledgerFor(store: Store): BillingLedger {
  return new BillingLedger(
    store,
    authorize,
    (_organization, period) => `https://billing.example/receipt/${Date.parse(period)}`,
  );
}
async function meterCycle(
  store: Store,
  ledger: BillingLedger,
  cycle: string,
  at: string,
  quantity: number,
  expectedPeriod: string,
): Promise<void> {
  const end = new Date(Date.parse(at) + 60_000).toISOString();
  const allocator = new RuntimeMeterAllocator(
    store,
    ledger,
    settlement,
    consent.priceVersion,
    () => "test-app",
  );
  const reservation = await allocator.reserve(principal, organization, {
    id: `grant_${cycle}`,
    resourceUid,
    allowanceId,
    offering: { id: offering.id, revision: offering.revision },
    componentId: "units",
    maxQuantity: String(quantity),
    periodStart: at,
    periodEnd: end,
    reservedAt: at,
  });
  const measured = await allocator.record(
    organization,
    `grant_${cycle}`,
    {
      measurementId: `measurement_${cycle}`,
      resourceUid,
      componentId: "units",
      quantity: String(quantity),
      periodStart: at,
      periodEnd: end,
      recordedAt: end,
    },
    end,
  );
  assert(
    reservation.periodStart === expectedPeriod &&
      reservation.reservedMicros === quantity &&
      measured.reservation.settledMicros === quantity,
    `${cycle}: actual metered Resource usage settles in its anniversary period`,
  );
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
  let ledger = ledgerFor(store);
  await ledger.consent(principal, organization, "consent-payment", consent);
  await ledger.start(principal, organization, "start-runtime", "runtime", periodStart);
  await store.transact(organization, () =>
    settlement.open(
      true,
      "key_for_open_crash_standing",
      "crash-standing-digest",
      allowanceId,
      { method: methodId, asset: "USD", maxAmount: "10" },
      periodStart,
      true,
    ),
  );
  await store.transact(organization, () =>
    put("resource", resourceUid, {
      resource: {
        uid: resourceUid,
        createdAt: periodStart,
        confirmed: { generation: 1, spec: {} },
      },
    }),
  );
  await store.transact(organization, () =>
    settlement.switchBinding(
      organization,
      resourceUid,
      formId,
      {
        offering: { id: offering.id, revision: offering.revision },
        allowanceId,
      },
      periodStart,
    ),
  );
  await meterCycle(store, ledger, "one", "2026-02-01T00:00:00.000Z", 1_000_000, periodStart);
  const before = await ledger.close(
    principal,
    organization,
    periodStart,
    "2026-02-28T12:30:00.000Z",
  );
  assert(
    before.payment === "unprepared" && before.totalMicros === 1_000_000,
    "first metered period must be collectible",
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
  ledger = ledgerFor(store);
  const pending = await ledger.invoice(principal, organization, periodStart);
  assert(
    pending.payment === "pending" && pending.paymentIntentKey === intentKey,
    "write-ahead invoice intent survives the rail-effect crash",
  );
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

  const firstAllowance = await store.transact(organization, () =>
    settlement.allowance(true, allowanceId),
  );
  assert(
    firstAllowance.status === "active" && firstAllowance.billedAmount === "1",
    "standing Allowance remains active and billed after the first collected period",
  );
  await meterCycle(store, ledger, "two", "2026-03-01T00:00:00.000Z", 1_200_000, secondPeriod);
  const secondBefore = await ledger.close(
    principal,
    organization,
    secondPeriod,
    "2026-03-31T12:30:00.000Z",
  );
  assert(
    secondBefore.totalMicros === 1_200_000 && secondBefore.payment === "unprepared",
    "second anniversary period has independent metered usage",
  );
  const secondKeys: string[] = [];
  const secondPaid = await collectPostpaidInvoice(
    ledger,
    principal,
    organization,
    secondPeriod,
    secondIntent,
    {
      async lookup(externalKey) {
        secondKeys.push(externalKey);
        const stored = await value(store, "test-payment-rail-receipt", externalKey);
        return stored ? (JSON.parse(stored) as PaymentReceipt) : null;
      },
      async collect(invoice, externalKey) {
        assert(
          invoice.payment === "pending" && invoice.paymentIntentKey === secondIntent,
          "second cycle intent is durable before mock collection",
        );
        const receipt: PaymentReceipt = {
          externalKey,
          eventId: "evt_test_payment_2",
          outcome: "paid",
        };
        await store.transact(organization, function* (): Transaction<void> {
          const prior = yield { op: "get", bucket: "test-payment-rail-receipt", key: externalKey };
          assert(prior.length === 0, "second external key has no prior effect");
          yield {
            op: "put",
            bucket: "test-payment-rail-receipt",
            key: externalKey,
            value: JSON.stringify(receipt),
          };
          yield {
            op: "put",
            bucket: "test-payment-rail-attempts",
            key: externalKey,
            value: "1",
          };
          yield { op: "put", bucket: "test-payment-rail-effects", key: "total", value: "2" };
        });
        return receipt;
      },
    },
  );
  assert(
    secondPaid.payment === "paid" && secondPaid.paymentIntentKey === secondIntent,
    "second postpaid invoice is collected",
  );
  assert(
    secondKeys.length === 1 && secondKeys[0] !== externalReceipt.externalKey,
    "anniversary cycles have distinct external invoice keys",
  );
  const secondKey = secondKeys[0];
  assert(secondKey !== undefined, "second cycle external key was recorded");
  const afterSecond = await store.transact(organization, () =>
    settlement.allowance(true, allowanceId),
  );
  const summary = await store.transact(organization, () =>
    settlement.summary(true, organization, "2026-03-31T12:31:00.000Z"),
  );
  const resource = await store.transact(organization, () =>
    get<{ resource: { confirmed: { generation: number } | null } }>("resource", resourceUid),
  );
  const binding = await store.transact(organization, () =>
    get<{ current: { allowanceId: string } }>("settlement_binding", resourceUid),
  );
  const runtime = await ledger.view(principal, organization, "2026-03-31T12:31:00.000Z");
  assert(
    afterSecond.status === "active" &&
      afterSecond.billedAmount === "2.2" &&
      afterSecond.receiptUrl === `https://billing.example/receipt/${Date.parse(secondPeriod)}` &&
      summary.latestReceipts.some((receipt) => receipt.total === "1.2") &&
      summary.latestReceipts.some((receipt) => receipt.total === "1") &&
      runtime.active.runtime &&
      resource?.resource.confirmed?.generation === 1 &&
      binding?.current.allowanceId === allowanceId,
    "receipt, billing summary, standing Allowance, and Resource runtime stay current",
  );
  const secondReplay = await collectPostpaidInvoice(
    ledger,
    principal,
    organization,
    secondPeriod,
    secondIntent,
    {
      async lookup() {
        throw new Error("paid replay must not look up the second cycle");
      },
      async collect() {
        throw new Error("paid replay must not recollect the second cycle");
      },
    },
  );
  assert(secondReplay.payment === "paid", "second cycle remains paid on replay");
  const finalEvents = await store.transact(organization, function* (): Transaction<string[]> {
    const rows = yield {
      op: "scan",
      bucket: "billing-payment-event",
      prefix: "",
      after: null,
      limit: 10,
    };
    return rows.map((row) => row.value);
  });
  assert(
    Number(await value(store, "test-payment-rail-effects", "total")) === 2 &&
      Number(await value(store, "test-payment-rail-attempts", externalReceipt.externalKey)) === 1 &&
      Number(await value(store, "test-payment-rail-attempts", secondKey)) === 1 &&
      finalEvents.length === 2,
    "exactly one synthetic charge per period",
  );
});

console.log(
  "PostgreSQL two-period standing metered payment crash recovery passed (refundPolicy: none)",
);
console.log('QUALIFICATION_PASS {"id":"SETT-ALW-05","source":"tests/payment-crash.ts"}');
