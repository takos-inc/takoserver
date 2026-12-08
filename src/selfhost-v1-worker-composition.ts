import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ACTOR_ABI_INTERFACE_REFS } from "./actor-abi-ref.ts";
import { bytesDigest, canonicalJson } from "./json.ts";
import type { Clock, JsonObject, Row, Sql } from "./ports.ts";
import {
  createSelfhostV2KvBindingBroker,
  type SelfhostV2KvBindingBrokerOptions,
  type V2KvBindingGrant,
} from "./providers/selfhost-v2-kv-binding-broker.ts";
import {
  createSelfhostV2ObjectBucketBindingBroker,
  type SelfhostV2ObjectBucketBindingBrokerOptions,
  type V2ObjectBucketBindingGrant,
} from "./providers/selfhost-v2-object-bucket-binding-broker.ts";
import {
  createSelfhostV2QueueProducerBroker,
  type V2QueueProducerBindingGrant,
  type V2QueueProducerBindingResolution,
} from "./providers/selfhost-v2-queue-producer-broker.ts";
import {
  createV2QueueSettlementAuthority,
  createV2QueueSettlementEndpoint,
  type V2QueueDispatchGrant,
} from "./providers/selfhost-v2-queue-transport.ts";
import {
  createSelfhostV2SqliteBindingBroker,
  type V2SqliteBindingBrokerOptions,
  type V2SqliteBindingGrant,
} from "./providers/selfhost-v2-sqlite-binding-broker.ts";
import {
  SELFHOST_DATA_PLANE_KV_PATH,
  SELFHOST_DATA_PLANE_OBJECTS_PATH,
  SELFHOST_V2_OBJECT_BUCKET_BINDING_PATH,
} from "./providers/selfhost-worker-wrapper.ts";
import { createQueueCustody, type QueueCustody } from "./queue-custody.ts";
import type {
  ActorExecutionGraph,
  ActorExecutionRealization,
  ActorGraphAuthority,
  ActorIncarnationRetirement,
} from "./selfhost-actor-graph-authority.ts";
import { createSelfhostV2QueueScheduler } from "./selfhost-v2-queue-scheduler.ts";
import { createSelfhostV2QueueWorkerCapability } from "./selfhost-v2-queue-worker-capability.ts";
import type {
  SelfhostWorkerEndpointRouteReader,
  SelfhostWorkerEndpointRouteRecord,
  V2WorkerEndpointAddress,
} from "./selfhost-v2-worker-endpoint-frontend.ts";
import { selectSelfhostWeightedVersion } from "./selfhost-weighted-deployment.ts";
import {
  createV1ActorNamespaceBackend,
  observeV1ActorNamespace,
  type V1ActorNamespaceCounts,
  type V1ActorNamespaceRuntimePort,
} from "./takoform-v1/actor-namespace-backend.ts";
import { createV1ActorNamespaceSqlGraphReader } from "./takoform-v1/actor-namespace-sql-graph.ts";
import { EDGE_FORM_URLS } from "./takoform-v1/edge-catalog.ts";
import { isEdgeCron } from "./takoform-v1/edge-cron.ts";
import { edgeBackendSpace } from "./takoform-v1/edge-forms.ts";
import {
  createV1ModuleWorkerBackend,
  observeV1ModuleWorker,
} from "./takoform-v1/module-worker-backend.ts";
import {
  type TakoformV1CustomBackendOption,
  type TakoformV1NativeBackendOptions,
  v1QueueId,
} from "./takoform-v1/native-backends.ts";
import { temporarilyUnavailable } from "./takoform-v1/problem.ts";
import { isIdentifier, isPlainObject, ownGet } from "./takoform-v1/validation.ts";
import {
  createV1WorkerCronTriggerBackend,
  nextEdgeCronMatchAt,
  observeV1WorkerCronTrigger,
} from "./takoform-v1/worker-cron-trigger-backend.ts";
import {
  admitV1WorkerInvocation,
  authorizeV1WorkerInvocationSend,
  claimV1WorkerCronMatch,
  completeV1WorkerCronMatch,
  confirmV1WorkerNativeEffect,
  countActiveV1WorkerInvocations,
  fenceExpiredV1WorkerInvocations,
  listV1WorkerNativeEffectsForResource,
  markV1WorkerCronMatchDispatched,
  markV1WorkerNativeDeletionDeleted,
  readV1WorkerVersionConfiguredInputs,
  recordV1WorkerNativeEffectIntent,
  renewV1WorkerInvocationLease,
  retireV1WorkerInvocation,
  sealV1WorkerVersionConfiguredInputs,
  stageV1WorkerNativeDeletion,
} from "./takoform-v1/worker-native-effects.ts";
import {
  hasLiveV1InboundReferences,
  ownsV1OperationClaim,
  readActiveV1WorkerDeployment,
  readConfirmedV1Resource,
  readV1ArtifactManifestAndDigests,
  resolveV1WorkerVersionGraph,
  V1_WORKER_BINDING_FORM_URLS,
  type V1ConfirmedResource,
  type V1WorkerBindingKey,
} from "./takoform-v1/worker-publication-state.ts";
import {
  applyTakoformV1CustodySchema,
  applyTakoformV1StatefulSchema,
  applyTakoformV1WorkersSchema,
} from "./takoform-v1/worker-schema.ts";
import {
  createV1DurableWorkflowBackend,
  observeV1DurableWorkflow,
  type V1WorkflowInstanceCounts,
  type V1WorkflowRegistrationInput,
  type V1WorkflowRuntimePort,
} from "./takoform-v1/workflow-backend.ts";
import { createV2ActorForwardBoot } from "./takoform-v2/actor-forward-runtime.ts";
import { parseAtLeastOnceQueueSpec } from "./takoform-v2/forms/at-least-once-queue.ts";
import { parseQueueConsumerSpec } from "./takoform-v2/forms/queue-consumer.ts";
import {
  createStaticAssetBundleCustody,
  type StaticAssetBundleCustody,
} from "./takoform-v2/forms/static-asset-bundle-backend.ts";
import {
  createWorkerBundleCustody,
  type WorkerBundleCustody,
} from "./takoform-v2/forms/worker-bundle-backend.ts";
import {
  parseWorkerDeploymentSpec,
  parseWorkerEndpointSpec,
  parseWorkerVersionSpec,
  WORKER_DEPLOYMENT_FORM_URL,
  WORKER_ENDPOINT_FORM_URL,
  WORKER_VERSION_FORM_URL,
  type WorkerDeploymentSpec,
  type WorkerEndpointSpec,
  type WorkerVersionSpec,
} from "./takoform-v2/forms/worker-specs.ts";
import type { V2Backend, V2BackendResult, V2Execution } from "./takoform-v2/types.ts";
import { snapshotV2WorkerPrivateInputs } from "./takoform-v2/worker-code-eligibility.ts";
import type {
  V2EndpointRouteAbsenceObservation,
  V2EndpointTlsObservation,
} from "./takoform-v2/worker-endpoint-backend.ts";
import type {
  V2WorkerCurrentServingIdentity,
  V2WorkerCurrentServingResolution,
  V2WorkerPublicationResolution,
  V2WorkerPublicationSnapshot,
  V2WorkerVersionMaterials,
} from "./takoform-v2/worker-publication-state.ts";
import type { V2CodeConfiguredInputReader } from "./takoform-v2/worker-version-configured-input-reader.ts";
import type {
  createV2WorkerVersionConfiguredInputSealer,
  V2WorkerVersionSealedInputs,
} from "./takoform-v2/worker-version-configured-inputs.ts";
import type { V2WorkflowBindingClaim } from "./takoform-v2/workflow-binding-authority.ts";
import { createV2WorkflowForwardBoot } from "./takoform-v2/workflow-binding-boot.ts";
import { createV2WorkflowForwardRuntime } from "./takoform-v2/workflow-forward-runtime.ts";
import { createV2WorkflowNativeSelection } from "./takoform-v2/workflow-native-selection.ts";
import type { WorkerModuleSemanticInspector } from "./worker-module-inspection-contract.ts";
import type { WorkerdPublicationIdentity } from "./workerd-runtime.ts";
import { createWorkerdWorkerModuleInspector } from "./workerd-worker-module-inspector.ts";
import {
  type OpenWorkerdWorkerRuntimeOwnerOptions,
  openWorkerdWorkerRuntimeOwner,
  type WorkerdWorkerRuntimeOwner,
} from "./workerd-worker-runtime-owner.ts";
import { createWorkflowDueScheduler } from "./workflow/workflow-due-scheduler.ts";
import { createWorkflowRuntime, type WorkflowRunOutcome } from "./workflow/workflow-execution.ts";
import { createV2WorkflowResourceAuthority } from "./workflow/workflow-v2-resource-authority.ts";
import { createWorkerdWorkflowExecutionHost } from "./workflow-runtime-workerd.ts";

export const SELFHOST_V1_WORKER_VERSION_BACKEND_ID = "selfhost-v1-worker-version-workerd-v1";
export const SELFHOST_V1_WORKER_DEPLOYMENT_BACKEND_ID = "selfhost-v1-worker-deployment-workerd-v1";
export const SELFHOST_V1_WORKER_ENDPOINT_BACKEND_ID = "selfhost-v1-worker-endpoint-workerd-v1";

const OPERATION_MARKER = "takoserver-v2-operation:";
const RESOURCE_UID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const MINUTE_MS = 60_000;
const INVOCATION_LEASE_MS = 60_000;
const CRON_POLL_LIMIT = 64;
const DEFAULT_CRON_POLL_MS = 1_000;
const DEFAULT_QUEUE_POLL_MS = 1_000;
const DEFAULT_WORKFLOW_POLL_MS = 1_000;

const ZERO_WORKFLOW_COUNTS: V1WorkflowInstanceCounts = Object.freeze({
  queued: 0,
  running: 0,
  sleeping: 0,
  waiting: 0,
  complete: 0,
  errored: 0,
  terminated: 0,
});

type ConfiguredInputSealer = ReturnType<typeof createV2WorkerVersionConfiguredInputSealer>;

export type SelfhostV1WorkerRuntimeOwner = Pick<
  WorkerdWorkerRuntimeOwner,
  | "workerResourceUid"
  | "execute"
  | "observeServing"
  | "observeRetirement"
  | "observeScheduledCapability"
  | "observeQueueServingCapability"
  | "observeVersionTarget"
  | "observeQueueTarget"
  | "invokeScheduled"
  | "invokeQueue"
  | "fetch"
  | "connectWebSocket"
  | "health"
  | "suspend"
  | "close"
> &
  Partial<
    Pick<
      WorkerdWorkerRuntimeOwner,
      | "completeActorRestore"
      | "dispatchServiceBinding"
      | "acquireServiceBindingRequest"
      | "observeActorGraph"
      | "acquireActorVersionPrivateBindings"
      | "selectWorkflowExecution"
    >
  >;

export interface SelfhostV1WorkerEndpointPorts {
  assignHostname(input: {
    readonly resourceUid: string;
    readonly space: string;
    readonly name: string;
  }): string;
  observeTls(
    input: V2WorkerEndpointAddress,
    execution: V2Execution,
  ): Promise<V2EndpointTlsObservation>;
  observeRouteAbsent?(
    input: V2WorkerEndpointAddress,
    execution: V2Execution,
  ): Promise<V2EndpointRouteAbsenceObservation>;
}

export interface SelfhostV1ActorHostPort {
  registerNamespace(scope: {
    readonly tenantId: string;
    readonly namespaceResourceUid: string;
  }): Promise<void>;
  hasNamespace(scope: {
    readonly tenantId: string;
    readonly namespaceResourceUid: string;
  }): Promise<boolean>;
  namespaceEmpty(scope: {
    readonly tenantId: string;
    readonly namespaceResourceUid: string;
  }): Promise<boolean>;
  forgetNamespace(scope: {
    readonly tenantId: string;
    readonly namespaceResourceUid: string;
  }): Promise<void>;
  namespaceAbsent(scope: {
    readonly tenantId: string;
    readonly namespaceResourceUid: string;
  }): Promise<boolean>;
  fetch?: Parameters<typeof createV2ActorForwardBoot>[0]["physical"]["fetch"];
  reserveDuplex?: Parameters<typeof createV2ActorForwardBoot>[0]["physical"]["reserveDuplex"];
  quiesceIncarnation?(
    input: ActorIncarnationRetirement,
    authorizedWithdrawal: (scope: {
      readonly tenantId: string;
      readonly namespaceResourceUid: string;
    }) => Promise<boolean>,
  ): Promise<void>;
  observeNamespaceRuntime?(
    scope: { readonly tenantId: string; readonly namespaceResourceUid: string },
    signal: AbortSignal,
  ): Promise<
    | { readonly kind: "unknown" }
    | {
        readonly kind: "confirmed";
        readonly activeActorCount: number;
        readonly pendingAlarmCount: number;
        readonly openSocketCount: number;
      }
  >;
  close?(): Promise<void>;
}

export interface SelfhostV1WorkflowHostPort {
  registerWorkflow(
    input: V1WorkflowRegistrationInput,
  ): Promise<"registered" | "continue" | "unknown">;
  unregisterWorkflow(
    input: V1WorkflowRegistrationInput,
  ): Promise<"unregistered" | "continue" | "unknown">;
  observeWorkflowInstanceCounts?(input: {
    readonly principal: string;
    readonly space: string;
    readonly workflowUid: string;
    readonly workerUid: string;
    readonly className: string;
    readonly targetKey: string;
  }): Promise<
    | { readonly ready?: boolean; readonly instanceCounts: V1WorkflowInstanceCounts }
    | { readonly kind: "unknown" }
  >;
  pollDue?(): Promise<unknown>;
  close?(): Promise<void>;
}

/** Real guarded Workflow execution + Unix-socket forwarding boot configuration for v1 self-host. */
export interface SelfhostV1WorkflowBootConfig {
  readonly guardBinary: string;
  readonly maximumRegistrations: number;
  readonly privateSocketDirectory: string;
  readonly temporaryRoot?: string;
  readonly leaseMs?: number;
  readonly dataPlaneAddress?: () => string;
  readonly randomId?: () => string;
  readonly waitUntil?: (epochMs: number, signal: AbortSignal) => Promise<void>;
}

export interface SelfhostV1BindingPlaneCapabilities {
  readonly kv?: boolean;
  readonly objectBucket?: boolean;
  readonly sqlite?: boolean;
  readonly queueProducer?: boolean;
}

export interface SelfhostV1PrivatePlaneOptions {
  readonly kv?: {
    readonly store: SelfhostV2KvBindingBrokerOptions["store"];
    readonly signingKey: Uint8Array;
    readonly privatePort: number;
  };
  readonly objectBucket?: {
    readonly store: SelfhostV2ObjectBucketBindingBrokerOptions["store"];
    readonly signingKey: Uint8Array;
    readonly privatePort: number;
  };
  readonly sqlite?: {
    readonly store: V2SqliteBindingBrokerOptions["store"];
    readonly signingKey: Uint8Array;
    readonly stagingRoot: string;
    readonly privatePort: number;
  };
  readonly queue?: {
    readonly signingKey: Uint8Array;
    readonly privatePort: number;
  };
  readonly queueProducer?: {
    readonly signingKey: Uint8Array;
    readonly privatePort: number;
  };
}

export interface ComposeSelfhostV1WorkerBackendsOptions {
  readonly sql: Sql;
  readonly targetKey: string;
  readonly clock?: Clock;
  /** Real self-host workerd binary; null when only injected owners/inspector are used in tests. */
  readonly workerdBinary?: string | null;
  /** Durable owner state root for real WorkerdWorkerRuntimeOwner instances. */
  readonly rootDirectory?: string;
  /** Private directory for one-shot workerd module inspections. */
  readonly moduleInspectionRoot?: string;
  /** Optional runtime-input sealing keyring for WorkerVersion privateInputs. */
  readonly configuredInputSealer?: ConfiguredInputSealer;
  /** Optional Takoform v1 private-inputs AES-256-GCM key bytes (32 bytes) for restart readback. */
  readonly privateInputsSealKey?: Uint8Array;
  /** Optional worker endpoint ports (requires TLS on TCP 443 + workerEndpointSuffix). */
  readonly endpointPorts?: SelfhostV1WorkerEndpointPorts;
  /** Optional canonical worker endpoint DNS suffix (used when deriving hostnames without boot). */
  readonly workerEndpointSuffix?: string;
  /** Optional QueueCustody + settlement enabling QueueConsumer delivery. */
  readonly queueCustody?: QueueCustody;
  /** Enable QueueConsumer Form & delivery loop (requires queueCustody or creates one). */
  readonly enableQueueConsumer?: boolean;
  /** Optional private data-plane brokers for real workerd execution. */
  readonly privatePlanes?: SelfhostV1PrivatePlaneOptions;
  /**
   * Optional explicit binding-plane capability flags (for injected test owners
   * without starting real private-plane HTTP servers). When omitted, each
   * binding plane is enabled strictly by the matching `privatePlanes.*` entry.
   */
  readonly bindingPlaneCapabilities?: SelfhostV1BindingPlaneCapabilities;
  /** Optional self-host Actor execution host; enables ActorNamespace Form only when Actor forwarding + retirement are also wired. */
  readonly actorHost?: SelfhostV1ActorHostPort;
  /** Private Unix socket root used to wire real v1 Actor forwarding brokers onto workerd owners. */
  readonly actorForwardSocketDirectory?: string;
  /** Optional explicit Actor forwarding boot (e.g. injected test double). */
  readonly v2ActorForward?: OpenWorkerdWorkerRuntimeOwnerOptions["v2ActorForward"];
  /** Optional explicit Actor retirement quiescer (e.g. injected test double). */
  readonly v2ActorRetirement?: OpenWorkerdWorkerRuntimeOwnerOptions["v2ActorRetirement"];
  /** Optional self-host Workflow execution host; enables DurableWorkflow Form only when real register/unregister + v2WorkflowForward are also wired. */
  readonly workflowHost?: SelfhostV1WorkflowHostPort;
  /** Required alongside `workflowHost` to advertise DurableWorkflow and forward workflow bindings to workerd. */
  readonly v2WorkflowForward?: OpenWorkerdWorkerRuntimeOwnerOptions["v2WorkflowForward"];
  /**
   * Optional real guarded Workflow boot config (guardBinary + socket root + workerdBinary).
   * Builds BOTH the real `SelfhostWorkflowExecutionHost` (`registerWorkflow`, `unregisterWorkflow`,
   * `observeWorkflowInstanceCounts`, `pollDue`, `close`) AND the real `v2WorkflowForward`
   * Unix-socket broker bound to Takoform v1 SQL custody. Mutually exclusive with injected
   * `workflowHost` / `v2WorkflowForward`.
   */
  readonly workflowBoot?: SelfhostV1WorkflowBootConfig;
  /** Optional pre-built WorkerBundle custody (defaults to read-only v1 custody over sql). */
  readonly bundleCustody?: WorkerBundleCustody;
  /** Optional pre-built StaticAssetBundle custody (defaults to read-only v1 custody over sql). */
  readonly assetCustody?: StaticAssetBundleCustody;
  /** Optional test/custom module inspector (defaults to workerd module inspector). */
  readonly moduleInspector?: WorkerModuleSemanticInspector;
  /** Optional test/custom owner factory (defaults to openWorkerdWorkerRuntimeOwner). */
  readonly ownerForWorkerUid?: (workerUid: string) => Promise<SelfhostV1WorkerRuntimeOwner>;
  /** Optional test/custom queue settlement capability minter. */
  readonly mintQueueCapability?: (grant: V2QueueDispatchGrant) => string;
  /** Optional test/custom queue renewal interval in milliseconds. */
  readonly queueRenewalIntervalMillis?: number;
}

export interface SelfhostV1WorkerBackendsSelection {
  readonly moduleWorker: NonNullable<TakoformV1NativeBackendOptions["moduleWorker"]>;
  readonly workerVersion: TakoformV1CustomBackendOption;
  readonly workerDeployment: TakoformV1CustomBackendOption;
  readonly workerCronTrigger: NonNullable<TakoformV1NativeBackendOptions["workerCronTrigger"]>;
  readonly workerEndpoint?: TakoformV1CustomBackendOption;
  readonly queueConsumer?: NonNullable<TakoformV1NativeBackendOptions["queueConsumer"]>;
  readonly actorNamespace?: NonNullable<TakoformV1NativeBackendOptions["actorNamespace"]>;
  readonly durableWorkflow?: NonNullable<TakoformV1NativeBackendOptions["durableWorkflow"]>;
}

export interface SelfhostV1WorkerOwnerHealth {
  readonly owners: number;
  readonly serving: number;
  readonly unavailable: number;
  readonly idle: number;
}

export interface SelfhostV1WorkerComposition {
  readonly backends: SelfhostV1WorkerBackendsSelection;
  /** Build a backend selection with an attached HTTPS endpoint boot (honest catalog filtering). */
  backendsWithEndpoint(
    endpointPorts: SelfhostV1WorkerEndpointPorts | undefined,
  ): SelfhostV1WorkerBackendsSelection;
  readonly routeReader: SelfhostWorkerEndpointRouteReader;
  readonly endpointPublicationState: V1WorkerPublicationState;
  ownerForWorkerUid(workerUid: string): Promise<SelfhostV1WorkerRuntimeOwner>;
  restoreOwners(): Promise<readonly string[]>;
  pollCronDue(): Promise<number>;
  pollQueueDue(): Promise<number>;
  pollWorkflowDue(): Promise<void>;
  runWorkflowOnce?(
    scope: { readonly tenantId: string; readonly workflowResourceUid: string },
    instanceId: string,
  ): Promise<WorkflowRunOutcome>;
  observeOwnerHealth(): SelfhostV1WorkerOwnerHealth;
  startBackgroundLoops(options?: {
    readonly cronIntervalMs?: number;
    readonly queueIntervalMs?: number;
    readonly workflowIntervalMs?: number;
    readonly onError?: (lane: string, cause: unknown) => void;
  }): void;
  close(): Promise<void>;
}

export interface V1WorkerPublicationState {
  resolve(input: {
    execution: V2Execution;
    incumbentSourceOperationId?: string;
  }): Promise<V2WorkerPublicationResolution>;
  resolveCurrentServing(input: {
    readonly workerUid: string;
    readonly targetKey: string;
    readonly sourceOperationId: string;
    readonly expectedIdentity: WorkerdPublicationIdentity;
  }): Promise<V2WorkerCurrentServingResolution>;
  resolveCommittedServingForBootRecovery(input: {
    readonly workerUid: string;
    readonly targetKey: string;
    readonly sourceOperationId: string;
    readonly expectedIdentity: WorkerdPublicationIdentity;
    readonly neverServedOperation: (operationId: string) => boolean;
  }): Promise<V2WorkerCurrentServingResolution>;
}

/** Apply all additive v1 worker/stateful/custody schemas idempotently. */
export async function applySelfhostV1WorkerSchemas(sql: Sql): Promise<void> {
  await applyTakoformV1CustodySchema(sql);
  await applyTakoformV1WorkersSchema(sql);
  await applyTakoformV1StatefulSchema(sql);
}

/** Deterministic portless HTTPS hostname under the configured WorkerEndpoint suffix. */
export function deriveSelfhostV1WorkerEndpointHostname(
  resourceUid: string,
  suffix: string,
): string {
  if (!RESOURCE_UID.test(resourceUid)) {
    throw new TypeError("self-host v1 WorkerEndpoint requires a canonical Resource UID");
  }
  const normalizedSuffix = suffix.trim().toLowerCase().replace(/\.$/u, "");
  if (!normalizedSuffix) {
    throw new TypeError("self-host v1 WorkerEndpoint requires a non-empty DNS suffix");
  }
  const label = `v1-${resourceUid.replaceAll("-", "")}`;
  const hostname = `${label}.${normalizedSuffix}`;
  if (label.length > 63 || hostname.length > 253) {
    throw new TypeError("self-host v1 WorkerEndpoint hostname exceeds DNS limits");
  }
  return hostname;
}

function parseJsonObject(raw: unknown): JsonObject | null {
  if (typeof raw !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? (parsed as JsonObject) : null;
  } catch {
    return null;
  }
}

function v1TargetKeyFromBackendId(backendId: unknown): string | null {
  if (typeof backendId !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(backendId);
    if (
      Array.isArray(parsed) &&
      parsed.length === 3 &&
      parsed[0] === "v2" &&
      typeof parsed[1] === "string" &&
      typeof parsed[2] === "string" &&
      parsed[2].length > 0
    ) {
      return parsed[2];
    }
    return null;
  } catch {
    return null;
  }
}

function v1BackendIdName(backendId: unknown): string | null {
  if (typeof backendId !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(backendId);
    if (
      Array.isArray(parsed) &&
      parsed.length === 3 &&
      parsed[0] === "v2" &&
      typeof parsed[1] === "string"
    ) {
      return parsed[1];
    }
    return null;
  } catch {
    return null;
  }
}

function ownerDirectoryKey(workerUid: string): string {
  return `v1w-${createHash("sha256").update(workerUid).digest("hex").slice(0, 32)}`;
}

function projectV1WorkerVersionSpecToV2(v1Spec: JsonObject):
  | { readonly ok: true; readonly spec: WorkerVersionSpec }
  | {
      readonly ok: false;
      readonly code: "binding_unavailable" | "bundle_invalid";
      readonly message: string;
    } {
  const rawContainers = ownGet(v1Spec, "containerBindings");
  if (Array.isArray(rawContainers) && rawContainers.length > 0) {
    return {
      ok: false,
      code: "binding_unavailable",
      message: "Container bindings are not supported on self-host workerd Workers.",
    };
  }
  const stripped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(v1Spec)) {
    if (key === "containerBindings") continue;
    stripped[key] = value;
  }
  try {
    return { ok: true, spec: parseWorkerVersionSpec(stripped) };
  } catch (error) {
    return {
      ok: false,
      code: "bundle_invalid",
      message: error instanceof Error ? error.message : "Invalid WorkerVersion spec.",
    };
  }
}

function readOnlyArtifactSource() {
  return {
    read: () => Promise.reject(new Error("Read-only v1 artifact custody")),
  };
}

function hasHttpCapability(spec: WorkerVersionSpec): boolean {
  return spec.handlers.includes("fetch") || spec.assets !== undefined;
}

function sortedSelectedVersions(
  versions: WorkerDeploymentSpec["versions"],
): readonly { readonly resourceUid: string; readonly weight: number }[] {
  return [...versions]
    .map((item) => ({ resourceUid: item.workerVersion.resourceUid, weight: item.weight }))
    .sort((left, right) =>
      left.resourceUid < right.resourceUid ? -1 : left.resourceUid > right.resourceUid ? 1 : 0,
    );
}

async function unusedPrivatePort(excluded: Set<number>): Promise<number> {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const reservation = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(null, { status: 503 }),
    });
    const port = Number(reservation.port);
    await reservation.stop(true);
    if (Number.isSafeInteger(port) && port > 0 && !excluded.has(port)) {
      excluded.add(port);
      return port;
    }
  }
  throw new Error("v1 Worker private listener allocation unavailable");
}

function versionNativeIdentity(resourceUid: string, generation: number): string {
  return `v1w-ver-${resourceUid.replaceAll("-", "")}-g${generation}`;
}

function deploymentNativeIdentity(resourceUid: string, generation: number): string {
  return `v1w-dep-${resourceUid.replaceAll("-", "")}-g${generation}`;
}

function endpointNativeIdentity(resourceUid: string, generation: number): string {
  return `v1w-ep-${resourceUid.replaceAll("-", "")}-g${generation}`;
}

async function readConfirmedV1ResourceForTarget(
  sql: Sql,
  input: {
    readonly principal: string;
    readonly targetKey: string;
    readonly uid: string;
    readonly formUrl: string;
  },
): Promise<V1ConfirmedResource | null> {
  const resource = await readConfirmedV1Resource(sql, {
    principal: input.principal,
    uid: input.uid,
    formUrl: input.formUrl,
  });
  if (!resource || resource.phase === "deleting") return null;
  if (v1TargetKeyFromBackendId(resource.backendId) !== input.targetKey) return null;
  return resource;
}

async function readV1ResourceByUid(
  sql: Sql,
  input: { readonly uid: string; readonly formUrl: string; readonly targetKey: string },
): Promise<Row | null> {
  const rows = await sql.query(
    `SELECT uid, principal, form_url, name, generation, confirmed_generation,
            spec_json, confirmed_spec_json, observed_json, output_json,
            phase, last_operation, busy_operation, backend_id, target_key,
            deleted_at
     FROM tf_v1_resources
     WHERE uid = ? AND form_url = ?
     LIMIT 1`,
    [input.uid, input.formUrl],
  );
  const row = rows[0];
  if (!row) return null;
  if (v1TargetKeyFromBackendId(row.backend_id) !== input.targetKey) return null;
  return row;
}

async function readV1OperationSucceeded(
  sql: Sql,
  operationId: string,
): Promise<{
  readonly id: string;
  readonly resourceUid: string;
  readonly principal: string;
  readonly formUrl: string;
  readonly action: string;
  readonly generation: number;
  readonly acceptedSpecJson: string;
} | null> {
  const rows = await sql.query(
    `SELECT op.id, op.resource_uid, op.principal, r.form_url, op.action, op.generation, op.accepted_spec_json
     FROM tf_v1_operations op
     JOIN tf_v1_resources r ON r.uid = op.resource_uid AND r.principal = op.principal
     WHERE op.id = ? AND op.status = 'succeeded' AND op.effect = 'complete'
     LIMIT 1`,
    [operationId],
  );
  const row = rows[0];
  if (
    !row ||
    typeof row.id !== "string" ||
    typeof row.resource_uid !== "string" ||
    typeof row.principal !== "string" ||
    typeof row.form_url !== "string" ||
    typeof row.action !== "string" ||
    typeof row.generation !== "number" ||
    typeof row.accepted_spec_json !== "string"
  ) {
    return null;
  }
  return {
    id: row.id,
    resourceUid: row.resource_uid,
    principal: row.principal,
    formUrl: row.form_url,
    action: row.action,
    generation: row.generation,
    acceptedSpecJson: row.accepted_spec_json,
  };
}

async function readV1ConfirmedVersionLastSucceededOperationId(
  sql: Sql,
  version: V1ConfirmedResource,
): Promise<string | null> {
  const rows = await sql.query(
    `SELECT id FROM tf_v1_operations
     WHERE resource_uid = ? AND principal = ? AND generation = ?
       AND action IN ('create', 'update') AND status = 'succeeded'
     ORDER BY id DESC LIMIT 1`,
    [version.uid, version.principal, version.confirmedGeneration],
  );
  return typeof rows[0]?.id === "string" ? rows[0].id : null;
}

function bindingTargetReady(bindingKind: V1WorkerBindingKey, observed: JsonObject): boolean {
  switch (bindingKind) {
    case "kvBindings":
      return observed.namespaceExists === true;
    case "bucketBindings":
      return observed.bucketExists === true;
    case "sqliteBindings":
      return observed.databaseExists === true;
    case "queueProducerBindings":
      return observed.queueExists === true;
    case "serviceBindings":
      return true;
    case "actorBindings":
      return observed.ready === true;
    case "workflowBindings":
      return observed.ready === true;
    case "containerBindings":
      return false;
  }
}

async function unsealV1ConfirmedPrivateInputs(
  sql: Sql,
  sealKey: Uint8Array,
  principal: string,
  resourceUid: string,
): Promise<Readonly<Record<string, string>> | null> {
  const rows = await sql.query(
    `SELECT sealed_json FROM tf_v1_private_inputs
     WHERE principal = ? AND resource_uid = ? AND slot = 'confirmed'
     LIMIT 1`,
    [principal, resourceUid],
  );
  const raw = rows[0]?.sealed_json;
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw) as { iv?: unknown; ciphertext?: unknown };
    if (typeof parsed.iv !== "string" || typeof parsed.ciphertext !== "string") return null;
    const decodeBase64 = (value: string): Uint8Array<ArrayBuffer> => {
      const binary = atob(value);
      const out = new Uint8Array(new ArrayBuffer(binary.length));
      for (let index = 0; index < binary.length; index += 1) {
        out[index] = binary.charCodeAt(index);
      }
      return out;
    };
    const keyBytes = new Uint8Array(new ArrayBuffer(sealKey.byteLength));
    keyBytes.set(sealKey);
    const cryptoKey = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["decrypt"]);
    const clear = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: decodeBase64(parsed.iv),
        additionalData: new TextEncoder().encode(
          JSON.stringify(["tf_v1_private_inputs", principal, resourceUid]),
        ),
      },
      cryptoKey,
      decodeBase64(parsed.ciphertext),
    );
    const decoded: unknown = JSON.parse(new TextDecoder().decode(clear));
    return snapshotV2WorkerPrivateInputs(decoded) ?? null;
  } catch {
    return null;
  }
}

async function readConfirmedEndpointForWorker(
  sql: Sql,
  input: {
    readonly principal: string;
    readonly targetKey: string;
    readonly workerUid: string;
    readonly excludeUid?: string;
  },
): Promise<{
  readonly uid: string;
  readonly generation: number;
  readonly spec: WorkerEndpointSpec;
  readonly output: { readonly hostname: string; readonly url: string };
  readonly lastOperation: string;
} | null> {
  const rows = await sql.query(
    `SELECT uid, generation, confirmed_generation, spec_json, confirmed_spec_json,
            output_json, observed_json, backend_id, last_operation, phase
     FROM tf_v1_resources
     WHERE principal = ? AND form_url = ?
       AND deleted_at IS NULL AND confirmed_generation IS NOT NULL
       AND phase <> 'deleting'
       AND json_extract(confirmed_spec_json, '$.worker.resourceUid') = ?
     ORDER BY uid ASC LIMIT 4`,
    [input.principal, EDGE_FORM_URLS.WorkerEndpoint, input.workerUid],
  );
  const matching = rows.filter(
    (row) =>
      typeof row.uid === "string" &&
      row.uid !== input.excludeUid &&
      v1TargetKeyFromBackendId(row.backend_id) === input.targetKey,
  );
  if (matching.length !== 1) return null;
  const row = matching[0];
  if (
    !row ||
    typeof row.uid !== "string" ||
    typeof row.confirmed_generation !== "number" ||
    typeof row.last_operation !== "string"
  ) {
    return null;
  }
  const specObj = parseJsonObject(row.confirmed_spec_json);
  const outputObj = parseJsonObject(row.output_json);
  if (!specObj || !outputObj) return null;
  if (
    typeof outputObj.hostname !== "string" ||
    typeof outputObj.url !== "string" ||
    outputObj.url !== `https://${outputObj.hostname}/`
  ) {
    return null;
  }
  try {
    return {
      uid: row.uid,
      generation: row.confirmed_generation,
      spec: parseWorkerEndpointSpec(specObj),
      output: { hostname: outputObj.hostname, url: outputObj.url },
      lastOperation: row.last_operation,
    };
  } catch {
    return null;
  }
}

/**
 * Create the Takoform v1 SQL route reader plugged into the shared self-host
 * HTTPS WorkerEndpoint frontend (`createSelfhostV2WorkerEndpointFrontend`).
 */
export function createSelfhostV1WorkerEndpointRouteReader(options: {
  readonly sql: Sql;
  readonly targetKey: string;
  readonly backendId?: string;
}): SelfhostWorkerEndpointRouteReader {
  const { sql, targetKey, backendId = SELFHOST_V1_WORKER_ENDPOINT_BACKEND_ID } = options;
  if (!sql || !targetKey) {
    throw new TypeError("v1 WorkerEndpoint route reader requires SQL and targetKey");
  }
  const expectedBackendResourceId = JSON.stringify(["v2", backendId, targetKey]);

  return {
    formUrl: EDGE_FORM_URLS.WorkerEndpoint,
    backendId,
    async rowsForHostname(
      hostname: string,
      suffix: string,
    ): Promise<readonly SelfhostWorkerEndpointRouteRecord[] | null> {
      try {
        const rows = await sql.query(
          `SELECT r.uid, r.principal, r.form_url, r.backend_id, r.generation,
                  r.confirmed_generation, r.phase, r.spec_json, r.confirmed_spec_json,
                  r.observed_json, r.output_json, r.last_operation, r.busy_operation,
                  r.deleted_at, op.id AS op_id, op.resource_uid AS op_resource_uid,
                  op.principal AS op_principal,
                  op.action AS op_action, op.status AS op_status, op.effect AS op_effect,
                  op.generation AS op_generation, op.accepted_spec_json AS op_accepted_spec_json
           FROM tf_v1_resources r
           JOIN tf_v1_operations op ON op.id = r.last_operation
           WHERE r.form_url = ? AND json_extract(r.output_json, '$.hostname') = ?
           ORDER BY r.uid LIMIT 2`,
          [EDGE_FORM_URLS.WorkerEndpoint, hostname],
        );
        if (rows.length > 1) return null;
        const records: SelfhostWorkerEndpointRouteRecord[] = [];
        for (const row of rows) {
          if (
            typeof row.uid !== "string" ||
            typeof row.principal !== "string" ||
            row.form_url !== EDGE_FORM_URLS.WorkerEndpoint ||
            row.backend_id !== expectedBackendResourceId ||
            typeof row.generation !== "number" ||
            !Number.isSafeInteger(row.generation) ||
            typeof row.last_operation !== "string" ||
            row.op_id !== row.last_operation ||
            row.op_resource_uid !== row.uid ||
            row.op_principal !== row.principal ||
            typeof row.spec_json !== "string" ||
            row.op_accepted_spec_json !== row.spec_json ||
            row.confirmed_spec_json !== row.spec_json
          ) {
            return null;
          }
          const specObj = parseJsonObject(row.spec_json);
          const outputObj = parseJsonObject(row.output_json);
          if (!specObj || !outputObj) return null;
          const parsedSpec = parseWorkerEndpointSpec(specObj);
          const outHostname = outputObj.hostname;
          const outUrl = outputObj.url;
          if (
            Object.keys(outputObj).sort().join(",") !== "hostname,url" ||
            typeof outHostname !== "string" ||
            typeof outUrl !== "string" ||
            outHostname !== hostname ||
            outHostname !== outHostname.toLowerCase() ||
            !outHostname.endsWith(`.${suffix}`) ||
            outHostname.length > 253 ||
            outUrl !== `https://${outHostname}/`
          ) {
            return null;
          }
          const observedObj = parseJsonObject(row.observed_json);
          const active =
            row.deleted_at === null &&
            row.busy_operation === null &&
            row.phase === "idle" &&
            row.confirmed_generation === row.generation &&
            row.op_generation === row.generation &&
            row.op_status === "succeeded" &&
            row.op_effect === "complete" &&
            (row.op_action === "create" || row.op_action === "update") &&
            observedObj?.tlsReady === true &&
            observedObj.activeDeploymentRouteReady === true;
          records.push({
            uid: row.uid,
            principal: row.principal,
            space: edgeBackendSpace(row.principal),
            targetKey,
            generation: row.generation,
            workerUid: parsedSpec.worker.resourceUid,
            spec: parsedSpec,
            address: { hostname: outHostname, url: outUrl },
            operationId: row.last_operation,
            active,
          });
        }
        return records;
      } catch {
        return null;
      }
    },

    async hasOtherLiveHostnameClaim(
      hostname: string,
      execution: Pick<V2Execution, "resourceUid" | "operationId">,
    ): Promise<boolean | null> {
      try {
        const rows = await sql.query(
          `SELECT r.uid FROM tf_v1_resources r
           JOIN tf_v1_operations op ON op.id = r.last_operation
           WHERE r.form_url = ? AND json_extract(r.output_json, '$.hostname') = ?
             AND r.deleted_at IS NULL AND NOT (r.uid = ? AND op.id = ?)
           LIMIT 1`,
          [EDGE_FORM_URLS.WorkerEndpoint, hostname, execution.resourceUid, execution.operationId],
        );
        return rows.length > 0;
      } catch {
        return null;
      }
    },
  };
}

/**
 * Takoform v1 PublicationState adapter for WorkerdWorkerRuntimeOwner, the
 * shared WorkerEndpoint HTTPS frontend, and QueueConsumer serving capability.
 */
export function createSelfhostV1WorkerPublicationState(options: {
  readonly sql: Sql;
  readonly targetKey: string;
  readonly bundleCustody: WorkerBundleCustody;
  readonly assetCustody: StaticAssetBundleCustody;
  readonly assignEndpointHostname?: (input: {
    readonly resourceUid: string;
    readonly space: string;
    readonly name: string;
  }) => string;
  readonly deploymentBackendId?: string;
  readonly endpointBackendId?: string;
}): V1WorkerPublicationState {
  const {
    sql,
    targetKey,
    bundleCustody,
    assetCustody,
    assignEndpointHostname,
    deploymentBackendId = SELFHOST_V1_WORKER_DEPLOYMENT_BACKEND_ID,
    endpointBackendId = SELFHOST_V1_WORKER_ENDPOINT_BACKEND_ID,
  } = options;

  type MaterialRef = {
    readonly bundle: V1ConfirmedResource | null;
    readonly assets: V1ConfirmedResource | null;
  };

  async function loadDeploymentVersions(
    principal: string,
    workerUid: string,
    versions: WorkerDeploymentSpec["versions"],
  ): Promise<
    | {
        readonly ok: true;
        readonly versions: NonNullable<V2WorkerPublicationSnapshot["deployment"]>["versions"];
        readonly materials: ReadonlyMap<string, MaterialRef>;
      }
    | { readonly ok: false; readonly code: "graph_unresolved"; readonly message: string }
  > {
    const resolvedVersions: {
      readonly uid: string;
      readonly sourceOperationId: string;
      readonly generation: number;
      readonly weight: number;
      readonly spec: WorkerVersionSpec;
    }[] = [];
    const materials = new Map<string, MaterialRef>();
    for (const entry of [...versions].sort((a, b) =>
      a.workerVersion.resourceUid < b.workerVersion.resourceUid
        ? -1
        : a.workerVersion.resourceUid > b.workerVersion.resourceUid
          ? 1
          : 0,
    )) {
      const version = await readConfirmedV1ResourceForTarget(sql, {
        principal,
        targetKey,
        uid: entry.workerVersion.resourceUid,
        formUrl: EDGE_FORM_URLS.WorkerVersion,
      });
      if (version?.observed.ready !== true || version.observed.resolvedBindings !== true) {
        return {
          ok: false,
          code: "graph_unresolved",
          message: "Selected WorkerVersion is not confirmed ready.",
        };
      }
      const projected = projectV1WorkerVersionSpecToV2(version.confirmedSpec);
      if (!projected.ok || projected.spec.worker.resourceUid !== workerUid) {
        return {
          ok: false,
          code: "graph_unresolved",
          message: "Selected WorkerVersion does not belong to target ModuleWorker.",
        };
      }
      const sourceOperationId = await readV1ConfirmedVersionLastSucceededOperationId(sql, version);
      if (!sourceOperationId) {
        return {
          ok: false,
          code: "graph_unresolved",
          message: "Selected WorkerVersion lacks a confirmed Operation.",
        };
      }
      let bundleResource: V1ConfirmedResource | null = null;
      if (projected.spec.bundle) {
        bundleResource = await readConfirmedV1ResourceForTarget(sql, {
          principal,
          targetKey,
          uid: projected.spec.bundle.resourceUid,
          formUrl: EDGE_FORM_URLS.WorkerBundle,
        });
        if (!bundleResource) {
          return {
            ok: false,
            code: "graph_unresolved",
            message: "Selected WorkerVersion WorkerBundle is unavailable.",
          };
        }
      }
      let assetsResource: V1ConfirmedResource | null = null;
      if (projected.spec.assets) {
        assetsResource = await readConfirmedV1ResourceForTarget(sql, {
          principal,
          targetKey,
          uid: projected.spec.assets.bundle.resourceUid,
          formUrl: EDGE_FORM_URLS.StaticAssetBundle,
        });
        if (!assetsResource) {
          return {
            ok: false,
            code: "graph_unresolved",
            message: "Selected WorkerVersion StaticAssetBundle is unavailable.",
          };
        }
      }
      materials.set(version.uid, { bundle: bundleResource, assets: assetsResource });
      resolvedVersions.push({
        uid: version.uid,
        sourceOperationId,
        generation: version.confirmedGeneration,
        weight: entry.weight,
        spec: projected.spec,
      });
    }
    return { ok: true, versions: resolvedVersions, materials };
  }

  async function readMaterialsForVersion(
    principal: string,
    materials: ReadonlyMap<string, MaterialRef>,
    versionUid: string,
    stillAuthorized: () => Promise<boolean>,
  ): Promise<V2WorkerVersionMaterials> {
    const target = materials.get(versionUid);
    if (!target || !(await stillAuthorized())) {
      throw new Error("v1 WorkerVersion materials are not authorized");
    }
    const space = edgeBackendSpace(principal);
    const bundle = target.bundle
      ? await bundleCustody.readHeldVerified({
          targetResourceUid: target.bundle.uid,
          principal,
          space,
          expectedSpec: target.bundle.confirmedSpec,
          expectedObserved: target.bundle.observed,
          stillAuthorized,
        })
      : null;
    const assets = target.assets
      ? await assetCustody.readHeldVerified({
          targetResourceUid: target.assets.uid,
          principal,
          space,
          expectedSpec: target.assets.confirmedSpec,
          expectedObserved: target.assets.observed,
          stillAuthorized,
        })
      : null;
    if (!(await stillAuthorized())) {
      throw new Error("v1 WorkerVersion materials authorization changed");
    }
    return { bundle, assets };
  }

  async function captureExecution(execution: V2Execution): Promise<
    | {
        readonly kind: "ready";
        readonly snapshot: V2WorkerPublicationSnapshot;
        readonly vector: string;
        readonly materials: ReadonlyMap<string, MaterialRef>;
      }
    | {
        readonly kind: "unresolved";
        readonly code:
          | "stale_claim"
          | "deployment_missing"
          | "fetch_unavailable"
          | "graph_unresolved";
        readonly message: string;
      }
  > {
    const isDeployment =
      execution.form === EDGE_FORM_URLS.WorkerDeployment ||
      execution.form === WORKER_DEPLOYMENT_FORM_URL;
    const isEndpoint =
      execution.form === EDGE_FORM_URLS.WorkerEndpoint ||
      execution.form === WORKER_ENDPOINT_FORM_URL;
    if (!isDeployment && !isEndpoint) {
      return { kind: "unresolved", code: "stale_claim", message: "Unsupported publication form." };
    }
    const v1FormUrl = isDeployment
      ? EDGE_FORM_URLS.WorkerDeployment
      : EDGE_FORM_URLS.WorkerEndpoint;
    const expectedBackendId = isDeployment ? deploymentBackendId : endpointBackendId;
    if (execution.targetKey !== targetKey || execution.backendId !== expectedBackendId) {
      return { kind: "unresolved", code: "stale_claim", message: "Backend identity mismatch." };
    }
    const v1Execution: V2Execution = { ...execution, form: v1FormUrl };
    if (!(await ownsV1OperationClaim(sql, v1Execution, { expectedFormUrl: v1FormUrl }))) {
      return { kind: "unresolved", code: "stale_claim", message: "Operation claim is not active." };
    }

    const principal = execution.principal;
    const space = edgeBackendSpace(principal);

    if (isDeployment) {
      let spec: WorkerDeploymentSpec;
      try {
        spec = parseWorkerDeploymentSpec(execution.spec);
      } catch {
        return {
          kind: "unresolved",
          code: "graph_unresolved",
          message: "Invalid Deployment spec.",
        };
      }
      const worker = await readConfirmedV1ResourceForTarget(sql, {
        principal,
        targetKey,
        uid: spec.worker.resourceUid,
        formUrl: EDGE_FORM_URLS.ModuleWorker,
      });
      if (!worker) {
        return {
          kind: "unresolved",
          code: "graph_unresolved",
          message: "ModuleWorker unavailable.",
        };
      }
      const endpoint = await readConfirmedEndpointForWorker(sql, {
        principal,
        targetKey,
        workerUid: worker.uid,
      });
      if (execution.action === "delete") {
        const snapshot: V2WorkerPublicationSnapshot = {
          sourceOperationId: execution.operationId,
          worker: {
            uid: worker.uid,
            principal,
            space,
            generation: worker.confirmedGeneration,
          },
          deployment: null,
          endpoint: endpoint
            ? {
                uid: endpoint.uid,
                generation: endpoint.generation,
                spec: endpoint.spec,
                output: endpoint.output,
              }
            : null,
        };
        return {
          kind: "ready",
          snapshot,
          vector: canonicalJson(snapshot),
          materials: new Map(),
        };
      }
      const loaded = await loadDeploymentVersions(principal, worker.uid, spec.versions);
      if (!loaded.ok) {
        return { kind: "unresolved", code: "graph_unresolved", message: loaded.message };
      }
      if (endpoint && loaded.versions.some((version) => !hasHttpCapability(version.spec))) {
        return {
          kind: "unresolved",
          code: "fetch_unavailable",
          message: "Attached WorkerEndpoint requires fetch handler or static assets.",
        };
      }
      const snapshot: V2WorkerPublicationSnapshot = {
        sourceOperationId: execution.operationId,
        worker: {
          uid: worker.uid,
          principal,
          space,
          generation: worker.confirmedGeneration,
        },
        deployment: {
          uid: execution.resourceUid,
          generation: execution.generation,
          spec,
          versions: loaded.versions,
        },
        endpoint: endpoint
          ? {
              uid: endpoint.uid,
              generation: endpoint.generation,
              spec: endpoint.spec,
              output: endpoint.output,
            }
          : null,
      };
      return {
        kind: "ready",
        snapshot,
        vector: canonicalJson(snapshot),
        materials: loaded.materials,
      };
    }

    // WorkerEndpoint execution
    let spec: WorkerEndpointSpec;
    try {
      spec = parseWorkerEndpointSpec(execution.spec);
    } catch {
      return { kind: "unresolved", code: "graph_unresolved", message: "Invalid Endpoint spec." };
    }
    const worker = await readConfirmedV1ResourceForTarget(sql, {
      principal,
      targetKey,
      uid: spec.worker.resourceUid,
      formUrl: EDGE_FORM_URLS.ModuleWorker,
    });
    if (!worker) {
      return { kind: "unresolved", code: "graph_unresolved", message: "ModuleWorker unavailable." };
    }
    const previousHostname =
      typeof execution.previousOutput?.hostname === "string"
        ? execution.previousOutput.hostname
        : undefined;
    const assignedHostname =
      previousHostname ??
      assignEndpointHostname?.({
        resourceUid: execution.resourceUid,
        space,
        name: execution.name,
      });
    if (!assignedHostname) {
      return {
        kind: "unresolved",
        code: "graph_unresolved",
        message: "WorkerEndpoint hostname assignment is unavailable.",
      };
    }
    const acceptedEndpointOutput = {
      hostname: assignedHostname,
      url: `https://${assignedHostname}/`,
    };
    const activeDeployment = await readActiveV1WorkerDeployment(sql, {
      principal,
      workerUid: worker.uid,
    });
    let deploymentSnapshot: V2WorkerPublicationSnapshot["deployment"] = null;
    let materials: ReadonlyMap<string, MaterialRef> = new Map();
    if (activeDeployment?.active && activeDeployment.ready) {
      const deploymentResource = await readConfirmedV1ResourceForTarget(sql, {
        principal,
        targetKey,
        uid: activeDeployment.deploymentUid,
        formUrl: EDGE_FORM_URLS.WorkerDeployment,
      });
      if (deploymentResource) {
        const deploymentSpec = parseWorkerDeploymentSpec(deploymentResource.confirmedSpec);
        const loaded = await loadDeploymentVersions(principal, worker.uid, deploymentSpec.versions);
        if (!loaded.ok) {
          return { kind: "unresolved", code: "graph_unresolved", message: loaded.message };
        }
        deploymentSnapshot = {
          uid: deploymentResource.uid,
          generation: deploymentResource.confirmedGeneration,
          spec: deploymentSpec,
          versions: loaded.versions,
        };
        materials = loaded.materials;
      }
    }

    if (execution.action !== "delete") {
      if (!deploymentSnapshot) {
        return {
          kind: "unresolved",
          code: "deployment_missing",
          message: "No active ready WorkerDeployment exists for this ModuleWorker.",
        };
      }
      if (deploymentSnapshot.versions.some((version) => !hasHttpCapability(version.spec))) {
        return {
          kind: "unresolved",
          code: "fetch_unavailable",
          message: "Active WorkerDeployment does not serve HTTP requests.",
        };
      }
    }

    const snapshot: V2WorkerPublicationSnapshot = {
      sourceOperationId: execution.operationId,
      acceptedEndpointOutput,
      worker: {
        uid: worker.uid,
        principal,
        space,
        generation: worker.confirmedGeneration,
      },
      deployment: deploymentSnapshot,
      endpoint:
        execution.action === "delete"
          ? null
          : {
              uid: execution.resourceUid,
              generation: execution.generation,
              spec,
              output: acceptedEndpointOutput,
            },
    };
    return {
      kind: "ready",
      snapshot,
      vector: canonicalJson(snapshot),
      materials,
    };
  }

  async function captureCurrentServing(input: {
    readonly workerUid: string;
    readonly targetKey: string;
    readonly sourceOperationId: string;
    readonly expectedIdentity: V2WorkerCurrentServingIdentity;
  }): Promise<
    | {
        readonly kind: "ready";
        readonly snapshot: V2WorkerPublicationSnapshot;
        readonly vector: string;
        readonly materials: ReadonlyMap<string, MaterialRef>;
      }
    | { readonly kind: "unresolved"; readonly code: "graph_unresolved"; readonly message: string }
  > {
    if (
      input.targetKey !== targetKey ||
      input.expectedIdentity.workerResourceUid !== input.workerUid ||
      input.expectedIdentity.generation !== `${OPERATION_MARKER}${input.sourceOperationId}`
    ) {
      return {
        kind: "unresolved",
        code: "graph_unresolved",
        message: "Serving identity mismatch.",
      };
    }
    const workerRow = await readV1ResourceByUid(sql, {
      uid: input.workerUid,
      formUrl: EDGE_FORM_URLS.ModuleWorker,
      targetKey,
    });
    if (
      !workerRow ||
      workerRow.deleted_at !== null ||
      workerRow.phase === "deleting" ||
      typeof workerRow.principal !== "string" ||
      typeof workerRow.confirmed_generation !== "number"
    ) {
      return { kind: "unresolved", code: "graph_unresolved", message: "ModuleWorker unavailable." };
    }
    const principal = workerRow.principal;
    const space = edgeBackendSpace(principal);
    const activeDeployment = await readActiveV1WorkerDeployment(sql, {
      principal,
      workerUid: input.workerUid,
    });
    if (!activeDeployment?.active || !activeDeployment.ready) {
      return {
        kind: "unresolved",
        code: "graph_unresolved",
        message: "No active ready WorkerDeployment.",
      };
    }
    const deploymentResource = await readConfirmedV1ResourceForTarget(sql, {
      principal,
      targetKey,
      uid: activeDeployment.deploymentUid,
      formUrl: EDGE_FORM_URLS.WorkerDeployment,
    });
    if (!deploymentResource) {
      return { kind: "unresolved", code: "graph_unresolved", message: "Deployment missing." };
    }
    const deploymentSpec = parseWorkerDeploymentSpec(deploymentResource.confirmedSpec);
    const loaded = await loadDeploymentVersions(
      principal,
      input.workerUid,
      deploymentSpec.versions,
    );
    if (!loaded.ok) {
      return { kind: "unresolved", code: "graph_unresolved", message: loaded.message };
    }
    const endpoint = await readConfirmedEndpointForWorker(sql, {
      principal,
      targetKey,
      workerUid: input.workerUid,
    });

    const expectedHostnames = endpoint ? [endpoint.output.hostname] : [];
    const expectedVersions = loaded.versions.map((version) => ({
      workerVersionUid: version.uid,
      weight: version.weight,
    }));
    if (
      canonicalJson([...input.expectedIdentity.hostnames].sort()) !==
        canonicalJson(expectedHostnames) ||
      canonicalJson(
        [...input.expectedIdentity.versions].map(({ workerVersionUid, weight }) => ({
          workerVersionUid,
          weight,
        })),
      ) !== canonicalJson(expectedVersions)
    ) {
      return {
        kind: "unresolved",
        code: "graph_unresolved",
        message: "Serving versions or hostnames do not match SQL.",
      };
    }

    const sourceOp = await readV1OperationSucceeded(sql, input.sourceOperationId);
    if (!sourceOp || sourceOp.principal !== principal) {
      return {
        kind: "unresolved",
        code: "graph_unresolved",
        message: "Serving source Operation is not confirmed.",
      };
    }
    const acceptedDeletedEndpoint =
      sourceOp.action === "delete" &&
      sourceOp.formUrl === EDGE_FORM_URLS.WorkerEndpoint &&
      ownGet(parseJsonObject(sourceOp.acceptedSpecJson)?.worker, "resourceUid") === input.workerUid;
    const acceptedSource =
      sourceOp.resourceUid === deploymentResource.uid ||
      (endpoint !== null && sourceOp.resourceUid === endpoint.uid) ||
      acceptedDeletedEndpoint;
    if (!acceptedSource) {
      return {
        kind: "unresolved",
        code: "graph_unresolved",
        message: "Serving source Operation does not match worker publication.",
      };
    }

    const snapshot: V2WorkerPublicationSnapshot = {
      sourceOperationId: input.sourceOperationId,
      ...(endpoint && sourceOp.resourceUid === endpoint.uid
        ? { acceptedEndpointOutput: endpoint.output }
        : {}),
      worker: {
        uid: input.workerUid,
        principal,
        space,
        generation: workerRow.confirmed_generation,
      },
      deployment: {
        uid: deploymentResource.uid,
        generation: deploymentResource.confirmedGeneration,
        spec: deploymentSpec,
        versions: loaded.versions,
      },
      endpoint: endpoint
        ? {
            uid: endpoint.uid,
            generation: endpoint.generation,
            spec: endpoint.spec,
            output: endpoint.output,
          }
        : null,
    };
    return {
      kind: "ready",
      snapshot,
      vector: canonicalJson(snapshot),
      materials: loaded.materials,
    };
  }

  return {
    async resolve({ execution }) {
      const initial = await captureExecution(execution);
      if (initial.kind !== "ready") return initial;
      const stillCurrent = async (): Promise<boolean> => {
        const latest = await captureExecution(execution);
        return latest.kind === "ready" && latest.vector === initial.vector;
      };
      return {
        kind: "ready",
        snapshot: initial.snapshot,
        sqlGuard: {
          sql: "EXISTS (SELECT 1 FROM tf_v1_operations WHERE id = ? AND lease_token = ? AND status = 'pending' AND dispatch_possible = 1)",
          params: [execution.operationId, execution.leaseToken],
        },
        stillCurrent,
        readVersionMaterials: (versionUid) =>
          readMaterialsForVersion(
            initial.snapshot.worker.principal,
            initial.materials,
            versionUid,
            stillCurrent,
          ),
      };
    },

    async resolveCurrentServing(input) {
      const initial = await captureCurrentServing(input);
      if (initial.kind !== "ready") return initial;
      const stillCurrent = async (): Promise<boolean> => {
        const latest = await captureCurrentServing(input);
        return latest.kind === "ready" && latest.vector === initial.vector;
      };
      return {
        kind: "ready",
        snapshot: initial.snapshot,
        stillCurrent,
        readVersionMaterials: (versionUid) =>
          readMaterialsForVersion(
            initial.snapshot.worker.principal,
            initial.materials,
            versionUid,
            stillCurrent,
          ),
      };
    },

    async resolveCommittedServingForBootRecovery(input) {
      if (input.neverServedOperation(input.sourceOperationId)) {
        return {
          kind: "unresolved",
          code: "graph_unresolved",
          message: "Operation never served.",
        };
      }
      return await this.resolveCurrentServing(input);
    },
  };
}

/**
 * Custom Takoform v1 backend for WorkerVersion/1.0.0/ backed by workerd module
 * inspection, durable tf_v1_worker_native_effects custody, and privateInputs sealing.
 */
export function createSelfhostV1WorkerVersionBackend(options: {
  readonly sql: Sql;
  readonly targetKey: string;
  readonly bundleCustody: WorkerBundleCustody;
  readonly moduleInspector: WorkerModuleSemanticInspector;
  readonly configuredInputSealer?: ConfiguredInputSealer;
  readonly onSealedConfiguredInputs?: (input: {
    readonly principal: string;
    readonly resourceUid: string;
    readonly generation: number;
    readonly name: string;
    readonly spec: WorkerVersionSpec;
    readonly sealed: V2WorkerVersionSealedInputs;
  }) => void;
  readonly ownerIfOpen?: (workerUid: string) => Promise<SelfhostV1WorkerRuntimeOwner | null>;
  readonly kvEnabled?: boolean;
  readonly objectBucketEnabled?: boolean;
  readonly sqliteEnabled?: boolean;
  readonly queueProducerEnabled?: boolean;
  readonly actorEnabled?: boolean;
  readonly workflowEnabled?: boolean;
  readonly backendId?: string;
}): TakoformV1CustomBackendOption {
  const {
    sql,
    targetKey,
    bundleCustody,
    moduleInspector,
    configuredInputSealer,
    onSealedConfiguredInputs,
    ownerIfOpen,
    kvEnabled = false,
    objectBucketEnabled = false,
    sqliteEnabled = false,
    queueProducerEnabled = false,
    actorEnabled = false,
    workflowEnabled = false,
    backendId = SELFHOST_V1_WORKER_VERSION_BACKEND_ID,
  } = options;

  async function apply(execution: V2Execution, isReconcile: boolean): Promise<V2BackendResult> {
    if (
      execution.form !== EDGE_FORM_URLS.WorkerVersion ||
      execution.backendId !== backendId ||
      execution.targetKey !== targetKey
    ) {
      return { kind: "unknown" };
    }
    if (
      !(await ownsV1OperationClaim(sql, execution, {
        expectedFormUrl: EDGE_FORM_URLS.WorkerVersion,
      }))
    ) {
      return { kind: "unknown" };
    }

    const projected = projectV1WorkerVersionSpecToV2(execution.spec);
    if (!projected.ok) {
      if (execution.action === "delete") {
        // Proceed with delete cleanup even if spec cannot project cleanly.
      } else {
        return { kind: "no_effect", code: projected.code, message: projected.message };
      }
    }

    if (execution.action === "delete") {
      if (
        await hasLiveV1InboundReferences(sql, {
          principal: execution.principal,
          targetUid: execution.resourceUid,
        })
      ) {
        return {
          kind: "no_effect",
          code: "dependency_conflict",
          message: "WorkerVersion still has live inbound references.",
        };
      }
      await fenceExpiredV1WorkerInvocations(sql, {
        principal: execution.principal,
        versionUid: execution.resourceUid,
      });
      const activeInvocations = await countActiveV1WorkerInvocations(sql, {
        principal: execution.principal,
        versionUid: execution.resourceUid,
      });
      if (activeInvocations > 0) return { kind: "continue" };

      const workerUid = ownGet(execution.spec.worker, "resourceUid");
      if (typeof workerUid === "string" && ownerIfOpen) {
        const owner = await ownerIfOpen(workerUid).catch(() => null);
        if (owner) {
          const retirement = await owner
            .observeRetirement({ workerVersionUid: execution.resourceUid })
            .catch(() => ({ kind: "unknown" as const }));
          if (retirement.kind !== "confirmed_absent") {
            return { kind: "continue" };
          }
        }
      }

      const effects = await listV1WorkerNativeEffectsForResource(sql, {
        principal: execution.principal,
        resourceUid: execution.resourceUid,
      });
      for (const effect of effects) {
        const staged = await stageV1WorkerNativeDeletion(sql, {
          operationId: execution.operationId,
          nativeIdentity: effect.nativeIdentity,
          resourceUid: execution.resourceUid,
          principal: execution.principal,
          leaseToken: execution.leaseToken,
        });
        if (staged === "conflict") return { kind: "unknown" };
        const marked = await markV1WorkerNativeDeletionDeleted(sql, {
          operationId: execution.operationId,
          nativeIdentity: effect.nativeIdentity,
          leaseToken: execution.leaseToken,
        });
        if (!marked) return { kind: "unknown" };
      }
      if (
        !(await ownsV1OperationClaim(sql, execution, {
          expectedFormUrl: EDGE_FORM_URLS.WorkerVersion,
        }))
      ) {
        return { kind: "unknown" };
      }
      return { kind: "complete", observed: {}, output: {} };
    }

    if (!projected.ok) {
      return { kind: "no_effect", code: projected.code, message: projected.message };
    }
    const spec = projected.spec;

    const worker = await readConfirmedV1ResourceForTarget(sql, {
      principal: execution.principal,
      targetKey,
      uid: spec.worker.resourceUid,
      formUrl: EDGE_FORM_URLS.ModuleWorker,
    });
    if (!worker) {
      return {
        kind: "no_effect",
        code: "dependency_conflict",
        message: "Target ModuleWorker is not confirmed.",
      };
    }

    let bundleManifestSha256: string | null = null;
    let bundleResource: V1ConfirmedResource | null = null;
    if (spec.bundle) {
      bundleResource = await readConfirmedV1ResourceForTarget(sql, {
        principal: execution.principal,
        targetKey,
        uid: spec.bundle.resourceUid,
        formUrl: EDGE_FORM_URLS.WorkerBundle,
      });
      const artifact = await readV1ArtifactManifestAndDigests(sql, {
        principal: execution.principal,
        resourceUid: spec.bundle.resourceUid,
        formUrl: EDGE_FORM_URLS.WorkerBundle,
      });
      if (!bundleResource || !artifact) {
        return {
          kind: "no_effect",
          code: "bundle_invalid",
          message: "Referenced WorkerBundle is unavailable or unverified.",
        };
      }
      bundleManifestSha256 = artifact.manifestSha256;
    }

    let assetsManifestSha256: string | null = null;
    if (spec.assets) {
      const assetsResource = await readConfirmedV1ResourceForTarget(sql, {
        principal: execution.principal,
        targetKey,
        uid: spec.assets.bundle.resourceUid,
        formUrl: EDGE_FORM_URLS.StaticAssetBundle,
      });
      const artifact = await readV1ArtifactManifestAndDigests(sql, {
        principal: execution.principal,
        resourceUid: spec.assets.bundle.resourceUid,
        formUrl: EDGE_FORM_URLS.StaticAssetBundle,
      });
      if (!assetsResource || !artifact) {
        return {
          kind: "no_effect",
          code: "asset_invalid",
          message: "Referenced StaticAssetBundle is unavailable or unverified.",
        };
      }
      assetsManifestSha256 = artifact.manifestSha256;
    }

    const bindingUids: { readonly kind: string; readonly name: string; readonly uid: string }[] =
      [];
    for (const [bindingKind, formUrl] of Object.entries(V1_WORKER_BINDING_FORM_URLS) as [
      V1WorkerBindingKey,
      string,
    ][]) {
      const rawBindings = execution.spec[bindingKind];
      if (!Array.isArray(rawBindings) || rawBindings.length === 0) continue;
      if (bindingKind === "kvBindings" && !kvEnabled) {
        return {
          kind: "no_effect",
          code: "binding_unavailable",
          message: "EdgeKVNamespace private binding plane is not enabled on this Host.",
        };
      }
      if (bindingKind === "bucketBindings" && !objectBucketEnabled) {
        return {
          kind: "no_effect",
          code: "binding_unavailable",
          message: "ObjectBucket private binding plane is not enabled on this Host.",
        };
      }
      if (bindingKind === "sqliteBindings" && !sqliteEnabled) {
        return {
          kind: "no_effect",
          code: "binding_unavailable",
          message: "SQLiteDatabase private binding plane is not enabled on this Host.",
        };
      }
      if (bindingKind === "queueProducerBindings" && !queueProducerEnabled) {
        return {
          kind: "no_effect",
          code: "binding_unavailable",
          message: "AtLeastOnceQueue producer private binding plane is not enabled on this Host.",
        };
      }
      if (bindingKind === "actorBindings" && !actorEnabled) {
        return {
          kind: "no_effect",
          code: "binding_unavailable",
          message: "ActorNamespace runtime is not enabled on this Host.",
        };
      }
      if (bindingKind === "workflowBindings" && !workflowEnabled) {
        return {
          kind: "no_effect",
          code: "binding_unavailable",
          message: "DurableWorkflow runtime is not enabled on this Host.",
        };
      }
      if (bindingKind === "containerBindings") {
        return {
          kind: "no_effect",
          code: "binding_unavailable",
          message: "Container worker bindings are not enabled on this Host.",
        };
      }
      for (const item of rawBindings) {
        if (!isPlainObject(item) || typeof item.name !== "string") {
          return {
            kind: "no_effect",
            code: "binding_unavailable",
            message: "Binding declaration is malformed.",
          };
        }
        const targetUid = ownGet(item.resource, "resourceUid");
        if (typeof targetUid !== "string") {
          return {
            kind: "no_effect",
            code: "binding_unavailable",
            message: "Binding target reference is missing.",
          };
        }
        const target = await readConfirmedV1ResourceForTarget(sql, {
          principal: execution.principal,
          targetKey,
          uid: targetUid,
          formUrl,
        });
        if (!target || !bindingTargetReady(bindingKind, target.observed)) {
          return {
            kind: "no_effect",
            code: "binding_unavailable",
            message: `Binding ${item.name} target is unavailable or not ready.`,
          };
        }
        bindingUids.push({ kind: bindingKind, name: item.name, uid: target.uid });
      }
    }

    if (spec.requiredSensitiveVars.length > 0) {
      if (!configuredInputSealer) {
        return {
          kind: "no_effect",
          code: "secret_unavailable",
          message: "Runtime input sealing keyring is not configured for sensitive variables.",
        };
      }
      const sealerContext = {
        principal: execution.principal,
        space: execution.space,
        name: execution.name,
        form: WORKER_VERSION_FORM_URL,
        resourceUid: execution.resourceUid,
        spec,
      } as const;
      const privateInputs = snapshotV2WorkerPrivateInputs(execution.privateInputs);
      if (privateInputs !== undefined && privateInputs !== null) {
        if (
          Object.keys(privateInputs).length !== spec.requiredSensitiveVars.length ||
          !spec.requiredSensitiveVars.every((name) => Object.hasOwn(privateInputs, name))
        ) {
          return {
            kind: "no_effect",
            code: "secret_unavailable",
            message: "Required sensitive variables are missing or incomplete.",
          };
        }
        const sealed = await configuredInputSealer.seal(sealerContext, privateInputs);
        if (!sealed) {
          return {
            kind: "no_effect",
            code: "secret_unavailable",
            message: "Required sensitive variables could not be sealed.",
          };
        }
        const persisted = await sealV1WorkerVersionConfiguredInputs(sql, {
          operationId: execution.operationId,
          resourceUid: execution.resourceUid,
          principal: execution.principal,
          sealedJson: canonicalJson(sealed),
          leaseToken: execution.leaseToken,
        });
        if (!persisted) return { kind: "unknown" };
        onSealedConfiguredInputs?.({
          principal: execution.principal,
          resourceUid: execution.resourceUid,
          generation: execution.generation,
          name: execution.name,
          spec,
          sealed,
        });
      } else if (isReconcile) {
        const existingRow = await readV1WorkerVersionConfiguredInputs(sql, execution.operationId);
        if (!existingRow) {
          return {
            kind: "no_effect",
            code: "secret_unavailable",
            message: "Sealed sensitive variables are missing for reconcile.",
          };
        }
        let existingSealed: V2WorkerVersionSealedInputs;
        try {
          existingSealed = JSON.parse(existingRow.sealedJson) as V2WorkerVersionSealedInputs;
        } catch {
          return {
            kind: "no_effect",
            code: "secret_unavailable",
            message: "Sealed sensitive variables are malformed for reconcile.",
          };
        }
        let opened: Readonly<Record<string, string>> | null = null;
        try {
          opened =
            snapshotV2WorkerPrivateInputs(
              await configuredInputSealer.open(sealerContext, existingSealed),
            ) ?? null;
        } catch {
          opened = null;
        }
        if (
          !opened ||
          Object.keys(opened).length !== spec.requiredSensitiveVars.length ||
          !spec.requiredSensitiveVars.every((name) => Object.hasOwn(opened, name))
        ) {
          return {
            kind: "no_effect",
            code: "secret_unavailable",
            message: "Sealed sensitive variables could not be opened for reconcile.",
          };
        }
        onSealedConfiguredInputs?.({
          principal: execution.principal,
          resourceUid: execution.resourceUid,
          generation: execution.generation,
          name: execution.name,
          spec,
          sealed: existingSealed,
        });
      } else {
        return {
          kind: "no_effect",
          code: "secret_unavailable",
          message: "Required sensitive variables are missing or incomplete.",
        };
      }
    }

    if (spec.bundle && bundleResource) {
      let verifiedBundle: Awaited<ReturnType<WorkerBundleCustody["readHeldVerified"]>>;
      try {
        verifiedBundle = await bundleCustody.readHeldVerified({
          targetResourceUid: bundleResource.uid,
          principal: execution.principal,
          space: execution.space,
          expectedSpec: bundleResource.confirmedSpec,
          expectedObserved: bundleResource.observed,
          stillAuthorized: () =>
            ownsV1OperationClaim(sql, execution, {
              expectedFormUrl: EDGE_FORM_URLS.WorkerVersion,
            }),
        });
      } catch {
        return {
          kind: "no_effect",
          code: "bundle_invalid",
          message: "WorkerBundle bytes failed integrity verification.",
        };
      }
      const modules = verifiedBundle.manifest.files.map((file, index) => ({
        name: file.path,
        mediaType: file.mediaType,
        digest: `sha256:${file.sha256}` as const,
        bytes: verifiedBundle.files[index] ?? new Uint8Array(),
      }));
      const inspection = await moduleInspector.inspect({
        mainModule: verifiedBundle.manifest.entrypoint,
        modules,
        declaredHandlers: spec.handlers,
      });
      if (inspection.outcome === "unavailable") {
        return { kind: "unknown" };
      }
      if (inspection.outcome === "invalid") {
        const exportError = inspection.error === "handler_not_exported";
        return {
          kind: "no_effect",
          code: exportError ? "export_mismatch" : "bundle_invalid",
          message: `WorkerBundle module inspection failed: ${inspection.error}.`,
        };
      }
    }

    const nativeIdentity = versionNativeIdentity(execution.resourceUid, execution.generation);
    const closureDigest = await bytesDigest(
      new TextEncoder().encode(
        canonicalJson({
          resourceUid: execution.resourceUid,
          generation: execution.generation,
          workerUid: spec.worker.resourceUid,
          spec,
          bundleManifestSha256,
          assetsManifestSha256,
          bindingUids,
        }),
      ),
    );
    const intent = await recordV1WorkerNativeEffectIntent(sql, {
      operationId: execution.operationId,
      resourceUid: execution.resourceUid,
      principal: execution.principal,
      generation: execution.generation,
      nativeIdentity,
      closureDigest,
      leaseToken: execution.leaseToken,
    });
    if (intent === "conflict") return { kind: "unknown" };
    const confirmed = await confirmV1WorkerNativeEffect(sql, {
      operationId: execution.operationId,
      leaseToken: execution.leaseToken,
      confirmedReceipt: `selfhost-workerd-version:${execution.operationId}`,
    });
    if (!confirmed) return { kind: "unknown" };

    if (
      !(await ownsV1OperationClaim(sql, execution, {
        expectedFormUrl: EDGE_FORM_URLS.WorkerVersion,
      }))
    ) {
      return { kind: "unknown" };
    }
    return {
      kind: "complete",
      observed: {
        ready: true,
        resolvedBindings: true,
        ...(spec.bundle ? { bundleVerified: true } : {}),
      } satisfies JsonObject,
      output: {},
    };
  }

  const backend: V2Backend = {
    id: backendId,
    targetKey,
    execute: (execution) => apply(execution, false),
    reconcile: (execution) => apply(execution, true),
  };

  return {
    backend,
    async observe(context) {
      const principal = context.principal.principal;
      const spec = context.resource.confirmed?.spec ?? context.resource.spec;
      const hasBundle = Object.hasOwn(spec, "bundle");
      const graph = await resolveV1WorkerVersionGraph(sql, {
        principal,
        versionUid: context.resource.uid,
      });
      if (!graph) {
        const hasBindings = Object.entries(spec).some(
          ([key, value]) => key.endsWith("Bindings") && Array.isArray(value) && value.length > 0,
        );
        return {
          observed: {
            ready: false,
            resolvedBindings: !hasBindings,
            ...(hasBundle ? { bundleVerified: false } : {}),
          },
          output: {},
        };
      }
      const bindingsReady = graph.bindings.every(
        (binding) =>
          v1TargetKeyFromBackendId(binding.resource.backendId) === targetKey &&
          bindingTargetReady(binding.bindingKind, binding.resource.observed),
      );
      const effects = await listV1WorkerNativeEffectsForResource(sql, {
        principal,
        resourceUid: context.resource.uid,
        limit: 4,
      });
      const confirmedEffect = effects.some(
        (effect) =>
          effect.state === "confirmed" && effect.generation === graph.version.confirmedGeneration,
      );
      const bundleVerified = hasBundle ? graph.bundle !== null && confirmedEffect : undefined;
      const ready = Boolean(
        confirmedEffect &&
          bindingsReady &&
          (!hasBundle || bundleVerified === true) &&
          (!Object.hasOwn(spec, "assets") || graph.assets !== null),
      );
      return {
        observed: {
          ready,
          resolvedBindings: bindingsReady,
          ...(hasBundle ? { bundleVerified: Boolean(bundleVerified) } : {}),
        },
        output: {},
      };
    },
  };
}

/**
 * Custom Takoform v1 backend for WorkerDeployment/1.0.0/ driving WorkerdWorkerRuntimeOwner.
 */
export function createSelfhostV1WorkerDeploymentBackend(options: {
  readonly sql: Sql;
  readonly targetKey: string;
  readonly ownerForWorkerUid: (workerUid: string) => Promise<SelfhostV1WorkerRuntimeOwner>;
  readonly ownerIfOpen?: (workerUid: string) => Promise<SelfhostV1WorkerRuntimeOwner | null>;
  readonly backendId?: string;
}): TakoformV1CustomBackendOption {
  const {
    sql,
    targetKey,
    ownerForWorkerUid,
    ownerIfOpen,
    backendId = SELFHOST_V1_WORKER_DEPLOYMENT_BACKEND_ID,
  } = options;

  async function apply(execution: V2Execution): Promise<V2BackendResult> {
    if (
      execution.form !== EDGE_FORM_URLS.WorkerDeployment ||
      execution.backendId !== backendId ||
      execution.targetKey !== targetKey
    ) {
      return { kind: "unknown" };
    }
    if (
      !(await ownsV1OperationClaim(sql, execution, {
        expectedFormUrl: EDGE_FORM_URLS.WorkerDeployment,
      }))
    ) {
      return { kind: "unknown" };
    }

    let spec: WorkerDeploymentSpec;
    try {
      spec = parseWorkerDeploymentSpec(execution.spec);
    } catch {
      return {
        kind: "no_effect",
        code: "dependency_conflict",
        message: "WorkerDeployment spec is invalid.",
      };
    }
    const workerUid = spec.worker.resourceUid;
    const ownerExecution: V2Execution = { ...execution, form: WORKER_DEPLOYMENT_FORM_URL };

    if (execution.action === "delete") {
      if (
        await hasLiveV1InboundReferences(sql, {
          principal: execution.principal,
          targetUid: execution.resourceUid,
        })
      ) {
        return {
          kind: "no_effect",
          code: "dependency_conflict",
          message: "WorkerDeployment still has live inbound references.",
        };
      }
      const liveAttachments = await sql.query(
        `SELECT uid FROM tf_v1_resources
         WHERE principal = ? AND deleted_at IS NULL
           AND form_url IN (?, ?, ?, ?)
           AND (json_extract(spec_json, '$.worker.resourceUid') = ?
             OR json_extract(confirmed_spec_json, '$.worker.resourceUid') = ?)
         LIMIT 1`,
        [
          execution.principal,
          EDGE_FORM_URLS.WorkerEndpoint,
          EDGE_FORM_URLS.WorkerCustomDomain,
          EDGE_FORM_URLS.WorkerCronTrigger,
          EDGE_FORM_URLS.QueueConsumer,
          workerUid,
          workerUid,
        ],
      );
      if (liveAttachments.length > 0) {
        return {
          kind: "no_effect",
          code: "dependency_conflict",
          message: "A live Worker attachment still depends on this WorkerDeployment.",
        };
      }
      await fenceExpiredV1WorkerInvocations(sql, {
        principal: execution.principal,
        deploymentUid: execution.resourceUid,
      });
      const activeInvocations = await countActiveV1WorkerInvocations(sql, {
        principal: execution.principal,
        deploymentUid: execution.resourceUid,
      });
      if (activeInvocations > 0) return { kind: "continue" };

      const effects = await listV1WorkerNativeEffectsForResource(sql, {
        principal: execution.principal,
        resourceUid: execution.resourceUid,
      });
      for (const effect of effects) {
        const staged = await stageV1WorkerNativeDeletion(sql, {
          operationId: execution.operationId,
          nativeIdentity: effect.nativeIdentity,
          resourceUid: execution.resourceUid,
          principal: execution.principal,
          leaseToken: execution.leaseToken,
        });
        if (staged === "conflict") return { kind: "unknown" };
      }

      const owner = await ownerForWorkerUid(workerUid);
      const outcome = await owner.execute(ownerExecution);
      if (outcome.kind === "confirmed" && outcome.identity === null) {
        for (const effect of effects) {
          const marked = await markV1WorkerNativeDeletionDeleted(sql, {
            operationId: execution.operationId,
            nativeIdentity: effect.nativeIdentity,
            leaseToken: execution.leaseToken,
          });
          if (!marked) return { kind: "unknown" };
        }
        if (
          !(await ownsV1OperationClaim(sql, execution, {
            expectedFormUrl: EDGE_FORM_URLS.WorkerDeployment,
          }))
        ) {
          return { kind: "unknown" };
        }
        return { kind: "complete", observed: {}, output: {} };
      }
      if (outcome.kind === "abandoned_before_activation" || outcome.kind === "not_dispatched") {
        const retired = await owner
          .observeRetirement({})
          .catch(() => ({ kind: "unknown" as const }));
        if (retired.kind === "confirmed_absent") {
          for (const effect of effects) {
            const marked = await markV1WorkerNativeDeletionDeleted(sql, {
              operationId: execution.operationId,
              nativeIdentity: effect.nativeIdentity,
              leaseToken: execution.leaseToken,
            });
            if (!marked) return { kind: "unknown" };
          }
          if (
            !(await ownsV1OperationClaim(sql, execution, {
              expectedFormUrl: EDGE_FORM_URLS.WorkerDeployment,
            }))
          ) {
            return { kind: "unknown" };
          }
          return { kind: "complete", observed: {}, output: {} };
        }
      }
      return { kind: "unknown" };
    }

    const worker = await readConfirmedV1ResourceForTarget(sql, {
      principal: execution.principal,
      targetKey,
      uid: workerUid,
      formUrl: EDGE_FORM_URLS.ModuleWorker,
    });
    if (!worker) {
      return {
        kind: "no_effect",
        code: "dependency_conflict",
        message: "Target ModuleWorker is not confirmed.",
      };
    }

    // Enforce single active WorkerDeployment per ModuleWorker.
    const competingDeployments = await sql.query(
      `SELECT uid FROM tf_v1_resources
       WHERE principal = ? AND form_url = ?
         AND uid <> ? AND deleted_at IS NULL AND phase <> 'deleting'
         AND json_extract(spec_json, '$.worker.resourceUid') = ?
         AND (confirmed_generation IS NOT NULL OR busy_operation IS NOT NULL)
       LIMIT 1`,
      [execution.principal, EDGE_FORM_URLS.WorkerDeployment, execution.resourceUid, workerUid],
    );
    if (competingDeployments.length > 0) {
      return {
        kind: "no_effect",
        code: "single_active_conflict",
        message: "Another WorkerDeployment is already active for this ModuleWorker.",
      };
    }

    const versionSpecs: WorkerVersionSpec[] = [];
    for (const entry of spec.versions) {
      const versionUid = entry.workerVersion.resourceUid;
      const version = await readConfirmedV1ResourceForTarget(sql, {
        principal: execution.principal,
        targetKey,
        uid: versionUid,
        formUrl: EDGE_FORM_URLS.WorkerVersion,
      });
      if (!version) {
        return {
          kind: "no_effect",
          code: "version_not_ready",
          message: `WorkerVersion ${versionUid} is not confirmed.`,
        };
      }
      if (version.observed.ready !== true || version.observed.resolvedBindings !== true) {
        return {
          kind: "no_effect",
          code: "version_not_ready",
          message: `WorkerVersion ${versionUid} is not ready.`,
        };
      }
      const projected = projectV1WorkerVersionSpecToV2(version.confirmedSpec);
      if (!projected.ok) {
        return { kind: "no_effect", code: "binding_unavailable", message: projected.message };
      }
      if (projected.spec.worker.resourceUid !== workerUid) {
        return {
          kind: "no_effect",
          code: "dependency_conflict",
          message: `WorkerVersion ${versionUid} belongs to a different ModuleWorker.`,
        };
      }
      const versionEffects = await listV1WorkerNativeEffectsForResource(sql, {
        principal: execution.principal,
        resourceUid: version.uid,
        limit: 4,
      });
      const hasConfirmedEffect = versionEffects.some(
        (effect) =>
          effect.state === "confirmed" && effect.generation === version.confirmedGeneration,
      );
      if (!hasConfirmedEffect) {
        return {
          kind: "no_effect",
          code: "version_not_ready",
          message: `WorkerVersion ${versionUid} lacks confirmed native custody.`,
        };
      }
      const graph = await resolveV1WorkerVersionGraph(sql, {
        principal: execution.principal,
        versionUid: version.uid,
      });
      if (
        !graph ||
        graph.bindings.some(
          (binding) =>
            v1TargetKeyFromBackendId(binding.resource.backendId) !== targetKey ||
            !bindingTargetReady(binding.bindingKind, binding.resource.observed),
        )
      ) {
        return {
          kind: "no_effect",
          code: "binding_unavailable",
          message: `WorkerVersion ${versionUid} has an unavailable binding target.`,
        };
      }
      versionSpecs.push(projected.spec);
    }

    // Check existing live attachments on this ModuleWorker for handler compatibility.
    const existingEndpoint = await readConfirmedEndpointForWorker(sql, {
      principal: execution.principal,
      targetKey,
      workerUid,
    });
    if (existingEndpoint && versionSpecs.some((item) => !hasHttpCapability(item))) {
      return {
        kind: "no_effect",
        code: "handler_mismatch",
        message: "Attached WorkerEndpoint requires fetch handler or static assets.",
      };
    }
    const existingCrons = await sql.query(
      `SELECT 1 FROM tf_v1_resources
       WHERE principal = ? AND form_url = ?
         AND deleted_at IS NULL AND confirmed_generation IS NOT NULL AND phase <> 'deleting'
         AND json_extract(confirmed_spec_json, '$.worker.resourceUid') = ?
       LIMIT 1`,
      [execution.principal, EDGE_FORM_URLS.WorkerCronTrigger, workerUid],
    );
    if (
      existingCrons.length > 0 &&
      versionSpecs.some((item) => !item.handlers.includes("scheduled"))
    ) {
      return {
        kind: "no_effect",
        code: "handler_mismatch",
        message: "Attached WorkerCronTrigger requires scheduled handler.",
      };
    }
    const existingConsumers = await sql.query(
      `SELECT 1 FROM tf_v1_resources
       WHERE principal = ? AND form_url = ?
         AND deleted_at IS NULL AND confirmed_generation IS NOT NULL AND phase <> 'deleting'
         AND json_extract(confirmed_spec_json, '$.worker.resourceUid') = ?
       LIMIT 1`,
      [execution.principal, EDGE_FORM_URLS.QueueConsumer, workerUid],
    );
    if (
      existingConsumers.length > 0 &&
      versionSpecs.some((item) => !item.handlers.includes("queue"))
    ) {
      return {
        kind: "no_effect",
        code: "handler_mismatch",
        message: "Attached QueueConsumer requires queue handler.",
      };
    }

    const nativeIdentity = deploymentNativeIdentity(execution.resourceUid, execution.generation);
    const closureDigest = await bytesDigest(
      new TextEncoder().encode(
        canonicalJson({
          resourceUid: execution.resourceUid,
          generation: execution.generation,
          workerUid,
          selectedVersions: sortedSelectedVersions(spec.versions),
        }),
      ),
    );
    const intent = await recordV1WorkerNativeEffectIntent(sql, {
      operationId: execution.operationId,
      resourceUid: execution.resourceUid,
      principal: execution.principal,
      generation: execution.generation,
      nativeIdentity,
      closureDigest,
      leaseToken: execution.leaseToken,
    });
    if (intent === "conflict") return { kind: "unknown" };

    const owner = await ownerForWorkerUid(workerUid);
    const outcome = await owner.execute(ownerExecution);
    if (outcome.kind === "confirmed" && outcome.identity !== null) {
      const confirmed = await confirmV1WorkerNativeEffect(sql, {
        operationId: execution.operationId,
        leaseToken: execution.leaseToken,
        confirmedReceipt: outcome.identity.generation,
      });
      if (!confirmed) return { kind: "unknown" };
      if (
        !(await ownsV1OperationClaim(sql, execution, {
          expectedFormUrl: EDGE_FORM_URLS.WorkerDeployment,
        }))
      ) {
        return { kind: "unknown" };
      }
      return {
        kind: "complete",
        observed: {
          ready: true,
          active: true,
          selectedVersions: sortedSelectedVersions(spec.versions).map((item) => ({
            resourceUid: item.resourceUid,
            weight: item.weight,
          })),
        } satisfies JsonObject,
        output: {},
      };
    }
    if (outcome.kind === "not_dispatched") {
      const mappedCode =
        outcome.code === "fetch_unavailable"
          ? "handler_mismatch"
          : outcome.code === "deployment_missing"
            ? "dependency_conflict"
            : "backend_unavailable";
      return {
        kind: "no_effect",
        code: mappedCode,
        message: `WorkerDeployment was not dispatched (${outcome.code}).`,
      };
    }
    if (outcome.kind === "abandoned_before_activation") {
      return {
        kind: "no_effect",
        code: "backend_unavailable",
        message: "WorkerDeployment publication was abandoned before activation.",
      };
    }
    return { kind: "unknown" };
  }

  const backend: V2Backend = {
    id: backendId,
    targetKey,
    execute: apply,
    reconcile: apply,
  };

  return {
    backend,
    async observe(context) {
      const principal = context.principal.principal;
      const specObj = context.resource.confirmed?.spec ?? context.resource.spec;
      let spec: WorkerDeploymentSpec;
      try {
        spec = parseWorkerDeploymentSpec(specObj);
      } catch {
        throw temporarilyUnavailable({ detail: "WorkerDeployment spec is invalid." });
      }
      const active = await readActiveV1WorkerDeployment(sql, {
        principal,
        workerUid: spec.worker.resourceUid,
      });
      if (!active || active.deploymentUid !== context.resource.uid || !active.active) {
        return {
          observed: { ready: false, active: false, selectedVersions: [] },
          output: {},
        };
      }
      const owner = ownerIfOpen
        ? await ownerIfOpen(spec.worker.resourceUid).catch(() => null)
        : await ownerForWorkerUid(spec.worker.resourceUid).catch(() => null);
      if (!owner) {
        return {
          observed: { ready: false, active: false, selectedVersions: [] },
          output: {},
        };
      }
      const serving = await owner
        .observeServing({
          workerResourceUid: spec.worker.resourceUid,
          targetKey,
        })
        .catch(() => ({ kind: "unknown" as const }));
      const expected = sortedSelectedVersions(spec.versions);
      if (
        serving.kind !== "serving" ||
        serving.workerResourceUid !== spec.worker.resourceUid ||
        serving.targetKey !== targetKey ||
        canonicalJson(
          serving.versions.map((item) => ({
            resourceUid: item.workerVersionUid,
            weight: item.weight,
          })),
        ) !== canonicalJson(expected)
      ) {
        return {
          observed: { ready: false, active: false, selectedVersions: [] },
          output: {},
        };
      }
      return {
        observed: {
          ready: true,
          active: true,
          selectedVersions: expected.map((item) => ({
            resourceUid: item.resourceUid,
            weight: item.weight,
          })),
        },
        output: {},
      };
    },
  };
}

/**
 * Custom Takoform v1 backend for WorkerEndpoint/1.0.0/ driving WorkerdWorkerRuntimeOwner
 * and the shared HTTPS frontend (`SelfhostV1WorkerEndpointPorts`).
 */
export function createSelfhostV1WorkerEndpointBackend(options: {
  readonly sql: Sql;
  readonly targetKey: string;
  readonly ownerForWorkerUid: (workerUid: string) => Promise<SelfhostV1WorkerRuntimeOwner>;
  readonly ownerIfOpen?: (workerUid: string) => Promise<SelfhostV1WorkerRuntimeOwner | null>;
  readonly endpointPorts: SelfhostV1WorkerEndpointPorts;
  readonly backendId?: string;
}): TakoformV1CustomBackendOption {
  const {
    sql,
    targetKey,
    ownerForWorkerUid,
    ownerIfOpen,
    endpointPorts,
    backendId = SELFHOST_V1_WORKER_ENDPOINT_BACKEND_ID,
  } = options;

  async function apply(execution: V2Execution): Promise<V2BackendResult> {
    if (
      execution.form !== EDGE_FORM_URLS.WorkerEndpoint ||
      execution.backendId !== backendId ||
      execution.targetKey !== targetKey
    ) {
      return { kind: "unknown" };
    }
    if (
      !(await ownsV1OperationClaim(sql, execution, {
        expectedFormUrl: EDGE_FORM_URLS.WorkerEndpoint,
      }))
    ) {
      return { kind: "unknown" };
    }

    let spec: WorkerEndpointSpec;
    try {
      spec = parseWorkerEndpointSpec(execution.spec);
    } catch {
      return {
        kind: "no_effect",
        code: "dependency_conflict",
        message: "WorkerEndpoint spec is invalid.",
      };
    }
    const workerUid = spec.worker.resourceUid;
    let hostname: string;
    try {
      hostname =
        typeof execution.previousOutput?.hostname === "string"
          ? execution.previousOutput.hostname
          : endpointPorts.assignHostname({
              resourceUid: execution.resourceUid,
              space: execution.space,
              name: execution.name,
            });
    } catch {
      return {
        kind: "no_effect",
        code: "route_unavailable",
        message: "WorkerEndpoint hostname assignment is unavailable.",
      };
    }
    const url = `https://${hostname}/`;
    const address: V2WorkerEndpointAddress = {
      endpointUid: execution.resourceUid,
      workerUid,
      hostname,
      url,
    };
    const ownerExecution: V2Execution = { ...execution, form: WORKER_ENDPOINT_FORM_URL };

    if (execution.action === "delete") {
      const effects = await listV1WorkerNativeEffectsForResource(sql, {
        principal: execution.principal,
        resourceUid: execution.resourceUid,
      });
      for (const effect of effects) {
        const staged = await stageV1WorkerNativeDeletion(sql, {
          operationId: execution.operationId,
          nativeIdentity: effect.nativeIdentity,
          resourceUid: execution.resourceUid,
          principal: execution.principal,
          leaseToken: execution.leaseToken,
        });
        if (staged === "conflict") return { kind: "unknown" };
      }

      const owner = await ownerForWorkerUid(workerUid);
      const outcome = await owner.execute(ownerExecution);
      const ownerRouteCleared =
        (outcome.kind === "confirmed" &&
          (outcome.identity === null || !outcome.identity.hostnames.includes(hostname))) ||
        (outcome.kind === "confirmed_route_absent" &&
          outcome.endpointResourceUid === execution.resourceUid &&
          outcome.assignedHostname === hostname);
      if (!ownerRouteCleared) {
        return { kind: "unknown" };
      }
      if (!endpointPorts.observeRouteAbsent) {
        return { kind: "unknown" };
      }
      const absent = await endpointPorts.observeRouteAbsent(address, execution);
      if (absent.absent !== true) {
        return { kind: "unknown" };
      }
      for (const effect of effects) {
        const marked = await markV1WorkerNativeDeletionDeleted(sql, {
          operationId: execution.operationId,
          nativeIdentity: effect.nativeIdentity,
          leaseToken: execution.leaseToken,
        });
        if (!marked) return { kind: "unknown" };
      }
      if (
        !(await ownsV1OperationClaim(sql, execution, {
          expectedFormUrl: EDGE_FORM_URLS.WorkerEndpoint,
        }))
      ) {
        return { kind: "unknown" };
      }
      return { kind: "complete", observed: {}, output: {} };
    }

    const worker = await readConfirmedV1ResourceForTarget(sql, {
      principal: execution.principal,
      targetKey,
      uid: workerUid,
      formUrl: EDGE_FORM_URLS.ModuleWorker,
    });
    if (!worker) {
      return {
        kind: "no_effect",
        code: "dependency_conflict",
        message: "Target ModuleWorker is not confirmed.",
      };
    }

    // Enforce single live WorkerEndpoint per ModuleWorker.
    const competing = await sql.query(
      `SELECT uid FROM tf_v1_resources
       WHERE principal = ? AND form_url = ?
         AND uid <> ? AND deleted_at IS NULL AND phase <> 'deleting'
         AND json_extract(spec_json, '$.worker.resourceUid') = ?
       LIMIT 1`,
      [execution.principal, EDGE_FORM_URLS.WorkerEndpoint, execution.resourceUid, workerUid],
    );
    if (competing.length > 0) {
      return {
        kind: "no_effect",
        code: "dependency_conflict",
        message: "Another WorkerEndpoint already exists for this ModuleWorker.",
      };
    }

    const activeDeployment = await readActiveV1WorkerDeployment(sql, {
      principal: execution.principal,
      workerUid,
    });
    if (
      !activeDeployment?.active ||
      !activeDeployment.ready ||
      activeDeployment.versions.length === 0
    ) {
      return {
        kind: "no_effect",
        code: "route_unavailable",
        message: "No active ready WorkerDeployment exists for this ModuleWorker.",
      };
    }
    for (const version of activeDeployment.versions) {
      const projected = projectV1WorkerVersionSpecToV2(version.spec);
      if (!projected.ok || !hasHttpCapability(projected.spec)) {
        return {
          kind: "no_effect",
          code: "handler_mismatch",
          message: "Active WorkerDeployment does not export fetch or static assets.",
        };
      }
    }

    const nativeIdentity = endpointNativeIdentity(execution.resourceUid, execution.generation);
    const closureDigest = await bytesDigest(
      new TextEncoder().encode(
        canonicalJson({
          resourceUid: execution.resourceUid,
          generation: execution.generation,
          workerUid,
          hostname,
          url,
        }),
      ),
    );
    const intent = await recordV1WorkerNativeEffectIntent(sql, {
      operationId: execution.operationId,
      resourceUid: execution.resourceUid,
      principal: execution.principal,
      generation: execution.generation,
      nativeIdentity,
      closureDigest,
      leaseToken: execution.leaseToken,
    });
    if (intent === "conflict") return { kind: "unknown" };

    const owner = await ownerForWorkerUid(workerUid);
    const outcome = await owner.execute(ownerExecution);
    if (outcome.kind === "not_dispatched") {
      const mappedCode =
        outcome.code === "fetch_unavailable"
          ? "handler_mismatch"
          : outcome.code === "deployment_missing"
            ? "route_unavailable"
            : "backend_unavailable";
      return {
        kind: "no_effect",
        code: mappedCode,
        message: `WorkerEndpoint route was not dispatched (${outcome.code}).`,
      };
    }
    if (outcome.kind === "abandoned_before_activation") {
      return {
        kind: "no_effect",
        code: "route_unavailable",
        message: "WorkerEndpoint route publication was abandoned before activation.",
      };
    }
    if (
      outcome.kind !== "confirmed" ||
      outcome.identity === null ||
      !outcome.identity.hostnames.includes(hostname)
    ) {
      return { kind: "unknown" };
    }

    const tls = await endpointPorts.observeTls(address, execution);
    if (tls.ready !== true) {
      return { kind: "unknown" };
    }

    const confirmed = await confirmV1WorkerNativeEffect(sql, {
      operationId: execution.operationId,
      leaseToken: execution.leaseToken,
      confirmedReceipt: hostname,
    });
    if (!confirmed) return { kind: "unknown" };

    if (
      !(await ownsV1OperationClaim(sql, execution, {
        expectedFormUrl: EDGE_FORM_URLS.WorkerEndpoint,
      }))
    ) {
      return { kind: "unknown" };
    }
    return {
      kind: "complete",
      observed: {
        tlsReady: true,
        activeDeploymentRouteReady: true,
      } satisfies JsonObject,
      output: { hostname, url } satisfies JsonObject,
    };
  }

  const backend: V2Backend = {
    id: backendId,
    targetKey,
    execute: apply,
    reconcile: apply,
  };

  return {
    backend,
    async observe(context) {
      const specObj = context.resource.confirmed?.spec ?? context.resource.spec;
      let spec: WorkerEndpointSpec;
      try {
        spec = parseWorkerEndpointSpec(specObj);
      } catch {
        throw temporarilyUnavailable({ detail: "WorkerEndpoint spec is invalid." });
      }
      const existingHostname =
        typeof context.resource.output.hostname === "string"
          ? context.resource.output.hostname
          : undefined;
      const existingUrl =
        typeof context.resource.output.url === "string" ? context.resource.output.url : undefined;
      if (!existingHostname || existingUrl !== `https://${existingHostname}/`) {
        if (context.resource.confirmed === null) {
          return { observed: {}, output: {} };
        }
        throw temporarilyUnavailable({ detail: "WorkerEndpoint output is missing." });
      }
      const owner = ownerIfOpen
        ? await ownerIfOpen(spec.worker.resourceUid).catch(() => null)
        : await ownerForWorkerUid(spec.worker.resourceUid).catch(() => null);
      const serving = owner
        ? await owner
            .observeServing({
              workerResourceUid: spec.worker.resourceUid,
              targetKey,
            })
            .catch(() => ({ kind: "unknown" as const }))
        : { kind: "unknown" as const };
      const routeReady =
        serving.kind === "serving" &&
        serving.workerResourceUid === spec.worker.resourceUid &&
        serving.targetKey === targetKey &&
        serving.hostnames.includes(existingHostname);
      return {
        observed: {
          tlsReady: routeReady,
          activeDeploymentRouteReady: routeReady,
        },
        output: {
          hostname: existingHostname,
          url: existingUrl,
        },
      };
    },
  };
}

/**
 * Single bounded v1 Cron due-poll tick: scans settled active WorkerCronTrigger/1.0.0/
 * rows, claims due UTC minute slots in `tf_v1_worker_cron_matches`, tracks active
 * invocations in `tf_v1_worker_invocations`, and invokes `owner.invokeScheduled`.
 */
export async function runSelfhostV1WorkerCronTick(options: {
  readonly sql: Sql;
  readonly targetKey: string;
  readonly clock?: Clock;
  readonly ownerForWorkerUid: (workerUid: string) => Promise<SelfhostV1WorkerRuntimeOwner>;
}): Promise<number> {
  const { sql, targetKey, clock = () => new Date(), ownerForWorkerUid } = options;
  await fenceExpiredV1WorkerInvocations(sql);
  const nowMs = clock().getTime();
  const dbSafeNowMs = Math.max(nowMs, Date.now());
  const scheduledMinuteMs = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS;
  const scheduledDate = new Date(scheduledMinuteMs);

  const rows = await sql.query(
    `SELECT uid, principal, confirmed_spec_json, backend_id
     FROM tf_v1_resources
     WHERE form_url = ? AND deleted_at IS NULL
       AND confirmed_generation IS NOT NULL
       AND phase = 'idle' AND busy_operation IS NULL
       AND json_extract(observed_json, '$.scheduleReady') = 1
     ORDER BY uid ASC LIMIT ?`,
    [EDGE_FORM_URLS.WorkerCronTrigger, CRON_POLL_LIMIT],
  );

  let dispatched = 0;
  for (const row of rows) {
    if (
      typeof row.uid !== "string" ||
      typeof row.principal !== "string" ||
      v1TargetKeyFromBackendId(row.backend_id) !== targetKey
    ) {
      continue;
    }
    const spec = parseJsonObject(row.confirmed_spec_json);
    const workerUid = spec ? ownGet(spec.worker, "resourceUid") : undefined;
    const cron = spec ? ownGet(spec, "cron") : undefined;
    if (!isIdentifier(workerUid) || typeof cron !== "string" || !isEdgeCron(cron, scheduledDate)) {
      continue;
    }
    const deployment = await readActiveV1WorkerDeployment(sql, {
      principal: row.principal,
      workerUid,
    });
    if (
      !deployment?.active ||
      !deployment.ready ||
      deployment.versions.length === 0 ||
      deployment.versions.some((version) => !version.handlers.includes("scheduled"))
    ) {
      continue;
    }
    // Verify every active weighted version has a confirmed native effect row
    // so invocation custody protects all candidate versions while scheduled runs.
    const versionCustodyTargets: {
      readonly uid: string;
      readonly generation: number;
      readonly operationId: string;
      readonly nativeIdentity: string;
      readonly closureDigest: `sha256:${string}`;
      readonly confirmedReceipt: string;
    }[] = [];
    for (const version of deployment.versions) {
      const versionEffects = await listV1WorkerNativeEffectsForResource(sql, {
        principal: row.principal,
        resourceUid: version.uid,
        limit: 4,
      });
      const versionEffect = versionEffects.find(
        (effect) =>
          effect.state === "confirmed" &&
          effect.generation === version.generation &&
          effect.confirmedReceipt !== null,
      );
      if (!versionEffect?.confirmedReceipt) {
        versionCustodyTargets.length = 0;
        break;
      }
      versionCustodyTargets.push({
        uid: version.uid,
        generation: version.generation,
        operationId: versionEffect.operationId,
        nativeIdentity: versionEffect.nativeIdentity,
        closureDigest: versionEffect.closureDigest,
        confirmedReceipt: versionEffect.confirmedReceipt,
      });
    }
    if (versionCustodyTargets.length !== deployment.versions.length) continue;

    // Also compute nextEdgeCronMatchAt to ensure cron expression remains valid.
    if (nextEdgeCronMatchAt(cron, scheduledMinuteMs) === null) continue;

    const leaseToken = `cron-${crypto.randomUUID()}`;
    const claim = await claimV1WorkerCronMatch(sql, {
      triggerUid: row.uid,
      scheduledMinuteMs,
      leaseToken,
      leaseUntilMs: dbSafeNowMs + INVOCATION_LEASE_MS,
      updatedAtMs: dbSafeNowMs,
    });
    if (claim !== "claimed") continue;

    const admittedInvocations: {
      readonly invocationId: string;
      readonly custodyToken: string;
    }[] = [];
    const retirePreSendInvocations = async (reason: string) => {
      const abortMs = Math.max(clock().getTime(), Date.now());
      for (const entry of admittedInvocations) {
        const receiptDigest = await bytesDigest(
          new TextEncoder().encode(`cron-abort:${reason}:${entry.invocationId}`),
        );
        await retireV1WorkerInvocation(sql, {
          invocationId: entry.invocationId,
          custodyToken: entry.custodyToken,
          retiredAtMs: abortMs,
          retirementReceiptDigest: receiptDigest,
          bodyState: "aborted",
        });
      }
    };

    let admissionOk = true;
    for (const target of versionCustodyTargets) {
      const invocationId = crypto.randomUUID();
      const custodyToken = randomBytes(24).toString("base64url");
      const admitted = await admitV1WorkerInvocation(sql, {
        invocationId,
        custodyToken,
        principal: row.principal,
        targetKey,
        workerUid,
        deploymentUid: deployment.deploymentUid,
        deploymentGeneration: deployment.confirmedGeneration,
        versionUid: target.uid,
        versionGeneration: target.generation,
        versionOperationId: target.operationId,
        nativeIdentity: target.nativeIdentity,
        closureDigest: target.closureDigest,
        confirmedReceipt: target.confirmedReceipt,
        ingressKind: "cron",
        leaseUntilMs: dbSafeNowMs + INVOCATION_LEASE_MS,
      });
      if (admitted === "conflict") {
        admissionOk = false;
        break;
      }
      admittedInvocations.push({ invocationId, custodyToken });
      const authorized = await authorizeV1WorkerInvocationSend(sql, {
        invocationId,
        custodyToken,
        leaseUntilMs: dbSafeNowMs + INVOCATION_LEASE_MS,
      });
      if (!authorized) {
        admissionOk = false;
        break;
      }
    }
    const primaryInvocation = admittedInvocations[0];
    if (!admissionOk || !primaryInvocation) {
      await retirePreSendInvocations("admission-failed");
      await completeV1WorkerCronMatch(sql, {
        triggerUid: row.uid,
        scheduledMinuteMs,
        leaseToken,
        status: "failed",
        updatedAtMs: dbSafeNowMs,
      });
      continue;
    }
    const markedDispatched = await markV1WorkerCronMatchDispatched(sql, {
      triggerUid: row.uid,
      scheduledMinuteMs,
      leaseToken,
      invocationId: primaryInvocation.invocationId,
      updatedAtMs: dbSafeNowMs,
    });
    if (!markedDispatched) {
      await retirePreSendInvocations("dispatch-mark-failed");
      continue;
    }

    let confirmedOutcome: "handler_resolved" | "handler_rejected" | null = null;
    try {
      const owner = await ownerForWorkerUid(workerUid);
      const result = await owner.invokeScheduled({
        triggerUid: row.uid,
        workerUid,
        cron,
        scheduledTime: scheduledMinuteMs,
        matchId: `${row.uid}:${scheduledMinuteMs}`,
      });
      if (result.kind === "handler_resolved" || result.kind === "handler_rejected") {
        confirmedOutcome = result.kind;
        dispatched += 1;
      }
    } catch {
      confirmedOutcome = null;
    }
    // Only retire invocation custody and mark the cron match terminal on a
    // confirmed handler outcome. On post-send "unknown" or transport error,
    // leave invocation custody active until lease expiry so no version/deployment
    // is deleted while an in-flight scheduled invocation may still be executing.
    if (confirmedOutcome !== null) {
      const finishedMs = Math.max(clock().getTime(), Date.now());
      const matchStatus: "succeeded" | "failed" =
        confirmedOutcome === "handler_resolved" ? "succeeded" : "failed";
      for (const entry of admittedInvocations) {
        const receiptDigest = await bytesDigest(
          new TextEncoder().encode(`cron-retire:${entry.invocationId}:${matchStatus}`),
        );
        await retireV1WorkerInvocation(sql, {
          invocationId: entry.invocationId,
          custodyToken: entry.custodyToken,
          retiredAtMs: finishedMs,
          retirementReceiptDigest: receiptDigest,
          bodyState: matchStatus === "succeeded" ? "closed" : "aborted",
        });
      }
      await completeV1WorkerCronMatch(sql, {
        triggerUid: row.uid,
        scheduledMinuteMs,
        leaseToken,
        status: matchStatus,
        invocationId: primaryInvocation.invocationId,
        updatedAtMs: finishedMs,
      });
    }
  }
  return dispatched;
}

/** Bridge `V1ActorNamespaceRuntimePort` onto `SelfhostActorExecutionHost`. */
export function createSelfhostV1ActorRuntimePort(options: {
  readonly sql: Sql;
  readonly targetKey: string;
  readonly actorHost: SelfhostV1ActorHostPort;
}): V1ActorNamespaceRuntimePort {
  const { sql, targetKey, actorHost } = options;
  const graphReader = createV1ActorNamespaceSqlGraphReader({ sql, targetKey });

  return {
    async register(input) {
      const accepted = await graphReader.readAcceptedOperationGraph(
        { principal: input.principal, namespaceUid: input.namespaceUid },
        { operationId: input.operationId, leaseToken: input.leaseToken },
      );
      if (!accepted) return "unknown";
      try {
        await actorHost.registerNamespace({
          tenantId: input.principal,
          namespaceResourceUid: input.namespaceUid,
        });
        const present = await actorHost.hasNamespace({
          tenantId: input.principal,
          namespaceResourceUid: input.namespaceUid,
        });
        return present ? "registered" : "unknown";
      } catch {
        return "unknown";
      }
    },

    async unregister(input) {
      const accepted = await graphReader.readAcceptedDeleteOperation(
        { principal: input.principal, namespaceUid: input.namespaceUid },
        { operationId: input.operationId, leaseToken: input.leaseToken },
      );
      if (!accepted) return "unknown";
      const scope = {
        tenantId: input.principal,
        namespaceResourceUid: input.namespaceUid,
      };
      try {
        if (await actorHost.namespaceAbsent(scope)) return "unregistered";
        await actorHost.forgetNamespace(scope);
        return (await actorHost.namespaceAbsent(scope)) ? "unregistered" : "continue";
      } catch {
        return "unknown";
      }
    },

    async observeCounts(input): Promise<V1ActorNamespaceCounts | { readonly kind: "unknown" }> {
      const scope = {
        tenantId: input.principal,
        namespaceResourceUid: input.namespaceUid,
      };
      try {
        const registered = await actorHost.hasNamespace(scope);
        if (!registered) {
          return {
            ready: false,
            activeActorCount: 0,
            pendingAlarmCount: 0,
            openSocketCount: 0,
          };
        }
        if (actorHost.observeNamespaceRuntime) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 5_000);
          try {
            const live = await actorHost.observeNamespaceRuntime(scope, controller.signal);
            if (live.kind === "confirmed") {
              return {
                ready: true,
                activeActorCount: live.activeActorCount,
                pendingAlarmCount: live.pendingAlarmCount,
                openSocketCount: live.openSocketCount,
              };
            }
          } catch {
            // Fall through to namespaceEmpty check; fail closed if non-empty.
          } finally {
            clearTimeout(timer);
          }
        }
        if (await actorHost.namespaceEmpty(scope)) {
          return {
            ready: true,
            activeActorCount: 0,
            pendingAlarmCount: 0,
            openSocketCount: 0,
          };
        }
        return { kind: "unknown" };
      } catch {
        return { kind: "unknown" };
      }
    },
  };
}

/** Bridge `V1WorkflowRuntimePort` onto a real Workflow host + SQL workflow table. */
export function createSelfhostV1WorkflowRuntimePort(options: {
  readonly sql: Sql;
  readonly targetKey: string;
  readonly workflowHost: SelfhostV1WorkflowHostPort;
}): V1WorkflowRuntimePort {
  const { sql, workflowHost } = options;
  if (
    !workflowHost ||
    typeof workflowHost.registerWorkflow !== "function" ||
    typeof workflowHost.unregisterWorkflow !== "function"
  ) {
    throw new TypeError(
      "v1 Workflow runtime port requires real registerWorkflow and unregisterWorkflow implementations",
    );
  }

  async function hasWorkflowInstancesTable(): Promise<boolean> {
    const rows = await sql.query(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'tf_workflow_instances' LIMIT 1",
    );
    return rows.length === 1;
  }

  async function queryInstanceCounts(
    principal: string,
    workflowUid: string,
  ): Promise<V1WorkflowInstanceCounts> {
    if (!(await hasWorkflowInstancesTable())) return { ...ZERO_WORKFLOW_COUNTS };
    const rows = await sql.query(
      `SELECT status, count(*) AS total FROM tf_workflow_instances
       WHERE tenant_id = ? AND workflow_resource_uid = ?
       GROUP BY status`,
      [principal, workflowUid],
    );
    const counts = { ...ZERO_WORKFLOW_COUNTS };
    for (const row of rows) {
      const status = String(row.status);
      const total = Number(row.total ?? 0);
      if (!Number.isSafeInteger(total) || total < 0) continue;
      if (status in counts) {
        counts[status as keyof V1WorkflowInstanceCounts] = total;
      }
    }
    return counts;
  }

  return {
    async register(input) {
      return await workflowHost.registerWorkflow(input);
    },

    async unregister(input) {
      const outcome = await workflowHost.unregisterWorkflow(input);
      if (outcome !== "unregistered") return outcome;
      if (await hasWorkflowInstancesTable()) {
        const active = await sql.query(
          `SELECT 1 FROM tf_workflow_instances
           WHERE tenant_id = ? AND workflow_resource_uid = ?
             AND status IN ('queued', 'running', 'sleeping', 'waiting')
           LIMIT 1`,
          [input.principal, input.workflowUid],
        );
        if (active.length > 0) return "continue";
        await sql.batch([
          {
            sql: `DELETE FROM tf_workflow_steps
                  WHERE execution_id IN (
                    SELECT execution_id FROM tf_workflow_instances
                    WHERE tenant_id = ? AND workflow_resource_uid = ?
                  )`,
            params: [input.principal, input.workflowUid],
          },
          {
            sql: `DELETE FROM tf_workflow_events
                  WHERE execution_id IN (
                    SELECT execution_id FROM tf_workflow_instances
                    WHERE tenant_id = ? AND workflow_resource_uid = ?
                  )`,
            params: [input.principal, input.workflowUid],
          },
          {
            sql: `DELETE FROM tf_workflow_instances
                  WHERE tenant_id = ? AND workflow_resource_uid = ?`,
            params: [input.principal, input.workflowUid],
          },
        ]);
      }
      return "unregistered";
    },

    async observeInstanceCounts(input) {
      if (workflowHost.observeWorkflowInstanceCounts) {
        return await workflowHost.observeWorkflowInstanceCounts(input);
      }
      try {
        const instanceCounts = await queryInstanceCounts(input.principal, input.workflowUid);
        return { instanceCounts };
      } catch {
        return { kind: "unknown" };
      }
    },
  };
}

/**
 * Compose all enabled Takoform v1 self-host `workerd` Worker-family backends,
 * private binding plane servers, cron/queue/workflow loops, and lifecycle controls.
 *
 * Strict honesty invariant: only Forms whose runtime & prerequisites are supplied
 * are included in `backends`.
 */
export function composeSelfhostV1WorkerBackends(
  options: ComposeSelfhostV1WorkerBackendsOptions,
): SelfhostV1WorkerComposition {
  const {
    sql,
    targetKey,
    clock = () => new Date(),
    workerdBinary = null,
    rootDirectory,
    moduleInspectionRoot,
    configuredInputSealer,
    privateInputsSealKey,
    endpointPorts: initialEndpointPorts,
    workerEndpointSuffix,
    privatePlanes,
    actorHost,
    workflowHost,
  } = options;

  if (!sql || typeof targetKey !== "string" || !targetKey.trim()) {
    throw new TypeError("v1 Worker composition requires SQL and targetKey");
  }
  if (!options.ownerForWorkerUid && (!workerdBinary || !rootDirectory)) {
    throw new TypeError(
      "v1 Worker composition requires either ownerForWorkerUid or workerdBinary + rootDirectory",
    );
  }

  const bundleCustody =
    options.bundleCustody ??
    createWorkerBundleCustody({
      sql,
      source: readOnlyArtifactSource(),
      ledgerMode: "v1",
      now: clock,
    });
  const assetCustody =
    options.assetCustody ??
    createStaticAssetBundleCustody({
      sql,
      source: readOnlyArtifactSource(),
      ledgerMode: "v1",
      now: clock,
    });
  const moduleInspector =
    options.moduleInspector ??
    createWorkerdWorkerModuleInspector({
      binary: workerdBinary,
      ...(moduleInspectionRoot ? { temporaryRoot: moduleInspectionRoot } : {}),
    });

  // In-memory sealed ciphertext cache (never plaintext!) keyed by principal+uid+generation,
  // supplementing tf_v1_worker_version_configured_inputs (which GCs on op completion) and
  // tf_v1_private_inputs (slot='confirmed') decrypted with privateInputsSealKey.
  const sealedConfiguredInputs = new Map<
    string,
    {
      readonly name: string;
      readonly spec: WorkerVersionSpec;
      readonly sealed: V2WorkerVersionSealedInputs;
    }
  >();

  let currentEndpointPorts: SelfhostV1WorkerEndpointPorts | undefined = initialEndpointPorts;
  const assignEndpointHostname = (input: {
    readonly resourceUid: string;
    readonly space: string;
    readonly name: string;
  }): string => {
    if (currentEndpointPorts) {
      return currentEndpointPorts.assignHostname(input);
    }
    if (workerEndpointSuffix) {
      return deriveSelfhostV1WorkerEndpointHostname(input.resourceUid, workerEndpointSuffix);
    }
    throw new TypeError("WorkerEndpoint hostname suffix is not configured");
  };

  const publicationState = createSelfhostV1WorkerPublicationState({
    sql,
    targetKey,
    bundleCustody,
    assetCustody,
    assignEndpointHostname,
  });

  const routeReader = createSelfhostV1WorkerEndpointRouteReader({
    sql,
    targetKey,
  });

  const configuredInputReader: V2CodeConfiguredInputReader | undefined =
    configuredInputSealer || privateInputsSealKey
      ? {
          async read(input) {
            if (input.targetKey !== targetKey || input.spec.requiredSensitiveVars.length === 0) {
              return null;
            }
            if (!(await input.stillCurrent())) return null;
            const versionRow = await readConfirmedV1ResourceForTarget(sql, {
              principal: input.principal,
              targetKey,
              uid: input.resourceUid,
              formUrl: EDGE_FORM_URLS.WorkerVersion,
            });
            if (!versionRow) return null;

            // 1. Try active operation-scoped configured inputs if still present.
            if (configuredInputSealer) {
              const activeRow = await readV1WorkerVersionConfiguredInputs(
                sql,
                versionRow.lastOperation,
              );
              if (activeRow) {
                try {
                  const sealed = JSON.parse(activeRow.sealedJson) as V2WorkerVersionSealedInputs;
                  const opened = await configuredInputSealer.open(
                    {
                      principal: input.principal,
                      space: input.space,
                      name: versionRow.name,
                      form: WORKER_VERSION_FORM_URL,
                      resourceUid: input.resourceUid,
                      spec: input.spec,
                    },
                    sealed,
                  );
                  const owned = snapshotV2WorkerPrivateInputs(opened);
                  if (owned && (await input.stillCurrent())) return owned;
                } catch {
                  // Fall through to confirmed custody.
                }
              }
            }

            // 2. Try persisted confirmed tf_v1_private_inputs (survives restarts).
            if (privateInputsSealKey) {
              const confirmed = await unsealV1ConfirmedPrivateInputs(
                sql,
                privateInputsSealKey,
                input.principal,
                input.resourceUid,
              );
              if (
                confirmed &&
                Object.keys(confirmed).length === input.spec.requiredSensitiveVars.length &&
                input.spec.requiredSensitiveVars.every((name) => Object.hasOwn(confirmed, name)) &&
                (await input.stillCurrent())
              ) {
                return confirmed;
              }
            }

            // 3. Fall back to in-process sealed ciphertext cache opened via keyring.
            if (configuredInputSealer) {
              const cached = sealedConfiguredInputs.get(
                `${input.principal}\0${input.resourceUid}\0${versionRow.confirmedGeneration}`,
              );
              if (cached) {
                try {
                  const opened = await configuredInputSealer.open(
                    {
                      principal: input.principal,
                      space: input.space,
                      name: cached.name,
                      form: WORKER_VERSION_FORM_URL,
                      resourceUid: input.resourceUid,
                      spec: cached.spec,
                    },
                    cached.sealed,
                  );
                  const owned = snapshotV2WorkerPrivateInputs(opened);
                  if (owned && (await input.stillCurrent())) return owned;
                } catch {
                  return null;
                }
              }
            }
            return null;
          },
        }
      : undefined;

  const owners = new Map<string, Promise<SelfhostV1WorkerRuntimeOwner>>();
  const settledOwners = new Map<string, SelfhostV1WorkerRuntimeOwner>();
  let closed = false;
  let restorationComplete = true;

  const hasQueueCapabilityAuthority = Boolean(
    privatePlanes?.queue || typeof options.mintQueueCapability === "function",
  );
  const queueEnabled = Boolean(
    hasQueueCapabilityAuthority &&
      (options.enableQueueConsumer || options.queueCustody || privatePlanes?.queue),
  );
  const queueCustody = queueEnabled
    ? (options.queueCustody ?? createQueueCustody({ sql, clock }))
    : undefined;

  const kvPlaneEnabled = Boolean(privatePlanes?.kv || options.bindingPlaneCapabilities?.kv);
  const objectBucketPlaneEnabled = Boolean(
    privatePlanes?.objectBucket || options.bindingPlaneCapabilities?.objectBucket,
  );
  const sqlitePlaneEnabled = Boolean(
    privatePlanes?.sqlite || options.bindingPlaneCapabilities?.sqlite,
  );
  const queueProducerPlaneEnabled = Boolean(
    privatePlanes?.queueProducer || options.bindingPlaneCapabilities?.queueProducer,
  );

  // Real Actor forwarding + retirement wiring (fail closed unless both are wired).
  const DB_NOW_MS = `(CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER))`;
  const v1ActorBindingAuthority:
    | Parameters<typeof createV2ActorForwardBoot>[0]["authority"]
    | undefined = actorHost
    ? {
        async resolveCurrentBinding(claim, bindingName) {
          if (claim.targetKey !== targetKey || claim.space !== edgeBackendSpace(claim.principal)) {
            return null;
          }
          const resolved = await resolveV1BindingTarget(claim, "actorBindings", bindingName);
          if (!resolved) return null;
          const ns = resolved.resource;
          const className = ownGet(ns.confirmedSpec, "className");
          if (typeof className !== "string" || className.length === 0) return null;
          const present = await actorHost
            .hasNamespace({
              tenantId: claim.principal,
              namespaceResourceUid: ns.uid,
            })
            .catch(() => false);
          if (!present) return null;
          return {
            tenantId: claim.principal,
            namespaceResourceUid: ns.uid,
            className,
            runtimeClassRef: ACTOR_ABI_INTERFACE_REFS.v2,
            vector: resolved.vector,
          };
        },
        async recoverableBinding(claim, bindingName, binding) {
          const resolved = await this.resolveCurrentBinding(claim, bindingName);
          return (
            resolved !== null &&
            resolved.tenantId === binding.tenantId &&
            resolved.namespaceResourceUid === binding.namespaceResourceUid &&
            canonicalJson(resolved.runtimeClassRef) === canonicalJson(binding.runtimeClassRef)
          );
        },
      }
    : undefined;

  async function hasAcceptedV1ActorIncarnationWithdrawal(
    input: ActorIncarnationRetirement,
    scope: { readonly tenantId: string; readonly namespaceResourceUid: string },
  ): Promise<boolean> {
    if (input.targetKey !== targetKey) return false;
    const rows = await sql.query(
      `SELECT source_resource.backend_id AS source_backend_id,
              retirement_resource.backend_id AS retirement_backend_id,
              namespace.backend_id AS namespace_backend_id,
              worker.backend_id AS worker_backend_id
       FROM tf_v1_operations AS source_op
       JOIN tf_v1_resources AS source_resource ON source_resource.uid = source_op.resource_uid
       JOIN tf_v1_operations AS retirement_op ON retirement_op.id = ?
       JOIN tf_v1_resources AS retirement_resource
         ON retirement_resource.uid = retirement_op.resource_uid
       JOIN tf_v1_resources AS namespace ON namespace.uid = ?
       JOIN tf_v1_resources AS worker ON worker.uid = ?
       WHERE source_op.id = ?
         AND source_op.principal = ?
         AND source_op.status = 'succeeded' AND source_op.effect = 'complete'
         AND source_resource.form_url IN (?, ?)
         AND source_resource.principal = source_op.principal
         AND json_extract(source_op.accepted_spec_json, '$.worker.resourceUid') = ?
         AND retirement_op.principal = source_op.principal
         AND retirement_op.id <> source_op.id
         AND retirement_op.rowid > source_op.rowid
         AND retirement_op.action IN ('create', 'update', 'delete')
         AND (
           (retirement_op.status = 'succeeded' AND retirement_op.effect = 'complete')
           OR (retirement_op.status = 'pending'
               AND retirement_op.lease_token IS NOT NULL
               AND retirement_op.lease_until_ms > ${DB_NOW_MS}
               AND retirement_resource.busy_operation = retirement_op.id
               AND retirement_resource.last_operation = retirement_op.id
               AND (? IS NULL OR retirement_op.lease_token = ?))
         )
         AND retirement_resource.form_url IN (?, ?)
         AND retirement_resource.principal = retirement_op.principal
         AND json_extract(retirement_op.accepted_spec_json, '$.worker.resourceUid') = ?
         AND namespace.form_url = ? AND namespace.principal = ?
         AND json_extract(namespace.spec_json, '$.worker.resourceUid') = ?
         AND worker.form_url = ? AND worker.principal = ?
       LIMIT 1`,
      [
        input.retirementOperationId,
        scope.namespaceResourceUid,
        input.workerResourceUid,
        input.sourceOperationId,
        scope.tenantId,
        EDGE_FORM_URLS.WorkerDeployment,
        EDGE_FORM_URLS.WorkerEndpoint,
        input.workerResourceUid,
        input.retirementLeaseToken ?? null,
        input.retirementLeaseToken ?? null,
        EDGE_FORM_URLS.WorkerDeployment,
        EDGE_FORM_URLS.WorkerEndpoint,
        input.workerResourceUid,
        EDGE_FORM_URLS.ActorNamespace,
        scope.tenantId,
        input.workerResourceUid,
        EDGE_FORM_URLS.ModuleWorker,
        scope.tenantId,
      ],
    );
    const row = rows[0];
    if (!row) return false;
    return (
      v1TargetKeyFromBackendId(row.source_backend_id) === targetKey &&
      v1TargetKeyFromBackendId(row.retirement_backend_id) === targetKey &&
      v1TargetKeyFromBackendId(row.namespace_backend_id) === targetKey &&
      v1TargetKeyFromBackendId(row.worker_backend_id) === targetKey
    );
  }

  const builtActorForwardBoot =
    actorHost &&
    v1ActorBindingAuthority &&
    typeof actorHost.fetch === "function" &&
    typeof actorHost.reserveDuplex === "function" &&
    typeof options.actorForwardSocketDirectory === "string" &&
    isAbsolute(options.actorForwardSocketDirectory)
      ? createV2ActorForwardBoot({
          sql,
          targetKey,
          authority: v1ActorBindingAuthority,
          physical: {
            fetch: actorHost.fetch.bind(actorHost),
            reserveDuplex: actorHost.reserveDuplex.bind(actorHost),
          },
          privateSocketDirectory: options.actorForwardSocketDirectory,
          canInvoke: () => restorationComplete && !closed,
          ledgerMode: "v1",
        })
      : undefined;

  const builtActorRetirement: OpenWorkerdWorkerRuntimeOwnerOptions["v2ActorRetirement"] =
    actorHost && typeof actorHost.quiesceIncarnation === "function"
      ? {
          async quiesceIncarnation(input) {
            const captured = structuredClone(input);
            if (captured.targetKey !== targetKey) {
              throw new Error("v1 Actor retirement target mismatch");
            }
            await actorHost.quiesceIncarnation?.(captured, (scope) =>
              hasAcceptedV1ActorIncarnationWithdrawal(captured, scope),
            );
          },
        }
      : undefined;

  const effectiveActorRetirement = options.v2ActorRetirement ?? builtActorRetirement;
  const actorForwardReady = Boolean(
    (options.v2ActorForward || builtActorForwardBoot) && effectiveActorRetirement,
  );
  const actorRuntimeReady = Boolean(actorHost && actorForwardReady);

  // Real guarded Workflow execution + Unix-socket forwarding boot (fail closed unless complete).
  const workflowBootConfig = options.workflowBoot;
  if (workflowBootConfig && (workflowHost || options.v2WorkflowForward)) {
    throw new TypeError(
      "v1 Worker composition cannot combine workflowBoot with injected workflowHost or v2WorkflowForward",
    );
  }
  const builtWorkflow = workflowBootConfig
    ? (() => {
        if (
          !workerdBinary ||
          !isAbsolute(workerdBinary) ||
          !isAbsolute(workflowBootConfig.guardBinary) ||
          !isAbsolute(workflowBootConfig.privateSocketDirectory) ||
          !Number.isSafeInteger(workflowBootConfig.maximumRegistrations) ||
          workflowBootConfig.maximumRegistrations < 1 ||
          workflowBootConfig.maximumRegistrations > 64 ||
          (workflowBootConfig.temporaryRoot !== undefined &&
            !isAbsolute(workflowBootConfig.temporaryRoot)) ||
          typeof moduleInspector.inspectWorkflowClass !== "function"
        ) {
          throw new TypeError(
            "v1 Workflow boot requires absolute workerdBinary, guardBinary, privateSocketDirectory, inspector, and maximumRegistrations in 1..64",
          );
        }
        const inspectWorkflowClass = moduleInspector.inspectWorkflowClass.bind(moduleInspector);
        const v1WorkflowBindingAuthority = {
          async resolveCurrentBinding(claim: V2WorkflowBindingClaim, bindingName: string) {
            if (
              claim.targetKey !== targetKey ||
              claim.space !== edgeBackendSpace(claim.principal)
            ) {
              return null;
            }
            const resolved = await resolveV1BindingTarget(claim, "workflowBindings", bindingName);
            if (!resolved) return null;
            const wf = resolved.resource;
            const workerUid = ownGet(wf.confirmedSpec.worker, "resourceUid");
            const className = ownGet(wf.confirmedSpec, "className");
            if (typeof workerUid !== "string" || typeof className !== "string" || !className) {
              return null;
            }
            const custody = await sql.query(
              `SELECT 1 FROM tf_v1_workflow_custody
               WHERE workflow_uid = ? AND principal = ? AND worker_uid = ? AND class_name = ?
                 AND state = 'registered'
               LIMIT 1`,
              [wf.uid, claim.principal, workerUid, className],
            );
            if (custody.length !== 1) return null;
            return {
              tenantId: claim.principal,
              workflowResourceUid: wf.uid,
              workerUid,
              vector: resolved.vector,
            };
          },
        };
        const workflowSelect = createV2WorkflowNativeSelection({
          sql,
          targetKey,
          ledgerMode: "v1",
          ownerForWorkerUid: async (uid) => {
            const owner = await ownerForWorkerUid(uid);
            if (typeof owner.selectWorkflowExecution !== "function") {
              throw new Error("v1 Workflow native Worker owner lacks selectWorkflowExecution");
            }
            return {
              observeServing: owner.observeServing.bind(owner),
              selectWorkflowExecution: owner.selectWorkflowExecution.bind(owner),
            };
          },
          publicationState,
          inspector: { inspectWorkflowClass },
        });
        const workflowDataPlaneAddress =
          workflowBootConfig.dataPlaneAddress ??
          (privatePlanes?.sqlite
            ? () => `127.0.0.1:${privatePlanes.sqlite?.privatePort}`
            : undefined);
        const workflowPrepare = createV2WorkflowForwardRuntime({
          select: workflowSelect,
          ...(workflowBootConfig.temporaryRoot === undefined
            ? {}
            : { temporaryRoot: workflowBootConfig.temporaryRoot }),
          ...(workflowDataPlaneAddress === undefined
            ? {}
            : { dataPlaneAddress: workflowDataPlaneAddress }),
        });
        const executionHost = createWorkerdWorkflowExecutionHost({
          guardBinary: workflowBootConfig.guardBinary,
          workerdBinary,
          maximumRegistrations: workflowBootConfig.maximumRegistrations,
          prepare: workflowPrepare,
        });
        const workflowRuntime = createWorkflowRuntime({
          sql,
          clock,
          randomId: workflowBootConfig.randomId ?? (() => crypto.randomUUID()),
          waitUntil:
            workflowBootConfig.waitUntil ??
            (async (epochMs, signal) => {
              while (Date.now() < epochMs) {
                await delay(Math.min(epochMs - Date.now(), 60_000), undefined, { signal });
              }
              if (signal.aborted) throw signal.reason;
            }),
          host: executionHost,
          v2ResourceAuthority: createV2WorkflowResourceAuthority(sql, { ledgerMode: "v1" }),
          ...(workflowBootConfig.leaseMs === undefined
            ? {}
            : { leaseMs: workflowBootConfig.leaseMs }),
        });
        const dueScheduler = createWorkflowDueScheduler({
          sql,
          clock,
          runtime: workflowRuntime,
          acceptedV2TargetKey: targetKey,
          ledgerMode: "v1",
        });
        const forwardBoot = createV2WorkflowForwardBoot({
          sql,
          targetKey,
          authority: v1WorkflowBindingAuthority,
          instances: workflowRuntime.instances,
          privateSocketDirectory: workflowBootConfig.privateSocketDirectory,
          ledgerMode: "v1",
        });

        const deleteClaimSql = `EXISTS (
          SELECT 1 FROM tf_v1_resources AS workflow_resource
          JOIN tf_v1_operations AS workflow_op ON workflow_op.id = workflow_resource.busy_operation
          WHERE workflow_resource.uid = ? AND workflow_resource.principal = ?
            AND workflow_resource.form_url = ? AND workflow_resource.deleted_at IS NULL
            AND workflow_resource.phase = 'deleting'
            AND workflow_resource.generation = ? AND workflow_resource.last_operation = ?
            AND json_valid(workflow_resource.backend_id)
            AND json_array_length(workflow_resource.backend_id) = 3
            AND json_extract(workflow_resource.backend_id, '$[0]') = 'v2'
            AND json_extract(workflow_resource.backend_id, '$[2]') = ?
            AND workflow_op.id = ? AND workflow_op.resource_uid = workflow_resource.uid
            AND workflow_op.principal = workflow_resource.principal
            AND workflow_op.generation = workflow_resource.generation
            AND workflow_op.action = 'delete' AND workflow_op.status = 'pending'
            AND workflow_op.dispatch_possible = 1
            AND workflow_op.lease_token = ? AND workflow_op.lease_until_ms > ${DB_NOW_MS}
        )`;
        const deleteClaimParams = (input: V1WorkflowRegistrationInput) => [
          input.workflowUid,
          input.principal,
          EDGE_FORM_URLS.DurableWorkflow,
          input.generation,
          input.operationId,
          targetKey,
          input.operationId,
          input.leaseToken,
        ];
        const ownsDeleteClaim = async (input: V1WorkflowRegistrationInput): Promise<boolean> => {
          const rows = await sql.query(
            `SELECT 1 AS claimed WHERE ${deleteClaimSql}`,
            deleteClaimParams(input),
          );
          return rows.length === 1;
        };

        const host: SelfhostV1WorkflowHostPort = {
          async registerWorkflow(input) {
            if (
              closed ||
              input.targetKey !== targetKey ||
              input.space !== edgeBackendSpace(input.principal)
            ) {
              return "unknown";
            }
            // If an active WorkerDeployment already serves this ModuleWorker, prove every
            // active version's held WorkerBundle exports the declared Workflow class.
            const active = await readActiveV1WorkerDeployment(sql, {
              principal: input.principal,
              workerUid: input.workerUid,
            });
            if (active?.active && active.ready && active.versions.length > 0) {
              for (const version of active.versions) {
                const bundleUid = ownGet(version.spec.bundle, "resourceUid");
                if (typeof bundleUid !== "string") return "unknown";
                const bundleResource = await readConfirmedV1ResourceForTarget(sql, {
                  principal: input.principal,
                  targetKey,
                  uid: bundleUid,
                  formUrl: EDGE_FORM_URLS.WorkerBundle,
                });
                if (!bundleResource) return "unknown";
                try {
                  const held = await bundleCustody.readHeldVerified({
                    targetResourceUid: bundleResource.uid,
                    principal: input.principal,
                    space: input.space,
                    expectedSpec: bundleResource.confirmedSpec,
                    expectedObserved: bundleResource.observed,
                    stillAuthorized: async () => !closed,
                  });
                  const verdict = await inspectWorkflowClass({
                    mainModule: held.manifest.entrypoint,
                    modules: held.manifest.files.map((file, index) => ({
                      name: file.path,
                      mediaType: file.mediaType,
                      digest: `sha256:${file.sha256}` as const,
                      bytes: new Uint8Array(held.files[index] ?? []),
                    })),
                    className: input.className,
                  });
                  if (verdict.outcome !== "valid") return "unknown";
                } catch {
                  return "unknown";
                }
              }
            }
            return "registered";
          },

          async unregisterWorkflow(input) {
            if (
              closed ||
              input.targetKey !== targetKey ||
              input.space !== edgeBackendSpace(input.principal)
            ) {
              return "unknown";
            }
            const scope = { tenantId: input.principal, workflowResourceUid: input.workflowUid };
            try {
              if (!(await ownsDeleteClaim(input))) return "unknown";
              const rows = await sql.query(
                `SELECT instance_id, retention_until FROM tf_workflow_instances
                 WHERE tenant_id = ? AND workflow_resource_uid = ?
                 ORDER BY instance_id LIMIT 64`,
                [scope.tenantId, scope.workflowResourceUid],
              );
              if (rows.length > 64) return "unknown";
              if (rows.length === 0) {
                return (await ownsDeleteClaim(input)) ? "unregistered" : "unknown";
              }
              const nowMs = clock().getTime();
              for (const row of rows) {
                if (
                  typeof row.instance_id !== "string" ||
                  typeof row.retention_until !== "number" ||
                  !Number.isSafeInteger(row.retention_until) ||
                  !(await ownsDeleteClaim(input))
                ) {
                  return "unknown";
                }
                if (row.retention_until <= nowMs) {
                  await workflowRuntime.retireExpiredForResourceDelete(scope, row.instance_id);
                } else {
                  await workflowRuntime.instances.terminate(scope, row.instance_id);
                }
              }
              if (!(await ownsDeleteClaim(input))) return "unknown";
              const ids = rows.map((row) => row.instance_id as string);
              const slots = ids.map(() => "?").join(", ");
              const guardParams = deleteClaimParams(input);
              const parent = `tenant_id = ? AND workflow_resource_uid = ? AND instance_id IN (${slots})
                AND (status IN ('complete','errored','terminated') OR retention_until <= ?)
                AND run_owner IS NULL AND run_lease_until IS NULL`;
              const parentParams = [
                scope.tenantId,
                scope.workflowResourceUid,
                ...ids,
                clock().getTime(),
              ];
              const statements = [
                "tf_workflow_steps",
                "tf_workflow_events",
                "tf_workflow_instances",
              ].map((table) => ({
                sql: `DELETE FROM ${table} WHERE ${
                  table === "tf_workflow_instances"
                    ? parent
                    : `execution_id IN (SELECT execution_id FROM tf_workflow_instances WHERE ${parent})`
                } AND ${deleteClaimSql}`,
                params: [...parentParams, ...guardParams],
              }));
              const deleted = await sql.batch(statements);
              if (deleted.length !== 3 || deleted[2]?.changes !== rows.length) return "unknown";
              return "continue";
            } catch {
              return "unknown";
            }
          },

          async observeWorkflowInstanceCounts(input) {
            if (
              closed ||
              input.targetKey !== targetKey ||
              input.space !== edgeBackendSpace(input.principal)
            ) {
              return { kind: "unknown" };
            }
            try {
              const custody = await sql.query(
                `SELECT state FROM tf_v1_workflow_custody
                 WHERE workflow_uid = ? AND principal = ? AND worker_uid = ? AND class_name = ?
                 LIMIT 1`,
                [input.workflowUid, input.principal, input.workerUid, input.className],
              );
              const counts = { ...ZERO_WORKFLOW_COUNTS };
              const rows = await sql.query(
                `SELECT status, count(*) AS total FROM tf_workflow_instances
                 WHERE tenant_id = ? AND workflow_resource_uid = ?
                 GROUP BY status`,
                [input.principal, input.workflowUid],
              );
              for (const row of rows) {
                const status = String(row.status);
                const total = Number(row.total ?? 0);
                if (!Number.isSafeInteger(total) || total < 0) continue;
                if (status in counts) {
                  counts[status as keyof V1WorkflowInstanceCounts] = total;
                }
              }
              return {
                ready: custody[0]?.state === "registered",
                instanceCounts: counts,
              };
            } catch {
              return { kind: "unknown" };
            }
          },

          async pollDue() {
            if (closed) return { examined: 0, selected: 0, outcomes: [] };
            return await dueScheduler.pollDue();
          },

          async close() {
            await executionHost.close();
          },
        };

        return {
          host,
          forwardBoot,
          runOne: (
            scope: { readonly tenantId: string; readonly workflowResourceUid: string },
            instanceId: string,
          ) => {
            if (closed) return Promise.reject(new Error("v1 Workflow execution is unavailable"));
            return workflowRuntime.runOne(scope, instanceId);
          },
        };
      })()
    : undefined;

  const effectiveWorkflowHost = workflowHost ?? builtWorkflow?.host;
  const effectiveWorkflowForward = options.v2WorkflowForward ?? builtWorkflow?.forwardBoot;
  const workflowRuntimeReady = Boolean(
    effectiveWorkflowHost &&
      typeof effectiveWorkflowHost.registerWorkflow === "function" &&
      typeof effectiveWorkflowHost.unregisterWorkflow === "function" &&
      effectiveWorkflowForward &&
      typeof effectiveWorkflowForward.openIncarnation === "function",
  );

  // Resolve v1 binding targets for private data-plane brokers.
  async function resolveV1BindingTarget(
    claim: {
      readonly principal: string;
      readonly space: string;
      readonly targetKey: string;
      readonly workerUid: string;
      readonly workerVersionUid: string;
    },
    bindingKind: V1WorkerBindingKey,
    bindingName: string,
  ): Promise<{ readonly resource: V1ConfirmedResource; readonly vector: string } | null> {
    if (claim.targetKey !== targetKey || claim.space !== edgeBackendSpace(claim.principal)) {
      return null;
    }
    const version = await readConfirmedV1ResourceForTarget(sql, {
      principal: claim.principal,
      targetKey,
      uid: claim.workerVersionUid,
      formUrl: EDGE_FORM_URLS.WorkerVersion,
    });
    if (!version) return null;
    const workerUid = ownGet(version.confirmedSpec.worker, "resourceUid");
    if (workerUid !== claim.workerUid) return null;
    const bindings = version.confirmedSpec[bindingKind];
    if (!Array.isArray(bindings)) return null;
    const match = bindings.find((item) => isPlainObject(item) && item.name === bindingName);
    const targetUid = match ? ownGet(match.resource, "resourceUid") : undefined;
    if (typeof targetUid !== "string") return null;
    const resource = await readConfirmedV1ResourceForTarget(sql, {
      principal: claim.principal,
      targetKey,
      uid: targetUid,
      formUrl: V1_WORKER_BINDING_FORM_URLS[bindingKind],
    });
    if (!resource || !bindingTargetReady(bindingKind, resource.observed)) return null;
    return {
      resource,
      vector: canonicalJson({
        versionUid: version.uid,
        versionGeneration: version.confirmedGeneration,
        bindingKind,
        bindingName,
        resourceUid: resource.uid,
        resourceGeneration: resource.confirmedGeneration,
      }),
    };
  }

  async function resolveV1QueueProducerBinding(
    grant: V2QueueProducerBindingGrant,
    bindingName: string,
  ): Promise<V2QueueProducerBindingResolution | null> {
    const resolved = await resolveV1BindingTarget(grant, "queueProducerBindings", bindingName);
    if (!resolved) return null;
    try {
      const queueSpec = parseAtLeastOnceQueueSpec(resolved.resource.confirmedSpec);
      return {
        identity: {
          principal: grant.principal,
          space: grant.space,
          targetKey,
          resourceUid: resolved.resource.uid,
        },
        target: {
          queueId: v1QueueId(resolved.resource.uid),
          messageRetentionSeconds: queueSpec.messageRetentionSeconds,
          deliveryDelaySeconds: queueSpec.deliveryDelaySeconds,
        },
        vector: resolved.vector,
      };
    } catch {
      return null;
    }
  }

  async function observeVersionTarget(input: {
    readonly workerUid: string;
    readonly versionId: string;
    readonly incarnationId: string;
    readonly servingSourceOperationId: string;
  }) {
    const owner = await ownerForWorkerUid(input.workerUid).catch(() => null);
    if (!owner) return { kind: "unknown" as const };
    return await owner.observeVersionTarget(input);
  }

  const kvBroker = privatePlanes?.kv
    ? createSelfhostV2KvBindingBroker({
        store: privatePlanes.kv.store,
        targetKey,
        signingKey: privatePlanes.kv.signingKey,
        observeVersionTarget,
        resolveCurrentBinding: async (grant: V2KvBindingGrant, bindingName: string) => {
          const resolved = await resolveV1BindingTarget(grant, "kvBindings", bindingName);
          if (!resolved) return null;
          return {
            identity: {
              targetKey,
              principal: grant.principal,
              space: grant.space,
              resourceUid: resolved.resource.uid,
            },
            vector: resolved.vector,
          };
        },
      })
    : undefined;

  const objectBucketBroker = privatePlanes?.objectBucket
    ? createSelfhostV2ObjectBucketBindingBroker({
        store: privatePlanes.objectBucket.store,
        targetKey,
        signingKey: privatePlanes.objectBucket.signingKey,
        observeVersionTarget,
        resolveCurrentBucketBinding: async (
          grant: V2ObjectBucketBindingGrant,
          bindingName: string,
        ) => {
          const resolved = await resolveV1BindingTarget(grant, "bucketBindings", bindingName);
          if (!resolved) return null;
          return {
            identity: {
              targetKey,
              principal: grant.principal,
              space: grant.space,
              resourceUid: resolved.resource.uid,
            },
            vector: resolved.vector,
          };
        },
      })
    : undefined;

  const sqliteBroker = privatePlanes?.sqlite
    ? createSelfhostV2SqliteBindingBroker({
        store: privatePlanes.sqlite.store,
        signingKey: privatePlanes.sqlite.signingKey,
        stagingRoot: privatePlanes.sqlite.stagingRoot,
        observeVersionTarget,
        resolveCurrentBinding: async (grant: V2SqliteBindingGrant, bindingName: string) => {
          const resolved = await resolveV1BindingTarget(grant, "sqliteBindings", bindingName);
          if (!resolved) return null;
          return {
            resourceUid: resolved.resource.uid,
            vector: resolved.vector,
          };
        },
        graphStillCurrent: async (grant: V2SqliteBindingGrant) => {
          for (const binding of grant.bindings) {
            const resolved = await resolveV1BindingTarget(grant, "sqliteBindings", binding.name);
            if (!resolved || resolved.resource.uid !== binding.resourceUid) return false;
          }
          return true;
        },
      })
    : undefined;

  const queueProducerBroker =
    privatePlanes?.queueProducer && queueCustody
      ? createSelfhostV2QueueProducerBroker({
          custody: {
            async admitV2Batch({ claim, target, messages }) {
              const resolved = await resolveV1QueueProducerBinding(
                {
                  ...claim,
                  nativeVersionId: "v1-producer",
                  incarnationId: "v1-producer",
                  servingSourceOperationId: claim.workerVersionOperationId,
                  bindings: [{ name: claim.bindingName, resourceUid: claim.queueUid }],
                },
                claim.bindingName,
              );
              if (
                !resolved ||
                resolved.target.queueId !== target.queueId ||
                resolved.target.messageRetentionSeconds !== target.messageRetentionSeconds ||
                resolved.target.deliveryDelaySeconds !== target.deliveryDelaySeconds
              ) {
                return false;
              }
              await queueCustody.admitBatch(target, messages);
              return true;
            },
          },
          targetKey,
          signingKey: privatePlanes.queueProducer.signingKey,
          observeVersionTarget,
          resolveCurrentBinding: resolveV1QueueProducerBinding,
          queueIdForUid: v1QueueId,
        })
      : undefined;

  const queueSettlementAuthority =
    privatePlanes?.queue && queueCustody
      ? createV2QueueSettlementAuthority({
          key: privatePlanes.queue.signingKey,
          scope: {
            native: {
              async observeQueueTarget(input) {
                const owner = await ownerForWorkerUid(input.workerUid).catch(() => null);
                if (!owner) return { kind: "unknown" as const };
                return await owner.observeQueueTarget(input);
              },
            },
            core: {
              async verifyV2QueueSettlementScope(input) {
                const queueId = v1QueueId(input.queueUid);
                const rows = await sql.query(
                  `SELECT state FROM queue_v2_batch_settlements
                   WHERE batch_id = ? AND message_id = ? AND queue_id = ?
                     AND consumer_id = ? AND generation = ? AND lease_token = ?
                   LIMIT 1`,
                  [
                    input.batchId,
                    input.messageId,
                    queueId,
                    input.consumerUid,
                    input.generation,
                    input.leaseToken,
                  ],
                );
                const state = rows[0]?.state;
                if (state === "pending") {
                  return { kind: "confirmed_live", ...input };
                }
                if (state === "settled") {
                  return { kind: "confirmed_receipt", ...input };
                }
                return { kind: "unknown" };
              },
            },
          },
        })
      : undefined;

  const queueSettlementEndpoint =
    queueSettlementAuthority && queueCustody
      ? createV2QueueSettlementEndpoint({
          auth: queueSettlementAuthority,
          custody: queueCustody,
          queueIdForUid: v1QueueId,
        })
      : undefined;

  const reservedPorts = new Set<number>();
  let kvServer: ReturnType<typeof Bun.serve> | undefined;
  let objectBucketServer: ReturnType<typeof Bun.serve> | undefined;
  let sqliteServer: ReturnType<typeof Bun.serve> | undefined;
  let queueProducerServer: ReturnType<typeof Bun.serve> | undefined;
  let queueSettlementServer: ReturnType<typeof Bun.serve> | undefined;

  async function ownerIfOpen(workerUid: string): Promise<SelfhostV1WorkerRuntimeOwner | null> {
    if (options.ownerForWorkerUid) {
      return settledOwners.get(workerUid) ?? null;
    }
    const existing = owners.get(workerUid);
    if (!existing) return null;
    try {
      return await existing;
    } catch {
      return null;
    }
  }

  async function ownerForWorkerUid(workerUid: string): Promise<SelfhostV1WorkerRuntimeOwner> {
    if (closed) throw new Error("v1 Worker composition is closed");
    const existing = owners.get(workerUid);
    if (existing) return await existing;

    const opening = (async (): Promise<SelfhostV1WorkerRuntimeOwner> => {
      if (options.ownerForWorkerUid) {
        const injected = await options.ownerForWorkerUid(workerUid);
        settledOwners.set(workerUid, injected);
        return injected;
      }
      if (!workerdBinary || !rootDirectory) {
        throw new Error("v1 Worker workerd runtime is not configured");
      }
      const workerRow = await readV1ResourceByUid(sql, {
        uid: workerUid,
        formUrl: EDGE_FORM_URLS.ModuleWorker,
        targetKey,
      });
      const workerPrincipal =
        workerRow && typeof workerRow.principal === "string" && workerRow.principal.length > 0
          ? workerRow.principal
          : null;
      const workerIdentity =
        workerPrincipal !== null
          ? Object.freeze({
              principal: workerPrincipal,
              space: edgeBackendSpace(workerPrincipal),
            })
          : null;
      const actorForwardForOwner: OpenWorkerdWorkerRuntimeOwnerOptions["v2ActorForward"] =
        actorRuntimeReady && workerRow?.deleted_at === null
          ? (options.v2ActorForward ??
            (builtActorForwardBoot && workerIdentity
              ? {
                  openIncarnation(source) {
                    return builtActorForwardBoot.openIncarnation({
                      ...source,
                      ...workerIdentity,
                    });
                  },
                }
              : undefined))
          : undefined;
      const ownerRoot = join(rootDirectory, ownerDirectoryKey(workerUid));
      await mkdir(ownerRoot, { recursive: true, mode: 0o700 });
      const opened = await openWorkerdWorkerRuntimeOwner({
        rootDirectory: ownerRoot,
        workerResourceUid: workerUid,
        targetKey,
        publicationState,
        workerdBinary,
        listenerPortForOperation: () => unusedPrivatePort(reservedPorts),
        ...(configuredInputReader ? { configuredInputs: configuredInputReader } : {}),
        ...(actorRuntimeReady &&
        workerRow?.deleted_at === null &&
        actorForwardForOwner &&
        effectiveActorRetirement
          ? {
              deferActorRestoreAdmission: !restorationComplete,
              v2ActorRetirement: effectiveActorRetirement,
              v2ActorForward: actorForwardForOwner,
            }
          : {}),
        ...(workflowRuntimeReady && workerRow?.deleted_at === null && effectiveWorkflowForward
          ? { v2WorkflowForward: effectiveWorkflowForward }
          : {}),
        ...(kvBroker && privatePlanes?.kv
          ? {
              v2KvBinding: {
                address: `127.0.0.1:${privatePlanes.kv.privatePort}`,
                issueGrant: kvBroker.issueGrant.bind(kvBroker),
                resolveCurrentBinding: async (grant, binding) => {
                  const resolved = await resolveV1BindingTarget(grant, "kvBindings", binding);
                  if (!resolved) return null;
                  return {
                    identity: {
                      targetKey,
                      principal: grant.principal,
                      space: grant.space,
                      resourceUid: resolved.resource.uid,
                    },
                    vector: resolved.vector,
                  };
                },
              },
            }
          : {}),
        ...(objectBucketBroker && privatePlanes?.objectBucket
          ? {
              v2ObjectBucketBinding: {
                address: `127.0.0.1:${privatePlanes.objectBucket.privatePort}`,
                issueGrant: objectBucketBroker.issueGrant.bind(objectBucketBroker),
                resolveCurrentBucketBinding: async (grant, binding) => {
                  const resolved = await resolveV1BindingTarget(grant, "bucketBindings", binding);
                  if (!resolved) return null;
                  return {
                    identity: {
                      targetKey,
                      principal: grant.principal,
                      space: grant.space,
                      resourceUid: resolved.resource.uid,
                    },
                    vector: resolved.vector,
                  };
                },
              },
            }
          : {}),
        ...(sqliteBroker && privatePlanes?.sqlite
          ? {
              v2SqliteBinding: {
                address: `127.0.0.1:${privatePlanes.sqlite.privatePort}`,
                issueGrant: sqliteBroker.issueGrant.bind(sqliteBroker),
                resolveCurrentBinding: async (grant, binding) => {
                  const resolved = await resolveV1BindingTarget(grant, "sqliteBindings", binding);
                  if (!resolved) return null;
                  return {
                    resourceUid: resolved.resource.uid,
                    vector: resolved.vector,
                  };
                },
              },
            }
          : {}),
        ...(queueProducerBroker && privatePlanes?.queueProducer
          ? {
              v2QueueProducerBinding: {
                address: `127.0.0.1:${privatePlanes.queueProducer.privatePort}`,
                issueGrant: queueProducerBroker.issueGrant.bind(queueProducerBroker),
                resolveCurrentBinding: resolveV1QueueProducerBinding,
                queueIdForUid: v1QueueId,
              },
            }
          : {}),
        ...(queueSettlementAuthority && privatePlanes?.queue
          ? {
              v2QueueSettlement: {
                address: `127.0.0.1:${privatePlanes.queue.privatePort}`,
                queueIdForUid: v1QueueId,
                bindingToken: queueSettlementAuthority.bindingToken.bind(queueSettlementAuthority),
              },
            }
          : {}),
        v2ServiceBinding: {
          authority: {
            resolveCurrentBinding: async (claim, bindingName) => {
              const resolved = await resolveV1BindingTarget(claim, "serviceBindings", bindingName);
              if (!resolved) return null;
              return {
                identity: {
                  targetKey,
                  principal: claim.principal,
                  space: claim.space,
                  resourceUid: resolved.resource.uid,
                },
                vector: resolved.vector,
                stillCurrent: async () => {
                  const latest = await resolveV1BindingTarget(
                    claim,
                    "serviceBindings",
                    bindingName,
                  );
                  return latest !== null && latest.vector === resolved.vector;
                },
              };
            },
          },
          ownerForResourceUid: async (resourceUid) => {
            const targetOwner = await ownerForWorkerUid(resourceUid).catch(() => null);
            if (!targetOwner?.dispatchServiceBinding) return null;
            return {
              workerResourceUid: targetOwner.workerResourceUid,
              dispatchServiceBinding: targetOwner.dispatchServiceBinding.bind(targetOwner),
            };
          },
        },
      });
      settledOwners.set(workerUid, opened);
      return opened;
    })();

    owners.set(workerUid, opening);
    try {
      return await opening;
    } catch (error) {
      if (owners.get(workerUid) === opening) owners.delete(workerUid);
      throw error;
    }
  }

  async function startPrivatePlaneServers(): Promise<void> {
    if (sqliteBroker && privatePlanes?.sqlite && !sqliteServer) {
      sqliteServer = Bun.serve({
        hostname: "127.0.0.1",
        port: privatePlanes.sqlite.privatePort,
        async fetch(request) {
          return (await sqliteBroker.handle(request)) ?? new Response(null, { status: 404 });
        },
      });
    }
    if (objectBucketBroker && privatePlanes?.objectBucket && !objectBucketServer) {
      objectBucketServer = Bun.serve({
        hostname: "127.0.0.1",
        port: privatePlanes.objectBucket.privatePort,
        async fetch(request) {
          let url: URL;
          try {
            url = new URL(request.url);
          } catch {
            return new Response(null, { status: 404 });
          }
          if (url.pathname !== SELFHOST_V2_OBJECT_BUCKET_BINDING_PATH) {
            return new Response(null, { status: 404 });
          }
          const brokerUrl = new URL(SELFHOST_DATA_PLANE_OBJECTS_PATH, request.url);
          return (
            (await objectBucketBroker.routes(request, brokerUrl)) ??
            new Response(null, { status: 404 })
          );
        },
      });
    }
    if (kvBroker && privatePlanes?.kv && !kvServer) {
      kvServer = Bun.serve({
        hostname: "127.0.0.1",
        port: privatePlanes.kv.privatePort,
        async fetch(request) {
          let url: URL;
          try {
            url = new URL(request.url);
          } catch {
            return new Response(null, { status: 404 });
          }
          if (url.pathname !== SELFHOST_DATA_PLANE_KV_PATH) {
            return new Response(null, { status: 404 });
          }
          return (await kvBroker.handle(request)) ?? new Response(null, { status: 404 });
        },
      });
    }
    if (queueProducerBroker && privatePlanes?.queueProducer && !queueProducerServer) {
      queueProducerServer = Bun.serve({
        hostname: "127.0.0.1",
        port: privatePlanes.queueProducer.privatePort,
        async fetch(request) {
          return (await queueProducerBroker.handle(request)) ?? new Response(null, { status: 404 });
        },
      });
    }
    if (queueSettlementEndpoint && privatePlanes?.queue && !queueSettlementServer) {
      queueSettlementServer = Bun.serve({
        hostname: "127.0.0.1",
        port: privatePlanes.queue.privatePort,
        async fetch(request) {
          return await queueSettlementEndpoint(request);
        },
      });
    }
  }

  async function restoreOwners(): Promise<readonly string[]> {
    await startPrivatePlaneServers();
    if (!rootDirectory || options.ownerForWorkerUid) return [];
    await mkdir(rootDirectory, { recursive: true, mode: 0o700 });
    const rootInfo = await lstat(rootDirectory);
    const canonicalRoot = await realpath(rootDirectory);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || (rootInfo.mode & 0o077) !== 0) {
      throw new Error("v1 Worker owner root is not private");
    }
    const workers = await sql.query(
      `SELECT uid, backend_id FROM tf_v1_resources WHERE form_url = ?`,
      [EDGE_FORM_URLS.ModuleWorker],
    );
    const byKey = new Map<string, string>();
    for (const row of workers) {
      if (typeof row.uid !== "string" || v1TargetKeyFromBackendId(row.backend_id) !== targetKey) {
        continue;
      }
      byKey.set(ownerDirectoryKey(row.uid), row.uid);
    }
    const entries = await readdir(canonicalRoot, { withFileTypes: true });
    const restored: string[] = [];
    const openedRestored: SelfhostV1WorkerRuntimeOwner[] = [];
    restorationComplete = false;
    try {
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory()) continue;
        const uid = byKey.get(entry.name);
        if (!uid) continue;
        const owner = await ownerForWorkerUid(uid);
        openedRestored.push(owner);
        restored.push(uid);
      }
      restorationComplete = true;
      for (const owner of openedRestored) {
        await owner.completeActorRestore?.();
      }
      return restored;
    } catch (error) {
      restorationComplete = false;
      throw error;
    }
  }

  // Queue capability & v1 queue batch delivery + scheduler
  const queueCapability = queueCustody
    ? createSelfhostV2QueueWorkerCapability({
        sql,
        targetKey,
        publicationState,
        ownerForWorkerUid,
        ledgerMode: "v1",
      })
    : undefined;

  async function deliverV1QueueBatchOnce(scope: {
    readonly consumerUid: string;
    readonly principal: string;
    readonly space: string;
    readonly targetKey: string;
  }): Promise<{ readonly kind: "idle" | "unknown" | "handler_resolved" | "handler_rejected" }> {
    if (!queueCustody || !queueCapability || scope.targetKey !== targetKey || closed) {
      return { kind: "unknown" };
    }
    const consumer = await readConfirmedV1ResourceForTarget(sql, {
      principal: scope.principal,
      targetKey,
      uid: scope.consumerUid,
      formUrl: EDGE_FORM_URLS.QueueConsumer,
    });
    if (
      consumer?.phase !== "idle" ||
      consumer.busyOperation !== null ||
      consumer.observed.consumerAttached !== true
    ) {
      return { kind: "idle" };
    }
    let consumerSpec: ReturnType<typeof parseQueueConsumerSpec>;
    try {
      consumerSpec = parseQueueConsumerSpec(consumer.confirmedSpec);
    } catch {
      return { kind: "unknown" };
    }
    const queue = await readConfirmedV1ResourceForTarget(sql, {
      principal: scope.principal,
      targetKey,
      uid: consumerSpec.queue.resourceUid,
      formUrl: EDGE_FORM_URLS.AtLeastOnceQueue,
    });
    if (queue?.observed.queueExists !== true) return { kind: "idle" };

    const queueId = v1QueueId(queue.uid);
    const custodyRows = await sql.query(
      `SELECT generation, state FROM queue_consumer_custody
       WHERE queue_id = ? AND consumer_id = ? AND state = 'active' LIMIT 1`,
      [queueId, consumer.uid],
    );
    const generation = custodyRows[0]?.generation;
    if (typeof generation !== "number" || !Number.isSafeInteger(generation)) {
      return { kind: "idle" };
    }

    const serving = await queueCapability.observeCurrentServing({
      workerUid: consumerSpec.worker.resourceUid,
      principal: scope.principal,
      space: scope.space,
      targetKey,
    });
    if (serving.kind !== "ready" || !serving.snapshot.deployment) {
      return { kind: "unknown" };
    }
    const deployment = serving.snapshot.deployment;

    const mintCapability =
      options.mintQueueCapability ??
      (queueSettlementAuthority
        ? queueSettlementAuthority.mint.bind(queueSettlementAuthority)
        : undefined);
    if (!mintCapability) return { kind: "unknown" };

    // Enforce maxConcurrency against currently leased batches before claiming.
    const activeLeaseRows = await sql.query(
      `SELECT COUNT(DISTINCT lease_token) AS active_batches
       FROM selfhost_queue_messages
       WHERE queue_id = ? AND lease_consumer_id = ? AND lease_generation = ?
         AND lease_token IS NOT NULL AND lease_expires_at_ms > ?`,
      [queueId, consumer.uid, generation, clock().getTime()],
    );
    const activeBatches = Number(activeLeaseRows[0]?.active_batches ?? 0);
    if (!Number.isSafeInteger(activeBatches) || activeBatches >= consumerSpec.maxConcurrency) {
      return { kind: "idle" };
    }

    const readiness = await queueCustody.readiness({
      queueId,
      consumerId: consumer.uid,
      generation,
      maxBatchSize: consumerSpec.maxBatchSize,
      maxBatchTimeoutSeconds: consumerSpec.maxBatchTimeoutSeconds,
    });
    if (readiness.state !== "ready") return { kind: "idle" };

    const claims = await queueCustody.claim({
      queueId,
      consumerId: consumer.uid,
      generation,
      limit: consumerSpec.maxBatchSize,
    });
    if (claims.length === 0) return { kind: "idle" };

    const batchId = `v1qb-${crypto.randomUUID()}`;
    await queueCustody.registerSettlementBatch(batchId, claims);

    let invocationId: string | null = null;
    let custodyToken: string | null = null;
    let sendAttempted = false;
    const owner = await ownerForWorkerUid(consumerSpec.worker.resourceUid);

    let outcome:
      | {
          readonly kind: "handler_resolved" | "handler_rejected";
          readonly workerVersionUid: string;
          readonly workerVersionGeneration: number;
          readonly incarnationOperationId: string;
          readonly receiptDigest: string;
        }
      | { readonly kind: "unknown" } = { kind: "unknown" };
    try {
      outcome = await owner.invokeQueue({
        batchId,
        workerUid: consumerSpec.worker.resourceUid,
        consumerUid: consumer.uid,
        queueUid: queue.uid,
        queueName: queue.name,
        generation,
        servingSourceOperationId: serving.snapshot.sourceOperationId,
        versions: deployment.versions.map((version) => ({
          workerVersionUid: version.uid,
          generation: version.generation,
          weight: version.weight,
        })),
        claims: claims.map((claim) => ({
          queueId: claim.queueId,
          consumerId: claim.consumerId,
          generation: claim.generation,
          leaseToken: claim.leaseToken,
          messageId: claim.messageId,
          body: claim.body,
          enqueuedAtMillis: claim.enqueuedAtMillis,
          attempts: claim.attempts,
        })),
        mintCapability,
        authorizeSend: async (target) => {
          const effects = await listV1WorkerNativeEffectsForResource(sql, {
            principal: scope.principal,
            resourceUid: target.workerVersionUid,
            limit: 4,
          });
          const effect = effects.find(
            (entry) =>
              entry.state === "confirmed" &&
              entry.generation === target.workerVersionGeneration &&
              entry.confirmedReceipt !== null,
          );
          if (!effect?.confirmedReceipt) return "unknown";
          const nextInvocationId = crypto.randomUUID();
          const nextCustodyToken = randomBytes(24).toString("base64url");
          const leaseUntilMs = Math.max(clock().getTime(), Date.now()) + INVOCATION_LEASE_MS;
          const admitted = await admitV1WorkerInvocation(sql, {
            invocationId: nextInvocationId,
            custodyToken: nextCustodyToken,
            principal: scope.principal,
            targetKey,
            workerUid: consumerSpec.worker.resourceUid,
            deploymentUid: deployment.uid,
            deploymentGeneration: deployment.generation,
            versionUid: target.workerVersionUid,
            versionGeneration: target.workerVersionGeneration,
            versionOperationId: effect.operationId,
            nativeIdentity: effect.nativeIdentity,
            closureDigest: effect.closureDigest,
            confirmedReceipt: effect.confirmedReceipt,
            ingressKind: "queue",
            leaseUntilMs,
          });
          if (admitted === "conflict") return "unknown";
          sendAttempted = true;
          const authorized = await authorizeV1WorkerInvocationSend(sql, {
            invocationId: nextInvocationId,
            custodyToken: nextCustodyToken,
            leaseUntilMs,
          });
          if (!authorized) return "unknown";
          invocationId = nextInvocationId;
          custodyToken = nextCustodyToken;
          return "authorized";
        },
        renewLease: async () => {
          if (!invocationId || !custodyToken) return false;
          return await renewV1WorkerInvocationLease(sql, {
            invocationId,
            custodyToken,
            leaseUntilMs: Math.max(clock().getTime(), Date.now()) + INVOCATION_LEASE_MS,
          });
        },
        renewalIntervalMillis: options.queueRenewalIntervalMillis ?? 30_000,
        stillCurrent: () => serving.stillCurrent(),
      });

      if (outcome.kind === "handler_resolved" || outcome.kind === "handler_rejected") {
        const defaultOutcome = outcome.kind === "handler_resolved" ? "ack" : "retry";
        for (const claim of claims) {
          await queueCustody
            .settleRegisteredBatchMessage({
              batchId,
              messageId: claim.messageId,
              expected: {
                queueId: claim.queueId,
                consumerId: claim.consumerId,
                generation: claim.generation,
                leaseToken: claim.leaseToken,
              },
              decision: { outcome: defaultOutcome },
              settlementToken: `default:${batchId}:${claim.messageId}:${defaultOutcome}`,
            })
            .catch(() => "unavailable");
        }
      } else if (invocationId === null && !sendAttempted) {
        // Provably pre-send: safe to release claims immediately.
        for (const claim of claims) {
          await queueCustody.release(claim).catch(() => false);
        }
      }
      return { kind: outcome.kind };
    } catch {
      if (invocationId === null && !sendAttempted) {
        // Provably pre-send: safe to release claims immediately.
        for (const claim of claims) {
          await queueCustody.release(claim).catch(() => false);
        }
      }
      return { kind: "unknown" };
    } finally {
      // Only retire invocation custody on a confirmed handler outcome. On
      // post-send "unknown" or transport error, keep the invocation active
      // until lease expiry so no deployment/version is deleted prematurely.
      if (
        invocationId &&
        custodyToken &&
        (outcome.kind === "handler_resolved" || outcome.kind === "handler_rejected")
      ) {
        const receiptDigest = await bytesDigest(
          new TextEncoder().encode(`queue-retire:${batchId}:${outcome.kind}`),
        );
        await retireV1WorkerInvocation(sql, {
          invocationId,
          custodyToken,
          retiredAtMs: Math.max(clock().getTime(), Date.now()),
          retirementReceiptDigest: receiptDigest,
          bodyState: outcome.kind === "handler_resolved" ? "closed" : "aborted",
        });
      }
    }
  }

  const queueScheduler = queueCustody
    ? createSelfhostV2QueueScheduler({
        sql,
        custody: queueCustody,
        composition: { deliverOnce: deliverV1QueueBatchOnce },
        ledgerMode: "v1",
      })
    : undefined;

  // Assemble the 8 Worker-family backends (honest catalog filtering).
  const moduleWorkerBackend = createV1ModuleWorkerBackend({
    sql,
    targetKey,
    inspectActiveDeployment: async (identity) => {
      const worker = await readConfirmedV1ResourceForTarget(sql, {
        principal: identity.principal,
        targetKey,
        uid: identity.resourceUid,
        formUrl: EDGE_FORM_URLS.ModuleWorker,
      });
      if (!worker) {
        return { kind: "confirmed", activeDeploymentUid: null, ready: false };
      }
      const active = await readActiveV1WorkerDeployment(sql, {
        principal: identity.principal,
        workerUid: identity.resourceUid,
      });
      if (!active?.active) {
        return { kind: "confirmed", activeDeploymentUid: null, ready: false };
      }
      const owner = await ownerIfOpen(identity.resourceUid);
      if (!owner) {
        return {
          kind: "confirmed",
          activeDeploymentUid: active.deploymentUid,
          ready: active.ready,
        };
      }
      const serving = await owner
        .observeServing({ workerResourceUid: identity.resourceUid, targetKey })
        .catch(() => ({ kind: "unknown" as const }));
      return {
        kind: "confirmed",
        activeDeploymentUid: active.deploymentUid,
        ready: serving.kind === "serving",
      };
    },
    verifyRetired: async (execution) => {
      const owner = await ownerIfOpen(execution.resourceUid);
      if (!owner) return "retired";
      const retired = await owner.observeRetirement({}).catch(() => ({ kind: "unknown" as const }));
      return retired.kind === "confirmed_absent" ? "retired" : "draining";
    },
  });

  const workerVersionOption = createSelfhostV1WorkerVersionBackend({
    sql,
    targetKey,
    bundleCustody,
    moduleInspector,
    ...(configuredInputSealer ? { configuredInputSealer } : {}),
    onSealedConfiguredInputs: (entry) => {
      sealedConfiguredInputs.set(`${entry.principal}\0${entry.resourceUid}\0${entry.generation}`, {
        name: entry.name,
        spec: entry.spec,
        sealed: entry.sealed,
      });
    },
    ownerIfOpen,
    kvEnabled: kvPlaneEnabled,
    objectBucketEnabled: objectBucketPlaneEnabled,
    sqliteEnabled: sqlitePlaneEnabled,
    queueProducerEnabled: queueProducerPlaneEnabled,
    actorEnabled: actorRuntimeReady,
    workflowEnabled: workflowRuntimeReady,
  });

  const workerDeploymentOption = createSelfhostV1WorkerDeploymentBackend({
    sql,
    targetKey,
    ownerForWorkerUid,
    ownerIfOpen,
  });

  const workerCronTriggerBackend = createV1WorkerCronTriggerBackend({
    sql,
    targetKey,
    clock,
    verifyScheduleReady: async (input) => {
      if (!input.deployment?.active || !input.deployment.ready) return false;
      const owner = await ownerIfOpen(input.workerUid);
      if (!owner) return true;
      const cap = await owner
        .observeScheduledCapability({
          workerUid: input.workerUid,
          principal: input.principal,
          space: input.space,
          targetKey,
        })
        .catch(() => ({ kind: "unknown" as const }));
      return cap.kind === "confirmed";
    },
  });

  const actorRuntimePort =
    actorRuntimeReady && actorHost
      ? createSelfhostV1ActorRuntimePort({ sql, targetKey, actorHost })
      : undefined;
  const actorNamespaceOption: TakoformV1CustomBackendOption | undefined = actorRuntimePort
    ? {
        backend: createV1ActorNamespaceBackend({
          sql,
          targetKey,
          runtime: actorRuntimePort,
        }),
        observe: async (context) => ({
          observed: {
            ...(await observeV1ActorNamespace(
              sql,
              {
                principal: context.principal.principal,
                space: edgeBackendSpace(context.principal.principal),
                resourceUid: context.resource.uid,
                targetKey,
              },
              context.resource.confirmed?.spec ?? context.resource.spec,
              actorRuntimePort,
            )),
          },
          output: {},
        }),
      }
    : undefined;

  const workflowRuntimePort =
    workflowRuntimeReady && effectiveWorkflowHost
      ? createSelfhostV1WorkflowRuntimePort({
          sql,
          targetKey,
          workflowHost: effectiveWorkflowHost,
        })
      : undefined;
  const durableWorkflowOption: TakoformV1CustomBackendOption | undefined = workflowRuntimePort
    ? {
        backend: createV1DurableWorkflowBackend({
          sql,
          targetKey,
          runtime: workflowRuntimePort,
        }),
        observe: async (context) => {
          const live = await observeV1DurableWorkflow(
            sql,
            {
              principal: context.principal.principal,
              space: edgeBackendSpace(context.principal.principal),
              resourceUid: context.resource.uid,
              targetKey,
            },
            context.resource.confirmed?.spec ?? context.resource.spec,
            workflowRuntimePort,
          );
          return {
            observed: {
              ready: live.ready,
              instanceCounts: { ...live.instanceCounts },
            },
            output: {},
          };
        },
      }
    : undefined;

  function buildBackends(
    endpointPorts: SelfhostV1WorkerEndpointPorts | undefined,
  ): SelfhostV1WorkerBackendsSelection {
    currentEndpointPorts = endpointPorts;
    const workerEndpointOption = endpointPorts
      ? createSelfhostV1WorkerEndpointBackend({
          sql,
          targetKey,
          ownerForWorkerUid,
          ownerIfOpen,
          endpointPorts,
        })
      : undefined;
    return {
      moduleWorker: {
        backend: moduleWorkerBackend,
        observe: async (context) => ({
          observed: {
            ...(await observeV1ModuleWorker(sql, {
              principal: context.principal.principal,
              space: edgeBackendSpace(context.principal.principal),
              resourceUid: context.resource.uid,
              targetKey,
            })),
          },
          output: {},
        }),
      },
      workerVersion: workerVersionOption,
      workerDeployment: workerDeploymentOption,
      workerCronTrigger: {
        backend: workerCronTriggerBackend,
        observe: async (context) => ({
          observed: {
            ...(await observeV1WorkerCronTrigger(
              sql,
              {
                principal: context.principal.principal,
                space: edgeBackendSpace(context.principal.principal),
                resourceUid: context.resource.uid,
                targetKey,
              },
              context.resource.confirmed?.spec ?? context.resource.spec,
              { clock: context.clock },
            )),
          },
          output: {},
        }),
      },
      ...(workerEndpointOption ? { workerEndpoint: workerEndpointOption } : {}),
      ...(queueCapability ? { queueConsumer: { capability: queueCapability } } : {}),
      ...(actorNamespaceOption ? { actorNamespace: actorNamespaceOption } : {}),
      ...(durableWorkflowOption ? { durableWorkflow: durableWorkflowOption } : {}),
    };
  }

  let cronTimer: ReturnType<typeof setInterval> | undefined;
  let queueTimer: ReturnType<typeof setInterval> | undefined;
  let workflowTimer: ReturnType<typeof setInterval> | undefined;
  let cronInFlight: Promise<number> | undefined;
  let workflowInFlight: Promise<void> | undefined;

  function pollCronDue(): Promise<number> {
    if (closed) return Promise.resolve(0);
    if (cronInFlight) return cronInFlight;
    const promise = runSelfhostV1WorkerCronTick({
      sql,
      targetKey,
      clock,
      ownerForWorkerUid,
    }).finally(() => {
      if (cronInFlight === promise) cronInFlight = undefined;
    });
    cronInFlight = promise;
    return promise;
  }

  async function pollQueueDue(): Promise<number> {
    if (closed || !queueScheduler) return 0;
    return await queueScheduler.tick();
  }

  function pollWorkflowDue(): Promise<void> {
    if (closed || !workflowRuntimeReady || !effectiveWorkflowHost?.pollDue)
      return Promise.resolve();
    if (workflowInFlight) return workflowInFlight;
    const promise = Promise.resolve()
      .then(async () => {
        await effectiveWorkflowHost.pollDue?.();
      })
      .finally(() => {
        if (workflowInFlight === promise) workflowInFlight = undefined;
      });
    workflowInFlight = promise;
    return promise;
  }

  function observeOwnerHealth(): SelfhostV1WorkerOwnerHealth {
    let serving = 0;
    let unavailable = 0;
    let idle = 0;
    for (const owner of settledOwners.values()) {
      const state = owner.health();
      if (state === "serving") serving += 1;
      else if (state === "unavailable") unavailable += 1;
      else idle += 1;
    }
    return { owners: settledOwners.size, serving, unavailable, idle };
  }

  function startBackgroundLoops(loopOptions?: {
    readonly cronIntervalMs?: number;
    readonly queueIntervalMs?: number;
    readonly workflowIntervalMs?: number;
    readonly onError?: (lane: string, cause: unknown) => void;
  }): void {
    if (closed) throw new Error("v1 Worker composition is closed");
    const onError = loopOptions?.onError ?? (() => undefined);
    if (!cronTimer) {
      cronTimer = setInterval(() => {
        void pollCronDue().catch((cause: unknown) => onError("takoform-v1-cron", cause));
      }, loopOptions?.cronIntervalMs ?? DEFAULT_CRON_POLL_MS);
    }
    if (queueScheduler && !queueTimer) {
      queueTimer = setInterval(() => {
        void pollQueueDue().catch((cause: unknown) => onError("takoform-v1-queue", cause));
      }, loopOptions?.queueIntervalMs ?? DEFAULT_QUEUE_POLL_MS);
    }
    if (workflowRuntimeReady && effectiveWorkflowHost?.pollDue && !workflowTimer) {
      workflowTimer = setInterval(() => {
        void pollWorkflowDue().catch((cause: unknown) => onError("takoform-v1-workflow", cause));
      }, loopOptions?.workflowIntervalMs ?? DEFAULT_WORKFLOW_POLL_MS);
    }
  }

  let closingPromise: Promise<void> | undefined;
  const settledShutdownOwners = new Set<string>();
  async function close(): Promise<void> {
    if (closingPromise) return await closingPromise;
    closed = true;
    const run = (async () => {
      if (cronTimer) {
        clearInterval(cronTimer);
        cronTimer = undefined;
      }
      if (queueTimer) {
        clearInterval(queueTimer);
        queueTimer = undefined;
      }
      if (workflowTimer) {
        clearInterval(workflowTimer);
        workflowTimer = undefined;
      }
      const collect = (bucket: unknown[], results: readonly PromiseSettledResult<unknown>[]) => {
        for (const result of results) {
          if (result.status === "rejected") bucket.push(result.reason);
        }
      };
      const throwIfFailed = (bucket: readonly unknown[], message: string) => {
        if (bucket.length === 1) throw bucket[0];
        if (bucket.length > 1) throw new AggregateError(bucket, message);
      };

      // Phase 1: Preempt active Workflow runs and close schedulers/hosts
      // before touching Worker owners so held Workflow/Actor leases are
      // released cleanly (preventing owner.suspend() deadlocks).
      const phase1Failures: unknown[] = [];
      const phase1Results = await Promise.allSettled([
        cronInFlight ?? Promise.resolve(),
        effectiveWorkflowHost?.close?.() ?? Promise.resolve(),
        workflowInFlight ?? Promise.resolve(),
        queueScheduler?.close() ?? Promise.resolve(),
        actorHost?.close?.() ?? Promise.resolve(),
      ]);
      // Background poll rejections (cronInFlight, workflowInFlight) are poll
      // outcomes rather than host-close failures; queue/workflow/actor close
      // rejections fail Phase 1 closed without touching owners or planes.
      for (const index of [1, 3, 4] as const) {
        const result = phase1Results[index];
        if (result?.status === "rejected") phase1Failures.push(result.reason);
      }
      // Final idempotent Workflow host close after workflowInFlight settled
      // SQL cleanup, in case a due poll raced with the first close().
      if (effectiveWorkflowHost?.close && phase1Results[1]?.status === "fulfilled") {
        const finalWfClose = await Promise.allSettled([effectiveWorkflowHost.close()]);
        collect(phase1Failures, finalWfClose);
      }
      throwIfFailed(phase1Failures, "v1 Worker composition Phase 1 close encountered errors");

      await fenceExpiredV1WorkerInvocations(sql).catch(() => 0);

      // Phase 2: Suspend or close Worker owners fail-closed. Any failure keeps
      // private-plane servers alive so unproven/live workerd children are never
      // severed mid-flight.
      const phase2Failures: unknown[] = [];
      const openedOwners = await Promise.allSettled(
        [...owners.entries()]
          .filter(([uid]) => !settledShutdownOwners.has(uid))
          .map(async ([uid, pending]) => ({
            uid,
            owner: await pending,
          })),
      );
      const ownerResults = await Promise.allSettled(
        openedOwners.map(async (entry) => {
          if (entry.status === "rejected") throw entry.reason;
          const { uid, owner } = entry.value;
          // Always observe live native serving state first so mid-delete
          // (`phase = 'deleting'`) or unretired deployments are suspended
          // fail-safely rather than closed while still serving.
          const serving = await owner.observeServing({
            workerResourceUid: uid,
            targetKey,
          });
          if (serving.kind === "serving") {
            await owner.suspend();
            settledShutdownOwners.add(uid);
            return;
          }
          const workerRow = await readV1ResourceByUid(sql, {
            uid,
            formUrl: EDGE_FORM_URLS.ModuleWorker,
            targetKey,
          });
          if (workerRow && workerRow.deleted_at === null) {
            const principal = typeof workerRow.principal === "string" ? workerRow.principal : "";
            const nonDeletedDeployments = principal
              ? await sql.query(
                  `SELECT 1 FROM tf_v1_resources
                   WHERE principal = ? AND form_url = ? AND deleted_at IS NULL
                     AND json_extract(spec_json, '$.worker.resourceUid') = ?
                   LIMIT 1`,
                  [principal, EDGE_FORM_URLS.WorkerDeployment, uid],
                )
              : [];
            if (nonDeletedDeployments.length > 0) {
              const retired = await owner.observeRetirement({});
              if (retired.kind !== "confirmed_absent") {
                throw new Error("v1 Worker serving state is uncertain during shutdown");
              }
            }
          }
          await owner.close();
          settledShutdownOwners.add(uid);
        }),
      );
      collect(phase2Failures, ownerResults);
      throwIfFailed(phase2Failures, "v1 Worker composition Phase 2 close encountered errors");

      // Phase 3: Only after hosts and all Worker owners have cleanly settled,
      // stop the private-plane loopback servers.
      const phase3Failures: unknown[] = [];
      const stopPlane = async (
        server: ReturnType<typeof Bun.serve> | undefined,
        clear: () => void,
      ): Promise<void> => {
        if (!server) return;
        await server.stop(true);
        clear();
      };
      const planeResults = await Promise.allSettled([
        stopPlane(kvServer, () => {
          kvServer = undefined;
        }),
        stopPlane(objectBucketServer, () => {
          objectBucketServer = undefined;
        }),
        stopPlane(sqliteServer, () => {
          sqliteServer = undefined;
        }),
        stopPlane(queueProducerServer, () => {
          queueProducerServer = undefined;
        }),
        stopPlane(queueSettlementServer, () => {
          queueSettlementServer = undefined;
        }),
      ]);
      collect(phase3Failures, planeResults);
      throwIfFailed(phase3Failures, "v1 Worker composition Phase 3 close encountered errors");
    })();
    closingPromise = run;
    try {
      await run;
    } catch (error) {
      if (closingPromise === run) closingPromise = undefined;
      throw error;
    }
  }

  return {
    backends: buildBackends(initialEndpointPorts),
    backendsWithEndpoint: buildBackends,
    routeReader,
    endpointPublicationState: publicationState,
    ownerForWorkerUid,
    restoreOwners,
    pollCronDue,
    pollQueueDue,
    pollWorkflowDue,
    ...(builtWorkflow ? { runWorkflowOnce: builtWorkflow.runOne } : {}),
    observeOwnerHealth,
    startBackgroundLoops,
    close,
  };
}

/**
 * ActorGraphAuthority backed by Takoform v1 `tf_v1_resources` + `WorkerdWorkerRuntimeOwner`,
 * enabling `createSelfhostActorExecutionHost` in pure Takoform v1 Bun deployments.
 */
export function createSelfhostV1ActorGraphAuthority(options: {
  readonly sql: Sql;
  readonly targetKey: string;
  readonly ownerForWorkerUid: (
    workerUid: string,
  ) => Promise<
    | (Pick<WorkerdWorkerRuntimeOwner, "observeServing" | "observeActorGraph"> &
        Partial<Pick<WorkerdWorkerRuntimeOwner, "acquireActorVersionPrivateBindings">>)
    | null
  >;
}): ActorGraphAuthority {
  const { sql, targetKey, ownerForWorkerUid } = options;
  const reader = createV1ActorNamespaceSqlGraphReader({ sql, targetKey });

  async function resolvePrincipal(scope: {
    readonly tenantId: string;
    readonly namespaceResourceUid: string;
  }): Promise<string | null> {
    const rows = await sql.query(
      `SELECT principal FROM tf_v1_resources
       WHERE uid = ? AND form_url = ? AND principal = ?
       LIMIT 2`,
      [scope.namespaceResourceUid, EDGE_FORM_URLS.ActorNamespace, scope.tenantId],
    );
    if (rows.length !== 1 || rows[0]?.principal !== scope.tenantId) return null;
    return scope.tenantId;
  }

  return {
    async hasNamespaceAuthority(scope) {
      const principal = await resolvePrincipal(scope);
      if (!principal) return false;
      return await reader.hasNamespaceAuthority({
        principal,
        namespaceUid: scope.namespaceResourceUid,
      });
    },

    async readGraph(scope): Promise<ActorExecutionGraph | null> {
      const principal = await resolvePrincipal(scope);
      if (!principal) return null;
      const graph = await reader.readGraph({
        principal,
        namespaceUid: scope.namespaceResourceUid,
      });
      if (!graph) return null;
      return {
        scope: { ...scope },
        workerUid: graph.workerUid,
        className: graph.className,
        runtimeClassRef: ACTOR_ABI_INTERFACE_REFS.v2,
        authorityKey: graph.authorityKey,
      };
    },

    async hasRealization(graph) {
      const principal = await resolvePrincipal(graph.scope);
      if (!principal) return false;
      return await reader.hasActiveDeployment({
        scope: { principal, namespaceUid: graph.scope.namespaceResourceUid },
        authorityKey: graph.authorityKey,
        workerUid: graph.workerUid,
      });
    },

    async readRealization(graph) {
      const principal = await resolvePrincipal(graph.scope);
      if (!principal) return { kind: "authority_changed" };
      const stillOk = await reader.stillCurrent({
        scope: { principal, namespaceUid: graph.scope.namespaceResourceUid },
        authorityKey: graph.authorityKey,
      });
      if (!stillOk) return { kind: "authority_changed" };
      const owner = await ownerForWorkerUid(graph.workerUid).catch(() => null);
      if (!owner) return { kind: "native_unavailable" };
      const serving = await owner
        .observeServing({ workerResourceUid: graph.workerUid, targetKey })
        .catch(() => ({ kind: "unknown" as const }));
      if (serving.kind !== "serving") return { kind: "native_unavailable" };
      const actorGraph = await owner
        .observeActorGraph({
          workerResourceUid: graph.workerUid,
          targetKey,
          sourceOperationId: serving.sourceOperationId,
        })
        .catch(() => ({ kind: "unknown" as const }));
      if (actorGraph.kind !== "ready") return { kind: "native_unavailable" };
      return {
        kind: "ready",
        realization: {
          script: actorGraph.script,
          graph: actorGraph.graph,
          authorityKey: graph.authorityKey,
          actorForwardSockets: actorGraph.actorForwardSockets,
          sourceOperationId: actorGraph.sourceOperationId,
          incarnationId: actorGraph.incarnationId,
        },
      };
    },

    async stillCurrent(graph, realization) {
      const principal = await resolvePrincipal(graph.scope);
      if (!principal) return false;
      if (realization.authorityKey !== graph.authorityKey) return false;
      return await reader.stillCurrent({
        scope: { principal, namespaceUid: graph.scope.namespaceResourceUid },
        authorityKey: graph.authorityKey,
      });
    },

    async acquireVersionPrivateBindings(graph, realization, version, stillAuthorized, signal) {
      signal.throwIfAborted();
      if (
        !realization.sourceOperationId ||
        !realization.incarnationId ||
        realization.graph.workerResourceUid !== graph.workerUid ||
        !realization.graph.versions.some(
          (entry) =>
            entry.versionId === version.versionId &&
            entry.workerVersionUid === version.workerVersionUid &&
            entry.weight === version.weight,
        ) ||
        !(await stillAuthorized(signal))
      ) {
        return null;
      }
      const owner = await ownerForWorkerUid(graph.workerUid).catch(() => null);
      if (!owner?.acquireActorVersionPrivateBindings) return null;
      const acquired = await owner.acquireActorVersionPrivateBindings(
        {
          workerResourceUid: graph.workerUid,
          targetKey,
          sourceOperationId: realization.sourceOperationId,
          incarnationId: realization.incarnationId,
          generationKey: realization.graph.generationKey,
          versions: realization.graph.versions.map(({ versionId, workerVersionUid, weight }) => ({
            versionId,
            workerVersionUid,
            weight,
          })),
          versionId: version.versionId,
          workerVersionUid: version.workerVersionUid,
        },
        signal,
      );
      return acquired.kind === "ready" ? acquired : null;
    },

    async selectVersion(_graph, realization: ActorExecutionRealization, basisPoint) {
      const selected = selectSelfhostWeightedVersion(
        realization.graph.versions.map(({ versionId, workerVersionUid, weight }) => ({
          versionId,
          workerVersionUid,
          weight,
        })),
        basisPoint,
      );
      const version = realization.graph.versions.find(
        (entry) =>
          entry.versionId === selected.versionId &&
          entry.workerVersionUid === selected.workerVersionUid &&
          entry.weight === selected.weight,
      );
      return version
        ? {
            generation: realization.graph.generation,
            generationKey: realization.graph.generationKey,
            workerResourceUid: realization.graph.workerResourceUid,
            versionId: version.versionId,
            workerVersionUid: version.workerVersionUid,
            site: structuredClone(version.site),
            modules: structuredClone(version.modules),
            hostModules: structuredClone(version.hostModules),
          }
        : null;
    },
  };
}

export { v1BackendIdName as _v1BackendIdNameForTests };
