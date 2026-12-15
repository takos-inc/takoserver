import { identifier } from "../core/json.ts";
import { invalidSpec, Problem } from "../core/problem.ts";
import { parseTimestamp } from "../core/time.ts";
import { validAssetCode } from "../http/urls.ts";
import { get, put, remove, type Store, type Transaction } from "../storage/transaction.ts";
import { type Settlement, syncAllowanceExpiry } from "./domain.ts";
import type { Allowance, NextAction, PaymentMethod } from "./model.ts";
import { amount, decimal, MAX_CAP } from "./money.ts";

/** The adapter may locate a checkout, but must not move money. The intent is durable before it runs. */
export type FundingRequest = {
  organization: string;
  allowanceId: string;
  attemptId: string;
  method: string;
  asset: string;
  amount: string;
  kind: "open" | "fund";
};
export type FundingDecision =
  | { status: "pending"; nextAction: NextAction }
  | { status: "confirmed" }
  | { status: "declined"; detail: string };

export type FundingAttempt = FundingRequest & {
  key: string;
  digest: string;
  status: "pending" | "confirmed" | "failed" | "cancelled";
  detail: string | null;
  extendSeconds: number;
};
type Replay = {
  digest: string;
  profile: "settlement";
  kind: "open" | "fund";
  id: string;
  attemptId: string;
};
export type FundingEvent = {
  principal: string;
  allowanceId: string;
  attemptId: string;
  amount: string;
  asset: string;
  outcome: "confirmed" | "failed";
  detail?: string;
  at: string;
};

const retryAfter = { "Retry-After": "1" };
const maximumTime = Date.parse("9999-12-31T23:59:59.999Z");
function problem(status: number, code: string): never {
  throw new Problem(status, code);
}
function validTime(value: string): { ms: number; canonical: string } {
  const parsed = parseTimestamp(value);
  if (!parsed) invalidSpec();
  return parsed;
}
function plusSeconds(value: string, seconds: number): string {
  const result = validTime(value).ms + seconds * 1000;
  if (!Number.isSafeInteger(result) || result > maximumTime) invalidSpec();
  return new Date(result).toISOString();
}
function validDetail(value: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 512 ||
    !value.isWellFormed() ||
    Array.from(value).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
  )
    invalidSpec();
  return value;
}
function validAction(action: NextAction): NextAction {
  if (!action || typeof action !== "object" || Array.isArray(action)) invalidSpec();
  if (typeof action.kind !== "string" || action.kind.length === 0) invalidSpec();
  if (action.kind === "redirect" && typeof action.url !== "string") invalidSpec();
  if (action.url !== undefined) {
    if (
      typeof action.url !== "string" ||
      new TextEncoder().encode(action.url).length > 2048 ||
      Array.from(action.url).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
    )
      invalidSpec();
    const raw = /^([a-z]+):\/\/([^/?#]+)([^?#]*)(?:\?[^#]*)?(?:#.*)?$/.exec(action.url);
    if (raw?.[1] !== "https" || raw[2]?.includes("@") || action.url.includes("\\")) invalidSpec();
    let parsed: URL;
    try {
      parsed = new URL(action.url);
    } catch {
      return invalidSpec();
    }
    if (
      parsed.username ||
      parsed.password ||
      raw[3]?.split("/").some((s) => {
        try {
          const decoded = decodeURIComponent(s);
          return decoded === "." || decoded === "..";
        } catch {
          return true;
        }
      })
    )
      invalidSpec();
  }
  if (action.instructions !== undefined && typeof action.instructions !== "string") invalidSpec();
  if (
    action.data !== undefined &&
    (!action.data || typeof action.data !== "object" || Array.isArray(action.data))
  )
    invalidSpec();
  return structuredClone(action);
}
function validAmount(value: string): bigint {
  const n = amount(value);
  if (n > MAX_CAP) invalidSpec();
  return n;
}
function methodFor(
  methods: readonly PaymentMethod[],
  method: string,
  asset: string,
): PaymentMethod {
  return methods.find((m) => m.method === method && m.asset === asset) ?? invalidSpec();
}
function response(
  attempt: FundingAttempt,
  allowance: Allowance,
): { status: 200 | 202; body: Allowance; headers?: Record<string, string> } {
  if (attempt.status === "failed" || attempt.status === "cancelled")
    throw new Problem(402, "payment-failed", undefined, attempt.detail ?? "Funding was cancelled");
  return {
    status: attempt.status === "pending" ? 202 : 200,
    body: allowance,
    ...(attempt.status === "pending" ? { headers: retryAfter } : {}),
  };
}

export function* replayFunding(
  key: string,
  digest: string,
  kind: "open" | "fund",
  id?: string,
): Transaction<ReturnType<typeof response> | { resume: FundingRequest } | null> {
  const replay = yield* get<Replay | { digest: string }>("replay", key);
  if (!replay) return null;
  if (
    replay.digest !== digest ||
    !("attemptId" in replay) ||
    replay.profile !== "settlement" ||
    replay.kind !== kind ||
    (id !== undefined && replay.id !== id)
  )
    problem(409, "idempotency-conflict");
  const attempt = yield* get<FundingAttempt>("settlement_funding", replay.attemptId);
  const allowance = yield* get<Allowance>("allowance", replay.id);
  if (
    !attempt ||
    !allowance ||
    attempt.key !== key ||
    attempt.digest !== digest ||
    attempt.allowanceId !== replay.id
  )
    throw new Error("Incomplete funding replay");
  // A process can stop after writing the attempt, before looking up its checkout.
  // Resume by the durable ID. Never manufacture a second payment attempt.
  if (attempt.status === "pending" && allowance.nextAction === null) {
    const { organization, allowanceId, attemptId, method, asset, amount, kind } = attempt;
    return { resume: { organization, allowanceId, attemptId, method, asset, amount, kind } };
  }
  return response(attempt, allowance);
}

export function* beginOpen(
  methods: readonly PaymentMethod[],
  request: FundingRequest,
  key: string,
  digest: string,
  maxAmount: string,
  windowSeconds: number | null,
  clientReference: string | null,
  now: string,
): Transaction<FundingAttempt> {
  now = validTime(now).canonical;
  if (!identifier(request.allowanceId) || !identifier(request.attemptId)) invalidSpec();
  if (request.amount !== maxAmount || request.kind !== "open") invalidSpec();
  if (yield* get("replay", key)) problem(409, "idempotency-conflict");
  const method = methodFor(methods, request.method, request.asset);
  const cap = validAmount(maxAmount);
  if (request.asset === "JPY" && cap % 100n !== 0n) invalidSpec();
  if (
    cap < validAmount(method.minAmount) ||
    cap > validAmount(method.maxAmount) ||
    (windowSeconds === null
      ? !method.supportsStanding
      : !Number.isSafeInteger(windowSeconds) ||
        windowSeconds < 1 ||
        (method.maxWindowSeconds !== null && windowSeconds > method.maxWindowSeconds))
  )
    invalidSpec();
  if (windowSeconds !== null) plusSeconds(now, windowSeconds);
  if (yield* get("allowance", request.allowanceId))
    throw new Error("Allowance identifier collision");
  const attempt: FundingAttempt = {
    ...request,
    key,
    digest,
    status: "pending",
    detail: null,
    extendSeconds: 0,
  };
  const allowance: Allowance = {
    id: request.allowanceId,
    asset: request.asset,
    method: request.method,
    billingModel: method.billingModel,
    clientReference,
    status: "pending",
    maxAmount: "0",
    chargedAmount: "0",
    heldAmount: "0",
    availableAmount: "0",
    billedAmount: "0",
    windowSeconds,
    windowStartedAt: null,
    windowExpiresAt: null,
    stoppedAt: null,
    nextAction: null,
    receiptUrl: null,
    failureMessage: null,
    settlement: null,
    createdAt: now,
  };
  yield* put("allowance", allowance.id, allowance);
  yield* put("settlement_funding", attempt.attemptId, attempt);
  yield* put("settlement_funding_initial", allowance.id, attempt.attemptId);
  yield* put("replay", key, {
    digest,
    profile: "settlement",
    kind: "open",
    id: allowance.id,
    attemptId: attempt.attemptId,
  } satisfies Replay);
  return attempt;
}

export function* beginFund(
  methods: readonly PaymentMethod[],
  request: FundingRequest,
  key: string,
  digest: string,
  addAmount: string | undefined,
  extendSeconds: number | undefined,
  now: string,
): Transaction<FundingAttempt> {
  now = validTime(now).canonical;
  if (yield* get("replay", key)) problem(409, "idempotency-conflict");
  if (request.amount !== (addAmount ?? "0") || request.kind !== "fund") invalidSpec();
  const allowance = yield* get<Allowance>("allowance", request.allowanceId);
  if (!allowance) problem(404, "not-found");
  if (
    (allowance.status !== "active" && allowance.status !== "exhausted") ||
    (allowance.windowExpiresAt !== null && allowance.windowExpiresAt <= now) ||
    (yield* get("settlement_funding_active", allowance.id))
  )
    problem(409, "allowance-state-conflict");
  if (allowance.method !== request.method || allowance.asset !== request.asset) invalidSpec();
  const add = addAmount === undefined ? 0n : validAmount(addAmount);
  if (request.asset === "JPY" && add % 100n !== 0n) invalidSpec();
  const extend = extendSeconds ?? 0;
  if ((add === 0n && extend === 0) || !Number.isSafeInteger(extend) || extend < 0) invalidSpec();
  const method = methodFor(methods, allowance.method, allowance.asset);
  if (
    add > 0n &&
    (!method.supportsTopUp ||
      add < validAmount(method.minAmount) ||
      add > validAmount(method.maxAmount) ||
      validAmount(allowance.availableAmount) + add > validAmount(method.maxAmount) ||
      validAmount(allowance.maxAmount) + add > MAX_CAP)
  )
    invalidSpec();
  if (extend > 0) {
    if (!allowance.windowExpiresAt || !allowance.windowStartedAt) invalidSpec();
    const end = plusSeconds(allowance.windowExpiresAt, extend);
    if (
      method.maxWindowSeconds !== null &&
      (validTime(end).ms - validTime(allowance.windowStartedAt).ms) / 1000 > method.maxWindowSeconds
    )
      invalidSpec();
  }
  const attempt: FundingAttempt = {
    ...request,
    amount: addAmount ?? "0",
    key,
    digest,
    status: "pending",
    detail: null,
    extendSeconds: extend,
  };
  yield* put("settlement_funding", attempt.attemptId, attempt);
  yield* put("settlement_funding_active", allowance.id, attempt.attemptId);
  yield* put("replay", key, {
    digest,
    profile: "settlement",
    kind: "fund",
    id: allowance.id,
    attemptId: attempt.attemptId,
  } satisfies Replay);
  return attempt;
}

/** Apply the no-money adapter result. A late decision cannot change a cancelled attempt. */
export function* applyFundingDecision(
  settlement: Settlement,
  attemptId: string,
  decision: FundingDecision,
  now: string,
): Transaction<ReturnType<typeof response> | { status: 402; detail: string }> {
  const attempt = yield* get<FundingAttempt>("settlement_funding", attemptId);
  if (!attempt) problem(404, "not-found");
  const allowance = yield* get<Allowance>("allowance", attempt.allowanceId);
  if (!allowance) throw new Error("Missing funding allowance");
  if (attempt.status !== "pending" || allowance.nextAction !== null)
    return response(attempt, allowance);
  if (
    decision.status !== "pending" &&
    decision.status !== "confirmed" &&
    decision.status !== "declined"
  )
    invalidSpec();
  if (decision.status === "pending") {
    allowance.nextAction = validAction(decision.nextAction);
    yield* put("allowance", allowance.id, allowance);
  } else if (decision.status === "declined") {
    // A synchronous decline does not reserve an idempotency key.
    const detail = validDetail(decision.detail);
    yield* remove("replay", attempt.key);
    yield* remove("settlement_funding", attemptId);
    if (attempt.kind === "open") {
      yield* remove("settlement_funding_initial", allowance.id);
      yield* remove("allowance", allowance.id);
    } else yield* remove("settlement_funding_active", allowance.id);
    return { status: 402, detail };
  } else {
    yield* confirmAttempt(attempt, allowance, now, settlement);
  }
  return response(attempt, allowance);
}

function* confirmAttempt(
  attempt: FundingAttempt,
  allowance: Allowance,
  now: string,
  settlement?: Settlement,
): Transaction<void> {
  now = validTime(now).canonical;
  const previousExpiresAt = allowance.windowExpiresAt;
  if (attempt.kind === "open") {
    if (allowance.status !== "pending") problem(409, "allowance-state-conflict");
    allowance.status = "active";
    allowance.maxAmount = attempt.amount;
    allowance.availableAmount = attempt.amount;
    if (allowance.windowSeconds !== null) {
      allowance.windowStartedAt = now;
      allowance.windowExpiresAt = plusSeconds(now, allowance.windowSeconds);
    }
  } else {
    if (
      (yield* get<string>("settlement_funding_active", allowance.id)) !== attempt.attemptId ||
      (allowance.status !== "active" && allowance.status !== "exhausted")
    )
      problem(409, "allowance-state-conflict");
    allowance.maxAmount = decimal(validAmount(allowance.maxAmount) + validAmount(attempt.amount));
    allowance.availableAmount = decimal(
      validAmount(allowance.availableAmount) + validAmount(attempt.amount),
    );
    if (attempt.extendSeconds > 0) {
      if (!allowance.windowExpiresAt || !allowance.windowStartedAt) invalidSpec();
      allowance.windowExpiresAt = plusSeconds(allowance.windowExpiresAt, attempt.extendSeconds);
      allowance.windowSeconds =
        (validTime(allowance.windowExpiresAt).ms - validTime(allowance.windowStartedAt).ms) / 1000;
    }
    if (settlement) yield* settlement.reactivateFunded(allowance, now);
    else if (allowance.status === "exhausted" && validAmount(allowance.availableAmount) > 0n)
      throw new Error("Async exhausted top-up requires Settlement for reactivation");
    yield* remove("settlement_funding_active", allowance.id);
  }
  allowance.nextAction = null;
  allowance.failureMessage = null;
  attempt.status = "confirmed";
  yield* put("allowance", allowance.id, allowance);
  yield* syncAllowanceExpiry(allowance.id, previousExpiresAt, allowance);
  yield* put("settlement_funding", attempt.attemptId, attempt);
}

/** Operator-only entry point. The caller verifies processor authenticity before invoking this. */
export async function confirmFunding(
  settlement: Settlement,
  store: Store,
  organization: string,
  event: FundingEvent,
): Promise<Allowance | null> {
  const at = validTime(event.at).canonical;
  if (event.outcome !== "confirmed" && event.outcome !== "failed") invalidSpec();
  if (
    event.principal !== organization ||
    !identifier(event.allowanceId) ||
    !identifier(event.attemptId) ||
    !/^(0|[1-9][0-9]{0,25})(\.[0-9]{1,8})?$/.test(event.amount) ||
    !validAssetCode(event.asset)
  )
    invalidSpec();
  return store.transact(organization, function* () {
    const attempt = yield* get<FundingAttempt>("settlement_funding", event.attemptId);
    if (
      !attempt ||
      attempt.organization !== organization ||
      attempt.allowanceId !== event.allowanceId ||
      attempt.amount !== event.amount ||
      attempt.asset !== event.asset
    )
      problem(409, "allowance-state-conflict");
    const allowance = yield* get<Allowance>("allowance", attempt.allowanceId);
    if (!allowance) throw new Error("Missing funding allowance");
    if (attempt.status !== "pending") return null;
    if (event.outcome === "confirmed") yield* confirmAttempt(attempt, allowance, at, settlement);
    else {
      attempt.status = "failed";
      attempt.detail = validDetail(event.detail ?? "Funding failed");
      allowance.nextAction = null;
      allowance.failureMessage = attempt.detail;
      if (attempt.kind === "open") {
        allowance.status = "closed";
        allowance.settlement = {
          settledAt: at,
          closeReason: "funding_failed",
          finalAmount: "0",
          taxAmount: "0",
          billedAmount: "0",
          refundedAmount: "0",
          receiptUrl: null,
        };
      } else yield* remove("settlement_funding_active", allowance.id);
      yield* put("settlement_funding", attempt.attemptId, attempt);
      yield* put("allowance", allowance.id, allowance);
    }
    return allowance;
  });
}

/** Cancel a pending checkout before close. Late notifications remain tied to its cancelled ID. */
export function* cancelFunding(
  id: string,
  now: string,
  closeKey: string,
  closeDigest: string,
): Transaction<Allowance | null> {
  now = validTime(now).canonical;
  const allowance = yield* get<Allowance>("allowance", id);
  if (!allowance) problem(404, "not-found");
  const activeId = yield* get<string>("settlement_funding_active", id);
  if (activeId) {
    const attempt = yield* get<FundingAttempt>("settlement_funding", activeId);
    if (!attempt) throw new Error("Missing active funding attempt");
    attempt.status = "cancelled";
    attempt.detail = "Funding was cancelled";
    yield* put("settlement_funding", activeId, attempt);
    yield* remove("settlement_funding_active", id);
    allowance.nextAction = null;
    yield* put("allowance", id, allowance);
  }
  if (allowance.status !== "pending") return null;
  const initialId = yield* get<string>("settlement_funding_initial", id);
  const initial = initialId ? yield* get<FundingAttempt>("settlement_funding", initialId) : null;
  if (initial?.status !== "pending") throw new Error("Missing initial funding attempt");
  initial.status = "cancelled";
  initial.detail = "Funding was cancelled";
  allowance.status = "closed";
  allowance.nextAction = null;
  allowance.failureMessage = initial.detail;
  allowance.settlement = {
    settledAt: now,
    closeReason: "client_requested",
    finalAmount: "0",
    taxAmount: "0",
    billedAmount: "0",
    refundedAmount: "0",
    receiptUrl: null,
  };
  yield* put("settlement_funding", initial.attemptId, initial);
  yield* put("allowance", id, allowance);
  yield* put("replay", closeKey, { digest: closeDigest, profile: "settlement", kind: "close", id });
  return allowance;
}
