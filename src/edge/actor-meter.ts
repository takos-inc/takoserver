import { get, put, remove, scan, type Store, type Transaction } from "../storage/transaction.ts";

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
const openBucket = (uid: string) => `actor-meter-open-v1:${uid}`;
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

/** Open turns stay separate from completed per-minute rows until atomic finalization. */
export async function beginActorTurn(store: Store, organization: string, uid: string, at: number) {
  checkedTime(at);
  const id = crypto.randomUUID();
  await store.transact(organization, function* (): Transaction<void> {
    yield* put(openBucket(uid), id, { startedAt: at } satisfies OpenTurn);
  });
  return id;
}

export async function endActorTurn(
  store: Store,
  organization: string,
  uid: string,
  id: string,
  at: number,
  usage: ActorMeasurement | null,
) {
  checkedTime(at);
  const completed = usage && { ...structuredClone(usage), endedAt: at };
  await store.transact(organization, function* (): Transaction<void> {
    const turn = yield* get<OpenTurn>(openBucket(uid), id);
    if (!turn || at < turn.startedAt) throw new Error("Invalid Actor meter end");
    // A denied selection never entered application code. Only the still
    // live owner can attest this after successfully terminating its context.
    if (completed) {
      const { startedAt, events } = completed;
      if (checkedTime(startedAt) < turn.startedAt || startedAt > at)
        throw new Error("Invalid Actor meter duration");
      let previous = startedAt;
      for (const event of events) {
        if (checkedTime(event.at) < previous || event.at > at)
          throw new Error("Invalid Actor meter event");
        previous = event.at;
      }
      const first = minuteOf(startedAt);
      const last = minuteOf(at);
      if (last - first + 1 > maxIndexedMinutes)
        throw new Error("Actor meter turn exceeds index limit");
      // Never expose an event or duration separately from the physical
      // completion evidence. A crash leaves the original open row visible.
      for (let minute = first; minute <= last; minute++)
        yield* put(minuteBucket(uid, minute), id, completed);
    }
    yield* remove(openBucket(uid), id);
  });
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
  return store.transact(organization, function* (): Transaction<ActorMeterUsage> {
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
        duration += BigInt(
          Math.max(0, Math.min(turn.endedAt, to) - Math.max(turn.startedAt, from)),
        );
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
  });
}
