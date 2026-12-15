import { canonical, identifier } from "../core/json.ts";
import { get, put, type Store, scan, type Transaction } from "../storage/transaction.ts";

export const KV_READS_METER = "https://edge.forms.takoform.com/meters/kv-reads/1.0.0";
export const KV_WRITES_METER = "https://edge.forms.takoform.com/meters/kv-writes/1.0.0";
export const KV_DELETES_METER = "https://edge.forms.takoform.com/meters/kv-deletes/1.0.0";
export const KV_LISTS_METER = "https://edge.forms.takoform.com/meters/kv-lists/1.0.0";
export const KV_STORAGE_METER =
  "https://edge.forms.takoform.com/meters/kv-storage-byte-seconds/1.0.0";

export type KvStoragePolicy = {
  resourceUid: string;
  since: number;
  maximumBytes: number;
  retiredAt: number | null;
};

export type KvStoragePart = {
  from: number;
  to: number;
  byteMilliseconds: string;
  quantity: string;
};

export type KvStorageReading = KvStoragePart & {
  resourceUid: string;
  meter: typeof KV_STORAGE_METER;
  maximumBytes: number;
  parts: KvStoragePart[];
};

export type KvOperationKind = "read" | "write" | "delete" | "list";

export type KvOperationsPolicy = {
  resourceUid: string;
  since: number;
  retiredAt: number | null;
};

export type KvOperationsUsage = {
  reads: string;
  writes: string;
  deletes: string;
  lists: string;
};

export type KvOperationsPart = KvOperationsUsage & {
  from: number;
  to: number;
};

export type KvOperationsReading = KvOperationsUsage & {
  resourceUid: string;
  from: number;
  to: number;
  meters: {
    reads: typeof KV_READS_METER;
    writes: typeof KV_WRITES_METER;
    deletes: typeof KV_DELETES_METER;
    lists: typeof KV_LISTS_METER;
  };
  parts: KvOperationsPart[];
};

const STORAGE_POLICY = "kv-storage-policy-v1";
const STORAGE_POSITION = "kv-storage-position-v1";
const storageHistory = (uid: string) => `kv-storage-spans-v1:${uid}`;
const OPS_POLICY = "kv-ops-policy-v1";
const opsMinuteBucket = (uid: string, minute: number) => `kv-ops-minute-v1:${uid}:${minute}`;
const padTime = (at: number) => String(at).padStart(16, "0");
const MINUTE = 60_000;
const MAX_TIME = 8_640_000_000_000_000;
const MAX_QUANTITY = 999_999_999_999_999_999n;
const QUANTITY_PATTERN = /^(0|[1-9][0-9]{0,17})$/;
const AREA_PATTERN = /^(0|[1-9][0-9]{0,20})$/;

type StoragePolicyRow = { uid: string; since: number; maximumBytes: number };
type Span = { from: number; bytes: number; integral: string };
type StoragePositionRow = Span & {
  lastAt: number;
  closedThrough: number;
  retiredAt: number | null;
};
type OpsPolicyRow = {
  uid: string;
  since: number;
  closedThrough: number;
  retiredAt: number | null;
  lastEventAt?: number;
};
type OpsCounts = { reads: number; writes: number; deletes: number; lists: number };

function requireStorageValid(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unavailable KV storage evidence");
}
function requireOpsValid(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unavailable KV operations evidence");
}
function natural(n: number) {
  return Number.isSafeInteger(n) && n >= 0;
}
function validTime(n: number) {
  return natural(n) && n <= MAX_TIME;
}
function validSize(n: number, maximum: number) {
  return natural(n) && n <= maximum;
}
export function checkKvStorageLimit(maximum: number) {
  if (!natural(maximum) || maximum === 0) throw new RangeError("Invalid KV storage capacity");
}
function integralAt(span: Span, at: number) {
  return BigInt(span.integral) + BigInt(span.bytes) * BigInt(at - span.from);
}
function validSpan(policy: StoragePolicyRow, span: Span) {
  requireStorageValid(
    validTime(span.from) &&
      span.from >= policy.since &&
      validSize(span.bytes, policy.maximumBytes) &&
      typeof span.integral === "string" &&
      /^(0|[1-9][0-9]{0,31})$/.test(span.integral) &&
      BigInt(span.integral) <= BigInt(span.from - policy.since) * BigInt(policy.maximumBytes),
  );
}

function* loadStorage(uid: string) {
  const policy = yield* get<StoragePolicyRow>(STORAGE_POLICY, uid);
  const position = yield* get<StoragePositionRow>(STORAGE_POSITION, uid);
  if (policy === null && position === null) return null;
  requireStorageValid(policy?.uid === uid && position && validTime(policy.since));
  checkKvStorageLimit(policy.maximumBytes);
  validSpan(policy, position);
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

export function* kvStoragePolicy(uid: string): Transaction<KvStoragePolicy> {
  requireStorageValid(identifier(uid));
  const meter = yield* loadStorage(uid);
  requireStorageValid(meter);
  return {
    resourceUid: uid,
    since: meter.policy.since,
    maximumBytes: meter.policy.maximumBytes,
    retiredAt: meter.position.retiredAt,
  };
}

export function* startKvStorage(uid: string, now: number, maximumBytes: number): Transaction<void> {
  checkKvStorageLimit(maximumBytes);
  requireStorageValid(identifier(uid) && validTime(now) && !(yield* loadStorage(uid)));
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

/** Run in the same Store transaction as KV mutation, expiry sweep, or namespace deletion fence. */
export function* changeKvStorage(
  uid: string,
  at: number,
  change: { previous: number; next: number } | { retire: true },
): Transaction<void> {
  const meter = yield* loadStorage(uid);
  if (!meter) return;
  const { policy, position } = meter;
  const retiring = "retire" in change;
  if (retiring && position.retiredAt !== null) return;
  requireStorageValid(
    validTime(at) &&
      at >= position.lastAt &&
      at >= position.closedThrough &&
      position.retiredAt === null,
  );
  let next = 0;
  if (!retiring) {
    requireStorageValid(
      validSize(change.previous, position.bytes) && validSize(change.next, policy.maximumBytes),
    );
    next = position.bytes - change.previous + change.next;
    requireStorageValid(validSize(next, policy.maximumBytes));
  }
  if (retiring || position.bytes !== next) {
    if (at > position.from) {
      const { from, bytes, integral } = position;
      const key = padTime(at);
      requireStorageValid((yield* get(storageHistory(uid), key)) === null);
      yield* put(storageHistory(uid), key, { from, bytes, integral } satisfies Span);
      position.integral = String(integralAt(position, at));
      position.from = at;
    }
    position.bytes = next;
    if (retiring) position.retiredAt = at;
  }
  position.lastAt = at;
  yield* put(STORAGE_POSITION, uid, position);
}

function* storageValueAt(
  policy: StoragePolicyRow,
  position: StoragePositionRow,
  at: number,
): Transaction<bigint> {
  if (at >= position.from) return integralAt(position, at);
  const [row] = yield* scan<Span>(storageHistory(policy.uid), "", padTime(at), 1);
  requireStorageValid(row);
  const until = Number(row.key);
  validSpan(policy, row.value);
  requireStorageValid(
    validTime(until) &&
      padTime(until) === row.key &&
      row.value.from <= at &&
      at < until &&
      until <= position.from &&
      integralAt(row.value, until) <= BigInt(position.integral),
  );
  return integralAt(row.value, at);
}

type Sample = { at: number; value: bigint };

function allocateStorage(samples: readonly Sample[], maximum: number) {
  let prior: Sample | undefined;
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
  requireStorageValid(quantity <= MAX_QUANTITY);
  const candidates = slices
    .filter((part) => part.area > part.amount * 1000n)
    .sort((a, b) => Number(b.area % 1000n) - Number(a.area % 1000n) || a.from - b.from);
  for (const part of candidates) {
    if (assigned >= quantity) break;
    part.amount++;
    assigned++;
  }
  if (assigned !== quantity) throw new RangeError("Unrepresentable KV storage partition");
  const parts = slices.map(({ from, to, area, amount }) => ({
    from,
    to,
    byteMilliseconds: String(area),
    quantity: String(amount),
  }));
  return { byteMilliseconds: String(total), quantity: String(quantity), parts };
}

export function verifyKvStorage(
  reading: KvStorageReading,
  uid: string,
  maximumBytes: number,
  from: number,
  to: number,
  cuts: readonly number[],
): void {
  checkKvStorageLimit(maximumBytes);
  requireStorageValid(
    identifier(uid) &&
      validTime(from) &&
      validTime(to) &&
      from < to &&
      Math.floor(from / MINUTE) === Math.floor((to - 1) / MINUTE) &&
      cuts.length <= 64 &&
      Array.isArray(reading.parts) &&
      reading.parts.length === cuts.length + 1,
  );
  const points: Sample[] = [{ at: from, value: 0n }];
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
        AREA_PATTERN.test(part.byteMilliseconds),
    );
    sum += BigInt(part.byteMilliseconds);
    at = end;
    points.push({ at, value: sum });
  }
  const expected: KvStorageReading = {
    resourceUid: uid,
    meter: KV_STORAGE_METER,
    maximumBytes,
    from,
    to,
    ...allocateStorage(points, maximumBytes),
  };
  requireStorageValid(canonical(reading) === canonical(expected));
}

export function closeKvStorage(
  store: Store,
  organization: string,
  uid: string,
  minuteStart: number,
  cuts: readonly number[],
  now: () => number,
): Promise<KvStorageReading> {
  return store.transact(organization, () => {
    const observed = now();
    const boundaries = [...cuts];
    return (function* (): Transaction<KvStorageReading> {
      const end = minuteStart + MINUTE;
      requireStorageValid(
        identifier(organization) &&
          identifier(uid) &&
          validTime(minuteStart) &&
          minuteStart % MINUTE === 0 &&
          validTime(end) &&
          validTime(observed) &&
          boundaries.length <= 64,
      );
      const meter = yield* loadStorage(uid);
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
      const samples: Sample[] = [];
      let prior = -1;
      for (const at of [from, ...boundaries, to]) {
        requireStorageValid(validTime(at) && at > prior && at <= to);
        samples.push({ at, value: yield* storageValueAt(policy, position, at) });
        prior = at;
      }
      const reading = {
        resourceUid: uid,
        meter: KV_STORAGE_METER,
        maximumBytes: policy.maximumBytes,
        from,
        to,
        ...allocateStorage(samples, policy.maximumBytes),
      } satisfies KvStorageReading;
      if (to > position.closedThrough) {
        position.closedThrough = to;
        yield* put(STORAGE_POSITION, uid, position);
      }
      return reading;
    })();
  });
}

// --- KV Operations Meters (kv-reads, kv-writes, kv-deletes, kv-lists) ---

const KV_OPS_METERS = {
  reads: KV_READS_METER,
  writes: KV_WRITES_METER,
  deletes: KV_DELETES_METER,
  lists: KV_LISTS_METER,
} as const;

function validOpsCounts(row: OpsCounts): boolean {
  return natural(row.reads) && natural(row.writes) && natural(row.deletes) && natural(row.lists);
}

function* loadOps(uid: string): Transaction<OpsPolicyRow | null> {
  const row = yield* get<OpsPolicyRow>(OPS_POLICY, uid);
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

export function* kvOperationsPolicy(uid: string): Transaction<KvOperationsPolicy> {
  requireOpsValid(identifier(uid));
  const row = yield* loadOps(uid);
  requireOpsValid(row);
  return {
    resourceUid: uid,
    since: row.since,
    retiredAt: row.retiredAt,
  };
}

export function* startKvOperations(uid: string, now: number): Transaction<void> {
  requireOpsValid(identifier(uid) && validTime(now) && !(yield* loadOps(uid)));
  yield* put(OPS_POLICY, uid, {
    uid,
    since: now,
    closedThrough: now,
    retiredAt: null,
  } satisfies OpsPolicyRow);
}

export function* retireKvOperations(uid: string, at: number): Transaction<void> {
  const policy = yield* loadOps(uid);
  if (!policy || policy.retiredAt !== null) return;
  requireOpsValid(validTime(at) && at >= policy.since && at >= policy.closedThrough);
  const bump = policy.lastEventAt === at && (at % MINUTE === 0 || at === policy.since);
  const retiredAt = bump ? at + 1 : at;
  requireOpsValid(validTime(retiredAt));
  yield* put(OPS_POLICY, uid, { ...policy, retiredAt } satisfies OpsPolicyRow);
}

export function* recordKvOperation(
  uid: string,
  at: number,
  kind: KvOperationKind,
): Transaction<void> {
  const policy = yield* loadOps(uid);
  if (!policy) return;
  requireOpsValid(
    validTime(at) && at >= policy.since && at >= policy.closedThrough && policy.retiredAt === null,
  );
  const minute = Math.floor(at / MINUTE);
  const bucket = opsMinuteBucket(uid, minute);
  const key = padTime(at);
  const prior = yield* get<OpsCounts>(bucket, key);
  const counts: OpsCounts = prior ? { ...prior } : { reads: 0, writes: 0, deletes: 0, lists: 0 };
  requireOpsValid(validOpsCounts(counts));
  if (kind === "read") counts.reads++;
  else if (kind === "write") counts.writes++;
  else if (kind === "delete") counts.deletes++;
  else counts.lists++;
  requireOpsValid(validOpsCounts(counts));
  yield* put(bucket, key, counts);
  if (policy.lastEventAt === undefined || at > policy.lastEventAt) {
    yield* put(OPS_POLICY, uid, { ...policy, lastEventAt: at } satisfies OpsPolicyRow);
  }
}

function* sumKvOpsParts(
  uid: string,
  points: readonly number[],
  includeEnd: boolean,
): Transaction<{ totals: KvOperationsUsage; parts: KvOperationsPart[] }> {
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
      reads: 0n,
      writes: 0n,
      deletes: 0n,
      lists: 0n,
    };
  });
  let partIndex = 0;
  let after: string | null = null;
  for (;;) {
    const page: { key: string; value: OpsCounts }[] = yield* scan<OpsCounts>(
      bucket,
      "",
      after,
      256,
    );
    for (const row of page) {
      const at = Number(row.key);
      requireOpsValid(validTime(at) && padTime(at) === row.key && validOpsCounts(row.value));
      if (at < from) continue;
      if (at > to || (!includeEnd && at === to)) break;
      while (partIndex < buckets.length - 1) {
        const current = buckets[partIndex];
        if (!current || at < current.to) break;
        partIndex++;
      }
      const target = buckets[partIndex];
      requireOpsValid(target !== undefined);
      target.reads += BigInt(row.value.reads);
      target.writes += BigInt(row.value.writes);
      target.deletes += BigInt(row.value.deletes);
      target.lists += BigInt(row.value.lists);
    }
    const last = page.at(-1);
    const lastAt = last ? Number(last.key) : -1;
    if (page.length < 256 || !last || lastAt > to || (!includeEnd && lastAt === to)) break;
    after = last.key;
  }
  let reads = 0n;
  let writes = 0n;
  let deletes = 0n;
  let lists = 0n;
  const parts: KvOperationsPart[] = buckets.map((part) => {
    reads += part.reads;
    writes += part.writes;
    deletes += part.deletes;
    lists += part.lists;
    return {
      from: part.from,
      to: part.to,
      reads: String(part.reads),
      writes: String(part.writes),
      deletes: String(part.deletes),
      lists: String(part.lists),
    };
  });
  requireOpsValid(
    reads <= MAX_QUANTITY &&
      writes <= MAX_QUANTITY &&
      deletes <= MAX_QUANTITY &&
      lists <= MAX_QUANTITY,
  );
  return {
    totals: {
      reads: String(reads),
      writes: String(writes),
      deletes: String(deletes),
      lists: String(lists),
    },
    parts,
  };
}

export async function readKvOperations(
  store: Store,
  organization: string,
  uid: string,
  from: number,
  to: number,
): Promise<KvOperationsUsage> {
  if (
    !identifier(organization) ||
    !identifier(uid) ||
    !validTime(from) ||
    !validTime(to) ||
    from >= to ||
    Math.floor(from / MINUTE) !== Math.floor((to - 1) / MINUTE)
  )
    throw new TypeError("Invalid KV operations meter range");
  return store.transact(organization, function* (): Transaction<KvOperationsUsage> {
    const policy = yield* loadOps(uid);
    requireOpsValid(policy);
    const includeEnd = policy.retiredAt !== null && to === policy.retiredAt;
    const { totals } = yield* sumKvOpsParts(uid, [from, to], includeEnd);
    return totals;
  });
}

export function closeKvOperations(
  store: Store,
  organization: string,
  uid: string,
  minuteStart: number,
  cuts: readonly number[],
  now: () => number,
): Promise<KvOperationsReading> {
  return store.transact(organization, () => {
    const observed = now();
    const boundaries = [...cuts];
    return (function* (): Transaction<KvOperationsReading> {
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
      const { totals, parts } = yield* sumKvOpsParts(uid, points, includeEnd);
      if (to > policy.closedThrough) {
        yield* put(OPS_POLICY, uid, { ...policy, closedThrough: to } satisfies OpsPolicyRow);
      }
      return {
        resourceUid: uid,
        from,
        to,
        meters: KV_OPS_METERS,
        ...totals,
        parts,
      };
    })();
  });
}

export function verifyKvOperations(
  reading: KvOperationsReading,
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
  let reads = 0n;
  let writes = 0n;
  let deletes = 0n;
  let lists = 0n;
  const parts: KvOperationsPart[] = [];
  for (const [index, part] of reading.parts.entries()) {
    const end = index < cuts.length ? cuts[index] : to;
    requireOpsValid(
      end !== undefined &&
        validTime(end) &&
        end > at &&
        end <= to &&
        part.from === at &&
        part.to === end &&
        QUANTITY_PATTERN.test(part.reads) &&
        QUANTITY_PATTERN.test(part.writes) &&
        QUANTITY_PATTERN.test(part.deletes) &&
        QUANTITY_PATTERN.test(part.lists),
    );
    reads += BigInt(part.reads);
    writes += BigInt(part.writes);
    deletes += BigInt(part.deletes);
    lists += BigInt(part.lists);
    parts.push({
      from: at,
      to: end,
      reads: part.reads,
      writes: part.writes,
      deletes: part.deletes,
      lists: part.lists,
    });
    at = end;
  }
  requireOpsValid(
    reads <= MAX_QUANTITY &&
      writes <= MAX_QUANTITY &&
      deletes <= MAX_QUANTITY &&
      lists <= MAX_QUANTITY,
  );
  const expected: KvOperationsReading = {
    resourceUid: uid,
    from,
    to,
    meters: KV_OPS_METERS,
    reads: String(reads),
    writes: String(writes),
    deletes: String(deletes),
    lists: String(lists),
    parts,
  };
  requireOpsValid(canonical(reading) === canonical(expected));
}
