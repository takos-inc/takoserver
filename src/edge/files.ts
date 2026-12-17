import { createReadStream } from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm, stat, chmod } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { sha256 } from "@noble/hashes/sha2.js";
import { BUNDLE_LIMIT, FILE_COUNT_LIMIT, FILE_LIMIT, MANIFEST_LIMIT } from "./assets.ts";
import type {
  AssetBlobSink,
  AssetBundleStorage,
  AssetBundleTransaction,
  VerifiedAssetFile,
  VerifiedAssetManifest,
} from "./assets.ts";
import { matchesWorkerManifestBytes, validStoredWorkerManifest } from "./worker-bundle.ts";

const DIGEST_RE = /^[a-f0-9]{64}$/;
const STORAGE_ERROR = "Asset bundle storage is unavailable or corrupt";
// Single-pass in-memory verification cap (256 KiB); larger blobs stream with O(1) memory.
const INLINE_VERIFY_LIMIT = 262_144;

function digestHex(bytes: Uint8Array): string {
  return Array.from(sha256(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isDigest(value: unknown): value is string {
  return typeof value === "string" && DIGEST_RE.test(value);
}

function hasControl(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function validateManifest(value: unknown, expectedDigest?: string): VerifiedAssetManifest {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error(STORAGE_ERROR);
  const manifest = value as Partial<VerifiedAssetManifest>;
  if (manifest.entrypoint !== undefined && !validStoredWorkerManifest(value))
    throw new Error(STORAGE_ERROR);
  if (
    !isDigest(manifest.manifestSha256) ||
    (expectedDigest !== undefined && manifest.manifestSha256 !== expectedDigest) ||
    !Number.isSafeInteger(manifest.fileCount) ||
    typeof manifest.totalBytes !== "number" ||
    !Number.isSafeInteger(manifest.totalBytes) ||
    !Array.isArray(manifest.files) ||
    manifest.fileCount !== manifest.files.length ||
    manifest.files.length < 1 ||
    manifest.files.length > FILE_COUNT_LIMIT ||
    manifest.totalBytes > BUNDLE_LIMIT
  )
    throw new Error(STORAGE_ERROR);
  let totalBytes = 0;
  const paths = new Set<string>();
  for (const file of manifest.files as VerifiedAssetFile[]) {
    const segments = typeof file?.path === "string" ? file.path.split("/") : [];
    if (
      !file ||
      typeof file !== "object" ||
      typeof file.path !== "string" ||
      file.path.length === 0 ||
      !file.path.isWellFormed() ||
      new TextEncoder().encode(file.path).byteLength > 1024 ||
      file.path.startsWith("/") ||
      file.path.endsWith("/") ||
      file.path.includes("\\") ||
      file.path.includes("?") ||
      file.path.includes("#") ||
      hasControl(file.path) ||
      segments.some((part) => part === "" || part === "." || part === "..") ||
      !isDigest(file.sha256) ||
      typeof file.mediaType !== "string" ||
      !Number.isSafeInteger(file.byteSize) ||
      file.byteSize < 0 ||
      file.byteSize > FILE_LIMIT ||
      paths.has(file.path)
    )
      throw new Error(STORAGE_ERROR);
    paths.add(file.path);
    totalBytes += file.byteSize;
    if (!Number.isSafeInteger(totalBytes)) throw new Error(STORAGE_ERROR);
  }
  if (totalBytes !== manifest.totalBytes) throw new Error(STORAGE_ERROR);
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

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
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

async function readVerifiedFile(
  path: string,
  expected: string,
  expectedSize: number,
): Promise<Uint8Array[]> {
  if (expectedSize > INLINE_VERIFY_LIMIT) throw new Error(STORAGE_ERROR);
  const fileStat = await stat(path).catch(() => null);
  if (!fileStat?.isFile() || fileStat.size !== expectedSize) throw new Error(STORAGE_ERROR);
  const hash = sha256.create();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for await (const raw of createReadStream(path)) {
      const chunk = raw instanceof Uint8Array ? raw : Buffer.from(raw);
      bytes += chunk.byteLength;
      if (bytes > INLINE_VERIFY_LIMIT || bytes > expectedSize) throw new Error(STORAGE_ERROR);
      hash.update(chunk);
      if (chunk.byteLength > 0) chunks.push(chunk);
    }
  } catch {
    throw new Error(STORAGE_ERROR);
  }
  if (
    bytes !== expectedSize ||
    Array.from(hash.digest(), (byte) => byte.toString(16).padStart(2, "0")).join("") !== expected
  ) {
    throw new Error(STORAGE_ERROR);
  }
  return chunks;
}

async function verifyFile(path: string, expected: string): Promise<void> {
  const hash = sha256.create();
  try {
    for await (const chunk of createReadStream(path)) hash.update(chunk as Uint8Array);
  } catch {
    throw new Error(STORAGE_ERROR);
  }
  if (
    Array.from(hash.digest(), (byte) => byte.toString(16).padStart(2, "0")).join("") !== expected
  ) {
    throw new Error(STORAGE_ERROR);
  }
}

async function readManifest(
  directory: string,
  expectedDigest?: string,
): Promise<VerifiedAssetManifest> {
  const text = await readFile(join(directory, "manifest.json"), "utf8");
  try {
    return validateManifest(JSON.parse(text) as unknown, expectedDigest);
  } catch {
    throw new Error(STORAGE_ERROR);
  }
}

async function verifyManifestMapping(
  directory: string,
  manifest: VerifiedAssetManifest,
): Promise<Uint8Array> {
  let bytes: Uint8Array;
  try {
    bytes = await readFile(join(directory, "blobs", manifest.manifestSha256));
  } catch {
    throw new Error(STORAGE_ERROR);
  }
  if (bytes.byteLength > MANIFEST_LIMIT || digestHex(bytes) !== manifest.manifestSha256) {
    throw new Error(STORAGE_ERROR);
  }
  if (manifest.entrypoint !== undefined) {
    if (
      !matchesWorkerManifestBytes(bytes, manifest as VerifiedAssetManifest & { entrypoint: string })
    )
      throw new Error(STORAGE_ERROR);
    return bytes;
  }
  let declaration: unknown;
  try {
    declaration = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new Error(STORAGE_ERROR);
  }
  if (
    declaration === null ||
    typeof declaration !== "object" ||
    Array.isArray(declaration) ||
    Object.keys(declaration).length !== 1 ||
    !Array.isArray((declaration as { files?: unknown }).files)
  )
    throw new Error(STORAGE_ERROR);
  const declared = (declaration as { files: unknown[] }).files;
  if (declared.length !== manifest.files.length) throw new Error(STORAGE_ERROR);
  for (let index = 0; index < declared.length; index++) {
    const raw = declared[index];
    const stored = manifest.files[index];
    if (
      raw === null ||
      typeof raw !== "object" ||
      Array.isArray(raw) ||
      !stored ||
      Object.keys(raw).length !== 4 ||
      (raw as Record<string, unknown>).path !== stored.path ||
      (raw as Record<string, unknown>).sha256 !== stored.sha256 ||
      (raw as Record<string, unknown>).mediaType !== stored.mediaType ||
      typeof (raw as Record<string, unknown>).url !== "string"
    )
      throw new Error(STORAGE_ERROR);
  }
  return bytes;
}

export class FileAssets implements AssetBundleStorage {
  private constructor(private readonly root: string) {}

  static async open(root: string): Promise<FileAssets> {
    const absolute = resolve(root);
    // Retain the legacy staging directory without adopting or deleting old uploads.
    await mkdir(join(absolute, "staging"), { recursive: true, mode: 0o700 });
    await mkdir(join(absolute, "bundles"), { recursive: true, mode: 0o700 });
    await chmod(absolute, 0o700);
    await chmod(join(absolute, "staging"), 0o700);
    await chmod(join(absolute, "bundles"), 0o700);
    await syncDirectory(absolute);
    return new FileAssets(absolute);
  }

  async beginBundle(): Promise<AssetBundleTransaction> {
    // Moving a sealed directory to a different parent can require write
    // access to the directory itself. Publish by renaming within one parent.
    // Readers and recovery only consider names that are complete digests.
    const bundles = join(this.root, "bundles");
    const stage = join(bundles, `.stage-${randomUUID()}`);
    const blobs = join(stage, "blobs");
    await mkdir(stage, { mode: 0o700 });
    try {
      await mkdir(blobs, { mode: 0o700 });
    } catch (error) {
      await rm(stage, { recursive: true, force: true });
      throw error;
    }
    const staged = new Map<string, number>();
    const sinks = new Set<BlobSink>();
    let state: "open" | "committing" | "committed" | "aborted" = "open";

    const abort = async (): Promise<void> => {
      if (state === "committed" || state === "aborted") return;
      // Never unseal the directory while commit can publish it.
      if (state === "committing") throw new Error("bundle commit in progress");
      state = "aborted";
      await Promise.all(Array.from(sinks, (sink) => sink.abort()));
      await makeWritable(stage);
      await rm(stage, { recursive: true, force: true });
      await syncDirectory(bundles);
    };

    return {
      beginBlob: async () => {
        if (state !== "open") throw new Error("bundle transaction is not open");
        if (sinks.size >= FILE_COUNT_LIMIT + 1) throw new Error("bundle exceeds file count limit");
        const sink = new BlobSink(blobs, (digest, size) => staged.set(digest, size));
        sinks.add(sink);
        await sink.open();
        return sink;
      },
      commit: async (manifest) => {
        if (state !== "open") throw new Error("bundle transaction is not open");
        state = "committing";
        try {
          const checked = validateManifest(manifest);
          if (sinks.size !== staged.size && Array.from(sinks).some((sink) => !sink.isClosed)) {
            throw new Error("bundle has an uncommitted blob sink");
          }
          if (
            !staged.has(checked.manifestSha256) ||
            checked.files.some((file) => staged.get(file.sha256) !== file.byteSize)
          ) {
            throw new Error("bundle manifest references unstaged content");
          }
          await verifyManifestMapping(stage, checked);
          const manifestFile = await open(join(stage, "manifest.json"), "wx", 0o600);
          try {
            await manifestFile.writeFile(JSON.stringify(checked));
            await manifestFile.sync();
          } finally {
            await manifestFile.close();
          }
          await chmod(join(stage, "manifest.json"), 0o444);
          await chmod(blobs, 0o555);
          await chmod(stage, 0o555);
          await syncDirectory(blobs);
          await syncDirectory(stage);

          const destination = join(bundles, checked.manifestSha256);
          try {
            await rename(stage, destination);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== "EEXIST" && code !== "ENOTEMPTY") throw error;
            const prior = await readManifest(destination, checked.manifestSha256);
            if (JSON.stringify(prior) !== JSON.stringify(checked))
              throw new Error("manifest digest already committed with different metadata");
            await verifyBundle(destination, prior);
            await makeWritable(stage);
            await rm(stage, { recursive: true, force: true });
          }
          state = "committed";
          await syncDirectory(bundles);
        } catch (error) {
          if (state !== "committed") state = "open";
          throw error;
        }
      },
      abort,
    };
  }

  async openManifest(manifestSha256: string): Promise<VerifiedAssetManifest | null> {
    if (!isDigest(manifestSha256)) return null;
    const directory = join(this.root, "bundles", manifestSha256);
    try {
      const manifest = await readManifest(directory, manifestSha256);
      await verifyBundle(directory, manifest);
      return manifest;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async recover(): Promise<readonly VerifiedAssetManifest[]> {
    const entries = await readdir(join(this.root, "bundles"), { withFileTypes: true });
    const recovered: VerifiedAssetManifest[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !isDigest(entry.name)) continue;
      const directory = join(this.root, "bundles", entry.name);
      const manifest = await readManifest(directory, entry.name);
      await verifyBundle(directory, manifest);
      recovered.push(manifest);
    }
    return Object.freeze(recovered);
  }

  async openBlob(
    sha256Digest: string,
    manifestSha256?: string,
  ): Promise<ReadableStream<Uint8Array> | null> {
    if (!isDigest(sha256Digest)) return null;
    if (manifestSha256 !== undefined) {
      if (!isDigest(manifestSha256)) return null;
      return this.openBlobInBundle(sha256Digest, manifestSha256);
    }
    const entries = await readdir(join(this.root, "bundles"), { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !isDigest(entry.name)) continue;
      const stream = await this.openBlobInBundle(sha256Digest, entry.name);
      if (stream) return stream;
    }
    return null;
  }

  private async openBlobInBundle(
    sha256Digest: string,
    manifestSha256: string,
  ): Promise<ReadableStream<Uint8Array> | null> {
    const directory = join(this.root, "bundles", manifestSha256);
    let manifest: VerifiedAssetManifest;
    try {
      manifest = await readManifest(directory, manifestSha256);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    const isManifestBlob = manifest.manifestSha256 === sha256Digest;
    const record = manifest.files.find((file) => file.sha256 === sha256Digest);
    if (!isManifestBlob && !record) return null;
    const manifestBytes = await verifyManifestMapping(directory, manifest);
    if (isManifestBlob) {
      if (record && manifestBytes.byteLength !== record.byteSize) throw new Error(STORAGE_ERROR);
      return chunksToStream(manifestBytes.byteLength > 0 ? [manifestBytes] : []);
    }
    const blob = join(directory, "blobs", sha256Digest);
    if (record && record.byteSize <= INLINE_VERIFY_LIMIT) {
      const chunks = await readVerifiedFile(blob, sha256Digest, record.byteSize);
      return chunksToStream(chunks);
    }
    if (record) {
      const fileStat = await stat(blob).catch(() => null);
      if (!fileStat?.isFile() || fileStat.size !== record.byteSize) throw new Error(STORAGE_ERROR);
    }
    await verifyFile(blob, sha256Digest);
    return Readable.toWeb(createReadStream(blob)) as unknown as ReadableStream<Uint8Array>;
  }
}

class BlobSink implements AssetBlobSink {
  private handle: Awaited<ReturnType<typeof open>> | undefined;
  private readonly path: string;
  private readonly hash = sha256.create();
  private state: "new" | "open" | "committed" | "aborted" = "new";
  private bytes = 0;
  get isClosed(): boolean {
    return this.state === "committed" || this.state === "aborted";
  }

  constructor(
    private readonly blobs: string,
    private readonly onCommit: (digest: string, size: number) => void,
  ) {
    this.path = join(blobs, `.blob-${randomUUID()}.tmp`);
  }

  async open(): Promise<void> {
    if (this.state !== "new") throw new Error("blob sink already opened");
    this.handle = await open(this.path, "wx", 0o600);
    this.state = "open";
  }

  async write(chunk: Uint8Array): Promise<void> {
    if (this.state !== "open" || !this.handle) throw new Error("blob sink is not open");
    if (this.bytes + chunk.byteLength > FILE_LIMIT) throw new Error("blob exceeds file size limit");
    let offset = 0;
    while (offset < chunk.byteLength) {
      const result = await this.handle.write(chunk, offset, chunk.byteLength - offset, null);
      if (result.bytesWritten < 1) throw new Error("short blob write");
      offset += result.bytesWritten;
    }
    this.hash.update(chunk);
    this.bytes += chunk.byteLength;
  }

  async commit(expectedDigest: string): Promise<void> {
    if (this.state !== "open" || !this.handle || !DIGEST_RE.test(expectedDigest)) {
      throw new Error("invalid blob commit");
    }
    const actual = Array.from(this.hash.digest(), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    if (actual !== expectedDigest) throw new Error("blob digest mismatch");
    await this.handle.sync();
    await this.handle.close();
    this.handle = undefined;
    await chmod(this.path, 0o444);
    const destination = join(this.blobs, expectedDigest);
    try {
      await rename(this.path, destination);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "ENOTEMPTY") throw error;
      await verifyFile(destination, expectedDigest);
      await rm(this.path, { force: true });
    }
    this.state = "committed";
    this.onCommit(expectedDigest, this.bytes);
  }

  async abort(): Promise<void> {
    if (this.state === "aborted" || this.state === "committed") return;
    this.state = "aborted";
    await this.handle?.close().catch(() => undefined);
    this.handle = undefined;
    await rm(this.path, { force: true });
  }
}

async function verifyBundle(directory: string, manifest: VerifiedAssetManifest): Promise<void> {
  const blobs = join(directory, "blobs");
  await verifyManifestMapping(directory, manifest);
  await verifyFile(join(blobs, manifest.manifestSha256), manifest.manifestSha256);
  for (const file of manifest.files) {
    const path = join(blobs, file.sha256);
    const fileStat = await stat(path).catch(() => null);
    if (!fileStat?.isFile() || fileStat.size !== file.byteSize) throw new Error(STORAGE_ERROR);
    await verifyFile(path, file.sha256);
  }
}

async function makeWritable(directory: string): Promise<void> {
  await chmod(directory, 0o700).catch(() => undefined);
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await makeWritable(path);
    else await chmod(path, 0o600).catch(() => undefined);
  }
}
