import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { Observation, Resource } from "../../core/model.ts";
import {
  type EdgeV2MeterCollector,
  isMutatingOrDdlSql,
  STORAGE_READS_METER,
  STORAGE_WRITES_METER,
} from "../meters.ts";
import { customerText, EdgeV2PortError, type PortContext, type SqlitePort } from "../ports.ts";
import {
  hasTrailingSql,
  installTenantSqliteAuthorizer,
  isAllowedTenantPragma,
  openHardenedSqlite,
  stripLeadingSqlComments,
  type TenantSqliteGuard,
} from "./sqlite-guard.ts";

const MAX_SQL_BYTES = 100 * 1024;
const MAX_BIND_PARAMS = 999;
const MIN_SQLITE_VERSION = [3, 45, 0] as const;
const utf8 = new TextEncoder();

export interface D1Meta {
  readonly duration: number;
  readonly changes: number;
  readonly last_row_id: number;
  readonly changed_db: boolean;
  readonly size_after: number;
  readonly rows_read: number;
  readonly rows_written: number;
}

export interface D1Result<T = Record<string, unknown>> {
  readonly results: T[];
  readonly success: true;
  readonly meta: D1Meta;
}

export interface EdgeV2D1PreparedStatement {
  bind(...values: unknown[]): EdgeV2D1PreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  first<T = unknown>(colName: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
  raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
  run(): Promise<D1Result<never>>;
}

export interface EdgeV2D1Database {
  prepare(sql: string): EdgeV2D1PreparedStatement;
  batch<T = Record<string, unknown>>(
    statements: readonly EdgeV2D1PreparedStatement[],
  ): Promise<D1Result<T>[]>;
}

function parseSemver(version: string): readonly [number, number, number] {
  const parts = version.split(".").map((p) => Number.parseInt(p, 10));
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

function versionAtLeast(
  actual: readonly [number, number, number],
  min: readonly [number, number, number],
): boolean {
  if (actual[0] !== min[0]) return actual[0] > min[0];
  if (actual[1] !== min[1]) return actual[1] > min[1];
  return actual[2] >= min[2];
}

function storageHashKey(organization: string, resourceUid: string): string {
  return createHash("sha256").update(`${organization}\0${resourceUid}`).digest("hex");
}

/** SQLite quotes the SQL of the customer in its message. The text of its result
 * code is a constant. Without a code, a rule of this port refused the SQL. */
function sqlRefusal(error: unknown): { readonly reason: string; readonly cause: Error } {
  const { errcode, errstr } = error as { errcode?: unknown; errstr?: unknown };
  return typeof errcode === "number" && typeof errstr === "string"
    ? { reason: errstr, cause: new Error(`SQLite result code ${errcode}`) }
    : { reason: "not allowed here", cause: new Error("A rule of the host refused the SQL") };
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * Splits a SQL script into individual statements, preserving strings, comments,
 * and `BEGIN ... END` compound trigger bodies (including nested `CASE ... END`
 * expressions inside triggers).
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let i = 0;
  let hasCode = false;
  let triggerBeginDepth = 0;
  let caseDepth = 0;
  let parenDepth = 0;
  let firstWord = "";
  let lastWord = "";
  let stmtWordCount = 0;
  let sawPrefixPunct = false;
  let inCreateTrigger = false;
  let afterDot = false;

  const flush = (end: number) => {
    const chunk = sql.slice(start, end).trim();
    if (chunk.length > 0 && hasCode) statements.push(chunk);
    start = end + 1;
    hasCode = false;
    triggerBeginDepth = 0;
    caseDepth = 0;
    parenDepth = 0;
    inCreateTrigger = false;
    firstWord = "";
    lastWord = "";
    stmtWordCount = 0;
    sawPrefixPunct = false;
    afterDot = false;
  };

  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    // Whitespace
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    // Line comment
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < sql.length && sql[i] !== "\n") i += 1;
      continue;
    }
    // Block comment
    if (ch === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end === -1) throw new Error("Unterminated SQL block comment");
      i = end + 2;
      continue;
    }
    // Quoted literal or identifier
    if (ch === "'" || ch === '"' || ch === "`" || ch === "[") {
      hasCode = true;
      sawPrefixPunct = true;
      const close = ch === "[" ? "]" : ch;
      i += 1;
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === close) {
          if (ch !== "[" && sql[i + 1] === close) {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) throw new Error("Unterminated SQL string or identifier");
      lastWord = "";
      afterDot = false;
      continue;
    }
    // Word token (for trigger BEGIN ... END tracking)
    if (/[A-Za-z_]/.test(ch)) {
      hasCode = true;
      const wordStart = i;
      while (i < sql.length && /[A-Za-z0-9_]/.test(sql[i]!)) i += 1;
      const word = sql.slice(wordStart, i).toUpperCase();
      if (!afterDot) {
        if (stmtWordCount === 0 && !sawPrefixPunct) {
          firstWord = word;
        } else if (
          !sawPrefixPunct &&
          firstWord === "CREATE" &&
          word === "TRIGGER" &&
          ((stmtWordCount === 1 && lastWord === "CREATE") ||
            (stmtWordCount === 2 && (lastWord === "TEMP" || lastWord === "TEMPORARY")))
        ) {
          inCreateTrigger = true;
        } else if (
          inCreateTrigger &&
          word === "BEGIN" &&
          triggerBeginDepth === 0 &&
          parenDepth === 0
        ) {
          triggerBeginDepth = 1;
        } else if (inCreateTrigger && triggerBeginDepth > 0 && word === "CASE") {
          caseDepth += 1;
        } else if (inCreateTrigger && triggerBeginDepth > 0 && word === "END") {
          if (caseDepth > 0) {
            caseDepth -= 1;
          } else if (parenDepth === 0) {
            triggerBeginDepth -= 1;
          }
        }
        stmtWordCount += 1;
        lastWord = word;
      } else {
        lastWord = "";
      }
      afterDot = false;
      continue;
    }
    if (ch === ";") {
      if (triggerBeginDepth === 0) {
        flush(i);
      }
      afterDot = false;
      i += 1;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
    }
    hasCode = true;
    sawPrefixPunct = true;
    lastWord = "";
    afterDot = ch === ".";
    i += 1;
  }
  if (triggerBeginDepth !== 0 || caseDepth !== 0) {
    throw new Error("Unterminated SQL trigger or CASE block");
  }
  flush(sql.length);
  return statements;
}

const DISALLOWED_FIRST_TOKENS = new Set(["ATTACH", "DETACH", "VACUUM"]);
const DISALLOWED_TX_TOKENS = new Set([
  "BEGIN",
  "COMMIT",
  "END",
  "ROLLBACK",
  "SAVEPOINT",
  "RELEASE",
]);

function leadingSqlKeyword(stmt: string): string {
  const rest = stripLeadingSqlComments(stmt);
  const match = /^[A-Za-z_]+/.exec(rest);
  return match?.[0]?.toUpperCase() ?? "";
}

function assertAllowedRuntimeSql(sql: string): string {
  if (typeof sql !== "string" || !sql.isWellFormed()) {
    throw new TypeError("SQL query must be a valid UTF-8 string");
  }
  if (utf8.encode(sql).byteLength > MAX_SQL_BYTES) {
    throw new RangeError(`SQL query exceeds ${MAX_SQL_BYTES} bytes`);
  }
  const statements = splitSqlStatements(sql);
  if (statements.length !== 1) {
    throw new Error("prepare() accepts exactly one SQL statement");
  }
  const stmt = statements[0]!;
  const rest = stripLeadingSqlComments(stmt);
  const leading = leadingSqlKeyword(stmt);
  if (DISALLOWED_FIRST_TOKENS.has(leading) || DISALLOWED_TX_TOKENS.has(leading)) {
    throw new Error(`Disallowed SQL statement: ${leading}`);
  }
  if (leading === "PRAGMA") {
    const pragmaMatch =
      /^PRAGMA\s+(?:(?:"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?([A-Za-z_][A-Za-z0-9_]*)([\s\S]*)$/i.exec(
        rest,
      );
    if (!pragmaMatch) {
      throw new Error("Disallowed PRAGMA statement");
    }
    const pragmaName = pragmaMatch[1]!;
    const pragmaTail = stripLeadingSqlComments(pragmaMatch[2] ?? "");
    const hasValueArg = pragmaTail.startsWith("=") || pragmaTail.startsWith("(");
    if (!isAllowedTenantPragma(pragmaName, hasValueArg)) {
      throw new Error(`Disallowed PRAGMA statement: ${pragmaName}`);
    }
  }
  if (/\bload_extension\s*\(/i.test(stmt)) {
    throw new Error("Disallowed SQL function: load_extension");
  }
  if (/\bpragma_database_list\b/i.test(stmt)) {
    throw new Error("Disallowed PRAGMA table function: pragma_database_list");
  }
  return stmt;
}

function normalizeBindValue(value: unknown): SQLInputValue {
  if (value === null) return null;
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new TypeError("SQLite bind parameter must be a finite number");
    return value;
  }
  if (value instanceof Uint8Array) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new TypeError(`Unsupported D1 bind parameter type: ${typeof value}`);
}

const STATEMENT_INTERNAL = Symbol("EdgeV2D1Statement");

interface InternalStatement {
  readonly sql: string;
  readonly params: readonly SQLInputValue[];
  readonly owner: DatabaseSync;
  readonly runAllSync: <T>() => D1Result<T>;
}

function createPreparedStatement(
  db: DatabaseSync,
  dbPath: string,
  sql: string,
  params: readonly SQLInputValue[],
  recordOp: (rowsRead: number, rowsWritten: number) => void,
): EdgeV2D1PreparedStatement {
  const executeInternal = <T>(mode: "all" | "raw" | "run", columnNames = false): D1Result<T> => {
    const start = performance.now();
    const beforeTotal = Number(
      (db.prepare("SELECT total_changes() AS n").get() as { n: number | bigint }).n,
    );
    const prepared = db.prepare(sql);
    if (hasTrailingSql(sql.slice(prepared.sourceSQL.length))) {
      throw new Error("prepare() accepts exactly one SQL statement");
    }
    const columns = prepared.columns();
    let results: unknown[] = [];
    let lastRowId = 0;

    if (columns.length > 0) {
      if (mode === "raw") {
        prepared.setReturnArrays(true);
        const rows = prepared.all(...params) as unknown as unknown[][];
        results = columnNames ? [columns.map((c) => c.name), ...rows] : rows;
      } else {
        const rows = prepared.all(...params) as Record<string, unknown>[];
        results = rows.map((row) => ({ ...row }));
      }
      const ridRow = db.prepare("SELECT last_insert_rowid() AS id").get() as {
        id: number | bigint;
      };
      lastRowId = Number(ridRow.id);
    } else {
      const info = prepared.run(...params);
      lastRowId = Number(info.lastInsertRowid);
    }

    const afterTotal = Number(
      (db.prepare("SELECT total_changes() AS n").get() as { n: number | bigint }).n,
    );
    const changes = Math.max(0, afterTotal - beforeTotal);
    const sizeAfter = statSync(dbPath).size;
    const duration = performance.now() - start;
    const rowsRead = columns.length > 0 ? results.length : 0;
    const rowsWritten = isMutatingOrDdlSql(sql) ? Math.max(1, changes) : changes;
    recordOp(rowsRead, rowsWritten);

    const meta: D1Meta = {
      duration,
      changes,
      last_row_id: lastRowId,
      changed_db: changes > 0,
      size_after: sizeAfter,
      rows_read: rowsRead,
      rows_written: rowsWritten,
    };

    return {
      results: (mode === "run" ? [] : results) as T[],
      success: true as const,
      meta,
    };
  };

  const internal: InternalStatement = {
    sql,
    params,
    owner: db,
    runAllSync: <T>() => executeInternal<T>("all"),
  };

  const stmt: EdgeV2D1PreparedStatement & { [STATEMENT_INTERNAL]: InternalStatement } = {
    [STATEMENT_INTERNAL]: internal,
    bind(...values: unknown[]) {
      if (values.length > MAX_BIND_PARAMS) {
        throw new RangeError(`Too many SQLite bind parameters (max ${MAX_BIND_PARAMS})`);
      }
      const bound = values.map(normalizeBindValue);
      return createPreparedStatement(db, dbPath, sql, bound, recordOp);
    },
    async first<T = unknown>(colName?: string): Promise<T | null> {
      const res = executeInternal<Record<string, unknown>>("all");
      const firstRow = res.results[0];
      if (!firstRow) return null;
      if (colName !== undefined) {
        if (!Object.hasOwn(firstRow, colName)) {
          throw new Error(`Column "${colName}" not found in result row`);
        }
        return (firstRow[colName] ?? null) as T | null;
      }
      return firstRow as T;
    },
    async all<T = Record<string, unknown>>() {
      return executeInternal<T>("all");
    },
    raw(options?: { columnNames?: boolean }) {
      return Promise.resolve(
        executeInternal("raw", options?.columnNames === true).results,
      ) as never;
    },
    async run() {
      return executeInternal<never>("run");
    },
  };

  return stmt;
}

export interface SelfHostSqliteOptions {
  readonly rootDir: string;
  readonly meters?: EdgeV2MeterCollector;
  readonly now?: () => number;
}

export interface SelfHostSqlitePort extends SqlitePort {
  binding(organization: string, resourceUid: string): EdgeV2D1Database;
  close(): void;
}

export function createSelfHostSqlitePort(options: SelfHostSqliteOptions): SelfHostSqlitePort {
  const dir = join(options.rootDir, "sqlite");
  mkdirSync(dir, { recursive: true });
  const now = options.now ?? Date.now;
  const openDbs = new Map<
    string,
    { db: DatabaseSync; path: string; version: string; guard: TenantSqliteGuard }
  >();
  const dbLocks = new Map<string, Promise<void>>();

  const withDbLock = async <T>(
    organization: string,
    resourceUid: string,
    fn: () => Promise<T> | T,
  ): Promise<T> => {
    const lockKey = storageHashKey(organization, resourceUid);
    const prev = dbLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    dbLocks.set(lockKey, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (dbLocks.get(lockKey) === chained) dbLocks.delete(lockKey);
    }
  };

  const databaseIdFor = (organization: string, resourceUid: string) =>
    `db_${storageHashKey(organization, resourceUid).slice(0, 16)}`;

  const dbFilePath = (organization: string, resourceUid: string) =>
    join(dir, `${storageHashKey(organization, resourceUid)}.sqlite`);

  const openHandle = (organization: string, resourceUid: string, createIfMissing: boolean) => {
    const key = storageHashKey(organization, resourceUid);
    const cached = openDbs.get(key);
    if (cached) return cached;
    const path = dbFilePath(organization, resourceUid);
    if (!createIfMissing) {
      try {
        statSync(path);
      } catch {
        return null;
      }
    }
    const db = openHardenedSqlite(path);
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA busy_timeout = 5000;");
    const version = String((db.prepare("SELECT sqlite_version() AS v").get() as { v: string }).v);
    if (!versionAtLeast(parseSemver(version), MIN_SQLITE_VERSION)) {
      db.close();
      throw new EdgeV2PortError(
        "target_unavailable",
        `SQLite ${version} is below minimum 3.45.0`,
        "none",
      );
    }
    let guard: TenantSqliteGuard;
    try {
      guard = installTenantSqliteAuthorizer(db);
    } catch (error) {
      db.close();
      throw error;
    }
    const handle = { db, path, version, guard };
    openDbs.set(key, handle);
    return handle;
  };

  const closeHandle = (organization: string, resourceUid: string) => {
    const key = storageHashKey(organization, resourceUid);
    const cached = openDbs.get(key);
    if (cached) {
      cached.db.close();
      openDbs.delete(key);
    }
  };

  const binding = (organization: string, resourceUid: string): EdgeV2D1Database => {
    const recordOp = (rowsRead: number, rowsWritten: number) => {
      const ts = now();
      if (rowsWritten > 0) {
        options.meters?.record(organization, resourceUid, STORAGE_WRITES_METER, rowsWritten, ts);
        if (rowsRead > 0) {
          options.meters?.record(organization, resourceUid, STORAGE_READS_METER, rowsRead, ts);
        }
      } else {
        options.meters?.record(
          organization,
          resourceUid,
          STORAGE_READS_METER,
          Math.max(1, rowsRead),
          ts,
        );
      }
    };
    const ensureOpen = () => {
      const handle = openHandle(organization, resourceUid, false);
      if (!handle) throw new Error(`SQLiteDatabase ${resourceUid} does not exist`);
      return handle;
    };
    return {
      prepare(sql: string) {
        const handle = ensureOpen();
        const checked = assertAllowedRuntimeSql(sql);
        return createPreparedStatement(handle.db, handle.path, checked, [], recordOp);
      },
      async batch<T = Record<string, unknown>>(statements: readonly EdgeV2D1PreparedStatement[]) {
        if (statements.length === 0) return [];
        return withDbLock(organization, resourceUid, () => {
          const handle = ensureOpen();
          const results: D1Result<T>[] = [];
          handle.guard.runHost(() => handle.db.exec("BEGIN IMMEDIATE"));
          try {
            for (const stmt of statements) {
              const internal = (stmt as unknown as Record<symbol, InternalStatement | undefined>)[
                STATEMENT_INTERNAL
              ];
              if (!internal || internal.owner !== handle.db) {
                throw new TypeError("batch() statements must belong to this database");
              }
              results.push(internal.runAllSync<T>());
            }
            handle.guard.runHost(() => handle.db.exec("COMMIT"));
            return results;
          } catch (err) {
            try {
              if (handle.db.isTransaction) {
                handle.guard.runHost(() => handle.db.exec("ROLLBACK"));
              }
            } catch {
              // Already rolled back by SQLite
            }
            throw err;
          }
        });
      },
    };
  };

  const readLedger = (
    db: DatabaseSync,
    ledgerTable: string,
  ): Array<{ path: string; sha256: string; applied_at: string }> => {
    const exists = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(ledgerTable);
    if (!exists) return [];
    return db
      .prepare(`SELECT path, sha256, applied_at FROM ${quoteIdent(ledgerTable)} ORDER BY path ASC`)
      .all() as Array<{ path: string; sha256: string; applied_at: string }>;
  };

  const dbCapabilities = {
    d1Sessions: false,
    exec: false,
    blobReturnType: "uint8array",
  };

  return {
    binding,

    close() {
      for (const handle of openDbs.values()) {
        try {
          handle.db.close();
        } catch {
          // Ignore close errors
        }
      }
      openDbs.clear();
    },

    async create(ctx: PortContext): Promise<Observation> {
      const handle = openHandle(ctx.job.organization, ctx.job.resourceUid, true)!;
      const bytes = statSync(handle.path).size;
      return {
        observed: {
          exists: true,
          sqliteVersion: handle.version,
          sizeBytes: bytes,
          capabilities: dbCapabilities,
        },
        output: { databaseId: databaseIdFor(ctx.job.organization, ctx.job.resourceUid) },
        observedAt: new Date(ctx.now()).toISOString(),
      };
    },

    async remove(ctx: PortContext): Promise<void> {
      closeHandle(ctx.job.organization, ctx.job.resourceUid);
      const base = dbFilePath(ctx.job.organization, ctx.job.resourceUid);
      for (const suffix of ["", "-wal", "-shm"]) {
        rmSync(`${base}${suffix}`, { force: true });
      }
    },

    async observe(organization: string, resource: Resource): Promise<Observation> {
      const handle = openHandle(organization, resource.uid, false);
      if (!handle) {
        return {
          observed: { exists: false },
          output: {},
          observedAt: new Date(now()).toISOString(),
        };
      }
      return {
        observed: {
          exists: true,
          sqliteVersion: handle.version,
          sizeBytes: statSync(handle.path).size,
          capabilities: dbCapabilities,
        },
        output: { databaseId: databaseIdFor(organization, resource.uid) },
        observedAt: new Date(now()).toISOString(),
      };
    },

    async migrate(ctx: PortContext): Promise<Observation> {
      const dbRef = ctx.job.spec.database as { resourceUid: string };
      const manifestRef = ctx.job.spec.manifest as { url: string; sha256: string };
      const ledgerTable = String(ctx.job.spec.ledgerTable ?? "_takoform_migrations");

      const manifest = await ctx.artifacts.fetchManifest(manifestRef);

      // Validate .sql extension and strictly ascending unsigned UTF-8 code-point order.
      for (let i = 0; i < manifest.files.length; i += 1) {
        const currentPath = manifest.files[i]!.path;
        if (!currentPath.endsWith(".sql")) {
          throw new EdgeV2PortError(
            "migration_order_invalid",
            customerText`Migration path ${currentPath} must end with .sql`,
            "none",
          );
        }
        if (i > 0) {
          const prevPath = manifest.files[i - 1]!.path;
          if (
            Buffer.compare(Buffer.from(prevPath, "utf8"), Buffer.from(currentPath, "utf8")) >= 0
          ) {
            throw new EdgeV2PortError(
              "migration_order_invalid",
              customerText`Migration paths must be strictly ascending (${prevPath} >= ${currentPath})`,
              "none",
            );
          }
        }
      }

      return withDbLock(ctx.job.organization, dbRef.resourceUid, () => {
        const handle = openHandle(ctx.job.organization, dbRef.resourceUid, false);
        if (!handle) {
          throw new EdgeV2PortError(
            "target_unavailable",
            customerText`The database of this migration does not exist`,
          );
        }

        const { db } = handle;
        const tableSql = quoteIdent(ledgerTable);
        db.exec(
          `CREATE TABLE IF NOT EXISTS ${tableSql} (path TEXT PRIMARY KEY, sha256 TEXT NOT NULL, applied_at TEXT NOT NULL)`,
        );

        const applied = readLedger(db, ledgerTable);
        if (manifest.files.length < applied.length) {
          throw new EdgeV2PortError(
            "migration_history_mismatch",
            customerText`The migration manifest omits migrations that were already applied`,
            "none",
          );
        }
        for (let i = 0; i < applied.length; i += 1) {
          const prev = applied[i]!;
          const entry = manifest.files[i]!;
          if (prev.path !== entry.path || prev.sha256 !== entry.sha256) {
            throw new EdgeV2PortError(
              "migration_history_mismatch",
              customerText`Applied migration ${i + 1} (${prev.path}) does not match the manifest`,
              "none",
            );
          }
        }

        const pending = manifest.files.slice(applied.length);
        for (const file of pending) {
          // Fail closed on transactional: false — never silently substitute PRAGMA defer_foreign_keys = ON.
          if (file.transactional === false) {
            throw new EdgeV2PortError(
              "unsupported_non_transactional_migration",
              customerText`Migration ${file.path} asks to run without a transaction, which is not supported`,
              "none",
            );
          }
        }

        const decoder = new TextDecoder("utf-8", { fatal: true });
        for (let offset = 0; offset < pending.length; offset += 1) {
          const file = pending[offset]!;
          let sqlText: string;
          try {
            sqlText = decoder.decode(file.bytes);
          } catch {
            throw new EdgeV2PortError(
              "migration_sql_failed",
              customerText`Migration ${file.path} is not valid UTF-8`,
              offset === 0 ? "none" : "partial",
            );
          }
          let statements: string[];
          try {
            statements = splitSqlStatements(sqlText);
          } catch {
            throw new EdgeV2PortError(
              "migration_sql_failed",
              customerText`The SQL of migration ${file.path} cannot be split into statements`,
              offset === 0 ? "none" : "partial",
            );
          }

          handle.guard.runHost(() => db.exec("BEGIN IMMEDIATE"));
          let statement = 0;
          try {
            let deferredForeignKeys = false;
            for (const [index, stmt] of statements.entries()) {
              statement = index + 1;
              const kw = leadingSqlKeyword(stmt);
              if (
                DISALLOWED_FIRST_TOKENS.has(kw) ||
                DISALLOWED_TX_TOKENS.has(kw) ||
                /\bload_extension\s*\(/i.test(stmt)
              ) {
                throw new Error(`Disallowed SQL statement in transactional migration: ${kw}`);
              }
              if (
                /^PRAGMA\s+defer_foreign_keys\s*=\s*ON$/i.test(stripLeadingSqlComments(stmt).trim())
              ) {
                if (index !== 0) {
                  throw new Error("Deferred foreign keys must be the first migration statement");
                }
                // Only this fixed host statement may defer checks, and only
                // within this migration transaction.
                handle.guard.runHost(() => db.exec("PRAGMA defer_foreign_keys = ON"));
                deferredForeignKeys = true;
                continue;
              }
              const prepared = db.prepare(stmt);
              if (hasTrailingSql(stmt.slice(prepared.sourceSQL.length))) {
                throw new Error("Migration statement contained unexpected trailing SQL");
              }
              prepared.run();
              if (!db.isTransaction) {
                throw new Error("Migration exited host transaction");
              }
            }
            if (deferredForeignKeys && db.prepare("PRAGMA foreign_key_check").get()) {
              throw new Error("Migration violates foreign key constraints");
            }
            db.prepare(`INSERT INTO ${tableSql} (path, sha256, applied_at) VALUES (?, ?, ?)`).run(
              file.path,
              file.sha256,
              new Date(ctx.now()).toISOString(),
            );
            handle.guard.runHost(() => db.exec("COMMIT"));
            options.meters?.record(
              ctx.job.organization,
              ctx.job.resourceUid,
              STORAGE_WRITES_METER,
              Math.max(1, statements.length),
              ctx.now(),
            );
          } catch (error) {
            try {
              if (db.isTransaction) {
                handle.guard.runHost(() => db.exec("ROLLBACK"));
              }
            } catch {
              // Ignore rollback error
            }
            const { reason, cause } = sqlRefusal(error);
            throw new EdgeV2PortError(
              "migration_sql_failed",
              customerText`Migration ${file.path} failed at statement ${statement} of ${statements.length} (${reason}) and was rolled back`,
              offset === 0 ? "none" : "partial",
              { cause },
            );
          }
        }

        const finalLedger = readLedger(db, ledgerTable);
        const last = finalLedger.at(-1) ?? null;
        return {
          observed: {
            exists: true,
            manifestSha256: manifest.sha256,
            appliedCount: finalLedger.length,
            lastAppliedPath: last?.path ?? null,
            lastAppliedSha256: last?.sha256 ?? null,
            capabilities: { nonTransactionalDdl: false },
          },
          output: {
            databaseResourceUid: dbRef.resourceUid,
            ledgerTable,
            appliedCount: finalLedger.length,
          },
          observedAt: new Date(ctx.now()).toISOString(),
        };
      });
    },

    async observeMigration(organization: string, resource: Resource): Promise<Observation> {
      const dbRef = resource.spec.database as { resourceUid: string };
      const manifestRef = resource.spec.manifest as { url: string; sha256: string } | undefined;
      const ledgerTable = String(resource.spec.ledgerTable ?? "_takoform_migrations");
      const handle = openHandle(organization, dbRef.resourceUid, false);
      if (!handle) {
        return {
          observed: { exists: false },
          output: {},
          observedAt: new Date(now()).toISOString(),
        };
      }
      const rows = readLedger(handle.db, ledgerTable);
      const last = rows.at(-1) ?? null;
      return {
        observed: {
          exists: true,
          ...(manifestRef?.sha256 ? { manifestSha256: manifestRef.sha256 } : {}),
          appliedCount: rows.length,
          lastAppliedPath: last?.path ?? null,
          lastAppliedSha256: last?.sha256 ?? null,
          capabilities: { nonTransactionalDdl: false },
        },
        output: {
          databaseResourceUid: dbRef.resourceUid,
          ledgerTable,
          appliedCount: rows.length,
        },
        observedAt: new Date(now()).toISOString(),
      };
    },

    async exportSnapshot(organization: string, resourceUid: string): Promise<Uint8Array | null> {
      const handle = openHandle(organization, resourceUid, false);
      if (!handle) return null;
      const tempPath = join(dir, `.export-${randomUUID()}.sqlite`);
      try {
        handle.guard.runHost(
          () => {
            handle.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
            handle.db.exec(`VACUUM INTO '${tempPath.replaceAll("'", "''")}'`);
          },
          { allowAttach: true },
        );
        return new Uint8Array(readFileSync(tempPath));
      } finally {
        rmSync(tempPath, { force: true });
      }
    },
  };
}
