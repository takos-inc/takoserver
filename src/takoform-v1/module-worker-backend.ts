import type { JsonObject, Sql } from "../ports.ts";
import { MODULE_WORKER_LIFECYCLE_BACKEND_ID } from "../takoform-v2/module-worker-lifecycle-backend.ts";
import type { V2Backend, V2BackendResult, V2Execution } from "../takoform-v2/types.ts";
import { EDGE_FORM_URLS } from "./edge-catalog.ts";
import { edgeBackendSpace } from "./edge-forms.ts";
import { temporarilyUnavailable } from "./problem.ts";
import { isIdentifier } from "./validation.ts";
import {
  countActiveV1WorkerInvocations,
  fenceExpiredV1WorkerInvocations,
} from "./worker-native-effects.ts";
import {
  hasLiveV1InboundReferences,
  ownsV1OperationClaim,
  readActiveV1WorkerDeployment,
  readConfirmedV1Resource,
} from "./worker-publication-state.ts";

export const V1_MODULE_WORKER_BACKEND_ID = "takoform-v1-module-worker-sql-v1";

export interface V1ModuleWorkerIdentity {
  readonly principal: string;
  readonly space: string;
  readonly resourceUid: string;
  readonly targetKey: string;
}

export type V1ModuleWorkerDeploymentInspection =
  | {
      readonly kind: "confirmed";
      readonly activeDeploymentUid: string | null;
      readonly ready?: boolean;
    }
  | { readonly kind: "unknown" };

export interface V1ModuleWorkerBackendOptions {
  readonly sql: Sql;
  readonly targetKey: string;
  readonly backendId?: string;
  /** Optional provider-side active deployment readback. Defaults to reading confirmed tf_v1_resources. */
  readonly inspectActiveDeployment?: (
    identity: V1ModuleWorkerIdentity,
  ) => Promise<V1ModuleWorkerDeploymentInspection>;
  /** Optional provider-side retirement verification before completing ModuleWorker DELETE. */
  readonly verifyRetired?: (execution: V2Execution) => Promise<"retired" | "draining" | "unknown">;
}

export interface V1ModuleWorkerObserved {
  readonly activeDeploymentUid: string | null;
  readonly ready: boolean;
}

function normalizeObserved(
  activeDeploymentUid: string | null,
  explicitReady?: boolean,
): V1ModuleWorkerObserved {
  if (activeDeploymentUid !== null && !isIdentifier(activeDeploymentUid)) {
    throw temporarilyUnavailable({ detail: "Invalid activeDeploymentUid observed." });
  }
  const ready = activeDeploymentUid !== null && (explicitReady ?? true);
  return {
    activeDeploymentUid: ready || activeDeploymentUid !== null ? activeDeploymentUid : null,
    ready,
  };
}

async function inspectDeployment(
  sql: Sql,
  identity: V1ModuleWorkerIdentity,
  inspector?: V1ModuleWorkerBackendOptions["inspectActiveDeployment"],
): Promise<V1ModuleWorkerDeploymentInspection> {
  if (identity.space !== edgeBackendSpace(identity.principal)) {
    return { kind: "confirmed", activeDeploymentUid: null, ready: false };
  }
  if (inspector) {
    return await inspector(identity);
  }
  const worker = await readConfirmedV1Resource(sql, {
    principal: identity.principal,
    uid: identity.resourceUid,
    formUrl: EDGE_FORM_URLS.ModuleWorker,
  });
  if (!worker) {
    return { kind: "confirmed", activeDeploymentUid: null, ready: false };
  }
  const active = await readActiveV1WorkerDeployment(sql, {
    principal: identity.principal,
    workerUid: identity.resourceUid,
  });
  if (!active) {
    return { kind: "confirmed", activeDeploymentUid: null, ready: false };
  }
  return {
    kind: "confirmed",
    activeDeploymentUid: active.active ? active.deploymentUid : null,
    ready: Boolean(active.active && active.ready),
  };
}

/** Live observer for ModuleWorker/1.0.0/. Returns `{ activeDeploymentUid, ready }`. */
export async function observeV1ModuleWorker(
  sql: Sql,
  identity: V1ModuleWorkerIdentity,
  options: Pick<V1ModuleWorkerBackendOptions, "inspectActiveDeployment"> = {},
): Promise<V1ModuleWorkerObserved> {
  const inspected = await inspectDeployment(sql, identity, options.inspectActiveDeployment);
  if (inspected.kind !== "confirmed") {
    throw temporarilyUnavailable({
      detail: "ModuleWorker active deployment could not be observed.",
    });
  }
  return normalizeObserved(inspected.activeDeploymentUid, inspected.ready);
}

async function hasInvocationTable(sql: Sql): Promise<boolean> {
  const rows = await sql.query(
    "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'tf_v1_worker_invocations' LIMIT 1",
  );
  return rows.length === 1;
}

/** Native Takoform v1 backend for ModuleWorker/1.0.0/. */
export function createV1ModuleWorkerBackend(options: V1ModuleWorkerBackendOptions): V2Backend {
  const {
    sql,
    targetKey,
    backendId = V1_MODULE_WORKER_BACKEND_ID,
    inspectActiveDeployment,
    verifyRetired,
  } = options;
  if (!sql || typeof targetKey !== "string" || !targetKey.trim()) {
    throw new TypeError("ModuleWorker SQL and targetKey are required");
  }
  if (
    typeof backendId !== "string" ||
    !backendId.trim() ||
    backendId === MODULE_WORKER_LIFECYCLE_BACKEND_ID
  ) {
    throw new TypeError("ModuleWorker v1 requires a distinct non-v2 backendId");
  }

  async function apply(execution: V2Execution): Promise<V2BackendResult> {
    if (
      execution.form !== EDGE_FORM_URLS.ModuleWorker ||
      execution.backendId !== backendId ||
      execution.targetKey !== targetKey
    ) {
      return { kind: "unknown" };
    }
    if (
      !(await ownsV1OperationClaim(sql, execution, {
        expectedFormUrl: EDGE_FORM_URLS.ModuleWorker,
      }))
    ) {
      return { kind: "unknown" };
    }

    if (execution.action === "delete") {
      if (
        await hasLiveV1InboundReferences(sql, {
          principal: execution.principal,
          targetUid: execution.resourceUid,
        })
      ) {
        return {
          kind: "unknown",
          code: "resource_referenced",
          message: "ModuleWorker still has live inbound references.",
        };
      }
      if (await hasInvocationTable(sql)) {
        await fenceExpiredV1WorkerInvocations(sql, {
          principal: execution.principal,
          workerUid: execution.resourceUid,
        });
        const remaining = await countActiveV1WorkerInvocations(sql, {
          principal: execution.principal,
          workerUid: execution.resourceUid,
        });
        if (remaining > 0) return { kind: "continue" };
      }
      if (verifyRetired) {
        const retired = await verifyRetired(execution);
        if (retired === "draining") return { kind: "continue" };
        if (retired !== "retired") return { kind: "unknown" };
      }
      if (
        !(await ownsV1OperationClaim(sql, execution, {
          expectedFormUrl: EDGE_FORM_URLS.ModuleWorker,
        }))
      ) {
        return { kind: "unknown" };
      }
      return { kind: "complete", observed: {}, output: {} };
    }

    const identity: V1ModuleWorkerIdentity = {
      principal: execution.principal,
      space: execution.space,
      resourceUid: execution.resourceUid,
      targetKey,
    };
    const inspected = await inspectDeployment(sql, identity, inspectActiveDeployment);
    if (inspected.kind !== "confirmed") return { kind: "unknown" };
    const observed = normalizeObserved(inspected.activeDeploymentUid, inspected.ready);
    if (
      !(await ownsV1OperationClaim(sql, execution, {
        expectedFormUrl: EDGE_FORM_URLS.ModuleWorker,
      }))
    ) {
      return { kind: "unknown" };
    }
    return {
      kind: "complete",
      observed: {
        activeDeploymentUid: observed.activeDeploymentUid,
        ready: observed.ready,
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
