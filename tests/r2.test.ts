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

function bundle(label: string, manifestLabel = label) {
  const asset = new TextEncoder().encode(`<h1>${label}</h1>`);
  const assetSha = digest(asset);
  const rawManifest = new TextEncoder().encode(
    JSON.stringify({
      files: [
        {
          path: "index.html",
          url: `https://assets.example/${manifestLabel}.html`,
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

async function commit(storage: R2AssetStorage, label: string, manifestLabel = label) {
  const parts = bundle(label, manifestLabel);
  const transaction = await storage.beginBundle();
  await writeBlob(transaction, parts.rawManifest, parts.manifest.manifestSha256);
  await writeBlob(transaction, parts.asset, onlyFile(parts.manifest).sha256);
  await transaction.commit(parts.manifest);
  return parts;
}

function receipt(parts: ReturnType<typeof bundle>) {
  return {
    manifestSha256: parts.manifest.manifestSha256,
    fileSha256: [onlyFile(parts.manifest).sha256],
  };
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

test("released R2 reclamation honors retained receipts and duplicate releases", async () => {
  const bucket = new MemoryR2();
  const prefix = "offline/reclaim";
  const storage = new R2AssetStorage(bucket, { prefix, retryDelayMs: 0 });
  const parts = await commit(storage, "same");
  const other = new R2AssetStorage(bucket, { prefix: "offline/other", retryDelayMs: 0 });
  await commit(other, "other");
  await bucket.put(`${prefix}/staging/untouched/lease`, "private");
  const released = [receipt(parts), receipt(parts)];
  const retained = [parts.manifest.manifestSha256];
  expect(await storage.reclaimReleased({ prefix, released, retained })).toEqual({
    deletedManifests: 0,
    deletedBlobs: 0,
    sharedBlobs: 0,
  });
  expect(await storage.openManifest(parts.manifest.manifestSha256)).toEqual(parts.manifest);
  expect(await storage.reclaimReleased({ prefix, released, retained: [] })).toEqual({
    deletedManifests: 1,
    deletedBlobs: 2,
    sharedBlobs: 0,
  });
  expect(await storage.reclaimReleased({ prefix, released, retained: [] })).toEqual({
    deletedManifests: 0,
    deletedBlobs: 0,
    sharedBlobs: 0,
  });
  expect(bucket.objects.has(`${prefix}/staging/untouched/lease`)).toBe(true);
  expect([...bucket.objects.keys()].some((key) => key.startsWith("offline/other/"))).toBe(true);
});

test("released R2 reclamation preserves blobs shared by different manifests", async () => {
  const bucket = new MemoryR2();
  const prefix = "offline/shared";
  const storage = new R2AssetStorage(bucket, { prefix, retryDelayMs: 0 });
  const old = await commit(storage, "same-asset", "old");
  const live = await commit(storage, "same-asset", "live");
  expect(old.manifest.manifestSha256).not.toBe(live.manifest.manifestSha256);
  const result = await storage.reclaimReleased({
    prefix,
    released: [receipt(old)],
    retained: [], // The unrelated surviving marker must still protect its shared blob.
  });
  expect(result).toEqual({ deletedManifests: 1, deletedBlobs: 1, sharedBlobs: 1 });
  expect(await storage.openManifest(live.manifest.manifestSha256)).toEqual(live.manifest);
  expect(bucket.objects.has(`${prefix}/blobs/${onlyFile(live.manifest).sha256}`)).toBe(true);
});

test("released R2 reclamation rejects malformed receipts and incomplete marker inventory before deletion", async () => {
  const bucket = new MemoryR2();
  const prefix = "offline/strict";
  const storage = new R2AssetStorage(bucket, { prefix, attempts: 1 });
  const old = await commit(storage, "old");
  const live = await commit(storage, "live");
  const request = { prefix, released: [receipt(old)], retained: [live.manifest.manifestSha256] };
  await expect(storage.reclaimReleased({ ...request, prefix: "offline/wrong" })).rejects.toThrow(
    TypeError,
  );
  await expect(
    storage.reclaimReleased({
      ...request,
      released: [receipt(old), { ...receipt(old), fileSha256: ["f".repeat(64)] }],
    }),
  ).rejects.toThrow(TypeError);
  await expect(
    storage.reclaimReleased({
      ...request,
      released: [{ ...receipt(old), fileSha256: ["f".repeat(64), "e".repeat(64)] }],
    }),
  ).rejects.toThrow(TypeError);
  await expect(
    storage.reclaimReleased({ ...request, released: [{ ...receipt(old), fileSha256: [] }] }),
  ).rejects.toThrow(TypeError);
  await expect(
    storage.reclaimReleased({
      ...request,
      released: [{ ...receipt(old), fileSha256: [old.manifest.manifestSha256] }],
    }),
  ).rejects.toThrow(TypeError);
  const sparse = [onlyFile(old.manifest).sha256, onlyFile(old.manifest).sha256];
  delete sparse[1];
  await expect(
    storage.reclaimReleased({ ...request, released: [{ ...receipt(old), fileSha256: sparse }] }),
  ).rejects.toThrow(TypeError);
  const list = bucket.list.bind(bucket);
  bucket.list = async (options) => {
    const page = await list(options);
    if (options?.prefix === `${prefix}/manifests/`)
      return {
        ...page,
        objects: page.objects.filter((o) => !o.key.includes(live.manifest.manifestSha256)),
      };
    return page;
  };
  await expect(storage.reclaimReleased(request)).rejects.toMatchObject({
    code: "backend_unavailable",
  });
  bucket.list = async (options) =>
    options?.prefix === `${prefix}/manifests/`
      ? {
          objects: [{ key: `${prefix}/manifests/${old.manifest.manifestSha256}.json` }],
          truncated: true,
          cursor: "loop",
        }
      : list(options);
  await expect(storage.reclaimReleased(request)).rejects.toMatchObject({
    code: "backend_unavailable",
  });
  bucket.list = async (options) =>
    options?.prefix === `${prefix}/manifests/`
      ? { objects: [{ key: `${prefix}/manifests/bad.json` }], truncated: true, cursor: "loop" }
      : list(options);
  await expect(storage.reclaimReleased(request)).rejects.toMatchObject({
    code: "backend_unavailable",
  });
  expect(
    bucket.deletes.filter((keys) =>
      keys.some(
        (key) => key.startsWith(`${prefix}/manifests/`) || key.startsWith(`${prefix}/blobs/`),
      ),
    ),
  ).toEqual([]);
});

test("released R2 reclamation rejects descriptor, receipt, and blob corruption before mutation", async () => {
  const bucket = new MemoryR2();
  const prefix = "offline/corrupt";
  const storage = new R2AssetStorage(bucket, { prefix, retryDelayMs: 0 });
  const parts = await commit(storage, "corrupt");
  const request = { prefix, released: [receipt(parts)], retained: [] };
  const markerKey = `${prefix}/manifests/${parts.manifest.manifestSha256}.json`;
  const marker = bucket.objects.get(markerKey);
  if (!marker) throw new Error("missing test marker");
  await bucket.put(markerKey, "not-json");
  await expect(storage.reclaimReleased(request)).rejects.toMatchObject({
    code: "backend_unavailable",
  });
  bucket.objects.set(markerKey, marker);
  await expect(
    storage.reclaimReleased({
      ...request,
      released: [{ ...receipt(parts), fileSha256: ["f".repeat(64)] }],
    }),
  ).rejects.toMatchObject({ code: "backend_unavailable" });
  const blobKey = `${prefix}/blobs/${onlyFile(parts.manifest).sha256}`;
  const blob = bucket.objects.get(blobKey);
  if (!blob) throw new Error("missing test blob");
  await bucket.put(blobKey, "wrong");
  await expect(storage.reclaimReleased(request)).rejects.toMatchObject({
    code: "backend_unavailable",
  });
  bucket.objects.set(blobKey, blob);
  expect(
    bucket.deletes.filter((keys) =>
      keys.some(
        (key) => key.startsWith(`${prefix}/manifests/`) || key.startsWith(`${prefix}/blobs/`),
      ),
    ),
  ).toEqual([]);
});

test("released R2 reclamation resumes after marker and blob delete acknowledgments are lost", async () => {
  const bucket = new MemoryR2();
  const prefix = "offline/retry";
  const storage = new R2AssetStorage(bucket, { prefix, attempts: 1 });
  const parts = await commit(storage, "retry");
  const request = { prefix, released: [receipt(parts)], retained: [] };
  const remove = bucket.delete.bind(bucket);
  const markerKey = `${prefix}/manifests/${parts.manifest.manifestSha256}.json`;
  let failedMarker = false;
  bucket.delete = async (keys) => {
    await remove(keys);
    if (keys === markerKey && !failedMarker) {
      failedMarker = true;
      throw new Error("lost marker ACK");
    }
  };
  await expect(storage.reclaimReleased(request)).rejects.toMatchObject({
    code: "backend_unavailable",
  });
  expect(bucket.objects.has(markerKey)).toBe(false);
  let failedBlob = false;
  bucket.delete = async (keys) => {
    if (Array.isArray(keys) && keys.length === 2 && !failedBlob) {
      failedBlob = true;
      // The service finished only part of the requested deletion.
      await remove(keys.slice(0, 1));
      throw new Error("lost blob ACK");
    }
    await remove(keys);
  };
  await expect(storage.reclaimReleased(request)).rejects.toMatchObject({
    code: "backend_unavailable",
  });
  bucket.delete = remove;
  expect(await storage.reclaimReleased(request)).toEqual({
    deletedManifests: 0,
    deletedBlobs: 1,
    sharedBlobs: 0,
  });
});

test("released R2 reclamation snapshots receipts before a suspended listing", async () => {
  const bucket = new MemoryR2();
  const prefix = "offline/snapshot";
  const storage = new R2AssetStorage(bucket, { prefix, retryDelayMs: 0 });
  const old = await commit(storage, "old");
  const live = await commit(storage, "live");
  const files = [onlyFile(old.manifest).sha256];
  const released = [{ manifestSha256: old.manifest.manifestSha256, fileSha256: files }];
  const retained = [live.manifest.manifestSha256];
  const list = bucket.list.bind(bucket);
  let resume!: () => void;
  const suspended = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let reached!: () => void;
  const entered = new Promise<void>((resolve) => {
    reached = resolve;
  });
  bucket.list = async (options) => {
    if (options?.prefix === `${prefix}/manifests/`) {
      reached();
      await suspended;
    }
    return list(options);
  };
  const pending = storage.reclaimReleased({ prefix, released, retained });
  await entered;
  files[0] = "f".repeat(64);
  retained.length = 0;
  const firstReceipt = released[0];
  if (!firstReceipt) throw new Error("missing test receipt");
  firstReceipt.manifestSha256 = "e".repeat(64);
  resume();
  expect(await pending).toEqual({ deletedManifests: 1, deletedBlobs: 2, sharedBlobs: 0 });
  expect(await storage.openManifest(live.manifest.manifestSha256)).toEqual(live.manifest);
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

test("openBlob reads each R2 blob only once, reuses verified manifest bytes, and fails closed on corruption", async () => {
  const bucket = new MemoryR2();
  const prefix = "single-read/assets";
  const storage = new R2AssetStorage(bucket, { prefix, retryDelayMs: 0 });
  const parts = await commit(storage, "once");
  const file = onlyFile(parts.manifest);
  const blobKey = `${prefix}/blobs/${file.sha256}`;
  const manifestBlobKey = `${prefix}/blobs/${parts.manifest.manifestSha256}`;

  // Regular asset blob: 1 manifest descriptor + 1 raw manifest blob + 1 asset blob (never 2 blob reads).
  bucket.gets.length = 0;
  const stream = await storage.openBlob(file.sha256, parts.manifest.manifestSha256);
  expect(bucket.gets).toEqual([
    `${prefix}/manifests/${parts.manifest.manifestSha256}.json`,
    manifestBlobKey,
    blobKey,
  ]);
  expect(await readStream(stream)).toEqual(parts.asset);

  // Raw manifest blob itself: 1 descriptor + 1 raw manifest blob (zero redundant reads).
  bucket.gets.length = 0;
  const manifestStream = await storage.openBlob(
    parts.manifest.manifestSha256,
    parts.manifest.manifestSha256,
  );
  expect(bucket.gets).toEqual([
    `${prefix}/manifests/${parts.manifest.manifestSha256}.json`,
    manifestBlobKey,
  ]);
  expect(await readStream(manifestStream)).toEqual(parts.rawManifest);

  // Same-length byte corruption must still fail closed before returning a stream.
  const tampered = parts.asset.slice();
  tampered[0] = (tampered[0] ?? 0) ^ 0xff;
  await bucket.put(blobKey, tampered);
  bucket.gets.length = 0;
  await expect(storage.openBlob(file.sha256, parts.manifest.manifestSha256)).rejects.toMatchObject({
    code: "backend_unavailable",
  });
  expect(bucket.gets.filter((key) => key === blobKey)).toHaveLength(1);
});

test("blobs above 256 KiB use bounded-memory streaming verification and fail closed on corruption", async () => {
  const bucket = new MemoryR2();
  const prefix = "large-stream/assets";
  const storage = new R2AssetStorage(bucket, { prefix, retryDelayMs: 0 });
  const large = new Uint8Array(300 * 1024);
  for (let i = 0; i < large.length; i++) large[i] = i & 0xff;
  const largeSha = digest(large);
  const rawManifest = new TextEncoder().encode(
    JSON.stringify({
      files: [
        {
          path: "bundle.bin",
          url: "https://assets.example/bundle.bin",
          sha256: largeSha,
          mediaType: "application/octet-stream",
        },
      ],
    }),
  );
  const manifestSha = digest(rawManifest);
  const manifest: VerifiedAssetManifest = {
    manifestSha256: manifestSha,
    fileCount: 1,
    totalBytes: large.byteLength,
    files: [
      {
        path: "bundle.bin",
        sha256: largeSha,
        mediaType: "application/octet-stream",
        byteSize: large.byteLength,
      },
    ],
  };
  const tx = await storage.beginBundle();
  await writeBlob(tx, rawManifest, manifestSha);
  await writeBlob(tx, large, largeSha);
  await tx.commit(manifest);

  // Above 256 KiB threshold: streams verification then streams body without 16 MiB RAM buffering.
  const blobKey = `${prefix}/blobs/${largeSha}`;
  bucket.gets.length = 0;
  const stream = await storage.openBlob(largeSha, manifestSha);
  expect(bucket.gets.filter((key) => key === blobKey)).toHaveLength(2);
  expect(await readStream(stream)).toEqual(large);

  // Same-length corruption on large blob must still fail closed before returning a stream.
  const corrupted = large.slice();
  corrupted[large.length - 1] = (corrupted[large.length - 1] ?? 0) ^ 0xff;
  await bucket.put(blobKey, corrupted);
  await expect(storage.openBlob(largeSha, manifestSha)).rejects.toMatchObject({
    code: "backend_unavailable",
  });
});

for (const fault of ["metadata", "inline", "verification", "reopened"] as const) {
  test(`R2 cancels an unread body on ${fault} rejection and leaves the published bundle intact`, async () => {
    const bucket = new MemoryR2();
    const storage = new R2AssetStorage(bucket, { prefix: "cancel-read", attempts: 1 });
    const label = fault === "reopened" ? "x".repeat(262145) : "small";
    const { manifest, asset } = await commit(storage, label, "page");
    const file = onlyFile(manifest);
    const original = bucket.get.bind(bucket);
    let reads = 0;
    let cancelled = 0;
    bucket.get = async (key) => {
      const target = fault === "metadata" ? key.endsWith(".json") : key.endsWith(file.sha256);
      if (!target || ++reads !== (fault === "reopened" ? 2 : 1)) return original(key);
      return {
        etag: fault === "verification" ? "" : "changed",
        size:
          fault === "metadata"
            ? Number.MAX_SAFE_INTEGER
            : asset.byteLength + (fault === "inline" ? 1 : 0),
        body: new ReadableStream<Uint8Array>({
          cancel() {
            cancelled++;
            throw new Error("cleanup failed");
          },
        }),
      };
    };
    const read =
      fault === "verification"
        ? storage.openManifest(manifest.manifestSha256)
        : storage.openBlob(file.sha256, manifest.manifestSha256);
    await expect(read).rejects.toMatchObject({ code: "backend_unavailable" });
    expect(cancelled).toBe(1);
    bucket.get = original;
    expect(await readStream(await storage.openBlob(file.sha256, manifest.manifestSha256))).toEqual(
      asset,
    );
  });
}
