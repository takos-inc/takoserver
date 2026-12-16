import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { SQLITE_DATABASE_FORM } from "../src/sqlite/forms.ts";
import { ValidatedMigrationSet } from "../src/sqlite/migration-set.ts";
import {
  NativeSqliteDatabase,
  type SqliteExecutionPolicy,
  type SqliteExecutionSample,
  type SqliteOperationMetrics,
} from "../src/sqlite/native.ts";
import { LocalSqliteTarget, SqliteInputBudget } from "../src/sqlite/target.ts";

const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const library = fileURLToPath(new URL("./execution-budget.so", import.meta.url));
const policy = {
  library,
  sha256: sha(readFileSync(library)),
  maxCpuMs: 30_000,
  maxWallMs: 60_000,
  maxProgressCalls: 64,
} satisfies SqliteExecutionPolicy;
const exceeded = { name: "sql_error", message: "SQLite execution limit exceeded" };
const rows = (n: number) =>
  `WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < ${n})`;
const slow = `${rows(1_000_000)} SELECT sum(x) AS n FROM seq`;
const schema = "CREATE TABLE item(n INTEGER PRIMARY KEY);";
const count = "SELECT count(*) AS n FROM item";

function directory(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "ts-budget-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function migration(...texts: string[]) {
  const files = new Map(texts.map((s, i) => [`${i}.sql`, Buffer.from(s)]));
  const body = Buffer.from(
    JSON.stringify({
      files: [...files].map(([path, bytes]) => ({
        path,
        url: `https://example.test/${path}`,
        mediaType: "application/sql",
        sha256: sha(bytes),
      })),
    }),
  );
  return ValidatedMigrationSet.verify(body, sha(body), files);
}

test("a stopped call rolls back all earlier writes and creates no measurement or write intent", async (t) => {
  const root = directory(t);
  const samples: SqliteExecutionSample[] = [];
  const events: SqliteOperationMetrics[] = [];
  let prepared = 0;
  let aborted = 0;
  const db = NativeSqliteDatabase.create(root, "db", {
    executionBudget: { ...policy, observe: (sample) => samples.push(sample) },
    meter: {
      record: (event) => events.push(event),
      prepareWrite: () => {
        prepared++;
      },
      onAbort: () => {
        aborted++;
      },
    },
  });
  try {
    db.applyMigration("init.sql", sha(schema), schema);
    const before = db.writeMarker();
    const initial = { prepared, count: events.length };
    await assert.rejects(db.query(slow), exceeded);
    await assert.rejects(
      db.execute(`${rows(100_000)} INSERT INTO item SELECT x FROM seq RETURNING n`),
      exceeded,
    );
    await assert.rejects(
      db.transaction([{ sql: "INSERT INTO item VALUES (1)" }, { sql: slow }]),
      exceeded,
    );
    assert.equal(aborted, 3);
    assert.equal(db.writeMarker(), before);
    assert.deepEqual({ prepared, count: events.length }, initial);
    assert.deepEqual(
      samples.filter((s) => s.stop).map((s) => [s.kind, s.stop, s.progressCalls]),
      [
        ["query", "progress", 64],
        ["execute", "progress", 64],
        ["transaction", "progress", 64],
      ],
    );
    assert.equal((await db.query(count)).rows[0]?.n, 0);
    assert.equal((await db.execute("INSERT INTO item VALUES(2)")).rowsWritten, 1);
    assert.equal(prepared, initial.prepared + 1);
  } finally {
    db.close();
  }
  const reopened = NativeSqliteDatabase.open(root, "db", { executionBudget: policy });
  try {
    assert.equal((await reopened.query("SELECT n FROM item")).rows[0]?.n, 2);
  } finally {
    reopened.close();
  }
});

test("two affordable statements share a transaction budget", async (t) => {
  const db = NativeSqliteDatabase.create(directory(t), "db", { executionBudget: policy });
  try {
    const sql = `${rows(2500)} SELECT sum(x) AS n FROM seq`;
    assert.equal((await db.query(sql)).rows[0]?.n, 3_126_250);
    await assert.rejects(db.transaction([{ sql }, { sql }]), exceeded);
    assert.equal((await db.query(sql)).rows[0]?.n, 3_126_250);
  } finally {
    db.close();
  }
});

test("an interrupted migration preserves the committed prefix and can be replaced before retry", async (t) => {
  const root = directory(t);
  const broken = migration(schema, `INSERT INTO item VALUES(1); ${slow}`);
  const db = NativeSqliteDatabase.create(root, "db", { executionBudget: policy });
  try {
    assert.throws(() => db.applyMigrationSet(broken), { name: "migration_sql_error" });
    assert.equal(db.migrationEntries().length, 1);
    assert.equal((await db.query(count)).rows[0]?.n, 0);
  } finally {
    db.close();
  }
  const after = NativeSqliteDatabase.open(root, "db", { executionBudget: policy });
  try {
    const accepted = migration(schema, "INSERT INTO item VALUES(7)");
    after.applyMigrationSet(accepted);
    after.applyMigrationSet(accepted);
    assert.equal(after.migrationEntries().length, 2);
    assert.equal((await after.query("SELECT n FROM item")).rows[0]?.n, 7);
  } finally {
    after.close();
  }
});

test("a migration full of tiny statements stops before its last instruction", async (t) => {
  const observations: SqliteExecutionSample[] = [];
  const db = NativeSqliteDatabase.create(directory(t), "db", {
    executionBudget: {
      ...policy,
      maxCpuMs: 2,
      maxProgressCalls: 1_000_000,
      observe: (sample) => observations.push(sample),
    },
  });
  try {
    // A single file has one budget, including across all the short statements.
    const text = `${schema}${"INSERT INTO item DEFAULT VALUES;".repeat(10_000)}`;
    assert.throws(() => db.applyMigration("tiny.sql", sha(text), text), exceeded);
    await Promise.resolve();
    assert.equal(observations[0]?.stop, "cpu");
    assert((observations[0]?.completedStatements ?? Number.POSITIVE_INFINITY) < 10_001);
    assert.deepEqual(db.migrationEntries(), []);
    await assert.rejects(db.query(count), /no such table/u);
  } finally {
    db.close();
  }
});

for (const reason of ["cpu", "wall"] as const) {
  test(`the native ${reason} clock stops work even with spare progress callbacks`, async (t) => {
    const observations: SqliteExecutionSample[] = [];
    const db = NativeSqliteDatabase.create(directory(t), "db", {
      executionBudget: {
        ...policy,
        maxProgressCalls: 1_000_000,
        [reason === "cpu" ? "maxCpuMs" : "maxWallMs"]: 2,
        observe(sample) {
          observations.push(sample);
        },
      },
    });
    try {
      await assert.rejects(db.execute(slow), exceeded);
      assert.equal(observations.length, 1);
      assert.equal(observations[0]?.stop, reason);
      assert((observations[0]?.[reason === "cpu" ? "cpuMicros" : "wallMicros"] ?? 0) >= 2000);
    } finally {
      db.close();
    }
  });
}

test("a missing or mismatched operator library fails closed without stranding the UID", (t) => {
  const root = directory(t);
  for (const executionBudget of [
    { ...policy, library: join(root, "absent.so") },
    { ...policy, sha256: "0".repeat(64) },
  ]) {
    assert.throws(() => NativeSqliteDatabase.create(root, "db", { executionBudget }), {
      name: "backend_unavailable",
    });
    assert(!existsSync(NativeSqliteDatabase.path(root, "db")));
  }
  const db = NativeSqliteDatabase.create(root, "db", { executionBudget: policy });
  db.close();
  assert.throws(
    () =>
      NativeSqliteDatabase.open(root, "db", {
        executionBudget: { ...policy, sha256: "0".repeat(64) },
      }),
    { name: "backend_unavailable" },
  );
});

test("the controller is private to the Host and observer errors cannot affect commits", async (t) => {
  const db = NativeSqliteDatabase.create(directory(t), "db", {
    executionBudget: {
      ...policy,
      observe: () => {
        throw new Error("diagnostic sink unavailable");
      },
    },
  });
  try {
    db.applyMigration("init.sql", sha(schema), schema);
    const command = "SELECT _takos_execution_budget(0, 0, 0)";
    await assert.rejects(db.execute(command), { name: "sql_error" });
    assert.throws(() => db.applyMigration("invalid.sql", sha(command), command), {
      name: "sql_error",
    });
    await assert.rejects(db.query(slow), exceeded);
    await db.execute("INSERT INTO item VALUES(1)");
    assert.equal((await db.query(count)).rows[0]?.n, 1);
  } finally {
    db.close();
  }
});

test("a stopped operation frees the local queue and payload budget for a neighboring database", async (t) => {
  const root = directory(t);
  const organization = "org-budget";
  const inputBudget = new SqliteInputBudget({ database: 1024, organization: 2048, node: 2048 });
  const initial = { ...policy };
  const target = new LocalSqliteTarget({
    root,
    organization,
    executionBudget: initial,
    inputBudget,
  });
  initial.maxProgressCalls = 1_000_000;
  try {
    for (const uid of ["busy", "quiet"]) {
      const result = await target.execute(
        {
          organization,
          operationId: `create-${uid}`,
          resourceUid: uid,
          generation: 1,
          form: SQLITE_DATABASE_FORM,
          action: "create",
          spec: {},
        },
        {},
      );
      assert.equal(result.status, "succeeded");
    }
    const a = target.binding(organization, "busy", () => true);
    const b = target.binding(organization, "quiet", () => true);
    const first = a.query(slow);
    const second = b.query("SELECT 42 AS n");
    const [, response] = await Promise.all([assert.rejects(first, exceeded), second]);
    assert.equal(response.rows[0]?.n, 42);
    assert.equal(inputBudget.pending(organization, "busy").node, 0);
    assert.equal((await a.query("SELECT 8 AS n")).rows[0]?.n, 8);
  } finally {
    target.close();
  }
});
