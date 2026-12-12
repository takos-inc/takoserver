import { sha256 } from "@noble/hashes/sha2.js";
import { R2AssetStorage } from "../src/edge/r2.ts";
import { stageWorkerBundle, verifyWorkerBundle } from "../src/edge/worker-bundle.ts";

interface Environment {
  BUCKET: R2Bucket;
}

function digest(bytes: Uint8Array): string {
  return Array.from(sha256(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function makeBundle(storage: R2AssetStorage, name: string) {
  const asset = new TextEncoder().encode(`<p>${name}</p>`);
  const assetDigest = digest(asset);
  const rawManifest = new TextEncoder().encode(
    JSON.stringify({
      files: [
        {
          path: "index.html",
          url: `https://assets.example/${name}.html`,
          sha256: assetDigest,
          mediaType: "text/html",
        },
      ],
    }),
  );
  const manifestDigest = digest(rawManifest);
  const transaction = await storage.beginBundle();
  for (const [content, expected] of [
    [rawManifest, manifestDigest],
    [asset, assetDigest],
  ] as const) {
    const sink = await transaction.beginBlob();
    await sink.write(content);
    await sink.commit(expected);
  }
  await transaction.commit({
    manifestSha256: manifestDigest,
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
  });
  return { asset: new TextDecoder().decode(asset), manifestDigest, assetDigest };
}

const workerSource =
  "export default { fetch() { return new Response('worker-bundle-synthetic-ok'); } };";
const workerManifestUrl = "https://fixture.example.invalid/worker/manifest.json";
const workerFileUrl = "https://fixture.example.invalid/worker/index.mjs";

async function makeWorkerBundle(storage: R2AssetStorage) {
  const file = new TextEncoder().encode(workerSource);
  const rawManifest = new TextEncoder().encode(
    JSON.stringify({
      entrypoint: "index.mjs",
      files: [
        {
          path: "index.mjs",
          url: workerFileUrl,
          sha256: digest(file),
          mediaType: "application/javascript+module",
        },
      ],
    }),
  );
  const source = {
    async admit(url: URL) {
      if (url.href !== workerManifestUrl && url.href !== workerFileUrl)
        throw new Error("closed fixture source");
      return "public" as const;
    },
    async request(url: URL) {
      const bytes = url.href === workerManifestUrl ? rawManifest : file;
      return new Response(bytes.slice().buffer as ArrayBuffer);
    },
  };
  const observed = await stageWorkerBundle(
    { artifact: { url: workerManifestUrl, sha256: digest(rawManifest) } },
    { source, storage },
  );
  return {
    observed,
    fileDigest: digest(file),
    file: workerSource,
    rawManifest: new TextDecoder().decode(rawManifest),
  };
}

export default {
  async fetch(request: Request, environment: Environment): Promise<Response> {
    const url = new URL(request.url);
    const storage = new R2AssetStorage(environment.BUCKET, {
      prefix: "test/assets",
      retryDelayMs: 0,
    });
    const workerStorage = new R2AssetStorage(environment.BUCKET, {
      prefix: "test/worker",
      retryDelayMs: 0,
    });
    if (url.pathname === "/prepare") {
      const committed = await makeBundle(storage, "durable");
      const abandoned = new TextEncoder().encode("abandoned staging bytes");
      const orphan = new TextEncoder().encode("orphan blob bytes");
      const orphanDigest = digest(orphan);
      await environment.BUCKET.put(`test/assets/staging/interrupted/part`, abandoned);
      await environment.BUCKET.put(`test/assets/blobs/${orphanDigest}`, orphan);
      return Response.json({ ...committed, orphanDigest });
    }
    if (url.pathname === "/read") {
      const manifestDigest = url.searchParams.get("manifest");
      const assetDigest = url.searchParams.get("asset");
      if (!manifestDigest || !assetDigest) return new Response("missing digest", { status: 400 });
      const manifest = await storage.openManifest(manifestDigest);
      const stream = await storage.openBlob(assetDigest, manifestDigest);
      if (!manifest || !stream) return new Response("missing committed bundle", { status: 404 });
      const asset = await new Response(stream).text();
      return Response.json({ manifest, asset });
    }
    if (url.pathname === "/recover") return Response.json(await storage.recover());
    if (url.pathname === "/prepare-worker") {
      return Response.json(await makeWorkerBundle(workerStorage));
    }
    if (url.pathname === "/read-worker") {
      const manifestDigest = url.searchParams.get("manifest");
      const fileDigest = url.searchParams.get("file");
      if (!manifestDigest || !fileDigest) return new Response("missing digest", { status: 400 });
      const observed = await workerStorage.openManifest(manifestDigest);
      if (observed?.entrypoint !== "index.mjs")
        return new Response("missing worker bundle", { status: 404 });
      const verified = await verifyWorkerBundle(
        observed as typeof observed & { entrypoint: string },
        workerStorage,
      );
      const manifestStream = await workerStorage.openBlob(manifestDigest, manifestDigest);
      const fileStream = await workerStorage.openBlob(fileDigest, manifestDigest);
      if (!verified || !manifestStream || !fileStream)
        return new Response("missing worker bytes", { status: 404 });
      return Response.json({
        observed: verified,
        rawManifest: await new Response(manifestStream).text(),
        file: await new Response(fileStream).text(),
      });
    }
    if (url.pathname === "/recover-worker") return Response.json(await workerStorage.recover());
    return new Response("not found", { status: 404 });
  },
};
