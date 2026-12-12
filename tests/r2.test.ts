import { expect, test } from "bun:test";
import { sha256 } from "@noble/hashes/sha2.js";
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
