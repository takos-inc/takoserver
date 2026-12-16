import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  createApi,
  HostKeys,
  type Job,
  type Operation,
  type Resource,
  type Target,
} from "../src/index.ts";
import { localSqliteAdmission } from "../src/sqlite/admission.ts";
import {
  SQLITE_MIGRATION_APPLICATION_FORM as APPLICATION,
  SQLITE_DATABASE_FORM as DATABASE,
  SQLITE_MIGRATION_SET_FORM as SET,
  sqliteForms,
} from "../src/sqlite/forms.ts";
import { ValidatedMigrationSet } from "../src/sqlite/migration-set.ts";
import { NativeSqliteDatabase } from "../src/sqlite/native.ts";
import type { RecoveryExpectation } from "../src/sqlite/recovery.ts";
import { relocateSqlite } from "../src/sqlite/relocation.ts";
import {
  LocalSqliteTarget,
  type LocalSqliteOptions,
  SqliteInputBudget,
  SqliteRpoGuard,
} from "../src/sqlite/target.ts";
import { get } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const organization = "org-1";
const digest = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
const initial = "CREATE TABLE counter(n INTEGER NOT NULL); INSERT INTO counter VALUES(1)";
const ref = (resourceUid: string) => ({ resourceUid });
const specFor = (database: string, set: string) => ({
  database: ref(database),
  migrationSet: ref(set),
});
const specSet = (set: ValidatedMigrationSet) => ({
  artifact: { url: "https://example.test/set.json", sha256: set.manifestSha256 },
});
function verified(...files: string[]) {
  const content = new Map(files.map((sql, i) => [`${i}.sql`, new TextEncoder().encode(sql)]));
  const manifest = new TextEncoder().encode(
    JSON.stringify({
      files: [...content].map(([path, bytes]) => ({
        path,
        sha256: digest(bytes),
        url: `https://example.test/${path}`,
        mediaType: "application/sql",
      })),
    }),
  );
  return ValidatedMigrationSet.verify(manifest, digest(manifest), content);
}
async function fixture(
  t: import("node:test").TestContext,
  extra: Pick<
    LocalSqliteOptions,
    "meter" | "rpoGuard" | "now" | "inputBudget" | "maxQueueWaitMs"
  > = {},
) {
  const root = mkdtempSync(join(tmpdir(), "ts-next-target-"));
  const sets = new Map<string, ValidatedMigrationSet>();
  const options = {
    root,
    organization,
    ...extra,
    resolveSet: (org: string, _uid: string, hash: string) => {
      assert.equal(org, organization);
      return sets.get(hash) ?? null;
    },
  };
  let target = new LocalSqliteTarget(options);
  t.after(() => {
    target.close();
    rmSync(root, { recursive: true, force: true });
  });
  const adapter: Target = {
    execute: (job, inputs) => target.execute(job, inputs),
    reconcile: (job) => target.reconcile(job),
    observe: (org, r) => target.observe(org, r),
  };
  const baseUrl = "https://host.test/v1";
  const api = createApi({
    baseUrl,
    store: memoryStore(),
    keys: await HostKeys.fromBytes(new Uint8Array(32).fill(1), new Uint8Array(32).fill(2)),
    forms: sqliteForms.map((f) => ({ ...f, listed: true })),
    capacity: 30,
    target: adapter,
    authorize: function* () {
      yield* get("fixture", "rights");
      return { write: true, billing: true };
    },
    authenticate: async () => ({ organization, actor: "owner", sessionId: null }),
  });
  const call = async <T>(
    path: string,
    status: number,
    method = "GET",
    body?: object,
    generation?: number,
    key: string = crypto.randomUUID(),
  ): Promise<T> => {
    const response = await api.fetch(
      new Request(baseUrl + path, {
        method,
        headers: {
          Authorization: "Bearer local-fixture",
          ...(method === "GET" ? {} : { "Idempotency-Key": key }),
          ...(body ? { "Content-Type": "application/json" } : {}),
          ...(generation ? { "Expected-Generation": String(generation) } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    );
    const text = await response.text();
    assert.equal(response.status, status, text);
    return JSON.parse(text || "null") as T;
  };
  const create = async (form: string, spec: object = {}) => {
    const key = crypto.randomUUID();
    const body = { form, spec, name: `fixture-${crypto.randomUUID()}` };
    const op = await call<Operation>("/resources", 202, "POST", body, undefined, key);
    assert.equal(
      (await call<Operation>("/resources", 202, "POST", body, undefined, key)).id,
      op.id,
    );
    return op;
  };
  const settle = async (op: Operation) => {
    const result = await api.host.dispatch(organization, op.id, adapter);
    assert.equal(result?.status, "succeeded", JSON.stringify(result));
    return op.resourceUid;
  };
  const install = async (form: string, spec: object = {}) => settle(await create(form, spec));
  const store = async (set: ValidatedMigrationSet) => {
    sets.set(set.manifestSha256, set);
    const uid = await install(SET, specSet(set));
    sets.delete(set.manifestSha256);
    return uid;
  };
  const read = (uid: string) => call<Resource>(`/resources/${uid}?refresh=true`, 200);
  const remove = async (uid: string, generation = 1) =>
    settle(await call<Operation>(`/resources/${uid}`, 202, "DELETE", undefined, generation));
  const restart = () => {
    target.close();
    target = new LocalSqliteTarget(options);
  };
  return {
    root,
    options,
    restart,
    call,
    api,
    create,
    install,
    store,
    read,
    remove,
    settle,
    get target() {
      return target;
    },
  };
}

test("HTTP lifecycle survives a lost application receipt, restart and history extension", async (t) => {
  const f = await fixture(t);
  assert.throws(() => new LocalSqliteTarget(f.options));
  const uid = await f.install(DATABASE);
  const set = verified(initial);
  const setUid = await f.store(set);
  assert.deepEqual((await f.read(setUid)).observed, set.metadata());
  const op = await f.create(APPLICATION, specFor(uid, setUid));
  const target = f.target;
  const lost: Target = {
    async execute(job, inputs) {
      await target.execute(job, inputs);
      throw new Error("lost reply");
    },
    reconcile: (job) => target.reconcile(job),
    observe: (org, r) => target.observe(org, r),
  };
  assert.equal(await f.api.host.dispatch(organization, op.id, lost), undefined);
  assert.equal((await f.call<Operation>(`/operations/${op.id}`, 200)).reconciling, true);
  await f.call(`/resources/${op.resourceUid}?refresh=true`, 409);
  f.restart();
  await f.settle(op);
  const app = await f.read(op.resourceUid);
  assert.equal(app.observed.ready, true);
  assert.deepEqual(app.observed.appliedEntries, set.entries);
  await f.call(`/resources/${app.uid}`, 204, "PUT", { spec: app.spec }, 1);
  for (const id of [uid, setUid]) await f.call(`/resources/${id}`, 409, "DELETE", undefined, 1);
  let active = true;
  const binding = f.target.binding(organization, uid, () => active);
  assert.deepEqual(Object.keys(binding).sort(), ["execute", "query", "transaction"]);
  assert.equal((await binding.query("SELECT n FROM counter")).rows[0]?.n, 1);
  assert.equal((await binding.execute("UPDATE counter SET n=n+1")).rowsWritten, 1);
  await binding.transaction([{ sql: "UPDATE counter SET n=n+1" }]);
  const newer = await f.store(verified(initial, "UPDATE counter SET n=n+10"));
  const extension = await f.install(APPLICATION, specFor(uid, newer));
  assert.equal((await f.read(app.uid)).observed.ready, false);
  assert.equal((await f.read(extension)).observed.ready, true);
  await f.remove(extension);
  await f.remove(newer);
  await f.remove(app.uid);
  await f.remove(setUid);
  assert.equal((await binding.query("SELECT n FROM counter")).rows[0]?.n, 13);
  active = false;
  await assert.rejects(binding.query("SELECT 1"));
  active = true;
  await f.remove(uid);
  await assert.rejects(binding.query("SELECT 1"));
  await f.call(`/resources/${uid}`, 404);
});

test("a partial SQL failure keeps references and the exact prefix across restart", async (t) => {
  const f = await fixture(t);
  const uid = await f.install(DATABASE);
  const set = await f.store(
    verified(initial, "UPDATE counter SET n=9; INSERT INTO private_missing VALUES(1)"),
  );
  const op = await f.create(APPLICATION, specFor(uid, set));
  const failure = await f.api.host.dispatch(organization, op.id, f.target);
  assert.equal(failure?.effect, "partial");
  assert.equal(failure?.error?.code, "migration_sql_error");
  assert.doesNotMatch(JSON.stringify(failure), /private_missing/);
  f.restart();
  const state = await f.read(op.resourceUid);
  assert.equal(state.observed.ready, false);
  assert.deepEqual(state.observed.appliedEntries, verified(initial).entries);
  await f.call(`/resources/${uid}`, 409, "DELETE", undefined, 1);
  await f.call(`/resources/${set}`, 409, "DELETE", undefined, 1);
  const binding = f.target.binding(organization, uid, () => true);
  assert.equal((await binding.query("SELECT n FROM counter")).rows[0]?.n, 1);
  const incompatible = await f.store(verified("SELECT 1"));
  const conflict = await f.create(APPLICATION, specFor(uid, incompatible));
  const blocked = await f.api.host.dispatch(organization, conflict.id, f.target);
  assert.equal(blocked?.error?.code, "migration_history_conflict");
  assert.equal(blocked?.effect, "none");
  await f.call(`/resources/${incompatible}`, 409, "DELETE", undefined, 1);
  await f.remove(conflict.resourceUid);
  await f.remove(op.resourceUid);
  const corrected = await f.store(verified(initial, "UPDATE counter SET n=n+2"));
  await f.install(APPLICATION, specFor(uid, corrected));
  assert.equal((await binding.query("SELECT n FROM counter")).rows[0]?.n, 3);
  f.restart();
  await assert.rejects(binding.query("SELECT n FROM counter"));
});

test("missing database is never silently re-created and unavailable archive is not a fresh observation", async (t) => {
  const f = await fixture(t);
  const uid = await f.install(DATABASE);
  const set = await f.store(verified(initial));
  const root = join(f.root, digest(organization));
  const before = await f.read(set);
  writeFileSync(ValidatedMigrationSet.storagePath(root, set), "broken");
  await f.call(`/resources/${set}?refresh=true`, 503);
  assert.deepEqual(await f.call<Resource>(`/resources/${set}`, 200), before);
  unlinkSync(NativeSqliteDatabase.path(root, uid));
  assert.deepEqual((await f.read(uid)).observed, { databaseExists: false });
  const update = await f.call<Operation>(
    `/resources/${uid}`,
    202,
    "PUT",
    { spec: {}, force: true },
    1,
  );
  assert.equal((await f.api.host.dispatch(organization, update.id, f.target))?.status, "failed");
  assert.deepEqual((await f.read(uid)).observed, { databaseExists: false });
  await f.remove(uid, 2);
});

test("a fenced or conflicting delivery never adopts a file or mints a second receipt", async (t) => {
  const f = await fixture(t);
  const job: Job = {
    organization,
    form: DATABASE,
    action: "create",
    spec: {},
    operationId: "op-first",
    generation: 1,
    resourceUid: "db-first",
  };
  const receipt = await f.target.reconcile(job);
  assert.equal(receipt.status, "failed");
  assert.deepEqual(await f.target.execute(job, {}), receipt);
  assert.throws(() => f.target.binding(organization, job.resourceUid, () => true));
  const recovery = { ...job, action: "update" as const, generation: 2, operationId: "op-recovery" };
  assert.equal((await f.target.execute(recovery, {})).status, "succeeded");
  const second = { ...job, operationId: "op-second", resourceUid: "db-second" };
  const result = await f.target.execute(second, {});
  assert.equal(result.status, "succeeded");
  f.restart();
  assert.deepEqual(await f.target.fence(second), result);
  await assert.rejects(f.target.execute({ ...second, organization: "other" }, {}));
  await assert.rejects(f.target.execute({ ...second, resourceUid: "db-third" }, {}));
  await assert.rejects(
    f.target.execute({ ...second, action: "update", operationId: "op-third" }, {}),
  );
  assert.throws(() => f.target.binding("other", second.resourceUid, () => true));
  const orphan = NativeSqliteDatabase.create(join(f.root, digest(organization)), "unmanaged");
  orphan.close();
  const unknown = { ...job, operationId: "op-fourth", resourceUid: "unmanaged" };
  assert.equal((await f.target.execute(unknown, {})).status, "failed");
  assert.equal(
    (
      await f.target.execute(
        { ...unknown, action: "delete", generation: 2, operationId: "op-fifth" },
        {},
      )
    ).status,
    "failed",
  );
  NativeSqliteDatabase.open(join(f.root, digest(organization)), "unmanaged").close();
});

test("a corrupt archive fails Application before SQL and retains both references", async (t) => {
  const f = await fixture(t);
  const uid = await f.install(DATABASE);
  const set = await f.store(verified(initial));
  const op = await f.create(APPLICATION, specFor(uid, set));
  writeFileSync(
    ValidatedMigrationSet.storagePath(join(f.root, digest(organization)), set),
    "broken",
  );
  const failure = await f.api.host.dispatch(organization, op.id, f.target);
  assert.equal(failure?.error?.code, "artifact_invalid");
  assert.equal(failure?.effect, "none");
  await f.call(`/resources/${set}`, 409, "DELETE", undefined, 1);
  await f.call(`/resources/${uid}`, 409, "DELETE", undefined, 1);
});

for (const stop of [true, false])
  test(`process loss after first file, ${stop ? "deadline fence" : "normal reconciliation"}`, async (t) => {
    const f = await fixture(t);
    const uid = await f.install(DATABASE);
    const set = await f.store(verified(initial, "UPDATE counter SET n=n+4"));
    const spec = specFor(uid, set);
    const op = await f.create(APPLICATION, spec);
    const pending = await f.call<Resource>(`/resources/${op.resourceUid}`, 200);
    const job: Job = {
      organization,
      resourceName: pending.name,
      form: APPLICATION,
      action: "create",
      spec,
      operationId: op.id,
      generation: 1,
      resourceUid: op.resourceUid,
    };
    let interruption: { job: Job; status: number | null; stderr: string } | undefined;
    const lost: Target = {
      async execute(actual) {
        f.target.close();
        const child = spawnSync(
          process.execPath,
          [
            fileURLToPath(new URL("./interrupt.mjs", import.meta.url)),
            f.root,
            JSON.stringify(actual),
          ],
          { encoding: "utf8" },
        );
        interruption = { job: actual, status: child.status, stderr: child.stderr };
        throw new Error("Simulated lost response");
      },
      reconcile: async () => ({ status: "unknown" }),
      observe: (owner, r) => f.target.observe(owner, r),
    };
    assert.equal(await f.api.host.dispatch(organization, op.id, lost), undefined);
    // The Host treats every thrown adapter error as unknown. Check the point
    // reached by the child outside that catch boundary.
    assert.ok(interruption);
    assert.deepEqual(interruption.job, job);
    assert.equal(interruption.status, 43, interruption.stderr);
    f.restart();
    const binding = f.target.binding(organization, uid, () => true);
    // While the crashed SQLiteMigrationApplication attempt is unresolved, guest bindings must reject.
    await assert.rejects(binding.query("SELECT n FROM counter"), { name: "backend_unavailable" });
    await assert.rejects(binding.execute("UPDATE counter SET n=99"), {
      name: "backend_unavailable",
    });
    await assert.rejects(binding.transaction([{ sql: "SELECT n FROM counter" }]), {
      name: "backend_unavailable",
    });
    const probe = NativeSqliteDatabase.open(join(f.root, digest(organization)), uid);
    try {
      assert.equal((await probe.query("SELECT n FROM counter")).rows[0]?.n, 1);
    } finally {
      probe.close();
    }
    if (stop) {
      const file = NativeSqliteDatabase.path(join(f.root, digest(organization)), uid);
      const { renameSync } = await import("node:fs");
      renameSync(file, file + ".offline");
      assert.deepEqual(await f.target.fence(job), { status: "unknown" });
      renameSync(file + ".offline", file);
      const receipt = await f.target.fence(job);
      assert.equal(receipt.status, "failed");
      if (receipt.status === "failed") assert.equal(receipt.effect, "partial");
      const result = await f.api.host.dispatch(organization, op.id, f.target);
      assert.equal(result?.effect, "partial");
      assert.equal((await binding.query("SELECT n FROM counter")).rows[0]?.n, 1);
      const retry = await f.call<Operation>(
        `/resources/${op.resourceUid}`,
        202,
        "PUT",
        { spec },
        1,
      );
      await f.settle(retry);
    } else {
      await f.settle(op);
      assert.equal((await f.target.fence(job)).status, "succeeded");
    }
    assert.equal((await binding.query("SELECT n FROM counter")).rows[0]?.n, 5);
  });

function dbFile(root: string, uid: string) {
  return NativeSqliteDatabase.path(join(root, digest(organization)), uid);
}

test("a warm WAL never shares session state or grants, and DELETE closes it", async (t) => {
  const f = await fixture(t);
  const uid = await f.install(DATABASE);
  const set = await f.store(verified(initial));
  const app = await f.install(APPLICATION, specFor(uid, set));
  const file = dbFile(f.root, uid);
  let active = false;
  const binding = f.target.binding(organization, uid, () => active);
  await assert.rejects(binding.query("SELECT 1"), /Inactive SQLite binding/);
  assert.equal(existsSync(`${file}-wal`), false);
  active = true;
  const counters = "SELECT changes() AS c, total_changes() AS t, last_insert_rowid() AS i";
  const tx = await binding.transaction([
    { sql: "INSERT INTO counter VALUES(2)" },
    { sql: counters },
  ]);
  assert.deepEqual({ ...tx.results[1]?.rows[0] }, { c: 1, t: 1, i: 2 });
  assert.ok(statSync(`${file}-wal`).size > 32);
  assert.deepEqual({ ...(await binding.query(counters)).rows[0] }, { c: 0, t: 0, i: 0 });
  active = false;
  await assert.rejects(binding.execute("DELETE FROM counter"), /Inactive SQLite binding/);
  const other = f.target.binding(organization, uid, () => true);
  assert.equal((await other.query("SELECT sum(n) AS n FROM counter")).rows[0]?.n, 3);
  await f.remove(app);
  await f.remove(set);
  await f.remove(uid);
  for (const suffix of ["", "-wal", "-shm"]) assert.equal(existsSync(file + suffix), false);
  await assert.rejects(other.query("SELECT 1"));
});

test("WAL handles are bounded, prefer active databases and drain on shutdown", async (t) => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const uids: string[] = [];
  for (let i = 0; i < 17; i++) uids.push(await f.install(DATABASE));
  const open = () => uids.filter((uid) => existsSync(`${dbFile(f.root, uid)}-wal`));
  const touch = async (uid: string) => {
    await f.target.binding(organization, uid, () => true).query("SELECT 1");
  };
  for (const uid of uids) await touch(uid);
  assert.deepEqual(open(), uids.slice(0, 16));
  const first = uids[0];
  const last = uids[16];
  assert.ok(first && last);
  t.mock.timers.tick(29_999);
  await touch(first);
  await touch(last);
  assert.deepEqual(open(), uids.slice(0, 16));
  t.mock.timers.tick(1);
  assert.deepEqual(open(), [first]);
  await touch(last);
  assert.deepEqual(open(), [first, last]);
  t.mock.timers.tick(30_000);
  assert.deepEqual(open(), []);
  await touch(first);
  f.restart();
  assert.deepEqual(open(), []);
});

test("idle cleanup retries a failed close and the next call can reopen the same database", async (t) => {
  const f = await fixture(t);
  const uid = await f.install(DATABASE);
  const file = dbFile(f.root, uid);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const binding = f.target.binding(organization, uid, () => true);
  await binding.query("SELECT 1");
  const spy = t.mock.method(
    NativeSqliteDatabase.prototype,
    "close",
    () => {
      throw new Error("idle close interrupted");
    },
    { times: 1 },
  );
  try {
    t.mock.timers.tick(30_000);
    assert.equal(spy.mock.callCount(), 1);
    assert.equal(existsSync(`${file}-wal`), true);
    t.mock.timers.tick(30_000);
    assert.equal(existsSync(`${file}-wal`), false);
    await binding.query("SELECT 1");
  } finally {
    spy.mock.restore();
  }
});

test("WAL shutdown retries a failed close without releasing the placement lease", async (t) => {
  const f = await fixture(t);
  const a = await f.install(DATABASE);
  const b = await f.install(DATABASE);
  const binding = f.target.binding(organization, a, () => true);
  await binding.query("SELECT 1");
  await f.target.binding(organization, b, () => true).query("SELECT 1");
  const spy = t.mock.method(
    NativeSqliteDatabase.prototype,
    "close",
    () => {
      throw new Error("close interrupted");
    },
    { times: 1 },
  );
  try {
    assert.throws(() => f.target.close(), AggregateError);
    assert.equal(existsSync(`${dbFile(f.root, b)}-wal`), false);
    assert.throws(() => new LocalSqliteTarget(f.options));
    await assert.rejects(binding.query("SELECT 1"));
  } finally {
    spy.mock.restore();
  }
  f.restart();
  assert.equal(existsSync(`${dbFile(f.root, a)}-wal`), false);
  await assert.rejects(binding.query("SELECT 1"));
});

const meteredMinute = Date.UTC(2026, 11, 12, 1);
async function meteredFixture(t: import("node:test").TestContext) {
  let at = meteredMinute + 100;
  const f = await fixture(t, { meter: true, rpoGuard: true, now: () => at });
  const uid = await f.install(DATABASE);
  const child = (boundary: string, code: number, job?: Job) => {
    f.target.close();
    at += 1_000;
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("./interrupt.mjs", import.meta.url)),
        f.root,
        `--meter-${boundary}`,
        organization,
        uid,
        String(at),
        ...(job ? [JSON.stringify(job)] : []),
      ],
      { encoding: "utf8" },
    );
    assert.equal(result.status, code, result.stderr);
    f.restart();
  };
  const close = () => {
    at = meteredMinute + 60_000;
    return f.target.closeMeter(organization, uid, meteredMinute);
  };
  return { f, uid, child, close };
}

test("meter recovers each side of app COMMIT and journal COMMIT without replaying SQL", async (t) => {
  const { f, uid, child, close } = await meteredFixture(t);
  await f.install(APPLICATION, specFor(uid, await f.store(verified(initial))));
  for (const [boundary, code, value, sequence] of [
    ["prepared", 51, 1, 1],
    ["committed", 52, 2, 2],
    ["settling", 53, 4, 3],
    ["finished", 54, 5, 4],
  ] as const) {
    child(boundary, code);
    assert.equal(f.target.rpoStatus(organization, uid).writeSeq, sequence);
    f.restart();
    assert.equal(f.target.rpoStatus(organization, uid).writeSeq, sequence);
    const row = await f.target
      .binding(organization, uid, () => true)
      .query("SELECT n FROM counter");
    assert.equal(row.rows[0]?.n, value);
  }
  const summary = close();
  // 1 migration row + one execute + two transaction rows + one execute.
  assert.equal(summary.reportedChanges.quantity, "5");
  assert.equal(summary.outputRows.quantity, "5");
  assert.equal(summary.rowsReadAvailability, "unavailable");
  f.restart();
  assert.deepEqual(close(), summary);
  const db = new DatabaseSync(join(f.root, digest(organization), "journal.sqlite"), {
    readOnly: true,
  });
  try {
    const rows = db
      .prepare(
        "SELECT id,rows_written FROM meter_events WHERE uid=? AND rows_written>0 ORDER BY occurred_at",
      )
      .all(uid);
    assert.deepEqual(
      rows.map((r) => r.rows_written),
      [1, 1, 2, 1],
    );
    assert.equal(new Set(rows.map((r) => r.id)).size, 4);
    assert.equal(
      db.prepare("SELECT pending FROM meter_write_head WHERE uid=?").get(uid)?.pending,
      null,
    );
  } finally {
    db.close();
  }
});

test("receipt settlement survives an interrupted migration file and resumes the remaining prefix", async (t) => {
  const { f, uid, child, close } = await meteredFixture(t);
  const set = await f.store(verified(initial, "UPDATE counter SET n=n+4"));
  const job: Job = {
    organization,
    resourceUid: "receipt-application",
    operationId: "receipt-apply",
    generation: 1,
    form: APPLICATION,
    action: "create",
    spec: specFor(uid, set),
  };
  child("committed", 52, job);
  assert.equal(f.target.rpoStatus(organization, uid).writeSeq, 1);
  const receipt = await f.target.reconcile(job);
  assert.equal(receipt.status, "succeeded");
  f.restart();
  assert.deepEqual(await f.target.reconcile(job), receipt);
  assert.equal(f.target.rpoStatus(organization, uid).writeSeq, 2);
  const row = await f.target.binding(organization, uid, () => true).query("SELECT n FROM counter");
  assert.equal(row.rows[0]?.n, 5);
  assert.equal(close().reportedChanges.quantity, "2");
});

test("an unresolved receipt holds closing and backup confirmation until the exact file is present", async (t) => {
  const { f, uid, child, close } = await meteredFixture(t);
  await f.install(APPLICATION, specFor(uid, await f.store(verified(initial))));
  const neighbor = await f.install(DATABASE);
  child("committed", 52);
  const file = dbFile(f.root, uid);
  const direct = new DatabaseSync(file);
  const prior = direct.prepare("SELECT event FROM _takos_write_receipt").get()?.event;
  assert.equal(typeof prior, "string");
  direct.prepare("UPDATE _takos_write_receipt SET event=?").run(crypto.randomUUID());
  direct.close();
  assert.throws(close, /Unresolved SQLite write receipt/);
  const other = f.target.binding(organization, neighbor, () => true);
  assert.equal((await other.query("SELECT 1 AS n")).rows[0]?.n, 1);
  await assert.rejects(
    f.target.execute(
      {
        organization,
        resourceUid: uid,
        operationId: "no-premature-delete",
        form: DATABASE,
        action: "delete",
        generation: 2,
        spec: {},
      },
      {},
    ),
    /Unresolved SQLite write receipt/,
  );
  assert.throws(
    () => f.target.binding(organization, uid, () => true),
    /Unresolved SQLite write receipt/,
  );
  assert.throws(
    () => f.target.confirmBackup(organization, uid, {}),
    /Unresolved SQLite write receipt/,
  );
  assert.throws(
    () => f.target.relocate(organization, uid, "replacement", 1),
    /Unresolved SQLite write receipt/,
  );
  const repair = new DatabaseSync(file);
  repair.prepare("UPDATE _takos_write_receipt SET event=?").run(String(prior));
  repair.close();
  assert.equal(close().reportedChanges.quantity, "2");
  assert.equal(f.target.rpoStatus(organization, uid).writeSeq, 2);
  // Even without a pending intent the owner detects a regressed image.
  f.target.close();
  const replaced = new DatabaseSync(file);
  replaced.prepare("UPDATE _takos_write_receipt SET event=?").run(crypto.randomUUID());
  replaced.close();
  f.restart();
  assert.throws(close, /Unresolved SQLite write receipt/);
  assert.throws(
    () => f.target.confirmBackup(organization, uid, {}),
    /Unresolved SQLite write receipt/,
  );
  const rejectedSnapshot = join(f.root, "rejected.snapshot");
  assert.throws(
    () => f.target.exportSnapshotToFile(organization, uid, rejectedSnapshot),
    /Unresolved SQLite write receipt/,
  );
  await assert.rejects(
    f.target.onlineBackupToFile(organization, uid, rejectedSnapshot),
    /Unresolved SQLite write receipt/,
  );
  assert.equal(existsSync(rejectedSnapshot), false);
  assert.throws(
    () => f.target.relocate(organization, uid, "stale", 1),
    /Unresolved SQLite write receipt/,
  );
  await assert.rejects(f.target.binding(organization, uid, () => true).query("SELECT 1"), {
    name: "backend_unavailable",
  });
});

test("the private commit marker never changes guest row counts and cannot be used by migrations", async (t) => {
  const { f, uid, close } = await meteredFixture(t);
  await f.install(APPLICATION, specFor(uid, await f.store(verified(initial))));
  const binding = f.target.binding(organization, uid, () => true);
  for (const statement of [
    "SELECT * FROM _takos_write_receipt",
    "UPDATE _takos_write_receipt SET event='bad'",
    "DELETE FROM _TAKOS_WRITE_RECEIPT",
  ]) {
    await assert.rejects(binding.execute(statement), { name: "sql_error" });
  }
  for (const [index, statement] of [
    "DROP TABLE _takos_write_receipt",
    "SELECT event FROM _TAKOS_WRITE_RECEIPT",
    "PRAGMA table_info('_takos_write_receipt')",
    "CREATE TRIGGER marker_hook AFTER UPDATE ON _takos_write_receipt BEGIN UPDATE counter SET n=2; END",
  ].entries()) {
    const set = await f.store(verified(initial, statement));
    const result = await f.target.execute(
      {
        organization,
        resourceUid: `marker-forbidden-${index}`,
        operationId: `marker-op-${index}`,
        generation: 1,
        action: "create",
        form: APPLICATION,
        spec: specFor(uid, set),
      },
      {},
    );
    assert.equal(result.status, "failed");
    assert.equal(result.code, "migration_sql_error");
  }
  const step = await binding.transaction([
    { sql: "UPDATE counter SET n=3" },
    { sql: "SELECT changes() AS c,total_changes() AS t" },
  ]);
  assert.equal(step.results[0]?.rowsWritten, 1);
  assert.deepEqual({ ...step.results[1]?.rows[0] }, { c: 1, t: 1 });
  assert.equal(close().reportedChanges.quantity, "2");
});

test("a metered restore binds its source marker without inheriting the source charge", async (t) => {
  let now = meteredMinute + 10_000;
  const options = { meter: true, rpoGuard: true, now: () => now };
  const source = await fixture(t, options),
    destination = await fixture(t, options);
  const from = await source.install(DATABASE);
  const to = await destination.install(DATABASE);
  await source.install(APPLICATION, specFor(from, await source.store(verified(initial))));
  const image = source.target.prepareRecovery({
    source: { organization, uid: from, placementId: "initial", generation: 1 },
    destination: { organization, uid: to, placementId: "restored", generation: 1 },
  });
  const expected = { plan: image.plan, sha256: image.sha256, appliedEntries: image.appliedEntries };
  destination.target.stageRecovery(organization, to, image, expected);
  // Fail after the placement update has begun. Both placement and
  // storage accounting must remain at the original destination.
  const database = join(destination.root, digest(organization), "journal.sqlite");
  const inspect = new DatabaseSync(database);
  try {
    const before = destination.target.meterPolicy(organization, to);
    inspect.exec(
      "CREATE TRIGGER interrupt_promotion BEFORE UPDATE OF state ON recovery_destination BEGIN SELECT RAISE(ABORT,'stop before confirmation'); END",
    );
    now += 1000;
    assert.throws(
      () => destination.target.confirmRecovery(organization, to, expected),
      /stop before confirmation/,
    );
    assert.deepEqual(destination.target.meterPolicy(organization, to), before);
    assert.equal(
      inspect.prepare("SELECT token FROM meter_write_head WHERE uid=?").get(to)?.token,
      null,
    );
    assert.throws(() => destination.target.binding(organization, to, () => true));
    inspect.exec("DROP TRIGGER interrupt_promotion");
  } finally {
    inspect.close();
  }
  destination.restart();
  destination.target.confirmRecovery(organization, to, expected);
  const size = destination.target.meterPolicy(organization, to).currentBytes;
  assert.equal(size, source.target.meterPolicy(organization, from).currentBytes);
  const db = destination.target.binding(organization, to, () => true);
  assert.equal((await db.query("SELECT n FROM counter")).rows[0]?.n, 1);
  assert.equal((await db.execute("UPDATE counter SET n=n+1")).rowsWritten, 1);
  destination.restart();
  destination.target.confirmRecovery(organization, to, expected);
  destination.target.relocate(organization, to, "new-placement", 2);
  destination.restart();
  assert.equal(
    (await destination.target.binding(organization, to, () => true).query("SELECT n FROM counter"))
      .rows[0]?.n,
    2,
  );
  now = meteredMinute + 60_000;
  assert.equal(
    source.target.closeMeter(organization, from, meteredMinute).reportedChanges.quantity,
    "1",
  );
  assert.equal(
    destination.target.closeMeter(organization, to, meteredMinute).reportedChanges.quantity,
    "1",
  );
  assert.equal(destination.target.rpoStatus(organization, to).writeSeq, 1);
});

test("a missing journal head never turns an existing metered file into a fresh database", async (t) => {
  const { f, uid, close } = await meteredFixture(t);
  await f.install(APPLICATION, specFor(uid, await f.store(verified(initial))));
  f.target.close();
  const journal = new DatabaseSync(join(f.root, digest(organization), "journal.sqlite"));
  const removed = journal.prepare("DELETE FROM meter_write_head WHERE uid=?").run(uid);
  journal.close();
  assert.equal(removed.changes, 1);
  f.restart();
  assert.throws(close, /Unresolved SQLite write receipt/);
  assert.throws(
    () => f.target.binding(organization, uid, () => true),
    /Unresolved SQLite write receipt/,
  );
});

test("metering cannot use a separate external write sequence journal", async (t) => {
  const f = await fixture(t);
  const guard = new SqliteRpoGuard();
  f.target.close();
  try {
    assert.throws(
      () => new LocalSqliteTarget({ ...f.options, meter: true, rpoGuard: guard }),
      /journal-backed RPO/,
    );
  } finally {
    guard.close();
  }
});

test("a committed WAL survives process loss and moves with the fenced snapshot", async (t) => {
  const f = await fixture(t);
  const uid = await f.install(DATABASE);
  const set = verified(initial);
  const app = await f.install(APPLICATION, specFor(uid, await f.store(set)));
  f.target.close();
  const child = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL("./interrupt.mjs", import.meta.url)),
      f.root,
      "--after-write",
      organization,
      uid,
    ],
    { encoding: "utf8" },
  );
  assert.equal(child.status, 44, child.stderr);
  assert.ok(statSync(`${dbFile(f.root, uid)}-wal`).size > 32);
  f.restart();
  const read = "SELECT n FROM counter";
  const binding = f.target.binding(organization, uid, () => true);
  assert.equal((await binding.query(read)).rows[0]?.n, 43);
  assert.deepEqual((await f.read(app)).observed.appliedEntries, set.entries);
  await binding.execute("UPDATE counter SET n=n+1");
  const destination = join(f.root, "destination");
  const source = join(f.root, digest(organization));
  const receipt = relocateSqlite(source, destination, uid, 2);
  await assert.rejects(binding.execute("UPDATE counter SET n=0"), { name: "backend_unavailable" });
  await assert.rejects(binding.query(read), { name: "backend_unavailable" });
  assert.deepEqual(relocateSqlite(source, destination, uid, 2), receipt);
  const moved = NativeSqliteDatabase.open(destination, uid);
  try {
    assert.equal((await moved.query(read)).rows[0]?.n, 44);
    assert.deepEqual(
      moved.migrationEntries().map(({ path, hash }) => ({ path, sha256: hash })),
      set.entries,
    );
  } finally {
    moved.close();
  }
});

test("SQLite calls capture SQL, parameters and BLOBs before awaiting admission", async (t) => {
  const f = await fixture(t);
  const uid = await f.install(DATABASE);
  const set = await f.store(verified(initial));
  await f.install(APPLICATION, specFor(uid, set));
  const binding = f.target.binding(organization, uid, () => true);
  const values = [2];
  const blob = { encoding: "base64" as const, data: "AP8=" };
  const statement = { sql: "UPDATE counter SET n=n+?", params: [3] };
  const statements = [statement];
  const first = binding.execute("UPDATE counter SET n=n+?", values);
  const second = binding.transaction(statements);
  const third = binding.query("SELECT n, hex(?) AS payload FROM counter", [blob]);
  values[0] = 100;
  statement.sql = "DELETE FROM counter";
  statement.params[0] = 200;
  statements.length = 0;
  blob.data = "AA==";
  const [a, b, c] = await Promise.all([first, second, third]);
  assert.equal(a.rowsWritten, 1);
  assert.equal(b.results[0]?.rowsWritten, 1);
  assert.deepEqual({ ...c.rows[0] }, { n: 6, payload: "00FF" });
  await assert.rejects(binding.query("SELECT * FROM missing"), { name: "sql_error" });
  await assert.rejects(binding.query("SELECT 9007199254740992 AS big"), {
    name: "numeric_out_of_range",
  });
  await assert.rejects(
    Reflect.apply(binding.transaction, binding, [[{ sql: "SELECT 1" }], "extra"]),
    TypeError,
  );
});

test("revocation, shutdown and deletion fence previously queued work", async (t) => {
  const f = await fixture(t);
  const uid = await f.install(DATABASE);
  const set = await f.store(verified(initial));
  const app = await f.install(APPLICATION, specFor(uid, set));
  let active = true;
  const binding = f.target.binding(organization, uid, () => active);
  const rejected = { name: "backend_unavailable" };
  const revoked = binding.execute("UPDATE counter SET n=2");
  active = false;
  await assert.rejects(revoked, rejected);
  active = true;
  const beforeRestart = binding.transaction([{ sql: "UPDATE counter SET n=3" }]);
  f.restart();
  await assert.rejects(beforeRestart, rejected);
  const next = f.target.binding(organization, uid, () => true);
  assert.equal((await next.query("SELECT n FROM counter")).rows[0]?.n, 1);
  await f.remove(app);
  await f.remove(set);
  const blocked = Promise.withResolvers<void>();
  const holding = localSqliteAdmission.submit(organization, uid, () => blocked.promise);
  const late = assert.rejects(next.execute("UPDATE counter SET n=4"), rejected);
  try {
    await f.remove(uid);
  } finally {
    blocked.resolve();
    await holding;
  }
  await late;
  assert.equal(existsSync(dbFile(f.root, uid)), false);
});

test("expired calls release bytes and never change data, write receipts or usage", async (t) => {
  const inputBudget = new SqliteInputBudget({ database: 4096, organization: 4096, node: 4096 });
  let at = meteredMinute + 100;
  const f = await fixture(t, {
    inputBudget,
    maxQueueWaitMs: 100,
    meter: true,
    rpoGuard: true,
    now: () => at,
  });
  const uid = await f.install(DATABASE);
  await f.install(APPLICATION, specFor(uid, await f.store(verified(initial))));
  const db = f.target.binding(organization, uid, () => true);
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const held = localSqliteAdmission.submit(organization, uid, () => {
    started.resolve();
    return gate.promise;
  });
  await started.promise;
  try {
    const rejected = { name: "backend_unavailable", message: "SQLite queue wait limit exceeded" };
    const waiting = Promise.all([
      assert.rejects(db.execute("UPDATE counter SET n=99"), rejected),
      assert.rejects(db.query("SELECT n FROM counter"), rejected),
      assert.rejects(db.transaction([{ sql: "UPDATE counter SET n=100" }]), rejected),
    ]);
    assert.ok(inputBudget.pending(organization, uid).node > 0);
    await waiting;
    assert.deepEqual(inputBudget.pending(organization, uid), {
      node: 0,
      organization: 0,
      database: 0,
    });
  } finally {
    gate.resolve();
    await held;
  }
  assert.equal((await db.query("SELECT n FROM counter")).rows[0]?.n, 1);
  assert.equal(f.target.rpoStatus(organization, uid).writeSeq, 1);
  f.restart();
  at = meteredMinute + 60_000;
  const report = f.target.closeMeter(organization, uid, meteredMinute);
  assert.equal(report.reportedChanges.quantity, "1"); // migration only
  assert.equal(report.outputRows.quantity, "1"); // the fresh query
});

test("local admission bounds one database and still dispatches its neighbor", async (t) => {
  const f = await fixture(t);
  const [a, b] = [await f.install(DATABASE), await f.install(DATABASE)];
  const hot = f.target.binding(organization, a, () => true);
  const warm = f.target.binding(organization, b, () => true);
  const uids: string[] = [];
  const unsubscribe = localSqliteAdmission.observe((timing) => uids.push(timing.uid));
  try {
    const backlog = Array.from({ length: 64 }, () => hot.query("SELECT 1"));
    const neighbor = warm.query("SELECT 2 AS n");
    await assert.rejects(hot.query("SELECT 3"), { name: "backend_unavailable" });
    await assert.rejects(hot.query("SELECT ?", new Array(1)), TypeError);
    assert.equal((await neighbor).rows[0]?.n, 2);
    assert.deepEqual(uids.slice(0, 2), [a, b]);
    await Promise.all(backlog);
    assert.equal(uids.length, 65);
    assert.equal((await hot.query("SELECT 4 AS n")).rows[0]?.n, 4);
  } finally {
    unsubscribe();
  }
});

test("managed relocation routes app work across two moves and retires old bindings", async (t) => {
  const f = await fixture(t);
  const uid = await f.install(DATABASE);
  const firstSet = await f.store(verified(initial));
  const firstApp = await f.install(APPLICATION, specFor(uid, firstSet));
  const old = f.target.binding(organization, uid, () => true);
  const paused = Promise.withResolvers<void>();
  const holding = localSqliteAdmission.submit(organization, uid, () => paused.promise);
  const queued = assert.rejects(old.execute("UPDATE counter SET n=999"), {
    name: "backend_unavailable",
  });
  try {
    assert.deepEqual(f.target.placement(organization, uid), {
      placementId: "initial",
      generation: 1,
    });
    const first = f.target.relocate(organization, uid, "node-b", 1);
    assert.equal(first.generation, 2);
    assert.deepEqual(f.target.relocate(organization, uid, "node-b", 1), first);
    assert.throws(() => f.target.relocate(organization, uid, "node-c", 1));
    assert.deepEqual(f.target.placement(organization, uid), {
      placementId: "node-b",
      generation: 2,
    });
  } finally {
    paused.resolve();
    await holding;
  }
  await queued;
  await assert.rejects(old.query("SELECT n FROM counter"), { name: "backend_unavailable" });
  const middle = f.target.binding(organization, uid, () => true);
  assert.equal((await middle.query("SELECT n FROM counter")).rows[0]?.n, 1);
  await middle.execute("UPDATE counter SET n=2");
  const secondSet = await f.store(verified(initial, "ALTER TABLE counter ADD COLUMN tag TEXT"));
  const secondApp = await f.install(APPLICATION, specFor(uid, secondSet));
  assert.equal(((await f.read(secondApp)).observed.appliedEntries as unknown[]).length, 2);
  const second = f.target.relocate(organization, uid, "node-c", 2);
  assert.equal(second.generation, 3);
  assert.deepEqual(f.target.relocate(organization, uid, "node-b", 1).generation, 2);
  assert.throws(() => f.target.relocate(organization, uid, "node-d", 2));
  await assert.rejects(middle.execute("UPDATE counter SET n=3"), { name: "backend_unavailable" });
  f.restart();
  assert.deepEqual(f.target.placement(organization, uid), {
    placementId: "node-c",
    generation: 3,
  });
  const current = f.target.binding(organization, uid, () => true);
  assert.equal((await current.query("SELECT n FROM counter")).rows[0]?.n, 2);
  assert.equal(((await f.read(secondApp)).observed.appliedEntries as unknown[]).length, 2);
  await f.remove(secondApp);
  await f.remove(firstApp);
  await f.remove(secondSet);
  await f.remove(firstSet);
  await f.remove(uid);
  const currentRoot = join(f.root, digest(organization), "placements", digest("node-c"));
  const middleRoot = join(f.root, digest(organization), "placements", digest("node-b"));
  assert.equal(existsSync(NativeSqliteDatabase.path(currentRoot, uid)), false);
  assert.equal(
    existsSync(`${NativeSqliteDatabase.path(currentRoot, uid)}.relocation-receipt`),
    false,
  );
  assert.equal(existsSync(currentRoot), false);
  assert.equal(existsSync(dbFile(f.root, uid)), false);
  assert.equal(existsSync(`${dbFile(f.root, uid)}.relocation-2.snapshot`), false);
  assert.equal(existsSync(NativeSqliteDatabase.path(middleRoot, uid)), false);
  assert.equal(
    existsSync(`${NativeSqliteDatabase.path(middleRoot, uid)}.relocation-3.snapshot`),
    false,
  );
  assert.equal(
    existsSync(`${NativeSqliteDatabase.path(middleRoot, uid)}.relocation-receipt`),
    false,
  );
  // .fence tombstones remain intact so open FDs / checkFence() never stop failing closed.
  assert.equal(existsSync(`${dbFile(f.root, uid)}.fence`), true);
  assert.equal(existsSync(`${NativeSqliteDatabase.path(middleRoot, uid)}.fence`), true);
});

test("managed relocation resumes at each local interruption boundary", async (t) => {
  const f = await fixture(t);
  const uid = await f.install(DATABASE);
  const root = join(f.root, digest(organization));
  const destination = (id: string) =>
    NativeSqliteDatabase.path(join(root, "placements", digest(id)), uid);
  const before = f.target.binding(organization, uid, () => true);
  const fence = NativeSqliteDatabase.prototype.fenceForRelocation;
  const fenceSpy = t.mock.method(
    NativeSqliteDatabase.prototype,
    "fenceForRelocation",
    function (this: NativeSqliteDatabase, ...args: Parameters<typeof fence>) {
      fence.apply(this, args);
      throw new Error("stop after source fence");
    },
    { times: 1 },
  );
  try {
    assert.throws(() => f.target.relocate(organization, uid, "node-b", 1));
  } finally {
    fenceSpy.mock.restore();
  }
  await assert.rejects(before.query("SELECT 1"), { name: "backend_unavailable" });
  assert.throws(() => f.target.binding(organization, uid, () => true));
  assert.throws(() => f.target.placement(organization, uid));
  assert.equal(existsSync(`${dbFile(f.root, uid)}.fence`), true);
  f.restart();
  f.target.relocate(organization, uid, "node-b", 1);

  const restore = NativeSqliteDatabase.restore;
  const snapshotSpy = t.mock.method(
    NativeSqliteDatabase,
    "restore",
    () => {
      throw new Error("stop after source snapshot");
    },
    { times: 1 },
  );
  try {
    assert.throws(() => f.target.relocate(organization, uid, "node-c", 2));
  } finally {
    snapshotSpy.mock.restore();
  }
  assert.equal(existsSync(`${destination("node-b")}.relocation-3.snapshot`), true);
  f.restart();
  f.target.relocate(organization, uid, "node-c", 2);

  const installedSpy = t.mock.method(
    NativeSqliteDatabase,
    "restore",
    (...args: Parameters<typeof restore>) => {
      restore(...args).close();
      throw new Error("stop after destination install");
    },
    { times: 1 },
  );
  try {
    assert.throws(() => f.target.relocate(organization, uid, "node-d", 3));
  } finally {
    installedSpy.mock.restore();
  }
  assert.equal(existsSync(destination("node-d")), true);
  assert.equal(existsSync(`${destination("node-d")}.relocation-receipt`), false);
  f.restart();
  f.target.relocate(organization, uid, "node-d", 3);

  let journalLock: DatabaseSync | undefined;
  const receiptSpy = t.mock.method(
    NativeSqliteDatabase,
    "restore",
    (...args: Parameters<typeof restore>) => {
      const db = restore(...args);
      journalLock = new DatabaseSync(join(root, "journal.sqlite"));
      journalLock.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
      return db;
    },
    { times: 1 },
  );
  try {
    assert.throws(() => f.target.relocate(organization, uid, "node-e", 4));
  } finally {
    receiptSpy.mock.restore();
    if (journalLock?.isTransaction) journalLock.exec("ROLLBACK");
    journalLock?.close();
  }
  assert.equal(existsSync(`${destination("node-e")}.relocation-receipt`), true);
  f.restart();
  const receipt = f.target.relocate(organization, uid, "node-e", 4);
  assert.equal(receipt.generation, 5);
  assert.deepEqual(f.target.placement(organization, uid), {
    placementId: "node-e",
    generation: 5,
  });
  assert.equal(
    (await f.target.binding(organization, uid, () => true).query("SELECT 1 AS n")).rows[0]?.n,
    1,
  );
});

test("managed relocation rejects an occupied destination without fencing the active writer", async (t) => {
  const f = await fixture(t);
  const uid = await f.install(DATABASE);
  assert.throws(() => f.target.relocate("other-organization", uid, "node-b", 1));
  assert.throws(() => f.target.relocate(organization, "other-uid", "node-b", 1));
  const occupied = join(f.root, digest(organization), "placements", digest("occupied"));
  NativeSqliteDatabase.create(occupied, uid).close();
  assert.throws(() => f.target.relocate(organization, uid, "occupied", 1));
  assert.equal(existsSync(`${dbFile(f.root, uid)}.fence`), false);
  assert.equal(
    (await f.target.binding(organization, uid, () => true).query("SELECT 1 AS n")).rows[0]?.n,
    1,
  );
});

test("managed recovery freezes one source and opens only a confirmed new placement", async (t) => {
  const source = await fixture(t);
  const destination = await fixture(t);
  const sourceUid = await source.install(DATABASE);
  const set = await source.store(verified(initial));
  const app = await source.install(APPLICATION, specFor(sourceUid, set));
  const destinationUid = await destination.install(DATABASE);
  const old = source.target.binding(organization, sourceUid, () => true);
  const plan = {
    source: { organization, uid: sourceUid, placementId: "initial", generation: 1 },
    destination: { organization, uid: destinationUid, placementId: "recovered", generation: 1 },
  };
  assert.throws(() =>
    source.target.prepareRecovery({
      ...plan,
      destination: { ...plan.destination, organization: "other-organization" },
    }),
  );
  assert.equal((await old.query("SELECT n FROM counter")).rows[0]?.n, 1);
  const image = source.target.prepareRecovery(plan);
  const expected: RecoveryExpectation = {
    plan: image.plan,
    sha256: image.sha256,
    appliedEntries: image.appliedEntries,
  };
  assert.deepEqual(source.target.prepareRecovery(plan), image);
  await assert.rejects(old.execute("UPDATE counter SET n=4"), { name: "backend_unavailable" });
  assert.throws(() => source.target.binding(organization, sourceUid, () => true));
  assert.throws(() =>
    source.target.prepareRecovery({ ...plan, destination: { ...plan.destination, uid: "other" } }),
  );
  const bad = { ...expected, sha256: digest("wrong") };
  assert.throws(() => destination.target.stageRecovery(organization, destinationUid, image, bad));
  const wrongHistory = { ...expected, appliedEntries: [] };
  assert.throws(() =>
    destination.target.stageRecovery(
      organization,
      destinationUid,
      { ...image, appliedEntries: [] },
      wrongHistory,
    ),
  );
  assert.equal(existsSync(`${dbFile(destination.root, destinationUid)}.fence`), false);
  assert.throws(() => destination.target.stageRecovery(organization, "wrong", image, expected));
  destination.target.stageRecovery(organization, destinationUid, image, expected);
  destination.restart();
  assert.deepEqual(
    destination.target.stageRecovery(organization, destinationUid, image, expected),
    expected,
  );
  assert.throws(() => destination.target.binding(organization, destinationUid, () => true));
  const initialFile = dbFile(destination.root, destinationUid);
  assert.equal(existsSync(initialFile), true);
  assert.equal(existsSync(`${initialFile}.fence`), true);
  const restoredFile = NativeSqliteDatabase.path(
    join(destination.root, digest(organization), "placements", digest("recovered")),
    destinationUid,
  );
  assert.equal(existsSync(`${restoredFile}.fence`), true);
  destination.target.confirmRecovery(organization, destinationUid, expected);
  destination.restart();
  assert.deepEqual(
    destination.target.confirmRecovery(organization, destinationUid, expected),
    expected,
  );
  assert.deepEqual(destination.target.placement(organization, destinationUid), {
    placementId: "recovered",
    generation: 2,
  });
  const current = destination.target.binding(organization, destinationUid, () => true);
  assert.equal((await current.query("SELECT n FROM counter")).rows[0]?.n, 1);
  await current.execute("UPDATE counter SET n=3");
  assert.equal((await current.query("SELECT n FROM counter")).rows[0]?.n, 3);
  assert.deepEqual(
    destination.target.confirmRecovery(organization, destinationUid, expected),
    expected,
  );
  assert.deepEqual(
    destination.target.stageRecovery(organization, destinationUid, image, expected),
    expected,
  );
  await assert.rejects(old.query("SELECT n FROM counter"), { name: "backend_unavailable" });
  await source.remove(app);
  await source.remove(set);
  await source.remove(sourceUid);
  assert.equal(existsSync(dbFile(source.root, sourceUid)), false);
  assert.equal(existsSync(`${dbFile(source.root, sourceUid)}.recovery.snapshot`), false);
  assert.equal(existsSync(`${dbFile(source.root, sourceUid)}.fence`), true);
  await destination.remove(destinationUid);
  const recoveredRoot = join(
    destination.root,
    digest(organization),
    "placements",
    digest("recovered"),
  );
  assert.equal(existsSync(dbFile(destination.root, destinationUid)), false);
  assert.equal(existsSync(NativeSqliteDatabase.path(recoveredRoot, destinationUid)), false);
  assert.equal(
    existsSync(`${NativeSqliteDatabase.path(recoveredRoot, destinationUid)}.recovery-receipt`),
    false,
  );
  assert.equal(existsSync(recoveredRoot), false);
  assert.equal(existsSync(join(destination.root, digest(organization), "placements")), false);
  assert.equal(existsSync(`${dbFile(destination.root, destinationUid)}.fence`), true);
});

test("recovery rejects a used target or a retargeted image", async (t) => {
  const source = await fixture(t);
  const destination = await fixture(t);
  const sourceUid = await source.install(DATABASE);
  const destinationUid = await destination.install(DATABASE);
  const plan = {
    source: { organization, uid: sourceUid, placementId: "initial", generation: 1 },
    destination: { organization, uid: destinationUid, placementId: "recovered", generation: 1 },
  };
  const image = source.target.prepareRecovery(plan);
  const expected = { plan: image.plan, sha256: image.sha256, appliedEntries: image.appliedEntries };
  destination.target.binding(organization, destinationUid, () => true);
  assert.throws(() =>
    destination.target.stageRecovery(organization, destinationUid, image, expected),
  );
  const other = await fixture(t);
  const otherUid = await other.install(DATABASE);
  const otherPlan = { ...plan, destination: { ...plan.destination, uid: otherUid } };
  // A source image is bound to its original destination and cannot be retargeted.
  assert.throws(() =>
    other.target.stageRecovery(organization, otherUid, image, { ...expected, plan: otherPlan }),
  );
});

test("recovery refuses modified initial data and unknown destination files", async (t) => {
  for (const obstruction of ["modified", "similar-prefix", "occupied"] as const) {
    const source = await fixture(t);
    const destination = await fixture(t);
    const sourceUid = await source.install(DATABASE);
    const destinationUid = await destination.install(DATABASE);
    const plan = {
      source: { organization, uid: sourceUid, placementId: "initial", generation: 1 },
      destination: { organization, uid: destinationUid, placementId: "recovered", generation: 1 },
    };
    const image = source.target.prepareRecovery(plan);
    const expected = {
      plan: image.plan,
      sha256: image.sha256,
      appliedEntries: image.appliedEntries,
    };
    if (obstruction !== "occupied") {
      const file = dbFile(destination.root, destinationUid);
      const foreign = new DatabaseSync(file);
      try {
        foreign.exec(
          obstruction === "modified"
            ? "CREATE TABLE foreign_data(x TEXT)"
            : "CREATE TABLE sqliteExternal(x TEXT)",
        );
      } finally {
        foreign.close();
      }
    } else {
      const root = join(destination.root, digest(organization), "placements", digest("recovered"));
      const { mkdirSync } = await import("node:fs");
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "unknown"), "foreign", { flag: "wx" });
    }
    assert.throws(() =>
      destination.target.stageRecovery(organization, destinationUid, image, expected),
    );
    assert.equal(existsSync(`${dbFile(destination.root, destinationUid)}.fence`), false);
  }
});

test("recovery resumes after source fence and destination restore interruptions", async (t) => {
  const source = await fixture(t);
  const destination = await fixture(t);
  const sourceUid = await source.install(DATABASE);
  const destinationUid = await destination.install(DATABASE);
  const plan = {
    source: { organization, uid: sourceUid, placementId: "initial", generation: 1 },
    destination: { organization, uid: destinationUid, placementId: "recovered", generation: 1 },
  };
  const fence = NativeSqliteDatabase.prototype.fenceForRelocation;
  const fenceSpy = t.mock.method(
    NativeSqliteDatabase.prototype,
    "fenceForRelocation",
    function (this: NativeSqliteDatabase, ...args: Parameters<typeof fence>) {
      fence.apply(this, args);
      throw new Error("interrupted after source fence");
    },
    { times: 1 },
  );
  try {
    assert.throws(() => source.target.prepareRecovery(plan));
  } finally {
    fenceSpy.mock.restore();
  }
  source.restart();
  const image = source.target.prepareRecovery(plan);
  const expected = { plan: image.plan, sha256: image.sha256, appliedEntries: image.appliedEntries };
  const restore = NativeSqliteDatabase.restore;
  const restoreSpy = t.mock.method(
    NativeSqliteDatabase,
    "restore",
    (...args: Parameters<typeof restore>) => {
      restore(...args).close();
      throw new Error("interrupted after destination install");
    },
    { times: 1 },
  );
  try {
    assert.throws(() =>
      destination.target.stageRecovery(organization, destinationUid, image, expected),
    );
  } finally {
    restoreSpy.mock.restore();
  }
  destination.restart();
  destination.target.stageRecovery(organization, destinationUid, image, expected);
  assert.throws(() => destination.target.binding(organization, destinationUid, () => true));
  destination.target.confirmRecovery(organization, destinationUid, expected);
  assert.equal(
    (
      await destination.target
        .binding(organization, destinationUid, () => true)
        .query("SELECT 1 AS n")
    ).rows[0]?.n,
    1,
  );
});

for (const action of ["delete", "update"] as const)
  test(`an undelivered create can be resolved by ${action} without a target restart`, async (t) => {
    const f = await fixture(t);
    const job: Job = {
      organization,
      form: DATABASE,
      action: "create",
      spec: {},
      operationId: "create-expired",
      generation: 1,
      resourceUid: "db-unstarted",
    };
    assert.equal((await f.target.fence(job)).status, "failed");
    const retry = { ...job, action, generation: 2, operationId: "fix-1" };
    const receipt = await f.target.execute(retry, {});
    assert.equal(receipt.status, "succeeded");
    assert.deepEqual(await f.target.reconcile(retry), receipt);
    const bind = () => f.target.binding(organization, job.resourceUid, () => true);
    if (action === "delete") {
      assert.throws(bind);
      assert(!existsSync(dbFile(f.root, job.resourceUid)));
    } else {
      assert.equal((await bind().query("SELECT 1 AS live")).rows[0]?.live, 1);
      assert.equal(f.target.placement(organization, job.resourceUid).generation, 1);
    }
    f.restart();
    assert.deepEqual(await f.target.reconcile(retry), receipt);
  });

test("opening a current journal never recreates a missing placement from a file", async (t) => {
  const f = await fixture(t);
  const uid = await f.install(DATABASE);
  const root = join(f.root, digest(organization));
  f.target.close();
  const journal = new DatabaseSync(join(root, "journal.sqlite"));
  try {
    journal.prepare("DELETE FROM placement WHERE uid=?").run(uid);
  } finally {
    journal.close();
  }
  f.restart();
  assert.throws(() => f.target.binding(organization, uid, () => true));
  assert.throws(() => f.target.placement(organization, uid));
  assert(existsSync(dbFile(f.root, uid)));
});

test("a pre-placement journal adopts its confirmed original file once", async (t) => {
  const f = await fixture(t);
  const uid = await f.install(DATABASE);
  f.target.close();
  const journal = new DatabaseSync(join(f.root, digest(organization), "journal.sqlite"));
  try {
    journal.exec("DROP TABLE placement_history; DROP TABLE placement");
  } finally {
    journal.close();
  }
  f.restart();
  assert.deepEqual(f.target.placement(organization, uid), {
    placementId: "initial",
    generation: 1,
  });
  const binding = f.target.binding(organization, uid, () => true);
  assert.equal((await binding.query("SELECT 1 AS live")).rows[0]?.live, 1);
});

test("WAL idle trim honors injected now clock option", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ts-next-clock-"));
  let clock = 100_000;
  const target = new LocalSqliteTarget({
    root,
    organization,
    resolveSet: () => null,
    now: () => clock,
  });
  t.after(() => {
    target.close();
    rmSync(root, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const created = await target.execute(
    {
      organization,
      form: DATABASE,
      action: "create",
      spec: {},
      operationId: "create-clock-db",
      generation: 1,
      resourceUid: "clock-db",
    },
    {},
  );
  assert.equal(created.status, "succeeded");
  const file = dbFile(root, "clock-db");
  await target.binding(organization, "clock-db", () => true).query("SELECT 1");
  assert.equal(existsSync(`${file}-wal`), true);
  // Real timer ticks 30s, but injected clock has not advanced yet so keeper remains warm.
  t.mock.timers.tick(30_000);
  assert.equal(existsSync(`${file}-wal`), true);
  // Advancing injected clock past WAL_IDLE_MS releases the keeper on next trim tick.
  clock += 30_000;
  t.mock.timers.tick(30_000);
  assert.equal(existsSync(`${file}-wal`), false);
});

test("DELETE of a database without a placement row succeeds and cleans its initial files", async (t) => {
  const f = await fixture(t);
  const uid = await f.install(DATABASE);
  const root = join(f.root, digest(organization));
  f.target.close();
  const journal = new DatabaseSync(join(root, "journal.sqlite"));
  try {
    journal.prepare("DELETE FROM placement WHERE uid=?").run(uid);
  } finally {
    journal.close();
  }
  f.restart();
  assert.equal(existsSync(dbFile(f.root, uid)), true);
  await f.remove(uid);
  assert.equal(existsSync(dbFile(f.root, uid)), false);
  assert.deepEqual(
    readdirSync(root)
      .filter((entry) => !entry.startsWith("lease.sqlite") && !entry.startsWith("journal.sqlite"))
      .sort(),
    [],
  );
});

test("input budgets reject excess queued payload before SQL and return capacity on revocation", async (t) => {
  const sql = "UPDATE counter SET n=n+?";
  const bytes = Buffer.byteLength(JSON.stringify([{ sql, params: [1] }]));
  const inputBudget = new SqliteInputBudget({
    node: 3 * bytes,
    organization: 2 * bytes,
    database: bytes,
  });
  const f = await fixture(t, { inputBudget });
  const uid = await f.install(DATABASE);
  const schema = await f.store(verified(initial));
  await f.install(APPLICATION, specFor(uid, schema));
  let allowed = true;
  const db = f.target.binding(organization, uid, () => allowed);
  const pending = () => inputBudget.pending(organization, uid).database;
  const read = async () => (await db.query("SELECT n FROM counter")).rows[0]?.n;
  const params = [1];
  const first = db.execute(sql, params);
  params[0] = 8;
  assert.equal(pending(), bytes);
  const rejected = db.execute(sql, [2]);
  const query = db.query("SELECT 1");
  const transaction = db.transaction([
    { sql, params: [3] },
    { sql, params: [4] },
  ]);
  const invalid = db.execute(sql, [Number.NaN]);
  await Promise.all([
    assert.rejects(rejected, { name: "backend_unavailable" }),
    assert.rejects(query, { name: "backend_unavailable" }),
    assert.rejects(transaction, { name: "backend_unavailable" }),
    assert.rejects(invalid, TypeError),
  ]);
  assert.equal((await first).rowsWritten, 1);
  assert.equal(pending(), 0);
  assert.equal(await read(), 2);
  await assert.rejects(
    db.transaction([
      { sql, params: [3] },
      { sql, params: [4] },
    ]),
    { name: "backend_unavailable" },
  );
  assert.equal(pending(), 0);
  const waiting = db.execute(sql, [3]);
  allowed = false;
  await assert.rejects(waiting, { name: "backend_unavailable" });
  assert.equal(pending(), 0);
  allowed = true;
  await assert.rejects(db.query("invalid"), { name: "sql_error" });
  assert.equal(pending(), 0);
  assert.equal((await db.transaction([{ sql, params: [1] }])).results[0]?.rowsWritten, 1);
  assert.equal(await read(), 3);
  f.restart();
  assert.equal(
    (await f.target.binding(organization, uid, () => true).query("SELECT n FROM counter")).rows[0]
      ?.n,
    3,
  );
  assert.deepEqual(inputBudget.pending(organization, uid), {
    node: 0,
    organization: 0,
    database: 0,
  });
});
