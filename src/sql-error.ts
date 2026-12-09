import { SqlError } from "./ports.ts";

const TRANSIENT_SQLITE_CODE =
  /^SQLITE_(?:BUSY|LOCKED|IOERR|PROTOCOL|NOMEM|INTERRUPT|CANTOPEN|FULL|CORRUPT)(?:_|$)/u;
const CONSTRAINT_SQLITE_CODE = /^SQLITE_CONSTRAINT(?:_|$)/u;

const TRANSIENT_SQL_MESSAGE =
  /\b(?:SQLITE_BUSY|SQLITE_LOCKED|SQLITE_IOERR|SQLITE_PROTOCOL|SQLITE_INTERRUPT|D1_RESET|D1_OVERLOAD|D1_EXEC_TIMEOUT|D1_STORAGE_OVERLOADED)\b|database(?:\s+table)?\s+is\s+(?:locked|busy)|\boverloaded\b|too\s+many\s+requests|temporarily\s+unavailable|service\s+unavailable|try\s+again|connection\s+(?:was\s+)?(?:reset|lost|closed)|network\s+connection\s+lost|database\s+connection\s+(?:was\s+)?reset|\btimed?\s*out\b|\btimeout\b|exceeded\s+(?:cpu|time|memory|duration)|cannot\s+start\s+a\s+transaction\s+within\s+a\s+transaction|disk\s+i\/o\s+error|\binternal\s+error\b/iu;

const CONSTRAINT_SQL_MESSAGE =
  /\bSQLITE_CONSTRAINT(?:_[A-Z0-9_]+)?\b|\b(?:UNIQUE|CHECK|FOREIGN\s+KEY|NOT\s+NULL|PRIMARY\s+KEY)\s+(?:constraint\s+)?failed\b|\bconstraint\s+(?:failed|violation)\b|\b(?:UNIQUE|CHECK|FOREIGN\s+KEY|NOT\s+NULL|PRIMARY\s+KEY)\s+constraint\b|\bduplicate\s+key\b/iu;

// Keep absent-table / closed-database errors as `"unavailable"` so unmigrated or
// disconnected storage stays distinct from malformed SQL syntax.
const SYNTAX_SQL_MESSAGE =
  /\bsyntax\s+error\b|\bincomplete\s+input\b|\bunrecognized\s+token\b|\bdatatype\s+mismatch\b|\bwrong\s+number\s+of\s+arguments\b|\bambiguous\s+column\s+name\b/iu;

function extractSqlErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause;
  if (cause instanceof Error && cause.message && !error.message.includes(cause.message)) {
    return `${error.message}: ${cause.message}`;
  }
  return error.message;
}

function extractSqliteCode(error: unknown, explicitCode?: string): string | undefined {
  if (typeof explicitCode === "string" && explicitCode.length > 0) return explicitCode;
  if (error && typeof error === "object" && "code" in error) {
    const candidate = (error as { code?: unknown }).code;
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return undefined;
}

/**
 * Normalize SQLite / Cloudflare D1 driver errors into `SqlError`.
 *
 * Priority order is security- and reliability-critical:
 * 1. Transient busy/locked/overloaded/reset/timeout conditions map to `"unavailable"`
 *    even when a prose message happens to contain words like "check".
 * 2. Constraint and trigger-abort guards map to `"constraint"` (non-retryable).
 * 3. Permanent SQL syntax/datatype errors map to `"invalid"` (non-retryable).
 * 4. Unknown transport, closed-DB, or missing-table readiness failures default to `"unavailable"`.
 */
export function classifySqlError(error: unknown, explicitCode?: string): SqlError {
  if (error instanceof SqlError) return error;
  const message = extractSqlErrorMessage(error);
  const code = extractSqliteCode(error, explicitCode);

  if (code !== undefined) {
    if (TRANSIENT_SQLITE_CODE.test(code)) return new SqlError("unavailable", message);
    if (CONSTRAINT_SQLITE_CODE.test(code)) return new SqlError("constraint", message);
  }

  if (TRANSIENT_SQL_MESSAGE.test(message)) return new SqlError("unavailable", message);
  if (CONSTRAINT_SQL_MESSAGE.test(message)) return new SqlError("constraint", message);
  if (SYNTAX_SQL_MESSAGE.test(message)) return new SqlError("invalid", message);

  return new SqlError("unavailable", message);
}
