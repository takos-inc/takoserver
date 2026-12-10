import {
  type JsonObject,
  type JsonValue,
  type Row,
  type Sql,
  SqlError,
  type SqlParam,
  type SqlStatement,
} from "../ports.ts";
import { EDGE_FORM_URLS } from "./edge-catalog.ts";
import {
  addDecimal,
  formatDecimalAmount,
  MAX_ALLOWANCE_SCALED,
  parseAllowanceAmount,
  parseDecimalAmount,
  subDecimal,
} from "./money.ts";
import {
  allowanceExhausted,
  allowanceStateConflict,
  dependencyConflict,
  forbidden,
  generationMismatch,
  idempotencyConflict,
  invalidRequest,
  invalidSpec,
  nameConflict,
  notFound,
  referenceNotFound,
  resourceBusy,
  temporarilyUnavailable,
} from "./problem.ts";
import { checkResourceSpecSize, maxResourceJsonBytes } from "./resource-size.ts";
import { appendInvoiceBound, summaryBoundFailure } from "./summary-bounds.ts";
import type {
  Allowance,
  AllowanceSettlement,
  BillingSummary,
  LoginSession,
  NextAction,
  Offering,
  OfferingRef,
  Operation,
  OperationSettlement,
  Page,
  PaymentMethodSupport,
  ReceiptSummary,
  Resource,
  ResourceSettlement,
  UsageRecord,
} from "./types.ts";
import {
  decodeCursor,
  encodeCursor,
  isWithinYear9999,
  ownGet,
  parseTimestampMs,
  timingSafeEqualStr,
} from "./validation.ts";

const CURSOR_LIFETIME_MS = 60 * 60 * 1000;

export type RefSet = "confirmed" | "pending" | "unresolved";
type PrivateInputs = Readonly<Record<string, string>>;
type Effect = "none" | "partial" | "unknown";
export interface StoredResource {
  resource: Resource;
  backendId: string;
  targetKey: string;
  busyOperation: string | null;
  deletedAt: string | null;
  settlement?: ResourceSettlement;
}
export interface BillingBinding {
  offering: OfferingRef;
  pricing: Offering["pricing"];
  allowanceId: string | null;
  asset: string;
  exitGraceSeconds: number;
  /** Positive metered prices require headroom after the action hold. */
  requiresMeteredHeadroom?: boolean;
}
export interface BindingSegment extends BillingBinding {
  start: string;
  end: string | null;
}
export interface StoredResourceBilling {
  resourceUid: string;
  principal: string;
  offering: OfferingRef;
  pricing: Offering["pricing"];
  allowanceId: string | null;
  exitDeadline: string | null;
  paused: boolean;
  /** Half-open historical bindings followed by the current open segment. */
  bindingSegments: readonly BindingSegment[];
  updatedAt: string;
}
export interface RequestFingerprint {
  method: string;
  routePath: string;
  queryCanonical: string;
  expectedGeneration: string | null;
  bodyFingerprint: string;
  privateInputsHmac: string;
}
export interface IdempotencyRecord extends RequestFingerprint {
  principal: string;
  key: string;
  responseKind:
    | "operation"
    | "no_content"
    | "allowance"
    | "allowance_funding"
    | "allowance_close"
    | "resource_billing";
  targetId: string;
  statusCode: number;
  response: JsonValue;
  createdAtMs: number;
  retainUntilMs: number;
}
interface ResourceAction {
  principal: string;
  uid: string;
  operationId: string;
  backendKey?: string;
  nowIso: string;
  retainUntilMs: number;
  idempotency: IdempotencyRecord;
}
interface Provisioning {
  spec: JsonObject;
  targetUids?: readonly string[];
  privateInputs?: PrivateInputs;
  hold?: { amount: string; componentId: string };
}
export interface CreateResourceQuota {
  readonly maxTotalResourcesPerPrincipal?: number;
  readonly maxFormResourcesPerPrincipal?: number;
}
export interface CreateResourceInput extends ResourceAction, Provisioning {
  form: string;
  name: string;
  backendId: string;
  targetKey: string;
  clientReference?: string | null;
  billing?: BillingBinding;
  quota?: CreateResourceQuota;
}
export interface DeleteResourceInput extends ResourceAction {
  expectedGeneration?: number;
}
export interface UpdateResourceInput extends DeleteResourceInput, Provisioning {}
interface Completion {
  opId: string;
  leaseToken: string;
  nowIso: string;
  nowMs: number;
  replayWindowMs: number;
}
export type OperationSuccess = Completion &
  (
    | { observed: JsonObject; output: JsonObject }
    | { observed?: never; output?: never } // Delete has no resulting observation.
  );
export interface OperationFailure extends Completion {
  /** Timeout is terminal without target evidence only before the dispatch fence. */
  requiresUndispatched?: boolean;
  /** Keep an unconfirmed Resource's accepted inputs available for repair. */
  preserveUnconfirmedInputs?: boolean;
  /** Expiry timestamp preserved on unconfirmed staged inputs when kept for repair. */
  stagedExpiresAtMs?: number;
  effect: Effect;
  nextPhase: "idle" | "error";
  errorCode: string;
  errorMessage: string;
  observed?: JsonObject;
  output?: JsonObject;
}
interface Paging {
  principal: string;
  limit: number;
  cursor?: string;
  nowMs: number;
}
interface Filter {
  name: string;
  column: string;
  value: string | undefined;
  op?: ">=" | "<";
}
export type ReceiptInput = ReceiptSummary & { taxMode: Offering["taxMode"] };
interface FundingInput {
  principal: string;
  allowanceId: string;
  attemptId: string;
  amount: string;
  nowIso: string;
  retainUntilMs: number;
  nextAction?: NextAction | null;
}
export interface OpenAllowanceInput extends FundingInput {
  unpublished?: boolean;
  method: string;
  asset: string;
  billingModel: Allowance["billingModel"];
  status: "pending" | "succeeded";
  windowSeconds?: number | null;
  clientReference?: string | null;
  refundPolicy?: PaymentMethodSupport["refundPolicy"];
  receipt?: ReceiptInput;
  idempotency: IdempotencyRecord;
}
interface MethodLimits {
  maxAmount?: string;
  maxWindowSeconds?: number | null;
}
export interface TopUpInput extends FundingInput, MethodLimits {
  extendSeconds?: number;
  idempotency?: IdempotencyRecord;
}
interface FundingCompletion {
  principal: string;
  allowanceId: string;
  attemptId: string;
  nowIso: string;
  replayWindowMs: number;
}
interface CloseSettlement {
  settlement: AllowanceSettlement;
  receipt?: ReceiptInput;
  replayWindowMs: number;
  taxMode?: ReceiptInput["taxMode"];
}
type MeterReading = Pick<MeteredUsageInput, "principal" | "resourceUid" | "dedupeKey">;
export interface MeteredUsageInput {
  principal: string;
  id: string;
  dedupeKey: string;
  allowanceId: string;
  resourceUid: string;
  offering: OfferingRef;
  componentId: string;
  asset: string;
  meter: string;
  quantity: string;
  amount: string;
  periodStart: string;
  periodEnd: string;
  recordedAt: string;
  tariff?: { unitPrice: string; unitQuantity: string; billingPrecision: number };
}
export interface PendingLoginInput {
  id: string;
  clientName: string;
  userCode: string;
  pollSecretHash: string;
  expiresAtMs: number;
  createdAt: string;
}
export interface LoginApproval {
  principal: string;
  actor: string | null;
  label: string | null;
  sessionId: string;
  tokenHash: string;
  issuedTokenSealed: string;
  sessionCreatedAt: string;
  sessionExpiresAt: string | null;
  nowIso: string;
}
export interface DirectLoginSessionInput {
  principal: string;
  actor: string | null;
  label: string | null;
  clientName: string;
  sessionId: string;
  tokenHash: string;
  sessionCreatedAt: string;
  sessionExpiresAt: string | null;
}
export interface StoreOptions {
  sql: Sql;
  cursorKey: Uint8Array;
  privateInputsSealKey?: Uint8Array;
  /** Used for a lease renewal that does not supply a progress timestamp. */
  nowMs?: () => number;
  /** Real-clock Hosts also fence leases against SQLite/D1 time. */
  useDbClock?: boolean;
}

const DB_NOW_MS =
  "(CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER))";

function stmt(sql: string, ...params: SqlParam[]): SqlStatement {
  if (params.length > 90) throw new RangeError("Store statement exceeds the bind limit");
  return { sql, params };
}
function str<T extends string = string>(row: Row, key: string): T {
  const value = ownGet(row, key);
  if (typeof value !== "string") throw new TypeError(`Invalid stored text column ${key}`);
  return value as T;
}
function nullable<T extends string = string>(row: Row, key: string): T | null {
  return ownGet(row, key) === null ? null : str<T>(row, key);
}
function num(row: Row, key: string): number {
  const value = ownGet(row, key);
  if (typeof value !== "number" || !Number.isSafeInteger(value))
    throw new TypeError(`Invalid stored integer column ${key}`);
  return value;
}
function json<T>(row: Row, key: string): T {
  return JSON.parse(str(row, key));
}
function optionalJson<T>(row: Row, key: string): T | null {
  return ownGet(row, key) === null ? null : json<T>(row, key);
}
function iso(value: string): string {
  const ms = parseTimestampMs(value);
  if (ms === null) throw invalidRequest();
  return new Date(ms).toISOString();
}
function afterSeconds(start: string, seconds: number): string {
  const ms = Date.parse(start) + seconds * 1000;
  if (!isWithinYear9999(ms)) throw invalidSpec();
  return new Date(ms).toISOString();
}
function scaled(row: Row, key: string): bigint {
  return BigInt(str(row, key));
}
function balance(row: Row) {
  const max = scaled(row, "max_amount_scaled"),
    spent = scaled(row, "spent_amount_scaled"),
    held = scaled(row, "held_amount_scaled");
  return {
    max,
    spent,
    held,
    available: subDecimal(subDecimal(max, spent), held),
    unbilled: scaled(row, "unbilled_amount_scaled"),
  };
}

// D1 has no interactive transaction. Recheck the rows used for a decision inside
// the write batch, before its first mutation. SQLite's lazy CASE raises integer
// overflow only for a stale read, rolling the entire batch back on both adapters.
class Mutation {
  readonly checks: SqlStatement[] = [];
  readonly writes: SqlStatement[] = [];
  constructor(private sql: Sql) {}
  async one(query: string, ...params: SqlParam[]): Promise<Row | null> {
    const row = (await this.sql.query(query, params))[0] ?? null;
    const fields = Object.entries(row ?? {});
    const match = fields
      .map(([col]) => `snapshot."${col.replaceAll('"', '""')}" IS ?`)
      .join(" AND ");
    const predicate = `${row ? "" : "NOT "}EXISTS (SELECT 1 FROM (${query}) snapshot${match ? ` WHERE ${match}` : ""})`;
    this.checks.push(
      stmt(
        `SELECT CASE WHEN ${predicate} THEN 1 ELSE abs(-9223372036854775808) END AS snapshot_valid`,
        ...params,
        ...fields.map(([, v]) => v as SqlParam),
      ),
    );
    return row;
  }
  add(query: string, ...params: SqlParam[]) {
    this.writes.push(stmt(query, ...params));
  }
}
function constraint(error: unknown, columns: string) {
  return (
    error instanceof SqlError && error.code === "constraint" && error.message.includes(columns)
  );
}

export const resourceSelect = `SELECT r.*, b.offering_id, b.offering_revision, b.allowance_id, b.exit_deadline, b.paused, b.binding_segments_json
  FROM tf_v1_resources r LEFT JOIN tf_v1_resource_billing b ON b.resource_uid = r.uid AND b.principal = r.principal`;
function offering(row: Row): OfferingRef {
  return { id: str(row, "offering_id"), revision: str(row, "offering_revision") };
}
export function projectResource(row: Row, exitGraceSeconds?: number): StoredResource {
  const history = optionalJson<BindingSegment[]>(row, "binding_segments_json");
  const grace = exitGraceSeconds ?? history?.at(-1)?.exitGraceSeconds;
  const settlement =
    grace === undefined || !row.offering_id
      ? undefined
      : {
          offering: offering(row),
          allowanceId: nullable(row, "allowance_id"),
          exitGraceSeconds: grace,
          exitDeadline: nullable(row, "exit_deadline"),
          paused: row.paused === 1,
        };
  const resource: Resource = {
    uid: str(row, "uid"),
    form: str(row, "form_url"),
    name: str(row, "name"),
    clientReference: nullable(row, "client_reference"),
    generation: num(row, "generation"),
    confirmed:
      row.confirmed_generation === null
        ? null
        : {
            generation: num(row, "confirmed_generation"),
            spec: json(row, "confirmed_spec_json"),
          },
    observedAt: nullable(row, "observed_at"),
    phase: str(row, "phase"),
    spec: json(row, "spec_json"),
    observed: json(row, "observed_json"),
    output: json(row, "output_json"),
    lastOperation: str(row, "last_operation"),
    lastError:
      row.last_error_code === null
        ? null
        : {
            code: str(row, "last_error_code"),
            message: str(row, "last_error_message"),
            action: str(row, "last_error_action"),
            effect: str(row, "last_error_effect"),
            at: str(row, "last_error_at"),
          },
    createdAt: str(row, "created_at"),
    ...(settlement && { settlement }),
  };
  return {
    resource,
    backendId: str(row, "backend_id"),
    targetKey: str(row, "target_key"),
    busyOperation: nullable(row, "busy_operation"),
    deletedAt: nullable(row, "deleted_at"),
    ...(settlement && { settlement }),
  };
}
type StoredHold = OperationSettlement & { componentId: string };
export function projectOperation(row: Row): Operation {
  const hold = optionalJson<StoredHold>(row, "settlement_json");
  const base = {
    id: str(row, "id"),
    resourceUid: str(row, "resource_uid"),
    action: str<Operation["action"]>(row, "action"),
    generation: num(row, "generation"),
    createdAt: str(row, "created_at"),
    updatedAt: str(row, "updated_at"),
    ...(hold && {
      settlement: {
        allowanceId: hold.allowanceId,
        holdAmount: hold.holdAmount,
        status: hold.status,
      },
    }),
  };
  if (row.status === "succeeded")
    return { ...base, status: "succeeded", effect: "complete", reconciling: false };
  const error =
    row.error_code === null
      ? undefined
      : { code: str(row, "error_code"), message: str(row, "error_message") };
  if (row.status === "failed" && error)
    return { ...base, status: "failed", effect: str(row, "effect"), reconciling: false, error };
  return {
    ...base,
    status: "pending",
    ...(error && { error }),
    ...(row.reconciling === 1
      ? ({ reconciling: true, effect: "unknown" } as const)
      : ({ reconciling: false, effect: str<"none" | "partial">(row, "effect") } as const)),
  };
}
function projectAllowance(row: Row): Allowance {
  const b = balance(row);
  return {
    id: str(row, "id"),
    asset: str(row, "asset"),
    method: str(row, "method"),
    billingModel: str(row, "billing_model"),
    clientReference: nullable(row, "client_reference"),
    status: str(row, "state"),
    maxAmount: formatDecimalAmount(b.max),
    chargedAmount: formatDecimalAmount(b.spent),
    heldAmount: formatDecimalAmount(b.held),
    availableAmount: formatDecimalAmount(b.available),
    billedAmount: formatDecimalAmount(subDecimal(b.spent, b.unbilled)),
    windowSeconds: row.window_seconds === null ? null : num(row, "window_seconds"),
    windowStartedAt: nullable(row, "window_started_at"),
    windowExpiresAt: nullable(row, "expires_at"),
    stoppedAt: nullable(row, "stopped_at"),
    nextAction: optionalJson(row, "next_action_json"),
    receiptUrl: nullable(row, "receipt_url"),
    failureMessage: nullable(row, "failure_message"),
    settlement: optionalJson(row, "settlement_json"),
    createdAt: str(row, "created_at"),
  };
}
function projectBilling(row: Row): StoredResourceBilling {
  return {
    resourceUid: str(row, "resource_uid"),
    principal: str(row, "principal"),
    offering: offering(row),
    pricing: str(row, "pricing"),
    allowanceId: nullable(row, "allowance_id"),
    exitDeadline: nullable(row, "exit_deadline"),
    paused: row.paused === 1,
    bindingSegments: json(row, "binding_segments_json"),
    updatedAt: str(row, "updated_at"),
  };
}
function projectSession(row: Row, current: boolean): LoginSession {
  return {
    id: str(row, "id"),
    principal: str(row, "principal"),
    actor: nullable(row, "actor"),
    label: nullable(row, "label"),
    clientName: str(row, "client_name"),
    createdAt: str(row, "created_at"),
    lastUsedAt: nullable(row, "last_used_at"),
    expiresAt: nullable(row, "expires_at"),
    current,
  };
}
function projectUsage(row: Row): UsageRecord {
  const base = {
    id: str(row, "id"),
    allowanceId: str(row, "allowance_id"),
    resourceUid: str(row, "resource_uid"),
    offering: offering(row),
    componentId: str(row, "component_id"),
    asset: str(row, "asset"),
    amount: formatDecimalAmount(scaled(row, "amount_scaled")),
    recordedAt: str(row, "created_at"),
  };
  return row.kind === "operation"
    ? {
        ...base,
        kind: "action",
        operationId: str(row, "operation_id"),
        meter: null,
        quantity: null,
        periodStart: null,
        periodEnd: null,
      }
    : {
        ...base,
        kind: "metered",
        operationId: null,
        meter: str(row, "meter"),
        quantity: str(row, "quantity"),
        periodStart: str(row, "period_start"),
        periodEnd: str(row, "period_end"),
      };
}
// Return one exact subtotal per asset per block of 65,536 rowids. A block's
// sum of 12-digit limbs always fits SQLite INTEGER. CAST to TEXT before D1
// transports it to JavaScript, where even one limb sum can exceed 2^53.
function groupedSpend(query: string, ...params: SqlParam[]) {
  const padded = "substr('0000000000000000000000000000000000' || amount_scaled,-34)";
  return stmt(
    `SELECT asset,
    CAST(sum(CAST(substr(${padded},1,10) AS INTEGER)) AS TEXT) AS high,
    CAST(sum(CAST(substr(${padded},11,12) AS INTEGER)) AS TEXT) AS middle,
    CAST(sum(CAST(substr(${padded},23,12) AS INTEGER)) AS TEXT) AS low
    FROM (${query}) GROUP BY asset,(ledger_row >> 16)`,
    ...params,
  );
}
function groupedAmount(row: Row) {
  const base = 10n ** 12n;
  return (scaled(row, "high") * base + scaled(row, "middle")) * base + scaled(row, "low");
}
function projectReceipt(row: Row): ReceiptSummary {
  return {
    id: str(row, "id"),
    kind: str(row, "kind"),
    asset: str(row, "asset"),
    issuedAt: str(row, "issued_at"),
    subtotal: formatDecimalAmount(scaled(row, "subtotal_scaled")),
    taxAmount: formatDecimalAmount(scaled(row, "tax_scaled")),
    total: formatDecimalAmount(scaled(row, "total_scaled")),
    url: nullable(row, "receipt_url"),
  };
}
function projectReplay(row: Row): IdempotencyRecord {
  return {
    principal: str(row, "principal"),
    key: str(row, "key"),
    method: str(row, "method"),
    routePath: str(row, "route_path"),
    queryCanonical: str(row, "query_canonical"),
    expectedGeneration: nullable(row, "expected_generation"),
    bodyFingerprint: str(row, "body_fingerprint"),
    privateInputsHmac: str(row, "private_inputs_hmac"),
    responseKind: str(row, "response_kind"),
    targetId: str(row, "target_id"),
    statusCode: num(row, "status_code"),
    response: optionalJson(row, "response_json"),
    createdAtMs: num(row, "created_at_ms"),
    retainUntilMs: num(row, "retain_until_ms"),
  };
}

export const inFlight = `((response_kind = 'operation' AND EXISTS (SELECT 1 FROM tf_v1_operations o WHERE o.principal=i.principal AND o.id=i.target_id AND o.status='pending'))
  OR (response_kind='allowance' AND EXISTS (SELECT 1 FROM tf_v1_allowance_fundings f WHERE f.principal=i.principal AND f.allowance_id=i.target_id AND f.kind='open' AND f.status='pending'))
  OR (response_kind='allowance_funding' AND EXISTS (SELECT 1 FROM tf_v1_allowance_fundings f WHERE f.principal=i.principal AND f.attempt_id=i.target_id AND f.status='pending'))
  OR (response_kind='allowance_close' AND EXISTS (SELECT 1 FROM tf_v1_allowances a WHERE a.principal=i.principal AND a.id=i.target_id AND a.state='closing')))`;
function register(
  tx: Mutation,
  record: IdempotencyRecord,
  principal: string,
  kind: IdempotencyRecord["responseKind"],
  target: string,
  statusCode = record.statusCode,
) {
  if (record.principal !== principal || record.responseKind !== kind || record.targetId !== target)
    throw invalidRequest();
  // Remove an expired registration before changing its target's lifecycle state.
  tx.writes.unshift(
    stmt(
      `DELETE FROM tf_v1_idempotency AS i WHERE principal=? AND key=? AND retain_until_ms<=? AND NOT ${inFlight}`,
      principal,
      record.key,
      record.createdAtMs,
    ),
  );
  tx.add(
    `INSERT INTO tf_v1_idempotency (principal,key,method,route_path,query_canonical,expected_generation,body_fingerprint,private_inputs_hmac,response_kind,target_id,status_code,response_json,created_at_ms,retain_until_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    principal,
    record.key,
    record.method,
    record.routePath,
    record.queryCanonical,
    record.expectedGeneration,
    record.bodyFingerprint,
    record.privateInputsHmac,
    kind,
    target,
    statusCode,
    record.response === null ? null : JSON.stringify(record.response),
    record.createdAtMs,
    record.retainUntilMs,
  );
}
function completeReplay(
  tx: Mutation,
  principal: string,
  kind: IdempotencyRecord["responseKind"],
  target: string,
  status: number,
  until: number,
  response: JsonValue = null,
) {
  tx.add(
    `UPDATE tf_v1_idempotency SET retain_until_ms=max(retain_until_ms,?),status_code=?,response_json=? WHERE principal=? AND response_kind=? AND target_id=?`,
    until,
    status,
    response === null ? null : JSON.stringify(response),
    principal,
    kind,
    target,
  );
}
const cycleQuery = `WITH RECURSIVE reachable(uid) AS (
  SELECT value FROM json_each(?) UNION SELECT e.target_uid FROM tf_v1_resource_references e
  JOIN reachable ON reachable.uid=e.source_uid JOIN tf_v1_resources r ON r.uid=e.source_uid
  WHERE e.principal=? AND r.deleted_at IS NULL)
  SELECT 1 AS found FROM reachable WHERE uid=? LIMIT 1`;
const inbound = `FROM tf_v1_resource_references e JOIN tf_v1_resources r ON r.uid=e.source_uid
 WHERE e.principal=? AND e.target_uid=? AND e.source_uid<>e.target_uid AND r.deleted_at IS NULL`;

export class TakoformV1Store {
  private readonly sql: Sql;
  private readonly cursorKey: Uint8Array;
  private sealKey: Promise<CryptoKey> | undefined;
  private readonly nowMs: () => number;
  private readonly useDbClock: boolean | undefined;
  private readonly leaseNowSql: string;
  constructor(options: StoreOptions) {
    this.sql = options.sql;
    this.nowMs = options.nowMs ?? Date.now;
    this.useDbClock = options.useDbClock;
    this.leaseNowSql = options.useDbClock ? `max(?, ${DB_NOW_MS})` : "?";
    this.cursorKey = new Uint8Array(options.cursorKey);
    if (!this.cursorKey.length) throw new TypeError("Empty cursor key");
    if (options.privateInputsSealKey) {
      if (options.privateInputsSealKey.length !== 32)
        throw new TypeError("Private inputs require an AES-256 key");
      this.sealKey = crypto.subtle.importKey(
        "raw",
        new Uint8Array(options.privateInputsSealKey),
        { name: "AES-GCM" },
        false,
        ["encrypt", "decrypt"],
      );
    }
  }
  withDefaultDbClock(useDbClock: boolean): TakoformV1Store {
    if (!useDbClock || this.useDbClock !== undefined) return this;
    const store = new TakoformV1Store({
      sql: this.sql,
      cursorKey: this.cursorKey,
      nowMs: this.nowMs,
      useDbClock,
    });
    store.sealKey = this.sealKey;
    return store;
  }
  private async atomic<T>(plan: (tx: Mutation) => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 12; attempt++) {
      const tx = new Mutation(this.sql);
      const result = await plan(tx);
      if (!tx.writes.length) return result;
      try {
        await this.sql.batch([...tx.checks, ...tx.writes]);
        return result;
      } catch (error) {
        if (summaryBoundFailure(error)) throw invalidSpec();
        if (error instanceof SqlError && /integer overflow/i.test(error.message)) continue;
        if (constraint(error, "tf_v1_idempotency.principal, tf_v1_idempotency.key"))
          throw idempotencyConflict();
        if (constraint(error, "tf_v1_resources.principal, tf_v1_resources.name"))
          throw nameConflict();
        if (constraint(error, "tf_v1_operations.resource_uid")) throw resourceBusy();
        if (constraint(error, "tf_v1_allowance_fundings.allowance_id"))
          throw allowanceStateConflict();
        throw error;
      }
    }
    throw temporarilyUnavailable();
  }
  // A concurrent registration takes precedence over mutable admission checks.
  // The engine re-reads the winning record under the caller's current authority.
  private admitting<T>(record: IdempotencyRecord | undefined, plan: (tx: Mutation) => Promise<T>) {
    return this.atomic(async (tx) => {
      if (
        record &&
        (await tx.one(
          `SELECT 1 AS registered FROM tf_v1_idempotency i
        WHERE principal=? AND key=? AND (retain_until_ms>? OR ${inFlight})`,
          record.principal,
          record.key,
          record.createdAtMs,
        ))
      )
        throw idempotencyConflict();
      return plan(tx);
    });
  }
  private async first(query: string, ...params: SqlParam[]) {
    return (await this.sql.query(query, params))[0] ?? null;
  }
  private async page<T>(
    p: Paging,
    route: string,
    select: string,
    columns: readonly string[],
    descending: boolean,
    filters: Filter[],
    project: (row: Row) => T,
    extra = stmt("1"),
  ): Promise<Page<T>> {
    if (!Number.isSafeInteger(p.limit) || p.limit < 1 || p.limit >= Number.MAX_SAFE_INTEGER)
      throw invalidRequest();
    const where = ["principal=?", extra.sql];
    const params: SqlParam[] = [p.principal, ...(extra.params ?? [])];
    const normalizedFilters: Record<string, JsonValue> = Object.create(null);
    for (const { column, value, name, op } of filters)
      if (value !== undefined) {
        where.push(`${column} ${op ?? "="} ?`);
        params.push(value);
        Object.defineProperty(normalizedFilters, name, { value, enumerable: true });
      }
    const keys = columns.map((c) => `${c} COLLATE BINARY`);
    const direction = descending ? "DESC" : "ASC";
    const sort = keys.map((c) => `${c} ${direction}`).join(", ");
    const context = { principal: p.principal, route, sort, normalizedFilters };
    if (p.cursor !== undefined) {
      const values = await decodeCursor(this.cursorKey, p.cursor, context, p.nowMs);
      if (
        !Array.isArray(values) ||
        values.length !== keys.length ||
        !values.every((v) => typeof v === "string")
      )
        throw invalidRequest();
      where.push(
        `(${keys.join(",")}) ${descending ? "<" : ">"} (${keys.map(() => "?").join(",")})`,
      );
      params.push(...values);
    }
    const rows = await this.sql.query(
      `SELECT * FROM (${select}) WHERE ${where.join(" AND ")} ORDER BY ${sort} LIMIT ?`,
      [...params, p.limit + 1],
    );
    const page = rows.slice(0, p.limit),
      last = page.at(-1);
    return {
      items: page.map(project),
      nextCursor:
        rows.length > p.limit && last
          ? await encodeCursor(
              this.cursorKey,
              context,
              columns.map((c) => str(last, c)),
              p.nowMs + CURSOR_LIFETIME_MS,
            )
          : null,
    };
  }
  async getResource(
    principal: string,
    uid: string,
    options: { includeDeleted?: boolean; exitGraceSeconds?: number } = {},
  ): Promise<StoredResource | null> {
    const row = await this.first(
      `${resourceSelect} WHERE r.principal=? AND r.uid=? ${options.includeDeleted ? "" : "AND r.deleted_at IS NULL"}`,
      principal,
      uid,
    );
    return row && projectResource(row, options.exitGraceSeconds);
  }
  async getResourceByLiveName(principal: string, name: string) {
    const row = await this.first(
      `${resourceSelect} WHERE r.principal=? AND r.name=? AND r.deleted_at IS NULL`,
      principal,
      name,
    );
    return row && projectResource(row);
  }
  listResources(
    p: Paging & {
      form?: string;
      name?: string;
      clientReference?: string;
      phase?: Resource["phase"];
      allowanceId?: string;
    },
  ) {
    return this.page(
      p,
      "/resources",
      resourceSelect,
      ["uid"],
      false,
      [
        { name: "form", column: "form_url", value: p.form },
        { name: "name", column: "name", value: p.name },
        { name: "clientReference", column: "client_reference", value: p.clientReference },
        { name: "phase", column: "phase", value: p.phase },
        { name: "allowanceId", column: "allowance_id", value: p.allowanceId },
      ],
      (r) => projectResource(r).resource,
      stmt("deleted_at IS NULL"),
    );
  }
  async getReferenceTargets(
    principal: string,
    sourceUid: string,
    sets: readonly RefSet[] = ["confirmed", "pending", "unresolved"],
  ) {
    const rows = await this.sql.query(
      `SELECT DISTINCT target_uid FROM tf_v1_resource_references WHERE principal=? AND source_uid=? AND ref_set IN (SELECT value FROM json_each(?)) ORDER BY target_uid COLLATE BINARY`,
      [principal, sourceUid, JSON.stringify(sets)],
    );
    return rows.map((r) => str(r, "target_uid"));
  }
  async getInboundReferrers(principal: string, targetUid: string) {
    return (
      await this.sql.query(
        `SELECT DISTINCT e.source_uid ${inbound} ORDER BY e.source_uid COLLATE BINARY`,
        [principal, targetUid],
      )
    ).map((r) => str(r, "source_uid"));
  }
  async hasReferenceCycle(
    principal: string,
    sourceUid: string,
    candidateTargetUids: readonly string[],
  ) {
    return !!(await this.first(
      cycleQuery,
      JSON.stringify(candidateTargetUids),
      principal,
      sourceUid,
    ));
  }
  private async liveForChange(
    tx: Mutation,
    p: { principal: string; uid: string; expectedGeneration?: number },
  ) {
    const row = await tx.one(
      "SELECT * FROM tf_v1_resources WHERE principal=? AND uid=? AND deleted_at IS NULL",
      p.principal,
      p.uid,
    );
    if (!row) throw notFound();
    if (p.expectedGeneration !== undefined && row.generation !== p.expectedGeneration)
      throw generationMismatch();
    if (row.busy_operation !== null)
      throw resourceBusy({ operationId: str(row, "busy_operation") });
    return row;
  }
  private async referenceWrites(
    tx: Mutation,
    principal: string,
    uid: string,
    targetUids: readonly string[],
  ) {
    const targets = JSON.stringify([...new Set(targetUids)]);
    if (targetUids.length) {
      if (await tx.one(cycleQuery, targets, principal, uid))
        throw invalidSpec({ detail: "Resource reference cycle" });
      if (
        await tx.one(
          `SELECT 1 AS missing FROM json_each(?) t WHERE NOT EXISTS
        (SELECT 1 FROM tf_v1_resources r WHERE r.uid=t.value AND r.principal=? AND r.deleted_at IS NULL) LIMIT 1`,
          targets,
          principal,
        )
      )
        throw referenceNotFound();
      if (
        await tx.one(
          `SELECT 1 AS unavailable FROM json_each(?) t JOIN tf_v1_resources r ON r.uid=t.value
        WHERE r.principal=? AND (r.confirmed_generation IS NULL OR r.phase='deleting') LIMIT 1`,
          targets,
          principal,
        )
      )
        throw dependencyConflict();
    }
    tx.add(
      "DELETE FROM tf_v1_resource_references WHERE principal=? AND source_uid=? AND ref_set='pending'",
      principal,
      uid,
    );
    if (targetUids.length)
      tx.add(
        `INSERT INTO tf_v1_resource_references(principal,source_uid,ref_set,target_uid)
      SELECT ?,?,'pending',value FROM json_each(?)`,
        principal,
        uid,
        targets,
      );
  }
  /** The reverse reference sets cover confirmed, pending and unresolved owners.
   * A failed, provably effect-free first create leaves no such reference. */
  private async checkWorkerAdmission(
    tx: Mutation,
    principal: string,
    uid: string,
    form: string,
    spec: JsonObject,
    deleting: boolean,
  ) {
    const formRange = (url: string): readonly [string, string] => {
      const prefix = url.slice(0, -"1.0.0/".length);
      return [prefix, `${prefix.slice(0, -1)}0`];
    };
    const inRange = (range: readonly [string, string]) => form >= range[0] && form < range[1];
    const deploymentRange = formRange(EDGE_FORM_URLS.WorkerDeployment);
    const endpointRange = formRange(EDGE_FORM_URLS.WorkerEndpoint);
    const domainRange = formRange(EDGE_FORM_URLS.WorkerCustomDomain);
    const cronRange = formRange(EDGE_FORM_URLS.WorkerCronTrigger);
    const queueConsumerRange = formRange(EDGE_FORM_URLS.QueueConsumer);
    const actorRange = formRange(EDGE_FORM_URLS.ActorNamespace);
    const workflowRange = formRange(EDGE_FORM_URLS.DurableWorkflow);
    const versionRange = formRange(EDGE_FORM_URLS.WorkerVersion);

    const handlerFor = new Map<string, string>([
      [EDGE_FORM_URLS.WorkerEndpoint, "fetch"],
      [EDGE_FORM_URLS.WorkerCustomDomain, "fetch"],
      [EDGE_FORM_URLS.WorkerCronTrigger, "scheduled"],
      [EDGE_FORM_URLS.QueueConsumer, "queue"],
    ]);
    const handler = handlerFor.get(form);
    const isDeployment = inRange(deploymentRange);
    const isEndpoint = inRange(endpointRange);
    const isDomain = inRange(domainRange);
    const isCron = inRange(cronRange);
    const isQueueConsumer = inRange(queueConsumerRange);
    const isActor = inRange(actorRange);
    const isWorkflow = inRange(workflowRange);
    const isStatefulClass = isActor || isWorkflow;
    if (!isDeployment && ((!handler && !isStatefulClass) || deleting)) return;
    const worker = ownGet(ownGet(spec, "worker"), "resourceUid");
    if (typeof worker !== "string") throw invalidSpec();
    const reverse = `FROM tf_v1_resource_references e JOIN tf_v1_resources r ON r.uid=e.source_uid AND r.principal=e.principal
      WHERE e.principal=? AND e.target_uid=? AND r.deleted_at IS NULL`;

    // Host-wide cross-Principal hostname exclusivity for WorkerCustomDomain (opaque conflict).
    if (isDomain && !deleting) {
      const hostname = ownGet(spec, "hostname");
      if (typeof hostname !== "string") throw invalidSpec();
      const hostLower = hostname.toLowerCase();
      if (
        await tx.one(
          `SELECT 1 AS conflict FROM tf_v1_resources r
          WHERE r.form_url>=? AND r.form_url<? AND r.deleted_at IS NULL AND r.uid<>?
            AND (
              (r.confirmed_spec_json IS NOT NULL AND lower(json_extract(r.confirmed_spec_json,'$.hostname'))=?)
              OR (
                (r.busy_operation IS NOT NULL OR EXISTS (
                  SELECT 1 FROM tf_v1_resource_references e
                  WHERE e.principal=r.principal AND e.source_uid=r.uid AND e.ref_set IN ('pending','unresolved')
                ))
                AND lower(json_extract(r.spec_json,'$.hostname'))=?
              )
            )
          LIMIT 1`,
          domainRange[0],
          domainRange[1],
          uid,
          hostLower,
          hostLower,
        )
      )
        throw dependencyConflict();
    }

    // WorkerEndpoint: at most one live endpoint per ModuleWorker.
    if (isEndpoint && !deleting) {
      if (
        await tx.one(
          `SELECT 1 AS conflict ${reverse} AND r.uid<>? AND r.form_url>=? AND r.form_url<? LIMIT 1`,
          principal,
          worker,
          uid,
          endpointRange[0],
          endpointRange[1],
        )
      )
        throw dependencyConflict();
    }

    // WorkerCronTrigger: unique (worker, cron) among live triggers.
    if (isCron && !deleting) {
      const cron = ownGet(spec, "cron");
      if (typeof cron !== "string") throw invalidSpec();
      if (
        await tx.one(
          `SELECT 1 AS conflict ${reverse} AND r.uid<>? AND r.form_url>=? AND r.form_url<?
            AND (
              (r.confirmed_spec_json IS NOT NULL AND json_extract(r.confirmed_spec_json,'$.cron')=?)
              OR (
                (r.busy_operation IS NOT NULL OR e.ref_set IN ('pending','unresolved'))
                AND json_extract(r.spec_json,'$.cron')=?
              )
            )
          LIMIT 1`,
          principal,
          worker,
          uid,
          cronRange[0],
          cronRange[1],
          cron,
          cron,
        )
      )
        throw dependencyConflict();
    }

    // QueueConsumer: max 1 live consumer per AtLeastOnceQueue + multi-hop DLQ cycle rejection.
    if (isQueueConsumer && !deleting) {
      const queueUid = ownGet(ownGet(spec, "queue"), "resourceUid");
      if (typeof queueUid !== "string") throw invalidSpec();
      if (
        await tx.one(
          `SELECT 1 AS conflict FROM tf_v1_resource_references e
          JOIN tf_v1_resources r ON r.uid=e.source_uid AND r.principal=e.principal
          WHERE e.principal=? AND e.target_uid=? AND r.deleted_at IS NULL
            AND r.uid<>? AND r.form_url>=? AND r.form_url<?
            AND (
              (r.confirmed_spec_json IS NOT NULL AND json_extract(r.confirmed_spec_json,'$.queue.resourceUid')=?)
              OR (
                (r.busy_operation IS NOT NULL OR e.ref_set IN ('pending','unresolved'))
                AND json_extract(r.spec_json,'$.queue.resourceUid')=?
              )
            )
          LIMIT 1`,
          principal,
          queueUid,
          uid,
          queueConsumerRange[0],
          queueConsumerRange[1],
          queueUid,
          queueUid,
        )
      )
        throw dependencyConflict();
      const dlqUid = ownGet(ownGet(spec, "deadLetterQueue"), "resourceUid");
      if (typeof dlqUid === "string") {
        if (dlqUid === queueUid) throw dependencyConflict();
        if (
          await tx.one(
            `WITH RECURSIVE dlq_edges(src,dst) AS (
              SELECT json_extract(r.confirmed_spec_json,'$.queue.resourceUid'),
                     json_extract(r.confirmed_spec_json,'$.deadLetterQueue.resourceUid')
              FROM tf_v1_resources r
              WHERE r.principal=? AND r.deleted_at IS NULL AND r.uid<>?
                AND r.form_url>=? AND r.form_url<?
                AND r.confirmed_spec_json IS NOT NULL
                AND json_type(r.confirmed_spec_json,'$.deadLetterQueue.resourceUid')='text'
              UNION
              SELECT json_extract(r.spec_json,'$.queue.resourceUid'),
                     json_extract(r.spec_json,'$.deadLetterQueue.resourceUid')
              FROM tf_v1_resources r
              WHERE r.principal=? AND r.deleted_at IS NULL AND r.uid<>?
                AND r.form_url>=? AND r.form_url<?
                AND json_type(r.spec_json,'$.deadLetterQueue.resourceUid')='text'
                AND (
                  r.busy_operation IS NOT NULL OR EXISTS (
                    SELECT 1 FROM tf_v1_resource_references e
                    WHERE e.principal=r.principal AND e.source_uid=r.uid AND e.ref_set IN ('pending','unresolved')
                  )
                )
            ), walk(node) AS (
              SELECT ?
              UNION
              SELECT e.dst FROM walk w JOIN dlq_edges e ON e.src=w.node
            )
            SELECT 1 AS cycle FROM walk WHERE node=? LIMIT 1`,
            principal,
            uid,
            queueConsumerRange[0],
            queueConsumerRange[1],
            principal,
            uid,
            queueConsumerRange[0],
            queueConsumerRange[1],
            dlqUid,
            queueUid,
          )
        )
          throw dependencyConflict();
      }
    }

    // ActorNamespace & DurableWorkflow: unique (worker, className) per Form.
    let statefulClassName: string | null = null;
    if (isStatefulClass && !deleting) {
      const className = ownGet(spec, "className");
      if (typeof className !== "string") throw invalidSpec();
      statefulClassName = className;
      const selfRange = isActor ? actorRange : workflowRange;
      if (
        await tx.one(
          `SELECT 1 AS conflict ${reverse} AND r.uid<>? AND r.form_url>=? AND r.form_url<?
            AND (
              (r.confirmed_spec_json IS NOT NULL AND json_extract(r.confirmed_spec_json,'$.className')=?)
              OR (
                (r.busy_operation IS NOT NULL OR e.ref_set IN ('pending','unresolved'))
                AND json_extract(r.spec_json,'$.className')=?
              )
            )
          LIMIT 1`,
          principal,
          worker,
          uid,
          selfRange[0],
          selfRange[1],
          className,
          className,
        )
      )
        throw dependencyConflict();
    }

    const other = await tx.one(
      `SELECT r.uid,r.phase,r.busy_operation,r.confirmed_spec_json,r.observed_json ${reverse}
      AND r.uid<>? AND r.form_url>=? AND r.form_url<? LIMIT 1`,
      principal,
      worker,
      uid,
      deploymentRange[0],
      deploymentRange[1],
    );
    if (isDeployment && other && !deleting) throw dependencyConflict();

    // ActorNamespace & DurableWorkflow may be created before any WorkerDeployment exists.
    // When a live WorkerDeployment already exists, check its busy state and class ABI.
    if (isStatefulClass) {
      if (!other) return;
      if (other.busy_operation !== null)
        throw resourceBusy({ operationId: str(other, "busy_operation") });
      if (
        other.confirmed_spec_json === null ||
        ownGet(json(other, "observed_json"), "active") !== true ||
        ownGet(json(other, "observed_json"), "ready") !== true
      )
        throw dependencyConflict();
      const deploymentSelection = ownGet(json(other, "confirmed_spec_json"), "versions");
      if (!Array.isArray(deploymentSelection) || deploymentSelection.length === 0)
        throw dependencyConflict();
      const versions = deploymentSelection.map((v) =>
        ownGet(ownGet(v, "workerVersion"), "resourceUid"),
      );
      if (
        await tx.one(
          `SELECT 1 AS invalid FROM json_each(?) selected WHERE NOT EXISTS (
            SELECT 1 FROM tf_v1_resources v WHERE v.principal=? AND v.uid=selected.value AND v.form_url=?
            AND v.deleted_at IS NULL AND v.phase<>'deleting' AND v.confirmed_generation IS NOT NULL
            AND json_extract(v.confirmed_spec_json,'$.worker.resourceUid')=?
            AND json_extract(v.observed_json,'$.ready')=1
            AND json_type(v.confirmed_spec_json,'$.bundle.resourceUid')='text'
          ) LIMIT 1`,
          JSON.stringify(versions),
          principal,
          EDGE_FORM_URLS.WorkerVersion,
          worker,
        )
      )
        throw dependencyConflict();
      if (statefulClassName) {
        const bundleRow = await tx.one(
          `SELECT json_group_array(DISTINCT json_extract(v.confirmed_spec_json,'$.bundle.resourceUid')) AS bundles
           FROM tf_v1_resources v
           WHERE v.principal=? AND v.uid IN (SELECT value FROM json_each(?))
             AND v.form_url=? AND v.deleted_at IS NULL
             AND json_type(v.confirmed_spec_json,'$.bundle.resourceUid')='text'`,
          principal,
          JSON.stringify(versions),
          EDGE_FORM_URLS.WorkerVersion,
        );
        const bundles = bundleRow ? json<string[]>(bundleRow, "bundles") : [];
        await this.checkVerifiedBundlesExportClasses(bundles, [statefulClassName]);
      }
      return;
    }

    let selection: unknown;
    const handlers = new Set<string>();
    let requiredClasses: string[] = [];
    if (isDeployment) {
      // During DELETE no pending or live route may depend on this allocation.
      const attached = await tx.one(
        `SELECT json_group_array(DISTINCT r.form_url) AS forms ${reverse}
        AND r.form_url IN (SELECT value FROM json_each(?))`,
        principal,
        worker,
        JSON.stringify([...handlerFor.keys()]),
      );
      for (const url of json<string[]>(attached ?? {}, "forms")) {
        const needed = handlerFor.get(url);
        if (needed) handlers.add(needed);
      }
      if (deleting) {
        if (
          handlers.size > 0 &&
          (await tx.one(
            `SELECT 1 AS occupied ${reverse} AND r.uid=? LIMIT 1`,
            principal,
            worker,
            uid,
          ))
        )
          throw dependencyConflict();
        return;
      }
      // Inbound serviceBindings from live WorkerVersions require fetch or assets.
      if (
        await tx.one(
          `SELECT 1 AS bound ${reverse} AND r.form_url>=? AND r.form_url<?
            AND (
              (r.confirmed_spec_json IS NOT NULL AND EXISTS (
                SELECT 1 FROM json_each(r.confirmed_spec_json,'$.serviceBindings') sb
                WHERE json_extract(sb.value,'$.resource.resourceUid')=?
              ))
              OR (
                (r.busy_operation IS NOT NULL OR e.ref_set IN ('pending','unresolved'))
                AND EXISTS (
                  SELECT 1 FROM json_each(r.spec_json,'$.serviceBindings') sb
                  WHERE json_extract(sb.value,'$.resource.resourceUid')=?
                )
              )
            )
          LIMIT 1`,
          principal,
          worker,
          versionRange[0],
          versionRange[1],
          worker,
          worker,
        )
      )
        handlers.add("fetch");
      const classRow = await tx.one(
        `SELECT json_group_array(DISTINCT cn) AS classes FROM (
          SELECT json_extract(r.confirmed_spec_json,'$.className') AS cn
          ${reverse} AND ((r.form_url>=? AND r.form_url<?) OR (r.form_url>=? AND r.form_url<?))
            AND r.confirmed_spec_json IS NOT NULL
          UNION
          SELECT json_extract(r.spec_json,'$.className') AS cn
          ${reverse} AND ((r.form_url>=? AND r.form_url<?) OR (r.form_url>=? AND r.form_url<?))
            AND (r.busy_operation IS NOT NULL OR e.ref_set IN ('pending','unresolved'))
        ) WHERE cn IS NOT NULL`,
        principal,
        worker,
        actorRange[0],
        actorRange[1],
        workflowRange[0],
        workflowRange[1],
        principal,
        worker,
        actorRange[0],
        actorRange[1],
        workflowRange[0],
        workflowRange[1],
      );
      requiredClasses = classRow ? json<string[]>(classRow, "classes") : [];
      selection = ownGet(spec, "versions");
    } else {
      if (other && other.busy_operation !== null)
        throw resourceBusy({ operationId: str(other, "busy_operation") });
      if (
        !other ||
        other.confirmed_spec_json === null ||
        ownGet(json(other, "observed_json"), "active") !== true ||
        ownGet(json(other, "observed_json"), "ready") !== true
      )
        throw dependencyConflict();
      selection = ownGet(json(other, "confirmed_spec_json"), "versions");
      if (handler) handlers.add(handler);
    }
    if (!Array.isArray(selection) || selection.length === 0) throw invalidSpec();
    const versions = selection.map((v) => ownGet(ownGet(v, "workerVersion"), "resourceUid"));
    const bundleClause =
      requiredClasses.length > 0
        ? "AND json_type(v.confirmed_spec_json,'$.bundle.resourceUid')='text'"
        : "";
    // Test the whole selection in one snapshot, including low-weight versions.
    if (
      await tx.one(
        `SELECT 1 AS invalid FROM json_each(?) selected WHERE NOT EXISTS (
      SELECT 1 FROM tf_v1_resources v WHERE v.principal=? AND v.uid=selected.value AND v.form_url=?
      AND v.deleted_at IS NULL AND v.phase<>'deleting' AND v.confirmed_generation IS NOT NULL
      AND json_extract(v.confirmed_spec_json,'$.worker.resourceUid')=? AND json_extract(v.observed_json,'$.ready')=1
      ${bundleClause}
      AND NOT EXISTS(SELECT 1 FROM json_each(?) h WHERE NOT EXISTS(
        SELECT 1 FROM json_each(v.confirmed_spec_json,'$.handlers') enabled WHERE enabled.value=h.value)
        AND (h.value<>'fetch' OR json_type(v.confirmed_spec_json,'$.assets') IS NULL))
    ) LIMIT 1`,
        JSON.stringify(versions),
        principal,
        EDGE_FORM_URLS.WorkerVersion,
        worker,
        JSON.stringify([...handlers]),
      )
    )
      throw dependencyConflict();
    if (requiredClasses.length > 0) {
      const bundleRow = await tx.one(
        `SELECT json_group_array(DISTINCT json_extract(v.confirmed_spec_json,'$.bundle.resourceUid')) AS bundles
         FROM tf_v1_resources v
         WHERE v.principal=? AND v.uid IN (SELECT value FROM json_each(?))
           AND v.form_url=? AND v.deleted_at IS NULL
           AND json_type(v.confirmed_spec_json,'$.bundle.resourceUid')='text'`,
        principal,
        JSON.stringify(versions),
        EDGE_FORM_URLS.WorkerVersion,
      );
      const bundles = bundleRow ? json<string[]>(bundleRow, "bundles") : [];
      await this.checkVerifiedBundlesExportClasses(bundles, requiredClasses);
    }
  }
  private async checkVerifiedBundlesExportClasses(
    bundleUids: readonly string[],
    classNames: readonly string[],
  ) {
    if (!bundleUids.length || !classNames.length) return;
    const hasOwners = await this.first(
      "SELECT 1 AS ok FROM sqlite_schema WHERE type='table' AND name='tf_v1_artifact_owners' LIMIT 1",
    );
    if (!hasOwners) return;
    for (const bundleUid of bundleUids) {
      const owner = await this.first(
        `SELECT manifest_bytes FROM tf_v1_artifact_owners
         WHERE resource_uid=? AND form_url=? AND state='verified' LIMIT 1`,
        bundleUid,
        EDGE_FORM_URLS.WorkerBundle,
      );
      if (!owner) continue;
      const manifestRaw = toBytes(owner.manifest_bytes);
      if (!manifestRaw) continue;
      let manifest: { entrypoint?: unknown; files?: unknown };
      try {
        manifest = JSON.parse(
          new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(manifestRaw),
        ) as {
          entrypoint?: unknown;
          files?: unknown;
        };
      } catch {
        continue;
      }
      if (typeof manifest.entrypoint !== "string" || !Array.isArray(manifest.files)) continue;
      const entryIndex = manifest.files.findIndex(
        (file) =>
          typeof file === "object" && file !== null && ownGet(file, "path") === manifest.entrypoint,
      );
      if (entryIndex < 0) continue;
      const chunkRows = await this.sql.query(
        `SELECT bytes FROM tf_v1_artifact_chunks
         WHERE resource_uid=? AND file_index=? ORDER BY chunk_index`,
        [bundleUid, entryIndex],
      );
      if (!chunkRows.length) continue;
      const parts: Uint8Array[] = [];
      let total = 0;
      for (const row of chunkRows) {
        const part = toBytes(row.bytes);
        if (!part) continue;
        parts.push(part);
        total += part.byteLength;
      }
      const joined = new Uint8Array(total);
      let offset = 0;
      for (const part of parts) {
        joined.set(part, offset);
        offset += part.byteLength;
      }
      let source: string;
      try {
        source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(joined);
      } catch {
        continue;
      }
      if (!moduleExportsAllNames(source, classNames)) throw dependencyConflict();
    }
  }
  private async privateCipher(principal: string, uid: string, iv: Uint8Array<ArrayBuffer>) {
    if (!this.sealKey)
      throw temporarilyUnavailable({ detail: "Private input custody is unavailable" });
    return {
      key: await this.sealKey,
      algorithm: {
        name: "AES-GCM",
        iv,
        additionalData: new TextEncoder().encode(
          JSON.stringify(["tf_v1_private_inputs", principal, uid]),
        ),
      },
    };
  }
  private async seal(principal: string, uid: string, inputs: PrivateInputs) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const { key, algorithm } = await this.privateCipher(principal, uid, iv);
    const content = await crypto.subtle.encrypt(
      algorithm,
      key,
      new TextEncoder().encode(JSON.stringify(inputs)),
    );
    const base64 = (bytes: Uint8Array) =>
      btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
    return JSON.stringify({ iv: base64(iv), ciphertext: base64(new Uint8Array(content)) });
  }
  private async unseal(principal: string, uid: string, sealed: string): Promise<PrivateInputs> {
    const data: unknown = JSON.parse(sealed);
    const iv = ownGet(data, "iv"),
      ciphertext = ownGet(data, "ciphertext");
    if (typeof iv !== "string" || typeof ciphertext !== "string") throw temporarilyUnavailable();
    const bytes = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const { key, algorithm } = await this.privateCipher(principal, uid, bytes(iv));
    const clear = await crypto.subtle.decrypt(algorithm, key, bytes(ciphertext));
    return JSON.parse(new TextDecoder().decode(clear));
  }
  async getPrivateInputs(
    principal: string,
    resourceUid: string,
    slot: "confirmed" | "staged",
    options?: { readonly nowMs?: number; readonly ttlMs?: number },
  ) {
    const r = await this.first(
      "SELECT sealed_json,expires_at_ms,updated_at FROM tf_v1_private_inputs WHERE principal=? AND resource_uid=? AND slot=?",
      principal,
      resourceUid,
      slot,
    );
    if (!r) return null;
    if (slot === "staged" && options?.nowMs !== undefined) {
      const expiresAt =
        typeof r.expires_at_ms === "number"
          ? r.expires_at_ms
          : options.ttlMs !== undefined
            ? Date.parse(str(r, "updated_at")) + options.ttlMs
            : Number.POSITIVE_INFINITY;
      if (expiresAt <= options.nowMs) return null;
    }
    return this.unseal(principal, resourceUid, str(r, "sealed_json"));
  }
  async deleteStagedPrivateInputs(principal: string, resourceUid: string) {
    return (
      (
        await this.sql.run(
          `DELETE FROM tf_v1_private_inputs WHERE principal=? AND resource_uid=? AND slot='staged'
           AND NOT EXISTS (SELECT 1 FROM tf_v1_operations o WHERE o.id=tf_v1_private_inputs.operation_id AND o.dispatch_possible=1 AND o.status='pending')`,
          [principal, resourceUid],
        )
      ).changes > 0
    );
  }
  private async allowanceRow(tx: Mutation, principal: string, id: string) {
    const row = await tx.one(
      "SELECT * FROM tf_v1_allowances WHERE principal=? AND id=?",
      principal,
      id,
    );
    if (!row) throw referenceNotFound();
    return row;
  }
  private async reserve(
    tx: Mutation,
    principal: string,
    binding: BillingBinding,
    now: string,
    hold?: Provisioning["hold"],
  ): Promise<StoredHold | null> {
    const cost = parseDecimalAmount(hold?.amount ?? "0");
    if (binding.pricing !== "metered" && cost > 0n) throw invalidSpec();
    if (binding.allowanceId === null) {
      if (binding.pricing !== "free") throw referenceNotFound();
      return null;
    }
    const a = await this.allowanceRow(tx, principal, binding.allowanceId);
    if (a.state !== "active" || (typeof a.expires_at === "string" && a.expires_at <= now))
      throw allowanceStateConflict();
    if (a.asset !== binding.asset) throw invalidSpec();
    const b = balance(a);
    if (cost > b.available || (binding.requiresMeteredHeadroom && cost === b.available))
      throw allowanceExhausted();
    if (!hold || cost === 0n) return null;
    tx.add(
      "UPDATE tf_v1_allowances SET held_amount_scaled=?,updated_at=? WHERE principal=? AND id=?",
      addDecimal(b.held, cost).toString(),
      now,
      principal,
      binding.allowanceId,
    );
    return {
      allowanceId: binding.allowanceId,
      holdAmount: formatDecimalAmount(cost),
      status: "held",
      componentId: hold.componentId,
    };
  }
  private writeBinding(
    tx: Mutation,
    principal: string,
    uid: string,
    binding: BillingBinding,
    now: string,
    history: readonly BindingSegment[],
  ) {
    if (!Number.isSafeInteger(binding.exitGraceSeconds) || binding.exitGraceSeconds < 1)
      throw invalidSpec();
    afterSeconds(now, binding.exitGraceSeconds);
    const segments = [...history, { ...binding, start: now, end: null }];
    tx.add(
      `INSERT INTO tf_v1_resource_billing (resource_uid,principal,offering_id,offering_revision,pricing,allowance_id,binding_segments_json,updated_at)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(resource_uid) DO UPDATE SET offering_id=excluded.offering_id,offering_revision=excluded.offering_revision,
      pricing=excluded.pricing,allowance_id=excluded.allowance_id,binding_segments_json=excluded.binding_segments_json,updated_at=excluded.updated_at,paused=0,exit_deadline=NULL`,
      uid,
      principal,
      binding.offering.id,
      binding.offering.revision,
      binding.pricing,
      binding.allowanceId,
      JSON.stringify(segments),
      now,
    );
  }
  createResourceAtomic(input: CreateResourceInput) {
    return this.accept({ ...input, action: "create" });
  }
  updateResourceAtomic(input: UpdateResourceInput) {
    return this.accept({ ...input, action: "update" });
  }
  deleteResourceAtomic(input: DeleteResourceInput) {
    return this.accept({ ...input, action: "delete" });
  }
  private async accept(
    p:
      | (CreateResourceInput & { action: "create" })
      | (UpdateResourceInput & { action: "update" })
      | (DeleteResourceInput & { action: "delete" }),
  ) {
    const { uid, principal, operationId, action } = p,
      now = iso(p.nowIso);
    const create = p.action === "create" ? p : null;
    const provision = p.action === "delete" ? null : p;
    const sealed =
      provision?.privateInputs === undefined
        ? null
        : await this.seal(principal, uid, provision.privateInputs);
    return this.admitting(p.idempotency, async (tx) => {
      const previous = create ? null : await this.liveForChange(tx, p);
      if (provision)
        checkResourceSpecSize(
          provision.spec,
          (previous && optionalJson<JsonObject>(previous, "confirmed_spec_json")) ?? {},
          previous ? json(previous, "observed_json") : {},
          previous ? json(previous, "output_json") : {},
        );
      const generation = previous ? num(previous, "generation") + 1 : 1;
      const spec = provision ? JSON.stringify(provision.spec) : str(previous ?? {}, "spec_json");
      const clientReference = previous
        ? nullable(previous, "client_reference")
        : (create?.clientReference ?? null);
      if (create) {
        if (create.quota) {
          const maxForForm = create.quota.maxFormResourcesPerPrincipal;
          if (maxForForm !== undefined) {
            if (maxForForm <= 0) {
              throw forbidden({
                detail: `Creating resources of Form ${create.form} is not permitted under this Host's resource quota.`,
              });
            }
            const formCount = await tx.one(
              "SELECT COUNT(*) AS count FROM tf_v1_resources WHERE principal=? AND form_url=? AND deleted_at IS NULL",
              principal,
              create.form,
            );
            if (num(formCount ?? {}, "count") >= maxForForm) {
              throw forbidden({
                detail: `Resource quota exceeded for Form ${create.form} (limit: ${maxForForm}).`,
              });
            }
          }
          const maxTotal = create.quota.maxTotalResourcesPerPrincipal;
          if (maxTotal !== undefined) {
            if (maxTotal <= 0) {
              throw forbidden({
                detail: "Creating resources is not permitted under this Host's resource quota.",
              });
            }
            const totalCount = await tx.one(
              "SELECT COUNT(*) AS count FROM tf_v1_resources WHERE principal=? AND deleted_at IS NULL",
              principal,
            );
            if (num(totalCount ?? {}, "count") >= maxTotal) {
              throw forbidden({
                detail: `Total resource quota exceeded for this Principal (limit: ${maxTotal}).`,
              });
            }
          }
        }
        tx.add(
          `INSERT INTO tf_v1_resources (uid,principal,form_url,name,client_reference,generation,phase,spec_json,observed_json,output_json,last_operation,busy_operation,created_at,backend_id,target_key)
          VALUES (?,?,?,?,?,1,'pending',?,'{}','{}',?,?,?,?,?)`,
          uid,
          principal,
          create.form,
          create.name,
          clientReference,
          spec,
          operationId,
          operationId,
          now,
          create.backendId,
          create.targetKey,
        );
      } else {
        if (
          action === "delete" &&
          (await tx.one(`SELECT 1 AS found ${inbound} LIMIT 1`, principal, uid))
        )
          throw dependencyConflict();
        tx.add(
          `UPDATE tf_v1_resources SET generation=generation+1,phase=?,spec_json=?,last_operation=?,busy_operation=?
          WHERE uid=? AND principal=? AND deleted_at IS NULL AND busy_operation IS NULL AND generation=?`,
          action === "delete" ? "deleting" : "pending",
          spec,
          operationId,
          operationId,
          uid,
          principal,
          generation - 1,
        );
      }
      if (provision) await this.referenceWrites(tx, principal, uid, provision.targetUids ?? []);
      const resourceForm = create?.form ?? str(previous ?? {}, "form_url");
      await this.checkWorkerAdmission(
        tx,
        principal,
        uid,
        resourceForm,
        provision?.spec ?? json(previous ?? {}, "spec_json"),
        action === "delete",
      );
      let hold: StoredHold | null = null;
      if (provision) {
        const billing = create
          ? null
          : await tx.one(
              "SELECT * FROM tf_v1_resource_billing WHERE principal=? AND resource_uid=?",
              principal,
              uid,
            );
        const binding =
          create?.billing ?? (billing && projectBilling(billing).bindingSegments.at(-1));
        if (binding) hold = await this.reserve(tx, principal, binding, now, provision.hold);
        else if (billing || provision.hold) throw invalidSpec();
        if (create?.billing) this.writeBinding(tx, principal, uid, create.billing, now, []);
        tx.add(
          "DELETE FROM tf_v1_private_inputs WHERE principal=? AND resource_uid=? AND slot='staged'",
          principal,
          uid,
        );
        if (sealed !== null)
          tx.add(
            `INSERT INTO tf_v1_private_inputs (principal,resource_uid,slot,operation_id,sealed_json,updated_at) VALUES (?,?,'staged',?,?,?)`,
            principal,
            uid,
            operationId,
            sealed,
            now,
          );
      }
      tx.add(
        `INSERT INTO tf_v1_operations (id,principal,resource_uid,client_reference,action,generation,status,reconciling,effect,created_at,updated_at,retain_until_ms,settlement_json,accepted_spec_json,backend_key)
        VALUES (?,?,?,?,?,?,'pending',0,'none',?,?,?,?,?,?)`,
        operationId,
        principal,
        uid,
        clientReference,
        action,
        generation,
        now,
        now,
        p.retainUntilMs,
        hold && JSON.stringify(hold),
        spec,
        p.backendKey ?? operationId,
      );
      register(tx, p.idempotency, principal, "operation", operationId, 202);
      const op: Operation = {
        id: operationId,
        resourceUid: uid,
        action,
        generation,
        createdAt: now,
        updatedAt: now,
        status: "pending",
        reconciling: false,
        effect: "none",
        ...(hold && {
          settlement: {
            allowanceId: hold.allowanceId,
            holdAmount: hold.holdAmount,
            status: hold.status,
          },
        }),
      };
      return op;
    });
  }
  async updateResourceObservation(
    principal: string,
    uid: string,
    observed: JsonObject,
    output: JsonObject,
    observedAt: string,
  ) {
    const now = iso(observedAt);
    const observedJson = JSON.stringify(observed),
      outputJson = JSON.stringify(output);
    const encoder = new TextEncoder();
    return (
      (
        await this.sql.run(
          `UPDATE tf_v1_resources SET observed_json=?,output_json=CASE WHEN confirmed_generation IS NULL THEN output_json ELSE ? END,observed_at=?
      WHERE principal=? AND uid=? AND deleted_at IS NULL AND busy_operation IS NULL AND (observed_at IS NULL OR observed_at<=?)
      AND length(CAST(spec_json AS BLOB))+length(CAST(coalesce(confirmed_spec_json,'{}') AS BLOB))+?
        +CASE WHEN confirmed_generation IS NULL THEN length(CAST(output_json AS BLOB)) ELSE ? END <= ?`,
          [
            observedJson,
            outputJson,
            now,
            principal,
            uid,
            now,
            encoder.encode(observedJson).byteLength,
            encoder.encode(outputJson).byteLength,
            maxResourceJsonBytes,
          ],
        )
      ).changes > 0
    );
  }
  async getOperation(
    principal: string,
    id: string,
    nowMs: number,
    options: { ignoreRetention?: boolean } = {},
  ) {
    const row = await this.first(
      `SELECT * FROM tf_v1_operations WHERE principal=? AND id=? AND (? OR retain_until_ms>?)`,
      principal,
      id,
      options.ignoreRetention ? 1 : 0,
      nowMs,
    );
    return row && projectOperation(row);
  }
  listOperations(
    p: Paging & {
      resourceUid?: string;
      clientReference?: string;
      status?: Operation["status"];
      action?: Operation["action"];
    },
  ) {
    return this.page(
      p,
      "/operations",
      "SELECT * FROM tf_v1_operations",
      ["created_at", "id"],
      true,
      [
        { name: "resourceUid", column: "resource_uid", value: p.resourceUid },
        { name: "clientReference", column: "client_reference", value: p.clientReference },
        { name: "status", column: "status", value: p.status },
        { name: "action", column: "action", value: p.action },
      ],
      projectOperation,
      stmt("retain_until_ms>?", p.nowMs),
    );
  }
  /** workerLeaseToken must be fresh for each claim, including recovery claims. */
  async claimNextPendingOperation(
    nowMs: number,
    leaseMs: number,
    workerLeaseToken: string,
    excludeIds?: readonly string[],
  ) {
    if (
      !workerLeaseToken ||
      !Number.isSafeInteger(leaseMs) ||
      leaseMs <= 0 ||
      !Number.isSafeInteger(nowMs + leaseMs)
    )
      throw invalidRequest();
    // The candidate selection, claim and all recovery inputs share a single snapshot.
    const available = `(lease_token IS NULL OR lease_until_ms IS NULL OR lease_until_ms<=${this.leaseNowSql})`;
    const excluded =
      excludeIds && excludeIds.length > 0 ? " AND id NOT IN (SELECT value FROM json_each(?))" : "";
    const candidate = `SELECT id FROM tf_v1_operations WHERE status='pending' AND ${available}${excluded} ORDER BY updated_at COLLATE BINARY,id COLLATE BINARY LIMIT 1`;
    const candidateParams: SqlParam[] =
      excludeIds && excludeIds.length > 0 ? [nowMs, JSON.stringify(excludeIds)] : [nowMs];
    const claim = await this.atomic(async (tx) => {
      const op = await tx.one(
        `SELECT * FROM tf_v1_operations WHERE id=(${candidate})`,
        ...candidateParams,
      );
      if (!op) return null;
      const principal = str(op, "principal"),
        uid = str(op, "resource_uid"),
        id = str(op, "id");
      const resource = await tx.one(
        `${resourceSelect} WHERE r.principal=? AND r.uid=? AND r.busy_operation=?`,
        principal,
        uid,
        id,
      );
      if (!resource) throw new Error("Pending operation has no owning Resource");
      const billing = await tx.one(
        "SELECT * FROM tf_v1_resource_billing WHERE principal=? AND resource_uid=?",
        principal,
        uid,
      );
      const readInputs = async (slot: string) => {
        const row = await tx.one(
          "SELECT sealed_json FROM tf_v1_private_inputs WHERE principal=? AND resource_uid=? AND slot=?",
          principal,
          uid,
          slot,
        );
        return row && this.unseal(principal, uid, str(row, "sealed_json"));
      };
      const stagedPrivateInputs = await readInputs("staged"),
        confirmedPrivateInputs = await readInputs("confirmed");
      const now = new Date(nowMs).toISOString();
      // An expired owner may have stopped mid-pass. An explicit cooperative
      // release already recorded the result of its last pass.
      const uncertain = "dispatch_possible=1 AND (lease_token IS NOT NULL OR effect<>'partial')";
      tx.add(
        `UPDATE tf_v1_operations SET lease_token=?,lease_until_ms=${this.leaseNowSql}+?,updated_at=?,
        reconciling=CASE WHEN ${uncertain} THEN 1 ELSE reconciling END,
        effect=CASE WHEN ${uncertain} THEN 'unknown' ELSE effect END WHERE id=? AND status='pending' AND ${available}`,
        workerLeaseToken,
        nowMs,
        leaseMs,
        now,
        id,
        nowMs,
      );
      const operation = projectOperation({
        ...op,
        updated_at: now,
        ...(op.dispatch_possible === 1 &&
          (op.lease_token !== null || op.effect !== "partial") && {
            reconciling: 1,
            effect: "unknown",
          }),
      });
      return {
        principal,
        operation,
        resource: projectResource(resource),
        stagedPrivateInputs,
        confirmedPrivateInputs,
        dispatchPossible: op.dispatch_possible === 1,
        billing: billing && projectBilling(billing),
        hold: optionalJson<StoredHold>(op, "settlement_json"),
        backendKey: str(op, "backend_key"),
        leaseToken: workerLeaseToken,
        leaseUntilMs: nowMs + leaseMs,
      };
    });
    if (!claim || !this.useDbClock) return claim;
    const lease = await this.first(
      `SELECT lease_until_ms FROM tf_v1_operations WHERE id=? AND lease_token=? AND lease_until_ms>${this.leaseNowSql}`,
      claim.operation.id,
      workerLeaseToken,
      nowMs,
    );
    return lease && { ...claim, leaseUntilMs: num(lease, "lease_until_ms") };
  }
  /** Persist this fence before the backend receives any side-effecting request. */
  async markOperationDispatchPossible(
    opId: string,
    leaseToken: string,
    nowMs: number,
    requireStage = false,
  ) {
    return (
      (
        await this.sql.run(
          `UPDATE tf_v1_operations SET dispatch_possible=1,updated_at=? WHERE id=? AND status='pending' AND lease_token=? AND lease_until_ms>${this.leaseNowSql}
           AND (?=0 OR EXISTS(SELECT 1 FROM tf_v1_private_inputs s WHERE s.operation_id=tf_v1_operations.id AND s.slot='staged'))`,
          [new Date(nowMs).toISOString(), opId, leaseToken, nowMs, Number(requireStage)],
        )
      ).changes === 1
    );
  }
  async renewOperationLease(
    opId: string,
    leaseToken: string,
    newLeaseUntilMs: number,
    progress?: {
      reconciling?: boolean;
      effect?: Effect;
      errorCode?: string | null;
      errorMessage?: string | null;
      nowIso: string;
      release?: boolean;
    },
  ) {
    const now = progress ? Date.parse(iso(progress.nowIso)) : this.nowMs();
    const release = progress?.release === true;
    if (
      !Number.isSafeInteger(newLeaseUntilMs) ||
      (release ? newLeaseUntilMs !== now : newLeaseUntilMs <= now)
    )
      return false;
    const extendFromDbClock = this.useDbClock && !release;
    if (
      (progress?.errorCode === undefined) !== (progress?.errorMessage === undefined) ||
      (progress?.errorCode === null) !== (progress?.errorMessage === null)
    )
      throw invalidRequest();
    const reconciling =
      progress?.reconciling ??
      (progress?.effect === undefined ? undefined : progress.effect === "unknown");
    const effect = progress?.effect ?? (reconciling ? "unknown" : null);
    if (
      (effect === "unknown" && reconciling === false) ||
      (effect !== "unknown" && reconciling === true) ||
      (release && effect !== "partial")
    )
      throw invalidRequest();
    const write = await this.sql.run(
      `UPDATE tf_v1_operations SET lease_until_ms=${extendFromDbClock ? `${this.leaseNowSql}+?` : "?"},
        lease_token=CASE WHEN ? THEN NULL ELSE lease_token END, updated_at=?,
        reconciling=coalesce(?,reconciling), effect=coalesce(?,effect),
        error_code=CASE WHEN ? THEN ? ELSE error_code END,
        error_message=CASE WHEN ? THEN ? ELSE error_message END
       WHERE id=? AND lease_token=? AND status='pending' AND lease_until_ms>${this.leaseNowSql}
         AND (? OR effect<>'unknown')`,
      [
        ...(extendFromDbClock ? [now, newLeaseUntilMs - now] : [newLeaseUntilMs]),
        Number(release),
        new Date(now).toISOString(),
        reconciling === undefined ? null : Number(reconciling),
        effect,
        Number(progress?.errorCode !== undefined),
        progress?.errorCode ?? null,
        Number(progress?.errorMessage !== undefined),
        progress?.errorMessage ?? null,
        opId,
        leaseToken,
        now,
        Number(reconciling !== false || effect !== null),
      ],
    );
    return write.changes === 1;
  }
  settleOperationSucceeded(input: OperationSuccess) {
    return this.finishOperation({ ...input, status: "succeeded" });
  }
  settleOperationFailed(input: OperationFailure) {
    return this.finishOperation({ ...input, status: "failed" });
  }
  private async finishOperation(
    p: (OperationSuccess & { status: "succeeded" }) | (OperationFailure & { status: "failed" }),
  ) {
    const success = p.status === "succeeded";
    const now = iso(p.nowIso),
      until = p.nowMs + p.replayWindowMs;
    return this.atomic(async (tx) => {
      const op = await tx.one(
        `SELECT * FROM tf_v1_operations WHERE id=? AND status='pending' AND lease_token=? AND lease_until_ms>${this.leaseNowSql}`,
        p.opId,
        p.leaseToken,
        p.nowMs,
      );
      if (!op || (p.status === "failed" && p.requiresUndispatched && op.dispatch_possible === 1))
        return false;
      const principal = str(op, "principal"),
        uid = str(op, "resource_uid"),
        action = str(op, "action");
      const ownerRow = await tx.one(
        `SELECT confirmed_generation FROM tf_v1_resources WHERE principal=? AND uid=? AND busy_operation=? AND generation=? AND deleted_at IS NULL`,
        principal,
        uid,
        p.opId,
        num(op, "generation"),
      );
      if (!ownerRow) return false;
      if (success && action !== "delete" && (p.observed === undefined || p.output === undefined))
        throw invalidRequest();
      const failure = p.status === "failed" ? p : null;
      let hold = optionalJson<StoredHold>(op, "settlement_json");
      if (hold?.status === "held") {
        const amount = parseDecimalAmount(hold.holdAmount);
        const allowance = await this.allowanceRow(tx, principal, hold.allowanceId);
        const b = balance(allowance);
        this.writeBalance(
          tx,
          allowance,
          subDecimal(b.held, amount),
          success ? amount : 0n,
          false,
          now,
        );
        if (success) {
          const billing = await tx.one(
            "SELECT * FROM tf_v1_resource_billing WHERE principal=? AND resource_uid=? AND allowance_id=?",
            principal,
            uid,
            hold.allowanceId,
          );
          if (!billing) throw new Error("Operation hold has no billing binding");
          tx.add(
            `INSERT INTO tf_v1_usage_records (id,principal,allowance_id,resource_uid,offering_id,offering_revision,kind,operation_id,period_start,period_end,quantity,amount_scaled,asset,dedupe_key,created_at,component_id)
            VALUES (?,?,?,?,?,?,'operation',?,?,?,'1',?,?,?,?,?)`,
            crypto.randomUUID(),
            principal,
            hold.allowanceId,
            uid,
            str(billing, "offering_id"),
            str(billing, "offering_revision"),
            p.opId,
            now,
            now,
            amount.toString(),
            str(allowance, "asset"),
            JSON.stringify(["action", p.opId]),
            now,
            hold.componentId,
          );
        }
        hold = { ...hold, status: success ? "captured" : "released" };
      }
      tx.add(
        `UPDATE tf_v1_operations SET status=?,reconciling=0,effect=?,error_code=?,error_message=?,lease_token=NULL,lease_until_ms=NULL,updated_at=?,
        settlement_json=?,retain_until_ms=max(retain_until_ms,?) WHERE id=? AND lease_token=? AND status='pending'`,
        success ? "succeeded" : "failed",
        failure?.effect ?? "complete",
        failure?.errorCode ?? null,
        failure?.errorMessage ?? null,
        now,
        hold && JSON.stringify(hold),
        until,
        p.opId,
        p.leaseToken,
      );
      const owner = "WHERE principal=? AND uid=? AND busy_operation=?";
      if (failure) {
        tx.add(
          `UPDATE tf_v1_resources SET phase=?,busy_operation=NULL,last_error_code=?,last_error_message=?,last_error_action=?,last_error_effect=?,last_error_at=?,
          observed_json=coalesce(?,observed_json),output_json=coalesce(?,output_json),observed_at=coalesce(?,observed_at) ${owner}`,
          failure.nextPhase,
          failure.errorCode,
          failure.errorMessage,
          action,
          failure.effect,
          now,
          (p.observed && JSON.stringify(p.observed)) || null,
          (p.output && JSON.stringify(p.output)) || null,
          p.observed || p.output ? now : null,
          principal,
          uid,
          p.opId,
        );
        if (failure.effect !== "none")
          tx.add(
            `INSERT OR IGNORE INTO tf_v1_resource_references (principal,source_uid,ref_set,target_uid)
          SELECT principal,source_uid,'unresolved',target_uid FROM tf_v1_resource_references WHERE principal=? AND source_uid=? AND ref_set='pending'`,
            principal,
            uid,
          );
        tx.add(
          "DELETE FROM tf_v1_resource_references WHERE principal=? AND source_uid=? AND ref_set='pending'",
          principal,
          uid,
        );
      } else {
        const clear =
          "phase='idle',busy_operation=NULL,last_error_code=NULL,last_error_message=NULL,last_error_action=NULL,last_error_effect=NULL,last_error_at=NULL";
        if (action === "delete") {
          tx.add(
            `UPDATE tf_v1_resources SET ${clear},deleted_at=? ${owner}`,
            now,
            principal,
            uid,
            p.opId,
          );
          tx.add(
            "DELETE FROM tf_v1_resource_references WHERE principal=? AND source_uid=?",
            principal,
            uid,
          );
          tx.add(
            "DELETE FROM tf_v1_private_inputs WHERE principal=? AND resource_uid=?",
            principal,
            uid,
          );
        } else {
          tx.add(
            `UPDATE tf_v1_resources SET ${clear},confirmed_generation=?,confirmed_spec_json=?,observed_json=?,output_json=?,observed_at=? ${owner}`,
            num(op, "generation"),
            str(op, "accepted_spec_json"),
            JSON.stringify(p.observed),
            JSON.stringify(p.output),
            now,
            principal,
            uid,
            p.opId,
          );
          tx.add(
            "DELETE FROM tf_v1_resource_references WHERE principal=? AND source_uid=? AND ref_set<>'pending'",
            principal,
            uid,
          );
          tx.add(
            "UPDATE tf_v1_resource_references SET ref_set='confirmed' WHERE principal=? AND source_uid=? AND ref_set='pending'",
            principal,
            uid,
          );
        }
      }
      if (success && action !== "delete") {
        tx.add(
          `INSERT INTO tf_v1_private_inputs (resource_uid,principal,slot,operation_id,sealed_json,expires_at_ms,updated_at)
          SELECT resource_uid,principal,'confirmed',NULL,sealed_json,NULL,? FROM tf_v1_private_inputs WHERE principal=? AND resource_uid=? AND operation_id=? AND slot='staged'
          ON CONFLICT(resource_uid,slot) DO UPDATE SET sealed_json=excluded.sealed_json,expires_at_ms=NULL,updated_at=excluded.updated_at`,
          now,
          principal,
          uid,
          p.opId,
        );
        tx.add(
          "DELETE FROM tf_v1_private_inputs WHERE principal=? AND resource_uid=? AND slot='staged'",
          principal,
          uid,
        );
      } else if (failure?.preserveUnconfirmedInputs && ownerRow.confirmed_generation === null) {
        tx.add(
          `UPDATE tf_v1_private_inputs
          SET expires_at_ms=coalesce(expires_at_ms,?)
          WHERE principal=? AND resource_uid=? AND operation_id=? AND slot='staged'`,
          failure.stagedExpiresAtMs ?? null,
          principal,
          uid,
          p.opId,
        );
      } else {
        tx.add(
          "DELETE FROM tf_v1_private_inputs WHERE principal=? AND resource_uid=? AND slot='staged'",
          principal,
          uid,
        );
      }
      if (action !== "delete" || !success) this.extendBoundGrace(tx, principal, now, { uid });
      completeReplay(tx, principal, "operation", p.opId, 200, until);
      return true;
    });
  }
  async checkIdempotency(principal: string, key: string, f: RequestFingerprint, nowMs: number) {
    const row = await this.first(
      `SELECT * FROM tf_v1_idempotency i WHERE principal=? AND key=? AND (retain_until_ms>? OR ${inFlight})`,
      principal,
      key,
      nowMs,
    );
    if (!row) return { kind: "miss" } as const;
    const record = projectReplay(row);
    if (
      record.method !== f.method ||
      record.routePath !== f.routePath ||
      record.queryCanonical !== f.queryCanonical ||
      record.expectedGeneration !== f.expectedGeneration ||
      record.bodyFingerprint !== f.bodyFingerprint ||
      !f.privateInputsHmac ||
      !(await timingSafeEqualStr(record.privateInputsHmac, f.privateInputsHmac))
    )
      return { kind: "conflict" } as const;
    return { kind: "hit", record } as const;
  }
  async saveIdempotency(record: IdempotencyRecord) {
    await this.atomic(async (tx) =>
      register(tx, record, record.principal, record.responseKind, record.targetId),
    );
  }
  async extendIdempotencyRetention(principal: string, key: string, newRetainUntilMs: number) {
    return (
      (
        await this.sql.run(
          "UPDATE tf_v1_idempotency SET retain_until_ms=max(retain_until_ms,?) WHERE principal=? AND key=?",
          [newRetainUntilMs, principal, key],
        )
      ).changes === 1
    );
  }
  async createPendingLogin(p: PendingLoginInput) {
    await this.sql.run(
      `INSERT INTO tf_v1_login_pending (id,user_code,poll_secret_hash,client_name,state,expires_at_ms,created_at)
      VALUES (?,?,?,?,'pending',?,?)`,
      [p.id, p.userCode, p.pollSecretHash, p.clientName, p.expiresAtMs, iso(p.createdAt)],
    );
  }
  private async pendingLogin(column: "id" | "user_code", value: string) {
    const r = await this.first(
      `SELECT id,user_code,client_name,state,expires_at_ms,created_at FROM tf_v1_login_pending WHERE ${column}=?`,
      value,
    );
    return (
      r && {
        id: str(r, "id"),
        userCode: str(r, "user_code"),
        clientName: str(r, "client_name"),
        state: str<"pending" | "approved" | "expired" | "denied" | "collected">(r, "state"),
        expiresAtMs: num(r, "expires_at_ms"),
        createdAt: str(r, "created_at"),
      }
    );
  }
  getPendingLogin(id: string) {
    return this.pendingLogin("id", id);
  }
  getPendingLoginByUserCode(userCode: string) {
    return this.pendingLogin("user_code", userCode);
  }
  async approvePendingLogin(id: string, p: LoginApproval) {
    return this.atomic(async (tx) => {
      const r = await tx.one(
        "SELECT client_name FROM tf_v1_login_pending WHERE id=? AND state='pending' AND expires_at_ms>?",
        id,
        Date.parse(iso(p.nowIso)),
      );
      if (!r) return false;
      tx.add(
        `INSERT INTO tf_v1_login_sessions (id,principal,actor,label,token_hash,client_name,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?)`,
        p.sessionId,
        p.principal,
        p.actor,
        p.label,
        p.tokenHash,
        str(r, "client_name"),
        iso(p.sessionCreatedAt),
        p.sessionExpiresAt === null ? null : iso(p.sessionExpiresAt),
      );
      tx.add(
        `UPDATE tf_v1_login_pending SET state='approved',issued_token_sealed=?,session_id=?,principal=?,actor=?,label=? WHERE id=? AND state='pending'`,
        p.issuedTokenSealed,
        p.sessionId,
        p.principal,
        p.actor,
        p.label,
        id,
      );
      return true;
    });
  }
  async createDirectLoginSession(p: DirectLoginSessionInput) {
    await this.sql.run(
      `INSERT INTO tf_v1_login_sessions (id,principal,actor,label,token_hash,client_name,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?)`,
      [
        p.sessionId,
        p.principal,
        p.actor,
        p.label,
        p.tokenHash,
        p.clientName,
        iso(p.sessionCreatedAt),
        p.sessionExpiresAt === null ? null : iso(p.sessionExpiresAt),
      ],
    );
  }
  async denyPendingLogin(id: string) {
    return (
      (
        await this.sql.run(
          "UPDATE tf_v1_login_pending SET state='denied' WHERE id=? AND state='pending'",
          [id],
        )
      ).changes === 1
    );
  }
  async collectApprovedLogin(
    id: string,
    pollSecretHash: string,
    nowMs: number,
    onFailedPoll?: () => Promise<void>,
  ) {
    // Relate the injected protocol clock to SQLite's commit-time wall clock.
    // A queued D1 batch can reach the database after the deadline.
    const startedAt = this.nowMs();
    const clockOffset = nowMs - Date.now();
    let failedPoll: Promise<void> | undefined;
    const countFailure = () => (failedPoll ??= onFailedPoll?.() ?? Promise.resolve());
    return this.atomic(async (tx) => {
      const row = await tx.one(
        "SELECT *, expires_at_ms<=round(unixepoch('subsec')*1000)+? AS past_deadline FROM tf_v1_login_pending WHERE id=?",
        clockOffset,
        id,
      );
      const matches = await timingSafeEqualStr(
        row ? str(row, "poll_secret_hash") : "0".repeat(64),
        pollSecretHash,
      );
      if (!row || !matches || row.state === "collected") {
        await countFailure();
        if (row && !matches && (row.state === "pending" || row.state === "approved"))
          tx.add(
            `UPDATE tf_v1_login_pending SET poll_attempts=poll_attempts+1,
            state=CASE WHEN poll_attempts>=9 THEN 'expired' ELSE state END,
            issued_token_sealed=CASE WHEN poll_attempts>=9 THEN NULL ELSE issued_token_sealed END WHERE id=?`,
            id,
          );
        return null;
      }
      const checkAt =
        nowMs + Math.max(0, this.nowMs() - startedAt, Date.now() + clockOffset - nowMs);
      if (
        row.state === "expired" ||
        row.past_deadline === 1 ||
        num(row, "expires_at_ms") <= checkAt
      ) {
        if (row.state !== "expired")
          tx.add(
            "UPDATE tf_v1_login_pending SET state='expired',issued_token_sealed=NULL WHERE id=?",
            id,
          );
        return { id, status: "expired" } as const;
      }
      if (row.state === "pending")
        return {
          id,
          status: "pending",
          expiresAt: new Date(num(row, "expires_at_ms")).toISOString(),
        } as const;
      if (row.state === "denied") return { id, status: "denied" } as const;
      const s = await tx.one(
        `SELECT * FROM tf_v1_login_sessions WHERE id=? AND principal=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)`,
        str(row, "session_id"),
        str(row, "principal"),
        new Date(nowMs).toISOString(),
      );
      tx.add(
        `UPDATE tf_v1_login_pending SET state='collected',issued_token_sealed=NULL WHERE id=? AND state='approved'
         AND expires_at_ms > ? AND expires_at_ms > round(unixepoch('subsec') * 1000) + ?`,
        id,
        checkAt,
        clockOffset,
      );
      tx.add("SELECT CASE WHEN changes()=1 THEN 1 ELSE abs(-9223372036854775808) END");
      if (!s) {
        await countFailure();
        return null;
      }
      return {
        id,
        status: "approved",
        session: projectSession(s, true),
        issuedTokenSealed: str(row, "issued_token_sealed"),
      } as const;
    });
  }
  async authenticateSession(tokenHash: string, nowIso: string, nowMs: number) {
    const s = await this.first(
      `UPDATE tf_v1_login_sessions SET last_used_at=max(coalesce(last_used_at,created_at),?)
      WHERE token_hash=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?) RETURNING *`,
      iso(nowIso),
      tokenHash,
      new Date(nowMs).toISOString(),
    );
    return s && projectSession(s, true);
  }
  listSessions(
    principal: string,
    p: Omit<Paging, "principal"> & { actor?: string; currentSessionId?: string },
  ) {
    return this.page(
      { ...p, principal },
      "/login/sessions",
      "SELECT * FROM tf_v1_login_sessions",
      ["created_at", "id"],
      false,
      [{ name: "actor", column: "actor", value: p.actor }],
      (r) => projectSession(r, r.id === p.currentSessionId),
      stmt(
        "revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)",
        new Date(p.nowMs).toISOString(),
      ),
    );
  }
  async revokeSession(principal: string, sessionId: string, nowIso: string) {
    return (
      (
        await this.sql.run(
          "UPDATE tf_v1_login_sessions SET revoked_at=coalesce(revoked_at,?) WHERE principal=? AND id=?",
          [iso(nowIso), principal, sessionId],
        )
      ).changes === 1
    );
  }
  async revokeAllSessions(
    principal: string,
    nowIso: string,
    options: { readonly actor?: string } = {},
  ): Promise<number> {
    const now = iso(nowIso);
    const result = await this.sql.run(
      `UPDATE tf_v1_login_sessions SET revoked_at=? WHERE principal=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)${
        options.actor !== undefined ? " AND actor=?" : ""
      }`,
      options.actor !== undefined ? [now, principal, now, options.actor] : [now, principal, now],
    );
    return result.changes;
  }

  private fundingWrite(
    tx: Mutation,
    p: FundingInput,
    kind: "open" | "fund",
    status: "pending" | "succeeded",
    extendSeconds: number | null,
  ) {
    tx.add(
      `INSERT INTO tf_v1_allowance_fundings (attempt_id,principal,allowance_id,kind,status,amount_scaled,extend_seconds,next_action_json,created_at,updated_at,retain_until_ms,dispatch_possible)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      p.attemptId,
      p.principal,
      p.allowanceId,
      kind,
      status,
      parseAllowanceAmount(p.amount).toString(),
      extendSeconds,
      status === "pending" && p.nextAction ? JSON.stringify(p.nextAction) : null,
      iso(p.nowIso),
      iso(p.nowIso),
      p.retainUntilMs,
      Number(p.nextAction != null),
    );
  }
  private receiptWrite(
    tx: Mutation,
    principal: string,
    allowanceId: string | null,
    r: ReceiptInput,
    settling = false,
  ) {
    const subtotal = parseDecimalAmount(r.subtotal),
      tax = parseDecimalAmount(r.taxAmount),
      total = parseDecimalAmount(r.total);
    if (addDecimal(subtotal, tax) !== total) throw invalidSpec();
    if (r.kind === "invoice")
      appendInvoiceBound(
        tx,
        principal,
        allowanceId,
        r.asset,
        iso(r.issuedAt),
        r.taxMode === "inclusive" ? total : subtotal,
        settling,
      );
    tx.add(
      `INSERT INTO tf_v1_receipts (id,principal,allowance_id,kind,asset,subtotal_scaled,tax_scaled,total_scaled,tax_mode,receipt_url,issued_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      r.id,
      principal,
      allowanceId,
      r.kind,
      r.asset,
      subtotal.toString(),
      tax.toString(),
      total.toString(),
      r.taxMode,
      r.url,
      iso(r.issuedAt),
    );
  }
  async createAllowanceAndFundingAtomic(p: OpenAllowanceInput) {
    const now = iso(p.nowIso),
      active = p.status === "succeeded",
      window = p.windowSeconds ?? null;
    if (window !== null && (!Number.isSafeInteger(window) || window < 1)) throw invalidSpec();
    if (p.receipt && (!active || p.receipt.kind !== "funding" || p.receipt.asset !== p.asset))
      throw invalidSpec();
    await this.admitting(p.idempotency, async (tx) => {
      tx.add(
        `INSERT INTO tf_v1_allowances (id,principal,method,asset,state,max_amount_scaled,spent_amount_scaled,held_amount_scaled,window_seconds,window_started_at,expires_at,
        next_action_json,client_reference,billing_model,refund_policy,receipt_url,created_at,updated_at,public_visible) VALUES (?,?,?,?,?,?,'0','0',?,?,?,?,?,?,?,?,?,?,?)`,
        p.allowanceId,
        p.principal,
        p.method,
        p.asset,
        active ? "active" : "pending",
        active ? parseAllowanceAmount(p.amount).toString() : "0",
        window,
        active && window !== null ? now : null,
        active && window !== null ? afterSeconds(now, window) : null,
        !active && p.nextAction ? JSON.stringify(p.nextAction) : null,
        p.clientReference ?? null,
        p.billingModel,
        p.refundPolicy ?? null,
        p.receipt?.url ?? null,
        now,
        now,
        Number(!p.unpublished || active),
      );
      this.fundingWrite(tx, p, "open", p.status, null);
      if (p.receipt) this.receiptWrite(tx, p.principal, p.allowanceId, p.receipt);
      register(tx, p.idempotency, p.principal, "allowance", p.allowanceId, active ? 200 : 202);
    });
  }
  async getAllowance(
    principal: string,
    id: string,
    options: { includeUnpublished?: boolean } = {},
  ) {
    const row = await this.first(
      `SELECT * FROM tf_v1_allowances WHERE principal=? AND id=? ${options.includeUnpublished ? "" : "AND public_visible=1"}`,
      principal,
      id,
    );
    return row && projectAllowance(row);
  }
  listAllowances(
    p: Paging & {
      status?: Allowance["status"];
      asset?: string;
      method?: string;
      clientReference?: string;
    },
  ) {
    return this.page(
      p,
      "/allowances",
      "SELECT * FROM tf_v1_allowances",
      ["id"],
      false,
      [
        { name: "status", column: "state", value: p.status },
        { name: "asset", column: "asset", value: p.asset },
        { name: "method", column: "method", value: p.method },
        { name: "clientReference", column: "client_reference", value: p.clientReference },
      ],
      projectAllowance,
      stmt("public_visible=1"),
    );
  }
  private checkMethodLimits(a: Row, amount: bigint, extend: number | null, limits: MethodLimits) {
    if (
      limits.maxAmount !== undefined &&
      amount > 0n &&
      balance(a).available + amount > parseDecimalAmount(limits.maxAmount)
    )
      throw invalidSpec();
    if (
      extend !== null &&
      limits.maxWindowSeconds != null &&
      num(a, "window_seconds") + extend > limits.maxWindowSeconds
    )
      throw invalidSpec();
  }
  async createFundingAttemptAtomic(p: TopUpInput) {
    const now = iso(p.nowIso),
      amount = parseAllowanceAmount(p.amount),
      extend = p.extendSeconds ?? null;
    await this.admitting(p.idempotency, async (tx) => {
      const a = await this.allowanceRow(tx, p.principal, p.allowanceId);
      if (
        (a.state !== "active" && a.state !== "exhausted") ||
        (typeof a.expires_at === "string" && a.expires_at <= now)
      )
        throw allowanceStateConflict();
      if (
        addDecimal(scaled(a, "max_amount_scaled"), amount) > MAX_ALLOWANCE_SCALED ||
        (amount === 0n && extend === null)
      )
        throw invalidSpec();
      if (extend !== null) {
        if (!Number.isSafeInteger(extend) || extend < 1 || a.expires_at === null)
          throw invalidSpec();
        afterSeconds(str(a, "expires_at"), extend);
      }
      this.checkMethodLimits(a, amount, extend, p);
      this.fundingWrite(tx, p, "fund", "pending", extend);
      tx.add(
        "UPDATE tf_v1_allowances SET next_action_json=?,updated_at=? WHERE principal=? AND id=?",
        p.nextAction ? JSON.stringify(p.nextAction) : null,
        now,
        p.principal,
        p.allowanceId,
      );
      if (p.idempotency)
        register(tx, p.idempotency, p.principal, "allowance_funding", p.attemptId, 202);
    });
  }
  /** Close may cancel only attempts whose dispatch marker has never committed. */
  async markFundingDispatchPossible(principal: string, allowanceId: string, attemptId: string) {
    return (
      (
        await this.sql.run(
          `UPDATE tf_v1_allowance_fundings SET dispatch_possible=1
       WHERE principal=? AND allowance_id=? AND attempt_id=? AND status='pending'`,
          [principal, allowanceId, attemptId],
        )
      ).changes === 1
    );
  }
  /** Publish an accepted async result together with its durable replay. SQL NULL
   * on the attempt distinguishes an unacknowledged dispatch from rail JSON null. */
  async acknowledgePendingFunding(p: {
    principal: string;
    allowanceId: string;
    attemptId: string;
    nowIso: string;
    nextAction?: NextAction | null;
  }) {
    const now = iso(p.nowIso);
    return this.atomic(async (tx) => {
      const f = await this.pendingFunding(tx, p);
      if (!f) return false;
      const a = await this.allowanceRow(tx, p.principal, p.allowanceId);
      if (p.nextAction !== undefined)
        tx.add(
          "UPDATE tf_v1_allowance_fundings SET next_action_json=?,updated_at=? WHERE attempt_id=?",
          JSON.stringify(p.nextAction),
          now,
          p.attemptId,
        );
      if (a.state === "closing" || a.state === "closed") return false;
      const opening = f.kind === "open";
      tx.add(
        `UPDATE tf_v1_allowances SET public_visible=1,next_action_json=CASE WHEN ? THEN ? ELSE next_action_json END,
        updated_at=max(updated_at,?) WHERE principal=? AND id=?`,
        Number(p.nextAction !== undefined),
        p.nextAction ? JSON.stringify(p.nextAction) : null,
        now,
        p.principal,
        p.allowanceId,
      );
      tx.add(
        `UPDATE tf_v1_idempotency SET response_json='{"accepted":true}' WHERE principal=? AND response_kind=? AND target_id=? AND status_code=202`,
        p.principal,
        opening ? "allowance" : "allowance_funding",
        opening ? p.allowanceId : p.attemptId,
      );
      return true;
    });
  }
  private async pendingFunding(
    tx: Mutation,
    p: Pick<FundingCompletion, "principal" | "allowanceId" | "attemptId">,
  ) {
    return tx.one(
      "SELECT * FROM tf_v1_allowance_fundings WHERE principal=? AND allowance_id=? AND attempt_id=? AND status='pending'",
      p.principal,
      p.allowanceId,
      p.attemptId,
    );
  }
  private finishFunding(
    tx: Mutation,
    p: FundingCompletion,
    f: Row,
    status: "succeeded" | "failed" | "cancelled",
    detail: string | null,
  ) {
    const now = iso(p.nowIso),
      until = Date.parse(now) + p.replayWindowMs;
    tx.add(
      `UPDATE tf_v1_allowance_fundings SET status=?,failure_detail=?,next_action_json=NULL,updated_at=?,retain_until_ms=max(retain_until_ms,?)
      WHERE principal=? AND allowance_id=? AND attempt_id=? AND status='pending'`,
      status,
      detail,
      now,
      until,
      p.principal,
      p.allowanceId,
      p.attemptId,
    );
    const opening = f.kind === "open";
    completeReplay(
      tx,
      p.principal,
      opening ? "allowance" : "allowance_funding",
      opening ? p.allowanceId : p.attemptId,
      status === "succeeded" ? 200 : 402,
      until,
      detail === null ? null : { detail },
    );
  }
  async confirmFundingAttemptAtomic(
    p: FundingCompletion & MethodLimits & { receipt?: ReceiptInput; receiptUrl?: string | null },
  ) {
    const now = iso(p.nowIso);
    return this.atomic(async (tx) => {
      const f = await this.pendingFunding(tx, p);
      if (!f) return false;
      const a = await this.allowanceRow(tx, p.principal, p.allowanceId);
      if (a.state === "closed" || a.rail_ref !== null) throw allowanceStateConflict();
      const closing = a.state === "closing";
      const b = balance(a),
        amount = scaled(f, "amount_scaled"),
        max = addDecimal(b.max, amount);
      if (max > MAX_ALLOWANCE_SCALED) throw invalidSpec();
      if (!closing)
        this.checkMethodLimits(
          a,
          amount,
          f.extend_seconds === null ? null : num(f, "extend_seconds"),
          p,
        );
      let window = a.window_seconds === null ? null : num(a, "window_seconds"),
        start = nullable(a, "window_started_at"),
        end = nullable(a, "expires_at");
      if (!closing && f.kind === "open" && window !== null) {
        start = now;
        end = afterSeconds(start, window);
      }
      if (!closing && f.extend_seconds !== null) {
        if (window === null || end === null) throw invalidSpec();
        const extend = num(f, "extend_seconds");
        window += extend;
        end = afterSeconds(end, extend);
      }
      const resume =
        a.state === "exhausted" &&
        addDecimal(b.available, amount) > 0n &&
        (end === null || end > now);
      const state = a.state === "pending" || resume ? "active" : str(a, "state");
      const intervals = json<StopInterval[]>(a, "stopped_intervals_json");
      if (resume) {
        const last = intervals.at(-1);
        if (last && last.end === null) last.end = now;
      }
      if (p.receipt && (p.receipt.asset !== a.asset || p.receipt.kind !== "funding"))
        throw invalidSpec();
      tx.add(
        `UPDATE tf_v1_allowances SET state=?,max_amount_scaled=?,window_seconds=?,window_started_at=?,expires_at=?,stopped_at=?,stopped_intervals_json=?,
        next_action_json=NULL,failure_message=NULL,public_visible=CASE WHEN state='closing' THEN public_visible ELSE 1 END, meter_overflow_pending=CASE WHEN ? THEN 0 ELSE meter_overflow_pending END,receipt_url=coalesce(?,receipt_url),updated_at=? WHERE principal=? AND id=?`,
        state,
        max.toString(),
        window,
        start,
        end,
        resume ? null : nullable(a, "stopped_at"),
        JSON.stringify(intervals),
        Number(amount > 0n),
        p.receipt?.url ?? p.receiptUrl ?? null,
        now,
        p.principal,
        p.allowanceId,
      );
      if (resume)
        tx.add(
          "UPDATE tf_v1_resource_billing SET exit_deadline=NULL,paused=0,updated_at=? WHERE principal=? AND allowance_id=?",
          now,
          p.principal,
          p.allowanceId,
        );
      if (p.receipt) this.receiptWrite(tx, p.principal, p.allowanceId, p.receipt);
      this.finishFunding(
        tx,
        p,
        f,
        closing ? "cancelled" : "succeeded",
        closing ? "Funding cancelled on close" : null,
      );
      return true;
    });
  }
  async failFundingAttemptAtomic(
    p: FundingCompletion & {
      status?: "failed" | "cancelled";
      failureDetail: string;
      immediateDecline?: boolean;
    },
  ) {
    const now = iso(p.nowIso);
    return this.atomic(async (tx) => {
      const f = await this.pendingFunding(tx, p);
      if (!f) return false;
      const a = await this.allowanceRow(tx, p.principal, p.allowanceId);
      const opening = f.kind === "open";
      const kind = opening ? "allowance" : "allowance_funding";
      const target = opening ? p.allowanceId : p.attemptId;
      const eligible =
        p.immediateDecline &&
        a.state !== "closing" &&
        f.next_action_json === null &&
        (!opening || a.public_visible === 0);
      const accepted =
        eligible &&
        (await tx.one(
          `SELECT 1 AS accepted FROM tf_v1_idempotency WHERE principal=? AND response_kind=?
        AND target_id=? AND json_extract(response_json,'$.accepted')=1 LIMIT 1`,
          p.principal,
          kind,
          target,
        ));
      const immediate = eligible && !accepted;
      if (opening && a.state === "pending") {
        const settlement: AllowanceSettlement = {
          settledAt: now,
          closeReason: "funding_failed",
          finalAmount: "0",
          taxAmount: "0",
          billedAmount: "0",
          refundedAmount: "0",
          receiptUrl: null,
        };
        tx.add(
          `UPDATE tf_v1_allowances SET state='closed',public_visible=?,settlement_json=?,failure_message=?,closed_at=?,stopped_at=?,next_action_json=NULL,updated_at=?
          WHERE principal=? AND id=?`,
          Number(!immediate),
          JSON.stringify(settlement),
          p.failureDetail,
          now,
          now,
          now,
          p.principal,
          p.allowanceId,
        );
      } else
        tx.add(
          "UPDATE tf_v1_allowances SET next_action_json=NULL,failure_message=?,updated_at=? WHERE principal=? AND id=?",
          p.failureDetail,
          now,
          p.principal,
          p.allowanceId,
        );
      this.finishFunding(
        tx,
        p,
        f,
        a.state === "closing" ? "cancelled" : (p.status ?? "failed"),
        a.state === "closing" ? "Funding cancelled on close" : p.failureDetail,
      );
      if (immediate)
        tx.add(
          "DELETE FROM tf_v1_idempotency WHERE principal=? AND response_kind=? AND target_id=? AND status_code=402",
          p.principal,
          kind,
          target,
        );
      return true;
    });
  }
  async requestCloseAllowanceAtomic(p: {
    principal: string;
    allowanceId: string;
    nowIso: string;
    idempotency: IdempotencyRecord;
    immediate?: CloseSettlement;
    stoppedAt?: string;
    onlyIfPending?: boolean;
  }) {
    const now = iso(p.nowIso);
    return this.admitting(p.idempotency, async (tx) => {
      const a = await this.allowanceRow(tx, p.principal, p.allowanceId);
      if (
        (p.onlyIfPending && a.state !== "pending") ||
        (a.state !== "active" && a.state !== "exhausted" && a.state !== "pending")
      )
        throw allowanceStateConflict();
      const funding = await tx.one(
        "SELECT * FROM tf_v1_allowance_fundings WHERE principal=? AND allowance_id=? AND status='pending'",
        p.principal,
        p.allowanceId,
      );
      const stop = iso(p.stoppedAt ?? now);
      if (stop > now) throw invalidRequest();
      if (funding && funding.dispatch_possible === 0)
        this.finishFunding(
          tx,
          {
            ...p,
            attemptId: str(funding, "attempt_id"),
            replayWindowMs: p.idempotency.retainUntilMs - p.idempotency.createdAtMs,
          },
          funding,
          "cancelled",
          "Funding cancelled on close",
        );
      const intervals = json<StopInterval[]>(a, "stopped_intervals_json");
      if (funding?.dispatch_possible === 1) {
        const opening = funding.kind === "open";
        completeReplay(
          tx,
          p.principal,
          opening ? "allowance" : "allowance_funding",
          opening ? p.allowanceId : str(funding, "attempt_id"),
          402,
          Date.parse(now) + (p.idempotency.retainUntilMs - p.idempotency.createdAtMs),
          { detail: "Funding cancelled on close" },
        );
      }
      if (a.stopped_at === null) intervals.push({ start: stop, end: null });
      tx.add(
        `UPDATE tf_v1_allowances SET state='closing',close_requested_at=?,stopped_at=coalesce(stopped_at,?),stopped_intervals_json=?,next_action_json=NULL,updated_at=?
        WHERE principal=? AND id=?`,
        now,
        stop,
        JSON.stringify(intervals),
        now,
        p.principal,
        p.allowanceId,
      );
      this.extendBoundGrace(tx, p.principal, nullable(a, "stopped_at") ?? stop, {
        allowanceId: p.allowanceId,
      });
      register(tx, p.idempotency, p.principal, "allowance_close", p.allowanceId, 202);
      if (p.immediate && funding?.dispatch_possible !== 1) this.closeWrite(tx, a, now, p.immediate);
    });
  }
  private closeWrite(tx: Mutation, a: Row, now: string, p: CloseSettlement) {
    const b = balance(a),
      s = p.settlement,
      principal = str(a, "principal"),
      id = str(a, "id"),
      asset = str(a, "asset");
    if (b.held !== 0n) throw allowanceStateConflict();
    if (
      iso(s.settledAt) !== now ||
      parseDecimalAmount(s.finalAmount) !== b.spent ||
      parseDecimalAmount(s.billedAmount) !== b.spent
    )
      throw invalidSpec();
    const totalTax = parseDecimalAmount(s.taxAmount);
    const tax = subDecimal(totalTax, scaled(a, "tax_total_scaled"));
    const refund = parseDecimalAmount(s.refundedAmount);
    if (refund > b.available || (a.refund_policy === "none" && refund > 0n)) throw invalidSpec();
    const mode = p.taxMode ?? p.receipt?.taxMode ?? "exclusive";
    const supplied = p.receipt;
    if (supplied) {
      if (
        supplied.kind === "funding" ||
        supplied.asset !== asset ||
        supplied.taxMode !== mode ||
        iso(supplied.issuedAt) > now
      )
        throw invalidSpec();
      const basis = parseDecimalAmount(mode === "inclusive" ? supplied.total : supplied.subtotal);
      if (
        supplied.kind === "invoice" &&
        (basis !== b.unbilled || parseDecimalAmount(supplied.taxAmount) !== tax)
      )
        throw invalidSpec();
      if (supplied.kind === "credit_note" && basis !== refund) throw invalidSpec();
      this.receiptWrite(tx, principal, id, supplied, true);
    }
    // A refund credit note does not invoice usage. Record any unapplied usage
    // independently so clearing unbilled and the period's billedSpend agree.
    if (supplied?.kind !== "invoice" && (b.unbilled > 0n || tax > 0n)) {
      const subtotal = mode === "inclusive" ? subDecimal(b.unbilled, tax) : b.unbilled;
      this.receiptWrite(
        tx,
        principal,
        id,
        {
          id: crypto.randomUUID(),
          kind: "invoice",
          asset,
          issuedAt: now,
          subtotal: formatDecimalAmount(subtotal),
          taxAmount: formatDecimalAmount(tax),
          total: formatDecimalAmount(addDecimal(subtotal, tax)),
          url: s.receiptUrl,
          taxMode: mode,
        },
        true,
      );
    } else if (!supplied && refund > 0n) {
      this.receiptWrite(tx, principal, id, {
        id: crypto.randomUUID(),
        kind: "credit_note",
        asset,
        issuedAt: now,
        subtotal: s.refundedAmount,
        taxAmount: "0",
        total: s.refundedAmount,
        url: s.receiptUrl,
        taxMode: mode,
      });
    }
    tx.add(
      `UPDATE tf_v1_allowances SET state='closed',settlement_json=?,closed_at=?,tax_total_scaled=?,unbilled_amount_scaled='0',receipt_url=coalesce(?,receipt_url),updated_at=?
      WHERE principal=? AND id=? AND state='closing' AND held_amount_scaled='0'`,
      JSON.stringify(s),
      now,
      totalTax.toString(),
      s.receiptUrl,
      now,
      principal,
      id,
    );
    completeReplay(tx, principal, "allowance_close", id, 200, Date.parse(now) + p.replayWindowMs);
  }
  async finalizeCloseAllowanceAtomic(
    p: CloseSettlement & { principal: string; allowanceId: string; nowIso: string },
  ) {
    const now = iso(p.nowIso);
    return this.atomic(async (tx) => {
      const a = await this.allowanceRow(tx, p.principal, p.allowanceId);
      if (
        a.state !== "closing" ||
        (await tx.one(
          "SELECT 1 AS pending FROM tf_v1_allowance_fundings WHERE allowance_id=? AND status='pending'",
          p.allowanceId,
        ))
      )
        throw allowanceStateConflict();
      this.closeWrite(tx, a, now, p);
    });
  }
  async getResourceBilling(principal: string, resourceUid: string) {
    const r = await this.first(
      "SELECT * FROM tf_v1_resource_billing WHERE principal=? AND resource_uid=?",
      principal,
      resourceUid,
    );
    return r && projectBilling(r);
  }
  async listResourceBillingsByAllowance(principal: string, allowanceId: string) {
    return (
      await this.sql.query(
        "SELECT * FROM tf_v1_resource_billing WHERE principal=? AND allowance_id=? ORDER BY resource_uid COLLATE BINARY",
        [principal, allowanceId],
      )
    ).map(projectBilling);
  }
  async changeResourceBillingAtomic(p: {
    principal: string;
    uid: string;
    billing: BillingBinding;
    expectedGeneration?: number;
    nowIso: string;
    idempotency: IdempotencyRecord;
  }) {
    const now = iso(p.nowIso);
    await this.admitting(p.idempotency, async (tx) => {
      const r = await this.liveForChange(tx, p);
      await this.reserve(tx, p.principal, p.billing, now);
      const old = await tx.one(
        "SELECT * FROM tf_v1_resource_billing WHERE principal=? AND resource_uid=?",
        p.principal,
        p.uid,
      );
      const history = old ? json<BindingSegment[]>(old, "binding_segments_json") : [];
      const last = history.at(-1);
      if (now < (last?.start ?? str(r, "created_at"))) throw invalidSpec();
      if (last) {
        // The reverse race matters too: a reading can commit while a switch
        // with an earlier timestamp is waiting. An immutable charge cannot
        // subsequently be assigned to a different half-open binding segment.
        if (
          await tx.one(
            `SELECT 1 AS recorded FROM tf_v1_usage_records WHERE principal=? AND resource_uid=?
          AND kind='metered' AND (period_end>? OR period_start>=?) LIMIT 1`,
            p.principal,
            p.uid,
            now,
            now,
          )
        ) {
          throw temporarilyUnavailable({
            detail: "A meter reading has already reached the proposed billing switch",
          });
        }
        last.end = now;
      }
      this.writeBinding(tx, p.principal, p.uid, p.billing, now, history);
      tx.add(
        "UPDATE tf_v1_resources SET generation=generation+1 WHERE principal=? AND uid=? AND deleted_at IS NULL AND busy_operation IS NULL AND generation=?",
        p.principal,
        p.uid,
        num(r, "generation"),
      );
      register(tx, p.idempotency, p.principal, "resource_billing", p.uid, 200);
    });
  }
  /**
   * Atomically rebind live, confirmed, non-explicitly-paused resources from an expired
   * or exhausted Allowance onto an active replacement Allowance without bumping Resource
   * generation. Preserves immutable metered binding segments and clears billing-driven
   * exit_deadline/paused flags.
   */
  async rebindResourcesToAllowanceAtomic(p: {
    principal: string;
    fromAllowanceId: string;
    toAllowanceId: string;
    nowIso: string;
    limit?: number;
  }): Promise<number> {
    if (p.fromAllowanceId === p.toAllowanceId) return 0;
    const now = iso(p.nowIso);
    const limit = p.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1) throw invalidRequest();
    const candidates = await this.sql.query(
      `SELECT b.resource_uid
       FROM tf_v1_resource_billing b
       JOIN tf_v1_resources r ON r.uid = b.resource_uid AND r.principal = b.principal
       WHERE b.principal = ?
         AND b.allowance_id = ?
         AND b.pricing <> 'free'
         AND r.deleted_at IS NULL
         AND r.confirmed_generation IS NOT NULL
         AND r.busy_operation IS NULL
         AND (b.paused = 0 OR b.exit_deadline IS NOT NULL)
       ORDER BY b.resource_uid COLLATE BINARY
       LIMIT ?`,
      [p.principal, p.fromAllowanceId, limit],
    );
    let rebound = 0;
    for (const candidate of candidates) {
      const uid = str(candidate, "resource_uid");
      const moved = await this.atomic(async (tx) => {
        const target = await tx.one(
          "SELECT * FROM tf_v1_allowances WHERE principal=? AND id=?",
          p.principal,
          p.toAllowanceId,
        );
        if (
          target?.state !== "active" ||
          (target.expires_at !== null && str(target, "expires_at") <= now) ||
          balance(target).available <= 0n
        ) {
          return false;
        }
        const resource = await tx.one(
          "SELECT uid,deleted_at,confirmed_generation,busy_operation FROM tf_v1_resources WHERE principal=? AND uid=?",
          p.principal,
          uid,
        );
        if (
          !resource ||
          resource.deleted_at !== null ||
          resource.confirmed_generation === null ||
          resource.busy_operation !== null
        ) {
          return false;
        }
        const billing = await tx.one(
          "SELECT * FROM tf_v1_resource_billing WHERE principal=? AND resource_uid=?",
          p.principal,
          uid,
        );
        if (
          !billing ||
          billing.allowance_id !== p.fromAllowanceId ||
          billing.pricing === "free" ||
          (billing.paused === 1 && billing.exit_deadline === null)
        ) {
          return false;
        }
        const history = json<BindingSegment[]>(billing, "binding_segments_json");
        const last = history.at(-1);
        if (!last || last.allowanceId !== p.fromAllowanceId || now < last.start) {
          return false;
        }
        if (
          await tx.one(
            `SELECT 1 AS recorded FROM tf_v1_usage_records WHERE principal=? AND resource_uid=?
             AND kind='metered' AND (period_end>? OR period_start>=?) LIMIT 1`,
            p.principal,
            uid,
            now,
            now,
          )
        ) {
          return false;
        }
        const nextSegments: BindingSegment[] = [
          ...history.slice(0, -1),
          { ...last, end: now },
          { ...last, allowanceId: p.toAllowanceId, start: now, end: null },
        ];
        tx.add(
          `UPDATE tf_v1_resource_billing
           SET allowance_id=?,binding_segments_json=?,exit_deadline=NULL,paused=0,updated_at=?
           WHERE principal=? AND resource_uid=? AND allowance_id=?`,
          p.toAllowanceId,
          JSON.stringify(nextSegments),
          now,
          p.principal,
          uid,
          p.fromAllowanceId,
        );
        return true;
      });
      if (moved) rebound += 1;
    }
    return rebound;
  }
  // Stopping an Allowance and confirming/unblocking a Resource both establish
  // the minimum exit window in the same commit, including after a worker crash.
  private extendBoundGrace(
    tx: Mutation,
    principal: string,
    start: string,
    target: { uid: string } | { allowanceId: string },
  ) {
    const byResource = "uid" in target;
    tx.add(
      `UPDATE tf_v1_resource_billing AS b SET exit_deadline=max(coalesce(exit_deadline,''),
        coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', max(?,coalesce(
          (SELECT a.stopped_at FROM tf_v1_allowances a WHERE a.id=b.allowance_id),'')), '+' || json_extract(binding_segments_json,'$[#-1].exitGraceSeconds') || ' seconds'),'9999-12-31T23:59:59.999Z')),
        updated_at=max(updated_at,?) WHERE principal=? AND ${byResource ? "resource_uid" : "allowance_id"}=?
        AND json_extract(binding_segments_json,'$[#-1].exitGraceSeconds') IS NOT NULL
        AND NOT (b.paused = 1 AND b.exit_deadline IS NULL)
        AND EXISTS (SELECT 1 FROM tf_v1_allowances a WHERE a.id=b.allowance_id AND a.state IN ('exhausted','closing','closed'))
        AND EXISTS (SELECT 1 FROM tf_v1_resources r WHERE r.uid=b.resource_uid AND r.deleted_at IS NULL AND r.confirmed_generation IS NOT NULL)`,
      start,
      start,
      principal,
      byResource ? target.uid : target.allowanceId,
    );
  }
  async setResourceExitGrace(
    principal: string,
    resourceUid: string,
    exitDeadline: string | null,
    paused: boolean,
    nowIso: string,
  ) {
    return (
      (
        await this.sql.run(
          `UPDATE tf_v1_resource_billing AS b SET exit_deadline=CASE WHEN
          EXISTS (SELECT 1 FROM tf_v1_allowances a WHERE a.id=b.allowance_id AND a.state='active')
          OR exit_deadline IS NULL THEN ? ELSE max(exit_deadline,coalesce(?,exit_deadline)) END,
          paused=?,updated_at=? WHERE principal=? AND resource_uid=? AND allowance_id IS NOT NULL AND updated_at<=? AND EXISTS
      (SELECT 1 FROM tf_v1_resources r WHERE r.uid=resource_uid AND r.principal=? AND r.confirmed_generation IS NOT NULL AND r.deleted_at IS NULL)`,
          [
            exitDeadline === null ? null : iso(exitDeadline),
            exitDeadline === null ? null : iso(exitDeadline),
            Number(paused),
            iso(nowIso),
            principal,
            resourceUid,
            iso(nowIso),
            principal,
          ],
        )
      ).changes === 1
    );
  }
  private writeBalance(
    tx: Mutation,
    a: Row,
    held: bigint,
    charge: bigint,
    mayExhaust: boolean,
    now: string,
  ) {
    const b = balance(a),
      spent = addDecimal(b.spent, charge);
    if (addDecimal(spent, held) > b.max) throw allowanceExhausted();
    const overflow =
      a.state === "active" &&
      spent + held === b.max &&
      (mayExhaust || a.meter_overflow_pending === 1);
    const exhaust = overflow && held === 0n;
    const intervals = json<StopInterval[]>(a, "stopped_intervals_json");
    if (exhaust) intervals.push({ start: now, end: null });
    const next = {
      ...a,
      held_amount_scaled: held.toString(),
      spent_amount_scaled: spent.toString(),
      unbilled_amount_scaled: addDecimal(b.unbilled, charge).toString(),
      state: exhaust ? "exhausted" : str(a, "state"),
      stopped_at: exhaust ? now : nullable(a, "stopped_at"),
      stopped_intervals_json: JSON.stringify(intervals),
      meter_overflow_pending: Number(overflow && held > 0n),
    };
    tx.add(
      `UPDATE tf_v1_allowances SET held_amount_scaled=?,spent_amount_scaled=?,unbilled_amount_scaled=?,state=?,stopped_at=?,stopped_intervals_json=?,meter_overflow_pending=?,updated_at=? WHERE principal=? AND id=?`,
      next.held_amount_scaled,
      next.spent_amount_scaled,
      next.unbilled_amount_scaled,
      next.state,
      next.stopped_at,
      next.stopped_intervals_json,
      next.meter_overflow_pending,
      now,
      str(a, "principal"),
      str(a, "id"),
    );
    if (exhaust) this.extendBoundGrace(tx, str(a, "principal"), now, { allowanceId: str(a, "id") });
    return next;
  }
  private readingLookup(p: MeterReading) {
    return stmt(
      `SELECT 1 AS found FROM tf_v1_meter_readings WHERE principal=? AND resource_uid=? AND dedupe_key=?
      UNION ALL SELECT 1 FROM tf_v1_usage_records WHERE principal=? AND resource_uid=? AND dedupe_key=? LIMIT 1`,
      p.principal,
      p.resourceUid,
      p.dedupeKey,
      p.principal,
      p.resourceUid,
      JSON.stringify(["metered", p.dedupeKey]),
    );
  }
  async hasMeteredMeasurement(p: MeterReading) {
    const lookup = this.readingLookup(p);
    return (await this.sql.query(lookup.sql, lookup.params)).length > 0;
  }
  recordMeteredUsageAtomic(p: MeteredUsageInput) {
    return this.recordMeteredUsageSegmentsAtomic(p, [p]);
  }
  async recordMeteredUsageSegmentsAtomic(
    parent: MeterReading,
    segments: readonly MeteredUsageInput[],
  ) {
    return this.atomic(async (tx) => {
      const lookup = this.readingLookup(parent);
      if (await tx.one(lookup.sql, ...(lookup.params ?? []))) return false;
      const r = await tx.one(
        `SELECT r.created_at,b.binding_segments_json FROM tf_v1_resources r JOIN tf_v1_resource_billing b ON b.resource_uid=r.uid
        WHERE r.principal=? AND r.uid=?`,
        parent.principal,
        parent.resourceUid,
      );
      if (!r) throw referenceNotFound();
      tx.add(
        "INSERT INTO tf_v1_meter_readings(principal,resource_uid,dedupe_key) VALUES (?,?,?)",
        parent.principal,
        parent.resourceUid,
        parent.dedupeKey,
      );
      const balances = new Map<string, Row>();
      for (const [index, p] of segments.entries()) {
        if (
          p.principal !== parent.principal ||
          p.resourceUid !== parent.resourceUid ||
          p.dedupeKey !== parent.dedupeKey
        )
          throw invalidSpec();
        const start = iso(p.periodStart),
          end = iso(p.periodEnd),
          now = iso(p.recordedAt);
        if (
          start < str(r, "created_at") ||
          start > end ||
          end > now ||
          !/^(0|[1-9][0-9]{0,17})$/.test(p.quantity)
        )
          throw invalidSpec();
        const a =
          balances.get(p.allowanceId) ?? (await this.allowanceRow(tx, p.principal, p.allowanceId));
        if (a.asset !== p.asset) throw invalidSpec();
        if (a.rail_ref !== null || a.state === "closed" || a.state === "pending")
          throw allowanceStateConflict();
        const segment = json<BindingSegment[]>(r, "binding_segments_json").find(
          (s) => s.start <= start && (s.end === null || (start < s.end && end <= s.end)),
        );
        if (
          segment?.pricing !== "metered" ||
          segment.allowanceId !== p.allowanceId ||
          segment.offering.id !== p.offering.id ||
          segment.offering.revision !== p.offering.revision
        )
          throw invalidSpec();
        // The meter supplies already-partitioned integer readings. A late reading
        // is admissible only if its entire interval belonged to this binding.
        const stops = json<StopInterval[]>(a, "stopped_intervals_json");
        if (
          stops.some(
            (s) =>
              (start === end ? start >= s.start : end > s.start) &&
              (s.end === null || start < s.end),
          ) ||
          (typeof a.expires_at === "string" && (start >= a.expires_at || end > a.expires_at))
        )
          throw allowanceStateConflict();
        if (
          await tx.one(
            `SELECT 1 AS stopped FROM tf_v1_operations d WHERE d.principal=? AND d.resource_uid=? AND d.action='delete'
        AND (d.created_at<? OR d.created_at<=?) AND NOT EXISTS (
          SELECT 1 FROM tf_v1_operations u WHERE u.resource_uid=d.resource_uid AND u.generation>d.generation AND u.action='update' AND u.status='succeeded' AND u.updated_at<=?
        ) LIMIT 1`,
            p.principal,
            p.resourceUid,
            end,
            start,
            start,
          )
        )
          throw dependencyConflict();
        const amount = p.tariff
          ? await this.meteredIntervalCharge(tx, p, p.tariff, start, end)
          : parseDecimalAmount(p.amount);
        if (p.quantity === "0" && amount !== 0n) throw invalidSpec();
        const b = balance(a),
          capped = amount > b.available ? b.available : amount;
        balances.set(
          p.allowanceId,
          this.writeBalance(tx, a, b.held, capped, amount > b.available, now),
        );
        tx.add(
          `INSERT INTO tf_v1_usage_records (id,principal,allowance_id,resource_uid,offering_id,offering_revision,kind,component_id,meter,quantity,amount_scaled,asset,period_start,period_end,created_at,dedupe_key)
        VALUES (?,?,?,?,?,?,'metered',?,?,?,?,?,?,?,?,?)`,
          p.id,
          p.principal,
          p.allowanceId,
          p.resourceUid,
          p.offering.id,
          p.offering.revision,
          p.componentId,
          p.meter,
          p.quantity,
          capped.toString(),
          p.asset,
          start,
          end,
          now,
          JSON.stringify(["metered-segment", p.principal, p.resourceUid, parent.dedupeKey, index]),
        );
      }
      return true;
    });
  }
  private async meteredIntervalCharge(
    tx: Mutation,
    p: MeteredUsageInput,
    tariff: NonNullable<MeteredUsageInput["tariff"]>,
    start: string,
    end: string,
  ) {
    const key = [
      p.principal,
      p.resourceUid,
      p.allowanceId,
      p.offering.id,
      p.offering.revision,
      p.componentId,
      p.meter,
      start,
      end,
    ];
    const row = await tx.one(
      `SELECT quantity FROM tf_v1_meter_quantities WHERE principal=? AND resource_uid=? AND allowance_id=? AND offering_id=?
      AND offering_revision=? AND component_id=? AND meter=? AND period_start=? AND period_end=?`,
      ...key,
    );
    const before = row ? scaled(row, "quantity") : 0n;
    const after = before + BigInt(p.quantity);
    tx.add(
      `INSERT INTO tf_v1_meter_quantities(principal,resource_uid,allowance_id,offering_id,offering_revision,component_id,meter,period_start,period_end,quantity)
      VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET quantity=excluded.quantity`,
      ...key,
      after.toString(),
    );
    if (
      !Number.isInteger(tariff.billingPrecision) ||
      tariff.billingPrecision < 0 ||
      tariff.billingPrecision > 8 ||
      !/^[1-9][0-9]{0,17}$/.test(tariff.unitQuantity)
    )
      throw invalidSpec();
    const unit = 10n ** BigInt(8 - tariff.billingPrecision),
      denominator = BigInt(tariff.unitQuantity) * unit,
      price = parseDecimalAmount(tariff.unitPrice);
    // Keep the full rational numerator, including when a reading far exceeds its Allowance cap.
    const rounded = (q: bigint) => ((q * price + denominator - 1n) / denominator) * unit;
    return rounded(after) - rounded(before);
  }
  listUsageRecords(
    p: Paging & {
      allowanceId: string;
      resourceUid?: string;
      kind?: UsageRecord["kind"];
      from?: string;
      to?: string;
    },
  ) {
    const from = p.from === undefined ? undefined : iso(p.from),
      to = p.to === undefined ? undefined : iso(p.to);
    if (from !== undefined && to !== undefined && from > to) throw invalidRequest();
    return this.page(
      p,
      "/allowances/usage",
      "SELECT * FROM tf_v1_usage_records",
      ["created_at", "id"],
      false,
      [
        { name: "allowanceId", column: "allowance_id", value: p.allowanceId },
        { name: "resourceUid", column: "resource_uid", value: p.resourceUid },
        { name: "kind", column: "kind", value: p.kind === "action" ? "operation" : p.kind },
        { name: "from", column: "created_at", op: ">=", value: from },
        { name: "to", column: "created_at", op: "<", value: to },
      ],
      projectUsage,
      stmt("kind IN ('metered','operation')"),
    );
  }
  async recordReceipt(p: ReceiptInput & { principal: string; allowanceId: string | null }) {
    await this.atomic(async (tx) => {
      if (p.allowanceId !== null) {
        const a = await this.allowanceRow(tx, p.principal, p.allowanceId);
        if (a.asset !== p.asset) throw invalidSpec();
        if (p.kind === "invoice" && a.rail_ref !== null) throw allowanceStateConflict();
        const invoiced =
          p.kind === "invoice"
            ? parseDecimalAmount(p.taxMode === "inclusive" ? p.total : p.subtotal)
            : 0n;
        const unbilled = subDecimal(scaled(a, "unbilled_amount_scaled"), invoiced);
        const tax = addDecimal(
          scaled(a, "tax_total_scaled"),
          p.kind === "invoice" ? parseDecimalAmount(p.taxAmount) : 0n,
        );
        tx.add(
          "UPDATE tf_v1_allowances SET unbilled_amount_scaled=?,tax_total_scaled=?,receipt_url=coalesce(?,receipt_url),updated_at=? WHERE principal=? AND id=?",
          unbilled.toString(),
          tax.toString(),
          p.url,
          iso(p.issuedAt),
          p.principal,
          p.allowanceId,
        );
      }
      this.receiptWrite(tx, p.principal, p.allowanceId, p);
    });
  }
  async getBillingSummary(
    principal: string,
    p: { periodStart: string; periodEnd: string; asOf: string; latestReceiptsLimit: number },
  ): Promise<BillingSummary> {
    const start = iso(p.periodStart),
      end = iso(p.periodEnd),
      asOf = iso(p.asOf);
    if (start >= end || !Number.isSafeInteger(p.latestReceiptsLimit) || p.latestReceiptsLimit < 0)
      throw invalidRequest();
    const publicReceipt =
      "NOT EXISTS(SELECT 1 FROM tf_v1_allowances a WHERE a.id=tf_v1_receipts.allowance_id AND a.public_visible=0)";
    const [allowances, usage, invoiced, latest] = await this.sql.batch([
      stmt(
        "SELECT asset,state,max_amount_scaled,held_amount_scaled,spent_amount_scaled,unbilled_amount_scaled FROM tf_v1_allowances WHERE principal=? AND public_visible=1",
        principal,
      ),
      groupedSpend(
        "SELECT rowid AS ledger_row,asset,amount_scaled FROM tf_v1_usage_records WHERE principal=? AND created_at>=? AND created_at<? AND kind IN ('operation','metered')",
        principal,
        start,
        end,
      ),
      groupedSpend(
        `SELECT rowid AS ledger_row,asset,CASE WHEN tax_mode='inclusive' THEN total_scaled ELSE subtotal_scaled END AS amount_scaled FROM tf_v1_receipts WHERE principal=? AND kind='invoice' AND issued_at>=? AND issued_at<? AND ${publicReceipt}`,
        principal,
        start,
        end,
      ),
      stmt(
        `SELECT * FROM tf_v1_receipts WHERE principal=? AND issued_at<=? AND ${publicReceipt} ORDER BY issued_at COLLATE BINARY DESC,id COLLATE BINARY DESC LIMIT ?`,
        principal,
        asOf,
        p.latestReceiptsLimit,
      ),
    ]);
    if (!allowances || !usage || !invoiced || !latest) throw temporarilyUnavailable();
    const totals = new Map<
      string,
      { available: bigint; estimated: bigint; billed: bigint; active: number }
    >();
    function currency(asset: string) {
      let entry = totals.get(asset);
      if (!entry) {
        entry = { available: 0n, estimated: 0n, billed: 0n, active: 0 };
        totals.set(asset, entry);
      }
      return entry;
    }
    for (const a of allowances.rows) {
      const entry = currency(str(a, "asset"));
      if (a.state === "active") {
        entry.available = addDecimal(entry.available, balance(a).available);
        entry.active++;
      }
    }
    for (const r of usage.rows) {
      const entry = currency(str(r, "asset"));
      entry.estimated = addDecimal(entry.estimated, groupedAmount(r));
    }
    for (const r of invoiced.rows) {
      const entry = currency(str(r, "asset"));
      entry.billed = addDecimal(entry.billed, groupedAmount(r));
    }
    return {
      principal,
      periodStart: start,
      periodEnd: end,
      asOf,
      currencies: [...totals.keys()].sort().map((asset) => {
        const t = currency(asset);
        return {
          asset,
          estimatedSpend: formatDecimalAmount(t.estimated),
          billedSpend: formatDecimalAmount(t.billed),
          availableBalance: formatDecimalAmount(t.available),
          activeAllowances: t.active,
        };
      }),
      latestReceipts: latest.rows.map(projectReceipt),
    };
  }
  /** Bounded garbage collection for expired replay, rate-limit, terminal operations, and custody rows. */
  async gcExpiredState(
    nowMs: number,
    limit = 256,
  ): Promise<{
    readonly idempotency: number;
    readonly approvalJournal: number;
    readonly operations: number;
    readonly cronMatches: number;
    readonly invocations: number;
    readonly authTokens: number;
    readonly loginSessions: number;
    readonly loginPending: number;
  }> {
    if (!Number.isSafeInteger(nowMs)) throw invalidRequest();
    const batchLimit = Math.max(1, Math.min(256, Math.trunc(limit)));
    const authCleanupLimit = Math.min(200, batchLimit);
    const nowIso = new Date(nowMs).toISOString();
    const optionalTables = [
      "auth_tokens",
      "tf_v1_login_sessions",
      "tf_v1_login_pending",
      "tf_v1_worker_native_effects",
      "tf_v1_worker_native_deletions",
      "tf_v1_worker_version_configured_inputs",
      "tf_v1_custom_domains",
      "tf_v1_actor_namespace_custody",
      "tf_v1_workflow_custody",
      "tf_v1_artifact_progress",
      "tf_v1_edge_kv_native_custody",
      "tf_v1_worker_cron_matches",
      "tf_v1_worker_invocations",
    ] as const;
    const present = new Set(
      (
        await this.sql.query(
          `SELECT name FROM sqlite_schema WHERE type='table' AND name IN (${optionalTables.map(() => "?").join(",")})`,
          [...optionalTables],
        )
      ).map((row) => String(row.name)),
    );

    // 1. Expired non-in-flight idempotency registrations.
    const idem = await this.sql.run(
      `DELETE FROM tf_v1_idempotency
       WHERE rowid IN (
         SELECT i.rowid FROM tf_v1_idempotency i
         WHERE i.retain_until_ms<=? AND NOT ${inFlight}
         ORDER BY i.retain_until_ms,i.rowid
         LIMIT ?
       )`,
      [nowMs, batchLimit],
    );

    // 2. Expired login-approval rate-limit windows in tf_v1_payment_rail_journal.
    const approvalCutoff = nowMs - 120_000;
    const approval = await this.sql.run(
      `DELETE FROM tf_v1_payment_rail_journal
       WHERE key IN (
         SELECT key FROM tf_v1_payment_rail_journal
         WHERE key>='approval:' AND key<'approval;'
           AND CAST(json_extract(value_json,'$.windowStart') AS INTEGER)<?
         ORDER BY key
         LIMIT ?
       )`,
      [approvalCutoff, batchLimit],
    );
    // 2b. Stale or settled artifact fetch retry counters in tf_v1_payment_rail_journal.
    const retryCutoff = nowMs - 86_400_000;
    await this.sql.run(
      `DELETE FROM tf_v1_payment_rail_journal
       WHERE key IN (
         SELECT j.key FROM tf_v1_payment_rail_journal j
         WHERE j.key>='artifact-fetch-retry:' AND j.key<'artifact-fetch-retry;'
           AND (
             CAST(json_extract(j.value_json,'$.updatedAtMs') AS INTEGER)<?
             OR NOT EXISTS (
               SELECT 1 FROM tf_v1_operations o
               WHERE o.id=substr(j.key, 22) AND o.status='pending'
             )
           )
         ORDER BY j.key
         LIMIT ?
       )`,
      [retryCutoff, batchLimit],
    );
    // 2c. Expired single-use federated OIDC jti replay guards in tf_v1_payment_rail_journal.
    await this.sql.run(
      `DELETE FROM tf_v1_payment_rail_journal
       WHERE key IN (
         SELECT key FROM tf_v1_payment_rail_journal
         WHERE key>='federated-jti:' AND key<'federated-jti;'
           AND CAST(json_extract(value_json,'$.expiresAtMs') AS INTEGER)<=?
         ORDER BY key
         LIMIT ?
       )`,
      [nowMs, batchLimit],
    );

    // 3. Expired terminal operations with no remaining live/FK references.
    const opExclusions: string[] = [
      "NOT EXISTS (SELECT 1 FROM tf_v1_resources r WHERE r.principal=o.principal AND r.uid=o.resource_uid AND r.busy_operation=o.id)",
      "NOT EXISTS (SELECT 1 FROM tf_v1_idempotency i WHERE i.principal=o.principal AND i.response_kind='operation' AND i.target_id=o.id)",
      "NOT EXISTS (SELECT 1 FROM tf_v1_private_inputs p WHERE p.operation_id=o.id)",
    ];
    if (present.has("tf_v1_worker_native_effects"))
      opExclusions.push(
        "NOT EXISTS (SELECT 1 FROM tf_v1_worker_native_effects t WHERE t.operation_id=o.id)",
      );
    if (present.has("tf_v1_worker_native_deletions"))
      opExclusions.push(
        "NOT EXISTS (SELECT 1 FROM tf_v1_worker_native_deletions t WHERE t.operation_id=o.id)",
      );
    if (present.has("tf_v1_worker_version_configured_inputs"))
      opExclusions.push(
        "NOT EXISTS (SELECT 1 FROM tf_v1_worker_version_configured_inputs t WHERE t.operation_id=o.id)",
      );
    if (present.has("tf_v1_custom_domains"))
      opExclusions.push(
        "NOT EXISTS (SELECT 1 FROM tf_v1_custom_domains t WHERE t.active_operation_id=o.id)",
      );
    if (present.has("tf_v1_actor_namespace_custody"))
      opExclusions.push(
        "NOT EXISTS (SELECT 1 FROM tf_v1_actor_namespace_custody t WHERE t.operation_id=o.id)",
      );
    if (present.has("tf_v1_workflow_custody"))
      opExclusions.push(
        "NOT EXISTS (SELECT 1 FROM tf_v1_workflow_custody t WHERE t.operation_id=o.id)",
      );
    if (present.has("tf_v1_artifact_progress"))
      opExclusions.push(
        "NOT EXISTS (SELECT 1 FROM tf_v1_artifact_progress t WHERE t.operation_id=o.id)",
      );
    if (present.has("tf_v1_edge_kv_native_custody"))
      opExclusions.push(
        "NOT EXISTS (SELECT 1 FROM tf_v1_edge_kv_native_custody t WHERE t.operation_id=o.id OR t.source_operation_id=o.id)",
      );
    const ops = await this.sql.run(
      `DELETE FROM tf_v1_operations
       WHERE id IN (
         SELECT o.id FROM tf_v1_operations o
         WHERE o.status IN ('succeeded','failed') AND o.retain_until_ms<=?
           AND ${opExclusions.join(" AND ")}
         ORDER BY o.retain_until_ms,o.id
         LIMIT ?
       )`,
      [nowMs, batchLimit],
    );

    // 4. Old terminal cron matches (> 7d) before invocation GC so freed invocation FKs can be reaped.
    let cronMatches = 0;
    if (present.has("tf_v1_worker_cron_matches")) {
      const cronCutoff = nowMs - 7 * 86_400_000;
      const result = await this.sql.run(
        `DELETE FROM tf_v1_worker_cron_matches
         WHERE rowid IN (
           SELECT rowid FROM tf_v1_worker_cron_matches
           WHERE status IN ('succeeded','failed') AND updated_at_ms<?
           ORDER BY updated_at_ms,rowid
           LIMIT ?
         )`,
        [cronCutoff, batchLimit],
      );
      cronMatches = result.changes;
    }

    // 5. Old retired/fenced worker invocations (> 24h), respecting active-delete trigger & cron FK.
    let invocations = 0;
    if (present.has("tf_v1_worker_invocations")) {
      const invCutoff = nowMs - 86_400_000;
      const cronGuard = present.has("tf_v1_worker_cron_matches")
        ? "AND NOT EXISTS (SELECT 1 FROM tf_v1_worker_cron_matches m WHERE m.invocation_id=i.invocation_id)"
        : "";
      const result = await this.sql.run(
        `DELETE FROM tf_v1_worker_invocations
         WHERE invocation_id IN (
           SELECT i.invocation_id FROM tf_v1_worker_invocations i
           WHERE i.phase IN ('retired','lease_expired_fenced')
             AND i.retired_at_ms IS NOT NULL AND i.retired_at_ms<?
             ${cronGuard}
           ORDER BY i.retired_at_ms,i.invocation_id
           LIMIT ?
         )`,
        [invCutoff, batchLimit],
      );
      invocations = result.changes;
    }

    // 6. Bounded cleanup of expired auth_tokens, tf_v1_login_sessions, and tf_v1_login_pending (<= 200 each).
    let authTokens = 0;
    if (present.has("auth_tokens")) {
      const result = await this.sql.run(
        `DELETE FROM auth_tokens
         WHERE secret_digest IN (
           SELECT secret_digest FROM auth_tokens
           WHERE expires_at <= ?
           ORDER BY expires_at, secret_digest
           LIMIT ?
         )`,
        [nowIso, authCleanupLimit],
      );
      authTokens = result.changes;
    }

    let loginSessions = 0;
    if (present.has("tf_v1_login_sessions")) {
      const result = await this.sql.run(
        `DELETE FROM tf_v1_login_sessions
         WHERE id IN (
           SELECT id FROM tf_v1_login_sessions
           WHERE expires_at IS NOT NULL AND expires_at <= ?
           ORDER BY expires_at, id
           LIMIT ?
         )`,
        [nowIso, authCleanupLimit],
      );
      loginSessions = result.changes;
    }

    let loginPending = 0;
    if (present.has("tf_v1_login_pending")) {
      const result = await this.sql.run(
        `DELETE FROM tf_v1_login_pending
         WHERE id IN (
           SELECT id FROM tf_v1_login_pending
           WHERE expires_at_ms <= ?
           ORDER BY expires_at_ms, id
           LIMIT ?
         )`,
        [nowMs, authCleanupLimit],
      );
      loginPending = result.changes;
    }

    return {
      idempotency: idem.changes,
      approvalJournal: approval.changes,
      operations: ops.changes,
      cronMatches,
      invocations,
      authTokens,
      loginSessions,
      loginPending,
    };
  }
}
function toBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) {
    const out = new Uint8Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      const byte: unknown = value[i];
      if (typeof byte !== "number" || !Number.isInteger(byte) || byte < 0 || byte > 255)
        return null;
      out[i] = byte;
    }
    return out;
  }
  return null;
}
function moduleExportsAllNames(source: string, names: readonly string[]): boolean {
  const stripped = source.replace(/\/\*[\s\S]*?\*\//gu, " ").replace(/\/\/[^\n]*/gu, " ");
  // Conservative: wildcard re-exports may satisfy names from another file in the bundle.
  if (/\bexport\s*\*\s*(?:as\s+[A-Za-z_$][A-Za-z0-9_$]*\s+)?from\b/u.test(stripped)) return true;
  const exported = new Set<string>();
  const decl =
    /\bexport\s+(?:default\s+)?(?:abstract\s+)?(?:(?:async\s+)?function\*?|class|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gu;
  for (const match of stripped.matchAll(decl)) {
    if (match[1]) exported.add(match[1]);
  }
  const braces = /\bexport\s*\{([^}]*)\}/gu;
  for (const match of stripped.matchAll(braces)) {
    const body = match[1] ?? "";
    for (const part of body.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const asMatch = /\bas\s+([A-Za-z_$][A-Za-z0-9_$]*)$/u.exec(trimmed);
      if (asMatch?.[1]) exported.add(asMatch[1]);
      else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(trimmed)) exported.add(trimmed);
    }
  }
  return names.every((name) => exported.has(name));
}
interface StopInterval {
  start: string;
  end: string | null;
}
export function createTakoformV1Store(options: StoreOptions) {
  return new TakoformV1Store(options);
}
