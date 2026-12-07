import {
  type Accounts,
  type Actor,
  AuthError,
  type IdentityProvider,
  type IdentityProviderDescriptor,
  type Organization,
} from "./auth.ts";
import { base64UrlDecode, base64UrlEncode } from "./json.ts";
import type { FundingSettlementVerifier, Ledger } from "./ledger.ts";
import { minorToMicros } from "./money.ts";
import type { OrgBilling } from "./org-billing.ts";
import type { Checkout } from "./payment-checkout-port.ts";
import type { PaymentEvents } from "./payment-events.ts";
import type { Clock, Sql } from "./ports.ts";
import { HTTP_SESSION_COOKIE, sessionCookieName } from "./request-authorization.ts";
import { readBoundedRequestBody } from "./request-body.ts";
import {
  type BillingPortal,
  isValidStripeCustomerId,
  StripeSettlementError,
  validateBillingPortalSessionUrl,
  validateStripeCheckoutSessionUrl,
} from "./stripe-settlement.ts";

export interface TakoformV1LoginSessionView {
  readonly id: string;
  readonly clientName: string | null;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
  readonly expiresAt: string | null;
}

export interface TakoformV1LoginSessionPrincipal {
  readonly principal: string;
  readonly label: string | null;
  readonly actor?: string | null;
  readonly sessionId?: string | null;
}

export interface TakoformV1AccountSessions {
  readonly loginEnabled: boolean;
  listLoginSessions(
    principal: TakoformV1LoginSessionPrincipal,
    query?: { readonly limit?: number; readonly cursor?: string },
  ): Promise<{
    readonly items: readonly TakoformV1LoginSessionView[];
    readonly nextCursor: string | null;
  }>;
  revokeLoginSession(
    principal: TakoformV1LoginSessionPrincipal,
    sessionId: string,
  ): Promise<{ readonly revoked: true }>;
  revokeAllLoginSessions(
    principal: TakoformV1LoginSessionPrincipal,
  ): Promise<{ readonly revokedCount: number }>;
}

export interface CreateAccountSsrOptions {
  readonly publicOrigin: string;
  readonly signingKey: Uint8Array;
  readonly sql: Sql;
  readonly accounts: Accounts;
  readonly identityProviders: readonly IdentityProviderDescriptor[];
  readonly ledger: Ledger;
  readonly orgBilling?: OrgBilling;
  readonly settlement?: FundingSettlementVerifier;
  readonly checkout?: Checkout;
  readonly creditFunding?: PaymentEvents["creditFunding"];
  readonly hostedBilling?: boolean;
  readonly billingPortal?: BillingPortal;
  readonly takoformV1Sessions?: TakoformV1AccountSessions;
  readonly clock?: Clock;
  readonly fetch?: (request: Request) => Promise<Response>;
}

export interface AccountSsrHandler {
  fetchOrNull(request: Request): Promise<Response | null>;
}

const STRICT_CSP =
  "default-src 'none'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
const ACCOUNT_BILLING_CSP =
  "default-src 'none'; img-src 'self' data:; form-action 'self' https://checkout.stripe.com https://billing.stripe.com; base-uri 'none'; frame-ancestors 'none'";

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Cache-Control": "no-store",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": STRICT_CSP,
  // Keeps the exact same-origin Origin on browser form POSTs while stripping Referer cross-origin.
  "Referrer-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
};

const FORM_MEDIA = /^application\/x-www-form-urlencoded(?:\s*;\s*charset=utf-8)?$/iu;
const MAX_FORM_BYTES = 16 * 1024;
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;
const CHECKOUT_SESSION_ID = /^cs_[A-Za-z0-9_]{1,240}$/u;
const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_ORIGIN = "https://accounts.google.com";

const SHARED_SESSION_COOKIE = "__Host-takoserver_shared_session";
const SIGNIN_CSRF_COOKIE_BASE = "takoserver_signin_csrf";
const TAKOS_ID_OIDC_COOKIE_BASE = "takoserver_oidc_takos_id";
const GOOGLE_OIDC_COOKIE_BASE = "takoserver_oidc_google";

const PREAUTH_TTL_MS = 15 * 60 * 1000;
const OIDC_STATE_TTL_MS = 10 * 60 * 1000;

const NOTICES: Readonly<Record<string, string>> = {
  org_created: "Organization created.",
  session_revoked: "Login session revoked.",
  sessions_revoked: "All active login sessions revoked.",
  api_key_revoked: "API key revoked.",
  checkout_credited: "Payment verified and credited to your organization wallet.",
};

const OPERATOR_PROVIDER_IDS: readonly IdentityProvider[] = ["google", "github", "takos-id"];

const encoder = new TextEncoder();

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Accepts only same-origin relative paths starting with `/`; defaults to `/account`. */
export function sanitizeReturnTo(value: string | null | undefined, publicOrigin: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) {
    return "/account";
  }
  if (
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.startsWith("/\\") ||
    value.includes("\\") ||
    hasControlChar(value) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(value)
  ) {
    return "/account";
  }
  let resolved: URL;
  try {
    resolved = new URL(value, publicOrigin);
  } catch {
    return "/account";
  }
  if (resolved.origin !== publicOrigin) {
    return "/account";
  }
  if (!resolved.pathname.startsWith("/") || resolved.pathname.startsWith("//")) {
    return "/account";
  }
  const path = resolved.pathname;
  if (
    path === "/account/signin" ||
    path.startsWith("/account/signin/") ||
    path === "/account/signout" ||
    path.startsWith("/account/signout/") ||
    path === "/auth" ||
    path.startsWith("/auth/")
  ) {
    return "/account";
  }
  return `${resolved.pathname}${resolved.search}`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, (character) => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

function htmlResponse(
  title: string,
  body: string,
  status = 200,
  extraCookies: readonly string[] = [],
  csp?: string,
): Response {
  const headers = new Headers(SECURITY_HEADERS);
  if (csp !== undefined) headers.set("Content-Security-Policy", csp);
  headers.set("Content-Type", "text/html; charset=utf-8");
  for (const cookie of extraCookies) headers.append("Set-Cookie", cookie);
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="icon" href="data:,"><title>${escapeHtml(title)} | Takoserver</title></head><body><header><nav aria-label="Takoserver"><a href="/">Takoserver</a> · <a href="/account">Account</a> · <a href="/#deploy">Deploy</a> · <a href="/terms">Terms &amp; Policy</a></nav></header><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`,
    { status, headers },
  );
}

function redirectResponse(location: string, extraCookies: readonly string[] = []): Response {
  const headers = new Headers(SECURITY_HEADERS);
  headers.set("Location", location);
  for (const cookie of extraCookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 303, headers });
}

function methodNotAllowed(allow: string): Response {
  const headers = new Headers(SECURITY_HEADERS);
  headers.set("Allow", allow);
  return new Response(null, { status: 405, headers });
}

function hasCookie(request: Request, name: string): boolean {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    const key = eq >= 0 ? trimmed.slice(0, eq) : trimmed;
    if (key === name) return true;
  }
  return false;
}

function cookieValue(request: Request, name: string): string | null {
  let found: string | null = null;
  let count = 0;
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq);
    if (key !== name) continue;
    count += 1;
    if (count > 1) return null;
    const value = trimmed.slice(eq + 1);
    found = value.length > 0 ? value : null;
  }
  return found;
}

function sessionCookieHeader(token: string, secure: boolean): string {
  return [
    `${sessionCookieName(secure)}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=43200",
    secure ? "Secure" : "",
  ]
    .filter(Boolean)
    .join("; ");
}

function clearSessionCookieHeader(secure: boolean): string {
  return [
    `${sessionCookieName(secure)}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
    secure ? "Secure" : "",
  ]
    .filter(Boolean)
    .join("; ");
}

function clearSharedSessionCookieHeader(): string {
  return `${SHARED_SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;
}

function transientCookieHeader(
  name: string,
  value: string,
  options: {
    readonly path: string;
    readonly maxAgeSeconds: number;
    readonly secure: boolean;
    readonly sameSite: "Lax" | "None";
  },
): string {
  const sameSite = options.sameSite === "None" && options.secure ? "None" : "Lax";
  return [
    `${name}=${value}`,
    `Path=${options.path}`,
    "HttpOnly",
    `SameSite=${sameSite}`,
    `Max-Age=${options.maxAgeSeconds}`,
    options.secure ? "Secure" : "",
  ]
    .filter(Boolean)
    .join("; ");
}

function randomBase64Url(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function hexOf(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqualString(a: string, b: string): boolean {
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  const length = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < length; i++) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

async function sha256Base64Url(value: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(value) as unknown as BufferSource),
  );
  return base64UrlEncode(digest);
}

function formatUsdMicros(micros: number): string {
  const negative = micros < 0;
  const abs = Math.abs(Math.trunc(micros));
  const dollars = Math.floor(abs / 1_000_000);
  const fracMicros = abs % 1_000_000;
  const cents = Math.floor(fracMicros / 10_000);
  const subCent = fracMicros % 10_000;
  const base = `${dollars}.${String(cents).padStart(2, "0")}`;
  const formatted =
    subCent === 0 ? base : `${base}${String(subCent).padStart(4, "0").replace(/0+$/u, "")}`;
  return `${negative ? "-" : ""}$${formatted} USD`;
}

function formatUsdMinor(minor: number): string {
  const dollars = Math.floor(minor / 100);
  const cents = minor % 100;
  return `$${dollars}.${String(cents).padStart(2, "0")}`;
}

function parseUsdToMinor(value: string): number | null {
  const trimmed = value.trim();
  const match = /^([0-9]{1,9})(?:\.([0-9]{1,2}))?$/u.exec(trimmed);
  if (!match) return null;
  const dollars = Number(match[1]);
  const centsRaw = match[2] ?? "";
  const cents = centsRaw.length === 0 ? 0 : Number(centsRaw.padEnd(2, "0"));
  const minor = dollars * 100 + cents;
  return Number.isSafeInteger(minor) && minor > 0 ? minor : null;
}

function parseExactPositiveInt(value: string): number | null {
  const trimmed = value.trim();
  if (!/^[1-9][0-9]{0,11}$/u.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

async function parseFormBodyRaw(request: Request): Promise<URLSearchParams | null> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!FORM_MEDIA.test(contentType)) return null;
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^[0-9]+$/u.test(declared) || Number(declared) > MAX_FORM_BYTES)) {
    return null;
  }
  const bytes = await readBoundedRequestBody(request, MAX_FORM_BYTES);
  if (bytes === null) return null;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
  return new URLSearchParams(text);
}

async function parseFormBody(
  request: Request,
  allowedFields: ReadonlySet<string>,
): Promise<URLSearchParams | null> {
  const params = await parseFormBodyRaw(request);
  if (!params) return null;
  for (const key of params.keys()) {
    if (!allowedFields.has(key) || params.getAll(key).length !== 1) return null;
  }
  return params;
}

function uniqueParam(
  params: URLSearchParams,
  name: string,
): { readonly ok: true; readonly value: string | null } | { readonly ok: false } {
  const values = params.getAll(name);
  if (values.length > 1) return { ok: false };
  return { ok: true, value: values[0] ?? null };
}

function formField(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  return values.length === 1 ? (values[0] ?? null) : null;
}

async function readBoundedResponseBytes(
  response: Response,
  limit: number,
): Promise<Uint8Array | null> {
  const declared = response.headers.get("content-length");
  if (declared !== null && /^\d+$/u.test(declared) && Number(declared) > limit) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

async function readStripeCustomerId(sql: Sql, organizationId: string): Promise<string | null> {
  const tables = await sql.query(
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'stripe_billing_customers'",
  );
  if (tables.length === 0) return null;
  const rows = await sql.query(
    "SELECT customer_id FROM stripe_billing_customers WHERE org_id = ?",
    [organizationId],
  );
  const customerId = rows[0]?.customer_id;
  return isValidStripeCustomerId(customerId) ? customerId : null;
}

function isNotFoundProblem(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    (error as { status?: unknown }).status === 404
  );
}

/** Strict zero-JS same-origin SSR surface for account sign-in, sessions, keys, and billing. */
export function createAccountSsr(options: CreateAccountSsrOptions): AccountSsrHandler {
  const publicUrl = new URL(options.publicOrigin);
  const publicOrigin = publicUrl.origin;
  const secureCookies = publicUrl.protocol === "https:";
  const sessionCookie = sessionCookieName(secureCookies);
  const signinCsrfCookie = secureCookies
    ? `__Host-${SIGNIN_CSRF_COOKIE_BASE}`
    : SIGNIN_CSRF_COOKIE_BASE;
  const takosIdOidcCookie = secureCookies
    ? `__Host-${TAKOS_ID_OIDC_COOKIE_BASE}`
    : TAKOS_ID_OIDC_COOKIE_BASE;
  const googleOidcCookie = secureCookies
    ? `__Host-${GOOGLE_OIDC_COOKIE_BASE}`
    : GOOGLE_OIDC_COOKIE_BASE;
  const transientCookiePath = "/";
  if (options.signingKey.byteLength < 32) {
    throw new TypeError("Account SSR requires a signing key of at least 32 bytes");
  }
  const clock = options.clock ?? (() => new Date());
  const nowMs = () => clock().getTime();
  const send = options.fetch ?? ((request: Request) => fetch(request));

  const keyCopy = new Uint8Array(options.signingKey);
  const hmacKeyPromise = crypto.subtle.importKey(
    "raw",
    keyCopy as unknown as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  async function hmacHex(domain: string, parts: readonly string[]): Promise<string> {
    const key = await hmacKeyPromise;
    const mac = await crypto.subtle.sign(
      "HMAC",
      key,
      encoder.encode(JSON.stringify([domain, ...parts])) as unknown as BufferSource,
    );
    return hexOf(new Uint8Array(mac));
  }

  async function sealCookiePayload(domain: string, payload: unknown): Promise<string> {
    const encoded = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
    const sig = await hmacHex(domain, [encoded]);
    return `${encoded}.${sig}`;
  }

  async function unsealCookiePayload<T>(domain: string, raw: string | null): Promise<T | null> {
    if (!raw) return null;
    const dot = raw.indexOf(".");
    if (dot <= 0 || dot !== raw.lastIndexOf(".")) return null;
    const encoded = raw.slice(0, dot);
    const sig = raw.slice(dot + 1);
    if (!/^[0-9a-f]{64}$/u.test(sig)) return null;
    const expected = await hmacHex(domain, [encoded]);
    if (!timingSafeEqualString(sig, expected)) return null;
    const bytes = base64UrlDecode(encoded);
    if (!bytes) return null;
    try {
      const parsed = JSON.parse(
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
      ) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
      return parsed as T;
    } catch {
      return null;
    }
  }

  async function sessionBindingFor(actor: Actor, sessionToken: string): Promise<string> {
    return hmacHex("takoserver:account-ssr:session-binding:v1", [actor.principalId, sessionToken]);
  }

  async function csrfFor(
    sessionBinding: string,
    action: string,
    organizationId: string,
  ): Promise<string> {
    return hmacHex("takoserver:account-ssr:csrf:v1", [sessionBinding, action, organizationId]);
  }

  async function authenticateBrowserSession(request: Request): Promise<{
    readonly actor: Actor;
    readonly sessionToken: string;
    readonly sessionBinding: string;
  } | null> {
    const hasLocal =
      hasCookie(request, sessionCookie) ||
      (secureCookies && hasCookie(request, HTTP_SESSION_COOKIE));
    if (hasLocal && hasCookie(request, SHARED_SESSION_COOKIE)) {
      return null;
    }
    const token = cookieValue(request, sessionCookie);
    if (!token) return null;
    const actor = await options.accounts.authenticate(`Bearer ${token}`);
    if (actor?.kind !== "session") return null;
    const sessionBinding = await sessionBindingFor(actor, token);
    return { actor, sessionToken: token, sessionBinding };
  }

  function passesSameOriginReadGuard(request: Request, url: URL): boolean {
    if (url.origin !== publicOrigin) return false;
    if ((request.headers.get("host") ?? url.host) !== publicUrl.host) return false;
    const origin = request.headers.get("origin");
    if (origin !== null && origin !== publicOrigin) return false;
    const fetchSite = request.headers.get("sec-fetch-site");
    if (fetchSite === null || fetchSite === "same-origin" || fetchSite === "none") return true;
    if (
      request.method === "GET" &&
      origin === null &&
      (fetchSite === "same-site" || fetchSite === "cross-site") &&
      request.headers.get("sec-fetch-mode") === "navigate" &&
      request.headers.get("sec-fetch-dest") === "document"
    ) {
      return true;
    }
    return false;
  }

  function passesSameOriginPostGuard(request: Request, url: URL): boolean {
    if (url.origin !== publicOrigin) return false;
    if ((request.headers.get("host") ?? url.host) !== publicUrl.host) return false;
    const origin = request.headers.get("origin");
    const fetchSite = request.headers.get("sec-fetch-site");
    if (origin === publicOrigin) {
      return fetchSite === null || fetchSite === "same-origin" || fetchSite === "none";
    }
    if (
      (origin === null || origin === "null") &&
      fetchSite === "same-origin" &&
      FORM_MEDIA.test(request.headers.get("content-type") ?? "")
    ) {
      return true;
    }
    return false;
  }

  function takosIdProvider():
    | (IdentityProviderDescriptor & { readonly issuer: string; readonly clientId: string })
    | null {
    const provider = options.identityProviders.find(
      (item): item is IdentityProviderDescriptor & { issuer: string; clientId: string } =>
        item.id === "takos-id" &&
        item.method === "oidc" &&
        typeof item.issuer === "string" &&
        typeof item.clientId === "string",
    );
    return provider ?? null;
  }

  function googleProvider(): (IdentityProviderDescriptor & { readonly clientId: string }) | null {
    const provider = options.identityProviders.find(
      (item): item is IdentityProviderDescriptor & { clientId: string } =>
        item.id === "google" && item.method === "oidc" && typeof item.clientId === "string",
    );
    return provider ?? null;
  }

  async function renderSignInPage(
    returnTo: string,
    optionsInput: { readonly status?: number; readonly errorMessage?: string } = {},
  ): Promise<Response> {
    const nonce = randomBase64Url(16);
    const exp = nowMs() + PREAUTH_TTL_MS;
    const sealedCookie = await sealCookiePayload("takoserver:account-ssr:preauth-cookie:v1", {
      n: nonce,
      exp,
    });
    const csrf = await hmacHex("takoserver:account-ssr:preauth-form:v1", [nonce, String(exp)]);
    const cookie = transientCookieHeader(signinCsrfCookie, sealedCookie, {
      path: transientCookiePath,
      maxAgeSeconds: Math.floor(PREAUTH_TTL_MS / 1000),
      secure: secureCookies,
      sameSite: "Lax",
    });

    const takosId = takosIdProvider();
    const google = googleProvider();
    const operatorProviders = options.identityProviders.filter(
      (item) => item.method === "operator-assertion",
    );
    const operatorSelectProviders: readonly IdentityProvider[] =
      operatorProviders.length > 0
        ? operatorProviders.map((item) => item.id)
        : OPERATOR_PROVIDER_IDS;

    const encodedReturnTo = encodeURIComponent(returnTo);
    const parts: string[] = [
      `<p>Sign in to manage Takoserver organizations, fund your shared USD organization wallet, approve Takoform v1 CLI Direct Login sessions, and manage API keys. Deploy this Host&apos;s advertised Edge Forms with OpenTofu (<code>takos-inc/edge</code> and <code>takos-inc/takoform</code>) or HTTP/JSON over <code>takoform.com/v1</code>.</p>`,
    ];
    if (optionsInput.errorMessage) {
      parts.push(`<p role="alert"><strong>${escapeHtml(optionsInput.errorMessage)}</strong></p>`);
    }
    if (takosId) {
      parts.push(
        `<p><a href="/auth/takos-id/login?returnTo=${escapeHtml(encodedReturnTo)}">Sign in with ${escapeHtml(takosId.displayName)}</a></p>`,
      );
    }
    if (google) {
      parts.push(
        `<p><a href="/auth/google/login?returnTo=${escapeHtml(encodedReturnTo)}">Sign in with ${escapeHtml(google.displayName)}</a></p>`,
      );
    }

    const operatorFormHtml =
      `<form method="post" action="/account/signin">` +
      `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">` +
      `<input type="hidden" name="returnTo" value="${escapeHtml(returnTo)}">` +
      `<p><label>Provider <select name="provider">${operatorSelectProviders
        .map((id) => `<option value="${escapeHtml(id)}">${escapeHtml(id)}</option>`)
        .join("")}</select></label></p>` +
      `<p><label>Assertion <textarea name="assertion" rows="4" cols="64" required></textarea></label></p>` +
      `<p><button type="submit">Sign in</button></p>` +
      `</form>`;

    if (operatorProviders.length > 0 || (!takosId && !google)) {
      parts.push(`<section><h2>Operator assertion</h2>${operatorFormHtml}</section>`);
    } else {
      parts.push(
        `<details><summary>Operator assertion sign-in</summary>${operatorFormHtml}</details>`,
      );
    }

    return htmlResponse("Sign in", parts.join(""), optionsInput.status ?? 200, [cookie]);
  }

  async function requireOwnedOrganization(
    actor: Actor,
    organizationId: string,
  ): Promise<Organization | null> {
    try {
      return await options.accounts.requireOwner(actor, organizationId);
    } catch (error) {
      if (error instanceof AuthError && error.code === "not_found") return null;
      throw error;
    }
  }

  async function handleAccountGet(request: Request, url: URL): Promise<Response> {
    if (!passesSameOriginReadGuard(request, url)) {
      return htmlResponse("Forbidden", "<p>Request origin is not permitted.</p>", 403);
    }
    const session = await authenticateBrowserSession(request);
    if (!session) {
      const target = sanitizeReturnTo(`${url.pathname}${url.search}`, publicOrigin);
      return redirectResponse(`/account/signin?returnTo=${encodeURIComponent(target)}`);
    }
    const principal = await options.accounts.principal(session.actor.principalId);
    if (!principal) {
      return redirectResponse("/account/signin", [clearSessionCookieHeader(secureCookies)]);
    }

    const ownedOrgs = (await options.accounts.organizations(session.actor.principalId)).filter(
      (org) => org.ownerPrincipalId === session.actor.principalId,
    );
    const requestedOrgId = url.searchParams.get("org");
    let selectedOrg: Organization | null = null;
    if (requestedOrgId !== null && requestedOrgId !== "") {
      selectedOrg = ownedOrgs.find((org) => org.id === requestedOrgId) ?? null;
      if (!selectedOrg) {
        return htmlResponse("Forbidden", "<p>Organization not found or not owned by you.</p>", 403);
      }
    } else {
      selectedOrg = ownedOrgs[0] ?? null;
    }

    const banners: string[] = [];
    const noticeCode = url.searchParams.get("notice");
    if (noticeCode && Object.hasOwn(NOTICES, noticeCode)) {
      const noticeMessage = NOTICES[noticeCode];
      if (noticeMessage) banners.push(noticeMessage);
    }

    let checkoutConfirmationHtml = "";
    const checkoutParam = url.searchParams.get("checkout");
    if (checkoutParam === "cancelled") {
      banners.push("Checkout was cancelled. No charge was made.");
    } else if (checkoutParam !== null && CHECKOUT_SESSION_ID.test(checkoutParam)) {
      if (selectedOrg && options.settlement && !(options.hostedBilling && !options.creditFunding)) {
        const verifyCsrf = await csrfFor(
          session.sessionBinding,
          "billing.checkout.verify",
          selectedOrg.id,
        );
        checkoutConfirmationHtml =
          `<section aria-label="Verify Stripe Checkout payment"><h2>Verify Checkout Payment</h2>` +
          `<p>Confirm payment for Checkout session <code>${escapeHtml(checkoutParam)}</code> on organization <strong>${escapeHtml(selectedOrg.name)}</strong> (<code>${escapeHtml(selectedOrg.id)}</code>).</p>` +
          `<form method="post" action="/account/billing/checkout/verify">` +
          `<input type="hidden" name="organizationId" value="${escapeHtml(selectedOrg.id)}">` +
          `<input type="hidden" name="checkoutSessionId" value="${escapeHtml(checkoutParam)}">` +
          `<input type="hidden" name="csrf" value="${escapeHtml(verifyCsrf)}">` +
          `<button type="submit">Confirm and credit payment</button>` +
          `</form></section>`;
      } else {
        banners.push("Payment verification is unavailable for this account.");
      }
    }

    const signoutCsrf = await csrfFor(session.sessionBinding, "signout", "");
    const createOrgCsrf = await csrfFor(session.sessionBinding, "organizations.create", "");

    const sections: string[] = [
      `<p>Same-origin zero-JS account surface for Takoform v1 (<code>takoform.com/v1</code>). Manage this Host&apos;s advertised Forms with OpenTofu (<code>takos-inc/edge</code> and <code>takos-inc/takoform</code>) or <code>/takoform/v1</code>; review live offerings, refund policy, and exit protection under <a href="/terms">Terms &amp; Policy</a>.</p>`,
    ];
    for (const banner of banners) {
      sections.push(`<p role="status"><strong>${escapeHtml(banner)}</strong></p>`);
    }
    if (checkoutConfirmationHtml) {
      sections.push(checkoutConfirmationHtml);
    }

    sections.push(
      `<section><h2>Signed in</h2>` +
        `<p>${escapeHtml(principal.displayName)} (${escapeHtml(principal.email)}) — <code>${escapeHtml(principal.id)}</code></p>` +
        `<form method="post" action="/account/signout">` +
        `<input type="hidden" name="csrf" value="${escapeHtml(signoutCsrf)}">` +
        `<button type="submit">Sign out</button>` +
        `</form></section>`,
    );

    const orgSelector =
      ownedOrgs.length > 0
        ? `<form method="get" action="/account"><label>Active organization <select name="org">${ownedOrgs
            .map(
              (org) =>
                `<option value="${escapeHtml(org.id)}"${org.id === selectedOrg?.id ? " selected" : ""}>${escapeHtml(org.name)} (${escapeHtml(org.id)})</option>`,
            )
            .join("")}</select></label> <button type="submit">Select</button></form>`
        : `<p>You do not own any organizations yet.</p>`;

    const rawReturnTo = url.searchParams.get("returnTo");
    const safeReturnTo =
      rawReturnTo !== null ? sanitizeReturnTo(rawReturnTo, publicOrigin) : "/account";
    const returnToInput =
      safeReturnTo !== "/account"
        ? `<input type="hidden" name="returnTo" value="${escapeHtml(safeReturnTo)}">`
        : "";

    const createOrgForm =
      `<form method="post" action="/account/organizations">` +
      `<input type="hidden" name="csrf" value="${escapeHtml(createOrgCsrf)}">` +
      returnToInput +
      `<label>New organization name <input name="name" type="text" required maxlength="128"></label> ` +
      `<button type="submit">Create organization</button>` +
      `</form>`;

    sections.push(`<section><h2>Organizations</h2>${orgSelector}${createOrgForm}</section>`);

    if (selectedOrg) {
      const orgId = selectedOrg.id;

      // Wallet & Billing
      const wallet = options.orgBilling
        ? await options.orgBilling.wallet(orgId)
        : await options.ledger.wallet(orgId);
      const billingParts: string[] = [
        `<p>Available balance: <strong>${escapeHtml(formatUsdMicros(wallet.availableMicros))}</strong> ` +
          `(Settled: ${escapeHtml(formatUsdMicros(wallet.settledMicros))}, Held: ${escapeHtml(formatUsdMicros(wallet.heldMicros))})</p>`,
      ];

      const checkoutAvailable = !options.hostedBilling && options.checkout !== undefined;
      if (options.hostedBilling) {
        billingParts.push(
          `<p>Wallet top-ups in Hosted billing mode use the Hosted billing continuation flow.</p>`,
        );
      } else if (checkoutAvailable && options.checkout) {
        const checkoutCsrf = await csrfFor(session.sessionBinding, "billing.checkout", orgId);
        const minLabel = formatUsdMinor(options.checkout.bounds.minimumMinor);
        const maxLabel = formatUsdMinor(options.checkout.bounds.maximumMinor);
        const defaultUsd = formatUsdMinor(
          Math.min(
            Math.max(1000, options.checkout.bounds.minimumMinor),
            options.checkout.bounds.maximumMinor,
          ),
        ).slice(1);
        billingParts.push(
          `<form method="post" action="/account/billing/checkout">` +
            `<input type="hidden" name="organizationId" value="${escapeHtml(orgId)}">` +
            `<input type="hidden" name="csrf" value="${escapeHtml(checkoutCsrf)}">` +
            `<label>Top up amount (USD, ${escapeHtml(minLabel)}–${escapeHtml(maxLabel)}) ` +
            `<input name="amountUsd" type="text" value="${escapeHtml(defaultUsd)}" required></label> ` +
            `<button type="submit">Top up via Stripe Checkout</button>` +
            `</form>`,
        );
      }

      if (options.billingPortal) {
        const customerId = await readStripeCustomerId(options.sql, orgId);
        if (customerId) {
          const portalCsrf = await csrfFor(session.sessionBinding, "billing.portal", orgId);
          billingParts.push(
            `<form method="post" action="/account/billing/portal">` +
              `<input type="hidden" name="organizationId" value="${escapeHtml(orgId)}">` +
              `<input type="hidden" name="csrf" value="${escapeHtml(portalCsrf)}">` +
              `<button type="submit">Manage billing in Stripe Portal</button>` +
              `</form>`,
          );
        }
      }

      sections.push(`<section><h2>Wallet &amp; Billing</h2>${billingParts.join("")}</section>`);

      // Active Takoform v1 Login Sessions
      if (options.takoformV1Sessions?.loginEnabled) {
        const v1Principal: TakoformV1LoginSessionPrincipal = {
          principal: `org:${orgId}`,
          actor: session.actor.principalId,
          label: selectedOrg.name,
          sessionId: `account-ssr:${session.sessionBinding}`,
        };
        const page = await options.takoformV1Sessions.listLoginSessions(v1Principal);
        const revokeOneCsrf = await csrfFor(session.sessionBinding, "sessions.revoke", orgId);
        const revokeAllCsrf = await csrfFor(session.sessionBinding, "sessions.revoke-all", orgId);
        if (page.items.length === 0) {
          sections.push(
            `<section><h2>Active Takoform v1 Login Sessions</h2><p>No active login sessions.</p></section>`,
          );
        } else {
          const rows = page.items
            .map(
              (item) =>
                `<tr>` +
                `<td><code>${escapeHtml(item.id)}</code></td>` +
                `<td>${escapeHtml(item.clientName ?? "Unnamed client")}</td>` +
                `<td>${escapeHtml(item.createdAt)}</td>` +
                `<td>${escapeHtml(item.lastUsedAt ?? "Never")}</td>` +
                `<td>` +
                `<form method="post" action="/account/sessions/revoke">` +
                `<input type="hidden" name="organizationId" value="${escapeHtml(orgId)}">` +
                `<input type="hidden" name="sessionId" value="${escapeHtml(item.id)}">` +
                `<input type="hidden" name="csrf" value="${escapeHtml(revokeOneCsrf)}">` +
                `<button type="submit">Revoke</button>` +
                `</form>` +
                `</td>` +
                `</tr>`,
            )
            .join("");
          const revokeAllForm =
            `<form method="post" action="/account/sessions/revoke-all">` +
            `<input type="hidden" name="organizationId" value="${escapeHtml(orgId)}">` +
            `<input type="hidden" name="csrf" value="${escapeHtml(revokeAllCsrf)}">` +
            `<button type="submit">Revoke all sessions</button>` +
            `</form>`;
          sections.push(
            `<section><h2>Active Takoform v1 Login Sessions</h2>` +
              `<table><thead><tr><th>Session ID</th><th>Client</th><th>Created</th><th>Last used</th><th>Action</th></tr></thead><tbody>${rows}</tbody></table>` +
              `${revokeAllForm}</section>`,
          );
        }
      }

      // Legacy Org API Keys
      const apiKeys = await options.accounts.apiKeys({
        actor: session.actor,
        organizationId: orgId,
      });
      const revokeKeyCsrf = await csrfFor(session.sessionBinding, "api-keys.revoke", orgId);
      if (apiKeys.length === 0) {
        sections.push(
          `<section><h2>Legacy Organization API Keys</h2><p>No active API keys.</p></section>`,
        );
      } else {
        const rows = apiKeys
          .map(
            (key) =>
              `<tr>` +
              `<td>${escapeHtml(key.name)}</td>` +
              `<td><code>${escapeHtml(key.id)}</code></td>` +
              `<td>${escapeHtml(key.scopes.join(", "))}</td>` +
              `<td>${escapeHtml(key.expiresAt)}</td>` +
              `<td>` +
              `<form method="post" action="/account/api-keys/revoke">` +
              `<input type="hidden" name="organizationId" value="${escapeHtml(orgId)}">` +
              `<input type="hidden" name="apiKeyId" value="${escapeHtml(key.id)}">` +
              `<input type="hidden" name="csrf" value="${escapeHtml(revokeKeyCsrf)}">` +
              `<button type="submit">Revoke</button>` +
              `</form>` +
              `</td>` +
              `</tr>`,
          )
          .join("");
        sections.push(
          `<section><h2>Legacy Organization API Keys</h2>` +
            `<table><thead><tr><th>Name</th><th>Key ID</th><th>Scopes</th><th>Expires</th><th>Action</th></tr></thead><tbody>${rows}</tbody></table>` +
            `</section>`,
        );
      }
    }

    const billingRedirectsEnabled =
      (!options.hostedBilling && options.checkout !== undefined) ||
      options.billingPortal !== undefined;
    return htmlResponse(
      "Account",
      sections.join(""),
      200,
      [],
      billingRedirectsEnabled ? ACCOUNT_BILLING_CSP : STRICT_CSP,
    );
  }

  async function handleSignInGet(request: Request, url: URL): Promise<Response> {
    if (!passesSameOriginReadGuard(request, url)) {
      return htmlResponse("Forbidden", "<p>Request origin is not permitted.</p>", 403);
    }
    const returnTo = sanitizeReturnTo(url.searchParams.get("returnTo"), publicOrigin);
    const session = await authenticateBrowserSession(request);
    if (session) return redirectResponse(returnTo);
    return renderSignInPage(returnTo);
  }

  async function handleSignInPost(request: Request, url: URL): Promise<Response> {
    if (!passesSameOriginPostGuard(request, url)) {
      return htmlResponse("Forbidden", "<p>Cross-origin form submission is forbidden.</p>", 403);
    }
    const params = await parseFormBody(
      request,
      new Set(["provider", "assertion", "returnTo", "csrf"]),
    );
    if (!params) {
      return htmlResponse("Invalid request", "<p>Malformed form submission.</p>", 400);
    }
    const rawProvider = formField(params, "provider");
    const assertion = formField(params, "assertion")?.trim() ?? "";
    const returnTo = sanitizeReturnTo(formField(params, "returnTo"), publicOrigin);
    const submittedCsrf = formField(params, "csrf");

    const preAuth = await unsealCookiePayload<{ readonly n?: unknown; readonly exp?: unknown }>(
      "takoserver:account-ssr:preauth-cookie:v1",
      cookieValue(request, signinCsrfCookie),
    );
    if (
      !preAuth ||
      typeof preAuth.n !== "string" ||
      typeof preAuth.exp !== "number" ||
      !Number.isSafeInteger(preAuth.exp) ||
      nowMs() > preAuth.exp ||
      !submittedCsrf
    ) {
      return htmlResponse("Forbidden", "<p>Invalid or expired CSRF token.</p>", 403);
    }
    const expectedCsrf = await hmacHex("takoserver:account-ssr:preauth-form:v1", [
      preAuth.n,
      String(preAuth.exp),
    ]);
    if (!timingSafeEqualString(submittedCsrf, expectedCsrf)) {
      return htmlResponse("Forbidden", "<p>Invalid CSRF token.</p>", 403);
    }

    if (rawProvider !== "takos-id" && rawProvider !== "google" && rawProvider !== "github") {
      return renderSignInPage(returnTo, {
        status: 400,
        errorMessage: "Select a valid identity provider.",
      });
    }
    if (assertion.length === 0 || assertion.length > 8192) {
      return renderSignInPage(returnTo, {
        status: 400,
        errorMessage: "Provide a valid assertion.",
      });
    }

    try {
      const { sessionToken } = await options.accounts.signIn({
        provider: rawProvider,
        method: "operator-assertion",
        assertion,
        audience: publicOrigin,
      });
      const cookies = [
        sessionCookieHeader(sessionToken, secureCookies),
        transientCookieHeader(signinCsrfCookie, "", {
          path: transientCookiePath,
          maxAgeSeconds: 0,
          secure: secureCookies,
          sameSite: "Lax",
        }),
        ...(secureCookies ? [clearSharedSessionCookieHeader()] : []),
      ];
      return redirectResponse(returnTo, cookies);
    } catch {
      return renderSignInPage(returnTo, {
        status: 401,
        errorMessage: "Sign-in failed. Check your assertion and try again.",
      });
    }
  }

  async function handleSignOutPost(request: Request, url: URL): Promise<Response> {
    if (!passesSameOriginPostGuard(request, url)) {
      return htmlResponse("Forbidden", "<p>Cross-origin form submission is forbidden.</p>", 403);
    }
    const session = await authenticateBrowserSession(request);
    if (!session) {
      return htmlResponse("Sign in required", "<p>No active browser session.</p>", 401);
    }
    const params = await parseFormBody(request, new Set(["csrf"]));
    if (!params) return htmlResponse("Invalid request", "<p>Malformed form submission.</p>", 400);
    const csrf = formField(params, "csrf");
    const expected = await csrfFor(session.sessionBinding, "signout", "");
    if (!csrf || !timingSafeEqualString(csrf, expected)) {
      return htmlResponse("Forbidden", "<p>Invalid CSRF token.</p>", 403);
    }
    await options.accounts.revokeSession(`Bearer ${session.sessionToken}`);
    const cookies = [
      clearSessionCookieHeader(secureCookies),
      ...(secureCookies ? [clearSharedSessionCookieHeader()] : []),
    ];
    return redirectResponse("/account/signin", cookies);
  }

  async function handleCreateOrganizationPost(request: Request, url: URL): Promise<Response> {
    if (!passesSameOriginPostGuard(request, url)) {
      return htmlResponse("Forbidden", "<p>Cross-origin form submission is forbidden.</p>", 403);
    }
    const session = await authenticateBrowserSession(request);
    if (!session) return htmlResponse("Sign in required", "<p>Sign in to continue.</p>", 401);
    const params = await parseFormBody(request, new Set(["name", "csrf", "returnTo"]));
    if (!params) return htmlResponse("Invalid request", "<p>Malformed form submission.</p>", 400);
    const csrf = formField(params, "csrf");
    const expected = await csrfFor(session.sessionBinding, "organizations.create", "");
    if (!csrf || !timingSafeEqualString(csrf, expected)) {
      return htmlResponse("Forbidden", "<p>Invalid CSRF token.</p>", 403);
    }
    const name = formField(params, "name")?.trim() ?? "";
    if (name.length === 0 || name.length > 128) {
      return htmlResponse(
        "Invalid request",
        "<p>Organization name must be 1–128 characters.</p>",
        400,
      );
    }
    const rawReturnTo = formField(params, "returnTo");
    const org = await options.accounts.createOrganization({ actor: session.actor, name });
    if (rawReturnTo !== null) {
      const target = sanitizeReturnTo(rawReturnTo, publicOrigin);
      if (target !== "/account") {
        const targetUrl = new URL(target, publicOrigin);
        if (targetUrl.pathname.endsWith("/login/approve")) {
          targetUrl.searchParams.set("organizationId", org.id);
        }
        return redirectResponse(`${targetUrl.pathname}${targetUrl.search}`);
      }
    }
    return redirectResponse(`/account?org=${encodeURIComponent(org.id)}&notice=org_created`);
  }

  async function handleRevokeSessionPost(request: Request, url: URL): Promise<Response> {
    if (!passesSameOriginPostGuard(request, url)) {
      return htmlResponse("Forbidden", "<p>Cross-origin form submission is forbidden.</p>", 403);
    }
    const session = await authenticateBrowserSession(request);
    if (!session) return htmlResponse("Sign in required", "<p>Sign in to continue.</p>", 401);
    if (!options.takoformV1Sessions?.loginEnabled) {
      return htmlResponse("Not found", "<p>Takoform v1 login sessions are not enabled.</p>", 404);
    }
    const params = await parseFormBody(request, new Set(["organizationId", "sessionId", "csrf"]));
    if (!params) return htmlResponse("Invalid request", "<p>Malformed form submission.</p>", 400);
    const organizationId = formField(params, "organizationId") ?? "";
    const sessionId = formField(params, "sessionId") ?? "";
    const csrf = formField(params, "csrf");
    if (!organizationId || !sessionId) {
      return htmlResponse("Invalid request", "<p>Missing organization or session ID.</p>", 400);
    }
    const expected = await csrfFor(session.sessionBinding, "sessions.revoke", organizationId);
    if (!csrf || !timingSafeEqualString(csrf, expected)) {
      return htmlResponse("Forbidden", "<p>Invalid CSRF token.</p>", 403);
    }
    const org = await requireOwnedOrganization(session.actor, organizationId);
    if (!org) return htmlResponse("Forbidden", "<p>Organization access denied.</p>", 403);
    try {
      await options.takoformV1Sessions.revokeLoginSession(
        {
          principal: `org:${org.id}`,
          actor: session.actor.principalId,
          label: org.name,
          sessionId: `account-ssr:${session.sessionBinding}`,
        },
        sessionId,
      );
    } catch (error) {
      if (isNotFoundProblem(error)) {
        return htmlResponse("Not found", "<p>Login session not found.</p>", 404);
      }
      throw error;
    }
    return redirectResponse(`/account?org=${encodeURIComponent(org.id)}&notice=session_revoked`);
  }

  async function handleRevokeAllSessionsPost(request: Request, url: URL): Promise<Response> {
    if (!passesSameOriginPostGuard(request, url)) {
      return htmlResponse("Forbidden", "<p>Cross-origin form submission is forbidden.</p>", 403);
    }
    const session = await authenticateBrowserSession(request);
    if (!session) return htmlResponse("Sign in required", "<p>Sign in to continue.</p>", 401);
    if (!options.takoformV1Sessions?.loginEnabled) {
      return htmlResponse("Not found", "<p>Takoform v1 login sessions are not enabled.</p>", 404);
    }
    const params = await parseFormBody(request, new Set(["organizationId", "csrf"]));
    if (!params) return htmlResponse("Invalid request", "<p>Malformed form submission.</p>", 400);
    const organizationId = formField(params, "organizationId") ?? "";
    const csrf = formField(params, "csrf");
    if (!organizationId) {
      return htmlResponse("Invalid request", "<p>Missing organization ID.</p>", 400);
    }
    const expected = await csrfFor(session.sessionBinding, "sessions.revoke-all", organizationId);
    if (!csrf || !timingSafeEqualString(csrf, expected)) {
      return htmlResponse("Forbidden", "<p>Invalid CSRF token.</p>", 403);
    }
    const org = await requireOwnedOrganization(session.actor, organizationId);
    if (!org) return htmlResponse("Forbidden", "<p>Organization access denied.</p>", 403);
    const v1Principal: TakoformV1LoginSessionPrincipal = {
      principal: `org:${org.id}`,
      actor: session.actor.principalId,
      label: org.name,
      sessionId: `account-ssr:${session.sessionBinding}`,
    };
    await options.takoformV1Sessions.revokeAllLoginSessions(v1Principal);
    return redirectResponse(`/account?org=${encodeURIComponent(org.id)}&notice=sessions_revoked`);
  }

  async function handleRevokeApiKeyPost(request: Request, url: URL): Promise<Response> {
    if (!passesSameOriginPostGuard(request, url)) {
      return htmlResponse("Forbidden", "<p>Cross-origin form submission is forbidden.</p>", 403);
    }
    const session = await authenticateBrowserSession(request);
    if (!session) return htmlResponse("Sign in required", "<p>Sign in to continue.</p>", 401);
    const params = await parseFormBody(request, new Set(["organizationId", "apiKeyId", "csrf"]));
    if (!params) return htmlResponse("Invalid request", "<p>Malformed form submission.</p>", 400);
    const organizationId = formField(params, "organizationId") ?? "";
    const apiKeyId = formField(params, "apiKeyId") ?? "";
    const csrf = formField(params, "csrf");
    if (!organizationId || !apiKeyId) {
      return htmlResponse("Invalid request", "<p>Missing organization or API key ID.</p>", 400);
    }
    const expected = await csrfFor(session.sessionBinding, "api-keys.revoke", organizationId);
    if (!csrf || !timingSafeEqualString(csrf, expected)) {
      return htmlResponse("Forbidden", "<p>Invalid CSRF token.</p>", 403);
    }
    const org = await requireOwnedOrganization(session.actor, organizationId);
    if (!org) return htmlResponse("Forbidden", "<p>Organization access denied.</p>", 403);
    try {
      await options.accounts.revokeApiKey({
        actor: session.actor,
        organizationId: org.id,
        apiKeyId,
      });
    } catch (error) {
      if (error instanceof AuthError && error.code === "not_found") {
        return htmlResponse("Not found", "<p>API key not found.</p>", 404);
      }
      throw error;
    }
    return redirectResponse(`/account?org=${encodeURIComponent(org.id)}&notice=api_key_revoked`);
  }

  async function handleBillingCheckoutPost(request: Request, url: URL): Promise<Response> {
    if (!passesSameOriginPostGuard(request, url)) {
      return htmlResponse("Forbidden", "<p>Cross-origin form submission is forbidden.</p>", 403);
    }
    const session = await authenticateBrowserSession(request);
    if (!session) return htmlResponse("Sign in required", "<p>Sign in to continue.</p>", 401);
    if (options.hostedBilling) {
      return htmlResponse(
        "Forbidden",
        "<p>Direct top-up checkout is disabled in Hosted billing mode. Use the Hosted billing continuation flow.</p>",
        403,
      );
    }
    if (!options.checkout) {
      return htmlResponse("Not found", "<p>Stripe Checkout is not configured.</p>", 404);
    }
    const params = await parseFormBody(
      request,
      new Set(["organizationId", "amountUsd", "amountMinor", "csrf"]),
    );
    if (!params) return htmlResponse("Invalid request", "<p>Malformed form submission.</p>", 400);
    const organizationId = formField(params, "organizationId") ?? "";
    const csrf = formField(params, "csrf");
    const rawAmountUsd = formField(params, "amountUsd");
    const rawAmountMinor = formField(params, "amountMinor");
    if (!organizationId || (rawAmountUsd === null) === (rawAmountMinor === null)) {
      return htmlResponse("Invalid request", "<p>Provide organizationId and an amount.</p>", 400);
    }
    const expected = await csrfFor(session.sessionBinding, "billing.checkout", organizationId);
    if (!csrf || !timingSafeEqualString(csrf, expected)) {
      return htmlResponse("Forbidden", "<p>Invalid CSRF token.</p>", 403);
    }
    const org = await requireOwnedOrganization(session.actor, organizationId);
    if (!org) return htmlResponse("Forbidden", "<p>Organization access denied.</p>", 403);

    const amountMinor =
      rawAmountMinor !== null
        ? parseExactPositiveInt(rawAmountMinor)
        : parseUsdToMinor(rawAmountUsd ?? "");
    if (
      amountMinor === null ||
      amountMinor < options.checkout.bounds.minimumMinor ||
      amountMinor > options.checkout.bounds.maximumMinor
    ) {
      return htmlResponse(
        "Invalid amount",
        `<p>Amount must be between ${escapeHtml(formatUsdMinor(options.checkout.bounds.minimumMinor))} and ${escapeHtml(formatUsdMinor(options.checkout.bounds.maximumMinor))}.</p>`,
        400,
      );
    }
    let started: Awaited<ReturnType<Checkout["begin"]>>;
    try {
      started = await options.checkout.begin({
        organizationId: org.id,
        amountMinor,
        ...(options.checkout.referenceRequired ? { reference: `topup_${randomHex(16)}` } : {}),
      });
    } catch (error) {
      if (error instanceof StripeSettlementError) {
        if (error.code === "wrong_organization") {
          return htmlResponse("Forbidden", "<p>Organization access denied.</p>", 403);
        }
        if (
          error.code === "unavailable" ||
          error.code === "wrong_mode" ||
          error.code === "invalid_configuration"
        ) {
          return htmlResponse(
            "Billing unavailable",
            "<p>Stripe Checkout is temporarily unavailable.</p>",
            503,
          );
        }
        return htmlResponse(
          "Checkout unavailable",
          "<p>Could not start Stripe Checkout for this request.</p>",
          400,
        );
      }
      throw error;
    }
    let safeCheckoutUrl: string;
    try {
      safeCheckoutUrl = validateStripeCheckoutSessionUrl(started.url);
    } catch {
      return htmlResponse("Billing unavailable", "<p>Invalid checkout destination.</p>", 503);
    }
    return redirectResponse(safeCheckoutUrl);
  }

  async function handleBillingCheckoutVerifyPost(request: Request, url: URL): Promise<Response> {
    if (!passesSameOriginPostGuard(request, url)) {
      return htmlResponse("Forbidden", "<p>Cross-origin form submission is forbidden.</p>", 403);
    }
    const session = await authenticateBrowserSession(request);
    if (!session) return htmlResponse("Sign in required", "<p>Sign in to continue.</p>", 401);
    if (!options.settlement || (options.hostedBilling && !options.creditFunding)) {
      return htmlResponse("Not found", "<p>Payment verification is not configured.</p>", 404);
    }
    const params = await parseFormBody(
      request,
      new Set(["organizationId", "checkoutSessionId", "csrf"]),
    );
    if (!params) return htmlResponse("Invalid request", "<p>Malformed form submission.</p>", 400);
    const organizationId = formField(params, "organizationId") ?? "";
    const checkoutSessionId = formField(params, "checkoutSessionId") ?? "";
    const csrf = formField(params, "csrf");
    if (!organizationId || !CHECKOUT_SESSION_ID.test(checkoutSessionId)) {
      return htmlResponse(
        "Invalid request",
        "<p>Provide a valid organization ID and Checkout session ID.</p>",
        400,
      );
    }
    const expected = await csrfFor(
      session.sessionBinding,
      "billing.checkout.verify",
      organizationId,
    );
    if (!csrf || !timingSafeEqualString(csrf, expected)) {
      return htmlResponse("Forbidden", "<p>Invalid CSRF token.</p>", 403);
    }
    const org = await requireOwnedOrganization(session.actor, organizationId);
    if (!org) return htmlResponse("Forbidden", "<p>Organization access denied.</p>", 403);
    try {
      const settled = await options.settlement.verify({
        organizationId: org.id,
        settlementProof: checkoutSessionId,
      });
      if (options.creditFunding) {
        await options.creditFunding({ ...settled, organizationId: org.id });
      } else {
        await options.ledger.fund({
          organizationId: org.id,
          fundingRef: settled.fundingRef,
          amountMicros: minorToMicros(settled.amountMinor),
          kind: "purchased",
          consumptionClass: "purchased",
        });
      }
    } catch (error) {
      if (error instanceof StripeSettlementError) {
        if (error.code === "wrong_organization") {
          return htmlResponse(
            "Forbidden",
            "<p>Checkout session does not belong to this organization.</p>",
            403,
          );
        }
        if (
          error.code === "unavailable" ||
          error.code === "wrong_mode" ||
          error.code === "invalid_configuration"
        ) {
          return htmlResponse(
            "Billing unavailable",
            "<p>Payment verification is temporarily unavailable.</p>",
            503,
          );
        }
        return htmlResponse(
          "Payment not verified",
          "<p>Payment could not be verified yet. Refresh after Stripe completes.</p>",
          409,
        );
      }
      throw error;
    }
    return redirectResponse(`/account?org=${encodeURIComponent(org.id)}&notice=checkout_credited`);
  }

  async function handleBillingPortalPost(request: Request, url: URL): Promise<Response> {
    if (!passesSameOriginPostGuard(request, url)) {
      return htmlResponse("Forbidden", "<p>Cross-origin form submission is forbidden.</p>", 403);
    }
    const session = await authenticateBrowserSession(request);
    if (!session) return htmlResponse("Sign in required", "<p>Sign in to continue.</p>", 401);
    if (!options.billingPortal) {
      return htmlResponse("Not found", "<p>Stripe Billing Portal is not configured.</p>", 404);
    }
    const params = await parseFormBody(request, new Set(["organizationId", "csrf"]));
    if (!params) return htmlResponse("Invalid request", "<p>Malformed form submission.</p>", 400);
    const organizationId = formField(params, "organizationId") ?? "";
    const csrf = formField(params, "csrf");
    if (!organizationId) {
      return htmlResponse("Invalid request", "<p>Missing organization ID.</p>", 400);
    }
    const expected = await csrfFor(session.sessionBinding, "billing.portal", organizationId);
    if (!csrf || !timingSafeEqualString(csrf, expected)) {
      return htmlResponse("Forbidden", "<p>Invalid CSRF token.</p>", 403);
    }
    const org = await requireOwnedOrganization(session.actor, organizationId);
    if (!org) return htmlResponse("Forbidden", "<p>Organization access denied.</p>", 403);
    const customerId = await readStripeCustomerId(options.sql, org.id);
    if (!customerId) {
      return htmlResponse(
        "Not found",
        "<p>No Stripe billing customer record exists for this organization.</p>",
        404,
      );
    }
    try {
      const portal = await options.billingPortal.createSession({
        sql: options.sql,
        organizationId: org.id,
        customerId,
        returnUrl: `${publicOrigin}/account?org=${encodeURIComponent(org.id)}`,
      });
      const safeUrl = validateBillingPortalSessionUrl(portal.url);
      return redirectResponse(safeUrl);
    } catch (error) {
      if (error instanceof StripeSettlementError && error.code === "wrong_organization") {
        return htmlResponse(
          "Forbidden",
          "<p>Stripe billing customer binding could not be verified for this organization.</p>",
          403,
        );
      }
      return htmlResponse(
        "Billing unavailable",
        "<p>Stripe Billing Portal is temporarily unavailable.</p>",
        503,
      );
    }
  }

  async function handleTakosIdLoginGet(request: Request, url: URL): Promise<Response> {
    if (!passesSameOriginReadGuard(request, url)) {
      return htmlResponse("Forbidden", "<p>Request origin is not permitted.</p>", 403);
    }
    const provider = takosIdProvider();
    if (!provider) {
      return htmlResponse("Not found", "<p>Takos ID sign-in is not configured.</p>", 404);
    }
    const returnTo = sanitizeReturnTo(url.searchParams.get("returnTo"), publicOrigin);
    const state = randomBase64Url(24);
    const codeVerifier = randomBase64Url(32);
    const codeChallenge = await sha256Base64Url(codeVerifier);
    const exp = nowMs() + OIDC_STATE_TTL_MS;
    const sealed = await sealCookiePayload("takoserver:account-ssr:takos-id-oidc:v1", {
      state,
      codeVerifier,
      returnTo,
      exp,
    });
    const cookie = transientCookieHeader(takosIdOidcCookie, sealed, {
      path: transientCookiePath,
      maxAgeSeconds: Math.floor(OIDC_STATE_TTL_MS / 1000),
      secure: secureCookies,
      sameSite: "Lax",
    });
    const authorize = new URL(`${provider.issuer}/oauth/authorize`);
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("client_id", provider.clientId);
    authorize.searchParams.set("redirect_uri", `${publicOrigin}/auth/takos-id/callback`);
    authorize.searchParams.set("scope", "openid email profile");
    authorize.searchParams.set("state", state);
    authorize.searchParams.set("code_challenge", codeChallenge);
    authorize.searchParams.set("code_challenge_method", "S256");
    return redirectResponse(authorize.toString(), [cookie]);
  }

  async function handleTakosIdCallbackGet(request: Request, url: URL): Promise<Response> {
    if (!passesSameOriginReadGuard(request, url)) {
      return htmlResponse("Forbidden", "<p>Request origin is not permitted.</p>", 403);
    }
    const provider = takosIdProvider();
    if (!provider) {
      return htmlResponse("Not found", "<p>Takos ID sign-in is not configured.</p>", 404);
    }
    const clearCookie = transientCookieHeader(takosIdOidcCookie, "", {
      path: transientCookiePath,
      maxAgeSeconds: 0,
      secure: secureCookies,
      sameSite: "Lax",
    });
    const stored = await unsealCookiePayload<{
      readonly state?: unknown;
      readonly codeVerifier?: unknown;
      readonly returnTo?: unknown;
      readonly exp?: unknown;
    }>("takoserver:account-ssr:takos-id-oidc:v1", cookieValue(request, takosIdOidcCookie));
    if (
      !stored ||
      typeof stored.state !== "string" ||
      typeof stored.codeVerifier !== "string" ||
      typeof stored.returnTo !== "string" ||
      typeof stored.exp !== "number" ||
      !Number.isSafeInteger(stored.exp) ||
      nowMs() > stored.exp
    ) {
      return htmlResponse("Forbidden", "<p>Invalid or expired sign-in state.</p>", 403, [
        clearCookie,
      ]);
    }
    const stateParam = uniqueParam(url.searchParams, "state");
    const codeParam = uniqueParam(url.searchParams, "code");
    const errorParam = uniqueParam(url.searchParams, "error");
    if (
      !stateParam.ok ||
      !stateParam.value ||
      !timingSafeEqualString(stateParam.value, stored.state)
    ) {
      return htmlResponse("Forbidden", "<p>Invalid sign-in state.</p>", 403);
    }
    if (!codeParam.ok || !errorParam.ok) {
      return htmlResponse("Invalid request", "<p>Malformed OAuth callback query.</p>", 400, [
        clearCookie,
      ]);
    }
    if (errorParam.value) {
      return htmlResponse(
        "Sign-in failed",
        '<p>Takos ID sign-in was cancelled or refused. <a href="/account/signin">Try again</a>.</p>',
        400,
        [clearCookie],
      );
    }
    const code = codeParam.value ?? "";
    if (!code) {
      return htmlResponse("Forbidden", "<p>Missing authorization code.</p>", 403, [clearCookie]);
    }
    let tokenResponse: Response;
    try {
      tokenResponse = await send(
        new Request(`${provider.issuer}/oauth/token`, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            accept: "application/json",
          },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code,
            redirect_uri: `${publicOrigin}/auth/takos-id/callback`,
            client_id: provider.clientId,
            code_verifier: stored.codeVerifier,
          }).toString(),
        }),
      );
    } catch {
      return htmlResponse("Sign-in unavailable", "<p>Identity provider is unavailable.</p>", 503, [
        clearCookie,
      ]);
    }
    const tokenBytes = await readBoundedResponseBytes(tokenResponse, MAX_TOKEN_RESPONSE_BYTES);
    if (!tokenResponse.ok || tokenBytes === null) {
      return htmlResponse(
        "Sign-in failed",
        "<p>Could not complete Takos ID token exchange.</p>",
        401,
        [clearCookie],
      );
    }
    let idToken = "";
    try {
      const parsed = JSON.parse(
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(tokenBytes),
      ) as { readonly id_token?: unknown };
      if (typeof parsed.id_token === "string") idToken = parsed.id_token;
    } catch {
      idToken = "";
    }
    if (!idToken) {
      return htmlResponse("Sign-in failed", "<p>Missing ID token from Takos ID.</p>", 401, [
        clearCookie,
      ]);
    }
    try {
      const { sessionToken } = await options.accounts.signIn({
        provider: "takos-id",
        method: "oidc",
        assertion: idToken,
        audience: publicOrigin,
      });
      const returnTo = sanitizeReturnTo(stored.returnTo, publicOrigin);
      const cookies = [
        sessionCookieHeader(sessionToken, secureCookies),
        clearCookie,
        ...(secureCookies ? [clearSharedSessionCookieHeader()] : []),
      ];
      return redirectResponse(returnTo, cookies);
    } catch {
      return htmlResponse("Sign-in failed", "<p>Takos ID verification failed.</p>", 401, [
        clearCookie,
      ]);
    }
  }

  async function handleGoogleLoginGet(request: Request, url: URL): Promise<Response> {
    if (!passesSameOriginReadGuard(request, url)) {
      return htmlResponse("Forbidden", "<p>Request origin is not permitted.</p>", 403);
    }
    const provider = googleProvider();
    if (!provider) {
      return htmlResponse("Not found", "<p>Google sign-in is not configured.</p>", 404);
    }
    if (!secureCookies) {
      return htmlResponse("HTTPS required", "<p>Google sign-in requires HTTPS.</p>", 400);
    }
    const returnTo = sanitizeReturnTo(url.searchParams.get("returnTo"), publicOrigin);
    const state = randomBase64Url(24);
    const nonce = randomBase64Url(24);
    const exp = nowMs() + OIDC_STATE_TTL_MS;
    const sealed = await sealCookiePayload("takoserver:account-ssr:google-oidc:v1", {
      state,
      nonce,
      returnTo,
      exp,
    });
    const cookie = transientCookieHeader(googleOidcCookie, sealed, {
      path: transientCookiePath,
      maxAgeSeconds: Math.floor(OIDC_STATE_TTL_MS / 1000),
      secure: secureCookies,
      sameSite: "None",
    });
    const authorize = new URL(GOOGLE_AUTH_URL);
    authorize.searchParams.set("response_type", "id_token");
    authorize.searchParams.set("response_mode", "form_post");
    authorize.searchParams.set("client_id", provider.clientId);
    authorize.searchParams.set("redirect_uri", `${publicOrigin}/auth/google/callback`);
    authorize.searchParams.set("scope", "openid email profile");
    authorize.searchParams.set("state", state);
    authorize.searchParams.set("nonce", nonce);
    return redirectResponse(authorize.toString(), [cookie]);
  }

  async function handleGoogleCallbackPost(request: Request, url: URL): Promise<Response> {
    if (
      url.origin !== publicOrigin ||
      (request.headers.get("host") ?? url.host) !== publicUrl.host
    ) {
      return htmlResponse("Forbidden", "<p>Request host is not permitted.</p>", 403);
    }
    const origin = request.headers.get("origin");
    if (origin !== GOOGLE_ORIGIN) {
      return htmlResponse("Forbidden", "<p>Invalid OAuth callback origin.</p>", 403);
    }
    const provider = googleProvider();
    if (!provider) {
      return htmlResponse("Not found", "<p>Google sign-in is not configured.</p>", 404);
    }
    if (!secureCookies) {
      return htmlResponse("HTTPS required", "<p>Google sign-in requires HTTPS.</p>", 400);
    }
    const clearCookie = transientCookieHeader(googleOidcCookie, "", {
      path: transientCookiePath,
      maxAgeSeconds: 0,
      secure: secureCookies,
      sameSite: "None",
    });
    const stored = await unsealCookiePayload<{
      readonly state?: unknown;
      readonly nonce?: unknown;
      readonly returnTo?: unknown;
      readonly exp?: unknown;
    }>("takoserver:account-ssr:google-oidc:v1", cookieValue(request, googleOidcCookie));
    if (
      !stored ||
      typeof stored.state !== "string" ||
      typeof stored.nonce !== "string" ||
      typeof stored.returnTo !== "string" ||
      typeof stored.exp !== "number" ||
      !Number.isSafeInteger(stored.exp) ||
      nowMs() > stored.exp
    ) {
      return htmlResponse("Forbidden", "<p>Invalid or expired sign-in state.</p>", 403, [
        clearCookie,
      ]);
    }
    const params = await parseFormBodyRaw(request);
    if (!params) {
      return htmlResponse("Invalid request", "<p>Malformed OAuth callback body.</p>", 400);
    }
    const stateParam = uniqueParam(params, "state");
    const idTokenParam = uniqueParam(params, "id_token");
    const errorParam = uniqueParam(params, "error");
    const errorDescriptionParam = uniqueParam(params, "error_description");
    const issParam = uniqueParam(params, "iss");
    if (
      !stateParam.ok ||
      !stateParam.value ||
      !timingSafeEqualString(stateParam.value, stored.state)
    ) {
      return htmlResponse("Forbidden", "<p>Invalid sign-in state.</p>", 403);
    }
    if (!idTokenParam.ok || !errorParam.ok || !errorDescriptionParam.ok || !issParam.ok) {
      return htmlResponse("Invalid request", "<p>Malformed OAuth callback body.</p>", 400, [
        clearCookie,
      ]);
    }
    if (issParam.value !== null && issParam.value !== GOOGLE_ORIGIN) {
      return htmlResponse("Forbidden", "<p>Invalid OAuth issuer.</p>", 403, [clearCookie]);
    }
    if (errorParam.value) {
      return htmlResponse(
        "Sign-in failed",
        '<p>Google sign-in was cancelled or refused. <a href="/account/signin">Try again</a>.</p>',
        400,
        [clearCookie],
      );
    }
    const idToken = idTokenParam.value ?? "";
    if (!idToken) {
      return htmlResponse("Sign-in failed", "<p>Missing Google ID token.</p>", 401, [clearCookie]);
    }
    try {
      const { sessionToken } = await options.accounts.signIn({
        provider: "google",
        method: "oidc",
        assertion: idToken,
        nonce: stored.nonce,
        audience: publicOrigin,
      });
      const returnTo = sanitizeReturnTo(stored.returnTo, publicOrigin);
      const cookies = [
        sessionCookieHeader(sessionToken, secureCookies),
        clearCookie,
        ...(secureCookies ? [clearSharedSessionCookieHeader()] : []),
      ];
      return redirectResponse(returnTo, cookies);
    } catch {
      return htmlResponse("Sign-in failed", "<p>Google ID token verification failed.</p>", 401, [
        clearCookie,
      ]);
    }
  }

  async function dispatch(request: Request, url: URL): Promise<Response | null> {
    switch (url.pathname) {
      case "/account":
        if (request.method !== "GET") return methodNotAllowed("GET");
        return await handleAccountGet(request, url);
      case "/account/signin":
        if (request.method === "GET") return await handleSignInGet(request, url);
        if (request.method === "POST") return await handleSignInPost(request, url);
        return methodNotAllowed("GET, POST");
      case "/account/signout":
        if (request.method !== "POST") return methodNotAllowed("POST");
        return await handleSignOutPost(request, url);
      case "/account/organizations":
        if (request.method !== "POST") return methodNotAllowed("POST");
        return await handleCreateOrganizationPost(request, url);
      case "/account/sessions/revoke":
        if (request.method !== "POST") return methodNotAllowed("POST");
        return await handleRevokeSessionPost(request, url);
      case "/account/sessions/revoke-all":
        if (request.method !== "POST") return methodNotAllowed("POST");
        return await handleRevokeAllSessionsPost(request, url);
      case "/account/api-keys/revoke":
        if (request.method !== "POST") return methodNotAllowed("POST");
        return await handleRevokeApiKeyPost(request, url);
      case "/account/billing/checkout":
        if (request.method !== "POST") return methodNotAllowed("POST");
        return await handleBillingCheckoutPost(request, url);
      case "/account/billing/checkout/verify":
        if (request.method !== "POST") return methodNotAllowed("POST");
        return await handleBillingCheckoutVerifyPost(request, url);
      case "/account/billing/portal":
        if (request.method !== "POST") return methodNotAllowed("POST");
        return await handleBillingPortalPost(request, url);
      case "/auth/takos-id/login":
        if (request.method !== "GET") return methodNotAllowed("GET");
        return await handleTakosIdLoginGet(request, url);
      case "/auth/takos-id/callback":
        if (request.method !== "GET") return methodNotAllowed("GET");
        return await handleTakosIdCallbackGet(request, url);
      case "/auth/google/login":
        if (request.method !== "GET") return methodNotAllowed("GET");
        return await handleGoogleLoginGet(request, url);
      case "/auth/google/callback":
        if (request.method !== "POST") return methodNotAllowed("POST");
        return await handleGoogleCallbackPost(request, url);
      default:
        return null;
    }
  }

  return {
    async fetchOrNull(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      try {
        return await dispatch(request, url);
      } catch {
        return htmlResponse("Account temporarily unavailable", "<p>Try again shortly.</p>", 503);
      }
    },
  };
}
