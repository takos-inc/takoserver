import { advanceWalletStatements } from "../src/billing/ledger.ts";
import { YEN } from "../src/billing/wallet.ts";
import type { Store } from "../src/storage/transaction.ts";
import { rejectCode } from "./host-contract.ts";
import {
  buyer,
  completed,
  nextEnd,
  organization,
  renewal,
  renewalFixture,
  work,
} from "./runtime-renewal-fixture.ts";

const orderId = "order-1";
const pending = "next-runner";
const measured = "2026-02-14T00:00:02.000Z";
const stopped = "2026-02-14T00:00:03.000Z";

// A separate named organization exercises the prepaid path alongside the USD
// restore. Every call constructs fresh services. Only the Store survives a restart.
export async function restoreWallet(
  store: Store,
  action: "seed" | "read" | "reconcile" | "verify",
) {
  const f = renewalFixture(store);
  const statements = (at: string) => advanceWalletStatements(store, organization, at, 0);
  const reserve = (id: string, at: string) =>
    f.ledger.reserve(buyer, organization, {
      id,
      at,
      service: "management",
      meter: "hosted-runner",
      appId: null,
      priceVersion: "yen-v1",
      amountMicros: 20 * YEN,
    });
  const authorization = () => f.checkout.runtimeAuthorization(buyer, organization);
  if (action === "seed") {
    await f.credit(500);
    await f.approve(await f.quote(["management", "runtime"]));
    const allowance = await authorization();
    await (await f.charge(allowance.id, "app", 80 * YEN)).settle(completed);
    await reserve("first-runner", work);
    await f.ledger.settle(buyer, organization, "first-runner", 20 * YEN, completed);
    f.time(renewal);
    await f.renew();
    await statements(renewal);
    await reserve(pending, renewal);
  }
  const closed = action === "reconcile" || action === "verify";
  f.time(action === "verify" ? nextEnd : measured);
  const approved = await f.checkout.status(buyer, organization, orderId);
  if (action === "reconcile") {
    // Do not re-seed any missing state, especially the pending reservation.
    // Replay the deposit, exact approval and monthly wake before reporting usage.
    await f.credit(500);
    await f.approve(approved.order);
    await f.renew();
    if (f.calls.length) throw new Error("Renewal backing was requested twice");
    for (let attempt = 0; attempt < 2; attempt++) {
      await f.ledger.settle(buyer, organization, pending, 8 * YEN, measured);
    }
    f.time(stopped);
    for (const service of ["management", "runtime"] as const) {
      await f.checkout.cancel(buyer, organization, { operationId: `stop-${service}`, service });
    }
    f.time(nextEnd);
    if ((await f.renew()) !== null || (await statements(nextEnd)) !== null) {
      throw new Error("An extra period survived cancellation");
    }
  }
  const at = closed ? nextEnd : measured;
  const state = await f.status();
  const usage = await f.ledger.usageBreakdown(buyer, organization, at);
  if (closed) await rejectCode(authorization(), "not-found");
  const grant = closed ? null : await authorization();
  return {
    order: {
      state: approved.state,
      approvedAt: approved.order.approvedAt,
      policy: approved.order.terms.runtimeAllowance?.renewal,
      originalMaximum: approved.order.terms.runtimeAllowance?.maximumAmount,
      monthlyLimit: approved.order.consent.maximumMicros,
    },
    active: state.active,
    wallet: state.wallet,
    history: usage.walletHistory,
    runtime: grant
      ? {
          id: grant.id,
          maximum: grant.maximumAmount,
          replenished: state.runtimeRenewal?.replenishedAmount,
        }
      : null,
  };
}
