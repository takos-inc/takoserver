import type { Clock, JsonObject, Sql } from "../ports.ts";
import type { SqlArtifactCustody } from "../takoform-v2/forms/artifact-custody.ts";
import type { V2ArtifactSource } from "../takoform-v2/forms/artifact-source.ts";
import {
  createAtLeastOnceQueueForm,
  observeV1AtLeastOnceQueue,
} from "../takoform-v2/forms/at-least-once-queue-backend.ts";
import type { createContainerDockerForm } from "../takoform-v2/forms/container-backend.ts";
import {
  EDGE_KV_NAMESPACE_FORM_URL,
  EDGE_KV_NAMESPACE_LIMITS,
} from "../takoform-v2/forms/edge-kv-namespace.ts";
import {
  createEdgeKVNamespaceForm,
  type EdgeKVNamespaceStore,
} from "../takoform-v2/forms/edge-kv-namespace-backend.ts";
import { OBJECT_BUCKET_LIMITS } from "../takoform-v2/forms/object-bucket.ts";
import {
  createObjectBucketForm,
  type ObjectBucketIdentity,
  type ObjectBucketStore,
} from "../takoform-v2/forms/object-bucket-backend.ts";
import {
  createQueueConsumerForm,
  observeV1QueueConsumer,
} from "../takoform-v2/forms/queue-consumer-backend.ts";
import { SQLITE_DATABASE_FORM_URL } from "../takoform-v2/forms/sqlite-database.ts";
import { createSQLiteDatabaseForm } from "../takoform-v2/forms/sqlite-database-backend.ts";
import {
  createSQLiteMigrationApplicationForm,
  observeV1SQLiteMigrationApplication,
  type V1SQLiteMigrationApplicationObserverInput,
} from "../takoform-v2/forms/sqlite-migration-application-backend.ts";
import type {
  SQLiteMigrationApplicationBatchPort,
  SQLiteMigrationApplicationPort,
} from "../takoform-v2/forms/sqlite-migration-application-port.ts";
import type { SQLiteMigrationManifest } from "../takoform-v2/forms/sqlite-migration-set.ts";
import {
  createSQLiteMigrationSetCustody,
  createSQLiteMigrationSetHost,
} from "../takoform-v2/forms/sqlite-migration-set-backend.ts";
import type {
  SQLiteDatabaseNativePort,
  SQLiteDatabasePresence,
} from "../takoform-v2/forms/sqlite-native-store-port.ts";
import { createStaticAssetBundleHost } from "../takoform-v2/forms/static-asset-bundle-backend.ts";
import {
  createWorkerBundleHost,
  WORKER_BUNDLE_BACKEND_ID,
} from "../takoform-v2/forms/worker-bundle-backend.ts";
import { MODULE_WORKER_LIFECYCLE_BACKEND_ID } from "../takoform-v2/module-worker-lifecycle-backend.ts";
import type { V2Backend, V2BackendResult, V2Execution } from "../takoform-v2/types.ts";
import type { V2QueueConsumerCapability } from "../takoform-v2/worker-queue-admission.ts";
import {
  createV1ActorNamespaceBackend,
  observeV1ActorNamespace,
  type V1ActorNamespaceBackendOptions,
  type V1ActorNamespaceRuntimePort,
} from "./actor-namespace-backend.ts";
import { EDGE_FORM_URLS, type EdgeFormKind } from "./edge-catalog.ts";
import {
  edgeBackendSpace,
  listEdgeFormDefinitions,
  normalizeEdgeContainerSpec,
} from "./edge-forms.ts";
import {
  createV1ModuleWorkerBackend,
  observeV1ModuleWorker,
  type V1ModuleWorkerBackendOptions,
} from "./module-worker-backend.ts";
import { temporarilyUnavailable } from "./problem.ts";
import type { TakoformV1FormBackend, TakoformV1ObservationContext } from "./types.ts";
import {
  createV1WorkerCronTriggerBackend,
  observeV1WorkerCronTrigger,
  type V1WorkerCronTriggerBackendOptions,
} from "./worker-cron-trigger-backend.ts";
import {
  createV1DurableWorkflowBackend,
  observeV1DurableWorkflow,
  type V1WorkflowBackendOptions,
  type V1WorkflowRuntimePort,
} from "./workflow-backend.ts";

export {
  applyTakoformV1EdgeKvCustodySchema,
  createV2EdgeKvNativeCustody,
  TAKOFORM_V1_EDGE_KV_CUSTODY_SCHEMA,
} from "../takoform-v2/edge-kv-native-custody.ts";
export { applyTakoformV1ArtifactCustodySchema } from "../takoform-v2/forms/artifact-custody.ts";
export {
  observeV1AtLeastOnceQueue,
  V1_QUEUE_BACKEND_ID,
  v1QueueId,
} from "../takoform-v2/forms/at-least-once-queue-backend.ts";
export {
  createQueueConsumerForm,
  observeV1QueueConsumer,
  V1_QUEUE_CONSUMER_BACKEND_ID,
} from "../takoform-v2/forms/queue-consumer-backend.ts";
export {
  SQLITE_MIGRATION_APPLICATION_FORM_URL_1_0_0,
  type SQLiteMigrationApplicationV1FormUrl,
} from "../takoform-v2/forms/sqlite-migration-application.ts";
export {
  createSQLiteMigrationApplicationForm,
  observeV1SQLiteMigrationApplication,
  V1_SQLITE_MIGRATION_APPLICATION_BACKEND_ID,
  type V1SQLiteMigrationApplicationObserverInput,
} from "../takoform-v2/forms/sqlite-migration-application-backend.ts";

export type TakoformV1NativeIdentity = Pick<
  V2Execution,
  "principal" | "space" | "resourceUid" | "targetKey"
>;

/** A refresh has no Operation or lease. Its store port must read the exact native target. */
export interface TakoformV1SQLiteStore extends SQLiteDatabaseNativePort {
  observe(identity: TakoformV1NativeIdentity): Promise<SQLiteDatabasePresence>;
}

/** Namespace and retention mutations are idempotent for the supplied accepted Operation. */
export interface TakoformV1QueueStore {
  ensure(input: V2Execution): Promise<SQLiteDatabasePresence>;
  remove(input: V2Execution): Promise<SQLiteDatabasePresence>;
  /** Return null for authoritative absence. Throw when the target cannot be read. */
  observe(identity: TakoformV1NativeIdentity): Promise<{
    readonly queueExists: boolean;
    readonly messageCount?: number;
  } | null>;
}

type ContainerOperation = Omit<
  V2Execution,
  "spec" | "previousObserved" | "previousOutput" | "privateInputs"
> & {
  readonly incarnationId: string;
};

type ContainerRevision = ContainerOperation & {
  readonly revision: string;
  readonly image: string;
  readonly port: number;
  readonly healthPath: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly requiredSensitiveVars: readonly string[];
  readonly privateInputs: Readonly<Record<string, string>>;
  readonly outboundInternet: boolean;
  readonly memoryBytes: number;
  readonly nanoCpus: number;
  readonly pidsLimit: number;
};

interface ContainerObservation {
  /** "absent" and "deleted" certify that no execution is serving. An unreachable target throws. */
  readonly state: string;
  readonly servingGeneration?: number;
  /** The digest of the selected executable, including platform resolution of an OCI index. */
  readonly imageDigest?: string;
  /** Health and routing of the selected execution during a transition. */
  readonly ready?: boolean;
}

type ContainerMutationResult =
  | { readonly state: string; readonly servingGeneration?: number }
  | Exclude<V2BackendResult, { kind: "complete" }>;

export interface TakoformV1ContainerOptions {
  readonly backendId?: string;
  readonly capacityProfile: Parameters<typeof createContainerDockerForm>[0]["capacityProfile"];
  /** The operator supplies the complete v1 runtime, including secret custody, egress enforcement,
   * health checks, drain and physical retirement. Terminal results certify the entire operation. */
  readonly runtime: {
    reconcile(input: ContainerRevision): Promise<ContainerMutationResult>;
    remove(input: ContainerOperation): Promise<ContainerMutationResult>;
    /** Resume the exact durable native operation after an ambiguous send, without resending its inputs. */
    recover(input: ContainerOperation): Promise<ContainerMutationResult>;
    observe(identity: {
      resourceUid: string;
      incarnationId: string;
    }): Promise<ContainerObservation>;
  };
}

export interface TakoformV1CustomBackendOption {
  readonly backend: V2Backend;
  readonly observe: TakoformV1FormBackend["observe"];
}

export interface TakoformV1SQLiteMigrationApplicationOptions {
  readonly migrationPort: SQLiteMigrationApplicationPort | SQLiteMigrationApplicationBatchPort;
  readonly readAppliedLedger?: V1SQLiteMigrationApplicationObserverInput["readAppliedLedger"];
  readonly observe?: TakoformV1FormBackend["observe"];
  readonly custody?: Pick<SqlArtifactCustody<SQLiteMigrationManifest>, "readVerified"> &
    Partial<Pick<SqlArtifactCustody<SQLiteMigrationManifest>, "openAcceptedUnverified">>;
  readonly backendId?: string;
}

export interface TakoformV1NativeBackendOptions {
  readonly sql: Sql;
  /** Stable operator-assigned identity for these durable targets. Change it when switching targets. */
  readonly targetKey: string;
  readonly artifactSource?: V2ArtifactSource;
  readonly clock?: Clock;
  readonly kvStore?: EdgeKVNamespaceStore;
  readonly kvBackend?: {
    readonly backend: V2Backend;
    readonly observe: (
      identity: TakoformV1NativeIdentity,
    ) => Promise<"ready" | "present" | "absent" | "unknown">;
  };
  readonly bucketStore?: ObjectBucketStore;
  readonly bucketBackendId?: string;
  readonly sqliteStore?: TakoformV1SQLiteStore;
  readonly sqliteBackendId?: string;
  readonly queue?: TakoformV1QueueStore;
  readonly queueSql?: true | { readonly backendId?: string };
  readonly container?: TakoformV1ContainerOptions;
  readonly moduleWorker?:
    | true
    | Omit<V1ModuleWorkerBackendOptions, "sql" | "targetKey">
    | TakoformV1CustomBackendOption;
  readonly workerVersion?: TakoformV1CustomBackendOption;
  readonly workerDeployment?: TakoformV1CustomBackendOption;
  readonly workerEndpoint?: TakoformV1CustomBackendOption;
  readonly workerCustomDomain?: TakoformV1CustomBackendOption;
  readonly workerCronTrigger?:
    | true
    | Omit<V1WorkerCronTriggerBackendOptions, "sql" | "targetKey" | "clock">
    | TakoformV1CustomBackendOption;
  readonly queueConsumer?:
    | true
    | {
        readonly backendId?: string;
        readonly capability?: V2QueueConsumerCapability;
      }
    | TakoformV1CustomBackendOption;
  readonly sqliteMigrationApplication?:
    | TakoformV1SQLiteMigrationApplicationOptions
    | TakoformV1CustomBackendOption;
  readonly actorNamespace?:
    | V1ActorNamespaceRuntimePort
    | Omit<V1ActorNamespaceBackendOptions, "sql" | "targetKey">
    | TakoformV1CustomBackendOption;
  readonly durableWorkflow?:
    | V1WorkflowRuntimePort
    | Omit<V1WorkflowBackendOptions, "sql" | "targetKey">
    | TakoformV1CustomBackendOption;
}

type Observer = TakoformV1FormBackend["observe"];

function identity(
  context: TakoformV1ObservationContext,
  targetKey: string,
): TakoformV1NativeIdentity {
  const principal = context.principal.principal;
  return {
    principal,
    space: edgeBackendSpace(principal),
    resourceUid: context.resource.uid,
    targetKey,
  };
}

function snapshot(observed: JsonObject) {
  return { observed, output: {} };
}

function exists(state: string): boolean {
  if (state === "ready" || state === "present") return true;
  if (state === "absent") return false;
  throw temporarilyUnavailable();
}

// This translation is private to the legacy Form implementation. Native SQLite
// stores receive the v1 Form again when verifying the actual accepted execution.
function versionedBackend(
  kind: EdgeFormKind,
  backend: V2Backend,
  internalForm: string = EDGE_FORM_URLS[kind],
): V2Backend {
  const invoke = (
    method: "execute" | "reconcile",
    input: V2Execution,
  ): Promise<V2BackendResult> => {
    if (
      input.form !== EDGE_FORM_URLS[kind] ||
      input.backendId !== backend.id ||
      input.targetKey !== backend.targetKey
    )
      return Promise.resolve({ kind: "unknown" });
    return backend[method]({ ...input, form: internalForm });
  };
  return {
    id: backend.id,
    targetKey: backend.targetKey,
    execute: (input) => invoke("execute", input),
    reconcile: (input) => invoke("reconcile", input),
  };
}

function queueBackend(store: TakoformV1QueueStore, targetKey: string): V2Backend {
  async function apply(input: V2Execution): Promise<V2BackendResult> {
    const deleting = input.action === "delete";
    const state = deleting ? await store.remove(input) : await store.ensure(input);
    if (state !== (deleting ? "absent" : "present")) return { kind: "unknown" };
    return { kind: "complete", ...snapshot({ queueExists: !deleting }) };
  }
  return { id: "selfhost-v1-at-least-once-queue", targetKey, execute: apply, reconcile: apply };
}

function containerBackend(options: TakoformV1ContainerOptions, targetKey: string) {
  async function observe(resourceUid: string) {
    const state = await options.runtime.observe({ resourceUid, incarnationId: targetKey });
    if (state.state === "absent" || state.state === "deleted") return snapshot({ ready: false });
    if (!["ready", "starting", "updating", "deleting"].includes(state.state))
      throw temporarilyUnavailable();
    const ready = state.ready ?? state.state === "ready";
    if (state.servingGeneration === undefined && state.imageDigest === undefined && !ready)
      return snapshot({ ready: false });
    if (state.servingGeneration === undefined || state.imageDigest === undefined)
      throw temporarilyUnavailable();
    return snapshot({
      ready,
      servingGeneration: state.servingGeneration,
      imageDigest: state.imageDigest,
    });
  }
  const { runtime, capacityProfile } = options;
  if (
    typeof runtime.reconcile !== "function" ||
    typeof runtime.remove !== "function" ||
    typeof runtime.recover !== "function" ||
    typeof runtime.observe !== "function"
  )
    throw new TypeError("Container requires native lifecycle, recovery and observation");

  async function invoke(input: V2Execution, recover: boolean): Promise<V2BackendResult> {
    const operation: ContainerOperation = {
      operationId: input.operationId,
      backendKey: input.backendKey,
      leaseToken: input.leaseToken,
      backendId: input.backendId,
      targetKey: input.targetKey,
      resourceUid: input.resourceUid,
      principal: input.principal,
      space: input.space,
      action: input.action,
      generation: input.generation,
      form: input.form,
      name: input.name,
      incarnationId: targetKey,
    };
    let result: ContainerMutationResult;
    if (recover) {
      result = await runtime.recover(operation);
    } else if (input.action === "delete") {
      result = await runtime.remove(operation);
    } else {
      const spec = normalizeEdgeContainerSpec(input.spec);
      const privateInputs = input.privateInputs;
      if (
        !privateInputs ||
        Object.keys(privateInputs).length !== spec.requiredSensitiveVars.length ||
        !spec.requiredSensitiveVars.every((key) => Object.hasOwn(privateInputs, key))
      ) {
        return {
          kind: "no_effect",
          code: "private_inputs_expired",
          message: "The accepted private inputs are unavailable.",
        };
      }
      result = await runtime.reconcile({
        ...operation,
        revision: `${input.generation}-${spec.workloadRevision}`,
        image: spec.image,
        port: spec.httpPort,
        healthPath: spec.healthPath,
        environment: spec.environment,
        requiredSensitiveVars: spec.requiredSensitiveVars,
        privateInputs,
        outboundInternet: spec.outboundInternet,
        memoryBytes: capacityProfile.memoryBytes,
        nanoCpus: capacityProfile.nanoCpus,
        pidsLimit: capacityProfile.pidsLimit,
      });
    }
    if ("kind" in result) return result;
    if (input.action === "delete")
      return result.state === "deleted"
        ? { kind: "complete", ...snapshot({}) }
        : { kind: "unknown" };
    if (result.state !== "ready" || result.servingGeneration !== input.generation)
      return { kind: "unknown" };
    const live = await observe(input.resourceUid);
    if (live.observed.ready !== true || live.observed.servingGeneration !== input.generation)
      return { kind: "unknown" };
    return { kind: "complete", ...live };
  }

  const backendId = options.backendId ?? "selfhost-v1-container";
  if (backendId.trim().length === 0)
    throw new TypeError("Container backendId must be a non-empty string");
  const backend = versionedBackend("Container", {
    id: backendId,
    targetKey,
    execute: (input) => invoke(input, false),
    reconcile: (input) => invoke(input, true),
  });
  return { backend, observe };
}

function isCustomBackendOption(value: unknown): value is TakoformV1CustomBackendOption {
  return (
    value !== null &&
    typeof value === "object" &&
    "backend" in value &&
    "observe" in value &&
    typeof (value as TakoformV1CustomBackendOption).backend === "object" &&
    (value as TakoformV1CustomBackendOption).backend !== null
  );
}

function assertCustomBackend(
  kind: EdgeFormKind,
  option: TakoformV1CustomBackendOption,
  targetKey: string,
): void {
  if (
    typeof option.backend?.id !== "string" ||
    !option.backend.id.trim() ||
    typeof option.backend.execute !== "function" ||
    typeof option.backend.reconcile !== "function" ||
    typeof option.observe !== "function"
  ) {
    throw new TypeError(`${kind} custom backend requires execute, reconcile, and observe`);
  }
  if (option.backend.targetKey !== targetKey) {
    throw new TypeError(`${kind} backend targetKey differs`);
  }
  if (
    option.backend.id === MODULE_WORKER_LIFECYCLE_BACKEND_ID ||
    option.backend.id === WORKER_BUNDLE_BACKEND_ID
  ) {
    throw new TypeError(`${kind} v1 backend cannot reuse v2 backend ID ${option.backend.id}`);
  }
}

/** Spread this selection into createTakoformV1Host. Apply the v1 Host schema first.
 * When supplying an artifact source, also await applyTakoformV1ArtifactCustodySchema(sql)
 * during initialization. Native KV custody requires applyTakoformV1EdgeKvCustodySchema(sql).
 * Only configured Forms are advertised. */
export function createTakoformV1NativeBackends(options: TakoformV1NativeBackendOptions) {
  const {
    sql,
    targetKey,
    artifactSource,
    kvStore,
    kvBackend,
    bucketStore,
    bucketBackendId = "selfhost-v1-object-bucket",
    sqliteStore,
    sqliteBackendId = "selfhost-v1-sqlite-database",
    queue,
    queueSql,
    container,
    moduleWorker,
    workerVersion,
    workerDeployment,
    workerEndpoint,
    workerCustomDomain,
    workerCronTrigger,
    queueConsumer,
    sqliteMigrationApplication,
    actorNamespace,
    durableWorkflow,
  } = options;
  if (typeof targetKey !== "string" || !targetKey.trim())
    throw new TypeError("targetKey is required");
  if (kvStore && kvBackend) throw new TypeError("Specify either kvStore or kvBackend");
  if (kvBackend && kvBackend.backend.targetKey !== targetKey)
    throw new TypeError("EdgeKVNamespace backend targetKey differs");
  if (queue && queueSql) throw new TypeError("Specify either queue or queueSql");
  const v2Backends: Record<string, V2Backend> = Object.create(null);
  const v2Observers: Record<string, Observer> = Object.create(null);
  function register(kind: EdgeFormKind, backend: V2Backend, observe: Observer) {
    const form = EDGE_FORM_URLS[kind];
    v2Backends[form] = backend;
    v2Observers[form] = async (context) => {
      if (context.resource.form !== form) throw temporarilyUnavailable();
      return observe(context);
    };
  }
  function registerCustom(kind: EdgeFormKind, option: TakoformV1CustomBackendOption) {
    assertCustomBackend(kind, option, targetKey);
    register(kind, option.backend, option.observe);
  }

  let migrationSetCustody: SqlArtifactCustody<SQLiteMigrationManifest> | undefined;
  if (artifactSource) {
    const custodyOptions = {
      sql,
      source: artifactSource,
      targetKey,
      ledgerMode: "v1" as const,
      ...(options.clock && { now: options.clock }),
    };
    const hosts = {
      WorkerBundle: createWorkerBundleHost(custodyOptions),
      StaticAssetBundle: createStaticAssetBundleHost(custodyOptions),
      SQLiteMigrationSet: createSQLiteMigrationSetHost(custodyOptions),
    };
    migrationSetCustody = hosts.SQLiteMigrationSet.custody;
    for (const kind of ["WorkerBundle", "StaticAssetBundle", "SQLiteMigrationSet"] as const) {
      const { form, custody } = hosts[kind];
      register(
        kind,
        {
          ...form.backend,
          supportsTargetFencing: true,
          fenceTimedOut: (input) => custody.fenceTimedOut(input),
        },
        (context) => custody.observe(context.resource.uid),
      );
    }
  }
  if (kvStore) {
    const backend = createEdgeKVNamespaceForm({
      store: kvStore,
      targetKey,
      backendId: "selfhost-v1-edge-kv-namespace",
    }).backend;
    register(
      "EdgeKVNamespace",
      versionedBackend("EdgeKVNamespace", backend, EDGE_KV_NAMESPACE_FORM_URL),
      async (context) =>
        snapshot({
          namespaceExists: exists(await kvStore.observe(identity(context, targetKey))),
          ...EDGE_KV_NAMESPACE_LIMITS,
        }),
    );
  }
  if (kvBackend) {
    register("EdgeKVNamespace", kvBackend.backend, async (context) =>
      snapshot({
        namespaceExists: exists(await kvBackend.observe(identity(context, targetKey))),
        ...EDGE_KV_NAMESPACE_LIMITS,
      }),
    );
  }
  if (bucketStore) {
    if (
      typeof bucketStore.observe !== "function" ||
      typeof bucketStore.create !== "function" ||
      typeof bucketStore.reconcileCreate !== "function" ||
      typeof bucketStore.delete !== "function"
    )
      throw new TypeError("ObjectBucket requires a lifecycle store with live observation");
    const bucketIdentity = (input: ObjectBucketIdentity): ObjectBucketIdentity =>
      options.bucketBackendId === undefined ? input : { ...input, backendId: bucketBackendId };
    const inspectUpdate = bucketStore.inspectUpdate?.bind(bucketStore);
    const backend = createObjectBucketForm({
      store: {
        create: (input) =>
          bucketStore.create({ ...input, identity: bucketIdentity(input.identity) }),
        reconcileCreate: (input) =>
          bucketStore.reconcileCreate({ ...input, identity: bucketIdentity(input.identity) }),
        observe: (input) => bucketStore.observe(bucketIdentity(input)),
        ...(inspectUpdate && {
          inspectUpdate: (input) =>
            inspectUpdate({ ...input, identity: bucketIdentity(input.identity) }),
        }),
        delete: (input) =>
          bucketStore.delete({ ...input, identity: bucketIdentity(input.identity) }),
      },
      targetKey,
      backendId: bucketBackendId,
    }).backend;
    const invoke = async (
      method: "execute" | "reconcile",
      input: V2Execution,
    ): Promise<V2BackendResult> => {
      const result = await backend[method](input);
      if (
        input.action === "update" &&
        result.kind === "no_effect" &&
        result.code === "object_bucket_unavailable"
      )
        return {
          kind: "no_effect",
          code: "backend_unavailable",
          message: "Previously confirmed storage is absent.",
          observed: { bucketExists: false, ...OBJECT_BUCKET_LIMITS },
        };
      return result;
    };
    register(
      "ObjectBucket",
      versionedBackend("ObjectBucket", {
        ...backend,
        execute: (input) => invoke("execute", input),
        reconcile: (input) => invoke("reconcile", input),
      }),
      async (context) =>
        snapshot({
          bucketExists: exists(
            await bucketStore.observe(bucketIdentity(identity(context, targetKey))),
          ),
          ...OBJECT_BUCKET_LIMITS,
        }),
    );
  }
  if (sqliteStore) {
    if (sqliteStore.targetKey !== targetKey) throw new TypeError("SQLite store targetKey differs");
    if (
      typeof sqliteStore.ensureCreated !== "function" ||
      typeof sqliteStore.inspect !== "function" ||
      typeof sqliteStore.ensureDeleted !== "function" ||
      typeof sqliteStore.observe !== "function"
    )
      throw new TypeError("SQLiteDatabase requires a lifecycle store with live observation");
    const current = (input: V2Execution): V2Execution => ({
      ...input,
      form: EDGE_FORM_URLS.SQLiteDatabase,
    });
    const backend = createSQLiteDatabaseForm({
      backendId: sqliteBackendId,
      store: {
        targetKey,
        ensureCreated: (input) => sqliteStore.ensureCreated(current(input)),
        inspect: (input) => sqliteStore.inspect(current(input)),
        ensureDeleted: (input) => sqliteStore.ensureDeleted(current(input)),
      },
    }).backend;
    const v1Backend: V2Backend = {
      ...backend,
      async execute(input) {
        const result = await backend.execute(input);
        return input.action === "update" &&
          result.kind === "complete" &&
          result.observed.databaseExists === false
          ? {
              kind: "no_effect",
              code: "backend_unavailable",
              message: "Previously confirmed storage is absent.",
              observed: { databaseExists: false },
            }
          : result;
      },
      async reconcile(input) {
        const result = await backend.reconcile(input);
        return input.action === "update" &&
          result.kind === "complete" &&
          result.observed.databaseExists === false
          ? {
              kind: "no_effect",
              code: "backend_unavailable",
              message: "Previously confirmed storage is absent.",
              observed: { databaseExists: false },
            }
          : result;
      },
    };
    register(
      "SQLiteDatabase",
      versionedBackend("SQLiteDatabase", v1Backend, SQLITE_DATABASE_FORM_URL),
      async (context) =>
        snapshot({
          databaseExists: exists(await sqliteStore.observe(identity(context, targetKey))),
        }),
    );
  }
  if (queue) {
    if (
      typeof queue.ensure !== "function" ||
      typeof queue.remove !== "function" ||
      typeof queue.observe !== "function"
    )
      throw new TypeError("AtLeastOnceQueue requires a lifecycle store with live observation");
    register(
      "AtLeastOnceQueue",
      versionedBackend("AtLeastOnceQueue", queueBackend(queue, targetKey)),
      async (context) => {
        const live = await queue.observe(identity(context, targetKey));
        return snapshot(live ?? { queueExists: false });
      },
    );
  }
  if (queueSql) {
    const backendId = queueSql === true ? undefined : queueSql.backendId;
    const { backend } = createAtLeastOnceQueueForm({
      sql,
      targetKey,
      ledgerMode: "v1",
      ...(backendId === undefined ? {} : { backendId }),
    });
    register("AtLeastOnceQueue", backend, async (context) =>
      snapshot(
        await observeV1AtLeastOnceQueue(sql, {
          ...identity(context, targetKey),
          backendId: backend.id,
        }),
      ),
    );
  }
  if (container) {
    const managed = containerBackend(container, targetKey);
    register("Container", managed.backend, (context) => managed.observe(context.resource.uid));
  }
  if (moduleWorker) {
    if (isCustomBackendOption(moduleWorker)) {
      registerCustom("ModuleWorker", moduleWorker);
    } else {
      const config = moduleWorker === true ? {} : moduleWorker;
      const backend = createV1ModuleWorkerBackend({ sql, targetKey, ...config });
      register("ModuleWorker", backend, async (context) =>
        snapshot({
          ...(await observeV1ModuleWorker(sql, identity(context, targetKey), {
            ...(config.inspectActiveDeployment
              ? { inspectActiveDeployment: config.inspectActiveDeployment }
              : {}),
          })),
        }),
      );
    }
  }
  if (workerVersion) registerCustom("WorkerVersion", workerVersion);
  if (workerDeployment) registerCustom("WorkerDeployment", workerDeployment);
  if (workerEndpoint) registerCustom("WorkerEndpoint", workerEndpoint);
  if (workerCustomDomain) registerCustom("WorkerCustomDomain", workerCustomDomain);
  if (workerCronTrigger) {
    if (isCustomBackendOption(workerCronTrigger)) {
      registerCustom("WorkerCronTrigger", workerCronTrigger);
    } else {
      const config = workerCronTrigger === true ? {} : workerCronTrigger;
      const backend = createV1WorkerCronTriggerBackend({
        sql,
        targetKey,
        ...(options.clock ? { clock: options.clock } : {}),
        ...config,
      });
      register("WorkerCronTrigger", backend, async (context) =>
        snapshot({
          ...(await observeV1WorkerCronTrigger(
            sql,
            identity(context, targetKey),
            context.resource.confirmed?.spec ?? context.resource.spec,
            {
              clock: context.clock,
              ...(config.verifyScheduleReady
                ? { verifyScheduleReady: config.verifyScheduleReady }
                : {}),
            },
          )),
        }),
      );
    }
  }
  if (queueConsumer) {
    if (isCustomBackendOption(queueConsumer)) {
      registerCustom("QueueConsumer", queueConsumer);
    } else {
      const config = queueConsumer === true ? {} : queueConsumer;
      const { backend } = createQueueConsumerForm({
        sql,
        targetKey,
        ledgerMode: "v1",
        ...(config.backendId === undefined ? {} : { backendId: config.backendId }),
        ...(config.capability === undefined ? {} : { capability: config.capability }),
      });
      register("QueueConsumer", backend, async (context) => {
        try {
          return snapshot(
            await observeV1QueueConsumer(
              sql,
              { ...identity(context, targetKey), backendId: backend.id },
              context.resource.confirmed?.spec ?? context.resource.spec,
            ),
          );
        } catch {
          throw temporarilyUnavailable({
            detail: "QueueConsumer live state is unavailable.",
          });
        }
      });
    }
  }
  if (sqliteMigrationApplication) {
    if (isCustomBackendOption(sqliteMigrationApplication)) {
      registerCustom("SQLiteMigrationApplication", sqliteMigrationApplication);
    } else {
      const readAppliedLedger = sqliteMigrationApplication.readAppliedLedger;
      const customObserve = sqliteMigrationApplication.observe;
      if (!readAppliedLedger && !customObserve) {
        throw new TypeError("SQLiteMigrationApplication requires readAppliedLedger or observe");
      }
      const custody =
        sqliteMigrationApplication.custody ??
        migrationSetCustody ??
        createSQLiteMigrationSetCustody({
          sql,
          ledgerMode: "v1",
          ...(options.clock ? { now: options.clock } : {}),
          source: {
            read: () => Promise.reject(new Error("Read-only SQLiteMigrationSet custody")),
          },
        });
      const { backend } = createSQLiteMigrationApplicationForm({
        sql,
        targetKey,
        ledgerMode: "v1",
        migrationPort: sqliteMigrationApplication.migrationPort,
        custody,
        ...(options.clock ? { now: options.clock } : {}),
        ...(sqliteMigrationApplication.backendId === undefined
          ? {}
          : { backendId: sqliteMigrationApplication.backendId }),
      });
      register(
        "SQLiteMigrationApplication",
        backend,
        customObserve ??
          (async (context) => {
            try {
              const observed = await observeV1SQLiteMigrationApplication({
                sql,
                ...identity(context, targetKey),
                spec: context.resource.confirmed?.spec ?? context.resource.spec,
                readAppliedLedger: readAppliedLedger as NonNullable<typeof readAppliedLedger>,
              });
              return snapshot({
                databaseUid: observed.databaseUid,
                migrationSetUid: observed.migrationSetUid,
                ready: observed.ready,
                appliedEntries: observed.appliedEntries.map((entry) => ({
                  path: entry.path,
                  sha256: entry.sha256,
                })),
                targetEntries: observed.targetEntries.map((entry) => ({
                  path: entry.path,
                  sha256: entry.sha256,
                })),
              });
            } catch (error) {
              if (
                context.resource.confirmed === null &&
                error instanceof Error &&
                error.message === "Verified SQLiteMigrationSet is unavailable"
              ) {
                return snapshot({});
              }
              throw temporarilyUnavailable({
                detail: "SQLiteMigrationApplication live state is unavailable.",
              });
            }
          }),
      );
    }
  }
  if (actorNamespace) {
    if (isCustomBackendOption(actorNamespace)) {
      registerCustom("ActorNamespace", actorNamespace);
    } else {
      const config = "runtime" in actorNamespace ? actorNamespace : { runtime: actorNamespace };
      const backend = createV1ActorNamespaceBackend({ sql, targetKey, ...config });
      register("ActorNamespace", backend, async (context) =>
        snapshot({
          ...(await observeV1ActorNamespace(
            sql,
            identity(context, targetKey),
            context.resource.confirmed?.spec ?? context.resource.spec,
            config.runtime,
          )),
        }),
      );
    }
  }
  if (durableWorkflow) {
    if (isCustomBackendOption(durableWorkflow)) {
      registerCustom("DurableWorkflow", durableWorkflow);
    } else {
      const config = "runtime" in durableWorkflow ? durableWorkflow : { runtime: durableWorkflow };
      const backend = createV1DurableWorkflowBackend({ sql, targetKey, ...config });
      register("DurableWorkflow", backend, async (context) => {
        const live = await observeV1DurableWorkflow(
          sql,
          identity(context, targetKey),
          context.resource.confirmed?.spec ?? context.resource.spec,
          config.runtime,
        );
        return snapshot({
          ready: live.ready,
          instanceCounts: { ...live.instanceCounts },
        });
      });
    }
  }

  return {
    forms: listEdgeFormDefinitions().filter((form) => Object.hasOwn(v2Backends, form.form)),
    v2Backends: Object.freeze(v2Backends),
    v2Observers: Object.freeze(v2Observers),
  };
}
