import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { createApi, HostKeys, type Operation, type Target } from "../src/index.ts";
import {
  localSqliteAdmission,
  queueWaitLimit,
  type SqliteTiming,
} from "../src/sqlite/admission.ts";
import { openSqliteConnection } from "../src/sqlite/execution-budget.ts";
import {
  SQLITE_DATABASE_FORM,
  SQLITE_MIGRATION_APPLICATION_FORM,
  SQLITE_MIGRATION_SET_FORM,
  sqliteForms,
} from "../src/sqlite/forms.ts";
import { ValidatedMigrationSet } from "../src/sqlite/migration-set.ts";
import {
  LocalSqliteTarget,
  type SqliteExecutionSample,
  SqliteInputBudget,
  type SqliteInputBytes,
} from "../src/sqlite/target.ts";
import { get } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

type Kind = "like" | "search" | "completion";
type Binding = ReturnType<LocalSqliteTarget["binding"]>;
type Scenario = {
  workload: number;
  operations: Array<{ database: number; ordinal: number; kind: Kind; noisy: boolean }>;
};

const ORGANIZATION = "sqlite-workload-org";
const BASE_URL = "https://sqlite-workload.test/v1";
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const migrationSql = `
CREATE TABLE benchmark_identity(uid TEXT PRIMARY KEY);
CREATE TABLE posts(uid TEXT PRIMARY KEY, body TEXT NOT NULL);
CREATE VIRTUAL TABLE search_index USING fts5(post_uid UNINDEXED, body);
CREATE TABLE likes(uid TEXT PRIMARY KEY, post_uid TEXT NOT NULL, actor TEXT NOT NULL);
CREATE TABLE notification_outbox(uid TEXT PRIMARY KEY, database_uid TEXT NOT NULL, like_uid TEXT NOT NULL UNIQUE);
CREATE TRIGGER like_notification AFTER INSERT ON likes BEGIN
  INSERT INTO notification_outbox(uid, database_uid, like_uid)
  VALUES ('notice:' || new.uid, (SELECT uid FROM benchmark_identity), new.uid);
END;
CREATE TABLE runs(uid TEXT PRIMARY KEY, state TEXT NOT NULL, version INTEGER NOT NULL);
CREATE TABLE run_messages(run_uid TEXT NOT NULL, seq INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(run_uid, seq));
CREATE TABLE completion_outbox(uid TEXT PRIMARY KEY, database_uid TEXT NOT NULL);
`;
const migrationBytes = new TextEncoder().encode(migrationSql);
const manifestBytes = new TextEncoder().encode(
  JSON.stringify({
    files: [
      {
        path: "0001-workload.sql",
        sha256: hash(migrationBytes),
        url: "https://sqlite-workload.invalid/0001-workload.sql",
        mediaType: "application/sql",
      },
    ],
  }),
);
const migrationSet = ValidatedMigrationSet.verify(
  manifestBytes,
  hash(manifestBytes),
  new Map([["0001-workload.sql", migrationBytes]]),
);

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing workload input or sample group");
  return value;
}
function argumentsFrom(argv: string[]) {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = required(argv[i]);
    if (
      ![
        "--databases",
        "--workload",
        "--concurrency",
        "--input-bytes",
        "--max-queue-wait-ms",
        "--execution-sha256",
      ].includes(arg) ||
      values.has(arg)
    )
      throw new Error(`Unknown or repeated argument: ${arg}`);
    const value = argv[++i];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
    values.set(arg, value);
  }
  const databases = (values.get("--databases") ?? "1,10,100").split(",").map(Number);
  const workload = Number(values.get("--workload") ?? 300);
  const concurrency = Number(values.get("--concurrency") ?? 8);
  if (
    databases.length === 0 ||
    databases.some((count) => !Number.isInteger(count) || count < 1 || count > 100) ||
    !Number.isInteger(workload) ||
    workload < 6 ||
    workload > 100_000 ||
    !Number.isInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > 128
  ) {
    throw new Error("Expected database counts 1..100, workload 6..100000, concurrency 1..128");
  }
  const capacity = values.get("--input-bytes");
  let inputBytes: SqliteInputBytes | undefined;
  if (capacity !== undefined) {
    if (!/^[1-9][0-9]*,[1-9][0-9]*,[1-9][0-9]*$/.test(capacity))
      throw new Error("Expected --input-bytes database,organization,node");
    const [database, organization, node] = capacity.split(",").map(Number);
    inputBytes = {
      database: required(database),
      organization: required(organization),
      node: required(node),
    };
  }
  const limit = values.get("--max-queue-wait-ms");
  if (limit !== undefined && !/^[1-9]\d*$/.test(limit))
    throw new Error("Expected a positive queue wait in milliseconds");
  const maxQueueWaitMs = queueWaitLimit(limit === undefined ? undefined : Number(limit));
  const executionSha256 = values.get("--execution-sha256");
  if (executionSha256 !== undefined && !/^[a-f0-9]{64}$/.test(executionSha256))
    throw new Error("Expected a lowercase SHA-256 digest for execution-budget.so");
  return {
    databases: [...new Set(databases)],
    workload,
    concurrency,
    inputBytes,
    maxQueueWaitMs,
    executionSha256,
  };
}

const emptyExecution = () => ({
  samples: 0,
  cpuMicros: 0,
  wallMicros: 0,
  progressCalls: 0,
  stopped: 0,
});
async function installTargets(count: number, options: ReturnType<typeof argumentsFrom>) {
  const { inputBytes, maxQueueWaitMs, executionSha256 } = options;
  const inputBudget = inputBytes && new SqliteInputBudget(inputBytes);
  const execution = emptyExecution();
  const executionBudget =
    executionSha256 === undefined
      ? undefined
      : {
          library: fileURLToPath(new URL("./execution-budget.so", import.meta.url)),
          sha256: executionSha256,
          maxProgressCalls: 64,
          maxCpuMs: 30_000,
          maxWallMs: 60_000,
          observe(sample: SqliteExecutionSample) {
            execution.samples++;
            execution.cpuMicros += sample.cpuMicros;
            execution.wallMicros += sample.wallMicros;
            execution.progressCalls += sample.progressCalls;
            if (sample.stop !== null) execution.stopped++;
          },
        };
  // Report an unavailable engine before creating the first database.
  // Each real connection still verifies its own open library descriptor.
  if (executionBudget) openSqliteConnection(":memory:", executionBudget).close();
  const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "takos-sqlite-workload-"));
  const sets = new Map([[migrationSet.manifestSha256, migrationSet]]);
  const open = () =>
    new LocalSqliteTarget({
      root,
      inputBudget,
      maxQueueWaitMs,
      executionBudget,
      organization: ORGANIZATION,
      resolveSet: (organization, _uid, digest) =>
        organization === ORGANIZATION ? (sets.get(digest) ?? null) : null,
    });
  let target = open();
  const adapter: Target = {
    execute: (job, inputs) => target.execute(job, inputs),
    reconcile: (job) => target.reconcile(job),
    observe: (organization, resource) => target.observe(organization, resource),
  };
  const api = createApi({
    baseUrl: BASE_URL,
    store: memoryStore(),
    keys: await HostKeys.fromBytes(new Uint8Array(32).fill(0x51), new Uint8Array(32).fill(0x52)),
    forms: sqliteForms.map((form) => ({ ...form, listed: true })),
    capacity: count * 3 + 2,
    target: adapter,
    authorize: function* () {
      yield* get("fixture", "rights");
      return { write: true, billing: true };
    },
    authenticate: async () => ({ organization: ORGANIZATION, actor: "workload", sessionId: null }),
  });

  const request = async <T>(path: string, status: number, method = "GET", body?: object) => {
    const response = await api.fetch(
      new Request(BASE_URL + path, {
        method,
        headers: {
          Authorization: "Bearer synthetic-workload",
          ...(method === "GET" ? {} : { "Idempotency-Key": crypto.randomUUID() }),
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    );
    const text = await response.text();
    assert.equal(response.status, status, text);
    return JSON.parse(text || "null") as T;
  };
  const create = async (form: string, spec: object = {}) => {
    const op = await request<Operation>("/resources", 202, "POST", {
      form,
      spec,
      name: `workload-${crypto.randomUUID()}`,
    });
    const result = await api.host.dispatch(ORGANIZATION, op.id, adapter);
    assert(result, `No final SQLite operation for ${form}`);
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    return op.resourceUid;
  };

  try {
    const setUid = await create(SQLITE_MIGRATION_SET_FORM, {
      artifact: {
        url: "https://sqlite-workload.invalid/manifest.json",
        sha256: migrationSet.manifestSha256,
      },
    });
    const bindings: Binding[] = [];
    const uids: string[] = [];
    for (let i = 0; i < count; i++) {
      const uid = await create(SQLITE_DATABASE_FORM);
      const appUid = await create(SQLITE_MIGRATION_APPLICATION_FORM, {
        database: { resourceUid: uid },
        migrationSet: { resourceUid: setUid },
      });
      const observed = await request<{ observed: { ready?: boolean } }>(
        `/resources/${appUid}?refresh=true`,
        200,
      );
      assert.equal(observed.observed.ready, true, `migration must complete for database ${i}`);
      const binding = target.binding(ORGANIZATION, uid, () => true);
      await binding.execute("INSERT INTO benchmark_identity(uid) VALUES (?1)", [uid]);
      await binding.execute("INSERT INTO posts(uid, body) VALUES (?1, ?2)", [
        `post-${uid}`,
        `synthetic workload dbtoken${i} for ${uid}`,
      ]);
      await binding.execute("INSERT INTO search_index(post_uid, body) VALUES (?1, ?2)", [
        `post-${uid}`,
        `synthetic workload dbtoken${i} for ${uid}`,
      ]);
      uids.push(uid);
      bindings.push(binding);
    }
    return {
      root,
      uids,
      bindings,
      inputBudget,
      execution: executionBudget ? execution : undefined,
      close: () => target.close(),
      reopen() {
        target.close();
        target = open();
        for (const [i, uid] of uids.entries())
          bindings[i] = target.binding(ORGANIZATION, uid, () => true);
      },
    };
  } catch (error) {
    target.close();
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function planScenario(databases: number, workload: number, noisyNeighbor: boolean): Scenario {
  const operations: Scenario["operations"] = [];
  const mix: Kind[] = ["like", "search", "completion"];
  // For database counts divisible by three, rotate the first UID each round.
  // Otherwise the per-UID operation mix would be permanently tied to one kind.
  const distribute = (index: number, count: number) =>
    (index + (count % mix.length === 0 ? Math.floor(index / count) : 0)) % count;
  for (let ordinal = 0; ordinal < workload; ordinal++) {
    const noisy = noisyNeighbor && databases > 1 && ordinal % 2 === 1;
    const distributedDatabase =
      noisyNeighbor && databases > 1
        ? distribute(Math.floor(ordinal / 2), databases - 1) + 1
        : distribute(ordinal, databases);
    operations.push({
      database: noisy ? 0 : distributedDatabase,
      ordinal,
      kind: required(mix[ordinal % mix.length]),
      noisy,
    });
  }
  return { workload, operations };
}

function percentile(values: number[], fraction: number) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return required(sorted[Math.ceil(fraction * sorted.length) - 1]);
}

function distribution(samples: number[]) {
  return {
    p50: percentile(samples, 0.5),
    p95: percentile(samples, 0.95),
    p99: percentile(samples, 0.99),
  };
}

function phases(timings: SqliteTiming[]) {
  return {
    sampleCount: timings.length,
    waitMs: distribution(timings.map((t) => t.waitMs)),
    runMs: distribution(timings.map((t) => t.runMs)),
  };
}

function stats(samples: number[], errors: number, elapsedMs: number) {
  return {
    sampleCount: samples.length,
    errors,
    elapsedMs,
    throughputPerSecond: elapsedMs > 0 ? (samples.length * 1000) / elapsedMs : 0,
    latencyMs: distribution(samples),
  };
}

async function perform(
  binding: Binding,
  uid: string,
  databaseIndex: number,
  ordinal: number,
  kind: Kind,
) {
  if (kind === "like") {
    await binding.transaction([
      {
        sql: "INSERT INTO likes(uid, post_uid, actor) VALUES (?1, ?2, ?3)",
        params: [`like-${uid}-${ordinal}`, `post-${uid}`, `actor-${ordinal}`],
      },
    ]);
    return;
  }
  if (kind === "search") {
    const result = await binding.query(
      "SELECT post_uid FROM search_index WHERE body MATCH ?1 LIMIT 20",
      [`dbtoken${databaseIndex}`],
    );
    assert.equal(result.rows.length, 1, `search should see only the seeded row for ${uid}`);
    assert.equal(result.rows[0]?.post_uid, `post-${uid}`, `search crossed database UID ${uid}`);
    return;
  }
  await binding.transaction([
    {
      sql: "INSERT INTO runs(uid, state, version) VALUES (?1, 'running', 0)",
      params: [`run-${uid}-${ordinal}`],
    },
    {
      sql: "UPDATE runs SET state='completed', version=version+1 WHERE uid=?1 AND state='running'",
      params: [`run-${uid}-${ordinal}`],
    },
    {
      sql: "INSERT INTO run_messages(run_uid, seq, body) VALUES (?1, 1, ?2)",
      params: [`run-${uid}-${ordinal}`, `complete-${uid}-${ordinal}`],
    },
    {
      sql: "INSERT INTO completion_outbox(uid, database_uid) VALUES (?1, ?2)",
      params: [`completion-${uid}-${ordinal}`, uid],
    },
  ]);
}

async function runScenario(
  fixture: Awaited<ReturnType<typeof installTargets>>,
  scenario: Scenario,
  concurrency: number,
) {
  const samples: number[] = [];
  const samplesByUid = new Map(fixture.uids.map((uid) => [uid, [] as number[]]));
  const samplesByKind = new Map<Kind, number[]>([
    ["like", []],
    ["search", []],
    ["completion", []],
  ]);
  const counters = new Map(
    fixture.uids.map((uid) => [uid, { likes: 0, searches: 0, completions: 0 }]),
  );
  const errors: string[] = [];
  const errorsByUid = new Map(fixture.uids.map((uid) => [uid, 0]));
  const errorsByKind = new Map<Kind, number>([
    ["like", 0],
    ["search", 0],
    ["completion", 0],
  ]);
  let cursor = 0;
  const timings: SqliteTiming[] = [];
  let sampledNodeBytes = 0;
  const unsubscribe = localSqliteAdmission.observe((timing) => {
    timings.push(timing);
    if (fixture.inputBudget) {
      const pending = fixture.inputBudget.pending(timing.organization, timing.uid);
      sampledNodeBytes = Math.max(sampledNodeBytes, pending.node);
    }
  });
  // Exclude migrations, seed data, resetting tables and durable readback.
  if (fixture.execution) Object.assign(fixture.execution, emptyExecution());
  const beforeCpu = process.threadCpuUsage();
  const started = performance.now();
  try {
    await Promise.all(
      Array.from({ length: Math.min(concurrency, scenario.operations.length) }, async () => {
        while (true) {
          const index = cursor++;
          if (index >= scenario.operations.length) return;
          const operation = required(scenario.operations[index]);
          const uid = required(fixture.uids[operation.database]);
          const before = performance.now();
          try {
            await perform(
              required(fixture.bindings[operation.database]),
              uid,
              operation.database,
              operation.ordinal,
              operation.kind,
            );
            const elapsed = performance.now() - before;
            samples.push(elapsed);
            required(samplesByUid.get(uid)).push(elapsed);
            required(samplesByKind.get(operation.kind)).push(elapsed);
            const counts = required(counters.get(uid));
            if (operation.kind === "like") counts.likes++;
            if (operation.kind === "search") counts.searches++;
            if (operation.kind === "completion") counts.completions++;
          } catch (error) {
            errors.push(`${operation.kind} on ${uid}: ${String(error)}`);
            errorsByUid.set(uid, required(errorsByUid.get(uid)) + 1);
            errorsByKind.set(operation.kind, required(errorsByKind.get(operation.kind)) + 1);
          }
        }
      }),
    );
  } finally {
    unsubscribe();
  }
  const elapsedMs = performance.now() - started;
  const cpu = process.threadCpuUsage(beforeCpu);
  const execution = fixture.execution && { ...fixture.execution };
  if (execution && !errors.length) {
    assert.equal(execution.samples, scenario.operations.length);
    assert.equal(execution.stopped, 0);
  }
  assert(timings.every((t) => t.organization === ORGANIZATION && samplesByUid.has(t.uid)));
  assert(timings.length >= samples.length && timings.length <= scenario.operations.length);
  if (!errors.length) {
    // Every operation makes one binding call. Check the UID as well as the total.
    const measured = new Map<string, number>();
    for (const { uid } of timings) measured.set(uid, (measured.get(uid) ?? 0) + 1);
    for (const [uid, times] of samplesByUid)
      assert.equal(measured.get(uid) ?? 0, times.length, `mismatched timing count for ${uid}`);
  }

  fixture.reopen();
  const durable = [];
  for (let index = 0; index < fixture.uids.length; index++) {
    const uid = required(fixture.uids[index]);
    const binding = required(fixture.bindings[index]);
    const expected = required(counters.get(uid));
    const result = await binding.query(
      `SELECT
        (SELECT count(*) FROM benchmark_identity WHERE uid=?1) AS identity_count,
        (SELECT count(*) FROM likes WHERE uid LIKE ?2) AS likes,
        (SELECT count(*) FROM notification_outbox WHERE database_uid=?1) AS notices,
        (SELECT count(*) FROM runs WHERE state='completed' AND uid LIKE ?3) AS completed_runs,
        (SELECT count(*) FROM run_messages WHERE run_uid LIKE ?3) AS messages,
        (SELECT count(*) FROM completion_outbox WHERE database_uid=?1) AS completions`,
      [uid, `like-${uid}-%`, `run-${uid}-%`],
    );
    const row = result.rows[0] as Record<string, number>;
    const expectedCounts = {
      identity: 1,
      likes: expected.likes,
      notices: expected.likes,
      completedRuns: expected.completions,
      messages: expected.completions,
      completions: expected.completions,
    };
    const actualCounts = {
      identity: row.identity_count,
      likes: row.likes,
      notices: row.notices,
      completedRuns: row.completed_runs,
      messages: row.messages,
      completions: row.completions,
    };
    assert.deepEqual(actualCounts, expectedCounts, `durable counts differ for UID ${uid}`);
    const foreign = await binding.query(
      "SELECT count(*) AS n FROM notification_outbox WHERE database_uid<>?1 UNION ALL SELECT count(*) FROM completion_outbox WHERE database_uid<>?1",
      [uid],
    );
    assert(
      foreign.rows.every((entry) => entry.n === 0),
      `cross-database write found in ${uid}`,
    );
    durable.push({ uid, expected: expectedCounts, actual: actualCounts });
  }

  const neighbors = fixture.uids.slice(1);
  if (fixture.inputBudget) {
    for (const uid of fixture.uids)
      assert.deepEqual(fixture.inputBudget.pending(ORGANIZATION, uid), {
        node: 0,
        organization: 0,
        database: 0,
      });
  }
  return {
    summary: stats(samples, errors.length, elapsedMs),
    threadCpuMicros: cpu.user + cpu.system,
    execution,
    dispatch: {
      all: phases(timings),
      neighbors: neighbors.length ? phases(timings.filter((t) => t.uid !== fixture.uids[0])) : null,
      notDispatched: scenario.operations.length - timings.length,
      ...(fixture.inputBudget ? { maxSampledPendingInputBytes: sampledNodeBytes } : {}),
    },
    neighbors:
      neighbors.length === 0
        ? null
        : stats(
            neighbors.flatMap((uid) => required(samplesByUid.get(uid))),
            neighbors.reduce((total, uid) => total + required(errorsByUid.get(uid)), 0),
            elapsedMs,
          ),
    errors,
    byOperation: Object.fromEntries(
      [...samplesByKind].map(([kind, times]) => [
        kind,
        stats(times, required(errorsByKind.get(kind)), elapsedMs),
      ]),
    ),
    byDatabase: Object.fromEntries(
      [...samplesByUid].map(([uid, times]) => [
        uid,
        stats(times, required(errorsByUid.get(uid)), elapsedMs),
      ]),
    ),
    durable,
  };
}

async function resetWorkload(fixture: Awaited<ReturnType<typeof installTargets>>) {
  for (const binding of fixture.bindings) {
    await binding.transaction([
      { sql: "DELETE FROM notification_outbox" },
      { sql: "DELETE FROM likes" },
      { sql: "DELETE FROM completion_outbox" },
      { sql: "DELETE FROM run_messages" },
      { sql: "DELETE FROM runs" },
    ]);
  }
}

async function main() {
  const options = argumentsFrom(process.argv.slice(2));
  const results = [];
  const comparisons = [];
  for (const databaseCount of options.databases) {
    const fixture = await installTargets(databaseCount, options);
    try {
      for (const noisyNeighbor of [false, true]) {
        await resetWorkload(fixture);
        const scenario = planScenario(databaseCount, options.workload, noisyNeighbor);
        results.push({
          databaseCount,
          scenario: noisyNeighbor ? "concentrated-noisy-neighbor" : "quiet-distributed",
          totalWork: scenario.operations.length,
          noisyOperations: scenario.operations.filter((operation) => operation.noisy).length,
          result: await runScenario(fixture, scenario, options.concurrency),
        });
      }
      const quiet = results.at(-2)?.result.neighbors;
      const noisy = results.at(-1)?.result.neighbors;
      const baseline = quiet?.latencyMs.p95,
        concentrated = noisy?.latencyMs.p95;
      comparisons.push({
        databaseCount,
        baselineP95Ms: baseline ?? null,
        concentratedP95Ms: concentrated ?? null,
        changePercent:
          baseline &&
          concentrated !== undefined &&
          concentrated !== null &&
          !quiet?.errors &&
          !noisy?.errors
            ? 100 * (concentrated / baseline - 1)
            : null,
      });
    } finally {
      fixture.close();
      rmSync(fixture.root, { recursive: true, force: true });
    }
  }
  process.stdout.write(
    `${JSON.stringify(
      {
        schema: "takoserver.sqlite-workload.v1",
        generatedAt: new Date().toISOString(),
        runtime: { node: process.version, platform: process.platform, arch: process.arch },
        engine: "LocalSqliteTarget -> UID binding -> node:sqlite DatabaseSync (native SQLite)",
        workload: options,
        measurements: results,
        neighborComparisons: comparisons,
        interpretation:
          "Local synthetic measurements only; no latency threshold is an acceptance gate.",
      },
      null,
      2,
    )}\n`,
  );
  if (results.some((measurement) => measurement.result.summary.errors > 0)) process.exitCode = 1;
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exitCode = 1;
});
