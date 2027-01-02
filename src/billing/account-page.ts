import { canonical, identifier, object } from "../core/json.ts";
import { validCardStatement } from "./card-settlement.ts";
import type {
  CheckoutContext,
  CheckoutOrder,
  CheckoutStatus,
  ThresholdPaymentReview,
} from "./checkout.ts";
import { constantEqual } from "./http.ts";
import type { Service, UsageBreakdown } from "./ledger.ts";
import { edgeFormName, edgeMeterName, edgeQuantity } from "./rate-labels.ts";
import {
  type CheckoutTerms,
  type RuntimeRate,
  validCheckoutAgreement,
  validCheckoutTerms,
} from "./rates.ts";
import type { StatementPayment, ThresholdStatement } from "./threshold-statements.ts";
import { validWalletHistory } from "./wallet-history.ts";

export type AccountPageSession =
  | {
      audience: "web";
      organizationLabel: string;
      csrfToken: string;
      paymentMethod: { id: string; label: string } | null;
      fundingPath?: string;
      paymentMethodPath?: string;
    }
  | { audience: "mobile-read"; organizationLabel: string };
/** The operator's private review of a higher monthly limit. This page only
 * shows it. The Host that issues and applies the review owns every rule. */
export type LimitRaise = {
  /** The limits this person may choose now, or null while no raise is possible. */
  range: (
    request: Request,
    current: { maximumMicros: number; monthlyBaseMicros: number; runtime: boolean },
  ) => Promise<{ minimumMicros: number; maximumMicros: number } | null>;
  /** Issue the one current review of this limit. */
  review: (
    request: Request,
    maximumMicros: number,
  ) => Promise<{ id: string; previousMaximumMicros: number } | null>;
  /** Apply that review once. False when it is used, replaced, expired or stale. */
  apply: (request: Request, id: string, maximumMicros: number) => Promise<boolean>;
};
/** The operator's private review of a failed payment, or of a newly registered
 * card. This page only shows it and sends it back. The Host that issues and
 * applies the review owns every rule of what may be charged. */
export type PaymentChange = {
  /** What this person may approve now with this card, or null while there is
   * nothing. A null card means the card of the agreement. */
  review: (
    request: Request,
    paymentMethodId: string | null,
  ) => Promise<ThresholdPaymentReview | null>;
  /** Apply that exact review. Rejects when anything in it has changed. */
  apply: (request: Request, review: ThresholdPaymentReview) => Promise<void>;
  /** The registered cards of this person, with their display text. */
  cards: (request: Request) => Promise<readonly { id: string; label: string }[]>;
};
export type RateDescription = (
  offer: Pick<RuntimeRate, "id" | "revision" | "form">,
  component: { id: string; meter: string; unitQuantity: string },
) => { label: string; unit: string; minimum?: string } | undefined;
export type AccountPageOptions = {
  pageUrl: string;
  apiBaseUrl: string;
  /** Set by a host using a test payment rail. */
  paymentSandbox?: boolean;
  /** Optional server-owned labels for this authenticated page. Unknown or
   * ambiguous destinations retain their original references. Never changes
   * the ledger, groups rows, or authorizes a payment. */
  usageLabel?: (ref: string) => string | undefined;
  /** Optional. The billable unit an Offering revision sells, when it differs
   * from the unit of the meter, and a minimum charge per call. Undefined keeps
   * the description of the meter. Never changes the price or the contract. */
  rateDescription?: RateDescription;
  /** Optional. Without it the page does not mention a change of the limit. */
  limitRaise?: LimitRaise;
  /** Optional. Without it the page links to the payment method page only. */
  paymentChange?: PaymentChange;
  /** Optional. Days that the Host keeps the data of apps after their agreement
   * ends, before it deletes the data. Without it the page promises no time. */
  dataKeptDays?: number;
  // The host authenticates the incoming browser request and decides audience.
  authenticate: (request: Request) => Promise<AccountPageSession | null>;
  // Local composition with createAccountApi. The host forwards verified auth
  // from browserRequest; this page never reads, stores, or renders credentials.
  apiFetch: (apiRequest: Request, browserRequest: Request) => Promise<Response>;
  onUnauthenticated?: (request: Request) => Promise<Response> | Response;
};

type Status = {
  consent:
    | {
        currency: "USD";
        minimumMicros: number;
        maximumMicros: number;
        collectionMode?: never;
        monthlyBaseMicros?: never;
        thresholdMicros?: never;
      }
    | {
        collectionMode: "threshold-v1";
        currency: "USD";
        minimumMicros: 0;
        monthlyBaseMicros: number;
        thresholdMicros: number;
        cardMinimumMicros?: number;
        maximumMicros: number;
      }
    | {
        currency: "JPY";
        minimumMicros: 0;
        monthlyBaseMicros: number;
        maximumMicros: number;
        collectionMode?: never;
        thresholdMicros?: never;
      }
    | null;
  active: Record<Service, boolean>;
  anchor: string | null;
  quoteUnavailable?: true;
  activeRunnerOnly?: true;
  availableServices?: Service[];
  rateCard?: CheckoutTerms;
  collection?: ThresholdSummary;
  wallet?: {
    currency: "JPY";
    monthlyBaseMicros: number | null;
    balanceMicros: number;
    reservedMicros: number;
    availableMicros: number;
    deficitMicros: number;
    fundedThrough: string | null;
    suspended: boolean;
  };
};
type AccountUsage = UsageBreakdown & {
  currency?: "USD" | "JPY";
  baseChargeMicros?: number;
  collectionMode?: "threshold-v1";
  usageSubmicros?: number;
  reservedSubmicros?: number;
  projectedSubmicros?: number;
};
type CollectionItem = {
  sequence: number;
  kind: "activation" | "threshold" | "renewal" | "final";
  status: "pending" | "paid" | "failed" | "action-required" | "voided";
  amount: string;
  usageAmount: string;
  baseMicros: number;
  usagePeriodStart: string | null;
  basePeriodStart: string | null;
  createdAt: string;
  settledAt: string | null;
};
type ThresholdSummary = {
  collectionMode: "threshold-v1";
  monthlyBaseMicros: number;
  thresholdMicros: number;
  cardMinimumMicros?: number;
  state: "unstarted" | "current" | "pending" | "failed" | "action-required" | "due";
  closingPeriod?: { start: string; end: string };
  basePaidMicros: number;
  collectedUsage: string;
  uncollectedUsage: string;
  pendingAmount: string;
  recent: CollectionItem[];
};
type PaymentOffer = {
  /** A digest of everything that the review says. */
  id: string;
  review: ThresholdPaymentReview;
  /** The card of this offer, and the one that the agreement uses now. */
  card: string;
  priorCard: string;
};
type View = {
  usageLabel?: AccountPageOptions["usageLabel"];
  rateDescription?: RateDescription;
  postUrl: string;
  sandbox: boolean;
  dataKeptDays?: number;
  status: Status;
  usage: AccountUsage;
  order: CheckoutStatus | null;
  canManage: boolean;
  /** Absent when the operator or this agreement has no such change. */
  limitRaise?: { minimumMicros: number; maximumMicros: number } | null;
  /** Nothing is active now. The limit can be raised here once something is. */
  limitRaiseLater?: true;
  /** Absent when the operator or this agreement has no payment on this page. */
  payment?: {
    offers: PaymentOffer[];
    unanswered?: true;
  };
  paymentMethodAvailable: boolean;
  statementPage: {
    statement: ThresholdStatement;
    after: number;
    nextAfter: number | null;
    payments: StatementPayment[];
  } | null;
};
const executionName = "Takoserver での実行";
const serviceNames: Record<Service, string> = {
  management: "Takosumi の管理",
  runtime: "Takoserver の稼働",
};
const collectionKinds = {
  activation: "利用開始",
  threshold: "従量料金の自動精算",
  renewal: "月次更新",
  final: "終了時の精算",
};
const keyPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{15,127}$/;
function esc(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c,
  );
}
function dollars(micros: number): string {
  if (!Number.isSafeInteger(micros) || micros < 0) throw new TypeError("Invalid money");
  const whole = BigInt(micros) / 1_000_000n;
  const fraction = String(BigInt(micros) % 1_000_000n)
    .padStart(6, "0")
    .replace(/0+$/, "")
    .padEnd(2, "0");
  return `$${whole.toLocaleString("en-US")}.${fraction}`;
}
function money(micros: number, currency: "USD" | "JPY"): string {
  if (currency === "USD") return dollars(micros);
  if (!Number.isSafeInteger(micros) || micros < 0) throw new TypeError("Invalid money");
  const whole = BigInt(micros) / 1_000_000n;
  const fraction = String(BigInt(micros) % 1_000_000n)
    .padStart(6, "0")
    .replace(/0+$/, "");
  return `¥${whole.toLocaleString("ja-JP")}${fraction ? `.${fraction}` : ""}`;
}
function exactDollars(micros: number, submicros = 0): string {
  if (
    !Number.isSafeInteger(micros) ||
    micros < 0 ||
    !Number.isInteger(submicros) ||
    submicros < 0 ||
    submicros > 99
  )
    throw new TypeError("Invalid money");
  const units = BigInt(micros) * 100n + BigInt(submicros);
  const whole = units / 100_000_000n;
  const fraction = String(units % 100_000_000n)
    .padStart(8, "0")
    .replace(/0+$/, "")
    .padEnd(2, "0");
  return `$${whole.toLocaleString("en-US")}.${fraction}`;
}
/** USD billing truncates only the period total. Never round the available
 * budget up, or include unspent reservations in the displayed usage. */
function wholeCents(micros: number): string {
  if (!Number.isSafeInteger(micros) || micros < 0) throw new TypeError("Invalid money");
  return exactDollars(micros - (micros % 10_000));
}
function remainingDollars(maximumMicros: number, usedMicros: number, usedSubmicros = 0): string {
  const remaining =
    BigInt(maximumMicros) * 100n - BigInt(usedMicros) * 100n - BigInt(usedSubmicros);
  const bounded = remaining > 0n ? remaining : 0n;
  return exactDollars(Number(bounded / 100n), Number(bounded % 100n));
}
function canonicalUsd(value: unknown): value is string {
  return typeof value === "string" && /^(?:0|[1-9][0-9]{0,25})(?:\.[0-9]{0,7}[1-9])?$/.test(value);
}
function usdUnits(value: string): bigint {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole ?? "0") * 100_000_000n + BigInt(fraction.padEnd(8, "0"));
}
function usdText(value: string): string {
  const [whole, fraction = ""] = value.split(".");
  return `$${BigInt(whole ?? "0").toLocaleString("en-US")}.${fraction.padEnd(2, "0")}`;
}
function positiveCent(value: unknown): value is number {
  return safeInteger(value) && value > 0 && value % 10_000 === 0;
}
function instant(value: unknown): value is string {
  return (
    typeof value === "string" &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}
function utcTime(value: string, precise = false): string {
  if (!instant(value)) return "日時不明";
  return `${value.slice(0, precise ? 19 : 16).replace("T", " ")} UTC`;
}
function validCollection(value: unknown): value is ThresholdSummary {
  if (
    !object(value) ||
    value.collectionMode !== "threshold-v1" ||
    !positiveCent(value.monthlyBaseMicros) ||
    !positiveCent(value.thresholdMicros) ||
    (Object.hasOwn(value, "cardMinimumMicros") &&
      (!positiveCent(value.cardMinimumMicros) ||
        Number(value.cardMinimumMicros) > value.monthlyBaseMicros ||
        Number(value.cardMinimumMicros) > value.thresholdMicros)) ||
    !["unstarted", "current", "pending", "failed", "action-required", "due"].includes(
      String(value.state),
    ) ||
    (Object.hasOwn(value, "closingPeriod") &&
      (!object(value.closingPeriod) ||
        Object.keys(value.closingPeriod).length !== 2 ||
        !instant(value.closingPeriod.start) ||
        !instant(value.closingPeriod.end) ||
        value.closingPeriod.start >= value.closingPeriod.end ||
        value.basePaidMicros !== value.monthlyBaseMicros ||
        value.state === "unstarted" ||
        value.state === "current")) ||
    !safeInteger(value.basePaidMicros) ||
    value.basePaidMicros < 0 ||
    value.basePaidMicros > value.monthlyBaseMicros ||
    !canonicalUsd(value.collectedUsage) ||
    !canonicalUsd(value.uncollectedUsage) ||
    !canonicalUsd(value.pendingAmount) ||
    !Array.isArray(value.recent) ||
    value.recent.length > 20
  )
    return false;
  const sequences = new Set<number>();
  for (const item of value.recent) {
    if (
      !object(item) ||
      !safeInteger(item.sequence) ||
      item.sequence < 1 ||
      sequences.has(item.sequence) ||
      !["activation", "threshold", "renewal", "final"].includes(String(item.kind)) ||
      !["pending", "paid", "failed", "action-required", "voided"].includes(String(item.status)) ||
      (item.status === "voided" && item.kind !== "renewal") ||
      !canonicalUsd(item.amount) ||
      !canonicalUsd(item.usageAmount) ||
      !safeInteger(item.baseMicros) ||
      item.baseMicros < 0 ||
      item.baseMicros > value.monthlyBaseMicros ||
      usdUnits(item.amount) !== usdUnits(item.usageAmount) + BigInt(item.baseMicros) * 100n ||
      (item.usagePeriodStart !== null && !instant(item.usagePeriodStart)) ||
      (item.basePeriodStart !== null && !instant(item.basePeriodStart)) ||
      !instant(item.createdAt) ||
      (item.settledAt !== null && !instant(item.settledAt)) ||
      (item.status === "paid" || item.status === "failed" || item.status === "voided") !==
        (item.settledAt !== null) ||
      (item.settledAt !== null && item.settledAt < item.createdAt)
    )
      return false;
    sequences.add(item.sequence);
  }
  return true;
}
function decimalPrice(value: string, currency: "USD" | "JPY"): string {
  return `${currency === "JPY" ? "JPY ¥" : "USD "}${esc(value)}`;
}
function micros(text: string): number | null {
  if (!/^(?:0|[1-9][0-9]{0,9})(?:\.[0-9]{1,6})?$/.test(text)) return null;
  const [whole, fraction = ""] = text.split(".");
  const amount = BigInt(whole ?? "0") * 1_000_000n + BigInt(fraction.padEnd(6, "0"));
  return amount <= BigInt(Number.MAX_SAFE_INTEGER) && amount > 0n ? Number(amount) : null;
}
function amountMicros(text: string, currency: "USD" | "JPY"): number | null {
  if (currency === "USD") return micros(text);
  if (!/^[1-9][0-9]{0,9}$/.test(text)) return null;
  const amount = BigInt(text) * 1_000_000n;
  return amount <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(amount) : null;
}
function randomKey(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}
function safeId(value: unknown): value is string {
  return identifier(value);
}
function safeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}
function validContext(value: unknown): value is CheckoutContext {
  return (
    object(value) &&
    (value.paymentMethodId === null || safeId(value.paymentMethodId)) &&
    typeof value.paymentMethodUnavailable === "boolean" &&
    (!value.paymentMethodUnavailable || value.paymentMethodId === null) &&
    (value.pendingOrderId === null || safeId(value.pendingOrderId))
  );
}
function validSession(value: AccountPageSession): boolean {
  if (
    typeof value.organizationLabel !== "string" ||
    !value.organizationLabel.isWellFormed() ||
    [...value.organizationLabel].length > 128
  )
    return false;
  if (value.audience === "mobile-read") return true;
  return (
    value.audience === "web" &&
    /^[A-Za-z0-9._~-]{32,256}$/.test(value.csrfToken) &&
    (value.fundingPath === undefined ||
      (typeof value.fundingPath === "string" && safeFundingPath(value.fundingPath))) &&
    (value.paymentMethodPath === undefined ||
      (value.paymentMethodPath === "/account/payment-method" && value.fundingPath === undefined)) &&
    (value.paymentMethod === null ||
      (safeId(value.paymentMethod.id) &&
        typeof value.paymentMethod.label === "string" &&
        value.paymentMethod.label.isWellFormed() &&
        [...value.paymentMethod.label].length <= 128))
  );
}
function safeFundingPath(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 512 &&
    /^\/(?!\/)[A-Za-z0-9._~/-]*$/.test(value) &&
    value.split("/").every((part) => part !== "." && part !== "..")
  );
}
function activeServiceName(status: Status, name: Service) {
  if (status.collection) {
    if (name === "management") return executionName;
    return "Takoserver の稼働";
  }
  return serviceNames[name];
}
function validStatus(value: unknown): value is Status {
  if (
    !object(value) ||
    !object(value.active) ||
    typeof value.active.management !== "boolean" ||
    typeof value.active.runtime !== "boolean"
  )
    return false;
  if (Object.hasOwn(value, "quoteUnavailable") && value.quoteUnavailable !== true) return false;
  if (
    Object.hasOwn(value, "collection") &&
    (!validCollection(value.collection) ||
      Object.hasOwn(value, "wallet") ||
      (value.consent === null &&
        (value.collection.state === "current" || value.collection.state === "due")))
  )
    return false;
  if (
    Object.hasOwn(value, "activeRunnerOnly") &&
    (value.activeRunnerOnly !== true ||
      !value.active.management ||
      !object(value.consent) ||
      value.consent.collectionMode !== "threshold-v1")
  )
    return false;
  if (Object.hasOwn(value, "availableServices")) {
    const services = value.availableServices;
    if (
      !value.collection ||
      !Array.isArray(services) ||
      services.length > 2 ||
      services.some((s) => s !== "management" && s !== "runtime") ||
      (services.length === 2 && (services[0] !== "management" || services[1] !== "runtime"))
    )
      return false;
  }
  if (Object.hasOwn(value, "rateCard")) {
    const { rateCard, collection, availableServices } = value;
    if (
      value.consent !== null ||
      value.anchor !== null ||
      value.quoteUnavailable ||
      !object(collection) ||
      collection.state !== "unstarted" ||
      !Array.isArray(availableServices) ||
      !validCheckoutTerms(rateCard, availableServices) ||
      rateCard.collectionMode !== "threshold-v1" ||
      Object.hasOwn(rateCard, "runtimeAllowance") ||
      rateCard.monthlyBaseMicros !== collection.monthlyBaseMicros ||
      rateCard.thresholdMicros !== collection.thresholdMicros ||
      rateCard.cardMinimumMicros !== collection.cardMinimumMicros
    )
      return false;
  }
  if (value.consent !== null) {
    const consent = value.consent;
    if (!object(consent) || !safeInteger(consent.maximumMicros)) return false;
    if (
      Object.hasOwn(consent, "cardMinimumMicros") &&
      (consent.currency !== "USD" || consent.collectionMode !== "threshold-v1")
    )
      return false;
    if (consent.currency === "USD") {
      if (consent.collectionMode === "threshold-v1") {
        if (
          consent.minimumMicros !== 0 ||
          !positiveCent(consent.monthlyBaseMicros) ||
          !positiveCent(consent.thresholdMicros) ||
          !positiveCent(consent.maximumMicros) ||
          consent.maximumMicros < consent.monthlyBaseMicros ||
          !object(value.collection) ||
          value.collection.monthlyBaseMicros !== consent.monthlyBaseMicros ||
          value.collection.thresholdMicros !== consent.thresholdMicros ||
          Object.hasOwn(consent, "cardMinimumMicros") !==
            Object.hasOwn(value.collection, "cardMinimumMicros") ||
          (Object.hasOwn(consent, "cardMinimumMicros") &&
            consent.cardMinimumMicros !== value.collection.cardMinimumMicros)
        )
          return false;
      } else if (
        Object.hasOwn(consent, "collectionMode") ||
        Object.hasOwn(consent, "thresholdMicros") ||
        !safeInteger(consent.minimumMicros) ||
        consent.minimumMicros <= 0 ||
        consent.maximumMicros < consent.minimumMicros ||
        Object.hasOwn(consent, "monthlyBaseMicros")
      )
        return false;
    } else if (
      consent.currency !== "JPY" ||
      consent.minimumMicros !== 0 ||
      !safeInteger(consent.monthlyBaseMicros) ||
      consent.monthlyBaseMicros <= 0 ||
      consent.monthlyBaseMicros % 1_000_000 !== 0 ||
      consent.maximumMicros < consent.monthlyBaseMicros ||
      consent.maximumMicros % 1_000_000 !== 0
    )
      return false;
  }
  if (
    object(value.collection) &&
    object(value.consent) &&
    value.consent.collectionMode !== "threshold-v1"
  )
    return false;
  if (Object.hasOwn(value, "wallet")) {
    const wallet = value.wallet;
    if (!object(wallet) || wallet.currency !== "JPY") return false;
    if (
      (wallet.monthlyBaseMicros === null
        ? value.quoteUnavailable !== true ||
          value.consent !== null ||
          value.anchor !== null ||
          wallet.fundedThrough !== null ||
          wallet.reservedMicros !== 0
        : !safeInteger(wallet.monthlyBaseMicros) ||
          wallet.monthlyBaseMicros <= 0 ||
          wallet.monthlyBaseMicros % 1_000_000 !== 0) ||
      !safeInteger(wallet.balanceMicros) ||
      wallet.balanceMicros < 0 ||
      !safeInteger(wallet.reservedMicros) ||
      wallet.reservedMicros < 0 ||
      !safeInteger(wallet.availableMicros) ||
      wallet.availableMicros < 0 ||
      !safeInteger(wallet.deficitMicros) ||
      wallet.deficitMicros < 0 ||
      (wallet.fundedThrough !== null && typeof wallet.fundedThrough !== "string") ||
      typeof wallet.suspended !== "boolean"
    )
      return false;
    if (
      (wallet.fundedThrough !== null &&
        (!Number.isFinite(Date.parse(wallet.fundedThrough)) ||
          new Date(wallet.fundedThrough).toISOString() !== wallet.fundedThrough)) ||
      // A reversal can produce a deficit after all holds have settled.
      // Held funds still belong to their original execution receipts.
      (wallet.suspended
        ? wallet.availableMicros !== 0 || (wallet.deficitMicros > 0 && wallet.balanceMicros !== 0)
        : wallet.deficitMicros !== 0 ||
          wallet.availableMicros !== wallet.balanceMicros - wallet.reservedMicros)
    )
      return false;
    if (object(value.consent)) {
      if (value.consent.currency === "JPY") {
        if (value.consent.monthlyBaseMicros !== wallet.monthlyBaseMicros) return false;
      } else if (value.consent.currency === "USD") return false;
    }
  }
  if (object(value.consent) && value.consent.currency === "JPY" && !Object.hasOwn(value, "wallet"))
    return false;
  if (
    value.quoteUnavailable &&
    value.consent === null &&
    (!object(value.wallet) || value.wallet.monthlyBaseMicros !== null)
  )
    return false;
  if ((value.active.management || value.active.runtime) && value.consent === null) return false;
  return value.anchor === null || typeof value.anchor === "string";
}
function validUsage(value: unknown): value is AccountUsage {
  if (
    !object(value) ||
    !instant(value.asOf) ||
    !safeInteger(value.usageMicros) ||
    !safeInteger(value.reservedMicros) ||
    !safeInteger(value.projectedMicros) ||
    !safeInteger(value.minimumAdjustmentMicros) ||
    !object(value.byService) ||
    !object(value.byApp) ||
    typeof value.blocked !== "boolean"
  )
    return false;
  if (
    Object.hasOwn(value, "walletHistory") &&
    (value.currency !== "JPY" || !validWalletHistory(value.walletHistory, value.asOf))
  )
    return false;
  const byService = value.byService,
    byApp = value.byApp;
  const threshold = value.collectionMode === "threshold-v1";
  const statements = value.thresholdStatements;
  if (
    Object.hasOwn(value, "thresholdStatements") &&
    (!threshold ||
      !Array.isArray(statements) ||
      statements.length > 6 ||
      !statements.every(validThresholdStatement) ||
      statements.some(
        (statement: ThresholdStatement, index: number) =>
          index > 0 && statement.start >= (statements[index - 1]?.start ?? ""),
      ))
  )
    return false;
  const sub = (row: Record<string, unknown>, key: string) =>
    !Object.hasOwn(row, key) ||
    (safeInteger(row[key]) && Number(row[key]) >= 1 && Number(row[key]) <= 99);
  if (
    (Object.hasOwn(value, "collectionMode") && !threshold) ||
    (threshold &&
      (value.currency !== undefined ||
        !safeInteger(value.baseChargeMicros) ||
        value.minimumAdjustmentMicros !== 0)) ||
    (!threshold &&
      ["usageSubmicros", "reservedSubmicros", "projectedSubmicros"].some((key) =>
        Object.hasOwn(value, key),
      )) ||
    !["usageSubmicros", "reservedSubmicros", "projectedSubmicros"].every((key) =>
      sub(value, key),
    ) ||
    (value.currency !== undefined && value.currency !== "USD" && value.currency !== "JPY") ||
    (value.baseChargeMicros !== undefined &&
      (!safeInteger(value.baseChargeMicros) || value.baseChargeMicros < 0))
  )
    return false;
  if (
    value.usageMicros < 0 ||
    value.reservedMicros < 0 ||
    value.projectedMicros < 0 ||
    value.minimumAdjustmentMicros < 0 ||
    (value.currency === "JPY" && value.minimumAdjustmentMicros !== 0)
  )
    return false;
  return (
    ["management", "runtime"].every((name) => {
      const row = byService[name];
      return (
        object(row) &&
        Number.isSafeInteger(row.usageMicros) &&
        Number(row.usageMicros) >= 0 &&
        Number.isSafeInteger(row.reservedMicros) &&
        Number(row.reservedMicros) >= 0 &&
        (threshold
          ? sub(row, "usageSubmicros") && sub(row, "reservedSubmicros")
          : !Object.hasOwn(row, "usageSubmicros") && !Object.hasOwn(row, "reservedSubmicros"))
      );
    }) &&
    Object.values(byApp).every(
      (row) =>
        object(row) &&
        Number.isSafeInteger(row.usageMicros) &&
        Number(row.usageMicros) >= 0 &&
        Number.isSafeInteger(row.reservedMicros) &&
        Number(row.reservedMicros) >= 0 &&
        (threshold
          ? sub(row, "usageSubmicros") && sub(row, "reservedSubmicros")
          : !Object.hasOwn(row, "usageSubmicros") && !Object.hasOwn(row, "reservedSubmicros")),
    )
  );
}
export function validThresholdStatement(value: unknown): value is ThresholdStatement {
  if (!object(value) || !instant(value.start) || !instant(value.end)) return false;
  const hasAdjustment = Object.hasOwn(value, "cardAdjustment");
  if (
    Object.keys(value).sort().join(",") !==
    (hasAdjustment
      ? "baseMicros,cardAdjustment,end,managementAmount,paymentCount,runtimeAmount,start,total"
      : "baseMicros,end,managementAmount,paymentCount,runtimeAmount,start,total")
  )
    return false;
  if (
    value.start >= value.end ||
    !positiveCent(value.baseMicros) ||
    !safeInteger(value.paymentCount) ||
    value.paymentCount < 1 ||
    !canonicalUsd(value.managementAmount) ||
    !canonicalUsd(value.runtimeAmount) ||
    !canonicalUsd(value.total)
  )
    return false;
  const usage = usdUnits(value.managementAmount) + usdUnits(value.runtimeAmount);
  return validCardStatement(value, value.baseMicros, usage, usdUnits(value.total));
}
export function validStatementPage(
  value: unknown,
  statement: ThresholdStatement,
  after: number,
): value is View["statementPage"] {
  if (!object(value) || !object(value.statement) || !Array.isArray(value.payments)) return false;
  if (
    Object.keys(value).sort().join(",") !== "after,nextAfter,payments,statement" ||
    !validThresholdStatement(value.statement) ||
    canonical(value.statement) !== canonical(statement) ||
    value.after !== after ||
    value.payments.length !== Math.min(20, statement.paymentCount - after) ||
    value.nextAfter !==
      (after + value.payments.length < statement.paymentCount
        ? after + value.payments.length
        : null)
  )
    return false;
  const payments = value.payments;
  if (
    !payments.every(
      (payment, i) =>
        object(payment) &&
        Object.keys(payment).sort().join(",") ===
          "amount,appliedAmount,component,kind,sequence,settledAt" &&
        safeInteger(payment.sequence) &&
        payment.sequence > 0 &&
        (!i || payment.sequence > payments[i - 1].sequence) &&
        ["activation", "threshold", "renewal", "final"].includes(String(payment.kind)) &&
        instant(payment.settledAt) &&
        canonicalUsd(payment.amount) &&
        canonicalUsd(payment.appliedAmount) &&
        usdUnits(payment.appliedAmount) > 0n &&
        usdUnits(payment.appliedAmount) <= usdUnits(payment.amount) &&
        ["base", "usage"].includes(String(payment.component)),
    )
  )
    return false;
  const minimum = statement.cardAdjustment
    ? BigInt(statement.cardAdjustment.minimumMicros) * 100n
    : null;
  let applied = 0n;
  for (const payment of payments) {
    const charge = usdUnits(payment.amount);
    const allocation = usdUnits(payment.appliedAmount);
    if (minimum !== null && (charge < minimum || charge % 1_000_000n || allocation % 1_000_000n))
      return false;
    applied += allocation;
  }
  const total = usdUnits(statement.total);
  return after === 0 && value.nextAfter === null ? applied === total : applied < total;
}
function validOrder(value: unknown): value is CheckoutStatus {
  if (
    !object(value) ||
    !object(value.order) ||
    !["pending", "expired", "approved", "collecting", "payment-failed"].includes(
      String(value.state),
    ) ||
    !safeId(value.order.id) ||
    !Array.isArray(value.order.services) ||
    !value.order.services.every((s) => s === "management" || s === "runtime") ||
    !object(value.order.terms) ||
    !object(value.order.consent)
  )
    return false;
  const terms = value.order.terms,
    consent = value.order.consent;
  return (
    validCheckoutTerms(terms, value.order.services) &&
    consent.currency === terms.currency &&
    consent.taxMode === terms.taxMode &&
    consent.priceVersion === terms.priceVersion &&
    consent.minimumMicros === terms.minimumMicros &&
    (terms.collectionMode === "threshold-v1"
      ? validCheckoutAgreement(terms, consent, value.order.services)
      : terms.currency === "JPY"
        ? consent.monthlyBaseMicros === terms.monthlyBaseMicros &&
          safeInteger(consent.maximumMicros) &&
          consent.maximumMicros >= terms.monthlyBaseMicros &&
          consent.maximumMicros % 1_000_000 === 0 &&
          (!value.order.services.includes("runtime") ||
            (!!terms.runtimeAllowance &&
              terms.runtimeAllowance.asset === "JPY" &&
              Number(terms.runtimeAllowance.maximumAmount) > 0 &&
              Number(terms.runtimeAllowance.maximumAmount) ===
                (consent.maximumMicros - terms.monthlyBaseMicros) / 1_000_000))
        : !Object.hasOwn(consent, "monthlyBaseMicros") &&
          safeInteger(consent.maximumMicros) &&
          consent.maximumMicros >= terms.minimumMicros) &&
    safeId(consent.paymentMethodId) &&
    instant(value.order.expiresAt) &&
    ((value.state !== "collecting" && value.state !== "payment-failed") ||
      terms.collectionMode === "threshold-v1") &&
    ((value.state !== "collecting" && value.state !== "payment-failed") ||
      (value.order.status === "pending" &&
        value.order.approvedAt === null &&
        value.order.approval === null))
  );
}
function headers(): Headers {
  return new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store, private",
    "Referrer-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  });
}
function html(
  title: string,
  main: string,
  status = 200,
  extra?: HeadersInit,
  refreshUrl?: string,
): Response {
  const h = headers();
  if (extra) for (const [key, value] of new Headers(extra)) h.set(key, value);
  return new Response(
    `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${refreshUrl ? `<meta http-equiv="refresh" content="5;url=${esc(refreshUrl)}">` : ""}<title>${esc(title)} | Takoserver</title><style>:root{color-scheme:light dark;--bg:#ffffff;--surface:#f8f9fa;--surface-2:#f1f3f5;--ink:#111214;--sub:#4b5058;--muted:#6b7280;--line:#e2e5e9;--line-strong:#cdd2d9;--accent:#f38020;--accent-ink:#b94e00;--accent-hover:#d96b12;--accent-soft:#fff4eb;--red:#c62828;--red-soft:#fef2f2;--ok:#137333;--ok-soft:#ecfdf3;--warn-bg:#fff8eb;--warn-line:#f0c36d}@media(prefers-color-scheme:dark){:root{--bg:#0c0d0f;--surface:#14161a;--surface-2:#1c1f25;--ink:#f3f4f6;--sub:#a0a7b4;--muted:#767e8c;--line:#252932;--line-strong:#343a46;--accent:#f38020;--accent-ink:#ff9c42;--accent-hover:#ff8c2b;--accent-soft:#2a1a0c;--red:#f87171;--red-soft:#2b1414;--ok:#4ade80;--ok-soft:#0f2418;--warn-bg:#271f0e;--warn-line:#6e5018}}*,*::before,*::after{box-sizing:border-box}html,body{overflow-x:clip}body{margin:0;background:var(--surface);color:var(--ink);font:15px/1.6 "Inter",-apple-system,BlinkMacSystemFont,"Hiragino Kaku Gothic ProN","Yu Gothic UI","Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}header{display:flex;align-items:center;gap:.6rem;background:var(--bg);color:var(--ink);border-bottom:1px solid var(--line);padding:.85rem max(1.25rem,calc((100vw - 68rem)/2))}header strong{display:inline-flex;align-items:center;gap:.5rem;font-size:.95rem;font-weight:600;letter-spacing:-.01em}header strong::before{content:"";width:10px;height:10px;border-radius:2px;background:var(--accent);flex-shrink:0}header .sep{color:var(--muted)}header .label{color:var(--sub);font-size:.9rem}main{max-width:68rem;margin:auto;padding:clamp(1.25rem,3vw,2.25rem) 1.25rem}h1,h2,h3{line-height:1.25;letter-spacing:-.02em;font-style:normal}h1{font-size:clamp(1.5rem,3vw,2rem);font-weight:600;margin:.25rem 0 1.25rem}h2{font-size:1.05rem;font-weight:600;margin:0 0 .75rem}.eyebrow{font-size:.75rem;letter-spacing:.06em;font-weight:600;color:var(--muted);text-transform:uppercase}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,20rem),1fr));gap:1rem}.card{background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:1.25rem;margin-bottom:1rem;overflow-wrap:anywhere;min-width:0}.hero{background:var(--bg);border-top:2px solid var(--accent)}.amount{font-size:clamp(1.75rem,4vw,2.5rem);font-weight:600;line-height:1.1;letter-spacing:-.03em;font-family:"JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}.billing-summary{margin:.85rem 0 1rem;padding:1rem;background:var(--surface);border:1px solid var(--line);border-radius:6px}.billing-summary h3{font-size:1rem;font-weight:600;margin:.1rem 0 .55rem}.billing-summary .amount{margin:.15rem 0 .8rem;font-size:clamp(2rem,6vw,3rem)}.billing-summary .row>span:last-child{max-width:60%;font-size:.92rem}.summary-status{margin-top:.75rem;padding:.75rem;background:var(--bg);border:1px solid var(--line);border-radius:6px}.summary-status strong{display:block;font-size:.95rem}.summary-status p{margin:.35rem 0 0}.billing-terms{margin:.75rem 0;font-size:.9rem}.usage-ref{min-width:0}.usage-ref summary{min-height:44px;line-height:1.5;padding:.55rem 0;cursor:pointer;overflow-wrap:anywhere}.billing-terms summary{cursor:pointer;font-weight:600;color:var(--sub)}.billing-terms summary:focus-visible{outline:2px solid var(--accent);outline-offset:3px}.muted{color:var(--sub)}.pill{display:inline-flex;align-items:center;border-radius:999px;background:var(--ok-soft);color:var(--ok);border:1px solid currentColor;padding:.12rem .6rem;font-size:.75rem;font-weight:600;white-space:nowrap}.off{background:var(--surface-2);color:var(--sub);border-color:var(--line-strong)}.fund{display:inline-flex;align-items:center;justify-content:center;min-height:2.5rem;padding:.45rem 1rem;border-radius:6px;background:var(--accent);color:#111214;font-weight:600;font-size:.9rem;text-decoration:none;white-space:nowrap}.fund:hover{background:var(--accent-hover)}.fund:focus-visible{outline:2px solid var(--accent);outline-offset:2px}.notice{border:1px solid var(--line);border-left:3px solid var(--accent);padding:.75rem 1rem;background:var(--accent-soft);border-radius:6px;margin-bottom:1rem}.error{border-color:var(--red);border-left-color:var(--red);background:var(--red-soft);color:var(--ink)}label{display:block;font-weight:550;font-size:.9rem;margin:.75rem 0 .3rem}input[type=text],select{font:inherit;width:100%;min-height:2.6rem;border:1px solid var(--line-strong);border-radius:6px;padding:.5rem .65rem;background:var(--bg);color:var(--ink)}input[type=checkbox]{width:1.1rem;height:1.1rem;vertical-align:middle;margin-right:.5rem;accent-color:var(--accent)}button{font:inherit;font-size:.9rem;font-weight:600;border:1px solid var(--accent);border-radius:6px;background:var(--accent);color:#111214;min-height:2.6rem;padding:.5rem 1rem;cursor:pointer;margin-top:1rem;width:100%;white-space:nowrap;transition:background-color 120ms ease}button:hover{background:var(--accent-hover)}button.secondary{background:var(--bg);color:var(--ink);border:1px solid var(--line-strong)}button.secondary:hover{background:var(--surface-2)}button.danger{background:var(--red);border-color:var(--red);color:#fff}button.danger:hover{opacity:.9}button:focus-visible,input:focus-visible,select:focus-visible{outline:2px solid var(--accent);outline-offset:2px}.row{display:flex;justify-content:space-between;gap:1rem;border-bottom:1px solid var(--line);padding:.55rem 0;font-size:.92rem}.row:last-child{border:0}.row>span{min-width:0}.row>span:last-child{text-align:right;font-weight:600;flex-shrink:0;max-width:50%;font-family:"JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.86rem}.small{font-size:.85rem}meter{width:100%;height:.75rem}ul{padding-left:1.25rem}.rate-refs{display:flex;flex-wrap:wrap;list-style:none;padding:0;gap:.35rem;font-size:.8rem;font-family:"JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}.rate-refs li{padding:.18rem .5rem;background:var(--surface-2);border:1px solid var(--line);border-radius:4px;max-width:100%}.warning{background:var(--warn-bg);border:1px solid var(--warn-line);border-radius:6px;padding:.9rem 1rem}form{margin-top:.8rem}footer{color:var(--muted);font-size:.8rem;margin:2rem 0 .5rem;padding-top:1rem;border-top:1px solid var(--line)}@media(max-width:39rem){header{padding:.85rem 1rem}main{padding:1rem}.card{padding:1rem}.row{align-items:flex-start}}</style></head><body><header><strong>Takoserver</strong><span class="sep" aria-hidden="true">/</span><span class="label">アカウント</span></header><main>${main}<footer>表示通貨は契約により USD または JPY。利用実績と予約は表示時点の記録です。契約とデータの削除は別の操作です。</footer></main></body></html>`,
    { status, headers: h },
  );
}
function redirect(url: URL): Response {
  return new Response(null, {
    status: 303,
    headers: {
      Location: url.toString(),
      "Cache-Control": "no-store, private",
      "Referrer-Policy": "no-referrer",
    },
  });
}
function error(message: string, status: number): Response {
  return html(
    "確認できません",
    `<div class="card"><h1>確認できません</h1><p>${esc(message)}</p></div>`,
    status,
  );
}
async function form(request: Request): Promise<URLSearchParams | null> {
  if (
    !/^application\/x-www-form-urlencoded(?:\s*;\s*charset=utf-8)?$/i.test(
      request.headers.get("content-type") ?? "",
    )
  )
    return null;
  const declared = request.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > 4096)) return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    length += part.value.byteLength;
    if (length > 4096) {
      await reader.cancel();
      return null;
    }
    chunks.push(part.value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    for (const pair of text.split("&"))
      for (const field of pair.split("=")) decodeURIComponent(field.replace(/\+/g, " "));
  } catch {
    return null;
  }
  return new URLSearchParams(text);
}
function one(fields: URLSearchParams, name: string): string | null {
  const all = fields.getAll(name);
  return all.length === 1 ? (all[0] ?? null) : null;
}
async function json(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new TypeError("Empty API response");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > 262_144) {
        await reader.cancel();
        throw new TypeError("Large API response");
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
}
function apiUrl(base: URL, path: string): string {
  return `${base.toString().replace(/\/$/, "")}/account${path}`;
}
function formFields(action: string, csrf: string, extra: string): string {
  return `<input type="hidden" name="action" value="${esc(action)}"><input type="hidden" name="csrf" value="${esc(csrf)}">${extra}`;
}
function usageDestination(view: View, id: string): string {
  const raw = `<bdi>${esc(id)}</bdi>`;
  // A missing display label must never suppress the amount or block account actions.
  let label: string | undefined;
  try {
    label = view.usageLabel?.(id);
  } catch {
    label = undefined;
  }
  if (
    !label ||
    typeof label !== "string" ||
    label === id ||
    !label.trim() ||
    !label.isWellFormed() ||
    [...label].length > 128 ||
    /[\p{Cc}\p{Bidi_Control}]/u.test(label)
  )
    return `<span>${raw}</span>`;
  return `<details class="usage-ref"><summary><bdi>${esc(label)}</bdi></summary><small class="muted">利用先ID ${raw}</small></details>`;
}

function usageCard(view: View, summaryInOverview = false): string {
  const { status, usage } = view;
  const currency = status.consent?.currency ?? status.wallet?.currency ?? usage.currency ?? "USD";
  const threshold =
    (status.consent?.currency === "USD" && status.consent.collectionMode === "threshold-v1") ||
    (status.consent === null && !!status.collection);
  const shown = (micros: number, submicros = 0) =>
    threshold ? exactDollars(micros, submicros) : money(micros, currency);
  const maximum = status.consent?.maximumMicros ?? 0;
  const limit =
    maximum > 0
      ? `<meter min="0" max="${maximum}" value="${Math.min(usage.projectedMicros, maximum)}" aria-label="${threshold ? "月間上限に対する利用額と予約" : "月間総額上限に対する請求見込み"}"></meter><p class="small muted">${threshold ? "上に表示した契約済み上限を超える新しい有料処理は停止します。" : `合意した月間上限 ${money(maximum, currency)}。超過する新しい有料処理は停止します。`}</p>${threshold ? `<div class="row"><span>上限まで残り（予約分を含む）</span><span>${remainingDollars(maximum, usage.projectedMicros, usage.projectedSubmicros)}</span></div>` : ""}`
      : '<p class="muted">有料契約はありません。</p>';
  const baseCharge =
    usage.baseChargeMicros === undefined ? "—" : money(usage.baseChargeMicros, currency);
  const amounts = (row: AccountUsage["byService"][Service]) => {
    const held = row.reservedMicros > 0 || (row.reservedSubmicros ?? 0) > 0;
    return `<span>${shown(row.usageMicros, row.usageSubmicros)}${held ? `<br><small class="muted">予約 ${shown(row.reservedMicros, row.reservedSubmicros)}</small>` : ""}</span>`;
  };
  const products = (["management", "runtime"] as const)
    .map(
      (name) =>
        `<div class="row"><span>${activeServiceName(status, name)} <span class="pill ${status.active[name] ? "" : "off"}">${status.active[name] ? "利用中" : "停止"}</span></span>${amounts(usage.byService[name])}</div>`,
    )
    .join("");
  const apps = Object.entries(usage.byApp)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, row]) => `<div class="row">${usageDestination(view, id)}${amounts(row)}</div>`)
    .join("");
  const appBreakdown = apps
    ? `<details class="billing-terms"><summary>利用先ごとの内訳</summary><p class="small muted">サービス別の金額に含まれています。</p>${apps}</details>`
    : "";
  if (summaryInOverview) {
    return `<section class="card" aria-labelledby="usage-title"><p class="eyebrow">利用状況</p><h2 id="usage-title">利用内訳</h2><h3 id="product-title">サービス別の利用</h3>${products}${appBreakdown}</section>`;
  }
  return `<section class="card hero" aria-labelledby="usage-title"><p class="eyebrow">今期の合計</p><h2 id="usage-title">請求見込み</h2><div class="amount">${shown(usage.projectedMicros, usage.projectedSubmicros)}</div><p class="muted">基本料 ${baseCharge} ・従量利用 ${shown(usage.usageMicros, usage.usageSubmicros)} ・予約中 ${shown(usage.reservedMicros, usage.reservedSubmicros)}${currency === "USD" && !threshold ? ` ・最低月額との差額 ${money(usage.minimumAdjustmentMicros, currency)}` : ""}</p>${limit}<p class="small muted">集計時点 ${utcTime(usage.asOf)}</p></section><div class="grid"><section class="card" aria-labelledby="product-title"><h2 id="product-title">製品別の内訳</h2>${products}</section><section class="card" aria-labelledby="app-title"><h2 id="app-title">${view.usageLabel ? "利用先ごとの内訳" : "アプリ別の内訳"}</h2>${apps || '<p class="muted">この期間の利用先ごとの明細はありません。</p>'}</section></div>`;
}
/** A wallet without money stops at once. A card charge that failed does not:
 * running apps go on until the unpaid use reaches its limit. */
function unpaidNotice(status: Status): string {
  const text = "支払いの確認が必要です。";
  if (!status.collection) return `${text}新しい有料処理は停止しています。`;
  return `${text}${status.active.runtime ? "稼働中のアプリはまだ動きますが、未払いが増えると停止します。" : ""}新しい契約や変更は、支払いが済むとできます。`;
}
function collectionCard(summary: ThresholdSummary, payable: boolean, ended: boolean): string {
  const labels = {
    unstarted: "未契約",
    current: "利用中",
    pending: "決済中",
    failed: "支払い失敗",
    "action-required": "追加確認が必要",
    due: "精算待ち",
  };
  const states = {
    pending: "決済中",
    paid: "支払い済み",
    voided: "請求取り消し",
    failed: "失敗",
    "action-required": "追加確認が必要",
  };
  const recent = summary.recent
    .map(
      (item) =>
        `<div class="row"><span>${collectionKinds[item.kind]} · ${states[item.status]}<br><small class="muted">${utcTime(item.createdAt, true)}${item.settledAt ? ` · ${item.status === "paid" ? "支払い" : "結果確定"} ${utcTime(item.settledAt, true)}` : ""}</small></span><span>${usdText(item.amount)}<br><small class="muted">従量 ${usdText(item.usageAmount)} · 基本料 ${money(item.baseMicros, "USD")}</small></span></div>`,
    )
    .join("");
  const warning =
    payable && (summary.state === "failed" || summary.state === "action-required")
      ? "支払いが済んでいません。上の「お支払い」を確認してください。支払いが終わらないと、稼働中のアプリも停止することがあります。"
      : summary.state === "failed"
        ? "支払いに失敗しました。支払い方法を確認してください。支払いが終わらないと、稼働中のアプリも停止することがあります。"
        : summary.state === "action-required"
          ? "支払いに追加確認が必要です。確認が終わらないと、稼働中のアプリも停止することがあります。"
          : summary.state === "pending"
            ? "決済を処理中です。完了まで同じ料金を再度支払わないでください。"
            : "";
  const period = summary.closingPeriod;
  const closing = period
    ? `<p class="notice">前の請求期間を精算中です。下の支払い状況は ${utcTime(period.start)} から ${utcTime(period.end)} までの分です。</p>`
    : "";
  return `<section class="card" aria-labelledby="collection-title"><h2 id="collection-title">支払い状況</h2>${closing}<p class="small muted">${ended && summary.state === "current" ? "契約は終了しています。まだ精算していない利用額があれば、請求期間の終わりに精算します。" : `${labels[summary.state]}。上に表示した契約条件に基づく精算状況です。`}</p>${warning ? `<p class="notice${summary.state === "pending" ? "" : " error"}" role="status">${warning}</p>` : ""}<div class="row"><span>支払い済みの基本料</span><span>${money(summary.basePaidMicros, "USD")}</span></div><div class="row"><span>支払い済みの従量料金</span><span>${usdText(summary.collectedUsage)}</span></div><div class="row"><span>未精算の従量料金</span><span>${usdText(summary.uncollectedUsage)}</span></div><div class="row"><span>決済中の金額</span><span>${usdText(summary.pendingAmount)}</span></div>${recent ? `<h3>最近の支払い</h3>${recent}` : '<p class="muted">支払い履歴はまだありません。</p>'}</section>`;
}
function walletHistoryCard(usage: AccountUsage): string {
  const history = usage.walletHistory;
  if (!history || (!history.statements.length && !history.funding.length)) return "";
  const yen = (value: number) => money(value, "JPY");
  const statements = history.statements
    .map(
      (line) =>
        `<div class="row"><span>${utcTime(line.start)} から<br>${utcTime(line.end)} まで</span><strong>${yen(line.totalMicros)}</strong></div><p class="small">基本料 ${yen(line.baseMicros)} ・管理 ${yen(line.managementMicros)} ・稼働 ${yen(line.runtimeMicros)}</p><p class="small muted">未使用の予約解除額 ${yen(line.releasedMicros)}</p>`,
    )
    .join("");
  const funding = history.funding
    .map(
      (line) =>
        `<div class="row"><span>${line.kind === "deposit" ? "入金" : "入金取消"}<br><small class="muted">${line.postedAt ? utcTime(line.postedAt) : "記録日時なし"}</small></span><strong>${line.kind === "deposit" ? "+" : "−"}${yen(line.amountMicros)}</strong></div>`,
    )
    .join("");
  return `<details class="card"><summary>確定明細と入金履歴</summary>${statements ? `<h3>確定した利用料</h3><p class="small muted">直近6期間まで表示します。予約を解除した金額は利用料に含みません。</p>${statements}` : ""}${funding ? `<h3>入金と取消</h3><p class="small muted">直近6件まで表示します。入金は利用料とは別に記録します。</p>${funding}` : ""}</details>`;
}
function thresholdStatementCard(view: View): string {
  const statements = view.usage.thresholdStatements;
  if (!statements) return "";
  const summaries = statements
    .map((statement) => {
      const selected = view.statementPage?.statement.start === statement.start;
      const detail = selected && view.statementPage;
      const payments = detail
        ? `<h4>支払いの内訳</h4>${detail.payments
            .map(
              (payment) =>
                `<div class="row"><span>${utcTime(payment.settledAt)} · ${payment.component === "base" ? "基本料" : "従量料金"} · #${payment.sequence}</span><span>${usdText(payment.appliedAmount)}<br><small class="muted">決済全体 ${usdText(payment.amount)}</small></span></div>`,
            )
            .join(
              "",
            )}${detail.nextAfter !== null ? `<p><a href="?statement=${Date.parse(statement.start)}&amp;after=${detail.nextAfter}">次の支払いを見る</a></p>` : ""}`
        : "";
      const cardAdjustment = statement.cardAdjustment
        ? `<p class="small muted">カード最低額 ${money(statement.cardAdjustment.minimumMicros, "USD")} · 精算間隔 ${money(statement.cardAdjustment.thresholdMicros, "USD")} · ${statement.cardAdjustment.final ? "締め日に有料契約なし" : "契約継続"}</p><p class="small">1セント未満の運営負担 ${usdText(statement.cardAdjustment.subcent)} · 最低額未満の運営負担 ${usdText(statement.cardAdjustment.belowMinimum)}</p>`
        : "";
      return `<div class="row"><span>${utcTime(statement.start)} から<br>${utcTime(statement.end)} まで</span><strong>${usdText(statement.total)}</strong></div><p class="small">基本料 ${money(statement.baseMicros, "USD")} · Takoserver での実行（旧契約の管理費を含む） ${usdText(statement.managementAmount)} · 稼働 ${usdText(statement.runtimeAmount)}</p>${cardAdjustment}<p class="small muted">支払い配賦 ${statement.paymentCount} 件 · <a href="?statement=${Date.parse(statement.start)}&amp;after=0">内訳を見る</a></p>${payments}`;
    })
    .join("");
  return `<section class="card"><h2>確定した月次明細</h2><p class="small muted">直近6期間の利用料と支払いを表示します。決済全体の金額と、この期間へ充当した金額、カード決済の調整額を分けています。</p>${summaries || '<p class="muted">確定した明細はまだありません。</p>'}</section>`;
}
function remainingBudget({ status, usage }: View): string {
  const { wallet, consent } = status;
  if (!wallet || consent?.currency !== "JPY") return "";
  // The monthly projection already includes the base and this period's
  // outstanding holds. Wallet funds can span several billing periods.
  const remaining = Math.max(0, consent.maximumMicros - usage.projectedMicros);
  const active = status.active.management || status.active.runtime;
  const canSpend =
    active &&
    !usage.blocked &&
    !wallet.suspended &&
    wallet.fundedThrough !== null &&
    Date.parse(wallet.fundedThrough) > Date.parse(usage.asOf);
  const reason = !canSpend
    ? ""
    : remaining === 0
      ? "今期の月間上限に達したため、新しい従量利用を停止しています。"
      : wallet.availableMicros === 0
        ? "利用可能な残高がないため、新しい従量利用を停止しています。"
        : "";
  return `<div class="row"><span>今期の残り上限</span><span>${money(remaining, "JPY")}</span></div>${reason ? `<p class="notice">${reason}</p>` : ""}`;
}
function walletCard(view: View, session: AccountPageSession): string {
  const wallet = view.status.wallet;
  if (!wallet) return "";
  const expired =
    (view.status.active.management || view.status.active.runtime) &&
    wallet.fundedThrough !== null &&
    Number.isFinite(Date.parse(wallet.fundedThrough)) &&
    Date.parse(wallet.fundedThrough) <= Date.parse(view.usage.asOf);
  const fundingLink =
    session.audience === "web" && wallet.monthlyBaseMicros !== null
      ? session.fundingPath
      : undefined;
  return `<section class="card" aria-labelledby="wallet-title"><h2 id="wallet-title">組織の共通ウォレット</h2><p class="small muted">管理と稼働の基本料・利用分を同じ入金済み残高から支払います。基本料は有効な契約がある月に組織あたり一度だけ発生します。サービスを利用しない月でも、契約中の基本料は発生します。</p><div class="row"><span>残高</span><span>${money(wallet.balanceMicros, "JPY")}</span></div><div class="row"><span>確保中</span><span>${money(wallet.reservedMicros, "JPY")}</span></div><div class="row"><span>利用可能</span><span>${money(wallet.availableMicros, "JPY")}</span></div>${remainingBudget(view)}<div class="row"><span>月額基本料</span><span>${wallet.monthlyBaseMicros === null ? "未契約" : `${money(wallet.monthlyBaseMicros, "JPY")} / 月`}</span></div>${wallet.deficitMicros ? `<div class="row"><span>入金取消による不足額</span><span>${money(wallet.deficitMicros, "JPY")}</span></div>` : ""}<p class="small muted">利用可能額は残高から確保中の金額を引いた額です。停止中は 0 円です。今期の利用には月間上限も適用します。資金は換金・送金できず、有料サービスの支払いに使います。${wallet.fundedThrough ? `入金済み期間は ${utcTime(wallet.fundedThrough)} までです。` : "有効な入金期間はありません。"}</p>${wallet.deficitMicros > 0 ? '<div class="notice error" role="alert">入金の取消により、精算済みの利用分に不足額があります。</div>' : ""}${wallet.suspended ? '<div class="notice error" role="alert">ウォレットは停止中です。残高の確認と運営側の照合が終わるまで、新しい有料処理を停止します。契約の終了はできます。</div>' : ""}${expired ? '<div class="notice error" role="alert">入金済み期間が終了しています。更新が確認できるまで新しい有料処理は停止しています。</div>' : ""}${fundingLink ? `<p><a href="${esc(fundingLink)}">支払い方法の登録または入金を確認</a></p>` : ""}</section>`;
}
/** What the Host offers now: pay a failed bill, or use a new card from now on. */
function paymentCard(
  view: View,
  session: Extract<AccountPageSession, { audience: "web" }>,
): string {
  const { payment, status } = view;
  if (!payment) return "";
  const card = (title: string, body: string) =>
    `<section id="payment-action" class="card" aria-labelledby="payment-title"><h2 id="payment-title">${title}</h2>${body}</section>`;
  const form = (offer: PaymentOffer, action: string, label: string, secondary = false) =>
    `<form method="post" action="${esc(view.postUrl)}">${formFields(action, session.csrfToken, `<input type="hidden" name="review" value="${esc(offer.id)}"><button${secondary ? ' class="secondary"' : ""} type="submit">${label}</button>`)}</form>`;
  // The processor refused, and its own record of no charge is still awaited.
  if (status.collection?.state === "action-required")
    return card(
      "お支払い",
      `<p>カード会社がこの支払いを承認していません。引き落とされていないことを決済会社に確認しています。確認が終わると、この画面でもう一度支払えます。</p><p><a href="${esc(view.postUrl)}">支払い状況を更新</a></p>`,
    );
  const failed = status.collection?.state === "failed" && status.collection.recent[0];
  if (failed) {
    const refused = payment.offers[0]?.priorCard;
    const register = session.paymentMethodPath
      ? `<p><a href="${esc(session.paymentMethodPath)}">別のカードを登録する</a></p><p class="small muted">登録だけでは引き落としません。登録してこの画面に戻ると、そのカードで支払えます。カードが断られた理由は、カード会社に問い合わせると分かります。</p>`
      : "";
    // The new card comes first. The agreement keeps the card that pays.
    const pay = payment.offers.toReversed().map((offer) => {
      const { charge, paymentMethodId, priorPaymentMethodId } = offer.review;
      if (!charge) return "";
      const text = `${esc(offer.card)} で ${usdText(charge.amount)} を`;
      return paymentMethodId === priorPaymentMethodId
        ? form(offer, "pay", `${text}もう一度支払う`, payment.offers.length > 1)
        : `${form(offer, "pay", `${text}支払う`)}<p class="small muted">このカードを今後の支払いにも使います。</p>`;
    });
    // An ended agreement owes the use of the past month, not another month.
    const less = payment.offers.some(({ review }) => review.charge?.kind !== failed.kind)
      ? '<p class="small">契約を終了しているため、次の月の基本料を除いた額だけを支払います。</p>'
      : "";
    const none = payment.unanswered
      ? "<p>今は支払いの手続きを確認できません。時間をおいて、この画面をもう一度開いてください。</p>"
      : "<p>登録済みのカードでは、今は支払えません。別のカードを登録するか、時間をおいてこの画面をもう一度開いてください。</p>";
    return card(
      "お支払い",
      `<p>次の支払いができませんでした。カードからは引き落とされていません。</p><div class="row"><span>${collectionKinds[failed.kind]}<br><small class="muted">${refused ? `${esc(refused)} · ` : ""}${failed.settledAt ? utcTime(failed.settledAt, true) : ""}</small></span><span>${usdText(failed.amount)}</span></div>${less}${pay.join("") || none}${register}`,
    );
  }
  const offer = payment.offers[0];
  if (!offer || offer.review.charge) return "";
  return card(
    "新しいカードが登録されています",
    `<div class="row"><span>今の支払いに使うカード</span><span>${esc(offer.priorCard)}</span></div><div class="row"><span>新しいカード</span><span>${esc(offer.card)}</span></div>${form(offer, "use-card", "このカードを今後の支払いに使う")}<p class="small muted">この操作では引き落としません。次の支払いから新しいカードを使います。</p>`,
  );
}
function paymentLink(
  view: View,
  session: Extract<AccountPageSession, { audience: "web" }>,
): string {
  const path = session.paymentMethodPath;
  const state = view.status.collection?.state;
  if (!path || !state || state === "pending" || state === "due") return "";
  if (state === "failed" || state === "action-required")
    return `<section id="payment-action" class="card"><h2>お支払い</h2><p>手続き後、この画面で支払い状況をご確認ください。結果が確定するまで、新しい申込みと上限の変更はできません。</p><a class="fund" href="${esc(path)}">支払いを確認する</a></section>`;
  if (
    !view.status.consent &&
    (!session.paymentMethod ||
      view.status.quoteUnavailable ||
      view.status.availableServices?.length === 0)
  )
    return "";
  return `<p class="small muted"><a href="${path}">支払い方法を確認</a></p>`;
}

function quoteForm(view: View, session: Extract<AccountPageSession, { audience: "web" }>): string {
  const consent = view.status.consent;
  const threshold = consent?.currency === "USD" && consent.collectionMode === "threshold-v1";
  const newThreshold = threshold || (!consent && !!view.status.collection);
  const baseMicros = threshold
    ? consent.monthlyBaseMicros
    : view.status.collection?.monthlyBaseMicros;
  const thresholdMicros = threshold
    ? consent.thresholdMicros
    : view.status.collection?.thresholdMicros;
  const cardMinimumMicros = threshold
    ? consent.cardMinimumMicros
    : view.status.collection?.cardMinimumMicros;
  const cardTerms =
    cardMinimumMicros === undefined
      ? ""
      : `<p class="small muted">カード決済の最低額は ${money(cardMinimumMicros, "USD")} です。月次締めでは組織の利用額を合算して1セント未満を切り捨て、翌月へ持ち越しません。両方を解約しても同じ月の再開分は合算します。契約を終了した月の残額が最低額未満なら運営が負担します。</p>`;
  const baseOnly =
    !!consent &&
    (consent.currency === "JPY" || threshold) &&
    consent.maximumMicros === consent.monthlyBaseMicros;
  const available = (["management", "runtime"] as const).filter(
    (name) =>
      !view.status.active[name] &&
      !(baseOnly && name === "runtime") &&
      (view.status.availableServices?.includes(name) ?? true),
  );
  if (view.status.wallet?.suspended || view.usage.blocked) return "";
  if (["pending", "failed", "action-required", "due"].includes(view.status.collection?.state ?? ""))
    return '<p class="notice">支払いの確認が終わるまで新しい申込みを停止しています。明細と契約の終了は引き続き利用できます。</p>';
  if (view.status.active.management && view.status.active.runtime) return "";
  if (view.status.quoteUnavailable && newThreshold)
    return '<p class="notice">新しい申込みは停止中です。利用状況や明細の確認、契約の終了は引き続き行えます。</p>';
  if (view.status.quoteUnavailable)
    return '<p class="notice">現在の料金表では新しい申込みを受け付けていません。残高や明細の確認、契約の終了は引き続き行えます。</p>';
  if (!available.length) {
    if (baseOnly && view.status.availableServices?.includes("runtime") !== false)
      return baseOnlyNotice(threshold, !!view.limitRaise);
    return '<p class="notice">現在、新たに申し込めるサービスはありません。明細の確認や契約の終了は引き続き行えます。</p>';
  }
  if (!session.paymentMethod || !view.paymentMethodAvailable) {
    const setup =
      newThreshold &&
      !consent &&
      !view.order &&
      !session.paymentMethod &&
      session.paymentMethodPath;
    const action = setup
      ? "<p>登録だけでは請求は始まりません。登録後に見積もりを確認し、承認すると基本料の支払いが始まります。</p>"
      : `<p>${view.status.consent ? "前の支払い方法を現在利用できません。支払い方法を確認してから、この画面を開き直してください。" : "登録済みの支払い方法が必要です。アカウント管理者に確認してください。"}</p>`;
    return `<section id="signup-title" class="card"><h2>${setup ? "支払い方法" : "サービスの追加"}</h2>${newThreshold ? "<p>料金概要を確認してください。月間上限には基本料を含み、上限を超える新しい有料利用は停止します。</p>" : ""}${action}</section>`;
  }
  const choices = available
    .map(
      (name) =>
        `<label><input type="checkbox" name="service" value="${name}">${name === "management" && newThreshold ? executionName : serviceNames[name]}</label>`,
    )
    .join("");
  const currency = consent?.currency ?? view.status.wallet?.currency ?? "USD";
  const restarting = consent && !view.status.active.management && !view.status.active.runtime;
  const runtimeRestart = !!consent && !view.status.active.runtime && available.includes("runtime");
  const limit = consent
    ? `value="${currency === "JPY" ? String(consent.maximumMicros / 1_000_000) : dollars(consent.maximumMicros).slice(1).replaceAll(",", "")}" readonly`
    : currency === "JPY"
      ? `placeholder="例: ${view.status.wallet?.monthlyBaseMicros ? view.status.wallet.monthlyBaseMicros / 1_000_000 : "1"} 以上" required`
      : newThreshold && baseMicros !== undefined
        ? `placeholder="例: ${dollars(baseMicros).slice(1)} 以上" required`
        : newThreshold
          ? "required"
          : 'placeholder="例: 10.00" required';
  const hint = consent
    ? currency === "JPY"
      ? `月額基本料 ${money(consent.monthlyBaseMicros ?? 0, "JPY")}、月間上限、支払い方法、請求期間を引き継ぎます。基本料は同じ組織で月に一度だけです。`
      : threshold
        ? `上の料金概要に表示した基本料と従量精算の条件を引き継ぎます。月間上限、支払い方法、請求期間もそのままです。${view.limitRaiseLater ? "月間上限は、契約したあとにこの画面で上げられます。" : ""}${consent.cardMinimumMicros === undefined ? "" : `カード最低額 ${money(consent.cardMinimumMicros, "USD")} と端数処理も引き継ぎます。`}`
        : `最低月額 ${money(consent.minimumMicros, "USD")}、月間上限、支払い方法、請求期間を引き継ぎます。`
    : currency === "JPY"
      ? `月額基本料 ${money(view.status.wallet?.monthlyBaseMicros ?? 0, "JPY")}。有料契約が一つ以上あれば組織あたり月に一度だけ請求し、管理と稼働で二重にはなりません。上限には基本料を含めます。従量利用や稼働契約の追加には、基本料より大きい上限が必要です。`
      : newThreshold && baseMicros !== undefined && thresholdMicros !== undefined
        ? "上の料金概要を確認してください。月間上限には基本料を含め、上限を超える新しい有料利用は停止します。"
        : "追加利用に同意しない場合は、見積もりに表示される最低月額と同じ額を選べます。";
  const details = `<input type="hidden" name="requestId" value="${randomKey()}">${choices}
    <label for="maximum">${currency === "JPY" ? "月間の総額上限 (円)" : "月間の総額上限 (USD)"}</label>
    <input id="maximum" name="maximum" type="text" inputmode="${currency === "JPY" ? "numeric" : "decimal"}" autocomplete="off" ${limit}>
    <p class="small muted">${hint}</p>${cardTerms}${baseOnly ? baseOnlyNotice(threshold, view.limitRaiseLater || !!view.limitRaise) : ""}
    <p class="small">支払い方法　<strong>${esc(session.paymentMethod.label)}</strong></p>
    <button type="submit">選択したサービスの見積もりへ</button>`;
  return `<section id="signup-title" class="card" aria-labelledby="quote-title">
    <p class="eyebrow">${restarting ? "サービスの再開" : "サービスを追加"}</p>
    <h2 id="quote-title">選んだサービスだけを見積もる</h2>
    <p class="muted">${restarting ? "現在の単価を確認し、承認すると契約が再開します。これまでの利用分には当時の単価が適用されます。" : `見積もりだけでは料金は発生しません。次の画面で単価、${currency === "JPY" || newThreshold ? "基本料" : "最低額"}、上限を確認します。`}</p>
    ${runtimeRestart ? `<p class="small muted">再契約しても、以前のアプリは自動では再開しません。契約のあと、Takosumi の「料金と利用量」で再開するアプリを選んでください。ほかのツールで配備したアプリは、そのツールで新しい稼働契約の利用枠を指定します。${view.dataKeptDays ? `前の稼働契約で保存したデータは、その終了から少なくとも${view.dataKeptDays}日間残します。その後は削除し、元に戻せません。` : ""}</p>` : ""}
    <form method="post" action="${esc(view.postUrl)}">${formFields("quote", session.csrfToken, details)}</form></section>`;
}
// Presentation only. Preserve the original order for approval, and never
// combine different Forms, components, quantities, prices or precision.
function matchingRates(offers: readonly RuntimeRate[], describe?: RateDescription) {
  const groups = new Map<string, { offer: RuntimeRate; members: RuntimeRate[] }>();
  for (const offer of offers) {
    const described = offer.components.map((component) =>
      component.kind === "action" ? null : describe?.(offer, component),
    );
    const key = JSON.stringify([offer.form, offer.billingPrecision, offer.components, described]);
    const group = groups.get(key);
    if (group) group.members.push(offer);
    else groups.set(key, { offer, members: [offer] });
  }
  return groups.values();
}
function orderPrices(
  terms: CheckoutTerms,
  services: readonly Service[],
  describe?: RateDescription,
): string {
  const currency = terms.currency;
  const row = (label: string, value: string) =>
    `<div class="row"><span>${label}</span><span>${value}</span></div>`;
  if ("prices" in terms) {
    return (["management", "runtime"] as const)
      .map((service) => {
        const price = terms.prices[service];
        const selected = services.includes(service) ? "" : "（未選択）";
        return row(
          `${serviceNames[service]}${selected} / ${esc(price.unit)}`,
          money(price.unitMicros, currency),
        );
      })
      .join("");
  }
  const { management, runtime } = terms.rates;
  const parts: string[] = [];
  if (management) {
    const threshold = terms.collectionMode === "threshold-v1";
    parts.push(
      threshold
        ? "<h3>Takoserver での実行</h3>"
        : management.state
          ? "<h3>Takosumi の管理費</h3>"
          : "<h3>Takoserver での実行費</h3>",
    );
    for (const key of ["runner", "state"] as const) {
      const rate = management[key];
      if (!rate) continue;
      const { unit, unitMicros } = rate;
      const label = key === "state" ? "管理データの保存" : "実行時間";
      const stateMonthly = key === "state" && unit === "state-86400000000000-byte-ms";
      const runnerMinute = unit.toLowerCase() === "runner-minute";
      const quantity =
        runnerMinute || unit.toLowerCase() === "minute"
          ? "1分"
          : stateMonthly
            ? "1 GB・30日"
            : `1 ${esc(unit)}`;
      const displayed = stateMonthly ? unitMicros * 30_000 : unitMicros;
      if (!Number.isSafeInteger(displayed)) throw new TypeError("Invalid display price");
      const exactUnit =
        runnerMinute || stateMonthly
          ? `<br><span class="small muted">契約単位 ${esc(unit)}</span>`
          : "";
      parts.push(row(`${label} · ${quantity}あたり${exactUnit}`, money(displayed, currency)));
    }
  }
  if (runtime) {
    parts.push("<h3>Takoserver の稼働費</h3>");
    parts.push(
      '<p class="small muted">計測名は既知の Edge v2 Form の説明です。料金と計測条件は連携先ごとの契約で異なります。各項目の詳細で Form、計測項目、契約単位、単価を確認してください。</p>',
    );
    if (!runtime.length)
      parts.push(
        '<p class="small muted">この注文には従量課金の対象となる稼働項目がありません。</p>',
      );
    let metered = false;
    for (const { offer, members } of matchingRates(runtime, describe)) {
      const formName = edgeFormName(offer.form);
      const title =
        members.length === 1
          ? formName
            ? `<strong>${esc(formName)}</strong>`
            : `<strong>${esc(offer.id)}</strong> · リビジョン ${esc(offer.revision)}`
          : `<strong>${members.length} 件に共通の単価</strong>`;
      parts.push(
        `<p>${title}${formName ? "" : `<br><span class="small muted">Form ${esc(offer.form)}</span>`}</p>`,
      );
      if (formName)
        parts.push(
          `<details class="small muted"><summary>適用先と Form の詳細</summary>Offering ${esc(offer.id)} · リビジョン ${esc(offer.revision)} · Form ${esc(offer.form)}</details>`,
        );
      for (const component of offer.components) {
        const id = esc(component.id);
        if (component.kind === "action") {
          const action = component.action === "create" ? "作成" : "更新";
          parts.push(
            row(
              `${action} 1回${formName ? "" : ` · ${id}`}`,
              decimalPrice(component.price, currency),
            ),
          );
          if (formName)
            parts.push(
              `<details class="small muted"><summary>料金項目の詳細</summary>項目 ${id}</details>`,
            );
        } else {
          metered = true;
          const name = formName && edgeMeterName(offer.form, component.meter);
          const known =
            describe?.(offer, component) ??
            (name && {
              label: name.label,
              unit: edgeQuantity(component.unitQuantity, component.meter, name.unit),
              minimum: undefined,
            });
          parts.push(
            row(
              known
                ? `${esc(known.label)} · ${esc(known.unit)}ごと${known.minimum ? `<br><span class="small muted">${esc(known.minimum)}</span>` : ""}`
                : `${id} · ${esc(component.unitQuantity)}単位ごと<br><span class="small muted">計測項目 ${esc(component.meter)}</span>`,
              decimalPrice(component.unitPrice, currency),
            ),
          );
          if (known)
            parts.push(
              `<details class="small muted"><summary>計測と契約単位の詳細</summary>項目 ${id} · 計測項目 ${esc(component.meter)} · 契約単位 ${esc(component.unitQuantity)}</details>`,
            );
        }
      }
      if (members.length > 1) {
        const refs = members
          .map(({ id, revision }) => `<li>${esc(id)} (${esc(revision)})</li>`)
          .join("");
        parts.push(
          `<p class="small muted">適用先（リビジョン）</p><ul class="rate-refs">${refs}</ul>`,
        );
      }
    }
    if (metered)
      parts.push(
        `<p class="small muted">従量料金は計測区間ごとに${currency === "JPY" ? "円" : "米ドル"}の小数点以下${terms.collectionMode === "threshold-v1" ? "8" : "6"}桁に切り上げます。</p>`,
      );
  }
  return parts.join("");
}
const baseOnlyNotice = (automatic: boolean, raisable = false) =>
  automatic
    ? `<p class="notice">月間上限が基本料と同額のため、従量利用や稼働契約の追加はできません。${raisable ? "契約したあとに、この画面で上限を上げると追加できます。" : "再契約しても上限は変わりません。"}</p>`
    : '<p class="notice">月間上限が基本料と同額のため、従量利用や稼働契約の追加はできません。入金や再契約で上限は変わりません。</p>';

function orderNotice(
  { order, state }: CheckoutStatus,
  session: Extract<AccountPageSession, { audience: "web" }>,
  view: View,
): string | { depositMicros: number } | null {
  if (state === "approved") return "この注文は承認済みです。";
  if (String(state) === "collecting")
    return "基本料の決済を処理中です。支払いの成功を確認してから利用を開始します。";
  if (String(state) === "payment-failed" && view.payment)
    return "基本料の支払いができませんでした。上の「お支払い」で支払うと、利用を開始します。この注文はまだ有効化されていません。";
  if (String(state) === "payment-failed")
    return "基本料の支払いを確認できませんでした。支払い方法を確認してください。この注文はまだ有効化されていません。";
  if (
    view.status.quoteUnavailable ||
    order.services.some((service) => view.status.availableServices?.includes(service) === false)
  )
    return "現在の料金表ではこの見積もりを承認できません。";
  if ("prices" in order.terms)
    return "この旧見積もりは承認できません。現在の単価で新しい見積もりを作成してください。";
  if (state !== "pending")
    return "この見積もりの期限が切れました。必要なら新しい見積もりを作成してください。";
  const { terms, consent } = order;
  const { wallet } = view.status;
  const currency = view.status.consent?.currency ?? wallet?.currency;
  if (
    (currency && terms.currency !== currency) ||
    (terms.currency === "JPY" && terms.monthlyBaseMicros !== wallet?.monthlyBaseMicros) ||
    (terms.collectionMode === "threshold-v1" &&
      (terms.monthlyBaseMicros !== view.status.collection?.monthlyBaseMicros ||
        terms.thresholdMicros !== view.status.collection?.thresholdMicros ||
        terms.cardMinimumMicros !== view.status.collection?.cardMinimumMicros))
  )
    return "通貨または料金の条件が変わりました。現在の条件で見積もりを作り直してください。";
  if (session.paymentMethod?.id !== consent.paymentMethodId)
    return "支払い方法が変わりました。現在の方法で見積もりを作り直してください。";
  if (terms.currency !== "JPY") return null;
  if (!wallet || wallet.suspended || wallet.deficitMicros > 0)
    return "支払い状態を確認するまで新しい申込みを停止しています。契約の終了は引き続きできます。";
  if (wallet.fundedThrough && Date.parse(wallet.fundedThrough) > Date.parse(view.usage.asOf))
    return null;
  const gap = terms.monthlyBaseMicros - wallet.availableMicros;
  if (gap <= 0) return null;
  // Only deposits require whole yen. Keep all usage, holds and balances exact.
  return { depositMicros: Math.ceil(gap / 1_000_000) * 1_000_000 };
}

function orderCard(
  orderStatus: CheckoutStatus,
  session: Extract<AccountPageSession, { audience: "web" }>,
  view: View,
): string {
  const { order, state } = orderStatus;
  const terms = order.terms;
  const runnerOnly =
    terms.collectionMode === "threshold-v1" &&
    "rates" in terms &&
    terms.rates.management &&
    !terms.rates.management.state;
  const labels = order.services
    .map((name) => (name === "management" && runnerOnly ? executionName : serviceNames[name]))
    .join("、");
  const threshold = terms.collectionMode === "threshold-v1";
  const contractContext = threshold
    ? '<p class="small muted">Takosumi のアプリ管理は無料です。この注文はTakoserverでの実行・稼働に関する契約です。別の実行先の利用料金は各提供元から請求されます。</p>'
    : "";
  const cardMinimum = threshold ? terms.cardMinimumMicros : undefined;
  const cardTerms =
    cardMinimum === undefined
      ? ""
      : `<div class="row"><span>カード決済の最低額</span><span>${money(cardMinimum, "USD")}</span></div><p class="small muted">月次締めでは組織の利用額を合算し、1セント未満を切り捨てて翌月へ持ち越しません。両方を解約しても締め日までは再開分を合算します。締め日に契約がなく、残額が ${money(cardMinimum, "USD")} 未満なら運営が負担します。継続する場合は、残額を翌月の基本料とまとめて請求します。月間上限は端数を引く前の金額で判定します。</p>`;
  const prices = `<details class="price-details" open><summary>全ての単価と適用先</summary>${orderPrices(order.terms, order.services, view.rateDescription)}</details>`;
  const allowance = terms.runtimeAllowance;
  const runtimeCap =
    order.services.includes("runtime") && allowance
      ? `<div class="row"><span>アプリ稼働の利用枠</span><span>${decimalPrice(allowance.maximumAmount, allowance.asset)}</span></div><p class="small muted">${allowance.renewal === "monthly-usage-v1" ? (threshold ? "毎月、前の期間までに確定した稼働費の分だけ利用枠を補います。未使用の予約は含みません。基本料と他の利用分を含む月間上限と支払い状況の範囲で利用できます。利用枠の補充自体には追加の請求はありません。" : "毎月、前の期間までに支払った稼働費の分だけ利用枠を補います。未使用の予約は含みません。基本料・管理費を含む月間上限と残高の範囲で利用できます。枠の補充で入金やカード決済は発生しません。") : allowance.asset === "JPY" ? "この利用枠は累計です。月が替わっても自動で補充されません。基本料・管理費を含む月間上限も適用します。" : "この枠は稼働費の累計上限です。月間上限も適用され、利用枠に別の料金は加算されません。"}</p><p class="small muted">精算方式 <code>${esc(allowance.method)}</code></p>`
      : "";
  const notice = orderNotice(orderStatus, session, view);
  const message =
    notice === null
      ? ""
      : typeof notice === "string"
        ? `<p class="notice${state === "approved" || state === "collecting" ? "" : " error"}">${esc(notice)}</p>`
        : `<div class="notice"><strong>基本料の支払いに必要な入金額は ${money(notice.depositMicros, "JPY")} です</strong><p class="small">この契約はまだ有効化されていません。入金だけでは契約は始まりません。入金後にこの見積もりを確認し、承認してください。</p>${session.fundingPath ? `<a class="fund" href="${esc(session.fundingPath)}">入金額を選ぶ</a>` : ""}</div>`;
  const collection = view.status.collection;
  const period = view.usage.period;
  // A second service can start under the same paid period. Do not present
  // its approval as a second base payment. Never carry this promise across
  // the next renewal or rely on an earlier period's closing statement.
  const paidThisPeriod =
    threshold &&
    collection?.state === "current" &&
    !collection.closingPeriod &&
    collection.basePaidMicros === terms.monthlyBaseMicros &&
    view.usage.baseChargeMicros === terms.monthlyBaseMicros &&
    period != null &&
    Date.parse(period.start) <= Date.parse(order.createdAt) &&
    Date.parse(order.expiresAt) <= Date.parse(period.end);
  const confirmationLabel = paidThisPeriod
    ? "この条件で申し込む"
    : threshold
      ? "基本料の支払いに進む"
      : "選んだサービスを有効にする";
  const confirmation =
    notice === null
      ? `<form method="post" action="${esc(view.postUrl)}">${formFields("approve", session.csrfToken, `<input type="hidden" name="orderId" value="${esc(order.id)}"><label><input type="checkbox" name="confirm" value="yes" required>対象サービス、価格、${terms.currency === "JPY" || threshold ? "基本料と請求条件" : "最低月額"}、上限と更新条件${cardMinimum === undefined ? "" : "、カード決済の最低額と月次端数処理"}を確認して申し込みます。</label><button type="submit">${confirmationLabel}</button>`)}</form>`
      : "";
  const meteredLimit =
    (terms.currency === "JPY" || threshold) && "monthlyBaseMicros" in terms
      ? `<div class="row"><span>従量料金の月間上限</span><span>${money(order.consent.maximumMicros - terms.monthlyBaseMicros, terms.currency)}</span></div>${order.consent.maximumMicros === terms.monthlyBaseMicros ? baseOnlyNotice(threshold, view.limitRaiseLater || !!view.limitRaise) : ""}`
      : "";
  const orderTime =
    state === "approved" && order.approvedAt
      ? `承認日時 ${utcTime(order.approvedAt, true)}`
      : `見積もりの有効期限 ${utcTime(order.expiresAt, true)}`;
  const baseRow =
    (terms.currency === "JPY" || threshold) && "monthlyBaseMicros" in terms
      ? `<div class="row"><span>組織共通の月額基本料</span><span>${money(terms.monthlyBaseMicros, terms.currency)} / 月</span></div>`
      : `<div class="row"><span>最低月額</span><span>${money(terms.minimumMicros, terms.currency)}</span></div>`;
  return `<section class="card" aria-labelledby="order-title"><p class="eyebrow">見積もりと承認</p><h2 id="order-title">${esc(labels)}</h2>${message}<p class="small muted">料金のバージョン ${esc(terms.priceVersion)} · ${orderTime}</p>${contractContext}<div class="row"><span>請求通貨・税</span><span>${terms.currency} / 税込み</span></div>${baseRow}<div class="row"><span>同意する月間総額上限</span><span>${money(order.consent.maximumMicros, terms.currency)}</span></div>${meteredLimit}${threshold ? `<div class="row"><span>従量料金の自動精算</span><span>未精算 ${money(terms.thresholdMicros, "USD")} ごと</span></div>` : ""}${cardTerms}${prices}${runtimeCap}<p class="small">支払い方法　${esc(session.paymentMethod?.id === order.consent.paymentMethodId ? session.paymentMethod.label : "登録時の支払い方法（現在の表示なし）")}</p><p class="small muted">${terms.currency === "JPY" ? "最初の契約時と、有料サービスを一つでも継続する毎月の更新時に、基本料を組織の残高から一度だけ引き落とします。実行がない月もかかります。残高不足で更新できない場合は新しい有料処理を停止し、入金後に更新を再試行します。カードからの自動入金はありません。" : threshold ? (paidThisPeriod ? "今期の基本料は支払い済みです。この申込みで基本料は追加されません。" : "初回は基本料の支払いが成功してから利用を開始します。") + "継続中は組織共通の基本料を毎月一度支払い、使った分を加えます。支払い済みの利用分は月次の支払いから差し引きます。支払い失敗や追加確認が必要な場合は新しい有料処理を停止します。" : "管理と稼働の最低月額は組織で共通です。"}上限を超える新しい利用は受け付けません。</p>${confirmation}</section>`;
}
function cancelCards(
  view: View,
  session: Extract<AccountPageSession, { audience: "web" }>,
): string {
  return (["management", "runtime"] as const)
    .filter((name) => view.status.active[name])
    .map((name) => {
      const other = name === "management" ? "runtime" : "management";
      const impact =
        name === "management"
          ? view.status.collection
            ? view.status.activeRunnerOnly
              ? "Takoserver での実行を終了します。配備済みのアプリは停止しません。Takosumi のアプリ管理は無料で続けられます。別の実行先を利用する場合は、その提供元の契約と料金が適用されます。"
              : "Takoserver での実行サービスを終了します。Takosumi のアプリ管理は無料で続けられます。Takoserver 上のアプリとデータは残ります。"
            : "Takosumi の管理機能を終了します。Takoserver 上のアプリとデータは残ります。"
          : `稼働契約を終了するとアプリの配信も停止します。契約し直せば、残っているアプリを再開できます。${
              view.dataKeptDays
                ? `保存したデータは、終了から少なくとも${view.dataKeptDays}日間残します。その後は削除し、元に戻せません。必要なデータは先に取り出してください。`
                : "データの取り出しや削除は別の操作です。"
            }`;
      const kept =
        name === "runtime" && view.dataKeptDays
          ? "接続は解除しません。"
          : "接続解除やデータ削除は行いません。";
      const remaining = view.status.active[other]
        ? `終了後も ${activeServiceName(view.status, other)} は利用中です。`
        : view.status.wallet || view.status.consent?.collectionMode === "threshold-v1"
          ? "両方の有料サービスが終了すると、次の期間から月額基本料はかかりません。"
          : "両方の有料サービスが終了すると、その後の期間の最低額は発生しません。";
      return `<section class="card" aria-labelledby="cancel-${name}"><h3 id="cancel-${name}">${activeServiceName(view.status, name)}を終了</h3><div class="warning"><p>${impact}</p><p><strong>${remaining}</strong></p><p class="small">${kept}停止までの利用は後から確定する場合があります。</p></div><form method="post" action="${esc(view.postUrl)}">${formFields("cancel", session.csrfToken, `<input type="hidden" name="service" value="${name}"><input type="hidden" name="requestId" value="${randomKey()}"><label><input type="checkbox" name="confirm" value="yes" required>このサービスだけを終了することを確認しました。</label><button class="danger" type="submit">${activeServiceName(view.status, name)}を終了する</button>`)}</form></section>`;
    })
    .join("");
}

function limitRaiseCard(view: View, csrf: string): string {
  const range = view.limitRaise;
  const current = view.status.consent?.maximumMicros;
  if (range === undefined || current === undefined) return "";
  const state = view.status.collection?.state;
  const body =
    range && range.minimumMicros <= range.maximumMicros
      ? `<p id="limit-help">今の月間上限は ${money(current, "USD")} です。${money(range.minimumMicros, "USD")} から ${money(range.maximumMicros, "USD")} まで、セント単位で入力できます。アプリは動かしたまま変更できます。</p><form method="post">${formFields("raise-limit", csrf, '<label for="limit">新しい月間上限（USD）</label><input id="limit" name="maximum" type="text" inputmode="decimal" autocomplete="off" required aria-describedby="limit-help">')}<button type="submit">確認へ進む</button></form>`
      : `<p>${
          range
            ? `今の月間上限 ${money(current, "USD")} は、設定できる最大の額です。`
            : state === "failed" || state === "action-required"
              ? "支払いが済むと変更できます。"
              : state === "pending" || state === "due"
                ? "支払いの確認が終わると変更できます。"
                : "今は変更できません。時間をおいて、この画面をもう一度開いてください。"
        }</p>`;
  return `<section class="card" aria-labelledby="limit-title"><h2 id="limit-title">月間上限を上げる</h2>${body}</section>`;
}
function limitReviewPage(
  pageUrl: string,
  csrf: string,
  review: { id: string; previousMaximumMicros: number },
  maximumMicros: number,
): Response {
  const next = money(maximumMicros, "USD");
  const fields = `<input type="hidden" name="maximumMicros" value="${maximumMicros}"><input type="hidden" name="review" value="${esc(review.id)}">`;
  return html(
    "月間上限の確認",
    `<section class="card" aria-labelledby="limit-title"><h1 id="limit-title">月間上限を上げる</h1><div class="row"><span>今の月間上限</span><span>${money(review.previousMaximumMicros, "USD")}</span></div><div class="row"><span>新しい月間上限</span><span>${next}</span></div><p>基本料と利用料の合計の上限です。今期から毎月使います。上限を変えるだけでは請求されません。</p><p>上限で止まっていたアプリは、自動でまた動きます。「${serviceNames.runtime}」を契約している間は、上限を下げられません。</p><form method="post">${formFields("confirm-limit", csrf, fields)}<button type="submit">月間上限を ${next} に上げる</button></form><p class="small muted">この確認は5分間使えます。<a href="${esc(pageUrl)}">変更しないで戻る</a></p></section>`,
  );
}

function accountOverviewCard(
  view: View,
  session: AccountPageSession,
  web: boolean,
  signup: boolean,
): string {
  const { status } = view;
  const webSession = session.audience === "web" && web ? session : undefined;
  const paymentPath = webSession?.paymentMethodPath;
  const canSignup =
    web && signup && !status.quoteUnavailable && status.availableServices?.length !== 0;
  const thresholdTerms =
    !view.order &&
    status.consent?.currency === "USD" &&
    status.consent.collectionMode === "threshold-v1"
      ? status.consent
      : !view.order &&
          status.rateCard?.currency === "USD" &&
          status.rateCard.collectionMode === "threshold-v1"
        ? status.rateCard
        : !view.order
          ? status.collection
          : undefined;
  const hasAgreement =
    !!status.consent || (!!status.collection && status.collection.state !== "unstarted");
  const activeThreshold =
    !!thresholdTerms &&
    view.usage.collectionMode === "threshold-v1" &&
    (status.active.management || status.active.runtime);
  const serviceRows = (["management", "runtime"] as const)
    .map((name) => {
      const state = status.active[name]
        ? "利用中"
        : hasAgreement
          ? "停止中"
          : status.availableServices?.includes(name)
            ? "申込可能"
            : "未契約";
      const cancel =
        webSession && status.active[name]
          ? `<br><a class="small" href="#cancel-${name}">契約を終了</a>`
          : "";
      return `<div class="row"><span>${activeServiceName(status, name)}</span><span><span class="pill ${status.active[name] ? "" : "off"}">${state}</span>${cancel}</span></div>`;
    })
    .join("");
  const cap = view.order?.order.consent.maximumMicros ?? status.consent?.maximumMicros;
  const capRow =
    !activeThreshold && cap !== undefined
      ? `<div class="row"><span>月間総額上限</span><span>${money(cap, status.consent?.currency ?? view.order?.order.terms.currency ?? "USD")}</span></div>`
      : !activeThreshold && signup && thresholdTerms
        ? '<div class="row"><span>月間総額上限</span><span>見積もり時に設定</span></div>'
        : "";
  const baseRows =
    thresholdTerms && !activeThreshold
      ? `<div class="row"><span>${status.active.management || status.active.runtime ? "組織共通の月額基本料" : hasAgreement ? "契約時の月額基本料" : "月額基本料"}</span><span>${money(thresholdTerms.monthlyBaseMicros, "USD")} / 月</span></div><div class="row"><span>従量料金の自動精算</span><span>未精算 ${money(thresholdTerms.thresholdMicros, "USD")} ごと</span></div>${capRow}`
      : capRow;
  const cardMinimum = thresholdTerms?.cardMinimumMicros;
  const cardTerms =
    cardMinimum === undefined
      ? ""
      : activeThreshold
        ? `<details class="billing-terms"><summary>カード決済と端数処理</summary><p class="small muted">カード決済の最低額は ${money(cardMinimum, "USD")} です。月次締めでは組織の利用額を合算し、1セント未満を切り捨てて翌月へ持ち越しません。契約終了後も残額を確認し、最低額未満なら運営が負担します。</p></details>`
        : `<div class="row"><span>カード決済の最低額</span><span>${money(cardMinimum, "USD")}</span></div><p class="small muted">月次締めでは組織の利用額を合算し、1セント未満を切り捨てて翌月へ持ち越しません。契約終了後も残額を確認し、最低額未満なら運営が負担します。</p>`;
  const method =
    session.audience !== "web"
      ? "Webで確認"
      : view.paymentMethodAvailable && session.paymentMethod
        ? `利用可能 · ${esc(session.paymentMethod.label)}`
        : view.payment?.offers.some(
              ({ review }) => review.paymentMethodId !== review.priorPaymentMethodId,
            )
          ? '<a href="#payment-action">新しいカードは、まだ使っていません</a>'
          : view.payment &&
              session.paymentMethod &&
              (status.collection?.state === "pending" || status.collection?.state === "due")
            ? "支払いの確認が終わると変更できます"
            : status.consent || view.order
              ? "確認が必要"
              : "未登録";
  const collectionState = status.collection?.state;
  const needsPaymentAction = collectionState === "failed" || collectionState === "action-required";
  const canOpenPaymentSettings =
    !!paymentPath && collectionState !== "pending" && collectionState !== "due";
  const methodValue =
    activeThreshold && webSession && canOpenPaymentSettings && !needsPaymentAction
      ? `<a href="${esc(paymentPath)}">支払い方法を確認・変更</a><br><small>${method}</small>`
      : method;
  const billingSummary =
    activeThreshold && thresholdTerms
      ? (() => {
          const stateLabel = {
            unstarted: "未契約",
            current: "利用中",
            pending: "決済中",
            failed: "支払い失敗",
            "action-required": "追加確認が必要",
            due: "精算待ち",
          } as const;
          const periodEnd = view.usage.period?.end;
          const nextCollection = `未精算分が ${money(thresholdTerms.thresholdMicros, "USD")} に達したとき、または請求期間の終了時に自動精算します。${periodEnd ? `次回更新 ${utcTime(periodEnd)}` : ""}`;
          const base = view.usage.baseChargeMicros ?? thresholdTerms.monthlyBaseMicros;
          const used = wholeCents(base + view.usage.usageMicros);
          const capDetails =
            cap === undefined
              ? ""
              : `<div class="row"><span>予約分を引いた残り</span><span>${remainingDollars(cap, view.usage.projectedMicros, view.usage.projectedSubmicros)}</span></div>`;
          const capSummary =
            cap === undefined
              ? ""
              : `<div class="row"><span>月間総額上限</span><span>${money(cap, "USD")}${view.limitRaise && view.limitRaise.minimumMicros <= view.limitRaise.maximumMicros ? '<br><a class="small" href="#limit-title">上限を上げる</a>' : ""}</span></div><div class="row"><span>上限までの残り</span><span>${wholeCents(Math.max(0, cap - view.usage.projectedMicros - (view.usage.projectedSubmicros ? 1 : 0)))}</span></div>`;
          const paymentState = status.collection
            ? stateLabel[status.collection.state]
            : "利用状況を確認中";
          const pending =
            status.collection && usdUnits(status.collection.pendingAmount) > 0n
              ? ` · 決済中 ${usdText(status.collection.pendingAmount)}`
              : "";
          return `<section class="billing-summary" aria-labelledby="billing-summary-title"><h3 id="billing-summary-title">今期のご利用額</h3><p class="amount">${used}</p><p class="small muted">基本料と確定した利用分の合計です。予約中の料金は、使った分だけ加算されます。</p>${capSummary}<details class="billing-terms"><summary>金額の内訳</summary><div class="row"><span>組織共通の月額基本料</span><span>${exactDollars(base)} / 月</span></div><div class="row"><span>実測した従量利用</span><span>${exactDollars(view.usage.usageMicros, view.usage.usageSubmicros)}</span></div><div class="row"><span>予約中</span><span>${exactDollars(view.usage.reservedMicros, view.usage.reservedSubmicros)}</span></div><div class="row"><span>上限計算用合計（予約分を含む）</span><span>${exactDollars(view.usage.projectedMicros, view.usage.projectedSubmicros)}</span></div>${capDetails}</details><div class="summary-status"><strong>${paymentState}${pending}</strong><p>${nextCollection}</p><p class="small muted">集計時点 ${utcTime(view.usage.asOf)}</p></div></section>`;
        })()
      : "";
  const pending = view.order?.state;
  const refreshPath = view.order
    ? `${view.postUrl}?order=${encodeURIComponent(view.order.order.id)}`
    : view.postUrl;
  const next = !webSession
    ? '<p class="small muted">契約の変更は購入権限のあるWebセッションで行えます。</p>'
    : pending === "pending"
      ? '<a class="fund" href="#order-title">見積もりと上限を確認する</a>'
      : pending === "collecting"
        ? `<p class="small muted">基本料の支払いを確認しています。成功するまで有料サービスは開始しません。<a href="${esc(refreshPath)}">支払い状況を更新</a></p>`
        : pending === "payment-failed" && !view.payment
          ? paymentPath
            ? `<a class="fund" href="${esc(paymentPath)}">支払い方法を確認する</a>`
            : '<p class="small muted">支払い方法を確認し、アカウント管理者に連絡してください。</p>'
          : pending === "expired"
            ? signup
              ? '<a class="fund" href="#signup-title">新しい見積もりを作成する</a>'
              : '<p class="small muted">期限切れの見積もりです。サービスを再開するには新しい見積もりを作成してください。</p>'
            : pending === "approved"
              ? '<a class="fund" href="#usage-title">利用状況を確認する</a>'
              : status.collection?.state === "failed" ||
                  status.collection?.state === "action-required"
                ? paymentPath || view.payment
                  ? '<a class="fund" href="#payment-action">支払いを確認する</a>'
                  : '<p class="small muted">支払い状況を確認し、アカウント管理者に連絡してください。</p>'
                : status.collection?.state === "pending" || status.collection?.state === "due"
                  ? `<p class="small muted">支払いを確認中です。決済結果が確定するまで新しい申込みは受け付けません。<a href="${esc(refreshPath)}">支払い状況を更新</a></p>`
                  : status.wallet?.suspended || view.usage.blocked
                    ? `<p class="notice error">${unpaidNotice(view.status)}</p>`
                    : signup && (status.quoteUnavailable || status.availableServices?.length === 0)
                      ? '<p class="notice">現在、新たに申し込めるサービスはありません。利用状況や明細の確認、契約の終了は引き続き行えます。</p>'
                      : canSignup && (!webSession.paymentMethod || !view.paymentMethodAvailable)
                        ? paymentPath
                          ? `<a class="fund" href="${esc(paymentPath)}">支払い方法を登録する</a>`
                          : '<p class="small muted">支払い方法が必要です。アカウント管理者に確認してください。</p>'
                        : canSignup
                          ? '<a class="fund" href="#signup-title">サービスと月間上限を選ぶ</a>'
                          : '<a href="#usage-title">利用状況を見る</a> · <a href="#collection-title">支払い状況を見る</a>';
  const thresholdNote = thresholdTerms
    ? `<details class="billing-terms"><summary>契約内容と請求先</summary><p class="small muted">Takosumi のアプリ管理は無料です。このページはTakoserverでの実行・稼働に関する請求を表示します。実行先とアプリの配備先は別々に選べます。別の実行先の利用料金は各提供元から請求されます。基本料は選んだTakoserverサービス全体で組織あたり月に一度です。</p></details>`
    : "";
  const rateDetails =
    canSignup && status.rateCard && status.availableServices?.length
      ? `<details class="price-details"><summary>全ての単価と適用先を確認</summary><p class="small muted">料金バージョン ${esc(status.rateCard.priceVersion)} · 税込み</p>${orderPrices(status.rateCard, status.availableServices, view.rateDescription)}</details>`
      : "";
  const methodRow = webSession
    ? `<div class="row"><span>支払い方法</span><span>${methodValue}</span></div>`
    : "";
  const nextStep =
    canSignup && webSession?.paymentMethod && view.paymentMethodAvailable
      ? ""
      : `<p class="small">次の手順</p>${next}`;
  return `<section class="card hero" aria-labelledby="account-overview-title"><p class="eyebrow">契約と支払い</p><h2 id="account-overview-title">サービスの状態</h2>${billingSummary}${serviceRows}${methodRow}${baseRows}${cardTerms}${thresholdNote}${nextStep}${rateDetails}</section>`;
}

function render(
  view: View,
  session: AccountPageSession,
  notice?: string,
  problem?: string,
  refreshCount?: number,
): Response {
  const processing =
    view.status.collection?.state !== "failed" &&
    view.status.collection?.state !== "action-required" &&
    view.order?.state !== "payment-failed" &&
    !view.status.wallet?.suspended &&
    (view.order?.state === "collecting" || view.status.collection?.state === "pending");
  const latest = view.status.collection?.recent[0];
  // The page after a payment says how it ended.
  if (view.payment && refreshCount && !processing && latest?.status === "paid")
    notice = `${usdText(latest.amount)} の支払いが済みました（${collectionKinds[latest.kind]}）。`;
  const banner = problem
    ? `<div class="notice error" role="alert">${esc(problem)}</div>`
    : notice
      ? `<div class="notice" role="status">${esc(notice)}</div>`
      : "";
  const web = session.audience === "web" && view.canManage;
  // A returning payer should see the order or the next choice before
  // the billing history. Orders still require review of every rate.
  const order =
    web && view.order
      ? orderCard(
          view.order,
          view.paymentMethodAvailable ? session : { ...session, paymentMethod: null },
          view,
        )
      : "";
  const signup =
    (!view.order || view.order.state === "expired") &&
    !view.status.active.management &&
    !view.status.active.runtime &&
    !view.usage.blocked &&
    !view.status.wallet?.suspended;
  const purchase = web
    ? `<div class="grid">${quoteForm(view, session)}${cancelCards(view, session)}</div>`
    : "";
  const sandbox = view.sandbox
    ? '<p class="notice" role="status">テスト環境です。決済はシミュレーションで、実際の請求は発生しません。</p>'
    : "";
  const heading = `${sandbox}<p class="eyebrow">組織の請求と利用</p><h1>${esc(session.organizationLabel)}</h1>`;
  const blocked = view.usage.blocked
    ? processing
      ? '<div class="notice" role="status">決済結果を確認中です。確認が終わるまで新しい申込みは受け付けません。</div>'
      : `<div class="notice error" role="alert">${unpaidNotice(view.status)}</div>`
    : "";
  const overview = accountOverviewCard(view, session, web, signup);
  const limit = session.audience === "web" ? limitRaiseCard(view, session.csrfToken) : "";
  const thresholdSubscriber =
    !view.order &&
    view.usage.collectionMode === "threshold-v1" &&
    (view.status.active.management || view.status.active.runtime);
  const needsPaymentAction =
    view.status.collection?.state === "failed" ||
    view.status.collection?.state === "action-required";
  const paymentMethodLink =
    (web && paymentCard(view, session)) ||
    (web && (!thresholdSubscriber || needsPaymentAction) ? paymentLink(view, session) : "");
  const refreshUrl =
    refreshCount !== undefined && refreshCount < 6 && processing
      ? (() => {
          const target = new URL(view.postUrl);
          if (view.order) target.searchParams.set("order", view.order.order.id);
          target.searchParams.set("refresh", String(refreshCount + 1));
          return target.toString();
        })()
      : undefined;
  return html(
    "アカウント",
    `${heading}${banner}${blocked}${overview}${paymentMethodLink}${limit}${order}${signup ? purchase : ""}${walletCard(view, session)}${usageCard(view, thresholdSubscriber)}${view.status.collection ? collectionCard(view.status.collection, web && !!view.payment, !view.status.active.management && !view.status.active.runtime) : ""}${signup ? "" : purchase}${walletHistoryCard(view.usage)}${thresholdStatementCard(view)}`,
    200,
    undefined,
    refreshUrl,
  );
}

async function paymentOffers(
  change: PaymentChange,
  browser: Request,
  methods: (string | null)[],
): Promise<NonNullable<View["payment"]>> {
  if (!methods.length) return { offers: [] };
  try {
    const answers = await Promise.all(methods.map((id) => change.review(browser, id)));
    const reviews = answers.filter((review) => review !== null);
    if (!reviews.length) return { offers: [] };
    const cards = await change.cards(browser);
    const label = (id: string) =>
      cards.find((card) => card.id === id)?.label ?? "現在使えないカード";
    const offers = await Promise.all(
      reviews.map(async (review) => {
        const bytes = new TextEncoder().encode(`account-payment-v1.${canonical(review)}`);
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
        return {
          id: Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(""),
          review,
          card: label(review.paymentMethodId),
          priorCard: label(review.priorPaymentMethodId),
        };
      }),
    );
    return { offers };
  } catch {
    // A Host that does not answer offers nothing, and the page says so.
    return { offers: [], unanswered: true };
  }
}

/** Server-rendered, JavaScript-free account page backed only by public account API calls. */
export function createAccountPage(
  options: AccountPageOptions,
): (request: Request) => Promise<Response> {
  const page = new URL(options.pageUrl),
    apiBase = new URL(options.apiBaseUrl);
  if (
    (page.protocol !== "https:" &&
      !(
        page.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(page.hostname)
      )) ||
    page.username ||
    page.password ||
    page.search ||
    page.hash
  )
    throw new TypeError("Invalid account page URL");
  if (
    (apiBase.protocol !== "https:" &&
      !(
        apiBase.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(apiBase.hostname)
      )) ||
    apiBase.username ||
    apiBase.password ||
    apiBase.search ||
    apiBase.hash
  )
    throw new TypeError("Invalid account API URL");
  async function call(
    browser: Request,
    path: string,
    method = "GET",
    value?: unknown,
    key?: string,
    token?: string,
  ): Promise<Response> {
    const headers = new Headers({
      Origin: page.origin,
      ...(value === undefined
        ? {}
        : { "Content-Type": "application/json", "X-CSRF-Token": token ?? "" }),
      ...(key ? { "Idempotency-Key": key } : {}),
    });
    return options.apiFetch(
      new Request(apiUrl(apiBase, path), {
        method,
        headers,
        ...(value === undefined ? {} : { body: JSON.stringify(value) }),
      }),
      browser,
    );
  }
  async function load(
    browser: Request,
    session: AccountPageSession,
    orderId: string | null,
    statementRequest: { startMs: number; after: number } | null,
  ): Promise<View> {
    const [statusResponse, usageResponse, contextResponse] = await Promise.all([
      call(browser, "/status"),
      call(browser, "/usage"),
      session.audience === "web" ? call(browser, "/checkout-context") : Promise.resolve(null),
    ]);
    if (
      !statusResponse.ok ||
      !usageResponse.ok ||
      (contextResponse && !contextResponse.ok && contextResponse.status !== 403)
    )
      throw new TypeError("Account API unavailable");
    const [status, usage] = await Promise.all([json(statusResponse), json(usageResponse)]);
    if (!validStatus(status) || !validUsage(usage)) throw new TypeError("Invalid account data");
    // The operator's active catalog can have a new setup path while
    // the payer keeps an older approved contract. Use the verified
    // account profile for navigation, history, replay and cancellation.
    const currency = status.consent?.currency ?? status.wallet?.currency ?? usage.currency;
    const threshold =
      status.consent?.currency === "USD" && status.consent.collectionMode === "threshold-v1";
    const units = (micros: number, submicros = 0) => BigInt(micros) * 100n + BigInt(submicros);
    if (threshold) {
      const closing = status.collection?.closingPeriod;
      if (
        closing &&
        (!usage.period ||
          closing.end > usage.period.start ||
          usage.projectedMicros !== 0 ||
          usage.projectedSubmicros ||
          usage.baseChargeMicros !== 0)
      )
        throw new TypeError("Inconsistent billing period");
      const service = Object.values(usage.byService);
      const sum = (field: "usage" | "reserved") =>
        service.reduce(
          (total, row) => total + units(row[`${field}Micros`], row[`${field}Submicros`]),
          0n,
        );
      if (
        usage.collectionMode !== "threshold-v1" ||
        usage.baseChargeMicros === undefined ||
        sum("usage") !== units(usage.usageMicros, usage.usageSubmicros) ||
        sum("reserved") !== units(usage.reservedMicros, usage.reservedSubmicros) ||
        units(usage.projectedMicros, usage.projectedSubmicros) !==
          units(usage.baseChargeMicros) +
            units(usage.usageMicros, usage.usageSubmicros) +
            units(usage.reservedMicros, usage.reservedSubmicros) ||
        Object.values(usage.byApp).reduce(
          (total, row) => total + units(row.usageMicros, row.usageSubmicros),
          0n,
        ) > units(usage.usageMicros, usage.usageSubmicros) ||
        Object.values(usage.byApp).reduce(
          (total, row) => total + units(row.reservedMicros, row.reservedSubmicros),
          0n,
        ) > units(usage.reservedMicros, usage.reservedSubmicros)
      )
        throw new TypeError("Inconsistent threshold usage");
    } else if (
      usage.collectionMode === "threshold-v1" ||
      (status.collection && usage.currency === "JPY")
    )
      throw new TypeError("Inconsistent usage mode");
    if (
      (status.wallet && usage.currency !== "JPY") ||
      (status.consent?.currency === "JPY" &&
        (usage.currency !== "JPY" || usage.baseChargeMicros === undefined)) ||
      (currency === "JPY" &&
        usage.baseChargeMicros !== undefined &&
        (!Number.isSafeInteger(usage.baseChargeMicros + usage.usageMicros + usage.reservedMicros) ||
          usage.projectedMicros !==
            usage.baseChargeMicros + usage.usageMicros + usage.reservedMicros)) ||
      (currency === "USD" && usage.currency === "JPY")
    )
      throw new TypeError("Inconsistent account currency or projection");
    const context = contextResponse?.ok ? await json(contextResponse) : null;
    if (contextResponse?.ok && !validContext(context))
      throw new TypeError("Invalid checkout context");
    const purchase = validContext(context) ? context : null;
    const selected = orderId ?? purchase?.pendingOrderId;
    let order: CheckoutStatus | null = null;
    if (session.audience === "web" && purchase && selected) {
      const response = await call(browser, `/orders/${selected}`);
      if (response.status === 404) throw new RangeError("Order not found");
      if (!response.ok) throw new TypeError("Order unavailable");
      const decoded = await json(response);
      if (!validOrder(decoded) || decoded.order.id !== selected)
        throw new TypeError("Invalid order data");
      order = decoded;
    }
    let statementPage: View["statementPage"] = null;
    if (statementRequest) {
      const statement = usage.thresholdStatements?.find(
        (item) => Date.parse(item.start) === statementRequest.startMs,
      );
      if (!statement || statementRequest.after > statement.paymentCount)
        throw new RangeError("Statement not found");
      const response = await call(
        browser,
        `/statements/${statementRequest.startMs}/${statementRequest.after}`,
      );
      if (response.status === 404) throw new RangeError("Statement not found");
      if (!response.ok) throw new TypeError("Statement unavailable");
      const decoded = await json(response);
      if (!validStatementPage(decoded, statement, statementRequest.after))
        throw new TypeError("Invalid statement data");
      statementPage = decoded;
    }
    const consent = status.consent;
    const paymentMethodAvailable =
      session.audience === "web" &&
      !!session.paymentMethod &&
      !!purchase &&
      !purchase.paymentMethodUnavailable &&
      (consent
        ? purchase.paymentMethodId === session.paymentMethod.id
        : purchase.paymentMethodId === null);
    const payment =
      options.paymentChange &&
      session.audience === "web" &&
      purchase &&
      !statementRequest &&
      consent?.collectionMode === "threshold-v1"
        ? await paymentOffers(options.paymentChange, browser, [
            ...(status.collection?.state === "failed" ? [null] : []),
            // A registered card that the agreement does not use.
            ...(session.paymentMethod && !paymentMethodAvailable ? [session.paymentMethod.id] : []),
          ])
        : undefined;
    // A Host without this change, or one that does not answer, offers none.
    const limitRaise =
      options.limitRaise &&
      purchase &&
      !statementRequest &&
      consent?.collectionMode === "threshold-v1" &&
      (status.active.management || status.active.runtime)
        ? await options.limitRaise
            .range(browser, {
              maximumMicros: consent.maximumMicros,
              monthlyBaseMicros: consent.monthlyBaseMicros,
              runtime: status.active.runtime,
            })
            .catch(() => null)
        : undefined;
    const limitRaiseLater =
      options.limitRaise &&
      purchase &&
      (!consent || consent.collectionMode === "threshold-v1") &&
      !status.active.management &&
      !status.active.runtime;
    return {
      ...(limitRaise === undefined ? {} : { limitRaise }),
      ...(limitRaiseLater ? { limitRaiseLater } : {}),
      ...(payment === undefined ? {} : { payment }),
      // GET accepts a review cursor or order ID, while POST must never inherit either.
      postUrl: page.href,
      sandbox: options.paymentSandbox === true,
      usageLabel: options.usageLabel,
      rateDescription: options.rateDescription,
      dataKeptDays: options.dataKeptDays,
      status,
      usage,
      order,
      statementPage,
      canManage: purchase !== null,
      paymentMethodAvailable,
    };
  }
  async function changePayment(
    request: Request,
    session: Extract<AccountPageSession, { audience: "web" }>,
    fields: URLSearchParams,
  ): Promise<Response> {
    const approved = one(fields, "review");
    if ([...fields.keys()].length !== 3 || !approved || !/^[0-9a-f]{64}$/.test(approved))
      return error("フォームを確認してください。", 400);
    const change = options.paymentChange;
    if (!change) return error("この操作は使用できません。", 400);
    const paying = one(fields, "action") === "pay";
    // The form names what the person saw. Only the same offer, made again now, is applied.
    const offered = (view: View) =>
      view.payment?.offers.find(
        ({ id, review }) => constantEqual(id, approved) && paying === (review.charge !== null),
      );
    let view = await load(request, session, null, null);
    if (!view.canManage) return error("この操作の権限を確認できません。", 403);
    const started = () => {
      const target = new URL(page.toString());
      target.searchParams.set("refresh", "1");
      return redirect(target);
    };
    const changed = (label = "") =>
      render(
        view,
        session,
        `今後の支払いに ${label} を使います。この変更による引き落としはありません。`,
      );
    const offer = offered(view);
    if (!offer) {
      // Sent twice, or the state has changed. Nothing is approved here.
      if (paying && view.status.collection?.state !== "failed") return started();
      if (!paying && view.paymentMethodAvailable) return changed(session.paymentMethod?.label);
      const reason = view.payment?.unanswered
        ? "今は支払いの手続きを確認できません。"
        : "前の画面から状態が変わりました。";
      return render(
        view,
        session,
        undefined,
        `${reason}この操作では${paying ? "支払って" : "カードを変更して"}いません。今の状態を確認してください。`,
      );
    }
    const applied = await change.apply(request, offer.review).then(
      () => true,
      () => false,
    );
    if (applied && paying) return started();
    try {
      view = await load(request, session, null, null);
    } catch {
      return error("操作の結果を確認できません。アカウントの画面を開き直してください。", 503);
    }
    if (applied) return changed(offer.card);
    // The answer was lost, or the state changed at the last moment. Only what
    // is stored now can tell, and the same approval never counts twice.
    if (!offered(view) && !view.payment?.unanswered) {
      if (paying && view.status.collection?.state !== "failed") return started();
      if (!paying && view.paymentMethodAvailable) return changed(offer.card);
    }
    return render(
      view,
      session,
      undefined,
      `${paying ? "支払いを始められた" : "カードを変更できた"}か、まだ確認できません。少し待ってから、この画面を開き直してください。${paying ? "同じボタンをもう一度押しても、二重には支払いません。" : ""}`,
    );
  }
  async function raiseLimit(
    request: Request,
    session: Extract<AccountPageSession, { audience: "web" }>,
    fields: URLSearchParams,
  ): Promise<Response> {
    const confirming = one(fields, "action") === "confirm-limit";
    const names = confirming ? ["maximumMicros", "review"] : ["maximum"];
    if (
      [...fields.keys()].length !== names.length + 2 ||
      names.some((name) => one(fields, name) === null)
    )
      return error("フォームを確認してください。", 400);
    const raise = options.limitRaise;
    if (!raise) return error("この操作は使用できません。", 400);
    if (!confirming) {
      const view = await load(request, session, null, null);
      const range = view.limitRaise;
      if (!range || range.minimumMicros > range.maximumMicros)
        return render(view, session, undefined, "今は月間上限を変更できません。");
      const amount = amountMicros(one(fields, "maximum")?.trim() ?? "", "USD");
      if (
        amount === null ||
        amount % 10_000 !== 0 ||
        amount < range.minimumMicros ||
        amount > range.maximumMicros
      )
        return render(
          view,
          session,
          undefined,
          `新しい月間上限は ${money(range.minimumMicros, "USD")} から ${money(range.maximumMicros, "USD")} まで、セント単位で入力してください。`,
        );
      const review = await raise.review(request, amount);
      if (!review)
        return render(
          await load(request, session, null, null),
          session,
          undefined,
          "状態が変わったため、月間上限を変更できません。利用状況を確認してください。",
        );
      return limitReviewPage(page.href, session.csrfToken, review, amount);
    }
    const maximum = Number(one(fields, "maximumMicros"));
    const id = one(fields, "review");
    if (!positiveCent(maximum) || !safeId(id)) return error("確認画面を開き直してください。", 400);
    // The answer can be lost after a successful change, and a reload sends the
    // form again. Only the limit that is stored now tells what happened.
    const applied = await raise.apply(request, id, maximum).catch(() => null);
    const view = await load(request, session, null, null);
    if (applied || view.status.consent?.maximumMicros === maximum)
      return render(
        view,
        session,
        `月間上限を ${money(maximum, "USD")} に上げました。上限で止まっていたアプリは、自動でまた動きます。`,
      );
    return render(
      view,
      session,
      undefined,
      applied === false
        ? `変更していません。今の月間上限は ${money(view.status.consent?.maximumMicros ?? 0, "USD")} です。確認の期限が切れたか、状態が変わりました。もう一度入力してください。`
        : "月間上限を変更できたか、まだ確認できません。少し待ってから、この画面で月間上限を確認してください。",
    );
  }
  return async (request) => {
    const url = new URL(request.url);
    if (
      url.origin !== page.origin ||
      url.pathname !== page.pathname ||
      (request.headers.has("Host") && request.headers.get("Host") !== page.host)
    )
      return error("ページを開けません。", 404);
    if (request.method !== "GET" && request.method !== "POST")
      return error("この操作は使用できません。", 405);
    let session: AccountPageSession | null;
    try {
      session = await options.authenticate(request);
    } catch {
      return error("認証を確認できません。", 503);
    }
    if (!session) {
      if (!options.onUnauthenticated) return error("ログインが必要です。", 401);
      try {
        const response = await options.onUnauthenticated(request);
        const h = new Headers(response.headers);
        h.set("Cache-Control", "no-store, private");
        h.set("Referrer-Policy", "no-referrer");
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: h,
        });
      } catch {
        return error("ログインを開始できません。", 503);
      }
    }
    if (session.audience !== "web" && session.audience !== "mobile-read")
      return error("この画面はブラウザー専用です。", 403);
    if (!validSession(session)) return error("認証を確認できません。", 503);
    if (request.method === "GET") {
      if (
        [...url.searchParams.keys()].some(
          (key) => !["order", "statement", "after", "refresh"].includes(key),
        ) ||
        ["order", "statement", "after", "refresh"].some(
          (key) => url.searchParams.getAll(key).length > 1,
        )
      )
        return error("表示内容を確認できません。", 400);
      const order = url.searchParams.get("order");
      if (order !== null && !safeId(order)) return error("注文を確認できません。", 400);
      const statement = url.searchParams.get("statement");
      const after = url.searchParams.get("after");
      const refresh = url.searchParams.get("refresh");
      if (
        (statement === null) !== (after === null) ||
        (statement !== null && order !== null) ||
        (refresh !== null && (statement !== null || !/^[1-6]$/.test(refresh))) ||
        (statement !== null &&
          (!/^(?:0|[1-9][0-9]*)$/.test(statement) ||
            !/^(?:0|[1-9][0-9]*)$/.test(after ?? "") ||
            !Number.isSafeInteger(Number(statement)) ||
            !Number.isSafeInteger(Number(after))))
      )
        return error("明細を確認できません。", 400);
      try {
        return render(
          await load(
            request,
            session,
            order,
            statement === null ? null : { startMs: Number(statement), after: Number(after) },
          ),
          session,
          undefined,
          undefined,
          statement === null ? Number(refresh ?? 0) : undefined,
        );
      } catch (reason) {
        return reason instanceof RangeError
          ? error("この注文または明細は見つかりません。", 404)
          : error("現在の利用状況を確認できません。", 503);
      }
    }
    if (session.audience !== "web") return error("この画面から購入や変更はできません。", 403);
    if (
      request.headers.get("Origin") !== page.origin ||
      (request.headers.get("Sec-Fetch-Site") &&
        request.headers.get("Sec-Fetch-Site") !== "same-origin") ||
      url.search
    )
      return error("確認画面を開き直してください。", 403);
    const fields = await form(request);
    if (!fields) return error("フォームを読み取れません。", 400);
    const action = one(fields, "action"),
      csrf = one(fields, "csrf"),
      confirm = one(fields, "confirm");
    if (csrf === null || !constantEqual(csrf, session.csrfToken) || !action)
      return error("確認画面を開き直してください。", 403);
    if (["raise-limit", "confirm-limit", "pay", "use-card"].includes(action)) {
      try {
        return await (action.endsWith("-limit") ? raiseLimit : changePayment)(
          request,
          session,
          fields,
        );
      } catch {
        return error("現在の利用状況を確認できません。", 503);
      }
    }
    let body: unknown,
      path = "",
      key: string | undefined,
      approvedOrderId: string | null = null;
    if (action === "quote") {
      if (
        [...fields.keys()].some(
          (field) => !["action", "csrf", "requestId", "service", "maximum"].includes(field),
        ) ||
        confirm !== null
      )
        return error("フォームを確認してください。", 400);
      const selected = fields.getAll("service");
      const maximum = one(fields, "maximum"),
        requestId = one(fields, "requestId");
      if (
        !session.paymentMethod ||
        !requestId ||
        !keyPattern.test(requestId) ||
        !selected.length ||
        selected.length > 2 ||
        new Set(selected).size !== selected.length ||
        selected.some((name) => name !== "management" && name !== "runtime") ||
        maximum === null
      )
        return error("サービスと月間上限を確認してください。", 400);
      let amount: number | null = null;
      try {
        const [statusResponse, response] = await Promise.all([
          call(request, "/status"),
          call(request, "/checkout-context"),
        ]);
        const current = statusResponse.ok ? await json(statusResponse) : null;
        if (!validStatus(current)) throw new TypeError("Invalid current status");
        const currency = current.consent?.currency ?? current.wallet?.currency ?? "USD";
        const thresholdBase =
          current.consent?.currency === "USD" && current.consent.collectionMode === "threshold-v1"
            ? current.consent.monthlyBaseMicros
            : current.consent === null
              ? current.collection?.monthlyBaseMicros
              : undefined;
        if (
          current.quoteUnavailable ||
          selected.some(
            (name) =>
              current.availableServices &&
              !current.availableServices.some((service) => service === name),
          )
        )
          return error("現在の料金表では新しい申込みを受け付けていません。", 409);
        amount = amountMicros(maximum, currency);
        if (
          amount === null ||
          (thresholdBase !== undefined && (amount < thresholdBase || amount % 10_000 !== 0)) ||
          (currency === "JPY" &&
            (!current.wallet ||
              current.wallet.monthlyBaseMicros === null ||
              amount < current.wallet.monthlyBaseMicros ||
              amount % 1_000_000 !== 0))
        )
          return error(
            thresholdBase !== undefined
              ? "月間上限は基本料以上のセント単位で入力してください。"
              : currency === "JPY"
                ? "月間上限は基本料以上の整数円で入力してください。"
                : "月間上限は 0 より大きい USD 金額で入力してください。",
            400,
          );
        if (
          (currency === "JPY" || thresholdBase !== undefined) &&
          selected.includes("runtime") &&
          amount === (currency === "JPY" ? current.wallet?.monthlyBaseMicros : thresholdBase)
        )
          return error("Takoserver の稼働を選ぶ場合は、基本料を超える月間上限が必要です。", 400);
        if (response.status === 403) return error("この操作の権限を確認できません。", 403);
        const context = response.ok ? await json(response) : null;
        if (!validContext(context)) throw new TypeError("Invalid checkout context");
        if (
          context.paymentMethodUnavailable ||
          (context.paymentMethodId !== null && context.paymentMethodId !== session.paymentMethod.id)
        )
          return error("前の支払い方法を確認してから、見積もりを作り直してください。", 409);
      } catch {
        return error("支払い方法を確認できません。時間をおいてもう一度お試しください。", 503);
      }
      if (amount === null) return error("月間上限を確認してください。", 400);
      body = {
        services: selected,
        maximumMicros: amount,
        paymentMethodId: session.paymentMethod.id,
      };
      path = "/quotes";
      key = requestId;
    } else if (action === "approve") {
      if (
        [...fields.keys()].some(
          (field) => !["action", "csrf", "orderId", "confirm"].includes(field),
        ) ||
        confirm !== "yes"
      )
        return error("見積もり内容の確認が必要です。", 400);
      const id = one(fields, "orderId");
      if (!safeId(id)) return error("注文を確認できません。", 400);
      let status: CheckoutStatus;
      try {
        const response = await call(request, `/orders/${id}`);
        const data = await json(response);
        if (!response.ok || !validOrder(data) || data.order.id !== id)
          throw new TypeError("Invalid order");
        status = data;
      } catch {
        return error("注文を確認できません。", 409);
      }
      if (status.state === "approved" || status.state === "collecting") {
        const target = new URL(page.toString());
        target.searchParams.set("order", id);
        return redirect(target);
      }
      if (
        status.state !== "pending" ||
        session.paymentMethod?.id !== status.order.consent.paymentMethodId
      )
        return error("見積もりを作り直してください。", 409);
      const order: CheckoutOrder = status.order;
      body = {
        orderId: order.id,
        accepted: true,
        services: order.services,
        terms: order.terms,
        consent: order.consent,
      };
      path = `/orders/${id}/approve`;
      approvedOrderId = id;
    } else if (action === "cancel") {
      if (
        [...fields.keys()].some(
          (field) => !["action", "csrf", "service", "requestId", "confirm"].includes(field),
        ) ||
        confirm !== "yes"
      )
        return error("終了するサービスの確認が必要です。", 400);
      const selected = one(fields, "service"),
        requestId = one(fields, "requestId");
      if (
        (selected !== "management" && selected !== "runtime") ||
        !requestId ||
        !keyPattern.test(requestId)
      )
        return error("終了するサービスを確認してください。", 400);
      body = { service: selected };
      path = "/cancellations";
      key = requestId;
    } else return error("この操作は使用できません。", 400);
    try {
      const response = await call(request, path, "POST", body, key, session.csrfToken);
      if (!response.ok) {
        const message =
          response.status === 409
            ? "状態が変わりました。利用状況と見積もりを確認してください。"
            : response.status === 403
              ? "この操作の権限を確認できません。"
              : "操作を完了できませんでした。";
        return render(await load(request, session, null, null), session, undefined, message);
      }
      const data = await json(response);
      const target = new URL(page.toString());
      if (action === "quote") {
        if (!object(data) || !safeId(data.id)) throw new TypeError("Invalid quote");
        target.searchParams.set("order", data.id);
      } else if (action === "approve" && approvedOrderId)
        target.searchParams.set("order", approvedOrderId);
      return redirect(target);
    } catch {
      return error("操作結果を確認できません。再送する前に現在の状態を確認してください。", 503);
    }
  };
}
