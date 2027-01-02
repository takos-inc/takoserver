import { lookup } from "node:dns/promises";
import type { Form, Target } from "../../core/model.ts";
import { edgeV2Forms } from "../catalog.ts";
import {
  createEdgeV2ExportRoutes,
  EDGE_V2_EXPORT_EXTENSION,
  type EdgeV2ExportPorts,
} from "../export.ts";
import { EdgeV2MeterCollector } from "../meters.ts";
import { isPublicUnicastIp } from "../network.ts";
import {
  type ArtifactFetcher,
  createArtifactFetcher,
  createEdgeV2Target,
  type EdgeV2ReceiptStore,
  customerText,
  EdgeV2PortError,
} from "../ports.ts";
import {
  createSelfHostActorPort,
  type EdgeV2ActorNamespace,
  type SelfHostActorPort,
} from "./actor-workerd.ts";
import { createSelfHostBucketPort, type SelfHostBucketPort } from "./bucket-fs.ts";
import {
  createSelfHostDomainPort,
  isSelfHostReservedDomain,
  type SelfHostDomainPort,
} from "./caddy-domain.ts";
import {
  type ContainerHealthProbe,
  createSelfHostContainerPort,
  type DockerCommandRunner,
  type SelfHostContainerPort,
} from "./container-docker.ts";
import { createSelfHostCronPort, type SelfHostCronPort } from "./cron-scheduler.ts";
import { createSelfHostKvPort, type SelfHostKvPort } from "./kv-sqlite.ts";
import { createSelfHostQueuePort, type SelfHostQueuePort } from "./queue-sqlite.ts";
import { createSelfHostSqlitePort, type SelfHostSqlitePort } from "./sqlite-d1.ts";
import { createSelfHostWorkerPort, type SelfHostWorkerPort } from "./workerd-worker.ts";
import { Problem } from "../../core/problem.ts";

// Worker bindings expose only the Actor client surface, never the self-host port's state().
function guestActorNamespace(namespace: EdgeV2ActorNamespace) {
  const stub = (id: ReturnType<EdgeV2ActorNamespace["idFromString"]>) => {
    const actor = namespace.get(id);
    return Object.freeze({ id: actor.id, fetch: actor.fetch.bind(actor) });
  };
  return Object.freeze({
    idFromName: namespace.idFromName,
    idFromString: namespace.idFromString,
    newUniqueId: namespace.newUniqueId,
    get: stub,
    getByName: (name: string) => stub(namespace.idFromName(name)),
  });
}

export {
  type EdgeV2ActorHandler,
  type EdgeV2ActorId,
  type EdgeV2ActorNamespace,
  type EdgeV2ActorSql,
  type EdgeV2ActorState,
  type EdgeV2ActorStorage,
  type EdgeV2ActorStorageTransaction,
  type EdgeV2ActorStub,
  type EdgeV2HibernatableWebSocket,
  type EdgeV2SqlCursor,
  type SelfHostActorOptions,
  type SelfHostActorPort,
  createSelfHostActorPort,
} from "./actor-workerd.ts";
export {
  type EdgeV2R2Bucket,
  type EdgeV2R2Object,
  type EdgeV2R2ObjectBody,
  type EdgeV2R2Objects,
  type R2Conditional,
  type R2GetOptions,
  type R2HttpMetadata,
  type R2ListOptions,
  type R2PutOptions,
  type R2PutValue,
  type R2Range,
  type SelfHostBucketOptions,
  type SelfHostBucketPort,
  createSelfHostBucketPort,
} from "./bucket-fs.ts";
export {
  type CaddyDomainTargetInfo,
  type DnsInstruction,
  type SelfHostDomainOptions,
  type SelfHostDomainPort,
  createSelfHostDomainPort,
} from "./caddy-domain.ts";
export {
  type ContainerHealthProbe,
  type DockerCommandResult,
  type DockerCommandRunner,
  type SelfHostContainerOptions,
  type SelfHostContainerPort,
  createSelfHostContainerPort,
  createSystemDockerRunner,
  isHostSensitiveCliEnvKey,
} from "./container-docker.ts";
export {
  type EdgeV2ExecutionContext,
  type EdgeV2ScheduledController,
  type ScheduledHandler,
  type SelfHostCronOptions,
  type SelfHostCronPort,
  createSelfHostCronPort,
} from "./cron-scheduler.ts";
export {
  type EdgeV2KvNamespace,
  type KvGetType,
  type KvListOptions,
  type KvListResult,
  type KvPutOptions,
  type SelfHostKvOptions,
  type SelfHostKvPort,
  createSelfHostKvPort,
} from "./kv-sqlite.ts";
export {
  type EdgeV2Message,
  type EdgeV2MessageBatch,
  type EdgeV2QueueProducer,
  type QueueContentType,
  type QueueMessageSendRequest,
  type QueueSendOptions,
  type SelfHostQueueOptions,
  type SelfHostQueuePort,
  createSelfHostQueuePort,
} from "./queue-sqlite.ts";
export {
  type D1Meta,
  type D1Result,
  type EdgeV2D1Database,
  type EdgeV2D1PreparedStatement,
  type SelfHostSqliteOptions,
  type SelfHostSqlitePort,
  createSelfHostSqlitePort,
  splitSqlStatements,
} from "./sqlite-d1.ts";
export {
  type EdgeV2Fetcher,
  type HtmlHandling,
  type NotFoundHandling,
  type SelfHostWorkerOptions,
  type SelfHostWorkerPort,
  type WorkerFetchHandler,
  createSelfHostWorkerPort,
  resolveStaticAsset,
} from "./workerd-worker.ts";

/** Resolves DNS on Linux/Node/Bun and fails closed if any address is non-public. */
export async function checkPublicDnsHost(hostname: string): Promise<void> {
  const results = await lookup(hostname, { all: true, verbatim: true });
  if (results.length === 0) {
    throw new EdgeV2PortError(
      "artifact_fetch_failed",
      customerText`The artifact host has no address`,
    );
  }
  for (const record of results) {
    if (!isPublicUnicastIp(record.address)) {
      throw new EdgeV2PortError(
        "artifact_fetch_failed",
        customerText`The artifact host has an address that is not public`,
      );
    }
  }
}

export interface SelfHostEdgeV2Options {
  readonly rootDir: string;
  readonly baseDomain?: string;
  /** Enables only the in-process test handler hook; this is not a Worker runtime. */
  readonly allowTestHandlers?: boolean;
  readonly cnameTarget?: string;
  readonly artifacts?: ArtifactFetcher;
  readonly receipts?: EdgeV2ReceiptStore;
  readonly docker?: DockerCommandRunner;
  /** Registries that Containers may use. Without this list no image is pulled. */
  readonly containerRegistries?: readonly string[];
  readonly containerHealthProbe?: ContainerHealthProbe;
  readonly containerProbeFetch?: typeof fetch;
  readonly verifyDns?: (hostname: string, cnameTarget: string) => Promise<boolean> | boolean;
  /** Needed with `verifyDns`: the TXT record shows which organization owns a hostname. */
  readonly resolveTxt?: (name: string) => Promise<readonly string[]> | readonly string[];
  readonly verifyTls?: (hostname: string) => Promise<boolean> | boolean;
  readonly hasQueueHandler?: (
    organization: string,
    workerUid: string,
  ) => Promise<boolean> | boolean;
  readonly hasScheduledHandler?: (
    organization: string,
    workerUid: string,
  ) => Promise<boolean> | boolean;
  readonly now?: () => number;
}

export interface SelfHostEdgeV2 {
  readonly forms: Form[];
  readonly target: Target;
  readonly meters: EdgeV2MeterCollector;
  readonly extensions: Readonly<Record<string, Record<string, unknown>>>;
  readonly exportPorts: EdgeV2ExportPorts;
  readonly ports: {
    readonly worker: SelfHostWorkerPort;
    readonly domain: SelfHostDomainPort;
    readonly sqlite: SelfHostSqlitePort;
    readonly kv: SelfHostKvPort;
    readonly bucket: SelfHostBucketPort;
    readonly queue: SelfHostQueuePort;
    readonly cron: SelfHostCronPort;
    readonly actor: SelfHostActorPort;
    readonly container: SelfHostContainerPort;
  };
  readonly createExportRoutes: typeof createEdgeV2ExportRoutes;
  close(): void;
}

/**
 * Wires all 11 Edge Forms 2.0.0 onto OSS self-hosted Linux backends (`workerd`,
 * native SQLite, filesystem ObjectBucket, SQLite KV/Queue, Vixie cron, Caddy,
 * and rootless Docker) with Exit Grace export and all 9 Meters.
 */
export function createSelfHostEdgeV2(options: SelfHostEdgeV2Options): SelfHostEdgeV2 {
  const now = options.now ?? Date.now;
  const meters = new EdgeV2MeterCollector();
  const artifacts = options.artifacts ?? createArtifactFetcher({ checkHost: checkPublicDnsHost });

  const sqlite = createSelfHostSqlitePort({ rootDir: options.rootDir, meters, now });
  const kv = createSelfHostKvPort({ rootDir: options.rootDir, meters, now });
  const bucket = createSelfHostBucketPort({ rootDir: options.rootDir, meters, now });
  const queue = createSelfHostQueuePort({
    rootDir: options.rootDir,
    meters,
    now,
    hasQueueHandler: options.hasQueueHandler,
  });
  const cron = createSelfHostCronPort({
    meters,
    now,
    hasScheduledHandler: options.hasScheduledHandler,
  });
  let workerRef: SelfHostWorkerPort | null = null;
  const actor = createSelfHostActorPort({
    rootDir: options.rootDir,
    meters,
    now,
    hasOwnerWorker: (org, actorUid) => workerRef?.actorOwnerFor(org, actorUid) !== null,
  });
  const container = createSelfHostContainerPort({
    docker: options.docker,
    registries: options.containerRegistries,
    healthProbe: options.containerHealthProbe,
    probeFetch: options.containerProbeFetch,
    baseDomain: options.baseDomain,
    meters,
    now,
  });
  const worker = createSelfHostWorkerPort({
    rootDir: options.rootDir,
    baseDomain: options.baseDomain,
    allowTestHandlers: options.allowTestHandlers,
    meters,
    now,
    resolveActorClass: (org, uid) => actor.classNameFor(org, uid),
    resolveBindings(org, bindingsSpec) {
      const resolved: Record<string, unknown> = {};
      const bindGroup = (groupName: string, resolver: (uid: string) => unknown) => {
        const group = bindingsSpec[groupName] as
          | Record<string, { resourceUid: string }>
          | undefined;
        if (!group) return;
        for (const [name, ref] of Object.entries(group)) {
          resolved[name] = resolver(ref.resourceUid);
        }
      };
      bindGroup("sqlite", (uid) => sqlite.binding(org, uid));
      bindGroup("kv", (uid) => kv.binding(org, uid));
      bindGroup("buckets", (uid) => bucket.binding(org, uid));
      bindGroup("queues", (uid) => queue.binding(org, uid));
      bindGroup("actors", (uid) =>
        guestActorNamespace(actor.namespace(org, uid, undefined, "owner")),
      );
      bindGroup("actorClients", (uid) =>
        guestActorNamespace(actor.namespace(org, uid, undefined, "client")),
      );
      bindGroup("services", (uid) =>
        container.inspect(org, uid) ? container.fetcher(org, uid) : worker.fetcher(org, uid),
      );
      return resolved;
    },
  });
  workerRef = worker;
  const domain = createSelfHostDomainPort({
    cnameTarget: options.cnameTarget,
    baseDomain: options.baseDomain,
    now,
    verifyDns: options.verifyDns,
    resolveTxt: options.resolveTxt,
    verifyTls: options.verifyTls,
    resolveTarget(org, uid) {
      const w = worker.inspect(org, uid);
      if (w) return { upstreamUrl: w.url, public: true };
      const c = container.inspect(org, uid);
      if (c)
        return {
          upstreamUrl: c.url ?? `http://127.0.0.1:${c.port}`,
          public: c.exposure === "public",
        };
      return null;
    },
  });

  const ports = { worker, domain, sqlite, kv, bucket, queue, cron, actor, container };
  const target = createEdgeV2Target({ ports, artifacts, receipts: options.receipts, now });

  return {
    forms: edgeV2Forms({
      customDomainForm: {
        *admit(resource) {
          if (
            isSelfHostReservedDomain(
              String(resource.spec.hostname),
              options.baseDomain,
              options.cnameTarget,
            )
          ) {
            throw new Problem(422, "domain_not_allowed");
          }
          yield* [];
        },
      },
    }),
    target,
    meters,
    extensions: { [EDGE_V2_EXPORT_EXTENSION]: {} },
    exportPorts: { sqlite, kv, bucket, actor },
    ports,
    createExportRoutes: createEdgeV2ExportRoutes,
    close() {
      sqlite.close();
      kv.close();
      bucket.close();
      queue.close();
      actor.close();
    },
  };
}
