import { expect, test } from "bun:test";
import {
  createEventRuntime,
  createActorTarget,
  checkHandlerVersions,
  selectHandler,
  type EventExecution,
} from "../src/edge/index.ts";
import { ACTOR_NAMESPACE_FORM } from "../src/edge/actor-form.ts";
import { DURABLE_WORKFLOW_FORM } from "../src/edge/workflow-forms.ts";
import { WORKER_CRON_TRIGGER_FORM } from "../src/edge/cron-runtime.ts";
import { AT_LEAST_ONCE_QUEUE_FORM, QUEUE_CONSUMER_FORM } from "../src/edge/queue-forms.ts";
import { WORKER_DEPLOYMENT_FORM, WORKER_ENDPOINT_FORM } from "../src/edge/static-forms.ts";
import {
  applicationFixture,
  binding,
  compiler,
  distribution,
  organization,
  principal,
  ref,
} from "./application-fixture.ts";
import { memoryStore } from "./memory.ts";
const conflict = { code: "dependency-conflict" };
const auth = () => {};
async function fixture() {
  const store = memoryStore();
  const deliveries: string[] = [];
  const retired: string[] = [];
  const prepare: EventExecution = {
    async queue(selection, batch, token) {
      if (!token || !(await selection.isCurrent())) throw new Error("unavailable");
      for (const message of batch.messages) {
        deliveries.push(
          [
            selection.identity.versionUid,
            "queue",
            batch.queue,
            new TextDecoder().decode(message.body),
          ].join("/"),
        );
        await batch.acknowledge(message.id);
      }
    },
    async retireBatch(id) {
      retired.push(id);
      return true;
    },
    async scheduled(selection, event, signal, id) {
      if (!id || signal.aborted || !(await selection.isCurrent())) throw new Error("unavailable");
      deliveries.push([selection.identity.versionUid, "scheduled", event.cron].join("/"));
    },
    async retireScheduled(id) {
      retired.push(id);
      return true;
    },
    openWorkflow(selection, request) {
      return {
        async run(event, step) {
          if (!(await selection.isCurrent())) throw new Error("stale");
          const first = await step.do("capture", () => {
            deliveries.push(
              [selection.identity.versionUid, "workflow", request.className].join("/"),
            );
            return { version: selection.identity.versionUid };
          });
          await step.sleep("interval", 1);
          return {
            first: first?.version,
            second: selection.identity.versionUid,
            id: event.instanceId,
          };
        },
        async retire() {
          retired.push(request.instanceId);
          return true;
        },
      };
    },
    async retireWorkflow() {
      return true;
    },
  };
  let runtime!: ReturnType<typeof createEventRuntime>;
  const f = await applicationFixture((plane) => {
    runtime = createEventRuntime({ plane, store, organization, execution: prepare });
    const actor = createActorTarget({
      store,
      organization,
      now: plane.now,
      runtime: {
        async observe() {
          return { activeActorCount: 0, pendingAlarmCount: 0, openSocketCount: 0 };
        },
        async retire() {
          return true;
        },
      },
      async prepare(uid, className) {
        const value = await checkHandlerVersions(plane, organization, uid, {
          kind: "actor",
          className,
        });
        if (value === "handler-mismatch") throw new Error("wrong kind");
        return value;
      },
    });
    return {
      ...runtime.targets,
      actor,
      prepared: async (plan) => {
        const missing = (plan.spec.vars as Record<string, unknown>).MISSING;
        return {
          ...compiler(plan),
          workflowClasses: missing === "workflow" ? [] : ["Report"],
          actorClasses: missing === "actor" ? [] : ["Counter"],
        };
      },
    };
  });
  const restart = () =>
    createEventRuntime({ plane: f.plane, store, organization, execution: prepare });
  return { ...f, runtime, deliveries, retired, restart };
}

test("a single Host persists and fences queue, cron, actor and workflow selections through cutover", async () => {
  const f = await fixture();
  const idle = { resources: false, cronAt: null };
  expect(await f.runtime.wakePlan()).toEqual(idle);
  const uid = await f.newWorker(),
    worker = ref(uid);
  const queue = await f.install(AT_LEAST_ONCE_QUEUE_FORM, { messageRetentionSeconds: 600 });
  expect(await f.restart().wakePlan()).toEqual({ resources: true, cronAt: null });
  const queueName = (await f.host.read(principal, queue)).name;
  const workflow = await f.install(DURABLE_WORKFLOW_FORM, { worker, className: "Report" });
  const actor = await f.install(ACTOR_NAMESPACE_FORM, { worker, className: "Counter" });
  const wf = f.runtime.workflow.binding(organization, workflow, auth);
  expect((await f.host.read(principal, workflow, f.target)).observed.ready).toBe(false);
  expect((await f.host.read(principal, actor, f.target)).observed.ready).toBe(false);
  await expect(wf.create({ id: "before" })).rejects.toMatchObject({ name: "workflow_not_ready" });
  for (const [form, className] of [
    [ACTOR_NAMESPACE_FORM, "Counter"],
    [DURABLE_WORKFLOW_FORM, "Report"],
  ] as const)
    await expect(f.accept(form, { worker, className })).rejects.toMatchObject(conflict);
  const snapshot = {
    handlers: ["queue", "scheduled"],
    queueProducerBindings: [binding("JOBS", queue)],
    workflowBindings: [binding("REPORTS", workflow)],
    actorBindings: [binding("COUNTERS", actor)],
  };
  const first = await f.version(uid, snapshot);
  const noActor = await f.version(uid, { ...snapshot, vars: { MISSING: "actor" } });
  const noWorkflow = await f.version(uid, { ...snapshot, vars: { MISSING: "workflow" } });
  for (const version of [noActor, noWorkflow])
    await expect(f.deploy(uid, first, version)).rejects.toMatchObject(conflict);
  const deployment = await f.deploy(uid, first);
  await expect(f.accept(WORKER_ENDPOINT_FORM, { worker })).rejects.toMatchObject(conflict);
  await f.grant(uid, deployment);
  expect((await f.host.read(principal, actor, f.target)).observed.ready).toBe(true);
  expect((await f.host.read(principal, workflow, f.target)).observed.ready).toBe(true);
  const consumer = await f.install(QUEUE_CONSUMER_FORM, {
    worker,
    queue: ref(queue),
    maxBatchSize: 2,
    maxBatchTimeoutSeconds: 0,
    maxConcurrency: 1,
    maxRetries: 1,
    retryDelaySeconds: 0,
  });
  const cron = await f.install(WORKER_CRON_TRIGGER_FORM, { worker, cron: "0 12 * * *" });
  const due = f.plane.now() + 1000;
  expect(await f.runtime.wakePlan()).toEqual({ resources: true, cronAt: due });
  const producer = f.runtime.queue.producer(organization, queue, auth);
  await producer.send("hello");
  const instance = await wf.create({ id: "report-one" });
  expect(f.deliveries).toEqual([]);
  const pinned = await selectHandler(f.plane, organization, uid, { kind: "queue" });
  expect(pinned?.identity.versionUid).toBe(first);
  const noQueue = await f.version(uid, { ...snapshot, handlers: ["scheduled"] });
  const noSchedule = await f.version(uid, { ...snapshot, handlers: ["queue"] });
  for (const v of [noQueue, noSchedule, noActor, noWorkflow])
    await expect(f.revise(deployment, distribution(uid, [first, v]))).rejects.toMatchObject(
      conflict,
    );
  await expect(f.remove(deployment)).rejects.toMatchObject(conflict);
  await expect(f.remove(queue)).rejects.toMatchObject(conflict);
  f.advance(1000);
  const restarted = f.restart();
  expect(await restarted.wakePlan()).toEqual({ resources: true, cronAt: due });
  expect(f.deliveries).toEqual([]);
  const pass = await restarted.tick();
  expect(await restarted.wakePlan()).toEqual({ resources: true, cronAt: due + 60_000 });
  expect(pass.failed).toBe(0);
  expect(f.deliveries.sort()).toEqual(
    [
      first + "/queue/" + queueName + "/hello",
      first + "/scheduled/0 12 * * *",
      first + "/workflow/Report",
    ].sort(),
  );
  expect((await instance.status()).status).toBe("sleeping");
  await f.restart().tick();
  expect(f.deliveries).toHaveLength(3);
  const second = await f.version(uid, snapshot);
  await f.settle(await f.revise(deployment, distribution(uid, [second])));
  expect(await pinned!.isCurrent()).toBe(false);
  await producer.send("pending");
  f.advance(1000);
  await f.restart().tick();
  expect(f.deliveries).toHaveLength(3);
  const outstanding = await restarted.queue.exportPage(organization, queue, auth);
  expect(outstanding.messages.map((row) => row.attempts)).toEqual([0]);
  await f.grant(uid, deployment, 2);
  await f.restart().tick();
  expect(f.deliveries.at(-1)).toBe(second + "/queue/" + queueName + "/pending");
  expect(await instance.status()).toEqual({
    status: "complete",
    output: { first, second, id: "report-one" },
  });
  expect(f.retired).toEqual(["report-one", "report-one"]);
  await f.remove(consumer);
  await expect(f.remove(deployment, 2)).rejects.toMatchObject(conflict);
  await f.remove(cron);
  expect(await restarted.wakePlan()).toEqual({ resources: true, cronAt: null });
  await f.remove(deployment, 2);
  expect(await selectHandler(f.plane, organization, uid, { kind: "queue" })).toBeNull();
  expect((await f.host.read(principal, workflow, f.target)).observed.ready).toBe(false);
  await expect(f.remove(workflow)).rejects.toMatchObject(conflict);
  for (const version of [first, second, noActor, noWorkflow, noQueue, noSchedule])
    await f.remove(version);
  await f.remove(workflow);
  await f.remove(actor);
  await f.remove(queue);
  expect(await f.restart().wakePlan()).toEqual(idle);
  expect((await f.restart().tick()).resourceAttempted).toBe(0);
  await f.remove(uid);
});

test("pending and uncertain attachments constrain deployment admission and class reservation until definitive cleanup", async () => {
  const f = await fixture();
  const uid = await f.newWorker(),
    worker = ref(uid);
  const version = await f.version(uid, { handlers: [], vars: { MISSING: "actor" } });
  const actor = await f.accept(ACTOR_NAMESPACE_FORM, { worker, className: "Counter" });
  await expect(
    f.accept(ACTOR_NAMESPACE_FORM, { worker, className: "Counter" }),
  ).rejects.toMatchObject(conflict);
  await expect(f.deploy(uid, version)).rejects.toMatchObject(conflict);
  const pending = await f.host.dispatch(organization, actor.id, {
    ...f.target,
    execute: async () => ({ status: "failed", effect: "partial", fenced: true }),
  });
  expect(pending?.effect).toBe("partial");
  await expect(f.deploy(uid, version)).rejects.toMatchObject(conflict);
  await expect(
    f.accept(ACTOR_NAMESPACE_FORM, { worker, className: "Counter" }),
  ).rejects.toMatchObject(conflict);
  await f.remove(actor.resourceUid);
  const operation = await f.accept(WORKER_DEPLOYMENT_FORM, distribution(uid, [version]));
  await expect(
    f.accept(ACTOR_NAMESPACE_FORM, { worker, className: "Counter" }),
  ).rejects.toMatchObject(conflict);
  await expect(
    f.accept(DURABLE_WORKFLOW_FORM, { worker, className: "Report" }),
  ).rejects.toMatchObject({ code: "resource-busy" });
  await f.settle(operation);
  await expect(
    f.accept(ACTOR_NAMESPACE_FORM, { worker, className: "Counter" }),
  ).rejects.toMatchObject(conflict);
});

test("class holder that never took effect cannot remove a subsequent owner's slot", async () => {
  const f = await fixture();
  const worker = ref(await f.newWorker()),
    className = "Report";
  const failed = await f.accept(DURABLE_WORKFLOW_FORM, { worker, className });
  await f.host.dispatch(organization, failed.id, {
    ...f.target,
    execute: async () => ({ status: "failed", effect: "none", fenced: true }),
  });
  const current = await f.install(DURABLE_WORKFLOW_FORM, { worker, className });
  await f.remove(failed.resourceUid);
  await expect(f.accept(DURABLE_WORKFLOW_FORM, { worker, className })).rejects.toMatchObject(
    conflict,
  );
  await f.remove(current);
  expect(await f.install(DURABLE_WORKFLOW_FORM, { worker, className })).not.toBe(current);
});
