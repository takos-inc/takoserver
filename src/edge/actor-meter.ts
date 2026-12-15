import { sha256 } from "@noble/hashes/sha2.js";
import { canonical, identifier } from "../core/json.ts";
import { get, put, remove, type Store, scan, type Transaction } from "../storage/transaction.ts";
import { requireActorMeterOwner } from "./actor-target.ts";

export const ACTOR_REQUESTS_METER = "https://edge.forms.takoform.com/meters/actor-requests/1.0.0";
export const ACTOR_DURATION_METER =
  "https://edge.forms.takoform.com/meters/actor-duration-ms/1.0.0";
export const ACTOR_STORAGE_METER =
  "https://edge.forms.takoform.com/meters/actor-storage-byte-seconds/1.0.0";

export type ActorStoragePolicy = {
  resourceUid: string;
  since: number;
  maximumBytes: number;
  retiredAt: number | null;
};

export type ActorStoragePart = {
  from: number;
  to: number;
  byteMilliseconds: string;
  quantity: string;
};

export type ActorStorageReading = ActorStoragePart & {
  resourceUid: string;
  meter: typeof ACTOR_STORAGE_METER;
  maximumBytes: number;
  parts: ActorStoragePart[];
};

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

// --- Actor Storage Byte-Seconds Meter (actor-storage-byte-seconds/1.0.0) ---

const STORAGE_POLICY = "actor-storage-policy-v1";
const STORAGE_POSITION = "actor-storage-position-v1";
const storageHistory = (uid: string) => `actor-storage-spans-v1:${uid}`;
const storageActors = (uid: string) => `actor-storage-actor-v1:${uid}`;
const storageEndKey = (at: number) => String(at).padStart(16, "0");
const STORAGE_MINUTE = 60_000;
const STORAGE_AREA_PATTERN = /^(0|[1-9][0-9]{0,20})$/;

type StoragePolicyRow = { uid: string; since: number; maximumBytes: number };
type StorageSpan = { from: number; bytes: number; integral: string };
type StoragePositionRow = StorageSpan & {
  lastAt: number;
  closedThrough: number;
  retiredAt: number | null;
};

function requireStorageValid(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unavailable Actor storage evidence");
}
function storageNatural(n: number) {
  return Number.isSafeInteger(n) && n >= 0;
}
function validStorageSize(n: number, maximum: number) {
  return storageNatural(n) && n <= maximum;
}
export function checkActorStorageLimit(maximum: number) {
  if (!storageNatural(maximum) || maximum === 0)
    throw new RangeError("Invalid Actor storage capacity");
}
function storageIntegralAt(span: StorageSpan, at: number) {
  return BigInt(span.integral) + BigInt(span.bytes) * BigInt(at - span.from);
}
function validStorageSpan(policy: StoragePolicyRow, span: StorageSpan) {
  requireStorageValid(
    validTime(span.from) &&
      span.from >= policy.since &&
      validStorageSize(span.bytes, policy.maximumBytes) &&
      typeof span.integral === "string" &&
      /^(0|[1-9][0-9]{0,31})$/.test(span.integral) &&
      BigInt(span.integral) <= BigInt(span.from - policy.since) * BigInt(policy.maximumBytes),
  );
}

function* loadActorStorage(uid: string) {
  const policy = yield* get<StoragePolicyRow>(STORAGE_POLICY, uid);
  const position = yield* get<StoragePositionRow>(STORAGE_POSITION, uid);
  if (policy === null && position === null) return null;
  requireStorageValid(policy?.uid === uid && position && validTime(policy.since));
  checkActorStorageLimit(policy.maximumBytes);
  validStorageSpan(policy, position);
  requireStorageValid(
    validTime(position.closedThrough) &&
      position.closedThrough >= policy.since &&
      validTime(position.lastAt) &&
      position.lastAt >= position.from &&
      (position.retiredAt === null ||
        (position.retiredAt === position.lastAt &&
          position.retiredAt === position.from &&
          position.closedThrough <= position.retiredAt &&
          position.bytes === 0)),
  );
  return { policy, position };
}

export function* hasActorStorageMeter(uid: string): Transaction<boolean> {
  if (!identifier(uid)) return false;
  return (yield* get<StoragePolicyRow>(STORAGE_POLICY, uid)) !== null;
}

export function* actorStoragePolicy(uid: string): Transaction<ActorStoragePolicy> {
  requireStorageValid(identifier(uid));
  const meter = yield* loadActorStorage(uid);
  requireStorageValid(meter);
  return {
    resourceUid: uid,
    since: meter.policy.since,
    maximumBytes: meter.policy.maximumBytes,
    retiredAt: meter.position.retiredAt,
  };
}

export function* startActorStorage(
  uid: string,
  now: number,
  maximumBytes: number,
): Transaction<void> {
  checkActorStorageLimit(maximumBytes);
  requireStorageValid(identifier(uid) && validTime(now) && !(yield* loadActorStorage(uid)));
  requireStorageValid(!(yield* scan(storageHistory(uid), "", null, 1)).length);
  yield* put(STORAGE_POLICY, uid, { uid, maximumBytes, since: now } satisfies StoragePolicyRow);
  yield* put(STORAGE_POSITION, uid, {
    from: now,
    bytes: 0,
    integral: "0",
    lastAt: now,
    closedThrough: now,
    retiredAt: null,
  } satisfies StoragePositionRow);
}

export function* ensureActorStorage(
  uid: string,
  now: number,
  maximumBytes: number,
): Transaction<void> {
  if (yield* loadActorStorage(uid)) return;
  yield* startActorStorage(uid, now, maximumBytes);
}

function* transitionActorStorage(
  uid: string,
  policy: StoragePolicyRow,
  position: StoragePositionRow,
  at: number,
  next: number,
  retiring: boolean,
): Transaction<void> {
  requireStorageValid(
    validTime(at) &&
      at >= position.lastAt &&
      at >= position.closedThrough &&
      position.retiredAt === null &&
      validStorageSize(next, policy.maximumBytes),
  );
  if (retiring || position.bytes !== next) {
    if (at > position.from) {
      const { from, bytes, integral } = position;
      const key = storageEndKey(at);
      requireStorageValid((yield* get(storageHistory(uid), key)) === null);
      yield* put(storageHistory(uid), key, { from, bytes, integral } satisfies StorageSpan);
      position.integral = String(storageIntegralAt(position, at));
      position.from = at;
    }
    position.bytes = next;
    if (retiring) position.retiredAt = at;
  }
  position.lastAt = at;
  yield* put(STORAGE_POSITION, uid, position);
}

const storageFull = () =>
  Object.assign(new Error("Actor storage capacity exceeded"), { name: "storage_full" });

export function* actorStorageAllowance(uid: string, actorKey: string): Transaction<number | null> {
  const meter = yield* loadActorStorage(uid);
  if (!meter) return null;
  const { policy, position } = meter;
  requireStorageValid(typeof actorKey === "string" && actorKey.length > 0);
  const previous = (yield* get<number>(storageActors(uid), actorKey)) ?? 0;
  requireStorageValid(validStorageSize(previous, position.bytes));
  return Math.max(0, policy.maximumBytes - (position.bytes - previous));
}

/** Update one actor's persisted SQLite byte size within its ActorNamespace. */
export function* updateActorStorage(
  uid: string,
  actorKey: string,
  at: number,
  actorBytes: number,
): Transaction<void> {
  const meter = yield* loadActorStorage(uid);
  if (!meter) return;
  const { policy, position } = meter;
  requireStorageValid(
    typeof actorKey === "string" && actorKey.length > 0 && storageNatural(actorBytes),
  );
  if (actorBytes > policy.maximumBytes) throw storageFull();
  const previous = (yield* get<number>(storageActors(uid), actorKey)) ?? 0;
  requireStorageValid(validStorageSize(previous, position.bytes));
  const next = position.bytes - previous + actorBytes;
  if (next > policy.maximumBytes) throw storageFull();
  yield* transitionActorStorage(uid, policy, position, at, next, false);
  if (actorBytes === 0) yield* remove(storageActors(uid), actorKey);
  else yield* put(storageActors(uid), actorKey, actorBytes);
}

function* clearActorStorageMap(uid: string): Transaction<void> {
  let after: string | null = null;
  for (;;) {
    const page: { key: string; value: number }[] = yield* scan<number>(
      storageActors(uid),
      "",
      after,
      256,
    );
    for (const row of page) yield* remove(storageActors(uid), row.key);
    if (page.length < 256) return;
    after = page.at(-1)?.key ?? null;
  }
}

/** Reconcile persisted namespace storage bytes from an authoritative scan or exact total. */
export function* setActorStorageBytes(
  uid: string,
  at: number,
  sizes: ReadonlyMap<string, number> | number,
): Transaction<void> {
  const meter = yield* loadActorStorage(uid);
  if (!meter) return;
  const { policy, position } = meter;
  if (typeof sizes === "number") {
    requireStorageValid(storageNatural(sizes));
    if (sizes > policy.maximumBytes) throw storageFull();
    yield* transitionActorStorage(uid, policy, position, at, sizes, false);
    // Clear per-actor map so subsequent updateActorStorage calls cannot underflow stale entries.
    yield* clearActorStorageMap(uid);
    return;
  }
  let total = 0;
  for (const [key, bytes] of sizes) {
    requireStorageValid(typeof key === "string" && key.length > 0 && storageNatural(bytes));
    if (bytes > policy.maximumBytes) throw storageFull();
    total += bytes;
    if (total > policy.maximumBytes) throw storageFull();
  }
  yield* transitionActorStorage(uid, policy, position, at, total, false);
  let after: string | null = null;
  for (;;) {
    const page: { key: string; value: number }[] = yield* scan<number>(
      storageActors(uid),
      "",
      after,
      256,
    );
    for (const row of page) {
      if (!sizes.has(row.key)) yield* remove(storageActors(uid), row.key);
    }
    if (page.length < 256) break;
    after = page.at(-1)?.key ?? null;
  }
  for (const [key, bytes] of sizes) {
    if (bytes === 0) yield* remove(storageActors(uid), key);
    else yield* put(storageActors(uid), key, bytes);
  }
}

export function* retireActorStorage(uid: string, at: number): Transaction<void> {
  const meter = yield* loadActorStorage(uid);
  if (!meter || meter.position.retiredAt !== null) return;
  yield* transitionActorStorage(uid, meter.policy, meter.position, at, 0, true);
  yield* clearActorStorageMap(uid);
}

function* storageValueAt(
  policy: StoragePolicyRow,
  position: StoragePositionRow,
  at: number,
): Transaction<bigint> {
  if (at >= position.from) return storageIntegralAt(position, at);
  const [row] = yield* scan<StorageSpan>(storageHistory(policy.uid), "", storageEndKey(at), 1);
  requireStorageValid(row);
  const until = Number(row.key);
  validStorageSpan(policy, row.value);
  requireStorageValid(
    validTime(until) &&
      storageEndKey(until) === row.key &&
      row.value.from <= at &&
      at < until &&
      until <= position.from &&
      storageIntegralAt(row.value, until) <= BigInt(position.integral),
  );
  return storageIntegralAt(row.value, at);
}

type StorageSample = { at: number; value: bigint };

function allocateActorStorage(samples: readonly StorageSample[], maximum: number) {
  let prior: StorageSample | undefined;
  let total = 0n;
  let assigned = 0n;
  const slices: { from: number; to: number; area: bigint; amount: bigint }[] = [];
  for (const sample of samples) {
    if (prior) {
      const area = sample.value - prior.value;
      requireStorageValid(area >= 0n && area <= BigInt(maximum) * BigInt(sample.at - prior.at));
      const amount = area > 0n && area < 1000n ? 1n : area / 1000n;
      slices.push({ from: prior.at, to: sample.at, area, amount });
      total += area;
      assigned += amount;
    }
    prior = sample;
  }
  const quantity = (total + 999n) / 1000n;
  requireStorageValid(quantity <= maxQuantity);
  const candidates = slices
    .filter((part) => part.area > part.amount * 1000n)
    .sort((a, b) => Number(b.area % 1000n) - Number(a.area % 1000n) || a.from - b.from);
  for (const part of candidates) {
    if (assigned >= quantity) break;
    part.amount++;
    assigned++;
  }
  if (assigned !== quantity) throw new RangeError("Unrepresentable Actor storage partition");
  const parts = slices.map(({ from, to, area, amount }) => ({
    from,
    to,
    byteMilliseconds: String(area),
    quantity: String(amount),
  }));
  return { byteMilliseconds: String(total), quantity: String(quantity), parts };
}

export function verifyActorStorage(
  reading: ActorStorageReading,
  uid: string,
  maximumBytes: number,
  from: number,
  to: number,
  cuts: readonly number[],
): void {
  checkActorStorageLimit(maximumBytes);
  requireStorageValid(
    identifier(uid) &&
      validTime(from) &&
      validTime(to) &&
      from < to &&
      Math.floor(from / STORAGE_MINUTE) === Math.floor((to - 1) / STORAGE_MINUTE) &&
      cuts.length <= 64 &&
      Array.isArray(reading.parts) &&
      reading.parts.length === cuts.length + 1,
  );
  const points: StorageSample[] = [{ at: from, value: 0n }];
  let at = from;
  let sum = 0n;
  for (const [index, part] of reading.parts.entries()) {
    const end = index < cuts.length ? cuts[index] : to;
    requireStorageValid(
      end !== undefined &&
        validTime(end) &&
        end > at &&
        end <= to &&
        part.from === at &&
        part.to === end &&
        typeof part.byteMilliseconds === "string" &&
        STORAGE_AREA_PATTERN.test(part.byteMilliseconds),
    );
    sum += BigInt(part.byteMilliseconds);
    at = end;
    points.push({ at, value: sum });
  }
  const expected: ActorStorageReading = {
    resourceUid: uid,
    meter: ACTOR_STORAGE_METER,
    maximumBytes,
    from,
    to,
    ...allocateActorStorage(points, maximumBytes),
  };
  requireStorageValid(canonical(reading) === canonical(expected));
}

export function closeActorStorage(
  store: Store,
  organization: string,
  uid: string,
  minuteStart: number,
  cuts: readonly number[],
  now: () => number,
): Promise<ActorStorageReading> {
  return store.transact(organization, () => {
    const observed = now();
    const boundaries = [...cuts];
    return (function* (): Transaction<ActorStorageReading> {
      const end = minuteStart + STORAGE_MINUTE;
      requireStorageValid(
        identifier(organization) &&
          identifier(uid) &&
          validTime(minuteStart) &&
          minuteStart % STORAGE_MINUTE === 0 &&
          validTime(end) &&
          validTime(observed) &&
          boundaries.length <= 64,
      );
      const meter = yield* loadActorStorage(uid);
      requireStorageValid(meter);
      const { policy, position } = meter;
      const from = Math.max(policy.since, minuteStart);
      const to = Math.min(end, position.retiredAt ?? end);
      requireStorageValid(
        from < to &&
          observed >= to &&
          observed >= position.lastAt &&
          observed >= position.closedThrough,
      );
      // Do not seal storage while an actor turn overlapping [from, to) is still unresolved.
      let after: string | null = null;
      for (;;) {
        const page: { key: string; value: OpenTurn }[] = yield* scan<OpenTurn>(
          openBucket(uid),
          "",
          after,
          256,
        );
        for (const { value: turn } of page) {
          if (!validTime(turn.startedAt) || turn.startedAt < to)
            throw new Error("Actor meter has an unresolved turn");
        }
        if (page.length < 256) break;
        after = page.at(-1)?.key ?? null;
      }
      const samples: StorageSample[] = [];
      let prior = -1;
      for (const at of [from, ...boundaries, to]) {
        requireStorageValid(validTime(at) && at > prior && at <= to);
        samples.push({ at, value: yield* storageValueAt(policy, position, at) });
        prior = at;
      }
      const reading = {
        resourceUid: uid,
        meter: ACTOR_STORAGE_METER,
        maximumBytes: policy.maximumBytes,
        from,
        to,
        ...allocateActorStorage(samples, policy.maximumBytes),
      } satisfies ActorStorageReading;
      if (to > position.closedThrough) {
        position.closedThrough = to;
        yield* put(STORAGE_POSITION, uid, position);
      }
      return reading;
    })();
  });
}
