import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateSqlite } from "../src/migrate-sqlite.ts";
import { createMemoryObjectStore } from "../src/objects-mem.ts";
import type { JsonObject } from "../src/ports.ts";
import { createQueueCustody } from "../src/queue-custody.ts";
import {
  applySelfhostTakoformV1Schemas,
  createSelfhostTakoformV1Composition,
  parseSelfhostTakoformV1RuntimeConfig,
} from "../src/selfhost-takoform-v1-composition.ts";
import {
  composeSelfhostV1WorkerBackends,
  deriveSelfhostV1WorkerEndpointHostname,
  SELFHOST_V1_WORKER_DEPLOYMENT_BACKEND_ID,
  SELFHOST_V1_WORKER_ENDPOINT_BACKEND_ID,
  SELFHOST_V1_WORKER_VERSION_BACKEND_ID,
  type SelfhostV1ActorHostPort,
  type SelfhostV1WorkerEndpointPorts,
  type SelfhostV1WorkerRuntimeOwner,
  type SelfhostV1WorkflowHostPort,
} from "../src/selfhost-v1-worker-composition.ts";
import { createSelfhostV2ConfiguredInputSealer } from "../src/selfhost-v2-configured-input-sealer.ts";
import {
  createSelfhostV2WorkerEndpointFrontend,
  type V2WorkerEndpointAddress,
} from "../src/selfhost-v2-worker-endpoint-frontend.ts";
import { createSqliteSql } from "../src/sql-sqlite.ts";
import { EDGE_FORM_URLS as forms } from "../src/takoform-v1/edge-catalog.ts";
import { createTakoformV1Host } from "../src/takoform-v1/host.ts";
import { v1QueueId } from "../src/takoform-v1/native-backends.ts";
import type { Operation, Resource } from "../src/takoform-v1/types.ts";
import {
  parseWorkerDeploymentSpec,
  parseWorkerEndpointSpec,
  WORKER_DEPLOYMENT_FORM_URL,
  WORKER_ENDPOINT_FORM_URL,
} from "../src/takoform-v2/forms/worker-specs.ts";
import type { V2Execution } from "../src/takoform-v2/types.ts";
import type {
  WorkerModuleInspectionInput,
  WorkerModuleInspectionResult,
  WorkerModuleSemanticInspector,
} from "../src/worker-module-inspection-contract.ts";
import type { V2WorkerRuntimeOwnerExecutionResult } from "../src/workerd-worker-runtime-owner.ts";

const OWNER = { principal: "org:alice", label: null };
const TARGET_KEY = "selfhost-v1-workers-test";
const ENDPOINT_SUFFIX = "apps.example.test";
const PUBLIC_ORIGIN = "https://host.example.test";
const CURSOR_KEY = new Uint8Array(32).fill(7);
const PRIVATE_INPUTS_KEY = new Uint8Array(32).fill(11);

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function migratedDb() {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrateSqlite(db);
  return db;
}

async function createTestSealer() {
  const raw = new Uint8Array(32);
  raw.set(randomBytes(32));
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  return createSelfhostV2ConfiguredInputSealer({
    current: { keyId: "test-key-1", key },
  });
}

interface FakeOwnerState {
  serving: {
    readonly sourceOperationId: string;
    readonly deploymentUid: string;
    readonly deploymentGeneration: number;
    readonly hostnames: readonly string[];
    readonly versions: readonly {
      readonly workerVersionUid: string;
      readonly generation: number;
      readonly weight: number;
    }[];
  } | null;
  readonly scheduledCalls: {
    readonly triggerUid: string;
    readonly workerUid: string;
    readonly cron: string;
    readonly scheduledTime: number;
    readonly matchId: string;
  }[];
  readonly queueCalls: {
    readonly batchId: string;
    readonly consumerUid: string;
    readonly queueUid: string;
    readonly messageIds: readonly string[];
  }[];
  readonly fetchRequests: string[];
  suspended: boolean;
}

function createFakeOwnerFactory(input: {
  readonly targetKey: string;
  readonly getPublicationState: () => ReturnType<
    typeof composeSelfhostV1WorkerBackends
  >["endpointPublicationState"];
}) {
  const owners = new Map<string, { owner: SelfhostV1WorkerRuntimeOwner; state: FakeOwnerState }>();

  function getOrCreate(workerUid: string) {
    const existing = owners.get(workerUid);
    if (existing) return existing;
    const state: FakeOwnerState = {
      serving: null,
      scheduledCalls: [],
      queueCalls: [],
      fetchRequests: [],
      suspended: false,
    };

    const owner: SelfhostV1WorkerRuntimeOwner = {
      workerResourceUid: workerUid,
      async execute(execution: V2Execution): Promise<V2WorkerRuntimeOwnerExecutionResult> {
        const resolution = await input.getPublicationState().resolve({ execution });
        if (resolution.kind !== "ready") {
          return { kind: "not_dispatched", code: resolution.code };
        }
        const snap = resolution.snapshot;
        if (execution.form === WORKER_DEPLOYMENT_FORM_URL) {
          if (execution.action === "delete") {
            state.serving = null;
            return { kind: "confirmed", identity: null };
          }
          const spec = parseWorkerDeploymentSpec(execution.spec);
          if (!snap.deployment) {
            return { kind: "not_dispatched", code: "deployment_missing" };
          }
          const versions = snap.deployment.versions.map((v) => ({
            workerVersionUid: v.uid,
            generation: v.generation,
            weight: v.weight,
          }));
          const hostnames = snap.endpoint ? [snap.endpoint.output.hostname] : [];
          state.serving = {
            sourceOperationId: execution.operationId,
            deploymentUid: snap.deployment.uid,
            deploymentGeneration: snap.deployment.generation,
            hostnames,
            versions,
          };
          expect(spec.worker.resourceUid).toBe(workerUid);
          return {
            kind: "confirmed",
            deferRetirementUntilDeadline: false,
            identity: {
              generation: `takoserver-v2-operation:${execution.operationId}`,
              workerResourceUid: workerUid,
              hostnames,
              versions: versions.map(({ workerVersionUid, weight }) => ({
                versionId: workerVersionUid,
                workerVersionUid,
                weight,
              })),
            },
          };
        }
        if (execution.form === WORKER_ENDPOINT_FORM_URL) {
          const spec = parseWorkerEndpointSpec(execution.spec);
          expect(spec.worker.resourceUid).toBe(workerUid);
          const address = snap.acceptedEndpointOutput;
          if (!address) return { kind: "not_dispatched", code: "graph_unresolved" };
          if (execution.action === "delete") {
            if (!snap.deployment) {
              state.serving = null;
              return {
                kind: "confirmed_route_absent",
                sourceOperationId: execution.operationId,
                endpointResourceUid: execution.resourceUid,
                workerResourceUid: workerUid,
                targetKey: input.targetKey,
                assignedHostname: address.hostname,
              };
            }
            const versions = snap.deployment.versions.map((v) => ({
              workerVersionUid: v.uid,
              generation: v.generation,
              weight: v.weight,
            }));
            state.serving = {
              sourceOperationId: execution.operationId,
              deploymentUid: snap.deployment.uid,
              deploymentGeneration: snap.deployment.generation,
              hostnames: [],
              versions,
            };
            return {
              kind: "confirmed",
              deferRetirementUntilDeadline: false,
              identity: {
                generation: `takoserver-v2-operation:${execution.operationId}`,
                workerResourceUid: workerUid,
                hostnames: [],
                versions: versions.map(({ workerVersionUid, weight }) => ({
                  versionId: workerVersionUid,
                  workerVersionUid,
                  weight,
                })),
              },
            };
          }
          if (!snap.deployment) {
            return { kind: "not_dispatched", code: "deployment_missing" };
          }
          const versions = snap.deployment.versions.map((v) => ({
            workerVersionUid: v.uid,
            generation: v.generation,
            weight: v.weight,
          }));
          const hostnames = [address.hostname];
          state.serving = {
            sourceOperationId: execution.operationId,
            deploymentUid: snap.deployment.uid,
            deploymentGeneration: snap.deployment.generation,
            hostnames,
            versions,
          };
          return {
            kind: "confirmed",
            deferRetirementUntilDeadline: false,
            identity: {
              generation: `takoserver-v2-operation:${execution.operationId}`,
              workerResourceUid: workerUid,
              hostnames,
              versions: versions.map(({ workerVersionUid, weight }) => ({
                versionId: workerVersionUid,
                workerVersionUid,
                weight,
              })),
            },
          };
        }
        return { kind: "unknown" };
      },

      async observeServing({ workerResourceUid, targetKey }) {
        if (
          workerResourceUid !== workerUid ||
          targetKey !== input.targetKey ||
          state.serving === null
        ) {
          return { kind: "unknown" };
        }
        return {
          kind: "serving",
          workerResourceUid: workerUid,
          targetKey: input.targetKey,
          sourceOperationId: state.serving.sourceOperationId,
          generation: `takoserver-v2-operation:${state.serving.sourceOperationId}`,
          hostnames: [...state.serving.hostnames],
          versions: state.serving.versions.map(({ workerVersionUid, weight }) => ({
            workerVersionUid,
            weight,
          })),
        };
      },

      async observeRetirement({ workerVersionUid }) {
        if (
          state.serving &&
          (workerVersionUid === undefined ||
            state.serving.versions.some((v) => v.workerVersionUid === workerVersionUid))
        ) {
          return { kind: "unknown" };
        }
        return {
          kind: "confirmed_absent",
          workerResourceUid: workerUid,
          targetKey: input.targetKey,
          ...(workerVersionUid !== undefined ? { workerVersionUid } : {}),
          incarnationOperationIds: [],
        };
      },

      async observeScheduledCapability({ workerUid: reqWorkerUid, targetKey }) {
        if (reqWorkerUid !== workerUid || targetKey !== input.targetKey || !state.serving) {
          return { kind: "unknown" };
        }
        const captured = state.serving;
        return {
          kind: "confirmed",
          servingSourceOperationId: captured.sourceOperationId,
          deploymentUid: captured.deploymentUid,
          deploymentGeneration: captured.deploymentGeneration,
          versions: captured.versions.map((v) => ({ ...v })),
          stillCurrent: async () => state.serving?.sourceOperationId === captured.sourceOperationId,
        };
      },

      async observeQueueServingCapability({ workerUid: reqWorkerUid, targetKey }) {
        if (reqWorkerUid !== workerUid || targetKey !== input.targetKey || !state.serving) {
          return { kind: "unknown" };
        }
        const captured = state.serving;
        return {
          kind: "confirmed",
          servingSourceOperationId: captured.sourceOperationId,
          deploymentUid: captured.deploymentUid,
          deploymentGeneration: captured.deploymentGeneration,
          versions: captured.versions.map((v) => ({ ...v })),
          stillCurrent: async () => state.serving?.sourceOperationId === captured.sourceOperationId,
        };
      },

      async observeVersionTarget() {
        return { kind: "unknown" };
      },

      async observeQueueTarget() {
        return { kind: "unknown" };
      },

      async invokeScheduled(call) {
        state.scheduledCalls.push({ ...call });
        const versionUid = state.serving?.versions[0]?.workerVersionUid;
        if (!versionUid) return { kind: "unknown" };
        return { kind: "handler_resolved", workerVersionUid: versionUid };
      },

      async invokeQueue(call) {
        const target = call.versions[0];
        if (!target) return { kind: "unknown" };
        const auth = await call.authorizeSend({
          workerVersionUid: target.workerVersionUid,
          workerVersionGeneration: target.generation,
          incarnationOperationId: call.servingSourceOperationId,
        });
        if (auth !== "authorized") return { kind: "unknown" };
        state.queueCalls.push({
          batchId: call.batchId,
          consumerUid: call.consumerUid,
          queueUid: call.queueUid,
          messageIds: call.claims.map((c) => c.messageId),
        });
        return {
          kind: "handler_resolved",
          workerVersionUid: target.workerVersionUid,
          workerVersionGeneration: target.generation,
          incarnationOperationId: call.servingSourceOperationId,
          receiptDigest: `sha256:${"a".repeat(64)}`,
        };
      },

      async fetch(request: Request) {
        state.fetchRequests.push(request.url);
        return new Response(`v1-worker:${workerUid}:${new URL(request.url).pathname}`, {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      },

      async connectWebSocket() {
        throw new Error("WebSocket not used in unit test");
      },

      health() {
        return state.serving ? "serving" : "idle";
      },

      async suspend() {
        state.suspended = true;
      },

      async close() {
        state.suspended = true;
      },
    };

    const entry = { owner, state };
    owners.set(workerUid, entry);
    return entry;
  }

  return {
    ownerForWorkerUid: async (workerUid: string) => getOrCreate(workerUid).owner,
    stateFor: (workerUid: string) => getOrCreate(workerUid).state,
  };
}

function createFakeActorHost(): SelfhostV1ActorHostPort & {
  readonly registered: Set<string>;
} {
  const registered = new Set<string>();
  const key = (scope: { readonly tenantId: string; readonly namespaceResourceUid: string }) =>
    `${scope.tenantId}:${scope.namespaceResourceUid}`;
  return {
    registered,
    async registerNamespace(scope) {
      registered.add(key(scope));
    },
    async hasNamespace(scope) {
      return registered.has(key(scope));
    },
    async namespaceEmpty(scope) {
      return registered.has(key(scope));
    },
    async forgetNamespace(scope) {
      registered.delete(key(scope));
    },
    async namespaceAbsent(scope) {
      return !registered.has(key(scope));
    },
    async observeNamespaceRuntime(scope) {
      if (!registered.has(key(scope))) return { kind: "unknown" };
      return {
        kind: "confirmed",
        activeActorCount: 0,
        pendingAlarmCount: 0,
        openSocketCount: 0,
      };
    },
    async close() {},
  };
}

function createFakeWorkflowHost(): SelfhostV1WorkflowHostPort & {
  readonly registered: Set<string>;
} {
  const registered = new Set<string>();
  return {
    registered,
    async registerWorkflow(input) {
      registered.add(input.workflowUid);
      return "registered";
    },
    async unregisterWorkflow(input) {
      registered.delete(input.workflowUid);
      return "unregistered";
    },
    async observeWorkflowInstanceCounts(input) {
      return {
        ready: registered.has(input.workflowUid),
        instanceCounts: {
          queued: 0,
          running: 0,
          sleeping: 0,
          waiting: 0,
          complete: 0,
          errored: 0,
          terminated: 0,
        },
      };
    },
    async close() {},
  };
}

async function runOpToTerminal(
  host: ReturnType<typeof createTakoformV1Host>,
  op: Operation,
): Promise<Operation> {
  for (let step = 0; step < 30; step += 1) {
    await host.drain(20);
    const current = await host.core.getOperation(OWNER, op.id);
    if (current.status === "succeeded" || current.status === "failed") {
      return current;
    }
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

test("honest catalog filtering advertises zero Worker Forms without workerd and exact subsets when incrementally enabled", async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), "takoserver-v1-catalog-"));
  try {
    using db = migratedDb();
    const sql = createSqliteSql(db);
    await applySelfhostTakoformV1Schemas(sql);
    const objects = createMemoryObjectStore();
    const clock = () => new Date();

    const baseConfig = parseSelfhostTakoformV1RuntimeConfig({
      TAKOSERVER_V1_TARGET_KEY: TARGET_KEY,
    });

    // 1. No worker composition -> only the 4 local storage/queue Forms.
    const minimal = createSelfhostTakoformV1Composition({
      sql,
      objects,
      clock,
      dataRoot,
      runtimeConfig: baseConfig,
    });
    expect(minimal.forms.map((f) => f.form).sort()).toEqual(
      [
        forms.AtLeastOnceQueue,
        forms.EdgeKVNamespace,
        forms.ObjectBucket,
        forms.SQLiteDatabase,
      ].sort(),
    );

    const fakeInspector: WorkerModuleSemanticInspector = {
      async inspect() {
        return { outcome: "valid", exportedHandlers: ["fetch"] };
      },
      async inspectActorClass() {
        return { outcome: "valid" };
      },
      async inspectWorkflowClass() {
        return { outcome: "valid" };
      },
    };
    let pubRef!: ReturnType<typeof composeSelfhostV1WorkerBackends>["endpointPublicationState"];
    const fakeOwners = createFakeOwnerFactory({
      targetKey: TARGET_KEY,
      getPublicationState: () => pubRef,
    });

    // 2. Core workers only (no endpoint, no queueConsumer, no actorHost, no workflowHost).
    const coreWorkers = composeSelfhostV1WorkerBackends({
      sql,
      targetKey: TARGET_KEY,
      clock,
      moduleInspector: fakeInspector,
      ownerForWorkerUid: fakeOwners.ownerForWorkerUid,
    });
    pubRef = coreWorkers.endpointPublicationState;
    const withCoreWorkers = createSelfhostTakoformV1Composition({
      sql,
      objects,
      clock,
      dataRoot,
      runtimeConfig: baseConfig,
      workers: coreWorkers.backends,
    });
    const coreFormUrls = withCoreWorkers.forms.map((f) => f.form);
    expect(coreFormUrls).toContain(forms.ModuleWorker);
    expect(coreFormUrls).toContain(forms.WorkerVersion);
    expect(coreFormUrls).toContain(forms.WorkerDeployment);
    expect(coreFormUrls).toContain(forms.WorkerCronTrigger);
    expect(coreFormUrls).not.toContain(forms.WorkerEndpoint);
    expect(coreFormUrls).not.toContain(forms.QueueConsumer);
    expect(coreFormUrls).not.toContain(forms.ActorNamespace);
    expect(coreFormUrls).not.toContain(forms.DurableWorkflow);
    await coreWorkers.close();

    // 3. Full optional capabilities (+Endpoint, +QueueConsumer, +Actor, +Workflow).
    const endpointPorts: SelfhostV1WorkerEndpointPorts = {
      assignHostname: ({ resourceUid }) =>
        deriveSelfhostV1WorkerEndpointHostname(resourceUid, ENDPOINT_SUFFIX),
      observeTls: async (addr) => ({ ...addr, ready: true }),
      observeRouteAbsent: async (addr) => ({ ...addr, absent: true }),
    };
    const fullWorkers = composeSelfhostV1WorkerBackends({
      sql,
      targetKey: TARGET_KEY,
      clock,
      moduleInspector: fakeInspector,
      ownerForWorkerUid: fakeOwners.ownerForWorkerUid,
      endpointPorts,
      enableQueueConsumer: true,
      actorHost: createFakeActorHost(),
      workflowHost: createFakeWorkflowHost(),
    });
    const withFullWorkers = createSelfhostTakoformV1Composition({
      sql,
      objects,
      clock,
      dataRoot,
      runtimeConfig: baseConfig,
      workers: fullWorkers.backends,
    });
    const fullFormUrls = withFullWorkers.forms.map((f) => f.form);
    for (const expectedForm of [
      forms.ModuleWorker,
      forms.WorkerVersion,
      forms.WorkerDeployment,
      forms.WorkerEndpoint,
      forms.WorkerCronTrigger,
      forms.QueueConsumer,
      forms.ActorNamespace,
      forms.DurableWorkflow,
    ]) {
      expect(fullFormUrls).toContain(expectedForm);
    }
    await fullWorkers.close();
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("WorkerVersion seals privateInputs into tf_v1_worker_version_configured_inputs, refuses missing keyring, and enforces export_mismatch", async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), "takoserver-v1-secrets-"));
  try {
    using db = migratedDb();
    const sql = createSqliteSql(db);
    await applySelfhostTakoformV1Schemas(sql);
    const objects = createMemoryObjectStore();
    const clock = () => new Date();

    const moduleBytes = new TextEncoder().encode(
      'export default { async fetch() { return new Response("ok"); } };',
    );
    const moduleUrl = "https://artifacts.example.test/secret-worker/index.mjs";
    const moduleKey = "held/secret-worker/index.mjs";
    await objects.put(moduleKey, moduleBytes);
    const manifestBytes = new TextEncoder().encode(
      JSON.stringify({
        entrypoint: "index.mjs",
        files: [
          {
            path: "index.mjs",
            url: moduleUrl,
            sha256: sha256Hex(moduleBytes),
            mediaType: "application/javascript+module",
          },
        ],
      }),
    );
    const manifestUrl = "https://artifacts.example.test/secret-worker/manifest.json";
    const manifestKey = "held/secret-worker/manifest.json";
    await objects.put(manifestKey, manifestBytes);

    const runtimeConfig = parseSelfhostTakoformV1RuntimeConfig({
      TAKOSERVER_V1_TARGET_KEY: TARGET_KEY,
      TAKOSERVER_V1_HELD_ARTIFACTS: JSON.stringify([
        {
          url: manifestUrl,
          sha256: sha256Hex(manifestBytes),
          objectKey: manifestKey,
          grants: [{ principal: OWNER.principal, space: "alice" }],
        },
        {
          url: moduleUrl,
          sha256: sha256Hex(moduleBytes),
          objectKey: moduleKey,
          grants: [{ principal: OWNER.principal, space: "alice" }],
        },
      ]),
    });

    let inspectVerdict: WorkerModuleInspectionResult = {
      outcome: "valid",
      exportedHandlers: ["fetch"],
    };
    const inspector: WorkerModuleSemanticInspector = {
      async inspect() {
        return inspectVerdict;
      },
      async inspectActorClass() {
        return { outcome: "valid" };
      },
      async inspectWorkflowClass() {
        return { outcome: "valid" };
      },
    };

    // Part A: No sealing keyring -> requiredSensitiveVars refused cleanly with secret_unavailable.
    let pubA!: ReturnType<typeof composeSelfhostV1WorkerBackends>["endpointPublicationState"];
    const ownersA = createFakeOwnerFactory({
      targetKey: TARGET_KEY,
      getPublicationState: () => pubA,
    });
    const workersNoSealer = composeSelfhostV1WorkerBackends({
      sql,
      targetKey: TARGET_KEY,
      clock,
      moduleInspector: inspector,
      ownerForWorkerUid: ownersA.ownerForWorkerUid,
    });
    pubA = workersNoSealer.endpointPublicationState;
    const compNoSealer = createSelfhostTakoformV1Composition({
      sql,
      objects,
      clock,
      dataRoot,
      runtimeConfig,
      workers: workersNoSealer.backends,
    });
    const hostNoSealer = createTakoformV1Host({
      sql,
      objects,
      clock,
      publicOrigin: PUBLIC_ORIGIN,
      cursorKey: CURSOR_KEY,
      privateInputsSealKey: PRIVATE_INPUTS_KEY,
      auth: { authenticate: async () => OWNER, authorize: async () => true },
      autoExecute: false,
      ...compNoSealer,
    });

    const workerRes = await createResource(hostNoSealer, forms.ModuleWorker, "sec-worker", {});
    expect(workerRes.op.status).toBe("succeeded");
    const bundleRes = await createResource(hostNoSealer, forms.WorkerBundle, "sec-bundle", {
      artifact: { url: manifestUrl, sha256: sha256Hex(manifestBytes) },
    });
    expect(bundleRes.op.status).toBe("succeeded");

    const refusedSecret = await createResource(
      hostNoSealer,
      forms.WorkerVersion,
      "sec-v1-refused",
      {
        worker: { resourceUid: workerRes.resource.uid },
        bundle: { resourceUid: bundleRes.resource.uid },
        handlers: ["fetch"],
        requiredSensitiveVars: ["API_SECRET"],
      },
      { API_SECRET: "super-secret-value" },
    );
    expect(refusedSecret.op.status).toBe("failed");
    expect(refusedSecret.op.effect).toBe("none");
    expect(refusedSecret.op.error?.code).toBe("secret_unavailable");

    // Verify export_mismatch refusal when inspector rejects missing handler export.
    inspectVerdict = { outcome: "invalid", error: "handler_not_exported" };
    const refusedExport = await createResource(hostNoSealer, forms.WorkerVersion, "sec-v1-badexp", {
      worker: { resourceUid: workerRes.resource.uid },
      bundle: { resourceUid: bundleRes.resource.uid },
      handlers: ["fetch"],
    });
    expect(refusedExport.op.status).toBe("failed");
    expect(refusedExport.op.effect).toBe("none");
    expect(refusedExport.op.error?.code).toBe("export_mismatch");
    await workersNoSealer.close();

    // Part B: With sealing keyring -> seals privateInputs and completes cleanly.
    inspectVerdict = { outcome: "valid", exportedHandlers: ["fetch"] };
    const sealer = await createTestSealer();
    let pubB!: ReturnType<typeof composeSelfhostV1WorkerBackends>["endpointPublicationState"];
    const ownersB = createFakeOwnerFactory({
      targetKey: TARGET_KEY,
      getPublicationState: () => pubB,
    });
    let observedSealedRowDuringRun = false;
    const workersWithSealer = composeSelfhostV1WorkerBackends({
      sql,
      targetKey: TARGET_KEY,
      clock,
      configuredInputSealer: sealer,
      privateInputsSealKey: PRIVATE_INPUTS_KEY,
      moduleInspector: {
        async inspect(input) {
          // Verify tf_v1_worker_version_configured_inputs holds sealed ciphertext while op is pending.
          const rows = await sql.query(
            "SELECT sealed_json FROM tf_v1_worker_version_configured_inputs LIMIT 1",
          );
          if (rows.length === 1 && typeof rows[0]?.sealed_json === "string") {
            const parsed = JSON.parse(rows[0].sealed_json) as Record<string, unknown>;
            if (
              parsed.keyId === "test-key-1" &&
              typeof parsed.ciphertext === "string" &&
              !rows[0].sealed_json.includes("super-secret-value")
            ) {
              observedSealedRowDuringRun = true;
            }
          }
          return await inspector.inspect(input);
        },
        inspectActorClass: inspector.inspectActorClass,
        inspectWorkflowClass: inspector.inspectWorkflowClass,
      },
      ownerForWorkerUid: ownersB.ownerForWorkerUid,
    });
    pubB = workersWithSealer.endpointPublicationState;
    const compWithSealer = createSelfhostTakoformV1Composition({
      sql,
      objects,
      clock,
      dataRoot,
      runtimeConfig,
      workers: workersWithSealer.backends,
    });
    const hostWithSealer = createTakoformV1Host({
      sql,
      objects,
      clock,
      publicOrigin: PUBLIC_ORIGIN,
      cursorKey: CURSOR_KEY,
      privateInputsSealKey: PRIVATE_INPUTS_KEY,
      auth: { authenticate: async () => OWNER, authorize: async () => true },
      autoExecute: false,
      ...compWithSealer,
    });

    const okSecret = await createResource(
      hostWithSealer,
      forms.WorkerVersion,
      "sec-v1-ok",
      {
        worker: { resourceUid: workerRes.resource.uid },
        bundle: { resourceUid: bundleRes.resource.uid },
        handlers: ["fetch"],
        requiredSensitiveVars: ["API_SECRET"],
      },
      { API_SECRET: "super-secret-value" },
    );
    expect(okSecret.op.status).toBe("succeeded");
    expect(observedSealedRowDuringRun).toBe(true);
    expect(okSecret.resource.observed).toEqual({
      ready: true,
      resolvedBindings: true,
      bundleVerified: true,
    });
    // Terminal GC trigger removes operation-scoped row after op succeeds.
    const remainingStaging = await sql.query(
      "SELECT count(*) AS count FROM tf_v1_worker_version_configured_inputs WHERE operation_id = ?",
      [okSecret.op.id],
    );
    expect(Number(remainingStaging[0]?.count)).toBe(0);
    // Durable custody recorded in tf_v1_worker_native_effects.
    const effects = await sql.query(
      "SELECT state, native_identity FROM tf_v1_worker_native_effects WHERE operation_id = ?",
      [okSecret.op.id],
    );
    expect(effects).toHaveLength(1);
    expect(effects[0]?.state).toBe("confirmed");
    expect(String(effects[0]?.native_identity)).toMatch(/^v1w-/u);

    await workersWithSealer.close();
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("full Takoform v1 self-host Worker lifecycle: all 8 Worker Forms, all bindings, HTTPS frontend, Cron, QueueConsumer, Actor, Workflow, and reverse-order destroy", async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), "takoserver-v1-full-workers-"));
  try {
    using db = migratedDb();
    const sql = createSqliteSql(db);
    await applySelfhostTakoformV1Schemas(sql);
    const objects = createMemoryObjectStore();
    let currentTime = new Date(Math.ceil(Date.now() / 300_000) * 300_000);
    const clock = () => currentTime;
    const queueCustody = createQueueCustody({ sql, clock });

    // Seed verified WorkerBundle + StaticAssetBundle held artifacts.
    const workerCode = new TextEncoder().encode(
      `export class ChatRoom {}
      export class OrderWorkflow { async run() { return { ok: true }; } }
      export default {
        async fetch() { return new Response("hello v1"); },
        async scheduled() {},
        async queue() {},
      };`,
    );
    const workerUrl = "https://artifacts.example.test/full-app/index.mjs";
    const workerKey = "held/full-app/index.mjs";
    await objects.put(workerKey, workerCode);
    const workerManifest = new TextEncoder().encode(
      JSON.stringify({
        entrypoint: "index.mjs",
        files: [
          {
            path: "index.mjs",
            url: workerUrl,
            sha256: sha256Hex(workerCode),
            mediaType: "application/javascript+module",
          },
        ],
      }),
    );
    const workerManifestUrl = "https://artifacts.example.test/full-app/manifest.json";
    const workerManifestKey = "held/full-app/manifest.json";
    await objects.put(workerManifestKey, workerManifest);

    const assetHtml = new TextEncoder().encode("<!doctype html><h1>Takoform v1</h1>");
    const assetUrl = "https://artifacts.example.test/full-assets/index.html";
    const assetKey = "held/full-assets/index.html";
    await objects.put(assetKey, assetHtml);
    const assetManifest = new TextEncoder().encode(
      JSON.stringify({
        files: [
          {
            path: "index.html",
            url: assetUrl,
            sha256: sha256Hex(assetHtml),
            mediaType: "text/html",
          },
        ],
      }),
    );
    const assetManifestUrl = "https://artifacts.example.test/full-assets/manifest.json";
    const assetManifestKey = "held/full-assets/manifest.json";
    await objects.put(assetManifestKey, assetManifest);

    const runtimeConfig = parseSelfhostTakoformV1RuntimeConfig({
      TAKOSERVER_V1_TARGET_KEY: TARGET_KEY,
      TAKOSERVER_V1_HELD_ARTIFACTS: JSON.stringify([
        {
          url: workerManifestUrl,
          sha256: sha256Hex(workerManifest),
          objectKey: workerManifestKey,
          grants: [{ principal: OWNER.principal, space: "alice" }],
        },
        {
          url: workerUrl,
          sha256: sha256Hex(workerCode),
          objectKey: workerKey,
          grants: [{ principal: OWNER.principal, space: "alice" }],
        },
        {
          url: assetManifestUrl,
          sha256: sha256Hex(assetManifest),
          objectKey: assetManifestKey,
          grants: [{ principal: OWNER.principal, space: "alice" }],
        },
        {
          url: assetUrl,
          sha256: sha256Hex(assetHtml),
          objectKey: assetKey,
          grants: [{ principal: OWNER.principal, space: "alice" }],
        },
      ]),
    });

    const inspectedInputs: WorkerModuleInspectionInput[] = [];
    const inspector: WorkerModuleSemanticInspector = {
      async inspect(input) {
        inspectedInputs.push(input);
        return { outcome: "valid", exportedHandlers: ["fetch", "queue", "scheduled"] };
      },
      async inspectActorClass() {
        return { outcome: "valid" };
      },
      async inspectWorkflowClass() {
        return { outcome: "valid" };
      },
    };

    const sealer = await createTestSealer();
    const actorHost = createFakeActorHost();
    const workflowHost = createFakeWorkflowHost();

    let workersRef!: ReturnType<typeof composeSelfhostV1WorkerBackends>;
    const fakeOwners = createFakeOwnerFactory({
      targetKey: TARGET_KEY,
      getPublicationState: () => workersRef.endpointPublicationState,
    });

    let frontend!: ReturnType<typeof createSelfhostV2WorkerEndpointFrontend>;
    const endpointPorts: SelfhostV1WorkerEndpointPorts = {
      assignHostname: ({ resourceUid }) =>
        deriveSelfhostV1WorkerEndpointHostname(resourceUid, ENDPOINT_SUFFIX),
      observeTls: (addr, exec) => frontend.observeTls(addr, exec),
      observeRouteAbsent: (addr, exec) => frontend.observeRouteAbsent(addr, exec),
    };

    workersRef = composeSelfhostV1WorkerBackends({
      sql,
      targetKey: TARGET_KEY,
      clock,
      configuredInputSealer: sealer,
      privateInputsSealKey: PRIVATE_INPUTS_KEY,
      workerEndpointSuffix: ENDPOINT_SUFFIX,
      endpointPorts,
      queueCustody,
      enableQueueConsumer: true,
      actorHost,
      workflowHost,
      moduleInspector: inspector,
      ownerForWorkerUid: fakeOwners.ownerForWorkerUid,
    });

    frontend = createSelfhostV2WorkerEndpointFrontend({
      sql,
      targetKey: TARGET_KEY,
      publicOrigin: PUBLIC_ORIGIN,
      workerEndpointSuffix: ENDPOINT_SUFFIX,
      publicationState: workersRef.endpointPublicationState,
      ownerForWorkerUid: fakeOwners.ownerForWorkerUid,
      routeReader: workersRef.routeReader,
      witness: {
        observeTls: async (addr: V2WorkerEndpointAddress) => ({ ...addr, ready: true }),
        observeRouteAbsent: async (addr: V2WorkerEndpointAddress) => ({ ...addr, absent: true }),
      },
    });

    const composition = createSelfhostTakoformV1Composition({
      sql,
      objects,
      clock,
      dataRoot,
      runtimeConfig,
      workers: workersRef.backends,
    });
    expect(composition.v2Backends).toBeDefined();
    expect(composition.v2Backends[forms.WorkerVersion]?.id).toBe(
      SELFHOST_V1_WORKER_VERSION_BACKEND_ID,
    );
    expect(composition.v2Backends[forms.WorkerDeployment]?.id).toBe(
      SELFHOST_V1_WORKER_DEPLOYMENT_BACKEND_ID,
    );
    expect(composition.v2Backends[forms.WorkerEndpoint]?.id).toBe(
      SELFHOST_V1_WORKER_ENDPOINT_BACKEND_ID,
    );

    const host = createTakoformV1Host({
      sql,
      objects,
      clock,
      publicOrigin: PUBLIC_ORIGIN,
      cursorKey: CURSOR_KEY,
      privateInputsSealKey: PRIVATE_INPUTS_KEY,
      auth: { authenticate: async () => OWNER, authorize: async () => true },
      autoExecute: false,
      ...composition,
    });

    // 1. Storage, queue, artifact, and target service resources.
    const kv = await createResource(host, forms.EdgeKVNamespace, "app-kv", {});
    expect(kv.op.status).toBe("succeeded");
    const bucket = await createResource(host, forms.ObjectBucket, "app-bucket", {});
    expect(bucket.op.status).toBe("succeeded");
    const sqlite = await createResource(host, forms.SQLiteDatabase, "app-db", {});
    expect(sqlite.op.status).toBe("succeeded");
    const queue = await createResource(host, forms.AtLeastOnceQueue, "app-queue", {
      messageRetentionSeconds: 3600,
      deliveryDelaySeconds: 0,
    });
    expect(queue.op.status).toBe("succeeded");
    const workerBundle = await createResource(host, forms.WorkerBundle, "app-bundle", {
      artifact: { url: workerManifestUrl, sha256: sha256Hex(workerManifest) },
    });
    expect(workerBundle.op.status).toBe("succeeded");
    const assetBundle = await createResource(host, forms.StaticAssetBundle, "app-assets", {
      artifact: { url: assetManifestUrl, sha256: sha256Hex(assetManifest) },
    });
    expect(assetBundle.op.status).toBe("succeeded");

    const primaryWorker = await createResource(host, forms.ModuleWorker, "primary-worker", {});
    expect(primaryWorker.op.status).toBe("succeeded");
    const helperWorker = await createResource(host, forms.ModuleWorker, "helper-worker", {});
    expect(helperWorker.op.status).toBe("succeeded");

    // 2. ActorNamespace & DurableWorkflow attached to primary ModuleWorker.
    const actorNs = await createResource(host, forms.ActorNamespace, "room-actors", {
      worker: { resourceUid: primaryWorker.resource.uid },
      className: "ChatRoom",
    });
    expect(actorNs.op.status).toBe("succeeded");
    expect(actorNs.resource.observed).toEqual({
      ready: true,
      activeActorCount: 0,
      pendingAlarmCount: 0,
      openSocketCount: 0,
    });
    expect(actorHost.registered.has(`alice:${actorNs.resource.uid}`)).toBe(true);

    const workflow = await createResource(host, forms.DurableWorkflow, "order-flow", {
      worker: { resourceUid: primaryWorker.resource.uid },
      className: "OrderWorkflow",
    });
    expect(workflow.op.status).toBe("succeeded");
    expect(workflow.resource.observed).toEqual({
      ready: true,
      instanceCounts: {
        queued: 0,
        running: 0,
        sleeping: 0,
        waiting: 0,
        complete: 0,
        errored: 0,
        terminated: 0,
      },
    });
    expect(workflowHost.registered.has(workflow.resource.uid)).toBe(true);

    // 3. WorkerVersion with ALL bindings + static assets + privateInputs.
    const version = await createResource(
      host,
      forms.WorkerVersion,
      "primary-v1",
      {
        worker: { resourceUid: primaryWorker.resource.uid },
        bundle: { resourceUid: workerBundle.resource.uid },
        assets: {
          bundle: { resourceUid: assetBundle.resource.uid },
          runWorkerFirst: true,
          notFoundHandling: "none",
        },
        handlers: ["fetch", "scheduled", "queue"],
        vars: { ENV: "selfhost" },
        requiredSensitiveVars: ["API_KEY"],
        kvBindings: [{ name: "KV", resource: { resourceUid: kv.resource.uid } }],
        bucketBindings: [{ name: "BUCKET", resource: { resourceUid: bucket.resource.uid } }],
        sqliteBindings: [{ name: "DB", resource: { resourceUid: sqlite.resource.uid } }],
        queueProducerBindings: [{ name: "JOBS", resource: { resourceUid: queue.resource.uid } }],
        serviceBindings: [{ name: "HELPER", resource: { resourceUid: helperWorker.resource.uid } }],
        actorBindings: [{ name: "ROOMS", resource: { resourceUid: actorNs.resource.uid } }],
        workflowBindings: [{ name: "ORDERS", resource: { resourceUid: workflow.resource.uid } }],
      },
      { API_KEY: "v1-secret-token" },
    );
    expect(version.op.status).toBe("succeeded");
    expect(version.resource.observed).toEqual({
      ready: true,
      resolvedBindings: true,
      bundleVerified: true,
    });
    expect(inspectedInputs).toHaveLength(1);
    expect(inspectedInputs[0]?.mainModule).toBe("index.mjs");
    expect(inspectedInputs[0]?.declaredHandlers).toEqual(["fetch", "queue", "scheduled"]);

    // 4. WorkerDeployment (active weighted snapshot + single-active conflict + reference delete guard).
    const deployment = await createResource(host, forms.WorkerDeployment, "primary-live", {
      worker: { resourceUid: primaryWorker.resource.uid },
      versions: [{ workerVersion: { resourceUid: version.resource.uid }, weight: 10000 }],
    });
    expect(deployment.op.status).toBe("succeeded");
    expect(deployment.resource.observed).toEqual({
      ready: true,
      active: true,
      selectedVersions: [{ resourceUid: version.resource.uid, weight: 10000 }],
    });

    // Competing WorkerDeployment for same ModuleWorker is refused with dependency-conflict.
    await expect(
      host.core.createResource(
        OWNER,
        {
          form: forms.WorkerDeployment,
          name: "primary-duplicate",
          spec: {
            worker: { resourceUid: primaryWorker.resource.uid },
            versions: [{ workerVersion: { resourceUid: version.resource.uid }, weight: 10000 }],
          },
        },
        { idempotencyKey: crypto.randomUUID() },
      ),
    ).rejects.toMatchObject({ problemName: "dependency-conflict", status: 409 });

    // Deleting referenced WorkerVersion must be refused while active WorkerDeployment points to it.
    await expect(
      host.core.deleteResource(OWNER, version.resource.uid, {
        idempotencyKey: crypto.randomUUID(),
        expectedGeneration: version.resource.generation,
      }),
    ).rejects.toThrow();

    // Refresh ModuleWorker -> observes activeDeploymentUid + ready=true.
    const refreshedWorker = await host.core.getResource(OWNER, primaryWorker.resource.uid, {
      refresh: true,
    });
    expect(refreshedWorker.observed).toEqual({
      activeDeploymentUid: deployment.resource.uid,
      ready: true,
    });

    // 5. WorkerEndpoint -> portless https://<hostname>/ output + live HTTPS frontend dispatch.
    const endpoint = await createResource(host, forms.WorkerEndpoint, "primary-endpoint", {
      worker: { resourceUid: primaryWorker.resource.uid },
    });
    expect(endpoint.op.status).toBe("succeeded");
    const expectedHostname = deriveSelfhostV1WorkerEndpointHostname(
      endpoint.resource.uid,
      ENDPOINT_SUFFIX,
    );
    expect(endpoint.resource.output).toEqual({
      hostname: expectedHostname,
      url: `https://${expectedHostname}/`,
    });
    expect(endpoint.resource.observed).toEqual({
      tlsReady: true,
      activeDeploymentRouteReady: true,
    });

    // Dispatch live HTTPS request through the shared endpoint frontend!
    const liveResponse = await frontend.fetch(
      new Request(`https://${expectedHostname}/ping`, {
        headers: { host: expectedHostname },
      }),
    );
    expect(liveResponse).not.toBeNull();
    expect(liveResponse?.status).toBe(200);
    expect(await liveResponse?.text()).toBe(`v1-worker:${primaryWorker.resource.uid}:/ping`);

    // Unknown hostname under reserved suffix -> 404.
    const missResponse = await frontend.fetch(
      new Request(`https://unknown.${ENDPOINT_SUFFIX}/`, {
        headers: { host: `unknown.${ENDPOINT_SUFFIX}` },
      }),
    );
    expect(missResponse?.status).toBe(404);

    // 6. WorkerCronTrigger -> claims minute slot in tf_v1_worker_cron_matches & invokes scheduled!
    const cron = await createResource(host, forms.WorkerCronTrigger, "every-5-min", {
      worker: { resourceUid: primaryWorker.resource.uid },
      cron: "*/5 * * * *",
    });
    expect(cron.op.status).toBe("succeeded");
    expect(cron.resource.observed.scheduleReady).toBe(true);
    expect(cron.resource.observed.timezone).toBe("UTC");
    expect(typeof cron.resource.observed.nextMatchAt).toBe("string");

    const ownerState = fakeOwners.stateFor(primaryWorker.resource.uid);
    const dispatchedFirst = await workersRef.pollCronDue();
    expect(dispatchedFirst).toBe(1);
    expect(ownerState.scheduledCalls).toHaveLength(1);
    expect(ownerState.scheduledCalls[0]?.triggerUid).toBe(cron.resource.uid);
    expect(ownerState.scheduledCalls[0]?.scheduledTime).toBe(currentTime.getTime());

    // Second tick in the exact same minute must NOT double-fire.
    const dispatchedSecond = await workersRef.pollCronDue();
    expect(dispatchedSecond).toBe(0);
    expect(ownerState.scheduledCalls).toHaveLength(1);

    const cronMatches = await sql.query(
      "SELECT status, invocation_id FROM tf_v1_worker_cron_matches WHERE trigger_uid = ?",
      [cron.resource.uid],
    );
    expect(cronMatches).toHaveLength(1);
    expect(cronMatches[0]?.status).toBe("succeeded");
    expect(typeof cronMatches[0]?.invocation_id).toBe("string");

    // 7. QueueConsumer -> admits message, delivers batch via pollQueueDue, settles & acks!
    const consumer = await createResource(host, forms.QueueConsumer, "app-consumer", {
      queue: { resourceUid: queue.resource.uid },
      worker: { resourceUid: primaryWorker.resource.uid },
      maxBatchSize: 10,
      maxBatchTimeoutSeconds: 0,
      maxRetries: 3,
      retryDelaySeconds: 10,
      maxConcurrency: 2,
    });
    expect(consumer.op.status).toBe("succeeded");
    expect(consumer.resource.observed).toEqual({
      queueExists: true,
      workerExists: true,
      consumerAttached: true,
    });

    const msgId = `msg-${crypto.randomUUID()}`;
    await queueCustody.admit(
      {
        queueId: v1QueueId(queue.resource.uid),
        messageRetentionSeconds: 3600,
        deliveryDelaySeconds: 0,
      },
      { messageId: msgId, body: new TextEncoder().encode('{"hello":"queue"}') },
    );

    const scheduledBatches = await workersRef.pollQueueDue();
    expect(scheduledBatches).toBe(1);
    // Allow microtasks / async batch settlement to complete.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(ownerState.queueCalls).toHaveLength(1);
    expect(ownerState.queueCalls[0]?.messageIds).toEqual([msgId]);

    const remainingMessages = await sql.query(
      "SELECT count(*) AS count FROM selfhost_queue_messages WHERE queue_id = ?",
      [v1QueueId(queue.resource.uid)],
    );
    expect(Number(remainingMessages[0]?.count)).toBe(0);

    const retiredInvocations = await sql.query(
      "SELECT ingress_kind, phase FROM tf_v1_worker_invocations ORDER BY ingress_kind ASC",
    );
    expect(retiredInvocations).toEqual([
      { ingress_kind: "cron", phase: "retired" },
      { ingress_kind: "queue", phase: "retired" },
    ]);

    // 8. Reverse-order full destroy of every single resource!
    expect((await deleteResource(host, endpoint.resource)).status).toBe("succeeded");
    // Endpoint route must now be denied by the frontend.
    expect(
      await frontend.routeDenies({
        endpointUid: endpoint.resource.uid,
        workerUid: primaryWorker.resource.uid,
        hostname: expectedHostname,
        url: `https://${expectedHostname}/`,
      }),
    ).toBe(true);

    expect((await deleteResource(host, cron.resource)).status).toBe("succeeded");
    expect((await deleteResource(host, consumer.resource)).status).toBe("succeeded");
    expect((await deleteResource(host, deployment.resource)).status).toBe("succeeded");
    expect((await deleteResource(host, version.resource)).status).toBe("succeeded");
    expect((await deleteResource(host, actorNs.resource)).status).toBe("succeeded");
    expect(actorHost.registered.size).toBe(0);
    expect((await deleteResource(host, workflow.resource)).status).toBe("succeeded");
    expect(workflowHost.registered.size).toBe(0);
    expect((await deleteResource(host, primaryWorker.resource)).status).toBe("succeeded");
    expect((await deleteResource(host, helperWorker.resource)).status).toBe("succeeded");
    expect((await deleteResource(host, workerBundle.resource)).status).toBe("succeeded");
    expect((await deleteResource(host, assetBundle.resource)).status).toBe("succeeded");
    expect((await deleteResource(host, kv.resource)).status).toBe("succeeded");
    expect((await deleteResource(host, bucket.resource)).status).toBe("succeeded");
    expect((await deleteResource(host, sqlite.resource)).status).toBe("succeeded");
    expect((await deleteResource(host, queue.resource)).status).toBe("succeeded");

    // Advance time slightly and verify health & clean close.
    currentTime = new Date(currentTime.getTime() + 300_000);
    expect(workersRef.observeOwnerHealth().unavailable).toBe(0);
    await workersRef.close();
    expect(ownerState.suspended).toBe(true);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
