import { test } from "bun:test";
import { memoryStore } from "./memory.ts";
import { standingLedgerContract } from "./standing-ledger-contract.ts";
import { supplementalContract } from "./supplemental-contract.ts";

test("frozen SETT-LEDGER-02 stop, DELETE, exact rounding, caps and zero-cost contract", () =>
  standingLedgerContract(memoryStore(), "standing-ledger-memory"));

test("supplemental standing cycles, switch rounding and exit deadline", () =>
  supplementalContract(memoryStore(), "supplemental-memory"));
