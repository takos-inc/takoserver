import type { ResourceSettlement, OperationSettlement, OfferingRef } from "../settlement/model.ts";
import type { Transaction } from "../storage/transaction.ts";
import type { Document } from "./json.ts";

export type Action = "create" | "update" | "delete";
export type Uncertain = "none" | "partial" | "unknown";
export interface Operation {
  settlement?: OperationSettlement;
  id: string;
  resourceUid: string;
  action: Action;
  generation: number;
  status: "pending" | "succeeded" | "failed";
  reconciling: boolean;
  effect: Uncertain | "complete";
  createdAt: string;
  updatedAt: string;
  error?: { code: string; message: string };
}
export interface Observation {
  observed: Document;
  output: Document;
  observedAt: string;
}
export interface Resource {
  settlement?: ResourceSettlement;
  uid: string;
  form: string;
  name: string;
  clientReference: string | null;
  generation: number;
  confirmed: { generation: number; spec: Document } | null;
  observedAt: string | null;
  phase: "pending" | "idle" | "deleting" | "error";
  spec: Document;
  observed: Document;
  output: Document;
  lastOperation: string;
  lastError: {
    code: string;
    message: string;
    action: Action;
    effect: Uncertain;
    at: string;
  } | null;
  createdAt: string;
}
export interface Reference {
  uid: string;
  forms?: readonly string[];
  interface?: string;
  check?: (resource: Resource) => void;
  ready?: (resource: Resource) => boolean;
  busyWhenPending?: boolean;
}
export type TargetFailureCode =
  | "database_busy"
  | "migration_history_conflict"
  | "migration_sql_error"
  | "backend_unavailable"
  | "artifact_invalid"
  | "artifact_unavailable"
  | "artifact_too_large"
  | "dependency_conflict"
  | "handler_mismatch"
  | "dns_verification_failed"
  | "tls_unavailable"
  | "route_unavailable"
  | "retirement_failed"
  | "cleanup_failed"
  | "execution_failed"
  | "dlq_cycle"
  | "class_abi_mismatch"
  | "health_failed"
  | "image_invalid"
  | "image_too_large"
  | "image_unavailable"
  | "secret_unavailable"
  | "startup_failed"
  // Edge Forms 2.0.0 error codes
  | "artifact_fetch_failed"
  | "artifact_integrity_failed"
  | "binding_conflict"
  | "name_conflict"
  | "quota_exceeded"
  | "target_unavailable"
  | "health_check_failed"
  | "invalid_bundle"
  | "actor_class_not_exported"
  | "secret_missing"
  | "domain_not_allowed"
  | "target_not_public"
  | "tls_issuance_failed"
  | "storage_limit_exceeded"
  | "migration_history_mismatch"
  | "migration_sql_failed"
  | "migration_order_invalid"
  | "unsupported_non_transactional_migration"
  | "queue_backlog_limit_exceeded"
  | "worker_missing_queue_handler"
  | "consumer_already_attached"
  | "invalid_cron_expression"
  | "unsupported_cron_schedule"
  | "worker_missing_scheduled_handler"
  | "image_pull_failed"
  | "container_startup_failed"
  | "unsupported_egress_mode"
  | "unsupported_instance_shape"
  | "unsupported_ephemeral_instance";
export interface Form {
  form: string;
  update: boolean;
  privateInputs: boolean;
  /** Internal, operator-gated proof of an existing object after a failed first Create. */
  recoverFailedCreate?: boolean;
  // Immutable snapshots can be resupplied after lost temporary data, but a
  // subsequent request must prove it carries exactly the original values.
  immutablePrivateInputs?: boolean;
  // A previously usable snapshot can lose its private execution copy.
  privateInputFailure?: (resource: Resource) => Document;
  interfaces: readonly string[];
  listed: boolean;
  failureCodes?: readonly TargetFailureCode[];
  retainFailedReferences?: boolean;
  // A target may attach a state observation to a failure only when that
  // exact failure and the closed result shape are part of the Form contract.
  acceptsFailureObservation?: (
    job: Job,
    failure: Extract<Evidence, { status: "failed" }>,
    observation: Observation,
  ) => boolean;
  // Optional Form invariants are evaluated under the same lock as reference changes.
  admit?: (resource: Resource, action: Action) => Transaction<void>;
  finish?: (
    resource: Resource,
    operation: Operation,
    delivery?: { job: Job; result: Evidence },
  ) => Transaction<void>;
  // Return only normalized, non-sensitive data. Every reference must be declared here.
  validate: (
    spec: Document,
    privateNames: readonly string[],
    prior: Document | null,
    privateInputsPresent?: boolean,
  ) => {
    spec: Document;
    references: Reference[];
    retainedPrivateNames?: readonly string[];
    initialOutput?: Document;
  };
  // Called only for explicit replacement. It must never retain or report values.
  validatePrivateInputs?: (spec: Document, values: Readonly<Record<string, string>>) => void;
}
export type Mutation =
  | {
      action: "create";
      body: {
        settlement?: { offering: OfferingRef; allowanceId?: string | null };
        form: string;
        name: string;
        spec: Document;
        clientReference?: string;
        privateInputs?: Record<string, string>;
      };
    }
  | {
      action: "update";
      uid: string;
      generation: number;
      body: { spec: Document; privateInputs?: Record<string, string>; force?: boolean };
    }
  | { action: "delete"; uid: string; generation: number };
export type Result = { status: 204 } | { status: 200 | 202; body: Operation };
export interface Job {
  organization: string;
  // Immutable display name copied by the Host. Never use it in place of a UID.
  resourceName?: string;
  operationId: string;
  resourceUid: string;
  generation: number;
  form: string;
  action: Action;
  spec: Document;
}
export interface FailedCreateRecoveryOrigin {
  operationId: string;
  generation: number;
}
/** Public Core checks identity; the private adapter owns the durable physical proof. */
export interface FailedCreateRecoveryReceipt extends Document {
  kind: "failed-create-recovery";
  operationId: string;
  resourceUid: string;
  generation: number;
  originalOperationId: string;
  originalGeneration: number;
  form: string;
}
export type Evidence =
  // Trusted, non-public Form evidence stays out of Resource, Operation, and logs.
  | { status: "succeeded"; observation: Observation; receipt?: Document }
  | {
      status: "failed";
      effect: Uncertain;
      fenced: true;
      code?: "private_inputs_expired" | TargetFailureCode;
      /** Becomes `Operation.error.message`. Only text that the target wrote for
       * its customer, never a secret and never what a backend answered. Without
       * it the Host says what the effect means. */
      message?: string;
      observation?: Observation;
    }
  | { status: "unknown" };
// A target must deduplicate by operation ID, fence by generation, and retain its receipt.
export interface Target {
  execute: (job: Job, inputs: Record<string, string>) => Promise<Evidence>;
  reconcile: (job: Job) => Promise<Evidence>;
  // Asked before `reconcile`. True is a proof: every attempt of this operation has
  // ended without a result, the resource was not changed, and nothing that an attempt
  // sent can still change it. The Host then executes the operation again, twice at
  // most. Without this method the Host executes an operation once.
  mayRepeat?: (job: Job) => Promise<boolean>;
  // Private adapter only: verify an already-created object and durably record
  // one receipt for this new operation. It must never create or replace it.
  recoverFailedCreate?: (
    job: Job,
    origin: FailedCreateRecoveryOrigin,
  ) => Promise<
    | { status: "succeeded"; observation: Observation; receipt: FailedCreateRecoveryReceipt }
    | Exclude<Evidence, { status: "succeeded" }>
  >;
  // Returns a definitive receipt or permanently revokes every outstanding attempt.
  fence?: (job: Job) => Promise<Evidence>;
  observe: (organization: string, resource: Resource) => Promise<Observation>;
}
