/** Settlement Profile policy. The store owns the atomic cap, hold and ledger transitions. */
import { type Clock, type JsonObject, type Sql, SqlError, type SqlStatement } from "../ports.ts";
import { checkVisibleIdempotency } from "./core-engine.ts";
import { listEdgeFormDefinitions } from "./edge-forms.ts";
import {
  computeTaxRounded,
  DECIMAL_SCALE,
  formatDecimalAmount,
  isIso4217Currency,
  MAX_ALLOWANCE_SCALED,
  MAX_DECIMAL_SCALED,
  MoneyOverflowError,
  mulQuantityRateCeil,
  parseDecimalAmount,
} from "./money.ts";
import {
  allowanceExhausted,
  allowanceStateConflict,
  forbidden,
  generationMismatch,
  invalidRequest,
  invalidSpec,
  notFound,
  offeringChanged,
  paymentFailed,
  referenceNotFound,
  resourceBusy,
  temporarilyUnavailable,
  unauthenticated,
} from "./problem.ts";
import type {
  BillingBinding,
  CreateResourceInput,
  IdempotencyRecord,
  ReceiptInput,
  RequestFingerprint,
  StoredResourceBilling,
  TakoformV1Store,
} from "./store.ts";
import { createTakoformV1Store } from "./store.ts";
import type {
  Allowance,
  AllowanceSettlement,
  BillingSummary,
  FormSupport,
  Offering,
  OfferingRef,
  Operation,
  Page,
  PaymentMethodSupport,
  PrincipalInfo,
  Resource,
  SettlementDiscovery,
  TakoformV1AuthAction,
  TakoformV1PaymentRailAdapter,
  TakoformV1PaymentRailResult,
  TakoformV1PrincipalAuth,
} from "./types.ts";
import {
  decodeCursor,
  encodeCursor,
  isExactUrl,
  isIdempotencyKey,
  isIdentifier,
  isPlainObject,
  isSafeBrowserUrl,
  isTimestamp,
  isWithinYear9999,
  ownGet,
  parseTimestampMs,
} from "./validation.ts";

export interface TakoformV1SettlementEngineOptions {
  store: TakoformV1Store;
  sql: Sql;
  cursorKey: Uint8Array;
  auth: Pick<TakoformV1PrincipalAuth, "authorize">;
  clock?: Clock;
  offerings: readonly Offering[];
  historicalOfferings?: readonly Offering[];
  paymentRails: readonly TakoformV1PaymentRailAdapter[];
  retiredPaymentRails?: readonly TakoformV1PaymentRailAdapter[];
  forms?: readonly FormSupport[];
  publicOfferings: boolean;
  termsUrl: string;
  taxMode: Offering["taxMode"];
  reconcileLimitSeconds: number;
  usageDelayLimitSeconds: number;
  maxPageSize?: number;
  replayWindowSeconds?: number;
  /** Statutory tax rate in DECIMAL_SCALE units, for example 0.1 is a 10% rate. */
  taxRate?: string;
  taxPrecision?: number;
  isIncludedEligible?: (
    principal: PrincipalInfo,
    offering: Offering,
    allowance: Allowance,
  ) => boolean | Promise<boolean>;
  /** For externally buffered meters, positively acknowledge the final pre-stop readings. */
  meteringDrained?: (principal: PrincipalInfo, allowance: Allowance) => Promise<boolean>;
  /** Required for Payment Methods with a variable, non-refundable processor fee. */
  refundAfterRailFees?: (allowance: Allowance) => string;
}

export interface SettlementMutationOptions {
  idempotencyKey: string;
  requestFingerprint: RequestFingerprint;
  expectedGeneration?: number;
}

interface Paging {
  limit?: number;
  cursor?: string;
}
interface AllowancePageQuery extends Paging {
  status?: string;
  asset?: string;
  method?: string;
  clientReference?: string;
}
interface OfferingPageQuery extends Paging {
  principal?: PrincipalInfo;
  form?: string;
  interface?: string;
  asset?: string;
  pricing?: string;
}
type AllowanceOutcome = { status: 200 | 202; allowance: Allowance };
type ResourceHold = NonNullable<CreateResourceInput["hold"]>;
type BindingPlan = { billing: BillingBinding; hold?: ResourceHold };
type CloseReason = AllowanceSettlement["closeReason"];
const allowanceStates = ["pending", "active", "exhausted", "closing", "closed"] as const;

function fields(value: unknown, keys: readonly string[]) {
  if (!isPlainObject(value) || Object.keys(value).some((k) => !keys.includes(k)))
    throw invalidRequest();
  const extensions = ownGet(value, "extensions");
  if (extensions !== undefined) {
    if (!isPlainObject(extensions) || !Object.keys(extensions).every(isExactUrl))
      throw invalidRequest();
    if (Object.keys(extensions).length) throw invalidSpec();
  }
}
function referenceText(value: unknown): value is string {
  return (
    typeof value === "string" && Array.from(value).length <= 128 && !/[\uD800-\uDFFF]/u.test(value)
  );
}
function identifier(value: unknown): string {
  if (!isIdentifier(value)) throw invalidRequest();
  return value;
}
function decimal(value: unknown): bigint {
  if (typeof value !== "string") throw invalidRequest();
  try {
    return parseDecimalAmount(value);
  } catch {
    throw invalidRequest();
  }
}
function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}
function offeringRef(value: unknown): OfferingRef {
  fields(value, ["id", "revision"]);
  return { id: identifier(ownGet(value, "id")), revision: identifier(ownGet(value, "revision")) };
}
function rangeCheck(amount: bigint, support: PaymentMethodSupport) {
  if (
    amount > MAX_ALLOWANCE_SCALED ||
    amount < parseDecimalAmount(support.minAmount) ||
    amount > parseDecimalAmount(support.maxAmount)
  )
    throw invalidSpec();
}

export class TakoformV1SettlementEngine {
  private readonly active = new Map<string, Offering>();
  private readonly revisions = new Map<string, Map<string, Offering>>();
  private readonly forms: readonly FormSupport[];
  private readonly store: TakoformV1Store;
  private readonly sql: Sql;
  private readonly clock: Clock;
  private readonly replayMs: number;
  private readonly maxPageSize: number;
  private readonly taxRate: bigint;
  private readonly taxPrecision: number;
  private readonly rails: readonly TakoformV1PaymentRailAdapter[];
  private readonly retainedRails: readonly TakoformV1PaymentRailAdapter[];

  constructor(private readonly options: TakoformV1SettlementEngineOptions) {
    this.store = options.store;
    this.sql = options.sql;
    this.clock = options.clock ?? (() => new Date());
    this.replayMs = (options.replayWindowSeconds ?? 86400) * 1000;
    this.maxPageSize = options.maxPageSize ?? 100;
    this.forms = options.forms ?? listEdgeFormDefinitions();
    this.taxRate = parseDecimalAmount(options.taxRate ?? "0");
    this.taxPrecision = options.taxPrecision ?? 8;
    this.rails = [...options.paymentRails];
    this.retainedRails = [...this.rails, ...(options.retiredPaymentRails ?? [])];
    if (
      !positiveInteger(options.reconcileLimitSeconds) ||
      !positiveInteger(options.usageDelayLimitSeconds) ||
      !isSafeBrowserUrl(options.termsUrl) ||
      !options.cursorKey.length ||
      !positiveInteger(this.maxPageSize) ||
      !positiveInteger(this.replayMs) ||
      !Number.isInteger(this.taxPrecision) ||
      this.taxPrecision < 0 ||
      this.taxPrecision > 8
    )
      throw new TypeError("Invalid Settlement configuration");
    const methods = new Set<string>();
    for (const { support } of this.rails) {
      const key = JSON.stringify([support.method, support.asset]);
      if (
        methods.has(key) ||
        !isExactUrl(support.method) ||
        !isIso4217Currency(support.asset) ||
        parseDecimalAmount(support.minAmount) > parseDecimalAmount(support.maxAmount) ||
        parseDecimalAmount(support.maxAmount) > MAX_ALLOWANCE_SCALED ||
        (support.maxWindowSeconds !== null && !positiveInteger(support.maxWindowSeconds)) ||
        (support.billingModel === "authorize_capture" &&
          (support.supportsStanding || support.maxWindowSeconds === null))
      )
        throw new TypeError("Invalid Payment Method configuration");
      methods.add(key);
    }
    for (const o of options.offerings) {
      if (
        this.active.has(o.id) ||
        o.acceptedMethods.some((m) => !methods.has(JSON.stringify([m, o.asset])))
      )
        throw new TypeError("Invalid active Offering");
      this.active.set(o.id, this.addRevision(o));
    }
    for (const o of options.historicalOfferings ?? []) this.addRevision(o);
  }

  private addRevision(o: Offering) {
    const revisions = this.revisions.get(o.id) ?? new Map<string, Offering>();
    if (
      revisions.has(o.revision) ||
      !isIdentifier(o.id) ||
      !isIdentifier(o.revision) ||
      !isExactUrl(o.form) ||
      !isIso4217Currency(o.asset) ||
      !isSafeBrowserUrl(o.termsUrl) ||
      o.taxMode !== this.options.taxMode ||
      !positiveInteger(o.exitGraceSeconds) ||
      !Number.isInteger(o.billingPrecision) ||
      o.billingPrecision < 0 ||
      o.billingPrecision > 8 ||
      new Set(o.components.map((c) => c.id)).size !== o.components.length ||
      new Set(o.acceptedMethods).size !== o.acceptedMethods.length ||
      !o.acceptedMethods.every(isExactUrl) ||
      (o.pricing === "free"
        ? o.components.length !== 0 || o.acceptedMethods.length !== 0
        : !o.acceptedMethods.length)
    )
      throw new TypeError("Invalid Offering revision");
    const components = new Set<string>();
    for (const c of o.components) {
      const key = c.kind === "action" ? c.action : c.meter;
      const price = parseDecimalAmount(c.kind === "action" ? c.price : c.unitPrice);
      if (
        !isIdentifier(c.id) ||
        components.has(key) ||
        (o.pricing !== "metered" && price > 0n) ||
        (c.kind === "metered" && (!isExactUrl(c.meter) || !/^[1-9]\d{0,17}$/.test(c.unitQuantity)))
      )
        throw new TypeError("Invalid tariff component");
      components.add(key);
    }
    const snapshot = Object.freeze({
      ...o,
      acceptedMethods: Object.freeze([...o.acceptedMethods]),
      components: Object.freeze(o.components.map((c) => Object.freeze({ ...c }))),
    });
    revisions.set(o.revision, snapshot);
    this.revisions.set(o.id, revisions);
    return snapshot;
  }

  getSettlementDiscovery(): SettlementDiscovery {
    const { publicOfferings, taxMode, termsUrl, reconcileLimitSeconds, usageDelayLimitSeconds } =
      this.options;
    return {
      publicOfferings,
      taxMode,
      termsUrl,
      reconcileLimitSeconds,
      usageDelayLimitSeconds,
      paymentMethods: this.rails.map((r) => ({ ...r.support })),
    };
  }

  private paging(p: Paging) {
    const limit = ownGet(p, "limit") ?? this.maxPageSize;
    const cursor = ownGet(p, "cursor");
    if (
      !positiveInteger(limit) ||
      limit > this.maxPageSize ||
      (cursor !== undefined && typeof cursor !== "string")
    )
      throw invalidRequest();
    return { limit, ...(cursor !== undefined && { cursor }), nowMs: this.clock().getTime() };
  }

  async listOfferings(query: OfferingPageQuery = {}): Promise<Page<Offering>> {
    fields(query, ["limit", "cursor", "principal", "form", "interface", "asset", "pricing"]);
    const paging = this.paging(query);
    const form = ownGet(query, "form"),
      iface = ownGet(query, "interface"),
      asset = ownGet(query, "asset"),
      pricing = ownGet(query, "pricing");
    if (
      (form !== undefined && !isExactUrl(form)) ||
      (iface !== undefined && !isExactUrl(iface)) ||
      (asset !== undefined && !isIso4217Currency(asset)) ||
      (pricing !== undefined &&
        pricing !== "free" &&
        pricing !== "metered" &&
        pricing !== "included")
    )
      throw invalidRequest();
    const principal = this.options.publicOfferings
      ? "public"
      : ownGet(ownGet(query, "principal"), "principal");
    if (typeof principal !== "string" || !principal) throw unauthenticated();
    const normalizedFilters: JsonObject = {
      ...(form && { form }),
      ...(iface && { interface: iface }),
      ...(asset && { asset }),
      ...(pricing && { pricing }),
    };
    const context = { route: "/offerings", sort: "id:asc", principal, normalizedFilters };
    const last =
      paging.cursor === undefined
        ? undefined
        : await decodeCursor(this.options.cursorKey, paging.cursor, context, paging.nowMs);
    if (last !== undefined && !isIdentifier(last)) throw invalidRequest();
    const all = [...this.active.values()]
      .filter(
        (o) =>
          (last === undefined || o.id > last) &&
          (!form || o.form === form) &&
          (!asset || o.asset === asset) &&
          (!pricing || o.pricing === pricing) &&
          (!iface || this.forms.some((f) => f.form === o.form && f.interfaces.includes(iface))),
      )
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const items = all.slice(0, paging.limit);
    const end = items.at(-1);
    return {
      items,
      nextCursor:
        end && all.length > items.length
          ? await encodeCursor(this.options.cursorKey, context, end.id, paging.nowMs + 3600000)
          : null,
    };
  }

  getOfferingRevision(id: string, revision: string, principal?: PrincipalInfo): Offering {
    if (!this.options.publicOfferings && !principal) throw unauthenticated();
    return this.pinnedOffering(id, revision);
  }
  private pinnedOffering(id: string, revision: string): Offering {
    identifier(id);
    identifier(revision);
    const offering = this.revisions.get(id)?.get(revision);
    if (!offering) throw notFound();
    return offering;
  }
  isOfferingActive(id: string, revision: string) {
    return this.active.get(id)?.revision === revision;
  }
  resolveOffering(ref: OfferingRef): Offering {
    const { id, revision } = offeringRef(ref);
    if (!this.revisions.has(id)) throw referenceNotFound();
    if (!this.isOfferingActive(id, revision)) throw offeringChanged();
    return this.pinnedOffering(id, revision);
  }

  private async allow(p: PrincipalInfo, action: TakoformV1AuthAction) {
    if (!(await this.options.auth.authorize(p, action))) throw forbidden();
  }
  private async allowance(p: PrincipalInfo, id: string, reference = false) {
    const a = await this.store.getAllowance(p.principal, identifier(id));
    if (!a || !(await this.options.auth.authorize(p, { kind: "allowance.read", allowance: a })))
      throw reference ? referenceNotFound() : notFound();
    return a;
  }
  private async raw(p: PrincipalInfo, id: string) {
    const a = await this.store.getAllowance(p.principal, id);
    if (!a) throw notFound();
    return a;
  }
  private async redact(p: PrincipalInfo, a: Allowance) {
    return a.nextAction &&
      !(await this.options.auth.authorize(p, { kind: "allowance.fund", allowance: a }))
      ? { ...a, nextAction: null }
      : a;
  }
  private rail(method: string, asset: string, retained = false) {
    return (retained ? this.retainedRails : this.rails).find(
      (r) => r.support.method === method && r.support.asset === asset,
    );
  }
  private record(
    p: PrincipalInfo,
    m: SettlementMutationOptions,
    kind: IdempotencyRecord["responseKind"],
    target: string,
    status: number,
  ): IdempotencyRecord {
    const now = this.clock().getTime();
    return {
      ...m.requestFingerprint,
      principal: p.principal,
      key: m.idempotencyKey,
      responseKind: kind,
      targetId: target,
      statusCode: status,
      response: null,
      createdAtMs: now,
      retainUntilMs: now + this.replayMs,
    };
  }
  private async closeRecord(p: PrincipalInfo, m: SettlementMutationOptions, id: string) {
    const record = this.record(p, m, "allowance_close", id, 202);
    const [funding] = await this.sql.query(
      "SELECT created_at,retain_until_ms FROM tf_v1_allowance_fundings WHERE principal=? AND allowance_id=? AND status='pending'",
      [p.principal, id],
    );
    if (funding) {
      const originalWindow =
        Number(funding.retain_until_ms) - Date.parse(String(funding.created_at));
      record.retainUntilMs = Math.max(record.retainUntilMs, record.createdAtMs + originalWindow);
    }
    return record;
  }
  private async replay(p: PrincipalInfo, m: SettlementMutationOptions) {
    if (!isIdempotencyKey(m.idempotencyKey)) throw invalidRequest();
    const check = await checkVisibleIdempotency(
      {
        store: this.store,
        sql: this.sql,
        authorize: (principal, action) => this.options.auth.authorize(principal, action),
      },
      p,
      m.idempotencyKey,
      m.requestFingerprint,
      this.clock().getTime(),
    );
    return check.kind === "hit" ? check.record : null;
  }
  private async outcome(
    p: PrincipalInfo,
    m: SettlementMutationOptions,
    id: string,
  ): Promise<AllowanceOutcome> {
    const a = await this.allowance(p, id);
    const record = await this.replay(p, m);
    if (!record) throw temporarilyUnavailable();
    if (record.statusCode === 402) {
      const detail = ownGet(record.response, "detail");
      throw paymentFailed({ detail: typeof detail === "string" ? detail : "Funding failed" });
    }
    return { status: record.statusCode === 202 ? 202 : 200, allowance: await this.redact(p, a) };
  }

  async openAllowance(
    p: PrincipalInfo,
    input: unknown,
    m: SettlementMutationOptions,
  ): Promise<AllowanceOutcome> {
    const replay = await this.replay(p, m);
    if (replay) return this.outcome(p, m, replay.targetId);
    fields(input, [
      "method",
      "asset",
      "maxAmount",
      "windowSeconds",
      "clientReference",
      "extensions",
    ]);
    const method = ownGet(input, "method"),
      asset = ownGet(input, "asset"),
      window = ownGet(input, "windowSeconds") ?? null;
    const reference = ownGet(input, "clientReference");
    if (
      !isExactUrl(method) ||
      !isIso4217Currency(asset) ||
      (reference !== undefined && !referenceText(reference))
    )
      throw invalidRequest();
    const rail = this.rail(method, asset);
    if (!rail) throw invalidSpec();
    await this.allow(p, { kind: "allowance.create", method });
    const amount = decimal(ownGet(input, "maxAmount"));
    rangeCheck(amount, rail.support);
    const now = this.clock();
    if (
      window === null
        ? !rail.support.supportsStanding
        : !positiveInteger(window) ||
          (rail.support.maxWindowSeconds !== null && window > rail.support.maxWindowSeconds) ||
          !isWithinYear9999(now.getTime() + window * 1000)
    )
      throw invalidSpec();
    const allowanceId = crypto.randomUUID(),
      attemptId = crypto.randomUUID();
    const record = this.record(p, m, "allowance", allowanceId, 202);
    await this.store.createAllowanceAndFundingAtomic({
      principal: p.principal,
      allowanceId,
      attemptId,
      method,
      asset,
      billingModel: rail.support.billingModel,
      refundPolicy: rail.support.refundPolicy,
      status: "pending",
      amount: formatDecimalAmount(amount),
      windowSeconds: window as number | null,
      clientReference: reference ?? null,
      nowIso: now.toISOString(),
      retainUntilMs: record.retainUntilMs,
      idempotency: record,
    });
    await this.advanceFunding(p, await this.raw(p, allowanceId), attemptId, true);
    return this.outcome(p, m, allowanceId);
  }

  async fundAllowance(
    p: PrincipalInfo,
    id: string,
    input: unknown,
    m: SettlementMutationOptions,
  ): Promise<AllowanceOutcome> {
    let a = await this.allowance(p, id);
    if (await this.replay(p, m)) return this.outcome(p, m, id);
    await this.allow(p, { kind: "allowance.fund", allowance: a });
    fields(input, ["addAmount", "extendSeconds", "extensions"]);
    a = await this.expireIfDue(p, a);
    const rail = this.rail(a.method, a.asset);
    if (!rail || (a.status !== "active" && a.status !== "exhausted"))
      throw allowanceStateConflict();
    const add = ownGet(input, "addAmount"),
      extend = ownGet(input, "extendSeconds");
    const amount = add === undefined ? 0n : decimal(add);
    if (add === undefined && extend === undefined) throw invalidSpec();
    if (add !== undefined) {
      if (
        !rail.support.supportsTopUp ||
        amount <= 0n ||
        parseDecimalAmount(a.availableAmount) + amount >
          parseDecimalAmount(rail.support.maxAmount) ||
        parseDecimalAmount(a.maxAmount) + amount > MAX_ALLOWANCE_SCALED
      )
        throw invalidSpec();
      rangeCheck(amount, rail.support);
    }
    if (
      extend !== undefined &&
      (!positiveInteger(extend) ||
        a.windowSeconds === null ||
        !a.windowExpiresAt ||
        !isWithinYear9999(Date.parse(a.windowExpiresAt) + extend * 1000) ||
        (rail.support.maxWindowSeconds !== null &&
          a.windowSeconds + extend > rail.support.maxWindowSeconds))
    )
      throw invalidSpec();
    const attemptId = crypto.randomUUID();
    const record = this.record(p, m, "allowance_funding", attemptId, 202);
    await this.store.createFundingAttemptAtomic({
      principal: p.principal,
      allowanceId: id,
      attemptId,
      amount: formatDecimalAmount(amount),
      ...(extend !== undefined && { extendSeconds: extend }),
      nowIso: this.clock().toISOString(),
      retainUntilMs: record.retainUntilMs,
      idempotency: record,
    });
    await this.advanceFunding(p, a, attemptId, true);
    return this.outcome(p, m, id);
  }

  // Supplement a store mutation with a guard/cleanup in the very same D1 batch.
  // Neither the accepted measurement nor a terminal payment failure can be
  // observed between the store commit and its associated policy decision.
  private guardedStore(before: readonly SqlStatement[], after: readonly SqlStatement[] = []) {
    const sql = this.sql;
    return createTakoformV1Store({
      cursorKey: this.options.cursorKey,
      sql: {
        query: (q, params) => sql.query(q, params),
        run: (q, params) => sql.run(q, params),
        batch: async (statements) =>
          (await sql.batch([...before, ...statements, ...after])).slice(
            before.length,
            before.length + statements.length,
          ),
      },
    });
  }

  private async advanceFunding(p: PrincipalInfo, a: Allowance, attemptId: string, initial = false) {
    const [row] = await this.sql.query(
      "SELECT kind,amount_scaled,extend_seconds,next_action_json,created_at,retain_until_ms FROM tf_v1_allowance_fundings WHERE principal=? AND allowance_id=? AND attempt_id=? AND status='pending'",
      [p.principal, a.id, attemptId],
    );
    if (!row) return;
    const rail = this.rail(a.method, a.asset, true);
    if (!rail) throw temporarilyUnavailable();
    const amount = formatDecimalAmount(BigInt(String(row.amount_scaled)));
    const context = { principal: p, allowanceId: a.id, attemptId, idempotencyKey: attemptId };
    // SQL NULL marks a durable but unacknowledged intent. Re-drive the original
    // rail command with its stable key even after a restart before first send.
    // JSON "null" represents an acknowledged pending result with no nextAction.
    const unacknowledged = row.next_action_json === null;
    let result: TakoformV1PaymentRailResult;
    try {
      if (!unacknowledged) result = await rail.reconcile(context, a);
      else if (row.kind === "open")
        result = await rail.open(context, {
          method: a.method,
          asset: a.asset,
          maxAmount: amount,
          windowSeconds: a.windowSeconds,
          ...(a.clientReference !== null && { clientReference: a.clientReference }),
        });
      else
        result = await rail.fund(context, a, {
          ...(amount !== "0" && { addAmount: amount }),
          ...(typeof row.extend_seconds === "number" && { extendSeconds: row.extend_seconds }),
        });
    } catch {
      // A transport error cannot establish a decline or that the rail accepted
      // the intent. A later poll retries with the same provider identity.
      return;
    }
    const completedAt = this.clock();
    const nowIso = completedAt.toISOString();
    if (
      row.kind === "fund" &&
      a.windowExpiresAt !== null &&
      Date.parse(a.windowExpiresAt) <= completedAt.getTime()
    ) {
      // Funding evidence can arrive after expiry, including while fund() or
      // reconcile() is awaiting the processor. Stop before applying any cap or
      // extension. The close rail reconciles any already-transferred funds.
      const current = await this.expireIfDue(p, await this.raw(p, a.id));
      if (current.status === "closing") {
        await this.finalizeClosingAllowanceIfReady(p, current);
        return;
      }
      if (current.status === "closed") return;
    }
    const completion = {
      ...context,
      principal: p.principal,
      nowIso,
      replayWindowMs: Math.max(
        this.replayMs,
        Number(row.retain_until_ms) - Date.parse(String(row.created_at)),
      ),
    };
    if (result.status === "pending") {
      const action = result.nextAction;
      if (
        action &&
        ((action.kind === "redirect" && !action.url) ||
          (action.url !== undefined && !isSafeBrowserUrl(action.url)))
      )
        throw temporarilyUnavailable();
      const json = JSON.stringify(action);
      await this.sql.batch([
        {
          sql: "UPDATE tf_v1_allowance_fundings SET next_action_json=?,updated_at=? WHERE principal=? AND allowance_id=? AND attempt_id=? AND status='pending'",
          params: [json, nowIso, p.principal, a.id, attemptId],
        },
        {
          sql: `UPDATE tf_v1_allowances SET next_action_json=?,updated_at=? WHERE principal=? AND id=? AND EXISTS
          (SELECT 1 FROM tf_v1_allowance_fundings WHERE principal=? AND allowance_id=? AND attempt_id=? AND status='pending')`,
          params: [action ? json : null, nowIso, p.principal, a.id, p.principal, a.id, attemptId],
        },
      ]);
    } else if (result.status === "confirmed") {
      if (result.receiptUrl !== null && !isSafeBrowserUrl(result.receiptUrl))
        throw temporarilyUnavailable();
      const receipt: ReceiptInput = {
        id: crypto.randomUUID(),
        asset: a.asset,
        kind: "funding",
        issuedAt: nowIso,
        subtotal: amount,
        taxAmount: "0",
        total: amount,
        url: result.receiptUrl,
        taxMode: "none",
      };
      await this.store.confirmFundingAttemptAtomic({ ...completion, receipt });
    } else {
      const immediate = initial && unacknowledged;
      const store = immediate
        ? this.guardedStore(
            [],
            [
              {
                sql: "DELETE FROM tf_v1_idempotency WHERE principal=? AND response_kind=? AND target_id=? AND status_code=402",
                params: [
                  p.principal,
                  row.kind === "open" ? "allowance" : "allowance_funding",
                  row.kind === "open" ? a.id : attemptId,
                ],
              },
            ],
          )
        : this.store;
      const changed = await store.failFundingAttemptAtomic({
        ...completion,
        failureDetail: result.detail,
      });
      if (changed && immediate) throw paymentFailed({ detail: result.detail });
    }
  }

  async completePendingFunding(
    p: PrincipalInfo,
    allowanceId: string,
    attemptId: string,
  ): Promise<Allowance> {
    const a = await this.expireIfDue(p, await this.raw(p, identifier(allowanceId)));
    if (a.status === "closing") return this.finalizeClosingAllowanceIfReady(p, a);
    await this.advanceFunding(p, a, identifier(attemptId));
    return this.raw(p, allowanceId);
  }

  private async expireIfDue(p: PrincipalInfo, a: Allowance) {
    if (a.status !== "active" && a.status !== "exhausted") return a;
    const now = this.clock().getTime();
    let expiry = a.windowExpiresAt;
    if (a.status === "exhausted" && a.stoppedAt) {
      const [row] = await this.sql.query(
        `SELECT max(b.exit_deadline) AS last_exit FROM tf_v1_resource_billing b JOIN tf_v1_resources r ON r.uid=b.resource_uid
         WHERE b.principal=? AND b.allowance_id=? AND r.confirmed_generation IS NOT NULL AND r.deleted_at IS NULL`,
        [p.principal, a.id],
      );
      const graceEnd = typeof row?.last_exit === "string" ? row.last_exit : a.stoppedAt;
      if (expiry === null || graceEnd < expiry) expiry = graceEnd;
    }
    if (!expiry || Date.parse(expiry) > now) return a;
    // This namespace cannot collide with a client key. The internal record
    // supplies durable close identity and reason, including after a restart.
    const m: SettlementMutationOptions = {
      idempotencyKey: `@expiry/${a.id}`,
      requestFingerprint: {
        method: "INTERNAL",
        routePath: "expiry",
        queryCanonical: "",
        expectedGeneration: null,
        bodyFingerprint: "expiry",
        privateInputsHmac: "internal",
      },
    };
    try {
      // Recheck the actual time boundary in the transaction that stops funding.
      // Concurrent /fund can extend the window or reactivate the Allowance.
      const store = this.guardedStore([
        {
          sql: `SELECT CASE WHEN EXISTS (SELECT 1 FROM tf_v1_allowances a
        WHERE principal=? AND id=? AND ((state IN ('active','exhausted') AND expires_at=?) OR
        (state='exhausted' AND stopped_at=? AND NOT EXISTS (SELECT 1 FROM tf_v1_resource_billing b
        JOIN tf_v1_resources r ON r.uid=b.resource_uid WHERE b.allowance_id=a.id AND r.deleted_at IS NULL
        AND r.confirmed_generation IS NOT NULL AND b.exit_deadline>?)))) THEN 1 ELSE json('expiry changed') END`,
          params: [p.principal, a.id, expiry, a.stoppedAt, expiry],
        },
      ]);
      await store.requestCloseAllowanceAtomic({
        principal: p.principal,
        allowanceId: a.id,
        nowIso: expiry,
        idempotency: await this.closeRecord(p, m, a.id),
      });
    } catch (e) {
      const current = await this.raw(p, a.id);
      if (
        current.status !== "closing" &&
        current.status !== "closed" &&
        !(e instanceof SqlError && /malformed JSON/i.test(e.message))
      )
        throw e;
    }
    return this.raw(p, a.id);
  }

  /** Bring the Resource read projection up to its effective billing cutoff.
   * Core read authority does not grant access to funding or checkout data. */
  async reconcileResourceCutoff(p: PrincipalInfo, id: string) {
    const a = await this.raw(p, id);
    const current = await this.expireIfDue(p, a);
    if (
      current.status === "closing" ||
      current.status === "exhausted" ||
      current.status === "closed"
    )
      await this.pauseConfirmed(p, id);
  }
  private async settleDueWindows(p: PrincipalInfo) {
    const rows = await this.sql.query(
      `SELECT id FROM tf_v1_allowances WHERE principal=? AND
      ((state='active' AND expires_at<=?) OR state='exhausted')`,
      [p.principal, this.clock().toISOString()],
    );
    for (const row of rows) {
      const a = await this.expireIfDue(p, await this.raw(p, String(row.id)));
      if (a.status === "closing") {
        await this.pauseConfirmed(p, a.id);
        await this.finalizeClosingAllowanceIfReady(p, a);
      }
    }
  }

  private async pauseConfirmed(p: PrincipalInfo, id: string) {
    // The store atomically computes the deadline on stop, first confirmation
    // and unblock. Guard the pause against a racing /fund or /billing switch.
    await this.sql.run(
      `UPDATE tf_v1_resource_billing SET paused=1 WHERE principal=? AND allowance_id=?
      AND paused=0 AND exit_deadline IS NOT NULL
      AND EXISTS(SELECT 1 FROM tf_v1_allowances WHERE principal=? AND id=? AND state IN ('exhausted','closing','closed'))`,
      [p.principal, id, p.principal, id],
    );
  }

  private async finalizeClosingAllowanceIfReady(
    p: PrincipalInfo,
    a: Allowance,
  ): Promise<Allowance> {
    if (a.status !== "closing" || a.heldAmount !== "0") return a;
    const rail = this.rail(a.method, a.asset, true);
    if (!rail) throw temporarilyUnavailable();
    // Without an external pipeline all readings enter through recordMeteredUsage.
    // Its write-batch guard and the durable cutoff below serialize the last
    // reading with closing, even when the rail acknowledgement is delayed.
    const now = this.clock();
    if (
      this.options.meteringDrained &&
      a.stoppedAt &&
      now.getTime() < Date.parse(a.stoppedAt) + this.options.usageDelayLimitSeconds * 1000 &&
      !(await this.options.meteringDrained(p, a))
    )
      return a;
    const attemptId = `close-${a.id}`;
    await this.sql.run(
      "UPDATE tf_v1_allowances SET rail_ref=? WHERE principal=? AND id=? AND state='closing' AND held_amount_scaled='0' AND rail_ref IS NULL",
      [attemptId, p.principal, a.id],
    );
    a = await this.raw(p, a.id);
    if (a.status !== "closing" || a.heldAmount !== "0") return a;
    const [row] = await this.sql.query(
      `SELECT a.refund_policy,a.tax_total_scaled,i.method AS close_method,
      i.retain_until_ms-i.created_at_ms AS replay_ms FROM tf_v1_allowances a JOIN tf_v1_idempotency i
      ON i.principal=a.principal AND i.target_id=a.id AND i.response_kind='allowance_close'
      WHERE a.principal=? AND a.id=? AND a.rail_ref=?`,
      [p.principal, a.id, attemptId],
    );
    if (!row) throw temporarilyUnavailable();
    const reason: CloseReason = row.close_method === "INTERNAL" ? "expired" : "client_requested";
    const outstanding = parseDecimalAmount(a.chargedAmount) - parseDecimalAmount(a.billedAmount);
    let tax = computeTaxRounded(outstanding, this.taxRate, this.taxPrecision);
    if (this.options.taxMode === "inclusive" && this.taxRate > 0n) {
      const unit = 10n ** BigInt(8 - this.taxPrecision);
      const denom = (DECIMAL_SCALE + this.taxRate) * unit;
      tax = ((2n * outstanding * this.taxRate + denom) / (2n * denom)) * unit;
      if (tax > outstanding) tax = outstanding;
    }
    const taxAmount = formatDecimalAmount(tax + BigInt(String(row.tax_total_scaled)));
    let refunded = 0n;
    if (a.billingModel === "prepaid" && row.refund_policy !== "none") {
      if (row.refund_policy === "minus_rail_fee" && !this.options.refundAfterRailFees)
        throw temporarilyUnavailable();
      refunded =
        row.refund_policy === "minus_rail_fee"
          ? decimal(this.options.refundAfterRailFees?.(a))
          : parseDecimalAmount(a.availableAmount);
      if (refunded > parseDecimalAmount(a.availableAmount)) throw invalidSpec();
    }
    const subtotal = this.options.taxMode === "inclusive" ? outstanding - tax : outstanding;
    const total = formatDecimalAmount(subtotal + tax);
    const context = { principal: p, allowanceId: a.id, attemptId, idempotencyKey: attemptId };
    // close() adapters are idempotent on this write-ahead identity. Re-driving
    // is safe both before first dispatch and after a lost acknowledgement.
    let result: TakoformV1PaymentRailResult;
    try {
      result = await rail.close(context, a);
    } catch {
      return a;
    }
    if (result.status !== "confirmed") {
      if (result.status === "failed")
        await this.sql.run(
          "UPDATE tf_v1_allowances SET failure_message=? WHERE principal=? AND id=? AND state='closing'",
          [result.detail, p.principal, a.id],
        );
      return this.raw(p, a.id);
    }
    if (result.receiptUrl !== null && !isSafeBrowserUrl(result.receiptUrl))
      throw temporarilyUnavailable();
    const settledAt = this.clock().toISOString();
    const settlement: AllowanceSettlement = {
      settledAt,
      closeReason: reason,
      finalAmount: a.chargedAmount,
      taxAmount,
      billedAmount: a.chargedAmount,
      refundedAmount: formatDecimalAmount(refunded),
      receiptUrl: result.receiptUrl,
    };
    try {
      await this.store.finalizeCloseAllowanceAtomic({
        principal: p.principal,
        allowanceId: a.id,
        nowIso: settledAt,
        replayWindowMs: Math.max(this.replayMs, Number(row.replay_ms)),
        taxMode: this.options.taxMode,
        settlement,
        receipt: {
          id: crypto.randomUUID(),
          kind: "invoice",
          taxMode: this.options.taxMode,
          asset: a.asset,
          issuedAt: settledAt,
          subtotal: formatDecimalAmount(subtotal),
          taxAmount: formatDecimalAmount(tax),
          total,
          url: result.receiptUrl,
        },
      });
    } catch (e) {
      if ((await this.raw(p, a.id)).status !== "closed") throw e;
    }
    return this.raw(p, a.id);
  }

  async releaseExpiredOperationHold(p: PrincipalInfo, op: Operation, nowMs: number) {
    if (
      op.settlement?.status !== "held" ||
      nowMs - Date.parse(op.createdAt) < this.options.reconcileLimitSeconds * 1000
    )
      return;
    const { allowanceId, holdAmount } = op.settlement;
    for (let i = 0; i < 12; i++) {
      const a = await this.raw(p, allowanceId);
      const held = parseDecimalAmount(a.heldAmount),
        amount = parseDecimalAmount(holdAmount);
      if (held < amount) return;
      // A terminal worker, a parallel release or another reservation may win.
      // Both writes use the same observed held total and operation ownership.
      const [changed] = await this.sql.batch([
        {
          sql: `UPDATE tf_v1_operations SET settlement_json=json_set(settlement_json,'$.status','released')
          WHERE principal=? AND id=? AND status='pending' AND json_extract(settlement_json,'$.status')='held'
          AND EXISTS (SELECT 1 FROM tf_v1_allowances WHERE principal=? AND id=? AND held_amount_scaled=?)`,
          params: [p.principal, op.id, p.principal, allowanceId, held.toString()],
        },
        {
          sql: "UPDATE tf_v1_allowances SET held_amount_scaled=? WHERE principal=? AND id=? AND changes()=1",
          params: [(held - amount).toString(), p.principal, allowanceId],
        },
      ]);
      if (changed?.changes) {
        if (a.status === "closing") await this.afterOperationSettled(p, allowanceId);
        return;
      }
      if (
        (await this.store.getOperation(p.principal, op.id, nowMs, { ignoreRetention: true }))
          ?.settlement?.status !== "held"
      )
        return;
    }
    throw temporarilyUnavailable();
  }

  async reconcileAllowance(p: PrincipalInfo, id: string): Promise<Allowance> {
    let a = await this.expireIfDue(p, await this.raw(p, identifier(id)));
    if (a.heldAmount !== "0") {
      const rows = await this.sql.query(
        `SELECT id FROM tf_v1_operations WHERE principal=? AND status='pending'
        AND json_extract(settlement_json,'$.allowanceId')=? AND json_extract(settlement_json,'$.status')='held' AND created_at<=?`,
        [
          p.principal,
          id,
          new Date(
            Math.max(
              -62167219200000,
              this.clock().getTime() - this.options.reconcileLimitSeconds * 1000,
            ),
          ).toISOString(),
        ],
      );
      for (const row of rows) {
        const op = await this.store.getOperation(
          p.principal,
          String(row.id),
          this.clock().getTime(),
          { ignoreRetention: true },
        );
        if (op) await this.releaseExpiredOperationHold(p, op, this.clock().getTime());
      }
      if (rows.length) a = await this.raw(p, id);
    }
    if (a.status === "closing" || a.status === "closed" || a.status === "exhausted") {
      await this.pauseConfirmed(p, id);
      if (a.status === "closing") return this.finalizeClosingAllowanceIfReady(p, a);
      if (a.status === "closed") return a;
    }
    const [pending] = await this.sql.query(
      "SELECT attempt_id FROM tf_v1_allowance_fundings WHERE principal=? AND allowance_id=? AND status='pending'",
      [p.principal, id],
    );
    if (pending) return this.completePendingFunding(p, id, String(pending.attempt_id));
    return a;
  }

  async getAllowance(p: PrincipalInfo, id: string) {
    await this.allowance(p, id);
    return this.redact(p, await this.reconcileAllowance(p, id));
  }

  async closeAllowance(
    p: PrincipalInfo,
    id: string,
    m: SettlementMutationOptions,
  ): Promise<AllowanceOutcome> {
    const a = await this.allowance(p, id);
    if (await this.replay(p, m)) {
      await this.reconcileAllowance(p, id);
      return this.outcome(p, m, id);
    }
    await this.allow(p, { kind: "allowance.close", allowance: a });
    const current = await this.expireIfDue(p, a);
    if (current.status === "closed" || current.status === "closing") throw allowanceStateConflict();
    await this.store.requestCloseAllowanceAtomic({
      principal: p.principal,
      allowanceId: id,
      nowIso: this.clock().toISOString(),
      idempotency: await this.closeRecord(p, m, id),
    });
    await this.reconcileAllowance(p, id);
    return this.outcome(p, m, id);
  }

  async listAllowances(p: PrincipalInfo, query: AllowancePageQuery = {}): Promise<Page<Allowance>> {
    await this.allow(p, { kind: "billing.read" });
    fields(query, ["limit", "cursor", "status", "asset", "method", "clientReference"]);
    const paging = this.paging(query);
    const status = ownGet(query, "status") as Allowance["status"] | undefined;
    const method = ownGet(query, "method"),
      asset = ownGet(query, "asset"),
      ref = ownGet(query, "clientReference");
    if (
      (status !== undefined && !allowanceStates.includes(status)) ||
      (method !== undefined && !isExactUrl(method)) ||
      (asset !== undefined && !isIso4217Currency(asset)) ||
      (ref !== undefined && !referenceText(ref))
    )
      throw invalidRequest();
    const filters = {
      ...(status !== undefined && { status }),
      ...(method !== undefined && { method }),
      ...(asset !== undefined && { asset }),
      ...(ref !== undefined && { clientReference: ref }),
    };
    const context = {
      route: "/allowances",
      principal: p.principal,
      sort: "id COLLATE BINARY ASC",
      normalizedFilters: filters,
    };
    await this.settleDueWindows(p);
    const items: Allowance[] = [];
    let cursor = paging.cursor;
    do {
      const page = await this.store.listAllowances({
        principal: p.principal,
        ...filters,
        limit: Math.max(paging.limit + 1, 32),
        nowMs: paging.nowMs,
        ...(cursor !== undefined && { cursor }),
      });
      for (const a of page.items) {
        if (!(await this.options.auth.authorize(p, { kind: "allowance.read", allowance: a })))
          continue;
        const last = items.at(-1);
        if (items.length === paging.limit && last)
          return {
            items,
            nextCursor: await encodeCursor(
              this.options.cursorKey,
              context,
              [last.id],
              paging.nowMs + 3600000,
            ),
          };
        items.push(await this.redact(p, a));
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return { items, nextCursor: null };
  }

  private async bindingPlan(
    p: PrincipalInfo,
    o: Offering,
    allowanceId: unknown,
    action?: "create" | "update",
  ): Promise<BindingPlan> {
    const billing: BillingBinding = {
      offering: { id: o.id, revision: o.revision },
      pricing: o.pricing,
      asset: o.asset,
      exitGraceSeconds: o.exitGraceSeconds,
      allowanceId: null,
      requiresMeteredHeadroom: o.components.some(
        (c) => c.kind === "metered" && parseDecimalAmount(c.unitPrice) > 0n,
      ),
    };
    if (o.pricing === "free") {
      if (allowanceId !== undefined && allowanceId !== null) throw invalidSpec();
      return { billing };
    }
    if (allowanceId == null) throw invalidSpec();
    const id = identifier(allowanceId);
    const readable = await this.allowance(p, id, true);
    await this.allow(p, { kind: "allowance.charge", allowance: readable });
    const a = await this.expireIfDue(p, readable);
    if (a.status === "exhausted") throw allowanceExhausted();
    if (a.status !== "active") throw allowanceStateConflict();
    if (a.asset !== o.asset || !o.acceptedMethods.includes(a.method)) throw invalidSpec();
    if (o.pricing === "included" && !(await this.options.isIncludedEligible?.(p, o, a)))
      throw forbidden();
    const component = o.components.find((c) => c.kind === "action" && c.action === action);
    const hold =
      component?.kind === "action" && parseDecimalAmount(component.price) > 0n
        ? { amount: component.price, componentId: component.id }
        : undefined;
    const cost = parseDecimalAmount(hold?.amount ?? "0"),
      available = parseDecimalAmount(a.availableAmount);
    if (cost > available || (billing.requiresMeteredHeadroom && cost === available))
      throw allowanceExhausted();
    return { billing: { ...billing, allowanceId: id }, ...(hold && { hold }) };
  }

  async validateCreateBinding(p: PrincipalInfo, formUrl: string, input: unknown) {
    fields(input, ["offering", "allowanceId"]);
    const o = this.resolveOffering(offeringRef(ownGet(input, "offering")));
    if (o.form !== formUrl) throw invalidSpec();
    return this.bindingPlan(p, o, ownGet(input, "allowanceId"), "create");
  }

  async validateUpdateHold(
    p: PrincipalInfo,
    billing: StoredResourceBilling | null,
    resource: Resource,
  ): Promise<ResourceHold | undefined> {
    if (!billing) return undefined;
    const o = this.pinnedOffering(billing.offering.id, billing.offering.revision);
    return (
      await this.bindingPlan(p, o, billing.allowanceId, resource.confirmed ? "update" : "create")
    ).hold;
  }

  async changeResourceBilling(
    p: PrincipalInfo,
    uid: string,
    input: unknown,
    m: SettlementMutationOptions,
  ) {
    const read = async () => {
      const target = await this.store.getResource(p.principal, identifier(uid));
      if (
        !target ||
        !(await this.options.auth.authorize(p, {
          kind: "resource.read",
          resource: target.resource,
        }))
      )
        throw notFound();
      return target;
    };
    const target = await read();
    if (await this.replay(p, m)) return { status: 200 as const, resource: target.resource };
    await this.allow(p, { kind: "resource.update", resource: target.resource });
    if (!positiveInteger(m.expectedGeneration) || m.expectedGeneration > 999999999999999)
      throw invalidRequest();
    if (m.expectedGeneration !== target.resource.generation) throw generationMismatch();
    if (target.busyOperation) throw resourceBusy({ operationId: target.busyOperation });
    fields(input, ["offering", "allowanceId", "extensions"]);
    const current = target.resource.settlement?.offering;
    const supplied = ownGet(input, "offering");
    const ref = supplied === undefined ? current : offeringRef(supplied);
    if (!ref) throw invalidRequest();
    const offering =
      current?.id === ref.id && current.revision === ref.revision
        ? this.pinnedOffering(ref.id, ref.revision)
        : this.resolveOffering(ref);
    if (offering.form !== target.resource.form) throw invalidSpec();
    const { billing } = await this.bindingPlan(p, offering, ownGet(input, "allowanceId"));
    await this.store.changeResourceBillingAtomic({
      principal: p.principal,
      uid,
      billing,
      expectedGeneration: m.expectedGeneration,
      nowIso: this.clock().toISOString(),
      idempotency: this.record(p, m, "resource_billing", uid, 200),
    });
    return { status: 200 as const, resource: (await read()).resource };
  }

  /** Producers supply the Meter's exact integer readings for each active half-open
   * interval, with a durable dedupeKey per reading. Aggregate event counts do not
   * determine their split across a tariff switch or a stop. Reject the entire
   * crossing reading so the producer can submit the partitioned measurements. */
  async recordMeteredUsage(input: {
    principal: PrincipalInfo;
    resourceUid: string;
    meter: string;
    quantity: string;
    periodStart: string;
    periodEnd: string;
    dedupeKey: string;
  }) {
    const { principal: p, resourceUid, meter, quantity, periodStart, periodEnd, dedupeKey } = input;
    const start = parseTimestampMs(periodStart),
      end = parseTimestampMs(periodEnd);
    if (
      !isIdentifier(resourceUid) ||
      !isExactUrl(meter) ||
      typeof quantity !== "string" ||
      !/^(0|[1-9]\d{0,17})$/.test(quantity) ||
      start === null ||
      end === null ||
      start > end ||
      !dedupeKey
    )
      throw invalidRequest();
    const b = await this.store.getResourceBilling(p.principal, resourceUid);
    if (!b) throw referenceNotFound();
    const segment = b.bindingSegments.find(
      (s) =>
        Date.parse(s.start) <= start &&
        (s.end === null || (start < Date.parse(s.end) && end <= Date.parse(s.end))),
    );
    if (segment?.pricing !== "metered" || segment.allowanceId === null) throw invalidSpec();
    const o = this.pinnedOffering(segment.offering.id, segment.offering.revision);
    const component = o.components.find((c) => c.kind === "metered" && c.meter === meter);
    if (component?.kind !== "metered") throw invalidSpec();
    let amount: bigint;
    try {
      amount = mulQuantityRateCeil(
        BigInt(quantity),
        parseDecimalAmount(component.unitPrice),
        BigInt(component.unitQuantity),
        o.billingPrecision,
      );
    } catch (e) {
      if (!(e instanceof MoneyOverflowError)) throw e;
      // Every Allowance is smaller than this sentinel. The store can therefore
      // take its exact cap and record strict overflow without losing precision.
      amount = MAX_DECIMAL_SCALED;
    }
    const id = segment.allowanceId;
    const store = this.guardedStore([
      {
        sql: `SELECT CASE WHEN EXISTS (SELECT 1 FROM tf_v1_allowances
      WHERE principal=? AND id=? AND rail_ref IS NULL) THEN 1 ELSE json('meter intake closed') END`,
        params: [p.principal, id],
      },
    ]);
    let inserted: boolean;
    try {
      inserted = await store.recordMeteredUsageAtomic({
        principal: p.principal,
        id: crypto.randomUUID(),
        dedupeKey: JSON.stringify([p.principal, resourceUid, dedupeKey]),
        allowanceId: id,
        resourceUid,
        offering: segment.offering,
        componentId: component.id,
        asset: o.asset,
        meter,
        quantity,
        amount: formatDecimalAmount(amount),
        periodStart,
        periodEnd,
        recordedAt: this.clock().toISOString(),
      });
    } catch (e) {
      if (e instanceof SqlError && /malformed JSON/i.test(e.message))
        throw allowanceStateConflict();
      throw e;
    }
    await this.afterOperationSettled(p, id);
    return inserted;
  }

  async afterOperationSettled(p: PrincipalInfo, id?: string | null) {
    if (!id) return;
    const a = await this.expireIfDue(p, await this.raw(p, id));
    if (["closed", "exhausted", "closing"].includes(a.status)) await this.pauseConfirmed(p, id);
    if (a.status === "closing") await this.finalizeClosingAllowanceIfReady(p, a);
  }

  async listAllowanceUsage(
    p: PrincipalInfo,
    id: string,
    query: Paging & { resourceUid?: string; from?: string; to?: string } = {},
  ) {
    await this.allowance(p, id);
    fields(query, ["limit", "cursor", "resourceUid", "from", "to"]);
    const uid = ownGet(query, "resourceUid"),
      from = ownGet(query, "from"),
      to = ownGet(query, "to");
    if (
      (uid !== undefined && !isIdentifier(uid)) ||
      (from !== undefined && !isTimestamp(from)) ||
      (to !== undefined && !isTimestamp(to))
    )
      throw invalidRequest();
    return this.store.listUsageRecords({
      principal: p.principal,
      allowanceId: id,
      ...this.paging(query),
      ...(uid !== undefined && { resourceUid: uid }),
      ...(from !== undefined && { from }),
      ...(to !== undefined && { to }),
    });
  }

  async getBillingSummary(
    p: PrincipalInfo,
    query: { periodStart?: string; periodEnd?: string; latestReceiptsLimit?: number } = {},
  ): Promise<BillingSummary> {
    await this.allow(p, { kind: "billing.read" });
    fields(query, ["periodStart", "periodEnd", "latestReceiptsLimit"]);
    const now = this.clock();
    const start = new Date(now);
    start.setUTCDate(1);
    start.setUTCHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setUTCMonth(start.getUTCMonth() + 1);
    const periodStart = ownGet(query, "periodStart") ?? start.toISOString();
    const periodEnd =
      ownGet(query, "periodEnd") ??
      (isWithinYear9999(end.getTime()) ? end.toISOString() : "9999-12-31T23:59:59.999Z");
    const limit = ownGet(query, "latestReceiptsLimit") ?? 10;
    if (
      !isTimestamp(periodStart) ||
      !isTimestamp(periodEnd) ||
      typeof limit !== "number" ||
      !Number.isSafeInteger(limit) ||
      limit < 0
    )
      throw invalidRequest();
    await this.settleDueWindows(p);
    return this.store.getBillingSummary(p.principal, {
      periodStart,
      periodEnd,
      asOf: now.toISOString(),
      latestReceiptsLimit: limit,
    });
  }
}

export function createTakoformV1SettlementEngine(options: TakoformV1SettlementEngineOptions) {
  return new TakoformV1SettlementEngine(options);
}
