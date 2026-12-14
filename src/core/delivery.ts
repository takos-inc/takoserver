import { retainMeterRetirement } from "../settlement/interval.ts";
import { retain } from "./maintenance.ts";
import { settleAction } from "../billing/runtime.ts";
import type { Settlement } from "../settlement/domain.ts";
import { get, put, remove, type Transaction } from "../storage/transaction.ts";
import { count, operation, resource, refs, saveResource, type Pending } from "./records.ts";
import type { Evidence, Job, Observation, Operation, Resource, Form } from "./model.ts";
import { object } from "./json.ts";
import type { Sealed } from "./keys.ts";

type Claim = {
  job: Job;
  secrets: Sealed | null;
  privateSource?: Pending["privateSource"];
  privateCommitment?: string;
  reconcile: boolean;
  accepted: number;
};
export function* claim(organization: string, id: string, now: string): Transaction<Claim | null> {
  const pending = yield* get<Pending>("outbox", id);
  if (!pending) return null;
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
  if (!pending.claimed) {
    // Persist uncertainty before crossing the transaction boundary. A crash here can only trigger a lookup.
    yield* put("outbox", id, { ...pending, claimed: true });
    yield* put("operation", id, { ...op, reconciling: true, effect: "unknown", updatedAt: now });
  }
  return {
    job,
    secrets: op.action === "delete" ? null : state.staged,
    privateSource: pending.privateSource,
    privateCommitment: op.action === "delete" ? undefined : state.privateCommitment,
    reconcile: pending.claimed,
    accepted: Date.parse(op.createdAt),
  };
}
export function updateObservation(r: Resource, o: Observation) {
  if (
    !object(o.observed) ||
    !object(o.output) ||
    !Number.isFinite(Date.parse(o.observedAt)) ||
    new Date(o.observedAt).toISOString() !== o.observedAt
  )
    throw new Error("Invalid observation");
  if (r.observedAt !== null && o.observedAt < r.observedAt) return;
  r.observedAt = o.observedAt;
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
    op.error =
      result.code === "private_inputs_expired"
        ? { code: "private_inputs_expired", message: "Private inputs expired" }
        : {
            code:
              result.code && form?.failureCodes?.includes(result.code)
                ? result.code
                : "execution_failed",
            message: "Execution failed",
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
  yield* retain(intent.key, op.id, op.updatedAt > op.createdAt ? op.updatedAt : op.createdAt);
  yield* remove("outbox", op.id);
  return op;
}
