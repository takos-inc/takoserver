import { billingContract } from "./billing-contract.ts";
import { faultContract } from "./fault-contract.ts";
import { test } from "bun:test";
import { hostContract, seedRecovery, finishRecovery } from "./host-contract.ts";
import { memoryStore } from "./memory.ts";

test("acceptance, replay, update, deletion and final slot", () =>
  hostContract(memoryStore(), "org"));
test("unreceived and uncertain jobs recover separately", async () => {
  const store = memoryStore();
  await finishRecovery(store, "org", await seedRecovery(store, "org"));
});
test("private replacement, retained failure, fenced timeout and references", () =>
  faultContract(memoryStore(), "faults"));
test("management plus runtime, over-limit rollback and postpaid invoicing", () =>
  billingContract(memoryStore(), "billing"));
