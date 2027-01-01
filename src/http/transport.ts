import type { Principal } from "../core/access.ts";
import { invalid, Problem } from "../core/problem.ts";

export type Context = {
  principal: Principal | null;
  params: Record<string, string>;
  query: Record<string, string>;
  body: Record<string, unknown>;
  key: string;
  generation: number;
};

export type Route = {
  method: string;
  path: string;
  public?: boolean;
  body?: string[];
  query?: string[];
  idempotent?: boolean;
  generation?: boolean;
  handle: (ctx: Context) => Promise<{
    status: number;
    body?: unknown;
    rawBody?: BodyInit | Uint8Array | ReadableStream<Uint8Array> | null;
    headers?: Record<string, string>;
  }>;
};

const CORE_PROBLEMS = new Set([
  "invalid-request",
  "unauthenticated",
  "forbidden",
  "not-found",
  "conflict",
  "name-conflict",
  "resource-busy",
  "dependency-conflict",
  "generation-mismatch",
  "invalid-spec",
  "reference-not-found",
  "idempotency-conflict",
  "rate-limited",
  "temporarily-unavailable",
  "payment-required",
  "payment-failed",
  "offering-changed",
  "allowance-exhausted",
  "allowance-state-conflict",
]);

/** Problems of this Host that the Core registry does not define. Problem types
 * are an open set, and clients treat an unknown one by its HTTP status. */
const HOST_PROBLEMS = new Map([
  ["resource-limit-reached", "https://takoserver.com/problems/resource-limit-reached"],
  ["billing-limit", "https://takoserver.com/problems/billing-limit"],
  ["organization-suspended", "https://takoserver.com/problems/organization-suspended"],
  ["queue-backlog-limit", "https://takoserver.com/problems/queue-backlog-limit"],
  ["storage-busy", "https://takoserver.com/problems/storage-busy"],
  ["storage-capacity-exceeded", "https://takoserver.com/problems/storage-capacity-exceeded"],
]);

function addVary(headers: Headers, ...fields: string[]): void {
  const vary = new Set(
    (headers.get("Vary") ?? "")
      .split(",")
      .map((field) => field.trim())
      .filter(Boolean),
  );
  for (const field of fields) vary.add(field);
  headers.set("Vary", [...vary].join(", "));
}

function problemTitle(status: number, code: string): string {
  if (status === 400) return "Invalid request";
  if (code === "payment-required") return "Payment required";
  if (code === "payment-failed") return "Payment failed";
  if (status === 401) return "Authentication required";
  if (status === 403) return "Action not permitted";
  if (status === 404) return "Not found";
  if (code === "name-conflict") return "Name in use";
  if (code === "resource-busy") return "Operation in progress";
  if (code === "dependency-conflict") return "Dependency prevents action";
  if (code === "idempotency-conflict") return "Idempotency conflict";
  if (code === "generation-mismatch") return "Generation changed";
  if (code === "resource-limit-reached") return "Resource limit reached";
  if (code === "billing-limit") return "Usage limit reached";
  if (code === "organization-suspended") return "Account stopped";
  if (code === "queue-backlog-limit") return "Queue full";
  if (code === "storage-busy") return "Storage busy";
  if (code === "storage-capacity-exceeded") return "Storage full";
  if (code === "offering-changed") return "Offering revision changed";
  if (code === "allowance-exhausted") return "Allowance exhausted";
  if (code === "allowance-state-conflict") return "Allowance status does not permit this";
  if (status === 405) return "Method not allowed";
  if (status === 413) return "Content too large";
  if (status === 415) return "Unsupported media type";
  if (status === 422)
    return code === "reference-not-found" ? "Referenced item not found" : "Invalid content";
  if (status === 429) return "Rate limited";
  if (status === 503) return "Temporarily unavailable";
  return status >= 500 ? "Internal server error" : "Request failed";
}

function responseHeaders(
  route: Route | undefined,
  origin: string | null,
  allowedOrigins: Set<string>,
  extra?: Record<string, string>,
): Headers {
  const headers = new Headers(extra);
  const cacheable = Boolean(route?.public && !route.path.startsWith("/login"));
  if (!cacheable) headers.set("Cache-Control", "no-store");
  else addVary(headers, "Origin");
  if (origin && allowedOrigins.has(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Expose-Headers", "Retry-After");
    addVary(headers, "Origin");
  }
  return headers;
}

function jsonResponse(status: number, value: unknown, headers: Headers, head: boolean): Response {
  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(head ? null : JSON.stringify(value), { status, headers });
}

function errorResponse(
  error: unknown,
  route: Route | undefined,
  origin: string | null,
  allowedOrigins: Set<string>,
  head: boolean,
): Response {
  const headers = responseHeaders(route, origin, allowedOrigins);
  headers.set("Cache-Control", "no-store");
  headers.set("Content-Type", "application/problem+json");
  let status = 500;
  let code = "internal-error";
  let operationId: string | undefined;
  if (error instanceof Problem) {
    status = error.status;
    code = error.code;
    operationId = error.operationId;
  }
  const hostType = HOST_PROBLEMS.get(code);
  const type = CORE_PROBLEMS.has(code)
    ? `https://takoform.com/v1/problems/${code}`
    : (hostType ?? "about:blank");
  const body: Record<string, unknown> = { type, title: problemTitle(status, code), status };
  if (operationId) body.operationId = operationId;
  if (hostType && error instanceof Problem && error.publicDetail) body.detail = error.publicDetail;
  if (status === 402 && code === "payment-failed")
    body.detail =
      error instanceof Problem && error.publicDetail
        ? error.publicDetail
        : "Funding could not be confirmed. Check your payment method and try again.";
  if (status === 401) headers.set("WWW-Authenticate", "Bearer");
  if (status === 429) headers.set("Retry-After", "1");
  return new Response(head ? null : JSON.stringify(body), { status, headers });
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function extractRawPath(rawUrl: string): string {
  if (hasControlChar(rawUrl)) return invalid();
  const match = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#\\]*([^?#\\]*)/.exec(rawUrl);
  if (!match || (match[0].length < rawUrl.length && rawUrl[match[0].length] === "\\"))
    return invalid();
  return match[1] || "/";
}

export function decodePath(path: string): string[] {
  if (path.includes("//")) return invalid();
  const raw = path.split("/").slice(1);
  const decoded: string[] = [];
  for (const segment of raw) {
    if (segment === "." || segment === "..") return invalid();
    const lower = segment.toLowerCase();
    if (
      lower === "%2e" ||
      lower === "%2e%2e" ||
      lower === ".%2e" ||
      lower === "%2e." ||
      lower.includes("%2f")
    )
      return invalid();
    let value: string;
    try {
      value = decodeURIComponent(segment);
    } catch {
      return invalid();
    }
    if (value === "." || value === ".." || value.includes("/")) return invalid();
    decoded.push(value);
  }
  return decoded;
}

export function validatedRawPath(rawUrl: string): string | null {
  try {
    const rawPath = extractRawPath(rawUrl);
    decodePath(rawPath);
    return rawPath;
  } catch {
    return null;
  }
}

function templateMatches(actual: string[], template: string[]): Record<string, string> | undefined {
  if (actual.length !== template.length) return undefined;
  const params: Record<string, string> = {};
  for (let index = 0; index < template.length; index += 1) {
    const part = template[index];
    const value = actual[index];
    if (part === undefined || value === undefined) return undefined;
    if (part.startsWith(":") && part.length > 1) params[part.slice(1)] = value;
    else if (part !== value) return undefined;
  }
  return params;
}

function relativePath(pathname: string, basePath: string): string | undefined {
  if (pathname === "/.well-known/takoform") return pathname;
  if (pathname !== basePath && !pathname.startsWith(`${basePath}/`)) return undefined;
  return pathname.slice(basePath.length) || "/";
}

function routeMatches(
  routes: Route[],
  pathname: string,
  basePath: string,
): Array<{ route: Route; params: Record<string, string> }> {
  const relative = relativePath(pathname, basePath);
  if (relative === undefined) return [];
  const actual = decodePath(relative);
  const found: Array<{ route: Route; params: Record<string, string> }> = [];
  for (const route of routes) {
    if (!route.path.startsWith("/") || route.path.includes("?")) continue;
    const params = templateMatches(actual, decodePath(route.path));
    if (params) found.push({ route, params });
  }
  return found;
}

function validateQuery(url: URL, allowed: string[] | undefined): Record<string, string> {
  const rawQuery = url.search.slice(1);
  if (rawQuery) {
    for (const component of rawQuery.split("&")) {
      try {
        decodeURIComponent(component.replace(/\+/g, " "));
      } catch {
        return invalid();
      }
    }
  }
  const result: Record<string, string> = {};
  const allow = new Set(allowed ?? []);
  for (const [key, value] of url.searchParams) {
    if (Object.hasOwn(result, key) || !allow.has(key)) return invalid();
    result[key] = value;
  }
  return result;
}

function declaredLength(request: Request, maxBytes: number): void {
  const value = request.headers.get("Content-Length");
  if (value === null) return;
  if (!/^(?:0|[1-9][0-9]*)$/.test(value)) invalid();
  if (Number(value) > maxBytes) throw new Problem(413, "content-too-large");
}

async function readBody(request: Request, maxBytes: number): Promise<Uint8Array> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Problem(413, "content-too-large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function bodyPresent(request: Request, bytes: Uint8Array): boolean {
  const declared = request.headers.get("Content-Length");
  return bytes.byteLength > 0 || (declared !== null && declared !== "0");
}

function contentIsJson(request: Request): boolean {
  const type = request.headers.get("Content-Type");
  if (!type) return false;
  const parts = type.split(";").map((part) => part.trim());
  if (parts[0]?.toLowerCase() !== "application/json") return false;
  for (const parameter of parts.slice(1)) {
    if (!/^charset\s*=\s*(?:utf-8|"utf-8")$/i.test(parameter)) return false;
  }
  const encoding = request.headers.get("Content-Encoding");
  return encoding === null || encoding.toLowerCase() === "identity";
}

function headerValues(request: Request, route: Route): { key: string; generation: number } {
  let key = "";
  if (route.idempotent) {
    key = request.headers.get("Idempotency-Key") ?? "";
    if (!/^[A-Za-z0-9._:-]{16,128}$/.test(key)) return invalid();
  }
  let generation = 0;
  if (route.generation) {
    const value = request.headers.get("Expected-Generation");
    if (!value || !/^[1-9][0-9]{0,14}$/.test(value)) return invalid();
    generation = Number(value);
    if (!Number.isSafeInteger(generation) || generation > 999999999999999) return invalid();
  }
  return { key, generation };
}

function parseBody(bytes: Uint8Array): Record<string, unknown> {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) invalid();
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    return invalid();
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}

function validateOrigin(request: Request, base: URL, origins: Set<string>): string | null {
  const host = request.headers.get("Host");
  if (host && host.toLowerCase() !== base.host.toLowerCase()) return invalid();
  const origin = request.headers.get("Origin");
  if (origin && (origin.includes(",") || !origins.has(origin))) throw new Problem(403, "forbidden");
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  if (fetchSite?.includes(",")) throw new Problem(403, "forbidden");
  if (fetchSite?.toLowerCase() === "cross-site" && (!origin || !origins.has(origin)))
    throw new Problem(403, "forbidden");
  return origin;
}

function buildAllowedHeaders(
  settlementEnabled?: boolean,
  extraAllowedHeaders?: readonly string[],
): { set: Set<string>; header: string } {
  const names: string[] = [];
  const set = new Set<string>();
  const add = (name: string) => {
    const trimmed = name.trim();
    const lower = trimmed.toLowerCase();
    if (!lower || set.has(lower)) return;
    set.add(lower);
    names.push(trimmed);
  };
  for (const name of ["Authorization", "Content-Type", "Idempotency-Key", "Expected-Generation"]) {
    add(name);
  }
  if (settlementEnabled) add("Payment-Credential");
  for (const name of extraAllowedHeaders ?? []) add(name);
  return { set, header: names.join(", ") };
}

function preflight(
  request: Request,
  origin: string | null,
  origins: Set<string>,
  allowedHeaders: { set: Set<string>; header: string },
): Response | undefined {
  const rawRequestedMethod = request.headers.get("Access-Control-Request-Method");
  if (
    request.method.toUpperCase() !== "OPTIONS" ||
    !origin ||
    rawRequestedMethod === null ||
    !rawRequestedMethod.trim()
  )
    return undefined;
  if (!origins.has(origin)) throw new Problem(403, "forbidden");
  const requestedMethod = rawRequestedMethod.trim().toUpperCase();
  if (!["GET", "POST", "PUT", "DELETE", "OPTIONS"].includes(requestedMethod)) return invalid();
  const requestedHeaders =
    request.headers
      .get("Access-Control-Request-Headers")
      ?.split(",")
      .map((header) => header.trim().toLowerCase())
      .filter(Boolean) ?? [];
  if (requestedHeaders.some((header) => !allowedHeaders.set.has(header))) return invalid();
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": allowedHeaders.header,
      "Access-Control-Expose-Headers": "Retry-After",
      "Access-Control-Max-Age": "600",
      Vary: "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
    },
  });
}

export function transport(options: {
  baseUrl: string;
  maxRequestBytes: number;
  origins: string[];
  authenticate: (request: Request) => Promise<Principal>;
  routes: Route[];
  settlementEnabled?: boolean;
  extraAllowedHeaders?: readonly string[];
}): (request: Request) => Promise<Response> {
  const base = new URL(options.baseUrl);
  const root = options.baseUrl;
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname);
  if (
    root.endsWith("/") ||
    root.includes("?") ||
    root.includes("#") ||
    base.username ||
    base.password ||
    (base.protocol !== "https:" && !(loopback && base.protocol === "http:")) ||
    base.origin + (base.pathname === "/" ? "" : base.pathname) !== root
  )
    throw new Error("Invalid Host base URL");
  const basePath = base.pathname.replace(/\/$/, "");
  const origins = new Set([...options.origins, base.origin]);
  const allowedHeaders = buildAllowedHeaders(
    options.settlementEnabled,
    options.extraAllowedHeaders,
  );
  return async (request: Request): Promise<Response> => {
    let route: Route | undefined;
    let origin: string | null = null;
    const method = request.method.toUpperCase();
    const head = method === "HEAD";
    try {
      const rawPath = extractRawPath(request.url);
      let url: URL;
      try {
        url = new URL(request.url);
      } catch {
        throw new Problem(400, "invalid-request");
      }
      if (url.origin !== base.origin) throw new Problem(400, "invalid-request");
      origin = validateOrigin(request, base, origins);
      declaredLength(request, options.maxRequestBytes);
      decodePath(rawPath);
      const cors = preflight(request, origin, origins, allowedHeaders);
      if (cors) return cors;

      const candidates = routeMatches(options.routes, rawPath, basePath);
      const matched = candidates.find(
        ({ route: candidate }) =>
          candidate.method.toUpperCase() === method ||
          (head && candidate.method.toUpperCase() === "GET"),
      );
      if (!matched) {
        route = candidates[0]?.route;
        if (route) {
          const allow = candidates.map(({ route: candidate }) => candidate.method.toUpperCase());
          if (allow.includes("GET")) allow.push("HEAD");
          allow.push("OPTIONS");
          const response = errorResponse(
            new Problem(405, "method-not-allowed"),
            route,
            origin,
            origins,
            head,
          );
          response.headers.set("Allow", [...new Set(allow)].join(", "));
          return response;
        }
        throw new Problem(404, "not-found");
      }
      route = matched.route;
      const principal = route.public ? null : await options.authenticate(request);
      const query = validateQuery(url, route.query);
      const bytes = await readBody(request, options.maxRequestBytes);
      const present = bodyPresent(request, bytes);
      let body: Record<string, unknown> = {};
      if (!route.body) {
        if (present) throw new Problem(400, "invalid-request");
      } else {
        // Direct login accepts an omitted object; when supplied it uses the normal JSON envelope.
        const optionalLoginBody = route.path === "/login";
        if (!present && !optionalLoginBody) throw new Problem(400, "invalid-request");
        if (present) {
          if (!contentIsJson(request)) throw new Problem(415, "unsupported-media-type");
          body = parseBody(bytes);
          const allowed = new Set(route.body);
          if (Object.keys(body).some((key) => !allowed.has(key)))
            throw new Problem(400, "invalid-request");
        }
      }
      const headers = headerValues(request, route);
      const result = await route.handle({
        principal,
        params: matched.params,
        query,
        body,
        ...headers,
      });
      const resultHeaders = { ...result.headers };
      if (
        (result.status === 202 || result.status === 429) &&
        !Object.keys(resultHeaders).some((key) => key.toLowerCase() === "retry-after")
      ) {
        resultHeaders["Retry-After"] = "1";
      }
      const responseHeadersForRoute = responseHeaders(route, origin, origins, resultHeaders);
      if (head && result.rawBody instanceof ReadableStream)
        await result.rawBody.cancel().catch(() => undefined);
      if (result.rawBody !== undefined)
        return new Response(head ? null : (result.rawBody as BodyInit | null), {
          status: result.status,
          headers: responseHeadersForRoute,
        });
      if (result.status === 204 || result.body === undefined)
        return new Response(null, { status: result.status, headers: responseHeadersForRoute });
      return jsonResponse(result.status, result.body, responseHeadersForRoute, head);
    } catch (error) {
      return errorResponse(error, route, origin, origins, head);
    }
  };
}
