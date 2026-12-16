import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readdirSync, rmdirSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonical, type Document, identifier } from "../core/json.ts";
import type { Evidence, Job, Observation, Resource, Target } from "../core/model.ts";
import type { AssetSource } from "../edge/assets.ts";
import { localSqliteAdmission, queueWaitLimit } from "./admission.ts";
import { SqliteWriteReceipts } from "./write-receipts.ts";
import { present, sync, unlink } from "./files.ts";
import {
  SQLITE_MIGRATION_APPLICATION_FORM as APPLICATION,
  SQLITE_DATABASE_FORM as DATABASE,
  SQLITE_MIGRATION_SET_FORM as SET,
  sqliteForms,
} from "./forms.ts";
import { captureStatement, captureTransaction, type CapturedStatement } from "./input.ts";
import { SqliteInputBudget, type SqliteInputBytes } from "./input-budget.ts";
import { captureExecutionPolicy, type SqliteExecutionPolicy } from "./execution-budget.ts";
import {
  checkSqliteMeterLimit,
  DEFAULT_SQLITE_METER_MAX_BYTES,
  SQLITE_METERS,
  SQLITE_ROWS_READ_METER,
  SQLITE_ROWS_WRITTEN_METER,
  SQLITE_STORAGE_METER,
  type SqliteMeterEventPart,
  type SqliteMeterEventReading,
  type SqliteMeterOptions,
  type SqliteMeterPolicy,
  SqliteMeterStore,
  type SqliteMeterUrl,
  type SqliteMeterUsageSlice,
  type SqliteMinuteReading,
  type SqliteOutputRowsReading,
  type SqliteRowDiagnostic,
  type SqliteRowsReadAvailability,
  type SqliteRowsWrittenAvailability,
  type SqliteStoragePart,
  type SqliteStorageReading,
  toSqliteMeterUsageRecords,
  verifySqliteStorageReading,
} from "./meter.ts";
import {
  isBlockedSsrfAddress,
  MIGRATION_FILE_COUNT_LIMIT,
  MIGRATION_FILE_LIMIT,
  MIGRATION_MANIFEST_LIMIT,
  MIGRATION_SET_TOTAL_LIMIT,
  type MigrationSetErrorCode,
  MigrationSetStageError,
  type StageMigrationSetOptions,
  stageMigrationSetFromHttp,
  ValidatedMigrationSet,
} from "./migration-set.ts";
import {
  maxSnapshotBytesForPageCount,
  NativeSqliteDatabase,
  type NativeSqliteOptions,
  type OnlineBackupOptions,
  type OnlineBackupReceipt,
  type SnapshotFileReceipt,
  type StreamingSnapshotOptions,
  type SqliteOperationMetrics,
} from "./native.ts";
import {
  confirmRecovery,
  prepareRecovery,
  prepareRecoveryToFile,
  type RecoveryAccess,
  type RecoveryEvidence,
  type RecoveryExpectation,
  type RecoveryFileEvidence,
  type RecoveryPlan,
  stageRecovery,
  stageRecoveryFromFile,
} from "./recovery.ts";
import {
  type RelocateSqliteOptions,
  type RelocationReceipt,
  relocateSqlite,
} from "./relocation.ts";
import {
  type ConfirmBackupOptions,
  DEFAULT_SQLITE_RPO_MAX_LAG_MS,
  SqliteRpoGuard,
  type SqliteRpoGuardOptions,
  type SqliteRpoStatus,
} from "./rpo-guard.ts";

export type {
  ConfirmBackupOptions,
  MigrationSetErrorCode,
  OnlineBackupOptions,
  OnlineBackupReceipt,
  RecoveryFileEvidence,
  RelocateSqliteOptions,
  SnapshotFileReceipt,
  SqliteInputBytes,
  SqliteMeterEventPart,
  SqliteMeterEventReading,
  SqliteMeterOptions,
  SqliteMeterPolicy,
  SqliteMeterUrl,
  SqliteMeterUsageSlice,
  SqliteMinuteReading,
  SqliteOutputRowsReading,
  SqliteRowDiagnostic,
  SqliteRowsReadAvailability,
  SqliteRowsWrittenAvailability,
  SqliteRpoGuardOptions,
  SqliteRpoStatus,
  SqliteStoragePart,
  SqliteStorageReading,
  StageMigrationSetOptions,
  StreamingSnapshotOptions,
};
export {
  DEFAULT_SQLITE_METER_MAX_BYTES,
  DEFAULT_SQLITE_RPO_MAX_LAG_MS,
  isBlockedSsrfAddress,
  MIGRATION_FILE_COUNT_LIMIT,
  MIGRATION_FILE_LIMIT,
  MIGRATION_MANIFEST_LIMIT,
  MIGRATION_SET_TOTAL_LIMIT,
  MigrationSetStageError,
  maxSnapshotBytesForPageCount,
  SQLITE_METERS,
  SQLITE_ROWS_READ_METER,
  SQLITE_ROWS_WRITTEN_METER,
  SQLITE_STORAGE_METER,
  SqliteInputBudget,
  SqliteMeterStore,
  SqliteRpoGuard,
  stageMigrationSetFromHttp,
  toSqliteMeterUsageRecords,
  verifySqliteStorageReading,
};

export type { SqliteExecutionPolicy, SqliteExecutionSample } from "./execution-budget.ts";
export type LocalSqliteOptions = {
  root: string;
  organization: string;
  // The operator must authorize the exact immutable artifact for this owner
  // via resolveSet and/or an SSRF-checked migrationSource.
  resolveSet?: (organization: string, uid: string, sha256: string) => ValidatedMigrationSet | null;
  migrationSource?: AssetSource;
  now?: () => number;
  busyTimeoutMs?: number;
  maxPageCount?: number;
  meter?: boolean | SqliteMeterOptions;
  /** Shared by every target on this execution node. No guest control. */
  inputBudget?: SqliteInputBudget;
  /** Maximum time to wait for a turn. Never cancels an active write. */
  maxQueueWaitMs?: number;
  /** Optional private operator policy for each runtime call and migration file. */
  executionBudget?: SqliteExecutionPolicy;
  rpoGuard?: boolean | SqliteRpoGuardOptions | SqliteRpoGuard;
};
export type SqliteBinding = Pick<NativeSqliteDatabase, "execute" | "query" | "transaction">;
// Per target, separate from the active request connection.
const MAX_WAL_KEEPERS = 16;
const WAL_IDLE_MS = 30_000;
type Attempt = { request: string; result: string | null; baseline: number | null };
type Origin = {
  form: string;
  spec: string;
  generation: number;
  state: "reserved" | "live" | "retired";
};
type Placement = {
  uid: string;
  owner: string;
  placement_id: string;
  generation: number;
  pending_id: string | null;
  pending_from: number | null;
};
type PlacementHistory = {
  source_id: string;
  destination_id: string;
  from_generation: number;
  receipt: string;
};
type Failure = Extract<Evidence, { status: "failed" }>;
const failed = (code: Failure["code"], effect: Failure["effect"] = "none"): Failure => ({
  status: "failed",
  fenced: true,
  effect,
  code,
});
function refs(spec: Document) {
  return {
    databaseUid: (spec.database as Document).resourceUid as string,
    migrationSetUid: (spec.migrationSet as Document).resourceUid as string,
  };
}
function digest(spec: Document) {
  return (spec.artifact as Document).sha256 as string;
}
// One process owns this private directory until close(). Each intent check,
// SQLite change and receipt runs synchronously, with no interleaving idle sweep.
// The OS releases the separate exclusive lease on process death.
export class LocalSqliteTarget implements Target {
  readonly #options: LocalSqliteOptions;
  readonly #root: string;
  readonly #lease: DatabaseSync;
  readonly #journal: DatabaseSync;
  readonly #meter: SqliteMeterStore;
  readonly #receipts: SqliteWriteReceipts;
  readonly #meterMaximumBytes: number | null;
  readonly #rpoGuard: SqliteRpoGuard | null;
  // Keep the WAL open for a bounded hot set. These connections never
  // execute application SQL, including reads. Each call still gets its
  // own session, authorizer, transaction, and placement fence check.
  readonly #keepers = new Map<string, { db: NativeSqliteDatabase; usedAt: number }>();
  readonly #stagingOps = new Map<
    string,
    { controller: AbortController; promise: Promise<Evidence> }
  >();
  readonly #activeBackups = new Set<{ uid: string; db: NativeSqliteDatabase; closed: boolean }>();
  #trim: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  constructor(options: LocalSqliteOptions) {
    if (!identifier(options.organization) || !options.root)
      throw new TypeError("Invalid SQLite placement");
    if (options.meter === true) {
      this.#meterMaximumBytes = DEFAULT_SQLITE_METER_MAX_BYTES;
    } else if (options.meter && typeof options.meter === "object") {
      const maximum = options.meter.maximumBytes ?? DEFAULT_SQLITE_METER_MAX_BYTES;
      checkSqliteMeterLimit(maximum);
      this.#meterMaximumBytes = maximum;
    } else {
      this.#meterMaximumBytes = null;
    }
    this.#options = {
      ...options,
      maxQueueWaitMs: queueWaitLimit(options.maxQueueWaitMs),
      executionBudget: captureExecutionPolicy(options.executionBudget),
    };
    this.#root = join(
      options.root,
      createHash("sha256").update(options.organization).digest("hex"),
    );
    mkdirSync(this.#root, { recursive: true, mode: 0o700 });
    this.#lease = new DatabaseSync(join(this.#root, "lease.sqlite"));
    try {
      this.#lease.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
      this.#journal = new DatabaseSync(join(this.#root, "journal.sqlite"));
      try {
        this.#journal.exec("PRAGMA synchronous=FULL; PRAGMA busy_timeout=0");
        this.#tx(() => {
          const existing = this.#journal
            .prepare(
              "SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('placement','placement_history')",
            )
            .all();
          if (existing.length === 1) throw new Error("Incomplete SQLite placement journal");
          this.#journal.exec(
            "CREATE TABLE IF NOT EXISTS origin(uid TEXT PRIMARY KEY,form TEXT NOT NULL,spec TEXT NOT NULL,generation INTEGER NOT NULL,state TEXT NOT NULL);" +
              "CREATE TABLE IF NOT EXISTS attempt(op TEXT PRIMARY KEY, uid TEXT NOT NULL,request TEXT NOT NULL, result TEXT,baseline INTEGER);" +
              "CREATE UNIQUE INDEX IF NOT EXISTS pending ON attempt(uid) WHERE result IS NULL;" +
              "CREATE TABLE IF NOT EXISTS placement(uid TEXT PRIMARY KEY,owner TEXT NOT NULL,placement_id TEXT NOT NULL,generation INTEGER NOT NULL,pending_id TEXT,pending_from INTEGER);" +
              "CREATE TABLE IF NOT EXISTS placement_history(uid TEXT NOT NULL,source_id TEXT NOT NULL,destination_id TEXT NOT NULL,from_generation INTEGER NOT NULL,receipt TEXT NOT NULL,PRIMARY KEY(uid,from_generation));" +
              "CREATE UNIQUE INDEX IF NOT EXISTS placement_destination ON placement_history(uid,destination_id);" +
              "CREATE TABLE IF NOT EXISTS recovery_use(uid TEXT PRIMARY KEY,used INTEGER NOT NULL);" +
              "CREATE TABLE IF NOT EXISTS recovery_source(uid TEXT PRIMARY KEY,plan TEXT NOT NULL,sha256 TEXT,entries TEXT);" +
              "CREATE TABLE IF NOT EXISTS recovery_destination(uid TEXT PRIMARY KEY,evidence TEXT NOT NULL,state TEXT NOT NULL)",
          );
          // Existing journals cannot prove that a binding was never issued.
          this.#journal
            .prepare(
              "INSERT OR IGNORE INTO recovery_use(uid,used) SELECT uid,1 FROM origin WHERE form=? AND state='live'",
            )
            .run(DATABASE);

          // Only a pre-placement journal may adopt confirmed original files.
          // A missing row after that upgrade needs operator reconciliation.
          if (existing.length !== 0) return;
          const older = this.#journal
            .prepare("SELECT uid FROM origin WHERE form=? AND state='live'")
            .all(DATABASE) as { uid: string }[];
          for (const { uid } of older) {
            const path = NativeSqliteDatabase.path(this.#root, uid);
            if (!present(path) || present(`${path}.fence`) || present(`${path}.relocation-receipt`))
              continue;
            this.#journal
              .prepare("INSERT INTO placement(uid,owner,placement_id,generation) VALUES(?,?,?,1)")
              .run(uid, options.organization, "initial");
          }
        });
        this.#meter = new SqliteMeterStore(this.#journal, { ownsDb: false });
        if (options.rpoGuard instanceof SqliteRpoGuard) {
          this.#rpoGuard = options.rpoGuard;
        } else if (options.rpoGuard === true) {
          this.#rpoGuard = new SqliteRpoGuard(this.#journal, {
            now: this.#options.now,
            ownsDb: false,
          });
        } else if (options.rpoGuard && typeof options.rpoGuard === "object") {
          this.#rpoGuard = new SqliteRpoGuard(this.#journal, {
            ...options.rpoGuard,
            now: options.rpoGuard.now ?? this.#options.now,
            ownsDb: false,
          });
        } else {
          this.#rpoGuard = null;
        }
        if (
          options.rpoGuard instanceof SqliteRpoGuard &&
          (this.#meterMaximumBytes !== null ||
            this.#journal
              .prepare("SELECT 1 FROM meter_policy WHERE retired_at IS NULL LIMIT 1")
              .get())
        )
          throw new Error("A metered SQLite target requires its own journal-backed RPO guard");
        this.#receipts = new SqliteWriteReceipts({
          organization: options.organization,
          journal: this.#journal,
          meter: this.#meter,
          guard: this.#rpoGuard,
          inTransaction: (apply) => this.#tx(apply),
          placement: (uid) => this.#placement(uid),
          readMarker: (uid) => {
            const db = NativeSqliteDatabase.open(this.#activeRoot(uid), uid, this.#nativeOptions());
            try {
              return db.writeMarker();
            } finally {
              db.close();
            }
          },
        });
      } catch (error) {
        this.#journal.close();
        throw error;
      }
    } catch (error) {
      this.#lease.close();
      throw error;
    }
  }
  close() {
    if (!this.#closed || this.#keepers.size || this.#stagingOps.size || this.#activeBackups.size) {
      this.#closed = true;
      clearTimeout(this.#trim);
      this.#trim = undefined;
      for (const staging of this.#stagingOps.values()) staging.controller.abort();
      this.#stagingOps.clear();
      const failures: unknown[] = [];
      for (const backup of this.#activeBackups) {
        if (!backup.closed) {
          backup.closed = true;
          try {
            backup.db.close();
          } catch (error) {
            failures.push(error);
          }
        }
      }
      this.#activeBackups.clear();
      for (const uid of this.#keepers.keys()) {
        try {
          this.#release(uid);
        } catch (error) {
          failures.push(error);
        }
      }
      // Deny new work and retain the lease until every connection has
      // closed. A repeated close can retry the remaining connections.
      if (failures.length) throw new AggregateError(failures, "Failed to close SQLite connections");
      try {
        this.#journal.close();
      } finally {
        this.#lease.close();
      }
    }
  }
  #release(uid: string) {
    const keeper = this.#keepers.get(uid);
    if (keeper) {
      keeper.db.close();
      this.#keepers.delete(uid);
      if (!this.#keepers.size) {
        clearTimeout(this.#trim);
        this.#trim = undefined;
      }
    }
  }
  #scheduleTrim() {
    if (this.#trim || this.#closed || !this.#keepers.size) return;
    this.#trim = setTimeout(() => {
      this.#trim = undefined;
      const cutoff = (this.#options.now ?? Date.now)() - WAL_IDLE_MS;
      for (const [uid, entry] of this.#keepers) {
        if (entry.usedAt > cutoff) continue;
        try {
          this.#release(uid);
        } catch {
          // Keep the slot and retry next sweep. A persistent close error
          // is also reported synchronously on DELETE or shutdown.
        }
      }
      this.#scheduleTrim();
    }, WAL_IDLE_MS);
    this.#trim.unref();
  }
  #now(): number {
    return (this.#options.now ?? Date.now)();
  }
  #nativeOptions(uid?: string): NativeSqliteOptions {
    const metered = uid !== undefined && this.#meter.hasPolicy(uid);
    const rpoGuard = uid !== undefined ? this.#rpoGuard : null;
    // Capture a single timestamp per operation across pre-commit validation and
    // post-commit recording, and commit both meter & RPO updates atomically in
    // one #journal transaction whenever both are active.
    let activeOpAt: number | null = null;
    const captureOpAt = () => {
      if (activeOpAt === null) activeOpAt = this.#now();
      return activeOpAt;
    };
    const consumeOpAt = () => {
      const at = activeOpAt ?? this.#now();
      activeOpAt = null;
      return at;
    };
    const resetOpAt = () => {
      activeOpAt = null;
    };

    let committedMarker: string | undefined;
    const meter =
      uid !== undefined && metered
        ? {
            beforeCommit: (_kind: string, projectedStorageBytes?: number) => {
              this.#meter.assertOpen(uid, captureOpAt(), projectedStorageBytes);
            },
            prepareWrite: (
              previous: string | null,
              eventId: string,
              metrics: SqliteOperationMetrics,
            ) => {
              this.#receipts.prepare(uid, captureOpAt(), previous, eventId, metrics);
              committedMarker = eventId;
            },
            record: (metrics: SqliteOperationMetrics) => {
              const at = consumeOpAt();
              if (metrics.kind === "migration" || metrics.rowsWritten > 0) {
                if (!committedMarker) throw new Error("Missing SQLite write marker");
                this.#receipts.reconcile(uid, committedMarker);
                committedMarker = undefined;
              } else this.#meter.recordOperation(uid, at, metrics);
            },
            onAbort: resetOpAt,
          }
        : undefined;

    const writeGuard =
      uid !== undefined && rpoGuard !== null
        ? {
            isWritable: () => !rpoGuard.status(uid, captureOpAt()).writesBlocked,
            assertWritable: () => rpoGuard.assertWritable(uid, captureOpAt()),
            // When metered is true, meter.record commits rpoGuard.recordWrite
            // in the same #journal transaction so both succeed or fail together.
            ...(metered
              ? {}
              : {
                  recordWrite: () => {
                    rpoGuard.recordWrite(uid, consumeOpAt());
                  },
                }),
            onAbort: resetOpAt,
          }
        : undefined;

    return {
      ...(this.#options.executionBudget ? { executionBudget: this.#options.executionBudget } : {}),
      ...(this.#options.busyTimeoutMs !== undefined
        ? { busyTimeoutMs: this.#options.busyTimeoutMs }
        : {}),
      ...(this.#options.maxPageCount !== undefined
        ? { maxPageCount: this.#options.maxPageCount }
        : {}),
      ...(meter !== undefined ? { meter } : {}),
      ...(writeGuard !== undefined ? { writeGuard } : {}),
    };
  }
  #keepWalOpen(uid: string) {
    const now = (this.#options.now ?? Date.now)();
    const current = this.#keepers.get(uid);
    if (current) {
      current.usedAt = now;
      return;
    }
    // A miss never forces a checkpoint on a different UID.
    if (this.#keepers.size >= MAX_WAL_KEEPERS) return;
    const root = this.#activeRoot(uid);
    if (present(`${NativeSqliteDatabase.path(root, uid)}.fence`)) return;
    this.#keepers.set(uid, {
      db: NativeSqliteDatabase.open(root, uid, this.#nativeOptions()),
      usedAt: now,
    });
    this.#scheduleTrim();
  }
  #check(org: string, uid?: string) {
    if (this.#closed || org !== this.#options.organization)
      throw new Error("Invalid SQLite placement");
    if (uid !== undefined) this.#receipts.reconcile(uid);
  }
  #tx<T>(fn: () => T): T {
    if (this.#journal.isTransaction) return fn();
    this.#journal.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.#journal.exec("COMMIT");
      return value;
    } catch (error) {
      if (this.#journal.isTransaction) this.#journal.exec("ROLLBACK");
      throw error;
    }
  }
  #origin(uid: string) {
    return this.#journal.prepare("SELECT * FROM origin WHERE uid=?").get(uid) as Origin | undefined;
  }
  #directory(id: string) {
    return id === "initial"
      ? this.#root
      : join(this.#root, "placements", createHash("sha256").update(id).digest("hex"));
  }
  #placement(uid: string): Placement {
    const value = this.#journal.prepare("SELECT * FROM placement WHERE uid=?").get(uid) as
      | Placement
      | undefined;
    if (!value || value.owner !== this.#options.organization)
      throw new Error("Unknown SQLite placement");
    return value;
  }
  #activeRoot(uid: string) {
    const placement = this.#placement(uid);
    if (placement.pending_id !== null) throw new Error("Unresolved SQLite relocation");
    return this.#directory(placement.placement_id);
  }
  /** Local administrative read; no path or selector is exposed to a guest binding. */
  placement(organization: string, uid: string): { placementId: string; generation: number } {
    this.#check(organization, uid);
    this.#live(uid, DATABASE);
    const row = this.#placement(uid);
    if (row.pending_id !== null) throw new Error("Unresolved SQLite relocation");
    return { placementId: row.placement_id, generation: row.generation };
  }
  /** Move a managed UID within this operator's private organization directory. */
  relocate(
    organization: string,
    uid: string,
    placementId: string,
    expectedGeneration: number,
  ): RelocationReceipt {
    this.#check(organization, uid);
    this.#live(uid, DATABASE);
    if (
      !identifier(placementId) ||
      placementId === "initial" ||
      !Number.isSafeInteger(expectedGeneration) ||
      expectedGeneration < 1 ||
      expectedGeneration >= Number.MAX_SAFE_INTEGER
    )
      throw new TypeError("Invalid SQLite relocation");
    const history = this.#journal
      .prepare("SELECT * FROM placement_history WHERE uid=? AND from_generation=?")
      .get(uid, expectedGeneration) as PlacementHistory | undefined;
    if (history) {
      if (history.destination_id !== placementId) throw new Error("Conflicting SQLite relocation");
      return JSON.parse(history.receipt) as RelocationReceipt;
    }
    let placement = this.#placement(uid);
    if (
      placement.generation !== expectedGeneration ||
      placement.placement_id === placementId ||
      (placement.pending_id !== null &&
        (placement.pending_id !== placementId || placement.pending_from !== expectedGeneration)) ||
      this.#journal
        .prepare("SELECT 1 FROM placement_history WHERE uid=? AND destination_id=?")
        .get(uid, placementId)
    )
      throw new Error("Conflicting SQLite relocation");
    const source = this.#directory(placement.placement_id);
    const destination = this.#directory(placementId);
    const sourceFile = NativeSqliteDatabase.path(source, uid);
    const destinationFile = NativeSqliteDatabase.path(destination, uid);
    if (!present(sourceFile)) throw new Error("Active SQLite database is absent");
    if (placement.pending_id === null) {
      if (
        present(destinationFile) ||
        present(`${destinationFile}.fence`) ||
        present(`${destinationFile}.relocation-receipt`)
      )
        throw new Error("Destination contains unmanaged SQLite data");
      // An unresolved management operation may have partially changed the
      // database. Resolve it before taking the frozen snapshot.
      this.#assertNoUnresolved(uid);
      this.#verifyImage(uid);
      this.#tx(() =>
        this.#journal
          .prepare(
            "UPDATE placement SET pending_id=?,pending_from=? WHERE uid=? AND pending_id IS NULL",
          )
          .run(placementId, expectedGeneration, uid),
      );
      placement = this.#placement(uid);
    }
    // A pending intent fences all binding dispatch. Release the WAL keeper
    // before the native exclusive source fence and consistent snapshot.
    this.#release(uid);
    const receipt = relocateSqlite(source, destination, uid, expectedGeneration + 1, {
      ...(this.#options.maxPageCount !== undefined
        ? { maxPageCount: this.#options.maxPageCount }
        : {}),
    });
    this.#tx(() => {
      const changed = this.#journal
        .prepare(
          "UPDATE placement SET placement_id=?,generation=?,pending_id=NULL,pending_from=NULL WHERE uid=? AND generation=? AND pending_id=? AND pending_from=?",
        )
        .run(
          placementId,
          expectedGeneration + 1,
          uid,
          expectedGeneration,
          placementId,
          expectedGeneration,
        );
      if (changed.changes !== 1) throw new Error("Stale SQLite relocation");
      this.#journal
        .prepare(
          "INSERT INTO placement_history(uid,source_id,destination_id,from_generation,receipt) VALUES(?,?,?,?,?)",
        )
        .run(uid, placement.placement_id, placementId, expectedGeneration, JSON.stringify(receipt));
    });
    return receipt;
  }

  // Bind the recovery protocol to this live owner and its existing local
  // journal. The guest binding and the public Form never expose these calls.
  #recovery(organization: string, uid: string): RecoveryAccess {
    this.#check(organization, uid);
    this.#live(uid, DATABASE);
    this.#verifyImage(uid);
    return {
      root: this.#root,
      journal: this.#journal,
      ...(this.#options.maxPageCount !== undefined
        ? { maxPageCount: this.#options.maxPageCount }
        : {}),
      maxSnapshotBytes: maxSnapshotBytesForPageCount(this.#options.maxPageCount),
      placement: (id) => this.#placement(id),
      directory: (id) => this.#directory(id),
      release: (id) => this.#release(id),
      transaction: (run) => this.#tx(run),
      assertIdle: (id) => this.#assertNoUnresolved(id),
      assertUnapplied: (id) => {
        const applications = this.#journal
          .prepare("SELECT spec FROM origin WHERE form=?")
          .all(APPLICATION) as { spec: string }[];
        if (applications.some(({ spec }) => refs(JSON.parse(spec) as Document).databaseUid === id))
          throw new Error("Destination has application history");
      },
      assertMeteredSize: (id, storageBytes) => {
        if (this.#meter.hasPolicy(id)) this.#meter.assertOpen(id, this.#now(), storageBytes);
      },
      promoteMeter: (id, storageBytes, marker) => {
        if (!this.#meter.hasPolicy(id)) return;
        this.#receipts.inherit(id, marker);
        this.#meter.updateStorage(id, this.#now(), storageBytes);
      },
    };
  }
  prepareRecovery(plan: RecoveryPlan) {
    return prepareRecovery(this.#recovery(plan.source.organization, plan.source.uid), plan);
  }
  prepareRecoveryToFile(plan: RecoveryPlan): RecoveryFileEvidence {
    return prepareRecoveryToFile(this.#recovery(plan.source.organization, plan.source.uid), plan);
  }
  stageRecovery(
    organization: string,
    uid: string,
    evidence: RecoveryEvidence,
    expected: RecoveryExpectation,
  ) {
    return stageRecovery(this.#recovery(organization, uid), organization, uid, evidence, expected);
  }
  stageRecoveryFromFile(
    organization: string,
    uid: string,
    evidence: RecoveryFileEvidence,
    expected: RecoveryExpectation,
  ) {
    return stageRecoveryFromFile(
      this.#recovery(organization, uid),
      organization,
      uid,
      evidence,
      expected,
    );
  }
  confirmRecovery(organization: string, uid: string, expected: RecoveryExpectation) {
    return confirmRecovery(this.#recovery(organization, uid), organization, uid, expected);
  }

  /** Operator read of per-DB Edge SQLite meter policy (available even after retirement). */
  meterPolicy(organization: string, uid: string): SqliteMeterPolicy {
    this.#check(organization, uid);
    return this.#meter.policy(uid);
  }

  /** Seal a UTC interval with row diagnostics and measured storage byte-seconds. */
  closeMeter(
    organization: string,
    uid: string,
    minuteStart: number,
    cuts: readonly number[] = [],
  ): SqliteMinuteReading {
    this.#check(organization, uid);
    if (!Array.isArray(cuts) || cuts.length > 64) throw new RangeError("Invalid SQLite meter cuts");
    this.#verifyImage(uid);
    return this.#meter.closeMinute(uid, minuteStart, [...cuts], this.#now());
  }

  /** Operator read of per-DB 5-minute RPO lag status. */
  rpoStatus(organization: string, uid: string): SqliteRpoStatus {
    this.#check(organization, uid);
    if (!this.#rpoGuard) throw new Error("SQLite RPO guard is not enabled");
    return this.#rpoGuard.status(uid);
  }

  /** Record a confirmed durable backup to advance lastConfirmedBackupAt and unblock writes. */
  confirmBackup(
    organization: string,
    uid: string,
    options?: ConfirmBackupOptions,
  ): SqliteRpoStatus {
    this.#check(organization, uid);
    this.#live(uid, DATABASE);
    if (!this.#rpoGuard) throw new Error("SQLite RPO guard is not enabled");
    this.#verifyImage(uid);
    return this.#rpoGuard.confirmBackup(uid, options);
  }

  /**
   * Operator streaming snapshot export to a file (permitted even when RPO
   * write-stop is active). Optionally confirms the backup on the RPO guard.
   */
  exportSnapshotToFile(
    organization: string,
    uid: string,
    destinationPath: string,
    options?: StreamingSnapshotOptions & { confirmBackup?: boolean },
  ): SnapshotFileReceipt {
    this.#check(organization, uid);
    this.#live(uid, DATABASE);
    const backupAt = this.#now();
    const coveredWriteSeq = this.#rpoGuard
      ? this.#rpoGuard.status(uid, backupAt).writeSeq
      : undefined;
    const maxBytes = options?.maxBytes ?? maxSnapshotBytesForPageCount(this.#options.maxPageCount);
    const db = this.#db(uid);
    let receipt: SnapshotFileReceipt;
    try {
      receipt = db.exportSnapshotToFile(destinationPath, { ...options, maxBytes });
    } finally {
      db.close();
    }
    if (options?.confirmBackup && this.#rpoGuard) {
      this.#rpoGuard.confirmBackup(uid, {
        backupAt,
        sha256: receipt.sha256,
        ...(coveredWriteSeq !== undefined ? { coveredWriteSeq } : {}),
      });
    }
    return receipt;
  }

  /**
   * Operator async online backup using SQLite's Backup API (permitted even
   * when RPO write-stop is active). Optionally confirms the backup on the RPO guard.
   */
  async onlineBackupToFile(
    organization: string,
    uid: string,
    destinationPath: string,
    options?: OnlineBackupOptions & { confirmBackup?: boolean },
  ): Promise<OnlineBackupReceipt> {
    this.#check(organization, uid);
    this.#live(uid, DATABASE);
    const placementBefore = this.#placement(uid);
    if (placementBefore.pending_id !== null) throw new Error("Unresolved SQLite relocation");
    const backupAt = this.#now();
    const coveredWriteSeq = this.#rpoGuard
      ? this.#rpoGuard.status(uid, backupAt).writeSeq
      : undefined;
    const maxBytes = options?.maxBytes ?? maxSnapshotBytesForPageCount(this.#options.maxPageCount);
    const db = this.#db(uid);
    const handle = { uid, db, closed: false };
    this.#activeBackups.add(handle);
    let receipt: OnlineBackupReceipt;
    try {
      receipt = await db.onlineBackupToFile(destinationPath, { ...options, maxBytes });
    } finally {
      this.#activeBackups.delete(handle);
      if (!handle.closed) {
        handle.closed = true;
        db.close();
      }
    }
    // Re-verify the DB is still live on the exact same placement generation
    // before mutating rpo_state, preventing zombie rows after concurrent delete/relocate.
    if (options?.confirmBackup && this.#rpoGuard && !this.#closed) {
      const origin = this.#origin(uid);
      if (origin?.form === DATABASE && origin.state === "live") {
        const current = this.#journal
          .prepare("SELECT placement_id,generation,pending_id FROM placement WHERE uid=?")
          .get(uid) as
          | { placement_id: string; generation: number; pending_id: string | null }
          | undefined;
        if (
          current &&
          current.placement_id === placementBefore.placement_id &&
          current.generation === placementBefore.generation &&
          current.pending_id === null
        ) {
          this.#receipts.reconcile(uid);
          this.#verifyImage(uid);
          this.#rpoGuard.confirmBackup(uid, {
            backupAt,
            sha256: receipt.sha256,
            ...(coveredWriteSeq !== undefined ? { coveredWriteSeq } : {}),
          });
        }
      }
    }
    return receipt;
  }
  #assertNoUnresolved(uid: string) {
    const unresolved = this.#journal
      .prepare("SELECT uid,request FROM attempt WHERE result IS NULL")
      .all() as { uid: string; request: string }[];
    if (
      unresolved.some((row) => {
        if (row.uid === uid) return true;
        const job = JSON.parse(row.request) as Job;
        return job.form === APPLICATION && refs(job.spec).databaseUid === uid;
      })
    )
      throw new Error("Unresolved SQLite operation");
  }
  #live(uid: string, form: string) {
    const value = this.#origin(uid);
    if (!value || value.form !== form || value.state !== "live")
      throw new Error("Unconfirmed SQLite resource");
    return value;
  }
  #at(observed: Document): Observation {
    return {
      observed,
      output: {},
      observedAt: new Date((this.#options.now ?? Date.now)()).toISOString(),
    };
  }
  // A completed journal entry alone cannot attest to the file currently on
  // disk. A frozen source may still be billed up to its retirement boundary.
  #verifyImage(uid: string) {
    if (!this.#meter.hasPolicy(uid) || this.#meter.policy(uid).retiredAt !== null) return;
    const placement = this.#placement(uid);
    const db = NativeSqliteDatabase.open(
      this.#directory(placement.placement_id),
      uid,
      this.#nativeOptions(),
    );
    try {
      this.#receipts.verify(uid, db.writeMarker());
    } finally {
      db.close();
    }
  }
  #db(uid: string) {
    this.#live(uid, DATABASE);
    const db = NativeSqliteDatabase.open(this.#activeRoot(uid), uid, this.#nativeOptions(uid));
    try {
      if (this.#meter.hasPolicy(uid)) this.#receipts.verify(uid, db.writeMarker());
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }
  #set(uid: string) {
    const origin = this.#live(uid, SET);
    return ValidatedMigrationSet.load(this.#root, uid, digest(JSON.parse(origin.spec)));
  }
  #observe(form: string, uid: string, spec: Document): Document {
    if (form === DATABASE) {
      const root = this.#origin(uid)?.state === "reserved" ? this.#root : this.#activeRoot(uid);
      if (!present(NativeSqliteDatabase.path(root, uid))) return { databaseExists: false };
      const db = NativeSqliteDatabase.open(root, uid, this.#nativeOptions());
      try {
        db.migrationEntries();
        return { databaseExists: true };
      } finally {
        db.close();
      }
    }
    if (form === SET) {
      if (!present(ValidatedMigrationSet.storagePath(this.#root, uid))) return {};
      return ValidatedMigrationSet.load(this.#root, uid, digest(spec)).metadata();
    }
    const ids = refs(spec);
    const targetEntries = this.#set(ids.migrationSetUid).entries;
    const db = this.#db(ids.databaseUid);
    try {
      const appliedEntries = db
        .migrationEntries()
        .map(({ path, hash }) => ({ path, sha256: hash }));
      return {
        ...ids,
        appliedEntries,
        targetEntries,
        ready: canonical(appliedEntries) === canonical(targetEntries),
      };
    } finally {
      db.close();
    }
  }
  async observe(org: string, resource: Resource): Promise<Observation> {
    this.#check(org);
    const origin = this.#origin(resource.uid);
    if (
      !origin ||
      origin.state === "retired" ||
      origin.form !== resource.form ||
      origin.spec !== canonical(resource.spec)
    )
      throw new Error("Unknown SQLite resource");
    if (origin.form === DATABASE) this.#receipts.reconcile(resource.uid);
    if (origin.form === APPLICATION) this.#receipts.reconcile(refs(resource.spec).databaseUid);
    return this.#at(this.#observe(origin.form, resource.uid, resource.spec));
  }
  #begin(job: Job, start: boolean): Attempt {
    const { operationId: op, resourceUid: uid, form, spec, generation, action } = job;
    const request = canonical(job);
    const row = this.#journal.prepare("SELECT * FROM attempt WHERE op=?").get(op) as
      | Attempt
      | undefined;
    if (row) {
      if (row.request !== request) throw new Error("Conflicting SQLite receipt");
      if (row.result !== null) return row;
    }
    const databaseUid =
      form === APPLICATION ? refs(spec).databaseUid : form === DATABASE ? uid : null;
    if (databaseUid) {
      this.#receipts.reconcile(databaseUid);
      const placement = this.#journal
        .prepare("SELECT pending_id FROM placement WHERE uid=?")
        .get(databaseUid) as { pending_id: string | null } | undefined;
      if (placement?.pending_id) {
        const deletingFrozenSource =
          action === "delete" &&
          this.#journal.prepare("SELECT 1 FROM recovery_source WHERE uid=?").get(databaseUid);
        if (!deletingFrozenSource) throw new Error("Unresolved SQLite relocation");
      }
    }
    if (row) return row;
    const previous = this.#origin(uid);
    if (
      previous &&
      (previous.form !== form ||
        previous.spec !== canonical(spec) ||
        previous.state === "retired" ||
        generation <= previous.generation ||
        action === "create")
    )
      throw new Error("Invalid SQLite generation");
    const validator = sqliteForms.find((f) => f.form === form);
    if (
      !validator ||
      !identifier(uid) ||
      !identifier(op) ||
      !Number.isSafeInteger(generation) ||
      generation < 1 ||
      (action === "create" && generation !== 1) ||
      !["create", "update", "delete"].includes(action)
    )
      throw new Error("Invalid SQLite job");
    validator.validate(spec, [], null);
    if (this.#journal.prepare("SELECT op FROM attempt WHERE uid=? AND result IS NULL").get(uid))
      throw new Error("Unresolved SQLite intent");
    // Never adopt a file without a matching durable reservation, even on delete.
    const foreign =
      !previous &&
      ((form === DATABASE &&
        (present(NativeSqliteDatabase.path(this.#root, uid)) ||
          present(`${NativeSqliteDatabase.path(this.#root, uid)}.fence`) ||
          present(`${NativeSqliteDatabase.path(this.#root, uid)}.relocation-receipt`) ||
          this.#journal.prepare("SELECT 1 FROM placement WHERE uid=?").get(uid) !== undefined ||
          this.#journal.prepare("SELECT 1 FROM placement_history WHERE uid=?").get(uid) !==
            undefined)) ||
        (form === SET && present(ValidatedMigrationSet.storagePath(this.#root, uid))));
    const result =
      !start || foreign || (!previous && action === "update" && form === DATABASE)
        ? JSON.stringify(failed("backend_unavailable"))
        : null;
    this.#tx(() => {
      this.#journal
        .prepare("INSERT INTO attempt(op,uid,request,result) VALUES(?,?,?,?)")
        .run(op, uid, request, result);
      if (!foreign)
        this.#journal
          .prepare(
            "INSERT INTO origin(uid,form,spec,generation,state) VALUES(?,?,?,?,'reserved') ON CONFLICT(uid) DO UPDATE SET generation=excluded.generation",
          )
          .run(uid, form, canonical(spec), generation);
    });
    return { request, result, baseline: null };
  }
  #finish(job: Job, evidence: Evidence) {
    return this.#tx(() => {
      if (evidence.status === "succeeded") {
        const initial =
          job.form === DATABASE &&
          job.action !== "delete" &&
          this.#origin(job.resourceUid)?.state === "reserved";
        this.#journal
          .prepare("UPDATE origin SET state=? WHERE uid=?")
          .run(job.action === "delete" ? "retired" : "live", job.resourceUid);
        if (initial) {
          this.#journal
            .prepare("INSERT INTO placement(uid,owner,placement_id,generation) VALUES(?,?,?,1)")
            .run(job.resourceUid, this.#options.organization, "initial");
          this.#journal
            .prepare("INSERT INTO recovery_use(uid,used) VALUES(?,0)")
            .run(job.resourceUid);
          if (this.#meterMaximumBytes !== null && !this.#meter.hasPolicy(job.resourceUid)) {
            const db = NativeSqliteDatabase.open(
              this.#root,
              job.resourceUid,
              this.#nativeOptions(),
            );
            let initialBytes: number;
            try {
              initialBytes = db.storageBytes();
            } finally {
              db.close();
            }
            this.#meter.start(job.resourceUid, this.#now(), initialBytes, this.#meterMaximumBytes);
            this.#receipts.start(job.resourceUid);
          }
        }
      }
      const result = this.#journal
        .prepare("UPDATE attempt SET result=? WHERE op=? AND result IS NULL")
        .run(JSON.stringify(evidence), job.operationId);
      if (result.changes !== 1) throw new Error("Stale SQLite receipt");
      return evidence;
    });
  }
  #createDatabase(uid: string): boolean {
    // Publish only a fully initialized, synced image. A crash before the
    // no-replace link leaves only the private construction file.
    const path = NativeSqliteDatabase.path(this.#root, uid);
    const staging = join(this.#root, "construct");
    const tmp = NativeSqliteDatabase.path(staging, uid);
    unlink(`${tmp}-journal`);
    unlink(tmp);
    if (!present(path)) {
      const created = NativeSqliteDatabase.create(staging, uid, this.#nativeOptions());
      let initialBytes: number;
      try {
        initialBytes = created.storageBytes();
      } finally {
        created.close();
      }
      if (this.#meterMaximumBytes !== null && initialBytes > this.#meterMaximumBytes) {
        unlink(`${tmp}-wal`);
        unlink(`${tmp}-shm`);
        unlink(`${tmp}-journal`);
        unlink(tmp);
        return false;
      }
      sync(tmp);
      linkSync(tmp, path);
      unlink(tmp);
    } else if (this.#meterMaximumBytes !== null) {
      const existing = NativeSqliteDatabase.open(this.#root, uid, this.#nativeOptions());
      let initialBytes: number;
      try {
        initialBytes = existing.storageBytes();
      } finally {
        existing.close();
      }
      if (initialBytes > this.#meterMaximumBytes) return false;
    }
    sync(this.#root);
    return true;
  }
  #migrate(job: Job, row: Attempt, stop = false): Evidence {
    const ids = refs(job.spec);
    let db: NativeSqliteDatabase;
    try {
      db = this.#db(ids.databaseUid);
    } catch {
      // Before the baseline was saved no file could have been executed.
      return row.baseline === null ? failed("backend_unavailable") : { status: "unknown" };
    }
    try {
      const entries = db.migrationEntries().map(({ path, hash }) => ({ path, sha256: hash }));
      const baseline = row.baseline ?? entries.length;
      if (entries.length < baseline) return { status: "unknown" };
      const effect = entries.length > baseline ? "partial" : "none";
      let set: ValidatedMigrationSet;
      try {
        set = this.#set(ids.migrationSetUid);
      } catch (error) {
        return failed(
          error instanceof Error && error.name === "artifact_invalid"
            ? "artifact_invalid"
            : "backend_unavailable",
          effect,
        );
      }
      if (stop) {
        // A timeout can reconcile a completed commit but must never start
        // another migration file. Never unlock on an unreadable ledger.
        if (canonical(entries) === canonical(set.entries))
          return {
            status: "succeeded",
            observation: this.#at({
              ...ids,
              appliedEntries: entries,
              targetEntries: set.entries,
              ready: true,
            }),
          };
        return failed("backend_unavailable", effect);
      }
      if (row.baseline === null)
        this.#journal
          .prepare("UPDATE attempt SET baseline=? WHERE op=?")
          .run(baseline, job.operationId);
      try {
        const value = db.applyMigrationSet(set);
        return { status: "succeeded", observation: this.#at({ ...ids, ...value }) };
      } catch (error) {
        const code = error instanceof Error ? error.name : "";
        if (
          code !== "migration_history_conflict" &&
          code !== "migration_sql_error" &&
          code !== "database_busy" &&
          code !== "backend_unavailable"
        )
          throw error;
        if (this.#receipts.unresolved(ids.databaseUid)) throw error;
        return failed(code, db.migrationEntries().length > baseline ? "partial" : "none");
      }
    } finally {
      db.close();
    }
  }
  #removeEmptyDir(path: string) {
    try {
      rmdirSync(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTEMPTY") throw error;
    }
  }
  #cleanupDatabaseFiles(uid: string) {
    this.#release(uid);
    for (const backup of this.#activeBackups) {
      if (backup.uid === uid && !backup.closed) {
        backup.closed = true;
        try {
          backup.db.close();
        } catch {
          // Best-effort release before file removal; active backup checks state on return.
        }
      }
    }
    this.#meter.retire(uid, this.#now());
    const dirs = new Set<string>([this.#root]);
    const placement = this.#journal
      .prepare("SELECT owner,placement_id,pending_id FROM placement WHERE uid=?")
      .get(uid) as { owner: string; placement_id: string; pending_id: string | null } | undefined;
    if (placement) {
      if (placement.owner !== this.#options.organization)
        throw new Error("Unknown SQLite placement");
      dirs.add(this.#directory(placement.placement_id));
      if (placement.pending_id && !placement.pending_id.startsWith("recovery:"))
        dirs.add(this.#directory(placement.pending_id));
    }
    const history = this.#journal
      .prepare("SELECT source_id,destination_id FROM placement_history WHERE uid=?")
      .all(uid) as { source_id: string; destination_id: string }[];
    for (const entry of history) {
      dirs.add(this.#directory(entry.source_id));
      dirs.add(this.#directory(entry.destination_id));
    }
    const recovery = this.#journal
      .prepare("SELECT evidence FROM recovery_destination WHERE uid=?")
      .get(uid) as { evidence: string } | undefined;
    if (recovery) {
      const parsed = JSON.parse(recovery.evidence) as RecoveryExpectation;
      if (parsed?.plan?.destination?.placementId)
        dirs.add(this.#directory(parsed.plan.destination.placementId));
    }

    const base = basename(NativeSqliteDatabase.path(this.#root, uid));
    const fence = `${base}.fence`;
    const cleanDir = (dir: string) => {
      if (!existsSync(dir)) return;
      for (const entry of readdirSync(dir)) {
        // Keep .fence tombstones intact so any open handle or checkFence() stays fenced closed.
        if (entry === fence) continue;
        if (
          entry === base ||
          entry === `${base}-journal` ||
          entry === `${base}-shm` ||
          entry === `${base}-wal` ||
          entry.startsWith(`${base}.`)
        )
          unlink(join(dir, entry));
      }
      sync(dir);
    };

    const construct = join(this.#root, "construct");
    cleanDir(construct);
    this.#removeEmptyDir(construct);

    for (const dir of dirs) cleanDir(dir);
    for (const dir of dirs) {
      if (dir !== this.#root) this.#removeEmptyDir(dir);
    }
    this.#removeEmptyDir(join(this.#root, "placements"));
    this.#rpoGuard?.remove(uid);
  }
  async #stageMigrationSet(
    job: Job,
    uid: string,
    spec: Document,
    expectedSha: string,
    controller: AbortController,
  ): Promise<Evidence> {
    const source = this.#options.migrationSource;
    if (!source) return failed("artifact_invalid");
    let staged: ValidatedMigrationSet;
    try {
      staged = await stageMigrationSetFromHttp(spec, { source, signal: controller.signal });
    } catch (error) {
      if (error instanceof MigrationSetStageError) {
        return failed(error.code);
      }
      return failed("backend_unavailable");
    }
    if (this.#closed || controller.signal.aborted) return failed("backend_unavailable");
    if (staged.manifestSha256 !== expectedSha) return failed("artifact_invalid");
    // Re-verify attempt & origin before storing to avoid orphaned .sqlite-set files
    // or "Stale SQLite receipt" errors if fenced/deleted while HTTP staging ran.
    const existing = this.#journal
      .prepare("SELECT result FROM attempt WHERE op=?")
      .get(job.operationId) as { result: string | null } | undefined;
    const origin = this.#origin(uid);
    if (!existing || existing.result !== null || origin?.state !== "reserved") {
      return existing?.result
        ? (JSON.parse(existing.result) as Evidence)
        : failed("backend_unavailable");
    }
    staged.store(this.#root, uid);
    const evidence: Evidence = {
      status: "succeeded",
      observation: this.#at(this.#observe(SET, uid, spec)),
    };
    return this.#tx(() => {
      const latest = this.#journal
        .prepare("SELECT result FROM attempt WHERE op=?")
        .get(job.operationId) as { result: string | null } | undefined;
      const latestOrigin = this.#origin(uid);
      if (!latest || latest.result !== null || latestOrigin?.state !== "reserved") {
        unlink(ValidatedMigrationSet.storagePath(this.#root, uid));
        sync(this.#root);
        return latest?.result
          ? (JSON.parse(latest.result) as Evidence)
          : failed("backend_unavailable");
      }
      return this.#finish(job, evidence);
    });
  }
  #apply(job: Job, row: Attempt): Evidence | Promise<Evidence> {
    const { resourceUid: uid, form, action, spec } = job;
    if (action === "delete") {
      if (form === DATABASE) this.#cleanupDatabaseFiles(uid);
      if (form === SET) unlink(ValidatedMigrationSet.storagePath(this.#root, uid));
      sync(this.#root);
      return { status: "succeeded", observation: this.#at({}) };
    }
    if (form === APPLICATION) return this.#migrate(job, row);
    if (form === DATABASE) {
      if (this.#origin(uid)?.state === "reserved" && !this.#createDatabase(uid))
        return failed("backend_unavailable");
      const root = this.#origin(uid)?.state === "reserved" ? this.#root : this.#activeRoot(uid);
      if (!present(NativeSqliteDatabase.path(root, uid))) return failed("backend_unavailable");
    }
    if (form === SET && !present(ValidatedMigrationSet.storagePath(this.#root, uid))) {
      if (this.#origin(uid)?.state === "live") return failed("backend_unavailable");
      const expectedSha = digest(spec);
      const resolved = this.#options.resolveSet?.(job.organization, uid, expectedSha) ?? null;
      if (resolved !== null) {
        if (!(resolved instanceof ValidatedMigrationSet) || resolved.manifestSha256 !== expectedSha)
          return failed("artifact_invalid");
        resolved.store(this.#root, uid);
      } else if (this.#options.migrationSource) {
        const controller = new AbortController();
        const promise = this.#stageMigrationSet(job, uid, spec, expectedSha, controller).then(
          (evidence) => {
            if (this.#closed || controller.signal.aborted) return failed("backend_unavailable");
            // Success path already committed #finish atomically inside #stageMigrationSet.
            const latest = this.#journal
              .prepare("SELECT result FROM attempt WHERE op=?")
              .get(job.operationId) as { result: string | null } | undefined;
            if (!latest) return evidence;
            if (latest.result !== null) return JSON.parse(latest.result) as Evidence;
            return evidence.status === "unknown" ? evidence : this.#finish(job, evidence);
          },
        );
        const tracked = promise.finally(() => {
          if (this.#stagingOps.get(job.operationId)?.controller === controller) {
            this.#stagingOps.delete(job.operationId);
          }
        });
        this.#stagingOps.set(job.operationId, { controller, promise: tracked });
        return tracked;
      } else {
        return failed("artifact_invalid");
      }
    }
    return { status: "succeeded", observation: this.#at(this.#observe(form, uid, spec)) };
  }
  #run(job: Job, mode: "start" | "reconcile" | "fence"): Evidence | Promise<Evidence> {
    this.#check(job.organization);
    if (mode === "fence") {
      const inflight = this.#stagingOps.get(job.operationId);
      if (inflight) {
        inflight.controller.abort();
        this.#stagingOps.delete(job.operationId);
      }
    } else {
      const inflight = this.#stagingOps.get(job.operationId);
      if (inflight) {
        const row = this.#journal
          .prepare("SELECT request,result FROM attempt WHERE op=?")
          .get(job.operationId) as { request: string; result: string | null } | undefined;
        if (row && row.request !== canonical(job)) throw new Error("Conflicting SQLite receipt");
        if (row && row.result !== null) return JSON.parse(row.result) as Evidence;
        return inflight.promise;
      }
    }
    const row = this.#begin(job, mode === "start");
    if (row.result !== null) return JSON.parse(row.result) as Evidence;
    const result =
      mode !== "fence"
        ? this.#apply(job, row)
        : job.form === APPLICATION && job.action !== "delete"
          ? this.#migrate(job, row, true)
          : failed("backend_unavailable", "unknown");
    if ("then" in result) return result;
    return result.status === "unknown" ? result : this.#finish(job, result);
  }
  async execute(job: Job, inputs: Record<string, string>) {
    if (Object.keys(inputs).length) throw new Error("Unexpected private inputs");
    return this.#run(job, "start");
  }
  async reconcile(job: Job) {
    return this.#run(job, "reconcile");
  }
  async fence(job: Job) {
    return this.#run(job, "fence");
  }

  // The operator supplies the current dispatch grant. Never transfer a
  // DatabaseSync, file path, migration authority or selector to the caller.
  binding(organization: string, uid: string, authorized: () => boolean): SqliteBinding {
    this.#check(organization, uid);
    this.#live(uid, DATABASE);
    const placement = this.#placement(uid);
    if (placement.pending_id !== null) throw new Error("Unresolved SQLite relocation");
    if (this.#journal.prepare("SELECT used FROM recovery_use WHERE uid=?").get(uid)?.used === 0)
      this.#journal.prepare("UPDATE recovery_use SET used=1 WHERE uid=? AND used=0").run(uid);
    const generation = placement.generation;
    const unavailable = () =>
      Object.assign(new Error("Inactive SQLite binding"), { name: "backend_unavailable" });
    const check = () => {
      try {
        this.#check(organization, uid);
        this.#assertNoUnresolved(uid);
        const placement = this.#placement(uid);
        if (
          placement.generation === generation &&
          placement.pending_id === null &&
          authorized() === true
        )
          return;
      } catch {
        // Never expose placement errors or operator grant details to a guest.
      }
      throw unavailable();
    };
    const call = <T>(
      statements: readonly CapturedStatement[],
      fn: (db: NativeSqliteDatabase) => Promise<T>,
    ) => {
      check();
      const enqueue = () =>
        localSqliteAdmission.submit(
          organization,
          uid,
          () => {
            // The queue reserves input capacity, never authorization. A stop,
            // delete, rotation, or closure still takes precedence at dispatch.
            check();
            try {
              const db = this.#db(uid);
              try {
                this.#keepWalOpen(uid);
                // NativeSqliteDatabase completes the entire transaction on this
                // stack and reports SQL failures as rejected Promises.
                return fn(db);
              } finally {
                db.close();
              }
            } catch {
              throw unavailable();
            }
          },
          this.#options.maxQueueWaitMs,
        );
      const budget = this.#options.inputBudget;
      return budget ? budget.run(organization, uid, statements, enqueue) : enqueue();
    };
    const binding: SqliteBinding = {
      execute: async (sql, params, ...extra) => {
        const stmt = captureStatement(sql, params, extra);
        return call([stmt], (db) => db.execute(stmt.sql, stmt.params));
      },
      query: async (sql, params, ...extra) => {
        const stmt = captureStatement(sql, params, extra);
        return call([stmt], (db) => db.query(stmt.sql, stmt.params));
      },
      transaction: async (statements, ...extra) => {
        const inputs = captureTransaction(statements, extra);
        return call(inputs, (db) => db.transaction(inputs));
      },
    };
    return Object.freeze(binding);
  }
}
