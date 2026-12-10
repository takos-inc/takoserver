import type { ControlRoutes } from "./control.ts";
import type { DataAiRoutes } from "./data-ai.ts";
import { landingHtml, orgWalletPaymentMethodHtml, privacyHtml, termsHtml } from "./landing.ts";
import { createOpenApiDocument } from "./openapi.ts";
import type { Sql } from "./ports.ts";
import type { RateLimitDecision, RequestRateLimiter } from "./rate-limit.ts";
import type { RequestLifetime } from "./request-lifetime.ts";

/**
 * The public entry serves discovery, the direct control plane, and the configured
 * Takoform Hosts. The v1 Host owns its origin checks and preflight responses.
 *
 * A self-hosted deployment's KV and SQL data planes are deliberately not here.
 * They authenticate a bearer token minted per Worker Version and are meant to
 * be reachable only from a workerd service on the same machine, so they are
 * served on their own loopback listener. A route here would make that token an
 * internet-facing credential for arbitrary SQL on this Host.
 */

export interface CreateRouterOptions {
  /** Dedicated qualified HTTPS hostname dispatch, ahead of every Host path and CORS rule. */
  readonly containerEndpointIngress?: (request: Request) => Promise<Response | null>;
  /** Optional database port for lightweight `/readyz` readiness probes. */
  readonly sql?: Sql;
  /** Optional edge/per-isolate rate limiter for auth, login, org/key, and v1 write routes. */
  readonly rateLimiter?: RequestRateLimiter;
  readonly control: ControlRoutes;
  /** The request-local RP owns only its existing /auth/oidc paths. */
  readonly sharedAuth?: { fetch(request: Request): Promise<Response | null> };
  /** Zero-JS same-origin SSR account, sign-in, session, key, and billing surface. */
  readonly accountSsr?: { fetchOrNull(request: Request): Promise<Response | null> };
  readonly dataAi?: DataAiRoutes;
  readonly aiAvailable?: boolean;
  readonly takoformV1Host?: {
    readonly basePath: string;
    readonly forms?: readonly string[];
    fetchOrNull(request: Request, wake?: () => void): Promise<Response | null>;
  };
  readonly takoformV2Host: {
    fetch(request: Request, wake?: () => void): Promise<Response | null>;
  };
  readonly publicOrigin: string;
  /**
   * Where this deployment's console is served, if it has one.
   *
   * Absent is a real answer. A deployment with no console is a complete
   * product — the API, the CLI and the Takoform provider are the whole of it
   * for anyone integrating — and pointing discovery at a page that is not a
   * console is worse than admitting there is none.
   */
  readonly consoleOrigin?: string;
}

export type Router = (request: Request, lifetime?: RequestLifetime) => Promise<Response>;

export function createRouter(options: CreateRouterOptions): Router {
  const origin = httpsOrigin(options.publicOrigin);
  const consoleOrigin = options.consoleOrigin;
  const route = dispatch(options, origin);

  return async (request, lifetime) => {
    const endpoint = await options.containerEndpointIngress?.(request);
    if (endpoint) return endpoint;
    if (request.method === "GET" || request.method === "HEAD") {
      try {
        if (new URL(request.url).pathname === "/favicon.ico") {
          return new Response(null, {
            status: 204,
            headers: { "Cache-Control": "public, max-age=86400" },
          });
        }
      } catch {
        // Malformed request URLs fall through to normal error handling.
      }
    }
    if (options.rateLimiter) {
      let parsedUrl: URL | null = null;
      try {
        parsedUrl = new URL(request.url);
      } catch {
        parsedUrl = null;
      }
      if (parsedUrl) {
        const decision = await options.rateLimiter.check(request, parsedUrl);
        if (decision && !decision.allowed) {
          return withSecurityHeaders(rateLimitedResponse(decision, parsedUrl.pathname));
        }
      }
    }
    // The RP owns its host-cookie CORS and preflight. General bearer-API CORS
    // must neither bypass that admission nor rewrite its credentialed reply.
    const sharedAuth = await options.sharedAuth?.fetch(request);
    if (sharedAuth) return sharedAuth;
    if (options.takoformV1Host) {
      const response = await options.takoformV1Host.fetchOrNull(request, lifetime?.wakeTakoformV1);
      if (response) return withSecurityHeaders(response);
    }
    if (options.accountSsr) {
      const response = await options.accountSsr.fetchOrNull(request);
      if (response) return withSecurityHeaders(response);
    }
    // A browser asking whether it may make the real call. Answering it is the
    // whole of preflight; nothing is routed and nothing is authenticated.
    if (request.method === "OPTIONS" && request.headers.get("origin")) {
      return withSecurityHeaders(
        new Response(null, {
          status: 204,
          headers: crossOrigin(request, consoleOrigin),
        }),
      );
    }
    const response = await route(request, lifetime);
    if (!request.headers.get("origin")) return withSecurityHeaders(response);
    const answered = new Response(response.body, response);
    for (const [name, value] of Object.entries(crossOrigin(request, consoleOrigin))) {
      answered.headers.set(name, value);
    }
    return withSecurityHeaders(answered);
  };
}

/**
 * Cross-origin access.
 *
 * The console runs on its own hostname, and so does anybody else's tool, so an
 * API that refuses other origins is an API only servers can call. Any origin may
 * ask here, because authority is a bearer token a browser never attaches by
 * itself: a hostile page can issue the request and will not have the token to
 * put in it.
 *
 * Credentials are never allowed, and that is what keeps the sentence above
 * true. Permit them and a cookie would ride along unasked, which is exactly the
 * request a hostile page can make.
 */
function crossOrigin(request: Request, consoleOrigin: string | undefined): Record<string, string> {
  const asked = request.headers.get("access-control-request-headers");
  const requestOrigin = request.headers.get("origin");
  const consoleRequest = consoleOrigin !== undefined && requestOrigin === consoleOrigin;
  return {
    "access-control-allow-origin": consoleRequest ? consoleOrigin : "*",
    "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    // Reflected rather than listed: the Takoform lanes are a frozen contract
    // carrying headers of their own, and a list here would quietly become the
    // shorter of the two.
    "access-control-allow-headers":
      asked && asked.length <= 1_024 ? asked : "authorization, content-type",
    // ETag is a fence a caller must present back, so it is useless unless a
    // browser can read it.
    "access-control-expose-headers": "etag, location, retry-after",
    "access-control-max-age": "600",
    ...(consoleRequest ? { "access-control-allow-credentials": "true" } : {}),
    vary: "origin, access-control-request-headers",
  };
}

function dispatch(options: CreateRouterOptions, origin: string): Router {
  const console = options.consoleOrigin === undefined ? null : httpsOrigin(options.consoleOrigin);
  return async (request, lifetime) => {
    const url = new URL(request.url);

    if (options.dataAi) {
      const served = await options.dataAi(request, url);
      if (served) return served;
    }

    const handled = await options.takoformV2Host.fetch(request, lifetime?.wakeTakoformV2);
    if (handled) return handled;

    if (request.method === "GET" && url.pathname === "/") {
      return new Response(
        landingPage(
          console,
          origin,
          options.takoformV1Host?.basePath,
          options.takoformV1Host?.forms,
        ),
        {
          headers: { "content-type": "text/html; charset=utf-8" },
        },
      );
    }
    if (request.method === "GET" || request.method === "HEAD") {
      if (url.pathname === "/healthz") {
        return new Response(
          request.method === "HEAD" ? null : JSON.stringify({ ok: true, status: "ok" }),
          {
            status: 200,
            headers: {
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
            },
          },
        );
      }
      if (url.pathname === "/readyz") {
        try {
          if (options.sql) {
            await options.sql.query("SELECT 1 AS ok");
          }
          return new Response(
            request.method === "HEAD" ? null : JSON.stringify({ ok: true, status: "ready" }),
            {
              status: 200,
              headers: {
                "content-type": "application/json; charset=utf-8",
                "cache-control": "no-store",
              },
            },
          );
        } catch {
          return new Response(
            request.method === "HEAD" ? null : JSON.stringify({ ok: false, status: "unavailable" }),
            {
              status: 503,
              headers: {
                "content-type": "application/json; charset=utf-8",
                "cache-control": "no-store",
                "retry-after": "1",
              },
            },
          );
        }
      }
      if (url.pathname === "/terms" || url.pathname === "/terms/") {
        return staticDocumentResponse(
          request.method,
          termsHtml({
            apiOrigin: null,
            hostOrigin: origin,
            siteAssets: false,
            ...(options.takoformV1Host?.basePath !== undefined && {
              v1BasePath: options.takoformV1Host.basePath,
            }),
          }),
        );
      }
      if (url.pathname === "/privacy" || url.pathname === "/privacy/") {
        return staticDocumentResponse(
          request.method,
          privacyHtml({
            apiOrigin: null,
            hostOrigin: origin,
            siteAssets: false,
            ...(options.takoformV1Host?.basePath !== undefined && {
              v1BasePath: options.takoformV1Host.basePath,
            }),
          }),
        );
      }
      if (
        url.pathname === "/payment-methods/org-wallet/1.0.0" ||
        url.pathname === "/payment-methods/org-wallet/1.0.0/"
      ) {
        return staticDocumentResponse(
          request.method,
          orgWalletPaymentMethodHtml({
            apiOrigin: null,
            hostOrigin: origin,
            siteAssets: false,
            ...(options.takoformV1Host?.basePath !== undefined && {
              v1BasePath: options.takoformV1Host.basePath,
            }),
          }),
        );
      }
    }
    if (request.method === "GET" && url.pathname === "/openapi.json") {
      return Response.json(createOpenApiDocument(origin));
    }
    if (request.method === "GET" && url.pathname === "/.well-known/takoserver") {
      return Response.json({
        product: "takoserver",
        apiVersion: "v1",
        endpoints: {
          api: origin,
          ...(console ? { console } : {}),
          ...(options.accountSsr ? { account: `${origin}/account` } : {}),
          openapi: `${origin}/openapi.json`,
          takoform: `${origin}/apis/forms.takoform.com/v2`,
          ...(options.takoformV1Host && {
            takoformV1: `${origin}${options.takoformV1Host.basePath}`,
            takoformDiscovery: `${origin}/.well-known/takoform`,
          }),
          ...(options.aiAvailable ? { ai: `${origin}/v1/ai` } : {}),
        },
      });
    }
    const control = await options.control(request, url);
    if (control) return control;

    return notFound();
  };
}

function notFound(): Response {
  return Response.json({ error: { code: "not_found", message: "not found" } }, { status: 404 });
}

function rateLimitedResponse(decision: RateLimitDecision, pathname: string): Response {
  const retryAfter = String(decision.retryAfterSeconds);
  if (decision.bucket === "login" || decision.bucket === "v1_write") {
    return new Response(
      JSON.stringify({
        type: "https://takoform.com/v1/problems/rate-limited",
        title: "Too many requests",
        status: 429,
        detail: "Rate limit exceeded. Retry after the indicated delay.",
      }),
      {
        status: 429,
        headers: {
          "content-type": "application/problem+json; charset=utf-8",
          "retry-after": retryAfter,
          "cache-control": "no-store",
        },
      },
    );
  }
  if (pathname.startsWith("/auth/")) {
    return new Response(
      '<!doctype html><meta charset="utf-8"><title>Too many requests</title><p>Too many requests. Please try again shortly.</p>',
      {
        status: 429,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "retry-after": retryAfter,
          "cache-control": "no-store",
        },
      },
    );
  }
  return Response.json(
    { error: { code: "rate_limited", message: "Too many requests" } },
    {
      status: 429,
      headers: {
        "retry-after": retryAfter,
        "cache-control": "no-store",
      },
    },
  );
}

/**
 * The advertised origin must be a bare HTTPS origin. Loopback is allowed so a
 * self-hosted server can be developed against without inventing a certificate.
 */
function httpsOrigin(value: string): string {
  const url = new URL(value);
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new TypeError("public origin must be a bare HTTPS origin");
  }
  return url.origin;
}

const DEFAULT_SECURITY_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["strict-transport-security", "max-age=31536000; includeSubDomains"],
  ["x-content-type-options", "nosniff"],
  ["x-frame-options", "DENY"],
  ["referrer-policy", "strict-origin-when-cross-origin"],
];

function withSecurityHeaders(response: Response): Response {
  const missing = DEFAULT_SECURITY_HEADERS.some(([name]) => !response.headers.has(name));
  if (!missing) return response;
  const wrapped = new Response(response.body, response);
  for (const [name, value] of DEFAULT_SECURITY_HEADERS) {
    if (!wrapped.headers.has(name)) {
      wrapped.headers.set(name, value);
    }
  }
  return wrapped;
}

const STATIC_DOCUMENT_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; font-src 'self'; base-uri 'none'; frame-ancestors 'none'",
} as const;

function staticDocumentResponse(method: string, html: string): Response {
  return new Response(method === "HEAD" ? null : html, {
    status: 200,
    headers: STATIC_DOCUMENT_HEADERS,
  });
}

function landingPage(
  consoleOrigin: string | null,
  hostOrigin: string,
  v1BasePath?: string,
  supportedForms?: readonly string[],
): string {
  return landingHtml({
    consoleOrigin,
    apiOrigin: null,
    hostOrigin,
    ...(v1BasePath !== undefined && { v1BasePath }),
    ...(supportedForms !== undefined && { supportedForms }),
  });
}
