import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { NativeSqliteDatabase } from "../src/sqlite/native.ts";
import { relocateSqlite } from "../src/sqlite/relocation.ts";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

test("consistent WAL backup includes committed changes and migration ledger", async () => {
  const root = mkdtempSync(join(tmpdir(), "takos-sqlite-backup-"));
  const db = NativeSqliteDatabase.create(root, "uid");
  const sql = "CREATE TABLE item(v TEXT)";
  try {
    db.applyMigration("001.sql", hash(sql), sql);
    await db.execute("INSERT INTO item VALUES ('committed')");
    const rival = new DatabaseSync(NativeSqliteDatabase.path(root, "uid"));
    let image: ReturnType<NativeSqliteDatabase["exportSnapshot"]>;
    try {
      rival.exec("PRAGMA journal_mode=WAL; BEGIN");
      rival.prepare("INSERT INTO item VALUES ('uncommitted')").run();
      // The backup reads one committed WAL snapshot while another connection
      // has an uncommitted write transaction open.
      image = db.exportSnapshot();
      rival.exec("ROLLBACK");
    } finally {
      rival.close();
    }
    const restored = NativeSqliteDatabase.restore(root, "copy", image.bytes, image.sha256);
    try {
      assert.equal((await restored.query("SELECT v FROM item")).rows[0]?.v, "committed");
      assert.equal((await restored.query("SELECT count(*) AS n FROM item")).rows[0]?.n, 1);
      assert.equal(restored.migrationEntries()[0]?.hash, hash(sql));
    } finally {
      restored.close();
    }
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("relocation fences the old writer, persists a receipt, and replays after interruption", async () => {
  const root = mkdtempSync(join(tmpdir(), "takos-sqlite-relocate-"));
  const sourceRoot = join(root, "source");
  const destinationRoot = join(root, "destination");
  const db = NativeSqliteDatabase.create(sourceRoot, "uid");
  const sql = "CREATE TABLE item(v TEXT)";
  try {
    db.applyMigration("001.sql", hash(sql), sql);
    await db.execute("INSERT INTO item VALUES ('before')");
    const sourceFile = NativeSqliteDatabase.path(sourceRoot, "uid");
    const destinationFile = NativeSqliteDatabase.path(destinationRoot, "uid");
    const receipt = relocateSqlite(sourceRoot, destinationRoot, "uid", 2);
    assert.equal(receipt.generation, 2);
    assert.equal(existsSync(`${sourceFile}.fence`), true);
    assert.equal(existsSync(`${destinationFile}.fence`), false);
    await assert.rejects(db.execute("INSERT INTO item VALUES ('late')"), {
      name: "backend_unavailable",
    });
    assert.deepEqual(relocateSqlite(sourceRoot, destinationRoot, "uid", 2), receipt);
    assert.throws(() => relocateSqlite(sourceRoot, join(root, "other"), "uid", 3));
    const moved = NativeSqliteDatabase.open(destinationRoot, "uid");
    try {
      assert.equal((await moved.query("SELECT v FROM item")).rows[0]?.v, "before");
      await moved.execute("INSERT INTO item VALUES ('after')");
    } finally {
      moved.close();
    }
    // A lost success response can be replayed even after new writes; the
    // durable receipt identifies the completed move, not the old image hash.
    assert.deepEqual(relocateSqlite(sourceRoot, destinationRoot, "uid", 2), receipt);

    // Reconstruct a pre-ack crash: destination bytes are installed but the
    // receipt is missing. Recovery validates the exact frozen image.
    const secondUid = "second";
    const second = NativeSqliteDatabase.create(sourceRoot, secondUid);
    try {
      second.applyMigration("001.sql", hash(sql), sql);
      second.fenceForRelocation(NativeSqliteDatabase.path(destinationRoot, secondUid), 7);
      const image = second.exportSnapshot();
      const secondDestination = NativeSqliteDatabase.path(destinationRoot, secondUid);
      writeFileSync(
        `${secondDestination}.fence`,
        JSON.stringify({ destination: secondDestination, generation: 7 }),
      );
      const staged = NativeSqliteDatabase.restore(
        destinationRoot,
        secondUid,
        image.bytes,
        image.sha256,
      );
      staged.close();
      // Recovery without the frozen source snapshot must safely regenerate it.
      const recovered = relocateSqlite(sourceRoot, destinationRoot, secondUid, 7);
      assert.equal(recovered.sha256, image.sha256);
      assert.equal(existsSync(`${secondDestination}.fence`), false);
    } finally {
      second.close();
    }
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a live writer blocks the fence; recovery from a fence-only crash moves once", async () => {
  const root = mkdtempSync(join(tmpdir(), "takos-sqlite-fence-"));
  const sourceRoot = join(root, "source");
  const destinationRoot = join(root, "destination");
  const uid = "uid";
  const db = NativeSqliteDatabase.create(sourceRoot, uid);
  const sourceFile = NativeSqliteDatabase.path(sourceRoot, uid);
  const destinationFile = NativeSqliteDatabase.path(destinationRoot, uid);
  const rival = new DatabaseSync(sourceFile);
  try {
    rival.exec("BEGIN IMMEDIATE");
    assert.throws(() => db.fenceForRelocation(destinationFile, 4));
    assert.equal(existsSync(`${sourceFile}.fence`), false);
    rival.exec("ROLLBACK");
    db.fenceForRelocation(destinationFile, 4);
    await assert.rejects(db.execute("SELECT 1"), { name: "backend_unavailable" });
    const receipt = relocateSqlite(sourceRoot, destinationRoot, uid, 4);
    assert.equal(receipt.generation, 4);
    assert.deepEqual(relocateSqlite(sourceRoot, destinationRoot, uid, 4), receipt);
  } finally {
    if (rival.isTransaction) rival.exec("ROLLBACK");
    rival.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("replaying A to B after B to C leaves the newer B fence intact", async () => {
  const root = mkdtempSync(join(tmpdir(), "takos-sqlite-chain-"));
  const a = join(root, "a");
  const b = join(root, "b");
  const c = join(root, "c");
  try {
    NativeSqliteDatabase.create(a, "uid").close();
    const first = relocateSqlite(a, b, "uid", 2);
    relocateSqlite(b, c, "uid", 3);
    const fence = `${NativeSqliteDatabase.path(b, "uid")}.fence`;
    assert.equal(existsSync(fence), true);
    assert.deepEqual(relocateSqlite(a, b, "uid", 2), first);
    assert.equal(existsSync(fence), true);
    const old = NativeSqliteDatabase.open(b, "uid");
    try {
      await assert.rejects(old.execute("SELECT 1"), { name: "backend_unavailable" });
    } finally {
      old.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unfenced existing destination is never adopted even if bytes match", async () => {
  const root = mkdtempSync(join(tmpdir(), "takos-sqlite-existing-"));
  const source = join(root, "source");
  const destination = join(root, "destination");
  try {
    const original = NativeSqliteDatabase.create(source, "uid");
    const image = original.exportSnapshot();
    original.close();
    NativeSqliteDatabase.restore(destination, "uid", image.bytes, image.sha256).close();
    assert.throws(() => relocateSqlite(source, destination, "uid", 2), {
      message: "unfenced destination database",
    });
    assert.equal(existsSync(`${NativeSqliteDatabase.path(source, "uid")}.fence`), true);
    assert.equal(existsSync(`${NativeSqliteDatabase.path(destination, "uid")}.fence`), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
