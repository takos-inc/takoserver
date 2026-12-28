import { constants, type DatabaseSync } from "node:sqlite";

/** Keep the tenant policy on the connection itself, including prepared SQL and
 * trigger bodies. Operator statements use a synchronous, non-awaiting scope. */
export function installSelfHostSqlAuthority(db: DatabaseSync): {
  exec(sql: string): void;
  deferForeignKeysForMigration(): void;
} {
  if (
    typeof db.setAuthorizer !== "function" ||
    typeof db.enableDefensive !== "function" ||
    typeof db.enableLoadExtension !== "function"
  )
    throw new Error(
      "Self-host SQLite requires setAuthorizer and enableDefensive (Node.js 24.12.0+ on 24.x)",
    );
  db.enableLoadExtension(false);
  db.enableDefensive(true);
  let operatorDepth = 0;
  db.setAuthorizer((action, name, argument, database) => {
    if (operatorDepth === 0) {
      // SQLITE_ALTER_TABLE reports the schema in `name` and the column being
      // changed in `database` for DROP COLUMN. Treating that column as a
      // database name rejects ordinary, local schema migrations.
      if (action === constants.SQLITE_ALTER_TABLE) {
        if (name !== "main" && name !== "temp") return constants.SQLITE_DENY;
      } else if (database !== null && database !== "main" && database !== "temp") {
        return constants.SQLITE_DENY;
      }
    }
    if (
      action === constants.SQLITE_ATTACH ||
      action === constants.SQLITE_DETACH ||
      action === constants.SQLITE_TRANSACTION ||
      action === constants.SQLITE_SAVEPOINT
    )
      return operatorDepth > 0 ? constants.SQLITE_OK : constants.SQLITE_DENY;
    if (action === constants.SQLITE_PRAGMA) {
      const key = name?.toLowerCase();
      if (
        key === "writable_schema" ||
        key === "trusted_schema" ||
        key === "journal_mode" ||
        key === "locking_mode" ||
        key === "synchronous" ||
        key === "temp_store" ||
        key === "temp_store_directory" ||
        key === "data_store_directory" ||
        key === "foreign_keys" ||
        key === "defer_foreign_keys"
      )
        return argument !== null && operatorDepth === 0
          ? constants.SQLITE_DENY
          : constants.SQLITE_OK;
    }
    if (action === constants.SQLITE_FUNCTION && argument?.toLowerCase() === "load_extension")
      return constants.SQLITE_DENY;
    return constants.SQLITE_OK;
  });
  return {
    deferForeignKeysForMigration(): void {
      // Only the migration runner invokes this fixed statement, after it has
      // opened its transaction. Never execute a tenant-provided PRAGMA here.
      operatorDepth += 1;
      try {
        db.exec("PRAGMA defer_foreign_keys = ON");
      } finally {
        operatorDepth -= 1;
      }
    },
    exec(sql: string): void {
      operatorDepth += 1;
      try {
        db.exec(sql);
      } finally {
        operatorDepth -= 1;
      }
    },
  };
}
