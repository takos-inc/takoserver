import { sha256 } from "@noble/hashes/sha2.js";
import {
  type AssetBlobSink,
  AssetBundleError,
  type AssetBundleStorage,
  type AssetBundleTransaction,
  BUNDLE_LIMIT,
  FILE_COUNT_LIMIT,
  FILE_LIMIT,
  MANIFEST_LIMIT,
  type VerifiedAssetFile,
  type VerifiedAssetManifest,
} from "./assets.ts";
import { matchesWorkerManifestBytes, validStoredWorkerManifest } from "./worker-bundle.ts";

const DIGEST_RE = /^[a-f0-9]{64}$/;
const CHUNK_SIZE = 1024 * 1024;
const METADATA_LIMIT = MANIFEST_LIMIT * 4;
// Single-pass in-memory verification cap (256 KiB); larger blobs use O(1)-memory streaming.
const INLINE_VERIFY_LIMIT = 262_144;

export interface R2BodyObject {
  body: ReadableStream<Uint8Array>;
  size?: number;
  etag?: string;
  customMetadata?: Record<string, string>;
}

export interface R2ListResult {
  objects: readonly { key: string }[];
  truncated: boolean;
  cursor?: string;
}

/** Small structural subset shared by Cloudflare R2 and R2-compatible test or local buckets. */
export interface R2BucketLike {
  get(key: string): Promise<R2BodyObject | null>;
  put(
    key: string,
    value: string | Uint8Array | ReadableStream<Uint8Array>,
    options?: {
      httpMetadata?: { contentType?: string };
      customMetadata?: Record<string, string>;
    },
  ): Promise<unknown>;
  delete(keys: string | string[]): Promise<unknown>;
  list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<R2ListResult>;
}

export type R2AssetOptions = {
  /** Object namespace owned by this service. No account identity or credentials belong here. */
  prefix?: string;
  attempts?: number;
  retryDelayMs?: number;
};

export type R2RecoveryResult = {
  manifests: readonly VerifiedAssetManifest[];
  stagingObjectsDeleted: number;
  orphanBlobsDeleted: number;
};

export type R2ReleasedManifest = {
  manifestSha256: string;
  /** Sorted, unique file digests; the raw manifest digest is separate. */
  fileSha256: readonly string[];
};

export type R2ReclaimResult = {
  deletedManifests: number;
  deletedBlobs: number;
  sharedBlobs: number;
};

type StagedBlob = { digest: string; byteSize: number; chunkCount: number; prefix: string };

function failClosed(): never {
  throw new AssetBundleError("backend_unavailable");
}

async function rejectUnreadBody(object: R2BodyObject): Promise<never> {
  await object.body.cancel().catch(() => undefined);
  return failClosed();
}

function digestHex(bytes: Uint8Array): string {
  return Array.from(sha256(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function validDigest(value: unknown): value is string {
  return typeof value === "string" && DIGEST_RE.test(value);
}

function validPrefix(value: string): boolean {
  if (!value || value.length > 240 || value.startsWith("/") || value.endsWith("/")) return false;
  return value
    .split("/")
    .every((part) => /^[A-Za-z0-9._-]+$/.test(part) && part !== "." && part !== "..");
}

function validateManifest(value: unknown, expected?: string): VerifiedAssetManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return failClosed();
  const manifest = value as Partial<VerifiedAssetManifest>;
  if (manifest.entrypoint !== undefined && !validStoredWorkerManifest(value)) return failClosed();
  if (
    !validDigest(manifest.manifestSha256) ||
    (expected !== undefined && manifest.manifestSha256 !== expected) ||
    typeof manifest.fileCount !== "number" ||
    !Number.isSafeInteger(manifest.fileCount) ||
    !Array.isArray(manifest.files) ||
    manifest.fileCount !== manifest.files.length ||
    manifest.fileCount < 1 ||
    manifest.fileCount > FILE_COUNT_LIMIT ||
    typeof manifest.totalBytes !== "number" ||
    !Number.isSafeInteger(manifest.totalBytes) ||
    manifest.totalBytes < 0 ||
    manifest.totalBytes > BUNDLE_LIMIT
  )
    return failClosed();
  const paths = new Set<string>();
  let totalBytes = 0;
  for (const file of manifest.files as VerifiedAssetFile[]) {
    if (
      !file ||
      typeof file !== "object" ||
      typeof file.path !== "string" ||
      !file.path ||
      !file.path.isWellFormed() ||
      new TextEncoder().encode(file.path).length > 1024 ||
      file.path.startsWith("/") ||
      file.path.endsWith("/") ||
      file.path.includes("\\") ||
      file.path.includes("?") ||
      file.path.includes("#") ||
      [...file.path].some((character) => {
        const code = character.codePointAt(0) ?? 0;
        return code < 0x20 || code === 0x7f;
      }) ||
      file.path.split("/").some((part) => !part || part === "." || part === "..") ||
      !validDigest(file.sha256) ||
      typeof file.mediaType !== "string" ||
      !file.mediaType ||
      typeof file.byteSize !== "number" ||
      !Number.isSafeInteger(file.byteSize) ||
      file.byteSize < 0 ||
      file.byteSize > FILE_LIMIT ||
      paths.has(file.path)
    )
      return failClosed();
    paths.add(file.path);
    totalBytes += file.byteSize;
  }
  if (!Number.isSafeInteger(totalBytes) || totalBytes !== manifest.totalBytes) return failClosed();
  return Object.freeze({
    manifestSha256: manifest.manifestSha256,
    fileCount: manifest.fileCount,
    totalBytes: manifest.totalBytes,
    ...(manifest.entrypoint === undefined ? {} : { entrypoint: manifest.entrypoint }),
    files: Object.freeze(
      (manifest.files as VerifiedAssetFile[]).map((file) => Object.freeze({ ...file })),
    ),
  });
}

async function readStream(stream: ReadableStream<Uint8Array>, limit: number): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => undefined);
        return failClosed();
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    if (error instanceof AssetBundleError) throw error;
    throw new Error("R2 object stream failed");
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function chunksToStream(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        const chunk = chunks[index++];
        if (chunk) controller.enqueue(chunk);
      } else {
        controller.close();
      }
    },
  });
}

function streamChunks(
  bucket: R2BucketLike,
  chunkKeys: readonly string[],
  retry: <T>(fn: () => Promise<T>) => Promise<T>,
): ReadableStream<Uint8Array> {
  let index = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (true) {
          if (reader) {
            const part = await reader.read();
            if (cancelled) return;
            if (!part.done) {
              controller.enqueue(part.value);
              return;
            }
            reader.releaseLock();
            reader = undefined;
          }
          if (index >= chunkKeys.length) {
            controller.close();
            return;
          }
          const key = chunkKeys[index++];
          if (!key) throw new Error("missing staged R2 chunk key");
          const object = await retry(() => bucket.get(key));
          if (cancelled) {
            await object?.body.cancel().catch(() => undefined);
            return;
          }
          if (!object) throw new Error("missing staged R2 chunk");
          reader = object.body.getReader();
        }
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel(reason) {
      cancelled = true;
      await reader?.cancel(reason).catch(() => undefined);
      reader?.releaseLock();
      reader = undefined;
    },
  });
}

export class R2AssetStorage implements AssetBundleStorage {
  private readonly prefix: string;
  private readonly attempts: number;
  private readonly retryDelayMs: number;

  constructor(
    private readonly bucket: R2BucketLike,
    options: R2AssetOptions = {},
  ) {
    this.prefix = options.prefix ?? "takoserver/assets/v1";
    if (!validPrefix(this.prefix)) throw new TypeError("invalid R2 asset prefix");
    this.attempts = options.attempts ?? 3;
    this.retryDelayMs = options.retryDelayMs ?? 20;
    if (!Number.isSafeInteger(this.attempts) || this.attempts < 1 || this.attempts > 8) {
      throw new TypeError("invalid R2 retry attempt count");
    }
    if (
      !Number.isSafeInteger(this.retryDelayMs) ||
      this.retryDelayMs < 0 ||
      this.retryDelayMs > 1_000
    ) {
      throw new TypeError("invalid R2 retry delay");
    }
  }

  private async retry<T>(operation: () => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < this.attempts; attempt++) {
      try {
        return await operation();
      } catch (error) {
        if (error instanceof AssetBundleError) throw error;
        if (attempt + 1 < this.attempts) {
          await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs * 2 ** attempt));
        }
      }
    }
    throw new AssetBundleError("backend_unavailable");
  }

  private manifestKey(digest: string): string {
    return `${this.prefix}/manifests/${digest}.json`;
  }
  private blobKey(digest: string): string {
    return `${this.prefix}/blobs/${digest}`;
  }
  private stagingPrefix(id: string): string {
    return `${this.prefix}/staging/${id}/`;
  }

  async beginBundle(): Promise<AssetBundleTransaction> {
    const id = crypto.randomUUID();
    const stagePrefix = this.stagingPrefix(id);
    const leaseKey = `${stagePrefix}lease`;
    await this.retry(() =>
      this.bucket.put(leaseKey, JSON.stringify({ version: 1, id }), {
        customMetadata: { kind: "asset-stage", version: "1" },
      }),
    );

    const staged = new Map<string, StagedBlob>();
    const sinks = new Set<R2BlobSink>();
    let state: "open" | "committing" | "committed" | "aborted" = "open";
    const abort = async (): Promise<void> => {
      if (state === "aborted" || state === "committed") return;
      state = "aborted";
      try {
        await Promise.all(Array.from(sinks, (sink) => sink.abort()));
      } finally {
        await this.deletePrefix(stagePrefix);
      }
    };

    return {
      beginBlob: async () => {
        if (state !== "open") throw new Error("R2 bundle transaction is not open");
        if (sinks.size >= FILE_COUNT_LIMIT + 1) throw new AssetBundleError("artifact_too_large");
        const sink = new R2BlobSink(this.bucket, this.retry.bind(this), stagePrefix, (blob) => {
          staged.set(blob.digest, blob);
        });
        sinks.add(sink);
        return sink;
      },
      commit: async (input) => {
        if (state !== "open") throw new Error("R2 bundle transaction is not open");
        state = "committing";
        try {
          const manifest = validateManifest(input);
          if (Array.from(sinks).some((sink) => !sink.isCommitted))
            throw new Error("uncommitted R2 blob sink");
          if (!staged.has(manifest.manifestSha256))
            throw new Error("raw manifest blob was not staged");
          for (const file of manifest.files) {
            if (staged.get(file.sha256)?.byteSize !== file.byteSize)
              throw new Error("asset blob was not staged");
          }
          const stagedManifest = staged.get(manifest.manifestSha256);
          if (!stagedManifest) return failClosed();
          const rawManifest = await this.readStaged(stagedManifest, MANIFEST_LIMIT);
          this.verifyManifestMapping(rawManifest, manifest);

          // Each streaming copy can use both a staged GET and a final PUT.
          await inBatches([...staged.values()], 2, (blob) => this.publishBlob(blob));
          await this.publishManifest(manifest);
          state = "committed";
          await this.deletePrefix(stagePrefix).catch(() => undefined);
        } catch (error) {
          if (state !== "committed") state = "open";
          throw error;
        }
      },
      abort,
    };
  }

  async openBlob(
    digest: string,
    manifestSha256?: string,
  ): Promise<ReadableStream<Uint8Array> | null> {
    if (!validDigest(digest)) return null;
    const manifests =
      manifestSha256 === undefined
        ? await this.listManifests()
        : validDigest(manifestSha256)
          ? [manifestSha256]
          : [];
    for (const selected of manifests) {
      const manifest = await this.readManifest(selected);
      if (!manifest) continue;
      const isManifestBlob = manifest.manifestSha256 === digest;
      const file = manifest.files.find((entry) => entry.sha256 === digest);
      if (!isManifestBlob && !file) continue;
      const manifestBytes = await this.verifyManifestBytes(manifest);
      if (isManifestBlob) {
        if (file && manifestBytes.byteLength !== file.byteSize) return failClosed();
        return chunksToStream(manifestBytes.byteLength > 0 ? [manifestBytes] : []);
      }
      const key = this.blobKey(digest);
      if (file && file.byteSize <= INLINE_VERIFY_LIMIT) {
        const chunks = await this.readVerifiedBlob(key, digest, file.byteSize);
        return chunksToStream(chunks);
      }
      const verified = await this.verifyBlob(key, digest, file?.byteSize);
      const object = await this.retry(() => this.bucket.get(key));
      if (!object) return failClosed();
      if (
        object.etag !== verified.etag ||
        (object.size !== undefined && object.size !== file?.byteSize)
      )
        return rejectUnreadBody(object);
      return object.body;
    }
    return null;
  }

  async openManifest(manifestSha256: string): Promise<VerifiedAssetManifest | null> {
    if (!validDigest(manifestSha256)) return null;
    const manifest = await this.readManifest(manifestSha256);
    if (!manifest) return null;
    await this.verifyBundle(manifest);
    return manifest;
  }

  /**
   * Reconcile storage after all writers using this prefix have stopped. It removes
   * abandoned staging objects and final blobs not referenced by a committed manifest.
   */
  async recover(): Promise<R2RecoveryResult> {
    const manifests: VerifiedAssetManifest[] = [];
    const referenced = new Set<string>();
    for (const digest of await this.listManifests()) {
      const manifest = await this.readManifest(digest);
      if (!manifest) continue;
      await this.verifyBundle(manifest);
      manifests.push(manifest);
      referenced.add(manifest.manifestSha256);
      for (const file of manifest.files) referenced.add(file.sha256);
    }
    const stagingObjects = await this.listKeys(`${this.prefix}/staging/`);
    for (const batch of batches(stagingObjects, 1_000))
      await this.retry(() => this.bucket.delete(batch));
    const blobKeys = await this.listKeys(`${this.prefix}/blobs/`);
    const orphans = blobKeys.filter(
      (key) => !referenced.has(key.slice(`${this.prefix}/blobs/`.length)),
    );
    for (const batch of batches(orphans, 1_000)) await this.retry(() => this.bucket.delete(batch));
    return {
      manifests: Object.freeze(manifests),
      stagingObjectsDeleted: stagingObjects.length,
      orphanBlobsDeleted: orphans.length,
    };
  }

  /** Explicit, offline reclamation for one quiescent and exclusive prefix. */
  async reclaimReleased(input: {
    prefix: string;
    released: readonly R2ReleasedManifest[];
    retained: readonly string[];
  }): Promise<R2ReclaimResult> {
    // Freeze a validated snapshot before the first await.
    if (
      !input ||
      typeof input !== "object" ||
      input.prefix !== this.prefix ||
      !Array.isArray(input.released) ||
      !Array.isArray(input.retained)
    ) {
      throw new TypeError("invalid R2 release input or prefix");
    }
    const released = new Map<string, readonly string[]>();
    for (const receipt of input.released) {
      if (
        !receipt ||
        typeof receipt !== "object" ||
        !validDigest(receipt.manifestSha256) ||
        !Array.isArray(receipt.fileSha256) ||
        receipt.fileSha256.length < 1 ||
        receipt.fileSha256.length > FILE_COUNT_LIMIT
      ) {
        throw new TypeError("invalid R2 release receipt");
      }
      const files: string[] = [];
      for (let index = 0; index < receipt.fileSha256.length; index++) {
        if (!(index in receipt.fileSha256)) throw new TypeError("sparse R2 release receipt");
        const digest: unknown = receipt.fileSha256[index];
        const previous = files[index - 1];
        if (!validDigest(digest) || (previous !== undefined && digest <= previous))
          throw new TypeError("invalid R2 release receipt");
        files.push(digest);
      }
      if (files.includes(receipt.manifestSha256))
        throw new TypeError("raw manifest digest in R2 file receipt");
      Object.freeze(files);
      const prior = released.get(receipt.manifestSha256);
      if (
        prior &&
        (prior.length !== files.length || prior.some((digest, index) => digest !== files[index]))
      )
        throw new TypeError("inconsistent R2 release receipts");
      released.set(receipt.manifestSha256, files);
    }
    const retained = new Set<string>();
    for (const digest of input.retained) {
      if (!validDigest(digest)) throw new TypeError("invalid retained R2 manifest digest");
      retained.add(digest);
    }
    const candidates = new Map([...released].filter(([digest]) => !retained.has(digest)));
    const markerPrefix = `${this.prefix}/manifests/`;
    const inventory = async (): Promise<Set<string>> => {
      const keys = await this.listKeysStrict(markerPrefix);
      const digests = new Set<string>();
      for (const key of keys) {
        const name = key.slice(markerPrefix.length);
        const digest = name.endsWith(".json") ? name.slice(0, -5) : "";
        if (!validDigest(digest)) return failClosed();
        digests.add(digest);
      }
      return digests;
    };

    const before = await inventory();
    for (const digest of retained) {
      if (!before.has(digest)) return failClosed();
    }
    for (const digest of candidates.keys()) {
      // A known marker omitted by listing makes the inventory unusable.
      if (!before.has(digest) && (await this.readManifest(digest))) return failClosed();
    }
    const referenced = new Set<string>();
    for (const digest of before) {
      const manifest = await this.readManifest(digest);
      if (!manifest) return failClosed();
      if (candidates.has(digest)) await this.verifyManifestBytes(manifest);
      const files = [...new Set(manifest.files.map((file) => file.sha256))].sort();
      const receipt = released.get(digest);
      if (
        receipt &&
        (files.length !== receipt.length || files.some((file, index) => file !== receipt[index]))
      )
        return failClosed();
      if (!candidates.has(digest)) {
        await this.verifyBundle(manifest);
        referenced.add(digest);
        for (const file of files) referenced.add(file);
      }
    }
    const blobs = new Set<string>();
    for (const [digest, files] of candidates) {
      blobs.add(digest);
      for (const file of files) blobs.add(file);
    }
    const deletable = [...blobs].filter((digest) => !referenced.has(digest)).sort();
    // A previous attempt may already have removed candidate blobs.
    const present = new Set<string>();
    await inBatches(deletable, 4, async (digest) => {
      const object = await this.retry(() => this.bucket.get(this.blobKey(digest)));
      if (!object) return;
      await this.verifyBody(object, digest);
      present.add(digest);
    });

    let deletedManifests = 0;
    for (const digest of candidates.keys()) {
      if (!before.has(digest)) continue;
      const key = this.manifestKey(digest);
      await this.retry(() => this.bucket.delete(key));
      if (await this.readObjectBytes(key, METADATA_LIMIT)) return failClosed();
      deletedManifests++;
    }
    const after = await inventory();
    for (const digest of before) {
      if (candidates.has(digest)) {
        if (after.has(digest)) return failClosed();
      } else if (!after.has(digest)) return failClosed();
    }
    if (after.size !== before.size - deletedManifests) return failClosed();
    for (const digest of after) {
      const manifest = await this.readManifest(digest);
      if (!manifest) return failClosed();
      await this.verifyBundle(manifest);
    }
    let deletedBlobs = 0;
    const keys = deletable
      .filter((digest) => present.has(digest))
      .map((digest) => this.blobKey(digest));
    for (const group of batches(keys, 256)) {
      await this.retry(() => this.bucket.delete(group));
      await inBatches(group, 4, async (key) => {
        const stale = await this.retry(() => this.bucket.get(key));
        if (stale) {
          await stale.body.cancel().catch(() => undefined);
          failClosed();
        }
      });
      deletedBlobs += group.length;
    }
    return { deletedManifests, deletedBlobs, sharedBlobs: blobs.size - deletable.length };
  }

  private async publishBlob(blob: StagedBlob): Promise<void> {
    const key = this.blobKey(blob.digest);
    const exists = await this.retry(async () => {
      const prior = await this.bucket.get(key);
      if (!prior) return false;
      await this.verifyBody(prior, blob.digest, blob.byteSize);
      return true;
    });
    if (exists) return;
    const chunkKeys = Array.from(
      { length: blob.chunkCount },
      (_, index) => `${blob.prefix}${index.toString().padStart(8, "0")}`,
    );
    let uploaded = false;
    for (let attempt = 0; attempt < this.attempts; attempt++) {
      try {
        const fixedLength = new FixedLengthStream(blob.byteSize);
        const transfer = new AbortController();
        const copy = streamChunks(this.bucket, chunkKeys, this.retry.bind(this)).pipeTo(
          fixedLength.writable,
          { signal: transfer.signal },
        );
        // A rejected PUT may not consume its input. Stop the corresponding
        // staging reads before retry or cleanup, including a blocked stream.
        const upload = Promise.resolve().then(() =>
          this.bucket.put(key, fixedLength.readable, {
            customMetadata: { sha256: blob.digest, byteSize: String(blob.byteSize) },
          }),
        );
        try {
          await Promise.all([copy, upload]);
        } catch (error) {
          transfer.abort();
          await Promise.allSettled([copy, upload]);
          throw error;
        }
        uploaded = true;
        break;
      } catch {
        if (attempt + 1 < this.attempts) {
          await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs * 2 ** attempt));
        }
      }
    }
    if (!uploaded) throw new AssetBundleError("backend_unavailable");
    await this.verifyBlob(key, blob.digest, blob.byteSize);
  }

  private async publishManifest(manifest: VerifiedAssetManifest): Promise<void> {
    const key = this.manifestKey(manifest.manifestSha256);
    const body = JSON.stringify(manifest);
    const oldBytes = await this.readObjectBytes(key, METADATA_LIMIT);
    if (oldBytes) {
      if (new TextDecoder().decode(oldBytes) !== body) return failClosed();
      return;
    }
    await this.retry(() =>
      this.bucket.put(key, body, {
        httpMetadata: { contentType: "application/json" },
        customMetadata: { manifestSha256: manifest.manifestSha256, version: "1" },
      }),
    );
    const savedBytes = await this.readObjectBytes(key, METADATA_LIMIT);
    if (!savedBytes) return failClosed();
    if (new TextDecoder().decode(savedBytes) !== body) return failClosed();
  }

  private async readManifest(digest: string): Promise<VerifiedAssetManifest | null> {
    const bytes = await this.readObjectBytes(this.manifestKey(digest), METADATA_LIMIT);
    if (!bytes) return null;
    try {
      return validateManifest(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown,
        digest,
      );
    } catch {
      return failClosed();
    }
  }

  private verifyManifestMapping(bytes: Uint8Array, manifest: VerifiedAssetManifest): void {
    if (bytes.byteLength > MANIFEST_LIMIT || digestHex(bytes) !== manifest.manifestSha256)
      failClosed();
    if (manifest.entrypoint !== undefined) {
      if (
        !matchesWorkerManifestBytes(
          bytes,
          manifest as VerifiedAssetManifest & { entrypoint: string },
        )
      )
        failClosed();
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
    } catch {
      failClosed();
    }
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      Object.keys(parsed).length !== 1 ||
      !Array.isArray((parsed as { files?: unknown }).files)
    )
      failClosed();
    const declarations = (parsed as { files: unknown[] }).files;
    if (declarations.length !== manifest.files.length) failClosed();
    for (let index = 0; index < declarations.length; index++) {
      const declared = declarations[index];
      const stored = manifest.files[index];
      if (
        !declared ||
        typeof declared !== "object" ||
        Array.isArray(declared) ||
        !stored ||
        Object.keys(declared).length !== 4 ||
        (declared as Record<string, unknown>).path !== stored.path ||
        (declared as Record<string, unknown>).sha256 !== stored.sha256 ||
        (declared as Record<string, unknown>).mediaType !== stored.mediaType ||
        typeof (declared as Record<string, unknown>).url !== "string"
      )
        failClosed();
    }
  }

  private async verifyManifestBytes(manifest: VerifiedAssetManifest): Promise<Uint8Array> {
    const key = this.blobKey(manifest.manifestSha256);
    const bytes = await this.readBlobBytes(key, MANIFEST_LIMIT);
    this.verifyManifestMapping(bytes, manifest);
    return bytes;
  }

  private async verifyBundle(manifest: VerifiedAssetManifest): Promise<void> {
    await this.verifyManifestBytes(manifest);
    const sizes = new Map<string, number>();
    for (const file of manifest.files) {
      const prior = sizes.get(file.sha256);
      if (prior !== undefined && prior !== file.byteSize) return failClosed();
      sizes.set(file.sha256, file.byteSize);
    }
    await inBatches([...sizes], 4, ([digest, size]) =>
      this.verifyBlob(this.blobKey(digest), digest, size),
    );
  }

  private async readVerifiedBlob(key: string, digest: string, size: number): Promise<Uint8Array[]> {
    if (size > INLINE_VERIFY_LIMIT) return failClosed();
    return this.retry(async () => {
      const object = await this.bucket.get(key);
      if (!object) return failClosed();
      if (!object.etag) return rejectUnreadBody(object);
      if (object.size !== undefined && object.size !== size) return rejectUnreadBody(object);
      const hash = sha256.create();
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      const reader = object.body.getReader();
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          bytes += part.value.byteLength;
          if (bytes > INLINE_VERIFY_LIMIT || bytes > size) {
            await reader.cancel().catch(() => undefined);
            return failClosed();
          }
          hash.update(part.value);
          if (part.value.byteLength > 0) chunks.push(part.value);
        }
      } catch (error) {
        await reader.cancel().catch(() => undefined);
        if (error instanceof AssetBundleError) throw error;
        throw new Error("R2 object stream failed");
      } finally {
        reader.releaseLock();
      }
      if (bytes !== size || hex(hash.digest()) !== digest) return failClosed();
      return chunks;
    });
  }

  private async verifyBlob(key: string, digest: string, size?: number): Promise<{ etag: string }> {
    return this.retry(async () => {
      const object = await this.bucket.get(key);
      if (!object) return failClosed();
      return this.verifyBody(object, digest, size);
    });
  }

  private async verifyBody(
    object: R2BodyObject,
    digest: string,
    size?: number,
  ): Promise<{ etag: string }> {
    if (!object.etag) return rejectUnreadBody(object);
    if (size !== undefined && object.size !== undefined && object.size !== size)
      return rejectUnreadBody(object);
    const hash = sha256.create();
    let bytes = 0;
    const reader = object.body.getReader();
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        bytes += part.value.byteLength;
        if (bytes > FILE_LIMIT || (size !== undefined && bytes > size)) {
          await reader.cancel().catch(() => undefined);
          return failClosed();
        }
        hash.update(part.value);
      }
    } finally {
      reader.releaseLock();
    }
    if ((size !== undefined && bytes !== size) || hex(hash.digest()) !== digest)
      return failClosed();
    return { etag: object.etag };
  }

  private async readObjectBytes(key: string, limit: number): Promise<Uint8Array | null> {
    return this.retry(async () => {
      const object = await this.bucket.get(key);
      if (!object) return null;
      if (object.size !== undefined && object.size > limit) return rejectUnreadBody(object);
      return readStream(object.body, limit);
    });
  }

  private async readBlobBytes(key: string, limit: number): Promise<Uint8Array> {
    const bytes = await this.readObjectBytes(key, limit);
    if (!bytes) return failClosed();
    return bytes;
  }

  private async readStaged(blob: StagedBlob, limit: number): Promise<Uint8Array> {
    if (blob.byteSize > limit) return failClosed();
    const keys = Array.from(
      { length: blob.chunkCount },
      (_, index) => `${blob.prefix}${index.toString().padStart(8, "0")}`,
    );
    return this.retry(() =>
      readStream(streamChunks(this.bucket, keys, this.retry.bind(this)), limit),
    );
  }

  private async listManifests(): Promise<string[]> {
    const keys = await this.listKeys(`${this.prefix}/manifests/`);
    return keys
      .map((key) => key.slice(`${this.prefix}/manifests/`.length))
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -5))
      .filter(validDigest);
  }

  private async listKeysStrict(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    const seenKeys = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await this.retry(() => this.bucket.list({ prefix, cursor, limit: 1_000 }));
      if (
        !page ||
        !Array.isArray(page.objects) ||
        typeof page.truncated !== "boolean" ||
        page.objects.length > 1_000 ||
        (page.truncated &&
          (page.objects.length === 0 ||
            typeof page.cursor !== "string" ||
            !page.cursor ||
            seenCursors.has(page.cursor))) ||
        (!page.truncated && page.cursor !== undefined)
      )
        return failClosed();
      for (const object of page.objects) {
        if (
          !object ||
          typeof object.key !== "string" ||
          !object.key.startsWith(prefix) ||
          seenKeys.has(object.key)
        )
          return failClosed();
        seenKeys.add(object.key);
        keys.push(object.key);
      }
      cursor = page.truncated ? page.cursor : undefined;
      if (cursor) seenCursors.add(cursor);
    } while (cursor);
    return keys;
  }

  private async listKeys(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.retry(() => this.bucket.list({ prefix, cursor, limit: 1_000 }));
      for (const object of page.objects) if (object.key.startsWith(prefix)) keys.push(object.key);
      cursor = page.truncated ? page.cursor : undefined;
      if (page.truncated && !cursor) return failClosed();
    } while (cursor);
    return keys;
  }

  private async deletePrefix(prefix: string): Promise<void> {
    const keys = await this.listKeys(prefix);
    for (const batch of batches(keys, 1_000)) await this.retry(() => this.bucket.delete(batch));
  }
}

class R2BlobSink implements AssetBlobSink {
  private readonly id = crypto.randomUUID();
  private readonly hash = sha256.create();
  private state: "open" | "committed" | "aborted" = "open";
  private bytes = 0;
  private chunks = 0;
  private pending: Uint8Array | undefined;
  private buffered = 0;
  private readonly prefix: string;
  get isClosed(): boolean {
    return this.state !== "open";
  }
  get isCommitted(): boolean {
    return this.state === "committed";
  }

  constructor(
    private readonly bucket: R2BucketLike,
    private readonly retry: <T>(fn: () => Promise<T>) => Promise<T>,
    stagePrefix: string,
    private readonly onCommit: (blob: StagedBlob) => void,
  ) {
    this.prefix = `${stagePrefix}blobs/${this.id}/`;
  }

  private async flush(): Promise<void> {
    if (!this.pending || this.buffered === 0) return;
    const part = this.pending.subarray(0, this.buffered);
    const key = `${this.prefix}${this.chunks.toString().padStart(8, "0")}`;
    await this.retry(() =>
      this.bucket.put(key, part, {
        customMetadata: { kind: "asset-stage-chunk", blob: this.id, index: String(this.chunks) },
      }),
    );
    this.chunks++;
    this.pending = undefined;
    this.buffered = 0;
  }

  async write(chunk: Uint8Array): Promise<void> {
    if (this.state !== "open") throw new Error("R2 blob sink is not open");
    if (this.bytes + chunk.byteLength > FILE_LIMIT)
      throw new AssetBundleError("artifact_too_large");
    // A network read boundary is not an R2 part boundary. Keep at most
    // one private chunk and release it when its PUT has been acknowledged.
    for (let offset = 0; offset < chunk.byteLength; ) {
      const take = Math.min(CHUNK_SIZE - this.buffered, chunk.byteLength - offset);
      const needed = this.buffered + take;
      if (!this.pending || this.pending.byteLength < needed) {
        const capacity = Math.max(needed, (this.pending?.byteLength ?? 0) * 2, 4096);
        const next = new Uint8Array(Math.min(CHUNK_SIZE, capacity));
        if (this.pending) next.set(this.pending.subarray(0, this.buffered));
        this.pending = next;
      }
      const part = chunk.subarray(offset, offset + take);
      this.pending.set(part, this.buffered);
      this.buffered += take;
      this.hash.update(part);
      this.bytes += take;
      offset += take;
      if (this.buffered === CHUNK_SIZE) await this.flush();
    }
  }

  async commit(expectedDigest: string): Promise<void> {
    if (this.state !== "open" || !validDigest(expectedDigest))
      throw new Error("invalid R2 blob commit");
    if (hex(this.hash.digest()) !== expectedDigest) throw new AssetBundleError("artifact_invalid");
    await this.flush();
    this.state = "committed";
    this.onCommit({
      digest: expectedDigest,
      byteSize: this.bytes,
      chunkCount: this.chunks,
      prefix: this.prefix,
    });
  }

  async abort(): Promise<void> {
    if (this.state === "aborted" || this.state === "committed") return;
    this.state = "aborted";
    this.pending = undefined;
    this.buffered = 0;
    const page = await this.retry(() => this.bucket.list({ prefix: this.prefix, limit: 1_000 }));
    const keys = page.objects.map((object) => object.key);
    if (page.truncated) throw new AssetBundleError("backend_unavailable");
    if (keys.length) await this.retry(() => this.bucket.delete(keys));
  }
}

// Wait for every in-flight copy before a caller may abort its staging
// prefix. Neither failure nor retry can publish a partial manifest.
async function inBatches<T>(
  items: readonly T[],
  limit: number,
  operation: (item: T) => Promise<unknown>,
): Promise<void> {
  for (const group of batches(items, limit)) {
    const results = await Promise.allSettled(group.map(operation));
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }
}

function batches<T>(items: readonly T[], limit: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += limit)
    result.push(items.slice(index, index + limit));
  return result;
}
