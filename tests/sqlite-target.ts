import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  HostKeys,
  createApi,
  type Job,
  type Operation,
  type Resource,
  type Target,
} from "../src/index.ts";
import { get } from "../src/storage/transaction.ts";
import {
  SQLITE_DATABASE_FORM as DATABASE,
  SQLITE_MIGRATION_SET_FORM as SET,
  SQLITE_MIGRATION_APPLICATION_FORM as APPLICATION,
  sqliteForms,
} from "../src/sqlite/forms.ts";
import { ValidatedMigrationSet } from "../src/sqlite/migration-set.ts";
import { NativeSqliteDatabase } from "../src/sqlite/native.ts";
import { LocalSqliteTarget } from "../src/sqlite/target.ts";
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
async function fixture(t: import("node:test").TestContext) {
  const root = mkdtempSync(join(tmpdir(), "ts-next-target-"));
  const sets = new Map<string, ValidatedMigrationSet>();
  const options = {
    root,
    organization,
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
    assert.equal((await binding.query("SELECT n FROM counter")).rows[0]?.n, 1);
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
