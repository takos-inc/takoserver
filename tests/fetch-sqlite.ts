import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { canonical, type Document } from "../src/core/json.ts";
import { Host, HostKeys, type Operation } from "../src/index.ts";
import {
  applicationIngress,
  deliverServingAccess,
  createFetchTarget,
  fetchStorageCatalog,
  localKvTarget,
  localBucketTarget,
  type FetchPlan,
} from "../src/edge/index.ts";
import { FileAssets } from "../src/edge/files.ts";
import { removeAssetFixture } from "./file-asset-fixture.ts";
import {
  MODULE_WORKER_FORM,
  WORKER_DEPLOYMENT_FORM,
  WORKER_ENDPOINT_FORM,
  WORKER_VERSION_FORM,
} from "../src/edge/static-forms.ts";
import { EDGE_KV_NAMESPACE_FORM, OBJECT_BUCKET_FORM } from "../src/edge/storage-forms.ts";
import { WORKER_BUNDLE_FORM } from "../src/edge/worker-bundle.ts";
import {
  SQLITE_DATABASE_FORM,
  SQLITE_MIGRATION_APPLICATION_FORM,
  SQLITE_MIGRATION_SET_FORM,
} from "../src/sqlite/forms.ts";
import { ValidatedMigrationSet } from "../src/sqlite/migration-set.ts";
import { LocalSqliteTarget } from "../src/sqlite/target.ts";
import { get } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const { Miniflare, convertV4MiniflareOptions } = createRequire(join(process.cwd(), "package.json"))(
  "miniflare",
) as typeof import("miniflare");
const org = "fetch-sqlite-fixture";
const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const ref = (resourceUid: string) => ({ resourceUid });
const code = `export default {
  async fetch(_request,env) {
    const response=await env.DB.fetch("https://fixture.invalid/transaction",{method:"POST"});
    if(!response.ok)return response;
    const {n}=await response.json();
    const previous=await env.CACHE.fetch("https://fixture.invalid/latest");
    if(!previous.ok)return previous;
    const recorded=await env.CACHE.fetch("https://fixture.invalid/latest",{method:"PUT",body:String(n)});
    if(!recorded.ok)return recorded;
    const oldObject=await env.FILES.fetch("https://fixture.invalid/current");
    if(!oldObject.ok)return oldObject;
    const snapshot=await env.FILES.fetch("https://fixture.invalid/current",{method:"PUT",body:String(n)});
    if(!snapshot.ok)return snapshot;
    return Response.json({n,previous:await previous.text(),priorObject:await oldObject.text()});
  }
};`;
const manifestUrl = "https://fixture.example.invalid/worker/manifest.json";
const fileUrl = "https://fixture.example.invalid/worker/index.mjs";
const fileDigest = digest(code);
const manifest = JSON.stringify({
  entrypoint: "index.mjs",
  files: [
    {
      path: "index.mjs",
      url: fileUrl,
      sha256: fileDigest,
      mediaType: "application/javascript+module",
    },
  ],
});
const manifestDigest = digest(manifest);

test("closed fetch WorkerBundle uses selected SQLite, KV and ObjectBucket across a rollout", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "takoserver-fetch-sqlite-"));
  const storage = await FileAssets.open(join(root, "assets"));
  const sets = new Map<string, ValidatedMigrationSet>();
  const sqlite = new LocalSqliteTarget({
    root: join(root, "sqlite"),
    organization: org,
    resolveSet: (owner, _uid, hash) => {
      assert.equal(owner, org);
      return sets.get(hash) ?? null;
    },
  });
  t.after(async () => {
    sqlite.close();
    await removeAssetFixture(root);
  });
  const source = {
    async admit(url: URL) {
      if (url.href !== manifestUrl && url.href !== fileUrl)
        throw new Error("closed synthetic artifact source");
      return "public" as const;
    },
    async request(url: URL) {
      const body = url.href === manifestUrl ? manifest : code;
      return new Response(new TextEncoder().encode(body).buffer as ArrayBuffer);
    },
  };
  const selector = memoryStore();
  let instant = 1000;
  const plane = { selector, partition: "fetch-fixture", storage, now: () => instant };
  const approved = new Map<string, string>();
  let workerUid = "";
  let bundleUid = "";
  let dbUid = "";
  let kvUid = "";
  let bucketUid = "";
  const bucket = localBucketTarget({ store: memoryStore(), organization: org, now: () => instant });
  const kv = localKvTarget({ store: memoryStore(), organization: org, now: () => instant });
  const prepared = async (plan: FetchPlan) => {
    if (
      plan.organization !== org ||
      plan.workerUid !== workerUid ||
      plan.bundleUid !== bundleUid ||
      plan.manifestSha256 !== manifestDigest ||
      approved.get(plan.versionUid) !== canonical(plan.spec) ||
      (plan.spec.bucketBindings as { name: string; resource: { resourceUid: string } }[])?.[0]
        ?.resource.resourceUid !== bucketUid ||
      (plan.spec.kvBindings as { name: string; resource: { resourceUid: string } }[])?.[0]?.resource
        .resourceUid !== kvUid ||
      (plan.spec.sqliteBindings as { name: string; resource: { resourceUid: string } }[])?.[0]
        ?.resource.resourceUid !== dbUid
    )
      return false;
    const descriptor = {
      organization: org,
      workerUid,
      versionUid: plan.versionUid,
      bundleUid,
      manifestSha256: manifestDigest,
    };
    if (plan.fingerprint !== digest(canonical(["takoserver.fetch.v1", descriptor, plan.spec])))
      return false;
    const observed = await storage.openManifest(manifestDigest);
    const stream = await storage.openBlob(fileDigest, manifestDigest);
    return (
      observed?.entrypoint === "index.mjs" &&
      observed.files.length === 1 &&
      observed.files[0]?.sha256 === fileDigest &&
      !!stream &&
      (await new Response(stream).text()) === code
    );
  };
  const target = createFetchTarget({
    ...plane,
    organization: org,
    requireServingLease: true,
    source,
    sqlite,
    kv,
    bucket,
    prepared,
    suffix: "apps.example",
    ready: async () => true,
  });
  const principal = { organization: org, actor: "owner", sessionId: null };
  const host = new Host({
    store: memoryStore(),
    keys: await HostKeys.fromBytes(new Uint8Array(32).fill(17), new Uint8Array(32).fill(19)),
    forms: fetchStorageCatalog.map((form) => ({ ...form, listed: true })),
    capacity: 30,
    authorize: function* () {
      yield* get("fixture", "rights");
      return { write: true, billing: true };
    },
  });
  const accept = async (form: string, spec: Document) => {
    const result = await host.mutate(principal, crypto.randomUUID(), {
      action: "create",
      body: { form, spec, name: `fixture-${crypto.randomUUID()}` },
    });
    if (result.status === 204) throw new Error("unexpected no-op create");
    return result.body;
  };
  const settle = async (op: Operation, status: "succeeded" | "failed" = "succeeded") => {
    const result = await host.dispatch(org, op.id, target);
    assert.equal(result?.status, status, JSON.stringify(result));
    return op.resourceUid;
  };
  const install = async (form: string, spec: Document) => settle(await accept(form, spec));
  const change = async (uid: string, generation: number, spec: Document) => {
    const result = await host.mutate(principal, crypto.randomUUID(), {
      action: "update",
      uid,
      generation,
      body: { spec },
    });
    if (result.status === 204) throw new Error("unexpected no-op update");
    return settle(result.body);
  };

  kvUid = await install(EDGE_KV_NAMESPACE_FORM, {});
  bucketUid = await install(OBJECT_BUCKET_FORM, {});
  dbUid = await install(SQLITE_DATABASE_FORM, {});
  const sql = "CREATE TABLE counter(n INTEGER NOT NULL); INSERT INTO counter VALUES(0)";
  const sqlBytes = new TextEncoder().encode(sql);
  const sqlManifest = new TextEncoder().encode(
    JSON.stringify({
      files: [
        {
          path: "0.sql",
          url: "https://fixture.example.invalid/sql/0.sql",
          sha256: digest(sqlBytes),
          mediaType: "application/sql",
        },
      ],
    }),
  );
  const set = ValidatedMigrationSet.verify(
    sqlManifest,
    digest(sqlManifest),
    new Map([["0.sql", sqlBytes]]),
  );
  sets.set(set.manifestSha256, set);
  const setUid = await install(SQLITE_MIGRATION_SET_FORM, {
    artifact: { url: "https://fixture.example.invalid/sql/set.json", sha256: set.manifestSha256 },
  });
  await install(SQLITE_MIGRATION_APPLICATION_FORM, {
    database: ref(dbUid),
    migrationSet: ref(setUid),
  });
  workerUid = await install(MODULE_WORKER_FORM, {});
  bundleUid = await install(WORKER_BUNDLE_FORM, {
    artifact: { url: manifestUrl, sha256: manifestDigest },
  });
  const versionSpec = (revision: string) => ({
    worker: ref(workerUid),
    bundle: ref(bundleUid),
    handlers: ["fetch"],
    vars: { revision },
    sqliteBindings: [{ name: "DB", resource: ref(dbUid) }],
    kvBindings: [{ name: "CACHE", resource: ref(kvUid) }],
    bucketBindings: [{ name: "FILES", resource: ref(bucketUid) }],
  });
  const versionForm = fetchStorageCatalog.find((form) => form.form === WORKER_VERSION_FORM);
  assert.ok(versionForm);
  const createVersion = async (revision: string, allow: boolean) => {
    const spec = versionSpec(revision);
    const op = await accept(WORKER_VERSION_FORM, spec);
    if (allow) approved.set(op.resourceUid, canonical(versionForm.validate(spec, [], null).spec));
    await settle(op, allow ? "succeeded" : "failed");
    return op.resourceUid;
  };
  const versionOne = await createVersion("one", true);
  await assert.rejects(
    host.mutate(principal, crypto.randomUUID(), { action: "delete", uid: kvUid, generation: 1 }),
    { code: "dependency-conflict" },
  );
  await assert.rejects(
    host.mutate(principal, crypto.randomUUID(), {
      action: "delete",
      uid: bucketUid,
      generation: 1,
    }),
    { code: "dependency-conflict" },
  );
  const deploymentSpec = (version: string) => ({
    worker: ref(workerUid),
    versions: [{ workerVersion: ref(version), weight: 10000 }],
  });
  const deploymentUid = await install(WORKER_DEPLOYMENT_FORM, deploymentSpec(versionOne));
  const endpointUid = await install(WORKER_ENDPOINT_FORM, { worker: ref(workerUid) });
  const endpoint = await host.read(principal, endpointUid);
  const url = (endpoint.output.url as string) ?? "";
  assert.match(url, /^https:\/\/app-[a-f0-9]+\.apps\.example\/$/);
  let lastGate: (() => Promise<boolean>) | null = null;
  let lastBridge: ((request: Request) => Promise<Response>) | null = null;
  let lastFiles: ((request: Request) => Promise<Response>) | null = null;
  let lastCache: ((request: Request) => Promise<Response>) | null = null;
  const ingress = applicationIngress(plane, async (selection, request, isCurrent) => {
    assert.equal(selection.organization, org);
    assert.equal(selection.workerUid, workerUid);
    assert.equal(selection.bundleUid, bundleUid);
    assert.equal(selection.manifestSha256, manifestDigest);
    assert.ok(approved.has(selection.versionUid));
    lastGate = isCurrent;
    const stream = await storage.openBlob(fileDigest, manifestDigest);
    assert.ok(stream);
    const stored = await new Response(stream).text();
    assert.equal(stored, code, "only the fixed synthetic source may run");
    assert.equal(digest(stored), fileDigest);
    let active = false;
    const binding = sqlite.binding(org, dbUid, () => active);
    const bridge = async (bridgeRequest: Request) => {
      active = await isCurrent();
      if (!active || new URL(bridgeRequest.url).pathname !== "/transaction")
        return new Response(null, { status: 503 });
      const result = await binding.transaction([
        { sql: "UPDATE counter SET n=n+1" },
        { sql: "SELECT n FROM counter" },
      ]);
      return Response.json({ n: result.results[1]?.rows[0]?.n });
    };
    lastBridge = bridge;
    // Closed test bridge. Recheck the invocation for each storage operation,
    // including after reading a streamed request body.
    const cache = async (req: Request) => {
      const payload = req.method === "PUT" ? await req.text() : null;
      if (new URL(req.url).pathname !== "/latest" || !(await isCurrent()))
        return new Response(null, { status: 503 });
      const binding = kv.binding(org, kvUid, () => {
        if (instant >= deadline) throw new Error("expired");
      });
      if (payload !== null) {
        await binding.put("latest", payload);
        return new Response(null, { status: 204 });
      }
      return new Response(await binding.get("latest"));
    };
    const deadline = instant + 60000;
    lastCache = cache;
    const files = async (req: Request) => {
      const payload = req.method === "PUT" ? await req.arrayBuffer() : null;
      if (new URL(req.url).pathname !== "/current" || !(await isCurrent()))
        return new Response(null, { status: 503 });
      const binding = bucket.binding(org, bucketUid, () => {
        if (instant >= deadline) throw new Error("expired");
      });
      if (payload !== null) {
        await binding.put("current", payload, { contentType: "text/plain" });
        return new Response(null, { status: 204 });
      }
      const object = await binding.get("current");
      return new Response(object?.body ?? null);
    };
    lastFiles = files;
    const mf = new Miniflare(
      convertV4MiniflareOptions({
        rootPath: root,
        script: stored,
        modules: true,
        name: "trusted-fetch-sqlite-fixture",
        compatibilityDate: "2026-12-08",
        serviceBindings: { DB: bridge, CACHE: cache, FILES: files },
        logRequests: false,
      }),
    );
    try {
      const response = await mf.dispatchFetch(request.url);
      return new Response(await response.text(), {
        status: response.status,
        headers: { "content-type": response.headers.get("content-type") ?? "application/json" },
      });
    } finally {
      await mf.dispose();
    }
  });
  const fetchCounter = async (n: number) => {
    const response = await ingress(new Request(url));
    const body = await response.text();
    assert.equal(response.status, 200, body);
    const previous = n === 1 ? "" : String(n - 1);
    assert.deepEqual(JSON.parse(body), { n, previous, priorObject: previous });
  };
  const scope = { organization: org, workerUid, allowanceId: "fixture-runtime" };
  const grant = (generation: number, sequence: number) =>
    deliverServingAccess(
      { ...scope, ...plane },
      {
        ...scope,
        generation,
        sequence,
        deploymentUid,
        issuedAt: instant,
        expiresAt: instant + 60000,
      },
    );
  assert.equal((await ingress(new Request(url))).status, 404);
  await grant(1, 1);
  await fetchCounter(1);
  const firstFiles = lastFiles as ((req: Request) => Promise<Response>) | null;
  assert.ok(firstFiles);
  const firstCache = lastCache as ((req: Request) => Promise<Response>) | null;
  assert.ok(firstCache);
  const firstGate = lastGate as (() => Promise<boolean>) | null;
  const firstBridge = lastBridge as ((request: Request) => Promise<Response>) | null;
  if (!firstGate || !firstBridge) throw new Error("missing first dispatch bridge");
  const rejected = await createVersion("denied", false);
  await assert.rejects(
    host.mutate(principal, crypto.randomUUID(), {
      action: "update",
      uid: deploymentUid,
      generation: 1,
      body: { spec: deploymentSpec(rejected) },
    }),
  );
  await grant(1, 2);
  assert.equal(await firstGate(), true, "renewal keeps a currently valid binding");
  await fetchCounter(2);
  const versionTwo = await createVersion("two", true);
  await change(deploymentUid, 1, deploymentSpec(versionTwo));
  assert.equal(await firstGate(), false, "old version grant retires at rollout");
  assert.equal(
    (
      await firstCache(
        new Request("https://fixture.invalid/latest", { method: "PUT", body: "stale" }),
      )
    ).status,
    503,
  );
  assert.equal(
    (
      await firstFiles(
        new Request("https://fixture.invalid/current", { method: "PUT", body: "stale" }),
      )
    ).status,
    503,
  );
  assert.equal((await firstBridge(new Request("https://fixture.invalid/transaction"))).status, 503);
  assert.equal((await ingress(new Request(url))).status, 404);
  await grant(2, 3);
  await fetchCounter(3);
  assert.equal((await host.read(principal, deploymentUid)).generation, 2);
  const oldGate = lastGate as (() => Promise<boolean>) | null;
  const oldBridge = lastBridge as ((request: Request) => Promise<Response>) | null;
  if (!oldGate || !oldBridge) throw new Error("missing dispatch bridge");
  instant += 60000;
  assert.equal(await oldGate(), false);
  assert.equal((await ingress(new Request(url))).status, 404);
  await grant(2, 4);
  assert.equal(await oldGate(), false, "a new lease cannot revive an expired invocation");
  await fetchCounter(4);
  const currentGate = lastGate as (() => Promise<boolean>) | null;
  if (!currentGate) throw new Error("missing renewed grant");
  assert.equal(await currentGate(), true);
  const removed = await host.mutate(principal, crypto.randomUUID(), {
    action: "delete",
    uid: endpointUid,
    generation: 1,
  });
  if (removed.status === 204) throw new Error("unexpected no-op delete");
  await settle(removed.body);
  assert.equal(await currentGate(), false);
  assert.equal((await ingress(new Request(url))).status, 404);
  assert.equal(await oldGate(), false);
  assert.equal((await oldBridge(new Request("https://fixture.invalid/transaction"))).status, 503);
  assert.equal(
    (await sqlite.binding(org, dbUid, () => true).query("SELECT n FROM counter")).rows[0]?.n,
    4,
  );
  assert.equal(
    new TextDecoder().decode((await kv.binding(org, kvUid, () => {}).get("latest"))!),
    "4",
  );
  const object = await bucket.binding(org, bucketUid, () => {}).get("current");
  assert.equal(await new Response(object?.body).text(), "4");
  assert.equal((await host.read(principal, bundleUid)).form, WORKER_BUNDLE_FORM);
});
