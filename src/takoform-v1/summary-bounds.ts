import { type Sql, SqlError, type SqlParam } from "../ports.ts";
import { invalidSpec } from "./problem.ts";

// The public billing period is a UTC calendar month. An invoice can consume
// the entire 34-digit DecimalAmount, including when it has no Allowance.
const limb = 10n ** 16n;
const highLimit = 10n ** 18n;
const bound = "tf_v1_monthly_invoice_bound";

export const invoiceSummaryTables = [
  `CREATE TABLE IF NOT EXISTS tf_v1_invoice_months (
    principal TEXT NOT NULL, asset TEXT NOT NULL, month TEXT NOT NULL,
    high INTEGER NOT NULL, low INTEGER NOT NULL,
    CONSTRAINT ${bound} CHECK (high >= 0 AND high < ${highLimit} AND low >= 0 AND low < ${limb}),
    PRIMARY KEY (principal, asset, month)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS tf_v1_close_invoice_reservations (
    allowance_id TEXT PRIMARY KEY REFERENCES tf_v1_allowances(id),
    issued_at TEXT NOT NULL, amount_scaled TEXT NOT NULL
  ) STRICT`,
];

// Seed existing invoices during the schema transaction. Even the theoretical
// maximum SQLite database (2^48 bytes) cannot contain enough rows to overflow
// a sum of four-digit chunks. Carry in INTEGER before producing either limb.
function invoiceBackfill() {
  const chunks: string[] = [];
  const digits: string[] = [];
  let carry = "0";
  for (let i = 0; i < 9; i++) {
    chunks.push(`sum(CAST(substr(padded,${33 - 4 * i},4) AS INTEGER)) AS d${i}`);
    const value = `(d${i} + ${carry})`;
    digits.unshift(i === 8 ? `CAST(${value} AS TEXT)` : `printf('%04d',${value}%10000)`);
    carry = `(${value}/10000)`;
  }
  const unseeded =
    "NOT EXISTS (SELECT 1 FROM tf_v1_invoice_months WHERE principal='' AND asset='' AND month='')";
  return `WITH seed AS MATERIALIZED (SELECT 1 WHERE ${unseeded}), invoices AS (
    SELECT principal, asset, substr(issued_at,1,7) AS month,
      substr('000000000000000000000000000000000000' ||
        CASE WHEN tax_mode='inclusive' THEN total_scaled ELSE subtotal_scaled END,-36) AS padded
    FROM seed CROSS JOIN tf_v1_receipts WHERE kind='invoice'
  ), sums AS (
    SELECT principal, asset, month, ${chunks.join(", ")} FROM invoices GROUP BY principal,asset,month
  )
  INSERT INTO tf_v1_invoice_months (principal,asset,month,high,low)
    SELECT principal,asset,month,CAST(${digits.slice(0, 5).join(" || ")} AS INTEGER),
      CAST(${digits.slice(5).join(" || ")} AS INTEGER) FROM sums
    UNION ALL SELECT '', '', '', 0, 0 FROM seed`;
}
export const invoiceSummaryBackfill = invoiceBackfill();

const insertMonth = "INSERT INTO tf_v1_invoice_months (principal,asset,month,high,low)";
const addLimbs = `ON CONFLICT (principal,asset,month) DO UPDATE SET
  high=high+excluded.high+(low+excluded.low)/${limb}, low=(low+excluded.low)%${limb}`;

export function summaryBoundFailure(error: unknown) {
  return error instanceof SqlError && error.message.includes(bound);
}

interface Writer {
  add(query: string, ...params: SqlParam[]): void;
}

export function appendInvoiceBound(
  tx: Writer,
  principal: string,
  allowanceId: string | null,
  asset: string,
  issuedAt: string,
  amount: bigint,
  settling: boolean,
) {
  const month = issuedAt.slice(0, 7);
  const high = (amount / limb).toString();
  const low = (amount % limb).toString();
  if (!settling || allowanceId === null) {
    tx.add(
      `${insertMonth} VALUES (?,?,?,CAST(? AS INTEGER),CAST(? AS INTEGER)) ${addLimbs}`,
      principal,
      asset,
      month,
      high,
      low,
    );
    return;
  }
  // A retry consumes the original reservation, with the same amount and
  // issue date. Direct atomic closes without a rail may issue the invoice here.
  tx.add(
    `${insertMonth}
    SELECT ?,?,?,CASE WHEN r.allowance_id IS NULL THEN CAST(? AS INTEGER)
      WHEN r.issued_at=? AND r.amount_scaled=? THEN 0 ELSE ${highLimit} END,
      CASE WHEN r.allowance_id IS NULL THEN CAST(? AS INTEGER) ELSE 0 END
    FROM (SELECT 1) LEFT JOIN tf_v1_close_invoice_reservations r ON r.allowance_id=? WHERE 1
    ${addLimbs}`,
    principal,
    asset,
    month,
    high,
    issuedAt,
    amount.toString(),
    low,
    allowanceId,
  );
  tx.add("DELETE FROM tf_v1_close_invoice_reservations WHERE allowance_id=?", allowanceId);
}

// Fix both the invoice's amount and issue date before sending a close to its
// rail. Other writers see reserved capacity immediately. Reconciliation can
// finish in a later month without competing a second time for that capacity.
export async function reserveCloseInvoice(
  sql: Sql,
  principal: string,
  allowanceId: string,
  attemptId: string,
  issuedAt: string,
): Promise<string | null> {
  try {
    const results = await sql.batch([
      {
        sql: `UPDATE tf_v1_allowances SET rail_ref=? WHERE principal=? AND id=? AND state='closing'
          AND held_amount_scaled='0' AND rail_ref IS NULL AND NOT EXISTS
            (SELECT 1 FROM tf_v1_allowance_fundings WHERE allowance_id=? AND status='pending')`,
        params: [attemptId, principal, allowanceId, allowanceId],
      },
      {
        sql: `INSERT INTO tf_v1_close_invoice_reservations (allowance_id,issued_at,amount_scaled)
          SELECT id,?,unbilled_amount_scaled FROM tf_v1_allowances
          WHERE principal=? AND id=? AND rail_ref=? AND state='closing' AND held_amount_scaled='0'
          ON CONFLICT (allowance_id) DO NOTHING`,
        params: [issuedAt, principal, allowanceId, attemptId],
      },
      {
        sql: `${insertMonth} SELECT a.principal,a.asset,substr(r.issued_at,1,7),
          CAST(substr(r.amount_scaled,1,max(length(r.amount_scaled)-16,0)) AS INTEGER),
          CAST(substr(r.amount_scaled,-16) AS INTEGER)
          FROM tf_v1_close_invoice_reservations r JOIN tf_v1_allowances a ON a.id=r.allowance_id
          WHERE r.allowance_id=? AND changes()=1 ${addLimbs}`,
        params: [allowanceId],
      },
      {
        sql: `SELECT r.issued_at FROM tf_v1_close_invoice_reservations r
          JOIN tf_v1_allowances a ON a.id=r.allowance_id
          WHERE a.principal=? AND a.id=? AND a.rail_ref=? AND a.state='closing'`,
        params: [principal, allowanceId, attemptId],
      },
    ]);
    const date = results[3]?.rows[0]?.issued_at;
    return typeof date === "string" ? date : null;
  } catch (error) {
    if (summaryBoundFailure(error)) throw invalidSpec();
    throw error;
  }
}
