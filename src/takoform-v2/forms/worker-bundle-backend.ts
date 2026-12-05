import { TakoformV2Error, type V2Form } from "../types.ts";
import {
  createSqlArtifactCustody,
  type SqlArtifactCustody,
  type SqlArtifactCustodyOptions,
  V1_ARTIFACT_FORMS,
} from "./artifact-custody.ts";
import {
  isValidWorkerBundleFileBytes,
  parseWorkerBundleManifest,
  parseWorkerBundleSpec,
  projectWorkerBundleVerified,
  validateWorkerBundlePayload,
  validateWorkerBundleUpdate,
  WORKER_BUNDLE_FORM_URL,
  WORKER_BUNDLE_LIMITS,
  type WorkerBundleManifest,
  WorkerBundleValidationError,
} from "./worker-bundle.ts";

export const WORKER_BUNDLE_V1_BACKEND_ID = V1_ARTIFACT_FORMS.WorkerBundle.id;
export const WORKER_BUNDLE_BACKEND_ID = "selfhost-v2-worker-bundle-sql-v1";

export type WorkerBundleCustody = SqlArtifactCustody<WorkerBundleManifest>;

export function createWorkerBundleCustody(options: SqlArtifactCustodyOptions): WorkerBundleCustody {
  return createSqlArtifactCustody({
    ...options,
    layout: "artifact-0072",
    formUrl:
      options.ledgerMode === "v1" ? V1_ARTIFACT_FORMS.WorkerBundle.url : WORKER_BUNDLE_FORM_URL,
    limits: WORKER_BUNDLE_LIMITS,
    parseSpec: parseWorkerBundleSpec,
    parseManifest: parseWorkerBundleManifest,
    validatePayload: validateWorkerBundlePayload,
    projectVerified: projectWorkerBundleVerified,
    validateFile: async (bytes, _sha256, file) =>
      isValidWorkerBundleFileBytes(file.mediaType, bytes),
    invalidArtifact: () => new WorkerBundleValidationError("invalid_artifact"),
    invalidManifest: () => new WorkerBundleValidationError("invalid_manifest"),
    failureNoun: "Bundle",
  });
}

export function createWorkerBundleHost(
  options: SqlArtifactCustodyOptions & {
    /** Stable opaque identity of this durable local SQL target, never a path or secret. */
    readonly targetKey: string;
  },
): { readonly custody: WorkerBundleCustody; readonly form: V2Form } {
  if (!options.targetKey) throw new TypeError("targetKey is required");
  const custody = createWorkerBundleCustody(options);
  return {
    custody,
    form: createWorkerBundleFormWithCustody(options, custody),
  };
}

/** Verified immutable bytes only; this backend never evaluates Worker code. */
export function createWorkerBundleForm(
  options: SqlArtifactCustodyOptions & {
    /** Stable opaque identity of this durable local SQL target, never a path or secret. */
    targetKey: string;
  },
): V2Form {
  return createWorkerBundleHost(options).form;
}

function createWorkerBundleFormWithCustody(
  options: SqlArtifactCustodyOptions & { readonly targetKey: string },
  custody: WorkerBundleCustody,
): V2Form {
  return {
    validateCreate(spec) {
      try {
        parseWorkerBundleSpec(spec);
      } catch (error) {
        if (error instanceof WorkerBundleValidationError)
          throw new TakoformV2Error(error.code, 422);
        throw error;
      }
    },
    validateUpdate(previousSpec, spec) {
      try {
        validateWorkerBundleUpdate(previousSpec, spec);
      } catch (error) {
        if (error instanceof WorkerBundleValidationError)
          throw new TakoformV2Error(error.code, 422);
        throw error;
      }
    },
    rejectDeleteWhileReferenced: true,
    backend: {
      id: options.ledgerMode === "v1" ? WORKER_BUNDLE_V1_BACKEND_ID : WORKER_BUNDLE_BACKEND_ID,
      targetKey: options.targetKey,
      execute: custody.execute,
      reconcile: custody.execute,
    },
  };
}
