import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Observation, Resource } from "../../core/model.ts";
import { EDGE_V2_BASELINE_COMPATIBILITY_FLAGS } from "../catalog.ts";
import { EDGE_REQUESTS_METER, EGRESS_BYTES_METER, type EdgeV2MeterCollector } from "../meters.ts";
import {
  customerText,
  EdgeV2PortError,
  type PortContext,
  resolveWorkerCode,
  type WorkerModule,
  type WorkerModuleType,
  type WorkerPort,
} from "../ports.ts";

export type HtmlHandling =
  | "auto-trailing-slash"
  | "drop-trailing-slash"
  | "force-trailing-slash"
  | "none";
export type NotFoundHandling = "none" | "single-page-application" | "404-page";

export interface EdgeV2Fetcher {
  fetch(input: Request | URL | string, init?: RequestInit): Promise<Response>;
}

export type WorkerFetchHandler = (
  request: Request,
  env: Record<string, unknown>,
  ctx: { waitUntil(p: Promise<unknown>): void; passThroughOnException(): void },
) => Promise<Response> | Response;

interface StoredAsset {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly contentType: string;
  readonly etag: string;
}

interface WorkerRevision {
  readonly organization: string;
  readonly resourceUid: string;
  readonly revision: string;
  readonly compatibilityDate: string;
  readonly compatibilityFlags: readonly string[];
  readonly hasCode: boolean;
  readonly hasAssets: boolean;
  readonly codeSha256?: string;
  readonly assetsSha256?: string;
  readonly entrypoint?: string;
  readonly codeFiles: ReadonlyMap<string, Uint8Array>;
  readonly assets: ReadonlyMap<string, StoredAsset>;
  readonly assetsBinding?: string;
  readonly runWorkerFirst: boolean;
  readonly htmlHandling: HtmlHandling;
  readonly notFoundHandling: NotFoundHandling;
  readonly vars: Readonly<Record<string, string>>;
  readonly secrets: Readonly<Record<string, string>>;
  readonly bindings: Readonly<Record<string, unknown>>;
  readonly ownedActorUids: readonly string[];
  readonly capnpConfig: string;
  readonly hostname: string;
  readonly url: string;
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".xml": "application/xml; charset=utf-8",
};

function guessContentType(path: string, explicit?: string): string {
  if (explicit) return explicit;
  const dot = path.lastIndexOf(".");
  if (dot !== -1) {
    const mime = MIME_BY_EXT[path.slice(dot).toLowerCase()];
    if (mime) return mime;
  }
  return "application/octet-stream";
}

function hashKey(org: string, uid: string): string {
  return createHash("sha256").update(`${org}\0${uid}`).digest("hex");
}

function deriveWorkerAddress(
  baseDomain: string,
  org: string,
  uid: string,
): { hostname: string; url: string } {
  const slug = hashKey(org, uid).slice(0, 16);
  const hostname = `w-${slug}.${baseDomain}`;
  return { hostname, url: `https://${hostname}` };
}

const WORKERD_MODULE_FIELDS: Readonly<Record<WorkerModuleType, string>> = {
  esm: "esModule",
  wasm: "wasm",
  json: "json",
  text: "text",
  data: "data",
};

function renderWorkerdCapnp(params: {
  serviceName: string;
  compatibilityDate: string;
  compatibilityFlags: readonly string[];
  entrypoint?: string;
  modules: readonly { readonly path: string; readonly moduleType: WorkerModuleType }[];
  varNames: readonly string[];
}): string {
  const flags = params.compatibilityFlags.map((f) => JSON.stringify(f)).join(", ");
  const modules = params.modules
    .map(({ path, moduleType }) => {
      const name = JSON.stringify(path);
      return `    (name = ${name}, ${WORKERD_MODULE_FIELDS[moduleType]} = embed ${name}),`;
    })
    .join("\n");
  const bindings = params.varNames
    .map((name) => `    (name = ${JSON.stringify(name)}, text = ""),`)
    .join("\n");
  return [
    'using Workerd = import "/workerd/workerd.capnp";',
    "const config :Workerd.Config = (",
    "  services = [",
    `    (name = ${JSON.stringify(params.serviceName)}, worker = (`,
    `      compatibilityDate = ${JSON.stringify(params.compatibilityDate)},`,
    `      compatibilityFlags = [${flags}],`,
    ...(params.entrypoint ? [`      mainModule = ${JSON.stringify(params.entrypoint)},`] : []),
    "      modules = [",
    modules,
    "      ],",
    "      bindings = [",
    bindings,
    "      ],",
    "    )),",
    "  ],",
    ");",
    "",
  ].join("\n");
}

/** Nothing here runs the code, so this only refuses a name that no module can
 * export. Code of an unusual form is accepted. */
function verifyExportedClasses(
  modules: readonly WorkerModule[],
  classNames: readonly string[],
): void {
  if (classNames.length === 0) return;
  const decoder = new TextDecoder("utf-8");
  const combinedSource = modules
    .filter((module) => module.moduleType === "esm")
    .map((module) => decoder.decode(module.bytes))
    .join("\n");
  for (const className of classNames) {
    const classDecl = new RegExp(
      `export\\s+(?:class|function|(?:const|let|var)\\b[^;]*?)\\s*\\b${className}\\b`,
    );
    const namedExport = new RegExp(`export\\s*\\{[^}]*\\b${className}\\b[^}]*\\}`);
    if (!classDecl.test(combinedSource) && !namedExport.test(combinedSource)) {
      throw new EdgeV2PortError(
        "actor_class_not_exported",
        customerText`Worker bundle does not export actor class ${className}`,
        "none",
      );
    }
  }
}

function redirect307(location: string): Response {
  return new Response(null, { status: 307, headers: { Location: location } });
}

function serveStoredAsset(request: Request, asset: StoredAsset, status = 200): Response {
  const ifNoneMatch = request.headers.get("if-none-match");
  if (status === 200 && ifNoneMatch) {
    const tags = ifNoneMatch.split(",").map((t) => t.trim());
    if (tags.includes("*") || tags.includes(asset.etag) || tags.includes(`W/${asset.etag}`)) {
      return new Response(null, {
        status: 304,
        headers: { ETag: asset.etag, "Content-Type": asset.contentType },
      });
    }
  }
  const head = request.method.toUpperCase() === "HEAD";
  const body = head ? null : new Uint8Array(asset.bytes);
  return new Response(body, {
    status,
    headers: {
      "Content-Type": asset.contentType,
      "Content-Length": String(asset.bytes.byteLength),
      ETag: asset.etag,
    },
  });
}

function findNearest404(
  assets: ReadonlyMap<string, StoredAsset>,
  pathname: string,
): StoredAsset | null {
  const clean = pathname.startsWith("/") ? pathname.slice(1) : pathname;
  const segments = clean.split("/").filter(Boolean);
  for (let i = segments.length; i >= 0; i -= 1) {
    const candidate = i === 0 ? "404.html" : `${segments.slice(0, i).join("/")}/404.html`;
    const hit = assets.get(candidate);
    if (hit) return hit;
  }
  return null;
}

/**
 * Resolves a static asset request according to Edge Forms 2.0.0 `htmlHandling`
 * and hyphenated `notFoundHandling`. Returns `null` when a miss should fall
 * through to dynamic Worker code (or bare 404).
 */
export function resolveStaticAsset(
  request: Request,
  assets: ReadonlyMap<string, StoredAsset>,
  htmlHandling: HtmlHandling,
  notFoundHandling: NotFoundHandling,
): { response: Response; billedRequest: boolean } | null {
  const url = new URL(request.url);
  let rawPath: string;
  try {
    rawPath = decodeURIComponent(url.pathname);
  } catch {
    return { response: new Response("Bad Request", { status: 400 }), billedRequest: false };
  }
  const search = url.search;
  const trimmed = rawPath.startsWith("/") ? rawPath.slice(1) : rawPath;

  const exact = trimmed ? assets.get(trimmed) : undefined;
  if (htmlHandling === "none") {
    if (exact) return { response: serveStoredAsset(request, exact), billedRequest: true };
  } else {
    // Redirect explicit /index.html and *.html canonical URLs when htmlHandling is enabled
    if (trimmed === "index.html" && assets.has("index.html")) {
      return { response: redirect307(`/${search}`), billedRequest: true };
    }
    if (trimmed.endsWith("/index.html") && assets.has(trimmed)) {
      const base = `/${trimmed.slice(0, -"index.html".length)}`;
      const target =
        htmlHandling === "drop-trailing-slash" && base.length > 1 ? base.slice(0, -1) : base;
      return { response: redirect307(`${target}${search}`), billedRequest: true };
    }
    if (trimmed.endsWith(".html") && exact) {
      const stripped = `/${trimmed.slice(0, -".html".length)}`;
      const target = htmlHandling === "force-trailing-slash" ? `${stripped}/` : stripped;
      return { response: redirect307(`${target}${search}`), billedRequest: true };
    }

    if (rawPath === "/") {
      const rootIdx = assets.get("index.html");
      if (rootIdx) return { response: serveStoredAsset(request, rootIdx), billedRequest: true };
    } else if (exact && !trimmed.endsWith(".html")) {
      return { response: serveStoredAsset(request, exact), billedRequest: true };
    } else if (rawPath.endsWith("/")) {
      const noSlash = trimmed.replace(/\/+$/, "");
      const dirIndex = assets.get(`${noSlash}/index.html`);
      const htmlFile = assets.get(`${noSlash}.html`);
      if (htmlHandling === "drop-trailing-slash" && (dirIndex || htmlFile)) {
        return { response: redirect307(`/${noSlash}${search}`), billedRequest: true };
      }
      if (dirIndex) return { response: serveStoredAsset(request, dirIndex), billedRequest: true };
      if (htmlHandling === "force-trailing-slash" && htmlFile) {
        return { response: serveStoredAsset(request, htmlFile), billedRequest: true };
      }
      if (htmlHandling === "auto-trailing-slash" && htmlFile) {
        return { response: redirect307(`/${noSlash}${search}`), billedRequest: true };
      }
    } else {
      const htmlFile = assets.get(`${trimmed}.html`);
      const dirIndex = assets.get(`${trimmed}/index.html`);
      if (htmlHandling === "force-trailing-slash" && (dirIndex || htmlFile)) {
        return { response: redirect307(`/${trimmed}/${search}`), billedRequest: true };
      }
      if (htmlHandling === "auto-trailing-slash") {
        if (htmlFile) return { response: serveStoredAsset(request, htmlFile), billedRequest: true };
        if (dirIndex)
          return { response: redirect307(`/${trimmed}/${search}`), billedRequest: true };
      }
      if (htmlHandling === "drop-trailing-slash") {
        if (htmlFile) return { response: serveStoredAsset(request, htmlFile), billedRequest: true };
        if (dirIndex) return { response: serveStoredAsset(request, dirIndex), billedRequest: true };
      }
    }
  }

  if (notFoundHandling === "single-page-application") {
    const spa = assets.get("index.html");
    if (spa) return { response: serveStoredAsset(request, spa, 200), billedRequest: true };
  }
  if (notFoundHandling === "404-page") {
    const page404 = findNearest404(assets, rawPath);
    if (page404) return { response: serveStoredAsset(request, page404, 404), billedRequest: true };
  }
  return null;
}

export interface SelfHostWorkerOptions {
  readonly rootDir: string;
  readonly baseDomain?: string;
  readonly meters?: EdgeV2MeterCollector;
  readonly now?: () => number;
  /** Permit operator-supplied in-process test handlers. Never use for tenant Worker code. */
  readonly allowTestHandlers?: boolean;
  /** Optional resolver mapping an ActorNamespace UID to its declared className. */
  readonly resolveActorClass?: (organization: string, actorUid: string) => string | null;
  /** Optional custom runtime bindings resolver for local dispatch testing. */
  readonly resolveBindings?: (
    organization: string,
    bindingsSpec: Readonly<Record<string, unknown>>,
  ) => Record<string, unknown>;
}

export interface SelfHostWorkerPort extends WorkerPort {
  /** Registers an operator-supplied in-process handler for tests only. */
  registerHandler(organization: string, resourceUid: string, handler: WorkerFetchHandler): void;
  /** Dispatches an HTTP request to the active blue/green revision. */
  handleRequest(organization: string, resourceUid: string, request: Request): Promise<Response>;
  /** Returns a Fetcher binding targeting this Worker (used by bindings.services). */
  fetcher(organization: string, resourceUid: string): EdgeV2Fetcher;
  /** Returns the owning Worker resourceUid for an ActorNamespace, or null if none attached. */
  actorOwnerFor(organization: string, actorUid: string): string | null;
  /** Returns generated workerd capnp configuration for the active revision (never contains secret values). */
  capnpConfig(organization: string, resourceUid: string): string | null;
  /** Returns active revision metadata for inspection (secrets redacted). */
  inspect(
    organization: string,
    resourceUid: string,
  ): {
    revision: string;
    hostname: string;
    url: string;
    hasCode: boolean;
    hasAssets: boolean;
  } | null;
}

export function createSelfHostWorkerPort(options: SelfHostWorkerOptions): SelfHostWorkerPort {
  const dir = join(options.rootDir, "workers");
  mkdirSync(dir, { recursive: true });
  const baseDomain = options.baseDomain ?? "workers.selfhost.invalid";
  const now = options.now ?? Date.now;
  const active = new Map<string, WorkerRevision>();
  const handlers = new Map<string, WorkerFetchHandler>();
  const actorOwners = new Map<string, string>();
  const actorOwnerKey = (org: string, actorUid: string) => `${org}\0${actorUid}`;

  const port: SelfHostWorkerPort = {
    registerHandler(organization, resourceUid, handler) {
      if (!options.allowTestHandlers) {
        throw new Error("In-process Worker handlers are disabled; use an isolated Workerd runtime");
      }
      handlers.set(hashKey(organization, resourceUid), handler);
    },

    fetcher(organization, resourceUid): EdgeV2Fetcher {
      return {
        async fetch(input, init) {
          const req = input instanceof Request ? input : new Request(input, init);
          return port.handleRequest(organization, resourceUid, req);
        },
      };
    },

    actorOwnerFor(organization, actorUid) {
      return actorOwners.get(actorOwnerKey(organization, actorUid)) ?? null;
    },

    capnpConfig(organization, resourceUid) {
      return active.get(hashKey(organization, resourceUid))?.capnpConfig ?? null;
    },

    inspect(organization, resourceUid) {
      const rev = active.get(hashKey(organization, resourceUid));
      if (!rev) return null;
      return {
        revision: rev.revision,
        hostname: rev.hostname,
        url: rev.url,
        hasCode: rev.hasCode,
        hasAssets: rev.hasAssets,
      };
    },

    async handleRequest(organization, resourceUid, request) {
      const k = hashKey(organization, resourceUid);
      const rev = active.get(k);
      if (!rev) return new Response("Worker not found", { status: 404 });

      const method = request.method.toUpperCase();
      const assetsFetcher: EdgeV2Fetcher | undefined = rev.hasAssets
        ? {
            async fetch(input, init) {
              const req = input instanceof Request ? input : new Request(input, init);
              const m = req.method.toUpperCase();
              if (m !== "GET" && m !== "HEAD") {
                return new Response("Method Not Allowed", {
                  status: 405,
                  headers: { Allow: "GET, HEAD" },
                });
              }
              const hit = resolveStaticAsset(
                req,
                rev.assets,
                rev.htmlHandling,
                rev.notFoundHandling,
              );
              return hit ? hit.response : new Response("Not Found", { status: 404 });
            },
          }
        : undefined;

      // Assets-only Worker: non-GET/HEAD must return 405 Method Not Allowed.
      if (!rev.hasCode) {
        if (method !== "GET" && method !== "HEAD") {
          return new Response("Method Not Allowed", {
            status: 405,
            headers: { Allow: "GET, HEAD" },
          });
        }
        const hit = resolveStaticAsset(request, rev.assets, rev.htmlHandling, rev.notFoundHandling);
        if (!hit) return new Response("Not Found", { status: 404 });
        if (hit.billedRequest) {
          options.meters?.record(organization, resourceUid, EDGE_REQUESTS_METER, 1, now());
        }
        const contentLength = Number(hit.response.headers.get("content-length") ?? "0");
        if (contentLength > 0 && method === "GET" && hit.response.status !== 304) {
          options.meters?.record(
            organization,
            resourceUid,
            EGRESS_BYTES_METER,
            contentLength,
            now(),
          );
        }
        return hit.response;
      }

      const invokeCode = async (): Promise<Response> => {
        const handler = handlers.get(k);
        if (!handler) {
          return new Response("Worker handler not mounted", { status: 503 });
        }
        const background: Promise<unknown>[] = [];
        const env: Record<string, unknown> = {
          ...rev.vars,
          ...rev.secrets,
          ...(options.resolveBindings ? options.resolveBindings(organization, rev.bindings) : {}),
          ...(rev.assetsBinding && assetsFetcher ? { [rev.assetsBinding]: assetsFetcher } : {}),
        };
        const response = await handler(request, env, {
          waitUntil(p) {
            background.push(Promise.resolve(p));
          },
          passThroughOnException() {},
        });
        if (background.length > 0) await Promise.allSettled(background);
        options.meters?.record(organization, resourceUid, EDGE_REQUESTS_METER, 1, now());
        return response;
      };

      if (rev.hasAssets && !rev.runWorkerFirst && (method === "GET" || method === "HEAD")) {
        const hit = resolveStaticAsset(request, rev.assets, rev.htmlHandling, "none");
        if (hit) {
          if (hit.billedRequest) {
            options.meters?.record(organization, resourceUid, EDGE_REQUESTS_METER, 1, now());
          }
          return hit.response;
        }
      }

      const response = await invokeCode();
      return response;
    },

    async deploy(ctx: PortContext): Promise<Observation> {
      const spec = ctx.job.spec;
      const codeSpec = spec.code as { manifest: { url: string; sha256: string } } | undefined;
      if (codeSpec && !handlers.has(hashKey(ctx.job.organization, ctx.job.resourceUid))) {
        throw new EdgeV2PortError(
          "target_unavailable",
          "SelfHost has no isolated Worker runtime configured; refusing to provision a Worker that cannot serve requests",
          "none",
        );
      }
      const assetsSpec = spec.assets as
        | {
            manifest: { url: string; sha256: string };
            binding?: string;
            runWorkerFirst?: boolean;
            htmlHandling?: HtmlHandling;
            notFoundHandling?: NotFoundHandling;
          }
        | undefined;

      const requiredSecrets = (spec.requiredSecrets as string[] | undefined) ?? [];
      for (const secretName of requiredSecrets) {
        if (!Object.hasOwn(ctx.inputs, secretName)) {
          throw new EdgeV2PortError(
            "secret_missing",
            customerText`Missing required secret ${secretName}`,
          );
        }
      }

      const bindings =
        (spec.bindings as Record<string, Record<string, { resourceUid: string }>> | undefined) ??
        {};
      const ownedActorUids = Object.values(bindings.actors ?? {}).map((r) => r.resourceUid);
      for (const actorUid of ownedActorUids) {
        const owner = actorOwners.get(actorOwnerKey(ctx.job.organization, actorUid));
        if (owner && owner !== ctx.job.resourceUid) {
          throw new EdgeV2PortError(
            "binding_conflict",
            customerText`ActorNamespace ${actorUid} is already owned by Worker ${owner}`,
            "none",
          );
        }
      }

      const codeFiles = new Map<string, Uint8Array>();
      let codeModules: readonly WorkerModule[] = [];
      let entrypoint: string | undefined;
      let codeSha256: string | undefined;
      if (codeSpec) {
        const manifest = await ctx.artifacts.fetchManifest(codeSpec.manifest);
        codeSha256 = manifest.sha256;
        const code = resolveWorkerCode(manifest);
        entrypoint = code.entrypoint;
        codeModules = code.modules;
        const actorRefs = bindings.actors ?? {};
        if (options.resolveActorClass && Object.keys(actorRefs).length > 0) {
          const classes: string[] = [];
          for (const ref of Object.values(actorRefs)) {
            const cls = options.resolveActorClass(ctx.job.organization, ref.resourceUid);
            if (cls) classes.push(cls);
          }
          verifyExportedClasses(codeModules, classes);
        }
        for (const file of manifest.files) {
          codeFiles.set(file.path, file.bytes);
        }
      }

      const assets = new Map<string, StoredAsset>();
      let assetsSha256: string | undefined;
      if (assetsSpec) {
        const manifest = await ctx.artifacts.fetchManifest(assetsSpec.manifest);
        assetsSha256 = manifest.sha256;
        for (const file of manifest.files) {
          assets.set(file.path, {
            path: file.path,
            bytes: file.bytes,
            contentType: guessContentType(file.path, file.mediaType ?? file.contentType),
            etag: `"${file.sha256.slice(0, 32)}"`,
          });
        }
      }

      // Blue/green revision staging on disk before atomic swap in memory
      const k = hashKey(ctx.job.organization, ctx.job.resourceUid);
      const revision = `rev_${ctx.job.generation}_${ctx.job.operationId.slice(0, 12)}`;
      const stageDir = join(dir, k, "revisions", revision);
      mkdirSync(stageDir, { recursive: true });
      for (const [relPath, bytes] of codeFiles) {
        const full = join(stageDir, "code", relPath);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, bytes);
      }
      for (const [relPath, asset] of assets) {
        const full = join(stageDir, "assets", relPath);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, asset.bytes);
      }

      const vars = (spec.vars as Record<string, string> | undefined) ?? {};
      const compatibilityDate = String(spec.compatibilityDate);
      const compatibilityFlags = (spec.compatibilityFlags as string[] | undefined) ?? [];
      const capnpConfig = renderWorkerdCapnp({
        serviceName: `worker_${k.slice(0, 16)}`,
        compatibilityDate,
        compatibilityFlags,
        entrypoint,
        modules: [...codeModules].sort((a, b) => (a.path < b.path ? -1 : 1)),
        varNames: [...Object.keys(vars)].sort(),
      });
      writeFileSync(join(stageDir, "config.capnp"), capnpConfig);

      const { hostname, url } = deriveWorkerAddress(
        baseDomain,
        ctx.job.organization,
        ctx.job.resourceUid,
      );
      const prev = active.get(k);
      const nextRev: WorkerRevision = {
        organization: ctx.job.organization,
        resourceUid: ctx.job.resourceUid,
        revision,
        compatibilityDate,
        compatibilityFlags,
        hasCode: Boolean(codeSpec),
        hasAssets: Boolean(assetsSpec),
        ...(codeSha256 ? { codeSha256 } : {}),
        ...(assetsSha256 ? { assetsSha256 } : {}),
        entrypoint,
        codeFiles,
        assets,
        assetsBinding: assetsSpec?.binding,
        runWorkerFirst: assetsSpec?.runWorkerFirst ?? false,
        htmlHandling: assetsSpec?.htmlHandling ?? "auto-trailing-slash",
        notFoundHandling: assetsSpec?.notFoundHandling ?? "none",
        vars: { ...vars },
        secrets: Object.fromEntries(requiredSecrets.map((name) => [name, ctx.inputs[name]!])),
        bindings: (spec.bindings as Record<string, unknown> | undefined) ?? {},
        ownedActorUids,
        capnpConfig,
        hostname,
        url,
      };
      // Update actor ownership atomically on cutover
      if (prev) {
        for (const oldActorUid of prev.ownedActorUids) {
          if (!ownedActorUids.includes(oldActorUid)) {
            const ak = actorOwnerKey(ctx.job.organization, oldActorUid);
            if (actorOwners.get(ak) === ctx.job.resourceUid) actorOwners.delete(ak);
          }
        }
      }
      for (const actorUid of ownedActorUids) {
        actorOwners.set(actorOwnerKey(ctx.job.organization, actorUid), ctx.job.resourceUid);
      }
      // Atomic cutover to new blue/green revision
      active.set(k, nextRev);

      return {
        observed: {
          exists: true,
          ready: true,
          activeRevision: revision,
          ...(codeSha256 ? { codeSha256 } : {}),
          ...(assetsSha256 ? { assetsSha256 } : {}),
          capabilities: { compatibilityFlags: [...EDGE_V2_BASELINE_COMPATIBILITY_FLAGS] },
        },
        output: { url, hostname },
        observedAt: new Date(ctx.now()).toISOString(),
      };
    },

    async remove(ctx: PortContext): Promise<void> {
      const k = hashKey(ctx.job.organization, ctx.job.resourceUid);
      const prev = active.get(k);
      if (prev) {
        for (const actorUid of prev.ownedActorUids) {
          const ak = actorOwnerKey(ctx.job.organization, actorUid);
          if (actorOwners.get(ak) === ctx.job.resourceUid) actorOwners.delete(ak);
        }
      }
      active.delete(k);
      handlers.delete(k);
      rmSync(join(dir, k), { recursive: true, force: true });
    },

    async observe(organization: string, resource: Resource): Promise<Observation> {
      const rev = active.get(hashKey(organization, resource.uid));
      if (!rev) {
        return {
          observed: { exists: false },
          output: {},
          observedAt: new Date(now()).toISOString(),
        };
      }
      return {
        observed: {
          exists: true,
          ready: true,
          activeRevision: rev.revision,
          ...(rev.codeSha256 ? { codeSha256: rev.codeSha256 } : {}),
          ...(rev.assetsSha256 ? { assetsSha256: rev.assetsSha256 } : {}),
          capabilities: { compatibilityFlags: [...EDGE_V2_BASELINE_COMPATIBILITY_FLAGS] },
        },
        output: { url: rev.url, hostname: rev.hostname },
        observedAt: new Date(now()).toISOString(),
      };
    },
  };
  return port;
}
