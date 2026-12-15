import { canonical, identifier } from "../core/json.ts";
import type { Evidence, Job, Observation, Target } from "../core/model.ts";
import { get, put, remove, type Store, scan, type Transaction } from "../storage/transaction.ts";
import type { EventDelivery } from "./event-delivery.ts";
import {
  AT_LEAST_ONCE_QUEUE_FORM,
  type ConsumerSpec,
  normalizeConsumerSpec,
  normalizeQueueSpec,
  QUEUE_CONSUMER_FORM,
  type QueueSpec,
} from "./queue-forms.ts";
import { batchInput, delay, queueError, sendInput } from "./queue-input.ts";
import {
  cancelQueueBatch,
  closeQueueOperations,
  completeQueueBatch,
  hasOpenQueueBatches,
  openQueueBatch,
  queueOperationsPolicy,
  readQueueOperations,
  recordQueueOperation,
  retireQueueOperations,
  startQueueOperations,
} from "./queue-meter.ts";

type Retired = { generation: number; phase: "retired" };
type QueueState =
  | Retired
  | {
      name?: string;
      generation: number;
      phase: "uncreated" | "ready" | "deleting";
      spec: QueueSpec;
      count: number;
      deletion?: string;
    };
type ConsumerState =
  | Retired
  | {
      generation: number;
      phase: "uncreated" | "ready" | "deleting";
      spec: ConsumerSpec;
      deletion?: string;
    };
type Receipt = { job: string; result: Evidence };
type Message = {
  id: string;
  timestampMillis: number;
  body: string;
  visibleAt: number;
  attempts: number;
  batchId?: string;
};
type BatchRecord = {
  id: string;
  consumerUid: string;
  queueUid: string;
  token: string;
  leaseUntil: number;
  claimedAt?: number;
  generation: number;
  spec: ConsumerSpec;
  ids: string[];
  settled: string[];
};
export type DeliveredMessage = {
  id: string;
  timestampMillis: number;
  body: Uint8Array;
  attempts: number;
};
export type DeliveredBatch = {
  batchId: string;
  queue: string;
  messages: DeliveredMessage[];
  acknowledge: (messageId: string) => Promise<void>;
  retry: (messageId: string, delaySeconds?: number) => Promise<void>;
  acknowledgeAll: () => Promise<void>;
  retryAll: (delaySeconds?: number) => Promise<void>;
};
export type QueueRuntimePort = {
  /** Immutable public Resource name, resolved by UID from trusted Host state. */
  queueName: (uid: string) => Promise<string>;
  /** Avoid spending a delivery attempt while a deployment is suspended. */
  canInvoke?: (workerUid: string) => Promise<boolean>;
  /** Recheck the active Deployment and every weighted Version's queue export. */
  verifyConsumer: (
    spec: ConsumerSpec,
  ) => Promise<"ready" | "dependency_conflict" | "handler_mismatch">;
  /** Select one current weighted Version and keep it fixed for this invocation. */
  invoke: (workerUid: string, batch: DeliveredBatch, token: string) => Promise<EventDelivery>;
  /** True only after old execution and every binding/settlement capability are fenced. */
  retire: (token: string) => Promise<boolean>;
};
export type QueueAuthority = (access: "read" | "write") => void | Transaction<void>;
export type QueueTargetOptions = {
  store: Store;
  organization: string;
  port: QueueRuntimePort;
  now?: () => number;
  leaseMs?: number;
  pageSize?: number;
  /** Enable durable queue-operations/1.0.0 metering on newly created queues. */
  operationsMeter?: boolean;
};

const Q = "edge-queue-v1:state",
  C = "edge-queue-v1:consumer",
  R = "edge-queue-v1:receipt",
  B = "edge-queue-v1:batch";
const messages = (uid: string) => "edge-queue-v1:messages:" + uid;
const due = (uid: string) => "edge-queue-v1:due:" + uid;
const age = (uid: string) => "edge-queue-v1:age:" + uid;
const timeKey = (ms: number, id: string) => String(ms).padStart(16, "0") + ":" + id;
const unavailable = () => queueError("backend_unavailable");
const observeAt = (now: () => number) => new Date(now()).toISOString();
function encode(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 16384)
    text += String.fromCharCode(...bytes.subarray(i, i + 16384));
  return btoa(text);
}
function decode(text: string): Uint8Array {
  const raw = atob(text),
    out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
function validNow(now: () => number): number {
  const value = now();
  if (!Number.isSafeInteger(value) || value < 0) throw unavailable();
  return value;
}
function* addMessage(
  uid: string,
  body: Uint8Array,
  at: number,
  visibleAt: number,
): Transaction<string> {
  const state = yield* get<QueueState>(Q, uid);
  if (state?.phase !== "ready") throw unavailable();
  const id = "msg-" + crypto.randomUUID();
  const row: Message = { id, timestampMillis: at, body: encode(body), visibleAt, attempts: 0 };
  yield* put(messages(uid), id, row);
  yield* put(due(uid), timeKey(visibleAt, id), true);
  yield* put(age(uid), timeKey(at, id), true);
  yield* put(Q, uid, { ...state, count: state.count + 1 });
  return id;
}
function* removeMessage(uid: string, row: Message): Transaction<void> {
  yield* remove(messages(uid), row.id);
  yield* remove(due(uid), timeKey(row.visibleAt, row.id));
  yield* remove(age(uid), timeKey(row.timestampMillis, row.id));
  const state = yield* get<QueueState>(Q, uid);
  if (state && state.phase !== "retired")
    yield* put(Q, uid, { ...state, count: Math.max(0, state.count - 1) });
}
function* expired(uid: string, row: Message, at: number): Transaction<boolean> {
  const state = yield* get<QueueState>(Q, uid);
  if (state?.phase !== "ready") throw unavailable();
  return row.timestampMillis + state.spec.messageRetentionSeconds * 1000 <= at;
}
function* expirePage(uid: string, now: number, limit: number): Transaction<boolean> {
  const state = yield* get<QueueState>(Q, uid);
  if (state?.phase !== "ready") return true;
  const cutoff = now - state.spec.messageRetentionSeconds * 1000;
  const rows = yield* scan<boolean>(age(uid), "", null, limit);
  let processed = 0;
  for (const row of rows) {
    if (Number(row.key.slice(0, 16)) > cutoff) break;
    const id = row.key.slice(17),
      message = yield* get<Message>(messages(uid), id);
    if (message?.batchId) return false; // Custody must be fenced before expiry.
    if (message) yield* removeMessage(uid, message);
    else yield* remove(age(uid), row.key);
    processed++;
  }
  return processed < limit;
}

export function localQueueTarget(options: QueueTargetOptions) {
  const {
    store,
    organization,
    port,
    now = Date.now,
    leaseMs = 30_000,
    pageSize = 64,
    operationsMeter = false,
  } = options;
  if (
    !identifier(organization) ||
    !Number.isSafeInteger(leaseMs) ||
    leaseMs < 1000 ||
    leaseMs > 300_000 ||
    !Number.isSafeInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > 100 ||
    !port ||
    typeof port.queueName !== "function" ||
    typeof port.verifyConsumer !== "function" ||
    typeof port.invoke !== "function" ||
    typeof port.retire !== "function"
  )
    throw new TypeError("Invalid queue target");
  const qObservation = (s: QueueState | undefined): Observation => ({
    observed:
      s?.phase === "ready" ? { queueExists: true, messageCount: s.count } : { queueExists: false },
    output: {},
    observedAt: observeAt(now),
  });
  const cObservation = (s: ConsumerState | undefined): Observation => ({
    observed: { consumerAttached: s?.phase === "ready" },
    output: {},
    observedAt: observeAt(now),
  });
  function check(job: Job, form: string) {
    if (
      job.organization !== organization ||
      job.form !== form ||
      !identifier(job.resourceUid) ||
      !identifier(job.operationId) ||
      !Number.isSafeInteger(job.generation) ||
      job.generation < 1
    )
      throw new Error("Invalid queue scope");
  }
  const failed = (
    code:
      | "backend_unavailable"
      | "retirement_failed"
      | "handler_mismatch"
      | "dependency_conflict" = "backend_unavailable",
    effect: "none" | "partial" | "unknown" = "none",
  ): Evidence => ({ status: "failed", fenced: true, effect, code });
  function* receipt(id: string, fingerprint: string, result: Evidence): Transaction<Evidence> {
    yield* put(R, id, { job: fingerprint, result } satisfies Receipt);
    return result;
  }
  async function applyQueue(
    input: Job,
    mode: "execute" | "reconcile" | "fence",
  ): Promise<Evidence> {
    const job = structuredClone(input);
    check(job, AT_LEAST_ONCE_QUEUE_FORM);
    if (!["create", "update", "delete"].includes(job.action))
      throw new Error("Invalid queue action");
    const spec = job.action === "delete" ? null : normalizeQueueSpec(job.spec),
      fingerprint = canonical(job),
      uid = job.resourceUid;
    return store.transact(organization, function* () {
      const prior = yield* get<Receipt>(R, job.operationId);
      if (prior) {
        if (prior.job !== fingerprint) throw new Error("Conflicting queue receipt");
        return prior.result;
      }
      const state = yield* get<QueueState>(Q, uid),
        resumed = state?.phase === "deleting" && state.deletion === fingerprint;
      if (state?.phase === "retired" || (state && job.generation <= state.generation && !resumed))
        return yield* receipt(job.operationId, fingerprint, failed());
      if (mode !== "execute" && !resumed) {
        // No receipt and no in-progress DELETE in this atomic Store prove
        // no effect. Remember that only this never-created UID may be repaired.
        if (!state && job.action === "create" && job.generation === 1 && spec)
          yield* put(Q, uid, {
            phase: "uncreated",
            generation: 1,
            count: 0,
            spec,
            ...(identifier(job.resourceName) ? { name: job.resourceName } : {}),
          } satisfies QueueState);
        return yield* receipt(job.operationId, fingerprint, failed());
      }
      if (job.action !== "delete" && spec) {
        if (
          job.action === "create"
            ? state || job.generation !== 1
            : !state || (state.phase !== "uncreated" && state.phase !== "ready")
        )
          return yield* receipt(job.operationId, fingerprint, failed());
        const wasAbsent = !state || state.phase === "uncreated";
        const next: QueueState = {
          ...(identifier(job.resourceName) ? { name: job.resourceName } : {}),
          ...state,
          generation: job.generation,
          phase: "ready",
          spec,
          count: state?.count ?? 0,
        };
        if (wasAbsent && operationsMeter) yield* startQueueOperations(uid, validNow(now));
        yield* put(Q, uid, next);
        return yield* receipt(job.operationId, fingerprint, {
          status: "succeeded",
          observation: qObservation(next),
        });
      }
      if (!state) {
        if ((yield* scan(messages(uid), "", null, 1)).length)
          return yield* receipt(job.operationId, fingerprint, failed());
        yield* put(Q, uid, { phase: "retired", generation: job.generation } satisfies Retired);
        return yield* receipt(job.operationId, fingerprint, {
          status: "succeeded",
          observation: qObservation(undefined),
        });
      }
      const next: QueueState = {
        ...state,
        generation: job.generation,
        phase: "deleting",
        deletion: fingerprint,
      };
      yield* put(Q, uid, next);
      // Wait for any in-flight batches to finalize or recover before removing backing rows.
      if (yield* hasOpenQueueBatches(uid)) return { status: "unknown" };
      // Bounded pages, with a durable deletion fence before the first row disappears.
      const rows = yield* scan<Message>(messages(uid), "", null, pageSize);
      for (const { value } of rows) yield* removeMessage(uid, value);
      if (rows.length === pageSize) return { status: "unknown" };
      const dueRows = yield* scan(due(uid), "", null, pageSize);
      for (const { key } of dueRows) yield* remove(due(uid), key);
      if (dueRows.length === pageSize) return { status: "unknown" };
      const ageRows = yield* scan(age(uid), "", null, pageSize);
      for (const { key } of ageRows) yield* remove(age(uid), key);
      if (ageRows.length === pageSize) return { status: "unknown" };
      yield* retireQueueOperations(uid, validNow(now));
      yield* put(Q, uid, { generation: job.generation, phase: "retired" } satisfies Retired);
      return yield* receipt(job.operationId, fingerprint, {
        status: "succeeded",
        observation: qObservation(undefined),
      });
    });
  }
  async function activeBatches(uid: string): Promise<BatchRecord[]> {
    return (
      await store.transact(organization, () => scan<BatchRecord>(B, uid + ":", null, 251))
    ).map((row) => row.value);
  }
  async function applyConsumer(
    input: Job,
    mode: "execute" | "reconcile" | "fence",
  ): Promise<Evidence> {
    const job = structuredClone(input);
    check(job, QUEUE_CONSUMER_FORM);
    if (!["create", "update", "delete"].includes(job.action))
      throw new Error("Invalid consumer action");
    const spec = job.action === "delete" ? null : normalizeConsumerSpec(job.spec),
      fingerprint = canonical(job),
      uid = job.resourceUid;
    const previous = await store.transact(organization, () => get<Receipt>(R, job.operationId));
    if (previous) {
      if (previous.job !== fingerprint) throw new Error("Conflicting consumer receipt");
      return previous.result;
    }
    let valid: "ready" | "dependency_conflict" | "handler_mismatch" = "ready";
    if (job.action !== "delete" && mode === "execute" && spec) {
      try {
        valid = await port.verifyConsumer(spec);
      } catch {
        return { status: "unknown" };
      }
    }
    return store.transact(organization, function* () {
      const prior = yield* get<Receipt>(R, job.operationId);
      if (prior) {
        if (prior.job !== fingerprint) throw new Error("Conflicting consumer receipt");
        return prior.result;
      }
      const state = yield* get<ConsumerState>(C, uid);
      const resumed = state?.phase === "deleting" && state.deletion === fingerprint;
      if (state?.phase === "retired" || (state && job.generation <= state.generation && !resumed))
        return yield* receipt(job.operationId, fingerprint, failed());
      function* reject(
        code:
          | "backend_unavailable"
          | "dependency_conflict"
          | "handler_mismatch" = "backend_unavailable",
      ): Transaction<Evidence> {
        if (!state && job.action === "create" && job.generation === 1 && spec)
          yield* put(C, uid, {
            phase: "uncreated",
            generation: 1,
            spec,
          } satisfies ConsumerState);
        return yield* receipt(job.operationId, fingerprint, failed(code));
      }
      if (mode !== "execute" && !resumed) return yield* reject();
      if (job.action !== "delete" && spec) {
        if (
          job.action === "create"
            ? state || job.generation !== 1
            : !state || (state.phase !== "ready" && state.phase !== "uncreated")
        )
          return yield* reject();
        if (
          state &&
          (spec.queue.resourceUid !== state.spec.queue.resourceUid ||
            spec.worker.resourceUid !== state.spec.worker.resourceUid)
        )
          return yield* reject();
        if (valid !== "ready") return yield* reject(valid);
        const source = yield* get<QueueState>(Q, spec.queue.resourceUid);
        const dlq = spec.deadLetterQueue
          ? yield* get<QueueState>(Q, spec.deadLetterQueue.resourceUid)
          : null;
        if (source?.phase !== "ready" || (spec.deadLetterQueue && dlq?.phase !== "ready"))
          return yield* reject("dependency_conflict");
        const next: ConsumerState = { phase: "ready", generation: job.generation, spec };
        yield* put(C, uid, next);
        return yield* receipt(job.operationId, fingerprint, {
          status: "succeeded",
          observation: cObservation(next),
        });
      }
      if (!state) {
        if ((yield* scan(B, uid + ":", null, 1)).length) return yield* reject();
        yield* put(C, uid, { phase: "retired", generation: job.generation } satisfies Retired);
        return yield* receipt(job.operationId, fingerprint, {
          status: "succeeded",
          observation: cObservation(undefined),
        });
      }
      // Commit the claim fence before waiting for in-flight invocations.
      const next: ConsumerState = {
        ...state,
        generation: job.generation,
        phase: "deleting",
        deletion: fingerprint,
      };
      yield* put(C, uid, next);
      if ((yield* scan<BatchRecord>(B, uid + ":", null, 1)).length) return { status: "unknown" };
      yield* put(C, uid, { generation: job.generation, phase: "retired" } satisfies Retired);
      return yield* receipt(job.operationId, fingerprint, {
        status: "succeeded",
        observation: cObservation(undefined),
      });
    });
  }
  const queueTarget: Target = {
    execute: (job, inputs) => {
      if (Object.keys(inputs).length) throw new Error("Unexpected private inputs");
      return applyQueue(job, "execute");
    },
    reconcile: (job) => applyQueue(job, "reconcile"),
    fence: (job) => applyQueue(job, "fence"),
    observe: (owner, r) => {
      if (owner !== organization || r.form !== AT_LEAST_ONCE_QUEUE_FORM)
        throw new Error("Invalid queue scope");
      return store.transact(organization, function* () {
        return qObservation((yield* get<QueueState>(Q, r.uid)) ?? undefined);
      });
    },
  };
  const consumerTarget: Target = {
    execute: (job, inputs) => {
      if (Object.keys(inputs).length) throw new Error("Unexpected private inputs");
      return applyConsumer(job, "execute");
    },
    reconcile: (job) => applyConsumer(job, "reconcile"),
    fence: (job) => applyConsumer(job, "fence"),
    observe: async (owner, r) => {
      if (owner !== organization || r.form !== QUEUE_CONSUMER_FORM)
        throw new Error("Invalid queue scope");
      const state = await store.transact(organization, () => get<ConsumerState>(C, r.uid));
      if (state?.phase !== "ready") return cObservation(undefined);
      const queue = await store.transact(organization, () =>
        get<QueueState>(Q, state.spec.queue.resourceUid),
      );
      if (queue?.phase !== "ready")
        return {
          observed: { queueExists: false, consumerAttached: false },
          output: {},
          observedAt: observeAt(now),
        };
      let valid: "ready" | "dependency_conflict" | "handler_mismatch";
      try {
        valid = await port.verifyConsumer(state.spec);
      } catch {
        throw unavailable();
      }
      return {
        observed: { queueExists: true, consumerAttached: valid === "ready" },
        output: {},
        observedAt: observeAt(now),
      };
    },
  };
  function producer(owner: string, uid: string, authorize: QueueAuthority, signal?: AbortSignal) {
    if (owner !== organization || !identifier(uid) || typeof authorize !== "function")
      throw new Error("Queue authority required");
    async function sendRows(
      rows: { body: Uint8Array; delaySeconds?: number }[],
    ): Promise<string[]> {
      try {
        return await store.transact(organization, function* () {
          const at = validNow(now);
          if (signal?.aborted) throw unavailable();
          const grant = authorize("write");
          if (grant !== undefined) yield* grant;
          const state = yield* get<QueueState>(Q, uid);
          if (state?.phase !== "ready") throw unavailable();
          const ids: string[] = [];
          for (const row of rows)
            ids.push(
              yield* addMessage(
                uid,
                row.body,
                at,
                at + (row.delaySeconds ?? state.spec.deliveryDelaySeconds) * 1000,
              ),
            );
          yield* recordQueueOperation(uid, at, "send", rows.length);
          return ids;
        });
      } catch {
        throw unavailable();
      }
    }
    return {
      send: async (...args: unknown[]): Promise<string> => {
        const ids = await sendRows([sendInput(args)]);
        return ids[0] ?? "";
      },
      sendBatch: async (...args: unknown[]): Promise<string[]> => sendRows(batchInput(args)),
    };
  }
  async function settle(
    batchId: string,
    token: string,
    kind: "ack" | "retry",
    id: string | undefined,
    requestedDelay: number | undefined,
    all: boolean,
  ): Promise<void> {
    try {
      await store.transact(organization, function* () {
        const at = validNow(now);
        const batch = yield* get<BatchRecord>(B, batchId);
        if (!batch || batch.token !== token || at >= batch.leaseUntil)
          throw queueError("unknown_batch");
        if (!all) {
          if (id === undefined || !batch.ids.includes(id)) throw queueError("unknown_message");
          if (batch.settled.includes(id)) throw queueError("already_settled");
        }
        const queueState = yield* get<QueueState>(Q, batch.queueUid);
        const retiring =
          !queueState || queueState.phase === "deleting" || queueState.phase === "retired";
        const ids = all
          ? batch.ids.filter((x) => !batch.settled.includes(x))
          : id !== undefined
            ? [id]
            : [];
        let deadLetters = 0;
        for (const current of ids) {
          const row = yield* get<Message>(messages(batch.queueUid), current);
          if (!row || row.batchId !== batchId) throw unavailable();
          if (retiring || kind === "ack" || (yield* expired(batch.queueUid, row, at)))
            yield* removeMessage(batch.queueUid, row);
          else if (row.attempts >= 1 + batch.spec.maxRetries) {
            if (batch.spec.deadLetterQueue) {
              const target = batch.spec.deadLetterQueue.resourceUid;
              const destination = yield* get<QueueState>(Q, target);
              if (destination?.phase !== "ready") throw unavailable();
              yield* addMessage(
                target,
                decode(row.body),
                at,
                at + destination.spec.deliveryDelaySeconds * 1000,
              );
              deadLetters++;
            }
            yield* removeMessage(batch.queueUid, row);
          } else {
            const next = {
              ...row,
              visibleAt: at + (requestedDelay ?? batch.spec.retryDelaySeconds) * 1000,
              batchId: undefined,
            };
            yield* put(messages(batch.queueUid), current, next);
            yield* put(due(batch.queueUid), timeKey(next.visibleAt, current), true);
          }
          batch.settled.push(current);
        }
        if (ids.length > 0) yield* recordQueueOperation(batch.queueUid, at, kind, ids.length);
        if (deadLetters > 0)
          yield* recordQueueOperation(batch.queueUid, at, "dead_letter", deadLetters);
        yield* put(B, batchId, batch);
      });
    } catch (error) {
      if (
        error instanceof TypeError ||
        (error instanceof Error &&
          ["unknown_batch", "unknown_message", "already_settled"].includes(error.name))
      )
        throw error;
      throw unavailable();
    }
  }
  function batchObject(record: BatchRecord, queueName: string, rows: Message[]): DeliveredBatch {
    const { id, token } = record;
    return {
      batchId: id,
      queue: queueName,
      messages: rows.map((r) => ({
        id: r.id,
        timestampMillis: r.timestampMillis,
        body: decode(r.body),
        attempts: r.attempts,
      })),
      acknowledge: (...args: unknown[]) => {
        if (args.length !== 1 || typeof args[0] !== "string")
          return Promise.reject(new TypeError("Invalid messageId"));
        return settle(id, token, "ack", args[0], undefined, false);
      },
      retry: (...args: unknown[]) => {
        if (args.length < 1 || args.length > 2 || typeof args[0] !== "string")
          return Promise.reject(new TypeError("Invalid retry arguments"));
        try {
          return settle(id, token, "retry", args[0], delay(args[1]), false);
        } catch (e) {
          return Promise.reject(e);
        }
      },
      acknowledgeAll: (...args: unknown[]) =>
        args.length
          ? Promise.reject(new TypeError("Extra argument"))
          : settle(id, token, "ack", undefined, undefined, true),
      retryAll: (...args: unknown[]) => {
        if (args.length > 1) return Promise.reject(new TypeError("Extra argument"));
        try {
          return settle(id, token, "retry", undefined, delay(args[0]), true);
        } catch (e) {
          return Promise.reject(e);
        }
      },
    };
  }
  async function finalize(
    record: BatchRecord,
    kind: "ack" | "retry" | "not_invoked",
    fenced = false,
  ): Promise<boolean> {
    try {
      const completed = await store.transact(organization, function* () {
        const at = validNow(now);
        const current = yield* get<BatchRecord>(B, record.id);
        if (!current || current.token !== record.token) return false;
        if (kind === "not_invoked" && current.settled.length) {
          // Settlement contradicts the operator's refusal. Reject any later
          // use of this batch and require retirement before ordinary recovery.
          current.leaseUntil = Math.min(current.leaseUntil, at);
          yield* put(B, current.id, current);
          return false;
        }
        if (!fenced && kind !== "not_invoked" && at >= current.leaseUntil)
          throw queueError("unknown_batch");
        const queueState = yield* get<QueueState>(Q, current.queueUid);
        const ids = current.ids.filter((x) => !current.settled.includes(x));
        let deadLetters = 0;
        if (!queueState || queueState.phase === "deleting" || queueState.phase === "retired") {
          for (const id of ids) {
            const row = yield* get<Message>(messages(current.queueUid), id);
            if (row && row.batchId === record.id) yield* removeMessage(current.queueUid, row);
          }
          if (kind === "not_invoked") {
            yield* cancelQueueBatch(current.queueUid, record.id);
          } else {
            yield* completeQueueBatch(
              current.queueUid,
              record.id,
              current.claimedAt ?? at,
              current.ids.length,
            );
          }
          yield* remove(B, record.id);
          return true;
        }
        for (const id of ids) {
          const row = yield* get<Message>(messages(current.queueUid), id);
          if (!row || row.batchId !== record.id) throw unavailable();
          if (kind === "ack" || (yield* expired(current.queueUid, row, at)))
            yield* removeMessage(current.queueUid, row);
          else if (kind === "not_invoked") {
            // The operator refused this exact batch before invoking the
            // handler. Restore its original due time and delivery count.
            if (!Number.isSafeInteger(row.attempts) || row.attempts < 1) throw unavailable();
            delete row.batchId;
            row.attempts--;
            yield* put(messages(current.queueUid), id, row);
            yield* put(due(current.queueUid), timeKey(row.visibleAt, id), true);
          } else if (row.attempts >= 1 + current.spec.maxRetries) {
            if (current.spec.deadLetterQueue) {
              const target = current.spec.deadLetterQueue.resourceUid,
                destination = yield* get<QueueState>(Q, target);
              if (destination?.phase !== "ready") throw unavailable();
              yield* addMessage(
                target,
                decode(row.body),
                at,
                at + destination.spec.deliveryDelaySeconds * 1000,
              );
              deadLetters++;
            }
            yield* removeMessage(current.queueUid, row);
          } else {
            const next = {
              ...row,
              visibleAt: at + current.spec.retryDelaySeconds * 1000,
              batchId: undefined,
            };
            yield* put(messages(current.queueUid), id, next);
            yield* put(due(current.queueUid), timeKey(next.visibleAt, id), true);
          }
        }
        if (kind === "not_invoked") {
          yield* cancelQueueBatch(current.queueUid, record.id);
        } else {
          yield* completeQueueBatch(
            current.queueUid,
            record.id,
            current.claimedAt ?? at,
            current.ids.length,
          );
          if (deadLetters > 0)
            yield* recordQueueOperation(current.queueUid, at, "dead_letter", deadLetters);
        }
        yield* remove(B, record.id);
        return true;
      });
      return completed;
    } catch {
      return false;
    }
  }
  async function dispatch(
    consumerUid: string,
  ): Promise<"delivered" | "empty" | "waiting" | "busy" | "unavailable"> {
    if (!identifier(consumerUid)) throw new TypeError("Invalid consumer UID");
    let name: string;
    try {
      const consumer = await store.transact(organization, () => get<ConsumerState>(C, consumerUid));
      if (consumer?.phase !== "ready") return "empty";
      if (port.canInvoke && !(await port.canInvoke(consumer.spec.worker.resourceUid)))
        return "unavailable";
      const uid = consumer.spec.queue.resourceUid;
      const queue = await store.transact(organization, () => get<QueueState>(Q, uid));
      if (queue?.phase !== "ready") return "empty";
      name = queue.name ?? (await port.queueName(uid));
      if (!name || name.length > 128) return "unavailable";
    } catch {
      return "unavailable";
    }
    let claim: { record: BatchRecord; rows: Message[] } | "empty" | "waiting" | "busy";
    try {
      claim = await store.transact(organization, function* () {
        const consumer = yield* get<ConsumerState>(C, consumerUid);
        if (consumer?.phase !== "ready") return "empty";
        const uid = consumer.spec.queue.resourceUid,
          queue = yield* get<QueueState>(Q, uid);
        if (queue?.phase !== "ready") return "empty";
        const active = yield* scan<BatchRecord>(
          B,
          consumerUid + ":",
          null,
          consumer.spec.maxConcurrency,
        );
        if (active.length >= consumer.spec.maxConcurrency) return "busy";
        yield* expirePage(uid, validNow(now), pageSize);
        const candidates = yield* scan<boolean>(due(uid), "", null, consumer.spec.maxBatchSize);
        const rows: Message[] = [];
        for (const candidate of candidates) {
          if (Number(candidate.key.slice(0, 16)) > validNow(now)) break;
          const row = yield* get<Message>(messages(uid), candidate.key.slice(17));
          if (row && (yield* expired(uid, row, validNow(now)))) yield* removeMessage(uid, row);
          else if (row) rows.push(row);
          else yield* remove(due(uid), candidate.key);
        }
        const firstRow = rows[0];
        if (!firstRow) return "empty";
        if (
          rows.length < consumer.spec.maxBatchSize &&
          validNow(now) < firstRow.visibleAt + consumer.spec.maxBatchTimeoutSeconds * 1000
        )
          return "waiting";
        const claimedAt = validNow(now);
        const id = consumerUid + ":batch-" + crypto.randomUUID(),
          token = crypto.randomUUID();
        const record: BatchRecord = {
          id,
          consumerUid,
          queueUid: uid,
          token,
          leaseUntil: claimedAt + leaseMs,
          claimedAt,
          generation: consumer.generation,
          spec: consumer.spec,
          ids: rows.map((r) => r.id),
          settled: [],
        };
        yield* openQueueBatch(uid, id, claimedAt);
        for (const row of rows) {
          row.attempts++;
          row.batchId = id;
          yield* put(messages(uid), row.id, row);
          yield* remove(due(uid), timeKey(row.visibleAt, row.id));
        }
        yield* put(B, id, record);
        return { record, rows };
      });
    } catch {
      return "unavailable";
    }
    if (typeof claim === "string") return claim;
    const { record, rows } = claim;
    let outcome: "ack" | "retry" | "not_invoked";
    try {
      const result = await port.invoke(
        record.spec.worker.resourceUid,
        batchObject(record, name, rows),
        record.token,
      );
      outcome = result === "not_invoked" ? result : "ack";
    } catch {
      outcome = "retry";
    }
    if ((await finalize(record, outcome)) && outcome !== "not_invoked") return "delivered";
    return "unavailable";
  }
  async function recover(consumerUid: string): Promise<{ recovered: number; pending: number }> {
    if (!identifier(consumerUid)) throw new TypeError("Invalid consumer UID");
    const batches = await activeBatches(consumerUid);
    let recovered = 0,
      pending = 0;
    for (const batch of batches) {
      if (validNow(now) < batch.leaseUntil) {
        pending++;
        continue;
      }
      let fenced = false;
      try {
        fenced = await port.retire(batch.token);
      } catch {}
      if (fenced && (await finalize(batch, "retry", true))) recovered++;
      else pending++;
    }
    return { recovered, pending };
  }
  async function collect(owner: string, uid: string): Promise<boolean> {
    if (owner !== organization || !identifier(uid)) throw new TypeError("Invalid queue scope");
    return store.transact(organization, () => expirePage(uid, validNow(now), pageSize));
  }
  async function exportPage(
    owner: string,
    uid: string,
    authorize: QueueAuthority,
    after: string | null = null,
    limit = 64,
  ): Promise<{
    messages: { id: string; timestampMillis: number; body: Uint8Array; attempts: number }[];
    cursor: string | null;
  }> {
    if (
      owner !== organization ||
      !identifier(uid) ||
      typeof authorize !== "function" ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      (after !== null && !identifier(after))
    )
      throw new TypeError("Invalid export request");
    const rows = await store.transact(organization, function* () {
      const grant = authorize("read");
      if (grant !== undefined) yield* grant;
      const state = yield* get<QueueState>(Q, uid);
      if (state?.phase !== "ready") throw unavailable();
      return yield* scan<Message>(messages(uid), "", after, limit);
    });
    return {
      messages: rows.map(({ value }) => ({
        id: value.id,
        timestampMillis: value.timestampMillis,
        body: decode(value.body),
        attempts: value.attempts,
      })),
      cursor: rows.length === limit ? (rows.at(-1)?.key ?? null) : null,
    };
  }
  return {
    queueTarget,
    consumerTarget,
    producer,
    dispatch,
    recover,
    collect,
    exportPage,
    async operationsPolicy(owner: string, uid: string) {
      if (owner !== organization) throw new Error("Invalid queue operations scope");
      return store.transact(owner, () => queueOperationsPolicy(uid));
    },
    async readOperations(owner: string, uid: string, from: number, to: number) {
      if (owner !== organization) throw new Error("Invalid queue operations scope");
      return readQueueOperations(store, organization, uid, from, to);
    },
    async closeOperations(
      owner: string,
      uid: string,
      minuteStart: number,
      cuts: readonly number[] = [],
    ) {
      if (owner !== organization || !Array.isArray(cuts) || cuts.length > 64)
        throw new Error("Invalid queue operations scope");
      return closeQueueOperations(store, organization, uid, minuteStart, [...cuts], now);
    },
  };
}
