import { TakoformV2Error, type V2BackendResult, type V2Execution, type V2Form } from "../types.ts";
import {
  OBJECT_BUCKET_LIMITS,
  ObjectBucketValidationError,
  parseObjectBucketSpec,
  validateObjectBucketUpdate,
} from "./object-bucket.ts";
import { OBJECT_BUCKET_EOF_COUNTED_FORM_URL } from "./object-bucket-binding-profile.ts";

export const OBJECT_BUCKET_BACKEND_ID = "selfhost-v2-object-bucket-filesystem-v1";
const BACKEND_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;

/** Select one trusted implementation identity before any Resource effect. */
export function resolveObjectBucketBackendId(backendId: unknown, supplied: boolean): string {
  if (!supplied) return OBJECT_BUCKET_BACKEND_ID;
  if (typeof backendId !== "string" || !BACKEND_ID.test(backendId)) {
    throw new TypeError("ObjectBucket backendId must be an exact nonempty identifier");
  }
  return backendId;
}

export interface ObjectBucketIdentity {
  /** Exact implementation identity when supplied by v1 native composition. */
  readonly backendId?: string;
  readonly targetKey: string;
  readonly principal: string;
  readonly space: string;
  readonly resourceUid: string;
}

export type ObjectBucketPresence = "ready" | "absent" | "conflict" | "unknown";

interface ObjectBucketOperationInput {
  readonly identity: ObjectBucketIdentity;
  readonly operationId: string;
  readonly generation?: number;
  readonly leaseToken?: string;
  readonly backendId?: string;
}

/** Narrow Form-to-store port; the provider implementation is injected by composition. */
export interface ObjectBucketStore {
  create(input: ObjectBucketOperationInput): Promise<ObjectBucketPresence>;
  reconcileCreate(input: ObjectBucketOperationInput): Promise<ObjectBucketPresence>;
  observe(identity: ObjectBucketIdentity): Promise<ObjectBucketPresence>;
  delete(input: ObjectBucketOperationInput): Promise<"deleted" | "conflict" | "unknown">;
  readonly inspectUpdate?: (
    input: Required<ObjectBucketOperationInput>,
  ) => Promise<ObjectBucketPresence>;
}

const COMPLETE_OBSERVATION = Object.freeze({
  maxKeyBytes: OBJECT_BUCKET_LIMITS.maxKeyBytes,
  maxObjectBytes: OBJECT_BUCKET_LIMITS.maxObjectBytes,
  maxSinglePutBytes: OBJECT_BUCKET_LIMITS.maxSinglePutBytes,
  maxMultipartParts: OBJECT_BUCKET_LIMITS.maxMultipartParts,
  consistency: OBJECT_BUCKET_LIMITS.consistency,
});

function identity(input: V2Execution, targetKey: string): ObjectBucketIdentity {
  return {
    targetKey,
    principal: input.principal,
    space: input.space,
    resourceUid: input.resourceUid,
  };
}

function completed(bucketExists: boolean): V2BackendResult {
  return {
    kind: "complete",
    observed: { bucketExists, ...COMPLETE_OBSERVATION },
    output: {},
  };
}

function noEffect(code: string): V2BackendResult {
  return { kind: "no_effect", code, message: code };
}

function unknown(code: string): V2BackendResult {
  return { kind: "unknown", code, message: code };
}

function invalidSpec(error: unknown): never {
  if (error instanceof ObjectBucketValidationError) {
    throw new TakoformV2Error(error.code, 422);
  }
  throw error;
}

export function createObjectBucketForm(options: {
  readonly store: ObjectBucketStore;
  readonly targetKey: string;
  /** Trusted operator-selected implementation; absent keeps existing filesystem identity. */
  readonly backendId?: string;
}): V2Form {
  if (!options.targetKey) throw new TypeError("targetKey is required");
  const { store, targetKey } = options;
  const backendId = resolveObjectBucketBackendId(
    options.backendId,
    Object.hasOwn(options, "backendId"),
  );

  const run = async (input: V2Execution, reconciling: boolean): Promise<V2BackendResult> => {
    const operation = {
      identity: identity(input, targetKey),
      operationId: input.operationId,
      generation: input.generation,
      leaseToken: input.leaseToken,
      backendId: input.backendId,
    };
    try {
      if (input.action === "create") {
        const state = reconciling
          ? await store.reconcileCreate(operation)
          : await store.create(operation);
        if (state === "ready") return completed(true);
        if (reconciling && state === "absent") return noEffect("object_bucket_create_not_recorded");
        if (state === "conflict") return noEffect("object_bucket_ownership_conflict");
        return unknown("object_bucket_ownership_unavailable");
      }
      if (input.action === "update") {
        const state = store.inspectUpdate
          ? await store.inspectUpdate(operation)
          : await store.observe(operation.identity);
        if (state === "ready") return completed(true);
        if (state === "conflict") return noEffect("object_bucket_ownership_conflict");
        if (state === "absent") return noEffect("object_bucket_unavailable");
        return unknown("object_bucket_ownership_unavailable");
      }
      const result = await store.delete(operation);
      if (result === "deleted") return completed(false);
      if (result === "conflict") return noEffect("object_bucket_ownership_conflict");
      return unknown("object_bucket_delete_unavailable");
    } catch {
      return unknown("object_bucket_backend_unavailable");
    }
  };

  return {
    validateCreate(spec) {
      try {
        parseObjectBucketSpec(spec);
      } catch (error) {
        invalidSpec(error);
      }
    },
    validateUpdate(previousSpec, spec) {
      try {
        validateObjectBucketUpdate(previousSpec, spec);
      } catch (error) {
        invalidSpec(error);
      }
    },
    rejectDeleteWhileReferenced: true,
    backend: {
      id: backendId,
      targetKey,
      execute: (input) => run(input, false),
      reconcile: (input) => run(input, true),
    },
  };
}

/**
 * New Form management seam, deliberately unsupported without a qualified body
 * profile port. A caller-provided Form string cannot supply that capability.
 * This constructor is not entered into the default support/registration map.
 */
export function createObjectBucketStreamForm(
  options: Parameters<typeof createObjectBucketForm>[0],
): V2Form {
  const managed = createObjectBucketForm(options);
  const unavailable = async (execution: V2Execution): Promise<V2BackendResult> => {
    if (
      execution.form !== OBJECT_BUCKET_EOF_COUNTED_FORM_URL ||
      execution.targetKey !== managed.backend.targetKey ||
      execution.backendId !== managed.backend.id
    )
      return unknown("object_bucket_forward_identity_unavailable");
    return unknown("object_bucket_forward_body_profile_unavailable");
  };
  return {
    ...managed,
    backend: { ...managed.backend, execute: unavailable, reconcile: unavailable },
  };
}
