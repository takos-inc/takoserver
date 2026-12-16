// A separate disposable process exits between the native file commit and
// the receipt. The parent tests both normal replay and deadline fencing.
import type { Job } from "../src/core/model.ts";
import { SqliteWriteReceipts } from "../src/sqlite/write-receipts.ts";
import { SqliteMeterStore } from "../src/sqlite/meter.ts";
import { NativeSqliteDatabase } from "../src/sqlite/native.ts";
import { LocalSqliteTarget } from "../src/sqlite/target.ts";
const [, , root, request] = process.argv;
if (!root || !request) throw new Error("Missing fixture");
if (request.startsWith("--meter-")) {
  const [, , , , organization, uid, timestamp, payload] = process.argv;
  if (!organization || !uid || !timestamp) throw new Error("Missing metered write fixture");
  const at = Number(timestamp);
  const target = new LocalSqliteTarget({
    root,
    organization,
    meter: true,
    rpoGuard: true,
    now: () => at,
  });
  const receipts = SqliteWriteReceipts.prototype;
  if (request === "--meter-prepared") {
    const prepare = receipts.prepare;
    receipts.prepare = function (...args) {
      prepare.apply(this, args);
      process.exit(51);
    };
  } else if (request === "--meter-settling") {
    const record = SqliteMeterStore.prototype.recordOperation;
    SqliteMeterStore.prototype.recordOperation = function (...args) {
      record.apply(this, args);
      process.exit(53);
    };
  } else {
    const reconcile = receipts.reconcile;
    receipts.reconcile = function (...args) {
      if (args[1] && request !== "--meter-finished") process.exit(52);
      reconcile.apply(this, args);
      if (args[1]) process.exit(54);
    };
  }
  const update = "UPDATE counter SET n=n+1";
  if (payload) await target.execute(JSON.parse(payload) as Job, {});
  else {
    const binding = target.binding(organization, uid, () => true);
    if (request === "--meter-settling")
      await binding.transaction([
        { sql: update },
        { sql: update },
        { sql: "SELECT n FROM counter" },
      ]);
    else await binding.execute(update);
  }
  throw new Error("Did not reach metered commit boundary");
}
if (request === "--after-write") {
  const [, , , , organization, uid] = process.argv;
  if (!organization || !uid) throw new Error("Missing write fixture");
  const target = new LocalSqliteTarget({ root, organization, resolveSet: () => null });
  await target.binding(organization, uid, () => true).execute("UPDATE counter SET n=n+42");
  // No target shutdown or explicit checkpoint before process loss.
  process.exit(44);
}
const job = JSON.parse(request) as Job;
const target = new LocalSqliteTarget({
  root,
  organization: job.organization,
  resolveSet: () => null,
});
NativeSqliteDatabase.prototype.applyMigrationSet = function (set) {
  const first = set.entries[0];
  if (!first) throw new Error("Missing first file");
  this.applyMigration(first.path, first.sha256, set.sqlAt(0));
  process.exit(43);
};
await target.execute(job, {});
throw new Error("Did not reach the interruption boundary");
