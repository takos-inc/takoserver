import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

const IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
function identifier(value: unknown): value is string {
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
const MINUTE = 60_000;
const MAX_TIME = 8_640_000_000_000_000;
const MAX_QUANTITY = 999_999_999_999_999_999n;
const MAX_CUTS = 64;
const QUANTITY_RE = /^(0|[1-9][0-9]{0,17})$/;
const INTEGRAL_RE = /^(0|[1-9][0-9]{0,31})$/;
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

type PolicyRow = {
  uid: string;
  since: number;
  maximum_bytes: number;
  from_at: number;
  bytes: number;
  integral: string;
  last_at: number;
  closed_through: number;
  retired_at: number | null;
};

type SpanRow = {
  end_at: number;
  from_at: number;
  bytes: number;
  integral: string;
};

type EventRow = {
  id: string;
  occurred_at: number;
  rows_read: number;
  rows_written: number;
  kind: string;
  storage_bytes: number | null;
};

type Sample = { at: number; value: bigint };

const unavailable = (message: string) =>
  Object.assign(new Error(message), { name: "backend_unavailable" });

function requireValid(ok: unknown, message = "Unavailable SQLite meter evidence"): asserts ok {
  if (!ok) throw unavailable(message);
}

function natural(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validTime(value: unknown): value is number {
  return natural(value) && value <= MAX_TIME;
}

function validSize(value: unknown, maximum: number): value is number {
  return natural(value) && value <= maximum;
}

export function checkSqliteMeterLimit(maximum: number): void {
  if (!natural(maximum) || maximum === 0) throw new RangeError("Invalid SQLite meter capacity");
}

function integralAt(
  span: { from_at: number; bytes: number; integral: string },
  at: number,
): bigint {
  return BigInt(span.integral) + BigInt(span.bytes) * BigInt(at - span.from_at);
}

function validSpan(
  policy: { since: number; maximum_bytes: number },
  span: { from_at: number; bytes: number; integral: string },
): void {
  requireValid(
    validTime(span.from_at) &&
      span.from_at >= policy.since &&
      validSize(span.bytes, policy.maximum_bytes) &&
      typeof span.integral === "string" &&
      INTEGRAL_RE.test(span.integral) &&
      BigInt(span.integral) <= BigInt(span.from_at - policy.since) * BigInt(policy.maximum_bytes),
  );
}

function validPolicyRow(uid: string, row: PolicyRow): void {
  requireValid(
    row.uid === uid && validTime(row.since) && natural(row.maximum_bytes) && row.maximum_bytes > 0,
    "Corrupt SQLite meter policy",
  );
  validSpan(row, row);
  requireValid(
    validTime(row.closed_through) &&
      row.closed_through >= row.since &&
      validTime(row.last_at) &&
      row.last_at >= row.from_at &&
      (row.retired_at === null ||
        (validTime(row.retired_at) &&
          row.retired_at === row.last_at &&
          row.retired_at === row.from_at &&
          row.closed_through <= row.retired_at &&
          row.bytes === 0)),
  );
}

// Retain exact byte-ms on every part. Round once (ceil(totalByteMs / 1000))
// and preserve nonzero active intervals. Refuse unrepresentable partitions.
function allocateStorage(samples: readonly Sample[], maximum: number) {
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

/** Durable, idempotent minute-window meter store for Edge SQLite 1.0.0 meters. */
export class SqliteMeterStore {
  readonly #db: DatabaseSync;
  readonly #ownsDb: boolean;

  constructor(db: DatabaseSync, options?: { ownsDb?: boolean }) {
    this.#db = db;
    this.#ownsDb = options?.ownsDb ?? false;
    this.#tx(() => {
      this.#db.exec(
        "CREATE TABLE IF NOT EXISTS meter_policy(" +
          "uid TEXT PRIMARY KEY," +
          "since INTEGER NOT NULL," +
          "maximum_bytes INTEGER NOT NULL," +
          "from_at INTEGER NOT NULL," +
          "bytes INTEGER NOT NULL," +
          "integral TEXT NOT NULL," +
          "last_at INTEGER NOT NULL," +
          "closed_through INTEGER NOT NULL," +
          "retired_at INTEGER" +
          ");" +
          "CREATE TABLE IF NOT EXISTS meter_storage_spans(" +
          "uid TEXT NOT NULL," +
          "end_at INTEGER NOT NULL," +
          "from_at INTEGER NOT NULL," +
          "bytes INTEGER NOT NULL," +
          "integral TEXT NOT NULL," +
          "PRIMARY KEY(uid, end_at)" +
          ");" +
          "CREATE TABLE IF NOT EXISTS meter_events(" +
          "uid TEXT NOT NULL," +
          "id TEXT NOT NULL," +
          "occurred_at INTEGER NOT NULL," +
          "minute_start INTEGER NOT NULL," +
          "rows_read INTEGER NOT NULL," +
          "rows_written INTEGER NOT NULL," +
          "kind TEXT NOT NULL," +
          "storage_bytes INTEGER," +
          "PRIMARY KEY(uid, id)" +
          ");" +
          "CREATE INDEX IF NOT EXISTS meter_events_window " +
          "ON meter_events(uid, minute_start, occurred_at)",
      );
      const eventColumns = new Set(
        (this.#db.prepare("PRAGMA table_info(meter_events)").all() as { name: string }[]).map(
          (col) => col.name,
        ),
      );
      if (!eventColumns.has("storage_bytes")) {
        this.#db.exec("ALTER TABLE meter_events ADD COLUMN storage_bytes INTEGER");
      }
    });
  }

  static open(filePath: string): SqliteMeterStore {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(filePath);
    try {
      db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=0");
      return new SqliteMeterStore(db, { ownsDb: true });
    } catch (error) {
      db.close();
      throw error;
    }
  }

  static memory(): SqliteMeterStore {
    const db = new DatabaseSync(":memory:");
    try {
      return new SqliteMeterStore(db, { ownsDb: true });
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close(): void {
    if (this.#ownsDb && this.#db.isOpen) this.#db.close();
  }

  #tx<T>(fn: () => T): T {
    if (this.#db.isTransaction) return fn();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.#db.exec("COMMIT");
      return value;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #load(uid: string): PolicyRow | null {
    const row = this.#db.prepare("SELECT * FROM meter_policy WHERE uid = ?").get(uid) as
      | PolicyRow
      | undefined;
    if (!row) return null;
    validPolicyRow(uid, row);
    return row;
  }

  #savePolicy(row: PolicyRow): void {
    this.#db
      .prepare(
        "UPDATE meter_policy SET from_at = ?, bytes = ?, integral = ?, last_at = ?, closed_through = ?, retired_at = ? WHERE uid = ?",
      )
      .run(
        row.from_at,
        row.bytes,
        row.integral,
        row.last_at,
        row.closed_through,
        row.retired_at,
        row.uid,
      );
  }

  #applyStorageTransition(row: PolicyRow, at: number, nextBytes: number, retiring: boolean): void {
    requireValid(
      validTime(at) &&
        at >= row.last_at &&
        at >= row.closed_through &&
        row.retired_at === null &&
        validSize(nextBytes, row.maximum_bytes),
      "SQLite meter interval is closed or storage limit exceeded",
    );
    if (retiring || row.bytes !== nextBytes) {
      if (at > row.from_at) {
        const existing = this.#db
          .prepare("SELECT 1 FROM meter_storage_spans WHERE uid = ? AND end_at = ?")
          .get(row.uid, at);
        requireValid(existing === undefined, "Duplicate SQLite storage span boundary");
        this.#db
          .prepare(
            "INSERT INTO meter_storage_spans(uid, end_at, from_at, bytes, integral) VALUES(?, ?, ?, ?, ?)",
          )
          .run(row.uid, at, row.from_at, row.bytes, row.integral);
        row.integral = String(integralAt(row, at));
        row.from_at = at;
      }
      row.bytes = nextBytes;
      if (retiring) row.retired_at = at;
    }
    row.last_at = at;
    this.#savePolicy(row);
  }

  #valueAt(policy: PolicyRow, at: number): bigint {
    if (at >= policy.from_at) return integralAt(policy, at);
    const row = this.#db
      .prepare(
        "SELECT end_at, from_at, bytes, integral FROM meter_storage_spans " +
          "WHERE uid = ? AND end_at > ? ORDER BY end_at ASC LIMIT 1",
      )
      .get(policy.uid, at) as SpanRow | undefined;
    requireValid(row, "Missing SQLite storage history span");
    validSpan(policy, row);
    requireValid(
      validTime(row.end_at) &&
        row.from_at <= at &&
        at < row.end_at &&
        row.end_at <= policy.from_at &&
        integralAt(row, row.end_at) <= BigInt(policy.integral),
      "Corrupt SQLite storage history span",
    );
    return integralAt(row, at);
  }

  hasPolicy(uid: string): boolean {
    if (!identifier(uid)) return false;
    return this.#load(uid) !== null;
  }

  policy(uid: string): SqliteMeterPolicy {
    requireValid(identifier(uid), "Invalid SQLite meter UID");
    const row = this.#load(uid);
    requireValid(row, "SQLite database is not metered");
    return {
      resourceUid: row.uid,
      since: row.since,
      maximumBytes: row.maximum_bytes,
      currentBytes: row.bytes,
      closedThrough: row.closed_through,
      retiredAt: row.retired_at,
    };
  }

  start(
    uid: string,
    now: number,
    initialBytes: number,
    maximumBytes = DEFAULT_SQLITE_METER_MAX_BYTES,
  ): void {
    checkSqliteMeterLimit(maximumBytes);
    requireValid(
      identifier(uid) && validTime(now) && validSize(initialBytes, maximumBytes),
      "Invalid SQLite meter initialization",
    );
    this.#tx(() => {
      requireValid(this.#load(uid) === null, "SQLite meter already initialized");
      const existingSpan = this.#db
        .prepare("SELECT 1 FROM meter_storage_spans WHERE uid = ? LIMIT 1")
        .get(uid);
      const existingEvent = this.#db
        .prepare("SELECT 1 FROM meter_events WHERE uid = ? LIMIT 1")
        .get(uid);
      requireValid(
        existingSpan === undefined && existingEvent === undefined,
        "Stale SQLite meter history",
      );
      this.#db
        .prepare(
          "INSERT INTO meter_policy(" +
            "uid, since, maximum_bytes, from_at, bytes, integral, last_at, closed_through, retired_at" +
            ") VALUES(?, ?, ?, ?, ?, '0', ?, ?, NULL)",
        )
        .run(uid, now, maximumBytes, now, initialBytes, now, now);
    });
  }

  /** Pre-flight fail-closed check run BEFORE committing an SQLite operation. */
  assertOpen(uid: string, at: number, projectedStorageBytes?: number): void {
    if (!identifier(uid)) throw unavailable("Invalid SQLite meter UID");
    const row = this.#load(uid);
    if (!row) return; // Legacy unmetered UID.
    requireValid(
      validTime(at) && at >= row.last_at && at >= row.closed_through && row.retired_at === null,
      "SQLite meter interval is closed or database is retired",
    );
    if (projectedStorageBytes !== undefined) {
      requireValid(
        validSize(projectedStorageBytes, row.maximum_bytes),
        "SQLite database exceeds metered storage limit",
      );
    }
  }

  /** Record a committed SQLite operation (or successful read-only query). */
  recordOperation(uid: string, at: number, input: SqliteMeterOperationInput): void {
    requireValid(identifier(uid) && validTime(at), "Invalid SQLite meter record arguments");
    requireValid(
      input.measurement === undefined || input.measurement === "output-rows",
      "Unsupported SQLite row measurement",
    );
    requireValid(
      natural(input.outputRows) && natural(input.rowsWritten),
      "Invalid SQLite row counters",
    );
    requireValid(
      ["query", "execute", "transaction", "migration"].includes(input.kind),
      "Invalid SQLite operation kind",
    );
    if (input.kind === "query") {
      requireValid(input.rowsWritten === 0, "Read-only query cannot charge rows written");
    }
    if (input.eventId !== undefined) {
      requireValid(
        typeof input.eventId === "string" &&
          input.eventId.length > 0 &&
          input.eventId.length <= 256,
        "Invalid SQLite meter event ID",
      );
    }

    this.#tx(() => {
      const row = this.#load(uid);
      if (!row) return; // Legacy unmetered UID.

      if (input.storageBytes !== undefined) {
        requireValid(
          validSize(input.storageBytes, row.maximum_bytes),
          "SQLite database exceeds metered storage limit",
        );
      }
      const recordedStorageBytes = input.storageBytes ?? null;

      if (input.eventId !== undefined) {
        const existing = this.#db
          .prepare(
            "SELECT id, occurred_at, rows_read, rows_written, kind, storage_bytes FROM meter_events WHERE uid = ? AND id = ?",
          )
          .get(uid, input.eventId) as EventRow | undefined;
        if (existing) {
          requireValid(
            existing.occurred_at === at &&
              existing.rows_read === input.outputRows &&
              existing.rows_written === input.rowsWritten &&
              existing.kind === input.kind &&
              (existing.storage_bytes ?? null) === recordedStorageBytes,
            "Conflicting SQLite meter event replay",
          );
          return;
        }
      }

      requireValid(
        at >= row.last_at && at >= row.closed_through && row.retired_at === null,
        "SQLite meter interval is closed or database is retired",
      );

      const nextBytes = input.storageBytes ?? row.bytes;
      this.#applyStorageTransition(row, at, nextBytes, false);

      if (input.outputRows > 0 || input.rowsWritten > 0 || input.eventId !== undefined) {
        const eventId = input.eventId ?? randomUUID();
        const minuteStart = Math.floor(at / MINUTE) * MINUTE;
        this.#db
          .prepare(
            "INSERT INTO meter_events(uid, id, occurred_at, minute_start, rows_read, rows_written, kind, storage_bytes) " +
              "VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .run(
            uid,
            eventId,
            at,
            minuteStart,
            input.outputRows,
            input.rowsWritten,
            input.kind,
            recordedStorageBytes,
          );
      }
    });
  }

  /** Record a direct storage size transition (e.g. post-recovery restore). */
  updateStorage(uid: string, at: number, storageBytes: number): void {
    requireValid(identifier(uid) && validTime(at), "Invalid SQLite storage update");
    this.#tx(() => {
      const row = this.#load(uid);
      if (!row) return;
      this.#applyStorageTransition(row, at, storageBytes, false);
    });
  }

  /** Mark a database retired at its deletion cutoff; storage drops to 0 and future events stop. */
  retire(uid: string, at: number): void {
    requireValid(identifier(uid) && validTime(at), "Invalid SQLite retirement timestamp");
    this.#tx(() => {
      const row = this.#load(uid);
      if (!row || row.retired_at !== null) return;
      this.#applyStorageTransition(row, at, 0, true);
    });
  }

  /** Seal a finished UTC minute (optionally split at boundary cuts). Idempotent on replay. */
  closeMinute(
    uid: string,
    minuteStart: number,
    cuts: readonly number[],
    observedAt: number,
  ): SqliteMinuteReading {
    const boundaries = [...cuts];
    return this.#tx(() => {
      const end = minuteStart + MINUTE;
      requireValid(
        identifier(uid) &&
          validTime(minuteStart) &&
          minuteStart % MINUTE === 0 &&
          validTime(end) &&
          validTime(observedAt) &&
          boundaries.length <= MAX_CUTS,
        "Invalid SQLite meter close window",
      );
      const policy = this.#load(uid);
      requireValid(policy, "SQLite database is not metered");

      const from = Math.max(policy.since, minuteStart);
      const to = Math.min(end, policy.retired_at ?? end);
      requireValid(
        from < to &&
          observedAt >= to &&
          observedAt >= policy.last_at &&
          observedAt >= policy.closed_through,
        "SQLite meter interval is not closed or outside active lifetime",
      );

      const points: number[] = [from];
      let prior = from;
      for (const cut of boundaries) {
        requireValid(validTime(cut) && cut > prior && cut < to, "Invalid SQLite meter cut");
        points.push(cut);
        prior = cut;
      }
      points.push(to);

      const samples: Sample[] = points.map((at) => ({ at, value: this.#valueAt(policy, at) }));
      const storageAllocated = allocateStorage(samples, policy.maximum_bytes);

      const partCount = points.length - 1;
      const outputTotals = Array.from({ length: partCount }, () => 0n);
      const writeTotals = Array.from({ length: partCount }, () => 0n);
      // Include operations that completed in the exact same millisecond right
      // before retire(uid, T), since no subsequent minute window can cover T.
      const includesRetirementBoundary = policy.retired_at !== null && to === policy.retired_at;
      const events = (
        includesRetirementBoundary
          ? this.#db
              .prepare(
                "SELECT occurred_at, rows_read, rows_written FROM meter_events " +
                  "WHERE uid = ? AND ((minute_start = ? AND occurred_at >= ? AND occurred_at < ?) OR occurred_at = ?) " +
                  "ORDER BY occurred_at ASC",
              )
              .all(uid, minuteStart, from, to, to)
          : this.#db
              .prepare(
                "SELECT occurred_at, rows_read, rows_written FROM meter_events " +
                  "WHERE uid = ? AND minute_start = ? AND occurred_at >= ? AND occurred_at < ? " +
                  "ORDER BY occurred_at ASC",
              )
              .all(uid, minuteStart, from, to)
      ) as {
        occurred_at: number;
        rows_read: number;
        rows_written: number;
      }[];

      let partIndex = 0;
      let totalOutput = 0n;
      let totalWritten = 0n;
      for (const event of events) {
        const withinRange =
          event.occurred_at >= from &&
          (event.occurred_at < to || (includesRetirementBoundary && event.occurred_at === to));
        requireValid(
          validTime(event.occurred_at) &&
            natural(event.rows_read) &&
            natural(event.rows_written) &&
            withinRange,
          "Corrupt SQLite meter event row",
        );
        while (partIndex < partCount - 1 && event.occurred_at >= (points[partIndex + 1] ?? to)) {
          partIndex++;
        }
        const outputRows = BigInt(event.rows_read);
        const writes = BigInt(event.rows_written);
        outputTotals[partIndex] = (outputTotals[partIndex] ?? 0n) + outputRows;
        writeTotals[partIndex] = (writeTotals[partIndex] ?? 0n) + writes;
        totalOutput += outputRows;
        totalWritten += writes;
        requireValid(
          totalOutput <= MAX_QUANTITY && totalWritten <= MAX_QUANTITY,
          "SQLite meter row count exceeds 18 digits",
        );
      }

      if (to > policy.closed_through) {
        policy.closed_through = to;
        this.#savePolicy(policy);
      }

      const outputParts: SqliteMeterEventPart[] = [];
      const writtenParts: SqliteMeterEventPart[] = [];
      for (let i = 0; i < partCount; i++) {
        const partFrom = points[i] ?? from;
        const partTo = points[i + 1] ?? to;
        outputParts.push({ from: partFrom, to: partTo, quantity: String(outputTotals[i] ?? 0n) });
        writtenParts.push({ from: partFrom, to: partTo, quantity: String(writeTotals[i] ?? 0n) });
      }

      return {
        resourceUid: uid,
        from,
        to,
        rowsReadAvailability: "unavailable",
        rowsWrittenAvailability: "unavailable",
        outputRows: {
          resourceUid: uid,
          from,
          to,
          quantity: String(totalOutput),
          parts: outputParts,
        },
        reportedChanges: {
          resourceUid: uid,
          from,
          to,
          quantity: String(totalWritten),
          parts: writtenParts,
        },
        storage: {
          resourceUid: uid,
          meter: SQLITE_STORAGE_METER,
          maximumBytes: policy.maximum_bytes,
          from,
          to,
          ...storageAllocated,
        },
      };
    });
  }
}
