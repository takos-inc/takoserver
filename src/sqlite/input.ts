export type EdgeSqlBlobValue = { encoding: "base64"; data: string };
export type EdgeSqlValue = null | number | string | EdgeSqlBlobValue;
export type Statement = { sql: string; params?: EdgeSqlValue[] };
export type CapturedStatement = Required<Statement>;

const enc = new TextEncoder();
export const size = (s: string) => enc.encode(s).length;
const plain = (v: unknown): v is Record<string, unknown> =>
  v !== null &&
  typeof v === "object" &&
  [Object.prototype, null].includes(Object.getPrototypeOf(v));
export const utf8 = (s: string) => s.isWellFormed();

function parameter(v: unknown): EdgeSqlValue {
  if (v === null) return null;
  if (typeof v === "number") {
    if (!Number.isFinite(v) || Math.abs(v) > Number.MAX_SAFE_INTEGER)
      throw new TypeError("numeric parameter out of range");
    return Object.is(v, -0) ? 0 : v;
  }
  if (typeof v === "string") {
    if (v.length > 1_000_000 || !utf8(v) || size(v) > 1_000_000)
      throw new TypeError("invalid text parameter");
    return v;
  }
  if (
    plain(v) &&
    Reflect.ownKeys(v).length === 2 &&
    Object.hasOwn(v, "encoding") &&
    Object.hasOwn(v, "data") &&
    v.encoding === "base64"
  ) {
    const data = v.data;
    if (typeof data === "string" && data.length <= 1_333_336) {
      try {
        const bytes = atob(data);
        // The round trip also checks padding, unused bits and whitespace.
        if (bytes.length <= 1_000_000 && btoa(bytes) === data) return { encoding: "base64", data };
      } catch {
        // Invalid base64 is an argument error on every runtime.
      }
    }
  }
  throw new TypeError("invalid SQL parameter");
}

// Copy every caller-owned object before an asynchronous grant check or
// scheduling. Only the small, closed SQLiteDatabase value model may cross.
export function captureStatement(
  sql: unknown,
  params: unknown,
  extra: readonly unknown[] = [],
): CapturedStatement {
  if (extra.length) throw new TypeError("too many arguments");
  if (typeof sql !== "string" || sql.length > 100_000 || !utf8(sql) || size(sql) > 100_000)
    throw new TypeError("invalid SQL string");
  const supplied = params === undefined ? [] : params;
  if (!Array.isArray(supplied) || supplied.length > 100)
    throw new TypeError("invalid SQL parameters");
  const values: EdgeSqlValue[] = [];
  const count = supplied.length;
  for (let index = 0; index < count; index++) {
    if (!Object.hasOwn(supplied, index)) throw new TypeError("sparse SQL parameters");
    values.push(parameter(supplied[index]));
  }
  return { sql, params: values };
}

export function captureTransaction(
  statements: unknown,
  extra: readonly unknown[] = [],
): CapturedStatement[] {
  if (extra.length || !Array.isArray(statements) || !statements.length || statements.length > 100)
    throw new TypeError("invalid statements");
  const inputs: CapturedStatement[] = [];
  const count = statements.length;
  for (let index = 0; index < count; index++) {
    if (!Object.hasOwn(statements, index)) throw new TypeError("sparse SQL statements");
    const statement: unknown = statements[index];
    if (
      !plain(statement) ||
      !Object.hasOwn(statement, "sql") ||
      Reflect.ownKeys(statement).some((k) => k !== "sql" && k !== "params")
    )
      throw new TypeError("invalid statement");
    inputs.push(
      captureStatement(
        statement.sql,
        Object.hasOwn(statement, "params") ? statement.params : undefined,
      ),
    );
  }
  return inputs;
}

export function captureSqlCall(name: string, args: unknown[]): unknown[] {
  if (name === "transaction") return [captureTransaction(args[0], args.slice(1))];
  const { sql, params } = captureStatement(args[0], args[1], args.slice(2));
  return [sql, params];
}
