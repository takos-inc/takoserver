import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { withPostgres } from "../scripts/postgres-test.ts";
import { Problem } from "../src/core/problem.ts";
import type { Store } from "../src/storage/transaction.ts";
import { fixture } from "./host-contract.ts";
import {
  measureUpdate,
  seedResource,
  type UpdateResult,
  type WorkItem,
} from "./organization-workload-operations.ts";

type Profile = "equal-total" | "per-organization";
type Sample = UpdateResult & { callerObservedMs: number };

function argumentsFrom(argv: string[]) {
  const values = new Map<string, string>();
  const supported = new Set([
    "--organizations",
    "--total-work",
    "--per-organization",
    "--concurrency",
    "--profile",
    "--diagnostic-no-pending-scan",
  ]);
  let diagnosticNoPendingScan = false;
  for (let index = 0; index < argv.length; index++) {
    const name = argv[index];
    if (name === undefined) throw new Error("Missing option name");
    if (!name.startsWith("--")) throw new Error(`Unexpected argument: ${name}`);
    if (!supported.has(name)) throw new Error(`Unknown option: ${name}`);
    if (values.has(name)) throw new Error(`Duplicate option: ${name}`);
    if (name === "--diagnostic-no-pending-scan") {
      diagnosticNoPendingScan = true;
      values.set(name, "true");
      continue;
    }
    const value = argv[++index];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${name}`);
    values.set(name, value);
  }
  const organizations = (values.get("--organizations") ?? "1,100,1000").split(",").map(Number);
  const totalWork = Number(values.get("--total-work") ?? 1000);
  const perOrganization = Number(values.get("--per-organization") ?? 10);
  const concurrency = Number(values.get("--concurrency") ?? 8);
  const profile = values.get("--profile") ?? "both";
  if (
    organizations.length === 0 ||
    organizations.some((value) => !Number.isInteger(value) || value < 1 || value > 1000) ||
    new Set(organizations).size !== organizations.length ||
    !Number.isSafeInteger(totalWork) ||
    totalWork < 1 ||
    totalWork > 30_000 ||
    !Number.isSafeInteger(perOrganization) ||
    perOrganization < 1 ||
    perOrganization > 10_000 ||
    !Number.isSafeInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > 128 ||
    !["both", "equal-total", "per-organization"].includes(profile)
  ) {
    throw new Error(
      "Expected --organizations from 1..1000; --total-work 1..30000; --per-organization 1..10000; --concurrency 1..128; --profile both|equal-total|per-organization",
    );
  }
  if (profile !== "per-organization" && totalWork < Math.max(...organizations)) {
    throw new Error("--total-work must be at least the largest organization count for equal-total");
  }
  if (profile !== "equal-total" && perOrganization * Math.max(...organizations) > 30_000) {
    throw new Error("per-organization profile is limited to 30000 total update operations");
  }
  const selectedProfiles: Profile[] =
    profile === "both" ? ["equal-total", "per-organization"] : [profile as Profile];
  const totalRequested = organizations.reduce(
    (sum, count) =>
      sum +
      selectedProfiles.reduce(
        (profileSum, selected) =>
          profileSum + (selected === "equal-total" ? totalWork : count * perOrganization),
        0,
      ),
    0,
  );
  if (totalRequested > 30_000) {
    throw new Error(
      "selected profiles and organization counts are limited to 30000 total operations",
    );
  }
  return {
    organizations,
    totalWork,
    perOrganization,
    concurrency,
    profile: profile as "both" | Profile,
    diagnosticNoPendingScan,
  };
}

function distribution(values: number[]) {
  const sorted = values.sort((a, b) => a - b);
  const percentile = (fraction: number) => sorted[Math.ceil(fraction * sorted.length) - 1] ?? null;
  return { p95: percentile(0.95), p99: percentile(0.99) };
}

function profileItems(
  profile: Profile,
  organizationCount: number,
  totalWork: number,
  perOrganization: number,
  runId: string,
) {
  const counts =
    profile === "equal-total"
      ? Array.from(
          { length: organizationCount },
          (_, index) =>
            Math.floor(totalWork / organizationCount) +
            (index < totalWork % organizationCount ? 1 : 0),
        )
      : Array.from({ length: organizationCount }, () => perOrganization);
  const organizations = counts.map((_, index) => `org-workload-${runId}-${index}`);
  const items: Array<{ organization: string; ordinal: number }> = [];
  const max = Math.max(...counts);
  for (let ordinal = 1; ordinal <= max; ordinal++) {
    for (let index = 0; index < counts.length; index++) {
      const count = counts[index];
      const organization = organizations[index];
      if (count === undefined || organization === undefined)
        throw new Error(`Missing workload row at organization index ${index}`);
      if (count >= ordinal) items.push({ organization, ordinal });
    }
  }
  return { organizations, counts, items };
}

async function withLimit<T>(
  limit: number,
  run: () => Promise<T>,
  state: { active: number; peak: number },
  waiting: Array<() => void>,
) {
  if (state.active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
  state.active++;
  state.peak = Math.max(state.peak, state.active);
  try {
    return await run();
  } finally {
    state.active--;
    waiting.shift()?.();
  }
}

function failedSample(item: WorkItem, callerObservedMs: number, error: unknown): Sample {
  return {
    ...item,
    acceptedMs: 0,
    dispatchMs: 0,
    pendingDiagnosticMs: null,
    confirmedReadbackMs: 0,
    runtimeEndToEndMs: 0,
    runtimeUnattributedMs: 0,
    totalMs: 0,
    queueWaitMs: null,
    queuedBeforeDispatch: null,
    operationId: "",
    generation: -1,
    confirmedRead: false,
    callerObservedMs,
    error: error instanceof Error ? error.message : String(error),
  };
}

async function runScheduled(
  items: WorkItem[],
  concurrency: number,
  execute: (item: WorkItem) => Promise<Omit<Sample, "callerObservedMs">>,
) {
  const state = { active: 0, peak: 0 };
  const waiting: Array<() => void> = [];
  const lanes = new Map<string, Promise<void>>();
  const samples: Sample[] = [];
  const tasks = items.map((item) => {
    const previous = lanes.get(item.organization) ?? Promise.resolve();
    const next = previous.then(async () => {
      await withLimit(
        concurrency,
        async () => {
          const started = performance.now();
          try {
            const sample = await execute(item);
            samples.push({ ...sample, callerObservedMs: performance.now() - started });
          } catch (error) {
            samples.push(failedSample(item, performance.now() - started, error));
          }
        },
        state,
        waiting,
      );
    });
    lanes.set(item.organization, next);
    return next;
  });
  const startedAt = performance.now();
  const wallStartedAt = Date.now();
  await Promise.all(tasks);
  return {
    samples,
    elapsedMs: performance.now() - startedAt,
    wallElapsedMs: Date.now() - wallStartedAt,
    peakInFlight: state.peak,
  };
}

async function runPostgres(
  store: Store,
  organizations: string[],
  items: Array<{ organization: string; ordinal: number }>,
  concurrency: number,
  measurePendingOutbox = true,
) {
  const resources = new Map<string, string>();
  const setupState = { active: 0, peak: 0 };
  const setupWaiters: Array<() => void> = [];
  await Promise.all(
    organizations.map((organization) =>
      withLimit(
        concurrency,
        async () => {
          resources.set(organization, await seedResource(store, organization));
        },
        setupState,
        setupWaiters,
      ),
    ),
  );

  const scheduledItems: WorkItem[] = items.map((item) => {
    const resourceUid = resources.get(item.organization);
    if (!resourceUid) throw new Error(`missing fixture resource for ${item.organization}`);
    return { ...item, resourceUid };
  });
  const scheduled = await runScheduled(scheduledItems, concurrency, (item) =>
    measureUpdate(store, item, measurePendingOutbox),
  );
  const isolationChecks = await verifyPostgresIsolation(store, organizations, resources);
  return {
    ...scheduled,
    isolationChecks,
  };
}

async function verifyPostgresIsolation(
  store: Store,
  organizations: string[],
  resources: Map<string, string>,
) {
  const pairs = Math.min(Math.max(0, organizations.length - 1), 8);
  let passed = true;
  for (let index = 0; index < pairs; index++) {
    const left = organizations[index];
    const right = organizations[index + 1];
    if (left === undefined || right === undefined)
      throw new Error(`Missing isolation organization at index ${index}`);
    for (const [organization, foreignOrganization] of [
      [left, right],
      [right, left],
    ] as const) {
      const { host, principal } = await fixture(store, organization, 1);
      const foreignResourceUid = resources.get(foreignOrganization);
      if (!foreignResourceUid)
        throw new Error(`missing fixture resource for ${foreignOrganization}`);
      try {
        await host.read(principal, foreignResourceUid);
        passed = false;
      } catch (error) {
        if (!(error instanceof Problem) || error.code !== "not-found") throw error;
      }
    }
  }
  return { checks: pairs * 2, passed };
}

function summary(
  profile: Profile,
  organizationCount: number,
  planned: number,
  elapsedMs: number,
  peakInFlight: number,
  samples: Sample[],
  wallElapsedMs: number,
  isolationChecks: number,
  isolationPassed: boolean,
) {
  const successful = samples.filter((sample) => !sample.error);
  const values = (select: (sample: Sample) => number | null) =>
    successful.map(select).filter((value): value is number => value !== null);
  const timings = (select: (sample: Sample) => number | null) => distribution(values(select));
  const depths = values((sample) => sample.queuedBeforeDispatch);
  const measured = successful.length > 0 && depths.length === successful.length;
  return {
    profile,
    organizations: organizationCount,
    plannedOperations: planned,
    observedSamples: samples.length,
    successfulOperations: successful.length,
    errors: samples
      .filter((sample) => sample.error)
      .map(({ organization, ordinal, error }) => ({ organization, ordinal, error })),
    callerMonotonicElapsedMs: elapsedMs,
    callerWallElapsedMs: wallElapsedMs,
    throughputPerSecond: wallElapsedMs > 0 ? successful.length / (wallElapsedMs / 1000) : 0,
    peakInFlight,
    callerObservedOperationMs: timings((s) => s.callerObservedMs),
    runtimeClockPhaseSamplesMs: {
      clock: "adapter runtime performance.now()",
      acceptance: timings((s) => s.acceptedMs),
      dispatch: timings((s) => s.dispatchMs),
      pendingDiagnosticScan: { measured, ...timings((s) => s.pendingDiagnosticMs) },
      confirmedReadback: timings((s) => s.confirmedReadbackMs),
      runtimeEndToEnd: timings((s) => s.runtimeEndToEndMs),
      runtimeUnattributed: timings((s) => s.runtimeUnattributedMs),
      total: timings((s) => s.totalMs),
      queueWait: { measured, ...timings((s) => s.queueWaitMs) },
    },
    queuedWork: {
      measurement: measured ? "measured" : "unmeasured",
      samplesWithPendingOutbox: measured ? depths.filter((depth) => depth > 0).length : null,
      maxPendingOutboxBeforeDispatch: measured ? Math.max(...depths) : null,
      totalObservedPendingOutbox: measured ? depths.reduce((sum, depth) => sum + depth, 0) : null,
      batchCounts: { measurement: "unmeasured", count: null },
    },
    invariants: {
      uniqueOperationIds:
        new Set(successful.map((sample) => sample.operationId)).size === successful.length,
      exactPlannedSamples: samples.length === planned && successful.length === planned,
      uniqueResourceUids:
        new Set(successful.map((sample) => sample.resourceUid)).size === organizationCount,
      expectedGenerations: successful.every((sample) => sample.generation === sample.ordinal + 1),
      confirmedReads:
        successful.length === planned && successful.every((sample) => sample.confirmedRead),
      independentOrganizationIsolation:
        isolationPassed && isolationChecks === Math.min(Math.max(0, organizationCount - 1), 8) * 2,
    },
    independentOrganizationIsolationChecks: isolationChecks,
  };
}

async function main() {
  const options = argumentsFrom(process.argv.slice(2));
  const temporary = mkdtempSync(
    join(process.env.TMPDIR || tmpdir(), "takos-organization-workload-"),
  );
  const workerPath = join(temporary, "organization-workload-worker.mjs");
  const persistencePath = join(temporary, "do-state");
  let mf: Miniflare | undefined;
  const reports: Array<Record<string, unknown>> = [];
  const runId = randomUUID().replaceAll("-", "").slice(0, 12);
  try {
    const profiles: Profile[] =
      options.profile === "both" ? ["equal-total", "per-organization"] : [options.profile];
    await withPostgres(async (store) => {
      for (const count of options.organizations) {
        for (const profile of profiles) {
          const { organizations, items } = profileItems(
            profile,
            count,
            options.totalWork,
            options.perOrganization,
            `${runId}-pg-${profile}-${count}`,
          );
          const postgresResult = await runPostgres(
            store,
            organizations,
            items,
            options.concurrency,
            !options.diagnosticNoPendingScan,
          );
          reports.push({
            adapter: "postgresql-17",
            ...summary(
              profile,
              count,
              items.length,
              postgresResult.elapsedMs,
              postgresResult.peakInFlight,
              postgresResult.samples,
              postgresResult.wallElapsedMs,
              postgresResult.isolationChecks.checks,
              postgresResult.isolationChecks.passed,
            ),
          });
        }
      }
    });
    await build({
      entryPoints: [resolve("tests/organization-workload-worker.ts")],
      outfile: workerPath,
      bundle: true,
      platform: "browser",
      format: "esm",
      target: "es2022",
      external: ["cloudflare:workers"],
    });
    mf = new Miniflare(
      convertV4MiniflareOptions({
        rootPath: temporary,
        scriptPath: workerPath,
        modules: true,
        name: "organization-workload",
        compatibilityDate: "2026-12-08",
        durableObjects: {
          ORGANIZATIONS: { className: "OrganizationWorkloadObject", useSQLite: true },
        },
        resourcePersistencePath: persistencePath,
        logRequests: false,
      }),
    );
    const invoke = async <T>(body: object): Promise<T> => {
      const instance = mf;
      if (instance === undefined) throw new Error("Miniflare is not initialized");
      const worker = await instance.getWorker();
      const response = await worker.fetch("http://localhost/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const value = (await response.json()) as T & { error?: string };
      if (!response.ok)
        throw new Error(value.error ?? `Durable Object workload failed: ${response.status}`);
      return value;
    };
    for (const count of options.organizations) {
      for (const profile of profiles) {
        const { organizations, items } = profileItems(
          profile,
          count,
          options.totalWork,
          options.perOrganization,
          `${runId}-${profile}-${count}`,
        );
        const uids = await invoke<{ uids: string[] }>({
          action: "setup",
          organizations,
          concurrency: options.concurrency,
        });
        if (uids.uids.length !== organizations.length)
          throw new Error(
            `Expected ${organizations.length} fixture resources, got ${uids.uids.length}`,
          );
        const uidByOrganization = new Map<string, string>();
        for (let index = 0; index < organizations.length; index++) {
          const organization = organizations[index];
          const resourceUid = uids.uids[index];
          if (organization === undefined || resourceUid === undefined || resourceUid.length === 0)
            throw new Error(`Missing fixture resource at index ${index}`);
          uidByOrganization.set(organization, resourceUid);
        }
        const durableItems: WorkItem[] = items.map((item) => {
          const resourceUid = uidByOrganization.get(item.organization);
          if (resourceUid === undefined)
            throw new Error(`Missing fixture resource for ${item.organization}`);
          return { ...item, resourceUid };
        });
        const durableResult = await runScheduled(
          durableItems,
          options.concurrency,
          async (item) => {
            const response = await invoke<{ result: Omit<Sample, "callerObservedMs"> }>({
              action: "update",
              item,
              measurePendingOutbox: !options.diagnosticNoPendingScan,
            });
            return response.result;
          },
        );
        const isolationPairs: Array<
          [
            { organization: string; resourceUid: string },
            { organization: string; resourceUid: string },
          ]
        > = [];
        const pairCount = Math.min(Math.max(0, organizations.length - 1), 8);
        for (let index = 0; index < pairCount; index++) {
          const leftOrganization = organizations[index];
          const rightOrganization = organizations[index + 1];
          if (leftOrganization === undefined || rightOrganization === undefined)
            throw new Error(`Missing isolation organization at index ${index}`);
          const leftResourceUid = uidByOrganization.get(leftOrganization);
          const rightResourceUid = uidByOrganization.get(rightOrganization);
          if (leftResourceUid === undefined || rightResourceUid === undefined)
            throw new Error(`Missing isolation resource for pair index ${index}`);
          isolationPairs.push([
            { organization: leftOrganization, resourceUid: leftResourceUid },
            { organization: rightOrganization, resourceUid: rightResourceUid },
          ]);
        }
        const isolation = await invoke<{ checks: number; passed: boolean }>({
          action: "isolation",
          pairs: isolationPairs,
        });
        const durableReport = summary(
          profile,
          count,
          items.length,
          durableResult.elapsedMs,
          durableResult.peakInFlight,
          durableResult.samples,
          durableResult.wallElapsedMs,
          isolation.checks,
          isolation.passed,
        );
        reports.push({ adapter: "miniflare-sqlite-durable-objects", ...durableReport });
      }
    }
    const failed = reports.some((report) => {
      const invariant = report.invariants as Record<string, boolean>;
      return (
        (report.errors as unknown[]).length > 0 || Object.values(invariant).some((value) => !value)
      );
    });
    console.log(
      JSON.stringify({
        schema: "takoserver.organization-workload.v1",
        runtime: {
          bun: Bun.version,
          nodeCompatibility: process.version,
          platform: process.platform,
          arch: process.arch,
        },
        inputs: options,
        reports,
        limits: [
          "Local synthetic workload only; no cloud capacity, placement, service-level, demand, or cost claim.",
          "Miniflare runs SQLite-backed Durable Objects in one local runtime; PostgreSQL is a disposable local PostgreSQL 17 Docker container.",
          "Per-organization updates are sequenced; concurrency applies across independent organizations.",
          options.diagnosticNoPendingScan
            ? "The pending-outbox scan is disabled. Neither queue depth nor queue wait was measured."
            : "Queue wait covers Host acceptance through dispatch start, including the pending-outbox inspection. Queue depth counts Host outbox entries at that point.",
          "Initial resource setup is excluded from update latency. Host target execution is an in-process synthetic fixture.",
          "Caller-observed operation samples use the Bun caller's monotonic clock around the complete update request and readback; runtimeClockPhaseSamplesMs are adapter-internal phase timings and are not caller-visible latency.",
        ],
      }),
    );
    if (failed) process.exitCode = 1;
  } finally {
    try {
      if (mf) await mf.dispose();
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  }
}

await main();
