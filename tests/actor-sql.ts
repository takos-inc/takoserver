import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { ActorSqliteStore } from "../src/sqlite/actor-storage.ts";

import { payloadSelect, RESULT_LIMIT } from "./sqlite-result-limit.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "actor-sql-"));
  const db = ActorSqliteStore.open(root, "namespace-a", "actor-a");
  return {
    root,
    db,
    cleanup: () => {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("private actor SQL persists DDL and isolates UID and ID", async () => {
  const f = fixture();
  try {
    await f.db.execute("CREATE TABLE item(id INTEGER PRIMARY KEY, value TEXT UNIQUE)");
    await f.db.execute("INSERT INTO item(value) VALUES (?1)", ["one"]);
    assert.equal((await f.db.query("SELECT value FROM item")).rows[0]?.value, "one");
    const other = ActorSqliteStore.open(f.root, "namespace-a", "actor-b");
    try {
      await assert.rejects(other.query("SELECT * FROM item"), { name: "invalid_sql" });
    } finally {
      other.close();
    }
    f.db.close();
    const reopened = ActorSqliteStore.open(f.root, "namespace-a", "actor-a");
    try {
      assert.equal((await reopened.query("SELECT count(*) AS n FROM item")).rows[0]?.n, 1);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("private actor SQL rolls back late failures and protects unsafe statements", async () => {
  const f = fixture();
  try {
    await f.db.execute("CREATE TABLE item(id INTEGER PRIMARY KEY, value TEXT UNIQUE)");
    await assert.rejects(
      f.db.transaction([
        { sql: "INSERT INTO item(value) VALUES ('x')" },
        { sql: "INSERT INTO item(value) VALUES ('x')" },
      ]),
      { name: "constraint_violation" },
    );
    assert.equal((await f.db.query("SELECT count(*) AS n FROM item")).rows[0]?.n, 0);
    for (const sql of [
      "SELECT 1; SELECT 2",
      "ATTACH ':memory:' AS x",
      "PRAGMA foreign_keys=OFF",
      "BEGIN",
      "SELECT load_extension('x')",
    ]) {
      await assert.rejects(f.db.execute(sql), { name: "invalid_sql" });
    }
    await assert.rejects(
      f.db.transaction([
        { sql: "INSERT INTO item(value) VALUES ('safe')" },
        { sql: "SELECT 9007199254740992 AS too_big" },
      ]),
      { name: "numeric_out_of_range" },
    );
    assert.equal((await f.db.query("SELECT count(*) AS n FROM item")).rows[0]?.n, 0);
  } finally {
    f.cleanup();
  }
});

test("Actor SQL accounts for exact serialized result boundaries and rolls transactions back", async () => {
  const f = fixture();
  try {
    const [sql, charsA, charsB, remainder] = payloadSelect(RESULT_LIMIT);
    const payload = "a".repeat(1_000_000);
    const exact = await f.db.transaction([{ sql, params: [payload, charsA, charsB, remainder] }]);
    assert.equal(Buffer.byteLength(JSON.stringify(exact)), RESULT_LIMIT);

    await f.db.execute("CREATE TABLE marker(value TEXT)");
    const [tooLargeSql, tooLargeCharsA, tooLargeCharsB, tooLargeRemainder] = payloadSelect(
      RESULT_LIMIT + 1,
      Buffer.byteLength('{"rows":[],"rowsWritten":1}'),
    );
    await assert.rejects(
      f.db.transaction([
        { sql: "INSERT INTO marker(value) VALUES ('must roll back')" },
        {
          sql: tooLargeSql,
          params: [payload, tooLargeCharsA, tooLargeCharsB, tooLargeRemainder],
        },
      ]),
      { name: "result_too_large" },
    );
    assert.equal((await f.db.query("SELECT count(*) AS n FROM marker")).rows[0]?.n, 0);
  } finally {
    f.cleanup();
  }
});

test("Actor SQL accepts 10,000 small Unicode rows and rejects 10,001", async () => {
  const f = fixture();
  try {
    const query = (count: number) =>
      `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ${count}) SELECT '魚"' AS value FROM seq`;
    const result = await f.db.execute(query(10_000));
    assert.equal(result.rows.length, 10_000);
    assert.equal(result.rows[0]?.value, '魚"');
    await assert.rejects(f.db.execute(query(10_001)), { name: "result_too_large" });
  } finally {
    f.cleanup();
  }
});

test("Actor schema introspection excludes system tables and pragma functions", async () => {
  const f = fixture();
  try {
    await f.db.execute("CREATE TABLE item(id INTEGER PRIMARY KEY)");
    assert.equal((await f.db.query("PRAGMA table_info('item')")).rows.length, 1);
    assert.equal(
      (await f.db.query("SELECT name FROM main.sqlite_schema WHERE name='item'")).rows[0]?.name,
      "item",
    );
    for (const sql of [
      "PRAGMA table_info('sqlite_master')",
      "PRAGMA table_info('sqlite_schema')",
      "SELECT * FROM pragma_table_info('sqlite_master')",
      "PRAGMA table_xinfo('item')",
      "PRAGMA foreign_keys=OFF",
    ])
      await assert.rejects(f.db.execute(sql), { name: "invalid_sql" });
  } finally {
    f.cleanup();
  }
});

test("Actor namespace cleanup leaves other namespace files intact", async () => {
  const f = fixture();
  const other = ActorSqliteStore.open(f.root, "namespace-b", "actor-a");
  try {
    await f.db.execute("CREATE TABLE own(value TEXT)");
    await other.execute("CREATE TABLE own(value TEXT)");
    await other.execute("INSERT INTO own(value) VALUES ('retained')");
    f.db.close();
    ActorSqliteStore.deleteNamespace(f.root, "namespace-a");
    assert.equal(ActorSqliteStore.exists(f.root, "namespace-a", "actor-a"), false);
    assert.equal((await other.query("SELECT value FROM own")).rows[0]?.value, "retained");
  } finally {
    other.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});
