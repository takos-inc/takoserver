import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Clock, ObjectStore, Sql } from "./ports.ts";
import { createSelfhostV2KvStore } from "./providers/selfhost-v2-kv-store.ts";
import { createSelfhostV2ObjectBucketStore } from "./providers/selfhost-v2-object-bucket-store.ts";
import {
  createSelfhostV2SQLiteStore,
  type SQLiteNativeExecution,
  type SQLiteStoreProofPort,
} from "./providers/selfhost-v2-sqlite-store.ts";
import type { SelfhostContainerBootstrap } from "./selfhost-container-bootstrap.ts";
import { runSelfhostKvOperation, selfhostKvOperationErrorCode } from "./selfhost-data-planes.ts";
import { SELFHOST_MEMORY_DATA_ROOT } from "./selfhost-data-root.ts";
import { createSelfhostPublicHttpsArtifactFetch } from "./selfhost-public-https-artifact-fetch.ts";
import type { SelfhostV1WorkerBackendsSelection } from "./selfhost-v1-worker-composition.ts";
import { parseStrictJson } from "./strict-json.ts";
import { EDGE_FORM_URLS } from "./takoform-v1/edge-catalog.ts";
import { edgeBackendSpace } from "./takoform-v1/edge-forms.ts";
import {
  createTakoformV1NativeBackends,
  type TakoformV1ContainerOptions,
  type TakoformV1NativeBackendOptions,
  type TakoformV1SQLiteStore,
} from "./takoform-v1/native-backends.ts";
import { applyTakoformV1Schema } from "./takoform-v1/schema.ts";
import {
  applyTakoformV1CustodySchema,
  applyTakoformV1StatefulSchema,
  applyTakoformV1WorkersSchema,
} from "./takoform-v1/worker-schema.ts";
import {
  createV2HeldArtifactSource,
  type V2ArtifactSource,
  type V2HeldArtifactEntry,
} from "./takoform-v2/forms/artifact-source.ts";
import { createV2HeldOrPublicArtifactSource } from "./takoform-v2/forms/public-https-artifact-source.ts";
import {
  createSQLiteMigrationApplicationNativePort,
  readSQLiteMigrationLedger,
} from "./takoform-v2/sqlite-migration-application-native.ts";

export const SELFHOST_V1_DEFAULT_TARGET_KEY = "selfhost-v1-primary";
const SELFHOST_V1_SQLITE_BACKEND_ID = "selfhost-v1-sqlite-database";
const MAX_HELD_ARTIFACTS_BYTES = 8 * 1_024 * 1_024;
const TARGET_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const V1_DISCOVERY_PATH = "/.well-known/takoform";

export interface SelfhostTakoformV1RuntimeEnvironment {
  readonly TAKOSERVER_V1_PUBLIC_ARTIFACT_FETCH_ENABLED?: string | undefined;
  readonly TAKOSERVER_V1_HELD_ARTIFACTS?: string | undefined;
  readonly TAKOSERVER_V1_TARGET_KEY?: string | undefined;
}

export interface SelfhostTakoformV1RuntimeConfig {
  readonly publicArtifactFetchEnabled: boolean;
  readonly heldArtifacts: readonly V2HeldArtifactEntry[];
  readonly targetKey: string;
}

function parseBooleanFlag(value: string | undefined, name: string): boolean {
  const trimmed = value?.trim();
  if (trimmed === undefined || trimmed === "" || trimmed === "false" || trimmed === "0") {
    return false;
  }
  if (trimmed === "true" || trimmed === "1") return true;
  throw new TypeError(`${name} must be true or false`);
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return null;
  return value as Record<string, unknown>;
}

function parseHeldArtifactEntries(raw: string | undefined): readonly V2HeldArtifactEntry[] {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed === "") return [];
  let parsed: unknown;
  try {
    parsed = parseStrictJson(new TextEncoder().encode(trimmed), MAX_HELD_ARTIFACTS_BYTES);
  } catch {
    throw new TypeError("TAKOSERVER_V1_HELD_ARTIFACTS must be valid strict JSON");
  }
  if (!Array.isArray(parsed)) {
    throw new TypeError("TAKOSERVER_V1_HELD_ARTIFACTS must be a JSON array");
  }
  const entries: V2HeldArtifactEntry[] = parsed.map((item) => {
    const entry = asPlainObject(item);
    if (
      !entry ||
      Object.keys(entry).some((key) => !["url", "sha256", "objectKey", "grants"].includes(key)) ||
      typeof entry.url !== "string" ||
      typeof entry.sha256 !== "string" ||
      typeof entry.objectKey !== "string" ||
      !Array.isArray(entry.grants)
    ) {
      throw new TypeError("TAKOSERVER_V1_HELD_ARTIFACTS contains an invalid entry");
    }
    const grants = entry.grants.map((rawGrant) => {
      const grant = asPlainObject(rawGrant);
      if (
        !grant ||
        Object.keys(grant).some((key) => key !== "principal" && key !== "space") ||
        typeof grant.principal !== "string" ||
        typeof grant.space !== "string"
      ) {
        throw new TypeError("TAKOSERVER_V1_HELD_ARTIFACTS contains an invalid grant");
      }
      return { principal: grant.principal, space: grant.space };
    });
    return {
      url: entry.url,
      sha256: entry.sha256,
      objectKey: entry.objectKey,
      grants,
    };
  });
  // Reuse exact URL, SHA-256, duplicate, and grant validation before opening local state.
  createV2HeldArtifactSource({
    objects: { get: async () => null },
    entries,
  });
  return entries;
}

/** Parse self-host Takoform v1 backend settings before opening local state. */
export function parseSelfhostTakoformV1RuntimeConfig(
  environment: SelfhostTakoformV1RuntimeEnvironment,
): SelfhostTakoformV1RuntimeConfig {
  const publicArtifactFetchEnabled = parseBooleanFlag(
    environment.TAKOSERVER_V1_PUBLIC_ARTIFACT_FETCH_ENABLED,
    "TAKOSERVER_V1_PUBLIC_ARTIFACT_FETCH_ENABLED",
  );
  const heldArtifacts = parseHeldArtifactEntries(environment.TAKOSERVER_V1_HELD_ARTIFACTS);
  const rawTargetKey = environment.TAKOSERVER_V1_TARGET_KEY?.trim();
  const targetKey =
    rawTargetKey === undefined || rawTargetKey === ""
      ? SELFHOST_V1_DEFAULT_TARGET_KEY
      : rawTargetKey;
  if (!TARGET_KEY_PATTERN.test(targetKey)) {
    throw new TypeError("TAKOSERVER_V1_TARGET_KEY must be an ASCII identifier");
  }
  return Object.freeze({
    publicArtifactFetchEnabled,
    heldArtifacts: Object.freeze(heldArtifacts),
    targetKey,
  });
}

/** Loopback-only HTTP bare origin allowed for pure Takoform v1 local self-host evaluation. */
export function isSelfhostLoopbackHttpBareOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "http:" &&
      (url.hostname === "127.0.0.1" || url.hostname === "localhost") &&
      url.username === "" &&
      url.password === "" &&
      url.pathname === "/" &&
      url.search === "" &&
      url.hash === "" &&
      url.origin === value &&
      url.port !== "80"
    );
  } catch {
    return false;
  }
}

function matchesConfiguredAuthority(authority: string, expectedHost: string): boolean {
  if (authority.length === 0 || /[^\x21-\x7e]/u.test(authority) || /[\\/@?#,]/u.test(authority)) {
    return false;
  }
  try {
    const candidate = new URL(`https://${authority}/`);
    return (
      candidate.protocol === "https:" &&
      candidate.username === "" &&
      candidate.password === "" &&
      candidate.host.toLowerCase() === expectedHost.toLowerCase()
    );
  } catch {
    return false;
  }
}

function isTakoformV1Path(pathname: string, basePath: string): boolean {
  return (
    pathname === V1_DISCOVERY_PATH ||
    pathname === basePath ||
    (basePath !== "" && pathname.startsWith(`${basePath}/`))
  );
}

/**
 * Adapt HTTP requests arriving on the Bun listener behind an operator TLS
 * front end for Takoform v1 paths. Loopback HTTP origins pass through directly;
 * HTTPS origins require both URL host and Host header to match `publicOrigin`.
 */
export function createSelfhostTakoformV1Ingress(options: {
  readonly publicOrigin: string;
  readonly basePath: string;
  readonly appFetch: (request: Request) => Promise<Response>;
}): (request: Request) => Promise<Response> {
  const originUrl = new URL(options.publicOrigin);
  if (originUrl.origin !== options.publicOrigin || originUrl.pathname !== "/") {
    throw new TypeError("publicOrigin must be a bare origin");
  }
  if (originUrl.protocol === "http:") {
    return options.appFetch;
  }
  const expectedHost = originUrl.host;
  return async (request) => {
    const incomingUrl = new URL(request.url);
    if (!isTakoformV1Path(incomingUrl.pathname, options.basePath)) {
      return options.appFetch(request);
    }
    const hostHeader = request.headers.get("host");
    if (
      incomingUrl.username !== "" ||
      incomingUrl.password !== "" ||
      !matchesConfiguredAuthority(incomingUrl.host, expectedHost) ||
      hostHeader === null ||
      !matchesConfiguredAuthority(hostHeader, expectedHost)
    ) {
      return new Response(null, {
        status: 421,
        headers: { "cache-control": "no-store" },
      });
    }
    const canonicalUrl = `${originUrl.origin}${incomingUrl.pathname}${incomingUrl.search}`;
    return options.appFetch(new Request(canonicalUrl, request));
  };
}

/** Apply all additive, idempotent Takoform v1 tables, indexes, and triggers on local SQLite. */
export async function applySelfhostTakoformV1Schemas(sql: Sql): Promise<void> {
  await applyTakoformV1Schema(sql);
  await applyTakoformV1CustodySchema(sql);
  await applyTakoformV1WorkersSchema(sql);
  await applyTakoformV1StatefulSchema(sql);
}

function createV1SQLiteStoreProofPort(
  sql: Sql,
  backendId: string,
  targetKey: string,
): SQLiteStoreProofPort {
  const backendResourceId = JSON.stringify(["v2", backendId, targetKey]);
  return {
    async currentClaim(
      input: SQLiteNativeExecution,
    ): Promise<(SQLiteNativeExecution & { readonly leaseUntilMs: number }) | null> {
      if (
        input.form !== EDGE_FORM_URLS.SQLiteDatabase ||
        input.backendId !== backendId ||
        input.targetKey !== targetKey ||
        input.space !== edgeBackendSpace(input.principal)
      ) {
        return null;
      }
      const rows = await sql.query(
        `SELECT op.id, op.lease_token, op.lease_until_ms, op.backend_key,
                op.resource_uid, op.principal, op.action, op.generation,
                r.form_url, r.name
         FROM tf_v1_operations op
         JOIN tf_v1_resources r ON r.uid = op.resource_uid
         WHERE op.id = ? AND op.lease_token = ?
           AND op.status = 'pending' AND op.dispatch_possible = 1
           AND op.resource_uid = ? AND op.principal = ? AND op.action = ?
           AND op.generation = ? AND op.backend_key = ?
           AND r.busy_operation = op.id AND r.last_operation = op.id
           AND r.generation = op.generation AND r.principal = op.principal
           AND r.form_url = ? AND r.name = ?
           AND r.backend_id = ? AND r.target_key = r.uid
           AND r.deleted_at IS NULL
         LIMIT 2`,
        [
          input.operationId,
          input.leaseToken,
          input.resourceUid,
          input.principal,
          input.action,
          input.generation,
          input.backendKey,
          EDGE_FORM_URLS.SQLiteDatabase,
          input.name,
          backendResourceId,
        ],
      );
      if (rows.length !== 1) return null;
      const row = rows[0];
      if (!row) return null;
      const leaseUntilMs = Number(row.lease_until_ms);
      if (!Number.isSafeInteger(leaseUntilMs)) return null;
      const action = String(row.action);
      if (action !== "create" && action !== "update" && action !== "delete") return null;
      const principal = String(row.principal);
      return {
        operationId: String(row.id),
        leaseToken: String(row.lease_token),
        leaseUntilMs,
        backendKey: String(row.backend_key),
        backendId,
        targetKey,
        resourceUid: String(row.resource_uid),
        principal,
        action,
        generation: Number(row.generation),
        form: String(row.form_url),
        space: edgeBackendSpace(principal),
        name: String(row.name),
      };
    },

    async acceptedCreate(input) {
      if (input.targetKey !== targetKey) return null;
      const rows = await sql.query(
        `SELECT created.id, r.uid, r.principal
         FROM tf_v1_resources r
         JOIN tf_v1_operations created ON created.resource_uid = r.uid
         WHERE r.uid = ? AND r.form_url = ? AND r.backend_id = ?
           AND r.target_key = r.uid AND r.deleted_at IS NULL
           AND created.action = 'create' AND created.generation = 1
           AND created.principal = r.principal
         LIMIT 2`,
        [input.resourceUid, EDGE_FORM_URLS.SQLiteDatabase, backendResourceId],
      );
      if (rows.length !== 1) return null;
      const row = rows[0];
      if (!row) return null;
      const principal = String(row.principal);
      return {
        createOperationId: String(row.id),
        resourceUid: String(row.uid),
        principal,
        space: edgeBackendSpace(principal),
        backendId,
        targetKey,
      };
    },
  };
}

function createSelfhostV1ContainerOptions(
  sql: Sql,
  container: SelfhostContainerBootstrap,
): TakoformV1ContainerOptions {
  return {
    capacityProfile: container.capacityProfile,
    runtime: {
      async reconcile(input) {
        if (input.outboundInternet) {
          return {
            kind: "no_effect",
            code: "unsupported_capability",
            message:
              "Self-host Docker container runtime uses an internal bridge network and does not support outboundInternet=true.",
          };
        }
        if (input.requiredSensitiveVars.length > 0) {
          return {
            kind: "no_effect",
            code: "secret_unavailable",
            message:
              "Self-host Docker container runtime does not support sensitive Container variables.",
          };
        }
        const result = await container.runtime.reconcile({
          resourceUid: input.resourceUid,
          incarnationId: input.incarnationId,
          generation: input.generation,
          revision: input.revision,
          image: input.image,
          port: input.port,
          healthPath: input.healthPath,
          environment: input.environment,
          memoryBytes: input.memoryBytes,
          nanoCpus: input.nanoCpus,
        });
        return {
          state: result.state,
          ...(result.servingGeneration !== undefined
            ? { servingGeneration: result.servingGeneration }
            : {}),
        };
      },

      async remove(input) {
        const result = await container.runtime.remove({
          resourceUid: input.resourceUid,
          incarnationId: input.incarnationId,
        });
        return { state: result.state };
      },

      async recover(input) {
        const result = await container.runtime.observe({
          resourceUid: input.resourceUid,
          incarnationId: input.incarnationId,
        });
        return {
          state: result.state,
          ...(result.servingGeneration !== undefined
            ? { servingGeneration: result.servingGeneration }
            : {}),
        };
      },

      async observe(identity) {
        const result = await container.runtime.observe(identity);
        if (result.state === "absent" || result.state === "deleted") {
          return { state: result.state };
        }
        let imageDigest: string | undefined;
        if (result.servingGeneration !== undefined) {
          const rows = await sql.query(
            `SELECT generation, confirmed_generation, spec_json, confirmed_spec_json
             FROM tf_v1_resources
             WHERE uid = ? AND form_url = ? AND deleted_at IS NULL
             LIMIT 1`,
            [identity.resourceUid, EDGE_FORM_URLS.Container],
          );
          const row = rows[0];
          const rawSpec =
            row && Number(row.generation) === result.servingGeneration
              ? row.spec_json
              : row &&
                  row.confirmed_generation !== null &&
                  Number(row.confirmed_generation) === result.servingGeneration
                ? row.confirmed_spec_json
                : undefined;
          if (typeof rawSpec === "string") {
            try {
              const parsed = JSON.parse(rawSpec) as { image?: unknown };
              if (typeof parsed.image === "string") {
                const match = /@(sha256:[a-f0-9]{64})$/u.exec(parsed.image);
                if (match?.[1]) imageDigest = match[1];
              }
            } catch {
              // Missing digest causes the native Container observer to fail closed.
            }
          }
        }
        return {
          state: result.state,
          ...(result.servingGeneration !== undefined
            ? { servingGeneration: result.servingGeneration }
            : {}),
          ...(imageDigest !== undefined ? { imageDigest } : {}),
        };
      },
    },
  };
}

export interface SelfhostTakoformV1LocalStores {
  readonly artifactSource?: V2ArtifactSource;
  readonly kvStore?: ReturnType<typeof createSelfhostV2KvStore>;
  readonly bucketStore?: ReturnType<typeof createSelfhostV2ObjectBucketStore>;
  readonly rawSqliteStore?: ReturnType<typeof createSelfhostV2SQLiteStore>;
  readonly sqliteStore?: TakoformV1SQLiteStore;
  readonly sqliteMigrationApplication?: TakoformV1NativeBackendOptions["sqliteMigrationApplication"];
}

/**
 * Create the local durable Takoform v1 storage handles under `<dataRoot>/takoform-v1`.
 * Shared between storage Forms and self-host v1 `workerd` private binding brokers.
 */
export function createSelfhostTakoformV1LocalStores(options: {
  readonly sql: Sql;
  readonly objects: ObjectStore;
  readonly clock: Clock;
  readonly dataRoot: string;
  readonly runtimeConfig: SelfhostTakoformV1RuntimeConfig;
}): SelfhostTakoformV1LocalStores {
  const { sql, objects, clock, dataRoot, runtimeConfig } = options;
  const targetKey = runtimeConfig.targetKey;

  let artifactSource: V2ArtifactSource | undefined;
  if (runtimeConfig.publicArtifactFetchEnabled) {
    artifactSource = createV2HeldOrPublicArtifactSource({
      objects,
      entries: runtimeConfig.heldArtifacts,
      fetchPublic: createSelfhostPublicHttpsArtifactFetch(),
    });
  } else if (runtimeConfig.heldArtifacts.length > 0) {
    artifactSource = createV2HeldArtifactSource({
      objects,
      entries: runtimeConfig.heldArtifacts,
    });
  }

  let kvStore: ReturnType<typeof createSelfhostV2KvStore> | undefined;
  let bucketStore: ReturnType<typeof createSelfhostV2ObjectBucketStore> | undefined;
  let rawSqliteStore: ReturnType<typeof createSelfhostV2SQLiteStore> | undefined;
  let sqliteStore: TakoformV1SQLiteStore | undefined;
  let sqliteMigrationApplication: TakoformV1NativeBackendOptions["sqliteMigrationApplication"];

  if (dataRoot !== SELFHOST_MEMORY_DATA_ROOT) {
    const v1Root = join(resolve(dataRoot), "takoform-v1");
    const kvRoot = join(v1Root, "kv");
    const bucketRoot = join(v1Root, "object-bucket");
    const sqliteRoot = join(v1Root, "sqlite");
    for (const directory of [v1Root, kvRoot, bucketRoot, sqliteRoot]) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    }

    kvStore = createSelfhostV2KvStore({
      sql,
      root: kvRoot,
      clock,
      runOperation: runSelfhostKvOperation,
      operationErrorCode: selfhostKvOperationErrorCode,
    });

    bucketStore = createSelfhostV2ObjectBucketStore({
      sql,
      root: bucketRoot,
      clock,
    });

    const sqliteProofs = createV1SQLiteStoreProofPort(
      sql,
      SELFHOST_V1_SQLITE_BACKEND_ID,
      targetKey,
    );
    rawSqliteStore = createSelfhostV2SQLiteStore({
      root: sqliteRoot,
      targetKey,
      now: clock,
      proofs: sqliteProofs,
    });
    const ownedSqlite = rawSqliteStore;
    sqliteStore = {
      targetKey,
      ensureCreated: (input) => ownedSqlite.ensureCreated(input),
      inspect: (input) => ownedSqlite.inspect(input),
      ensureDeleted: (input) => ownedSqlite.ensureDeleted(input),
      async observe(identity) {
        if (
          identity.targetKey !== targetKey ||
          identity.space !== edgeBackendSpace(identity.principal)
        ) {
          return "unknown";
        }
        const created = await sqliteProofs.acceptedCreate({
          resourceUid: identity.resourceUid,
          targetKey,
        });
        const resourceDirectory = join(sqliteRoot, "resources", identity.resourceUid);
        if (!created || created.principal !== identity.principal) {
          return existsSync(resourceDirectory) ? "unknown" : "absent";
        }
        try {
          if (await ownedSqlite.recoverOwnedDatabase(identity.resourceUid)) {
            return "present";
          }
        } catch {
          return "unknown";
        }
        return existsSync(resourceDirectory) ? "unknown" : "absent";
      },
    };

    if (artifactSource) {
      sqliteMigrationApplication = {
        migrationPort: createSQLiteMigrationApplicationNativePort(ownedSqlite),
        async readAppliedLedger({ principal, space, databaseUid, targetKey: requestedTargetKey }) {
          if (requestedTargetKey !== targetKey || space !== edgeBackendSpace(principal)) {
            return null;
          }
          const created = await sqliteProofs.acceptedCreate({
            resourceUid: databaseUid,
            targetKey,
          });
          if (!created || created.principal !== principal) return null;
          try {
            return await ownedSqlite.withAuthorizedDatabase({
              resourceUid: databaseUid,
              stillAuthorized: async () => {
                const current = await sqliteProofs.acceptedCreate({
                  resourceUid: databaseUid,
                  targetKey,
                });
                return current !== null && current.principal === principal;
              },
              use: (database) =>
                readSQLiteMigrationLedger(database).map((entry) => ({
                  path: entry.path,
                  sha256: entry.sha256,
                })),
            });
          } catch (error) {
            if (!existsSync(join(sqliteRoot, "resources", databaseUid))) return null;
            throw error;
          }
        },
      };
    }
  }

  return {
    ...(artifactSource ? { artifactSource } : {}),
    ...(kvStore ? { kvStore } : {}),
    ...(bucketStore ? { bucketStore } : {}),
    ...(rawSqliteStore ? { rawSqliteStore } : {}),
    ...(sqliteStore ? { sqliteStore } : {}),
    ...(sqliteMigrationApplication ? { sqliteMigrationApplication } : {}),
  };
}

/**
 * Compose the real local self-host Takoform v1 native backends for Bun.
 * Only Forms with genuine local backing are registered and advertised.
 */
export function createSelfhostTakoformV1Composition(options: {
  readonly sql: Sql;
  readonly objects: ObjectStore;
  readonly clock: Clock;
  readonly dataRoot: string;
  readonly runtimeConfig: SelfhostTakoformV1RuntimeConfig;
  readonly localStores?: SelfhostTakoformV1LocalStores | undefined;
  readonly container?: SelfhostContainerBootstrap | undefined;
  readonly workers?: SelfhostV1WorkerBackendsSelection | undefined;
}) {
  const { sql, objects, clock, dataRoot, runtimeConfig, container, workers } = options;
  const targetKey = runtimeConfig.targetKey;
  const stores =
    options.localStores ??
    createSelfhostTakoformV1LocalStores({ sql, objects, clock, dataRoot, runtimeConfig });

  return createTakoformV1NativeBackends({
    sql,
    targetKey,
    clock,
    ...(stores.artifactSource ? { artifactSource: stores.artifactSource } : {}),
    ...(stores.kvStore ? { kvStore: stores.kvStore } : {}),
    ...(stores.bucketStore ? { bucketStore: stores.bucketStore } : {}),
    ...(stores.sqliteStore
      ? { sqliteStore: stores.sqliteStore, sqliteBackendId: SELFHOST_V1_SQLITE_BACKEND_ID }
      : {}),
    ...(stores.sqliteMigrationApplication
      ? { sqliteMigrationApplication: stores.sqliteMigrationApplication }
      : {}),
    queueSql: true,
    ...(container ? { container: createSelfhostV1ContainerOptions(sql, container) } : {}),
    ...(workers ? workers : {}),
  });
}
