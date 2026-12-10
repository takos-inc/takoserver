/** Worker-compatible Takoform v1 HTTP ingress. All business decisions remain in the engines. */
import type { JsonObject, JsonValue } from "../ports.ts";
import { isTransientSqlUnavailable } from "../sql-error.ts";
import type { TakoformV1CoreEngine } from "./core-engine.ts";
import {
  invalidRequest,
  notFound,
  problemResponse,
  TakoformV1Error,
  temporarilyUnavailable,
} from "./problem.ts";
import type { TakoformV1SettlementEngine } from "./settlement-engine.ts";
import type { RequestFingerprint } from "./store.ts";
import type { FederatedLoginResponse, PrincipalInfo, TakoformV1PrincipalAuth } from "./types.ts";
import {
  canonicalDeterministicJson,
  isIdempotencyKey,
  isIdentifier,
  isPlainObject,
  parseBaseUrl,
  parseExpectedGeneration,
  sha256Hex,
} from "./validation.ts";

export interface TakoformV1HttpOptions {
  readonly core: TakoformV1CoreEngine;
  readonly baseUrl: string;
  readonly auth: TakoformV1PrincipalAuth;
  readonly settlement?: TakoformV1SettlementEngine | undefined;
  readonly federatedLogin?:
    | ((request: Request, body: JsonObject) => Promise<FederatedLoginResponse>)
    | undefined;
  readonly accountSessionAuth?: boolean;
  /** Browser origins trusted by this Host. The API origin is always allowed. */
  readonly allowedOrigins?: readonly string[] | undefined;
}

export interface TakoformV1Router {
  fetch(
    request: Request,
    wake?: () => void | Promise<void>,
    fetchOptions?: { readonly onPendingOperationPoll?: () => void },
  ): Promise<Response>;
}

type Route = {
  readonly pattern: RegExp;
  readonly methods: readonly string[];
  readonly query?: readonly string[];
  readonly body?: "required" | "optional";
  readonly auth?: "public" | "catalog" | "offerings";
  readonly feature?: "login" | "settlement";
  readonly name: string;
};

const list = ["limit", "cursor"] as const;
const routes: readonly Route[] = [
  { name: "discovery", pattern: /^\/\.well-known\/takoform$/u, methods: ["GET"], auth: "public" },
  { name: "me", pattern: /^\/me$/u, methods: ["GET"] },
  {
    name: "forms",
    pattern: /^\/forms$/u,
    methods: ["GET"],
    auth: "catalog",
    query: [...list, "form", "interface"],
  },
  {
    name: "resources",
    pattern: /^\/resources$/u,
    methods: ["GET", "POST"],
    body: "required",
    query: [
      ...list,
      "form",
      "interface",
      "references",
      "allowanceId",
      "name",
      "clientReference",
      "phase",
    ],
  },
  {
    name: "resource",
    pattern: /^\/resources\/([^/]+)$/u,
    methods: ["GET", "PUT", "DELETE"],
    body: "required",
    query: ["refresh"],
  },
  {
    name: "operations",
    pattern: /^\/operations$/u,
    methods: ["GET"],
    query: [...list, "resourceUid", "clientReference", "status"],
  },
  { name: "operation", pattern: /^\/operations\/([^/]+)$/u, methods: ["GET"] },
  {
    name: "login",
    pattern: /^\/login$/u,
    methods: ["POST"],
    body: "optional",
    auth: "public",
    feature: "login",
  },
  {
    name: "loginFederated",
    pattern: /^\/login\/federated$/u,
    methods: ["POST"],
    body: "required",
    auth: "public",
    feature: "login",
  },
  {
    name: "loginPoll",
    pattern: /^\/login\/([^/]+)\/poll$/u,
    methods: ["POST"],
    body: "required",
    auth: "public",
    feature: "login",
  },
  {
    name: "sessions",
    pattern: /^\/login\/sessions$/u,
    methods: ["GET"],
    query: list,
    feature: "login",
  },
  {
    name: "session",
    pattern: /^\/login\/sessions\/([^/]+)$/u,
    methods: ["DELETE"],
    feature: "login",
  },
  {
    name: "offerings",
    pattern: /^\/offerings$/u,
    methods: ["GET"],
    auth: "offerings",
    feature: "settlement",
    query: [...list, "form", "interface", "asset", "pricing"],
  },
  {
    name: "offering",
    pattern: /^\/offerings\/([^/]+)\/revisions\/([^/]+)$/u,
    methods: ["GET"],
    auth: "offerings",
    feature: "settlement",
  },
  {
    name: "billingSummary",
    pattern: /^\/billing\/summary$/u,
    methods: ["GET"],
    feature: "settlement",
  },
  {
    name: "allowances",
    pattern: /^\/allowances$/u,
    methods: ["GET", "POST"],
    body: "required",
    feature: "settlement",
    query: [...list, "status", "clientReference"],
  },
  {
    name: "allowance",
    pattern: /^\/allowances\/([^/]+)$/u,
    methods: ["GET"],
    feature: "settlement",
  },
  {
    name: "allowanceFund",
    pattern: /^\/allowances\/([^/]+)\/fund$/u,
    methods: ["POST"],
    body: "required",
    feature: "settlement",
  },
  {
    name: "allowanceClose",
    pattern: /^\/allowances\/([^/]+)\/close$/u,
    methods: ["POST"],
    feature: "settlement",
  },
  {
    name: "allowanceUsage",
    pattern: /^\/allowances\/([^/]+)\/usage$/u,
    methods: ["GET"],
    feature: "settlement",
    query: [...list, "resourceUid", "from", "to"],
  },
  {
    name: "resourceBilling",
    pattern: /^\/resources\/([^/]+)\/billing$/u,
    methods: ["POST"],
    body: "required",
    feature: "settlement",
  },
];

function about(status: number, title: string, allow?: string): TakoformV1Error {
  return new TakoformV1Error({
    problemName: "about:blank",
    status,
    title,
    ...(allow && { allow }),
  });
}

function json(value: unknown, status = 200, publicRead = false, retryAfter?: number): Response {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (!publicRead) headers.set("Cache-Control", "no-store");
  if (retryAfter !== undefined) headers.set("Retry-After", String(retryAfter));
  const payload = new TextEncoder().encode(JSON.stringify(value));
  headers.set("Content-Length", String(payload.byteLength));
  return new Response(payload, { status, headers });
}

function empty(): Response {
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}

function rawTarget(url: string): { origin: string; path: string; query: string } | null {
  const match = /^(https?:\/\/[^/?#]+)([^?#]*)(\?[^#]*)?(#.*)?$/iu.exec(url);
  if (!match || match[4] !== undefined) return null;
  return { origin: match[1] ?? "", path: match[2] || "/", query: match[3]?.slice(1) ?? "" };
}

function decoded(value: string, plus = false): string {
  try {
    return decodeURIComponent(plus ? value.replace(/\+/gu, " ") : value);
  } catch {
    throw invalidRequest();
  }
}

function validatePath(path: string): void {
  if (path.includes("//")) throw invalidRequest();
  for (const segment of path.split("/")) {
    const value = decoded(segment);
    if (value === "." || value === ".." || value.includes("/") || value.includes("\\"))
      throw invalidRequest();
  }
}

function queryObject(raw: string, allowed: readonly string[]): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  if (!raw) return result;
  for (const pair of raw.split("&")) {
    // URLSearchParams ignores empty separators (including a trailing '&').
    if (pair === "") continue;
    const equal = pair.indexOf("=");
    const key = decoded(equal < 0 ? pair : pair.slice(0, equal), true);
    const value = decoded(equal < 0 ? "" : pair.slice(equal + 1), true);
    if (!allowed.includes(key) || Object.hasOwn(result, key)) throw invalidRequest();
    result[key] = value;
  }
  return result;
}

function pageQuery(query: Record<string, string>) {
  const { limit, ...filters } = query;
  if (limit === undefined) return filters;
  if (!/^[1-9][0-9]{0,15}$/u.test(limit) || !Number.isSafeInteger(Number(limit)))
    throw invalidRequest();
  return { ...filters, limit: Number(limit) };
}

function routeId(params: readonly string[], index: number): string {
  const value = params[index];
  if (!isIdentifier(value)) throw invalidRequest();
  return value;
}

function requireSettlement(
  engine: TakoformV1SettlementEngine | undefined,
): TakoformV1SettlementEngine {
  if (!engine) throw notFound();
  return engine;
}

function idempotency(request: Request): string {
  const key = request.headers.get("Idempotency-Key");
  if (!isIdempotencyKey(key)) throw invalidRequest();
  return key;
}

function generation(request: Request): number {
  const value = parseExpectedGeneration(request.headers.get("Expected-Generation"));
  if (value === null) throw invalidRequest();
  return value;
}

async function fingerprint(
  method: string,
  routePath: string,
  body: JsonObject | null,
  expectedGeneration?: number,
): Promise<RequestFingerprint> {
  return {
    method,
    routePath,
    // State-changing routes accept an empty query parameter set only.
    queryCanonical: "",
    expectedGeneration: expectedGeneration === undefined ? null : String(expectedGeneration),
    bodyFingerprint: await sha256Hex(canonicalDeterministicJson(body)),
    privateInputsHmac: "none",
  };
}

async function readBody(
  request: Request,
  maximum: number,
  kind: "required" | "optional" | "none",
): Promise<JsonObject | null> {
  // Some HTTP runtimes withhold the stream on GET and HEAD even for a framed body.
  if (kind === "none" && Number(request.headers.get("Content-Length")) > 0) throw invalidRequest();
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  if (reader) {
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        length += next.value.byteLength;
        if (length > maximum) {
          await reader.cancel();
          throw about(413, "Content Too Large");
        }
        if (kind === "none" && length > 0) {
          await reader.cancel();
          throw invalidRequest();
        }
        if (next.value.byteLength) chunks.push(next.value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  if (length === 0) {
    if (kind === "required") throw invalidRequest();
    return kind === "optional" ? {} : null;
  }
  if (kind === "none") throw invalidRequest();
  const media = request.headers.get("Content-Type");
  if (!media || !/^application\/json(?:\s*;\s*charset\s*=\s*utf-8)?\s*$/iu.test(media))
    throw about(415, "Unsupported Media Type");
  const encoding = request.headers.get("Content-Encoding");
  if (encoding && encoding.toLowerCase() !== "identity") throw about(415, "Unsupported Media Type");
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
    throw invalidRequest();
  try {
    const value: JsonValue = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    );
    if (!isPlainObject(value)) throw invalidRequest();
    return value;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) throw invalidRequest();
    throw error;
  }
}

function cors(response: Response, origin: string | null, allowed: Set<string>): Response {
  response.headers.set(
    "Vary",
    response.headers.has("Vary") ? `${response.headers.get("Vary")}, Origin` : "Origin",
  );
  if (origin && allowed.has(origin)) {
    response.headers.set("Access-Control-Allow-Origin", origin);
    response.headers.set("Access-Control-Allow-Credentials", "true");
    response.headers.set("Access-Control-Expose-Headers", "Retry-After");
  }
  return response;
}

function head(response: Response): Response {
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export function createTakoformV1Routes(options: TakoformV1HttpOptions): TakoformV1Router {
  const base = parseBaseUrl(options.baseUrl, { allowLoopbackHttp: true });
  if (!base || options.core.getDiscovery().baseUrl !== options.baseUrl)
    throw new TypeError("Invalid Takoform v1 route baseUrl");
  const root = base.pathname === "/" ? "" : base.pathname;
  const discovery = options.core.getDiscovery();
  if (Boolean(options.settlement) !== Boolean(discovery.settlement))
    throw new TypeError("Settlement route configuration differs from discovery");
  const allowed = new Set([base.origin, ...(options.allowedOrigins ?? [])]);
  for (const origin of allowed) {
    if (new URL(origin).origin !== origin) throw new TypeError("Invalid allowed origin");
  }
  const strictOrigin = base.protocol === "http:" || discovery.authentication.schemes.length === 0;

  return {
    async fetch(request, wake, fetchOptions) {
      const headOnly = request.method === "HEAD";
      const raw = rawTarget(request.url);
      const origin = request.headers.get("Origin");
      try {
        const host = request.headers.get("Host") ?? new URL(request.url).host;
        const fetchSite = request.headers.get("Sec-Fetch-Site");
        if (strictOrigin && host !== base.host) throw invalidRequest();
        if (origin !== null && (origin.includes(",") || (strictOrigin && !allowed.has(origin))))
          throw new TakoformV1Error({ problemName: "forbidden" });
        if (
          fetchSite !== null &&
          (fetchSite.includes(",") ||
            (strictOrigin && fetchSite === "cross-site" && (!origin || !allowed.has(origin))))
        )
          throw new TakoformV1Error({ problemName: "forbidden" });
        const declared = request.headers.get("Content-Length");
        if (declared !== null) {
          if (!/^[0-9]+$/u.test(declared)) throw invalidRequest();
          if (Number(declared) > discovery.limits.maxRequestBytes)
            throw about(413, "Content Too Large");
        }
        if (!raw || new URL(raw.origin).origin !== base.origin) throw notFound();
        validatePath(raw.path);
        const path = raw.path;
        const mounted =
          path === "/.well-known/takoform" || path === root || path.startsWith(`${root}/`);
        if (!mounted) throw notFound();
        const routePath = path === "/.well-known/takoform" ? path : path.slice(root.length) || "/";
        if (routePath === "/.well-known/takoform" && path !== "/.well-known/takoform")
          throw notFound();
        const candidate = routes
          .map((route) => ({ route, match: route.pattern.exec(routePath) }))
          .find(({ match }) => match);
        if (!candidate) throw notFound();
        const { route, match } = candidate;
        if (
          (route.feature === "login" && !discovery.login) ||
          (route.name === "loginFederated" && !options.federatedLogin) ||
          (route.feature === "settlement" && !options.settlement)
        )
          throw notFound();
        if (
          request.method === "OPTIONS" &&
          origin &&
          request.headers.get("Access-Control-Request-Method")
        ) {
          if (!allowed.has(origin)) throw new TakoformV1Error({ problemName: "forbidden" });
          const allowHeaders = [
            "Authorization",
            "Content-Type",
            "Idempotency-Key",
            "Expected-Generation",
            ...(options.settlement ? ["Payment-Credential"] : []),
            ...(options.accountSessionAuth ? ["Takoform-Organization"] : []),
          ].join(", ");
          const headers = new Headers({
            "Cache-Control": "no-store",
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Credentials": "true",
            "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, DELETE, OPTIONS",
            "Access-Control-Allow-Headers": allowHeaders,
            "Access-Control-Expose-Headers": "Retry-After",
            Vary: "Origin",
          });
          return new Response(null, { status: 204, headers });
        }
        const method = headOnly ? "GET" : request.method;
        const publicRead =
          route.auth === "public" ||
          (route.auth === "catalog" && discovery.publicForms) ||
          (route.auth === "offerings" && discovery.settlement?.publicOfferings);
        let principal: PrincipalInfo | null = null;
        if (!publicRead) {
          principal = await options.auth.authenticate(request);
          if (!principal) throw new TakoformV1Error({ problemName: "unauthenticated" });
        }
        if (!route.methods.includes(method))
          throw about(
            405,
            "Method Not Allowed",
            route.methods.flatMap((item) => (item === "GET" ? ["GET", "HEAD"] : [item])).join(", "),
          );
        const allowedQuery = method === "GET" ? (route.query ?? []) : [];
        const query = queryObject(raw.query, allowedQuery);
        if (!options.settlement && query.allowanceId !== undefined) throw invalidRequest();
        const params = (match?.slice(1) ?? []).map((param) => decoded(param));
        for (const param of params) {
          if (!isIdentifier(param)) throw route.name === "offering" ? notFound() : invalidRequest();
        }
        const kind =
          method === "GET" ||
          route.name === "session" ||
          route.name === "allowanceClose" ||
          method === "DELETE"
            ? "none"
            : (route.body ?? "none");
        const body = await readBody(request, discovery.limits.maxRequestBytes, kind);
        const p = principal as PrincipalInfo;
        let response: Response;
        switch (route.name) {
          case "discovery":
            response = json(discovery, 200, true);
            break;
          case "me":
            response = json(options.core.getMe(p));
            break;
          case "forms":
            response = json(
              await options.core.listForms({
                ...pageQuery(query),
                ...(!discovery.publicForms && { principal: p }),
              }),
              200,
              discovery.publicForms,
            );
            break;
          case "resources":
            if (method === "GET") {
              response = json(await options.core.listResources(p, pageQuery(query)));
            } else {
              const result = await options.core.createResource(p, body, {
                idempotencyKey: idempotency(request),
              });
              response = json(
                result.operation,
                result.status,
                false,
                result.status === 202 ? 1 : undefined,
              );
              if (result.status === 202) await wake?.();
            }
            break;
          case "resource":
            if (method === "GET")
              response = json(await options.core.getResource(p, routeId(params, 0), query));
            else if (method === "PUT") {
              const result = await options.core.updateResource(p, routeId(params, 0), body, {
                idempotencyKey: idempotency(request),
                expectedGeneration: request.headers.get("Expected-Generation") ?? "",
              });
              response =
                result.status === 204
                  ? empty()
                  : json(
                      result.operation,
                      result.status,
                      false,
                      result.status === 202 ? 1 : undefined,
                    );
              if (result.status === 202) await wake?.();
            } else {
              const result = await options.core.deleteResource(p, routeId(params, 0), {
                idempotencyKey: idempotency(request),
                expectedGeneration: request.headers.get("Expected-Generation") ?? "",
              });
              response = json(
                result.operation,
                result.status,
                false,
                result.status === 202 ? 1 : undefined,
              );
              if (result.status === 202) await wake?.();
            }
            break;
          case "operations":
            response = json(await options.core.listOperations(p, pageQuery(query)));
            break;
          case "operation": {
            const operation = await options.core.getOperation(p, routeId(params, 0));
            response = json(operation);
            if (!headOnly && operation.status === "pending") {
              try {
                fetchOptions?.onPendingOperationPoll?.();
              } catch {
                // Never fail a committed operation read on wake signaling.
              }
            }
            break;
          }
          case "login": {
            const result = await options.core.startLogin(body ?? {});
            response = json(result, 202, false, result.pollIntervalSeconds);
            break;
          }
          case "loginFederated": {
            if (!options.federatedLogin) throw notFound();
            if (request.headers.get("Authorization") !== null) {
              throw invalidRequest({
                detail:
                  "Pass the federated assertion in the JSON request body, not the Authorization header.",
              });
            }
            if (!body) throw invalidRequest();
            response = json(await options.federatedLogin(request, body));
            break;
          }
          case "loginPoll": {
            const result = await options.core.pollLogin(routeId(params, 0), body);
            response = json(
              result,
              result.status === "pending" ? 202 : 200,
              false,
              result.status === "pending" ? 2 : undefined,
            );
            break;
          }
          case "sessions":
            response = json(await options.core.listLoginSessions(p, pageQuery(query)));
            break;
          case "session":
            response = json(await options.core.revokeLoginSession(p, routeId(params, 0)));
            break;
          case "offerings":
            response = json(
              await requireSettlement(options.settlement).listOfferings({
                ...pageQuery(query),
                ...(!discovery.settlement?.publicOfferings && { principal: p }),
              }),
              200,
              !!discovery.settlement?.publicOfferings,
            );
            break;
          case "offering":
            response = json(
              requireSettlement(options.settlement).getOfferingRevision(
                routeId(params, 0),
                routeId(params, 1),
                principal ?? undefined,
              ),
              200,
              !!discovery.settlement?.publicOfferings,
            );
            break;
          case "billingSummary":
            response = json(await requireSettlement(options.settlement).getBillingSummary(p));
            break;
          case "allowances":
            if (method === "GET") {
              response = json(
                await requireSettlement(options.settlement).listAllowances(p, pageQuery(query)),
              );
            } else {
              const key = idempotency(request);
              const result = await requireSettlement(options.settlement).openAllowance(p, body, {
                idempotencyKey: key,
                requestFingerprint: await fingerprint("POST", "/allowances", body),
              });
              response = json(
                result.allowance,
                result.status,
                false,
                result.status === 202 ? 1 : undefined,
              );
            }
            break;
          case "allowance":
            response = json(
              await requireSettlement(options.settlement).getAllowance(p, routeId(params, 0)),
            );
            break;
          case "allowanceFund": {
            const key = idempotency(request);
            const result = await requireSettlement(options.settlement).fundAllowance(
              p,
              routeId(params, 0),
              body,
              {
                idempotencyKey: key,
                requestFingerprint: await fingerprint(
                  "POST",
                  `/allowances/${params[0]}/fund`,
                  body,
                ),
              },
            );
            response = json(
              result.allowance,
              result.status,
              false,
              result.status === 202 ? 1 : undefined,
            );
            break;
          }
          case "allowanceClose": {
            const key = idempotency(request);
            const result = await requireSettlement(options.settlement).closeAllowance(
              p,
              routeId(params, 0),
              {
                idempotencyKey: key,
                requestFingerprint: await fingerprint(
                  "POST",
                  `/allowances/${params[0]}/close`,
                  null,
                ),
              },
            );
            response = json(
              result.allowance,
              result.status,
              false,
              result.status === 202 ? 1 : undefined,
            );
            break;
          }
          case "allowanceUsage":
            response = json(
              await requireSettlement(options.settlement).listAllowanceUsage(
                p,
                routeId(params, 0),
                pageQuery(query),
              ),
            );
            break;
          case "resourceBilling": {
            const key = idempotency(request),
              expected = generation(request);
            const result = await requireSettlement(options.settlement).changeResourceBilling(
              p,
              routeId(params, 0),
              body,
              {
                idempotencyKey: key,
                expectedGeneration: expected,
                requestFingerprint: await fingerprint(
                  method,
                  `/resources/${params[0]}/billing`,
                  body,
                  expected,
                ),
              },
            );
            response = json(result.resource, result.status);
            break;
          }
          default:
            throw notFound();
        }
        return cors(headOnly ? head(response) : response, origin, allowed);
      } catch (error) {
        let known: TakoformV1Error;
        if (error instanceof TakoformV1Error) {
          known = error;
        } else if (isTransientSqlUnavailable(error)) {
          known = temporarilyUnavailable();
        } else {
          const requestId = crypto.randomUUID();
          const errorName = error instanceof Error ? error.name : typeof error;
          const errorCode =
            error &&
            typeof error === "object" &&
            "code" in error &&
            typeof (error as { code?: unknown }).code === "string"
              ? (error as { code: string }).code
              : undefined;
          const safePath = (() => {
            try {
              return new URL(request.url).pathname;
            } catch {
              return "<invalid-url>";
            }
          })();
          console.error(
            JSON.stringify({
              event: "takoserver.v1.internal_error",
              requestId,
              method: request.method,
              path: safePath,
              errorName,
              ...(errorCode ? { errorCode } : {}),
            }),
          );
          known = new TakoformV1Error({
            problemName: "about:blank",
            status: 500,
            title: "Internal Server Error",
            requestId,
          });
        }
        const response = problemResponse(known, { headOnly });
        if (known.status === 503 && !response.headers.has("Retry-After"))
          response.headers.set("Retry-After", "1");
        return cors(response, origin, allowed);
      }
    },
  };
}
