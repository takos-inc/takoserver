import { identifier, type Document } from "../core/json.ts";
import { captureSqlCall } from "../sqlite/input.ts";
import type { SqliteBinding } from "../sqlite/target.ts";
import type { ActorNamespaceBinding } from "./actor-binding.ts";
import type { ObjectBucketBinding } from "./bucket-input.ts";
import { ContainerError, type ContainerBinding } from "./container-binding.ts";
import { fetchIdentity, type FetchIdentity, type FetchPlan } from "./fetch-plan.ts";
import type { WorkerService } from "./ingress.ts";
import type { EdgeKvNamespaceBinding } from "./kv-binding.ts";
import type { localQueueTarget } from "./queue-target.ts";
import type { localWorkflowTarget } from "./workflow-target.ts";
import type { VersionInputVault } from "./version-inputs.ts";

type Bindings = {
  kvBindings: EdgeKvNamespaceBinding;
  sqliteBindings: SqliteBinding;
  bucketBindings: ObjectBucketBinding;
  queueProducerBindings: ReturnType<ReturnType<typeof localQueueTarget>["producer"]>;
  serviceBindings: WorkerService;
  actorBindings: ActorNamespaceBinding;
  workflowBindings: ReturnType<ReturnType<typeof localWorkflowTarget>["binding"]>;
  containerBindings: ContainerBinding;
};
const methods = {
  kvBindings: ["get", "getWithMetadata", "put", "delete", "list"],
  sqliteBindings: ["execute", "query", "transaction"],
  bucketBindings: [
    "head",
    "get",
    "put",
    "delete",
    "list",
    "createMultipartUpload",
    "uploadPart",
    "completeMultipartUpload",
    "abortMultipartUpload",
  ],
  queueProducerBindings: ["send", "sendBatch"],
  serviceBindings: ["fetch"],
  actorBindings: ["idFromName", "newUniqueId", "get"],
  workflowBindings: ["create", "get"],
  containerBindings: ["fetch"],
} as const satisfies { [K in keyof Bindings]: readonly (keyof Bindings[K])[] };
type Field = keyof Bindings;
type Declaration = { name: string; resource: { resourceUid: string } };
export type BindingSelection = Readonly<{
  identity: FetchIdentity;
  name: string;
  resourceUid: string;
  current: () => Promise<boolean>;
  signal: AbortSignal;
}>;
// A factory must only resolve capabilities. The owner still enforces the
// invocation's fence in the same transaction as each external side effect.
export type WorkerBindingFactories = {
  [K in Field]?: (selection: BindingSelection) => Bindings[K];
};
export type WorkerEnvironment = Readonly<Record<string, unknown>>;

const unavailable = () =>
  Object.assign(new Error("Worker binding unavailable"), { name: "backend_unavailable" });

function project(
  kind: Field,
  source: unknown,
  allowed: readonly string[],
  grant: BindingSelection,
  nested?: "actor" | "workflow",
): WorkerEnvironment {
  if (!source || typeof source !== "object") throw unavailable();
  const view = Object.create(null) as Record<string, unknown>;
  if (nested === "workflow") {
    const id = Reflect.get(source, "id");
    if (typeof id !== "string") throw unavailable();
    view.id = id;
  }
  for (const name of allowed) {
    const method = Reflect.get(source, name);
    if (typeof method !== "function") throw unavailable();
    if (kind === "actorBindings" && !nested) {
      // Actor IDs and stub construction are synchronous and perform no I/O.
      view[name] = (...args: unknown[]) => {
        if (grant.signal.aborted) throw unavailable();
        const value = Reflect.apply(method, source, args);
        if (name === "get") return project(kind, value, ["fetch"], grant, "actor");
        if (typeof value !== "string") throw unavailable();
        return value;
      };
      continue;
    }
    view[name] = async (...args: unknown[]) => {
      const captured = kind === "sqliteBindings" ? captureSqlCall(name, args) : args;
      if (!(await grant.current())) {
        if (kind === "containerBindings") throw new ContainerError("backend_unavailable");
        throw unavailable();
      }
      const result = await Reflect.apply(method, source, captured);
      if (kind === "workflowBindings" && !nested)
        return project(kind, result, ["status", "sendEvent", "terminate"], grant, "workflow");
      return result;
    };
  }
  return Object.freeze(view);
}

function matches(selected: FetchIdentity, identity: FetchIdentity) {
  return (
    selected.organization === identity.organization &&
    selected.workerUid === identity.workerUid &&
    selected.versionUid === identity.versionUid &&
    selected.bundleUid === identity.bundleUid &&
    selected.manifestSha256 === identity.manifestSha256 &&
    selected.fingerprint === identity.fingerprint
  );
}

/** Validate the operator's immutable resolution plan once, then open one
 * isolated, closed environment per invocation. No management lookup here. */
export function prepareWorkerEnvironment(input: FetchPlan, vault?: VersionInputVault) {
  const plan = structuredClone(input);
  if (
    !identifier(plan.organization) ||
    !identifier(plan.versionUid) ||
    !/^[a-f0-9]{64}$/.test(plan.manifestSha256)
  )
    throw unavailable();
  const identity = Object.freeze(
    fetchIdentity(plan.organization, plan.versionUid, plan.spec, plan.manifestSha256),
  );
  if (!matches(plan, identity)) throw unavailable();
  const spec = plan.spec;
  const names = spec.requiredSensitiveVars as string[];
  if (names.length && !vault) throw unavailable();
  const declarations: { kind: Field; name: string; resourceUid: string }[] = [];
  for (const kind of Object.keys(methods) as Field[]) {
    for (const { name, resource } of spec[kind] as Declaration[]) {
      declarations.push({ kind, name, resourceUid: resource.resourceUid });
    }
  }
  return async (
    selected: FetchIdentity,
    authorize: () => Promise<boolean>,
    signal: AbortSignal,
    factories: WorkerBindingFactories,
  ): Promise<WorkerEnvironment> => {
    if (!matches(selected, identity)) throw unavailable();
    const current = async () => {
      try {
        return !signal.aborted && (await authorize()) === true && !signal.aborted;
      } catch {
        return false;
      }
    };
    if (!(await current())) throw unavailable();
    const env = Object.assign(
      Object.create(null),
      structuredClone(spec.vars as Document),
    ) as Record<string, unknown>;
    try {
      for (const { kind, name, resourceUid } of declarations) {
        const grant = Object.freeze({ identity, name, resourceUid, current, signal });
        const factory = Object.hasOwn(factories, kind) && factories[kind];
        if (!factory) throw unavailable();
        env[name] = project(kind, factory(grant), methods[kind], grant);
      }
      if (vault && names.length) {
        const values = await vault.open(structuredClone(plan), current);
        if (Object.keys(values).length !== names.length) throw unavailable();
        for (const name of names) {
          if (!Object.hasOwn(values, name) || typeof values[name] !== "string") throw unavailable();
          env[name] = values[name];
        }
      }
    } catch {
      throw unavailable();
    }
    if (!(await current())) throw unavailable();
    return Object.freeze(env);
  };
}
