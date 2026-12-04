import { TakoformV2Error, type V2Form } from "../types.ts";
import {
  createSqlArtifactCustody,
  type SqlArtifactCustody,
  type SqlArtifactCustodyOptions,
  V1_ARTIFACT_FORMS,
} from "./artifact-custody.ts";
import {
  parseSQLiteMigrationManifest,
  parseSQLiteMigrationSetSpec,
  projectSQLiteMigrationVerified,
  SQLITE_MIGRATION_SET_FORM_URL,
  SQLITE_MIGRATION_SET_FORM_URL_0_2_0,
  SQLITE_MIGRATION_SET_FORM_URL_0_3_0,
  SQLITE_MIGRATION_SET_FORM_URL_0_4_0,
  SQLITE_MIGRATION_SET_LIMITS,
  type SQLiteMigrationManifest,
  type SQLiteMigrationSetFormUrl,
  SQLiteMigrationSetValidationError,
  validateSQLiteMigrationPayload,
  validateSQLiteMigrationSetUpdate,
} from "./sqlite-migration-set.ts";

export const SQLITE_MIGRATION_SET_V1_BACKEND_ID = V1_ARTIFACT_FORMS.SQLiteMigrationSet.id;
export const SQLITE_MIGRATION_SET_BACKEND_ID = "selfhost-v2-sqlite-migration-set-sql-v1";

type MigrationSetOptions = SqlArtifactCustodyOptions & {
  readonly formUrl?: SQLiteMigrationSetFormUrl | typeof V1_ARTIFACT_FORMS.SQLiteMigrationSet.url;
};

export function createSQLiteMigrationSetCustody(
  options: MigrationSetOptions,
): SqlArtifactCustody<SQLiteMigrationManifest> {
  const v1 = options.ledgerMode === "v1";
  const formUrl =
    options.formUrl ??
    (v1 ? V1_ARTIFACT_FORMS.SQLiteMigrationSet.url : SQLITE_MIGRATION_SET_FORM_URL);
  if (
    v1
      ? formUrl !== V1_ARTIFACT_FORMS.SQLiteMigrationSet.url
      : formUrl !== SQLITE_MIGRATION_SET_FORM_URL_0_2_0 &&
        formUrl !== SQLITE_MIGRATION_SET_FORM_URL_0_3_0 &&
        formUrl !== SQLITE_MIGRATION_SET_FORM_URL_0_4_0
  )
    throw new TypeError("SQLiteMigrationSet Form identity is unsupported");
  return createSqlArtifactCustody({
    ...options,
    layout: "migration-set-0071",
    formUrl,
    limits: SQLITE_MIGRATION_SET_LIMITS,
    parseSpec: parseSQLiteMigrationSetSpec,
    parseManifest: parseSQLiteMigrationManifest,
    validatePayload: validateSQLiteMigrationPayload,
    projectVerified: projectSQLiteMigrationVerified,
    validateFile: validSqlFile,
    invalidArtifact: () => new SQLiteMigrationSetValidationError("invalid_artifact"),
    invalidManifest: () => new SQLiteMigrationSetValidationError("invalid_manifest"),
    failureNoun: "Migration",
  });
}

export function createSQLiteMigrationSetForm(
  options: MigrationSetOptions & { readonly targetKey: string },
): V2Form {
  return createSQLiteMigrationSetHost(options).form;
}

export function createSQLiteMigrationSetHost(
  options: MigrationSetOptions & { readonly targetKey: string },
): {
  readonly custody: SqlArtifactCustody<SQLiteMigrationManifest>;
  readonly form: V2Form;
} {
  if (!options.targetKey) throw new TypeError("targetKey is required");
  const custody = createSQLiteMigrationSetCustody(options);
  return { custody, form: createSQLiteMigrationSetFormWithCustody(options, custody) };
}

function createSQLiteMigrationSetFormWithCustody(
  options: MigrationSetOptions & { readonly targetKey: string },
  custody: SqlArtifactCustody<SQLiteMigrationManifest>,
): V2Form {
  return {
    validateCreate(spec) {
      try {
        parseSQLiteMigrationSetSpec(spec);
      } catch (error) {
        if (error instanceof SQLiteMigrationSetValidationError)
          throw new TakoformV2Error(error.code, 422);
        throw error;
      }
    },
    validateUpdate(previousSpec, spec) {
      try {
        validateSQLiteMigrationSetUpdate(previousSpec, spec);
      } catch (error) {
        if (error instanceof SQLiteMigrationSetValidationError)
          throw new TakoformV2Error(error.code, 422);
        throw error;
      }
    },
    rejectDeleteWhileReferenced: true,
    backend: {
      id:
        options.ledgerMode === "v1"
          ? SQLITE_MIGRATION_SET_V1_BACKEND_ID
          : SQLITE_MIGRATION_SET_BACKEND_ID,
      targetKey: options.targetKey,
      execute: custody.execute,
      reconcile: custody.execute,
    },
  };
}

async function validSqlFile(bytes: Uint8Array): Promise<boolean> {
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
    return false;
  try {
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}
