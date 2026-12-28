import { constants, DatabaseSync } from "node:sqlite";

const READ_ONLY_INSPECTION_PRAGMAS = new Set([
  "table_info",
  "table_xinfo",
  "table_list",
  "index_list",
  "index_info",
  "index_xinfo",
  "foreign_key_list",
  "foreign_key_check",
  "collation_list",
  "function_list",
  "module_list",
  "pragma_list",
  "compile_options",
  "integrity_check",
  "quick_check",
]);

const READ_ONLY_STATUS_PRAGMAS = new Set([
  "foreign_keys",
  "encoding",
  "page_size",
  "page_count",
  "freelist_count",
  "data_version",
  "schema_version",
  "journal_mode",
  "synchronous",
  "busy_timeout",
  "defer_foreign_keys",
]);

const SAFE_RW_PRAGMAS = new Set([
  "user_version",
  "application_id",
  "case_sensitive_like",
  "recursive_triggers",
]);

const SAFE_TABLE_VALUED_PRAGMAS = new Set([
  ...READ_ONLY_INSPECTION_PRAGMAS,
  ...READ_ONLY_STATUS_PRAGMAS,
  ...SAFE_RW_PRAGMAS,
]);

const ALLOWED_VTABLE_MODULES = new Set([
  "fts5",
  "fts4",
  "fts3",
  "fts5vocab",
  "fts4aux",
  "fts3tokenize",
  "rtree",
  "rtree_i32",
  "geopoly",
]);

export interface TenantSqliteGuard {
  /** Runs trusted synchronous host SQLite statements (host transactions, export VACUUM INTO). */
  runHost<T>(fn: () => T, options?: { readonly allowAttach?: boolean }): T;
}

/**
 * Opens a SQLite handle with extensions permanently disabled, defensive mode enabled,
 * and ATTACH limit locked to 0.
 */
export function openHardenedSqlite(path: string): DatabaseSync {
  const db = new DatabaseSync(path, {
    allowExtension: false,
    defensive: true,
    limits: { attach: 0 },
  });
  db.enableDefensive(true);
  db.enableLoadExtension(false);
  db.limits.attach = 0;
  return db;
}

/** Returns true iff a PRAGMA invocation is safe for untrusted tenant SQL. */
export function isAllowedTenantPragma(name: string, hasValueArg: boolean): boolean {
  const lower = name.toLowerCase();
  if (READ_ONLY_INSPECTION_PRAGMAS.has(lower)) return true;
  if (SAFE_RW_PRAGMAS.has(lower)) return true;
  if (READ_ONLY_STATUS_PRAGMAS.has(lower)) return !hasValueArg;
  return false;
}

/**
 * Installs a SQLite C-level authorizer blocking ATTACH, DETACH, load_extension,
 * transaction control, unsafe PRAGMAs/pragma_* virtual tables, non-main/temp DB access,
 * and unknown virtual table modules for all non-host SQL execution.
 */
export function installTenantSqliteAuthorizer(db: DatabaseSync): TenantSqliteGuard {
  let hostPrivileged = false;

  db.setAuthorizer((actionCode, arg1, arg2, dbName, triggerOrView) => {
    if (hostPrivileged && triggerOrView === null) return constants.SQLITE_OK;

    // SQLITE_ALTER_TABLE puts the schema in arg1 and the column being dropped
    // in dbName. A local DROP COLUMN must not be mistaken for attached DB SQL.
    if (actionCode === constants.SQLITE_ALTER_TABLE) {
      if (arg1 !== "main" && arg1 !== "temp") return constants.SQLITE_DENY;
    } else if (dbName !== null && dbName !== "main" && dbName !== "temp") {
      return constants.SQLITE_DENY;
    }

    if (
      actionCode === constants.SQLITE_ATTACH ||
      actionCode === constants.SQLITE_DETACH ||
      actionCode === constants.SQLITE_TRANSACTION ||
      actionCode === constants.SQLITE_SAVEPOINT
    ) {
      return constants.SQLITE_DENY;
    }

    if (actionCode === constants.SQLITE_FUNCTION) {
      const fnName = (arg2 ?? arg1 ?? "").toLowerCase();
      if (fnName === "load_extension") return constants.SQLITE_DENY;
    }

    if (actionCode === constants.SQLITE_PRAGMA) {
      if (arg1 === null || !isAllowedTenantPragma(arg1, arg2 !== null)) {
        return constants.SQLITE_DENY;
      }
    }

    if (actionCode === constants.SQLITE_READ && arg1 !== null) {
      const lowerTable = arg1.toLowerCase();
      if (lowerTable.startsWith("pragma_")) {
        const pragmaName = lowerTable.slice("pragma_".length);
        if (!SAFE_TABLE_VALUED_PRAGMAS.has(pragmaName)) {
          return constants.SQLITE_DENY;
        }
      }
    }

    if (actionCode === constants.SQLITE_CREATE_VTABLE) {
      const moduleName = (arg2 ?? "").toLowerCase();
      if (!ALLOWED_VTABLE_MODULES.has(moduleName)) {
        return constants.SQLITE_DENY;
      }
    }

    return constants.SQLITE_OK;
  });

  return {
    runHost<T>(fn: () => T, options?: { readonly allowAttach?: boolean }): T {
      const prevPrivileged = hostPrivileged;
      const prevAttach = db.limits.attach;
      hostPrivileged = true;
      if (options?.allowAttach) db.limits.attach = 1;
      try {
        return fn();
      } finally {
        if (options?.allowAttach) db.limits.attach = prevAttach;
        hostPrivileged = prevPrivileged;
      }
    },
  };
}

/** Strips leading whitespace and SQL line/block comments. */
export function stripLeadingSqlComments(sql: string): string {
  let idx = 0;
  while (idx < sql.length) {
    const ch = sql[idx];
    if (ch !== undefined && /\s/.test(ch)) {
      idx += 1;
    } else if (ch === "-" && sql[idx + 1] === "-") {
      idx += 2;
      while (idx < sql.length && sql[idx] !== "\n") idx += 1;
    } else if (ch === "/" && sql[idx + 1] === "*") {
      const end = sql.indexOf("*/", idx + 2);
      idx = end === -1 ? sql.length : end + 2;
    } else {
      break;
    }
  }
  return sql.slice(idx);
}

/** Returns true if any non-whitespace, non-comment, non-semicolon SQL tokens remain. */
export function hasTrailingSql(tail: string): boolean {
  let rest = tail;
  for (;;) {
    rest = stripLeadingSqlComments(rest);
    if (rest.startsWith(";")) {
      rest = rest.slice(1);
      continue;
    }
    return rest.length > 0;
  }
}
