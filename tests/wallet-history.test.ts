import { expect, test } from "bun:test";
import { advanceWalletStatements, periodBounds } from "../src/billing/ledger.ts";
import { creditWallet, reverseWallet, YEN } from "../src/billing/wallet.ts";
import { validWalletHistory } from "../src/billing/wallet-history.ts";
import { get, put } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";
import { walletFixture, base } from "./wallet-contract.ts";

const org = "reports";
const initial = "2026-01-31T09:03:00.000Z";
const feb = "2026-02-28T09:03:00.000Z";
const mar = "2026-03-31T09:03:00.000Z";
const add = (at: string, seconds: number) =>
  new Date(Date.parse(at) + seconds * 1000).toISOString();
function reports() {
  const store = memoryStore();
  const f = walletFixture(store, org, 500);
  return {
    ...f,
    store,
    at: (at: string, delay = 60) => advanceWalletStatements(store, org, at, delay),
    usage: (at: string) => f.ledger.usageBreakdown(f.owner, org, at),
  };
}

test("the cash view is bounded, newest posting first and independent of purchase or processor time", async () => {
  const { store, credit, usage, wallet } = reports();
  expect((await usage(initial)).walletHistory).toBeUndefined();
  await expect(
    store.transact(org, () => creditWallet(credit(1, "broken"), "yesterday")),
  ).rejects.toThrow("wallet-history-conflict");
  expect((await wallet()).balanceMicros).toBe(0);
  for (let n = 1; n <= 7; n++)
    await store.transact(org, () => creditWallet(credit(n, String(n)), add(initial, n)));
  const last = credit(7, "7");
  await store.transact(org, () => creditWallet(last, feb));
  await store.transact(org, () => reverseWallet(last, initial));
  await store.transact(org, () => reverseWallet(last, mar));
  await store.transact(org, () => creditWallet(last, mar));
  const view = await usage(mar);
  expect(view.period).toBeNull();
  expect(view.currency).toBe("JPY");
  expect(view.projectedMicros).toBe(0);
  expect(view.walletHistory).toEqual({
    statements: [],
    funding: [
      { kind: "reversal", amountMicros: 7 * YEN, postedAt: initial },
      ...[7, 6, 5, 4, 3].map((n) => ({
        kind: "deposit" as const,
        amountMicros: n * YEN,
        postedAt: add(initial, n),
      })),
    ],
  });
  expect((await wallet()).balanceMicros).toBe(21 * YEN);
  expect(JSON.stringify(view)).not.toContain("payment-");
  expect(JSON.stringify(view)).not.toContain("fund-");
  const peer = walletFixture(store, "peer");
  expect((await peer.ledger.usageBreakdown(peer.owner, "peer", mar)).walletHistory).toBeUndefined();
});

test("a paid period closes after reporting delay, once, even after cancellation", async () => {
  const { at, fund, activate, stop, usage, ledger, owner, wallet, reserve } = reports();
  await fund(500);
  await activate(["management", "runtime"]);
  await reserve("runner", "management", 32);
  await reserve("app", "runtime", 80);
  const end = "2026-02-08T00:00:00.000Z";
  await ledger.settle(owner, org, "runner", 20 * YEN, end);
  await ledger.settle(owner, org, "runner", 20 * YEN, end);
  await ledger.settle(owner, org, "app", 83 * YEN, end);
  await stop("management", end);
  await stop("runtime", end);
  expect(await at(add(feb, 59))).toBe(Date.parse(feb) + 60_000);
  expect((await usage(add(feb, 59))).walletHistory?.statements).toEqual([]);
  expect(await Promise.all([at(add(feb, 60)), at(add(feb, 60))])).toEqual([null, null]);
  const row = {
    start: initial,
    end: feb,
    baseMicros: base,
    managementMicros: 20 * YEN,
    runtimeMicros: 80 * YEN,
    totalMicros: 200 * YEN,
    releasedMicros: 12 * YEN,
  };
  expect((await usage(mar)).walletHistory?.statements).toEqual([row]);
  const again = await ledger.close(owner, org, initial, mar);
  expect(again).toMatchObject({
    totalMicros: 200 * YEN,
    payment: "paid",
    paymentIntentKey: null,
    lineCount: 2,
  });
  expect((await usage(mar)).walletHistory?.statements).toEqual([row]);
  expect((await wallet(mar)).balanceMicros).toBe(300 * YEN);
  expect(await at(mar)).toBeNull();
  expect(await at(mar, 0)).toBeNull();
  await expect(at(mar, -1)).rejects.toThrow("invalid-request");
});

test("an older unresolved reservation retries separately without starving the next month", async () => {
  const { at, fund, activate, reserve, renew, stop, ledger, owner, usage, wallet } = reports();
  await fund(500);
  await activate(["management"]);
  await reserve("held", "management", 70);
  await renew(feb);
  await stop("management", add(feb, 1));
  const now = add(mar, 60);
  // Wake late with two due months. Move the held month behind the newer one.
  expect(await at(now)).toBe(Date.parse(now) + 250);
  expect((await usage(now)).walletHistory?.statements).toEqual([]);
  expect(await at(add(now, 1))).toBe(Date.parse(now) + 900_000);
  expect((await usage(now)).walletHistory?.statements.map((row) => row.start)).toEqual([feb]);
  expect((await wallet(now)).reservedMicros).toBe(70 * YEN);
  await ledger.release(owner, org, "held");
  await ledger.release(owner, org, "held");
  expect(await at(add(now, 899))).toBe(Date.parse(now) + 900_000);
  expect(await at(add(now, 900))).toBeNull();
  expect(
    (await usage(add(now, 900))).walletHistory?.statements.map((row) => [
      row.start,
      row.releasedMicros,
      row.totalMicros,
    ]),
  ).toEqual([
    [feb, 0, base],
    [initial, 70 * YEN, base],
  ]);
  expect((await wallet(now)).availableMicros).toBe(300 * YEN);
});

test("a gap generates neither a fee nor a statement and only six latest paid periods are read", async () => {
  const { at, fund, activate, usage, renew, ledger, owner, wallet } = reports();
  await fund(1200);
  await activate(["management"]);
  expect(await at(mar, 0)).toBeNull();
  let when = mar;
  const periods: string[] = [];
  for (let n = 0; n < 7; n++) {
    const end = periodBounds(initial, when).end;
    expect(await renew(when)).toBe(end);
    periods.unshift(when);
    expect(await at(end, 0)).toBeNull();
    when = end;
  }
  expect((await usage(when)).walletHistory?.statements.map((row) => row.start)).toEqual(
    periods.slice(0, 6),
  );
  expect((await ledger.close(owner, org, initial, when)).totalMicros).toBe(base);
  expect((await ledger.close(owner, org, feb, when)).totalMicros).toBe(0);
  expect((await wallet(when)).balanceMicros).toBe(400 * YEN);
  expect(await at(when, 0)).toBeNull();
});

test("history rejects totals, overlapping dates, foreign fields, oversized lists and invalid indexes", async () => {
  const { at, fund, activate, store, usage, wallet } = reports();
  await fund(500);
  await activate(["management"]);
  const row = {
    start: initial,
    end: feb,
    baseMicros: base,
    managementMicros: 0,
    runtimeMicros: 0,
    totalMicros: base,
    releasedMicros: 0,
  };
  expect(validWalletHistory({ statements: [row], funding: [] })).toBe(true);
  for (const rows of [
    [row, row],
    [{ ...row, totalMicros: 0 }],
    [{ ...row, internal: "secret" }],
    [{ ...row, releasedMicros: -1 }],
    [{ ...row, end: initial }],
  ])
    expect(validWalletHistory({ statements: rows, funding: [] })).toBe(false);
  expect(
    validWalletHistory({
      statements: [],
      funding: Array(7).fill({ kind: "deposit", amountMicros: YEN, postedAt: null }),
    }),
  ).toBe(false);
  await store.transact(org, () =>
    put("wallet-statements-due-v1", "!", { start: initial, end: feb, at: feb }),
  );
  await expect(at(mar)).rejects.toThrow("wallet-history-conflict");
  expect((await usage(mar)).walletHistory?.statements).toEqual([]);
  expect((await wallet(mar)).balanceMicros).toBe(400 * YEN);
  expect(await store.transact(org, () => get("billing-invoice", initial))).toBeNull();
});

test("USD accounts retain their unchanged usage shape and never schedule a wallet statement", async () => {
  const { at, ledger, owner, usage } = reports();
  await ledger.consent(owner, org, "usd-consent", {
    currency: "USD",
    minimumMicros: YEN,
    maximumMicros: base,
    priceVersion: "usd",
    taxMode: "inclusive",
    paymentMethodId: "saved",
  });
  await ledger.start(owner, org, "usd-start", "management", initial);
  const result = await usage(add(initial, 30));
  expect(Object.hasOwn(result, "walletHistory")).toBe(false);
  expect(await at(mar)).toBeNull();
  expect((await ledger.close(owner, org, initial, mar)).payment).toBe("unprepared");
});
