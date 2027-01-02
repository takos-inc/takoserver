import { get, put, remove, scan, type Transaction } from "../storage/transaction.ts";
import { identifier } from "./json.ts";
import type { FailedCreateRecoveryRequest } from "./failed-create-recovery.ts";
import type { Principal } from "./access.ts";
import type { Sealed } from "./keys.ts";
import type { FailedCreateRecoveryOrigin, Form, Operation, Reference, Resource } from "./model.ts";
import { busy, dependencyConflict, invalidSpec, notFound, Problem } from "./problem.ts";

export type RecordState = {
  resource: Resource;
  confirmedRefs: string[];
  stagedRefs: string[];
  unresolved: string[];
  secrets: Sealed | null;
  // Keyed, scoped equality proof only. Never part of a Resource or target Job.
  privateCommitment?: string;
  staged: Sealed | null;
};
export type Receipt = { digest: string; operationId: string | null; deletedUid?: string };
export type Pending = {
  claimed: boolean;
  key: string;
  // Internal acceptance proof. Never included in Operation, Job, or HTTP output.
  managementCredentialId?: string;
  managementActor?: string;
  privateSource?: "temporary" | "retained";
  failedCreateRecovery?: {
    origin: FailedCreateRecoveryOrigin;
    principal: Principal;
    request: FailedCreateRecoveryRequest;
  };
  leaseUntil?: number;
  attemptToken?: string;
  /** How often a lookup proved that the attempts so far had changed nothing, and
   * gave the intent back to be executed again. */
  repeats?: number;
};
export function* resource(uid: string): Transaction<RecordState> {
  return (yield* get<RecordState>("resource", uid)) ?? notFound();
}
export function* operation(id: string): Transaction<Operation> {
  return (yield* get<Operation>("operation", id)) ?? notFound();
}
export function refs(state: RecordState) {
  return new Set([...state.confirmedRefs, ...state.stagedRefs, ...state.unresolved]);
}
export function* saveResource(
  uid: string,
  before: Set<string>,
  state: RecordState | null,
): Transaction<void> {
  const after = state ? refs(state) : new Set<string>();
  for (const id of before) if (!after.has(id)) yield* remove("reference", id + ":" + uid);
  for (const id of after) if (!before.has(id)) yield* put("reference", id + ":" + uid, true);
  if (state) yield* put("resource", uid, state);
  else yield* remove("resource", uid);
}
export function* verifyReferences(
  forms: Map<string, Form>,
  uid: string,
  declared: Reference[],
): Transaction<string[]> {
  const targets = new Map<string, RecordState>();
  for (const ref of declared) {
    if (!identifier(ref.uid)) invalidSpec();
    if (!targets.has(ref.uid)) {
      const target = yield* get<RecordState>("resource", ref.uid);
      if (!target) throw new Problem(422, "reference-not-found");
      targets.set(ref.uid, target);
    }
  }
  for (const ref of declared) {
    const target = targets.get(ref.uid)?.resource;
    if (
      !target ||
      (!ref.forms && !ref.interface) ||
      (ref.forms && !ref.forms.includes(target.form)) ||
      (ref.interface && !forms.get(target.form)?.interfaces.includes(ref.interface))
    )
      invalidSpec();
    ref.check?.(target);
  }
  const seen = new Set<string>();
  const stack = [...targets.keys()];
  while (stack.length) {
    const current = stack.pop() as string;
    if (current === uid) invalidSpec();
    if (seen.has(current)) continue;
    seen.add(current);
    const next = targets.get(current) ?? (yield* resource(current));
    for (const id of refs(next)) if (!seen.has(id)) stack.push(id);
  }
  for (const ref of declared) {
    const target = targets.get(ref.uid)?.resource;
    if (ref.busyWhenPending && target?.phase === "pending") busy(target.lastOperation);
    if (!target?.confirmed || target.phase === "deleting" || (ref.ready && !ref.ready(target)))
      dependencyConflict();
  }
  return [...targets.keys()];
}
export function* checkDelete(uid: string): Transaction<void> {
  if ((yield* scan("reference", uid + ":", null, 1)).length) dependencyConflict();
}
export function* count(): Transaction<number> {
  return (yield* get<number>("metadata", "live")) ?? 0;
}
export function operationOrder(op: Operation) {
  // Fixed-width inverted millisecond and UUID yield descending order on an ascending index.
  return (
    String(999999999999999 - Date.parse(op.createdAt)).padStart(15, "0") +
    ":" +
    op.id.slice(3).replace(/[0-9a-f]/g, (c) => (15 - Number.parseInt(c, 16)).toString(16))
  );
}
