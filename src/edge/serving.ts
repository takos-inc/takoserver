import { canonical, identifier } from "../core/json.ts";
import type { ServingLease, ServingStop } from "../billing/serving.ts";
import { get, put, type Store, type Transaction } from "../storage/transaction.ts";

const ACCESS = "selector-runtime-access";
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
    if (prior) {
      if (prior.sequence > message.sequence) return;
      if (prior.sequence === message.sequence) {
        if (canonical(prior) !== canonical(message))
          throw new Error("Conflicting serving authority");
        return;
      }
      if (
        "stoppedAt" in prior &&
        prior.allowanceId === message.allowanceId &&
        !("stoppedAt" in message)
      )
        throw new Error("Retired serving allowance");
    }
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
  const message = yield* get<Authority>(ACCESS, key(organization, workerUid));
  if (
    !message ||
    !valid(message) ||
    "stoppedAt" in message ||
    message.organization !== organization ||
    message.workerUid !== workerUid ||
    message.deploymentUid !== uid ||
    message.generation !== generation ||
    !Number.isSafeInteger(now) ||
    now < message.issuedAt ||
    now >= message.expiresAt
  )
    return null;
  return message;
}
