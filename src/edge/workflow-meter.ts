import { get, put, remove, scan, type Transaction } from "../storage/transaction.ts";

export const WORKFLOW_STEPS_METER = "https://edge.forms.takoform.com/meters/workflow-steps/1.0.0";

export type WorkflowMeterKind = "start" | "do" | "sleep" | "waitForEvent";
export type WorkflowPermit = {
  holdId: string;
  slot: string;
  admittedAt: number;
  expiresAt: number;
};
export type WorkflowMeterEvent = {
  id: string;
  occurredAt: number;
  kind: WorkflowMeterKind;
  permit?: WorkflowPermit;
};
export type WorkflowMeterState = {
  meterId?: string;
  meterSequence?: number;
  meterOpenedAt?: number;
  budgetAttempt?: { permit: WorkflowPermit };
};

const BUCKET = (uid: string) => `workflow-meter:${uid}`;
const timestamp = (at: number) => {
  if (!Number.isSafeInteger(at) || at < 0 || at > 8_640_000_000_000_000)
    throw new TypeError("Invalid workflow meter timestamp");
  return String(at).padStart(16, "0");
};

const ACTIVE = (uid: string) => `workflow-meter-open:${uid}`;
export type WorkflowMeterBoundary = { since: number; through: number };

function validateBoundary(boundary: WorkflowMeterBoundary) {
  timestamp(boundary.since);
  timestamp(boundary.through);
  if (boundary.since > boundary.through) throw new Error("Invalid workflow meter boundary");
}

function activeKey(instance: WorkflowMeterState, at: number): string {
  if (!instance.meterId || !/^[0-9a-f-]{36}$/.test(instance.meterId))
    throw new Error("Missing workflow meter identity");
  return `${timestamp(at)}:${instance.meterId}`;
}

// Index the oldest outstanding writer. An execution can emit no events until
// this claim has committed, and it keeps the claim through physical retirement.
export function* openWorkflowMeter(
  uid: string,
  boundary: WorkflowMeterBoundary | undefined,
  instance: WorkflowMeterState,
  at: number,
): Transaction<boolean> {
  if (!boundary) return true; // Legacy namespaces have diagnostic reads only.
  validateBoundary(boundary);
  if (at < boundary.through) return false;
  const key = activeKey(instance, at);
  if (instance.meterOpenedAt !== undefined || (yield* get(ACTIVE(uid), key)) !== null)
    throw new Error("Duplicate workflow meter owner");
  instance.meterOpenedAt = at;
  yield* put(ACTIVE(uid), key, at);
  return true;
}

export function* retireWorkflowMeter(uid: string, instance: WorkflowMeterState): Transaction<void> {
  const at = instance.meterOpenedAt;
  if (at === undefined) return;
  const key = activeKey(instance, at);
  if ((yield* get<number>(ACTIVE(uid), key)) !== at)
    throw new Error("Missing workflow meter owner");
  // Fencing a runtime proves it stopped. It cannot prove the outcome of a
  // previously entered effect. Keep the closure barrier through owner recovery
  // and deletion until the unresolved attempt is reconciled.
  if (instance.budgetAttempt) return;
  yield* remove(ACTIVE(uid), key);
  delete instance.meterOpenedAt;
}

export function* closeWorkflowMeter(
  uid: string,
  boundary: WorkflowMeterBoundary,
  from: number,
  to: number,
  observedAt: number,
): Transaction<WorkflowMeterBoundary> {
  validateBoundary(boundary);
  timestamp(from);
  timestamp(to);
  timestamp(observedAt);
  if (
    from < boundary.since ||
    from >= to ||
    Math.floor(from / 60_000) !== Math.floor((to - 1) / 60_000)
  )
    throw new TypeError("Invalid workflow meter interval");
  if (to > observedAt) throw new Error("Workflow meter interval is still open");
  if (to <= boundary.through) return boundary;
  const [first] = yield* scan<number>(ACTIVE(uid), "", null, 1);
  if (first && (!first.key.startsWith(`${timestamp(first.value)}:`) || first.value < to))
    throw new Error("Workflow meter has an unresolved execution");
  return { since: boundary.since, through: to };
}

/** The caller must write the instance transition in this same Store transaction. */
export function* recordWorkflowMeter(
  uid: string,
  instance: WorkflowMeterState,
  occurredAt: number,
  kind: WorkflowMeterKind,
  permit?: WorkflowPermit,
): Transaction<void> {
  if (!instance.meterId || !/^[0-9a-f-]{36}$/.test(instance.meterId))
    throw new Error("Missing workflow meter identity");
  if (instance.meterOpenedAt !== undefined && occurredAt < instance.meterOpenedAt)
    throw new Error("Workflow meter clock moved backwards");
  const sequence = instance.meterSequence ?? 0;
  if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence >= Number.MAX_SAFE_INTEGER)
    throw new Error("Workflow meter sequence exhausted");
  const key = `${timestamp(occurredAt)}:${instance.meterId}:${String(sequence).padStart(16, "0")}`;
  if (yield* get(BUCKET(uid), key)) throw new Error("Duplicate workflow meter event");
  yield* put(BUCKET(uid), key, { occurredAt, kind, ...(permit ? { permit } : {}) });
  instance.meterSequence = sequence + 1;
}

/** Immutable event page. Each row is one step; boundaries use [from, to). */
export function* readWorkflowMeter(
  uid: string,
  from: number,
  to: number,
  after: string | null,
  limit: number,
): Transaction<{ events: WorkflowMeterEvent[]; next: string | null }> {
  timestamp(from);
  timestamp(to);
  if (from >= to || !Number.isSafeInteger(limit) || limit < 1 || limit > 256)
    throw new TypeError("Invalid workflow meter range");
  if (after !== null && (after <= timestamp(from) || after >= timestamp(to)))
    throw new TypeError("Invalid workflow meter cursor");
  const rows = yield* scan<{
    occurredAt: number;
    kind: WorkflowMeterKind;
    permit?: WorkflowPermit;
  }>(BUCKET(uid), "", after ?? timestamp(from), limit);
  const events: WorkflowMeterEvent[] = [];
  for (const row of rows) {
    if (row.key >= timestamp(to)) break;
    events.push({ id: row.key, ...row.value });
  }
  return {
    events,
    next: rows.length === limit && events.length === limit ? (rows.at(-1)?.key ?? null) : null,
  };
}
