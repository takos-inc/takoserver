import { expect, test } from "bun:test";
import type { Operation, Resource } from "../src/core/model.ts";
import { Problem } from "../src/core/problem.ts";
import {
  AT_LEAST_ONCE_QUEUE_FORM,
  QUEUE_CONSUMER_FORM,
  queueForms,
  type ConsumerSpec,
} from "../src/edge/queue-forms.ts";
import {
  MODULE_WORKER_FORM,
  WORKER_DEPLOYMENT_FORM,
  WORKER_VERSION_FORM,
} from "../src/edge/static-forms.ts";
import { get, put } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const queue = queueForms[0]!,
  consumer = queueForms[1]!;
const basic: ConsumerSpec = {
  queue: { resourceUid: "a" },
  worker: { resourceUid: "worker" },
  maxBatchSize: 1,
  maxBatchTimeoutSeconds: 0,
  maxConcurrency: 1,
  maxRetries: 0,
  retryDelaySeconds: 0,
};
const resource = (
  uid: string,
  form: string,
  spec: unknown = {},
  observed: unknown = {},
): Resource => ({
  uid,
  form,
  name: uid,
  clientReference: null,
  generation: 1,
  confirmed: { generation: 1, spec: spec as never },
  observedAt: "2026-12-12T00:00:00.000Z",
  phase: "idle",
  spec: spec as never,
  observed: observed as never,
  output: {},
  lastOperation: "op",
  lastError: null,
  createdAt: "2026-12-12T00:00:00.000Z",
});
const record = (r: Resource) => ({
  resource: r,
  confirmedRefs: [],
  stagedRefs: [],
  unresolved: [],
  secrets: null,
  staged: null,
});
const op = (
  status: Operation["status"],
  effect: Operation["effect"],
  action: Operation["action"] = "create",
) => ({ status, effect, action });

test("hidden queue Forms enforce exact closed specs, normalization, and exact references", () => {
  expect(
    queueForms.map((f) => [f.form, f.listed, f.update, f.privateInputs, f.interfaces]),
  ).toEqual([
    [AT_LEAST_ONCE_QUEUE_FORM, false, true, false, []],
    [QUEUE_CONSUMER_FORM, false, true, false, []],
  ]);
  expect(queue.validate({ messageRetentionSeconds: 60 }, [], null).spec).toEqual({
    messageRetentionSeconds: 60,
    deliveryDelaySeconds: 0,
  });
  for (const value of [
    { messageRetentionSeconds: 59 },
    { messageRetentionSeconds: "60" },
    { messageRetentionSeconds: 60, extra: true },
    {},
  ])
    expect(() => queue.validate(value as never, [], null)).toThrow(Problem);
  expect(() => queue.validate({ messageRetentionSeconds: 60 }, ["secret"], null)).toThrow(Problem);
  const result = consumer.validate({ ...basic, deadLetterQueue: { resourceUid: "b" } }, [], null);
  expect(result.references.map((r) => r.forms?.[0])).toEqual([
    AT_LEAST_ONCE_QUEUE_FORM,
    MODULE_WORKER_FORM,
    AT_LEAST_ONCE_QUEUE_FORM,
  ]);
  expect(() =>
    consumer.validate({ ...basic, deadLetterQueue: { resourceUid: "a" } }, [], null),
  ).toThrow(Problem);
  expect(() => consumer.validate({ ...basic, deadLetterQueue: null } as never, [], null)).toThrow(
    Problem,
  );
  expect(() =>
    consumer.validate({ ...basic, worker: { resourceUid: "other" } }, [], basic),
  ).toThrow(Problem);
  expect(() => consumer.validate({ ...basic, maxBatchSize: 101 }, [], null)).toThrow(Problem);
});

test("queue-specific transactional index enforces occupancy and multi-hop DLQ cycle", async () => {
  const store = memoryStore(),
    owner = "forms";
  const worker = resource(
    "worker",
    MODULE_WORKER_FORM,
    {},
    { ready: true, activeDeploymentUid: "deployment" },
  );
  const deployment = resource(
    "deployment",
    WORKER_DEPLOYMENT_FORM,
    { versions: [{ workerVersion: { resourceUid: "v1" }, weight: 10000 }] },
    { ready: true },
  );
  const version = resource("v1", WORKER_VERSION_FORM, { handlers: ["queue"] });
  await store.transact(owner, function* () {
    for (const r of [worker, deployment, version]) yield* put("resource", r.uid, record(r));
  });
  const a = resource("consumer-a", QUEUE_CONSUMER_FORM, {
    ...basic,
    deadLetterQueue: { resourceUid: "b" },
  });
  a.confirmed = null;
  await store.transact(owner, () => consumer.admit!(a, "create"));
  const duplicate = resource("consumer-duplicate", QUEUE_CONSUMER_FORM, basic);
  await expect(
    store.transact(owner, () => consumer.admit!(duplicate, "create")),
  ).rejects.toMatchObject({ status: 409, code: "dependency-conflict" });
  const b = resource("consumer-b", QUEUE_CONSUMER_FORM, {
    ...basic,
    queue: { resourceUid: "b" },
    deadLetterQueue: { resourceUid: "c" },
  });
  await store.transact(owner, () => consumer.admit!(b, "create"));
  const c = resource("consumer-c", QUEUE_CONSUMER_FORM, {
    ...basic,
    queue: { resourceUid: "c" },
    deadLetterQueue: { resourceUid: "a" },
  });
  await expect(store.transact(owner, () => consumer.admit!(c, "create"))).rejects.toMatchObject({
    status: 409,
    code: "dependency-conflict",
  });
  await store.transact(owner, () => consumer.finish!(a, op("failed", "none") as Operation));
  expect(await store.transact(owner, () => get("edge-queue-v1:consumer-index", "a"))).toBeNull();
  await store.transact(owner, () => consumer.admit!(duplicate, "create"));
});

test("admission rejects weighted Version without queue handler", async () => {
  const store = memoryStore(),
    owner = "handlers";
  const worker = resource(
    "worker",
    MODULE_WORKER_FORM,
    {},
    { ready: true, activeDeploymentUid: "deployment" },
  );
  const deployment = resource(
    "deployment",
    WORKER_DEPLOYMENT_FORM,
    { versions: [{ workerVersion: { resourceUid: "v1" }, weight: 10000 }] },
    { ready: true },
  );
  const version = resource("v1", WORKER_VERSION_FORM, { handlers: ["fetch"] });
  await store.transact(owner, function* () {
    for (const r of [worker, deployment, version]) yield* put("resource", r.uid, record(r));
  });
  await expect(
    store.transact(owner, () =>
      consumer.admit!(resource("consumer", QUEUE_CONSUMER_FORM, basic), "create"),
    ),
  ).rejects.toMatchObject({ status: 409, code: "dependency-conflict" });
});
