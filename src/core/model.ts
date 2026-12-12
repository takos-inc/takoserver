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
  ready?: (resource: Resource) => boolean;
  busyWhenPending?: boolean;
}
export type TargetFailureCode =
  | "database_busy"
  | "migration_history_conflict"
  | "migration_sql_error"
  | "backend_unavailable"
  | "artifact_invalid";
export interface Form {
  form: string;
  update: boolean;
  privateInputs: boolean;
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
  finish?: (resource: Resource, operation: Operation) => Transaction<void>;
  // Return only normalized, non-sensitive data. Every reference must be declared here.
  validate: (
    spec: Document,
    privateNames: readonly string[],
    prior: Document | null,
  ) => { spec: Document; references: Reference[] };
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
  operationId: string;
  resourceUid: string;
  generation: number;
  form: string;
  action: Action;
  spec: Document;
}
export type Evidence =
  | { status: "succeeded"; observation: Observation }
  | {
      status: "failed";
      effect: Uncertain;
      fenced: true;
      code?: "private_inputs_expired" | TargetFailureCode;
      observation?: Observation;
    }
  | { status: "unknown" };
// A target must deduplicate by operation ID, fence by generation, and retain its receipt.
export interface Target {
  execute: (job: Job, inputs: Record<string, string>) => Promise<Evidence>;
  reconcile: (job: Job) => Promise<Evidence>;
  // Returns a definitive receipt or permanently revokes every outstanding attempt.
  fence?: (job: Job) => Promise<Evidence>;
  observe: (organization: string, resource: Resource) => Promise<Observation>;
}
