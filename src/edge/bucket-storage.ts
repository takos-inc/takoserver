import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { get, put, remove, scan, type Store, type Transaction } from "../storage/transaction.ts";
import { BucketError, CHUNK_BYTES } from "./bucket-input.ts";
import type { CleanupPage, NamespaceAccess } from "./namespace-target.ts";
import type { R2BucketLike } from "./r2.ts";

export type BucketData = {
  store: Store;
  organization: string;
  uid: string;
  table: string;
  chunks: string;
  now: () => number;
  authorize: (access: NamespaceAccess) => Transaction<void>;
  remote?: Pick<R2BucketLike, "put" | "get" | "delete">;
  signal?: AbortSignal;
};
export type Segment = { id: string; size: number; etag: string };
export type Write = {
  destination: { key: string; uploadId?: string; partNumber?: number; options: unknown };
  next: number;
  size: number;
  expires: number;
};
type Chunk = { digest: string; size: number; inline?: string };
type Pending = { key: string; chunk: Chunk };
export const WRITE_IDLE_MS = 15 * 60 * 1000;
export const unavailable = () => new BucketError("backend_unavailable");
export const digest = (bytes: Uint8Array) => bytesToHex(sha256(bytes));
export const dataTable = (uid: string) => "edge-bucket-v1:" + uid;
export const chunksTable = (uid: string) => "edge-bucket-chunks:" + uid;
export const expireKey = (expires: number, key: string) =>
  "x:" + String(expires).padStart(16, "0") + ":" + key;

export function runBucket<T>(data: BucketData, access: NamespaceAccess, run: () => Transaction<T>) {
  return data.store.transact(data.organization, function* () {
    if (data.signal?.aborted) throw unavailable();
    yield* data.authorize(access);
    return yield* run();
  });
}

function encode(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x4000)
    text += String.fromCharCode(...bytes.subarray(i, i + 0x4000));
  return btoa(text);
}

function verified(body: Uint8Array, ref: Chunk): Uint8Array {
  if (body.length !== ref.size || digest(body) !== ref.digest) throw unavailable();
  return body;
}

function objectName(data: BucketData, key: string): string {
  return ["object-bucket-v1", data.organization, data.uid, key].join("/");
}

// Verify the exact immutable chunk, including size and digest. An absent object
// is not proof that a timed-out remote transfer will never arrive.
async function readRemote(data: BucketData, key: string, ref: Chunk): Promise<Uint8Array> {
  if (!data.remote) throw unavailable();
  const object = await data.remote.get(objectName(data, key));
  if (!object || ref.size > CHUNK_BYTES || ref.size < 1) throw unavailable();
  const bytes = new Uint8Array(ref.size);
  const reader = object.body.getReader();
  let offset = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      if (!(result.value instanceof Uint8Array) || offset + result.value.length > bytes.length)
        throw unavailable();
      bytes.set(result.value, offset);
      offset += result.value.length;
    }
    if (offset !== ref.size) throw unavailable();
    return verified(bytes, ref);
  } catch {
    void reader.cancel().catch(() => {});
    throw unavailable();
  } finally {
    reader.releaseLock();
  }
}

export async function readChunk(
  data: BucketData,
  segment: Segment,
  index: number,
  renew: () => Transaction<void>,
) {
  const key = segment.id + ":" + index;
  const ref = await runBucket(data, "read", function* () {
    yield* renew();
    return yield* get<Chunk>(data.chunks, key);
  });
  if (!ref || ref.size !== Math.min(CHUNK_BYTES, segment.size - index * CHUNK_BYTES))
    throw unavailable();
  if (ref.inline === undefined) return readRemote(data, key, ref);
  const raw = atob(ref.inline);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = raw.charCodeAt(i);
  return verified(bytes, ref);
}

function* advance(
  data: BucketData,
  id: string,
  key: string,
  index: number,
  chunk: Chunk,
): Transaction<void> {
  const row = yield* get<Write>(data.table, "w:" + id);
  if (!row || row.next !== index || row.size !== index * CHUNK_BYTES) throw unavailable();
  yield* put(data.chunks, key, chunk);
  yield* remove(data.table, expireKey(row.expires, "w:" + id));
  row.next++;
  row.size += chunk.size;
  row.expires = data.now() + WRITE_IDLE_MS;
  yield* put(data.table, "w:" + id, row);
  yield* put(data.table, expireKey(row.expires, "w:" + id), true);
}

export async function writeChunk(data: BucketData, id: string, index: number, bytes: Uint8Array) {
  const key = id + ":" + index;
  if (!bytes.length || bytes.length > CHUNK_BYTES) throw unavailable();
  const chunk: Chunk = { digest: digest(bytes), size: bytes.length };
  if (!data.remote) {
    chunk.inline = encode(bytes);
    return runBucket(data, "write", () => advance(data, id, key, index, chunk));
  }
  // Exactly one remote PUT is allowed for a new, unpredictable segment/index.
  // Its durable intent is separate from the application-visible commit.
  await runBucket(data, "write", function* () {
    const row = yield* get<Write>(data.table, "w:" + id);
    if (!row || row.next !== index || (yield* get(data.table, "p:" + id))) throw unavailable();
    yield* put(data.table, "p:" + id, { key, chunk } satisfies Pending);
  });
  await data.remote.put(objectName(data, key), bytes);
  await runBucket(data, "write", function* () {
    const pending = yield* get<Pending>(data.table, "p:" + id);
    if (pending?.key !== key) throw unavailable();
    yield* advance(data, id, key, index, chunk);
    yield* remove(data.table, "p:" + id);
  });
}

// The proof and every chunk share one execution owner. Cancelling this token
// serializes with the original commit, including after a lost response.
export function* abandon(data: BucketData, id: string): Transaction<void> {
  const row = yield* get<Write>(data.table, "w:" + id);
  if (!row) return;
  yield* remove(data.table, expireKey(row.expires, "w:" + id));
  yield* remove(data.table, "w:" + id);
  yield* put(data.table, "g:chunk:" + id, true);
}

function recoverRemote(data: BucketData, id: string, pending: Pending) {
  return async () => {
    await readRemote(data, pending.key, pending.chunk);
    await data.store.transact(data.organization, function* () {
      const live = yield* get<Pending>(data.table, "p:" + id);
      if (live?.key !== pending.key || live.chunk.digest !== pending.chunk.digest) return;
      // This action only reclaims an abandoned transfer. It can never
      // complete or repeat an application's put, even on an identical key.
      yield* abandon(data, id);
      yield* put(data.chunks, pending.key, pending.chunk);
      yield* put(data.table, "g:chunk:" + id, true);
      yield* remove(data.table, "p:" + id);
    });
  };
}

function* removeChunks(data: BucketData, prefix: string, limit: number): Transaction<CleanupPage> {
  // Inline rows are bounded to keep a single local read well below the
  // isolate memory ceiling even when a caller requests 255 cleanup rows.
  const rows = yield* scan<Chunk>(data.chunks, prefix, null, Math.min(limit, data.remote ? 64 : 4));
  if (!rows.length) return true;
  const external = rows.filter(({ value }) => value.inline === undefined);
  if (external.length) {
    return async () => {
      if (!data.remote) throw unavailable();
      await data.remote.delete(external.map(({ key }) => objectName(data, key)));
      await data.store.transact(data.organization, function* () {
        for (const { key } of external) yield* remove(data.chunks, key);
      });
    };
  }
  for (const { key } of rows) yield* remove(data.chunks, key);
  return false;
}

// The deletion fence is already held in the same transaction. Process all
// outstanding transfers before deleting metadata or reporting absence.
export function* removeBucketPage(data: BucketData, limit: number): Transaction<CleanupPage> {
  const [pending] = yield* scan<Pending>(data.table, "p:", null, 1);
  if (pending) return recoverRemote(data, pending.key.slice(2), pending.value);
  const chunks = yield* removeChunks(data, "", limit);
  if (chunks !== true) return chunks;
  const rows = yield* scan<unknown>(data.table, "", null, limit + 1);
  for (const { key } of rows.slice(0, limit)) yield* remove(data.table, key);
  return rows.length <= limit;
}

function* expire(data: BucketData, limit: number): Transaction<boolean> {
  const now = data.now();
  const rows = yield* scan(data.table, "x:", null, limit);
  let changed = false;
  for (const { key } of rows) {
    const expires = Number(key.slice(2, 18));
    if (expires > now) break;
    const ref = key.slice(19);
    if (ref.startsWith("w:")) {
      const row = yield* get<Write>(data.table, ref);
      if (row?.expires === expires) yield* abandon(data, ref.slice(2));
    } else yield* remove(data.table, ref);
    yield* remove(data.table, key);
    changed = true;
  }
  return changed;
}

export function* collectBucketPage(data: BucketData, limit: number): Transaction<CleanupPage> {
  const table = data.table;
  const expired = yield* expire(data, limit);
  const work = yield* scan(table, "g:", null, limit);
  for (const { key } of work) {
    const id = key.slice(key.lastIndexOf(":") + 1);
    if (key.startsWith("g:chunk:")) {
      const pending = yield* get<Pending>(table, "p:" + id);
      if (pending) return recoverRemote(data, id, pending);
      const result = yield* removeChunks(data, id + ":", limit);
      if (result !== true) return result;
    } else if (key.startsWith("g:upload:")) {
      const parts = yield* scan<Segment>(table, "part:" + id + ":", null, limit);
      for (const part of parts) {
        yield* put(table, "g:chunk:" + part.value.id, true);
        yield* remove(table, part.key);
      }
      if (parts.length === limit) return false;
    } else if (key.startsWith("g:manifest:")) {
      const readers = yield* scan<number>(table, "r:" + id + ":", null, limit);
      let active = false;
      for (const lease of readers) {
        if (lease.value > data.now()) active = true;
        else yield* remove(table, lease.key);
      }
      if (active) continue;
      if (readers.length === limit) return false;
      const manifest = yield* get<Segment[]>(table, "m:" + id);
      if (!manifest) throw unavailable();
      for (const segment of manifest.slice(0, limit))
        yield* put(table, "g:chunk:" + segment.id, true);
      if (manifest.length > limit) {
        yield* put(table, "m:" + id, manifest.slice(limit));
        return false;
      }
      yield* remove(table, "m:" + id);
    } else throw unavailable();
    yield* remove(table, key);
    return false;
  }
  return !expired && work.length === 0;
}
