import { canonical, identifier } from "../core/json.ts";
import { get, put, remove, type Store, scan, type Transaction } from "../storage/transaction.ts";

export const QUEUE_OPERATIONS_METER =
  "https://edge.forms.takoform.com/meters/queue-operations/1.0.0";

export type QueueOperationKind = "send" | "delivery" | "ack" | "retry" | "dead_letter";

export type QueueOperationsPolicy = {
  resourceUid: string;
  since: number;
  retiredAt: number | null;
};

export type QueueOperationsBreakdown = {
  sends: string;
  deliveries: string;
  acks: string;
  retries: string;
  deadLetters: string;
};

export type QueueOperationsUsage = {
  operations: string;
  breakdown: QueueOperationsBreakdown;
};

export type QueueOperationsPart = QueueOperationsUsage & {
  from: number;
  to: number;
};

export type QueueOperationsReading = QueueOperationsUsage & {
  resourceUid: string;
  meter: typeof QUEUE_OPERATIONS_METER;
  from: number;
  to: number;
  parts: QueueOperationsPart[];
};

const POLICY = "queue-ops-policy-v1";
const openBucket = (uid: string) => `queue-ops-open-v1:${uid}`;
const minuteBucket = (uid: string, minute: number) => `queue-ops-minute-v1:${uid}:${minute}`;
const padTime = (at: number) => String(at).padStart(16, "0");
const MINUTE = 60_000;
const MAX_TIME = 8_640_000_000_000_000;
const MAX_QUANTITY = 999_999_999_999_999_999n;
const QUANTITY_PATTERN = /^(0|[1-9][0-9]{0,17})$/;

type PolicyRow = {
  uid: string;
  since: number;
  closedThrough: number;
  retiredAt: number | null;
  lastEventAt?: number;
};
type OpenBatch = { startedAt: number };
type Counts = {
  sends: number;
  deliveries: number;
  acks: number;
  retries: number;
  deadLetters: number;
};

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unavailable queue operations evidence");
}
function natural(n: number) {
  return Number.isSafeInteger(n) && n >= 0;
}
function validTime(n: number) {
  return natural(n) && n <= MAX_TIME;
}
function validCounts(counts: Counts) {
  return (
    natural(counts.sends) &&
    natural(counts.deliveries) &&
    natural(counts.acks) &&
    natural(counts.retries) &&
    natural(counts.deadLetters)
  );
}

function* loadPolicy(uid: string): Transaction<PolicyRow | null> {
  const row = yield* get<PolicyRow>(POLICY, uid);
  if (row === null) return null;
  requireValid(
    row.uid === uid &&
      validTime(row.since) &&
      validTime(row.closedThrough) &&
      row.closedThrough >= row.since &&
      (row.lastEventAt === undefined ||
        (validTime(row.lastEventAt) && row.lastEventAt >= row.since)) &&
      (row.retiredAt === null || (validTime(row.retiredAt) && row.retiredAt >= row.since)),
  );
  return row;
}

export function* queueOperationsPolicy(uid: string): Transaction<QueueOperationsPolicy> {
  requireValid(identifier(uid));
  const row = yield* loadPolicy(uid);
  requireValid(row);
  return {
    resourceUid: uid,
    since: row.since,
    retiredAt: row.retiredAt,
  };
}

export function* startQueueOperations(uid: string, now: number): Transaction<void> {
  requireValid(identifier(uid) && validTime(now) && !(yield* loadPolicy(uid)));
  yield* put(POLICY, uid, {
    uid,
    since: now,
    closedThrough: now,
    retiredAt: null,
  } satisfies PolicyRow);
}

export function* retireQueueOperations(uid: string, at: number): Transaction<void> {
  const policy = yield* loadPolicy(uid);
  if (!policy || policy.retiredAt !== null) return;
  requireValid(validTime(at) && at >= policy.since && at >= policy.closedThrough);
  const bump = policy.lastEventAt === at && (at % MINUTE === 0 || at === policy.since);
  const retiredAt = bump ? at + 1 : at;
  requireValid(validTime(retiredAt));
  yield* put(POLICY, uid, { ...policy, retiredAt } satisfies PolicyRow);
}

export function* hasOpenQueueBatches(uid: string): Transaction<boolean> {
  if (!identifier(uid)) return false;
  return (yield* scan<OpenBatch>(openBucket(uid), "", null, 1)).length > 0;
}

function* addCount(
  uid: string,
  at: number,
  kind: QueueOperationKind,
  count: number,
): Transaction<void> {
  if (count === 0) return;
  requireValid(natural(count));
  const minute = Math.floor(at / MINUTE);
  const bucket = minuteBucket(uid, minute);
  const key = padTime(at);
  const prior = yield* get<Counts>(bucket, key);
  const counts: Counts = prior
    ? { ...prior }
    : { sends: 0, deliveries: 0, acks: 0, retries: 0, deadLetters: 0 };
  requireValid(validCounts(counts));
  if (kind === "send") counts.sends += count;
  else if (kind === "delivery") counts.deliveries += count;
  else if (kind === "ack") counts.acks += count;
  else if (kind === "retry") counts.retries += count;
  else counts.deadLetters += count;
  requireValid(validCounts(counts));
  yield* put(bucket, key, counts);
}

/** Record queue operations atomically inside the queue Store transaction. */
export function* recordQueueOperation(
  uid: string,
  at: number,
  kind: QueueOperationKind,
  count = 1,
): Transaction<void> {
  const policy = yield* loadPolicy(uid);
  if (!policy) return;
  requireValid(
    natural(count) &&
      validTime(at) &&
      at >= policy.since &&
      at >= policy.closedThrough &&
      policy.retiredAt === null,
  );
  yield* addCount(uid, at, kind, count);
  if (count > 0 && (policy.lastEventAt === undefined || at > policy.lastEventAt)) {
    yield* put(POLICY, uid, { ...policy, lastEventAt: at } satisfies PolicyRow);
  }
}

/** Open a delivery batch barrier so minute closure waits until the batch settles or is cancelled. */
export function* openQueueBatch(
  uid: string,
  batchId: string,
  startedAt: number,
): Transaction<void> {
  const policy = yield* loadPolicy(uid);
  if (!policy) return;
  requireValid(
    typeof batchId === "string" &&
      batchId.length > 0 &&
      validTime(startedAt) &&
      startedAt >= policy.since &&
      startedAt >= policy.closedThrough &&
      policy.retiredAt === null,
  );
  requireValid((yield* get<OpenBatch>(openBucket(uid), batchId)) === null);
  yield* put(openBucket(uid), batchId, { startedAt } satisfies OpenBatch);
  if (policy.lastEventAt === undefined || startedAt > policy.lastEventAt) {
    yield* put(POLICY, uid, { ...policy, lastEventAt: startedAt } satisfies PolicyRow);
  }
}

/** Cancel an uninvoked batch (`not_invoked`) without counting a delivery attempt. */
export function* cancelQueueBatch(uid: string, batchId: string): Transaction<void> {
  const policy = yield* loadPolicy(uid);
  if (!policy) return;
  const open = yield* get<OpenBatch>(openBucket(uid), batchId);
  if (!open) return;
  yield* remove(openBucket(uid), batchId);
}

/** Finalize an invoked batch once, attributing its delivery attempts to the original claim time. */
export function* completeQueueBatch(
  uid: string,
  batchId: string,
  claimedAt: number,
  messageCount: number,
): Transaction<void> {
  const policy = yield* loadPolicy(uid);
  if (!policy) return;
  const open = yield* get<OpenBatch>(openBucket(uid), batchId);
  requireValid(
    open !== null &&
      open.startedAt === claimedAt &&
      validTime(claimedAt) &&
      claimedAt >= policy.since &&
      claimedAt >= policy.closedThrough &&
      (policy.retiredAt === null || claimedAt <= policy.retiredAt) &&
      natural(messageCount),
  );
  yield* remove(openBucket(uid), batchId);
  yield* addCount(uid, claimedAt, "delivery", messageCount);
}

function* requireNoUnresolvedBatches(
  uid: string,
  to: number,
  includeEnd: boolean,
): Transaction<void> {
  let after: string | null = null;
  for (;;) {
    const page: { key: string; value: OpenBatch }[] = yield* scan<OpenBatch>(
      openBucket(uid),
      "",
      after,
      256,
    );
    for (const { value } of page) {
      if (
        !validTime(value.startedAt) ||
        value.startedAt < to ||
        (includeEnd && value.startedAt === to)
      )
        throw new Error("Queue meter has an unresolved batch");
    }
    if (page.length < 256) return;
    after = page.at(-1)?.key ?? null;
  }
}

function* sumQueueParts(
  uid: string,
  points: readonly number[],
  includeEnd: boolean,
): Transaction<{ totals: QueueOperationsUsage; parts: QueueOperationsPart[] }> {
  const from = points[0];
  const to = points.at(-1);
  requireValid(from !== undefined && to !== undefined);
  const minute = Math.floor(from / MINUTE);
  const bucket = minuteBucket(uid, minute);
  const buckets = Array.from({ length: points.length - 1 }, (_, i) => {
    const start = points[i];
    const end = points[i + 1];
    requireValid(start !== undefined && end !== undefined);
    return {
      from: start,
      to: end,
      sends: 0n,
      deliveries: 0n,
      acks: 0n,
      retries: 0n,
      deadLetters: 0n,
    };
  });
  let partIndex = 0;
  let after: string | null = null;
  for (;;) {
    const page: { key: string; value: Counts }[] = yield* scan<Counts>(bucket, "", after, 256);
    for (const row of page) {
      const at = Number(row.key);
      requireValid(validTime(at) && padTime(at) === row.key && validCounts(row.value));
      if (at < from) continue;
      if (at > to || (!includeEnd && at === to)) break;
      while (partIndex < buckets.length - 1) {
        const current = buckets[partIndex];
        if (!current || at < current.to) break;
        partIndex++;
      }
      const target = buckets[partIndex];
      requireValid(target !== undefined);
      target.sends += BigInt(row.value.sends);
      target.deliveries += BigInt(row.value.deliveries);
      target.acks += BigInt(row.value.acks);
      target.retries += BigInt(row.value.retries);
      target.deadLetters += BigInt(row.value.deadLetters);
    }
    const last = page.at(-1);
    const lastAt = last ? Number(last.key) : -1;
    if (page.length < 256 || !last || lastAt > to || (!includeEnd && lastAt === to)) break;
    after = last.key;
  }
  let sends = 0n;
  let deliveries = 0n;
  let acks = 0n;
  let retries = 0n;
  let deadLetters = 0n;
  const parts: QueueOperationsPart[] = buckets.map((part) => {
    const ops = part.sends + part.deliveries + part.acks + part.retries + part.deadLetters;
    sends += part.sends;
    deliveries += part.deliveries;
    acks += part.acks;
    retries += part.retries;
    deadLetters += part.deadLetters;
    return {
      from: part.from,
      to: part.to,
      operations: String(ops),
      breakdown: {
        sends: String(part.sends),
        deliveries: String(part.deliveries),
        acks: String(part.acks),
        retries: String(part.retries),
        deadLetters: String(part.deadLetters),
      },
    };
  });
  const totalOps = sends + deliveries + acks + retries + deadLetters;
  requireValid(totalOps <= MAX_QUANTITY);
  return {
    totals: {
      operations: String(totalOps),
      breakdown: {
        sends: String(sends),
        deliveries: String(deliveries),
        acks: String(acks),
        retries: String(retries),
        deadLetters: String(deadLetters),
      },
    },
    parts,
  };
}

export async function readQueueOperations(
  store: Store,
  organization: string,
  uid: string,
  from: number,
  to: number,
): Promise<QueueOperationsUsage> {
  if (
    !identifier(organization) ||
    !identifier(uid) ||
    !validTime(from) ||
    !validTime(to) ||
    from >= to ||
    Math.floor(from / MINUTE) !== Math.floor((to - 1) / MINUTE)
  )
    throw new TypeError("Invalid queue operations meter range");
  return store.transact(organization, function* (): Transaction<QueueOperationsUsage> {
    const policy = yield* loadPolicy(uid);
    requireValid(policy);
    const includeEnd = policy.retiredAt !== null && to === policy.retiredAt;
    yield* requireNoUnresolvedBatches(uid, to, includeEnd);
    const { totals } = yield* sumQueueParts(uid, [from, to], includeEnd);
    return totals;
  });
}

export function closeQueueOperations(
  store: Store,
  organization: string,
  uid: string,
  minuteStart: number,
  cuts: readonly number[],
  now: () => number,
): Promise<QueueOperationsReading> {
  return store.transact(organization, () => {
    const observed = now();
    const boundaries = [...cuts];
    return (function* (): Transaction<QueueOperationsReading> {
      const end = minuteStart + MINUTE;
      requireValid(
        identifier(organization) &&
          identifier(uid) &&
          validTime(minuteStart) &&
          minuteStart % MINUTE === 0 &&
          validTime(end) &&
          validTime(observed) &&
          boundaries.length <= 64,
      );
      const policy = yield* loadPolicy(uid);
      requireValid(policy);
      const from = Math.max(policy.since, minuteStart);
      const to = Math.min(end, policy.retiredAt ?? end);
      requireValid(from < to && observed >= to && observed >= policy.closedThrough);
      const includeEnd = policy.retiredAt !== null && to === policy.retiredAt;
      yield* requireNoUnresolvedBatches(uid, to, includeEnd);
      const points = [from, ...boundaries, to];
      let prior = -1;
      for (const at of points) {
        requireValid(validTime(at) && at > prior && at <= to);
        prior = at;
      }
      const { totals, parts } = yield* sumQueueParts(uid, points, includeEnd);
      if (to > policy.closedThrough) {
        yield* put(POLICY, uid, { ...policy, closedThrough: to } satisfies PolicyRow);
      }
      return {
        resourceUid: uid,
        meter: QUEUE_OPERATIONS_METER,
        from,
        to,
        ...totals,
        parts,
      };
    })();
  });
}

export function verifyQueueOperations(
  reading: QueueOperationsReading,
  uid: string,
  from: number,
  to: number,
  cuts: readonly number[],
): void {
  requireValid(
    identifier(uid) &&
      validTime(from) &&
      validTime(to) &&
      from < to &&
      Math.floor(from / MINUTE) === Math.floor((to - 1) / MINUTE) &&
      cuts.length <= 64 &&
      Array.isArray(reading.parts) &&
      reading.parts.length === cuts.length + 1,
  );
  let at = from;
  let sends = 0n;
  let deliveries = 0n;
  let acks = 0n;
  let retries = 0n;
  let deadLetters = 0n;
  const parts: QueueOperationsPart[] = [];
  for (const [index, part] of reading.parts.entries()) {
    const end = index < cuts.length ? cuts[index] : to;
    requireValid(
      end !== undefined &&
        validTime(end) &&
        end > at &&
        end <= to &&
        part.from === at &&
        part.to === end &&
        part.breakdown &&
        QUANTITY_PATTERN.test(part.operations) &&
        QUANTITY_PATTERN.test(part.breakdown.sends) &&
        QUANTITY_PATTERN.test(part.breakdown.deliveries) &&
        QUANTITY_PATTERN.test(part.breakdown.acks) &&
        QUANTITY_PATTERN.test(part.breakdown.retries) &&
        QUANTITY_PATTERN.test(part.breakdown.deadLetters),
    );
    const pSends = BigInt(part.breakdown.sends);
    const pDeliveries = BigInt(part.breakdown.deliveries);
    const pAcks = BigInt(part.breakdown.acks);
    const pRetries = BigInt(part.breakdown.retries);
    const pDeadLetters = BigInt(part.breakdown.deadLetters);
    const pOps = pSends + pDeliveries + pAcks + pRetries + pDeadLetters;
    requireValid(pOps === BigInt(part.operations) && pOps <= MAX_QUANTITY);
    sends += pSends;
    deliveries += pDeliveries;
    acks += pAcks;
    retries += pRetries;
    deadLetters += pDeadLetters;
    parts.push({
      from: at,
      to: end,
      operations: String(pOps),
      breakdown: {
        sends: part.breakdown.sends,
        deliveries: part.breakdown.deliveries,
        acks: part.breakdown.acks,
        retries: part.breakdown.retries,
        deadLetters: part.breakdown.deadLetters,
      },
    });
    at = end;
  }
  const totalOps = sends + deliveries + acks + retries + deadLetters;
  requireValid(totalOps <= MAX_QUANTITY);
  const expected: QueueOperationsReading = {
    resourceUid: uid,
    meter: QUEUE_OPERATIONS_METER,
    from,
    to,
    operations: String(totalOps),
    breakdown: {
      sends: String(sends),
      deliveries: String(deliveries),
      acks: String(acks),
      retries: String(retries),
      deadLetters: String(deadLetters),
    },
    parts,
  };
  requireValid(canonical(reading) === canonical(expected));
}
