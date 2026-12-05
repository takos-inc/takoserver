import type { Clock, JsonObject, Sql } from "../ports.ts";
import type { V2Backend, V2BackendResult, V2Execution } from "../takoform-v2/types.ts";
import { EDGE_FORM_URLS } from "./edge-catalog.ts";
import { isEdgeCron } from "./edge-cron.ts";
import { edgeBackendSpace } from "./edge-forms.ts";
import { temporarilyUnavailable } from "./problem.ts";
import { isIdentifier, ownGet } from "./validation.ts";
import {
  ownsV1OperationClaim,
  readActiveV1WorkerDeployment,
  readConfirmedV1Resource,
  type V1ActiveWorkerDeployment,
} from "./worker-publication-state.ts";

export const V1_WORKER_CRON_TRIGGER_BACKEND_ID = "takoform-v1-worker-cron-trigger-sql-v1";

const MINUTE_MS = 60_000;
const SEARCH_LIMIT_MS = 4 * 366 * 24 * 60 * MINUTE_MS;
const FIELD_RANGES = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 6],
] as const;

export interface V1WorkerCronTriggerIdentity {
  readonly principal: string;
  readonly space: string;
  readonly resourceUid: string;
  readonly targetKey: string;
}

export interface V1WorkerCronTriggerScheduleCheckInput extends V1WorkerCronTriggerIdentity {
  readonly workerUid: string;
  readonly cron: string;
  readonly deployment: V1ActiveWorkerDeployment | null;
}

export interface V1WorkerCronTriggerBackendOptions {
  readonly sql: Sql;
  readonly targetKey: string;
  readonly backendId?: string;
  readonly clock?: Clock;
  /** Optional provider-side verification that scheduled dispatch is live. */
  readonly verifyScheduleReady?: (
    input: V1WorkerCronTriggerScheduleCheckInput,
  ) => Promise<boolean | "unknown">;
}

export interface V1WorkerCronTriggerObserved {
  readonly cron: string;
  readonly timezone: "UTC";
  readonly scheduleReady: boolean;
  readonly nextMatchAt?: string;
}

function parseCronSets(expression: string): {
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly daysOfWeek: ReadonlySet<number>;
  readonly domRestricted: boolean;
  readonly dowRestricted: boolean;
} | null {
  if (!isEdgeCron(expression)) return null;
  const parts = expression.split(" ");
  const sets: Set<number>[] = [];
  for (const [index, [min, max]] of FIELD_RANGES.entries()) {
    const selected = new Set<number>();
    for (const term of (parts[index] ?? "").split(",")) {
      const match = /^(?:(\*)|(0|[1-9]\d*)(?:-(0|[1-9]\d*))?)(?:\/([1-9]\d*))?$/u.exec(term);
      if (!match) return null;
      const lo = match[1] ? min : Number(match[2]);
      const hi = match[1] ? max : Number(match[3] ?? match[2]);
      const step = Number(match[4] ?? 1);
      for (let value = lo; value <= hi; value += step) selected.add(value);
    }
    sets.push(selected);
  }
  return {
    minutes: sets[0] as Set<number>,
    hours: sets[1] as Set<number>,
    daysOfMonth: sets[2] as Set<number>,
    months: sets[3] as Set<number>,
    daysOfWeek: sets[4] as Set<number>,
    domRestricted: parts[2] !== "*",
    dowRestricted: parts[4] !== "*",
  };
}

/**
 * Compute the next UTC minute matching `cron` strictly after `afterMs`,
 * formatted in Edge Forms 1.0.0 `:00Z` RFC3339 format (no sub-second suffix).
 */
export function nextEdgeCronMatchAt(cron: string, afterMs: number): string | null {
  if (!Number.isSafeInteger(afterMs)) return null;
  const parsed = parseCronSets(cron);
  if (!parsed) return null;
  const dayMatches = (dom: number, dow: number) => {
    const mDom = parsed.daysOfMonth.has(dom);
    const mDow = parsed.daysOfWeek.has(dow);
    if (parsed.domRestricted && parsed.dowRestricted) return mDom || mDow;
    if (parsed.domRestricted) return mDom;
    if (parsed.dowRestricted) return mDow;
    return true;
  };
  const deadline = afterMs + SEARCH_LIMIT_MS;
  let candidate = Math.floor(afterMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  while (candidate <= deadline) {
    const date = new Date(candidate);
    if (!parsed.months.has(date.getUTCMonth() + 1)) {
      candidate = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
      continue;
    }
    if (!dayMatches(date.getUTCDate(), date.getUTCDay())) {
      candidate = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
      continue;
    }
    if (!parsed.hours.has(date.getUTCHours())) {
      candidate = Date.UTC(
        date.getUTCFullYear(),
        date.getUTCMonth(),
        date.getUTCDate(),
        date.getUTCHours() + 1,
      );
      continue;
    }
    if (!parsed.minutes.has(date.getUTCMinutes())) {
      candidate += MINUTE_MS;
      continue;
    }
    const iso = new Date(candidate).toISOString().replace(/\.\d{3}Z$/u, "Z");
    if (!iso.endsWith(":00Z") || !isEdgeCron(cron, new Date(iso))) return null;
    return iso;
  }
  return null;
}

function parseSpecFields(
  spec: JsonObject,
): { readonly workerUid: string; readonly cron: string } | null {
  const workerUid = ownGet(spec.worker, "resourceUid");
  const cron = ownGet(spec, "cron");
  if (!isIdentifier(workerUid) || !isEdgeCron(cron)) return null;
  return { workerUid, cron };
}

async function computeCronObservation(
  sql: Sql,
  identity: V1WorkerCronTriggerIdentity,
  spec: { readonly workerUid: string; readonly cron: string },
  options: {
    readonly clock?: Clock;
    readonly verifyScheduleReady?: V1WorkerCronTriggerBackendOptions["verifyScheduleReady"];
  },
): Promise<
  | { readonly kind: "ok"; readonly observed: V1WorkerCronTriggerObserved }
  | { readonly kind: "unknown" }
> {
  if (identity.space !== edgeBackendSpace(identity.principal)) {
    return {
      kind: "ok",
      observed: { cron: spec.cron, timezone: "UTC", scheduleReady: false },
    };
  }
  const worker = await readConfirmedV1Resource(sql, {
    principal: identity.principal,
    uid: spec.workerUid,
    formUrl: EDGE_FORM_URLS.ModuleWorker,
  });
  const deployment = worker
    ? await readActiveV1WorkerDeployment(sql, {
        principal: identity.principal,
        workerUid: spec.workerUid,
      })
    : null;
  const deploymentHasScheduled = Boolean(
    deployment?.active &&
      deployment.ready &&
      deployment.versions.length > 0 &&
      deployment.versions.every(
        (version) => version.observed.ready === true && version.handlers.includes("scheduled"),
      ),
  );

  let scheduleReady = Boolean(worker && deploymentHasScheduled);
  if (options.verifyScheduleReady) {
    const verdict = await options.verifyScheduleReady({
      ...identity,
      workerUid: spec.workerUid,
      cron: spec.cron,
      deployment,
    });
    if (verdict === "unknown") return { kind: "unknown" };
    scheduleReady = scheduleReady && verdict;
  }
  const nowMs = (options.clock ? options.clock() : new Date()).getTime();
  const nextMatchAt = scheduleReady ? nextEdgeCronMatchAt(spec.cron, nowMs) : null;
  if (!scheduleReady || nextMatchAt === null) {
    return {
      kind: "ok",
      observed: { cron: spec.cron, timezone: "UTC", scheduleReady: false },
    };
  }
  return {
    kind: "ok",
    observed: {
      cron: spec.cron,
      timezone: "UTC",
      scheduleReady: true,
      nextMatchAt,
    },
  };
}

/** Live observer for WorkerCronTrigger/1.0.0/. */
export async function observeV1WorkerCronTrigger(
  sql: Sql,
  identity: V1WorkerCronTriggerIdentity,
  spec: JsonObject,
  options: Pick<V1WorkerCronTriggerBackendOptions, "clock" | "verifyScheduleReady"> = {},
): Promise<V1WorkerCronTriggerObserved> {
  const parsed = parseSpecFields(spec);
  if (!parsed) {
    throw temporarilyUnavailable({ detail: "WorkerCronTrigger spec is invalid." });
  }
  const result = await computeCronObservation(sql, identity, parsed, options);
  if (result.kind !== "ok") {
    throw temporarilyUnavailable({ detail: "WorkerCronTrigger schedule state is unavailable." });
  }
  return result.observed;
}

/** Native Takoform v1 backend for WorkerCronTrigger/1.0.0/. */
export function createV1WorkerCronTriggerBackend(
  options: V1WorkerCronTriggerBackendOptions,
): V2Backend {
  const {
    sql,
    targetKey,
    backendId = V1_WORKER_CRON_TRIGGER_BACKEND_ID,
    clock,
    verifyScheduleReady,
  } = options;
  if (!sql || typeof targetKey !== "string" || !targetKey.trim()) {
    throw new TypeError("WorkerCronTrigger SQL and targetKey are required");
  }
  if (typeof backendId !== "string" || !backendId.trim()) {
    throw new TypeError("WorkerCronTrigger backendId is required");
  }

  async function apply(execution: V2Execution): Promise<V2BackendResult> {
    if (
      execution.form !== EDGE_FORM_URLS.WorkerCronTrigger ||
      execution.backendId !== backendId ||
      execution.targetKey !== targetKey
    ) {
      return { kind: "unknown" };
    }
    if (
      !(await ownsV1OperationClaim(sql, execution, {
        expectedFormUrl: EDGE_FORM_URLS.WorkerCronTrigger,
      }))
    ) {
      return { kind: "unknown" };
    }
    if (execution.action === "delete") {
      return { kind: "complete", observed: {}, output: {} };
    }
    const parsed = parseSpecFields(execution.spec);
    if (!parsed) {
      return {
        kind: "no_effect",
        code: "invalid_spec",
        message: "WorkerCronTrigger spec is invalid.",
      };
    }
    const worker = await readConfirmedV1Resource(sql, {
      principal: execution.principal,
      uid: parsed.workerUid,
      formUrl: EDGE_FORM_URLS.ModuleWorker,
    });
    if (!worker) {
      return {
        kind: "unknown",
        code: "worker_unconfirmed",
        message: "Target ModuleWorker is not confirmed.",
      };
    }
    const identity: V1WorkerCronTriggerIdentity = {
      principal: execution.principal,
      space: execution.space,
      resourceUid: execution.resourceUid,
      targetKey,
    };
    const result = await computeCronObservation(sql, identity, parsed, {
      ...(clock ? { clock } : {}),
      ...(verifyScheduleReady ? { verifyScheduleReady } : {}),
    });
    if (result.kind !== "ok") {
      return {
        kind: "unknown",
        code: "schedule_unconfirmed",
        message: "The schedule operation is not yet confirmed.",
      };
    }
    if (
      !(await ownsV1OperationClaim(sql, execution, {
        expectedFormUrl: EDGE_FORM_URLS.WorkerCronTrigger,
      }))
    ) {
      return { kind: "unknown" };
    }
    return {
      kind: "complete",
      observed: {
        cron: result.observed.cron,
        timezone: result.observed.timezone,
        scheduleReady: result.observed.scheduleReady,
        ...(result.observed.nextMatchAt !== undefined
          ? { nextMatchAt: result.observed.nextMatchAt }
          : {}),
      } satisfies JsonObject,
      output: {},
    };
  }

  return {
    id: backendId,
    targetKey,
    execute: apply,
    reconcile: apply,
  };
}
