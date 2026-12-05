import { canonicalJson } from "../json.ts";
import type { JsonObject, Row, Sql } from "../ports.ts";
import { EDGE_FORM_URLS } from "./edge-catalog.ts";
import { edgeBackendSpace } from "./edge-forms.ts";
import { isIdentifier, isPlainObject, ownGet } from "./validation.ts";
import { readActiveV1WorkerDeployment } from "./worker-publication-state.ts";

const DB_NOW_MS =
  "(CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER))";

export interface V1ActorNamespaceScope {
  readonly principal: string;
  readonly namespaceUid: string;
}

export interface V1ActorNamespaceSqlGraph {
  readonly scope: V1ActorNamespaceScope;
  readonly space: string;
  readonly workerUid: string;
  readonly className: string;
  readonly generation: number;
  readonly confirmedGeneration: number | null;
  readonly operationId: string;
  readonly workerGeneration: number;
  readonly authorityKey: string;
}

export interface V1ActorNamespaceDeleteClaim {
  readonly scope: V1ActorNamespaceScope;
  readonly space: string;
  readonly backendId: string;
  readonly workerUid: string;
  readonly className: string;
  readonly operationId: string;
  readonly leaseToken: string;
  readonly generation: number;
  readonly confirmedGeneration: number;
  readonly authorityKey: string;
}

export interface V1ActorNamespaceSqlGraphReader {
  readGraph(scope: V1ActorNamespaceScope): Promise<V1ActorNamespaceSqlGraph | null>;
  readAcceptedOperationGraph(
    scope: V1ActorNamespaceScope,
    operation: { readonly operationId: string; readonly leaseToken: string },
  ): Promise<V1ActorNamespaceSqlGraph | null>;
  readAcceptedDeleteOperation(
    scope: V1ActorNamespaceScope,
    operation: { readonly operationId: string; readonly leaseToken: string },
  ): Promise<V1ActorNamespaceDeleteClaim | null>;
  hasNamespaceAuthority(scope: V1ActorNamespaceScope): Promise<boolean>;
  hasActiveDeployment(
    graph: Pick<V1ActorNamespaceSqlGraph, "scope" | "authorityKey" | "workerUid">,
  ): Promise<boolean>;
  stillCurrent(graph: Pick<V1ActorNamespaceSqlGraph, "scope" | "authorityKey">): Promise<boolean>;
}

function parseActorSpec(
  raw: unknown,
): { readonly workerUid: string; readonly className: string } | null {
  if (typeof raw !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) return null;
    const workerUid = ownGet(parsed.worker, "resourceUid");
    const className = ownGet(parsed, "className");
    if (!isIdentifier(workerUid) || typeof className !== "string" || className.length === 0) {
      return null;
    }
    return { workerUid, className };
  } catch {
    return null;
  }
}

function backendTargetKey(backendId: unknown): string | null {
  if (typeof backendId !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(backendId);
    if (
      Array.isArray(parsed) &&
      parsed.length === 3 &&
      parsed[0] === "v2" &&
      typeof parsed[1] === "string" &&
      typeof parsed[2] === "string"
    ) {
      return parsed[2];
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Clean Takoform v1 SQL graph reader for ActorNamespace/1.0.0/ over tf_v1_resources,
 * tf_v1_operations, and tf_v1_resource_references.
 */
export function createV1ActorNamespaceSqlGraphReader(options: {
  readonly sql: Sql;
  readonly targetKey: string;
}): V1ActorNamespaceSqlGraphReader {
  const { sql, targetKey } = options;
  if (!sql || typeof targetKey !== "string" || !targetKey.trim()) {
    throw new TypeError("ActorNamespace v1 SQL and targetKey are required");
  }

  async function queryNamespaceWithWorker(
    scope: V1ActorNamespaceScope,
    refSets: readonly ("confirmed" | "pending")[],
  ): Promise<Row | null> {
    const refPlaceholders = refSets.map(() => "?").join(", ");
    const rows = await sql.query(
      `SELECT ns.uid, ns.principal, ns.backend_id, ns.target_key,
              ns.generation, ns.confirmed_generation, ns.phase,
              ns.spec_json, ns.confirmed_spec_json, ns.last_operation,
              ns.busy_operation, ns.deleted_at,
              op.action, op.status, op.effect, op.generation AS op_generation,
              op.accepted_spec_json, op.lease_token AS op_lease_token,
              op.dispatch_possible AS op_dispatch_possible,
              CASE WHEN op.lease_until_ms > ${DB_NOW_MS} THEN 1 ELSE 0 END AS op_lease_live,
              worker.uid AS worker_uid, worker.form_url AS worker_form_url,
              worker.deleted_at AS worker_deleted_at, worker.phase AS worker_phase,
              worker.confirmed_generation AS worker_confirmed_generation,
              worker.generation AS worker_generation,
              worker.backend_id AS worker_backend_id
       FROM tf_v1_resources ns
       JOIN tf_v1_operations op ON op.id = ns.last_operation
       JOIN tf_v1_resources worker
         ON worker.uid = json_extract(ns.spec_json, '$.worker.resourceUid')
        AND worker.principal = ns.principal
       WHERE ns.uid = ? AND ns.principal = ? AND ns.form_url = ?
         AND ns.target_key = ns.uid
         AND EXISTS (
           SELECT 1 FROM tf_v1_resource_references edge
           WHERE edge.principal = ns.principal
             AND edge.source_uid = ns.uid
             AND edge.target_uid = worker.uid
             AND edge.ref_set IN (${refPlaceholders})
         )
       LIMIT 2`,
      [scope.namespaceUid, scope.principal, EDGE_FORM_URLS.ActorNamespace, ...refSets],
    );
    return rows.length === 1 ? (rows[0] ?? null) : null;
  }

  async function readAccepted(
    scope: V1ActorNamespaceScope,
    heldOperation?: { readonly operationId: string; readonly leaseToken: string },
  ): Promise<V1ActorNamespaceSqlGraph | null> {
    const exactScope: V1ActorNamespaceScope = {
      principal: scope.principal,
      namespaceUid: scope.namespaceUid,
    };
    const row = await queryNamespaceWithWorker(
      exactScope,
      heldOperation ? ["pending"] : ["confirmed"],
    );
    if (!row) return null;
    if (
      row.uid !== exactScope.namespaceUid ||
      row.principal !== exactScope.principal ||
      row.deleted_at !== null ||
      backendTargetKey(row.backend_id) !== targetKey ||
      row.worker_form_url !== EDGE_FORM_URLS.ModuleWorker ||
      row.worker_deleted_at !== null ||
      row.worker_phase === "deleting" ||
      typeof row.worker_confirmed_generation !== "number" ||
      typeof row.generation !== "number" ||
      typeof row.last_operation !== "string"
    ) {
      return null;
    }
    if (heldOperation) {
      if (
        row.busy_operation !== heldOperation.operationId ||
        row.last_operation !== heldOperation.operationId ||
        row.op_lease_token !== heldOperation.leaseToken ||
        row.op_dispatch_possible !== 1 ||
        row.op_lease_live !== 1 ||
        row.status !== "pending" ||
        (row.action !== "create" && row.action !== "update") ||
        row.op_generation !== row.generation ||
        row.accepted_spec_json !== row.spec_json
      ) {
        return null;
      }
    } else if (
      row.busy_operation !== null ||
      row.phase !== "idle" ||
      typeof row.confirmed_generation !== "number" ||
      row.confirmed_generation !== row.generation ||
      row.confirmed_spec_json !== row.spec_json
    ) {
      return null;
    }
    const spec = parseActorSpec(row.spec_json);
    if (!spec || spec.workerUid !== row.worker_uid) return null;
    const space = edgeBackendSpace(exactScope.principal);
    const authorityKey = canonicalJson({
      namespaceUid: row.uid,
      principal: row.principal,
      space,
      targetKey,
      generation: row.generation,
      confirmedGeneration: row.confirmed_generation,
      operationId: row.last_operation,
      spec: JSON.parse(String(row.spec_json)) as JsonObject,
      workerUid: spec.workerUid,
      workerGeneration: row.worker_confirmed_generation,
    });
    return {
      scope: exactScope,
      space,
      workerUid: spec.workerUid,
      className: spec.className,
      generation: row.generation,
      confirmedGeneration:
        typeof row.confirmed_generation === "number" ? row.confirmed_generation : null,
      operationId: row.last_operation,
      workerGeneration: row.worker_confirmed_generation,
      authorityKey,
    };
  }

  async function readAcceptedDeleteOperation(
    scope: V1ActorNamespaceScope,
    operation: { readonly operationId: string; readonly leaseToken: string },
  ): Promise<V1ActorNamespaceDeleteClaim | null> {
    if (!operation.operationId || !operation.leaseToken) return null;
    const exactScope: V1ActorNamespaceScope = {
      principal: scope.principal,
      namespaceUid: scope.namespaceUid,
    };
    const rows = await sql.query(
      `SELECT ns.uid, ns.principal, ns.backend_id, ns.generation, ns.confirmed_generation,
              ns.spec_json, op.id AS op_id, op.lease_token AS op_lease_token
       FROM tf_v1_resources ns
       JOIN tf_v1_operations op ON op.id = ns.last_operation
       WHERE ns.uid = ? AND ns.principal = ? AND ns.form_url = ?
         AND ns.target_key = ns.uid AND ns.deleted_at IS NULL
         AND ns.phase = 'deleting' AND ns.busy_operation = op.id
         AND ns.generation = op.generation
         AND op.id = ? AND op.lease_token = ?
         AND op.action = 'delete' AND op.status = 'pending'
         AND op.dispatch_possible = 1 AND op.lease_until_ms > ${DB_NOW_MS}
         AND op.resource_uid = ns.uid AND op.principal = ns.principal
         AND op.accepted_spec_json = ns.spec_json
       LIMIT 2`,
      [
        exactScope.namespaceUid,
        exactScope.principal,
        EDGE_FORM_URLS.ActorNamespace,
        operation.operationId,
        operation.leaseToken,
      ],
    );
    const row = rows.length === 1 ? rows[0] : undefined;
    if (
      !row ||
      backendTargetKey(row.backend_id) !== targetKey ||
      typeof row.generation !== "number" ||
      typeof row.confirmed_generation !== "number"
    ) {
      return null;
    }
    const spec = parseActorSpec(row.spec_json);
    if (!spec) return null;
    const space = edgeBackendSpace(exactScope.principal);
    return {
      scope: exactScope,
      space,
      backendId: String(row.backend_id),
      workerUid: spec.workerUid,
      className: spec.className,
      operationId: operation.operationId,
      leaseToken: operation.leaseToken,
      generation: row.generation,
      confirmedGeneration: row.confirmed_generation,
      authorityKey: canonicalJson({
        scope: exactScope,
        space,
        targetKey,
        backendId: String(row.backend_id),
        operationId: operation.operationId,
        generation: row.generation,
        confirmedGeneration: row.confirmed_generation,
        workerUid: spec.workerUid,
        className: spec.className,
      }),
    };
  }

  async function hasActiveDeployment(
    graph: Pick<V1ActorNamespaceSqlGraph, "scope" | "authorityKey" | "workerUid">,
  ): Promise<boolean> {
    const current = await readAccepted(graph.scope);
    if (current?.authorityKey !== graph.authorityKey) return false;
    const deployment = await readActiveV1WorkerDeployment(sql, {
      principal: graph.scope.principal,
      workerUid: graph.workerUid,
    });
    return Boolean(deployment?.active && deployment.ready);
  }

  return {
    readGraph: (scope) => readAccepted(scope),
    readAcceptedOperationGraph: (scope, operation) => readAccepted(scope, operation),
    readAcceptedDeleteOperation,
    async hasNamespaceAuthority(scope): Promise<boolean> {
      const rows = await sql.query(
        `SELECT phase, confirmed_generation, deleted_at
         FROM tf_v1_resources
         WHERE uid = ? AND principal = ? AND form_url = ?
         LIMIT 1`,
        [scope.namespaceUid, scope.principal, EDGE_FORM_URLS.ActorNamespace],
      );
      const row = rows[0];
      return Boolean(
        row &&
          row.deleted_at === null &&
          row.confirmed_generation !== null &&
          row.phase !== "deleting",
      );
    },
    hasActiveDeployment,
    async stillCurrent(graph): Promise<boolean> {
      return (await readAccepted(graph.scope))?.authorityKey === graph.authorityKey;
    },
  };
}
