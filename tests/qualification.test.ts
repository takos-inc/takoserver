import { describe, expect, test } from "bun:test";
import {
  completeMarkerSources,
  evaluateProbe,
  evaluateSuiteMarkers,
  evaluateSuiteRun,
  expectedProbeIds,
  validateRequirementIds,
} from "../scripts/qualify.ts";
import requirements from "./requirements.json";

const ids = requirements.requirements.map(({ id }) => id);
const adapterMarkers = {
  postgres: [
    ["CORE-RES-07", "tests/fault-contract.ts"],
    ["CORE-PRIV-02", "tests/fault-contract.ts"],
    ["CORE-OP-03", "tests/crashes.ts"],
    ["SETT-ALW-05", "tests/supplemental-contract.ts"],
    ["SETT-ALW-05", "tests/payment-crash.ts"],
    ["SETT-LEDGER-02", "tests/supplemental-contract.ts"],
    ["SETT-EXIT-01", "tests/supplemental-contract.ts"],
  ],
  durable: [
    ["CORE-RES-07", "tests/fault-contract.ts"],
    ["CORE-PRIV-02", "tests/fault-contract.ts"],
    ["CORE-OP-03", "tests/durable-crash.ts"],
    ["SETT-ALW-05", "tests/supplemental-contract.ts"],
    ["SETT-ALW-05", "tests/durable-crash.ts"],
    ["SETT-LEDGER-02", "tests/supplemental-contract.ts"],
    ["SETT-EXIT-01", "tests/supplemental-contract.ts"],
  ],
} as const;

function probeSummary(profile: "core" | "settlement", backend = "durable") {
  const executedIds = expectedProbeIds(ids, profile);
  return {
    backend,
    passed: profile === "core" ? 14 : 7,
    failed: 0,
    skipped: 0,
    complete: false,
    executed: executedIds.length,
    executedIds,
    failedIds: [],
    partial: [],
    untested: ids
      .filter((id) => id.startsWith(profile === "core" ? "CORE-" : "SETT-"))
      .filter((id) => !executedIds.includes(id)),
    cleanupFailures: 0,
  };
}

describe("local qualification evidence parser", () => {
  test("keeps the pinned public probe scope at 28 Core and 13 Settlement IDs", () => {
    expect(expectedProbeIds(ids, "core")).toHaveLength(28);
    expect(expectedProbeIds(ids, "settlement")).toHaveLength(13);
  });

  test("rejects requirement registry drift and duplicate IDs", () => {
    expect(() => validateRequirementIds(ids)).not.toThrow();
    expect(() => validateRequirementIds(ids.slice(1))).toThrow();
    expect(() => validateRequirementIds([...ids, "CORE-DISC-01"])).toThrow();
  });

  test("accepts only the expected incomplete pinned probe result", () => {
    const output = JSON.stringify(probeSummary("core"));
    expect(evaluateProbe(output, 1, "durable", "core", ids).ok).toBe(true);
    expect(evaluateProbe(output, 0, "durable", "core", ids).ok).toBe(false);
    expect(evaluateProbe(output, 1, "postgres", "core", ids).reason).toBe("probe backend mismatch");
  });

  test("rejects probe omissions, duplicate IDs, failures, and changed exit behavior", () => {
    const original = probeSummary("settlement");
    const omitted = {
      ...original,
      executedIds: original.executedIds.slice(1),
      executed: original.executed - 1,
    };
    const duplicate = {
      ...original,
      executedIds: [...original.executedIds, "SETT-MON-01"],
      executed: original.executed + 1,
    };
    const failed = { ...original, failed: 1, failedIds: [original.executedIds[0]] };
    expect(evaluateProbe(JSON.stringify(omitted), 1, "durable", "settlement", ids).ok).toBe(false);
    expect(evaluateProbe(JSON.stringify(duplicate), 1, "durable", "settlement", ids).reason).toBe(
      "probe executed IDs contain duplicates",
    );
    expect(evaluateProbe(JSON.stringify(failed), 1, "durable", "settlement", ids).ok).toBe(false);
    expect(evaluateProbe("", 1, "durable", "settlement", ids).ok).toBe(false);
  });

  test("requires each exact adapter-specific local success marker once", () => {
    for (const adapter of ["postgres", "durable"] as const) {
      const output = adapterMarkers[adapter]
        .map(([id, source]) => `QUALIFICATION_PASS ${JSON.stringify({ id, source })}`)
        .join("\n");
      const validMarkers = evaluateSuiteMarkers(output, adapter);
      expect(validMarkers.ok).toBe(true);
      expect(completeMarkerSources(validMarkers.found, adapter).get("SETT-ALW-05")).toEqual(
        adapter === "postgres"
          ? ["tests/payment-crash.ts", "tests/supplemental-contract.ts"]
          : ["tests/durable-crash.ts", "tests/supplemental-contract.ts"],
      );
      expect(evaluateSuiteMarkers(output, adapter === "postgres" ? "durable" : "postgres").ok).toBe(
        false,
      );
      expect(evaluateSuiteMarkers(`${output}\n${output.split("\n")[0]}`, adapter).reason).toBe(
        "duplicate qualification marker",
      );
      expect(evaluateSuiteMarkers(output.split("\n").slice(1).join("\n"), adapter).ok).toBe(false);
      const paymentCrashSource =
        adapter === "postgres" ? "tests/payment-crash.ts" : "tests/durable-crash.ts";
      const withoutPaymentCrash = adapterMarkers[adapter]
        .filter(([id, source]) => id !== "SETT-ALW-05" || source !== paymentCrashSource)
        .map(([id, source]) => `QUALIFICATION_PASS ${JSON.stringify({ id, source })}`)
        .join("\n");
      const missingCrashMarker = evaluateSuiteMarkers(withoutPaymentCrash, adapter);
      expect(missingCrashMarker.ok).toBe(false);
      expect(completeMarkerSources(missingCrashMarker.found, adapter).has("SETT-ALW-05")).toBe(
        false,
      );
      expect(evaluateSuiteMarkers(`${output}\nQUALIFICATION_PASS not-json`, adapter).ok).toBe(
        false,
      );
      expect(evaluateSuiteRun(output, 0, adapter).ok).toBe(true);
      expect(evaluateSuiteRun(output, 1, adapter).reason).toBe("suite exited nonzero");
      expect(evaluateSuiteRun(output, null, adapter, "spawn error").reason).toBe(
        "suite could not start",
      );
      expect(evaluateSuiteRun(output, null, adapter, undefined, "SIGTERM").reason).toBe(
        "suite terminated by SIGTERM",
      );
    }
  });
});
