import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HostKeys } from "../src/core/keys.ts";
import { Problem } from "../src/core/problem.ts";
import {
  createArtifactFetcher,
  EDGE_V2_ACTOR_NAMESPACE_FORM,
  EDGE_V2_CONTAINER_FORM,
  EDGE_V2_CRON_TRIGGER_FORM,
  EDGE_V2_CUSTOM_DOMAIN_FORM,
  EDGE_V2_EXPORT_EXTENSION,
  EDGE_V2_KV_NAMESPACE_FORM,
  EDGE_V2_OBJECT_BUCKET_FORM,
  EDGE_V2_QUEUE_CONSUMER_FORM,
  EDGE_V2_QUEUE_FORM,
  EDGE_V2_SQLITE_DATABASE_FORM,
  EDGE_V2_SQLITE_MIGRATION_FORM,
  EDGE_V2_WORKER_FORM,
  EdgeV2PortError,
  sha256Hex,
} from "../src/edge-v2/index.ts";
import { createSelfHostEdgeV2 } from "../src/edge-v2/selfhost/index.ts";
import { createApi } from "../src/http/api.ts";
import { get } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "takoserver-edge-v2-http-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Edge Forms 2.0.0 full Host + HTTP API integration (all 11 Forms + Exit Grace Export)", () => {
  test("creates acyclic 3-layer DAG of all 11 Forms, exports stateful data without PUT under read-only exit grace, and tears down cleanly", async () => {
    const dir = makeTempDir();
    const store = memoryStore();
    const domainReservations = memoryStore();
    const keys = await HostKeys.fromBytes(new Uint8Array(32).fill(7), new Uint8Array(32).fill(8));

    // Prepare mock artifact store for Worker code, Worker assets, and SQLiteMigration
    const blobs = new Map<string, Uint8Array>();
    const putArtifact = async (name: string, content: string) => {
      const bytes = new TextEncoder().encode(content);
      const sha = await sha256Hex(bytes);
      const url = `https://artifacts.cloudflare.net/obj/${sha}/${name}`;
      blobs.set(url, bytes);
      return { path: name, url, sha256: sha };
    };
    const makeManifest = async (
      files: Array<{ path: string; url: string; sha256: string }>,
      entrypoint?: string,
    ) => {
      const bytes = new TextEncoder().encode(
        JSON.stringify({ ...(entrypoint ? { entrypoint } : {}), files }),
      );
      const sha = await sha256Hex(bytes);
      const url = `https://artifacts.cloudflare.net/manifest/${sha}.json`;
      blobs.set(url, bytes);
      return { url, sha256: sha };
    };

    const workerJs = await putArtifact(
      "index.js",
      "export class ChatRoom {} export default { fetch() { return new Response('ok'); }, queue() {}, scheduled() {} };",
    );
    const workerManifest = await makeManifest([workerJs], "index.js");
    const indexHtml = await putArtifact("index.html", "<h1>App</h1>");
    const assetsManifest = await makeManifest([indexHtml]);
    const migSql = await putArtifact(
      "0001_users.sql",
      "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL); INSERT INTO users(name) VALUES ('alice');",
    );
    const migManifest = await makeManifest([migSql]);

    const artifacts = createArtifactFetcher({
      checkHost: async () => {},
      fetch: (async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const raw = blobs.get(url);
        if (!raw) return new Response("Not Found", { status: 404 });
        return new Response(new Uint8Array(raw), {
          status: 200,
          headers: { "Content-Length": String(raw.byteLength) },
        });
      }) as typeof fetch,
    });

    const edge = createSelfHostEdgeV2({
      rootDir: dir,
      artifacts,
      allowTestHandlers: true,
      containerRegistries: ["ghcr.io"],
      docker: {
        async run() {
          return { stdout: "ok\n", stderr: "", exitCode: 0 };
        },
      },
      containerHealthProbe: async () => true,
      verifyDns: () => true,
      verifyTls: () => true,
    });

    let allowWrite = true;
    const baseUrl = "https://host.selfhost.net/takoform";
    const api = createApi({
      baseUrl,
      store,
      domainReservations,
      keys,
      forms: edge.forms,
      capacity: 100,
      target: edge.target,
      extensions: edge.extensions,
      extraRoutes: (host) => edge.createExportRoutes(host, edge.exportPorts),
      authorize: function* () {
        yield* get("test", "noop");
        return { write: allowWrite, billing: false };
      },
      authenticate: async (request) => {
        const auth = request.headers.get("Authorization");
        if (auth === "Bearer org-a-token")
          return { organization: "org-a", actor: "owner-a", sessionId: null };
        if (auth === "Bearer org-b-token")
          return { organization: "org-b", actor: "owner-b", sessionId: null };
        throw new Problem(401, "unauthenticated");
      },
    });

    let idemSeq = 0;
    const call = async (
      method: string,
      path: string,
      opts?: { token?: string; body?: unknown; generation?: number },
    ) => {
      const headers: Record<string, string> = {};
      if (opts?.token !== undefined) headers.Authorization = `Bearer ${opts.token}`;
      if (method === "POST" || method === "PUT" || method === "DELETE") {
        idemSeq += 1;
        headers["Idempotency-Key"] = `edge-v2-e2e-key-${String(idemSeq).padStart(6, "0")}`;
      }
      if (opts?.generation !== undefined) headers["Expected-Generation"] = String(opts.generation);
      if (opts?.body !== undefined) headers["Content-Type"] = "application/json";
      return api.fetch(
        new Request(`${baseUrl}${path}`, {
          method,
          headers,
          body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
        }),
      );
    };

    const createAndDrain = async (
      name: string,
      form: string,
      spec: Record<string, unknown>,
      privateInputs?: Record<string, string>,
    ): Promise<string> => {
      const resp = await call("POST", "/resources", {
        token: "org-a-token",
        body: { form, name, spec, ...(privateInputs ? { privateInputs } : {}) },
      });
      expect(resp.status).toBe(202);
      const op = (await resp.json()) as { id: string; resourceUid: string };
      if (form === EDGE_V2_WORKER_FORM && spec.code) {
        edge.ports.worker.registerHandler(
          "org-a",
          op.resourceUid,
          async () => new Response("test runtime"),
        );
      }
      const settled = await api.host.dispatch("org-a", op.id, edge.target);
      expect(settled?.status).toBe("succeeded");
      return op.resourceUid;
    };

    try {
      const noRuntime = await call("POST", "/resources", {
        token: "org-a-token",
        body: {
          form: EDGE_V2_WORKER_FORM,
          name: "worker-without-runtime",
          spec: {
            compatibilityDate: "2026-12-22",
            code: { manifest: workerManifest },
          },
        },
      });
      expect(noRuntime.status).toBe(202);
      const noRuntimeOp = (await noRuntime.json()) as { id: string; resourceUid: string };
      const noRuntimeResult = await api.host.dispatch("org-a", noRuntimeOp.id, edge.target);
      expect(noRuntimeResult).toMatchObject({
        status: "failed",
        error: { code: "target_unavailable" },
      });
      expect(edge.ports.worker.inspect("org-a", noRuntimeOp.resourceUid)).toBeNull();
      const noRuntimeReadback = await call("GET", `/operations/${noRuntimeOp.id}`, {
        token: "org-a-token",
      });
      expect(noRuntimeReadback.status).toBe(200);
      expect(await noRuntimeReadback.json()).toMatchObject({
        status: "failed",
        error: { code: "target_unavailable" },
      });
      const cleanupNoRuntime = await call("DELETE", `/resources/${noRuntimeOp.resourceUid}`, {
        token: "org-a-token",
        generation: 1,
      });
      expect(cleanupNoRuntime.status).toBe(202);
      const cleanupNoRuntimeOp = (await cleanupNoRuntime.json()) as { id: string };
      expect((await api.host.dispatch("org-a", cleanupNoRuntimeOp.id, edge.target))?.status).toBe(
        "succeeded",
      );

      // 1. Discovery & catalog list all 11 Edge Forms 2.0.0 + export extension
      const discResp = await api.fetch(
        new Request("https://host.selfhost.net/.well-known/takoform"),
      );
      expect(discResp.status).toBe(200);
      const disc = (await discResp.json()) as { extensions: Record<string, unknown> };
      expect(Object.hasOwn(disc.extensions, EDGE_V2_EXPORT_EXTENSION)).toBe(true);

      const formsResp = await call("GET", "/forms");
      expect(formsResp.status).toBe(200);
      const formsPage = (await formsResp.json()) as { items: Array<{ form: string }> };
      expect(formsPage.items).toHaveLength(11);

      // 2. Layer 0 (leaf stateful & container resources — including acyclic ActorNamespace!)
      const dbUid = await createAndDrain("main-db", EDGE_V2_SQLITE_DATABASE_FORM, {
        locationHint: "wnam",
      });
      const kvUid = await createAndDrain("cache-kv", EDGE_V2_KV_NAMESPACE_FORM, {});
      const bktUid = await createAndDrain("media-bkt", EDGE_V2_OBJECT_BUCKET_FORM, {});
      const queueUid = await createAndDrain("jobs-q", EDGE_V2_QUEUE_FORM, {
        messageRetentionSeconds: 3600,
      });
      const dlqUid = await createAndDrain("jobs-dlq", EDGE_V2_QUEUE_FORM, {});
      const actorUid = await createAndDrain("chat-actor", EDGE_V2_ACTOR_NAMESPACE_FORM, {
        className: "ChatRoom",
      });
      const containerUid = await createAndDrain(
        "helper-cnt",
        EDGE_V2_CONTAINER_FORM,
        {
          image: `ghcr.io/takos/helper:v1@sha256:${"c".repeat(64)}`,
          exposure: "public",
          port: 8080,
          cpu: 0.5,
          memoryMb: 256,
          healthCheck: { path: "/health" },
          egress: "none",
          requiredSecrets: ["CNT_TOKEN"],
        },
        { CNT_TOKEN: "cnt-secret" },
      );

      // 3. Layer 1: single Worker binding ALL Layer-0 resources (including actors & services!)
      const workerUid = await createAndDrain(
        "app-worker",
        EDGE_V2_WORKER_FORM,
        {
          compatibilityDate: "2026-12-22",
          compatibilityFlags: ["nodejs_compat"],
          code: { manifest: workerManifest },
          assets: {
            manifest: assetsManifest,
            binding: "ASSETS",
            htmlHandling: "auto-trailing-slash",
            notFoundHandling: "single-page-application",
          },
          vars: { ENV: "staging" },
          requiredSecrets: ["APP_SECRET"],
          bindings: {
            sqlite: { DB: { resourceUid: dbUid } },
            kv: { KV: { resourceUid: kvUid } },
            buckets: { MEDIA: { resourceUid: bktUid } },
            queues: { JOBS: { resourceUid: queueUid } },
            actors: { ROOM: { resourceUid: actorUid } },
            services: { HELPER: { resourceUid: containerUid } },
          },
        },
        { APP_SECRET: "worker-secret" },
      );

      // Verify Worker output carries hostname + url, and bindings.services is wired!
      const workerGet = await call("GET", `/resources/${workerUid}`, { token: "org-a-token" });
      expect(workerGet.status).toBe(200);
      const workerDoc = (await workerGet.json()) as {
        output: { url?: string; hostname?: string };
      };
      expect(typeof workerDoc.output.hostname).toBe("string");
      expect(workerDoc.output.url).toBe(`https://${workerDoc.output.hostname}`);

      let sawServiceFetcher = false;
      edge.ports.worker.registerHandler("org-a", workerUid, async (_req, env) => {
        const helper = env.HELPER as { fetch?: unknown } | undefined;
        sawServiceFetcher = typeof helper?.fetch === "function";
        return new Response("wired");
      });
      const svcResp = await edge.ports.worker.handleRequest(
        "org-a",
        workerUid,
        new Request("https://app.example.net/api/ping"),
      );
      expect(svcResp.status).toBe(200);
      expect(sawServiceFetcher).toBe(true);

      // 4. Layer 2: SQLiteMigration, CustomDomain, QueueConsumer, CronTrigger
      const migUid = await createAndDrain("db-mig", EDGE_V2_SQLITE_MIGRATION_FORM, {
        database: { resourceUid: dbUid },
        manifest: migManifest,
      });
      const domainUid = await createAndDrain("app-domain", EDGE_V2_CUSTOM_DOMAIN_FORM, {
        hostname: "app.example.net",
        target: { resourceUid: workerUid },
        tlsMinVersion: "1.3",
      });
      const consumerUid = await createAndDrain("jobs-consumer", EDGE_V2_QUEUE_CONSUMER_FORM, {
        queue: { resourceUid: queueUid },
        worker: { resourceUid: workerUid },
        deadLetterQueue: { resourceUid: dlqUid },
      });
      const cronUid = await createAndDrain("nightly-cron", EDGE_V2_CRON_TRIGGER_FORM, {
        worker: { resourceUid: workerUid },
        cron: "0 2 * * *",
      });

      // Cross-org reference to org-a's worker fails 422 reference-not-found!
      const crossRefDom = await call("POST", "/resources", {
        token: "org-b-token",
        body: {
          form: EDGE_V2_CUSTOM_DOMAIN_FORM,
          name: "hijack-domain",
          spec: { hostname: "APP.EXAMPLE.NET", target: { resourceUid: workerUid } },
        },
      });
      expect(crossRefDom.status).toBe(422);

      // Same-org and cross-org CustomDomain/2.0.0 hostname collision fails 409 name-conflict (T-DOM-03)!
      const sameOrgConflict = await call("POST", "/resources", {
        token: "org-a-token",
        body: {
          form: EDGE_V2_CUSTOM_DOMAIN_FORM,
          name: "duplicate-domain",
          spec: { hostname: "APP.EXAMPLE.NET", target: { resourceUid: workerUid } },
        },
      });
      expect(sameOrgConflict.status).toBe(409);
      expect(((await sameOrgConflict.json()) as { type?: string }).type).toBe(
        "https://takoform.com/v1/problems/name-conflict",
      );

      const orgBWorkerResp = await call("POST", "/resources", {
        token: "org-b-token",
        body: {
          form: EDGE_V2_WORKER_FORM,
          name: "org-b-worker",
          spec: {
            compatibilityDate: "2026-12-22",
            code: { manifest: workerManifest },
          },
        },
      });
      expect(orgBWorkerResp.status).toBe(202);
      const orgBWorkerOp = (await orgBWorkerResp.json()) as { id: string; resourceUid: string };
      edge.ports.worker.registerHandler(
        "org-b",
        orgBWorkerOp.resourceUid,
        async () => new Response("test runtime"),
      );
      expect((await api.host.dispatch("org-b", orgBWorkerOp.id, edge.target))?.status).toBe(
        "succeeded",
      );
      const crossOrgConflict = await call("POST", "/resources", {
        token: "org-b-token",
        body: {
          form: EDGE_V2_CUSTOM_DOMAIN_FORM,
          name: "hijack-domain-2",
          spec: {
            hostname: "APP.EXAMPLE.NET",
            target: { resourceUid: orgBWorkerOp.resourceUid },
          },
        },
      });
      expect(crossOrgConflict.status).toBe(409);
      expect(((await crossOrgConflict.json()) as { type?: string }).type).toBe(
        "https://takoform.com/v1/problems/name-conflict",
      );

      // 5. Dependency protection: deleting ActorNamespace while referenced by Worker fails 409!
      const delActorEarly = await call("DELETE", `/resources/${actorUid}`, {
        token: "org-a-token",
        generation: 1,
      });
      expect(delActorEarly.status).toBe(409);

      // 6. Seed runtime data into KV, ObjectBucket, and ActorNamespace (SQLite already populated by SQLiteMigration!)
      await edge.ports.kv.binding("org-a", kvUid).put("k1", "v1", { metadata: { m: 1 } });
      await edge.ports.kv.binding("org-a", kvUid).put("k2", "v2");
      await edge.ports.bucket.binding("org-a", bktUid).put("docs/readme.txt", "hello-export", {
        httpMetadata: { contentType: "text/plain", cacheControl: "public, max-age=3600" },
      });
      const actorStub = edge.ports.actor.namespace("org-a", actorUid).getByName("room-1");
      await actorStub.state().storage.put("members", ["alice"]);
      actorStub
        .state()
        .storage.sql.exec("CREATE TABLE chat (msg TEXT); INSERT INTO chat VALUES ('hi');");

      // 7. ENTER WRITE-RESTRICTED EXIT GRACE (write: false) -> PUT is forbidden (403),
      //    but GET {root}/ext/edge-v2/export/{uid} MUST SUCCEED for all 4 stateful Forms!
      allowWrite = false;
      const blockedPut = await call("PUT", `/resources/${queueUid}`, {
        token: "org-a-token",
        generation: 1,
        body: { spec: { messageRetentionSeconds: 7200 } },
      });
      expect(blockedPut.status).toBe(403);

      // Unauthenticated -> 401; Cross-org -> 404; Malformed cursor -> 400 (never 500!)
      expect((await call("GET", `/ext/edge-v2/export/${dbUid}`)).status).toBe(401);
      expect(
        (await call("GET", `/ext/edge-v2/export/${dbUid}`, { token: "org-b-token" })).status,
      ).toBe(404);
      expect(
        (await call("GET", `/ext/edge-v2/export/${kvUid}?cursor=!!!`, { token: "org-a-token" }))
          .status,
      ).toBe(400);
      expect(
        (await call("GET", `/ext/edge-v2/export/${bktUid}?cursor=a`, { token: "org-a-token" }))
          .status,
      ).toBe(400);

      // Reject ?key= or ?actorId= combined with ?cursor= or ?limit= (400 invalid-request)
      for (const badExportPath of [
        `/ext/edge-v2/export/${bktUid}?key=docs/readme.txt&cursor=abc`,
        `/ext/edge-v2/export/${bktUid}?key=docs/readme.txt&limit=10`,
        `/ext/edge-v2/export/${actorUid}?actorId=${actorStub.id.toString()}&cursor=abc`,
        `/ext/edge-v2/export/${actorUid}?actorId=${actorStub.id.toString()}&limit=10`,
      ]) {
        const badRes = await call("GET", badExportPath, { token: "org-a-token" });
        expect(badRes.status).toBe(400);
        expect(badRes.headers.get("Cache-Control")).toBe("no-store");
        const badBody = (await badRes.json()) as { type?: string };
        expect(badBody.type).toBe("https://takoform.com/v1/problems/invalid-request");
      }

      // SQLiteDatabase export -> valid SQLite 3 database containing migrated 'alice' row!
      const dbExport = await call("GET", `/ext/edge-v2/export/${dbUid}`, { token: "org-a-token" });
      expect(dbExport.status).toBe(200);
      expect(dbExport.headers.get("Content-Type")).toBe("application/vnd.sqlite3");
      expect(dbExport.headers.get("Cache-Control")).toBe("no-store");
      const dbBytes = new Uint8Array(await dbExport.arrayBuffer());
      const tmpSql = join(dir, "http-exported.sqlite");
      writeFileSync(tmpSql, dbBytes);
      const checkDb = new DatabaseSync(tmpSql, { readOnly: true });
      expect(checkDb.prepare("SELECT name FROM users").all()).toEqual([{ name: "alice" }]);
      checkDb.close();

      // KVNamespace export -> NDJSON with X-Next-Cursor pagination
      const kvExp1 = await call("GET", `/ext/edge-v2/export/${kvUid}?limit=1`, {
        token: "org-a-token",
      });
      expect(kvExp1.status).toBe(200);
      expect(kvExp1.headers.get("Content-Type")).toContain("application/x-ndjson");
      expect(kvExp1.headers.get("Cache-Control")).toBe("no-store");
      const kvCursor = kvExp1.headers.get("X-Next-Cursor");
      expect(kvCursor).toBeTruthy();
      const kvLine1 = JSON.parse((await kvExp1.text()).trim()) as {
        key: string;
        valueBase64: string;
      };
      expect(kvLine1.key).toBe("k1");
      expect(Buffer.from(kvLine1.valueBase64, "base64").toString("utf8")).toBe("v1");
      const kvExp2 = await call(
        "GET",
        `/ext/edge-v2/export/${kvUid}?limit=10&cursor=${encodeURIComponent(kvCursor!)}`,
        { token: "org-a-token" },
      );
      expect(kvExp2.status).toBe(200);
      expect(kvExp2.headers.get("X-Next-Cursor")).toBeNull();
      expect(JSON.parse((await kvExp2.text()).trim()).key).toBe("k2");

      // ObjectBucket export -> JSON index + raw object byte stream
      const bktIdx = await call("GET", `/ext/edge-v2/export/${bktUid}`, { token: "org-a-token" });
      expect(bktIdx.status).toBe(200);
      expect(bktIdx.headers.get("Cache-Control")).toBe("no-store");
      const bktJson = (await bktIdx.json()) as {
        objects: Array<{ key: string }>;
        nextCursor: string | null;
      };
      expect(bktJson.objects.map((o) => o.key)).toEqual(["docs/readme.txt"]);
      const bktObj = await call(
        "GET",
        `/ext/edge-v2/export/${bktUid}?key=${encodeURIComponent("docs/readme.txt")}`,
        { token: "org-a-token" },
      );
      expect(bktObj.status).toBe(200);
      expect(bktObj.headers.get("Content-Type")).toBe("text/plain");
      expect(bktObj.headers.get("Cache-Control")).toBe("no-store");
      expect(bktObj.headers.get("ETag")).toBeTruthy();
      expect(await bktObj.text()).toBe("hello-export");

      // ActorNamespace export -> hex actorId index + .sqlite stream
      const actIdx = await call("GET", `/ext/edge-v2/export/${actorUid}`, { token: "org-a-token" });
      expect(actIdx.status).toBe(200);
      expect(actIdx.headers.get("Cache-Control")).toBe("no-store");
      const actJson = (await actIdx.json()) as { actors: Array<{ actorId: string }> };
      expect(actJson.actors).toEqual([{ actorId: actorStub.id.toString() }]);
      const actSnap = await call(
        "GET",
        `/ext/edge-v2/export/${actorUid}?actorId=${actorStub.id.toString()}`,
        { token: "org-a-token" },
      );
      expect(actSnap.status).toBe(200);
      expect(actSnap.headers.get("Content-Type")).toBe("application/vnd.sqlite3");
      expect(actSnap.headers.get("Cache-Control")).toBe("no-store");
      const actBytes = new Uint8Array(await actSnap.arrayBuffer());
      expect(new TextDecoder().decode(actBytes.subarray(0, 15))).toBe("SQLite format 3");

      // 8. Restore write permission & cleanly tear down all 11 Forms in reverse DAG order!
      allowWrite = true;
      for (const uid of [
        cronUid,
        consumerUid,
        domainUid,
        migUid,
        workerUid,
        containerUid,
        actorUid,
        dlqUid,
        queueUid,
        bktUid,
        kvUid,
        dbUid,
      ]) {
        const del = await call("DELETE", `/resources/${uid}`, {
          token: "org-a-token",
          generation: 1,
        });
        expect(del.status).toBe(202);
        const op = (await del.json()) as { id: string };
        const settled = await api.host.dispatch("org-a", op.id, edge.target);
        expect(settled?.status).toBe("succeeded");
      }

      const remaining = await call("GET", "/resources", { token: "org-a-token" });
      expect(((await remaining.json()) as { items: unknown[] }).items).toHaveLength(0);
    } finally {
      edge.close();
    }
  });

  test("maps transient EdgeV2PortError export failures to RFC 9457 503 with Cache-Control: no-store without leaking details", async () => {
    const dir = makeTempDir();
    const store = memoryStore();
    const domainReservations = memoryStore();
    const keys = await HostKeys.fromBytes(new Uint8Array(32).fill(9), new Uint8Array(32).fill(10));
    const edge = createSelfHostEdgeV2({ rootDir: dir });

    let sqliteError: Error = new EdgeV2PortError(
      "target_unavailable",
      "Cloudflare DO Export API client is required for binary .sqlite export",
    );
    let kvError: Error = new EdgeV2PortError("target_unavailable", "CF KV list export failed");
    let bucketIndexError: Error = new EdgeV2PortError("backend_unavailable", "R2 list unavailable");
    let bucketObjectError: Error = new EdgeV2PortError("target_unavailable", "R2 get unavailable");
    let actorIndexError: Error = new EdgeV2PortError("target_unavailable", "DO list unavailable");
    let actorStateError: Error = new EdgeV2PortError("target_unavailable", "DO export unavailable");

    const baseUrl = "https://host.selfhost.net/takoform";
    const api = createApi({
      baseUrl,
      store,
      domainReservations,
      keys,
      forms: edge.forms,
      capacity: 100,
      target: edge.target,
      extensions: edge.extensions,
      extraRoutes: (host) =>
        edge.createExportRoutes(host, {
          sqlite: {
            async exportSnapshot() {
              throw sqliteError;
            },
          },
          kv: {
            async exportPage() {
              throw kvError;
            },
          },
          bucket: {
            async exportIndex() {
              throw bucketIndexError;
            },
            async exportObject() {
              throw bucketObjectError;
            },
          },
          actor: {
            async exportIndex() {
              throw actorIndexError;
            },
            async exportActor() {
              throw actorStateError;
            },
          },
        }),
      authorize: function* () {
        yield* get("test", "noop");
        return { write: true, billing: false };
      },
      authenticate: async (request) => {
        if (request.headers.get("Authorization") === "Bearer org-a-token") {
          return { organization: "org-a", actor: "owner-a", sessionId: null };
        }
        throw new Problem(401, "unauthenticated");
      },
    });

    let seq = 0;
    const createConfirmed = async (name: string, form: string, spec: Record<string, unknown>) => {
      seq += 1;
      const resp = await api.fetch(
        new Request(`${baseUrl}/resources`, {
          method: "POST",
          headers: {
            Authorization: "Bearer org-a-token",
            "Content-Type": "application/json",
            "Idempotency-Key": `export-503-test-key-${String(seq).padStart(6, "0")}`,
          },
          body: JSON.stringify({ form, name, spec }),
        }),
      );
      expect(resp.status).toBe(202);
      const op = (await resp.json()) as { id: string; resourceUid: string };
      expect((await api.host.dispatch("org-a", op.id, edge.target))?.status).toBe("succeeded");
      return op.resourceUid;
    };

    const expectProblem = async (
      path: string,
      expectedStatus: number,
      expectedType: string,
      expectedTitle: string,
    ) => {
      const res = await api.fetch(
        new Request(`${baseUrl}${path}`, {
          method: "GET",
          headers: { Authorization: "Bearer org-a-token" },
        }),
      );
      expect(res.status).toBe(expectedStatus);
      expect(res.headers.get("Content-Type")).toBe("application/problem+json");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toEqual({
        type: expectedType,
        title: expectedTitle,
        status: expectedStatus,
      });
    };

    try {
      const dbUid = await createConfirmed("err-db", EDGE_V2_SQLITE_DATABASE_FORM, {});
      const kvUid = await createConfirmed("err-kv", EDGE_V2_KV_NAMESPACE_FORM, {});
      const bktUid = await createConfirmed("err-bkt", EDGE_V2_OBJECT_BUCKET_FORM, {});
      const actUid = await createConfirmed("err-act", EDGE_V2_ACTOR_NAMESPACE_FORM, {
        className: "Room",
      });
      const hexActorId = "a".repeat(64);

      const unavailableType = "https://takoform.com/v1/problems/temporarily-unavailable";
      await expectProblem(
        `/ext/edge-v2/export/${dbUid}`,
        503,
        unavailableType,
        "Temporarily unavailable",
      );
      await expectProblem(
        `/ext/edge-v2/export/${kvUid}`,
        503,
        unavailableType,
        "Temporarily unavailable",
      );
      await expectProblem(
        `/ext/edge-v2/export/${bktUid}`,
        503,
        unavailableType,
        "Temporarily unavailable",
      );
      await expectProblem(
        `/ext/edge-v2/export/${bktUid}?key=hello.txt`,
        503,
        unavailableType,
        "Temporarily unavailable",
      );
      await expectProblem(
        `/ext/edge-v2/export/${actUid}`,
        503,
        unavailableType,
        "Temporarily unavailable",
      );
      await expectProblem(
        `/ext/edge-v2/export/${actUid}?actorId=${hexActorId}`,
        503,
        unavailableType,
        "Temporarily unavailable",
      );

      // database_busy -> 503 temporarily-unavailable
      sqliteError = new EdgeV2PortError("database_busy", "SQLITE_BUSY during snapshot");
      await expectProblem(
        `/ext/edge-v2/export/${dbUid}`,
        503,
        unavailableType,
        "Temporarily unavailable",
      );

      // dependency_conflict -> 409 dependency-conflict
      sqliteError = new EdgeV2PortError("dependency_conflict", "Target database is being replaced");
      await expectProblem(
        `/ext/edge-v2/export/${dbUid}`,
        409,
        "https://takoform.com/v1/problems/dependency-conflict",
        "Dependency prevents action",
      );

      // Unexpected EdgeV2PortError remains 500 Internal server error with no internal detail leak
      sqliteError = new EdgeV2PortError("execution_failed", "sensitive internal stack detail");
      await expectProblem(
        `/ext/edge-v2/export/${dbUid}`,
        500,
        "about:blank",
        "Internal server error",
      );

      // Suppress unused-var lint if needed by re-verifying cursor TypeError still maps to 400
      kvError = new TypeError("Invalid export cursor");
      await expectProblem(
        `/ext/edge-v2/export/${kvUid}?cursor=abc`,
        400,
        "https://takoform.com/v1/problems/invalid-request",
        "Invalid request",
      );
      bucketIndexError = new TypeError("Invalid cursor encoding");
      await expectProblem(
        `/ext/edge-v2/export/${bktUid}?cursor=abc`,
        400,
        "https://takoform.com/v1/problems/invalid-request",
        "Invalid request",
      );
      actorIndexError = new TypeError("Malformed cursor");
      await expectProblem(
        `/ext/edge-v2/export/${actUid}?cursor=abc`,
        400,
        "https://takoform.com/v1/problems/invalid-request",
        "Invalid request",
      );
      // Ensure object/actor state non-cursor TypeErrors are NOT misclassified as 400
      bucketObjectError = new TypeError("Unexpected cursor property read");
      await expectProblem(
        `/ext/edge-v2/export/${bktUid}?key=hello.txt`,
        500,
        "about:blank",
        "Internal server error",
      );
      actorStateError = new TypeError("Unexpected cursor property read");
      await expectProblem(
        `/ext/edge-v2/export/${actUid}?actorId=${hexActorId}`,
        500,
        "about:blank",
        "Internal server error",
      );
    } finally {
      edge.close();
    }
  });
});
