import { test } from "bun:test";
import { memoryStore } from "./memory.ts";
import { exitContract } from "./exit-contract.ts";

test("frozen SETT-EXIT-01 confirmed, pending, blocking, outage, switch and fund", () =>
  exitContract(memoryStore(), "exit-memory"));
