# Initial native SQLite execution engine

The local Node 26 engine lives in `src/sqlite/native.ts`. It is a bounded implementation slice for one `SQLiteDatabase/1.0.0` UID, not a Host FormSupport advertisement. The caller must resolve and authorize the UID and placement before constructing a database. A Worker receives only the resulting `execute`, `query`, and `transaction` methods, never the root directory, UID selector, creation method, or migration method.

An operator creates a database with `NativeSqliteDatabase.create(root, uid)`. `open(root, uid)` refuses a missing file. The filename is a SHA-256 digest of the UID under the supplied storage root. A connection is synchronous and serializes its calls within one Node event loop. All three runtime methods return promises; all results are materialized and checked before commit. `query` always rolls back. Failed migrations roll back their file and ledger entry together. `close()` releases the connection.

The engine uses Node's SQLite authorizer to deny schema changes, transaction control, attachment, PRAGMA, system tables, and the migration ledger in runtime SQL. It separately rejects trailing statements because Node's `prepare()` ignores them. FTS5 uses an internal `data_version` PRAGMA, which the authorizer permits only after the outer runtime SQL has passed the top-level PRAGMA guard. No extension loading is enabled.

Run the focused engine tests with:

```sh
env -u NODE_ENV TMPDIR=/root/dev/tmp node --experimental-strip-types --test tests/sqlite.ts
```

The initial `applyMigration(path, hash, sql)` path is administrative and intentionally narrower than full `SQLiteMigrationApplication/1.0.0`: it verifies the UTF-8 SQL digest and has atomic file execution and history, but does not yet implement the complete migration manifest, raw file-byte decoding, ordered prefix reconciliation, or the narrow allowed PRAGMA forms. The Host must not advertise the Form or accept arbitrary application migrations on this basis. Similarly, the storage service still needs cross-process UID locking/fencing, placement leases, authenticated transport, export/recovery, quotas, timeout handling, and operational durability proof before serving applications.
