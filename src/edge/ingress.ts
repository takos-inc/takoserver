import { canonical, identifier, type Document } from "../core/json.ts";
import { normalizeHostname } from "../core/reservations.ts";
import { get, type Transaction } from "../storage/transaction.ts";
import {
  dispatchAssetRequest,
  fetchOutcome,
  lookupAsset,
  rawPathname,
  serveStaticAsset,
  type FetchOutcome,
  type StaticSelection,
  type VerifiedAssetManifest,
  type NotFoundHandling,
} from "./assets.ts";
import type { FetchIdentity } from "./fetch-plan.ts";
import {
  ACTIVE,
  ROUTES,
  existing,
  type Active,
  type Installed,
  type Route,
} from "./selector-state.ts";
import { servingLeaseFor } from "./serving.ts";
import {
  STATIC_ASSET_BUNDLE_FORM,
  WORKER_VERSION_FORM,
  WORKER_DEPLOYMENT_FORM,
} from "./static-forms.ts";
import type { StaticPlane } from "./static-runtime.ts";

type Plane = Pick<StaticPlane, "selector" | "partition" | "now">;
type Destination = { hostname: string } | { organization: string; workerUid: string };
type Assets = {
  bundle: { resourceUid: string };
  runWorkerFirst: boolean;
  notFoundHandling: NotFoundHandling;
};
type Lease = { allowanceId: string; issuedAt: number; expiresAt: number };
type Selection = {
  lease: Lease | null;
  workerUid: string;
  endpointUid: string | null;
  deploymentUid: string;
  generation: number;
  version: Installed;
  manifest?: VerifiedAssetManifest;
};
export type HandlerRequirement =
  | { kind: "queue" | "scheduled" }
  | { kind: "actor" | "workflow"; className: string };
export type HandlerSelection = Readonly<{
  identity: FetchIdentity;
  generation: number;
  deploymentUid: string;
  isCurrent: () => Promise<boolean>;
}>;
export interface WorkerService {
  fetch(request: Request): Promise<Response>;
  fetch(url: string, init?: RequestInit): Promise<Response>;
}
export type ServiceBindings = Readonly<Record<string, WorkerService>>;
/** Operator-local metadata. Public requests and tenant headers never supply it. */
export type IngressIdentity = Readonly<{
  organization: string;
  workerUid: string;
  versionUid: string;
  deploymentUid: string;
  generation: number;
  source: "http" | "service";
}>;
export type AssetDispatch = (
  identity: IngressIdentity,
  isCurrent: () => Promise<boolean>,
  serve: () => Promise<Response>,
) => Promise<Response>;

function ingressIdentity(selected: Selection, source: IngressIdentity["source"]): IngressIdentity {
  return Object.freeze({
    organization: selected.version.organization,
    workerUid: selected.workerUid,
    versionUid: selected.version.uid,
    deploymentUid: selected.deploymentUid,
    generation: selected.generation,
    source,
  });
}
/** A direct handler returns a Response. Dispatchers that can refuse an
 * invocation must preserve the origin of the result through every wrapper. */
export type FetchDispatch = (
  identity: FetchIdentity,
  request: Request,
  isCurrent: () => Promise<boolean>,
  services: ServiceBindings,
  selection: IngressIdentity,
) => Promise<Response | FetchOutcome>;

function randomSlot(): number {
  const bytes = new Uint16Array(1);
  for (;;) {
    const value = crypto.getRandomValues(bytes)[0]!;
    if (value < 60000) return value % 10000;
  }
}
function* select(
  destination: Destination,
  slot: number,
  now: number,
  includeAssets: boolean,
): Transaction<Selection | null> {
  let route: Route | null = null;
  let workerUid: string;
  if ("hostname" in destination) {
    route = yield* get<Route>(ROUTES, destination.hostname);
    if (!route) return null;
    workerUid = route.worker;
  } else workerUid = destination.workerUid;
  const active = yield* get<Active>(ACTIVE, workerUid);
  if (
    !active ||
    !identifier(active.organization) ||
    ("organization" in destination && active.organization !== destination.organization) ||
    (active.paid && active.paid.organization !== active.organization)
  )
    return null;
  if (
    route?.domain &&
    (!active.paid ||
      route.domain.organization !== active.organization ||
      !Number.isSafeInteger(route.domain.validUntil) ||
      !Number.isSafeInteger(now) ||
      now >= route.domain.validUntil)
  )
    return null;
  const grant = active.paid
    ? yield* servingLeaseFor(
        active.organization,
        workerUid,
        active.uid,
        active.paid.generation,
        now,
      )
    : null;
  if (active.paid && !grant) return null;
  const lease = grant
    ? {
        allowanceId: grant.allowanceId,
        issuedAt: grant.issuedAt,
        expiresAt: Math.min(grant.expiresAt, route?.domain?.validUntil ?? grant.expiresAt),
      }
    : null;
  const deployment = yield* existing(active.uid, WORKER_DEPLOYMENT_FORM, active.organization);
  if (
    !deployment ||
    (deployment.spec.worker as Document).resourceUid !== workerUid ||
    (active.paid && deployment.generation !== active.paid.generation)
  )
    return null;
  for (const part of active.versions) {
    slot -= part.weight;
    if (slot >= 0) continue;
    const version = yield* existing(part.resourceUid, WORKER_VERSION_FORM, active.organization);
    if (
      !version ||
      (version.spec.worker as Document).resourceUid !== workerUid ||
      (version.executable &&
        (version.executable.workerUid !== workerUid ||
          version.executable.organization !== active.organization ||
          version.executable.versionUid !== version.uid))
    )
      return null;
    const result: Selection = {
      lease,
      workerUid,
      version,
      endpointUid: route?.uid ?? null,
      deploymentUid: active.uid,
      generation: deployment.generation,
    };
    if (includeAssets && version.spec.assets) {
      const config = version.spec.assets as Assets;
      const bundle = yield* existing(
        config.bundle.resourceUid,
        STATIC_ASSET_BUNDLE_FORM,
        active.organization,
      );
      if (!bundle) return null;
      result.manifest = bundle.observation.observed as VerifiedAssetManifest;
    }
    return result;
  }
  return null;
}
function withinLease(result: Selection, now: number) {
  return (
    result.lease === null ||
    (Number.isSafeInteger(now) && now >= result.lease.issuedAt && now < result.lease.expiresAt)
  );
}
function pin(result: Selection) {
  return canonical([
    result.workerUid,
    result.endpointUid,
    result.deploymentUid,
    result.generation,
    result.version.uid,
    result.version.executable?.fingerprint ?? null,
    result.lease?.allowanceId ?? null,
  ]);
}

// A draw is made once per delivery. A recheck may narrow the original lease,
// never extend it or substitute another Version for a failed one.
async function draw(plane: Plane, destination: Destination, includeAssets: boolean) {
  const clock = plane.now ?? Date.now;
  const slot = randomSlot();
  const read = async (withAssets: boolean) => {
    const now = clock();
    const selection = await plane.selector.transact(plane.partition, () =>
      select(destination, slot, now, withAssets),
    );
    return selection && withinLease(selection, clock()) ? selection : null;
  };
  const selection = await read(includeAssets);
  if (!selection) return null;
  const initial = pin(selection);
  return {
    selection,
    isCurrent: async () => {
      try {
        const current = await read(false);
        return !!current && withinLease(selection, clock()) && pin(current) === initial;
      } catch {
        return false;
      }
    },
  };
}
function satisfies(version: Installed, need: HandlerRequirement) {
  const proof = version.exports;
  if (!proof || !version.executable || proof.fingerprint !== version.executable.fingerprint)
    return false;
  if ("className" in need)
    return (need.kind === "actor" ? proof.actorClasses : proof.workflowClasses).includes(
      need.className,
    );
  return proof.handlers.includes(need.kind);
}

/** Operator-facing preflight. No distribution may satisfy only a fraction of calls. */
export async function checkHandlerVersions(
  plane: Plane,
  organization: string,
  workerUid: string,
  need: HandlerRequirement,
  requireAccess = false,
) {
  const now = (plane.now ?? Date.now)();
  return plane.selector.transact(plane.partition, function* () {
    const active = yield* get<Active>(ACTIVE, workerUid);
    if (!active || active.organization !== organization) return "no-deployment" as const;
    if (!active.versions.length) return "unavailable" as const;
    if (
      requireAccess &&
      active.paid &&
      (active.paid.organization !== organization ||
        !(yield* servingLeaseFor(organization, workerUid, active.uid, active.paid.generation, now)))
    )
      return "unavailable" as const;
    for (const part of active.versions) {
      const version = yield* existing(part.resourceUid, WORKER_VERSION_FORM, organization);
      if (!version || !satisfies(version, need))
        return "className" in need
          ? ("class-abi-mismatch" as const)
          : ("handler-mismatch" as const);
    }
    return "ready" as const;
  });
}
export async function selectHandler(
  plane: Plane,
  organization: string,
  workerUid: string,
  need: HandlerRequirement,
): Promise<HandlerSelection | null> {
  if (!identifier(organization) || !identifier(workerUid)) return null;
  const picked = await draw(plane, { organization, workerUid }, false);
  if (!picked) return null;
  const { version, deploymentUid, generation } = picked.selection;
  if (!version.executable || !satisfies(version, need)) return null;
  return {
    identity: Object.freeze({ ...version.executable }),
    deploymentUid,
    generation,
    isCurrent: picked.isCurrent,
  };
}

function validStaticPath(hostname: string, pathname: string) {
  const normalized = normalizeHostname(hostname);
  if (normalized !== hostname || !pathname.startsWith("/") || /[?#]/.test(pathname)) return false;
  return true;
}
function staticSelection(result: Selection | null, pathname: string) {
  if (!result || result.version.executable || !result.manifest) return null;
  const { manifest, version } = result;
  const match = lookupAsset(pathname, manifest);
  if (!match.valid) return null;
  const config = version.spec.assets as Assets;
  const file =
    match.file ??
    (config.notFoundHandling === "single_page_application"
      ? manifest.files.find((entry) => entry.path === "index.html")
      : null);
  if (!file) return null;
  return { asset: { manifestSha256: manifest.manifestSha256, file } satisfies StaticSelection };
}

/** Internal paid admission read. Construct outside a transaction; the draw is
 * fixed for this lookup and all state reads happen in the caller's transaction. */
export function createPaidStaticLookup(hostname: string, pathname: string) {
  const slot = randomSlot();
  let validPath = false;
  try {
    validPath = validStaticPath(hostname, pathname);
  } catch {
    // Invalid hostnames fail closed for this internal lookup.
  }
  return function* (at: number): Transaction<{
    identity: IngressIdentity;
    asset: StaticSelection;
    endpointUid: string;
    allowanceId: string;
    issuedAt: number;
    expiresAt: number;
  } | null> {
    if (!validPath || !Number.isSafeInteger(at)) return null;
    const selection = yield* select({ hostname }, slot, at, true);
    if (!selection?.lease || !selection.endpointUid || !withinLease(selection, at)) return null;
    const picked = staticSelection(selection, pathname);
    if (!picked) return null;
    return {
      identity: ingressIdentity(selection, "http"),
      asset: picked.asset,
      endpointUid: selection.endpointUid,
      allowanceId: selection.lease.allowanceId,
      issuedAt: selection.lease.issuedAt,
      expiresAt: selection.lease.expiresAt,
    };
  };
}

export async function selectStaticDelivery(plane: Plane, hostname: string, pathname: string) {
  if (!validStaticPath(hostname, pathname)) return null;
  const result = await draw(plane, { hostname }, true);
  const picked = staticSelection(result?.selection ?? null, pathname);
  if (!result || !picked) return null;
  return {
    asset: picked.asset,
    identity: ingressIdentity(result.selection, "http"),
    isCurrent: result.isCurrent,
  };
}

export async function selectStaticAsset(
  plane: Plane,
  hostname: string,
  pathname: string,
): Promise<StaticSelection | null> {
  return (await selectStaticDelivery(plane, hostname, pathname))?.asset ?? null;
}
const missing = () => new Response(null, { status: 404 });
const denied = () =>
  Object.assign(new Error("Worker service unavailable"), { name: "backend_unavailable" });
function external(request: Request) {
  const url = new URL(request.url);
  return url.protocol === "https:" &&
    !url.port &&
    !url.username &&
    !url.password &&
    (!request.headers.has("Host") || request.headers.get("Host") === url.host) &&
    normalizeHostname(url.hostname) === url.hostname
    ? url.hostname
    : null;
}
export function staticIngress(plane: StaticPlane, dispatchAsset?: AssetDispatch) {
  return async (request: Request): Promise<Response> => {
    try {
      const hostname = external(request);
      if (!hostname || !["GET", "HEAD"].includes(request.method)) return missing();
      const selected = await selectStaticDelivery(plane, hostname, rawPathname(request.url));
      if (!selected) return missing();
      const serve = () =>
        serveStaticAsset(selected.asset, plane.storage, request.method === "HEAD", request);
      return dispatchAsset
        ? await dispatchAsset(selected.identity, selected.isCurrent, serve)
        : await serve();
    } catch {
      return new Response(null, { status: 503 });
    }
  };
}

function serviceRequest(input: Request | string, init?: RequestInit): Request {
  if (typeof input === "string") {
    if (!/^https?:\/\/[^/?#\\\s]+/i.test(input)) throw new TypeError("Absolute HTTP URL required");
    return new Request(input, init);
  }
  if (
    !(input instanceof Request) ||
    init !== undefined ||
    !["http:", "https:"].includes(new URL(input.url).protocol) ||
    input.bodyUsed ||
    input.body?.locked
  )
    throw new TypeError("Expected an unused HTTP Request");
  return input;
}
const maxWorkers = 16;
type Binding = { name: string; resource: { resourceUid: string } };

async function deliver(
  plane: StaticPlane,
  dispatch: FetchDispatch,
  request: Request,
  destination: Destination,
  ancestors: readonly string[],
  authorized: () => Promise<boolean>,
  dispatchAsset?: AssetDispatch,
): Promise<Response> {
  const picked = await draw(plane, destination, true);
  if (!picked) {
    if ("hostname" in destination) return missing();
    throw denied();
  }
  const { selection } = picked;
  const { version, manifest, workerUid } = selection;
  const chain = [...ancestors, workerUid];
  const identity = ingressIdentity(selection, ancestors.length ? "service" : "http");
  const isCurrent = async () => (await authorized()) && (await picked.isCurrent());
  const run = async (req: Request): Promise<FetchOutcome> => {
    const executable = version.executable;
    if (!executable) throw denied();
    // Capabilities are created from this sealed caller only. Neither the URL
    // nor headers can supply a destination, principal or recursion budget.
    const services = Object.create(null) as Record<string, WorkerService>;
    for (const binding of version.spec.serviceBindings as Binding[]) {
      const uid = binding.resource.resourceUid;
      services[binding.name] = Object.freeze({
        async fetch(input: string | Request, init?: RequestInit) {
          const next = serviceRequest(input, init);
          if (
            next.headers.has("Upgrade") ||
            next.signal.aborted ||
            chain.length >= maxWorkers ||
            chain.includes(uid)
          )
            throw denied();
          try {
            if (!(await isCurrent())) throw denied();
            const response = await deliver(
              plane,
              dispatch,
              next,
              { organization: version.organization, workerUid: uid },
              chain,
              isCurrent,
              dispatchAsset,
            );
            if (response.status === 101 || response.headers.has("Upgrade")) {
              void response.body?.cancel().catch(() => {});
              throw denied();
            }
            return response;
          } catch {
            throw denied();
          }
        },
      });
    }
    try {
      const result = await dispatch(
        Object.freeze({ ...executable }),
        req,
        isCurrent,
        Object.freeze(services),
        identity,
      );
      return fetchOutcome(result);
    } catch (error) {
      if (error instanceof Error && error.name === "backend_unavailable") throw denied();
      return { origin: "operator", response: new Response(null, { status: 500 }) };
    }
  };
  if (ancestors.length && !(await authorized())) throw denied();
  const hasFetch =
    !!version.executable &&
    Array.isArray(version.spec.handlers) &&
    version.spec.handlers.includes("fetch");
  if (manifest) {
    const config = version.spec.assets as Assets;
    return dispatchAssetRequest(request, manifest, plane.storage, {
      runWorkerFirst: config.runWorkerFirst,
      notFoundHandling: config.notFoundHandling,
      ...(hasFetch ? { fetchHandler: run } : {}),
      deliverAsset: dispatchAsset
        ? (serve) => dispatchAsset(identity, isCurrent, serve)
        : undefined,
    });
  }
  return hasFetch ? (await run(request)).response : missing();
}
export function applicationIngress(
  plane: StaticPlane,
  dispatch: FetchDispatch,
  dispatchAsset?: AssetDispatch,
) {
  return async (request: Request): Promise<Response> => {
    try {
      const hostname = external(request);
      if (!hostname) return missing();
      return await deliver(
        plane,
        dispatch,
        request,
        { hostname },
        [],
        async () => true,
        dispatchAsset,
      );
    } catch {
      return new Response(null, { status: 503 });
    }
  };
}
