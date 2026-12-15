import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { get, put, remove, scan, type Transaction } from "../storage/transaction.ts";
import {
  BucketError,
  CHUNK_BYTES,
  type GetOptions,
  type Head,
  type ListOptions,
  type ObjectBody,
  type Page,
} from "./bucket-input.ts";
import { changeBucketStorage, recordBucketOperation } from "./bucket-meter.ts";
import {
  type BucketData,
  expireKey,
  readChunk,
  runBucket,
  type Segment,
  unavailable,
} from "./bucket-storage.ts";

type StoredHead = Head & { manifest: string };
type Cursor = { prefix: string; delimiter?: string; after: string; expires: number };
const lifetime = 15 * 60 * 1000;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const headKey = (key: string) => "o:" + bytesToHex(encoder.encode(key));

export function* current(data: BucketData, key: string): Transaction<StoredHead | null> {
  return yield* get<StoredHead>(data.table, headKey(key));
}

export function* replace(
  data: BucketData,
  key: string,
  next?: { head: StoredHead; segments: Segment[] },
  at?: number,
): Transaction<void> {
  const prior = yield* current(data, key);
  yield* changeBucketStorage(data.uid, next?.head.uploadedAtMillis ?? at ?? data.now(), {
    previous: prior ? prior.size : 0,
    next: next ? next.head.size : 0,
  });
  if (prior) yield* put(data.table, "g:manifest:" + prior.manifest, true);
  if (!next) {
    yield* remove(data.table, headKey(key));
    return;
  }
  yield* put(data.table, "m:" + next.head.manifest, next.segments);
  yield* put(data.table, headKey(key), next.head);
}

export function checkCondition(head: Head | null, options: GetOptions) {
  const { ifMatch, ifNoneMatch } = options;
  if (
    (ifMatch !== undefined && (!head || (ifMatch !== "*" && head.etag !== ifMatch))) ||
    (ifNoneMatch !== undefined && head && (ifNoneMatch === "*" || head.etag === ifNoneMatch))
  ) {
    throw new BucketError("precondition_failed");
  }
}

export function* listObjects(data: BucketData, options: ListOptions): Transaction<Page> {
  const { prefix = "", delimiter, limit = 100, cursor } = options;
  let after: string | null = null;
  if (cursor !== undefined) {
    const saved = /^[a-f0-9-]{36}$/.test(cursor)
      ? yield* get<Cursor>(data.table, "c:" + cursor)
      : null;
    if (
      !saved ||
      saved.prefix !== prefix ||
      saved.delimiter !== delimiter ||
      saved.expires <= data.now()
    )
      throw new BucketError("invalid_cursor");
    after = saved.after;
  }
  yield* recordBucketOperation(data.uid, data.now(), "list");
  const page: Page = {
    objects: [],
    truncated: false,
    ...(delimiter === undefined ? {} : { prefixes: [] }),
  };
  const start = headKey(prefix);
  let count = 0;
  for (;;) {
    const rows: { key: string; value: StoredHead }[] = yield* scan<StoredHead>(
      data.table,
      start,
      after,
      Math.min(64, limit - count + 1),
    );
    if (!rows.length) return page;
    for (const row of rows) {
      if (after !== null && row.key <= after) continue;
      if (count === limit) {
        const id = crypto.randomUUID();
        const expires = data.now() + lifetime;
        if (!after) throw unavailable();
        yield* put(data.table, "c:" + id, { prefix, delimiter, after, expires } satisfies Cursor);
        yield* put(data.table, expireKey(expires, "c:" + id), true);
        return { ...page, truncated: true, cursor: id };
      }
      const key = decoder.decode(hexToBytes(row.key.slice(2)));
      const at = delimiter === undefined ? -1 : key.indexOf(delimiter, prefix.length);
      if (delimiter !== undefined && at !== -1) {
        const common = key.slice(0, at + delimiter.length);
        page.prefixes?.push(common);
        // g sorts after every hex digit, so skip even very large subtrees
        // with one indexed seek and never split a prefix across pages.
        after = headKey(common) + "g";
      } else {
        const { size, etag, uploadedAtMillis } = row.value;
        page.objects.push({
          key,
          size,
          etag,
          ...(uploadedAtMillis === undefined ? {} : { uploadedAtMillis }),
        });
        after = row.key;
      }
      count++;
    }
  }
}

type Snapshot = {
  head: StoredHead;
  segments: Segment[];
  lease: string;
  offset: number;
  length: number;
};
function* acquire(
  data: BucketData,
  key: string,
  options: GetOptions,
): Transaction<Snapshot | null> {
  const head = yield* current(data, key);
  if (!head) {
    yield* recordBucketOperation(data.uid, data.now(), "get");
    return null;
  }
  checkCondition(head, options);
  const offset = options.range?.offset ?? 0;
  if (options.range && offset >= head.size) throw new BucketError("range_not_satisfiable");
  const length = Math.min(head.size - offset, options.range?.length ?? head.size);
  const segments = yield* get<Segment[]>(data.table, "m:" + head.manifest);
  if (!segments?.length || segments.reduce((sum, item) => sum + item.size, 0) !== head.size)
    throw unavailable();
  const at = data.now();
  const lease = "r:" + head.manifest + ":" + crypto.randomUUID();
  if (length) yield* put(data.table, lease, at + lifetime);
  yield* recordBucketOperation(data.uid, at, "get");
  return { head, segments, lease, offset, length };
}

function reader(data: BucketData, snapshot: Snapshot): ReadableStream<Uint8Array> {
  const { lease, segments, offset, length } = snapshot;
  let position = offset;
  let remaining = length;
  let index = 0;
  let closed = false;
  const release = async () => {
    if (closed) return;
    closed = true;
    if (length)
      await data.store.transact(data.organization, () => remove(data.table, lease)).catch(() => {});
  };
  function* renew(): Transaction<void> {
    const now = data.now();
    const deadline = yield* get<number>(data.table, lease);
    if (closed || !deadline || deadline <= now) throw unavailable();
    yield* put(data.table, lease, now + lifetime);
  }
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (closed) return;
        try {
          if (remaining > 0) {
            for (;;) {
              const current = segments[index];
              if (!current || position < current.size) break;
              position -= current.size;
              index++;
            }
            const segment = segments[index];
            if (!segment) throw unavailable();
            const bytes = await readChunk(data, segment, Math.floor(position / CHUNK_BYTES), renew);
            if (closed) return;
            const from = position % CHUNK_BYTES;
            const size = Math.min(remaining, bytes.length - from);
            if (size < 1) throw unavailable();
            controller.enqueue(bytes.subarray(from, from + size));
            remaining -= size;
            position += size;
          }
          if (remaining === 0) {
            controller.close();
            await release();
          }
        } catch {
          if (!closed) controller.error(unavailable());
          await release();
        }
      },
      cancel: release,
    },
    { highWaterMark: 0 },
  );
}

export async function getObject(
  data: BucketData,
  key: string,
  options: GetOptions,
): Promise<ObjectBody | null> {
  const snapshot = await runBucket(data, "read", () => acquire(data, key, options));
  if (!snapshot) return null;
  const {
    offset,
    length,
    head: { size, etag, contentType },
  } = snapshot;
  return {
    body: reader(data, snapshot),
    size,
    etag,
    partial: options.range !== undefined,
    ...(options.range ? { range: { offset, length } } : {}),
    ...(contentType === undefined ? {} : { contentType }),
  };
}
