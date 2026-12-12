import { canonical, identifier, object, type Document } from "../core/json.ts";
import { invalidSpec } from "../core/problem.ts";
import type { Form, Reference } from "../core/model.ts";
import { MODULE_WORKER_FORM } from "./static-forms.ts";

export const DURABLE_WORKFLOW_FORM = "https://edge.forms.takoform.com/forms/DurableWorkflow/1.0.0/";
export const WORKFLOW_STATUSES = [
  "queued",
  "running",
  "sleeping",
  "waiting",
  "complete",
  "errored",
  "terminated",
] as const;
export type WorkflowStatus = (typeof WORKFLOW_STATUSES)[number];
export type WorkflowCounts = Record<WorkflowStatus, number>;
export type WorkflowSpec = { worker: { resourceUid: string }; className: string };

const reserved = new Set(
  "await break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with yield implements interface let package private protected public static eval arguments __proto__".split(
    " ",
  ),
);
export function validWorkflowClassName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(value) &&
    !reserved.has(value)
  );
}
const exact = (value: Document, keys: string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
export function validateWorkflowSpec(
  spec: Document,
  privateNames: readonly string[],
  prior: Document | null,
): { spec: Document; references: Reference[] } {
  if (
    privateNames.length ||
    !object(spec) ||
    !exact(spec, ["worker", "className"]) ||
    !object(spec.worker) ||
    !exact(spec.worker, ["resourceUid"]) ||
    !identifier(spec.worker.resourceUid) ||
    !validWorkflowClassName(spec.className)
  )
    return invalidSpec();
  const normalized: WorkflowSpec = {
    worker: { resourceUid: spec.worker.resourceUid },
    className: spec.className,
  };
  if (prior && canonical(normalized) !== canonical(prior)) return invalidSpec();
  return {
    spec: normalized,
    references: [{ uid: normalized.worker.resourceUid, forms: [MODULE_WORKER_FORM] }],
  };
}
export function emptyWorkflowCounts(): WorkflowCounts {
  return { queued: 0, running: 0, sleeping: 0, waiting: 0, complete: 0, errored: 0, terminated: 0 };
}
export function workflowObservation(ready: boolean, counts: WorkflowCounts) {
  return { observed: { ready, instanceCounts: counts }, output: {} };
}
export function validWorkflowObservation(observed: unknown, output: unknown): boolean {
  if (
    !object(observed) ||
    !exact(observed, ["ready", "instanceCounts"]) ||
    typeof observed.ready !== "boolean" ||
    !object(observed.instanceCounts) ||
    !exact(observed.instanceCounts, [...WORKFLOW_STATUSES]) ||
    !WORKFLOW_STATUSES.every(
      (k) =>
        Number.isSafeInteger((observed.instanceCounts as Document)[k]) &&
        ((observed.instanceCounts as Document)[k] as number) >= 0,
    )
  )
    return false;
  return object(output) && Object.keys(output).length === 0;
}
export const durableWorkflowForm: Form = {
  form: DURABLE_WORKFLOW_FORM,
  update: true,
  privateInputs: false,
  interfaces: [],
  listed: false,
  failureCodes: [
    "dependency_conflict",
    "class_abi_mismatch",
    "retirement_failed",
    "cleanup_failed",
    "backend_unavailable",
  ],
  retainFailedReferences: true,
  validate: validateWorkflowSpec,
};
