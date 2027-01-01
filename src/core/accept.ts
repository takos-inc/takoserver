import { retain } from "./maintenance.ts";
import { reserveAction, type RuntimeAccounting } from "../billing/runtime.ts";
import type { Principal } from "./access.ts";
import type { Settlement } from "../settlement/domain.ts";
import { bindAction } from "./binding.ts";
import { get, put, type Transaction } from "../storage/transaction.ts";
import type { Grants } from "./access.ts";
import { admitResource, type ResourceLimit } from "./capacity.ts";
import { canonical, identifier, object } from "./json.ts";
import { retainInputs, type Sealed } from "./keys.ts";
import type { Form, Mutation, Operation, Result } from "./model.ts";
import {
  assertDomainAdmission,
  assertNoForeignDomainAdmission,
  bindDomainOccupancy,
  finishDomainAdmission,
  type DomainAdmissionIntent,
} from "./domain-admission.ts";
import { busy, invalid, invalidSpec, notFound, Problem } from "./problem.ts";
import {
  checkDelete,
  operation,
  operationOrder,
  refs,
  saveResource,
  verifyReferences,
  type RecordState,
  type Receipt,
} from "./records.ts";

export interface Admission {
  principal: Principal;
  profile?: Settlement;
  accounting?: RuntimeAccounting;
  forms: Map<string, Form>;
  capacity: number;
  resourceLimits?: readonly ResourceLimit[];
  grants: Grants;
  mutation: Mutation;
  key: string;
  digest: string;
  uid: string;
  id: string;
  now: string;
  sealed: Sealed | null;
  privateCommitment?: string;
  domainIntent?: DomainAdmissionIntent;
}
export function validateMutation(key: string, m: Mutation) {
  if (!/^[A-Za-z0-9._:-]{16,128}$/.test(key)) invalid();
  if (
    m.action !== "create" &&
    (!identifier(m.uid) ||
      !Number.isSafeInteger(m.generation) ||
      m.generation < 1 ||
      m.generation > 999999999999999)
  )
    invalid();
  if (m.action === "delete") return;
  if (!object(m.body.spec)) invalid();
  const input = m.body.privateInputs;
  if (
    input !== undefined &&
    (!object(input) || Object.values(input).some((s) => typeof s !== "string"))
  )
    invalid();
  if (m.action === "create") {
    const ref = m.body.clientReference;
    if (
      !identifier(m.body.name) ||
      typeof m.body.form !== "string" ||
      (ref !== undefined &&
        (typeof ref !== "string" || Array.from(ref).length > 128 || !ref.isWellFormed()))
    )
      invalid();
  } else if (m.body.force !== undefined && typeof m.body.force !== "boolean") invalid();
}
export function* accept(a: Admission): Transaction<Result> {
  const { forms, capacity, mutation: m, uid, id, key, digest, now, sealed } = a;
  const prior = m.action === "create" ? null : yield* get<RecordState>("resource", uid);
  const receipt = yield* get<Receipt>("replay", key);
  if (m.action !== "create" && !prior && !(m.action === "delete" && receipt?.deletedUid === uid))
    notFound();
  if (receipt) {
    if (receipt.digest !== digest)
      throw new Problem(409, "idempotency-conflict", receipt.operationId ?? undefined);
    if (!receipt.operationId) return { status: 204 };
    const body = yield* operation(receipt.operationId);
    return { status: body.status === "pending" ? 202 : 200, body };
  }
  if (a.domainIntent) yield* assertDomainAdmission(key, digest, a.domainIntent);
  else yield* assertNoForeignDomainAdmission(key);
  if (!a.grants.write) throw new Problem(403, "forbidden");
  const before = prior ? refs(prior) : new Set<string>();
  let state: RecordState;
  if (m.action === "create") {
    const { name, form, clientReference } = m.body;
    if (!forms.get(form)?.listed) invalidSpec();
    if (yield* get("name", name)) throw new Problem(409, "name-conflict");
    const live = yield* admitResource(form, capacity, a.resourceLimits ?? []);
    if (yield* get("uid", uid)) throw new Error("Resource identifier collision");
    state = {
      resource: {
        uid,
        name,
        form,
        clientReference: clientReference ?? null,
        generation: 0,
        spec: {},
        confirmed: null,
        observedAt: null,
        output: {},
        observed: {},
        lastOperation: id,
        createdAt: now,
        lastError: null,
        phase: "pending",
      },
      confirmedRefs: [],
      unresolved: [],
      stagedRefs: [],
      secrets: null,
      staged: null,
    };
    yield* put("uid", uid, true);
    yield* put("name", name, uid);
    yield* put("metadata", "live", live + 1);
  } else {
    if (!prior) notFound();
    state = prior;
    const current = state.resource;
    if (current.generation !== m.generation) throw new Problem(412, "generation-mismatch");
    if (current.phase === "pending" || current.phase === "deleting") busy(current.lastOperation);
    if (current.generation === 999999999999999) throw new Problem(409, "dependency-conflict");
  }
  const r = state.resource;
  if (m.action === "delete") {
    yield* checkDelete(uid);
    r.phase = "deleting";
  } else {
    const form = forms.get(r.form);
    if (!form || (m.action === "update" && !form.update) || (sealed && !form.privateInputs))
      invalidSpec();
    const inputs = sealed ?? state.secrets;
    const next = form.validate(
      m.body.spec,
      inputs?.names ?? [],
      prior ? (r.confirmed?.spec ?? r.spec) : null,
      sealed !== null,
    );
    if (sealed) {
      if (next.retainedPrivateNames !== undefined) invalidSpec();
      form.validatePrivateInputs?.(next.spec, m.body.privateInputs!);
      if (form.immutablePrivateInputs && sealed.names.length) {
        if (!a.privateCommitment || (prior && state.privateCommitment !== a.privateCommitment))
          invalidSpec();
        state.privateCommitment = a.privateCommitment;
      }
    }
    state.stagedRefs = yield* verifyReferences(forms, uid, next.references);
    if (
      m.action === "update" &&
      r.phase === "idle" &&
      r.confirmed &&
      !sealed &&
      !m.body.force &&
      canonical(next.spec) === canonical(r.confirmed.spec)
    ) {
      yield* put("replay", key, { digest, operationId: null });
      yield* retain(key, null, now);
      return { status: 204 };
    }
    state.staged =
      next.retainedPrivateNames === undefined
        ? inputs
        : retainInputs(inputs, next.retainedPrivateNames);
    if (!r.confirmed && next.initialOutput) r.output = next.initialOutput;
    r.spec = next.spec;
    r.phase = "pending";
  }
  r.lastOperation = id;
  r.generation++;
  const op: Operation = {
    id,
    resourceUid: uid,
    generation: r.generation,
    action: m.action,
    status: "pending",
    reconciling: false,
    effect: "none",
    createdAt: now,
    updatedAt: now,
  };
  if (yield* get("operation", id)) throw new Error("Operation identifier collision");
  const admit = forms.get(r.form)?.admit;
  if (admit) yield* admit(r, m.action);
  yield* bindAction(
    a.profile,
    a.principal.organization,
    a.grants,
    r,
    m,
    op,
    a.accounting?.priceVersion,
  );
  if (a.accounting) yield* reserveAction(a.accounting, a.principal, r, op);
  yield* saveResource(uid, before, state);
  yield* put("operation", id, op);
  yield* put("ordered", operationOrder(op), { id, clientReference: r.clientReference });
  yield* put("outbox", id, {
    claimed: false,
    key,
    ...(a.principal.sessionId && m.action !== "delete"
      ? { managementCredentialId: a.principal.sessionId, managementActor: a.principal.actor }
      : {}),
    ...(m.action !== "delete" && state.staged?.names.length
      ? { privateSource: sealed || !r.confirmed ? "temporary" : "retained" }
      : {}),
  });
  yield* put("replay", key, {
    digest,
    operationId: id,
    ...(m.action === "delete" ? { deletedUid: uid } : {}),
  });
  if (a.domainIntent) {
    yield* bindDomainOccupancy(uid, a.principal.organization, a.domainIntent);
    yield* finishDomainAdmission(key, a.domainIntent);
  }
  return { status: 202, body: op };
}
