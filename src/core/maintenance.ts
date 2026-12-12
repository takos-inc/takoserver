import { get, put, remove, scan, type Transaction } from "../storage/transaction.ts";
import { operationOrder, type Receipt } from "./records.ts";
import type { Operation } from "./model.ts";

export const REPLAY_SECONDS = 86400;
const RETAIN = "core-retain-until";
type Retention = { key: string; id: string | null };

// Terminal time is the lower bound. Pending operations never receive a deletion deadline.
export function* retain(key: string, id: string | null, at: string): Transaction<void> {
  const deadline = new Date(Date.parse(at) + REPLAY_SECONDS * 1000).toISOString();
  yield* put(RETAIN, `${deadline}:${key}`, { key, id } satisfies Retention);
}
export function* prune(now: string, limit: number): Transaction<number> {
  const page = yield* scan<Retention>(RETAIN, "", null, limit);
  let count = 0;
  for (const row of page) {
    if (row.key.slice(0, 24) >= now) break;
    const { id, key } = row.value;
    const receipt = yield* get<Receipt>("replay", key);
    if (!receipt || receipt.operationId !== id) throw new Error("Invalid Core retention receipt");
    if (id !== null) {
      const op = yield* get<Operation>("operation", id);
      if (!op || op.status === "pending" || (yield* get("outbox", id)))
        throw new Error("Retention requires a terminal operation");
      yield* remove("ordered", operationOrder(op));
      yield* remove("operation", id);
    }
    yield* remove("replay", key);
    yield* remove(RETAIN, row.key);
    count++;
  }
  return count;
}

// The first eligible instant is strictly after the inclusive retention or hold bound.
export function* nextDeadline(): Transaction<number | null> {
  let next: number | null = null;
  for (const bucket of [RETAIN, "settlement_due"]) {
    const [row] = yield* scan(bucket, "", null, 1);
    if (!row) continue;
    const deadline = Date.parse(row.key.slice(0, 24)) + 1;
    if (!Number.isSafeInteger(deadline)) throw new Error("Invalid maintenance deadline");
    if (next === null || deadline < next) next = deadline;
  }
  return next;
}
