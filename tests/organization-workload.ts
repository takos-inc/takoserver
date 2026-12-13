import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { withPostgres } from "../scripts/postgres-test.ts";
import type { Mutation } from "../src/core/model.ts";
import { Problem } from "../src/core/problem.ts";
import type { Store } from "../src/storage/transaction.ts";
import { create, fixture, key, operation, target } from "./host-contract.ts";

type Profile = "equal-total" | "per-organization";
type WorkItem = { organization: string; ordinal: number; resourceUid: string };
type Sample = {
  organization: string;
  ordinal: number;
  acceptedMs: number;
  dispatchMs: number;
  totalMs: number;
  queueWaitMs: number;
  queuedBeforeDispatch: number;
  operationId: string;
  resourceUid: string;
  generation: number;
  confirmedRead: boolean;
  callerObservedMs: number;
  error?: string;
};

function argumentsFrom(argv: string[]) {
  const values = new Map<string, string>();
  const supported = new Set([
    "--organizations",
    "--total-work",
    "--per-organization",
    "--concurrency",
    "--profile",
  ]);
  for (let index = 0; index < argv.length; index++) {
    const name = argv[index];
    if (name === undefined) throw new Error("Missing option name");
    if (!name.startsWith("--")) throw new Error(`Unexpected argument: ${name}`);
    if (!supported.has(name)) throw new Error(`Unknown option: ${name}`);
    if (values.has(name)) throw new Error(`Duplicate option: ${name}`);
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
  };
}

function percentile(values: number[], fraction: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const nearestRank = Math.ceil(fraction * sorted.length) - 1;
  const value = sorted[nearestRank];
  if (value === undefined) throw new RangeError(`No sample at percentile rank ${nearestRank}`);
  return value;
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
    totalMs: 0,
    queueWaitMs: 0,
    queuedBeforeDispatch: 0,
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
) {
  const resources = new Map<string, string>();
  const setupState = { active: 0, peak: 0 };
  const setupWaiters: Array<() => void> = [];
  await Promise.all(
    organizations.map((organization) =>
      withLimit(
        concurrency,
        async () => {
          const { host, principal } = await fixture(store, organization, 1);
          const accepted = operation(
            await host.mutate(principal, key(`${organization}-seed`), create("seed")),
          );
          await host.dispatch(organization, accepted.id, target);
          resources.set(organization, accepted.resourceUid);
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
  const scheduled = await runScheduled(scheduledItems, concurrency, async (item) => {
    const { host, principal } = await fixture(store, item.organization, 1);
    const mutation: Mutation = {
      action: "update",
      uid: item.resourceUid,
      generation: item.ordinal,
      body: { spec: { value: `revision-${item.ordinal + 1}` } },
    };
    const started = performance.now();
    const accepted = operation(
      await host.mutate(principal, key(`${item.organization}-update-${item.ordinal}`), mutation),
    );
    const acceptedAt = performance.now();
    const queuedBeforeDispatch = (await host.pending(item.organization)).length;
    const dispatchStarted = performance.now();
    const result = await host.dispatch(item.organization, accepted.id, target);
    const finished = performance.now();
    if (result?.status !== "succeeded")
      throw new Error(`update did not succeed for ${item.organization}/${item.ordinal}`);
    const current = await host.read(principal, item.resourceUid);
    if (current.confirmed?.generation !== item.ordinal + 1)
      throw new Error(`update readback failed for ${item.organization}/${item.ordinal}`);
    return {
      ...item,
      acceptedMs: acceptedAt - started,
      dispatchMs: finished - dispatchStarted,
      totalMs: finished - started,
      queueWaitMs: dispatchStarted - acceptedAt,
      queuedBeforeDispatch,
      operationId: accepted.id,
      generation: current.confirmed.generation,
      confirmedRead: true,
    };
  });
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
  const durations = (select: (sample: Sample) => number) => successful.map(select);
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
    callerObservedOperationMs: {
      p95: percentile(
        durations((sample) => sample.callerObservedMs),
        0.95,
      ),
      p99: percentile(
        durations((sample) => sample.callerObservedMs),
        0.99,
      ),
    },
    runtimeClockPhaseSamplesMs: {
      acceptance: {
        p95: percentile(
          durations((sample) => sample.acceptedMs),
          0.95,
        ),
        p99: percentile(
          durations((sample) => sample.acceptedMs),
          0.99,
        ),
      },
      dispatch: {
        p95: percentile(
          durations((sample) => sample.dispatchMs),
          0.95,
        ),
        p99: percentile(
          durations((sample) => sample.dispatchMs),
          0.99,
        ),
      },
      total: {
        p95: percentile(
          durations((sample) => sample.totalMs),
          0.95,
        ),
        p99: percentile(
          durations((sample) => sample.totalMs),
          0.99,
        ),
      },
      queueWait: {
        p95: percentile(
          durations((sample) => sample.queueWaitMs),
          0.95,
        ),
        p99: percentile(
          durations((sample) => sample.queueWaitMs),
          0.99,
        ),
      },
    },
    queuedWork: {
      samplesWithPendingOutbox: successful.filter((sample) => sample.queuedBeforeDispatch > 0)
        .length,
      maxPendingOutboxBeforeDispatch: Math.max(
        0,
        ...successful.map((sample) => sample.queuedBeforeDispatch),
      ),
      totalObservedPendingOutbox: successful.reduce(
        (sum, sample) => sum + sample.queuedBeforeDispatch,
        0,
      ),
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
          "Queue wait is measured between Host acceptance and the benchmark dispatch call and includes the pending-outbox inspection; queued work counts Host outbox entries at that point.",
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
