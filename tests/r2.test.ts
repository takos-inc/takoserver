import { expect, test } from "bun:test";
import { sha256 } from "@noble/hashes/sha2.js";
import { createStaticTarget } from "../src/edge/static-runtime.ts";
import { STATIC_ASSET_BUNDLE_FORM } from "../src/edge/static-forms.ts";
import { memoryStore } from "./memory.ts";
import type { Resource } from "../src/core/model.ts";
import type { VerifiedAssetManifest } from "../src/edge/assets.ts";
import {
  R2AssetStorage,
  type R2BodyObject,
  type R2BucketLike,
  type R2ListResult,
} from "../src/edge/r2.ts";

class TestFixedLengthStream {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;

  constructor(expectedLength: number) {
    let controller: ReadableStreamDefaultController<Uint8Array>;
    let length = 0;
    this.readable = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value;
      },
    });
    this.writable = new WritableStream<Uint8Array>({
      write(chunk) {
        length += chunk.byteLength;
        if (length > expectedLength) throw new Error("fixed stream exceeded its declared length");
        controller.enqueue(chunk);
      },
      close() {
        if (length !== expectedLength) throw new Error("fixed stream length did not match");
        controller.close();
      },
      abort(reason) {
        controller.error(reason);
      },
    });
  }
}

Object.defineProperty(globalThis, "FixedLengthStream", {
  configurable: true,
  value: TestFixedLengthStream,
});

type Stored = { bytes: Uint8Array; etag: string; customMetadata?: Record<string, string> };

function digest(bytes: Uint8Array): string {
  return Array.from(sha256(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

class MemoryR2 implements R2BucketLike {
  readonly objects = new Map<string, Stored>();
  readonly puts: string[] = [];
  readonly gets: string[] = [];
  readonly deletes: string[][] = [];
  private failures = new Map<string, number>();
  private failurePrefixes = new Map<string, number>();

  failNext(key: string, count = 1): void {
    this.failures.set(key, count);
  }
  failNextPrefix(prefix: string, count = 1): void {
    this.failurePrefixes.set(prefix, count);
  }

  async get(key: string): Promise<R2BodyObject | null> {
    this.gets.push(key);
    const stored = this.objects.get(key);
    if (!stored) return null;
    const bytes = stored.bytes.slice();
    return {
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
      size: bytes.byteLength,
      etag: stored.etag,
      customMetadata: stored.customMetadata,
    };
  }

  async put(
    key: string,
    value: string | Uint8Array | ReadableStream<Uint8Array>,
    options?: { customMetadata?: Record<string, string> },
  ): Promise<unknown> {
    this.puts.push(key);
    const remaining = this.failures.get(key) ?? 0;
    if (remaining > 0) {
      this.failures.set(key, remaining - 1);
      throw new Error("injected temporary R2 failure");
    }
    for (const [prefix, failures] of this.failurePrefixes) {
      if (failures > 0 && key.startsWith(prefix)) {
        this.failurePrefixes.set(prefix, failures - 1);
        throw new Error("injected temporary R2 prefix failure");
      }
    }
    let bytes: Uint8Array;
    if (typeof value === "string") bytes = new TextEncoder().encode(value);
    else if (value instanceof Uint8Array) bytes = value.slice();
    else {
      const reader = value.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const { done, value: chunk } = await reader.read();
          if (done) break;
          chunks.push(chunk);
          size += chunk.byteLength;
        }
      } finally {
        reader.releaseLock();
      }
      bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
    }
    this.objects.set(key, { bytes, etag: digest(bytes), customMetadata: options?.customMetadata });
    return { key };
  }

  async delete(keys: string | string[]): Promise<void> {
    const list = typeof keys === "string" ? [keys] : [...keys];
    this.deletes.push(list);
    for (const key of list) this.objects.delete(key);
  }

  async list(
    options: { prefix?: string; cursor?: string; limit?: number } = {},
  ): Promise<R2ListResult> {
    const all = [...this.objects.keys()]
      .filter((key) => key.startsWith(options.prefix ?? ""))
      .sort();
    const start = Number(options.cursor ?? "0");
    const limit = options.limit ?? 1000;
    const objects = all.slice(start, start + limit).map((key) => ({ key }));
    const truncated = start + objects.length < all.length;
    return { objects, truncated, cursor: truncated ? String(start + objects.length) : undefined };
  }
}

type CloudflareBucketIsStructurallyCompatible = R2Bucket extends R2BucketLike ? true : never;
const cloudflareBucketTypeCheck: CloudflareBucketIsStructurallyCompatible = true;
void cloudflareBucketTypeCheck;

function bundle(label: string) {
  const asset = new TextEncoder().encode(`<h1>${label}</h1>`);
  const assetSha = digest(asset);
  const rawManifest = new TextEncoder().encode(
    JSON.stringify({
      files: [
        {
          path: "index.html",
          url: `https://assets.example/${label}.html`,
          sha256: assetSha,
          mediaType: "text/html",
        },
      ],
    }),
  );
  const manifest: VerifiedAssetManifest = {
    manifestSha256: digest(rawManifest),
    fileCount: 1,
    totalBytes: asset.byteLength,
    files: [
      { path: "index.html", sha256: assetSha, mediaType: "text/html", byteSize: asset.byteLength },
    ],
  };
  return { asset, rawManifest, manifest };
}

function onlyFile(manifest: VerifiedAssetManifest): VerifiedAssetManifest["files"][number] {
  const file = manifest.files[0];
  if (!file) throw new Error("expected one manifest file");
  return file;
}

async function writeBlob(
  transaction: Awaited<ReturnType<R2AssetStorage["beginBundle"]>>,
  bytes: Uint8Array,
  sha: string,
) {
  const sink = await transaction.beginBlob();
  await sink.write(bytes.subarray(0, Math.floor(bytes.length / 2)));
  await sink.write(bytes.subarray(Math.floor(bytes.length / 2)));
  await sink.commit(sha);
}

async function commit(storage: R2AssetStorage, label: string) {
  const parts = bundle(label);
  const transaction = await storage.beginBundle();
  await writeBlob(transaction, parts.rawManifest, parts.manifest.manifestSha256);
  await writeBlob(transaction, parts.asset, onlyFile(parts.manifest).sha256);
  await transaction.commit(parts.manifest);
  return parts;
}

async function readStream(stream: ReadableStream<Uint8Array> | null): Promise<Uint8Array | null> {
  if (!stream) return null;
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

test("R2 publishes the manifest last and exposes only committed blobs", async () => {
  const bucket = new MemoryR2();
  const storage = new R2AssetStorage(bucket, { prefix: "tenant-test/assets", retryDelayMs: 0 });
  const parts = bundle("atomic");
  const file = onlyFile(parts.manifest);
  const transaction = await storage.beginBundle();
  await writeBlob(transaction, parts.rawManifest, parts.manifest.manifestSha256);
  await writeBlob(transaction, parts.asset, file.sha256);
  expect(await storage.openBlob(file.sha256, parts.manifest.manifestSha256)).toBeNull();
  await transaction.commit(parts.manifest);

  const markerKey = `tenant-test/assets/manifests/${parts.manifest.manifestSha256}.json`;
  const markerPut = bucket.puts.indexOf(markerKey);
  const lastBlobPut = Math.max(
    bucket.puts.indexOf(`tenant-test/assets/blobs/${parts.manifest.manifestSha256}`),
    bucket.puts.indexOf(`tenant-test/assets/blobs/${onlyFile(parts.manifest).sha256}`),
  );
  expect(markerPut).toBeGreaterThan(lastBlobPut);
  expect(
    await readStream(
      await storage.openBlob(onlyFile(parts.manifest).sha256, parts.manifest.manifestSha256),
    ),
  ).toEqual(parts.asset);
  expect(await storage.openManifest(parts.manifest.manifestSha256)).toEqual(parts.manifest);
});

test("R2 retries chunk writes, supports concurrent writers, and scopes prefixes", async () => {
  const bucket = new MemoryR2();
  const storage = new R2AssetStorage(bucket, { prefix: "shared/assets", retryDelayMs: 0 });
  const parts = bundle("retry");
  const first = await storage.beginBundle();
  const firstLease = [...bucket.objects.keys()].find(
    (key) => key.startsWith("shared/assets/staging/") && key.endsWith("/lease"),
  );
  if (!firstLease) throw new Error("missing test staging lease");
  bucket.failNextPrefix(`${firstLease.slice(0, -"lease".length)}blobs/`);
  const second = await storage.beginBundle();
  const secondParts = bundle("second");
  await Promise.all([
    (async () => {
      await writeBlob(first, parts.rawManifest, parts.manifest.manifestSha256);
      await writeBlob(first, parts.asset, onlyFile(parts.manifest).sha256);
      await first.commit(parts.manifest);
    })(),
    (async () => {
      await writeBlob(second, secondParts.rawManifest, secondParts.manifest.manifestSha256);
      await writeBlob(second, secondParts.asset, onlyFile(secondParts.manifest).sha256);
      await second.commit(secondParts.manifest);
    })(),
  ]);
  expect((await storage.recover()).manifests).toHaveLength(2);
  expect(() => new R2AssetStorage(bucket, { prefix: "../outside" })).toThrow(
    "invalid R2 asset prefix",
  );
});

test("interrupted staging and unreferenced blobs recover without hiding committed bundles", async () => {
  const bucket = new MemoryR2();
  const prefix = "recovery/assets";
  const storage = new R2AssetStorage(bucket, { prefix, retryDelayMs: 0 });
  const committed = await commit(storage, "survives");
  const interrupted = bundle("abandoned");
  const transaction = await storage.beginBundle();
  await writeBlob(transaction, interrupted.rawManifest, interrupted.manifest.manifestSha256);
  await writeBlob(transaction, interrupted.asset, onlyFile(interrupted.manifest).sha256);
  await bucket.put(`${prefix}/blobs/${onlyFile(interrupted.manifest).sha256}`, interrupted.asset);

  const restarted = new R2AssetStorage(bucket, { prefix, retryDelayMs: 0 });
  const recovery = await restarted.recover();
  expect(recovery.manifests).toHaveLength(1);
  expect(recovery.stagingObjectsDeleted).toBeGreaterThan(0);
  expect(recovery.orphanBlobsDeleted).toBe(1);
  expect(await restarted.openManifest(committed.manifest.manifestSha256)).toEqual(
    committed.manifest,
  );
  expect(await restarted.openManifest(interrupted.manifest.manifestSha256)).toBeNull();
  expect(await bucket.list({ prefix: `${prefix}/staging/` })).toMatchObject({
    objects: [],
    truncated: false,
  });
});

test("invalid digest, mismatched manifest, and corrupted object fail closed", async () => {
  const bucket = new MemoryR2();
  const storage = new R2AssetStorage(bucket, { retryDelayMs: 0 });
  const parts = await commit(storage, "integrity");
  expect(await storage.openBlob("../outside")).toBeNull();
  expect(await storage.openBlob(onlyFile(parts.manifest).sha256, "f".repeat(64))).toBeNull();
  const key = `takoserver/assets/v1/blobs/${onlyFile(parts.manifest).sha256}`;
  await bucket.put(key, new TextEncoder().encode("tampered"));
  await expect(
    storage.openBlob(onlyFile(parts.manifest).sha256, parts.manifest.manifestSha256),
  ).rejects.toMatchObject({ code: "backend_unavailable" });
});

test("refresh and forced recheck verify 380 files with one manifest read and no origin calls", async () => {
  const bucket = new MemoryR2();
  const prefix = "recheck";
  const storage = new R2AssetStorage(bucket, { prefix, retryDelayMs: 0 });
  const contents = new Map<string, Uint8Array>();
  const encoded = new TextEncoder();
  const files = Array.from({ length: 380 }, (_, i) => {
    const path = i === 0 ? "index.html" : `part-${i}.html`;
    const url = `https://assets.example/${path}`;
    const bytes = encoded.encode(`<p>${i}</p>`);
    contents.set(url, bytes);
    return { path, url, sha256: digest(bytes), mediaType: "text/html" };
  });
  const raw = encoded.encode(JSON.stringify({ files }));
  const sha256 = digest(raw);
  const url = "https://assets.example/manifest.json";
  contents.set(url, raw);
  let closed = false;
  const target = createStaticTarget({
    selector: memoryStore(),
    partition: "local-selector",
    storage,
    organization: "org",
    suffix: "apps.example",
    ready: async () => true,
    source: {
      admit: async () => "public",
      async request(uri) {
        if (closed) throw new Error("origin closed");
        const data = contents.get(uri.href);
        if (!data) throw new Error("unexpected source");
        return new Response(data.slice());
      },
    },
  });
  const job = {
    organization: "org",
    operationId: "seed",
    action: "create" as const,
    generation: 1,
    resourceUid: "site",
    form: STATIC_ASSET_BUNDLE_FORM,
    spec: { artifact: { url, sha256 } },
  };
  const created = await target.execute(job, {});
  if (created.status !== "succeeded") throw new Error("bundle creation failed");
  closed = true;
  const resource: Resource = {
    uid: job.resourceUid,
    form: job.form,
    spec: job.spec,
    name: "site",
    generation: 1,
    phase: "idle",
    clientReference: null,
    confirmed: { generation: 1, spec: job.spec },
    lastOperation: "seed",
    lastError: null,
    ...created.observation,
    createdAt: created.observation.observedAt,
  };
  const reads = () => {
    // One stored descriptor, one original manifest, each distinct content blob.
    expect(bucket.gets.length).toBe(files.length + 2);
    expect(new Set(bucket.gets).size).toBe(files.length + 2);
  };
  bucket.gets.length = 0;
  const result = await target.observe("org", resource);
  expect(result.observed.fileCount).toBe(files.length);
  reads();
  bucket.gets.length = 0;
  const check = await target.execute(
    { ...job, action: "update", operationId: "check-2", generation: 2 },
    {},
  );
  expect(check.status).toBe("succeeded");
  reads();
  const last = files.at(-1);
  if (!last) throw new Error("missing final file");
  const key = `${prefix}/blobs/${last.sha256}`;
  const original = bucket.objects.get(key);
  if (!original) throw new Error("missing published blob");
  original.bytes[0] = 0;
  await expect(target.observe("org", resource)).rejects.toMatchObject({
    code: "backend_unavailable",
  });
  bucket.objects.delete(`${prefix}/manifests/${sha256}.json`);
  expect((await target.observe("org", resource)).observed).toEqual({});
  expect(
    (await target.execute({ ...job, action: "update", operationId: "check-3", generation: 3 }, {}))
      .status,
  ).toBe("failed");
});

test("fragmented R2 input uses bounded staging chunks and abort drops the private tail", async () => {
  const bucket = new MemoryR2();
  const storage = new R2AssetStorage(bucket, { retryDelayMs: 0 });
  const tx = await storage.beginBundle();
  const bytes = new Uint8Array(1024 * 1024 + 64_000);
  bytes.fill(3);
  const sink = await tx.beginBlob();
  const fragment = new Uint8Array(4096);
  for (let i = 0; i < bytes.length; i += fragment.length) {
    const len = Math.min(bytes.length - i, fragment.length);
    fragment.set(bytes.subarray(i, i + len));
    await sink.write(fragment.subarray(0, len));
    fragment.fill(0);
  }
  const chunks = () =>
    [...bucket.objects].filter(([key]) => key.includes("/blobs/")).map(([, v]) => v.bytes);
  expect(chunks().map((b) => b.length)).toEqual([1024 * 1024]);
  await sink.commit(digest(bytes));
  expect(chunks().map((b) => b.length)).toEqual([1024 * 1024, 64_000]);
  expect(chunks().every((part) => part.every((v) => v === 3))).toBe(true);
  const abandoned = await tx.beginBlob();
  await abandoned.write(new Uint8Array(128));
  await abandoned.abort();
  expect(chunks().length).toBe(2);
  await tx.abort();
  expect(bucket.objects.size).toBe(0);
});

test("publication waits for in-flight writes after another blob fails and never writes a marker", async () => {
  const bucket = new MemoryR2();
  const prefix = "isolated";
  const storage = new R2AssetStorage(bucket, { prefix, attempts: 1 });
  const parts = bundle("interrupted");
  const tx = await storage.beginBundle();
  await writeBlob(tx, parts.rawManifest, parts.manifest.manifestSha256);
  await writeBlob(tx, parts.asset, onlyFile(parts.manifest).sha256);
  const original = bucket.put.bind(bucket);
  let writes = 0;
  let finished = false;
  bucket.put = async (key, value, options) => {
    if (key.startsWith(`${prefix}/blobs/`)) {
      writes++;
      if (writes === 1) throw new Error("write refused");
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
      await original(key, value, options);
      finished = true;
      return { key };
    }
    return original(key, value, options);
  };
  await expect(tx.commit(parts.manifest)).rejects.toMatchObject({ code: "backend_unavailable" });
  expect(writes).toBe(2);
  expect(finished).toBe(true);
  expect(bucket.puts.some((key) => key.includes("/manifests/"))).toBe(false);
  await tx.abort();
  const result = await storage.recover();
  expect(result.manifests).toHaveLength(0);
  expect(result.orphanBlobsDeleted).toBe(1);
  expect(bucket.objects.size).toBe(0);
});

test("an early PUT refusal cancels its blocked staging read before cleanup", async () => {
  const bucket = new MemoryR2();
  const storage = new R2AssetStorage(bucket, { prefix: "cancel", attempts: 1 });
  const parts = bundle("early");
  const tx = await storage.beginBundle();
  await writeBlob(tx, parts.rawManifest, parts.manifest.manifestSha256);
  const old = new Set(bucket.objects.keys());
  await writeBlob(tx, parts.asset, onlyFile(parts.manifest).sha256);
  const staged = [...bucket.objects.keys()].find((key) => !old.has(key));
  if (!staged) throw new Error("missing private asset");
  let cancelled = false;
  let seen!: () => void;
  const reading = new Promise<void>((r) => {
    seen = r;
  });
  const get = bucket.get.bind(bucket);
  const put = bucket.put.bind(bucket);
  bucket.get = async (key) => {
    if (key !== staged) return get(key);
    return {
      body: new ReadableStream({
        pull() {
          seen();
        },
        cancel() {
          cancelled = true;
        },
      }),
    };
  };
  bucket.put = async (key, value, options) => {
    if (key.endsWith(onlyFile(parts.manifest).sha256)) {
      await reading;
      throw new Error("destination refused");
    }
    return put(key, value, options);
  };
  await expect(tx.commit(parts.manifest)).rejects.toMatchObject({ code: "backend_unavailable" });
  expect(cancelled).toBe(true);
  await tx.abort();
  await storage.recover();
  expect(bucket.objects.size).toBe(0);
});
