import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job } from "../src/core/model.ts";
import {
  SQLITE_DATABASE_FORM,
  SQLITE_MIGRATION_APPLICATION_FORM,
  SQLITE_MIGRATION_SET_FORM,
} from "../src/sqlite/forms.ts";
import { ValidatedMigrationSet } from "../src/sqlite/migration-set.ts";
import { NativeSqliteDatabase } from "../src/sqlite/native.ts";
import { DEFAULT_SQLITE_RPO_MAX_LAG_MS, SqliteRpoGuard } from "../src/sqlite/rpo-guard.ts";
import { LocalSqliteTarget } from "../src/sqlite/target.ts";

const organization = "rpo-guard-org";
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

function makeMigrationSet(files: { path: string; sql: string }[]): ValidatedMigrationSet {
  const content = new Map(files.map((f) => [f.path, new TextEncoder().encode(f.sql)]));
  const manifest = new TextEncoder().encode(
    JSON.stringify({
      files: files.map((f) => ({
        path: f.path,
        url: `https://artifacts.example.test/${f.path}`,
        sha256: sha256(f.sql),
        mediaType: "application/sql",
      })),
    }),
  );
  return ValidatedMigrationSet.verify(manifest, sha256(manifest), content);
}

function makeJob(
  form: string,
  resourceUid: string,
  action: "create" | "delete" = "create",
  spec: Record<string, unknown> = {},
): Job {
  return {
    organization,
    resourceUid,
    form,
    spec,
    action,
    generation: action === "create" ? 1 : 2,
    operationId: `${resourceUid}-${action}-${crypto.randomUUID()}`,
  };
}

describe("5-Minute SQLite RPO Lag Guard", () => {
  test("permits writes within 5 minutes, blocks mutating writes past 5 minutes while allowing reads & backups, and resumes on confirmed backup", async () => {
    expect(DEFAULT_SQLITE_RPO_MAX_LAG_MS).toBe(5 * 60 * 1000);
    const root = makeTempDir("ts-sqlite-rpo-");
    const backupDir = makeTempDir("ts-sqlite-rpo-backup-");
    const sets = new Map<string, ValidatedMigrationSet>();
    let now = Date.UTC(2026, 11, 15, 1, 0, 0);

    const openTarget = () =>
      new LocalSqliteTarget({
        root,
        organization,
        now: () => now,
        resolveSet: (_org, _uid, hash) => sets.get(hash) ?? null,
        rpoGuard: true,
        meter: true,
      });

    let target = openTarget();
    try {
      // Create two DBs to also verify per-DB isolation!
      expect((await target.execute(makeJob(SQLITE_DATABASE_FORM, "db-a"), {})).status).toBe(
        "succeeded",
      );
      expect((await target.execute(makeJob(SQLITE_DATABASE_FORM, "db-b"), {})).status).toBe(
        "succeeded",
      );

      // Even after 2 hours with NO writes, an idle DB is NOT blocked!
      now += 2 * 60 * 60 * 1000;
      expect(target.rpoStatus(organization, "db-a").writesBlocked).toBe(false);

      // Apply initial schema to both DBs at T0.
      const t0 = now;
      const schema = makeMigrationSet([
        { path: "001.sql", sql: "CREATE TABLE items(id INTEGER PRIMARY KEY, label TEXT);" },
      ]);
      sets.set(schema.manifestSha256, schema);
      expect(
        (
          await target.execute(
            makeJob(SQLITE_MIGRATION_SET_FORM, "set-schema", "create", {
              artifact: {
                url: "https://artifacts.example.test/schema.json",
                sha256: schema.manifestSha256,
              },
            }),
            {},
          )
        ).status,
      ).toBe("succeeded");
      for (const dbUid of ["db-a", "db-b"]) {
        expect(
          (
            await target.execute(
              makeJob(SQLITE_MIGRATION_APPLICATION_FORM, `app-${dbUid}`, "create", {
                database: { resourceUid: dbUid },
                migrationSet: { resourceUid: "set-schema" },
              }),
              {},
            )
          ).status,
        ).toBe("succeeded");
      }

      // Confirm backup for db-b with exact coveredWriteSeq so same-ms write is provably covered.
      const dbBSeq = target.rpoStatus(organization, "db-b").writeSeq;
      target.confirmBackup(organization, "db-b", { backupAt: t0, coveredWriteSeq: dbBSeq });
      expect(target.rpoStatus(organization, "db-a")).toMatchObject({
        oldestUnbackedWriteAt: t0,
        lastConfirmedBackupAt: null,
        writeSeq: 1,
        writesBlocked: false,
      });
      expect(target.rpoStatus(organization, "db-b")).toMatchObject({
        oldestUnbackedWriteAt: null,
        lastConfirmedBackupAt: t0,
        writeSeq: 1,
        lastConfirmedWriteSeq: 1,
        writesBlocked: false,
      });

      const bindingA = target.binding(organization, "db-a", () => true);
      const bindingB = target.binding(organization, "db-b", () => true);

      // Within 5m (at +4m59s): writes on db-a are still permitted; oldestUnbackedWriteAt stays t0!
      now = t0 + 4 * 60 * 1000 + 59_000;
      expect(
        (await bindingA.execute("INSERT INTO items(label) VALUES ('within-5m')")).rowsWritten,
      ).toBe(1);
      expect(target.rpoStatus(organization, "db-a")).toMatchObject({
        oldestUnbackedWriteAt: t0,
        lastWriteAt: now,
        lagMs: 299_000,
        writesBlocked: false,
      });

      // Exactly at +5m00s: still within 5m budget.
      now = t0 + DEFAULT_SQLITE_RPO_MAX_LAG_MS;
      expect(
        (await bindingA.execute("INSERT INTO items(label) VALUES ('at-5m')")).rowsWritten,
      ).toBe(1);

      // Past 5m (+5m00s + 1ms): RPO lag guard trips fail-closed on db-a!
      now = t0 + DEFAULT_SQLITE_RPO_MAX_LAG_MS + 1;
      expect(target.rpoStatus(organization, "db-a")).toMatchObject({
        lagMs: DEFAULT_SQLITE_RPO_MAX_LAG_MS + 1,
        writesBlocked: true,
      });

      // Mutating execute and transaction on db-a MUST fail closed with backend_unavailable!
      await expect(
        bindingA.execute("INSERT INTO items(label) VALUES ('blocked-exec')"),
      ).rejects.toMatchObject({ name: "backend_unavailable" });
      await expect(
        bindingA.transaction([
          { sql: "SELECT count(*) AS n FROM items" },
          { sql: "INSERT INTO items(label) VALUES ('blocked-tx')" },
        ]),
      ).rejects.toMatchObject({ name: "backend_unavailable" });

      // Migrations on db-a are also refused while RPO guard is tripped!
      const extraMig = makeMigrationSet([
        { path: "001.sql", sql: "CREATE TABLE items(id INTEGER PRIMARY KEY, label TEXT);" },
        { path: "002.sql", sql: "INSERT INTO items(label) VALUES ('blocked-mig');" },
      ]);
      sets.set(extraMig.manifestSha256, extraMig);
      expect(
        (
          await target.execute(
            makeJob(SQLITE_MIGRATION_SET_FORM, "set-extra", "create", {
              artifact: {
                url: "https://artifacts.example.test/extra.json",
                sha256: extraMig.manifestSha256,
              },
            }),
            {},
          )
        ).status,
      ).toBe("succeeded");
      const blockedMig = await target.execute(
        makeJob(SQLITE_MIGRATION_APPLICATION_FORM, "app-blocked", "create", {
          database: { resourceUid: "db-a" },
          migrationSet: { resourceUid: "set-extra" },
        }),
        {},
      );
      expect(blockedMig).toMatchObject({
        status: "failed",
        code: "backend_unavailable",
        effect: "none",
      });

      // Read-only query() AND read-only execute(SELECT) on db-a MUST CONTINUE TO WORK!
      expect((await bindingA.query("SELECT label FROM items ORDER BY id")).rows).toEqual([
        { label: "within-5m" },
        { label: "at-5m" },
      ]);
      expect((await bindingA.execute("SELECT count(*) AS n FROM items")).rows[0]?.n).toBe(2);

      // Unrelated db-b MUST remain writable!
      expect(
        (await bindingB.execute("INSERT INTO items(label) VALUES ('db-b-ok')")).rowsWritten,
      ).toBe(1);

      // Snapshot export & online backup MUST STILL WORK while writes are blocked!
      const snapPath = join(backupDir, "db-a-rescue.sqlite");
      const onlinePath = join(backupDir, "db-a-online.sqlite");
      const snapReceipt = target.exportSnapshotToFile(organization, "db-a", snapPath);
      const onlineReceipt = await target.onlineBackupToFile(organization, "db-a", onlinePath);
      expect(
        NativeSqliteDatabase.inspectSnapshotFile(snapReceipt.path, snapReceipt.sha256),
      ).toHaveLength(1);
      expect(
        NativeSqliteDatabase.inspectSnapshotFile(onlineReceipt.path, onlineReceipt.sha256),
      ).toHaveLength(1);

      // Restart preserves RPO state: writes on db-a remain blocked until backup is confirmed!
      target.close();
      target = openTarget();
      const bindingARestarted = target.binding(organization, "db-a", () => true);
      expect(target.rpoStatus(organization, "db-a").writesBlocked).toBe(true);
      await expect(
        bindingARestarted.execute("INSERT INTO items(label) VALUES ('still-blocked')"),
      ).rejects.toMatchObject({ name: "backend_unavailable" });
      expect((await bindingARestarted.query("SELECT count(*) AS n FROM items")).rows[0]?.n).toBe(2);

      // Confirm the backup -> lastConfirmedBackupAt advances and writes resume IMMEDIATELY!
      // backupConfirmedAt (= t0 + 300_001) is strictly > lastWriteAt (t0 + 300_000).
      const backupConfirmedAt = now;
      const resumed = target.confirmBackup(organization, "db-a", {
        backupAt: backupConfirmedAt,
        sha256: onlineReceipt.sha256,
      });
      expect(resumed).toMatchObject({
        lastConfirmedBackupAt: backupConfirmedAt,
        oldestUnbackedWriteAt: null,
        lastBackupSha256: onlineReceipt.sha256,
        lagMs: 0,
        writesBlocked: false,
      });

      // Verify blocked writes during RPO pause charged 0 extra rows written to the meter!
      const blockedMinuteStart = Math.floor(backupConfirmedAt / 60_000) * 60_000;
      const resumedWriteAt = blockedMinuteStart + 60_000;
      now = resumedWriteAt;
      const pausedMinuteMeter = target.closeMeter(organization, "db-a", blockedMinuteStart);
      // Only the 'at-5m' insert at t0+5m00s (= blockedMinuteStart) was committed; blocked writes charged 0!
      expect(pausedMinuteMeter.reportedChanges.quantity).toBe("1");

      expect(
        (await bindingARestarted.execute("INSERT INTO items(label) VALUES ('resumed-exec')"))
          .rowsWritten,
      ).toBe(1);
      const txRes = await bindingARestarted.transaction([
        { sql: "INSERT INTO items(label) VALUES ('resumed-tx')" },
      ]);
      expect(txRes.results[0]?.rowsWritten).toBe(1);
      expect((await bindingARestarted.query("SELECT count(*) AS n FROM items")).rows[0]?.n).toBe(4);

      // Verify prepareRecovery also works while RPO write-stop is active on a paused DB!
      now = resumedWriteAt + DEFAULT_SQLITE_RPO_MAX_LAG_MS + 100;
      expect(target.rpoStatus(organization, "db-a").writesBlocked).toBe(true);
      const recoveryEvidence = target.prepareRecovery({
        source: { organization, uid: "db-a", placementId: "initial", generation: 1 },
        destination: { organization, uid: "db-a-recovered", placementId: "node-2", generation: 1 },
      });
      expect(recoveryEvidence.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(recoveryEvidence.appliedEntries).toHaveLength(1);
    } finally {
      target.close();
    }
  }, 30_000);

  test("handles partial-coverage backups, clock rollback fail-closed, standalone persistence, and export confirmBackup option", async () => {
    const dir = makeTempDir("ts-sqlite-rpo-unit-");
    const dbPath = join(dir, "rpo.sqlite");
    let now = 1_000_000;

    let guard = SqliteRpoGuard.open(dbPath, { maxLagMs: 10_000, now: () => now });
    try {
      // Write 1 at t=1_000_000, Write 2 at t=1_006_000.
      guard.recordWrite("db-1", 1_000_000);
      now = 1_006_000;
      guard.recordWrite("db-1", 1_006_000);

      // Confirm an earlier backup snapshot taken at t=1_004_000 (covers Write 1, NOT Write 2!).
      const afterPartial = guard.confirmBackup("db-1", { backupAt: 1_004_000 });
      expect(afterPartial.lastConfirmedBackupAt).toBe(1_004_000);
      expect(afterPartial.oldestUnbackedWriteAt).toBe(1_004_001);
      expect(afterPartial.writesBlocked).toBe(false);

      // Advance to t=1_014_002 -> lag from 1_004_001 is 10_001 > 10_000 -> blocked!
      now = 1_014_002;
      expect(guard.status("db-1").writesBlocked).toBe(true);
      expect(() => guard.assertWritable("db-1")).toThrow();

      // Clock jumping backwards while unbacked writes exist fails closed!
      now = 999_000;
      expect(guard.status("db-1").writesBlocked).toBe(true);

      // Reopen from disk and confirm full backup at t=1_015_000 -> unblocks!
      guard.close();
      now = 1_015_000;
      guard = SqliteRpoGuard.open(dbPath, { maxLagMs: 10_000, now: () => now });
      expect(guard.status("db-1").writesBlocked).toBe(true);
      const cleared = guard.confirmBackup("db-1", { backupAt: 1_015_000 });
      expect(cleared.writesBlocked).toBe(false);
      expect(cleared.oldestUnbackedWriteAt).toBeNull();

      // Remove clears state.
      guard.remove("db-1");
      expect(guard.status("db-1").lastConfirmedBackupAt).toBeNull();
    } finally {
      guard.close();
    }

    // Verify confirmBackup: true option on LocalSqliteTarget.exportSnapshotToFile unblocks directly.
    const targetRoot = makeTempDir("ts-sqlite-rpo-exp-");
    const snapDir = makeTempDir("ts-sqlite-rpo-exp-snaps-");
    let tNow = 5_000_000;
    const target = new LocalSqliteTarget({
      root: targetRoot,
      organization,
      now: () => tNow,
      rpoGuard: { maxLagMs: 5_000 },
    });
    try {
      expect((await target.execute(makeJob(SQLITE_DATABASE_FORM, "db-exp"), {})).status).toBe(
        "succeeded",
      );
      const db = NativeSqliteDatabase.open(join(targetRoot, sha256(organization)), "db-exp");
      db.applyMigration("001.sql", sha256("CREATE TABLE t(x INT);"), "CREATE TABLE t(x INT);");
      db.close();
      const b = target.binding(organization, "db-exp", () => true);
      await b.execute("INSERT INTO t VALUES (1)");
      tNow += 5_001;
      await expect(b.execute("INSERT INTO t VALUES (2)")).rejects.toMatchObject({
        name: "backend_unavailable",
      });
      const snap = target.exportSnapshotToFile(
        organization,
        "db-exp",
        join(snapDir, "confirmed.sqlite"),
        { confirmBackup: true },
      );
      expect(target.rpoStatus(organization, "db-exp")).toMatchObject({
        writesBlocked: false,
        lastBackupSha256: snap.sha256,
      });
      expect((await b.execute("INSERT INTO t VALUES (2)")).rowsWritten).toBe(1);
    } finally {
      target.close();
    }
  });

  test("blocks adversarial mutating SQL forms while paused, guards same-ms write_seq, ignores stale confirmBackup, and fails closed on clean clock rollback", async () => {
    const root = makeTempDir("ts-sqlite-rpo-adv-");
    let now = 10_000_000;
    const target = new LocalSqliteTarget({
      root,
      organization,
      now: () => now,
      rpoGuard: { maxLagMs: 5_000 },
    });
    try {
      expect((await target.execute(makeJob(SQLITE_DATABASE_FORM, "db-adv"), {})).status).toBe(
        "succeeded",
      );
      const db = NativeSqliteDatabase.open(join(root, sha256(organization)), "db-adv");
      const ddl = `
        CREATE TABLE items(id INTEGER PRIMARY KEY, label TEXT);
        CREATE TABLE audit(id INTEGER PRIMARY KEY);
        CREATE TRIGGER items_audit AFTER INSERT ON items BEGIN
          INSERT INTO audit(id) VALUES (new.id);
        END;
      `;
      db.applyMigration("001.sql", sha256(ddl), ddl);
      db.close();

      const binding = target.binding(organization, "db-adv", () => true);
      await binding.execute("INSERT INTO items(label) VALUES ('seed')");

      // Advance past maxLagMs -> writes blocked!
      now += 5_001;
      expect(target.rpoStatus(organization, "db-adv").writesBlocked).toBe(true);

      // Adversarial mutating SQL forms must ALL be rejected fail-closed with backend_unavailable!
      for (const mutatingSql of [
        "WITH c(v) AS (VALUES ('cte')) INSERT INTO items(label) SELECT v FROM c",
        "WITH c(v) AS (VALUES ('seed')) UPDATE items SET label = 'changed' WHERE label IN (SELECT v FROM c)",
        "WITH c(id) AS (SELECT id FROM items) DELETE FROM items WHERE id IN (SELECT id FROM c)",
        "/* leading comment */ INSERT INTO items(label) VALUES ('comment')",
        "UPDATE items SET label = 'noop' WHERE 1 = 0",
        "DELETE FROM items WHERE 1 = 0",
      ]) {
        await expect(binding.execute(mutatingSql)).rejects.toMatchObject({
          name: "backend_unavailable",
        });
      }

      // Prohibited DDL / multi-statement / PRAGMA / VACUUM / EXPLAIN remain rejected with sql_error and leave no writes!
      for (const prohibitedSql of [
        "SELECT 1; DELETE FROM items",
        "VACUUM",
        "PRAGMA user_version = 1",
        "CREATE TABLE evil(x INT)",
        "DROP TABLE items",
        "EXPLAIN SELECT 1",
      ]) {
        await expect(binding.execute(prohibitedSql)).rejects.toMatchObject({
          name: "sql_error",
        });
      }

      // Verify seed row is untouched and trigger audit table has only the 1 seed row.
      expect((await binding.query("SELECT label FROM items")).rows).toEqual([{ label: "seed" }]);
      expect((await binding.query("SELECT count(*) AS n FROM audit")).rows[0]?.n).toBe(1);

      // Same-ms write + backup race via write_seq:
      // Confirm full backup first at now (> lastWriteAt) to unblock.
      const cleanAt = now;
      target.confirmBackup(organization, "db-adv", {
        backupAt: cleanAt,
        sha256: "a".repeat(64),
      });
      expect(target.rpoStatus(organization, "db-adv")).toMatchObject({
        writesBlocked: false,
        oldestUnbackedWriteAt: null,
        lastConfirmedBackupAt: cleanAt,
      });

      // Clock rollback on CLEAN state (oldestUnbackedWriteAt === null) MUST STILL FAIL CLOSED!
      now = cleanAt - 1;
      expect(target.rpoStatus(organization, "db-adv").writesBlocked).toBe(true);
      await expect(
        binding.execute("INSERT INTO items(label) VALUES ('rollback-clock')"),
      ).rejects.toMatchObject({ name: "backend_unavailable" });

      // Restore clock and test same-ms write + backup sequence tracking.
      now = cleanAt + 100;
      await binding.execute("INSERT INTO items(label) VALUES ('w1')");
      const seqAfterW1 = target.rpoStatus(organization, "db-adv").writeSeq;
      // Timestamp-only confirmBackup at the EXACT same ms as lastWriteAt must NOT clear oldestUnbackedWriteAt!
      const sameMsNoSeq = target.confirmBackup(organization, "db-adv", { backupAt: now });
      expect(sameMsNoSeq.oldestUnbackedWriteAt).toBe(now);

      // Write w2 occurs at the SAME millisecond after snapshot captured seqAfterW1.
      await binding.execute("INSERT INTO items(label) VALUES ('w2')");
      const seqAfterW2 = target.rpoStatus(organization, "db-adv").writeSeq;
      expect(seqAfterW2).toBe(seqAfterW1 + 1);

      // Confirming snapshot with coveredWriteSeq = seqAfterW1 MUST NOT clear w2!
      const partialSeq = target.confirmBackup(organization, "db-adv", {
        backupAt: now,
        coveredWriteSeq: seqAfterW1,
        sha256: "b".repeat(64),
      });
      expect(partialSeq.oldestUnbackedWriteAt).toBe(now);
      expect(partialSeq.lastConfirmedWriteSeq).toBe(seqAfterW1);

      // Confirming snapshot with coveredWriteSeq = seqAfterW2 DOES clear w2 even at the exact same ms!
      const fullSeq = target.confirmBackup(organization, "db-adv", {
        backupAt: now,
        coveredWriteSeq: seqAfterW2,
        sha256: "c".repeat(64),
      });
      expect(fullSeq.oldestUnbackedWriteAt).toBeNull();
      expect(fullSeq.lastBackupSha256).toBe("c".repeat(64));

      // Stale confirmBackup replay after a newer write MUST be ignored!
      now += 100;
      await binding.execute("INSERT INTO items(label) VALUES ('w3')");
      const beforeStale = target.rpoStatus(organization, "db-adv");
      const afterStaleTimestamp = target.confirmBackup(organization, "db-adv", {
        backupAt: cleanAt,
        sha256: "d".repeat(64),
      });
      expect(afterStaleTimestamp.lastConfirmedBackupAt).toBe(beforeStale.lastConfirmedBackupAt);
      expect(afterStaleTimestamp.lastBackupSha256).toBe("c".repeat(64));
      expect(afterStaleTimestamp.oldestUnbackedWriteAt).toBe(now);
      const afterStaleSeq = target.confirmBackup(organization, "db-adv", {
        backupAt: cleanAt + 100,
        coveredWriteSeq: seqAfterW1,
        sha256: "e".repeat(64),
      });
      expect(afterStaleSeq.lastBackupSha256).toBe("c".repeat(64));
      expect(afterStaleSeq.oldestUnbackedWriteAt).toBe(now);
    } finally {
      target.close();
    }
  }, 30_000);
});
