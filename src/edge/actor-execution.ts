import { createHash } from "node:crypto";
import { get, put, remove, scan, type Store, type Transaction } from "../storage/transaction.ts";
import {
  actorMeterClosedThrough,
  completeActorMeasurement,
  openBucket,
  type ActorMeasurement,
  type ActorRequestPermit,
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

export type ActorFundedCommitProof = Readonly<
  | {
      kind: "committed";
      execution: ActorExecution;
      permit: ActorRequestPermit;
      committedAt: number;
    }
  | {
      kind: "not-committed";
      execution: ActorExecution;
      permit: ActorRequestPermit;
    }
>;
export type RecoverFundedUpgrade = (
  execution: ActorExecution,
  permit: ActorRequestPermit,
) => Promise<ActorFundedCommitProof | null>;

type Upgrade =
  | { kind: "pending"; permit: ActorRequestPermit; sentAt: number }
  | { kind: "committed"; permit: ActorRequestPermit; sentAt: number; committedAt: number }
  | { kind: "not-committed"; permit: ActorRequestPermit; sentAt: number };

type Open = {
  startedAt: number;
  executionId: string;
  closing?: ActorMeasurement | null;
  upgrade?: Upgrade;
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

function samePermit(left: ActorRequestPermit, right: ActorRequestPermit): boolean {
  return (
    left.holdId === right.holdId &&
    left.slot === right.slot &&
    left.admittedAt === right.admittedAt &&
    left.expiresAt === right.expiresAt
  );
}

/** Make a possible connection effect durable before asking the broker to commit. */
export function markActorFundedCommit(
  store: Store,
  ticket: ActorExecution,
  permit: ActorRequestPermit,
  measurement: ActorMeasurement,
  now: () => number,
): Promise<void> {
  const closing = structuredClone(measurement);
  return store.transact(ticket.organization, () => {
    const sentAt = now();
    return (function* (): Transaction<void> {
      if (!Number.isSafeInteger(sentAt) || sentAt < permit.admittedAt || sentAt >= permit.expiresAt)
        throw unavailable();
      const row = yield* current(ticket);
      const first = closing.events[0];
      if (
        row.upgrade ||
        row.closing !== undefined ||
        closing.events.length !== 1 ||
        first?.kind !== "fetch" ||
        !first.permit ||
        first.permit.holdId !== permit.holdId ||
        first.permit.slot === permit.slot ||
        first.at > sentAt
      )
        throw unavailable();
      yield* put(openBucket(ticket.namespaceUid), ticket.actorKey, {
        ...row,
        closing,
        upgrade: { kind: "pending", permit, sentAt },
      } satisfies Open);
    })();
  });
}

/** Only a matching broker result can resolve a pending connection effect. */
export function resolveActorFundedCommit(
  store: Store,
  ticket: ActorExecution,
  input: ActorFundedCommitProof,
  now: () => number,
  submittedAt?: number,
): Promise<Upgrade> {
  const proof = structuredClone(input);
  return store.transact(ticket.organization, () => {
    const observedAt = now();
    return (function* (): Transaction<Upgrade> {
      const row = yield* current(ticket);
      const pending = row.upgrade;
      const execution = proof?.execution;
      if (
        pending?.kind !== "pending" ||
        row.closing?.events.length !== 1 ||
        row.closing.events[0]?.kind !== "fetch" ||
        !execution ||
        execution.organization !== ticket.organization ||
        execution.namespaceUid !== ticket.namespaceUid ||
        execution.actorKey !== ticket.actorKey ||
        execution.executionId !== ticket.executionId ||
        !proof.permit ||
        !samePermit(proof.permit, pending.permit) ||
        !Number.isSafeInteger(observedAt) ||
        observedAt < pending.sentAt
      )
        throw unavailable();
      let resolved: Upgrade;
      if (proof.kind === "committed") {
        if (
          !Number.isSafeInteger(proof.committedAt) ||
          proof.committedAt < pending.sentAt ||
          (submittedAt !== undefined && proof.committedAt < submittedAt) ||
          proof.committedAt >= pending.permit.expiresAt ||
          proof.committedAt > observedAt
        )
          throw unavailable();
        resolved = { ...pending, kind: "committed", committedAt: proof.committedAt };
        // Publish the proven connection and the decision atomically. If
        // termination confirmation is lost, the caller need only replay it.
        row.closing.events.push({
          kind: "connection",
          at: proof.committedAt,
          permit: pending.permit,
        });
      } else if (proof.kind === "not-committed") {
        if ("committedAt" in proof) throw unavailable();
        resolved = { ...pending, kind: "not-committed" };
      } else throw unavailable();
      yield* put(openBucket(ticket.namespaceUid), ticket.actorKey, {
        ...row,
        upgrade: resolved,
      } satisfies Open);
      return resolved;
    })();
  });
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
    if (row.upgrade && (row.upgrade.kind === "pending" || !row.closing)) throw unavailable();
    let measurement: ActorMeasurement | null;
    if (proof.kind === "recorded" && row.closing !== undefined) measurement = row.closing;
    else if (proof.kind === "never-entered" && row.closing === undefined) measurement = null;
    else if (proof.kind === "measured" && row.closing === undefined && proof.measurement)
      measurement = proof.measurement;
    else throw unavailable();
    const connections = measurement?.events.filter((event) => event.kind === "connection") ?? [];
    if (row.upgrade?.kind === "committed") {
      if (
        connections.length !== 1 ||
        connections[0]?.at !== row.upgrade.committedAt ||
        !connections[0]?.permit ||
        !samePermit(connections[0].permit, row.upgrade.permit)
      )
        throw unavailable();
    } else if (row.upgrade?.kind === "not-committed" && connections.length !== 0)
      throw unavailable();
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
  lookup?: RecoverFundedUpgrade,
) {
  if (!inspect || !/^[0-9a-f]{64}$/.test(key) || !previous.executionId) throw unavailable();
  const ticket = Object.freeze({
    organization,
    namespaceUid: uid,
    actorKey: key,
    executionId: previous.executionId,
  });
  const proof = structuredClone(await inspect(ticket));
  if (!proof) throw unavailable();
  if (previous.upgrade?.kind === "pending") {
    // Reconciliation is read-only at the broker. Never ask it to commit a
    // second time. Physical termination alone cannot prove a socket outcome.
    if (!lookup || proof.kind !== "recorded") throw unavailable();
    const answer = await lookup(ticket, Object.freeze({ ...previous.upgrade.permit }));
    if (!answer) throw unavailable();
    await resolveActorFundedCommit(store, ticket, answer, now);
  }
  await finish(store, ticket, proof, now());
}

/** Called under this ID's exclusive local lease, before asking the executor to open. */
export async function claimActorExecution(
  store: Store,
  organization: string,
  uid: string,
  id: string,
  now: () => number,
  inspect?: RecoverActorExecution,
  lookup?: RecoverFundedUpgrade,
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
    await recover(store, organization, uid, key, previous, inspect, now, lookup);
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
  lookup?: RecoverFundedUpgrade,
) {
  for (;;) {
    const page = await store.transact(organization, () =>
      scan<Open>(openBucket(uid), "", null, 128),
    );
    for (const { key, value } of page)
      await recover(store, organization, uid, key, value, inspect, now, lookup);
    if (page.length < 128) return;
  }
}
