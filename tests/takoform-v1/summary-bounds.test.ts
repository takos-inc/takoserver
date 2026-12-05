import { expect, test } from "bun:test";
import { createMemorySql } from "../../src/sql-sqlite.ts";
import { formatDecimalAmount, MAX_DECIMAL_SCALED } from "../../src/takoform-v1/money.ts";
import { applyTakoformV1Schema } from "../../src/takoform-v1/schema.ts";
import { createTakoformV1Store } from "../../src/takoform-v1/store.ts";
import {
  invoiceSummaryBackfill,
  reserveCloseInvoice,
} from "../../src/takoform-v1/summary-bounds.ts";

const start = "2026-12-01T00:00:00.000Z";
const next = "2027-01-01T00:00:00.000Z";
async function setup() {
  const sql = createMemorySql();
  await applyTakoformV1Schema(sql);
  const store = createTakoformV1Store({ sql, cursorKey: new Uint8Array([1]) });
  function invoice(id: string, scaled: bigint, date = start, principal = "p", asset = "USD") {
    const amount = formatDecimalAmount(scaled);
    return store.recordReceipt({
      principal,
      allowanceId: null,
      kind: "invoice",
      id,
      asset,
      taxMode: "exclusive",
      issuedAt: date,
      url: null,
      subtotal: amount,
      taxAmount: "0",
      total: amount,
    });
  }
  return { sql, store, invoice };
}

test("a monthly billing write reserves the last fractional unit once and preserves other periods and assets", async () => {
  const { sql, store, invoice } = await setup();
  await invoice("almost", MAX_DECIMAL_SCALED - 1n);
  const results = await Promise.allSettled([invoice("last-a", 1n), invoice("last-b", 1n)]);
  expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  expect(results.filter((x) => x.status === "rejected").map((x) => x.reason)).toEqual([
    expect.objectContaining({ problemName: "invalid-spec" }),
  ]);
  expect((await sql.query("SELECT count(*) AS n FROM tf_v1_receipts"))[0]?.n).toBe(2);
  await invoice("other-month", MAX_DECIMAL_SCALED, next);
  await invoice("other-principal", MAX_DECIMAL_SCALED, start, "q");
  await invoice("other-asset", MAX_DECIMAL_SCALED, start, "p", "EUR");
  const summary = await store.getBillingSummary("p", {
    periodStart: start,
    periodEnd: next,
    asOf: start,
    latestReceiptsLimit: 0,
  });
  expect(summary.currencies.map((e) => [e.asset, e.billedSpend])).toEqual([
    ["EUR", formatDecimalAmount(MAX_DECIMAL_SCALED)],
    ["USD", formatDecimalAmount(MAX_DECIMAL_SCALED)],
  ]);
});

test("schema upgrade includes existing invoices with exact limb carries and each published tax basis", async () => {
  const { sql, invoice } = await setup();
  // Recreate a ledger whose old schema did not maintain invoice months.
  await sql.run("DELETE FROM tf_v1_invoice_months");
  const first = MAX_DECIMAL_SCALED - 10n ** 24n;
  const second = 10n ** 24n - 1n;
  await sql.run(
    `INSERT INTO tf_v1_receipts
    (id,principal,asset,kind,issued_at,subtotal_scaled,tax_scaled,total_scaled,tax_mode)
    VALUES ('exclusive','p','USD','invoice',?,?,'1',?,'exclusive'),
    ('inclusive','p','USD','invoice',?,?,'9',?,'inclusive'),
    ('deposit','p','USD','funding',?,?,'0',?,'exclusive')`,
    [
      start,
      first.toString(),
      (first + 1n).toString(),
      start,
      (second - 9n).toString(),
      second.toString(),
      start,
      first.toString(),
      first.toString(),
    ],
  );
  await sql.run(invoiceSummaryBackfill);
  await sql.run(invoiceSummaryBackfill);
  await invoice("last", 1n);
  await expect(invoice("extra", 1n)).rejects.toMatchObject({ problemName: "invalid-spec" });
});

test("close reserves and reuses the invoice issue date across a month boundary before rail dispatch", async () => {
  const { sql, store, invoice } = await setup();
  await invoice("other", MAX_DECIMAL_SCALED - 1n);
  await sql.run(
    `INSERT INTO tf_v1_allowances
    (id,principal,method,asset,state,max_amount_scaled,spent_amount_scaled,held_amount_scaled,unbilled_amount_scaled,
    created_at,updated_at,rail_ref,billing_model,refund_policy) VALUES ('a','p','m','USD','closing','2','2','0','2',?,?,NULL,'prepaid','full')`,
    [start, start],
  );
  await expect(reserveCloseInvoice(sql, "p", "a", "close-a", start)).rejects.toMatchObject({
    problemName: "invalid-spec",
  });
  expect(await sql.query("SELECT * FROM tf_v1_close_invoice_reservations")).toEqual([]);
  expect(await sql.query("SELECT rail_ref FROM tf_v1_allowances")).toEqual([{ rail_ref: null }]);
  await sql.run("UPDATE tf_v1_allowances SET spent_amount_scaled='1',unbilled_amount_scaled='1'");
  expect(await reserveCloseInvoice(sql, "p", "a", "close-a", start)).toBe(start);
  expect(await reserveCloseInvoice(sql, "p", "a", "close-a", next)).toBe(start);
  await expect(invoice("competing", 1n)).rejects.toMatchObject({ problemName: "invalid-spec" });
  await store.finalizeCloseAllowanceAtomic({
    principal: "p",
    allowanceId: "a",
    nowIso: next,
    replayWindowMs: 1000,
    taxMode: "exclusive",
    settlement: {
      settledAt: next,
      closeReason: "client_requested",
      finalAmount: "0.00000001",
      billedAmount: "0.00000001",
      taxAmount: "0",
      refundedAmount: "0",
      receiptUrl: null,
    },
    receipt: {
      id: "final",
      kind: "invoice",
      asset: "USD",
      issuedAt: start,
      taxMode: "exclusive",
      subtotal: "0.00000001",
      taxAmount: "0",
      total: "0.00000001",
      url: null,
    },
  });
  expect(await sql.query("SELECT * FROM tf_v1_close_invoice_reservations")).toEqual([]);
  expect(await sql.query("SELECT issued_at FROM tf_v1_receipts WHERE id='final'")).toEqual([
    { issued_at: start },
  ]);
  await invoice("new-month", MAX_DECIMAL_SCALED, next);
});
