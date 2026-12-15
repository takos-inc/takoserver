import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SQLITE_DATABASE_FORM } from "../src/sqlite/forms.ts";
import {
  DEFAULT_STREAMING_SNAPSHOT_MAX_BYTES,
  hashFileStreaming,
  IN_MEMORY_SNAPSHOT_MAX_BYTES,
  NativeSqliteDatabase,
} from "../src/sqlite/native.ts";
import { relocateSqlite } from "../src/sqlite/relocation.ts";
import { LocalSqliteTarget } from "../src/sqlite/target.ts";

const sha256 = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("Streaming SQLite Online Backup, File Inspection & Restore", () => {
  test("exports, checksums, inspects, and restores >2 MiB multi-chunk WAL DB without full-file buffering", async () => {
    expect(DEFAULT_STREAMING_SNAPSHOT_MAX_BYTES).toBeGreaterThan(IN_MEMORY_SNAPSHOT_MAX_BYTES);
    const root = makeTempDir("ts-sqlite-stream-");
    const exportDir = makeTempDir("ts-sqlite-export-");
    const restoreRoot = makeTempDir("ts-sqlite-restore-");

    const db = NativeSqliteDatabase.create(root, "large-db");
    try {
      const ddl = "CREATE TABLE blobs(id INTEGER PRIMARY KEY, payload TEXT NOT NULL);";
      db.applyMigration("001_blobs.sql", sha256(ddl), ddl);
      // Populate >2 MiB of committed WAL data across multiple transactions.
      const chunk = "A".repeat(40_000);
      for (let batch = 0; batch < 6; batch++) {
        await db.transaction(
          Array.from({ length: 10 }, (_, i) => ({
            sql: "INSERT INTO blobs(payload) VALUES (?1)",
            params: [`batch-${batch}-row-${i}-${chunk}`],
          })),
        );
      }
      expect(db.storageBytes()).toBeGreaterThan(2 * 1024 * 1024);

      // 1) Synchronous VACUUM INTO streaming file-to-file export with 8 KiB streaming chunk size (>256 chunks).
      const vacuumSnapPath = join(exportDir, "vacuum-snap.sqlite");
      const vacuumReceipt = db.exportSnapshotToFile(vacuumSnapPath, { chunkBytes: 8 * 1024 });
      expect(vacuumReceipt.path).toBe(vacuumSnapPath);
      expect(vacuumReceipt.byteSize).toBeGreaterThan(2 * 1024 * 1024);
      expect(vacuumReceipt.byteSize).toBe(statSync(vacuumSnapPath).size);
      expect(statSync(vacuumSnapPath).mode & 0o777).toBe(0o600);
      expect(vacuumReceipt.sha256).toBe(
        hashFileStreaming(vacuumSnapPath, { chunkBytes: 4096 }).sha256,
      );
      expect(vacuumReceipt.sha256).toMatch(/^[a-f0-9]{64}$/);

      // Must refuse overwriting an existing snapshot unless overwrite: true.
      expect(() => db.exportSnapshotToFile(vacuumSnapPath)).toThrow();

      // Inspect via file-backed ?immutable=1 read-only path (must create ZERO -wal/-shm sidecars!).
      const entries = NativeSqliteDatabase.inspectSnapshotFile(
        vacuumSnapPath,
        vacuumReceipt.sha256,
        { chunkBytes: 8 * 1024 },
      );
      expect(entries).toEqual([{ path: "001_blobs.sql", hash: sha256(ddl) }]);
      expect(readdirSync(exportDir)).toEqual(["vacuum-snap.sqlite"]);

      // Restore via streaming file-backed restoreFromFile (8 KiB chunks).
      const restoredVacuum = NativeSqliteDatabase.restoreFromFile(
        restoreRoot,
        "restored-vacuum",
        vacuumSnapPath,
        vacuumReceipt.sha256,
        { chunkBytes: 8 * 1024 },
      );
      try {
        expect((await restoredVacuum.query("SELECT count(*) AS n FROM blobs")).rows[0]?.n).toBe(60);
        expect(restoredVacuum.migrationEntries()).toEqual(entries);
        // Never overwrites an existing UID.
        expect(() =>
          NativeSqliteDatabase.restoreFromFile(
            restoreRoot,
            "restored-vacuum",
            vacuumSnapPath,
            vacuumReceipt.sha256,
          ),
        ).toThrow();
      } finally {
        restoredVacuum.close();
      }

      // 2) Async SQLite Online Backup API (node:sqlite backup()) with progress callback & streaming hash.
      const onlineSnapPath = join(exportDir, "online-backup.sqlite");
      const progressEvents: { totalPages: number; remainingPages: number }[] = [];
      const onlineReceipt = await db.onlineBackupToFile(onlineSnapPath, {
        pagesPerStep: 25,
        chunkBytes: 8 * 1024,
        onProgress: (info) => progressEvents.push(info),
      });
      expect(onlineReceipt.pages).toBeGreaterThan(100);
      expect(progressEvents.length).toBeGreaterThan(1);
      expect(onlineReceipt.byteSize).toBeGreaterThan(2 * 1024 * 1024);
      expect(statSync(onlineSnapPath).mode & 0o777).toBe(0o600);
      expect(onlineReceipt.sha256).toBe(hashFileStreaming(onlineSnapPath).sha256);

      // File-backed inspection of WAL-mode online backup creates ZERO sidecars!
      const onlineEntries = NativeSqliteDatabase.inspectSnapshotFile(
        onlineSnapPath,
        onlineReceipt.sha256,
        { chunkBytes: 8 * 1024 },
      );
      expect(onlineEntries).toEqual(entries);
      expect(readdirSync(exportDir).sort()).toEqual(["online-backup.sqlite", "vacuum-snap.sqlite"]);

      // Restore online backup via streaming restoreFromFile.
      const restoredOnline = NativeSqliteDatabase.restoreFromFile(
        restoreRoot,
        "restored-online",
        onlineSnapPath,
        onlineReceipt.sha256,
        { chunkBytes: 8 * 1024 },
      );
      try {
        expect((await restoredOnline.query("SELECT count(*) AS n FROM blobs")).rows[0]?.n).toBe(60);
        expect(restoredOnline.migrationEntries()).toEqual(entries);
      } finally {
        restoredOnline.close();
      }
    } finally {
      db.close();
    }
  }, 30_000);

  test("rejects corrupted snapshots, digest mismatches, missing ledgers, and maxBytes violations fail-closed", async () => {
    const root = makeTempDir("ts-sqlite-corrupt-");
    const snapDir = makeTempDir("ts-sqlite-corrupt-snap-");
    const restoreRoot = makeTempDir("ts-sqlite-corrupt-restore-");

    const db = NativeSqliteDatabase.create(root, "src-db");
    try {
      const ddl = "CREATE TABLE t(id INTEGER PRIMARY KEY, body TEXT);";
      db.applyMigration("001.sql", sha256(ddl), ddl);
      for (let i = 0; i < 20; i++) {
        await db.execute("INSERT INTO t(body) VALUES (?1)", ["x".repeat(4000)]);
      }

      // Export rejects when DB exceeds configured maxBytes and leaves no destination file.
      const tooSmallPath = join(snapDir, "too-small.sqlite");
      expect(() => db.exportSnapshotToFile(tooSmallPath, { maxBytes: 8192 })).toThrow();
      expect(existsSync(tooSmallPath)).toBe(false);
      await expect(db.onlineBackupToFile(tooSmallPath, { maxBytes: 8192 })).rejects.toThrow();
      expect(existsSync(tooSmallPath)).toBe(false);

      const goodPath = join(snapDir, "good.sqlite");
      const receipt = db.exportSnapshotToFile(goodPath);

      // 1) Digest mismatch -> TypeError
      expect(() => NativeSqliteDatabase.inspectSnapshotFile(goodPath, "0".repeat(64))).toThrow(
        TypeError,
      );
      expect(() =>
        NativeSqliteDatabase.restoreFromFile(restoreRoot, "bad-digest", goodPath, "0".repeat(64)),
      ).toThrow(TypeError);
      expect(existsSync(NativeSqliteDatabase.path(restoreRoot, "bad-digest"))).toBe(false);

      // 2) Oversize on inspect/restore -> TypeError
      expect(() =>
        NativeSqliteDatabase.inspectSnapshotFile(goodPath, receipt.sha256, { maxBytes: 4096 }),
      ).toThrow(TypeError);
      expect(() =>
        NativeSqliteDatabase.restoreFromFile(restoreRoot, "oversize", goodPath, receipt.sha256, {
          maxBytes: 4096,
        }),
      ).toThrow(TypeError);

      // 3) Corrupted SQLite B-tree page header WITH matching SHA-256 -> backend_unavailable (integrity_check fails)
      const corruptBytes = Buffer.from(readFileSync(goodPath));
      corruptBytes[100] = (corruptBytes[100] ?? 0) ^ 0xff;
      corruptBytes[4096] = (corruptBytes[4096] ?? 0) ^ 0xff;
      const corruptPath = join(snapDir, "corrupt.sqlite");
      writeFileSync(corruptPath, corruptBytes);
      const corruptDigest = sha256(corruptBytes);
      expect(() => NativeSqliteDatabase.inspectSnapshotFile(corruptPath, corruptDigest)).toThrow();
      try {
        NativeSqliteDatabase.restoreFromFile(restoreRoot, "corrupt-db", corruptPath, corruptDigest);
        throw new Error("expected restoreFromFile to reject corrupt image");
      } catch (err) {
        expect((err as Error).name).toBe("backend_unavailable");
      }
      expect(existsSync(NativeSqliteDatabase.path(restoreRoot, "corrupt-db"))).toBe(false);

      // 4) Non-SQLite file with matching SHA-256 -> backend_unavailable
      const notSqlitePath = join(snapDir, "not-sqlite.bin");
      const junk = Buffer.from("not a sqlite file at all");
      writeFileSync(notSqlitePath, junk);
      try {
        NativeSqliteDatabase.inspectSnapshotFile(notSqlitePath, sha256(junk));
        throw new Error("expected inspectSnapshotFile to reject non-SQLite file");
      } catch (err) {
        expect((err as Error).name).toBe("backend_unavailable");
      }

      // 5) Valid SQLite file missing _takos_migrations table -> backend_unavailable
      const noLedgerPath = join(snapDir, "no-ledger.sqlite");
      const raw = new DatabaseSync(noLedgerPath);
      raw.exec("CREATE TABLE plain(x INTEGER); INSERT INTO plain VALUES (1);");
      raw.close();
      const noLedgerDigest = hashFileStreaming(noLedgerPath).sha256;
      try {
        NativeSqliteDatabase.inspectSnapshotFile(noLedgerPath, noLedgerDigest);
        throw new Error("expected inspectSnapshotFile to reject missing ledger");
      } catch (err) {
        expect((err as Error).name).toBe("backend_unavailable");
      }

      // 6) Valid SQLite file with invalid migration ledger hash -> backend_unavailable
      const badLedgerPath = join(snapDir, "bad-ledger.sqlite");
      const badRaw = new DatabaseSync(badLedgerPath);
      badRaw.exec("CREATE TABLE _takos_migrations(path TEXT PRIMARY KEY, hash TEXT NOT NULL);");
      badRaw.exec("INSERT INTO _takos_migrations VALUES ('001.sql', 'not-a-sha256');");
      badRaw.close();
      const badLedgerDigest = hashFileStreaming(badLedgerPath).sha256;
      try {
        NativeSqliteDatabase.inspectSnapshotFile(badLedgerPath, badLedgerDigest);
        throw new Error("expected inspectSnapshotFile to reject invalid ledger hash");
      } catch (err) {
        expect((err as Error).name).toBe("backend_unavailable");
      }
    } finally {
      db.close();
    }
  });

  test("relocateSqlite and LocalSqliteTarget streaming exports work end-to-end", async () => {
    const srcRoot = makeTempDir("ts-sqlite-reloc-src-");
    const dstRoot = makeTempDir("ts-sqlite-reloc-dst-");
    const targetRoot = makeTempDir("ts-sqlite-target-exp-");
    const exportDir = makeTempDir("ts-sqlite-target-snaps-");

    const db = NativeSqliteDatabase.create(srcRoot, "reloc-uid");
    const ddl = "CREATE TABLE kv(k TEXT PRIMARY KEY, v TEXT);";
    db.applyMigration("001.sql", sha256(ddl), ddl);
    await db.execute("INSERT INTO kv VALUES ('alpha', ?1)", ["v".repeat(200_000)]);
    db.close();

    const receipt = relocateSqlite(srcRoot, dstRoot, "reloc-uid", 2);
    expect(receipt.sha256).toMatch(/^[a-f0-9]{64}$/);
    const moved = NativeSqliteDatabase.open(dstRoot, "reloc-uid");
    try {
      expect(
        (await moved.query("SELECT length(v) AS n FROM kv WHERE k = 'alpha'")).rows[0]?.n,
      ).toBe(200_000);
    } finally {
      moved.close();
    }

    const target = new LocalSqliteTarget({ root: targetRoot, organization: "org-exp" });
    try {
      expect(
        (
          await target.execute(
            {
              organization: "org-exp",
              resourceUid: "exp-db",
              form: SQLITE_DATABASE_FORM,
              spec: {},
              action: "create",
              generation: 1,
              operationId: "op-create-exp",
            },
            {},
          )
        ).status,
      ).toBe("succeeded");
      const snap1 = target.exportSnapshotToFile("org-exp", "exp-db", join(exportDir, "s1.sqlite"));
      const snap2 = await target.onlineBackupToFile(
        "org-exp",
        "exp-db",
        join(exportDir, "s2.sqlite"),
      );
      expect(NativeSqliteDatabase.inspectSnapshotFile(snap1.path, snap1.sha256)).toEqual([]);
      expect(NativeSqliteDatabase.inspectSnapshotFile(snap2.path, snap2.sha256)).toEqual([]);
      expect(statSync(snap1.path).mode & 0o777).toBe(0o600);
      expect(statSync(snap2.path).mode & 0o777).toBe(0o600);
    } finally {
      target.close();
    }
  });

  test("rejects symlinks via O_NOFOLLOW, cleans temp/sidecars when onProgress throws, handles onlineBackupToFile racing DELETE, and supports streaming file recovery", async () => {
    const root = makeTempDir("ts-sqlite-hardening-");
    const snapDir = makeTempDir("ts-sqlite-hardening-snap-");
    const restoreRoot = makeTempDir("ts-sqlite-hardening-restore-");

    const db = NativeSqliteDatabase.create(root, "harden-db");
    try {
      const ddl = "CREATE TABLE data(id INTEGER PRIMARY KEY, body TEXT);";
      db.applyMigration("001.sql", sha256(ddl), ddl);
      for (let i = 0; i < 40; i++) {
        await db.execute("INSERT INTO data(body) VALUES (?1)", ["p".repeat(3000)]);
      }

      // 1) Symlink rejected by O_NOFOLLOW in hashFileStreaming, inspectSnapshotFile, and restoreFromFile!
      const realSnap = join(snapDir, "real.sqlite");
      const receipt = db.exportSnapshotToFile(realSnap);
      const linkSnap = join(snapDir, "link.sqlite");
      symlinkSync(realSnap, linkSnap);
      expect(() => hashFileStreaming(linkSnap)).toThrow(TypeError);
      expect(() => NativeSqliteDatabase.inspectSnapshotFile(linkSnap, receipt.sha256)).toThrow(
        TypeError,
      );
      expect(() =>
        NativeSqliteDatabase.restoreFromFile(restoreRoot, "from-link", linkSnap, receipt.sha256),
      ).toThrow(TypeError);

      // 2) Throwing mid-backup inside onProgress cleans up temporary staging dir and sidecars!
      const failDir = makeTempDir("ts-sqlite-fail-backup-");
      const failSnap = join(failDir, "aborted.sqlite");
      await expect(
        db.onlineBackupToFile(failSnap, {
          pagesPerStep: 5,
          onProgress: () => {
            throw new Error("simulated backup abort");
          },
        }),
      ).rejects.toMatchObject({ name: "backend_unavailable" });
      expect(readdirSync(failDir)).toEqual([]);
    } finally {
      db.close();
    }

    // 3) onlineBackupToFile({ confirmBackup: true }) racing DELETE leaves no zombie rpo_state!
    const raceRoot = makeTempDir("ts-sqlite-bkp-del-");
    const raceSnapDir = makeTempDir("ts-sqlite-bkp-del-snaps-");
    const org = "bkp-race-org";
    let clock = 5_000_000;
    const target = new LocalSqliteTarget({
      root: raceRoot,
      organization: org,
      now: () => clock,
      rpoGuard: true,
    });
    try {
      expect(
        (
          await target.execute(
            {
              organization: org,
              resourceUid: "race-db",
              form: SQLITE_DATABASE_FORM,
              spec: {},
              action: "create",
              generation: 1,
              operationId: "op-race-create",
            },
            {},
          )
        ).status,
      ).toBe("succeeded");
      const raw = NativeSqliteDatabase.open(join(raceRoot, sha256(org)), "race-db");
      raw.applyMigration("001.sql", sha256("CREATE TABLE t(b TEXT);"), "CREATE TABLE t(b TEXT);");
      for (let i = 0; i < 40; i++) {
        await raw.execute("INSERT INTO t VALUES (?1)", ["r".repeat(3000)]);
      }
      raw.close();
      await target.binding(org, "race-db", () => true).execute("INSERT INTO t VALUES ('w')");

      let deletedDuringBackup = false;
      const backupPromise = target.onlineBackupToFile(
        org,
        "race-db",
        join(raceSnapDir, "race.sqlite"),
        {
          pagesPerStep: 5,
          confirmBackup: true,
          onProgress: () => {
            if (!deletedDuringBackup) {
              deletedDuringBackup = true;
              void target.execute(
                {
                  organization: org,
                  resourceUid: "race-db",
                  form: SQLITE_DATABASE_FORM,
                  spec: {},
                  action: "delete",
                  generation: 2,
                  operationId: "op-race-delete",
                },
                {},
              );
            }
          },
        },
      );
      await backupPromise.catch(() => undefined);
      // Wait a tick for delete to settle, then verify NO zombie rpo_state exists!
      await new Promise((r) => setTimeout(r, 20));
      const statusAfterDelete = target.rpoStatus(org, "race-db");
      expect(statusAfterDelete.lastConfirmedBackupAt).toBeNull();
      expect(statusAfterDelete.writeSeq).toBe(0);
    } finally {
      target.close();
    }

    // 4) Streaming prepareRecoveryToFile + stageRecoveryFromFile + confirmRecovery + metered size check!
    const recRoot = makeTempDir("ts-sqlite-stream-rec-");
    const recOrg = "rec-stream-org";
    const recTarget = new LocalSqliteTarget({
      root: recRoot,
      organization: recOrg,
      now: () => clock,
      meter: { maximumBytes: 512 * 1024 },
    });
    try {
      for (const uid of ["src-rec", "dst-rec"]) {
        expect(
          (
            await recTarget.execute(
              {
                organization: recOrg,
                resourceUid: uid,
                form: SQLITE_DATABASE_FORM,
                spec: {},
                action: "create",
                generation: 1,
                operationId: `op-create-${uid}`,
              },
              {},
            )
          ).status,
        ).toBe("succeeded");
      }
      const srcDb = NativeSqliteDatabase.open(join(recRoot, sha256(recOrg)), "src-rec");
      srcDb.applyMigration("001.sql", sha256("CREATE TABLE k(v TEXT);"), "CREATE TABLE k(v TEXT);");
      await srcDb.execute("INSERT INTO k VALUES ('recovered-via-stream')");
      srcDb.close();

      clock += 1000;
      const plan = {
        source: { organization: recOrg, uid: "src-rec", placementId: "initial", generation: 1 },
        destination: { organization: recOrg, uid: "dst-rec", placementId: "node-2", generation: 1 },
      };
      const fileEvidence = recTarget.prepareRecoveryToFile(plan);
      const expected = {
        plan: fileEvidence.plan,
        sha256: fileEvidence.sha256,
        appliedEntries: fileEvidence.appliedEntries,
      };
      recTarget.stageRecoveryFromFile(recOrg, "dst-rec", fileEvidence, expected);
      recTarget.confirmRecovery(recOrg, "dst-rec", expected);
      const dstBinding = recTarget.binding(recOrg, "dst-rec", () => true);
      expect((await dstBinding.query("SELECT v FROM k")).rows).toEqual([
        { v: "recovered-via-stream" },
      ]);
    } finally {
      recTarget.close();
    }
  }, 30_000);
});
