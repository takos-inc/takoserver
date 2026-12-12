// A separate disposable process exits between the native file commit and
// the receipt. The parent tests both normal replay and deadline fencing.
import type { Job } from "../src/core/model.ts";
import { NativeSqliteDatabase } from "../src/sqlite/native.ts";
import { LocalSqliteTarget } from "../src/sqlite/target.ts";
const [, , root, request] = process.argv;
if (!root || !request) throw new Error("Missing fixture");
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
