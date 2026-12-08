import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson } from "../src/json.ts";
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
  createSelfhostV1ActorGraphAuthority,
  createSelfhostV1ActorRuntimePort,
  createSelfhostV1WorkerDeploymentBackend,
  createSelfhostV1WorkerEndpointRouteReader,
  createSelfhostV1WorkerVersionBackend,
  createSelfhostV1WorkflowRuntimePort,
  deriveSelfhostV1WorkerEndpointHostname,
  runSelfhostV1WorkerCronTick,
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
import { sealV1WorkerVersionConfiguredInputs } from "../src/takoform-v1/worker-native-effects.ts";
import { createWorkerBundleCustody } from "../src/takoform-v2/forms/worker-bundle-backend.ts";
import {
  parseWorkerDeploymentSpec,
  parseWorkerEndpointSpec,
  parseWorkerVersionSpec,
  WORKER_DEPLOYMENT_FORM_URL,
  WORKER_ENDPOINT_FORM_URL,
  WORKER_VERSION_FORM_URL,
} from "../src/takoform-v2/forms/worker-specs.ts";
import type { V2Execution } from "../src/takoform-v2/types.ts";
import { createV2WorkflowForwardBoot } from "../src/takoform-v2/workflow-binding-boot.ts";
import { projectV2WorkflowForward } from "../src/takoform-v2/workflow-binding-projection.ts";
import { createV2WorkflowSelectedMaterials } from "../src/takoform-v2/workflow-selected-materials.ts";
import type {
  WorkerModuleInspectionInput,
  WorkerModuleInspectionResult,
  WorkerModuleSemanticInspector,
} from "../src/worker-module-inspection-contract.ts";
import type {
  OpenWorkerdWorkerRuntimeOwnerOptions,
  V2WorkerRuntimeOwnerExecutionResult,
} from "../src/workerd-worker-runtime-owner.ts";
import { createWorkflowDueScheduler } from "../src/workflow/workflow-due-scheduler.ts";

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

function createFakeActorForwardAndRetirement(): {
  readonly v2ActorForward: NonNullable<OpenWorkerdWorkerRuntimeOwnerOptions["v2ActorForward"]>;
  readonly v2ActorRetirement: NonNullable<
    OpenWorkerdWorkerRuntimeOwnerOptions["v2ActorRetirement"]
  >;
} {
  return {
    v2ActorForward: {
      openIncarnation() {
        return {
          actorForwardLifecycle: {
            prepare: async () => {},
            reserve: async () => ({ release: async () => {} }),
            activated: () => {},
            uncertain: () => {},
          },
          actorForwardSockets: () => [],
          issueBinding: async () => null,
          completeRestoration: async () => {},
          close: async () => {},
        };
      },
    },
    v2ActorRetirement: {
      quiesceIncarnation: async () => {},
    },
  };
}

function createFakeWorkflowForward(): NonNullable<
  OpenWorkerdWorkerRuntimeOwnerOptions["v2WorkflowForward"]
> {
  return {
    openIncarnation() {
      return {
        workflowForwardLifecycle: {
          prepare: async () => {},
          reserve: async () => ({ release: async () => {} }),
          activated: () => true,
          uncertain: () => {},
          isRestored: () => true,
        },
        workflowForwardSockets: () => [],
        issueBinding: async () => null,
        close: async () => {},
      };
    },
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

    // 2b. Partial / incomplete optional prerequisites MUST fail closed:
    // - enableQueueConsumer without privatePlanes.queue or mintQueueCapability -> NO QueueConsumer
    // - actorHost without v2ActorForward/v2ActorRetirement -> NO ActorNamespace
    // - workflowHost without v2WorkflowForward -> NO DurableWorkflow
    const incompleteWorkers = composeSelfhostV1WorkerBackends({
      sql,
      targetKey: TARGET_KEY,
      clock,
      moduleInspector: fakeInspector,
      ownerForWorkerUid: fakeOwners.ownerForWorkerUid,
      enableQueueConsumer: true,
      actorHost: createFakeActorHost(),
      workflowHost: createFakeWorkflowHost(),
    });
    const withIncompleteWorkers = createSelfhostTakoformV1Composition({
      sql,
      objects,
      clock,
      dataRoot,
      runtimeConfig: baseConfig,
      workers: incompleteWorkers.backends,
    });
    const incompleteFormUrls = withIncompleteWorkers.forms.map((f) => f.form);
    expect(incompleteFormUrls).not.toContain(forms.QueueConsumer);
    expect(incompleteFormUrls).not.toContain(forms.ActorNamespace);
    expect(incompleteFormUrls).not.toContain(forms.DurableWorkflow);
    await incompleteWorkers.close();

    // 3. Full optional capabilities (+Endpoint, +QueueConsumer with signer, +Actor with forwarding, +Workflow with forwarding).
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
      mintQueueCapability: (grant) => `signed-test-cap:${grant.batchId}:${grant.messageId}`,
      actorHost: createFakeActorHost(),
      ...createFakeActorForwardAndRetirement(),
      workflowHost: createFakeWorkflowHost(),
      v2WorkflowForward: createFakeWorkflowForward(),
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
      mintQueueCapability: (grant) => `signed-test-cap:${grant.batchId}:${grant.messageId}`,
      bindingPlaneCapabilities: {
        kv: true,
        objectBucket: true,
        sqlite: true,
        queueProducer: true,
      },
      actorHost,
      ...createFakeActorForwardAndRetirement(),
      workflowHost,
      v2WorkflowForward: createFakeWorkflowForward(),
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
    expect(actorHost.registered.has(`${OWNER.principal}:${actorNs.resource.uid}`)).toBe(true);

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

    // 8. Live attachment guard on WorkerDeployment delete (Finding #4) + reverse-order full destroy!
    // Core admission rejects synchronously with 409 dependency-conflict:
    await expect(deleteResource(host, deployment.resource)).rejects.toMatchObject({
      problemName: "dependency-conflict",
      status: 409,
    });
    // And direct backend delete execution (defense-in-depth if admission is bypassed or races)
    // must ALSO fail closed with { kind: "no_effect", code: "dependency_conflict" }!
    {
      const directDepOpId = crypto.randomUUID();
      const directLease = `lease-dep-attach-${crypto.randomUUID()}`;
      const directBackendKey = `bk-dep-attach-${crypto.randomUUID()}`;
      const nowIso = currentTime.toISOString();
      await sql.run(
        `INSERT INTO tf_v1_operations
           (id, principal, resource_uid, action, generation, status, reconciling, effect,
            created_at, updated_at, retain_until_ms, accepted_spec_json, backend_key,
            lease_token, lease_until_ms, dispatch_possible)
         VALUES (?, ?, ?, 'delete', ?, 'pending', 0, 'none', ?, ?, ?, ?, ?, ?, ?, 1)`,
        [
          directDepOpId,
          OWNER.principal,
          deployment.resource.uid,
          deployment.resource.generation + 1,
          nowIso,
          nowIso,
          Date.now() + 600_000,
          JSON.stringify(deployment.resource.spec),
          directBackendKey,
          directLease,
          Date.now() + 60_000,
        ],
      );
      const savedDepRow = (
        await sql.query(
          "SELECT generation, phase, last_operation, busy_operation FROM tf_v1_resources WHERE uid = ?",
          [deployment.resource.uid],
        )
      )[0];
      await sql.run(
        `UPDATE tf_v1_resources
         SET generation = ?, phase = 'deleting', last_operation = ?, busy_operation = ?
         WHERE uid = ?`,
        [deployment.resource.generation + 1, directDepOpId, directDepOpId, deployment.resource.uid],
      );
      const directDepBackend = createSelfhostV1WorkerDeploymentBackend({
        sql,
        targetKey: TARGET_KEY,
        ownerForWorkerUid: fakeOwners.ownerForWorkerUid,
      });
      const directBlocked = await directDepBackend.backend.execute({
        operationId: directDepOpId,
        resourceUid: deployment.resource.uid,
        principal: OWNER.principal,
        space: "alice",
        name: deployment.resource.name,
        form: forms.WorkerDeployment,
        backendId: SELFHOST_V1_WORKER_DEPLOYMENT_BACKEND_ID,
        targetKey: TARGET_KEY,
        action: "delete",
        generation: deployment.resource.generation + 1,
        spec: deployment.resource.spec,
        previousObserved: {},
        previousOutput: {},
        backendKey: directBackendKey,
        leaseToken: directLease,
      });
      expect(directBlocked).toMatchObject({ kind: "no_effect", code: "dependency_conflict" });
      // Restore deployment row and clean up the synthetic test operation.
      await sql.run(
        `UPDATE tf_v1_resources
         SET generation = ?, phase = ?, last_operation = ?, busy_operation = ?
         WHERE uid = ?`,
        [
          savedDepRow?.generation as number,
          savedDepRow?.phase as string,
          savedDepRow?.last_operation as string,
          (savedDepRow?.busy_operation as string | null) ?? null,
          deployment.resource.uid,
        ],
      );
      await sql.run("DELETE FROM tf_v1_operations WHERE id = ?", [directDepOpId]);
    }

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

    // Still blocked while cron & queue consumer exist.
    await expect(deleteResource(host, deployment.resource)).rejects.toMatchObject({
      problemName: "dependency-conflict",
      status: 409,
    });

    expect((await deleteResource(host, cron.resource)).status).toBe("succeeded");
    // Still blocked while QueueConsumer exists.
    await expect(deleteResource(host, deployment.resource)).rejects.toMatchObject({
      problemName: "dependency-conflict",
      status: 409,
    });

    expect((await deleteResource(host, consumer.resource)).status).toBe("succeeded");
    expect((await deleteResource(host, deployment.resource)).status).toBe("succeeded");
    expect((await deleteResource(host, version.resource)).status).toBe("succeeded");
    // Verify actorHost was keyed by principal ("org:alice"), not space ("alice").
    expect(actorHost.registered.has(`${OWNER.principal}:${actorNs.resource.uid}`)).toBe(true);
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

test("Findings #1 & #2: workflow port rejects stub, actor port/graph use principal as tenantId and observeCounts fails closed", async () => {
  using db = migratedDb();
  const sql = createSqliteSql(db);
  await applySelfhostTakoformV1Schemas(sql);

  // Finding #1: stub workflowHost missing registerWorkflow/unregisterWorkflow must throw.
  expect(() =>
    createSelfhostV1WorkflowRuntimePort({
      sql,
      targetKey: TARGET_KEY,
      workflowHost: {
        close: async () => {},
      } as unknown as SelfhostV1WorkflowHostPort,
    }),
  ).toThrow(TypeError);

  // Finding #2: actorRuntimePort uses tenantId === principal and fails closed in observeCounts.
  const seenScopes: { readonly tenantId: string; readonly namespaceResourceUid: string }[] = [];
  let runtimeObservationMode: "unknown" | "throw" | "confirmed" = "unknown";
  let isEmpty = false;
  const actorHost: SelfhostV1ActorHostPort = {
    async registerNamespace(scope) {
      seenScopes.push(scope);
    },
    async hasNamespace(scope) {
      seenScopes.push(scope);
      return scope.tenantId === OWNER.principal;
    },
    async namespaceEmpty() {
      return isEmpty;
    },
    async forgetNamespace() {},
    async namespaceAbsent() {
      return false;
    },
    async observeNamespaceRuntime() {
      if (runtimeObservationMode === "throw") throw new Error("runtime unreachable");
      if (runtimeObservationMode === "unknown") return { kind: "unknown" };
      return {
        kind: "confirmed",
        activeActorCount: 3,
        pendingAlarmCount: 1,
        openSocketCount: 2,
      };
    },
  };
  const actorPort = createSelfhostV1ActorRuntimePort({
    sql,
    targetKey: TARGET_KEY,
    actorHost,
  });

  // Unconfirmed observeNamespaceRuntime + non-empty namespace -> must return { kind: "unknown" }!
  const unconfirmedNonEmpty = await actorPort.observeCounts({
    principal: OWNER.principal,
    space: "alice",
    namespaceUid: "ns-uid-1",
    workerUid: "worker-uid-1",
    className: "ChatRoom",
    targetKey: TARGET_KEY,
  });
  expect(unconfirmedNonEmpty).toEqual({ kind: "unknown" });
  expect(seenScopes[0]).toEqual({
    tenantId: OWNER.principal,
    namespaceResourceUid: "ns-uid-1",
  });

  // Throwing observeNamespaceRuntime + non-empty namespace -> still { kind: "unknown" }!
  runtimeObservationMode = "throw";
  const throwingNonEmpty = await actorPort.observeCounts({
    principal: OWNER.principal,
    space: "alice",
    namespaceUid: "ns-uid-1",
    workerUid: "worker-uid-1",
    className: "ChatRoom",
    targetKey: TARGET_KEY,
  });
  expect(throwingNonEmpty).toEqual({ kind: "unknown" });

  // Empty namespace -> confirmed zeroes.
  isEmpty = true;
  const emptyCounts = await actorPort.observeCounts({
    principal: OWNER.principal,
    space: "alice",
    namespaceUid: "ns-uid-1",
    workerUid: "worker-uid-1",
    className: "ChatRoom",
    targetKey: TARGET_KEY,
  });
  expect(emptyCounts).toEqual({
    ready: true,
    activeActorCount: 0,
    pendingAlarmCount: 0,
    openSocketCount: 0,
  });

  // Confirmed live observation -> returns exact counts.
  runtimeObservationMode = "confirmed";
  const confirmedCounts = await actorPort.observeCounts({
    principal: OWNER.principal,
    space: "alice",
    namespaceUid: "ns-uid-1",
    workerUid: "worker-uid-1",
    className: "ChatRoom",
    targetKey: TARGET_KEY,
  });
  expect(confirmedCounts).toEqual({
    ready: true,
    activeActorCount: 3,
    pendingAlarmCount: 1,
    openSocketCount: 2,
  });

  // Graph authority rejects stripped space ("alice") and resolves only exact principal ("org:alice").
  const dataRoot = mkdtempSync(join(tmpdir(), "takoserver-v1-actor-tenant-"));
  try {
    const objects = createMemoryObjectStore();
    const clock = () => new Date();
    const moduleBytes = new TextEncoder().encode(
      'export class ChatRoom {}\nexport default { async fetch() { return new Response("ok"); } };',
    );
    const moduleUrl = "https://artifacts.example.test/actor-tenant/index.mjs";
    const moduleKey = "held/actor-tenant/index.mjs";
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
    const manifestUrl = "https://artifacts.example.test/actor-tenant/manifest.json";
    const manifestKey = "held/actor-tenant/manifest.json";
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
    const fakeActorHost = createFakeActorHost();
    let pubRef!: ReturnType<typeof composeSelfhostV1WorkerBackends>["endpointPublicationState"];
    const fakeOwners = createFakeOwnerFactory({
      targetKey: TARGET_KEY,
      getPublicationState: () => pubRef,
    });
    const workers = composeSelfhostV1WorkerBackends({
      sql,
      targetKey: TARGET_KEY,
      clock,
      actorHost: fakeActorHost,
      ...createFakeActorForwardAndRetirement(),
      moduleInspector: {
        async inspect() {
          return { outcome: "valid", exportedHandlers: ["fetch"] };
        },
        async inspectActorClass() {
          return { outcome: "valid" };
        },
        async inspectWorkflowClass() {
          return { outcome: "valid" };
        },
      },
      ownerForWorkerUid: fakeOwners.ownerForWorkerUid,
    });
    pubRef = workers.endpointPublicationState;
    const comp = createSelfhostTakoformV1Composition({
      sql,
      objects,
      clock,
      dataRoot,
      runtimeConfig,
      workers: workers.backends,
    });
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
    const w = await createResource(host, forms.ModuleWorker, "a-worker", {});
    const ns = await createResource(host, forms.ActorNamespace, "a-ns", {
      worker: { resourceUid: w.resource.uid },
      className: "ChatRoom",
    });
    expect(ns.op.status).toBe("succeeded");

    const authority = createSelfhostV1ActorGraphAuthority({
      sql,
      targetKey: TARGET_KEY,
      ownerForWorkerUid: async () => null,
    });
    const ac = new AbortController();
    // Stripped space "alice" MUST NOT match "org:alice"!
    expect(
      await authority.hasNamespaceAuthority(
        { tenantId: "alice", namespaceResourceUid: ns.resource.uid },
        ac.signal,
      ),
    ).toBe(false);
    expect(
      await authority.readGraph(
        { tenantId: "alice", namespaceResourceUid: ns.resource.uid },
        ac.signal,
      ),
    ).toBeNull();
    // Exact principal "org:alice" resolves cleanly with v2 Actor ABI ref!
    expect(
      await authority.hasNamespaceAuthority(
        { tenantId: OWNER.principal, namespaceResourceUid: ns.resource.uid },
        ac.signal,
      ),
    ).toBe(true);
    const graph = await authority.readGraph(
      { tenantId: OWNER.principal, namespaceResourceUid: ns.resource.uid },
      ac.signal,
    );
    expect(graph?.workerUid).toBe(w.resource.uid);
    expect(graph?.className).toBe("ChatRoom");
    expect(graph?.runtimeClassRef).toBeDefined();
    await workers.close();
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("Findings #3 & #6: WorkerVersion refuses disabled binding planes and supports reconcile with requiredSensitiveVars", async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), "takoserver-v1-planes-reconcile-"));
  try {
    using db = migratedDb();
    const sql = createSqliteSql(db);
    await applySelfhostTakoformV1Schemas(sql);
    const objects = createMemoryObjectStore();
    const clock = () => new Date();

    const moduleBytes = new TextEncoder().encode(
      'export default { async fetch() { return new Response("ok"); } };',
    );
    const moduleUrl = "https://artifacts.example.test/plane-worker/index.mjs";
    const moduleKey = "held/plane-worker/index.mjs";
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
    const manifestUrl = "https://artifacts.example.test/plane-worker/manifest.json";
    const manifestKey = "held/plane-worker/manifest.json";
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

    const sealer = await createTestSealer();
    let pubRef!: ReturnType<typeof composeSelfhostV1WorkerBackends>["endpointPublicationState"];
    const fakeOwners = createFakeOwnerFactory({
      targetKey: TARGET_KEY,
      getPublicationState: () => pubRef,
    });
    const inspector: WorkerModuleSemanticInspector = {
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

    // Compose WITHOUT any private data-plane bindings enabled!
    const workersNoPlanes = composeSelfhostV1WorkerBackends({
      sql,
      targetKey: TARGET_KEY,
      clock,
      configuredInputSealer: sealer,
      privateInputsSealKey: PRIVATE_INPUTS_KEY,
      moduleInspector: inspector,
      ownerForWorkerUid: fakeOwners.ownerForWorkerUid,
    });
    pubRef = workersNoPlanes.endpointPublicationState;
    const comp = createSelfhostTakoformV1Composition({
      sql,
      objects,
      clock,
      dataRoot,
      runtimeConfig,
      workers: workersNoPlanes.backends,
    });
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

    const kv = await createResource(host, forms.EdgeKVNamespace, "p-kv", {});
    const bucket = await createResource(host, forms.ObjectBucket, "p-bucket", {});
    const sqlite = await createResource(host, forms.SQLiteDatabase, "p-db", {});
    const queue = await createResource(host, forms.AtLeastOnceQueue, "p-queue", {
      messageRetentionSeconds: 3600,
      deliveryDelaySeconds: 0,
    });
    const worker = await createResource(host, forms.ModuleWorker, "p-worker", {});
    const bundle = await createResource(host, forms.WorkerBundle, "p-bundle", {
      artifact: { url: manifestUrl, sha256: sha256Hex(manifestBytes) },
    });

    // Finding #3: every disabled private binding plane must refuse at WorkerVersion with binding_unavailable!
    for (const [name, bindingSpec] of [
      ["kv-refused", { kvBindings: [{ name: "KV", resource: { resourceUid: kv.resource.uid } }] }],
      [
        "bucket-refused",
        { bucketBindings: [{ name: "B", resource: { resourceUid: bucket.resource.uid } }] },
      ],
      [
        "sqlite-refused",
        { sqliteBindings: [{ name: "DB", resource: { resourceUid: sqlite.resource.uid } }] },
      ],
      [
        "queue-refused",
        {
          queueProducerBindings: [{ name: "Q", resource: { resourceUid: queue.resource.uid } }],
        },
      ],
    ] as const) {
      const res = await createResource(host, forms.WorkerVersion, name, {
        worker: { resourceUid: worker.resource.uid },
        bundle: { resourceUid: bundle.resource.uid },
        handlers: ["fetch"],
        ...bindingSpec,
      });
      expect(res.op.status).toBe("failed");
      expect(res.op.effect).toBe("none");
      expect(res.op.error?.code).toBe("binding_unavailable");
    }

    // Finding #6: WorkerVersion reconcile with requiredSensitiveVars and privateInputs === undefined.
    const accepted = await host.core.createResource(
      OWNER,
      {
        form: forms.WorkerVersion,
        name: "reconcile-secret-v1",
        spec: {
          worker: { resourceUid: worker.resource.uid },
          bundle: { resourceUid: bundle.resource.uid },
          handlers: ["fetch"],
          requiredSensitiveVars: ["API_SECRET"],
        },
        privateInputs: { API_SECRET: "reconcile-secret-42" },
      },
      { idempotencyKey: `idem-reconcile-${crypto.randomUUID()}` },
    );
    const opId = accepted.operation.id;
    const resUid = accepted.operation.resourceUid;
    const acceptedResource = await host.core.getResource(OWNER, resUid);
    const leaseToken = `lease-reconcile-${crypto.randomUUID()}`;
    const leaseUntilMs = Date.now() + 60_000;
    await sql.run(
      `UPDATE tf_v1_operations
       SET lease_token = ?, lease_until_ms = ?, dispatch_possible = 1, reconciling = 1, effect = 'unknown'
       WHERE id = ?`,
      [leaseToken, leaseUntilMs, opId],
    );
    const opBackendKeyRows = await sql.query(
      "SELECT backend_key FROM tf_v1_operations WHERE id = ?",
      [opId],
    );
    const opBackendKey = String(opBackendKeyRows[0]?.backend_key);

    const bundleCustody = createWorkerBundleCustody({
      sql,
      source: {
        read: () => Promise.reject(new Error("no network")),
      },
      ledgerMode: "v1",
      now: clock,
    });
    const versionOption = createSelfhostV1WorkerVersionBackend({
      sql,
      targetKey: TARGET_KEY,
      bundleCustody,
      moduleInspector: inspector,
      configuredInputSealer: sealer,
    });
    const specForSealer = parseWorkerVersionSpec({
      worker: { resourceUid: worker.resource.uid },
      bundle: { resourceUid: bundle.resource.uid },
      handlers: ["fetch"],
      requiredSensitiveVars: ["API_SECRET"],
    });
    const baseReconcileExecution: V2Execution = {
      operationId: opId,
      resourceUid: resUid,
      principal: OWNER.principal,
      space: "alice",
      name: "reconcile-secret-v1",
      form: forms.WorkerVersion,
      backendId: SELFHOST_V1_WORKER_VERSION_BACKEND_ID,
      targetKey: TARGET_KEY,
      action: "create",
      generation: 1,
      spec: acceptedResource.spec,
      previousObserved: {},
      previousOutput: {},
      backendKey: opBackendKey,
      leaseToken,
    };

    // Without sealed row in tf_v1_worker_version_configured_inputs -> secret_unavailable.
    const missingSealed = await versionOption.backend.reconcile(baseReconcileExecution);
    expect(missingSealed).toMatchObject({ kind: "no_effect", code: "secret_unavailable" });

    // Persist valid sealed ciphertext for this operation (as execute() would have done pre-crash).
    const sealed = await sealer.seal(
      {
        principal: OWNER.principal,
        space: "alice",
        name: "reconcile-secret-v1",
        form: WORKER_VERSION_FORM_URL,
        resourceUid: resUid,
        spec: specForSealer,
      },
      { API_SECRET: "reconcile-secret-42" },
    );
    expect(sealed).not.toBeNull();
    const persisted = await sealV1WorkerVersionConfiguredInputs(sql, {
      operationId: opId,
      resourceUid: resUid,
      principal: OWNER.principal,
      sealedJson: canonicalJson(sealed),
      leaseToken,
    });
    expect(persisted).toBe(true);

    // Now reconcile with privateInputs === undefined succeeds by verifying & opening sealed row!
    const reconciled = await versionOption.backend.reconcile(baseReconcileExecution);
    expect(reconciled).toMatchObject({
      kind: "complete",
      observed: { ready: true, resolvedBindings: true, bundleVerified: true },
    });

    await workersNoPlanes.close();
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("Finding #5: Queue post-send unknown/maxConcurrency and Cron weighted custody/post-send unknown", async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), "takoserver-v1-queue-cron-custody-"));
  try {
    using db = migratedDb();
    const sql = createSqliteSql(db);
    await applySelfhostTakoformV1Schemas(sql);
    const objects = createMemoryObjectStore();
    const currentTime = new Date(Math.ceil(Date.now() / 300_000) * 300_000);
    const clock = () => currentTime;
    const queueCustody = createQueueCustody({ sql, clock });

    const moduleBytes = new TextEncoder().encode(
      `export default {
        async fetch() { return new Response("ok"); },
        async scheduled() {},
        async queue() {},
      };`,
    );
    const moduleUrl = "https://artifacts.example.test/qc-worker/index.mjs";
    const moduleKey = "held/qc-worker/index.mjs";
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
    const manifestUrl = "https://artifacts.example.test/qc-worker/manifest.json";
    const manifestKey = "held/qc-worker/manifest.json";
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

    let queueMode: "pre_send_unknown" | "post_send_unknown" = "pre_send_unknown";
    const cronMode: "unknown" | "resolved" = "unknown";
    let queueInvokeCount = 0;

    let workersRef!: ReturnType<typeof composeSelfhostV1WorkerBackends>;
    const baseOwners = createFakeOwnerFactory({
      targetKey: TARGET_KEY,
      getPublicationState: () => workersRef.endpointPublicationState,
    });
    const customOwnerForWorkerUid = async (
      workerUid: string,
    ): Promise<SelfhostV1WorkerRuntimeOwner> => {
      const inner = await baseOwners.ownerForWorkerUid(workerUid);
      return {
        ...inner,
        async invokeQueue(call) {
          queueInvokeCount += 1;
          if (queueMode === "pre_send_unknown") {
            return { kind: "unknown" };
          }
          const target = call.versions[0];
          if (!target) return { kind: "unknown" };
          const auth = await call.authorizeSend({
            workerVersionUid: target.workerVersionUid,
            workerVersionGeneration: target.generation,
            incarnationOperationId: call.servingSourceOperationId,
          });
          expect(auth).toBe("authorized");
          return { kind: "unknown" };
        },
        async invokeScheduled(call) {
          if (cronMode === "unknown") return { kind: "unknown" };
          return await inner.invokeScheduled(call);
        },
      };
    };

    workersRef = composeSelfhostV1WorkerBackends({
      sql,
      targetKey: TARGET_KEY,
      clock,
      queueCustody,
      enableQueueConsumer: true,
      mintQueueCapability: (grant) => `signed-test-cap:${grant.batchId}:${grant.messageId}`,
      moduleInspector: {
        async inspect() {
          return { outcome: "valid", exportedHandlers: ["fetch", "queue", "scheduled"] };
        },
        async inspectActorClass() {
          return { outcome: "valid" };
        },
        async inspectWorkflowClass() {
          return { outcome: "valid" };
        },
      },
      ownerForWorkerUid: customOwnerForWorkerUid,
    });
    const comp = createSelfhostTakoformV1Composition({
      sql,
      objects,
      clock,
      dataRoot,
      runtimeConfig,
      workers: workersRef.backends,
    });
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

    const queue = await createResource(host, forms.AtLeastOnceQueue, "qc-q", {
      messageRetentionSeconds: 3600,
      deliveryDelaySeconds: 0,
    });
    const worker = await createResource(host, forms.ModuleWorker, "qc-w", {});
    const bundle = await createResource(host, forms.WorkerBundle, "qc-b", {
      artifact: { url: manifestUrl, sha256: sha256Hex(manifestBytes) },
    });
    const v1 = await createResource(host, forms.WorkerVersion, "qc-v1", {
      worker: { resourceUid: worker.resource.uid },
      bundle: { resourceUid: bundle.resource.uid },
      handlers: ["fetch", "queue", "scheduled"],
    });
    const v2 = await createResource(host, forms.WorkerVersion, "qc-v2", {
      worker: { resourceUid: worker.resource.uid },
      bundle: { resourceUid: bundle.resource.uid },
      handlers: ["fetch", "queue", "scheduled"],
    });
    // Weighted deployment across 2 versions!
    const deploy = await createResource(host, forms.WorkerDeployment, "qc-dep", {
      worker: { resourceUid: worker.resource.uid },
      versions: [
        { workerVersion: { resourceUid: v1.resource.uid }, weight: 5000 },
        { workerVersion: { resourceUid: v2.resource.uid }, weight: 5000 },
      ],
    });
    expect(deploy.op.status).toBe("succeeded");

    // 1. Cron weighted custody + post-send unknown:
    const cron = await createResource(host, forms.WorkerCronTrigger, "qc-cron", {
      worker: { resourceUid: worker.resource.uid },
      cron: "*/5 * * * *",
    });
    expect(cron.op.status).toBe("succeeded");
    const cronDispatched = await runSelfhostV1WorkerCronTick({
      sql,
      targetKey: TARGET_KEY,
      clock,
      ownerForWorkerUid: customOwnerForWorkerUid,
    });
    expect(cronDispatched).toBe(0);
    // BOTH weighted versions must have active send_authorized invocation rows!
    const cronInvocations = await sql.query(
      `SELECT version_uid, phase FROM tf_v1_worker_invocations
       WHERE ingress_kind = 'cron' ORDER BY version_uid`,
    );
    expect(cronInvocations).toHaveLength(2);
    expect(cronInvocations.map((r) => r.version_uid).sort()).toEqual(
      [v1.resource.uid, v2.resource.uid].sort(),
    );
    expect(cronInvocations.every((r) => r.phase === "send_authorized")).toBe(true);
    // Cron match must stay 'dispatched' (not marked terminal on unknown)!
    const cronMatchRows = await sql.query(
      "SELECT status FROM tf_v1_worker_cron_matches WHERE trigger_uid = ?",
      [cron.resource.uid],
    );
    expect(cronMatchRows[0]?.status).toBe("dispatched");

    // 2. Queue pre-send unknown vs post-send unknown + maxConcurrency=1:
    const consumer = await createResource(host, forms.QueueConsumer, "qc-consumer", {
      queue: { resourceUid: queue.resource.uid },
      worker: { resourceUid: worker.resource.uid },
      maxBatchSize: 1,
      maxBatchTimeoutSeconds: 0,
      maxRetries: 3,
      retryDelaySeconds: 10,
      maxConcurrency: 1,
    });
    expect(consumer.op.status).toBe("succeeded");

    const qId = v1QueueId(queue.resource.uid);
    const msg1 = `m1-${crypto.randomUUID()}`;
    const msg2 = `m2-${crypto.randomUUID()}`;
    await queueCustody.admit(
      { queueId: qId, messageRetentionSeconds: 3600, deliveryDelaySeconds: 0 },
      { messageId: msg1, body: new TextEncoder().encode("one") },
    );
    await queueCustody.admit(
      { queueId: qId, messageRetentionSeconds: 3600, deliveryDelaySeconds: 0 },
      { messageId: msg2, body: new TextEncoder().encode("two") },
    );

    // 2a. Pre-send unknown -> claim MUST be released (lease_token becomes NULL) and 0 queue invocations!
    queueMode = "pre_send_unknown";
    await workersRef.pollQueueDue();
    await new Promise((r) => setTimeout(r, 25));
    expect(queueInvokeCount).toBe(1);
    const afterPreSendLeases = await sql.query(
      "SELECT count(*) AS leased FROM selfhost_queue_messages WHERE queue_id = ? AND lease_token IS NOT NULL",
      [qId],
    );
    expect(Number(afterPreSendLeases[0]?.leased)).toBe(0);

    // 2b. Post-send unknown -> claim MUST NOT be released AND invocation stays send_authorized!
    queueMode = "post_send_unknown";
    await workersRef.pollQueueDue();
    await new Promise((r) => setTimeout(r, 25));
    expect(queueInvokeCount).toBe(2);
    const afterPostSendLeases = await sql.query(
      "SELECT count(*) AS leased FROM selfhost_queue_messages WHERE queue_id = ? AND lease_token IS NOT NULL",
      [qId],
    );
    expect(Number(afterPostSendLeases[0]?.leased)).toBe(1);
    const queueInvocations = await sql.query(
      "SELECT phase FROM tf_v1_worker_invocations WHERE ingress_kind = 'queue'",
    );
    expect(queueInvocations).toEqual([{ phase: "send_authorized" }]);

    // 2c. maxConcurrency = 1: with 1 active leased batch, another pollQueueDue MUST NOT claim msg2!
    await workersRef.pollQueueDue();
    await new Promise((r) => setTimeout(r, 25));
    expect(queueInvokeCount).toBe(2);
    const stillOnlyOneLeased = await sql.query(
      "SELECT count(*) AS leased FROM selfhost_queue_messages WHERE queue_id = ? AND lease_token IS NOT NULL",
      [qId],
    );
    expect(Number(stillOnlyOneLeased[0]?.leased)).toBe(1);

    await workersRef.close();
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("Findings #8, #9, #10: deployment delete fallback lease check, strict endpoint routeReader/captureCurrentServing, and close() error propagation", async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), "takoserver-v1-sec-misc-"));
  try {
    using db = migratedDb();
    const sql = createSqliteSql(db);
    await applySelfhostTakoformV1Schemas(sql);
    const objects = createMemoryObjectStore();
    const clock = () => new Date();

    const moduleBytes = new TextEncoder().encode(
      'export default { async fetch() { return new Response("ok"); } };',
    );
    const moduleUrl = "https://artifacts.example.test/misc-worker/index.mjs";
    const moduleKey = "held/misc-worker/index.mjs";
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
    const manifestUrl = "https://artifacts.example.test/misc-worker/manifest.json";
    const manifestKey = "held/misc-worker/manifest.json";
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

    let workersRef!: ReturnType<typeof composeSelfhostV1WorkerBackends>;
    const fakeOwners = createFakeOwnerFactory({
      targetKey: TARGET_KEY,
      getPublicationState: () => workersRef.endpointPublicationState,
    });
    const endpointPorts: SelfhostV1WorkerEndpointPorts = {
      assignHostname: ({ resourceUid }) =>
        deriveSelfhostV1WorkerEndpointHostname(resourceUid, ENDPOINT_SUFFIX),
      observeTls: async (addr) => ({ ...addr, ready: true }),
      observeRouteAbsent: async (addr) => ({ ...addr, absent: true }),
    };

    let actorCloseCalled = false;
    let failActorClose = true;
    let failOwnerClose = true;
    const failingActorHost: SelfhostV1ActorHostPort = {
      ...createFakeActorHost(),
      async close() {
        actorCloseCalled = true;
        if (failActorClose) throw new Error("actor host close failed");
      },
    };
    const suspendingOwnerWrapper = async (
      workerUid: string,
    ): Promise<SelfhostV1WorkerRuntimeOwner> => {
      const inner = await fakeOwners.ownerForWorkerUid(workerUid);
      return {
        ...inner,
        async suspend() {
          if (failOwnerClose) throw new Error(`suspend failed for ${workerUid}`);
          await inner.suspend();
        },
        async close() {
          if (failOwnerClose) throw new Error(`close failed for ${workerUid}`);
          await inner.close();
        },
      };
    };

    workersRef = composeSelfhostV1WorkerBackends({
      sql,
      targetKey: TARGET_KEY,
      clock,
      workerEndpointSuffix: ENDPOINT_SUFFIX,
      endpointPorts,
      actorHost: failingActorHost,
      ...createFakeActorForwardAndRetirement(),
      moduleInspector: {
        async inspect() {
          return { outcome: "valid", exportedHandlers: ["fetch"] };
        },
        async inspectActorClass() {
          return { outcome: "valid" };
        },
        async inspectWorkflowClass() {
          return { outcome: "valid" };
        },
      },
      ownerForWorkerUid: suspendingOwnerWrapper,
    });
    const comp = createSelfhostTakoformV1Composition({
      sql,
      objects,
      clock,
      dataRoot,
      runtimeConfig,
      workers: workersRef.backends,
    });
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

    const kvToDelete = await createResource(host, forms.EdgeKVNamespace, "unrelated-kv", {});
    const deletedKvOp = await deleteResource(host, kvToDelete.resource);
    expect(deletedKvOp.status).toBe("succeeded");

    const worker = await createResource(host, forms.ModuleWorker, "misc-w", {});
    const bundle = await createResource(host, forms.WorkerBundle, "misc-b", {
      artifact: { url: manifestUrl, sha256: sha256Hex(manifestBytes) },
    });
    const version = await createResource(host, forms.WorkerVersion, "misc-v1", {
      worker: { resourceUid: worker.resource.uid },
      bundle: { resourceUid: bundle.resource.uid },
      handlers: ["fetch"],
    });
    const deploy = await createResource(host, forms.WorkerDeployment, "misc-dep", {
      worker: { resourceUid: worker.resource.uid },
      versions: [{ workerVersion: { resourceUid: version.resource.uid }, weight: 10000 }],
    });
    expect(deploy.op.status).toBe("succeeded");

    // Finding #9b: captureCurrentServing MUST reject an unrelated resource's delete op as sourceOperationId!
    const badServing = await workersRef.endpointPublicationState.resolveCurrentServing({
      workerUid: worker.resource.uid,
      targetKey: TARGET_KEY,
      sourceOperationId: deletedKvOp.id,
      expectedIdentity: {
        generation: `takoserver-v2-operation:${deletedKvOp.id}`,
        workerResourceUid: worker.resource.uid,
        hostnames: [],
        versions: [
          {
            versionId: version.resource.uid,
            workerVersionUid: version.resource.uid,
            weight: 10000,
          },
        ],
      },
    });
    expect(badServing.kind).toBe("unresolved");

    // Create & delete a real Endpoint, then verify its delete op IS accepted by resolveCurrentServing.
    const ep = await createResource(host, forms.WorkerEndpoint, "misc-ep", {
      worker: { resourceUid: worker.resource.uid },
    });
    expect(ep.op.status).toBe("succeeded");
    const epHostname = ep.resource.output.hostname as string;

    // Finding #9a: routeReader rejects tampered output_json with extra keys!
    const routeReader = createSelfhostV1WorkerEndpointRouteReader({ sql, targetKey: TARGET_KEY });
    const cleanRoutes = await routeReader.rowsForHostname(epHostname, ENDPOINT_SUFFIX);
    expect(cleanRoutes).toHaveLength(1);
    expect(cleanRoutes?.[0]?.active).toBe(true);

    const originalOutputRows = await sql.query(
      "SELECT output_json FROM tf_v1_resources WHERE uid = ?",
      [ep.resource.uid],
    );
    await sql.run("UPDATE tf_v1_resources SET output_json = ? WHERE uid = ?", [
      JSON.stringify({ hostname: epHostname, url: `https://${epHostname}/`, extra: "evil" }),
      ep.resource.uid,
    ]);
    expect(await routeReader.rowsForHostname(epHostname, ENDPOINT_SUFFIX)).toBeNull();
    // Restore original output_json and verify tampered confirmed_spec_json also fails closed.
    await sql.run("UPDATE tf_v1_resources SET output_json = ? WHERE uid = ?", [
      String(originalOutputRows[0]?.output_json),
      ep.resource.uid,
    ]);
    const originalSpecRows = await sql.query(
      "SELECT confirmed_spec_json FROM tf_v1_resources WHERE uid = ?",
      [ep.resource.uid],
    );
    await sql.run("UPDATE tf_v1_resources SET confirmed_spec_json = ? WHERE uid = ?", [
      JSON.stringify({ worker: { resourceUid: "00000000-0000-4000-8000-000000000000" } }),
      ep.resource.uid,
    ]);
    expect(await routeReader.rowsForHostname(epHostname, ENDPOINT_SUFFIX)).toBeNull();
    await sql.run("UPDATE tf_v1_resources SET confirmed_spec_json = ? WHERE uid = ?", [
      String(originalSpecRows[0]?.confirmed_spec_json),
      ep.resource.uid,
    ]);

    const deletedEpOp = await deleteResource(host, ep.resource);
    expect(deletedEpOp.status).toBe("succeeded");
    const goodServingAfterEpDelete =
      await workersRef.endpointPublicationState.resolveCurrentServing({
        workerUid: worker.resource.uid,
        targetKey: TARGET_KEY,
        sourceOperationId: deletedEpOp.id,
        expectedIdentity: {
          generation: `takoserver-v2-operation:${deletedEpOp.id}`,
          workerResourceUid: worker.resource.uid,
          hostnames: [],
          versions: [
            {
              versionId: version.resource.uid,
              workerVersionUid: version.resource.uid,
              weight: 10000,
            },
          ],
        },
      });
    expect(goodServingAfterEpDelete.kind).toBe("ready");

    // Finding #8: WorkerDeployment delete fallback returns { kind: "unknown" } if lease was revoked before completion!
    const delAccepted = await host.core.deleteResource(OWNER, deploy.resource.uid, {
      idempotencyKey: `idem-dep-fallback-${crypto.randomUUID()}`,
      expectedGeneration: deploy.resource.generation,
    });
    const delLease = `lease-dep-fallback-${crypto.randomUUID()}`;
    await sql.run(
      "UPDATE tf_v1_operations SET lease_token = ?, lease_until_ms = ?, dispatch_possible = 1 WHERE id = ?",
      [delLease, Date.now() + 60_000, delAccepted.operation.id],
    );
    const delOpKeyRows = await sql.query("SELECT backend_key FROM tf_v1_operations WHERE id = ?", [
      delAccepted.operation.id,
    ]);
    const delBackendKey = String(delOpKeyRows[0]?.backend_key);
    let fallbackOwnerExecuteCalled = false;
    const depBackend = createSelfhostV1WorkerDeploymentBackend({
      sql,
      targetKey: TARGET_KEY,
      ownerForWorkerUid: async () => {
        const inner = await fakeOwners.ownerForWorkerUid(worker.resource.uid);
        return {
          ...inner,
          async execute() {
            fallbackOwnerExecuteCalled = true;
            // Simulate lease rotation / fencing right before fallback marks deletion complete!
            await sql.run("UPDATE tf_v1_operations SET lease_token = 'rotated-away' WHERE id = ?", [
              delAccepted.operation.id,
            ]);
            return { kind: "not_dispatched", code: "deployment_missing" };
          },
          async observeRetirement() {
            return {
              kind: "confirmed_absent",
              workerResourceUid: worker.resource.uid,
              targetKey: TARGET_KEY,
              incarnationOperationIds: [],
            };
          },
        };
      },
    });
    const fallbackResult = await depBackend.backend.execute({
      operationId: delAccepted.operation.id,
      resourceUid: deploy.resource.uid,
      principal: OWNER.principal,
      space: "alice",
      name: "misc-dep",
      form: forms.WorkerDeployment,
      backendId: SELFHOST_V1_WORKER_DEPLOYMENT_BACKEND_ID,
      targetKey: TARGET_KEY,
      action: "delete",
      generation: delAccepted.operation.generation,
      spec: deploy.resource.spec,
      previousObserved: {},
      previousOutput: {},
      backendKey: delBackendKey,
      leaseToken: delLease,
    });
    expect(fallbackOwnerExecuteCalled).toBe(true);
    expect(fallbackResult).toEqual({ kind: "unknown" });

    // Finding #10 + Review #1: fail-closed phased shutdown keeps owners untouched when
    // Phase 1 (actorHost) fails, and clears closingPromise so retry proceeds cleanly.
    await expect(workersRef.close()).rejects.toThrow("actor host close failed");
    expect(actorCloseCalled).toBe(true);
    expect(fakeOwners.stateFor(worker.resource.uid).suspended).toBe(false);

    // Phase 1 recovers -> Phase 2 owner failure throws cleanly and remains retryable.
    failActorClose = false;
    await expect(workersRef.close()).rejects.toThrow(`for ${worker.resource.uid}`);
    expect(fakeOwners.stateFor(worker.resource.uid).suspended).toBe(false);

    // Phase 2 recovers -> retry succeeds and settles owner cleanly.
    failOwnerClose = false;
    await workersRef.close();
    expect(fakeOwners.stateFor(worker.resource.uid).suspended).toBe(true);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("real v1 workflowBoot wiring: validation, fail-closed advertising, v1 ledger forwarding/due-poll, instanceCounts, and deletion guards", async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), "v1wf-"));
  const socketDir = join(dataRoot, "s");
  mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  chmodSync(socketDir, 0o700);
  let workers: ReturnType<typeof composeSelfhostV1WorkerBackends> | undefined;
  try {
    const db = new Database(":memory:");
    migrateSqlite(db);
    const sql = createSqliteSql(db);
    await applySelfhostTakoformV1Schemas(sql);
    const objects = createMemoryObjectStore();
    const clock = () => new Date();

    // 1. Fail-closed validation of workflowBoot options.
    const validInspector: WorkerModuleSemanticInspector = {
      async inspect() {
        return { outcome: "valid", exportedHandlers: ["fetch"] };
      },
      async inspectActorClass() {
        return { outcome: "valid" };
      },
      async inspectWorkflowClass(input) {
        return input.className === "BillingWorkflow"
          ? { outcome: "valid" }
          : { outcome: "invalid", error: "workflow_class_invalid" };
      },
    };
    expect(() =>
      composeSelfhostV1WorkerBackends({
        sql,
        targetKey: TARGET_KEY,
        clock,
        workerdBinary: "relative/workerd",
        moduleInspector: validInspector,
        workflowBoot: {
          guardBinary: "/usr/local/bin/guard",
          maximumRegistrations: 4,
          privateSocketDirectory: socketDir,
        },
      }),
    ).toThrow(TypeError);
    expect(() =>
      composeSelfhostV1WorkerBackends({
        sql,
        targetKey: TARGET_KEY,
        clock,
        workerdBinary: "/usr/local/bin/workerd",
        moduleInspector: validInspector,
        workflowBoot: {
          guardBinary: "relative/guard",
          maximumRegistrations: 4,
          privateSocketDirectory: socketDir,
        },
      }),
    ).toThrow(TypeError);
    expect(() =>
      composeSelfhostV1WorkerBackends({
        sql,
        targetKey: TARGET_KEY,
        clock,
        workerdBinary: "/usr/local/bin/workerd",
        moduleInspector: validInspector,
        workflowBoot: {
          guardBinary: "/usr/local/bin/guard",
          maximumRegistrations: 4,
          privateSocketDirectory: "relative/sockets",
        },
      }),
    ).toThrow(TypeError);
    expect(() =>
      composeSelfhostV1WorkerBackends({
        sql,
        targetKey: TARGET_KEY,
        clock,
        workerdBinary: "/usr/local/bin/workerd",
        moduleInspector: validInspector,
        workflowBoot: {
          guardBinary: "/usr/local/bin/guard",
          maximumRegistrations: 0,
          privateSocketDirectory: socketDir,
        },
      }),
    ).toThrow(TypeError);
    expect(() =>
      composeSelfhostV1WorkerBackends({
        sql,
        targetKey: TARGET_KEY,
        clock,
        workerdBinary: "/usr/local/bin/workerd",
        moduleInspector: {
          async inspect() {
            return { outcome: "valid", exportedHandlers: ["fetch"] };
          },
        } as unknown as WorkerModuleSemanticInspector,
        workflowBoot: {
          guardBinary: "/usr/local/bin/guard",
          maximumRegistrations: 4,
          privateSocketDirectory: socketDir,
        },
      }),
    ).toThrow(TypeError);
    expect(() =>
      composeSelfhostV1WorkerBackends({
        sql,
        targetKey: TARGET_KEY,
        clock,
        workerdBinary: "/usr/local/bin/workerd",
        moduleInspector: validInspector,
        workflowHost: createFakeWorkflowHost(),
        workflowBoot: {
          guardBinary: "/usr/local/bin/guard",
          maximumRegistrations: 4,
          privateSocketDirectory: socketDir,
        },
      }),
    ).toThrow(TypeError);

    // 2. Real workflowBoot composition (without starting a real workerd child)
    // advertises DurableWorkflow/1.0.0/, wires v1 ledger forwarding/selection/due-poll,
    // observes real tf_workflow_instances counts, and enforces deletion guards + drain.
    const moduleBytes = new TextEncoder().encode(
      `export class BillingWorkflow { async run(event, step) { return event.params; } }\n` +
        `export default { fetch() { return new Response("ok"); } };`,
    );
    const moduleUrl = "https://artifacts.example.test/wf-boot/index.mjs";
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
    const manifestUrl = "https://artifacts.example.test/wf-boot/manifest.json";
    await objects.put("wf-boot/manifest.json", manifestBytes);
    await objects.put("wf-boot/index.mjs", moduleBytes);

    const fakeOwners = createFakeOwnerFactory({
      targetKey: TARGET_KEY,
      getPublicationState: () => {
        if (!workers) throw new Error("workers not initialized");
        return workers.endpointPublicationState;
      },
    });
    workers = composeSelfhostV1WorkerBackends({
      sql,
      targetKey: TARGET_KEY,
      clock,
      workerdBinary: "/usr/local/bin/workerd-fake",
      ownerForWorkerUid: fakeOwners.ownerForWorkerUid,
      moduleInspector: validInspector,
      workflowBoot: {
        guardBinary: "/usr/local/bin/workflow-execution-guard-fake",
        maximumRegistrations: 8,
        privateSocketDirectory: socketDir,
      },
    });
    expect(workers.backends.durableWorkflow).toBeDefined();
    expect(typeof workers.runWorkflowOnce).toBe("function");

    const runtimeConfig = parseSelfhostTakoformV1RuntimeConfig({
      TAKOSERVER_V1_TARGET_KEY: TARGET_KEY,
      TAKOSERVER_V1_HELD_ARTIFACTS: JSON.stringify([
        {
          url: manifestUrl,
          sha256: sha256Hex(manifestBytes),
          objectKey: "wf-boot/manifest.json",
          grants: [{ principal: OWNER.principal, space: "alice" }],
        },
        {
          url: moduleUrl,
          sha256: sha256Hex(moduleBytes),
          objectKey: "wf-boot/index.mjs",
          grants: [{ principal: OWNER.principal, space: "alice" }],
        },
      ]),
    });
    const comp = createSelfhostTakoformV1Composition({
      sql,
      objects,
      clock,
      dataRoot,
      runtimeConfig,
      workers: workers.backends,
    });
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
    expect(comp.forms.map((entry) => entry.form)).toContain(forms.DurableWorkflow);

    const bundle = await createResource(host, forms.WorkerBundle, "wf-bundle", {
      artifact: { url: manifestUrl, sha256: sha256Hex(manifestBytes) },
    });
    expect(bundle.op.status).toBe("succeeded");
    const worker = await createResource(host, forms.ModuleWorker, "wf-worker", {});
    expect(worker.op.status).toBe("succeeded");
    const workflow = await createResource(host, forms.DurableWorkflow, "billing-wf", {
      worker: { resourceUid: worker.resource.uid },
      className: "BillingWorkflow",
    });
    expect(workflow.op.status).toBe("succeeded");
    expect(workflow.resource.observed).toMatchObject({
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

    const version = await createResource(host, forms.WorkerVersion, "wf-v1", {
      worker: { resourceUid: worker.resource.uid },
      bundle: { resourceUid: bundle.resource.uid },
      handlers: ["fetch"],
      workflowBindings: [{ name: "BILLING", resource: { resourceUid: workflow.resource.uid } }],
    });
    expect(version.op.status).toBe("succeeded");
    const deploy = await createResource(host, forms.WorkerDeployment, "wf-deploy", {
      worker: { resourceUid: worker.resource.uid },
      versions: [{ workerVersion: { resourceUid: version.resource.uid }, weight: 10_000 }],
    });
    expect(deploy.op.status).toBe("succeeded");

    // Verify v1 ledgerMode helpers: workflow-selected-materials, workflow-binding-boot, and due-scheduler.
    const selectMaterials = createV2WorkflowSelectedMaterials({
      sql,
      targetKey: TARGET_KEY,
      publicationState: workers.endpointPublicationState,
      inspector: validInspector,
      ledgerMode: "v1",
    });
    const selectNow = Date.now();
    const selected = await selectMaterials(
      {
        scope: { tenantId: OWNER.principal, workflowResourceUid: workflow.resource.uid },
        instanceId: "inst-select-check",
        executionId: "exec-select-check",
        createdAt: selectNow,
        epoch: 1,
        owner: "test-owner",
        deadlineAt: selectNow + 60_000,
      },
      new AbortController().signal,
      async (workerUid, tk) => {
        const owner = await fakeOwners.ownerForWorkerUid(workerUid);
        const obs = await owner.observeServing({ workerResourceUid: workerUid, targetKey: tk });
        return obs.kind === "serving" ? obs : { kind: "unknown" };
      },
      0,
    );
    expect(selected.resource.principal).toBe(OWNER.principal);
    expect(selected.resource.space).toBe("alice");
    expect(selected.resource.workerUid).toBe(worker.resource.uid);
    expect(selected.resource.className).toBe("BillingWorkflow");
    expect(selected.version.uid).toBe(version.resource.uid);
    expect(await selected.stillCurrent()).toBe(true);

    const forwardBoot = createV2WorkflowForwardBoot({
      sql,
      targetKey: TARGET_KEY,
      privateSocketDirectory: socketDir,
      ledgerMode: "v1",
      authority: {
        async resolveCurrentBinding(_claim, bindingName) {
          if (bindingName !== "BILLING") return null;
          return {
            tenantId: OWNER.principal,
            workflowResourceUid: workflow.resource.uid,
            workerUid: worker.resource.uid,
            vector: "v1-wf-vec",
          };
        },
      },
      instances: {
        create: async () => ({ id: "i1", status: "queued" }),
        get: async () => ({ id: "i1", status: "queued" }),
        status: async () => ({ status: "queued" }),
        sendEvent: async () => undefined,
        terminate: async () => undefined,
      },
    });
    const deployOps = await sql.query(
      "SELECT id FROM tf_v1_operations WHERE resource_uid = ? AND action = 'create' AND status = 'succeeded' LIMIT 1",
      [deploy.resource.uid],
    );
    const versionOps = await sql.query(
      "SELECT id FROM tf_v1_operations WHERE resource_uid = ? AND action = 'create' AND status = 'succeeded' LIMIT 1",
      [version.resource.uid],
    );
    const forwardInc = forwardBoot.openIncarnation({
      workerUid: worker.resource.uid,
      sourceOperationId: String(deployOps[0]?.id ?? ""),
      scriptName: `worker-${worker.resource.uid}`,
      eventToken: randomBytes(32).toString("hex"),
    });
    const canonicalVersionId = `v2-${createHash("sha256")
      .update(`${version.resource.uid}\u00001`)
      .digest("hex")}`;
    const bindingGrant = await forwardInc.issueBinding(
      {
        principal: OWNER.principal,
        space: "alice",
        targetKey: TARGET_KEY,
        workerUid: worker.resource.uid,
        workerVersionUid: version.resource.uid,
        workerVersionOperationId: String(versionOps[0]?.id ?? ""),
        nativeVersionId: canonicalVersionId,
        bindings: [{ name: "BILLING", resourceUid: workflow.resource.uid }],
      },
      "BILLING",
    );
    expect(bindingGrant).toMatchObject({
      publicName: "BILLING",
      tenantId: OWNER.principal,
      workflowResourceUid: workflow.resource.uid,
    });
    if (!bindingGrant) throw new Error("expected workflow binding grant");
    const projected = await projectV2WorkflowForward({
      workerUid: worker.resource.uid,
      versionUid: version.resource.uid,
      sourceOperationId: String(versionOps[0]?.id ?? ""),
      nativeVersionId: canonicalVersionId,
      principal: OWNER.principal,
      declarations: [{ name: "BILLING", resource: { resourceUid: workflow.resource.uid } }],
      grants: [bindingGrant],
    });
    const pub = {
      script: `worker-${worker.resource.uid}`,
      workerResourceUid: worker.resource.uid,
      workerVersionResourceUid: version.resource.uid,
      versionId: canonicalVersionId,
      snapshotDigest: projected.snapshotDigest,
      bindings: projected.bindings.map((binding, index) => ({
        ...binding,
        serviceName: `__takoserver_v2_workflow_${index}`,
      })),
    };
    const lease = await forwardInc.workflowForwardLifecycle.reserve([pub]);
    expect(forwardInc.workflowForwardLifecycle.activated([pub])).toBe(true);
    expect(forwardInc.workflowForwardSockets([pub])).toHaveLength(1);
    await lease.release();
    await forwardInc.close();

    // Seed real tf_workflow_instances + steps + events rows to verify live
    // observeWorkflowInstanceCounts, v1 due-scheduler selection, and bounded delete drain.
    const nowMs = Date.now();
    const deadlineMs = nowMs + 600_000;
    const retentionMs = nowMs + 1_200_000;
    await sql.run(
      `INSERT INTO tf_workflow_instances
         (tenant_id, workflow_resource_uid, instance_id, execution_id, params_json, status,
          created_at, updated_at, deadline_at, retention_until, revision, wake_at)
       VALUES (?, ?, 'inst-queued', 'exec-queued', '{}', 'queued', ?, ?, ?, ?, 1, ?)`,
      [
        OWNER.principal,
        workflow.resource.uid,
        nowMs,
        nowMs,
        deadlineMs,
        retentionMs,
        nowMs - 1_000,
      ],
    );
    await sql.run(
      `INSERT INTO tf_workflow_instances
         (tenant_id, workflow_resource_uid, instance_id, execution_id, params_json, status,
          output_json, created_at, updated_at, deadline_at, retention_until, revision)
       VALUES (?, ?, 'inst-done', 'exec-done', '{}', 'complete', '{"ok":true}', ?, ?, ?, ?, 1)`,
      [OWNER.principal, workflow.resource.uid, nowMs, nowMs, deadlineMs, retentionMs],
    );
    await sql.run(
      `INSERT INTO tf_workflow_steps
         (tenant_id, workflow_resource_uid, instance_id, execution_id, execution_created_at,
          name, kind, state, created_at, updated_at, revision)
       VALUES (?, ?, 'inst-done', 'exec-done', ?, 'step-0', 'do', 'complete', ?, ?, 1)`,
      [OWNER.principal, workflow.resource.uid, nowMs, nowMs, nowMs],
    );
    await sql.run(
      `INSERT INTO tf_workflow_events
         (tenant_id, workflow_resource_uid, instance_id, execution_id, type, payload_json, created_at)
       VALUES (?, ?, 'inst-done', 'exec-done', 'ping', '{}', ?)`,
      [OWNER.principal, workflow.resource.uid, nowMs],
    );

    const refreshed = await host.core.getResource(OWNER, workflow.resource.uid, { refresh: true });
    expect(refreshed.observed).toEqual({
      ready: true,
      instanceCounts: {
        queued: 1,
        running: 0,
        sleeping: 0,
        waiting: 0,
        complete: 1,
        errored: 0,
        terminated: 0,
      },
    });

    // v1 due-scheduler selects the due queued instance scoped to TARGET_KEY!
    const dispatchedIds: string[] = [];
    const dueScheduler = createWorkflowDueScheduler({
      sql,
      clock,
      acceptedV2TargetKey: TARGET_KEY,
      ledgerMode: "v1",
      runtime: {
        runOne: async (_scope, id) => {
          dispatchedIds.push(id);
          return { kind: "stale" };
        },
      },
    });
    const polled = await dueScheduler.pollDue();
    expect(polled.selected).toBe(1);
    expect(dispatchedIds).toEqual(["inst-queued"]);

    // Deletion guard: DurableWorkflow cannot be deleted while referenced by WorkerVersion.
    await expect(
      host.core.deleteResource(OWNER, workflow.resource.uid, {
        expectedGeneration: workflow.resource.generation,
        idempotencyKey: `del-wf-blocked-${crypto.randomUUID()}`,
      }),
    ).rejects.toThrow();

    // Delete deployment & version first, then delete DurableWorkflow -> drains all workflow rows!
    expect((await deleteResource(host, deploy.resource)).status).toBe("succeeded");
    expect((await deleteResource(host, version.resource)).status).toBe("succeeded");
    expect((await deleteResource(host, workflow.resource)).status).toBe("succeeded");

    expect(
      await sql.query("SELECT 1 FROM tf_workflow_instances WHERE workflow_resource_uid = ?", [
        workflow.resource.uid,
      ]),
    ).toHaveLength(0);
    expect(
      await sql.query("SELECT 1 FROM tf_workflow_steps WHERE workflow_resource_uid = ?", [
        workflow.resource.uid,
      ]),
    ).toHaveLength(0);
    expect(
      await sql.query("SELECT 1 FROM tf_workflow_events WHERE workflow_resource_uid = ?", [
        workflow.resource.uid,
      ]),
    ).toHaveLength(0);

    expect((await deleteResource(host, worker.resource)).status).toBe("succeeded");
    expect((await deleteResource(host, bundle.resource)).status).toBe("succeeded");
    await workers.close();
  } finally {
    await workers?.close().catch(() => undefined);
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("Review findings #1-#5: fail-closed phased shutdown, workflow preemption, mid-delete suspend, Dockerfile.workers digest pin, and defense-in-depth guards", async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), "v1rev-"));
  const socketDir = join(dataRoot, "s");
  mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  chmodSync(socketDir, 0o700);
  let workers: ReturnType<typeof composeSelfhostV1WorkerBackends> | undefined;
  let wfBootWorkers: ReturnType<typeof composeSelfhostV1WorkerBackends> | undefined;
  try {
    // Finding #4: Dockerfile.workers hardcodes the exact closed-graph workerd SHA-256
    // directly in RUN (never via an overridable ARG WORKERD_SHA256).
    const dockerfileWorkers = readFileSync(
      new URL("../Dockerfile.workers", import.meta.url),
      "utf8",
    );
    expect(dockerfileWorkers).not.toContain("ARG WORKERD_SHA256");
    expect(dockerfileWorkers).toContain(
      'echo "c00638f195e4a9fda4bafb07bb7b1674e4d8324d0072efbf0ea57beb0ff08e52  /out/workerd-closed-graph" | sha256sum -c -',
    );

    const db = new Database(":memory:");
    migrateSqlite(db);
    const sql = createSqliteSql(db);
    await applySelfhostTakoformV1Schemas(sql);
    const objects = createMemoryObjectStore();
    const clock = () => new Date();

    const moduleBytes = new TextEncoder().encode(
      `export class ReviewWorkflow { async run(event) { return event.params; } }\n` +
        `export default { fetch() { return new Response("ok"); } };`,
    );
    const moduleUrl = "https://artifacts.example.test/rev-worker/index.mjs";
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
    const manifestUrl = "https://artifacts.example.test/rev-worker/manifest.json";
    await objects.put("rev-worker/manifest.json", manifestBytes);
    await objects.put("rev-worker/index.mjs", moduleBytes);

    // Reserve an unused loopback port for a real KV private-plane server so we can prove
    // Phase 1 and Phase 2 failures NEVER tear down private planes underneath live children.
    const probeServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const kvPort = Number(probeServer.port);
    await probeServer.stop(true);
    const kvPlaneReachable = async (): Promise<boolean> => {
      try {
        const res = await fetch(`http://127.0.0.1:${kvPort}/health-probe`, {
          signal: AbortSignal.timeout(500),
        });
        await res.arrayBuffer();
        return true;
      } catch {
        return false;
      }
    };

    const events: string[] = [];
    let failActorClose = true;
    let failWorkflowClose = true;
    let failOwnerSuspend = true;
    let ownerSuspendCount = 0;
    let ownerCloseCount = 0;
    let releaseWorkflowPoll!: () => void;
    let pollStarted!: () => void;
    const pollStartedPromise = new Promise<void>((resolve) => {
      pollStarted = resolve;
    });
    const workflowPollGate = new Promise<void>((resolve) => {
      releaseWorkflowPoll = resolve;
    });
    let workflowCloseCalls = 0;

    const fakeOwners = createFakeOwnerFactory({
      targetKey: TARGET_KEY,
      getPublicationState: () => {
        if (!workers) throw new Error("workers not initialized");
        return workers.endpointPublicationState;
      },
    });
    const trackedOwnerForUid = async (workerUid: string): Promise<SelfhostV1WorkerRuntimeOwner> => {
      const inner = await fakeOwners.ownerForWorkerUid(workerUid);
      return {
        ...inner,
        async suspend() {
          ownerSuspendCount += 1;
          events.push("owner.suspend");
          if (failOwnerSuspend) throw new Error("transient owner suspend failure");
          await inner.suspend();
        },
        async close() {
          ownerCloseCount += 1;
          events.push("owner.close");
          await inner.close();
        },
      };
    };

    const actorHost: SelfhostV1ActorHostPort = {
      ...createFakeActorHost(),
      async close() {
        events.push("actor.close");
        if (failActorClose) throw new Error("transient actor close failure");
      },
    };
    const workflowHost: SelfhostV1WorkflowHostPort = {
      ...createFakeWorkflowHost(),
      async pollDue() {
        events.push("workflow.poll.start");
        pollStarted();
        await workflowPollGate;
        events.push("workflow.poll.end");
        return { examined: 0, selected: 0, outcomes: [] };
      },
      async close() {
        workflowCloseCalls += 1;
        events.push(`workflow.close.${workflowCloseCalls}`);
        // Finding #2: Preemption unblocks the active workflowInFlight poll immediately!
        releaseWorkflowPoll();
        if (failWorkflowClose) throw new Error("transient workflow close failure");
      },
    };

    const validInspector: WorkerModuleSemanticInspector = {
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

    const runtimeConfig = parseSelfhostTakoformV1RuntimeConfig({
      TAKOSERVER_V1_TARGET_KEY: TARGET_KEY,
      TAKOSERVER_V1_HELD_ARTIFACTS: JSON.stringify([
        {
          url: manifestUrl,
          sha256: sha256Hex(manifestBytes),
          objectKey: "rev-worker/manifest.json",
          grants: [{ principal: OWNER.principal, space: "alice" }],
        },
        {
          url: moduleUrl,
          sha256: sha256Hex(moduleBytes),
          objectKey: "rev-worker/index.mjs",
          grants: [{ principal: OWNER.principal, space: "alice" }],
        },
      ]),
    });

    const compStores = createSelfhostTakoformV1Composition({
      sql,
      objects,
      clock,
      dataRoot,
      runtimeConfig,
    });
    // Boot real private KV loopback server alongside injected owners/hosts.
    const kvStore = {
      get: async () => null,
      put: async () => undefined,
      delete: async () => undefined,
      list: async () => ({ keys: [], listComplete: true as const }),
    };

    workers = composeSelfhostV1WorkerBackends({
      sql,
      targetKey: TARGET_KEY,
      clock,
      ownerForWorkerUid: trackedOwnerForUid,
      moduleInspector: validInspector,
      actorHost,
      ...createFakeActorForwardAndRetirement(),
      workflowHost,
      v2WorkflowForward: createFakeWorkflowForward(),
      privatePlanes: {
        kv: {
          store: kvStore as unknown as NonNullable<
            NonNullable<
              Parameters<typeof composeSelfhostV1WorkerBackends>[0]["privatePlanes"]
            >["kv"]
          >["store"],
          privatePort: kvPort,
          signingKey: randomBytes(32),
        },
      },
    });
    await workers.restoreOwners();
    expect(await kvPlaneReachable()).toBe(true);

    const comp = createSelfhostTakoformV1Composition({
      sql,
      objects,
      clock,
      dataRoot,
      runtimeConfig,
      workers: workers.backends,
    });
    expect(compStores.forms.length).toBeGreaterThan(0);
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

    const bundle = await createResource(host, forms.WorkerBundle, "rev-b", {
      artifact: { url: manifestUrl, sha256: sha256Hex(manifestBytes) },
    });
    const worker = await createResource(host, forms.ModuleWorker, "rev-w", {});
    const workflow = await createResource(host, forms.DurableWorkflow, "rev-wf", {
      worker: { resourceUid: worker.resource.uid },
      className: "ReviewWorkflow",
    });
    const version = await createResource(host, forms.WorkerVersion, "rev-v", {
      worker: { resourceUid: worker.resource.uid },
      bundle: { resourceUid: bundle.resource.uid },
      handlers: ["fetch"],
      workflowBindings: [{ name: "REV", resource: { resourceUid: workflow.resource.uid } }],
    });
    const deploy = await createResource(host, forms.WorkerDeployment, "rev-d", {
      worker: { resourceUid: worker.resource.uid },
      versions: [{ workerVersion: { resourceUid: version.resource.uid }, weight: 10_000 }],
    });
    expect(deploy.op.status).toBe("succeeded");

    // Finding #3: Put the live WorkerDeployment in mid-delete (`phase = 'deleting'`) while
    // the native owner is still serving. close() MUST suspend it, NEVER close() it!
    await sql.run("UPDATE tf_v1_resources SET phase = 'deleting' WHERE uid = ?", [
      deploy.resource.uid,
    ]);

    // Finding #2: Start an active workflow poll that blocks until workflowHost.close() runs!
    const activePoll = workers.pollWorkflowDue();
    await pollStartedPromise;

    // Finding #1 (Phase 1 failure): Both actorHost.close() and workflowHost.close() fail.
    // workflowHost.close() preempted activePoll BEFORE activePoll finished, threw AggregateError,
    // did NOT touch Worker owners, and did NOT stop the KV private-plane server!
    await expect(workers.close()).rejects.toBeInstanceOf(AggregateError);
    await activePoll;
    expect(events.indexOf("workflow.close.1")).toBeGreaterThan(-1);
    expect(events.indexOf("workflow.close.1")).toBeLessThan(events.indexOf("workflow.poll.end"));
    expect(ownerSuspendCount).toBe(0);
    expect(ownerCloseCount).toBe(0);
    expect(await kvPlaneReachable()).toBe(true);

    // Finding #1 (Phase 1 succeeds, Phase 2 fails): Retry after hosts recover;
    // owner.suspend() fails on the mid-delete serving deployment -> Phase 3 KV server stays up!
    failActorClose = false;
    failWorkflowClose = false;
    await expect(workers.close()).rejects.toThrow("transient owner suspend failure");
    expect(ownerSuspendCount).toBe(1);
    expect(ownerCloseCount).toBe(0);
    expect(await kvPlaneReachable()).toBe(true);
    // Final idempotent workflowHost.close() also ran cleanly when Phase 1 succeeded.
    expect(workflowCloseCalls).toBe(3);

    // Finding #1 + #3 (Phase 2 recovers): Retry succeeds -> mid-delete serving deployment is
    // suspended (never closed!), and Phase 3 stops the KV private-plane server!
    failOwnerSuspend = false;
    await workers.close();
    expect(ownerSuspendCount).toBe(2);
    expect(ownerCloseCount).toBe(0);
    expect(await kvPlaneReachable()).toBe(false);

    // Finding #5a: observeWorkflowInstanceCounts rejects mismatched targetKey, mismatched space,
    // and closed composition fail-closed with { kind: "unknown" }.
    wfBootWorkers = composeSelfhostV1WorkerBackends({
      sql,
      targetKey: TARGET_KEY,
      clock,
      workerdBinary: "/usr/local/bin/workerd-fake",
      ownerForWorkerUid: fakeOwners.ownerForWorkerUid,
      moduleInspector: validInspector,
      workflowBoot: {
        guardBinary: "/usr/local/bin/workflow-execution-guard-fake",
        maximumRegistrations: 4,
        privateSocketDirectory: socketDir,
      },
    });
    const wfBackend = wfBootWorkers.backends.durableWorkflow;
    expect(wfBackend).toBeDefined();
    if (!wfBackend || !("observe" in wfBackend) || typeof wfBackend.observe !== "function") {
      throw new Error("expected durableWorkflow observe");
    }
    const wfObserve = wfBackend.observe;
    // While open, observe succeeds with live instance counts.
    const openObs = await wfObserve({
      sql,
      objects,
      clock,
      principal: OWNER,
      resource: workflow.resource,
    });
    expect(openObs.observed).toMatchObject({ ready: true });

    // Finding #5b: parseVersionSpecForLedger in ledgerMode === "v1" accepts containerBindings: []
    // and rejects non-empty or non-array containerBindings fail-closed!
    const versionOps = await sql.query(
      "SELECT id FROM tf_v1_operations WHERE resource_uid = ? AND action = 'create' AND status = 'succeeded' LIMIT 1",
      [version.resource.uid],
    );
    const deployOps = await sql.query(
      "SELECT id FROM tf_v1_operations WHERE resource_uid = ? AND action = 'create' AND status = 'succeeded' LIMIT 1",
      [deploy.resource.uid],
    );
    const canonicalVersionId = `v2-${createHash("sha256")
      .update(`${version.resource.uid}\u00001`)
      .digest("hex")}`;
    const forwardBoot = createV2WorkflowForwardBoot({
      sql,
      targetKey: TARGET_KEY,
      privateSocketDirectory: socketDir,
      ledgerMode: "v1",
      authority: {
        async resolveCurrentBinding(_claim, bindingName) {
          if (bindingName !== "REV") return null;
          return {
            tenantId: OWNER.principal,
            workflowResourceUid: workflow.resource.uid,
            workerUid: worker.resource.uid,
            vector: "rev-vec",
          };
        },
      },
      instances: {
        create: async () => ({ id: "i1", status: "queued" }),
        get: async () => ({ id: "i1", status: "queued" }),
        status: async () => ({ status: "queued" }),
        sendEvent: async () => undefined,
        terminate: async () => undefined,
      },
    });
    const inc = forwardBoot.openIncarnation({
      workerUid: worker.resource.uid,
      sourceOperationId: String(deployOps[0]?.id ?? ""),
      scriptName: `worker-${worker.resource.uid}`,
      eventToken: randomBytes(32).toString("hex"),
    });
    const grant = await inc.issueBinding(
      {
        principal: OWNER.principal,
        space: "alice",
        targetKey: TARGET_KEY,
        workerUid: worker.resource.uid,
        workerVersionUid: version.resource.uid,
        workerVersionOperationId: String(versionOps[0]?.id ?? ""),
        nativeVersionId: canonicalVersionId,
        bindings: [{ name: "REV", resourceUid: workflow.resource.uid }],
      },
      "REV",
    );
    if (!grant) throw new Error("expected workflow binding grant");
    const projected = await projectV2WorkflowForward({
      workerUid: worker.resource.uid,
      versionUid: version.resource.uid,
      sourceOperationId: String(versionOps[0]?.id ?? ""),
      nativeVersionId: canonicalVersionId,
      principal: OWNER.principal,
      declarations: [{ name: "REV", resource: { resourceUid: workflow.resource.uid } }],
      grants: [grant],
    });
    const pub = {
      script: `worker-${worker.resource.uid}`,
      workerResourceUid: worker.resource.uid,
      workerVersionResourceUid: version.resource.uid,
      versionId: canonicalVersionId,
      snapshotDigest: projected.snapshotDigest,
      bindings: projected.bindings.map((binding, index) => ({
        ...binding,
        serviceName: `__takoserver_v2_workflow_${index}`,
      })),
    };
    const origSpecRow = await sql.query(
      "SELECT confirmed_spec_json FROM tf_v1_resources WHERE uid = ?",
      [version.resource.uid],
    );
    const origSpec = JSON.parse(String(origSpecRow[0]?.confirmed_spec_json ?? "{}")) as Record<
      string,
      unknown
    >;

    // Non-empty containerBindings must be rejected fail-closed!
    await sql.run("UPDATE tf_v1_resources SET confirmed_spec_json = ? WHERE uid = ?", [
      JSON.stringify({
        ...origSpec,
        containerBindings: [{ name: "BOX", resource: { resourceUid: "ctr-1" } }],
      }),
      version.resource.uid,
    ]);
    await expect(inc.workflowForwardLifecycle.reserve([pub])).rejects.toThrow();

    // Non-array containerBindings must also be rejected fail-closed!
    await sql.run("UPDATE tf_v1_resources SET confirmed_spec_json = ? WHERE uid = ?", [
      JSON.stringify({ ...origSpec, containerBindings: "invalid" }),
      version.resource.uid,
    ]);
    await expect(inc.workflowForwardLifecycle.reserve([pub])).rejects.toThrow();

    // Explicit empty containerBindings: [] is accepted cleanly!
    await sql.run("UPDATE tf_v1_resources SET confirmed_spec_json = ? WHERE uid = ?", [
      JSON.stringify({ ...origSpec, containerBindings: [] }),
      version.resource.uid,
    ]);
    const lease = await inc.workflowForwardLifecycle.reserve([pub]);
    await lease.release();
    await inc.close();

    // After closing wfBootWorkers, observeWorkflowInstanceCounts returns { kind: "unknown" }
    // causing observeV1DurableWorkflow to fail closed!
    await wfBootWorkers.close();
    await expect(
      wfObserve({
        sql,
        objects,
        clock,
        principal: OWNER,
        resource: workflow.resource,
      }),
    ).rejects.toThrow(/unavailable/iu);
  } finally {
    await wfBootWorkers?.close().catch(() => undefined);
    await workers?.close().catch(() => undefined);
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
