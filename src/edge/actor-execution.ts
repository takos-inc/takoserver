import { createHash } from "node:crypto";
import { get, put, remove, scan, type Store, type Transaction } from "../storage/transaction.ts";
import {
  actorMeterClosedThrough,
  completeActorMeasurement,
  openBucket,
  type ActorMeasurement,
} from "./actor-meter.ts";

// Each selection receives an operator-only execution token. A process lease
// serializes owners on disk. These rows survive its loss and block a successor
// until all child effects and the last measurement are accounted for.
export type ActorExecution = Readonly<{
  organization: string;
  namespaceUid: string;
  actorKey: string;
  executionId: string;
}>;
export type ActorTerminationProof = Readonly<
  {
    execution: ActorExecution;
    stoppedAt: number;
    contextClosed: true;
    streamsClosed: true;
    upgradeReservationsClosed: true;
  } & (
    | { kind: "recorded" }
    | { kind: "never-entered" }
    | { kind: "measured"; measurement: ActorMeasurement }
  )
>;
export type RecoverActorExecution = (
  execution: ActorExecution,
) => Promise<ActorTerminationProof | null>;

type Open = {
  startedAt: number;
  executionId: string;
  closing?: ActorMeasurement | null;
};
const unavailable = () =>
  Object.assign(new Error("Unresolved Actor execution"), {
    name: "backend_unavailable",
  });
const actorKey = (id: string) => createHash("sha256").update(id).digest("hex");
function* current(ticket: ActorExecution): Transaction<Open> {
  const row = yield* get<Open>(openBucket(ticket.namespaceUid), ticket.actorKey);
  if (!row || row.executionId !== ticket.executionId) throw unavailable();
  return row;
}

async function finish(
  store: Store,
  ticket: ActorExecution,
  proof: ActorTerminationProof,
  now: number,
) {
  const { execution: observed, stoppedAt } = proof;
  if (
    !observed ||
    observed.organization !== ticket.organization ||
    observed.namespaceUid !== ticket.namespaceUid ||
    observed.actorKey !== ticket.actorKey ||
    observed.executionId !== ticket.executionId ||
    proof.contextClosed !== true ||
    proof.streamsClosed !== true ||
    proof.upgradeReservationsClosed !== true ||
    !Number.isSafeInteger(stoppedAt) ||
    stoppedAt < 0 ||
    !Number.isSafeInteger(now) ||
    stoppedAt > now
  )
    throw unavailable();
  await store.transact(ticket.organization, function* (): Transaction<void> {
    const row = yield* current(ticket);
    let measurement: ActorMeasurement | null;
    if (proof.kind === "recorded" && row.closing !== undefined) measurement = row.closing;
    else if (proof.kind === "never-entered" && row.closing === undefined) measurement = null;
    else if (proof.kind === "measured" && row.closing === undefined && proof.measurement)
      measurement = proof.measurement;
    else throw unavailable();
    yield* completeActorMeasurement(
      ticket.namespaceUid,
      ticket.executionId,
      row.startedAt,
      stoppedAt,
      measurement,
    );
    yield* remove(openBucket(ticket.namespaceUid), ticket.actorKey);
  });
}

async function recover(
  store: Store,
  organization: string,
  uid: string,
  key: string,
  previous: Open,
  inspect: RecoverActorExecution | undefined,
  now: () => number,
) {
  if (!inspect || !/^[0-9a-f]{64}$/.test(key) || !previous.executionId) throw unavailable();
  const ticket = Object.freeze({
    organization,
    namespaceUid: uid,
    actorKey: key,
    executionId: previous.executionId,
  });
  const proof = await inspect(ticket);
  if (!proof) throw unavailable();
  await finish(store, ticket, structuredClone(proof), now());
}

/** Called under this ID's exclusive local lease, before asking the executor to open. */
export async function claimActorExecution(
  store: Store,
  organization: string,
  uid: string,
  id: string,
  now: () => number,
  inspect?: RecoverActorExecution,
): Promise<ActorExecution> {
  const key = actorKey(id);
  const ticket = Object.freeze({
    organization,
    namespaceUid: uid,
    actorKey: key,
    executionId: crypto.randomUUID(),
  });
  const bucket = openBucket(uid);
  const reserve = () =>
    store.transact(organization, () => {
      const startedAt = now();
      if (!Number.isSafeInteger(startedAt) || startedAt < 0) throw unavailable();
      return (function* (): Transaction<Open | null> {
        const old = yield* get<Open>(bucket, key);
        if (old) return old;
        const closedThrough = yield* actorMeterClosedThrough(uid);
        if (closedThrough !== null && startedAt < closedThrough) throw unavailable();
        yield* put(bucket, key, { startedAt, executionId: ticket.executionId } satisfies Open);
        return null;
      })();
    });
  const previous = await reserve();
  if (previous) {
    await recover(store, organization, uid, key, previous, inspect, now);
    if (await reserve()) throw unavailable();
  }
  return ticket;
}

/** Save the callback facts before relinquishing the selected context. */
export async function stageActorCompletion(
  store: Store,
  ticket: ActorExecution,
  usage: ActorMeasurement | null,
) {
  const closing = structuredClone(usage);
  await store.transact(ticket.organization, function* (): Transaction<void> {
    const row = yield* current(ticket);
    if (row.closing !== undefined) throw unavailable();
    yield* put(openBucket(ticket.namespaceUid), ticket.actorKey, {
      ...row,
      closing,
    } satisfies Open);
  });
}

export function recordActorStop(
  store: Store,
  ticket: ActorExecution,
  stoppedAt: number,
  now: number,
) {
  return finish(
    store,
    ticket,
    {
      execution: ticket,
      stoppedAt,
      kind: "recorded",
      contextClosed: true,
      streamsClosed: true,
      upgradeReservationsClosed: true,
    },
    now,
  );
}

export function noActorSelected(store: Store, ticket: ActorExecution, at: number) {
  return finish(
    store,
    ticket,
    {
      execution: ticket,
      stoppedAt: at,
      kind: "never-entered",
      contextClosed: true,
      streamsClosed: true,
      upgradeReservationsClosed: true,
    },
    at,
  );
}

/** An open reservation owned elsewhere is not proof that a child is
 * currently live or absent. Never report a false zero after a restart. */
export function* observedActorCount(uid: string, local: ReadonlySet<string>): Transaction<number> {
  let after: string | null = null;
  let count = 0;
  for (;;) {
    const page: { key: string; value: Open }[] = yield* scan<Open>(openBucket(uid), "", after, 256);
    for (const { value } of page) {
      if (!local.has(value.executionId)) throw unavailable();
      count++;
    }
    if (page.length < 256) return count;
    after = page.at(-1)?.key ?? null;
  }
}

/** Only after the namespace fence and all local turn leases have been acquired. */
export async function drainActorExecutions(
  store: Store,
  organization: string,
  uid: string,
  now: () => number,
  inspect?: RecoverActorExecution,
) {
  for (;;) {
    const page = await store.transact(organization, () =>
      scan<Open>(openBucket(uid), "", null, 128),
    );
    for (const { key, value } of page)
      await recover(store, organization, uid, key, value, inspect, now);
    if (page.length < 128) return;
  }
}
