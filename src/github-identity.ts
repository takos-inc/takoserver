import type { ExternalIdentityVerifier } from "./auth-contract.ts";
import type { Clock } from "./ports.ts";

/**
 * Server-side GitHub OAuth 2.0 Authorization Code identity verifier.
 *
 * Unlike Google ID tokens (which are self-contained asymmetric JWTs), GitHub
 * OAuth issues an authorization code that must be redeemed server-side with
 * this deployment's `client_id` + `client_secret` (and PKCE `code_verifier`)
 * so the resulting access token is cryptographically bound to this exact app.
 *
 * The verifier then reads the user's immutable numeric GitHub ID and email
 * list and strictly requires a `primary === true && verified === true` email.
 */

export const GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
export const GITHUB_ACCESS_TOKEN_URL = "https://github.com/login/oauth/access_token";
export const GITHUB_USER_API_URL = "https://api.github.com/user";
export const GITHUB_USER_EMAILS_API_URL = "https://api.github.com/user/emails";

const GITHUB_USER_AGENT = "takoserver";
const GITHUB_API_VERSION = "2022-11-28";
const GITHUB_FETCH_TIMEOUT_MS = 10_000;
const MAX_CODE_LENGTH = 512;
const MAX_VERIFIER_LENGTH = 256;
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1_024;
const MAX_API_RESPONSE_BYTES = 128 * 1_024;
const MAX_EMAIL_LENGTH = 320;
const MAX_DISPLAY_NAME_LENGTH = 128;
const CODE_REPLAY_TTL_SECONDS = 600;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const MAX_MIN_ACCOUNT_AGE_DAYS = 36_500;

/**
 * Strictly parses `TAKOSERVER_GITHUB_MIN_ACCOUNT_AGE_DAYS`.
 *
 * Returns `undefined` when unset or blank; fails closed with `TypeError` on
 * malformed, negative, fractional, or out-of-range values so misconfiguration
 * never silently disables the account-age gate.
 */
export function parseGithubMinAccountAgeDays(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (!/^[0-9]+$/u.test(trimmed)) {
    throw new TypeError("TAKOSERVER_GITHUB_MIN_ACCOUNT_AGE_DAYS must be a non-negative integer");
  }
  const days = Number(trimmed);
  if (!Number.isSafeInteger(days) || days > MAX_MIN_ACCOUNT_AGE_DAYS) {
    throw new TypeError(
      `TAKOSERVER_GITHUB_MIN_ACCOUNT_AGE_DAYS must be between 0 and ${MAX_MIN_ACCOUNT_AGE_DAYS}`,
    );
  }
  return days;
}

export type GithubIdentityErrorCode =
  | "wrong_provider"
  | "wrong_method"
  | "malformed"
  | "token_exchange_failed"
  | "unverified_email"
  | "account_too_new"
  | "upstream_unavailable";

export class GithubIdentityError extends Error {
  constructor(readonly code: GithubIdentityErrorCode) {
    super(code);
    this.name = "GithubIdentityError";
  }
}

export interface GithubIdentityOptions {
  readonly clientId: string;
  readonly clientSecret: string;
  /** Optional explicit callback URL; derived from `audience` when omitted. */
  readonly redirectUri?: string;
  /** Optional minimum GitHub account age in days (`0` disables the check). */
  readonly minAccountAgeDays?: number;
  readonly clock?: Clock;
  readonly fetch?: (request: Request) => Promise<Response>;
  readonly tokenUrl?: string;
  readonly userUrl?: string;
  readonly emailsUrl?: string;
}

const encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function sanitizeDisplayName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let cleaned = "";
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    cleaned += code <= 0x1f || code === 0x7f ? " " : value[index];
  }
  const trimmed = cleaned.trim().slice(0, MAX_DISPLAY_NAME_LENGTH);
  return trimmed.length > 0 ? trimmed : null;
}

async function sha256Prefixed(value: string): Promise<`sha256:${string}`> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(value) as unknown as BufferSource),
  );
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `sha256:${hex}`;
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    if (!/^[0-9]+$/u.test(declared) || Number(declared) > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
  }
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      if (next.value.byteLength > 0) chunks.push(next.value);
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

async function fetchBoundedJson(
  send: (request: Request) => Promise<Response>,
  url: string,
  init: {
    readonly method: "GET" | "POST";
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly maxBytes: number;
    readonly errorCodeOnNon200: GithubIdentityErrorCode;
  },
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GITHUB_FETCH_TIMEOUT_MS);
  try {
    let response: Response;
    try {
      const request = new Request(url, {
        method: init.method,
        headers: init.headers,
        ...(init.body !== undefined ? { body: init.body } : {}),
        redirect: "manual",
        credentials: "omit",
        signal: controller.signal,
      } as RequestInit);
      response = await send(request);
    } catch {
      throw new GithubIdentityError("upstream_unavailable");
    }
    if (
      (response.type as string) === "opaqueredirect" ||
      (response.status >= 300 && response.status < 400)
    ) {
      await response.body?.cancel().catch(() => undefined);
      throw new GithubIdentityError("upstream_unavailable");
    }
    if (response.status === 429 || response.status >= 500) {
      await response.body?.cancel().catch(() => undefined);
      throw new GithubIdentityError("upstream_unavailable");
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw new GithubIdentityError(init.errorCodeOnNon200);
    }
    let bytes: Uint8Array | null;
    try {
      bytes = await readBoundedBytes(response, init.maxBytes);
    } catch {
      throw new GithubIdentityError("upstream_unavailable");
    }
    if (bytes === null) {
      throw new GithubIdentityError("upstream_unavailable");
    }
    try {
      return JSON.parse(utf8Decoder.decode(bytes)) as unknown;
    } catch {
      throw new GithubIdentityError("upstream_unavailable");
    }
  } finally {
    clearTimeout(timer);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractVerifiedPrimaryEmail(rawEmails: unknown): string {
  if (!Array.isArray(rawEmails)) {
    throw new GithubIdentityError("upstream_unavailable");
  }
  for (const entry of rawEmails) {
    if (!isPlainRecord(entry)) continue;
    if (entry.primary !== true || entry.verified !== true) continue;
    if (typeof entry.email !== "string") continue;
    const trimmed = entry.email.trim();
    if (
      trimmed.length < 3 ||
      trimmed.length > MAX_EMAIL_LENGTH ||
      hasControlChar(trimmed) ||
      !EMAIL_PATTERN.test(trimmed)
    ) {
      continue;
    }
    return trimmed.toLowerCase();
  }
  throw new GithubIdentityError("unverified_email");
}

function resolveRedirectUri(explicit: string | undefined, audience: string | undefined): string {
  const candidate =
    explicit ??
    (audience !== undefined && audience.length > 0
      ? (() => {
          try {
            return `${new URL(audience).origin}/auth/github/callback`;
          } catch {
            return "";
          }
        })()
      : "");
  if (!candidate) throw new GithubIdentityError("malformed");
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new GithubIdentityError("malformed");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new GithubIdentityError("malformed");
  }
  return parsed.toString();
}

export function createGithubIdentity(options: GithubIdentityOptions): ExternalIdentityVerifier {
  const clientId = options.clientId.trim();
  const clientSecret = options.clientSecret.trim();
  if (!clientId || !clientSecret) {
    throw new TypeError("GitHub OAuth requires both clientId and clientSecret");
  }
  const now = options.clock ?? (() => new Date());
  const minAccountAgeDays = options.minAccountAgeDays ?? 0;
  if (!Number.isSafeInteger(minAccountAgeDays) || minAccountAgeDays < 0) {
    throw new RangeError("GitHub minAccountAgeDays must be a non-negative integer");
  }
  const minAccountAgeMs = minAccountAgeDays * 86_400_000;
  const send = options.fetch ?? ((request: Request) => fetch(request));
  const tokenUrl = options.tokenUrl ?? GITHUB_ACCESS_TOKEN_URL;
  const userUrl = options.userUrl ?? GITHUB_USER_API_URL;
  const emailsUrl = options.emailsUrl ?? GITHUB_USER_EMAILS_API_URL;

  return {
    async verify({ provider, assertion, method, nonce, audience }) {
      if (provider !== "github") throw new GithubIdentityError("wrong_provider");
      if (method !== "oauth") throw new GithubIdentityError("wrong_method");
      if (
        typeof assertion !== "string" ||
        assertion.length === 0 ||
        assertion.length > MAX_CODE_LENGTH ||
        assertion.trim() !== assertion ||
        hasControlChar(assertion) ||
        /\s/u.test(assertion)
      ) {
        throw new GithubIdentityError("malformed");
      }
      if (
        nonce !== undefined &&
        (typeof nonce !== "string" ||
          nonce.length === 0 ||
          nonce.length > MAX_VERIFIER_LENGTH ||
          hasControlChar(nonce) ||
          /\s/u.test(nonce))
      ) {
        throw new GithubIdentityError("malformed");
      }

      const redirectUri = resolveRedirectUri(options.redirectUri, audience);
      const tokenParams = new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code: assertion,
        redirect_uri: redirectUri,
      });
      if (nonce !== undefined) {
        tokenParams.set("code_verifier", nonce);
      }

      const tokenPayload = await fetchBoundedJson(send, tokenUrl, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
          "user-agent": GITHUB_USER_AGENT,
        },
        body: tokenParams.toString(),
        maxBytes: MAX_TOKEN_RESPONSE_BYTES,
        errorCodeOnNon200: "token_exchange_failed",
      });
      if (!isPlainRecord(tokenPayload)) {
        throw new GithubIdentityError("token_exchange_failed");
      }
      if (typeof tokenPayload.error === "string" && tokenPayload.error.length > 0) {
        throw new GithubIdentityError("token_exchange_failed");
      }
      const accessToken = tokenPayload.access_token;
      const tokenType = tokenPayload.token_type;
      if (
        typeof accessToken !== "string" ||
        accessToken.length === 0 ||
        accessToken.length > 4_096 ||
        accessToken.trim() !== accessToken ||
        hasControlChar(accessToken) ||
        /\s/u.test(accessToken) ||
        (tokenType !== undefined &&
          (typeof tokenType !== "string" || tokenType.toLowerCase() !== "bearer"))
      ) {
        throw new GithubIdentityError("token_exchange_failed");
      }

      const apiHeaders = {
        authorization: `Bearer ${accessToken}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": GITHUB_API_VERSION,
        "user-agent": GITHUB_USER_AGENT,
      };
      const [rawUser, rawEmails] = await Promise.all([
        fetchBoundedJson(send, userUrl, {
          method: "GET",
          headers: apiHeaders,
          maxBytes: MAX_API_RESPONSE_BYTES,
          errorCodeOnNon200: "token_exchange_failed",
        }),
        fetchBoundedJson(send, emailsUrl, {
          method: "GET",
          headers: apiHeaders,
          maxBytes: MAX_API_RESPONSE_BYTES,
          errorCodeOnNon200: "token_exchange_failed",
        }),
      ]);

      if (
        !isPlainRecord(rawUser) ||
        typeof rawUser.id !== "number" ||
        !Number.isSafeInteger(rawUser.id) ||
        rawUser.id <= 0
      ) {
        throw new GithubIdentityError("upstream_unavailable");
      }

      if (minAccountAgeMs > 0) {
        const createdAtRaw = rawUser.created_at;
        const createdAtMs =
          typeof createdAtRaw === "string" && createdAtRaw.length > 0
            ? Date.parse(createdAtRaw)
            : Number.NaN;
        if (!Number.isFinite(createdAtMs) || now().getTime() - createdAtMs < minAccountAgeMs) {
          throw new GithubIdentityError("account_too_new");
        }
      }

      const email = extractVerifiedPrimaryEmail(rawEmails);
      const displayName =
        sanitizeDisplayName(rawUser.name) ?? sanitizeDisplayName(rawUser.login) ?? email;
      const nowSec = Math.floor(now().getTime() / 1_000);
      const digest = await sha256Prefixed(assertion);

      return {
        providerSubject: String(rawUser.id),
        email,
        displayName,
        singleUse: {
          namespace: "github-oauth-code",
          digest,
          expiresAtEpochSeconds: nowSec + CODE_REPLAY_TTL_SECONDS,
        },
      };
    },
  };
}
