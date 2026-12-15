import { canonical, type Document, identifier, object } from "../core/json.ts";
import type { Action, Form, Operation, Reference, Resource } from "../core/model.ts";
import { busy, invalidSpec } from "../core/problem.ts";
import { get, put, remove, type Transaction } from "../storage/transaction.ts";

export const SQLITE_DATABASE_FORM = "https://edge.forms.takoform.com/forms/SQLiteDatabase/1.0.0/";
export const SQLITE_MIGRATION_SET_FORM =
  "https://edge.forms.takoform.com/forms/SQLiteMigrationSet/1.0.0/";
export const SQLITE_MIGRATION_APPLICATION_FORM =
  "https://edge.forms.takoform.com/forms/SQLiteMigrationApplication/1.0.0/";

const digest = /^[a-f0-9]{64}$/;

function closed(value: unknown, keys: readonly string[]): value is Document {
  return (
    object(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function reference(value: unknown): value is { resourceUid: string } {
  return closed(value, ["resourceUid"]) && identifier(value.resourceUid);
}

function artifactUrl(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length > 8192 ||
    !/^[\x21-\x7e]+$/.test(value) ||
    !value.startsWith("https://") ||
    value.includes("?") ||
    value.includes("#") ||
    value.includes("\\")
  )
    return false;
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === "https:" &&
      !!parsed.hostname &&
      !parsed.username &&
      !parsed.password &&
      parsed.href === value
    );
  } catch {
    return false;
  }
}

function immutable(normalized: Document, prior: Document | null): void {
  if (prior !== null && canonical(normalized) !== canonical(prior)) invalidSpec();
}

function noPrivateInputs(names: readonly string[]): void {
  if (names.length) invalidSpec();
}

function validateDatabase(
  spec: Document,
  privateNames: readonly string[],
  prior: Document | null,
): { spec: Document; references: Reference[] } {
  noPrivateInputs(privateNames);
  if (!closed(spec, [])) invalidSpec();
  const normalized = {};
  immutable(normalized, prior);
  return { spec: normalized, references: [] };
}

function validateMigrationSet(
  spec: Document,
  privateNames: readonly string[],
  prior: Document | null,
): { spec: Document; references: Reference[] } {
  noPrivateInputs(privateNames);
  if (
    !closed(spec, ["artifact"]) ||
    !closed(spec.artifact, ["url", "sha256"]) ||
    !artifactUrl(spec.artifact.url) ||
    typeof spec.artifact.sha256 !== "string" ||
    !digest.test(spec.artifact.sha256)
  )
    return invalidSpec();
  const normalized = { artifact: { url: spec.artifact.url, sha256: spec.artifact.sha256 } };
  immutable(normalized, prior);
  return { spec: normalized, references: [] };
}

function validPath(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !value ||
    new TextEncoder().encode(value).length > 1024 ||
    value.startsWith("/") ||
    value.includes("\\") ||
    value.includes("?") ||
    value.includes("#") ||
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value) ||
    [...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  )
    return false;
  return value.split("/").every((part) => !!part && part !== "." && part !== "..");
}

// A confirmed Resource alone is insufficient: only a complete, validated and
// durably held migration set may be passed to an Application.
function migrationSetReady(resource: Resource): boolean {
  const observed = resource.observed;
  if (
    !resource.confirmed ||
    resource.phase !== "idle" ||
    resource.observedAt === null ||
    !closed(resource.output, []) ||
    !closed(observed, ["manifestSha256", "fileCount", "totalBytes", "files"]) ||
    !closed(resource.spec, ["artifact"]) ||
    !closed(resource.spec.artifact, ["url", "sha256"]) ||
    typeof resource.spec.artifact.sha256 !== "string" ||
    !digest.test(resource.spec.artifact.sha256) ||
    observed.manifestSha256 !== resource.spec.artifact.sha256 ||
    !Array.isArray(observed.files) ||
    observed.files.length < 1 ||
    observed.files.length > 512 ||
    observed.fileCount !== observed.files.length ||
    !Number.isSafeInteger(observed.totalBytes) ||
    (observed.totalBytes as number) < 0 ||
    (observed.totalBytes as number) > 134_217_728
  )
    return false;
  const seen = new Set<string>();
  let total = 0;
  for (const file of observed.files) {
    if (
      !closed(file, ["path", "sha256", "mediaType", "byteSize"]) ||
      !validPath(file.path) ||
      seen.has(file.path) ||
      typeof file.sha256 !== "string" ||
      !digest.test(file.sha256) ||
      file.mediaType !== "application/sql" ||
      !Number.isSafeInteger(file.byteSize) ||
      (file.byteSize as number) < 0 ||
      (file.byteSize as number) > 16_777_216
    )
      return false;
    seen.add(file.path);
    total += file.byteSize as number;
  }
  return total === observed.totalBytes;
}

function databaseReady(resource: Resource): boolean {
  return (
    resource.confirmed !== null &&
    resource.phase === "idle" &&
    resource.observedAt !== null &&
    closed(resource.spec, []) &&
    closed(resource.output, []) &&
    closed(resource.observed, ["databaseExists"]) &&
    resource.observed.databaseExists === true
  );
}

function validateMigrationApplication(
  spec: Document,
  privateNames: readonly string[],
  prior: Document | null,
): { spec: Document; references: Reference[] } {
  noPrivateInputs(privateNames);
  if (
    !closed(spec, ["database", "migrationSet"]) ||
    !reference(spec.database) ||
    !reference(spec.migrationSet)
  )
    return invalidSpec();
  const normalized = {
    database: { resourceUid: spec.database.resourceUid },
    migrationSet: { resourceUid: spec.migrationSet.resourceUid },
  };
  immutable(normalized, prior);
  return {
    spec: normalized,
    references: [
      {
        uid: spec.database.resourceUid,
        forms: [SQLITE_DATABASE_FORM],
        ready: databaseReady,
        busyWhenPending: true,
      },
      {
        uid: spec.migrationSet.resourceUid,
        forms: [SQLITE_MIGRATION_SET_FORM],
        ready: migrationSetReady,
        busyWhenPending: true,
      },
    ],
  };
}

const migrationLockBucket = "sqlite-migration-execution";

function* admitMigration(resource: Resource, action: Action): Transaction<void> {
  if (action === "delete") return;
  const database = resource.spec.database;
  if (!reference(database)) invalidSpec();
  const current = yield* get<string>(migrationLockBucket, database.resourceUid);
  if (current) busy(current);
  yield* put(migrationLockBucket, database.resourceUid, resource.lastOperation);
}

function* finishMigration(resource: Resource, operation: Operation): Transaction<void> {
  if (operation.action === "delete") return;
  const database = resource.spec.database;
  if (!reference(database)) throw new Error("Invalid migration lock Resource");
  const current = yield* get<string>(migrationLockBucket, database.resourceUid);
  if (current !== operation.id) throw new Error("Migration lock ownership lost");
  yield* remove(migrationLockBucket, database.resourceUid);
}

/** These Forms stay hidden until target lifecycle and native qualification conform. */
export const sqliteForms: Form[] = [
  {
    form: SQLITE_DATABASE_FORM,
    update: true,
    privateInputs: false,
    interfaces: [],
    listed: false,
    validate: validateDatabase,
    failureCodes: ["backend_unavailable"],
  },
  {
    form: SQLITE_MIGRATION_SET_FORM,
    update: true,
    privateInputs: false,
    interfaces: [],
    listed: false,
    validate: validateMigrationSet,
    failureCodes: [
      "artifact_invalid",
      "artifact_unavailable",
      "artifact_too_large",
      "backend_unavailable",
    ],
  },
  {
    form: SQLITE_MIGRATION_APPLICATION_FORM,
    update: true,
    privateInputs: false,
    interfaces: [],
    listed: false,
    validate: validateMigrationApplication,
    admit: admitMigration,
    finish: finishMigration,
    retainFailedReferences: true,
    failureCodes: [
      "database_busy",
      "migration_history_conflict",
      "migration_sql_error",
      "backend_unavailable",
      "artifact_invalid",
    ],
  },
];
