import type { Principal } from "../core/access.ts";
import { identifier, object } from "../core/json.ts";
import { Problem } from "../core/problem.ts";
import type { CheckoutApproval, QuoteRequest, SubscriptionCheckout } from "./checkout.ts";
import { isThreshold, validCheckoutTerms, wholeCents } from "./rates.ts";
import type { BillingLedger, Consent, Service } from "./ledger.ts";

export type AccountAuthentication =
  | { principal: Principal; audience: "web"; credential: "cookie"; csrfToken: string }
  | {
      principal: Principal;
      audience: "service" | "mobile-read";
      credential: "bearer";
      checkoutScope?: string;
    };
export type AccountApiOptions = {
  baseUrl: string;
  checkout: SubscriptionCheckout;
  ledger: BillingLedger;
  // Resolve from a verified server session or bearer token. Never derive
  // organization or audience from request JSON, query, or an untrusted header.
  authenticate: (request: Request) => Promise<AccountAuthentication | null>;
  webOrigins?: string[];
  maxRequestBytes?: number;
  now?: () => string;
};

const idempotency = /^[A-Za-z0-9][A-Za-z0-9._-]{15,127}$/;
function fail(status: number, code: string): never {
  throw new Problem(status, code);
}
function exact(value: Record<string, unknown>, keys: string[]): boolean {
  return (
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
  );
}
function money(value: unknown, positive = false): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= (positive ? 1 : 0);
}
function service(value: unknown): value is Service {
  return value === "management" || value === "runtime";
}
function serviceList(value: unknown): value is Service[] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= 2 &&
    value.every(service) &&
    new Set(value).size === value.length
  );
}
function consent(value: unknown): value is Consent {
  if (!object(value)) return false;
  const yen = value.currency === "JPY";
  const threshold = isThreshold(value);
  const monthlyBase = value.monthlyBaseMicros;
  const maximum = value.maximumMicros;
  const yenMoney =
    value.minimumMicros === 0 &&
    money(monthlyBase, true) &&
    monthlyBase % 1_000_000 === 0 &&
    money(maximum, true) &&
    maximum % 1_000_000 === 0 &&
    maximum >= monthlyBase;
  return (
    exact(value, [
      "currency",
      "taxMode",
      "minimumMicros",
      ...(yen || threshold ? ["monthlyBaseMicros"] : []),
      ...(threshold ? ["collectionMode", "thresholdMicros"] : []),
      ...(threshold && value.cardMinimumMicros !== undefined ? ["cardMinimumMicros"] : []),
      "maximumMicros",
      "priceVersion",
      "paymentMethodId",
    ]) &&
    (value.currency === "USD" || yen) &&
    value.taxMode === "inclusive" &&
    (yen
      ? yenMoney
      : threshold
        ? wholeCents(maximum) && maximum >= value.monthlyBaseMicros
        : money(value.minimumMicros, true) && money(maximum, true)) &&
    identifier(value.priceVersion) &&
    identifier(value.paymentMethodId)
  );
}
function quoteBody(value: unknown): QuoteRequest {
  if (
    !object(value) ||
    !exact(value, ["services", "maximumMicros", "paymentMethodId"]) ||
    !serviceList(value.services) ||
    !money(value.maximumMicros, true) ||
    !identifier(value.paymentMethodId)
  )
    return fail(400, "invalid-request");
  return {
    services: value.services,
    maximumMicros: value.maximumMicros,
    paymentMethodId: value.paymentMethodId,
  };
}
function approvalBody(value: unknown, id: string): CheckoutApproval {
  if (
    !object(value) ||
    !exact(value, ["orderId", "accepted", "services", "terms", "consent"]) ||
    value.orderId !== id ||
    value.accepted !== true ||
    !serviceList(value.services) ||
    !validCheckoutTerms(value.terms, value.services) ||
    !consent(value.consent) ||
    // A well-shaped echo with altered amounts is an order conflict. The
    // checkout compares the entire agreement after checking membership.
    value.terms.currency !== value.consent.currency
  )
    return fail(400, "invalid-request");
  return {
    orderId: id,
    accepted: true,
    services: value.services,
    terms: value.terms,
    consent: value.consent,
  };
}
function cancellationBody(value: unknown): Service {
  if (!object(value) || !exact(value, ["service"]) || !service(value.service))
    return fail(400, "invalid-request");
  return value.service;
}
export function constantEqual(a: string, b: string): boolean {
  if (a.length > 256 || b.length > 256) return false;
  let difference = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++)
    difference |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return difference === 0;
}
function publicConsent(value: Consent | null): Omit<Consent, "paymentMethodId"> | null {
  if (!value) return null;
  const { paymentMethodId: _privateId, ...visible } = value;
  return visible;
}
async function body(request: Request, maxBytes: number): Promise<unknown> {
  const type = request.headers.get("content-type") ?? "";
  if (
    !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(type) ||
    (request.headers.get("content-encoding") &&
      request.headers.get("content-encoding")?.toLowerCase() !== "identity")
  )
    return fail(415, "unsupported-media-type");
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^(?:0|[1-9][0-9]*)$/.test(declared) || Number(declared) > maxBytes))
    return fail(413, "content-too-large");
  const reader = request.body?.getReader();
  if (!reader) return fail(400, "invalid-request");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return fail(413, "content-too-large");
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  if (size === 0) return fail(400, "invalid-request");
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return object(value) ? value : fail(400, "invalid-request");
  } catch (error) {
    if (error instanceof Problem) throw error;
    return fail(400, "invalid-request");
  }
}
function respond(
  status: number,
  data: unknown,
  origin: string | null,
  allowed: Set<string>,
  more?: HeadersInit,
): Response {
  const h = new Headers(more);
  h.set("Content-Type", "application/json; charset=utf-8");
  h.set("Cache-Control", "no-store");
  h.set("Vary", "Origin");
  h.set("X-Content-Type-Options", "nosniff");
  h.set("Referrer-Policy", "no-referrer");
  if (origin && allowed.has(origin)) {
    h.set("Access-Control-Allow-Origin", origin);
    h.set("Access-Control-Allow-Credentials", "true");
    h.set("Access-Control-Expose-Headers", "Retry-After");
  }
  return new Response(JSON.stringify(data), { status, headers: h });
}
function problem(error: unknown, origin: string | null, allowed: Set<string>): Response {
  const status = error instanceof Problem ? error.status : 500;
  const code = error instanceof Problem ? error.code : "internal-error";
  return respond(status, { code }, origin, allowed, {
    ...(status === 401 ? { "WWW-Authenticate": "Bearer" } : {}),
    ...(status === 429 ? { "Retry-After": "1" } : {}),
  });
}
function key(request: Request): string {
  const value = request.headers.get("Idempotency-Key");
  if (!value || !idempotency.test(value)) return fail(400, "invalid-request");
  return value;
}

/** Public account and checkout API, separate from Takoform and processor actions. */
export function createAccountApi(
  options: AccountApiOptions,
): (request: Request) => Promise<Response> {
  const base = new URL(options.baseUrl);
  if (
    (base.protocol !== "https:" &&
      !(
        base.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname)
      )) ||
    base.username !== "" ||
    base.password !== "" ||
    base.search !== "" ||
    base.hash !== ""
  )
    throw new TypeError("Invalid account base URL");
  const root = `${base.pathname.replace(/\/$/, "")}/account`;
  const allowed = new Set([base.origin, ...(options.webOrigins ?? [])]);
  for (const origin of allowed) {
    const parsed = new URL(origin);
    if (
      parsed.origin !== origin ||
      (parsed.protocol !== "https:" &&
        !(
          parsed.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)
        ))
    )
      throw new TypeError("Invalid web origin");
  }
  const maxBytes = options.maxRequestBytes ?? 16_384;
  const approvalBytes = options.maxRequestBytes ?? 65_536;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 256 || maxBytes > 65_536)
    throw new TypeError("Invalid account request limit");
  const clock = options.now ?? (() => new Date().toISOString());
  return async (request) => {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    try {
      if (
        url.origin !== base.origin ||
        (request.headers.has("Host") && request.headers.get("Host") !== base.host)
      )
        return fail(400, "invalid-request");
      if (origin && !allowed.has(origin)) return fail(403, "forbidden");
      if (request.method === "OPTIONS") {
        if (
          !origin ||
          !allowed.has(origin) ||
          !["GET", "POST"].includes(request.headers.get("Access-Control-Request-Method") ?? "")
        )
          return fail(403, "forbidden");
        const requested = (request.headers.get("Access-Control-Request-Headers") ?? "")
          .toLowerCase()
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean);
        if (
          requested.some(
            (x) =>
              !["authorization", "content-type", "idempotency-key", "x-csrf-token"].includes(x),
          )
        )
          return fail(403, "forbidden");
        const h = new Headers({
          "Cache-Control": "no-store",
          Vary: "Origin",
          "Access-Control-Allow-Origin": origin,
          "Access-Control-Allow-Credentials": "true",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers":
            "Authorization, Content-Type, Idempotency-Key, X-CSRF-Token",
          "Referrer-Policy": "no-referrer",
        });
        return new Response(null, { status: 204, headers: h });
      }
      const orderPath = `${root}/orders/`;
      const match = url.pathname.startsWith(orderPath)
        ? /^([A-Za-z0-9][A-Za-z0-9._-]{0,127})(?:\/(approve))?$/.exec(
            url.pathname.slice(orderPath.length),
          )
        : null;
      const statementMatch = /^\/([0-9]+)\/([0-9]+)$/.exec(
        url.pathname.startsWith(`${root}/statements`)
          ? url.pathname.slice(`${root}/statements`.length)
          : "",
      );
      const route =
        url.pathname === `${root}/management-authorization`
          ? "management-authorization"
          : url.pathname === `${root}/runtime-authorization`
            ? "runtime-authorization"
            : url.pathname === `${root}/status`
              ? "status"
              : url.pathname === `${root}/checkout-context`
                ? "checkout-context"
                : url.pathname === `${root}/usage`
                  ? "usage"
                  : statementMatch
                    ? "statement"
                    : url.pathname === `${root}/quotes`
                      ? "quote"
                      : url.pathname === `${root}/cancellations`
                        ? "cancel"
                        : match?.[2] === "approve"
                          ? "approve"
                          : match
                            ? "order"
                            : null;
      if (url.search || url.hash || !route) return fail(404, "not-found");
      const expected = [
        "status",
        "checkout-context",
        "usage",
        "statement",
        "order",
        "runtime-authorization",
        "management-authorization",
      ].includes(route)
        ? "GET"
        : "POST";
      if (request.method !== expected)
        return respond(405, { code: "method-not-allowed" }, origin, allowed, { Allow: expected });
      const auth = await options.authenticate(request);
      if (!auth || !identifier(auth.principal?.organization) || !identifier(auth.principal?.actor))
        return fail(401, "unauthenticated");
      const expectedOrderId = request.headers.get("x-takoserver-expected-order");
      if (expectedOrderId !== null || request.headers.has("x-takoserver-expected-order")) {
        if (auth.audience !== "service" || route !== "cancel") return fail(403, "forbidden");
        if (!identifier(expectedOrderId)) return fail(400, "invalid-request");
      }
      if (auth.audience === "web") {
        if (
          auth.credential !== "cookie" ||
          !request.headers.get("Cookie") ||
          request.headers.has("Authorization") ||
          typeof auth.csrfToken !== "string" ||
          !/^[A-Za-z0-9._~-]{32,256}$/.test(auth.csrfToken)
        )
          return fail(401, "unauthenticated");
      } else if (auth.audience === "service" || auth.audience === "mobile-read") {
        if (
          auth.credential !== "bearer" ||
          request.headers.has("Cookie") ||
          !/^Bearer [A-Za-z0-9._~+/-]+=*$/.test(request.headers.get("Authorization") ?? "")
        )
          return fail(401, "unauthenticated");
      } else return fail(401, "unauthenticated");
      if (
        auth.audience === "mobile-read" &&
        !["status", "usage", "statement", "management-authorization"].includes(route)
      )
        return fail(403, "forbidden");
      if (expected === "GET") {
        if (
          request.body ||
          (request.headers.get("Content-Length") && request.headers.get("Content-Length") !== "0")
        )
          return fail(400, "invalid-request");
      } else if (auth.audience === "web") {
        if (
          !origin ||
          !allowed.has(origin) ||
          !constantEqual(request.headers.get("X-CSRF-Token") ?? "", auth.csrfToken)
        )
          return fail(403, "forbidden");
      }
      const principal = auth.principal,
        organization = principal.organization;
      const selected = auth.audience === "service" ? auth.checkoutScope : undefined;
      if (
        selected !== undefined &&
        (typeof selected !== "string" || !selected || selected.length > 1024)
      )
        return fail(401, "unauthenticated");
      // The two authenticated entry points never share a pending order.
      // Session rotation preserves the scope, which also includes the
      // organization partition and authenticated actor in SubscriptionCheckout.
      const checkoutScope =
        auth.audience === "web"
          ? "web"
          : selected === undefined
            ? undefined
            : `service:${selected}`;
      if (route === "management-authorization") {
        // A server-to-server membership read. Never grant checkout, expose a
        // payment method, or use the caller's clock to evaluate entitlement.
        if (auth.audience !== "mobile-read" || origin !== null) return fail(403, "forbidden");
        const management = await options.ledger.serviceFunded(
          principal,
          organization,
          "management",
          clock(),
        );
        return respond(200, { organization, management }, origin, allowed);
      }
      if (route === "runtime-authorization") {
        if (auth.audience !== "service" || origin !== null) return fail(403, "forbidden");
        return respond(
          200,
          await options.checkout.runtimeAuthorization(principal, organization),
          origin,
          allowed,
        );
      }
      if (route === "status") {
        const current = await options.checkout.current(
          principal,
          organization,
          auth.audience !== "mobile-read",
        );
        return respond(
          200,
          { ...current, consent: publicConsent(current.consent) },
          origin,
          allowed,
        );
      }
      if (route === "checkout-context") {
        return respond(
          200,
          await options.checkout.context(principal, organization, checkoutScope),
          origin,
          allowed,
        );
      }
      if (route === "usage") {
        const usage = await options.ledger.usageBreakdown(principal, organization, clock());
        // Before the first approval the ledger has no currency. Let the
        // installed catalog label this empty period without creating consent.
        if (!usage.period && usage.currency === undefined) {
          const current = await options.checkout.current(principal, organization);
          if (current.wallet && !current.consent)
            return respond(
              200,
              { ...usage, currency: "JPY", baseChargeMicros: 0 },
              origin,
              allowed,
            );
        }
        return respond(200, usage, origin, allowed);
      }
      if (route === "statement") {
        const startMs = Number(statementMatch?.[1]);
        const after = Number(statementMatch?.[2]);
        if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(after))
          return fail(400, "invalid-request");
        return respond(
          200,
          await options.ledger.statementPage(principal, organization, startMs, after),
          origin,
          allowed,
        );
      }
      if (route === "order")
        return respond(
          200,
          await options.checkout.status(principal, organization, match?.[1] ?? "", checkoutScope),
          origin,
          allowed,
        );
      const value = await body(request, route === "approve" ? approvalBytes : maxBytes);
      if (route === "quote")
        return respond(
          201,
          await options.checkout.quote(
            principal,
            organization,
            quoteBody(value),
            key(request),
            approvalBytes,
            checkoutScope,
          ),
          origin,
          allowed,
        );
      if (route === "approve")
        return respond(
          200,
          await options.checkout.approve(
            principal,
            organization,
            approvalBody(value, match?.[1] ?? ""),
            checkoutScope,
          ),
          origin,
          allowed,
        );
      return respond(
        200,
        await options.checkout.cancel(principal, organization, {
          operationId: key(request),
          service: cancellationBody(value),
          ...(expectedOrderId === null ? {} : { expectedOrderId }),
        }),
        origin,
        allowed,
      );
    } catch (error) {
      return problem(error, origin, allowed);
    }
  };
}
