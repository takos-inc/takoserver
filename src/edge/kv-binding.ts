import { canonical, identifier } from "../core/json.ts";
import { get, put, remove, type Store, scan, type Transaction } from "../storage/transaction.ts";
import { changeKvStorage, recordKvOperation } from "./kv-meter.ts";

const MAX_KEY_BYTES = 467;
const MAX_VALUE_BYTES = 26_214_400;
const MAX_METADATA_BYTES = 1024;
const MAX_METADATA_ENTRIES = 64;
const MAX_METADATA_KEY_BYTES = 256;
const MAX_METADATA_VALUE_SCALARS = 8192;
const MAX_TTL_SECONDS = 315_360_000;
const MAX_CURSOR_SCALARS = 4096;
const MAX_CURSOR_ROWS = 256;
const CURSOR_TTL_MS = 15 * 60 * 1000;
const CHUNK_BYTES = 32 * 1024;
const PAGE_SIZE = 256;

export type EdgeKvAccess = "read" | "write";
export type EdgeKvMetadata = Record<string, string>;
export type EdgeKvPutOptions = { metadata?: EdgeKvMetadata; expirationTtlSeconds?: number };
export type EdgeKvListOptions = { prefix?: string; limit?: number; cursor?: string };
export type EdgeKvListResult = {
  keys: { name: string }[];
  listComplete: boolean;
  cursor?: string;
};

export interface EdgeKvNamespaceBinding {
  get(key: string): Promise<ArrayBuffer | null>;
  getWithMetadata(key: string): Promise<{ value: ArrayBuffer; metadata?: EdgeKvMetadata } | null>;
  put(
    key: string,
    value: ArrayBuffer | ArrayBufferView | string,
    options?: EdgeKvPutOptions,
  ): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: EdgeKvListOptions): Promise<EdgeKvListResult>;
}

export type EdgeKvBindingOptions = {
  store: Store;
  organization: string;
  resourceUid: string;
  now: () => number;
  authorize: (access: EdgeKvAccess) => void | Transaction<void>;
};

type ValueRow = { chunks: number; metadata?: EdgeKvMetadata; expiresAt?: number };
type CursorRow = { prefix: string; after: string; expiresAt: number };

class BindingError extends Error {
  constructor(name: string) {
    super(name);
    this.name = name;
  }
}

class AuthorizationFailure extends Error {
  constructor(readonly original: unknown) {
    super("Binding authorization failed");
  }
}

function fail(name: string): never {
  throw new BindingError(name);
}

function typeError(message = "Invalid binding argument"): never {
  throw new TypeError(message);
}

function scalarString(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function keyId(value: string): string {
  return [...new TextEncoder().encode(value)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function decodeKeyId(value: string): string {
  const bytes = new Uint8Array(value.length / 2);
  for (let i = 0; i < bytes.length; i += 1)
    bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

function validateKey(value: unknown): string {
  if (typeof value !== "string") return typeError("key must be a string");
  if (!scalarString(value)) return typeError("key contains an unpaired surrogate");
  if (value.length === 0 || utf8Length(value) > MAX_KEY_BYTES) return fail("invalid_key");
  return value;
}

function bytesOf(value: unknown): Uint8Array {
  if (typeof value === "string") {
    if (!scalarString(value)) return typeError("value contains an unpaired surrogate");
    return new TextEncoder().encode(value);
  }
  if (value instanceof ArrayBuffer) {
    try {
      return new Uint8Array(value).slice();
    } catch {
      return typeError("detached ArrayBuffer");
    }
  }
  if (ArrayBuffer.isView(value)) {
    try {
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
    } catch {
      return typeError("detached ArrayBufferView");
    }
  }
  return typeError("value must be a string, ArrayBuffer, or ArrayBufferView");
}

function plainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function optionKeys(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (Reflect.ownKeys(value).some((key) => typeof key !== "string" || !allowed.includes(key)))
    typeError("unknown options key");
}

function validateMetadata(value: unknown): EdgeKvMetadata | undefined {
  if (value === undefined) return undefined;
  if (!plainObject(value)) return typeError("metadata must be a plain object");
  const keys = Object.keys(value);
  if (keys.length > MAX_METADATA_ENTRIES) return fail("metadata_too_large");
  const copy: EdgeKvMetadata = {};
  for (const key of keys) {
    const item = value[key];
    if (!scalarString(key)) return typeError("metadata key contains an unpaired surrogate");
    if (typeof item !== "string") return typeError("metadata values must be strings");
    if (!scalarString(item)) return typeError("metadata value contains an unpaired surrogate");
    if (
      utf8Length(key) > MAX_METADATA_KEY_BYTES ||
      Array.from(item).length > MAX_METADATA_VALUE_SCALARS
    )
      return fail("metadata_too_large");
    Object.defineProperty(copy, key, {
      value: item,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  if (utf8Length(canonical(copy)) > MAX_METADATA_BYTES) return fail("metadata_too_large");
  return copy;
}

function validatePutOptions(value: unknown): { metadata?: EdgeKvMetadata; ttl?: number } {
  if (value === undefined) return {};
  if (!plainObject(value)) return typeError("options must be a plain object");
  optionKeys(value, ["metadata", "expirationTtlSeconds"]);
  const metadata = validateMetadata(value.metadata);
  const ttl = value.expirationTtlSeconds;
  if (
    ttl !== undefined &&
    (typeof ttl !== "number" || !Number.isFinite(ttl) || !Number.isInteger(ttl))
  )
    return typeError("expirationTtlSeconds must be an integer");
  if (typeof ttl === "number" && (ttl < 60 || ttl > MAX_TTL_SECONDS)) return fail("invalid_ttl");
  return {
    ...(metadata === undefined ? {} : { metadata }),
    ...(typeof ttl === "number" ? { ttl } : {}),
  };
}

function validateListOptions(value: unknown): { prefix: string; limit: number; cursor?: string } {
  if (value === undefined) return { prefix: "", limit: 100 };
  if (!plainObject(value)) return typeError("options must be a plain object");
  optionKeys(value, ["prefix", "limit", "cursor"]);
  const prefix = value.prefix === undefined ? "" : value.prefix;
  if (typeof prefix !== "string") return typeError("prefix must be a string");
  if (!scalarString(prefix)) return typeError("prefix contains an unpaired surrogate");
  if (utf8Length(prefix) > MAX_KEY_BYTES) return fail("invalid_key");
  const limit = value.limit === undefined ? 100 : value.limit;
  if (typeof limit !== "number" || !Number.isFinite(limit) || !Number.isInteger(limit))
    return typeError("limit must be an integer");
  if (limit < 1 || limit > 1000) return fail("invalid_limit");
  const cursor = value.cursor;
  if (cursor !== undefined) {
    if (typeof cursor !== "string") return typeError("cursor must be a string");
    if (!scalarString(cursor)) return typeError("cursor contains an unpaired surrogate");
    if (cursor.length > MAX_CURSOR_SCALARS || !/^cur_[0-9a-f]{32}$/.test(cursor))
      return fail("invalid_cursor");
  }
  return { prefix, limit, ...(typeof cursor === "string" ? { cursor } : {}) };
}

function checkArity(args: readonly unknown[], min: number, max: number): void {
  if (args.length < min || args.length > max) typeError("unexpected argument count");
}

function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.length > CHUNK_BYTES) throw new Error("Oversized KV chunk");
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value: string, size: number): Uint8Array {
  const output = new Uint8Array(size);
  let offset = 0;
  const binary = atob(value);
  for (let i = 0; i < binary.length; i += 1) output[offset++] = binary.charCodeAt(i);
  if (offset !== size) throw new Error("Corrupt KV value chunks");
  return output;
}

function bufferOf(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer;
}

function* readBytes(bucket: string, id: string, chunks: number): Transaction<Uint8Array> {
  const storedSize = yield* get<number>(bucket, `s:${id}`);
  if (
    storedSize === null ||
    !Number.isSafeInteger(storedSize) ||
    storedSize < 0 ||
    storedSize > MAX_VALUE_BYTES ||
    chunks !== Math.ceil(storedSize / CHUNK_BYTES)
  )
    throw new Error("Invalid KV value size");
  const output = new Uint8Array(storedSize);
  let offset = 0;
  for (let i = 0; i < chunks; i += 1) {
    const part = yield* get<string>(bucket, `v:${id}:${String(i).padStart(4, "0")}`);
    if (typeof part !== "string") throw new Error("Missing KV value chunk");
    const decoded = base64ToBytes(part, Math.min(CHUNK_BYTES, output.length - offset));
    output.set(decoded, offset);
    offset += decoded.length;
  }
  if (offset !== output.length) throw new Error("Corrupt KV value chunks");
  return output;
}

function expiryKey(expiresAt: number, id: string): string {
  return `x:${String(expiresAt).padStart(16, "0")}:${id}`;
}

function* storedBytes(bucket: string, id: string): Transaction<number> {
  const storedSize = yield* get<number>(bucket, `s:${id}`);
  if (
    storedSize === null ||
    !Number.isSafeInteger(storedSize) ||
    storedSize < 0 ||
    storedSize > MAX_VALUE_BYTES
  )
    throw new Error("Invalid KV value size");
  return id.length / 2 + storedSize;
}

function* deleteValue(
  bucket: string,
  id: string,
  chunks: number,
  expiresAt?: number,
): Transaction<void> {
  if (
    !Number.isSafeInteger(chunks) ||
    chunks < 0 ||
    chunks > Math.ceil(MAX_VALUE_BYTES / CHUNK_BYTES)
  )
    throw new Error("Invalid KV chunk count");
  yield* remove(bucket, `k:${id}`);
  yield* remove(bucket, `s:${id}`);
  if (expiresAt !== undefined) yield* remove(bucket, expiryKey(expiresAt, id));
  for (let i = 0; i < chunks; i += 1)
    yield* remove(bucket, `v:${id}:${String(i).padStart(4, "0")}`);
}

function* getLiveRow(
  bucket: string,
  resourceUid: string,
  id: string,
  now: number,
): Transaction<ValueRow | null> {
  const row = yield* get<ValueRow>(bucket, `k:${id}`);
  if (!row) return null;
  if (row.expiresAt !== undefined && row.expiresAt <= now) {
    const entryBytes = yield* storedBytes(bucket, id);
    yield* changeKvStorage(resourceUid, now, { previous: entryBytes, next: 0 });
    yield* deleteValue(bucket, id, row.chunks, row.expiresAt);
    return null;
  }
  if (
    !Number.isSafeInteger(row.chunks) ||
    row.chunks < 0 ||
    row.chunks > Math.ceil(MAX_VALUE_BYTES / CHUNK_BYTES)
  )
    throw new Error("Invalid KV row");
  return row;
}

function* pruneCursors(
  bucket: string,
  now: number,
): Transaction<Array<{ key: string; row: CursorRow }>> {
  const active: Array<{ key: string; row: CursorRow }> = [];
  let after: string | null = null;
  while (true) {
    const page: Array<{ key: string; value: CursorRow }> = yield* scan<CursorRow>(
      bucket,
      "c:",
      after,
      PAGE_SIZE,
    );
    for (const item of page) {
      after = item.key;
      if (item.value.expiresAt <= now) yield* remove(bucket, item.key);
      else active.push({ key: item.key, row: item.value });
    }
    if (page.length < PAGE_SIZE) break;
  }
  return active;
}

function* issueCursor(
  bucket: string,
  prefix: string,
  after: string,
  now: number,
): Transaction<string> {
  const active = yield* pruneCursors(bucket, now);
  if (active.length >= MAX_CURSOR_ROWS) {
    active.sort((a, b) => a.row.expiresAt - b.row.expiresAt);
    const oldest = active[0];
    if (oldest) yield* remove(bucket, oldest.key);
  }
  const token = `cur_${crypto.randomUUID().replaceAll("-", "")}`;
  yield* put(bucket, `c:${token}`, {
    prefix,
    after,
    expiresAt: now + CURSOR_TTL_MS,
  } satisfies CursorRow);
  return token;
}

function* listNames(
  bucket: string,
  prefix: string,
  afterName: string | null,
  limit: number,
  now: number,
): Transaction<{ names: string[]; more: boolean; last: string | null }> {
  const scanPrefix = `k:${keyId(prefix)}`;
  let scanAfter: string | null = afterName === null ? null : `k:${keyId(afterName)}`;
  const names: string[] = [];
  let more = false;
  while (names.length <= limit) {
    const page = yield* scan<ValueRow>(bucket, scanPrefix, scanAfter, PAGE_SIZE);
    if (page.length === 0) break;
    for (const item of page) {
      scanAfter = item.key;
      // Listing does not load values or delete large expired values.
      if (item.value.expiresAt === undefined || item.value.expiresAt > now) {
        names.push(decodeKeyId(item.key.slice(2)));
        if (names.length > limit) {
          more = true;
          break;
        }
      }
    }
    if (more || page.length < PAGE_SIZE) break;
  }
  if (more) names.pop();
  return { names, more, last: names.at(-1) ?? afterName };
}

function isIterator(value: unknown): value is Transaction<void> {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { next?: unknown }).next === "function"
  );
}

/**
 * Local portable EdgeKVNamespace v1 binding over a dedicated Store. This engine is a local
 * conformance aid; it does not claim Cloudflare replication or production EdgeKV integration.
 */
export function createEdgeKvBinding(options: EdgeKvBindingOptions): EdgeKvNamespaceBinding {
  const { store, organization, resourceUid, now, authorize } = options;
  if (
    !store ||
    typeof store.transact !== "function" ||
    !identifier(organization) ||
    !identifier(resourceUid) ||
    typeof now !== "function" ||
    typeof authorize !== "function"
  )
    throw new TypeError("Invalid EdgeKV binding options");
  const bucket = `edge-kv-v1:${resourceUid}`;

  async function transact<T>(access: EdgeKvAccess, run: () => Transaction<T>): Promise<T> {
    try {
      return await store.transact(organization, () =>
        (function* () {
          try {
            const check = authorize(access);
            if (isIterator(check)) yield* check;
            else if (check !== undefined)
              typeError("authorize must be synchronous or return a transaction");
          } catch (error) {
            throw new AuthorizationFailure(error);
          }
          return yield* run();
        })(),
      );
    } catch (error) {
      if (error instanceof AuthorizationFailure) throw error.original;
      if (error instanceof BindingError || error instanceof TypeError) throw error;
      return fail("backend_unavailable");
    }
  }

  return {
    async get(...args: [key: string]): Promise<ArrayBuffer | null> {
      checkArity(args, 1, 1);
      const key = validateKey(args[0]);
      const id = keyId(key);
      const result = await transact("read", function* () {
        const currentTime = now();
        const row = yield* getLiveRow(bucket, resourceUid, id, currentTime);
        yield* recordKvOperation(resourceUid, currentTime, "read");
        if (!row) return null;
        return yield* readBytes(bucket, id, row.chunks);
      });
      return result === null ? null : bufferOf(result);
    },

    async getWithMetadata(
      ...args: [key: string]
    ): Promise<{ value: ArrayBuffer; metadata?: EdgeKvMetadata } | null> {
      checkArity(args, 1, 1);
      const key = validateKey(args[0]);
      const id = keyId(key);
      const result = await transact("read", function* () {
        const currentTime = now();
        const row = yield* getLiveRow(bucket, resourceUid, id, currentTime);
        yield* recordKvOperation(resourceUid, currentTime, "read");
        if (!row) return null;
        const value = yield* readBytes(bucket, id, row.chunks);
        return { value, ...(row.metadata === undefined ? {} : { metadata: row.metadata }) };
      });
      return result === null ? null : { ...result, value: bufferOf(result.value) };
    },

    async put(
      ...args: [
        key: string,
        value: ArrayBuffer | ArrayBufferView | string,
        options?: EdgeKvPutOptions,
      ]
    ): Promise<void> {
      checkArity(args, 2, 3);
      const key = validateKey(args[0]);
      const bytes = bytesOf(args[1]);
      if (bytes.byteLength > MAX_VALUE_BYTES) fail("value_too_large");
      const putOptions = validatePutOptions(args[2]);
      const id = keyId(key);
      await transact("write", function* () {
        const currentTime = now();
        const old = yield* get<ValueRow>(bucket, `k:${id}`);
        const oldBytes = old ? yield* storedBytes(bucket, id) : 0;
        const nextBytes = id.length / 2 + bytes.byteLength;
        yield* changeKvStorage(resourceUid, currentTime, {
          previous: oldBytes,
          next: nextBytes,
        });
        yield* recordKvOperation(resourceUid, currentTime, "write");
        if (old) yield* deleteValue(bucket, id, old.chunks, old.expiresAt);
        const chunks = Math.ceil(bytes.byteLength / CHUNK_BYTES);
        for (let i = 0; i < chunks; i += 1) {
          const part = bytes.subarray(
            i * CHUNK_BYTES,
            Math.min((i + 1) * CHUNK_BYTES, bytes.byteLength),
          );
          yield* put(bucket, `v:${id}:${String(i).padStart(4, "0")}`, bytesToBase64(part));
        }
        yield* put(bucket, `s:${id}`, bytes.byteLength);
        const expiresAt =
          putOptions.ttl === undefined ? undefined : currentTime + putOptions.ttl * 1000;
        const row: ValueRow = {
          chunks,
          ...(putOptions.metadata === undefined ? {} : { metadata: putOptions.metadata }),
          ...(expiresAt === undefined ? {} : { expiresAt }),
        };
        yield* put(bucket, `k:${id}`, row);
        if (expiresAt !== undefined) yield* put(bucket, expiryKey(expiresAt, id), true);
      });
    },

    async delete(...args: [key: string]): Promise<void> {
      checkArity(args, 1, 1);
      const key = validateKey(args[0]);
      const id = keyId(key);
      await transact("write", function* () {
        const currentTime = now();
        const row = yield* get<ValueRow>(bucket, `k:${id}`);
        if (row) {
          const oldBytes = yield* storedBytes(bucket, id);
          yield* changeKvStorage(resourceUid, currentTime, { previous: oldBytes, next: 0 });
          yield* deleteValue(bucket, id, row.chunks, row.expiresAt);
        }
        yield* recordKvOperation(resourceUid, currentTime, "delete");
      });
    },

    async list(...args: [options?: EdgeKvListOptions]): Promise<EdgeKvListResult> {
      checkArity(args, 0, 1);
      const listOptions = validateListOptions(args[0]);
      return transact("read", function* () {
        const currentTime = now();
        let after: string | null = null;
        if (listOptions.cursor !== undefined) {
          const row = yield* get<CursorRow>(bucket, `c:${listOptions.cursor}`);
          if (!row || row.expiresAt <= currentTime || row.prefix !== listOptions.prefix) {
            return fail("invalid_cursor");
          }
          after = row.after;
        }
        yield* recordKvOperation(resourceUid, currentTime, "list");
        const page = yield* listNames(
          bucket,
          listOptions.prefix,
          after,
          listOptions.limit,
          currentTime,
        );
        if (!page.more) return { keys: page.names.map((name) => ({ name })), listComplete: true };
        const cursor = yield* issueCursor(bucket, listOptions.prefix, page.last ?? "", currentTime);
        return { keys: page.names.map((name) => ({ name })), listComplete: false, cursor };
      });
    },
  };
}

export type KvExpireSweepResult = {
  removed: number;
  freedBytes: number;
  complete: boolean;
};

/** Remove at most `limit` expired KV entries and record the freed storage bytes atomically. */
export function* collectExpiredEdgeKvPage(
  resourceUid: string,
  now: number,
  limit = 64,
): Transaction<KvExpireSweepResult> {
  if (
    !identifier(resourceUid) ||
    !Number.isSafeInteger(now) ||
    now < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > PAGE_SIZE - 1
  )
    throw new RangeError("Invalid KV expiry sweep arguments");
  const bucket = `edge-kv-v1:${resourceUid}`;
  const rows = yield* scan<boolean>(bucket, "x:", null, limit + 1);
  let processed = 0;
  let removed = 0;
  let freedBytes = 0;
  let complete = true;
  for (const item of rows) {
    const stamp = item.key.slice(2, 18);
    if (item.key.length <= 19 || item.key[18] !== ":" || !/^[0-9]{16}$/.test(stamp))
      throw new Error("Invalid KV expiry key");
    const expiresAt = Number(stamp);
    if (
      !Number.isSafeInteger(expiresAt) ||
      expiresAt < 0 ||
      String(expiresAt).padStart(16, "0") !== stamp
    )
      throw new Error("Invalid KV expiry key");
    if (expiresAt > now) break;
    if (processed >= limit) {
      complete = false;
      break;
    }
    const id = item.key.slice(19);
    const row = yield* get<ValueRow>(bucket, `k:${id}`);
    if (row && row.expiresAt === expiresAt && row.expiresAt <= now) {
      const entryBytes = yield* storedBytes(bucket, id);
      yield* deleteValue(bucket, id, row.chunks, row.expiresAt);
      removed += 1;
      freedBytes += entryBytes;
    } else {
      yield* remove(bucket, item.key);
    }
    processed += 1;
  }
  if (freedBytes > 0) {
    yield* changeKvStorage(resourceUid, now, { previous: freedBytes, next: 0 });
  }
  return { removed, freedBytes, complete };
}

export function collectExpiredEdgeKv(
  store: Store,
  organization: string,
  resourceUid: string,
  now: number,
  limit = 64,
): Promise<KvExpireSweepResult> {
  if (!store || typeof store.transact !== "function" || !identifier(organization))
    throw new TypeError("Invalid KV expiry sweep scope");
  return store.transact(organization, () => collectExpiredEdgeKvPage(resourceUid, now, limit));
}

/** Remove at most `limit` backing rows for a namespace; call again while false is returned. */
export function* removeEdgeKvPage(resourceUid: string, limit: number): Transaction<boolean> {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(resourceUid) ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > PAGE_SIZE - 1
  )
    throw new RangeError("cleanup limit must be between 1 and 255");
  const bucket = `edge-kv-v1:${resourceUid}`;
  const rows = yield* scan<unknown>(bucket, "", null, limit + 1);
  for (const row of rows.slice(0, limit)) yield* remove(bucket, row.key);
  return rows.length <= limit;
}
