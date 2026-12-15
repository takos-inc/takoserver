import { MemoryStorage } from "./asset-storage.ts";
import { memoryStore } from "./memory.ts";
import { describe, expect, test } from "bun:test";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  BUNDLE_LIMIT,
  FILE_LIMIT,
  MANIFEST_LIMIT,
  dispatchAssetRequest,
  lookupAsset,
  serveStaticAsset,
  stageAssetBundle,
  type AssetErrorCode,
  type AssetBundleStorage,
  type AssetSource,
} from "../src/edge/assets.ts";
import { createStaticTarget, staticIngress } from "../src/edge/static-runtime.ts";
import {
  MODULE_WORKER_FORM,
  STATIC_ASSET_BUNDLE_FORM,
  WORKER_DEPLOYMENT_FORM,
  WORKER_ENDPOINT_FORM,
  WORKER_VERSION_FORM,
} from "../src/edge/static-forms.ts";

const manifestUrl = "https://artifacts.example/site/manifest.json";
const toBytes = (value: string) => new TextEncoder().encode(value);
const sha = (value: Uint8Array) =>
  Array.from(sha256(value), (byte) => byte.toString(16).padStart(2, "0")).join("");
const response = (value: Uint8Array | string, init?: ResponseInit) => {
  const bytes = typeof value === "string" ? toBytes(value) : value;
  return new Response(bytes.slice().buffer as ArrayBuffer, init);
};

type SourceFixture = AssetSource & {
  requests: Array<{
    url: string;
    headers: Headers;
    redirect: string;
    credentials: string;
    referrer: string;
  }>;
};
function sourceFor(
  responses: Map<string, Response>,
  privateHosts: Set<string> = new Set(),
): SourceFixture {
  const requests: SourceFixture["requests"] = [];
  return {
    requests,
    async admit(url) {
      if (url.hostname.endsWith(".blocked.example"))
        throw new Error("operator policy denied origin");
      return privateHosts.has(url.hostname) ? "private" : "public";
    },
    async request(url, init) {
      requests.push({
        url: url.href,
        headers: new Headers(init.headers),
        redirect: init.redirect,
        credentials: init.credentials,
        referrer: init.referrer,
      });
      return responses.get(url.href) ?? new Response(null, { status: 404 });
    },
  };
}

function manifest(
  files: Array<{ path: string; url: string; bytes: Uint8Array; mediaType: string }>,
): {
  body: Uint8Array;
  responses: Map<string, Response>;
  spec: { artifact: { url: string; sha256: string } };
} {
  const document = {
    files: files.map(({ path, url, bytes, mediaType }) => ({
      path,
      url,
      sha256: sha(bytes),
      mediaType,
    })),
  };
  const body = toBytes(JSON.stringify(document));
  const responses = new Map([[manifestUrl, response(body)]]);
  for (const file of files) responses.set(file.url, response(file.bytes));
  return { body, responses, spec: { artifact: { url: manifestUrl, sha256: sha(body) } } };
}

async function assetBundle(
  files: Array<{ path: string; url?: string; bytes: Uint8Array; mediaType?: string }>,
) {
  const normalized = files.map((file, index) => ({
    path: file.path,
    url: file.url ?? `https://artifacts.example/site/file-${index}`,
    bytes: file.bytes,
    mediaType: file.mediaType ?? "application/octet-stream",
  }));
  const prepared = manifest(normalized);
  const storage = new MemoryStorage();
  const source = sourceFor(prepared.responses);
  const verified = await stageAssetBundle(prepared.spec, { source, storage });
  return { ...prepared, source, storage, verified };
}

async function expectAssetError(promise: Promise<unknown>, code: AssetErrorCode) {
  await expect(promise).rejects.toMatchObject({ code });
}

describe("StaticAssetBundle ingestion and WorkerVersion asset dispatch", () => {
  test("verifies exact bytes, streams files to staged storage, and exposes manifest only after commit", async () => {
    const bytes = toBytes("body from fixture");
    const prepared = manifest([
      {
        path: "assets/app.js",
        url: "https://artifacts.example/site/app.js",
        bytes,
        mediaType: "text/javascript",
      },
    ]);
    const source = sourceFor(prepared.responses);
    const storage = new MemoryStorage();
    const verified = await stageAssetBundle(prepared.spec, { source, storage });
    expect(verified).toEqual({
      manifestSha256: sha(prepared.body),
      fileCount: 1,
      totalBytes: bytes.byteLength,
      files: [
        {
          path: "assets/app.js",
          sha256: sha(bytes),
          mediaType: "text/javascript",
          byteSize: bytes.byteLength,
        },
      ],
    });
    expect(Object.isFrozen(verified)).toBe(true);
    expect(Object.isFrozen(verified.files[0])).toBe(true);
    expect(storage.blobs.get(sha(bytes))).toEqual(bytes);
    expect(storage.blobs.get(sha(prepared.body))).toEqual(prepared.body);
    expect(storage.commits).toBe(1);
    expect(
      source.requests.every(
        (item) =>
          item.redirect === "manual" &&
          item.credentials === "omit" &&
          item.referrer === "" &&
          item.headers.get("accept-encoding") === "identity" &&
          !item.headers.has("authorization"),
      ),
    ).toBe(true);
  });

  test("rejects a digest mismatch and aborts staged blobs without publishing them", async () => {
    const prepared = manifest([
      {
        path: "a.bin",
        url: "https://artifacts.example/site/a.bin",
        bytes: toBytes("expected"),
        mediaType: "application/octet-stream",
      },
    ]);
    prepared.responses.set("https://artifacts.example/site/a.bin", response("other"));
    const storage = new MemoryStorage();
    await expectAssetError(
      stageAssetBundle(prepared.spec, { source: sourceFor(prepared.responses), storage }),
      "artifact_invalid",
    );
    expect(storage.blobs.size).toBe(0);
    expect(storage.commits).toBe(0);
    expect(storage.aborts).toBe(1);
  });

  test("uses the shared strict manifest validator for duplicate keys, BOM, invalid UTF-8, paths, and unknown fields", async () => {
    const badBodies = [
      toBytes('{"files":[],"files":[]}'),
      new Uint8Array([0xef, 0xbb, 0xbf, ...toBytes('{"files":[]}')]),
      new Uint8Array([0xff, 0xfe]),
      toBytes(
        JSON.stringify({
          files: [
            {
              path: "a/../b",
              url: "https://artifacts.example/b",
              sha256: "0".repeat(64),
              mediaType: "text/plain",
            },
          ],
        }),
      ),
      toBytes(JSON.stringify({ files: [], extra: true })),
    ];
    for (const body of badBodies) {
      const responses = new Map([[manifestUrl, response(body)]]);
      const storage = new MemoryStorage();
      await expectAssetError(
        stageAssetBundle(
          { artifact: { url: manifestUrl, sha256: sha(body) } },
          { source: sourceFor(responses), storage },
        ),
        "artifact_invalid",
      );
      expect(storage.beginCount).toBe(0);
    }
  });

  test("enforces URL input shape and manifest/file/bundle byte limits", async () => {
    const badSpecs = [
      { artifact: { url: "http://artifacts.example/a", sha256: "0".repeat(64) } },
      { artifact: { url: "https://u:p@artifacts.example/a", sha256: "0".repeat(64) } },
      { artifact: { url: "https://artifacts.example/a?token=x", sha256: "0".repeat(64) } },
      { artifact: { url: "https://artifacts.example/a?", sha256: "0".repeat(64) } },
      { artifact: { url: "https://artifacts.example/a#frag", sha256: "0".repeat(64) } },
      { artifact: { url: "https://artifacts.example/a#", sha256: "0".repeat(64) } },
      { artifact: { url: "https://artifacts.example:8443/a", sha256: "0".repeat(64) } },
    ];
    for (const spec of badSpecs)
      await expectAssetError(
        stageAssetBundle(spec, { source: sourceFor(new Map()), storage: new MemoryStorage() }),
        "artifact_invalid",
      );

    const oversizedManifest = new Uint8Array(MANIFEST_LIMIT + 1);
    const oversizedSource = sourceFor(new Map([[manifestUrl, response(oversizedManifest)]]));
    await expectAssetError(
      stageAssetBundle(
        { artifact: { url: manifestUrl, sha256: sha(oversizedManifest) } },
        { source: oversizedSource, storage: new MemoryStorage() },
      ),
      "artifact_too_large",
    );

    const hugeBytes = new Uint8Array(FILE_LIMIT + 1);
    const hugeFile = manifest([
      {
        path: "large.bin",
        url: "https://artifacts.example/large.bin",
        bytes: hugeBytes,
        mediaType: "application/octet-stream",
      },
    ]);
    const hugeStorage = new MemoryStorage();
    await expectAssetError(
      stageAssetBundle(hugeFile.spec, {
        source: sourceFor(hugeFile.responses),
        storage: hugeStorage,
      }),
      "artifact_too_large",
    );
    expect(hugeStorage.blobs.size).toBe(0);
  });

  test("stops a streamed bundle when aggregate bytes exceed 128 MiB without buffering them", async () => {
    const fullFile = new Uint8Array(FILE_LIMIT);
    const fullFileDigest = sha(fullFile);
    const lastFile = new Uint8Array([1]);
    const entries = Array.from({ length: 8 }, (_, index) => ({
      path: `part-${index}.bin`,
      url: `https://artifacts.example/part-${index}.bin`,
      sha256: fullFileDigest,
      mediaType: "application/octet-stream",
    }));
    entries.push({
      path: "last.bin",
      url: "https://artifacts.example/last.bin",
      sha256: sha(lastFile),
      mediaType: "application/octet-stream",
    });
    const manifestBytes = toBytes(JSON.stringify({ files: entries }));
    const responses = new Map<string, Response>([[manifestUrl, response(manifestBytes)]]);
    for (const entry of entries.slice(0, 8)) {
      responses.set(
        entry.url,
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(fullFile);
              controller.close();
            },
          }),
        ),
      );
    }
    const lastEntry = entries[8];
    if (!lastEntry) throw new Error("Missing final fixture entry");
    responses.set(lastEntry.url, response(lastFile));
    let committed = false;
    let aborted = false;
    const discardStorage: AssetBundleStorage = {
      async beginBundle() {
        return {
          async beginBlob() {
            return { async write() {}, async commit() {}, async abort() {} };
          },
          async commit() {
            committed = true;
          },
          async abort() {
            aborted = true;
          },
        };
      },
      async openBlob() {
        return null;
      },
    };
    await expectAssetError(
      stageAssetBundle(
        { artifact: { url: manifestUrl, sha256: sha(manifestBytes) } },
        { source: sourceFor(responses), storage: discardStorage },
      ),
      "artifact_too_large",
    );
    expect(committed).toBe(false);
    expect(aborted).toBe(true);
    expect(BUNDLE_LIMIT).toBe(8 * FILE_LIMIT);
  });

  test("follows up to five admitted public HTTPS redirects and rejects private cross-origin redirects", async () => {
    const fileBytes = toBytes("asset");
    const prepared = manifest([
      {
        path: "asset.txt",
        url: "https://cdn.example/start.txt",
        bytes: fileBytes,
        mediaType: "text/plain",
      },
    ]);
    prepared.responses.delete(manifestUrl);
    prepared.responses.set(
      manifestUrl,
      new Response(null, {
        status: 302,
        headers: { location: "https://cdn.example/manifest.json?temporary=1" },
      }),
    );
    prepared.responses.set(
      "https://cdn.example/manifest.json?temporary=1",
      response(prepared.body),
    );
    prepared.responses.set(
      "https://cdn.example/start.txt",
      new Response(null, {
        status: 302,
        headers: { location: "https://cdn.example/final.txt?signature=temporary" },
      }),
    );
    prepared.responses.set(
      "https://cdn.example/final.txt?signature=temporary",
      response(fileBytes),
    );
    const source = sourceFor(prepared.responses);
    const result = await stageAssetBundle(prepared.spec, { source, storage: new MemoryStorage() });
    expect(result.files[0]?.path).toBe("asset.txt");
    expect(source.requests.map(({ url }) => new URL(url).hostname)).toContain("cdn.example");
    expect(JSON.stringify(result)).not.toContain("temporary");

    const privateResponses = new Map([
      [
        manifestUrl,
        new Response(null, {
          status: 302,
          headers: { location: "https://private.example/manifest.json" },
        }),
      ],
    ]);
    await expectAssetError(
      stageAssetBundle(prepared.spec, {
        source: sourceFor(privateResponses, new Set(["artifacts.example"])),
        storage: new MemoryStorage(),
      }),
      "artifact_unavailable",
    );
  });

  test("rejects downgrade, redirect loops beyond five hops, non-200 responses, and non-identity encodings", async () => {
    const downgrade = new Map([
      [
        manifestUrl,
        new Response(null, {
          status: 302,
          headers: { location: "http://artifacts.example/manifest.json" },
        }),
      ],
    ]);
    await expectAssetError(
      stageAssetBundle(
        { artifact: { url: manifestUrl, sha256: "0".repeat(64) } },
        { source: sourceFor(downgrade), storage: new MemoryStorage() },
      ),
      "artifact_unavailable",
    );

    const loop = new Map<string, Response>();
    loop.set(
      manifestUrl,
      new Response(null, {
        status: 302,
        headers: { location: "https://artifacts.example/redirect-1" },
      }),
    );
    for (let index = 1; index <= 5; index++)
      loop.set(
        `https://artifacts.example/redirect-${index}`,
        new Response(null, {
          status: 302,
          headers: { location: `https://artifacts.example/redirect-${index + 1}` },
        }),
      );
    await expectAssetError(
      stageAssetBundle(
        { artifact: { url: manifestUrl, sha256: "0".repeat(64) } },
        { source: sourceFor(loop), storage: new MemoryStorage() },
      ),
      "artifact_unavailable",
    );

    const encoded = new Map([
      [manifestUrl, response("{}", { headers: { "content-encoding": "gzip" } })],
    ]);
    await expectAssetError(
      stageAssetBundle(
        { artifact: { url: manifestUrl, sha256: sha(toBytes("{}")) } },
        { source: sourceFor(encoded), storage: new MemoryStorage() },
      ),
      "artifact_invalid",
    );
  });

  test("serves exact paths, query-independent lookup, HEAD headers, root/trailing-slash index and SPA fallback", async () => {
    const { verified, storage } = await assetBundle([
      { path: "index.html", bytes: toBytes("index"), mediaType: "text/html" },
      { path: "assets/app.css", bytes: toBytes("body{}"), mediaType: "text/css" },
    ]);
    const options = { runWorkerFirst: false, notFoundHandling: "single_page_application" as const };
    const root = await dispatchAssetRequest(
      new Request("https://site.example/"),
      verified,
      storage,
      options,
    );
    expect(root.status).toBe(200);
    expect(await root.text()).toBe("index");
    const trailing = await dispatchAssetRequest(
      new Request("https://site.example/assets/"),
      verified,
      storage,
      options,
    );
    expect(await trailing.text()).toBe("index");
    const css = await dispatchAssetRequest(
      new Request("https://site.example/assets/app.css?v=4"),
      verified,
      storage,
      options,
    );
    expect(css.headers.get("content-type")).toBe("text/css");
    expect(await css.text()).toBe("body{}");
    const head = await dispatchAssetRequest(
      new Request("https://site.example/assets/app.css", { method: "HEAD" }),
      verified,
      storage,
      options,
    );
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toBe("text/css");
    expect(head.headers.get("content-length")).toBe(String(toBytes("body{}").byteLength));
    expect(await head.text()).toBe("");
  });

  test("exports exact one-decode lookups without case or Unicode normalization", async () => {
    const { verified } = await assetBundle([
      { path: "Case/File.txt", bytes: toBytes("case"), mediaType: "text/plain" },
      { path: "percent%2Fsegment.txt", bytes: toBytes("percent"), mediaType: "text/plain" },
    ]);
    expect(lookupAsset("/Case/File.txt", verified)).toMatchObject({
      valid: true,
      path: "Case/File.txt",
      file: { path: "Case/File.txt" },
    });
    expect(lookupAsset("/case/File.txt", verified)).toMatchObject({
      valid: true,
      path: "case/File.txt",
      file: null,
    });
    expect(lookupAsset("/percent%252Fsegment.txt", verified)).toMatchObject({
      valid: true,
      path: "percent%2Fsegment.txt",
      file: { path: "percent%2Fsegment.txt" },
    });
    expect(lookupAsset("/percent%2Fsegment.txt", verified)).toMatchObject({
      valid: false,
      file: null,
    });
  });

  test("invalid encoded paths miss without SPA fallback; no-fallback misses are 404", async () => {
    const { verified, storage } = await assetBundle([
      { path: "index.html", bytes: toBytes("index"), mediaType: "text/html" },
    ]);
    const spa = { runWorkerFirst: false, notFoundHandling: "single_page_application" as const };
    for (const path of ["/%2e%2e/secret", "/a%2fb", "/a%5cb", "/bad%2", "/a//b", "/%00"]) {
      const request = { method: "GET", url: `https://site.example${path}` } as Request;
      const response = await dispatchAssetRequest(request, verified, storage, spa);
      expect(response.status).toBe(404);
    }
    const noSpa = await dispatchAssetRequest(
      new Request("https://site.example/missing"),
      verified,
      storage,
      { runWorkerFirst: false, notFoundHandling: "none" },
    );
    expect(noSpa.status).toBe(404);
  });

  test("honors worker-first 404 and asset-first ordering, preserves worker responses and bypasses assets for other methods", async () => {
    const { verified, storage } = await assetBundle([
      { path: "index.html", bytes: toBytes("asset index"), mediaType: "text/html" },
    ]);
    let calls = 0;
    const notFound = async () => {
      calls++;
      return new Response("worker miss", { status: 404 });
    };
    const first = await dispatchAssetRequest(
      new Request("https://site.example/"),
      verified,
      storage,
      {
        runWorkerFirst: true,
        notFoundHandling: "none",
        fetchHandler: notFound,
      },
    );
    expect(await first.text()).toBe("asset index");
    expect(calls).toBe(1);
    const preserved = await dispatchAssetRequest(
      new Request("https://site.example/missing"),
      verified,
      storage,
      {
        runWorkerFirst: true,
        notFoundHandling: "none",
        fetchHandler: notFound,
      },
    );
    expect(await preserved.text()).toBe("worker miss");
    const non404 = await dispatchAssetRequest(
      new Request("https://site.example/"),
      verified,
      storage,
      {
        runWorkerFirst: true,
        notFoundHandling: "none",
        fetchHandler: () => new Response("worker", { status: 201 }),
      },
    );
    expect(non404.status).toBe(201);
    const post = await dispatchAssetRequest(
      new Request("https://site.example/", { method: "POST" }),
      verified,
      storage,
      {
        runWorkerFirst: false,
        notFoundHandling: "none",
        fetchHandler: (request) => new Response(request.method),
      },
    );
    expect(await post.text()).toBe("POST");
    await expect(
      dispatchAssetRequest(new Request("https://site.example/"), verified, storage, {
        runWorkerFirst: true,
        notFoundHandling: "none",
      }),
    ).rejects.toThrow("runWorkerFirst requires a fetch handler");
  });

  test("emits quoted SHA-256 ETag and returns 304 Not Modified on If-None-Match with zero blob reads", async () => {
    const content = toBytes("body{color:red}");
    const { verified, storage } = await assetBundle([
      { path: "assets/app.css", bytes: content, mediaType: "text/css" },
    ]);
    const file = verified.files[0];
    if (!file) throw new Error("expected file");
    const etag = `"${file.sha256}"`;
    let blobReads = 0;
    const countingStorage: AssetBundleStorage = {
      beginBundle: () => storage.beginBundle(),
      openBlob: async (digest) => {
        blobReads += 1;
        return storage.openBlob(digest);
      },
    };
    const options = { runWorkerFirst: false, notFoundHandling: "none" as const };

    // GET emits quoted verified SHA-256 ETag and reads blob once.
    const full = await dispatchAssetRequest(
      new Request("https://site.example/assets/app.css"),
      verified,
      countingStorage,
      options,
    );
    expect(full.status).toBe(200);
    expect(full.headers.get("etag")).toBe(etag);
    expect(await full.text()).toBe("body{color:red}");
    expect(blobReads).toBe(1);

    // HEAD emits ETag with zero blob reads.
    const head = await dispatchAssetRequest(
      new Request("https://site.example/assets/app.css", { method: "HEAD" }),
      verified,
      countingStorage,
      options,
    );
    expect(head.status).toBe(200);
    expect(head.headers.get("etag")).toBe(etag);
    expect(blobReads).toBe(1);

    // Matching If-None-Match (exact, weak, list, wildcard) returns 304 with zero blob reads.
    for (const header of [etag, `W/${etag}`, `"other", ${etag}`, `"a,b", W/${etag}`, "*"]) {
      const notModified = await dispatchAssetRequest(
        new Request("https://site.example/assets/app.css", {
          headers: { "If-None-Match": header },
        }),
        verified,
        countingStorage,
        options,
      );
      expect(notModified.status).toBe(304);
      expect(notModified.headers.get("etag")).toBe(etag);
      expect(notModified.body).toBeNull();
      expect(blobReads).toBe(1);
    }

    // Non-matching If-None-Match serves 200 and reads blob.
    const mismatch = await dispatchAssetRequest(
      new Request("https://site.example/assets/app.css", {
        headers: { "If-None-Match": `"${"0".repeat(64)}"` },
      }),
      verified,
      countingStorage,
      options,
    );
    expect(mismatch.status).toBe(200);
    expect(mismatch.headers.get("etag")).toBe(etag);
    expect(await mismatch.text()).toBe("body{color:red}");
    expect(blobReads).toBe(2);

    // Direct serveStaticAsset also honors If-None-Match with zero blob reads.
    const direct304 = await serveStaticAsset(
      { file, manifestSha256: verified.manifestSha256 },
      countingStorage,
      false,
      new Request("https://site.example/assets/app.css", { headers: { "If-None-Match": etag } }),
    );
    expect(direct304.status).toBe(304);
    expect(direct304.headers.get("etag")).toBe(etag);
    expect(blobReads).toBe(2);

    // Malformed If-None-Match values (trailing garbage, missing comma, lowercase w/) must NOT match.
    for (const badHeader of [`${etag}garbage`, `"other" ${etag}`, `${etag} "other"`, `w/${etag}`]) {
      const readsBefore = blobReads;
      const res = await dispatchAssetRequest(
        new Request("https://site.example/assets/app.css", {
          headers: { "If-None-Match": badHeader },
        }),
        verified,
        countingStorage,
        options,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("etag")).toBe(etag);
      expect(await res.text()).toBe("body{color:red}");
      expect(blobReads).toBe(readsBefore + 1);
    }

    // A malformed comma-separated element is skipped cleanly while a valid sibling still matches.
    const readsBeforeSkip = blobReads;
    const skipped = await dispatchAssetRequest(
      new Request("https://site.example/assets/app.css", {
        headers: { "If-None-Match": `${etag}garbage, ${etag}` },
      }),
      verified,
      countingStorage,
      options,
    );
    expect(skipped.status).toBe(304);
    expect(skipped.headers.get("etag")).toBe(etag);
    expect(blobReads).toBe(readsBeforeSkip);
  });

  test("staticIngress forwards If-None-Match and returns 304 Not Modified with zero blob reads", async () => {
    const content = toBytes("<h1>cached</h1>");
    const { verified, storage } = await assetBundle([
      { path: "index.html", bytes: content, mediaType: "text/html" },
    ]);
    const file = verified.files[0];
    if (!file) throw new Error("expected file");
    const etag = `"${file.sha256}"`;
    let blobReads = 0;
    const countingStorage: AssetBundleStorage = {
      beginBundle: () => storage.beginBundle(),
      openBlob: async (digest) => {
        blobReads += 1;
        return storage.openBlob(digest);
      },
      openManifest: async () => verified,
    };
    const plane = { selector: memoryStore(), partition: "ingress-304", storage: countingStorage };
    const target = createStaticTarget({
      ...plane,
      organization: "org",
      suffix: "apps.example",
      ready: async () => true,
      source: {
        admit: async () => {
          throw new Error("unused");
        },
        request: async () => {
          throw new Error("unused");
        },
      },
      resolveBundle: async () => verified,
    });
    const install = (resourceUid: string, form: string, spec: Record<string, unknown>) =>
      target.execute(
        {
          organization: "org",
          resourceUid,
          operationId: `create-${resourceUid}`,
          generation: 1,
          action: "create",
          form,
          spec,
        },
        {},
      );
    const ref = (resourceUid: string) => ({ resourceUid });
    await install("worker", MODULE_WORKER_FORM, {});
    await install("bundle", STATIC_ASSET_BUNDLE_FORM, {
      artifact: {
        url: "https://artifacts.example/site/manifest.json",
        sha256: verified.manifestSha256,
      },
    });
    await install("version", WORKER_VERSION_FORM, {
      worker: ref("worker"),
      assets: { bundle: ref("bundle"), notFoundHandling: "none" },
    });
    await install("deploy", WORKER_DEPLOYMENT_FORM, {
      worker: ref("worker"),
      versions: [{ workerVersion: ref("version"), weight: 10000 }],
    });
    const endpoint = await install("endpoint", WORKER_ENDPOINT_FORM, { worker: ref("worker") });
    if (endpoint.status !== "succeeded") throw new Error("expected endpoint");
    const host = String(endpoint.observation.output.hostname);

    const serve = staticIngress(plane);
    const first = await serve(new Request(`https://${host}/`));
    expect(first.status).toBe(200);
    expect(first.headers.get("etag")).toBe(etag);
    expect(await first.text()).toBe("<h1>cached</h1>");
    expect(blobReads).toBe(1);

    const cached = await serve(
      new Request(`https://${host}/`, { headers: { "If-None-Match": etag } }),
    );
    expect(cached.status).toBe(304);
    expect(cached.headers.get("etag")).toBe(etag);
    expect(cached.body).toBeNull();
    expect(blobReads).toBe(1);
  });
});
