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

const root = await mkdtemp(join(tmpdir(), "next-do-crash-"));
const scriptPath = join(root, "worker.mjs");
const interrupted = new Set<string>();
const calls: string[] = [];
const executions = new Map<string, string>();
const effects = new Map<string, Evidence>();
const reached = Promise.withResolvers<void>();
const unblock = Promise.withResolvers<void>();
let fault = true;
let paid: PaymentReceipt | null = null;
const railCalls: string[] = [];
function barrier() {
  if (paid && interrupted.has("applied") && interrupted.has("in-flight")) reached.resolve();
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
      if (paid) assert.equal(paid.externalKey, externalKey);
      return Response.json(paid);
    }
    assert.equal(total, 1_000_000);
    assert.equal(paid, null);
    paid = { externalKey, eventId: "paid-event", outcome: "paid" };
    barrier();
    await unblock.promise;
    return Response.json(paid);
  }
  const job = (await request.json()) as Job;
  const stage = String(job.spec.value);
  const id = job.operationId;
  assert.equal(job.organization, "crash-fixture");
  assert.equal(job.generation, 1);
  assert.ok(["accepted", "in-flight", "applied"].includes(stage));
  calls.push(step + "/" + stage);
  if (step === "/execute") {
    assert.equal(executions.has(id), false, "must not re-execute a claimed operation");
    executions.set(id, JSON.stringify(job));
    if (stage !== "in-flight") {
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
      assert.equal(stage, "in-flight");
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
  const response = await mf.dispatchFetch("https://fixture.invalid/" + stage);
  if (!response.ok) throw new Error("Unexpected test response " + response.status);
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
  assert.equal(initial.length, 3);
  const runtimes = [...children].filter(
    (c) =>
      c.spawnfile &&
      /^workerd(?:\.exe)?$/.test(basename(c.spawnfile)) &&
      c.exitCode === null &&
      c.signalCode === null,
  );
  assert.equal(runtimes.length, 1, "need one owned workerd subprocess");
  const runtime = runtimes[0]!;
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
  assert.equal(invoice.paymentIntentKey, "test-invoice");
  assert.equal(recovered.length, 3);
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
  }>(mf, "recover");
  assert.deepEqual(
    result.remaining.map((x) => x.id),
    [initial[1]?.id],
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
    ],
  );
  assert.deepEqual(result.outbox, []);
  assert.equal(effects.size, 2);
  assert.equal(result.paid.payment, "paid");
  assert.equal(result.paid.totalMicros, invoice.totalMicros);
  assert.deepEqual(result.replay, result.paid);
  assert.deepEqual(railCalls, ["/lookup", "/collect", "/lookup"]);
  assert.deepEqual(calls.sort(), [
    "/execute/accepted",
    "/execute/applied",
    "/execute/in-flight",
    "/fence/in-flight",
    "/reconcile/applied",
    "/reconcile/in-flight",
  ]);
  console.log("Postpaid workerd SIGKILL recovered the same invoice with one synthetic collection");
  console.log(
    "CORE-OP-03 local workerd SIGKILL recovered accepted, in-flight and applied operations with one effect each for successful jobs",
  );
} finally {
  events.unsubscribe(onChild);
  if (timer) clearTimeout(timer);
  unblock.resolve();
  await mf?.dispose();
  await rm(root, { recursive: true, force: true });
}
