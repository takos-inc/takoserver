import { reserveAction, type RuntimeAccounting } from "../billing/runtime.ts";
import { requireRuntimeRate } from "../billing/approved-rates.ts";
import type { Settlement } from "../settlement/domain.ts";
import { get, put, type Transaction } from "../storage/transaction.ts";
import type { Grants, Principal } from "./access.ts";
import { canonical, identifier, object, type Document } from "./json.ts";
import type { Form, Operation, Resource, Result } from "./model.ts";
import { invalid, invalidSpec, Problem } from "./problem.ts";
import { resourceLimitReached } from "./capacity.ts";
import { count, operation, operationOrder, resource, type Receipt } from "./records.ts";

/** Exact first-Create identity supplied by a trusted operator adapter. */
export type FailedCreateRecoveryRequest = {
  operationId: string;
  resourceUid: string;
  generation: number;
  name: string;
  form: string;
  clientReference: string | null;
  spec: Document;
};

type Admission = {
  principal: Principal;
  grants: Grants;
  key: string;
  digest: string;
  id: string;
  now: string;
  request: FailedCreateRecoveryRequest;
  forms: Map<string, Form>;
  capacity: number;
  profile?: Settlement;
  accounting?: RuntimeAccounting;
};

export function* checkFailedCreateRecoveryFunding(
  principal: Principal,
  grants: Grants,
  r: Resource,
  op: Operation,
  now: string,
  capacity: number,
  profile?: Settlement,
  accounting?: RuntimeAccounting,
): Transaction<void> {
  if (!grants.write) throw new Problem(403, "forbidden");
  // The resource already counts, so only the limit for all resources applies.
  const live = yield* count();
  if (live > capacity) throw resourceLimitReached("resources", live, capacity);
  if (profile) {
    const current = yield* profile.readBinding(r.uid);
    if (
      !current ||
      !r.settlement ||
      current.paused ||
      current.exitDeadline !== null ||
      canonical(current) !== canonical(r.settlement)
    )
      throw new Problem(409, "billing-conflict");
    if (current.allowanceId && !grants.billing) throw new Problem(403, "forbidden");
    // No second billed Create, but current funding and the approved rate must
    // still be valid in the transaction that accepts or confirms the proof.
    yield* profile.preflight(
      principal.organization,
      r.form,
      { offering: current.offering, allowanceId: current.allowanceId },
      current,
      "switch",
      false,
      now,
    );
    if (accounting && current.allowanceId)
      yield* requireRuntimeRate(
        principal.organization,
        accounting.priceVersion,
        current.allowanceId,
        profile.offering(current.offering),
      );
  } else if (r.settlement) throw new Problem(503, "temporarily-unavailable");
  if (accounting) yield* reserveAction(accounting, principal, r, op);
}

/** One transactional Host intent. Physical ownership and receipt proof belong to Target. */
export function* acceptFailedCreateRecovery(a: Admission): Transaction<Result> {
  const { request: expected, principal, grants, key, digest, id, now, profile, accounting } = a;
  if (
    !/^[A-Za-z0-9._:-]{16,128}$/.test(key) ||
    !identifier(expected.operationId) ||
    !identifier(expected.resourceUid) ||
    !Number.isSafeInteger(expected.generation) ||
    expected.generation < 1 ||
    expected.generation >= 999999999999999 ||
    !identifier(expected.name) ||
    typeof expected.form !== "string" ||
    (expected.clientReference !== null && typeof expected.clientReference !== "string") ||
    !object(expected.spec)
  )
    invalid();
  if (!grants.write) throw new Problem(403, "forbidden");
  const prior = yield* get<Receipt & { kind?: string }>("replay", key);
  if (prior) {
    if (prior.kind !== "failed-create-recovery" || prior.digest !== digest || !prior.operationId)
      throw new Problem(409, "idempotency-conflict", prior.operationId ?? undefined);
    const existing = yield* operation(prior.operationId);
    return { status: existing.status === "pending" ? 202 : 200, body: existing };
  }
  const source = yield* operation(expected.operationId);
  const state = yield* resource(expected.resourceUid);
  const r = state.resource;
  if (
    source.resourceUid !== r.uid ||
    source.action !== "create" ||
    source.generation !== 1 ||
    source.status !== "failed" ||
    source.effect !== "partial" ||
    source.error?.code !== "target_unavailable" ||
    (source.settlement && source.settlement.status !== "released") ||
    r.lastOperation !== source.id ||
    r.lastError?.action !== "create" ||
    r.lastError.effect !== "partial" ||
    r.lastError.code !== "target_unavailable" ||
    r.lastError.message !== source.error.message ||
    r.phase !== "error" ||
    r.confirmed !== null ||
    r.createdAt !== source.createdAt ||
    r.lastError.at !== source.updatedAt ||
    r.generation !== source.generation ||
    r.generation !== expected.generation ||
    r.name !== expected.name ||
    r.form !== expected.form ||
    r.clientReference !== expected.clientReference ||
    canonical(r.spec) !== canonical(expected.spec)
  )
    throw new Problem(409, "dependency-conflict");
  if (yield* get("outbox", source.id)) throw new Problem(409, "dependency-conflict");
  const form = a.forms.get(r.form);
  if (!form?.recoverFailedCreate || form.privateInputs) invalidSpec();
  if (
    state.secrets ||
    state.staged ||
    state.privateCommitment !== undefined ||
    state.confirmedRefs.length ||
    state.stagedRefs.length ||
    state.unresolved.length
  )
    throw new Problem(409, "dependency-conflict");
  const normalized = form.validate(r.spec, [], null);
  if (
    normalized.references.length ||
    normalized.retainedPrivateNames?.length ||
    canonical(normalized.spec) !== canonical(r.spec)
  )
    invalidSpec();
  if (yield* get("operation", id)) throw new Error("Operation identifier collision");
  const next: Operation = {
    id,
    resourceUid: r.uid,
    generation: r.generation + 1,
    action: "create",
    status: "pending",
    reconciling: false,
    effect: "none",
    createdAt: now,
    updatedAt: now,
  };
  yield* checkFailedCreateRecoveryFunding(
    principal,
    grants,
    r,
    next,
    now,
    a.capacity,
    profile,
    accounting,
  );
  r.generation = next.generation;
  r.lastOperation = id;
  r.phase = "pending";
  yield* put("resource", r.uid, state);
  yield* put("operation", id, next);
  yield* put("ordered", operationOrder(next), { id, clientReference: r.clientReference });
  yield* put("outbox", id, {
    key,
    claimed: false,
    failedCreateRecovery: {
      origin: { operationId: source.id, generation: source.generation },
      principal,
      request: expected,
    },
  });
  yield* put("replay", key, { digest, operationId: id, kind: "failed-create-recovery" });
  return { status: 202, body: next };
}
