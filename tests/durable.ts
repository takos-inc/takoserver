import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const root = process.cwd();
const temporary = await mkdtemp(join(tmpdir(), "takoserver-do-"));
const workerPath = join(temporary, "durable-worker.mjs");
const persistencePath = join(temporary, "state");

await build({
  entryPoints: [resolve(root, "tests/durable-worker.ts")],
  outfile: workerPath,
  bundle: true,
  platform: "browser",
  format: "esm",
  target: "es2022",
  external: ["cloudflare:workers"],
});

function createMiniflare(): Miniflare {
  const options = convertV4MiniflareOptions({
    rootPath: temporary,
    scriptPath: workerPath,
    modules: true,
    name: "durable-store-test",
    compatibilityDate: "2026-12-08",
    r2Buckets: ["OBJECTS"],
    durableObjects: { STORE: { className: "DurableStoreHarness", useSQLite: true } },
    resourcePersistencePath: persistencePath,
    logRequests: false,
  });
  return new Miniflare(options);
}

async function request(mf: Miniflare, body: Record<string, unknown>, id?: string) {
  const url = new URL("http://localhost/");
  if (id !== undefined) url.searchParams.set("id", id);
  const response = await mf.dispatchFetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = (await response.json()) as { result?: unknown; error?: string };
  return { response, payload };
}

let mf: Miniflare | undefined;
try {
  mf = createMiniflare();
  const org = "durable-test-org";
  const put = await request(mf, {
    organization: org,
    method: "run",
    commands: [{ op: "put", bucket: "data", key: "stable", value: '{"こんにちは":"世界🙂"}' }],
  });
  assert.equal(put.response.status, 200);
  assert.deepEqual(put.payload.result, [[]], "mutations yield no rows");

  const rollback = await request(mf, {
    organization: org,
    method: "run",
    commands: [{ op: "put", bucket: "data", key: "rolled-back", value: "value" }, { op: "fail" }],
  });
  assert.equal(rollback.response.status, 500);
  const absent = await request(mf, {
    organization: org,
    method: "run",
    commands: [{ op: "get", bucket: "data", key: "rolled-back" }],
  });
  assert.deepEqual(
    absent.payload.result,
    [[]],
    "a thrown transaction rolls back earlier SQL writes",
  );

  const oversized = await request(mf, {
    organization: org,
    method: "run",
    commands: [
      { op: "put", bucket: "data", key: "beside", value: "value" },
      { op: "put", bucket: "data", key: "oversized", value: "x".repeat(2_000_000) },
    ],
  });
  assert.match(oversized.payload.error ?? "", /content-too-large/);
  const largest = await request(mf, {
    organization: org,
    method: "run",
    commands: [
      { op: "get", bucket: "data", key: "beside" },
      { op: "put", bucket: "data", key: "largest", value: "x".repeat(1_990_000) },
    ],
  });
  assert.deepEqual(largest.payload.result, [[], []], "only the whole oversized write is refused");

  const mismatch = await request(
    mf,
    { organization: "another-org", method: "run", commands: [] },
    org,
  );
  assert.equal(mismatch.response.status, 500);
  assert.match(mismatch.payload.error ?? "", /organization mismatch/);

  const keys = ["item-%", "item-_", "item-2", "item-10", "other"];
  const inserted = await request(mf, {
    organization: org,
    method: "run",
    commands: keys.map((key, index) => ({
      op: "put",
      bucket: "ranges",
      key,
      value: String(index),
    })),
  });
  assert.equal(inserted.response.status, 200);
  const page1 = await request(mf, {
    organization: org,
    method: "run",
    commands: [{ op: "scan", bucket: "ranges", prefix: "item-", after: null, limit: 2 }],
  });
  assert.deepEqual(page1.payload.result, [
    [
      { key: "item-%", value: "0" },
      { key: "item-10", value: "3" },
    ],
  ]);
  const page2 = await request(mf, {
    organization: org,
    method: "run",
    commands: [{ op: "scan", bucket: "ranges", prefix: "item-", after: "item-10", limit: 10 }],
  });
  assert.deepEqual(
    page2.payload.result,
    [
      [
        { key: "item-2", value: "2" },
        { key: "item-_", value: "1" },
      ],
    ],
    "scan uses binary order and an exclusive continuation key",
  );
  const literalWildcard = await request(mf, {
    organization: org,
    method: "run",
    commands: [{ op: "scan", bucket: "ranges", prefix: "item-%", after: null, limit: 10 }],
  });
  assert.deepEqual(
    literalWildcard.payload.result,
    [[{ key: "item-%", value: "0" }]],
    "prefix wildcards are literal",
  );

  const initial = await request(mf, {
    organization: org,
    method: "run",
    commands: [{ op: "put", bucket: "counter", key: "value", value: "0" }],
  });
  assert.equal(initial.response.status, 200);
  const storeNamespace = await mf.getDurableObjectNamespace("STORE");
  const increments = await Promise.all(
    Array.from({ length: 24 }, async () => {
      const stub = storeNamespace.getByName(org) as unknown as {
        increment(name: string): Promise<number>;
      };
      return stub.increment(org);
    }),
  );
  assert.equal(
    new Set(increments).size,
    24,
    "concurrent transactions receive distinct serialized values",
  );
  assert.equal(Math.max(...increments), 24);

  const wallet = await request(mf, { organization: "yen-wallet", method: "runWalletContract" });
  assert.equal(wallet.response.status, 200, JSON.stringify(wallet.payload));
  assert.equal(wallet.payload.result, null);
  console.log("Shared JPY wallet contract passed on SQLite Durable Objects");
  const supplemental = await request(mf, { organization: "supplemental", method: "supplemental" });
  assert.equal(supplemental.response.status, 200, JSON.stringify(supplemental.payload));
  assert.equal(supplemental.payload.result, null);
  const beforeRestart = await request(mf, { organization: "kv-recovery", method: "seedKv" });
  assert.equal(beforeRestart.response.status, 200, beforeRestart.payload.error);
  const recovery = await request(mf, { organization: org, method: "seedRecovery" });
  assert.equal(recovery.response.status, 200);
  const operationId = recovery.payload.result;
  assert.equal(typeof operationId, "string");
  const card = await request(mf, { organization: "usd-card", method: "seedCard" });
  assert.equal(card.response.status, 200, JSON.stringify(card.payload));
  const pending = await request(mf, { organization: "usd-collections", method: "seedCollection" });
  assert.equal(pending.response.status, 200, JSON.stringify(pending.payload));
  await mf.dispose();

  mf = createMiniflare();
  const cardClosed = await request(mf, { organization: "usd-card", method: "resumeCard" });
  assert.equal(cardClosed.response.status, 200, JSON.stringify(cardClosed.payload));
  console.log("Monthly card settlement and final recovery passed on SQLite Durable Objects");
  const collected = await request(mf, {
    organization: "usd-collections",
    method: "resumeCollection",
  });
  assert.equal(collected.response.status, 200, JSON.stringify(collected.payload));
  console.log("USD collection and lost-payment recovery passed on SQLite Durable Objects");
  const afterRestart = await request(mf, { organization: "kv-recovery", method: "resumeKv" });
  assert.equal(afterRestart.response.status, 200, afterRestart.payload.error);
  console.log("ObjectBucket DO/R2 streaming, range, multipart, restart and retirement passed");
  console.log("KV value, cursor, receipt recovery and paged deletion passed");
  const finish = await request(mf, { organization: org, method: "finishRecovery", operationId });
  assert.equal(
    finish.response.status,
    200,
    "recovery can resume after a persisted Miniflare restart",
  );
  const value = await request(mf, {
    organization: org,
    method: "run",
    commands: [
      { op: "get", bucket: "data", key: "stable" },
      { op: "get", bucket: "counter", key: "value" },
    ],
  });
  assert.deepEqual(
    value.payload.result,
    [[{ key: "stable", value: '{"こんにちは":"世界🙂"}' }], [{ key: "value", value: "24" }]],
    "SQLite data survives a Miniflare/workerd process restart",
  );

  const contract = await request(mf, {
    organization: "host-contract-test",
    method: "runHostContract",
  });
  assert.equal(contract.response.status, 200, contract.payload.error);
  console.log('QUALIFICATION_PASS {"id":"CORE-RES-07","source":"tests/fault-contract.ts"}');
  console.log('QUALIFICATION_PASS {"id":"CORE-PRIV-02","source":"tests/fault-contract.ts"}');
  console.log('QUALIFICATION_PASS {"id":"SETT-ALW-05","source":"tests/supplemental-contract.ts"}');
  console.log(
    'QUALIFICATION_PASS {"id":"SETT-LEDGER-02","source":"tests/supplemental-contract.ts"}',
  );
  console.log('QUALIFICATION_PASS {"id":"SETT-EXIT-01","source":"tests/supplemental-contract.ts"}');
  console.log(
    "durable SQLite Store tests passed (rollback, concurrent transactions, bounded ranges, restart recovery, Host contract)",
  );
} finally {
  if (mf) await mf.dispose();
  await rm(temporary, { recursive: true, force: true });
}
