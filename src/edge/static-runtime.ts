import { sha256 } from "@noble/hashes/sha2.js";
import { canonical, type Document } from "../core/json.ts";
import type { Evidence, Job, Observation, Resource, Target } from "../core/model.ts";
import { normalizeHostname } from "../core/reservations.ts";
import { get, put, remove, type Store, type Transaction } from "../storage/transaction.ts";
import {
  AssetBundleError,
  lookupAsset,
  rawPathname,
  serveStaticAsset,
  type StaticSelection,
  stageAssetBundle,
  type AssetBundleStorage,
  type AssetSource,
  type VerifiedAssetManifest,
  type NotFoundHandling,
} from "./assets.ts";
import {
  validBundleMetadata,
  MODULE_WORKER_FORM,
  STATIC_ASSET_BUNDLE_FORM,
  WORKER_DEPLOYMENT_FORM,
  WORKER_ENDPOINT_FORM,
  WORKER_VERSION_FORM,
} from "./static-forms.ts";

type Ref = { resourceUid: string };
type Version = { worker: Ref; assets: { bundle: Ref; notFoundHandling: NotFoundHandling } };
type Deployment = { worker: Ref; versions: { workerVersion: Ref; weight: number }[] };
type Selection = Ref & { weight: number };
type Receipt = { request: string; result: Evidence };
type Installed = {
  uid: string;
  generation: number;
  form: string;
  spec: Document;
  observation: Observation;
};
type Active = { uid: string; versions: Selection[] };
type Route = { uid: string; worker: string };
export type StaticPlane = {
  // Dedicated selector/target store. No management Store or Host is required for dispatch.
  selector: Store;
  partition: string;
  storage: AssetBundleStorage;
};
export type StaticTargetOptions = StaticPlane & {
  organization: string;
  source: AssetSource;
  // Optional operator lookup for a previously staged bundle. Authenticate the
  // owner's reference and verify the stored bytes before returning metadata.
  resolveBundle?: (
    organization: string,
    uid: string,
    sha256: string,
  ) => Promise<VerifiedAssetManifest | null>;
  suffix: string;
  // The operator must verify actual TLS coverage and ingress ownership.
  ready: (hostname: string) => Promise<boolean>;
  now?: () => number;
};
const INSTALLED = "static-installed",
  ACTIVE = "static-active",
  ROUTES = "static-routes",
  RECEIPT = "static-receipts",
  GENERATION = "static-generation";
const denied: Evidence = { status: "failed", fenced: true, effect: "none" };

function* receipt(job: Job): Transaction<Evidence | null> {
  const row = yield* get<Receipt>(RECEIPT, job.operationId);
  if (row && row.request !== canonical(job)) throw new Error("Conflicting target receipt");
  return row?.result ?? null;
}
function* record(job: Job, result: Evidence): Transaction<Evidence> {
  const prior = yield* receipt(job);
  if (prior) return prior;
  const latest = (yield* get<number>(GENERATION, job.resourceUid)) ?? 0;
  if (job.generation > latest) yield* put(GENERATION, job.resourceUid, job.generation);
  yield* put(RECEIPT, job.operationId, { request: canonical(job), result } satisfies Receipt);
  return result;
}
function* existing(uid: string, form: string): Transaction<Installed | null> {
  const r = yield* get<Installed>(INSTALLED, uid);
  return r?.form === form ? r : null;
}
function* observation(r: Installed, at: string): Transaction<Observation> {
  if (r.form === MODULE_WORKER_FORM) {
    const active = yield* get<Active>(ACTIVE, r.uid);
    return {
      observed: { activeDeploymentUid: active?.uid ?? null, ready: !!active },
      output: {},
      observedAt: at,
    };
  }
  return { ...r.observation, observedAt: at };
}
function* install(
  job: Job,
  at: string,
  manifest?: VerifiedAssetManifest,
  hostname?: string,
): Transaction<Evidence> {
  const prior = yield* receipt(job);
  if (prior) return prior;
  const { resourceUid: uid, form, generation, spec } = job;
  if (((yield* get<number>(GENERATION, uid)) ?? 0) >= generation) return yield* record(job, denied);
  const old = yield* existing(uid, form);
  if (job.action === "delete") {
    if (old?.form === WORKER_ENDPOINT_FORM) {
      const host = old.observation.output.hostname as string;
      if ((yield* get<Route>(ROUTES, host))?.uid === uid) yield* remove(ROUTES, host);
    }
    if (old?.form === WORKER_DEPLOYMENT_FORM) {
      const worker = (old.spec.worker as Ref).resourceUid;
      if ((yield* get<Active>(ACTIVE, worker))?.uid === uid) yield* remove(ACTIVE, worker);
    }
    yield* remove(INSTALLED, uid);
    return yield* record(job, {
      status: "succeeded",
      observation: { observed: {}, output: {}, observedAt: at },
    });
  }
  const r: Installed = {
    uid,
    generation,
    form,
    spec,
    observation: { observed: {}, output: {}, observedAt: at },
  };
  switch (form) {
    case MODULE_WORKER_FORM:
      r.observation = yield* observation(r, at);
      break;
    case STATIC_ASSET_BUNDLE_FORM:
      if (!manifest) return yield* record(job, denied);
      r.observation.observed = manifest;
      break;
    case WORKER_VERSION_FORM: {
      const version = spec as Version;
      if (
        !(yield* existing(version.worker.resourceUid, MODULE_WORKER_FORM)) ||
        !(yield* existing(version.assets.bundle.resourceUid, STATIC_ASSET_BUNDLE_FORM))
      )
        return yield* record(job, denied);
      r.observation.observed = { ready: true, resolvedBindings: true };
      break;
    }
    case WORKER_DEPLOYMENT_FORM: {
      const { worker, versions } = spec as Deployment;
      const active = yield* get<Active>(ACTIVE, worker.resourceUid);
      if (active && active.uid !== uid) return yield* record(job, denied);
      const selectedVersions: Selection[] = [];
      for (const { workerVersion, weight } of versions) {
        const version = yield* existing(workerVersion.resourceUid, WORKER_VERSION_FORM);
        if (!version || (version.spec as Version).worker.resourceUid !== worker.resourceUid)
          return yield* record(job, denied);
        selectedVersions.push({ resourceUid: version.uid, weight });
      }
      if (!versions.length || versions.reduce((sum, v) => sum + v.weight, 0) !== 10000)
        return yield* record(job, denied);
      yield* put(ACTIVE, worker.resourceUid, { uid, versions: selectedVersions } satisfies Active);
      r.observation.observed = { active: true, ready: true, selectedVersions };
      break;
    }
    case WORKER_ENDPOINT_FORM: {
      const worker = (spec.worker as Ref).resourceUid;
      if (!hostname || !(yield* get(ACTIVE, worker))) return yield* record(job, denied);
      const route = yield* get<Route>(ROUTES, hostname);
      if ((route && route.uid !== uid) || (old && old.observation.output.hostname !== hostname))
        return yield* record(job, denied);
      yield* put(ROUTES, hostname, { uid, worker } satisfies Route);
      r.observation.output = { hostname, url: `https://${hostname}/` };
      r.observation.observed = { tlsReady: true, activeDeploymentRouteReady: true };
      break;
    }
    default:
      throw new Error("Unsupported execution form");
  }
  yield* put(INSTALLED, uid, r);
  return yield* record(job, { status: "succeeded", observation: r.observation });
}
function digestString(data: Uint8Array): string {
  return Array.from(data, (b) => b.toString(16).padStart(2, "0")).join("");
}
async function intact(manifest: VerifiedAssetManifest, storage: AssetBundleStorage) {
  for (const digest of [manifest.manifestSha256, ...manifest.files.map((file) => file.sha256)]) {
    const stream = await storage.openBlob(digest, manifest.manifestSha256);
    if (!stream) return false;
    const hash = sha256.create();
    const reader = stream.getReader();
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        hash.update(part.value);
      }
    } finally {
      reader.releaseLock();
    }
    if (digestString(hash.digest()) !== digest) return false;
  }
  return true;
}

export function createStaticTarget(options: StaticTargetOptions): Target {
  const { selector, partition, organization, storage } = options;
  const suffix = normalizeHostname(options.suffix);
  const at = () => new Date((options.now ?? Date.now)()).toISOString();
  function run<T>(owner: string, tx: () => Transaction<T>) {
    if (owner !== organization) throw new Error("Invalid execution partition");
    return selector.transact(partition, tx);
  }
  const endpoint = (uid: string) =>
    normalizeHostname(
      `app-${digestString(sha256(new TextEncoder().encode(canonical([organization, uid])))).slice(0, 40)}.${suffix}`,
    );
  return {
    async execute(job) {
      const prior = await run(job.organization, () => receipt(job));
      if (prior) return prior;
      let manifest: VerifiedAssetManifest | undefined;
      let hostname: string | undefined;
      if (job.action !== "delete" && job.form === STATIC_ASSET_BUNDLE_FORM) {
        const old = await run(job.organization, () => existing(job.resourceUid, job.form));
        if (old) {
          manifest = old.observation.observed as VerifiedAssetManifest;
          if (!(await intact(manifest, storage)))
            return run(job.organization, () => record(job, denied));
        } else if (options.resolveBundle) {
          const digest = (job.spec.artifact as Document | undefined)?.sha256;
          if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest))
            return run(job.organization, () => record(job, denied));
          const resolved = await options.resolveBundle(job.organization, job.resourceUid, digest);
          if (!resolved || !validBundleMetadata(job.spec, resolved, false))
            return run(job.organization, () => record(job, denied));
          manifest = resolved;
        } else {
          try {
            manifest = await stageAssetBundle(job.spec, options);
          } catch (error) {
            if (!(error instanceof AssetBundleError) || error.code === "backend_unavailable")
              throw error;
            return run(job.organization, () => record(job, denied));
          }
        }
      }
      if (job.action !== "delete" && job.form === WORKER_ENDPOINT_FORM) {
        hostname = endpoint(job.resourceUid);
        if (!(await options.ready(hostname)))
          return run(job.organization, () => record(job, denied));
      }
      return run(job.organization, () => install(job, at(), manifest, hostname));
    },
    async reconcile(job) {
      return (await run(job.organization, () => receipt(job))) ?? { status: "unknown" };
    },
    async fence(job) {
      // The selector is the only publication point. An in-flight stage cannot publish through a fence.
      return run(job.organization, () =>
        record(job, { status: "failed", effect: "unknown", fenced: true }),
      );
    },
    async observe(owner, r: Resource) {
      const value = await run(owner, function* () {
        const current = yield* existing(r.uid, r.form);
        if (current) return yield* observation(current, at());
        return { observed: {}, output: r.output, observedAt: at() };
      });
      if (
        r.form === STATIC_ASSET_BUNDLE_FORM &&
        value.observed.files &&
        !(await intact(value.observed as VerifiedAssetManifest, storage))
      )
        value.observed = {};
      if (r.form === WORKER_ENDPOINT_FORM && typeof value.output.hostname === "string") {
        const enabled = value.observed.activeDeploymentRouteReady === true;
        value.observed = {
          tlsReady: await options.ready(value.output.hostname),
          activeDeploymentRouteReady: enabled,
        };
      }
      return value;
    },
  };
}

function randomSlot(): number {
  const bytes = new Uint16Array(1);
  for (;;) {
    const value = crypto.getRandomValues(bytes)[0];
    if (value !== undefined && value < 60000) return value % 10000;
  }
}
function* select(
  hostname: string,
  slot: number,
): Transaction<{ manifest: VerifiedAssetManifest; notFoundHandling: NotFoundHandling } | null> {
  const route = yield* get<Route>(ROUTES, hostname);
  if (!route) return null;
  const active = yield* get<Active>(ACTIVE, route.worker);
  if (!active) throw new Error("Missing active deployment");
  for (const part of active.versions) {
    slot -= part.weight;
    if (slot >= 0) continue;
    const version = yield* existing(part.resourceUid, WORKER_VERSION_FORM);
    if (!version) break;
    const { assets } = version.spec as Version;
    const bundle = yield* existing(assets.bundle.resourceUid, STATIC_ASSET_BUNDLE_FORM);
    if (!bundle) break;
    return {
      manifest: bundle.observation.observed as VerifiedAssetManifest,
      notFoundHandling: assets.notFoundHandling,
    };
  }
  throw new Error("Unresolved selection");
}

/** Called in the selector with only the hostname and encoded pathname. */
export async function selectStaticAsset(
  { selector, partition }: Pick<StaticPlane, "selector" | "partition">,
  hostname: string,
  pathname: string,
): Promise<StaticSelection | null> {
  if (
    normalizeHostname(hostname) !== hostname ||
    !pathname.startsWith("/") ||
    /[?#]/.test(pathname)
  )
    return null;
  const slot = randomSlot();
  const selected = await selector.transact(partition, () => select(hostname, slot));
  if (!selected) return null;
  const { manifest, notFoundHandling } = selected;
  const match = lookupAsset(pathname, manifest);
  if (!match.valid) return null;
  const file =
    match.file ??
    (notFoundHandling === "single_page_application"
      ? manifest.files.find((entry) => entry.path === "index.html")
      : null);
  return file ? { manifestSha256: manifest.manifestSha256, file } : null;
}

export function staticIngress(plane: StaticPlane) {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (
      url.protocol !== "https:" ||
      url.port ||
      (request.headers.has("Host") && request.headers.get("Host") !== url.host) ||
      !["GET", "HEAD"].includes(request.method)
    )
      return new Response(null, { status: 404 });
    try {
      const selected = await selectStaticAsset(plane, url.hostname, rawPathname(request.url));
      if (!selected) return new Response(null, { status: 404 });
      return await serveStaticAsset(selected, plane.storage, request.method === "HEAD");
    } catch {
      return new Response(null, { status: 503 });
    }
  };
}
