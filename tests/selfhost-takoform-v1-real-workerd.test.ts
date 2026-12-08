import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { base64UrlEncode } from "../src/json.ts";
import { migrateSqlite } from "../src/migrate-sqlite.ts";
import { createMemoryObjectStore } from "../src/objects-mem.ts";
import type { JsonObject } from "../src/ports.ts";
import { createSelfhostActorExecutionHost } from "../src/selfhost-actor-execution-host.ts";
import {
  SELFHOST_SOCKET_ROOT_NAME,
  SELFHOST_WORKFLOW_DATA_ROOT_MAX_BYTES,
} from "../src/selfhost-socket-layout.ts";
import {
  applySelfhostTakoformV1Schemas,
  createSelfhostTakoformV1Composition,
  createSelfhostTakoformV1LocalStores,
  parseSelfhostTakoformV1RuntimeConfig,
} from "../src/selfhost-takoform-v1-composition.ts";
import {
  composeSelfhostV1WorkerBackends,
  createSelfhostV1ActorGraphAuthority,
  deriveSelfhostV1WorkerEndpointHostname,
  type SelfhostV1WorkerComposition,
  type SelfhostV1WorkerEndpointPorts,
} from "../src/selfhost-v1-worker-composition.ts";
import { createSelfhostV2ConfiguredInputSealer } from "../src/selfhost-v2-configured-input-sealer.ts";
import { createSelfhostV2WorkerEndpointFrontend } from "../src/selfhost-v2-worker-endpoint-frontend.ts";
import { createSqliteSql } from "../src/sql-sqlite.ts";
import { EDGE_FORM_URLS as forms } from "../src/takoform-v1/edge-catalog.ts";
import { createTakoformV1Host } from "../src/takoform-v1/host.ts";
import type { Operation, Resource } from "../src/takoform-v1/types.ts";
import { selectClosedGraphWorkerd } from "../src/workerd-artifact.ts";
import { nativeEvidenceBinary } from "./helpers/native-evidence.ts";
import { mkdtempForSockets } from "./helpers/socket-temp-root.ts";

const workerd = nativeEvidenceBinary("workerd-artifact");
const guard = nativeEvidenceBinary(
  "workerd-artifact",
  "TAKOSERVER_WORKFLOW_EXECUTION_GUARD_BINARY",
);

const OWNER = { principal: "org:e2e-v1-tenant", label: null };
const SPACE = "e2e-v1-tenant";
const TARGET_KEY = "selfhost-v1-real-workerd-e2e";
const ENDPOINT_SUFFIX = "v1.workers.native.test";
const PUBLIC_ORIGIN = "https://host.v1.native.test";
const CURSOR_KEY = new Uint8Array(32).fill(0x21);
const PRIVATE_INPUTS_KEY = new Uint8Array(32).fill(0x33);

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function unusedPort(excluded: Set<number>): Promise<number> {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(null, { status: 503 }),
    });
    const port = Number(server.port);
    await server.stop(true);
    if (Number.isSafeInteger(port) && port > 0 && !excluded.has(port)) {
      excluded.add(port);
      return port;
    }
  }
  throw new Error("Could not allocate unused loopback port");
}

async function createTestSealer() {
  const raw = new Uint8Array(32);
  raw.set(randomBytes(32));
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  return createSelfhostV2ConfiguredInputSealer({
    current: { keyId: "v1-e2e-key-1", key },
  });
}

async function runOpToTerminal(
  host: ReturnType<typeof createTakoformV1Host>,
  op: Operation,
): Promise<Operation> {
  for (let step = 0; step < 80; step += 1) {
    await host.drain(20);
    const current = await host.core.getOperation(OWNER, op.id);
    if (current.status === "succeeded" || current.status === "failed") {
      return current;
    }
    await Bun.sleep(25);
  }
  throw new Error(`Operation ${op.id} did not settle`);
}

async function createResource(
  host: ReturnType<typeof createTakoformV1Host>,
  form: string,
  name: string,
  spec: JsonObject,
  privateInputs?: Readonly<Record<string, string>>,
): Promise<{ readonly op: Operation; readonly resource: Resource }> {
  const created = await host.core.createResource(
    OWNER,
    { form, name, spec, ...(privateInputs ? { privateInputs } : {}) },
    { idempotencyKey: crypto.randomUUID() },
  );
  const op = await runOpToTerminal(host, created.operation);
  const resource = await host.core.getResource(OWNER, created.operation.resourceUid);
  return { op, resource };
}

async function deleteResource(
  host: ReturnType<typeof createTakoformV1Host>,
  resource: Resource,
): Promise<Operation> {
  const latest = await host.core.getResource(OWNER, resource.uid);
  const deleted = await host.core.deleteResource(OWNER, latest.uid, {
    idempotencyKey: crypto.randomUUID(),
    expectedGeneration: latest.generation,
  });
  return await runOpToTerminal(host, deleted.operation);
}

test.skipIf(workerd === undefined || guard === undefined)(
  "real closed-graph workerd executes full self-host Takoform v1 Worker stack (all bindings, sealed privateInputs, assets, Queue, Cron, Actor, Workflow, reverse destroy)",
  async () => {
    const root = await mkdtempForSockets("tfv1-wd-", SELFHOST_WORKFLOW_DATA_ROOT_MAX_BYTES);
    await chmod(root, 0o700);
    const db = new Database(join(root, "control.sqlite"));
    db.exec("PRAGMA foreign_keys = ON");
    let workers: SelfhostV1WorkerComposition | undefined;
    let actorHost: ReturnType<typeof createSelfhostActorExecutionHost> | undefined;
    let primaryError: unknown;
    const cleanupErrors: unknown[] = [];
    try {
      const selected = await selectClosedGraphWorkerd({
        binary: workerd,
        privateRoot: join(root, "wbin"),
      });
      if (!selected.binary) throw new Error(selected.diagnostic ?? "pinned workerd unavailable");

      migrateSqlite(db);
      const sql = createSqliteSql(db);
      await applySelfhostTakoformV1Schemas(sql);

      const objects = createMemoryObjectStore();
      const clock = () => new Date();

      const workerModuleBytes = new TextEncoder().encode(`
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class RoomActor {
  constructor(context, env) {
    this.context = context;
    this.env = env;
  }
  async fetch(request) {
    const pathname = new URL(request.url).pathname;
    return new Response(
      JSON.stringify({
        actor: "room-live",
        path: pathname,
        mode: this.env.APP_MODE,
        secretMatched: this.env.API_KEY === "v1-real-workerd-secret",
      }),
      { headers: { "content-type": "application/json" } },
    );
  }
  alarm() {}
  socketMessage() {}
  socketClose() {}
  socketError() {}
}

export class OrderWorkflow {
  constructor(env) {
    this.env = env;
  }
  async run(event, step) {
    const first = await step.do("compute-order", () => ({
      orderId: event.params.orderId,
      mode: this.env.APP_MODE,
      secretMatched: this.env.API_KEY === "v1-real-workerd-secret",
    }));
    const replayed = await step.do("compute-order", null);
    return { first, replayed, instanceId: event.instanceId };
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/secret") {
      return Response.json({
        mode: env.APP_MODE,
        apiKey: env.API_KEY,
      });
    }
    if (path === "/kv") {
      await env.KV.put("v1-key", "v1-kv-value");
      const raw = await env.KV.get("v1-key");
      return Response.json({ value: raw === null ? null : decoder.decode(raw) });
    }
    if (path === "/bucket") {
      const payload = encoder.encode("v1-bucket-payload");
      await env.BUCKET.put("hello.txt", payload.buffer, {
        contentLength: payload.byteLength,
        contentType: "text/plain",
      });
      const got = await env.BUCKET.get("hello.txt", {});
      return Response.json({
        value: got === null ? null : await new Response(got.body).text(),
      });
    }
    if (path === "/sqlite") {
      await env.DB.execute("INSERT INTO kv_log (label, detail) VALUES (?, ?)", [
        "http",
        "from-workerd",
      ]);
      const rows = await env.DB.query("SELECT label, detail FROM kv_log ORDER BY id ASC");
      return Response.json({ rows: rows.rows });
    }
    if (path === "/queue-send") {
      const id = await env.JOBS.send("v1-queue-job-1");
      return Response.json({ id });
    }
    if (path === "/queue-receipts") {
      const rows = await env.DB.query("SELECT body FROM queue_receipts ORDER BY id ASC");
      return Response.json({ rows: rows.rows });
    }
    if (path === "/cron-receipts") {
      const rows = await env.DB.query("SELECT cron, scheduled_time FROM cron_receipts ORDER BY id ASC");
      return Response.json({ rows: rows.rows });
    }
    if (path === "/actor") {
      const id = env.ROOMS.idFromName("lobby");
      return await env.ROOMS.get(id).fetch(new Request("https://actor.internal/ping"));
    }
    if (path === "/workflow-create") {
      const created = await env.ORDERS.create({
        id: "order-001",
        params: { orderId: "ORD-99" },
      });
      const status = await created.status();
      return Response.json({ id: created.id, status: status.status });
    }
    if (path === "/workflow-status") {
      const handle = await env.ORDERS.get("order-001");
      const status = await handle.status();
      return Response.json({ id: handle.id, ...status });
    }
    return new Response("not-found", { status: 404 });
  },
  async queue(batch, env) {
    for (const message of batch.messages) {
      const body = decoder.decode(message.body);
      await env.DB.execute("INSERT INTO queue_receipts (body) VALUES (?)", [body]);
    }
    await batch.acknowledgeAll();
  },
  async scheduled(controller, env) {
    await env.DB.execute("INSERT INTO cron_receipts (cron, scheduled_time) VALUES (?, ?)", [
      controller.cron,
      controller.scheduledTime,
    ]);
  },
};
`);
      const workerModuleUrl = "https://artifacts.example.test/v1-real-worker/index.mjs";
      const workerManifestBytes = new TextEncoder().encode(
        JSON.stringify({
          entrypoint: "index.mjs",
          files: [
            {
              path: "index.mjs",
              url: workerModuleUrl,
              sha256: sha256Hex(workerModuleBytes),
              mediaType: "application/javascript+module",
            },
          ],
        }),
      );
      const workerManifestUrl = "https://artifacts.example.test/v1-real-worker/manifest.json";

      const assetFileBytes = new TextEncoder().encode("hello-static-asset-v1");
      const assetFileUrl = "https://artifacts.example.test/v1-real-assets/asset.txt";
      const assetManifestBytes = new TextEncoder().encode(
        JSON.stringify({
          files: [
            {
              path: "asset.txt",
              url: assetFileUrl,
              sha256: sha256Hex(assetFileBytes),
              mediaType: "text/plain",
            },
          ],
        }),
      );
      const assetManifestUrl = "https://artifacts.example.test/v1-real-assets/manifest.json";

      const migrationSqlBytes = new TextEncoder().encode(
        [
          "CREATE TABLE kv_log (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL, detail TEXT NOT NULL);",
          "CREATE TABLE queue_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL);",
          "CREATE TABLE cron_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, cron TEXT NOT NULL, scheduled_time INTEGER NOT NULL);",
        ].join("\n"),
      );
      const migrationSqlUrl = "https://artifacts.example.test/v1-real-migrations/0001_init.sql";
      const migrationManifestBytes = new TextEncoder().encode(
        JSON.stringify({
          files: [
            {
              path: "0001_init.sql",
              url: migrationSqlUrl,
              sha256: sha256Hex(migrationSqlBytes),
              mediaType: "application/sql",
            },
          ],
        }),
      );
      const migrationManifestUrl =
        "https://artifacts.example.test/v1-real-migrations/manifest.json";

      await objects.put("held/worker/manifest.json", workerManifestBytes);
      await objects.put("held/worker/index.mjs", workerModuleBytes);
      await objects.put("held/assets/manifest.json", assetManifestBytes);
      await objects.put("held/assets/asset.txt", assetFileBytes);
      await objects.put("held/migrations/manifest.json", migrationManifestBytes);
      await objects.put("held/migrations/0001_init.sql", migrationSqlBytes);

      const grants = [{ principal: OWNER.principal, space: SPACE }];
      const runtimeConfig = parseSelfhostTakoformV1RuntimeConfig({
        TAKOSERVER_V1_TARGET_KEY: TARGET_KEY,
        TAKOSERVER_V1_HELD_ARTIFACTS: JSON.stringify([
          {
            url: workerManifestUrl,
            sha256: sha256Hex(workerManifestBytes),
            objectKey: "held/worker/manifest.json",
            grants,
          },
          {
            url: workerModuleUrl,
            sha256: sha256Hex(workerModuleBytes),
            objectKey: "held/worker/index.mjs",
            grants,
          },
          {
            url: assetManifestUrl,
            sha256: sha256Hex(assetManifestBytes),
            objectKey: "held/assets/manifest.json",
            grants,
          },
          {
            url: assetFileUrl,
            sha256: sha256Hex(assetFileBytes),
            objectKey: "held/assets/asset.txt",
            grants,
          },
          {
            url: migrationManifestUrl,
            sha256: sha256Hex(migrationManifestBytes),
            objectKey: "held/migrations/manifest.json",
            grants,
          },
          {
            url: migrationSqlUrl,
            sha256: sha256Hex(migrationSqlBytes),
            objectKey: "held/migrations/0001_init.sql",
            grants,
          },
        ]),
      });

      const localStores = createSelfhostTakoformV1LocalStores({
        sql,
        objects,
        clock,
        dataRoot: root,
        runtimeConfig,
      });
      if (!localStores.kvStore || !localStores.bucketStore || !localStores.rawSqliteStore) {
        throw new Error("v1 local stores did not initialize");
      }

      const usedPorts = new Set<number>();
      const kvPort = await unusedPort(usedPorts);
      const bucketPort = await unusedPort(usedPorts);
      const sqlitePort = await unusedPort(usedPorts);
      const queuePort = await unusedPort(usedPorts);
      const queueProducerPort = await unusedPort(usedPorts);

      const socketRoot = join(root, SELFHOST_SOCKET_ROOT_NAME);
      const sqliteStagingRoot = join(root, "sql-stage");
      const actorRuntimeRoot = join(root, "act-run");
      const actorStorageRoot = join(root, "act-data");
      const workerOwnersRoot = join(root, "w-owners");
      const moduleInspectionRoot = join(root, "w-inspect");
      for (const dir of [
        socketRoot,
        sqliteStagingRoot,
        actorRuntimeRoot,
        actorStorageRoot,
        workerOwnersRoot,
        moduleInspectionRoot,
      ]) {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await chmod(dir, 0o700);
      }

      const actorGraphAuthority = createSelfhostV1ActorGraphAuthority({
        sql,
        targetKey: TARGET_KEY,
        ownerForWorkerUid: async (uid) => {
          if (!workers) return null;
          const owner = await workers.ownerForWorkerUid(uid).catch(() => null);
          return owner && typeof owner.observeActorGraph === "function"
            ? {
                observeServing: owner.observeServing.bind(owner),
                observeActorGraph: owner.observeActorGraph.bind(owner),
                ...(typeof owner.acquireActorVersionPrivateBindings === "function"
                  ? {
                      acquireActorVersionPrivateBindings:
                        owner.acquireActorVersionPrivateBindings.bind(owner),
                    }
                  : {}),
              }
            : null;
        },
      });
      actorHost = createSelfhostActorExecutionHost({
        runtimeRoot: actorRuntimeRoot,
        storageRoot: actorStorageRoot,
        binary: selected.binary,
        authority: actorGraphAuthority,
        v2SqliteBindingAddress: `127.0.0.1:${sqlitePort}`,
      });

      const endpointPorts: SelfhostV1WorkerEndpointPorts = {
        assignHostname: ({ resourceUid }) =>
          deriveSelfhostV1WorkerEndpointHostname(resourceUid, ENDPOINT_SUFFIX),
        observeTls: async (addr) => {
          const owner = await workers?.ownerForWorkerUid(addr.workerUid);
          const serving = await owner?.observeServing({
            workerResourceUid: addr.workerUid,
            targetKey: TARGET_KEY,
          });
          return {
            ...addr,
            ready: serving?.kind === "serving" && serving.hostnames.includes(addr.hostname),
          };
        },
        observeRouteAbsent: async (addr) => {
          const owner = await workers?.ownerForWorkerUid(addr.workerUid);
          const serving = await owner?.observeServing({
            workerResourceUid: addr.workerUid,
            targetKey: TARGET_KEY,
          });
          return {
            ...addr,
            absent:
              serving?.kind === "unknown" ||
              (serving?.kind === "serving" && !serving.hostnames.includes(addr.hostname)),
          };
        },
      };

      const sealer = await createTestSealer();
      workers = composeSelfhostV1WorkerBackends({
        sql,
        targetKey: TARGET_KEY,
        clock,
        workerdBinary: selected.binary,
        rootDirectory: workerOwnersRoot,
        moduleInspectionRoot,
        configuredInputSealer: sealer,
        privateInputsSealKey: PRIVATE_INPUTS_KEY,
        endpointPorts,
        workerEndpointSuffix: ENDPOINT_SUFFIX,
        enableQueueConsumer: true,
        privatePlanes: {
          kv: {
            store: localStores.kvStore,
            signingKey: new Uint8Array(randomBytes(32)),
            privatePort: kvPort,
          },
          objectBucket: {
            store: localStores.bucketStore,
            signingKey: new Uint8Array(randomBytes(32)),
            privatePort: bucketPort,
          },
          sqlite: {
            store: localStores.rawSqliteStore,
            signingKey: new Uint8Array(randomBytes(32)),
            stagingRoot: sqliteStagingRoot,
            privatePort: sqlitePort,
          },
          queue: {
            signingKey: new Uint8Array(randomBytes(32)),
            privatePort: queuePort,
          },
          queueProducer: {
            signingKey: new Uint8Array(randomBytes(32)),
            privatePort: queueProducerPort,
          },
        },
        actorHost,
        actorForwardSocketDirectory: socketRoot,
        workflowBoot: {
          guardBinary: guard as string,
          maximumRegistrations: 4,
          privateSocketDirectory: socketRoot,
          temporaryRoot: socketRoot,
          dataPlaneAddress: () => `127.0.0.1:${sqlitePort}`,
        },
      });
      expect(await workers.restoreOwners()).toEqual([]);

      const comp = createSelfhostTakoformV1Composition({
        sql,
        objects,
        clock,
        dataRoot: root,
        runtimeConfig,
        localStores,
        workers: workers.backends,
      });
      const advertisedForms = comp.forms.map((entry) => entry.form);
      for (const expectedForm of [
        forms.EdgeKVNamespace,
        forms.ObjectBucket,
        forms.SQLiteDatabase,
        forms.AtLeastOnceQueue,
        forms.WorkerBundle,
        forms.StaticAssetBundle,
        forms.SQLiteMigrationSet,
        forms.SQLiteMigrationApplication,
        forms.ModuleWorker,
        forms.WorkerVersion,
        forms.WorkerDeployment,
        forms.WorkerEndpoint,
        forms.WorkerCronTrigger,
        forms.QueueConsumer,
        forms.ActorNamespace,
        forms.DurableWorkflow,
      ]) {
        expect(advertisedForms).toContain(expectedForm);
      }

      const host = createTakoformV1Host({
        sql,
        objects,
        clock,
        publicOrigin: PUBLIC_ORIGIN,
        cursorKey: CURSOR_KEY,
        privateInputsSealKey: PRIVATE_INPUTS_KEY,
        auth: { authenticate: async () => OWNER, authorize: async () => true },
        autoExecute: false,
        ...comp,
      });

      const frontend = createSelfhostV2WorkerEndpointFrontend({
        sql,
        targetKey: TARGET_KEY,
        workerEndpointSuffix: ENDPOINT_SUFFIX,
        publicOrigin: PUBLIC_ORIGIN,
        publicationState: workers.endpointPublicationState,
        ownerForWorkerUid: workers.ownerForWorkerUid,
        routeReader: workers.routeReader,
        witness: {
          observeTls: async (addr) => ({ ...addr, ready: true }),
          observeRouteAbsent: async (addr) => ({ ...addr, absent: true }),
        },
      });

      // 1. Storage, queue, artifacts, and SQLite migrations.
      const kv = await createResource(host, forms.EdgeKVNamespace, "real-kv", {});
      expect(kv.op.status).toBe("succeeded");
      const bucket = await createResource(host, forms.ObjectBucket, "real-bucket", {});
      expect(bucket.op.status).toBe("succeeded");
      const sqlite = await createResource(host, forms.SQLiteDatabase, "real-db", {});
      expect(sqlite.op.status).toBe("succeeded");
      const migSet = await createResource(host, forms.SQLiteMigrationSet, "real-migs", {
        artifact: { url: migrationManifestUrl, sha256: sha256Hex(migrationManifestBytes) },
      });
      expect(migSet.op.status).toBe("succeeded");
      const migApp = await createResource(host, forms.SQLiteMigrationApplication, "real-mig-app", {
        database: { resourceUid: sqlite.resource.uid },
        migrationSet: { resourceUid: migSet.resource.uid },
      });
      expect(migApp.op.status).toBe("succeeded");
      const queue = await createResource(host, forms.AtLeastOnceQueue, "real-queue", {
        messageRetentionSeconds: 3600,
        deliveryDelaySeconds: 0,
      });
      expect(queue.op.status).toBe("succeeded");
      const workerBundle = await createResource(host, forms.WorkerBundle, "real-bundle", {
        artifact: { url: workerManifestUrl, sha256: sha256Hex(workerManifestBytes) },
      });
      expect(workerBundle.op.status).toBe("succeeded");
      const assetBundle = await createResource(host, forms.StaticAssetBundle, "real-assets", {
        artifact: { url: assetManifestUrl, sha256: sha256Hex(assetManifestBytes) },
      });
      expect(assetBundle.op.status).toBe("succeeded");

      // 2. ModuleWorker + ActorNamespace + DurableWorkflow.
      const worker = await createResource(host, forms.ModuleWorker, "real-worker", {});
      expect(worker.op.status).toBe("succeeded");
      const actorNs = await createResource(host, forms.ActorNamespace, "real-rooms", {
        worker: { resourceUid: worker.resource.uid },
        className: "RoomActor",
      });
      expect(actorNs.op.status).toBe("succeeded");
      const workflow = await createResource(host, forms.DurableWorkflow, "real-orders", {
        worker: { resourceUid: worker.resource.uid },
        className: "OrderWorkflow",
      });
      expect(workflow.op.status).toBe("succeeded");
      expect(workflow.resource.observed).toMatchObject({ ready: true });

      // 3. WorkerVersion with ALL bindings + static assets + sealed privateInputs.
      const version = await createResource(
        host,
        forms.WorkerVersion,
        "real-v1",
        {
          worker: { resourceUid: worker.resource.uid },
          bundle: { resourceUid: workerBundle.resource.uid },
          assets: {
            bundle: { resourceUid: assetBundle.resource.uid },
            runWorkerFirst: false,
            notFoundHandling: "none",
          },
          handlers: ["fetch", "scheduled", "queue"],
          vars: { APP_MODE: "selfhost-v1" },
          requiredSensitiveVars: ["API_KEY"],
          kvBindings: [{ name: "KV", resource: { resourceUid: kv.resource.uid } }],
          bucketBindings: [{ name: "BUCKET", resource: { resourceUid: bucket.resource.uid } }],
          sqliteBindings: [{ name: "DB", resource: { resourceUid: sqlite.resource.uid } }],
          queueProducerBindings: [{ name: "JOBS", resource: { resourceUid: queue.resource.uid } }],
          actorBindings: [{ name: "ROOMS", resource: { resourceUid: actorNs.resource.uid } }],
          workflowBindings: [{ name: "ORDERS", resource: { resourceUid: workflow.resource.uid } }],
        },
        { API_KEY: "v1-real-workerd-secret" },
      );
      expect(version.op.status).toBe("succeeded");

      // 4. WorkerDeployment -> spawns REAL closed-graph workerd child!
      const deployment = await createResource(host, forms.WorkerDeployment, "real-deploy", {
        worker: { resourceUid: worker.resource.uid },
        versions: [{ workerVersion: { resourceUid: version.resource.uid }, weight: 10_000 }],
      });
      expect(deployment.op.status).toBe("succeeded");
      expect(deployment.resource.observed).toMatchObject({ ready: true, active: true });

      // 5. WorkerEndpoint + WorkerCronTrigger + QueueConsumer.
      const endpoint = await createResource(host, forms.WorkerEndpoint, "real-endpoint", {
        worker: { resourceUid: worker.resource.uid },
      });
      expect(endpoint.op.status).toBe("succeeded");
      const hostname = endpoint.resource.output.hostname as string;
      expect(hostname).toBe(
        deriveSelfhostV1WorkerEndpointHostname(endpoint.resource.uid, ENDPOINT_SUFFIX),
      );

      const cron = await createResource(host, forms.WorkerCronTrigger, "real-cron", {
        worker: { resourceUid: worker.resource.uid },
        cron: "* * * * *",
      });
      expect(cron.op.status).toBe("succeeded");

      const consumer = await createResource(host, forms.QueueConsumer, "real-consumer", {
        queue: { resourceUid: queue.resource.uid },
        worker: { resourceUid: worker.resource.uid },
        maxBatchSize: 1,
        maxBatchTimeoutSeconds: 0,
        maxRetries: 2,
        retryDelaySeconds: 0,
        maxConcurrency: 1,
      });
      expect(consumer.op.status).toBe("succeeded");

      const callWorker = async (path: string) => {
        const res = await frontend.fetch(
          new Request(`https://${hostname}${path}`, {
            headers: { host: hostname },
          }),
        );
        if (!res) throw new Error(`frontend returned null for ${path}`);
        return res;
      };

      // 6a. Real StaticAssetBundle served by live workerd!
      const assetRes = await callWorker("/asset.txt");
      expect(assetRes.status).toBe(200);
      expect(await assetRes.text()).toBe("hello-static-asset-v1");

      // 6b. Real JS Worker execution + sealed privateInputs secret!
      const secretRes = await callWorker("/secret");
      expect(secretRes.status).toBe(200);
      expect(await secretRes.json()).toEqual({
        mode: "selfhost-v1",
        apiKey: "v1-real-workerd-secret",
      });

      // 6c. Real EdgeKVNamespace put/get through live workerd private plane!
      const kvRes = await callWorker("/kv");
      expect(kvRes.status).toBe(200);
      expect(await kvRes.json()).toEqual({ value: "v1-kv-value" });

      // 6d. Real ObjectBucket put/get through live workerd private plane!
      const bucketRes = await callWorker("/bucket");
      expect(bucketRes.status).toBe(200);
      expect(await bucketRes.json()).toEqual({ value: "v1-bucket-payload" });

      // 6e. Real SQLiteDatabase execute/query through live workerd private plane!
      const sqliteRes = await callWorker("/sqlite");
      expect(sqliteRes.status).toBe(200);
      expect(await sqliteRes.json()).toEqual({
        rows: [{ label: "http", detail: "from-workerd" }],
      });

      // 6f. Real QueueProducer send -> QueueConsumer delivery into workerd queue() handler!
      const sendRes = await callWorker("/queue-send");
      expect(sendRes.status).toBe(200);
      const sent = (await sendRes.json()) as { id: string };
      expect(typeof sent.id).toBe("string");
      let delivered = false;
      for (let tick = 0; tick < 40; tick += 1) {
        await workers.pollQueueDue();
        const receiptsRes = await callWorker("/queue-receipts");
        const receipts = (await receiptsRes.json()) as { rows: { body: string }[] };
        if (receipts.rows.some((row) => row.body === "v1-queue-job-1")) {
          delivered = true;
          break;
        }
        await Bun.sleep(50);
      }
      expect(delivered).toBe(true);

      // 6g. Real ActorNamespace invocation over Unix-socket forward broker into live workerd Actor!
      const actorRes = await callWorker("/actor");
      expect(actorRes.status).toBe(200);
      expect(await actorRes.json()).toEqual({
        actor: "room-live",
        path: "/ping",
        mode: "selfhost-v1",
        secretMatched: true,
      });

      // 6h. Real DurableWorkflow creation via binding -> guarded workerd execution via pollWorkflowDue()!
      const wfCreateRes = await callWorker("/workflow-create");
      expect(wfCreateRes.status).toBe(200);
      expect(await wfCreateRes.json()).toEqual({ id: "order-001", status: "queued" });

      await workers.pollWorkflowDue();

      const wfStatusRes = await callWorker("/workflow-status");
      expect(wfStatusRes.status).toBe(200);
      expect(await wfStatusRes.json()).toEqual({
        id: "order-001",
        status: "complete",
        output: {
          first: {
            orderId: "ORD-99",
            mode: "selfhost-v1",
            secretMatched: true,
          },
          replayed: {
            orderId: "ORD-99",
            mode: "selfhost-v1",
            secretMatched: true,
          },
          instanceId: "order-001",
        },
      });
      const refreshedWorkflow = await host.core.getResource(OWNER, workflow.resource.uid, {
        refresh: true,
      });
      expect(refreshedWorkflow.observed).toEqual({
        ready: true,
        instanceCounts: {
          queued: 0,
          running: 0,
          sleeping: 0,
          waiting: 0,
          complete: 1,
          errored: 0,
          terminated: 0,
        },
      });

      // 6i. Real WorkerCronTrigger execution via pollCronDue() into live workerd scheduled() handler!
      const cronDispatched = await workers.pollCronDue();
      expect(cronDispatched).toBe(1);
      const cronReceiptsRes = await callWorker("/cron-receipts");
      expect(cronReceiptsRes.status).toBe(200);
      const cronReceipts = (await cronReceiptsRes.json()) as {
        rows: { cron: string; scheduled_time: number }[];
      };
      expect(cronReceipts.rows).toHaveLength(1);
      expect(cronReceipts.rows[0]?.cron).toBe("* * * * *");
      expect(typeof cronReceipts.rows[0]?.scheduled_time).toBe("number");
      expect((cronReceipts.rows[0]?.scheduled_time ?? -1) % 60_000).toBe(0);

      // 7. Reverse-order destroy leaves zero live resources & zero leaked workerd/guard children!
      for (const target of [
        consumer.resource,
        cron.resource,
        endpoint.resource,
        deployment.resource,
        version.resource,
        workflow.resource,
        actorNs.resource,
        worker.resource,
        workerBundle.resource,
        assetBundle.resource,
        migApp.resource,
        migSet.resource,
        queue.resource,
        sqlite.resource,
        bucket.resource,
        kv.resource,
      ]) {
        const delOp = await deleteResource(host, target);
        expect(delOp.status).toBe("succeeded");
      }

      const remaining = await host.core.listResources(OWNER, { limit: 50 });
      expect(remaining.items).toHaveLength(0);
      const remainingWorkflowRows = await sql.query(
        "SELECT 1 FROM tf_workflow_instances WHERE tenant_id = ?",
        [OWNER.principal],
      );
      expect(remainingWorkflowRows).toHaveLength(0);
    } catch (error) {
      primaryError = error;
    } finally {
      try {
        await workers?.close();
      } catch (error) {
        cleanupErrors.push(error);
      }
      try {
        await actorHost?.close();
      } catch (error) {
        cleanupErrors.push(error);
      }
      try {
        db.close();
      } catch (error) {
        cleanupErrors.push(error);
      }
      try {
        await rm(root, { recursive: true, force: true });
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        [...(primaryError === undefined ? [] : [primaryError]), ...cleanupErrors],
        "real workerd v1 E2E cleanup failed",
      );
    }
    if (primaryError !== undefined) throw primaryError;
  },
  120_000,
);

test.skipIf(workerd === undefined || guard === undefined)(
  "entry-bun pure Takoform v1 boots with real workerd + guard advertising DurableWorkflow/1.0.0/, shuts down cleanly, and refuses missing guard fail-closed",
  async () => {
    const root = await mkdtempForSockets("tfv1-eb-", SELFHOST_WORKFLOW_DATA_ROOT_MAX_BYTES);
    await chmod(root, 0o700);
    let child: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const usedPorts = new Set<number>();
      const httpPort = await unusedPort(usedPorts);
      const kvPort = await unusedPort(usedPorts);
      const bucketPort = await unusedPort(usedPorts);
      const sqlitePort = await unusedPort(usedPorts);
      const queuePort = await unusedPort(usedPorts);
      const queueProducerPort = await unusedPort(usedPorts);

      const keysDir = join(root, "k");
      const sqliteStage = join(root, "st");
      await mkdir(keysDir, { recursive: true, mode: 0o700 });
      await chmod(keysDir, 0o700);
      await mkdir(sqliteStage, { recursive: true, mode: 0o700 });
      await chmod(sqliteStage, 0o700);

      const keyFiles: Record<string, string> = {};
      for (const name of ["kv", "bucket", "sqlite", "queue", "qprod"]) {
        const keyPath = join(keysDir, `${name}.key`);
        await writeFile(keyPath, randomBytes(32), { mode: 0o600 });
        await chmod(keyPath, 0o600);
        keyFiles[name] = keyPath;
      }

      const cursorKey = base64UrlEncode(randomBytes(32));
      const baseEnv: Record<string, string> = {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: root,
        TMPDIR: root,
        PORT: String(httpPort),
        TAKOSERVER_DATA_ROOT: root,
        TAKOSERVER_LISTEN_HOST: "127.0.0.1",
        TAKOSERVER_PUBLIC_ORIGIN: `http://127.0.0.1:${httpPort}`,
        TAKOSERVER_TAKOFORM_V1_CONFIG: JSON.stringify({
          name: "Real Workerd v1 Entry Test",
          publicForms: true,
          login: true,
        }),
        TAKOSERVER_TAKOFORM_V1_CURSOR_KEY: cursorKey,
        TAKOSERVER_V1_PUBLIC_ARTIFACT_FETCH_ENABLED: "true",
        TAKOSERVER_WORKERD_BINARY: workerd as string,
        TAKOSERVER_V1_WORKER_RUNTIME_BOOT: JSON.stringify({
          actor: true,
          workflow: { maximumRegistrations: 4 },
        }),
        TAKOSERVER_V1_WORKER_PRIVATE_PLANES: JSON.stringify({
          kv: { privatePort: kvPort, signingKeyFile: keyFiles.kv },
          objectBucket: { privatePort: bucketPort, signingKeyFile: keyFiles.bucket },
          sqlite: {
            privatePort: sqlitePort,
            signingKeyFile: keyFiles.sqlite,
            stagingRoot: sqliteStage,
          },
          queue: { privatePort: queuePort, signingKeyFile: keyFiles.queue },
          queueProducer: { privatePort: queueProducerPort, signingKeyFile: keyFiles.qprod },
        }),
      };

      // 1. Fail-closed check: workflow requested WITHOUT TAKOSERVER_WORKFLOW_EXECUTION_GUARD_BINARY must refuse to boot!
      const refused = Bun.spawn([process.execPath, "--no-env-file", "src/entry-bun.ts"], {
        cwd: join(import.meta.dir, ".."),
        env: baseEnv,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [refusedCode, refusedStderr] = await Promise.all([
        refused.exited,
        new Response(refused.stderr).text(),
      ]);
      expect(refusedCode).not.toBe(0);
      expect(refusedStderr).toContain("TAKOSERVER_WORKFLOW_EXECUTION_GUARD_BINARY");

      // 2. Real boot WITH guard binary -> advertises DurableWorkflow/1.0.0/ + all 15 non-443 Forms!
      child = Bun.spawn([process.execPath, "--no-env-file", "src/entry-bun.ts"], {
        cwd: join(import.meta.dir, ".."),
        env: {
          ...baseEnv,
          TAKOSERVER_WORKFLOW_EXECUTION_GUARD_BINARY: guard as string,
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });

      const baseUrl = `http://127.0.0.1:${httpPort}`;
      let ready = false;
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        try {
          const res = await fetch(`${baseUrl}/_takoserver/health/ready`, {
            signal: AbortSignal.timeout(1_000),
          });
          await res.arrayBuffer();
          if (res.status === 200) {
            ready = true;
            break;
          }
        } catch {
          // Not listening yet.
        }
        await Bun.sleep(100);
      }
      if (!ready) {
        child.kill("SIGKILL");
        const stderr =
          child.stderr && typeof child.stderr !== "number"
            ? await new Response(child.stderr).text()
            : "";
        throw new Error(`entry-bun did not become ready: ${stderr}`);
      }

      const formsRes = await fetch(`${baseUrl}/takoform/v1/forms`, {
        signal: AbortSignal.timeout(5_000),
      });
      expect(formsRes.status).toBe(200);
      const body = (await formsRes.json()) as { items: { form: string }[] };
      const urls = body.items.map((item) => item.form);
      for (const expectedForm of [
        forms.EdgeKVNamespace,
        forms.ObjectBucket,
        forms.SQLiteDatabase,
        forms.AtLeastOnceQueue,
        forms.WorkerBundle,
        forms.StaticAssetBundle,
        forms.SQLiteMigrationSet,
        forms.SQLiteMigrationApplication,
        forms.ModuleWorker,
        forms.WorkerVersion,
        forms.WorkerDeployment,
        forms.WorkerCronTrigger,
        forms.QueueConsumer,
        forms.ActorNamespace,
        forms.DurableWorkflow,
      ]) {
        expect(urls).toContain(expectedForm);
      }
      // Without TCP 443 TLS + suffix, WorkerEndpoint must remain unadvertised!
      expect(urls).not.toContain(forms.WorkerEndpoint);

      // Clean SIGTERM exit 0.
      child.kill("SIGTERM");
      const exitCode = await child.exited;
      child = undefined;
      expect(exitCode).toBe(0);
    } finally {
      if (child) {
        child.kill("SIGKILL");
        await child.exited.catch(() => undefined);
      }
      await rm(root, { recursive: true, force: true });
    }
  },
  90_000,
);
