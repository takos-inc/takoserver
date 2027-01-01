export type OfferingRef = { id: string; revision: string };
export type Component =
  | { id: string; kind: "action"; action: "create" | "update"; price: string }
  | { id: string; kind: "metered"; meter: string; unitQuantity: string; unitPrice: string };
export type Offering = {
  id: string;
  revision: string;
  form: string;
  pricing: "metered" | "free" | "included";
  asset: string;
  taxMode: "exclusive" | "inclusive";
  billingPrecision: number;
  components: Component[];
  exitGraceSeconds: number;
  acceptedMethods: string[];
  termsUrl: string;
};
export type PaymentMethod = {
  method: string;
  asset: string;
  billingModel: "postpaid";
  minAmount: string;
  maxAmount: string;
  supportsStanding: boolean;
  maxWindowSeconds: number | null;
  supportsTopUp: boolean;
  refundPolicy: "full" | "minus_rail_fee" | "credit_only" | "none";
  autonomous: boolean;
};
export type NextAction =
  | { kind: "redirect"; url: string; instructions?: string; data?: Record<string, unknown> }
  | { kind: string; url?: string; instructions?: string; data?: Record<string, unknown> };
export type Allowance = {
  id: string;
  asset: string;
  method: string;
  billingModel: "postpaid";
  clientReference: string | null;
  status: "pending" | "active" | "exhausted" | "closing" | "closed";
  maxAmount: string;
  chargedAmount: string;
  heldAmount: string;
  availableAmount: string;
  billedAmount: string;
  windowSeconds: number | null;
  windowStartedAt: string | null;
  windowExpiresAt: string | null;
  stoppedAt: string | null;
  nextAction: NextAction | null;
  receiptUrl: string | null;
  failureMessage: string | null;
  settlement: null | {
    settledAt: string;
    closeReason: "client_requested" | "expired" | "funding_failed" | "host_terminated";
    finalAmount: string;
    taxAmount: string;
    billedAmount: string;
    refundedAmount: string;
    receiptUrl: string | null;
  };
  createdAt: string;
};
export type ResourceSettlement = {
  allowanceId: string | null;
  offering: OfferingRef;
  exitGraceSeconds: number;
  exitDeadline: string | null;
  paused: boolean;
};
export type OperationSettlement = {
  allowanceId: string;
  holdAmount: string;
  status: "held" | "captured" | "released";
};
export type UsageRecord = {
  id: string;
  allowanceId: string;
  resourceUid: string;
  operationId: string | null;
  offering: OfferingRef;
  kind: "action" | "metered";
  componentId: string;
  meter: string | null;
  quantity: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  asset: string;
  amount: string;
  recordedAt: string;
};
export type ReceiptSummary = {
  id: string;
  kind: "funding" | "invoice" | "credit_note";
  issuedAt: string;
  asset: string;
  subtotal: string;
  taxAmount: string;
  total: string;
  url: string | null;
};
export type BindingSegment = {
  at: string;
  allowanceId: string | null;
  offering: OfferingRef;
  end?: string;
};
export type SettlementConfig = {
  currency?: "USD" | "JPY";
  collectionMode?: "threshold-v1";
  offerings: Offering[];
  active: OfferingRef[];
  methods: PaymentMethod[];
  taxMode: "exclusive" | "inclusive";
  publicOfferings?: boolean;
  reconcileLimitSeconds: number;
  usageDelayLimitSeconds: number;
  /** Forms whose compute the Host stops while their Allowance is stopped. Their
   * Resources then report `paused: true`. */
  pausedForms?: readonly string[];
  includedEligible?: (organization: string, offering: OfferingRef) => boolean;
};
