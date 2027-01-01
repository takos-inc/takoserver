import { get, put, remove, scan, type Transaction } from "../storage/transaction.ts";
import type { Grants } from "./access.ts";
import { admitResource, type ResourceLimit } from "./capacity.ts";
import { canonical } from "./json.ts";
import type { Form, Mutation } from "./model.ts";
import { invalidSpec, notFound, Problem } from "./problem.ts";
import { type Receipt, type RecordState, verifyReferences } from "./records.ts";

export const WORKER_CUSTOM_DOMAIN_FORM =
  "https://edge.forms.takoform.com/forms/WorkerCustomDomain/1.0.0/";
export const CUSTOM_DOMAIN_FORM = "https://edge.forms.takoform.com/forms/CustomDomain/2.0.0/";

export function isCustomDomainForm(formUrl: string | undefined): formUrl is string {
  return formUrl === WORKER_CUSTOM_DOMAIN_FORM || formUrl === CUSTOM_DOMAIN_FORM;
}

export interface DomainAdmissionIntent {
  phase: "preparing" | "accepted" | "rejected";
  digest: string;
  token: string;
  operationId: string;
  resourceUid: string;
  generation: number;
  hostname: string;
  preparedAt: number;
}

export type DomainAdmissionPlan =
  | { kind: "replay"; intent: DomainAdmissionIntent | null }
  | { kind: "cleanup"; intent: DomainAdmissionIntent }
  | { kind: "reserve"; intent: DomainAdmissionIntent };

const BUCKET = "domain-admission";
const OPEN = "domain-admission-open";
const OCCUPANCY = "domain-occupancy";
const RELEASE = "domain-release";
const RELEASE_DUE = "domain-release-due";
const RECOVERY_AGE_MS = 60_000;
function openKey(key: string, intent: DomainAdmissionIntent): string {
  return `${new Date(intent.preparedAt + RECOVERY_AGE_MS).toISOString()}:${key}`;
}

/** The org transaction elects one executor. Replacements fence older callers. */
export function* planDomainAdmission(
  forms: Map<string, Form>,
  grants: Grants,
  key: string,
  digest: string,
  mutation: Mutation,
  operationId: string,
  resourceUid: string,
  token: string,
  capacity: number,
  now: number,
  resourceLimits: readonly ResourceLimit[] = [],
): Transaction<DomainAdmissionPlan | null> {
  const prior =
    mutation.action === "create" ? null : yield* get<RecordState>("resource", mutation.uid);
  const receipt = yield* get<Receipt>("replay", key);
  const priorIntent = yield* get<DomainAdmissionIntent>(BUCKET, key);
  if (
    mutation.action !== "create" &&
    !prior &&
    !(mutation.action === "delete" && receipt?.deletedUid === mutation.uid)
  )
    notFound();
  if (receipt) {
    if (receipt.digest !== digest)
      throw new Problem(409, "idempotency-conflict", receipt.operationId ?? undefined);
    return { kind: "replay", intent: priorIntent };
  }
  const formUrl = mutation.action === "create" ? mutation.body.form : prior?.resource.form;
  if (priorIntent?.phase === "rejected") return { kind: "cleanup", intent: priorIntent };
  if (priorIntent?.phase === "preparing" && !isCustomDomainForm(formUrl))
    throw new Problem(409, "idempotency-conflict");
  if (priorIntent?.phase === "accepted" && !isCustomDomainForm(formUrl)) yield* remove(BUCKET, key);
  if (!isCustomDomainForm(formUrl)) return null;
  if (!grants.write) throw new Problem(403, "forbidden");
  if (mutation.action === "delete") return null;
  const form = forms.get(formUrl);
  if (!form?.listed) invalidSpec();
  if (mutation.body.privateInputs !== undefined) invalidSpec();
  const existing = prior?.resource;
  // The Form validator normalizes the hostname and enforces immutable input.
  const next = form.validate(
    mutation.body.spec,
    [],
    existing ? (existing.confirmed?.spec ?? existing.spec) : null,
  );
  const hostname = next.spec.hostname;
  if (typeof hostname !== "string") throw new Error("Domain validator omitted hostname");
  yield* verifyReferences(forms, priorIntent?.resourceUid ?? resourceUid, next.references);
  if (mutation.action === "create") {
    if (yield* get("name", mutation.body.name)) throw new Problem(409, "name-conflict");
    yield* admitResource(formUrl, capacity, resourceLimits);
  } else {
    if (!existing) return null;
    if (existing.generation !== mutation.generation) throw new Problem(412, "generation-mismatch");
    if (existing.phase === "pending" || existing.phase === "deleting")
      throw new Problem(409, "resource-busy", existing.lastOperation);
    if (
      existing.phase === "idle" &&
      existing.confirmed &&
      !mutation.body.force &&
      canonical(next.spec) === canonical(existing.confirmed.spec)
    )
      return null;
    if (existing.confirmed) return null;
    if (existing.phase !== "error" || !existing.lastError) return null;
    const occupancy = yield* get<DomainOccupancy>(OCCUPANCY, existing.uid);
    if (existing.lastError.effect !== "none") {
      if (!occupancy) throw new Problem(503, "temporarily-unavailable");
      return null;
    }
    // A terminal effect-free operation is reusable only after its exact old
    // global claim has been released by the post-settlement outbox.
    if (occupancy?.uncertain) return null;
    if (occupancy || (yield* get<DomainRelease>(RELEASE, existing.uid)))
      throw new Problem(503, "temporarily-unavailable");
  }
  if (priorIntent?.phase === "accepted") {
    // The bounded replay receipt expired; this is a new request using that key.
    yield* remove(BUCKET, key);
  }
  if (priorIntent?.phase === "preparing" && priorIntent.digest !== digest)
    throw new Problem(409, "idempotency-conflict");
  const intent: DomainAdmissionIntent = {
    phase: "preparing",
    digest,
    token,
    operationId: priorIntent?.phase === "preparing" ? priorIntent.operationId : operationId,
    resourceUid: priorIntent?.phase === "preparing" ? priorIntent.resourceUid : resourceUid,
    generation:
      priorIntent?.phase === "preparing"
        ? priorIntent.generation
        : mutation.action === "create"
          ? 1
          : mutation.generation + 1,
    hostname,
    preparedAt: now,
  };
  if (
    priorIntent?.phase === "preparing" &&
    (priorIntent.hostname !== hostname || priorIntent.generation !== intent.generation)
  )
    throw new Problem(409, "idempotency-conflict");
  if (priorIntent?.phase === "preparing") yield* remove(OPEN, openKey(key, priorIntent));
  yield* put(BUCKET, key, intent);
  yield* put(OPEN, openKey(key, intent), key);
  return { kind: "reserve", intent };
}

export function* clearRejectedDomainAdmission(
  key: string,
  intent: DomainAdmissionIntent,
): Transaction<void> {
  const current = yield* get<DomainAdmissionIntent>(BUCKET, key);
  if (
    current?.phase === "rejected" &&
    current.token === intent.token &&
    current.operationId === intent.operationId
  ) {
    yield* remove(BUCKET, key);
    yield* remove(OPEN, openKey(key, intent));
  }
}

export function* assertDomainAdmission(
  key: string,
  digest: string,
  intent: DomainAdmissionIntent,
): Transaction<void> {
  const current = yield* get<DomainAdmissionIntent>(BUCKET, key);
  if (
    current?.phase !== "preparing" ||
    current.token !== intent.token ||
    current.operationId !== intent.operationId ||
    current.digest !== digest
  )
    throw new Problem(503, "temporarily-unavailable");
}

export function* assertNoForeignDomainAdmission(key: string): Transaction<void> {
  const current = yield* get<DomainAdmissionIntent>(BUCKET, key);
  if (current?.phase === "preparing") throw new Problem(409, "idempotency-conflict");
  if (current?.phase === "rejected") throw new Problem(503, "temporarily-unavailable");
}

export function* finishDomainAdmission(
  key: string,
  intent: DomainAdmissionIntent,
): Transaction<void> {
  yield* put(BUCKET, key, { ...intent, phase: "accepted" });
  yield* remove(OPEN, openKey(key, intent));
}

export interface DomainOccupancy {
  hostname: string;
  id: string;
  owner: { organization: string; operationId: string; generation: number };
  uncertain?: boolean;
}
export interface DomainRelease extends DomainOccupancy {
  uid: string;
  dueAt: number;
}
function releaseKey(row: DomainRelease): string {
  return `${new Date(row.dueAt).toISOString()}:${row.uid}`;
}

/** Stored with the accepted operation, so DELETE can release the exact owner. */
export function* bindDomainOccupancy(
  uid: string,
  organization: string,
  intent: DomainAdmissionIntent,
): Transaction<void> {
  const owner = { organization, operationId: intent.operationId, generation: intent.generation };
  const existing = yield* get<DomainOccupancy>(OCCUPANCY, uid);
  if (existing && existing.id !== intent.operationId)
    throw new Error("Cannot replace an occupied custom-domain owner");
  yield* put(OCCUPANCY, uid, {
    hostname: intent.hostname,
    id: intent.operationId,
    owner,
    uncertain: false,
  });
}

export function* markDomainUncertain(uid: string): Transaction<void> {
  const occupancy = yield* get<DomainOccupancy>(OCCUPANCY, uid);
  if (!occupancy) throw new Error("Missing custom-domain occupancy for uncertain effect");
  yield* put(OCCUPANCY, uid, { ...occupancy, uncertain: true });
}

/** Called in the same organization transaction as terminal settlement. */
export function* enqueueDomainRelease(
  uid: string,
  organization: string,
  hostname: string,
  generation: number,
  kind: "delete" | "none",
  priorEffect: "none" | "partial" | "unknown" | null,
  confirmed: boolean,
  now: number,
): Transaction<boolean> {
  const occupancy = yield* get<DomainOccupancy>(OCCUPANCY, uid);
  const existing = yield* get<DomainRelease>(RELEASE, uid);
  if (!occupancy) {
    if (kind === "delete" && !confirmed && priorEffect === "none" && !existing) return false;
    throw new Error("Missing custom-domain occupancy for terminal release");
  }
  if (
    occupancy.owner.organization !== organization ||
    occupancy.hostname !== hostname ||
    occupancy.owner.operationId !== occupancy.id ||
    occupancy.owner.generation > generation ||
    (kind === "delete" && occupancy.owner.generation >= generation)
  )
    throw new Error("Mismatched custom-domain occupancy for terminal release");
  if (kind === "none" && occupancy.uncertain) return false;
  if (existing) {
    if (existing.id !== occupancy.id || existing.owner.organization !== organization)
      throw new Error("Mismatched custom-domain release receipt");
    return true;
  }
  const row: DomainRelease = { ...occupancy, uid, dueAt: now };
  yield* put(RELEASE, uid, row);
  yield* put(RELEASE_DUE, releaseKey(row), uid);
  return true;
}

export function* dueDomainReleases(
  now: number,
  limit: number,
): Transaction<{ rows: DomainRelease[]; more: boolean }> {
  const page = yield* scan<string>(RELEASE_DUE, "", null, limit);
  const rows: DomainRelease[] = [];
  for (const entry of page) {
    if (Date.parse(entry.key.slice(0, 24)) > now) break;
    const row = yield* get<DomainRelease>(RELEASE, entry.value);
    if (!row || releaseKey(row) !== entry.key) {
      yield* remove(RELEASE_DUE, entry.key);
      continue;
    }
    rows.push(row);
  }
  return { rows, more: page.length === limit };
}

export function* nextDomainReleaseDeadline(): Transaction<number | null> {
  const [row] = yield* scan<string>(RELEASE_DUE, "", null, 1);
  return row ? Date.parse(row.key.slice(0, 24)) : null;
}

export function* readDomainRelease(uid: string): Transaction<DomainRelease | null> {
  return yield* get<DomainRelease>(RELEASE, uid);
}

export function* completeDomainRelease(row: DomainRelease): Transaction<void> {
  const current = yield* get<DomainRelease>(RELEASE, row.uid);
  if (!current || current.id !== row.id || current.dueAt !== row.dueAt) return;
  yield* remove(RELEASE_DUE, releaseKey(row));
  yield* remove(RELEASE, row.uid);
  const occupancy = yield* get<DomainOccupancy>(OCCUPANCY, row.uid);
  if (occupancy?.id === row.id) yield* remove(OCCUPANCY, row.uid);
}

export function* retryDomainRelease(row: DomainRelease, dueAt: number): Transaction<void> {
  const current = yield* get<DomainRelease>(RELEASE, row.uid);
  if (!current || current.id !== row.id || current.dueAt !== row.dueAt) return;
  yield* remove(RELEASE_DUE, releaseKey(row));
  const next = { ...current, dueAt };
  yield* put(RELEASE, row.uid, next);
  yield* put(RELEASE_DUE, releaseKey(next), row.uid);
}

export function* nextDomainAdmissionDeadline(): Transaction<number | null> {
  const [row] = yield* scan<string>(OPEN, "", null, 1);
  return row ? Date.parse(row.key.slice(0, 24)) : null;
}

/** Fence abandoned pre-accept work before the global tombstone is written. */
export function* staleDomainAdmissions(
  now: number,
  limit: number,
): Transaction<{ stale: { key: string; intent: DomainAdmissionIntent }[]; more: boolean }> {
  const rows = yield* scan<string>(OPEN, "", null, limit);
  const stale: { key: string; intent: DomainAdmissionIntent }[] = [];
  for (const row of rows) {
    if (Date.parse(row.key.slice(0, 24)) > now) break;
    const key = row.value;
    const intent = yield* get<DomainAdmissionIntent>(BUCKET, key);
    if (!intent || intent.phase === "accepted") {
      yield* remove(OPEN, row.key);
      continue;
    }
    if (intent.phase === "rejected") {
      stale.push({ key, intent });
    } else if (now - intent.preparedAt >= RECOVERY_AGE_MS) {
      const result = yield* resolveDomainAdmission(key, intent.digest, intent);
      if (result === "rejected") stale.push({ key, intent });
    }
  }
  return { stale, more: rows.length === limit };
}

/** A successful read under the org lock proves whether acceptance committed. */
export function* resolveDomainAdmission(
  key: string,
  digest: string,
  intent: DomainAdmissionIntent,
): Transaction<"accepted" | "rejected" | "superseded"> {
  const receipt = yield* get<Receipt>("replay", key);
  if (receipt) {
    if (receipt.operationId === intent.operationId)
      return receipt.digest === digest ? "accepted" : "superseded";
    // A different accepted operation cannot be this domain intent. Fence its
    // token before a provisional claim is released.
    const current = yield* get<DomainAdmissionIntent>(BUCKET, key);
    if (current?.phase !== "preparing" || current.token !== intent.token) return "superseded";
    yield* put(BUCKET, key, { ...current, phase: "rejected" });
    return "rejected";
  }
  const current = yield* get<DomainAdmissionIntent>(BUCKET, key);
  if (
    current?.phase !== "preparing" ||
    current.token !== intent.token ||
    current.operationId !== intent.operationId
  )
    return "superseded";
  yield* put(BUCKET, key, { ...current, phase: "rejected" });
  return "rejected";
}
