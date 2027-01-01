import { createHash } from "node:crypto";
import { mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Observation, Resource } from "../../core/model.ts";
import {
  type EdgeV2MeterCollector,
  kvUnits4KiB,
  STORAGE_READS_METER,
  STORAGE_WRITES_METER,
} from "../meters.ts";
import type { KvExportEntry, KvPort, PortContext } from "../ports.ts";
import { openHardenedSqlite } from "./sqlite-guard.ts";

const MAX_KEY_BYTES = 512;
const MAX_METADATA_BYTES = 1024;
const MAX_VALUE_BYTES = 25 * 1024 * 1024;
/** An export page ends before its values are longer than this together. */
const EXPORT_PAGE_BYTES = 8 * 1024 * 1024;
const MIN_TTL_SECONDS = 60;
const utf8 = new TextEncoder();
const decodeUtf8 = new TextDecoder("utf-8", { fatal: true });

export type KvGetType = "text" | "json" | "arrayBuffer" | "stream";

export interface KvPutOptions {
  readonly expiration?: number;
  readonly expirationTtl?: number;
  readonly metadata?: unknown;
}

export interface KvListOptions {
  readonly prefix?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface KvListResult<Metadata = unknown> {
  readonly keys: Array<{
    readonly name: string;
    readonly expiration?: number;
    readonly metadata?: Metadata;
  }>;
  readonly list_complete: boolean;
  readonly cursor?: string;
}

export interface EdgeV2KvNamespace {
  get(key: string, options?: "text" | { type?: "text" }): Promise<string | null>;
  get<T = unknown>(key: string, options: "json" | { type: "json" }): Promise<T | null>;
  get(key: string, options: "arrayBuffer" | { type: "arrayBuffer" }): Promise<ArrayBuffer | null>;
  get(
    key: string,
    options: "stream" | { type: "stream" },
  ): Promise<ReadableStream<Uint8Array> | null>;
  getWithMetadata<Metadata = unknown>(
    key: string,
    options?: "text" | { type?: "text" },
  ): Promise<{ value: string | null; metadata: Metadata | null; cacheStatus: null }>;
  getWithMetadata<T = unknown, Metadata = unknown>(
    key: string,
    options: "json" | { type: "json" },
  ): Promise<{ value: T | null; metadata: Metadata | null; cacheStatus: null }>;
  getWithMetadata<Metadata = unknown>(
    key: string,
    options: "arrayBuffer" | { type: "arrayBuffer" },
  ): Promise<{ value: ArrayBuffer | null; metadata: Metadata | null; cacheStatus: null }>;
  getWithMetadata<Metadata = unknown>(
    key: string,
    options: "stream" | { type: "stream" },
  ): Promise<{
    value: ReadableStream<Uint8Array> | null;
    metadata: Metadata | null;
    cacheStatus: null;
  }>;
  put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream<Uint8Array>,
    options?: KvPutOptions,
  ): Promise<void>;
  delete(key: string): Promise<void>;
  list<Metadata = unknown>(options?: KvListOptions): Promise<KvListResult<Metadata>>;
}

function hashKey(organization: string, resourceUid: string): string {
  return createHash("sha256").update(`${organization}\0${resourceUid}`).digest("hex");
}

function assertValidKvKey(key: string): void {
  if (typeof key !== "string" || !key.isWellFormed() || key === "" || key === "." || key === "..") {
    throw new TypeError("Invalid KV key");
  }
  const bytes = utf8.encode(key).byteLength;
  if (bytes < 1 || bytes > MAX_KEY_BYTES) {
    throw new RangeError(`KV key must be 1 to ${MAX_KEY_BYTES} UTF-8 bytes`);
  }
}

async function readKvValueBytes(
  value: string | ArrayBuffer | ArrayBufferView | ReadableStream<Uint8Array>,
): Promise<Uint8Array> {
  if (typeof value === "string") {
    const bytes = utf8.encode(value);
    if (bytes.byteLength > MAX_VALUE_BYTES) throw new RangeError("KV value too large");
    return bytes;
  }
  if (value instanceof ArrayBuffer) {
    if (value.byteLength > MAX_VALUE_BYTES) throw new RangeError("KV value too large");
    return new Uint8Array(value);
  }
  if (ArrayBuffer.isView(value)) {
    if (value.byteLength > MAX_VALUE_BYTES) throw new RangeError("KV value too large");
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  const reader = value.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      total += chunk.byteLength;
      if (total > MAX_VALUE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new RangeError("KV value too large");
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function convertKvBytes(bytes: Uint8Array, type: KvGetType): unknown {
  if (type === "text") return decodeUtf8.decode(bytes);
  if (type === "json") return JSON.parse(decodeUtf8.decode(bytes));
  if (type === "arrayBuffer") {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return copy.buffer;
  }
  const copy = new Uint8Array(bytes);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (copy.byteLength > 0) controller.enqueue(copy);
      controller.close();
    },
  });
}

function resolveGetType(options?: KvGetType | { type?: KvGetType }): KvGetType {
  if (!options) return "text";
  if (typeof options === "string") return options;
  return options.type ?? "text";
}

function encodeCursor(lastKey: string): string {
  return Buffer.from(lastKey, "utf8").toString("base64url");
}

function decodeCursor(cursor: string): string {
  const decoded = Buffer.from(cursor, "base64url").toString("utf8");
  if (encodeCursor(decoded) !== cursor) throw new TypeError("Invalid KV cursor");
  return decoded;
}

export interface SelfHostKvOptions {
  readonly rootDir: string;
  readonly meters?: EdgeV2MeterCollector;
  readonly now?: () => number;
}

export interface SelfHostKvPort extends KvPort {
  binding(organization: string, resourceUid: string): EdgeV2KvNamespace;
  close(): void;
}

export function createSelfHostKvPort(options: SelfHostKvOptions): SelfHostKvPort {
  const dir = join(options.rootDir, "kv");
  mkdirSync(dir, { recursive: true });
  const now = options.now ?? Date.now;
  const openDbs = new Map<string, DatabaseSync>();

  const dbPath = (organization: string, resourceUid: string) =>
    join(dir, `${hashKey(organization, resourceUid)}.sqlite`);

  const openDb = (organization: string, resourceUid: string, createIfMissing: boolean) => {
    const key = hashKey(organization, resourceUid);
    const cached = openDbs.get(key);
    if (cached) return cached;
    const path = dbPath(organization, resourceUid);
    if (!createIfMissing) {
      try {
        statSync(path);
      } catch {
        return null;
      }
    }
    const db = openHardenedSqlite(path);
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec(`
      CREATE TABLE IF NOT EXISTS kv_entries (
        k TEXT PRIMARY KEY COLLATE BINARY,
        v BLOB NOT NULL,
        metadata TEXT,
        expiration INTEGER
      );
    `);
    openDbs.set(key, db);
    return db;
  };

  const nowSeconds = () => Math.floor(now() / 1000);

  const readRow = (db: DatabaseSync, key: string) => {
    const row = db.prepare("SELECT v, metadata, expiration FROM kv_entries WHERE k = ?").get(key) as
      | { v: Uint8Array; metadata: string | null; expiration: number | null }
      | undefined;
    if (!row) return null;
    if (row.expiration !== null && row.expiration <= nowSeconds()) {
      db.prepare("DELETE FROM kv_entries WHERE k = ?").run(key);
      return null;
    }
    return row;
  };

  const binding = (organization: string, resourceUid: string): EdgeV2KvNamespace => {
    const recordRead = (bytes: number) => {
      options.meters?.record(
        organization,
        resourceUid,
        STORAGE_READS_METER,
        kvUnits4KiB(bytes),
        now(),
      );
    };
    const recordWrite = (bytes: number) => {
      options.meters?.record(
        organization,
        resourceUid,
        STORAGE_WRITES_METER,
        kvUnits4KiB(bytes),
        now(),
      );
    };
    const ensureDb = () => {
      const db = openDb(organization, resourceUid, false);
      if (!db) throw new Error(`KVNamespace ${resourceUid} does not exist`);
      return db;
    };

    const getWithMetadataImpl = async (
      key: string,
      opts?: KvGetType | { type?: KvGetType },
    ): Promise<{ value: unknown; metadata: unknown; cacheStatus: null }> => {
      assertValidKvKey(key);
      const db = ensureDb();
      const row = readRow(db, key);
      recordRead(row ? row.v.byteLength : 0);
      if (!row) return { value: null, metadata: null, cacheStatus: null };
      const type = resolveGetType(opts);
      const value = convertKvBytes(new Uint8Array(row.v), type);
      const metadata = row.metadata !== null ? JSON.parse(row.metadata) : null;
      return { value, metadata, cacheStatus: null };
    };

    return {
      async get(key: string, opts?: KvGetType | { type?: KvGetType }) {
        const res = await getWithMetadataImpl(key, opts);
        return res.value as never;
      },
      getWithMetadata: getWithMetadataImpl as EdgeV2KvNamespace["getWithMetadata"],
      async put(key, value, opts) {
        assertValidKvKey(key);
        const db = ensureDb();
        let expiration: number | null = null;
        if (opts?.expiration !== undefined && opts?.expirationTtl !== undefined) {
          throw new TypeError("Cannot set both expiration and expirationTtl");
        }
        if (opts?.expirationTtl !== undefined) {
          if (!Number.isFinite(opts.expirationTtl) || opts.expirationTtl < MIN_TTL_SECONDS) {
            throw new RangeError(`expirationTtl must be at least ${MIN_TTL_SECONDS} seconds`);
          }
          expiration = nowSeconds() + Math.floor(opts.expirationTtl);
        } else if (opts?.expiration !== undefined) {
          if (
            !Number.isSafeInteger(opts.expiration) ||
            opts.expiration < nowSeconds() + MIN_TTL_SECONDS
          ) {
            throw new RangeError(
              `expiration must be at least ${MIN_TTL_SECONDS} seconds in the future`,
            );
          }
          expiration = opts.expiration;
        }
        let metadataJson: string | null = null;
        if (opts?.metadata !== undefined) {
          metadataJson = JSON.stringify(opts.metadata);
          if (utf8.encode(metadataJson).byteLength > MAX_METADATA_BYTES) {
            throw new RangeError(`KV metadata exceeds ${MAX_METADATA_BYTES} bytes`);
          }
        }
        const bytes = await readKvValueBytes(value);
        db.prepare(
          "INSERT INTO kv_entries (k, v, metadata, expiration) VALUES (?, ?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, metadata = excluded.metadata, expiration = excluded.expiration",
        ).run(key, bytes, metadataJson, expiration);
        recordWrite(
          utf8.encode(key).byteLength +
            bytes.byteLength +
            (metadataJson ? utf8.encode(metadataJson).byteLength : 0),
        );
      },
      async delete(key) {
        assertValidKvKey(key);
        const db = ensureDb();
        db.prepare("DELETE FROM kv_entries WHERE k = ?").run(key);
        recordWrite(1);
      },
      async list<Metadata = unknown>(opts?: KvListOptions): Promise<KvListResult<Metadata>> {
        const db = ensureDb();
        const limit = opts?.limit ?? 1000;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
          throw new RangeError("KV list limit must be 1 to 1000");
        }
        const prefix = opts?.prefix ?? "";
        const after = opts?.cursor ? decodeCursor(opts.cursor) : null;
        const ts = nowSeconds();
        const rows = (
          after !== null
            ? db
                .prepare(
                  "SELECT k, metadata, expiration FROM kv_entries WHERE k > ? AND (expiration IS NULL OR expiration > ?) ORDER BY k ASC",
                )
                .all(after, ts)
            : db
                .prepare(
                  "SELECT k, metadata, expiration FROM kv_entries WHERE (expiration IS NULL OR expiration > ?) ORDER BY k ASC",
                )
                .all(ts)
        ) as Array<{ k: string; metadata: string | null; expiration: number | null }>;

        const matched = prefix ? rows.filter((r) => r.k.startsWith(prefix)) : rows;
        const page = matched.slice(0, limit);
        const complete = matched.length <= limit;
        const keys = page.map((row) => ({
          name: row.k,
          ...(row.expiration !== null ? { expiration: row.expiration } : {}),
          ...(row.metadata !== null ? { metadata: JSON.parse(row.metadata) as Metadata } : {}),
        }));
        const lastKey = page.at(-1)?.k;
        recordWrite(utf8.encode(JSON.stringify(keys)).byteLength);
        return {
          keys,
          list_complete: complete,
          ...(!complete && lastKey !== undefined ? { cursor: encodeCursor(lastKey) } : {}),
        };
      },
    };
  };

  return {
    binding,

    close() {
      for (const db of openDbs.values()) {
        try {
          db.close();
        } catch {
          // Ignore close errors
        }
      }
      openDbs.clear();
    },

    async create(ctx: PortContext): Promise<Observation> {
      openDb(ctx.job.organization, ctx.job.resourceUid, true);
      return {
        observed: { exists: true },
        output: {
          namespaceId: `kv_${hashKey(ctx.job.organization, ctx.job.resourceUid).slice(0, 16)}`,
        },
        observedAt: new Date(ctx.now()).toISOString(),
      };
    },

    async remove(ctx: PortContext): Promise<void> {
      const key = hashKey(ctx.job.organization, ctx.job.resourceUid);
      const cached = openDbs.get(key);
      if (cached) {
        cached.close();
        openDbs.delete(key);
      }
      const base = dbPath(ctx.job.organization, ctx.job.resourceUid);
      for (const suffix of ["", "-wal", "-shm"]) {
        rmSync(`${base}${suffix}`, { force: true });
      }
    },

    async observe(organization: string, resource: Resource): Promise<Observation> {
      const db = openDb(organization, resource.uid, false);
      return {
        observed: { exists: db !== null },
        output: db ? { namespaceId: `kv_${hashKey(organization, resource.uid).slice(0, 16)}` } : {},
        observedAt: new Date(now()).toISOString(),
      };
    },

    async exportPage(organization, resourceUid, cursor, limit) {
      const db = openDb(organization, resourceUid, false);
      if (!db) return null;
      const after = cursor !== null ? decodeCursor(cursor) : null;
      const ts = nowSeconds();
      const rows = (
        after !== null
          ? db
              .prepare(
                "SELECT k, length(v) AS size, metadata, expiration FROM kv_entries WHERE k > ? AND (expiration IS NULL OR expiration > ?) ORDER BY k ASC LIMIT ?",
              )
              .all(after, ts, limit + 1)
          : db
              .prepare(
                "SELECT k, length(v) AS size, metadata, expiration FROM kv_entries WHERE (expiration IS NULL OR expiration > ?) ORDER BY k ASC LIMIT ?",
              )
              .all(ts, limit + 1)
      ) as Array<{ k: string; size: number; metadata: string | null; expiration: number | null }>;

      let count = 0;
      for (let held = 0; count < Math.min(rows.length, limit); count += 1) {
        held += rows[count]!.size;
        if (count > 0 && held > EXPORT_PAGE_BYTES) break;
      }
      const hasMore = rows.length > count;
      const slice = rows.slice(0, count);
      const value = db.prepare("SELECT v FROM kv_entries WHERE k = ?");
      const entries: KvExportEntry[] = slice.map((row) => ({
        key: row.k,
        valueBase64: Buffer.from((value.get(row.k) as { v: Uint8Array }).v).toString("base64"),
        metadata: row.metadata !== null ? JSON.parse(row.metadata) : null,
        expiration: row.expiration,
      }));
      const last = slice.at(-1)?.k;
      return {
        entries,
        nextCursor: hasMore && last !== undefined ? encodeCursor(last) : null,
      };
    },
  };
}
