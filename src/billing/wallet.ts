import { recordFunding } from "./wallet-history.ts";
import { canonical, identifier } from "../core/json.ts";
import { invalid, Problem } from "../core/problem.ts";
import { get, put, type Transaction } from "../storage/transaction.ts";

const STATE = "billing-wallet-jpy-v1";
const CREDITS = "billing-wallet-credits-v1";
const PAYMENTS = "billing-wallet-payments-v1";
const FEES = "billing-wallet-base-v1";
const REVIEWS = "billing-wallet-reviews-v1";
export const YEN = 1_000_000;

export type WalletCredit = {
  organization: string;
  operationId: string;
  paymentId: string;
  currency: "JPY";
  amountMicros: number;
};
type PostedCredit = { credit: WalletCredit; reversed: boolean; reviewId?: string };
type Balance = {
  organization: string;
  // Net may become negative only after a confirmed reversal, never on admission.
  net: number;
  reserved: number;
  openReversals?: number;
  fundingSequence?: number;
  fundedThrough: string | null;
  suspended: boolean;
};
export type WalletStatus = {
  currency: "JPY";
  monthlyBaseMicros: number;
  balanceMicros: number;
  reservedMicros: number;
  availableMicros: number;
  deficitMicros: number;
  fundedThrough: string | null;
  suspended: boolean;
};

export function wholeYen(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value % YEN === 0;
}
function money(value: number) {
  if (!Number.isSafeInteger(value)) invalid();
  return value;
}
function timestamp(value: string): void {
  if (!Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) invalid();
}
function conflict(): never {
  throw new Problem(409, "wallet-conflict");
}
function unavailable(): never {
  throw new Problem(409, "wallet-unavailable");
}
function verify(state: Balance) {
  if (
    !identifier(state.organization) ||
    !Number.isSafeInteger(state.net) ||
    !Number.isSafeInteger(state.reserved) ||
    state.reserved < 0 ||
    typeof state.suspended !== "boolean" ||
    (state.fundingSequence !== undefined &&
      (!Number.isSafeInteger(state.fundingSequence) || state.fundingSequence < 0)) ||
    (state.openReversals !== undefined &&
      (!Number.isSafeInteger(state.openReversals) ||
        state.openReversals < 0 ||
        state.suspended !== state.openReversals > 0)) ||
    (!state.suspended && state.net < state.reserved)
  )
    conflict();
  if (state.fundedThrough !== null) timestamp(state.fundedThrough);
}
function* read(): Transaction<Balance | null> {
  const state = yield* get<Balance>(STATE, "current");
  if (state) verify(state);
  return state;
}
function* write(state: Balance): Transaction<void> {
  verify(state);
  yield* put(STATE, "current", state);
}
function* required(): Transaction<Balance> {
  return (yield* read()) ?? unavailable();
}
export function* hasWallet(): Transaction<boolean> {
  return (yield* read()) !== null;
}
export function* walletStatus(
  monthlyBaseMicros: number,
  at: string,
  organization?: string,
): Transaction<WalletStatus> {
  if (!wholeYen(monthlyBaseMicros)) invalid();
  return { ...(yield* walletBalance(at, organization)), monthlyBaseMicros };
}

/** Cash readback never supplies a new subscription price. */
export function* walletBalance(
  at: string,
  organization?: string,
): Transaction<Omit<WalletStatus, "monthlyBaseMicros">> {
  timestamp(at);
  const state = yield* read();
  if (state && organization !== undefined && state.organization !== organization) conflict();
  const net = state?.net ?? 0,
    reserved = state?.reserved ?? 0;
  return {
    currency: "JPY",
    balanceMicros: Math.max(0, net),
    reservedMicros: reserved,
    availableMicros: state?.suspended ? 0 : Math.max(0, net - reserved),
    deficitMicros: Math.max(0, -net),
    fundedThrough: state?.fundedThrough ?? null,
    suspended: state?.suspended ?? false,
  };
}

function validateCredit(c: WalletCredit) {
  if (
    !identifier(c.organization) ||
    !identifier(c.operationId) ||
    !identifier(c.paymentId) ||
    c.currency !== "JPY" ||
    !wholeYen(c.amountMicros) ||
    Object.keys(c).length !== 5
  )
    invalid();
}

export function* acceptsYenWallet(): Transaction<boolean> {
  const account = yield* get<{ consent: { currency: string } }>("billing-account", "current");
  if (account !== null) return account.consent.currency === "JPY";
  return (yield* get("billing-collection-v1", "current")) === null;
}

function emptyBalance(organization: string): Balance {
  return { organization, net: 0, reserved: 0, fundedThrough: null, suspended: false };
}

/** An explicit inbound JPY instruction fixes this organization's wallet
 * currency before any external collection. It creates no credit, paid
 * period, subscription or spending authority. */
export function* openYenWallet(organization: string): Transaction<void> {
  if (!identifier(organization)) invalid();
  if (!(yield* acceptsYenWallet())) conflict();
  const state = yield* read();
  if (state && state.organization !== organization) conflict();
  if (!state) yield* write(emptyBalance(organization));
}

/** Only the operator's verified receipt handler may enter these transactions. */
export function* creditWallet(
  input: WalletCredit,
  postedAt: string | null = null,
): Transaction<void> {
  const credit = structuredClone(input);
  validateCredit(credit);
  const { organization, operationId, paymentId, amountMicros } = credit;
  if (!(yield* acceptsYenWallet())) conflict();
  const old = yield* get<PostedCredit>(CREDITS, operationId);
  const linked = yield* get<string>(PAYMENTS, paymentId);
  const existing = yield* read();
  if (existing && existing.organization !== organization) conflict();
  if (old || linked !== null) {
    if (!existing || !old || linked !== operationId || canonical(old.credit) !== canonical(credit))
      conflict();
    return; // A late success cannot reopen a reversed payment.
  }
  const state = existing ?? emptyBalance(organization);
  state.net = money(state.net + amountMicros);
  state.fundingSequence = money((state.fundingSequence ?? 0) + 1);
  yield* recordFunding(state.fundingSequence, { kind: "deposit", amountMicros, postedAt });
  yield* put(CREDITS, operationId, { credit, reversed: false } satisfies PostedCredit);
  yield* put(PAYMENTS, paymentId, operationId);
  yield* write(state);
}

export function* reverseWallet(
  input: WalletCredit,
  postedAt: string | null = null,
): Transaction<void> {
  const credit = structuredClone(input);
  validateCredit(credit);
  const state = yield* required();
  const old = yield* get<PostedCredit>(CREDITS, credit.operationId);
  if (
    state.organization !== credit.organization ||
    !old ||
    canonical(old.credit) !== canonical(credit) ||
    (yield* get<string>(PAYMENTS, credit.paymentId)) !== credit.operationId
  )
    conflict();
  if (old.reversed) return;
  // Preserve every outstanding hold. Recovery of incurred costs must still
  // be possible, but a dispute is never new spending authority.
  state.net = money(state.net - credit.amountMicros);
  state.fundingSequence = money((state.fundingSequence ?? 0) + 1);
  yield* recordFunding(state.fundingSequence, {
    kind: "reversal",
    amountMicros: credit.amountMicros,
    postedAt,
  });
  // A legacy suspension without a count needs independent reconciliation.
  if (!state.suspended || state.openReversals !== undefined)
    state.openReversals = money((state.openReversals ?? 0) + 1);
  state.suspended = true;
  yield* put(CREDITS, credit.operationId, { credit, reversed: true } satisfies PostedCredit);
  yield* write(state);
}

export type ReversalReview = {
  organization: string;
  operationId: string;
  paymentId: string;
  reviewId: string;
};

/**
 * Issuer-only recovery after independent local review. A payment reversal
 * stays final. The review restores no money, methods, contracts or budgets.
 */
export function* resolveWalletReversal(
  review: ReversalReview,
  authorize: (review: Readonly<ReversalReview>) => Transaction<boolean>,
): Transaction<void> {
  const proof = structuredClone(review);
  if (
    Object.keys(proof).length !== 4 ||
    !identifier(proof.reviewId) ||
    !identifier(proof.organization) ||
    !identifier(proof.operationId) ||
    !identifier(proof.paymentId)
  )
    invalid();
  const state = yield* required();
  const old = yield* get<PostedCredit>(CREDITS, proof.operationId);
  if (
    state.organization !== proof.organization ||
    !old?.reversed ||
    old.credit.operationId !== proof.operationId ||
    old.credit.paymentId !== proof.paymentId ||
    old.credit.organization !== proof.organization ||
    (yield* get<string>(PAYMENTS, proof.paymentId)) !== proof.operationId
  )
    conflict();
  if ((yield* authorize(Object.freeze(proof))) !== true) throw new Problem(403, "forbidden");
  const previous = yield* get<ReversalReview>(REVIEWS, proof.reviewId);
  if (old.reviewId !== undefined || previous) {
    if (old.reviewId !== proof.reviewId || !previous || canonical(previous) !== canonical(proof))
      conflict();
    return;
  }
  if (!state.suspended || !state.openReversals || state.net < state.reserved)
    throw new Problem(409, "wallet-unavailable");
  state.openReversals--;
  state.suspended = state.openReversals !== 0;
  yield* put(CREDITS, proof.operationId, {
    ...old,
    reviewId: proof.reviewId,
  } satisfies PostedCredit);
  yield* put(REVIEWS, proof.reviewId, proof);
  yield* write(state);
}

export type WalletPeriod = { start: string; end: string; baseChargeMicros?: number };
export function* fundWalletPeriod(
  organization: string,
  p: WalletPeriod,
  monthlyBaseMicros: number,
): Transaction<void> {
  if (!wholeYen(monthlyBaseMicros)) invalid();
  timestamp(p.start);
  timestamp(p.end);
  if (p.end <= p.start) invalid();
  const state = yield* required();
  if (!identifier(organization) || state.organization !== organization || state.suspended)
    unavailable();
  const receipt = yield* get<{ end: string; amountMicros: number }>(FEES, p.start);
  if (receipt || p.baseChargeMicros !== undefined) {
    if (
      !receipt ||
      receipt.amountMicros !== monthlyBaseMicros ||
      p.baseChargeMicros !== monthlyBaseMicros ||
      receipt.end !== p.end ||
      state.fundedThrough !== p.end
    )
      conflict();
    return;
  }
  if (state.fundedThrough !== null && p.start < state.fundedThrough) conflict();
  if (state.net - state.reserved < monthlyBaseMicros) throw new Problem(409, "wallet-insufficient");
  state.net -= monthlyBaseMicros;
  state.fundedThrough = p.end;
  p.baseChargeMicros = monthlyBaseMicros;
  yield* put(FEES, p.start, { end: p.end, amountMicros: monthlyBaseMicros });
  yield* write(state);
}
export function* requireBaseReceipt(p: WalletPeriod, monthlyBaseMicros: number): Transaction<void> {
  const receipt = yield* get<{ end: string; amountMicros: number }>(FEES, p.start);
  if (
    p.baseChargeMicros !== monthlyBaseMicros ||
    !receipt ||
    receipt.amountMicros !== monthlyBaseMicros ||
    receipt.end !== p.end
  )
    unavailable();
}

export function* reserveWallet(
  organization: string,
  p: WalletPeriod,
  monthlyBaseMicros: number,
  amountMicros: number,
): Transaction<void> {
  if (money(amountMicros) <= 0) invalid();
  const state = yield* required();
  if (state.organization !== organization || state.suspended || state.fundedThrough !== p.end)
    unavailable();
  yield* requireBaseReceipt(p, monthlyBaseMicros);
  if (state.net - state.reserved < amountMicros) throw new Problem(409, "wallet-insufficient");
  state.reserved = money(state.reserved + amountMicros);
  yield* write(state);
}

export function* finishWallet(reserved: number, charged: number): Transaction<void> {
  const state = yield* required();
  if (money(reserved) <= 0 || money(charged) < 0 || charged > reserved || reserved > state.reserved)
    conflict();
  state.reserved -= reserved;
  state.net = money(state.net - charged);
  yield* write(state);
}
