import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import type { Invoice } from "../src/billing/ledger.ts";
import type { PaymentReceipt } from "../src/billing/payment.ts";
import type { Evidence, Job, Operation } from "../src/core/model.ts";
import type { Allowance } from "../src/settlement/model.ts";

const root = await mkdtemp(join(tmpdir(), "next-do-crash-"));
const scriptPath = join(root, "worker.mjs");
const interrupted = new Set<string>();
const calls: string[] = [];
const executions = new Map<string, string>();
const effects = new Map<string, Evidence>();
const reached = Promise.withResolvers<void>();
const unblock = Promise.withResolvers<void>();
let fault = true;
const paid = new Map<string, PaymentReceipt>();
const railCalls: string[] = [];
const collectedKeys: string[] = [];
function barrier() {
  if (
    paid.size === 1 &&
    interrupted.has("applied") &&
    interrupted.has("in-flight") &&
    interrupted.has("lost-effect")
  )
    reached.resolve();
}
async function sink(request: Request) {
  const step = new URL(request.url).pathname;
  if (step === "/collect" || step === "/lookup") {
    const { externalKey, total } = (await request.json()) as {
      externalKey: string;
      total?: number;
    };
    assert.match(externalKey, /^pay_[a-zA-Z0-9_-]{43}$/);
    railCalls.push(step);
    if (step === "/lookup") {
      return Response.json(paid.get(externalKey) ?? null);
    }
    assert.ok(total === 1_000_000 || total === 1_200_000);
    assert.equal(paid.has(externalKey), false, "one collection per external invoice key");
    const receipt: PaymentReceipt = {
      externalKey,
      eventId: total === 1_000_000 ? "paid-event-one" : "paid-event-two",
      outcome: "paid",
    };
    paid.set(externalKey, receipt);
    collectedKeys.push(externalKey);
    barrier();
    if (fault) await unblock.promise;
    return Response.json(receipt);
  }
  const job = (await request.json()) as Job;
  const stage = String(job.spec.value);
  const id = job.operationId;
  assert.equal(job.organization, "crash-fixture");
  assert.equal(job.generation, 1);
  assert.ok(["accepted", "in-flight", "applied", "lost-effect"].includes(stage));
  calls.push(`${step}/${stage}`);
  if (step === "/execute") {
    assert.equal(executions.has(id), false, "must not re-execute a claimed operation");
    executions.set(id, JSON.stringify(job));
    if (stage !== "in-flight" && stage !== "lost-effect") {
      effects.set(id, {
        status: "succeeded",
        observation: {
          observed: { value: stage },
          output: { value: stage },
          observedAt: "2026-12-12T00:00:00.000Z",
        },
      });
    }
    if (fault) {
      interrupted.add(stage);
      barrier();
      await unblock.promise;
      return new Response(null, { status: 503 });
    }
  } else {
    assert.equal(executions.get(id), JSON.stringify(job));
    if (step === "/fence") {
      assert.ok(stage === "in-flight" || stage === "lost-effect");
      return Response.json({ status: "failed", effect: "unknown", fenced: true });
    }
    assert.equal(step, "/reconcile");
  }
  return Response.json(effects.get(id) ?? { status: "unknown" });
}
function start() {
  return new Miniflare(
    convertV4MiniflareOptions({
      rootPath: root,
      scriptPath,
      modules: true,
      name: "local-owned-crash-test",
      compatibilityDate: "2026-12-08",
      durableObjects: { STORE: { className: "CrashHarness", useSQLite: true } },
      serviceBindings: { EFFECT: sink },
      resourcePersistencePath: join(root, "state"),
      logRequests: false,
    }),
  );
}
async function request<T>(mf: Miniflare, stage: string): Promise<T> {
  const response = await mf.dispatchFetch(`https://fixture.invalid/${stage}`);
  if (!response.ok) throw new Error(`Unexpected test response ${response.status}`);
  return (await response.json()) as T;
}
// Capture only children spawned by this dedicated Node process while opening
// the disposable fixture. Never look up or signal a process by system PID.
const children = new Set<ChildProcess>();
const events = channel("child_process");
const onChild = (event: unknown) => {
  const child = (event as { process?: unknown }).process;
  if (child instanceof ChildProcess) children.add(child);
};
let mf: Miniflare | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
try {
  await build({
    entryPoints: [resolve("tests/durable-crash-worker.ts")],
    outfile: scriptPath,
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "es2022",
    external: ["cloudflare:workers"],
  });
  events.subscribe(onChild);
  mf = start();
  const initial = await request<Operation[]>(mf, "accept");
  events.unsubscribe(onChild);
  assert.equal(initial.length, 4);
  const runtimes = [...children].filter(
    (c) =>
      c.spawnfile &&
      /^workerd(?:\.exe)?$/.test(basename(c.spawnfile)) &&
      c.exitCode === null &&
      c.signalCode === null,
  );
  assert.equal(runtimes.length, 1, "need one owned workerd subprocess");
  const runtime = runtimes[0];
  if (!runtime) throw new Error("Owned workerd subprocess is missing");
  const running = request(mf, "interrupt").then(
    () => false,
    () => true,
  );
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("interruption checkpoint not reached")), 30_000);
  });
  await Promise.race([
    reached.promise,
    deadline,
    running.then(() => {
      throw new Error("worker stopped before checkpoint");
    }),
  ]);
  clearTimeout(timer);
  assert.deepEqual(railCalls, ["/lookup", "/collect"]);
  assert.equal(paid.size, 1, "first rail effect is durable before SIGKILL");
  const exit = once(runtime, "exit");
  assert.equal(runtime.kill("SIGKILL"), true);
  assert.equal((await exit)[1], "SIGKILL");
  unblock.resolve();
  assert.equal(await running, true);
  await mf.dispose();
  fault = false;
  mf = start();
  const { ops: recovered, invoice } = await request<{ ops: Operation[]; invoice: Invoice }>(
    mf,
    "read",
  );
  assert.equal(invoice.payment, "pending");
  assert.equal(invoice.paymentIntentKey, "test-invoice-one");
  assert.equal(recovered.length, 4);
  for (const [i, original] of initial.entries()) {
    const op = recovered.find((x) => x.id === original.id);
    assert.equal(op?.resourceUid, original.resourceUid);
    assert.equal(op?.status, "pending");
    assert.equal(op?.reconciling, i !== 0);
    if (i !== 0) assert.equal(op?.effect, "unknown");
  }
  const result = await request<{
    remaining: Operation[];
    terminal: Operation[];
    outbox: string[];
    paid: Invoice;
    replay: Invoice;
    firstAllowance: Allowance;
    secondBefore: Invoice;
    secondPaid: Invoice;
    secondReplay: Invoice;
    secondAllowance: Allowance;
    summary: { latestReceipts: { total: string }[] };
    resourceConfirmed: boolean;
    resourceBound: boolean;
    runtimeActive: boolean;
  }>(mf, "recover");
  assert.deepEqual(
    result.remaining.map((x) => x.id).sort(),
    [initial[1]?.id, initial[3]?.id].sort(),
  );
  assert.deepEqual(
    result.terminal.map((x) => x.id),
    initial.map((x) => x.id),
  );
  assert.deepEqual(
    result.terminal.map((x) => [x.status, x.reconciling, x.effect]),
    [
      ["succeeded", false, "complete"],
      ["failed", false, "unknown"],
      ["succeeded", false, "complete"],
      ["failed", false, "unknown"],
    ],
  );
  assert.deepEqual(result.outbox, []);
  assert.equal(effects.size, 2);
  assert.equal(result.paid.payment, "paid");
  assert.equal(result.paid.totalMicros, invoice.totalMicros);
  assert.deepEqual(result.replay, result.paid);
  assert.equal(result.paid.totalMicros, 1_000_000);
  assert.equal(result.paid.paymentIntentKey, "test-invoice-one");
  assert.equal(result.firstAllowance.status, "active");
  assert.equal(result.firstAllowance.billedAmount, "1");
  assert.equal(result.secondBefore.totalMicros, 1_200_000);
  assert.equal(result.secondBefore.payment, "unprepared");
  assert.equal(result.secondPaid.payment, "paid");
  assert.equal(result.secondPaid.paymentIntentKey, "test-invoice-two");
  assert.deepEqual(result.secondReplay, result.secondPaid);
  assert.equal(result.secondAllowance.status, "active");
  assert.equal(result.secondAllowance.billedAmount, "2.2");
  assert.equal(
    result.secondAllowance.receiptUrl,
    `https://billing.example/receipt/${Date.parse("2026-02-28T12:30:00.000Z")}`,
  );
  assert.equal(result.runtimeActive, true);
  assert.equal(result.resourceConfirmed, true);
  assert.equal(result.resourceBound, true);
  assert.ok(result.summary.latestReceipts.some((receipt) => receipt.total === "1"));
  assert.ok(result.summary.latestReceipts.some((receipt) => receipt.total === "1.2"));
  assert.equal(collectedKeys.length, 2);
  assert.notEqual(collectedKeys[0], collectedKeys[1]);
  assert.equal(paid.size, 2);
  assert.deepEqual(railCalls, ["/lookup", "/collect", "/lookup", "/lookup", "/collect"]);
  assert.deepEqual(calls.sort(), [
    "/execute/accepted",
    "/execute/applied",
    "/execute/in-flight",
    "/execute/lost-effect",
    "/fence/in-flight",
    "/fence/lost-effect",
    "/reconcile/applied",
    "/reconcile/in-flight",
    "/reconcile/lost-effect",
    "/reconcile/lost-effect",
  ]);
  console.log(
    "Postpaid workerd SIGKILL recovered two standing metered periods with one synthetic collection per invoice (refundPolicy: none)",
  );
  console.log(
    "CORE-OP-03 local workerd SIGKILL recovered accepted, in-flight, applied, and lost-effect operations; repeated unknown lookup fenced once",
  );
  console.log('QUALIFICATION_PASS {"id":"CORE-OP-03","source":"tests/durable-crash.ts"}');
  console.log('QUALIFICATION_PASS {"id":"SETT-ALW-05","source":"tests/durable-crash.ts"}');
} finally {
  events.unsubscribe(onChild);
  if (timer) clearTimeout(timer);
  unblock.resolve();
  await mf?.dispose();
  await rm(root, { recursive: true, force: true });
}
