import { bytesDigest, canonicalJson } from "../json.ts";
import type { JsonObject, Row, Sql } from "../ports.ts";
import type { V2Execution } from "../takoform-v2/types.ts";
import { EDGE_FORM_URLS, type EdgeFormKind, type EdgeFormUrl } from "./edge-catalog.ts";
import { edgeBackendSpace } from "./edge-forms.ts";
import { isPlainObject, ownGet } from "./validation.ts";

const DB_NOW_MS =
  "(CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER))";
const CHUNK_BYTES = 65_536;
const CHUNKS_PER_READ = 16;

export const V1_WORKER_BINDING_FORM_URLS = Object.freeze({
  kvBindings: EDGE_FORM_URLS.EdgeKVNamespace,
  bucketBindings: EDGE_FORM_URLS.ObjectBucket,
  sqliteBindings: EDGE_FORM_URLS.SQLiteDatabase,
  queueProducerBindings: EDGE_FORM_URLS.AtLeastOnceQueue,
  serviceBindings: EDGE_FORM_URLS.ModuleWorker,
  actorBindings: EDGE_FORM_URLS.ActorNamespace,
  workflowBindings: EDGE_FORM_URLS.DurableWorkflow,
  containerBindings: EDGE_FORM_URLS.Container,
} as const satisfies Record<string, EdgeFormUrl>);

export type V1WorkerBindingKey = keyof typeof V1_WORKER_BINDING_FORM_URLS;

export interface V1ConfirmedResource<
  S extends JsonObject = JsonObject,
  O extends JsonObject = JsonObject,
> {
  readonly uid: string;
  readonly principal: string;
  readonly formUrl: string;
  readonly name: string;
  readonly generation: number;
  readonly confirmedGeneration: number;
  readonly spec: S;
  readonly confirmedSpec: S;
  readonly observed: O;
  readonly output: JsonObject;
  readonly phase: "pending" | "idle" | "deleting" | "error";
  readonly lastOperation: string;
  readonly busyOperation: string | null;
  readonly backendId: string;
  readonly targetKey: string;
  readonly createdAt: string;
  readonly observedAt: string | null;
}

export interface V1ArtifactManifestFileEntry {
  readonly path: string;
  readonly sha256: string;
  readonly mediaType?: string;
  readonly byteSize?: number;
}

export interface V1ArtifactManifestInfo {
  readonly resourceUid: string;
  readonly formUrl: string;
  readonly manifestSha256: string;
  readonly manifestBytes: Uint8Array;
  readonly state: "staging" | "verified";
  readonly verifiedOperationId: string | null;
  readonly observation: JsonObject | null;
  readonly files: readonly V1ArtifactManifestFileEntry[];
  readonly chunkCount: number;
  readonly storedBytes: number;
}

export interface V1SelectedWorkerVersion {
  readonly uid: string;
  readonly generation: number;
  readonly weight: number;
  readonly spec: JsonObject;
  readonly observed: JsonObject;
  readonly handlers: readonly string[];
}

export interface V1ActiveWorkerDeployment {
  readonly deploymentUid: string;
  readonly generation: number;
  readonly confirmedGeneration: number;
  readonly ready: boolean;
  readonly active: boolean;
  readonly selectedVersions: readonly { readonly resourceUid: string; readonly weight: number }[];
  readonly versions: readonly V1SelectedWorkerVersion[];
}

export interface V1ResolvedBindingTarget {
  readonly bindingKind: V1WorkerBindingKey;
  readonly name: string;
  readonly resource: V1ConfirmedResource;
}

export interface V1ResolvedWorkerVersionGraph {
  readonly version: V1ConfirmedResource;
  readonly worker: V1ConfirmedResource;
  readonly bundle: {
    readonly resource: V1ConfirmedResource;
    readonly artifact: V1ArtifactManifestInfo;
  } | null;
  readonly assets: {
    readonly resource: V1ConfirmedResource;
    readonly artifact: V1ArtifactManifestInfo;
    readonly runWorkerFirst: boolean;
    readonly notFoundHandling: string;
  } | null;
  readonly bindings: readonly V1ResolvedBindingTarget[];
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

function asBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (Array.isArray(value)) {
    const bytes = new Uint8Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      const byte: unknown = value[i];
      if (typeof byte !== "number" || !Number.isInteger(byte) || byte < 0 || byte > 255) {
        throw new TypeError("Invalid stored BLOB byte array");
      }
      bytes[i] = byte;
    }
    return bytes;
  }
  throw new TypeError("Invalid stored BLOB column");
}

function projectConfirmedResource(row: Row): V1ConfirmedResource | null {
  if (
    typeof row.uid !== "string" ||
    typeof row.principal !== "string" ||
    typeof row.form_url !== "string" ||
    typeof row.name !== "string" ||
    typeof row.generation !== "number" ||
    typeof row.confirmed_generation !== "number" ||
    typeof row.last_operation !== "string" ||
    typeof row.backend_id !== "string" ||
    typeof row.target_key !== "string" ||
    typeof row.created_at !== "string" ||
    typeof row.phase !== "string"
  ) {
    return null;
  }
  const spec = parseJsonObject(row.spec_json);
  const confirmedSpec = parseJsonObject(row.confirmed_spec_json);
  const observed = parseJsonObject(row.observed_json);
  const output = parseJsonObject(row.output_json);
  if (!spec || !confirmedSpec || !observed || !output) return null;
  return {
    uid: row.uid,
    principal: row.principal,
    formUrl: row.form_url,
    name: row.name,
    generation: row.generation,
    confirmedGeneration: row.confirmed_generation,
    spec,
    confirmedSpec,
    observed,
    output,
    phase: row.phase as V1ConfirmedResource["phase"],
    lastOperation: row.last_operation,
    busyOperation: row.busy_operation === null ? null : String(row.busy_operation),
    backendId: row.backend_id,
    targetKey: row.target_key,
    createdAt: row.created_at,
    observedAt: row.observed_at === null ? null : String(row.observed_at),
  };
}

/** Verify the live v1 SQL lease for a V2Execution bridged through adaptV2BackendToV1. */
export async function ownsV1OperationClaim(
  sql: Sql,
  execution: V2Execution,
  options: { readonly expectedFormUrl?: string; readonly checkSpec?: boolean } = {},
): Promise<boolean> {
  if (
    execution.space !== edgeBackendSpace(execution.principal) ||
    !execution.operationId ||
    !execution.leaseToken
  ) {
    return false;
  }
  if (options.expectedFormUrl && execution.form !== options.expectedFormUrl) return false;
  const backendResourceId = JSON.stringify(["v2", execution.backendId, execution.targetKey]);
  const rows = await sql.query(
    `SELECT op.accepted_spec_json
     FROM tf_v1_operations op
     JOIN tf_v1_resources r ON r.uid = op.resource_uid
     WHERE op.id = ? AND op.lease_token = ? AND op.resource_uid = ?
       AND op.principal = ? AND op.backend_key = ? AND op.action = ?
       AND op.generation = ? AND op.status = 'pending' AND op.dispatch_possible = 1
       AND op.lease_until_ms > ${DB_NOW_MS}
       AND r.uid = op.resource_uid AND r.principal = op.principal
       AND r.form_url = ? AND r.name = ?
       AND r.generation = op.generation AND r.spec_json = op.accepted_spec_json
       AND r.last_operation = op.id AND r.busy_operation = op.id
       AND r.backend_id = ? AND r.target_key = r.uid
       AND r.deleted_at IS NULL
       AND (op.action <> 'delete' OR r.phase = 'deleting')
     LIMIT 1`,
    [
      execution.operationId,
      execution.leaseToken,
      execution.resourceUid,
      execution.principal,
      execution.backendKey,
      execution.action,
      execution.generation,
      execution.form,
      execution.name,
      backendResourceId,
    ],
  );
  if (rows.length !== 1) return false;
  if (options.checkSpec === false) return true;
  const accepted = parseJsonObject(rows[0]?.accepted_spec_json);
  return accepted !== null && canonicalJson(accepted) === canonicalJson(execution.spec);
}

/** Read a single confirmed, non-deleted v1 Resource row. */
export async function readConfirmedV1Resource(
  sql: Sql,
  input: {
    readonly principal: string;
    readonly uid: string;
    readonly formUrl?: string;
    readonly formKind?: EdgeFormKind;
    readonly requireSettled?: boolean;
  },
): Promise<V1ConfirmedResource | null> {
  const expectedForm =
    input.formUrl ?? (input.formKind ? EDGE_FORM_URLS[input.formKind] : undefined);
  const rows = expectedForm
    ? await sql.query(
        `SELECT uid, principal, form_url, name, generation, confirmed_generation,
                spec_json, confirmed_spec_json, observed_json, output_json,
                phase, last_operation, busy_operation, backend_id, target_key,
                created_at, observed_at
         FROM tf_v1_resources
         WHERE uid = ? AND principal = ? AND form_url = ?
           AND deleted_at IS NULL AND confirmed_generation IS NOT NULL
         LIMIT 1`,
        [input.uid, input.principal, expectedForm],
      )
    : await sql.query(
        `SELECT uid, principal, form_url, name, generation, confirmed_generation,
                spec_json, confirmed_spec_json, observed_json, output_json,
                phase, last_operation, busy_operation, backend_id, target_key,
                created_at, observed_at
         FROM tf_v1_resources
         WHERE uid = ? AND principal = ?
           AND deleted_at IS NULL AND confirmed_generation IS NOT NULL
         LIMIT 1`,
        [input.uid, input.principal],
      );
  const resource = rows[0] ? projectConfirmedResource(rows[0]) : null;
  if (!resource) return null;
  if (
    input.requireSettled &&
    (resource.phase !== "idle" ||
      resource.busyOperation !== null ||
      resource.confirmedGeneration !== resource.generation)
  ) {
    return null;
  }
  return resource;
}

/** List confirmed, non-deleted v1 Resources of a specific Edge Form for a Principal. */
export async function listConfirmedV1ResourcesByForm(
  sql: Sql,
  input: {
    readonly principal: string;
    readonly formUrl: string;
    readonly limit?: number;
  },
): Promise<readonly V1ConfirmedResource[]> {
  const limit = Math.max(1, Math.min(90, Math.trunc(input.limit ?? 64)));
  const rows = await sql.query(
    `SELECT uid, principal, form_url, name, generation, confirmed_generation,
            spec_json, confirmed_spec_json, observed_json, output_json,
            phase, last_operation, busy_operation, backend_id, target_key,
            created_at, observed_at
     FROM tf_v1_resources
     WHERE principal = ? AND form_url = ?
       AND deleted_at IS NULL AND confirmed_generation IS NOT NULL
     ORDER BY uid ASC LIMIT ?`,
    [input.principal, input.formUrl, limit],
  );
  return rows
    .map(projectConfirmedResource)
    .filter((item): item is V1ConfirmedResource => item !== null);
}

/** Read confirmed active WorkerDeployment for a ModuleWorker plus its confirmed WorkerVersions. */
export async function readActiveV1WorkerDeployment(
  sql: Sql,
  input: { readonly principal: string; readonly workerUid: string },
): Promise<V1ActiveWorkerDeployment | null> {
  const rows = await sql.query(
    `SELECT uid, principal, form_url, name, generation, confirmed_generation,
            spec_json, confirmed_spec_json, observed_json, output_json,
            phase, last_operation, busy_operation, backend_id, target_key,
            created_at, observed_at
     FROM tf_v1_resources
     WHERE principal = ? AND form_url = ?
       AND deleted_at IS NULL AND confirmed_generation IS NOT NULL
       AND phase <> 'deleting'
       AND json_extract(confirmed_spec_json, '$.worker.resourceUid') = ?
       AND json_extract(observed_json, '$.active') = 1
     ORDER BY uid ASC LIMIT 2`,
    [input.principal, EDGE_FORM_URLS.WorkerDeployment, input.workerUid],
  );
  if (rows.length !== 1) return null;
  const deployment = projectConfirmedResource(rows[0] as Row);
  if (!deployment) return null;
  const ready = deployment.observed.ready === true;
  const active = deployment.observed.active === true;
  const rawSelected = deployment.observed.selectedVersions;
  const selectedVersions: { readonly resourceUid: string; readonly weight: number }[] = [];
  if (Array.isArray(rawSelected)) {
    for (const item of rawSelected) {
      if (
        isPlainObject(item) &&
        typeof item.resourceUid === "string" &&
        typeof item.weight === "number" &&
        Number.isSafeInteger(item.weight)
      ) {
        selectedVersions.push({ resourceUid: item.resourceUid, weight: item.weight });
      }
    }
  }
  const versions: V1SelectedWorkerVersion[] = [];
  for (const selected of selectedVersions) {
    const version = await readConfirmedV1Resource(sql, {
      principal: input.principal,
      uid: selected.resourceUid,
      formUrl: EDGE_FORM_URLS.WorkerVersion,
    });
    if (!version) return null;
    const rawHandlers = version.confirmedSpec.handlers;
    const handlers = Array.isArray(rawHandlers)
      ? rawHandlers.filter((entry): entry is string => typeof entry === "string")
      : [];
    versions.push({
      uid: version.uid,
      generation: version.confirmedGeneration,
      weight: selected.weight,
      spec: version.confirmedSpec,
      observed: version.observed,
      handlers,
    });
  }
  return {
    deploymentUid: deployment.uid,
    generation: deployment.generation,
    confirmedGeneration: deployment.confirmedGeneration,
    ready,
    active,
    selectedVersions,
    versions,
  };
}

/** Read verified artifact manifest metadata, digests, and chunk totals from tf_v1_artifact_owners/chunks. */
export async function readV1ArtifactManifestAndDigests(
  sql: Sql,
  input: {
    readonly principal: string;
    readonly resourceUid: string;
    readonly formUrl:
      | typeof EDGE_FORM_URLS.WorkerBundle
      | typeof EDGE_FORM_URLS.StaticAssetBundle
      | typeof EDGE_FORM_URLS.SQLiteMigrationSet;
  },
): Promise<V1ArtifactManifestInfo | null> {
  const resource = await readConfirmedV1Resource(sql, {
    principal: input.principal,
    uid: input.resourceUid,
    formUrl: input.formUrl,
  });
  if (!resource) return null;
  const rows = await sql.query(
    `SELECT owner.resource_uid, owner.form_url, owner.manifest_sha256, owner.manifest_bytes,
            owner.state, owner.observation_json, owner.verified_operation_id,
            COUNT(chunk.chunk_index) AS chunk_count,
            COALESCE(SUM(length(chunk.bytes)), 0) AS stored_bytes
     FROM tf_v1_artifact_owners owner
     LEFT JOIN tf_v1_artifact_chunks chunk ON chunk.resource_uid = owner.resource_uid
     WHERE owner.resource_uid = ? AND owner.form_url = ? AND owner.state = 'verified'
     GROUP BY owner.resource_uid
     LIMIT 1`,
    [input.resourceUid, input.formUrl],
  );
  const row = rows[0];
  if (!row) return null;
  const manifestBytes = asBytes(row.manifest_bytes);
  const manifestSha256 = String(row.manifest_sha256);
  if ((await bytesDigest(manifestBytes)) !== `sha256:${manifestSha256}`) return null;
  const observation = parseJsonObject(row.observation_json);
  const rawFiles = observation?.files;
  const files: V1ArtifactManifestFileEntry[] = [];
  if (Array.isArray(rawFiles)) {
    for (const entry of rawFiles) {
      if (
        isPlainObject(entry) &&
        typeof entry.path === "string" &&
        typeof entry.sha256 === "string"
      ) {
        files.push({
          path: entry.path,
          sha256: entry.sha256,
          ...(typeof entry.mediaType === "string" ? { mediaType: entry.mediaType } : {}),
          ...(typeof entry.byteSize === "number" ? { byteSize: entry.byteSize } : {}),
        });
      }
    }
  }
  return {
    resourceUid: String(row.resource_uid),
    formUrl: String(row.form_url),
    manifestSha256,
    manifestBytes,
    state: String(row.state) as "staging" | "verified",
    verifiedOperationId:
      row.verified_operation_id === null ? null : String(row.verified_operation_id),
    observation,
    files,
    chunkCount: Number(row.chunk_count ?? 0),
    storedBytes: Number(row.stored_bytes ?? 0),
  };
}

/** Read a single verified file's bytes from tf_v1_artifact_chunks in D1-safe pages. */
export async function readV1ArtifactFileBytes(
  sql: Sql,
  input: {
    readonly resourceUid: string;
    readonly fileIndex: number;
    readonly expectedSha256?: string;
    readonly maxBytes?: number;
  },
): Promise<Uint8Array | null> {
  const maxBytes = input.maxBytes ?? 16_777_216;
  const parts: Uint8Array[] = [];
  let total = 0;
  let nextChunk = 0;
  let lastLength = CHUNK_BYTES;
  for (;;) {
    const page = await sql.query(
      `SELECT chunk_index, bytes FROM tf_v1_artifact_chunks
       WHERE resource_uid = ? AND file_index = ? AND chunk_index >= ?
       ORDER BY chunk_index ASC LIMIT ?`,
      [input.resourceUid, input.fileIndex, nextChunk, CHUNKS_PER_READ],
    );
    for (const row of page) {
      if (row.chunk_index !== nextChunk || lastLength !== CHUNK_BYTES) return null;
      const chunk = asBytes(row.bytes);
      if (chunk.byteLength > CHUNK_BYTES || (chunk.byteLength === 0 && nextChunk !== 0)) {
        return null;
      }
      if (total + chunk.byteLength > maxBytes) return null;
      parts.push(chunk);
      total += chunk.byteLength;
      lastLength = chunk.byteLength;
      nextChunk += 1;
    }
    if (page.length < CHUNKS_PER_READ) break;
  }
  if (nextChunk === 0) return null;
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.byteLength;
  }
  if (input.expectedSha256 && (await bytesDigest(joined)) !== `sha256:${input.expectedSha256}`) {
    return null;
  }
  return joined;
}

/** Resolve a confirmed WorkerVersion plus its ModuleWorker, artifacts, and all binding targets. */
export async function resolveV1WorkerVersionGraph(
  sql: Sql,
  input: { readonly principal: string; readonly versionUid: string },
): Promise<V1ResolvedWorkerVersionGraph | null> {
  const version = await readConfirmedV1Resource(sql, {
    principal: input.principal,
    uid: input.versionUid,
    formUrl: EDGE_FORM_URLS.WorkerVersion,
  });
  if (!version) return null;
  const workerUid = ownGet(version.confirmedSpec.worker, "resourceUid");
  if (typeof workerUid !== "string") return null;
  const worker = await readConfirmedV1Resource(sql, {
    principal: input.principal,
    uid: workerUid,
    formUrl: EDGE_FORM_URLS.ModuleWorker,
  });
  if (!worker) return null;

  let bundle: V1ResolvedWorkerVersionGraph["bundle"] = null;
  const bundleUid = ownGet(version.confirmedSpec.bundle, "resourceUid");
  if (typeof bundleUid === "string") {
    const resource = await readConfirmedV1Resource(sql, {
      principal: input.principal,
      uid: bundleUid,
      formUrl: EDGE_FORM_URLS.WorkerBundle,
    });
    const artifact = await readV1ArtifactManifestAndDigests(sql, {
      principal: input.principal,
      resourceUid: bundleUid,
      formUrl: EDGE_FORM_URLS.WorkerBundle,
    });
    if (!resource || !artifact) return null;
    bundle = { resource, artifact };
  }

  let assets: V1ResolvedWorkerVersionGraph["assets"] = null;
  const rawAssets = version.confirmedSpec.assets;
  if (isPlainObject(rawAssets)) {
    const assetsUid = ownGet(rawAssets.bundle, "resourceUid");
    if (typeof assetsUid !== "string") return null;
    const resource = await readConfirmedV1Resource(sql, {
      principal: input.principal,
      uid: assetsUid,
      formUrl: EDGE_FORM_URLS.StaticAssetBundle,
    });
    const artifact = await readV1ArtifactManifestAndDigests(sql, {
      principal: input.principal,
      resourceUid: assetsUid,
      formUrl: EDGE_FORM_URLS.StaticAssetBundle,
    });
    if (!resource || !artifact) return null;
    assets = {
      resource,
      artifact,
      runWorkerFirst: rawAssets.runWorkerFirst === true,
      notFoundHandling:
        typeof rawAssets.notFoundHandling === "string" ? rawAssets.notFoundHandling : "none",
    };
  }

  const bindings: V1ResolvedBindingTarget[] = [];
  for (const [bindingKind, targetFormUrl] of Object.entries(V1_WORKER_BINDING_FORM_URLS) as [
    V1WorkerBindingKey,
    EdgeFormUrl,
  ][]) {
    const items = version.confirmedSpec[bindingKind];
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (!isPlainObject(item) || typeof item.name !== "string") return null;
      const targetUid = ownGet(item.resource, "resourceUid");
      if (typeof targetUid !== "string") return null;
      const target = await readConfirmedV1Resource(sql, {
        principal: input.principal,
        uid: targetUid,
        formUrl: targetFormUrl,
      });
      if (!target) return null;
      bindings.push({ bindingKind, name: item.name, resource: target });
    }
  }

  return { version, worker, bundle, assets, bindings };
}

/** Check whether a Resource still has any non-deleted inbound references in tf_v1_resource_references. */
export async function hasLiveV1InboundReferences(
  sql: Sql,
  input: { readonly principal: string; readonly targetUid: string },
): Promise<boolean> {
  const rows = await sql.query(
    `SELECT 1 FROM tf_v1_resource_references ref
     JOIN tf_v1_resources source
       ON source.uid = ref.source_uid AND source.principal = ref.principal
     WHERE ref.principal = ? AND ref.target_uid = ? AND source.deleted_at IS NULL
     LIMIT 1`,
    [input.principal, input.targetUid],
  );
  return rows.length > 0;
}
