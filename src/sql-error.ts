import { SqlError } from "./ports.ts";

const MAX_CAUSE_HOPS = 6;

const TRANSIENT_DRIVER_CODE =
  /^(?:SQLITE_(?:BUSY|LOCKED|IOERR|PROTOCOL|NOMEM|INTERRUPT|CANTOPEN|FULL|CORRUPT)(?:_|$)|D1_(?:RESET|OVERLOAD|EXEC_TIMEOUT|STORAGE_OVERLOADED)$)/u;
const CONSTRAINT_DRIVER_CODE = /^SQLITE_CONSTRAINT(?:_|$)/u;
const INVALID_DRIVER_CODE = /^(?:SQLITE_(?:TOOBIG|MISUSE|MISMATCH|RANGE)(?:_|$)|D1_TYPE_ERROR$)/u;

const EXPLICIT_TRANSIENT_CODE_IN_MESSAGE =
  /\b(?:SQLITE_BUSY|SQLITE_LOCKED|SQLITE_IOERR|SQLITE_PROTOCOL|SQLITE_INTERRUPT|D1_RESET|D1_OVERLOAD|D1_EXEC_TIMEOUT|D1_STORAGE_OVERLOADED)\b/u;

const CONSTRAINT_SQL_MESSAGE =
  /\bSQLITE_CONSTRAINT(?:_[A-Z0-9_]+)?\b|\bconstraint:\s*|\b(?:UNIQUE|CHECK|FOREIGN\s+KEY|NOT\s+NULL|PRIMARY\s+KEY)\s+(?:constraint\s+)?failed\b|\bconstraint\s+(?:failed|violation)\b|\b(?:UNIQUE|CHECK|FOREIGN\s+KEY|NOT\s+NULL|PRIMARY\s+KEY)\s+constraint\b|\bduplicate\s+key\b/iu;

// Keep absent-table / closed-database errors as `"unavailable"` so unmigrated or
// disconnected storage stays distinct from malformed SQL syntax, binding, or size errors.
const INVALID_SQL_MESSAGE =
  /\b(?:SQLITE_TOOBIG|SQLITE_MISUSE|SQLITE_MISMATCH|SQLITE_RANGE|D1_TYPE_ERROR)\b|\bsyntax\s+error\b|\bincomplete\s+input\b|\bunrecognized\s+token\b|\bdatatype\s+mismatch\b|\bwrong\s+number\s+of\s+arguments\b|\bambiguous\s+column\s+name\b|\bstring\s+or\s+blob\s+too\s+big\b|\btoo\s+many\s+sql\s+variables\b/iu;

const PROSE_TRANSIENT_SQL_MESSAGE =
  /database(?:\s+table)?\s+is\s+(?:locked|busy)|\boverloaded\b|too\s+many\s+requests|temporarily\s+unavailable|service\s+unavailable|try\s+again|connection\s+(?:was\s+)?(?:reset|lost|closed)|network\s+connection\s+lost|database\s+connection\s+(?:was\s+)?reset|\btimed?\s*out\b|\btimeout\b|exceeded\s+(?:cpu|time|memory|duration)|cannot\s+start\s+a\s+transaction\s+within\s+a\s+transaction|disk\s+i\/o\s+error|\binternal\s+error\b/iu;

const STRUCTURAL_SCHEMA_SQL_MESSAGE =
  /\bno\s+such\s+(?:table|column|trigger|index|view|module)\b|\bhas\s+no\s+column\s+named\b|\btable\s+\S+\s+has\s+\d+\s+columns\b/iu;

/**
 * True when an error is a retryable/transient SQL backend unavailability failure
 * suitable for HTTP 503 + `Retry-After`, as opposed to a permanent structural
 * schema defect (e.g. `no such table:` / `no such column:`), which must surface
 * as HTTP 500 internal error.
 */
export function isTransientSqlUnavailable(error: unknown): error is SqlError {
  return (
    error instanceof SqlError &&
    error.code === "unavailable" &&
    !STRUCTURAL_SCHEMA_SQL_MESSAGE.test(error.message)
  );
}

function collectErrorChain(
  error: unknown,
  explicitCode?: string,
): { readonly message: string; readonly codes: readonly string[] } {
  const parts: string[] = [];
  const codes: string[] = [];
  if (typeof explicitCode === "string" && explicitCode.length > 0) {
    codes.push(explicitCode);
  }
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let hop = 0; hop <= MAX_CAUSE_HOPS && current !== undefined && current !== null; hop += 1) {
    if (typeof current === "object") {
      if (seen.has(current)) break;
      seen.add(current);
    }
    const part = current instanceof Error ? current.message : String(current);
    if (part.length > 0 && !parts.some((existing) => existing.includes(part))) {
      parts.push(part);
    }
    if (typeof current === "object" && "code" in current) {
      const candidate = (current as { code?: unknown }).code;
      if (typeof candidate === "string" && candidate.length > 0 && !codes.includes(candidate)) {
        codes.push(candidate);
      }
    }
    if (current instanceof Error) {
      current = current.cause;
    } else if (typeof current === "object" && "cause" in current) {
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return {
    message: parts.length > 0 ? parts.join(": ") : String(error),
    codes,
  };
}

/**
 * Normalize SQLite / Cloudflare D1 driver errors into `SqlError`.
 *
 * Priority order is security- and reliability-critical:
 * 1. Explicit transient driver codes (`SQLITE_BUSY`, `SQLITE_LOCKED`, `D1_RESET`, etc.)
 *    map to `"unavailable"` even if prose mentions words like "check".
 * 2. Constraint and D1 `RAISE(ABORT, 'constraint: ...')` trigger aborts map to `"constraint"`
 *    BEFORE prose transient words (e.g., `CHECK constraint failed: timeout > 0`).
 * 3. Permanent SQL syntax, binding, size, and type errors map to `"invalid"` (non-retryable).
 * 4. Prose transient conditions and unknown transport/readiness failures map to `"unavailable"`.
 */
export function classifySqlError(error: unknown, explicitCode?: string): SqlError {
  if (error instanceof SqlError) return error;
  const { message, codes } = collectErrorChain(error, explicitCode);

  for (const code of codes) {
    if (TRANSIENT_DRIVER_CODE.test(code)) return new SqlError("unavailable", message);
  }
  for (const code of codes) {
    if (CONSTRAINT_DRIVER_CODE.test(code)) return new SqlError("constraint", message);
  }
  for (const code of codes) {
    if (INVALID_DRIVER_CODE.test(code)) return new SqlError("invalid", message);
  }

  if (EXPLICIT_TRANSIENT_CODE_IN_MESSAGE.test(message)) {
    return new SqlError("unavailable", message);
  }
  if (CONSTRAINT_SQL_MESSAGE.test(message)) {
    return new SqlError("constraint", message);
  }
  if (INVALID_SQL_MESSAGE.test(message)) {
    return new SqlError("invalid", message);
  }
  if (PROSE_TRANSIENT_SQL_MESSAGE.test(message)) {
    return new SqlError("unavailable", message);
  }

  return new SqlError("unavailable", message);
}
