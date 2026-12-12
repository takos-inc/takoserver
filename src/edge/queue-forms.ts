import { identifier, object, type Document } from "../core/json.ts";
import type { Form, Reference, Resource } from "../core/model.ts";
import { busy, dependencyConflict, invalidSpec } from "../core/problem.ts";
import type { RecordState } from "../core/records.ts";
import { get, put, remove, type Transaction } from "../storage/transaction.ts";
import { MODULE_WORKER_FORM, WORKER_DEPLOYMENT_FORM, WORKER_VERSION_FORM } from "./static-forms.ts";

export const AT_LEAST_ONCE_QUEUE_FORM =
  "https://edge.forms.takoform.com/forms/AtLeastOnceQueue/1.0.0/";
export const QUEUE_CONSUMER_FORM = "https://edge.forms.takoform.com/forms/QueueConsumer/1.0.0/";
export type QueueSpec = { deliveryDelaySeconds: number; messageRetentionSeconds: number };
export type ConsumerSpec = {
  queue: { resourceUid: string };
  worker: { resourceUid: string };
  maxBatchSize: number;
  maxBatchTimeoutSeconds: number;
  maxConcurrency: number;
  maxRetries: number;
  retryDelaySeconds: number;
  deadLetterQueue?: { resourceUid: string };
};

function plain(value: unknown): value is Document {
  return object(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}
function allowed(
  value: unknown,
  keys: readonly string[],
  required: readonly string[] = [],
): value is Document {
  return (
    plain(value) &&
    Object.keys(value).every((k) => keys.includes(k)) &&
    required.every((k) => Object.hasOwn(value, k))
  );
}
function integer(value: unknown, low: number, high: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= low && value <= high;
}
function ref(value: unknown): value is { resourceUid: string } {
  return allowed(value, ["resourceUid"], ["resourceUid"]) && identifier(value.resourceUid);
}

export function normalizeQueueSpec(value: unknown): QueueSpec {
  if (
    !allowed(
      value,
      ["deliveryDelaySeconds", "messageRetentionSeconds"],
      ["messageRetentionSeconds"],
    ) ||
    !integer(value.messageRetentionSeconds, 60, 1_209_600) ||
    (value.deliveryDelaySeconds !== undefined && !integer(value.deliveryDelaySeconds, 0, 43_200))
  )
    return invalidSpec();
  return {
    deliveryDelaySeconds: (value.deliveryDelaySeconds as number | undefined) ?? 0,
    messageRetentionSeconds: value.messageRetentionSeconds,
  };
}
export function normalizeConsumerSpec(value: unknown): ConsumerSpec {
  const keys = [
    "queue",
    "worker",
    "maxBatchSize",
    "maxBatchTimeoutSeconds",
    "maxConcurrency",
    "maxRetries",
    "retryDelaySeconds",
    "deadLetterQueue",
  ];
  if (
    !allowed(value, keys, keys.slice(0, -1)) ||
    !ref(value.queue) ||
    !ref(value.worker) ||
    !integer(value.maxBatchSize, 1, 100) ||
    !integer(value.maxBatchTimeoutSeconds, 0, 60) ||
    !integer(value.maxConcurrency, 1, 250) ||
    !integer(value.maxRetries, 0, 100) ||
    !integer(value.retryDelaySeconds, 0, 43_200) ||
    (Object.hasOwn(value, "deadLetterQueue") && !ref(value.deadLetterQueue)) ||
    (ref(value.deadLetterQueue) && value.deadLetterQueue.resourceUid === value.queue.resourceUid)
  )
    return invalidSpec();
  const result: ConsumerSpec = {
    queue: { resourceUid: value.queue.resourceUid },
    worker: { resourceUid: value.worker.resourceUid },
    maxBatchSize: value.maxBatchSize,
    maxBatchTimeoutSeconds: value.maxBatchTimeoutSeconds,
    maxConcurrency: value.maxConcurrency,
    maxRetries: value.maxRetries,
    retryDelaySeconds: value.retryDelaySeconds,
  };
  if (ref(value.deadLetterQueue))
    result.deadLetterQueue = { resourceUid: value.deadLetterQueue.resourceUid };
  return result;
}
export function validQueueObservation(observed: unknown, output: unknown): boolean {
  return (
    allowed(output, []) &&
    allowed(observed, ["queueExists", "messageCount"], ["queueExists"]) &&
    typeof observed.queueExists === "boolean" &&
    (!Object.hasOwn(observed, "messageCount") ||
      (observed.queueExists === true && integer(observed.messageCount, 0, Number.MAX_SAFE_INTEGER)))
  );
}
export function validConsumerObservation(observed: unknown, output: unknown): boolean {
  return (
    allowed(output, []) &&
    allowed(observed, ["queueExists", "workerExists", "consumerAttached"]) &&
    Object.values(observed).every((v) => typeof v === "boolean")
  );
}
function readyQueue(r: Resource): boolean {
  return (
    r.phase === "idle" &&
    r.confirmed?.generation === r.generation &&
    r.observedAt !== null &&
    validQueueObservation(r.observed, r.output) &&
    r.observed.queueExists === true
  );
}
function readyWorker(r: Resource): boolean {
  return (
    r.phase === "idle" &&
    r.confirmed?.generation === r.generation &&
    r.observedAt !== null &&
    r.observed.ready === true &&
    identifier(r.observed.activeDeploymentUid)
  );
}

type ConsumerIndex = { owner: string; targets: string[] };
const INDEX = "edge-queue-v1:consumer-index";
function* validateHandler(worker: Resource): Transaction<void> {
  const uid = worker.observed.activeDeploymentUid;
  if (!identifier(uid)) dependencyConflict();
  const deployment = (yield* get<RecordState>("resource", uid))?.resource;
  if (deployment?.phase === "pending" || deployment?.phase === "deleting")
    busy(deployment.lastOperation);
  if (
    !deployment ||
    deployment.form !== WORKER_DEPLOYMENT_FORM ||
    deployment.phase !== "idle" ||
    deployment.confirmed?.generation !== deployment.generation ||
    deployment.observed.ready !== true
  )
    dependencyConflict();
  const versions = deployment.spec.versions;
  if (!Array.isArray(versions) || versions.length === 0) dependencyConflict();
  for (const item of versions) {
    if (!plain(item) || !ref(item.workerVersion) || !integer(item.weight, 1, 10_000))
      dependencyConflict();
    const v = (yield* get<RecordState>("resource", item.workerVersion.resourceUid))?.resource;
    if (
      !v ||
      v.form !== WORKER_VERSION_FORM ||
      v.phase !== "idle" ||
      v.confirmed?.generation !== v.generation ||
      !Array.isArray(v.spec.handlers) ||
      !v.spec.handlers.includes("queue")
    )
      dependencyConflict();
  }
}
function* admitConsumer(r: Resource): Transaction<void> {
  const spec = normalizeConsumerSpec(r.spec);
  const worker = (yield* get<RecordState>("resource", spec.worker.resourceUid))?.resource;
  if (!worker || worker.form !== MODULE_WORKER_FORM) dependencyConflict();
  yield* validateHandler(worker);
  const queue = spec.queue.resourceUid;
  const existing = yield* get<ConsumerIndex>(INDEX, queue);
  if (existing && existing.owner !== r.uid) dependencyConflict();
  const targets = [
    ...new Set([
      ...(existing?.targets ?? []),
      ...(spec.deadLetterQueue ? [spec.deadLetterQueue.resourceUid] : []),
    ]),
  ];
  const pending = [...targets],
    seen = new Set<string>();
  while (pending.length) {
    const next = pending.pop()!;
    if (next === queue) dependencyConflict();
    if (seen.has(next)) continue;
    seen.add(next);
    const index = yield* get<ConsumerIndex>(INDEX, next);
    if (index) pending.push(...index.targets);
  }
  yield* put(INDEX, queue, { owner: r.uid, targets } satisfies ConsumerIndex);
}
function* finishConsumer(
  r: Resource,
  op: { status: string; effect: string; action: string },
): Transaction<void> {
  const current = normalizeConsumerSpec(r.spec),
    queue = current.queue.resourceUid;
  const index = yield* get<ConsumerIndex>(INDEX, queue);
  if (index?.owner !== r.uid) return;
  if (op.status === "succeeded" && op.action === "delete") {
    yield* remove(INDEX, queue);
    return;
  }
  if (op.status === "succeeded") {
    yield* put(INDEX, queue, {
      owner: r.uid,
      targets: current.deadLetterQueue ? [current.deadLetterQueue.resourceUid] : [],
    } satisfies ConsumerIndex);
    return;
  }
  if (op.effect === "none") {
    if (!r.confirmed) {
      yield* remove(INDEX, queue);
      return;
    }
    const confirmed = normalizeConsumerSpec(r.confirmed.spec);
    yield* put(INDEX, queue, {
      owner: r.uid,
      targets: confirmed.deadLetterQueue ? [confirmed.deadLetterQueue.resourceUid] : [],
    } satisfies ConsumerIndex);
  }
}

export const queueForms: Form[] = [
  {
    form: AT_LEAST_ONCE_QUEUE_FORM,
    update: true,
    privateInputs: false,
    interfaces: [],
    listed: false,
    failureCodes: ["dependency_conflict", "backend_unavailable", "cleanup_failed"],
    acceptsFailureObservation: (job, failure, o) =>
      job.action === "update" &&
      failure.effect === "none" &&
      failure.code === "backend_unavailable" &&
      validQueueObservation(o.observed, o.output) &&
      o.observed.queueExists === false,
    validate: (spec, names) => {
      if (names.length) return invalidSpec();
      return { spec: normalizeQueueSpec(spec), references: [] };
    },
  },
  {
    form: QUEUE_CONSUMER_FORM,
    update: true,
    privateInputs: false,
    interfaces: [],
    listed: false,
    failureCodes: [
      "dependency_conflict",
      "handler_mismatch",
      "retirement_failed",
      "backend_unavailable",
      "cleanup_failed",
    ],
    acceptsFailureObservation: (_job, _failure, o) =>
      validConsumerObservation(o.observed, o.output),
    validate: (spec, names, prior) => {
      if (names.length) return invalidSpec();
      const s = normalizeConsumerSpec(spec);
      if (prior) {
        const p = normalizeConsumerSpec(prior);
        if (
          s.queue.resourceUid !== p.queue.resourceUid ||
          s.worker.resourceUid !== p.worker.resourceUid
        )
          return invalidSpec();
      }
      const references: Reference[] = [
        { uid: s.queue.resourceUid, forms: [AT_LEAST_ONCE_QUEUE_FORM], ready: readyQueue },
        { uid: s.worker.resourceUid, forms: [MODULE_WORKER_FORM], ready: readyWorker },
      ];
      if (s.deadLetterQueue)
        references.push({
          uid: s.deadLetterQueue.resourceUid,
          forms: [AT_LEAST_ONCE_QUEUE_FORM],
          ready: readyQueue,
        });
      return { spec: s, references };
    },
    admit: (r, action) => (action === "delete" ? (function* () {})() : admitConsumer(r)),
    finish: finishConsumer,
  },
];
