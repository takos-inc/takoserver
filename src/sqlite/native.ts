import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, constants } from "node:sqlite";

export type EdgeSqlBlobValue = { encoding: "base64"; data: string };
export type EdgeSqlValue = null | number | string | EdgeSqlBlobValue;
export type Row = Record<string, EdgeSqlValue>;
export type Statement = { sql: string; params?: EdgeSqlValue[] };
export type SqlResult = { rows: Row[]; rowsWritten: number };
type Bound = null | number | string | Buffer;
const enc = new TextEncoder();
const size = (s: string) => enc.encode(s).length;
const error = (name: string, message: string) => Object.assign(new Error(message), { name });
const plain = (v: unknown): v is Record<string, unknown> =>
  v !== null &&
  typeof v === "object" &&
  [Object.prototype, null].includes(Object.getPrototypeOf(v));
const utf8 = (s: string) =>
  !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(s);
const canonical = (v: unknown): string =>
  Array.isArray(v)
    ? `[${v.map(canonical).join(",")}]`
    : plain(v)
      ? `{${Object.keys(v)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
          .join(",")}}`
      : JSON.stringify(v);

function bound(v: unknown): Bound {
  if (v === null) return null;
  if (typeof v === "number") {
    if (!Number.isFinite(v) || Math.abs(v) > Number.MAX_SAFE_INTEGER)
      throw new TypeError("numeric parameter out of range");
    return Object.is(v, -0) ? 0 : v;
  }
  if (typeof v === "string") {
    if (!utf8(v) || size(v) > 1_000_000) throw new TypeError("invalid text parameter");
    return v;
  }
  if (
    plain(v) &&
    Object.keys(v).length === 2 &&
    v.encoding === "base64" &&
    typeof v.data === "string" &&
    /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(v.data)
  ) {
    const b = Buffer.from(v.data, "base64");
    if (b.length <= 1_000_000 && b.toString("base64") === v.data) return b;
  }
  throw new TypeError("invalid SQL parameter");
}

function input(sql: unknown, params: unknown): { sql: string; params: Bound[] } {
  if (typeof sql !== "string" || !utf8(sql) || size(sql) > 100_000)
    throw new TypeError("invalid SQL string");
  if (params !== undefined && (!Array.isArray(params) || params.length > 100))
    throw new TypeError("invalid SQL parameters");
  return { sql, params: (params ?? []).map(bound) };
}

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

function mapped(e: unknown): Error {
  if (
    e instanceof Error &&
    ["sql_error", "numeric_out_of_range", "busy", "backend_unavailable"].includes(e.name)
  )
    return e;
  if (
    e instanceof Error &&
    /SQLITE_(BUSY|LOCKED)|database is locked|database is busy/i.test(e.message)
  )
    return error("busy", e.message);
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
]);

export class NativeSqliteDatabase {
  private readonly db: DatabaseSync;
  private internalTransaction = false;
  private internalLedger = false;
  private migration = false;
  private topLevelWrite = false;
  private constructor(db: DatabaseSync) {
    this.db = db;
    db.enableDefensive(true);
    db.setAuthorizer((action, arg1, arg2, database, source) => {
      if (action === constants.SQLITE_TRANSACTION && this.internalTransaction)
        return constants.SQLITE_OK;
      // FTS5 itself reads data_version. A top-level PRAGMA is rejected below
      // before prepare; this authorizer exception serves only virtual-table internals.
      if (action === constants.SQLITE_PRAGMA && arg1?.toLowerCase() === "data_version")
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
          ? arg1.toLowerCase() === "_takos_migrations"
          : system.has(arg1.toLowerCase()) || arg1.toLowerCase().startsWith("pragma_"))
      )
        return constants.SQLITE_DENY;
      if (arg2 && system.has(arg2.toLowerCase())) return constants.SQLITE_DENY;
      if (action === constants.SQLITE_FUNCTION && arg2?.toLowerCase() === "load_extension")
        return constants.SQLITE_DENY;
      if (
        !source &&
        [constants.SQLITE_INSERT, constants.SQLITE_UPDATE, constants.SQLITE_DELETE].includes(action)
      )
        this.topLevelWrite = true;
      return constants.SQLITE_OK;
    });
  }

  static path(root: string, uid: string): string {
    if (typeof uid !== "string" || !uid || !utf8(uid)) throw new TypeError("invalid UID");
    return join(root, `${createHash("sha256").update(uid).digest("hex")}.sqlite`);
  }
  static create(root: string, uid: string): NativeSqliteDatabase {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const path = NativeSqliteDatabase.path(root, uid);
    try {
      closeSync(openSync(path, "wx", 0o600));
    } catch {
      throw error("backend_unavailable", "database exists or cannot be created");
    }
    const db = new DatabaseSync(path);
    try {
      db.exec("CREATE TABLE _takos_migrations(path TEXT PRIMARY KEY, hash TEXT NOT NULL)");
      return new NativeSqliteDatabase(db);
    } catch (e) {
      db.close();
      throw e;
    }
  }
  static open(root: string, uid: string): NativeSqliteDatabase {
    const path = NativeSqliteDatabase.path(root, uid);
    if (!existsSync(path)) throw error("backend_unavailable", "database absent");
    return new NativeSqliteDatabase(new DatabaseSync(path));
  }
  close(): void {
    this.db.close();
  }

  private tx(sql: "BEGIN IMMEDIATE" | "COMMIT" | "ROLLBACK"): void {
    this.internalTransaction = true;
    try {
      this.db.exec(sql);
    } finally {
      this.internalTransaction = false;
    }
  }
  private run(statement: { sql: string; params: Bound[] }): SqlResult {
    if (inspect(statement.sql) !== statement.params.length)
      throw error("sql_error", "parameter count mismatch");
    if (["PRAGMA", "EXPLAIN"].includes(initialKeyword(statement.sql)))
      throw error("sql_error", "prohibited SQL");
    try {
      this.topLevelWrite = false;
      const stmt = this.db.prepare(statement.sql);
      const topLevelWrite = this.topLevelWrite;
      stmt.setReadBigInts(true);
      const names = stmt.columns().map((c) => c.name);
      if (
        names.length > 100 ||
        new Set(names).size !== names.length ||
        names.some((n) => !utf8(n) || size(n) > 128)
      )
        throw error("sql_error", "invalid columns");
      const rows: Row[] = [];
      let resultBytes = size('{"rows":[],"rowsWritten":0}');
      if (names.length) {
        for (const raw of stmt.iterate(...statement.params)) {
          if (rows.length >= 10_000) throw error("sql_error", "too many rows");
          const row: Row = Object.create(null);
          for (const name of names) row[name] = value(raw[name]);
          const rowBytes = size(canonical(row));
          if (rowBytes > 2_000_000) throw error("sql_error", "row too large");
          resultBytes += rowBytes + (rows.length ? 1 : 0);
          if (resultBytes > 8_388_608) throw error("sql_error", "result too large");
          rows.push(row);
        }
      } else stmt.run(...statement.params);
      const writes = this.db.prepare("SELECT changes() AS n").get() as { n: number };
      const rowsWritten = topLevelWrite ? writes.n : 0;
      return { rows, rowsWritten };
    } catch (e) {
      throw mapped(e);
    }
  }
  async execute(sql: string, params?: EdgeSqlValue[], ...extra: never[]): Promise<SqlResult> {
    if (extra.length) throw new TypeError("too many arguments");
    const statement = input(sql, params);
    try {
      this.tx("BEGIN IMMEDIATE");
      const result = this.run(statement);
      if (size(canonical(result)) > 8_388_608) throw error("sql_error", "result too large");
      this.tx("COMMIT");
      return result;
    } catch (e) {
      if (this.db.isTransaction) this.tx("ROLLBACK");
      throw mapped(e);
    }
  }
  async query(
    sql: string,
    params?: EdgeSqlValue[],
    ...extra: never[]
  ): Promise<SqlResult & { rowsWritten: 0 }> {
    if (extra.length) throw new TypeError("too many arguments");
    const statement = input(sql, params);
    try {
      this.tx("BEGIN IMMEDIATE");
      const result = this.run(statement);
      const output = { rows: result.rows, rowsWritten: 0 as const };
      if (size(canonical(output)) > 8_388_608) throw error("sql_error", "result too large");
      this.tx("ROLLBACK");
      return output;
    } catch (e) {
      if (this.db.isTransaction) this.tx("ROLLBACK");
      throw mapped(e);
    }
  }
  async transaction(statements: Statement[], ...extra: never[]): Promise<{ results: SqlResult[] }> {
    if (extra.length || !Array.isArray(statements) || !statements.length || statements.length > 100)
      throw new TypeError("invalid statements");
    const inputs = statements.map((s) => {
      if (
        !plain(s) ||
        !Object.hasOwn(s, "sql") ||
        Object.keys(s).some((k) => k !== "sql" && k !== "params")
      )
        throw new TypeError("invalid statement");
      return input(s.sql, s.params);
    });
    try {
      this.tx("BEGIN IMMEDIATE");
      const results: SqlResult[] = [];
      for (const item of inputs) {
        results.push(this.run(item));
        if (size(canonical({ results })) > 8_388_608) throw error("sql_error", "result too large");
      }
      this.tx("COMMIT");
      return { results };
    } catch (e) {
      if (this.db.isTransaction) this.tx("ROLLBACK");
      throw mapped(e);
    }
  }

  // Administrative migration entrypoint. The caller owns manifest validation,
  // authorization and sequencing. No migration SQL is accepted from a Worker.
  applyMigration(path: string, hash: string, sql: string): void {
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
      this.migration = true;
      this.db.exec(sql);
      this.migration = false;
      this.internalLedger = true;
      this.db.prepare("INSERT INTO _takos_migrations(path, hash) VALUES (?, ?)").run(path, hash);
      this.internalLedger = false;
      this.tx("COMMIT");
    } catch (e) {
      this.migration = false;
      this.internalLedger = false;
      if (this.db.isTransaction) this.tx("ROLLBACK");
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
}
