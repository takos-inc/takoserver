import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
let isolatedWorker: Miniflare | undefined;
try {
  mf = createMiniflare();
  const prepared = await request(mf, "/prepare");
  const preparedWorker = await request(mf, "/prepare-worker");
  const workerObserved = preparedWorker.observed as {
    manifestSha256: string;
    entrypoint: string;
    files: { sha256: string }[];
  };
  assert.equal(workerObserved.entrypoint, "index.mjs");
  assert.equal(workerObserved.files[0]?.sha256, preparedWorker.fileDigest);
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

  const workerReadPath = `/read-worker?manifest=${encodeURIComponent(workerObserved.manifestSha256)}&file=${encodeURIComponent(preparedWorker.fileDigest as string)}`;
  const workerRead = await request(mf, workerReadPath);
  const syntheticSource =
    "export default { fetch() { return new Response('worker-bundle-synthetic-ok'); } };";
  assert.equal(workerRead.file, syntheticSource, "verified Worker file survives restart exactly");
  assert.equal(workerRead.rawManifest, preparedWorker.rawManifest);
  assert.deepEqual(workerRead.observed, workerObserved);
  assert.equal(
    createHash("sha256")
      .update(workerRead.rawManifest as string)
      .digest("hex"),
    workerObserved.manifestSha256,
  );
  assert.equal(
    createHash("sha256")
      .update(workerRead.file as string)
      .digest("hex"),
    preparedWorker.fileDigest,
  );

  const recovery = await request(mf, "/recover");
  assert.equal(recovery.manifests && (recovery.manifests as unknown[]).length, 1);
  assert.ok(Number(recovery.stagingObjectsDeleted) > 0);
  assert.equal(recovery.orphanBlobsDeleted, 1);
  const reread = await request(
    mf,
    `/read?manifest=${encodeURIComponent(manifestDigest as string)}&asset=${encodeURIComponent(assetDigest as string)}`,
  );
  assert.deepEqual(reread.asset, expectedAsset, "recovery preserves committed content");
  const workerRecovery = await request(mf, "/recover-worker");
  assert.equal((workerRecovery.manifests as unknown[]).length, 1);
  assert.deepEqual((workerRecovery.manifests as unknown[])[0], workerObserved);
  const workerReread = await request(mf, workerReadPath);
  assert.deepEqual(workerReread, workerRead, "worker recovery preserves exact bytes and metadata");

  // This fixture executes only the asserted, hard-coded synthetic source in a separate worker.
  isolatedWorker = new Miniflare(
    convertV4MiniflareOptions({
      rootPath: temporary,
      script: workerReread.file as string,
      modules: true,
      name: "r2-worker-bundle-synthetic-execution",
      compatibilityDate: "2026-12-08",
      logRequests: false,
    }),
  );
  const syntheticResponse = await isolatedWorker.dispatchFetch("http://localhost/");
  assert.equal(syntheticResponse.status, 200);
  assert.equal(await syntheticResponse.text(), "worker-bundle-synthetic-ok");
  console.log(
    "Miniflare R2 persistence tests passed (durable restart, orphan recovery, verified WorkerBundle bytes and synthetic execution)",
  );
} finally {
  if (isolatedWorker) await isolatedWorker.dispose();
  if (mf) await mf.dispose();
  await rm(temporary, { recursive: true, force: true });
}
