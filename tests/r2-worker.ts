import { sha256 } from "@noble/hashes/sha2.js";
import { R2AssetStorage } from "../src/edge/r2.ts";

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

export default {
  async fetch(request: Request, environment: Environment): Promise<Response> {
    const url = new URL(request.url);
    const storage = new R2AssetStorage(environment.BUCKET, {
      prefix: "test/assets",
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
    return new Response("not found", { status: 404 });
  },
};
