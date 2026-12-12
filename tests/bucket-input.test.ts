import { describe, expect, test } from "bun:test";
import { CHUNK_BYTES, parseBucketCall, stageBucketBody } from "../src/edge/bucket-input.ts";

function failure(run: () => unknown, name: string): void {
  try {
    run();
    throw new Error("accepted invalid input");
  } catch (error) {
    expect((error as Error).name).toBe(name);
  }
}

describe("ObjectBucket 1.0 binding input", () => {
  test("accepts all nine closed calls and freezes normalized fields", () => {
    expect(parseBucketCall("head", ["k"])).toEqual({ method: "head", key: "k" });
    expect(parseBucketCall("get", ["k"])).toEqual({ method: "get", key: "k", options: {} });
    expect(parseBucketCall("delete", ["k"])).toEqual({ method: "delete", key: "k" });
    expect(parseBucketCall("list", [])).toEqual({ method: "list", options: {} });
    expect(parseBucketCall("createMultipartUpload", ["k"])).toEqual({
      method: "createMultipartUpload",
      key: "k",
      options: {},
    });
    expect(parseBucketCall("abortMultipartUpload", ["k", "u"])).toEqual({
      method: "abortMultipartUpload",
      key: "k",
      uploadId: "u",
    });
    const source = { ifMatch: "a", range: { offset: 2, length: 3 } };
    const get = parseBucketCall("get", ["k", source]);
    source.range.offset = 8;
    expect(get).toEqual({
      method: "get",
      key: "k",
      options: { ifMatch: "a", range: { offset: 2, length: 3 } },
    });
    expect(Object.isFrozen(get)).toBe(true);
    if (get.method === "get") {
      expect(Object.isFrozen(get.options)).toBe(true);
      expect(Object.isFrozen(get.options.range)).toBe(true);
    }
    const parts = [{ partNumber: 1, etag: "e" }];
    const complete = parseBucketCall("completeMultipartUpload", ["k", "u", parts]);
    if (parts[0]) parts[0].etag = "changed";
    expect(complete).toEqual({
      method: "completeMultipartUpload",
      key: "k",
      uploadId: "u",
      parts: [{ partNumber: 1, etag: "e" }],
    });
    if (complete.method === "completeMultipartUpload")
      expect(Object.isFrozen(complete.parts[0])).toBe(true);
    const put = parseBucketCall("put", ["k", "é"]);
    if (put.method === "put") expect([...(put.body as Uint8Array)]).toEqual([0xc3, 0xa9]);
    const part = parseBucketCall("uploadPart", ["k", "u", 10_000, new ArrayBuffer(0)]);
    if (part.method === "uploadPart") expect(part.options).toEqual({});
  });

  test("checks key bytes, scalar Unicode, closed options, and positional shape before body consumption", () => {
    failure(() => parseBucketCall("head", [""]), "invalid_key");
    failure(() => parseBucketCall("head", ["é".repeat(490)]), "invalid_key");
    failure(() => parseBucketCall("head", ["\ud800"]), "invalid_key");
    failure(() => parseBucketCall("list", [{ prefix: "\udc00" }]), "TypeError");
    failure(() => parseBucketCall("head", ["k", 1]), "TypeError");
    failure(() => parseBucketCall("get", ["k", { ifMatch: "a", ifNoneMatch: "b" }]), "TypeError");
    failure(() => parseBucketCall("put", ["k", "x", { contentLength: undefined }]), "TypeError");
    failure(() => parseBucketCall("put", ["k", "x", { contentLength: -1 }]), "invalid_body");
    failure(() => parseBucketCall("put", ["k", "x", { contentLength: 2 }]), "invalid_body");
    failure(() => parseBucketCall("get", ["k", { range: { offset: 0, length: 0 } }]), "TypeError");
    failure(() => parseBucketCall("uploadPart", ["k", "u", 0, "x"]), "TypeError");
    failure(
      () =>
        parseBucketCall("completeMultipartUpload", [
          "k",
          "u",
          [
            { partNumber: 2, etag: "e" },
            { partNumber: 1, etag: "e" },
          ],
        ]),
      "TypeError",
    );
    failure(
      () =>
        parseBucketCall("completeMultipartUpload", [
          "k",
          "u",
          [{ partNumber: 1, etag: "e", extra: 1 }],
        ]),
      "TypeError",
    );
    const hidden = Object.defineProperty({}, "extra", { value: 1 });
    failure(() => parseBucketCall("list", [hidden]), "TypeError");
    failure(() => parseBucketCall("list", [{ [Symbol("secret")]: 1 }]), "TypeError");
    const accessor = Object.defineProperty({}, "limit", {
      get() {
        throw new Error("leak");
      },
    });
    failure(() => parseBucketCall("list", [accessor]), "TypeError");
    expect(parseBucketCall("list", [Object.assign(Object.create(null), { limit: 1 })])).toEqual({
      method: "list",
      options: { limit: 1 },
    });
  });

  test("writes stable fixed chunks and actual byte count with SHA-256 ETag", async () => {
    const source = new Uint8Array(CHUNK_BYTES + 1);
    source[0] = 1;
    source[CHUNK_BYTES] = 2;
    const call = parseBucketCall("put", ["k", source.buffer, { contentLength: source.byteLength }]);
    if (call.method !== "put") throw new Error("wrong call");
    source.fill(9);
    const writes: [number, Uint8Array][] = [];
    const result = await stageBucketBody(call, async (index, bytes) => {
      writes.push([index, bytes.slice()]);
    });
    expect(writes.map(([index, bytes]) => [index, bytes.byteLength])).toEqual([
      [0, CHUNK_BYTES],
      [1, 1],
    ]);
    expect(writes[0]?.[1][0]).toBe(1);
    expect(writes[1]?.[1][0]).toBe(2);
    expect(result.size).toBe(CHUNK_BYTES + 1);
    expect(result.etag).toMatch(/^[a-f0-9]{64}$/);
    const empty = parseBucketCall("put", ["k", "", { contentLength: 0 }]);
    if (empty.method !== "put") throw new Error("wrong call");
    expect(
      await stageBucketBody(empty, async () => {
        throw new Error("unexpected chunk");
      }),
    ).toEqual({
      size: 0,
      etag: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    });
  });

  test("requires normal EOF and exact declared length", async () => {
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value;
      },
    });
    const call = parseBucketCall("put", ["k", stream, { contentLength: 0 }]);
    if (call.method !== "put") throw new Error("wrong call");
    let settled = false;
    const pending = stageBucketBody(call, async () => {}).finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);
    controller?.close();
    expect((await pending).size).toBe(0);
    const short = new ReadableStream<Uint8Array>({
      start(value) {
        value.enqueue(new Uint8Array([1]));
        value.close();
      },
    });
    const shortCall = parseBucketCall("uploadPart", ["k", "u", 1, short, { contentLength: 2 }]);
    if (shortCall.method !== "uploadPart") throw new Error("wrong call");
    await expect(stageBucketBody(shortCall, async () => {})).rejects.toHaveProperty(
      "name",
      "invalid_body",
    );
    const badChunk = new ReadableStream<Uint8Array>({
      start(value) {
        value.enqueue("bad" as unknown as Uint8Array);
        value.close();
      },
    });
    const badCall = parseBucketCall("put", ["k", badChunk]);
    if (badCall.method !== "put") throw new Error("wrong call");
    await expect(stageBucketBody(badCall, async () => {})).rejects.toHaveProperty(
      "name",
      "invalid_body",
    );
  });

  test("aborts a hung producer without waiting for its cancel promise and redacts faults", async () => {
    const controller = new AbortController();
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => {});
      },
      cancel() {
        return new Promise<void>(() => {});
      },
    });
    const call = parseBucketCall("put", ["k", stream]);
    if (call.method !== "put") throw new Error("wrong call");
    const pending = stageBucketBody(call, async () => {}, controller.signal);
    controller.abort();
    const result = await Promise.race([
      pending.then(
        () => "resolved",
        (error: Error) => error.name,
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 200)),
    ]);
    expect(result).toBe("backend_unavailable");
    const source = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error("private producer detail");
      },
    });
    const faulty = parseBucketCall("put", ["k", source]);
    if (faulty.method !== "put") throw new Error("wrong call");
    await expect(stageBucketBody(faulty, async () => {})).rejects.toHaveProperty(
      "name",
      "backend_unavailable",
    );
    const fixed = parseBucketCall("put", ["k", "x"]);
    if (fixed.method !== "put") throw new Error("wrong call");
    await expect(
      stageBucketBody(fixed, async () => {
        throw new TypeError("private sink detail");
      }),
    ).rejects.toHaveProperty("name", "backend_unavailable");
  });
});
