/** Host-owned Payment Method adapters for the Settlement Profile. */
import type { HoldReceipt, OrgBilling } from "../org-billing.ts";
import type { Clock, JsonObject } from "../ports.ts";
import { formatDecimalAmount, parseAllowanceAmount } from "./money.ts";
import type {
  Allowance,
  CreateAllowanceRequest,
  NextAction,
  PaymentMethodSupport,
  PrincipalInfo,
  TakoformV1PaymentAttemptContext,
  TakoformV1PaymentRailAdapter,
  TakoformV1PaymentRailResult,
} from "./types.ts";
import { isSafeBrowserUrl, isWithinYear9999 } from "./validation.ts";

const USD_MICRO_SCALE = 100n;
const USD_CENT_SCALE = 1_000_000n;
const MAX_SAFE_MICROS = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_SAFE_CENTS = BigInt(Number.MAX_SAFE_INTEGER);
const WALLET_MAX_AMOUNT = formatDecimalAmount(MAX_SAFE_MICROS * USD_MICRO_SCALE);
// A fully unused checkout must also be creditable through the USD-micros wallet.
const STRIPE_MAX_AMOUNT = formatDecimalAmount(
  ((MAX_SAFE_MICROS * USD_MICRO_SCALE) / USD_CENT_SCALE) * USD_CENT_SCALE,
);
const ALLOWANCE_MAX_AMOUNT = "999999999999999999.99999999";

export const TAKOFORM_V1_PAYMENT_METHODS = Object.freeze({
  orgWallet: "https://takoserver.com/payment-methods/org-wallet/1.0.0",
  stripeCheckout: "https://takoserver.com/payment-methods/stripe-checkout/1.0.0",
} as const);

/** Operator condition: finite org-wallet holds must outlive the window plus drain margin; standing windows need escrow or a non-expiring hold. */
export const ORG_WALLET_HOLD_TTL_PRECONDITION =
  "A finite organization-wallet hold must outlive the funding window and settlement drain margin; standing funding requires prepaid escrow or a genuinely non-expiring hold. Expired holds never confirm funding.";

/** Anti-hoarding condition: expiring included wallet credit can only back a finite window ending on or before the credit expiry. */
export const ORG_WALLET_EXPIRING_CREDIT_WINDOW_PRECONDITION =
  "Expiring included organization-wallet credit requires a finite Allowance window ending on or before the credit expiry.";

/** Rollover condition: automatic monthly free-tier rollover may only debit current-month included free credit, never purchased or subscription balance. */
export const ORG_WALLET_PURE_FREE_CREDIT_PRECONDITION =
  "Free-tier rollover requires 100% current-month included free credit.";

export interface EscrowCreditSlice {
  readonly kind: "plan-included" | "purchased";
  readonly consumptionClass: "free" | "subscription" | "purchased";
  readonly expiresAt: string | null;
  readonly amountMicros: number;
}

export interface EscrowCreditSliceAggregate {
  readonly kind: "plan-included" | "purchased";
  readonly consumptionClass: "free" | "subscription" | "purchased";
  readonly expiresAt: string | null;
  readonly amountMicros: string;
}

export interface PaymentRailJournal {
  /** A strong read after write from durable storage. */
  read(key: string): Promise<JsonObject | null>;
  /** Durable per-key replacement; callers must preserve their own idempotency keys. */
  write(key: string, value: JsonObject): Promise<void>;
  /** Insert only when absent and return the winning durable record. */
  writeIfAbsent?(key: string, value: JsonObject): Promise<JsonObject>;
  /** Atomically freeze the close refund plan once on a settling close record and return the winning record. */
  freezeClosePlan?(
    key: string,
    candidateRecord: JsonObject,
    refundPlan: JsonObject,
  ): Promise<JsonObject>;
  /** Atomically transition a non-confirmed close record to confirmed and return the winning record. */
  confirmClose?(key: string, confirmedRecord: JsonObject): Promise<JsonObject>;
  /** Return every committed intent in the Allowance prefix with strong read-after-write consistency. */
  list(prefix: string): Promise<readonly { readonly key: string; readonly value: JsonObject }[]>;
  /** Bounded legacy escrow rows which predate captured amount journaling. */
  unresolvedEscrow?(
    prefix: string,
    limit: number,
  ): Promise<readonly { readonly key: string; readonly value: JsonObject }[]>;
  /** Stamp one attempt without replacing a concurrent journal update. */
  resolveEscrow?(
    key: string,
    capturedMicros: number,
    creditSlices?: readonly EscrowCreditSlice[],
  ): Promise<void>;
  /** Persist and return an exact, attempt-deduplicated escrow total. */
  summarizeEscrow?(
    prefix: string,
    summaryKey: string,
  ): Promise<{ readonly depositsMicros: string; readonly unresolvedCount: number }>;
  /** Aggregate captured escrow lot provenance across all confirmed escrow attempts. */
  summarizeEscrowSlices?(prefix: string): Promise<readonly EscrowCreditSliceAggregate[]>;
  /** Exclude historical escrow records from the close's live-hold pass. */
  listWalletHolds?(
    prefix: string,
  ): Promise<readonly { readonly key: string; readonly value: JsonObject }[]>;
}

export interface OrgWalletRailDependencies {
  readonly billing: Pick<OrgBilling, "hold" | "readHold" | "capture" | "release">;
  /** Maps an authenticated Host Principal to its existing billing organization. */
  readonly organizationId: (principal: PrincipalInfo) => string | Promise<string>;
  readonly journal: PaymentRailJournal;
  /** Current org-wallet tariff revision required by the existing hold contract. */
  readonly pricingRevision: string;
  /** Clock used to enforce expiry boundaries on funding and when returning unused included credit on close. */
  readonly clock?: Clock;
  /** Required drain/reconciliation margin beyond a finite funding window. */
  readonly settlementBufferSeconds?: number;
  /** Reads exact hold-allocated source credit lot slices before capturing an escrow hold. */
  readonly readHoldCreditSlices?: (
    organizationId: string,
    reference: string,
    expectedMicros: number,
  ) => Promise<readonly EscrowCreditSlice[]>;
  /** Reads exact captured source credit lot slices for one escrow hold reference. */
  readonly readCapturedCreditSlices?: (
    organizationId: string,
    reference: string,
    expectedMicros: number,
  ) => Promise<readonly EscrowCreditSlice[]>;
  /** Durable prepaid escrow for allowances that outlive the org-wallet hold TTL. Returns actual credited micros when known. */
  readonly credit?: (input: {
    readonly organizationId: string;
    readonly amountMicros: number;
    readonly idempotencyKey: string;
    readonly kind?: "plan-included" | "purchased";
    readonly consumptionClass?: "free" | "subscription" | "purchased";
    readonly expiresAt?: string | null;
  }) => Promise<number> | Promise<void>;
}

export interface StripeCheckoutSession {
  readonly id: string;
  readonly url: string;
}

export type StripeCheckoutSessionStatus =
  | { readonly status: "pending"; readonly url?: string }
  | {
      readonly status: "paid";
      readonly receiptUrl?: string | null;
      readonly amountCents?: number;
      readonly currency?: string;
      readonly organizationId?: string;
      readonly allowanceId?: string;
      readonly attemptId?: string;
    }
  | { readonly status: "failed"; readonly detail?: string }
  | { readonly status: "expired" | "cancelled"; readonly detail?: string };

export interface StripeCheckoutClient {
  createCheckoutSession(input: {
    readonly organizationId: string;
    readonly amountCents: number;
    readonly currency: string;
    readonly idempotencyKey: string;
    readonly successUrl: string;
    readonly cancelUrl: string;
    readonly metadata: Readonly<Record<string, string>>;
  }): Promise<StripeCheckoutSession>;
  /** `paid` is an authoritative status for the created session's amount, currency, and owner. */
  getCheckoutSessionStatus(sessionRef: string): Promise<StripeCheckoutSessionStatus>;
}

export interface StripeCreditInput {
  readonly organizationId: string;
  /** Exact USD amount with no more than six fractional digits. */
  readonly amount: string;
  readonly idempotencyKey: string;
}

export interface StripeCheckoutRailDependencies {
  readonly stripe: StripeCheckoutClient;
  readonly journal: PaymentRailJournal;
  readonly organizationId: (principal: PrincipalInfo) => string | Promise<string>;
  readonly credit: (input: StripeCreditInput) => Promise<void>;
  readonly successUrl: string;
  readonly cancelUrl: string;
}

const ORG_WALLET_SUPPORT: PaymentMethodSupport = Object.freeze({
  method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
  label: "Organization wallet",
  asset: "USD",
  billingModel: "prepaid",
  minAmount: "0.000001",
  maxAmount: WALLET_MAX_AMOUNT,
  supportsStanding: true,
  maxWindowSeconds: null,
  supportsTopUp: true,
  refundPolicy: "credit_only",
  autonomous: true,
  challengeRequired: false,
});

const STRIPE_CHECKOUT_SUPPORT: PaymentMethodSupport = Object.freeze({
  method: TAKOFORM_V1_PAYMENT_METHODS.stripeCheckout,
  label: "Card checkout",
  asset: "USD",
  billingModel: "prepaid",
  minAmount: "0.01",
  maxAmount: STRIPE_MAX_AMOUNT,
  supportsStanding: true,
  maxWindowSeconds: null,
  supportsTopUp: true,
  refundPolicy: "credit_only",
  autonomous: false,
  challengeRequired: false,
});

const INVOICE_SUPPORT: PaymentMethodSupport = Object.freeze({
  method: "https://takoserver.com/payment-methods/invoice/1.0.0",
  label: "Invoice",
  asset: "USD",
  billingModel: "postpaid",
  minAmount: "0",
  maxAmount: ALLOWANCE_MAX_AMOUNT,
  supportsStanding: true,
  maxWindowSeconds: null,
  supportsTopUp: false,
  refundPolicy: "none",
  autonomous: true,
});

class PaymentInputError extends RangeError {}

function assertUsdAmount(
  value: string,
  fractionalUnits: bigint,
  max: bigint,
  label: string,
): bigint {
  let scaled: bigint;
  try {
    scaled = parseAllowanceAmount(value);
  } catch {
    throw new PaymentInputError(`${label} must be a valid Allowance DecimalAmount`);
  }
  if (scaled % fractionalUnits !== 0n)
    throw new PaymentInputError(
      fractionalUnits === USD_MICRO_SCALE
        ? "USD wallet amounts must be exact whole micros."
        : "USD checkout amounts must be exact whole cents.",
    );
  if (scaled > max) {
    throw new PaymentInputError(`${label} is outside the Payment Method amount range`);
  }
  return scaled;
}

function toMicros(amount: string): number {
  const scaled = assertUsdAmount(
    amount,
    USD_MICRO_SCALE,
    MAX_SAFE_MICROS * USD_MICRO_SCALE,
    "USD amount",
  );
  return Number(scaled / USD_MICRO_SCALE);
}

function toCents(amount: string): number {
  const scaled = assertUsdAmount(
    amount,
    USD_CENT_SCALE,
    MAX_SAFE_CENTS * USD_CENT_SCALE,
    "USD amount",
  );
  if (scaled === 0n) throw new PaymentInputError("Stripe checkout amount must be positive");
  return Number(scaled / USD_CENT_SCALE);
}

function safeKey(value: string): string {
  return encodeURIComponent(value);
}

function journalKey(kind: string, org: string, allowanceId: string, attemptId: string): string {
  return `takoform-v1/payment/${kind}/${safeKey(org)}/${safeKey(allowanceId)}/${safeKey(attemptId)}`;
}

function paymentFailure(detail: unknown): TakoformV1PaymentRailResult {
  return {
    status: "failed",
    detail:
      detail instanceof PaymentInputError
        ? detail.message
        : typeof detail === "string"
          ? detail
          : "Payment rail operation failed",
  };
}

// A transport or journal failure can occur after an external debit succeeded.
function attemptError(error: unknown): TakoformV1PaymentRailResult {
  return error instanceof PaymentInputError
    ? paymentFailure(error)
    : { status: "pending", nextAction: null };
}

function nextAction(url: string): NextAction {
  return { kind: "redirect", url, instructions: "Complete checkout to fund this Allowance." };
}

function amountForOpen(request: CreateAllowanceRequest): string {
  if (request.asset !== "USD") throw new PaymentInputError("Payment Method supports USD only");
  return request.maxAmount;
}

function extensionEnd(allowance: Allowance, seconds: number): number {
  const expiry = Date.parse(allowance.windowExpiresAt ?? "");
  const end = expiry + seconds * 1000;
  if (
    !Number.isSafeInteger(seconds) ||
    seconds < 1 ||
    allowance.windowSeconds === null ||
    !isWithinYear9999(end)
  ) {
    throw new PaymentInputError("A funding extension requires a valid finite window.");
  }
  return end;
}

// The Host absorbs any fraction of one USD micro on an already accepted charge.
// Keep the exact public ledger amount and round only the final rail movement.
function billableWalletMicros(amount: string): bigint {
  return parseAllowanceAmount(amount) / USD_MICRO_SCALE;
}

async function confirmExtension(journal: PaymentRailJournal, key: string, seconds: number) {
  const prior = await journal.read(key);
  if (prior && (prior.kind !== "extension" || prior.extendSeconds !== seconds))
    throw new PaymentInputError("Payment attempt identity conflict");
  if (!prior) await journal.write(key, { kind: "extension", extendSeconds: seconds });
  return { status: "confirmed", receiptUrl: null } as const;
}

// Before the journal acknowledges the intent there is nothing for reconcile()
// to look up. Throw transient errors so the engine replays the original command.
function dispatchError(error: unknown): TakoformV1PaymentRailResult {
  if (error instanceof PaymentInputError) return paymentFailure(error);
  throw error;
}

function attemptRecordKey(
  kind: string,
  org: string,
  allowanceId: string,
  attemptId: string,
): string {
  return journalKey(kind, org, allowanceId, attemptId);
}

function asRecord(value: JsonObject | null): Record<string, unknown> | null {
  return value ? { ...value } : null;
}

function jsonRecord(value: Record<string, unknown>): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

async function digestHex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function holdReference(
  kind: string,
  org: string,
  allowanceId: string,
  attemptId: string,
): Promise<string> {
  return `tf1-${(await digestHex(`${kind}\u0000${org}\u0000${allowanceId}\u0000${attemptId}`)).slice(0, 64)}`;
}

const CANONICAL_ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

export function isCanonicalIsoDateTime(value: unknown): value is string {
  if (typeof value !== "string" || !CANONICAL_ISO_DATETIME.test(value)) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

export function isValidEscrowCreditSliceClassification(
  kind: unknown,
  consumptionClass: unknown,
  expiresAt: unknown,
): boolean {
  if (kind === "purchased") {
    return consumptionClass === "purchased" && expiresAt === null;
  }
  if (kind === "plan-included") {
    return (
      (consumptionClass === "free" || consumptionClass === "subscription") &&
      (expiresAt === null || isCanonicalIsoDateTime(expiresAt))
    );
  }
  return false;
}

function creditClassSpendRank(consumptionClass: EscrowCreditSlice["consumptionClass"]): number {
  switch (consumptionClass) {
    case "free":
      return 0;
    case "subscription":
      return 1;
    case "purchased":
      return 2;
  }
}

interface BigIntEscrowSlice {
  readonly kind: "plan-included" | "purchased";
  readonly consumptionClass: "free" | "subscription" | "purchased";
  readonly expiresAt: string | null;
  readonly amountMicros: bigint;
}

interface PlannedEscrowRefundSlice {
  readonly kind: "plan-included" | "purchased";
  readonly consumptionClass: "free" | "subscription" | "purchased";
  readonly expiresAt: string | null;
  readonly amountMicros: number;
  readonly idempotencyKey: string;
}

interface PlannedEscrowRefund {
  readonly slices: readonly PlannedEscrowRefundSlice[];
  readonly refundedAmount?: string;
}

function compareEscrowSlices(
  left: Pick<BigIntEscrowSlice, "kind" | "consumptionClass" | "expiresAt">,
  right: Pick<BigIntEscrowSlice, "kind" | "consumptionClass" | "expiresAt">,
): number {
  const classDiff =
    creditClassSpendRank(left.consumptionClass) - creditClassSpendRank(right.consumptionClass);
  if (classDiff !== 0) return classDiff;
  const leftNull = left.expiresAt === null ? 1 : 0;
  const rightNull = right.expiresAt === null ? 1 : 0;
  if (leftNull !== rightNull) return leftNull - rightNull;
  if (left.expiresAt !== null && right.expiresAt !== null && left.expiresAt !== right.expiresAt) {
    return left.expiresAt < right.expiresAt ? -1 : 1;
  }
  if (left.kind !== right.kind) return left.kind < right.kind ? -1 : 1;
  return 0;
}

function mergeAndSortEscrowSlices(slices: readonly BigIntEscrowSlice[]): BigIntEscrowSlice[] {
  const grouped = new Map<string, BigIntEscrowSlice>();
  for (const slice of slices) {
    if (slice.amountMicros <= 0n) {
      throw new TypeError("Escrow credit slice amount must be positive");
    }
    if (
      !isValidEscrowCreditSliceClassification(slice.kind, slice.consumptionClass, slice.expiresAt)
    ) {
      throw new TypeError("Invalid escrow credit slice classification");
    }
    const key = `${slice.kind}\u0000${slice.consumptionClass}\u0000${slice.expiresAt ?? ""}`;
    const existing = grouped.get(key);
    if (existing) {
      grouped.set(key, {
        ...existing,
        amountMicros: existing.amountMicros + slice.amountMicros,
      });
    } else {
      grouped.set(key, slice);
    }
  }
  return [...grouped.values()].sort(compareEscrowSlices);
}

function parseEscrowSlices(raw: unknown, expectedTotal: bigint | null = null): BigIntEscrowSlice[] {
  if (!Array.isArray(raw)) throw new TypeError("Invalid escrow credit slices");
  const parsed: BigIntEscrowSlice[] = [];
  let sum = 0n;
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new TypeError("Invalid escrow credit slice entry");
    }
    const row = entry as Record<string, unknown>;
    if (!isValidEscrowCreditSliceClassification(row.kind, row.consumptionClass, row.expiresAt)) {
      throw new TypeError("Invalid escrow credit slice classification");
    }
    let amount: bigint;
    if (typeof row.amountMicros === "number") {
      if (!Number.isSafeInteger(row.amountMicros) || row.amountMicros <= 0) {
        throw new TypeError("Invalid escrow credit slice amount");
      }
      amount = BigInt(row.amountMicros);
    } else if (typeof row.amountMicros === "string" && /^[1-9]\d*$/u.test(row.amountMicros)) {
      amount = BigInt(row.amountMicros);
    } else {
      throw new TypeError("Invalid escrow credit slice amount");
    }
    sum += amount;
    parsed.push({
      kind: row.kind as EscrowCreditSlice["kind"],
      consumptionClass: row.consumptionClass as EscrowCreditSlice["consumptionClass"],
      expiresAt: row.expiresAt === null ? null : String(row.expiresAt),
      amountMicros: amount,
    });
  }
  if (expectedTotal !== null && sum !== expectedTotal) {
    throw new TypeError("Escrow credit slices do not sum to captured total");
  }
  return mergeAndSortEscrowSlices(parsed);
}

function parseFrozenRefundPlan(raw: unknown): PlannedEscrowRefund | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const plan = raw as Record<string, unknown>;
  if (!Array.isArray(plan.slices)) return null;
  if (plan.refundedAmount !== undefined && typeof plan.refundedAmount !== "string") return null;
  const slices: PlannedEscrowRefundSlice[] = [];
  for (const entry of plan.slices) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
    const row = entry as Record<string, unknown>;
    if (
      !isValidEscrowCreditSliceClassification(row.kind, row.consumptionClass, row.expiresAt) ||
      typeof row.amountMicros !== "number" ||
      !Number.isSafeInteger(row.amountMicros) ||
      row.amountMicros <= 0 ||
      typeof row.idempotencyKey !== "string" ||
      row.idempotencyKey.length === 0
    )
      return null;
    slices.push({
      kind: row.kind as EscrowCreditSlice["kind"],
      consumptionClass: row.consumptionClass as EscrowCreditSlice["consumptionClass"],
      expiresAt: row.expiresAt === null ? null : String(row.expiresAt),
      amountMicros: row.amountMicros,
      idempotencyKey: row.idempotencyKey,
    });
  }
  return {
    slices,
    ...(plan.refundedAmount !== undefined ? { refundedAmount: plan.refundedAmount } : {}),
  };
}

async function buildEscrowRefundPlan(input: {
  readonly org: string;
  readonly allowanceId: string;
  readonly deposits: bigint;
  readonly targetMicros: bigint;
  readonly capturedSlices: readonly BigIntEscrowSlice[];
  readonly closeNowIso: string;
}): Promise<PlannedEscrowRefund | null> {
  const sorted = mergeAndSortEscrowSlices(input.capturedSlices);
  const totalCaptured = sorted.reduce((acc, slice) => acc + slice.amountMicros, 0n);
  if (totalCaptured !== input.deposits) {
    throw new TypeError("Captured escrow slices do not match total deposits");
  }
  let spendRemaining = input.targetMicros;
  const unusedSlices: BigIntEscrowSlice[] = [];
  for (const slice of sorted) {
    const consumed = spendRemaining < slice.amountMicros ? spendRemaining : slice.amountMicros;
    spendRemaining -= consumed;
    const unused = slice.amountMicros - consumed;
    if (unused > 0n) {
      unusedSlices.push({ ...slice, amountMicros: unused });
    }
  }
  if (spendRemaining !== 0n) {
    throw new TypeError("Escrow spend allocation invariant violated");
  }
  const legacySinglePurchased =
    unusedSlices.length === 1 &&
    unusedSlices[0]?.kind === "purchased" &&
    unusedSlices[0]?.consumptionClass === "purchased" &&
    unusedSlices[0]?.expiresAt === null;
  const slices: PlannedEscrowRefundSlice[] = [];
  let creditedTotal = 0n;
  let droppedTotal = 0n;
  for (let index = 0; index < unusedSlices.length; index++) {
    const slice = unusedSlices[index];
    if (!slice) continue;
    if (slice.expiresAt !== null && slice.expiresAt <= input.closeNowIso) {
      droppedTotal += slice.amountMicros;
      continue;
    }
    if (slice.amountMicros > MAX_SAFE_MICROS) return null;
    const idempotencyKey = legacySinglePurchased
      ? await holdReference("escrow-close", input.org, input.allowanceId, "credit")
      : await holdReference("escrow-close", input.org, input.allowanceId, `credit:${index}`);
    slices.push({
      kind: slice.kind,
      consumptionClass: slice.consumptionClass,
      expiresAt: slice.expiresAt,
      amountMicros: Number(slice.amountMicros),
      idempotencyKey,
    });
    creditedTotal += slice.amountMicros;
  }
  return {
    slices,
    ...(droppedTotal > 0n
      ? { refundedAmount: formatDecimalAmount(creditedTotal * USD_MICRO_SCALE) }
      : {}),
  };
}

function earliestSliceExpiryMs(
  slices: readonly Pick<EscrowCreditSlice, "expiresAt">[],
): number | null {
  let earliest: number | null = null;
  for (const slice of slices) {
    if (slice.expiresAt === null) continue;
    const ms = Date.parse(slice.expiresAt);
    if (!Number.isFinite(ms)) throw new TypeError("Invalid escrow credit slice expiry");
    if (earliest === null || ms < earliest) earliest = ms;
  }
  return earliest;
}

function tightenActivationDeadline(current: string | undefined, candidateMs: number): string {
  const bounded = Math.max(-8_640_000_000_000_000, candidateMs);
  const candidateIso = new Date(bounded).toISOString();
  if (current === undefined) return candidateIso;
  const currentMs = Date.parse(current);
  return Number.isFinite(currentMs) && currentMs <= bounded ? current : candidateIso;
}

function assertJournalRecord(record: Record<string, unknown>, kind: string, amount: string): void {
  if (record.kind !== kind || record.amount !== amount)
    throw new PaymentInputError("Payment attempt identity conflict");
}

/** Synchronous prepaid organization-wallet rail backed by durable org-wallet holds. */
export function createOrgWalletPaymentRailAdapter(
  deps: OrgWalletRailDependencies,
): TakoformV1PaymentRailAdapter {
  if (
    deps.settlementBufferSeconds !== undefined &&
    (!Number.isSafeInteger(deps.settlementBufferSeconds) || deps.settlementBufferSeconds < 0)
  )
    throw new RangeError("Wallet settlementBufferSeconds must be a nonnegative integer.");
  if (
    deps.readCapturedCreditSlices &&
    deps.journal.summarizeEscrow &&
    !deps.journal.summarizeEscrowSlices
  ) {
    throw new TypeError(
      "Organization wallet escrow journal requires summarizeEscrowSlices when readCapturedCreditSlices is enabled.",
    );
  }
  const orgFor = async (context: TakoformV1PaymentAttemptContext) => {
    const org = await deps.organizationId(context.principal);
    if (!org) throw new PaymentInputError("Organization billing identity is required");
    return org;
  };

  async function completeFunding(
    record: Record<string, unknown>,
    receipt: HoldReceipt,
    requiredWindowSeconds: number | null,
    key: string,
  ): Promise<TakoformV1PaymentRailResult> {
    const org = String(record.org);
    const allowanceId = String(record.allowanceId);
    const amount = String(record.amount);
    const attemptId = String(record.attemptId);
    const micros = toMicros(amount);
    const mode = record.mode === "escrow" ? "escrow" : "hold";
    if (receipt.status === "expired" || receipt.status === "released")
      return paymentFailure(`Organization wallet hold is ${receipt.status}`);
    let activationDeadline: string | undefined;
    if (mode === "hold" && receipt.expiresAt !== null) {
      const expires = Date.parse(receipt.expiresAt);
      const requiredUntil = typeof record.requiredUntil === "number" ? record.requiredUntil : null;
      const margin =
        typeof record.bufferSeconds === "number"
          ? record.bufferSeconds
          : deps.settlementBufferSeconds;
      if (
        record.kind === "open" &&
        requiredWindowSeconds !== null &&
        margin !== undefined &&
        Number.isFinite(expires)
      ) {
        // Only the Host knows the actual activation instant. A late duplicate
        // must never release a hold that an earlier dispatch may have activated.
        const deadline = expires - (requiredWindowSeconds + margin) * 1000;
        // Out-of-range historical deadlines cannot authorize activation.
        activationDeadline = new Date(Math.max(-8_640_000_000_000_000, deadline)).toISOString();
      } else if (
        record.kind === "open" ||
        !Number.isFinite(expires) ||
        requiredUntil === null ||
        expires < requiredUntil
      ) {
        try {
          await deps.billing.release(org, String(record.reference));
        } catch {
          return { status: "pending", nextAction: null };
        }
        await deps.journal.write(
          key,
          jsonRecord({
            ...record,
            mode,
            receiptStatus: "released",
            terminalDetail: ORG_WALLET_HOLD_TTL_PRECONDITION,
          }),
        );
        return paymentFailure(ORG_WALLET_HOLD_TTL_PRECONDITION);
      }
    }
    const pureFreeMaxExpiryIso =
      typeof record.requirePureFreeCreditMaxExpiryIso === "string"
        ? record.requirePureFreeCreditMaxExpiryIso
        : null;
    const isPureFreeSlices = (slices: readonly EscrowCreditSlice[], maxExpiryIso: string) => {
      if (!isCanonicalIsoDateTime(maxExpiryIso) || slices.length === 0) return false;
      const maxExpiryMs = Date.parse(maxExpiryIso);
      if (!Number.isFinite(maxExpiryMs)) return false;
      return slices.every(
        (slice) =>
          slice.kind === "plan-included" &&
          slice.consumptionClass === "free" &&
          slice.expiresAt !== null &&
          isCanonicalIsoDateTime(slice.expiresAt) &&
          Date.parse(slice.expiresAt) <= maxExpiryMs,
      );
    };
    if (
      pureFreeMaxExpiryIso !== null &&
      receipt.status === "live" &&
      receipt.amountMicros > 0 &&
      !deps.readHoldCreditSlices
    ) {
      try {
        await deps.billing.release(org, String(record.reference));
      } catch {
        return { status: "pending", nextAction: null };
      }
      await deps.journal.write(
        key,
        jsonRecord({
          ...record,
          mode,
          receiptStatus: "released",
          terminalDetail: ORG_WALLET_PURE_FREE_CREDIT_PRECONDITION,
        }),
      );
      return paymentFailure(ORG_WALLET_PURE_FREE_CREDIT_PRECONDITION);
    }
    let holdSlicesForJournal: readonly EscrowCreditSlice[] | undefined;
    if (receipt.status === "live" && receipt.amountMicros > 0 && deps.readHoldCreditSlices) {
      let holdSlices: readonly EscrowCreditSlice[];
      try {
        holdSlices = await deps.readHoldCreditSlices(
          org,
          String(record.reference),
          receipt.amountMicros,
        );
        parseEscrowSlices(holdSlices, BigInt(receipt.amountMicros));
      } catch {
        return { status: "pending", nextAction: null };
      }
      holdSlicesForJournal = holdSlices;
      if (pureFreeMaxExpiryIso !== null && !isPureFreeSlices(holdSlices, pureFreeMaxExpiryIso)) {
        try {
          await deps.billing.release(org, String(record.reference));
        } catch {
          return { status: "pending", nextAction: null };
        }
        await deps.journal.write(
          key,
          jsonRecord({
            ...record,
            mode,
            receiptStatus: "released",
            terminalDetail: ORG_WALLET_PURE_FREE_CREDIT_PRECONDITION,
          }),
        );
        return paymentFailure(ORG_WALLET_PURE_FREE_CREDIT_PRECONDITION);
      }
      const earliestExpiryMs = earliestSliceExpiryMs(holdSlices);
      if (earliestExpiryMs !== null) {
        const nowMs = (deps.clock ?? (() => new Date()))().getTime();
        const windowEndMs =
          typeof record.windowEndMs === "number"
            ? record.windowEndMs
            : typeof record.requiredUntil === "number" && typeof record.bufferSeconds === "number"
              ? record.requiredUntil - record.bufferSeconds * 1000
              : null;
        const openExceedsExpiry =
          record.kind === "open" &&
          (requiredWindowSeconds === null ||
            earliestExpiryMs <= nowMs ||
            nowMs + requiredWindowSeconds * 1000 > earliestExpiryMs);
        const fundExceedsExpiry =
          record.kind === "fund" &&
          (requiredWindowSeconds === null ||
            windowEndMs === null ||
            !Number.isFinite(windowEndMs) ||
            earliestExpiryMs <= nowMs ||
            windowEndMs > earliestExpiryMs);
        const canReleaseLiveHold =
          mode === "escrow" ||
          record.kind === "fund" ||
          requiredWindowSeconds === null ||
          record.receiptStatus === undefined;
        if ((openExceedsExpiry || fundExceedsExpiry) && canReleaseLiveHold) {
          try {
            await deps.billing.release(org, String(record.reference));
          } catch {
            return { status: "pending", nextAction: null };
          }
          await deps.journal.write(
            key,
            jsonRecord({
              ...record,
              mode,
              receiptStatus: "released",
              terminalDetail: ORG_WALLET_EXPIRING_CREDIT_WINDOW_PRECONDITION,
            }),
          );
          return paymentFailure(ORG_WALLET_EXPIRING_CREDIT_WINDOW_PRECONDITION);
        }
        if (record.kind === "open" && requiredWindowSeconds !== null) {
          activationDeadline = tightenActivationDeadline(
            activationDeadline,
            earliestExpiryMs - requiredWindowSeconds * 1000,
          );
        }
      }
    }
    if (mode === "escrow" && receipt.status === "live") {
      try {
        receipt = await deps.billing.capture({
          organizationId: org,
          reference: String(record.reference),
          amountMicros: micros,
          actualMicros: String(micros),
          measurementFingerprint: await digestHex(
            `prepaid\u0000${allowanceId}\u0000${attemptId}\u0000${micros}`,
          ),
        });
      } catch {
        try {
          receipt = await deps.billing.readHold(org, String(record.reference));
          if (receipt.status === "live") return { status: "pending", nextAction: null };
        } catch {
          return { status: "pending", nextAction: null };
        }
      }
    }
    const funded =
      mode === "escrow"
        ? receipt.status === "captured" && receipt.capturedMicros === micros
        : receipt.status === "live";
    let creditSlices: readonly EscrowCreditSlice[] | undefined;
    if (
      mode === "escrow" &&
      receipt.status === "captured" &&
      receipt.capturedMicros > 0 &&
      deps.readCapturedCreditSlices
    ) {
      try {
        creditSlices = await deps.readCapturedCreditSlices(
          org,
          String(record.reference),
          receipt.capturedMicros,
        );
        parseEscrowSlices(creditSlices, BigInt(receipt.capturedMicros));
      } catch {
        return { status: "pending", nextAction: null };
      }
      if (pureFreeMaxExpiryIso !== null && !isPureFreeSlices(creditSlices, pureFreeMaxExpiryIso)) {
        // Defense in depth: if a captured escrow hold ever included non-free credit,
        // force backing rejection so the engine immediately closes and refunds cleanly.
        activationDeadline = new Date(-8_640_000_000_000_000).toISOString();
      } else {
        const capturedEarliestExpiryMs = earliestSliceExpiryMs(creditSlices);
        if (capturedEarliestExpiryMs !== null && record.kind === "open") {
          activationDeadline =
            requiredWindowSeconds === null
              ? new Date(-8_640_000_000_000_000).toISOString()
              : tightenActivationDeadline(
                  activationDeadline,
                  capturedEarliestExpiryMs - requiredWindowSeconds * 1000,
                );
        }
      }
    } else if (
      pureFreeMaxExpiryIso !== null &&
      mode === "escrow" &&
      receipt.status === "captured" &&
      receipt.capturedMicros > 0 &&
      !deps.readCapturedCreditSlices
    ) {
      activationDeadline = new Date(-8_640_000_000_000_000).toISOString();
    }
    await deps.journal.write(
      key,
      jsonRecord({
        ...record,
        mode,
        receiptStatus: receipt.status,
        ...(mode === "escrow" && receipt.status === "captured"
          ? {
              capturedMicros: receipt.capturedMicros,
              ...(creditSlices !== undefined ? { creditSlices } : {}),
            }
          : mode === "hold" && receipt.status === "live" && holdSlicesForJournal !== undefined
            ? {
                heldMicros: receipt.amountMicros,
                creditSlices: holdSlicesForJournal,
              }
            : {}),
      }),
    );
    return funded
      ? { status: "confirmed", receiptUrl: null, ...(activationDeadline && { activationDeadline }) }
      : paymentFailure(`Organization wallet hold is ${receipt.status}`);
  }

  async function reserve(
    context: TakoformV1PaymentAttemptContext,
    allowanceId: string,
    amount: string,
    kind: "open" | "fund",
    requiredWindowSeconds: number | null,
    windowEnd: number | null = null,
  ): Promise<TakoformV1PaymentRailResult> {
    const org = await orgFor(context);
    const micros = toMicros(amount);
    const key = attemptRecordKey("org-wallet", org, allowanceId, context.attemptId);
    const existing = asRecord(await deps.journal.read(key));
    if (existing) assertJournalRecord(existing, kind, amount);
    if (typeof existing?.terminalDetail === "string")
      return paymentFailure(existing.terminalDetail);
    if (micros === 0) return paymentFailure("Wallet funding must be at least one USD micro.");
    if (existing && existing.requiredWindowSeconds !== requiredWindowSeconds)
      return paymentFailure("Payment attempt window does not match its durable intent");
    const reference =
      existing && typeof existing.reference === "string"
        ? existing.reference
        : await holdReference(kind, org, allowanceId, context.attemptId);
    const requiredUntil =
      kind === "fund" && windowEnd !== null && deps.settlementBufferSeconds !== undefined
        ? windowEnd + deps.settlementBufferSeconds * 1000
        : null;
    const record: Record<string, unknown> = {
      ...existing,
      kind,
      amount,
      org,
      allowanceId,
      attemptId: context.attemptId,
      idempotencyKey: context.idempotencyKey,
      reference,
      mode: existing?.mode ?? (deps.credit ? "escrow" : "hold"),
      requiredWindowSeconds,
      bufferSeconds: existing?.bufferSeconds ?? deps.settlementBufferSeconds ?? null,
      requiredUntil: existing?.requiredUntil ?? requiredUntil,
      windowEndMs: existing?.windowEndMs ?? windowEnd,
      pricingRevision: existing?.pricingRevision ?? deps.pricingRevision,
      ...(existing?.requirePureFreeCreditMaxExpiryIso !== undefined
        ? { requirePureFreeCreditMaxExpiryIso: existing.requirePureFreeCreditMaxExpiryIso }
        : context.requirePureFreeCreditMaxExpiryIso !== undefined
          ? { requirePureFreeCreditMaxExpiryIso: context.requirePureFreeCreditMaxExpiryIso }
          : {}),
    };
    await deps.journal.write(key, jsonRecord(record));
    try {
      const receipt = await deps.billing.hold({
        organizationId: org,
        reference,
        amountMicros: micros,
        pricingRevision: String(record.pricingRevision),
        measurementFingerprint: reference,
      });
      return completeFunding(record, receipt, requiredWindowSeconds, key);
    } catch (error) {
      const status =
        error !== null && typeof error === "object" && "status" in error
          ? Number(error.status)
          : null;
      if (status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429) {
        const terminalDetail =
          status === 402
            ? "Organization wallet has insufficient funds"
            : "Organization wallet funding was declined";
        await deps.journal.write(key, jsonRecord({ ...record, terminalDetail }));
        return paymentFailure(terminalDetail);
      }
      try {
        const receipt = await deps.billing.readHold(org, reference);
        return await completeFunding(record, receipt, requiredWindowSeconds, key);
      } catch {
        return { status: "pending", nextAction: null };
      }
    }
  }

  async function verifyExtensionBacking(
    org: string,
    allowance: Allowance,
    end: number,
    attemptId: string,
  ) {
    const rows = await deps.journal.list(
      `takoform-v1/payment/org-wallet/${safeKey(org)}/${safeKey(allowance.id)}/`,
    );
    let backed = 0n;
    for (const { value } of rows) {
      if (
        (value.kind !== "open" && value.kind !== "fund") ||
        value.terminalDetail ||
        value.attemptId === attemptId ||
        typeof value.reference !== "string"
      )
        continue;
      const receipt = await deps.billing.readHold(org, value.reference);
      if (value.mode === "escrow" && receipt.status === "captured") {
        if (receipt.capturedMicros > 0) {
          let slices: readonly BigIntEscrowSlice[] | null = null;
          if (value.creditSlices !== undefined) {
            slices = parseEscrowSlices(value.creditSlices, BigInt(receipt.capturedMicros));
          } else if (deps.readCapturedCreditSlices) {
            const rawSlices = await deps.readCapturedCreditSlices(
              org,
              value.reference,
              receipt.capturedMicros,
            );
            slices = parseEscrowSlices(rawSlices, BigInt(receipt.capturedMicros));
          }
          if (slices !== null) {
            const earliest = earliestSliceExpiryMs(slices);
            if (earliest !== null && end > earliest) {
              throw new PaymentInputError(ORG_WALLET_EXPIRING_CREDIT_WINDOW_PRECONDITION);
            }
          }
        }
        backed += BigInt(receipt.capturedMicros);
      } else if (
        value.mode !== "escrow" &&
        receipt.status === "live" &&
        (receipt.expiresAt === null ||
          (deps.settlementBufferSeconds !== undefined &&
            Date.parse(receipt.expiresAt) >= end + deps.settlementBufferSeconds * 1000))
      ) {
        if (receipt.amountMicros > 0 && deps.readHoldCreditSlices) {
          const holdSlices = await deps.readHoldCreditSlices(
            org,
            value.reference,
            receipt.amountMicros,
          );
          const earliest = earliestSliceExpiryMs(
            parseEscrowSlices(holdSlices, BigInt(receipt.amountMicros)),
          );
          if (earliest !== null && end > earliest) {
            throw new PaymentInputError(ORG_WALLET_EXPIRING_CREDIT_WINDOW_PRECONDITION);
          }
        }
        backed += BigInt(receipt.amountMicros);
      }
    }
    if (backed * USD_MICRO_SCALE < parseAllowanceAmount(allowance.maxAmount))
      throw new PaymentInputError(ORG_WALLET_HOLD_TTL_PRECONDITION);
  }

  async function settleClose(
    context: TakoformV1PaymentAttemptContext,
    allowance: Allowance,
    billedAmount?: string,
    replay = false,
  ): Promise<TakoformV1PaymentRailResult> {
    const org = await orgFor(context);
    const prefix = `takoform-v1/payment/org-wallet/${safeKey(org)}/${safeKey(allowance.id)}/`;
    const closeKey = attemptRecordKey("org-wallet-close", org, allowance.id, context.attemptId);
    const priorClose = asRecord(await deps.journal.read(closeKey));
    // The caller closes only after metering drains and freezes the collection amount.
    const suppliedMicros = billableWalletMicros(billedAmount ?? allowance.chargedAmount);
    const targetMicros =
      replay && typeof priorClose?.targetMicros === "string"
        ? BigInt(priorClose.targetMicros)
        : suppliedMicros;
    const initialCloseRecord = jsonRecord({
      kind: "close",
      org,
      allowanceId: allowance.id,
      attemptId: context.attemptId,
      idempotencyKey: context.idempotencyKey,
      targetMicros: targetMicros.toString(),
      status: "settling",
    });
    let currentClose: Record<string, unknown>;
    if (priorClose) {
      currentClose = priorClose;
    } else if (deps.journal.writeIfAbsent) {
      currentClose = { ...(await deps.journal.writeIfAbsent(closeKey, initialCloseRecord)) };
    } else {
      await deps.journal.write(closeKey, initialCloseRecord);
      currentClose = { ...initialCloseRecord };
    }
    if (String(currentClose.targetMicros) !== String(targetMicros))
      return paymentFailure("Close attempt does not match its durable settlement amount");
    if (currentClose.status === "confirmed") {
      return {
        status: "confirmed",
        receiptUrl: null,
        ...(typeof currentClose.refundedAmount === "string"
          ? { refundedAmount: currentClose.refundedAmount }
          : {}),
      };
    }
    // Current escrow funding records its captured amount under its unique
    // attempt key. Older records are reconciled in a fixed batch per replay.
    // The SQL journal aggregates every stamped attempt in one D1 call.
    if (deps.journal.unresolvedEscrow && deps.journal.resolveEscrow) {
      // A legacy hold read also checks wallet maintenance and allocation.
      const unresolved = await deps.journal.unresolvedEscrow(prefix, 2);
      for (const { key, value } of unresolved) {
        if (typeof value.reference !== "string") return { status: "pending", nextAction: null };
        let receipt: HoldReceipt;
        try {
          receipt = await deps.billing.readHold(org, value.reference);
        } catch {
          return { status: "pending", nextAction: null };
        }
        if (receipt.status === "live") return { status: "pending", nextAction: null };
        const capturedMicros = receipt.status === "captured" ? receipt.capturedMicros : 0;
        let creditSlices: readonly EscrowCreditSlice[] | undefined;
        if (capturedMicros > 0 && deps.readCapturedCreditSlices) {
          try {
            creditSlices = await deps.readCapturedCreditSlices(
              org,
              value.reference,
              capturedMicros,
            );
            parseEscrowSlices(creditSlices, BigInt(capturedMicros));
          } catch {
            return { status: "pending", nextAction: null };
          }
        }
        await deps.journal.resolveEscrow(key, capturedMicros, creditSlices);
      }
    }
    let deposits = 0n;
    if (deps.journal.summarizeEscrow) {
      const summaryKey = attemptRecordKey("org-wallet-escrow-summary", org, allowance.id, "total");
      const summary = await deps.journal.summarizeEscrow(prefix, summaryKey);
      if (summary.unresolvedCount > 0) return { status: "pending", nextAction: null };
      deposits = BigInt(summary.depositsMicros);
    }
    const rows = deps.journal.listWalletHolds
      ? await deps.journal.listWalletHolds(prefix)
      : await deps.journal.list(prefix);
    const holds: HoldReceipt[] = [];
    const fallbackCapturedSlices: BigIntEscrowSlice[] = [];
    for (const { value } of [...rows].sort((a, b) =>
      a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
    )) {
      const record = asRecord(value);
      if (!record || record.terminalDetail || (record.kind !== "open" && record.kind !== "fund"))
        continue;
      if (typeof record.reference !== "string") return { status: "pending", nextAction: null };
      if (record.mode === "escrow" && deps.journal.summarizeEscrow) continue;
      let receipt: HoldReceipt;
      try {
        receipt = await deps.billing.readHold(org, record.reference);
      } catch {
        return { status: "pending", nextAction: null };
      }
      if (record.mode === "escrow") {
        if (receipt.status === "live") return { status: "pending", nextAction: null };
        if (receipt.status === "captured" && receipt.capturedMicros > 0) {
          deposits += BigInt(receipt.capturedMicros);
          if (record.creditSlices !== undefined) {
            try {
              fallbackCapturedSlices.push(
                ...parseEscrowSlices(record.creditSlices, BigInt(receipt.capturedMicros)),
              );
            } catch {
              return { status: "pending", nextAction: null };
            }
          } else if (deps.readCapturedCreditSlices) {
            try {
              const slices = await deps.readCapturedCreditSlices(
                org,
                record.reference,
                receipt.capturedMicros,
              );
              fallbackCapturedSlices.push(
                ...parseEscrowSlices(slices, BigInt(receipt.capturedMicros)),
              );
            } catch {
              return { status: "pending", nextAction: null };
            }
          } else {
            fallbackCapturedSlices.push({
              kind: "purchased",
              consumptionClass: "purchased",
              expiresAt: null,
              amountMicros: BigInt(receipt.capturedMicros),
            });
          }
        }
      } else holds.push(receipt);
    }
    let remaining = targetMicros > deposits ? targetMicros - deposits : 0n;
    for (let receipt of holds) {
      const reference = receipt.reference;
      if (receipt.status === "live") {
        const captureMicros = Number(
          remaining < BigInt(receipt.amountMicros) ? remaining : BigInt(receipt.amountMicros),
        );
        try {
          receipt =
            captureMicros === 0
              ? await deps.billing.release(org, reference)
              : await deps.billing.capture({
                  organizationId: org,
                  reference: reference,
                  amountMicros: captureMicros,
                  actualMicros: String(captureMicros),
                  measurementFingerprint: await digestHex(
                    `close\u0000${allowance.id}\u0000${context.attemptId}\u0000${captureMicros}`,
                  ),
                });
        } catch {
          try {
            receipt = await deps.billing.readHold(org, reference);
            if (receipt.status === "live") return { status: "pending", nextAction: null };
          } catch {
            return { status: "pending", nextAction: null };
          }
        }
      }

      const captured = BigInt(receipt.capturedMicros);
      if (captured > remaining)
        return paymentFailure("Captured wallet usage exceeds the frozen close amount.");
      remaining -= captured;
    }
    if (remaining > 0n)
      return paymentFailure("Organization wallet holds do not cover the billed amount");
    let refundPlan: PlannedEscrowRefund | undefined;
    let actualRefundedAmount: string | undefined;
    if (deposits > targetMicros) {
      const existingPlan = parseFrozenRefundPlan(currentClose.refundPlan);
      if (existingPlan) {
        refundPlan = existingPlan;
      } else {
        let capturedSlices: readonly BigIntEscrowSlice[];
        if (deps.journal.summarizeEscrowSlices) {
          try {
            capturedSlices = parseEscrowSlices(
              await deps.journal.summarizeEscrowSlices(prefix),
              deposits,
            );
          } catch {
            return { status: "pending", nextAction: null };
          }
        } else if (deps.journal.summarizeEscrow) {
          if (deps.readCapturedCreditSlices) {
            return { status: "pending", nextAction: null };
          }
          capturedSlices = [
            {
              kind: "purchased",
              consumptionClass: "purchased",
              expiresAt: null,
              amountMicros: deposits,
            },
          ];
        } else {
          capturedSlices = fallbackCapturedSlices;
        }
        const closeNowIso = (deps.clock ?? (() => new Date()))().toISOString();
        let computed: PlannedEscrowRefund | null;
        try {
          computed = await buildEscrowRefundPlan({
            org,
            allowanceId: allowance.id,
            deposits,
            targetMicros,
            capturedSlices,
            closeNowIso,
          });
        } catch {
          return { status: "pending", nextAction: null };
        }
        if (computed === null) {
          return paymentFailure("Wallet credit exceeds exact USD micros range.");
        }
        const candidateRecord = jsonRecord({
          kind: "close",
          org,
          allowanceId: allowance.id,
          attemptId: context.attemptId,
          idempotencyKey: context.idempotencyKey,
          targetMicros: targetMicros.toString(),
          status: "settling",
          refundPlan: computed,
        });
        if (deps.journal.freezeClosePlan) {
          const frozenRow = await deps.journal.freezeClosePlan(
            closeKey,
            candidateRecord,
            jsonRecord(computed as unknown as Record<string, unknown>),
          );
          currentClose = { ...frozenRow };
          if (currentClose.status === "confirmed") {
            return {
              status: "confirmed",
              receiptUrl: null,
              ...(typeof currentClose.refundedAmount === "string"
                ? { refundedAmount: currentClose.refundedAmount }
                : {}),
            };
          }
          const winningPlan = parseFrozenRefundPlan(currentClose.refundPlan);
          if (!winningPlan) return { status: "pending", nextAction: null };
          refundPlan = winningPlan;
        } else {
          await deps.journal.write(closeKey, candidateRecord);
          refundPlan = computed;
        }
      }
      if (refundPlan.slices.length > 0 && !deps.credit) {
        return { status: "pending", nextAction: null };
      }
      let actualCreditedMicros = 0n;
      for (const slice of refundPlan.slices) {
        if (!deps.credit) return { status: "pending", nextAction: null };
        const isDefaultPurchased =
          slice.kind === "purchased" &&
          slice.consumptionClass === "purchased" &&
          slice.expiresAt === null;
        try {
          const credited = await deps.credit({
            organizationId: org,
            amountMicros: slice.amountMicros,
            idempotencyKey: slice.idempotencyKey,
            ...(isDefaultPurchased
              ? {}
              : {
                  kind: slice.kind,
                  consumptionClass: slice.consumptionClass,
                  expiresAt: slice.expiresAt,
                }),
          });
          if (credited !== undefined) {
            if (!Number.isSafeInteger(credited) || credited < 0 || credited > slice.amountMicros) {
              return { status: "pending", nextAction: null };
            }
            actualCreditedMicros += BigInt(credited);
          } else {
            actualCreditedMicros += BigInt(slice.amountMicros);
          }
        } catch {
          return { status: "pending", nextAction: null };
        }
      }
      const nominalRefundMicros = deposits - targetMicros;
      if (actualCreditedMicros < nominalRefundMicros) {
        actualRefundedAmount = formatDecimalAmount(actualCreditedMicros * USD_MICRO_SCALE);
      }
    }
    const confirmedRecord = jsonRecord({
      kind: "close",
      org,
      allowanceId: allowance.id,
      attemptId: context.attemptId,
      idempotencyKey: context.idempotencyKey,
      targetMicros: targetMicros.toString(),
      status: "confirmed",
      ...(refundPlan ? { refundPlan } : {}),
      ...(actualRefundedAmount !== undefined ? { refundedAmount: actualRefundedAmount } : {}),
    });
    let finalClose: Record<string, unknown>;
    if (deps.journal.confirmClose) {
      finalClose = { ...(await deps.journal.confirmClose(closeKey, confirmedRecord)) };
    } else {
      await deps.journal.write(closeKey, confirmedRecord);
      finalClose = { ...confirmedRecord };
    }
    return {
      status: "confirmed",
      receiptUrl: null,
      ...(typeof finalClose.refundedAmount === "string"
        ? { refundedAmount: finalClose.refundedAmount }
        : {}),
    };
  }

  return {
    support: ORG_WALLET_SUPPORT,
    settlementQuantum: "0.000001",
    async open(context, request) {
      try {
        return await reserve(
          context,
          context.allowanceId,
          amountForOpen(request),
          "open",
          request.windowSeconds ?? null,
        );
      } catch (error) {
        return dispatchError(error);
      }
    },
    async fund(context, allowance, request) {
      try {
        const extend = request.extendSeconds;
        const end =
          extend === undefined
            ? allowance.windowExpiresAt === null
              ? null
              : Date.parse(allowance.windowExpiresAt)
            : extensionEnd(allowance, extend);
        if (extend !== undefined && end !== null) {
          const org = await orgFor(context);
          await verifyExtensionBacking(org, allowance, end, context.attemptId);
          if (request.addAmount === undefined)
            return await confirmExtension(
              deps.journal,
              attemptRecordKey("org-wallet", org, allowance.id, context.attemptId),
              extend,
            );
        }
        if (request.addAmount === undefined)
          throw new PaymentInputError("Funding requires an amount or extension.");
        return await reserve(
          context,
          allowance.id,
          request.addAmount,
          "fund",
          allowance.windowSeconds === null ? null : allowance.windowSeconds + (extend ?? 0),
          end,
        );
      } catch (error) {
        return dispatchError(error);
      }
    },
    async close(context, allowance, billedAmount) {
      try {
        return await settleClose(context, allowance, billedAmount);
      } catch (error) {
        return attemptError(error);
      }
    },
    async reconcile(context, allowance) {
      const org = await orgFor(context);
      const closeKey = attemptRecordKey("org-wallet-close", org, allowance.id, context.attemptId);
      if (await deps.journal.read(closeKey))
        return settleClose(context, allowance, undefined, true);
      const key = attemptRecordKey("org-wallet", org, allowance.id, context.attemptId);
      const record = asRecord(await deps.journal.read(key));
      if (record?.kind === "extension") return { status: "confirmed", receiptUrl: null };
      if (!record || typeof record.reference !== "string")
        return paymentFailure("Payment attempt is not recorded");
      if (typeof record.terminalDetail === "string") return paymentFailure(record.terminalDetail);
      const requiredWindowSeconds =
        typeof record.requiredWindowSeconds === "number" ? record.requiredWindowSeconds : null;
      let receipt: HoldReceipt;
      try {
        receipt = await deps.billing.readHold(org, record.reference);
      } catch (error) {
        // A crash between the durable intent and hold admission leaves no receipt.
        // Replay only an unacknowledged intent, using its original tariff and reference.
        if (
          error instanceof Object &&
          "status" in error &&
          error.status === 404 &&
          record.receiptStatus === undefined &&
          typeof record.amount === "string" &&
          (record.kind === "open" || record.kind === "fund")
        ) {
          try {
            return await reserve(
              context,
              allowance.id,
              record.amount,
              record.kind,
              requiredWindowSeconds,
              typeof record.windowEndMs === "number" ? record.windowEndMs : null,
            );
          } catch (cause) {
            return attemptError(cause);
          }
        }
        return { status: "pending", nextAction: null };
      }
      try {
        return await completeFunding(record, receipt, requiredWindowSeconds, key);
      } catch (error) {
        return attemptError(error);
      }
    },
  };
}

export function checkoutFailureDetail(status: string, detail: unknown): string {
  // Older journals may contain upstream diagnostics. Only expose local text.
  if (
    status === "cancelled" ||
    detail === "Payment checkout cancelled" ||
    detail === "Funding cancelled on close" ||
    detail === "Stripe checkout cancelled"
  )
    return "Payment checkout cancelled";
  if (
    status === "expired" ||
    detail === "Payment checkout expired" ||
    detail === "Stripe checkout expired"
  )
    return "Payment checkout expired";
  if (
    detail === "Card was declined" ||
    detail === "Card declined" ||
    detail === "Checkout was declined" ||
    detail === "Payment authorization declined"
  )
    return "Payment authorization declined";
  return "Payment checkout failed";
}

function checkoutJournalKey(org: string, allowanceId: string, attemptId: string): string {
  return attemptRecordKey("stripe-checkout", org, allowanceId, attemptId);
}

/** Asynchronous USD card checkout. Every processor call is replayed with its persisted key. */
export function createStripeCheckoutPaymentRailAdapter(
  deps: StripeCheckoutRailDependencies,
): TakoformV1PaymentRailAdapter {
  if (!isSafeBrowserUrl(deps.successUrl) || !isSafeBrowserUrl(deps.cancelUrl))
    throw new TypeError("Stripe return URLs must be safe HTTPS browser URLs");

  async function start(
    context: TakoformV1PaymentAttemptContext,
    allowanceId: string,
    amount: string,
    kind: "open" | "fund",
  ): Promise<TakoformV1PaymentRailResult> {
    const cents = toCents(amount);
    const org = await deps.organizationId(context.principal);
    if (!org) throw new PaymentInputError("Organization billing identity is required");
    const key = checkoutJournalKey(org, allowanceId, context.attemptId);
    let record = asRecord(await deps.journal.read(key));
    if (record) assertJournalRecord(record, kind, amount);
    else {
      record = {
        kind,
        amount,
        organizationId: org,
        principalId: context.principal.principal,
        allowanceId,
        attemptId: context.attemptId,
        idempotencyKey: `takoform-v1:${await digestHex(key)}`,
        amountCents: cents,
        status: "intent",
      };
      await deps.journal.write(key, jsonRecord(record));
    }
    return reconcileAttempt(record, key);
  }

  async function resultFromStatus(
    status: StripeCheckoutSessionStatus,
    record: Record<string, unknown>,
    key: string,
    journal: PaymentRailJournal,
  ): Promise<TakoformV1PaymentRailResult> {
    if (status.status === "paid") {
      const receiptUrl = status.receiptUrl ?? null;
      if (
        (status.amountCents !== undefined && status.amountCents !== Number(record.amountCents)) ||
        (status.currency !== undefined && status.currency.toLowerCase() !== "usd") ||
        (status.organizationId !== undefined && status.organizationId !== record.organizationId) ||
        (status.allowanceId !== undefined && status.allowanceId !== record.allowanceId) ||
        (status.attemptId !== undefined && status.attemptId !== record.attemptId)
      )
        // Unmatched evidence cannot establish either funding or a final decline.
        return { status: "pending", nextAction: null };
      const safeReceiptUrl =
        receiptUrl !== null && isSafeBrowserUrl(receiptUrl) ? receiptUrl : null;
      await journal.write(
        key,
        jsonRecord({ ...record, status: "paid", receiptUrl: safeReceiptUrl }),
      );
      return {
        status: "confirmed",
        receiptUrl: safeReceiptUrl,
      };
    }
    if (
      status.status === "failed" ||
      status.status === "expired" ||
      status.status === "cancelled"
    ) {
      const detail = checkoutFailureDetail(status.status, status.detail);
      await journal.write(key, jsonRecord({ ...record, status: status.status, detail }));
      return { status: "failed", detail };
    }
    const statusUrl = "url" in status ? status.url : undefined;
    const url =
      statusUrl ?? (typeof record.checkoutUrl === "string" ? record.checkoutUrl : undefined);
    return { status: "pending", nextAction: url && isSafeBrowserUrl(url) ? nextAction(url) : null };
  }

  async function close(
    context: TakoformV1PaymentAttemptContext,
    allowance: Allowance,
    billedAmount = allowance.chargedAmount,
  ): Promise<TakoformV1PaymentRailResult> {
    const org = await deps.organizationId(context.principal);
    if (!org) throw new PaymentInputError("Organization billing identity is required");
    const prefix = `takoform-v1/payment/stripe-checkout/${safeKey(org)}/${safeKey(allowance.id)}/`;
    const rows = await deps.journal.list(prefix);
    const closeKey = attemptRecordKey(
      "stripe-checkout-close",
      org,
      allowance.id,
      context.attemptId,
    );
    const existing = asRecord(await deps.journal.read(closeKey));
    const spent = parseAllowanceAmount(billedAmount);
    if (existing && String(existing.targetScaled) !== spent.toString())
      return paymentFailure("Close attempt does not match its durable settlement amount");
    if (existing?.status === "confirmed") return { status: "confirmed", receiptUrl: null };
    if (!existing) {
      await deps.journal.write(
        closeKey,
        jsonRecord({
          kind: "close",
          organizationId: org,
          allowanceId: allowance.id,
          attemptId: context.attemptId,
          idempotencyKey: context.idempotencyKey,
          targetScaled: spent.toString(),
          status: "requested",
        }),
      );
    }
    let paidScaled = 0n;
    for (const row of rows) {
      const record = asRecord(row.value);
      if (!record || (record.kind !== "open" && record.kind !== "fund")) continue;
      if (record.status === "paid") paidScaled += parseAllowanceAmount(String(record.amount));
      else if (record.status === "intent" || record.status === "pending") {
        const result = await reconcileAttempt(record, row.key);
        if (result.status === "pending") return { status: "pending", nextAction: null };
        if (result.status === "confirmed")
          paidScaled += parseAllowanceAmount(String(record.amount));
      }
    }
    if (paidScaled < spent)
      return paymentFailure("Confirmed Stripe funding does not cover the Allowance billed amount");
    const creditScaled = paidScaled - billableWalletMicros(billedAmount) * USD_MICRO_SCALE;
    if (creditScaled / USD_MICRO_SCALE > MAX_SAFE_MICROS)
      return paymentFailure("Stripe credit amount is outside the supported USD-micros range");
    const amount = formatDecimalAmount(creditScaled);
    const creditKey = await holdReference("stripe-close", org, allowance.id, "credit");
    const amountBefore = typeof existing?.amount === "string" ? existing.amount : null;
    if (amountBefore !== null && amountBefore !== amount)
      return paymentFailure("Close attempt does not match its durable credit amount");
    await deps.journal.write(
      closeKey,
      jsonRecord({
        kind: "close",
        organizationId: org,
        allowanceId: allowance.id,
        attemptId: context.attemptId,
        idempotencyKey: creditKey,
        targetScaled: spent.toString(),
        amount,
        status: "credit-intent",
      }),
    );
    if (creditScaled > 0n) {
      try {
        await deps.credit({
          organizationId: org,
          amount,
          idempotencyKey: creditKey,
        });
      } catch {
        return { status: "pending", nextAction: null };
      }
    }
    await deps.journal.write(
      closeKey,
      jsonRecord({
        kind: "close",
        organizationId: org,
        allowanceId: allowance.id,
        attemptId: context.attemptId,
        idempotencyKey: creditKey,
        targetScaled: spent.toString(),
        amount,
        status: "confirmed",
      }),
    );
    return { status: "confirmed", receiptUrl: null };
  }

  async function reconcileAttempt(
    record: Record<string, unknown>,
    key: string,
  ): Promise<TakoformV1PaymentRailResult> {
    if (record.kind === "extension") return { status: "confirmed", receiptUrl: null };
    if (record.status === "paid") {
      const receiptUrl = typeof record.receiptUrl === "string" ? record.receiptUrl : null;
      return {
        status: "confirmed",
        receiptUrl: receiptUrl !== null && isSafeBrowserUrl(receiptUrl) ? receiptUrl : null,
      };
    }
    if (record.status === "failed" || record.status === "expired" || record.status === "cancelled")
      return paymentFailure(checkoutFailureDetail(record.status, record.detail));
    if (typeof record.sessionRef !== "string") {
      try {
        const session = await deps.stripe.createCheckoutSession({
          organizationId: String(record.organizationId),
          amountCents: Number(record.amountCents),
          currency: "usd",
          idempotencyKey: String(record.idempotencyKey),
          successUrl: deps.successUrl,
          cancelUrl: deps.cancelUrl,
          metadata: {
            organizationId: String(record.organizationId),
            allowanceId: String(record.allowanceId),
            attemptId: String(record.attemptId),
            paymentMethod: TAKOFORM_V1_PAYMENT_METHODS.stripeCheckout,
          },
        });
        if (!session.id) return { status: "pending", nextAction: null };
        // A session may still settle even when its redirect is unusable.
        // Retain its identity and poll without exposing the unsafe URL.
        const url = isSafeBrowserUrl(session.url) ? session.url : null;
        record = { ...record, sessionRef: session.id, checkoutUrl: url, status: "pending" };
        await deps.journal.write(key, jsonRecord(record));
        return { status: "pending", nextAction: url ? nextAction(url) : null };
      } catch {
        return { status: "pending", nextAction: null };
      }
    }
    try {
      return await resultFromStatus(
        await deps.stripe.getCheckoutSessionStatus(String(record.sessionRef)),
        record,
        key,
        deps.journal,
      );
    } catch {
      return { status: "pending", nextAction: null };
    }
  }

  return {
    support: STRIPE_CHECKOUT_SUPPORT,
    settlementQuantum: "0.000001",
    async open(context, request) {
      try {
        return await start(context, context.allowanceId, amountForOpen(request), "open");
      } catch (error) {
        return dispatchError(error);
      }
    },
    async fund(context, allowance, request) {
      try {
        if (request.extendSeconds !== undefined) {
          extensionEnd(allowance, request.extendSeconds);
          // A paid checkout already backs the extended spending window.
          if (request.addAmount === undefined) {
            const org = await deps.organizationId(context.principal);
            if (!org) throw new PaymentInputError("Organization billing identity is required");
            const rows = await deps.journal.list(
              `takoform-v1/payment/stripe-checkout/${safeKey(org)}/${safeKey(allowance.id)}/`,
            );
            const paid = rows.reduce(
              (total, { value }) =>
                value.status === "paid"
                  ? total + parseAllowanceAmount(String(value.amount))
                  : total,
              0n,
            );
            if (paid < parseAllowanceAmount(allowance.maxAmount))
              throw new PaymentInputError("Confirmed Stripe funding does not cover this window.");
            return await confirmExtension(
              deps.journal,
              checkoutJournalKey(org, allowance.id, context.attemptId),
              request.extendSeconds,
            );
          }
        }
        if (request.addAmount === undefined)
          throw new PaymentInputError("Funding requires an amount or extension.");
        return await start(context, allowance.id, request.addAmount, "fund");
      } catch (error) {
        return dispatchError(error);
      }
    },
    async close(context, allowance, billedAmount) {
      try {
        return await close(context, allowance, billedAmount);
      } catch (error) {
        return attemptError(error);
      }
    },
    async reconcile(context, allowance) {
      const org = await deps.organizationId(context.principal);
      if (!org) return paymentFailure("Organization billing identity is required");
      const closeKey = attemptRecordKey(
        "stripe-checkout-close",
        org,
        allowance.id,
        context.attemptId,
      );
      const closeRecord = asRecord(await deps.journal.read(closeKey));
      if (closeRecord)
        return close(
          context,
          allowance,
          formatDecimalAmount(BigInt(String(closeRecord.targetScaled))),
        );
      const key = checkoutJournalKey(org, allowance.id, context.attemptId);
      const record = asRecord(await deps.journal.read(key));
      if (!record) return paymentFailure("Payment attempt is not recorded");
      try {
        return await reconcileAttempt(record, key);
      } catch {
        return { status: "pending", nextAction: null };
      }
    },
  };
}

export interface InMemoryPaymentRailFaults {
  walletHold?: string;
  walletCapture?: string;
  walletRelease?: string;
  stripeCreate?: string;
  stripeStatus?: string;
  credit?: string;
}

export interface InMemoryPaymentRailOptions {
  readonly balances?: Readonly<Record<string, string>>;
  readonly faults?: InMemoryPaymentRailFaults;
  readonly checkoutBaseUrl?: string;
}

export interface InMemoryPaymentRailAdapters {
  readonly wallet: TakoformV1PaymentRailAdapter;
  readonly checkout: TakoformV1PaymentRailAdapter;
  readonly orgWallet: TakoformV1PaymentRailAdapter;
  readonly stripeCheckout: TakoformV1PaymentRailAdapter;
  readonly invoice: TakoformV1PaymentRailAdapter;
  readonly faults: InMemoryPaymentRailFaults;
  readonly attempts: ReadonlyMap<
    string,
    {
      readonly status: "pending" | "paid" | "failed";
      readonly allowanceId: string;
      readonly attemptId: string;
      readonly amount: string;
    }
  >;
  completeAttempt(attemptId: string): void;
  failAttempt(attemptId: string, detail?: string): void;
  setWalletBalance(organizationId: string, amount: string): void;
  getWalletBalance(organizationId: string): string;
}

/** Local deterministic rails for tests and examples. */
export function createInMemoryPaymentRailAdapters(
  options: InMemoryPaymentRailOptions = {},
): InMemoryPaymentRailAdapters {
  const faults: InMemoryPaymentRailFaults = { ...(options.faults ?? {}) };
  const balances = new Map<string, bigint>(
    Object.entries(options.balances ?? {}).map(([key, value]) => [
      key,
      parseAllowanceAmount(value),
    ]),
  );
  const reservations = new Map<
    string,
    {
      org: string;
      amount: number;
      captured: number;
      status: "live" | "captured" | "released";
      signature: string;
    }
  >();
  const journalRecords = new Map<string, JsonObject>();
  const journal: PaymentRailJournal = {
    async read(key) {
      return journalRecords.get(key) ?? null;
    },
    async write(key, value) {
      journalRecords.set(key, value);
    },
    async list(prefix) {
      return [...journalRecords.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => ({ key, value }));
    },
  };
  const attempts = new Map<
    string,
    {
      status: "pending" | "paid" | "failed";
      allowanceId: string;
      attemptId: string;
      amount: string;
      url: string;
      detail?: string;
      receiptUrl?: string;
    }
  >();
  const sessions = new Map<string, string>();
  const creditCalls = new Set<string>();
  const billing = {
    async hold(input: {
      organizationId: string;
      reference: string;
      amountMicros: number;
      pricingRevision: string;
      measurementFingerprint: string;
    }): Promise<HoldReceipt> {
      if (faults.walletHold) throw new Error(faults.walletHold);
      const prior = reservations.get(input.reference);
      const signature = `${input.amountMicros}:${input.pricingRevision}:${input.measurementFingerprint}`;
      if (prior && prior.signature !== signature) throw new Error("reference conflict");
      if (!prior) {
        const cost = BigInt(input.amountMicros) * USD_MICRO_SCALE;
        const balance = balances.get(input.organizationId) ?? 0n;
        if (cost > balance)
          throw Object.assign(new Error("Insufficient wallet funds"), { status: 402 });
        balances.set(input.organizationId, balance - cost);
        reservations.set(input.reference, {
          org: input.organizationId,
          amount: input.amountMicros,
          captured: 0,
          status: "live",
          signature,
        });
      }
      const reservation = reservations.get(input.reference);
      if (!reservation) throw new Error("wallet hold was not recorded");
      return receipt(input.organizationId, input.reference, reservation);
    },
    async readHold(org: string, reference: string): Promise<HoldReceipt> {
      const item = reservations.get(reference);
      if (!item || item.org !== org)
        throw Object.assign(new Error("hold not found"), { status: 404, code: "hold_not_found" });
      return receipt(org, reference, item);
    },
    async capture(input: {
      organizationId: string;
      reference: string;
      amountMicros: number;
      actualMicros: string;
      measurementFingerprint: string;
    }): Promise<HoldReceipt> {
      if (faults.walletCapture) throw new Error(faults.walletCapture);
      const item = reservations.get(input.reference);
      if (!item || item.org !== input.organizationId || item.status !== "live")
        throw new Error("hold not live");
      if (
        input.amountMicros > item.amount ||
        BigInt(input.actualMicros) !== BigInt(input.amountMicros)
      )
        throw new Error("capture exceeds hold");
      item.captured = input.amountMicros;
      item.status = input.amountMicros === 0 ? "released" : "captured";
      balances.set(
        item.org,
        (balances.get(item.org) ?? 0n) +
          (BigInt(item.amount) - BigInt(item.captured)) * USD_MICRO_SCALE,
      );
      return receipt(item.org, input.reference, item);
    },
    async release(org: string, reference: string): Promise<HoldReceipt> {
      if (faults.walletRelease) throw new Error(faults.walletRelease);
      const item = reservations.get(reference);
      if (!item || item.org !== org)
        throw Object.assign(new Error("hold not found"), { status: 404, code: "hold_not_found" });
      if (item.status === "live") {
        item.status = "released";
        balances.set(org, (balances.get(org) ?? 0n) + BigInt(item.amount) * USD_MICRO_SCALE);
      }
      return receipt(org, reference, item);
    },
  };
  function receipt(
    org: string,
    reference: string,
    item: { amount: number; captured: number; status: "live" | "captured" | "released" },
  ): HoldReceipt {
    return {
      organizationId: org,
      reference,
      workspaceRef: null,
      attributionPeriodStart: null,
      attributionPeriodEnd: null,
      moneyPolicy: "usd-micros-v2",
      amountMicros: item.amount,
      pricingRevision: null,
      status: item.status,
      capturedMicros: item.captured,
      releasedMicros:
        item.status === "live" ? 0 : Number(BigInt(item.amount) - BigInt(item.captured)),
      actualMicros: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      expiresAt: null,
      closedAt: null,
    };
  }
  const orgWallet = createOrgWalletPaymentRailAdapter({
    billing,
    organizationId: (principal) => principal.principal,
    journal,
    pricingRevision: "in-memory",
  });
  const wallet: TakoformV1PaymentRailAdapter = {
    ...orgWallet,
    support: Object.freeze({ ...ORG_WALLET_SUPPORT, refundPolicy: "full" }),
  };
  const base = options.checkoutBaseUrl ?? "https://checkout.example.invalid";
  const stripe: StripeCheckoutClient = {
    async createCheckoutSession(input) {
      if (faults.stripeCreate) throw new Error(faults.stripeCreate);
      const existing = sessions.get(input.idempotencyKey);
      if (existing) {
        const prior = attempts.get(existing);
        if (!prior) throw new Error("checkout session was not recorded");
        return { id: existing, url: prior.url };
      }
      const id = `cs_${input.idempotencyKey}`;
      const url = `${base}/${encodeURIComponent(id)}`;
      attempts.set(id, {
        status: "pending",
        allowanceId: input.metadata.allowanceId ?? "",
        attemptId: input.metadata.attemptId ?? "",
        amount: formatDecimalAmount(BigInt(input.amountCents) * USD_CENT_SCALE),
        url,
      });
      sessions.set(input.idempotencyKey, id);
      return { id, url };
    },
    async getCheckoutSessionStatus(sessionRef) {
      if (faults.stripeStatus) throw new Error(faults.stripeStatus);
      const item = attempts.get(sessionRef);
      if (!item) return { status: "failed", detail: "Checkout session not found" };
      return item.status === "paid"
        ? { status: "paid", receiptUrl: item.receiptUrl ?? null }
        : item.status === "failed"
          ? { status: "failed", detail: item.detail ?? "Checkout was declined" }
          : { status: "pending", url: item.url };
    },
  };
  const stripeCheckout = createStripeCheckoutPaymentRailAdapter({
    stripe,
    journal,
    organizationId: (principal) => principal.principal,
    successUrl: `${base}/success`,
    cancelUrl: `${base}/cancel`,
    async credit(input) {
      if (faults.credit) throw new Error(faults.credit);
      if (!creditCalls.has(input.idempotencyKey)) {
        balances.set(
          input.organizationId,
          (balances.get(input.organizationId) ?? 0n) + parseAllowanceAmount(input.amount),
        );
        creditCalls.add(input.idempotencyKey);
      }
    },
  });
  const checkout: TakoformV1PaymentRailAdapter = {
    ...stripeCheckout,
    support: Object.freeze({ ...STRIPE_CHECKOUT_SUPPORT, refundPolicy: "full" }),
  };
  const invoiceAttempts = new Map<
    string,
    { readonly status: "confirmed" | "failed"; readonly detail?: string }
  >();
  const invoiceKey = (allowanceId: string, attemptId: string) =>
    `${safeKey(allowanceId)}/${safeKey(attemptId)}`;
  const invoice: TakoformV1PaymentRailAdapter = {
    support: INVOICE_SUPPORT,
    async open(context) {
      invoiceAttempts.set(invoiceKey(context.allowanceId, context.attemptId), {
        status: "confirmed",
      });
      return { status: "confirmed", receiptUrl: null };
    },
    async fund(context) {
      invoiceAttempts.set(invoiceKey(context.allowanceId, context.attemptId), {
        status: "failed",
        detail: "Invoice does not support prepaid top-ups",
      });
      return paymentFailure("Invoice does not support prepaid top-ups");
    },
    async close(context, allowance) {
      invoiceAttempts.set(invoiceKey(allowance.id, context.attemptId), { status: "confirmed" });
      return { status: "confirmed", receiptUrl: null };
    },
    async reconcile(context, allowance) {
      const attempt = invoiceAttempts.get(invoiceKey(allowance.id, context.attemptId));
      return attempt?.status === "confirmed"
        ? { status: "confirmed", receiptUrl: null }
        : paymentFailure(attempt?.detail ?? "Invoice attempt is not recorded");
    },
  };
  return {
    wallet,
    checkout,
    orgWallet,
    stripeCheckout,
    invoice,
    faults,
    attempts,
    completeAttempt(attemptId) {
      for (const [id, item] of attempts)
        if (item.attemptId === attemptId && item.status === "pending") {
          item.status = "paid";
          item.receiptUrl = `${base}/receipts/${encodeURIComponent(id)}`;
        }
    },
    failAttempt(attemptId, detail = "Checkout was declined") {
      for (const [, item] of attempts)
        if (item.attemptId === attemptId && item.status === "pending") {
          item.status = "failed";
          item.detail = detail;
        }
    },
    setWalletBalance(organizationId, amount) {
      balances.set(organizationId, parseAllowanceAmount(amount));
    },
    getWalletBalance(organizationId) {
      return formatDecimalAmount(balances.get(organizationId) ?? 0n);
    },
  };
}
