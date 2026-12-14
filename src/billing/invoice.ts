import type { Invoice } from "./ledger.ts";
import { postRuntimeCharge } from "./runtime-renewal.ts";
import { get, put, scan, type Transaction } from "../storage/transaction.ts";
import type { Allowance } from "../settlement/model.ts";
import { amount, decimal } from "../settlement/money.ts";
import { ATTRIBUTION, type Attribution } from "./attribution.ts";
// Aggregate only attribution-backed charges inside the same transaction as a final measurement.
// Closing a period need not read every execution or retain every operation in a single row.
const CHARGES = "billing-period-charge";
export function* accrueStanding(
  period: string,
  operationId: string,
  micros: number,
  currency: "JPY" | "USD" = "USD",
): Transaction<void> {
  const usage = yield* get<Attribution>(ATTRIBUTION, operationId);
  if (!usage) return;
  const key = period + ":" + usage.allowanceId;
  const prior = (yield* get<number>(CHARGES, key)) ?? 0;
  const next = prior + micros;
  if (!Number.isSafeInteger(next)) throw new Error("Invalid period charge");
  yield* put(CHARGES, key, next);
  if (currency === "JPY") yield* postRuntimeCharge(usage.allowanceId, period, micros);
}
// A standing authorization spans periods. Invoice only this period's attributed charges.
export function* issueStanding(
  invoice: Invoice,
  at: string,
  url: string | null,
): Transaction<void> {
  const currency = invoice.currency ?? "USD";
  let total = 0n,
    after: string | null = null;
  const prefix = invoice.periodStart + ":";
  const receiptId = "inv_" + Date.parse(invoice.periodStart);
  for (;;) {
    const rows: { key: string; value: number }[] = yield* scan(CHARGES, prefix, after, 128);
    for (const row of rows) {
      const id = row.key.slice(prefix.length);
      const charge = BigInt(row.value) * 100n;
      total += charge;
      const a = yield* get<Allowance>("allowance", id);
      if (a?.billingModel !== "postpaid" || a.asset !== currency || a.status === "closed")
        throw new Error("Allowance unavailable for invoicing");
      const next = amount(a.billedAmount) + charge;
      if (next > amount(a.chargedAmount)) throw new Error("Billed amount exceeds charges");
      a.billedAmount = decimal(next);
      a.receiptUrl = url;
      yield* put("allowance", id, a);
    }
    if (rows.length < 128) break;
    after = rows.at(-1)?.key ?? null;
  }
  if (total === 0n) return;
  if (total > BigInt(invoice.usageMicros) * 100n)
    throw new Error("Standing charge exceeds invoice");
  const value = decimal(total);
  const ordered = (999999999999999 - Date.parse(at)).toString().padStart(15, "0");
  yield* put("settlement_billed", at + ":" + receiptId, {
    asset: currency,
    issuedAt: at,
    amount: value,
  });
  yield* put("settlement_receipt", ordered + ":" + receiptId, {
    id: receiptId,
    kind: "invoice",
    issuedAt: at,
    asset: currency,
    subtotal: value,
    taxAmount: "0",
    total: value,
    url,
  });
}
