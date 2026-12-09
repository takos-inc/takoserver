import type { JsonObject, JsonValue } from "../ports.ts";
import { WORKER_BUNDLE_BACKEND_ID } from "../takoform-v2/forms/worker-bundle-backend.ts";
import { MODULE_WORKER_LIFECYCLE_BACKEND_ID } from "../takoform-v2/module-worker-lifecycle-backend.ts";
import type { V2Backend, V2BackendResult, V2Execution } from "../takoform-v2/types.ts";
import {
  EDGE_FORM_URLS,
  EDGE_METER_URLS,
  type EdgeFormKind,
  edgeMeterForPricingKey,
} from "./edge-catalog.ts";
import { isEdgeCron } from "./edge-cron.ts";
import { validateEdgeSnapshot } from "./edge-snapshots.ts";
import { DECIMAL_SCALE, formatDecimalAmount } from "./money.ts";
import { invalidSpec, temporarilyUnavailable } from "./problem.ts";
import type {
  ExactUrl,
  Offering,
  OfferingPrice,
  TakoformV1BackendResult,
  TakoformV1ExecutionContext,
  TakoformV1FormBackend,
  TakoformV1FormDefinition,
  TakoformV1ObservationContext,
  TakoformV1ReconcileContext,
  TakoformV1ReferenceDecl,
} from "./types.ts";
import {
  canonicalDeterministicJson,
  isExactUrl,
  isIdentifier,
  isPlainObject,
  isSafeBrowserUrl,
  ownGet,
} from "./validation.ts";

export interface ExtractedResourceReference {
  readonly path: string;
  readonly resourceUid: string;
  readonly allowedForms: readonly ExactUrl[];
  readonly immutable: boolean;
  readonly mutatesTarget: boolean;
}

export interface TakoformV1EdgeFormSpec extends TakoformV1FormDefinition {
  validateUpdate(previousSpec: JsonObject, nextSpec: JsonObject): void;
  validateUpdatePrivateInputs?(
    nextSpec: JsonObject,
    previous: Readonly<Record<string, string>>,
    inputs?: Readonly<Record<string, string>>,
    options?: { readonly confirmed?: boolean },
  ): void;
  /** Materialize an encrypted replacement when omission removes confirmed secret names. */
  inheritedPrivateInputs?(
    nextSpec: JsonObject,
    previous: Readonly<Record<string, string>>,
  ): Readonly<Record<string, string>> | undefined;
  extractReferences(spec: JsonObject): readonly ExtractedResourceReference[];
}

function requireSpec(condition: unknown, detail: string): asserts condition {
  if (!condition) throw invalidSpec({ detail });
}

function fields(value: unknown, keys: readonly string[]): asserts value is JsonObject {
  requireSpec(
    isPlainObject(value) && Object.keys(value).every((k) => keys.includes(k)),
    "Expected a closed spec object with only declared fields.",
  );
}

function integer(value: unknown, min: number, max: number): number {
  requireSpec(
    typeof value === "number" && Number.isInteger(value) && value >= min && value <= max,
    `Expected an integer from ${min} to ${max}.`,
  );
  return value;
}

function stringValue(value: unknown, max: number, min = 0): string {
  requireSpec(
    typeof value === "string" && !/[\uD800-\uDFFF]/u.test(value),
    "Expected a valid Unicode string.",
  );
  const length = Array.from(value).length;
  requireSpec(length >= min && length <= max, "String length is outside the permitted range.");
  return value;
}

function matches(value: unknown, pattern: RegExp, detail: string): string {
  requireSpec(typeof value === "string" && pattern.test(value), detail);
  return value;
}

function bool(value: unknown): boolean {
  requireSpec(typeof value === "boolean", "Expected a boolean.");
  return value;
}

function array(value: unknown, min: number, max: number): readonly JsonValue[] {
  requireSpec(
    Array.isArray(value) &&
      value.length >= min &&
      value.length <= max &&
      Object.keys(value).length === value.length &&
      Array.from({ length: value.length }, (_, i) => Object.hasOwn(value, i)).every(Boolean),
    "Invalid array or array length.",
  );
  return value;
}

function ref(value: unknown) {
  fields(value, ["resourceUid"]);
  const resourceUid = ownGet(value, "resourceUid");
  requireSpec(isIdentifier(resourceUid), "Expected an exact Resource UID reference.");
  return { resourceUid };
}

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function unique(names: readonly string[]) {
  requireSpec(new Set(names).size === names.length, "Duplicate name or UID.");
}

const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
function dnsName(input: unknown): string {
  const raw = matches(input, /^[A-Za-z0-9.-]+$/, "Expected an ASCII DNS hostname.");
  const name = raw.toLowerCase().replace(/\.$/, "");
  const labels = name.split(".");
  const last = labels[labels.length - 1];
  requireSpec(
    name.length <= 253 &&
      labels.length > 1 &&
      labels.every((part) => label.test(part)) &&
      last !== undefined &&
      !/^(?:[0-9]+|0x[0-9a-f]+)$/iu.test(last),
    "Invalid DNS hostname.",
  );
  // The URL parser also recognizes abbreviated, octal, and hexadecimal IPv4.
  let host: string;
  try {
    host = new URL(`https://${name}/`).hostname;
  } catch {
    throw invalidSpec({ detail: "Invalid DNS hostname." });
  }
  requireSpec(
    host === name && !/^\d+\.\d+\.\d+\.\d+$/.test(host),
    "An IP literal is not a DNS hostname.",
  );
  return name;
}

function publicFetchHost(host: string) {
  const name = dnsName(host);
  requireSpec(
    !/(?:^|\.)(?:localhost|local|internal|localdomain|lan|home\.arpa)$/.test(name),
    "A public origin is required.",
  );
  // This is admission only. A fetching backend must pin the allowed resolved
  // destination on every connection and redirect, including registry pulls.
}

const sha256 = /^[0-9a-f]{64}$/;
function artifactSpec(s: JsonObject): JsonObject {
  fields(s, ["artifact"]);
  const artifact = ownGet(s, "artifact");
  fields(artifact, ["url", "sha256"]);
  const url = stringValue(ownGet(artifact, "url"), 8192, 1);
  const origin = /^https:\/\/([^/?#]+)(?:\/|$)/i.exec(url);
  requireSpec(
    origin?.[1] && !origin[1].includes("@") && !/[^!-~]|[?#\\]/.test(url),
    "Expected a public HTTPS artifact URL without credentials, query, or fragment.",
  );
  try {
    publicFetchHost(new URL(url).hostname);
  } catch {
    throw invalidSpec({ detail: "Invalid artifact origin." });
  }
  return {
    artifact: {
      url,
      sha256: matches(ownGet(artifact, "sha256"), sha256, "Expected lowercase SHA-256."),
    },
  };
}

function imageRef(value: unknown): string {
  const image = stringValue(value, 512, 1);
  const match =
    /^([a-z0-9.-]+)(?::([1-9][0-9]{0,4}))?\/([a-z0-9._/-]+)(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?@sha256:([a-f0-9]{64})$/.exec(
      image,
    );
  requireSpec(
    match?.[1] &&
      match[3] &&
      !match[1].endsWith(".") &&
      (!match[2] || Number(match[2]) <= 65535) &&
      match[3].split("/").every((part) => /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(part)),
    "Expected a digest-pinned OCI image with an explicit registry.",
  );
  if (match[1] !== "localhost") dnsName(match[1]);
  return image;
}

function healthPath(value: unknown): string {
  const path = stringValue(value, 2048, 1);
  if (path === "/") return path;
  requireSpec(path.startsWith("/"), "healthPath must be absolute.");
  for (const segment of path.slice(1).split("/")) {
    requireSpec(
      /^(?:[A-Za-z0-9._~!$&'()*+,;=:@-]|%[a-fA-F0-9]{2})+$/.test(segment),
      "Invalid healthPath segment.",
    );
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw invalidSpec({ detail: "Invalid UTF-8 in healthPath." });
    }
    requireSpec(
      decoded !== "." &&
        decoded !== ".." &&
        !/[/\\]/.test(decoded) &&
        Array.from(decoded).every((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127),
      "Invalid decoded healthPath segment.",
    );
  }
  return path;
}

const reservedPrefix = /^(?:CLOUDFLARE_|TAKOFORM_)/;
function sensitiveNames(s: JsonObject): string[] {
  const raw = ownGet(s, "requiredSensitiveVars");
  const names = array(raw === undefined ? [] : raw, 0, 64).map((v) =>
    matches(v, /^[A-Z][A-Z0-9_]{0,63}$/, "Invalid sensitive variable name."),
  );
  unique(names);
  return names.sort();
}

export function normalizeEdgeContainerSpec(s: JsonObject) {
  fields(s, [
    "image",
    "httpPort",
    "healthPath",
    "workloadRevision",
    "environment",
    "requiredSensitiveVars",
    "outboundInternet",
  ]);
  const raw = ownGet(s, "environment");
  const environment = raw === undefined ? {} : raw;
  requireSpec(
    isPlainObject(environment) && Object.keys(environment).length <= 64,
    "Invalid environment map.",
  );
  const entries = Object.entries(environment).map(([key, v]) => {
    requireSpec(
      /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key) && !reservedPrefix.test(key),
      "Invalid environment name.",
    );
    const val = stringValue(v, 4096);
    requireSpec(!val.includes("\0"), "Environment values cannot contain NUL.");
    return [key, val] as const;
  });
  const names = sensitiveNames(s);
  requireSpec(
    names.every((k) => !reservedPrefix.test(k) && !Object.hasOwn(environment, k)),
    "Reserved or duplicate sensitive name.",
  );
  const outbound = ownGet(s, "outboundInternet");
  return {
    image: imageRef(ownGet(s, "image")),
    httpPort: integer(ownGet(s, "httpPort"), 1, 65535),
    healthPath: healthPath(ownGet(s, "healthPath")),
    workloadRevision: matches(
      ownGet(s, "workloadRevision"),
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
      "Invalid workloadRevision.",
    ),
    environment: Object.fromEntries(entries),
    requiredSensitiveVars: names,
    outboundInternet: outbound === undefined ? false : bool(outbound),
  };
}

const bindingTargets = {
  kvBindings: "EdgeKVNamespace",
  bucketBindings: "ObjectBucket",
  sqliteBindings: "SQLiteDatabase",
  queueProducerBindings: "AtLeastOnceQueue",
  serviceBindings: "ModuleWorker",
  actorBindings: "ActorNamespace",
  workflowBindings: "DurableWorkflow",
  containerBindings: "Container",
} as const satisfies Record<string, EdgeFormKind>;

function varsValue(v: unknown, depth: number): JsonValue {
  if (typeof v === "string") return stringValue(v, 8192);
  if (v === null || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)))
    return v;
  requireSpec(depth <= 8, "vars exceeds maximum nesting depth.");
  if (Array.isArray(v)) return array(v, 0, 64).map((el) => varsValue(el, depth + 1));
  requireSpec(isPlainObject(v) && Object.keys(v).length <= 64, "Invalid vars object.");
  return Object.fromEntries(
    Object.entries(v).map(([key, el]) => [
      matches(key, /^[A-Za-z][A-Za-z0-9._-]{0,63}$/, "Invalid vars key."),
      varsValue(el, depth + 1),
    ]),
  );
}

function versionSpec(s: JsonObject): JsonObject {
  fields(s, [
    "worker",
    "bundle",
    "handlers",
    "vars",
    "requiredSensitiveVars",
    "assets",
    ...Object.keys(bindingTargets),
  ]);
  const worker = ref(ownGet(s, "worker"));
  const handlers = array(ownGet(s, "handlers"), 0, 3)
    .map((v) => matches(v, /^(?:fetch|scheduled|queue)$/, "Invalid handler."))
    .sort();
  unique(handlers);
  const rawVars = ownGet(s, "vars");
  const vars = rawVars === undefined ? {} : rawVars;
  requireSpec(isPlainObject(vars), "vars must be an object.");
  const names = sensitiveNames(s);
  const envNames = [...Object.keys(vars), ...names];
  const result: Record<string, JsonValue> = {
    worker,
    handlers,
    vars: varsValue(vars, 0),
    requiredSensitiveVars: names,
  };
  for (const key of Object.keys(bindingTargets)) {
    const raw = ownGet(s, key);
    result[key] = array(raw === undefined ? [] : raw, 0, 64)
      .map((item) => {
        fields(item, ["name", "resource"]);
        const name = matches(
          ownGet(item, "name"),
          /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/,
          "Invalid binding name.",
        );
        envNames.push(name);
        return { name, resource: ref(ownGet(item, "resource")) };
      })
      .sort((a, b) => compare(a.name, b.name));
  }
  unique(envNames);
  const bundle = ownGet(s, "bundle");
  const assets = ownGet(s, "assets");
  if (bundle !== undefined) result.bundle = ref(bundle);
  if (assets !== undefined) {
    fields(assets, ["bundle", "runWorkerFirst", "notFoundHandling"]);
    const runWorkerFirst = bool(ownGet(assets, "runWorkerFirst"));
    requireSpec(
      !runWorkerFirst || handlers.includes("fetch"),
      "runWorkerFirst requires the fetch handler.",
    );
    result.assets = {
      bundle: ref(ownGet(assets, "bundle")),
      runWorkerFirst,
      notFoundHandling: matches(
        ownGet(assets, "notFoundHandling"),
        /^(none|single_page_application)$/,
        "Invalid notFoundHandling.",
      ),
    };
  }
  requireSpec(
    bundle !== undefined ||
      (assets !== undefined && handlers.length === 0 && envNames.length === 0),
    "A static-only version requires assets and an empty execution environment.",
  );
  return result;
}

function privateInputs(s: JsonObject, inputs: Readonly<Record<string, string>>): void {
  const names = sensitiveNames(s);
  requireSpec(
    isPlainObject(inputs) &&
      names.length === Object.keys(inputs).length &&
      names.every((k) => Object.hasOwn(inputs, k)),
    "Private input names must match all declared sensitive variables.",
  );
  let bytes = 0;
  for (const v of Object.values(inputs)) {
    const value = stringValue(v, 16384, 1);
    requireSpec(!value.includes("\0"), "Private input values cannot contain NUL.");
    bytes += new TextEncoder().encode(value).length;
  }
  requireSpec(bytes <= 65536, "Private inputs exceed the total byte limit.");
}

// A class name must be usable as a strict-mode ECMAScript binding identifier.
const reservedClassNames = new Set(
  "__proto__ arguments eval await break case catch class const continue debugger default delete do else enum export extends false finally for function if implements import in instanceof interface let new null package private protected public return static super switch this throw true try typeof var void while with yield".split(
    " ",
  ),
);

function cronSpec(s: JsonObject): JsonObject {
  fields(s, ["worker", "cron"]);
  const cron = ownGet(s, "cron");
  requireSpec(isEdgeCron(cron), "Invalid UTC cron expression.");
  return { worker: ref(ownGet(s, "worker")), cron };
}

function deploymentSpec(s: JsonObject): JsonObject {
  fields(s, ["worker", "versions"]);
  const versions = array(ownGet(s, "versions"), 1, 8)
    .map((item) => {
      fields(item, ["workerVersion", "weight"]);
      return {
        workerVersion: ref(ownGet(item, "workerVersion")),
        weight: integer(ownGet(item, "weight"), 1, 10000),
      };
    })
    .sort((a, b) => compare(a.workerVersion.resourceUid, b.workerVersion.resourceUid));
  unique(versions.map((v) => v.workerVersion.resourceUid));
  requireSpec(
    versions.reduce((total, v) => total + v.weight, 0) === 10000,
    "Version weights must sum to 10000.",
  );
  return { worker: ref(ownGet(s, "worker")), versions };
}

function normalize(kind: EdgeFormKind, s: JsonObject): JsonObject {
  switch (kind) {
    case "ModuleWorker":
    case "EdgeKVNamespace":
    case "ObjectBucket":
    case "SQLiteDatabase":
      fields(s, []);
      return {};
    case "WorkerBundle":
    case "StaticAssetBundle":
    case "SQLiteMigrationSet":
      return artifactSpec(s);
    case "Container":
      return normalizeEdgeContainerSpec(s);
    case "WorkerVersion":
      return versionSpec(s);
    case "WorkerDeployment":
      return deploymentSpec(s);
    case "WorkerCronTrigger":
      return cronSpec(s);
    case "AtLeastOnceQueue": {
      fields(s, ["deliveryDelaySeconds", "messageRetentionSeconds"]);
      const delay = ownGet(s, "deliveryDelaySeconds");
      return {
        deliveryDelaySeconds: delay === undefined ? 0 : integer(delay, 0, 43200),
        messageRetentionSeconds: integer(ownGet(s, "messageRetentionSeconds"), 60, 1209600),
      };
    }
    case "QueueConsumer": {
      fields(s, [
        "queue",
        "worker",
        "maxBatchSize",
        "maxBatchTimeoutSeconds",
        "maxConcurrency",
        "maxRetries",
        "retryDelaySeconds",
        "deadLetterQueue",
      ]);
      const queue = ref(ownGet(s, "queue"));
      const dlq = ownGet(s, "deadLetterQueue");
      const deadLetterQueue = dlq === undefined ? undefined : ref(dlq);
      requireSpec(
        queue.resourceUid !== deadLetterQueue?.resourceUid,
        "A queue cannot be its own dead letter queue.",
      );
      return {
        queue,
        worker: ref(ownGet(s, "worker")),
        maxBatchSize: integer(ownGet(s, "maxBatchSize"), 1, 100),
        maxBatchTimeoutSeconds: integer(ownGet(s, "maxBatchTimeoutSeconds"), 0, 60),
        maxConcurrency: integer(ownGet(s, "maxConcurrency"), 1, 250),
        maxRetries: integer(ownGet(s, "maxRetries"), 0, 100),
        retryDelaySeconds: integer(ownGet(s, "retryDelaySeconds"), 0, 43200),
        ...(deadLetterQueue ? { deadLetterQueue } : {}),
      };
    }
    case "ActorNamespace":
    case "DurableWorkflow": {
      fields(s, ["worker", "className"]);
      const className = matches(
        ownGet(s, "className"),
        /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/,
        "Invalid className.",
      );
      requireSpec(!reservedClassNames.has(className), "Reserved className.");
      return { worker: ref(ownGet(s, "worker")), className };
    }
    case "WorkerEndpoint":
      fields(s, ["worker"]);
      return { worker: ref(ownGet(s, "worker")) };
    case "WorkerCustomDomain":
      fields(s, ["worker", "hostname"]);
      return { worker: ref(ownGet(s, "worker")), hostname: dnsName(ownGet(s, "hostname")) };
    case "SQLiteMigrationApplication":
      fields(s, ["database", "migrationSet"]);
      return { database: ref(ownGet(s, "database")), migrationSet: ref(ownGet(s, "migrationSet")) };
  }
}

interface ReferenceRule extends TakoformV1ReferenceDecl {
  readonly forms: readonly ExactUrl[];
}
function rule(
  path: string,
  target: EdgeFormKind,
  immutable: boolean,
  mutatesTarget: boolean,
): ReferenceRule {
  return Object.freeze({
    path,
    forms: Object.freeze([EDGE_FORM_URLS[target]]),
    immutable,
    mutatesTarget,
  });
}
const attachedWorker = rule("worker", "ModuleWorker", true, true);
function rules(kind: EdgeFormKind): ReferenceRule[] {
  switch (kind) {
    case "ActorNamespace":
    case "DurableWorkflow":
    case "WorkerCronTrigger":
      return [attachedWorker];
    case "WorkerEndpoint":
    case "WorkerCustomDomain":
      return [attachedWorker];
    case "QueueConsumer":
      return [
        rule("queue", "AtLeastOnceQueue", true, true),
        attachedWorker,
        rule("deadLetterQueue", "AtLeastOnceQueue", false, true),
      ];
    case "SQLiteMigrationApplication":
      return [
        rule("database", "SQLiteDatabase", true, true),
        rule("migrationSet", "SQLiteMigrationSet", true, false),
      ];
    case "WorkerDeployment":
      return [attachedWorker, rule("versions[].workerVersion", "WorkerVersion", false, false)];
    case "WorkerVersion":
      return [
        attachedWorker,
        rule("bundle", "WorkerBundle", true, false),
        rule("assets.bundle", "StaticAssetBundle", true, false),
        ...Object.entries(bindingTargets).map(([key, target]) =>
          rule(`${key}[].resource`, target, true, true),
        ),
      ];
    default:
      return [];
  }
}

function actualReferences(
  s: JsonObject,
  declarations: readonly ReferenceRule[],
): ExtractedResourceReference[] {
  const result: ExtractedResourceReference[] = [];
  for (const decl of declarations) {
    const [field, child] = decl.path.split(".");
    if (!field) continue;
    const emit = (value: unknown, path: string) => {
      if (value !== undefined)
        result.push({
          path,
          resourceUid: ref(value).resourceUid,
          allowedForms: decl.forms,
          immutable: decl.immutable,
          mutatesTarget: decl.mutatesTarget,
        });
    };
    if (field.endsWith("[]") && child) {
      const key = field.slice(0, -2);
      const items = ownGet(s, key);
      if (Array.isArray(items))
        for (const [i, v] of items.entries()) emit(ownGet(v, child), `${key}[${i}].${child}`);
    } else {
      const value = ownGet(s, field);
      emit(child ? ownGet(value, child) : value, decl.path);
    }
  }
  return result;
}

function immutablePart(kind: EdgeFormKind, s: JsonObject): JsonValue {
  switch (kind) {
    case "Container":
    case "AtLeastOnceQueue":
      return {};
    case "WorkerDeployment":
    case "WorkerCronTrigger":
      return ref(ownGet(s, "worker"));
    case "QueueConsumer":
      return [ref(ownGet(s, "worker")), ref(ownGet(s, "queue"))];
    default:
      return s;
  }
}

const EDGE_FORM_ERROR_CODES: Readonly<Record<EdgeFormKind, readonly string[]>> = Object.freeze({
  ActorNamespace: Object.freeze([
    "dependency_conflict",
    "class_abi_mismatch",
    "retirement_failed",
    "cleanup_failed",
    "backend_unavailable",
  ]),
  AtLeastOnceQueue: Object.freeze(["dependency_conflict", "backend_unavailable", "cleanup_failed"]),
  Container: Object.freeze([
    "dependency_conflict",
    "image_unavailable",
    "image_invalid",
    "image_too_large",
    "secret_unavailable",
    "startup_failed",
    "health_failed",
    "cleanup_failed",
  ]),
  DurableWorkflow: Object.freeze([
    "dependency_conflict",
    "class_abi_mismatch",
    "retirement_failed",
    "cleanup_failed",
    "backend_unavailable",
  ]),
  EdgeKVNamespace: Object.freeze(["dependency_conflict", "backend_unavailable", "cleanup_failed"]),
  ModuleWorker: Object.freeze(["dependency_conflict", "retirement_failed", "backend_unavailable"]),
  ObjectBucket: Object.freeze([
    "dependency_conflict",
    "retirement_failed",
    "backend_unavailable",
    "cleanup_failed",
  ]),
  QueueConsumer: Object.freeze([
    "dependency_conflict",
    "handler_mismatch",
    "dlq_cycle",
    "retirement_failed",
    "backend_unavailable",
    "cleanup_failed",
  ]),
  SQLiteDatabase: Object.freeze(["dependency_conflict", "backend_unavailable", "cleanup_failed"]),
  SQLiteMigrationApplication: Object.freeze([
    "artifact_invalid",
    "migration_history_conflict",
    "migration_sql_error",
    "database_busy",
    "backend_unavailable",
  ]),
  SQLiteMigrationSet: Object.freeze([
    "dependency_conflict",
    "artifact_unavailable",
    "artifact_invalid",
    "artifact_too_large",
    "backend_unavailable",
    "cleanup_failed",
  ]),
  StaticAssetBundle: Object.freeze([
    "dependency_conflict",
    "artifact_unavailable",
    "artifact_invalid",
    "artifact_too_large",
    "backend_unavailable",
  ]),
  WorkerBundle: Object.freeze([
    "dependency_conflict",
    "artifact_unavailable",
    "artifact_invalid",
    "artifact_too_large",
    "backend_unavailable",
  ]),
  WorkerCronTrigger: Object.freeze([
    "dependency_conflict",
    "handler_mismatch",
    "retirement_failed",
    "backend_unavailable",
    "cleanup_failed",
  ]),
  WorkerCustomDomain: Object.freeze([
    "dependency_conflict",
    "handler_mismatch",
    "dns_verification_failed",
    "tls_unavailable",
    "route_unavailable",
    "retirement_failed",
    "backend_unavailable",
    "cleanup_failed",
  ]),
  WorkerDeployment: Object.freeze([
    "dependency_conflict",
    "single_active_conflict",
    "version_not_ready",
    "handler_mismatch",
    "class_abi_mismatch",
    "binding_unavailable",
    "retirement_failed",
    "backend_unavailable",
    "cleanup_failed",
  ]),
  WorkerEndpoint: Object.freeze([
    "dependency_conflict",
    "handler_mismatch",
    "tls_unavailable",
    "route_unavailable",
    "retirement_failed",
    "backend_unavailable",
    "cleanup_failed",
  ]),
  WorkerVersion: Object.freeze([
    "dependency_conflict",
    "bundle_invalid",
    "export_mismatch",
    "asset_invalid",
    "binding_unavailable",
    "secret_unavailable",
    "retirement_failed",
    "backend_unavailable",
    "cleanup_failed",
  ]),
});

function definition(kind: EdgeFormKind): TakoformV1EdgeFormSpec {
  const references = Object.freeze(rules(kind));
  const secrets = kind === "WorkerVersion" || kind === "Container";
  return Object.freeze({
    form: EDGE_FORM_URLS[kind],
    update: true,
    privateInputs: secrets,
    interfaces: Object.freeze([]),
    references,
    errorCodes: EDGE_FORM_ERROR_CODES[kind],
    normalizeSpec: (spec: JsonObject) => normalize(kind, spec),
    validateUpdate(previous: JsonObject, next: JsonObject) {
      const before = immutablePart(kind, normalize(kind, previous)),
        after = immutablePart(kind, normalize(kind, next));
      requireSpec(
        canonicalDeterministicJson(before) === canonicalDeterministicJson(after),
        "An immutable spec field changed.",
      );
    },
    ...(secrets
      ? {
          validatePrivateInputs: privateInputs,
          inheritedPrivateInputs(next: JsonObject, previous: Readonly<Record<string, string>>) {
            const names = sensitiveNames(next);
            if (names.length !== Object.keys(previous).length)
              return Object.fromEntries(names.map((name) => [name, previous[name] as string]));
            return undefined;
          },
          validateUpdatePrivateInputs(
            next: JsonObject,
            previous: Readonly<Record<string, string>>,
            inputs?: Readonly<Record<string, string>>,
            options?: { readonly confirmed?: boolean },
          ) {
            const confirmed = options?.confirmed !== false;
            const names = sensitiveNames(next);
            if (inputs === undefined) {
              requireSpec(
                names.every((k) => Object.hasOwn(previous, k)),
                "New sensitive variables require a full private input map.",
              );
              return;
            }
            privateInputs(next, inputs);
            if (kind === "WorkerVersion" && (confirmed || Object.keys(previous).length > 0)) {
              requireSpec(
                names.every(
                  (k) => Object.hasOwn(previous, k) && ownGet(previous, k) === ownGet(inputs, k),
                ),
                "An immutable WorkerVersion secret changed.",
              );
            }
          },
        }
      : {}),
    extractReferences(spec: JsonObject) {
      normalize(kind, spec);
      return actualReferences(spec, references);
    },
  });
}

const kinds = Object.freeze(Object.keys(EDGE_FORM_URLS) as EdgeFormKind[]);
const definitions = Object.freeze(kinds.map(definition));
export const EDGE_FORM_DEFINITIONS: Readonly<Record<string, TakoformV1EdgeFormSpec>> =
  Object.freeze(
    Object.assign(
      Object.create(null),
      Object.fromEntries(definitions.map((def) => [def.form, def])),
    ),
  );
export function listEdgeFormDefinitions() {
  return definitions;
}
export function getEdgeFormDefinition(formUrl: string): TakoformV1EdgeFormSpec | undefined {
  return Object.hasOwn(EDGE_FORM_DEFINITIONS, formUrl) ? EDGE_FORM_DEFINITIONS[formUrl] : undefined;
}

function backendResult(
  result: Exclude<V2BackendResult, { kind: "complete" }>,
): TakoformV1BackendResult {
  switch (result.kind) {
    case "continue":
      return {
        status: "pending",
        effect: "partial",
        ...(result.yieldSlice === true && { yieldSlice: true }),
      };
    case "unknown":
      return {
        status: "pending",
        effect: "unknown",
        ...(result.code
          ? { error: { code: result.code, message: result.message ?? result.code } }
          : {}),
      };
    case "no_effect":
      return {
        status: "failed",
        effect: "none",
        ...(result.observed !== undefined && { observed: result.observed }),
        ...(result.output !== undefined && { output: result.output }),
        error: { code: result.code, message: result.message },
      };
    case "partial":
      return {
        status: "failed",
        effect: "partial",
        ...(result.observed !== undefined && { observed: result.observed }),
        ...(result.output !== undefined && { output: result.output }),
        error: { code: result.code, message: result.message },
      };
  }
}

export interface EdgeBackendBridgeOptions {
  principalToSpace?(principal: string): string;
  observe: TakoformV1FormBackend["observe"];
  /** Provide the actual claim token for runtimes that fence against the Host ledger. */
  leaseToken?(context: TakoformV1ReconcileContext): string;
  backendKey?(context: TakoformV1ReconcileContext): string;
}
/** Organization-backed native stores use the same space for dispatch and refresh. */
export function edgeBackendSpace(principal: string): string {
  return principal.replace(/^org:/, "");
}

export function adaptV2BackendToV1(
  backend: V2Backend,
  options: EdgeBackendBridgeOptions,
): TakoformV1FormBackend {
  // These exact implementation IDs use the v2 ledger. The corresponding
  // v1-ledger implementation has a distinct ID and accepts the real v1 claim.
  if (backend.id === MODULE_WORKER_LIFECYCLE_BACKEND_ID || backend.id === WORKER_BUNDLE_BACKEND_ID)
    throw new TypeError(`Backend ${backend.id} requires the Takoform v2 ledger and Form`);
  if (typeof options?.observe !== "function")
    throw new TypeError("A real Takoform v1 adapter requires a live observer");
  function execution(
    ctx: TakoformV1ReconcileContext,
    privateInputs?: Readonly<Record<string, string>>,
  ): V2Execution {
    const {
      resource,
      operation,
      principal: { principal },
    } = ctx;
    const space = options.principalToSpace
      ? options.principalToSpace(principal)
      : edgeBackendSpace(principal);
    const claimedKey = ownGet(ctx, "backendKey");
    const claimedLease = ownGet(ctx, "leaseToken");
    // Runtimes without native fencing use backendKey for idempotent dispatch.
    // A missing SQL claim is never represented as an issued fencing token.
    return {
      operationId: operation.id,
      backendKey:
        options.backendKey?.(ctx) ?? (typeof claimedKey === "string" ? claimedKey : operation.id),
      leaseToken:
        options.leaseToken?.(ctx) ?? (typeof claimedLease === "string" ? claimedLease : ""),
      backendId: backend.id,
      targetKey: backend.targetKey,
      resourceUid: resource.uid,
      principal,
      space,
      action: operation.action,
      generation: operation.generation,
      form: resource.form,
      name: resource.name,
      spec: resource.spec,
      previousObserved: resource.observed,
      previousOutput: resource.output,
      ...(privateInputs === undefined ? {} : { privateInputs }),
    };
  }
  async function dispatch(
    method: "execute" | "reconcile",
    ctx: TakoformV1ReconcileContext,
    input: V2Execution,
  ): Promise<TakoformV1BackendResult> {
    // A backend must prove the current claim is fenced before timeout becomes
    // terminal. Older v2 adapters keep their existing reconciliation behavior.
    if (method === "reconcile" && ctx.timedOut && (await backend.fenceTimedOut?.(input)))
      return {
        status: "failed",
        effect: "unknown",
        fenced: true,
        error: { code: "execution_failed", message: "Artifact operation timed out." },
      };
    try {
      const result = await backend[method](input);
      if (result.kind === "complete") {
        const snapshot = validateEdgeSnapshot(ctx.resource, result, ctx.operation.action);
        return { status: "succeeded", effect: "complete", ...snapshot };
      }
      if (
        (result.kind === "no_effect" || result.kind === "partial") &&
        (result.observed !== undefined || result.output !== undefined)
      ) {
        const snapshot = validateEdgeSnapshot(
          ctx.resource,
          { observed: result.observed ?? {}, output: result.output ?? {} },
          ctx.operation.action,
        );
        return backendResult({ ...result, ...snapshot });
      }
      return backendResult(result);
    } catch {
      return { status: "pending", effect: "unknown" };
    }
  }
  const execute = (ctx: TakoformV1ExecutionContext) =>
    dispatch(
      "execute",
      ctx,
      execution(ctx, ctx.operation.action === "delete" ? undefined : ctx.privateInputs),
    );
  const supportsTargetFencing =
    backend.supportsTargetFencing === true && typeof backend.fenceTimedOut === "function";
  return {
    ...(supportsTargetFencing && { supportsTargetFencing: true }),
    create: execute,
    update: execute,
    delete: execute,
    reconcile: (ctx) => dispatch("reconcile", ctx, execution(ctx)),
    observe: async (ctx) =>
      validateEdgeSnapshot(ctx.resource, await options.observe(ctx), "observe"),
  };
}

type HostedPriceInput = {
  readonly revision: string;
  readonly currency: string;
  readonly moneyUnit: string;
  readonly markupMultiplier: number;
  readonly meters: Readonly<
    Record<
      string,
      { readonly unit: string; readonly quantity: string; readonly cloudflareCostMicros: string }
    >
  >;
};
export interface EdgeOfferingOptions {
  readonly termsUrl: string;
  readonly acceptedMethods: readonly ExactUrl[];
  readonly exitGraceSeconds?: number;
  readonly revision?: string;
}

const gbMonth = 1_000_000_000n * 2_592_000n;
const meterIds = new Map(Object.entries(EDGE_METER_URLS).map(([id, url]) => [url, id]));
type RateMapping = readonly [source: string, unit: string, multiplier: bigint];
// Execution belongs to the ModuleWorker. Routing attachments and immutable
// snapshots have no separate charge. Use the WfP rate once per measurement.
const rates: Partial<Record<EdgeFormKind, readonly RateMapping[]>> = {
  ModuleWorker: [
    ["wfp.requests", "request", 1n],
    ["wfp.cpu-ms", "ms", 1n],
    ["egress", "byte", 1n],
  ],
  EdgeKVNamespace: [
    ["kv.read", "key", 1n],
    ["kv.write", "key", 1n],
    ["kv.delete", "key", 1n],
    ["kv.list", "request", 1n],
    ["kv.storage", "GB-month", gbMonth],
  ],
  ObjectBucket: [
    ["r2.class-a", "operation", 1n],
    ["r2.class-b", "operation", 1n],
    ["r2.storage", "GB-month", gbMonth],
  ],
  SQLiteDatabase: [
    ["d1.rows-read", "row", 1n],
    ["d1.rows-written", "row", 1n],
    ["d1.storage", "GB-month", gbMonth],
  ],
  AtLeastOnceQueue: [["queue.operations", "operation", 1n]],
  ActorNamespace: [
    ["actor.requests", "request", 1n],
    ["actor.duration-ms", "ms", 1n],
    ["actor.storage", "GB-month", gbMonth],
  ],
  DurableWorkflow: [["workflow.steps", "step", 1n]],
  Container: [
    ["container.cpu", "vCPU-second", 1000n],
    ["container.memory", "GiB-second", 1024n],
    ["container.egress", "GB", 1_000_000_000n],
    ["container.image-storage", "GB-month", gbMonth],
  ],
};

/** Builds a snapshot for publication by the Host covering all 23 Edge Meters
 * across metered Edge Forms; immutable artifacts and routing attachments remain
 * free. Billing rounds usage at USD micro precision; the tariff numerator stays exact. */
export function buildTakoserverEdgeOfferings(
  pricing: HostedPriceInput,
  options: EdgeOfferingOptions,
): readonly Offering[] {
  const revision = options.revision ?? pricing.revision,
    exitGraceSeconds = options.exitGraceSeconds ?? 86400;
  if (
    !isIdentifier(revision) ||
    !Number.isSafeInteger(exitGraceSeconds) ||
    exitGraceSeconds < 1 ||
    !isSafeBrowserUrl(options.termsUrl)
  )
    throw new TypeError("Invalid Offering revision, terms URL or exit grace.");
  if (
    pricing.currency !== "USD" ||
    pricing.moneyUnit !== "USD-micros" ||
    !Number.isSafeInteger(pricing.markupMultiplier) ||
    pricing.markupMultiplier <= 0
  )
    throw new RangeError("Expected a USD micros tariff and positive integer markup.");
  const acceptedMethods = Object.freeze([...options.acceptedMethods]);
  if (
    !acceptedMethods.every(isExactUrl) ||
    new Set(acceptedMethods).size !== acceptedMethods.length
  )
    throw new TypeError("Metered Offerings require distinct exact Payment Method URLs.");
  const offeredKinds = kinds.filter((kind) => acceptedMethods.length > 0 || !rates[kind]);
  return Object.freeze(
    offeredKinds.map((kind): Offering => {
      const components = Object.freeze(
        (rates[kind] ?? []).map(([key, unit, factor]): OfferingPrice => {
          const meter = edgeMeterForPricingKey(key);
          const id = meter && meterIds.get(meter);
          if (!meter || !id) throw new TypeError(`Missing Edge Meter for ${key}.`);
          const rate = Object.hasOwn(pricing.meters, key) ? pricing.meters[key] : undefined;
          if (
            !rate ||
            rate.unit !== unit ||
            typeof rate.quantity !== "string" ||
            typeof rate.cloudflareCostMicros !== "string" ||
            !/^[1-9]\d{0,17}$/.test(rate.quantity) ||
            !/^(?:0|[1-9]\d{0,25})$/.test(rate.cloudflareCostMicros)
          )
            throw new TypeError(`Missing or invalid tariff for ${key}.`);
          const unitQuantity = (BigInt(rate.quantity) * factor).toString();
          if (unitQuantity.length > 18)
            throw new RangeError("Converted tariff quantity exceeds the Settlement limit.");
          const unitPrice = formatDecimalAmount(
            BigInt(rate.cloudflareCostMicros) *
              BigInt(pricing.markupMultiplier) *
              (DECIMAL_SCALE / 1_000_000n),
          );
          return Object.freeze({
            id,
            kind: "metered",
            meter,
            unitQuantity,
            unitPrice,
          });
        }),
      );
      return Object.freeze({
        id: kind,
        revision,
        form: EDGE_FORM_URLS[kind],
        pricing: components.length ? "metered" : "free",
        asset: "USD",
        taxMode: "exclusive",
        billingPrecision: 6,
        components,
        acceptedMethods: components.length ? acceptedMethods : Object.freeze([]),
        termsUrl: options.termsUrl,
        exitGraceSeconds,
      });
    }),
  );
}

export interface SimulatedEdgeTarget {
  readonly principal: string;
  readonly form: ExactUrl;
  readonly generation: number;
  readonly operationId: string;
  readonly spec: JsonObject;
  readonly observed: JsonObject;
  readonly output: JsonObject;
}

type Snapshot = { observed: JsonObject; output: JsonObject };
type SimHook<C, R> = (context: C, proceed: () => Promise<R>) => R | Promise<R>;
// A retired UID cannot be reallocated by a delayed create after delete.
const retiredByTargetMap = new WeakMap<Map<string, SimulatedEdgeTarget>, Set<string>>();
// Runtime secrets stay private to the rehearsal backend, outside observable target state.
type SecretMap = Readonly<Record<string, string>>;
const secretsByTargetMap = new WeakMap<Map<string, SimulatedEdgeTarget>, Map<string, SecretMap>>();
export interface SimulatedEdgeBackendOptions {
  /** Pass with rehydrated target state when simulating a process restart. */
  readonly retiredUids?: Set<string>;
  readonly state?: Map<string, SimulatedEdgeTarget>;
  readonly onCreate?: SimHook<TakoformV1ExecutionContext, TakoformV1BackendResult>;
  readonly onUpdate?: SimHook<TakoformV1ExecutionContext, TakoformV1BackendResult>;
  readonly onDelete?: SimHook<TakoformV1ExecutionContext, TakoformV1BackendResult>;
  readonly onReconcile?: SimHook<TakoformV1ReconcileContext, TakoformV1BackendResult>;
  readonly onObserve?: SimHook<TakoformV1ObservationContext, Snapshot>;
}

const kindByUrl = new Map<string, EdgeFormKind>(kinds.map((kind) => [EDGE_FORM_URLS[kind], kind]));
const emptyDigest = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
function storageObservation(kind: EdgeFormKind, exists: boolean): JsonObject | undefined {
  switch (kind) {
    case "EdgeKVNamespace":
      return {
        namespaceExists: exists,
        maxKeyBytes: 467,
        maxValueBytes: 26214400,
        maxMetadataBytes: 1024,
        consistency: "eventual",
      };
    case "ObjectBucket":
      return {
        bucketExists: exists,
        maxKeyBytes: 979,
        maxObjectBytes: 5368709120,
        maxSinglePutBytes: 314572800,
        maxMultipartParts: 10000,
        consistency: "strong-read-after-write",
      };
    case "SQLiteDatabase":
      return { databaseExists: exists };
    case "AtLeastOnceQueue":
      return { queueExists: exists };
    default:
      return undefined;
  }
}

function simFailure(code: string, message: string): TakoformV1BackendResult {
  return { status: "failed", effect: "none", error: { code, message } };
}

function snapshot(target: Snapshot): Snapshot {
  return structuredClone({ observed: target.observed, output: target.output });
}
function completed(target: Snapshot): TakoformV1BackendResult {
  return { status: "succeeded", effect: "complete", ...snapshot(target) };
}
const emptySnapshot: Snapshot = { observed: {}, output: {} };

function attachmentHandler(form: ExactUrl) {
  switch (form) {
    case EDGE_FORM_URLS.WorkerEndpoint:
    case EDGE_FORM_URLS.WorkerCustomDomain:
      return "fetch";
    case EDGE_FORM_URLS.WorkerCronTrigger:
      return "scheduled";
    case EDGE_FORM_URLS.QueueConsumer:
      return "queue";
  }
}

function versionProvidesHandler(spec: JsonObject, handler: string) {
  const handlers = ownGet(spec, "handlers");
  return (
    Array.isArray(handlers) &&
    (handlers.includes(handler) || (handler === "fetch" && Object.hasOwn(spec, "assets")))
  );
}

function simulatedObservation(
  kind: EdgeFormKind,
  s: JsonObject,
  generation: number,
  workerReady: boolean,
  migrationSet?: SimulatedEdgeTarget,
): JsonObject {
  const storage = storageObservation(kind, true);
  if (storage) return storage;
  switch (kind) {
    case "Container":
      return {
        ready: true,
        servingGeneration: generation,
        imageDigest: String(ownGet(s, "image")).split("@")[1] as string,
      };
    case "WorkerVersion":
      return {
        ready: true,
        resolvedBindings: true,
        ...(Object.hasOwn(s, "bundle") ? { bundleVerified: true } : {}),
      };
    case "ModuleWorker":
      return { ready: false, activeDeploymentUid: null };
    case "WorkerDeployment":
      return {
        ready: true,
        active: true,
        selectedVersions: array(ownGet(s, "versions"), 1, 8).map((v) => ({
          ...ref(ownGet(v, "workerVersion")),
          weight: integer(ownGet(v, "weight"), 1, 10000),
        })),
      };
    case "ActorNamespace":
      return { ready: workerReady, activeActorCount: 0, pendingAlarmCount: 0, openSocketCount: 0 };
    case "DurableWorkflow":
      return {
        ready: workerReady,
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
    case "QueueConsumer":
      return { queueExists: true, workerExists: true, consumerAttached: true };
    case "WorkerEndpoint":
      return { tlsReady: true, activeDeploymentRouteReady: workerReady };
    case "WorkerCustomDomain":
      return { dnsControlVerified: true, tlsReady: true, activeDeploymentRouteReady: workerReady };
    case "WorkerCronTrigger":
      return { cron: stringValue(ownGet(s, "cron"), 64), timezone: "UTC", scheduleReady: true };
    case "WorkerBundle":
    case "StaticAssetBundle":
    case "SQLiteMigrationSet": {
      // The simulated registry supplies a deterministic single-file manifest.
      const path =
        kind === "WorkerBundle"
          ? "index.mjs"
          : kind === "StaticAssetBundle"
            ? "index.html"
            : "0001.sql";
      const mediaType =
        kind === "WorkerBundle"
          ? "application/javascript+module"
          : kind === "StaticAssetBundle"
            ? "text/html"
            : "application/sql";
      return {
        manifestSha256: matches(
          ownGet(ownGet(s, "artifact"), "sha256"),
          sha256,
          "Invalid manifest digest.",
        ),
        fileCount: 1,
        totalBytes: 0,
        files: [{ path, sha256: emptyDigest, mediaType, byteSize: 0 }],
        ...(kind === "WorkerBundle" ? { entrypoint: path } : {}),
      };
    }
    case "SQLiteMigrationApplication": {
      const entries = array(ownGet(migrationSet?.observed, "files"), 1, 512).map((file) => ({
        path: stringValue(ownGet(file, "path"), 1024, 1),
        sha256: matches(ownGet(file, "sha256"), sha256, "Invalid simulated migration file digest."),
      }));
      return {
        databaseUid: ref(ownGet(s, "database")).resourceUid,
        migrationSetUid: ref(ownGet(s, "migrationSet")).resourceUid,
        targetEntries: entries,
        appliedEntries: entries,
        ready: true,
      };
    }
    default:
      throw invalidSpec({ detail: "Unknown Edge Form." });
  }
}

function absentObservation(kind: EdgeFormKind, s: JsonObject): JsonObject {
  const storage = storageObservation(kind, false);
  if (storage) return storage;
  switch (kind) {
    case "Container":
      return { ready: false };
    case "WorkerDeployment":
      return { ready: false, active: false, selectedVersions: [] };
    case "ModuleWorker":
    case "ActorNamespace":
    case "DurableWorkflow":
      return simulatedObservation(kind, s, 0, false);
    case "WorkerVersion":
      return {
        ready: false,
        resolvedBindings: !Object.keys(bindingTargets).some((k) => {
          const v = ownGet(s, k);
          return Array.isArray(v) && v.length > 0;
        }),
        ...(Object.hasOwn(s, "bundle") ? { bundleVerified: false } : {}),
      };
    case "WorkerEndpoint":
      return { tlsReady: false, activeDeploymentRouteReady: false };
    case "WorkerCustomDomain":
      return { dnsControlVerified: false, tlsReady: false, activeDeploymentRouteReady: false };
    case "WorkerCronTrigger":
      return { scheduleReady: false };
    case "QueueConsumer":
      return { consumerAttached: false };
    default:
      return {};
  }
}

async function simulatedHostname(principal: string, uid: string): Promise<string> {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify([principal, uid])),
  );
  return `w-${Array.from(new Uint8Array(bytes).slice(0, 20), (n) => n.toString(16).padStart(2, "0")).join("")}.edge.invalid`;
}

/** Deterministic control-plane rehearsal; no outbound registry or provider IO.
 * Sharing the target map across instances preserves applied-operation evidence. */
export function createSimulatedEdgeBackend(
  options: SimulatedEdgeBackendOptions = {},
): TakoformV1FormBackend {
  const state = options.state ?? new Map<string, SimulatedEdgeTarget>();
  const retired = options.retiredUids ?? retiredByTargetMap.get(state) ?? new Set<string>();
  retiredByTargetMap.set(state, retired);
  const secrets = secretsByTargetMap.get(state) ?? new Map<string, SecretMap>();
  secretsByTargetMap.set(state, secrets);
  const kindOf = (ctx: TakoformV1ObservationContext) => {
    const kind = kindByUrl.get(ctx.resource.form);
    if (!kind) throw invalidSpec({ detail: "Unregistered Edge Form." });
    return kind;
  };
  function visible(ctx: TakoformV1ObservationContext) {
    const target = state.get(ctx.resource.uid);
    if (
      target &&
      (target.principal !== ctx.principal.principal || target.form !== ctx.resource.form)
    )
      throw temporarilyUnavailable({ detail: "Simulated target identity mismatch." });
    return target;
  }
  function selectDeployment(ctx: TakoformV1ExecutionContext, spec: JsonObject, active: boolean) {
    const workerUid = ref(ownGet(spec, "worker")).resourceUid;
    const worker = state.get(workerUid);
    if (
      worker?.form === EDGE_FORM_URLS.ModuleWorker &&
      worker.principal === ctx.principal.principal &&
      (active || worker.observed.activeDeploymentUid === ctx.resource.uid)
    ) {
      state.set(workerUid, {
        ...worker,
        observed: { activeDeploymentUid: active ? ctx.resource.uid : null, ready: active },
      });
      for (const [uid, t] of state) {
        if (
          t.principal !== worker.principal ||
          ownGet(ownGet(t.spec, "worker"), "resourceUid") !== workerUid
        )
          continue;
        if (t.form === EDGE_FORM_URLS.ActorNamespace || t.form === EDGE_FORM_URLS.DurableWorkflow)
          state.set(uid, { ...t, observed: { ...t.observed, ready: active } });
        if (
          t.form === EDGE_FORM_URLS.WorkerEndpoint ||
          t.form === EDGE_FORM_URLS.WorkerCustomDomain
        )
          state.set(uid, { ...t, observed: { ...t.observed, activeDeploymentRouteReady: active } });
      }
    }
  }
  async function apply(ctx: TakoformV1ExecutionContext): Promise<TakoformV1BackendResult> {
    const kind = kindOf(ctx);
    const { resource, operation } = ctx;
    const hostname =
      kind === "WorkerEndpoint" && operation.action !== "delete"
        ? await simulatedHostname(ctx.principal.principal, resource.uid)
        : undefined;
    const old = visible(ctx);
    if (old && old.operationId === operation.id && old.generation === operation.generation)
      return completed(old);
    if (old && old.generation >= operation.generation)
      return simFailure("dependency_conflict", "A newer or competing generation owns the target.");
    if (operation.action === "delete") {
      for (const target of state.values()) {
        if (target.principal !== ctx.principal.principal) continue;
        if (
          kind === "WorkerDeployment" &&
          attachmentHandler(target.form) &&
          ownGet(ownGet(target.spec, "worker"), "resourceUid") ===
            ownGet(ownGet(resource.spec, "worker"), "resourceUid")
        )
          return simFailure(
            "dependency_conflict",
            "A serving attachment depends on this deployment.",
          );
        if (
          getEdgeFormDefinition(target.form)
            ?.extractReferences(target.spec)
            .some((r) => r.resourceUid === resource.uid)
        )
          return simFailure("dependency_conflict", "A simulated resource references this target.");
      }
      if (kind === "WorkerDeployment" && old) selectDeployment(ctx, old.spec, false);
      retired.add(resource.uid);
      secrets.delete(resource.uid);
      state.delete(resource.uid);
      return completed(emptySnapshot);
    }
    if (retired.has(resource.uid))
      return simFailure("dependency_conflict", "The simulated target has been retired.");
    const def = getEdgeFormDefinition(resource.form);
    if (!def) throw invalidSpec({ detail: "Unregistered Edge Form." });
    if (old && operation.action === "create")
      return simFailure("dependency_conflict", "Target already exists.");
    if (old) def.validateUpdate(old.spec, resource.spec);
    if (
      !old &&
      operation.action === "update" &&
      resource.confirmed &&
      storageObservation(kind, false)
    ) {
      return simFailure("backend_unavailable", "Previously confirmed storage is absent.");
    }
    const spec = def.normalizeSpec(resource.spec);
    const workerUid = ownGet(ownGet(spec, "worker"), "resourceUid");
    const worker = typeof workerUid === "string" ? state.get(workerUid) : undefined;
    const workerReady =
      worker?.principal === ctx.principal.principal &&
      worker.form === EDGE_FORM_URLS.ModuleWorker &&
      worker.observed.ready === true;
    let nextSecrets: SecretMap | undefined;
    if (def.validatePrivateInputs) {
      const names = sensitiveNames(spec);
      const supplied = Object.keys(ctx.privateInputs).length > 0;
      if (!old) {
        def.validatePrivateInputs(spec, ctx.privateInputs);
        nextSecrets = { ...ctx.privateInputs };
      } else {
        const previous = secrets.get(resource.uid);
        if (!previous && names.length && (!supplied || kind === "WorkerVersion"))
          return simFailure("private_inputs_expired", "The staged private inputs are unavailable.");
        def.validateUpdatePrivateInputs?.(
          spec,
          previous ?? {},
          supplied ? ctx.privateInputs : undefined,
          { confirmed: resource.confirmed !== null },
        );
        nextSecrets = supplied
          ? { ...ctx.privateInputs }
          : Object.fromEntries(Object.entries(previous ?? {}).filter(([k]) => names.includes(k)));
      }
    } else
      requireSpec(
        !Object.keys(ctx.privateInputs).length,
        "This Form does not accept private inputs.",
      );
    for (const edge of def.extractReferences(spec)) {
      const target = state.get(edge.resourceUid);
      if (
        !target ||
        target.principal !== ctx.principal.principal ||
        !edge.allowedForms.includes(target.form)
      )
        return simFailure("dependency_conflict", "A simulated reference is unavailable.");
      if (
        kind === "WorkerDeployment" &&
        target.form === EDGE_FORM_URLS.WorkerVersion &&
        (ownGet(ownGet(target.spec, "worker"), "resourceUid") !== workerUid ||
          !target.observed.ready)
      )
        return simFailure(
          "dependency_conflict",
          "Selected versions must be ready and belong to the same Worker.",
        );
    }
    if (kind === "WorkerDeployment") {
      const requiredHandlers = new Set<string>();
      for (const [uid, other] of state) {
        if (
          other.principal !== ctx.principal.principal ||
          ownGet(ownGet(other.spec, "worker"), "resourceUid") !== workerUid
        )
          continue;
        if (other.form === EDGE_FORM_URLS.WorkerDeployment && uid !== resource.uid)
          return simFailure("single_active_conflict", "Another deployment owns this Worker.");
        const handler = attachmentHandler(other.form);
        if (handler) requiredHandlers.add(handler);
      }
      for (const split of array(ownGet(spec, "versions"), 1, 8)) {
        const version = state.get(ref(ownGet(split, "workerVersion")).resourceUid);
        if (
          !version ||
          [...requiredHandlers].some((handler) => !versionProvidesHandler(version.spec, handler))
        )
          return simFailure(
            "handler_mismatch",
            "A selected version cannot serve an existing attachment.",
          );
      }
    }
    // Every selected Version must support an attachment, including low-weight ones.
    const handler = attachmentHandler(resource.form);
    if (handler) {
      const deploymentId = ownGet(worker?.observed, "activeDeploymentUid");
      const deployment = typeof deploymentId === "string" ? state.get(deploymentId) : undefined;
      const selected = ownGet(deployment?.spec, "versions");
      if (
        !workerReady ||
        deployment?.form !== EDGE_FORM_URLS.WorkerDeployment ||
        deployment.principal !== ctx.principal.principal ||
        !Array.isArray(selected) ||
        !selected.length
      )
        return simFailure("dependency_conflict", "The Worker has no ready deployment.");
      for (const split of selected) {
        const version = state.get(ref(ownGet(split, "workerVersion")).resourceUid);
        if (
          !version ||
          version.form !== EDGE_FORM_URLS.WorkerVersion ||
          version.principal !== ctx.principal.principal ||
          !versionProvidesHandler(version.spec, handler)
        )
          return simFailure(
            "handler_mismatch",
            "A selected version does not support this attachment.",
          );
      }
    }
    const migrationSetUid = ownGet(ownGet(spec, "migrationSet"), "resourceUid");
    const observed = simulatedObservation(
      kind,
      spec,
      operation.generation,
      workerReady,
      typeof migrationSetUid === "string" ? state.get(migrationSetUid) : undefined,
    );
    if (kind === "ModuleWorker" && old) Object.assign(observed, old.observed);
    const domain =
      hostname ?? (kind === "WorkerCustomDomain" ? String(ownGet(spec, "hostname")) : undefined);
    const target: SimulatedEdgeTarget = {
      principal: ctx.principal.principal,
      form: resource.form,
      generation: operation.generation,
      operationId: operation.id,
      spec,
      observed,
      output: domain ? { hostname: domain, url: `https://${domain}/` } : {},
    };
    if (nextSecrets) secrets.set(resource.uid, nextSecrets);
    state.set(resource.uid, target);
    if (kind === "WorkerDeployment") selectDeployment(ctx, spec, true);
    return completed(target);
  }
  function dispatch(
    ctx: TakoformV1ExecutionContext,
    hook: SimulatedEdgeBackendOptions["onCreate"],
  ) {
    return hook ? Promise.resolve(hook(ctx, () => apply(ctx))) : apply(ctx);
  }
  return {
    create: (ctx) => dispatch(ctx, options.onCreate),
    update: (ctx) => dispatch(ctx, options.onUpdate),
    delete: (ctx) => dispatch(ctx, options.onDelete),
    async observe(ctx) {
      const read = async (): Promise<Snapshot> => {
        const target = visible(ctx);
        if (
          kindOf(ctx) === "SQLiteMigrationApplication" &&
          (!target ||
            !["database", "migrationSet"].every((key) => {
              const refUid = ownGet(ownGet(target.spec, key), "resourceUid");
              const dependency = typeof refUid === "string" ? state.get(refUid) : undefined;
              return dependency && dependency.principal === ctx.principal.principal;
            }))
        )
          throw temporarilyUnavailable({
            detail: "Cannot read the simulated migration ledger and manifest.",
          });
        if (target) return snapshot(target);
        return {
          observed: absentObservation(kindOf(ctx), ctx.resource.spec),
          output: structuredClone(ctx.resource.output),
        };
      };
      return options.onObserve ? options.onObserve(ctx, read) : read();
    },
    async reconcile(ctx) {
      const read = async (): Promise<TakoformV1BackendResult> => {
        const target = visible(ctx);
        if (ctx.operation.action === "delete" && !target) {
          retired.add(ctx.resource.uid);
          return completed(emptySnapshot);
        }
        if (
          target &&
          target.operationId === ctx.operation.id &&
          target.generation === ctx.operation.generation
        )
          return completed(target);
        return { status: "pending", effect: "unknown" };
      };
      return options.onReconcile ? options.onReconcile(ctx, read) : read();
    },
  };
}
