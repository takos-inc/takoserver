import { object } from "../core/json.ts";
import { Problem } from "../core/problem.ts";
import { get, put, remove, scan, type Transaction } from "../storage/transaction.ts";
import type { Invoice, Period } from "./ledger.ts";

const CASH = "wallet-funding-history-v1";
const MONTHS = "wallet-statements-v1";
const DUE = "wallet-statements-due-v1";
const LIMIT = 6;
type Funding = { kind: "deposit" | "reversal"; postedAt: string | null; amountMicros: number };
type Statement = {
  start: string;
  end: string;
  baseMicros: number;
  managementMicros: number;
  runtimeMicros: number;
  releasedMicros: number;
  totalMicros: number;
};
export type WalletHistory = { statements: Statement[]; funding: Funding[] };
type Due = { at: string; start: string; end: string };

function instant(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length === 24 &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}
function money(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function exact(value: Record<string, unknown>, keys: readonly string[]) {
  return keys.length === Object.keys(value).length && keys.every((k) => Object.hasOwn(value, k));
}
function cash(value: unknown): value is Funding {
  return (
    object(value) &&
    exact(value, ["kind", "postedAt", "amountMicros"]) &&
    (value.kind === "deposit" || value.kind === "reversal") &&
    (value.postedAt === null || instant(value.postedAt)) &&
    money(value.amountMicros) &&
    value.amountMicros > 0 &&
    value.amountMicros % 1_000_000 === 0
  );
}
function statement(value: unknown): value is Statement {
  return (
    object(value) &&
    exact(value, [
      "start",
      "end",
      "baseMicros",
      "managementMicros",
      "runtimeMicros",
      "releasedMicros",
      "totalMicros",
    ]) &&
    instant(value.start) &&
    instant(value.end) &&
    Date.parse(value.end) - Date.parse(value.start) >= 28 * 86_400_000 &&
    Date.parse(value.end) - Date.parse(value.start) <= 31 * 86_400_000 &&
    money(value.baseMicros) &&
    value.baseMicros > 0 &&
    value.baseMicros % 1_000_000 === 0 &&
    money(value.managementMicros) &&
    money(value.runtimeMicros) &&
    money(value.releasedMicros) &&
    money(value.totalMicros) &&
    value.totalMicros === value.baseMicros + value.managementMicros + value.runtimeMicros
  );
}
export function validWalletHistory(value: unknown, asOf?: string): value is WalletHistory {
  if (
    !object(value) ||
    (asOf !== undefined && !instant(asOf)) ||
    !exact(value, ["statements", "funding"]) ||
    !Array.isArray(value.statements) ||
    value.statements.length > LIMIT ||
    !Array.isArray(value.funding) ||
    value.funding.length > LIMIT ||
    !value.funding.every(
      (row) => cash(row) && (asOf === undefined || row.postedAt === null || row.postedAt <= asOf),
    )
  )
    return false;
  let previous: string | undefined;
  for (const row of value.statements) {
    if (
      !statement(row) ||
      (previous && row.end > previous) ||
      (asOf !== undefined && row.end > asOf)
    )
      return false;
    previous = row.start;
  }
  return true;
}
function conflict(): never {
  throw new Problem(409, "wallet-history-conflict");
}
function descending(n: number) {
  if (!money(n)) conflict();
  return String(Number.MAX_SAFE_INTEGER - n).padStart(16, "0");
}
export function* recordFunding(sequence: number, value: Funding): Transaction<void> {
  const key = descending(sequence);
  if (!cash(value) || sequence === 0 || (yield* get(CASH, key))) conflict();
  yield* put(CASH, key, value);
}
export function* walletHistory(): Transaction<WalletHistory> {
  const history = {
    statements: (yield* scan<Statement>(MONTHS, "", null, LIMIT)).map((r) => r.value),
    funding: (yield* scan<Funding>(CASH, "", null, LIMIT)).map((r) => r.value),
  };
  if (!validWalletHistory(history)) conflict();
  return history;
}
function dueKey(at: string, start: string) {
  return at + ":" + start;
}
export function* scheduleStatement(p: Period, at = p.end): Transaction<void> {
  if (
    !instant(at) ||
    !instant(p.start) ||
    !instant(p.end) ||
    at < p.end ||
    p.end <= p.start ||
    p.closed
  )
    conflict();
  if (p.statementDue) yield* remove(DUE, dueKey(p.statementDue, p.start));
  p.statementDue = at;
  yield* put(DUE, dueKey(at, p.start), { at, start: p.start, end: p.end } satisfies Due);
}
export function* nextStatement(): Transaction<Due | null> {
  const [row] = yield* scan<Due>(DUE, "", null, 1);
  if (!row) return null;
  const d = row.value;
  if (
    !instant(d.at) ||
    !instant(d.end) ||
    !instant(d.start) ||
    d.start >= d.end ||
    d.at < d.end ||
    row.key !== dueKey(d.at, d.start)
  )
    conflict();
  return d;
}
export function* issueWalletStatement(p: Period, invoice: Invoice): Transaction<void> {
  const value: Statement = {
    start: p.start,
    end: p.end,
    baseMicros: p.baseChargeMicros ?? 0,
    managementMicros: p.byService.management.usageMicros,
    runtimeMicros: p.byService.runtime.usageMicros,
    releasedMicros: p.releasedMicros ?? 0,
    totalMicros: invoice.totalMicros,
  };
  const key = descending(Date.parse(p.start));
  if (
    !p.closed ||
    invoice.currency !== "JPY" ||
    invoice.payment !== "paid" ||
    !statement(value) ||
    (yield* get(MONTHS, key))
  )
    conflict();
  yield* put(MONTHS, key, value);
  if (p.statementDue) yield* remove(DUE, dueKey(p.statementDue, p.start));
  delete p.statementDue;
}
