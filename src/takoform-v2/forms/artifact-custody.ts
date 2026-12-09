import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { bytesDigest, canonicalJson } from "../../json.ts";
import type { Clock, JsonObject, Row, Sql, SqlStatement } from "../../ports.ts";
import { SqlError } from "../../ports.ts";
import type { V2BackendResult, V2Execution } from "../types.ts";
import { type V2ArtifactSource, V2ArtifactSourceError } from "./artifact-source.ts";

const CHUNK_BYTES = 65_536;
const CHUNKS_PER_WRITE = 15; // six bindings each; D1 permits at most 100.
const CHUNK_WRITES_PER_PASS = 4;
const FILES_PER_PASS = 6;
const CHUNKS_PER_READ = 16;
// An 80-chunk page is at most 5 MiB of held BLOBs. The 128 MiB
// aggregate limit plus up to 512 partial final chunks needs at most 33
// pages, independently of file count.
const OBSERVE_CHUNKS_PER_READ = 80;
// Reserve at least twelve D1 queries for the surrounding Host claim/settle.
const VERIFY_SQL_STATEMENTS_PER_PASS = 38;
const DEFAULT_MAX_TRANSIENT_CONTINUATIONS = 3;
const MAX_TRANSIENT_CONTINUATIONS_LIMIT = 10;
const MAX_V2_TRANSIENT_TRACKERS = 512;
const ARTIFACT_FETCH_RETRY_KEY_PREFIX = "artifact-fetch-retry:";
// Bound total wall-clock acquisition across manifest + multi-file passes so a
// multi-file verify() cooperatively yields strictly before Workers' 18s budget.
const DEFAULT_VERIFY_PASS_WALL_CLOCK_MS = 14_000;
const MIN_VERIFY_ACQUIRE_BUDGET_MS = 2_000;

class WorkBudgetExhausted extends Error {}

// Released artifact Forms supported by this dual-ledger custody implementation.
export const V1_ARTIFACT_FORMS = {
  WorkerBundle: {
    url: "https://edge.forms.takoform.com/forms/WorkerBundle/1.0.0/",
    id: "takoform-v1-worker-bundle-sql-v1",
  },
  StaticAssetBundle: {
    url: "https://edge.forms.takoform.com/forms/StaticAssetBundle/1.0.0/",
    id: "takoform-v1-static-asset-bundle-sql-v1",
  },
  SQLiteMigrationSet: {
    url: "https://edge.forms.takoform.com/forms/SQLiteMigrationSet/1.0.0/",
    id: "takoform-v1-sqlite-migration-set-sql-v1",
  },
} as const;

/** Closed internal layouts. The 0071 layout remains authoritative for MigrationSet. */
type CustodyLayout = "migration-set-0071" | "artifact-0072";
const V1_TABLES = {
  owners: "tf_v1_artifact_owners",
  chunks: "tf_v1_artifact_chunks",
  hasFormUrl: true,
} as const;
const TABLES = {
  "migration-set-0071": {
    owners: "tf_v2_migration_set_owners",
    chunks: "tf_v2_migration_set_chunks",
    hasFormUrl: false,
  },
  "artifact-0072": {
    owners: "tf_v2_artifact_owners",
    chunks: "tf_v2_artifact_chunks",
    hasFormUrl: true,
  },
} as const;

// A guarded write rechecks the lease using the database clock at the mutation,
// even if fetching or hashing finished after the caller's last clock read.
function v1ArtifactWriter(operationId: string, token: string, formUrl: string) {
  const backendCases = Object.values(V1_ARTIFACT_FORMS)
    .map((form) => `WHEN '${form.url}' THEN '${form.id}'`)
    .join(" ");
  return `EXISTS (
    SELECT 1 FROM tf_v1_operations op JOIN tf_v1_resources r ON r.uid = op.resource_uid
    WHERE op.id = ${operationId} AND op.lease_token = ${token}
      AND op.status = 'pending' AND op.dispatch_possible = 1 AND op.action IN ('create', 'update')
      AND op.lease_until_ms > CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER)
      AND r.uid = NEW.resource_uid AND r.principal = op.principal AND r.form_url = ${formUrl}
      AND r.phase = 'pending' AND r.deleted_at IS NULL AND r.busy_operation = op.id
      AND r.last_operation = op.id AND r.generation = op.generation AND r.spec_json = op.accepted_spec_json
      AND r.target_key = r.uid AND json_valid(r.backend_id)
      AND json_array_length(r.backend_id) = 3 AND json_extract(r.backend_id,'$[0]') = 'v2'
      AND json_extract(r.backend_id,'$[1]') = CASE r.form_url ${backendCases} END
      AND json_type(r.backend_id,'$[2]') = 'text' AND length(json_extract(r.backend_id,'$[2]')) > 0
  )`;
}

export const TAKOFORM_V1_ARTIFACT_CUSTODY_SCHEMA: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS tf_v1_artifact_owners (
  resource_uid TEXT PRIMARY KEY REFERENCES tf_v1_resources(uid),
  form_url TEXT NOT NULL,
  manifest_sha256 TEXT NOT NULL CHECK (length(manifest_sha256) = 64),
  manifest_bytes BLOB NOT NULL CHECK (length(manifest_bytes) <= 1048576),
  staged_operation_id TEXT NOT NULL,
  staged_lease_token TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('staging', 'verified')),
  observation_json TEXT,
  verified_operation_id TEXT,
  verified_lease_token TEXT,
  CHECK ((state = 'staging' AND observation_json IS NULL AND verified_operation_id IS NULL
    AND verified_lease_token IS NULL) OR
    (state = 'verified' AND observation_json IS NOT NULL AND verified_operation_id IS NOT NULL
    AND verified_lease_token IS NOT NULL))
) STRICT`,
  `CREATE TABLE IF NOT EXISTS tf_v1_artifact_chunks (
  resource_uid TEXT NOT NULL REFERENCES tf_v1_artifact_owners(resource_uid) ON DELETE CASCADE,
  file_index INTEGER NOT NULL CHECK (file_index BETWEEN 0 AND 511),
  chunk_index INTEGER NOT NULL CHECK (chunk_index BETWEEN 0 AND 255),
  -- One zero-byte sentinel represents an authorized and verified empty file.
  bytes BLOB NOT NULL CHECK (length(bytes) BETWEEN 0 AND 65536),
  operation_id TEXT NOT NULL,
  lease_token TEXT NOT NULL,
  PRIMARY KEY (resource_uid, file_index, chunk_index)
) STRICT`,
  `CREATE TABLE IF NOT EXISTS tf_v1_artifact_progress (
  operation_id TEXT PRIMARY KEY REFERENCES tf_v1_operations(id),
  resource_uid TEXT NOT NULL REFERENCES tf_v1_resources(uid),
  form_url TEXT NOT NULL,
  next_file_index INTEGER NOT NULL DEFAULT 0 CHECK (next_file_index BETWEEN 0 AND 512),
  current_file_bytes INTEGER CHECK (current_file_bytes BETWEEN 0 AND 16777216),
  current_file_sha256 TEXT CHECK (
    current_file_sha256 IS NULL OR
    (length(current_file_sha256) = 64 AND
      current_file_sha256 NOT GLOB '*[^0-9a-f]*')
  ),
  file_sizes_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(file_sizes_json) AND json_type(file_sizes_json) = 'array' AND
    json_array_length(file_sizes_json) = next_file_index AND length(file_sizes_json) <= 8192
  ),
  total_bytes INTEGER NOT NULL DEFAULT 0 CHECK (total_bytes BETWEEN 0 AND 134217728),
  lease_token TEXT NOT NULL CHECK (length(lease_token) > 0),
  CHECK ((current_file_bytes IS NULL) = (current_file_sha256 IS NULL))
) STRICT`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_artifact_owner_insert_guard BEFORE INSERT ON tf_v1_artifact_owners
   WHEN NEW.state <> 'staging' OR NOT ${v1ArtifactWriter("NEW.staged_operation_id", "NEW.staged_lease_token", "NEW.form_url")}
   BEGIN SELECT RAISE(ABORT, 'artifact owner writer fenced'); END`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_artifact_owner_update_guard BEFORE UPDATE ON tf_v1_artifact_owners
   WHEN OLD.state <> 'staging' OR NEW.state <> 'verified'
     OR NEW.resource_uid IS NOT OLD.resource_uid OR NEW.form_url IS NOT OLD.form_url
     OR NEW.manifest_sha256 IS NOT OLD.manifest_sha256 OR NEW.manifest_bytes IS NOT OLD.manifest_bytes
     OR NEW.staged_operation_id IS NOT OLD.staged_operation_id OR NEW.staged_lease_token IS NOT OLD.staged_lease_token
     OR NOT ${v1ArtifactWriter("NEW.verified_operation_id", "NEW.verified_lease_token", "NEW.form_url")}
   BEGIN SELECT RAISE(ABORT, 'artifact owner verification fenced'); END`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_artifact_chunk_insert_guard BEFORE INSERT ON tf_v1_artifact_chunks
   WHEN NOT ${v1ArtifactWriter("NEW.operation_id", "NEW.lease_token", "(SELECT form_url FROM tf_v1_artifact_owners WHERE resource_uid = NEW.resource_uid AND state = 'staging')")}
   BEGIN SELECT RAISE(ABORT, 'artifact chunk writer fenced'); END`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_artifact_chunk_immutable BEFORE UPDATE ON tf_v1_artifact_chunks
   BEGIN SELECT RAISE(ABORT, 'artifact chunk immutable'); END`,
  ...(["INSERT", "UPDATE"] as const).map(
    (action) =>
      `CREATE TRIGGER IF NOT EXISTS tf_v1_artifact_progress_${action.toLowerCase()}_guard BEFORE ${action} ON tf_v1_artifact_progress
     WHEN NOT ${v1ArtifactWriter("NEW.operation_id", "NEW.lease_token", "NEW.form_url")}
     BEGIN SELECT RAISE(ABORT, 'artifact progress writer fenced'); END`,
  ),
  `CREATE TRIGGER IF NOT EXISTS tf_v1_artifact_progress_monotonic
BEFORE UPDATE ON tf_v1_artifact_progress
WHEN NEW.operation_id IS NOT OLD.operation_id OR
  NEW.resource_uid IS NOT OLD.resource_uid OR NEW.form_url IS NOT OLD.form_url OR
  NOT (
    (NEW.next_file_index = OLD.next_file_index AND
      NEW.file_sizes_json IS OLD.file_sizes_json AND
      NEW.total_bytes = OLD.total_bytes AND
      ((OLD.current_file_bytes IS NULL AND
          (NEW.current_file_bytes IS NULL OR NEW.current_file_bytes BETWEEN 0 AND 16777216)) OR
       (NEW.current_file_bytes IS OLD.current_file_bytes AND
        NEW.current_file_sha256 IS OLD.current_file_sha256))) OR
    (NEW.next_file_index = OLD.next_file_index + 1 AND
      OLD.current_file_bytes IS NOT NULL AND
      NEW.current_file_bytes IS NULL AND NEW.current_file_sha256 IS NULL AND
      NEW.total_bytes = OLD.total_bytes + OLD.current_file_bytes AND
      json_remove(NEW.file_sizes_json, '$[#-1]') = OLD.file_sizes_json AND
      json_extract(NEW.file_sizes_json, '$[#-1]') = OLD.current_file_bytes)
  )
BEGIN
  SELECT RAISE(ABORT, 'tf_v1_artifact_progress_not_monotonic');
END`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_artifact_progress_no_early_delete
BEFORE DELETE ON tf_v1_artifact_progress
WHEN EXISTS (
  SELECT 1 FROM tf_v1_operations op
  WHERE op.id = OLD.operation_id AND op.status NOT IN ('succeeded', 'failed')
)
BEGIN
  SELECT RAISE(ABORT, 'tf_v1_artifact_progress_immutable');
END`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_artifact_progress_terminal_gc AFTER UPDATE OF status ON tf_v1_operations
   WHEN OLD.status = 'pending' AND NEW.status IN ('succeeded','failed')
   BEGIN
     DELETE FROM tf_v1_artifact_progress WHERE operation_id = NEW.id;
     DELETE FROM tf_v1_artifact_owners WHERE NEW.status = 'failed' AND state = 'staging'
       AND resource_uid = NEW.resource_uid AND staged_operation_id = NEW.id;
   END`,
];

/** Install explicitly on the operator's v1 Host SQL ledger before enabling artifact Forms. */
export async function applyTakoformV1ArtifactCustodySchema(sql: Sql): Promise<void> {
  await sql.batch(TAKOFORM_V1_ARTIFACT_CUSTODY_SCHEMA.map((statement) => ({ sql: statement })));
}

interface OwnerRow extends Row {
  resource_uid: string;
  form_url?: string;
  manifest_sha256: string;
  manifest_bytes: Uint8Array | ArrayBuffer;
  state: "staging" | "verified";
  observation_json: string | null;
}

interface ProgressRow extends Row {
  operation_id: string;
  resource_uid: string;
  form_url: string;
  next_file_index: number;
  current_file_bytes: number | null;
  current_file_sha256: string | null;
  file_sizes_json: string;
  total_bytes: number;
  lease_token: string;
}

interface ArtifactSpec {
  readonly artifact: { readonly url: string; readonly sha256: string };
}

interface ArtifactFile {
  readonly url: string;
  readonly sha256: string;
}

export interface SqlArtifactCustodyRead<M> {
  readonly manifest: M;
  readonly manifestBytes: Uint8Array;
  readonly files: readonly Uint8Array[];
  readonly observed: JsonObject;
}

/** A scoped description, not proof that the held file bytes are still intact. */
export interface SqlArtifactCustodyUnverified<M> {
  readonly manifest: M;
  readonly manifestBytes: Uint8Array;
  readonly observed: JsonObject;
  readonly fileSizes: readonly number[];
  /** Returned chunks are untrusted until their complete file digest is checked. */
  readPage(input: {
    readonly fileIndex: number;
    readonly nextChunk: number;
  }): Promise<{ readonly chunks: readonly Uint8Array[]; readonly nextChunk: number | null }>;
  /** The sink must be private staging, never a serving or native effect. */
  stageVerifiedFile(input: {
    readonly fileIndex: number;
    readonly write: (chunk: Uint8Array) => Promise<void>;
  }): Promise<{ readonly sha256: string; readonly byteSize: number }>;
}

export interface SqlArtifactCustodyHeldInput {
  readonly targetResourceUid: string;
  readonly principal: string;
  readonly space: string;
  readonly expectedSpec: JsonObject;
  readonly expectedObserved: JsonObject;
  readonly stillAuthorized: () => Promise<boolean>;
}

export interface SqlArtifactCustodyOptions {
  readonly sql: Sql;
  readonly source: V2ArtifactSource;
  readonly ledgerMode?: "v1" | "v2";
  /** Host-owned clock for SQL lease checks. */
  readonly now?: Clock;
  /** Maximum bounded pending continuation slices for transient upstream acquisition errors. */
  readonly maxTransientContinuations?: number;
  /** Cooperative wall-clock budget for a single multi-file verify() pass (default 14_000ms). */
  readonly maxVerifyPassWallClockMs?: number;
}

export interface SqlArtifactCustody<M extends { readonly files: readonly ArtifactFile[] }> {
  execute(input: V2Execution): Promise<V2BackendResult>;
  fenceTimedOut(input: V2Execution): Promise<boolean>;
  observe(resourceUid: string): Promise<{ observed: JsonObject; output: JsonObject }>;
  /** Read verified bytes only while this exact accepted reference is leased. */
  readVerified(input: {
    readonly execution: V2Execution;
    readonly targetResourceUid: string;
  }): Promise<SqlArtifactCustodyRead<M>>;
  /** Accepted reference metadata; complete held file bytes remain unverified until read. */
  openAcceptedUnverified(input: {
    readonly execution: V2Execution;
    readonly targetResourceUid: string;
  }): Promise<SqlArtifactCustodyUnverified<M>>;
  /** Internal graph read. The caller must prove its accepted graph on both sides. */
  readHeldVerified(input: SqlArtifactCustodyHeldInput): Promise<SqlArtifactCustodyRead<M>>;
  /** Internal graph-only bounded read. A caller must re-open after restart. */
  openHeldUnverified(input: SqlArtifactCustodyHeldInput): Promise<SqlArtifactCustodyUnverified<M>>;
}

/** Byte custody only: Form-specific parsing and observation remain with callers. */
export function createSqlArtifactCustody<M extends { readonly files: readonly ArtifactFile[] }>(
  options: SqlArtifactCustodyOptions & {
    readonly layout: CustodyLayout;
    readonly formUrl: string;
    readonly limits: {
      readonly manifestBytes: number;
      readonly fileBytes: number;
      readonly aggregateBytes: number;
    };
    readonly parseSpec: (spec: JsonObject) => ArtifactSpec;
    readonly parseManifest: (bytes: Uint8Array) => M;
    readonly validatePayload: (input: {
      readonly spec: JsonObject;
      readonly manifestBytes: Uint8Array;
      readonly fileBytes: readonly Uint8Array[];
    }) => Promise<{ readonly observed: object; readonly output: object }>;
    /** Projection from already verified immutable files; no aggregate byte array. */
    readonly projectVerified: (input: {
      readonly spec: JsonObject;
      readonly manifestBytes: Uint8Array;
      readonly fileSizes: readonly number[];
    }) => Promise<{ readonly observed: object; readonly output: object }>;
    /** Additional Form-specific byte rule, after raw digest verification. */
    readonly validateFile?: (
      bytes: Uint8Array,
      sha256: string,
      file: M["files"][number],
    ) => Promise<boolean>;
    readonly invalidArtifact: () => Error;
    readonly invalidManifest: () => Error;
    readonly failureNoun: string;
  },
): SqlArtifactCustody<M> {
  const { sql, source } = options;
  const now = options.now ?? (() => new Date());
  const v1 = options.ledgerMode === "v1";
  const maxTransientContinuations =
    options.maxTransientContinuations ?? DEFAULT_MAX_TRANSIENT_CONTINUATIONS;
  if (
    !Number.isSafeInteger(maxTransientContinuations) ||
    maxTransientContinuations < 0 ||
    maxTransientContinuations > MAX_TRANSIENT_CONTINUATIONS_LIMIT
  ) {
    throw new TypeError("invalid artifact custody maxTransientContinuations");
  }
  const maxVerifyPassWallClockMs =
    options.maxVerifyPassWallClockMs ?? DEFAULT_VERIFY_PASS_WALL_CLOCK_MS;
  if (!Number.isSafeInteger(maxVerifyPassWallClockMs) || maxVerifyPassWallClockMs <= 0) {
    throw new TypeError("invalid artifact custody maxVerifyPassWallClockMs");
  }
  const minVerifyAcquireBudgetMs = Math.min(
    MIN_VERIFY_ACQUIRE_BUDGET_MS,
    Math.floor(maxVerifyPassWallClockMs / 4),
  );
  const tables = v1 ? V1_TABLES : TABLES[options.layout];
  const progressTable = v1 ? "tf_v1_artifact_progress" : "tf_v2_artifact_progress";
  const v2TransientAttempts = new Map<string, number>();
  class ArtifactUnavailableError extends Error {}
  class ArtifactTransientUnavailableError extends Error {}
  class ArtifactTooLargeError extends Error {}

  const retryKey = (operationId: string): string =>
    `${ARTIFACT_FETCH_RETRY_KEY_PREFIX}${operationId}`;

  async function recordTransientContinuation(input: V2Execution): Promise<number> {
    if (!v1) {
      const next = (v2TransientAttempts.get(input.operationId) ?? 0) + 1;
      if (
        !v2TransientAttempts.has(input.operationId) &&
        v2TransientAttempts.size >= MAX_V2_TRANSIENT_TRACKERS
      ) {
        const oldest = v2TransientAttempts.keys().next().value;
        if (oldest !== undefined) v2TransientAttempts.delete(oldest);
      }
      v2TransientAttempts.set(input.operationId, next);
      return next;
    }
    const key = retryKey(input.operationId);
    const atMs = now().getTime();
    const atIso = new Date(atMs).toISOString();
    const claim = v1Claim(input);
    const guard = `EXISTS (
      SELECT 1 FROM tf_v1_operations op JOIN tf_v1_resources r ON r.uid = op.resource_uid
      WHERE ${claim.where} AND r.form_url = ?
    )`;
    const guardParams = [...claim.params, options.formUrl];
    const [, updated, selected] = await sql.batch([
      {
        sql: `INSERT OR IGNORE INTO tf_v1_payment_rail_journal (key, value_json, updated_at)
              SELECT ?, json_object('attempts', 0, 'updatedAtMs', ?), ?
              WHERE ${guard}`,
        params: [key, atMs, atIso, ...guardParams],
      },
      {
        sql: `UPDATE tf_v1_payment_rail_journal
              SET value_json = json_object(
                    'attempts',
                    COALESCE(CAST(json_extract(value_json, '$.attempts') AS INTEGER), 0) + 1,
                    'updatedAtMs', ?
                  ),
                  updated_at = ?
              WHERE key = ? AND ${guard}`,
        params: [atMs, atIso, key, ...guardParams],
      },
      {
        sql: "SELECT CAST(json_extract(value_json, '$.attempts') AS INTEGER) AS attempts FROM tf_v1_payment_rail_journal WHERE key = ?",
        params: [key],
      },
    ]);
    if (updated?.changes !== 1) {
      throw new SqlError("unavailable", "artifact claim was lost");
    }
    const attempts = Number(selected?.rows[0]?.attempts);
    if (!Number.isSafeInteger(attempts) || attempts < 1) {
      throw new SqlError("unavailable", "artifact retry counter unavailable");
    }
    return attempts;
  }

  async function clearTransientContinuation(input: V2Execution): Promise<void> {
    if (!v1) {
      v2TransientAttempts.delete(input.operationId);
      return;
    }
    const claim = v1Claim(input);
    await sql.run(
      `DELETE FROM tf_v1_payment_rail_journal
       WHERE key = ? AND EXISTS (
         SELECT 1 FROM tf_v1_operations op JOIN tf_v1_resources r ON r.uid = op.resource_uid
         WHERE ${claim.where} AND r.form_url = ?
       )`,
      [retryKey(input.operationId), ...claim.params, options.formUrl],
    );
  }

  async function owner(uid: string, db: Sql = sql): Promise<OwnerRow | null> {
    return ((await db.query(`SELECT * FROM ${tables.owners} WHERE resource_uid = ?`, [uid]))[0] ??
      null) as OwnerRow | null;
  }

  async function acquire(
    input: V2Execution,
    url: string,
    sha256: string,
    maxBytes: number,
    timeoutMilliseconds?: number,
  ) {
    let supplied: Uint8Array | null;
    try {
      supplied = await source.read({
        principal: input.principal,
        space: input.space,
        url,
        sha256,
        maxBytes,
        ...(timeoutMilliseconds === undefined ? {} : { timeoutMilliseconds }),
      });
    } catch (error) {
      if (error instanceof SqlError) throw error;
      if (error instanceof V2ArtifactSourceError) {
        if (error.code === "too_large") throw new ArtifactTooLargeError();
        if (error.code === "integrity_failure") throw options.invalidArtifact();
        if (error.retryable) throw new ArtifactTransientUnavailableError();
      }
      throw new ArtifactUnavailableError();
    }
    if (!(supplied instanceof Uint8Array)) {
      throw new ArtifactUnavailableError();
    }
    if (supplied.byteLength > maxBytes) {
      throw new ArtifactTooLargeError();
    }
    // The source may own a mutable buffer. Clone before crossing the digest await.
    const bytes = new Uint8Array(supplied);
    if ((await bytesDigest(bytes)) !== `sha256:${sha256}`) throw options.invalidArtifact();
    return bytes;
  }

  async function validFile(
    bytes: Uint8Array,
    sha256: string,
    file: M["files"][number],
  ): Promise<boolean> {
    if (bytes.byteLength > options.limits.fileBytes) return false;
    if ((await bytesDigest(bytes)) !== `sha256:${sha256}`) return false;
    return (await options.validateFile?.(bytes, sha256, file)) ?? true;
  }

  async function heldFile(
    uid: string,
    fileIndex: number,
    file: M["files"][number],
    expectedSize?: number,
    db: Sql = sql,
  ) {
    if (
      expectedSize !== undefined &&
      (!Number.isSafeInteger(expectedSize) ||
        expectedSize < 0 ||
        expectedSize > options.limits.fileBytes)
    )
      return null;
    // D1 materializes BLOBs as arrays of JS numbers. Never ask it to return a
    // whole 16 MiB file (roughly 128 MiB of numbers) in one query.
    const joined = expectedSize === undefined ? null : new Uint8Array(expectedSize);
    const parts: Uint8Array[] = [];
    let size = 0;
    let next = 0;
    let lastLength = CHUNK_BYTES;
    for (;;) {
      const page = await db.query(
        `SELECT chunk_index, bytes FROM ${tables.chunks}
         WHERE resource_uid = ? AND file_index = ? AND chunk_index >= ?
         ORDER BY chunk_index LIMIT ?`,
        [uid, fileIndex, next, CHUNKS_PER_READ],
      );
      for (const chunk of page) {
        if (chunk.chunk_index !== next || lastLength !== CHUNK_BYTES) return null;
        const bytes = asBytes(chunk.bytes);
        if (bytes.byteLength > CHUNK_BYTES || (bytes.byteLength === 0 && next !== 0)) return null;
        if (size + bytes.byteLength > (expectedSize ?? options.limits.fileBytes)) return null;
        if (joined) joined.set(bytes, size);
        else parts.push(bytes);
        size += bytes.byteLength;
        lastLength = bytes.byteLength;
        next += 1;
      }
      if (page.length < CHUNKS_PER_READ) break;
    }
    if (next === 0 || (expectedSize !== undefined && size !== expectedSize)) return null;
    const bytes = joined ?? new Uint8Array(size);
    if (!joined) {
      let offset = 0;
      for (const part of parts) {
        bytes.set(part, offset);
        offset += part.byteLength;
      }
    }
    return (await validFile(bytes, file.sha256, file)) ? bytes : null;
  }

  async function chunkPrefix(
    uid: string,
    fileIndex: number,
    length: number,
    db: Sql = sql,
  ): Promise<number> {
    const row = (
      await db.query(
        `SELECT COUNT(*) AS count, MAX(chunk_index) AS last_index,
           COALESCE(SUM(length(bytes)), 0) AS total_bytes
         FROM ${tables.chunks} WHERE resource_uid = ? AND file_index = ?`,
        [uid, fileIndex],
      )
    )[0];
    const count = row?.count;
    const required = Math.max(1, Math.ceil(length / CHUNK_BYTES));
    if (
      typeof count !== "number" ||
      count < 0 ||
      count > required ||
      (count > 0 && row?.last_index !== count - 1) ||
      row?.total_bytes !== Math.min(count * CHUNK_BYTES, length)
    ) {
      throw options.invalidArtifact();
    }
    return count;
  }

  async function stageBatch(
    input: V2Execution,
    fileIndex: number,
    bytes: Uint8Array,
    firstChunk: number,
    db: Sql = sql,
  ): Promise<number> {
    const required = Math.max(1, Math.ceil(bytes.byteLength / CHUNK_BYTES));
    const count = Math.min(CHUNKS_PER_WRITE, required - firstChunk);
    if (count <= 0) return firstChunk;
    const params: (string | number | ArrayBuffer)[] = [];
    for (let i = 0; i < count; i += 1) {
      const chunkIndex = firstChunk + i;
      const offset = chunkIndex * CHUNK_BYTES;
      params.push(
        input.resourceUid,
        fileIndex,
        chunkIndex,
        exactBuffer(bytes.subarray(offset, Math.min(offset + CHUNK_BYTES, bytes.byteLength))),
        input.operationId,
        input.leaseToken,
      );
    }
    await db.run(
      `INSERT OR IGNORE INTO ${tables.chunks}
         (resource_uid, file_index, chunk_index, bytes, operation_id, lease_token)
       VALUES ${Array.from({ length: count }, () => "(?, ?, ?, ?, ?, ?)").join(", ")}`,
      params,
    );
    return firstChunk + count;
  }

  async function ensureManifest(
    input: Pick<V2Execution, "resourceUid" | "spec">,
    mayAcquire = true,
    acquisition?: V2Execution,
    db: Sql = sql,
    timeoutMilliseconds?: number,
  ) {
    const spec = options.parseSpec(input.spec);
    let current = await owner(input.resourceUid, db);
    if (!current) {
      if (!mayAcquire || !acquisition) throw options.invalidArtifact();
      const bytes = await acquire(
        acquisition,
        spec.artifact.url,
        spec.artifact.sha256,
        options.limits.manifestBytes,
        timeoutMilliseconds,
      );
      options.parseManifest(bytes);
      const [, selected] = await db.batch([
        {
          sql: tables.hasFormUrl
            ? `INSERT OR IGNORE INTO ${tables.owners}
                 (resource_uid, form_url, manifest_sha256, manifest_bytes,
                  staged_operation_id, staged_lease_token, state)
               VALUES (?, ?, ?, ?, ?, ?, 'staging')`
            : `INSERT OR IGNORE INTO ${tables.owners}
                 (resource_uid, manifest_sha256, manifest_bytes,
                  staged_operation_id, staged_lease_token, state)
               VALUES (?, ?, ?, ?, ?, 'staging')`,
          params: [
            input.resourceUid,
            ...(tables.hasFormUrl ? [options.formUrl] : []),
            spec.artifact.sha256,
            exactBuffer(bytes),
            acquisition.operationId,
            acquisition.leaseToken,
          ],
        },
        {
          sql: `SELECT * FROM ${tables.owners} WHERE resource_uid = ?`,
          params: [input.resourceUid],
        },
      ]);
      current = (selected?.rows[0] ?? null) as OwnerRow | null;
    }
    if (
      !current ||
      current.manifest_sha256 !== spec.artifact.sha256 ||
      (tables.hasFormUrl && current.form_url !== options.formUrl)
    ) {
      throw options.invalidArtifact();
    }
    const manifestBytes = asBytes(current.manifest_bytes);
    if ((await bytesDigest(manifestBytes)) !== `sha256:${spec.artifact.sha256}`) {
      throw options.invalidArtifact();
    }
    return { current, manifestBytes, manifest: options.parseManifest(manifestBytes) };
  }

  async function ensureFiles(
    input: Pick<V2Execution, "resourceUid" | "spec">,
    manifest: M,
  ): Promise<readonly Uint8Array[]> {
    if (manifest.files.length === 0) throw options.invalidManifest();
    const held: Uint8Array[] = [];
    let total = 0;
    let fileIndex = 0;
    let nextChunk = 0;
    let lastLength = CHUNK_BYTES;
    let parts: Uint8Array[] = [];
    let fileSize = 0;
    let cursorFile = 0;
    let cursorChunk = 0;

    async function finishCurrentFile(): Promise<void> {
      const file = manifest.files[fileIndex];
      if (!file) throw options.invalidManifest();
      if (parts.length === 0) throw options.invalidArtifact();
      const bytes = new Uint8Array(fileSize);
      let offset = 0;
      for (const part of parts) {
        bytes.set(part, offset);
        offset += part.byteLength;
      }
      if (!(await validFile(bytes, file.sha256, file))) throw options.invalidArtifact();
      held.push(bytes);
      fileIndex += 1;
      nextChunk = 0;
      lastLength = CHUNK_BYTES;
      parts = [];
      fileSize = 0;
    }

    for (;;) {
      const page = await sql.query(
        `SELECT chunk_index, bytes, file_index FROM ${tables.chunks}
         WHERE resource_uid = ? AND (file_index > ? OR (file_index = ? AND chunk_index >= ?))
         ORDER BY file_index, chunk_index LIMIT ?`,
        [input.resourceUid, cursorFile, cursorFile, cursorChunk, OBSERVE_CHUNKS_PER_READ],
      );
      for (const row of page) {
        const index = row.file_index;
        const chunkIndex = row.chunk_index;
        if (!Number.isSafeInteger(index) || !Number.isSafeInteger(chunkIndex)) {
          throw options.invalidArtifact();
        }
        if (index !== fileIndex) {
          if (index !== fileIndex + 1) throw options.invalidArtifact();
          await finishCurrentFile();
        }
        if (index >= manifest.files.length) throw options.invalidArtifact();
        if (chunkIndex !== nextChunk || lastLength !== CHUNK_BYTES) {
          throw options.invalidArtifact();
        }
        const bytes = asBytes(row.bytes);
        if (bytes.byteLength > CHUNK_BYTES || (bytes.byteLength === 0 && nextChunk !== 0)) {
          throw options.invalidArtifact();
        }
        fileSize += bytes.byteLength;
        total += bytes.byteLength;
        if (fileSize > options.limits.fileBytes || total > options.limits.aggregateBytes) {
          throw options.invalidArtifact();
        }
        parts.push(bytes);
        lastLength = bytes.byteLength;
        nextChunk += 1;
        cursorFile = index;
        cursorChunk = chunkIndex + 1;
      }
      if (page.length < OBSERVE_CHUNKS_PER_READ) break;
    }
    await finishCurrentFile();
    if (fileIndex !== manifest.files.length || held.length !== manifest.files.length) {
      throw options.invalidArtifact();
    }
    return held;
  }

  async function progress(input: V2Execution, fileCount: number, db: Sql): Promise<ProgressRow> {
    const [, selected] = await db.batch([
      {
        sql: `INSERT OR IGNORE INTO ${progressTable}
                (operation_id, resource_uid, form_url, lease_token) VALUES (?, ?, ?, ?)`,
        params: [input.operationId, input.resourceUid, options.formUrl, input.leaseToken],
      },
      {
        sql: `SELECT * FROM ${progressTable} WHERE operation_id = ?`,
        params: [input.operationId],
      },
    ]);
    let row = selected?.rows[0] as ProgressRow | undefined;
    if (!row || row.resource_uid !== input.resourceUid || row.form_url !== options.formUrl) {
      throw new SqlError("unavailable", "artifact progress is unavailable");
    }
    if (row.lease_token !== input.leaseToken) {
      const rotated = await db.run(
        `UPDATE ${progressTable} SET lease_token = ?
         WHERE operation_id = ? AND lease_token = ?`,
        [input.leaseToken, input.operationId, row.lease_token],
      );
      if (rotated.changes !== 1) throw new SqlError("unavailable", "artifact claim was lost");
      row = { ...row, lease_token: input.leaseToken };
    }
    const sizes = JSON.parse(row.file_sizes_json) as unknown;
    if (
      !Array.isArray(sizes) ||
      row.next_file_index > fileCount ||
      sizes.length !== row.next_file_index ||
      !sizes.every(
        (size) => Number.isSafeInteger(size) && size >= 0 && size <= options.limits.fileBytes,
      ) ||
      sizes.reduce<number>((sum, size) => sum + size, 0) !== row.total_bytes ||
      row.total_bytes > options.limits.aggregateBytes
    ) {
      throw options.invalidArtifact();
    }
    return row;
  }

  function beginFileStatement(
    input: V2Execution,
    row: ProgressRow,
    fileSha256: string,
    size: number,
  ): { readonly statement: SqlStatement; readonly next: ProgressRow } {
    if (size > options.limits.fileBytes || row.total_bytes + size > options.limits.aggregateBytes) {
      throw options.invalidArtifact();
    }
    return {
      statement: {
        sql: `UPDATE ${progressTable}
         SET current_file_bytes = ?, current_file_sha256 = ?
         WHERE operation_id = ? AND lease_token = ? AND next_file_index = ?
           AND current_file_bytes IS NULL`,
        params: [size, fileSha256, input.operationId, input.leaseToken, row.next_file_index],
      },
      next: { ...row, current_file_bytes: size, current_file_sha256: fileSha256 },
    };
  }

  async function beginFile(
    input: V2Execution,
    row: ProgressRow,
    fileSha256: string,
    size: number,
    db: Sql,
  ): Promise<ProgressRow> {
    const { statement, next } = beginFileStatement(input, row, fileSha256, size);
    const written = await db.run(statement.sql, statement.params);
    if (written.changes !== 1) throw new SqlError("unavailable", "artifact claim was lost");
    return next;
  }

  function finishFileStatement(
    input: V2Execution,
    row: ProgressRow,
  ): { readonly statement: SqlStatement; readonly next: ProgressRow } {
    const size = row.current_file_bytes;
    if (size === null) throw options.invalidArtifact();
    const sizes = JSON.parse(row.file_sizes_json) as number[];
    const updated: ProgressRow = {
      ...row,
      next_file_index: row.next_file_index + 1,
      current_file_bytes: null,
      current_file_sha256: null,
      file_sizes_json: JSON.stringify([...sizes, size]),
      total_bytes: row.total_bytes + size,
    };
    return {
      statement: {
        sql: `UPDATE ${progressTable} SET next_file_index = ?,
           current_file_bytes = NULL, current_file_sha256 = NULL,
           file_sizes_json = ?, total_bytes = ?
         WHERE operation_id = ? AND lease_token = ? AND next_file_index = ?
           AND current_file_bytes = ?`,
        params: [
          updated.next_file_index,
          updated.file_sizes_json,
          updated.total_bytes,
          input.operationId,
          input.leaseToken,
          row.next_file_index,
          size,
        ],
      },
      next: updated,
    };
  }

  async function finishFile(input: V2Execution, row: ProgressRow, db: Sql): Promise<ProgressRow> {
    const { statement, next } = finishFileStatement(input, row);
    const written = await db.run(statement.sql, statement.params);
    if (written.changes !== 1) throw new SqlError("unavailable", "artifact claim was lost");
    return next;
  }

  function stageSingleChunkStatement(
    input: V2Execution,
    fileIndex: number,
    bytes: Uint8Array,
  ): SqlStatement {
    return {
      sql: `INSERT OR IGNORE INTO ${tables.chunks}
         (resource_uid, file_index, chunk_index, bytes, operation_id, lease_token)
       VALUES (?, ?, 0, ?, ?, ?)`,
      params: [
        input.resourceUid,
        fileIndex,
        exactBuffer(bytes),
        input.operationId,
        input.leaseToken,
      ],
    };
  }

  function readSingleChunkStatement(uid: string, fileIndex: number): SqlStatement {
    return {
      sql: `SELECT chunk_index, bytes FROM ${tables.chunks}
       WHERE resource_uid = ? AND file_index = ?
       ORDER BY chunk_index LIMIT 2`,
      params: [uid, fileIndex],
    };
  }

  async function verify(input: V2Execution, mayAcquire = true): Promise<V2BackendResult> {
    const passStartMs = now().getTime();
    const passDeadlineMs = passStartMs + maxVerifyPassWallClockMs;
    let remainingSql = VERIFY_SQL_STATEMENTS_PER_PASS;
    const spend = (statements = 1) => {
      if (remainingSql < statements) throw new WorkBudgetExhausted();
      remainingSql -= statements;
    };
    const db: Sql = {
      query(statement, params) {
        spend();
        return sql.query(statement, params);
      },
      run(statement, params) {
        spend();
        return sql.run(statement, params);
      },
      batch(statements) {
        spend(statements.length);
        return sql.batch(statements);
      },
    };
    const { current, manifestBytes, manifest } = await ensureManifest(
      input,
      mayAcquire,
      input,
      db,
      maxVerifyPassWallClockMs,
    );
    const observedFiles = current.observation_json
      ? (JSON.parse(current.observation_json) as { files?: readonly { byteSize?: number }[] }).files
      : undefined;
    let checkpoint = await progress(input, manifest.files.length, db);
    // Pipelined single-chunk file whose chunk 0 is already committed and
    // verified by readback; its finishFile UPDATE is folded into the next
    // file's atomic batch or flushed at pass/manifest completion.
    let pendingFinish: ProgressRow | null = null;
    const flushPendingFinish = async (): Promise<void> => {
      if (pendingFinish === null) return;
      await finishFile(input, pendingFinish, db);
      pendingFinish = null;
    };
    let advanced = 0;
    let chunkWrites = 0;
    while (checkpoint.next_file_index < manifest.files.length) {
      if (advanced >= FILES_PER_PASS || chunkWrites >= CHUNK_WRITES_PER_PASS) {
        await flushPendingFinish();
        return { kind: "continue" };
      }
      const index = checkpoint.next_file_index;
      const file = manifest.files[index];
      if (!file) throw options.invalidManifest();
      if (checkpoint.current_file_bytes !== null && checkpoint.current_file_sha256 !== file.sha256)
        throw options.invalidArtifact();

      let bytes: Uint8Array | null = null;
      if (checkpoint.current_file_bytes !== null) {
        const count = await chunkPrefix(
          input.resourceUid,
          index,
          checkpoint.current_file_bytes,
          db,
        );
        const required = Math.max(1, Math.ceil(checkpoint.current_file_bytes / CHUNK_BYTES));
        if (count === required) {
          bytes = await heldFile(input.resourceUid, index, file, checkpoint.current_file_bytes, db);
          if (!bytes) throw options.invalidArtifact();
        }
      } else if (current.state === "verified") {
        await flushPendingFinish();
        const recordedSize = observedFiles?.[index]?.byteSize;
        bytes = await heldFile(
          input.resourceUid,
          index,
          file,
          Number.isSafeInteger(recordedSize) &&
            recordedSize !== undefined &&
            recordedSize >= 0 &&
            recordedSize <= options.limits.fileBytes
            ? recordedSize
            : undefined,
          db,
        );
        if (!bytes) throw options.invalidArtifact();
        checkpoint = await beginFile(input, checkpoint, file.sha256, bytes.byteLength, db);
      }
      if (!bytes) {
        if (!mayAcquire) throw options.invalidArtifact();
        if (current.state === "verified") throw options.invalidArtifact();
        const remainingPassMs = passDeadlineMs - now().getTime();
        if (remainingPassMs <= minVerifyAcquireBudgetMs) {
          if (pendingFinish !== null && remainingSql >= 1) {
            await flushPendingFinish();
          }
          return { kind: "continue", yieldSlice: true };
        }
        const remaining = options.limits.aggregateBytes - checkpoint.total_bytes;
        const sourceBytes = await acquire(
          input,
          file.url,
          file.sha256,
          Math.min(options.limits.fileBytes, remaining),
          remainingPassMs,
        );
        if (!(await validFile(sourceBytes, file.sha256, file))) throw options.invalidArtifact();
        if (checkpoint.current_file_bytes === null && sourceBytes.byteLength <= CHUNK_BYTES) {
          const batchSize = pendingFinish !== null ? 4 : 3;
          if (remainingSql < batchSize) {
            if (pendingFinish !== null && remainingSql >= 1) {
              await flushPendingFinish();
            }
            return { kind: "continue" };
          }
          const begin = beginFileStatement(input, checkpoint, file.sha256, sourceBytes.byteLength);
          const chunkInsert = stageSingleChunkStatement(input, index, sourceBytes);
          const chunkRead = readSingleChunkStatement(input.resourceUid, index);
          const results = await db.batch(
            pendingFinish !== null
              ? [
                  finishFileStatement(input, pendingFinish).statement,
                  begin.statement,
                  chunkInsert,
                  chunkRead,
                ]
              : [begin.statement, chunkInsert, chunkRead],
          );
          const offset = pendingFinish !== null ? 1 : 0;
          if (pendingFinish !== null && results[0]?.changes !== 1) {
            throw new SqlError("unavailable", "artifact claim was lost");
          }
          if (results[offset]?.changes !== 1) {
            throw new SqlError("unavailable", "artifact claim was lost");
          }
          const readResult = results[offset + 2];
          const readRow = readResult?.rows[0];
          if (
            readResult?.rows.length !== 1 ||
            readRow?.chunk_index !== 0 ||
            !sameBytes(asBytes(readRow.bytes), sourceBytes)
          ) {
            throw options.invalidArtifact();
          }
          pendingFinish = begin.next;
          checkpoint = finishFileStatement(input, begin.next).next;
          advanced += 1;
          continue;
        }
        await flushPendingFinish();
        if (checkpoint.current_file_bytes === null) {
          checkpoint = await beginFile(input, checkpoint, file.sha256, sourceBytes.byteLength, db);
        } else if (checkpoint.current_file_bytes !== sourceBytes.byteLength) {
          throw options.invalidArtifact();
        }
        let nextChunk = await chunkPrefix(input.resourceUid, index, sourceBytes.byteLength, db);
        const required = Math.max(1, Math.ceil(sourceBytes.byteLength / CHUNK_BYTES));
        while (nextChunk < required && chunkWrites < CHUNK_WRITES_PER_PASS) {
          nextChunk = await stageBatch(input, index, sourceBytes, nextChunk, db);
          chunkWrites += 1;
        }
        if (nextChunk < required) return { kind: "continue" };
        bytes = await heldFile(input.resourceUid, index, file, sourceBytes.byteLength, db);
        if (!bytes || !sameBytes(bytes, sourceBytes)) throw options.invalidArtifact();
      }
      checkpoint = await finishFile(input, checkpoint, db);
      advanced += 1;
    }
    const result = await options.projectVerified({
      spec: input.spec,
      manifestBytes,
      fileSizes: JSON.parse(checkpoint.file_sizes_json) as number[],
    });
    const observedJson = canonicalJson(result.observed);
    if (current.state === "verified") {
      await flushPendingFinish();
      if (current.observation_json !== observedJson) throw options.invalidArtifact();
      if (!v1) v2TransientAttempts.delete(input.operationId);
    } else {
      const finalizeStatement: SqlStatement = {
        sql: `UPDATE ${tables.owners} SET state = 'verified', observation_json = ?,
           verified_operation_id = ?, verified_lease_token = ?
         WHERE resource_uid = ? AND state = 'staging'`,
        params: [observedJson, input.operationId, input.leaseToken, input.resourceUid],
      };
      const clearRetryStatement: SqlStatement | null = v1
        ? {
            sql: "DELETE FROM tf_v1_payment_rail_journal WHERE key = ?",
            params: [retryKey(input.operationId)],
          }
        : null;
      if (pendingFinish !== null) {
        const needed = clearRetryStatement ? 3 : 2;
        if (remainingSql < needed) {
          if (remainingSql >= 1) await flushPendingFinish();
          return { kind: "continue" };
        }
        const [finished, finalized] = await db.batch(
          clearRetryStatement
            ? [
                finishFileStatement(input, pendingFinish).statement,
                finalizeStatement,
                clearRetryStatement,
              ]
            : [finishFileStatement(input, pendingFinish).statement, finalizeStatement],
        );
        if (finished?.changes !== 1) {
          throw new SqlError("unavailable", "artifact claim was lost");
        }
        if (finalized?.changes !== 1) {
          throw new SqlError("unavailable", "custody finalization not confirmed");
        }
        pendingFinish = null;
      } else if (clearRetryStatement) {
        if (remainingSql < 2) return { kind: "continue" };
        const [finalized] = await db.batch([finalizeStatement, clearRetryStatement]);
        if (finalized?.changes !== 1) {
          throw new SqlError("unavailable", "custody finalization not confirmed");
        }
      } else {
        const written = await db.run(finalizeStatement.sql, finalizeStatement.params);
        if (written.changes !== 1) {
          throw new SqlError("unavailable", "custody finalization not confirmed");
        }
      }
      if (!v1) v2TransientAttempts.delete(input.operationId);
    }
    return {
      kind: "complete",
      observed: JSON.parse(observedJson) as JsonObject,
      output: JSON.parse(canonicalJson(result.output)) as JsonObject,
    };
  }

  // v1 has no caller-selected Space. Its native bridge uses the organization
  // identifier (or the unchanged principal for other principal kinds).
  const v1Space = (principal: string) => principal.replace(/^org:/, "");

  // The v1 Host pins the bridged backend and physical target together in
  // backend_id. Its target_key is the immutable Resource UID.
  function v1Claim(input: V2Execution) {
    if (input.space !== v1Space(input.principal)) throw denied();
    const where = `op.id = ? AND op.lease_token = ? AND op.status = 'pending'
        AND op.dispatch_possible = 1 AND op.lease_until_ms > ?
        AND op.action = ? AND op.generation = ? AND op.backend_key = ?
        AND op.resource_uid = ? AND op.principal = ?
        AND r.principal = op.principal AND r.name = ? AND r.form_url = ?
        AND r.backend_id = ? AND r.target_key = r.uid
        AND r.busy_operation = op.id AND r.last_operation = op.id
        AND r.generation = op.generation AND r.deleted_at IS NULL
        AND r.spec_json = op.accepted_spec_json`;
    const params = [
      input.operationId,
      input.leaseToken,
      now().getTime(),
      input.action,
      input.generation,
      input.backendKey,
      input.resourceUid,
      input.principal,
      input.name,
      input.form,
      JSON.stringify(["v2", input.backendId, input.targetKey]),
    ];
    return { where, params };
  }

  async function release(input: V2Execution): Promise<V2BackendResult> {
    if (v1) {
      const claim = v1Claim(input);
      await sql.run(
        `DELETE FROM ${tables.owners} WHERE resource_uid = ? AND form_url = ? AND EXISTS (
           SELECT 1 FROM tf_v1_operations op JOIN tf_v1_resources r ON r.uid = op.resource_uid
           WHERE ${claim.where} AND r.form_url = ? AND r.phase = 'deleting'
             AND op.action = 'delete' AND op.lease_until_ms >
               CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER))`,
        [input.resourceUid, options.formUrl, ...claim.params, options.formUrl],
      );
    } else {
      await sql.run(
        `DELETE FROM ${tables.owners}
       WHERE resource_uid = ? ${tables.hasFormUrl ? "AND form_url = ?" : ""} AND EXISTS (
         SELECT 1 FROM tf_v2_operations op JOIN tf_v2_resources r ON r.uid = op.resource_uid
         WHERE op.id = ? AND op.lease_token = ? AND op.status = 'reconciling'
           AND op.action = 'delete' AND r.uid = ? AND r.busy_operation = op.id
           AND r.generation = op.generation AND r.backend_id = op.backend_id
           AND r.target_key = op.target_key)`,
        [
          input.resourceUid,
          ...(tables.hasFormUrl ? [options.formUrl] : []),
          input.operationId,
          input.leaseToken,
          input.resourceUid,
        ],
      );
    }
    if (await owner(input.resourceUid)) {
      throw new SqlError("unavailable", "custody release unconfirmed");
    }
    return { kind: "complete", observed: {}, output: {} };
  }

  const denied = () => new SqlError("unavailable", "verified artifact is unavailable");

  async function heldVerified(
    targetResourceUid: string,
    targetSpec: JsonObject,
    targetObserved: JsonObject,
  ): Promise<SqlArtifactCustodyRead<M>> {
    const heldInput = { resourceUid: targetResourceUid, spec: targetSpec };
    const { current, manifestBytes, manifest } = await ensureManifest(heldInput, false);
    if (current.state !== "verified" || !current.observation_json) throw denied();
    const files = await ensureFiles(heldInput, manifest);
    const result = await options.validatePayload({
      spec: targetSpec,
      manifestBytes,
      fileBytes: files,
    });
    const observedJson = canonicalJson(result.observed);
    if (
      current.observation_json !== observedJson ||
      canonicalJson(targetObserved) !== observedJson
    ) {
      throw denied();
    }
    return {
      manifest,
      manifestBytes: new Uint8Array(manifestBytes),
      files: files.map((bytes) => new Uint8Array(bytes)),
      observed: JSON.parse(observedJson) as JsonObject,
    };
  }

  function acceptedAuthorization(input: {
    readonly execution: V2Execution;
    readonly targetResourceUid: string;
  }): () => Promise<Row> {
    const { execution, targetResourceUid } = input;
    if (!targetResourceUid) throw denied();

    const authorizationRow = async (): Promise<Row> => {
      let candidate: Row | undefined;
      try {
        const nowMs = now().getTime();
        if (!Number.isFinite(nowMs)) throw denied();
        if (v1) {
          const claim = v1Claim(execution);
          candidate = (
            await sql.query(
              `SELECT op.accepted_spec_json, op.lease_until_ms,
                      target.spec_json AS target_spec_json, target.observed_json AS target_observed_json,
                      owner.state AS owner_state, owner.observation_json AS owner_observation_json
               FROM tf_v1_operations op JOIN tf_v1_resources r ON r.uid = op.resource_uid
               JOIN tf_v1_resource_references ref ON ref.source_uid = r.uid
                 AND ref.principal = r.principal AND ref.ref_set IN ('confirmed','pending')
                 AND (ref.ref_set = 'pending' OR r.confirmed_spec_json = op.accepted_spec_json)
               JOIN tf_v1_resources target ON target.uid = ref.target_uid AND target.principal = r.principal
               JOIN ${tables.owners} owner ON owner.resource_uid = target.uid
               WHERE ${claim.where} AND op.action IN ('create','update') AND r.phase = 'pending'
                 AND target.uid = ? AND target.form_url = ? AND target.deleted_at IS NULL
                 AND target.phase = 'idle' AND target.busy_operation IS NULL
                 AND target.confirmed_generation = target.generation
                 AND target.confirmed_spec_json = target.spec_json
                 AND owner.form_url = target.form_url AND owner.state = 'verified'`,
              [...claim.params, targetResourceUid, options.formUrl],
            )
          )[0];
        } else {
          candidate = (
            await sql.query(
              `SELECT op.accepted_spec_json, op.lease_until_ms,
                target.spec_json AS target_spec_json,
                target.observed_json AS target_observed_json,
                owner.state AS owner_state, owner.observation_json AS owner_observation_json
         FROM tf_v2_operations op
         JOIN tf_v2_resources consumer ON consumer.uid = op.resource_uid
         JOIN tf_v2_operation_reference_sets accepted_set
           ON accepted_set.operation_id = op.id AND accepted_set.sealed = 1
         JOIN tf_v2_operation_references accepted_ref
           ON accepted_ref.operation_id = op.id AND accepted_ref.target_uid = ?
         JOIN tf_v2_resource_references active_ref
           ON active_ref.target_uid = accepted_ref.target_uid
          AND active_ref.referrer_uid = consumer.uid
         JOIN tf_v2_resources target ON target.uid = accepted_ref.target_uid
         JOIN ${tables.owners} owner ON owner.resource_uid = target.uid
         WHERE op.id = ? AND op.lease_token = ? AND op.status = 'reconciling'
           AND op.dispatch_possible = 1 AND op.lease_until_ms > ?
           AND op.action IN ('create', 'update') AND op.action = ?
           AND op.resource_uid = ? AND op.principal = ? AND op.generation = ?
           AND op.backend_key = ? AND op.backend_id = ? AND op.target_key = ?
           AND consumer.principal = op.principal AND consumer.form_url = ?
           AND consumer.space = ? AND consumer.name = ?
           AND consumer.backend_id = op.backend_id AND consumer.target_key = op.target_key
           AND consumer.busy_operation = op.id AND consumer.last_operation = op.id
           AND consumer.generation = op.generation AND consumer.deleted_at IS NULL
           AND consumer.spec_json = op.accepted_spec_json
           AND accepted_ref.form_url = ?
           AND (accepted_ref.target_spec_path IS NULL OR
                json_extract(target.spec_json, accepted_ref.target_spec_path) =
                  accepted_ref.target_spec_equals)
           AND target.principal = op.principal AND target.space = consumer.space
           AND target.form_url = ? AND target.deleted_at IS NULL
           AND target.busy_operation IS NULL AND target.phase = 'idle'
           AND target.generation = target.observed_generation
           AND owner.state = 'verified'
           ${tables.hasFormUrl ? "AND owner.form_url = target.form_url" : ""}`,
              [
                targetResourceUid,
                execution.operationId,
                execution.leaseToken,
                nowMs,
                execution.action,
                execution.resourceUid,
                execution.principal,
                execution.generation,
                execution.backendKey,
                execution.backendId,
                execution.targetKey,
                execution.form,
                execution.space,
                execution.name,
                options.formUrl,
                options.formUrl,
              ],
            )
          )[0];
        }
      } catch {
        throw denied();
      }
      if (candidate?.owner_state !== "verified") throw denied();
      const freshNowMs = now().getTime();
      if (
        !Number.isFinite(freshNowMs) ||
        typeof candidate.lease_until_ms !== "number" ||
        candidate.lease_until_ms <= freshNowMs
      )
        throw denied();
      return candidate;
    };
    return authorizationRow;
  }

  async function readVerified(input: {
    readonly execution: V2Execution;
    readonly targetResourceUid: string;
  }): Promise<SqlArtifactCustodyRead<M>> {
    const { execution, targetResourceUid } = input;
    const authorizationRow = acceptedAuthorization(input);
    const candidate = await authorizationRow();

    try {
      const acceptedSpec = JSON.parse(String(candidate.accepted_spec_json)) as JsonObject;
      if (canonicalJson(acceptedSpec) !== canonicalJson(execution.spec)) throw denied();
      const targetSpec = JSON.parse(String(candidate.target_spec_json)) as JsonObject;
      const targetObserved = JSON.parse(String(candidate.target_observed_json)) as JsonObject;
      const read = await heldVerified(targetResourceUid, targetSpec, targetObserved);
      const finalAuthorization = await authorizationRow();
      if (
        finalAuthorization.accepted_spec_json !== candidate.accepted_spec_json ||
        finalAuthorization.target_spec_json !== candidate.target_spec_json ||
        finalAuthorization.target_observed_json !== candidate.target_observed_json ||
        finalAuthorization.owner_observation_json !== candidate.owner_observation_json
      ) {
        throw denied();
      }
      return read;
    } catch {
      throw denied();
    }
  }

  async function openAcceptedUnverified(input: {
    readonly execution: V2Execution;
    readonly targetResourceUid: string;
  }): Promise<SqlArtifactCustodyUnverified<M>> {
    const authorizationRow = acceptedAuthorization(input);
    const candidate = await authorizationRow();
    try {
      const acceptedSpec = JSON.parse(String(candidate.accepted_spec_json)) as JsonObject;
      if (canonicalJson(acceptedSpec) !== canonicalJson(input.execution.spec)) throw denied();
      const current = async () => {
        try {
          const fresh = await authorizationRow();
          return (
            fresh.accepted_spec_json === candidate.accepted_spec_json &&
            fresh.target_spec_json === candidate.target_spec_json &&
            fresh.target_observed_json === candidate.target_observed_json &&
            fresh.owner_observation_json === candidate.owner_observation_json
          );
        } catch {
          return false;
        }
      };
      return await openHeldUnverified({
        targetResourceUid: input.targetResourceUid,
        principal: input.execution.principal,
        space: input.execution.space,
        expectedSpec: JSON.parse(String(candidate.target_spec_json)) as JsonObject,
        expectedObserved: JSON.parse(String(candidate.target_observed_json)) as JsonObject,
        stillAuthorized: current,
      });
    } catch {
      throw denied();
    }
  }

  function heldAuthorization(input: SqlArtifactCustodyHeldInput) {
    if (v1 && input.space !== v1Space(input.principal)) throw denied();
    const expectedSpecJson = canonicalJson(input.expectedSpec);
    const expectedObservedJson = canonicalJson(input.expectedObserved);
    const params = v1
      ? [input.targetResourceUid, input.principal, options.formUrl]
      : [
          input.targetResourceUid,
          input.principal,
          input.space,
          options.formUrl,
          expectedSpecJson,
          expectedObservedJson,
        ];
    const fromWhere = v1
      ? `FROM tf_v1_resources target JOIN ${tables.owners} owner ON owner.resource_uid = target.uid
         WHERE target.uid = ? AND target.principal = ? AND target.form_url = ?
           AND target.deleted_at IS NULL AND target.busy_operation IS NULL AND target.phase = 'idle'
           AND target.confirmed_generation = target.generation AND target.spec_json = target.confirmed_spec_json
           AND owner.form_url = target.form_url AND owner.state = 'verified'`
      : `FROM tf_v2_resources target
           JOIN tf_v2_operations settled ON settled.id = target.last_operation
           JOIN ${tables.owners} owner ON owner.resource_uid = target.uid
           WHERE target.uid = ? AND target.principal = ? AND target.space = ?
             AND target.form_url = ? AND target.deleted_at IS NULL
             AND target.busy_operation IS NULL AND target.phase = 'idle'
             AND target.generation = target.observed_generation
             AND settled.resource_uid = target.uid AND settled.principal = target.principal
             AND settled.generation = target.generation
             AND settled.status = 'succeeded' AND settled.effect = 'complete'
             AND target.spec_json = ? AND target.observed_json = ?
             AND owner.state = 'verified'
             ${tables.hasFormUrl ? "AND owner.form_url = target.form_url" : ""}
             AND owner.observation_json = target.observed_json`;
    const row = async (): Promise<Row> => {
      const found = (
        await sql.query(
          `SELECT target.uid, target.generation, target.last_operation,
              target.spec_json, target.observed_json, owner.observation_json,
              owner.manifest_sha256, owner.verified_operation_id,
              length(owner.manifest_bytes) AS manifest_byte_size
           ${fromWhere} LIMIT 1`,
          params,
        )
      )[0];
      if (!found) throw denied();
      // The v1 store retains accepted JSON order. Compare JSON values with
      // the caller's exact snapshot, including the independently held owner.
      if (
        v1 &&
        (canonicalJson(JSON.parse(String(found.spec_json))) !== expectedSpecJson ||
          canonicalJson(JSON.parse(String(found.observed_json))) !== expectedObservedJson ||
          found.observation_json !== expectedObservedJson)
      )
        throw denied();
      return found;
    };
    return { params, fromWhere, row };
  }

  async function readHeldVerified(
    input: SqlArtifactCustodyHeldInput,
  ): Promise<SqlArtifactCustodyRead<M>> {
    if (!input.targetResourceUid) throw denied();
    try {
      const authorizationRow = heldAuthorization(input).row;
      if (!(await input.stillAuthorized())) throw denied();
      const before = await authorizationRow();
      const read = await heldVerified(
        input.targetResourceUid,
        input.expectedSpec,
        input.expectedObserved,
      );
      const after = await authorizationRow();
      if (canonicalJson(before) !== canonicalJson(after)) throw denied();
      if (!(await input.stillAuthorized())) throw denied();
      return read;
    } catch {
      throw denied();
    }
  }

  async function openHeldUnverified(
    input: SqlArtifactCustodyHeldInput,
  ): Promise<SqlArtifactCustodyUnverified<M>> {
    if (!input.targetResourceUid) throw denied();
    try {
      // Neither the caller's objects nor a previously returned descriptor are authority.
      const scoped: SqlArtifactCustodyHeldInput = {
        ...input,
        expectedSpec: JSON.parse(canonicalJson(input.expectedSpec)) as JsonObject,
        expectedObserved: JSON.parse(canonicalJson(input.expectedObserved)) as JsonObject,
      };
      const authorization = heldAuthorization(scoped);
      if (!(await scoped.stillAuthorized())) throw denied();
      const initial = await authorization.row();
      if (
        !Number.isSafeInteger(initial.generation) ||
        typeof initial.last_operation !== "string" ||
        typeof initial.verified_operation_id !== "string" ||
        typeof initial.manifest_sha256 !== "string"
      )
        throw denied();
      // v1 stores JSON in receipt order. Pin the actual stored strings for
      // each chunk query after the initial semantic comparison.
      const fromWhere = v1
        ? `${authorization.fromWhere} AND target.spec_json = ? AND target.observed_json = ? AND owner.observation_json = ?`
        : authorization.fromWhere;
      const params = v1
        ? [
            ...authorization.params,
            String(initial.spec_json),
            String(initial.observed_json),
            String(initial.observation_json),
          ]
        : authorization.params;
      const pinned = [
        initial.generation as number,
        initial.last_operation,
        initial.verified_operation_id,
        initial.manifest_sha256,
      ];
      const { current, manifestBytes, manifest } = await ensureManifest(
        { resourceUid: scoped.targetResourceUid, spec: scoped.expectedSpec },
        false,
      );
      if (
        current.state !== "verified" ||
        current.observation_json !== canonicalJson(scoped.expectedObserved)
      ) {
        throw denied();
      }
      const observedFiles = scoped.expectedObserved.files;
      if (!Array.isArray(observedFiles) || observedFiles.length !== manifest.files.length) {
        throw denied();
      }
      const fileSizes = observedFiles.map((value: unknown) => {
        if (typeof value !== "object" || value === null || Array.isArray(value)) throw denied();
        const size = (value as Record<string, unknown>).byteSize;
        if (
          !Number.isSafeInteger(size) ||
          (size as number) < 0 ||
          (size as number) > options.limits.fileBytes
        ) {
          throw denied();
        }
        return size as number;
      });
      const projection = await options.projectVerified({
        spec: scoped.expectedSpec,
        manifestBytes,
        fileSizes,
      });
      if (canonicalJson(projection.observed) !== canonicalJson(scoped.expectedObserved))
        throw denied();
      const checkCurrent = async () => {
        const latest = await authorization.row();
        if (canonicalJson(latest) !== canonicalJson(initial) || !(await scoped.stillAuthorized())) {
          throw denied();
        }
      };
      await checkCurrent();

      const readPage = async ({
        fileIndex,
        nextChunk,
      }: {
        readonly fileIndex: number;
        readonly nextChunk: number;
      }): Promise<{
        readonly chunks: readonly Uint8Array[];
        readonly nextChunk: number | null;
      }> => {
        try {
          if (
            !Number.isSafeInteger(fileIndex) ||
            fileIndex < 0 ||
            fileIndex >= manifest.files.length ||
            !Number.isSafeInteger(nextChunk) ||
            nextChunk < 0
          )
            throw denied();
          const fileSize = fileSizes[fileIndex];
          if (fileSize === undefined) throw denied();
          const required = Math.max(1, Math.ceil(fileSize / CHUNK_BYTES));
          if (nextChunk >= required) throw denied();
          const count = Math.min(CHUNKS_PER_READ, required - nextChunk);
          if (!(await scoped.stillAuthorized())) throw denied();
          const before = await authorization.row();
          if (canonicalJson(before) !== canonicalJson(initial)) throw denied();
          const rows = await sql.query(
            `SELECT chunk.chunk_index, chunk.bytes FROM ${tables.chunks} chunk
           JOIN (SELECT target.uid, target.generation, target.last_operation,
                        owner.verified_operation_id, owner.manifest_sha256
                 ${fromWhere}) authorized
             ON authorized.uid = chunk.resource_uid
           WHERE chunk.file_index = ? AND chunk.chunk_index >= ?
             AND authorized.generation = ? AND authorized.last_operation = ?
             AND authorized.verified_operation_id = ? AND authorized.manifest_sha256 = ?
           ORDER BY chunk.chunk_index LIMIT ?`,
            [...params, fileIndex, nextChunk, ...pinned, count],
          );
          if (rows.length !== count) throw denied();
          const chunks: Uint8Array[] = [];
          for (let offset = 0; offset < count; offset += 1) {
            const row = rows[offset];
            const index = nextChunk + offset;
            if (row?.chunk_index !== index) throw denied();
            const bytes = asBytes(row.bytes);
            const expectedLength =
              index === required - 1 ? fileSize - index * CHUNK_BYTES : CHUNK_BYTES;
            if (bytes.byteLength !== expectedLength) throw denied();
            chunks.push(bytes);
          }
          if (nextChunk + count === required) {
            const extra = await sql.query(
              `SELECT 1 FROM ${tables.chunks} chunk
             JOIN (SELECT target.uid, target.generation, target.last_operation,
                          owner.verified_operation_id, owner.manifest_sha256
                   ${fromWhere}) authorized
               ON authorized.uid = chunk.resource_uid
             WHERE chunk.file_index = ? AND chunk.chunk_index >= ?
               AND authorized.generation = ? AND authorized.last_operation = ?
               AND authorized.verified_operation_id = ? AND authorized.manifest_sha256 = ?
             LIMIT 1`,
              [...params, fileIndex, required, ...pinned],
            );
            if (extra.length !== 0) throw denied();
          }
          await checkCurrent();
          return {
            chunks,
            nextChunk: nextChunk + count === required ? null : nextChunk + count,
          };
        } catch {
          throw denied();
        }
      };

      return {
        manifest: structuredClone(manifest),
        manifestBytes: new Uint8Array(manifestBytes),
        observed: structuredClone(scoped.expectedObserved),
        fileSizes: [...fileSizes],
        readPage,
        async stageVerifiedFile({ fileIndex, write }) {
          try {
            if (
              typeof write !== "function" ||
              !Number.isSafeInteger(fileIndex) ||
              fileIndex < 0 ||
              fileIndex >= manifest.files.length
            )
              throw denied();
            const file = manifest.files[fileIndex];
            const byteSize = fileSizes[fileIndex];
            if (!file || byteSize === undefined) throw denied();
            const hash = sha256.create();
            let cursor: number | null = 0;
            while (cursor !== null) {
              const page = await readPage({ fileIndex, nextChunk: cursor });
              for (const chunk of page.chunks) {
                hash.update(chunk);
                await write(new Uint8Array(chunk));
              }
              cursor = page.nextChunk;
            }
            const digest = bytesToHex(hash.digest());
            if (digest !== file.sha256) throw denied();
            await checkCurrent();
            return { sha256: digest, byteSize };
          } catch {
            throw denied();
          }
        },
      };
    } catch {
      throw denied();
    }
  }

  async function observe(
    resourceUid: string,
  ): Promise<{ observed: JsonObject; output: JsonObject }> {
    const absent = { observed: {}, output: {} };
    const row = (
      await sql.query(
        `SELECT owner.manifest_bytes, owner.manifest_sha256, owner.observation_json,
              owner.verified_operation_id, r.spec_json
       FROM ${tables.owners} owner JOIN ${v1 ? "tf_v1_resources" : "tf_v2_resources"} r ON r.uid = owner.resource_uid
       WHERE owner.resource_uid = ? AND owner.state = 'verified' AND r.form_url = ?
         AND r.deleted_at IS NULL ${tables.hasFormUrl ? "AND owner.form_url = r.form_url" : ""}`,
        [resourceUid, options.formUrl],
      )
    )[0];
    if (!row) return absent;
    const manifestBytes = asBytes(row.manifest_bytes);
    if ((await bytesDigest(manifestBytes)) !== `sha256:${String(row.manifest_sha256)}`)
      return absent;
    let spec: JsonObject;
    let manifest: M;
    try {
      spec = JSON.parse(String(row.spec_json)) as JsonObject;
      if (options.parseSpec(spec).artifact.sha256 !== row.manifest_sha256) return absent;
      manifest = options.parseManifest(manifestBytes);
    } catch {
      return absent;
    }
    // Validate every held byte, but page by chunk across file boundaries.
    // One-query-per-file would exceed D1's Free query budget for a valid
    // many-file manifest (all three released Forms permit 512 files).
    const fileSizes: number[] = [];
    let chunks = 0;
    let total = 0;
    let fileIndex = 0;
    let nextChunk = 0;
    let lastLength = CHUNK_BYTES;
    let parts: Uint8Array[] = [];
    let fileSize = 0;
    let cursorFile = -1;
    let cursorChunk = 0;
    async function finishFile(): Promise<boolean> {
      const file = manifest.files[fileIndex];
      if (!file || !parts.length) return false;
      const bytes = new Uint8Array(fileSize);
      let offset = 0;
      for (const part of parts) {
        bytes.set(part, offset);
        offset += part.byteLength;
      }
      if (!(await validFile(bytes, file.sha256, file))) return false;
      fileSizes.push(fileSize);
      fileIndex += 1;
      nextChunk = 0;
      lastLength = CHUNK_BYTES;
      parts = [];
      fileSize = 0;
      return true;
    }
    for (;;) {
      const page = await sql.query(
        `SELECT file_index, chunk_index, bytes FROM ${tables.chunks}
         WHERE resource_uid = ? AND (file_index, chunk_index) >= (?, ?)
         ORDER BY file_index, chunk_index LIMIT ?`,
        [resourceUid, cursorFile, cursorChunk, OBSERVE_CHUNKS_PER_READ],
      );
      for (const row of page) {
        const index = row.file_index;
        const chunkIndex = row.chunk_index;
        if (!Number.isSafeInteger(index) || !Number.isSafeInteger(chunkIndex)) return absent;
        if (index !== fileIndex) {
          if (index !== fileIndex + 1 || !(await finishFile())) return absent;
        }
        if (chunkIndex !== nextChunk || lastLength !== CHUNK_BYTES) return absent;
        const bytes = asBytes(row.bytes);
        if (bytes.byteLength > CHUNK_BYTES || (bytes.byteLength === 0 && nextChunk !== 0))
          return absent;
        fileSize += bytes.byteLength;
        total += bytes.byteLength;
        chunks += 1;
        if (fileSize > options.limits.fileBytes || total > options.limits.aggregateBytes)
          return absent;
        parts.push(bytes);
        lastLength = bytes.byteLength;
        nextChunk += 1;
        cursorFile = index;
        cursorChunk = chunkIndex + 1;
      }
      if (page.length < OBSERVE_CHUNKS_PER_READ) break;
    }
    if (!(await finishFile()) || fileIndex !== manifest.files.length) return absent;
    const verified = await options.projectVerified({ spec, manifestBytes, fileSizes });
    const observed = canonicalJson(verified.observed);
    if (row.observation_json !== observed) return absent;
    // Immutable chunks can be removed between pages, including cascading
    // removal of their owner. Recheck the owner and the entire held extent.
    const remaining = (
      await sql.query(
        `SELECT COUNT(chunk.chunk_index) AS chunks, COALESCE(SUM(length(chunk.bytes)), 0) AS total
       FROM ${tables.owners} owner LEFT JOIN ${tables.chunks} chunk ON chunk.resource_uid = owner.resource_uid
       WHERE owner.resource_uid = ? AND owner.state = 'verified' AND owner.verified_operation_id = ?
         AND owner.manifest_sha256 = ? AND owner.observation_json = ? GROUP BY owner.resource_uid`,
        [resourceUid, String(row.verified_operation_id), String(row.manifest_sha256), observed],
      )
    )[0];
    if (remaining?.chunks !== chunks || remaining.total !== total) return absent;
    return {
      observed: JSON.parse(observed) as JsonObject,
      output: JSON.parse(canonicalJson(verified.output)) as JsonObject,
    };
  }

  async function v1AcceptedExecution(execution: V2Execution): Promise<{
    input: V2Execution;
    mayAcquire: boolean;
  }> {
    // Capture scalar claim fields before awaiting SQL. Source access uses the
    // accepted principal, its derived Space, and the ledger's own spec.
    const input = { ...execution };
    const expectedSpec = canonicalJson(input.spec);
    const claim = v1Claim(input);
    const row = (
      await sql.query(
        `SELECT op.principal, op.accepted_spec_json, r.confirmed_generation FROM tf_v1_operations op JOIN tf_v1_resources r ON r.uid = op.resource_uid
       WHERE ${claim.where} AND r.form_url = ?`,
        [...claim.params, options.formUrl],
      )
    )[0];
    if (!row || typeof row.principal !== "string") throw denied();
    const spec = JSON.parse(String(row.accepted_spec_json)) as JsonObject;
    if (canonicalJson(spec) !== expectedSpec) throw denied();
    return {
      input: { ...input, principal: row.principal, space: v1Space(row.principal), spec },
      mayAcquire: row.confirmed_generation === null,
    };
  }

  async function execute(execution: V2Execution): Promise<V2BackendResult> {
    const accepted = v1
      ? await v1AcceptedExecution(execution)
      : { input: execution, mayAcquire: true };
    const { input, mayAcquire } = accepted;
    if (input.action === "delete") return await release(input);
    try {
      return await verify(input, mayAcquire);
    } catch (error) {
      if (error instanceof WorkBudgetExhausted) return { kind: "continue" };
      if (error instanceof SqlError) throw error;
      const stage = await owner(input.resourceUid);
      // The terminal failed settlement atomically removes unverified stage rows.
      if (stage?.state === "verified") {
        return {
          kind: "partial",
          code: v1 ? "artifact_invalid" : "artifact_incomplete",
          message: `${options.failureNoun} bytes could not be verified`,
        };
      }
      if (error instanceof ArtifactTransientUnavailableError) {
        if (maxTransientContinuations > 0) {
          const attempts = await recordTransientContinuation(input);
          if (attempts <= maxTransientContinuations) {
            return { kind: "continue", yieldSlice: true };
          }
          await clearTransientContinuation(input);
        }
        return {
          kind: "no_effect",
          code: "artifact_unavailable",
          message: `${options.failureNoun} bytes could not be acquired`,
        };
      }
      if (v1) {
        if (error instanceof ArtifactUnavailableError) {
          return {
            kind: "no_effect",
            code: "artifact_unavailable",
            message: `${options.failureNoun} bytes could not be acquired`,
          };
        }
        if (error instanceof ArtifactTooLargeError) {
          return {
            kind: "no_effect",
            code: "artifact_too_large",
            message: `${options.failureNoun} exceeds the maximum allowed size`,
          };
        }
        return {
          kind: "no_effect",
          code: "artifact_invalid",
          message: `${options.failureNoun} failed validation`,
        };
      }
      return {
        kind: "no_effect",
        code: "artifact_unavailable",
        message: `${options.failureNoun} bytes could not be acquired`,
      };
    }
  }

  async function fenceTimedOut(execution: V2Execution): Promise<boolean> {
    if (!v1) return false;
    try {
      // Re-read the current fenced claim. This implementation has only held
      // SQL writes, all guarded by that lease; an origin read cannot mutate it.
      const { input } = await v1AcceptedExecution(execution);
      const held = await owner(input.resourceUid);
      if (input.action === "delete") {
        // When the owner row is already absent, release() succeeded and reconcile
        // must settle succeeded rather than failing with effect "unknown". When
        // it still exists, all DELETE writes are guarded by v1Claim, so failing
        // permanently fences any stale attempt.
        return held !== null;
      }
      // A completed custody write can still need its Host settlement after an
      // interrupted acknowledgement. That replay uses the verified bytes.
      return held?.verified_operation_id !== input.operationId;
    } catch {
      return false;
    }
  }

  return {
    execute,
    fenceTimedOut,
    observe,
    readVerified,
    openAcceptedUnverified,
    readHeldVerified,
    openHeldUnverified,
  };
}

function asBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  // D1 returns BLOB columns as arrays of byte numbers. Validate before copying:
  // Uint8Array.from would silently coerce fractions and out-of-range values.
  if (Array.isArray(value)) {
    const bytes = new Uint8Array(value.length);
    for (let index = 0; index < value.length; index += 1) {
      const byte: unknown = value[index];
      if (typeof byte !== "number" || !Number.isInteger(byte) || byte < 0 || byte > 255) {
        throw new SqlError("unavailable", "invalid stored byte representation");
      }
      bytes[index] = byte;
    }
    return bytes;
  }
  throw new SqlError("unavailable", "invalid stored byte representation");
}

function exactBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}
