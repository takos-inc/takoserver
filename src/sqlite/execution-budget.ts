import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SqliteOperationKind } from "./native.ts";

// A sample describes execution up to validation, not a commit or billable use.
// In particular a callback is not a row, an exact instruction count or CPU time.
export type SqliteExecutionSample = Readonly<{
  kind: SqliteOperationKind;
  /** Finished SQL statements, including those the outer transaction later rolls back. */
  completedStatements: number;
  progressCalls: number;
  cpuMicros: number;
  wallMicros: number;
  stop: "progress" | "cpu" | "wall" | null;
}>;

export type SqliteExecutionPolicy = Readonly<{
  /** Operator-installed immutable Linux extension, outside any database directory. */
  library: string;
  sha256: string;
  maxProgressCalls: number;
  /** Thread CPU and monotonic time inside the SQL body. Lock acquisition,
   * ledger and meter updates, COMMIT and fsync are outside these limits. */
  maxCpuMs: number;
  maxWallMs: number;
  observe?: (sample: SqliteExecutionSample) => void;
}>;

export function captureExecutionPolicy(
  input?: SqliteExecutionPolicy,
): SqliteExecutionPolicy | undefined {
  if (input === undefined) return;
  const { library, sha256, maxProgressCalls, maxCpuMs, maxWallMs, observe } = input;
  if (
    typeof library !== "string" ||
    !isAbsolute(library) ||
    library.includes("\0") ||
    typeof sha256 !== "string" ||
    !/^[0-9a-f]{64}$/u.test(sha256) ||
    ![maxProgressCalls, maxCpuMs, maxWallMs].every(
      (n) => Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647,
    ) ||
    (observe !== undefined && typeof observe !== "function")
  )
    throw new TypeError("Invalid SQLite execution policy");
  return Object.freeze({ library, sha256, maxProgressCalls, maxCpuMs, maxWallMs, observe });
}

const unavailable = () =>
  Object.assign(new Error("SQLite execution budget unavailable"), { name: "backend_unavailable" });

// The optional library is private operator code. The path and digest never come
// from a Form or a Worker. Verify and load the same open file, then turn loading
// off before preparing any application statement. No fallback on load failure.
export function openSqliteConnection(path: string, policy?: SqliteExecutionPolicy): DatabaseSync {
  if (!policy) return new DatabaseSync(path);
  let db: DatabaseSync | undefined;
  let fd: number | undefined;
  try {
    if (process.platform !== "linux") throw unavailable();
    fd = openSync(policy.library, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const file = fstatSync(fd);
    if (
      !file.isFile() ||
      file.size === 0 ||
      file.size > 4_194_304 ||
      (file.mode & 0o022) !== 0 ||
      createHash("sha256").update(readFileSync(fd)).digest("hex") !== policy.sha256
    )
      throw unavailable();
    db = new DatabaseSync(path, { allowExtension: true });
    db.loadExtension(`/proc/self/fd/${fd}`);
    db.enableLoadExtension(false);
    return db;
  } catch {
    db?.close();
    throw unavailable();
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const control = "_takos_execution_budget";
const stops = [null, "progress", "cpu", "wall"] as const;

// Reuse one native handler per connection. Budget a whole transaction or
// migration file so splitting a request into statements does not reset it.
export class SqliteExecution {
  readonly #db: DatabaseSync;
  readonly #policy: SqliteExecutionPolicy;
  #hostCommand = false;
  #broken = false;
  #statements = 0;

  constructor(db: DatabaseSync, policy: SqliteExecutionPolicy) {
    this.#db = db;
    this.#policy = policy;
  }

  denies(fn: string | null, source: string | null): boolean {
    return fn?.toLowerCase() === control && (!this.#hostCommand || source !== null);
  }

  #command(progress: number, cpu: number, wall: number): unknown {
    if (this.#broken) throw unavailable();
    this.#hostCommand = true;
    try {
      const value = this.#db
        .prepare(`SELECT ${control}(?, ?, ?) AS result`)
        .get(BigInt(progress), BigInt(cpu), BigInt(wall))?.result;
      return value;
    } catch {
      this.#broken = true;
      throw unavailable();
    } finally {
      this.#hostCommand = false;
    }
  }

  run<T>(kind: SqliteOperationKind, body: () => T): T {
    const limits = this.#policy;
    this.#statements = 0;
    if (this.#command(limits.maxProgressCalls, limits.maxCpuMs, limits.maxWallMs) !== 1)
      throw unavailable();
    try {
      const result = body();
      if (kind === "query" || kind === "execute") this.#statements = 1;
      return result;
    } finally {
      this.#finish(kind);
    }
  }

  checkpoint(): void {
    // SQLite estimates VM progress per statement. Bound aggregate CPU and
    // wall time even for files containing many very short statements.
    if (++this.#statements % 16 === 0 && this.#command(-1, 0, 0) !== 0) throw unavailable();
  }

  #finish(kind: SqliteOperationKind): void {
    const result = this.#command(0, 0, 0);
    this.#broken = true;
    if (typeof result !== "string") throw unavailable();
    let row: unknown;
    try {
      row = JSON.parse(result);
    } catch {
      throw unavailable();
    }
    if (
      !Array.isArray(row) ||
      row.length !== 4 ||
      !row.every((n) => Number.isSafeInteger(n) && n >= 0)
    )
      throw unavailable();
    const [reason, progressCalls, cpuMicros, wallMicros] = row;
    const stop = stops[reason];
    if (stop === undefined) throw unavailable();
    this.#broken = false;
    const observe = this.#policy.observe;
    if (observe) {
      const sample = Object.freeze({
        kind,
        completedStatements: this.#statements,
        progressCalls,
        cpuMicros,
        wallMicros,
        stop,
      });
      queueMicrotask(() => {
        try {
          void Promise.resolve(observe(sample)).catch(() => {});
        } catch {
          /* Diagnostic only. */
        }
      });
    }
    if (stop)
      throw Object.assign(new Error("SQLite execution limit exceeded"), { name: "sql_error" });
  }
}
