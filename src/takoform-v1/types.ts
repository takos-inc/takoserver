/** Takoform v1 wire contracts and Host implementation seams. */
import type { Clock, JsonObject, JsonValue, ObjectStore, Sql } from "../ports.ts";

/** These string/number aliases describe wire syntax; validation is required at ingress. */
export type ExactUrl = string;
export type SafeBrowserUrl = string;
export type Identifier = string;
export type Timestamp = string;
export type Integer = number;
export type AssetCode = string;
export type DecimalAmount = string;
export type Extensions = Readonly<Record<ExactUrl, JsonValue>>;

export interface Page<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

export interface Discovery {
  readonly api: "takoform.com/v1";
  readonly baseUrl: string;
  readonly name?: string;
  readonly documentation?: SafeBrowserUrl;
  readonly authentication: {
    readonly schemes: readonly string[];
    readonly documentation?: SafeBrowserUrl;
  };
  readonly publicForms: boolean;
  readonly login: boolean;
  readonly privateInputs: boolean;
  readonly settlement?: SettlementDiscovery;
  readonly extensions: Readonly<Record<ExactUrl, JsonObject>>;
  readonly limits: {
    readonly maxRequestBytes: Integer;
    readonly maxPageSize: Integer;
    readonly replayWindowSeconds: Integer;
    readonly operationTimeoutSeconds?: Integer;
  };
}

export interface PrincipalInfo {
  readonly principal: string;
  readonly label: string | null;
  readonly actor?: string | null;
  readonly sessionId?: Identifier | null;
}

export interface FreeTierMonthlyRolloverGrant {
  /** Exact UTC month string (YYYY-MM), e.g. "2027-01". */
  readonly month: string;
  /** Available current-month free credit in USD micros, strictly bounded by monthly freeIncludedMinor. */
  readonly amountMicros: number;
  /** Canonical ISO expiry timestamp of the current-month free credit lot. */
  readonly expiresAt: string;
}

export interface FreeTierMonthlyRolloverProvider {
  /**
   * Checks whether `principal` is eligible for fresh current-month personal-org
   * free credit, materializes the current month's grant with zero prior-month
   * carryover, and returns the bounded grant or `null`.
   */
  ensureCurrentMonthFreeCredit(
    principal: PrincipalInfo,
    now: Date,
  ): Promise<FreeTierMonthlyRolloverGrant | null>;
}

export interface LoginStartRequest {
  readonly clientName?: string;
  readonly extensions?: Extensions;
}

export type StartLogin = LoginStartRequest;

export interface LoginPending {
  readonly id: Identifier;
  readonly status: "pending";
  readonly verificationUrl: SafeBrowserUrl;
  readonly userCode: string;
  readonly pollSecret: string;
  readonly expiresAt: Timestamp;
  readonly pollIntervalSeconds: Integer;
}

export interface LoginPollRequest {
  readonly pollSecret: string;
}

export type PollLogin = LoginPollRequest;

export interface LoginSession {
  readonly id: Identifier;
  readonly principal: string;
  readonly label: string | null;
  readonly actor?: string | null;
  readonly clientName: string | null;
  readonly createdAt: Timestamp;
  readonly lastUsedAt: Timestamp | null;
  readonly expiresAt: Timestamp | null;
  readonly current: boolean;
}

export type Session = LoginSession;

export interface LoginApproved {
  readonly id: Identifier;
  readonly status: "approved";
  readonly session: LoginSession;
  readonly credential: { readonly scheme: "Bearer"; readonly token: string };
}

export interface FederatedLoginResponse extends LoginApproved {
  readonly organizationId: string;
  readonly allowanceId: Identifier | null;
  readonly expiresAt: Timestamp | null;
}

export type LoginStartResponse = LoginPending | LoginApproved;

export interface RevokeLoginSessionResponse {
  readonly revoked: true;
}

export type LoginPollResponse =
  | LoginApproved
  | { readonly id: Identifier; readonly status: "pending"; readonly expiresAt: Timestamp }
  | { readonly id: Identifier; readonly status: "denied" | "expired" };

export interface FormSupport {
  readonly form: ExactUrl;
  readonly update: boolean;
  readonly privateInputs: boolean;
  readonly interfaces: readonly ExactUrl[];
}

export interface ConfirmedState {
  readonly generation: Integer;
  readonly spec: JsonObject;
}

export interface ResourceError {
  readonly code: string;
  readonly message: string;
  readonly action: "create" | "update" | "delete";
  readonly effect: "none" | "partial" | "unknown";
  readonly at: Timestamp;
}

export interface Resource {
  readonly uid: Identifier;
  readonly form: ExactUrl;
  readonly name: Identifier;
  readonly clientReference: string | null;
  readonly generation: Integer;
  readonly confirmed: ConfirmedState | null;
  readonly observedAt: Timestamp | null;
  readonly phase: "pending" | "idle" | "deleting" | "error";
  readonly spec: JsonObject;
  readonly observed: JsonObject;
  readonly output: JsonObject;
  readonly lastOperation: Identifier;
  readonly lastError: ResourceError | null;
  readonly createdAt: Timestamp;
  readonly settlement?: ResourceSettlement;
}

export interface CreateResourceRequest {
  readonly form: ExactUrl;
  readonly name: Identifier;
  readonly clientReference?: string;
  readonly spec: JsonObject;
  readonly privateInputs?: Readonly<Record<string, string>>;
  readonly settlement?: CreateResourceSettlement;
  readonly extensions?: Extensions;
}

export type CreateResource = CreateResourceRequest;

export interface UpdateResourceRequest {
  readonly spec: JsonObject;
  readonly privateInputs?: Readonly<Record<string, string>>;
  readonly force?: boolean;
  readonly extensions?: Extensions;
}

export type UpdateResource = UpdateResourceRequest;

export interface OperationBase {
  readonly id: Identifier;
  readonly resourceUid: Identifier;
  readonly action: "create" | "update" | "delete";
  readonly generation: Integer;
  readonly createdAt: Timestamp;
  readonly updatedAt: Timestamp;
  readonly settlement?: OperationSettlement;
}

export interface OperationError {
  readonly code: string;
  readonly message: string;
}

/** Core permits only these status, reconciliation, effect, and error combinations. */
export type Operation = OperationBase &
  (
    | {
        readonly status: "pending";
        readonly reconciling: false;
        readonly effect: "none" | "partial";
        readonly error?: OperationError;
      }
    | {
        readonly status: "pending";
        readonly reconciling: true;
        readonly effect: "unknown";
        readonly error?: OperationError;
      }
    | {
        readonly status: "succeeded";
        readonly reconciling: false;
        readonly effect: "complete";
        readonly error?: never;
      }
    | {
        readonly status: "failed";
        readonly reconciling: false;
        readonly effect: "none" | "partial" | "unknown";
        readonly error: OperationError;
      }
  );

export interface Problem {
  readonly type: ExactUrl | "about:blank";
  readonly title: string;
  readonly status: Integer;
  readonly detail?: string;
  readonly operationId?: Identifier;
  readonly requestId?: string;
}

export interface PaymentMethodSupport {
  readonly method: ExactUrl;
  readonly label?: string;
  readonly asset: AssetCode;
  readonly billingModel: "prepaid" | "postpaid" | "authorize_capture";
  readonly minAmount: DecimalAmount;
  readonly maxAmount: DecimalAmount;
  readonly supportsStanding: boolean;
  readonly maxWindowSeconds: Integer | null;
  readonly supportsTopUp: boolean;
  readonly refundPolicy: "full" | "minus_rail_fee" | "credit_only" | "none";
  readonly autonomous: boolean;
  readonly challengeRequired?: boolean;
}

export interface SettlementDiscovery {
  readonly publicOfferings: boolean;
  readonly taxMode: "exclusive" | "inclusive";
  readonly termsUrl: SafeBrowserUrl;
  readonly reconcileLimitSeconds: Integer;
  readonly usageDelayLimitSeconds: Integer;
  readonly paymentMethods: readonly PaymentMethodSupport[];
}

export type OfferingPrice =
  | {
      readonly id: Identifier;
      readonly kind: "action";
      readonly action: "create" | "update";
      readonly price: DecimalAmount;
    }
  | {
      readonly id: Identifier;
      readonly kind: "metered";
      readonly meter: ExactUrl;
      readonly unitQuantity: string;
      readonly unitPrice: DecimalAmount;
    };

export type TariffComponent = OfferingPrice;

export interface OfferingRef {
  readonly id: Identifier;
  readonly revision: Identifier;
}

export interface Offering {
  readonly id: Identifier;
  readonly revision: Identifier;
  readonly form: ExactUrl;
  readonly pricing: "metered" | "free" | "included";
  readonly asset: AssetCode;
  readonly taxMode: "exclusive" | "inclusive";
  readonly billingPrecision: Integer;
  readonly components: readonly OfferingPrice[];
  readonly exitGraceSeconds: Integer;
  readonly acceptedMethods: readonly ExactUrl[];
  readonly termsUrl: SafeBrowserUrl;
}

export interface ReceiptSummary {
  readonly id: Identifier;
  readonly kind: "funding" | "invoice" | "credit_note";
  readonly issuedAt: Timestamp;
  readonly asset: AssetCode;
  readonly subtotal: DecimalAmount;
  readonly taxAmount: DecimalAmount;
  readonly total: DecimalAmount;
  readonly url: SafeBrowserUrl | null;
}

export interface CurrencySummary {
  readonly asset: AssetCode;
  readonly estimatedSpend: DecimalAmount;
  readonly billedSpend: DecimalAmount;
  readonly availableBalance: DecimalAmount;
  readonly activeAllowances: Integer;
}

export interface BillingSummary {
  readonly principal: string;
  readonly periodStart: Timestamp;
  readonly periodEnd: Timestamp;
  readonly asOf: Timestamp;
  readonly currencies: readonly CurrencySummary[];
  readonly latestReceipts: readonly ReceiptSummary[];
}

export type NextAction =
  | {
      readonly kind: "redirect";
      readonly url: SafeBrowserUrl;
      readonly instructions?: string;
      readonly data?: JsonObject;
    }
  | {
      readonly kind: string;
      readonly url?: SafeBrowserUrl;
      readonly instructions?: string;
      readonly data?: JsonObject;
    };

export interface AllowanceSettlement {
  readonly settledAt: Timestamp;
  readonly closeReason: "client_requested" | "expired" | "funding_failed" | "host_terminated";
  readonly finalAmount: DecimalAmount;
  readonly taxAmount: DecimalAmount;
  readonly billedAmount: DecimalAmount;
  readonly refundedAmount: DecimalAmount;
  readonly receiptUrl: SafeBrowserUrl | null;
}

export interface Allowance {
  readonly id: Identifier;
  readonly asset: AssetCode;
  readonly method: ExactUrl;
  readonly billingModel: "prepaid" | "postpaid" | "authorize_capture";
  readonly clientReference: string | null;
  readonly status: "pending" | "active" | "exhausted" | "closing" | "closed";
  readonly maxAmount: DecimalAmount;
  readonly chargedAmount: DecimalAmount;
  readonly heldAmount: DecimalAmount;
  readonly availableAmount: DecimalAmount;
  readonly billedAmount: DecimalAmount;
  readonly windowSeconds: Integer | null;
  readonly windowStartedAt: Timestamp | null;
  readonly windowExpiresAt: Timestamp | null;
  readonly stoppedAt: Timestamp | null;
  readonly nextAction: NextAction | null;
  readonly receiptUrl: SafeBrowserUrl | null;
  readonly failureMessage: string | null;
  readonly settlement: AllowanceSettlement | null;
  readonly createdAt: Timestamp;
}

export interface CreateAllowanceRequest {
  readonly method: ExactUrl;
  readonly asset: AssetCode;
  readonly maxAmount: DecimalAmount;
  readonly windowSeconds?: Integer | null;
  readonly clientReference?: string;
  readonly extensions?: Extensions;
}

export type OpenAllowance = CreateAllowanceRequest;

export interface FundAllowanceRequest {
  readonly addAmount?: DecimalAmount;
  readonly extendSeconds?: Integer;
  readonly extensions?: Extensions;
}

export type FundAllowance = FundAllowanceRequest;

/** Closing has no JSON request body. */
export type CloseAllowanceRequest = undefined;

export interface CreateResourceSettlement {
  readonly offering: OfferingRef;
  readonly allowanceId?: Identifier | null;
}

export interface ResourceSettlement {
  readonly allowanceId: Identifier | null;
  readonly offering: OfferingRef;
  readonly exitGraceSeconds: Integer;
  readonly exitDeadline: Timestamp | null;
  readonly paused: boolean;
}

export interface ChangeResourceBillingRequest {
  readonly allowanceId?: Identifier | null;
  readonly offering?: OfferingRef;
  readonly extensions?: Extensions;
}

export type ChangeResourceBilling = ChangeResourceBillingRequest;

export interface OperationSettlement {
  readonly allowanceId: Identifier;
  readonly holdAmount: DecimalAmount;
  readonly status: "held" | "captured" | "released";
}

export interface UsageRecordBase {
  readonly id: Identifier;
  readonly allowanceId: Identifier;
  readonly resourceUid: Identifier;
  readonly offering: OfferingRef;
  readonly componentId: Identifier;
  readonly asset: AssetCode;
  readonly amount: DecimalAmount;
  readonly recordedAt: Timestamp;
}

/** Action charges and interval measurements have different required fields. */
export type UsageRecord = UsageRecordBase &
  (
    | {
        readonly kind: "action";
        readonly operationId: Identifier;
        readonly meter: null;
        readonly quantity: null;
        readonly periodStart: null;
        readonly periodEnd: null;
      }
    | {
        readonly kind: "metered";
        readonly operationId: null;
        readonly meter: ExactUrl;
        readonly quantity: string;
        readonly periodStart: Timestamp;
        readonly periodEnd: Timestamp;
      }
  );

/** A Form-declared schema path carrying an exact { resourceUid } object. */
export interface TakoformV1ReferenceDecl {
  readonly path: string;
  readonly interface?: ExactUrl;
  readonly forms?: readonly ExactUrl[];
  readonly immutable: boolean;
  readonly mutatesTarget: boolean;
}

/** Local Form registration. This does not mint a portable Form identity. */
export interface TakoformV1FormDefinition extends FormSupport {
  readonly references: readonly TakoformV1ReferenceDecl[];
  /** Form-declared closed operation error.code allowlist preserved across the backend boundary. */
  readonly errorCodes?: readonly string[];
  normalizeSpec(spec: JsonObject): JsonObject;
  validatePrivateInputs?(spec: JsonObject, inputs: Readonly<Record<string, string>>): void;
}

/** Refresh reads target state without an Operation or secret inputs. */
export interface TakoformV1ObservationContext {
  readonly principal: PrincipalInfo;
  readonly resource: Resource;
  readonly sql: Sql;
  readonly objects: ObjectStore;
  readonly clock: Clock;
}

export interface TakoformV1ReconcileContext extends TakoformV1ObservationContext {
  readonly operation: Operation;
  /** A timed-out dispatch may settle only from a terminal target result or permanent target fence. */
  readonly timedOut?: boolean;
}

export interface TakoformV1ExecutionContext extends TakoformV1ReconcileContext {
  readonly privateInputs: Readonly<Record<string, string>>;
}

/** A backend reports only established effects; dropped acknowledgement is unknown. */
export type TakoformV1BackendResult =
  | {
      readonly status: "succeeded";
      readonly effect: "complete";
      readonly observed: JsonObject;
      readonly output: JsonObject;
    }
  | {
      readonly status: "pending";
      readonly effect: "none" | "partial" | "unknown";
      readonly error?: OperationError;
      /** Cooperative hint to release the claim after this pass rather than looping immediately. */
      readonly yieldSlice?: boolean;
    }
  | {
      readonly status: "failed";
      /** A terminal known effect certifies that no outstanding send can change the target. */
      readonly effect: "none" | "partial" | "unknown";
      /** For an unknown effect, all execution attempts have been permanently stopped or fenced at the target. */
      readonly fenced?: true;
      /** An authoritative absence may be recorded in the same transaction as failure. */
      readonly observed?: JsonObject;
      readonly output?: JsonObject;
      readonly error: OperationError;
    };

export interface TakoformV1FormBackend {
  /** All accepted targets can permanently fence an unresolved attempt by the Host timeout. */
  readonly supportsTargetFencing?: boolean;
  create(context: TakoformV1ExecutionContext): Promise<TakoformV1BackendResult>;
  update(context: TakoformV1ExecutionContext): Promise<TakoformV1BackendResult>;
  delete(context: TakoformV1ExecutionContext): Promise<TakoformV1BackendResult>;
  observe(
    context: TakoformV1ObservationContext,
  ): Promise<{ readonly observed: JsonObject; readonly output: JsonObject }>;
  reconcile(context: TakoformV1ReconcileContext): Promise<TakoformV1BackendResult>;
}

/** Public catalog routes bypass this check; all Principal-scoped routes use it. */
export type TakoformV1AuthAction =
  | { readonly kind: "resource.create"; readonly form: ExactUrl }
  | {
      readonly kind: "resource.read" | "resource.update" | "resource.delete";
      readonly resource: Resource;
    }
  | {
      readonly kind: "resource.reference";
      readonly target: Resource;
      readonly mutatesTarget: boolean;
    }
  | { readonly kind: "operation.read"; readonly operation: Operation }
  | {
      readonly kind: "allowance.read" | "allowance.fund" | "allowance.charge" | "allowance.close";
      readonly allowance: Allowance;
    }
  | { readonly kind: "allowance.create"; readonly method?: ExactUrl }
  | { readonly kind: "billing.read" | "session.list" }
  | { readonly kind: "session.revoke"; readonly session: LoginSession };

/** Authentication and action authorization are separate Host-owned decisions. */
export interface TakoformV1PrincipalAuth {
  authenticate(request: Request): Promise<PrincipalInfo | null>;
  authorize(principal: PrincipalInfo, action: TakoformV1AuthAction): Promise<boolean>;
}

/** Stable identity is assigned and persisted before contacting a payment rail. */
export interface TakoformV1PaymentAttemptContext {
  readonly principal: PrincipalInfo;
  readonly allowanceId: Identifier;
  readonly attemptId: Identifier;
  readonly idempotencyKey: string;
  /**
   * Optional internal Host constraint: when set, funding MUST be backed 100% by
   * expiring `plan-included` `free` credit expiring on or before this canonical ISO timestamp.
   * Any non-free allocation is released immediately without capture or activation.
   */
  readonly requirePureFreeCreditMaxExpiryIso?: string;
}

/** Payment execution remains behind a Host-owned adapter. */
export interface TakoformV1PaymentRailAdapter {
  /** Smallest positive charge or credit representable on this rail. */
  readonly settlementQuantum?: string;
  readonly support: PaymentMethodSupport;
  open(
    context: TakoformV1PaymentAttemptContext,
    request: CreateAllowanceRequest,
  ): Promise<TakoformV1PaymentRailResult>;
  fund(
    context: TakoformV1PaymentAttemptContext,
    allowance: Allowance,
    request: FundAllowanceRequest,
  ): Promise<TakoformV1PaymentRailResult>;
  close(
    context: TakoformV1PaymentAttemptContext,
    allowance: Allowance,
    /** Cumulative amount to collect or retain, including tax. */
    billedAmount?: DecimalAmount,
  ): Promise<TakoformV1PaymentRailResult>;
  reconcile(
    context: TakoformV1PaymentAttemptContext,
    allowance: Allowance,
  ): Promise<TakoformV1PaymentRailResult>;
}

/** Rail evidence is distinct from the Host-owned Allowance accounting record. */
export type TakoformV1PaymentRailResult =
  | { readonly status: "pending"; readonly nextAction: NextAction | null }
  | {
      readonly status: "confirmed";
      readonly receiptUrl: SafeBrowserUrl | null;
      /** Latest inclusive confirmation time supported by the remaining backing period. */
      readonly activationDeadline?: string;
      /** Actual refunded principal returned to reusable balance on close when expired included credit was not re-minted. */
      readonly refundedAmount?: DecimalAmount;
    }
  | { readonly status: "failed"; readonly detail: string };
