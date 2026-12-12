# Native SQLite engine and migration slice

The Node 26 engine in `src/sqlite/` is an implementation slice for `SQLiteDatabase/1.0.0`, `SQLiteMigrationSet/1.0.0`, and `SQLiteMigrationApplication/1.0.0`. It does **not** qualify any of those Forms for Host `FormSupport`. The Host must authorize and resolve a database UID, placement, and Migration Set UID before calling this code. Worker code receives only `execute`, `query`, and `transaction`; it never receives the file root, UID selector, migration, snapshot, or restore methods.

## Engine API

- `NativeSqliteDatabase.create(root, uid)` creates one UID-derived SQLite file without replacing an existing one. `open(root, uid)` refuses absence; `close()` releases the connection.
- `execute`, `query`, and `transaction` validate inputs, execute on the same native connection, materialize bounded outputs, and commit only after validation. `query` always rolls back. The authorizer denies runtime schema, transaction, attachment, PRAGMA, and ledger access. FTS5 is tested.
- `ValidatedMigrationSet.verify(manifestBytes, expectedSha256, fileBytes)` checks the pinned raw manifest digest, strict UTF-8 and no BOM, duplicate JSON keys, closed manifest/file shape, HTTPS URLs, path rules, file digests, and the frozen byte limits: manifest 1 MiB, 1–512 files, 16 MiB per file, 128 MiB total. It copies validated bytes. `store(root, setUid)` retains an immutable local archive; `load(root, setUid, expectedSha256)` revalidates it.
- `applyMigrationSet(set)` checks the entire applied ledger against the pinned ordered prefix while holding SQLite's `BEGIN IMMEDIATE` writer lock, then commits each new file and its ledger entry in one transaction. A repeated call after an interrupted response or process restart starts at the first unrecorded file. `migrationEntries()` is an administrative read. `applyMigration(path, hash, sql)` is a lower-level local helper and must not accept unverified user input.
- `exportSnapshot()` returns a point-in-time SQLite image and SHA-256 digest. `restore(root, newUid, bytes, digest)` verifies the digest, SQLite header, `integrity_check`, and ledger, then atomically installs a new UID file without replacing an existing one. Both operations have an initial **64 MiB in-memory image limit**. They are administrative operations; snapshots contain application data.

Run the focused tests:

```sh
env -u NODE_ENV TMPDIR=/root/dev/tmp node --experimental-strip-types --test tests/sqlite*.ts
```

## Remaining qualification work

Migration SQL accepts the exact `defer_foreign_keys` assignment and four `main` schema-introspection PRAGMAs with parser and authorizer checks; these still need complete frozen-form conformance fixtures, especially dynamic schema arguments and trigger effects. The low-level engine does not implement Takoform Resource/Operation HTTP lifecycle, reference authorization, replay-window IDs, or durable Operation status. Reapplying the same pinned set recovers database effects, while the Host must separately reconcile the original Operation after a lost response. The writer guard is SQLite's per-file transaction lock; a whole multi-file migration has no long-lived cross-process lease. Serving also needs placement fencing, authenticated transport, capacity controls, full-size streaming export, restore drills, and backup retention. Do not advertise FormSupport or route unverified applications to this engine until these are complete.
