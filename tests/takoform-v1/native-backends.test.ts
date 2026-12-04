import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIGRATIONS } from "../../src/db-schema.ts";
import { executeSqliteMigrationStatements, migrateSqlite } from "../../src/migrate-sqlite.ts";
import { createMemoryObjectStore } from "../../src/objects-mem.ts";
import { type JsonObject, SqlError, type SqlParam } from "../../src/ports.ts";
import { createSelfhostV2KvStore } from "../../src/providers/selfhost-v2-kv-store.ts";
import { createSelfhostV2ObjectBucketStore } from "../../src/providers/selfhost-v2-object-bucket-store.ts";
import {
  runSelfhostKvOperation,
  selfhostKvOperationErrorCode,
} from "../../src/selfhost-data-planes.ts";
import { createSqliteSql } from "../../src/sql-sqlite.ts";
import { type EdgeFormKind, EDGE_FORM_URLS as forms } from "../../src/takoform-v1/edge-catalog.ts";
import { listEdgeFormDefinitions } from "../../src/takoform-v1/edge-forms.ts";
import { createTakoformV1Host } from "../../src/takoform-v1/host.ts";
import { createTakoformV1NativeBackends } from "../../src/takoform-v1/native-backends.ts";
import { applyTakoformV1Schema, TAKOFORM_V1_MIGRATION_SQL } from "../../src/takoform-v1/schema.ts";
import type { Operation, Resource } from "../../src/takoform-v1/types.ts";
import { applyTakoformV1ArtifactCustodySchema } from "../../src/takoform-v2/forms/artifact-custody.ts";
import { createV2PublicHttpsArtifactSource } from "../../src/takoform-v2/forms/public-https-artifact-source.ts";

import { createWorkerBundleCustody } from "../../src/takoform-v2/forms/worker-bundle-backend.ts";
import type { V2Backend, V2Execution } from "../../src/takoform-v2/types.ts";

const migrationName = "0001_takoform_v1.sql";
const owner = { principal: "org:alice", label: null };
const other = { principal: "org:bob", label: null };
const targetKey = "native-test-target";
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const key = (expectedGeneration?: number) => ({
  idempotencyKey: crypto.randomUUID(),
  ...(expectedGeneration !== undefined && { expectedGeneration }),
});

test("additive v1 migration matches canonical SQL and applies cleanly on top of audited 0001..0100", async () => {
  const canonical = Buffer.from(TAKOFORM_V1_MIGRATION_SQL, "utf8");
  const file = readFileSync(
    new URL(`../../migrations-takoform-v1/${migrationName}`, import.meta.url),
  );
  expect(file.equals(canonical)).toBe(true);
  expect(MIGRATIONS).toHaveLength(100);
  expect(MIGRATIONS[99]?.name).toBe("0100_hosted_on_demand.sql");

  using db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  const names = MIGRATIONS.map(({ name }) => name);
  expect(migrateSqlite(db)).toEqual({ applied: names, alreadyApplied: 0 });
  executeSqliteMigrationStatements(db, file.toString("utf8"));
  expect(db.query("SELECT COUNT(*) AS count FROM tf_v1_resources").get()).toEqual({ count: 0 });
  expect(db.query("SELECT COUNT(*) AS count FROM tf_v1_operations").get()).toEqual({ count: 0 });
  expect(db.query("SELECT COUNT(*) AS count FROM tf_v1_payment_rail_journal").get()).toEqual({
    count: 0,
  });
  await applyTakoformV1Schema(createSqliteSql(db));
  expect(migrateSqlite(db)).toEqual({ applied: [], alreadyApplied: names.length });
});

test("applying additive v1 schema over a populated 0100 database preserves its v2 Resource and ledger timestamps", async () => {
  using db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(
    "CREATE TABLE applied_migrations (name TEXT PRIMARY KEY NOT NULL, applied_at TEXT NOT NULL)",
  );
  const record = db.prepare("INSERT INTO applied_migrations VALUES (?, 'pre-upgrade')");
  for (const { name, sql } of MIGRATIONS) {
    executeSqliteMigrationStatements(db, sql);
    record.run(name);
  }
  db.exec(`INSERT INTO tf_v2_resources
    (uid, principal, form_url, space, name, active_name, backend_id, target_key,
     generation, phase, spec_json, last_operation)
    VALUES ('old-uid', 'org:alice', 'https://host.example.com/old-form', 'alice', 'retained',
      'retained', 'prior-backend', 'prior-target', 1, 'idle', '{}', 'prior-operation')`);
  const oldResource = db.query("SELECT * FROM tf_v2_resources WHERE uid='old-uid'");
  const oldRows = oldResource.all();
  const oldLedger = db.query("SELECT * FROM applied_migrations ORDER BY name");
  const oldHistory = oldLedger.all();
  expect(oldHistory).toHaveLength(100);
  await applyTakoformV1Schema(createSqliteSql(db));
  expect(oldResource.all()).toEqual(oldRows);
  expect(oldLedger.all()).toEqual(oldHistory);
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(db.query("SELECT uid FROM tf_v1_resources").all()).toEqual([]);
});

test("the public HTTPS source requests identity and rejects compressed bodies before the first read", async () => {
  const bytes = new TextEncoder().encode("exact public bytes");
  const claim = {
    principal: owner.principal,
    space: "alice",
    url: "https://publisher.example.com/module.mjs",
    sha256: digest(bytes),
    maxBytes: bytes.byteLength,
  };
  for (const encoding of [
    undefined,
    "identity",
    "  IdEnTiTy  ",
    "gzip",
    "br",
    "",
    "identity, gzip",
  ]) {
    let pulls = 0;
    let cancels = 0;
    let requests = 0;
    const source = createV2PublicHttpsArtifactSource({
      async fetchPublic(request) {
        requests++;
        expect(request.headers.get("Accept-Encoding")).toBe("identity");
        const body = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              pulls++;
              controller.enqueue(bytes);
              controller.close();
            },
            cancel() {
              cancels++;
            },
          },
          { highWaterMark: 0 },
        );
        return new Response(body, {
          headers: encoding === undefined ? {} : { "Content-Encoding": encoding },
        });
      },
    });
    if (encoding === undefined || encoding.trim().toLowerCase() === "identity") {
      expect(await source.read(claim)).toEqual(bytes);
      expect(pulls).toBe(1);
    } else {
      await expect(source.read(claim)).rejects.toMatchObject({ code: "unavailable" });
      expect(pulls).toBe(0);
      expect(cancels).toBe(1);
    }
    expect(requests).toBe(1);
  }
});

type NativeOptions = Parameters<typeof createTakoformV1NativeBackends>[0];
type Ports = Partial<Omit<NativeOptions, "targetKey" | "clock">>;

function nativeHost(db: Database, ports: Ports, consumers: Record<string, V2Backend> = {}) {
  let time = Date.now();
  const clock = () => new Date(time);
  const sql = ports.sql ?? createSqliteSql(db);
  const registry = createTakoformV1NativeBackends({ sql, targetKey, clock, ...ports });
  const backends = { ...registry.v2Backends, ...consumers };
  const host = createTakoformV1Host({
    v2Backends: backends,
    forms: [
      ...registry.forms,
      ...listEdgeFormDefinitions().filter((form) => Object.hasOwn(consumers, form.form)),
    ],
    v2Observers: {
      ...registry.v2Observers,
      ...Object.fromEntries(
        Object.keys(consumers).map((form) => [
          form,
          async () => {
            throw new Error("Consumer fixture has no operator readback");
          },
        ]),
      ),
    },
    sql,
    objects: createMemoryObjectStore(),
    clock,
    baseUrl: "https://host.example.com/v1",
    cursorKey: new Uint8Array(32).fill(4),
    privateInputsSealKey: new Uint8Array(32).fill(9),
    auth: { authenticate: async () => owner, authorize: async () => true },
    leaseMs: 1_000,
    autoExecute: false,
  });
  async function complete(operation: Operation) {
    for (let pass = 0; pass < 20; pass++) {
      const current = await host.runNext();
      expect(current?.id).toBe(operation.id);
      if (current?.status !== "pending") {
        expect(current).toMatchObject({ status: "succeeded", effect: "complete" });
        return;
      }
      time += 1_001;
    }
    throw new Error(`Operation ${operation.id} did not finish after 20 claims`);
  }
  async function create(
    kind: EdgeFormKind,
    spec: JsonObject,
    privateInputs?: Record<string, string>,
  ) {
    const { operation } = await host.core.createResource(
      owner,
      { form: forms[kind], name: "resource", spec, ...(privateInputs && { privateInputs }) },
      key(),
    );
    await complete(operation);
    return operation.resourceUid;
  }
  async function update(uid: string, spec: JsonObject) {
    const result = await host.core.updateResource(owner, uid, { spec, force: true }, key(1));
    if (!("operation" in result)) throw new Error("Forced update did not issue an operation");
    await complete(result.operation);
  }
  async function remove(uid: string, generation: number) {
    const result = await host.core.deleteResource(owner, uid, key(generation));
    await complete(result.operation);
    await expect(host.core.getResource(owner, uid, { refresh: true })).rejects.toMatchObject({
      status: 404,
    });
  }
  async function snapshot(uid: string, observed: JsonObject, refresh: boolean, generation: number) {
    const response = await host.fetch(
      new Request(`https://host.example.com/v1/resources/${uid}${refresh ? "?refresh=true" : ""}`),
    );
    expect(response.status).toBe(200);
    const resource = (await response.json()) as Resource;
    expect(resource.uid).toBe(uid);
    expect(resource.confirmed?.generation).toBe(generation);
    expect(resource.observed).toEqual(observed);
    expect(resource.output).toEqual({});
  }
  return {
    host,
    create,
    update,
    remove,
    snapshot,
    complete,
    advanceLease: (ms = 1_001) => (time += ms),
  };
}

const artifactCases = [
  {
    kind: "WorkerBundle",
    path: "index.mjs",
    mediaType: "application/javascript+module",
    content: "export default {};",
  },
  {
    kind: "StaticAssetBundle",
    path: "site.css",
    mediaType: "text/css",
    content: "body { color: red }",
  },
  {
    kind: "SQLiteMigrationSet",
    path: "0001.sql",
    mediaType: "application/sql",
    content: "CREATE TABLE example (id INTEGER);",
  },
] as const;

for (const { kind, path, mediaType, content } of artifactCases) {
  test(`${kind} acquires exact bytes, refreshes from custody after losing the origin, and detects missing custody`, async () => {
    using db = new Database(":memory:");
    migrateSqlite(db);
    await applyTakoformV1Schema(createSqliteSql(db));
    await applyTakoformV1ArtifactCustodySchema(createSqliteSql(db));
    const root = "https://publisher.example.com/bundle";
    const manifestUrl = `${root}/manifest.json`;
    const fileUrl = `${root}/${path}`;
    const file = new TextEncoder().encode(content);
    const sha256 = digest(file);
    const entrypoint = kind === "WorkerBundle" ? { entrypoint: path } : {};
    const manifest = new TextEncoder().encode(
      JSON.stringify({
        ...entrypoint,
        files: [{ path, mediaType, url: fileUrl, sha256 }],
      }),
    );
    const manifestSha256 = digest(manifest);
    const blobs = new Map([
      [manifestUrl, manifest],
      [fileUrl, file],
    ]);
    const reads: string[] = [];
    const artifactSource = createV2PublicHttpsArtifactSource({
      async fetchPublic(request) {
        reads.push(request.url);
        const bytes = blobs.get(request.url);
        return bytes ? new Response(bytes) : new Response(null, { status: 404 });
      },
    });
    const { create, remove, snapshot, host } = nativeHost(db, { artifactSource });
    const spec = { artifact: { url: manifestUrl, sha256: manifestSha256 } };
    const uid = await create(kind, spec);
    const observed: JsonObject = {
      ...entrypoint,
      manifestSha256,
      fileCount: 1,
      totalBytes: file.byteLength,
      files: [{ path, mediaType, sha256, byteSize: file.byteLength }],
    };
    await snapshot(uid, observed, false, 1);
    expect(reads).toContain(manifestUrl);
    expect(reads).toContain(fileUrl);
    blobs.clear();
    const acquired = [...reads];
    await snapshot(uid, observed, true, 1);
    await expect(host.core.getResource(other, uid, { refresh: true })).rejects.toMatchObject({
      status: 404,
    });
    expect(
      db.prepare("DELETE FROM tf_v1_artifact_chunks WHERE resource_uid = ?").run(uid).changes,
    ).toBeGreaterThan(0);
    await snapshot(uid, {}, true, 1);
    expect(reads).toEqual(acquired);
    db.prepare("DELETE FROM tf_v1_artifact_owners WHERE resource_uid = ?").run(uid);
    const forced = await host.core.updateResource(owner, uid, { spec, force: true }, key(1));
    if (!("operation" in forced)) throw new Error("Forced update did not issue an operation");
    expect(await host.runNext()).toMatchObject({ status: "failed", effect: "none" });
    expect((await host.core.getResource(owner, uid)).confirmed?.generation).toBe(1);
    expect(reads).toEqual(acquired);
    await remove(uid, 2);
    expect(
      db.prepare("SELECT resource_uid FROM tf_v1_artifact_owners WHERE resource_uid = ?").all(uid),
    ).toEqual([]);
    expect(db.query("SELECT uid FROM tf_v2_resources").all()).toEqual([]);
    expect(db.query("SELECT id FROM tf_v2_operations").all()).toEqual([]);
  });
}

test("a 61-file confirmed bundle refresh validates held bytes with bounded SQL and no origin read", async () => {
  using db = new Database(":memory:");
  migrateSqlite(db);
  const base = createSqliteSql(db);
  await applyTakoformV1Schema(base);
  await applyTakoformV1ArtifactCustodySchema(base);
  let custodyQueries = 0;
  const sql = {
    ...base,
    query(statement: string, params?: readonly SqlParam[]) {
      if (statement.includes("tf_v1_artifact_")) custodyQueries += 1;
      return base.query(statement, params);
    },
  };
  const root = "https://publisher.example.com/many/";
  const blobs = new Map<string, Uint8Array>();
  const files = Array.from({ length: 61 }, (_, index) => {
    const path = `file-${index}.txt`;
    const url = `${root}${path}`;
    const bytes = new TextEncoder().encode(`held-${index}`);
    blobs.set(url, bytes);
    return { path, url, mediaType: "text/plain", sha256: digest(bytes) };
  });
  const manifest = new TextEncoder().encode(JSON.stringify({ files }));
  const manifestUrl = `${root}manifest.json`;
  blobs.set(manifestUrl, manifest);
  let reads = 0;
  const { create, host } = nativeHost(db, {
    sql,
    artifactSource: {
      async read({ url }) {
        reads += 1;
        const bytes = blobs.get(url);
        if (!bytes) throw new Error("origin absent");
        return bytes;
      },
    },
  });
  const uid = await create("StaticAssetBundle", {
    artifact: { url: manifestUrl, sha256: digest(manifest) },
  });
  const acquired = reads;
  blobs.clear();
  custodyQueries = 0;
  const resource = await host.core.getResource(owner, uid, { refresh: true });
  expect(resource.observed.fileCount).toBe(61);
  expect(custodyQueries).toBeLessThan(10);
  expect(reads).toBe(acquired);
});

test("a timed-out artifact claim terminates under its SQL fence without another origin read", async () => {
  using db = new Database(":memory:");
  migrateSqlite(db);
  const sql = createSqliteSql(db);
  await applyTakoformV1Schema(sql);
  await applyTakoformV1ArtifactCustodySchema(sql);
  let reads = 0;
  const { host, advanceLease } = nativeHost(db, {
    artifactSource: {
      async read() {
        reads += 1;
        throw new SqlError("unavailable", "transport unresolved");
      },
    },
  });
  const { operation } = await host.core.createResource(
    owner,
    {
      form: forms.StaticAssetBundle,
      name: "timed-out",
      spec: { artifact: { url: "https://publisher.example.com/a.json", sha256: "a".repeat(64) } },
    },
    key(),
  );
  expect(await host.runNext()).toMatchObject({ status: "pending", effect: "unknown" });
  expect(reads).toBe(1);
  advanceLease(301_000);
  expect(await host.runNext()).toMatchObject({
    status: "failed",
    effect: "unknown",
    error: { code: "operation_timeout" },
  });
  expect(reads).toBe(1);
  expect(
    db.prepare("SELECT status,lease_token FROM tf_v1_operations WHERE id=?").get(operation.id),
  ).toEqual({
    status: "failed",
    lease_token: null,
  });
});

test("a timed-out artifact claim can settle its previously verified custody without the origin", async () => {
  using db = new Database(":memory:");
  migrateSqlite(db);
  const base = createSqliteSql(db);
  await applyTakoformV1Schema(base);
  await applyTakoformV1ArtifactCustodySchema(base);
  let interruptSettlement = true;
  const sql = {
    ...base,
    batch(statements: Parameters<typeof base.batch>[0]) {
      if (
        interruptSettlement &&
        statements.some(
          ({ sql, params }) =>
            sql.startsWith("UPDATE tf_v1_operations SET status=?") && params?.[0] === "succeeded",
        )
      ) {
        interruptSettlement = false;
        throw new SqlError("unavailable", "fixture interrupted before Core settlement");
      }
      return base.batch(statements);
    },
  };
  const bytes = new TextEncoder().encode("held file");
  const fileUrl = "https://publisher.example.com/held.txt";
  const manifestUrl = "https://publisher.example.com/held.json";
  const manifest = new TextEncoder().encode(
    JSON.stringify({
      files: [{ path: "held.txt", url: fileUrl, mediaType: "text/plain", sha256: digest(bytes) }],
    }),
  );
  let reads = 0;
  const { host, advanceLease } = nativeHost(db, {
    sql,
    artifactSource: {
      async read({ url }) {
        reads += 1;
        if (!interruptSettlement) throw new Error("origin unavailable");
        return url === manifestUrl ? manifest : bytes;
      },
    },
  });
  const { operation } = await host.core.createResource(
    owner,
    {
      form: forms.StaticAssetBundle,
      name: "verified-before-timeout",
      spec: { artifact: { url: manifestUrl, sha256: digest(manifest) } },
    },
    key(),
  );
  await expect(host.runNext()).rejects.toThrow("fixture interrupted before Core settlement");
  expect(reads).toBe(2);
  advanceLease(301_000);
  expect(await host.runNext()).toMatchObject({ id: operation.id, status: "succeeded" });
  expect(reads).toBe(2);
});

const namespaceLimits = {
  maxKeyBytes: 467,
  maxValueBytes: 26214400,
  maxMetadataBytes: 1024,
  consistency: "eventual",
};

const bucketLimits = {
  maxKeyBytes: 979,
  maxObjectBytes: 5368709120,
  maxSinglePutBytes: 314572800,
  maxMultipartParts: 10000,
  consistency: "strong-read-after-write",
};

for (const kind of ["EdgeKVNamespace", "ObjectBucket"] as const) {
  test(`${kind} observes the real filesystem store and distinguishes a disappeared target`, async () => {
    using db = new Database(":memory:");
    migrateSqlite(db);
    const sql = createSqliteSql(db);
    await applyTakoformV1Schema(sql);
    const directory = mkdtempSync(join(tmpdir(), "v1-native-store-"));
    const root = join(directory, "active");
    try {
      const ports: Ports =
        kind === "EdgeKVNamespace"
          ? {
              kvStore: createSelfhostV2KvStore({
                root,
                sql,
                runOperation: runSelfhostKvOperation,
                operationErrorCode: selfhostKvOperationErrorCode,
              }),
            }
          : { bucketStore: createSelfhostV2ObjectBucketStore({ root, sql }) };
      const expected = (present: boolean) =>
        kind === "EdgeKVNamespace"
          ? { namespaceExists: present, ...namespaceLimits }
          : { bucketExists: present, ...bucketLimits };
      const { create, snapshot, update, remove } = nativeHost(db, ports);
      const uid = await create(kind, {});
      await snapshot(uid, expected(true), false, 1);
      await snapshot(uid, expected(true), true, 1);
      await update(uid, {});
      await snapshot(uid, expected(true), false, 2);

      const retained = join(directory, "retained");
      renameSync(root, retained);
      await snapshot(uid, expected(false), true, 2);
      rmSync(root, { force: true, recursive: true });
      renameSync(retained, root);
      await snapshot(uid, expected(true), true, 2);
      await remove(uid, 2);
      expect(db.query("SELECT uid FROM tf_v2_resources").all()).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

test("SQLiteDatabase refresh and forced update observe absent storage without advancing confirmation", async () => {
  using db = new Database(":memory:");
  migrateSqlite(db);
  await applyTakoformV1Schema(createSqliteSql(db));
  const directory = mkdtempSync(join(tmpdir(), "v1-native-sqlite-"));
  const path = (uid: string) => join(directory, `${uid}.sqlite`);
  const actions: string[] = [];
  try {
    const sqliteStore: NonNullable<Ports["sqliteStore"]> = {
      targetKey,
      async ensureCreated(input) {
        actions.push(input.action);
        expect(input).toMatchObject({
          principal: owner.principal,
          space: "alice",
          targetKey,
          generation: 1,
        });
        expect(input.leaseToken).toBeTruthy();
        expect(input.backendKey).toBeTruthy();
        using physical = new Database(path(input.resourceUid), { create: true });
        physical.exec("CREATE TABLE IF NOT EXISTS items(value TEXT PRIMARY KEY)");
        return "present";
      },
      async inspect(input) {
        actions.push(input.action);
        return existsSync(path(input.resourceUid)) ? "present" : "absent";
      },
      async ensureDeleted(input) {
        actions.push(input.action);
        rmSync(path(input.resourceUid), { force: true });
        return "absent";
      },
      async observe(identity) {
        expect(identity).toMatchObject({ principal: owner.principal, space: "alice", targetKey });
        return existsSync(path(identity.resourceUid)) ? "present" : "absent";
      },
    };
    const { create, update, remove, snapshot, host } = nativeHost(db, { sqliteStore });
    const uid = await create("SQLiteDatabase", {});
    {
      using physical = new Database(path(uid), { readwrite: true });
      physical.prepare("INSERT INTO items VALUES (?)").run("retained across update");
    }
    await snapshot(uid, { databaseExists: true }, false, 1);
    await snapshot(uid, { databaseExists: true }, true, 1);
    await update(uid, {});
    await snapshot(uid, { databaseExists: true }, false, 2);
    {
      using physical = new Database(path(uid), { readonly: true });
      expect(physical.query("SELECT value FROM items").all()).toEqual([
        { value: "retained across update" },
      ]);
    }
    const retained = join(directory, "detached.sqlite");
    renameSync(path(uid), retained);
    await snapshot(uid, { databaseExists: false }, true, 2);
    const forced = await host.core.updateResource(owner, uid, { spec: {}, force: true }, key(2));
    if (!("operation" in forced)) throw new Error("Forced update did not issue an operation");
    expect(await host.runNext()).toMatchObject({
      status: "failed",
      effect: "none",
      error: { code: "backend_unavailable" },
    });
    const failed = await host.core.getResource(owner, uid);
    expect(failed.generation).toBe(3);
    expect(failed.confirmed?.generation).toBe(2);
    expect(failed.observed).toEqual({ databaseExists: false });
    expect(
      db
        .prepare(
          "SELECT confirmed_generation,observed_json,last_error_code FROM tf_v1_resources WHERE uid=?",
        )
        .get(uid),
    ).toEqual({
      confirmed_generation: 2,
      observed_json: '{"databaseExists":false}',
      last_error_code: "backend_unavailable",
    });
    renameSync(retained, path(uid));
    await remove(uid, 3);
    expect(existsSync(path(uid))).toBe(false);
    expect(actions).toEqual(["create", "update", "update", "delete"]);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("AtLeastOnceQueue observes native SQL messages, retention changes, and external deletion", async () => {
  using db = new Database(":memory:");
  migrateSqlite(db);
  await applyTakoformV1Schema(createSqliteSql(db));
  using native = new Database(":memory:");
  native.exec(`PRAGMA foreign_keys = ON;
    CREATE TABLE queues(uid TEXT PRIMARY KEY, retention_seconds INTEGER NOT NULL);
    CREATE TABLE messages(queue_uid TEXT NOT NULL REFERENCES queues(uid) ON DELETE CASCADE, body TEXT NOT NULL);`);
  const drop = native.prepare("DELETE FROM queues WHERE uid = ?");
  let invalidObservation = false;
  const queue: NonNullable<Ports["queue"]> = {
    async ensure(input) {
      const retention = input.spec.messageRetentionSeconds;
      if (typeof retention !== "number") throw new Error("Missing queue retention");
      if (input.action === "create")
        native.prepare("INSERT INTO queues VALUES (?, ?)").run(input.resourceUid, retention);
      else
        native
          .prepare("UPDATE queues SET retention_seconds = ? WHERE uid = ?")
          .run(retention, input.resourceUid);
      return "present";
    },
    async observe(identity) {
      const row = native
        .prepare<{ count: number }, [string]>(`SELECT COUNT(m.rowid) AS count FROM queues q
        LEFT JOIN messages m ON m.queue_uid = q.uid WHERE q.uid = ? GROUP BY q.uid`)
        .get(identity.resourceUid);
      return row ? { queueExists: true, messageCount: invalidObservation ? -1 : row.count } : null;
    },
    async remove(input) {
      drop.run(input.resourceUid);
      return "absent";
    },
  };
  const { create, snapshot, update, remove, host } = nativeHost(db, { queue });
  const uid = await create("AtLeastOnceQueue", { messageRetentionSeconds: 86400 });
  const retention = native.prepare("SELECT retention_seconds FROM queues WHERE uid = ?");
  expect(retention.get(uid)).toEqual({ retention_seconds: 86400 });
  for (const body of ["first", "second", "third"])
    native.prepare("INSERT INTO messages VALUES (?, ?)").run(uid, body);
  await snapshot(uid, { queueExists: true, messageCount: 3 }, true, 1);
  invalidObservation = true;
  const unavailable = await host.fetch(
    new Request(`https://host.example.com/v1/resources/${uid}?refresh=true`),
  );
  expect(unavailable.status).toBe(503);
  await snapshot(uid, { queueExists: true, messageCount: 3 }, false, 1);
  invalidObservation = false;
  await update(uid, { messageRetentionSeconds: 3600 });
  await snapshot(uid, { queueExists: true, messageCount: 3 }, true, 2);
  expect(retention.get(uid)).toEqual({ retention_seconds: 3600 });
  drop.run(uid);
  await snapshot(uid, { queueExists: false }, true, 2);
  native.prepare("INSERT INTO queues VALUES (?, ?)").run(uid, 3600);
  native.prepare("INSERT INTO messages VALUES (?, 'last')").run(uid);
  await remove(uid, 2);
  expect(retention.get(uid)).toBeNull();
  expect(native.query("SELECT * FROM messages").all()).toEqual([]);
});

test("Container refresh uses serving generation and digest from the runtime and observes disappearance", async () => {
  using db = new Database(":memory:");
  migrateSqlite(db);
  await applyTakoformV1Schema(createSqliteSql(db));
  const serving = new Map<
    string,
    { state: string; servingGeneration: number; imageDigest: string }
  >();
  const revisions: string[] = [];
  const privateInputs = { TOKEN: "test-native-input" };
  let firstOperation: { operationId: string; backendKey: string; leaseToken: string } | undefined;
  let recoveries = 0;
  const container: NonNullable<Ports["container"]> = {
    capacityProfile: { id: "test", memoryBytes: 134217728, nanoCpus: 100000000, pidsLimit: 64 },
    runtime: {
      async reconcile(input) {
        expect(input.incarnationId).toBe(targetKey);
        revisions.push(input.revision);
        expect(input).toMatchObject({
          outboundInternet: true,
          privateInputs,
          requiredSensitiveVars: ["TOKEN"],
          pidsLimit: 64,
        });
        const state = {
          state: "ready",
          servingGeneration: input.generation,
          imageDigest: `sha256:${(input.generation === 1 ? "c" : "d").repeat(64)}`,
        };
        serving.set(input.resourceUid, state);
        if (input.generation === 1) {
          firstOperation = {
            operationId: input.operationId,
            backendKey: input.backendKey,
            leaseToken: input.leaseToken,
          };
          throw new Error("Acknowledgement was lost after the native write");
        }
        return state;
      },
      async recover(input) {
        recoveries++;
        expect(input).toMatchObject({
          operationId: firstOperation?.operationId,
          backendKey: firstOperation?.backendKey,
        });
        expect(input.leaseToken).not.toBe(firstOperation?.leaseToken);
        for (const key of ["privateInputs", "environment", "spec"])
          expect(Object.hasOwn(input, key)).toBe(false);
        return serving.get(input.resourceUid) ?? { state: "absent" };
      },
      async observe(input) {
        return serving.get(input.resourceUid) ?? { state: "absent" };
      },
      async remove(input) {
        serving.delete(input.resourceUid);
        return { state: "deleted" };
      },
    },
  };
  const spec = (hex: string, revision: string) => ({
    image: `registry.example.com/app:latest@sha256:${hex.repeat(64)}`,
    httpPort: 8080,
    healthPath: "/health",
    workloadRevision: revision,
    requiredSensitiveVars: ["TOKEN"],
    outboundInternet: true,
  });
  const expected = (generation: number, hex: string) => ({
    ready: true,
    servingGeneration: generation,
    imageDigest: `sha256:${hex.repeat(64)}`,
  });
  const { create, snapshot, update, remove } = nativeHost(db, { container });
  const uid = await create("Container", spec("a", "first"), privateInputs);
  await snapshot(uid, expected(1, "c"), false, 1);
  await snapshot(uid, expected(1, "c"), true, 1);
  await update(uid, spec("b", "second"));
  await snapshot(uid, expected(2, "d"), false, 2);
  await snapshot(uid, expected(2, "d"), true, 2);
  expect(revisions).toEqual(["1-first", "2-second"]);
  expect(recoveries).toBe(1);
  const deployed = serving.get(uid);
  if (!deployed) throw new Error("Runtime did not retain the serving workload");
  serving.delete(uid);
  await snapshot(uid, { ready: false }, true, 2);
  serving.set(uid, deployed);
  await remove(uid, 2);
  expect(serving.has(uid)).toBe(false);
});

test("rotated v1 leases fence both delayed manifest publication and physical deletion", async () => {
  using db = new Database(":memory:");
  migrateSqlite(db);
  await applyTakoformV1Schema(createSqliteSql(db));
  await applyTakoformV1ArtifactCustodySchema(createSqliteSql(db));
  const manifestUrl = "https://publisher.example.com/static/manifest.json";
  const fileUrl = "https://publisher.example.com/static/icon.txt";
  const file = new TextEncoder().encode("icon");
  const manifest = new TextEncoder().encode(
    JSON.stringify({
      files: [{ path: "icon.txt", url: fileUrl, mediaType: "text/plain", sha256: digest(file) }],
    }),
  );
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const deleting = Promise.withResolvers<void>();
  const releaseDelete = Promise.withResolvers<void>();
  const sql = createSqliteSql(db);
  const { host, advanceLease, complete, snapshot } = nativeHost(db, {
    sql: {
      ...sql,
      async run(statement, params) {
        if (statement.trimStart().startsWith("DELETE FROM tf_v1_artifact_owners")) {
          deleting.resolve();
          await releaseDelete.promise;
        }
        return sql.run(statement, params);
      },
    },
    artifactSource: {
      async read(input) {
        expect(input).toMatchObject({ principal: owner.principal, space: "alice" });
        if (input.url === fileUrl) return file;
        expect(input.url).toBe(manifestUrl);
        entered.resolve();
        await release.promise;
        return manifest;
      },
    },
  });
  const spec = { artifact: { url: manifestUrl, sha256: digest(manifest) } };
  const { operation } = await host.core.createResource(
    owner,
    { form: forms.StaticAssetBundle, name: "fenced", spec },
    key(),
  );
  const stale = host.runNext();
  try {
    await entered.promise;
    const replacement = await host.store.claimNextPendingOperation(
      advanceLease(),
      1_000,
      "replacement-lease",
    );
    expect(replacement?.operation.id).toBe(operation.id);
  } finally {
    release.resolve();
    await stale;
  }
  expect(
    db
      .prepare("SELECT id, lease_token, status FROM tf_v1_operations WHERE id = ?")
      .get(operation.id),
  ).toEqual({
    id: operation.id,
    lease_token: "replacement-lease",
    status: "pending",
  });
  expect(
    db
      .prepare("SELECT resource_uid FROM tf_v1_artifact_owners WHERE resource_uid = ?")
      .all(operation.resourceUid),
  ).toEqual([]);
  advanceLease();
  await complete(operation);
  await snapshot(
    operation.resourceUid,
    {
      manifestSha256: digest(manifest),
      fileCount: 1,
      totalBytes: file.byteLength,
      files: [
        {
          path: "icon.txt",
          mediaType: "text/plain",
          sha256: digest(file),
          byteSize: file.byteLength,
        },
      ],
    },
    true,
    1,
  );
  const uid = operation.resourceUid;
  const deletion = await host.core.deleteResource(owner, uid, key(1));
  const staleDelete = host.runNext();
  try {
    await deleting.promise;
    // Rotate after the executor's initial ownership check, before SQLite executes DELETE.
    const replacement = await host.store.claimNextPendingOperation(
      advanceLease(),
      1_000,
      "replacement-delete",
    );
    expect(replacement?.operation.id).toBe(deletion.operation.id);
  } finally {
    releaseDelete.resolve();
    await staleDelete;
  }
  const heldOwner = db.prepare(
    "SELECT state, manifest_bytes FROM tf_v1_artifact_owners WHERE resource_uid = ?",
  );
  const heldChunks = db.prepare("SELECT bytes FROM tf_v1_artifact_chunks WHERE resource_uid = ?");
  expect(heldOwner.get(uid)).toEqual({ state: "verified", manifest_bytes: manifest });
  expect(heldChunks.all(uid)).toEqual([{ bytes: file }]);
  advanceLease();
  await complete(deletion.operation);
  expect(heldOwner.get(uid)).toBeNull();
  expect(heldChunks.all(uid)).toEqual([]);
});

test("verified v1 bundle reads require the leased consumer's accepted reference and principal", async () => {
  using db = new Database(":memory:");
  migrateSqlite(db);
  const sql = createSqliteSql(db);
  await applyTakoformV1Schema(sql);
  await applyTakoformV1ArtifactCustodySchema(sql);
  const root = "https://publisher.example.com/worker/";
  const file = new TextEncoder().encode("export default {};");
  const fileUrl = `${root}main.mjs`;
  const manifest = new TextEncoder().encode(
    JSON.stringify({
      entrypoint: "main.mjs",
      files: [
        {
          path: "main.mjs",
          url: fileUrl,
          mediaType: "application/javascript+module",
          sha256: digest(file),
        },
      ],
    }),
  );
  const source = createV2PublicHttpsArtifactSource({
    async fetchPublic(request) {
      if (request.url === root) return new Response(manifest);
      if (request.url === fileUrl) return new Response(file);
      return new Response(null, { status: 404 });
    },
  });
  const accepted: V2Execution[] = [];
  const worker: V2Backend = {
    id: "test-worker",
    targetKey,
    async execute() {
      return {
        kind: "complete",
        observed: { ready: false, activeDeploymentUid: null },
        output: {},
      };
    },
    async reconcile() {
      return { kind: "unknown" };
    },
  };
  const version: V2Backend = {
    id: "test-version",
    targetKey,
    async execute(input) {
      accepted.push(input);
      return { kind: "unknown" };
    },
    async reconcile() {
      return { kind: "unknown" };
    },
  };
  const { host, create } = nativeHost(
    db,
    { artifactSource: source },
    {
      [forms.ModuleWorker]: worker,
      [forms.WorkerVersion]: version,
    },
  );
  const bundleUid = await create("WorkerBundle", {
    artifact: { url: root, sha256: digest(manifest) },
  });
  const workerUid = (
    await host.core.createResource(
      owner,
      { form: forms.ModuleWorker, name: "worker", spec: {} },
      key(),
    )
  ).operation.resourceUid;
  expect(await host.runNext()).toMatchObject({ resourceUid: workerUid, status: "succeeded" });
  const { operation } = await host.core.createResource(
    owner,
    {
      form: forms.WorkerVersion,
      name: "version",
      spec: {
        worker: { resourceUid: workerUid },
        bundle: { resourceUid: bundleUid },
        handlers: ["fetch"],
      },
    },
    key(),
  );
  expect(await host.runNext()).toMatchObject({ id: operation.id, status: "pending" });
  const execution = accepted[0];
  if (!execution) throw new Error("WorkerVersion did not receive a leased execution");
  const custody = createWorkerBundleCustody({ sql, source, ledgerMode: "v1" });
  const reference = { execution, targetResourceUid: bundleUid };
  expect((await custody.readVerified(reference)).files).toEqual([file]);
  await expect(
    custody.readVerified({ ...reference, execution: { ...execution, principal: other.principal } }),
  ).rejects.toThrow();
  await expect(
    custody.readVerified({ ...reference, execution: { ...execution, space: "forged" } }),
  ).rejects.toThrow();
  const opened = await custody.openAcceptedUnverified(reference);
  expect((await opened.readPage({ fileIndex: 0, nextChunk: 0 })).chunks).toEqual([file]);
  // A reference retained only from an earlier confirmed spec cannot authorize this Operation.
  expect(
    db
      .prepare(`UPDATE tf_v1_resource_references SET ref_set = 'confirmed'
    WHERE source_uid = ? AND target_uid = ? AND ref_set = 'pending'`)
      .run(operation.resourceUid, bundleUid).changes,
  ).toBe(1);
  await expect(custody.readVerified(reference)).rejects.toThrow();
  await expect(opened.readPage({ fileIndex: 0, nextChunk: 0 })).rejects.toThrow();
});
