import { test, expect } from "bun:test";
import { createStaticTarget, selectStaticAsset, serveStaticAsset } from "../src/edge/index.ts";
import { createPaidStaticLookup } from "../src/edge/ingress.ts";
import {
  STATIC_ASSET_BUNDLE_FORM,
  MODULE_WORKER_FORM,
  WORKER_VERSION_FORM,
  WORKER_DEPLOYMENT_FORM,
  WORKER_ENDPOINT_FORM,
} from "../src/edge/static-forms.ts";
import { memoryStore } from "./memory.ts";
const digest = "a".repeat(64);
const index = { path: "index.html", sha256: "b".repeat(64), mediaType: "text/html", byteSize: 2 };
const manifest = { manifestSha256: digest, fileCount: 1, totalBytes: 2, files: [index] };
const bundle = { artifact: { url: "https://assets.example/manifest.json", sha256: digest } };
function fixture() {
  const plane = { selector: memoryStore(), partition: "worker" };
  const unavailable = async (): Promise<never> => {
    throw new Error("No storage or origin access in selector");
  };
  let reads = 0;
  const storage = {
    beginBundle: unavailable,
    async openBlob(hash: string, owner?: string) {
      reads++;
      expect([hash, owner]).toEqual([index.sha256, digest]);
      return new Response("ok").body;
    },
  };
  const target = createStaticTarget({
    ...plane,
    organization: "org",
    suffix: "apps.example",
    ready: async () => true,
    storage,
    source: { request: unavailable, admit: unavailable },
    resolveBundle: async (org, uid, hash) => {
      expect([org, hash]).toEqual(["org", digest]);
      if (uid === "missing") return null;
      if (uid === "wrong") return { ...manifest, manifestSha256: "c".repeat(64) };
      if (uid === "invalid") return { ...manifest, totalBytes: 1 };
      return manifest;
    },
  });
  const install = (resourceUid: string, form: string, spec: Record<string, unknown>) =>
    target.execute(
      {
        organization: "org",
        resourceUid,
        operationId: "create-" + resourceUid,
        generation: 1,
        action: "create",
        form,
        spec,
      },
      {},
    );
  return { install, plane, target, storage, reads: () => reads };
}
test("materialization refuses absent, mismatched or invalid committed manifests without falling back to origin", async () => {
  const { install } = fixture();
  for (const uid of ["missing", "wrong", "invalid"])
    expect((await install(uid, STATIC_ASSET_BUNDLE_FORM, bundle)).status).toBe("failed");
});
test("selector only returns one file, ingress owns HEAD and stream, invalid paths never select SPA fallback", async () => {
  const { install, plane, storage, reads } = fixture();
  const ref = (resourceUid: string) => ({ resourceUid });
  const worker = ref("worker");
  await install("worker", MODULE_WORKER_FORM, {});
  await install("bundle", STATIC_ASSET_BUNDLE_FORM, bundle);
  await install("version", WORKER_VERSION_FORM, {
    worker,
    assets: { bundle: ref("bundle"), notFoundHandling: "single_page_application" },
  });
  await install("deploy", WORKER_DEPLOYMENT_FORM, {
    worker,
    versions: [{ workerVersion: ref("version"), weight: 10000 }],
  });
  const endpoint = await install("endpoint", WORKER_ENDPOINT_FORM, { worker });
  if (endpoint.status !== "succeeded") throw new Error("Publication failed");
  const host = String(endpoint.observation.output.hostname);
  const result = await selectStaticAsset(plane, host, "/deep/link");
  expect(result).toEqual({ manifestSha256: digest, file: index });
  expect(await selectStaticAsset(plane, "other.example", "/")).toBeNull();
  for (const path of ["/%2f", "/%2e%2e", "/x?query", "/a#b"])
    expect(await selectStaticAsset(plane, host, path)).toBeNull();
  if (!result) throw new Error("Expected file");
  const head = await serveStaticAsset(result, storage, true);
  expect(head.headers.get("Content-Length")).toBe("2");
  expect(head.body).toBeNull();
  expect(reads()).toBe(0);
  expect(await (await serveStaticAsset(result, storage, false)).text()).toBe("ok");
  expect(reads()).toBe(1);
});

test("paid static lookup keeps path and time validation inside the selector transaction", async () => {
  const { install, plane } = fixture();
  const ref = (resourceUid: string) => ({ resourceUid });
  await install("worker", MODULE_WORKER_FORM, {});
  await install("bundle", STATIC_ASSET_BUNDLE_FORM, bundle);
  await install("version", WORKER_VERSION_FORM, {
    worker: ref("worker"),
    assets: { bundle: ref("bundle"), notFoundHandling: "single_page_application" },
  });
  await install("deploy", WORKER_DEPLOYMENT_FORM, {
    worker: ref("worker"),
    versions: [{ workerVersion: ref("version"), weight: 10000 }],
  });
  const endpoint = await install("endpoint", WORKER_ENDPOINT_FORM, { worker: ref("worker") });
  if (endpoint.status !== "succeeded") throw new Error("Publication failed");
  const host = String(endpoint.observation.output.hostname);

  const read = createPaidStaticLookup(host, "/missing");
  const invalidHostRead = createPaidStaticLookup("bad host", "/");
  const invalidPathRead = createPaidStaticLookup(host, "/bad?query");
  expect(await plane.selector.transact("worker", () => read(1_800_000_000_000))).toBeNull();
  expect(await plane.selector.transact("worker", () => read(Number.NaN))).toBeNull();
  expect(
    await plane.selector.transact("worker", () => invalidHostRead(1_800_000_000_000)),
  ).toBeNull();
  expect(
    await plane.selector.transact("worker", () => invalidPathRead(1_800_000_000_000)),
  ).toBeNull();
});

test("stored verification requires the exact accepted manifest and falls back only if unsupported", async () => {
  const { install, target, storage, reads } = fixture();
  expect((await install("bundle", STATIC_ASSET_BUNDLE_FORM, bundle)).status).toBe("succeeded");
  const verify = (generation: number) =>
    target.execute(
      {
        organization: "org",
        resourceUid: "bundle",
        form: STATIC_ASSET_BUNDLE_FORM,
        operationId: `verify-${generation}`,
        generation,
        action: "update",
        spec: bundle,
      },
      {},
    );
  const check = async (n: number, value: unknown) => {
    Object.assign(storage, {
      openManifest: async (hash: string) => {
        expect(hash).toBe(digest);
        return value;
      },
    });
    return (await verify(n)).status;
  };
  expect(await check(2, manifest)).toBe("succeeded");
  expect(await check(3, { ...manifest, files: [{ ...index, path: "other.html" }] })).toBe("failed");
  expect(await check(4, null)).toBe("failed");
  expect(reads()).toBe(0);
  let calls = 0;
  Object.assign(storage, {
    openManifest: undefined,
    openBlob: async (hash: string, owner: string) => {
      calls++;
      expect([hash, owner]).toEqual([digest, digest]);
      return null;
    },
  });
  expect((await verify(5)).status).toBe("failed");
  expect(calls).toBe(1);
});
