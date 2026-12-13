import { sha256 } from "@noble/hashes/sha2.js";
import type {
  VerifiedAssetManifest,
  AssetBlobSink,
  AssetBundleStorage,
  AssetBundleTransaction,
} from "../src/edge/assets.ts";
const sha = (value: Uint8Array) =>
  Array.from(sha256(value), (byte) => byte.toString(16).padStart(2, "0")).join("");
export class MemoryStorage implements AssetBundleStorage {
  readonly manifests = new Map<string, VerifiedAssetManifest>();
  async openManifest(digest: string) {
    const manifest = this.manifests.get(digest);
    const raw = this.blobs.get(digest);
    if (!manifest || !raw || sha(raw) !== digest) return null;
    for (const file of manifest.files) {
      const blob = this.blobs.get(file.sha256);
      if (!blob || blob.byteLength !== file.byteSize || sha(blob) !== file.sha256) return null;
    }
    return structuredClone(manifest);
  }
  readonly blobs = new Map<string, Uint8Array>();
  commits = 0;
  aborts = 0;
  beginCount = 0;
  writes = 0;

  async beginBundle(): Promise<AssetBundleTransaction> {
    this.beginCount++;
    const staged = new Map<string, Uint8Array>();
    let closed = false;
    const thisStorage = this;
    return {
      async beginBlob(): Promise<AssetBlobSink> {
        const chunks: Uint8Array[] = [];
        let length = 0;
        let finished = false;
        return {
          async write(chunk) {
            if (finished) throw new Error("blob sink closed");
            chunks.push(chunk.slice());
            length += chunk.byteLength;
            thisStorage.writes++;
          },
          async commit(digest) {
            const bytes = new Uint8Array(length);
            let offset = 0;
            for (const chunk of chunks) {
              bytes.set(chunk, offset);
              offset += chunk.byteLength;
            }
            if (sha(bytes) !== digest) throw new Error("incorrect content address");
            staged.set(digest, bytes);
            finished = true;
          },
          async abort() {
            finished = true;
            chunks.length = 0;
          },
        };
      },
      async commit(manifest) {
        if (closed) throw new Error("bundle transaction closed");
        for (const [digest, bytes] of staged) thisStorage.blobs.set(digest, bytes);
        closed = true;
        thisStorage.manifests.set(manifest.manifestSha256, structuredClone(manifest));
        thisStorage.commits++;
      },
      async abort() {
        staged.clear();
        closed = true;
        thisStorage.aborts++;
      },
    };
  }

  async openBlob(digest: string): Promise<ReadableStream<Uint8Array> | null> {
    const bytes = this.blobs.get(digest);
    if (!bytes) return null;
    return new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice());
        controller.close();
      },
    });
  }
}
