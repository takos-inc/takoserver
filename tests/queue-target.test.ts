import { expect, test } from "bun:test";
import type { Job } from "../src/core/model.ts";
import {
  AT_LEAST_ONCE_QUEUE_FORM,
  QUEUE_CONSUMER_FORM,
  type ConsumerSpec,
} from "../src/edge/queue-forms.ts";
import {
  localQueueTarget,
  type DeliveredBatch,
  type QueueRuntimePort,
} from "../src/edge/queue-target.ts";
import { get, type Store, type Transaction } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const organization = "queue-tests";
const queueSpec = { messageRetentionSeconds: 60, deliveryDelaySeconds: 0 };
const consumerSpec: ConsumerSpec = {
  queue: { resourceUid: "source" },
  worker: { resourceUid: "worker" },
  maxBatchSize: 10,
  maxBatchTimeoutSeconds: 0,
  maxConcurrency: 1,
  maxRetries: 1,
  retryDelaySeconds: 0,
  deadLetterQueue: { resourceUid: "dead" },
};
function job(
  form: string,
  resourceUid: string,
  action: Job["action"],
  generation: number,
  spec: Job["spec"] = {},
): Job {
  return {
    organization,
    form,
    resourceUid,
    action,
    generation,
    spec,
    operationId: `${resourceUid}-${action}-${generation}`,
  };
}
const createQueue = (uid: string) => job(AT_LEAST_ONCE_QUEUE_FORM, uid, "create", 1, queueSpec);
const createConsumer = (spec: ConsumerSpec = consumerSpec) =>
  job(QUEUE_CONSUMER_FORM, "consumer", "create", 1, spec);
function setup(initial?: { store?: Store; spec?: ConsumerSpec }) {
  const store = initial?.store ?? memoryStore();
  let tick = 100_000;
  let handler: (batch: DeliveredBatch) => Promise<void | "not_invoked"> = async () => {};
  let retirement = true;
  const port: QueueRuntimePort = {
    queueName: async () => "jobs",
    verifyConsumer: async () => "ready",
    invoke: async (_worker, batch) => handler(batch),
    retire: async () => retirement,
  };
  const open = () =>
    localQueueTarget({ store, organization, port, now: () => tick, leaseMs: 1000, pageSize: 4 });
  return {
    store,
    open,
    now: () => tick,
    advance: (ms: number) => {
      tick += ms;
    },
    on: (next: typeof handler) => {
      handler = next;
    },
    retire: (value: boolean) => {
      retirement = value;
    },
    spec: initial?.spec ?? consumerSpec,
  };
}
async function create(s: ReturnType<typeof setup>) {
  const target = s.open();
  expect(await target.queueTarget.execute(createQueue("source"), {})).toMatchObject({
    status: "succeeded",
  });
  expect(await target.queueTarget.execute(createQueue("dead"), {})).toMatchObject({
    status: "succeeded",
  });
  expect(await target.consumerTarget.execute(createConsumer(s.spec), {})).toMatchObject({
    status: "succeeded",
  });
  return target;
}
const err = (name: string) => ({ name });

test("producer validates closed inputs before atomic persistence and copies the selected view bytes", async () => {
  const s = setup();
  const target = await create(s);
  const producer = target.producer(organization, "source", () => {});
  await expect(producer.send({ bad: true } as never)).rejects.toMatchObject(err("invalid_body"));
  await expect(producer.send("x", { extra: 1 } as never)).rejects.toBeInstanceOf(TypeError);
  await expect(producer.send("\ud800")).rejects.toMatchObject(err("invalid_body"));
  await expect(producer.sendBatch([])).rejects.toBeInstanceOf(TypeError);
  await expect(
    producer.sendBatch([{ body: "okay" }, { body: new Uint8Array(127_001) }]),
  ).rejects.toMatchObject(err("message_too_large"));
  await expect(
    producer.sendBatch(Array.from({ length: 3 }, () => ({ body: new Uint8Array(100_000) }))),
  ).rejects.toMatchObject(err("batch_too_large"));
  await expect(
    producer.sendBatch(Array.from({ length: 101 }, () => ({ body: "" }))),
  ).rejects.toMatchObject(err("batch_too_large"));
  expect((await target.exportPage(organization, "source", () => {})).messages).toHaveLength(0);
  const buffer = new Uint8Array([7, 8, 9, 10]);
  const id = await producer.send(buffer.subarray(1, 3));
  buffer.fill(0);
  const page = await target.exportPage(organization, "source", () => {});
  expect(page.messages).toMatchObject([{ id, body: new Uint8Array([8, 9]) }]);
  expect(
    (
      await target.queueTarget.observe(organization, {
        uid: "source",
        form: AT_LEAST_ONCE_QUEUE_FORM,
      } as never)
    ).observed,
  ).toEqual({ queueExists: true, messageCount: 1 });
});

test("handler success ACKs remaining messages; explicit retry is preserved and DLQ resets identity", async () => {
  const s = setup();
  const target = await create(s);
  const producer = target.producer(organization, "source", () => {});
  const [one, two] = await producer.sendBatch([{ body: "a" }, { body: "b" }]);
  let first = true;
  s.on(async (batch) => {
    expect(batch.queue).toBe("jobs");
    if (first) {
      first = false;
      expect(batch.messages.map((m) => m.attempts)).toEqual([1, 1]);
      await batch.acknowledge(one!);
      await expect(batch.acknowledge(one!)).rejects.toMatchObject(err("already_settled"));
      await batch.retry(two!);
      await batch.acknowledgeAll();
    } else {
      expect(batch.messages).toMatchObject([{ id: two, attempts: 2, body: new Uint8Array([98]) }]);
      await batch.retryAll();
    }
  });
  expect(await target.dispatch("consumer")).toBe("delivered");
  expect((await target.exportPage(organization, "source", () => {})).messages).toHaveLength(1);
  expect(await target.dispatch("consumer")).toBe("delivered");
  expect((await target.exportPage(organization, "source", () => {})).messages).toHaveLength(0);
  const dead = (await target.exportPage(organization, "dead", () => {})).messages;
  expect(dead).toMatchObject([{ attempts: 0, body: new Uint8Array([98]) }]);
  expect(dead[0]?.id).not.toBe(two);
});

test("not_invoked releases an unstarted maxRetries=0 claim without consuming its attempt", async () => {
  const spec = { ...consumerSpec, maxRetries: 0 };
  const s = setup({ spec });
  const target = await create(s);
  const id = await target.producer(organization, "source", () => {}).send("retry after reopen");
  const [initial] = (await target.exportPage(organization, "source", () => {})).messages;
  if (!initial) throw new Error("Missing original message");
  let calls = 0;
  let refused!: DeliveredBatch;
  s.on(async (batch) => {
    calls += 1;
    refused = batch;
    expect(batch.messages).toMatchObject([
      { id, attempts: 1, body: new TextEncoder().encode("retry after reopen") },
    ]);
    return "not_invoked";
  });

  expect(await target.dispatch("consumer")).toBe("unavailable");
  await expect(refused.acknowledgeAll()).rejects.toMatchObject(err("unknown_batch"));
  const deferred = (await target.exportPage(organization, "source", () => {})).messages;
  expect(deferred).toMatchObject([
    { id, body: initial.body, timestampMillis: initial.timestampMillis },
  ]);
  const stored = await s.store.transact(organization, () =>
    get<{ attempts: number; visibleAt: number }>("edge-queue-v1:messages:source", id),
  );
  expect(stored).toMatchObject({ attempts: 0, visibleAt: initial.timestampMillis });
  expect((await target.exportPage(organization, "dead", () => {})).messages).toEqual([]);
  expect(calls).toBe(1);

  s.on(async (batch) => {
    calls += 1;
    expect(batch.messages).toMatchObject([{ id, attempts: 1, body: initial.body }]);
  });
  expect(await s.open().dispatch("consumer")).toBe("delivered");
  expect(calls).toBe(2);
  expect((await s.open().exportPage(organization, "source", () => {})).messages).toEqual([]);
});

test("not_invoked never resurrects a message already settled by the handler", async () => {
  const s = setup();
  const target = await create(s);
  const [settled, deferred] = await target
    .producer(organization, "source", () => {})
    .sendBatch([{ body: "settled" }, { body: "still pending" }]);
  if (!settled || !deferred) throw new Error("Missing test messages");
  let oldBatch!: DeliveredBatch;
  s.on(async (batch) => {
    oldBatch = batch;
    await batch.acknowledge(settled);
    return "not_invoked";
  });
  expect(await target.dispatch("consumer")).toBe("unavailable");
  await expect(oldBatch.acknowledge(deferred)).rejects.toMatchObject(err("unknown_batch"));
  s.retire(false);
  expect(await s.open().recover("consumer")).toEqual({ recovered: 0, pending: 1 });
  expect(await s.open().dispatch("consumer")).toBe("busy");
  s.retire(true);
  expect(await s.open().recover("consumer")).toEqual({ recovered: 1, pending: 0 });
  expect((await s.open().exportPage(organization, "source", () => {})).messages).toMatchObject([
    { id: deferred, attempts: 1, body: new TextEncoder().encode("still pending") },
  ]);
  let delivered: DeliveredBatch | undefined;
  s.on(async (batch) => {
    delivered = batch;
  });
  expect(await s.open().dispatch("consumer")).toBe("delivered");
  expect(delivered?.messages.map((m) => [m.id, m.attempts])).toEqual([[deferred, 2]]);
});

test("lost producer ACK leaves a durable accepted message without falsely reporting success", async () => {
  const base = memoryStore();
  let drop = true;
  const store: Store = {
    async transact<T>(owner: string, make: () => Transaction<T>): Promise<T> {
      let wrote = false;
      const value = await base.transact(owner, function* () {
        const tx = make();
        let step = tx.next();
        while (!step.done) {
          if (step.value.op === "put" && step.value.bucket === "edge-queue-v1:messages:source")
            wrote = true;
          step = tx.next(yield step.value);
        }
        return step.value;
      });
      if (wrote && drop) {
        drop = false;
        throw new Error("lost ACK");
      }
      return value;
    },
  };
  const s = setup({ store });
  const target = await create(s);
  await expect(
    target.producer(organization, "source", () => {}).send("accepted"),
  ).rejects.toMatchObject(err("backend_unavailable"));
  expect((await s.open().exportPage(organization, "source", () => {})).messages).toMatchObject([
    { body: new TextEncoder().encode("accepted") },
  ]);
});

test("lost settlement ACK preserves the committed ACK across handler failure", async () => {
  const base = memoryStore();
  let drop = true;
  const store: Store = {
    async transact<T>(owner: string, make: () => Transaction<T>): Promise<T> {
      let removed = false;
      const value = await base.transact(owner, function* () {
        const tx = make();
        let step = tx.next();
        while (!step.done) {
          if (step.value.op === "remove" && step.value.bucket === "edge-queue-v1:messages:source")
            removed = true;
          step = tx.next(yield step.value);
        }
        return step.value;
      });
      if (removed && drop) {
        drop = false;
        throw new Error("lost settlement ACK");
      }
      return value;
    },
  };
  const s = setup({ store }),
    target = await create(s),
    id = await target.producer(organization, "source", () => {}).send("once");
  s.on(async (batch) => {
    await expect(batch.acknowledge(id)).rejects.toMatchObject(err("backend_unavailable"));
    throw new Error("handler saw lost ACK");
  });
  expect(await target.dispatch("consumer")).toBe("delivered");
  expect((await target.exportPage(organization, "source", () => {})).messages).toHaveLength(0);
  expect(await target.dispatch("consumer")).toBe("empty");
});

test("expired process lease requires retirement proof before replay and invalidates old settlement", async () => {
  const s = setup();
  const target = await create(s);
  await target.producer(organization, "source", () => {}).send("work");
  const entered = Promise.withResolvers<DeliveredBatch>();
  const release = Promise.withResolvers<void>();
  s.on(async (batch) => {
    entered.resolve(batch);
    await release.promise;
  });
  const running = target.dispatch("consumer");
  const old = await entered.promise;
  expect(await s.open().dispatch("consumer")).toBe("busy");
  s.advance(1001);
  s.retire(false);
  expect(await s.open().recover("consumer")).toEqual({ recovered: 0, pending: 1 });
  s.retire(true);
  expect(await s.open().recover("consumer")).toEqual({ recovered: 1, pending: 0 });
  await expect(old.acknowledge(old.messages[0]!.id)).rejects.toMatchObject(err("unknown_batch"));
  release.resolve();
  expect(await running).toBe("unavailable");
  s.on(async (batch) => {
    expect(batch.messages[0]?.attempts).toBe(2);
  });
  expect(await s.open().dispatch("consumer")).toBe("delivered");
});

test("consumer DELETE fences new claims, waits for old custody, then leaves queue data intact", async () => {
  const s = setup();
  const target = await create(s);
  await target.producer(organization, "source", () => {}).send("retained");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  s.on(async () => {
    entered.resolve();
    await release.promise;
  });
  const running = target.dispatch("consumer");
  await entered.promise;
  const deletion = job(QUEUE_CONSUMER_FORM, "consumer", "delete", 2);
  expect(await target.consumerTarget.execute(deletion, {})).toEqual({ status: "unknown" });
  expect(await target.dispatch("consumer")).toBe("empty");
  release.resolve();
  expect(await running).toBe("delivered");
  expect(await target.consumerTarget.reconcile(deletion)).toMatchObject({ status: "succeeded" });
  expect(
    (
      await target.queueTarget.observe(organization, {
        uid: "source",
        form: AT_LEAST_ONCE_QUEUE_FORM,
      } as never)
    ).observed,
  ).toMatchObject({ queueExists: true });
});

test("DLQ failure keeps source custody for retirement recovery, never loses both copies", async () => {
  const s = setup();
  const target = await create(s);
  await target.producer(organization, "source", () => {}).send("save-me");
  s.on(async () => {
    throw new Error("handler failed");
  });
  expect(await target.dispatch("consumer")).toBe("delivered");
  const deadDelete = job(AT_LEAST_ONCE_QUEUE_FORM, "dead", "delete", 2);
  expect(await target.queueTarget.execute(deadDelete, {})).toMatchObject({ status: "succeeded" });
  expect(await target.dispatch("consumer")).toBe("unavailable");
  expect((await target.exportPage(organization, "source", () => {})).messages).toHaveLength(1);
  expect(
    (
      await target.queueTarget.observe(organization, {
        uid: "dead",
        form: AT_LEAST_ONCE_QUEUE_FORM,
      } as never)
    ).observed,
  ).toEqual({ queueExists: false });
  s.advance(1001);
  expect(await target.recover("consumer")).toEqual({ recovered: 0, pending: 1 });
});

test("retention outranks delivery delay and queue DELETE resumes bounded cleanup pages", async () => {
  const s = setup();
  const target = await create(s),
    producer = target.producer(organization, "source", () => {});
  await producer.send("expires-before-visible", { delaySeconds: 120 });
  s.advance(60_001);
  expect(await target.collect(organization, "source")).toBe(true);
  expect(await target.dispatch("consumer")).toBe("empty");
  expect(
    (
      await target.queueTarget.observe(organization, {
        uid: "source",
        form: AT_LEAST_ONCE_QUEUE_FORM,
      } as never)
    ).observed,
  ).toEqual({ queueExists: true, messageCount: 0 });
  for (let i = 0; i < 9; i++) await producer.send(String(i));
  const deleteJob = job(AT_LEAST_ONCE_QUEUE_FORM, "source", "delete", 2);
  expect(await target.queueTarget.execute(deleteJob, {})).toEqual({ status: "unknown" });
  await expect(producer.send("blocked")).rejects.toMatchObject(err("backend_unavailable"));
  let result = await target.queueTarget.reconcile(deleteJob);
  for (let i = 0; i < 10 && result.status === "unknown"; i++)
    result = await target.queueTarget.reconcile(deleteJob);
  expect(result).toMatchObject({
    status: "succeeded",
    observation: { observed: { queueExists: false } },
  });
  expect(await target.queueTarget.reconcile(deleteJob)).toEqual(result);
});

test("a claimed batch settles under its original Consumer generation after PUT", async () => {
  const s = setup();
  const target = await create(s);
  await target.producer(organization, "source", () => {}).send("generation");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  s.on(async () => {
    entered.resolve();
    await release.promise;
    throw new Error("retry");
  });
  const running = target.dispatch("consumer");
  await entered.promise;
  const updated = { ...consumerSpec, maxRetries: 0 };
  expect(
    await target.consumerTarget.execute(
      job(QUEUE_CONSUMER_FORM, "consumer", "update", 2, updated),
      {},
    ),
  ).toMatchObject({ status: "succeeded" });
  release.resolve();
  expect(await running).toBe("delivered");
  expect((await target.exportPage(organization, "source", () => {})).messages).toMatchObject([
    { attempts: 1 },
  ]);
  s.on(async (batch) => {
    expect(batch.messages[0]?.attempts).toBe(2);
    throw new Error("exhausted");
  });
  expect(await target.dispatch("consumer")).toBe("delivered");
  expect((await target.exportPage(organization, "source", () => {})).messages).toHaveLength(0);
  expect((await target.exportPage(organization, "dead", () => {})).messages).toHaveLength(1);
});

test("a missed first delivery is fenced, and only a never-created queue can be repaired by PUT", async () => {
  const s = setup();
  const first = createQueue("source");
  const target = s.open().queueTarget;
  const noEffect = await target.reconcile(first);
  expect(noEffect).toMatchObject({ status: "failed", effect: "none", fenced: true });
  expect(await s.open().queueTarget.execute(first, {})).toEqual(noEffect);
  const repair = job(AT_LEAST_ONCE_QUEUE_FORM, "source", "update", 2, queueSpec);
  expect(await s.open().queueTarget.execute(repair, {})).toMatchObject({ status: "succeeded" });
  const opened = s.open();
  await opened.producer(organization, "source", () => {}).send("survived");
  expect(await opened.queueTarget.execute(first, {})).toEqual(noEffect);
  expect((await opened.exportPage(organization, "source", () => {})).messages).toHaveLength(1);
  expect(
    await opened.queueTarget.execute(
      job(AT_LEAST_ONCE_QUEUE_FORM, "unknown", "update", 2, queueSpec),
      {},
    ),
  ).toMatchObject({ status: "failed" });
});

test("a consumer rejected before effect keeps its original queue and worker through recovery", async () => {
  const s = setup();
  const first = createConsumer();
  const result = await s.open().consumerTarget.execute(first, {});
  expect(result).toMatchObject({ status: "failed", effect: "none", code: "dependency_conflict" });
  const t = s.open();
  await t.queueTarget.execute(createQueue("source"), {});
  await t.queueTarget.execute(createQueue("dead"), {});
  expect(await t.consumerTarget.execute(first, {})).toEqual(result);
  const wrong = job(QUEUE_CONSUMER_FORM, "consumer", "update", 2, {
    ...consumerSpec,
    worker: { resourceUid: "other" },
  });
  expect(await t.consumerTarget.execute(wrong, {})).toMatchObject({ status: "failed" });
  const repair = job(QUEUE_CONSUMER_FORM, "consumer", "update", 3, consumerSpec);
  expect(await s.open().consumerTarget.execute(repair, {})).toMatchObject({ status: "succeeded" });
  const opened = s.open();
  await opened.producer(organization, "source", () => {}).send("recovered");
  expect(await opened.dispatch("consumer")).toBe("delivered");
});

test("deleting absent state retires the UID permanently for queues and consumers", async () => {
  const s = setup();
  const t = s.open();
  await t.queueTarget.execute(createQueue("source"), {});
  await t.queueTarget.execute(createQueue("dead"), {});
  for (const [name, first] of [
    ["queueTarget", createQueue("unpublished")],
    ["consumerTarget", createConsumer()],
  ] as const) {
    const remove = job(first.form, first.resourceUid, "delete", 2);
    const deleted = await t[name].execute(remove, {});
    expect(deleted).toMatchObject({ status: "succeeded" });
    const restored = s.open()[name];
    expect(await restored.execute(first, {})).toMatchObject({ status: "failed", effect: "none" });
    expect(await restored.reconcile(remove)).toEqual(deleted);
    const update = job(first.form, first.resourceUid, "update", 3, first.spec);
    expect(await restored.execute(update, {})).toMatchObject({ status: "failed" });
  }
});
