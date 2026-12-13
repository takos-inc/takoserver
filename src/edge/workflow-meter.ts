import { get, put, scan, type Transaction } from "../storage/transaction.ts";

export const WORKFLOW_STEPS_METER = "https://edge.forms.takoform.com/meters/workflow-steps/1.0.0";

export type WorkflowMeterKind = "start" | "do" | "sleep" | "waitForEvent";
export type WorkflowMeterEvent = {
  id: string;
  occurredAt: number;
  kind: WorkflowMeterKind;
};
export type WorkflowMeterState = { meterId?: string; meterSequence?: number };

const BUCKET = (uid: string) => `workflow-meter:${uid}`;
const timestamp = (at: number) => {
  if (!Number.isSafeInteger(at) || at < 0 || at > 8_640_000_000_000_000)
    throw new TypeError("Invalid workflow meter timestamp");
  return String(at).padStart(16, "0");
};

/** The caller must write the instance transition in this same Store transaction. */
export function* recordWorkflowMeter(
  uid: string,
  instance: WorkflowMeterState,
  occurredAt: number,
  kind: WorkflowMeterKind,
): Transaction<void> {
  if (!instance.meterId || !/^[0-9a-f-]{36}$/.test(instance.meterId))
    throw new Error("Missing workflow meter identity");
  const sequence = instance.meterSequence ?? 0;
  if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence >= Number.MAX_SAFE_INTEGER)
    throw new Error("Workflow meter sequence exhausted");
  const key = `${timestamp(occurredAt)}:${instance.meterId}:${String(sequence).padStart(16, "0")}`;
  if (yield* get(BUCKET(uid), key)) throw new Error("Duplicate workflow meter event");
  yield* put(BUCKET(uid), key, { occurredAt, kind });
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
  const rows = yield* scan<{ occurredAt: number; kind: WorkflowMeterKind }>(
    BUCKET(uid),
    "",
    after ?? timestamp(from),
    limit,
  );
  const events: WorkflowMeterEvent[] = [];
  for (const row of rows) {
    if (row.key >= timestamp(to)) break;
    events.push({ id: row.key, occurredAt: row.value.occurredAt, kind: row.value.kind });
  }
  return {
    events,
    next: rows.length === limit && events.length === limit ? (rows.at(-1)?.key ?? null) : null,
  };
}
