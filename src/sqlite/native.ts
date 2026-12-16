import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { backup, constants, DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import {
  type CapturedStatement,
  captureStatement,
  captureTransaction,
  type EdgeSqlValue,
  type Statement,
  size,
  utf8,
} from "./input.ts";
import { ValidatedMigrationSet } from "./migration-set.ts";
import {
  captureExecutionPolicy,
  openSqliteConnection,
  SqliteExecution,
  type SqliteExecutionPolicy,
} from "./execution-budget.ts";
import { advanceWriteMarker, readWriteMarker, WRITE_MARKER } from "./write-marker.ts";
import { serializedSqlResultBytes, serializedTransactionBytes } from "./result-size.ts";

export type { SqliteExecutionPolicy, SqliteExecutionSample } from "./execution-budget.ts";
export type { EdgeSqlBlobValue, EdgeSqlValue, Statement } from "./input.ts";
export type Row = Record<string, EdgeSqlValue>;
export type SqlResult = { rows: Row[]; rowsWritten: number };
const error = (name: string, message: string) => Object.assign(new Error(message), { name });

// prepare() silently ignores text after the first SQL statement. Parse boundaries
// and placeholder tokens; SQLite itself remains the authoritative SQL parser.
function inspect(sql: string): number {
  let i = 0,
    statements = 0,
    content = false,
    count = 0;
  let style = "";
  const used = new Set<number>();
  while (i < sql.length) {
    const c = sql[i],
      n = sql[i + 1];
    if (/\s/.test(c ?? "")) {
      i++;
      continue;
    }
    if (c === "-" && n === "-") {
      i += 2;
      while (i < sql.length && sql[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && n === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end < 0) throw error("sql_error", "unterminated comment");
      i = end + 2;
      continue;
    }
    if (c === ";") {
      if (content) {
        statements++;
        content = false;
      }
      i++;
      continue;
    }
    if (statements) throw error("sql_error", "multiple statements");
    content = true;
    if (c === "'" || c === '"' || c === "`" || c === "[") {
      const close = c === "[" ? "]" : c;
      i++;
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === close) {
          if (c !== "[" && sql[i + 1] === close) {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) throw error("sql_error", "unterminated quote");
      continue;
    }
    if (c === ":" || c === "@" || c === "$") throw error("sql_error", "named placeholder");
    if (c === "?") {
      i++;
      const start = i;
      while (/[0-9]/.test(sql[i] ?? "")) i++;
      const numbered = i > start;
      if (style && style !== (numbered ? "numbered" : "bare"))
        throw error("sql_error", "mixed placeholders");
      style = numbered ? "numbered" : "bare";
      if (numbered) {
        const number = Number(sql.slice(start, i));
        if (!Number.isSafeInteger(number) || number < 1 || number > 100)
          throw error("sql_error", "invalid placeholder");
        used.add(number);
        count = Math.max(count, number);
      } else count++;
      continue;
    }
    i++;
  }
  if (content) statements++;
  if (statements !== 1 || (style === "numbered" && used.size !== count))
    throw error("sql_error", "statement or placeholder gap");
  return count;
}

function initialKeyword(sql: string): string {
  let i = 0;
  while (i < sql.length) {
    if (/\s/.test(sql[i] ?? "")) {
      i++;
      continue;
    }
    if (sql.slice(i, i + 2) === "--") {
      i += 2;
      while (i < sql.length && sql[i] !== "\n") i++;
      continue;
    }
    if (sql.slice(i, i + 2) === "/*") {
      const end = sql.indexOf("*/", i + 2);
      if (end < 0) throw error("sql_error", "unterminated comment");
      i = end + 2;
      continue;
    }
    break;
  }
  return /^[A-Za-z]+/.exec(sql.slice(i))?.[0]?.toUpperCase() ?? "";
}

// Only skip separators between statements. SQLite parses the statement itself,
// including quoted semicolons, comments, and complete CREATE TRIGGER bodies.
function statementStart(sql: string, offset: number): number {
  let i = offset;
  while (i < sql.length) {
    if (/[\t\n\f\r ;\uFEFF]/.test(sql[i] ?? "")) i++;
    else if (sql.startsWith("--", i)) {
      const end = sql.indexOf("\n", i + 2);
      if (end === -1) return sql.length;
      i = end + 1;
    } else if (sql.startsWith("/*", i)) {
      const end = sql.indexOf("*/", i + 2);
      if (end === -1) return sql.length;
      i = end + 2;
    } else break;
  }
  return i;
}

const deferAssignment =
  /^PRAGMA[\t\n\v\f\r ]+defer_foreign_keys[\t\n\v\f\r ]*=[\t\n\v\f\r ]*(?:ON|OFF|TRUE|FALSE|1|0)[\t\n\v\f\r ]*(?:;|$)/i;

function value(v: unknown): EdgeSqlValue {
  if (v === null) return null;
  if (typeof v === "bigint") {
    if (v > BigInt(Number.MAX_SAFE_INTEGER) || v < -BigInt(Number.MAX_SAFE_INTEGER))
      throw error("numeric_out_of_range", "numeric result out of range");
    return Number(v);
  }
  if (typeof v === "number") {
    if (!Number.isFinite(v) || Math.abs(v) > Number.MAX_SAFE_INTEGER)
      throw error("numeric_out_of_range", "numeric result out of range");
    return Object.is(v, -0) ? 0 : v;
  }
  if (typeof v === "string") {
    if (!utf8(v) || size(v) > 1_000_000) throw error("sql_error", "invalid text result");
    return v;
  }
  if (v instanceof Uint8Array) {
    if (v.length > 1_000_000) throw error("sql_error", "blob result too large");
    return { encoding: "base64", data: Buffer.from(v).toString("base64") };
  }
  throw error("sql_error", "unsupported result");
}

// SQLite primary result codes for backend permission, capacity, storage,
// database-file, or protocol failures rather than caller SQL.
const backendSqliteErrors = new Set([
  3, // SQLITE_PERM
  7, // SQLITE_NOMEM
  8, // SQLITE_READONLY
  10, // SQLITE_IOERR
  11, // SQLITE_CORRUPT
  13, // SQLITE_FULL
  14, // SQLITE_CANTOPEN
  15, // SQLITE_PROTOCOL
  26, // SQLITE_NOTADB
]);

function mapped(e: unknown): Error {
  if (
    e instanceof Error &&
    ["sql_error", "numeric_out_of_range", "busy", "backend_unavailable"].includes(e.name)
  )
    return e;
  if (e instanceof Error) {
    const native = e as Error & { code?: unknown; errcode?: unknown };
    if (
      native.code === "ERR_SQLITE_ERROR" &&
      typeof native.errcode === "number" &&
      Number.isSafeInteger(native.errcode) &&
      native.errcode >= 0
    ) {
      const primaryCode = native.errcode & 0xff;
      if (primaryCode === 5 || primaryCode === 6) return error("busy", e.message);
      if (backendSqliteErrors.has(primaryCode)) return error("backend_unavailable", e.message);
    }
  }
  return error("sql_error", e instanceof Error ? e.message : String(e));
}

const forbidden = new Set([
  constants.SQLITE_CREATE_INDEX,
  constants.SQLITE_CREATE_TABLE,
  constants.SQLITE_CREATE_TEMP_INDEX,
  constants.SQLITE_CREATE_TEMP_TABLE,
  constants.SQLITE_CREATE_TEMP_TRIGGER,
  constants.SQLITE_CREATE_TEMP_VIEW,
  constants.SQLITE_CREATE_TRIGGER,
  constants.SQLITE_CREATE_VIEW,
  constants.SQLITE_DROP_INDEX,
  constants.SQLITE_DROP_TABLE,
  constants.SQLITE_DROP_TEMP_INDEX,
  constants.SQLITE_DROP_TEMP_TABLE,
  constants.SQLITE_DROP_TEMP_TRIGGER,
  constants.SQLITE_DROP_TEMP_VIEW,
  constants.SQLITE_DROP_TRIGGER,
  constants.SQLITE_DROP_VIEW,
  constants.SQLITE_PRAGMA,
  constants.SQLITE_ATTACH,
  constants.SQLITE_DETACH,
  constants.SQLITE_ALTER_TABLE,
  constants.SQLITE_REINDEX,
  constants.SQLITE_ANALYZE,
  constants.SQLITE_CREATE_VTABLE,
  constants.SQLITE_DROP_VTABLE,
  constants.SQLITE_SAVEPOINT,
  constants.SQLITE_TRANSACTION,
]);
const system = new Set([
  "sqlite_master",
  "sqlite_schema",
  "sqlite_temp_master",
  "sqlite_temp_schema",
  "_takos_migrations",
  WRITE_MARKER,
]);
const migrationReadPragmas = new Set([
  "table_info",
  "foreign_key_list",
  "index_list",
  "index_info",
]);

export type SqliteOperationKind = "query" | "execute" | "transaction" | "migration";
export type SqliteOperationMetrics = Readonly<{
  kind: SqliteOperationKind;
  /**
   * Returned/yielded output rows for this operation.
   * `node:sqlite` does not expose a scanned/read-row counter. Output rows may
   * exceed or fall below scanned rows, so this is never billable as rows-read.
   */
  outputRows: number;
  rowsWritten: number;
  storageBytes?: number;
}>;
export type SqliteMeterObserver = {
  beforeCommit?: (kind: SqliteOperationKind, projectedStorageBytes?: number) => void;
  /** Persist the matching intent outside the user transaction before allowing COMMIT. */
  prepareWrite?: (
    previous: string | null,
    eventId: string,
    metrics: SqliteOperationMetrics,
  ) => void;
  record: (metrics: SqliteOperationMetrics) => void;
  onAbort?: () => void;
};
export type SqliteWriteGuard = {
  isWritable?: () => boolean;
  assertWritable: () => void;
  recordWrite?: () => void;
  onAbort?: () => void;
};
export type NativeSqliteOptions = {
  busyTimeoutMs?: number;
  maxPageCount?: number;
  executionBudget?: SqliteExecutionPolicy;
  meter?: SqliteMeterObserver;
  writeGuard?: SqliteWriteGuard;
};
export type StreamingSnapshotOptions = {
  maxBytes?: number;
  chunkBytes?: number;
  overwrite?: boolean;
};
export type OnlineBackupOptions = StreamingSnapshotOptions & {
  pagesPerStep?: number;
  onProgress?: (progress: { totalPages: number; remainingPages: number }) => void;
};
export type SnapshotFileSource = Readonly<{ filePath: string }>;
export type SnapshotFileReceipt = Readonly<{
  path: string;
  sha256: string;
  byteSize: number;
}>;
export type OnlineBackupReceipt = Readonly<{
  path: string;
  sha256: string;
  byteSize: number;
  pages: number;
}>;
export const IN_MEMORY_SNAPSHOT_MAX_BYTES = 64 * 1024 * 1024;
export const DEFAULT_STREAMING_SNAPSHOT_MAX_BYTES = 256 * 1024 * 1024;
const DEFAULT_STREAM_CHUNK_BYTES = 64 * 1024;
const MIN_STREAM_CHUNK_BYTES = 1024;
const MAX_STREAM_CHUNK_BYTES = 16 * 1024 * 1024;
const DEFAULT_BACKUP_PAGES_PER_STEP = 100;
const SHA256_RE = /^[a-f0-9]{64}$/;
const SQLITE_HEADER = "SQLite format 3\0";
// Keep default synchronous busy_timeout at 0ms so DatabaseSync never freezes the
// JS event loop via blocking C usleep; callers may opt into a bounded timeout.
const DEFAULT_BUSY_TIMEOUT_MS = 0;
const MAX_BUSY_TIMEOUT_MS = 60_000;
// 256 MiB at SQLite's default 4096-byte page size.
const DEFAULT_MAX_PAGE_COUNT = 65_536;
const MAX_PAGE_COUNT_LIMIT = 2_147_483_646;
const MAX_ALLOCATED_BLOB_BYTES = 1_000_000;
// 16 MiB accommodates multi-column 1 MB rows and 16 MiB migration files while
// bounding runaway string/blob allocations far below SQLite's 1 GiB default.
const SQLITE_VALUE_LENGTH_LIMIT = 16_777_216;

function coerceSqliteInt(input: unknown): number {
  if (input === null || input === undefined) return 0;
  if (typeof input === "number") {
    if (Number.isNaN(input) || input <= 0) return 0;
    if (input > MAX_ALLOCATED_BLOB_BYTES) return MAX_ALLOCATED_BLOB_BYTES + 1;
    return Math.trunc(input);
  }
  if (typeof input === "bigint") {
    if (input <= 0n) return 0;
    if (input > BigInt(MAX_ALLOCATED_BLOB_BYTES)) return MAX_ALLOCATED_BLOB_BYTES + 1;
    return Number(input);
  }
  const text =
    typeof input === "string"
      ? input
      : input instanceof Uint8Array
        ? Buffer.from(input).toString("latin1")
        : "";
  const match = /^[\t\n\v\f\r ]*([+-]?\d+)/.exec(text);
  if (!match?.[1] || match[1].startsWith("-")) return 0;
  const parsed = Number(match[1]);
  if (!Number.isFinite(parsed) || parsed > MAX_ALLOCATED_BLOB_BYTES)
    return MAX_ALLOCATED_BLOB_BYTES + 1;
  return Math.trunc(parsed);
}

function normalizeOptions(options?: NativeSqliteOptions): {
  busyTimeoutMs: number;
  maxPageCount: number;
} {
  const busyTimeoutMs = options?.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
  const maxPageCount = options?.maxPageCount ?? DEFAULT_MAX_PAGE_COUNT;
  if (
    !Number.isSafeInteger(busyTimeoutMs) ||
    busyTimeoutMs < 0 ||
    busyTimeoutMs > MAX_BUSY_TIMEOUT_MS
  )
    throw new RangeError("invalid SQLite busyTimeoutMs");
  if (
    !Number.isSafeInteger(maxPageCount) ||
    maxPageCount < 1 ||
    maxPageCount > MAX_PAGE_COUNT_LIMIT
  )
    throw new RangeError("invalid SQLite maxPageCount");
  return { busyTimeoutMs, maxPageCount };
}

function normalizeStreamingOptions(options?: StreamingSnapshotOptions): {
  maxBytes: number;
  chunkBytes: number;
  overwrite: boolean;
} {
  const maxBytes = options?.maxBytes ?? DEFAULT_STREAMING_SNAPSHOT_MAX_BYTES;
  const chunkBytes = options?.chunkBytes ?? DEFAULT_STREAM_CHUNK_BYTES;
  const overwrite = options?.overwrite ?? false;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw new RangeError("invalid SQLite snapshot maxBytes");
  if (
    !Number.isSafeInteger(chunkBytes) ||
    chunkBytes < MIN_STREAM_CHUNK_BYTES ||
    chunkBytes > MAX_STREAM_CHUNK_BYTES
  )
    throw new RangeError("invalid SQLite snapshot chunkBytes");
  if (typeof overwrite !== "boolean") throw new TypeError("invalid SQLite snapshot overwrite flag");
  return { maxBytes, chunkBytes, overwrite };
}

function assertSnapshotPath(filePath: string): void {
  if (typeof filePath !== "string" || !filePath || filePath.includes("\0") || !utf8(filePath))
    throw new TypeError("invalid SQLite snapshot path");
}

function fsyncPath(filePath: string): void {
  const fd = openSync(filePath, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeAllSync(fd: number, buffer: Buffer, length: number): void {
  let offset = 0;
  while (offset < length) {
    const written = writeSync(fd, buffer, offset, length - offset);
    if (written <= 0) throw error("backend_unavailable", "short write during snapshot copy");
    offset += written;
  }
}

function cleanupSqliteTempFiles(basePath: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    try {
      unlinkSync(`${basePath}${suffix}`);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
}

function invokeGuardCallback<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof Error && e.name === "backend_unavailable") throw e;
    throw error("backend_unavailable", e instanceof Error ? e.message : String(e));
  }
}

/** Derive streaming snapshot byte bound from configured maxPageCount (4 KiB pages). */
export function maxSnapshotBytesForPageCount(maxPageCount?: number): number {
  const pages = maxPageCount ?? DEFAULT_MAX_PAGE_COUNT;
  if (!Number.isSafeInteger(pages) || pages < 1 || pages > MAX_PAGE_COUNT_LIMIT)
    throw new RangeError("invalid SQLite maxPageCount");
  const derived = pages * 4096;
  return Number.isSafeInteger(derived)
    ? Math.max(DEFAULT_STREAMING_SNAPSHOT_MAX_BYTES, derived)
    : Number.MAX_SAFE_INTEGER;
}

function openRegularFileReadOnly(filePath: string, maxBytes: number): { fd: number; size: number } {
  const flags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = openSync(filePath, flags);
  } catch {
    throw new TypeError("invalid SQLite snapshot or digest");
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes)
      throw new TypeError("invalid SQLite snapshot or digest");
    return { fd, size: stat.size };
  } catch (e) {
    closeSync(fd);
    throw e;
  }
}

function scanFileStreaming(
  filePath: string,
  maxBytes: number,
  chunkBytes: number,
): { sha256: string; byteSize: number; header: Buffer } {
  const { fd } = openRegularFileReadOnly(filePath, maxBytes);
  const chunk = Buffer.allocUnsafe(chunkBytes);
  const hash = createHash("sha256");
  const header = Buffer.alloc(16);
  let headerFilled = 0;
  let byteSize = 0;
  try {
    for (;;) {
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      byteSize += read;
      if (byteSize > maxBytes) throw new TypeError("invalid SQLite snapshot or digest");
      if (headerFilled < 16) {
        const take = Math.min(16 - headerFilled, read);
        chunk.copy(header, headerFilled, 0, take);
        headerFilled += take;
      }
      hash.update(read === chunk.length ? chunk : chunk.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  if (byteSize <= 0) throw new TypeError("invalid SQLite snapshot or digest");
  return { sha256: hash.digest("hex"), byteSize, header };
}

function copyFileStreamingAndHash(
  sourcePath: string,
  destinationPath: string,
  maxBytes: number,
  chunkBytes: number,
): { sha256: string; byteSize: number; header: Buffer } {
  const { fd: srcFd } = openRegularFileReadOnly(sourcePath, maxBytes);
  let dstFd: number | null = null;
  const chunk = Buffer.allocUnsafe(chunkBytes);
  const hash = createHash("sha256");
  const header = Buffer.alloc(16);
  let headerFilled = 0;
  let byteSize = 0;
  try {
    dstFd = openSync(destinationPath, "wx", 0o600);
    for (;;) {
      const read = readSync(srcFd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      byteSize += read;
      if (byteSize > maxBytes) throw new TypeError("invalid SQLite snapshot or digest");
      if (headerFilled < 16) {
        const take = Math.min(16 - headerFilled, read);
        chunk.copy(header, headerFilled, 0, take);
        headerFilled += take;
      }
      hash.update(read === chunk.length ? chunk : chunk.subarray(0, read));
      writeAllSync(dstFd, chunk, read);
    }
    if (byteSize <= 0) throw new TypeError("invalid SQLite snapshot or digest");
    fsyncSync(dstFd);
    return { sha256: hash.digest("hex"), byteSize, header };
  } finally {
    closeSync(srcFd);
    if (dstFd !== null) closeSync(dstFd);
  }
}

function inspectSqliteFileInternal(filePath: string): { path: string; hash: string }[] {
  // Opening with ?immutable=1 in readOnly mode avoids WAL/SHM sidecars and
  // validates the file directly from disk without buffering into JS heap.
  const uri = `${pathToFileURL(resolve(filePath)).href}?immutable=1`;
  let probe: DatabaseSync | null = null;
  try {
    probe = new DatabaseSync(uri, { readOnly: true });
    probe.enableDefensive(true);
    const check = probe.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
    if (check.integrity_check !== "ok")
      throw error("backend_unavailable", "SQLite integrity check failed");
    const ledger = probe
      .prepare("SELECT type FROM sqlite_master WHERE name = '_takos_migrations'")
      .get() as { type: string } | undefined;
    if (ledger?.type !== "table") throw error("backend_unavailable", "migration ledger absent");
    const rows = probe
      .prepare("SELECT path, hash FROM _takos_migrations ORDER BY rowid LIMIT 513")
      .all() as { path: string; hash: string }[];
    if (
      rows.length > 512 ||
      rows.some(
        (row) =>
          typeof row.path !== "string" ||
          !row.path ||
          typeof row.hash !== "string" ||
          !SHA256_RE.test(row.hash),
      )
    )
      throw error("backend_unavailable", "invalid migration ledger");
    return rows;
  } catch (e) {
    throw e instanceof Error && e.name === "backend_unavailable"
      ? e
      : error("backend_unavailable", e instanceof Error ? e.message : String(e));
  } finally {
    probe?.close();
  }
}

/** Stream-hash a SQLite file in constant memory without buffering it into JS heap. */
export function hashFileStreaming(
  filePath: string,
  options?: StreamingSnapshotOptions,
): { sha256: string; byteSize: number } {
  assertSnapshotPath(filePath);
  const { maxBytes, chunkBytes } = normalizeStreamingOptions(options);
  const { sha256, byteSize } = scanFileStreaming(filePath, maxBytes, chunkBytes);
  return { sha256, byteSize };
}

export class NativeSqliteDatabase {
  private readonly db: DatabaseSync;
  private readonly file: string;
  private readonly meter: SqliteMeterObserver | undefined;
  private readonly execution: SqliteExecution | undefined;
  private readonly writeGuard: SqliteWriteGuard | undefined;
  private internalTransaction = false;
  private internalLedger = false;
  private maintenance = false;
  private migration = false;
  private migrationDeferSyntax = false;
  private migrationStepping = false;
  private alterTable: string | null = null;
  private topLevelWrite = false;
  private anyWrite = false;
  private constructor(
    db: DatabaseSync,
    file: string,
    options: NativeSqliteOptions | undefined,
    policy: SqliteExecutionPolicy | undefined,
  ) {
    const { busyTimeoutMs, maxPageCount } = normalizeOptions(options);
    this.db = db;
    this.file = file;
    this.execution = policy && new SqliteExecution(db, policy);
    this.meter = options?.meter;
    this.writeGuard = options?.writeGuard;
    db.enableDefensive(true);
    db.limits.length = SQLITE_VALUE_LENGTH_LIMIT;
    db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}`);
    if (!existsSync(`${file}.fence`)) {
      const mode = (
        db.prepare("PRAGMA journal_mode").get() as { journal_mode?: string } | undefined
      )?.journal_mode;
      if (mode?.toLowerCase() !== "wal") db.exec("PRAGMA journal_mode=WAL");
    }
    db.exec(
      `PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA max_page_count=${maxPageCount}`,
    );
    db.function("zeroblob", { deterministic: true }, (input) => {
      const count = coerceSqliteInt(input);
      if (count > MAX_ALLOCATED_BLOB_BYTES)
        throw error("sql_error", "blob allocation limit exceeded");
      return Buffer.alloc(count);
    });
    db.function("randomblob", { deterministic: false }, (input) => {
      const count = coerceSqliteInt(input);
      if (count > MAX_ALLOCATED_BLOB_BYTES)
        throw error("sql_error", "blob allocation limit exceeded");
      return randomBytes(Math.max(1, count));
    });
    db.setAuthorizer((action, arg1, arg2, database, source) => {
      if (action === constants.SQLITE_FUNCTION && this.execution?.denies(arg2, source))
        return constants.SQLITE_DENY;
      if (this.maintenance) return constants.SQLITE_OK;
      if (action === constants.SQLITE_TRANSACTION && this.internalTransaction)
        return constants.SQLITE_OK;
      // An authorized main-schema ALTER may cause SQLite itself to check
      // existing values or rewrite references in the temporary catalog.
      // The authorization is scoped to a single SQLite parser invocation.
      if (this.migration && action === constants.SQLITE_ALTER_TABLE) {
        if (arg1 !== "main" || !arg2 || system.has(arg2.toLowerCase()))
          return constants.SQLITE_DENY;
        this.alterTable = arg2;
        // SQLITE_ALTER_TABLE supplies the schema in arg1. On DROP COLUMN
        // the usual database slot instead contains the affected column.
        return constants.SQLITE_OK;
      }
      if (
        this.alterTable !== null &&
        !source &&
        database === "temp" &&
        arg1 === "sqlite_temp_master" &&
        (action === constants.SQLITE_READ || action === constants.SQLITE_UPDATE)
      )
        return constants.SQLITE_OK;
      if (action === constants.SQLITE_PRAGMA && this.migration) {
        const name = arg1?.toLowerCase();
        if (database && database.toLowerCase() !== "main") return constants.SQLITE_DENY;
        if (
          name &&
          migrationReadPragmas.has(name) &&
          arg2?.toLowerCase() !== "_takos_migrations" &&
          arg2?.toLowerCase() !== WRITE_MARKER
        )
          return constants.SQLITE_OK;
        if (
          name === "quick_check" &&
          !source &&
          database === "main" &&
          this.alterTable !== null &&
          arg2 === this.alterTable
        )
          return constants.SQLITE_OK;
        // FTS5 checks the main DB version while stepping INSERT ... 'rebuild'.
        // Direct PRAGMA runs at prepare time. The table-valued form is denied
        // separately below, including in a SELECT that would return no rows.
        if (
          name === "data_version" &&
          this.migrationStepping &&
          database === "main" &&
          !source &&
          arg2 === null
        )
          return constants.SQLITE_OK;
        if (name === "defer_foreign_keys" && this.migrationDeferSyntax) return constants.SQLITE_OK;
        return constants.SQLITE_DENY;
      }
      // FTS5 itself reads data_version. A top-level PRAGMA is rejected below
      // before prepare; this authorizer exception serves only virtual-table internals.
      if (
        !this.migration &&
        action === constants.SQLITE_PRAGMA &&
        arg1?.toLowerCase() === "data_version"
      )
        return constants.SQLITE_OK;
      if (this.internalLedger && arg1 === "_takos_migrations") return constants.SQLITE_OK;
      if (
        (database && database !== "main") ||
        (forbidden.has(action) &&
          !(
            this.migration &&
            action !== constants.SQLITE_TRANSACTION &&
            action !== constants.SQLITE_SAVEPOINT &&
            action !== constants.SQLITE_ATTACH &&
            action !== constants.SQLITE_DETACH &&
            action !== constants.SQLITE_PRAGMA
          ))
      )
        return constants.SQLITE_DENY;
      if (
        arg1 &&
        (this.migration
          ? [
              "_takos_migrations",
              WRITE_MARKER,
              "sqlite_temp_master",
              "sqlite_temp_schema",
              "pragma_data_version",
            ].includes(arg1.toLowerCase())
          : system.has(arg1.toLowerCase()) || arg1.toLowerCase().startsWith("pragma_"))
      )
        return constants.SQLITE_DENY;
      if (arg2 && system.has(arg2.toLowerCase())) return constants.SQLITE_DENY;
      if (action === constants.SQLITE_FUNCTION && arg2?.toLowerCase() === "load_extension")
        return constants.SQLITE_DENY;
      if (
        [constants.SQLITE_INSERT, constants.SQLITE_UPDATE, constants.SQLITE_DELETE].includes(action)
      ) {
        this.anyWrite = true;
        if (!source) this.topLevelWrite = true;
      }
      return constants.SQLITE_OK;
    });
  }

  static path(root: string, uid: string): string {
    if (typeof uid !== "string" || !uid || !utf8(uid)) throw new TypeError("invalid UID");
    return join(root, `${createHash("sha256").update(uid).digest("hex")}.sqlite`);
  }
  static create(root: string, uid: string, options?: NativeSqliteOptions): NativeSqliteDatabase {
    normalizeOptions(options);
    const policy = captureExecutionPolicy(options?.executionBudget);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const path = NativeSqliteDatabase.path(root, uid);
    if (existsSync(`${path}.fence`))
      throw error("backend_unavailable", "database placement is fenced");
    let descriptor: number;
    try {
      descriptor = openSync(path, "wx", 0o600);
    } catch {
      throw error("backend_unavailable", "database exists or cannot be created");
    }
    let db: DatabaseSync;
    try {
      db = openSqliteConnection(path, policy);
    } catch (e) {
      // A missing or rejected operator extension must not strand a new UID.
      // Only remove the untouched, exclusively created placeholder.
      const created = fstatSync(descriptor);
      const current = lstatSync(path, { throwIfNoEntry: false });
      if (
        current &&
        created.dev === current.dev &&
        created.ino === current.ino &&
        current.size === 0
      )
        unlinkSync(path);
      throw e;
    } finally {
      closeSync(descriptor);
    }
    try {
      db.exec("CREATE TABLE _takos_migrations(path TEXT PRIMARY KEY, hash TEXT NOT NULL)");
      return new NativeSqliteDatabase(db, path, options, policy);
    } catch (e) {
      db.close();
      throw e;
    }
  }
  static open(root: string, uid: string, options?: NativeSqliteOptions): NativeSqliteDatabase {
    normalizeOptions(options);
    const path = NativeSqliteDatabase.path(root, uid);
    if (!existsSync(path)) throw error("backend_unavailable", "database absent");
    const policy = captureExecutionPolicy(options?.executionBudget);
    const db = openSqliteConnection(path, policy);
    try {
      return new NativeSqliteDatabase(db, path, options, policy);
    } catch (error) {
      db.close();
      throw error;
    }
  }
  close(): void {
    this.db.close();
  }

  /** Current persistent SQLite storage footprint in bytes (page_count * page_size). */
  storageBytes(): number {
    this.maintenance = true;
    try {
      const pageCount = (this.db.prepare("PRAGMA page_count").get() as { page_count: number })
        .page_count;
      const pageSize = (this.db.prepare("PRAGMA page_size").get() as { page_size: number })
        .page_size;
      return pageCount * pageSize;
    } finally {
      this.maintenance = false;
    }
  }

  private totalChanges(): number {
    return (this.db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
  }

  // A newly provisioned image only. The target separately records whether a
  // binding was ever issued; this check catches direct local file changes.
  pristineForRecovery(): boolean {
    this.maintenance = true;
    try {
      const objects = this.db
        .prepare("SELECT name, type FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'")
        .all() as { name: string; type: string }[];
      if (
        objects.length !== 1 ||
        objects[0]?.name !== "_takos_migrations" ||
        objects[0].type !== "table"
      )
        return false;
      const row = this.db.prepare("SELECT count(*) AS n FROM _takos_migrations").get() as {
        n: number;
      };
      return row.n === 0;
    } finally {
      this.maintenance = false;
    }
  }

  // A durable marker is checked after obtaining SQLite's writer lock. This
  // closes the check/lock race with another connection during handoff.
  private checkFence(): void {
    if (existsSync(`${this.file}.fence`))
      throw error("backend_unavailable", "database placement is fenced");
  }

  fenceForRelocation(destination: string, generation: number): void {
    if (!Number.isSafeInteger(generation) || generation < 1 || !destination)
      throw new TypeError("invalid placement generation");
    const marker = `${this.file}.fence`;
    const intent = JSON.stringify({ destination, generation });
    this.internalTransaction = true;
    try {
      this.db.exec("BEGIN EXCLUSIVE");
    } finally {
      this.internalTransaction = false;
    }
    try {
      if (existsSync(marker)) {
        if (readFileSync(marker, "utf8") !== intent)
          throw error("backend_unavailable", "conflicting relocation intent");
      } else {
        writeFileSync(marker, intent, { flag: "wx", mode: 0o600 });
        const fd = openSync(marker, "r");
        try {
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        const dir = openSync(dirname(this.file), "r");
        try {
          fsyncSync(dir);
        } finally {
          closeSync(dir);
        }
      }
      this.tx("COMMIT");
    } catch (e) {
      if (this.db.isTransaction) this.tx("ROLLBACK");
      throw e;
    }
  }

  // A bounded, point-in-time SQLite image for operator-controlled exit/backup.
  // This is intentionally not exposed to the Worker binding.
  exportSnapshot(): { bytes: Uint8Array; sha256: string } {
    this.maintenance = true;
    const temporary = `${this.file}.${randomUUID()}.backup`;
    let bytes: Uint8Array;
    try {
      // SQLite itself reads a consistent snapshot, including committed WAL
      // frames. Copying the main file or serialize() is not a backup protocol.
      this.db.exec(`VACUUM INTO '${temporary.replaceAll("'", "''")}'`);
      const stat = lstatSync(temporary, { throwIfNoEntry: false });
      if (!stat || stat.size > IN_MEMORY_SNAPSHOT_MAX_BYTES)
        throw error("backend_unavailable", "snapshot exceeds initial in-memory export bound");
      bytes = readFileSync(temporary);
    } finally {
      this.maintenance = false;
      if (existsSync(temporary)) unlinkSync(temporary);
    }
    if (bytes.length > IN_MEMORY_SNAPSHOT_MAX_BYTES)
      throw error("backend_unavailable", "snapshot exceeds initial in-memory export bound");
    const copy = Uint8Array.from(bytes);
    return { bytes: copy, sha256: createHash("sha256").update(copy).digest("hex") };
  }

  /**
   * File-to-file streaming snapshot export using VACUUM INTO + chunked SHA-256.
   * Staged inside a 0o700 private directory and chmodded to 0o600 before publish.
   */
  exportSnapshotToFile(
    destinationPath: string,
    options?: StreamingSnapshotOptions,
  ): SnapshotFileReceipt {
    assertSnapshotPath(destinationPath);
    const { maxBytes, chunkBytes, overwrite } = normalizeStreamingOptions(options);
    const parent = dirname(destinationPath);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    if (!overwrite && existsSync(destinationPath))
      throw error("backend_unavailable", "snapshot destination already exists");
    const stageDir = mkdtempSync(join(parent, ".sqlite-snap-"));
    chmodSync(stageDir, 0o700);
    const temporary = join(stageDir, "snapshot.sqlite");
    this.maintenance = true;
    try {
      this.db.exec(`VACUUM INTO '${temporary.replaceAll("'", "''")}'`);
      chmodSync(temporary, 0o600);
      const stat = lstatSync(temporary, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size <= 0 || stat.size > maxBytes)
        throw error("backend_unavailable", "snapshot exceeds streaming export bound");
      const { sha256, byteSize, header } = scanFileStreaming(temporary, maxBytes, chunkBytes);
      if (header.subarray(0, 16).toString("binary") !== SQLITE_HEADER)
        throw error("backend_unavailable", "invalid SQLite snapshot image");
      fsyncPath(temporary);
      if (overwrite) renameSync(temporary, destinationPath);
      else linkSync(temporary, destinationPath);
      fsyncPath(parent);
      return { path: destinationPath, sha256, byteSize };
    } catch (e) {
      throw e instanceof Error && e.name === "backend_unavailable"
        ? e
        : error("backend_unavailable", e instanceof Error ? e.message : String(e));
    } finally {
      this.maintenance = false;
      cleanupSqliteTempFiles(temporary);
      rmSync(stageDir, { recursive: true, force: true });
    }
  }

  /**
   * Non-blocking online backup using SQLite's Backup API (node:sqlite backup())
   * plus constant-memory chunked SHA-256 verification.
   * Staged inside a 0o700 private directory and chmodded to 0o600 before publish.
   */
  async onlineBackupToFile(
    destinationPath: string,
    options?: OnlineBackupOptions,
  ): Promise<OnlineBackupReceipt> {
    assertSnapshotPath(destinationPath);
    const { maxBytes, chunkBytes, overwrite } = normalizeStreamingOptions(options);
    const pagesPerStep = options?.pagesPerStep ?? DEFAULT_BACKUP_PAGES_PER_STEP;
    if (!Number.isSafeInteger(pagesPerStep) || pagesPerStep < 1)
      throw new RangeError("invalid SQLite backup pagesPerStep");
    const parent = dirname(destinationPath);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    if (!overwrite && existsSync(destinationPath))
      throw error("backend_unavailable", "snapshot destination already exists");
    const stageDir = mkdtempSync(join(parent, ".sqlite-backup-"));
    chmodSync(stageDir, 0o700);
    const temporary = join(stageDir, "snapshot.sqlite");
    try {
      const pages = await backup(this.db, temporary, {
        rate: pagesPerStep,
        ...(options?.onProgress ? { progress: options.onProgress } : {}),
      });
      chmodSync(temporary, 0o600);
      const stat = lstatSync(temporary, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size <= 0 || stat.size > maxBytes)
        throw error("backend_unavailable", "snapshot exceeds streaming backup bound");
      const { sha256, byteSize, header } = scanFileStreaming(temporary, maxBytes, chunkBytes);
      if (header.subarray(0, 16).toString("binary") !== SQLITE_HEADER)
        throw error("backend_unavailable", "invalid SQLite backup image");
      fsyncPath(temporary);
      if (overwrite) renameSync(temporary, destinationPath);
      else linkSync(temporary, destinationPath);
      fsyncPath(parent);
      return { path: destinationPath, sha256, byteSize, pages };
    } catch (e) {
      throw e instanceof Error && e.name === "backend_unavailable"
        ? e
        : error("backend_unavailable", e instanceof Error ? e.message : String(e));
    } finally {
      cleanupSqliteTempFiles(temporary);
      rmSync(stageDir, { recursive: true, force: true });
    }
  }

  static inspectSnapshotFile(
    snapshotPath: string,
    expectedSha256: string,
    options?: StreamingSnapshotOptions,
  ): { path: string; hash: string }[] {
    assertSnapshotPath(snapshotPath);
    const { maxBytes, chunkBytes } = normalizeStreamingOptions(options);
    if (typeof expectedSha256 !== "string" || !SHA256_RE.test(expectedSha256))
      throw new TypeError("invalid SQLite snapshot or digest");
    // Copy via O_NOFOLLOW into a private 0o700 temp directory while hashing,
    // then inspect that exact private copy to eliminate hash-then-open TOCTOU.
    const stageDir = mkdtempSync(join(tmpdir(), "takos-sqlite-inspect-"));
    chmodSync(stageDir, 0o700);
    const privateCopy = join(stageDir, "snapshot.sqlite");
    try {
      const { sha256, header } = copyFileStreamingAndHash(
        snapshotPath,
        privateCopy,
        maxBytes,
        chunkBytes,
      );
      if (sha256 !== expectedSha256) throw new TypeError("invalid SQLite snapshot or digest");
      if (header.subarray(0, 16).toString("binary") !== SQLITE_HEADER)
        throw error("backend_unavailable", "invalid SQLite image");
      return inspectSqliteFileInternal(privateCopy);
    } finally {
      cleanupSqliteTempFiles(privateCopy);
      rmSync(stageDir, { recursive: true, force: true });
    }
  }

  static restoreFromFile(
    root: string,
    uid: string,
    snapshotPath: string,
    expectedSha256: string,
    options?: NativeSqliteOptions & StreamingSnapshotOptions,
  ): NativeSqliteDatabase {
    normalizeOptions(options);
    assertSnapshotPath(snapshotPath);
    const { maxBytes, chunkBytes } = normalizeStreamingOptions(options);
    if (typeof expectedSha256 !== "string" || !SHA256_RE.test(expectedSha256))
      throw new TypeError("invalid SQLite snapshot or digest");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const destination = NativeSqliteDatabase.path(root, uid);
    const temporary = join(root, `.${randomUUID()}.sqlite-restore`);
    let created = false;
    try {
      const { sha256, header } = copyFileStreamingAndHash(
        snapshotPath,
        temporary,
        maxBytes,
        chunkBytes,
      );
      if (sha256 !== expectedSha256) throw new TypeError("invalid SQLite snapshot or digest");
      if (header.subarray(0, 16).toString("binary") !== SQLITE_HEADER)
        throw error("backend_unavailable", "invalid SQLite image");
      // Inspect the private fsynced temporary file directly to avoid any
      // TOCTOU race with external mutations to snapshotPath.
      inspectSqliteFileInternal(temporary);
      try {
        linkSync(temporary, destination);
        created = true;
        fsyncPath(root);
      } catch (e) {
        throw error("backend_unavailable", e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (existsSync(temporary)) unlinkSync(temporary);
    }
    if (!created) throw error("backend_unavailable", "restore did not create database");
    return NativeSqliteDatabase.open(root, uid, options);
  }

  static inspectSnapshot(
    snapshot: Uint8Array,
    expectedSha256: string,
  ): {
    path: string;
    hash: string;
  }[] {
    if (
      !(snapshot instanceof Uint8Array) ||
      !snapshot.length ||
      snapshot.length > 64 * 1024 * 1024 ||
      typeof expectedSha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(expectedSha256) ||
      createHash("sha256").update(snapshot).digest("hex") !== expectedSha256
    )
      throw new TypeError("invalid SQLite snapshot or digest");
    const copy = Buffer.from(snapshot);
    if (copy.subarray(0, 16).toString("binary") !== "SQLite format 3\0")
      throw error("backend_unavailable", "invalid SQLite image");
    const probe = new DatabaseSync(":memory:");
    try {
      probe.deserialize(copy);
      const check = probe.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
      if (check.integrity_check !== "ok")
        throw error("backend_unavailable", "SQLite integrity check failed");
      const ledger = probe
        .prepare("SELECT type FROM sqlite_master WHERE name = '_takos_migrations'")
        .get() as { type: string } | undefined;
      if (ledger?.type !== "table") throw error("backend_unavailable", "migration ledger absent");
      const rows = probe
        .prepare("SELECT path, hash FROM _takos_migrations ORDER BY rowid")
        .all() as {
        path: string;
        hash: string;
      }[];
      if (
        rows.length > 512 ||
        rows.some(
          (row) =>
            typeof row.path !== "string" ||
            !row.path ||
            typeof row.hash !== "string" ||
            !/^[a-f0-9]{64}$/.test(row.hash),
        )
      )
        throw error("backend_unavailable", "invalid migration ledger");
      return rows;
    } catch (e) {
      throw e instanceof Error && e.name === "backend_unavailable"
        ? e
        : error("backend_unavailable", e instanceof Error ? e.message : String(e));
    } finally {
      probe.close();
    }
  }

  static restore(
    root: string,
    uid: string,
    snapshot: Uint8Array | SnapshotFileSource,
    expectedSha256: string,
    options?: NativeSqliteOptions & StreamingSnapshotOptions,
  ): NativeSqliteDatabase {
    if (
      snapshot !== null &&
      typeof snapshot === "object" &&
      !(snapshot instanceof Uint8Array) &&
      "filePath" in snapshot
    ) {
      return NativeSqliteDatabase.restoreFromFile(
        root,
        uid,
        snapshot.filePath,
        expectedSha256,
        options,
      );
    }
    normalizeOptions(options);
    NativeSqliteDatabase.inspectSnapshot(snapshot, expectedSha256);
    const copy = Buffer.from(snapshot);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const destination = NativeSqliteDatabase.path(root, uid);
    const temporary = join(root, `.${randomUUID()}.sqlite-restore`);
    let created = false;
    try {
      writeFileSync(temporary, copy, { flag: "wx", mode: 0o600 });
      const descriptor = openSync(temporary, "r");
      try {
        fsyncSync(descriptor);
      } finally {
        closeSync(descriptor);
      }
      linkSync(temporary, destination);
      created = true;
      const directory = openSync(root, "r");
      try {
        fsyncSync(directory);
      } finally {
        closeSync(directory);
      }
    } catch (e) {
      throw error("backend_unavailable", e instanceof Error ? e.message : String(e));
    } finally {
      if (existsSync(temporary)) unlinkSync(temporary);
    }
    if (!created) throw error("backend_unavailable", "restore did not create database");
    return NativeSqliteDatabase.open(root, uid, options);
  }

  private tx(sql: "BEGIN DEFERRED" | "BEGIN IMMEDIATE" | "COMMIT" | "ROLLBACK"): void {
    this.internalTransaction = true;
    try {
      this.db.exec(sql);
    } finally {
      this.internalTransaction = false;
    }
  }
  private prepareMigration(sql: string, offset: number) {
    // Avoid converting the entire UTF-8 tail after every short statement.
    // A probe that consumes the whole window could end in a string, comment
    // or trigger. Only SQLite can tell us where the full statement ends.
    const window = 4096;
    if (sql.length - offset > window) {
      try {
        const first = this.db.prepare(sql.slice(offset, offset + window));
        if (first.sourceSQL.length < window) return first;
      } catch (cause) {
        // An interrupted prepare must not be retried as an unbudgeted parse.
        if (cause instanceof Error && "errcode" in cause && cause.errcode === 9) throw cause;
        // Resolve any truncated token and report the complete parser error.
      }
      this.alterTable = null;
    }
    return this.db.prepare(sql.slice(offset));
  }
  private limited<T>(kind: SqliteOperationKind, body: () => T): T {
    return this.execution ? this.execution.run(kind, body) : body();
  }
  private migrationSql(sql: string): { outputRows: number } {
    return this.limited("migration", () => this.applyStatements(sql));
  }
  private applyStatements(sql: string): { outputRows: number } {
    if (sql.includes("\0")) throw error("sql_error", "NUL in migration");
    this.migration = true;
    let outputRows = 0;
    try {
      let offset = statementStart(sql, 0);
      while (offset < sql.length) {
        this.alterTable = null;
        this.migrationDeferSyntax = deferAssignment.test(sql.slice(offset));
        const statement = this.prepareMigration(sql, offset);
        const consumed = statement.sourceSQL.length;
        if (!consumed) throw error("sql_error", "empty migration statement");
        statement.setReadBigInts(true);
        // Drain SELECT and RETURNING rows so even late errors roll back the file.
        this.migrationStepping = true;
        for (const _row of statement.iterate()) {
          outputRows++;
        }
        this.migrationStepping = false;
        this.execution?.checkpoint();
        offset = statementStart(sql, offset + consumed);
      }
      return { outputRows };
    } finally {
      this.alterTable = null;
      this.migrationStepping = false;
      this.migration = false;
      this.migrationDeferSyntax = false;
    }
  }
  private setQueryOnly(enabled: boolean): void {
    this.maintenance = true;
    try {
      this.db.exec(`PRAGMA query_only=${enabled ? "ON" : "OFF"}`);
    } finally {
      this.maintenance = false;
    }
  }

  /** Read only on an owner connection. Not part of the guest binding. */
  writeMarker(): string | null {
    this.maintenance = true;
    try {
      return readWriteMarker(this.db);
    } finally {
      this.maintenance = false;
    }
  }

  // Capture application counts before either private ledger changes. Finish
  // the marker before measuring storage, so even its first page is counted.
  private commitMeasured(
    kind: Exclude<SqliteOperationKind, "query">,
    outputRows: number,
    rowsWritten: number,
  ): void {
    const meter = this.meter;
    const didWrite = kind === "migration" || rowsWritten > 0;
    let change: { previous: string | null; eventId: string } | undefined;
    if (didWrite && meter?.prepareWrite) {
      change = { previous: this.writeMarker(), eventId: randomUUID() };
      this.maintenance = true;
      try {
        advanceWriteMarker(this.db, change.previous, change.eventId);
      } finally {
        this.maintenance = false;
      }
    }
    const metrics: SqliteOperationMetrics = {
      kind,
      outputRows,
      rowsWritten,
      ...(didWrite && meter ? { storageBytes: this.storageBytes() } : {}),
    };
    if (meter?.beforeCommit)
      invokeGuardCallback(() => meter.beforeCommit?.(kind, metrics.storageBytes));
    if (meter?.prepareWrite && change) {
      const { previous, eventId } = change;
      invokeGuardCallback(() => meter.prepareWrite?.(previous, eventId, metrics));
    }
    this.tx("COMMIT");
    const guard = this.writeGuard;
    if (didWrite && guard?.recordWrite) invokeGuardCallback(() => guard.recordWrite?.());
    if (meter) invokeGuardCallback(() => meter.record(metrics));
  }

  private notifyAbort(): void {
    try {
      this.meter?.onAbort?.();
    } catch {
      // Cleanup must never mask the primary failure.
    }
    try {
      this.writeGuard?.onAbort?.();
    } catch {
      // Cleanup must never mask the primary failure.
    }
  }

  private run(
    statement: CapturedStatement,
    rollbackOnly = false,
  ): { result: SqlResult; resultBytes: number } {
    if (inspect(statement.sql) !== statement.params.length)
      throw error("sql_error", "parameter count mismatch");
    if (["PRAGMA", "EXPLAIN"].includes(initialKeyword(statement.sql)))
      throw error("sql_error", "prohibited SQL");
    try {
      this.topLevelWrite = false;
      this.anyWrite = false;
      const stmt = this.db.prepare(statement.sql);
      const topLevelWrite = this.topLevelWrite;
      if (!rollbackOnly && this.anyWrite && this.writeGuard) {
        const guard = this.writeGuard;
        invokeGuardCallback(() => guard.assertWritable());
      }
      stmt.setReadBigInts(true);
      const names = stmt.columns().map((c) => c.name);
      if (
        names.length > 100 ||
        new Set(names).size !== names.length ||
        names.some((n) => !utf8(n) || size(n) > 128)
      )
        throw error("sql_error", "invalid columns");
      const rows: Row[] = [];
      let rowsBytes = 0;
      const bound = statement.params.map((value) =>
        value !== null && typeof value === "object" ? Buffer.from(value.data, "base64") : value,
      );
      if (names.length) {
        for (const raw of stmt.iterate(...bound)) {
          if (rows.length >= 10_000) throw error("sql_error", "too many rows");
          const row: Row = Object.create(null);
          for (const name of names) row[name] = value(raw[name]);
          const rowBytes = Buffer.byteLength(JSON.stringify(row), "utf8");
          if (rowBytes > 2_000_000) throw error("sql_error", "row too large");
          rowsBytes += rowBytes + (rows.length ? 1 : 0);
          if (serializedSqlResultBytes(rowsBytes, 0) > 8_388_608)
            throw error("sql_error", "result too large");
          rows.push(row);
        }
      } else stmt.run(...bound);
      const writes = this.db.prepare("SELECT changes() AS n").get() as { n: number };
      const rowsWritten = topLevelWrite && !rollbackOnly ? writes.n : 0;
      const resultBytes = serializedSqlResultBytes(rowsBytes, rowsWritten);
      if (resultBytes > 8_388_608) throw error("sql_error", "result too large");
      return { result: { rows, rowsWritten }, resultBytes };
    } catch (e) {
      throw mapped(e);
    }
  }
  async execute(sql: string, params?: EdgeSqlValue[], ...extra: never[]): Promise<SqlResult> {
    const statement = captureStatement(sql, params, extra);
    let queryOnlyEnabled = false;
    try {
      if (this.writeGuard?.isWritable) {
        const guard = this.writeGuard;
        if (!invokeGuardCallback(() => guard.isWritable?.() ?? true)) {
          this.setQueryOnly(true);
          queryOnlyEnabled = true;
        }
      }
      this.tx(queryOnlyEnabled ? "BEGIN DEFERRED" : "BEGIN IMMEDIATE");
      this.checkFence();
      const trackChanges = this.meter !== undefined || this.writeGuard !== undefined;
      const beforeChanges = trackChanges ? this.totalChanges() : 0;
      const { result } = this.limited("execute", () => this.run(statement));
      const rowsWrittenDelta = trackChanges ? this.totalChanges() - beforeChanges : 0;
      if (rowsWrittenDelta > 0 && this.writeGuard) {
        const guard = this.writeGuard;
        invokeGuardCallback(() => guard.assertWritable());
      }
      this.commitMeasured("execute", result.rows.length, rowsWrittenDelta);
      return result;
    } catch (e) {
      if (this.db.isTransaction) this.tx("ROLLBACK");
      this.notifyAbort();
      throw mapped(e);
    } finally {
      if (queryOnlyEnabled) this.setQueryOnly(false);
    }
  }
  async query(
    sql: string,
    params?: EdgeSqlValue[],
    ...extra: never[]
  ): Promise<SqlResult & { rowsWritten: 0 }> {
    const statement = captureStatement(sql, params, extra);
    try {
      this.tx("BEGIN DEFERRED");
      this.checkFence();
      const { result } = this.limited("query", () => this.run(statement, true));
      this.checkFence();
      if (this.meter?.beforeCommit) {
        const meter = this.meter;
        invokeGuardCallback(() => meter.beforeCommit?.("query"));
      }
      const output = { rows: result.rows, rowsWritten: 0 as const };
      this.tx("ROLLBACK");
      if (this.meter) {
        const meter = this.meter;
        invokeGuardCallback(() =>
          meter.record({
            kind: "query",
            outputRows: output.rows.length,
            rowsWritten: 0,
          }),
        );
      }
      return output;
    } catch (e) {
      if (this.db.isTransaction) this.tx("ROLLBACK");
      this.notifyAbort();
      throw mapped(e);
    }
  }
  async transaction(statements: Statement[], ...extra: never[]): Promise<{ results: SqlResult[] }> {
    const inputs = captureTransaction(statements, extra);
    let queryOnlyEnabled = false;
    try {
      if (this.writeGuard?.isWritable) {
        const guard = this.writeGuard;
        if (!invokeGuardCallback(() => guard.isWritable?.() ?? true)) {
          this.setQueryOnly(true);
          queryOnlyEnabled = true;
        }
      }
      this.tx(queryOnlyEnabled ? "BEGIN DEFERRED" : "BEGIN IMMEDIATE");
      this.checkFence();
      const trackChanges = this.meter !== undefined || this.writeGuard !== undefined;
      const beforeChanges = trackChanges ? this.totalChanges() : 0;
      const results: SqlResult[] = [];
      let resultsBytes = 0;
      let outputRows = 0;
      this.limited("transaction", () => {
        for (const item of inputs) {
          const { result, resultBytes } = this.run(item);
          resultsBytes += resultBytes + (results.length ? 1 : 0);
          if (serializedTransactionBytes(resultsBytes) > 8_388_608)
            throw error("sql_error", "result too large");
          outputRows += result.rows.length;
          results.push(result);
          this.execution?.checkpoint();
        }
      });
      const rowsWrittenDelta = trackChanges ? this.totalChanges() - beforeChanges : 0;
      if (rowsWrittenDelta > 0 && this.writeGuard) {
        const guard = this.writeGuard;
        invokeGuardCallback(() => guard.assertWritable());
      }
      this.commitMeasured("transaction", outputRows, rowsWrittenDelta);
      return { results };
    } catch (e) {
      if (this.db.isTransaction) this.tx("ROLLBACK");
      this.notifyAbort();
      throw mapped(e);
    } finally {
      if (queryOnlyEnabled) this.setQueryOnly(false);
    }
  }

  // Administrative migration entrypoint. The caller owns manifest validation,
  // authorization and sequencing. No migration SQL is accepted from a Worker.
  applyMigration(path: string, hash: string, sql: string): void {
    this.checkFence();
    if (
      typeof path !== "string" ||
      !path ||
      !utf8(path) ||
      path.startsWith("/") ||
      path.includes("\\") ||
      path.split("/").some((part) => !part || part === "." || part === "..") ||
      size(path) > 1024 ||
      typeof hash !== "string" ||
      !/^[a-f0-9]{64}$/.test(hash) ||
      typeof sql !== "string" ||
      !utf8(sql) ||
      sql.charCodeAt(0) === 0xfeff ||
      size(sql) > 16 * 1024 * 1024
    )
      throw new TypeError("invalid migration");
    if (createHash("sha256").update(sql, "utf8").digest("hex") !== hash)
      throw new TypeError("migration digest mismatch");
    this.internalLedger = true;
    let existing: { hash: string } | undefined;
    try {
      existing = this.db.prepare("SELECT hash FROM _takos_migrations WHERE path = ?").get(path) as
        | { hash: string }
        | undefined;
    } finally {
      this.internalLedger = false;
    }
    if (existing) {
      if (existing.hash !== hash)
        throw error("migration_history_conflict", "migration hash changed");
      return;
    }
    try {
      this.tx("BEGIN IMMEDIATE");
      this.checkFence();
      if (this.writeGuard) {
        const guard = this.writeGuard;
        invokeGuardCallback(() => guard.assertWritable());
      }
      const beforeChanges = this.meter ? this.totalChanges() : 0;
      const { outputRows } = this.migrationSql(sql);
      const rowsWrittenDelta = this.meter ? this.totalChanges() - beforeChanges : 0;
      this.internalLedger = true;
      this.db.prepare("INSERT INTO _takos_migrations(path, hash) VALUES (?, ?)").run(path, hash);
      this.internalLedger = false;
      this.commitMeasured("migration", outputRows, rowsWrittenDelta);
    } catch (e) {
      this.migration = false;
      this.internalLedger = false;
      if (this.db.isTransaction) this.tx("ROLLBACK");
      this.notifyAbort();
      throw mapped(e);
    }
  }

  migrationEntries(): { path: string; hash: string }[] {
    this.internalLedger = true;
    try {
      return this.db.prepare("SELECT path, hash FROM _takos_migrations ORDER BY rowid").all() as {
        path: string;
        hash: string;
      }[];
    } finally {
      this.internalLedger = false;
    }
  }

  // Every file rechecks the full pinned prefix while holding SQLite's write
  // lock. A caller can repeat this after an interrupted response or restart.
  applyMigrationSet(set: ValidatedMigrationSet): {
    appliedEntries: { path: string; sha256: string }[];
    targetEntries: readonly { path: string; sha256: string }[];
    ready: true;
  } {
    if (!(set instanceof ValidatedMigrationSet)) throw new TypeError("validated set required");
    for (let index = 0; index < set.entries.length; index++) {
      const target = set.entries[index];
      if (!target) throw new TypeError("validated set changed");
      try {
        this.tx("BEGIN IMMEDIATE");
        this.checkFence();
        const applied = this.migrationEntries();
        if (
          applied.length > set.entries.length ||
          applied.some(
            (entry, i) =>
              entry.path !== set.entries[i]?.path || entry.hash !== set.entries[i]?.sha256,
          )
        )
          throw error("migration_history_conflict", "ledger is not a prefix of the pinned set");
        let appliedThisStep = false;
        let outputRows = 0;
        let rowsWrittenDelta = 0;
        if (applied.length === index) {
          if (this.writeGuard) {
            const guard = this.writeGuard;
            invokeGuardCallback(() => guard.assertWritable());
          }
          const beforeChanges = this.meter ? this.totalChanges() : 0;
          ({ outputRows } = this.migrationSql(set.sqlAt(index)));
          rowsWrittenDelta = this.meter ? this.totalChanges() - beforeChanges : 0;
          this.internalLedger = true;
          this.db
            .prepare("INSERT INTO _takos_migrations(path, hash) VALUES (?, ?)")
            .run(target.path, target.sha256);
          this.internalLedger = false;
          appliedThisStep = true;
        }
        if (appliedThisStep) this.commitMeasured("migration", outputRows, rowsWrittenDelta);
        else this.tx("COMMIT");
      } catch (e) {
        this.migration = false;
        this.internalLedger = false;
        if (this.db.isTransaction) this.tx("ROLLBACK");
        this.notifyAbort();
        if (e instanceof Error && e.name === "migration_history_conflict") throw e;
        const normalized = mapped(e);
        if (normalized.name === "busy") throw error("database_busy", "migration writer lock");
        if (normalized.name === "backend_unavailable") throw normalized;
        throw error("migration_sql_error", e instanceof Error ? e.message : String(e));
      }
    }
    const applied = this.migrationEntries();
    if (
      applied.length !== set.entries.length ||
      applied.some(
        (entry, i) => entry.path !== set.entries[i]?.path || entry.hash !== set.entries[i]?.sha256,
      )
    )
      throw error("migration_history_conflict", "ledger changed during application");
    return {
      appliedEntries: applied.map((entry) => ({ path: entry.path, sha256: entry.hash })),
      targetEntries: set.entries,
      ready: true,
    };
  }
}
