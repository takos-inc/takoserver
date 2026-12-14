import { sha256 } from "@noble/hashes/sha2.js";
import { get, put, scan, type Store, type Transaction } from "../storage/transaction.ts";
import { requireActorMeterOwner } from "./actor-target.ts";

export const ACTOR_REQUESTS_METER = "https://edge.forms.takoform.com/meters/actor-requests/1.0.0";
export const ACTOR_DURATION_METER =
  "https://edge.forms.takoform.com/meters/actor-duration-ms/1.0.0";

export type ActorMeterKind = "fetch" | "connection" | "frame" | "alarm";
export type ActorRequestPermit = {
  holdId: string;
  slot: string;
  admittedAt: number;
  expiresAt: number;
};
export type ActorRequestBudget = {
  available: (
    organization: string,
    namespaceUid: string,
    at: number,
    holdId?: string,
  ) => Transaction<boolean>;
  consume: (
    organization: string,
    namespaceUid: string,
    at: number,
    kind: ActorMeterKind,
  ) => Transaction<ActorRequestPermit | null>;
};
export type ActorRequestBudgetFor = (
  organization: string,
  namespaceUid: string,
) => ActorRequestBudget | null;
export type ActorMeasurement = {
  startedAt: number;
  events: { kind: ActorMeterKind; at: number; permit?: ActorRequestPermit }[];
};
type OpenTurn = { startedAt: number };
type CompletedTurn = ActorMeasurement & { endedAt: number };
export type ActorMeterUsage = { requests: string; durationMs: string };
export const openBucket = (uid: string) => `actor-meter-open-v1:${uid}`;
const closedBucket = "actor-meter-closed-v1";
const modeBucket = "actor-request-mode-v1";
const permitBucket = (uid: string) => `actor-request-permit-v1:${uid}`;
const permitKey = (permit: ActorRequestPermit) =>
  Array.from(
    sha256(new TextEncoder().encode(JSON.stringify([permit.holdId, permit.slot]))),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
type RequestMode = { paid: boolean };
type UsedPermit = ActorRequestPermit & {
  executionId: string;
  kind: ActorMeterKind;
  consumedAt: number;
  recordedAt?: number;
};
const unavailable = () =>
  Object.assign(new Error("Actor request budget unavailable"), {
    name: "backend_unavailable",
  });
type Closed = { through: number };
export function* actorMeterClosedThrough(uid: string): Transaction<number | null> {
  const row = yield* get<Closed>(closedBucket, uid);
  if (row === null) return null;
  if (!validTime(row.through)) throw new Error("Invalid Actor meter closure");
  return row.through;
}
const minuteBucket = (uid: string, minute: number) => `actor-meter-minute-v1:${uid}:${minute}`;
const minuteOf = (at: number) => Math.floor(at / 60_000);
const validTime = (at: number) =>
  Number.isSafeInteger(at) && at >= 0 && at <= 8_640_000_000_000_000;
const maxQuantity = 999_999_999_999_999_999n;
const maxIndexedMinutes = 1_440;

function checkedTime(at: number): number {
  if (!validTime(at)) throw new TypeError("Invalid Actor meter timestamp");
  return at;
}

function validPermit(permit: ActorRequestPermit, at: number): boolean {
  return (
    typeof permit.holdId === "string" &&
    permit.holdId.length > 0 &&
    typeof permit.slot === "string" &&
    /^[1-9][0-9]{0,17}$/.test(permit.slot) &&
    validTime(permit.admittedAt) &&
    validTime(permit.expiresAt) &&
    permit.admittedAt <= at &&
    at < permit.expiresAt
  );
}

function* requestMode(uid: string, budget: ActorRequestBudget | null): Transaction<boolean> {
  const prior = yield* get<RequestMode>(modeBucket, uid);
  if (prior !== null && typeof prior.paid !== "boolean") throw unavailable();
  const paid = budget !== null;
  if (prior && prior.paid !== paid) throw unavailable();
  if (prior === null) yield* put(modeBucket, uid, { paid });
  return paid;
}

function resolveBudget(
  budgetFor: ActorRequestBudgetFor | undefined,
  organization: string,
  uid: string,
): ActorRequestBudget | null {
  if (!budgetFor) return null;
  const budget = budgetFor(organization, uid);
  if (budget === undefined) throw unavailable();
  return budget;
}

/** Check active paid authority before any guest construction; no slot is spent here. */
export function preflightActorRequest(
  store: Store,
  organization: string,
  uid: string,
  now: () => number,
  budgetFor?: ActorRequestBudgetFor,
): Promise<void> {
  return store
    .transact(organization, () => {
      const at = checkedTime(now());
      const budget = resolveBudget(budgetFor, organization, uid);
      return (function* (): Transaction<boolean> {
        const closedThrough = yield* actorMeterClosedThrough(uid);
        if (closedThrough !== null && at < closedThrough) return false;
        if (yield* requestMode(uid, budget)) {
          return !!budget && (yield* budget.available(organization, uid, at)) === true;
        }
        return true;
      })();
    })
    .then((available) => {
      if (!available) throw unavailable();
    });
}

/** Spend one slot before a billable callback can enter guest code. */
export function consumeActorRequest(
  store: Store,
  organization: string,
  uid: string,
  executionId: string,
  kind: ActorMeterKind,
  now: () => number,
  budgetFor?: ActorRequestBudgetFor,
): Promise<ActorRequestPermit | null> {
  return store.transact(organization, () => {
    const at = checkedTime(now());
    const budget = resolveBudget(budgetFor, organization, uid);
    return (function* (): Transaction<ActorRequestPermit | null> {
      const closedThrough = yield* actorMeterClosedThrough(uid);
      if (closedThrough !== null && at < closedThrough) throw unavailable();
      if (!(yield* requestMode(uid, budget))) return null;
      if (!budget || (yield* budget.available(organization, uid, at)) !== true) throw unavailable();
      const permit = yield* budget.consume(organization, uid, at, kind);
      if (!permit || !validPermit(permit, at) || permit.admittedAt !== at) throw unavailable();
      const key = permitKey(permit);
      if (yield* get<UsedPermit>(permitBucket(uid), key)) throw unavailable();
      yield* put(permitBucket(uid), key, {
        ...permit,
        executionId,
        kind,
        consumedAt: at,
      } satisfies UsedPermit);
      return permit;
    })();
  });
}

/** Recheck the original hold after asynchronous start and authorization waits. */
export function recheckActorRequest(
  store: Store,
  organization: string,
  uid: string,
  executionId: string,
  kind: ActorMeterKind,
  permit: ActorRequestPermit,
  now: () => number,
  budgetFor?: ActorRequestBudgetFor,
): Promise<void> {
  return store.transact(organization, () => {
    const at = checkedTime(now());
    const budget = resolveBudget(budgetFor, organization, uid);
    return (function* (): Transaction<void> {
      if (!budget || !validPermit(permit, at)) throw unavailable();
      const closedThrough = yield* actorMeterClosedThrough(uid);
      if (closedThrough !== null && at < closedThrough) throw unavailable();
      if (!(yield* requestMode(uid, budget))) throw unavailable();
      if ((yield* budget.available(organization, uid, at, permit.holdId)) !== true)
        throw unavailable();
      const used = yield* get<UsedPermit>(permitBucket(uid), permitKey(permit));
      if (
        !used ||
        used.executionId !== executionId ||
        used.kind !== kind ||
        used.holdId !== permit.holdId ||
        used.slot !== permit.slot ||
        used.admittedAt !== permit.admittedAt ||
        used.expiresAt !== permit.expiresAt ||
        used.recordedAt !== undefined
      )
        throw unavailable();
    })();
  });
}

function* verifyPermit(
  uid: string,
  executionId: string,
  event: ActorMeasurement["events"][number],
  record: boolean,
): Transaction<void> {
  const permit = event.permit;
  if (!permit) return;
  if (!validPermit(permit, event.at)) throw unavailable();
  const key = permitKey(permit);
  const used = yield* get<UsedPermit>(permitBucket(uid), key);
  if (
    !used ||
    used.executionId !== executionId ||
    used.kind !== event.kind ||
    used.holdId !== permit.holdId ||
    used.slot !== permit.slot ||
    used.admittedAt !== permit.admittedAt ||
    used.expiresAt !== permit.expiresAt ||
    !validTime(used.consumedAt) ||
    used.consumedAt < permit.admittedAt ||
    used.consumedAt >= permit.expiresAt ||
    event.at < used.consumedAt ||
    (record && used.recordedAt !== undefined) ||
    (!record && used.recordedAt !== event.at)
  )
    throw unavailable();
  if (record) yield* put(permitBucket(uid), key, { ...used, recordedAt: event.at });
}

/** Publish evidence in the transaction that removes the exact execution owner. */
export function* completeActorMeasurement(
  uid: string,
  id: string,
  reservedAt: number,
  stoppedAt: number,
  measurement: ActorMeasurement | null,
): Transaction<void> {
  if (checkedTime(stoppedAt) < checkedTime(reservedAt)) throw new Error("Invalid Actor meter end");
  const closedThrough = yield* actorMeterClosedThrough(uid);
  if (closedThrough !== null && (reservedAt < closedThrough || stoppedAt < closedThrough))
    throw new Error("Actor meter interval is closed");
  if (measurement === null) return;
  const { startedAt, events } = measurement;
  if (checkedTime(startedAt) < reservedAt || startedAt > stoppedAt)
    throw new Error("Invalid Actor meter duration");
  if (closedThrough !== null && startedAt < closedThrough)
    throw new Error("Actor meter interval is closed");
  if (!Array.isArray(events) || events.length > 2) throw new Error("Invalid Actor meter events");
  let previous = startedAt;
  const checked = events.map(({ kind, at, permit }, i) => {
    if (
      checkedTime(at) < previous ||
      at > stoppedAt ||
      (i === 0
        ? !["fetch", "frame", "alarm"].includes(kind)
        : kind !== "connection" || events[0]?.kind !== "fetch")
    )
      throw new Error("Invalid Actor meter event");
    if (closedThrough !== null && at < closedThrough)
      throw new Error("Actor meter interval is closed");
    previous = at;
    return { kind, at, ...(permit === undefined ? {} : { permit }) };
  });
  for (const event of checked) yield* verifyPermit(uid, id, event, true);
  const completed: CompletedTurn = { startedAt, endedAt: stoppedAt, events: checked };
  const first = minuteOf(startedAt);
  const last = minuteOf(stoppedAt);
  if (last - first + 1 > maxIndexedMinutes) throw new Error("Actor meter turn exceeds index limit");
  for (let minute = first; minute <= last; minute++)
    yield* put(minuteBucket(uid, minute), id, completed);
}

/** Exact half-open interval read. The caller supplies a UTC minute or a boundary-split subinterval. */
export async function readActorMeter(
  store: Store,
  organization: string,
  uid: string,
  from: number,
  to: number,
): Promise<ActorMeterUsage> {
  checkedTime(from);
  checkedTime(to);
  if (from >= to || to > minuteOf(from) * 60_000 + 60_000)
    throw new TypeError("Invalid Actor meter range");
  return store.transact(organization, () => readActorMeterInTransaction(uid, from, to));
}

function* readActorMeterInTransaction(
  uid: string,
  from: number,
  to: number,
  verifyEvent?: (
    executionId: string,
    event: ActorMeasurement["events"][number],
  ) => Transaction<void>,
): Transaction<ActorMeterUsage> {
  let after: string | null = null;
  let requests = 0n;
  let duration = 0n;
  // An unresolved turn may overlap this minute, including one that started
  // in an earlier minute. Active rows are bounded by concurrent turns, not
  // by all turns ever executed by the namespace.
  for (;;) {
    const page: { key: string; value: OpenTurn }[] = yield* scan<OpenTurn>(
      openBucket(uid),
      "",
      after,
      256,
    );
    for (const { value: turn } of page)
      if (!validTime(turn.startedAt) || turn.startedAt < to)
        throw new Error("Actor meter has an unresolved turn");
    if (page.length < 256) break;
    after = page[page.length - 1]?.key ?? null;
  }
  after = null;
  for (;;) {
    const page: { key: string; value: CompletedTurn }[] = yield* scan<CompletedTurn>(
      minuteBucket(uid, minuteOf(from)),
      "",
      after,
      256,
    );
    for (const { key, value: turn } of page) {
      if (!validTime(turn.startedAt) || !validTime(turn.endedAt) || turn.endedAt < turn.startedAt)
        throw new Error("Invalid Actor meter row");
      duration += BigInt(Math.max(0, Math.min(turn.endedAt, to) - Math.max(turn.startedAt, from)));
      for (const event of turn.events) {
        if (!validTime(event.at) || event.at < turn.startedAt || event.at > turn.endedAt)
          throw new Error("Invalid Actor meter event");
        if (event.at >= from && event.at < to) {
          if (verifyEvent) yield* verifyEvent(key, event);
          requests++;
        }
      }
    }
    if (requests > maxQuantity || duration > maxQuantity)
      throw new Error("Actor meter quantity exceeds 18 digits");
    if (page.length < 256) return { requests: String(requests), durationMs: String(duration) };
    after = page[page.length - 1]?.key ?? null;
  }
}

/** Seal a finished minute (or a subinterval) in the source Store. Replay is read only. */
export async function closeActorMeter(
  store: Store,
  organization: string,
  uid: string,
  from: number,
  to: number,
  now: () => number,
): Promise<ActorMeterUsage> {
  checkedTime(from);
  checkedTime(to);
  if (from >= to || to > minuteOf(from) * 60_000 + 60_000)
    throw new TypeError("Invalid Actor meter range");
  return store.transact(organization, () => {
    // Store invokes this callback after acquiring the organization transaction.
    const observedAt = checkedTime(now());
    return (function* (): Transaction<ActorMeterUsage> {
      if (to > observedAt) throw new Error("Actor meter interval is not closed");
      yield* requireActorMeterOwner(uid);
      // A stop can leave a gap without an active subscription. A later range
      // seals the gap too. All earlier active owners are checked below.
      const closedThrough = yield* actorMeterClosedThrough(uid);
      const usage = yield* readActorMeterInTransaction(uid, from, to);
      if (closedThrough === null || to > closedThrough)
        yield* put(closedBucket, uid, { through: to } satisfies Closed);
      return usage;
    })();
  });
}

// A delivered grant also proves the bounds of an idle window. It is separate
// from per-callback permits and is committed with the execution owner's intake.
const windowBucket = (uid: string) => `actor-request-window-v1:${uid}`;
type RequestWindow = { holdId: string; from: number; to: number; maxQuantity: string };
function validateWindow(window: RequestWindow) {
  const { holdId, from, to, maxQuantity } = window;
  if (
    typeof holdId !== "string" ||
    !holdId.length ||
    !validTime(from) ||
    !validTime(to) ||
    from >= to ||
    minuteOf(from) !== minuteOf(to - 1) ||
    typeof maxQuantity !== "string" ||
    !/^[1-9][0-9]{0,17}$/.test(maxQuantity)
  )
    throw unavailable();
}
function windowKey(id: string) {
  return Array.from(sha256(new TextEncoder().encode(id)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}
export function* registerActorRequestWindow(uid: string, input: RequestWindow): Transaction<void> {
  const window = structuredClone(input);
  validateWindow(window);
  const key = windowKey(window.holdId);
  const old = yield* get<RequestWindow>(windowBucket(uid), key);
  if (old) {
    if (
      old.holdId !== window.holdId ||
      old.from !== window.from ||
      old.to !== window.to ||
      old.maxQuantity !== window.maxQuantity
    )
      throw unavailable();
    return;
  }
  const through = yield* actorMeterClosedThrough(uid);
  if (through !== null && window.from < through) throw unavailable();
  const prior = yield* get<RequestMode>(modeBucket, uid);
  if (prior !== null && prior.paid !== true) throw unavailable();
  yield* put(modeBucket, uid, { paid: true } satisfies RequestMode);
  yield* put(windowBucket(uid), key, window);
}

/** Close only requests proven to use unique slots of one original hold. */
export async function closeFundedActorRequests(
  store: Store,
  organization: string,
  uid: string,
  from: number,
  to: number,
  holdId: string,
  maxQuantityText: string,
  now: () => number,
): Promise<ActorMeterUsage & { requestHoldId: string }> {
  checkedTime(from);
  checkedTime(to);
  if (from >= to || to > minuteOf(from) * 60_000 + 60_000)
    throw new TypeError("Invalid Actor meter range");
  if (
    typeof holdId !== "string" ||
    !holdId.length ||
    typeof maxQuantityText !== "string" ||
    !/^[1-9][0-9]{0,17}$/.test(maxQuantityText)
  )
    throw new TypeError("Invalid Actor request hold");
  const maxSlots = BigInt(maxQuantityText);
  return store.transact(organization, () => {
    const observedAt = checkedTime(now());
    return (function* (): Transaction<ActorMeterUsage & { requestHoldId: string }> {
      if (to > observedAt) throw new Error("Actor meter interval is not closed");
      yield* requireActorMeterOwner(uid);
      if ((yield* get<RequestMode>(modeBucket, uid))?.paid !== true) throw unavailable();
      const closedThrough = yield* actorMeterClosedThrough(uid);
      const window = yield* get<RequestWindow>(windowBucket(uid), windowKey(holdId));
      const seen = new Set<string>();
      const usage = yield* readActorMeterInTransaction(uid, from, to, function* (id, event) {
        const permit = event.permit;
        if (
          !permit ||
          !window ||
          permit.holdId !== holdId ||
          !validPermit(permit, event.at) ||
          permit.admittedAt < from ||
          permit.expiresAt !== window.to
        )
          throw unavailable();
        const slot = BigInt(permit.slot);
        if (slot > maxSlots || seen.has(permit.slot)) throw unavailable();
        yield* verifyPermit(uid, id, event, false);
        seen.add(permit.slot);
      });
      if (
        !window ||
        window.holdId !== holdId ||
        window.from !== from ||
        window.to < to ||
        window.maxQuantity !== maxQuantityText
      )
        throw unavailable();
      validateWindow(window);
      if (closedThrough === null || to > closedThrough)
        yield* put(closedBucket, uid, { through: to } satisfies Closed);
      return { ...usage, requestHoldId: holdId };
    })();
  });
}
