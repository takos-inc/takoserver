import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

const IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
function identifier(value: unknown): value is string {
  return typeof value === "string" && IDENTIFIER_RE.test(value);
}

// Per takoserver-next-app-database.md: stop writes on a DB before unbacked
// write lag exceeds the 5-minute RPO budget. Idle DBs with no unbacked writes
// are unaffected unless clock rollback is detected.
export const DEFAULT_SQLITE_RPO_MAX_LAG_MS = 5 * 60 * 1000;
const MAX_TIME = 8_640_000_000_000_000;
const SHA256_RE = /^[a-f0-9]{64}$/;

export type SqliteRpoGuardOptions = {
  maxLagMs?: number;
  now?: () => number;
  ownsDb?: boolean;
};

export type ConfirmBackupOptions = {
  /** Snapshot point-in-time covered by the confirmed durable backup (defaults to now()). */
  backupAt?: number;
  /** Optional verified SHA-256 digest of the confirmed backup image. */
  sha256?: string;
  /**
   * Monotonic write sequence captured BEFORE snapshot export/backup started.
   * When provided, oldestUnbackedWriteAt clears only if coveredWriteSeq >= writeSeq.
   * When omitted (external timestamp-only confirmation), strict backupAt > lastWriteAt
   * is required to clear same-millisecond writes safely.
   */
  coveredWriteSeq?: number;
};

export type SqliteRpoStatus = Readonly<{
  uid: string;
  maxLagMs: number;
  lastConfirmedBackupAt: number | null;
  oldestUnbackedWriteAt: number | null;
  lastWriteAt: number | null;
  lastBackupSha256: string | null;
  writeSeq: number;
  lastConfirmedWriteSeq: number;
  lagMs: number;
  writesBlocked: boolean;
}>;

type RpoRow = {
  uid: string;
  last_confirmed_backup_at: number | null;
  oldest_unbacked_write_at: number | null;
  last_write_at: number | null;
  last_backup_sha256: string | null;
  write_seq: number;
  last_confirmed_write_seq: number;
};

const unavailable = (message: string) =>
  Object.assign(new Error(message), { name: "backend_unavailable" });

function validTime(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_TIME
  );
}

function validSeq(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function checkedTime(value: number): number {
  if (!validTime(value)) throw new RangeError("Invalid SQLite RPO timestamp");
  return value;
}

function checkedMaxLag(maxLagMs: number): number {
  if (!Number.isSafeInteger(maxLagMs) || maxLagMs < 1)
    throw new RangeError("Invalid SQLite RPO maxLagMs");
  return maxLagMs;
}

function validRow(uid: string, row: RpoRow): void {
  if (
    row.uid !== uid ||
    (row.last_confirmed_backup_at !== null && !validTime(row.last_confirmed_backup_at)) ||
    (row.oldest_unbacked_write_at !== null && !validTime(row.oldest_unbacked_write_at)) ||
    (row.last_write_at !== null && !validTime(row.last_write_at)) ||
    (row.last_backup_sha256 !== null &&
      (typeof row.last_backup_sha256 !== "string" || !SHA256_RE.test(row.last_backup_sha256))) ||
    !validSeq(row.write_seq) ||
    !validSeq(row.last_confirmed_write_seq) ||
    row.last_confirmed_write_seq > row.write_seq
  )
    throw unavailable("Corrupt SQLite RPO state");
}

/**
 * Fail-closed 5-minute RPO write-stop guard per SQLiteDatabase UID.
 * Tracks per-DB monotonic write_seq, oldest unbacked write, and lastConfirmedBackupAt durably.
 */
export class SqliteRpoGuard {
  readonly #db: DatabaseSync;
  readonly #ownsDb: boolean;
  readonly #maxLagMs: number;
  readonly #now: () => number;

  constructor(db?: DatabaseSync, options?: SqliteRpoGuardOptions) {
    this.#maxLagMs = checkedMaxLag(options?.maxLagMs ?? DEFAULT_SQLITE_RPO_MAX_LAG_MS);
    this.#now = options?.now ?? Date.now;
    if (db) {
      this.#db = db;
      this.#ownsDb = options?.ownsDb ?? false;
    } else {
      this.#db = new DatabaseSync(":memory:");
      this.#ownsDb = true;
    }
    this.#tx(() => {
      this.#db.exec(
        "CREATE TABLE IF NOT EXISTS rpo_state(" +
          "uid TEXT PRIMARY KEY," +
          "last_confirmed_backup_at INTEGER," +
          "oldest_unbacked_write_at INTEGER," +
          "last_write_at INTEGER," +
          "last_backup_sha256 TEXT," +
          "write_seq INTEGER NOT NULL DEFAULT 0," +
          "last_confirmed_write_seq INTEGER NOT NULL DEFAULT 0" +
          ")",
      );
      const columns = new Set(
        (this.#db.prepare("PRAGMA table_info(rpo_state)").all() as { name: string }[]).map(
          (col) => col.name,
        ),
      );
      if (!columns.has("write_seq")) {
        this.#db.exec("ALTER TABLE rpo_state ADD COLUMN write_seq INTEGER NOT NULL DEFAULT 0");
      }
      if (!columns.has("last_confirmed_write_seq")) {
        this.#db.exec(
          "ALTER TABLE rpo_state ADD COLUMN last_confirmed_write_seq INTEGER NOT NULL DEFAULT 0",
        );
      }
    });
  }

  static open(filePath: string, options?: Omit<SqliteRpoGuardOptions, "ownsDb">): SqliteRpoGuard {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(filePath);
    try {
      db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=0");
      return new SqliteRpoGuard(db, { ...options, ownsDb: true });
    } catch (error) {
      db.close();
      throw error;
    }
  }

  get maxLagMs(): number {
    return this.#maxLagMs;
  }

  close(): void {
    if (this.#ownsDb && this.#db.isOpen) this.#db.close();
  }

  #tx<T>(fn: () => T): T {
    if (this.#db.isTransaction) return fn();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.#db.exec("COMMIT");
      return value;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #load(uid: string): RpoRow | null {
    const row = this.#db.prepare("SELECT * FROM rpo_state WHERE uid = ?").get(uid) as
      | RpoRow
      | undefined;
    if (!row) return null;
    validRow(uid, row);
    return row;
  }

  #save(row: RpoRow): void {
    this.#db
      .prepare(
        "INSERT INTO rpo_state(" +
          "uid, last_confirmed_backup_at, oldest_unbacked_write_at, last_write_at, last_backup_sha256, write_seq, last_confirmed_write_seq" +
          ") VALUES(?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(uid) DO UPDATE SET " +
          "last_confirmed_backup_at = excluded.last_confirmed_backup_at," +
          "oldest_unbacked_write_at = excluded.oldest_unbacked_write_at," +
          "last_write_at = excluded.last_write_at," +
          "last_backup_sha256 = excluded.last_backup_sha256," +
          "write_seq = excluded.write_seq," +
          "last_confirmed_write_seq = excluded.last_confirmed_write_seq",
      )
      .run(
        row.uid,
        row.last_confirmed_backup_at,
        row.oldest_unbacked_write_at,
        row.last_write_at,
        row.last_backup_sha256,
        row.write_seq,
        row.last_confirmed_write_seq,
      );
  }

  #evaluate(uid: string, row: RpoRow | null, now: number): SqliteRpoStatus {
    if (!row) {
      return {
        uid,
        maxLagMs: this.#maxLagMs,
        lastConfirmedBackupAt: null,
        oldestUnbackedWriteAt: null,
        lastWriteAt: null,
        lastBackupSha256: null,
        writeSeq: 0,
        lastConfirmedWriteSeq: 0,
        lagMs: 0,
        writesBlocked: false,
      };
    }
    // Fail-closed whenever the clock moves backwards relative to any persisted
    // watermark (even when oldest_unbacked_write_at is null / clean state).
    const clockRollback =
      (row.oldest_unbacked_write_at !== null && now < row.oldest_unbacked_write_at) ||
      (row.last_write_at !== null && now < row.last_write_at) ||
      (row.last_confirmed_backup_at !== null && now < row.last_confirmed_backup_at);
    if (clockRollback) {
      return {
        uid,
        maxLagMs: this.#maxLagMs,
        lastConfirmedBackupAt: row.last_confirmed_backup_at,
        oldestUnbackedWriteAt: row.oldest_unbacked_write_at,
        lastWriteAt: row.last_write_at,
        lastBackupSha256: row.last_backup_sha256,
        writeSeq: row.write_seq,
        lastConfirmedWriteSeq: row.last_confirmed_write_seq,
        lagMs: this.#maxLagMs + 1,
        writesBlocked: true,
      };
    }
    if (row.oldest_unbacked_write_at === null) {
      return {
        uid,
        maxLagMs: this.#maxLagMs,
        lastConfirmedBackupAt: row.last_confirmed_backup_at,
        oldestUnbackedWriteAt: null,
        lastWriteAt: row.last_write_at,
        lastBackupSha256: row.last_backup_sha256,
        writeSeq: row.write_seq,
        lastConfirmedWriteSeq: row.last_confirmed_write_seq,
        lagMs: 0,
        writesBlocked: false,
      };
    }
    const lagMs = now - row.oldest_unbacked_write_at;
    return {
      uid,
      maxLagMs: this.#maxLagMs,
      lastConfirmedBackupAt: row.last_confirmed_backup_at,
      oldestUnbackedWriteAt: row.oldest_unbacked_write_at,
      lastWriteAt: row.last_write_at,
      lastBackupSha256: row.last_backup_sha256,
      writeSeq: row.write_seq,
      lastConfirmedWriteSeq: row.last_confirmed_write_seq,
      lagMs,
      writesBlocked: lagMs > this.#maxLagMs,
    };
  }

  status(uid: string, at?: number): SqliteRpoStatus {
    if (!identifier(uid)) throw new TypeError("Invalid SQLite RPO UID");
    const now = checkedTime(at ?? this.#now());
    const row = this.#load(uid);
    return this.#evaluate(uid, row, now);
  }

  /** Fail-closed write gate: throws backend_unavailable when unbacked write lag exceeds maxLagMs. */
  assertWritable(uid: string, at?: number): void {
    const current = this.status(uid, at);
    if (current.writesBlocked) {
      throw unavailable(
        `SQLite RPO backup lag (${current.lagMs}ms) exceeds maxLagMs (${current.maxLagMs}ms); writes paused`,
      );
    }
  }

  /** Record a committed write for uid. Call only after SQLite COMMIT succeeds. */
  recordWrite(uid: string, at?: number): SqliteRpoStatus {
    if (!identifier(uid)) throw new TypeError("Invalid SQLite RPO UID");
    const now = checkedTime(at ?? this.#now());
    return this.#tx(() => {
      const existing = this.#load(uid);
      const row: RpoRow = existing
        ? { ...existing }
        : {
            uid,
            last_confirmed_backup_at: null,
            oldest_unbacked_write_at: null,
            last_write_at: null,
            last_backup_sha256: null,
            write_seq: 0,
            last_confirmed_write_seq: 0,
          };
      if (row.write_seq >= Number.MAX_SAFE_INTEGER)
        throw unavailable("SQLite RPO write sequence exhausted");
      row.write_seq += 1;
      // Never move oldest_unbacked_write_at backwards on clock skew.
      if (row.oldest_unbacked_write_at === null) {
        row.oldest_unbacked_write_at = now;
      }
      row.last_write_at = row.last_write_at === null ? now : Math.max(row.last_write_at, now);
      this.#save(row);
      return this.#evaluate(uid, row, now);
    });
  }

  /**
   * Advance lastConfirmedBackupAt once a durable off-host backup is confirmed.
   * Immediately unblocks writes when all committed writes are provably covered.
   */
  confirmBackup(uid: string, options?: ConfirmBackupOptions): SqliteRpoStatus {
    if (!identifier(uid)) throw new TypeError("Invalid SQLite RPO UID");
    const now = checkedTime(this.#now());
    const backupAt = checkedTime(options?.backupAt ?? now);
    if (
      options?.sha256 !== undefined &&
      (typeof options.sha256 !== "string" || !SHA256_RE.test(options.sha256))
    )
      throw new TypeError("Invalid SQLite backup SHA-256");
    if (options?.coveredWriteSeq !== undefined && !validSeq(options.coveredWriteSeq))
      throw new RangeError("Invalid SQLite backup coveredWriteSeq");

    return this.#tx(() => {
      const existing = this.#load(uid);
      const row: RpoRow = existing
        ? { ...existing }
        : {
            uid,
            last_confirmed_backup_at: null,
            oldest_unbacked_write_at: null,
            last_write_at: null,
            last_backup_sha256: null,
            write_seq: 0,
            last_confirmed_write_seq: 0,
          };

      if (options?.coveredWriteSeq !== undefined) {
        const coveredSeq = options.coveredWriteSeq;
        if (coveredSeq > row.write_seq)
          throw new RangeError("SQLite backup coveredWriteSeq exceeds current writeSeq");
        // Ignore stale replay that advances neither backup timestamp nor write sequence.
        const stale =
          row.last_confirmed_backup_at !== null &&
          backupAt <= row.last_confirmed_backup_at &&
          coveredSeq <= row.last_confirmed_write_seq;
        if (stale) return this.#evaluate(uid, row, now);

        const advances =
          row.last_confirmed_backup_at === null ||
          backupAt > row.last_confirmed_backup_at ||
          coveredSeq > row.last_confirmed_write_seq;
        if (row.last_confirmed_backup_at === null || backupAt > row.last_confirmed_backup_at) {
          row.last_confirmed_backup_at = backupAt;
        }
        if (coveredSeq > row.last_confirmed_write_seq) {
          row.last_confirmed_write_seq = coveredSeq;
        }
        if (advances && options.sha256 !== undefined) {
          row.last_backup_sha256 = options.sha256;
        }
        if (row.oldest_unbacked_write_at !== null) {
          if (row.last_confirmed_write_seq >= row.write_seq) {
            row.oldest_unbacked_write_at = null;
          } else if (backupAt >= row.oldest_unbacked_write_at && row.last_write_at !== null) {
            // Unbacked writes exist after coveredSeq; conservatively preserve
            // at least backupAt (or backupAt + 1 when last_write_at > backupAt).
            row.oldest_unbacked_write_at =
              row.last_write_at > backupAt
                ? Math.min(row.last_write_at, backupAt + 1)
                : Math.min(row.last_write_at, backupAt);
          }
        }
      } else {
        // External timestamp-only confirmation: ignore stale replays (<= lastConfirmedBackupAt)
        // and require strict backupAt > lastWriteAt to clear same-millisecond writes safely.
        if (row.last_confirmed_backup_at !== null && backupAt <= row.last_confirmed_backup_at) {
          return this.#evaluate(uid, row, now);
        }
        row.last_confirmed_backup_at = backupAt;
        if (options?.sha256 !== undefined) row.last_backup_sha256 = options.sha256;
        if (row.oldest_unbacked_write_at !== null) {
          if (row.last_write_at === null || backupAt > row.last_write_at) {
            row.oldest_unbacked_write_at = null;
            row.last_confirmed_write_seq = row.write_seq;
          } else if (backupAt >= row.oldest_unbacked_write_at) {
            row.oldest_unbacked_write_at =
              row.last_write_at > backupAt
                ? Math.min(row.last_write_at, backupAt + 1)
                : Math.min(row.last_write_at, backupAt);
          }
        }
      }

      this.#save(row);
      // Do not mask clock rollback with Math.max(now, backupAt).
      return this.#evaluate(uid, row, now);
    });
  }

  /** Remove persisted RPO state when a database is permanently deleted. */
  remove(uid: string): void {
    if (!identifier(uid)) throw new TypeError("Invalid SQLite RPO UID");
    this.#tx(() => {
      this.#db.prepare("DELETE FROM rpo_state WHERE uid = ?").run(uid);
    });
  }
}
