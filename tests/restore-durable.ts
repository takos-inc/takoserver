import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import type { PaymentReceipt } from "../src/billing/payment.ts";
import { expectedUsage, expectedWallet } from "./restore-usage.ts";
import type { restoreWallet } from "./restore-wallet.ts";
import type { Evidence } from "../src/core/model.ts";

const tmpRoot = tmpdir();
const root = await mkdtemp(join(tmpRoot, "next-do-restore-"));
const workerPath = join(root, "restore-worker.mjs");
const sourceState = join(root, "source-state");
const backup = join(root, "checkpoint");
const restoredState = join(root, "restored-state");
const sourceKeys = join(root, "source-keys.json");
const sourceArtifact = join(root, "source-artifact.txt");
const backupKeys = join(backup, "keys.json");
const backupArtifact = join(backup, "artifact.txt");
const artifact = "export default { fetch() { return new Response('checkpoint-artifact'); } };";
const effects = new Map<string, Evidence>();
const payments = new Map<string, PaymentReceipt>();
const calls = { operationApply: 0, operationLookup: 0, paymentCollect: 0, paymentLookup: 0 };
let mf: Miniflare | undefined;
let paymentLookupOffline = false;

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
async function sink(request: Request): Promise<Response> {
  const step = new URL(request.url).pathname;
  const body = (await request.json()) as {
    operationId?: string;
    externalKey?: string;
    totalMicros?: number;
  };
  if (step === "/operation/apply") {
    const operationId = body.operationId;
    assert.ok(operationId && /^op_[\w-]+$/u.test(operationId));
    assert.equal(effects.has(operationId), false, "synthetic operation effect happens once");
    effects.set(operationId, {
      status: "succeeded",
      observation: {
        observed: { restored: true },
        output: { restored: true },
        observedAt: "2026-12-12T00:00:00.000Z",
      },
    });
    calls.operationApply++;
    return Response.json({ applied: true });
  }
  if (step === "/operation/lookup") {
    calls.operationLookup++;
    return Response.json(effects.get(body.operationId ?? "") ?? { status: "unknown" });
  }
  const externalKey = body.externalKey;
  assert.ok(externalKey && /^pay_[\w-]{43}$/u.test(externalKey));
  if (step === "/payment/lookup") {
    calls.paymentLookup++;
    if (paymentLookupOffline) return new Response(null, { status: 503 });
    return Response.json(payments.get(externalKey) ?? null);
  }
  assert.equal(step, "/payment/collect");
  assert.equal(body.totalMicros, 1_250_000);
  assert.equal(payments.has(externalKey), false, "synthetic payment effect happens once");
  const receipt: PaymentReceipt = {
    externalKey,
    eventId: "evt_checkpoint_paid",
    outcome: "paid",
  };
  payments.set(externalKey, receipt);
  calls.paymentCollect++;
  return Response.json(receipt);
}

async function start(state: string, keysPath: string, artifactPath: string): Promise<Miniflare> {
  const keyMaterial = await readFile(keysPath, "utf8");
  const artifactText = await readFile(artifactPath, "utf8");
  return new Miniflare(
    convertV4MiniflareOptions({
      rootPath: root,
      scriptPath: workerPath,
      modules: true,
      name: "isolated-checkpoint-restore",
      compatibilityDate: "2026-12-08",
      durableObjects: { STORE: { className: "RestoreHarness", useSQLite: true } },
      bindings: { KEY_MATERIAL: keyMaterial, ARTIFACT_TEXT: artifactText },
      serviceBindings: { EFFECT: sink },
      resourcePersistencePath: state,
      logRequests: false,
    }),
  );
}

type Snapshot = {
  confirmedId: string;
  pendingOperationId: string;
  completedStatus: string;
  confirmedGeneration: number | null;
  pendingStatus: string;
  pendingReconciling: boolean;
  pendingEffect: string;
  outbox: string[];
  invoicePayment: string;
  usage: ReturnType<typeof expectedUsage>;
  invoiceIntent: string | null;
  runtimeActive: boolean;
  allowanceStatus: string;
  sealedToken: string;
  artifactDigest: string;
  storedDigest: string | null;
  laterMarker: string | null;
};
async function request<T>(instance: Miniflare, action: string, body: unknown = {}) {
  const response = await instance.dispatchFetch(`https://fixture.invalid/${action}`, {
    method: "POST",
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as T };
}
async function wallet(instance: Miniflare, step: Parameters<typeof restoreWallet>[1]) {
  const result = await request<Awaited<ReturnType<typeof restoreWallet>>>(
    instance,
    `wallet/${step}`,
  );
  assert.equal(result.status, 200);
  return result.body;
}
async function walletAdmission(instance: Miniflare) {
  const result = await request<{ management: boolean; runtime: boolean }>(
    instance,
    "wallet/admission",
  );
  assert.equal(result.status, 200);
  return result.body;
}

function assertCheckpoint(state: Snapshot, expectedArtifact: string): void {
  assert.equal(state.completedStatus, "succeeded");
  assert.equal(state.confirmedGeneration, 1);
  assert.equal(state.pendingStatus, "pending");
  assert.equal(state.pendingReconciling, true);
  assert.equal(state.pendingEffect, "unknown");
  assert.deepEqual(state.outbox, [state.pendingOperationId]);
  assert.equal(state.invoicePayment, "pending");
  assert.deepEqual(state.usage, expectedUsage(false));
  assert.equal(state.invoiceIntent, "restore-checkpoint-payment");
  assert.equal(state.runtimeActive, true);
  assert.equal(state.allowanceStatus, "active");
  assert.equal(state.sealedToken, "checkpoint-key-proof");
  assert.equal(state.artifactDigest, expectedArtifact);
  assert.equal(state.storedDigest, expectedArtifact);
  assert.equal(state.laterMarker, null);
}

try {
  await build({
    entryPoints: [resolve("tests/restore-worker.ts")],
    outfile: workerPath,
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "es2022",
    external: ["cloudflare:workers"],
  });
  await mkdir(backup);
  const originalKeys = JSON.stringify({
    comparison: randomBytes(32).toString("hex"),
    encryption: randomBytes(32).toString("hex"),
  });
  await writeFile(sourceKeys, originalKeys, { mode: 0o600 });
  await writeFile(sourceArtifact, artifact);
  mf = await start(sourceState, sourceKeys, sourceArtifact);
  const seeded = await request<Snapshot>(mf, "seed");
  assert.equal(seeded.status, 200);
  assertCheckpoint(seeded.body, hash(artifact));
  const prepaid = await wallet(mf, "seed");
  const grantId = prepaid.runtime?.id;
  assert.ok(grantId);
  assert.deepEqual(prepaid, expectedWallet(grantId));
  assert.deepEqual(await walletAdmission(mf), { management: true, runtime: true });
  assert.deepEqual(calls, {
    operationApply: 1,
    operationLookup: 0,
    paymentCollect: 0,
    paymentLookup: 0,
  });
  await mf.dispose();
  mf = undefined;

  // Copy only a closed local SQLite checkpoint, plus separate key and artifact
  // files. The source is then allowed to advance beyond this checkpoint.
  await cp(sourceState, join(backup, "state"), { recursive: true, errorOnExist: true });
  await cp(sourceKeys, backupKeys);
  await cp(sourceArtifact, backupArtifact);
  await writeFile(
    join(backup, "manifest.json"),
    JSON.stringify({ keySha256: hash(originalKeys), artifactSha256: hash(artifact) }),
  );
  const checkpointAt = new Date().toISOString();
  mf = await start(sourceState, sourceKeys, sourceArtifact);
  const later = await request<Snapshot>(mf, "source-later", {
    pendingId: seeded.body.pendingOperationId,
  });
  assert.equal(later.status, 200);
  assert.equal(later.body.pendingStatus, "pending");
  assert.equal(later.body.pendingReconciling, true);
  assert.equal(later.body.pendingEffect, "unknown");
  assert.equal(later.body.invoicePayment, "pending");
  assert.equal(later.body.laterMarker, "source-only");
  // The source closes both services after the checkpoint. A restored object
  // must still contain the original hold before receiving the final reading.
  const closed = await wallet(mf, "reconcile");
  assert.deepEqual(closed, expectedWallet(grantId, true));
  assert.deepEqual(await walletAdmission(mf), { management: false, runtime: false });
  assert.equal(
    calls.operationApply,
    1,
    "external operation effect happened once before the checkpoint",
  );
  assert.equal(
    calls.paymentCollect,
    1,
    "external payment effect happened before its reply was lost",
  );
  await mf.dispose();
  mf = undefined;
  const laterAt = new Date().toISOString();
  assert.ok(laterAt >= checkpointAt);
  await writeFile(
    sourceKeys,
    JSON.stringify({
      comparison: randomBytes(32).toString("hex"),
      encryption: randomBytes(32).toString("hex"),
    }),
  );
  await writeFile(sourceArtifact, "later-source-artifact");
  assert.notEqual(await readFile(sourceKeys, "utf8"), await readFile(backupKeys, "utf8"));
  assert.notEqual(await readFile(sourceArtifact, "utf8"), await readFile(backupArtifact, "utf8"));
  const manifest = JSON.parse(await readFile(join(backup, "manifest.json"), "utf8")) as {
    keySha256: string;
    artifactSha256: string;
  };
  assert.equal(hash(await readFile(backupKeys, "utf8")), manifest.keySha256);
  assert.equal(hash(await readFile(backupArtifact, "utf8")), manifest.artifactSha256);

  await cp(join(backup, "state"), restoredState, { recursive: true, errorOnExist: true });
  mf = await start(restoredState, backupKeys, backupArtifact);
  const beforeCalls = { ...calls };
  const recovered = await request<Snapshot>(mf, "read");
  assert.equal(recovered.status, 200);
  assertCheckpoint(recovered.body, manifest.artifactSha256);
  assert.deepEqual(await wallet(mf, "read"), prepaid);
  // An older checkpoint revives both funded-service decisions even though the
  // source has already cancelled them. This is a measured rollback hazard, not
  // permission to reopen traffic before later authority is independently read.
  assert.deepEqual(await walletAdmission(mf), { management: true, runtime: true });
  assert.equal(recovered.body.confirmedId, seeded.body.confirmedId);
  assert.equal(recovered.body.pendingOperationId, seeded.body.pendingOperationId);
  const refused = await request<{ allowed: boolean; reason: string }>(mf, "resume");
  assert.equal(refused.status, 409);
  assert.equal(refused.body.allowed, false);
  assert.equal(refused.body.reason, "reconciliation-required");
  assert.deepEqual(calls, beforeCalls, "readback and resume refusal cause no external replay");

  paymentLookupOffline = true;
  const incomplete = await request<Snapshot & { postRestoreOperationId: string | null }>(
    mf,
    "reconcile",
    { pendingId: seeded.body.pendingOperationId },
  );
  assert.equal(incomplete.status, 200);
  assert.equal(incomplete.body.pendingStatus, "succeeded");
  assert.equal(incomplete.body.invoicePayment, "pending");
  assert.equal(incomplete.body.postRestoreOperationId, null);
  assert.deepEqual(incomplete.body.usage, expectedUsage(false));
  assert.equal((await request(mf, "resume")).status, 409);
  assert.equal(calls.paymentCollect, 1);
  paymentLookupOffline = false;
  const reconciled = await request<
    Snapshot & {
      postRestoreOperationId: string;
      replayedOperationId: string;
    }
  >(mf, "reconcile", {
    pendingId: seeded.body.pendingOperationId,
  });
  assert.equal(reconciled.status, 200);
  assert.equal(reconciled.body.pendingStatus, "succeeded");
  assert.equal(reconciled.body.invoicePayment, "paid");
  assert.deepEqual(reconciled.body.usage, expectedUsage(true));
  assert.deepEqual(reconciled.body.outbox, []);
  assert.equal(reconciled.body.laterMarker, null);
  assert.equal(calls.operationApply, 1, "post-restore reconciliation must not repeat the effect");
  assert.equal(calls.paymentCollect, 1, "post-restore reconciliation must not collect twice");
  assert.ok(calls.operationLookup > beforeCalls.operationLookup);
  assert.ok(calls.paymentLookup > beforeCalls.paymentLookup);
  assert.ok(reconciled.body.postRestoreOperationId);
  assert.equal(
    reconciled.body.replayedOperationId,
    reconciled.body.postRestoreOperationId,
    "post-restore write replay remains idempotent",
  );
  const allowed = await request<{ allowed: boolean }>(mf, "resume");
  assert.equal(allowed.status, 200);
  assert.equal(allowed.body.allowed, true);
  assert.deepEqual(await wallet(mf, "reconcile"), closed);
  assert.deepEqual(await walletAdmission(mf), { management: false, runtime: false });
  await mf.dispose();
  mf = undefined;
  mf = await start(restoredState, backupKeys, backupArtifact);
  assert.deepEqual(await wallet(mf, "verify"), closed);
  const restoredAt = new Date().toISOString();
  console.log(
    JSON.stringify({
      result: "Miniflare SQLite checkpoint restore passed with explicit external reconciliation",
      checkpointAt,
      laterAt,
      restoredAt,
      recoveredOperation: seeded.body.pendingOperationId,
      recoveredPaymentIntent: recovered.body.invoiceIntent,
      invoiceMicros: recovered.body.usage.invoice.totalMicros,
      recoveredHoldMicros: recovered.body.usage.following.reservedMicros,
      settledHoldMicros: reconciled.body.usage.following.usageMicros,
      recoveredPrepaidHoldJPYMicros: prepaid.wallet?.reservedMicros,
      prepaidBalanceJPYMicros: closed.wallet?.balanceMicros,
      staleAdmissionAfterRollback: true,
      externalOperationEffects: calls.operationApply,
      externalPaymentCollections: calls.paymentCollect,
      operationLookups: calls.operationLookup,
      paymentLookups: calls.paymentLookup,
      postRestoreIdempotentOperation: reconciled.body.postRestoreOperationId,
    }),
  );
} finally {
  await mf?.dispose();
  await rm(root, { recursive: true, force: true });
}
