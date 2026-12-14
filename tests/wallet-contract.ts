import {
  BillingLedger,
  activateCheckout,
  advanceWalletStatements,
  renewActiveWallet,
  cancelCheckout,
  checkoutState,
  type Consent,
  type ReservationRequest,
  type Service,
} from "../src/billing/ledger.ts";
import { collectPostpaidInvoice } from "../src/billing/payment.ts";
import {
  creditWallet,
  openYenWallet,
  reverseWallet,
  walletStatus,
  YEN,
} from "../src/billing/wallet.ts";
import type { Authorize } from "../src/core/access.ts";
import type { Store } from "../src/storage/transaction.ts";
import { rejectCode } from "./host-contract.ts";

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
const start = "2026-01-31T09:03:00.000Z";
const activation = "2026-01-31T09:03:07.123Z";
const work = "2026-02-01T10:00:00.000Z";
const feb = "2026-02-28T09:03:00.000Z";
const mar = "2026-03-31T09:03:00.000Z";
const apr = "2026-04-30T09:03:00.000Z";
export const base = 100 * YEN;
export function walletFixture(store: Store, organization: string, maxYen = 200) {
  const owner = { organization, actor: "owner", sessionId: null };
  const authorize: Authorize = function* (p) {
    yield* [];
    return { write: p.actor === "owner", billing: p.actor === "owner" };
  };
  const ledger = new BillingLedger(store, authorize);
  const consent: Consent = {
    currency: "JPY",
    minimumMicros: 0,
    monthlyBaseMicros: base,
    maximumMicros: maxYen * YEN,
    priceVersion: "january",
    taxMode: "inclusive",
    paymentMethodId: "saved",
  };
  const credit = (amount: number, id = "origin") => ({
    organization,
    currency: "JPY" as const,
    operationId: "fund-" + id,
    paymentId: "payment-" + id,
    amountMicros: amount * YEN,
  });
  const fund = (amount: number, id?: string) =>
    store.transact(organization, () => creditWallet(credit(amount, id)));
  const reverse = (amount: number, id?: string) =>
    store.transact(organization, () => reverseWallet(credit(amount, id)));
  const wallet = (at = activation) =>
    store.transact(organization, () => walletStatus(base, at, organization));
  const activate = (services: Service[], revision = 0, at = activation, agreement = consent) =>
    store.transact(organization, () =>
      activateCheckout(agreement, services, at, revision, "order-" + revision, organization),
    );
  const stop = (service: Service, at: string) =>
    store.transact(organization, () => cancelCheckout(service, at));
  const reserve = (id: string, service: Service, yen: number, at = work) => {
    const input: ReservationRequest = {
      id,
      service,
      at,
      priceVersion: consent.priceVersion,
      amountMicros: yen * YEN,
      meter: service === "management" ? "hosted-runner" : "resource",
      appId: service === "management" ? null : "app",
    };
    return ledger.reserve(owner, organization, input);
  };
  const renew = (at: string) =>
    store.transact(organization, () => renewActiveWallet(organization, at));
  const access = (service: Service, at: string) =>
    ledger.serviceFunded(owner, organization, service, at);
  return {
    owner,
    ledger,
    consent,
    credit,
    fund,
    reverse,
    wallet,
    activate,
    stop,
    reserve,
    renew,
    access,
  };
}

/** Same transaction contract in memory, in a real SQLite Durable Object and in PostgreSQL. */
export async function walletContract(store: Store, organization: string) {
  const {
    owner,
    ledger,
    consent,
    credit,
    fund,
    reverse,
    wallet,
    activate,
    stop,
    reserve,
    renew,
    access,
  } = walletFixture(store, organization);
  await rejectCode(ledger.consent(owner, organization, "direct", consent), "billing-conflict");
  await rejectCode(activate(["management"]), "wallet-unavailable");
  check(!(await access("management", activation)), "No paid access before activation");
  check(
    (await store.transact(organization, () => checkoutState(activation))).revision === 0,
    "No order on failure",
  );
  // Reproduce the period between confirmation and a payment result. A
  // fresh postpaid account cannot take over this organization in that gap.
  await store.transact(organization, () => openYenWallet(organization));
  await store.transact(organization, () => openYenWallet(organization));
  const before = await wallet();
  check(
    before.balanceMicros === 0 && before.reservedMicros === 0 && before.fundedThrough === null,
    "Opening a wallet grants no paid service",
  );
  await rejectCode(
    ledger.consent(owner, organization, "racing-usd", {
      currency: "USD",
      minimumMicros: YEN,
      maximumMicros: 10 * YEN,
      taxMode: "inclusive",
      priceVersion: "legacy",
      paymentMethodId: "saved",
    }),
    "billing-conflict",
  );
  check(
    (await store.transact(organization, () => checkoutState(activation))).consent === null,
    "A top-up never starts a subscription",
  );
  await Promise.all([fund(500), fund(500)]);
  check((await wallet()).balanceMicros === 500 * YEN, "An acknowledged deposit is not duplicated");
  await rejectCode(fund(501), "wallet-conflict");
  await rejectCode(
    store.transact(organization, () => creditWallet({ ...credit(500), operationId: "second" })),
    "wallet-conflict",
  );
  await activate(["management"]);
  check(await access("management", activation), "Official management starts with zero Runner use");
  check(!(await access("runtime", activation)), "No implicit runtime");
  check((await wallet()).availableMicros === 400 * YEN, "Management alone pays the fee");
  await activate(["runtime"], 1);
  check((await wallet()).availableMicros === 400 * YEN, "One shared base");
  await rejectCode(
    ledger.start(owner, organization, "direct-start", "runtime", work),
    "billing-conflict",
  );
  await rejectCode(
    ledger.start({ ...owner, actor: "guest" }, organization, "guest-start", "runtime", feb),
    "forbidden",
  );
  const concurrent = await Promise.allSettled([
    reserve("a", "management", 100),
    reserve("b", "runtime", 100),
  ]);
  const winners = concurrent.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  check(
    winners.length === 1 &&
      concurrent.some((r) => r.status === "rejected" && r.reason?.code === "billing-limit"),
    "Both services share the remaining monthly budget",
  );
  check((await wallet()).reservedMicros === 100 * YEN, "One outstanding hold");
  await ledger.release(owner, organization, winners[0]!.id);
  await Promise.all([reserve("runner", "management", 20), reserve("app", "runtime", 80)]);
  await rejectCode(ledger.close(owner, organization, start, feb), "billing-conflict");
  await ledger.settle(owner, organization, "runner", 20 * YEN, work);
  const settled = await ledger.settle(owner, organization, "app", 90 * YEN, work);
  check(settled.absorbedMicros === 10 * YEN, "Overshoot absorbed by operator");
  await ledger.settle(owner, organization, "app", 90 * YEN, work);
  const usage = await ledger.usageBreakdown(owner, organization, work);
  check(
    usage.currency === "JPY" &&
      usage.baseChargeMicros === base &&
      usage.projectedMicros === 200 * YEN &&
      usage.minimumAdjustmentMicros === 0 &&
      usage.byService.management.usageMicros === 20 * YEN &&
      usage.byService.runtime.usageMicros === 80 * YEN,
    "One fee plus two usage lines",
  );
  const paid = await wallet(work);
  check(
    paid.balanceMicros === 300 * YEN && paid.reservedMicros === 0 && paid.fundedThrough === feb,
    "500 - 100 - 20 - 80",
  );
  check(
    !(await access("management", feb)) && !(await access("runtime", feb)),
    "No renewal on read",
  );
  await rejectCode(reserve("expired", "management", 1, feb), "wallet-unavailable");
  const receipt = await ledger.close(owner, organization, start, feb);
  check(
    receipt.totalMicros === 200 * YEN &&
      receipt.lineCount === 2 &&
      receipt.payment === "paid" &&
      receipt.paymentIntentKey === null &&
      receipt.baseChargeMicros === base,
    "Deposits are not usage",
  );
  let calls = 0;
  const unexpected = async (): Promise<never> => {
    calls++;
    throw new Error("No postpaid collection");
  };
  await collectPostpaidInvoice(ledger, owner, organization, start, "pay", {
    lookup: unexpected,
    collect: unexpected,
  });
  check(
    calls === 0 && (await wallet(feb)).availableMicros === 300 * YEN,
    "Prepayment is never collected twice",
  );
  await Promise.all([renew(feb), renew(feb)]);
  check(
    (await wallet(feb)).availableMicros === 200 * YEN && (await access("management", feb)),
    "One February renewal",
  );
  await stop("runtime", "2026-03-01T00:00:00.000Z");
  check(
    (await renew(mar)) === apr && (await wallet(mar)).balanceMicros === 100 * YEN,
    "Management alone renews without Runner",
  );
  const idle = await ledger.close(owner, organization, feb, mar);
  check(
    idle.totalMicros === base && idle.usageMicros === 0 && idle.lineCount === 0,
    "Idle invoice contains the base once",
  );
  await reserve("prior", "management", 40, mar);
  await rejectCode(renew(apr), "wallet-insufficient");
  check(!(await access("management", apr)), "Old holds cannot fund new service");
  await ledger.release(owner, organization, "prior");
  await stop("management", "2026-04-30T09:04:00.000Z");
  check(
    (await renew("2026-05-01T00:00:00.000Z")) === null &&
      (await wallet(apr)).availableMicros === 100 * YEN,
    "No renewal after cancellation",
  );
  await reverse(500);
  await reverse(500);
  await fund(500);
  check(
    (await advanceWalletStatements(store, organization, apr, 60)) === Date.parse(apr) + 60_000,
    "Unfinished statement waits for reporting delay",
  );
  check(
    (await advanceWalletStatements(store, organization, "2026-04-30T09:04:00.000Z", 60)) === null,
    "Last statement closes after cancellation",
  );
  const history = (await ledger.usageBreakdown(owner, organization, "2026-05-01T00:00:00.000Z"))
    .walletHistory;
  check(
    history && history.statements.length === 3 && history.funding.length === 2,
    "Three prepaid months and two cash entries",
  );
  const [latest, quiet, combined] = history.statements;
  check(
    latest?.start === mar &&
      latest.totalMicros === base &&
      latest.releasedMicros === 40 * YEN &&
      quiet?.start === feb &&
      quiet.totalMicros === base &&
      quiet.releasedMicros === 0,
    "Idle months exclude released holds",
  );
  check(
    combined?.start === start &&
      combined.baseMicros === base &&
      combined.managementMicros === 20 * YEN &&
      combined.runtimeMicros === 80 * YEN &&
      combined.releasedMicros === 100 * YEN &&
      combined.totalMicros === 200 * YEN,
    "Combined charge excludes unused reservations",
  );
  check(
    history.funding[0]?.kind === "reversal" &&
      history.funding[1]?.kind === "deposit" &&
      history.funding.every((line) => line.amountMicros === 500 * YEN) &&
      !JSON.stringify(history).includes("payment-origin"),
    "No duplicate deposit, reversal or private identifiers",
  );
  const disputed = await wallet(apr);
  check(
    disputed.suspended && disputed.deficitMicros === 400 * YEN && disputed.availableMicros === 0,
    "Reversed funds remain unavailable after a stale success",
  );
}
