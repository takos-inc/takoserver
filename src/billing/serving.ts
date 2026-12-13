import { canonical, identifier, object, type Document } from "../core/json.ts";
import type { Job, Operation, Resource } from "../core/model.ts";
import { invalid, Problem } from "../core/problem.ts";
import { get, put, remove, scan, type Store, type Transaction } from "../storage/transaction.ts";

export type ServingLease = {
  organization: string;
  workerUid: string;
  deploymentUid: string;
  generation: number;
  allowanceId: string;
  issuedAt: number;
  expiresAt: number;
  sequence: number;
};

export type ServingCandidate = { operationId: string; lease: ServingLease };

export type ServingStop = {
  organization: string;
  workerUid: string;
  allowanceId: string;
  stoppedAt: number;
  sequence: number;
};

const SEQUENCE = "billing-serving-sequence";
const LEASE = "billing-serving-lease";
const STOP = "billing-serving-stop";
type Counter = { sequence: number; at: number };
type Recipient = Pick<ServingLease, "organization" | "workerUid" | "allowanceId" | "sequence">;
type StopEvent = Omit<ServingStop, "workerUid">;
const WORKER_DEPLOYMENT_FORM = "https://edge.forms.takoform.com/forms/WorkerDeployment/1.0.0/";

function exact(value: unknown, keys: readonly string[]): value is Document {
  return (
    object(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function refUid(value: unknown): string | null {
  return exact(value, ["resourceUid"]) && identifier(value.resourceUid) ? value.resourceUid : null;
}

/** Use the last confirmed assignment after a proven no-effect rollout failure. */
export function servingWorker(
  resource: Resource,
  operation: Operation | null,
  allowanceId: string,
): { workerUid: string; generation: number } | null {
  if (
    resource.form !== WORKER_DEPLOYMENT_FORM ||
    !resource.confirmed ||
    resource.observedAt === null ||
    resource.settlement?.allowanceId !== allowanceId ||
    resource.settlement.paused ||
    resource.settlement.exitDeadline !== null ||
    !exact(resource.output, []) ||
    !exact(resource.observed, ["ready", "active", "selectedVersions"]) ||
    resource.observed.ready !== true ||
    resource.observed.active !== true ||
    !Array.isArray(resource.observed.selectedVersions) ||
    !exact(resource.spec, ["worker", "versions"]) ||
    !exact(resource.confirmed.spec, ["worker", "versions"])
  )
    return null;
  const idle = resource.phase === "idle" && resource.confirmed.generation === resource.generation;
  const provenNoEffect =
    resource.phase === "error" &&
    operation?.id === resource.lastOperation &&
    operation.resourceUid === resource.uid &&
    operation.generation === resource.generation &&
    operation.action === "update" &&
    operation.status === "failed" &&
    operation.effect === "none" &&
    resource.lastError?.effect === "none";
  if (!idle && !provenNoEffect) return null;
  const workerUid = refUid(resource.confirmed.spec.worker);
  if (!workerUid || refUid(resource.spec.worker) !== workerUid) return null;
  try {
    if (idle && canonical(resource.spec) !== canonical(resource.confirmed.spec)) return null;
    const versions = resource.confirmed.spec.versions;
    const selected = resource.observed.selectedVersions;
    if (
      !Array.isArray(versions) ||
      versions.length < 1 ||
      versions.length > 8 ||
      versions.length !== selected.length
    )
      return null;
    let weight = 0;
    let previousUid = "";
    for (let i = 0; i < versions.length; i++) {
      const entry = versions[i];
      const observed = selected[i];
      if (!exact(entry, ["workerVersion", "weight"]) || !exact(observed, ["resourceUid", "weight"]))
        return null;
      const uid = refUid(entry.workerVersion);
      if (
        !uid ||
        uid <= previousUid ||
        uid !== observed.resourceUid ||
        !Number.isSafeInteger(entry.weight) ||
        (entry.weight as number) < 1 ||
        observed.weight !== entry.weight
      )
        return null;
      previousUid = uid;
      weight += entry.weight as number;
    }
    return weight === 10000 ? { workerUid, generation: resource.confirmed.generation } : null;
  } catch {
    return null;
  }
}

function key(allowanceId: string, workerUid: string): string {
  return `${allowanceId}:${workerUid}`;
}

/** One organization-wide clock and sequence, shared by leases and stops. */
export function* nextServingSequence(at: number): Transaction<number> {
  if (!Number.isSafeInteger(at) || at < 0) invalid();
  const previous = yield* get<Counter>(SEQUENCE, "current");
  if (
    previous &&
    (!Number.isSafeInteger(previous.sequence) ||
      previous.sequence < 1 ||
      !Number.isSafeInteger(previous.at) ||
      at < previous.at ||
      previous.sequence >= Number.MAX_SAFE_INTEGER)
  )
    throw new Problem(409, "billing-conflict");
  const sequence = (previous?.sequence ?? 0) + 1;
  yield* put(SEQUENCE, "current", { sequence, at } satisfies Counter);
  return sequence;
}

/** Keep one index entry per allowance and Worker, even after a lease expires. */
export function* recordServingLease(lease: ServingLease): Transaction<void> {
  yield* put(LEASE, key(lease.allowanceId, lease.workerUid), lease);
}

/** A request allocation may be funded before deployment. Subscribe that
 * selector to cancellation in the same transaction, without granting access. */
export function* watchServingStops(
  organization: string,
  allowanceId: string,
  workerUid: string,
): Transaction<void> {
  if (!identifier(organization) || !identifier(allowanceId) || !identifier(workerUid)) invalid();
  const id = key(allowanceId, workerUid);
  const prior = yield* get<Recipient>(LEASE, id);
  if (prior) {
    if (
      prior.organization !== organization ||
      prior.allowanceId !== allowanceId ||
      prior.workerUid !== workerUid
    )
      throw new Error("Serving recipient mismatch");
    return;
  }
  yield* put(LEASE, id, { organization, allowanceId, workerUid, sequence: 0 } satisfies Recipient);
}

/** One O(1) outbox event is committed with allowance close. */
export function* queueServingStop(
  organization: string,
  allowanceId: string,
  stoppedAt: number,
  queuedAt = stoppedAt,
): Transaction<void> {
  if (!Number.isSafeInteger(stoppedAt) || stoppedAt < 0 || stoppedAt > queuedAt) invalid();
  if (yield* get<StopEvent>(STOP, allowanceId)) throw new Error("Duplicate serving stop");
  yield* put(STOP, allowanceId, {
    organization,
    allowanceId,
    stoppedAt,
    sequence: yield* nextServingSequence(queuedAt),
  } satisfies StopEvent);
}

/** Check the durable stop queue without making an external call or walking its recipients. */
export async function hasServingStops(store: Store, organization: string): Promise<boolean> {
  if (!identifier(organization)) invalid();
  return store.transact(organization, function* () {
    return (yield* scan(STOP, "", null, 1)).length > 0;
  });
}

/** Trusted operator call; send is at-least-once and the receiver must dedupe sequence. */
export async function deliverServingStops(
  store: Store,
  organization: string,
  send: (stop: ServingStop) => Promise<void>,
  limit = 32,
): Promise<number> {
  if (!identifier(organization) || !Number.isSafeInteger(limit) || limit < 1 || limit > 256)
    invalid();
  const rows = await store.transact(organization, () => scan<StopEvent>(STOP, "", null, limit));
  let delivered = 0;
  for (const row of rows) {
    const event = row.value;
    if (event.organization !== organization || row.key !== event.allowanceId)
      throw new Error("Serving stop outbox mismatch");
    const prefix = `${event.allowanceId}:`;
    const leases = await store.transact(organization, () =>
      scan<Recipient>(LEASE, prefix, null, limit - delivered),
    );
    for (const leaseRow of leases) {
      const lease = leaseRow.value;
      if (
        lease.organization !== organization ||
        lease.allowanceId !== event.allowanceId ||
        leaseRow.key !== key(event.allowanceId, lease.workerUid)
      )
        throw new Error("Serving lease index mismatch");
      await send({ ...event, workerUid: lease.workerUid });
      await store.transact(organization, function* () {
        const current = yield* get<Recipient>(LEASE, leaseRow.key);
        if (current?.sequence === lease.sequence) yield* remove(LEASE, leaseRow.key);
      });
      delivered++;
    }
    await store.transact(organization, function* () {
      const current = yield* get<StopEvent>(STOP, row.key);
      if (current?.sequence === event.sequence && !(yield* scan(LEASE, prefix, null, 1)).length)
        yield* remove(STOP, row.key);
    });
    if (delivered >= limit) break;
  }
  return delivered;
}

// A candidate can be installed only by this exact, already claimed
// operation. It is never a renewal of the previously selected generation.
export function candidateWorker(
  resource: Resource,
  operation: Operation | null,
  job: Job,
  allowanceId: string,
) {
  if (
    job.form !== WORKER_DEPLOYMENT_FORM ||
    job.action === "delete" ||
    resource.form !== job.form ||
    resource.phase !== "pending" ||
    resource.lastOperation !== job.operationId ||
    resource.generation !== job.generation ||
    canonical(resource.spec) !== canonical(job.spec) ||
    resource.settlement?.allowanceId !== allowanceId ||
    resource.settlement.paused ||
    resource.settlement.exitDeadline !== null ||
    operation?.id !== job.operationId ||
    operation.status !== "pending" ||
    !operation.reconciling ||
    operation.resourceUid !== job.resourceUid ||
    operation.action !== job.action ||
    operation.generation !== job.generation ||
    (operation.settlement &&
      (operation.settlement.allowanceId !== allowanceId || operation.settlement.status !== "held"))
  )
    return null;
  const workerUid = refUid(resource.spec.worker);
  if (!workerUid || (resource.confirmed && refUid(resource.confirmed.spec.worker) !== workerUid))
    return null;
  return { workerUid, generation: job.generation };
}
