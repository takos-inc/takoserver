import { sha256 } from "@noble/hashes/sha2.js";

export const CHUNK_BYTES = 512 * 1024;
const MAX_KEY_BYTES = 979;
const MAX_OBJECT_BYTES = 5_368_709_120;
const MAX_PUT_BYTES = 314_572_800;
type Range = { offset: number; length?: number };
export type GetOptions = { ifMatch?: string; ifNoneMatch?: string; range?: Range };
export type PutOptions = {
  contentLength?: number;
  contentType?: string;
  ifMatch?: string;
  ifNoneMatch?: "*";
};
export type ListOptions = { prefix?: string; cursor?: string; delimiter?: string; limit?: number };
export type Head = { etag: string; size: number; contentType?: string; uploadedAtMillis?: number };
export type ObjectBody = {
  body: ReadableStream<Uint8Array>;
  etag: string;
  size: number;
  partial: boolean;
  range?: Range;
  contentType?: string;
};
export type Page = {
  objects: { key: string; etag: string; size: number; uploadedAtMillis?: number }[];
  prefixes?: string[];
  truncated: boolean;
  cursor?: string;
};
export type Part = { partNumber: number; etag: string };
type Body = string | ArrayBuffer | ReadableStream<Uint8Array>;
export type ObjectBucketBinding = {
  head(key: string): Promise<Head | null>;
  get(key: string, options?: GetOptions): Promise<ObjectBody | null>;
  put(key: string, body: Body, options?: PutOptions): Promise<{ etag: string; size: number }>;
  delete(key: string): Promise<void>;
  list(options?: ListOptions): Promise<Page>;
  createMultipartUpload(
    key: string,
    options?: { contentType?: string },
  ): Promise<{ uploadId: string }>;
  uploadPart(
    key: string,
    uploadId: string,
    partNumber: number,
    body: Body,
    options?: { contentLength?: number },
  ): Promise<{ etag: string; partNumber: number }>;
  completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: Part[],
  ): Promise<{ etag: string; size: number }>;
  abortMultipartUpload(key: string, uploadId: string): Promise<void>;
};
export class BucketError extends Error {
  constructor(code: string) {
    super(code);
    this.name = code;
  }
}
export type BucketCall =
  | { method: "head"; key: string }
  | { method: "get"; key: string; options: GetOptions }
  | {
      method: "put";
      key: string;
      body: Uint8Array | ReadableStream<Uint8Array>;
      options: PutOptions;
    }
  | { method: "delete"; key: string }
  | { method: "list"; options: ListOptions }
  | { method: "createMultipartUpload"; key: string; options: { contentType?: string } }
  | {
      method: "uploadPart";
      key: string;
      uploadId: string;
      partNumber: number;
      body: Uint8Array | ReadableStream<Uint8Array>;
      options: { contentLength?: number };
    }
  | { method: "completeMultipartUpload"; key: string; uploadId: string; parts: readonly Part[] }
  | { method: "abortMultipartUpload"; key: string; uploadId: string };

const own = (object: object, name: string) => Object.hasOwn(object, name);
const chars = (value: string) => Array.from(value).length;
function scalar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}
const textIn = (value: unknown, min: number, max: number): value is string =>
  typeof value === "string" && chars(value) >= min && chars(value) <= max;
const plain = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === "object" &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
function closed(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!plain(value)) throw new TypeError("invalid object");
  const copy: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !keys.includes(key)) throw new TypeError("unknown field");
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor)) throw new TypeError("accessor field");
    copy[key] = descriptor.value;
  }
  return copy;
}
function opts(value: unknown, keys: readonly string[]): Record<string, unknown> {
  return value === undefined ? {} : closed(value, keys);
}
function count(args: readonly unknown[], min: number, max = min): void {
  if (args.length < min || args.length > max) throw new TypeError("invalid arguments");
}
function key(value: unknown): string {
  if (typeof value !== "string") throw new TypeError("invalid key type");
  const bytes = new TextEncoder().encode(value).byteLength;
  if (!scalar(value) || bytes < 1 || bytes > MAX_KEY_BYTES) throw new BucketError("invalid_key");
  return value;
}
function uploadId(value: unknown): string {
  if (typeof value !== "string") throw new TypeError("invalid uploadId");
  return value;
}
function lengthOf(source: Record<string, unknown>): number | undefined {
  if (!own(source, "contentLength")) return undefined;
  const value = source.contentLength;
  if (typeof value !== "number") throw new TypeError("invalid contentLength type");
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_OBJECT_BYTES)
    throw new BucketError("invalid_body");
  return value;
}
function contentType(source: Record<string, unknown>): string | undefined {
  if (!own(source, "contentType")) return undefined;
  if (!textIn(source.contentType, 1, 256)) throw new TypeError("invalid contentType");
  return source.contentType;
}
function etag(value: unknown): string {
  if (!textIn(value, 1, 256)) throw new TypeError("invalid ETag");
  return value;
}
function getOpts(value: unknown): GetOptions {
  const source = opts(value, ["ifMatch", "ifNoneMatch", "range"]);
  if (own(source, "ifMatch") && own(source, "ifNoneMatch"))
    throw new TypeError("conflicting conditions");
  const result: GetOptions = {};
  if (own(source, "ifMatch")) result.ifMatch = etag(source.ifMatch);
  if (own(source, "ifNoneMatch")) result.ifNoneMatch = etag(source.ifNoneMatch);
  if (own(source, "range")) {
    const range = closed(source.range, ["offset", "length"]);
    if (
      !own(range, "offset") ||
      !Number.isInteger(range.offset) ||
      (range.offset as number) < 0 ||
      (range.offset as number) > MAX_OBJECT_BYTES
    )
      throw new TypeError("invalid range offset");
    const normalized: Range = { offset: range.offset as number };
    if (own(range, "length")) {
      if (
        !Number.isInteger(range.length) ||
        (range.length as number) < 1 ||
        (range.length as number) > MAX_OBJECT_BYTES
      )
        throw new TypeError("invalid range length");
      normalized.length = range.length as number;
    }
    result.range = Object.freeze(normalized);
  }
  return Object.freeze(result);
}
function putOpts(value: unknown): PutOptions {
  const source = opts(value, ["contentLength", "contentType", "ifMatch", "ifNoneMatch"]);
  if (own(source, "ifMatch") && own(source, "ifNoneMatch"))
    throw new TypeError("conflicting conditions");
  const result: PutOptions = {};
  const length = lengthOf(source);
  if (length !== undefined) result.contentLength = length;
  const type = contentType(source);
  if (type !== undefined) result.contentType = type;
  if (own(source, "ifMatch")) result.ifMatch = etag(source.ifMatch);
  if (own(source, "ifNoneMatch")) {
    if (source.ifNoneMatch !== "*") throw new TypeError("invalid ifNoneMatch");
    result.ifNoneMatch = "*";
  }
  return Object.freeze(result);
}
function listOpts(value: unknown): ListOptions {
  const source = opts(value, ["prefix", "cursor", "delimiter", "limit"]);
  const result: ListOptions = {};
  if (own(source, "prefix")) {
    if (
      typeof source.prefix !== "string" ||
      !scalar(source.prefix) ||
      new TextEncoder().encode(source.prefix).byteLength > MAX_KEY_BYTES
    )
      throw new TypeError("invalid prefix");
    result.prefix = source.prefix;
  }
  if (own(source, "cursor")) {
    if (!textIn(source.cursor, 1, 4096)) throw new TypeError("invalid cursor");
    result.cursor = source.cursor;
  }
  if (own(source, "delimiter")) {
    if (!textIn(source.delimiter, 1, 16)) throw new TypeError("invalid delimiter");
    result.delimiter = source.delimiter;
  }
  if (own(source, "limit")) {
    if (
      !Number.isInteger(source.limit) ||
      (source.limit as number) < 1 ||
      (source.limit as number) > 1000
    )
      throw new TypeError("invalid limit");
    result.limit = source.limit as number;
  }
  return Object.freeze(result);
}
function partOpts(value: unknown): { contentLength?: number } {
  const length = lengthOf(opts(value, ["contentLength"]));
  return Object.freeze(length === undefined ? {} : { contentLength: length });
}
function body(
  value: unknown,
  declared: number | undefined,
  put: boolean,
): Uint8Array | ReadableStream<Uint8Array> {
  let fixed: Uint8Array;
  if (typeof value === "string") fixed = new TextEncoder().encode(value);
  else if (value instanceof ArrayBuffer) fixed = new Uint8Array(value.slice(0));
  else if (value instanceof ReadableStream) {
    if (put && declared !== undefined && declared > MAX_PUT_BYTES)
      throw new BucketError("value_too_large");
    return value;
  } else throw new TypeError("invalid body type");
  if (put && fixed.byteLength > MAX_PUT_BYTES) throw new BucketError("value_too_large");
  if (declared !== undefined && declared !== fixed.byteLength)
    throw new BucketError("invalid_body");
  return fixed;
}
function parts(value: unknown): readonly Part[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 10_000)
    throw new TypeError("invalid parts");
  const result: Part[] = [];
  let previous = 0;
  for (const entry of value) {
    const item = closed(entry, ["partNumber", "etag"]);
    if (
      !own(item, "partNumber") ||
      !own(item, "etag") ||
      !Number.isInteger(item.partNumber) ||
      (item.partNumber as number) <= previous ||
      (item.partNumber as number) > 10_000
    )
      throw new TypeError("invalid partNumber");
    previous = item.partNumber as number;
    result.push(Object.freeze({ partNumber: previous, etag: etag(item.etag) }));
  }
  return Object.freeze(result);
}
export function parseBucketCall(
  method: keyof ObjectBucketBinding,
  args: readonly unknown[],
): BucketCall {
  switch (method) {
    case "head":
      count(args, 1);
      return Object.freeze({ method, key: key(args[0]) });
    case "get":
      count(args, 1, 2);
      return Object.freeze({ method, key: key(args[0]), options: getOpts(args[1]) });
    case "put": {
      count(args, 2, 3);
      const parsedKey = key(args[0]);
      const options = putOpts(args[2]);
      return Object.freeze({
        method,
        key: parsedKey,
        body: body(args[1], options.contentLength, true),
        options,
      });
    }
    case "delete":
      count(args, 1);
      return Object.freeze({ method, key: key(args[0]) });
    case "list":
      count(args, 0, 1);
      return Object.freeze({ method, options: listOpts(args[0]) });
    case "createMultipartUpload": {
      count(args, 1, 2);
      const source = opts(args[1], ["contentType"]);
      const type = contentType(source);
      return Object.freeze({
        method,
        key: key(args[0]),
        options: Object.freeze(type === undefined ? {} : { contentType: type }),
      });
    }
    case "uploadPart": {
      count(args, 4, 5);
      const parsedKey = key(args[0]);
      const id = uploadId(args[1]);
      if (!Number.isInteger(args[2]) || (args[2] as number) < 1 || (args[2] as number) > 10_000)
        throw new TypeError("invalid partNumber");
      const options = partOpts(args[4]);
      return Object.freeze({
        method,
        key: parsedKey,
        uploadId: id,
        partNumber: args[2] as number,
        body: body(args[3], options.contentLength, false),
        options,
      });
    }
    case "completeMultipartUpload":
      count(args, 3);
      return Object.freeze({
        method,
        key: key(args[0]),
        uploadId: uploadId(args[1]),
        parts: parts(args[2]),
      });
    case "abortMultipartUpload":
      count(args, 2);
      return Object.freeze({ method, key: key(args[0]), uploadId: uploadId(args[1]) });
  }
  throw new TypeError("unknown method");
}
const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
export async function stageBucketBody(
  call: Extract<BucketCall, { method: "put" | "uploadPart" }>,
  write: (index: number, bytes: Uint8Array) => Promise<void>,
  signal?: AbortSignal,
): Promise<{ size: number; etag: string }> {
  const max = call.method === "put" ? MAX_PUT_BYTES : MAX_OBJECT_BYTES;
  const declared = call.options.contentLength;
  const hash = sha256.create();
  let size = 0;
  let index = 0;
  let buffered = new Uint8Array(CHUNK_BYTES);
  let used = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let aborted = false;
  let onAbort: (() => void) | undefined;
  let abortPromise: Promise<never> | undefined;
  try {
    if (call.body instanceof ReadableStream) reader = call.body.getReader();
    if (signal) {
      abortPromise = new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          aborted = true;
          void reader?.cancel().catch(() => {});
          reject(new BucketError("backend_unavailable"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      });
    }
    if (aborted) throw new BucketError("backend_unavailable");
    const writeChunk = async (position: number, bytes: Uint8Array): Promise<void> => {
      try {
        await (abortPromise
          ? Promise.race([write(position, bytes), abortPromise])
          : write(position, bytes));
      } catch {
        throw new BucketError("backend_unavailable");
      }
    };
    const append = async (bytes: Uint8Array): Promise<void> => {
      let offset = 0;
      while (offset < bytes.byteLength) {
        const take = Math.min(CHUNK_BYTES - used, bytes.byteLength - offset);
        buffered.set(bytes.subarray(offset, offset + take), used);
        used += take;
        offset += take;
        if (used === CHUNK_BYTES) {
          const chunk = buffered;
          await writeChunk(index, chunk);
          hash.update(chunk);
          index++;
          buffered = new Uint8Array(CHUNK_BYTES);
          used = 0;
        }
      }
    };
    if (reader) {
      while (true) {
        if (aborted) throw new BucketError("backend_unavailable");
        let item: Awaited<ReturnType<typeof reader.read>>;
        try {
          item = await (abortPromise ? Promise.race([reader.read(), abortPromise]) : reader.read());
        } catch {
          throw new BucketError("backend_unavailable");
        }
        if (aborted) throw new BucketError("backend_unavailable");
        if (item.done) break;
        if (!(item.value instanceof Uint8Array)) throw new BucketError("invalid_body");
        size += item.value.byteLength;
        if (size > max)
          throw new BucketError(call.method === "put" ? "value_too_large" : "invalid_body");
        if (declared !== undefined && size > declared) throw new BucketError("invalid_body");
        await append(item.value);
      }
    } else {
      const fixed = call.body as Uint8Array;
      size = fixed.byteLength;
      if (size > max)
        throw new BucketError(call.method === "put" ? "value_too_large" : "invalid_body");
      await append(fixed);
    }
    if (declared !== undefined && size !== declared) throw new BucketError("invalid_body");
    if (aborted || signal?.aborted) throw new BucketError("backend_unavailable");
    if (used > 0) {
      const chunk = buffered.slice(0, used);
      await writeChunk(index, chunk);
      hash.update(chunk);
    }
    return { size, etag: hex(hash.digest()) };
  } catch (error) {
    if (reader) void reader.cancel().catch(() => {});
    if (error instanceof BucketError) throw error;
    throw new BucketError("backend_unavailable");
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    try {
      reader?.releaseLock();
    } catch {
      /* pending producer read owns the lock */
    }
  }
}
