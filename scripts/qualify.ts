import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import registry from "../tests/requirements.json";

export type Adapter = "postgres" | "durable";
export type RequirementResult = {
  id: string;
  class: string;
  result: "passed" | "failed" | "unexecuted";
  source: string | string[] | null;
  reason?: string;
};

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const localOnly: Record<"core" | "settlement", string[]> = {
  core: ["CORE-OP-03", "CORE-PRIV-02", "CORE-RES-07"],
  settlement: ["SETT-ALW-05", "SETT-EXIT-01", "SETT-LEDGER-02"],
};

const markers: Record<Adapter, Array<{ id: string; source: string }>> = {
  postgres: [
    { id: "CORE-RES-07", source: "tests/fault-contract.ts" },
    { id: "CORE-PRIV-02", source: "tests/fault-contract.ts" },
    { id: "CORE-OP-03", source: "tests/crashes.ts" },
    { id: "SETT-ALW-05", source: "tests/supplemental-contract.ts" },
    { id: "SETT-ALW-05", source: "tests/payment-crash.ts" },
    { id: "SETT-LEDGER-02", source: "tests/supplemental-contract.ts" },
    { id: "SETT-EXIT-01", source: "tests/supplemental-contract.ts" },
  ],
  durable: [
    { id: "CORE-RES-07", source: "tests/fault-contract.ts" },
    { id: "CORE-PRIV-02", source: "tests/fault-contract.ts" },
    { id: "CORE-OP-03", source: "tests/durable-crash.ts" },
    { id: "SETT-ALW-05", source: "tests/supplemental-contract.ts" },
    { id: "SETT-ALW-05", source: "tests/durable-crash.ts" },
    { id: "SETT-LEDGER-02", source: "tests/supplemental-contract.ts" },
    { id: "SETT-EXIT-01", source: "tests/supplemental-contract.ts" },
  ],
};

type ProbeSummary = {
  backend: string;
  passed: number;
  failed: number;
  skipped: number;
  complete: boolean;
  executed: number;
  executedIds: string[];
  failedIds: string[];
  partial: string[];
  untested: string[];
  cleanupFailures: number;
};

export function expectedProbeIds(ids: string[], profile: "core" | "settlement"): string[] {
  const excluded = new Set(localOnly[profile]);
  return ids.filter(
    (id) => id.startsWith(profile === "core" ? "CORE-" : "SETT-") && !excluded.has(id),
  );
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export function evaluateProbe(
  output: string,
  exitCode: number | null,
  adapter: Adapter,
  profile: "core" | "settlement",
  ids: string[],
): { ok: boolean; summary?: ProbeSummary; reason?: string } {
  const decoded: unknown[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line.trimStart().startsWith("{")) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === "object" && "executedIds" in parsed) decoded.push(parsed);
    } catch {
      // Probe diagnostics are not evidence; only its complete JSON summary is read.
    }
  }
  if (decoded.length !== 1) return { ok: false, reason: "expected one pinned probe JSON summary" };
  const value = decoded[0] as Partial<ProbeSummary>;
  if (
    typeof value.backend !== "string" ||
    typeof value.passed !== "number" ||
    typeof value.failed !== "number" ||
    typeof value.skipped !== "number" ||
    typeof value.complete !== "boolean" ||
    typeof value.executed !== "number" ||
    !isStringArray(value.executedIds) ||
    !isStringArray(value.failedIds) ||
    !isStringArray(value.partial) ||
    !isStringArray(value.untested) ||
    typeof value.cleanupFailures !== "number"
  ) {
    return { ok: false, reason: "pinned probe summary has an unexpected shape" };
  }
  const summary = value as ProbeSummary;
  const expected = expectedProbeIds(ids, profile);
  const expectedUntested = localOnly[profile].slice().sort();
  const executed = summary.executedIds.slice().sort();
  const wanted = expected.slice().sort();
  const untested = summary.untested.slice().sort();
  const wantedUntested = expectedUntested.slice().sort();
  if (summary.backend !== adapter) return { ok: false, summary, reason: "probe backend mismatch" };
  if (new Set(summary.executedIds).size !== summary.executedIds.length)
    return { ok: false, summary, reason: "probe executed IDs contain duplicates" };
  if (JSON.stringify(executed) !== JSON.stringify(wanted))
    return { ok: false, summary, reason: "probe executed ID set drifted or omitted requirements" };
  if (summary.executed !== summary.executedIds.length)
    return { ok: false, summary, reason: "probe executed count does not match its IDs" };
  if (
    new Set(summary.untested).size !== summary.untested.length ||
    JSON.stringify(untested) !== JSON.stringify(wantedUntested)
  )
    return { ok: false, summary, reason: "probe untested IDs drifted" };
  if (
    summary.failed !== 0 ||
    summary.skipped !== 0 ||
    summary.failedIds.length !== 0 ||
    summary.partial.length !== 0 ||
    summary.cleanupFailures !== 0
  )
    return {
      ok: false,
      summary,
      reason: "probe reported failed, skipped, partial, or cleanup evidence",
    };
  if (summary.passed !== (profile === "core" ? 14 : 7) || summary.complete !== false)
    return {
      ok: false,
      summary,
      reason: "probe check count or incompleteness changed from the frozen profile",
    };
  if (exitCode !== 1)
    return {
      ok: false,
      summary,
      reason: "probe did not propagate its expected incomplete exit status",
    };
  return { ok: true, summary };
}

export function evaluateSuiteMarkers(
  output: string,
  adapter: Adapter,
): { ok: boolean; found: Array<{ id: string; source: string }>; reason?: string } {
  const found: Array<{ id: string; source: string }> = [];
  for (const line of output.split(/\r?\n/)) {
    const prefix = "QUALIFICATION_PASS ";
    if (!line.startsWith(prefix)) continue;
    try {
      const marker: unknown = JSON.parse(line.slice(prefix.length));
      if (
        marker &&
        typeof marker === "object" &&
        typeof (marker as { id?: unknown }).id === "string" &&
        typeof (marker as { source?: unknown }).source === "string"
      )
        found.push(marker as { id: string; source: string });
      else return { ok: false, found, reason: "malformed qualification marker" };
    } catch {
      return { ok: false, found, reason: "malformed qualification marker" };
    }
  }
  const expected = markers[adapter];
  const key = ({ id, source }: { id: string; source: string }) => `${id}\0${source}`;
  const foundKeys = found.map(key).sort();
  const expectedKeys = expected.map(key).sort();
  if (foundKeys.length !== new Set(foundKeys).size)
    return { ok: false, found, reason: "duplicate qualification marker" };
  if (JSON.stringify(foundKeys) !== JSON.stringify(expectedKeys))
    return {
      ok: false,
      found,
      reason: "qualification markers missing, extra, or from the wrong adapter",
    };
  return { ok: true, found };
}

export function evaluateSuiteRun(
  output: string,
  exitCode: number | null,
  adapter: Adapter,
  error?: string,
  signal?: string | null,
) {
  if (error) return { ok: false, found: [], reason: "suite could not start" };
  if (signal) return { ok: false, found: [], reason: `suite terminated by ${signal}` };
  if (exitCode !== 0) return { ok: false, found: [], reason: "suite exited nonzero" };
  return evaluateSuiteMarkers(output, adapter);
}

export function completeMarkerSources(
  found: Array<{ id: string; source: string }>,
  adapter: Adapter,
): Map<string, string | string[]> {
  const sourcesById = new Map<string, string[]>();
  for (const marker of found) {
    const sources = sourcesById.get(marker.id) ?? [];
    sources.push(marker.source);
    sourcesById.set(marker.id, sources);
  }
  const complete = new Map<string, string | string[]>();
  for (const [id, sources] of sourcesById) {
    const actual = [...new Set(sources)].sort();
    const expected = markers[adapter]
      .filter((marker) => marker.id === id)
      .map((marker) => marker.source)
      .sort();
    if (actual.length === sources.length && JSON.stringify(actual) === JSON.stringify(expected))
      complete.set(id, actual.length === 1 ? actual.join("") : actual);
  }
  return complete;
}

function run(command: string, args: string[], adapter: Adapter) {
  const env = { ...process.env };
  delete env.NODE_ENV;
  if (adapter === "postgres") {
    env.DOCKER_HOST = "unix:///var/run/docker.sock";
    delete env.DOCKER_CONTEXT;
  }
  const result = spawnSync(command, args, {
    cwd: root,
    env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    code: result.status,
    output: `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
    error: result.error?.message,
    signal: result.signal,
  };
}

export function validateRequirementIds(ids: string[]) {
  if (ids.length !== 47 || new Set(ids).size !== 47)
    throw new Error("requirements registry must contain exactly 47 unique IDs");
  for (const profile of ["core", "settlement"] as const) {
    const all = ids.filter((id) => id.startsWith(profile === "core" ? "CORE-" : "SETT-"));
    const publicIds = expectedProbeIds(ids, profile);
    if (
      all.length !== (profile === "core" ? 31 : 16) ||
      publicIds.length !== (profile === "core" ? 28 : 13)
    )
      throw new Error(`${profile} requirement mapping drifted`);
  }
}

function validateRegistry() {
  const ids = registry.requirements.map(({ id }) => id);
  validateRequirementIds(ids);
  return ids;
}

export async function qualify(args: string[]): Promise<number> {
  const [takoformArg, formsArg, adapterArg, ...extra] = args;
  if (
    !takoformArg ||
    !formsArg ||
    (adapterArg !== "postgres" && adapterArg !== "durable") ||
    extra.length
  ) {
    console.error(
      JSON.stringify({
        error:
          "usage: bun scripts/qualify.ts <takoform-path> <takoform-forms-path> <postgres|durable>",
      }),
    );
    return 2;
  }
  const adapter = adapterArg as Adapter;
  let ids: string[];
  try {
    ids = validateRegistry();
  } catch (error) {
    console.log(
      JSON.stringify({
        result: "failed",
        error: error instanceof Error ? error.message : "registry validation failed",
      }),
    );
    return 1;
  }
  const results = new Map<string, RequirementResult>(
    registry.requirements.map(({ id, class: kind }) => [
      id,
      { id, class: kind, result: "unexecuted", source: null },
    ]),
  );
  const phases: Record<string, unknown> = {};
  const frozen = run(
    "bun",
    ["scripts/verify-spec.ts", resolve(root, takoformArg), resolve(root, formsArg)],
    adapter,
  );
  const frozenVerified =
    frozen.code === 0 &&
    frozen.error === undefined &&
    frozen.signal === null &&
    frozen.output.includes(
      "verified 47 requirements (31 Core + 16 Settlement), 18 Forms 1.0.0, and 23 Meters 1.0.0",
    );
  phases.verifySpec = {
    result: frozenVerified ? "passed" : "failed",
    source: "scripts/verify-spec.ts",
    exitCode: frozen.code,
  };
  if (!frozenVerified) {
    for (const item of results.values())
      item.reason = "frozen input verification failed; no probe or adapter suite was run";
    printReport(adapter, phases, results);
    return 1;
  }

  for (const profile of ["core", "settlement"] as const) {
    const command = adapter === "postgres" ? "bun" : "node";
    const probeArgs =
      adapter === "postgres"
        ? ["scripts/core-probe.ts", resolve(root, takoformArg), "postgres", profile]
        : [
            "--experimental-strip-types",
            "scripts/durable-probe.ts",
            resolve(root, takoformArg),
            profile,
          ];
    const processResult = run(command, probeArgs, adapter);
    const checked = evaluateProbe(processResult.output, processResult.code, adapter, profile, ids);
    phases[`${profile}Probe`] = {
      result: checked.ok ? "passed" : "failed",
      source: adapter === "postgres" ? "scripts/core-probe.ts" : "scripts/durable-probe.ts",
      exitCode: processResult.code,
      reason: checked.reason,
      passedChecks: checked.summary?.passed,
      failedChecks: checked.summary?.failed,
      skippedChecks: checked.summary?.skipped,
      complete: checked.summary?.complete,
      executedIds: checked.summary?.executedIds ?? [],
      untestedIds: checked.summary?.untested ?? [],
    };
    if (checked.ok && checked.summary) {
      for (const id of checked.summary.executedIds)
        updateResult(results, id, { result: "passed", source: `pinned-probe:${profile}` });
    } else if (checked.summary) {
      for (const id of checked.summary.failedIds)
        updateResult(results, id, {
          result: "failed",
          source: `pinned-probe:${profile}`,
          reason: checked.reason,
        });
      for (const id of checked.summary.executedIds) {
        if (results.get(id)?.result === "unexecuted")
          updateResult(results, id, {
            result: "failed",
            source: `pinned-probe:${profile}`,
            reason: checked.reason,
          });
      }
    }
  }

  const suite = run(
    "bun",
    ["run", adapter === "postgres" ? "test:postgres" : "test:durable"],
    adapter,
  );
  const checkedMarkers = evaluateSuiteRun(
    suite.output,
    suite.code,
    adapter,
    suite.error,
    suite.signal,
  );
  const suiteOk = checkedMarkers.ok;
  phases.adapterSuite = {
    result: suiteOk ? "passed" : "failed",
    command: adapter === "postgres" ? "bun run test:postgres" : "bun run test:durable",
    exitCode: suite.code,
    reason: checkedMarkers.reason,
    markers: checkedMarkers.found,
  };
  const completeSources = completeMarkerSources(checkedMarkers.found, adapter);
  for (const [id, source] of completeSources) {
    updateResult(results, id, { result: "passed", source });
  }
  for (const id of new Set(markers[adapter].map(({ id }) => id))) {
    if (!completeSources.has(id)) {
      updateResult(results, id, {
        reason: "adapter suite did not emit the complete exact marker set for this ID",
      });
    }
  }
  for (const item of results.values()) {
    if (item.result === "unexecuted" && !item.reason)
      item.reason = "no successful pinned probe or exact local suite marker";
  }
  const report = printReport(adapter, phases, results);
  const phaseResults = Object.values(phases).map((phase) => (phase as { result?: string }).result);
  return report.counts.failed === 0 &&
    report.counts.unexecuted === 0 &&
    phaseResults.every((value) => value === "passed")
    ? 0
    : 1;
}

function printReport(
  adapter: Adapter,
  phases: Record<string, unknown>,
  results: Map<string, RequirementResult>,
) {
  const requirements = [...results.values()].sort((a, b) => a.id.localeCompare(b.id));
  const counts = {
    passed: requirements.filter(({ result }) => result === "passed").length,
    failed: requirements.filter(({ result }) => result === "failed").length,
    unexecuted: requirements.filter(({ result }) => result === "unexecuted").length,
  };
  const localOnlyIds = new Set([...localOnly.core, ...localOnly.settlement]);
  const publicIds = requirements.filter(({ id }) => !localOnlyIds.has(id));
  const supplementalIds = requirements.filter(({ id }) => localOnlyIds.has(id));
  const countResults = (items: RequirementResult[]) => ({
    expected: items.length,
    passed: items.filter(({ result }) => result === "passed").length,
    failed: items.filter(({ result }) => result === "failed").length,
    unexecuted: items.filter(({ result }) => result === "unexecuted").length,
  });
  console.log(
    JSON.stringify({
      schema: "takoserver.next.local-qualification@1",
      adapter,
      scope: "local-only supplemental evidence; not full conformance or release qualification",
      phaseOrder: ["verify-spec", "core-probe", "settlement-probe", `test:${adapter}`],
      phases,
      counts,
      evidenceGroups: {
        pinnedPublicProbe: countResults(publicIds),
        localSupplemental: countResults(supplementalIds),
      },
      requirements,
      coverageNotes: [
        "41 public IDs are sourced from pinned probe profiles; six local-only IDs require exact adapter-suite markers.",
        "A passed local result is evidence for this checkout and adapter only; it does not certify an Edge deployment, operator integration, production, or release.",
        "Payment crash evidence is limited to refundPolicy none; no refund policy or refund behavior is claimed.",
      ],
    }),
  );
  return { counts };
}

function updateResult(
  results: Map<string, RequirementResult>,
  id: string,
  update: Partial<RequirementResult>,
) {
  const existing = results.get(id);
  if (existing) results.set(id, { ...existing, ...update });
}

if (import.meta.main) process.exitCode = await qualify(process.argv.slice(2));
