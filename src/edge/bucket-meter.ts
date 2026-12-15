import { canonical, identifier } from "../core/json.ts";
import { get, put, type Store, scan, type Transaction } from "../storage/transaction.ts";

export const BUCKET_STORAGE_METER =
  "https://edge.forms.takoform.com/meters/bucket-storage-byte-seconds/1.0.0";
export const BUCKET_CLASS_A_OPS_METER =
  "https://edge.forms.takoform.com/meters/bucket-class-a-ops/1.0.0";
export const BUCKET_CLASS_B_OPS_METER =
  "https://edge.forms.takoform.com/meters/bucket-class-b-ops/1.0.0";

export type BucketOperationKind =
  | "put"
  | "createMultipartUpload"
  | "uploadPart"
  | "completeMultipartUpload"
  | "abortMultipartUpload"
  | "list"
  | "delete"
  | "get"
  | "head";
export type BucketOperationClass = "classA" | "classB";

export type BucketOperationsPolicy = {
  resourceUid: string;
  since: number;
  retiredAt: number | null;
};

export type BucketOperationsUsage = {
  classA: string;
  classB: string;
};

export type BucketOperationsPart = BucketOperationsUsage & {
  from: number;
  to: number;
};

export type BucketOperationsReading = BucketOperationsUsage & {
  resourceUid: string;
  from: number;
  to: number;
  meters: {
    classA: typeof BUCKET_CLASS_A_OPS_METER;
    classB: typeof BUCKET_CLASS_B_OPS_METER;
  };
  parts: BucketOperationsPart[];
};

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

// --- ObjectBucket Class A / Class B Operations Meters ---

const OPS_POLICY = "bucket-ops-policy-v1";
const opsMinuteBucket = (uid: string, minute: number) => `bucket-ops-minute-v1:${uid}:${minute}`;
const MAX_TIME = 8_640_000_000_000_000;
const MAX_QUANTITY = 999_999_999_999_999_999n;
const QUANTITY_PATTERN = /^(0|[1-9][0-9]{0,17})$/;
const BUCKET_OPS_METERS = {
  classA: BUCKET_CLASS_A_OPS_METER,
  classB: BUCKET_CLASS_B_OPS_METER,
} as const;

type BucketOpsPolicyRow = {
  uid: string;
  since: number;
  closedThrough: number;
  retiredAt: number | null;
  lastEventAt?: number;
};
type BucketOpsCounts = { classA: number; classB: number };

function requireOpsValid(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unavailable bucket operations evidence");
}
function validTime(n: number) {
  return natural(n) && n <= MAX_TIME;
}
function validOpsCounts(counts: BucketOpsCounts) {
  return natural(counts.classA) && natural(counts.classB);
}

/** Frozen Edge Meters 1.0.0 classification: Class A = mutations + list; Class B = get + head. */
export function classifyBucketOperation(kind: BucketOperationKind): BucketOperationClass {
  return kind === "get" || kind === "head" ? "classB" : "classA";
}

function* loadOps(uid: string): Transaction<BucketOpsPolicyRow | null> {
  const row = yield* get<BucketOpsPolicyRow>(OPS_POLICY, uid);
  if (row === null) return null;
  requireOpsValid(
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

export function* bucketOperationsPolicy(uid: string): Transaction<BucketOperationsPolicy> {
  requireOpsValid(identifier(uid));
  const row = yield* loadOps(uid);
  requireOpsValid(row);
  return {
    resourceUid: uid,
    since: row.since,
    retiredAt: row.retiredAt,
  };
}

export function* startBucketOperations(uid: string, now: number): Transaction<void> {
  requireOpsValid(identifier(uid) && validTime(now) && !(yield* loadOps(uid)));
  yield* put(OPS_POLICY, uid, {
    uid,
    since: now,
    closedThrough: now,
    retiredAt: null,
  } satisfies BucketOpsPolicyRow);
}

export function* retireBucketOperations(uid: string, at: number): Transaction<void> {
  const policy = yield* loadOps(uid);
  if (!policy || policy.retiredAt !== null) return;
  requireOpsValid(validTime(at) && at >= policy.since && at >= policy.closedThrough);
  const bump = policy.lastEventAt === at && (at % MINUTE === 0 || at === policy.since);
  const retiredAt = bump ? at + 1 : at;
  requireOpsValid(validTime(retiredAt));
  yield* put(OPS_POLICY, uid, { ...policy, retiredAt } satisfies BucketOpsPolicyRow);
}

/** Record one Class A or Class B operation atomically inside the bucket operation transaction. */
export function* recordBucketOperation(
  uid: string,
  at: number,
  kind: BucketOperationKind,
): Transaction<void> {
  const policy = yield* loadOps(uid);
  if (!policy) return;
  requireOpsValid(
    validTime(at) && at >= policy.since && at >= policy.closedThrough && policy.retiredAt === null,
  );
  const minute = Math.floor(at / MINUTE);
  const bucket = opsMinuteBucket(uid, minute);
  const key = endKey(at);
  const prior = yield* get<BucketOpsCounts>(bucket, key);
  const counts: BucketOpsCounts = prior ? { ...prior } : { classA: 0, classB: 0 };
  requireOpsValid(validOpsCounts(counts));
  if (classifyBucketOperation(kind) === "classA") counts.classA++;
  else counts.classB++;
  requireOpsValid(validOpsCounts(counts));
  yield* put(bucket, key, counts);
  if (policy.lastEventAt === undefined || at > policy.lastEventAt) {
    yield* put(OPS_POLICY, uid, { ...policy, lastEventAt: at } satisfies BucketOpsPolicyRow);
  }
}

function* sumBucketOpsParts(
  uid: string,
  points: readonly number[],
  includeEnd: boolean,
): Transaction<{ totals: BucketOperationsUsage; parts: BucketOperationsPart[] }> {
  const from = points[0];
  const to = points.at(-1);
  requireOpsValid(from !== undefined && to !== undefined);
  const minute = Math.floor(from / MINUTE);
  const bucket = opsMinuteBucket(uid, minute);
  const buckets = Array.from({ length: points.length - 1 }, (_, i) => {
    const start = points[i];
    const end = points[i + 1];
    requireOpsValid(start !== undefined && end !== undefined);
    return {
      from: start,
      to: end,
      classA: 0n,
      classB: 0n,
    };
  });
  let partIndex = 0;
  let after: string | null = null;
  for (;;) {
    const page: { key: string; value: BucketOpsCounts }[] = yield* scan<BucketOpsCounts>(
      bucket,
      "",
      after,
      256,
    );
    for (const row of page) {
      const at = Number(row.key);
      requireOpsValid(validTime(at) && endKey(at) === row.key && validOpsCounts(row.value));
      if (at < from) continue;
      if (at > to || (!includeEnd && at === to)) break;
      while (partIndex < buckets.length - 1) {
        const current = buckets[partIndex];
        if (!current || at < current.to) break;
        partIndex++;
      }
      const target = buckets[partIndex];
      requireOpsValid(target !== undefined);
      target.classA += BigInt(row.value.classA);
      target.classB += BigInt(row.value.classB);
    }
    const last = page.at(-1);
    const lastAt = last ? Number(last.key) : -1;
    if (page.length < 256 || !last || lastAt > to || (!includeEnd && lastAt === to)) break;
    after = last.key;
  }
  let classA = 0n;
  let classB = 0n;
  const parts: BucketOperationsPart[] = buckets.map((part) => {
    classA += part.classA;
    classB += part.classB;
    return {
      from: part.from,
      to: part.to,
      classA: String(part.classA),
      classB: String(part.classB),
    };
  });
  requireOpsValid(classA <= MAX_QUANTITY && classB <= MAX_QUANTITY);
  return {
    totals: { classA: String(classA), classB: String(classB) },
    parts,
  };
}

export async function readBucketOperations(
  store: Store,
  organization: string,
  uid: string,
  from: number,
  to: number,
): Promise<BucketOperationsUsage> {
  if (
    !identifier(organization) ||
    !identifier(uid) ||
    !validTime(from) ||
    !validTime(to) ||
    from >= to ||
    Math.floor(from / MINUTE) !== Math.floor((to - 1) / MINUTE)
  )
    throw new TypeError("Invalid bucket operations meter range");
  return store.transact(organization, function* (): Transaction<BucketOperationsUsage> {
    const policy = yield* loadOps(uid);
    requireOpsValid(policy);
    const includeEnd = policy.retiredAt !== null && to === policy.retiredAt;
    const { totals } = yield* sumBucketOpsParts(uid, [from, to], includeEnd);
    return totals;
  });
}

export function closeBucketOperations(
  store: Store,
  organization: string,
  uid: string,
  minuteStart: number,
  cuts: readonly number[],
  now: () => number,
): Promise<BucketOperationsReading> {
  return store.transact(organization, () => {
    const observed = now();
    const boundaries = [...cuts];
    return (function* (): Transaction<BucketOperationsReading> {
      const end = minuteStart + MINUTE;
      requireOpsValid(
        identifier(organization) &&
          identifier(uid) &&
          validTime(minuteStart) &&
          minuteStart % MINUTE === 0 &&
          validTime(end) &&
          validTime(observed) &&
          boundaries.length <= 64,
      );
      const policy = yield* loadOps(uid);
      requireOpsValid(policy);
      const from = Math.max(policy.since, minuteStart);
      const to = Math.min(end, policy.retiredAt ?? end);
      requireOpsValid(from < to && observed >= to && observed >= policy.closedThrough);
      const points = [from, ...boundaries, to];
      let prior = -1;
      for (const at of points) {
        requireOpsValid(validTime(at) && at > prior && at <= to);
        prior = at;
      }
      const includeEnd = policy.retiredAt !== null && to === policy.retiredAt;
      const { totals, parts } = yield* sumBucketOpsParts(uid, points, includeEnd);
      if (to > policy.closedThrough) {
        yield* put(OPS_POLICY, uid, { ...policy, closedThrough: to } satisfies BucketOpsPolicyRow);
      }
      return {
        resourceUid: uid,
        from,
        to,
        meters: BUCKET_OPS_METERS,
        ...totals,
        parts,
      };
    })();
  });
}

export function verifyBucketOperations(
  reading: BucketOperationsReading,
  uid: string,
  from: number,
  to: number,
  cuts: readonly number[],
): void {
  requireOpsValid(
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
  let classA = 0n;
  let classB = 0n;
  const parts: BucketOperationsPart[] = [];
  for (const [index, part] of reading.parts.entries()) {
    const end = index < cuts.length ? cuts[index] : to;
    requireOpsValid(
      end !== undefined &&
        validTime(end) &&
        end > at &&
        end <= to &&
        part.from === at &&
        part.to === end &&
        QUANTITY_PATTERN.test(part.classA) &&
        QUANTITY_PATTERN.test(part.classB),
    );
    classA += BigInt(part.classA);
    classB += BigInt(part.classB);
    parts.push({ from: at, to: end, classA: part.classA, classB: part.classB });
    at = end;
  }
  requireOpsValid(classA <= MAX_QUANTITY && classB <= MAX_QUANTITY);
  const expected: BucketOperationsReading = {
    resourceUid: uid,
    from,
    to,
    meters: BUCKET_OPS_METERS,
    classA: String(classA),
    classB: String(classB),
    parts,
  };
  requireOpsValid(canonical(reading) === canonical(expected));
}
