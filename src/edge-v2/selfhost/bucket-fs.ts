import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Observation, Resource } from "../../core/model.ts";
import { type EdgeV2MeterCollector, STORAGE_READS_METER, STORAGE_WRITES_METER } from "../meters.ts";
import type { BucketExportItem, BucketExportObject, BucketPort, PortContext } from "../ports.ts";
import { openHardenedSqlite } from "./sqlite-guard.ts";

const MAX_KEY_BYTES = 1024;
const MAX_CUSTOM_METADATA_BYTES = 2048;
const MAX_DELETE_BATCH = 1000;
const BLOB_FILE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.bin$/;
const utf8 = new TextEncoder();
const decodeUtf8 = new TextDecoder("utf-8", { fatal: true });

function resolveSafeBlobPath(blobsDir: string, blobFile: string): string {
  if (typeof blobFile !== "string" || !BLOB_FILE_RE.test(blobFile)) {
    throw new Error("Invalid ObjectBucket blob filename");
  }
  const baseDir = resolve(blobsDir);
  const target = resolve(baseDir, blobFile);
  if (!target.startsWith(`${baseDir}${sep}`) || dirname(target) !== baseDir) {
    throw new Error("ObjectBucket blob path escapes blobs directory");
  }
  return target;
}

export interface R2HttpMetadata {
  contentType?: string;
  contentLanguage?: string;
  contentDisposition?: string;
  contentEncoding?: string;
  cacheControl?: string;
  cacheExpiry?: Date | string;
}

export interface R2Conditional {
  etagMatches?: string;
  etagDoesNotMatch?: string;
  uploadedBefore?: Date;
  uploadedAfter?: Date;
}

export type R2Range = { offset?: number; length?: number } | { suffix: number };

export interface R2PutOptions {
  readonly httpMetadata?: R2HttpMetadata | Headers;
  readonly customMetadata?: Record<string, string>;
  readonly onlyIf?: R2Conditional | Headers;
}

export interface R2GetOptions {
  readonly onlyIf?: R2Conditional | Headers;
  readonly range?: R2Range | Headers;
}

export interface R2ListOptions {
  readonly prefix?: string;
  readonly delimiter?: string;
  readonly cursor?: string;
  readonly startAfter?: string;
  readonly limit?: number;
  readonly include?: ReadonlyArray<"httpMetadata" | "customMetadata">;
}

export interface EdgeV2R2Object {
  readonly key: string;
  readonly version: string;
  readonly size: number;
  readonly etag: string;
  readonly httpEtag: string;
  readonly uploaded: Date;
  readonly httpMetadata: R2HttpMetadata;
  readonly customMetadata: Record<string, string>;
  readonly range?: { offset: number; length: number };
  writeHttpMetadata(headers: Headers): void;
}

export interface EdgeV2R2ObjectBody extends EdgeV2R2Object {
  readonly body: ReadableStream<Uint8Array>;
  readonly bodyUsed: boolean;
  arrayBuffer(): Promise<ArrayBuffer>;
  bytes(): Promise<Uint8Array>;
  text(): Promise<string>;
  json<T = unknown>(): Promise<T>;
  blob(): Promise<Blob>;
}

export interface EdgeV2R2Objects {
  readonly objects: EdgeV2R2Object[];
  readonly truncated: boolean;
  readonly cursor?: string;
  readonly delimitedPrefixes: string[];
}

export type R2PutValue =
  | ReadableStream<Uint8Array>
  | ArrayBuffer
  | ArrayBufferView
  | string
  | Blob
  | null;

export interface EdgeV2R2Bucket {
  head(key: string): Promise<EdgeV2R2Object | null>;
  get(key: string, options?: R2GetOptions): Promise<EdgeV2R2ObjectBody | EdgeV2R2Object | null>;
  put(key: string, value: R2PutValue, options?: R2PutOptions): Promise<EdgeV2R2Object | null>;
  delete(keys: string | string[]): Promise<void>;
  list(options?: R2ListOptions): Promise<EdgeV2R2Objects>;
}

interface StoredMetaRow {
  k: string;
  version: string;
  blob_file: string;
  size: number;
  etag: string;
  uploaded_ms: number;
  http_metadata: string;
  custom_metadata: string;
}

function hashId(organization: string, resourceUid: string): string {
  return createHash("sha256").update(`${organization}\0${resourceUid}`).digest("hex");
}

function assertValidKey(key: string): void {
  if (typeof key !== "string" || !key.isWellFormed() || key.length === 0) {
    throw new TypeError("Invalid ObjectBucket key");
  }
  if (utf8.encode(key).byteLength > MAX_KEY_BYTES) {
    throw new RangeError(`ObjectBucket key exceeds ${MAX_KEY_BYTES} bytes`);
  }
}

function stripEtagQuotes(etag: string): string {
  const trimmed = etag.trim();
  const unweak = trimmed.startsWith("W/") ? trimmed.slice(2).trim() : trimmed;
  if (unweak.startsWith('"') && unweak.endsWith('"') && unweak.length >= 2) {
    return unweak.slice(1, -1);
  }
  return unweak;
}

function parseConditional(input?: R2Conditional | Headers): R2Conditional | null {
  if (!input) return null;
  if (input instanceof Headers) {
    const out: R2Conditional = {};
    const ifMatch = input.get("if-match");
    if (ifMatch !== null) out.etagMatches = ifMatch;
    const ifNoneMatch = input.get("if-none-match");
    if (ifNoneMatch !== null) out.etagDoesNotMatch = ifNoneMatch;
    const ifModSince = input.get("if-modified-since");
    if (ifModSince !== null) {
      const parsed = Date.parse(ifModSince);
      if (!Number.isNaN(parsed)) out.uploadedAfter = new Date(parsed);
    }
    const ifUnmodSince = input.get("if-unmodified-since");
    if (ifUnmodSince !== null) {
      const parsed = Date.parse(ifUnmodSince);
      if (!Number.isNaN(parsed)) out.uploadedBefore = new Date(parsed);
    }
    return out;
  }
  return input;
}

function matchesConditional(existing: StoredMetaRow | null, cond: R2Conditional | null): boolean {
  if (!cond) return true;
  if (cond.etagMatches !== undefined) {
    if (!existing) return false;
    if (cond.etagMatches !== "*") {
      const candidates = cond.etagMatches.split(",").map(stripEtagQuotes);
      if (!candidates.includes(existing.etag)) return false;
    }
  }
  if (cond.etagDoesNotMatch !== undefined) {
    if (existing) {
      if (cond.etagDoesNotMatch === "*") return false;
      const candidates = cond.etagDoesNotMatch.split(",").map(stripEtagQuotes);
      if (candidates.includes(existing.etag)) return false;
    }
  }
  if (cond.uploadedBefore !== undefined) {
    if (!existing || existing.uploaded_ms >= cond.uploadedBefore.getTime()) return false;
  }
  if (cond.uploadedAfter !== undefined) {
    if (!existing || existing.uploaded_ms <= cond.uploadedAfter.getTime()) return false;
  }
  return true;
}

function normalizeHttpMetadata(input?: R2HttpMetadata | Headers): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input) return out;
  if (input instanceof Headers) {
    const map: Array<[string, keyof R2HttpMetadata]> = [
      ["content-type", "contentType"],
      ["content-language", "contentLanguage"],
      ["content-disposition", "contentDisposition"],
      ["content-encoding", "contentEncoding"],
      ["cache-control", "cacheControl"],
      ["expires", "cacheExpiry"],
    ];
    for (const [header, prop] of map) {
      const val = input.get(header);
      if (val !== null) out[prop] = val;
    }
    return out;
  }
  if (input.contentType !== undefined) out.contentType = input.contentType;
  if (input.contentLanguage !== undefined) out.contentLanguage = input.contentLanguage;
  if (input.contentDisposition !== undefined) out.contentDisposition = input.contentDisposition;
  if (input.contentEncoding !== undefined) out.contentEncoding = input.contentEncoding;
  if (input.cacheControl !== undefined) out.cacheControl = input.cacheControl;
  if (input.cacheExpiry !== undefined) {
    out.cacheExpiry =
      input.cacheExpiry instanceof Date ? input.cacheExpiry.toUTCString() : input.cacheExpiry;
  }
  return out;
}

function writeHttpMetadataToHeaders(meta: R2HttpMetadata, headers: Headers): void {
  if (meta.contentType) headers.set("content-type", meta.contentType);
  if (meta.contentLanguage) headers.set("content-language", meta.contentLanguage);
  if (meta.contentDisposition) headers.set("content-disposition", meta.contentDisposition);
  if (meta.contentEncoding) headers.set("content-encoding", meta.contentEncoding);
  if (meta.cacheControl) headers.set("cache-control", meta.cacheControl);
  if (meta.cacheExpiry) {
    headers.set(
      "expires",
      meta.cacheExpiry instanceof Date ? meta.cacheExpiry.toUTCString() : meta.cacheExpiry,
    );
  }
}

async function readPutBytes(value: R2PutValue): Promise<Uint8Array> {
  if (value === null) return new Uint8Array(0);
  if (typeof value === "string") return utf8.encode(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof Blob) return new Uint8Array(await value.arrayBuffer());
  const reader = value.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      total += chunk.byteLength;
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function buildObject(
  row: StoredMetaRow,
  includeHttp = true,
  includeCustom = true,
  range?: { offset: number; length: number },
): EdgeV2R2Object {
  const rawHttp = includeHttp ? (JSON.parse(row.http_metadata) as Record<string, string>) : {};
  const httpMetadata: R2HttpMetadata = {
    ...(rawHttp.contentType ? { contentType: rawHttp.contentType } : {}),
    ...(rawHttp.contentLanguage ? { contentLanguage: rawHttp.contentLanguage } : {}),
    ...(rawHttp.contentDisposition ? { contentDisposition: rawHttp.contentDisposition } : {}),
    ...(rawHttp.contentEncoding ? { contentEncoding: rawHttp.contentEncoding } : {}),
    ...(rawHttp.cacheControl ? { cacheControl: rawHttp.cacheControl } : {}),
    ...(rawHttp.cacheExpiry ? { cacheExpiry: new Date(rawHttp.cacheExpiry) } : {}),
  };
  const customMetadata = includeCustom
    ? (JSON.parse(row.custom_metadata) as Record<string, string>)
    : {};
  return {
    key: row.k,
    version: row.version,
    size: row.size,
    etag: row.etag,
    httpEtag: `"${row.etag}"`,
    uploaded: new Date(row.uploaded_ms),
    httpMetadata,
    customMetadata,
    ...(range ? { range } : {}),
    writeHttpMetadata(headers: Headers) {
      writeHttpMetadataToHeaders(httpMetadata, headers);
    },
  };
}

function parseRange(input?: R2Range | Headers): R2Range | undefined {
  if (!input) return undefined;
  if (!(input instanceof Headers)) return input;
  const raw = input.get("range");
  if (raw === null) return undefined;
  const match = /^bytes=(?:(\d+)-(\d*)|-(\d+))$/i.exec(raw.trim());
  if (!match) throw new RangeError("Invalid Range header");
  if (match[3] !== undefined) {
    const suffix = Number(match[3]);
    if (!Number.isSafeInteger(suffix) || suffix < 0) throw new RangeError("Invalid Range suffix");
    return { suffix };
  }
  const offset = Number(match[1]);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError("Invalid Range offset");
  if (match[2] !== undefined && match[2] !== "") {
    const end = Number(match[2]);
    if (!Number.isSafeInteger(end) || end < offset) throw new RangeError("Invalid Range end");
    return { offset, length: end - offset + 1 };
  }
  return { offset };
}

function sliceRange(
  bytes: Uint8Array,
  input?: R2Range | Headers,
): { slice: Uint8Array; resolved?: { offset: number; length: number } } {
  const range = parseRange(input);
  if (!range) return { slice: bytes };
  const total = bytes.byteLength;
  if ("suffix" in range) {
    const suffix = Math.max(0, Math.min(total, range.suffix));
    const offset = total - suffix;
    return { slice: bytes.subarray(offset), resolved: { offset, length: suffix } };
  }
  const offset = Math.max(0, Math.min(total, range.offset ?? 0));
  const length =
    range.length !== undefined
      ? Math.max(0, Math.min(total - offset, range.length))
      : total - offset;
  return { slice: bytes.subarray(offset, offset + length), resolved: { offset, length } };
}

function encodeCursor(lastKey: string): string {
  return Buffer.from(lastKey, "utf8").toString("base64url");
}

function decodeCursor(cursor: string): string {
  const decoded = Buffer.from(cursor, "base64url").toString("utf8");
  if (encodeCursor(decoded) !== cursor) throw new TypeError("Invalid ObjectBucket cursor");
  return decoded;
}

export interface SelfHostBucketOptions {
  readonly rootDir: string;
  readonly meters?: EdgeV2MeterCollector;
  readonly now?: () => number;
}

export interface SelfHostBucketPort extends BucketPort {
  binding(organization: string, resourceUid: string): EdgeV2R2Bucket;
  close(): void;
}

export function createSelfHostBucketPort(options: SelfHostBucketOptions): SelfHostBucketPort {
  const root = join(options.rootDir, "buckets");
  mkdirSync(root, { recursive: true });
  const now = options.now ?? Date.now;
  const handles = new Map<string, { db: DatabaseSync; dir: string; blobsDir: string }>();

  const bucketDir = (organization: string, resourceUid: string) =>
    join(root, hashId(organization, resourceUid));

  const openHandle = (organization: string, resourceUid: string, createIfMissing: boolean) => {
    const key = hashId(organization, resourceUid);
    const cached = handles.get(key);
    if (cached) return cached;
    const dir = bucketDir(organization, resourceUid);
    const indexPath = join(dir, "index.sqlite");
    if (!createIfMissing) {
      try {
        statSync(indexPath);
      } catch {
        return null;
      }
    }
    const blobsDir = join(dir, "blobs");
    mkdirSync(blobsDir, { recursive: true });
    const db = openHardenedSqlite(indexPath);
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec(`
      CREATE TABLE IF NOT EXISTS objects (
        k TEXT PRIMARY KEY COLLATE BINARY,
        version TEXT NOT NULL,
        blob_file TEXT NOT NULL,
        size INTEGER NOT NULL,
        etag TEXT NOT NULL,
        uploaded_ms INTEGER NOT NULL,
        http_metadata TEXT NOT NULL,
        custom_metadata TEXT NOT NULL
      );
    `);
    const handle = { db, dir, blobsDir };
    handles.set(key, handle);
    return handle;
  };

  const binding = (organization: string, resourceUid: string): EdgeV2R2Bucket => {
    const recordRead = () => {
      options.meters?.record(organization, resourceUid, STORAGE_READS_METER, 1, now());
    };
    const recordWrite = () => {
      options.meters?.record(organization, resourceUid, STORAGE_WRITES_METER, 1, now());
    };
    const ensureHandle = () => {
      const handle = openHandle(organization, resourceUid, false);
      if (!handle) throw new Error(`ObjectBucket ${resourceUid} does not exist`);
      return handle;
    };

    return {
      async head(key: string) {
        assertValidKey(key);
        const handle = ensureHandle();
        recordRead();
        const row = handle.db.prepare("SELECT * FROM objects WHERE k = ?").get(key) as
          | StoredMetaRow
          | undefined;
        return row ? buildObject(row) : null;
      },

      async get(key: string, opts?: R2GetOptions) {
        assertValidKey(key);
        const handle = ensureHandle();
        recordRead();
        const row = handle.db.prepare("SELECT * FROM objects WHERE k = ?").get(key) as
          | StoredMetaRow
          | undefined;
        if (!row) return null;
        const cond = parseConditional(opts?.onlyIf);
        if (!matchesConditional(row, cond)) {
          // R2 conditional GET mismatch returns metadata object without body.
          return buildObject(row);
        }
        const fullBytes = new Uint8Array(
          readFileSync(resolveSafeBlobPath(handle.blobsDir, row.blob_file)),
        );
        const { slice, resolved } = sliceRange(fullBytes, opts?.range);
        const copy = new Uint8Array(slice.byteLength);
        copy.set(slice);
        const base = buildObject(row, true, true, resolved);
        let used = false;
        const consume = () => {
          if (used) throw new TypeError("Body has already been consumed");
          used = true;
          return copy;
        };
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            if (copy.byteLength > 0) controller.enqueue(copy);
            controller.close();
          },
        });
        const bodyObj: EdgeV2R2ObjectBody = {
          ...base,
          get body() {
            return stream;
          },
          get bodyUsed() {
            return used;
          },
          async arrayBuffer() {
            const bytes = consume();
            return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
          },
          async bytes() {
            return new Uint8Array(consume());
          },
          async text() {
            return decodeUtf8.decode(consume());
          },
          async json<T = unknown>() {
            return JSON.parse(decodeUtf8.decode(consume())) as T;
          },
          async blob() {
            const bytes = consume();
            const type = base.httpMetadata.contentType ?? "";
            return new Blob([bytes], { type });
          },
        };
        return bodyObj;
      },

      async put(key: string, value: R2PutValue, opts?: R2PutOptions) {
        assertValidKey(key);
        const handle = ensureHandle();
        const bytes = await readPutBytes(value);
        const etag = createHash("sha256").update(bytes).digest("hex").slice(0, 32);
        const version = randomUUID();
        const blobFile = `${version}.bin`;
        const tempPath = join(handle.blobsDir, `.tmp-${blobFile}`);
        const finalPath = join(handle.blobsDir, blobFile);
        const httpMeta = normalizeHttpMetadata(opts?.httpMetadata);
        const customMeta = opts?.customMetadata ? { ...opts.customMetadata } : {};
        const customMetaJson = JSON.stringify(customMeta);
        if (utf8.encode(customMetaJson).byteLength > MAX_CUSTOM_METADATA_BYTES) {
          throw new RangeError(
            `ObjectBucket customMetadata exceeds ${MAX_CUSTOM_METADATA_BYTES} UTF-8 bytes`,
          );
        }
        const uploadedMs = now();
        const cond = parseConditional(opts?.onlyIf);

        writeFileSync(tempPath, bytes);
        let oldBlobPath: string | null = null;
        let committed = false;

        handle.db.exec("BEGIN IMMEDIATE");
        try {
          const existing = handle.db.prepare("SELECT * FROM objects WHERE k = ?").get(key) as
            | StoredMetaRow
            | undefined;
          if (!matchesConditional(existing ?? null, cond)) {
            handle.db.exec("ROLLBACK");
            rmSync(tempPath, { force: true });
            recordWrite();
            return null;
          }
          const existingBlob = existing?.blob_file ?? null;
          if (existingBlob && existingBlob !== blobFile) {
            oldBlobPath = resolveSafeBlobPath(handle.blobsDir, existingBlob);
          }
          renameSync(tempPath, finalPath);
          handle.db
            .prepare(
              `INSERT INTO objects (k, version, blob_file, size, etag, uploaded_ms, http_metadata, custom_metadata)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(k) DO UPDATE SET
                 version = excluded.version,
                 blob_file = excluded.blob_file,
                 size = excluded.size,
                 etag = excluded.etag,
                 uploaded_ms = excluded.uploaded_ms,
                 http_metadata = excluded.http_metadata,
                 custom_metadata = excluded.custom_metadata`,
            )
            .run(
              key,
              version,
              blobFile,
              bytes.byteLength,
              etag,
              uploadedMs,
              JSON.stringify(httpMeta),
              JSON.stringify(customMeta),
            );
          handle.db.exec("COMMIT");
          committed = true;
        } catch (err) {
          try {
            handle.db.exec("ROLLBACK");
          } catch {
            // Ignore rollback error
          }
          rmSync(tempPath, { force: true });
          if (!committed) rmSync(finalPath, { force: true });
          throw err;
        }
        if (oldBlobPath) {
          rmSync(oldBlobPath, { force: true });
        }
        recordWrite();
        return buildObject({
          k: key,
          version,
          blob_file: blobFile,
          size: bytes.byteLength,
          etag,
          uploaded_ms: uploadedMs,
          http_metadata: JSON.stringify(httpMeta),
          custom_metadata: JSON.stringify(customMeta),
        });
      },

      async delete(keys: string | string[]) {
        const list = Array.isArray(keys) ? keys : [keys];
        if (list.length > MAX_DELETE_BATCH) {
          throw new RangeError(`Cannot delete more than ${MAX_DELETE_BATCH} keys at once`);
        }
        for (const k of list) assertValidKey(k);
        const handle = ensureHandle();
        const removedBlobPaths: string[] = [];
        handle.db.exec("BEGIN IMMEDIATE");
        try {
          for (const k of list) {
            const row = handle.db.prepare("SELECT blob_file FROM objects WHERE k = ?").get(k) as
              | { blob_file: string }
              | undefined;
            if (row) {
              removedBlobPaths.push(resolveSafeBlobPath(handle.blobsDir, row.blob_file));
              handle.db.prepare("DELETE FROM objects WHERE k = ?").run(k);
            }
          }
          handle.db.exec("COMMIT");
        } catch (err) {
          try {
            handle.db.exec("ROLLBACK");
          } catch {
            // Ignore
          }
          throw err;
        }
        for (const blobPath of removedBlobPaths) {
          rmSync(blobPath, { force: true });
        }
        recordWrite();
      },

      async list(opts?: R2ListOptions): Promise<EdgeV2R2Objects> {
        const handle = ensureHandle();
        const limit = opts?.limit ?? 1000;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
          throw new RangeError("ObjectBucket list limit must be 1 to 1000");
        }
        recordWrite();
        const prefix = opts?.prefix ?? "";
        const delimiter = opts?.delimiter;
        const after = opts?.cursor
          ? decodeCursor(opts.cursor)
          : opts?.startAfter !== undefined
            ? opts.startAfter
            : null;
        const includeHttp = opts?.include ? opts.include.includes("httpMetadata") : false;
        const includeCustom = opts?.include ? opts.include.includes("customMetadata") : false;

        const rows = (after !== null
          ? handle.db.prepare("SELECT * FROM objects WHERE k > ? ORDER BY k ASC").all(after)
          : handle.db
              .prepare("SELECT * FROM objects ORDER BY k ASC")
              .all()) as unknown as StoredMetaRow[];

        const filtered = prefix ? rows.filter((r) => r.k.startsWith(prefix)) : rows;
        const objects: EdgeV2R2Object[] = [];
        const delimitedSet = new Set<string>();
        let truncated = false;
        let lastReturnedKey: string | undefined;

        for (const row of filtered) {
          if (delimiter) {
            const rest = row.k.slice(prefix.length);
            const delimIdx = rest.indexOf(delimiter);
            if (delimIdx !== -1) {
              const commonPrefix = prefix + rest.slice(0, delimIdx + delimiter.length);
              if (!delimitedSet.has(commonPrefix)) {
                if (objects.length + delimitedSet.size >= limit) {
                  truncated = true;
                  break;
                }
                delimitedSet.add(commonPrefix);
              }
              lastReturnedKey = row.k;
              continue;
            }
          }
          if (objects.length + delimitedSet.size >= limit) {
            truncated = true;
            break;
          }
          objects.push(buildObject(row, includeHttp, includeCustom));
          lastReturnedKey = row.k;
        }

        return {
          objects,
          truncated,
          ...(truncated && lastReturnedKey !== undefined
            ? { cursor: encodeCursor(lastReturnedKey) }
            : {}),
          delimitedPrefixes: [...delimitedSet].sort(),
        };
      },
    };
  };

  return {
    binding,

    close() {
      for (const h of handles.values()) {
        try {
          h.db.close();
        } catch {
          // Ignore
        }
      }
      handles.clear();
    },

    async create(ctx: PortContext): Promise<Observation> {
      openHandle(ctx.job.organization, ctx.job.resourceUid, true);
      return {
        observed: { exists: true },
        output: {
          bucketId: `bkt_${hashId(ctx.job.organization, ctx.job.resourceUid).slice(0, 16)}`,
        },
        observedAt: new Date(ctx.now()).toISOString(),
      };
    },

    async remove(ctx: PortContext): Promise<void> {
      const key = hashId(ctx.job.organization, ctx.job.resourceUid);
      const cached = handles.get(key);
      if (cached) {
        cached.db.close();
        handles.delete(key);
      }
      rmSync(bucketDir(ctx.job.organization, ctx.job.resourceUid), {
        recursive: true,
        force: true,
      });
    },

    async observe(organization: string, resource: Resource): Promise<Observation> {
      const handle = openHandle(organization, resource.uid, false);
      return {
        observed: { exists: handle !== null },
        output: handle
          ? { bucketId: `bkt_${hashId(organization, resource.uid).slice(0, 16)}` }
          : {},
        observedAt: new Date(now()).toISOString(),
      };
    },

    async exportIndex(organization, resourceUid, cursor, limit) {
      const handle = openHandle(organization, resourceUid, false);
      if (!handle) return null;
      const after = cursor !== null ? decodeCursor(cursor) : null;
      const rows = (after !== null
        ? handle.db
            .prepare("SELECT * FROM objects WHERE k > ? ORDER BY k ASC LIMIT ?")
            .all(after, limit + 1)
        : handle.db
            .prepare("SELECT * FROM objects ORDER BY k ASC LIMIT ?")
            .all(limit + 1)) as unknown as StoredMetaRow[];
      const hasMore = rows.length > limit;
      const slice = rows.slice(0, limit);
      const objects: BucketExportItem[] = slice.map((row) => {
        const httpMeta = JSON.parse(row.http_metadata) as Record<string, string>;
        const customMeta = JSON.parse(row.custom_metadata) as Record<string, string>;
        return {
          key: row.k,
          size: row.size,
          etag: `"${row.etag}"`,
          uploaded: new Date(row.uploaded_ms).toISOString(),
          httpMetadata: Object.keys(httpMeta).length > 0 ? httpMeta : null,
          customMetadata: Object.keys(customMeta).length > 0 ? customMeta : null,
        };
      });
      const last = slice.at(-1)?.k;
      return {
        objects,
        nextCursor: hasMore && last !== undefined ? encodeCursor(last) : null,
      };
    },

    async exportObject(organization, resourceUid, key): Promise<BucketExportObject | null> {
      const handle = openHandle(organization, resourceUid, false);
      if (!handle) return null;
      const row = handle.db.prepare("SELECT * FROM objects WHERE k = ?").get(key) as
        | StoredMetaRow
        | undefined;
      if (!row) return null;
      const bytes = new Uint8Array(
        readFileSync(resolveSafeBlobPath(handle.blobsDir, row.blob_file)),
      );
      const httpMeta = JSON.parse(row.http_metadata) as Record<string, string>;
      return {
        body: bytes,
        etag: `"${row.etag}"`,
        size: row.size,
        httpMetadata: Object.keys(httpMeta).length > 0 ? httpMeta : null,
      };
    },
  };
}
