import { identifier } from "../core/json.ts";
import type { Evidence, Job, Target } from "../core/model.ts";
import { get, put, remove, scan, type Store, type Transaction } from "../storage/transaction.ts";
import { AT_LEAST_ONCE_QUEUE_FORM, QUEUE_CONSUMER_FORM } from "./queue-forms.ts";
import { DURABLE_WORKFLOW_FORM } from "./workflow-forms.ts";
import { WORKER_CRON_TRIGGER_FORM } from "./cron-runtime.ts";

type Kind = "queue" | "consumer" | "workflow";
type Registry = { generation: number; kind: Kind; active: boolean; operationId: string };
type Active = { generation: number; kind: Kind };
type Clock = { lastMinute: number; cursor: string | null; preferCron: boolean };
type CronIntent = { uid: string; generation: number; minute: number; seeded: boolean };
const REGISTRY = "edge-event-scheduler-v1:registry";
const ACTIVE = "edge-event-scheduler-v1:active";
const CLOCK = "edge-event-scheduler-v1:clock";
const CRON_INTENT = "edge-event-scheduler-v1:cron-intent";
const CLOCK_KEY = "state";
const MINUTE_MS = 60_000;

export type EventSchedulerHandlers = {
  queue: (uid: string) => Promise<void>;
  consumer: (uid: string) => Promise<void>;
  workflow: (uid: string) => Promise<void>;
  /** UTC Unix epoch milliseconds aligned to a whole minute. */
  cron: (minute: number) => Promise<void>;
};
export type EventSchedulerOptions = {
  organization: string;
  store: Store;
  now?: () => number;
  handlers: EventSchedulerHandlers;
};
export type EventTickResult = {
  cronAttempted: number;
  cronAdvanced: number;
  resourceAttempted: number;
  resourceSucceeded: number;
  failed: number;
};

function kind(form: string): Kind | null {
  if (form === AT_LEAST_ONCE_QUEUE_FORM) return "queue";
  if (form === QUEUE_CONSUMER_FORM) return "consumer";
  if (form === DURABLE_WORKFLOW_FORM) return "workflow";
  return null;
}

/**
 * A durable wake-up registry. Handlers own actual delivery and recovery; this
 * class never calls them on management reads or inside a Store transaction.
 */
export function createEventScheduler(options: EventSchedulerOptions) {
  const { organization, store, handlers, now = Date.now } = options;
  if (
    !identifier(organization) ||
    !store ||
    !handlers ||
    [handlers.queue, handlers.consumer, handlers.workflow, handlers.cron].some(
      (fn) => typeof fn !== "function",
    )
  )
    throw new TypeError("Invalid event scheduler");

  function* record(job: Job, selected: Kind): Transaction<void> {
    const prior = yield* get<Registry>(REGISTRY, job.resourceUid);
    if (prior && job.generation < prior.generation) return;
    // A generation belongs to one management operation. An out-of-order
    // different operation at the same generation cannot change its outcome.
    if (prior && job.generation === prior.generation) return;
    const active = job.action !== "delete";
    const next: Registry = {
      generation: job.generation,
      kind: selected,
      active,
      operationId: job.operationId,
    };
    yield* put(REGISTRY, job.resourceUid, next);
    if (active)
      yield* put(ACTIVE, job.resourceUid, {
        generation: job.generation,
        kind: selected,
      } satisfies Active);
    else yield* remove(ACTIVE, job.resourceUid);
  }
  async function prepareCron(job: Job): Promise<void> {
    if (
      job.organization !== organization ||
      !identifier(job.operationId) ||
      !identifier(job.resourceUid) ||
      !Number.isSafeInteger(job.generation) ||
      job.generation < 1
    )
      throw new Error("Invalid Cron operation");
    const minute = currentMinute();
    await store.transact(organization, function* () {
      const previous = yield* get<CronIntent>(CRON_INTENT, job.operationId);
      if (previous) {
        if (previous.uid !== job.resourceUid || previous.generation !== job.generation)
          throw new Error("Conflicting Cron intent");
        return;
      }
      yield* put(CRON_INTENT, job.operationId, {
        uid: job.resourceUid,
        generation: job.generation,
        minute,
        seeded: false,
      } satisfies CronIntent);
    });
  }
  async function index(job: Job, result: Evidence): Promise<Evidence> {
    const selected = kind(job.form);
    const cron = job.form === WORKER_CRON_TRIGGER_FORM && job.action !== "delete";
    if (cron && result.status === "failed") {
      try {
        await store.transact(organization, () => remove(CRON_INTENT, job.operationId));
      } catch {
        return { status: "unknown" };
      }
    }
    if (result.status !== "succeeded" || (selected === null && !cron)) return result;
    if (
      job.organization !== organization ||
      !identifier(job.resourceUid) ||
      !identifier(job.operationId) ||
      !Number.isSafeInteger(job.generation) ||
      job.generation < 1
    )
      throw new Error("Invalid scheduler job");
    try {
      if (selected !== null) await store.transact(organization, () => record(job, selected));
      if (cron) {
        const fallback = currentMinute();
        await store.transact(organization, function* () {
          const intent = yield* get<CronIntent>(CRON_INTENT, job.operationId);
          if (intent && (intent.uid !== job.resourceUid || intent.generation !== job.generation))
            throw new Error("Conflicting Cron intent");
          if (intent?.seeded) return;
          const minute = intent?.minute ?? fallback;
          const state = yield* get<Clock>(CLOCK, CLOCK_KEY);
          if (!state)
            yield* put(CLOCK, CLOCK_KEY, {
              lastMinute: minute,
              cursor: null,
              preferCron: true,
            } satisfies Clock);
          else if (state.lastMinute > minute) {
            state.lastMinute = minute;
            yield* put(CLOCK, CLOCK_KEY, state);
          }
          yield* put(CRON_INTENT, job.operationId, {
            uid: job.resourceUid,
            generation: job.generation,
            minute,
            seeded: true,
          } satisfies CronIntent);
        });
      }
      return result;
    } catch {
      return { status: "unknown" };
    }
  }
  function wrap(target: Target): Target {
    if (
      !target ||
      typeof target.execute !== "function" ||
      typeof target.reconcile !== "function" ||
      typeof target.observe !== "function"
    )
      throw new TypeError("Invalid target");
    async function run(
      job: Job,
      method: "execute" | "reconcile" | "fence",
      inputs?: Record<string, string>,
    ): Promise<Evidence> {
      if (!kind(job.form) && job.form !== WORKER_CRON_TRIGGER_FORM) {
        if (method === "execute") return target.execute(job, inputs ?? {});
        if (method === "fence") return target.fence?.(job) ?? { status: "unknown" };
        return target.reconcile(job);
      }
      if (
        method === "execute" &&
        job.form === WORKER_CRON_TRIGGER_FORM &&
        job.action !== "delete"
      ) {
        try {
          await prepareCron(job);
        } catch {
          return { status: "unknown" };
        }
      }
      let result: Evidence;
      try {
        result =
          method === "execute"
            ? await target.execute(job, inputs ?? {})
            : method === "fence"
              ? await (target.fence?.(job) ?? target.reconcile(job))
              : await target.reconcile(job);
      } catch (error) {
        if (method === "reconcile") throw error;
        // A lost target reply is reconciled by the original operation ID. If
        // reconciliation is unavailable, leave the Host operation pending.
        try {
          result = await target.reconcile(job);
        } catch {
          return { status: "unknown" };
        }
      }
      return index(job, result);
    }
    return {
      execute: (job, inputs) => run(job, "execute", inputs),
      reconcile: (job) => run(job, "reconcile"),
      ...(target.fence ? { fence: (job: Job) => run(job, "fence") } : {}),
      observe: (owner, resource) => target.observe(owner, resource),
    };
  }
  function currentMinute(): number {
    const value = now();
    if (!Number.isSafeInteger(value) || value < 0) throw new TypeError("Invalid scheduler clock");
    return Math.floor(value / MINUTE_MS) * MINUTE_MS;
  }
  function* initialized(minute: number): Transaction<Clock> {
    const prior = yield* get<Clock>(CLOCK, CLOCK_KEY);
    if (prior) return prior;
    const initial: Clock = { lastMinute: minute - MINUTE_MS, cursor: null, preferCron: true };
    yield* put(CLOCK, CLOCK_KEY, initial);
    return initial;
  }
  async function nextMinute(minute: number): Promise<number | null> {
    return store.transact(organization, function* () {
      const state = yield* initialized(minute),
        candidate = state.lastMinute + MINUTE_MS;
      return candidate <= minute ? candidate : null;
    });
  }
  async function advanceMinute(minute: number): Promise<boolean> {
    return store.transact(organization, function* () {
      const state = yield* get<Clock>(CLOCK, CLOCK_KEY);
      if (!state) throw new Error("Missing scheduler clock");
      // No transaction spans the external callback. Registration may have
      // rewound the cursor in the meantime. Never skip that newly due work.
      if (state.lastMinute !== minute - MINUTE_MS) return false;
      state.lastMinute = minute;
      yield* put(CLOCK, CLOCK_KEY, state);
      return true;
    });
  }
  async function nextActive(): Promise<{ uid: string; value: Active } | null> {
    return store.transact(organization, function* () {
      const state = yield* get<Clock>(CLOCK, CLOCK_KEY);
      if (!state) throw new Error("Missing scheduler clock");
      let [row] = yield* scan<Active>(ACTIVE, "", state.cursor, 1);
      if (!row) [row] = yield* scan<Active>(ACTIVE, "", null, 1);
      if (!row) return null;
      state.cursor = row.key;
      yield* put(CLOCK, CLOCK_KEY, state);
      return { uid: row.key, value: row.value };
    });
  }
  async function stillActive(uid: string, entry: Active): Promise<boolean> {
    return store.transact(organization, function* () {
      const state = yield* get<Registry>(REGISTRY, uid);
      return (
        state?.active === true && state.generation === entry.generation && state.kind === entry.kind
      );
    });
  }
  async function tick(input: { limit?: number } = {}): Promise<EventTickResult> {
    const limit = input.limit ?? 64;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256)
      throw new TypeError("Invalid tick limit");
    const minute = currentMinute();
    const preference = await store.transact(organization, function* () {
      const state = yield* initialized(minute),
        prefer = state.preferCron;
      state.preferCron = !prefer;
      yield* put(CLOCK, CLOCK_KEY, state);
      return prefer;
    });
    const due = (await nextMinute(minute)) !== null;
    const active =
      (await store.transact(organization, () => scan<Active>(ACTIVE, "", null, 1))).length > 0;
    let cronBudget: number, resourceBudget: number;
    if (due && active) {
      cronBudget = limit === 1 ? (preference ? 1 : 0) : Math.ceil(limit / 2);
      resourceBudget = limit - cronBudget;
    } else {
      cronBudget = due ? limit : 0;
      resourceBudget = active ? limit - cronBudget : 0;
    }
    const result: EventTickResult = {
      cronAttempted: 0,
      cronAdvanced: 0,
      resourceAttempted: 0,
      resourceSucceeded: 0,
      failed: 0,
    };
    for (let i = 0; i < cronBudget; i++) {
      const next = await nextMinute(minute);
      if (next === null) break;
      result.cronAttempted++;
      try {
        await handlers.cron(next);
        if (!(await advanceMinute(next))) break;
        result.cronAdvanced++;
      } catch {
        result.failed++;
        break;
      }
    }
    const visited = new Set<string>();
    for (let i = 0; i < resourceBudget; i++) {
      const row = await nextActive();
      if (!row || visited.has(row.uid)) break;
      visited.add(row.uid);
      if (!(await stillActive(row.uid, row.value))) continue;
      result.resourceAttempted++;
      try {
        await handlers[row.value.kind](row.uid);
        result.resourceSucceeded++;
      } catch {
        result.failed++;
      }
    }
    return result;
  }
  /** Local read only. The private wake owner sets its resource polling
   * cadence and the scheduling clock stays inside the event Store. */
  async function wakePlan(hasCronWork: () => Transaction<boolean>) {
    const minute = currentMinute();
    return store.transact(organization, function* () {
      const resources = (yield* scan(ACTIVE, "", null, 1)).length > 0;
      if (!(yield* hasCronWork())) return { resources, cronAt: null };
      const clock = yield* get<Clock>(CLOCK, CLOCK_KEY);
      return { resources, cronAt: clock ? clock.lastMinute + MINUTE_MS : minute };
    });
  }
  return { wrap, tick, wakePlan };
}
