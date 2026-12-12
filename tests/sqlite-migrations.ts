import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ValidatedMigrationSet } from "../src/sqlite/migration-set.ts";
import { NativeSqliteDatabase } from "../src/sqlite/native.ts";

const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text);
const digest = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");
function set(files: { path: string; sql: string }[]) {
  const content = new Map(files.map(({ path, sql }) => [path, bytes(sql)]));
  const manifest = bytes(
    JSON.stringify({
      files: files.map(({ path, sql }) => ({
        path,
        url: `https://example.com/${path}`,
        sha256: digest(bytes(sql)),
        mediaType: "application/sql",
      })),
    }),
  );
  return {
    manifest,
    content,
    verified: ValidatedMigrationSet.verify(manifest, digest(manifest), content),
  };
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "takos-sqlite-migrations-"));
  const db = NativeSqliteDatabase.create(root, "database-uid");
  return {
    root,
    db,
    cleanup: () => {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("pinned bytes reject duplicate keys, invalid digest, BOM and invalid paths", () => {
  const valid = set([{ path: "migrations/001.sql", sql: "" }]);
  valid.content.set("migrations/001.sql", bytes("changed"));
  assert.throws(
    () => ValidatedMigrationSet.verify(valid.manifest, digest(valid.manifest), valid.content),
    { name: "artifact_invalid" },
  );
  const duplicate = bytes('{"files":[],"files":[]}');
  assert.throws(() => ValidatedMigrationSet.verify(duplicate, digest(duplicate), new Map()), {
    name: "artifact_invalid",
  });
  const duplicateEscaped = bytes('{"f\\u0069les":[],"files":[]}');
  assert.throws(
    () => ValidatedMigrationSet.verify(duplicateEscaped, digest(duplicateEscaped), new Map()),
    { name: "artifact_invalid" },
  );
  const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...valid.manifest]);
  assert.throws(() => ValidatedMigrationSet.verify(bom, digest(bom), valid.content), {
    name: "artifact_invalid",
  });
  assert.throws(() => set([{ path: "../escape.sql", sql: "" }]), { name: "artifact_invalid" });
});

test("validated set remains immutable after source mutation and reloads from pinned archive", () => {
  const root = mkdtempSync(join(tmpdir(), "takos-sqlite-set-"));
  try {
    const source = set([{ path: "001.sql", sql: "SELECT 7;" }]);
    source.content.get("001.sql")?.fill(0);
    source.manifest.fill(0);
    assert.equal(source.verified.sqlAt(0), "SELECT 7;");
    source.verified.store(root, "set-uid");
    const loaded = ValidatedMigrationSet.load(root, "set-uid", source.verified.manifestSha256);
    assert.equal(loaded.sqlAt(0), "SELECT 7;");
    assert.deepEqual(loaded.entries, source.verified.entries);
    loaded.store(root, "set-uid");
    const archivePath = join(root, readdirSync(root)[0] ?? "");
    const archive = readFileSync(archivePath);
    archive[archive.length - 1] = (archive[archive.length - 1] ?? 0) ^ 0xff;
    writeFileSync(archivePath, archive);
    assert.throws(
      () => ValidatedMigrationSet.load(root, "set-uid", source.verified.manifestSha256),
      { name: "artifact_invalid" },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("partial application recovers from durable ledger after close and reopen", async () => {
  const f = fixture();
  const first = "CREATE TABLE item(id INTEGER PRIMARY KEY, name TEXT);";
  const second = "INSERT INTO item(name) VALUES ('applied once');";
  const plan = set([
    { path: "001.sql", sql: first },
    { path: "002.sql", sql: second },
  ]).verified;
  try {
    f.db.applyMigration("001.sql", digest(bytes(first)), first);
    f.db.close();
    const reopened = NativeSqliteDatabase.open(f.root, "database-uid");
    try {
      const result = reopened.applyMigrationSet(plan);
      assert.equal(result.ready, true);
      assert.deepEqual(result.appliedEntries, plan.entries);
      assert.equal((await reopened.query("SELECT count(*) AS n FROM item")).rows[0]?.n, 1);
      reopened.applyMigrationSet(plan);
      assert.equal((await reopened.query("SELECT count(*) AS n FROM item")).rows[0]?.n, 1);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("prefix divergence refuses SQL before any new effect", async () => {
  const f = fixture();
  try {
    const old = "CREATE TABLE old_table(id);";
    f.db.applyMigration("001.sql", digest(bytes(old)), old);
    const changed = set([
      { path: "001.sql", sql: "CREATE TABLE new_table(id);" },
      { path: "002.sql", sql: "CREATE TABLE should_not_exist(id);" },
    ]).verified;
    assert.throws(() => f.db.applyMigrationSet(changed), { name: "migration_history_conflict" });
    await assert.rejects(f.db.query("SELECT * FROM should_not_exist"), { name: "sql_error" });
  } finally {
    f.cleanup();
  }
});

test("migration authorizer rejects transaction, attachment, temp schema, ledger and PRAGMA", () => {
  const f = fixture();
  try {
    for (const sql of [
      "BEGIN; CREATE TABLE forbidden(id); COMMIT;",
      "ATTACH ':memory:' AS second;",
      "CREATE TEMP TABLE forbidden(id);",
      "SELECT * FROM _takos_migrations;",
      "PRAGMA data_version;",
    ]) {
      const plan = set([{ path: "001.sql", sql }]).verified;
      assert.throws(() => f.db.applyMigrationSet(plan), { name: "migration_sql_error" }, sql);
      assert.equal(f.db.migrationEntries().length, 0);
    }
  } finally {
    f.cleanup();
  }
});

test("migration permits exact deferred-FK assignment and main schema introspection", async () => {
  const f = fixture();
  try {
    const sql = `
      CREATE TABLE parent(id INTEGER PRIMARY KEY);
      CREATE TABLE child(parent_id INTEGER REFERENCES parent(id));
      PRAGMA defer_foreign_keys = ON;
      INSERT INTO child(parent_id) VALUES (1);
      INSERT INTO parent(id) VALUES (1);
      PRAGMA table_info('child');
      SELECT * FROM pragma_foreign_key_list('child', 'main');
    `;
    assert.equal(f.db.applyMigrationSet(set([{ path: "001.sql", sql }]).verified).ready, true);
    assert.equal((await f.db.query("SELECT count(*) AS n FROM child")).rows[0]?.n, 1);
    const invalid = set([
      { path: "001.sql", sql },
      { path: "002.sql", sql: "PRAGMA defer_foreign_keys(ON);" },
    ]).verified;
    assert.throws(() => f.db.applyMigrationSet(invalid), { name: "migration_sql_error" });
    assert.equal(f.db.migrationEntries().length, 1);
    for (const restricted of [
      "PRAGMA temp.table_info('child');",
      "SELECT * FROM pragma_table_info('child', 'temp');",
      "SELECT * FROM pragma_table_info('_takos_migrations');",
    ]) {
      const plan = set([
        { path: "001.sql", sql },
        { path: "002.sql", sql: restricted },
      ]).verified;
      assert.throws(() => f.db.applyMigrationSet(plan), { name: "migration_sql_error" });
      assert.equal(f.db.migrationEntries().length, 1);
    }
  } finally {
    f.cleanup();
  }
});

test("another SQLite writer yields database_busy with intact ledger", () => {
  const f = fixture();
  const rival = new DatabaseSync(NativeSqliteDatabase.path(f.root, "database-uid"));
  const plan = set([{ path: "001.sql", sql: "CREATE TABLE only_when_unlocked(id);" }]).verified;
  try {
    rival.exec("BEGIN IMMEDIATE");
    assert.throws(() => f.db.applyMigrationSet(plan), { name: "database_busy" });
    rival.exec("ROLLBACK");
    assert.deepEqual(f.db.migrationEntries(), []);
    assert.equal(f.db.applyMigrationSet(plan).ready, true);
  } finally {
    if (rival.isTransaction) rival.exec("ROLLBACK");
    rival.close();
    f.cleanup();
  }
});

test("snapshot exports schema, data and ledger; restore validates and never overwrites", async () => {
  const f = fixture();
  try {
    const plan = set([
      { path: "001.sql", sql: "CREATE TABLE item(value TEXT);" },
      { path: "002.sql", sql: "INSERT INTO item(value) VALUES ('durable');" },
    ]).verified;
    f.db.applyMigrationSet(plan);
    const snapshot = f.db.exportSnapshot();
    const restored = NativeSqliteDatabase.restore(
      f.root,
      "restored-uid",
      snapshot.bytes,
      snapshot.sha256,
    );
    try {
      assert.equal((await restored.query("SELECT value FROM item")).rows[0]?.value, "durable");
      assert.equal(restored.migrationEntries().length, 2);
      assert.throws(
        () => NativeSqliteDatabase.restore(f.root, "restored-uid", snapshot.bytes, snapshot.sha256),
        {
          name: "backend_unavailable",
        },
      );
    } finally {
      restored.close();
    }
    const altered = Uint8Array.from(snapshot.bytes);
    altered[100] = (altered[100] ?? 0) ^ 0xff;
    assert.throws(
      () => NativeSqliteDatabase.restore(f.root, "bad-digest", altered, snapshot.sha256),
      TypeError,
    );
    assert.throws(
      () => NativeSqliteDatabase.restore(f.root, "bad-image", altered, digest(altered)),
      { name: "backend_unavailable" },
    );
  } finally {
    f.cleanup();
  }
});
