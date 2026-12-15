import { canonical } from "../core/json.ts";
import { get, put, remove, type Transaction } from "../storage/transaction.ts";
import {
  type BucketCall,
  BucketError,
  CHUNK_BYTES,
  type Head,
  type ObjectBucketBinding,
  parseBucketCall,
  stageBucketBody,
} from "./bucket-input.ts";
import { recordBucketOperation } from "./bucket-meter.ts";
import { checkCondition, current, getObject, listObjects, replace } from "./bucket-objects.ts";
import {
  abandon,
  type BucketData,
  digest,
  expireKey,
  runBucket,
  type Segment,
  unavailable,
  WRITE_IDLE_MS,
  type Write,
  writeChunk,
} from "./bucket-storage.ts";

type Upload = { key: string; contentType?: string };
type Ingest = Extract<BucketCall, { method: "put" | "uploadPart" }>;
type Completion = Extract<BucketCall, { method: "completeMultipartUpload" }>;
const partKey = (uploadId: string, number: number) => "part:" + uploadId + ":" + number;
const token = /^[a-f0-9-]{36}$/;
const maxBytes = 5_368_709_120;
const minimum = 5_242_880;

function* upload(data: BucketData, key: string, uploadId: string): Transaction<Upload> {
  const row = token.test(uploadId) ? yield* get<Upload>(data.table, "u:" + uploadId) : null;
  if (!row || row.key !== key) throw new BucketError("upload_not_found");
  return row;
}

function* discardUpload(data: BucketData, id: string): Transaction<void> {
  yield* remove(data.table, "u:" + id);
  yield* put(data.table, "g:upload:" + id, true);
}

function* complete(
  data: BucketData,
  call: Completion,
): Transaction<{ etag: string; size: number }> {
  const { key, uploadId, parts } = call;
  const { contentType } = yield* upload(data, key, uploadId);
  const segments: Segment[] = [];
  let size = 0;
  for (const part of parts) {
    const ref = partKey(uploadId, part.partNumber);
    const stored = yield* get<Segment>(data.table, ref);
    if (
      !stored ||
      stored.etag !== part.etag ||
      (segments.length < parts.length - 1 &&
        (stored.size < minimum || (segments.length > 0 && stored.size !== segments[0]?.size)))
    )
      throw new BucketError("invalid_part");
    size += stored.size;
    if (size > maxBytes) throw new BucketError("value_too_large");
    segments.push(stored);
    // A rejected completion rolls back all transfers of ownership.
    yield* remove(data.table, ref);
  }
  const partsDigest = canonical(segments.map(({ etag, size }) => [etag, size]));
  const etag = "multipart-" + digest(new TextEncoder().encode(partsDigest));
  const head = {
    manifest: crypto.randomUUID(),
    etag,
    size,
    contentType,
    uploadedAtMillis: data.now(),
  };
  yield* replace(data, key, { head, segments });
  yield* recordBucketOperation(data.uid, head.uploadedAtMillis, "completeMultipartUpload");
  yield* discardUpload(data, uploadId);
  return { etag, size };
}

async function ingest(data: BucketData, call: Ingest) {
  const { key, options } = call;
  const id = crypto.randomUUID();
  const destination = {
    key,
    options,
    ...(call.method === "uploadPart"
      ? { uploadId: call.uploadId, partNumber: call.partNumber }
      : {}),
  };
  const table = data.table;
  await runBucket(data, "write", function* () {
    if (call.method === "uploadPart") yield* upload(data, key, call.uploadId);
    const expires = data.now() + WRITE_IDLE_MS;
    yield* put(table, "w:" + id, { destination, next: 0, size: 0, expires } satisfies Write);
    yield* put(table, expireKey(expires, "w:" + id), true);
  });
  try {
    const result = await stageBucketBody(
      call,
      (index, bytes) => writeChunk(data, id, index, bytes),
      data.signal,
    );
    const { size, etag } = result;
    const segment = { id, size, etag };
    await runBucket(data, "write", function* () {
      const row = yield* get<Write>(table, "w:" + id);
      if (
        !row ||
        row.next !== Math.ceil(size / CHUNK_BYTES) ||
        row.size !== size ||
        canonical(row.destination) !== canonical(destination) ||
        (yield* get(table, "p:" + id))
      )
        throw unavailable();
      if (call.method === "put") {
        checkCondition(yield* current(data, key), call.options);
        const at = data.now();
        const head = {
          manifest: id,
          etag,
          size,
          contentType: call.options.contentType,
          uploadedAtMillis: at,
        };
        yield* replace(data, key, { head, segments: [segment] });
        yield* recordBucketOperation(data.uid, at, "put");
      } else {
        yield* upload(data, key, call.uploadId);
        const part = partKey(call.uploadId, call.partNumber);
        const prior = yield* get<Segment>(table, part);
        if (prior) yield* put(table, "g:chunk:" + prior.id, true);
        yield* put(table, part, segment);
        yield* recordBucketOperation(data.uid, data.now(), "uploadPart");
      }
      // The same linearization point consumes the sole publish token and
      // records the original result. No second writer can re-use the token.
      yield* remove(table, "w:" + id);
      yield* remove(table, expireKey(row.expires, "w:" + id));
      yield* put(table, "z:" + id, { destination, segment });
      yield* put(table, expireKey(data.now() + WRITE_IDLE_MS, "z:" + id), true);
    });
    return result;
  } catch (error) {
    // If the commit won, no write token remains and this does nothing. If
    // cancellation wins first, later commits cannot find the required token.
    await data.store.transact(data.organization, () => abandon(data, id)).catch(() => {});
    throw error;
  }
}

function safe<T>(op: () => Promise<T>): Promise<T> {
  return op().catch((error: unknown) => {
    if (error instanceof BucketError) throw error;
    throw unavailable();
  });
}

function parse<M extends BucketCall["method"]>(method: M, args: readonly unknown[]) {
  return parseBucketCall(method, args) as Extract<BucketCall, { method: M }>;
}

export function bucketBinding(data: BucketData): ObjectBucketBinding {
  return {
    async head(...args) {
      const { key } = parse("head", args);
      return safe(() =>
        runBucket(data, "read", function* (): Transaction<Head | null> {
          yield* recordBucketOperation(data.uid, data.now(), "head");
          const found = yield* current(data, key);
          if (!found) return null;
          const { manifest: _manifest, ...head } = found;
          return head;
        }),
      );
    },
    async get(...args) {
      const { key, options } = parse("get", args);
      return safe(() => getObject(data, key, options));
    },
    async put(...args) {
      const call = parse("put", args);
      return safe(() => ingest(data, call));
    },
    async delete(...args) {
      const { key } = parse("delete", args);
      return safe(() =>
        runBucket(data, "write", function* () {
          const at = data.now();
          yield* replace(data, key, undefined, at);
          yield* recordBucketOperation(data.uid, at, "delete");
        }),
      );
    },
    async list(...args) {
      const { options } = parse("list", args);
      return safe(() => runBucket(data, "read", () => listObjects(data, options)));
    },
    async createMultipartUpload(...args) {
      const { key, options } = parse("createMultipartUpload", args);
      const uploadId = crypto.randomUUID();
      return safe(() =>
        runBucket(data, "write", function* () {
          yield* put(data.table, "u:" + uploadId, { key, ...options } satisfies Upload);
          yield* recordBucketOperation(data.uid, data.now(), "createMultipartUpload");
          return { uploadId };
        }),
      );
    },
    async uploadPart(...args) {
      const call = parse("uploadPart", args);
      const { etag } = await safe(() => ingest(data, call));
      return { etag, partNumber: call.partNumber };
    },
    async completeMultipartUpload(...args) {
      const call = parse("completeMultipartUpload", args);
      return safe(() => runBucket(data, "write", () => complete(data, call)));
    },
    async abortMultipartUpload(...args) {
      const { key, uploadId } = parse("abortMultipartUpload", args);
      return safe(() =>
        runBucket(data, "write", function* () {
          yield* upload(data, key, uploadId);
          yield* discardUpload(data, uploadId);
          yield* recordBucketOperation(data.uid, data.now(), "abortMultipartUpload");
        }),
      );
    },
  };
}
