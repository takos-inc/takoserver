import { isValidArtifactPath } from "../artifact-path.ts";
import type { JsonObject, JsonValue } from "../ports.ts";
import {
  isReservedWorkerBundleModulePath,
  WORKER_BUNDLE_MEDIA_TYPES,
} from "../takoform-v2/forms/worker-bundle.ts";
import { EDGE_FORM_URLS as forms } from "./edge-catalog.ts";
import { isEdgeCron } from "./edge-cron.ts";
import { temporarilyUnavailable } from "./problem.ts";
import type { Operation, Resource } from "./types.ts";
import { isIdentifier, isPlainObject, isTimestamp, ownGet } from "./validation.ts";

type Snapshot = { observed: JsonObject; output: JsonObject };
type SnapshotResource = Pick<Resource, "form" | "spec" | "confirmed" | "output">;
type SnapshotAction = Operation["action"] | "observe";
type Field = (value: unknown) => boolean;
type Fields = Readonly<Record<string, Field>>;

function closed(value: unknown, required: Fields = {}, optional: Fields = {}): boolean {
  if (!isPlainObject(value) || !Object.keys(required).every((key) => Object.hasOwn(value, key))) {
    return false;
  }
  return Reflect.ownKeys(value).every((key) => {
    if (typeof key !== "string") return false;
    const check = ownGet(required, key) ?? ownGet(optional, key);
    const field = Object.getOwnPropertyDescriptor(value, key);
    return (
      typeof check === "function" &&
      field?.enumerable === true &&
      "value" in field &&
      check(field.value)
    );
  });
}

const bool: Field = (value) => typeof value === "boolean";
const integer =
  (min: number, max = Number.MAX_SAFE_INTEGER) =>
  (value: unknown) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const count = integer(0);
const equal = (expected: JsonValue) => (value: unknown) => value === expected;
const digest: Field = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const path: Field = (value) =>
  typeof value === "string" && !/[\uD800-\uDFFF]/u.test(value) && isValidArtifactPath(value);
const entryFields = { path, sha256: digest };
const readiness = { tlsReady: bool, activeDeploymentRouteReady: bool };
const moduleType = "application/javascript+module";
const edgeFormUrls: ReadonlySet<string> = new Set(Object.values(forms));
const mediaTypes: ReadonlySet<string> = new Set(WORKER_BUNDLE_MEDIA_TYPES);

function rows(value: unknown, min: number, max: number, fields: Fields): value is JsonObject[] {
  if (
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    value.length < min ||
    value.length > max
  )
    return false;
  for (let i = 0; i < value.length; i++) {
    const item = Object.getOwnPropertyDescriptor(value, i);
    if (!item?.enumerable || !("value" in item) || !closed(item.value, fields)) return false;
  }
  return Reflect.ownKeys(value).length === value.length + 1;
}

function artifact(form: string, spec: JsonObject, o: JsonObject): boolean {
  const isWorker = form === forms.WorkerBundle;
  const mediaType: Field = (value) => {
    if (typeof value !== "string") return false;
    if (isWorker) return mediaTypes.has(value);
    if (form === forms.SQLiteMigrationSet) return value === "application/sql";
    return (
      value.length <= 255 &&
      /^[!#$%&'*+.^_`|~0-9A-Za-z-]+\/[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(value)
    );
  };
  const filePath: Field = isWorker
    ? (value) => path(value) && !isReservedWorkerBundleModulePath(value as string)
    : path;
  const fileFields = {
    path: filePath,
    sha256: digest,
    mediaType,
    byteSize: integer(0, 16_777_216),
  };
  return (
    closed(o, {
      manifestSha256: digest,
      fileCount: integer(1, 512),
      totalBytes: integer(0, 134_217_728),
      files: (v) => rows(v, 1, 512, fileFields),
      ...(isWorker ? { entrypoint: filePath } : {}),
    }) &&
    o.manifestSha256 === ownGet(spec.artifact, "sha256") &&
    Array.isArray(o.files) &&
    o.fileCount === o.files.length &&
    new Set(o.files.map((f) => f.path)).size === o.fileCount &&
    o.totalBytes === o.files.reduce((n, f) => n + f.byteSize, 0) &&
    (!isWorker || o.files.some((f) => f.path === o.entrypoint && f.mediaType === moduleType))
  );
}

function migration(spec: JsonObject, o: JsonObject): boolean {
  if (
    !closed(o, {
      databaseUid: isIdentifier,
      migrationSetUid: isIdentifier,
      ready: bool,
      appliedEntries: (v) => rows(v, 0, 512, entryFields),
      targetEntries: (v) => rows(v, 1, 512, entryFields),
    }) ||
    !Array.isArray(o.appliedEntries) ||
    !Array.isArray(o.targetEntries)
  )
    return false;
  const applied = o.appliedEntries,
    target = o.targetEntries;
  return (
    o.databaseUid === ownGet(spec.database, "resourceUid") &&
    o.migrationSetUid === ownGet(spec.migrationSet, "resourceUid") &&
    new Set(target.map((e) => e.path)).size === target.length &&
    (!o.ready ||
      (applied.length === target.length &&
        applied.every((e, i) => e.path === target[i].path && e.sha256 === target[i].sha256)))
  );
}

const hostLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const dnsRecordLabel = /^(?:[a-z0-9]|[a-z0-9_][a-z0-9_-]{0,61}[a-z0-9])$/u;
function fqdn(value: unknown, label = hostLabel): value is string {
  return (
    typeof value === "string" &&
    value.length <= 253 &&
    value.includes(".") &&
    value.split(".").every((part) => label.test(part))
  );
}

function endpointHost(value: unknown): boolean {
  if (!fqdn(value)) return false;
  const labels = value.split(".");
  const last = labels[labels.length - 1];
  if (!last || /^(?:[0-9]+|0x[0-9a-f]+)$/iu.test(last)) return false;
  try {
    const host = new URL(`https://${value}/`).hostname;
    return host === value && !/^\d+\.\d+\.\d+\.\d+$/u.test(host);
  } catch {
    return false;
  }
}

function dnsText(value: unknown): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return false;
  const scalars = Array.from(value);
  return (
    scalars.length <= 1024 &&
    scalars.every((c) => c >= " " && c !== "\u007f" && !/[\uD800-\uDFFF]/u.test(c))
  );
}

function dnsRecords(value: unknown): boolean {
  if (
    !rows(value, 1, 16, {
      type: (v) => v === "TXT" || v === "CNAME",
      name: (v) => fqdn(v, dnsRecordLabel),
      value: dnsText,
    })
  )
    return false;
  let previous: Uint8Array | undefined;
  for (const r of value) {
    if (r.type === "CNAME" && !fqdn(r.value, dnsRecordLabel)) return false;
    // UTF-8 byte order is Unicode scalar order. The tuple fields cannot contain NUL.
    const key = new TextEncoder().encode([r.type, r.name, r.value].join("\0"));
    if (previous) {
      let i = 0;
      while (i < previous.length && i < key.length && previous[i] === key[i]) i++;
      if ((previous[i] ?? -1) >= (key[i] ?? -1)) return false;
    }
    previous = key;
  }
  return true;
}

function observed(resource: SnapshotResource, o: JsonObject, action: SnapshotAction): boolean {
  const { form, spec } = resource;
  if (
    action === "observe" &&
    closed(o) &&
    (resource.confirmed === null ||
      form === forms.WorkerBundle ||
      form === forms.StaticAssetBundle ||
      form === forms.SQLiteMigrationSet)
  )
    return true;
  switch (form) {
    case forms.ModuleWorker:
      return (
        closed(o, { activeDeploymentUid: (v) => v === null || isIdentifier(v), ready: bool }) &&
        (!o.ready || o.activeDeploymentUid !== null)
      );
    case forms.WorkerVersion:
      return (
        closed(o, {
          ready: bool,
          resolvedBindings: bool,
          ...(Object.hasOwn(spec, "bundle") ? { bundleVerified: bool } : {}),
        }) &&
        (o.resolvedBindings === true ||
          Object.entries(spec).some(
            ([key, v]) => key.endsWith("Bindings") && Array.isArray(v) && v.length > 0,
          )) &&
        (!o.ready || (o.resolvedBindings === true && o.bundleVerified !== false))
      );
    case forms.WorkerDeployment: {
      if (
        !closed(o, {
          ready: bool,
          active: bool,
          selectedVersions: (v) =>
            rows(v, 0, 8, { resourceUid: isIdentifier, weight: integer(1, 10000) }),
        }) ||
        !Array.isArray(o.selectedVersions)
      )
        return false;
      const versions = o.selectedVersions;
      if (!o.active) return !o.ready && versions.length === 0;
      return (
        versions.every((v, i) => i === 0 || versions[i - 1].resourceUid < v.resourceUid) &&
        (versions.length === 0 ? !o.ready : versions.reduce((n, v) => n + v.weight, 0) === 10000)
      );
    }
    case forms.Container:
      return (
        closed(
          o,
          { ready: bool },
          {
            servingGeneration: integer(1),
            imageDigest: (v) => typeof v === "string" && /^sha256:[a-f0-9]{64}$/u.test(v),
          },
        ) &&
        Object.hasOwn(o, "servingGeneration") === Object.hasOwn(o, "imageDigest") &&
        (!o.ready || Object.hasOwn(o, "servingGeneration"))
      );
    case forms.ActorNamespace:
      return closed(o, {
        ready: bool,
        activeActorCount: count,
        pendingAlarmCount: count,
        openSocketCount: count,
      });
    case forms.DurableWorkflow:
      return closed(o, {
        ready: bool,
        instanceCounts: (v) =>
          closed(v, {
            queued: count,
            running: count,
            sleeping: count,
            waiting: count,
            complete: count,
            errored: count,
            terminated: count,
          }),
      });
    case forms.EdgeKVNamespace:
      return closed(o, {
        namespaceExists: bool,
        maxKeyBytes: equal(467),
        maxValueBytes: equal(26214400),
        maxMetadataBytes: equal(1024),
        consistency: equal("eventual"),
      });
    case forms.ObjectBucket:
      return closed(o, {
        bucketExists: bool,
        maxKeyBytes: equal(979),
        maxObjectBytes: equal(5368709120),
        maxSinglePutBytes: equal(314572800),
        maxMultipartParts: equal(10000),
        consistency: equal("strong-read-after-write"),
      });
    case forms.SQLiteDatabase:
      return closed(o, { databaseExists: bool });
    case forms.AtLeastOnceQueue:
      return (
        closed(o, { queueExists: bool }, { messageCount: count }) &&
        (o.queueExists === true || !Object.hasOwn(o, "messageCount"))
      );
    case forms.QueueConsumer:
      return closed(o, {}, { queueExists: bool, workerExists: bool, consumerAttached: bool });
    case forms.WorkerEndpoint:
      return closed(o, {}, readiness);
    case forms.WorkerCustomDomain:
      return closed(
        o,
        {},
        { ...readiness, dnsControlVerified: bool, requiredDnsRecords: dnsRecords },
      );
    case forms.WorkerCronTrigger:
      return (
        closed(
          o,
          {},
          {
            cron: isEdgeCron,
            timezone: equal("UTC"),
            scheduleReady: bool,
            nextMatchAt: (v) => isTimestamp(v) && v.endsWith(":00Z"),
          },
        ) &&
        (!Object.hasOwn(o, "nextMatchAt") ||
          (o.scheduleReady === true &&
            typeof o.nextMatchAt === "string" &&
            isEdgeCron(
              o.cron ?? resource.confirmed?.spec.cron ?? spec.cron,
              new Date(o.nextMatchAt),
            )))
      );
    case forms.WorkerBundle:
    case forms.StaticAssetBundle:
    case forms.SQLiteMigrationSet:
      return artifact(form, spec, o);
    case forms.SQLiteMigrationApplication:
      return migration(spec, o);
    default:
      return false;
  }
}

function output(resource: SnapshotResource, value: JsonObject, action: SnapshotAction): boolean {
  if (resource.form !== forms.WorkerCustomDomain && resource.form !== forms.WorkerEndpoint)
    return closed(value);
  if (
    (resource.form === forms.WorkerEndpoint || resource.form === forms.WorkerCustomDomain) &&
    action === "observe" &&
    !resource.confirmed &&
    closed(resource.output) &&
    closed(value)
  )
    return true;
  return (
    closed(value, { hostname: endpointHost, url: (v) => typeof v === "string" }) &&
    value.url === `https://${value.hostname}/` &&
    (resource.form !== forms.WorkerCustomDomain || value.hostname === resource.spec.hostname) &&
    (closed(resource.output) || value.hostname === resource.output.hostname)
  );
}

/** Only the adapted Edge backend publishes these built-in Form shapes. */
export function validateEdgeSnapshot(
  resource: SnapshotResource,
  result: Snapshot,
  action: SnapshotAction,
): Snapshot {
  // Other registered Forms own their public schema; Core applies its common checks.
  if (!edgeFormUrls.has(resource.form)) return { observed: result.observed, output: result.output };
  // No snapshot is published for a confirmed deletion.
  if (action === "delete") return { observed: {}, output: {} };
  const { observed: observation, output: publicOutput } = result;
  if (
    isPlainObject(observation) &&
    isPlainObject(publicOutput) &&
    observed(resource, observation, action) &&
    output(resource, publicOutput, action)
  ) {
    return structuredClone({ observed: observation, output: publicOutput });
  }
  throw temporarilyUnavailable({ detail: "The backend returned an invalid public snapshot." });
}
