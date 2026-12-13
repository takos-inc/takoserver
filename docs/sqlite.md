# Native SQLite engine and migration slice

The Node 26 engine in `src/sqlite/` is an implementation slice for `SQLiteDatabase/1.0.0`, `SQLiteMigrationSet/1.0.0`, and `SQLiteMigrationApplication/1.0.0`. It does **not** qualify any of those Forms for Host `FormSupport`. The Host must authorize and resolve a database UID, placement, and Migration Set UID before calling this code. Worker code receives only `execute`, `query`, and `transaction`; it never receives the file root, UID selector, migration, snapshot, or restore methods.

## Engine API

- `NativeSqliteDatabase.create(root, uid)` creates one UID-derived SQLite file without replacing an existing one. `open(root, uid)` refuses absence; `close()` releases the connection.
- `execute`, `query`, and `transaction` validate inputs, execute on the same native connection, materialize bounded outputs, and commit only after validation. `query` always rolls back. The authorizer denies runtime schema, transaction, attachment, PRAGMA, and ledger access. FTS5 is tested.
- `ValidatedMigrationSet.verify(manifestBytes, expectedSha256, fileBytes)` checks the pinned raw manifest digest, strict UTF-8 and no BOM, duplicate JSON keys, closed manifest/file shape, HTTPS URLs, path rules, file digests, and the frozen byte limits: manifest 1 MiB, 1–512 files, 16 MiB per file, 128 MiB total. It copies validated bytes. `store(root, setUid)` retains an immutable local archive; `load(root, setUid, expectedSha256)` revalidates it.
- `applyMigrationSet(set)` checks the entire applied ledger against the pinned ordered prefix while holding SQLite's `BEGIN IMMEDIATE` writer lock, then commits each new file and its ledger entry in one transaction. A repeated call after an interrupted response or process restart starts at the first unrecorded file. `migrationEntries()` is an administrative read. `applyMigration(path, hash, sql)` is a lower-level local helper and must not accept unverified user input.
- SQLite parses each statement, including multi-statement triggers. The authorizer permits engine-internal catalog rewrites during a main-schema rename and the check SQLite runs when adding a constrained column. Those permissions expire before the next statement. Explicit temporary catalog access and direct `quick_check` remain unavailable. The executor consumes all result rows to catch late failures before recording the migration.
- `exportSnapshot()` uses SQLite `VACUUM INTO` to take a consistent image, including committed WAL changes, and returns its bytes and SHA-256 digest. It never copies the live main file or WAL by hand. `restore(root, newUid, bytes, digest)` verifies the digest, SQLite header, `integrity_check`, and ledger, then atomically installs a new UID file without replacing an existing one. Both operations have an initial **64 MiB in-memory image limit**. They are administrative operations; snapshots contain application data. New connections use WAL and `synchronous=FULL` on Node 26's SQLite 3.53.0.
- `relocateSqlite(sourceRoot, destinationRoot, uid, generation)` is a local administrative handoff. The old connection takes SQLite's exclusive lock and writes a durable UID fence; every runtime call rechecks it after obtaining the writer lock. The source then retains one immutable backup image. The destination is fenced before restore, verifies the image, records a durable receipt, and only then opens for writes. Repeating the same move after a crash resumes from these files; another destination or generation conflicts. The old source stays fenced after success. The caller changes routing only after receiving the receipt and must never promote a copy merely because the old node timed out.

Run the focused tests:

```sh
env -u NODE_ENV TMPDIR=/root/dev/tmp bun run test:sqlite
env -u NODE_ENV TMPDIR=/root/dev/tmp node --experimental-strip-types --test tests/sqlite-relocation.ts
```

## Local Host target

[LocalSqliteTarget](../src/sqlite/target.ts) runs inside the Node service, with a private local filesystem per operator. The constructor takes an organization, a root directory and a synchronous lookup for an authorized, fully verified migration artifact. The supplied lookup must bind the organization, Resource UID and digest. No origin fetch is performed by the target. [The Forms](sqlite-forms.md) are deliberately hidden from discovery.

An exclusive SQLite lease lives for the process lifetime in each organization directory. The separate journal persists the exact canonical Job and reserves its UID before file effects. Initial creation publishes a fully initialized image with a no-replace link. An unconfirmed reservation permits recovery. A confirmed database that later disappears cannot be recreated by force. Deleting an Application removes its management association while preserving applied history. There is no scheduled deletion of stored receipts here.

Application records the initial ledger length before native writes. After a crash, the target checks the pinned files and ledger before applying the remaining prefix. A deadline stops new file execution. The target inspects existing commits, retains pending work if the outcome cannot be established, and returns the original receipt on redelivery. SQL text and file contents stay out of operation errors. The disposable [HTTP and process interruption suite](../tests/sqlite-target.ts) covers lease collision, failure and recovery, reference protection, late delivery and retirement. The Worker-facing adapter exposes only three SQL calls, each guarded by the operator's current authorization callback.

### Local connection lifetime

Every binding call rechecks authorization, pending operations and UID ownership, then runs on a fresh native connection. This prevents connection state such as `last_insert_rowid()` or `total_changes()` from carrying over to another request. The transaction still checks the placement fence after acquiring the writer lock.

To avoid a final WAL checkpoint on every call, one target can keep up to 16 additional connections open, one per recently used database. They never run application SQL or hold a transaction. A full set leaves other UIDs on the ordinary open-and-close path. Every 30 seconds an unreferenced timer closes entries idle for at least 30 seconds. This is a per-target bound. Provision file descriptors and WAL storage across all targets, and account for checkpoint work during cleanup. Use SQLite snapshots for backup while the service is running.

DELETE closes the retained handle before unlinking files. Shutdown refuses new calls, attempts every close and keeps the exclusive placement lease if a handle could not be closed. Retry `close()` in that case. An interrupted process relies on SQLite WAL recovery. The [workload](sqlite-workload.md) measures the complete local binding path.

## Remaining qualification work

Migration SQL accepts the exact `defer_foreign_keys` assignment and four `main` schema-introspection PRAGMAs with parser and authorizer checks; these still need complete frozen-form conformance fixtures, especially dynamic schema arguments and trigger effects. The local target depends on a trusted, single-host directory and the organization-wide Host write grant. The relocation helper has no distributed placement lease, routing transaction, disconnected-node fencing, or automatic failover; it may run only after the operator can access and fence the old writer. Source snapshots and receipts contain private application data or placement evidence and require operator-controlled storage and retention. The artifact resolver, permission checks and binding authorization require an operator integration. Serving also needs authenticated transport, capacity controls, full-size streaming export, restore drills and backup retention. Do not advertise FormSupport or route unverified applications to this engine until these are complete.
