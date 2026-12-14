import { expect, test } from "bun:test";
import { remove } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";
import { organization } from "./runtime-renewal-fixture.ts";
import { expectedWallet } from "./restore-usage.ts";
import { restoreWallet } from "./restore-wallet.ts";

test("the prepaid drill recovers committed holds without reconstructing them", async () => {
  const store = memoryStore();
  await expect(restoreWallet(store, "read")).rejects.toMatchObject({ status: 404 });
  const seeded = await restoreWallet(store, "seed");
  const id = seeded.runtime?.id;
  if (!id) throw new Error("Missing Allowance");
  expect(seeded).toEqual(expectedWallet(id));
  expect(await restoreWallet(store, "read")).toEqual(seeded);
  const closed = expectedWallet(id, true);
  expect(await restoreWallet(store, "reconcile")).toEqual(closed);
  expect(await restoreWallet(store, "verify")).toEqual(closed);
});

test("a lost prepaid hold stops recovery even when aggregate totals survive", async () => {
  const store = memoryStore();
  const original = await restoreWallet(store, "seed");
  await store.transact(organization, () => remove("billing-reservation", "next-runner"));
  await expect(restoreWallet(store, "reconcile")).rejects.toMatchObject({ code: "not-found" });
  expect(await restoreWallet(store, "read")).toEqual(original);
});
