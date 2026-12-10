/** Settlement Profile policy. The store owns the atomic cap, hold and ledger transitions. */
import { type Clock, type JsonObject, type Sql, SqlError, type SqlStatement } from "../ports.ts";
import { extractOrganizationIdFromV1Principal, readEffectiveSuspension } from "../suspension.ts";
import { checkVisibleIdempotency } from "./core-engine.ts";
import { listEdgeFormDefinitions } from "./edge-forms.ts";
import {
  computeTaxRounded,
  DECIMAL_SCALE,
  formatDecimalAmount,
  isIso4217Currency,
  MAX_ALLOWANCE_SCALED,
  parseDecimalAmount,
} from "./money.ts";
import {
  checkoutFailureDetail,
  isCanonicalIsoDateTime,
  TAKOFORM_V1_PAYMENT_METHODS,
} from "./payment-rails.ts";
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
  TakoformV1Error,
  temporarilyUnavailable,
  unauthenticated,
} from "./problem.ts";
import type {
  BillingBinding,
  CreateResourceInput,
  IdempotencyRecord,
  MeteredUsageInput,
  ReceiptInput,
  RequestFingerprint,
  StoredResourceBilling,
  TakoformV1Store,
} from "./store.ts";
import { createTakoformV1Store } from "./store.ts";
import { reserveCloseInvoice } from "./summary-bounds.ts";
import type {
  Allowance,
  AllowanceSettlement,
  BillingSummary,
  FormSupport,
  FreeTierMonthlyRolloverGrant,
  FreeTierMonthlyRolloverProvider,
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
  canonicalDeterministicJson,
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
  sha256Hex,
} from "./validation.ts";

export type { FreeTierMonthlyRolloverGrant, FreeTierMonthlyRolloverProvider };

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
  /** Optional personal-org free-tier monthly rollover provider for org-wallet Allowances. */
  freeTierMonthlyRollover?: FreeTierMonthlyRolloverProvider;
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
function publicFailure(method: string, detail: string) {
  return method === TAKOFORM_V1_PAYMENT_METHODS.stripeCheckout
    ? checkoutFailureDetail("failed", detail)
    : detail;
}
function isAssetCode(value: unknown): value is string {
  return isIso4217Currency(value) || isExactUrl(value);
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

function journalPrefixUpperBound(prefix: string): string | null {
  const scalars = Array.from(prefix);
  for (let i = scalars.length - 1; i >= 0; i -= 1) {
    const cp = scalars[i]?.codePointAt(0);
    if (cp === undefined) continue;
    if (cp < 0x10ffff) {
      const next = cp === 0xd7ff ? 0xe000 : cp + 1;
      return scalars.slice(0, i).join("") + String.fromCodePoint(next);
    }
  }
  return null;
}

const FREE_ROLLOVER_KEY_PREFIX = "@free-rollover/";
const FREE_ROLLOVER_CURSOR_KEY_PREFIX = "free-rollover:cursor:";
const FREE_ROLLOVER_CLIENT_REF_PREFIX = "free-tier-monthly:";
const FREE_ROLLOVER_RETAIN_BUFFER_MS = 86_400_000;
const USD_MICRO_DECIMAL_SCALE = 100n;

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
      options.taxMode === "exclusive" &&
      this.taxRate !== 0n &&
      this.retainedRails.some(({ support }) => support.billingModel === "prepaid")
    )
      throw new TypeError("Prepaid Payment Methods require inclusive tax or a zero tax rate");
    if (
      !positiveInteger(options.reconcileLimitSeconds) ||
      !Number.isSafeInteger(options.usageDelayLimitSeconds) ||
      options.usageDelayLimitSeconds < 0 ||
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
    for (const { support, settlementQuantum } of this.rails) {
      const key = JSON.stringify([support.method, support.asset]);
      if (
        (settlementQuantum !== undefined && parseDecimalAmount(settlementQuantum) === 0n) ||
        methods.has(key) ||
        !isExactUrl(support.method) ||
        !isAssetCode(support.asset) ||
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
      const revision = this.addRevision(o);
      if (
        this.active.has(o.id) ||
        o.acceptedMethods.some((m) => {
          const rail = this.rail(m, o.asset);
          return !rail || !this.canSettleOffering(o, rail);
        })
      )
        throw new TypeError("Invalid active Offering");
      this.active.set(o.id, revision);
    }
    for (const o of options.historicalOfferings ?? []) this.addRevision(o);
  }

  private canSettleOffering(o: Offering, rail: TakoformV1PaymentRailAdapter) {
    if (!rail.settlementQuantum) return true;
    const quantum = parseDecimalAmount(rail.settlementQuantum);
    const tick = 10n ** BigInt(8 - o.billingPrecision);
    return o.components.every((c) => {
      if (c.kind === "action") return parseDecimalAmount(c.price) % quantum === 0n;
      const rate = parseDecimalAmount(c.unitPrice);
      // A unit price can have extra digits when every rounded charge is representable.
      const units = BigInt(c.unitQuantity);
      return (
        tick % quantum === 0n || (rate % (units * quantum) === 0n && rate % (units * tick) === 0n)
      );
    });
  }
  private addRevision(o: Offering) {
    const revisions = this.revisions.get(o.id) ?? new Map<string, Offering>();
    if (
      revisions.has(o.revision) ||
      !isIdentifier(o.id) ||
      !isIdentifier(o.revision) ||
      !isExactUrl(o.form) ||
      !isAssetCode(o.asset) ||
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
      usageDelayLimitSeconds: Math.max(1, usageDelayLimitSeconds),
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
      (asset !== undefined && !isAssetCode(asset)) ||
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
    const a = await this.store.getAllowance(p.principal, id, { includeUnpublished: true });
    if (!a) throw notFound();
    return a;
  }
  private async redact(p: PrincipalInfo, a: Allowance) {
    if (a.failureMessage !== null)
      a = { ...a, failureMessage: publicFailure(a.method, a.failureMessage) };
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
  private async admit(
    p: PrincipalInfo,
    m: SettlementMutationOptions,
    commit: () => Promise<unknown>,
    replay = () => this.replay(p, m),
  ): Promise<IdempotencyRecord | null> {
    try {
      await commit();
      return null;
    } catch (error) {
      if (error instanceof TakoformV1Error && error.problemName === "idempotency-conflict") {
        const winner = await replay();
        if (winner) return winner;
      }
      throw error;
    }
  }
  private async outcome(
    p: PrincipalInfo,
    m: SettlementMutationOptions,
    id: string,
  ): Promise<AllowanceOutcome> {
    let record = await this.replay(p, m);
    // A replay can disclose another worker's top-up before its first rail call
    // returns. Persist acceptance before returning that pending response.
    if (record?.responseKind === "allowance_funding" && record.statusCode === 202) {
      const pending = await this.store.acknowledgePendingFunding({
        principal: p.principal,
        allowanceId: id,
        attemptId: record.targetId,
        nowIso: this.clock().toISOString(),
      });
      if (!pending) record = await this.replay(p, m);
    }
    if (!record) throw temporarilyUnavailable();
    const a = await this.allowance(p, id);
    if (record.statusCode === 402) {
      const detail = ownGet(record.response, "detail");
      throw paymentFailed({
        detail: publicFailure(a.method, typeof detail === "string" ? detail : "Funding failed"),
      });
    }
    return { status: record.statusCode === 202 ? 202 : 200, allowance: await this.redact(p, a) };
  }

  private async replayOpen(p: PrincipalInfo, m: SettlementMutationOptions) {
    try {
      return await this.replay(p, m);
    } catch (error) {
      if (!(error instanceof TakoformV1Error) || error.status !== 404) throw error;
      const key = await this.store.checkIdempotency(
        p.principal,
        m.idempotencyKey,
        m.requestFingerprint,
        this.clock().getTime(),
      );
      if (key.kind !== "hit" || key.record.responseKind !== "allowance") throw error;
      const a = await this.raw(p, key.record.targetId);
      if (
        a.status !== "pending" ||
        !(await this.options.auth.authorize(p, { kind: "allowance.read", allowance: a }))
      )
        throw error;
      const [pending] = await this.sql.query(
        "SELECT attempt_id FROM tf_v1_allowance_fundings WHERE principal=? AND allowance_id=? AND kind='open' AND status='pending'",
        [p.principal, a.id],
      );
      if (pending) await this.advanceFunding(p, a, String(pending.attempt_id), true);
      return this.replay(p, m);
    }
  }

  private async assertNotSuspended(p: PrincipalInfo): Promise<void> {
    const organizationId = extractOrganizationIdFromV1Principal(p.principal);
    if (!organizationId && !p.actor) return;
    const suspended = await readEffectiveSuspension(this.sql, {
      principalId: p.actor ?? null,
      organizationId,
    });
    if (suspended) {
      throw forbidden({
        detail:
          suspended.subjectKind === "organization" ? "organization_suspended" : "account_suspended",
      });
    }
  }

  /**
   * Immediately terminates all open/active/exhausted Allowances for a suspended
   * organization with `closeReason: "host_terminated"`, draining holds and
   * returning unused escrow without permitting free-tier auto-rollover.
   */
  async terminateAllowancesForSuspension(organizationId: string): Promise<number> {
    const principal = `org:${organizationId}`;
    const rows = await this.sql.query(
      `SELECT id FROM tf_v1_allowances
       WHERE principal = ? AND state IN ('active', 'pending', 'exhausted')
       ORDER BY id ASC
       LIMIT 200`,
      [principal],
    );
    if (rows.length === 0) return 0;
    const nowIso = this.clock().toISOString();
    const p: PrincipalInfo = { principal, label: null };
    let terminated = 0;
    for (const row of rows) {
      const id = String(row.id);
      const m: SettlementMutationOptions = {
        idempotencyKey: `@suspension/${id}`,
        requestFingerprint: {
          method: "INTERNAL",
          routePath: "suspension",
          queryCanonical: "",
          expectedGeneration: null,
          bodyFingerprint: "suspension",
          privateInputsHmac: "internal",
        },
      };
      try {
        await this.store.requestCloseAllowanceAtomic({
          principal,
          allowanceId: id,
          nowIso,
          idempotency: await this.closeRecord(p, m, id),
        });
        terminated += 1;
      } catch (error) {
        if (
          !(
            error instanceof TakoformV1Error &&
            (error.problemName === "allowance-state-conflict" ||
              error.problemName === "idempotency-conflict")
          )
        ) {
          throw error;
        }
      }
      await this.reconcileAllowance(p, id);
    }
    return terminated;
  }

  async openAllowance(
    p: PrincipalInfo,
    input: unknown,
    m: SettlementMutationOptions,
  ): Promise<AllowanceOutcome> {
    await this.assertNotSuspended(p);
    const replay = await this.replayOpen(p, m);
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
      !isAssetCode(asset) ||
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
    const winner = await this.admit(
      p,
      m,
      () =>
        this.store.createAllowanceAndFundingAtomic({
          unpublished: true,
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
        }),
      () => this.replayOpen(p, m),
    );
    if (winner) return this.outcome(p, m, winner.targetId);
    await this.advanceFunding(p, await this.raw(p, allowanceId), attemptId, true);
    return this.outcome(p, m, allowanceId);
  }

  async fundAllowance(
    p: PrincipalInfo,
    id: string,
    input: unknown,
    m: SettlementMutationOptions,
  ): Promise<AllowanceOutcome> {
    await this.assertNotSuspended(p);
    let a = await this.allowance(p, id);
    if (await this.replay(p, m)) return this.outcome(p, m, id);
    await this.allow(p, { kind: "allowance.fund", allowance: a });
    fields(input, ["addAmount", "extendSeconds", "extensions"]);
    a = await this.expireIfDue(p, a);
    const add = ownGet(input, "addAmount"),
      extend = ownGet(input, "extendSeconds");
    const rail = this.rail(a.method, a.asset, add === undefined);
    if (!rail || (a.status !== "active" && a.status !== "exhausted"))
      throw allowanceStateConflict();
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
    const winner = await this.admit(p, m, () =>
      this.store.createFundingAttemptAtomic({
        maxAmount: rail.support.maxAmount,
        maxWindowSeconds: rail.support.maxWindowSeconds,
        principal: p.principal,
        allowanceId: id,
        attemptId,
        amount: formatDecimalAmount(amount),
        ...(extend !== undefined && { extendSeconds: extend }),
        nowIso: this.clock().toISOString(),
        retainUntilMs: record.retainUntilMs,
        idempotency: record,
      }),
    );
    if (winner) return this.outcome(p, m, id);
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
    let requirePureFreeCreditMaxExpiryIso: string | undefined;
    if (row.kind === "open") {
      const [rollover] = await this.sql.query(
        "SELECT body_fingerprint FROM tf_v1_idempotency WHERE principal=? AND target_id=? AND response_kind='allowance' AND method='INTERNAL' AND route_path='free-rollover' LIMIT 1",
        [p.principal, a.id],
      );
      if (
        typeof rollover?.body_fingerprint === "string" &&
        /^\d{4}-\d{2}$/u.test(rollover.body_fingerprint)
      ) {
        const nextMonth = new Date(`${rollover.body_fingerprint}-01T00:00:00.000Z`);
        if (Number.isFinite(nextMonth.getTime())) {
          nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
          requirePureFreeCreditMaxExpiryIso = nextMonth.toISOString();
        }
      }
    }
    const context = {
      principal: p,
      allowanceId: a.id,
      attemptId,
      idempotencyKey: attemptId,
      ...(requirePureFreeCreditMaxExpiryIso !== undefined && {
        requirePureFreeCreditMaxExpiryIso,
      }),
    };
    // SQL NULL marks a durable but unacknowledged intent. Re-drive the original
    // rail command with its stable key even after a restart before first send.
    // JSON "null" represents an acknowledged pending result with no nextAction.
    const unacknowledged = row.next_action_json === null;
    if (!(await this.store.markFundingDispatchPossible(p.principal, a.id, attemptId))) return;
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
      await this.store.acknowledgePendingFunding({
        principal: p.principal,
        allowanceId: a.id,
        attemptId,
        nowIso: this.clock().toISOString(),
      });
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
      await this.expireIfDue(p, await this.raw(p, a.id));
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
      await this.store.acknowledgePendingFunding({
        principal: p.principal,
        allowanceId: a.id,
        attemptId,
        nowIso,
        nextAction: action,
      });
    } else if (result.status === "confirmed") {
      if (result.receiptUrl !== null && !isSafeBrowserUrl(result.receiptUrl))
        throw temporarilyUnavailable();
      let rejectedBacking = false;
      if (
        row.kind === "open" &&
        result.activationDeadline !== undefined &&
        (!isTimestamp(result.activationDeadline) ||
          completedAt.getTime() > Date.parse(result.activationDeadline))
      ) {
        const m = {
          idempotencyKey: `@backing/${a.id}`,
          requestFingerprint: {
            method: "INTERNAL",
            routePath: "backing",
            queryCanonical: "",
            expectedGeneration: null,
            bodyFingerprint: "backing",
            privateInputsHmac: "internal",
          },
        };
        try {
          // A synchronous rejection leaves its caller free to reuse the key.
          const store =
            initial && unacknowledged
              ? this.guardedStore(
                  [],
                  [
                    {
                      sql: "DELETE FROM tf_v1_idempotency WHERE principal=? AND response_kind='allowance' AND target_id=? AND status_code=402 AND EXISTS (SELECT 1 FROM tf_v1_allowances WHERE id=? AND public_visible=0)",
                      params: [p.principal, a.id, a.id],
                    },
                  ],
                )
              : this.store;
          await store.requestCloseAllowanceAtomic({
            principal: p.principal,
            allowanceId: a.id,
            nowIso,
            onlyIfPending: true,
            idempotency: await this.closeRecord(p, m, a.id),
          });
          rejectedBacking = true;
        } catch (error) {
          if (
            !(error instanceof TakoformV1Error) ||
            (error.problemName !== "allowance-state-conflict" &&
              error.problemName !== "idempotency-conflict")
          )
            throw error;
        }
      }
      const receipt: ReceiptInput = {
        id: crypto.randomUUID(),
        asset: a.asset,
        kind: "funding",
        issuedAt: nowIso,
        subtotal: amount,
        taxAmount: "0",
        total: amount,
        url: result.receiptUrl,
        taxMode: this.options.taxMode,
      };
      await this.store.confirmFundingAttemptAtomic({
        ...completion,
        maxAmount: rail.support.maxAmount,
        maxWindowSeconds: rail.support.maxWindowSeconds,
        ...(amount !== "0" && { receipt }),
      });
      if (rejectedBacking) {
        await this.finalizeClosingAllowanceIfReady(p, await this.raw(p, a.id));
        if (initial)
          throw paymentFailed({
            detail: "Wallet backing does not cover the requested funding window",
          });
      }
    } else {
      const immediate = initial && unacknowledged && a.status !== "closing";
      const detail = publicFailure(a.method, result.detail);
      const changed = await this.store.failFundingAttemptAtomic({
        ...completion,
        immediateDecline: immediate,
        failureDetail: detail,
      });
      if (changed && immediate) throw paymentFailed({ detail });
    }
  }

  async completePendingFunding(
    p: PrincipalInfo,
    allowanceId: string,
    attemptId: string,
  ): Promise<Allowance> {
    const a = await this.expireIfDue(p, await this.raw(p, identifier(allowanceId)));
    await this.advanceFunding(p, a, identifier(attemptId));
    return this.finalizeClosingAllowanceIfReady(p, await this.raw(p, allowanceId));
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
        JOIN tf_v1_resources r ON r.uid=b.resource_uid AND r.principal=b.principal
        WHERE b.principal=a.principal AND b.allowance_id=a.id AND r.deleted_at IS NULL
        AND r.confirmed_generation IS NOT NULL AND b.exit_deadline>?)))) THEN 1 ELSE json('expiry changed') END`,
          params: [p.principal, a.id, expiry, a.stoppedAt, expiry],
        },
      ]);
      await store.requestCloseAllowanceAtomic({
        principal: p.principal,
        allowanceId: a.id,
        stoppedAt: expiry,
        nowIso: new Date(now).toISOString(),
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
    await this.expireIfDue(p, a);
  }
  private async settleDueWindows(p: PrincipalInfo) {
    const now = this.clock().toISOString();
    // Declined synchronous opens stay private even while a rail outage delays
    // compensation. Recover at most one such close per Principal read.
    const [compensation] = await this.sql.query(
      "SELECT id FROM tf_v1_allowances WHERE principal=? AND public_visible=0 AND state='closing' ORDER BY updated_at,id LIMIT 1",
      [p.principal],
    );
    if (compensation) {
      const id = String(compensation.id);
      await this.sql.run(
        "UPDATE tf_v1_allowances SET updated_at=? WHERE principal=? AND id=? AND public_visible=0 AND state='closing'",
        [now, p.principal, id],
      );
      await this.reconcileAllowance(p, id);
    }
    // Bound lazy transitions per request. Never serve a stale balance as current
    // while a larger overdue backlog still needs additional turns.
    const rows = await this.sql.query(
      `SELECT a.id FROM tf_v1_allowances a WHERE a.principal=? AND
       ((a.state IN ('active','exhausted') AND a.expires_at<=?) OR
       (a.state='exhausted' AND NOT EXISTS (SELECT 1 FROM tf_v1_resource_billing b
        JOIN tf_v1_resources r ON r.uid=b.resource_uid AND r.principal=b.principal
        WHERE b.principal=a.principal AND b.allowance_id=a.id
        AND r.deleted_at IS NULL AND r.confirmed_generation IS NOT NULL AND b.exit_deadline>?)))
        ORDER BY a.id LIMIT 3`,
      [p.principal, now, now],
    );
    for (const row of rows.slice(0, 2)) {
      const a = await this.expireIfDue(p, await this.raw(p, String(row.id)));
      if (a.status === "closing") {
        await this.finalizeClosingAllowanceIfReady(p, a);
      }
    }
    if (rows.length > 2) throw temporarilyUnavailable();
  }

  private async finalizeClosingAllowanceIfReady(
    p: PrincipalInfo,
    a: Allowance,
  ): Promise<Allowance> {
    if (a.status !== "closing" || a.heldAmount !== "0") return a;
    const rail = this.rail(a.method, a.asset, true);
    if (!rail) throw temporarilyUnavailable();
    const now = this.clock();
    if (
      a.stoppedAt &&
      now.getTime() < Date.parse(a.stoppedAt) + this.options.usageDelayLimitSeconds * 1000
    ) {
      // A past binding can still deliver its final reading after a switch or deletion.
      const past = await this.sql.query(
        `SELECT DISTINCT j.value ->> '$.offering.id' AS id, j.value ->> '$.offering.revision' AS revision
         FROM tf_v1_resource_billing b, json_each(b.binding_segments_json) j
         WHERE b.principal=? AND j.value ->> '$.allowanceId'=? AND j.value ->> '$.pricing'='metered'
         AND j.value ->> '$.start' < ?`,
        [p.principal, a.id, a.stoppedAt],
      );
      if (
        past.some(({ id, revision }) =>
          this.pinnedOffering(String(id), String(revision)).components.some(
            (c) => c.kind === "metered",
          ),
        ) &&
        !(await this.options.meteringDrained?.(p, a))
      )
        return a;
    }
    const attemptId = `close-${a.id}`;
    const invoiceIssuedAt = await reserveCloseInvoice(
      this.sql,
      p.principal,
      a.id,
      attemptId,
      now.toISOString(),
    );
    a = await this.raw(p, a.id);
    if (invoiceIssuedAt === null || a.status !== "closing" || a.heldAmount !== "0") return a;
    const [row] = await this.sql.query(
      `SELECT a.refund_policy,a.tax_total_scaled,i.method AS close_method,i.route_path AS close_route,
      i.retain_until_ms-i.created_at_ms AS replay_ms FROM tf_v1_allowances a JOIN tf_v1_idempotency i
      ON i.principal=a.principal AND i.target_id=a.id AND i.response_kind='allowance_close'
      WHERE a.principal=? AND a.id=? AND a.rail_ref=?`,
      [p.principal, a.id, attemptId],
    );
    if (!row) return a;
    const reason: CloseReason =
      row.close_route === "backing"
        ? "funding_failed"
        : row.close_route === "suspension"
          ? "host_terminated"
          : row.close_method === "INTERNAL"
            ? "expired"
            : "client_requested";
    // Usage is frozen by the close reservation. Pin its tax policy before
    // rail dispatch so a config change cannot alter a retried collection.
    const taxPolicyKey = `settlement-close-tax:${a.id}`;
    const [, taxPolicy] = await this.sql.batch([
      {
        sql: `INSERT INTO tf_v1_payment_rail_journal (key,value_json,updated_at)
              VALUES (?,json_object('mode',?,'rate',?,'precision',?),?)
              ON CONFLICT(key) DO NOTHING`,
        params: [
          taxPolicyKey,
          this.options.taxMode,
          this.taxRate.toString(),
          this.taxPrecision,
          invoiceIssuedAt,
        ],
      },
      {
        sql: `SELECT value_json->>'$.mode' AS mode, value_json->>'$.rate' AS rate,
                     value_json->>'$.precision' AS precision
              FROM tf_v1_payment_rail_journal WHERE key=?`,
        params: [taxPolicyKey],
      },
    ]);
    const policy = taxPolicy?.rows[0];
    if (!policy || (policy.mode !== "inclusive" && policy.mode !== "exclusive"))
      throw temporarilyUnavailable();
    const mode = policy.mode;
    const rate = BigInt(String(policy.rate));
    const precision = Number(policy.precision);
    const outstanding = parseDecimalAmount(a.chargedAmount) - parseDecimalAmount(a.billedAmount);
    let tax = computeTaxRounded(outstanding, rate, precision);
    if (mode === "inclusive" && rate > 0n) {
      const unit = 10n ** BigInt(8 - precision);
      const denom = (DECIMAL_SCALE + rate) * unit;
      tax = ((2n * outstanding * rate + denom) / (2n * denom)) * unit;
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
    const subtotal = mode === "inclusive" ? outstanding - tax : outstanding;
    const total = formatDecimalAmount(subtotal + tax);
    // The public billedAmount tracks usage in the tax mode's basis. The rail
    // receives the cumulative collection amount, including any exclusive tax.
    const billedAmount = formatDecimalAmount(
      parseDecimalAmount(a.chargedAmount) +
        (mode === "exclusive" ? parseDecimalAmount(taxAmount) : 0n),
    );
    const context = { principal: p, allowanceId: a.id, attemptId, idempotencyKey: attemptId };
    // close() adapters are idempotent on this write-ahead identity. Re-driving
    // is safe both before first dispatch and after a lost acknowledgement.
    let result: TakoformV1PaymentRailResult;
    try {
      result = await rail.close(context, a, billedAmount);
    } catch {
      return a;
    }
    if (result.status !== "confirmed") {
      if (result.status === "failed")
        await this.sql.run(
          "UPDATE tf_v1_allowances SET failure_message=? WHERE principal=? AND id=? AND state='closing'",
          [publicFailure(a.method, result.detail), p.principal, a.id],
        );
      return this.raw(p, a.id);
    }
    if (result.receiptUrl !== null && !isSafeBrowserUrl(result.receiptUrl))
      throw temporarilyUnavailable();
    let finalRefunded = refunded;
    if (
      result.refundedAmount !== undefined &&
      a.billingModel === "prepaid" &&
      row.refund_policy !== "none"
    ) {
      const reported = parseDecimalAmount(result.refundedAmount);
      if (reported > refunded) throw invalidSpec();
      finalRefunded = reported;
    }
    const settledAt = this.clock().toISOString();
    const settlement: AllowanceSettlement = {
      settledAt,
      closeReason: reason,
      finalAmount: a.chargedAmount,
      taxAmount,
      billedAmount: a.chargedAmount,
      refundedAmount: formatDecimalAmount(finalRefunded),
      receiptUrl: result.receiptUrl,
    };
    try {
      await this.store.finalizeCloseAllowanceAtomic({
        principal: p.principal,
        allowanceId: a.id,
        nowIso: settledAt,
        replayWindowMs: Math.max(this.replayMs, Number(row.replay_ms)),
        taxMode: mode,
        settlement,
        receipt: {
          id: crypto.randomUUID(),
          kind: "invoice",
          taxMode: mode,
          asset: a.asset,
          issuedAt: invoiceIssuedAt,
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
          sql: "UPDATE tf_v1_allowances SET held_amount_scaled=?,meter_overflow_pending=0 WHERE principal=? AND id=? AND changes()=1",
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
    if (a.status === "closed") return a;
    const [pending] = await this.sql.query(
      "SELECT attempt_id FROM tf_v1_allowance_fundings WHERE principal=? AND allowance_id=? AND status='pending'",
      [p.principal, id],
    );
    if (pending) return this.completePendingFunding(p, id, String(pending.attempt_id));
    return this.finalizeClosingAllowanceIfReady(p, a);
  }

  private async isPureFreeIncludedOrgWalletAllowance(
    principal: string,
    allowanceId: string,
  ): Promise<boolean> {
    if (!principal.startsWith("org:")) return false;
    const orgId = principal.slice(4);
    if (!isIdentifier(orgId)) return false;
    const prefix = `takoform-v1/payment/org-wallet/${encodeURIComponent(orgId)}/${encodeURIComponent(allowanceId)}/`;
    const upper = journalPrefixUpperBound(prefix);
    const rows =
      upper === null
        ? await this.sql.query(
            "SELECT value_json FROM tf_v1_payment_rail_journal WHERE key >= ? ORDER BY key COLLATE BINARY",
            [prefix],
          )
        : await this.sql.query(
            "SELECT value_json FROM tf_v1_payment_rail_journal WHERE key >= ? AND key < ? ORDER BY key COLLATE BINARY",
            [prefix, upper],
          );
    let confirmedFundingRecords = 0;
    for (const row of rows) {
      if (typeof row.value_json !== "string") return false;
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.value_json);
      } catch {
        return false;
      }
      if (!isPlainObject(parsed)) return false;
      const kind = ownGet(parsed, "kind");
      if (kind !== "open" && kind !== "fund") continue;
      if (typeof ownGet(parsed, "terminalDetail") === "string") continue;
      const receiptStatus = ownGet(parsed, "receiptStatus");
      if (receiptStatus !== "captured" && receiptStatus !== "live") continue;
      confirmedFundingRecords += 1;
      const rawAmount = ownGet(parsed, "amount");
      if (typeof rawAmount !== "string") return false;
      let expectedMicros: bigint;
      try {
        const scaled = parseDecimalAmount(rawAmount);
        if (scaled <= 0n || scaled % USD_MICRO_DECIMAL_SCALE !== 0n) return false;
        expectedMicros = scaled / USD_MICRO_DECIMAL_SCALE;
      } catch {
        return false;
      }
      const mode = ownGet(parsed, "mode");
      if (mode === "escrow") {
        const captured = ownGet(parsed, "capturedMicros");
        if (
          typeof captured !== "number" ||
          !Number.isSafeInteger(captured) ||
          BigInt(captured) !== expectedMicros
        ) {
          return false;
        }
      }
      const slices = ownGet(parsed, "creditSlices");
      if (Array.isArray(slices)) {
        if (slices.length === 0) return false;
        let sliceSum = 0n;
        for (const slice of slices) {
          if (!isPlainObject(slice)) return false;
          const sliceAmount = ownGet(slice, "amountMicros");
          if (
            ownGet(slice, "kind") !== "plan-included" ||
            ownGet(slice, "consumptionClass") !== "free" ||
            !isCanonicalIsoDateTime(ownGet(slice, "expiresAt")) ||
            typeof sliceAmount !== "number" ||
            !Number.isSafeInteger(sliceAmount) ||
            sliceAmount <= 0
          ) {
            return false;
          }
          sliceSum += BigInt(sliceAmount);
        }
        if (sliceSum !== expectedMicros) return false;
        continue;
      }
      const reference = ownGet(parsed, "reference");
      if (typeof reference !== "string" || reference.length === 0) return false;
      let allocRows: readonly Record<string, unknown>[];
      try {
        allocRows = await this.sql.query(
          `SELECT a.amount_micros, l.kind, l.consumption_class, l.expires_at
           FROM wallet_credit_allocations a
           LEFT JOIN wallet_credit_lots l ON l.org_id = a.org_id AND l.ref = a.lot_ref
           WHERE a.org_id = ? AND a.debit_ref = ? AND a.debit_type IN ('hold', 'capture')`,
          [orgId, `org-hold:${reference}`],
        );
      } catch {
        return false;
      }
      if (allocRows.length === 0) return false;
      let allocSum = 0n;
      for (const alloc of allocRows) {
        const allocAmount = Number(alloc.amount_micros);
        if (
          alloc.kind !== "plan-included" ||
          alloc.consumption_class !== "free" ||
          !isCanonicalIsoDateTime(alloc.expires_at) ||
          !Number.isSafeInteger(allocAmount) ||
          allocAmount <= 0
        ) {
          return false;
        }
        allocSum += BigInt(allocAmount);
      }
      if (allocSum !== expectedMicros) return false;
    }
    return confirmedFundingRecords > 0;
  }

  private async findExistingRolloverAllowance(
    p: PrincipalInfo,
    rolloverKey: string,
  ): Promise<{ readonly found: boolean; readonly allowance: Allowance | null }> {
    const [existing] = await this.sql.query(
      "SELECT target_id FROM tf_v1_idempotency WHERE principal=? AND key=? AND response_kind='allowance' LIMIT 1",
      [p.principal, rolloverKey],
    );
    if (!existing) return { found: false, allowance: null };
    const id = String(existing.target_id);
    let a = await this.store.getAllowance(p.principal, id, { includeUnpublished: true });
    if (!a) return { found: false, allowance: null };
    if (a.status === "pending") {
      try {
        a = await this.reconcileAllowance(p, id);
      } catch (error) {
        if (error instanceof TakoformV1Error && error.status === 402) {
          return { found: true, allowance: null };
        }
        throw error;
      }
    }
    const nowMs = this.clock().getTime();
    const usable =
      a.status === "active" &&
      (a.windowExpiresAt === null || Date.parse(a.windowExpiresAt) > nowMs) &&
      parseDecimalAmount(a.availableAmount) > 0n;
    return { found: true, allowance: usable ? a : null };
  }

  private async ensureFreeRolloverAllowance(
    p: PrincipalInfo,
    month: string,
    maxAmountScaled?: bigint,
  ): Promise<Allowance | null> {
    const rolloverProvider = this.options.freeTierMonthlyRollover;
    if (!rolloverProvider) return null;
    const organizationId = extractOrganizationIdFromV1Principal(p.principal);
    if (
      (organizationId !== null || p.actor) &&
      (await readEffectiveSuspension(this.sql, {
        principalId: p.actor ?? null,
        organizationId,
      })) !== null
    ) {
      return null;
    }
    const rolloverKey = `${FREE_ROLLOVER_KEY_PREFIX}${month}`;
    const existing = await this.findExistingRolloverAllowance(p, rolloverKey);
    if (existing.found) return existing.allowance;

    const method = TAKOFORM_V1_PAYMENT_METHODS.orgWallet;
    const asset = "USD";
    const rail = this.rail(method, asset);
    if (!rail) return null;

    const grant = await rolloverProvider.ensureCurrentMonthFreeCredit(p, this.clock());
    if (!grant) return null;
    if (
      grant.month !== month ||
      !Number.isSafeInteger(grant.amountMicros) ||
      grant.amountMicros <= 0 ||
      !isCanonicalIsoDateTime(grant.expiresAt)
    ) {
      return null;
    }

    const now = this.clock();
    const nowMs = now.getTime();
    const expiresMs = Date.parse(grant.expiresAt);
    const remainingSeconds = Math.floor((expiresMs - nowMs) / 1000);
    if (remainingSeconds < 1) return null;
    // Leave a small activation slack margin so real DB latency between open and
    // confirm never crosses the rail's earliestExpiryMs activationDeadline.
    const slackSeconds = remainingSeconds > 20 ? 10 : remainingSeconds > 1 ? 1 : 0;
    const uncappedWindow = remainingSeconds - slackSeconds;
    const windowSeconds =
      rail.support.maxWindowSeconds !== null
        ? Math.min(uncappedWindow, rail.support.maxWindowSeconds)
        : uncappedWindow;
    if (!positiveInteger(windowSeconds) || !isWithinYear9999(nowMs + windowSeconds * 1000)) {
      return null;
    }

    const grantScaled = BigInt(grant.amountMicros) * USD_MICRO_DECIMAL_SCALE;
    const amountScaled =
      maxAmountScaled !== undefined && maxAmountScaled < grantScaled
        ? maxAmountScaled
        : grantScaled;
    if (
      amountScaled <= 0n ||
      amountScaled > MAX_ALLOWANCE_SCALED ||
      amountScaled < parseDecimalAmount(rail.support.minAmount) ||
      amountScaled > parseDecimalAmount(rail.support.maxAmount)
    ) {
      return null;
    }

    const allowanceId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    const retainUntilMs = Math.max(
      nowMs + this.replayMs,
      expiresMs + FREE_ROLLOVER_RETAIN_BUFFER_MS,
    );
    const record: IdempotencyRecord = {
      principal: p.principal,
      key: rolloverKey,
      method: "INTERNAL",
      routePath: "free-rollover",
      queryCanonical: "",
      expectedGeneration: null,
      bodyFingerprint: month,
      privateInputsHmac: "internal",
      responseKind: "allowance",
      targetId: allowanceId,
      statusCode: 202,
      response: null,
      createdAtMs: nowMs,
      retainUntilMs,
    };

    try {
      await this.store.createAllowanceAndFundingAtomic({
        unpublished: true,
        principal: p.principal,
        allowanceId,
        attemptId,
        method,
        asset,
        billingModel: rail.support.billingModel,
        refundPolicy: rail.support.refundPolicy,
        status: "pending",
        amount: formatDecimalAmount(amountScaled),
        windowSeconds,
        clientReference: `${FREE_ROLLOVER_CLIENT_REF_PREFIX}${month}`,
        nowIso: now.toISOString(),
        retainUntilMs,
        idempotency: record,
      });
    } catch (error) {
      if (error instanceof TakoformV1Error && error.problemName === "idempotency-conflict") {
        return (await this.findExistingRolloverAllowance(p, rolloverKey)).allowance;
      }
      throw error;
    }

    try {
      await this.advanceFunding(p, await this.raw(p, allowanceId), attemptId, true);
    } catch (error) {
      if (error instanceof TakoformV1Error && error.status === 402) {
        return null;
      }
      throw error;
    }

    const opened = await this.store.getAllowance(p.principal, allowanceId, {
      includeUnpublished: true,
    });
    if (
      opened?.status !== "active" ||
      (opened.windowExpiresAt !== null &&
        Date.parse(opened.windowExpiresAt) <= this.clock().getTime()) ||
      parseDecimalAmount(opened.availableAmount) <= 0n
    ) {
      return null;
    }
    return opened;
  }

  private async readFreeRolloverCursor(
    month: string,
  ): Promise<{ readonly principal: string; readonly allowanceId: string } | null> {
    const [row] = await this.sql.query(
      "SELECT value_json FROM tf_v1_payment_rail_journal WHERE key = ? LIMIT 1",
      [`${FREE_ROLLOVER_CURSOR_KEY_PREFIX}${month}`],
    );
    if (typeof row?.value_json !== "string") return null;
    try {
      const parsed: unknown = JSON.parse(row.value_json);
      if (!isPlainObject(parsed)) return null;
      const principal = ownGet(parsed, "principal");
      const allowanceId = ownGet(parsed, "allowanceId");
      if (
        typeof principal === "string" &&
        typeof allowanceId === "string" &&
        principal.length > 0 &&
        allowanceId.length > 0
      ) {
        return { principal, allowanceId };
      }
    } catch {
      // Ignore malformed cursor and restart cleanly from beginning.
    }
    return null;
  }

  private async writeFreeRolloverCursor(
    month: string,
    cursor: { readonly principal: string; readonly allowanceId: string } | null,
  ): Promise<void> {
    const key = `${FREE_ROLLOVER_CURSOR_KEY_PREFIX}${month}`;
    if (cursor === null) {
      await this.sql.run("DELETE FROM tf_v1_payment_rail_journal WHERE key = ?", [key]);
      return;
    }
    await this.sql.run(
      "INSERT OR REPLACE INTO tf_v1_payment_rail_journal (key, value_json, updated_at) VALUES (?, ?, ?)",
      [
        key,
        JSON.stringify({ principal: cursor.principal, allowanceId: cursor.allowanceId }),
        this.clock().toISOString(),
      ],
    );
  }

  private async queryFreeRolloverCandidates(
    currentMonthStart: string,
    rolloverKey: string,
    limit: number,
    principal?: string,
    after?: { readonly principal: string; readonly allowanceId: string },
  ): Promise<readonly { readonly principal: string; readonly allowanceId: string }[]> {
    const principalFilter = principal !== undefined ? "a.principal = ? AND " : "";
    const cursorFilter =
      after !== undefined
        ? "AND (a.principal COLLATE BINARY > ? OR (a.principal COLLATE BINARY = ? AND a.id COLLATE BINARY > ?))"
        : "";
    const rows = await this.sql.query(
      `SELECT a.principal, a.id
       FROM tf_v1_allowances a
       WHERE ${principalFilter}a.method = ?
         AND a.asset = 'USD'
         AND a.public_visible = 1
         AND a.window_seconds IS NOT NULL
         AND a.expires_at IS NOT NULL
         AND a.expires_at <= ?
         AND a.state IN ('active', 'exhausted', 'closing', 'closed')
         AND (a.settlement_json IS NULL OR json_extract(a.settlement_json, '$.closeReason') = 'expired')
         ${cursorFilter}
         AND NOT EXISTS (
           SELECT 1 FROM tf_v1_idempotency i
           WHERE i.principal = a.principal
             AND i.target_id = a.id
             AND i.response_kind = 'allowance_close'
             AND (i.method <> 'INTERNAL' OR i.route_path <> 'expiry')
         )
         AND NOT EXISTS (
           SELECT 1 FROM tf_v1_idempotency ro
           JOIN tf_v1_allowances na ON na.principal = ro.principal AND na.id = ro.target_id
           WHERE ro.principal = a.principal
             AND ro.key = ?
             AND ro.response_kind = 'allowance'
             AND na.state NOT IN ('pending', 'active')
         )
         AND EXISTS (
           SELECT 1 FROM tf_v1_resource_billing b
           JOIN tf_v1_resources r ON r.uid = b.resource_uid AND r.principal = b.principal
           WHERE b.principal = a.principal
             AND b.allowance_id = a.id
             AND b.pricing <> 'free'
             AND r.deleted_at IS NULL
             AND r.confirmed_generation IS NOT NULL
             AND r.busy_operation IS NULL
             AND (b.paused = 0 OR b.exit_deadline IS NOT NULL)
         )
       ORDER BY a.principal COLLATE BINARY, a.id COLLATE BINARY
       LIMIT ?`,
      [
        ...(principal !== undefined ? [principal] : []),
        TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
        currentMonthStart,
        ...(after !== undefined ? [after.principal, after.principal, after.allowanceId] : []),
        rolloverKey,
        limit,
      ],
    );
    return rows.map((row) => ({
      principal: String(row.principal),
      allowanceId: String(row.id),
    }));
  }

  private async applyFreeRolloverCandidates(
    candidates: readonly { readonly principal: string; readonly allowanceId: string }[],
    month: string,
  ): Promise<{ readonly reboundCount: number; readonly failures: unknown[] }> {
    const byPrincipal = new Map<string, string[]>();
    for (const candidate of candidates) {
      const list = byPrincipal.get(candidate.principal) ?? [];
      list.push(candidate.allowanceId);
      byPrincipal.set(candidate.principal, list);
    }
    let reboundCount = 0;
    const failures: unknown[] = [];
    for (const [principalId, allowanceIds] of byPrincipal) {
      try {
        const organizationId = extractOrganizationIdFromV1Principal(principalId);
        if (
          organizationId !== null &&
          (await readEffectiveSuspension(this.sql, { organizationId })) !== null
        ) {
          continue;
        }
        const eligibleOldIds: string[] = [];
        for (const oldId of allowanceIds) {
          if (await this.isPureFreeIncludedOrgWalletAllowance(principalId, oldId)) {
            eligibleOldIds.push(oldId);
          }
        }
        if (eligibleOldIds.length === 0) continue;
        const principalInfo: PrincipalInfo = { principal: principalId, label: null };
        const fresh = await this.ensureFreeRolloverAllowance(principalInfo, month);
        if (!fresh) continue;
        const switchIso = this.clock().toISOString();
        for (const oldId of eligibleOldIds) {
          if (oldId === fresh.id) continue;
          reboundCount += await this.store.rebindResourcesToAllowanceAtomic({
            principal: principalId,
            fromAllowanceId: oldId,
            toAllowanceId: fresh.id,
            nowIso: switchIso,
          });
        }
      } catch (error) {
        failures.push(error);
      }
    }
    return { reboundCount, failures };
  }

  /**
   * Ensures the current UTC month's pure free-tier org-wallet Allowance exists for a
   * Principal when free-tier monthly rollover is configured. Idempotent per (principal, month).
   */
  async ensureCurrentFreeAllowance(
    p: PrincipalInfo,
    options?: { readonly maxAmount?: string },
  ): Promise<Allowance | null> {
    if (!this.options.freeTierMonthlyRollover) return null;
    const month = this.clock().toISOString().slice(0, 7);
    const maxAmountScaled =
      options?.maxAmount !== undefined ? decimal(options.maxAmount) : undefined;
    return this.ensureFreeRolloverAllowance(p, month, maxAmountScaled);
  }

  /**
   * Opens an org-wallet USD Allowance for a trusted internal login flow using the
   * standard `openAllowance` and rail validation paths. Returns `null` when the
   * organization has insufficient balance (`402`) or no org-wallet rail is enabled.
   */
  async openPreferredOrgWalletAllowance(
    p: PrincipalInfo,
    options: {
      readonly limit: string;
      readonly window: "utc-month" | "standing";
      readonly idempotencyKey: string;
    },
  ): Promise<Allowance | null> {
    const method = TAKOFORM_V1_PAYMENT_METHODS.orgWallet;
    const asset = "USD";
    const rail = this.rail(method, asset);
    if (!rail) return null;
    const now = this.clock();
    const nowMs = now.getTime();
    let windowSeconds: number | null;
    if (options.window === "standing") {
      if (!rail.support.supportsStanding) return null;
      windowSeconds = null;
    } else {
      const nextMonthMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
      const remainingSeconds = Math.floor((nextMonthMs - nowMs) / 1000);
      if (remainingSeconds < 1) return null;
      const slackSeconds = remainingSeconds > 20 ? 10 : remainingSeconds > 1 ? 1 : 0;
      const uncapped = remainingSeconds - slackSeconds;
      windowSeconds =
        rail.support.maxWindowSeconds !== null
          ? Math.min(uncapped, rail.support.maxWindowSeconds)
          : uncapped;
      if (!positiveInteger(windowSeconds) || !isWithinYear9999(nowMs + windowSeconds * 1000)) {
        return null;
      }
    }
    const body = {
      method,
      asset,
      maxAmount: options.limit,
      windowSeconds,
    };
    const requestFingerprint: RequestFingerprint = {
      method: "POST",
      routePath: "/allowances",
      queryCanonical: "",
      expectedGeneration: null,
      bodyFingerprint: await sha256Hex(canonicalDeterministicJson(body)),
      privateInputsHmac: "none",
    };
    try {
      const result = await this.openAllowance(p, body, {
        idempotencyKey: options.idempotencyKey,
        requestFingerprint,
      });
      return result.allowance.status === "active" ? result.allowance : null;
    } catch (error) {
      if (error instanceof TakoformV1Error && error.status === 402) return null;
      throw error;
    }
  }

  /**
   * Lazily roll over expired/exhausted prior-month free-tier org-wallet Allowances
   * for one Principal when a new UTC month has started. Idempotent per (principal, month).
   */
  async rolloverFreeAllowancesForPrincipal(p: PrincipalInfo): Promise<number> {
    if (!this.options.freeTierMonthlyRollover) return 0;
    const organizationId = extractOrganizationIdFromV1Principal(p.principal);
    if (
      organizationId &&
      (await readEffectiveSuspension(this.sql, { principalId: p.actor ?? null, organizationId }))
    ) {
      return 0;
    }
    const month = this.clock().toISOString().slice(0, 7);
    const currentMonthStart = `${month}-01T00:00:00.000Z`;
    const rolloverKey = `${FREE_ROLLOVER_KEY_PREFIX}${month}`;
    const candidates = await this.queryFreeRolloverCandidates(
      currentMonthStart,
      rolloverKey,
      20,
      p.principal,
    );
    if (candidates.length === 0) return 0;
    const { reboundCount, failures } = await this.applyFreeRolloverCandidates(candidates, month);
    if (failures.length) {
      throw failures.length === 1
        ? failures[0]
        : new AggregateError(failures, "Free-tier rollover failed");
    }
    return reboundCount;
  }

  /** Drive durable payment attempts even after the client stops polling. */
  async reconcilePendingAllowances(limit = 20): Promise<number> {
    if (!positiveInteger(limit)) throw new RangeError("Invalid allowance reconciliation limit");
    const failures: unknown[] = [];
    let rolledOver = 0;
    if (this.options.freeTierMonthlyRollover) {
      const month = this.clock().toISOString().slice(0, 7);
      const currentMonthStart = `${month}-01T00:00:00.000Z`;
      const rolloverKey = `${FREE_ROLLOVER_KEY_PREFIX}${month}`;
      const cursor = await this.readFreeRolloverCursor(month);
      let candidates = await this.queryFreeRolloverCandidates(
        currentMonthStart,
        rolloverKey,
        limit,
        undefined,
        cursor ?? undefined,
      );
      if (candidates.length === 0 && cursor !== null) {
        candidates = await this.queryFreeRolloverCandidates(currentMonthStart, rolloverKey, limit);
      }
      const nextCursor = candidates.length === limit ? (candidates.at(-1) ?? null) : null;
      await this.writeFreeRolloverCursor(month, nextCursor);
      if (candidates.length > 0) {
        const result = await this.applyFreeRolloverCandidates(candidates, month);
        rolledOver = result.reboundCount;
        failures.push(...result.failures);
      }
    }
    const now = this.clock().toISOString();
    // Move attempted rows to the back of the sweep, including pending or
    // failing closes whose previous reconciliation did not update the row.
    const { rows } = await this.sql.run(
      `UPDATE tf_v1_allowances SET updated_at=max(updated_at,?)
       WHERE id IN (
         SELECT a.id FROM tf_v1_allowances a
         WHERE a.state IN ('pending','closing')
           OR (a.state IN ('active','exhausted') AND (
             a.expires_at<=? OR EXISTS (
               SELECT 1 FROM tf_v1_allowance_fundings f
               WHERE f.allowance_id=a.id AND f.status='pending'
             ) OR (a.state='exhausted' AND NOT EXISTS (
               SELECT 1 FROM tf_v1_resource_billing b
               JOIN tf_v1_resources r ON r.uid=b.resource_uid AND r.principal=b.principal
               WHERE b.principal=a.principal AND b.allowance_id=a.id AND r.deleted_at IS NULL
                 AND r.confirmed_generation IS NOT NULL AND b.exit_deadline>?
             ))
           ))
         ORDER BY a.updated_at,a.id LIMIT ?
       ) RETURNING id,principal`,
      [now, now, now, limit],
    );
    for (const row of rows) {
      try {
        await this.reconcileAllowance(
          { principal: String(row.principal), label: null },
          String(row.id),
        );
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, "Allowance reconciliation failed");
    return rows.length + rolledOver;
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
    const record = await this.closeRecord(p, m, id);
    await this.admit(p, m, () =>
      this.store.requestCloseAllowanceAtomic({
        principal: p.principal,
        allowanceId: id,
        nowIso: this.clock().toISOString(),
        idempotency: record,
      }),
    );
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
      (asset !== undefined && !isAssetCode(asset)) ||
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
    await this.rolloverFreeAllowancesForPrincipal(p);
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
    await this.assertNotSuspended(p);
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
    const rail = this.rail(a.method, a.asset, true);
    if (
      a.asset !== o.asset ||
      !o.acceptedMethods.includes(a.method) ||
      !rail ||
      !this.canSettleOffering(o, rail)
    )
      throw invalidSpec();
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
    const expectedGeneration = m.expectedGeneration;
    await this.admit(p, m, () =>
      this.store.changeResourceBillingAtomic({
        principal: p.principal,
        uid,
        billing,
        expectedGeneration,
        nowIso: this.clock().toISOString(),
        idempotency: this.record(p, m, "resource_billing", uid, 200),
      }),
    );
    return { status: 200 as const, resource: (await read()).resource };
  }

  /** Allocate whole units by elapsed time across the binding and stop history.
   * Each active subinterval is a separate tariff rounding bucket. */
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
    const recordedAt = this.clock().toISOString();
    if (end > Date.parse(recordedAt)) throw invalidSpec();
    const parent = {
      principal: p.principal,
      resourceUid,
      dedupeKey: JSON.stringify([p.principal, resourceUid, dedupeKey]),
    };
    const billing = await this.store.getResourceBilling(p.principal, resourceUid);
    if (!billing) throw referenceNotFound();
    const [resource] = await this.sql.query(
      "SELECT created_at FROM tf_v1_resources WHERE principal=? AND uid=?",
      [p.principal, resourceUid],
    );
    if (!resource || start < Date.parse(String(resource.created_at))) throw invalidSpec();
    // Deletion cuts off metering from the earliest accepted DELETE until a
    // successful recovery update. Overlapping retries are coalesced below.
    const deletes = await this.sql.query(
      `SELECT d.created_at AS start,(SELECT min(u.updated_at) FROM tf_v1_operations u
        WHERE u.resource_uid=d.resource_uid AND u.generation>d.generation AND u.action='update'
        AND u.status='succeeded') AS end FROM tf_v1_operations d
        WHERE d.principal=? AND d.resource_uid=? AND d.action='delete' AND d.created_at<=?`,
      [p.principal, resourceUid, new Date(end).toISOString()],
    );
    const windows = await this.sql.query(
      `SELECT id,stopped_intervals_json,expires_at FROM tf_v1_allowances WHERE principal=? AND id IN
       (SELECT j.value ->> '$.allowanceId' FROM tf_v1_resource_billing b,json_each(b.binding_segments_json) j
        WHERE b.principal=? AND b.resource_uid=?)`,
      [p.principal, p.principal, resourceUid],
    );
    const toWindow = (r: { start: unknown; end: unknown }) => ({
      start: Date.parse(String(r.start)),
      end: r.end === null ? Infinity : Date.parse(String(r.end)),
    });
    const deleteStops = deletes.map((r) => toWindow({ start: r.start, end: r.end }));
    const stops = new Map(
      windows.map((r) => {
        const list = (
          JSON.parse(String(r.stopped_intervals_json)) as { start: string; end: string | null }[]
        ).map(toWindow);
        if (typeof r.expires_at === "string")
          list.push({ start: Date.parse(r.expires_at), end: Infinity });
        return [String(r.id), [...deleteStops, ...list].sort((a, b) => a.start - b.start)] as const;
      }),
    );
    const segments: MeteredUsageInput[] = [];
    let wasStopped = false;
    for (const binding of billing.bindingSegments) {
      const from = Math.max(start, Date.parse(binding.start));
      const until = Math.min(end, binding.end === null ? Infinity : Date.parse(binding.end));
      const point =
        start === end &&
        from === start &&
        (binding.end === null || start < Date.parse(binding.end));
      if (
        (!point && from >= until) ||
        binding.pricing !== "metered" ||
        binding.allowanceId === null
      )
        continue;
      const o = this.pinnedOffering(binding.offering.id, binding.offering.revision);
      const component = o.components.find((c) => c.kind === "metered" && c.meter === meter);
      if (component?.kind !== "metered") continue;
      let cursor = from;
      const allowanceId = binding.allowanceId;
      const add = (begin: number, finish: number) =>
        segments.push({
          ...parent,
          id: crypto.randomUUID(),
          allowanceId,
          offering: binding.offering,
          componentId: component.id,
          asset: o.asset,
          meter,
          quantity: "0",
          amount: "0",
          tariff: {
            unitPrice: component.unitPrice,
            unitQuantity: component.unitQuantity,
            billingPrecision: o.billingPrecision,
          },
          periodStart: new Date(begin).toISOString(),
          periodEnd: new Date(finish).toISOString(),
          recordedAt,
        });
      for (const stop of stops.get(binding.allowanceId) ?? []) {
        if (stop.end <= cursor || stop.start > until || (!point && stop.start === until)) continue;
        wasStopped = true;
        if (cursor < stop.start) add(cursor, Math.min(stop.start, until));
        cursor = Math.max(cursor, stop.end);
        if (cursor > until || (!point && cursor === until)) break;
      }
      if (cursor < until || (point && cursor === from)) add(cursor, until);
    }
    if (!segments.length) {
      if (await this.store.hasMeteredMeasurement(parent)) return false;
      throw wasStopped ? allowanceStateConflict() : invalidSpec();
    }
    const quantities = BigInt(quantity);
    const duration = (s: MeteredUsageInput) =>
      BigInt(Date.parse(s.periodEnd) - Date.parse(s.periodStart));
    const active = segments.reduce((sum, s) => sum + duration(s), 0n);
    const full = BigInt(end - start);
    let billable = full === 0n ? quantities : (quantities * active + full / 2n) / full;
    if (quantities > 0n && billable === 0n) billable = 1n;
    let remaining = billable;
    for (const [i, s] of segments.entries()) {
      const allocated = i === segments.length - 1 ? remaining : (billable * duration(s)) / active;
      s.quantity = allocated.toString();
      remaining -= allocated;
    }
    const inserted = await this.store.recordMeteredUsageSegmentsAtomic(parent, segments);
    for (const id of new Set(segments.map((s) => s.allowanceId)))
      await this.afterOperationSettled(p, id);
    return inserted;
  }

  async afterOperationSettled(p: PrincipalInfo, id?: string | null) {
    if (!id) return;
    const a = await this.expireIfDue(p, await this.raw(p, id));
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
    await this.rolloverFreeAllowancesForPrincipal(p);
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
