import { expect, test } from "bun:test";
import type { Job, Operation, Resource } from "../src/core/model.ts";
import {
  type CronTargetOptions,
  createCronTarget,
  processCronTick,
  WORKER_CRON_TRIGGER_FORM,
  workerCronTriggerForm,
} from "../src/edge/cron-runtime.ts";
import {
  get,
  put,
  type Row,
  type Store,
  scan,
  type Transaction,
} from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const at = Date.UTC(2026, 11, 12, 12, 0);
const createJob: Job = {
  organization: "org",
  operationId: "create-cron",
  resourceUid: "cron-1",
  generation: 1,
  form: WORKER_CRON_TRIGGER_FORM,
  action: "create",
  spec: { worker: { resourceUid: "worker-1" }, cron: "0 12 * * *" },
};

function fixture(overrides: Partial<CronTargetOptions> = {}) {
  const store = memoryStore();
  const invocations: { scheduledTime: number; cron: string }[] = [];
  const options: CronTargetOptions = {
    store,
    organization: "org",
    now: () => at - 1_000,
    select: async () => ({
      isCurrent: async () => true,
      invoke: async (event) => {
        invocations.push(event);
      },
    }),
    retire: async () => true,
    ...overrides,
  };
  return { options, invocations, target: createCronTarget(options) };
}

test("create is durable and idempotent; repeated and delayed ticks invoke each match once", async () => {
  const { options, target, invocations } = fixture();
  const first = await target.execute(createJob, {});
  expect(first.status).toBe("succeeded");
  expect(
    (first as { status: "succeeded"; observation: { observed: Record<string, unknown> } })
      .observation.observed,
  ).toMatchObject({
    cron: "0 12 * * *",
    timezone: "UTC",
    scheduleReady: true,
    nextMatchAt: "2026-12-12T12:00:00Z",
  });
  expect(await target.execute(createJob, {})).toEqual(first);
  expect(await processCronTick(options, at)).toEqual({ recorded: 1, invoked: 1, failed: 0 });
  const terminal = await options.store.transact("org", () =>
    get("worker-cron-due", `cron-1/${String(at).padStart(16, "0")}/30203132202a202a202a`),
  );
  expect(terminal).toBeNull();
  expect(await processCronTick(options, at)).toEqual({ recorded: 0, invoked: 0, failed: 0 });
  expect(invocations).toEqual([{ scheduledTime: at, cron: "0 12 * * *" }]);
});

test("handler failure is terminal for that minute and cannot become an implicit retry", async () => {
  let attempts = 0;
  const { options } = fixture({
    select: async () => ({
      isCurrent: async () => true,
      invoke: async () => {
        attempts += 1;
        throw new Error("synthetic handler failure");
      },
    }),
  });
  const target = createCronTarget(options);
  await target.execute(createJob, {});
  expect(await processCronTick(options, at)).toEqual({ recorded: 1, invoked: 0, failed: 1 });
  expect(await processCronTick(options, at)).toEqual({ recorded: 0, invoked: 0, failed: 0 });
  expect(attempts).toBe(1);
});

test("not_invoked keeps the exact cron due pending for a later tick and completes once reopened", async () => {
  const store = memoryStore();
  const attempts: { scheduledTime: number; cron: string }[] = [];
  const events: { scheduledTime: number; cron: string }[] = [];
  let failures = 0;
  const options: CronTargetOptions = {
    store,
    organization: "org",
    now: () => at - 1_000,
    select: async () => ({
      isCurrent: async () => true,
      invoke: async (event) => {
        attempts.push(event);
        if (attempts.length === 1) return "not_invoked";
        events.push(event);
      },
    }),
    onFailure: () => {
      failures += 1;
    },
    retire: async () => true,
  };
  await createCronTarget(options).execute(createJob, {});

  expect(await processCronTick(options, at)).toEqual({ recorded: 1, invoked: 0, failed: 0 });
  expect(attempts).toEqual([{ scheduledTime: at, cron: "0 12 * * *" }]);
  expect(events).toEqual([]);
  expect(failures).toBe(0);

  const pending = await store.transact("org", () => scan("worker-cron-due", "cron-1/", null, 2));
  expect(pending).toHaveLength(1);
  expect(pending[0]?.value).toMatchObject({
    uid: "cron-1",
    scheduledTime: at,
    cron: "0 12 * * *",
    status: "pending",
  });

  expect(await processCronTick(options, at + 60_000)).toEqual({
    recorded: 0,
    invoked: 1,
    failed: 0,
  });
  expect(attempts).toEqual([
    { scheduledTime: at, cron: "0 12 * * *" },
    { scheduledTime: at, cron: "0 12 * * *" },
  ]);
  expect(events).toEqual([{ scheduledTime: at, cron: "0 12 * * *" }]);
  expect(failures).toBe(0);
  expect(await processCronTick(options, at + 120_000)).toEqual({
    recorded: 0,
    invoked: 0,
    failed: 0,
  });
  expect(events).toHaveLength(1);
});

test("DELETE after not_invoked prevents the deferred cron due from starting later", async () => {
  let selections = 0;
  let invocations = 0;
  const { options, target } = fixture({
    select: async () => {
      selections += 1;
      return {
        isCurrent: async () => true,
        invoke: async () => {
          invocations += 1;
          return "not_invoked";
        },
      };
    },
  });
  await target.execute(createJob, {});
  expect(await processCronTick(options, at)).toEqual({ recorded: 1, invoked: 0, failed: 0 });
  expect(selections).toBe(1);
  const deleted = await target.execute(
    {
      ...createJob,
      operationId: "delete-deferred-cron",
      generation: 2,
      action: "delete",
      spec: {},
    },
    {},
  );
  expect(deleted.status).toBe("succeeded");
  expect(await processCronTick(options, at + 60_000)).toEqual({
    recorded: 0,
    invoked: 0,
    failed: 0,
  });
  expect(selections).toBe(1);
  expect(invocations).toBe(1);
});

test("UPDATE retains already recorded old cron work and applies only future new cron matches", async () => {
  const { options, target, invocations } = fixture();
  await target.execute(createJob, {});
  expect(await processCronTick(options, at)).toEqual({ recorded: 1, invoked: 1, failed: 0 });
  const updated: Job = {
    ...createJob,
    operationId: "update-cron",
    generation: 2,
    action: "update",
    spec: { worker: { resourceUid: "worker-1" }, cron: "0 12 * * 0" },
  };
  await target.execute(updated, {});
  expect(await processCronTick(options, at)).toEqual({ recorded: 0, invoked: 0, failed: 0 });
  const sundayNoon = at + 24 * 60 * 60_000;
  expect(await processCronTick(options, sundayNoon)).toEqual({
    recorded: 1,
    invoked: 1,
    failed: 0,
  });
  expect(invocations).toEqual([
    { scheduledTime: at, cron: "0 12 * * *" },
    { scheduledTime: sundayNoon, cron: "0 12 * * 0" },
  ]);
});

test("selection is rechecked immediately before invocation and a later tick can deliver the receipt", async () => {
  let current = false;
  let attempts = 0;
  const { options } = fixture({
    select: async () => ({
      isCurrent: async () => current,
      invoke: async () => {
        attempts += 1;
      },
    }),
  });
  const target = createCronTarget(options);
  await target.execute(createJob, {});
  expect(await processCronTick(options, at)).toEqual({ recorded: 1, invoked: 0, failed: 0 });
  current = true;
  expect(await processCronTick(options, at + 60_000)).toEqual({
    recorded: 0,
    invoked: 1,
    failed: 0,
  });
  expect(attempts).toBe(1);
});

test("a restart recovers a persisted running receipt only after the old attempt is retired", async () => {
  let retirements = 0;
  const { options, target, invocations } = fixture({
    now: () => at + 60_000,
    retire: async () => {
      retirements += 1;
      return true;
    },
  });
  await target.execute(createJob, {});
  const key = `cron-1/${String(at).padStart(16, "0")}/30203132202a202a202a`;
  await options.store.transact("org", function* () {
    yield* put("worker-cron-due", key, {
      uid: "cron-1",
      workerUid: "worker-1",
      cron: "0 12 * * *",
      scheduledTime: at,
      status: "running",
      runId: "cron-1:crashed-at-start",
      leaseUntil: at,
      attempt: 1,
    });
    yield* put("worker-cron-running", key, true);
  });
  expect(await processCronTick(options, at + 60_000)).toEqual({
    recorded: 0,
    invoked: 0,
    failed: 0,
  });
  expect(retirements).toBe(1);
  expect(invocations).toEqual([]);
  expect(await processCronTick(options, at + 120_000)).toEqual({
    recorded: 0,
    invoked: 1,
    failed: 0,
  });
  expect(invocations).toEqual([{ scheduledTime: at, cron: "0 12 * * *" }]);
});

test("DELETE aborts the active handler and waits for confirmed retirement", async () => {
  let interrupted = false;
  let activeStopped!: () => void;
  const stopped = new Promise<void>((resolve) => (activeStopped = resolve));
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  const { options, target } = fixture({
    select: async () => ({
      isCurrent: async () => true,
      invoke: async (_event, signal) => {
        markStarted();
        return new Promise<void>((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              interrupted = true;
              activeStopped();
              resolve();
            },
            { once: true },
          );
        });
      },
    }),
    retire: async () => {
      await stopped;
      return true;
    },
  });
  await target.execute(createJob, {});
  const tick = processCronTick(options, at);
  await started;
  const deleted = await target.execute(
    { ...createJob, operationId: "delete-cron", generation: 2, action: "delete", spec: {} },
    {},
  );
  expect(deleted.status).toBe("succeeded");
  expect(interrupted).toBe(true);
  await tick;
  const observed = await target.observe("org", {
    uid: "cron-1",
    form: WORKER_CRON_TRIGGER_FORM,
  } as never);
  expect(observed.observed).toEqual({ timezone: "UTC", scheduleReady: false });
});

test("DELETE stays pending when execution retirement cannot be proven", async () => {
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  let finish!: () => void;
  const neverUntilFinished = new Promise<void>((resolve) => (finish = resolve));
  const { options, target } = fixture({
    select: async () => ({
      isCurrent: async () => true,
      invoke: async () => {
        markStarted();
        await neverUntilFinished;
      },
    }),
    retire: async () => false,
  });
  await target.execute(createJob, {});
  const tick = processCronTick(options, at);
  await started;
  const deleting: Job = {
    ...createJob,
    operationId: "delete-pending",
    generation: 2,
    action: "delete",
    spec: {},
  };
  expect((await target.execute(deleting, {})).status).toBe("unknown");
  expect((await target.reconcile(deleting)).status).toBe("unknown");
  finish();
  await tick;
  expect((await target.reconcile(deleting)).status).toBe("succeeded");
});

test("a DELETE committed after selection but before claim cancels the stale pending receipt", async () => {
  let target!: ReturnType<typeof createCronTarget>;
  let deleteResult: unknown;
  let invocations = 0;
  const options: CronTargetOptions = {
    store: memoryStore(),
    organization: "org",
    now: () => at - 1_000,
    select: async () => ({
      isCurrent: async () => {
        deleteResult = await target.execute(
          {
            ...createJob,
            operationId: "delete-before-claim",
            generation: 2,
            action: "delete",
            spec: {},
          },
          {},
        );
        return true;
      },
      invoke: async () => {
        invocations += 1;
      },
    }),
    retire: async () => true,
  };
  target = createCronTarget(options);
  await target.execute(createJob, {});
  expect(await processCronTick(options, at)).toEqual({ recorded: 1, invoked: 0, failed: 0 });
  expect((deleteResult as { status: string }).status).toBe("succeeded");
  expect(invocations).toBe(0);
});

test("a schedule replacement after a recorded match preserves the old cron delivery", async () => {
  let target!: ReturnType<typeof createCronTarget>;
  let updated = false;
  const events: { scheduledTime: number; cron: string }[] = [];
  const options: CronTargetOptions = {
    store: memoryStore(),
    organization: "org",
    now: () => at - 1_000,
    select: async () => ({
      isCurrent: async () => {
        if (!updated) {
          updated = true;
          await target.execute(
            {
              ...createJob,
              operationId: "replace-after-record",
              generation: 2,
              action: "update",
              spec: { worker: { resourceUid: "worker-1" }, cron: "0 12 * * 0" },
            },
            {},
          );
        }
        return true;
      },
      invoke: async (event) => {
        events.push(event);
      },
    }),
    retire: async () => true,
  };
  target = createCronTarget(options);
  await target.execute(createJob, {});
  expect(await processCronTick(options, at)).toEqual({ recorded: 1, invoked: 1, failed: 0 });
  expect(events).toEqual([{ scheduledTime: at, cron: "0 12 * * *" }]);
});

test("a bounded batch advances fairly across unavailable selectors with one cursor write per batch", async () => {
  const base = memoryStore();
  let cursorWrites = 0;
  const store: Store = {
    transact<T>(organization: string, run: () => Transaction<T>): Promise<T> {
      return base.transact(organization, function* () {
        const tx = run();
        let input: Row[] = [];
        while (true) {
          const step = tx.next(input);
          if (step.done) return step.value;
          if (step.value.op === "put" && step.value.bucket === "worker-cron-cursor")
            cursorWrites += 1;
          input = yield step.value;
        }
      });
    },
  };
  await store.transact("org", function* () {
    for (let index = 0; index < 300; index += 1) {
      const uid = `batch-${String(index).padStart(3, "0")}`;
      yield* put("worker-cron-schedule", uid, {
        uid,
        workerUid: uid,
        cron: "* * * * *",
        generation: 1,
        effectiveAfter: at - 1_000,
        deleting: false,
      });
    }
  });
  let selections = 0;
  const options: CronTargetOptions = {
    store,
    organization: "org",
    select: async () => {
      selections += 1;
      return null;
    },
    retire: async () => false,
    now: () => at,
  };
  expect(await processCronTick(options, at)).toEqual({ recorded: 300, invoked: 0, failed: 0 });
  expect(selections).toBe(128);
  expect(cursorWrites).toBe(1);
  expect(await processCronTick(options, at)).toEqual({ recorded: 0, invoked: 0, failed: 0 });
  expect(selections).toBe(256);
  expect(cursorWrites).toBe(2);
  expect(await processCronTick(options, at)).toEqual({ recorded: 0, invoked: 0, failed: 0 });
  expect(selections).toBe(300);
  expect(cursorWrites).toBe(3);
});

test("runtime rejects over-cap schedule state before a partial tick write", async () => {
  const store = memoryStore();
  await store.transact("org", function* () {
    for (let index = 0; index <= 4096; index += 1) {
      const uid = `overflow-${String(index).padStart(4, "0")}`;
      yield* put("worker-cron-schedule", uid, {
        uid,
        workerUid: uid,
        cron: "* * * * *",
        generation: 1,
        effectiveAfter: at - 1_000,
        deleting: false,
      });
    }
  });
  const options: CronTargetOptions = {
    store,
    organization: "org",
    select: async () => null,
    retire: async () => false,
    now: () => at,
  };
  await expect(processCronTick(options, at)).rejects.toThrow("capacity invariant exceeded");
  const due = await store.transact("org", function* () {
    return yield* scan("worker-cron-due", "", null, 1);
  });
  expect(due).toEqual([]);
});

const cronSpec = (cron: string) => ({ worker: { resourceUid: "worker-slot" }, cron });
function slotResource(uid: string, cron: string, confirmed: string | null = null): Resource {
  return {
    uid,
    form: WORKER_CRON_TRIGGER_FORM,
    name: uid,
    clientReference: null,
    generation: 1,
    confirmed: confirmed ? { generation: 1, spec: cronSpec(confirmed) } : null,
    observedAt: null,
    phase: confirmed ? "idle" : "pending",
    spec: cronSpec(cron),
    observed: {},
    output: {},
    lastOperation: `op-${uid}`,
    lastError: null,
    createdAt: new Date(at).toISOString(),
  };
}
function slotOperation(
  resource: Resource,
  action: Operation["action"],
  status: Operation["status"],
  effect: Operation["effect"],
): Operation {
  return {
    id: resource.lastOperation,
    resourceUid: resource.uid,
    action,
    generation: resource.generation,
    status,
    reconciling: false,
    effect,
    createdAt: new Date(at).toISOString(),
    updatedAt: new Date(at).toISOString(),
  };
}
async function slotAdmit(
  store: ReturnType<typeof memoryStore>,
  resource: Resource,
  action: Operation["action"],
) {
  const admit = workerCronTriggerForm.admit;
  if (!admit) throw new Error("Missing cron admission hook");
  return store.transact("org", function* () {
    yield* admit(resource, action);
  });
}
async function slotFinish(
  store: ReturnType<typeof memoryStore>,
  resource: Resource,
  op: Operation,
) {
  const finish = workerCronTriggerForm.finish;
  if (!finish) throw new Error("Missing cron finish hook");
  return store.transact("org", function* () {
    yield* finish(resource, op);
  });
}

test("accepted CREATE holds its slot until success or proven effect-none failure", async () => {
  const store = memoryStore();
  const pending = slotResource("slot-a", "0 8 * * *");
  await slotAdmit(store, pending, "create");
  await expect(slotAdmit(store, slotResource("slot-b", "0 8 * * *"), "create")).rejects.toThrow();
  pending.phase = "error";
  await slotFinish(store, pending, slotOperation(pending, "create", "failed", "none"));
  await expect(
    slotAdmit(store, slotResource("slot-b", "0 8 * * *"), "create"),
  ).resolves.toBeUndefined();
});

test("failed partial CREATE retains the uniqueness reservation", async () => {
  const store = memoryStore();
  const partial = slotResource("partial-a", "15 8 * * *");
  await slotAdmit(store, partial, "create");
  await slotFinish(store, partial, slotOperation(partial, "create", "failed", "partial"));
  await expect(
    slotAdmit(store, slotResource("partial-b", "15 8 * * *"), "create"),
  ).rejects.toThrow();
});

test("UPDATE reserves both slots while pending, releases the old on success, and releases an effect-none candidate", async () => {
  const store = memoryStore();
  const update = slotResource("update-a", "0 8 * * *", "0 8 * * *");
  await slotAdmit(store, update, "create");
  update.spec = cronSpec("0 9 * * *");
  update.generation = 2;
  update.lastOperation = "op-update-a-2";
  await slotAdmit(store, update, "update");
  await expect(
    slotAdmit(store, slotResource("old-blocked", "0 8 * * *"), "create"),
  ).rejects.toThrow();
  await expect(
    slotAdmit(store, slotResource("new-blocked", "0 9 * * *"), "create"),
  ).rejects.toThrow();
  update.confirmed = { generation: 2, spec: cronSpec("0 9 * * *") };
  update.phase = "idle";
  await slotFinish(store, update, slotOperation(update, "update", "succeeded", "complete"));
  await expect(
    slotAdmit(store, slotResource("old-released", "0 8 * * *"), "create"),
  ).resolves.toBeUndefined();
  await expect(
    slotAdmit(store, slotResource("new-still-held", "0 9 * * *"), "create"),
  ).rejects.toThrow();

  const rollback = slotResource("update-b", "0 11 * * *", "0 11 * * *");
  await slotAdmit(store, rollback, "create");
  rollback.spec = cronSpec("0 10 * * *");
  rollback.generation = 2;
  rollback.lastOperation = "op-update-b-2";
  await slotAdmit(store, rollback, "update");
  rollback.phase = "error";
  await slotFinish(store, rollback, slotOperation(rollback, "update", "failed", "none"));
  await expect(
    slotAdmit(store, slotResource("new-available", "0 10 * * *"), "create"),
  ).resolves.toBeUndefined();
  await expect(
    slotAdmit(store, slotResource("old-still-held", "0 11 * * *"), "create"),
  ).rejects.toThrow();
});

test("DELETE retains its slot while pending and releases it only after success", async () => {
  const store = memoryStore();
  const deleting = slotResource("delete-a", "30 7 * * *", "30 7 * * *");
  await slotAdmit(store, deleting, "create");
  await slotAdmit(store, deleting, "delete");
  await expect(
    slotAdmit(store, slotResource("delete-pending", "30 7 * * *"), "create"),
  ).rejects.toThrow();
  await slotFinish(store, deleting, slotOperation(deleting, "delete", "succeeded", "complete"));
  await expect(
    slotAdmit(store, slotResource("delete-released", "30 7 * * *"), "create"),
  ).resolves.toBeUndefined();
});

test("CREATE admission proves room below the runtime's 4,096 schedule limit", async () => {
  const store = memoryStore();
  await store.transact("org", function* () {
    for (let index = 0; index < 4096; index += 1)
      yield* put(
        "worker-cron-admitted-resource",
        `reserved-${String(index).padStart(4, "0")}`,
        true,
      );
  });
  await expect(slotAdmit(store, slotResource("over-cap", "0 6 * * *"), "create")).rejects.toThrow();
  const resources = await store.transact("org", function* () {
    return yield* scan("worker-cron-admitted-resource", "", null, 256);
  });
  expect(resources).toHaveLength(256);
});

test("fence persists an effect-none failure receipt so late execute replay has no side effect", async () => {
  const { options, target, invocations } = fixture();
  const lostCreate: Job = {
    ...createJob,
    operationId: "lost-create-op",
    resourceUid: "cron-fenced",
    generation: 1,
  };
  if (!target.fence) throw new Error("cron target must implement fence");
  const fenced = await target.fence(lostCreate);
  expect(fenced).toEqual({
    status: "failed",
    fenced: true,
    effect: "none",
    code: "backend_unavailable",
  });
  // Late execute with the same operationId must observe the exact fenced receipt and never create the schedule.
  expect(await target.execute(lostCreate, {})).toEqual(fenced);
  expect(await target.reconcile(lostCreate)).toEqual(fenced);
  expect(
    await options.store.transact("org", () => get("worker-cron-schedule", "cron-fenced")),
  ).toBeNull();
  expect(await processCronTick(options, at)).toEqual({ recorded: 0, invoked: 0, failed: 0 });
  expect(invocations).toEqual([]);

  // A subsequent update on an established schedule whose update op is fenced must not mutate the schedule.
  expect((await target.execute(createJob, {})).status).toBe("succeeded");
  const lostUpdate: Job = {
    ...createJob,
    operationId: "lost-update-op",
    generation: 2,
    action: "update",
    spec: { worker: { resourceUid: "worker-1" }, cron: "0 12 * * 0" },
  };
  const fencedUpdate = await target.fence(lostUpdate);
  expect(fencedUpdate).toEqual({
    status: "failed",
    fenced: true,
    effect: "none",
    code: "backend_unavailable",
  });
  expect(await target.execute(lostUpdate, {})).toEqual(fencedUpdate);
  const schedule = await options.store.transact("org", () =>
    get<{ cron: string; generation: number }>("worker-cron-schedule", createJob.resourceUid),
  );
  expect(schedule).toMatchObject({ cron: "0 12 * * *", generation: 1 });

  // Invalid action must reject before persisting any receipt.
  const invalidAction = {
    ...createJob,
    operationId: "invalid-action-op",
    action: "bogus" as unknown as Job["action"],
  };
  await expect(target.fence(invalidAction)).rejects.toThrow("Invalid cron operation");
  expect(
    await options.store.transact("org", () => get("worker-cron-operation", "invalid-action-op")),
  ).toBeNull();
});

test("fence on an in-flight draining DELETE returns unknown until retirement finishes", async () => {
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  let finish!: () => void;
  const hold = new Promise<void>((resolve) => (finish = resolve));
  const { options, target } = fixture({
    select: async () => ({
      isCurrent: async () => true,
      invoke: async () => {
        markStarted();
        await hold;
      },
    }),
    retire: async () => false,
  });
  await target.execute(createJob, {});
  const tick = processCronTick(options, at);
  await started;
  const deleting: Job = {
    ...createJob,
    operationId: "delete-in-flight-fence",
    generation: 2,
    action: "delete",
    spec: {},
  };
  if (!target.fence) throw new Error("cron target must implement fence");
  expect(await target.execute(deleting, {})).toEqual({ status: "unknown" });
  expect(await target.fence(deleting)).toEqual({ status: "unknown" });
  finish();
  await tick;
  expect((await target.fence(deleting)).status).toBe("succeeded");
});
