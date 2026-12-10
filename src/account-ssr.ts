import {
  type Accounts,
  type Actor,
  AuthError,
  createSingleUseCredentials,
  type IdentityProvider,
  type IdentityProviderDescriptor,
  type Organization,
  PersonalOrganizationError,
} from "./auth.ts";
import {
  type BillingConfig,
  type FreeCreditEligibility,
  type FreeCreditProvider,
  selectCurrentBillingConfig,
} from "./billing-config.ts";
import { CONSOLE_STYLES_CSS, takoMarkSvg } from "./console-styles.ts";
import { GITHUB_AUTHORIZE_URL, GithubIdentityError } from "./github-identity.ts";
import { base64UrlDecode, base64UrlEncode } from "./json.ts";
import type { FundingSettlementVerifier, Ledger } from "./ledger.ts";
import { minorToMicros } from "./money.ts";
import type { OrgBilling, WalletCreditBreakdown } from "./org-billing.ts";
import type { Checkout } from "./payment-checkout-port.ts";
import type { PaymentEvents } from "./payment-events.ts";
import { type Clock, type Sql, SqlError } from "./ports.ts";
import { HTTP_SESSION_COOKIE, sessionCookieName } from "./request-authorization.ts";
import { readBoundedRequestBody } from "./request-body.ts";
import { isTransientSqlUnavailable } from "./sql-error.ts";
import {
  type BillingPortal,
  isValidStripeCustomerId,
  StripeSettlementError,
  validateBillingPortalSessionUrl,
  validateStripeCheckoutSessionUrl,
} from "./stripe-settlement.ts";
import type {
  Allowance,
  BillingSummary,
  Discovery,
  Operation,
  Page,
  Resource,
  UsageRecord,
} from "./takoform-v1/index.ts";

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

export interface TakoformV1AccountSettlementConsole {
  getBillingSummary(
    principal: TakoformV1LoginSessionPrincipal,
    query?: {
      readonly periodStart?: string;
      readonly periodEnd?: string;
      readonly latestReceiptsLimit?: number;
    },
  ): Promise<BillingSummary>;
  listAllowances(
    principal: TakoformV1LoginSessionPrincipal,
    query?: {
      readonly status?: Allowance["status"];
      readonly limit?: number;
      readonly cursor?: string;
    },
  ): Promise<Page<Allowance>>;
  listAllowanceUsage(
    principal: TakoformV1LoginSessionPrincipal,
    allowanceId: string,
    query?: {
      readonly resourceUid?: string;
      readonly limit?: number;
      readonly cursor?: string;
    },
  ): Promise<Page<UsageRecord>>;
  openAllowance?(
    principal: TakoformV1LoginSessionPrincipal,
    input: {
      readonly maxAmount: string;
      readonly window: "utc-month" | "standing";
    },
  ): Promise<Allowance | null>;
  closeAllowance(
    principal: TakoformV1LoginSessionPrincipal,
    allowanceId: string,
  ): Promise<{ readonly status: 200 | 202; readonly allowance: Allowance }>;
  reconcileFreeTierRollover?(principal: TakoformV1LoginSessionPrincipal): Promise<number>;
}

export interface TakoformV1WorkerLogEntry {
  readonly at: string;
  readonly handler: "fetch" | "queue" | "scheduled";
  readonly status: number | null;
  readonly durationMs: number | null;
  readonly level: "info" | "warn" | "error";
  readonly message: string;
}

export interface TakoformV1AccountConsole {
  readonly basePath: string;
  readonly discovery: Discovery;
  readonly forms: readonly string[];
  listResources(
    principal: TakoformV1LoginSessionPrincipal,
    query?: {
      readonly form?: string;
      readonly phase?: Resource["phase"];
      readonly limit?: number;
      readonly cursor?: string;
    },
  ): Promise<Page<Resource>>;
  getResource?(principal: TakoformV1LoginSessionPrincipal, uid: string): Promise<Resource | null>;
  listOperations(
    principal: TakoformV1LoginSessionPrincipal,
    query?: {
      readonly resourceUid?: string;
      readonly status?: Operation["status"];
      readonly limit?: number;
      readonly cursor?: string;
    },
  ): Promise<Page<Operation>>;
  listWorkerLogs?(
    principal: string,
    workerUid: string,
    limit: number,
  ): Promise<readonly TakoformV1WorkerLogEntry[]>;
  readonly settlement?: TakoformV1AccountSettlementConsole;
}

export interface CreateAccountSsrOptions {
  readonly publicOrigin: string;
  readonly signingKey: Uint8Array;
  readonly sql: Sql;
  readonly accounts: Accounts;
  readonly identityProviders: readonly IdentityProviderDescriptor[];
  readonly maxOrganizationsPerPrincipal?: number;
  readonly ledger: Ledger;
  readonly orgBilling?: OrgBilling;
  readonly billingConfig?: BillingConfig;
  readonly settlement?: FundingSettlementVerifier;
  readonly checkout?: Checkout;
  readonly creditFunding?: PaymentEvents["creditFunding"];
  readonly hostedBilling?: boolean;
  readonly billingPortal?: BillingPortal;
  readonly takoformV1Sessions?: TakoformV1AccountSessions;
  readonly takoformV1Console?: TakoformV1AccountConsole;
  readonly clock?: Clock;
  readonly fetch?: (request: Request) => Promise<Response>;
}

export interface AccountSsrHandler {
  fetchOrNull(request: Request): Promise<Response | null>;
}

const STRICT_CSP =
  "default-src 'none'; style-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
const ACCOUNT_BILLING_CSP =
  "default-src 'none'; style-src 'self'; img-src 'self' data:; form-action 'self' https://checkout.stripe.com https://billing.stripe.com; base-uri 'none'; frame-ancestors 'none'";

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Cache-Control": "no-store",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": STRICT_CSP,
  // Keeps the exact same-origin Origin on browser form POSTs while stripping Referer cross-origin.
  "Referrer-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
};

const STYLES_HEADERS: Readonly<Record<string, string>> = {
  "Content-Type": "text/css; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "public, max-age=3600",
  "Referrer-Policy": "same-origin",
};

const FORM_MEDIA = /^application\/x-www-form-urlencoded(?:\s*;\s*charset=utf-8)?$/iu;
const MAX_FORM_BYTES = 16 * 1024;
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;
const CHECKOUT_SESSION_ID = /^cs_[A-Za-z0-9_]{1,240}$/u;
const TAKOFORM_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const DNS_HOSTNAME =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/iu;
const MODULE_WORKER_FORM = "https://edge.forms.takoform.com/forms/ModuleWorker/1.0.0/";
const WORKER_ENDPOINT_FORM = "https://edge.forms.takoform.com/forms/WorkerEndpoint/1.0.0/";
const WORKER_CUSTOM_DOMAIN_FORM = "https://edge.forms.takoform.com/forms/WorkerCustomDomain/1.0.0/";
const WORKER_LOGS_LIMIT = 50;
const WORKER_LOG_MESSAGE_MAX_CHARS = 500;
const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_ORIGIN = "https://accounts.google.com";

const SHARED_SESSION_COOKIE = "__Host-takoserver_shared_session";
const SIGNIN_CSRF_COOKIE_BASE = "takoserver_signin_csrf";
const TAKOS_ID_OIDC_COOKIE_BASE = "takoserver_oidc_takos_id";
const GOOGLE_OIDC_COOKIE_BASE = "takoserver_oidc_google";
const GITHUB_OAUTH_COOKIE_BASE = "takoserver_oauth_github";
const GITHUB_CALLBACK_PATH = "/auth/github/callback";

const PREAUTH_TTL_MS = 15 * 60 * 1000;
const OIDC_STATE_TTL_MS = 10 * 60 * 1000;

type ConsoleTab = "overview" | "resources" | "operations" | "billing" | "access";

const RESOURCE_PHASES: ReadonlySet<Resource["phase"]> = new Set([
  "pending",
  "idle",
  "deleting",
  "error",
]);
const OPERATION_STATUSES: ReadonlySet<Operation["status"]> = new Set([
  "pending",
  "succeeded",
  "failed",
]);

const NOTICES: Readonly<Record<string, string>> = {
  org_created: "Organization created.",
  session_revoked: "Login session revoked.",
  sessions_revoked: "All active login sessions revoked.",
  api_key_revoked: "API key revoked.",
  checkout_credited: "Payment verified and credited to your organization wallet.",
  allowance_created: "Allowance created.",
  allowance_closed: "Allowance close requested.",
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

/** Accepts only same-origin relative paths starting with `/`; returns `null` when unsafe. */
function parseSafeReturnTo(value: string, publicOrigin: string): string | null {
  if (value.length === 0 || value.length > 2048) {
    return null;
  }
  if (
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.startsWith("/\\") ||
    value.includes("\\") ||
    hasControlChar(value) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(value)
  ) {
    return null;
  }
  let resolved: URL;
  try {
    resolved = new URL(value, publicOrigin);
  } catch {
    return null;
  }
  if (resolved.origin !== publicOrigin) {
    return null;
  }
  if (!resolved.pathname.startsWith("/") || resolved.pathname.startsWith("//")) {
    return null;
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
    return null;
  }
  return `${resolved.pathname}${resolved.search}`;
}

/** Accepts only same-origin relative paths starting with `/`; defaults to `/account`. */
export function sanitizeReturnTo(value: string | null | undefined, publicOrigin: string): string {
  if (typeof value !== "string") {
    return "/account";
  }
  return parseSafeReturnTo(value, publicOrigin) ?? "/account";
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

type UiLang = "en" | "ja";

function resolveUiLang(request: Request, url: URL): UiLang {
  const queryLang = url.searchParams.get("lang")?.trim().toLowerCase();
  if (queryLang === "ja") return "ja";
  if (queryLang === "en") return "en";
  const acceptLanguage = request.headers.get("accept-language");
  if (!acceptLanguage) return "en";
  let bestLang: UiLang = "en";
  let bestQ = -1;
  for (const part of acceptLanguage.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [rawTag, ...params] = trimmed.split(";");
    const tag = rawTag?.trim().toLowerCase() ?? "";
    let q = 1;
    for (const param of params) {
      const m = /^q=([0-9]+(?:\.[0-9]+)?)$/iu.exec(param.trim());
      if (m?.[1]) q = Number(m[1]);
    }
    if (!Number.isFinite(q) || q <= 0) continue;
    if (tag === "ja" || tag.startsWith("ja-")) {
      if (q > bestQ) {
        bestQ = q;
        bestLang = "ja";
      }
    } else if (tag === "en" || tag.startsWith("en-")) {
      if (q > bestQ) {
        bestQ = q;
        bestLang = "en";
      }
    }
  }
  return bestLang;
}

interface HtmlPageOptions {
  readonly layout?: "default" | "console" | "auth";
  readonly headerRightHtml?: string;
  readonly v1BasePath?: string;
  readonly hasSettlement?: boolean;
  readonly lang?: UiLang;
}

function htmlResponse(
  title: string,
  body: string,
  status = 200,
  extraCookies: readonly string[] = [],
  csp?: string,
  pageOptions: HtmlPageOptions = {},
): Response {
  const headers = new Headers(SECURITY_HEADERS);
  if (csp !== undefined) headers.set("Content-Security-Policy", csp);
  headers.set("Content-Type", "text/html; charset=utf-8");
  for (const cookie of extraCookies) headers.append("Set-Cookie", cookie);
  const layout = pageOptions.layout ?? "default";
  const lang = pageOptions.lang ?? "en";
  const v1BasePath = pageOptions.v1BasePath ?? "/takoform/v1";
  const headerRight = pageOptions.headerRightHtml
    ? `<div class="top-right">${pageOptions.headerRightHtml}</div>`
    : "";
  const header =
    `<header class="top">` +
    `<div class="top-left">` +
    `<a class="brand-icon" href="/" aria-hidden="true" tabindex="-1">${takoMarkSvg(26)}</a>` +
    `<nav aria-label="Takoserver"><a href="/">Takoserver</a><a href="/#deploy">Deploy</a><a href="/terms">Terms</a><a href="/privacy">Privacy</a><a href="/account">Account</a></nav>` +
    `</div>` +
    `${headerRight}` +
    `</header>`;
  const main =
    layout === "console"
      ? `<main id="main" tabindex="-1">${body}</main>`
      : layout === "auth"
        ? `<main id="main" tabindex="-1" class="auth-main"><section class="auth-card"><div class="auth-card-head">${takoMarkSvg(30)}<h1>${escapeHtml(title)}</h1></div>${body}</section></main>`
        : `<main id="main" tabindex="-1" class="auth-main"><section class="auth-card"><div class="auth-card-head">${takoMarkSvg(28)}<h1>${escapeHtml(title)}</h1></div>${body}</section></main>`;
  const footer =
    `<footer class="console-footer">` +
    `<span class="footer-brand">takoserver</span>` +
    `<nav class="footer-links" aria-label="Links">` +
    `<a href="/.well-known/takoform">Discovery</a>` +
    `<a href="${escapeHtml(v1BasePath)}/forms">Forms</a>` +
    (pageOptions.hasSettlement
      ? `<a href="${escapeHtml(v1BasePath)}/offerings">Offerings</a>`
      : "") +
    `<a href="/terms">Terms</a>` +
    `<a href="/privacy">Privacy</a>` +
    `<a href="/payment-methods/org-wallet/1.0.0">Org Wallet Spec</a>` +
    `</nav></footer>`;
  return new Response(
    `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><link rel="icon" href="data:,"><link rel="stylesheet" href="/account/styles.css"><title>${escapeHtml(title)} | Takoserver</title></head><body><a class="skip" href="#main">Skip to content</a><div class="shell">${header}${main}${footer}</div></body></html>`,
    { status, headers },
  );
}

function stylesCssResponse(method: string): Response {
  return new Response(method === "HEAD" ? null : CONSOLE_STYLES_CSS, {
    status: 200,
    headers: STYLES_HEADERS,
  });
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

async function sha256PrefixedHex(value: string): Promise<`sha256:${string}`> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(value) as unknown as BufferSource),
  );
  return `sha256:${hexOf(digest)}`;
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

function problemStatus(error: unknown): number | null {
  if (typeof error !== "object" || error === null || !("status" in error)) return null;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" ? status : null;
}

function isNotFoundProblem(error: unknown): boolean {
  return problemStatus(error) === 404;
}

function isTransientUnavailableProblem(error: unknown): boolean {
  if (problemStatus(error) === 503) return true;
  if (error instanceof AggregateError) {
    return (
      error.errors.length > 0 && error.errors.every((inner) => isTransientUnavailableProblem(inner))
    );
  }
  return false;
}

function parseConsoleTab(raw: string | null): ConsoleTab {
  switch (raw) {
    case "resources":
    case "operations":
    case "billing":
    case "access":
      return raw;
    default:
      return "overview";
  }
}

function isIdentifierString(value: string): boolean {
  return TAKOFORM_IDENTIFIER.test(value);
}

function isValidDnsHostname(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 253 &&
    !value.endsWith(".") &&
    DNS_HOSTNAME.test(value)
  );
}

function isSafeHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return false;
  if (hasControlChar(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function shortFormName(formUrl: string): {
  readonly kind: string;
  readonly version: string | null;
} {
  const edge = /^https:\/\/edge\.forms\.takoform\.com\/forms\/([^/]+)\/([^/]+)\/?$/u.exec(formUrl);
  if (edge?.[1] && edge[2]) return { kind: edge[1], version: edge[2] };
  try {
    const parsed = new URL(formUrl);
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length >= 2) {
      return {
        kind: segments[segments.length - 2] ?? parsed.hostname,
        version: segments[segments.length - 1] ?? null,
      };
    }
    return { kind: segments[0] ?? parsed.hostname, version: null };
  } catch {
    return { kind: formUrl, version: null };
  }
}

function shortMeterName(meterUrl: string): string {
  const edge = /^https:\/\/edge\.forms\.takoform\.com\/meters\/([^/]+)\/([^/]+)\/?$/u.exec(
    meterUrl,
  );
  if (edge?.[1]) return edge[1];
  try {
    const parsed = new URL(meterUrl);
    const segments = parsed.pathname.split("/").filter(Boolean);
    return segments[segments.length - 2] ?? segments[0] ?? meterUrl;
  } catch {
    return meterUrl;
  }
}

function shortPaymentMethod(methodUrl: string): string {
  if (methodUrl === "https://takoserver.com/payment-methods/org-wallet/1.0.0") {
    return "Org Wallet";
  }
  if (methodUrl === "https://takoserver.com/payment-methods/stripe-checkout/1.0.0") {
    return "Stripe Checkout";
  }
  try {
    const parsed = new URL(methodUrl);
    const segments = parsed.pathname.split("/").filter(Boolean);
    return segments.slice(-2).join(" ") || parsed.hostname;
  } catch {
    return methodUrl;
  }
}

function badge(label: string, tone: "ok" | "warn" | "err" | "accent" | "muted" = "muted"): string {
  const cls = tone === "muted" ? "badge" : `badge badge-${tone}`;
  return `<span class="${cls}">${escapeHtml(label)}</span>`;
}

function phaseBadge(phase: Resource["phase"]): string {
  switch (phase) {
    case "idle":
      return badge("idle", "ok");
    case "pending":
      return badge("pending", "warn");
    case "deleting":
      return badge("deleting", "warn");
    case "error":
      return badge("error", "err");
  }
}

function operationStatusBadge(status: Operation["status"]): string {
  switch (status) {
    case "succeeded":
      return badge("succeeded", "ok");
    case "pending":
      return badge("pending", "warn");
    case "failed":
      return badge("failed", "err");
  }
}

function operationEffectBadge(effect: Operation["effect"]): string {
  switch (effect) {
    case "complete":
      return badge("complete", "ok");
    case "partial":
      return badge("partial", "warn");
    case "unknown":
      return badge("unknown", "warn");
    case "none":
      return badge("none", "muted");
  }
}

function allowanceStatusBadge(status: Allowance["status"]): string {
  switch (status) {
    case "active":
      return badge("active", "ok");
    case "pending":
    case "closing":
      return badge(status, "warn");
    case "exhausted":
      return badge("exhausted", "err");
    case "closed":
      return badge("closed", "muted");
  }
}

function renderJsonPre(value: unknown): string {
  return `<pre class="json-pre">${escapeHtml(JSON.stringify(value, null, 2))}</pre>`;
}

function renderPrimaryOutput(resource: Resource): string {
  if (resource.form === WORKER_ENDPOINT_FORM || resource.form === WORKER_CUSTOM_DOMAIN_FORM) {
    const hostname = resource.output.hostname;
    if (isValidDnsHostname(hostname)) {
      const href = `https://${hostname}/`;
      return `<a class="ext-link" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(href)}</a>`;
    }
    const specHost = resource.spec.hostname;
    if (resource.form === WORKER_CUSTOM_DOMAIN_FORM && isValidDnsHostname(specHost)) {
      return `<span class="mono muted">${escapeHtml(specHost)} (pending)</span>`;
    }
    return `<span class="muted">-</span>`;
  }
  const scalarEntries = Object.entries(resource.output).filter(
    ([, val]) => typeof val === "string" || typeof val === "number" || typeof val === "boolean",
  );
  if (scalarEntries.length === 0) return `<span class="muted">-</span>`;
  return `<div class="cell-stack">${scalarEntries
    .slice(0, 2)
    .map(([key, val]) => {
      const text = String(val);
      const clipped = text.length > 48 ? `${text.slice(0, 45)}...` : text;
      return `<span class="mono"><span class="muted">${escapeHtml(key)}=</span>${escapeHtml(clipped)}</span>`;
    })
    .join("")}</div>`;
}

function accountHref(params: Readonly<Record<string, string | null | undefined>>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== null && value !== undefined && value !== "") {
      search.set(key, value);
    }
  }
  const qs = search.toString();
  return qs ? `/account?${qs}` : "/account";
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
  // Use __Host- (Path=/; Secure; HttpOnly; no Domain) so no sibling/same-site
  // tenant subdomain (e.g. *.apps.takoserver.com) can toss or shadow the state cookie.
  const githubOAuthCookie = secureCookies
    ? `__Host-${GITHUB_OAUTH_COOKIE_BASE}`
    : GITHUB_OAUTH_COOKIE_BASE;
  const transientCookiePath = "/";
  if (options.signingKey.byteLength < 32) {
    throw new TypeError("Account SSR requires a signing key of at least 32 bytes");
  }
  const clock = options.clock ?? (() => new Date());
  const nowMs = () => clock().getTime();
  const singleUse = createSingleUseCredentials(options.sql, clock);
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

  function passesOAuthCallbackReadGuard(request: Request, url: URL): boolean {
    if (url.origin !== publicOrigin) return false;
    if ((request.headers.get("host") ?? url.host) !== publicUrl.host) return false;
    const origin = request.headers.get("origin");
    if (origin !== null && origin !== "null" && origin !== publicOrigin) return false;
    const fetchSite = request.headers.get("sec-fetch-site");
    const isTopLevelDocumentNav =
      request.method === "GET" &&
      request.headers.get("sec-fetch-mode") === "navigate" &&
      request.headers.get("sec-fetch-dest") === "document";
    if (origin === "null") {
      // Safari/WebKit may send literal `Origin: null` after a cross-site OAuth consent
      // POST -> 302 -> GET redirect back to the callback URL. Legitimate external OAuth
      // callbacks are `cross-site` or `none`, never `same-site` from a sibling subdomain.
      const hasFetchMetadata =
        fetchSite !== null ||
        request.headers.get("sec-fetch-mode") !== null ||
        request.headers.get("sec-fetch-dest") !== null;
      if (!hasFetchMetadata) return request.method === "GET";
      return (
        isTopLevelDocumentNav &&
        (fetchSite === "same-origin" || fetchSite === "none" || fetchSite === "cross-site")
      );
    }
    if (fetchSite === null || fetchSite === "same-origin" || fetchSite === "none") return true;
    return origin === null && fetchSite === "cross-site" && isTopLevelDocumentNav;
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

  function githubProvider(): (IdentityProviderDescriptor & { readonly clientId: string }) | null {
    const provider = options.identityProviders.find(
      (item): item is IdentityProviderDescriptor & { clientId: string } =>
        item.id === "github" && item.method === "oauth" && typeof item.clientId === "string",
    );
    return provider ?? null;
  }

  const v1BasePath = options.takoformV1Console?.basePath || "/takoform/v1";
  const hasSettlement = Boolean(options.takoformV1Console?.settlement);
  const pageShell = (
    layout: HtmlPageOptions["layout"] = "default",
    headerRightHtml?: string,
    lang: UiLang = "en",
  ): HtmlPageOptions => ({
    layout,
    ...(headerRightHtml !== undefined ? { headerRightHtml } : {}),
    v1BasePath,
    hasSettlement,
    lang,
  });

  function v1PageLimit(desired: number): number {
    const max = options.takoformV1Console?.discovery.limits.maxPageSize ?? desired;
    return Math.max(1, Math.min(desired, max));
  }

  function activeFreeTierPolicy(): {
    readonly freeIncludedMinor: number;
    readonly eligibility: FreeCreditEligibility;
    readonly providers: readonly FreeCreditProvider[] | undefined;
    readonly isFreeTierOnly: boolean;
  } {
    if (!options.billingConfig) {
      return {
        freeIncludedMinor: 0,
        eligibility: "all",
        providers: undefined,
        isFreeTierOnly: false,
      };
    }
    const instant = clock().toISOString();
    const monthStart = `${instant.slice(0, 7)}-01T00:00:00.000Z`;
    const monthly = selectCurrentBillingConfig([options.billingConfig], monthStart);
    const current = selectCurrentBillingConfig([options.billingConfig], instant);
    const active =
      (monthly?.freeIncludedMinor ?? 0) === 0 &&
      current?.freeCreditMidMonthActivation === true &&
      current.freeCreditEligibility === "personal-org-only" &&
      current.freeIncludedMinor > 0
        ? current
        : monthly;
    const freeIncludedMinor = active?.freeIncludedMinor ?? 0;
    const eligibility: FreeCreditEligibility = active?.freeCreditEligibility ?? "all";
    const providers = eligibility === "personal-org-only" ? active?.freeCreditProviders : undefined;
    const isFreeTierOnly =
      !options.hostedBilling && options.checkout === undefined && freeIncludedMinor > 0;
    return { freeIncludedMinor, eligibility, providers, isFreeTierOnly };
  }

  async function tryEnsurePersonalOrganization(actor: Actor): Promise<Organization | null> {
    try {
      const { organization } = await options.accounts.createPersonalOrganization({ actor });
      return organization;
    } catch (error) {
      if (
        error instanceof PersonalOrganizationError ||
        (error instanceof AuthError && error.code === "permission_denied")
      ) {
        return null;
      }
      throw error;
    }
  }

  async function hasUnmappedLegacyOwnership(principalId: string): Promise<boolean> {
    const rows = await options.sql.query(
      `SELECT (
         EXISTS (SELECT 1 FROM orgs WHERE owner_principal_id = ?)
         OR EXISTS (
           SELECT 1 FROM org_memberships WHERE principal_id = ? AND role = 'owner'
         )
       ) AS has_ownership,
       EXISTS (
         SELECT 1 FROM personal_organizations WHERE principal_id = ?
       ) AS has_personal`,
      [principalId, principalId, principalId],
    );
    const row = rows[0];
    return Boolean(row && Number(row.has_ownership) !== 0 && Number(row.has_personal) === 0);
  }

  async function readPersonalOrganizationId(principalId: string): Promise<string | null> {
    try {
      const rows = await options.sql.query(
        "SELECT org_id FROM personal_organizations WHERE principal_id = ? LIMIT 1",
        [principalId],
      );
      return typeof rows[0]?.org_id === "string" ? rows[0].org_id : null;
    } catch (error) {
      if (error instanceof SqlError) return null;
      throw error;
    }
  }

  async function renderSignInPage(
    returnTo: string,
    optionsInput: {
      readonly status?: number;
      readonly errorMessage?: string;
      readonly lang?: UiLang;
    } = {},
  ): Promise<Response> {
    const lang: UiLang = optionsInput.lang ?? "en";
    const isJa = lang === "ja";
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
    const github = githubProvider();
    const operatorProviders = options.identityProviders.filter(
      (item) => item.method === "operator-assertion",
    );
    const operatorSelectProviders: readonly IdentityProvider[] =
      operatorProviders.length > 0
        ? operatorProviders.map((item) => item.id)
        : OPERATOR_PROVIDER_IDS;

    const freeTier = activeFreeTierPolicy();
    const encodedReturnTo = encodeURIComponent(returnTo);
    const switchBase = `/account/signin?returnTo=${escapeHtml(encodedReturnTo)}`;
    const langSwitcher =
      `<p class="secondary-text" aria-label="Language">` +
      (isJa
        ? `<a class="action-link" href="${switchBase}&amp;lang=en">English</a> / <strong>日本語</strong>`
        : `<strong>English</strong> / <a class="action-link" href="${switchBase}&amp;lang=ja">日本語</a>`) +
      `</p>`;
    const signInSubtitle = isJa
      ? freeTier.isFreeTierOnly
        ? `<p class="secondary-text">サインインして Takoserver の Organization 管理、個人向け毎月無料 USD クレジットの確認、Takoform v1 CLI ダイレクトログイン承認、API キー管理を行えます。OpenTofu（<code>takos-inc/edge</code>・<code>takos-inc/takoform</code>）または <code>takoform.com/v1</code> からそのままデプロイできます。</p>`
        : `<p class="secondary-text">サインインして Takoserver の Organization・USD ウォレット管理、Takoform v1 CLI ダイレクトログイン承認、API キー管理を行えます。</p>`
      : freeTier.isFreeTierOnly
        ? `<p class="secondary-text">Sign in to manage Takoserver organizations, view your monthly free USD wallet credit, approve Takoform v1 CLI Direct Login sessions, and manage API keys. Deploy this Host&apos;s advertised Edge Forms with OpenTofu (<code>takos-inc/edge</code> and <code>takos-inc/takoform</code>) or HTTP/JSON over <code>takoform.com/v1</code>.</p>`
        : !options.hostedBilling && options.checkout === undefined
          ? `<p class="secondary-text">Sign in to manage Takoserver organizations, view your shared USD organization wallet, approve Takoform v1 CLI Direct Login sessions, and manage API keys. Deploy this Host&apos;s advertised Edge Forms with OpenTofu (<code>takos-inc/edge</code> and <code>takos-inc/takoform</code>) or HTTP/JSON over <code>takoform.com/v1</code>.</p>`
          : `<p class="secondary-text">Sign in to manage Takoserver organizations, fund your shared USD organization wallet, approve Takoform v1 CLI Direct Login sessions, and manage API keys. Deploy this Host&apos;s advertised Edge Forms with OpenTofu (<code>takos-inc/edge</code> and <code>takos-inc/takoform</code>) or HTTP/JSON over <code>takoform.com/v1</code>.</p>`;
    const parts: string[] = [langSwitcher, signInSubtitle];
    if (freeTier.isFreeTierOnly) {
      const freeLabel = formatUsdMinor(freeTier.freeIncludedMinor);
      const scopeDetail = isJa
        ? freeTier.eligibility === "personal-org-only"
          ? `個人 Organization 向けに毎月 ${escapeHtml(freeLabel)} USD の無料クレジットがクレジットカード不要で付与されます。有料プランおよびウォレットチャージは順次提供予定です。`
          : `毎月 ${escapeHtml(freeLabel)} USD の無料クレジットがクレジットカード不要で付与されます。有料プランおよびウォレットチャージは順次提供予定です。`
        : freeTier.eligibility === "personal-org-only"
          ? `Monthly Free credit (${escapeHtml(freeLabel)} USD/month) is included for your personal organization with no credit card required. Paid plans and wallet top-ups are not enabled yet.`
          : `Monthly Free credit (${escapeHtml(freeLabel)} USD/month) is included with no credit card required. Paid plans and wallet top-ups are not enabled yet.`;
      parts.push(
        `<div class="banner banner-status" role="note"><strong>${escapeHtml(isJa ? `毎月 ${freeLabel} の無料クレジット付き` : `${freeLabel}/month Free credit included`)}</strong><p class="secondary-text">${scopeDetail}</p></div>`,
      );
    }
    if (optionsInput.errorMessage) {
      parts.push(
        `<div class="banner banner-error" role="alert"><strong>${escapeHtml(optionsInput.errorMessage)}</strong></div>`,
      );
    }
    if (takosId || google || github) {
      const providerLinks: string[] = [];
      if (takosId) {
        providerLinks.push(
          `<a class="pill primary full" href="/auth/takos-id/login?returnTo=${escapeHtml(encodedReturnTo)}">${isJa ? `${escapeHtml(takosId.displayName)} でサインイン` : `Sign in with ${escapeHtml(takosId.displayName)}`}</a>`,
        );
      }
      if (google) {
        providerLinks.push(
          `<a class="pill ${takosId ? "secondary" : "primary"} full" href="/auth/google/login?returnTo=${escapeHtml(encodedReturnTo)}">${isJa ? `${escapeHtml(google.displayName)} でサインイン` : `Sign in with ${escapeHtml(google.displayName)}`}</a>`,
        );
      }
      if (github) {
        providerLinks.push(
          `<a class="pill ${takosId || google ? "secondary" : "primary"} full" href="/auth/github/start?returnTo=${escapeHtml(encodedReturnTo)}">${isJa ? `${escapeHtml(github.displayName)} でサインイン` : `Sign in with ${escapeHtml(github.displayName)}`}</a>`,
        );
      }
      parts.push(`<div class="auth-providers">${providerLinks.join("")}</div>`);
    }

    parts.push(
      isJa
        ? `<p class="secondary-text">サインインすることで、<a class="action-link" href="/terms">利用規約</a>および<a class="action-link" href="/privacy">プライバシーポリシー</a>に同意したものとみなされます。</p>`
        : `<p class="secondary-text">By signing in, you agree to the <a class="action-link" href="/terms">Terms of Service</a> and <a class="action-link" href="/privacy">Privacy Policy</a>.</p>`,
    );

    const operatorFormHtml =
      `<form method="post" action="/account/signin">` +
      `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">` +
      `<input type="hidden" name="returnTo" value="${escapeHtml(returnTo)}">` +
      `<div class="field"><label class="field-label" for="signin-provider">${isJa ? "プロバイダー" : "Provider"}</label><select id="signin-provider" name="provider">${operatorSelectProviders
        .map((id) => `<option value="${escapeHtml(id)}">${escapeHtml(id)}</option>`)
        .join("")}</select></div>` +
      `<div class="field"><label class="field-label" for="signin-assertion">${isJa ? "アサーション" : "Assertion"}</label><textarea id="signin-assertion" name="assertion" rows="4" cols="64" required></textarea></div>` +
      `<div class="action-row"><button class="pill primary" type="submit">${isJa ? "サインイン" : "Sign in"}</button></div>` +
      `</form>`;

    if (operatorProviders.length > 0 || (!takosId && !google && !github)) {
      parts.push(
        `<section class="auth-divider"><h2>${isJa ? "オペレーターアサーション" : "Operator assertion"}</h2>${operatorFormHtml}</section>`,
      );
    }

    return htmlResponse(
      isJa ? "サインイン" : "Sign in",
      parts.join(""),
      optionsInput.status ?? 200,
      [cookie],
      undefined,
      pageShell("auth", undefined, lang),
    );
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

  async function readWalletCreditBreakdown(orgId: string): Promise<WalletCreditBreakdown | null> {
    if (!options.orgBilling) return null;
    const breakdown = await options.orgBilling.creditBreakdown(orgId);
    if (
      breakdown.freeAvailableMicros === 0 &&
      breakdown.subscriptionAvailableMicros === 0 &&
      breakdown.purchasedAvailableMicros === 0
    ) {
      return null;
    }
    return breakdown;
  }

  function renderCreditClassBreakdownHtml(breakdown: WalletCreditBreakdown): string {
    const rows: string[] = [];
    if (breakdown.freeAvailableMicros > 0) {
      rows.push(
        `<div class="kv-row"><dt>Monthly Free</dt><dd class="mono">${escapeHtml(formatUsdMicros(breakdown.freeAvailableMicros))}${breakdown.freeExpiresAt ? ` <span class="muted">(expires ${escapeHtml(breakdown.freeExpiresAt)})</span>` : ""}</dd></div>`,
      );
    }
    if (breakdown.subscriptionAvailableMicros > 0) {
      rows.push(
        `<div class="kv-row"><dt>Subscription</dt><dd class="mono">${escapeHtml(formatUsdMicros(breakdown.subscriptionAvailableMicros))}${breakdown.subscriptionExpiresAt ? ` <span class="muted">(expires ${escapeHtml(breakdown.subscriptionExpiresAt)})</span>` : ""}</dd></div>`,
      );
    }
    if (breakdown.purchasedAvailableMicros > 0) {
      rows.push(
        `<div class="kv-row"><dt>Purchased</dt><dd class="mono">${escapeHtml(formatUsdMicros(breakdown.purchasedAvailableMicros))}</dd></div>`,
      );
    }
    return rows.length > 0 ? `<dl class="kv-list">${rows.join("")}</dl>` : "";
  }

  async function renderWalletCard(input: {
    readonly orgId: string;
    readonly wallet: {
      readonly availableMicros: number;
      readonly settledMicros: number;
      readonly heldMicros: number;
    };
    readonly creditBreakdown?: WalletCreditBreakdown | null;
    readonly sessionBinding: string;
    readonly showFullLink: boolean;
    readonly isPersonalOrg: boolean;
    readonly principalProvider: IdentityProvider;
  }): Promise<string> {
    const {
      orgId,
      wallet,
      creditBreakdown,
      sessionBinding,
      showFullLink,
      isPersonalOrg,
      principalProvider,
    } = input;
    const billingParts: string[] = [
      `<p class="wallet-balance-line">Available balance: <strong>${escapeHtml(formatUsdMicros(wallet.availableMicros))}</strong> ` +
        `<span class="muted">(Settled: ${escapeHtml(formatUsdMicros(wallet.settledMicros))}, Held: ${escapeHtml(formatUsdMicros(wallet.heldMicros))})</span></p>`,
    ];
    if (creditBreakdown) {
      const breakdownHtml = renderCreditClassBreakdownHtml(creditBreakdown);
      if (breakdownHtml) billingParts.push(breakdownHtml);
    }

    const freeTier = activeFreeTierPolicy();
    const freeAmountLabel = formatUsdMinor(freeTier.freeIncludedMinor);
    const nonPersonalFreeNote =
      freeTier.freeIncludedMinor > 0 &&
      freeTier.eligibility === "personal-org-only" &&
      !isPersonalOrg;
    const providerEligibleForFree =
      freeTier.providers === undefined ||
      (freeTier.providers as readonly string[]).includes(principalProvider);

    const checkoutAvailable = !options.hostedBilling && options.checkout !== undefined;
    if (options.hostedBilling) {
      billingParts.push(
        `<p class="secondary-text">Wallet top-ups in Hosted billing mode use the Hosted billing continuation flow.</p>`,
      );
      if (nonPersonalFreeNote) {
        billingParts.push(
          `<p class="secondary-text">Monthly free credit (${escapeHtml(freeAmountLabel)} USD/month) applies only to your account&apos;s personal organization.</p>`,
        );
      }
    } else if (checkoutAvailable && options.checkout) {
      if (nonPersonalFreeNote) {
        billingParts.push(
          `<p class="secondary-text">Monthly free credit (${escapeHtml(freeAmountLabel)} USD/month) applies only to your account&apos;s personal organization.</p>`,
        );
      }
      const checkoutCsrf = await csrfFor(sessionBinding, "billing.checkout", orgId);
      const minLabel = formatUsdMinor(options.checkout.bounds.minimumMinor);
      const maxLabel = formatUsdMinor(options.checkout.bounds.maximumMinor);
      const defaultUsd = formatUsdMinor(
        Math.min(
          Math.max(1000, options.checkout.bounds.minimumMinor),
          options.checkout.bounds.maximumMinor,
        ),
      ).slice(1);
      billingParts.push(
        `<form class="form-row" method="post" action="/account/billing/checkout">` +
          `<input type="hidden" name="organizationId" value="${escapeHtml(orgId)}">` +
          `<input type="hidden" name="csrf" value="${escapeHtml(checkoutCsrf)}">` +
          `<label>Top up amount (USD, ${escapeHtml(minLabel)}–${escapeHtml(maxLabel)})` +
          `<input class="mono" name="amountUsd" type="text" value="${escapeHtml(defaultUsd)}" required></label>` +
          `<button class="pill primary sm" type="submit">Top up via Stripe Checkout</button>` +
          `</form>`,
      );
    } else if (freeTier.isFreeTierOnly) {
      if (nonPersonalFreeNote) {
        billingParts.push(
          `<p class="secondary-text">Monthly free credit (${escapeHtml(freeAmountLabel)} USD/month) applies only to your account&apos;s personal organization.</p>`,
          `<p class="secondary-text">Paid plans and wallet top-ups are not enabled yet.</p>`,
        );
      } else if (freeTier.eligibility === "personal-org-only" && !providerEligibleForFree) {
        billingParts.push(
          `<p class="secondary-text">Monthly free credit (${escapeHtml(freeAmountLabel)} USD/month) applies to eligible personal organizations. Paid plans and wallet top-ups are not enabled yet.</p>`,
        );
      } else {
        billingParts.push(
          `<p class="secondary-text">Monthly Free credit (${escapeHtml(freeAmountLabel)} USD/month) is included${freeTier.eligibility === "personal-org-only" ? " for your personal organization" : ""} with no credit card required. Paid plans and wallet top-ups are not enabled yet.</p>`,
        );
      }
    } else if (nonPersonalFreeNote) {
      billingParts.push(
        `<p class="secondary-text">Monthly free credit (${escapeHtml(freeAmountLabel)} USD/month) applies only to your account&apos;s personal organization.</p>`,
      );
    }

    if (options.billingPortal) {
      const customerId = await readStripeCustomerId(options.sql, orgId);
      if (customerId) {
        const portalCsrf = await csrfFor(sessionBinding, "billing.portal", orgId);
        billingParts.push(
          `<form class="action-row" method="post" action="/account/billing/portal">` +
            `<input type="hidden" name="organizationId" value="${escapeHtml(orgId)}">` +
            `<input type="hidden" name="csrf" value="${escapeHtml(portalCsrf)}">` +
            `<button class="pill secondary sm" type="submit">Manage billing in Stripe Portal</button>` +
            `</form>`,
        );
      }
    }

    const headAction = showFullLink
      ? `<a class="action-link" href="${escapeHtml(accountHref({ org: orgId, tab: "billing" }))}">Billing &amp; allowances &rarr;</a>`
      : `<a class="action-link" href="/payment-methods/org-wallet/1.0.0">Org Wallet spec</a>`;
    return (
      `<section class="panel">` +
      `<div class="panel-head"><h2>Wallet &amp; Billing</h2>${headAction}</div>` +
      `${billingParts.join("")}` +
      `</section>`
    );
  }

  async function renderSessionsCard(input: {
    readonly orgId: string;
    readonly v1Principal: TakoformV1LoginSessionPrincipal;
    readonly sessionBinding: string;
    readonly preloadedSessions?: readonly TakoformV1LoginSessionView[];
  }): Promise<string> {
    if (!options.takoformV1Sessions?.loginEnabled) return "";
    const items =
      input.preloadedSessions ??
      (await options.takoformV1Sessions.listLoginSessions(input.v1Principal)).items;
    const revokeOneCsrf = await csrfFor(input.sessionBinding, "sessions.revoke", input.orgId);
    const revokeAllCsrf = await csrfFor(input.sessionBinding, "sessions.revoke-all", input.orgId);
    if (items.length === 0) {
      return (
        `<section class="panel">` +
        `<div class="panel-head"><h2>Active Takoform v1 Login Sessions</h2><a class="action-link" href="${escapeHtml(v1BasePath)}/login/approve">Approve device code</a></div>` +
        `<p class="secondary-text">No active login sessions.</p>` +
        `</section>`
      );
    }
    const rows = items
      .map(
        (item) =>
          `<tr>` +
          `<td><code>${escapeHtml(item.id)}</code></td>` +
          `<td>${escapeHtml(item.clientName ?? "Unnamed client")}</td>` +
          `<td class="mono">${escapeHtml(item.createdAt)}</td>` +
          `<td class="mono">${escapeHtml(item.lastUsedAt ?? "Never")}</td>` +
          `<td>` +
          `<form class="inline-form" method="post" action="/account/sessions/revoke">` +
          `<input type="hidden" name="organizationId" value="${escapeHtml(input.orgId)}">` +
          `<input type="hidden" name="sessionId" value="${escapeHtml(item.id)}">` +
          `<input type="hidden" name="csrf" value="${escapeHtml(revokeOneCsrf)}">` +
          `<button class="pill danger sm" type="submit">Revoke</button>` +
          `</form>` +
          `</td>` +
          `</tr>`,
      )
      .join("");
    const revokeAllForm =
      `<form class="action-row" method="post" action="/account/sessions/revoke-all">` +
      `<input type="hidden" name="organizationId" value="${escapeHtml(input.orgId)}">` +
      `<input type="hidden" name="csrf" value="${escapeHtml(revokeAllCsrf)}">` +
      `<button class="pill danger sm" type="submit">Revoke all sessions</button>` +
      `</form>`;
    return (
      `<section class="panel">` +
      `<div class="panel-head"><h2>Active Takoform v1 Login Sessions</h2><span class="badge">${items.length} active</span></div>` +
      `<div class="table-wrap"><table class="data-table"><thead><tr><th>Session ID</th><th>Client</th><th>Created</th><th>Last used</th><th>Action</th></tr></thead><tbody>${rows}</tbody></table></div>` +
      `${revokeAllForm}` +
      `</section>`
    );
  }

  async function renderApiKeysCard(input: {
    readonly orgId: string;
    readonly apiKeys: Awaited<ReturnType<Accounts["apiKeys"]>>;
    readonly sessionBinding: string;
  }): Promise<string> {
    const revokeKeyCsrf = await csrfFor(input.sessionBinding, "api-keys.revoke", input.orgId);
    if (input.apiKeys.length === 0) {
      return (
        `<section class="panel">` +
        `<div class="panel-head"><h2>Legacy Organization API Keys</h2></div>` +
        `<p class="secondary-text">No active API keys.</p>` +
        `</section>`
      );
    }
    const rows = input.apiKeys
      .map(
        (key) =>
          `<tr>` +
          `<td><strong>${escapeHtml(key.name)}</strong></td>` +
          `<td><code>${escapeHtml(key.id)}</code></td>` +
          `<td><div class="badge-group">${key.scopes.map((scope) => badge(scope)).join("")}</div></td>` +
          `<td class="mono">${escapeHtml(key.expiresAt)}</td>` +
          `<td>` +
          `<form class="inline-form" method="post" action="/account/api-keys/revoke">` +
          `<input type="hidden" name="organizationId" value="${escapeHtml(input.orgId)}">` +
          `<input type="hidden" name="apiKeyId" value="${escapeHtml(key.id)}">` +
          `<input type="hidden" name="csrf" value="${escapeHtml(revokeKeyCsrf)}">` +
          `<button class="pill danger sm" type="submit">Revoke</button>` +
          `</form>` +
          `</td>` +
          `</tr>`,
      )
      .join("");
    return (
      `<section class="panel">` +
      `<div class="panel-head"><h2>Legacy Organization API Keys</h2><span class="badge">${input.apiKeys.length} active</span></div>` +
      `<div class="table-wrap"><table class="data-table"><thead><tr><th>Name</th><th>Key ID</th><th>Scopes</th><th>Expires</th><th>Action</th></tr></thead><tbody>${rows}</tbody></table></div>` +
      `</section>`
    );
  }

  function renderOrganizationsCard(input: {
    readonly ownedOrgs: readonly Organization[];
    readonly selectedOrg: Organization | null;
    readonly personalOrgId: string | null;
    readonly safeReturnTo: string;
    readonly createOrgCsrf: string;
    readonly currentTab: ConsoleTab;
    readonly showDirectoryTable: boolean;
  }): string {
    const {
      ownedOrgs,
      selectedOrg,
      personalOrgId,
      safeReturnTo,
      createOrgCsrf,
      currentTab,
      showDirectoryTable,
    } = input;
    const returnToInput =
      safeReturnTo !== "/account"
        ? `<input type="hidden" name="returnTo" value="${escapeHtml(safeReturnTo)}">`
        : "";
    const tabInput =
      currentTab !== "overview"
        ? `<input type="hidden" name="tab" value="${escapeHtml(currentTab)}">`
        : "";
    const orgSelector =
      ownedOrgs.length > 0
        ? `<form class="form-row" method="get" action="/account">${tabInput}<label>Active organization<select name="org">${ownedOrgs
            .map(
              (org) =>
                `<option value="${escapeHtml(org.id)}"${org.id === selectedOrg?.id ? " selected" : ""}>${escapeHtml(org.name)}${org.id === personalOrgId ? " (Personal)" : ""} (${escapeHtml(org.id)})</option>`,
            )
            .join(
              "",
            )}</select></label><button class="pill secondary sm" type="submit">Select</button></form>`
        : `<p class="secondary-text">You do not own any organizations yet.</p>`;

    const directoryTable =
      showDirectoryTable && ownedOrgs.length > 0
        ? `<div class="table-wrap"><table class="data-table"><thead><tr><th>Organization</th><th>Organization ID</th><th>Takoform v1 Principal</th><th></th></tr></thead><tbody>${ownedOrgs
            .map(
              (org) =>
                `<tr>` +
                `<td><strong>${escapeHtml(org.name)}</strong>${org.id === personalOrgId ? ` ${badge("Personal", "ok")}` : ""}${org.id === selectedOrg?.id ? ` ${badge("active", "accent")}` : ""}</td>` +
                `<td><code>${escapeHtml(org.id)}</code></td>` +
                `<td><code>org:${escapeHtml(org.id)}</code></td>` +
                `<td><a class="action-link" href="${escapeHtml(accountHref({ org: org.id, tab: currentTab === "overview" ? null : currentTab }))}">Open</a></td>` +
                `</tr>`,
            )
            .join("")}</tbody></table></div>`
        : "";

    const maxOrganizationsPerPrincipal = options.maxOrganizationsPerPrincipal;
    const orgLimitReached =
      maxOrganizationsPerPrincipal !== undefined &&
      ownedOrgs.length >= maxOrganizationsPerPrincipal;
    const createOrgSection = orgLimitReached
      ? `<p class="secondary-text">Organization limit reached (${ownedOrgs.length} / ${maxOrganizationsPerPrincipal}).</p>`
      : `<form class="form-row" method="post" action="/account/organizations">` +
        `<input type="hidden" name="csrf" value="${escapeHtml(createOrgCsrf)}">` +
        returnToInput +
        `<label>New organization name<input name="name" type="text" required maxlength="128" placeholder="my-org"></label>` +
        `<button class="pill primary sm" type="submit">Create organization</button>` +
        `</form>`;

    return (
      `<section class="panel">` +
      `<div class="panel-head"><h2>Organizations</h2><span class="panel-head-sub">${ownedOrgs.length} owned</span></div>` +
      `${directoryTable}${orgSelector}${createOrgSection}` +
      `</section>`
    );
  }

  function renderEndpointsQuickstartCard(): string {
    const v1Console = options.takoformV1Console;
    const advertisedForms = v1Console?.forms ?? [];
    const formChips =
      advertisedForms.length > 0
        ? `<div class="form-chips">${advertisedForms
            .map((formUrl) => {
              const { kind, version } = shortFormName(formUrl);
              return `<code title="${escapeHtml(formUrl)}">${escapeHtml(version ? `${kind} ${version}` : kind)}</code>`;
            })
            .join("")}</div>`
        : `<p class="secondary-text">Takoform v1 is not enabled on this Host.</p>`;
    const quickstartHcl =
      `terraform {\n` +
      `  required_providers {\n` +
      `    edge     = { source = "takos-inc/edge" }\n` +
      `    takoform = { source = "takos-inc/takoform" }\n` +
      `  }\n` +
      `}\n\n` +
      `provider "edge" {\n` +
      `  endpoint = "${publicOrigin}"\n` +
      `}`;
    const cliSnippet =
      `export TAKOFORM_ENDPOINT="${publicOrigin}"\n` +
      `export TAKOFORM_TOKEN="<approved-direct-login-token>"\n` +
      `export TAKOFORM_ALLOWANCE_ID="<active-allowance-id>"\n` +
      `tofu init && tofu apply`;
    return (
      `<section class="panel">` +
      `<div class="panel-head"><h2>Live Endpoints &amp; Quickstart</h2>${badge("takoform.com/v1", "accent")}</div>` +
      `<dl class="kv-list">` +
      `<div class="kv-row"><dt>Host Origin</dt><dd><code>${escapeHtml(publicOrigin)}</code></dd></div>` +
      `<div class="kv-row"><dt>API Root</dt><dd><code>${escapeHtml(publicOrigin)}${escapeHtml(v1BasePath)}</code></dd></div>` +
      `<div class="kv-row"><dt>Discovery</dt><dd><a class="action-link mono" href="/.well-known/takoform">GET /.well-known/takoform</a></dd></div>` +
      `<div class="kv-row"><dt>Catalog</dt><dd><a class="action-link mono" href="${escapeHtml(v1BasePath)}/forms">GET ${escapeHtml(v1BasePath)}/forms</a>${hasSettlement ? ` &middot; <a class="action-link mono" href="${escapeHtml(v1BasePath)}/offerings">GET ${escapeHtml(v1BasePath)}/offerings</a>` : ""}</dd></div>` +
      `</dl>` +
      `<pre><span class="code-file">main.tf</span>${escapeHtml(quickstartHcl)}</pre>` +
      `<pre><span class="code-file">shell</span>${escapeHtml(cliSnippet)}</pre>` +
      `${formChips}` +
      `</section>`
    );
  }

  function renderRecentOperationsCard(orgId: string, operations: readonly Operation[]): string {
    const allHref = accountHref({ org: orgId, tab: "operations" });
    if (operations.length === 0) {
      return (
        `<section class="panel">` +
        `<div class="panel-head"><h2>Recent Operations</h2><a class="action-link" href="${escapeHtml(allHref)}">View all &rarr;</a></div>` +
        `<div class="empty-state"><strong>No operations recorded yet</strong><p>Deploy a resource with OpenTofu (<code>takos-inc/edge</code> or <code>takos-inc/takoform</code>) to see live operation state here.</p></div>` +
        `</section>`
      );
    }
    const rows = operations
      .map((op) => {
        const resOpsHref = accountHref({ org: orgId, tab: "operations", resource: op.resourceUid });
        return (
          `<tr>` +
          `<td><div class="cell-stack"><span>${badge(op.action)}</span><code class="cell-sub">${escapeHtml(op.id)}</code></div></td>` +
          `<td><a class="action-link mono" href="${escapeHtml(resOpsHref)}">${escapeHtml(op.resourceUid)}</a></td>` +
          `<td><div class="badge-group">${operationStatusBadge(op.status)}${operationEffectBadge(op.effect)}${op.reconciling ? badge("reconciling", "warn") : ""}</div></td>` +
          `<td class="mono">g${op.generation}</td>` +
          `<td class="mono">${escapeHtml(op.updatedAt)}</td>` +
          `</tr>`
        );
      })
      .join("");
    return (
      `<section class="panel">` +
      `<div class="panel-head"><h2>Recent Operations</h2><a class="action-link" href="${escapeHtml(allHref)}">View all &rarr;</a></div>` +
      `<div class="table-wrap"><table class="data-table"><thead><tr><th>Action</th><th>Resource</th><th>Status</th><th>Gen</th><th>Updated</th></tr></thead><tbody>${rows}</tbody></table></div>` +
      `</section>`
    );
  }

  function sanitizeWorkerLogMessage(message: string): string {
    const parts: string[] = [];
    let prevControl = false;
    for (const ch of message) {
      const code = ch.codePointAt(0) ?? 0;
      if (code <= 0x1f || code === 0x7f) {
        if (!prevControl) parts.push(" ");
        prevControl = true;
      } else {
        parts.push(ch);
        prevControl = false;
      }
    }
    const cleaned = parts.join("").trim();
    const chars = Array.from(cleaned);
    if (chars.length <= WORKER_LOG_MESSAGE_MAX_CHARS) return cleaned;
    return `${chars.slice(0, WORKER_LOG_MESSAGE_MAX_CHARS).join("")}...`;
  }

  function workerLogLevelBadge(level: TakoformV1WorkerLogEntry["level"]): string {
    if (level === "error") return badge("error", "err");
    if (level === "warn") return badge("warn", "warn");
    return badge("info", "ok");
  }

  async function renderResourcesTab(input: {
    readonly orgId: string;
    readonly v1Principal: TakoformV1LoginSessionPrincipal;
    readonly url: URL;
    readonly warnings: string[];
  }): Promise<string> {
    const { orgId, v1Principal, url, warnings } = input;
    const v1Console = options.takoformV1Console;
    if (!v1Console) {
      return `<div class="empty-state"><strong>Takoform v1 is not enabled on this Host.</strong><p>Configure Takoform v1 to inspect live resources here.</p></div>`;
    }

    const rawForm = url.searchParams.get("form")?.trim() ?? "";
    const rawPhase = url.searchParams.get("phase")?.trim() ?? "";
    const rawCursor = url.searchParams.get("cursor")?.trim() ?? "";
    const rawLogs = url.searchParams.get("logs")?.trim() ?? "";

    let formFilter: string | undefined;
    if (rawForm) {
      if (isSafeHttpsUrl(rawForm)) {
        formFilter = rawForm;
      } else {
        warnings.push("Ignored invalid Form filter.");
      }
    }
    let phaseFilter: Resource["phase"] | undefined;
    if (rawPhase) {
      if (RESOURCE_PHASES.has(rawPhase as Resource["phase"])) {
        phaseFilter = rawPhase as Resource["phase"];
      } else {
        warnings.push("Ignored invalid phase filter.");
      }
    }

    const baseQuery = {
      limit: v1PageLimit(25),
      ...(formFilter !== undefined ? { form: formFilter } : {}),
      ...(phaseFilter !== undefined ? { phase: phaseFilter } : {}),
    };
    let page: Page<Resource>;
    let usedCursor = rawCursor;
    try {
      page = await v1Console.listResources(v1Principal, {
        ...baseQuery,
        ...(rawCursor ? { cursor: rawCursor } : {}),
      });
    } catch (error) {
      if (problemStatus(error) === 400 && rawCursor) {
        warnings.push("Pagination cursor expired or invalid. Showing the first page.");
        usedCursor = "";
        page = await v1Console.listResources(v1Principal, baseQuery);
      } else if (problemStatus(error) === 400 && formFilter) {
        warnings.push("Invalid Form URL filter. Showing all Forms.");
        formFilter = undefined;
        usedCursor = "";
        page = await v1Console.listResources(v1Principal, {
          limit: v1PageLimit(25),
          ...(phaseFilter !== undefined ? { phase: phaseFilter } : {}),
        });
      } else {
        throw error;
      }
    }

    let workerLogsPanelHtml = "";
    if (rawLogs) {
      if (!v1Console.listWorkerLogs) {
        warnings.push("Worker runtime logs are not enabled on this Host.");
      } else if (!TAKOFORM_IDENTIFIER.test(rawLogs)) {
        warnings.push("Ignored invalid Worker logs filter.");
      } else {
        let targetWorker: Resource | null = page.items.find((item) => item.uid === rawLogs) ?? null;
        if (!targetWorker) {
          if (v1Console.getResource) {
            try {
              targetWorker = await v1Console.getResource(v1Principal, rawLogs);
            } catch (error) {
              if (problemStatus(error) !== 404) throw error;
            }
          } else {
            const workersPage = await v1Console.listResources(v1Principal, {
              form: MODULE_WORKER_FORM,
              limit: v1PageLimit(50),
            });
            targetWorker = workersPage.items.find((item) => item.uid === rawLogs) ?? null;
          }
        }
        if (!targetWorker || targetWorker.form !== MODULE_WORKER_FORM) {
          warnings.push("Worker not found in this organization.");
        } else {
          let logEntries: readonly TakoformV1WorkerLogEntry[] | null = null;
          try {
            logEntries = await v1Console.listWorkerLogs(
              v1Principal.principal,
              targetWorker.uid,
              WORKER_LOGS_LIMIT,
            );
          } catch {
            warnings.push("Worker runtime logs are temporarily unavailable.");
          }
          if (logEntries !== null) {
            const closeLogsHref = accountHref({
              org: orgId,
              tab: "resources",
              form: formFilter,
              phase: phaseFilter,
              cursor: usedCursor || null,
            });
            const refreshLogsHref = accountHref({
              org: orgId,
              tab: "resources",
              form: formFilter,
              phase: phaseFilter,
              cursor: usedCursor || null,
              logs: targetWorker.uid,
            });
            const logsContent =
              logEntries.length === 0
                ? `<div class="empty-state"><strong>No recent runtime logs recorded.</strong><p>Invoke this Worker to see recent fetch, queue, and scheduled execution logs here.</p></div>`
                : `<div class="table-wrap"><table class="data-table"><thead><tr><th>Timestamp</th><th>Handler</th><th>Status</th><th>Duration</th><th>Level</th><th>Message</th></tr></thead><tbody>${logEntries
                    .map((entry) => {
                      const statusText =
                        entry.status === null
                          ? `<span class="muted">-</span>`
                          : escapeHtml(String(entry.status));
                      const durationText =
                        entry.durationMs === null
                          ? `<span class="muted">-</span>`
                          : escapeHtml(`${entry.durationMs} ms`);
                      const messageText = sanitizeWorkerLogMessage(entry.message);
                      return (
                        `<tr>` +
                        `<td class="mono">${escapeHtml(entry.at)}</td>` +
                        `<td>${badge(entry.handler)}</td>` +
                        `<td class="mono">${statusText}</td>` +
                        `<td class="mono">${durationText}</td>` +
                        `<td>${workerLogLevelBadge(entry.level)}</td>` +
                        `<td>${messageText ? `<code>${escapeHtml(messageText)}</code>` : `<span class="muted">-</span>`}</td>` +
                        `</tr>`
                      );
                    })
                    .join("")}</tbody></table></div>`;
            workerLogsPanelHtml =
              `<section class="panel">` +
              `<div class="panel-head"><h2>Worker Runtime Logs: ${escapeHtml(targetWorker.name)}</h2>` +
              `<div class="badge-group"><code>${escapeHtml(targetWorker.uid)}</code>` +
              `<a class="pill secondary sm" href="${escapeHtml(refreshLogsHref)}">Refresh</a>` +
              `<a class="pill secondary sm" href="${escapeHtml(closeLogsHref)}">Close</a></div></div>` +
              `${logsContent}` +
              `</section>`;
          }
        }
      }
    }

    const formOptions = Array.from(
      new Set([...v1Console.forms, ...(formFilter ? [formFilter] : [])]),
    );
    const filterBar =
      `<form class="filter-bar" method="get" action="/account">` +
      `<input type="hidden" name="org" value="${escapeHtml(orgId)}">` +
      `<input type="hidden" name="tab" value="resources">` +
      `<label>Form<select name="form"><option value="">All Forms</option>${formOptions
        .map((formUrl) => {
          const { kind, version } = shortFormName(formUrl);
          const label = version ? `${kind} (${version})` : kind;
          return `<option value="${escapeHtml(formUrl)}"${formUrl === formFilter ? " selected" : ""}>${escapeHtml(label)}</option>`;
        })
        .join("")}</select></label>` +
      `<label>Phase<select name="phase"><option value="">All phases</option>${(
        ["idle", "pending", "deleting", "error"] as const
      )
        .map(
          (phase) =>
            `<option value="${phase}"${phase === phaseFilter ? " selected" : ""}>${phase}</option>`,
        )
        .join("")}</select></label>` +
      `<button class="pill primary sm" type="submit">Filter</button>` +
      `<a class="pill secondary sm" href="${escapeHtml(accountHref({ org: orgId, tab: "resources" }))}">Reset</a>` +
      `</form>`;

    if (page.items.length === 0) {
      const hasFilters = Boolean(formFilter || phaseFilter);
      return (
        `${filterBar}` +
        `${workerLogsPanelHtml}` +
        `<div class="empty-state">` +
        `<strong>${hasFilters ? "No resources match the current filter." : "No Takoform v1 resources yet."}</strong>` +
        `<p>${
          hasFilters
            ? `Try clearing the active filters or switching organizations.`
            : `Deploy resources to <code>${escapeHtml(publicOrigin)}${escapeHtml(v1BasePath)}</code> with OpenTofu to inspect them here.`
        }</p>` +
        `</div>`
      );
    }

    const rows = page.items
      .map((resource) => {
        const { kind, version } = shortFormName(resource.form);
        const ready = resource.observed.ready;
        const readyBadge =
          ready === true ? badge("ready", "ok") : ready === false ? badge("not ready", "warn") : "";
        const pausedBadge = resource.settlement?.paused ? badge("paused", "warn") : "";
        const exitBadge = resource.settlement?.exitDeadline ? badge("exit grace", "warn") : "";
        const opsHref = accountHref({ org: orgId, tab: "operations", resource: resource.uid });
        const logsHref =
          v1Console.listWorkerLogs && resource.form === MODULE_WORKER_FORM
            ? accountHref({
                org: orgId,
                tab: "resources",
                form: formFilter,
                phase: phaseFilter,
                cursor: usedCursor || null,
                logs: resource.uid,
              })
            : null;

        const inspectParts: string[] = [
          `<dl class="kv-list">` +
            `<div class="kv-row"><dt>Form URL</dt><dd><code>${escapeHtml(resource.form)}</code></dd></div>` +
            `<div class="kv-row"><dt>Created</dt><dd class="mono">${escapeHtml(resource.createdAt)}</dd></div>` +
            `<div class="kv-row"><dt>Observed At</dt><dd class="mono">${escapeHtml(resource.observedAt ?? "Never")}</dd></div>` +
            `<div class="kv-row"><dt>Last Op</dt><dd><a class="action-link mono" href="${escapeHtml(opsHref)}">${escapeHtml(resource.lastOperation)}</a></dd></div>` +
            `</dl>`,
          `<div class="drawer-section-label">Observed</div>${renderJsonPre(resource.observed)}`,
          `<div class="drawer-section-label">Output</div>${renderJsonPre(resource.output)}`,
        ];
        if (resource.lastError) {
          inspectParts.push(
            `<div class="drawer-section-label">Last Error</div>` +
              `<div class="banner banner-error">` +
              `<div><strong>${escapeHtml(resource.lastError.code)}</strong> (${escapeHtml(resource.lastError.action)}, effect: ${escapeHtml(resource.lastError.effect)})</div>` +
              `<p>${escapeHtml(resource.lastError.message)}</p>` +
              `<p class="mono muted">${escapeHtml(resource.lastError.at)}</p>` +
              `</div>`,
          );
        }
        if (resource.settlement) {
          inspectParts.push(
            `<div class="drawer-section-label">Settlement</div>` +
              `<dl class="kv-list">` +
              `<div class="kv-row"><dt>Offering</dt><dd><code>${escapeHtml(resource.settlement.offering.id)}</code> @ <code>${escapeHtml(resource.settlement.offering.revision)}</code></dd></div>` +
              `<div class="kv-row"><dt>Allowance</dt><dd>${resource.settlement.allowanceId ? `<code>${escapeHtml(resource.settlement.allowanceId)}</code>` : `<span class="muted">None (free)</span>`}</dd></div>` +
              `<div class="kv-row"><dt>Exit Grace</dt><dd class="mono">${resource.settlement.exitGraceSeconds}s${resource.settlement.exitDeadline ? ` (deadline: ${escapeHtml(resource.settlement.exitDeadline)})` : ""}</dd></div>` +
              `<div class="kv-row"><dt>Paused</dt><dd>${resource.settlement.paused ? "true" : "false"}</dd></div>` +
              `</dl>`,
          );
        }

        return (
          `<tr>` +
          `<td><div class="cell-stack"><span>${badge(kind, "accent")}</span>${version ? `<span class="cell-sub mono">${escapeHtml(version)}</span>` : ""}</div></td>` +
          `<td><div class="cell-stack"><strong>${escapeHtml(resource.name)}</strong><code>${escapeHtml(resource.uid)}</code>${resource.clientReference ? `<span class="cell-sub">ref: ${escapeHtml(resource.clientReference)}</span>` : ""}</div></td>` +
          `<td><div class="badge-group">${phaseBadge(resource.phase)}${readyBadge}${pausedBadge}${exitBadge}</div></td>` +
          `<td>${renderPrimaryOutput(resource)}</td>` +
          `<td class="mono"><div class="cell-stack"><span>g${resource.generation}</span>${resource.confirmed && resource.confirmed.generation !== resource.generation ? `<span class="cell-sub">conf g${resource.confirmed.generation}</span>` : ""}</div></td>` +
          `<td>` +
          `<div class="cell-stack">` +
          `<details class="drawer"><summary>Inspect</summary><div class="drawer-body">${inspectParts.join("")}</div></details>` +
          `<a class="action-link" href="${escapeHtml(opsHref)}">Operations &rarr;</a>` +
          (logsHref
            ? `<a class="action-link" href="${escapeHtml(logsHref)}">Logs &rarr;</a>`
            : "") +
          `</div>` +
          `</td>` +
          `</tr>`
        );
      })
      .join("");

    const firstHref = accountHref({
      org: orgId,
      tab: "resources",
      form: formFilter,
      phase: phaseFilter,
    });
    const nextHref = page.nextCursor
      ? accountHref({
          org: orgId,
          tab: "resources",
          form: formFilter,
          phase: phaseFilter,
          cursor: page.nextCursor,
        })
      : null;
    const pager =
      `<div class="pager">` +
      `<span>Showing ${page.items.length} resource${page.items.length === 1 ? "" : "s"}</span>` +
      `<div class="pager-links">` +
      (usedCursor
        ? `<a class="pill secondary sm" href="${escapeHtml(firstHref)}">&larr; First page</a>`
        : "") +
      (nextHref
        ? `<a class="pill secondary sm" href="${escapeHtml(nextHref)}">Next page &rarr;</a>`
        : "") +
      `</div></div>`;

    return (
      `${filterBar}` +
      `${workerLogsPanelHtml}` +
      `<div class="table-wrap"><table class="data-table"><thead><tr><th>Form</th><th>Resource</th><th>Phase &amp; Ready</th><th>Primary Output</th><th>Gen</th><th>Inspect</th></tr></thead><tbody>${rows}</tbody></table></div>` +
      `${pager}`
    );
  }

  async function renderOperationsTab(input: {
    readonly orgId: string;
    readonly v1Principal: TakoformV1LoginSessionPrincipal;
    readonly url: URL;
    readonly warnings: string[];
  }): Promise<string> {
    const { orgId, v1Principal, url, warnings } = input;
    const v1Console = options.takoformV1Console;
    if (!v1Console) {
      return `<div class="empty-state"><strong>Takoform v1 is not enabled on this Host.</strong><p>Configure Takoform v1 to inspect operation timelines here.</p></div>`;
    }

    const rawResource = url.searchParams.get("resource")?.trim() ?? "";
    const rawStatus = url.searchParams.get("status")?.trim() ?? "";
    const rawCursor = url.searchParams.get("cursor")?.trim() ?? "";

    let resourceFilter: string | undefined;
    if (rawResource) {
      if (isIdentifierString(rawResource)) {
        resourceFilter = rawResource;
      } else {
        warnings.push("Ignored invalid resource UID filter.");
      }
    }
    let statusFilter: Operation["status"] | undefined;
    if (rawStatus) {
      if (OPERATION_STATUSES.has(rawStatus as Operation["status"])) {
        statusFilter = rawStatus as Operation["status"];
      } else {
        warnings.push("Ignored invalid status filter.");
      }
    }

    const baseQuery = {
      limit: v1PageLimit(25),
      ...(resourceFilter !== undefined ? { resourceUid: resourceFilter } : {}),
      ...(statusFilter !== undefined ? { status: statusFilter } : {}),
    };
    let page: Page<Operation>;
    let usedCursor = rawCursor;
    try {
      page = await v1Console.listOperations(v1Principal, {
        ...baseQuery,
        ...(rawCursor ? { cursor: rawCursor } : {}),
      });
    } catch (error) {
      if (problemStatus(error) === 400 && rawCursor) {
        warnings.push("Pagination cursor expired or invalid. Showing the first page.");
        usedCursor = "";
        page = await v1Console.listOperations(v1Principal, baseQuery);
      } else {
        throw error;
      }
    }

    const filterBar =
      `<form class="filter-bar" method="get" action="/account">` +
      `<input type="hidden" name="org" value="${escapeHtml(orgId)}">` +
      `<input type="hidden" name="tab" value="operations">` +
      `<label>Resource UID<input class="mono" name="resource" type="text" value="${escapeHtml(resourceFilter ?? "")}" placeholder="resource-uid"></label>` +
      `<label>Status<select name="status"><option value="">All statuses</option>${(
        ["pending", "succeeded", "failed"] as const
      )
        .map(
          (status) =>
            `<option value="${status}"${status === statusFilter ? " selected" : ""}>${status}</option>`,
        )
        .join("")}</select></label>` +
      `<button class="pill primary sm" type="submit">Filter</button>` +
      `<a class="pill secondary sm" href="${escapeHtml(accountHref({ org: orgId, tab: "operations" }))}">Reset</a>` +
      `</form>`;

    if (page.items.length === 0) {
      const hasFilters = Boolean(resourceFilter || statusFilter);
      return (
        `${filterBar}` +
        `<div class="empty-state">` +
        `<strong>${hasFilters ? "No operations match the current filter." : "No operations recorded yet."}</strong>` +
        `<p>${hasFilters ? "Try clearing the active filters." : "Operations appear here whenever resources are created, updated, or deleted."}</p>` +
        `</div>`
      );
    }

    const rows = page.items
      .map((op) => {
        const resHref = accountHref({ org: orgId, tab: "operations", resource: op.resourceUid });
        const detailBlocks: string[] = [];
        if (op.error) {
          detailBlocks.push(
            `<div class="banner banner-error">` +
              `<div><strong>${escapeHtml(op.error.code)}</strong></div>` +
              `<p>${escapeHtml(op.error.message)}</p>` +
              `</div>`,
          );
        }
        if (op.settlement) {
          detailBlocks.push(
            `<dl class="kv-list">` +
              `<div class="kv-row"><dt>Allowance</dt><dd><code>${escapeHtml(op.settlement.allowanceId)}</code></dd></div>` +
              `<div class="kv-row"><dt>Hold</dt><dd class="mono">${escapeHtml(op.settlement.holdAmount)} (${escapeHtml(op.settlement.status)})</dd></div>` +
              `</dl>`,
          );
        }
        const diagnostics =
          detailBlocks.length > 0
            ? `<details class="drawer"><summary>${op.error ? "Error diagnostics" : "Settlement hold"}</summary><div class="drawer-body">${detailBlocks.join("")}</div></details>`
            : `<span class="muted">-</span>`;
        return (
          `<tr>` +
          `<td><div class="cell-stack"><span>${badge(op.action)}</span><code class="cell-sub">${escapeHtml(op.id)}</code></div></td>` +
          `<td><a class="action-link mono" href="${escapeHtml(resHref)}">${escapeHtml(op.resourceUid)}</a></td>` +
          `<td><div class="badge-group">${operationStatusBadge(op.status)}${operationEffectBadge(op.effect)}${op.reconciling ? badge("reconciling", "warn") : ""}</div></td>` +
          `<td class="mono">g${op.generation}</td>` +
          `<td class="mono"><div class="cell-stack"><span>${escapeHtml(op.createdAt)}</span><span class="cell-sub">upd ${escapeHtml(op.updatedAt)}</span></div></td>` +
          `<td>${diagnostics}</td>` +
          `</tr>`
        );
      })
      .join("");

    const firstHref = accountHref({
      org: orgId,
      tab: "operations",
      resource: resourceFilter,
      status: statusFilter,
    });
    const nextHref = page.nextCursor
      ? accountHref({
          org: orgId,
          tab: "operations",
          resource: resourceFilter,
          status: statusFilter,
          cursor: page.nextCursor,
        })
      : null;
    const pager =
      `<div class="pager">` +
      `<span>Showing ${page.items.length} operation${page.items.length === 1 ? "" : "s"}</span>` +
      `<div class="pager-links">` +
      (usedCursor
        ? `<a class="pill secondary sm" href="${escapeHtml(firstHref)}">&larr; First page</a>`
        : "") +
      (nextHref
        ? `<a class="pill secondary sm" href="${escapeHtml(nextHref)}">Next page &rarr;</a>`
        : "") +
      `</div></div>`;

    return (
      `${filterBar}` +
      `<div class="table-wrap"><table class="data-table"><thead><tr><th>Action &amp; ID</th><th>Resource</th><th>Status &amp; Effect</th><th>Gen</th><th>Timestamps</th><th>Diagnostics</th></tr></thead><tbody>${rows}</tbody></table></div>` +
      `${pager}`
    );
  }

  async function renderBillingTab(input: {
    readonly orgId: string;
    readonly wallet: {
      readonly availableMicros: number;
      readonly settledMicros: number;
      readonly heldMicros: number;
    };
    readonly creditBreakdown?: WalletCreditBreakdown | null;
    readonly v1Principal: TakoformV1LoginSessionPrincipal;
    readonly sessionBinding: string;
    readonly isPersonalOrg: boolean;
    readonly principalProvider: IdentityProvider;
    readonly url: URL;
    readonly warnings: string[];
  }): Promise<string> {
    const {
      orgId,
      wallet,
      creditBreakdown,
      v1Principal,
      sessionBinding,
      isPersonalOrg,
      principalProvider,
      url,
      warnings,
    } = input;
    const parts: string[] = [
      await renderWalletCard({
        orgId,
        wallet,
        creditBreakdown: creditBreakdown ?? null,
        sessionBinding,
        showFullLink: false,
        isPersonalOrg,
        principalProvider,
      }),
    ];

    const v1Settlement = options.takoformV1Console?.settlement;
    if (!v1Settlement) {
      parts.push(
        `<section class="panel"><div class="panel-head"><h2>Takoform v1 Settlement</h2></div><p class="secondary-text">Takoform v1 Settlement is not enabled on this Host.</p></section>`,
      );
      return `<div class="stack">${parts.join("")}</div>`;
    }

    let summary: BillingSummary | null = null;
    try {
      summary = await v1Settlement.getBillingSummary(v1Principal);
    } catch (error) {
      if (problemStatus(error) === 503) {
        warnings.push("Takoform v1 billing reconciliation is in progress. Refresh shortly.");
      } else {
        throw error;
      }
    }

    if (summary) {
      const currencyRows =
        summary.currencies.length > 0
          ? `<div class="table-wrap"><table class="data-table"><thead><tr><th>Asset</th><th>Estimated Spend</th><th>Billed Spend</th><th>Available Balance</th><th>Active Allowances</th></tr></thead><tbody>${summary.currencies
              .map(
                (entry) =>
                  `<tr>` +
                  `<td><code>${escapeHtml(entry.asset)}</code></td>` +
                  `<td class="mono">${escapeHtml(entry.estimatedSpend)}</td>` +
                  `<td class="mono">${escapeHtml(entry.billedSpend)}</td>` +
                  `<td class="mono"><strong>${escapeHtml(entry.availableBalance)}</strong></td>` +
                  `<td class="mono">${entry.activeAllowances}</td>` +
                  `</tr>`,
              )
              .join("")}</tbody></table></div>`
          : `<p class="secondary-text">No settlement activity recorded for this billing period.</p>`;

      parts.push(
        `<section class="panel">` +
          `<div class="panel-head"><h2>Takoform v1 Billing Summary</h2><span class="panel-head-sub mono">${escapeHtml(summary.periodStart)} &ndash; ${escapeHtml(summary.periodEnd)}</span></div>` +
          `${currencyRows}` +
          `<p class="cell-sub mono">As of ${escapeHtml(summary.asOf)}</p>` +
          `</section>`,
      );
    }

    const rawCursor = url.searchParams.get("cursor")?.trim() ?? "";
    let usedCursor = rawCursor;
    let allowancesPage: Page<Allowance> | null = null;
    try {
      allowancesPage = await v1Settlement.listAllowances(v1Principal, {
        limit: v1PageLimit(20),
        ...(rawCursor ? { cursor: rawCursor } : {}),
      });
    } catch (error) {
      if (problemStatus(error) === 400 && rawCursor) {
        warnings.push("Allowance pagination cursor expired or invalid. Showing the first page.");
        usedCursor = "";
        allowancesPage = await v1Settlement.listAllowances(v1Principal, {
          limit: v1PageLimit(20),
        });
      } else if (problemStatus(error) === 503) {
        warnings.push("Allowances are temporarily reconciling. Refresh shortly.");
      } else {
        throw error;
      }
    }

    if (allowancesPage) {
      const createAllowanceFormHtml = v1Settlement.openAllowance
        ? await (async () => {
            const createCsrf = await csrfFor(
              sessionBinding,
              "takoform-v1.allowances.create",
              orgId,
            );
            const defaultAmount =
              wallet.availableMicros >= 1_500_000
                ? "1.50"
                : wallet.availableMicros > 0
                  ? (wallet.availableMicros / 1_000_000).toFixed(2)
                  : "1.50";
            return (
              `<details class="drawer">` +
              `<summary class="pill primary sm">Create Allowance</summary>` +
              `<div class="drawer-body">` +
              `<form method="post" action="/account/takoform-v1/allowances">` +
              `<input type="hidden" name="organizationId" value="${escapeHtml(orgId)}">` +
              `<input type="hidden" name="csrf" value="${escapeHtml(createCsrf)}">` +
              `<div class="field"><label class="field-label" for="allowance-max-amount">Max amount (USD)</label><input id="allowance-max-amount" name="maxAmount" value="${escapeHtml(defaultAmount)}" pattern="^[0-9]+(?:\\.[0-9]{1,6})?$" required></div>` +
              `<div class="field"><label class="field-label" for="allowance-window">Window</label><select id="allowance-window" name="window"><option value="utc-month">Current UTC month (supports $1.50 free tier)</option><option value="standing">Standing (purchased balance only)</option></select></div>` +
              `<div class="action-row"><button class="pill primary sm" type="submit">Open allowance</button></div>` +
              `</form>` +
              `</div></details>`
            );
          })()
        : "";
      if (allowancesPage.items.length === 0) {
        parts.push(
          `<section class="panel"><div class="panel-head"><h2>Allowances</h2></div>${createAllowanceFormHtml}<p class="secondary-text">No allowances opened for this organization yet.</p></section>`,
        );
      } else {
        const usagePages = await Promise.all(
          allowancesPage.items.map((allowance) =>
            v1Settlement.listAllowanceUsage(v1Principal, allowance.id, {
              limit: v1PageLimit(10),
            }),
          ),
        );
        const closeCsrfs = await Promise.all(
          allowancesPage.items.map((allowance) =>
            csrfFor(sessionBinding, "takoform-v1.allowances.close", `${orgId}:${allowance.id}`),
          ),
        );

        const allowanceRows = allowancesPage.items
          .map((allowance, index) => {
            const usagePage = usagePages[index] ?? { items: [], nextCursor: null };
            const closeCsrf = closeCsrfs[index] ?? "";
            const canClose = allowance.status !== "closed" && allowance.status !== "closing";
            const windowLabel = allowance.windowExpiresAt
              ? `Expires ${allowance.windowExpiresAt}`
              : allowance.windowSeconds === null
                ? "Standing"
                : `${allowance.windowSeconds}s window`;

            const usageTableHtml =
              usagePage.items.length > 0
                ? `<div class="table-wrap"><table class="data-table"><thead><tr><th>Recorded</th><th>Kind</th><th>Resource</th><th>Meter / Component</th><th>Amount</th></tr></thead><tbody>${usagePage.items
                    .map(
                      (row) =>
                        `<tr>` +
                        `<td class="mono">${escapeHtml(row.recordedAt)}</td>` +
                        `<td>${badge(row.kind)}</td>` +
                        `<td><code>${escapeHtml(row.resourceUid)}</code></td>` +
                        `<td class="mono">${
                          row.kind === "metered"
                            ? `${escapeHtml(shortMeterName(row.meter))} &times; ${escapeHtml(row.quantity)}`
                            : `${escapeHtml(row.componentId)}`
                        }</td>` +
                        `<td class="mono">${escapeHtml(row.amount)} ${escapeHtml(row.asset)}</td>` +
                        `</tr>`,
                    )
                    .join("")}</tbody></table></div>`
                : `<p class="secondary-text">No usage records on this allowance.</p>`;

            const settlementDetails = allowance.settlement
              ? `<div class="drawer-section-label">Final Settlement</div>` +
                `<dl class="kv-list">` +
                `<div class="kv-row"><dt>Close Reason</dt><dd><code>${escapeHtml(allowance.settlement.closeReason)}</code></dd></div>` +
                `<div class="kv-row"><dt>Final / Billed</dt><dd class="mono">${escapeHtml(allowance.settlement.finalAmount)} / ${escapeHtml(allowance.settlement.billedAmount)} ${escapeHtml(allowance.asset)}</dd></div>` +
                `<div class="kv-row"><dt>Tax / Refunded</dt><dd class="mono">${escapeHtml(allowance.settlement.taxAmount)} / ${escapeHtml(allowance.settlement.refundedAmount)} ${escapeHtml(allowance.asset)}</dd></div>` +
                `<div class="kv-row"><dt>Settled At</dt><dd class="mono">${escapeHtml(allowance.settlement.settledAt)}</dd></div>` +
                `</dl>`
              : "";

            const receiptHref = isSafeHttpsUrl(allowance.settlement?.receiptUrl)
              ? allowance.settlement.receiptUrl
              : isSafeHttpsUrl(allowance.receiptUrl)
                ? allowance.receiptUrl
                : null;
            const actionHtml = canClose
              ? `<details class="drawer">` +
                `<summary class="pill danger sm">Close allowance</summary>` +
                `<div class="drawer-body">` +
                `<p class="secondary-text">Closing this allowance stops new charges and places bound apps into the 24-hour Exit Grace Period.</p>` +
                `<form method="post" action="/account/takoform-v1/allowances/${encodeURIComponent(allowance.id)}/close">` +
                `<input type="hidden" name="organizationId" value="${escapeHtml(orgId)}">` +
                `<input type="hidden" name="csrf" value="${escapeHtml(closeCsrf)}">` +
                `<div class="field"><label><input type="checkbox" name="confirmClose" value="yes" required> I understand bound apps will lose active funding</label></div>` +
                `<button class="pill danger sm" type="submit">Confirm close</button>` +
                `</form>` +
                `</div></details>`
              : receiptHref
                ? `<a class="action-link" href="${escapeHtml(receiptHref)}" target="_blank" rel="noopener noreferrer">Receipt &rarr;</a>`
                : `<span class="muted">-</span>`;

            return (
              `<tr>` +
              `<td><div class="cell-stack"><code>${escapeHtml(allowance.id)}</code><span class="cell-sub">${escapeHtml(shortPaymentMethod(allowance.method))} &middot; ${escapeHtml(allowance.billingModel)}</span>${allowance.clientReference ? `<span class="cell-sub">ref: ${escapeHtml(allowance.clientReference)}</span>` : ""}</div></td>` +
              `<td><div class="cell-stack"><div>${allowanceStatusBadge(allowance.status)}</div><span class="cell-sub mono">${escapeHtml(windowLabel)}</span>${allowance.failureMessage ? `<span class="cell-sub">${escapeHtml(allowance.failureMessage)}</span>` : ""}</div></td>` +
              `<td class="mono"><div class="cell-stack"><span>Avail: <strong>${escapeHtml(allowance.availableAmount)} ${escapeHtml(allowance.asset)}</strong></span><span class="cell-sub">Max ${escapeHtml(allowance.maxAmount)} &middot; Chg ${escapeHtml(allowance.chargedAmount)} &middot; Held ${escapeHtml(allowance.heldAmount)}</span></div></td>` +
              `<td><details class="drawer"><summary>Usage (${usagePage.items.length}${usagePage.nextCursor ? "+" : ""})</summary><div class="drawer-body">${usageTableHtml}${settlementDetails}</div></details></td>` +
              `<td>${actionHtml}</td>` +
              `</tr>`
            );
          })
          .join("");

        const firstHref = accountHref({ org: orgId, tab: "billing" });
        const nextHref = allowancesPage.nextCursor
          ? accountHref({ org: orgId, tab: "billing", cursor: allowancesPage.nextCursor })
          : null;
        const pager =
          usedCursor || nextHref
            ? `<div class="pager"><span>Showing ${allowancesPage.items.length} allowance${allowancesPage.items.length === 1 ? "" : "s"}</span><div class="pager-links">${usedCursor ? `<a class="pill secondary sm" href="${escapeHtml(firstHref)}">&larr; First page</a>` : ""}${nextHref ? `<a class="pill secondary sm" href="${escapeHtml(nextHref)}">Next page &rarr;</a>` : ""}</div></div>`
            : "";

        parts.push(
          `<section class="panel">` +
            `<div class="panel-head"><h2>Allowances</h2><span class="badge">${allowancesPage.items.length} shown</span></div>` +
            `${createAllowanceFormHtml}` +
            `<div class="table-wrap"><table class="data-table"><thead><tr><th>Allowance</th><th>Status &amp; Window</th><th>Amounts</th><th>Usage</th><th>Action</th></tr></thead><tbody>${allowanceRows}</tbody></table></div>` +
            `${pager}` +
            `</section>`,
        );
      }
    }

    if (summary) {
      const receiptContent =
        summary.latestReceipts.length > 0
          ? `<div class="table-wrap"><table class="data-table"><thead><tr><th>Issued</th><th>Kind</th><th>Receipt ID</th><th>Subtotal</th><th>Tax</th><th>Total</th><th>Link</th></tr></thead><tbody>${summary.latestReceipts
              .map((receipt) => {
                const safeUrl = isSafeHttpsUrl(receipt.url) ? receipt.url : null;
                return (
                  `<tr>` +
                  `<td class="mono">${escapeHtml(receipt.issuedAt)}</td>` +
                  `<td>${badge(receipt.kind)}</td>` +
                  `<td><code>${escapeHtml(receipt.id)}</code></td>` +
                  `<td class="mono">${escapeHtml(receipt.subtotal)} ${escapeHtml(receipt.asset)}</td>` +
                  `<td class="mono">${escapeHtml(receipt.taxAmount)} ${escapeHtml(receipt.asset)}</td>` +
                  `<td class="mono"><strong>${escapeHtml(receipt.total)} ${escapeHtml(receipt.asset)}</strong></td>` +
                  `<td>${safeUrl ? `<a class="action-link" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">Open &rarr;</a>` : `<span class="muted">-</span>`}</td>` +
                  `</tr>`
                );
              })
              .join("")}</tbody></table></div>`
          : `<p class="secondary-text">No settlement receipts issued yet.</p>`;

      parts.push(
        `<section class="panel">` +
          `<div class="panel-head"><h2>Latest Receipts</h2><span class="badge">${summary.latestReceipts.length}</span></div>` +
          `${receiptContent}` +
          `</section>`,
      );
    }

    return `<div class="stack">${parts.join("")}</div>`;
  }

  async function renderAccessTab(input: {
    readonly orgId: string;
    readonly ownedOrgs: readonly Organization[];
    readonly selectedOrg: Organization;
    readonly personalOrgId: string | null;
    readonly v1Principal: TakoformV1LoginSessionPrincipal;
    readonly apiKeys: Awaited<ReturnType<Accounts["apiKeys"]>>;
    readonly sessionBinding: string;
    readonly safeReturnTo: string;
    readonly createOrgCsrf: string;
  }): Promise<string> {
    const cliEnvSnippet =
      `export TAKOFORM_ENDPOINT="${publicOrigin}"\n` +
      `export TAKOFORM_TOKEN="<approved-direct-login-token>"\n` +
      `export TAKOFORM_ALLOWANCE_ID="<active-allowance-id>"`;
    const cliAuthCard =
      `<section class="panel">` +
      `<div class="panel-head"><h2>OpenTofu &amp; CLI Authentication</h2>${options.takoformV1Sessions?.loginEnabled ? `<a class="pill secondary sm" href="${escapeHtml(v1BasePath)}/login/approve">Approve device login</a>` : ""}</div>` +
      `<p class="secondary-text">Authenticate OpenTofu (<code>takos-inc/edge</code> and <code>takos-inc/takoform</code>) or any <code>takoform.com/v1</code> client against organization <strong>${escapeHtml(input.selectedOrg.name)}</strong> (<code>org:${escapeHtml(input.orgId)}</code>).</p>` +
      `<dl class="kv-list">` +
      `<div class="kv-row"><dt>Endpoint</dt><dd><code>${escapeHtml(publicOrigin)}</code></dd></div>` +
      `<div class="kv-row"><dt>v1 Base URL</dt><dd><code>${escapeHtml(publicOrigin)}${escapeHtml(v1BasePath)}</code></dd></div>` +
      (options.takoformV1Sessions?.loginEnabled
        ? `<div class="kv-row"><dt>Direct Login</dt><dd><a class="action-link mono" href="${escapeHtml(v1BasePath)}/login/approve">${escapeHtml(publicOrigin)}${escapeHtml(v1BasePath)}/login/approve</a></dd></div>`
        : "") +
      `</dl>` +
      `<pre><span class="code-file">environment</span>${escapeHtml(cliEnvSnippet)}</pre>` +
      `</section>`;

    const sessionsCard = await renderSessionsCard({
      orgId: input.orgId,
      v1Principal: input.v1Principal,
      sessionBinding: input.sessionBinding,
    });
    const apiKeysCard = await renderApiKeysCard({
      orgId: input.orgId,
      apiKeys: input.apiKeys,
      sessionBinding: input.sessionBinding,
    });
    const orgsCard = renderOrganizationsCard({
      ownedOrgs: input.ownedOrgs,
      selectedOrg: input.selectedOrg,
      personalOrgId: input.personalOrgId,
      safeReturnTo: input.safeReturnTo,
      createOrgCsrf: input.createOrgCsrf,
      currentTab: "access",
      showDirectoryTable: true,
    });

    return `<div class="stack">${cliAuthCard}${sessionsCard}${apiKeysCard}${orgsCard}</div>`;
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

    let ownedOrgs = (await options.accounts.organizations(session.actor.principalId)).filter(
      (org) => org.ownerPrincipalId === session.actor.principalId,
    );
    let personalOrgId: string | null = null;
    if (
      ownedOrgs.length === 0 &&
      (principal.provider === "google" || principal.provider === "github")
    ) {
      const ensured = await tryEnsurePersonalOrganization(session.actor);
      if (ensured) {
        ownedOrgs = [ensured];
        personalOrgId = ensured.id;
      }
    }
    if (personalOrgId === null && ownedOrgs.length > 0) {
      personalOrgId = await readPersonalOrganizationId(session.actor.principalId);
    }
    const requestedOrgId = url.searchParams.get("org");
    let selectedOrg: Organization | null = null;
    if (requestedOrgId !== null && requestedOrgId !== "") {
      selectedOrg = ownedOrgs.find((org) => org.id === requestedOrgId) ?? null;
      if (!selectedOrg) {
        return htmlResponse("Forbidden", "<p>Organization not found or not owned by you.</p>", 403);
      }
    } else {
      selectedOrg = ownedOrgs.find((org) => org.id === personalOrgId) ?? ownedOrgs[0] ?? null;
    }
    if (selectedOrg) {
      const verifiedOrg = await requireOwnedOrganization(session.actor, selectedOrg.id);
      if (!verifiedOrg) {
        return htmlResponse("Forbidden", "<p>Organization not found or not owned by you.</p>", 403);
      }
      selectedOrg = verifiedOrg;
    }
    const isSelectedPersonalOrg = selectedOrg !== null && selectedOrg.id === personalOrgId;

    const activeTab = parseConsoleTab(url.searchParams.get("tab"));
    const banners: string[] = [];
    const warnings: string[] = [];
    const noticeCode = url.searchParams.get("notice");
    if (noticeCode && Object.hasOwn(NOTICES, noticeCode)) {
      const noticeMessage = NOTICES[noticeCode];
      if (noticeMessage) banners.push(noticeMessage);
    }

    const checkoutVerificationAvailable =
      options.settlement !== undefined &&
      (options.hostedBilling
        ? options.creditFunding !== undefined
        : options.checkout !== undefined);
    let checkoutConfirmationHtml = "";
    const checkoutParam = url.searchParams.get("checkout");
    if (checkoutParam === "cancelled") {
      banners.push("Checkout was cancelled. No charge was made.");
    } else if (checkoutParam !== null && CHECKOUT_SESSION_ID.test(checkoutParam)) {
      if (selectedOrg && checkoutVerificationAvailable) {
        const verifyCsrf = await csrfFor(
          session.sessionBinding,
          "billing.checkout.verify",
          selectedOrg.id,
        );
        checkoutConfirmationHtml =
          `<section class="panel panel-muted" aria-label="Verify Stripe Checkout payment">` +
          `<div class="panel-head"><h2>Verify Checkout Payment</h2>${badge("Action required", "warn")}</div>` +
          `<p>Confirm payment for Checkout session <code>${escapeHtml(checkoutParam)}</code> on organization <strong>${escapeHtml(selectedOrg.name)}</strong> (<code>${escapeHtml(selectedOrg.id)}</code>).</p>` +
          `<form class="action-row" method="post" action="/account/billing/checkout/verify">` +
          `<input type="hidden" name="organizationId" value="${escapeHtml(selectedOrg.id)}">` +
          `<input type="hidden" name="checkoutSessionId" value="${escapeHtml(checkoutParam)}">` +
          `<input type="hidden" name="csrf" value="${escapeHtml(verifyCsrf)}">` +
          `<button class="pill primary" type="submit">Confirm and credit payment</button>` +
          `</form></section>`;
      } else {
        banners.push("Payment verification is unavailable for this account.");
      }
    }

    const signoutCsrf = await csrfFor(session.sessionBinding, "signout", "");
    const createOrgCsrf = await csrfFor(session.sessionBinding, "organizations.create", "");

    const rawReturnTo = url.searchParams.get("returnTo");
    const safeReturnTo =
      rawReturnTo !== null ? sanitizeReturnTo(rawReturnTo, publicOrigin) : "/account";

    const headerOrgSwitcher =
      ownedOrgs.length > 0
        ? `<form class="org-switch" method="get" action="/account">${
            activeTab !== "overview"
              ? `<input type="hidden" name="tab" value="${escapeHtml(activeTab)}">`
              : ""
          }<select class="compact-select" name="org" aria-label="Active organization">${ownedOrgs
            .map(
              (org) =>
                `<option value="${escapeHtml(org.id)}"${org.id === selectedOrg?.id ? " selected" : ""}>${escapeHtml(org.name)}${org.id === personalOrgId ? " (Personal)" : ""}</option>`,
            )
            .join(
              "",
            )}</select><button class="pill secondary sm" type="submit">Switch</button></form>`
        : "";
    const headerRightHtml =
      `${headerOrgSwitcher}` +
      `<span class="user-chip" title="${escapeHtml(principal.id)}">${escapeHtml(principal.displayName)} <span class="muted">(${escapeHtml(principal.email)})</span></span>` +
      `<form class="inline-form" method="post" action="/account/signout">` +
      `<input type="hidden" name="csrf" value="${escapeHtml(signoutCsrf)}">` +
      `<button class="pill secondary sm" type="submit">Sign out</button>` +
      `</form>`;

    const tabDefinitions: readonly { readonly id: ConsoleTab; readonly label: string }[] = [
      { id: "overview", label: "Overview" },
      { id: "resources", label: "Resources" },
      { id: "operations", label: "Operations" },
      { id: "billing", label: "Billing & Usage" },
      { id: "access", label: "Access & CLI" },
    ];
    const tabBar =
      `<nav class="tabs" aria-label="Account console">` +
      tabDefinitions
        .map((item) => {
          const href = accountHref({
            org: selectedOrg?.id,
            tab: item.id === "overview" ? null : item.id,
          });
          return `<a class="tab" href="${escapeHtml(href)}"${item.id === activeTab ? ' aria-current="page"' : ""}>${escapeHtml(item.label)}</a>`;
        })
        .join("") +
      `</nav>`;

    const consoleHeading =
      `<div class="console-head">` +
      `<div>` +
      `<h1>${escapeHtml(selectedOrg ? selectedOrg.name : "Account")}</h1>` +
      `<p class="console-sub">${
        selectedOrg
          ? `${isSelectedPersonalOrg ? `${badge("Personal", "ok")}` : ""}<span>Organization <code>${escapeHtml(selectedOrg.id)}</code></span><span>Principal <code>org:${escapeHtml(selectedOrg.id)}</code></span><span>Signed in as ${escapeHtml(principal.displayName)} (${escapeHtml(principal.email)}) : <code>${escapeHtml(principal.id)}</code></span>`
          : `<span>${escapeHtml(principal.displayName)} (${escapeHtml(principal.email)}) : <code>${escapeHtml(principal.id)}</code></span>`
      }</p>` +
      `<p class="console-lede">Zero-JS developer console for Takoform v1 (<code>takoform.com/v1</code>). Deploy advertised Forms with OpenTofu (<code>takos-inc/edge</code> and <code>takos-inc/takoform</code>) or <code>${escapeHtml(v1BasePath)}</code>; review <a class="action-link" href="/terms">Terms &amp; Policy</a>.</p>` +
      `</div>` +
      `</div>`;

    let tabContentHtml = "";
    if (!selectedOrg) {
      const orgsCard = renderOrganizationsCard({
        ownedOrgs,
        selectedOrg: null,
        personalOrgId,
        safeReturnTo,
        createOrgCsrf,
        currentTab: activeTab,
        showDirectoryTable: false,
      });
      tabContentHtml = `<div class="stack">${orgsCard}${renderEndpointsQuickstartCard()}</div>`;
    } else {
      const orgId = selectedOrg.id;
      const v1Principal: TakoformV1LoginSessionPrincipal = {
        principal: `org:${orgId}`,
        actor: session.actor.principalId,
        label: selectedOrg.name,
        sessionId: `account-ssr:${session.sessionBinding}`,
      };
      if (options.takoformV1Console?.settlement?.reconcileFreeTierRollover) {
        try {
          await options.takoformV1Console.settlement.reconcileFreeTierRollover(v1Principal);
        } catch (error) {
          if (isTransientUnavailableProblem(error)) {
            warnings.push("Takoform v1 allowance rollover is in progress. Refresh shortly.");
          } else {
            throw error;
          }
        }
      }

      if (activeTab === "resources") {
        tabContentHtml = await renderResourcesTab({ orgId, v1Principal, url, warnings });
      } else if (activeTab === "operations") {
        tabContentHtml = await renderOperationsTab({ orgId, v1Principal, url, warnings });
      } else if (activeTab === "billing") {
        const wallet = options.orgBilling
          ? await options.orgBilling.wallet(orgId)
          : await options.ledger.wallet(orgId);
        const creditBreakdown = await readWalletCreditBreakdown(orgId);
        tabContentHtml = await renderBillingTab({
          orgId,
          wallet,
          creditBreakdown,
          v1Principal,
          sessionBinding: session.sessionBinding,
          isPersonalOrg: isSelectedPersonalOrg,
          principalProvider: principal.provider,
          url,
          warnings,
        });
      } else if (activeTab === "access") {
        const apiKeys = await options.accounts.apiKeys({
          actor: session.actor,
          organizationId: orgId,
        });
        tabContentHtml = await renderAccessTab({
          orgId,
          ownedOrgs,
          selectedOrg,
          personalOrgId,
          v1Principal,
          apiKeys,
          sessionBinding: session.sessionBinding,
          safeReturnTo,
          createOrgCsrf,
        });
      } else {
        // Overview tab (default `/account` and `/account?org=<id>`):
        // High-signal KPIs, endpoints/quickstart, recent ops, AND compact
        // management cards preserving every existing zero-JS workflow.
        const [wallet, apiKeys, sessionsPage, resourcesPage, recentOpsPage] = await Promise.all([
          options.orgBilling ? options.orgBilling.wallet(orgId) : options.ledger.wallet(orgId),
          options.accounts.apiKeys({ actor: session.actor, organizationId: orgId }),
          options.takoformV1Sessions?.loginEnabled
            ? options.takoformV1Sessions.listLoginSessions(v1Principal)
            : Promise.resolve(null),
          options.takoformV1Console
            ? options.takoformV1Console.listResources(v1Principal, { limit: v1PageLimit(50) })
            : Promise.resolve(null),
          options.takoformV1Console
            ? options.takoformV1Console.listOperations(v1Principal, { limit: v1PageLimit(5) })
            : Promise.resolve(null),
        ]);

        const resourceItems = resourcesPage?.items ?? [];
        const readyCount = resourceItems.filter((item) => item.observed.ready === true).length;
        const failedCount = resourceItems.filter((item) => item.phase === "error").length;
        const warnCount = resourceItems.filter(
          (item) =>
            item.phase === "pending" ||
            item.phase === "deleting" ||
            item.settlement?.paused === true ||
            Boolean(item.settlement?.exitDeadline),
        ).length;
        const resourceCountLabel = resourcesPage
          ? `${resourceItems.length}${resourcesPage.nextCursor ? "+" : ""}`
          : "-";
        const resourceSubParts: string[] = [];
        if (resourcesPage) {
          resourceSubParts.push(`${readyCount} ready`);
          if (failedCount > 0) resourceSubParts.push(badge(`${failedCount} error`, "err"));
          if (warnCount > 0) resourceSubParts.push(badge(`${warnCount} attention`, "warn"));
        } else {
          resourceSubParts.push("Takoform v1 disabled");
        }

        const sessionItems = sessionsPage?.items ?? [];
        const sessionCountLabel = options.takoformV1Sessions?.loginEnabled
          ? `${sessionItems.length}${sessionsPage?.nextCursor ? "+" : ""}`
          : "Disabled";
        const advertisedCount = options.takoformV1Console?.forms.length ?? 0;
        const creditBreakdown = await readWalletCreditBreakdown(orgId);
        const walletKpiParts: string[] = [
          `Settled ${escapeHtml(formatUsdMicros(wallet.settledMicros))} &middot; Held ${escapeHtml(formatUsdMicros(wallet.heldMicros))}`,
        ];
        if (
          creditBreakdown &&
          (creditBreakdown.freeAvailableMicros > 0 ||
            creditBreakdown.subscriptionAvailableMicros > 0)
        ) {
          if (creditBreakdown.freeAvailableMicros > 0) {
            walletKpiParts.push(
              badge(`Free ${formatUsdMicros(creditBreakdown.freeAvailableMicros)}`, "ok"),
            );
          }
          if (creditBreakdown.subscriptionAvailableMicros > 0) {
            walletKpiParts.push(
              badge(
                `Plan ${formatUsdMicros(creditBreakdown.subscriptionAvailableMicros)}`,
                "accent",
              ),
            );
          }
          if (creditBreakdown.purchasedAvailableMicros > 0) {
            walletKpiParts.push(
              badge(`Purchased ${formatUsdMicros(creditBreakdown.purchasedAvailableMicros)}`),
            );
          }
        }

        const kpiGrid =
          `<section class="kpi-grid" aria-label="Organization overview">` +
          `<div class="kpi-card"><span class="kpi-label">Active Resources</span><span class="kpi-value">${escapeHtml(resourceCountLabel)}</span><span class="kpi-sub">${resourceSubParts.join(" ")}</span><a class="kpi-link" href="${escapeHtml(accountHref({ org: orgId, tab: "resources" }))}">Inspect resources &rarr;</a></div>` +
          `<div class="kpi-card"><span class="kpi-label">Available Balance</span><span class="kpi-value">${escapeHtml(formatUsdMicros(wallet.availableMicros))}</span><span class="kpi-sub">${walletKpiParts.join(" ")}</span><a class="kpi-link" href="${escapeHtml(accountHref({ org: orgId, tab: "billing" }))}">Billing &amp; allowances &rarr;</a></div>` +
          `<div class="kpi-card"><span class="kpi-label">Active CLI Sessions</span><span class="kpi-value">${escapeHtml(sessionCountLabel)}</span><span class="kpi-sub">${apiKeys.length} legacy API key${apiKeys.length === 1 ? "" : "s"}</span><a class="kpi-link" href="${escapeHtml(accountHref({ org: orgId, tab: "access" }))}">Manage access &rarr;</a></div>` +
          `<div class="kpi-card"><span class="kpi-label">Advertised Forms</span><span class="kpi-value">${advertisedCount}</span><span class="kpi-sub"><code>takoform.com/v1</code></span><a class="kpi-link" href="${escapeHtml(v1BasePath)}/forms">GET ${escapeHtml(v1BasePath)}/forms &rarr;</a></div>` +
          `</section>`;

        const [walletCard, sessionsCard, apiKeysCard] = await Promise.all([
          renderWalletCard({
            orgId,
            wallet,
            creditBreakdown,
            sessionBinding: session.sessionBinding,
            showFullLink: true,
            isPersonalOrg: isSelectedPersonalOrg,
            principalProvider: principal.provider,
          }),
          renderSessionsCard({
            orgId,
            v1Principal,
            sessionBinding: session.sessionBinding,
            ...(sessionsPage ? { preloadedSessions: sessionsPage.items } : {}),
          }),
          renderApiKeysCard({
            orgId,
            apiKeys,
            sessionBinding: session.sessionBinding,
          }),
        ]);

        const orgsCard = renderOrganizationsCard({
          ownedOrgs,
          selectedOrg,
          personalOrgId,
          safeReturnTo,
          createOrgCsrf,
          currentTab: "overview",
          showDirectoryTable: false,
        });

        tabContentHtml =
          `${kpiGrid}` +
          `<div class="stack">` +
          `<div class="panel-grid">${renderEndpointsQuickstartCard()}${renderRecentOperationsCard(orgId, recentOpsPage?.items ?? [])}</div>` +
          `<div class="panel-grid">${walletCard}${orgsCard}</div>` +
          `${sessionsCard}` +
          `${apiKeysCard}` +
          `</div>`;
      }
    }

    const noticeHtml = banners
      .map(
        (banner) =>
          `<div class="banner banner-status" role="status"><strong>${escapeHtml(banner)}</strong></div>`,
      )
      .join("");
    const warningHtml = warnings
      .map(
        (warning) =>
          `<div class="banner banner-warn" role="alert"><strong>${escapeHtml(warning)}</strong></div>`,
      )
      .join("");
    const body = `${consoleHeading}${noticeHtml}${warningHtml}${checkoutConfirmationHtml}${tabBar}${tabContentHtml}`;

    const billingRedirectsEnabled =
      (activeTab === "overview" || activeTab === "billing") &&
      ((!options.hostedBilling && options.checkout !== undefined) ||
        options.billingPortal !== undefined);
    const pageTitle =
      activeTab === "resources"
        ? "Resources"
        : activeTab === "operations"
          ? "Operations"
          : activeTab === "billing"
            ? "Billing & Usage"
            : activeTab === "access"
              ? "Access & CLI"
              : "Account";
    return htmlResponse(
      pageTitle,
      body,
      200,
      [],
      billingRedirectsEnabled ? ACCOUNT_BILLING_CSP : STRICT_CSP,
      pageShell("console", headerRightHtml),
    );
  }

  async function handleSignInGet(request: Request, url: URL): Promise<Response> {
    if (!passesSameOriginReadGuard(request, url)) {
      return htmlResponse("Forbidden", "<p>Request origin is not permitted.</p>", 403);
    }
    const returnTo = sanitizeReturnTo(url.searchParams.get("returnTo"), publicOrigin);
    const session = await authenticateBrowserSession(request);
    if (session) return redirectResponse(returnTo);
    return renderSignInPage(returnTo, { lang: resolveUiLang(request, url) });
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

    let signedIn: Awaited<ReturnType<Accounts["signIn"]>>;
    try {
      signedIn = await options.accounts.signIn({
        provider: rawProvider,
        method: "operator-assertion",
        assertion,
        audience: publicOrigin,
      });
    } catch (error) {
      if (
        error instanceof AuthError &&
        (error.code === "account_suspended" || error.code === "organization_suspended")
      ) {
        return htmlResponse(
          "Account suspended",
          "<p>This account has been suspended. Contact support@takos.jp if you believe this is an error.</p>",
          403,
        );
      }
      return renderSignInPage(returnTo, {
        status: 401,
        errorMessage: "Sign-in failed. Check your assertion and try again.",
      });
    }
    if (rawProvider === "google" || rawProvider === "github") {
      await tryEnsurePersonalOrganization({
        hostPrincipalId: signedIn.principal.id,
        principalId: signedIn.principal.id,
        scopes: [],
        kind: "session",
      });
    }
    const cookies = [
      sessionCookieHeader(signedIn.sessionToken, secureCookies),
      transientCookieHeader(signinCsrfCookie, "", {
        path: transientCookiePath,
        maxAgeSeconds: 0,
        secure: secureCookies,
        sameSite: "Lax",
      }),
      ...(secureCookies ? [clearSharedSessionCookieHeader()] : []),
    ];
    return redirectResponse(returnTo, cookies);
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
    let org: Organization;
    const principal = await options.accounts.principal(session.actor.principalId);
    let ensuredPersonal: Organization | null = null;
    if (principal && (principal.provider === "google" || principal.provider === "github")) {
      const existingOrgs = await options.accounts.organizations(session.actor.principalId);
      const ownedOrgs = existingOrgs.filter(
        (item) => item.ownerPrincipalId === session.actor.principalId,
      );
      if (ownedOrgs.length === 0) {
        try {
          const { organization } = await options.accounts.createPersonalOrganization({
            actor: session.actor,
          });
          ensuredPersonal = organization;
        } catch (error) {
          if (error instanceof PersonalOrganizationError) {
            // Only fall through to generic createOrganization when the
            // principal genuinely has unmapped historical ownership (e.g. an
            // orphan owner membership). On a transient DB failure (lost ACK /
            // unavailable) for a 0-org user, fail closed with 503 so we never
            // mint an unmapped generic org that would lock them out of free
            // credit.
            let unmappedLegacy = false;
            try {
              unmappedLegacy = await hasUnmappedLegacyOwnership(session.actor.principalId);
            } catch {
              unmappedLegacy = false;
            }
            if (!unmappedLegacy) {
              return htmlResponse(
                "Service temporarily unavailable",
                "<p>Could not provision your personal organization right now. Please retry in a moment.</p>",
                503,
              );
            }
          } else if (!(error instanceof AuthError && error.code === "permission_denied")) {
            throw error;
          }
        }
      }
    }
    if (ensuredPersonal) {
      org = ensuredPersonal;
    } else {
      try {
        org = await options.accounts.createOrganization({ actor: session.actor, name });
      } catch (error) {
        if (error instanceof AuthError && error.code === "permission_denied") {
          return htmlResponse(
            "Organization limit reached",
            "<p>This account has reached the maximum number of organizations permitted on this Host.</p>",
            403,
          );
        }
        throw error;
      }
    }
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
    const checkoutVerificationAvailable =
      options.settlement !== undefined &&
      (options.hostedBilling
        ? options.creditFunding !== undefined
        : options.checkout !== undefined);
    if (!checkoutVerificationAvailable) {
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
    if (!passesOAuthCallbackReadGuard(request, url)) {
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
    } catch (error) {
      if (
        error instanceof AuthError &&
        (error.code === "account_suspended" || error.code === "organization_suspended")
      ) {
        return htmlResponse(
          "Account suspended",
          "<p>This account has been suspended. Contact support@takos.jp if you believe this is an error.</p>",
          403,
          [clearCookie],
        );
      }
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
    let signedIn: Awaited<ReturnType<Accounts["signIn"]>>;
    try {
      signedIn = await options.accounts.signIn({
        provider: "google",
        method: "oidc",
        assertion: idToken,
        nonce: stored.nonce,
        audience: publicOrigin,
      });
    } catch (error) {
      if (
        error instanceof AuthError &&
        (error.code === "account_suspended" || error.code === "organization_suspended")
      ) {
        return htmlResponse(
          "Account suspended",
          "<p>This account has been suspended. Contact support@takos.jp if you believe this is an error.</p>",
          403,
          [clearCookie],
        );
      }
      return htmlResponse("Sign-in failed", "<p>Google ID token verification failed.</p>", 401, [
        clearCookie,
      ]);
    }
    await tryEnsurePersonalOrganization({
      hostPrincipalId: signedIn.principal.id,
      principalId: signedIn.principal.id,
      scopes: [],
      kind: "session",
    });
    const returnTo = sanitizeReturnTo(stored.returnTo, publicOrigin);
    const cookies = [
      sessionCookieHeader(signedIn.sessionToken, secureCookies),
      clearCookie,
      ...(secureCookies ? [clearSharedSessionCookieHeader()] : []),
    ];
    return redirectResponse(returnTo, cookies);
  }

  async function handleGithubStartGet(request: Request, url: URL): Promise<Response> {
    if (!passesSameOriginReadGuard(request, url)) {
      return htmlResponse("Forbidden", "<p>Request origin is not permitted.</p>", 403);
    }
    const provider = githubProvider();
    if (!provider) {
      return htmlResponse("Not found", "<p>GitHub sign-in is not configured.</p>", 404);
    }
    if (!secureCookies) {
      return htmlResponse("HTTPS required", "<p>GitHub sign-in requires HTTPS.</p>", 400);
    }
    const rawReturnToParam = uniqueParam(url.searchParams, "returnTo");
    if (!rawReturnToParam.ok) {
      return htmlResponse("Invalid request", "<p>Invalid returnTo parameter.</p>", 400);
    }
    let returnTo = "/account";
    if (rawReturnToParam.value !== null && rawReturnToParam.value !== "") {
      const safe = parseSafeReturnTo(rawReturnToParam.value, publicOrigin);
      if (safe === null) {
        return htmlResponse("Invalid request", "<p>Invalid returnTo path.</p>", 400);
      }
      returnTo = safe;
    }
    const state = randomBase64Url(24);
    const codeVerifier = randomBase64Url(32);
    const codeChallenge = await sha256Base64Url(codeVerifier);
    const exp = nowMs() + OIDC_STATE_TTL_MS;
    const sealed = await sealCookiePayload("takoserver:account-ssr:github-oauth:v1", {
      state,
      codeVerifier,
      returnTo,
      exp,
    });
    const cookie = transientCookieHeader(githubOAuthCookie, sealed, {
      path: transientCookiePath,
      maxAgeSeconds: Math.floor(OIDC_STATE_TTL_MS / 1000),
      secure: secureCookies,
      sameSite: "Lax",
    });
    const authorize = new URL(GITHUB_AUTHORIZE_URL);
    authorize.searchParams.set("client_id", provider.clientId);
    authorize.searchParams.set("redirect_uri", `${publicOrigin}${GITHUB_CALLBACK_PATH}`);
    authorize.searchParams.set("scope", "read:user user:email");
    authorize.searchParams.set("state", state);
    authorize.searchParams.set("code_challenge", codeChallenge);
    authorize.searchParams.set("code_challenge_method", "S256");
    return redirectResponse(authorize.toString(), [cookie]);
  }

  async function handleGithubCallbackGet(request: Request, url: URL): Promise<Response> {
    if (!passesOAuthCallbackReadGuard(request, url)) {
      return htmlResponse("Forbidden", "<p>Request origin is not permitted.</p>", 403);
    }
    const provider = githubProvider();
    if (!provider) {
      return htmlResponse("Not found", "<p>GitHub sign-in is not configured.</p>", 404);
    }
    if (!secureCookies) {
      return htmlResponse("HTTPS required", "<p>GitHub sign-in requires HTTPS.</p>", 400);
    }
    const clearCookie = transientCookieHeader(githubOAuthCookie, "", {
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
    }>("takoserver:account-ssr:github-oauth:v1", cookieValue(request, githubOAuthCookie));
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
      return htmlResponse("Forbidden", "<p>Invalid sign-in state.</p>", 403, [clearCookie]);
    }
    // Single-use durable state burn prevents replaying the same state cookie even
    // if a caller ignores Set-Cookie: Max-Age=0 or substitutes another code.
    try {
      await singleUse.spend({
        namespace: "github-oauth-state",
        digest: await sha256PrefixedHex(stored.state),
        expiresAtEpochSeconds: Math.ceil(stored.exp / 1000),
      });
    } catch (error) {
      if (isTransientSqlUnavailable(error)) {
        return htmlResponse(
          "Sign-in unavailable",
          '<p>GitHub sign-in is temporarily unavailable. <a href="/account/signin">Try again</a>.</p>',
          503,
          [clearCookie],
        );
      }
      return htmlResponse("Forbidden", "<p>Sign-in state has already been used.</p>", 403, [
        clearCookie,
      ]);
    }
    if (!codeParam.ok || !errorParam.ok) {
      return htmlResponse("Invalid request", "<p>Malformed OAuth callback query.</p>", 400, [
        clearCookie,
      ]);
    }
    if (errorParam.value) {
      return htmlResponse(
        "Sign-in failed",
        '<p>GitHub sign-in was cancelled or refused. <a href="/account/signin">Try again</a>.</p>',
        400,
        [clearCookie],
      );
    }
    const code = codeParam.value ?? "";
    if (!code) {
      return htmlResponse("Forbidden", "<p>Missing authorization code.</p>", 403, [clearCookie]);
    }
    let signedIn: Awaited<ReturnType<Accounts["signIn"]>>;
    try {
      signedIn = await options.accounts.signIn({
        provider: "github",
        method: "oauth",
        assertion: code,
        nonce: stored.codeVerifier,
        audience: publicOrigin,
      });
    } catch (error) {
      if (isTransientSqlUnavailable(error)) {
        return htmlResponse(
          "Sign-in unavailable",
          '<p>GitHub sign-in is temporarily unavailable. <a href="/account/signin">Try again</a>.</p>',
          503,
          [clearCookie],
        );
      }
      if (
        error instanceof AuthError &&
        (error.code === "account_suspended" || error.code === "organization_suspended")
      ) {
        return htmlResponse(
          "Account suspended",
          "<p>This account has been suspended. Contact support@takos.jp if you believe this is an error.</p>",
          403,
          [clearCookie],
        );
      }
      if (error instanceof GithubIdentityError) {
        if (error.code === "unverified_email") {
          return htmlResponse(
            "Sign-in failed",
            '<p>Your GitHub account requires a verified primary email address to sign in. <a href="/account/signin">Try again</a>.</p>',
            403,
            [clearCookie],
          );
        }
        if (error.code === "account_too_new") {
          return htmlResponse(
            "Sign-in unavailable",
            '<p>Your GitHub account does not meet the minimum account age requirement for this Host. <a href="/account/signin">Try again</a>.</p>',
            403,
            [clearCookie],
          );
        }
        if (error.code === "upstream_unavailable") {
          return htmlResponse(
            "Sign-in unavailable",
            '<p>GitHub sign-in is temporarily unavailable. <a href="/account/signin">Try again</a>.</p>',
            503,
            [clearCookie],
          );
        }
      }
      return htmlResponse(
        "Sign-in failed",
        '<p>GitHub sign-in verification failed. <a href="/account/signin">Try again</a>.</p>',
        401,
        [clearCookie],
      );
    }
    await tryEnsurePersonalOrganization({
      hostPrincipalId: signedIn.principal.id,
      principalId: signedIn.principal.id,
      scopes: [],
      kind: "session",
    });
    const returnTo = sanitizeReturnTo(stored.returnTo, publicOrigin);
    const cookies = [
      sessionCookieHeader(signedIn.sessionToken, secureCookies),
      clearCookie,
      ...(secureCookies ? [clearSharedSessionCookieHeader()] : []),
    ];
    return redirectResponse(returnTo, cookies);
  }

  async function handleCreateAllowancePost(request: Request, url: URL): Promise<Response> {
    if (!passesSameOriginPostGuard(request, url)) {
      return htmlResponse("Forbidden", "<p>Cross-origin form submission is forbidden.</p>", 403);
    }
    const session = await authenticateBrowserSession(request);
    if (!session) return htmlResponse("Sign in required", "<p>Sign in to continue.</p>", 401);
    const v1Settlement = options.takoformV1Console?.settlement;
    if (!v1Settlement?.openAllowance) {
      return htmlResponse("Not found", "<p>Takoform v1 settlement is not enabled.</p>", 404);
    }
    const params = await parseFormBody(
      request,
      new Set(["organizationId", "csrf", "maxAmount", "window"]),
    );
    if (!params) return htmlResponse("Invalid request", "<p>Malformed form submission.</p>", 400);
    const organizationId = formField(params, "organizationId") ?? "";
    const csrf = formField(params, "csrf");
    const maxAmount = formField(params, "maxAmount")?.trim() ?? "";
    const rawWindow = formField(params, "window")?.trim() ?? "";
    if (
      !organizationId ||
      !/^[0-9]+(?:\.[0-9]{1,6})?$/u.test(maxAmount) ||
      Number(maxAmount) <= 0
    ) {
      return htmlResponse("Invalid request", "<p>Enter a positive USD amount.</p>", 400);
    }
    if (rawWindow !== "utc-month" && rawWindow !== "standing") {
      return htmlResponse("Invalid request", "<p>Select a valid allowance window.</p>", 400);
    }
    const expected = await csrfFor(
      session.sessionBinding,
      "takoform-v1.allowances.create",
      organizationId,
    );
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
    let opened: Awaited<ReturnType<NonNullable<typeof v1Settlement.openAllowance>>>;
    try {
      opened = await v1Settlement.openAllowance(v1Principal, {
        maxAmount,
        window: rawWindow,
      });
    } catch (error) {
      const status = problemStatus(error);
      if (status === 400) {
        return htmlResponse("Invalid request", "<p>Invalid allowance request.</p>", 400);
      }
      if (status === 403) {
        return htmlResponse("Forbidden", "<p>Allowance access denied.</p>", 403);
      }
      if (status === 404) {
        return htmlResponse("Not found", "<p>Allowance service not found.</p>", 404);
      }
      if (status === 409) {
        return htmlResponse(
          "Allowance conflict",
          "<p>This allowance request conflicts with an existing allowance.</p>",
          409,
        );
      }
      if (status === 503) {
        return htmlResponse(
          "Settlement temporarily unavailable",
          "<p>Try creating this allowance again shortly.</p>",
          503,
        );
      }
      throw error;
    }
    if (!opened) {
      return htmlResponse(
        "Insufficient balance",
        `<p>Unable to open an allowance for $${escapeHtml(maxAmount)} USD (${escapeHtml(rawWindow)}). Check your available wallet balance and try a smaller amount or current UTC month window for free credit.</p>`,
        402,
      );
    }
    return redirectResponse(
      `/account?org=${encodeURIComponent(org.id)}&tab=billing&notice=allowance_created`,
    );
  }

  async function handleCloseAllowancePost(
    request: Request,
    url: URL,
    rawAllowanceId: string,
  ): Promise<Response> {
    if (!passesSameOriginPostGuard(request, url)) {
      return htmlResponse("Forbidden", "<p>Cross-origin form submission is forbidden.</p>", 403);
    }
    const session = await authenticateBrowserSession(request);
    if (!session) return htmlResponse("Sign in required", "<p>Sign in to continue.</p>", 401);
    const v1Settlement = options.takoformV1Console?.settlement;
    if (!v1Settlement) {
      return htmlResponse("Not found", "<p>Takoform v1 settlement is not enabled.</p>", 404);
    }
    let allowanceId: string;
    try {
      allowanceId = decodeURIComponent(rawAllowanceId);
    } catch {
      return htmlResponse("Invalid request", "<p>Invalid allowance ID.</p>", 400);
    }
    if (!isIdentifierString(allowanceId)) {
      return htmlResponse("Invalid request", "<p>Invalid allowance ID.</p>", 400);
    }
    const params = await parseFormBody(
      request,
      new Set(["organizationId", "csrf", "confirmClose"]),
    );
    if (!params) return htmlResponse("Invalid request", "<p>Malformed form submission.</p>", 400);
    const organizationId = formField(params, "organizationId") ?? "";
    const csrf = formField(params, "csrf");
    const confirmClose = formField(params, "confirmClose");
    if (!organizationId) {
      return htmlResponse("Invalid request", "<p>Missing organization ID.</p>", 400);
    }
    const expected = await csrfFor(
      session.sessionBinding,
      "takoform-v1.allowances.close",
      `${organizationId}:${allowanceId}`,
    );
    if (!csrf || !timingSafeEqualString(csrf, expected)) {
      return htmlResponse("Forbidden", "<p>Invalid CSRF token.</p>", 403);
    }
    const org = await requireOwnedOrganization(session.actor, organizationId);
    if (!org) return htmlResponse("Forbidden", "<p>Organization access denied.</p>", 403);
    if (confirmClose !== "yes") {
      return htmlResponse(
        "Confirmation required",
        "<p>Please confirm closing this allowance before submitting.</p>",
        400,
      );
    }
    const v1Principal: TakoformV1LoginSessionPrincipal = {
      principal: `org:${org.id}`,
      actor: session.actor.principalId,
      label: org.name,
      sessionId: `account-ssr:${session.sessionBinding}`,
    };
    try {
      await v1Settlement.closeAllowance(v1Principal, allowanceId);
    } catch (error) {
      const status = problemStatus(error);
      if (status === 404) {
        return htmlResponse("Not found", "<p>Allowance not found.</p>", 404);
      }
      if (status === 403) {
        return htmlResponse("Forbidden", "<p>Allowance access denied.</p>", 403);
      }
      if (status === 409) {
        return htmlResponse(
          "Allowance already closing or closed",
          "<p>This allowance is already closing or closed.</p>",
          409,
        );
      }
      if (status === 400) {
        return htmlResponse("Invalid request", "<p>Invalid allowance close request.</p>", 400);
      }
      if (status === 503) {
        return htmlResponse(
          "Settlement temporarily unavailable",
          "<p>Try closing this allowance again shortly.</p>",
          503,
        );
      }
      throw error;
    }
    return redirectResponse(
      `/account?org=${encodeURIComponent(org.id)}&tab=billing&notice=allowance_closed`,
    );
  }

  async function dispatch(request: Request, url: URL): Promise<Response | null> {
    switch (url.pathname) {
      case "/account":
        if (request.method !== "GET") return methodNotAllowed("GET");
        return await handleAccountGet(request, url);
      case "/account/styles.css":
        if (request.method !== "GET" && request.method !== "HEAD") {
          return methodNotAllowed("GET, HEAD");
        }
        return stylesCssResponse(request.method);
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
      case "/account/takoform-v1/allowances":
        if (request.method !== "POST") return methodNotAllowed("POST");
        return await handleCreateAllowancePost(request, url);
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
      case "/auth/github/start":
        if (request.method !== "GET") return methodNotAllowed("GET");
        return await handleGithubStartGet(request, url);
      case "/auth/github/callback":
        if (request.method !== "GET") return methodNotAllowed("GET");
        return await handleGithubCallbackGet(request, url);
      default: {
        const closeAllowanceMatch = /^\/account\/takoform-v1\/allowances\/([^/]+)\/close$/u.exec(
          url.pathname,
        );
        if (closeAllowanceMatch?.[1]) {
          if (request.method !== "POST") return methodNotAllowed("POST");
          return await handleCloseAllowancePost(request, url, closeAllowanceMatch[1]);
        }
        return null;
      }
    }
  }

  return {
    async fetchOrNull(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      try {
        return await dispatch(request, url);
      } catch (error) {
        if (
          error instanceof AuthError &&
          (error.code === "account_suspended" || error.code === "organization_suspended")
        ) {
          return htmlResponse(
            error.code === "organization_suspended"
              ? "Organization suspended"
              : "Account suspended",
            "<p>This account or organization has been suspended. Contact support@takos.jp if you believe this is an error.</p>",
            403,
            error.code === "account_suspended" ? [clearSessionCookieHeader(secureCookies)] : [],
          );
        }
        const response = htmlResponse(
          "Account temporarily unavailable",
          "<p>Try again shortly.</p>",
          503,
        );
        response.headers.set("Retry-After", "1");
        return response;
      }
    },
  };
}
