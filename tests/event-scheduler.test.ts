import { expect, test } from "bun:test";
import type { Evidence, Job, Target } from "../src/core/model.ts";
import { createEventScheduler, type EventSchedulerHandlers } from "../src/edge/event-scheduler.ts";
import { AT_LEAST_ONCE_QUEUE_FORM, QUEUE_CONSUMER_FORM } from "../src/edge/queue-forms.ts";
import { DURABLE_WORKFLOW_FORM } from "../src/edge/workflow-forms.ts";
import { WORKER_CRON_TRIGGER_FORM } from "../src/edge/cron-runtime.ts";
import { get, scan, type Store, type Transaction } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const organization = "scheduler-tests";
const observed = { observed: {}, output: {}, observedAt: "2026-12-12T00:00:00.000Z" };
const success: Evidence = { status: "succeeded", observation: observed };
function job(form: string, uid: string, action: Job["action"], generation: number): Job {
  return {
    organization,
    form,
    resourceUid: uid,
    operationId: `${uid}-${action}-${generation}`,
    action,
    generation,
    spec: {},
  };
}
function target(overrides: Partial<Target> = {}): Target {
  return {
    execute: async () => success,
    reconcile: async () => success,
    observe: async () => observed,
    ...overrides,
  };
}
function setup(store: Store = memoryStore()) {
  let clock = 600_000;
  const calls: { kind: string; value: string | number }[] = [];
  const failures = new Set<string>();
  const handlers: EventSchedulerHandlers = {
    queue: async (uid) => {
      calls.push({ kind: "queue", value: uid });
      if (failures.has(`queue:${uid}`)) throw new Error("queue unavailable");
    },
    consumer: async (uid) => {
      calls.push({ kind: "consumer", value: uid });
      if (failures.has(`consumer:${uid}`)) throw new Error("consumer unavailable");
    },
    workflow: async (uid) => {
      calls.push({ kind: "workflow", value: uid });
      if (failures.has(`workflow:${uid}`)) throw new Error("workflow unavailable");
    },
    cron: async (minute) => {
      calls.push({ kind: "cron", value: minute });
      if (failures.has(`cron:${minute}`)) throw new Error("cron unavailable");
    },
  };
  const open = () => createEventScheduler({ organization, store, handlers, now: () => clock });
  return {
    store,
    calls,
    failures,
    open,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

test("successful operations register exact Forms; GET is passive and DELETE tombstone fences stale replay", async () => {
  const s = setup(),
    scheduler = s.open();
  const read = target();
  const wrapped = scheduler.wrap(read);
  const q = job(AT_LEAST_ONCE_QUEUE_FORM, "q", "create", 1);
  expect(await wrapped.execute(q, {})).toEqual(success);
  // A different operation with the same generation cannot tombstone q.
  expect(await wrapped.execute(job(AT_LEAST_ONCE_QUEUE_FORM, "q", "delete", 1), {})).toEqual(
    success,
  );
  expect(
    await s.store.transact(organization, () =>
      get<{ active: boolean }>("edge-event-scheduler-v1:registry", "q"),
    ),
  ).toMatchObject({ active: true });
  expect(await wrapped.observe(organization, { uid: "q" } as never)).toEqual(observed);
  expect(s.calls).toEqual([]);
  const deletion = job(AT_LEAST_ONCE_QUEUE_FORM, "q", "delete", 3);
  expect(await wrapped.execute(deletion, {})).toEqual(success);
  expect(await wrapped.reconcile(q)).toEqual(success); // delayed old receipt
  expect(await wrapped.execute(job(AT_LEAST_ONCE_QUEUE_FORM, "q", "update", 2), {})).toEqual(
    success,
  );
  const registry = await s.store.transact(organization, () =>
    get("edge-event-scheduler-v1:registry", "q"),
  );
  expect(registry).toEqual({
    generation: 3,
    kind: "queue",
    active: false,
    operationId: deletion.operationId,
  });
  expect(
    await s.store.transact(organization, () => scan("edge-event-scheduler-v1:active", "", null, 1)),
  ).toEqual([]);
  expect(await scheduler.tick({ limit: 2 })).toMatchObject({
    cronAdvanced: 1,
    resourceAttempted: 0,
  });
  expect(s.calls).toEqual([{ kind: "cron", value: 600_000 }]);
});

test("successful Cron registration seeds the cursor before first tick and downtime is replayed after restart", async () => {
  const s = setup(),
    scheduler = s.open(),
    wrapped = scheduler.wrap(target());
  expect(await wrapped.execute(job(WORKER_CRON_TRIGGER_FORM, "trigger", "create", 1), {})).toEqual(
    success,
  );
  expect(
    await s.store.transact(organization, () =>
      get<{ lastMinute: number }>("edge-event-scheduler-v1:clock", "state"),
    ),
  ).toMatchObject({ lastMinute: 600_000 });
  s.advance(3 * 60_000);
  expect(await s.open().tick({ limit: 2 })).toMatchObject({ cronAttempted: 2, cronAdvanced: 2 });
  expect(await s.open().tick({ limit: 2 })).toMatchObject({ cronAttempted: 1, cronAdvanced: 1 });
  expect(s.calls).toEqual([
    { kind: "cron", value: 660_000 },
    { kind: "cron", value: 720_000 },
    { kind: "cron", value: 780_000 },
  ]);
});

test("lost Cron target reply retains its original minute through delayed reconciliation", async () => {
  const s = setup();
  let available = false;
  const cronTarget = target({
    execute: async () => {
      throw new Error("reply lost after target commit");
    },
    reconcile: async () => (available ? success : { status: "unknown" }),
  });
  const registration = job(WORKER_CRON_TRIGGER_FORM, "late-trigger", "create", 1);
  expect(await s.open().wrap(cronTarget).execute(registration, {})).toEqual({ status: "unknown" });
  s.advance(3 * 60_000);
  available = true;
  expect(await s.open().wrap(cronTarget).reconcile(registration)).toEqual(success);
  expect(await s.open().tick({ limit: 4 })).toMatchObject({ cronAttempted: 3, cronAdvanced: 3 });
  expect(s.calls.map((c) => c.value)).toEqual([660_000, 720_000, 780_000]);
  s.advance(60_000);
  expect(await s.open().wrap(cronTarget).reconcile(registration)).toEqual(success);
  expect(await s.open().tick({ limit: 4 })).toMatchObject({ cronAttempted: 1, cronAdvanced: 1 });
  expect(s.calls.at(-1)).toEqual({ kind: "cron", value: 840_000 });
});

test("target lost ACK is reconciled before registration and index lost ACK remains pending for repair", async () => {
  const s = setup();
  let executions = 0;
  const lost = target({
    execute: async () => {
      executions++;
      throw new Error("lost target reply");
    },
  });
  const wrapped = s.open().wrap(lost);
  expect(await wrapped.execute(job(QUEUE_CONSUMER_FORM, "c", "create", 1), {})).toEqual(success);
  expect(executions).toBe(1);
  expect(
    await s.store.transact(organization, () =>
      get<{ generation: number; kind: string }>("edge-event-scheduler-v1:active", "c"),
    ),
  ).toEqual({ generation: 1, kind: "consumer" });

  const base = memoryStore();
  let drop = true;
  const unreliable: Store = {
    async transact<T>(owner: string, make: () => Transaction<T>): Promise<T> {
      let indexed = false;
      const value = await base.transact(owner, function* () {
        const tx = make();
        let step = tx.next();
        while (!step.done) {
          if (step.value.op === "put" && step.value.bucket === "edge-event-scheduler-v1:registry")
            indexed = true;
          step = tx.next(yield step.value);
        }
        return step.value;
      });
      if (indexed && drop) {
        drop = false;
        throw new Error("lost index ACK");
      }
      return value;
    },
  };
  const other = setup(unreliable).open().wrap(target());
  const w = job(DURABLE_WORKFLOW_FORM, "workflow", "create", 1);
  expect(await other.execute(w, {})).toEqual({ status: "unknown" });
  expect(await other.reconcile(w)).toEqual(success);
  expect(
    await base.transact(organization, () =>
      get<{ generation: number; kind: string }>("edge-event-scheduler-v1:active", "workflow"),
    ),
  ).toEqual({ generation: 1, kind: "workflow" });
});

test("cron cursor survives restart and replays every missed minute in bounded batches", async () => {
  const s = setup();
  expect(await s.open().tick({ limit: 2 })).toMatchObject({ cronAttempted: 1, cronAdvanced: 1 });
  s.advance(5 * 60_000);
  expect(await s.open().tick({ limit: 2 })).toMatchObject({ cronAttempted: 2, cronAdvanced: 2 });
  expect(await s.open().tick({ limit: 2 })).toMatchObject({ cronAttempted: 2, cronAdvanced: 2 });
  expect(await s.open().tick({ limit: 2 })).toMatchObject({ cronAttempted: 1, cronAdvanced: 1 });
  expect(s.calls.filter((c) => c.kind === "cron").map((c) => c.value)).toEqual([
    600_000, 660_000, 720_000, 780_000, 840_000, 900_000,
  ]);
});

test("resource failures are isolated, cursor is fair, and cron failure does not skip a minute", async () => {
  const s = setup(),
    scheduler = s.open(),
    wrapped = scheduler.wrap(target());
  await wrapped.execute(job(AT_LEAST_ONCE_QUEUE_FORM, "a", "create", 1), {});
  await wrapped.execute(job(QUEUE_CONSUMER_FORM, "b", "create", 1), {});
  await wrapped.execute(job(DURABLE_WORKFLOW_FORM, "c", "create", 1), {});
  s.failures.add("queue:a");
  s.failures.add("cron:600000");
  expect(await scheduler.tick({ limit: 4 })).toMatchObject({
    cronAttempted: 1,
    cronAdvanced: 0,
    resourceAttempted: 2,
    resourceSucceeded: 1,
    failed: 2,
  });
  expect(s.calls).toEqual([
    { kind: "cron", value: 600_000 },
    { kind: "queue", value: "a" },
    { kind: "consumer", value: "b" },
  ]);
  s.failures.delete("cron:600000");
  expect(await s.open().tick({ limit: 2 })).toMatchObject({
    cronAttempted: 1,
    cronAdvanced: 1,
    resourceAttempted: 1,
    resourceSucceeded: 1,
  });
  expect(s.calls.at(-1)).toEqual({ kind: "workflow", value: "c" });
});

test("limit one alternates cron backlog and active resources without starving either", async () => {
  const s = setup(),
    scheduler = s.open(),
    wrapped = scheduler.wrap(target());
  await wrapped.execute(job(AT_LEAST_ONCE_QUEUE_FORM, "queue", "create", 1), {});
  for (let i = 0; i < 4; i++) await scheduler.tick({ limit: 1 });
  expect(s.calls.map((c) => c.kind)).toEqual(["cron", "queue", "queue", "queue"]);
  s.advance(3 * 60_000);
  for (let i = 0; i < 4; i++) await scheduler.tick({ limit: 1 });
  expect(s.calls.slice(-4).map((c) => c.kind)).toEqual(["cron", "queue", "cron", "queue"]);
  expect(s.calls.filter((c) => c.kind === "cron").map((c) => c.value)).toEqual([
    600_000, 660_000, 720_000,
  ]);
  await expect(scheduler.tick({ limit: 0 })).rejects.toBeInstanceOf(TypeError);
  await expect(scheduler.tick({ limit: 257 })).rejects.toBeInstanceOf(TypeError);
});

test("a delayed registration can rewind the clock while a later cron handler is running", async () => {
  const s = setup();
  let available = false;
  const registration = job(WORKER_CRON_TRIGGER_FORM, "late-trigger", "create", 1);
  const wrapped = s.open().wrap(
    target({
      execute: async () => ({ status: "unknown" }),
      reconcile: async () => (available ? success : { status: "unknown" }),
    }),
  );
  expect(await wrapped.execute(registration, {})).toEqual({ status: "unknown" });
  await s.open().tick({ limit: 1 });
  s.advance(120_000);
  expect((await s.open().tick({ limit: 2 })).cronAdvanced).toBe(2);
  s.calls.length = 0;

  // The operation from 600,000 becomes visible during the 780,000 callback.
  // Completing that callback must leave the new 660,000 wake due.
  const noop = async () => {};
  const driver = createEventScheduler({
    store: s.store,
    organization,
    now: () => 780_000,
    handlers: {
      queue: noop,
      consumer: noop,
      workflow: noop,
      cron: async (minute) => {
        expect(minute).toBe(780_000);
        available = true;
        expect(await wrapped.reconcile(registration)).toEqual(success);
      },
    },
  });
  const interrupted = await driver.tick({ limit: 1 });
  s.advance(60_000);
  await s.open().tick({ limit: 3 });
  expect(s.calls.map((call) => call.value)).toEqual([660_000, 720_000, 780_000]);
  expect(interrupted).toMatchObject({ cronAttempted: 1, cronAdvanced: 0, failed: 0 });
  expect((await s.open().tick({ limit: 3 })).cronAttempted).toBe(0);
});
