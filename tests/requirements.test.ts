import { describe, expect, test } from "bun:test";
import { readFileSync, existsSync } from "node:fs";
import requirements from "./requirements.json";

const expectedIds = [
  "CORE-DISC-01",
  "CORE-DISC-02",
  "CORE-DISC-03",
  "CORE-HTTP-01",
  "CORE-HTTP-02",
  "CORE-HTTP-03",
  "CORE-AUTH-01",
  "CORE-AUTH-02",
  "CORE-AUTH-03",
  "CORE-LOGIN-01",
  "CORE-LOGIN-02",
  "CORE-FORM-01",
  "CORE-RES-01",
  "CORE-RES-02",
  "CORE-RES-03",
  "CORE-RES-04",
  "CORE-RES-05",
  "CORE-RES-06",
  "CORE-RES-07",
  "CORE-REF-01",
  "CORE-OP-01",
  "CORE-OP-02",
  "CORE-OP-03",
  "CORE-IDEM-01",
  "CORE-IDEM-02",
  "CORE-PRIV-01",
  "CORE-PRIV-02",
  "CORE-PAGE-01",
  "CORE-ERR-01",
  "CORE-ERR-02",
  "CORE-EXT-01",
  "SETT-MON-01",
  "SETT-DISC-01",
  "SETT-OFF-01",
  "SETT-SUM-01",
  "SETT-ALW-01",
  "SETT-ALW-02",
  "SETT-ALW-03",
  "SETT-ALW-04",
  "SETT-ALW-05",
  "SETT-BIND-01",
  "SETT-BIND-02",
  "SETT-BIND-03",
  "SETT-HOLD-01",
  "SETT-LEDGER-01",
  "SETT-LEDGER-02",
  "SETT-EXIT-01",
].sort();

describe("stage 0 requirements baseline", () => {
  test("maps the exact 47 upstream IDs to named Next test targets", () => {
    const ids = requirements.requirements.map(({ id }) => id).sort();
    expect(ids).toEqual(expectedIds);
    expect(new Set(ids).size).toBe(47);
    for (const item of requirements.requirements) {
      expect(item.target).toContain(`:: ${item.id} `);
      expect(item.target.length).toBeGreaterThan(item.id.length + 8);
      expect(["pending", "failed", "partial", "passed"]).toContain(item.result);
      expect(existsSync(new URL("../" + item.target.split(" :: ")[0], import.meta.url))).toBe(true);
    }
  });

  test("keeps prototype observations separate from Next results and records uncovered work", () => {
    expect(requirements.prototype.referenceHost).toEqual({ passed: 42, total: 42 });
    expect(requirements.prototype.nextCredit).toBe(0);
    expect(requirements.prototype.deltas.map(({ area }) => area)).toEqual([
      "Requirement coverage",
      "Persistence",
      "HTTP and failure handling",
      "Identity and recovery",
      "Runtime and delivery",
    ]);
    expect(requirements.prototype.deltas.every((delta) => delta.nextResult === "pending")).toBe(
      true,
    );
    const qualification = readFileSync(
      new URL("../docs/qualification.md", import.meta.url),
      "utf8",
    );
    for (const { area } of requirements.prototype.deltas)
      expect(qualification).toContain(`| ${area} |`);
  });

  test("keeps the fixed scope at 31 Core and 16 Settlement requirements", () => {
    expect(requirements.requirements.filter(({ class: kind }) => kind === "core")).toHaveLength(31);
    expect(
      requirements.requirements.filter(({ class: kind }) => kind === "settlement"),
    ).toHaveLength(16);
  });
});
