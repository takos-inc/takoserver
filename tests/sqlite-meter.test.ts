import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Job } from "../src/core/model.ts";
import {
  SQLITE_DATABASE_FORM,
  SQLITE_MIGRATION_APPLICATION_FORM,
  SQLITE_MIGRATION_SET_FORM,
} from "../src/sqlite/forms.ts";
import {
  SQLITE_ROWS_READ_METER,
  SQLITE_ROWS_WRITTEN_METER,
  SQLITE_STORAGE_METER,
  SqliteMeterStore,
  toSqliteMeterUsageRecords,
  verifySqliteStorageReading,
} from "../src/sqlite/meter.ts";
import { ValidatedMigrationSet } from "../src/sqlite/migration-set.ts";
import { NativeSqliteDatabase } from "../src/sqlite/native.ts";
import { LocalSqliteTarget } from "../src/sqlite/target.ts";

const organization = "sqlite-meter-org";
const minute = Date.UTC(2026, 11, 15, 0, 0);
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
  action: "create" | "update" | "delete",
  spec: Record<string, unknown> = {},
  generation = action === "create" ? 1 : 2,
): Job {
  return {
    organization,
    resourceUid,
    form,
    spec,
    action,
    generation,
    operationId: `${resourceUid}-${action}-${generation}-${crypto.randomUUID()}`,
  };
}

describe("Edge SQLite 1.0.0 metering", () => {
  test("keeps total_changes replacement and trigger observations diagnostic", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(`
        CREATE TABLE item (id INTEGER PRIMARY KEY, a TEXT UNIQUE, b TEXT UNIQUE);
        CREATE TABLE audit (value TEXT);
        CREATE TRIGGER item_audit AFTER INSERT ON item BEGIN
          INSERT INTO audit(value) VALUES (new.a);
        END;
        INSERT INTO item(id, a, b) VALUES (1, 'left', 'x'), (2, 'right', 'y');
      `);
      db.exec("DELETE FROM audit");
      const beforeReplace = Number(db.prepare("SELECT total_changes() AS n").get()?.n);
      db.exec("INSERT OR REPLACE INTO item(id, a, b) VALUES (3, 'left', 'y')");
      const afterReplace = Number(db.prepare("SELECT total_changes() AS n").get()?.n);
      expect(afterReplace - beforeReplace).toBe(2); // replacement + trigger, implicit deletes omitted
      expect(Number(db.prepare("SELECT count(*) AS n FROM item").get()?.n)).toBe(1);
      expect(Number(db.prepare("SELECT count(*) AS n FROM audit").get()?.n)).toBe(1);
    } finally {
      db.close();
    }
  });

  test("records committed row diagnostics and projects only storage across rollbacks", async () => {
    const root = makeTempDir("ts-sqlite-meter-");
    let at = minute + 1_000;
    const sets = new Map<string, ValidatedMigrationSet>();
    const openTarget = (enableMeter = false) =>
      new LocalSqliteTarget({
        root,
        organization,
        now: () => at,
        resolveSet: (_org, _uid, hash) => sets.get(hash) ?? null,
        ...(enableMeter ? { meter: { maximumBytes: 64 * 1024 * 1024 } } : {}),
      });

    let target = openTarget(true);
    try {
      const created = await target.execute(makeJob(SQLITE_DATABASE_FORM, "db-1", "create"), {});
      expect(created.status).toBe("succeeded");
      const initialBytes = target.meterPolicy(organization, "db-1").currentBytes;
      expect(initialBytes).toBeGreaterThan(0);

      // Apply migration: 1 table + 1 audit table + trigger + 2 seed rows + 1 SELECT returning 1 row.
      const set = makeMigrationSet([
        {
          path: "001_init.sql",
          sql: `
            CREATE TABLE item(id INTEGER PRIMARY KEY, body TEXT);
            CREATE TABLE audit(id INTEGER PRIMARY KEY);
            CREATE TRIGGER item_audit AFTER INSERT ON item BEGIN
              INSERT INTO audit(id) VALUES (new.id);
            END;
            INSERT INTO item(body) VALUES ('seed-1'), ('seed-2');
            SELECT count(*) AS n FROM item;
          `,
        },
      ]);
      sets.set(set.manifestSha256, set);
      expect(
        (
          await target.execute(
            makeJob(SQLITE_MIGRATION_SET_FORM, "set-1", "create", {
              artifact: {
                url: "https://artifacts.example.test/m.json",
                sha256: set.manifestSha256,
              },
            }),
            {},
          )
        ).status,
      ).toBe("succeeded");

      at = minute + 5_000;
      expect(
        (
          await target.execute(
            makeJob(SQLITE_MIGRATION_APPLICATION_FORM, "app-1", "create", {
              database: { resourceUid: "db-1" },
              migrationSet: { resourceUid: "set-1" },
            }),
            {},
          )
        ).status,
      ).toBe("succeeded");
      const afterMigrationBytes = target.meterPolicy(organization, "db-1").currentBytes;
      expect(afterMigrationBytes).toBeGreaterThanOrEqual(initialBytes);

      const binding = target.binding(organization, "db-1", () => true);

      // Query returning 2 rows -> outputRows += 2, rowsWritten += 0.
      at = minute + 10_000;
      expect((await binding.query("SELECT id, body FROM item ORDER BY id")).rows).toHaveLength(2);

      // Rollback-only query attempting INSERT RETURNING -> outputRows += 1, rowsWritten += 0!
      at = minute + 12_000;
      const tempQuery = await binding.query("INSERT INTO item(body) VALUES ('temp') RETURNING id");
      expect(tempQuery.rows).toHaveLength(1);
      expect(tempQuery.rowsWritten).toBe(0);

      // Failed query -> must NOT charge reads or writes!
      at = minute + 13_000;
      await expect(binding.query("SELECT * FROM nonexistent_table")).rejects.toMatchObject({
        name: "sql_error",
      });

      // Committed execute INSERT (1 direct + 1 trigger = 2 SQLite rows written) + RETURNING 1 row.
      at = minute + 20_000;
      const inserted = await binding.execute("INSERT INTO item(body) VALUES (?1) RETURNING id", [
        "x".repeat(20_000),
      ]);
      expect(inserted.rowsWritten).toBe(1);
      expect(inserted.rows).toHaveLength(1);
      const afterLargeInsertBytes = target.meterPolicy(organization, "db-1").currentBytes;
      expect(afterLargeInsertBytes).toBeGreaterThan(afterMigrationBytes);

      // Rolled-back transaction: first statement inserts (trigger fires too), second hits numeric_out_of_range!
      // Must NOT leak reads, writes, or storage changes into any meter!
      at = minute + 25_000;
      await expect(
        binding.transaction([
          { sql: "INSERT INTO item(body) VALUES (?1)", params: ["y".repeat(40_000)] },
          { sql: "SELECT 9007199254740992 AS overflow" },
        ]),
      ).rejects.toMatchObject({ name: "numeric_out_of_range" });
      expect(target.meterPolicy(organization, "db-1").currentBytes).toBe(afterLargeInsertBytes);

      // Committed transaction: 1 UPDATE (1 row written) + 1 SELECT (3 rows read).
      at = minute + 35_000;
      const tx = await binding.transaction([
        { sql: "UPDATE item SET body = 'updated' WHERE id = 1" },
        { sql: "SELECT id FROM item" },
      ]);
      expect(tx.results[0]?.rowsWritten).toBe(1);
      expect(tx.results[1]?.rows).toHaveLength(3);

      // Close minute at minute + 60_000 with boundary cut at minute + 30_000.
      at = minute + 60_000;
      const cuts = [minute + 30_000];
      const closed = target.closeMeter(organization, "db-1", minute, cuts);
      expect(closed.rowsReadAvailability).toBe("unavailable");

      // Expected outputRows:
      //   Part 1 [1s, 30s): migration SELECT(1) + query(2) + query INSERT RETURNING(1) + execute RETURNING(1) = 5
      //   Part 2 [30s, 60s): transaction SELECT(3) = 3
      //   Total: 8
      expect(closed.outputRows).toEqual({
        resourceUid: "db-1",
        from: minute + 1_000,
        to: minute + 60_000,
        quantity: "8",
        parts: [
          { from: minute + 1_000, to: minute + 30_000, quantity: "5" },
          { from: minute + 30_000, to: minute + 60_000, quantity: "3" },
        ],
      });

      // Expected reported changes:
      //   Part 1 [1s, 30s): migration 2 inserts + 2 trigger inserts = 4 (ledger row excluded!);
      //                     execute 1 insert + 1 trigger insert = 2 -> subtotal 6
      //                     (the rollback-only query and failed transaction do not contribute)
      //   Part 2 [30s, 60s): transaction 1 update = 1
      //   Total: 7
      expect(closed.reportedChanges).toEqual({
        resourceUid: "db-1",
        from: minute + 1_000,
        to: minute + 60_000,
        quantity: "7",
        parts: [
          { from: minute + 1_000, to: minute + 30_000, quantity: "6" },
          { from: minute + 30_000, to: minute + 60_000, quantity: "1" },
        ],
      });

      // Expected storage byte-ms:
      //   [1s, 5s): initialBytes * 4_000
      //   [5s, 20s): afterMigrationBytes * 15_000
      //   [20s, 30s): afterLargeInsertBytes * 10_000
      //   [30s, 60s): afterLargeInsertBytes * 30_000
      const expectedPart1ByteMs =
        BigInt(initialBytes) * 4_000n +
        BigInt(afterMigrationBytes) * 15_000n +
        BigInt(afterLargeInsertBytes) * 10_000n;
      const expectedPart2ByteMs = BigInt(afterLargeInsertBytes) * 30_000n;
      const expectedTotalByteMs = expectedPart1ByteMs + expectedPart2ByteMs;

      expect(closed.storage.meter).toBe(SQLITE_STORAGE_METER);
      expect(closed.storage.byteMilliseconds).toBe(String(expectedTotalByteMs));
      expect(closed.storage.quantity).toBe(String((expectedTotalByteMs + 999n) / 1000n));
      expect(closed.storage.parts[0]?.byteMilliseconds).toBe(String(expectedPart1ByteMs));
      expect(closed.storage.parts[1]?.byteMilliseconds).toBe(String(expectedPart2ByteMs));
      verifySqliteStorageReading(
        closed.storage,
        "db-1",
        64 * 1024 * 1024,
        minute + 1_000,
        minute + 60_000,
        cuts,
      );

      // Storage is the only measured quantity, even when row diagnostics are zero.
      const slices = toSqliteMeterUsageRecords(closed);
      expect(slices).toHaveLength(2); // Storage only; row counts are diagnostics.
      expect(slices.some((slice) => slice.meter === SQLITE_ROWS_READ_METER)).toBe(false);
      expect(slices.filter((slice) => slice.meter === SQLITE_ROWS_WRITTEN_METER)).toHaveLength(0);
      expect(slices.filter((slice) => slice.meter === SQLITE_STORAGE_METER)).toHaveLength(2);
      for (const slice of slices) {
        expect(slice.quantity).toMatch(/^(0|[1-9][0-9]{0,17})$/);
      }

      // Restart WITHOUT passing meter option: existing metered DB stays readable & idempotent.
      target.close();
      target = openTarget(false);
      expect(target.closeMeter(organization, "db-1", minute, cuts)).toEqual(closed);

      // Backdated write before closedThrough fails closed!
      at = minute + 59_999;
      const restartedBinding = target.binding(organization, "db-1", () => true);
      await expect(
        restartedBinding.execute("INSERT INTO item(body) VALUES ('backdated')"),
      ).rejects.toMatchObject({ name: "backend_unavailable" });
      at = minute + 60_000;
      expect((await restartedBinding.query("SELECT count(*) AS n FROM item")).rows[0]?.n).toBe(3);
      // SELECT 1 returns one row while reading no table rows. count(*) returns
      // one row after reading the table. Neither output count is billable.
      expect((await restartedBinding.query("SELECT 1 AS n")).rows[0]?.n).toBe(1);

      // Delete DB at minute + 75_000 -> deletion cutoff stops storage accumulation!
      at = minute + 75_000;
      expect(
        (await target.execute(makeJob(SQLITE_DATABASE_FORM, "db-1", "delete"), {})).status,
      ).toBe("succeeded");
      const policyAfterDelete = target.meterPolicy(organization, "db-1");
      expect(policyAfterDelete.retiredAt).toBe(minute + 75_000);
      expect(policyAfterDelete.currentBytes).toBe(0);

      // Second minute is trimmed to [minute + 60_000, minute + 75_000) (15s).
      const secondMinute = target.closeMeter(organization, "db-1", minute + 60_000);
      expect(secondMinute.from).toBe(minute + 60_000);
      expect(secondMinute.to).toBe(minute + 75_000);
      expect(secondMinute.rowsReadAvailability).toBe("unavailable");
      expect(secondMinute.outputRows.quantity).toBe("2"); // count(*) and SELECT 1 output one each
      expect(
        toSqliteMeterUsageRecords(secondMinute).some(
          (slice) => slice.meter === SQLITE_ROWS_READ_METER,
        ),
      ).toBe(false);
      expect(secondMinute.reportedChanges.quantity).toBe("0");
      expect(secondMinute.storage.byteMilliseconds).toBe(
        String(BigInt(afterLargeInsertBytes) * 15_000n),
      );
      expect(secondMinute.storage.quantity).toBe(String(BigInt(afterLargeInsertBytes) * 15n));

      // Post-deletion minute cannot be billed!
      at = minute + 180_000;
      expect(() => target.closeMeter(organization, "db-1", minute + 120_000)).toThrow();
    } finally {
      target.close();
    }
  }, 30_000);

  test("idempotent eventId replay, partition rounding, corruption detection, and legacy unmetered UIDs", async () => {
    const store = SqliteMeterStore.memory();
    try {
      store.start("db-a", minute + 1_000, 3, 100);
      // Idempotent replay with same eventId does not double-count.
      store.recordOperation("db-a", minute + 2_000, {
        kind: "execute",
        outputRows: 2,
        rowsWritten: 4,
        storageBytes: 3,
        eventId: "evt-1",
      });
      store.recordOperation("db-a", minute + 2_000, {
        kind: "execute",
        outputRows: 2,
        rowsWritten: 4,
        storageBytes: 3,
        eventId: "evt-1",
      });
      // Conflicting payload for same eventId fails closed (including storageBytes mismatch!).
      expect(() =>
        store.recordOperation("db-a", minute + 2_000, {
          kind: "execute",
          outputRows: 99,
          rowsWritten: 4,
          storageBytes: 3,
          eventId: "evt-1",
        }),
      ).toThrow();
      expect(() =>
        store.recordOperation("db-a", minute + 2_000, {
          kind: "execute",
          outputRows: 2,
          rowsWritten: 4,
          storageBytes: 9,
          eventId: "evt-1",
        }),
      ).toThrow();
      // A replay cannot relabel historical output-row evidence as scanned rows.
      expect(() =>
        store.recordOperation("db-a", minute + 2_000, {
          kind: "execute",
          outputRows: 2,
          measurement: "scanned-rows" as "output-rows",
          rowsWritten: 4,
          storageBytes: 3,
          eventId: "evt-1",
        }),
      ).toThrow();

      // Drop storage to 0 at +3s so [1s, 3s) has 3 bytes for 2s -> 6000 byte-ms = 6 byte-seconds.
      store.updateStorage("db-a", minute + 3_000, 0);
      const reading = store.closeMinute("db-a", minute, [minute + 2_500], minute + 60_000);
      expect(reading.outputRows.quantity).toBe("2");
      expect(
        toSqliteMeterUsageRecords(reading).some((slice) => slice.meter === SQLITE_ROWS_READ_METER),
      ).toBe(false);
      expect(reading.reportedChanges.quantity).toBe("4");
      expect(reading.storage.byteMilliseconds).toBe("6000");
      expect(reading.storage.quantity).toBe("6");
      expect(reading.storage.parts).toEqual([
        { from: minute + 1_000, to: minute + 2_500, byteMilliseconds: "4500", quantity: "5" },
        { from: minute + 2_500, to: minute + 60_000, byteMilliseconds: "1500", quantity: "1" },
      ]);

      // An idle minute has no measured scanned-row count, even when the
      // output-row diagnostic is zero. Do not emit a false zero UsageRecord.
      store.start("db-zero", minute + 1_000, 1, 100);
      const idle = store.closeMinute("db-zero", minute, [], minute + 60_000);
      expect(idle.outputRows.quantity).toBe("0");
      expect(idle.rowsReadAvailability).toBe("unavailable");
      expect(toSqliteMeterUsageRecords(idle).map((slice) => slice.meter)).toEqual([
        SQLITE_STORAGE_METER,
      ]);
      expect(() =>
        toSqliteMeterUsageRecords({
          ...idle,
          rowsWrittenAvailability: "available" as "unavailable",
        }),
      ).toThrow();
      expect(() =>
        toSqliteMeterUsageRecords({
          ...idle,
          rowsReadAvailability: "available" as "unavailable",
        }),
      ).toThrow();
      expect(() =>
        toSqliteMeterUsageRecords({
          ...idle,
          rowsWritten: idle.reportedChanges,
        } as typeof idle),
      ).toThrow();

      expect(idle.rowsWrittenAvailability).toBe("unavailable");
      expect("meter" in idle.reportedChanges).toBe(false);
      for (const patch of [
        { reportedChanges: { ...idle.reportedChanges, quantity: "1" } },
        { reportedChanges: { ...idle.reportedChanges, meter: SQLITE_ROWS_WRITTEN_METER } },
        { outputRows: { ...idle.outputRows, meter: SQLITE_ROWS_READ_METER } },
        { storage: { ...idle.storage, quantity: "99999" } },
        { storage: { ...idle.storage, to: idle.to + 1 } },
        { storage: { ...idle.storage, resourceUid: "other-db" } },
      ])
        expect(() => toSqliteMeterUsageRecords({ ...idle, ...patch })).toThrow();
      store.start("empty-bytes", minute, 0, 100);
      const empty = store.closeMinute("empty-bytes", minute, [minute + 1000], minute + 60_000);
      expect(toSqliteMeterUsageRecords(empty).map((r) => [r.meter, r.quantity])).toEqual([
        [SQLITE_STORAGE_METER, "0"],
        [SQLITE_STORAGE_METER, "0"],
      ]);

      // Unrepresentable split (1 byte for 1s = 1000 byte-ms split into two nonzero halves requiring 1+1 > 1) throws RangeError.
      store.start("db-tiny", minute + 61_000, 1, 100);
      store.updateStorage("db-tiny", minute + 62_000, 0);
      expect(() =>
        store.closeMinute("db-tiny", minute + 60_000, [minute + 61_500], minute + 120_000),
      ).toThrow(RangeError);

      // Open/future minute cannot be closed early.
      expect(() => store.closeMinute("db-a", minute + 60_000, [], minute + 90_000)).toThrow();
    } finally {
      store.close();
    }

    // Tampered storage span AND corrupt policy capacity fail closed with backend_unavailable (never RangeError!).
    const rawDb = new DatabaseSync(":memory:");
    const rawStore = new SqliteMeterStore(rawDb);
    try {
      rawStore.start("db-corrupt", minute, 4096, 1_000_000);
      rawStore.updateStorage("db-corrupt", minute + 5_000, 8192);
      rawDb.prepare("DELETE FROM meter_storage_spans WHERE uid = ?").run("db-corrupt");
      expect(() => rawStore.closeMinute("db-corrupt", minute, [], minute + 60_000)).toThrow();
      rawDb.prepare("UPDATE meter_policy SET maximum_bytes = 0 WHERE uid = ?").run("db-corrupt");
      try {
        rawStore.policy("db-corrupt");
        throw new Error("expected backend_unavailable on corrupt maximum_bytes");
      } catch (err) {
        expect((err as Error).name).toBe("backend_unavailable");
      }

      // Same-millisecond operation + retire(uid, T) is included in the closing reading and never dropped!
      rawStore.start("db-same-ms", minute + 1_000, 4096, 1_000_000);
      rawStore.recordOperation("db-same-ms", minute + 10_000, {
        kind: "execute",
        outputRows: 3,
        rowsWritten: 5,
        storageBytes: 8192,
      });
      rawStore.retire("db-same-ms", minute + 10_000);
      const sameMsClosed = rawStore.closeMinute("db-same-ms", minute, [], minute + 10_000);
      expect(sameMsClosed.outputRows.quantity).toBe("3");
      expect(sameMsClosed.reportedChanges.quantity).toBe("5");

      // Exact minute-boundary operation + retire(uid, minute + 60_000) is also preserved!
      rawStore.start("db-boundary-retire", minute, 4096, 1_000_000);
      rawStore.recordOperation("db-boundary-retire", minute + 60_000, {
        kind: "execute",
        outputRows: 1,
        rowsWritten: 2,
        storageBytes: 4096,
      });
      rawStore.retire("db-boundary-retire", minute + 60_000);
      const boundaryClosed = rawStore.closeMinute(
        "db-boundary-retire",
        minute,
        [],
        minute + 60_000,
      );
      expect(boundaryClosed.outputRows.quantity).toBe("1");
      expect(boundaryClosed.reportedChanges.quantity).toBe("2");
    } finally {
      rawDb.close();
    }

    // Creating a DB whose initial page size exceeds meter maximumBytes fails cleanly without orphaned pending attempt!
    const tinyRoot = makeTempDir("ts-sqlite-tiny-cap-");
    const tinyTarget = new LocalSqliteTarget({
      root: tinyRoot,
      organization,
      meter: { maximumBytes: 1024 },
    });
    try {
      const tinyCreate = await tinyTarget.execute(
        makeJob(SQLITE_DATABASE_FORM, "too-small-cap", "create"),
        {},
      );
      expect(tinyCreate).toMatchObject({ status: "failed", code: "backend_unavailable" });
    } finally {
      tinyTarget.close();
    }

    // Legacy unmetered DB is unaffected when target restarts with meter enabled.
    const root = makeTempDir("ts-sqlite-legacy-");
    let target = new LocalSqliteTarget({ root, organization });
    try {
      expect(
        (await target.execute(makeJob(SQLITE_DATABASE_FORM, "legacy-db", "create"), {})).status,
      ).toBe("succeeded");
      target.close();
      target = new LocalSqliteTarget({ root, organization, meter: true });
      const b = target.binding(organization, "legacy-db", () => true);
      expect((await b.query("SELECT 1 AS ok")).rows[0]?.ok).toBe(1);
      expect(() => target.meterPolicy(organization, "legacy-db")).toThrow();
    } finally {
      target.close();
    }
  });

  test("NativeSqliteDatabase meter hook enforces storage cap before commit and rolls back cleanly", async () => {
    const root = makeTempDir("ts-sqlite-native-meter-");
    const store = SqliteMeterStore.memory();
    const db = NativeSqliteDatabase.create(root, "capped-db");
    const initBytes = db.storageBytes();
    db.close();
    store.start("capped-db", minute, initBytes, initBytes + 8192);
    const meteredDb = NativeSqliteDatabase.open(root, "capped-db", {
      meter: {
        beforeCommit: (_kind, projected) =>
          store.assertOpen("capped-db", minute + 1_000, projected),
        record: (metrics) => store.recordOperation("capped-db", minute + 1_000, metrics),
      },
    });
    try {
      const ddl = "CREATE TABLE big(body TEXT);";
      meteredDb.applyMigration("001.sql", sha256(ddl), ddl);
      // Inserting a 100 KiB payload exceeds the initBytes + 8192 metered cap and must roll back!
      await expect(
        meteredDb.execute("INSERT INTO big(body) VALUES (?1)", ["z".repeat(100_000)]),
      ).rejects.toMatchObject({ name: "backend_unavailable" });
      expect((await meteredDb.query("SELECT count(*) AS n FROM big")).rows[0]?.n).toBe(0);

      // Partial migration failure: file 1 commits (2 rows written), file 2 rolls back (must NOT charge file 2!).
      const partialSet = makeMigrationSet([
        { path: "001.sql", sql: ddl },
        { path: "002.sql", sql: "INSERT INTO big(body) VALUES ('ok-1'), ('ok-2');" },
        {
          path: "003.sql",
          sql: "INSERT INTO big(body) VALUES ('rolled-back'); INSERT INTO missing_table VALUES (1);",
        },
      ]);
      expect(() => meteredDb.applyMigrationSet(partialSet)).toThrow();
      const closed = store.closeMinute("capped-db", minute, [], minute + 60_000);
      expect(closed.reportedChanges.quantity).toBe("2");
      expect(closed.rowsWrittenAvailability).toBe("unavailable");
    } finally {
      meteredDb.close();
      store.close();
    }
  });
});
