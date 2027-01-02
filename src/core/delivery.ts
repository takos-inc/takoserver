import { settleAction } from "../billing/runtime.ts";
import type { Settlement } from "../settlement/domain.ts";
import { retainMeterRetirement } from "../settlement/interval.ts";
import { get, put, remove, scan, type Transaction } from "../storage/transaction.ts";
import { failureMessage } from "./attempt.ts";
import { object } from "./json.ts";
import type { Sealed } from "./keys.ts";
import { retain } from "./maintenance.ts";
import type { Evidence, Form, Job, Observation, Operation, Resource } from "./model.ts";
import { count, operation, type Pending, refs, resource, saveResource } from "./records.ts";
import { parseTimestamp } from "./time.ts";

export const DEFAULT_DISPATCH_LEASE_MS = 30_000;
/** An attempt that ends its own object would otherwise do so until the timeout. */
export const MAX_REPEATS = 2;
const OUTBOX_LEASE = "outbox-lease";
type LeaseIndex = { id: string; attemptToken: string };
function leaseIndexKey(leaseUntil: number, id: string): string {
  return `${new Date(leaseUntil).toISOString()}:${id}`;
}

type Claim = {
  job: Job;
  managementCredentialId?: string;
  managementActor?: string;
  secrets: Sealed | null;
  privateSource?: Pending["privateSource"];
  privateCommitment?: string;
  failedCreateRecovery?: Pending["failedCreateRecovery"];
  reconcile: boolean;
  accepted: number;
  attemptToken: string;
  leaseUntil: number;
  repeats: number;
};
/** Only the holder of the latest token has the intent. */
function* lease(
  id: string,
  pending: Pending,
  attemptToken: string,
  leaseUntil: number,
): Transaction<void> {
  if (pending.leaseUntil !== undefined)
    yield* remove(OUTBOX_LEASE, leaseIndexKey(pending.leaseUntil, id));
  yield* put("outbox", id, { ...pending, claimed: true, leaseUntil, attemptToken });
  yield* put(OUTBOX_LEASE, leaseIndexKey(leaseUntil, id), {
    id,
    attemptToken,
  } satisfies LeaseIndex);
}
export function* claim(
  organization: string,
  id: string,
  now: string,
  leaseMs = DEFAULT_DISPATCH_LEASE_MS,
): Transaction<Claim | null> {
  const parsedNow = parseTimestamp(now);
  if (!parsedNow) throw new Error("Invalid claim timestamp");
  const pending = yield* get<Pending>("outbox", id);
  if (!pending) return null;
  if (
    pending.attemptToken !== undefined &&
    pending.leaseUntil !== undefined &&
    parsedNow.ms < pending.leaseUntil
  )
    return null;
  const op = yield* operation(id);
  const state = yield* resource(op.resourceUid);
  const r = state.resource;
  if (op.status !== "pending" || r.lastOperation !== id || r.generation !== op.generation)
    throw new Error("Inconsistent execution intent");
  const job: Job = {
    organization,
    operationId: id,
    resourceUid: r.uid,
    resourceName: r.name,
    generation: op.generation,
    form: r.form,
    action: op.action,
    spec: r.spec,
  };
  const attemptToken = crypto.randomUUID();
  const leaseUntil = parsedNow.ms + leaseMs;
  yield* lease(id, pending, attemptToken, leaseUntil);
  if (!pending.claimed) {
    // Persist uncertainty before crossing the transaction boundary. A crash here can only trigger a lookup.
    yield* put("operation", id, {
      ...op,
      reconciling: true,
      effect: "unknown",
      updatedAt: parsedNow.canonical,
    });
  }
  return {
    job,
    managementCredentialId: pending.managementCredentialId,
    managementActor: pending.managementActor,
    secrets: op.action === "delete" ? null : state.staged,
    privateSource: pending.privateSource,
    privateCommitment: op.action === "delete" ? undefined : state.privateCommitment,
    failedCreateRecovery: pending.failedCreateRecovery,
    reconcile: pending.claimed,
    accepted: Date.parse(op.createdAt),
    attemptToken,
    leaseUntil,
    repeats: pending.repeats ?? 0,
  };
}
/** Whether the intent was given back since this attempt claimed it. Then it belongs
 * to another attempt, whose result this one cannot know. */
export function* isSuperseded(
  id: string,
  { repeats }: Pick<Claim, "repeats">,
): Transaction<boolean> {
  const pending = yield* get<Pending>("outbox", id);
  return pending !== null && (pending.repeats ?? 0) !== repeats;
}
/** Take the intent back before an execution that starts after its lease ran out,
 * so that no lookup that began meanwhile can give it to another attempt. */
export function* renewLease(
  id: string,
  { attemptToken, repeats }: Pick<Claim, "attemptToken" | "repeats">,
  leaseUntil: number,
): Transaction<boolean> {
  const pending = yield* get<Pending>("outbox", id);
  if (!pending || (pending.repeats ?? 0) !== repeats) return false;
  yield* lease(id, pending, attemptToken, leaseUntil);
  return true;
}
/** False: another attempt has the intent. */
export function* releaseLease(
  id: string,
  attemptToken: string,
  changes: Partial<Pending> = {},
): Transaction<boolean> {
  const pending = yield* get<Pending>("outbox", id);
  if (!pending || pending.attemptToken !== attemptToken) return false;
  if (pending.leaseUntil !== undefined)
    yield* remove(OUTBOX_LEASE, leaseIndexKey(pending.leaseUntil, id));
  const { leaseUntil: _leaseUntil, attemptToken: _attemptToken, ...rest } = pending;
  yield* put("outbox", id, { ...rest, ...changes });
  return true;
}
/** Give the intent back after a lookup proved that nothing was changed. The next
 * delivery executes it like a new one, within the time of the same operation. */
export function* repeat(
  id: string,
  { attemptToken, repeats }: Pick<Claim, "attemptToken" | "repeats">,
  now: string,
): Transaction<boolean> {
  if (!(yield* releaseLease(id, attemptToken, { claimed: false, repeats: repeats + 1 })))
    return false;
  const op = yield* operation(id);
  yield* put("operation", id, { ...op, reconciling: false, effect: "none", updatedAt: now });
  return true;
}
export function* releaseExpiredLeases(now: string, limit: number): Transaction<number> {
  const parsedNow = parseTimestamp(now);
  if (!parsedNow) throw new Error("Invalid maintenance timestamp");
  const page = yield* scan<LeaseIndex>(OUTBOX_LEASE, "", null, limit);
  let released = 0;
  for (const row of page) {
    if (row.key.slice(0, 24) > parsedNow.canonical) break;
    const pending = yield* get<Pending>("outbox", row.value.id);
    if (pending && pending.attemptToken === row.value.attemptToken) {
      const { leaseUntil: _leaseUntil, attemptToken: _attemptToken, ...rest } = pending;
      yield* put("outbox", row.value.id, rest);
    }
    yield* remove(OUTBOX_LEASE, row.key);
    released++;
  }
  return released;
}
export function* nextOutboxLeaseDeadline(): Transaction<number | null> {
  const [row] = yield* scan<LeaseIndex>(OUTBOX_LEASE, "", null, 1);
  if (!row) return null;
  const deadline = Date.parse(row.key.slice(0, 24));
  if (!Number.isSafeInteger(deadline)) throw new Error("Invalid outbox lease deadline");
  return deadline;
}
export function updateObservation(r: Resource, o: Observation) {
  const observedAt = parseTimestamp(o.observedAt);
  if (!object(o.observed) || !object(o.output) || !observedAt)
    throw new Error("Invalid observation");
  const existing = r.observedAt !== null ? parseTimestamp(r.observedAt) : null;
  if (existing !== null && observedAt.ms < existing.ms) return;
  r.observedAt = observedAt.canonical;
  r.observed = o.observed;
  if (r.confirmed) r.output = o.output;
}
export function* settle(
  job: Job,
  result: Evidence,
  now: string,
  profile?: Settlement,
  form?: Form,
): Transaction<Operation> {
  const op = yield* operation(job.operationId);
  if (op.status !== "pending" || result.status === "unknown") return op;
  const state = yield* resource(op.resourceUid);
  const r = state.resource;
  if (
    !op.reconciling ||
    op.generation !== job.generation ||
    op.resourceUid !== job.resourceUid ||
    r.generation !== job.generation ||
    r.lastOperation !== job.operationId
  )
    throw new Error("Stale execution result");
  const before = refs(state);
  if (r.settlement && !profile) throw new Error("Settlement unavailable");
  if (profile) {
    const released = op.settlement?.status === "released";
    const payment = yield* profile.complete(op.id, r.uid, result.status === "succeeded", now);
    if (payment) op.settlement = payment;
    if (!released) yield* settleAction(op, now);
    if (op.action === "update" && result.status === "succeeded")
      yield* profile.clearCutoff(r.uid, now);
  }
  op.updatedAt = now;
  op.reconciling = false;
  if (result.status === "succeeded") {
    op.status = "succeeded";
    op.effect = "complete";
    if (op.action === "delete") {
      if (profile && r.confirmed && r.settlement) yield* retainMeterRetirement(r.uid, r.form);
      yield* saveResource(r.uid, before, null);
      yield* remove("name", r.name);
      yield* put("metadata", "live", (yield* count()) - 1);
    } else {
      r.phase = "idle";
      r.lastError = null;
      r.confirmed = { generation: r.generation, spec: r.spec };
      updateObservation(r, result.observation);
      state.secrets = state.staged;
      if (state.secrets) delete state.secrets.expiresAt;
      state.confirmedRefs = state.stagedRefs;
      state.staged = null;
      state.stagedRefs = [];
      state.unresolved = [];
      yield* saveResource(r.uid, before, state);
    }
  } else {
    if (result.fenced !== true || !["none", "partial", "unknown"].includes(result.effect))
      throw new Error("Missing final evidence");
    if (result.observation !== undefined) {
      if (!form?.acceptsFailureObservation?.(job, result, result.observation))
        throw new Error("Unexpected failure observation");
      updateObservation(r, result.observation);
    }
    op.status = "failed";
    op.effect = result.effect;
    op.error = {
      code:
        result.code === "private_inputs_expired" ||
        (result.code && form?.failureCodes?.includes(result.code))
          ? result.code
          : "execution_failed",
      message:
        result.message ??
        failureMessage(op.action, result.effect, {
          confirmed: r.confirmed !== null,
          update: form?.update ?? true,
        }),
    };
    r.lastError = { ...op.error, action: op.action, effect: result.effect, at: now };
    r.phase = "error";
    if (result.code === "secret_unavailable" && r.confirmed && form?.privateInputFailure) {
      r.observed = form.privateInputFailure(r);
      r.observedAt = now;
    }
    if (result.effect !== "none" || form?.retainFailedReferences)
      state.unresolved = [...new Set([...state.unresolved, ...state.stagedRefs])];
    if (!r.confirmed && op.action !== "delete")
      state.secrets =
        result.code === "private_inputs_expired" || result.code === "secret_unavailable"
          ? null
          : state.staged;
    state.staged = null;
    state.stagedRefs = [];
    yield* saveResource(r.uid, before, state);
  }
  if (form?.finish) yield* form.finish(r, op, { job, result });
  yield* put("operation", op.id, op);
  const intent = yield* get<Pending>("outbox", op.id);
  if (!intent?.claimed) throw new Error("Missing delivery intent");
  if (intent.leaseUntil !== undefined)
    yield* remove(OUTBOX_LEASE, leaseIndexKey(intent.leaseUntil, op.id));
  yield* retain(intent.key, op.id, op.updatedAt > op.createdAt ? op.updatedAt : op.createdAt);
  yield* remove("outbox", op.id);
  return op;
}
