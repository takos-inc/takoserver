import { expect, test } from "bun:test";
import type { Job } from "../src/core/model.ts";
import {
  localWorkflowTarget,
  type WorkflowContext,
  type WorkflowSelectionRequest,
  type WorkflowStep,
} from "../src/edge/workflow-target.ts";
import {
  DURABLE_WORKFLOW_FORM,
  validateWorkflowSpec,
  validWorkflowObservation,
} from "../src/edge/workflow-forms.ts";
import { dataDocument } from "../src/edge/workflow-input.ts";
import { memoryStore } from "./memory.ts";

const organization = "workflow-test",
  uid = "workflow-1";
const spec = { worker: { resourceUid: "worker-1" }, className: "Report" };
const job: Job = {
  organization,
  resourceUid: uid,
  operationId: "create-1",
  generation: 1,
  form: DURABLE_WORKFLOW_FORM,
  action: "create",
  spec,
};
const error = (name: string) => ({ name });
function harness(
  run: WorkflowContext["run"],
  options?: {
    ready?: boolean;
    retire?: () => Promise<boolean>;
    retireOwner?: () => Promise<boolean>;
    selectError?: (request: WorkflowSelectionRequest) => boolean;
    current?: (request: WorkflowSelectionRequest) => Promise<boolean>;
    openError?: (request: WorkflowSelectionRequest) => boolean;
  },
) {
  const store = memoryStore();
  let now = 1_000_000,
    opens = 0,
    retirements = 0;
  const selections: WorkflowSelectionRequest[] = [];
  const make = () =>
    localWorkflowTarget({
      store,
      organization,
      now: () => now,
      select: async (request) => {
        selections.push(request);
        if (options?.selectError?.(request)) throw new Error("selection failure");
        const current = options?.current;
        return options?.ready === false
          ? null
          : {
              versionUid: "v-1",
              isCurrent: current ? () => current(request) : undefined,
              open() {
                if (options?.openError?.(request)) throw new Error("open failure");
                opens++;
                return {
                  run,
                  async retire() {
                    retirements++;
                    return options?.retire ? options.retire() : true;
                  },
                };
              },
            };
      },
      retireOwner: options?.retireOwner ?? (async () => true),
      cleanupRows: 2,
    });
  return {
    make,
    store,
    selections,
    get opens() {
      return opens;
    },
    get retirements() {
      return retirements;
    },
    setTime: (value: number) => {
      now = value;
    },
  };
}

test("workflow meter keeps exact checkpoint times across boundary, replay, and deletion", async () => {
  let effects = 0;
  const h = harness(async (_event, step) => {
    await step.do("effect", () => ({ count: ++effects }));
    await step.sleep("pause", 20);
    return step.waitForEvent("answer", { type: "answer", timeoutSeconds: 30 });
  });
  const a = h.make();
  await a.target.execute(job, {});
  const binding = a.binding(organization, uid, () => {});
  const instance = await binding.create({ id: "secret-caller-id", params: { secret: "private" } });
  const read = (from: number, to: number, after: string | null = null, limit = 256) =>
    h.make().meterEvents(organization, uid, from, to, after, limit, () => {});
  expect((await read(960_000, 1_020_000)).events).toEqual([]);
  await a.advance(organization, uid, instance.id);
  expect(await instance.status()).toEqual({ status: "sleeping" });
  expect((await read(960_000, 1_020_000)).events.map((event) => event.kind)).toEqual([
    "start",
    "do",
    "sleep",
  ]);
  expect((await read(1_020_000, 1_080_000)).events).toEqual([]);
  h.setTime(1_020_000);
  expect(await h.make().wakeDue(organization, uid)).toBe(1);
  expect(await instance.status()).toEqual({ status: "waiting" });
  await instance.sendEvent({ type: "answer", payload: { ok: true } });
  expect(await h.make().wakeDue(organization, uid)).toBe(1);
  expect(await instance.status()).toEqual({ status: "complete", output: { ok: true } });
  expect(effects).toBe(1);
  expect((await read(960_000, 1_020_000)).events).toHaveLength(3);
  expect((await read(1_020_000, 1_080_000)).events.map((event) => event.kind)).toEqual([
    "waitForEvent",
  ]);
  const firstPage = await read(960_000, 1_080_000, null, 2);
  expect(firstPage.events).toHaveLength(2);
  const secondPage = await read(960_000, 1_080_000, firstPage.next, 2);
  expect(secondPage.events).toHaveLength(2);
  expect(new Set([...firstPage.events, ...secondPage.events].map((event) => event.id)).size).toBe(
    4,
  );
  expect(JSON.stringify([...firstPage.events, ...secondPage.events])).not.toContain("secret");
  await a.advance(organization, uid, instance.id);
  await expect(binding.create({ id: instance.id })).rejects.toMatchObject(error("instance_exists"));
  expect((await read(960_000, 1_080_000)).events).toHaveLength(4);
  const deletion: Job = { ...job, action: "delete", generation: 2, operationId: "delete-meter" };
  expect(await a.target.execute(deletion, {})).toMatchObject({ status: "succeeded" });
  expect((await read(960_000, 1_080_000)).events).toHaveLength(4);
  await expect(binding.create({ id: "secret-caller-id" })).rejects.toMatchObject(
    error("workflow_not_ready"),
  );
  expect((await read(960_000, 1_080_000)).events).toHaveLength(4);
  await expect(
    a.meterEvents(organization, uid, 960_000, 1_080_000, null, 256, () => {
      throw error("forbidden");
    }),
  ).rejects.toMatchObject(error("forbidden"));
});

test("workflow retry meter counts committed attempts once and old instances do not gain starts", async () => {
  let attempts = 0;
  const h = harness(async (_event, step) =>
    step.do(
      "attempt",
      () => {
        if (++attempts === 1) throw new Error("retry");
        return { ok: true };
      },
      { maxAttempts: 2, initialDelaySeconds: 0 },
    ),
  );
  const a = h.make();
  await a.target.execute(job, {});
  const binding = a.binding(organization, uid, () => {});
  await binding.create({ id: "old" });
  const key = `i:${Array.from(new TextEncoder().encode("old"), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  await h.store.transact(organization, function* () {
    const [row] = yield { op: "get", bucket: `workflow-instance:${uid}`, key };
    if (!row) throw new Error("Missing instance");
    const legacy = JSON.parse(row.value);
    delete legacy.meterId;
    delete legacy.meterSequence;
    delete legacy.meterStarted;
    yield { op: "put", bucket: `workflow-instance:${uid}`, key, value: JSON.stringify(legacy) };
  });
  await a.advance(organization, uid, "old");
  expect(await (await binding.get("old")).status()).toEqual({ status: "sleeping" });
  await h.make().wakeDue(organization, uid);
  expect(await (await binding.get("old")).status()).toEqual({
    status: "complete",
    output: { ok: true },
  });
  const events = (await a.meterEvents(organization, uid, 960_000, 1_020_000, null, 256, () => {}))
    .events;
  expect(events.map((event) => event.kind)).toEqual(["do", "do"]);
  expect(attempts).toBe(2);
  await a.advance(organization, uid, "old");
  expect(
    (await a.meterEvents(organization, uid, 960_000, 1_020_000, null, 256, () => {})).events,
  ).toEqual(events);
});

test("failed checkpoint counts once while an unstarted terminated instance counts zero", async () => {
  const h = harness(async (_event, step) =>
    step.do("fail", () => {
      throw new Error("failure");
    }),
  );
  const a = h.make();
  await a.target.execute(job, {});
  const binding = a.binding(organization, uid, () => {});
  const stopped = await binding.create({ id: "unstarted" });
  await stopped.terminate();
  await a.advance(organization, uid, "unstarted");
  const failed = await binding.create({ id: "failed" });
  await a.advance(organization, uid, "failed");
  expect(await failed.status()).toEqual({ status: "errored", error: { reason: "step_failed" } });
  const beforeStop = await a.meterEvents(
    organization,
    uid,
    960_000,
    1_000_001,
    null,
    256,
    () => {},
  );
  expect(beforeStop.events.map((event) => event.kind)).toEqual(["start", "do"]);
  h.setTime(1_020_000);
  await a.advance(organization, uid, "failed");
  expect(
    (await a.meterEvents(organization, uid, 1_000_001, 1_080_000, null, 256, () => {})).events,
  ).toEqual([]);
  expect(
    (await a.meterEvents(organization, uid, 960_000, 1_000_001, null, 256, () => {})).events,
  ).toEqual(beforeStop.events);
});

test("closed Form and DataDocument reject bad inputs without getter execution", () => {
  expect(validateWorkflowSpec(spec, [], null).references).toEqual([
    { uid: "worker-1", forms: ["https://edge.forms.takoform.com/forms/ModuleWorker/1.0.0/"] },
  ]);
  expect(() => validateWorkflowSpec({ ...spec, className: "default" }, [], null)).toThrow();
  expect(() => validateWorkflowSpec({ ...spec, extra: 1 }, [], null)).toThrow();
  expect(() => validateWorkflowSpec(spec, ["secret"], null)).toThrow();
  expect(
    validWorkflowObservation(
      {
        ready: true,
        instanceCounts: {
          queued: 0,
          running: 0,
          sleeping: 0,
          waiting: 0,
          complete: 0,
          errored: 0,
          terminated: 0,
        },
      },
      {},
    ),
  ).toBe(true);
  let reads = 0;
  const document = Object.defineProperty({}, "bad", {
    enumerable: true,
    get() {
      reads++;
      return 1;
    },
  });
  expect(() => dataDocument(document)).toThrow("invalid_params");
  expect(reads).toBe(0);
  expect(() => dataDocument({ name: "\ud800" })).toThrow(TypeError);
  expect(dataDocument({ negative: -0, nested: { ok: 1 } })).toEqual({
    negative: 0,
    nested: { ok: 1 },
  });
});

test("durable do and sleep replay after wake without repeating a committed effect", async () => {
  let effects = 0;
  const h = harness(async (_event, step: WorkflowStep) => {
    const value = await step.do("charge", () => {
      effects++;
      return { count: effects };
    });
    await step.sleep("pause", 10);
    return value;
  });
  const a = h.make();
  expect(await a.target.execute(job, {})).toMatchObject({ status: "succeeded" });
  const binding = a.binding(organization, uid, () => {});
  const instance = await binding.create({ id: "order-1", params: { amount: 1 } });
  expect(await instance.status()).toEqual({ status: "queued" });
  expect(await a.advance(organization, uid, "order-1")).toBe(true);
  expect(await instance.status()).toEqual({ status: "sleeping" });
  expect(effects).toBe(1);
  h.setTime(1_009_999);
  expect(await h.make().wakeDue(organization, uid)).toBe(0);
  h.setTime(1_010_000);
  expect(await h.make().wakeDue(organization, uid)).toBe(1);
  expect(await instance.status()).toEqual({ status: "complete", output: { count: 1 } });
  expect(effects).toBe(1);
  expect(h.opens).toBe(2);
  expect(h.retirements).toBe(2);
  expect(h.selections.every((s) => s.workerUid === "worker-1" && s.className === "Report")).toBe(
    true,
  );
});

test("wait consumes oldest matching event, preserves other types, and timeout is catchable", async () => {
  const h = harness(async (_event, step) => {
    try {
      return await step.waitForEvent("answer", { type: "reply", timeoutSeconds: 5 });
    } catch (e) {
      if (e instanceof Error && e.name === "wait_timeout") return { timedOut: true };
      throw e;
    }
  });
  const a = h.make();
  await a.target.execute(job, {});
  const binding = a.binding(organization, uid, () => {});
  const first = await binding.create({ id: "first" });
  await first.sendEvent({ type: "other", payload: { n: 1 } });
  await a.advance(organization, uid, "first");
  expect(await first.status()).toEqual({ status: "waiting" });
  await first.sendEvent({ type: "reply", payload: { n: 2 } });
  expect(await h.make().wakeDue(organization, uid)).toBe(1);
  expect(await first.status()).toEqual({ status: "complete", output: { n: 2 } });
  expect((await a.exportInstance(organization, uid, "first", () => {})).events).toEqual([]);
  const second = await binding.create({ id: "second" });
  await a.advance(organization, uid, "second");
  h.setTime(1_005_000);
  await h.make().wakeDue(organization, uid);
  expect(await second.status()).toEqual({ status: "complete", output: { timedOut: true } });
});

test("retry uses a fresh context and terminal state purges unmatched events", async () => {
  let attempts = 0;
  const h = harness(async (_event, step) =>
    step.do(
      "retry",
      () => {
        if (++attempts === 1) throw new Error("transient");
        return { ok: true };
      },
      { maxAttempts: 2, initialDelaySeconds: 0 },
    ),
  );
  const a = h.make();
  await a.target.execute(job, {});
  const instance = await a.binding(organization, uid, () => {}).create({ id: "retry" });
  await instance.sendEvent({ type: "unmatched" });
  await a.advance(organization, uid, "retry");
  expect(await instance.status()).toEqual({ status: "sleeping" });
  await h.make().wakeDue(organization, uid);
  expect(await instance.status()).toEqual({ status: "complete", output: { ok: true } });
  expect(attempts).toBe(2);
  expect(h.opens).toBe(2);
  const history = await a.exportInstance(organization, uid, "retry", () => {});
  expect(history.events).toEqual([]);
  const retryStep = history.steps.retry;
  if (!retryStep || !("attemptHistory" in retryStep)) throw new Error("Missing attempt history");
  expect(retryStep.attemptHistory?.map((attempt) => attempt.outcome)).toEqual([
    "failed",
    "success",
  ]);
  await expect(instance.sendEvent({ type: "late" })).rejects.toMatchObject(
    error("instance_terminal"),
  );
});

test("a matching event hands off to a wait even when the unmatched queue is full", async () => {
  const h = harness(async (_event, step) =>
    step.waitForEvent("reply", { type: "reply", timeoutSeconds: 30 }),
  );
  const a = h.make();
  await a.target.execute(job, {});
  const instance = await a.binding(organization, uid, () => {}).create({ id: "large-queue" });
  await a.advance(organization, uid, "large-queue");
  expect(await instance.status()).toEqual({ status: "waiting" });
  await instance.sendEvent({ type: "other", payload: { body: "x".repeat(1_048_525) } });
  await expect(instance.sendEvent({ type: "other" })).rejects.toMatchObject(
    error("event_queue_full"),
  );
  await instance.sendEvent({ type: "reply", payload: { ok: true } });
  await h.make().wakeDue(organization, uid);
  expect(await instance.status()).toEqual({ status: "complete", output: { ok: true } });
});

test("step quota and overlapping steps remain terminal even when application code catches errors", async () => {
  const quota = harness(async (_event, step) => {
    for (let index = 0; index < 1025; index++) {
      try {
        await step.sleep(`step-${index}`, 0);
      } catch {
        return { caught: true };
      }
    }
    return {};
  });
  const a = quota.make();
  await a.target.execute(job, {});
  const instance = await a.binding(organization, uid, () => {}).create({ id: "quota" });
  await a.advance(organization, uid, "quota");
  expect(await instance.status()).toEqual({
    status: "errored",
    error: { reason: "step_limit_exceeded" },
  });

  const overlap = harness(async (_event, step) => {
    const first = step.sleep("first", 0);
    try {
      await step.sleep("second", 0);
    } catch {}
    await first;
    return {};
  });
  const b = overlap.make();
  await b.target.execute(job, {});
  const other = await b.binding(organization, uid, () => {}).create({ id: "overlap" });
  await b.advance(organization, uid, "overlap");
  expect(await other.status()).toEqual({
    status: "errored",
    error: { reason: "step_definition_mismatch" },
  });
});

test("a running owner requires recovery proof before fresh-context replay", async () => {
  let contextProof = false,
    staleProof = false,
    effects = 0;
  const h = harness(
    async (_event, step) => {
      await step.do("committed", () => {
        effects++;
        return { n: effects };
      });
      await step.sleep("pause", 10);
      return {};
    },
    { retire: async () => contextProof, retireOwner: async () => staleProof },
  );
  const first = h.make();
  await first.target.execute(job, {});
  const instance = await first.binding(organization, uid, () => {}).create({ id: "recover" });
  expect(await first.advance(organization, uid, "recover")).toBe(false);
  expect(await instance.status()).toEqual({ status: "running" });
  const metered = await first.meterEvents(
    organization,
    uid,
    960_000,
    1_020_000,
    null,
    256,
    () => {},
  );
  expect(metered.events.map((event) => event.kind)).toEqual(["start", "do", "sleep"]);
  const recovered = h.make();
  expect(await recovered.advance(organization, uid, "recover")).toBe(false);
  expect(effects).toBe(1);
  staleProof = true;
  contextProof = true;
  expect(await recovered.advance(organization, uid, "recover")).toBe(true);
  expect(await instance.status()).toEqual({ status: "sleeping" });
  expect(effects).toBe(1);
  expect(
    await recovered.meterEvents(organization, uid, 960_000, 1_020_000, null, 256, () => {}),
  ).toEqual(metered);
});

test("only a genuine uncaught step error receives step_failed provenance", async () => {
  const genuine = harness(async (_event, step) =>
    step.do("fail", () => {
      throw new Error("effect");
    }),
  );
  const a = genuine.make();
  await a.target.execute(job, {});
  const first = await a.binding(organization, uid, () => {}).create({ id: "genuine" });
  await a.advance(organization, uid, "genuine");
  expect(await first.status()).toEqual({ status: "errored", error: { reason: "step_failed" } });
  const spoof = harness(async () => {
    throw Object.assign(new Error("spoof"), { name: "step_failed" });
  });
  const b = spoof.make();
  await b.target.execute(job, {});
  const second = await b.binding(organization, uid, () => {}).create({ id: "spoof" });
  await b.advance(organization, uid, "spoof");
  expect(await second.status()).toEqual({ status: "errored", error: { reason: "run_threw" } });
});

test("retirement proof blocks deletion, then resumed purge removes ID and history", async () => {
  let proof = false;
  const h = harness(
    async (_event, step) => {
      await step.sleep("long", 100);
      return {};
    },
    { retire: async () => proof },
  );
  const a = h.make();
  await a.target.execute(job, {});
  const binding = a.binding(organization, uid, () => {});
  const instance = await binding.create({ id: "held" });
  await binding.create({ id: "queued-1" });
  await binding.create({ id: "queued-2" });
  expect(await a.advance(organization, uid, "held")).toBe(false);
  expect(await instance.status()).toEqual({ status: "running" });
  const deletion: Job = { ...job, operationId: "delete-1", generation: 2, action: "delete" };
  expect(await a.target.execute(deletion, {})).toEqual({ status: "unknown" });
  await expect(a.binding(organization, uid, () => {}).create({ id: "new" })).rejects.toMatchObject(
    error("workflow_not_ready"),
  );
  proof = true;
  expect(await a.target.reconcile(deletion)).toEqual({ status: "unknown" });
  expect(await a.target.reconcile(deletion)).toMatchObject({
    status: "succeeded",
    observation: { observed: { ready: false, instanceCounts: { running: 0 } } },
  });
  await expect(instance.status()).rejects.toMatchObject(error("unknown_instance"));
});

test("an effect-none initial create can recover on the same UID through UPDATE", async () => {
  const h = harness(async () => ({ ok: true }));
  const a = h.make();
  if (!a.target.fence) throw new Error("Missing fence");
  expect(await a.target.fence(job)).toMatchObject({
    status: "failed",
    effect: "none",
    fenced: true,
  });
  const recovery: Job = { ...job, action: "update", generation: 2, operationId: "recover-2" };
  expect(await a.target.execute(recovery, {})).toMatchObject({ status: "succeeded" });
  const instance = await a.binding(organization, uid, () => {}).create({ id: "recovered" });
  await a.advance(organization, uid, "recovered");
  expect(await instance.status()).toEqual({ status: "complete", output: { ok: true } });
  expect(await a.target.execute(job, {})).toMatchObject({ status: "failed", effect: "none" });
});

test("DELETE of absent execution state fences old CREATE and cannot be resurrected", async () => {
  const h = harness(async () => ({ ok: true }));
  const a = h.make();
  if (!a.target.fence) throw new Error("Missing fence");
  expect(await a.target.fence(job)).toMatchObject({ status: "failed", effect: "none" });
  const deletion: Job = { ...job, action: "delete", generation: 2, operationId: "delete-2" };
  expect(await a.target.execute(deletion, {})).toMatchObject({
    status: "succeeded",
    observation: { observed: { ready: false } },
  });
  expect(await a.target.reconcile(deletion)).toMatchObject({ status: "succeeded" });
  expect(await a.target.execute({ ...job, operationId: "old-create-new-key" }, {})).toMatchObject({
    status: "failed",
    effect: "none",
  });
  expect(
    await a.target.execute(
      { ...job, action: "update", generation: 3, operationId: "late-update" },
      {},
    ),
  ).toMatchObject({ status: "failed", effect: "none" });
});

test("Unicode whitespace IDs and inherited step names survive indexed wake and replay", async () => {
  let effects = 0;
  const h = harness(async (_event, step) => {
    await step.do("__proto__", () => {
      effects++;
      return { n: effects };
    });
    await step.sleep("constructor", 0);
    return step.waitForEvent("toString", { type: "ready", timeoutSeconds: 10 });
  });
  const a = h.make();
  await a.target.execute(job, {});
  const id = " み🍵\0 ";
  const binding = a.binding(organization, uid, () => {});
  const instance = await binding.create({ id });
  await instance.sendEvent({ type: "ready", payload: { ok: true } });
  expect(await a.wakeDue(organization, uid, 1)).toBe(1);
  expect(await instance.status()).toEqual({ status: "complete", output: { ok: true } });
  expect((await binding.get(id)).id).toBe(id);
  const history = await a.exportInstance(organization, uid, id, () => {});
  expect(Object.keys(history.steps)).toEqual(["__proto__", "constructor", "toString"]);
  expect(effects).toBe(1);
});

test("bounded wake pages use a persisted fair cursor and isolate failed selection", async () => {
  let fail = false;
  const h = harness(async () => ({ ok: true }), {
    selectError: (request) => fail && request.instanceId === "b",
  });
  const a = h.make();
  await a.target.execute(job, {});
  const binding = a.binding(organization, uid, () => {});
  for (const id of ["a", "b", "c", "d"]) await binding.create({ id });
  fail = true;
  expect(await a.wakeDue(organization, uid, 2)).toBe(1);
  expect(await a.wakeDue(organization, uid, 2)).toBe(2);
  expect(await (await binding.get("b")).status()).toEqual({ status: "queued" });
  fail = false;
  expect(await h.make().wakeDue(organization, uid, 2)).toBe(1);
  expect(await (await binding.get("b")).status()).toEqual({
    status: "complete",
    output: { ok: true },
  });
});

test("stale selection and failed open cannot accept or retain an execution claim", async () => {
  let current = false,
    openFailure = false;
  const h = harness(async () => ({ ok: true }), {
    current: async (request) => request.instanceId === "" || current,
    openError: () => openFailure,
  });
  const a = h.make();
  await a.target.execute(job, {});
  const binding = a.binding(organization, uid, () => {});
  await expect(binding.create({ id: "stale" })).rejects.toMatchObject(error("workflow_not_ready"));
  current = true;
  const instance = await binding.create({ id: "stale" });
  current = false;
  expect(await a.advance(organization, uid, "stale")).toBe(false);
  expect(await instance.status()).toEqual({ status: "queued" });
  expect(
    (await a.meterEvents(organization, uid, 960_000, 1_020_000, null, 256, () => {})).events,
  ).toEqual([]);
  current = true;
  openFailure = true;
  expect(await a.advance(organization, uid, "stale")).toBe(false);
  expect(await instance.status()).toEqual({ status: "queued" });
  expect(
    (await a.meterEvents(organization, uid, 960_000, 1_020_000, null, 256, () => {})).events,
  ).toEqual([]);
  openFailure = false;
  expect(await a.advance(organization, uid, "stale")).toBe(true);
  expect(await instance.status()).toEqual({ status: "complete", output: { ok: true } });
  expect(h.opens).toBe(1);
});

test("post-claim stale or thrown freshness checks release only their claim for a fresh retry", async () => {
  let freshnessChecks = 0,
    runs = 0;
  const h = harness(
    async () => {
      runs++;
      return { ok: true };
    },
    {
      current: async (request) => {
        if (request.instanceId !== "fresh-retry") return true;
        const check = ++freshnessChecks;
        if (check === 3) return false;
        if (check === 5) throw new Error("selection changed during check");
        return true;
      },
    },
  );
  const a = h.make();
  await a.target.execute(job, {});
  const binding = a.binding(organization, uid, () => {});
  const instance = await binding.create({ id: "fresh-retry" });

  // Check 2 validates the selection before claim; check 3 observes a cutover
  // after claim and must release it without opening or running the context.
  expect(await a.advance(organization, uid, "fresh-retry")).toBe(false);
  expect(await instance.status()).toEqual({ status: "queued" });
  expect(h.opens).toBe(0);
  expect(runs).toBe(0);
  expect("versionUid" in (await a.exportInstance(organization, uid, "fresh-retry", () => {}))).toBe(
    false,
  );

  // A thrown post-claim freshness check has the same fail-closed release path.
  expect(await a.advance(organization, uid, "fresh-retry")).toBe(false);
  expect(await instance.status()).toEqual({ status: "queued" });
  expect(h.opens).toBe(0);
  expect(runs).toBe(0);

  // A new selection can claim and execute once after both failed checks.
  expect(await a.advance(organization, uid, "fresh-retry")).toBe(true);
  expect(await instance.status()).toEqual({ status: "complete", output: { ok: true } });
  expect(h.selections.filter((request) => request.instanceId === "fresh-retry")).toHaveLength(4);
  expect(h.opens).toBe(1);
  expect(runs).toBe(1);
});

test("late selection failure leaves the new owner's completion intact", async () => {
  const checking = Promise.withResolvers<void>();
  const result = Promise.withResolvers<boolean>();
  let checks = 0,
    runs = 0,
    retired = 0;
  const h = harness(async () => ({ run: ++runs }), {
    async current(request) {
      if (request.instanceId === "handoff" && ++checks === 3) {
        checking.resolve();
        return result.promise;
      }
      return true;
    },
    async retireOwner() {
      retired++;
      return true;
    },
  });
  const a = h.make();
  await a.target.execute(job, {});
  const instance = await a.binding(organization, uid, () => {}).create({ id: "handoff" });
  const original = a.advance(organization, uid, "handoff");
  await checking.promise;
  try {
    const b = h.make();
    expect(await b.advance(organization, uid, "handoff")).toBe(true);
    expect(await instance.status()).toEqual({ status: "complete", output: { run: 1 } });
  } finally {
    result.resolve(false);
  }
  expect(await original).toBe(false);
  expect(await instance.status()).toEqual({ status: "complete", output: { run: 1 } });
  expect({ runs, retired, opens: h.opens }).toEqual({ runs: 1, retired: 1, opens: 1 });
});

test("workflow meter cannot finalize a page before a pending execution has committed its checkpoint", async () => {
  const blocked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let delayCommit = false;
  const h = harness(async (_event, step) => {
    return step.do("effect", () => {
      delayCommit = true;
      return { result: "once" };
    });
  });
  const transact = h.store.transact.bind(h.store);
  h.store.transact = async (owner, run) => {
    if (delayCommit) {
      delayCommit = false;
      blocked.resolve();
      await release.promise;
    }
    return transact(owner, run);
  };
  const a = h.make();
  await a.target.execute(job, {});
  const instance = await a.binding(organization, uid, () => {}).create({ id: "gated" });
  const drive = a.advance(organization, uid, instance.id);
  const page = () =>
    h.make().meterEvents(organization, uid, 1_000_000, 1_020_000, null, 256, () => {});
  const close = (cursor: string | null = null, limit = 256) =>
    h.make().closedMeterEvents(organization, uid, 1_000_000, 1_020_000, cursor, limit, () => {});
  try {
    await blocked.promise;
    h.setTime(1_020_000);
    expect((await page()).events.map((event) => event.kind)).toEqual(["start"]);
    await expect(close()).rejects.toThrow("unresolved execution");
  } finally {
    release.resolve();
    await drive;
  }
  const full = await close();
  expect(full.events.map((event) => event.kind)).toEqual(["start", "do"]);
  expect(await page()).toEqual(full);
  const first = await close(null, 1);
  expect(first.next).toBe(full.events[0]?.id ?? null);
  expect((await close(first.next, 2)).events).toEqual(full.events.slice(1));
  expect((await instance.status()).status).toBe("complete");
});

test("workflow closure checks ownership, readiness, time and authority without sealing on rejection", async () => {
  const h = harness(() => ({ result: "ok" }));
  const a = h.make();
  const close = (from = 1_000_000, to = 1_020_000, name = uid) =>
    a.closedMeterEvents(organization, name, from, to, null, 5, () => {});
  await expect(close()).rejects.toThrow("owner unavailable");
  await a.target.execute(job, {});
  await expect(close()).rejects.toThrow("still open");
  h.setTime(1_080_000);
  await expect(close(999_999)).rejects.toThrow("Invalid workflow meter interval");
  await expect(close(1_000_000, 1_020_001)).rejects.toThrow("Invalid workflow meter interval");
  await expect(
    a.closedMeterEvents("different", uid, 1_000_000, 1_020_000, null, 1, () => {}),
  ).rejects.toMatchObject(error("backend_unavailable"));
  await expect(
    a.closedMeterEvents(organization, uid, 1_000_000, 1_020_000, null, 1, () => {
      throw error("forbidden");
    }),
  ).rejects.toMatchObject(error("forbidden"));
  await expect(
    a.closedMeterEvents(organization, uid, 1_000_000, 1_020_000, null, 0, () => {}),
  ).rejects.toThrow("Invalid workflow meter range");
  h.setTime(1_000_001);
  const current = await a.binding(organization, uid, () => {}).create({ id: "valid" });
  expect(await a.advance(organization, uid, current.id)).toBe(true);
  h.setTime(1_020_000);
  const first = await close();
  expect(first.events.map((e) => e.kind)).toEqual(["start"]);
  await a.target.execute({ ...job, operationId: "retire", generation: 2, action: "delete" }, {});
  expect(await close()).toEqual(first);
  await a.target.execute(
    { ...job, resourceUid: "unborn", operationId: "tombstone", action: "delete" },
    {},
  );
  await expect(close(1_000_000, 1_020_000, "unborn")).rejects.toThrow("owner unavailable");
});

test("a stale workflow claim cannot insert events before a sealed cursor, even after restart", async () => {
  let effects = 0;
  const h = harness(async (_event, step) => {
    return step.do("visit", () => ({ count: ++effects }));
  });
  const a = h.make();
  await a.target.execute(job, {});
  const binding = a.binding(organization, uid, () => {});
  const original = await binding.create({ id: "past" });
  const late = await binding.create({ id: "late" });
  h.setTime(1_019_999);
  await a.advance(organization, uid, original.id);
  h.setTime(1_020_000);
  const frozen = () =>
    h.make().closedMeterEvents(organization, uid, 1_000_000, 1_020_000, null, 1, () => {});
  const first = await frozen();
  expect(first.events.map((e) => e.kind)).toEqual(["start"]);
  h.setTime(1_000_002);
  expect(await h.make().advance(organization, uid, late.id)).toBe(false);
  expect(effects).toBe(1);
  h.setTime(1_020_000);
  expect(await h.make().advance(organization, uid, late.id)).toBe(true);
  expect(effects).toBe(2);
  expect(await frozen()).toEqual(first);
  const rest = await h
    .make()
    .closedMeterEvents(organization, uid, 1_000_000, 1_020_000, first.next, 256, () => {});
  expect(rest.events.map((e) => e.kind)).toEqual(["do"]);
  h.setTime(1_080_000);
  const future = await h
    .make()
    .closedMeterEvents(organization, uid, 1_020_000, 1_080_000, null, 256, () => {});
  expect(future.events.map((e) => [e.kind, e.occurredAt])).toEqual([
    ["start", 1_020_000],
    ["do", 1_020_000],
  ]);
});

test("an execution with unproved retirement prevents closure until the matching owner is fenced", async () => {
  let fenced = false;
  const h = harness(() => ({}), { retire: async () => false, retireOwner: async () => fenced });
  const a = h.make();
  await a.target.execute(job, {});
  const instance = await a.binding(organization, uid, () => {}).create({ id: "stopped" });
  expect(await a.advance(organization, uid, instance.id)).toBe(false);
  h.setTime(1_020_000);
  const read = () =>
    h.make().closedMeterEvents(organization, uid, 1_000_000, 1_020_000, null, 32, () => {});
  await expect(read()).rejects.toThrow("unresolved execution");
  await expect(
    h
      .make()
      .binding(organization, uid, () => {})
      .get(instance.id)
      .then((i) => i.terminate()),
  ).rejects.toMatchObject(error("backend_unavailable"));
  await expect(read()).rejects.toThrow("unresolved execution");
  fenced = true;
  await (
    await h
      .make()
      .binding(organization, uid, () => {})
      .get(instance.id)
  ).terminate();
  expect((await read()).events.map((e) => e.kind)).toEqual(["start"]);
});

test("a later execution cannot keep a previous UTC minute open", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const h = harness(async () => {
    entered.resolve();
    await release.promise;
    return { done: true };
  });
  const a = h.make();
  await a.target.execute(job, {});
  const instance = await a.binding(organization, uid, () => {}).create({ id: "later" });
  h.setTime(1_020_000);
  const run = a.advance(organization, uid, instance.id);
  try {
    await entered.promise;
    h.setTime(1_080_000);
    expect(
      (await h.make().closedMeterEvents(organization, uid, 1_000_000, 1_020_000, null, 8, () => {}))
        .events,
    ).toEqual([]);
    await expect(
      h.make().closedMeterEvents(organization, uid, 1_020_000, 1_080_000, null, 8, () => {}),
    ).rejects.toThrow("unresolved execution");
  } finally {
    release.resolve();
    await run;
  }
  expect(
    (await h.make().closedMeterEvents(organization, uid, 1_020_000, 1_080_000, null, 8, () => {}))
      .events,
  ).toHaveLength(1);
});
