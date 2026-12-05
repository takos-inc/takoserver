import type { JsonObject, Sql } from "../ports.ts";
import type { V2Backend, V2BackendResult, V2Execution } from "../takoform-v2/types.ts";
import { EDGE_FORM_URLS } from "./edge-catalog.ts";
import { edgeBackendSpace } from "./edge-forms.ts";
import { temporarilyUnavailable } from "./problem.ts";
import { isIdentifier, isPlainObject, ownGet } from "./validation.ts";
import {
  hasLiveV1InboundReferences,
  ownsV1OperationClaim,
  readConfirmedV1Resource,
} from "./worker-publication-state.ts";

export const V1_DURABLE_WORKFLOW_BACKEND_ID = "takoform-v1-durable-workflow-sql-v1";

export interface V1WorkflowInstanceCounts {
  readonly queued: number;
  readonly running: number;
  readonly sleeping: number;
  readonly waiting: number;
  readonly complete: number;
  readonly errored: number;
  readonly terminated: number;
}

export interface V1WorkflowObserved {
  readonly ready: boolean;
  readonly instanceCounts: V1WorkflowInstanceCounts;
}

export interface V1WorkflowRegistrationInput {
  readonly principal: string;
  readonly space: string;
  readonly workflowUid: string;
  readonly workerUid: string;
  readonly className: string;
  readonly generation: number;
  readonly operationId: string;
  readonly leaseToken: string;
  readonly targetKey: string;
}

export interface V1WorkflowRuntimePort {
  register(input: V1WorkflowRegistrationInput): Promise<"registered" | "continue" | "unknown">;
  unregister(input: V1WorkflowRegistrationInput): Promise<"unregistered" | "continue" | "unknown">;
  observeInstanceCounts(input: {
    readonly principal: string;
    readonly space: string;
    readonly workflowUid: string;
    readonly workerUid: string;
    readonly className: string;
    readonly targetKey: string;
  }): Promise<
    | { readonly ready?: boolean; readonly instanceCounts: V1WorkflowInstanceCounts }
    | { readonly kind: "unknown" }
  >;
}

export interface V1WorkflowBackendOptions {
  readonly sql: Sql;
  readonly targetKey: string;
  readonly runtime: V1WorkflowRuntimePort;
  readonly backendId?: string;
}

const ZERO_COUNTS: V1WorkflowInstanceCounts = Object.freeze({
  queued: 0,
  running: 0,
  sleeping: 0,
  waiting: 0,
  complete: 0,
  errored: 0,
  terminated: 0,
});

function validCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseSpec(
  spec: JsonObject,
): { readonly workerUid: string; readonly className: string } | null {
  const workerUid = ownGet(spec.worker, "resourceUid");
  const className = ownGet(spec, "className");
  if (!isIdentifier(workerUid) || typeof className !== "string" || className.length === 0) {
    return null;
  }
  return { workerUid, className };
}

function validateObservation(
  raw:
    | { readonly ready?: boolean; readonly instanceCounts: V1WorkflowInstanceCounts }
    | { readonly kind: "unknown" },
  defaultReady: boolean,
): V1WorkflowObserved | null {
  if (!isPlainObject(raw) || "kind" in raw) return null;
  const candidate = raw as {
    readonly ready?: unknown;
    readonly instanceCounts?: unknown;
  };
  if (candidate.ready !== undefined && typeof candidate.ready !== "boolean") return null;
  const counts = candidate.instanceCounts;
  if (!isPlainObject(counts)) return null;
  const queued = counts.queued;
  const running = counts.running;
  const sleeping = counts.sleeping;
  const waiting = counts.waiting;
  const complete = counts.complete;
  const errored = counts.errored;
  const terminated = counts.terminated;
  if (
    !validCount(queued) ||
    !validCount(running) ||
    !validCount(sleeping) ||
    !validCount(waiting) ||
    !validCount(complete) ||
    !validCount(errored) ||
    !validCount(terminated)
  ) {
    return null;
  }
  return {
    ready: candidate.ready ?? defaultReady,
    instanceCounts: {
      queued,
      running,
      sleeping,
      waiting,
      complete,
      errored,
      terminated,
    },
  };
}

async function hasCustodyTable(sql: Sql): Promise<boolean> {
  const rows = await sql.query(
    "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'tf_v1_workflow_custody' LIMIT 1",
  );
  return rows.length === 1;
}

async function claimRegisteringCustody(
  sql: Sql,
  input: V1WorkflowRegistrationInput,
): Promise<boolean> {
  if (!(await hasCustodyTable(sql))) return false;
  const nowMs = Date.now();
  const existing = await sql.query(
    "SELECT state, worker_uid, class_name FROM tf_v1_workflow_custody WHERE workflow_uid = ? AND principal = ? LIMIT 1",
    [input.workflowUid, input.principal],
  );
  try {
    if (existing.length === 0) {
      const write = await sql.run(
        `INSERT INTO tf_v1_workflow_custody
           (workflow_uid, principal, worker_uid, class_name, state, generation,
            operation_id, lease_token, updated_at_ms)
         VALUES (?, ?, ?, ?, 'registering', ?, ?, ?, ?)`,
        [
          input.workflowUid,
          input.principal,
          input.workerUid,
          input.className,
          input.generation,
          input.operationId,
          input.leaseToken,
          nowMs,
        ],
      );
      return write.changes === 1;
    }
    const row = existing[0];
    if (
      !row ||
      (row.state !== "registering" && row.state !== "registered") ||
      row.worker_uid !== input.workerUid ||
      row.class_name !== input.className
    ) {
      return false;
    }
    const write = await sql.run(
      `UPDATE tf_v1_workflow_custody
       SET generation = ?, operation_id = ?, lease_token = ?, updated_at_ms = ?
       WHERE workflow_uid = ? AND principal = ? AND state IN ('registering', 'registered')`,
      [
        input.generation,
        input.operationId,
        input.leaseToken,
        nowMs,
        input.workflowUid,
        input.principal,
      ],
    );
    return write.changes === 1;
  } catch {
    return false;
  }
}

async function recordRegisteredCustody(
  sql: Sql,
  input: V1WorkflowRegistrationInput,
): Promise<boolean> {
  if (!(await hasCustodyTable(sql))) return false;
  const nowMs = Date.now();
  try {
    const write = await sql.run(
      `UPDATE tf_v1_workflow_custody
       SET state = 'registered', generation = ?, operation_id = ?, lease_token = ?, updated_at_ms = ?
       WHERE workflow_uid = ? AND principal = ? AND worker_uid = ? AND class_name = ?
         AND state IN ('registering', 'registered')`,
      [
        input.generation,
        input.operationId,
        input.leaseToken,
        nowMs,
        input.workflowUid,
        input.principal,
        input.workerUid,
        input.className,
      ],
    );
    return write.changes === 1;
  } catch {
    return false;
  }
}

async function recordUnregisteredCustody(
  sql: Sql,
  input: V1WorkflowRegistrationInput,
): Promise<boolean> {
  if (!(await hasCustodyTable(sql))) return false;
  const existing = await sql.query(
    "SELECT state FROM tf_v1_workflow_custody WHERE workflow_uid = ? LIMIT 1",
    [input.workflowUid],
  );
  if (existing.length === 0 || existing[0]?.state === "unregistered") return true;
  try {
    const write = await sql.run(
      `UPDATE tf_v1_workflow_custody
       SET state = 'unregistered', generation = ?, operation_id = ?, lease_token = ?, updated_at_ms = ?
       WHERE workflow_uid = ? AND principal = ? AND state IN ('registering', 'registered')`,
      [
        input.generation,
        input.operationId,
        input.leaseToken,
        Date.now(),
        input.workflowUid,
        input.principal,
      ],
    );
    return write.changes === 1;
  } catch {
    return false;
  }
}

/** Live observer for DurableWorkflow/1.0.0/. */
export async function observeV1DurableWorkflow(
  sql: Sql,
  identity: {
    readonly principal: string;
    readonly space: string;
    readonly resourceUid: string;
    readonly targetKey: string;
  },
  spec: JsonObject,
  runtime: Pick<V1WorkflowRuntimePort, "observeInstanceCounts">,
): Promise<V1WorkflowObserved> {
  if (identity.space !== edgeBackendSpace(identity.principal)) {
    return { ready: false, instanceCounts: { ...ZERO_COUNTS } };
  }
  const parsed = parseSpec(spec);
  if (!parsed) throw temporarilyUnavailable({ detail: "DurableWorkflow spec is invalid." });
  const resource = await readConfirmedV1Resource(sql, {
    principal: identity.principal,
    uid: identity.resourceUid,
    formUrl: EDGE_FORM_URLS.DurableWorkflow,
  });
  const raw = await runtime.observeInstanceCounts({
    principal: identity.principal,
    space: identity.space,
    workflowUid: identity.resourceUid,
    workerUid: parsed.workerUid,
    className: parsed.className,
    targetKey: identity.targetKey,
  });
  const observed = validateObservation(raw, resource !== null && resource.phase !== "deleting");
  if (!observed) {
    throw temporarilyUnavailable({ detail: "DurableWorkflow instance counts are unavailable." });
  }
  return observed;
}

/** Native Takoform v1 backend for DurableWorkflow/1.0.0/. */
export function createV1DurableWorkflowBackend(options: V1WorkflowBackendOptions): V2Backend {
  const { sql, targetKey, runtime, backendId = V1_DURABLE_WORKFLOW_BACKEND_ID } = options;
  if (
    !sql ||
    typeof targetKey !== "string" ||
    !targetKey.trim() ||
    typeof runtime?.register !== "function" ||
    typeof runtime?.unregister !== "function" ||
    typeof runtime?.observeInstanceCounts !== "function"
  ) {
    throw new TypeError("DurableWorkflow v1 requires SQL, targetKey, and runtime port");
  }
  if (typeof backendId !== "string" || !backendId.trim()) {
    throw new TypeError("DurableWorkflow backendId is required");
  }

  async function apply(execution: V2Execution): Promise<V2BackendResult> {
    if (
      execution.form !== EDGE_FORM_URLS.DurableWorkflow ||
      execution.backendId !== backendId ||
      execution.targetKey !== targetKey
    ) {
      return { kind: "unknown" };
    }
    if (
      !(await ownsV1OperationClaim(sql, execution, {
        expectedFormUrl: EDGE_FORM_URLS.DurableWorkflow,
      }))
    ) {
      return { kind: "unknown" };
    }
    const parsed = parseSpec(execution.spec);
    if (!parsed) {
      return {
        kind: "no_effect",
        code: "invalid_spec",
        message: "DurableWorkflow spec is invalid.",
      };
    }
    const registration: V1WorkflowRegistrationInput = {
      principal: execution.principal,
      space: execution.space,
      workflowUid: execution.resourceUid,
      workerUid: parsed.workerUid,
      className: parsed.className,
      generation: execution.generation,
      operationId: execution.operationId,
      leaseToken: execution.leaseToken,
      targetKey,
    };

    if (execution.action === "delete") {
      if (!(await hasCustodyTable(sql))) return { kind: "unknown" };
      if (
        await hasLiveV1InboundReferences(sql, {
          principal: execution.principal,
          targetUid: execution.resourceUid,
        })
      ) {
        return {
          kind: "unknown",
          code: "resource_referenced",
          message: "DurableWorkflow still has live inbound references.",
        };
      }
      const outcome = await runtime.unregister(registration);
      if (outcome === "continue") return { kind: "continue" };
      if (outcome !== "unregistered") return { kind: "unknown" };
      if (!(await recordUnregisteredCustody(sql, registration))) {
        return { kind: "unknown" };
      }
      if (
        !(await ownsV1OperationClaim(sql, execution, {
          expectedFormUrl: EDGE_FORM_URLS.DurableWorkflow,
        }))
      ) {
        return { kind: "unknown" };
      }
      return { kind: "complete", observed: {}, output: {} };
    }

    const worker = await readConfirmedV1Resource(sql, {
      principal: execution.principal,
      uid: parsed.workerUid,
      formUrl: EDGE_FORM_URLS.ModuleWorker,
    });
    if (!worker || worker.phase === "deleting") {
      return {
        kind: "unknown",
        code: "worker_unconfirmed",
        message: "Target ModuleWorker is not confirmed.",
      };
    }
    if (!(await claimRegisteringCustody(sql, registration))) {
      return { kind: "unknown" };
    }
    const registered = await runtime.register(registration);
    if (registered === "continue") return { kind: "continue" };
    if (registered !== "registered") return { kind: "unknown" };
    if (!(await recordRegisteredCustody(sql, registration))) {
      return { kind: "unknown" };
    }

    const raw = await runtime.observeInstanceCounts({
      principal: execution.principal,
      space: execution.space,
      workflowUid: execution.resourceUid,
      workerUid: parsed.workerUid,
      className: parsed.className,
      targetKey,
    });
    const observed = validateObservation(raw, true);
    if (!observed) return { kind: "unknown" };
    if (
      !(await ownsV1OperationClaim(sql, execution, {
        expectedFormUrl: EDGE_FORM_URLS.DurableWorkflow,
      }))
    ) {
      return { kind: "unknown" };
    }
    return {
      kind: "complete",
      observed: {
        ready: observed.ready,
        instanceCounts: {
          queued: observed.instanceCounts.queued,
          running: observed.instanceCounts.running,
          sleeping: observed.instanceCounts.sleeping,
          waiting: observed.instanceCounts.waiting,
          complete: observed.instanceCounts.complete,
          errored: observed.instanceCounts.errored,
          terminated: observed.instanceCounts.terminated,
        },
      } satisfies JsonObject,
      output: {},
    };
  }

  return {
    id: backendId,
    targetKey,
    execute: apply,
    reconcile: apply,
  };
}
