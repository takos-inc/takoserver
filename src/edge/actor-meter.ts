import { get, put, scan, type Store, type Transaction } from "../storage/transaction.ts";
import { requireActorMeterOwner } from "./actor-target.ts";

export const ACTOR_REQUESTS_METER = "https://edge.forms.takoform.com/meters/actor-requests/1.0.0";
export const ACTOR_DURATION_METER =
  "https://edge.forms.takoform.com/meters/actor-duration-ms/1.0.0";

export type ActorMeterKind = "fetch" | "connection" | "frame" | "alarm";
export type ActorMeasurement = {
  startedAt: number;
  events: { kind: ActorMeterKind; at: number }[];
};
type OpenTurn = { startedAt: number };
type CompletedTurn = ActorMeasurement & { endedAt: number };
export type ActorMeterUsage = { requests: string; durationMs: string };
export const openBucket = (uid: string) => `actor-meter-open-v1:${uid}`;
const closedBucket = "actor-meter-closed-v1";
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
  const checked = events.map(({ kind, at }, i) => {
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
    return { kind, at };
  });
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
    for (const { value: turn } of page) {
      if (!validTime(turn.startedAt) || !validTime(turn.endedAt) || turn.endedAt < turn.startedAt)
        throw new Error("Invalid Actor meter row");
      duration += BigInt(Math.max(0, Math.min(turn.endedAt, to) - Math.max(turn.startedAt, from)));
      for (const event of turn.events) {
        if (!validTime(event.at) || event.at < turn.startedAt || event.at > turn.endedAt)
          throw new Error("Invalid Actor meter event");
        if (event.at >= from && event.at < to) requests++;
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
