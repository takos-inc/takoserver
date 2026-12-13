import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { constants, DatabaseSync } from "node:sqlite";
import { ValidatedMigrationSet } from "./migration-set.ts";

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
  const supplied = params === undefined ? [] : (params as unknown[]);
  const values: Bound[] = [];
  for (let index = 0; index < supplied.length; index++) {
    if (!Object.hasOwn(supplied, index)) throw new TypeError("sparse SQL parameters");
    values.push(bound(supplied[index]));
  }
  return { sql, params: values };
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
]);
const migrationReadPragmas = new Set([
  "table_info",
  "foreign_key_list",
  "index_list",
  "index_info",
]);

export class NativeSqliteDatabase {
  private readonly db: DatabaseSync;
  private readonly file: string;
  private internalTransaction = false;
  private internalLedger = false;
  private maintenance = false;
  private migration = false;
  private migrationDeferSyntax = false;
  private migrationStepping = false;
  private alterTable: string | null = null;
  private topLevelWrite = false;
  private constructor(db: DatabaseSync, file: string) {
    this.db = db;
    this.file = file;
    db.enableDefensive(true);
    if (!existsSync(`${file}.fence`)) db.exec("PRAGMA journal_mode=WAL");
    db.exec("PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON");
    db.setAuthorizer((action, arg1, arg2, database, source) => {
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
        if (name && migrationReadPragmas.has(name) && arg2?.toLowerCase() !== "_takos_migrations")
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
    if (existsSync(`${path}.fence`))
      throw error("backend_unavailable", "database placement is fenced");
    try {
      closeSync(openSync(path, "wx", 0o600));
    } catch {
      throw error("backend_unavailable", "database exists or cannot be created");
    }
    const db = new DatabaseSync(path);
    try {
      db.exec("CREATE TABLE _takos_migrations(path TEXT PRIMARY KEY, hash TEXT NOT NULL)");
      return new NativeSqliteDatabase(db, path);
    } catch (e) {
      db.close();
      throw e;
    }
  }
  static open(root: string, uid: string): NativeSqliteDatabase {
    const path = NativeSqliteDatabase.path(root, uid);
    if (!existsSync(path)) throw error("backend_unavailable", "database absent");
    const db = new DatabaseSync(path);
    try {
      return new NativeSqliteDatabase(db, path);
    } catch (error) {
      db.close();
      throw error;
    }
  }
  close(): void {
    this.db.close();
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
      bytes = readFileSync(temporary);
    } finally {
      this.maintenance = false;
      if (existsSync(temporary)) unlinkSync(temporary);
    }
    if (bytes.length > 64 * 1024 * 1024)
      throw error("backend_unavailable", "snapshot exceeds initial in-memory export bound");
    const copy = Uint8Array.from(bytes);
    return { bytes: copy, sha256: createHash("sha256").update(copy).digest("hex") };
  }

  static restore(
    root: string,
    uid: string,
    snapshot: Uint8Array,
    expectedSha256: string,
  ): NativeSqliteDatabase {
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
      const rows = probe.prepare("SELECT path, hash FROM _takos_migrations").all() as {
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
    } catch (e) {
      throw e instanceof Error && e.name === "backend_unavailable"
        ? e
        : error("backend_unavailable", e instanceof Error ? e.message : String(e));
    } finally {
      probe.close();
    }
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
    return NativeSqliteDatabase.open(root, uid);
  }

  private tx(sql: "BEGIN IMMEDIATE" | "COMMIT" | "ROLLBACK"): void {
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
      } catch {
        // Resolve any truncated token and report the complete parser error.
      }
      this.alterTable = null;
    }
    return this.db.prepare(sql.slice(offset));
  }
  private migrationSql(sql: string): void {
    if (sql.includes("\0")) throw error("sql_error", "NUL in migration");
    this.migration = true;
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
          // No migration results are returned to the caller.
        }
        this.migrationStepping = false;
        offset = statementStart(sql, offset + consumed);
      }
    } finally {
      this.alterTable = null;
      this.migrationStepping = false;
      this.migration = false;
      this.migrationDeferSyntax = false;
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
      this.checkFence();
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
      this.checkFence();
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
      this.checkFence();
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
      this.migrationSql(sql);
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
        if (applied.length === index) {
          this.migrationSql(set.sqlAt(index));
          this.internalLedger = true;
          this.db
            .prepare("INSERT INTO _takos_migrations(path, hash) VALUES (?, ?)")
            .run(target.path, target.sha256);
          this.internalLedger = false;
        }
        this.tx("COMMIT");
      } catch (e) {
        this.migration = false;
        this.internalLedger = false;
        if (this.db.isTransaction) this.tx("ROLLBACK");
        if (e instanceof Error && e.name === "migration_history_conflict") throw e;
        if (mapped(e).name === "busy") throw error("database_busy", "migration writer lock");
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
