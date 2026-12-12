import { canonical, object, identifier, type Document } from "../core/json.ts";
import type { Resource, Reference } from "../core/model.ts";
import { invalidSpec } from "../core/problem.ts";
import { SQLITE_DATABASE_FORM } from "../sqlite/forms.ts";
import {
  edgeKvBindingReference,
  objectBucketBindingReference,
  validObjectBucketObservation,
  validEdgeKvNamespaceObservation,
} from "./storage-forms.ts";
import { actorBindingReference, validActorNamespaceObservation } from "./actor-form.ts";
import { containerBindingReference } from "./container-form.ts";
import { AT_LEAST_ONCE_QUEUE_FORM, validQueueObservation } from "./queue-forms.ts";
import { DURABLE_WORKFLOW_FORM, validWorkflowObservation } from "./workflow-forms.ts";
import {
  MODULE_WORKER_FORM,
  validBundleMetadata,
  STATIC_ASSET_BUNDLE_FORM,
  staticBundleReady,
} from "./static-forms.ts";
import { validStoredWorkerManifest, WORKER_BUNDLE_FORM } from "./worker-bundle.ts";
const fields = [
  "worker",
  "bundle",
  "handlers",
  "vars",
  "requiredSensitiveVars",
  "kvBindings",
  "sqliteBindings",
  "bucketBindings",
  "queueProducerBindings",
  "serviceBindings",
  "actorBindings",
  "workflowBindings",
  "containerBindings",
  "assets",
] as const;
export type BindingProfile = Readonly<{
  kv?: boolean;
  bucket?: boolean;
  application?: boolean;
  sensitive?: boolean;
  container?: boolean;
}>;
const applicationBindings = [
  "queueProducerBindings",
  "serviceBindings",
  "actorBindings",
  "workflowBindings",
] as const;
const varName = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;
const bindingName = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;

function plain(value: unknown): value is Document {
  return object(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function closed(value: unknown, keys: readonly string[]): value is Document {
  return (
    plain(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function allowed(value: unknown, keys: readonly string[]): value is Document {
  return plain(value) && Object.keys(value).every((key) => keys.includes(key));
}

function ref(value: unknown): value is { resourceUid: string } {
  return closed(value, ["resourceUid"]) && identifier(value.resourceUid);
}

function scalarString(value: string): boolean {
  return value.isWellFormed() && [...value].length <= 8192;
}

function validVarValue(value: unknown, depth: number): boolean {
  if (value === null || typeof value === "boolean") return true;
  if (typeof value === "string") return scalarString(value);
  if (typeof value === "number") return Number.isFinite(value);
  if (depth >= 8) return false;
  if (Array.isArray(value))
    return value.length <= 64 && value.every((item) => validVarValue(item, depth + 1));
  if (!plain(value) || Object.keys(value).length > 64) return false;
  return Object.entries(value).every(
    ([key, item]) => varName.test(key) && validVarValue(item, depth + 1),
  );
}

type Binding = { name: string; resource: { resourceUid: string } };
function bindings(value: unknown, names: Set<string>, enabled = true): Binding[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > (enabled ? 64 : 0)) return invalidSpec();
  const result: Binding[] = [];
  for (const binding of value) {
    if (
      !closed(binding, ["name", "resource"]) ||
      typeof binding.name !== "string" ||
      !bindingName.test(binding.name) ||
      !ref(binding.resource) ||
      names.has(binding.name)
    )
      return invalidSpec();
    names.add(binding.name);
    result.push({
      name: binding.name,
      resource: { resourceUid: binding.resource.resourceUid },
    });
  }
  return result.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function normalizedDynamic(spec: Document, profile: BindingProfile): Document {
  if (
    !allowed(spec, fields) ||
    !ref(spec.worker) ||
    !ref(spec.bundle) ||
    !Array.isArray(spec.handlers) ||
    spec.handlers.length > 3 ||
    new Set(spec.handlers).size !== spec.handlers.length ||
    spec.handlers.some((handler) => !["fetch", "scheduled", "queue"].includes(handler)) ||
    (!profile.application &&
      (spec.handlers.length !== 1 ||
        spec.handlers[0] !== "fetch" ||
        Object.hasOwn(spec, "assets"))) ||
    (Object.hasOwn(spec, "vars") && spec.vars === null) ||
    (spec.requiredSensitiveVars !== undefined &&
      (!Array.isArray(spec.requiredSensitiveVars) ||
        spec.requiredSensitiveVars.length > (profile.sensitive ? 64 : 0) ||
        spec.requiredSensitiveVars.some(
          (key) => typeof key !== "string" || !/^[A-Z][A-Z0-9_]{0,63}$/.test(key),
        )))
  )
    return invalidSpec();
  if (Object.hasOwn(spec, "assets")) {
    const assets = spec.assets;
    if (
      !closed(assets, ["bundle", "runWorkerFirst", "notFoundHandling"]) ||
      !ref(assets.bundle) ||
      typeof assets.runWorkerFirst !== "boolean" ||
      (assets.runWorkerFirst && !spec.handlers.includes("fetch")) ||
      (assets.notFoundHandling !== "none" && assets.notFoundHandling !== "single_page_application")
    )
      return invalidSpec();
  }
  const vars = spec.vars ?? {};
  if (!plain(vars) || Object.keys(vars).length > 64 || !validVarValue(vars, 0))
    return invalidSpec();
  const names = new Set(Object.keys(vars));
  const required = [...((spec.requiredSensitiveVars ?? []) as string[])].sort();
  for (const key of required) {
    if (names.has(key)) return invalidSpec();
    names.add(key);
  }
  const sqliteBindings = bindings(spec.sqliteBindings, names);
  const kvBindings = bindings(spec.kvBindings, names, profile.kv === true);
  const bucketBindings = bindings(spec.bucketBindings, names, profile.bucket === true);
  const normalized: Document = {
    worker: { resourceUid: spec.worker.resourceUid },
    bundle: { resourceUid: spec.bundle.resourceUid },
    handlers: [...spec.handlers].sort(),
    vars,
    requiredSensitiveVars: required,
    sqliteBindings,
    kvBindings,
    bucketBindings,
  };
  if (Object.hasOwn(spec, "assets")) normalized.assets = structuredClone(spec.assets);
  for (const field of applicationBindings)
    normalized[field] = bindings(spec[field], names, profile.application === true);
  normalized.containerBindings = bindings(
    spec.containerBindings,
    names,
    profile.container === true,
  );
  return normalized;
}

function readyWorkerBundle(resource: Resource): boolean {
  if (
    resource.phase !== "idle" ||
    !resource.confirmed ||
    resource.confirmed.generation !== resource.generation ||
    resource.observedAt === null ||
    !closed(resource.output, []) ||
    !validStoredWorkerManifest(resource.observed)
  )
    return false;
  try {
    if (canonical(resource.spec) !== canonical(resource.confirmed.spec)) return false;
    const { entrypoint: _entrypoint, ...base } = resource.observed;
    return validBundleMetadata(resource.spec, base, false);
  } catch {
    return false;
  }
}

function readySqlite(resource: Resource): boolean {
  return (
    resource.phase === "idle" &&
    resource.confirmed?.generation === resource.generation &&
    resource.observedAt !== null &&
    closed(resource.spec, []) &&
    closed(resource.confirmed.spec, []) &&
    closed(resource.output, []) &&
    closed(resource.observed, ["databaseExists"]) &&
    resource.observed.databaseExists === true
  );
}

function confirmed(resource: Resource) {
  return (
    resource.phase === "idle" &&
    resource.confirmed?.generation === resource.generation &&
    resource.observedAt !== null &&
    canonical(resource.confirmed.spec) === canonical(resource.spec)
  );
}
function applicationReferences(spec: Document): Reference[] {
  const refs: Reference[] = [];
  if (object(spec.assets)) {
    const needIndex = spec.assets.notFoundHandling === "single_page_application";
    refs.push({
      uid: (spec.assets.bundle as { resourceUid: string }).resourceUid,
      forms: [STATIC_ASSET_BUNDLE_FORM],
      ready: (r) => staticBundleReady(r, needIndex),
    });
  }
  for (const { resource } of spec.queueProducerBindings as Binding[])
    refs.push({
      uid: resource.resourceUid,
      forms: [AT_LEAST_ONCE_QUEUE_FORM],
      ready: (r) =>
        confirmed(r) &&
        validQueueObservation(r.observed, r.output) &&
        r.observed.queueExists === true,
    });
  for (const { resource } of spec.serviceBindings as Binding[])
    refs.push({
      uid: resource.resourceUid,
      forms: [MODULE_WORKER_FORM],
      ready: confirmed,
    });
  for (const { resource } of spec.actorBindings as Binding[])
    refs.push({
      ...actorBindingReference(resource.resourceUid),
      ready: (r) => confirmed(r) && validActorNamespaceObservation(r.observed, r.output),
    });
  for (const { resource } of spec.workflowBindings as Binding[])
    refs.push({
      uid: resource.resourceUid,
      forms: [DURABLE_WORKFLOW_FORM],
      ready: (r) => confirmed(r) && validWorkflowObservation(r.observed, r.output),
    });
  for (const { resource } of spec.containerBindings as Binding[])
    refs.push(containerBindingReference(resource.resourceUid));
  return refs;
}

/** The profile determines which typed runtime capabilities are provisioned. */
export function validateFetchWorkerVersion(
  spec: Document,
  privateNames: readonly string[],
  prior: Document | null,
  profile: BindingProfile = {},
): { spec: Document; references: Reference[] } {
  const normalized = normalizedDynamic(spec, profile);
  if (canonical([...privateNames].sort()) !== canonical(normalized.requiredSensitiveVars))
    return invalidSpec();
  if (prior) {
    const previous = normalizedDynamic(prior, profile);
    if (canonical(normalized) !== canonical(previous)) return invalidSpec();
  }
  const worker = normalized.worker as { resourceUid: string };
  const bundle = normalized.bundle as { resourceUid: string };
  const sql = normalized.sqliteBindings as Binding[];
  const kv = normalized.kvBindings as Binding[];
  const buckets = normalized.bucketBindings as Binding[];
  return {
    spec: normalized,
    references: [
      { uid: worker.resourceUid, forms: [MODULE_WORKER_FORM] },
      ...applicationReferences(normalized),
      { uid: bundle.resourceUid, forms: [WORKER_BUNDLE_FORM], ready: readyWorkerBundle },
      ...sql.map((binding) => ({
        uid: binding.resource.resourceUid,
        forms: [SQLITE_DATABASE_FORM],
        ready: readySqlite,
      })),
      ...buckets.map(({ resource }) => ({
        ...objectBucketBindingReference(resource.resourceUid),
        ready: (r: Resource) =>
          r.phase === "idle" &&
          r.observedAt !== null &&
          r.confirmed?.generation === r.generation &&
          closed(r.confirmed.spec, []) &&
          closed(r.spec, []) &&
          validObjectBucketObservation(r.observed, r.output) &&
          r.observed.bucketExists === true,
      })),
      ...kv.map(({ resource }) => ({
        ...edgeKvBindingReference(resource.resourceUid),
        ready: (r: Resource) =>
          r.phase === "idle" &&
          r.observedAt !== null &&
          r.confirmed?.generation === r.generation &&
          closed(r.confirmed.spec, []) &&
          closed(r.spec, []) &&
          validEdgeKvNamespaceObservation(r.observed, r.output) &&
          r.observed.namespaceExists === true,
      })),
    ],
  };
}
