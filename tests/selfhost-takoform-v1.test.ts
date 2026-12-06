import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { base64UrlEncode } from "../src/json.ts";
import { createFileObjectStore } from "../src/objects-fs.ts";
import { createMemoryObjectStore } from "../src/objects-mem.ts";
import { signOperatorAssertion } from "../src/operator-key.ts";
import type { SelfhostContainerBootstrap } from "../src/selfhost-container-bootstrap.ts";
import {
  applySelfhostTakoformV1Schemas,
  createSelfhostTakoformV1Composition,
  parseSelfhostTakoformV1RuntimeConfig,
} from "../src/selfhost-takoform-v1-composition.ts";
import { createSqliteSql } from "../src/sql-sqlite.ts";
import { EDGE_FORM_URLS } from "../src/takoform-v1/edge-catalog.ts";
import { createTakoformV1Host } from "../src/takoform-v1/host.ts";
import type { Operation, Resource } from "../src/takoform-v1/types.ts";
import { migratedDatabase } from "./helpers/migrated-database.ts";

const ENTRY = join(import.meta.dir, "..", "src", "entry-bun.ts");
const CURSOR_KEY = base64UrlEncode(new Uint8Array(32).fill(0x56));

type Child = ReturnType<typeof Bun.spawn>;

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function unusedPort(): Promise<number> {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(null, { status: 503 }),
  });
  const port = Number(server.port);
  await server.stop(true);
  return port;
}

function cleanBaseEnv(home: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    TMPDIR: home,
    CI: "1",
    NO_COLOR: "1",
  };
}

async function waitReady(child: Child, port: number): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && child.exitCode === null) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/_takoserver/health/ready`, {
        signal: AbortSignal.timeout(500),
      });
      await response.arrayBuffer();
      if (response.status === 200) return;
    } catch {
      // Listener may still be starting.
    }
    await Bun.sleep(50);
  }
  if (child.exitCode === null) child.kill("SIGKILL");
  await child.exited;
  const stderr = await new Response(child.stderr as ReadableStream).text();
  const stdout = await new Response(child.stdout as ReadableStream).text();
  throw new Error(
    `entry-bun did not become ready on port ${port}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
  );
}

async function stopCleanly(child: Child): Promise<number> {
  if (child.exitCode === null) child.kill("SIGTERM");
  const code = await Promise.race([child.exited, Bun.sleep(10_000).then(() => null)]);
  if (code === null) {
    child.kill("SIGKILL");
    await child.exited;
    throw new Error("entry-bun did not exit cleanly on SIGTERM");
  }
  return code;
}

async function pollOperation(
  baseUrl: string,
  operationId: string,
  headers: Record<string, string>,
): Promise<Operation> {
  const deadline = Date.now() + 15_000;
  let latest: Operation | undefined;
  while (Date.now() < deadline) {
    const response = await fetch(`${baseUrl}/takoform/v1/operations/${operationId}`, {
      headers,
      signal: AbortSignal.timeout(3_000),
    });
    expect(response.status).toBe(200);
    latest = (await response.json()) as Operation;
    if (latest.status !== "pending") return latest;
    await Bun.sleep(40);
  }
  throw new Error(`Operation ${operationId} stayed pending: ${JSON.stringify(latest)}`);
}

test("self-host Bun entry serves Takoform v1 on loopback HTTP, runs real storage/artifact/migration lifecycles, and survives HTTPS proxy restart", async () => {
  const workspace = realpathSync(await mkdtemp(join(tmpdir(), "takoserver-v1-e2e-")));
  const dataRoot = join(workspace, "data");
  let child: Child | undefined;
  try {
    const port1 = await unusedPort();
    const loopbackOrigin = `http://127.0.0.1:${port1}`;
    child = Bun.spawn([process.execPath, "--no-env-file", ENTRY], {
      cwd: join(import.meta.dir, ".."),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...cleanBaseEnv(workspace),
        PORT: String(port1),
        TAKOSERVER_DATA_ROOT: dataRoot,
        TAKOSERVER_PUBLIC_ORIGIN: loopbackOrigin,
        TAKOSERVER_TAKOFORM_V1_CONFIG: JSON.stringify({
          name: "Self-Host v1 Test",
          publicForms: true,
          login: true,
        }),
        TAKOSERVER_TAKOFORM_V1_CURSOR_KEY: CURSOR_KEY,
        TAKOSERVER_V1_PUBLIC_ARTIFACT_FETCH_ENABLED: "true",
      },
    });
    await waitReady(child, port1);

    // 1. Discovery & well-known checks
    const discoveryResponse = await fetch(`${loopbackOrigin}/.well-known/takoform`);
    expect(discoveryResponse.status).toBe(200);
    const discovery = (await discoveryResponse.json()) as Record<string, unknown>;
    expect(discovery.api).toBe("takoform.com/v1");
    expect(discovery.baseUrl).toBe(`${loopbackOrigin}/takoform/v1`);
    expect(discovery.publicForms).toBe(true);
    expect(discovery.login).toBe(true);

    const hostDiscoveryResponse = await fetch(`${loopbackOrigin}/.well-known/takoserver`);
    expect(hostDiscoveryResponse.status).toBe(200);
    const hostDiscovery = (await hostDiscoveryResponse.json()) as {
      endpoints: Record<string, string>;
    };
    expect(hostDiscovery.endpoints.takoformV1).toBe(`${loopbackOrigin}/takoform/v1`);
    expect(hostDiscovery.endpoints.takoformDiscovery).toBe(
      `${loopbackOrigin}/.well-known/takoform`,
    );

    // 2. Forms catalog exposes ONLY genuinely backed Edge Forms 1.0.0
    const formsResponse = await fetch(`${loopbackOrigin}/takoform/v1/forms`);
    expect(formsResponse.status).toBe(200);
    const formsBody = (await formsResponse.json()) as {
      items: readonly { form: string }[];
    };
    const advertisedForms = formsBody.items.map((item) => item.form).sort();
    expect(advertisedForms).toEqual(
      [
        EDGE_FORM_URLS.AtLeastOnceQueue,
        EDGE_FORM_URLS.EdgeKVNamespace,
        EDGE_FORM_URLS.ObjectBucket,
        EDGE_FORM_URLS.SQLiteDatabase,
        EDGE_FORM_URLS.SQLiteMigrationApplication,
        EDGE_FORM_URLS.SQLiteMigrationSet,
        EDGE_FORM_URLS.StaticAssetBundle,
        EDGE_FORM_URLS.WorkerBundle,
      ].sort(),
    );

    // Unauthenticated resource access is rejected.
    const unauth = await fetch(`${loopbackOrigin}/takoform/v1/resources`);
    expect(unauth.status).toBe(401);

    // 3. Operator sign-in -> organization -> API key
    const operatorKeyJwk = await readFile(join(dataRoot, "operator-key.jwk"), "utf8");
    const assertion = await signOperatorAssertion({
      privateJwk: operatorKeyJwk,
      claims: {
        purpose: "sign-in",
        aud: loopbackOrigin,
        provider: "google",
        subject: "v1-e2e-operator",
        email: "v1-e2e@localhost",
        displayName: "V1 E2E Operator",
      },
      nowSeconds: Math.floor(Date.now() / 1_000),
      lifetimeSeconds: 600,
    });
    const sessionRes = await fetch(`${loopbackOrigin}/v1/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "google", method: "operator-assertion", assertion }),
    });
    expect(sessionRes.status).toBe(200);
    const { sessionToken } = (await sessionRes.json()) as { sessionToken: string };

    const orgRes = await fetch(`${loopbackOrigin}/v1/organizations`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${sessionToken}`,
      },
      body: JSON.stringify({ name: "Selfhost V1 Org" }),
    });
    expect(orgRes.status).toBe(201);
    const { organization } = (await orgRes.json()) as { organization: { id: string } };

    const keyRes = await fetch(`${loopbackOrigin}/v1/organizations/${organization.id}/api-keys`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${sessionToken}`,
      },
      body: JSON.stringify({
        name: "v1-e2e-rw",
        scopes: ["resources:read", "resources:write"],
        expiresInSeconds: 3_600,
      }),
    });
    expect(keyRes.status).toBe(201);
    const { secret: apiKey } = (await keyRes.json()) as { secret: string };

    const authHeaders = { authorization: `Bearer ${apiKey}` };
    const createResource = async (
      base: string,
      headers: Record<string, string>,
      form: string,
      name: string,
      spec: Record<string, unknown>,
    ): Promise<Resource> => {
      const response = await fetch(`${base}/takoform/v1/resources`, {
        method: "POST",
        headers: {
          ...headers,
          "content-type": "application/json",
          "idempotency-key": `create-${name}-${crypto.randomUUID()}`,
        },
        body: JSON.stringify({ form, name, spec }),
      });
      expect(response.status).toBe(202);
      const accepted = (await response.json()) as Operation;
      const settled = await pollOperation(base, accepted.id, headers);
      expect(settled).toMatchObject({ status: "succeeded", effect: "complete" });
      const getRes = await fetch(`${base}/takoform/v1/resources/${accepted.resourceUid}`, {
        headers,
      });
      expect(getRes.status).toBe(200);
      return (await getRes.json()) as Resource;
    };

    const deleteResource = async (
      base: string,
      headers: Record<string, string>,
      uid: string,
      generation: number,
    ): Promise<void> => {
      const response = await fetch(`${base}/takoform/v1/resources/${uid}`, {
        method: "DELETE",
        headers: {
          ...headers,
          "idempotency-key": `delete-${uid}-${crypto.randomUUID()}`,
          "expected-generation": String(generation),
        },
      });
      expect(response.status).toBe(202);
      const accepted = (await response.json()) as Operation;
      const settled = await pollOperation(base, accepted.id, headers);
      expect(settled).toMatchObject({ status: "succeeded", effect: "complete" });
      const after = await fetch(`${base}/takoform/v1/resources/${uid}`, { headers });
      expect(after.status).toBe(404);
    };

    // 4. Real EdgeKVNamespace 1.0.0 lifecycle
    const kv = await createResource(
      loopbackOrigin,
      authHeaders,
      EDGE_FORM_URLS.EdgeKVNamespace,
      "app-kv",
      {},
    );
    expect(kv.observed).toMatchObject({ namespaceExists: true });
    const kvRefresh = await fetch(
      `${loopbackOrigin}/takoform/v1/resources/${kv.uid}?refresh=true`,
      {
        headers: authHeaders,
      },
    );
    expect(kvRefresh.status).toBe(200);
    expect(((await kvRefresh.json()) as Resource).observed).toMatchObject({
      namespaceExists: true,
    });
    await deleteResource(loopbackOrigin, authHeaders, kv.uid, kv.generation);

    // 5. Real ObjectBucket 1.0.0 lifecycle
    const bucket = await createResource(
      loopbackOrigin,
      authHeaders,
      EDGE_FORM_URLS.ObjectBucket,
      "app-bucket",
      {},
    );
    expect(bucket.observed).toMatchObject({ bucketExists: true });
    const bucketRefresh = await fetch(
      `${loopbackOrigin}/takoform/v1/resources/${bucket.uid}?refresh=true`,
      { headers: authHeaders },
    );
    expect(bucketRefresh.status).toBe(200);
    expect(((await bucketRefresh.json()) as Resource).observed).toMatchObject({
      bucketExists: true,
    });
    await deleteResource(loopbackOrigin, authHeaders, bucket.uid, bucket.generation);

    // 6. Real AtLeastOnceQueue 1.0.0 lifecycle (create -> refresh -> update -> delete)
    const queue = await createResource(
      loopbackOrigin,
      authHeaders,
      EDGE_FORM_URLS.AtLeastOnceQueue,
      "app-queue",
      { messageRetentionSeconds: 86_400 },
    );
    expect(queue.observed).toMatchObject({ queueExists: true });
    const queueRefresh = await fetch(
      `${loopbackOrigin}/takoform/v1/resources/${queue.uid}?refresh=true`,
      { headers: authHeaders },
    );
    expect(queueRefresh.status).toBe(200);
    expect(((await queueRefresh.json()) as Resource).observed).toEqual({
      queueExists: true,
      messageCount: 0,
    });
    const queueUpdateRes = await fetch(`${loopbackOrigin}/takoform/v1/resources/${queue.uid}`, {
      method: "PUT",
      headers: {
        ...authHeaders,
        "content-type": "application/json",
        "idempotency-key": `update-queue-${crypto.randomUUID()}`,
        "expected-generation": String(queue.generation),
      },
      body: JSON.stringify({ spec: { messageRetentionSeconds: 3_600 } }),
    });
    expect(queueUpdateRes.status).toBe(202);
    const queueUpdateOp = (await queueUpdateRes.json()) as Operation;
    expect(await pollOperation(loopbackOrigin, queueUpdateOp.id, authHeaders)).toMatchObject({
      status: "succeeded",
      effect: "complete",
    });
    await deleteResource(loopbackOrigin, authHeaders, queue.uid, queue.generation + 1);

    // 7. Real SQLiteDatabase 1.0.0 created and kept across restart
    const sqlite = await createResource(
      loopbackOrigin,
      authHeaders,
      EDGE_FORM_URLS.SQLiteDatabase,
      "app-db",
      {},
    );
    expect(sqlite.observed).toEqual({ databaseExists: true });
    const sqliteFile = join(
      dataRoot,
      "takoform-v1",
      "sqlite",
      "resources",
      sqlite.uid,
      "database.sqlite",
    );
    expect(existsSync(sqliteFile)).toBe(true);

    // Stop cleanly before seeding local held artifacts and testing HTTPS proxy mode.
    expect(await stopCleanly(child)).toBe(0);
    child = undefined;

    // 8. Seed held artifacts into the self-host object store for WorkerBundle, StaticAssetBundle, SQLiteMigrationSet
    const objects = createFileObjectStore({ root: dataRoot });
    const grant = [{ principal: `org:${organization.id}`, space: organization.id }];

    const workerJs = new TextEncoder().encode(
      "export default { fetch() { return new Response('ok'); } };\n",
    );
    const workerFileUrl = "https://artifacts.example.com/v1-test/worker/index.mjs";
    const workerManifestUrl = "https://artifacts.example.com/v1-test/worker/manifest.json";
    const workerManifest = new TextEncoder().encode(
      JSON.stringify({
        entrypoint: "index.mjs",
        files: [
          {
            path: "index.mjs",
            url: workerFileUrl,
            mediaType: "application/javascript+module",
            sha256: sha256Hex(workerJs),
          },
        ],
      }),
    );

    const assetHtml = new TextEncoder().encode("<!doctype html><title>hi</title>\n");
    const assetFileUrl = "https://artifacts.example.com/v1-test/assets/index.html";
    const assetManifestUrl = "https://artifacts.example.com/v1-test/assets/manifest.json";
    const assetManifest = new TextEncoder().encode(
      JSON.stringify({
        files: [
          {
            path: "index.html",
            url: assetFileUrl,
            mediaType: "text/html",
            sha256: sha256Hex(assetHtml),
          },
        ],
      }),
    );

    const migSql = new TextEncoder().encode(
      "CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL);\n",
    );
    const migFileUrl = "https://artifacts.example.com/v1-test/migrations/0001_items.sql";
    const migManifestUrl = "https://artifacts.example.com/v1-test/migrations/manifest.json";
    const migManifest = new TextEncoder().encode(
      JSON.stringify({
        files: [
          {
            path: "0001_items.sql",
            url: migFileUrl,
            mediaType: "application/sql",
            sha256: sha256Hex(migSql),
          },
        ],
      }),
    );

    const heldPayloads = [
      { url: workerFileUrl, bytes: workerJs, contentType: "application/javascript+module" },
      { url: workerManifestUrl, bytes: workerManifest, contentType: "application/json" },
      { url: assetFileUrl, bytes: assetHtml, contentType: "text/html" },
      { url: assetManifestUrl, bytes: assetManifest, contentType: "application/json" },
      { url: migFileUrl, bytes: migSql, contentType: "application/sql" },
      { url: migManifestUrl, bytes: migManifest, contentType: "application/json" },
    ];
    const heldEntries = [];
    for (const item of heldPayloads) {
      const digest = sha256Hex(item.bytes);
      const objectKey = `operator-held/sha256/${digest}`;
      await objects.put(objectKey, item.bytes, {
        contentType: item.contentType,
        writeOperationId: `seed-${digest.slice(0, 16)}`,
      });
      heldEntries.push({ url: item.url, sha256: digest, objectKey, grants: grant });
    }

    // 9. Restart on the same dataRoot behind an HTTPS publicOrigin (TLS reverse-proxy ingress mode)
    const port2 = await unusedPort();
    const proxyBase = `http://127.0.0.1:${port2}`;
    const proxyPublicOrigin = "https://v1-proxy.takoserver.test";
    const proxyHost = "v1-proxy.takoserver.test";
    child = Bun.spawn([process.execPath, "--no-env-file", ENTRY], {
      cwd: join(import.meta.dir, ".."),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...cleanBaseEnv(workspace),
        PORT: String(port2),
        TAKOSERVER_DATA_ROOT: dataRoot,
        TAKOSERVER_PUBLIC_ORIGIN: proxyPublicOrigin,
        TAKOSERVER_TAKOFORM_V1_CONFIG: JSON.stringify({ publicForms: true }),
        TAKOSERVER_TAKOFORM_V1_CURSOR_KEY: CURSOR_KEY,
        TAKOSERVER_V1_PUBLIC_ARTIFACT_FETCH_ENABLED: "false",
        TAKOSERVER_V1_HELD_ARTIFACTS: JSON.stringify(heldEntries),
      },
    });
    await waitReady(child, port2);

    // Mismatched Host header is rejected with 421 on HTTPS-configured v1 ingress.
    const misdirected = await fetch(`${proxyBase}/.well-known/takoform`);
    expect(misdirected.status).toBe(421);

    const proxyHeaders = { ...authHeaders, host: proxyHost };
    const proxyDiscovery = (await (
      await fetch(`${proxyBase}/.well-known/takoform`, { headers: { host: proxyHost } })
    ).json()) as Record<string, unknown>;
    expect(proxyDiscovery.baseUrl).toBe(`${proxyPublicOrigin}/takoform/v1`);

    // Existing SQLiteDatabase survived restart and refreshes live.
    const survivedRes = await fetch(
      `${proxyBase}/takoform/v1/resources/${sqlite.uid}?refresh=true`,
      { headers: proxyHeaders },
    );
    expect(survivedRes.status).toBe(200);
    expect(((await survivedRes.json()) as Resource).observed).toEqual({ databaseExists: true });

    // Create WorkerBundle, StaticAssetBundle, SQLiteMigrationSet from held artifacts.
    const workerBundle = await createResource(
      proxyBase,
      proxyHeaders,
      EDGE_FORM_URLS.WorkerBundle,
      "hello-bundle",
      { artifact: { url: workerManifestUrl, sha256: sha256Hex(workerManifest) } },
    );
    expect(workerBundle.observed).toMatchObject({
      entrypoint: "index.mjs",
      fileCount: 1,
      totalBytes: workerJs.byteLength,
    });

    const staticBundle = await createResource(
      proxyBase,
      proxyHeaders,
      EDGE_FORM_URLS.StaticAssetBundle,
      "hello-assets",
      { artifact: { url: assetManifestUrl, sha256: sha256Hex(assetManifest) } },
    );
    expect(staticBundle.observed).toMatchObject({
      fileCount: 1,
      totalBytes: assetHtml.byteLength,
    });

    const migrationSet = await createResource(
      proxyBase,
      proxyHeaders,
      EDGE_FORM_URLS.SQLiteMigrationSet,
      "hello-migrations",
      { artifact: { url: migManifestUrl, sha256: sha256Hex(migManifest) } },
    );
    expect(migrationSet.observed).toMatchObject({
      fileCount: 1,
      totalBytes: migSql.byteLength,
    });

    // Apply SQLiteMigrationSet to the real local SQLiteDatabase via SQLiteMigrationApplication!
    const migrationApp = await createResource(
      proxyBase,
      proxyHeaders,
      EDGE_FORM_URLS.SQLiteMigrationApplication,
      "apply-hello-migrations",
      {
        database: { resourceUid: sqlite.uid },
        migrationSet: { resourceUid: migrationSet.uid },
      },
    );
    expect(migrationApp.observed).toEqual({
      databaseUid: sqlite.uid,
      migrationSetUid: migrationSet.uid,
      ready: true,
      appliedEntries: [{ path: "0001_items.sql", sha256: sha256Hex(migSql) }],
      targetEntries: [{ path: "0001_items.sql", sha256: sha256Hex(migSql) }],
    });

    // Verify live refresh reads the actual _takoform_sqlite_migrations ledger on disk.
    const migRefresh = await fetch(
      `${proxyBase}/takoform/v1/resources/${migrationApp.uid}?refresh=true`,
      { headers: proxyHeaders },
    );
    expect(migRefresh.status).toBe(200);
    expect(((await migRefresh.json()) as Resource).observed).toMatchObject({ ready: true });

    // Confirm the migration DDL really executed inside the tenant SQLite file on disk.
    {
      using tenantDb = new Database(sqliteFile, { readonly: true });
      const tables = tenantDb
        .query("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'items'")
        .all();
      expect(tables).toEqual([{ name: "items" }]);
    }

    // Delete in reference order and verify disk cleanup.
    await deleteResource(proxyBase, proxyHeaders, migrationApp.uid, migrationApp.generation);
    await deleteResource(proxyBase, proxyHeaders, migrationSet.uid, migrationSet.generation);
    await deleteResource(proxyBase, proxyHeaders, sqlite.uid, sqlite.generation);
    expect(existsSync(sqliteFile)).toBe(false);
    await deleteResource(proxyBase, proxyHeaders, workerBundle.uid, workerBundle.generation);
    await deleteResource(proxyBase, proxyHeaders, staticBundle.uid, staticBundle.generation);

    expect(await stopCleanly(child)).toBe(0);
    child = undefined;
  } finally {
    if (child && child.exitCode === null) {
      child.kill("SIGKILL");
      await child.exited;
    }
    await rm(workspace, { recursive: true, force: true });
  }
}, 45_000);

test("self-host Bun entry advertises only local data/queue Forms when no artifact source is enabled", async () => {
  const workspace = realpathSync(await mkdtemp(join(tmpdir(), "takoserver-v1-min-")));
  const dataRoot = join(workspace, "data");
  let child: Child | undefined;
  try {
    const port = await unusedPort();
    const origin = `http://127.0.0.1:${port}`;
    child = Bun.spawn([process.execPath, "--no-env-file", ENTRY], {
      cwd: join(import.meta.dir, ".."),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...cleanBaseEnv(workspace),
        PORT: String(port),
        TAKOSERVER_DATA_ROOT: dataRoot,
        TAKOSERVER_PUBLIC_ORIGIN: origin,
        TAKOSERVER_TAKOFORM_V1_CONFIG: "{}",
        TAKOSERVER_TAKOFORM_V1_CURSOR_KEY: CURSOR_KEY,
      },
    });
    await waitReady(child, port);

    const formsResponse = await fetch(`${origin}/takoform/v1/forms`);
    expect(formsResponse.status).toBe(200);
    const body = (await formsResponse.json()) as { items: readonly { form: string }[] };
    expect(body.items.map((item) => item.form).sort()).toEqual(
      [
        EDGE_FORM_URLS.AtLeastOnceQueue,
        EDGE_FORM_URLS.EdgeKVNamespace,
        EDGE_FORM_URLS.ObjectBucket,
        EDGE_FORM_URLS.SQLiteDatabase,
      ].sort(),
    );

    expect(await stopCleanly(child)).toBe(0);
    child = undefined;
  } finally {
    if (child && child.exitCode === null) {
      child.kill("SIGKILL");
      await child.exited;
    }
    await rm(workspace, { recursive: true, force: true });
  }
}, 25_000);

test("self-host Bun entry fails closed on invalid v1 artifact flag or non-loopback HTTP origin before creating local state", async () => {
  const workspace = realpathSync(await mkdtemp(join(tmpdir(), "takoserver-v1-fail-")));
  try {
    const invalidFlagRoot = join(workspace, "flag-data");
    const badFlag = Bun.spawn([process.execPath, "--no-env-file", ENTRY], {
      cwd: join(import.meta.dir, ".."),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...cleanBaseEnv(workspace),
        TAKOSERVER_DATA_ROOT: invalidFlagRoot,
        TAKOSERVER_PUBLIC_ORIGIN: "https://v1.example.test",
        TAKOSERVER_TAKOFORM_V1_CONFIG: "{}",
        TAKOSERVER_TAKOFORM_V1_CURSOR_KEY: CURSOR_KEY,
        TAKOSERVER_V1_PUBLIC_ARTIFACT_FETCH_ENABLED: "maybe",
      },
    });
    const [flagCode, flagErr] = await Promise.all([
      badFlag.exited,
      new Response(badFlag.stderr as ReadableStream).text(),
    ]);
    expect(flagCode).not.toBe(0);
    expect(flagErr).toContain("TAKOSERVER_V1_PUBLIC_ARTIFACT_FETCH_ENABLED");
    expect(existsSync(invalidFlagRoot)).toBe(false);

    const nonLoopbackRoot = join(workspace, "http-data");
    const badOrigin = Bun.spawn([process.execPath, "--no-env-file", ENTRY], {
      cwd: join(import.meta.dir, ".."),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...cleanBaseEnv(workspace),
        TAKOSERVER_DATA_ROOT: nonLoopbackRoot,
        TAKOSERVER_PUBLIC_ORIGIN: "http://v1.example.test",
        TAKOSERVER_TAKOFORM_V1_CONFIG: "{}",
        TAKOSERVER_TAKOFORM_V1_CURSOR_KEY: CURSOR_KEY,
      },
    });
    const [originCode, originErr] = await Promise.all([
      badOrigin.exited,
      new Response(badOrigin.stderr as ReadableStream).text(),
    ]);
    expect(originCode).not.toBe(0);
    expect(originErr).toContain("TAKOSERVER_PUBLIC_ORIGIN must be a canonical HTTPS bare origin");
    expect(existsSync(nonLoopbackRoot)).toBe(false);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("createSelfhostTakoformV1Composition wires Container 1.0.0 when Docker container runtime is configured and refuses unsupported egress", async () => {
  using db = migratedDatabase();
  const sql = createSqliteSql(db);
  await applySelfhostTakoformV1Schemas(sql);
  const serving = new Map<string, { state: "ready"; servingGeneration: number }>();
  const mockContainer: SelfhostContainerBootstrap = {
    capacityProfile: {
      id: "selfhost.container.http.standard",
      memoryBytes: 256 * 1024 * 1024,
      nanoCpus: 500_000_000,
      pidsLimit: 128,
    },
    runtime: {
      async reconcile(input) {
        const next = { state: "ready" as const, servingGeneration: input.generation };
        serving.set(input.resourceUid, next);
        return next;
      },
      async observe(identity) {
        return serving.get(identity.resourceUid) ?? { state: "absent" };
      },
      async fetch() {
        return new Response("ok");
      },
      async remove(identity) {
        serving.delete(identity.resourceUid);
        return { state: "deleted" };
      },
      async close() {},
    },
    async close() {},
  };

  const composed = createSelfhostTakoformV1Composition({
    sql,
    objects: createMemoryObjectStore(),
    clock: () => new Date(),
    dataRoot: ":memory:",
    runtimeConfig: parseSelfhostTakoformV1RuntimeConfig({}),
    container: mockContainer,
  });
  expect(composed.forms.map((form) => form.form).sort()).toEqual(
    [EDGE_FORM_URLS.AtLeastOnceQueue, EDGE_FORM_URLS.Container].sort(),
  );

  const owner = { principal: "org:test-org", label: null };
  const host = createTakoformV1Host({
    ...composed,
    sql,
    objects: createMemoryObjectStore(),
    cursorKey: new Uint8Array(32).fill(7),
    baseUrl: "https://container.takoserver.test/takoform/v1",
    auth: { authenticate: async () => owner, authorize: async () => true },
    autoExecute: false,
  });

  const digest = `sha256:${"a".repeat(64)}`;
  const created = await host.core.createResource(
    owner,
    {
      form: EDGE_FORM_URLS.Container,
      name: "api-container",
      spec: {
        image: `ghcr.io/takos-inc/demo@${digest}`,
        httpPort: 8080,
        healthPath: "/healthz",
        workloadRevision: "rev-1",
      },
    },
    { idempotencyKey: `create-container-${crypto.randomUUID()}` },
  );
  expect(await host.runNext()).toMatchObject({
    id: created.operation.id,
    status: "succeeded",
    effect: "complete",
  });
  const observed = await host.core.getResource(owner, created.operation.resourceUid, {
    refresh: true,
  });
  expect(observed.observed).toEqual({
    ready: true,
    servingGeneration: 1,
    imageDigest: digest,
  });

  // outboundInternet=true is cleanly rejected with no_effect.
  const denied = await host.core.createResource(
    owner,
    {
      form: EDGE_FORM_URLS.Container,
      name: "egress-container",
      spec: {
        image: `ghcr.io/takos-inc/demo@${digest}`,
        httpPort: 8080,
        healthPath: "/healthz",
        workloadRevision: "rev-1",
        outboundInternet: true,
      },
    },
    { idempotencyKey: `create-egress-${crypto.randomUUID()}` },
  );
  expect(await host.runNext()).toMatchObject({
    id: denied.operation.id,
    status: "failed",
    effect: "none",
    error: { code: "execution_failed" },
  });

  // Delete succeeds and cleans up the container runtime.
  const deleted = await host.core.deleteResource(owner, created.operation.resourceUid, {
    idempotencyKey: `delete-container-${crypto.randomUUID()}`,
    expectedGeneration: 1,
  });
  expect(await host.runNext()).toMatchObject({
    id: deleted.operation.id,
    status: "succeeded",
    effect: "complete",
  });
  expect(serving.size).toBe(0);
});
