// Shared by the native SQLite meter and remote settlement owners.
// Keep validation and allocation independent of the database driver.
const IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export function identifier(value: unknown): value is string {
  return typeof value === "string" && IDENTIFIER_RE.test(value);
}
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`)
      .join(",")}}`;
  }
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  )
    return JSON.stringify(value);
  throw new TypeError("Invalid canonical JSON value");
}

/**
 * Frozen Edge Meters 1.0.0 URL for SQLite rows read.
 *
 * This frozen meter counts scanned/read rows. The node:sqlite adapter cannot
 * observe that count. Its output-row diagnostic must never be projected as
 * this meter, including when the diagnostic value is zero.
 */
export const SQLITE_ROWS_READ_METER =
  "https://edge.forms.takoform.com/meters/sqlite-rows-read/1.0.0";
export const SQLITE_ROWS_WRITTEN_METER =
  "https://edge.forms.takoform.com/meters/sqlite-rows-written/1.0.0";
export const SQLITE_STORAGE_METER =
  "https://edge.forms.takoform.com/meters/sqlite-storage-byte-seconds/1.0.0";
export const SQLITE_METERS = [
  SQLITE_ROWS_READ_METER,
  SQLITE_ROWS_WRITTEN_METER,
  SQLITE_STORAGE_METER,
] as const;

export type SqliteMeterUrl = (typeof SQLITE_METERS)[number];
export type SqliteMeterOperationKind = "query" | "execute" | "transaction" | "migration";
export type SqliteRowsReadAvailability = "unavailable";
export type SqliteRowsWrittenAvailability = "unavailable";

// Default 256 MiB matches NativeSqliteDatabase's default max_page_count (65,536 * 4096).
export const DEFAULT_SQLITE_METER_MAX_BYTES = 256 * 1024 * 1024;
export const MINUTE = 60_000;
const MAX_TIME = 8_640_000_000_000_000;
export const MAX_QUANTITY = 999_999_999_999_999_999n;
export const MAX_CUTS = 64;
const QUANTITY_RE = /^(0|[1-9][0-9]{0,17})$/;
const BYTE_MS_RE = /^(0|[1-9][0-9]{0,20})$/;

export type SqliteMeterOptions = {
  maximumBytes?: number;
};

export type SqliteMeterPolicy = Readonly<{
  resourceUid: string;
  since: number;
  maximumBytes: number;
  currentBytes: number;
  closedThrough: number;
  retiredAt: number | null;
}>;

export type SqliteMeterEventPart = Readonly<{
  from: number;
  to: number;
  quantity: string;
}>;

export type SqliteMeterEventReading<M extends SqliteMeterUrl = SqliteMeterUrl> = Readonly<{
  resourceUid: string;
  meter: M;
  from: number;
  to: number;
  quantity: string;
  parts: readonly SqliteMeterEventPart[];
}>;

/** Neither counter carries a meter URL or represents billable row usage. */
export type SqliteRowDiagnostic = Omit<SqliteMeterEventReading, "meter">;
export type SqliteOutputRowsReading = SqliteRowDiagnostic;

export type SqliteStoragePart = Readonly<{
  from: number;
  to: number;
  byteMilliseconds: string;
  quantity: string;
}>;

export type SqliteStorageReading = Readonly<{
  resourceUid: string;
  meter: typeof SQLITE_STORAGE_METER;
  maximumBytes: number;
  from: number;
  to: number;
  byteMilliseconds: string;
  quantity: string;
  parts: readonly SqliteStoragePart[];
}>;

export type SqliteMinuteReading = Readonly<{
  resourceUid: string;
  from: number;
  to: number;
  /**
   * No rows-read UsageRecord is available from the node:sqlite adapter.
   */
  rowsReadAvailability: SqliteRowsReadAvailability;
  outputRows: SqliteOutputRowsReading;
  /** SQLite total_changes() is diagnostic only and is not a logical write count. */
  rowsWrittenAvailability: SqliteRowsWrittenAvailability;
  reportedChanges: SqliteRowDiagnostic;
  storage: SqliteStorageReading;
}>;

export type SqliteMeterUsageSlice = Readonly<{
  resourceUid: string;
  meter: SqliteMeterUrl;
  periodStart: string;
  periodEnd: string;
  quantity: string;
}>;

export type SqliteMeterOperationInput = {
  kind: SqliteMeterOperationKind;
  /** Returned output rows, never a scanned-rows billing count. */
  outputRows: number;
  /** Only output-row diagnostics are accepted; scanned-row evidence needs a new durable representation. */
  measurement?: "output-rows";
  /** Durable diagnostic retained for replay and write recovery. */
  rowsWritten: number;
  storageBytes?: number;
  eventId?: string;
};

export type Sample = { at: number; value: bigint };

export const unavailable = (message: string) =>
  Object.assign(new Error(message), { name: "backend_unavailable" });

export function requireValid(
  ok: unknown,
  message = "Unavailable SQLite meter evidence",
): asserts ok {
  if (!ok) throw unavailable(message);
}

export function natural(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function validTime(value: unknown): value is number {
  return natural(value) && value <= MAX_TIME;
}

export function checkSqliteMeterLimit(maximum: number): void {
  if (!natural(maximum) || maximum === 0) throw new RangeError("Invalid SQLite meter capacity");
}

// Retain exact byte-ms on every part. Round once (ceil(totalByteMs / 1000))
// and preserve nonzero active intervals. Refuse unrepresentable partitions.
export function allocateStorage(samples: readonly Sample[], maximum: number) {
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
  requireValid(quantity <= MAX_QUANTITY, "SQLite storage quantity exceeds 18 digits");
  const candidates = slices
    .filter((part) => part.area > part.amount * 1000n)
    .sort((a, b) => Number(b.area % 1000n) - Number(a.area % 1000n) || a.from - b.from);
  for (const part of candidates) {
    if (assigned >= quantity) break;
    part.amount++;
    assigned++;
  }
  if (assigned !== quantity) throw new RangeError("Unrepresentable SQLite storage partition");
  const parts: SqliteStoragePart[] = slices.map(({ from, to, area, amount }) => ({
    from,
    to,
    byteMilliseconds: String(area),
    quantity: String(amount),
  }));
  return { byteMilliseconds: String(total), quantity: String(quantity), parts };
}

/** Verify arithmetic and exact boundary cuts on a SQLite storage reading. */
export function verifySqliteStorageReading(
  reading: SqliteStorageReading,
  uid: string,
  maximumBytes: number,
  from: number,
  to: number,
  cuts: readonly number[],
): void {
  checkSqliteMeterLimit(maximumBytes);
  requireValid(
    identifier(uid) &&
      validTime(from) &&
      validTime(to) &&
      from < to &&
      Math.floor(from / MINUTE) === Math.floor((to - 1) / MINUTE) &&
      cuts.length <= MAX_CUTS &&
      Array.isArray(reading.parts) &&
      reading.parts.length === cuts.length + 1,
  );
  const points: Sample[] = [{ at: from, value: 0n }];
  let at = from;
  let sum = 0n;
  for (const [index, part] of reading.parts.entries()) {
    const end = index < cuts.length ? cuts[index] : to;
    requireValid(
      end !== undefined &&
        validTime(end) &&
        end > at &&
        end <= to &&
        part.from === at &&
        part.to === end &&
        typeof part.byteMilliseconds === "string" &&
        BYTE_MS_RE.test(part.byteMilliseconds),
    );
    sum += BigInt(part.byteMilliseconds);
    at = end;
    points.push({ at, value: sum });
  }
  const expected: SqliteStorageReading = {
    resourceUid: uid,
    meter: SQLITE_STORAGE_METER,
    maximumBytes,
    from,
    to,
    ...allocateStorage(points, maximumBytes),
  };
  requireValid(canonicalJson(reading) === canonicalJson(expected));
}

/** Only the storage integral is a qualified quantity. Preserve every
 * boundary, including a measured zero. A missing row count is never zero. */
export function toSqliteMeterUsageRecords(
  reading: SqliteMinuteReading,
): readonly SqliteMeterUsageSlice[] {
  requireValid(
    reading.rowsWrittenAvailability === "unavailable" &&
      reading.rowsReadAvailability === "unavailable" &&
      !("rowsWritten" in reading) &&
      !("rowsRead" in reading) &&
      reading.storage &&
      Array.isArray(reading.storage.parts),
    "SQLite row counts are diagnostic only",
  );
  const { storage, resourceUid, from, to } = reading;
  const cuts = storage.parts.slice(0, -1).map((part) => part.to);
  verifySqliteStorageReading(storage, resourceUid, storage.maximumBytes, from, to, cuts);
  for (const diagnostic of [reading.outputRows, reading.reportedChanges]) {
    requireValid(
      diagnostic &&
        !("meter" in diagnostic) &&
        diagnostic.resourceUid === resourceUid &&
        diagnostic.from === from &&
        diagnostic.to === to &&
        Array.isArray(diagnostic.parts) &&
        diagnostic.parts.length === storage.parts.length &&
        typeof diagnostic.quantity === "string" &&
        QUANTITY_RE.test(diagnostic.quantity),
    );
    let total = 0n;
    for (const [index, part] of diagnostic.parts.entries()) {
      const slice = storage.parts[index];
      requireValid(
        slice &&
          part.from === slice.from &&
          part.to === slice.to &&
          typeof part.quantity === "string" &&
          QUANTITY_RE.test(part.quantity),
      );
      total += BigInt(part.quantity);
    }
    requireValid(String(total) === diagnostic.quantity);
  }
  return storage.parts.map((part) => ({
    resourceUid,
    meter: SQLITE_STORAGE_METER,
    periodStart: new Date(part.from).toISOString(),
    periodEnd: new Date(part.to).toISOString(),
    quantity: part.quantity,
  }));
}
