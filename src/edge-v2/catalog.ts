import { CUSTOM_DOMAIN_FORM } from "../core/domain-admission.ts";
import { canonical, type Document, identifier, object } from "../core/json.ts";
import type { Form, Reference, Resource, TargetFailureCode } from "../core/model.ts";
import { dependencyConflict, invalidSpec, Problem } from "../core/problem.ts";
import type { RecordState } from "../core/records.ts";
import { get, scan, type Transaction } from "../storage/transaction.ts";
import { isValidEdgeCron } from "./cron.ts";
import {
  canonicalCustomDomainHostname,
  canonicalEgressAllowlistEntry,
  validArtifactUrl,
  validContainerHealthPath,
  validContainerImage,
} from "./network.ts";

const FORM_BASE = "https://edge.forms.takoform.com/forms/";
const FORM_V2 = "/2.0.0/";
const IFACE_BASE = "https://edge.forms.takoform.com/interfaces/";
const IFACE_V2 = "/2.0.0";

// All 11 Edge Forms 2.0.0 ExactUrls (with trailing slash)
export const EDGE_V2_WORKER_FORM = `${FORM_BASE}Worker${FORM_V2}`;
export const EDGE_V2_CUSTOM_DOMAIN_FORM = CUSTOM_DOMAIN_FORM;
export const EDGE_V2_SQLITE_DATABASE_FORM = `${FORM_BASE}SQLiteDatabase${FORM_V2}`;
export const EDGE_V2_SQLITE_MIGRATION_FORM = `${FORM_BASE}SQLiteMigration${FORM_V2}`;
export const EDGE_V2_KV_NAMESPACE_FORM = `${FORM_BASE}KVNamespace${FORM_V2}`;
export const EDGE_V2_OBJECT_BUCKET_FORM = `${FORM_BASE}ObjectBucket${FORM_V2}`;
export const EDGE_V2_QUEUE_FORM = `${FORM_BASE}Queue${FORM_V2}`;
export const EDGE_V2_QUEUE_CONSUMER_FORM = `${FORM_BASE}QueueConsumer${FORM_V2}`;
export const EDGE_V2_CRON_TRIGGER_FORM = `${FORM_BASE}CronTrigger${FORM_V2}`;
export const EDGE_V2_ACTOR_NAMESPACE_FORM = `${FORM_BASE}ActorNamespace${FORM_V2}`;
export const EDGE_V2_CONTAINER_FORM = `${FORM_BASE}Container${FORM_V2}`;

export const EDGE_V2_FORM_URLS = Object.freeze([
  EDGE_V2_ACTOR_NAMESPACE_FORM,
  EDGE_V2_CONTAINER_FORM,
  EDGE_V2_CRON_TRIGGER_FORM,
  EDGE_V2_CUSTOM_DOMAIN_FORM,
  EDGE_V2_KV_NAMESPACE_FORM,
  EDGE_V2_OBJECT_BUCKET_FORM,
  EDGE_V2_QUEUE_FORM,
  EDGE_V2_QUEUE_CONSUMER_FORM,
  EDGE_V2_SQLITE_DATABASE_FORM,
  EDGE_V2_SQLITE_MIGRATION_FORM,
  EDGE_V2_WORKER_FORM,
] as const);

// All 7 Edge Interfaces 2.0.0 ExactUrls (no trailing slash)
export const EDGE_V2_HTTP_ORIGIN_INTERFACE = `${IFACE_BASE}http-origin${IFACE_V2}`;
export const EDGE_V2_SQLITE_DATABASE_INTERFACE = `${IFACE_BASE}sqlite-database${IFACE_V2}`;
export const EDGE_V2_KV_NAMESPACE_INTERFACE = `${IFACE_BASE}kv-namespace${IFACE_V2}`;
export const EDGE_V2_OBJECT_BUCKET_INTERFACE = `${IFACE_BASE}object-bucket${IFACE_V2}`;
export const EDGE_V2_MESSAGE_QUEUE_INTERFACE = `${IFACE_BASE}message-queue${IFACE_V2}`;
export const EDGE_V2_ACTOR_NAMESPACE_INTERFACE = `${IFACE_BASE}actor-namespace${IFACE_V2}`;
export const EDGE_V2_HTTP_SERVICE_INTERFACE = `${IFACE_BASE}http-service${IFACE_V2}`;

export const EDGE_V2_INTERFACE_URLS = Object.freeze([
  EDGE_V2_HTTP_ORIGIN_INTERFACE,
  EDGE_V2_SQLITE_DATABASE_INTERFACE,
  EDGE_V2_KV_NAMESPACE_INTERFACE,
  EDGE_V2_OBJECT_BUCKET_INTERFACE,
  EDGE_V2_MESSAGE_QUEUE_INTERFACE,
  EDGE_V2_ACTOR_NAMESPACE_INTERFACE,
  EDGE_V2_HTTP_SERVICE_INTERFACE,
] as const);

const DIGEST_RE = /^[0-9a-f]{64}$/;
const LOCATION_HINT_RE = /^[A-Za-z0-9_-]{1,32}$/;
const LEDGER_TABLE_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const COMPAT_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const COMPAT_FLAG_RE = /^[a-z0-9][a-z0-9_+-]{0,63}$/;
const JS_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

const RESERVED_CLASSES = new Set(
  "__proto__ arguments eval await break case catch class const continue debugger default delete do else enum export extends false finally for function if implements import in instanceof interface let new null package private protected public return static super switch this throw true try typeof var void while with yield".split(
    " ",
  ),
);

export const EDGE_V2_BASELINE_COMPATIBILITY_FLAGS = Object.freeze([
  "enable_request_signal",
  "global_fetch_strictly_public",
  "no_handle_cross_request_promise_resolution",
  "nodejs_compat",
] as const);

const DEFAULT_ALLOWED_COMPAT_FLAGS: ReadonlySet<string> = new Set(
  EDGE_V2_BASELINE_COMPATIBILITY_FLAGS,
);

const ALLOWED_CONTAINER_CPUS = new Set([0.25, 0.5, 1, 2, 4]);
const ALLOWED_HTML_HANDLING = new Set([
  "auto-trailing-slash",
  "drop-trailing-slash",
  "force-trailing-slash",
  "none",
]);
const ALLOWED_NOT_FOUND_HANDLING = new Set(["none", "single-page-application", "404-page"]);

const WORKER_BINDING_CATEGORIES = [
  { field: "sqlite", forms: [EDGE_V2_SQLITE_DATABASE_FORM] },
  { field: "kv", forms: [EDGE_V2_KV_NAMESPACE_FORM] },
  { field: "buckets", forms: [EDGE_V2_OBJECT_BUCKET_FORM] },
  { field: "queues", forms: [EDGE_V2_QUEUE_FORM] },
  { field: "actors", forms: [EDGE_V2_ACTOR_NAMESPACE_FORM] },
  { field: "actorClients", forms: [EDGE_V2_ACTOR_NAMESPACE_FORM] },
  { field: "services", forms: [EDGE_V2_WORKER_FORM, EDGE_V2_CONTAINER_FORM] },
] as const;

/** Forms that Edge Forms 2.0.0 lets a Host pause while payment is stopped. */
export const EDGE_V2_PAUSABLE_FORMS: readonly string[] = [
  EDGE_V2_WORKER_FORM,
  EDGE_V2_CONTAINER_FORM,
  EDGE_V2_QUEUE_FORM,
  EDGE_V2_QUEUE_CONSUMER_FORM,
  EDGE_V2_CRON_TRIGGER_FORM,
  EDGE_V2_CUSTOM_DOMAIN_FORM,
];

export const MAX_SECRET_VALUE_BYTES = 32_768;
export const MAX_VAR_VALUE_BYTES = 5_120;
const utf8 = new TextEncoder();

const SHARED_FAILURE_CODES: readonly TargetFailureCode[] = [
  "artifact_fetch_failed",
  "artifact_integrity_failed",
  "binding_conflict",
  "name_conflict",
  "quota_exceeded",
  "target_unavailable",
  "health_check_failed",
];

function onlyKeys(value: unknown, allowed: readonly string[]): Document {
  if (!object(value)) invalidSpec();
  const allow = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allow.has(key)) invalidSpec();
  }
  return value;
}

function rejectIfNullPresent(doc: Document, key: string): boolean {
  if (!Object.hasOwn(doc, key)) return false;
  if (doc[key] === null) invalidSpec();
  return true;
}

function expectInteger(value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    invalidSpec();
  }
  return value;
}

function expectBoolean(value: unknown): boolean {
  if (typeof value !== "boolean") invalidSpec();
  return value;
}

function expectResourceRef(value: unknown): { resourceUid: string } {
  const doc = onlyKeys(value, ["resourceUid"]);
  const uid = doc.resourceUid;
  if (!identifier(uid)) invalidSpec();
  return { resourceUid: uid };
}

function normalizeManifestRef(value: unknown): { url: string; sha256: string } {
  const doc = onlyKeys(value, ["url", "sha256"]);
  const url = doc.url;
  const sha256 = doc.sha256;
  if (
    typeof url !== "string" ||
    url.length < 1 ||
    url.length > 8192 ||
    !url.isWellFormed() ||
    !validArtifactUrl(url)
  ) {
    invalidSpec();
  }
  if (typeof sha256 !== "string" || !DIGEST_RE.test(sha256)) invalidSpec();
  return { url, sha256 };
}

function validCompatibilityDate(date: string): boolean {
  if (!COMPAT_DATE_RE.test(date)) return false;
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const day = Number(date.slice(8, 10));
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

function reservedSecretPrefix(name: string): boolean {
  return name.startsWith("TAKOFORM_") || name.startsWith("CLOUDFLARE_");
}

function validSecretName(name: string): boolean {
  return SECRET_NAME_RE.test(name) && !reservedSecretPrefix(name);
}

function sortedSecretNames(raw: unknown, max: number): string[] {
  if (!Array.isArray(raw) || raw.length > max) invalidSpec();
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !validSecretName(item) || seen.has(item)) invalidSpec();
    seen.add(item);
    out.push(item);
  }
  out.sort();
  return out;
}

export type RegistryAuthCredential =
  | { readonly kind: "basic"; readonly username: string; readonly password: string }
  | { readonly kind: "bearer"; readonly bearer: string };

export function parseRegistryAuthSecret(raw: string): RegistryAuthCredential | null {
  if (typeof raw !== "string" || !raw.isWellFormed() || raw.includes("\0")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!object(parsed)) return null;
  const keys = Object.keys(parsed).sort();
  const validToken = (v: unknown): v is string =>
    typeof v === "string" && v.length > 0 && v.isWellFormed() && !/[\0\r\n]/.test(v);
  if (keys.length === 2 && keys[0] === "password" && keys[1] === "username") {
    if (!validToken(parsed.username) || !validToken(parsed.password)) return null;
    return { kind: "basic", username: parsed.username, password: parsed.password };
  }
  if (keys.length === 1 && keys[0] === "bearer") {
    if (!validToken(parsed.bearer)) return null;
    return { kind: "bearer", bearer: parsed.bearer };
  }
  return null;
}

function verifySecretValues(
  requiredKeys: readonly string[],
  values: Readonly<Record<string, string>>,
): void {
  const suppliedKeys = Object.keys(values).sort();
  if (
    suppliedKeys.length !== requiredKeys.length ||
    suppliedKeys.some((key, index) => key !== requiredKeys[index])
  ) {
    invalidSpec();
  }
  for (const key of requiredKeys) {
    const val = values[key];
    if (
      typeof val !== "string" ||
      !val.isWellFormed() ||
      val.includes("\0") ||
      utf8.encode(val).byteLength > MAX_SECRET_VALUE_BYTES
    ) {
      invalidSpec();
    }
  }
}

function reconcilePrivateNames(
  requiredKeys: readonly string[],
  privateNames: readonly string[],
  privateInputsPresent: boolean,
): { retainedPrivateNames?: readonly string[] } {
  const sortedRequired = [...requiredKeys].sort();
  if (privateInputsPresent) {
    const sortedSupplied = [...privateNames].sort();
    if (
      sortedSupplied.length !== sortedRequired.length ||
      sortedSupplied.some((name, index) => name !== sortedRequired[index])
    ) {
      invalidSpec();
    }
    return {};
  }
  const available = new Set(privateNames);
  for (const key of sortedRequired) {
    if (!available.has(key)) invalidSpec();
  }
  return { retainedPrivateNames: sortedRequired };
}

function normalizeLocationHint(spec: Document): Document {
  onlyKeys(spec, ["locationHint"]);
  if (!rejectIfNullPresent(spec, "locationHint")) return {};
  const hint = spec.locationHint;
  if (typeof hint !== "string" || !LOCATION_HINT_RE.test(hint)) invalidSpec();
  return { locationHint: hint };
}

function assertImmutable(prior: Document | null, next: Document, fields: readonly string[]): void {
  if (!prior) return;
  for (const field of fields) {
    if (canonical(prior[field] ?? null) !== canonical(next[field] ?? null)) invalidSpec();
  }
}

export function normalizeWorkerSpec(
  spec: Document,
  allowedCompatibilityFlags: ReadonlySet<string> = DEFAULT_ALLOWED_COMPAT_FLAGS,
): {
  spec: Document;
  references: Reference[];
  requiredSecrets: string[];
} {
  onlyKeys(spec, [
    "compatibilityDate",
    "compatibilityFlags",
    "code",
    "assets",
    "vars",
    "requiredSecrets",
    "bindings",
  ]);
  const compatibilityDate = spec.compatibilityDate;
  if (typeof compatibilityDate !== "string" || !validCompatibilityDate(compatibilityDate)) {
    invalidSpec();
  }

  const compatibilityFlags: string[] = [];
  if (rejectIfNullPresent(spec, "compatibilityFlags")) {
    const rawFlags = spec.compatibilityFlags;
    if (!Array.isArray(rawFlags) || rawFlags.length > 32) invalidSpec();
    const seenFlags = new Set<string>();
    for (const item of rawFlags) {
      if (
        typeof item !== "string" ||
        !COMPAT_FLAG_RE.test(item) ||
        !allowedCompatibilityFlags.has(item) ||
        seenFlags.has(item)
      ) {
        invalidSpec();
      }
      seenFlags.add(item);
      compatibilityFlags.push(item);
    }
    compatibilityFlags.sort();
  }

  const result: Document = { compatibilityDate, compatibilityFlags };
  let hasCode = false;
  if (rejectIfNullPresent(spec, "code")) {
    const codeObj = onlyKeys(spec.code, ["manifest"]);
    result.code = { manifest: normalizeManifestRef(codeObj.manifest) };
    hasCode = true;
  }

  const envNames = new Set<string>();
  const claimName = (name: string) => {
    if (!JS_IDENT_RE.test(name) || envNames.has(name)) invalidSpec();
    envNames.add(name);
  };

  let hasAssets = false;
  if (rejectIfNullPresent(spec, "assets")) {
    const assetsObj = onlyKeys(spec.assets, [
      "manifest",
      "binding",
      "runWorkerFirst",
      "htmlHandling",
      "notFoundHandling",
    ]);
    const manifest = normalizeManifestRef(assetsObj.manifest);
    const runWorkerFirst = rejectIfNullPresent(assetsObj, "runWorkerFirst")
      ? expectBoolean(assetsObj.runWorkerFirst)
      : false;
    if (runWorkerFirst && !hasCode) invalidSpec();

    const htmlHandling = rejectIfNullPresent(assetsObj, "htmlHandling")
      ? assetsObj.htmlHandling
      : "auto-trailing-slash";
    if (typeof htmlHandling !== "string" || !ALLOWED_HTML_HANDLING.has(htmlHandling)) invalidSpec();

    const notFoundHandling = rejectIfNullPresent(assetsObj, "notFoundHandling")
      ? assetsObj.notFoundHandling
      : "none";
    if (typeof notFoundHandling !== "string" || !ALLOWED_NOT_FOUND_HANDLING.has(notFoundHandling)) {
      invalidSpec();
    }

    const normAssets: Document = {
      manifest,
      runWorkerFirst,
      htmlHandling,
      notFoundHandling,
    };
    if (rejectIfNullPresent(assetsObj, "binding")) {
      if (!hasCode || typeof assetsObj.binding !== "string") invalidSpec();
      claimName(assetsObj.binding);
      normAssets.binding = assetsObj.binding;
    }
    result.assets = normAssets;
    hasAssets = true;
  }

  if (!hasCode && !hasAssets) invalidSpec();

  const vars: Record<string, string> = {};
  if (rejectIfNullPresent(spec, "vars")) {
    if (!object(spec.vars)) invalidSpec();
    const entries = Object.entries(spec.vars);
    if (entries.length > 128) invalidSpec();
    for (const [name, rawVal] of entries) {
      claimName(name);
      if (
        typeof rawVal !== "string" ||
        !rawVal.isWellFormed() ||
        rawVal.includes("\0") ||
        utf8.encode(rawVal).byteLength > MAX_VAR_VALUE_BYTES
      ) {
        invalidSpec();
      }
      vars[name] = rawVal;
    }
  }
  result.vars = vars;

  const requiredSecrets = rejectIfNullPresent(spec, "requiredSecrets")
    ? sortedSecretNames(spec.requiredSecrets, 64)
    : [];
  for (const name of requiredSecrets) claimName(name);
  result.requiredSecrets = requiredSecrets;

  const references: Reference[] = [];
  if (rejectIfNullPresent(spec, "bindings")) {
    const allowedCategories = WORKER_BINDING_CATEGORIES.map((c) => c.field);
    const bindingsObj = onlyKeys(spec.bindings, allowedCategories);
    const normBindings: Document = {};
    for (const cat of WORKER_BINDING_CATEGORIES) {
      if (!rejectIfNullPresent(bindingsObj, cat.field)) continue;
      const catVal = bindingsObj[cat.field];
      if (!object(catVal)) invalidSpec();
      const entries = Object.entries(catVal);
      if (entries.length > 64) invalidSpec();
      if (entries.length === 0) continue;
      if (!hasCode) invalidSpec();
      const normCat: Document = {};
      for (const [bindName, rawRef] of entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
        claimName(bindName);
        const ref = expectResourceRef(rawRef);
        normCat[bindName] = ref;
        references.push({ uid: ref.resourceUid, forms: cat.forms });
      }
      normBindings[cat.field] = normCat;
    }
    if (Object.keys(normBindings).length > 0) {
      result.bindings = normBindings;
    }
  }

  return { spec: result, references, requiredSecrets };
}

export function normalizeContainerSpec(spec: Document): {
  spec: Document;
  requiredKeys: string[];
} {
  onlyKeys(spec, [
    "image",
    "exposure",
    "port",
    "cpu",
    "memoryMb",
    "diskMb",
    "healthCheck",
    "scaling",
    "shutdownGraceSeconds",
    "ephemeralInstance",
    "egress",
    "egressAllowlist",
    "env",
    "requiredSecrets",
    "registryAuthSecret",
  ]);

  const image = spec.image;
  if (typeof image !== "string" || !image.isWellFormed() || !validContainerImage(image)) {
    invalidSpec();
  }
  const exposure = spec.exposure;
  if (exposure !== "private" && exposure !== "public") invalidSpec();
  const port = expectInteger(spec.port, 1, 65535);
  const cpu = spec.cpu;
  if (typeof cpu !== "number" || !ALLOWED_CONTAINER_CPUS.has(cpu)) invalidSpec();
  const memoryMb = expectInteger(spec.memoryMb, 128, 16384);
  const diskMb = rejectIfNullPresent(spec, "diskMb")
    ? expectInteger(spec.diskMb, 256, 20480)
    : 1024;

  const hcObj = onlyKeys(spec.healthCheck, ["path", "timeoutSeconds", "startupTimeoutSeconds"]);
  const hcPath = hcObj.path;
  if (typeof hcPath !== "string" || !hcPath.isWellFormed() || !validContainerHealthPath(hcPath)) {
    invalidSpec();
  }
  const hcTimeout = rejectIfNullPresent(hcObj, "timeoutSeconds")
    ? expectInteger(hcObj.timeoutSeconds, 1, 30)
    : 5;
  const hcStartup = rejectIfNullPresent(hcObj, "startupTimeoutSeconds")
    ? expectInteger(hcObj.startupTimeoutSeconds, 5, 300)
    : 60;

  let minInstances = 0;
  let maxInstances = 1;
  if (rejectIfNullPresent(spec, "scaling")) {
    const sObj = onlyKeys(spec.scaling, ["minInstances", "maxInstances"]);
    if (rejectIfNullPresent(sObj, "minInstances")) {
      minInstances = expectInteger(sObj.minInstances, 0, 10);
    }
    if (rejectIfNullPresent(sObj, "maxInstances")) {
      maxInstances = expectInteger(sObj.maxInstances, 1, 100);
    }
  }
  if (maxInstances < minInstances) invalidSpec();

  const shutdownGraceSeconds = rejectIfNullPresent(spec, "shutdownGraceSeconds")
    ? expectInteger(spec.shutdownGraceSeconds, 5, 900)
    : 30;
  const ephemeralInstance = rejectIfNullPresent(spec, "ephemeralInstance")
    ? expectBoolean(spec.ephemeralInstance)
    : false;
  if (ephemeralInstance && minInstances !== 0) invalidSpec();

  const egress = spec.egress;
  if (egress !== "none" && egress !== "internet" && egress !== "allowlist") invalidSpec();

  let egressAllowlist: string[] | undefined;
  const hasAllowlist = rejectIfNullPresent(spec, "egressAllowlist");
  if (egress === "allowlist") {
    if (!hasAllowlist || !Array.isArray(spec.egressAllowlist)) invalidSpec();
    if (spec.egressAllowlist.length < 1 || spec.egressAllowlist.length > 64) invalidSpec();
    const seen = new Set<string>();
    const entries: string[] = [];
    for (const item of spec.egressAllowlist) {
      if (typeof item !== "string") invalidSpec();
      const canon = canonicalEgressAllowlistEntry(item);
      if (!canon || seen.has(canon)) invalidSpec();
      seen.add(canon);
      entries.push(canon);
    }
    entries.sort();
    egressAllowlist = entries;
  } else if (hasAllowlist) {
    invalidSpec();
  }

  const usedNames = new Set<string>();
  const env: Record<string, string> = {};
  if (rejectIfNullPresent(spec, "env")) {
    if (!object(spec.env)) invalidSpec();
    const entries = Object.entries(spec.env);
    if (entries.length > 128) invalidSpec();
    for (const [name, rawVal] of entries) {
      if (!JS_IDENT_RE.test(name)) invalidSpec();
      if (
        typeof rawVal !== "string" ||
        !rawVal.isWellFormed() ||
        rawVal.includes("\0") ||
        utf8.encode(rawVal).byteLength > MAX_VAR_VALUE_BYTES
      ) {
        invalidSpec();
      }
      usedNames.add(name);
      env[name] = rawVal;
    }
  }

  const requiredSecrets = rejectIfNullPresent(spec, "requiredSecrets")
    ? sortedSecretNames(spec.requiredSecrets, 64)
    : [];
  for (const name of requiredSecrets) {
    if (usedNames.has(name)) invalidSpec();
    usedNames.add(name);
  }

  const result: Document = {
    image,
    exposure,
    port,
    cpu,
    memoryMb,
    diskMb,
    healthCheck: {
      path: hcPath,
      timeoutSeconds: hcTimeout,
      startupTimeoutSeconds: hcStartup,
    },
    scaling: { minInstances, maxInstances },
    shutdownGraceSeconds,
    ephemeralInstance,
    egress,
    env,
    requiredSecrets,
  };
  if (egressAllowlist !== undefined) result.egressAllowlist = egressAllowlist;

  const requiredKeys = [...requiredSecrets];
  if (rejectIfNullPresent(spec, "registryAuthSecret")) {
    const regName = spec.registryAuthSecret;
    if (typeof regName !== "string" || !validSecretName(regName) || usedNames.has(regName)) {
      invalidSpec();
    }
    result.registryAuthSecret = regName;
    requiredKeys.push(regName);
    requiredKeys.sort();
  }

  return { spec: result, requiredKeys };
}

function ownedActorUids(spec: Document): string[] {
  const bindings = spec.bindings;
  if (!object(bindings) || !object(bindings.actors)) return [];
  const uids: string[] = [];
  for (const ref of Object.values(bindings.actors)) {
    if (object(ref) && typeof ref.resourceUid === "string") uids.push(ref.resourceUid);
  }
  return uids;
}

/** Whether another resource of this Form refers to `uid` in the given way. */
function* otherReferrer(
  uid: string,
  self: string,
  form: string,
  holds: (resource: Resource) => boolean,
): Transaction<boolean> {
  const prefix = `${uid}:`;
  let cursor: string | null = null;
  for (;;) {
    const page: Array<{ key: string; value: boolean }> = yield* scan<boolean>(
      "reference",
      prefix,
      cursor,
      100,
    );
    for (const entry of page) {
      const refUid = entry.key.slice(prefix.length);
      if (refUid === self) continue;
      const other = yield* get<RecordState>("resource", refUid);
      if (other && other.resource.form === form && holds(other.resource)) return true;
    }
    if (page.length < 100) return false;
    cursor = page.at(-1)?.key ?? null;
  }
}

/** Events are delivered to code. */
const requireCode = (worker: Resource) => {
  if (worker.spec.code === undefined) invalidSpec();
};

export interface EdgeV2CatalogOptions {
  readonly listed?: boolean;
  /** Additional Host-supported workerd compatibility flags beyond the baseline 4. */
  readonly extraCompatibilityFlags?: readonly string[];
  /** Optional custom domain allowlist/validator hook. */
  readonly customDomainForm?: Partial<Pick<Form, "admit" | "finish">>;
}

/** Returns all 11 Edge Forms 2.0.0 ready to pass to `new Host({ forms: edgeV2Forms() })`. */
export function edgeV2Forms(options: EdgeV2CatalogOptions = {}): Form[] {
  const listed = options.listed ?? true;
  const allowedCompatFlags = options.extraCompatibilityFlags?.length
    ? new Set([...EDGE_V2_BASELINE_COMPATIBILITY_FLAGS, ...options.extraCompatibilityFlags])
    : DEFAULT_ALLOWED_COMPAT_FLAGS;

  const workerForm: Form = {
    form: EDGE_V2_WORKER_FORM,
    update: true,
    privateInputs: true,
    interfaces: [EDGE_V2_HTTP_ORIGIN_INTERFACE, EDGE_V2_HTTP_SERVICE_INTERFACE],
    listed,
    failureCodes: [
      ...SHARED_FAILURE_CODES,
      "invalid_bundle",
      "actor_class_not_exported",
      "secret_missing",
    ],
    *admit(resource, action) {
      if (action === "delete") return;
      for (const actorUid of ownedActorUids(resource.spec)) {
        const owner = yield* otherReferrer(
          actorUid,
          resource.uid,
          EDGE_V2_WORKER_FORM,
          ({ phase, spec, confirmed }) =>
            phase !== "deleting" &&
            (ownedActorUids(spec).includes(actorUid) ||
              (confirmed !== null && ownedActorUids(confirmed.spec).includes(actorUid))),
        );
        if (owner) dependencyConflict();
      }
    },
    validate(spec, privateNames, _prior, privateInputsPresent = false) {
      const normalized = normalizeWorkerSpec(spec, allowedCompatFlags);
      const { retainedPrivateNames } = reconcilePrivateNames(
        normalized.requiredSecrets,
        privateNames,
        privateInputsPresent,
      );
      return {
        spec: normalized.spec,
        references: normalized.references,
        ...(retainedPrivateNames !== undefined ? { retainedPrivateNames } : {}),
      };
    },
    validatePrivateInputs(spec, values) {
      const secrets = Array.isArray(spec.requiredSecrets) ? (spec.requiredSecrets as string[]) : [];
      verifySecretValues(secrets, values);
    },
  };

  const customDomainForm: Form = {
    form: EDGE_V2_CUSTOM_DOMAIN_FORM,
    update: true,
    privateInputs: false,
    interfaces: [],
    listed,
    failureCodes: [
      ...SHARED_FAILURE_CODES,
      "domain_not_allowed",
      "target_not_public",
      "tls_issuance_failed",
    ],
    ...options.customDomainForm,
    validate(spec, _privateNames, prior) {
      onlyKeys(spec, ["hostname", "target", "tlsMinVersion"]);
      if (typeof spec.hostname !== "string") invalidSpec();
      const hostname = canonicalCustomDomainHostname(spec.hostname);
      if (!hostname) invalidSpec();
      const target = expectResourceRef(spec.target);
      const tlsMinVersion = rejectIfNullPresent(spec, "tlsMinVersion") ? spec.tlsMinVersion : "1.2";
      if (tlsMinVersion !== "1.2" && tlsMinVersion !== "1.3") invalidSpec();
      const next: Document = { hostname, target, tlsMinVersion };
      assertImmutable(prior, next, ["hostname"]);
      return {
        spec: next,
        references: [
          {
            uid: target.resourceUid,
            forms: [EDGE_V2_WORKER_FORM, EDGE_V2_CONTAINER_FORM],
            check: (resource) => {
              if (resource.form === EDGE_V2_CONTAINER_FORM && resource.spec.exposure !== "public") {
                throw new Problem(422, "target_not_public");
              }
            },
          },
        ],
      };
    },
  };

  const sqliteDatabaseForm: Form = {
    form: EDGE_V2_SQLITE_DATABASE_FORM,
    recoverFailedCreate: true,
    update: false,
    privateInputs: false,
    interfaces: [EDGE_V2_SQLITE_DATABASE_INTERFACE],
    listed,
    failureCodes: [...SHARED_FAILURE_CODES, "storage_limit_exceeded"],
    validate(spec) {
      return { spec: normalizeLocationHint(spec), references: [] };
    },
  };

  const sqliteMigrationForm: Form = {
    form: EDGE_V2_SQLITE_MIGRATION_FORM,
    update: true,
    privateInputs: false,
    interfaces: [],
    listed,
    failureCodes: [
      ...SHARED_FAILURE_CODES,
      "migration_history_mismatch",
      "migration_sql_failed",
      "migration_order_invalid",
      "unsupported_non_transactional_migration",
    ],
    validate(spec, _privateNames, prior) {
      onlyKeys(spec, ["database", "manifest", "ledgerTable"]);
      const database = expectResourceRef(spec.database);
      const manifest = normalizeManifestRef(spec.manifest);
      const ledgerTable = rejectIfNullPresent(spec, "ledgerTable")
        ? spec.ledgerTable
        : "_takoform_migrations";
      if (typeof ledgerTable !== "string" || !LEDGER_TABLE_RE.test(ledgerTable)) invalidSpec();
      const next: Document = { database, manifest, ledgerTable };
      assertImmutable(prior, next, ["database", "ledgerTable"]);
      return {
        spec: next,
        references: [
          {
            uid: database.resourceUid,
            forms: [EDGE_V2_SQLITE_DATABASE_FORM],
            busyWhenPending: true,
          },
        ],
      };
    },
  };

  const kvNamespaceForm: Form = {
    form: EDGE_V2_KV_NAMESPACE_FORM,
    recoverFailedCreate: true,
    update: false,
    privateInputs: false,
    interfaces: [EDGE_V2_KV_NAMESPACE_INTERFACE],
    listed,
    failureCodes: [...SHARED_FAILURE_CODES, "storage_limit_exceeded"],
    validate(spec) {
      onlyKeys(spec, []);
      return { spec: {}, references: [] };
    },
  };

  const objectBucketForm: Form = {
    form: EDGE_V2_OBJECT_BUCKET_FORM,
    recoverFailedCreate: true,
    update: false,
    privateInputs: false,
    interfaces: [EDGE_V2_OBJECT_BUCKET_INTERFACE],
    listed,
    failureCodes: [...SHARED_FAILURE_CODES, "storage_limit_exceeded"],
    validate(spec) {
      return { spec: normalizeLocationHint(spec), references: [] };
    },
  };

  const queueForm: Form = {
    form: EDGE_V2_QUEUE_FORM,
    recoverFailedCreate: true,
    update: true,
    privateInputs: false,
    interfaces: [EDGE_V2_MESSAGE_QUEUE_INTERFACE],
    listed,
    failureCodes: [...SHARED_FAILURE_CODES, "queue_backlog_limit_exceeded"],
    validate(spec) {
      onlyKeys(spec, ["messageRetentionSeconds"]);
      const messageRetentionSeconds = rejectIfNullPresent(spec, "messageRetentionSeconds")
        ? expectInteger(spec.messageRetentionSeconds, 60, 1_209_600)
        : 345_600;
      return { spec: { messageRetentionSeconds }, references: [] };
    },
  };

  const queueConsumerForm: Form = {
    form: EDGE_V2_QUEUE_CONSUMER_FORM,
    update: true,
    privateInputs: false,
    interfaces: [],
    listed,
    failureCodes: [...SHARED_FAILURE_CODES, "worker_missing_queue_handler"],
    *admit(resource, action) {
      if (action === "delete") return;
      const uidOf = (spec: Document) => (spec.queue as { resourceUid: string }).resourceUid;
      const queueUid = uidOf(resource.spec);
      // A create that failed for certain attached nothing. One that is being
      // deleted still holds the Queue.
      const attached = yield* otherReferrer(
        queueUid,
        resource.uid,
        EDGE_V2_QUEUE_CONSUMER_FORM,
        ({ phase, spec, confirmed }) =>
          uidOf(spec) === queueUid && !(phase === "error" && confirmed === null),
      );
      if (attached) dependencyConflict();
    },
    validate(spec, _privateNames, prior) {
      onlyKeys(spec, [
        "queue",
        "worker",
        "deadLetterQueue",
        "maxBatchSize",
        "maxBatchTimeoutSeconds",
        "maxRetries",
        "retryDelaySeconds",
        "maxConcurrency",
      ]);
      const queue = expectResourceRef(spec.queue);
      const worker = expectResourceRef(spec.worker);
      const next: Document = { queue, worker };
      const references: Reference[] = [
        { uid: queue.resourceUid, forms: [EDGE_V2_QUEUE_FORM] },
        { uid: worker.resourceUid, forms: [EDGE_V2_WORKER_FORM], check: requireCode },
      ];
      if (rejectIfNullPresent(spec, "deadLetterQueue")) {
        const dlq = expectResourceRef(spec.deadLetterQueue);
        if (dlq.resourceUid === queue.resourceUid) invalidSpec();
        next.deadLetterQueue = dlq;
        references.push({ uid: dlq.resourceUid, forms: [EDGE_V2_QUEUE_FORM] });
      }
      next.maxBatchSize = rejectIfNullPresent(spec, "maxBatchSize")
        ? expectInteger(spec.maxBatchSize, 1, 100)
        : 10;
      next.maxBatchTimeoutSeconds = rejectIfNullPresent(spec, "maxBatchTimeoutSeconds")
        ? expectInteger(spec.maxBatchTimeoutSeconds, 0, 60)
        : 5;
      next.maxRetries = rejectIfNullPresent(spec, "maxRetries")
        ? expectInteger(spec.maxRetries, 0, 100)
        : 3;
      next.retryDelaySeconds = rejectIfNullPresent(spec, "retryDelaySeconds")
        ? expectInteger(spec.retryDelaySeconds, 0, 43_200)
        : 0;
      if (rejectIfNullPresent(spec, "maxConcurrency")) {
        next.maxConcurrency = expectInteger(spec.maxConcurrency, 1, 100);
      }
      assertImmutable(prior, next, ["queue", "worker"]);
      return { spec: next, references };
    },
  };

  const cronTriggerForm: Form = {
    form: EDGE_V2_CRON_TRIGGER_FORM,
    update: true,
    privateInputs: false,
    interfaces: [],
    listed,
    failureCodes: [
      ...SHARED_FAILURE_CODES,
      "invalid_cron_expression",
      "unsupported_cron_schedule",
      "worker_missing_scheduled_handler",
    ],
    validate(spec, _privateNames, prior) {
      onlyKeys(spec, ["worker", "cron"]);
      const worker = expectResourceRef(spec.worker);
      const cron = spec.cron;
      if (typeof cron !== "string" || !isValidEdgeCron(cron)) invalidSpec();
      const next: Document = { worker, cron };
      assertImmutable(prior, next, ["worker"]);
      return {
        spec: next,
        references: [{ uid: worker.resourceUid, forms: [EDGE_V2_WORKER_FORM], check: requireCode }],
      };
    },
  };

  const actorNamespaceForm: Form = {
    form: EDGE_V2_ACTOR_NAMESPACE_FORM,
    update: false,
    privateInputs: false,
    interfaces: [EDGE_V2_ACTOR_NAMESPACE_INTERFACE],
    listed,
    failureCodes: [...SHARED_FAILURE_CODES, "storage_limit_exceeded"],
    validate(spec) {
      onlyKeys(spec, ["className"]);
      const className = spec.className;
      if (
        typeof className !== "string" ||
        !JS_IDENT_RE.test(className) ||
        RESERVED_CLASSES.has(className)
      ) {
        invalidSpec();
      }
      return { spec: { className }, references: [] };
    },
  };

  const containerForm: Form = {
    form: EDGE_V2_CONTAINER_FORM,
    update: true,
    privateInputs: true,
    interfaces: [EDGE_V2_HTTP_ORIGIN_INTERFACE, EDGE_V2_HTTP_SERVICE_INTERFACE],
    listed,
    failureCodes: [
      ...SHARED_FAILURE_CODES,
      "image_pull_failed",
      "container_startup_failed",
      "unsupported_egress_mode",
      "unsupported_instance_shape",
      "unsupported_ephemeral_instance",
      "secret_missing",
    ],
    validate(spec, privateNames, prior, privateInputsPresent = false) {
      const normalized = normalizeContainerSpec(spec);
      assertImmutable(prior, normalized.spec, ["exposure"]);
      const { retainedPrivateNames } = reconcilePrivateNames(
        normalized.requiredKeys,
        privateNames,
        privateInputsPresent,
      );
      return {
        spec: normalized.spec,
        references: [],
        ...(retainedPrivateNames !== undefined ? { retainedPrivateNames } : {}),
      };
    },
    validatePrivateInputs(spec, values) {
      const keys = Array.isArray(spec.requiredSecrets)
        ? [...(spec.requiredSecrets as string[])]
        : [];
      const regName = typeof spec.registryAuthSecret === "string" ? spec.registryAuthSecret : null;
      if (regName !== null) {
        keys.push(regName);
        keys.sort();
      }
      verifySecretValues(keys, values);
      if (regName !== null && !parseRegistryAuthSecret(values[regName] ?? "")) {
        invalidSpec();
      }
    },
  };

  return [
    actorNamespaceForm,
    containerForm,
    cronTriggerForm,
    customDomainForm,
    kvNamespaceForm,
    objectBucketForm,
    queueForm,
    queueConsumerForm,
    sqliteDatabaseForm,
    sqliteMigrationForm,
    workerForm,
  ];
}
