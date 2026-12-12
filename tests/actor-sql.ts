import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { ActorSqliteStore } from "../src/sqlite/actor-storage.ts";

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
