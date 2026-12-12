import { canonical, identifier, object, type Document } from "../core/json.ts";
import { invalidSpec } from "../core/problem.ts";
import type { Form, Reference, Resource } from "../core/model.ts";

export const MODULE_WORKER_FORM = "https://edge.forms.takoform.com/forms/ModuleWorker/1.0.0/";
export const STATIC_ASSET_BUNDLE_FORM =
  "https://edge.forms.takoform.com/forms/StaticAssetBundle/1.0.0/";
export const WORKER_VERSION_FORM = "https://edge.forms.takoform.com/forms/WorkerVersion/1.0.0/";
export const WORKER_DEPLOYMENT_FORM =
  "https://edge.forms.takoform.com/forms/WorkerDeployment/1.0.0/";
export const WORKER_ENDPOINT_FORM = "https://edge.forms.takoform.com/forms/WorkerEndpoint/1.0.0/";

export type StaticAssetFile = { path: string; url: string; sha256: string; mediaType: string };
export type StaticAssetManifest = { files: StaticAssetFile[] };

const bindingFields = [
  "kvBindings",
  "sqliteBindings",
  "bucketBindings",
  "queueProducerBindings",
  "serviceBindings",
  "actorBindings",
  "workflowBindings",
  "containerBindings",
] as const;
const workerVersionFields = [
  "worker",
  "bundle",
  "handlers",
  "vars",
  "requiredSensitiveVars",
  ...bindingFields,
  "assets",
] as const;
const digestPattern = /^[a-f0-9]{64}$/;

function exactKeys(
  value: Document,
  keys: readonly string[],
  required: readonly string[] = [],
): boolean {
  const allowed = new Set(keys);
  return (
    Object.keys(value).every((key) => allowed.has(key)) &&
    required.every((key) => Object.hasOwn(value, key))
  );
}

function closedObject(
  value: unknown,
  keys: readonly string[],
  required: readonly string[] = [],
): value is Document {
  return object(value) && exactKeys(value, keys, required);
}

function validReference(value: unknown): value is { resourceUid: string } {
  return closedObject(value, ["resourceUid"], ["resourceUid"]) && identifier(value.resourceUid);
}

function validHttpsArtifactUrl(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length > 8192 ||
    !Array.from(value).every((char) => char.charCodeAt(0) <= 0x7f) ||
    !value.startsWith("https://") ||
    value.includes("\\")
  )
    return false;
  if (value.includes("?") || value.includes("#")) return false;
  const authority = /^https:\/\/([^/]+)/.exec(value)?.[1];
  if (!authority || authority.includes("@")) return false;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return (
    parsed.protocol === "https:" &&
    parsed.username === "" &&
    parsed.password === "" &&
    parsed.search === "" &&
    parsed.hash === ""
  );
}

export function validateArtifact(value: unknown): Document {
  if (
    !closedObject(value, ["url", "sha256"], ["url", "sha256"]) ||
    !validHttpsArtifactUrl(value.url) ||
    typeof value.sha256 !== "string" ||
    !digestPattern.test(value.sha256)
  )
    return invalidSpec();
  return { url: value.url, sha256: value.sha256 };
}

function validateStaticBundleSpec(
  spec: Document,
  _privateNames: readonly string[],
  prior: Document | null,
): { spec: Document; references: Reference[] } {
  if (!closedObject(spec, ["artifact"])) return invalidSpec();
  const normalized = { artifact: validateArtifact(spec.artifact) };
  if (prior && canonical(normalized) !== canonical(prior)) return invalidSpec();
  return { spec: normalized, references: [] };
}

export function validPath(path: string): boolean {
  if (
    path.length === 0 ||
    new TextEncoder().encode(path).length > 1024 ||
    path.startsWith("/") ||
    path.endsWith("/")
  )
    return false;
  for (let index = 0; index < path.length; index += 1) {
    const unit = path.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = path.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
  }
  if (path.includes("\\") || path.includes("?") || path.includes("#")) return false;
  for (let index = 0; index < path.length; index += 1) {
    const code = path.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function validMediaType(value: string): boolean {
  const token = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
  const parts = value.split("/");
  return (
    value.length <= 255 &&
    parts.length === 2 &&
    token.test(parts[0] ?? "") &&
    token.test(parts[1] ?? "")
  );
}

function skipWhitespace(source: string, start: number): number {
  let index = start;
  while (index < source.length && " \t\n\r".includes(source[index] ?? "")) index += 1;
  return index;
}

function isJsonDelimiter(char: string | undefined): boolean {
  return char === undefined || " \t\n\r,]}".includes(char);
}

function scanString(source: string, start: number): { end: number; value: string } {
  let index = start + 1;
  while (index < source.length) {
    const char = source[index];
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === '"') {
      const raw = source.slice(start, index + 1);
      try {
        return { end: index + 1, value: JSON.parse(raw) as string };
      } catch {
        return invalidSpec();
      }
    }
    index += 1;
  }
  return invalidSpec();
}

function scanJsonValue(source: string, start: number): number {
  let index = skipWhitespace(source, start);
  const char = source[index];
  if (char === '"') return scanString(source, index).end;
  if (char === "{") {
    index = skipWhitespace(source, index + 1);
    const keys = new Set<string>();
    if (source[index] === "}") return index + 1;
    while (index < source.length) {
      if (source[index] !== '"') return invalidSpec();
      const key = scanString(source, index);
      if (keys.has(key.value)) return invalidSpec();
      keys.add(key.value);
      index = skipWhitespace(source, key.end);
      if (source[index] !== ":") return invalidSpec();
      index = skipWhitespace(source, scanJsonValue(source, index + 1));
      if (source[index] === "}") return index + 1;
      if (source[index] !== ",") return invalidSpec();
      index = skipWhitespace(source, index + 1);
    }
    return invalidSpec();
  }
  if (char === "[") {
    index = skipWhitespace(source, index + 1);
    if (source[index] === "]") return index + 1;
    while (index < source.length) {
      index = skipWhitespace(source, scanJsonValue(source, index));
      if (source[index] === "]") return index + 1;
      if (source[index] !== ",") return invalidSpec();
      index = skipWhitespace(source, index + 1);
    }
    return invalidSpec();
  }
  while (index < source.length && !isJsonDelimiter(source[index])) index += 1;
  if (index === start) return invalidSpec();
  return index;
}

/** Decode a bounded manifest without a BOM, invalid UTF-8, or duplicate JSON keys. */
export function parseStrictManifestJson(input: Uint8Array): unknown {
  if (input.byteLength > 1_048_576) return invalidSpec();
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(input);
  } catch {
    return invalidSpec();
  }
  if (source.startsWith("\uFEFF")) return invalidSpec();
  let parsed: unknown;
  try {
    parsed = JSON.parse(source) as unknown;
  } catch {
    return invalidSpec();
  }
  if (skipWhitespace(source, scanJsonValue(source, 0)) !== source.length) return invalidSpec();
  return parsed;
}

/** Parse a manifest as a clean-room document; this performs no network or file access. */
export function parseStaticAssetManifest(input: Uint8Array | string): StaticAssetManifest {
  let source: string;
  let byteLength: number;
  if (typeof input === "string") {
    source = input;
    byteLength = new TextEncoder().encode(input).byteLength;
  } else {
    byteLength = input.byteLength;
    try {
      source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(input);
    } catch {
      return invalidSpec();
    }
  }
  if (byteLength > 1_048_576 || source.startsWith("\uFEFF")) return invalidSpec();
  let parsed: unknown;
  try {
    parsed = JSON.parse(source) as unknown;
  } catch {
    return invalidSpec();
  }
  const afterScan = skipWhitespace(source, scanJsonValue(source, 0));
  if (
    afterScan !== source.length ||
    !closedObject(parsed, ["files"], ["files"]) ||
    !Array.isArray(parsed.files) ||
    parsed.files.length < 1 ||
    parsed.files.length > 512
  )
    return invalidSpec();

  const seen = new Set<string>();
  const files: StaticAssetFile[] = [];
  for (const item of parsed.files) {
    if (
      !closedObject(
        item,
        ["path", "url", "sha256", "mediaType"],
        ["path", "url", "sha256", "mediaType"],
      ) ||
      typeof item.path !== "string" ||
      !validPath(item.path) ||
      seen.has(item.path) ||
      !validHttpsArtifactUrl(item.url) ||
      typeof item.sha256 !== "string" ||
      !digestPattern.test(item.sha256) ||
      typeof item.mediaType !== "string" ||
      !validMediaType(item.mediaType)
    )
      return invalidSpec();
    seen.add(item.path);
    files.push({ path: item.path, url: item.url, sha256: item.sha256, mediaType: item.mediaType });
  }
  return { files };
}

export function staticBundleReady(resource: Resource, needIndex: boolean): boolean {
  if (
    resource.phase !== "idle" ||
    !resource.confirmed ||
    resource.confirmed.generation !== resource.generation ||
    !object(resource.spec) ||
    !object(resource.confirmed.spec)
  )
    return false;
  try {
    if (canonical(resource.spec) !== canonical(resource.confirmed.spec)) return false;
  } catch {
    return false;
  }
  return validBundleMetadata(resource.spec, resource.observed, needIndex);
}

/** A trusted storage resolver must still match the exact immutable declaration. */
export function validBundleMetadata(
  spec: Document,
  observed: unknown,
  needIndex: boolean,
): boolean {
  if (
    !closedObject(
      observed,
      ["manifestSha256", "fileCount", "totalBytes", "files"],
      ["manifestSha256", "fileCount", "totalBytes", "files"],
    ) ||
    typeof observed.manifestSha256 !== "string" ||
    !digestPattern.test(observed.manifestSha256) ||
    !Number.isInteger(observed.fileCount) ||
    (observed.fileCount as number) < 1 ||
    (observed.fileCount as number) > 512 ||
    !Number.isInteger(observed.totalBytes) ||
    (observed.totalBytes as number) < 0 ||
    (observed.totalBytes as number) > 134_217_728 ||
    !Array.isArray(observed.files) ||
    observed.fileCount !== observed.files.length
  )
    return false;
  try {
    if (
      !closedObject(spec.artifact, ["url", "sha256"], ["url", "sha256"]) ||
      observed.manifestSha256 !== spec.artifact.sha256 ||
      canonical(validateArtifact(spec.artifact)) !== canonical(spec.artifact)
    )
      return false;
  } catch {
    return false;
  }
  let total = 0;
  let hasIndex = false;
  const seenPaths = new Set<string>();
  for (const item of observed.files) {
    if (
      !closedObject(
        item,
        ["path", "sha256", "mediaType", "byteSize"],
        ["path", "sha256", "mediaType", "byteSize"],
      ) ||
      typeof item.path !== "string" ||
      !validPath(item.path) ||
      seenPaths.has(item.path) ||
      typeof item.sha256 !== "string" ||
      !digestPattern.test(item.sha256) ||
      typeof item.mediaType !== "string" ||
      !validMediaType(item.mediaType) ||
      !Number.isInteger(item.byteSize) ||
      (item.byteSize as number) < 0 ||
      (item.byteSize as number) > 16_777_216
    )
      return false;
    seenPaths.add(item.path);
    total += item.byteSize as number;
    if (item.path === "index.html") hasIndex = true;
  }
  return total === observed.totalBytes && total <= 134_217_728 && (!needIndex || hasIndex);
}

function normalizedVersionSpec(spec: Document): Document {
  const normalized: Document = {
    worker: spec.worker,
    handlers: spec.handlers,
    vars: spec.vars ?? {},
    requiredSensitiveVars: spec.requiredSensitiveVars ?? [],
  };
  for (const field of bindingFields) normalized[field] = spec[field] ?? [];
  if (Object.hasOwn(spec, "bundle")) normalized.bundle = spec.bundle;
  if (Object.hasOwn(spec, "assets")) normalized.assets = spec.assets;
  return normalized;
}

function validateStaticWorkerVersion(
  spec: Document,
  _privateNames: readonly string[],
  prior: Document | null,
): { spec: Document; references: Reference[] } {
  if (!closedObject(spec, workerVersionFields) || !validReference(spec.worker))
    return invalidSpec();
  if (Object.hasOwn(spec, "bundle")) return invalidSpec();
  if (!Array.isArray(spec.handlers) || spec.handlers.length !== 0) return invalidSpec();
  if (spec.vars !== undefined && (!object(spec.vars) || Object.keys(spec.vars).length !== 0))
    return invalidSpec();
  if (
    spec.requiredSensitiveVars !== undefined &&
    (!Array.isArray(spec.requiredSensitiveVars) || spec.requiredSensitiveVars.length !== 0)
  )
    return invalidSpec();
  for (const field of bindingFields) {
    if (spec[field] !== undefined && (!Array.isArray(spec[field]) || spec[field].length !== 0))
      return invalidSpec();
  }
  if (
    !closedObject(
      spec.assets,
      ["bundle", "runWorkerFirst", "notFoundHandling"],
      ["bundle", "runWorkerFirst", "notFoundHandling"],
    ) ||
    !validReference(spec.assets.bundle) ||
    spec.assets.runWorkerFirst !== false ||
    (spec.assets.notFoundHandling !== "none" &&
      spec.assets.notFoundHandling !== "single_page_application")
  )
    return invalidSpec();

  const normalized = normalizedVersionSpec(spec);
  if (prior) {
    const previous =
      closedObject(prior, workerVersionFields) &&
      validReference(prior.worker) &&
      Array.isArray(prior.handlers) &&
      closedObject(prior.assets, ["bundle", "runWorkerFirst", "notFoundHandling"])
        ? normalizedVersionSpec(prior)
        : null;
    if (!previous || canonical(normalized) !== canonical(previous)) return invalidSpec();
  }
  const needsIndex = spec.assets.notFoundHandling === "single_page_application";
  const references: Reference[] = [
    { uid: spec.worker.resourceUid, forms: [MODULE_WORKER_FORM] },
    {
      uid: spec.assets.bundle.resourceUid,
      forms: [STATIC_ASSET_BUNDLE_FORM],
      ready: (resource) => staticBundleReady(resource, needsIndex),
    },
  ];
  return { spec: normalized, references };
}

function moduleWorkerReady(resource: Resource): boolean {
  const observed = resource.observed;
  if (
    resource.phase !== "idle" ||
    !resource.confirmed ||
    resource.confirmed.generation !== resource.generation ||
    !closedObject(resource.spec, []) ||
    !closedObject(resource.confirmed.spec, []) ||
    !closedObject(observed, ["activeDeploymentUid", "ready"], ["activeDeploymentUid", "ready"])
  )
    return false;
  if (typeof observed.ready !== "boolean") return false;
  if (observed.activeDeploymentUid === null) return observed.ready === false;
  return identifier(observed.activeDeploymentUid) && observed.ready === true;
}

function workerVersionReady(resource: Resource, workerUid: string): boolean {
  if (
    resource.phase !== "idle" ||
    !resource.confirmed ||
    !object(resource.spec) ||
    !validReference(resource.spec.worker) ||
    resource.spec.worker.resourceUid !== workerUid
  )
    return false;
  if (
    !closedObject(
      resource.observed,
      ["ready", "resolvedBindings"],
      ["ready", "resolvedBindings"],
    ) ||
    resource.observed.ready !== true ||
    resource.observed.resolvedBindings !== true
  )
    return false;
  try {
    if (
      canonical(validateStaticWorkerVersion(resource.spec, [], null).spec) !==
      canonical(resource.spec)
    )
      return false;
  } catch {
    return false;
  }
  return true;
}

function validateWorkerDeployment(
  spec: Document,
  _privateNames: readonly string[],
  prior: Document | null,
): { spec: Document; references: Reference[] } {
  if (
    !closedObject(spec, ["worker", "versions"], ["worker", "versions"]) ||
    !validReference(spec.worker) ||
    !Array.isArray(spec.versions) ||
    spec.versions.length < 1 ||
    spec.versions.length > 8
  )
    return invalidSpec();
  if (
    prior &&
    (!object(prior) ||
      !validReference(prior.worker) ||
      prior.worker.resourceUid !== spec.worker.resourceUid)
  )
    return invalidSpec();
  const seen = new Set<string>();
  let totalWeight = 0;
  const versions: Array<{ workerVersion: { resourceUid: string }; weight: number }> = [];
  for (const value of spec.versions) {
    if (
      !closedObject(value, ["workerVersion", "weight"], ["workerVersion", "weight"]) ||
      !validReference(value.workerVersion) ||
      !Number.isInteger(value.weight) ||
      (value.weight as number) < 1 ||
      (value.weight as number) > 10000 ||
      seen.has(value.workerVersion.resourceUid)
    )
      return invalidSpec();
    seen.add(value.workerVersion.resourceUid);
    totalWeight += value.weight as number;
    versions.push({
      workerVersion: { resourceUid: value.workerVersion.resourceUid },
      weight: value.weight as number,
    });
  }
  if (totalWeight !== 10000) return invalidSpec();
  versions.sort((a, b) =>
    a.workerVersion.resourceUid < b.workerVersion.resourceUid
      ? -1
      : a.workerVersion.resourceUid > b.workerVersion.resourceUid
        ? 1
        : 0,
  );
  const workerUid = spec.worker.resourceUid;
  const normalized = { worker: { resourceUid: workerUid }, versions };
  const references: Reference[] = [
    { uid: workerUid, forms: [MODULE_WORKER_FORM] },
    ...versions.map((version) => ({
      uid: version.workerVersion.resourceUid,
      forms: [WORKER_VERSION_FORM],
      ready: (resource: Resource) => workerVersionReady(resource, workerUid),
    })),
  ];
  return { spec: normalized, references };
}

function endpointWorkerReady(resource: Resource): boolean {
  return (
    moduleWorkerReady(resource) &&
    object(resource.observed) &&
    resource.observed.activeDeploymentUid !== null &&
    resource.observed.ready === true
  );
}

function validateWorkerEndpoint(
  spec: Document,
  _privateNames: readonly string[],
  prior: Document | null,
): { spec: Document; references: Reference[] } {
  if (!closedObject(spec, ["worker"], ["worker"]) || !validReference(spec.worker))
    return invalidSpec();
  if (
    prior &&
    (!object(prior) ||
      !validReference(prior.worker) ||
      prior.worker.resourceUid !== spec.worker.resourceUid)
  )
    return invalidSpec();
  return {
    spec: { worker: { resourceUid: spec.worker.resourceUid } },
    references: [
      { uid: spec.worker.resourceUid, forms: [MODULE_WORKER_FORM], ready: endpointWorkerReady },
    ],
  };
}

function validateModuleWorker(spec: Document): { spec: Document; references: Reference[] } {
  if (Object.keys(spec).length !== 0) return invalidSpec();
  return { spec: {}, references: [] };
}

/** Static-only Forms. They remain hidden from discovery until their lifecycle drivers conform. */
export const staticForms: Form[] = [
  {
    form: MODULE_WORKER_FORM,
    update: true,
    privateInputs: false,
    interfaces: [],
    listed: false,
    validate: validateModuleWorker,
  },
  {
    form: STATIC_ASSET_BUNDLE_FORM,
    update: true,
    privateInputs: false,
    interfaces: [],
    listed: false,
    validate: validateStaticBundleSpec,
  },
  {
    form: WORKER_VERSION_FORM,
    update: true,
    privateInputs: false,
    interfaces: [],
    listed: false,
    validate: validateStaticWorkerVersion,
  },
  {
    form: WORKER_DEPLOYMENT_FORM,
    update: true,
    privateInputs: false,
    interfaces: [],
    listed: false,
    validate: validateWorkerDeployment,
  },
  {
    form: WORKER_ENDPOINT_FORM,
    update: true,
    privateInputs: false,
    interfaces: [],
    listed: false,
    validate: validateWorkerEndpoint,
  },
];
