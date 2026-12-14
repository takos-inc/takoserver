import {
  WorkflowBudgetUnavailable,
  sameAttempt,
  validPermit,
  workflowAdmission,
  type WorkflowBudget,
  type WorkflowBudgetFor,
  type WorkflowBudgetMode,
  selectWorkflowBudget,
} from "./workflow-admission.ts";
import type { Evidence, Job, Resource, Target } from "../core/model.ts";
import { canonical, identifier } from "../core/json.ts";
import { get, put, remove, scan, type Store, type Transaction } from "../storage/transaction.ts";
import {
  dataDocument,
  documentBytes,
  exactInput,
  positional,
  scalarString,
  workflowError,
  type DataDocument,
} from "./workflow-input.ts";
import {
  DURABLE_WORKFLOW_FORM,
  emptyWorkflowCounts,
  workflowObservation,
  type WorkflowSpec,
  type WorkflowStatus,
} from "./workflow-forms.ts";
import {
  closeWorkflowMeter,
  openWorkflowMeter,
  readWorkflowMeter,
  recordWorkflowMeter,
  retireWorkflowMeter,
  type WorkflowMeterBoundary,
  type WorkflowPermit,
} from "./workflow-meter.ts";

export type WorkflowFailure =
  | "run_threw"
  | "step_failed"
  | "step_limit_exceeded"
  | "lifetime_exceeded"
  | "step_definition_mismatch";
export type WorkflowStep = {
  do(
    name: string,
    effect: () => DataDocument | undefined | Promise<DataDocument | undefined>,
    retryPolicy?: WorkflowRetryPolicy,
  ): Promise<DataDocument | undefined>;
  sleep(name: string, seconds: number): Promise<void>;
  waitForEvent(
    name: string,
    options: { type: string; timeoutSeconds: number },
  ): Promise<DataDocument | undefined>;
};
export type WorkflowRetryPolicy = {
  maxAttempts?: number;
  initialDelaySeconds?: number;
  backoff?: "constant" | "exponential";
  maxDelaySeconds?: number;
};
export type WorkflowContext = {
  run(
    event: { readonly instanceId: string; readonly params?: DataDocument },
    step: WorkflowStep,
    signal: AbortSignal,
  ): Promise<DataDocument | undefined> | DataDocument | undefined;
  /** Must confirm physical termination or an enforced external-effect fence. */
  retire(): Promise<boolean>;
};
export type WorkflowSelection = {
  versionUid: string;
  open(): WorkflowContext;
  /** Recheck the authorized weighted Deployment before accepting or claiming. */
  isCurrent?: () => Promise<boolean>;
};
export type WorkflowSelectionRequest = {
  organization: string;
  workflowUid: string;
  workerUid: string;
  className: string;
  instanceId: string;
};
export type WorkflowAuthority = () => void | Transaction<void>;
export type { WorkflowBudget, WorkflowBudgetFor } from "./workflow-admission.ts";
export type WorkflowTargetOptions = {
  store: Store;
  organization: string;
  now?: () => number;
  select: (request: WorkflowSelectionRequest) => Promise<WorkflowSelection | null>;
  budget?: WorkflowBudget;
  budgetFor?: WorkflowBudgetFor;
  /** Proves an owner from a previous process has stopped before recovery. */
  retireOwner?: (
    workflowUid: string,
    instanceId: string,
    epoch: number,
    versionUid: string,
  ) => Promise<boolean>;
  cleanupRows?: number;
};

type Event = {
  type: string;
  payload?: DataDocument;
  acceptedAt: number;
  sequence: number;
  bytes: number;
};
type Attempt = { at: number; outcome: "failed" | "success"; value?: DataDocument };
type StepRecord =
  | {
      kind: "do";
      state: "pending";
      attempts: number;
      due: number;
      retry: Required<WorkflowRetryPolicy>;
      attemptHistory: Attempt[];
    }
  | { kind: "sleep"; state: "pending"; due: number }
  | { kind: "wait"; state: "pending"; due: number; type: string }
  | {
      kind: "do" | "sleep" | "wait";
      state: "success";
      value?: DataDocument;
      attemptHistory?: Attempt[];
    }
  | {
      kind: "do" | "wait";
      state: "failure";
      error: "step_failed" | "wait_timeout";
      attemptHistory?: Attempt[];
    };
type Instance = {
  id: string;
  /** Random, non-caller identifier for immutable meter rows. */
  meterId?: string;
  meterSequence?: number;
  meterOpenedAt?: number;
  /** Missing on pre-meter records; those records must never acquire a new start. */
  meterStarted?: boolean;
  budgetRequired?: boolean;
  budgetStart?: WorkflowPermit;
  /** True only after a failed open proves the guest never started. */
  budgetStartUnused?: boolean;
  budgetAttempt?: { name: string; attempt: number; permit: WorkflowPermit };
  status: WorkflowStatus;
  createdAt: number;
  terminalAt?: number;
  params?: DataDocument;
  output?: DataDocument;
  error?: { reason: WorkflowFailure; message?: string };
  epoch: number;
  versionUid?: string;
  stopRequested?: boolean;
  steps: Record<string, StepRecord>;
  events: Event[];
  nextEvent: number;
};
type State = {
  // Absence on an old owner or a delete-only tombstone cannot prove a zero.
  meter?: WorkflowMeterBoundary;
  budgetMode?: WorkflowBudgetMode;
  generation: number;
  phase: "ready" | "deleting" | "retired";
  spec: WorkflowSpec;
  deletion?: string;
};
type Receipt = { job: string; result: Evidence };
const STATE = "workflow-state",
  RECEIPT = "workflow-receipt";
const INSTANCE = (uid: string) => `workflow-instance:${uid}`;
const CURSOR = "workflow-wake-cursor";
function instanceKey(id: string): string {
  return `i:${Array.from(new TextEncoder().encode(id), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}
function instanceIdFromKey(key: string): string {
  if (!/^i:(?:[0-9a-f]{2})+$/.test(key)) throw workflowError("backend_unavailable");
  const hex = key.slice(2);
  const bytes = Uint8Array.from({ length: hex.length / 2 }, (_, index) =>
    Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16),
  );
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}
function stepOf(instance: Instance, name: string): StepRecord | undefined {
  return Object.hasOwn(instance.steps, name) ? instance.steps[name] : undefined;
}
function setStep(instance: Instance, name: string, record: StepRecord): void {
  Object.defineProperty(instance.steps, name, {
    value: record,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}
async function currentSelection(selection: WorkflowSelection): Promise<boolean> {
  try {
    return selection.isCurrent ? await selection.isCurrent() : true;
  } catch {
    return false;
  }
}
const terminal = (status: WorkflowStatus) =>
  status === "complete" || status === "errored" || status === "terminated";
const pending = (record: StepRecord): record is Extract<StepRecord, { state: "pending" }> =>
  record.state === "pending";
const never = () => new Promise<never>(() => {});
const validSeconds = (value: unknown, min: number, max: number) =>
  Number.isSafeInteger(value) && typeof value === "number" && value >= min && value <= max;
function retryPolicy(value: unknown): Required<WorkflowRetryPolicy> {
  if (value === undefined)
    return { maxAttempts: 1, initialDelaySeconds: 0, backoff: "constant", maxDelaySeconds: 43200 };
  if (!exactInput(value, ["maxAttempts", "initialDelaySeconds", "backoff", "maxDelaySeconds"]))
    throw new TypeError("Invalid retry policy");
  const policy = {
    maxAttempts: Object.hasOwn(value, "maxAttempts") ? value.maxAttempts : 1,
    initialDelaySeconds: Object.hasOwn(value, "initialDelaySeconds")
      ? value.initialDelaySeconds
      : 0,
    backoff: Object.hasOwn(value, "backoff") ? value.backoff : "constant",
    maxDelaySeconds: Object.hasOwn(value, "maxDelaySeconds") ? value.maxDelaySeconds : 43200,
  };
  if (
    !validSeconds(policy.maxAttempts, 1, 100) ||
    !validSeconds(policy.initialDelaySeconds, 0, 43200) ||
    !validSeconds(policy.maxDelaySeconds, 0, 43200) ||
    (policy.backoff !== "constant" && policy.backoff !== "exponential") ||
    Number(policy.initialDelaySeconds) > Number(policy.maxDelaySeconds)
  )
    throw new TypeError("Invalid retry policy");
  return policy as Required<WorkflowRetryPolicy>;
}
function statusOf(instance: Instance) {
  const result: { status: WorkflowStatus; output?: DataDocument; error?: Instance["error"] } = {
    status: instance.status,
  };
  if (instance.status === "complete" && instance.output !== undefined)
    result.output = instance.output;
  if (instance.status === "errored") result.error = instance.error;
  return result;
}

/** Execution state is stored solely in the supplied store, never in Core's management store. */
export function localWorkflowTarget(options: WorkflowTargetOptions) {
  const {
    store,
    organization,
    now = Date.now,
    select,
    retireOwner,
    budget: defaultBudget,
    budgetFor,
    cleanupRows = 64,
  } = options;
  if (!identifier(organization) || !validSeconds(cleanupRows, 1, 256))
    throw new TypeError("Invalid workflow target");
  const active = new Map<
    string,
    { epoch: number; context: WorkflowContext; abort: AbortController }
  >();
  const activeKey = (uid: string, id: string) => JSON.stringify([uid, id]);
  const transact = <T>(run: () => Transaction<T>) => store.transact(organization, run);
  if (defaultBudget && budgetFor) throw new TypeError("Ambiguous Workflow budget selection");
  function* modeFor(uid: string, state: State): Transaction<WorkflowBudgetMode | null> {
    if (state.budgetMode) return state.budgetMode;
    // Old namespace: one bounded page proves either zero or one instance.
    // More rows require an explicit operator decision; never guess from one row.
    const rows = yield* scan<Instance>(INSTANCE(uid), "", null, 2);
    const explicit = budgetFor
      ? selectWorkflowBudget(organization, uid, defaultBudget, budgetFor)?.mode
      : undefined;
    if (rows.length !== 1 && !budgetFor) return null;
    const only = rows.length === 1 ? rows[0]?.value : undefined;
    const evidence =
      typeof only?.budgetRequired === "boolean"
        ? only.budgetRequired
          ? "paid"
          : "free"
        : undefined;
    if (explicit && evidence && explicit !== evidence) return null;
    if (
      rows.length > 1 &&
      rows.some(
        (row) =>
          typeof row.value.budgetRequired === "boolean" &&
          (row.value.budgetRequired ? "paid" : "free") !== explicit,
      )
    )
      return null;
    const mode = explicit ?? evidence;
    if (!mode) return null;
    yield* put(STATE, uid, { ...state, budgetMode: mode } satisfies State);
    return mode;
  }
  async function policy(uid: string, authorize?: WorkflowAuthority) {
    const mode = await transact(function* () {
      if (authorize) {
        const grant = authorize();
        if (grant !== undefined) yield* grant;
      }
      const state = yield* get<State>(STATE, uid);
      return state?.phase === "ready" ? yield* modeFor(uid, state) : null;
    });
    return mode ? selectWorkflowBudget(organization, uid, defaultBudget, budgetFor, mode) : null;
  }
  function checkScope(owner: string, uid: string) {
    if (owner !== organization || !identifier(uid)) throw workflowError("backend_unavailable");
  }
  async function observed(uid: string): Promise<Evidence & { status: "succeeded" }> {
    const snapshot = await transact(function* () {
      const state = yield* get<State>(STATE, uid);
      if (!state || state.phase === "retired") return null;
      const counts = emptyWorkflowCounts();
      let after: string | null = null;
      while (true) {
        const rows: { key: string; value: Instance }[] = yield* scan<Instance>(
          INSTANCE(uid),
          "",
          after,
          256,
        );
        for (const row of rows) {
          if (counts[row.value.status] === Number.MAX_SAFE_INTEGER)
            throw workflowError("backend_unavailable");
          counts[row.value.status]++;
        }
        if (rows.length < 256) break;
        after = rows[rows.length - 1]?.key ?? null;
      }
      return { state, counts };
    });
    if (!snapshot)
      return {
        status: "succeeded",
        observation: {
          ...workflowObservation(false, emptyWorkflowCounts()),
          observedAt: new Date(now()).toISOString(),
        },
      };
    // Readiness is an injected deployment decision. No application module is
    // evaluated by this target's observation path.
    const selected =
      snapshot.state.phase === "ready"
        ? await select({
            organization,
            workflowUid: uid,
            workerUid: snapshot.state.spec.worker.resourceUid,
            className: snapshot.state.spec.className,
            instanceId: "",
          })
        : null;
    return {
      status: "succeeded",
      observation: {
        ...workflowObservation(
          Boolean(selected && (await currentSelection(selected))),
          snapshot.counts,
        ),
        observedAt: new Date(now()).toISOString(),
      },
    };
  }
  async function apply(input: Job, mode: "execute" | "reconcile" | "fence"): Promise<Evidence> {
    const job = structuredClone(input);
    const { resourceUid: uid, operationId: id, generation, action } = job;
    checkScope(job.organization, uid);
    if (
      job.form !== DURABLE_WORKFLOW_FORM ||
      !identifier(id) ||
      !validSeconds(generation, 1, Number.MAX_SAFE_INTEGER)
    )
      throw new Error("Invalid workflow operation");
    const fingerprint = canonical(job);
    const acceptedAt = now();
    const result = await transact(function* (): Transaction<Evidence | "delete-more"> {
      const prior = yield* get<Receipt>(RECEIPT, id);
      if (prior) {
        if (prior.job !== fingerprint) throw new Error("Conflicting workflow receipt");
        return prior.result;
      }
      const state = yield* get<State>(STATE, uid);
      const failed: Evidence = {
        status: "failed",
        fenced: true,
        effect: "none",
        code: "backend_unavailable",
      };
      function* record(value: Evidence): Transaction<Evidence> {
        yield* put(RECEIPT, id, { job: fingerprint, result: value } satisfies Receipt);
        return value;
      }
      if (action === "delete") {
        if (state && (state.phase === "retired" || generation < state.generation))
          return yield* record(failed);
        if (state?.phase === "deleting" && state.deletion !== fingerprint)
          return yield* record(failed);
        const deleting: State = state
          ? { ...state, phase: "deleting", generation, deletion: fingerprint }
          : {
              phase: "deleting",
              generation,
              spec: job.spec as WorkflowSpec,
              deletion: fingerprint,
            };
        yield* put(STATE, uid, deleting);
        return "delete-more";
      }
      if (mode !== "execute") return yield* record(failed);
      if (action === "create") {
        if (state || generation !== 1) return yield* record(failed);
        const spec = job.spec as WorkflowSpec;
        if (!identifier(spec.worker?.resourceUid) || typeof spec.className !== "string")
          return yield* record(failed);
        let selected: ReturnType<typeof selectWorkflowBudget>;
        try {
          selected = selectWorkflowBudget(organization, uid, defaultBudget, budgetFor);
        } catch {
          return yield* record(failed);
        }
        if (!selected) return yield* record(failed);
        yield* put(STATE, uid, {
          generation,
          phase: "ready",
          spec,
          meter: { since: acceptedAt, through: acceptedAt },
          budgetMode: selected.mode,
        } satisfies State);
        return yield* record({
          status: "succeeded",
          observation: {
            ...workflowObservation(false, emptyWorkflowCounts()),
            observedAt: new Date(now()).toISOString(),
          },
        });
      }
      if (
        action === "update" &&
        ((!state && generation > 1) ||
          (state?.phase === "ready" &&
            generation > state.generation &&
            canonical(state.spec) === canonical(job.spec)))
      ) {
        if (state) yield* put(STATE, uid, { ...state, generation } satisfies State);
        else {
          let selected: ReturnType<typeof selectWorkflowBudget>;
          try {
            selected = selectWorkflowBudget(organization, uid, defaultBudget, budgetFor);
          } catch {
            return yield* record(failed);
          }
          if (!selected) return yield* record(failed);
          yield* put(STATE, uid, {
            phase: "ready",
            generation,
            spec: job.spec as WorkflowSpec,
            budgetMode: selected.mode,
          } satisfies State);
        }
        return yield* record({
          status: "succeeded",
          observation: {
            ...workflowObservation(false, emptyWorkflowCounts()),
            observedAt: new Date(now()).toISOString(),
          },
        });
      }
      return yield* record(failed);
    });
    if (result !== "delete-more") {
      if (result.status === "succeeded" && action !== "delete") return observed(uid);
      return result;
    }
    // Close entry before retirement. Purge only after every execution owner
    // has been physically stopped or externally fenced by the injected hook.
    let after: string | null = null;
    while (true) {
      const rows: { key: string; value: Instance }[] = await transact(() =>
        scan<Instance>(INSTANCE(uid), "", after, 256),
      );
      for (const row of rows) {
        const instance = row.value;
        if (instance.status === "running" || active.has(activeKey(uid, instance.id))) {
          if (!(await retire(uid, instance.id, instance))) return { status: "unknown" };
          await transact(function* () {
            const current = yield* get<Instance>(INSTANCE(uid), instanceKey(instance.id));
            if (current?.epoch !== instance.epoch || current.status !== "running") return;
            current.epoch++;
            yield* retireWorkflowMeter(uid, current);
            current.status = "terminated";
            current.terminalAt = now();
            current.events = [];
            yield* put(INSTANCE(uid), instanceKey(instance.id), current);
          });
        }
      }
      if (rows.length < 256) break;
      after = rows[rows.length - 1]?.key ?? null;
    }
    const purged = await transact(function* (): Transaction<boolean> {
      const page = yield* scan<Instance>(INSTANCE(uid), "", null, cleanupRows);
      for (const row of page) yield* remove(INSTANCE(uid), row.key);
      if (page.length === cleanupRows) return false;
      const state = yield* get<State>(STATE, uid);
      if (state?.phase !== "deleting") return false;
      yield* remove(CURSOR, uid);
      yield* put(STATE, uid, { ...state, phase: "retired" } satisfies State);
      yield* put(RECEIPT, id, {
        job: fingerprint,
        result: {
          status: "succeeded",
          observation: {
            ...workflowObservation(false, emptyWorkflowCounts()),
            observedAt: new Date(now()).toISOString(),
          },
        },
      } satisfies Receipt);
      return true;
    });
    return purged ? observed(uid) : { status: "unknown" };
  }
  async function retire(uid: string, id: string, instance: Instance): Promise<boolean> {
    const key = activeKey(uid, id),
      live = active.get(key);
    if (live && live.epoch === instance.epoch) {
      live.abort.abort();
      let stopped = false;
      try {
        stopped = await live.context.retire();
      } catch {
        return false;
      }
      if (!stopped) return false;
      active.delete(key);
      return true;
    }
    if (instance.status !== "running") return true;
    if (!retireOwner || !instance.versionUid) return false;
    try {
      return await retireOwner(uid, id, instance.epoch, instance.versionUid);
    } catch {
      return false;
    }
  }
  const target: Target = {
    execute(job, inputs) {
      if (Object.keys(inputs).length) throw new Error("Unexpected workflow private inputs");
      return apply(job, "execute");
    },
    reconcile: (job) => apply(job, "reconcile"),
    fence: (job) => apply(job, "fence"),
    async observe(owner, resource: Resource) {
      checkScope(owner, resource.uid);
      if (resource.form !== DURABLE_WORKFLOW_FORM) throw new Error("Wrong workflow Form");
      return (await observed(resource.uid)).observation;
    },
  };
  function binding(owner: string, uid: string, authorize: WorkflowAuthority) {
    checkScope(owner, uid);
    if (typeof authorize !== "function") throw new TypeError("Workflow authority required");
    async function access<T>(action: () => Transaction<T>): Promise<T> {
      try {
        return await transact(function* () {
          const grant = authorize();
          if (grant !== undefined) yield* grant;
          return yield* action();
        });
      } catch (error) {
        if (
          error instanceof TypeError ||
          (error instanceof Error && Object.hasOwn(error, "name") && error.name !== "Error")
        )
          throw error;
        throw workflowError("backend_unavailable");
      }
    }
    function handle(id: string) {
      return {
        id,
        async status(...args: unknown[]) {
          positional(args.length, 0);
          const instance = await access(() => get<Instance>(INSTANCE(uid), instanceKey(id)));
          if (!instance) throw workflowError("unknown_instance");
          return statusOf(instance);
        },
        async sendEvent(...args: unknown[]) {
          positional(args.length, 1);
          const input = args[0];
          if (!exactInput(input, ["type", "payload"], ["type"]) || !scalarString(input.type))
            throw new TypeError("Invalid event");
          const payload = dataDocument(input.payload, true);
          const event = { type: input.type, ...(payload === undefined ? {} : { payload }) };
          const bytes = documentBytes(event);
          const acceptedAt = now();
          await access(function* () {
            const state = yield* get<State>(STATE, uid),
              instance = yield* get<Instance>(INSTANCE(uid), instanceKey(id));
            if (!instance) throw workflowError("unknown_instance");
            if (state?.phase !== "ready" || terminal(instance.status))
              throw workflowError("instance_terminal");
            const wait = Object.entries(instance.steps).find(
              ([, step]) =>
                step.kind === "wait" &&
                step.state === "pending" &&
                step.type === input.type &&
                acceptedAt <= step.due,
            );
            if (
              instance.status === "waiting" &&
              wait &&
              !instance.events.some((e) => e.type === input.type)
            ) {
              setStep(instance, wait[0], {
                kind: "wait",
                state: "success",
                ...(payload === undefined ? {} : { value: payload }),
              });
              if (instance.status === "waiting") instance.status = "queued";
              yield* put(INSTANCE(uid), instanceKey(id), instance);
              return;
            }
            const total = instance.events.reduce((sum, e) => sum + e.bytes, 0);
            if (instance.events.length >= 1024 || total + bytes > 1_048_576)
              throw workflowError("event_queue_full");
            instance.events.push({
              ...event,
              acceptedAt,
              sequence: instance.nextEvent++,
              bytes,
            });
            yield* put(INSTANCE(uid), instanceKey(id), instance);
          });
        },
        async terminate(...args: unknown[]) {
          positional(args.length, 0);
          const instance = await access(() => get<Instance>(INSTANCE(uid), instanceKey(id)));
          if (!instance) throw workflowError("unknown_instance");
          if (terminal(instance.status)) return;
          await access(function* () {
            const current = yield* get<Instance>(INSTANCE(uid), instanceKey(id));
            if (current) {
              current.stopRequested = true;
              yield* put(INSTANCE(uid), instanceKey(id), current);
            }
          });
          if (!(await retire(uid, id, instance))) throw workflowError("backend_unavailable");
          await access(function* () {
            const current = yield* get<Instance>(INSTANCE(uid), instanceKey(id));
            if (!current) throw workflowError("unknown_instance");
            if (!terminal(current.status)) {
              current.epoch++;
              yield* retireWorkflowMeter(uid, current);
              current.status = "terminated";
              current.terminalAt = now();
              current.events = [];
              yield* put(INSTANCE(uid), instanceKey(id), current);
            }
          });
        },
      };
    }
    return {
      async create(...args: unknown[]) {
        positional(args.length, 1);
        const input = args[0] === undefined ? {} : args[0];
        if (!exactInput(input, ["id", "params"])) throw new TypeError("Invalid create input");
        if (Object.hasOwn(input, "id") && !scalarString(input.id))
          throw new TypeError("Invalid instance ID");
        const params = dataDocument(input.params, true);
        const id = (input.id as string | undefined) ?? crypto.randomUUID();
        const meterId = crypto.randomUUID();
        let funding: Awaited<ReturnType<typeof policy>>;
        try {
          funding = await policy(uid, authorize);
        } catch (error) {
          if (
            error instanceof TypeError ||
            (error instanceof Error && Object.hasOwn(error, "name") && error.name !== "Error")
          )
            throw error;
          throw workflowError("backend_unavailable");
        }
        if (!funding) throw workflowError("workflow_not_ready");
        const snapshot = await access(function* () {
          const state = yield* get<State>(STATE, uid);
          if (state?.phase !== "ready" || state.budgetMode !== funding.mode)
            throw workflowError("workflow_not_ready");
          if (yield* get<Instance>(INSTANCE(uid), instanceKey(id)))
            throw workflowError("instance_exists");
          return state;
        });
        const selection = await select({
          organization,
          workflowUid: uid,
          workerUid: snapshot.spec.worker.resourceUid,
          className: snapshot.spec.className,
          instanceId: id,
        });
        if (!selection) throw workflowError("workflow_not_ready");
        if (!(await currentSelection(selection))) throw workflowError("workflow_not_ready");
        await access(function* () {
          const state = yield* get<State>(STATE, uid);
          if (
            state?.phase !== "ready" ||
            state.budgetMode !== funding.mode ||
            !selectWorkflowBudget(organization, uid, defaultBudget, budgetFor, state.budgetMode)
          )
            throw workflowError("workflow_not_ready");
          if (yield* get<Instance>(INSTANCE(uid), instanceKey(id)))
            throw workflowError("instance_exists");
          yield* put(INSTANCE(uid), instanceKey(id), {
            id,
            meterId,
            meterSequence: 0,
            meterStarted: false,
            budgetRequired: funding.mode === "paid",
            status: "queued",
            createdAt: now(),
            epoch: 0,
            steps: {},
            events: [],
            nextEvent: 0,
            ...(params === undefined ? {} : { params }),
          } satisfies Instance);
        });
        return handle(id);
      },
      async get(...args: unknown[]) {
        positional(args.length, 1);
        if (!scalarString(args[0])) throw new TypeError("Invalid instance ID");
        const id = args[0];
        if (!(await access(() => get<Instance>(INSTANCE(uid), instanceKey(id)))))
          throw workflowError("unknown_instance");
        return handle(id);
      },
    };
  }
  return {
    target,
    binding,
    advance: drive,
    wakeDue,
    exportInstance,
    meterEvents,
    closedMeterEvents,
  };

  /** Operator-side evidence only. The authority callback is evaluated in the read transaction. */
  async function meterEvents(
    owner: string,
    uid: string,
    from: number,
    to: number,
    after: string | null,
    limit: number,
    authorize: WorkflowAuthority,
  ) {
    checkScope(owner, uid);
    if (typeof authorize !== "function") throw new TypeError("Workflow authority required");
    return transact(function* () {
      const grant = authorize();
      if (grant !== undefined) yield* grant;
      return yield* readWorkflowMeter(uid, from, to, after, limit);
    });
  }

  /** Trusted, source-final evidence. A diagnostic page alone does not close an interval. */
  async function closedMeterEvents(
    owner: string,
    uid: string,
    from: number,
    to: number,
    after: string | null,
    limit: number,
    authorize: WorkflowAuthority,
  ) {
    checkScope(owner, uid);
    if (typeof authorize !== "function") throw new TypeError("Workflow authority required");
    const observedAt = now();
    return transact(function* () {
      const grant = authorize();
      if (grant !== undefined) yield* grant;
      const state = yield* get<State>(STATE, uid);
      if (!state?.meter || (state.phase !== "ready" && state.phase !== "retired"))
        throw new Error("Workflow meter owner unavailable");
      const meter = yield* closeWorkflowMeter(uid, state.meter, from, to, observedAt);
      const page = yield* readWorkflowMeter(uid, from, to, after, limit);
      if (meter.through !== state.meter.through) yield* put(STATE, uid, { ...state, meter });
      return page;
    });
  }

  async function exportInstance(
    owner: string,
    uid: string,
    id: string,
    authorize: WorkflowAuthority,
  ) {
    checkScope(owner, uid);
    if (!scalarString(id)) throw new TypeError("Invalid instance ID");
    return transact(function* () {
      const grant = authorize();
      if (grant !== undefined) yield* grant;
      const instance = yield* get<Instance>(INSTANCE(uid), instanceKey(id));
      if (!instance) throw workflowError("unknown_instance");
      return structuredClone(instance);
    });
  }
  async function wakeDue(owner: string, uid: string, limit?: number): Promise<number> {
    checkScope(owner, uid);
    if (limit !== undefined && !validSeconds(limit, 1, 256))
      throw new TypeError("Invalid wake limit");
    async function advanceRow(row: { key: string; value: Instance }): Promise<boolean> {
      try {
        const id = instanceIdFromKey(row.key);
        if (id !== row.value.id) throw workflowError("backend_unavailable");
        return await drive(owner, uid, id);
      } catch {
        // An instance's selection or execution failure must not stall other wakes.
        return false;
      }
    }
    if (limit !== undefined) {
      const rows = await transact(function* () {
        const cursor = yield* get<{ after: string | null }>(CURSOR, uid);
        let page = yield* scan<Instance>(INSTANCE(uid), "", cursor?.after ?? null, limit);
        if (page.length === 0 && cursor?.after)
          page = yield* scan<Instance>(INSTANCE(uid), "", null, limit);
        yield* put(CURSOR, uid, { after: page[page.length - 1]?.key ?? null });
        return page;
      });
      let count = 0;
      for (const row of rows) if (await advanceRow(row)) count++;
      return count;
    }
    let count = 0,
      after: string | null = null;
    while (true) {
      const rows = await transact(() => scan<Instance>(INSTANCE(uid), "", after, 256));
      for (const row of rows) if (await advanceRow(row)) count++;
      if (rows.length < 256) break;
      after = rows[rows.length - 1]?.key ?? null;
    }
    return count;
  }
  async function drive(owner: string, uid: string, id: string): Promise<boolean> {
    checkScope(owner, uid);
    if (!scalarString(id)) throw new TypeError("Invalid instance ID");
    if (active.has(activeKey(uid, id))) return false;
    const funding = await policy(uid).catch(() => null);
    if (!funding) return false;
    const fundingMode = funding.mode;
    const budget = funding.budget;
    const { available, consume } = workflowAdmission(organization, budget);
    const stillSelected = () => {
      try {
        return !!selectWorkflowBudget(organization, uid, defaultBudget, budgetFor, fundingMode);
      } catch {
        return false;
      }
    };
    let snapshot = await transact(function* () {
      return {
        state: yield* get<State>(STATE, uid),
        instance: yield* get<Instance>(INSTANCE(uid), instanceKey(id)),
      };
    });
    const state = snapshot.state;
    let instance = snapshot.instance;
    if (
      state?.phase !== "ready" ||
      state.budgetMode !== fundingMode ||
      !instance ||
      instance.budgetRequired !== (fundingMode === "paid") ||
      terminal(instance.status) ||
      instance.stopRequested
    )
      return false;
    if (instance.status === "running") {
      if (!(await retire(uid, id, instance))) return false;
      const oldEpoch = instance.epoch;
      await transact(function* () {
        const current = yield* get<Instance>(INSTANCE(uid), instanceKey(id));
        if (current?.epoch === oldEpoch && current.status === "running") {
          current.epoch++;
          yield* retireWorkflowMeter(uid, current);
          current.status = "queued";
          yield* put(INSTANCE(uid), instanceKey(id), current);
        }
      });
      snapshot = await transact(function* () {
        return {
          state: yield* get<State>(STATE, uid),
          instance: yield* get<Instance>(INSTANCE(uid), instanceKey(id)),
        };
      });
      instance = snapshot.instance;
      if (
        !instance ||
        snapshot.state?.phase !== "ready" ||
        snapshot.state.budgetMode !== fundingMode ||
        instance.budgetRequired !== (fundingMode === "paid")
      )
        return false;
    }
    if (now() - instance.createdAt >= 31_536_000_000) {
      await end(uid, id, instance.epoch, "errored", undefined, { reason: "lifetime_exceeded" });
      return true;
    }
    if ((instance.status === "sleeping" || instance.status === "waiting") && !due(instance, now()))
      return false;
    const selection = await select({
      organization,
      workflowUid: uid,
      workerUid: state.spec.worker.resourceUid,
      className: state.spec.className,
      instanceId: id,
    });
    if (!selection || !identifier(selection.versionUid)) return false;
    if (!(await currentSelection(selection))) return false;
    if (!stillSelected()) return false;
    // A denial before the claim must leave both the instance and budget untouched.
    const preclaimAt = now();
    if (!budget && (instance.budgetRequired || instance.budgetAttempt)) return false;
    let admitted = !budget;
    if (budget) {
      try {
        admitted = await transact(function* () {
          const currentState = yield* get<State>(STATE, uid),
            current = yield* get<Instance>(INSTANCE(uid), instanceKey(id));
          if (
            currentState?.phase !== "ready" ||
            currentState.budgetMode !== fundingMode ||
            !current ||
            current.epoch !== instance.epoch ||
            current.stopRequested ||
            current.budgetAttempt
          )
            return false;
          if (
            current.budgetRequired === false ||
            (current.meterStarted && current.budgetRequired !== true)
          )
            return false;
          if (
            current.meterStarted === false &&
            current.budgetStart &&
            !validPermit(current.budgetStart, preclaimAt) &&
            !current.budgetStartUnused
          )
            return false;
          const holdId =
            current.meterStarted === false &&
            current.budgetStart &&
            (!current.budgetStartUnused || validPermit(current.budgetStart, preclaimAt))
              ? current.budgetStart.holdId
              : undefined;
          return yield* available(uid, preclaimAt, holdId);
        });
      } catch {
        return false;
      }
    }
    if (!admitted) return false;
    const epoch = instance.epoch + 1;
    const legacyMeterId = crypto.randomUUID();
    const claimedAt = now();
    const claimed = await transact(function* () {
      const currentState = yield* get<State>(STATE, uid),
        current = yield* get<Instance>(INSTANCE(uid), instanceKey(id));
      if (
        currentState?.phase !== "ready" ||
        currentState.budgetMode !== fundingMode ||
        !current ||
        current.epoch !== epoch - 1 ||
        terminal(current.status) ||
        current.stopRequested ||
        current.budgetAttempt ||
        (!budget && current.budgetRequired) ||
        current.status === "running"
      )
        return false;
      current.epoch = epoch;
      current.status = "running";
      current.versionUid = selection.versionUid;
      if (!current.meterId) current.meterId = legacyMeterId;
      if (!(yield* openWorkflowMeter(uid, currentState.meter, current, claimedAt))) return false;
      yield* put(INSTANCE(uid), instanceKey(id), current);
      return true;
    });
    if (!claimed) return false;
    const releaseClaim = (unusedStart = false) =>
      transact(function* () {
        const currentState = yield* get<State>(STATE, uid),
          current = yield* get<Instance>(INSTANCE(uid), instanceKey(id));
        if (
          currentState?.phase !== "ready" ||
          current?.epoch !== epoch ||
          current.status !== "running" ||
          current.stopRequested
        )
          return;
        current.epoch++;
        yield* retireWorkflowMeter(uid, current);
        current.status = "queued";
        if (unusedStart && current.budgetStart && current.meterStarted === false)
          current.budgetStartUnused = true;
        delete current.versionUid;
        yield* put(INSTANCE(uid), instanceKey(id), current);
      });
    // Selection can become stale after its pre-claim check while the durable
    // execution claim is being written. Recheck before opening application code.
    if (!(await currentSelection(selection)) || !stillSelected()) {
      await releaseClaim();
      return false;
    }
    const reserveAt = now();
    let reserved: boolean | WorkflowPermit = !budget;
    if (budget) {
      try {
        reserved = await transact(function* () {
          const state = yield* get<State>(STATE, uid),
            current = yield* get<Instance>(INSTANCE(uid), instanceKey(id));
          if (
            state?.phase !== "ready" ||
            state.budgetMode !== fundingMode ||
            !current ||
            current.epoch !== epoch ||
            current.status !== "running" ||
            current.stopRequested
          )
            return false;
          if (current.budgetRequired === false || current.budgetAttempt) return false;
          if (current.meterStarted === false) {
            if (
              current.budgetStart &&
              validPermit(current.budgetStart, reserveAt) &&
              (yield* available(uid, reserveAt, current.budgetStart.holdId))
            ) {
              return current.budgetStart;
            }
            if (current.budgetStart && !current.budgetStartUnused) return false;
            const permit = yield* consume(uid, reserveAt, "start");
            if (!permit) return false;
            current.budgetStart = permit;
            current.budgetStartUnused = false;
            current.budgetRequired = true;
            yield* put(INSTANCE(uid), instanceKey(id), current);
            return permit;
          }
          return current.budgetRequired === true && (yield* available(uid, reserveAt));
        });
      } catch {
        reserved = false;
      }
    }
    if (!reserved || (reserved !== true && !validPermit(reserved, now()))) {
      await releaseClaim(Boolean(reserved));
      return false;
    }
    let context: WorkflowContext;
    try {
      context = selection.open();
    } catch {
      await releaseClaim(true);
      return false;
    }
    const owned = (start = false) => {
      const startedAt = now();
      return transact(function* () {
        const state = yield* get<State>(STATE, uid);
        const current = yield* get<Instance>(INSTANCE(uid), instanceKey(id));
        const valid =
          state?.phase === "ready" &&
          state.budgetMode === fundingMode &&
          current?.epoch === epoch &&
          current.status === "running" &&
          !current.stopRequested;
        if (!valid) return false;
        if (current.budgetRequired === true) {
          if (!budget) return false;
          const holdId =
            start && current.meterStarted === false ? current.budgetStart?.holdId : undefined;
          if (
            start &&
            current.meterStarted === false &&
            !validPermit(current.budgetStart ?? null, startedAt)
          )
            return false;
          if (!(yield* available(uid, startedAt, holdId))) return false;
        } else if (budget) return false;
        if (start && current.meterStarted === false) {
          yield* recordWorkflowMeter(uid, current, startedAt, "start", current.budgetStart);
          current.meterStarted = true;
          current.budgetStartUnused = false;
          if (current.budgetRequired === undefined) current.budgetRequired = false;
          yield* put(INSTANCE(uid), instanceKey(id), current);
        }
        return true;
      });
    };
    let initialOwned = false;
    try {
      initialOwned = await owned();
    } catch {
      /* fail closed */
    }
    if (!initialOwned) {
      try {
        if (await context.retire()) await releaseClaim(true);
      } catch {
        /* no application run was started */
      }
      return false;
    }
    const abort = new AbortController();
    active.set(activeKey(uid, id), { epoch, context, abort });
    const suspended = Promise.withResolvers<void>();
    let suspendedOnce = false,
      fatal: WorkflowFailure | null = null,
      inStep = false;
    const hostErrors = new WeakSet<Error>();
    function hostError(name: "step_failed" | "wait_timeout") {
      const error = workflowError(name);
      hostErrors.add(error);
      return error;
    }
    function interrupt(): Promise<never> {
      if (!suspendedOnce) {
        suspendedOnce = true;
        suspended.resolve();
      }
      return never();
    }
    function critical(reason: WorkflowFailure): never {
      fatal = reason;
      abort.abort();
      throw workflowError(reason);
    }
    function checkLife(current: Instance) {
      if (now() - current.createdAt >= 31_536_000_000) critical("lifetime_exceeded");
    }
    async function stepCall<T>(
      name: unknown,
      kind: StepRecord["kind"],
      validate: (existing: boolean) => T,
      perform: (instance: Instance, validated: T) => Promise<unknown>,
    ): Promise<unknown> {
      if (!scalarString(name)) throw new TypeError("Invalid step name");
      if (inStep) critical("step_definition_mismatch");
      inStep = true;
      try {
        const current = await transact(() => get<Instance>(INSTANCE(uid), instanceKey(id)));
        if (!current || current.epoch !== epoch || current.stopRequested) return interrupt();
        const state = await transact(() => get<State>(STATE, uid));
        if (state?.phase !== "ready" || state.budgetMode !== fundingMode || !stillSelected())
          return interrupt();
        if (fatal) throw workflowError(fatal);
        checkLife(current);
        const record = stepOf(current, name);
        if (record?.state === "success") return record.value;
        if (record?.state === "failure") throw hostError(record.error);
        if (record && record.kind !== kind) critical("step_definition_mismatch");
        const checked = validate(Boolean(record));
        if (!record && Object.keys(current.steps).length >= 1024) critical("step_limit_exceeded");
        return await perform(current, checked);
      } catch (error) {
        if (error instanceof WorkflowBudgetUnavailable) return interrupt();
        throw error;
      } finally {
        inStep = false;
      }
    }
    const step: WorkflowStep = {
      do(name, effect, policy) {
        return stepCall(
          name,
          "do",
          (existing) => {
            if (typeof effect !== "function") throw new TypeError("Invalid effect");
            return existing ? retryPolicy(undefined) : retryPolicy(policy);
          },
          async (current, checked) => {
            const retry = stepOf(current, name) as
              | Extract<StepRecord, { kind: "do"; state: "pending" }>
              | undefined;
            const config = retry?.retry ?? checked;
            if (retry && now() < retry.due) return interrupt();
            const attempt = (retry?.attemptHistory.length ?? 0) + 1;
            let attemptPermit: WorkflowPermit | undefined;
            if (current.budgetRequired === true) {
              if (!budget) return interrupt();
              const admittedAt = now();
              try {
                attemptPermit = await transact(function* () {
                  const state = yield* get<State>(STATE, uid),
                    latest = yield* get<Instance>(INSTANCE(uid), instanceKey(id));
                  if (
                    state?.phase !== "ready" ||
                    state.budgetMode !== fundingMode ||
                    !latest ||
                    latest.epoch !== epoch ||
                    latest.stopRequested ||
                    latest.budgetAttempt
                  )
                    return undefined;
                  const prior = stepOf(latest, name);
                  if (
                    (prior?.kind === "do" ? (prior.attemptHistory?.length ?? 0) : 0) !==
                    attempt - 1
                  )
                    return undefined;
                  const permit = yield* consume(uid, admittedAt, "do");
                  if (!permit) return undefined;
                  latest.budgetAttempt = { name, attempt, permit };
                  yield* put(INSTANCE(uid), instanceKey(id), latest);
                  return permit;
                });
              } catch {
                return interrupt();
              }
              if (!attemptPermit) return interrupt();
              const beforeEffect = now();
              let allowed = false;
              try {
                allowed = await transact(function* () {
                  const state = yield* get<State>(STATE, uid),
                    latest = yield* get<Instance>(INSTANCE(uid), instanceKey(id));
                  if (
                    state?.phase !== "ready" ||
                    state.budgetMode !== fundingMode ||
                    !latest ||
                    latest.epoch !== epoch ||
                    latest.stopRequested ||
                    !sameAttempt(latest.budgetAttempt, name, attempt, attemptPermit)
                  )
                    return false;
                  if (
                    validPermit(attemptPermit, beforeEffect) &&
                    (yield* available(uid, beforeEffect, attemptPermit.holdId))
                  )
                    return true;
                  // No effect was entered, so this spent slot cannot be billed or reused.
                  delete latest.budgetAttempt;
                  yield* put(INSTANCE(uid), instanceKey(id), latest);
                  return false;
                });
              } catch {
                return interrupt();
              }
              if (!allowed) return interrupt();
              // The Store promise may have been delayed even if the last
              // availability read succeeded. Nothing may await between this
              // check and the actual effect invocation.
              if (!validPermit(attemptPermit, now())) {
                await transact(function* () {
                  const latest = yield* get<Instance>(INSTANCE(uid), instanceKey(id));
                  if (
                    latest?.epoch === epoch &&
                    sameAttempt(latest.budgetAttempt, name, attempt, attemptPermit)
                  ) {
                    delete latest.budgetAttempt;
                    yield* put(INSTANCE(uid), instanceKey(id), latest);
                  }
                });
                return interrupt();
              }
            } else if (budget) return interrupt();
            let value: DataDocument | undefined,
              failed = false,
              nonretry = false;
            try {
              value = dataDocument(await effect(), true);
            } catch (error) {
              failed = true;
              nonretry =
                error instanceof TypeError ||
                (error instanceof Error &&
                  ["invalid_params", "document_too_large"].includes(error.name));
            }
            const committedAt = now();
            const attempts = (retry?.attempts ?? 0) + 1;
            const attemptHistory: Attempt[] = [
              ...(retry?.attemptHistory ?? []),
              {
                at: committedAt,
                outcome: failed ? "failed" : "success",
                ...(value === undefined ? {} : { value }),
              },
            ];
            const final = failed && (nonretry || attempts >= config.maxAttempts);
            const delay =
              config.backoff === "constant"
                ? config.initialDelaySeconds
                : Math.min(
                    config.maxDelaySeconds,
                    config.initialDelaySeconds * 2 ** (attempts - 1),
                  );
            const next: StepRecord = failed
              ? final
                ? { kind: "do", state: "failure", error: "step_failed", attemptHistory }
                : {
                    kind: "do",
                    state: "pending",
                    attempts,
                    due: committedAt + Math.min(config.maxDelaySeconds, delay) * 1000,
                    retry: config,
                    attemptHistory,
                  }
              : {
                  kind: "do",
                  state: "success",
                  ...(value === undefined ? {} : { value }),
                  attemptHistory,
                };
            const committed = await transact(function* () {
              const latest = yield* get<Instance>(INSTANCE(uid), instanceKey(id)),
                state = yield* get<State>(STATE, uid);
              if (
                state?.phase !== "ready" ||
                state.budgetMode !== fundingMode ||
                !latest ||
                latest.epoch !== epoch ||
                latest.stopRequested
              )
                return false;
              const previous = stepOf(latest, name);
              if (
                (previous?.kind === "do" ? (previous.attemptHistory?.length ?? 0) : 0) !==
                attempts - 1
              )
                return false;
              if (latest.budgetAttempt && latest.budgetRequired !== true) return false;
              if (
                latest.budgetRequired === true &&
                !sameAttempt(latest.budgetAttempt, name, attempts, attemptPermit)
              )
                return false;
              if (latest.budgetRequired === true) delete latest.budgetAttempt;
              setStep(latest, name, next);
              yield* recordWorkflowMeter(uid, latest, committedAt, "do", attemptPermit);
              yield* put(INSTANCE(uid), instanceKey(id), latest);
              return true;
            });
            if (!committed) return interrupt();
            if (!failed) return value;
            if (final) throw hostError("step_failed");
            return interrupt();
          },
        ) as Promise<DataDocument | undefined>;
      },
      sleep(name, seconds) {
        return stepCall(
          name,
          "sleep",
          (existing) => {
            if (!existing && !validSeconds(seconds, 0, 31_536_000))
              throw new TypeError("Invalid sleep");
            return seconds;
          },
          async (current, validated) => {
            const record = stepOf(current, name) as
              | Extract<StepRecord, { kind: "sleep"; state: "pending" }>
              | undefined;
            if (record && now() < record.due) return interrupt();
            if (!record && validated > 0) {
              const startedAt = now();
              if (
                !(await saveStep(
                  uid,
                  id,
                  epoch,
                  name,
                  {
                    kind: "sleep",
                    state: "pending",
                    due: startedAt + validated * 1000,
                  },
                  startedAt,
                  budget,
                ))
              )
                return interrupt();
              return interrupt();
            }
            if (
              !(await saveStep(
                uid,
                id,
                epoch,
                name,
                { kind: "sleep", state: "success" },
                record ? undefined : now(),
                budget,
              ))
            )
              return interrupt();
          },
        ) as Promise<void>;
      },
      waitForEvent(name, options) {
        return stepCall(
          name,
          "wait",
          (existing) => {
            if (existing) return { type: "", timeoutSeconds: 1 };
            if (
              !exactInput(options, ["type", "timeoutSeconds"], ["type", "timeoutSeconds"]) ||
              !scalarString(options.type) ||
              !validSeconds(options.timeoutSeconds, 1, 31_536_000)
            )
              throw new TypeError("Invalid wait options");
            return {
              type: options.type as string,
              timeoutSeconds: options.timeoutSeconds as number,
            };
          },
          async (current, validated) => {
            const record = stepOf(current, name) as
              | Extract<StepRecord, { kind: "wait"; state: "pending" }>
              | undefined;
            const type = record?.type ?? validated.type,
              due = record?.due ?? now() + validated.timeoutSeconds * 1000;
            const match = current.events.find(
              (event) => event.type === type && event.acceptedAt <= due,
            );
            if (match) {
              const committedAt = now();
              const committed = await transact(function* () {
                const latest = yield* get<Instance>(INSTANCE(uid), instanceKey(id)),
                  state = yield* get<State>(STATE, uid);
                if (
                  state?.phase !== "ready" ||
                  state.budgetMode !== fundingMode ||
                  !latest ||
                  latest.epoch !== epoch ||
                  latest.stopRequested
                )
                  return false;
                const index = latest.events.findIndex((event) => event.sequence === match.sequence);
                if (index < 0) return false;
                let permit: WorkflowPermit | undefined;
                if (!record) {
                  if (latest.budgetRequired === true) {
                    if (!budget) return false;
                    permit = (yield* consume(uid, committedAt, "waitForEvent")) ?? undefined;
                    if (!permit) return false;
                  } else if (budget) return false;
                }
                latest.events.splice(index, 1);
                setStep(latest, name, {
                  kind: "wait",
                  state: "success",
                  ...(match.payload === undefined ? {} : { value: match.payload }),
                });
                if (!record)
                  yield* recordWorkflowMeter(uid, latest, committedAt, "waitForEvent", permit);
                yield* put(INSTANCE(uid), instanceKey(id), latest);
                return true;
              });
              if (!committed) return interrupt();
              return match.payload;
            }
            if (record && now() >= due) {
              if (
                !(await saveStep(
                  uid,
                  id,
                  epoch,
                  name,
                  {
                    kind: "wait",
                    state: "failure",
                    error: "wait_timeout",
                  },
                  undefined,
                  budget,
                ))
              )
                return interrupt();
              throw hostError("wait_timeout");
            }
            if (
              !record &&
              !(await saveStep(
                uid,
                id,
                epoch,
                name,
                { kind: "wait", state: "pending", due, type },
                now(),
                budget,
              ))
            )
              return interrupt();
            return interrupt();
          },
        ) as Promise<DataDocument | undefined>;
      },
    };
    const outcome = Promise.resolve()
      .then(async () => {
        if (abort.signal.aborted || !stillSelected()) return interrupt();
        let permitted = false;
        try {
          permitted = await owned(true);
        } catch {
          /* fail closed */
        }
        if (!permitted || abort.signal.aborted) return interrupt();
        return context.run(
          { instanceId: id, ...(instance.params === undefined ? {} : { params: instance.params }) },
          step,
          abort.signal,
        );
      })
      .then(
        (value) => ({ kind: "complete" as const, value }),
        (error) => ({ kind: "error" as const, error }),
      );
    const result = await Promise.race([
      outcome,
      suspended.promise.then(() => ({ kind: "suspend" as const })),
    ]);
    if (
      !(await retire(uid, id, {
        ...instance,
        epoch,
        status: "running",
        versionUid: selection.versionUid,
      }))
    )
      return false;
    if (result.kind !== "suspend" && inStep) fatal = "step_definition_mismatch";
    if (result.kind === "suspend") {
      await transact(function* () {
        const latest = yield* get<Instance>(INSTANCE(uid), instanceKey(id));
        if (!latest || latest.epoch !== epoch || latest.stopRequested) return;
        const waiting = Object.values(latest.steps).find(pending);
        yield* retireWorkflowMeter(uid, latest);
        if (latest.meterStarted === false && latest.budgetStart) latest.budgetStartUnused = true;
        latest.status = waiting?.kind === "wait" ? "waiting" : "sleeping";
        latest.epoch++;
        yield* put(INSTANCE(uid), instanceKey(id), latest);
      });
      return true;
    }
    if (fatal) {
      await end(uid, id, epoch, "errored", undefined, { reason: fatal });
      return true;
    }
    if (now() - instance.createdAt >= 31_536_000_000) {
      await end(uid, id, epoch, "errored", undefined, { reason: "lifetime_exceeded" });
      return true;
    }
    if (result.kind === "error") {
      const reason: WorkflowFailure =
        result.error instanceof Error &&
        hostErrors.has(result.error) &&
        result.error.name === "step_failed"
          ? "step_failed"
          : "run_threw";
      await end(uid, id, epoch, "errored", undefined, { reason });
      return true;
    }
    let output: DataDocument | undefined;
    try {
      output = dataDocument(result.value, true);
    } catch {
      await end(uid, id, epoch, "errored", undefined, { reason: "run_threw" });
      return true;
    }
    await end(uid, id, epoch, "complete", output);
    return true;
  }
  async function saveStep(
    uid: string,
    id: string,
    epoch: number,
    name: string,
    record: StepRecord,
    meterAt?: number,
    selectedBudget?: WorkflowBudget,
  ) {
    const { consume } = workflowAdmission(organization, selectedBudget);
    return transact(function* () {
      const current = yield* get<Instance>(INSTANCE(uid), instanceKey(id)),
        state = yield* get<State>(STATE, uid);
      if (
        state?.phase !== "ready" ||
        state.budgetMode !== (selectedBudget ? "paid" : "free") ||
        !current ||
        current.budgetRequired !== Boolean(selectedBudget) ||
        current.epoch !== epoch ||
        current.stopRequested
      )
        return false;
      if (current.budgetAttempt) return false;
      if (meterAt !== undefined && stepOf(current, name)) return false;
      let permit: WorkflowPermit | undefined;
      if (meterAt !== undefined) {
        if (current.budgetRequired === true) {
          if (!selectedBudget) return false;
          permit =
            (yield* consume(uid, meterAt, record.kind === "wait" ? "waitForEvent" : "sleep")) ??
            undefined;
          if (!permit) return false;
        } else if (selectedBudget) return false;
      }
      setStep(current, name, record);
      if (meterAt !== undefined)
        yield* recordWorkflowMeter(
          uid,
          current,
          meterAt,
          record.kind === "wait" ? "waitForEvent" : "sleep",
          permit,
        );
      yield* put(INSTANCE(uid), instanceKey(id), current);
      return true;
    });
  }
  async function end(
    uid: string,
    id: string,
    epoch: number,
    status: "complete" | "errored",
    output?: DataDocument,
    error?: Instance["error"],
  ) {
    await transact(function* () {
      const current = yield* get<Instance>(INSTANCE(uid), instanceKey(id)),
        state = yield* get<State>(STATE, uid);
      if (
        state?.phase !== "ready" ||
        !current ||
        current.epoch !== epoch ||
        current.stopRequested ||
        terminal(current.status)
      )
        return;
      yield* retireWorkflowMeter(uid, current);
      current.status = status;
      current.epoch++;
      current.terminalAt = now();
      current.events = [];
      if (output !== undefined) current.output = output;
      if (error) current.error = error;
      yield* put(INSTANCE(uid), instanceKey(id), current);
    });
  }
  function due(instance: Instance, at: number) {
    const waiting = Object.values(instance.steps).find(pending);
    if (!waiting) return true;
    if (
      waiting.kind === "wait" &&
      instance.events.some((e) => e.type === waiting.type && e.acceptedAt <= waiting.due)
    )
      return true;
    return at >= waiting.due;
  }
}
