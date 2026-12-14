import { Problem, invalid, notFound } from "../core/problem.ts";
import { amount, decimal } from "../settlement/money.ts";
import { get, put, scan, type Transaction } from "../storage/transaction.ts";
import { atoms } from "./fraction.ts";
import type { CollectionItem } from "./collection.ts";
import type { Period, Invoice } from "./ledger.ts";
import { validCardStatement, type CardAdjustment } from "./card-settlement.ts";

export type ThresholdStatement = {
  cardAdjustment?: CardAdjustment;
  start: string;
  end: string;
  baseMicros: number;
  managementAmount: string;
  runtimeAmount: string;
  total: string;
  paymentCount: number;
};
export type StatementPayment = {
  sequence: number;
  kind: CollectionItem["kind"];
  settledAt: string;
  amount: string;
  appliedAmount: string;
  component: "base" | "usage";
};
type Index = { count: number; applied: string };

const INDEX = "billing-threshold-statement-index-v1";
const PAYMENTS = "billing-threshold-statement-payments-v1";
const STATEMENTS = "billing-threshold-statements-v1";
const RECENT = "billing-threshold-statements-recent-v1";
function conflict(): never {
  throw new Problem(409, "billing-conflict");
}
function key(start: string, position: number): string {
  return `${start}:${String(position).padStart(16, "0")}`;
}
function recentKey(start: string): string {
  return String(Number.MAX_SAFE_INTEGER - Date.parse(start)).padStart(16, "0");
}
function utc(value: string): boolean {
  return Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

// Apply with the paid attempt. Earlier periods without a base index remain
// unindexed; partial history must not be represented as a complete statement.
export function* indexStatementPayment(
  start: string,
  item: CollectionItem,
  component: "base" | "usage",
  applied: bigint,
): Transaction<void> {
  if (applied <= 0n || !utc(start) || item.status !== "paid" || !item.settledAt) conflict();
  const prior = yield* get<Index>(INDEX, start);
  if (!prior && component === "usage") return;
  if ((component === "base") !== (prior === null)) conflict();
  const count = prior?.count ?? 0;
  const payment: StatementPayment = {
    sequence: item.sequence,
    kind: item.kind,
    settledAt: item.settledAt,
    amount: item.amount,
    appliedAmount: decimal(applied),
    component,
  };
  if (applied > amount(payment.amount) || (yield* get(PAYMENTS, key(start, count)))) conflict();
  yield* put(PAYMENTS, key(start, count), payment);
  yield* put(INDEX, start, {
    count: count + 1,
    applied: decimal(amount(prior?.applied ?? "0") + applied),
  } satisfies Index);
}

export function* sealThresholdStatement(period: Period, invoice: Invoice): Transaction<void> {
  if (!period.closed || period.collectionMode !== "threshold-v1") conflict();
  const index = yield* get<Index>(INDEX, period.start);
  if (!index) {
    if (invoice.cardAdjustment) conflict();
    return;
  }
  const baseMicros = period.baseChargeMicros ?? 0;
  const management = atoms(
    period.byService.management.usageMicros,
    period.byService.management.usageSubmicros,
  );
  const runtime = atoms(
    period.byService.runtime.usageMicros,
    period.byService.runtime.usageSubmicros,
  );
  const total = atoms(invoice.totalMicros, invoice.totalSubmicros);
  if (
    !baseMicros ||
    !validCardStatement(invoice, baseMicros, management + runtime, total) ||
    !Number.isSafeInteger(index.count) ||
    index.count < 1 ||
    amount(index.applied) !== total ||
    (yield* get(STATEMENTS, period.start)) ||
    (yield* get(RECENT, recentKey(period.start)))
  )
    conflict();
  const statement: ThresholdStatement = {
    ...(invoice.cardAdjustment ? { cardAdjustment: invoice.cardAdjustment } : {}),
    start: period.start,
    end: period.end,
    baseMicros,
    managementAmount: decimal(management),
    runtimeAmount: decimal(runtime),
    total: decimal(total),
    paymentCount: index.count,
  };
  yield* put(STATEMENTS, period.start, statement);
  yield* put(RECENT, recentKey(period.start), period.start);
}

export function* recentThresholdStatements(): Transaction<ThresholdStatement[]> {
  const rows = yield* scan<string>(RECENT, "", null, 6);
  const statements: ThresholdStatement[] = [];
  for (const row of rows) {
    if (!utc(row.value) || row.key !== recentKey(row.value)) conflict();
    const statement = yield* get<ThresholdStatement>(STATEMENTS, row.value);
    if (!statement || statement.start !== row.value) conflict();
    statements.push(statement);
  }
  return statements;
}

export function* thresholdStatementPage(
  startMs: number,
  after: number,
): Transaction<{
  statement: ThresholdStatement;
  after: number;
  nextAfter: number | null;
  payments: StatementPayment[];
}> {
  if (
    !Number.isSafeInteger(startMs) ||
    startMs < 0 ||
    startMs > 8_640_000_000_000_000 ||
    !Number.isSafeInteger(after) ||
    after < 0
  )
    invalid();
  const start = new Date(startMs).toISOString();
  const statement = yield* get<ThresholdStatement>(STATEMENTS, start);
  if (!statement) notFound();
  if (after > statement.paymentCount) invalid();
  const rows = yield* scan<StatementPayment>(
    PAYMENTS,
    `${start}:`,
    after === 0 ? null : key(start, after - 1),
    20,
  );
  if (
    rows.length !== Math.min(20, statement.paymentCount - after) ||
    rows.some((row, i) => row.key !== key(start, after + i))
  )
    conflict();
  const next = after + rows.length;
  return {
    statement,
    after,
    nextAfter: next < statement.paymentCount ? next : null,
    payments: rows.map((row) => row.value),
  };
}
