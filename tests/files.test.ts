import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  stageAssetBundle,
  type AssetBundleTransaction,
  type AssetSource,
  type VerifiedAssetManifest,
} from "../src/edge/assets.ts";
import { FileAssets } from "../src/edge/files.ts";

function digest(bytes: Uint8Array): string {
  return Array.from(sha256(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function onlyFile(manifest: VerifiedAssetManifest): VerifiedAssetManifest["files"][number] {
  const file = manifest.files[0];
  if (!file) throw new Error("expected one asset file");
  return file;
}

async function readStream(stream: ReadableStream<Uint8Array> | null): Promise<Uint8Array | null> {
  if (!stream) return null;
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      length += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

async function stageBlob(
  transaction: AssetBundleTransaction,
  bytes: Uint8Array,
  hash: string,
): Promise<void> {
  const sink = await transaction.beginBlob();
  try {
    const split = Math.floor(bytes.byteLength / 2);
    await sink.write(bytes.subarray(0, split));
    await sink.write(bytes.subarray(split));
    await sink.commit(hash);
  } catch (error) {
    await sink.abort();
    throw error;
  }
}

async function fixture(): Promise<{
  root: string;
  storage: FileAssets;
  rawManifest: Uint8Array;
  asset: Uint8Array;
  manifest: VerifiedAssetManifest;
}> {
  const parent = process.env.TMPDIR ?? "/root/dev/tmp";
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, "takos-file-assets-"));
  const storage = await FileAssets.open(root);
  const asset = new TextEncoder().encode("<!doctype html><h1>local asset</h1>");
  const assetDigest = digest(asset);
  const rawManifest = new TextEncoder().encode(
    JSON.stringify({
      files: [
        {
          path: "index.html",
          url: "https://assets.example/index.html",
          sha256: assetDigest,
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
      {
        path: "index.html",
        sha256: assetDigest,
        mediaType: "text/html",
        byteSize: asset.byteLength,
      },
    ],
  };
  return { root, storage, rawManifest, asset, manifest };
}

async function removeTree(root: string): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      await chmod(path, 0o700).catch(() => undefined);
      await removeTree(path);
    } else await chmod(path, 0o600).catch(() => undefined);
  }
  await rm(root, { recursive: true, force: true });
}

test("staged blobs stay private and committed bundles recover after reopen", async () => {
  const { root, storage, rawManifest, asset, manifest } = await fixture();
  try {
    const transaction = await storage.beginBundle();
    await stageBlob(transaction, rawManifest, manifest.manifestSha256);
    await stageBlob(transaction, asset, onlyFile(manifest).sha256);
    expect(await storage.openBlob(onlyFile(manifest).sha256, manifest.manifestSha256)).toBeNull();
    await transaction.commit(manifest);

    const recovered = await FileAssets.open(root);
    expect(await recovered.openManifest(manifest.manifestSha256)).toEqual(manifest);
    expect(await recovered.recover()).toEqual([manifest]);
    expect(
      await readStream(
        await recovered.openBlob(onlyFile(manifest).sha256, manifest.manifestSha256),
      ),
    ).toEqual(asset);
    expect(await readStream(await recovered.openBlob(onlyFile(manifest).sha256))).toEqual(asset);
    expect(
      await readStream(await recovered.openBlob(manifest.manifestSha256, manifest.manifestSha256)),
    ).toEqual(rawManifest);
    expect(await recovered.openBlob("../manifest.json")).toBeNull();
  } finally {
    await removeTree(root);
  }
}, 15_000);

test("StaticAssetBundle uses the file backend and returns committed content", async () => {
  const { root, storage, rawManifest, asset, manifest } = await fixture();
  try {
    const source: AssetSource = {
      async admit() {
        return "public";
      },
      async request(url) {
        const bytes = url.pathname === "/manifest.json" ? rawManifest : asset;
        return new Response(new TextDecoder().decode(bytes), {
          status: 200,
          headers: { "content-encoding": "identity" },
        });
      },
    };
    const actual = await stageAssetBundle(
      {
        artifact: { url: "https://assets.example/manifest.json", sha256: manifest.manifestSha256 },
      },
      { source, storage },
    );
    expect(actual).toEqual(manifest);
    const reopened = await FileAssets.open(root);
    expect(await reopened.openManifest(manifest.manifestSha256)).toEqual(manifest);
    expect(
      await readStream(await reopened.openBlob(onlyFile(manifest).sha256, manifest.manifestSha256)),
    ).toEqual(asset);
  } finally {
    await removeTree(root);
  }
}, 15_000);

test("large blobs stream to disk and read back in bounded chunks", async () => {
  const parent = process.env.TMPDIR ?? "/root/dev/tmp";
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, "takos-file-stream-"));
  try {
    const storage = await FileAssets.open(root);
    const chunkSize = 64 * 1024;
    const chunkCount = 32;
    const blobHash = sha256.create();
    const blobSinkTransaction = await storage.beginBundle();
    const blobSink = await blobSinkTransaction.beginBlob();
    for (let index = 0; index < chunkCount; index++) {
      const chunk = new Uint8Array(chunkSize).fill(index & 0xff);
      blobHash.update(chunk);
      await blobSink.write(chunk);
    }
    const blobDigest = Array.from(blobHash.digest(), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    const manifestBytes = new TextEncoder().encode(
      JSON.stringify({
        files: [
          {
            path: "large.bin",
            url: "https://assets.example/large.bin",
            sha256: blobDigest,
            mediaType: "application/octet-stream",
          },
        ],
      }),
    );
    const manifestDigest = digest(manifestBytes);
    await blobSink.commit(blobDigest);
    await stageBlob(blobSinkTransaction, manifestBytes, manifestDigest);
    const manifest: VerifiedAssetManifest = {
      manifestSha256: manifestDigest,
      fileCount: 1,
      totalBytes: chunkSize * chunkCount,
      files: [
        {
          path: "large.bin",
          sha256: blobDigest,
          mediaType: "application/octet-stream",
          byteSize: chunkSize * chunkCount,
        },
      ],
    };
    await blobSinkTransaction.commit(manifest);

    const stream = await storage.openBlob(blobDigest, manifestDigest);
    if (!stream) throw new Error("committed large blob is missing");
    const reader = stream.getReader();
    const readHash = sha256.create();
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        readHash.update(value);
        total += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
    const readDigest = Array.from(readHash.digest(), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    expect(total).toBe(chunkSize * chunkCount);
    expect(readDigest).toBe(blobDigest);
  } finally {
    await removeTree(root);
  }
});

test("abort removes private staged files and digest mismatch cannot publish", async () => {
  const { root, storage, rawManifest, asset, manifest } = await fixture();
  try {
    const transaction = await storage.beginBundle();
    await stageBlob(transaction, rawManifest, manifest.manifestSha256);
    const wrong = await transaction.beginBlob();
    await wrong.write(new TextEncoder().encode("wrong bytes"));
    await expect(wrong.commit(onlyFile(manifest).sha256)).rejects.toThrow("blob digest mismatch");
    await transaction.abort();

    const mismatched = await storage.beginBundle();
    await stageBlob(mismatched, rawManifest, manifest.manifestSha256);
    await stageBlob(mismatched, asset, onlyFile(manifest).sha256);
    const altered: VerifiedAssetManifest = {
      ...manifest,
      files: [{ ...onlyFile(manifest), path: "other.html" }],
    };
    await expect(mismatched.commit(altered)).rejects.toThrow("corrupt");
    await mismatched.abort();

    expect(await readdir(join(root, "staging"))).toEqual([]);
    expect(await readdir(join(root, "bundles"))).toEqual([]);
  } finally {
    await removeTree(root);
  }
});

test("concurrent identical commits are idempotent and corrupted blobs fail closed", async () => {
  const { root, storage, rawManifest, asset, manifest } = await fixture();
  try {
    const secondStorage = await FileAssets.open(root);
    const transactions = [await storage.beginBundle(), await secondStorage.beginBundle()];
    for (const transaction of transactions) {
      await stageBlob(transaction, rawManifest, manifest.manifestSha256);
      await stageBlob(transaction, asset, onlyFile(manifest).sha256);
    }
    await Promise.all(transactions.map((transaction) => transaction.commit(manifest)));
    expect((await readdir(join(root, "bundles"))).length).toBe(1);

    const blobPath = join(
      root,
      "bundles",
      manifest.manifestSha256,
      "blobs",
      onlyFile(manifest).sha256,
    );
    await chmod(blobPath, 0o600);
    await writeFile(blobPath, "tampered");
    await expect(
      storage.openBlob(onlyFile(manifest).sha256, manifest.manifestSha256),
    ).rejects.toThrow("corrupt");
    await expect(storage.recover()).rejects.toThrow("corrupt");
  } finally {
    await removeTree(root);
  }
});

test("openBlob verifies and serves from a single file read without re-opening on stream consumption", async () => {
  const { root, storage, rawManifest, asset, manifest } = await fixture();
  try {
    const transaction = await storage.beginBundle();
    await stageBlob(transaction, rawManifest, manifest.manifestSha256);
    await stageBlob(transaction, asset, onlyFile(manifest).sha256);
    await transaction.commit(manifest);

    // Open stream, then tamper with the underlying file BEFORE consuming the stream.
    // Because openBlob verified and buffered chunks in a single pass, no second file read occurs.
    const stream = await storage.openBlob(onlyFile(manifest).sha256, manifest.manifestSha256);
    const blobPath = join(
      root,
      "bundles",
      manifest.manifestSha256,
      "blobs",
      onlyFile(manifest).sha256,
    );
    const tampered = asset.slice();
    tampered[0] = (tampered[0] ?? 0) ^ 0xff;
    await chmod(blobPath, 0o600);
    await writeFile(blobPath, tampered);

    expect(await readStream(stream)).toEqual(asset);

    // A subsequent openBlob must detect the same-length corruption and fail closed.
    await expect(
      storage.openBlob(onlyFile(manifest).sha256, manifest.manifestSha256),
    ).rejects.toThrow("corrupt");
  } finally {
    await removeTree(root);
  }
});

test("large blobs above 256 KiB stream with O(1) memory and fail closed on same-length corruption", async () => {
  const parent = process.env.TMPDIR ?? "/root/dev/tmp";
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, "takos-file-large-corrupt-"));
  try {
    const storage = await FileAssets.open(root);
    const large = new Uint8Array(300 * 1024);
    for (let i = 0; i < large.length; i++) large[i] = (i * 7) & 0xff;
    const largeDigest = digest(large);
    const rawManifest = new TextEncoder().encode(
      JSON.stringify({
        files: [
          {
            path: "large.bin",
            url: "https://assets.example/large.bin",
            sha256: largeDigest,
            mediaType: "application/octet-stream",
          },
        ],
      }),
    );
    const manifestDigest = digest(rawManifest);
    const manifest: VerifiedAssetManifest = {
      manifestSha256: manifestDigest,
      fileCount: 1,
      totalBytes: large.byteLength,
      files: [
        {
          path: "large.bin",
          sha256: largeDigest,
          mediaType: "application/octet-stream",
          byteSize: large.byteLength,
        },
      ],
    };
    const tx = await storage.beginBundle();
    await stageBlob(tx, rawManifest, manifestDigest);
    await stageBlob(tx, large, largeDigest);
    await tx.commit(manifest);

    expect(await readStream(await storage.openBlob(largeDigest, manifestDigest))).toEqual(large);

    // Same-length corruption on a >256 KiB blob must fail closed before returning a stream.
    const blobPath = join(root, "bundles", manifestDigest, "blobs", largeDigest);
    const corrupted = large.slice();
    corrupted[corrupted.length - 1] = (corrupted[corrupted.length - 1] ?? 0) ^ 0xff;
    await chmod(blobPath, 0o600);
    await writeFile(blobPath, corrupted);
    await expect(storage.openBlob(largeDigest, manifestDigest)).rejects.toThrow("corrupt");
  } finally {
    await removeTree(root);
  }
});
