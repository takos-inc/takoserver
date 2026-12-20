import { describe, expect, test } from "bun:test";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  AssetBundleError,
  type AssetBundleStorage,
  type AssetBundleTransaction,
  type AssetSource,
  type VerifiedAssetManifest,
} from "../src/edge/assets.ts";
import {
  parseWorkerBundleManifest,
  stageWorkerBundle,
  validateWorkerBundleSpec,
  verifyWorkerBundle,
  workerBundleForm,
} from "../src/edge/worker-bundle.ts";
import { createStaticTarget, staticIngress } from "../src/edge/static-runtime.ts";
import { MODULE_WORKER_FORM, WORKER_VERSION_FORM } from "../src/edge/static-forms.ts";
import type { Job, Resource } from "../src/core/model.ts";
import { memoryStore } from "./memory.ts";

const encode = (value: string) => new TextEncoder().encode(value);
const digest = (value: Uint8Array) =>
  Array.from(sha256(value), (byte) => byte.toString(16).padStart(2, "0")).join("");
const manifestUrl = "https://artifacts.example.invalid/bundle/manifest.json";
const fileUrl = "https://artifacts.example.invalid/bundle/index.mjs";

function fixture(
  file: Uint8Array = encode("export default {};"),
  mediaType = "application/javascript+module",
  chunkSize = file.length,
) {
  const raw = encode(
    JSON.stringify({
      entrypoint: "src/index.mjs",
      files: [{ path: "src/index.mjs", url: fileUrl, sha256: digest(file), mediaType }],
    }),
  );
  const requests: string[] = [];
  const source: AssetSource = {
    async admit() {
      return "public";
    },
    async request(url) {
      requests.push(url.href);
      const bytes = url.href === manifestUrl ? raw : file;
      if (url.href === manifestUrl) return new Response(bytes.slice().buffer as ArrayBuffer);
      let offset = 0;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (offset >= bytes.length) return controller.close();
            controller.enqueue(bytes.slice(offset, offset + chunkSize));
            offset += chunkSize;
          },
        }),
      );
    },
  };
  const blobs = new Map<string, Uint8Array>();
  let committed: VerifiedAssetManifest | null = null;
  const storage: AssetBundleStorage = {
    async beginBundle(): Promise<AssetBundleTransaction> {
      const staged = new Map<string, Uint8Array>();
      return {
        async beginBlob() {
          const chunks: Uint8Array[] = [];
          return {
            async write(chunk) {
              chunks.push(chunk.slice());
            },
            async commit(hash) {
              const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
              let offset = 0;
              for (const chunk of chunks) {
                bytes.set(chunk, offset);
                offset += chunk.length;
              }
              if (digest(bytes) !== hash) throw new Error("bad digest");
              staged.set(hash, bytes);
            },
            async abort() {},
          };
        },
        async commit(manifest) {
          for (const [hash, bytes] of staged) blobs.set(hash, bytes);
          committed = manifest;
        },
        async abort() {
          staged.clear();
        },
      };
    },
    async openBlob(hash) {
      const bytes = blobs.get(hash);
      return bytes ? new Response(bytes.slice().buffer as ArrayBuffer).body : null;
    },
    async openManifest() {
      return committed;
    },
  };
  return {
    raw,
    source,
    storage,
    requests,
    blobs,
    spec: { artifact: { url: manifestUrl, sha256: digest(raw) } },
  };
}

describe("WorkerBundle 1.0.0", () => {
  test("keeps its Form separate and immutable", () => {
    const { spec } = fixture();
    expect(workerBundleForm.listed).toBe(false);
    expect(validateWorkerBundleSpec(spec, [], null).spec).toEqual(spec);
    expect(validateWorkerBundleSpec(spec, [], spec).spec).toEqual(spec);
    expect(() => validateWorkerBundleSpec({ ...spec, extra: 1 }, [], null)).toThrow();
    expect(() =>
      validateWorkerBundleSpec(
        { artifact: { url: manifestUrl, sha256: "0".repeat(64) } },
        [],
        spec,
      ),
    ).toThrow();
  });

  test("rejects duplicate keys, unknown fields, bad entrypoint and media types", () => {
    const invalid = [
      `{"entrypoint":"a.mjs","entrypoint":"a.mjs","files":[]}`,
      `{"entrypoint":"a.mjs","files":[],"extra":0}`,
      `{"entrypoint":"a.mjs","files":[{"path":"b.mjs","url":"${fileUrl}","sha256":"${"0".repeat(64)}","mediaType":"application/javascript+module"}]}`,
      `{"entrypoint":"a.mjs","files":[{"path":"a.mjs","url":"${fileUrl}","sha256":"${"0".repeat(64)}","mediaType":"text/plain"}]}`,
      `{"entrypoint":"a.mjs","files":[{"path":"a.mjs","url":"${fileUrl}","sha256":"${"0".repeat(64)}","mediaType":"application/javascript"}]}`,
    ];
    for (const text of invalid) {
      expect(() => parseWorkerBundleManifest(encode(text))).toThrow(
        new AssetBundleError("artifact_invalid"),
      );
    }
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...fixture().raw]);
    expect(() => parseWorkerBundleManifest(bom)).toThrow();
    expect(() => parseWorkerBundleManifest(new Uint8Array([0xff]))).toThrow();
  });

  test("stages bytes and verifies immutable observed state from storage", async () => {
    const { source, storage, spec, blobs, requests } = fixture();
    const observed = await stageWorkerBundle(spec, { source, storage });
    expect(observed.entrypoint).toBe("src/index.mjs");
    expect(observed.files).toHaveLength(1);
    expect(observed.totalBytes).toBe(18);
    expect(blobs.has(observed.manifestSha256)).toBe(true);
    expect(await verifyWorkerBundle(observed, storage)).toEqual(observed);
    expect(requests).toEqual([manifestUrl, fileUrl]);
    expect(
      await verifyWorkerBundle(observed, { ...storage, openManifest: async () => null }),
    ).toBeNull();
    await expect(
      verifyWorkerBundle(observed, {
        ...storage,
        openManifest: async () => ({ ...observed, entrypoint: "other.mjs" }),
      }),
    ).rejects.toMatchObject({ code: "backend_unavailable" });
  });

  test("rejects text BOM and malformed UTF-8 even when digest matches", async () => {
    for (const file of [new Uint8Array([0xef, 0xbb, 0xbf, 0x61]), new Uint8Array([0xc3])]) {
      const { source, storage, spec } = fixture(file, "application/javascript+module", 1);
      await expect(stageWorkerBundle(spec, { source, storage })).rejects.toMatchObject({
        code: "artifact_invalid",
      });
    }
  });

  test("a separate selector requires an assigned Worker manifest and never downloads on a miss", async () => {
    const { source, storage, spec, requests } = fixture();
    const committed = await stageWorkerBundle(spec, { source, storage });
    let reads = 0;
    const target = createStaticTarget({
      organization: "org",
      selector: memoryStore(),
      partition: "assigned",
      source,
      suffix: "apps.example",
      ready: async () => true,
      storage: {
        ...storage,
        async openManifest(digest) {
          reads++;
          if (reads === 1) return null;
          if (reads === 2) return { ...committed, manifestSha256: "0".repeat(64) };
          return storage.openManifest?.(digest) ?? null;
        },
      },
      authorizeStoredWorkerBundle: async (owner, uid, digest) =>
        owner === "org" && uid === "bundle" && digest === spec.artifact.sha256,
    });
    const apply = (resourceUid: string, generation: number) =>
      target.execute(
        {
          operationId: "op" + generation,
          resourceUid,
          organization: "org",
          generation,
          form: workerBundleForm.form,
          spec,
          action: generation === 1 ? "create" : "update",
        },
        {},
      );
    expect((await apply("unassigned", 1)).status).toBe("failed");
    expect(reads).toBe(0);
    expect((await apply("bundle", 2)).status).toBe("failed");
    expect((await apply("bundle", 3)).status).toBe("failed");
    expect(await apply("bundle", 4)).toMatchObject({
      status: "succeeded",
      observation: { observed: committed },
    });
    expect(reads).toBe(3);
    expect(requests).toEqual([manifestUrl, fileUrl]);
  });

  test("selector stages, rechecks on update, refreshes, replays and fences without static dispatch", async () => {
    const { source, storage, spec, requests } = fixture();
    const selector = memoryStore();
    const target = createStaticTarget({
      selector,
      partition: "worker-only",
      organization: "org",
      source,
      storage,
      suffix: "apps.example",
      ready: async () => true,
      resolveBundle: async () => {
        throw new Error("WorkerBundle must not use external resolver");
      },
    });
    const job = (operationId: string, generation: number, action: Job["action"]): Job => ({
      organization: "org",
      resourceUid: "bundle",
      operationId,
      generation,
      action,
      form: workerBundleForm.form,
      spec,
    });
    const created = await target.execute(job("create", 1, "create"), {});
    expect(created.status).toBe("succeeded");
    expect(
      (
        await target.execute(
          {
            ...job("worker", 1, "create"),
            resourceUid: "worker",
            form: MODULE_WORKER_FORM,
            spec: {},
          },
          {},
        )
      ).status,
    ).toBe("succeeded");
    expect(
      (
        await target.execute(
          {
            ...job("version", 1, "create"),
            resourceUid: "version",
            form: WORKER_VERSION_FORM,
            spec: {
              worker: { resourceUid: "worker" },
              assets: { bundle: { resourceUid: "bundle" }, notFoundHandling: "none" },
            },
          },
          {},
        )
      ).status,
    ).toBe("failed");
    expect(await target.reconcile(job("create", 1, "create"))).toEqual(created);
    expect((await target.execute(job("create", 1, "create"), {})).status).toBe("succeeded");
    expect(requests).toEqual([manifestUrl, fileUrl]);
    const forced = await target.execute(job("force", 2, "update"), {});
    expect(forced.status).toBe("succeeded");
    expect(requests).toEqual([manifestUrl, fileUrl]);
    const resource = {
      uid: "bundle",
      form: workerBundleForm.form,
      output: {},
    } as Resource;
    expect((await target.observe("org", resource)).observed).toEqual(
      created.status === "succeeded" ? created.observation.observed : {},
    );
    const openManifest = storage.openManifest;
    storage.openManifest = async () => null;
    expect((await target.observe("org", resource)).observed).toEqual({});
    expect((await target.execute(job("missing-force", 3, "update"), {})).status).toBe("failed");
    expect(requests).toEqual([manifestUrl, fileUrl]);
    storage.openManifest = openManifest;
    expect((await target.execute(job("recover", 4, "update"), {})).status).toBe("succeeded");
    expect(requests).toEqual([manifestUrl, fileUrl, manifestUrl, fileUrl]);
    expect(
      await staticIngress({ selector, partition: "worker-only", storage })(
        new Request("https://apps.example/index.mjs"),
      ),
    ).toMatchObject({ status: 404 });
    await expect(
      target.execute({ ...job("cross", 5, "update"), organization: "other" }, {}),
    ).rejects.toThrow();
    if (!target.fence) throw new Error("target must support fencing");
    const fenced = await target.fence(job("fenced", 5, "update"));
    expect(fenced).toMatchObject({ status: "failed", fenced: true });
    expect(await target.execute(job("fenced", 5, "update"), {})).toEqual(fenced);
    const deleted = await target.execute(job("delete", 6, "delete"), {});
    expect(deleted.status).toBe("succeeded");
    expect((await target.observe("org", resource)).observed).toEqual({});
  });
});
