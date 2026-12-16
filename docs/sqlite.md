# Native SQLite engine and migration slice

The Node 26 engine in `src/sqlite/` is an implementation slice for `SQLiteDatabase/1.0.0`, `SQLiteMigrationSet/1.0.0`, and `SQLiteMigrationApplication/1.0.0`. It does **not** qualify any of those Forms for Host `FormSupport`. The Host must authorize and resolve a database UID, placement, and Migration Set UID before calling this code. Worker code receives only `execute`, `query`, and `transaction`; it never receives the file root, UID selector, migration, snapshot, or restore methods.

## Engine API

- `NativeSqliteDatabase.create(root, uid)` creates one UID-derived SQLite file without replacing an existing one. `open(root, uid)` refuses absence; `close()` releases the connection.
- `execute`, `query`, and `transaction` validate inputs, execute on the same native connection, materialize bounded outputs, and commit only after validation. `query` always rolls back. The authorizer denies runtime schema, transaction, attachment, PRAGMA, and ledger access. FTS5 is tested.
- `ValidatedMigrationSet.verify(manifestBytes, expectedSha256, fileBytes)` checks the pinned raw manifest digest, strict UTF-8 and no BOM, duplicate JSON keys, closed manifest/file shape, HTTPS URLs, path rules, file digests, and the frozen byte limits: manifest 1 MiB, 1–512 files, 16 MiB per file, 128 MiB total. It copies validated bytes. `store(root, setUid)` retains an immutable local archive; `load(root, setUid, expectedSha256)` revalidates it.
- `applyMigrationSet(set)` checks the entire applied ledger against the pinned ordered prefix while holding SQLite's `BEGIN IMMEDIATE` writer lock, then commits each new file and its ledger entry in one transaction. A repeated call after an interrupted response or process restart starts at the first unrecorded file. `migrationEntries()` is an administrative read. `applyMigration(path, hash, sql)` is a lower-level local helper and must not accept unverified user input.
- SQLite parses each statement, including multi-statement triggers. The authorizer permits engine-internal catalog rewrites during a main-schema rename and the check SQLite runs when adding a constrained column. Those permissions expire before the next statement. Explicit temporary catalog access and direct `quick_check` remain unavailable. The executor consumes all result rows to catch late failures before recording the migration.
- `exportSnapshot()` uses SQLite `VACUUM INTO` to take a consistent image, including committed WAL changes, and returns its bytes and SHA-256 digest. It never copies the live main file or WAL by hand. `restore(root, newUid, bytes, digest)` verifies the digest, SQLite header, `integrity_check`, and ledger, then atomically installs a new UID file without replacing an existing one. Both operations have an initial **64 MiB in-memory image limit**. They are administrative operations; snapshots contain application data. New connections use WAL and `synchronous=FULL` on Node 26's SQLite 3.53.0.
- `relocateSqlite(sourceRoot, destinationRoot, uid, generation)` is a local administrative handoff. The old connection takes SQLite's exclusive lock and writes a durable UID fence; every runtime call rechecks it after obtaining the writer lock. The source then retains one immutable backup image. The destination is fenced before restore, verifies the image, records a durable receipt, and only then opens for writes. Repeating the same move after a crash resumes from these files; another destination or generation conflicts. The old source stays fenced after success. Replaying an older receipt after another move leaves the later destination fence intact. This helper alone does not choose or persist active routing.

Run the focused tests:

```sh
env -u NODE_ENV TMPDIR=/root/dev/tmp bun run test:sqlite
env -u NODE_ENV TMPDIR=/root/dev/tmp node --experimental-strip-types --test tests/sqlite-relocation.ts
```

## Local Host target

[LocalSqliteTarget](../src/sqlite/target.ts) runs inside the Node service, with a private local filesystem per operator. The constructor takes an organization, a root directory and a synchronous lookup for an authorized, fully verified migration artifact. The supplied lookup must bind the organization, Resource UID and digest. No origin fetch is performed by the target. [The Forms](sqlite-forms.md) are deliberately hidden from discovery.

An exclusive SQLite lease lives for the process lifetime in each organization directory. The separate journal persists the exact canonical Job and reserves its UID before file effects. Initial creation publishes a fully initialized image with a no-replace link. An unconfirmed reservation permits recovery. A confirmed database that later disappears cannot be recreated by force. Deleting an Application removes its management association while preserving applied history. There is no scheduled deletion of stored receipts here.

`LocalSqliteTarget.placement(organization, databaseUid)` is a local administrative read of `{ placementId, generation }` and refuses a pending move. `relocate(organization, databaseUid, placementId, expectedGeneration)` moves a live managed UID to a new local placement and returns a durable receipt. The initial placement is `initial`, generation 1. Each completed move increments the placement generation by one. `placementId` is a local operator-chosen identifier, not a path; `initial` is reserved. A stale expected generation or a different destination for the same generation conflicts. An exact replay returns its historical receipt, even after later moves. Existing foreign data at a destination is never adopted or overwritten; an unfenced destination image without a receipt is rejected even if its bytes match the snapshot.

Application recovery is a separate, operator-only local procedure for an already created **different** database UID in the same organization. Both journals reject a change of owner. After stopping the old runtime and reconciling the management records, the operator supplies a `RecoveryPlan` with `source` and `destination`, each `{ organization, uid, placementId, generation }`. The destination has initial generation 1 and names a new placement ID, not `initial`. `source.prepareRecovery(plan)` checks the managed source UID, owner, active placement and generation; rejects unresolved jobs; persists the one destination mapping; fences old and queued bindings; and returns `RecoveryEvidence = { plan, sha256, appliedEntries, bytes }`. The snapshot is a consistent SQLite image and includes its migration ledger. Exact replay returns that frozen image; a changed destination mapping conflicts. The source remains fenced permanently, including after destination confirmation. Ordinary Host deletion can retire the frozen source after its application references have been removed.

The destination's `stageRecovery(organization, uid, evidence, expected)` requires an independent `RecoveryExpectation = { plan, sha256, appliedEntries }` from the reconciled management and backup evidence. It compares every source and destination identity and generation, image SHA-256, and the restored migration ledger. The destination must be a newly confirmed Host database at `initial` generation 1 with no migration/application history, user objects, or previously issued binding. Older journals cannot prove prior binding use and are ineligible. Its initialized image is **retained and fenced**, never replaced. The recovered image is installed with no-replace semantics in a separate empty local placement and stays fenced while staged. Unknown files or prior data in that placement conflict. `confirmRecovery(organization, uid, expected)` checks the durable receipt and image again, switches the journal to generation 2 and then removes the new fence. Exact redelivery after interruption resumes the same plan. A new binding is required after confirmation. These methods are absent from Worker bindings and public Forms.

This local procedure has no distributed stop proof, external notification or file reconciliation, cross-node lease, independent backup custody, or authority to start a second writer. The operator must verify the old runtime is stopped, the management-to-database mapping and migration lineage match, and all application-side artifacts are suitable before calling it. A local image may still be limited by the native 64 MiB snapshot bound. Treat staging and confirmation as separate steps; a staged image is deliberately unavailable to users.

The first startup with an older journal creates both placement tables and adopts only confirmed, unfenced original images in one transaction. Subsequent opens never infer a missing placement from a file. If a create never arrived, a later repair can publish its first placement and become usable in the same transaction as its success receipt. DELETE can close an outstanding original reservation before any active placement exists.

The organization journal records the active placement, owner, generation, pending relocation intent, and accepted receipts. It commits the pending intent before the source fence. While pending, new binding calls and management operations on that database stop. After the native receipt is durable, the journal switches active placement and records history in one transaction. A restart with a pending intent resumes the same move through source fence, snapshot, fenced destination install, and receipt. The target does not infer a successful move from timeout or an unverified destination file. A new Binding must be obtained after a move; old Bindings and queued writes retain their prior generation and fail. Binding dispatch checks the local journal and current grant, without a remote management API call.

For a local test, the private initial directory is `<root>/<sha256(organization)>`. Later directories are `<root>/<sha256(organization)>/placements/<sha256(placementId)>`; `NativeSqliteDatabase.path(directory, uid)` derives the file name. These paths and receipts are operator data, never Worker bindings or public selectors. The operator must own the one organization lease and its private directory. This mechanism provides no distributed lease or permission to promote another node or an existing database. The fenced source files and snapshots remain in old directories after relocation; database deletion removes the current image only. Retention, secure disposal, and off-node recovery require a separate operator procedure that validates the placement lineage before changing any writer.

Application records the initial ledger length before native writes. After a crash, the target checks the pinned files and ledger before applying the remaining prefix. A deadline stops new file execution. The target inspects existing commits, retains pending work if the outcome cannot be established, and returns the original receipt on redelivery. SQL text and file contents stay out of operation errors. The disposable [HTTP and process interruption suite](../tests/sqlite-target.ts) covers lease collision, failure and recovery, reference protection, late delivery and retirement. The Worker-facing adapter exposes only three SQL calls, each guarded by the operator's current authorization callback.

### Local scheduling and connection lifetime

Every local target in a Node isolate submits binding calls to one in-memory queue. A turn chooses an organization and then a database in round-robin order, preserving FIFO order for each pair. It starts one call per event-loop turn and waits for completion. Limits include the active call and currently allow 64 calls per database, 256 per organization, and 1,024 in this isolate. Excess calls reject with `backend_unavailable` before executing SQL. The queue never retries a write. These limits count tasks. For an additional payload limit, supply the same `SqliteInputBudget` object to every `LocalSqliteTarget` in the isolate. Its three positive safe-integer limits are in bytes and require `database <= organization <= node`. The database limit is scoped to both the organization and UID. Omit the budget to retain the count-only configuration.

```ts
import { LocalSqliteTarget, SqliteInputBudget } from "takoserver-next/sqlite/target";

const inputBudget = new SqliteInputBudget({
  database: databasePayloadBytes,
  organization: organizationPayloadBytes,
  node: processPayloadBytes,
});
const target = new LocalSqliteTarget({ ...placementOptions, inputBudget });
```

All three binding methods reserve the UTF-8 byte length of the validated, normalized JSON statement array, with omitted parameters represented by an empty array. Each string is measured after JSON escaping and blobs include their base64 representation. A transaction must fit as one unit. Excess calls reject with `backend_unavailable` before dispatch. Invalid arguments still produce `TypeError`. Capacity returns after success, revocation, a queue refusal or an execution failure. The operator can query `inputBudget.pending(organization, uid)` without exposing query contents.

This is an admission limit for retained input. It adds no billable units and does not reserve heap overhead, decoded values, results, migrations or unrelated buffers. Limit incoming transport size and CPU, wall time, process memory, WAL and disk separately. Long statements run synchronously. On Linux the [optional execution budget](#optional-execution-budget-on-linux) can interrupt work inside the engine.

Set the optional operator field `maxQueueWaitMs` on the target to limit how long a binding call may wait for a turn. It takes an integer from 1 to 2,147,483,647 milliseconds. The default has no deadline. The queue removes expired work, rejects with `backend_unavailable`, and returns the task and input reservations. Dispatch checks the monotonic deadline again before opening the database, even if the event loop delayed the timer. Expired calls produce no SQL, usage or dispatch timing. A timer cannot interrupt a synchronous operation or undo a selected write. The bound controls whether work may start, and does not guarantee a response by the deadline. A caller disconnect does not itself cancel queued work.

The Worker projection copies and validates arguments before its first asynchronous grant check. The local binding also captures arguments before queueing. An operator must supply a live grant callback. The binding checks it at admission and again at dispatch. Waiting acquires no native connection or placement lease. Closing a target, retiring a UID, or revoking the grant prevents a queued call from opening a database. A process crash can discard waiting calls. The queue provides neither persistent receipts nor automatic replay.


Every binding call rechecks authorization, pending operations and UID ownership, then runs on a fresh native connection. This prevents connection state such as `last_insert_rowid()` or `total_changes()` from carrying over to another request. The transaction still checks the placement fence after acquiring the writer lock.

To avoid a final WAL checkpoint on every call, one target can keep up to 16 additional connections open, one per recently used database. They never run application SQL or hold a transaction. A full set leaves other UIDs on the ordinary open-and-close path. Every 30 seconds an unreferenced timer closes entries idle for at least 30 seconds. This is a per-target bound. Provision file descriptors and WAL storage across all targets, and account for checkpoint work during cleanup. Use SQLite snapshots for backup while the service is running.

DELETE closes the retained handle before unlinking files. Shutdown refuses new calls, attempts every close and keeps the exclusive placement lease if a handle could not be closed. Retry `close()` in that case. An interrupted process relies on SQLite WAL recovery. The [workload](sqlite-workload.md) measures the complete local binding path.

## Optional execution budget on Linux

An operator can give the native Node target an `executionBudget` for each query, execute, transaction or migration file. This local implementation uses a small [C extension](../src/sqlite/execution-budget.c) and SQLite's [progress callback](https://www.sqlite.org/c3ref/progress_handler.html). [Node's loader](https://nodejs.org/api/sqlite.html#databaseloadextensionpath) is enabled only on the private connection during installation and disabled before application SQL. Omit the policy to retain the portable path with no extension.

Build and test the selected Node 26 runtime on a Linux host with a C11 compiler, SQLite development headers, a mounted `/proc` and an executable private build directory. The qualification command compiles the extension and runs actual SQLite operations in a disposable directory.

```sh
env -u NODE_ENV TMPDIR=/root/dev/tmp bun run test:sqlite-execution
```

For an operator build, compile `src/sqlite/execution-budget.c` with the same options as [the qualification script](../scripts/test-sqlite-execution.ts). The extension uses the connection's SQLite API table. Do not link another SQLite library. Install a single verified build in an immutable, operator-controlled location outside tenant data, with no group or other write access. Pin the lowercase SHA-256 of the binary in independent operator configuration and restart the process to replace the build. An application cannot supply the library, its digest or the limits.

```ts
const target = new LocalSqliteTarget({
  ...placementOptions,
  executionBudget: {
    library: approvedAbsolutePath,
    sha256: approvedLibraryDigest,
    maxProgressCalls: testedProgressLimit,
    maxCpuMs: testedThreadCpuLimit,
    maxWallMs: testedBodyTimeLimit,
    observe: reportDiagnostic,
  },
});
```

Each limit must be an integer from 1 through 2,147,483,647. With a policy, an unavailable or mismatched library blocks the connection. The runtime checks a regular file up to 4 MiB and loads the same open descriptor. Protect both the configuration and installation against modification for the life of the process. A hash cannot establish who authorized a binary.

One budget covers the complete SQL body, including statement preparation, execution and output validation. A transaction shares a single budget across statements. Each new migration file gets its own budget. The native handler checks thread CPU and monotonic time about every 1,000 VM instructions. The Host also checks time after each group of 16 statements and on exit. Reaching a limit rejects the call before recording a write, a migration entry or a meter event. The normal error path rolls back the current transaction. Earlier committed migration files remain applied. The observer receives diagnostic counts and elapsed microseconds after execution. An observed statement may later be rolled back. These samples grant no billable quantity.

The clock limits cover the SQL body. Queueing, opening the database, waiting for the writer lock, checking the fence, updating journals and meters, committing and flushing storage take additional time. Native work between callbacks can overrun a threshold. Progress frequency is approximate and cannot bound every allocation, blocking operation or temporary file. Retain independent process memory, CPU, wall-time and disk limits. This local test establishes interruption and recovery behavior, without qualifying a sales rate or production capacity.

## Write receipts for metered databases

For a new metered UID, the operator journal records a head alongside its initial placement and meter policy. The first successful write creates the reserved table `_takos_write_receipt` inside the application transaction. It stores one opaque event ID. Migration schema introspection can see the reserved name. Application SQL and migration SQL have no direct access to the row. Counts are captured before the private marker and migration ledger change. The storage meter includes all persistent pages, including the marker's page.

1. The native transaction advances the marker. Before its commit, the owner durably prepares the exact UID, placement, generation, time, prior marker, new marker and row and storage measurements in the operator journal.
2. After the application commit, the journal settles that event, advances the backup write sequence if enabled and clears the pending intent in one transaction. A metered target requires its RPO guard to use this same journal. Supply `rpoGuard: true` or guard options. An independently constructed guard cannot join that commit.
3. Following process loss, the first access to that UID compares the retained intent with the file. The prior marker discards an uncommitted intent. The new marker settles a committed write exactly once. Any other marker or missing head blocks the affected database, including minute close, without replaying application SQL. Each file in a migration set follows this protocol separately.
4. A restore to a different UID adopts the verified snapshot's marker as its starting point. Its current size, meter head and placement change together. Source writes stay attributed to the original UID.

The [interruption tests](../tests/sqlite-target.ts) exercise loss on both sides of both commits, rollback, recovery, relocation, conflicting evidence and a second database in the same organization. These checks assume a single lease holder and intact durable files. They do not reconstruct a lost journal, make an ambiguous client retry safe, or upgrade an older metered image with no receipt head. Unmetered legacy UIDs remain unmetered. An unavailable head needs operator reconciliation.

The adapter exposes SQLite's [total changes](https://sqlite.org/c3ref/total_changes.html) as `reportedChanges` for diagnostics. This counter includes trigger effects and virtual-table shadow-table work while omitting implicit deletes from conflict replacement. The returned `outputRows` count also cannot establish how many rows were scanned. Both availability fields are `unavailable`. The conversion to usage records preserves measured storage byte-seconds and each interval boundary, including zero storage. It emits no read or write row records.

Existing write receipts still use the original counter to reconcile commits after a crash. The public SQL result field `rowsWritten` keeps its prior per-statement semantics. An operator with an outstanding row-priced agreement must reconcile the missing quantities independently before settling it.

## Remaining qualification work

Migration SQL accepts the exact `defer_foreign_keys` assignment and four `main` schema-introspection PRAGMAs with parser and authorizer checks; these still need complete frozen-form conformance fixtures, especially dynamic schema arguments and trigger effects. The local target depends on a trusted, single-host directory and the organization-wide Host write grant. Managed relocation and its helper have no distributed placement lease, disconnected-node fencing, or automatic failover; they may run only while the operator owns and can fence the old writer. Source snapshots and receipts contain private application data or placement evidence and require operator-controlled storage and retention. The artifact resolver, permission checks and binding authorization require an operator integration. Serving also needs authenticated transport, capacity controls, full-size streaming export, restore drills and backup retention. Do not advertise FormSupport or route unverified applications to this engine until these are complete.
