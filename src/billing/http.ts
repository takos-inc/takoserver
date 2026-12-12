import type { Principal } from "../core/access.ts";
import { identifier, object } from "../core/json.ts";
import { Problem } from "../core/problem.ts";
import type {
  CheckoutApproval,
  CheckoutTerms,
  QuoteRequest,
  SubscriptionCheckout,
} from "./checkout.ts";
import type { BillingLedger, Consent, Service } from "./ledger.ts";

export type AccountAuthentication =
  | { principal: Principal; audience: "web"; credential: "cookie"; csrfToken: string }
  | { principal: Principal; audience: "service" | "mobile-read"; credential: "bearer" };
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
const services = ["management", "runtime"] as const;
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
function terms(value: unknown): value is CheckoutTerms {
  if (
    !object(value) ||
    !exact(value, [
      "currency",
      "taxMode",
      "minimumMicros",
      "priceVersion",
      "billingPeriod",
      "prices",
      ...(Object.hasOwn(value, "runtimeAllowance") ? ["runtimeAllowance"] : []),
    ])
  )
    return false;
  if (
    value.currency !== "USD" ||
    value.taxMode !== "inclusive" ||
    value.billingPeriod !== "utc-monthly-anniversary" ||
    !money(value.minimumMicros, true) ||
    !identifier(value.priceVersion) ||
    !object(value.prices) ||
    !exact(value.prices, [...services])
  )
    return false;
  if (Object.hasOwn(value, "runtimeAllowance")) {
    const entry = value.runtimeAllowance;
    if (
      !object(entry) ||
      !exact(entry, ["method", "asset", "maximumAmount"]) ||
      typeof entry.method !== "string" ||
      entry.method.length > 2048 ||
      entry.asset !== "USD" ||
      typeof entry.maximumAmount !== "string" ||
      !/^(0|[1-9][0-9]{0,25})(\.[0-9]{1,8})?$/.test(entry.maximumAmount)
    )
      return false;
  }
  const prices = value.prices;
  return services.every((name) => {
    const price = prices[name];
    return (
      object(price) &&
      exact(price, ["unit", "unitMicros"]) &&
      typeof price.unit === "string" &&
      price.unit.length > 0 &&
      price.unit.length <= 128 &&
      money(price.unitMicros)
    );
  });
}
function consent(value: unknown): value is Consent {
  return (
    object(value) &&
    exact(value, [
      "currency",
      "taxMode",
      "minimumMicros",
      "maximumMicros",
      "priceVersion",
      "paymentMethodId",
    ]) &&
    value.currency === "USD" &&
    value.taxMode === "inclusive" &&
    money(value.minimumMicros, true) &&
    money(value.maximumMicros, true) &&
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
    !terms(value.terms) ||
    !consent(value.consent)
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
function constantEqual(a: string, b: string): boolean {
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
      const route =
        url.pathname === `${root}/runtime-authorization`
          ? "runtime-authorization"
          : url.pathname === `${root}/status`
            ? "status"
            : url.pathname === `${root}/usage`
              ? "usage"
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
      const expected = ["status", "usage", "order", "runtime-authorization"].includes(route)
        ? "GET"
        : "POST";
      if (request.method !== expected)
        return respond(405, { code: "method-not-allowed" }, origin, allowed, { Allow: expected });
      const auth = await options.authenticate(request);
      if (!auth || !identifier(auth.principal?.organization) || !identifier(auth.principal?.actor))
        return fail(401, "unauthenticated");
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
      if (auth.audience === "mobile-read" && !["status", "usage"].includes(route))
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
        const current = await options.checkout.current(principal, organization);
        return respond(
          200,
          { ...current, consent: publicConsent(current.consent) },
          origin,
          allowed,
        );
      }
      if (route === "usage")
        return respond(
          200,
          await options.ledger.usageBreakdown(principal, organization, clock()),
          origin,
          allowed,
        );
      if (route === "order")
        return respond(
          200,
          await options.checkout.status(principal, organization, match?.[1] ?? ""),
          origin,
          allowed,
        );
      const value = await body(request, maxBytes);
      if (route === "quote")
        return respond(
          201,
          await options.checkout.quote(principal, organization, quoteBody(value), key(request)),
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
          ),
          origin,
          allowed,
        );
      return respond(
        200,
        await options.checkout.cancel(principal, organization, {
          operationId: key(request),
          service: cancellationBody(value),
        }),
        origin,
        allowed,
      );
    } catch (error) {
      return problem(error, origin, allowed);
    }
  };
}
