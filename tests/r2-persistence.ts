import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const temporaryRoot = tmpdir();
const temporary = await mkdtemp(join(temporaryRoot, "takoserver-r2-"));
const workerPath = join(temporary, "r2-worker.mjs");
const persistencePath = join(temporary, "state");
await build({
  entryPoints: [resolve(process.cwd(), "tests/r2-worker.ts")],
  outfile: workerPath,
  bundle: true,
  platform: "browser",
  format: "esm",
  target: "es2022",
});

function createMiniflare(): Miniflare {
  return new Miniflare(
    convertV4MiniflareOptions({
      rootPath: temporary,
      scriptPath: workerPath,
      modules: true,
      name: "r2-asset-persistence-test",
      compatibilityDate: "2026-12-08",
      r2Buckets: { BUCKET: "r2-asset-persistence-test" },
      resourcePersistencePath: persistencePath,
      logRequests: false,
    }),
  );
}

async function request(mf: Miniflare, path: string): Promise<Record<string, unknown>> {
  const response = await mf.dispatchFetch(new URL(path, "http://localhost"));
  const payload = (await response.json()) as Record<string, unknown>;
  assert.equal(response.status, 200, JSON.stringify(payload));
  return payload;
}

let mf: Miniflare | undefined;
try {
  mf = createMiniflare();
  const prepared = await request(mf, "/prepare");
  const manifestDigest = prepared.manifestDigest;
  const assetDigest = prepared.assetDigest;
  const expectedAsset = prepared.asset;
  assert.equal(typeof manifestDigest, "string");
  assert.equal(typeof assetDigest, "string");
  assert.equal(typeof expectedAsset, "string");
  await mf.dispose();

  mf = createMiniflare();
  const read = await request(
    mf,
    `/read?manifest=${encodeURIComponent(manifestDigest as string)}&asset=${encodeURIComponent(assetDigest as string)}`,
  );
  assert.deepEqual(read.asset, expectedAsset, "committed R2 blobs survive a Miniflare restart");
  const manifest = read.manifest as { manifestSha256?: string };
  assert.equal(manifest.manifestSha256, manifestDigest);

  const recovery = await request(mf, "/recover");
  assert.equal(recovery.manifests && (recovery.manifests as unknown[]).length, 1);
  assert.ok(Number(recovery.stagingObjectsDeleted) > 0);
  assert.equal(recovery.orphanBlobsDeleted, 1);
  const reread = await request(
    mf,
    `/read?manifest=${encodeURIComponent(manifestDigest as string)}&asset=${encodeURIComponent(assetDigest as string)}`,
  );
  assert.deepEqual(reread.asset, expectedAsset, "recovery preserves committed content");
  console.log(
    "Miniflare R2 persistence tests passed (durable restart, stream length, orphan recovery)",
  );
} finally {
  if (mf) await mf.dispose();
  await rm(temporary, { recursive: true, force: true });
}
