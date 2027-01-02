import { expect, test } from "bun:test";
import { ORDER } from "../src/billing/approved-rates.ts";
import type { CheckoutOrder } from "../src/billing/checkout.ts";
import type { Service } from "../src/billing/ledger.ts";
import { put, scan } from "../src/storage/transaction.ts";
import { agreement } from "./threshold-contract.ts";
import { firstMonth, org, rig, secondMonth, thirdMonth, who } from "./threshold-raise-rig.ts";

test("a raise while apps run lets use continue past the old limit, without a charge or a rewritten order", async () => {
  const f = rig();
  const order = await f.buy(["management", "runtime"], 3_000_000);
  const app = await f.resource();
  await f.spend(app, "99999999");
  await expect(f.spend(app, "2")).rejects.toMatchObject({ status: 409 });
  const approved = await f.read<CheckoutOrder>(ORDER, order.id);

  const review = await f.raise(5_000_000);

  expect(review).toMatchObject({
    previousMaximumMicros: 3_000_000,
    maximumMicros: 5_000_000,
    active: { management: true, runtime: true },
    activeOrders: { management: order.id, runtime: order.id },
  });
  expect(await f.limit()).toBe(5_000_000);
  expect(await f.allowance()).toMatchObject({
    status: "active",
    maxAmount: "3",
    chargedAmount: "0.99999999",
    availableAmount: "2.00000001",
  });
  expect((await f.checkout.runtimeAuthorization(who, org)).maximumAmount).toBe("3");
  expect(await f.read<CheckoutOrder>(ORDER, order.id)).toEqual(approved);
  expect(f.payments).toEqual(["2"]);
  // Exactly the added two dollars and the unused last unit are available.
  await expect(f.spend(app, "200000002")).rejects.toMatchObject({ status: 409 });
  await f.spend(app, "200000001");
  await expect(f.spend(app, "1")).rejects.toMatchObject({ status: 409 });
  expect((await f.checkout.approve(who, org, agreement(order))).state).toBe("approved");
});

test("a raise restarts an exhausted Allowance and closes its stop", async () => {
  const f = rig();
  await f.buy(["runtime"], 3_000_000);
  const app = await f.resource();
  await f.spend(app, "100000000");
  const stopped = await f.allowance();
  expect(stopped).toMatchObject({ availableAmount: "0" });
  // Uncapped readings of an older path can leave the Allowance stopped.
  await f.store.transact(org, function* () {
    yield* put("allowance", stopped.id, {
      ...stopped,
      status: "exhausted",
      stoppedAt: f.clock.at,
    });
    yield* put("settlement_stop", `${stopped.id}:${f.clock.at}`, {
      start: f.clock.at,
      end: null,
      remaining: "0",
    });
  });
  await expect(f.checkout.runtimeAuthorization(who, org)).rejects.toMatchObject({ status: 404 });
  f.later(3_600_000);
  expect(await f.raise(4_000_000)).not.toBeNull();
  expect(await f.allowance()).toMatchObject({
    status: "active",
    stoppedAt: null,
    maxAmount: "2",
    availableAmount: "1",
  });
  const stops = await f.store.transact(org, () =>
    scan<{ start: string; end: string | null }>("settlement_stop", `${stopped.id}:`, null, 8),
  );
  expect(stops.map((row) => row.value.end)).toEqual([f.clock.at]);
  expect((await f.checkout.runtimeAuthorization(who, org)).maximumAmount).toBe("2");
  await f.spend(app, "100000000");
});

test("two raises in one month, then the next month opens with the full new limit to the last decimal", async () => {
  const f = rig();
  const order = await f.buy(["management", "runtime"], 3_000_000);
  const app = await f.resource();
  await f.spend(app, "99999999");
  await f.raise(5_000_000);
  await f.spend(app, "150000003");
  f.later(1000);
  const second = await f.raise(9_500_000);
  expect(second?.previousMaximumMicros).toBe(5_000_000);
  await f.spend(app, "400000000");
  expect(await f.allowance()).toMatchObject({
    maxAmount: "7.5",
    chargedAmount: "6.50000002",
    availableAmount: "0.99999998",
  });
  expect((await f.grant()).orderId).toBe(order.id);

  f.clock.at = secondMonth;
  await f.advance();
  // The closed month is billed with the base of the next one, past the first limit.
  expect(f.payments).toEqual(["2", "8.50000002"]);
  const invoice = await f.ledger.invoice(who, org, firstMonth);
  expect([invoice.totalMicros, invoice.totalSubmicros]).toEqual([8_500_000, 2]);
  expect(await f.allowance()).toMatchObject({
    status: "active",
    maxAmount: "14.00000002",
    chargedAmount: "6.50000002",
    availableAmount: "7.5",
  });
  expect((await f.grant()).monthly).toMatchObject({
    earlier: "6.50000002",
    current: "0",
    replenishedAmount: "6.50000002",
  });
  await expect(f.spend(app, "750000001")).rejects.toMatchObject({ status: 409 });
  await f.spend(app, "750000000");
  expect((await f.allowance()).availableAmount).toBe("0");

  // A third month after a raise in the second restores the limit of that time.
  f.later(1000);
  expect(await f.raise(10_500_000)).not.toBeNull();
  await f.spend(app, "1");
  f.clock.at = thirdMonth;
  await f.advance();
  expect((await f.allowance()).availableAmount).toBe("8.5");
  expect((await f.checkout.current(who, org)).active).toEqual({ management: true, runtime: true });
});

test("orders approved at different limits both stay valid after further raises", async () => {
  const f = rig();
  const management = await f.buy(["management"], 2_000_000);
  expect(await f.raise(12_000_000)).not.toBeNull();
  const runtime = await f.buy(["runtime"], 12_000_000);
  const app = await f.resource();
  await f.spend(app, "1000000000");
  f.clock.at = new Date(Date.parse(f.clock.at) + 1000).toISOString();
  await f.advance();
  for (const maximumMicros of [15_000_000, 16_000_000]) {
    f.later(1000);
    expect(await f.raise(maximumMicros)).toMatchObject({
      activeOrders: { management: management.id, runtime: runtime.id },
    });
  }
  expect((await f.read<CheckoutOrder>(ORDER, management.id))?.consent.maximumMicros).toBe(
    2_000_000,
  );
  expect((await f.read<CheckoutOrder>(ORDER, runtime.id))?.consent.maximumMicros).toBe(12_000_000);
  await f.spend(app, "400000000");
  f.clock.at = secondMonth;
  await f.advance();
  expect((await f.allowance()).availableAmount).toBe("14");
  expect((await f.checkout.current(who, org)).active).toEqual({ management: true, runtime: true });
});

test("management bought after a raise, and its end, keep the raised runtime order valid", async () => {
  const f = rig();
  await f.buy(["runtime"], 3_000_000);
  const app = await f.resource();
  expect(await f.raise(5_000_000)).not.toBeNull();
  f.later(1000);
  const management = await f.buy(["management"], 5_000_000);
  f.later(1000);
  expect(await f.raise(7_000_000)).toMatchObject({ activeOrders: { management: management.id } });
  await f.spend(app, "400000000");
  f.later(1000);
  await f.checkout.cancel(who, org, { operationId: "stop-management", service: "management" });
  f.later(1000);
  expect(await f.raise(8_000_000)).toMatchObject({ activeOrders: { management: null } });
  f.clock.at = secondMonth;
  await f.advance();
  expect((await f.allowance()).availableAmount).toBe("6");
});

test("cancel and sign up again after a raise uses the raised limit once", async () => {
  for (const services of [["runtime"], ["management", "runtime"]] as Service[][]) {
    const f = rig();
    await f.buy(["management", "runtime"], 3_000_000);
    await f.spend(await f.resource(), "50000000");
    expect(await f.raise(5_000_000)).not.toBeNull();
    f.later(1000);
    for (const service of services)
      await f.checkout.cancel(who, org, { operationId: `stop-${service}`, service });
    f.later(1000);
    await expect(
      f.checkout.quote(who, org, {
        services,
        maximumMicros: 3_000_000,
        paymentMethodId: "card_1",
      }),
    ).rejects.toMatchObject({ code: "billing-conflict" });
    const order = await f.buy(services, 5_000_000);
    expect(order.terms.runtimeAllowance?.maximumAmount).toBe("3");
    expect(await f.allowance()).toMatchObject({ maxAmount: "3", availableAmount: "3" });
    // The month still counts the use from before the new agreement.
    const app = await f.resource();
    await expect(f.spend(app, "250000001")).rejects.toMatchObject({ code: "billing-limit" });
    await f.spend(app, "250000000");
    f.later(1000);
    expect(await f.raise(6_000_000)).not.toBeNull();
    expect(await f.allowance()).toMatchObject({ maxAmount: "4", availableAmount: "1.5" });
    expect(f.payments).toEqual(["2"]);
    f.clock.at = secondMonth;
    await f.advance();
    expect(f.payments).toEqual(["2", "5"]);
    expect((await f.allowance()).availableAmount).toBe("4");
  }
});

test("a payment method changed after a raise pays the next month", async () => {
  const f = rig();
  await f.buy(["management", "runtime"], 3_000_000);
  const app = await f.resource();
  await f.raise(5_000_000);
  await f.spend(app, "300000000");
  f.later(1000);
  const card = await f.checkout.reviewThresholdPayment(who, org, "card_2");
  if (!card) throw new Error("Missing card review");
  await f.checkout.applyThresholdPayment(who, org, card);
  f.later(1000);
  expect(await f.raise(6_000_000)).not.toBeNull();
  f.clock.at = secondMonth;
  await f.advance();
  expect(f.payments).toEqual(["2", "5"]);
  expect(f.cards).toEqual(["card_1", "card_2"]);
  expect((await f.allowance()).availableAmount).toBe("4");
});

test("while apps run, only a raise within the bounds of a purchase is offered", async () => {
  const f = rig();
  await f.buy(["management", "runtime"], 5_000_000);
  const app = await f.resource();
  for (const maximumMicros of [
    4_000_000, // lower
    5_000_000, // unchanged
    5_990_000, // less than the smallest amount of the payment method
    1_002_010_000, // more runtime use than one purchase may approve
  ]) {
    expect(await f.checkout.inspectThresholdCap(who, org, maximumMicros)).toBe(false);
    expect(await f.checkout.reviewThresholdCap(who, org, maximumMicros)).toBeNull();
  }
  for (const maximumMicros of [6_000_000, 1_002_000_000])
    expect(await f.checkout.inspectThresholdCap(who, org, maximumMicros)).toBe(true);
  for (const name of ["backing", "replenishment"] as const) {
    f.ready[name] = false;
    expect(await f.checkout.inspectThresholdCap(who, org, 6_000_000)).toBe(false);
    f.ready[name] = true;
  }
  await expect(
    f.checkout.reviewThresholdCap({ ...who, actor: "reader" }, org, 6_000_000),
  ).rejects.toMatchObject({ status: 403 });
  expect(await f.raise(1_002_000_000)).not.toBeNull();
  expect(await f.checkout.inspectThresholdCap(who, org, 1_003_000_000)).toBe(false);
  // A charge that is due or whose outcome is unknown keeps the present answer.
  await f.spend(app, "1000000000");
  expect(await f.checkout.inspectThresholdCap(who, org, 1_001_000_000)).toBe(false);
  const g = rig();
  await g.buy(["runtime"], 13_000_000);
  await g.spend(await g.resource(), "1000000000");
  expect((await g.checkout.current(who, org)).collection?.state).toBe("due");
  expect(await g.checkout.reviewThresholdCap(who, org, 14_000_000)).toBeNull();
  g.ready.rail = false;
  await g.advance();
  expect((await g.checkout.current(who, org)).collection?.pendingAmount).toBe("10");
  expect(await g.checkout.reviewThresholdCap(who, org, 14_000_000)).toBeNull();
  g.ready.rail = true;
  g.later(120_000);
  await g.advance();
  expect(await g.raise(14_000_000)).not.toBeNull();
});

test("repeated, lost, stale, foreign and concurrent applies never raise twice", async () => {
  const f = rig();
  await f.buy(["management", "runtime"], 3_000_000);
  const app = await f.resource();
  const person = { ...who, sessionId: "one" };
  const first = await f.checkout.reviewThresholdCap(person, org, 5_000_000);
  const second = await f.checkout.reviewThresholdCap(person, org, 6_000_000);
  if (!first || !second) throw new Error("Missing review");
  await expect(f.checkout.applyThresholdCap(person, org, first)).rejects.toMatchObject({
    code: "billing-conflict",
  });
  for (const other of [
    { ...person, actor: "other" },
    { ...person, sessionId: "two" },
  ])
    await expect(f.checkout.applyThresholdCap(other, org, second)).rejects.toMatchObject({
      status: 409,
    });
  await expect(
    f.checkout.applyThresholdCap({ ...person, organization: "other" }, org, second),
  ).rejects.toMatchObject({ status: 403 });
  // Use settles between review and apply while apps run; the review stays valid.
  await f.spend(app, "40000000");
  const outcomes = await Promise.allSettled([
    f.checkout.applyThresholdCap(person, org, second),
    f.checkout.applyThresholdCap(person, org, second),
  ]);
  expect(outcomes.map((row) => row.status).sort()).toEqual(["fulfilled", "rejected"]);
  // The answer was lost; the same apply again changes nothing.
  await expect(f.checkout.applyThresholdCap(person, org, second)).rejects.toMatchObject({
    code: "billing-conflict",
  });
  expect(await f.limit()).toBe(6_000_000);
  expect(await f.allowance()).toMatchObject({ maxAmount: "4", availableAmount: "3.6" });
  const stale = await f.checkout.reviewThresholdCap(person, org, 7_000_000);
  if (!stale) throw new Error("Missing review");
  f.later(300_000);
  await expect(f.checkout.applyThresholdCap(person, org, stale)).rejects.toMatchObject({
    code: "billing-conflict",
  });
  expect(await f.limit()).toBe(6_000_000);
  const history = await f.store.transact(org, () =>
    scan<Record<string, unknown>>("billing-threshold-cap-history", "", null, 8),
  );
  expect(history).toHaveLength(1);
});

test("a refused apply leaves the account, the grant and the Allowance as they were", async () => {
  const f = rig();
  await f.buy(["management", "runtime"], 3_000_000);
  const review = await f.checkout.reviewThresholdCap(who, org, 5_000_000);
  if (!review) throw new Error("Missing review");
  const before = [await f.limit(), await f.grant(), await f.allowance()];
  f.ready.backing = false;
  await expect(f.checkout.applyThresholdCap(who, org, review)).rejects.toMatchObject({
    code: "billing-conflict",
  });
  expect([await f.limit(), await f.grant(), await f.allowance()]).toEqual(before);
});

test("an external top-up still never widens the approval after a raise", async () => {
  const f = rig();
  await f.buy(["management", "runtime"], 3_000_000);
  await f.raise(5_000_000);
  const { allowanceId } = await f.grant();
  await f.store.transact(org, () =>
    f.settlement.fund(
      true,
      "external-funding-key",
      "external",
      allowanceId,
      { addAmount: "1" },
      f.clock.at,
      true,
    ),
  );
  await expect(f.checkout.runtimeAuthorization(who, org)).rejects.toMatchObject({ status: 404 });
  expect(await f.checkout.inspectThresholdCap(who, org, 7_000_000)).toBe(false);
  expect(await f.checkout.reviewThresholdCap(who, org, 7_000_000)).toBeNull();
});

test("a raise during a deferred replenishment keeps both amounts", async () => {
  const f = rig();
  await f.buy(["management", "runtime"], 4_000_000);
  const app = await f.resource();
  await f.spend(app, "200000000");
  f.clock.at = secondMonth;
  f.ready.backing = false;
  await f.advance();
  expect((await f.allowance()).availableAmount).toBe("0");
  f.ready.backing = true;
  f.later(1000);
  expect(await f.raise(5_000_000)).not.toBeNull();
  expect((await f.allowance()).availableAmount).toBe("1");
  f.later(120_000);
  await f.advance();
  expect(await f.allowance()).toMatchObject({ maxAmount: "5", availableAmount: "3" });
});

test("rows written before this change still read, renew and accept their first raise", async () => {
  const f = rig();
  const order = await f.buy(["management"], 2_000_000);
  await f.raise(4_000_000);
  await f.buy(["runtime"], 4_000_000);
  const account = await f.read<{ capAmendment: Record<string, unknown> }>(
    "billing-account",
    "current",
  );
  // The management amendment and the first grant have exactly the earlier fields.
  expect(Object.keys(account?.capAmendment ?? {}).sort()).toEqual([
    "acceptedAt",
    "acceptedBy",
    "maximumMicros",
    "orderId",
    "originalMaximumMicros",
    "previousMaximumMicros",
  ]);
  expect(account?.capAmendment.orderId).toBe(order.id);
  expect(Object.keys(await f.grant()).sort()).toEqual(["allowanceId", "monthly", "orderId"]);
  const app = await f.resource();
  await f.spend(app, "150000000");
  f.clock.at = secondMonth;
  await f.advance();
  expect((await f.allowance()).availableAmount).toBe("2");
  f.later(1000);
  expect(await f.raise(6_000_000)).not.toBeNull();
  expect((await f.allowance()).availableAmount).toBe("4");
});
