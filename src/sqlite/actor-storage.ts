import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, constants } from "node:sqlite";
import type { EdgeSqlValue, Row, SqlResult, Statement } from "./native.ts";

import { serializedSqlResultBytes, serializedTransactionBytes } from "./result-size.ts";

type Bound = null | number | string | Buffer;
const bytes = (value: string) => Buffer.byteLength(value, "utf8");
const fail = (name: string, message: string): Error => Object.assign(new Error(message), { name });
const validText = (value: string) => value.isWellFormed();
const systemTable = (name: string) => {
  const lower = name.toLowerCase();
  return (
    lower.startsWith("_takos_") ||
    lower.startsWith("sqlite_temp_") ||
    lower === "sqlite_master" ||
    lower === "sqlite_schema"
  );
};
const introspectionSyntax = (sql: string): boolean => {
  const match =
    /^\s*PRAGMA\s+(?:main\.)?(?:table_info|foreign_key_list|index_list|index_info)\s*\(\s*(?:'([A-Za-z_][A-Za-z0-9_]*)'|"([A-Za-z_][A-Za-z0-9_]*)"|([A-Za-z_][A-Za-z0-9_]*))\s*\)\s*;?\s*$/i.exec(
      sql,
    );
  return !!match && !systemTable(match[1] ?? match[2] ?? match[3] ?? "");
};
const introspection = new Set(["table_info", "foreign_key_list", "index_list", "index_info"]);

function bind(value: unknown): Bound {
  if (value === null) return null;
  if (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Math.abs(value) <= Number.MAX_SAFE_INTEGER
  )
    return Object.is(value, -0) ? 0 : value;
  if (typeof value === "string" && validText(value) && bytes(value) <= 1_000_000) return value;
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).length === 2 &&
    "encoding" in value &&
    value.encoding === "base64" &&
    "data" in value &&
    typeof value.data === "string" &&
    /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value.data)
  ) {
    const result = Buffer.from(value.data, "base64");
    if (result.length <= 1_000_000 && result.toString("base64") === value.data) return result;
  }
  throw fail("invalid_sql", "invalid SQL parameter");
}

function toValue(value: unknown): EdgeSqlValue {
  if (value === null) return null;
  if (typeof value === "bigint") {
    if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < -BigInt(Number.MAX_SAFE_INTEGER))
      throw fail("numeric_out_of_range", "numeric result out of range");
    return Number(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER)
      throw fail("numeric_out_of_range", "numeric result out of range");
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === "string" && validText(value) && bytes(value) <= 1_000_000) return value;
  if (value instanceof Uint8Array && value.length <= 1_000_000)
    return { encoding: "base64", data: Buffer.from(value).toString("base64") };
  throw fail("result_too_large", "result value too large");
}

// Reject statement tails and named/mixed placeholders without inspecting literals.
function inspect(sql: string): { count: number; first: string } {
  if (!sql || !validText(sql) || bytes(sql) > 100_000)
    throw fail("invalid_sql", "invalid SQL text");
  let i = 0,
    content = false,
    ended = false,
    count = 0,
    style = "";
  const numbers = new Set<number>();
  let first = "";
  while (i < sql.length) {
    const c = sql[i] ?? "";
    const n = sql[i + 1] ?? "";
    if (/\s/u.test(c)) {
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
      if (end < 0) throw fail("invalid_sql", "unterminated comment");
      i = end + 2;
      continue;
    }
    if (c === ";") {
      if (content) ended = true;
      i++;
      continue;
    }
    if (ended) throw fail("invalid_sql", "multiple SQL statements");
    if (!content) first = /^[A-Za-z]+/.exec(sql.slice(i))?.[0]?.toUpperCase() ?? "";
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
      if (!closed) throw fail("invalid_sql", "unterminated quote");
      continue;
    }
    if (c === ":" || c === "@" || c === "$") throw fail("invalid_sql", "named placeholder");
    if (c === "?") {
      i++;
      const start = i;
      while (/[0-9]/.test(sql[i] ?? "")) i++;
      const numbered = i > start;
      if (style && style !== (numbered ? "numbered" : "bare"))
        throw fail("invalid_sql", "mixed placeholders");
      style = numbered ? "numbered" : "bare";
      if (numbered) {
        const number = Number(sql.slice(start, i));
        if (!Number.isInteger(number) || number < 1 || number > 100)
          throw fail("invalid_sql", "invalid placeholder");
        numbers.add(number);
        count = Math.max(count, number);
      } else count++;
      continue;
    }
    i++;
  }
  if (!content || (style === "numbered" && numbers.size !== count))
    throw fail("invalid_sql", "invalid SQL statement");
  return { count, first };
}

function normalizeError(value: unknown): Error {
  if (
    value instanceof Error &&
    [
      "invalid_sql",
      "constraint_violation",
      "numeric_out_of_range",
      "result_too_large",
      "storage_full",
      "busy",
      "backend_unavailable",
    ].includes(value.name)
  )
    return value;
  const message = value instanceof Error ? value.message : String(value);
  if (/SQLITE_(CONSTRAINT|FOREIGNKEY)|constraint failed/i.test(message))
    return fail("constraint_violation", message);
  if (/SQLITE_(BUSY|LOCKED)|database is locked|database is busy/i.test(message))
    return fail("busy", message);
  if (/SQLITE_FULL|database or disk is full/i.test(message)) return fail("storage_full", message);
  return fail("invalid_sql", message);
}

export class ActorSqliteStore {
  private readonly db: DatabaseSync;
  readonly file: string;
  private internalTx = false;
  private deferAllowed = false;
  private readonlyMode = false;
  private schemaDdl = false;
  private wrote = false;
  private constructor(file: string, db: DatabaseSync) {
    this.file = file;
    this.db = db;
    db.enableDefensive(true);
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON");
    db.setAuthorizer((action, arg1, arg2, database, source) => {
      const table = (arg1 ?? "").toLowerCase();
      const secondary = (arg2 ?? "").toLowerCase();
      if (database && database.toLowerCase() !== "main") return constants.SQLITE_DENY;
      if (action === constants.SQLITE_TRANSACTION && this.internalTx) return constants.SQLITE_OK;
      if (
        [
          constants.SQLITE_TRANSACTION,
          constants.SQLITE_SAVEPOINT,
          constants.SQLITE_ATTACH,
          constants.SQLITE_DETACH,
          constants.SQLITE_REINDEX,
          constants.SQLITE_ANALYZE,
        ].includes(action)
      )
        return constants.SQLITE_DENY;
      if (action === constants.SQLITE_PRAGMA) {
        if (this.deferAllowed && table === "defer_foreign_keys") return constants.SQLITE_OK;
        if (introspection.has(table) && !systemTable(secondary)) return constants.SQLITE_OK;
        // FTS5 internal read, not available to top-level statements.
        if (source && table === "data_version") return constants.SQLITE_OK;
        return constants.SQLITE_DENY;
      }
      if (
        action === constants.SQLITE_FUNCTION &&
        (secondary === "load_extension" || secondary.startsWith("pragma_"))
      )
        return constants.SQLITE_DENY;
      if (
        action === constants.SQLITE_READ &&
        (table === "sqlite_master" || table === "sqlite_schema") &&
        !systemTable(secondary)
      )
        return constants.SQLITE_OK;
      if (
        this.schemaDdl &&
        (table === "sqlite_master" || table === "sqlite_schema") &&
        [constants.SQLITE_INSERT, constants.SQLITE_UPDATE, constants.SQLITE_DELETE].includes(action)
      )
        return constants.SQLITE_OK;
      if (
        systemTable(table) ||
        systemTable(secondary) ||
        table.startsWith("sqlite_temp_") ||
        secondary.startsWith("sqlite_temp_")
      )
        return constants.SQLITE_DENY;
      if (
        [constants.SQLITE_INSERT, constants.SQLITE_UPDATE, constants.SQLITE_DELETE].includes(
          action,
        ) &&
        !source
      ) {
        if (this.readonlyMode) return constants.SQLITE_DENY;
        this.wrote = true;
      }
      if (
        this.readonlyMode &&
        [
          constants.SQLITE_CREATE_TABLE,
          constants.SQLITE_CREATE_INDEX,
          constants.SQLITE_CREATE_TRIGGER,
          constants.SQLITE_CREATE_VIEW,
          constants.SQLITE_CREATE_VTABLE,
          constants.SQLITE_ALTER_TABLE,
          constants.SQLITE_DROP_TABLE,
          constants.SQLITE_DROP_INDEX,
          constants.SQLITE_DROP_TRIGGER,
          constants.SQLITE_DROP_VIEW,
          constants.SQLITE_DROP_VTABLE,
        ].includes(action)
      )
        return constants.SQLITE_DENY;
      if (
        [
          constants.SQLITE_CREATE_TEMP_TABLE,
          constants.SQLITE_CREATE_TEMP_INDEX,
          constants.SQLITE_CREATE_TEMP_TRIGGER,
          constants.SQLITE_CREATE_TEMP_VIEW,
          constants.SQLITE_DROP_TEMP_TABLE,
          constants.SQLITE_DROP_TEMP_INDEX,
          constants.SQLITE_DROP_TEMP_TRIGGER,
          constants.SQLITE_DROP_TEMP_VIEW,
        ].includes(action)
      )
        return constants.SQLITE_DENY;
      if (action === constants.SQLITE_CREATE_VTABLE && secondary !== "fts5")
        return constants.SQLITE_DENY;
      return constants.SQLITE_OK;
    });
  }

  static path(root: string, namespaceUid: string, actorId: string): string {
    if (!namespaceUid || !actorId || !validText(namespaceUid) || !validText(actorId))
      throw new TypeError("invalid actor identity");
    const namespace = createHash("sha256").update(namespaceUid).digest("hex");
    const actor = createHash("sha256").update(actorId).digest("hex");
    return join(root, namespace, `${actor}.sqlite`);
  }
  static open(root: string, namespaceUid: string, actorId: string): ActorSqliteStore {
    const file = ActorSqliteStore.path(root, namespaceUid, actorId);
    mkdirSync(join(root, createHash("sha256").update(namespaceUid).digest("hex")), {
      recursive: true,
      mode: 0o700,
    });
    return new ActorSqliteStore(file, new DatabaseSync(file));
  }
  static deleteNamespace(root: string, namespaceUid: string): void {
    const namespace = createHash("sha256").update(namespaceUid).digest("hex");
    rmSync(join(root, namespace), { recursive: true, force: true });
  }
  static exists(root: string, namespaceUid: string, actorId: string): boolean {
    return existsSync(ActorSqliteStore.path(root, namespaceUid, actorId));
  }
  close(): void {
    this.db.close();
  }

  private tx(sql: "BEGIN IMMEDIATE" | "COMMIT" | "ROLLBACK"): void {
    this.internalTx = true;
    try {
      this.db.exec(sql);
    } finally {
      this.internalTx = false;
    }
  }
  private run(
    sql: string,
    params: EdgeSqlValue[] | undefined,
    readonlyMode: boolean,
  ): { result: SqlResult; resultBytes: number } {
    const metadata = inspect(sql);
    if (
      [
        "BEGIN",
        "COMMIT",
        "END",
        "ROLLBACK",
        "SAVEPOINT",
        "RELEASE",
        "ATTACH",
        "DETACH",
        "VACUUM",
        "REINDEX",
        "EXPLAIN",
      ].includes(metadata.first)
    )
      throw fail("invalid_sql", "prohibited SQL statement");
    const values = params === undefined ? [] : params;
    if (!Array.isArray(values) || values.length > 100 || metadata.count !== values.length)
      throw fail("invalid_sql", "invalid SQL parameters");
    const bound = values.map(bind);
    this.deferAllowed =
      /^\s*PRAGMA\s+defer_foreign_keys\s*=\s*(?:ON|OFF|TRUE|FALSE|1|0)\s*;?\s*$/i.test(sql);
    if (metadata.first === "PRAGMA" && !this.deferAllowed && !introspectionSyntax(sql))
      throw fail("invalid_sql", "prohibited pragma");
    this.readonlyMode = readonlyMode;
    this.schemaDdl = ["CREATE", "ALTER", "DROP"].includes(metadata.first);
    this.wrote = false;
    try {
      const statement = this.db.prepare(sql);
      statement.setReadBigInts(true);
      const names = statement.columns().map((column) => column.name);
      if (
        names.length > 100 ||
        new Set(names).size !== names.length ||
        names.some((name) => !validText(name) || bytes(name) > 128)
      )
        throw fail("invalid_sql", "invalid result columns");
      const rows: Row[] = [];
      let rowsBytes = 0;
      if (names.length) {
        for (const raw of statement.iterate(...bound)) {
          if (rows.length >= 10_000) throw fail("result_too_large", "too many rows");
          const row: Row = Object.create(null);
          for (const name of names) row[name] = toValue(raw[name]);
          const rowBytes = bytes(JSON.stringify(row));
          if (rowBytes > 2_000_000) throw fail("result_too_large", "row too large");
          rows.push(row);
          rowsBytes += rowBytes + (rows.length > 1 ? 1 : 0);
          if (serializedSqlResultBytes(rowsBytes, 0) > 8_388_608)
            throw fail("result_too_large", "result too large");
        }
      } else statement.run(...bound);
      const rowsWritten = this.wrote
        ? Number((this.db.prepare("SELECT changes() AS n").get() as { n: number }).n)
        : 0;
      return {
        result: { rows, rowsWritten },
        resultBytes: serializedSqlResultBytes(rowsBytes, rowsWritten),
      };
    } finally {
      this.deferAllowed = false;
      this.schemaDdl = false;
      this.readonlyMode = false;
      this.wrote = false;
    }
  }
  async execute(sql: string, params?: EdgeSqlValue[]): Promise<SqlResult> {
    try {
      this.tx("BEGIN IMMEDIATE");
      const { result, resultBytes } = this.run(sql, params, false);
      if (resultBytes > 8_388_608) throw fail("result_too_large", "result too large");
      this.tx("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.tx("ROLLBACK");
      throw normalizeError(error);
    }
  }
  async query(sql: string, params?: EdgeSqlValue[]): Promise<SqlResult & { rowsWritten: 0 }> {
    try {
      this.tx("BEGIN IMMEDIATE");
      const { result, resultBytes } = this.run(sql, params, true);
      const output = { rows: result.rows, rowsWritten: 0 as const };
      if (resultBytes > 8_388_608) throw fail("result_too_large", "result too large");
      this.tx("ROLLBACK");
      return output;
    } catch (error) {
      if (this.db.isTransaction) this.tx("ROLLBACK");
      throw normalizeError(error);
    }
  }
  async transaction(statements: Statement[]): Promise<{ results: SqlResult[] }> {
    if (!Array.isArray(statements) || statements.length < 1 || statements.length > 100)
      throw fail("invalid_sql", "invalid statements");
    try {
      const inputs = statements.map((statement) => {
        if (
          !statement ||
          typeof statement !== "object" ||
          Array.isArray(statement) ||
          Reflect.ownKeys(statement).some((key) => key !== "sql" && key !== "params")
        )
          throw fail("invalid_sql", "invalid statement");
        return statement;
      });
      this.tx("BEGIN IMMEDIATE");
      const results: SqlResult[] = [];
      let resultsBytes = 0;
      for (const statement of inputs) {
        const { result, resultBytes } = this.run(statement.sql, statement.params, false);
        results.push(result);
        resultsBytes += resultBytes + (results.length > 1 ? 1 : 0);
        if (serializedTransactionBytes(resultsBytes) > 8_388_608)
          throw fail("result_too_large", "result too large");
      }
      this.tx("COMMIT");
      return { results };
    } catch (error) {
      if (this.db.isTransaction) this.tx("ROLLBACK");
      throw normalizeError(error);
    }
  }
}
