import { canonical, identifier } from "../core/json.ts";
import type { ServingCandidate, ServingLease, ServingStop } from "../billing/serving.ts";
import { get, put, type Store, type Transaction } from "../storage/transaction.ts";

const ACCESS = "selector-runtime-access";
const RETIRED = "selector-retired-allowance";
type Authority = ServingLease | ServingStop;
type Receiver = { selector: Store; partition: string; organization: string; workerUid: string };
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
function key(organization: string, workerUid: string) {
  return canonical([organization, workerUid]);
}
function valid(message: Authority) {
  if (
    !identifier(message.organization) ||
    !identifier(message.workerUid) ||
    !identifier(message.allowanceId) ||
    !positive(message.sequence)
  )
    return false;
  if ("stoppedAt" in message)
    return (
      Number.isSafeInteger(message.stoppedAt) &&
      Object.keys(message).length === 5 &&
      !("expiresAt" in message)
    );
  return (
    Object.keys(message).length === 8 &&
    identifier(message.deploymentUid) &&
    positive(message.generation) &&
    Number.isSafeInteger(message.issuedAt) &&
    Number.isSafeInteger(message.expiresAt) &&
    message.expiresAt > message.issuedAt &&
    message.expiresAt - message.issuedAt <= 60000
  );
}

// An allowance can have unsettled windows even after its replacement was
// installed. Keep the issuer's exact stop independently of the latest lease.
export function* servingStopFor(
  organization: string,
  workerUid: string,
  allowanceId: string,
): Transaction<ServingStop | null> {
  const id = canonical([organization, workerUid, allowanceId]);
  const stop = yield* get<ServingStop>(RETIRED, id);
  if (
    stop &&
    (!valid(stop) ||
      !("stoppedAt" in stop) ||
      stop.organization !== organization ||
      stop.workerUid !== workerUid ||
      stop.allowanceId !== allowanceId)
  )
    throw new Error("Corrupt serving stop");
  return stop;
}

// Trusted operator delivery only. Bind the receiver to the actual selector
// before examining messages. Never expose this method to a tenant Worker.
export async function deliverServingAccess(receiver: Receiver, notice: Authority): Promise<void> {
  const { selector, partition, organization, workerUid } = receiver;
  const message = structuredClone(notice);
  if (!valid(message) || message.organization !== organization || message.workerUid !== workerUid)
    throw new Error("Wrong serving authority");
  await selector.transact(partition, function* () {
    const id = key(organization, workerUid);
    const prior = yield* get<Authority>(ACCESS, id);
    if (prior && prior.sequence === message.sequence && canonical(prior) !== canonical(message))
      throw new Error("Conflicting serving authority");
    if ("stoppedAt" in message) {
      const previous = yield* servingStopFor(organization, workerUid, message.allowanceId);
      if (previous && canonical(previous) !== canonical(message))
        throw new Error("Conflicting serving stop");
      if (
        prior &&
        prior.sequence > message.sequence &&
        prior.allowanceId === message.allowanceId &&
        !("stoppedAt" in prior)
      )
        throw new Error("Stop predates serving grant");
      if (!previous)
        yield* put(RETIRED, canonical([organization, workerUid, message.allowanceId]), message);
    }
    if (prior && prior.sequence >= message.sequence) return;
    if (
      !("stoppedAt" in message) &&
      ((prior && "stoppedAt" in prior && prior.allowanceId === message.allowanceId) ||
        (yield* servingStopFor(organization, workerUid, message.allowanceId)))
    )
      throw new Error("Retired serving allowance");
    yield* put(ACCESS, id, message);
  });
}

export function* servingLeaseFor(
  organization: string,
  workerUid: string,
  uid: string,
  generation: number,
  now: number,
): Transaction<ServingLease | null> {
  const lease = yield* scheduledLease(organization, workerUid, uid, generation);
  return lease && Number.isSafeInteger(now) && now >= lease.issuedAt && now < lease.expiresAt
    ? lease
    : null;
}

// For the scheduler only. This lookup deliberately includes expired leases.
export function* scheduledLease(
  organization: string,
  workerUid: string,
  uid: string,
  generation: number,
): Transaction<ServingLease | null> {
  const message = yield* get<Authority>(ACCESS, key(organization, workerUid));
  if (
    !message ||
    !valid(message) ||
    "stoppedAt" in message ||
    message.organization !== organization ||
    message.workerUid !== workerUid ||
    message.deploymentUid !== uid ||
    message.generation !== generation
  )
    return null;
  return message;
}

// Check ordering and install the grant in the same transaction that selects
// the new versions. A stale candidate cannot displace a stop or later grant.
export function* publishServingCandidate(
  candidate: ServingCandidate,
  scope: {
    organization: string;
    workerUid: string;
    deploymentUid: string;
    generation: number;
    operationId: string;
  },
  now: number,
): Transaction<boolean> {
  if (!candidate || !identifier(candidate.operationId) || Object.keys(candidate).length !== 2)
    return false;
  const lease = candidate.lease;
  if (
    candidate.operationId !== scope.operationId ||
    !lease ||
    !valid(lease) ||
    "stoppedAt" in lease ||
    lease.organization !== scope.organization ||
    lease.workerUid !== scope.workerUid ||
    lease.deploymentUid !== scope.deploymentUid ||
    lease.generation !== scope.generation ||
    !Number.isSafeInteger(now) ||
    now < lease.issuedAt ||
    now >= lease.expiresAt
  )
    return false;
  const id = key(scope.organization, scope.workerUid);
  const prior = yield* get<Authority>(ACCESS, id);
  if (
    prior &&
    (prior.sequence >= lease.sequence ||
      ("stoppedAt" in prior && prior.allowanceId === lease.allowanceId))
  )
    return false;
  if (yield* servingStopFor(scope.organization, scope.workerUid, lease.allowanceId)) return false;
  yield* put(ACCESS, id, lease);
  return true;
}
