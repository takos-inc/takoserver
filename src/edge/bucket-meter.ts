import { canonical, identifier } from "../core/json.ts";
import { get, put, scan, type Store, type Transaction } from "../storage/transaction.ts";

export const BUCKET_STORAGE_METER =
  "https://edge.forms.takoform.com/meters/bucket-storage-byte-seconds/1.0.0";

export type BucketStoragePolicy = {
  resourceUid: string;
  since: number;
  maximumBytes: number;
  retiredAt: number | null;
};

export type BucketStoragePart = {
  from: number;
  to: number;
  byteMilliseconds: string;
  quantity: string;
};
export type BucketStorageReading = BucketStoragePart & {
  resourceUid: string;
  meter: typeof BUCKET_STORAGE_METER;
  maximumBytes: number;
  parts: BucketStoragePart[];
};

// Only publication and the namespace deletion fence change visible size.
// The aggregate survives removal of the namespace's objects and chunks.
const POLICY = "bucket-storage-policy-v1";
const POSITION = "bucket-storage-position-v1";
const history = (uid: string) => `bucket-storage-spans-v1:${uid}`;
const endKey = (end: number) => String(end).padStart(16, "0");
const MINUTE = 60_000;
type Policy = { uid: string; since: number; maximumBytes: number };
type Span = { from: number; bytes: number; integral: string };
type Position = Span & { lastAt: number; closedThrough: number; retiredAt: number | null };

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unavailable bucket storage evidence");
}
function natural(n: number) {
  return Number.isSafeInteger(n) && n >= 0;
}
function validSize(n: number, maximum: number) {
  return natural(n) && n <= maximum;
}
export function checkStorageLimit(maximum: number) {
  if (!natural(maximum) || maximum === 0) throw new RangeError("Invalid bucket storage capacity");
}
function integralAt(span: Span, at: number) {
  return BigInt(span.integral) + BigInt(span.bytes) * BigInt(at - span.from);
}
function validSpan(policy: Policy, span: Span) {
  requireValid(
    natural(span.from) &&
      span.from >= policy.since &&
      validSize(span.bytes, policy.maximumBytes) &&
      typeof span.integral === "string" &&
      /^(0|[1-9][0-9]{0,31})$/.test(span.integral) &&
      BigInt(span.integral) <= BigInt(span.from - policy.since) * BigInt(policy.maximumBytes),
  );
}

function* load(uid: string) {
  const policy = yield* get<Policy>(POLICY, uid);
  const position = yield* get<Position>(POSITION, uid);
  if (policy === null && position === null) return null;
  requireValid(policy?.uid === uid && position && natural(policy.since));
  checkStorageLimit(policy.maximumBytes);
  validSpan(policy, position);
  requireValid(
    natural(position.closedThrough) &&
      position.closedThrough >= policy.since &&
      natural(position.lastAt) &&
      position.lastAt >= position.from &&
      (position.retiredAt === null ||
        (position.retiredAt === position.lastAt &&
          position.retiredAt === position.from &&
          position.closedThrough <= position.retiredAt &&
          position.bytes === 0)),
  );
  return { policy, position };
}

export function* bucketStoragePolicy(uid: string): Transaction<BucketStoragePolicy> {
  requireValid(identifier(uid));
  const meter = yield* load(uid);
  requireValid(meter);
  return {
    resourceUid: uid,
    since: meter.policy.since,
    maximumBytes: meter.policy.maximumBytes,
    retiredAt: meter.position.retiredAt,
  };
}

export function* startBucketStorage(
  uid: string,
  now: number,
  maximumBytes: number,
): Transaction<void> {
  checkStorageLimit(maximumBytes);
  requireValid(identifier(uid) && natural(now) && !(yield* load(uid)));
  requireValid(!(yield* scan(history(uid), "", null, 1)).length);
  yield* put(POLICY, uid, { uid, maximumBytes, since: now } satisfies Policy);
  yield* put(POSITION, uid, {
    from: now,
    bytes: 0,
    integral: "0",
    lastAt: now,
    closedThrough: now,
    retiredAt: null,
  } satisfies Position);
}

/** Run under the same transaction as head replacement. A transfer of
 * unpublished chunks, an abort and background collection have no effect. */
export function* changeBucketStorage(
  uid: string,
  at: number,
  change: { previous: number; next: number } | { retire: true },
): Transaction<void> {
  const meter = yield* load(uid);
  if (!meter) return; // No attempt to derive a baseline for existing unmetered UIDs.
  const { policy, position } = meter;
  const retiring = "retire" in change;
  if (retiring && position.retiredAt !== null) return;
  requireValid(
    natural(at) &&
      at >= position.lastAt &&
      at >= position.closedThrough &&
      position.retiredAt === null,
  );
  let next = 0;
  if (!retiring) {
    requireValid(
      validSize(change.previous, position.bytes) && validSize(change.next, policy.maximumBytes),
    );
    next = position.bytes - change.previous + change.next;
    requireValid(validSize(next, policy.maximumBytes));
  }
  if (retiring || position.bytes !== next) {
    if (at > position.from) {
      // Index by exclusive end. One lower-bound lookup gives the span
      // containing any past instant, regardless of the number of writes.
      const { from, bytes, integral } = position;
      const key = endKey(at);
      requireValid((yield* get(history(uid), key)) === null);
      yield* put(history(uid), key, { from, bytes, integral } satisfies Span);
      position.integral = String(integralAt(position, at));
      position.from = at;
    }
    position.bytes = next;
    if (retiring) position.retiredAt = at;
  }
  position.lastAt = at;
  yield* put(POSITION, uid, position);
}

function* valueAt(policy: Policy, position: Position, at: number): Transaction<bigint> {
  if (at >= position.from) return integralAt(position, at);
  const [row] = yield* scan<Span>(history(policy.uid), "", endKey(at), 1);
  requireValid(row);
  const until = Number(row.key);
  validSpan(policy, row.value);
  requireValid(
    natural(until) &&
      endKey(until) === row.key &&
      row.value.from <= at &&
      at < until &&
      until <= position.from &&
      integralAt(row.value, until) <= BigInt(position.integral),
  );
  return integralAt(row.value, at);
}

type Sample = { at: number; value: bigint };

// Retain exact byte-ms on every part. Round once and preserve nonzero
// measured intervals. If those requirements conflict there is no billable
// partition, so the caller must keep its reservation for reconciliation.

function allocate(samples: readonly Sample[], maximum: number) {
  let prior: Sample | undefined;
  let total = 0n;
  let assigned = 0n;
  const slices: { from: number; to: number; area: bigint; amount: bigint }[] = [];
  for (const sample of samples) {
    if (prior) {
      const area = sample.value - prior.value;
      requireValid(area >= 0n && area <= BigInt(maximum) * BigInt(sample.at - prior.at));
      const amount = area > 0n && area < 1000n ? 1n : area / 1000n;
      slices.push({ from: prior.at, to: sample.at, area, amount });
      total += area;
      assigned += amount;
    }
    prior = sample;
  }
  const quantity = (total + 999n) / 1000n;
  requireValid(quantity <= 999_999_999_999_999_999n);
  const candidates = slices
    .filter((part) => part.area > part.amount * 1000n)
    .sort((a, b) => Number(b.area % 1000n) - Number(a.area % 1000n) || a.from - b.from);
  for (const part of candidates) {
    if (assigned >= quantity) break;
    part.amount++;
    assigned++;
  }
  if (assigned !== quantity) throw new RangeError("Unrepresentable bucket storage partition");
  const parts = slices.map(({ from, to, area, amount }) => ({
    from,
    to,
    byteMilliseconds: String(area),
    quantity: String(amount),
  }));
  return { byteMilliseconds: String(total), quantity: String(quantity), parts };
}

/** Check arithmetic and the exact requested cuts after crossing an
 * operator transport. Authenticating the source is the caller's duty. */
export function verifyBucketStorage(
  reading: BucketStorageReading,
  uid: string,
  maximumBytes: number,
  from: number,
  to: number,
  cuts: readonly number[],
): void {
  checkStorageLimit(maximumBytes);
  requireValid(
    identifier(uid) &&
      natural(from) &&
      natural(to) &&
      from < to &&
      Math.floor(from / MINUTE) === Math.floor((to - 1) / MINUTE) &&
      cuts.length <= 64 &&
      Array.isArray(reading.parts) &&
      reading.parts.length === cuts.length + 1,
  );
  const points: Sample[] = [{ at: from, value: 0n }];
  let at = from,
    sum = 0n;
  for (const [index, part] of reading.parts.entries()) {
    const end = index < cuts.length ? cuts[index] : to;
    requireValid(
      end !== undefined &&
        natural(end) &&
        end > at &&
        end <= to &&
        part.from === at &&
        part.to === end &&
        typeof part.byteMilliseconds === "string" &&
        /^(0|[1-9][0-9]{0,20})$/.test(part.byteMilliseconds),
    );
    sum += BigInt(part.byteMilliseconds);
    at = end;
    points.push({ at, value: sum });
  }
  const expected: BucketStorageReading = {
    resourceUid: uid,
    meter: BUCKET_STORAGE_METER,
    maximumBytes,
    from,
    to,
    ...allocate(points, maximumBytes),
  };
  requireValid(canonical(reading) === canonical(expected));
}

/** Only the operator can close a minute. The immutable byte-ms history
 * can be read again if a financial boundary arrives after a first read. */
export function closeBucketStorage(
  store: Store,
  organization: string,
  uid: string,
  minuteStart: number,
  cuts: readonly number[],
  now: () => number,
): Promise<BucketStorageReading> {
  return store.transact(organization, () => {
    const observed = now();
    const boundaries = [...cuts];
    return (function* (): Transaction<BucketStorageReading> {
      const end = minuteStart + MINUTE;
      requireValid(
        identifier(organization) &&
          identifier(uid) &&
          natural(minuteStart) &&
          minuteStart % MINUTE === 0 &&
          natural(end) &&
          natural(observed) &&
          boundaries.length <= 64,
      );
      const meter = yield* load(uid);
      requireValid(meter);
      const { policy, position } = meter;
      const from = Math.max(policy.since, minuteStart);
      const to = Math.min(end, position.retiredAt ?? end);
      requireValid(
        from < to &&
          observed >= to &&
          observed >= position.lastAt &&
          observed >= position.closedThrough,
      );
      const samples: Sample[] = [];
      let prior = -1;
      for (const at of [from, ...boundaries, to]) {
        requireValid(natural(at) && at > prior && at <= to);
        samples.push({ at, value: yield* valueAt(policy, position, at) });
        prior = at;
      }
      const reading = {
        resourceUid: uid,
        meter: BUCKET_STORAGE_METER,
        maximumBytes: policy.maximumBytes,
        from,
        to,
        ...allocate(samples, policy.maximumBytes),
      } satisfies BucketStorageReading;
      if (to > position.closedThrough) {
        position.closedThrough = to;
        yield* put(POSITION, uid, position);
      }
      return reading;
    })();
  });
}
