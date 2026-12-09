import { bytesDigest, canonicalJson } from "../../json.ts";
import type { Clock, JsonObject, Sql } from "../../ports.ts";
import { TakoformV2Error, type V2BackendResult, type V2Execution, type V2Form } from "../types.ts";
import { type SqlArtifactCustody, V1_ARTIFACT_FORMS } from "./artifact-custody.ts";
import { isValidArtifactPath } from "./artifact-validation.ts";
import { SQLITE_DATABASE_FORM_URL } from "./sqlite-database.ts";
import {
  parseSQLiteMigrationApplicationSpec,
  SQLITE_MIGRATION_APPLICATION_FORM_URL,
  SQLITE_MIGRATION_APPLICATION_FORM_URL_0_2_0,
  SQLITE_MIGRATION_APPLICATION_FORM_URL_0_3_0,
  SQLITE_MIGRATION_APPLICATION_FORM_URL_0_4_0,
  SQLITE_MIGRATION_APPLICATION_FORM_URL_1_0_0,
  type SQLiteMigrationApplicationFormUrl,
  type SQLiteMigrationApplicationV1FormUrl,
  SQLiteMigrationApplicationValidationError,
  sqliteMigrationApplicationReferences,
  validateSQLiteMigrationApplicationUpdate,
} from "./sqlite-migration-application.ts";
import type {
  SQLiteMigrationApplicationBatchPort,
  SQLiteMigrationApplicationInput,
  SQLiteMigrationApplicationPort,
  SQLiteMigrationApplicationResult,
  SQLiteMigrationBatchFileInput,
  SQLiteMigrationEntry,
  SQLiteMigrationRecord,
  SQLiteMigrationSession,
} from "./sqlite-migration-application-port.ts";
import {
  parseSQLiteMigrationManifest,
  SQLITE_MIGRATION_SET_LIMITS,
  type SQLiteMigrationManifest,
} from "./sqlite-migration-set.ts";

export const SQLITE_MIGRATION_APPLICATION_BACKEND_ID =
  "selfhost-v2-sqlite-migration-application-native-v1";
export const V1_SQLITE_MIGRATION_APPLICATION_BACKEND_ID =
  "takoform-v1-sqlite-migration-application-native-v1";
const V1_SQLITE_DATABASE_FORM_URL = "https://edge.forms.takoform.com/forms/SQLiteDatabase/1.0.0/";
const DB_NOW_MS =
  "(CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER))";
/** Bound newly applied migration files per backend pass so leases renew and Workers yield cleanly. */
const MIGRATIONS_PER_PASS = 8;
type MigrationPassResult =
  | SQLiteMigrationApplicationResult
  | { readonly kind: "continue"; readonly appliedEntries: readonly SQLiteMigrationEntry[] };

export function createSQLiteMigrationApplicationForm(options: {
  readonly sql: Sql;
  readonly migrationPort: SQLiteMigrationApplicationPort | SQLiteMigrationApplicationBatchPort;
  readonly custody: Pick<SqlArtifactCustody<SQLiteMigrationManifest>, "readVerified"> &
    Partial<Pick<SqlArtifactCustody<SQLiteMigrationManifest>, "openAcceptedUnverified">>;
  readonly targetKey: string;
  readonly now?: Clock;
  readonly ledgerMode?: "v1" | "v2";
  readonly backendId?: string;
  /** Exact code-selected contract; retained 0.2 identities are never relabelled. */
  readonly formUrl?: SQLiteMigrationApplicationFormUrl | SQLiteMigrationApplicationV1FormUrl;
  /** Maximum newly applied migration files per pass before returning `{ kind: "continue" }`. */
  readonly maxFilesPerPass?: number;
}): V2Form {
  if (!options.targetKey || !options.migrationPort || !options.custody) {
    throw new TypeError("SQLiteMigrationApplication backend is incomplete");
  }
  const maxFilesPerPass = options.maxFilesPerPass ?? MIGRATIONS_PER_PASS;
  if (!Number.isSafeInteger(maxFilesPerPass) || maxFilesPerPass < 1) {
    throw new TypeError("SQLiteMigrationApplication maxFilesPerPass must be a positive integer");
  }
  const ledgerMode = options.ledgerMode ?? "v2";
  const v1 = ledgerMode === "v1";
  const backendId =
    options.backendId ??
    (v1 ? V1_SQLITE_MIGRATION_APPLICATION_BACKEND_ID : SQLITE_MIGRATION_APPLICATION_BACKEND_ID);
  if (typeof backendId !== "string" || !backendId) {
    throw new TypeError("SQLiteMigrationApplication backendId is required");
  }
  const batchPort =
    "applyAuthorizedMigration" in options.migrationPort ? options.migrationPort : undefined;
  const openAccepted = options.custody.openAcceptedUnverified?.bind(options.custody);
  if (batchPort && !openAccepted)
    throw new TypeError("SQLite remote migration requires bounded accepted artifact custody");
  const now = options.now ?? (() => new Date());
  const formUrl =
    options.formUrl ??
    (v1 ? SQLITE_MIGRATION_APPLICATION_FORM_URL_1_0_0 : SQLITE_MIGRATION_APPLICATION_FORM_URL);
  if (
    v1
      ? formUrl !== SQLITE_MIGRATION_APPLICATION_FORM_URL_1_0_0
      : formUrl !== SQLITE_MIGRATION_APPLICATION_FORM_URL_0_2_0 &&
        formUrl !== SQLITE_MIGRATION_APPLICATION_FORM_URL_0_3_0 &&
        formUrl !== SQLITE_MIGRATION_APPLICATION_FORM_URL_0_4_0
  )
    throw new TypeError("SQLiteMigrationApplication Form identity is unsupported");

  async function stillAuthorized(input: V2Execution, databaseUid: string): Promise<boolean> {
    const nowMs = now().getTime();
    if (!Number.isSafeInteger(nowMs)) return false;
    if (v1) {
      if (input.space !== input.principal.replace(/^org:/u, "")) return false;
      const backendResourceId = JSON.stringify(["v2", input.backendId, input.targetKey]);
      const row = (
        await options.sql.query(
          `SELECT op.id, op.accepted_spec_json FROM tf_v1_operations op
           JOIN tf_v1_resources consumer ON consumer.uid = op.resource_uid
           JOIN tf_v1_resource_references active_ref
             ON active_ref.source_uid = consumer.uid
            AND active_ref.principal = consumer.principal
            AND active_ref.target_uid = ?
            AND active_ref.ref_set IN ('confirmed', 'pending')
            AND (active_ref.ref_set = 'pending' OR consumer.confirmed_spec_json = op.accepted_spec_json)
           JOIN tf_v1_resources target
             ON target.uid = active_ref.target_uid AND target.principal = consumer.principal
           WHERE op.id = ? AND op.lease_token = ?
             AND op.lease_until_ms > ? AND op.lease_until_ms > ${DB_NOW_MS}
             AND op.status = 'pending' AND op.dispatch_possible = 1
             AND op.action IN ('create', 'update') AND op.action = ?
             AND op.resource_uid = ? AND op.principal = ? AND op.generation = ?
             AND op.backend_key = ?
             AND consumer.principal = op.principal AND consumer.form_url = ?
             AND consumer.name = ? AND consumer.backend_id = ?
             AND consumer.target_key = consumer.uid
             AND consumer.busy_operation = op.id AND consumer.last_operation = op.id
             AND consumer.generation = op.generation AND consumer.deleted_at IS NULL
             AND consumer.phase = 'pending' AND consumer.spec_json = op.accepted_spec_json
             AND target.form_url = ? AND target.deleted_at IS NULL
             AND target.busy_operation IS NULL AND target.phase = 'idle'
             AND target.confirmed_generation = target.generation
             AND target.confirmed_spec_json = target.spec_json`,
          [
            databaseUid,
            input.operationId,
            input.leaseToken,
            nowMs,
            input.action,
            input.resourceUid,
            input.principal,
            input.generation,
            input.backendKey,
            input.form,
            input.name,
            backendResourceId,
            V1_SQLITE_DATABASE_FORM_URL,
          ],
        )
      )[0];
      if (row?.id !== input.operationId || typeof row.accepted_spec_json !== "string") return false;
      try {
        return (
          canonicalJson(JSON.parse(row.accepted_spec_json) as JsonObject) ===
          canonicalJson(input.spec)
        );
      } catch {
        return false;
      }
    }
    const row = (
      await options.sql.query(
        `SELECT op.id FROM tf_v2_operations op
         JOIN tf_v2_resources consumer ON consumer.uid = op.resource_uid
         JOIN tf_v2_operation_reference_sets accepted_set
           ON accepted_set.operation_id = op.id AND accepted_set.sealed = 1
         JOIN tf_v2_operation_references accepted_ref
           ON accepted_ref.operation_id = op.id AND accepted_ref.target_uid = ?
         JOIN tf_v2_resource_references active_ref
           ON active_ref.referrer_uid = consumer.uid AND active_ref.target_uid = accepted_ref.target_uid
         JOIN tf_v2_resources target ON target.uid = accepted_ref.target_uid
         WHERE op.id = ? AND op.lease_token = ? AND op.lease_until_ms > ?
           AND op.status = 'reconciling' AND op.dispatch_possible = 1
           AND op.action IN ('create', 'update') AND op.action = ?
           AND op.resource_uid = ? AND op.principal = ? AND op.generation = ?
           AND op.backend_key = ? AND op.backend_id = ? AND op.target_key = ?
           AND consumer.principal = op.principal AND consumer.form_url = ?
           AND consumer.space = ? AND consumer.name = ?
           AND consumer.backend_id = op.backend_id AND consumer.target_key = op.target_key
           AND consumer.busy_operation = op.id AND consumer.last_operation = op.id
           AND consumer.generation = op.generation AND consumer.deleted_at IS NULL
           AND consumer.spec_json = op.accepted_spec_json
           AND accepted_ref.form_url = ? AND target.form_url = ?
           AND target.principal = op.principal AND target.space = consumer.space
           AND target.deleted_at IS NULL AND target.busy_operation IS NULL
           AND target.phase = 'idle' AND target.generation = target.observed_generation`,
        [
          databaseUid,
          input.operationId,
          input.leaseToken,
          nowMs,
          input.action,
          input.resourceUid,
          input.principal,
          input.generation,
          input.backendKey,
          input.backendId,
          input.targetKey,
          input.form,
          input.space,
          input.name,
          SQLITE_DATABASE_FORM_URL,
          SQLITE_DATABASE_FORM_URL,
        ],
      )
    )[0];
    return row?.id === input.operationId;
  }

  async function apply(input: V2Execution): Promise<V2BackendResult> {
    if (
      input.form !== formUrl ||
      input.targetKey !== options.targetKey ||
      (v1 && input.backendId !== backendId)
    ) {
      return { kind: "unknown", code: "backend_unavailable", message: "Backend identity changed" };
    }
    if (input.action === "delete") {
      // Deleting the relationship never runs down SQL, alters the ledger, or
      // deletes either referenced Resource.
      return { kind: "complete", observed: {}, output: {} };
    }
    let spec: ReturnType<typeof parseSQLiteMigrationApplicationSpec>;
    try {
      spec = parseSQLiteMigrationApplicationSpec(input.spec);
    } catch {
      return { kind: "no_effect", code: "artifact_invalid", message: "Accepted spec is invalid" };
    }
    const databaseUid = spec.database.resourceUid;
    const setUid = spec.migrationSet.resourceUid;
    if (!(await stillAuthorized(input, databaseUid))) {
      return {
        kind: "unknown",
        code: "backend_unavailable",
        message: "Database authority is unconfirmed",
      };
    }
    let held:
      | Awaited<ReturnType<typeof options.custody.readVerified>>
      | Awaited<ReturnType<NonNullable<typeof openAccepted>>>;
    try {
      const custodyInput = { execution: input, targetResourceUid: setUid };
      held =
        batchPort && openAccepted
          ? await openAccepted(custodyInput)
          : await options.custody.readVerified(custodyInput);
    } catch {
      return {
        kind: "unknown",
        code: "backend_unavailable",
        message: "Migration custody is unconfirmed",
      };
    }
    const targetEntries = held.manifest.files.map((file) => ({
      path: file.path,
      sha256: file.sha256,
    }));
    const fileCount = "files" in held ? held.files.length : held.fileSizes.length;
    if (fileCount !== targetEntries.length || targetEntries.length === 0) {
      return {
        kind: "no_effect",
        code: "artifact_invalid",
        message: "Migration material is invalid",
      };
    }
    try {
      const migrationInput: Omit<SQLiteMigrationApplicationInput, "files"> = {
        resourceUid: databaseUid,
        execution: {
          operationId: input.operationId,
          leaseToken: input.leaseToken,
          backendKey: input.backendKey,
          backendId: input.backendId,
          targetKey: input.targetKey,
          resourceUid: input.resourceUid,
          principal: input.principal,
          action: input.action,
          generation: input.generation,
          form: input.form,
          space: input.space,
          name: input.name,
          spec: input.spec,
        },
        stillAuthorized: () => stillAuthorized(input, databaseUid),
        targetEntries,
      };
      const result: MigrationPassResult =
        batchPort && "fileSizes" in held
          ? await batchPort.applyAuthorizedMigration({
              ...migrationInput,
              fileSizes: held.fileSizes,
            })
          : "withAuthorizedMigrationSession" in options.migrationPort && "files" in held
            ? await runSQLiteMigrationApplicationPass(
                options.migrationPort,
                {
                  ...migrationInput,
                  files: held.files,
                },
                maxFilesPerPass,
              )
            : ({ kind: "unknown", code: "backend_unavailable" } as const);
      if (result.kind === "continue") {
        return { kind: "continue" };
      }
      if (result.kind === "unknown") {
        return {
          kind: "unknown",
          code: result.code,
          message:
            result.code === "migration_history_conflict"
              ? "Migration history cannot establish the outcome"
              : "Migration outcome is unconfirmed",
        };
      }
      if (result.kind === "failure") {
        return result.newlyApplied === 0
          ? { kind: "no_effect", code: result.code, message: result.code }
          : {
              kind: "partial",
              code: result.code,
              message: result.code,
              observed: observation(databaseUid, setUid, result.appliedEntries, targetEntries),
              output: {},
            };
      }
      return {
        kind: "complete",
        observed: observation(databaseUid, setUid, result.appliedEntries, targetEntries),
        output: {},
      };
    } catch (error) {
      if (isNativeBusy(error)) {
        return {
          kind: "unknown",
          code: "database_busy",
          message: "Database custody is busy",
        };
      }
      return {
        kind: "unknown",
        code: "backend_unavailable",
        message: "Migration outcome is unconfirmed",
      };
    }
  }

  return {
    validateCreate(spec) {
      try {
        parseSQLiteMigrationApplicationSpec(spec);
      } catch (error) {
        if (error instanceof SQLiteMigrationApplicationValidationError) {
          throw new TakoformV2Error("invalid_spec", 422);
        }
        throw error;
      }
    },
    validateUpdate(previousSpec, spec) {
      try {
        validateSQLiteMigrationApplicationUpdate(previousSpec, spec);
      } catch (error) {
        if (error instanceof SQLiteMigrationApplicationValidationError) {
          throw new TakoformV2Error("invalid_spec", 422);
        }
        throw error;
      }
    },
    references(spec) {
      if (v1) {
        const parsed = parseSQLiteMigrationApplicationSpec(spec);
        return [
          {
            resourceUid: parsed.database.resourceUid,
            formUrl: V1_SQLITE_DATABASE_FORM_URL,
            readiness: "observed",
          },
          {
            resourceUid: parsed.migrationSet.resourceUid,
            formUrl: V1_ARTIFACT_FORMS.SQLiteMigrationSet.url,
            readiness: "observed",
          },
        ];
      }
      return sqliteMigrationApplicationReferences(
        parseSQLiteMigrationApplicationSpec(spec),
        formUrl as SQLiteMigrationApplicationFormUrl,
      );
    },
    backend: {
      id: backendId,
      targetKey: options.targetKey,
      execute: apply,
      reconcile: apply,
    },
  };
}

export interface V1SQLiteMigrationApplicationObserverInput {
  readonly sql: Sql;
  readonly principal: string;
  readonly space: string;
  readonly resourceUid: string;
  readonly targetKey: string;
  readonly spec: JsonObject;
  /** Read the live applied migration entries from the target database, or null if absent. */
  readonly readAppliedLedger: (input: {
    readonly principal: string;
    readonly space: string;
    readonly databaseUid: string;
    readonly targetKey: string;
  }) => Promise<readonly SQLiteMigrationEntry[] | null>;
}

/** Live observer for SQLiteMigrationApplication/1.0.0/ on the v1 ledger. */
export async function observeV1SQLiteMigrationApplication(
  input: V1SQLiteMigrationApplicationObserverInput,
): Promise<{
  readonly databaseUid: string;
  readonly migrationSetUid: string;
  readonly ready: boolean;
  readonly appliedEntries: readonly SQLiteMigrationEntry[];
  readonly targetEntries: readonly SQLiteMigrationEntry[];
}> {
  if (input.space !== input.principal.replace(/^org:/u, "")) {
    throw new Error("SQLiteMigrationApplication space mismatch");
  }
  const spec = parseSQLiteMigrationApplicationSpec(input.spec);
  const databaseUid = spec.database.resourceUid;
  const migrationSetUid = spec.migrationSet.resourceUid;
  const rows = await input.sql.query(
    `SELECT owner.manifest_sha256, owner.manifest_bytes
     FROM tf_v1_resources r
     JOIN tf_v1_artifact_owners owner ON owner.resource_uid = r.uid
     WHERE r.uid = ? AND r.principal = ? AND r.form_url = ?
       AND r.deleted_at IS NULL AND r.confirmed_generation IS NOT NULL
       AND owner.form_url = r.form_url AND owner.state = 'verified'
     LIMIT 1`,
    [migrationSetUid, input.principal, V1_ARTIFACT_FORMS.SQLiteMigrationSet.url],
  );
  const row = rows[0];
  if (!row) {
    throw new Error("Verified SQLiteMigrationSet is unavailable");
  }
  const rawManifest = row.manifest_bytes;
  let manifestBytes: Uint8Array;
  if (rawManifest instanceof Uint8Array) {
    manifestBytes = new Uint8Array(rawManifest);
  } else if (rawManifest instanceof ArrayBuffer) {
    manifestBytes = new Uint8Array(rawManifest.slice(0));
  } else if (Array.isArray(rawManifest)) {
    const bytes = new Uint8Array(rawManifest.length);
    for (let index = 0; index < rawManifest.length; index += 1) {
      const byte: unknown = rawManifest[index];
      if (typeof byte !== "number" || !Number.isInteger(byte) || byte < 0 || byte > 255) {
        throw new Error("Invalid SQLiteMigrationSet manifest bytes");
      }
      bytes[index] = byte;
    }
    manifestBytes = bytes;
  } else {
    throw new Error("Invalid SQLiteMigrationSet manifest bytes");
  }
  if ((await bytesDigest(manifestBytes)) !== `sha256:${String(row.manifest_sha256)}`) {
    throw new Error("SQLiteMigrationSet manifest digest mismatch");
  }
  const manifest = parseSQLiteMigrationManifest(manifestBytes);
  const targetEntries: SQLiteMigrationEntry[] = manifest.files.map((file) => ({
    path: file.path,
    sha256: file.sha256,
  }));
  if (targetEntries.length === 0) {
    throw new Error("SQLiteMigrationSet manifest contains no files");
  }
  const liveLedger = await input.readAppliedLedger({
    principal: input.principal,
    space: input.space,
    databaseUid,
    targetKey: input.targetKey,
  });
  const appliedEntries: SQLiteMigrationEntry[] = [];
  if (liveLedger !== null) {
    if (!Array.isArray(liveLedger) || liveLedger.length > 512) {
      throw new Error("Invalid applied SQLite migration ledger");
    }
    for (const entry of liveLedger) {
      if (
        typeof entry?.path !== "string" ||
        !isValidArtifactPath(entry.path) ||
        typeof entry.sha256 !== "string" ||
        !/^[0-9a-f]{64}$/u.test(entry.sha256)
      ) {
        throw new Error("Invalid applied SQLite migration entry");
      }
      appliedEntries.push({ path: entry.path, sha256: entry.sha256 });
    }
  }
  const ready =
    appliedEntries.length === targetEntries.length &&
    appliedEntries.every(
      (entry, index) =>
        entry.path === targetEntries[index]?.path && entry.sha256 === targetEntries[index]?.sha256,
    );
  return {
    databaseUid,
    migrationSetUid,
    ready,
    appliedEntries,
    targetEntries,
  };
}

/** Shared native batch runner; one authorized session retains the existing history rules. */
export async function runSQLiteMigrationApplication(
  port: SQLiteMigrationApplicationPort,
  input: SQLiteMigrationApplicationInput,
): Promise<SQLiteMigrationApplicationResult> {
  const result = await runSQLiteMigrationApplicationPass(port, input, undefined);
  return result.kind === "continue" ? { kind: "unknown", code: "backend_unavailable" } : result;
}

async function runSQLiteMigrationApplicationPass(
  port: SQLiteMigrationApplicationPort,
  input: SQLiteMigrationApplicationInput,
  maxFilesPerPass: number | undefined,
): Promise<MigrationPassResult> {
  const invalid = (): SQLiteMigrationApplicationResult => ({
    kind: "failure",
    code: "artifact_invalid",
    newlyApplied: 0,
    appliedEntries: [],
  });
  let captured: SQLiteMigrationApplicationInput;
  try {
    const entries = input.targetEntries;
    const suppliedFiles = input.files;
    if (!Array.isArray(entries) || !Array.isArray(suppliedFiles)) return invalid();
    const count = entries.length;
    if (
      count === 0 ||
      count > SQLITE_MIGRATION_SET_LIMITS.fileCount ||
      suppliedFiles.length !== count
    )
      return invalid();

    const targetEntries: SQLiteMigrationEntry[] = [];
    const sources: { readonly bytes: Uint8Array; readonly size: number }[] = [];
    const paths = new Set<string>();
    let total = 0;
    for (let index = 0; index < count; index += 1) {
      const entry = entries[index];
      const bytes = suppliedFiles[index];
      const path = entry?.path;
      const sha256 = entry?.sha256;
      if (
        typeof path !== "string" ||
        !isValidArtifactPath(path) ||
        paths.has(path) ||
        typeof sha256 !== "string" ||
        !/^[0-9a-f]{64}$/u.test(sha256) ||
        !(bytes instanceof Uint8Array)
      )
        return invalid();
      const size = bytes.byteLength;
      if (
        size > SQLITE_MIGRATION_SET_LIMITS.fileBytes ||
        total + size > SQLITE_MIGRATION_SET_LIMITS.aggregateBytes
      )
        return invalid();
      total += size;
      paths.add(path);
      targetEntries.push({ path, sha256 });
      sources.push({ bytes, size });
    }

    const offered = input.execution;
    const refs = parseSQLiteMigrationApplicationSpec(offered.spec);
    const execution: SQLiteMigrationApplicationInput["execution"] = {
      operationId: offered.operationId,
      leaseToken: offered.leaseToken,
      backendKey: offered.backendKey,
      backendId: offered.backendId,
      targetKey: offered.targetKey,
      resourceUid: offered.resourceUid,
      principal: offered.principal,
      action: offered.action,
      generation: offered.generation,
      form: offered.form,
      space: offered.space,
      name: offered.name,
      spec: {
        database: { resourceUid: refs.database.resourceUid },
        migrationSet: { resourceUid: refs.migrationSet.resourceUid },
      },
    };
    // Check the entire material budget before allocating owned file copies.
    // No caller-owned bytes or identity survive the first hash await below.
    const files = sources.map(({ bytes, size }) => {
      if (bytes.byteLength !== size) throw new Error("migration material changed during capture");
      const copy = new Uint8Array(size);
      copy.set(bytes);
      return copy;
    });
    captured = {
      resourceUid: input.resourceUid,
      execution,
      targetEntries,
      files,
      // Preserve the live authority capability, never a captured boolean.
      stillAuthorized: input.stillAuthorized,
    };
  } catch {
    return invalid();
  }
  for (const [index, entry] of captured.targetEntries.entries()) {
    const bytes = captured.files[index];
    if (!bytes || (await bytesDigest(bytes)) !== `sha256:${entry.sha256}`) return invalid();
  }
  return port.withAuthorizedMigrationSession({
    resourceUid: captured.resourceUid,
    execution: captured.execution,
    stillAuthorized: captured.stillAuthorized,
    use: (session) =>
      applyHeldMigrations(
        session,
        captured.targetEntries,
        captured.files,
        captured.execution.operationId,
        maxFilesPerPass,
      ),
  });
}

function isNativeBusy(error: unknown): boolean {
  return error !== null && typeof error === "object" && "code" in error && error.code === "busy";
}

function observation(
  databaseUid: string,
  migrationSetUid: string,
  appliedEntries: readonly SQLiteMigrationEntry[],
  targetEntries: readonly SQLiteMigrationEntry[],
): JsonObject {
  return {
    databaseUid,
    migrationSetUid,
    appliedEntries: appliedEntries.map((entry) => ({ path: entry.path, sha256: entry.sha256 })),
    targetEntries: targetEntries.map((entry) => ({ path: entry.path, sha256: entry.sha256 })),
    ready:
      appliedEntries.length === targetEntries.length &&
      appliedEntries.every(
        (entry, index) =>
          entry.path === targetEntries[index]?.path &&
          entry.sha256 === targetEntries[index]?.sha256,
      ),
  };
}

async function applyHeldMigrations(
  session: SQLiteMigrationSession,
  target: readonly SQLiteMigrationEntry[],
  files: readonly Uint8Array[],
  operationId: string,
  maxFilesPerPass?: number,
): Promise<MigrationPassResult> {
  const initial = await session.readLedger();
  if (initial.kind === "unknown") {
    return { kind: "unknown", code: "migration_history_conflict" };
  }
  if (!validLedger(initial.entries)) {
    return { kind: "unknown", code: "migration_history_conflict" };
  }
  let applied = initial.entries;
  let newlyApplied = applied.filter((entry) => entry.operationId === operationId).length;
  if (!isPrefix(applied, target)) {
    return {
      kind: "failure",
      code: "migration_history_conflict",
      newlyApplied,
      appliedEntries: applied,
    };
  }
  let appliedThisPass = 0;
  if (typeof session.applyHeldFilesBatch === "function") {
    while (applied.length < target.length) {
      if (maxFilesPerPass !== undefined && appliedThisPass >= maxFilesPerPass) {
        return { kind: "continue", appliedEntries: applied };
      }
      const batchBudget =
        maxFilesPerPass !== undefined ? maxFilesPerPass - appliedThisPass : MIGRATIONS_PER_PASS;
      const batchCount = Math.min(target.length - applied.length, batchBudget);
      const batchFiles: SQLiteMigrationBatchFileInput[] = [];
      for (let offset = 0; offset < batchCount; offset += 1) {
        const index = applied.length + offset;
        const entry = target[index];
        const bytes = files[index];
        if (!entry || !bytes) {
          return {
            kind: "failure",
            code: "artifact_invalid",
            newlyApplied,
            appliedEntries: applied,
          };
        }
        batchFiles.push({ sequence: index + 1, entry, bytes });
      }
      const result = await session.applyHeldFilesBatch({
        expectedPrefix: applied,
        files: batchFiles,
        operationId,
      });
      if (result.kind === "rejected") {
        if (!isMigrationRejectionCode(result.code)) {
          return { kind: "unknown", code: "backend_unavailable" };
        }
        const verifiedPrefix = verifySubmittedBatchRecords(
          result.appliedRecords,
          batchFiles,
          operationId,
          false,
        );
        if (!verifiedPrefix) {
          return { kind: "unknown", code: "backend_unavailable" };
        }
        newlyApplied += verifiedPrefix.length;
        applied = [...applied, ...verifiedPrefix];
        return { kind: "failure", code: result.code, newlyApplied, appliedEntries: applied };
      }
      if (result.kind === "applied") {
        const verifiedAll = verifySubmittedBatchRecords(
          result.records,
          batchFiles,
          operationId,
          true,
        );
        if (!verifiedAll) {
          return { kind: "unknown", code: "backend_unavailable" };
        }
        newlyApplied += verifiedAll.length;
        appliedThisPass += verifiedAll.length;
        applied = [...applied, ...verifiedAll];
        continue;
      }
      if (result.kind === "unknown") {
        // The batch ACK alone cannot tell which files committed. A session read is
        // ordered after the batch under the same UID lock and returns only durable rows.
        const reread = await session.readLedger();
        if (
          reread.kind !== "read" ||
          !validLedger(reread.entries) ||
          !isPrefix(reread.entries, target) ||
          reread.entries.length <= applied.length ||
          reread.entries.length > applied.length + batchFiles.length ||
          !applied.every(
            (previous, previousIndex) =>
              reread.entries[previousIndex]?.operationId === previous.operationId,
          ) ||
          !reread.entries.slice(applied.length).every((entry) => entry.operationId === operationId)
        ) {
          return { kind: "unknown", code: "backend_unavailable" };
        }
        const added = reread.entries.length - applied.length;
        newlyApplied += added;
        appliedThisPass += added;
        applied = reread.entries;
        continue;
      }
      return { kind: "unknown", code: "backend_unavailable" };
    }
    return { kind: "complete", appliedEntries: applied };
  }
  for (let index = applied.length; index < target.length; index += 1) {
    if (maxFilesPerPass !== undefined && appliedThisPass >= maxFilesPerPass) {
      return { kind: "continue", appliedEntries: applied };
    }
    const entry = target[index];
    const bytes = files[index];
    if (!entry || !bytes) {
      return { kind: "failure", code: "artifact_invalid", newlyApplied, appliedEntries: applied };
    }
    const result = await session.applyOneHeldFile({
      sequence: index + 1,
      expectedPrefix: applied,
      entry,
      bytes,
      operationId,
    });
    if (result.kind === "rejected") {
      return { kind: "failure", code: result.code, newlyApplied, appliedEntries: applied };
    }
    if (
      result.kind === "applied" &&
      (result.sequence !== index + 1 ||
        result.record.sequence !== index + 1 ||
        result.record.path !== entry.path ||
        result.record.sha256 !== entry.sha256 ||
        result.record.operationId !== operationId)
    ) {
      return { kind: "unknown", code: "backend_unavailable" };
    }
    if (result.kind === "unknown") {
      // The ACK alone cannot tell whether the SQL and ledger committed. A
      // session read is ordered after the attempt and under the same UID lock.
      const reread = await session.readLedger();
      if (
        reread.kind !== "read" ||
        !validLedger(reread.entries) ||
        !isPrefix(reread.entries, target) ||
        reread.entries.length !== index + 1 ||
        !applied.every(
          (previous, previousIndex) =>
            reread.entries[previousIndex]?.operationId === previous.operationId,
        ) ||
        reread.entries[index]?.operationId !== operationId
      ) {
        return { kind: "unknown", code: "backend_unavailable" };
      }
    }
    newlyApplied += 1;
    appliedThisPass += 1;
    applied = [...applied, { ...entry, sequence: index + 1, operationId }];
  }
  return { kind: "complete", appliedEntries: applied };
}

function isPrefix(
  applied: readonly SQLiteMigrationRecord[],
  target: readonly SQLiteMigrationEntry[],
): boolean {
  return (
    applied.length <= target.length &&
    applied.every(
      (entry, index) =>
        entry.path === target[index]?.path && entry.sha256 === target[index]?.sha256,
    )
  );
}

function isMigrationRejectionCode(
  code: unknown,
): code is "artifact_invalid" | "migration_sql_error" | "database_busy" {
  return code === "artifact_invalid" || code === "migration_sql_error" || code === "database_busy";
}

function verifySubmittedBatchRecords(
  records: unknown,
  submitted: readonly SQLiteMigrationBatchFileInput[],
  operationId: string,
  requireExactLength: boolean,
): readonly SQLiteMigrationRecord[] | null {
  if (!Array.isArray(records)) return null;
  if (
    requireExactLength ? records.length !== submitted.length : records.length >= submitted.length
  ) {
    return null;
  }
  const normalized: SQLiteMigrationRecord[] = [];
  for (let index = 0; index < records.length; index += 1) {
    const rec: unknown = records[index];
    const file = submitted[index];
    if (
      !file ||
      rec === null ||
      typeof rec !== "object" ||
      !("sequence" in rec) ||
      !("path" in rec) ||
      !("sha256" in rec) ||
      !("operationId" in rec) ||
      rec.sequence !== file.sequence ||
      rec.path !== file.entry.path ||
      rec.sha256 !== file.entry.sha256 ||
      rec.operationId !== operationId
    ) {
      return null;
    }
    normalized.push({
      sequence: file.sequence,
      path: file.entry.path,
      sha256: file.entry.sha256,
      operationId,
    });
  }
  return normalized;
}

function validLedger(entries: readonly SQLiteMigrationRecord[]): boolean {
  return (
    Array.isArray(entries) &&
    entries.length <= 512 &&
    entries.every(
      (entry, index) =>
        entry?.sequence === index + 1 &&
        typeof entry.path === "string" &&
        typeof entry.sha256 === "string" &&
        /^[0-9a-f]{64}$/u.test(entry.sha256) &&
        typeof entry.operationId === "string" &&
        entry.operationId.length > 0,
    )
  );
}
