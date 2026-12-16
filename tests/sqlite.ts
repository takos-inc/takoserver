import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { NativeSqliteDatabase } from "../src/sqlite/native.ts";

import { payloadSelect, RESULT_LIMIT } from "./sqlite-result-limit.ts";

const digest = (sql: string) => createHash("sha256").update(sql, "utf8").digest("hex");

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "takos-sqlite-"));
  const db = NativeSqliteDatabase.create(root, "uid-a");
  const sql = `
    CREATE TABLE item(id INTEGER PRIMARY KEY, text TEXT, bytes BLOB);
    CREATE TABLE audit(id INTEGER PRIMARY KEY);
    CREATE TRIGGER item_audit AFTER INSERT ON item BEGIN
      INSERT INTO audit(id) VALUES (new.id);
    END;
    CREATE VIRTUAL TABLE search USING fts5(text, tokenize='unicode61');
  `;
  db.applyMigration("001.sql", digest(sql), sql);
  return {
    root,
    db,
    cleanup: () => {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("invalid execution policies fail before database creation without loading an extension", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ts-budget-options-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = {
    library: join(root, "unused.so"),
    sha256: "0".repeat(64),
    maxProgressCalls: 20,
    maxCpuMs: 150,
    maxWallMs: 300,
  };
  for (const invalid of [
    { library: "relative.so" },
    { sha256: "unknown" },
    { maxCpuMs: 0 },
    { maxWallMs: 0.5 },
    { maxProgressCalls: 2 ** 31 },
    { maxProgressCalls: Number.NaN },
  ]) {
    assert.throws(
      () => NativeSqliteDatabase.create(root, "db", { executionBudget: { ...base, ...invalid } }),
      TypeError,
    );
  }
  // No partial file, no native library required by the default path.
  NativeSqliteDatabase.create(root, "db").close();
});

test("UID isolation, durable reopen, direct changes, BLOB and FTS5", async () => {
  const f = fixture();
  try {
    assert.equal(
      (
        await f.db.execute("INSERT INTO item(text, bytes) VALUES (?1, ?2) RETURNING id", [
          "hello",
          { encoding: "base64", data: "AAEC" },
        ])
      ).rowsWritten,
      1,
    );
    assert.deepEqual((await f.db.query("SELECT bytes FROM item")).rows[0]?.bytes, {
      encoding: "base64",
      data: "AAEC",
    });
    assert.equal((await f.db.query("SELECT count(*) AS n FROM audit")).rows[0]?.n, 1);
    assert.equal((await f.db.execute("SELECT count(*) AS n FROM audit")).rowsWritten, 0);
    assert.equal(
      (
        await f.db.execute(
          "WITH c(v) AS (VALUES ('cte')) INSERT INTO item(text) SELECT v FROM c RETURNING id",
        )
      ).rowsWritten,
      1,
    );
    assert.equal(
      (await f.db.execute("INSERT INTO search(text) VALUES ('日本語 検索')")).rowsWritten,
      1,
    );
    assert.equal(
      (await f.db.query("SELECT count(*) AS n FROM search WHERE search MATCH '日本語'")).rows[0]?.n,
      1,
    );
    f.db.close();
    const reopened = NativeSqliteDatabase.open(f.root, "uid-a");
    try {
      assert.equal((await reopened.query("SELECT count(*) AS n FROM item")).rows[0]?.n, 2);
      assert.deepEqual(
        reopened.migrationEntries().map((entry) => entry.path),
        ["001.sql"],
      );
    } finally {
      reopened.close();
    }
    const other = NativeSqliteDatabase.create(f.root, "uid-b");
    try {
      await assert.rejects(other.query("SELECT * FROM item"), { name: "sql_error" });
      assert.notEqual(
        NativeSqliteDatabase.path(f.root, "uid-a"),
        NativeSqliteDatabase.path(f.root, "uid-b"),
      );
    } finally {
      other.close();
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("query always rolls back effects including trigger and transaction rolls back late invalid result", async () => {
  const f = fixture();
  try {
    assert.deepEqual(
      JSON.parse(
        JSON.stringify(
          await f.db.query("INSERT INTO item(text) VALUES ('temporary') RETURNING id"),
        ),
      ),
      {
        rows: [{ id: 1 }],
        rowsWritten: 0,
      },
    );
    assert.equal((await f.db.query("SELECT count(*) AS n FROM item")).rows[0]?.n, 0);
    assert.equal((await f.db.query("SELECT count(*) AS n FROM audit")).rows[0]?.n, 0);
    await assert.rejects(
      f.db.transaction([
        { sql: "INSERT INTO item(text) VALUES ('rolled')" },
        { sql: "SELECT 9007199254740992 AS too_large" },
      ]),
      { name: "numeric_out_of_range" },
    );
    assert.equal((await f.db.query("SELECT count(*) AS n FROM item")).rows[0]?.n, 0);
    assert.equal((await f.db.query("SELECT count(*) AS n FROM audit")).rows[0]?.n, 0);
    const done = await f.db.transaction([
      { sql: "INSERT INTO item(text) VALUES ('ok')" },
      { sql: "SELECT text FROM item" },
    ]);
    assert.equal(done.results[0]?.rowsWritten, 1);
    assert.equal(done.results[1]?.rows[0]?.text, "ok");
  } finally {
    f.cleanup();
  }
});

test("runtime SQL boundaries and strict parameter shape", async () => {
  const f = fixture();
  try {
    for (const sql of [
      "SELECT 1; SELECT 2",
      "BEGIN",
      "CREATE TABLE no(id)",
      "PRAGMA user_version",
      "ATTACH ':memory:' AS other",
      "SELECT * FROM sqlite_schema",
      "SELECT * FROM _takos_migrations",
      "SELECT ?1, ?",
      "SELECT ?2",
      "SELECT :name",
      "SELECT 1 AS x, 2 AS x",
      "SELECT * FROM pragma_data_version",
    ])
      await assert.rejects(f.db.execute(sql), { name: "sql_error" }, sql);
    assert.equal(
      (await f.db.query("SELECT 'CREATE TABLE' AS x; -- trailing comment")).rows[0]?.x,
      "CREATE TABLE",
    );
    assert.equal((await f.db.query("SELECT ?1 AS x, ?2 AS y", [5, "yes"])).rows[0]?.y, "yes");
    await assert.rejects(f.db.query("SELECT ? AS x", [true as never]), TypeError);
    await assert.rejects(
      f.db.query("SELECT ? AS x", [{ encoding: "base64", data: "AA=" }]),
      TypeError,
    );
    await assert.rejects(f.db.query("SELECT ? AS x", [Number.MAX_SAFE_INTEGER + 1]), TypeError);
    await assert.rejects(f.db.query("SELECT ? AS x", []), { name: "sql_error" });
    const sparse = new Array(1);
    await assert.rejects(f.db.execute("SELECT ? AS x", sparse), TypeError);
    await assert.rejects(f.db.query("SELECT ? AS x", sparse), TypeError);
    await assert.rejects(
      f.db.transaction([
        { sql: "INSERT INTO item(text) VALUES ('must not run')" },
        { sql: "SELECT ? AS x", params: sparse },
      ]),
      TypeError,
    );
    assert.equal((await f.db.query("SELECT count(*) AS n FROM item")).rows[0]?.n, 0);
    await assert.rejects(
      (f.db.execute as (...args: unknown[]) => Promise<unknown>)("SELECT 1", [], 3),
      TypeError,
    );
  } finally {
    f.cleanup();
  }
});

test("native SQLite errors distinguish backend capacity from caller SQL", async () => {
  const f = fixture();
  try {
    await assert.rejects(f.db.execute("SELECT SQLITE_BUSY"), { name: "sql_error" });
    await f.db.execute("INSERT INTO item(id, text) VALUES (1, 'first')");
    await assert.rejects(f.db.execute("INSERT INTO item(id, text) VALUES (1, 'duplicate')"), {
      name: "sql_error",
    });

    const internals = f.db as unknown as { db: DatabaseSync; maintenance: boolean };
    internals.maintenance = true;
    try {
      const { page_count } = internals.db.prepare("PRAGMA page_count").get() as {
        page_count: number;
      };
      internals.db.exec(`PRAGMA max_page_count = ${page_count}`);
    } finally {
      internals.maintenance = false;
    }
    await assert.rejects(
      f.db.execute("INSERT INTO item(text) VALUES (?1)", ["x".repeat(1_000_000)]),
      { name: "backend_unavailable" },
    );
    assert.equal((await f.db.query("SELECT count(*) AS n FROM item")).rows[0]?.n, 1);
  } finally {
    f.cleanup();
  }
});

test("locked database reports busy and can be retried as a whole call", async () => {
  const f = fixture();
  const rival = new DatabaseSync(NativeSqliteDatabase.path(f.root, "uid-a"));
  try {
    rival.exec("BEGIN IMMEDIATE");
    await assert.rejects(f.db.execute("INSERT INTO item(text) VALUES ('retry')"), { name: "busy" });
    rival.exec("ROLLBACK");
    assert.equal((await f.db.execute("INSERT INTO item(text) VALUES ('retry')")).rowsWritten, 1);
  } finally {
    if (rival.isTransaction) rival.exec("ROLLBACK");
    rival.close();
    f.cleanup();
  }
});

test("oversize materialization rolls back an otherwise valid write", async () => {
  const f = fixture();
  try {
    await assert.rejects(
      f.db.execute("INSERT INTO item(text) VALUES (?1) RETURNING text || text AS doubled", [
        "x".repeat(600_000),
      ]),
      { name: "sql_error" },
    );
    assert.equal((await f.db.query("SELECT count(*) AS n FROM item")).rows[0]?.n, 0);
    assert.equal((await f.db.query("SELECT count(*) AS n FROM audit")).rows[0]?.n, 0);
  } finally {
    f.cleanup();
  }
});

test("migration failure rolls back schema and ledger; empty file is recorded", async () => {
  const f = fixture();
  try {
    const failed = "CREATE TABLE nope(x); SELECT * FROM nonexistent;";
    assert.throws(() => f.db.applyMigration("002.sql", "0".repeat(64), failed), TypeError);
    assert.throws(() => f.db.applyMigration("../escape.sql", digest(failed), failed), TypeError);
    assert.throws(() => f.db.applyMigration("002.sql", digest(failed), failed));
    assert.deepEqual(
      f.db.migrationEntries().map((e) => e.path),
      ["001.sql"],
    );
    await assert.rejects(f.db.query("SELECT * FROM nope"), { name: "sql_error" });
    f.db.applyMigration("002.sql", digest(" -- nothing\n"), " -- nothing\n");
    assert.deepEqual(
      f.db.migrationEntries().map((e) => e.path),
      ["001.sql", "002.sql"],
    );
    assert.throws(() => f.db.applyMigration("002.sql", digest(""), ""), {
      name: "migration_history_conflict",
    });
  } finally {
    f.cleanup();
  }
});

test("all statements and closed input objects are checked before executing any SQL", async () => {
  const f = fixture();
  try {
    const sparse = new Array(2);
    sparse[0] = { sql: "SELECT * FROM nonexistent" };
    await assert.rejects(f.db.transaction(sparse), TypeError);
    const hidden = Object.defineProperty({ sql: "SELECT 1" }, "extra", { value: 5 });
    const symbol = { sql: "SELECT 1", [Symbol("other")]: true };
    for (const s of [hidden, symbol, Object.assign(new Date(), { sql: "SELECT 1" })]) {
      await assert.rejects(f.db.transaction([{ sql: "bad syntax" }, s]), TypeError);
    }
    const valid = { encoding: "base64" as const, data: "AA==" };
    await assert.rejects(
      f.db.query("SELECT ? AS b", [Object.defineProperty({ ...valid }, "other", { value: 0 })]),
      TypeError,
    );
    for (const data of [
      "AB==",
      "AAB=",
      "AA==\n",
      "AA",
      "AA-=",
      Buffer.alloc(1_000_001).toString("base64"),
    ]) {
      await assert.rejects(f.db.query("SELECT ? AS b", [{ ...valid, data }]), TypeError);
    }
    const data = Buffer.alloc(1_000_000).toString("base64");
    assert.equal(
      (await f.db.query("SELECT length(?) AS n", [{ ...valid, data }])).rows[0]?.n,
      1_000_000,
    );
  } finally {
    f.cleanup();
  }
});

test("transaction counts the complete result envelope and rolls back a one-byte overflow", async () => {
  const f = fixture();
  try {
    const prefix = {
      sql: "INSERT INTO item(text) SELECT 'a' FROM (VALUES (1),(2),(3),(4),(5),(6),(7),(8),(9),(10))",
    };
    const fixedBytes = Buffer.byteLength(JSON.stringify({ rows: [], rowsWritten: 10 }));
    const statement = (bytes: number) => {
      const [sql, a, b, r] = payloadSelect(bytes, fixedBytes);
      return { sql, params: ["a".repeat(1_000_000), a, b, r] };
    };
    const exact = await f.db.transaction([prefix, statement(RESULT_LIMIT)]);
    assert.equal(exact.results[0]?.rowsWritten, 10);
    assert.equal(Buffer.byteLength(JSON.stringify(exact)), RESULT_LIMIT);
    await assert.rejects(f.db.transaction([prefix, statement(RESULT_LIMIT + 1)]), {
      name: "sql_error",
    });
    assert.equal((await f.db.query("SELECT count(*) AS n FROM audit")).rows[0]?.n, 10);
  } finally {
    f.cleanup();
  }
});

test("query uses non-exclusive read transaction while rival holds write lock and still checks fence", async () => {
  const f = fixture();
  await f.db.execute("INSERT INTO item(text) VALUES ('visible')");
  const file = NativeSqliteDatabase.path(f.root, "uid-a");
  const rival = new DatabaseSync(file);
  try {
    rival.exec("BEGIN IMMEDIATE");
    // Open on an already-WAL database must not fail on write-locking journal_mode=WAL.
    const reader = NativeSqliteDatabase.open(f.root, "uid-a", { busyTimeoutMs: 0 });
    try {
      assert.equal((await reader.query("SELECT text FROM item")).rows[0]?.text, "visible");
      await assert.rejects(reader.execute("INSERT INTO item(text) VALUES ('blocked')"), {
        name: "busy",
      });
    } finally {
      reader.close();
    }
    rival.exec("ROLLBACK");

    f.db.fenceForRelocation(`${file}.moved`, 2);
    await assert.rejects(f.db.query("SELECT text FROM item"), { name: "backend_unavailable" });
  } finally {
    if (rival.isTransaction) rival.exec("ROLLBACK");
    rival.close();
    f.cleanup();
  }
});

test("default busy_timeout, max_page_count bounds, and zeroblob/randomblob allocation guards", async () => {
  const f = fixture();
  try {
    const internals = f.db as unknown as { db: DatabaseSync; maintenance: boolean };
    internals.maintenance = true;
    try {
      const timeout = internals.db.prepare("PRAGMA busy_timeout").get() as { timeout: number };
      const maxPages = internals.db.prepare("PRAGMA max_page_count").get() as {
        max_page_count: number;
      };
      assert.equal(timeout.timeout, 0);
      assert.equal(maxPages.max_page_count, 65_536);
    } finally {
      internals.maintenance = false;
    }

    // Legal multi-column rows with multiple 1,000,000-byte values must succeed.
    const bigText = "t".repeat(1_000_000);
    const bigBlob = {
      encoding: "base64" as const,
      data: Buffer.alloc(1_000_000, 0x42).toString("base64"),
    };
    assert.equal(
      (await f.db.execute("INSERT INTO item(text, bytes) VALUES (?1, ?2)", [bigText, bigBlob]))
        .rowsWritten,
      1,
    );
    assert.deepEqual(
      { ...(await f.db.query("SELECT length(text) AS t, length(bytes) AS b FROM item")).rows[0] },
      { t: 1_000_000, b: 1_000_000 },
    );

    // Small allocations and SQLite integer coercion match native SQLite behavior.
    assert.equal((await f.db.query("SELECT length(randomblob(16)) AS n")).rows[0]?.n, 16);
    assert.equal((await f.db.query("SELECT length(zeroblob(64)) AS n")).rows[0]?.n, 64);
    assert.equal((await f.db.query("SELECT length(zeroblob('abc')) AS n")).rows[0]?.n, 0);
    assert.equal((await f.db.query("SELECT length(randomblob('abc')) AS n")).rows[0]?.n, 1);
    assert.equal((await f.db.query("SELECT length(zeroblob(X'0102')) AS n")).rows[0]?.n, 0);
    assert.equal((await f.db.query("SELECT length(randomblob(X'0102')) AS n")).rows[0]?.n, 1);
    assert.equal((await f.db.query("SELECT length(zeroblob(-5)) AS n")).rows[0]?.n, 0);
    assert.equal((await f.db.query("SELECT length(randomblob(-5)) AS n")).rows[0]?.n, 1);
    assert.equal((await f.db.query("SELECT length(zeroblob(NULL)) AS n")).rows[0]?.n, 0);
    assert.equal((await f.db.query("SELECT length(randomblob(NULL)) AS n")).rows[0]?.n, 1);
    assert.equal((await f.db.query("SELECT length(zeroblob('16')) AS n")).rows[0]?.n, 16);
    assert.equal((await f.db.query("SELECT length(zeroblob(X'3136')) AS n")).rows[0]?.n, 16);

    // Oversized blob allocations are rejected without exhausting memory or disk.
    for (const sql of [
      "SELECT length(zeroblob(1000001)) AS n",
      "SELECT length(randomblob(1000001)) AS n",
      "SELECT length(zeroblob(1000000000)) AS n",
      "SELECT length(randomblob(1000000000)) AS n",
      "SELECT length(zeroblob('1000000000')) AS n",
      "INSERT INTO item(bytes) VALUES (zeroblob(100000000))",
    ]) {
      await assert.rejects(f.db.execute(sql), { name: "sql_error" }, sql);
    }

    // Configurable busyTimeoutMs and maxPageCount are respected.
    const bounded = NativeSqliteDatabase.open(f.root, "uid-a", {
      busyTimeoutMs: 100,
      maxPageCount: 16,
    });
    try {
      const boundedInternals = bounded as unknown as { db: DatabaseSync; maintenance: boolean };
      boundedInternals.maintenance = true;
      try {
        const timeout = boundedInternals.db.prepare("PRAGMA busy_timeout").get() as {
          timeout: number;
        };
        assert.equal(timeout.timeout, 100);
      } finally {
        boundedInternals.maintenance = false;
      }
      await assert.rejects(
        bounded.execute("INSERT INTO item(text) VALUES (?1)", ["x".repeat(200_000)]),
        { name: "backend_unavailable" },
      );
    } finally {
      bounded.close();
    }
  } finally {
    f.cleanup();
  }
});
