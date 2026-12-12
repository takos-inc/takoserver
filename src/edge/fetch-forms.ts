import { canonical, identifier, object, type Document } from "../core/json.ts";
import type { Form, Reference, Resource } from "../core/model.ts";
import { invalidSpec } from "../core/problem.ts";
import { SQLITE_DATABASE_FORM, sqliteForms } from "../sqlite/forms.ts";
import {
  EDGE_KV_NAMESPACE_FORM,
  edgeKvBindingReference,
  storageForms,
  validEdgeKvNamespaceObservation,
} from "./storage-forms.ts";
import { staticCatalog } from "./slots.ts";
import {
  MODULE_WORKER_FORM,
  WORKER_DEPLOYMENT_FORM,
  WORKER_VERSION_FORM,
  validBundleMetadata,
} from "./static-forms.ts";
import {
  validStoredWorkerManifest,
  WORKER_BUNDLE_FORM,
  workerBundleForm,
} from "./worker-bundle.ts";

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
const emptyBindingFields = [
  "bucketBindings",
  "queueProducerBindings",
  "serviceBindings",
  "actorBindings",
  "workflowBindings",
  "containerBindings",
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

function normalizedDynamic(spec: Document, allowKv: boolean): Document {
  if (
    !allowed(spec, fields) ||
    !ref(spec.worker) ||
    !ref(spec.bundle) ||
    !Array.isArray(spec.handlers) ||
    spec.handlers.length !== 1 ||
    spec.handlers[0] !== "fetch" ||
    Object.hasOwn(spec, "assets") ||
    (Object.hasOwn(spec, "vars") && spec.vars === null) ||
    (spec.requiredSensitiveVars !== undefined &&
      (!Array.isArray(spec.requiredSensitiveVars) || spec.requiredSensitiveVars.length !== 0))
  )
    return invalidSpec();
  for (const field of emptyBindingFields) {
    if (spec[field] !== undefined && (!Array.isArray(spec[field]) || spec[field].length !== 0))
      return invalidSpec();
  }
  const vars = spec.vars ?? {};
  if (!plain(vars) || Object.keys(vars).length > 64 || !validVarValue(vars, 0))
    return invalidSpec();
  const names = new Set(Object.keys(vars));
  const sqliteBindings = bindings(spec.sqliteBindings, names);
  const kvBindings = bindings(spec.kvBindings, names, allowKv);
  const normalized: Document = {
    worker: { resourceUid: spec.worker.resourceUid },
    bundle: { resourceUid: spec.bundle.resourceUid },
    handlers: ["fetch"],
    vars,
    requiredSensitiveVars: [],
    sqliteBindings,
    kvBindings,
  };
  for (const field of emptyBindingFields) normalized[field] = [];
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

/** Dynamic fetch-only subset; the static-only path remains in staticCatalog. */
export function validateFetchWorkerVersion(
  spec: Document,
  privateNames: readonly string[],
  prior: Document | null,
  allowKv = false,
): { spec: Document; references: Reference[] } {
  if (privateNames.length) return invalidSpec();
  const normalized = normalizedDynamic(spec, allowKv);
  if (prior) {
    const previous = normalizedDynamic(prior, allowKv);
    if (canonical(normalized) !== canonical(previous)) return invalidSpec();
  }
  const worker = normalized.worker as { resourceUid: string };
  const bundle = normalized.bundle as { resourceUid: string };
  const sql = normalized.sqliteBindings as Binding[];
  const kv = normalized.kvBindings as Binding[];
  return {
    spec: normalized,
    references: [
      { uid: worker.resourceUid, forms: [MODULE_WORKER_FORM] },
      { uid: bundle.resourceUid, forms: [WORKER_BUNDLE_FORM], ready: readyWorkerBundle },
      ...sql.map((binding) => ({
        uid: binding.resource.resourceUid,
        forms: [SQLITE_DATABASE_FORM],
        ready: readySqlite,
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

function requiredStaticForm(url: string): Form {
  const found = staticCatalog.find((form) => form.form === url);
  if (!found) throw new Error("Static edge catalog incomplete");
  return found;
}
const staticVersion = requiredStaticForm(WORKER_VERSION_FORM);
const staticDeployment = requiredStaticForm(WORKER_DEPLOYMENT_FORM);

function validateVersion(
  spec: Document,
  names: readonly string[],
  prior: Document | null,
  allowKv = false,
) {
  return Object.hasOwn(spec, "bundle")
    ? validateFetchWorkerVersion(spec, names, prior, allowKv)
    : staticVersion.validate(spec, names, prior);
}

function readyFetchVersion(resource: Resource, workerUid: string, allowKv: boolean): boolean {
  if (
    resource.form !== WORKER_VERSION_FORM ||
    resource.phase !== "idle" ||
    resource.confirmed?.generation !== resource.generation ||
    resource.observedAt === null ||
    !closed(resource.output, []) ||
    !closed(resource.observed, ["ready", "resolvedBindings", "bundleVerified"]) ||
    resource.observed.ready !== true ||
    resource.observed.resolvedBindings !== true ||
    resource.observed.bundleVerified !== true
  )
    return false;
  try {
    const normalized = validateFetchWorkerVersion(resource.spec, [], null, allowKv).spec;
    return (
      (normalized.worker as { resourceUid: string }).resourceUid === workerUid &&
      canonical(normalized) === canonical(resource.spec) &&
      canonical(normalized) === canonical(resource.confirmed.spec)
    );
  } catch {
    return false;
  }
}

function validateDeployment(
  spec: Document,
  names: readonly string[],
  prior: Document | null,
  allowKv = false,
) {
  const result = staticDeployment.validate(spec, names, prior);
  const worker = (result.spec.worker as { resourceUid: string }).resourceUid;
  return {
    spec: result.spec,
    references: result.references.map((reference) => {
      if (reference.forms?.[0] !== WORKER_VERSION_FORM) return reference;
      const staticReady = reference.ready;
      return {
        ...reference,
        ready: (resource: Resource) =>
          (staticReady?.(resource) ?? false) || readyFetchVersion(resource, worker, allowKv),
      };
    }),
  };
}

/** Explicitly opt-in, hidden catalog for the bounded fetch + SQLite runtime. */
export const fetchCatalog: Form[] = [
  ...staticCatalog.map((form) =>
    form.form === WORKER_VERSION_FORM
      ? { ...form, listed: false, validate: validateVersion }
      : form.form === WORKER_DEPLOYMENT_FORM
        ? { ...form, listed: false, validate: validateDeployment }
        : { ...form, listed: false },
  ),
  { ...workerBundleForm, listed: false },
  ...sqliteForms.map((form) => ({ ...form, listed: false })),
];

/** Explicit local opt-in. A bucket resource and unsupported binding types stay unavailable. */
export const fetchKvCatalog: Form[] = [
  ...fetchCatalog.map((form): Form => {
    if (form.form === WORKER_VERSION_FORM)
      return {
        ...form,
        validate: (spec, names, prior) => validateVersion(spec, names, prior, true),
      };
    if (form.form === WORKER_DEPLOYMENT_FORM)
      return {
        ...form,
        validate: (spec, names, prior) => validateDeployment(spec, names, prior, true),
      };
    return form;
  }),
  ...storageForms.filter((f) => f.form === EDGE_KV_NAMESPACE_FORM),
];
