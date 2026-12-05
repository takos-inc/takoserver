import type { JsonObject, Sql } from "../ports.ts";
import type { V2Backend, V2BackendResult, V2Execution } from "../takoform-v2/types.ts";
import { createV1ActorNamespaceSqlGraphReader } from "./actor-namespace-sql-graph.ts";
import { EDGE_FORM_URLS } from "./edge-catalog.ts";
import { edgeBackendSpace } from "./edge-forms.ts";
import { temporarilyUnavailable } from "./problem.ts";
import { isIdentifier, isPlainObject, ownGet } from "./validation.ts";
import { hasLiveV1InboundReferences, ownsV1OperationClaim } from "./worker-publication-state.ts";

export const V1_ACTOR_NAMESPACE_BACKEND_ID = "takoform-v1-actor-namespace-sql-v1";

export interface V1ActorNamespaceRegistrationInput {
  readonly principal: string;
  readonly space: string;
  readonly namespaceUid: string;
  readonly workerUid: string;
  readonly className: string;
  readonly generation: number;
  readonly operationId: string;
  readonly leaseToken: string;
  readonly targetKey: string;
}

export interface V1ActorNamespaceCounts {
  readonly ready?: boolean;
  readonly activeActorCount: number;
  readonly pendingAlarmCount: number;
  readonly openSocketCount: number;
}

export interface V1ActorNamespaceObserved {
  readonly ready: boolean;
  readonly activeActorCount: number;
  readonly pendingAlarmCount: number;
  readonly openSocketCount: number;
}

export interface V1ActorNamespaceRuntimePort {
  register(
    input: V1ActorNamespaceRegistrationInput,
  ): Promise<"registered" | "continue" | "unknown">;
  unregister(
    input: V1ActorNamespaceRegistrationInput,
  ): Promise<"unregistered" | "continue" | "unknown">;
  observeCounts(input: {
    readonly principal: string;
    readonly space: string;
    readonly namespaceUid: string;
    readonly workerUid: string;
    readonly className: string;
    readonly targetKey: string;
  }): Promise<V1ActorNamespaceCounts | { readonly kind: "unknown" }>;
}

export interface V1ActorNamespaceBackendOptions {
  readonly sql: Sql;
  readonly targetKey: string;
  readonly runtime: V1ActorNamespaceRuntimePort;
  readonly backendId?: string;
}

function validCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseSpec(
  spec: JsonObject,
): { readonly workerUid: string; readonly className: string } | null {
  const workerUid = ownGet(spec.worker, "resourceUid");
  const className = ownGet(spec, "className");
  if (!isIdentifier(workerUid) || typeof className !== "string" || className.length === 0) {
    return null;
  }
  return { workerUid, className };
}

function validateCounts(
  raw: V1ActorNamespaceCounts | { readonly kind: "unknown" },
  defaultReady: boolean,
): V1ActorNamespaceObserved | null {
  if (!isPlainObject(raw) || "kind" in raw) return null;
  const counts = raw as V1ActorNamespaceCounts;
  if (
    !validCount(counts.activeActorCount) ||
    !validCount(counts.pendingAlarmCount) ||
    !validCount(counts.openSocketCount) ||
    (counts.ready !== undefined && typeof counts.ready !== "boolean")
  ) {
    return null;
  }
  return {
    ready: counts.ready ?? defaultReady,
    activeActorCount: counts.activeActorCount,
    pendingAlarmCount: counts.pendingAlarmCount,
    openSocketCount: counts.openSocketCount,
  };
}

async function hasCustodyTable(sql: Sql): Promise<boolean> {
  const rows = await sql.query(
    "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'tf_v1_actor_namespace_custody' LIMIT 1",
  );
  return rows.length === 1;
}

async function claimRegisteringCustody(
  sql: Sql,
  input: V1ActorNamespaceRegistrationInput,
): Promise<boolean> {
  if (!(await hasCustodyTable(sql))) return false;
  const nowMs = Date.now();
  const existing = await sql.query(
    "SELECT state, worker_uid, class_name FROM tf_v1_actor_namespace_custody WHERE namespace_uid = ? AND principal = ? LIMIT 1",
    [input.namespaceUid, input.principal],
  );
  try {
    if (existing.length === 0) {
      const write = await sql.run(
        `INSERT INTO tf_v1_actor_namespace_custody
           (namespace_uid, principal, worker_uid, class_name, state, generation,
            operation_id, lease_token, updated_at_ms)
         VALUES (?, ?, ?, ?, 'registering', ?, ?, ?, ?)`,
        [
          input.namespaceUid,
          input.principal,
          input.workerUid,
          input.className,
          input.generation,
          input.operationId,
          input.leaseToken,
          nowMs,
        ],
      );
      return write.changes === 1;
    }
    const row = existing[0];
    if (
      !row ||
      (row.state !== "registering" && row.state !== "registered") ||
      row.worker_uid !== input.workerUid ||
      row.class_name !== input.className
    ) {
      return false;
    }
    const write = await sql.run(
      `UPDATE tf_v1_actor_namespace_custody
       SET generation = ?, operation_id = ?, lease_token = ?, updated_at_ms = ?
       WHERE namespace_uid = ? AND principal = ? AND state IN ('registering', 'registered')`,
      [
        input.generation,
        input.operationId,
        input.leaseToken,
        nowMs,
        input.namespaceUid,
        input.principal,
      ],
    );
    return write.changes === 1;
  } catch {
    return false;
  }
}

async function recordRegisteredCustody(
  sql: Sql,
  input: V1ActorNamespaceRegistrationInput,
): Promise<boolean> {
  if (!(await hasCustodyTable(sql))) return false;
  const nowMs = Date.now();
  try {
    const write = await sql.run(
      `UPDATE tf_v1_actor_namespace_custody
       SET state = 'registered', generation = ?, operation_id = ?, lease_token = ?, updated_at_ms = ?
       WHERE namespace_uid = ? AND principal = ? AND worker_uid = ? AND class_name = ?
         AND state IN ('registering', 'registered')`,
      [
        input.generation,
        input.operationId,
        input.leaseToken,
        nowMs,
        input.namespaceUid,
        input.principal,
        input.workerUid,
        input.className,
      ],
    );
    return write.changes === 1;
  } catch {
    return false;
  }
}

async function recordUnregisteredCustody(
  sql: Sql,
  input: V1ActorNamespaceRegistrationInput,
): Promise<boolean> {
  if (!(await hasCustodyTable(sql))) return false;
  const existing = await sql.query(
    "SELECT state FROM tf_v1_actor_namespace_custody WHERE namespace_uid = ? LIMIT 1",
    [input.namespaceUid],
  );
  if (existing.length === 0 || existing[0]?.state === "unregistered") return true;
  try {
    const write = await sql.run(
      `UPDATE tf_v1_actor_namespace_custody
       SET state = 'unregistered', generation = ?, operation_id = ?, lease_token = ?, updated_at_ms = ?
       WHERE namespace_uid = ? AND principal = ? AND state IN ('registering', 'registered')`,
      [
        input.generation,
        input.operationId,
        input.leaseToken,
        Date.now(),
        input.namespaceUid,
        input.principal,
      ],
    );
    return write.changes === 1;
  } catch {
    return false;
  }
}

/** Live observer for ActorNamespace/1.0.0/. */
export async function observeV1ActorNamespace(
  sql: Sql,
  identity: {
    readonly principal: string;
    readonly space: string;
    readonly resourceUid: string;
    readonly targetKey: string;
  },
  spec: JsonObject,
  runtime: Pick<V1ActorNamespaceRuntimePort, "observeCounts">,
): Promise<V1ActorNamespaceObserved> {
  if (identity.space !== edgeBackendSpace(identity.principal)) {
    return { ready: false, activeActorCount: 0, pendingAlarmCount: 0, openSocketCount: 0 };
  }
  const parsed = parseSpec(spec);
  if (!parsed) throw temporarilyUnavailable({ detail: "ActorNamespace spec is invalid." });
  const graphReader = createV1ActorNamespaceSqlGraphReader({
    sql,
    targetKey: identity.targetKey,
  });
  const hasAuthority = await graphReader.hasNamespaceAuthority({
    principal: identity.principal,
    namespaceUid: identity.resourceUid,
  });
  const raw = await runtime.observeCounts({
    principal: identity.principal,
    space: identity.space,
    namespaceUid: identity.resourceUid,
    workerUid: parsed.workerUid,
    className: parsed.className,
    targetKey: identity.targetKey,
  });
  const observed = validateCounts(raw, hasAuthority);
  if (!observed) {
    throw temporarilyUnavailable({ detail: "ActorNamespace runtime counts are unavailable." });
  }
  return observed;
}

/** Native Takoform v1 backend for ActorNamespace/1.0.0/. */
export function createV1ActorNamespaceBackend(options: V1ActorNamespaceBackendOptions): V2Backend {
  const { sql, targetKey, runtime, backendId = V1_ACTOR_NAMESPACE_BACKEND_ID } = options;
  if (
    !sql ||
    typeof targetKey !== "string" ||
    !targetKey.trim() ||
    typeof runtime?.register !== "function" ||
    typeof runtime?.unregister !== "function" ||
    typeof runtime?.observeCounts !== "function"
  ) {
    throw new TypeError("ActorNamespace v1 requires SQL, targetKey, and runtime port");
  }
  if (typeof backendId !== "string" || !backendId.trim()) {
    throw new TypeError("ActorNamespace backendId is required");
  }
  const graphReader = createV1ActorNamespaceSqlGraphReader({ sql, targetKey });

  async function apply(execution: V2Execution): Promise<V2BackendResult> {
    if (
      execution.form !== EDGE_FORM_URLS.ActorNamespace ||
      execution.backendId !== backendId ||
      execution.targetKey !== targetKey
    ) {
      return { kind: "unknown" };
    }
    if (
      !(await ownsV1OperationClaim(sql, execution, {
        expectedFormUrl: EDGE_FORM_URLS.ActorNamespace,
      }))
    ) {
      return { kind: "unknown" };
    }
    const parsed = parseSpec(execution.spec);
    if (!parsed) {
      return {
        kind: "no_effect",
        code: "invalid_spec",
        message: "ActorNamespace spec is invalid.",
      };
    }
    const registration: V1ActorNamespaceRegistrationInput = {
      principal: execution.principal,
      space: execution.space,
      namespaceUid: execution.resourceUid,
      workerUid: parsed.workerUid,
      className: parsed.className,
      generation: execution.generation,
      operationId: execution.operationId,
      leaseToken: execution.leaseToken,
      targetKey,
    };

    if (execution.action === "delete") {
      if (!(await hasCustodyTable(sql))) return { kind: "unknown" };
      if (
        await hasLiveV1InboundReferences(sql, {
          principal: execution.principal,
          targetUid: execution.resourceUid,
        })
      ) {
        return {
          kind: "unknown",
          code: "resource_referenced",
          message: "ActorNamespace still has live inbound references.",
        };
      }
      const outcome = await runtime.unregister(registration);
      if (outcome === "continue") return { kind: "continue" };
      if (outcome !== "unregistered") return { kind: "unknown" };
      if (!(await recordUnregisteredCustody(sql, registration))) {
        return { kind: "unknown" };
      }
      if (
        !(await ownsV1OperationClaim(sql, execution, {
          expectedFormUrl: EDGE_FORM_URLS.ActorNamespace,
        }))
      ) {
        return { kind: "unknown" };
      }
      return { kind: "complete", observed: {}, output: {} };
    }

    const acceptedGraph = await graphReader.readAcceptedOperationGraph(
      { principal: execution.principal, namespaceUid: execution.resourceUid },
      { operationId: execution.operationId, leaseToken: execution.leaseToken },
    );
    if (!acceptedGraph) return { kind: "unknown" };
    if (!(await claimRegisteringCustody(sql, registration))) {
      return { kind: "unknown" };
    }

    const registered = await runtime.register(registration);
    if (registered === "continue") return { kind: "continue" };
    if (registered !== "registered") return { kind: "unknown" };
    if (!(await recordRegisteredCustody(sql, registration))) {
      return { kind: "unknown" };
    }

    const rawCounts = await runtime.observeCounts({
      principal: execution.principal,
      space: execution.space,
      namespaceUid: execution.resourceUid,
      workerUid: parsed.workerUid,
      className: parsed.className,
      targetKey,
    });
    const observed = validateCounts(rawCounts, true);
    if (!observed) return { kind: "unknown" };
    if (
      !(await ownsV1OperationClaim(sql, execution, {
        expectedFormUrl: EDGE_FORM_URLS.ActorNamespace,
      }))
    ) {
      return { kind: "unknown" };
    }
    return {
      kind: "complete",
      observed: {
        ready: observed.ready,
        activeActorCount: observed.activeActorCount,
        pendingAlarmCount: observed.pendingAlarmCount,
        openSocketCount: observed.openSocketCount,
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
