import type { EventDelivery } from "./event-delivery.ts";
import { canonical, type Document, identifier, object } from "../core/json.ts";
import type {
  Action,
  Evidence,
  Form,
  Job,
  Observation,
  Operation,
  Resource,
  Target,
} from "../core/model.ts";
import { dependencyConflict, invalidSpec } from "../core/problem.ts";
import { get, put, remove, type Store, scan, type Transaction } from "../storage/transaction.ts";
import { cronMatches, nextCronMatch, parseCron } from "./cron-schedule.ts";

export const WORKER_CRON_TRIGGER_FORM =
  "https://edge.forms.takoform.com/forms/WorkerCronTrigger/1.0.0/";
export const MODULE_WORKER_FORM = "https://edge.forms.takoform.com/forms/ModuleWorker/1.0.0/";

export type CronEvent = { scheduledTime: number; cron: string };
export type ScheduledSelection = {
  isCurrent: () => Promise<boolean>;
  invoke: (event: CronEvent, signal: AbortSignal, runId: string) => Promise<EventDelivery>;
};
export type CronTargetOptions = {
  store: Store;
  organization: string;
  select: (workerUid: string) => Promise<ScheduledSelection | null>;
  /** Must resolve true only after this invocation is physically stopped or fenced. */
  retire: (runId: string, workerUid: string) => Promise<boolean>;
  onFailure?: (workerUid: string, event: CronEvent, error: unknown) => void | Promise<void>;
  now?: () => number;
  runLeaseMs?: number;
};

type Schedule = {
  uid: string;
  workerUid: string;
  cron: string;
  generation: number;
  effectiveAfter: number;
  deleting: boolean;
};
type Due = {
  uid: string;
  workerUid: string;
  cron: string;
  scheduledTime: number;
  status: "pending" | "running" | "succeeded" | "failed" | "cancelled";
  runId?: string;
  leaseUntil?: number;
  attempt: number;
};
type Receipt = { fingerprint: string; result?: Evidence };
const SCHEDULE = "worker-cron-schedule";
const DUE = "worker-cron-due";
const WATERMARK = "worker-cron-evaluated-through";
const PENDING = "worker-cron-pending";
const RUNNING = "worker-cron-running";
const CURSOR = "worker-cron-cursor";
const RECEIPT = "worker-cron-operation";
const RETIRED = "worker-cron-retired";
const ADMISSION = "worker-cron-slot";
const OWNED_SLOTS = "worker-cron-owned-slot";
const ADMISSION_RESOURCES = "worker-cron-admitted-resource";
const MAX_SCHEDULES = 4096;
const PAGE = 256;
const MAX_DRAIN = 256;
const activeRuns = new Map<string, AbortController>();
const activeKey = (organization: string, runId: string) => `${organization}/${runId}`;

function* collect<T>(
  bucket: string,
  prefix: string,
  max: number,
): Transaction<{ key: string; value: T }[]> {
  const rows: { key: string; value: T }[] = [];
  let after: string | null = null;
  while (rows.length < max) {
    const limit = Math.min(PAGE, max - rows.length);
    const page: { key: string; value: T }[] = yield* scan<T>(bucket, prefix, after, limit);
    rows.push(...page);
    if (page.length < limit) break;
    after = page.at(-1)?.key ?? null;
    if (!after) break;
  }
  return rows;
}

export function validateCronTriggerSpec(
  spec: Document,
  privateNames: readonly string[],
  prior: Document | null,
): { spec: Document; references: { uid: string; forms: readonly string[] }[] } {
  if (
    privateNames.length ||
    !object(spec) ||
    Object.keys(spec).length !== 2 ||
    !object(spec.worker) ||
    Object.keys(spec.worker).length !== 1 ||
    !identifier(spec.worker.resourceUid) ||
    typeof spec.cron !== "string" ||
    !parseCron(spec.cron)
  )
    return invalidSpec();
  if (prior) {
    if (
      !object(prior) ||
      !object(prior.worker) ||
      prior.worker.resourceUid !== spec.worker.resourceUid
    )
      return invalidSpec();
  }
  return {
    spec: { worker: { resourceUid: spec.worker.resourceUid }, cron: spec.cron },
    references: [{ uid: spec.worker.resourceUid, forms: [MODULE_WORKER_FORM] }],
  };
}

function specSlot(spec: Document | null | undefined): { workerUid: string; cron: string } | null {
  if (
    !spec ||
    !object(spec.worker) ||
    !identifier(spec.worker.resourceUid) ||
    typeof spec.cron !== "string"
  )
    return null;
  return { workerUid: spec.worker.resourceUid, cron: spec.cron };
}

function slotKey(slot: { workerUid: string; cron: string }) {
  const cron = Array.from(slot.cron, (char) =>
    char.charCodeAt(0).toString(16).padStart(2, "0"),
  ).join("");
  return `${slot.workerUid}:${cron}`;
}

function* admitCron(resource: Resource, action: Action): Transaction<void> {
  if (action === "delete") return;
  const alreadyReserved = yield* get<boolean>(ADMISSION_RESOURCES, resource.uid);
  if (!alreadyReserved) {
    const admitted = yield* collect<boolean>(ADMISSION_RESOURCES, "", MAX_SCHEDULES + 1);
    if (admitted.length >= MAX_SCHEDULES) dependencyConflict();
    yield* put(ADMISSION_RESOURCES, resource.uid, true);
  }
  const slot = specSlot(resource.spec);
  if (!slot) invalidSpec();
  const key = slotKey(slot);
  const owner = yield* get<string>(ADMISSION, key);
  if (owner && owner !== resource.uid) dependencyConflict();
  yield* put(ADMISSION, key, resource.uid);
  yield* put(OWNED_SLOTS, `${resource.uid}:${key}`, key);
}

function* releaseSlot(uid: string, slot: { workerUid: string; cron: string }): Transaction<void> {
  const key = slotKey(slot);
  if ((yield* get<string>(ADMISSION, key)) === uid) yield* remove(ADMISSION, key);
  yield* remove(OWNED_SLOTS, `${uid}:${key}`);
  if (!(yield* scan(OWNED_SLOTS, `${uid}:`, null, 1)).length)
    yield* remove(ADMISSION_RESOURCES, uid);
}

function* releaseOtherSlots(
  uid: string,
  keep: { workerUid: string; cron: string } | null,
): Transaction<void> {
  const keepKey = keep ? slotKey(keep) : null;
  const entries = yield* collect<string>(OWNED_SLOTS, `${uid}:`, MAX_SCHEDULES);
  for (const { key, value } of entries) {
    if (value === keepKey) continue;
    if ((yield* get<string>(ADMISSION, value)) === uid) yield* remove(ADMISSION, value);
    yield* remove(OWNED_SLOTS, key);
  }
  if (keep) yield* put(ADMISSION_RESOURCES, uid, true);
  else yield* remove(ADMISSION_RESOURCES, uid);
}

function* finishCron(resource: Resource, op: Operation): Transaction<void> {
  const attempted = specSlot(resource.spec);
  const confirmed = specSlot(resource.confirmed?.spec);
  if (op.status === "succeeded") {
    if (op.action === "delete") {
      yield* releaseOtherSlots(resource.uid, null);
      return;
    }
    if (attempted) {
      yield* put(ADMISSION, slotKey(attempted), resource.uid);
      yield* put(OWNED_SLOTS, `${resource.uid}:${slotKey(attempted)}`, slotKey(attempted));
    }
    yield* releaseOtherSlots(resource.uid, attempted);
    return;
  }

  if (op.status !== "failed" || op.action === "delete" || !attempted || op.effect !== "none")
    return;
  const stored = yield* get<{ unresolved?: string[]; stagedRefs?: string[] }>(
    "resource",
    resource.uid,
  );
  const provenNeverEstablished =
    !resource.confirmed &&
    resource.phase === "error" &&
    resource.lastOperation === op.id &&
    !stored?.unresolved?.length &&
    !stored?.stagedRefs?.length;
  if (!provenNeverEstablished && !confirmed) return;
  if (confirmed && slotKey(confirmed) === slotKey(attempted)) return;
  yield* releaseSlot(resource.uid, attempted);
}

export const workerCronTriggerForm: Form = {
  form: WORKER_CRON_TRIGGER_FORM,
  update: true,
  privateInputs: false,
  interfaces: [],
  listed: false,
  validate: validateCronTriggerSpec,
  admit: admitCron,
  finish: finishCron,
};

function dueKey(uid: string, time: number, cron: string) {
  return `${uid}/${String(time).padStart(16, "0")}/${cronIdentity(cron)}`;
}
function cronIdentity(cron: string) {
  return Array.from(cron, (char) => char.charCodeAt(0).toString(16).padStart(2, "0")).join("");
}
function observation(cron: string | null, at: number, ready = true): Observation {
  const next = ready && cron ? nextCronMatch(cron, at) : null;
  return {
    observed: {
      ...(ready && cron ? { cron } : {}),
      timezone: "UTC",
      scheduleReady: ready,
      ...(next === null
        ? {}
        : { nextMatchAt: new Date(next).toISOString().replace(":00.000Z", ":00Z") }),
    },
    output: {},
    observedAt: new Date(at).toISOString(),
  };
}

/**
 * Persist matching ticks before dispatch. Each invocation reselects the active
 * deployment immediately before calling its scheduled handler. Repeated ticks
 * and restart recovery share the durable (trigger, cron, minute) receipt.
 */
// The scheduler's next alarm only needs existence. A periodic probe must
// not evaluate every schedule or disturb pending or running deliveries.
export function* hasCronWork(): Transaction<boolean> {
  for (const table of [SCHEDULE, PENDING, RUNNING]) {
    if ((yield* scan(table, "", null, 1)).length) return true;
  }
  return false;
}

export async function processCronTick(
  options: CronTargetOptions,
  scheduledTime: number,
  maxInvocations = 128,
): Promise<{ recorded: number; invoked: number; failed: number }> {
  const { store, organization, select, retire, now = Date.now, runLeaseMs = 60_000 } = options;
  if (
    !identifier(organization) ||
    !Number.isSafeInteger(scheduledTime) ||
    scheduledTime < 0 ||
    scheduledTime % 60_000 !== 0 ||
    !Number.isSafeInteger(maxInvocations) ||
    maxInvocations < 1 ||
    maxInvocations > 256 ||
    !Number.isSafeInteger(runLeaseMs) ||
    runLeaseMs < 1_000 ||
    runLeaseMs > 900_000
  )
    throw new TypeError("Invalid cron tick");

  let recorded = 0;
  let invoked = 0;
  let failed = 0;
  recorded = await store.transact(organization, function* (): Transaction<number> {
    const schedules = yield* collect<Schedule>(SCHEDULE, "", MAX_SCHEDULES + 1);
    if (schedules.length > MAX_SCHEDULES)
      throw new Error("Cron schedule capacity invariant exceeded; refusing partial tick");
    let count = 0;
    for (const { value: schedule } of schedules) {
      const parsed = parseCron(schedule.cron);
      if (
        schedule.deleting ||
        scheduledTime <= schedule.effectiveAfter ||
        !parsed ||
        !cronMatches(parsed, scheduledTime)
      )
        continue;
      const key = dueKey(schedule.uid, scheduledTime, schedule.cron);
      const watermark = (yield* get<number>(WATERMARK, schedule.uid)) ?? -1;
      if (scheduledTime <= watermark) continue;
      if (yield* get<Due>(DUE, key)) {
        yield* put(WATERMARK, schedule.uid, scheduledTime);
        continue;
      }
      yield* put(WATERMARK, schedule.uid, scheduledTime);
      yield* put(DUE, key, {
        uid: schedule.uid,
        workerUid: schedule.workerUid,
        cron: schedule.cron,
        scheduledTime,
        status: "pending",
        attempt: 0,
      } satisfies Due);
      yield* put(PENDING, key, true);
      count += 1;
    }
    return count;
  });

  let dispatched = 0;
  let cursor = await store.transact(organization, () => get<string>(CURSOR, "pending"));
  let scanned = 0;
  let selectionChecks = 0;
  while (
    scanned < MAX_SCHEDULES &&
    dispatched < maxInvocations &&
    selectionChecks < maxInvocations
  ) {
    const page = await store.transact(organization, () =>
      scan<boolean>(PENDING, "", cursor, Math.min(PAGE, MAX_SCHEDULES - scanned)),
    );
    if (!page.length) {
      if (cursor !== null) {
        cursor = null;
        await store.transact(organization, function* () {
          yield* remove(CURSOR, "pending");
        });
        break;
      }
      break;
    }
    for (const { key } of page) {
      if (
        scanned >= MAX_SCHEDULES ||
        selectionChecks >= maxInvocations ||
        dispatched >= maxInvocations
      )
        break;
      cursor = key;
      scanned += 1;
      const value = await store.transact(organization, () => get<Due>(DUE, key));
      if (value?.status !== "pending") continue;
      if (value.scheduledTime > scheduledTime) continue;
      selectionChecks += 1;
      let selection: ScheduledSelection | null;
      try {
        selection = await select(value.workerUid);
      } catch {
        continue;
      }
      if (!selection) continue;
      try {
        if (!(await selection.isCurrent())) continue;
      } catch {
        continue;
      }
      const runId = `${value.uid}:${value.scheduledTime}:${cronIdentity(value.cron)}:${value.attempt + 1}`;
      const controller = new AbortController();
      activeRuns.set(activeKey(organization, runId), controller);
      const claimed = await store.transact(organization, function* () {
        const latest = yield* get<Due>(DUE, key);
        if (latest?.status !== "pending") return false;
        const current = yield* get<Schedule>(SCHEDULE, latest.uid);
        if (!current || current.deleting) {
          latest.status = "cancelled";
          yield* put(DUE, key, latest);
          yield* remove(PENDING, key);
          return false;
        }
        latest.status = "running";
        latest.runId = runId;
        latest.leaseUntil = now() + runLeaseMs;
        latest.attempt += 1;
        yield* put(DUE, key, latest);
        yield* remove(PENDING, key);
        yield* put(RUNNING, key, true);
        return true;
      });
      if (!claimed) {
        activeRuns.delete(activeKey(organization, runId));
        continue;
      }
      dispatched += 1;
      if (controller.signal.aborted) {
        await store.transact(organization, function* () {
          const latest = yield* get<Due>(DUE, key);
          if (latest?.runId === runId && latest.status === "running") {
            latest.status = "cancelled";
            delete latest.leaseUntil;
            yield* put(DUE, key, latest);
            yield* remove(RUNNING, key);
          }
        });
        activeRuns.delete(activeKey(organization, runId));
        continue;
      }
      try {
        let result: EventDelivery = undefined;
        let failure: { error: unknown } | null = null;
        try {
          result = await selection.invoke(
            { scheduledTime: value.scheduledTime, cron: value.cron },
            controller.signal,
            runId,
          );
        } catch (error) {
          failure = { error };
        }
        if (result === "not_invoked") {
          // No handler ran. Keep this exact recorded match. A storage
          // failure must not be reclassified as an application exception.
          await store.transact(organization, () => restoreMatch(key, runId));
        } else {
          await store.transact(organization, function* () {
            const latest = yield* get<Due>(DUE, key);
            if (latest?.runId === runId && latest.status === "running") {
              yield* remove(RUNNING, key);
              yield* remove(DUE, key);
            }
          });
          if (!failure) invoked++;
          else {
            failed++;
            try {
              await options.onFailure?.(
                value.workerUid,
                { scheduledTime: value.scheduledTime, cron: value.cron },
                failure.error,
              );
            } catch {
              // Diagnostics must not change delivery state or reach an HTTP response.
            }
          }
        }
      } finally {
        activeRuns.delete(activeKey(organization, runId));
      }
      if (
        scanned >= MAX_SCHEDULES ||
        dispatched >= maxInvocations ||
        selectionChecks >= maxInvocations
      )
        break;
    }
    if (cursor !== null)
      await store.transact(organization, function* () {
        yield* put(CURSOR, "pending", cursor);
      });
  }

  // A prior process may have disappeared after persisting `running`. Never
  // redeliver until the old execution is authoritatively stopped or fenced.
  const running = await store.transact(organization, () =>
    collect<boolean>(RUNNING, "", MAX_SCHEDULES),
  );
  for (const { key } of running) {
    const value = await store.transact(organization, () => get<Due>(DUE, key));
    if (!value) continue;
    if (value.status !== "running" || (value.leaseUntil ?? Infinity) > now() || !value.runId)
      continue;
    let stopped = false;
    try {
      stopped = await retire(value.runId, value.workerUid);
    } catch {
      stopped = false;
    }
    if (!stopped) continue;
    const previousRun = value.runId;
    await store.transact(organization, () => restoreMatch(key, previousRun));
  }
  return { recorded, invoked, failed };
}

function* restoreMatch(key: string, runId: string): Transaction<void> {
  const latest = yield* get<Due>(DUE, key);
  if (latest?.status !== "running" || latest.runId !== runId) return;
  delete latest.runId;
  delete latest.leaseUntil;
  const schedule = yield* get<Schedule>(SCHEDULE, latest.uid);
  latest.status = !schedule || schedule.deleting ? "cancelled" : "pending";
  if (latest.status === "pending") yield* put(PENDING, key, true);
  yield* put(DUE, key, latest);
  yield* remove(RUNNING, key);
}

export function createCronTarget(options: CronTargetOptions): Target {
  const { store, organization, now = Date.now, retire } = options;
  if (!identifier(organization)) throw new TypeError("Invalid cron target organization");

  async function drain(uid: string): Promise<boolean> {
    const prefix = `${uid}/`;
    const [pending, running] = await store.transact(organization, function* () {
      return [
        yield* collect<boolean>(PENDING, prefix, MAX_DRAIN + 1),
        yield* collect<boolean>(RUNNING, prefix, MAX_DRAIN + 1),
      ] as const;
    });
    for (const { key } of pending) {
      await store.transact(organization, function* () {
        const latest = yield* get<Due>(DUE, key);
        if (latest?.status === "pending") {
          latest.status = "cancelled";
          yield* put(DUE, key, latest);
          yield* remove(PENDING, key);
        }
      });
    }
    for (const { key } of running) {
      const value = await store.transact(organization, () => get<Due>(DUE, key));
      if (value?.status === "running" && value.runId) {
        activeRuns.get(activeKey(organization, value.runId))?.abort();
        let stopped = false;
        try {
          stopped = await retire(value.runId, value.workerUid);
        } catch {
          stopped = false;
        }
        if (!stopped) return false;
        await store.transact(organization, function* () {
          const latest = yield* get<Due>(DUE, key);
          if (latest?.status === "running" && latest.runId === value.runId) {
            latest.status = "cancelled";
            delete latest.leaseUntil;
            yield* put(DUE, key, latest);
            yield* remove(RUNNING, key);
          }
        });
      }
    }
    return pending.length + running.length <= MAX_DRAIN;
  }

  async function retireSchedule(uid: string, at: number): Promise<boolean> {
    return store.transact(organization, function* () {
      const schedule = yield* get<Schedule>(SCHEDULE, uid);
      if (!schedule) return true;
      if (!schedule.deleting) return false;
      const prefix = `${uid}/`;
      if (
        (yield* scan(PENDING, prefix, null, 1)).length ||
        (yield* scan(RUNNING, prefix, null, 1)).length
      )
        return false;
      const due = yield* collect<Due>(DUE, prefix, MAX_DRAIN + 1);
      for (const row of due) yield* remove(DUE, row.key);
      if (due.length > MAX_DRAIN) return false;
      yield* put(RETIRED, uid, {
        generation: schedule.generation,
        retiredAt: new Date(at).toISOString(),
        lastScheduledTime: (yield* get<number>(WATERMARK, uid)) ?? null,
      });
      yield* remove(SCHEDULE, uid);
      yield* remove(WATERMARK, uid);
      return true;
    });
  }

  async function apply(input: Job, mode: "execute" | "reconcile" | "fence"): Promise<Evidence> {
    const job = structuredClone(input);
    if (
      job.organization !== organization ||
      job.form !== WORKER_CRON_TRIGGER_FORM ||
      !identifier(job.resourceUid) ||
      !identifier(job.operationId) ||
      !Number.isSafeInteger(job.generation) ||
      job.generation < 1 ||
      (job.action !== "create" && job.action !== "update" && job.action !== "delete")
    )
      throw new Error("Invalid cron operation");
    const fingerprint = canonical(job);
    const at = now();
    if (!Number.isSafeInteger(at) || at < 0) throw new Error("Invalid cron clock");
    const result = await store.transact(organization, function* (): Transaction<
      "drain" | Evidence
    > {
      const prior = yield* get<Receipt>(RECEIPT, job.operationId);
      if (prior) {
        if (prior.fingerprint !== fingerprint)
          throw new Error("Conflicting cron operation receipt");
        return prior.result ?? "drain";
      }
      const current = yield* get<Schedule>(SCHEDULE, job.resourceUid);
      if (mode !== "execute") {
        if (mode === "fence") {
          const failed: Evidence = {
            status: "failed",
            fenced: true,
            effect: "none",
            code: "backend_unavailable",
          };
          yield* put(RECEIPT, job.operationId, { fingerprint, result: failed });
          return failed;
        }
        return { status: "unknown" };
      }
      if (current && job.generation <= current.generation) {
        const failed: Evidence = {
          status: "failed",
          fenced: true,
          effect: "none",
          code: "backend_unavailable",
        };
        yield* put(RECEIPT, job.operationId, { fingerprint, result: failed });
        return failed;
      }
      if (job.action === "delete") {
        if (!current) {
          const done: Evidence = {
            status: "succeeded",
            observation: observation(null, at, false),
          };
          yield* put(RETIRED, job.resourceUid, {
            generation: job.generation,
            retiredAt: new Date(at).toISOString(),
            lastScheduledTime: null,
          });
          yield* put(RECEIPT, job.operationId, { fingerprint, result: done });
          return done;
        }
        current.generation = job.generation;
        current.deleting = true;
        yield* put(SCHEDULE, job.resourceUid, current);
        const rows = yield* collect<boolean>(PENDING, `${job.resourceUid}/`, MAX_DRAIN);
        for (const row of rows) {
          const due = yield* get<Due>(DUE, row.key);
          if (due?.status !== "pending") continue;
          due.status = "cancelled";
          yield* put(DUE, row.key, due);
          yield* remove(PENDING, row.key);
        }
        yield* put(RECEIPT, job.operationId, { fingerprint });
        return "drain";
      }
      const checked = validateCronTriggerSpec(
        job.spec,
        [],
        current ? { worker: { resourceUid: current.workerUid } } : null,
      );
      const spec = checked.spec;
      const workerUid = (spec.worker as Document).resourceUid as string;
      const schedules = yield* collect<Schedule>(SCHEDULE, "", MAX_SCHEDULES);
      const conflict = schedules.some(
        ({ value }) =>
          value.uid !== job.resourceUid &&
          value.workerUid === workerUid &&
          value.cron === spec.cron,
      );
      if (conflict) {
        const failed: Evidence = {
          status: "failed",
          fenced: true,
          effect: "none",
          code: "dependency_conflict",
        };
        yield* put(RECEIPT, job.operationId, { fingerprint, result: failed });
        return failed;
      }
      if (!current && schedules.length >= MAX_SCHEDULES) {
        const failed: Evidence = {
          status: "failed",
          fenced: true,
          effect: "none",
          code: "backend_unavailable",
        };
        yield* put(RECEIPT, job.operationId, { fingerprint, result: failed });
        return failed;
      }
      const next: Schedule = {
        uid: job.resourceUid,
        workerUid,
        cron: spec.cron as string,
        generation: job.generation,
        effectiveAfter: at,
        deleting: false,
      };
      yield* put(SCHEDULE, job.resourceUid, next);
      const done: Evidence = { status: "succeeded", observation: observation(next.cron, at) };
      yield* put(RECEIPT, job.operationId, { fingerprint, result: done });
      return done;
    });
    if (typeof result === "object") return result;
    if (result === "drain") {
      const drained = await drain(job.resourceUid);
      if (!drained) return { status: "unknown" };
      if (!(await retireSchedule(job.resourceUid, at))) return { status: "unknown" };
      const done: Evidence = {
        status: "succeeded",
        observation: observation(null, at, false),
      };
      await store.transact(organization, function* () {
        const prior = yield* get<Receipt>(RECEIPT, job.operationId);
        if (prior?.fingerprint === fingerprint) {
          prior.result = done;
          yield* put(RECEIPT, job.operationId, prior);
        }
      });
      return done;
    }
    return result;
  }

  return {
    execute: (job, inputs) => {
      if (Object.keys(inputs).length) throw new Error("Unexpected cron private inputs");
      return apply(job, "execute");
    },
    reconcile: (job) => apply(job, "reconcile"),
    fence: (job) => apply(job, "fence"),
    async observe(owner: string, resource: Resource): Promise<Observation> {
      if (owner !== organization || resource.form !== WORKER_CRON_TRIGGER_FORM)
        throw new Error("Invalid cron observation scope");
      const value = await store.transact(organization, () => get<Schedule>(SCHEDULE, resource.uid));
      if (!value || value.deleting) return observation(null, now(), false);
      return observation(value.cron, now());
    },
  } satisfies Target;
}
