/**
 * Generic OIDC federated login exchange (`POST {basePath}/login/federated`).
 *
 * Strictly opt-in via operator-configured `TAKOSERVER_FEDERATED_LOGIN_ISSUERS`.
 * Verifies short-lived asymmetric (`ES256`/`RS256`) assertions against allowlisted
 * JWKS endpoints, enforces single-use `jti` replay protection in durable SQL without
 * schema changes, links or creates a personal Principal/Organization through the
 * exact standard account and billing code paths, and issues a revocable Takoform v1
 * Bearer session credential.
 */
import { type Accounts, type Actor, AuthError, PersonalOrganizationError } from "../auth.ts";
import { canonicalConvergenceEmail } from "../email-canonical.ts";
import { base64UrlDecode } from "../json.ts";
import { type Clock, type JsonObject, type Sql, SqlError } from "../ports.ts";
import { parseStrictJson } from "../strict-json.ts";
import { readEffectiveSuspension } from "../suspension.ts";
import { type FederatedLoginIssuerConfig, parseFederatedLoginIssuers } from "./config.ts";
import type { TakoformV1CoreEngine } from "./core-engine.ts";
import { parseDecimalAmount } from "./money.ts";
import {
  forbidden,
  invalidRequest,
  TakoformV1Error,
  temporarilyUnavailable,
  unauthenticated,
} from "./problem.ts";
import type { TakoformV1SettlementEngine } from "./settlement-engine.ts";
import type { Allowance, FederatedLoginResponse, PrincipalInfo } from "./types.ts";
import { isPlainObject, ownGet, sha256Hex } from "./validation.ts";

export { type FederatedLoginIssuerConfig, parseFederatedLoginIssuers };

const MAX_ASSERTION_BYTES = 16 * 1024;
const MAX_JWKS_BYTES = 64 * 1024;
const MAX_JWKS_KEYS = 128;
const JWKS_CACHE_TTL_MS = 60 * 60 * 1_000;
const JWKS_FORCE_REFRESH_COOLDOWN_MS = 30_000;
const JWKS_FETCH_TIMEOUT_MS = 5_000;
const MAX_ASSERTION_TTL_SECONDS = 300;
const CLOCK_SKEW_SECONDS = 30;
const JTI_REPLAY_GRACE_MS = 60_000;
const DEFAULT_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const MAX_SUB_LENGTH = 256;
const MAX_JTI_LENGTH = 128;
const MAX_KID_LENGTH = 256;
const MAX_EMAIL_LENGTH = 320;
const MAX_LABEL_LENGTH = 128;
const MAX_AUD_ARRAY_LENGTH = 32;
const MIN_RSA_MODULUS_BYTES = 256;
const ES256_SIGNATURE_BYTES = 64;

const FEDERATED_JTI_PREFIX = "federated-jti:";
const FEDERATED_SUBJECT_PREFIX = "federated-subject:";
const FEDERATED_EMAIL_PREFIX = "federated-email:";
const FEDERATED_PROVIDER_SUBJECT_PREFIX = "federated:";

const FORBIDDEN_JWS_HEADER_KEYS = new Set([
  "jwk",
  "jku",
  "x5u",
  "x5c",
  "x5t",
  "x5t#S256",
  "crit",
  "b64",
  "zip",
  "enc",
  "epk",
  "apu",
  "apv",
  "iv",
  "tag",
  "p2s",
  "p2c",
]);

const REQUEST_KEYS = new Set(["assertion", "label", "allowance"]);
const ALLOWANCE_REQUEST_KEYS = new Set(["limit", "window"]);
const ALLOWED_TYP_PATTERN = /^(?:[a-z0-9.+-]+\/)?(?:[a-z0-9.+-]+\+)?jwt$/iu;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

type SupportedJwsAlg = "ES256" | "RS256";

export type FederatedLoginFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface VerifiedFederatedAssertion {
  readonly issuer: string;
  readonly subject: string;
  readonly audience: string;
  readonly jti: string;
  readonly iat: number;
  readonly exp: number;
  readonly email: string | null;
  readonly emailVerified: boolean;
  readonly displayName: string | null;
}

export interface FederatedOidcVerifier {
  verify(assertion: string): Promise<VerifiedFederatedAssertion>;
}

export interface FederatedOidcVerifierOptions {
  readonly issuers: readonly FederatedLoginIssuerConfig[];
  readonly clock?: Clock;
  readonly fetch?: FederatedLoginFetch;
}

type FederatedAccountAccess = Pick<Accounts, "requireOwner"> &
  Partial<Pick<Accounts, "organizations" | "principal" | "createPersonalOrganization">>;

export interface TakoformV1FederatedLoginOptions {
  readonly issuers: readonly FederatedLoginIssuerConfig[];
  readonly sql: Sql;
  readonly core: TakoformV1CoreEngine;
  readonly accounts: FederatedAccountAccess;
  readonly settlement?: TakoformV1SettlementEngine;
  readonly clock?: Clock;
  readonly fetch?: FederatedLoginFetch;
  readonly sessionTtlSeconds?: number;
}

interface ParsedAllowanceRequest {
  readonly limit: string;
  readonly window: "utc-month" | "standing";
}

interface ParsedFederatedLoginRequest {
  readonly assertion: string;
  readonly label?: string;
  readonly allowance?: ParsedAllowanceRequest;
}

interface ImportedJwksKey {
  readonly alg: SupportedJwsAlg;
  readonly key: CryptoKey;
}

interface CachedJwks {
  readonly fetchedAtMs: number;
  readonly keys: ReadonlyMap<string, readonly ImportedJwksKey[]>;
}

const utf8Encoder = new TextEncoder();

function decodeStrictJsonSegment(segment: string): Record<string, unknown> {
  const bytes = base64UrlDecode(segment);
  if (!bytes || bytes.byteLength === 0) throw unauthenticated();
  let parsed: unknown;
  try {
    parsed = parseStrictJson(bytes, MAX_ASSERTION_BYTES);
  } catch {
    throw unauthenticated();
  }
  if (!isPlainObject(parsed)) throw unauthenticated();
  return parsed;
}

function randomHex(byteCount: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteCount));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function sanitizeDisplayName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let out = "";
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    out += code <= 31 || code === 127 ? " " : value[index];
  }
  const cleaned = out.trim().slice(0, MAX_LABEL_LENGTH);
  return cleaned.length > 0 ? cleaned : null;
}

async function readBoundedResponseBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = response.headers.get("Content-Length");
  if (declared !== null) {
    if (!/^[0-9]+$/u.test(declared) || Number(declared) > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw temporarilyUnavailable({ detail: "Federated JWKS response exceeded size limit." });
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
        throw temporarilyUnavailable({ detail: "Federated JWKS response exceeded size limit." });
      }
      if (next.value.byteLength > 0) chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function importSupportedJwk(jwk: Record<string, unknown>): Promise<{
  readonly kid: string;
  readonly entry: ImportedJwksKey;
} | null> {
  const kid = ownGet(jwk, "kid");
  if (
    typeof kid !== "string" ||
    kid.length === 0 ||
    kid.length > MAX_KID_LENGTH ||
    hasControlChar(kid)
  ) {
    return null;
  }
  // Never accept private key material in a public JWKS document.
  if (Object.hasOwn(jwk, "d")) return null;
  const use = ownGet(jwk, "use");
  if (use !== undefined && use !== "sig") return null;
  const keyOps = ownGet(jwk, "key_ops");
  if (keyOps !== undefined && (!Array.isArray(keyOps) || !keyOps.includes("verify"))) {
    return null;
  }
  const kty = ownGet(jwk, "kty");
  const alg = ownGet(jwk, "alg");
  if (kty === "EC") {
    if (alg !== undefined && alg !== "ES256") return null;
    const crv = ownGet(jwk, "crv");
    const x = ownGet(jwk, "x");
    const y = ownGet(jwk, "y");
    if (crv !== "P-256" || typeof x !== "string" || typeof y !== "string" || !x || !y) {
      return null;
    }
    const key = await crypto.subtle
      .importKey(
        "jwk",
        { kty: "EC", crv: "P-256", x, y, ext: true },
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"],
      )
      .catch(() => null);
    return key ? { kid, entry: { alg: "ES256", key } } : null;
  }
  if (kty === "RSA") {
    if (alg !== undefined && alg !== "RS256") return null;
    const n = ownGet(jwk, "n");
    const e = ownGet(jwk, "e");
    if (typeof n !== "string" || typeof e !== "string" || !n || !e) return null;
    const modulusBytes = base64UrlDecode(n);
    const exponentBytes = base64UrlDecode(e);
    // RFC 7518 §6.3.1.1 Base64urlUInt forbids leading zero octets; also require >= 2048 bits.
    if (
      !modulusBytes ||
      modulusBytes.byteLength < MIN_RSA_MODULUS_BYTES ||
      modulusBytes[0] === 0 ||
      (modulusBytes.byteLength === MIN_RSA_MODULUS_BYTES &&
        ((modulusBytes[0] ?? 0) & 0x80) === 0) ||
      !exponentBytes ||
      exponentBytes.byteLength === 0 ||
      exponentBytes[0] === 0
    ) {
      return null;
    }
    const key = await crypto.subtle
      .importKey(
        "jwk",
        { kty: "RSA", n, e, alg: "RS256", ext: true },
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      )
      .catch(() => null);
    return key ? { kid, entry: { alg: "RS256", key } } : null;
  }
  return null;
}

function findMatchingKey(
  keys: ReadonlyMap<string, readonly ImportedJwksKey[]>,
  kid: string,
  alg: SupportedJwsAlg,
): CryptoKey | null {
  const candidates = keys.get(kid);
  if (!candidates) return null;
  const matching = candidates.filter((candidate) => candidate.alg === alg);
  // Ambiguous duplicate kid for the same algorithm fails closed.
  return matching.length === 1 ? (matching[0]?.key ?? null) : null;
}

export function createFederatedOidcVerifier(
  options: FederatedOidcVerifierOptions,
): FederatedOidcVerifier {
  const clock = options.clock ?? (() => new Date());
  const send: FederatedLoginFetch = options.fetch ?? ((input, init) => fetch(input, init));
  const issuersByIssuer = new Map<string, FederatedLoginIssuerConfig>();
  for (const config of options.issuers) {
    if (issuersByIssuer.has(config.issuer)) {
      throw new TypeError("Duplicate federated login issuer");
    }
    issuersByIssuer.set(config.issuer, config);
  }
  const jwksCache = new Map<string, CachedJwks>();
  const lastForceRefreshAtMs = new Map<string, number>();
  const inFlightJwks = new Map<string, Promise<ReadonlyMap<string, readonly ImportedJwksKey[]>>>();

  const fetchAndCacheJwks = async (
    config: FederatedLoginIssuerConfig,
  ): Promise<ReadonlyMap<string, readonly ImportedJwksKey[]>> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), JWKS_FETCH_TIMEOUT_MS);
    let bytes: Uint8Array;
    try {
      let response: Response;
      try {
        response = await send(config.jwksUrl, {
          method: "GET",
          headers: { Accept: "application/json" },
          redirect: "manual",
          credentials: "omit",
          signal: controller.signal,
        } as RequestInit);
      } catch {
        throw temporarilyUnavailable({ detail: "Federated JWKS endpoint could not be reached." });
      }
      if (
        (response.type as string) === "opaqueredirect" ||
        (response.status >= 300 && response.status < 400) ||
        response.status !== 200
      ) {
        await response.body?.cancel().catch(() => undefined);
        throw temporarilyUnavailable({
          detail: "Federated JWKS endpoint returned an invalid status.",
        });
      }
      try {
        bytes = await readBoundedResponseBytes(response, MAX_JWKS_BYTES);
      } catch (error) {
        if (error instanceof TakoformV1Error) throw error;
        throw temporarilyUnavailable({ detail: "Federated JWKS response read failed." });
      }
    } finally {
      clearTimeout(timer);
    }
    let parsed: unknown;
    try {
      parsed = parseStrictJson(bytes, MAX_JWKS_BYTES);
    } catch {
      throw temporarilyUnavailable({ detail: "Federated JWKS payload was not valid JSON." });
    }
    if (!isPlainObject(parsed)) {
      throw temporarilyUnavailable({ detail: "Federated JWKS payload must be a JSON object." });
    }
    const rawKeys = ownGet(parsed, "keys");
    if (!Array.isArray(rawKeys) || rawKeys.length === 0 || rawKeys.length > MAX_JWKS_KEYS) {
      throw temporarilyUnavailable({ detail: "Federated JWKS payload contained no usable keys." });
    }
    const byKid = new Map<string, ImportedJwksKey[]>();
    let importedCount = 0;
    for (const rawKey of rawKeys) {
      if (!isPlainObject(rawKey)) continue;
      const imported = await importSupportedJwk(rawKey);
      if (!imported) continue;
      const list = byKid.get(imported.kid) ?? [];
      list.push(imported.entry);
      byKid.set(imported.kid, list);
      importedCount += 1;
    }
    if (importedCount === 0) {
      throw temporarilyUnavailable({
        detail: "Federated JWKS contained no supported signing keys.",
      });
    }
    jwksCache.set(config.issuer, { fetchedAtMs: clock().getTime(), keys: byKid });
    return byKid;
  };

  const loadJwks = async (
    config: FederatedLoginIssuerConfig,
    forceRefresh: boolean,
  ): Promise<{
    readonly keys: ReadonlyMap<string, readonly ImportedJwksKey[]>;
    readonly fetched: boolean;
  }> => {
    const nowMs = clock().getTime();
    const cached = jwksCache.get(config.issuer);
    if (!forceRefresh && cached && nowMs - cached.fetchedAtMs < JWKS_CACHE_TTL_MS) {
      return { keys: cached.keys, fetched: false };
    }
    const existingInFlight = inFlightJwks.get(config.issuer);
    if (existingInFlight) {
      return { keys: await existingInFlight, fetched: true };
    }
    if (forceRefresh) {
      const lastForced = lastForceRefreshAtMs.get(config.issuer);
      if (lastForced !== undefined && nowMs - lastForced < JWKS_FORCE_REFRESH_COOLDOWN_MS) {
        return { keys: cached?.keys ?? new Map(), fetched: false };
      }
      lastForceRefreshAtMs.set(config.issuer, nowMs);
    }
    const work = fetchAndCacheJwks(config);
    inFlightJwks.set(config.issuer, work);
    try {
      return { keys: await work, fetched: true };
    } finally {
      if (inFlightJwks.get(config.issuer) === work) {
        inFlightJwks.delete(config.issuer);
      }
    }
  };

  return {
    async verify(assertion: string): Promise<VerifiedFederatedAssertion> {
      if (
        typeof assertion !== "string" ||
        assertion.length === 0 ||
        assertion.length > MAX_ASSERTION_BYTES ||
        utf8Encoder.encode(assertion).byteLength > MAX_ASSERTION_BYTES
      ) {
        throw unauthenticated();
      }
      const parts = assertion.split(".");
      if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
        throw unauthenticated();
      }
      const [encodedHeader, encodedPayload, encodedSignature] = parts as [string, string, string];
      const header = decodeStrictJsonSegment(encodedHeader);
      for (const key of Object.keys(header)) {
        if (FORBIDDEN_JWS_HEADER_KEYS.has(key)) throw unauthenticated();
      }
      const alg = ownGet(header, "alg");
      if (alg !== "ES256" && alg !== "RS256") throw unauthenticated();
      const kid = ownGet(header, "kid");
      if (
        typeof kid !== "string" ||
        kid.length === 0 ||
        kid.length > MAX_KID_LENGTH ||
        hasControlChar(kid)
      ) {
        throw unauthenticated();
      }
      const typ = ownGet(header, "typ");
      if (
        typ !== undefined &&
        (typeof typ !== "string" || typ.length > 64 || !ALLOWED_TYP_PATTERN.test(typ))
      ) {
        throw unauthenticated();
      }

      const claims = decodeStrictJsonSegment(encodedPayload);
      const iss = ownGet(claims, "iss");
      if (typeof iss !== "string") throw unauthenticated();
      // Validate allowlisted issuer and claim bounds before performing any network I/O.
      const issuerConfig = issuersByIssuer.get(iss);
      if (!issuerConfig) throw unauthenticated();

      const rawAud = ownGet(claims, "aud");
      let audienceMatched = false;
      if (typeof rawAud === "string") {
        audienceMatched = rawAud === issuerConfig.audience;
      } else if (
        Array.isArray(rawAud) &&
        rawAud.length > 0 &&
        rawAud.length <= MAX_AUD_ARRAY_LENGTH &&
        rawAud.every((item) => typeof item === "string" && item.length > 0)
      ) {
        audienceMatched = rawAud.includes(issuerConfig.audience);
      }
      if (!audienceMatched) throw unauthenticated();

      const sub = ownGet(claims, "sub");
      if (
        typeof sub !== "string" ||
        sub.length === 0 ||
        sub.length > MAX_SUB_LENGTH ||
        sub.trim() !== sub ||
        hasControlChar(sub)
      ) {
        throw unauthenticated();
      }
      const jti = ownGet(claims, "jti");
      if (
        typeof jti !== "string" ||
        jti.length === 0 ||
        jti.length > MAX_JTI_LENGTH ||
        jti.trim() !== jti ||
        hasControlChar(jti)
      ) {
        throw unauthenticated();
      }

      const iat = ownGet(claims, "iat");
      const exp = ownGet(claims, "exp");
      if (
        typeof iat !== "number" ||
        !Number.isFinite(iat) ||
        typeof exp !== "number" ||
        !Number.isFinite(exp)
      ) {
        throw unauthenticated();
      }
      if (exp <= iat || exp - iat > MAX_ASSERTION_TTL_SECONDS) {
        throw unauthenticated();
      }
      const nowSec = clock().getTime() / 1_000;
      if (exp <= nowSec - CLOCK_SKEW_SECONDS || iat > nowSec + CLOCK_SKEW_SECONDS) {
        throw unauthenticated();
      }
      const nbf = ownGet(claims, "nbf");
      if (nbf !== undefined) {
        if (typeof nbf !== "number" || !Number.isFinite(nbf) || nbf > nowSec + CLOCK_SKEW_SECONDS) {
          throw unauthenticated();
        }
      }

      const rawEmailVerified = ownGet(claims, "email_verified");
      if (rawEmailVerified !== undefined && typeof rawEmailVerified !== "boolean") {
        throw unauthenticated();
      }
      const emailVerified = rawEmailVerified === true;
      const rawEmail = ownGet(claims, "email");
      let email: string | null = null;
      if (rawEmail !== undefined) {
        if (
          typeof rawEmail !== "string" ||
          rawEmail.length < 3 ||
          rawEmail.length > MAX_EMAIL_LENGTH ||
          rawEmail.trim() !== rawEmail ||
          hasControlChar(rawEmail) ||
          !EMAIL_PATTERN.test(rawEmail)
        ) {
          throw unauthenticated();
        }
        email = rawEmail.toLowerCase();
      }
      if (issuerConfig.requireVerifiedEmail && (!emailVerified || email === null)) {
        throw unauthenticated();
      }

      const signature = base64UrlDecode(encodedSignature);
      if (!signature || signature.byteLength === 0) throw unauthenticated();
      if (alg === "ES256" && signature.byteLength !== ES256_SIGNATURE_BYTES) {
        throw unauthenticated();
      }
      if (alg === "RS256" && signature.byteLength < MIN_RSA_MODULUS_BYTES) {
        throw unauthenticated();
      }

      let { keys, fetched } = await loadJwks(issuerConfig, false);
      let key = findMatchingKey(keys, kid, alg);
      if (!key && !fetched) {
        ({ keys } = await loadJwks(issuerConfig, true));
        key = findMatchingKey(keys, kid, alg);
      }
      if (!key) throw unauthenticated();

      const signingInput = utf8Encoder.encode(`${encodedHeader}.${encodedPayload}`);
      const verifyAlgorithm =
        alg === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : { name: "RSASSA-PKCS1-v1_5" };
      const valid = await crypto.subtle
        .verify(
          verifyAlgorithm,
          key,
          signature as unknown as BufferSource,
          signingInput as unknown as BufferSource,
        )
        .catch(() => false);
      if (!valid) throw unauthenticated();

      return {
        issuer: iss,
        subject: sub,
        audience: issuerConfig.audience,
        jti,
        iat,
        exp,
        email,
        emailVerified,
        displayName: sanitizeDisplayName(ownGet(claims, "name")),
      };
    },
  };
}

function parseFederatedLoginBody(body: JsonObject): ParsedFederatedLoginRequest {
  for (const key of Object.keys(body)) {
    if (!REQUEST_KEYS.has(key)) throw invalidRequest();
  }
  const assertion = ownGet(body, "assertion");
  if (typeof assertion !== "string" || assertion.length === 0) {
    throw invalidRequest({ detail: "Request body must include a non-empty assertion." });
  }
  let label: string | undefined;
  if (Object.hasOwn(body, "label")) {
    const rawLabel = ownGet(body, "label");
    if (
      typeof rawLabel !== "string" ||
      rawLabel.trim().length === 0 ||
      rawLabel.length > MAX_LABEL_LENGTH ||
      hasControlChar(rawLabel)
    ) {
      throw invalidRequest({ detail: "Invalid session label." });
    }
    label = rawLabel.trim();
  }
  let allowance: ParsedAllowanceRequest | undefined;
  if (Object.hasOwn(body, "allowance")) {
    const rawAllowance = ownGet(body, "allowance");
    if (!isPlainObject(rawAllowance)) {
      throw invalidRequest({ detail: "allowance must be a JSON object." });
    }
    for (const key of Object.keys(rawAllowance)) {
      if (!ALLOWANCE_REQUEST_KEYS.has(key)) throw invalidRequest();
    }
    const rawLimit = ownGet(rawAllowance, "limit");
    if (typeof rawLimit !== "string") {
      throw invalidRequest({ detail: "allowance.limit must be a positive decimal string." });
    }
    let parsedLimit: bigint;
    try {
      parsedLimit = parseDecimalAmount(rawLimit);
    } catch {
      throw invalidRequest({ detail: "allowance.limit must be a positive decimal string." });
    }
    if (parsedLimit <= 0n) {
      throw invalidRequest({ detail: "allowance.limit must be greater than zero." });
    }
    let window: "utc-month" | "standing" = "utc-month";
    if (Object.hasOwn(rawAllowance, "window")) {
      const rawWindow = ownGet(rawAllowance, "window");
      if (rawWindow !== "utc-month" && rawWindow !== "standing") {
        throw invalidRequest({ detail: "allowance.window must be 'utc-month' or 'standing'." });
      }
      window = rawWindow;
    }
    allowance = { limit: rawLimit, window };
  }
  return {
    assertion,
    ...(label !== undefined && { label }),
    ...(allowance !== undefined && { allowance }),
  };
}

async function hasTable(sql: Sql, tableName: string): Promise<boolean> {
  const rows = await sql.query(
    "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ? LIMIT 1",
    [tableName],
  );
  return rows.length > 0;
}

async function principalExists(sql: Sql, principalId: string): Promise<boolean> {
  const rows = await sql.query("SELECT id FROM principals WHERE id = ? LIMIT 1", [principalId]);
  return rows.length === 1;
}

async function readSubjectBinding(sql: Sql, subjectKey: string): Promise<string | null> {
  const rows = await sql.query(
    "SELECT value_json FROM tf_v1_payment_rail_journal WHERE key = ? LIMIT 1",
    [subjectKey],
  );
  if (typeof rows[0]?.value_json !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(rows[0].value_json);
    if (!isPlainObject(parsed)) return null;
    const principalId = ownGet(parsed, "principalId");
    return typeof principalId === "string" && principalId.length > 0 ? principalId : null;
  } catch {
    return null;
  }
}

async function persistSubjectBinding(
  sql: Sql,
  subjectKey: string,
  principalId: string,
  verified: VerifiedFederatedAssertion,
  nowIso: string,
): Promise<string> {
  await sql.run(
    `INSERT OR IGNORE INTO tf_v1_payment_rail_journal (key, value_json, updated_at)
     VALUES (?, ?, ?)`,
    [
      subjectKey,
      JSON.stringify({
        principalId,
        issuer: verified.issuer,
        subject: verified.subject,
        linkedAt: nowIso,
      }),
      nowIso,
    ],
  );
  const winner = await readSubjectBinding(sql, subjectKey);
  if (winner && (await principalExists(sql, winner))) return winner;
  return principalId;
}

async function persistEmailBinding(
  sql: Sql,
  emailKey: string,
  principalId: string,
  email: string,
  nowIso: string,
): Promise<string> {
  await sql.run(
    `INSERT OR IGNORE INTO tf_v1_payment_rail_journal (key, value_json, updated_at)
     VALUES (?, ?, ?)`,
    [emailKey, JSON.stringify({ principalId, email, linkedAt: nowIso }), nowIso],
  );
  const winner = await readSubjectBinding(sql, emailKey);
  if (winner && (await principalExists(sql, winner))) return winner;
  return principalId;
}

async function resolveOrCreatePrincipal(
  sql: Sql,
  verified: VerifiedFederatedAssertion,
  nowIso: string,
): Promise<string> {
  const subjectHash = await sha256Hex(`${verified.issuer}\0${verified.subject}`);
  const subjectKey = `${FEDERATED_SUBJECT_PREFIX}${subjectHash}`;

  // 1. Check authoritative shared_principal_bindings BEFORE any cached subject entry.
  //    Fail closed with 403 if (issuer, subject) was retired without an active successor.
  if (await hasTable(sql, "shared_principal_bindings")) {
    const sharedRows = await sql.query(
      `SELECT principal_id, state FROM shared_principal_bindings
       WHERE issuer = ? AND subject = ?
       ORDER BY CASE state WHEN 'active' THEN 0 ELSE 1 END
       LIMIT 2`,
      [verified.issuer, verified.subject],
    );
    const activeRow = sharedRows.find((row) => row.state === "active");
    if (activeRow) {
      const sharedPrincipalId =
        typeof activeRow.principal_id === "string" ? activeRow.principal_id : null;
      if (sharedPrincipalId && (await principalExists(sql, sharedPrincipalId))) {
        return persistSubjectBinding(sql, subjectKey, sharedPrincipalId, verified, nowIso);
      }
      throw forbidden();
    }
    if (sharedRows.some((row) => row.state === "retired")) {
      throw forbidden();
    }
  }

  // 2. Existing durable federated subject binding.
  const boundPrincipalId = await readSubjectBinding(sql, subjectKey);
  if (boundPrincipalId && (await principalExists(sql, boundPrincipalId))) {
    return boundPrincipalId;
  }

  // 3. Verified-email link & multi-issuer first-login serialization.
  //    Restrict auto-linking strictly to provider='google' (or verified-OAuth federated-email: bindings).
  //    Canonicalize Gmail/Googlemail (+alias & dots) and exclude non-convergeable synthetic/noreply domains.
  const canonicalEmail =
    verified.emailVerified && verified.email !== null
      ? canonicalConvergenceEmail(verified.email)
      : null;
  if (canonicalEmail !== null && verified.email !== null) {
    const emailHash = await sha256Hex(canonicalEmail);
    const emailKey = `${FEDERATED_EMAIL_PREFIX}${emailHash}`;

    const boundByEmail = await readSubjectBinding(sql, emailKey);
    if (boundByEmail && (await principalExists(sql, boundByEmail))) {
      return persistSubjectBinding(sql, subjectKey, boundByEmail, verified, nowIso);
    }

    const gmailLocal = canonicalEmail.endsWith("@gmail.com")
      ? canonicalEmail.slice(0, -"@gmail.com".length)
      : null;
    const emailMatchSql = gmailLocal
      ? `(lower(p.email) = ? OR (
           (substr(lower(p.email), -10) = '@gmail.com' OR substr(lower(p.email), -15) = '@googlemail.com')
           AND replace(
             CASE
               WHEN instr(substr(lower(p.email), 1, instr(lower(p.email), '@') - 1), '+') > 0
                 THEN substr(substr(lower(p.email), 1, instr(lower(p.email), '@') - 1), 1, instr(substr(lower(p.email), 1, instr(lower(p.email), '@') - 1), '+') - 1)
               ELSE substr(lower(p.email), 1, instr(lower(p.email), '@') - 1)
             END,
             '.',
             ''
           ) = ?
         ))`
      : `lower(p.email) = ?`;
    const emailMatchParams = gmailLocal ? [canonicalEmail, gmailLocal] : [canonicalEmail];
    const hasPersonalOrgs = await hasTable(sql, "personal_organizations");
    const emailRows = hasPersonalOrgs
      ? await sql.query(
          `SELECT p.id
           FROM principals p
           LEFT JOIN personal_organizations po ON po.principal_id = p.id
           WHERE ${emailMatchSql} AND p.provider = 'google'
           ORDER BY (po.org_id IS NULL) ASC,
                    p.created_at ASC,
                    p.id ASC
           LIMIT 1`,
          emailMatchParams,
        )
      : await sql.query(
          `SELECT p.id FROM principals p
           WHERE ${emailMatchSql} AND p.provider = 'google'
           ORDER BY p.created_at ASC, p.id ASC
           LIMIT 1`,
          emailMatchParams,
        );
    const matchedId = typeof emailRows[0]?.id === "string" ? emailRows[0].id : null;
    if (matchedId) {
      const canonicalId = await persistEmailBinding(
        sql,
        emailKey,
        matchedId,
        canonicalEmail,
        nowIso,
      );
      return persistSubjectBinding(sql, subjectKey, canonicalId, verified, nowIso);
    }

    // Brand-new verified email: atomically claim federated-email:<hash>, create the
    // single personal principal, and bind federated-subject:<hash> in one transaction so
    // concurrent first logins from multiple issuers converge on one principal and one org.
    const providerSubject = `${FEDERATED_PROVIDER_SUBJECT_PREFIX}${subjectHash}`;
    const candidateId = `prn_${randomHex(16)}`;
    const displayName = verified.displayName ?? verified.email;
    try {
      await sql.batch([
        {
          sql: `INSERT INTO tf_v1_payment_rail_journal (key, value_json, updated_at)
                VALUES (?, ?, ?)`,
          params: [
            emailKey,
            JSON.stringify({ principalId: candidateId, email: canonicalEmail, linkedAt: nowIso }),
            nowIso,
          ],
        },
        {
          sql: `INSERT INTO principals (id, provider, provider_subject, email, display_name, created_at)
                VALUES (?, 'google', ?, ?, ?, ?)`,
          params: [candidateId, providerSubject, verified.email, displayName, nowIso],
        },
        {
          sql: `INSERT OR IGNORE INTO tf_v1_payment_rail_journal (key, value_json, updated_at)
                VALUES (?, ?, ?)`,
          params: [
            subjectKey,
            JSON.stringify({
              principalId: candidateId,
              issuer: verified.issuer,
              subject: verified.subject,
              linkedAt: nowIso,
            }),
            nowIso,
          ],
        },
      ]);
      return candidateId;
    } catch (error) {
      if (!(error instanceof SqlError && error.code === "constraint")) throw error;
      const racedByEmail = await readSubjectBinding(sql, emailKey);
      if (racedByEmail && (await principalExists(sql, racedByEmail))) {
        return persistSubjectBinding(sql, subjectKey, racedByEmail, verified, nowIso);
      }
      const racedBySubject = await sql.query(
        "SELECT id FROM principals WHERE provider = 'google' AND provider_subject = ? LIMIT 1",
        [providerSubject],
      );
      const racedId = typeof racedBySubject[0]?.id === "string" ? racedBySubject[0].id : null;
      if (racedId) {
        return persistSubjectBinding(sql, subjectKey, racedId, verified, nowIso);
      }
      throw temporarilyUnavailable();
    }
  }

  // 4. Unverified-email path (only when operator explicitly sets requireVerifiedEmail=false):
  //    Create an isolated personal principal with a synthetic non-routable email placeholder
  //    so it can never collide with or pre-hijack a verified Google email.
  const providerSubject = `${FEDERATED_PROVIDER_SUBJECT_PREFIX}${subjectHash}`;
  const candidateId = `prn_${randomHex(16)}`;
  const storedEmail = `federated-${subjectHash.slice(0, 24)}@invalid.local`;
  const displayName = verified.displayName ?? "Federated User";
  const inserted = await sql.run(
    `INSERT OR IGNORE INTO principals (id, provider, provider_subject, email, display_name, created_at)
     VALUES (?, 'google', ?, ?, ?, ?)`,
    [candidateId, providerSubject, storedEmail, displayName, nowIso],
  );
  if (inserted.changes === 1) {
    return persistSubjectBinding(sql, subjectKey, candidateId, verified, nowIso);
  }
  const createdRows = await sql.query(
    "SELECT id FROM principals WHERE provider = 'google' AND provider_subject = ? LIMIT 1",
    [providerSubject],
  );
  const createdId = typeof createdRows[0]?.id === "string" ? createdRows[0].id : null;
  if (!createdId) throw temporarilyUnavailable();
  return persistSubjectBinding(sql, subjectKey, createdId, verified, nowIso);
}

async function personalOrgIdFor(sql: Sql, principalId: string): Promise<string | null> {
  try {
    const rows = await sql.query(
      "SELECT org_id FROM personal_organizations WHERE principal_id = ? LIMIT 1",
      [principalId],
    );
    return typeof rows[0]?.org_id === "string" ? rows[0].org_id : null;
  } catch (error) {
    if (error instanceof SqlError) return null;
    throw error;
  }
}

async function resolveOrCreateOrganization(
  sql: Sql,
  accounts: FederatedAccountAccess,
  principalId: string,
): Promise<{ readonly id: string; readonly name: string }> {
  const actor: Actor = {
    principalId,
    hostPrincipalId: principalId,
    kind: "session",
    scopes: [],
  };
  let owned = accounts.organizations
    ? (await accounts.organizations(principalId)).filter(
        (organization) => organization.ownerPrincipalId === principalId,
      )
    : [];
  if (owned.length === 0) {
    if (!accounts.createPersonalOrganization) throw forbidden();
    try {
      const created = await accounts.createPersonalOrganization({ actor });
      owned = [created.organization];
    } catch (error) {
      if (
        error instanceof PersonalOrganizationError ||
        (error instanceof AuthError && error.code === "permission_denied")
      ) {
        throw forbidden();
      }
      throw error;
    }
  }
  const personalOrgId = await personalOrgIdFor(sql, principalId);
  const selected =
    (personalOrgId ? owned.find((organization) => organization.id === personalOrgId) : undefined) ??
    owned[0];
  if (!selected) throw forbidden();
  try {
    const verifiedOrg = await accounts.requireOwner(actor, selected.id);
    return { id: verifiedOrg.id, name: verifiedOrg.name };
  } catch (error) {
    if (error instanceof AuthError && error.code === "not_found") throw forbidden();
    throw error;
  }
}

function isUsableAllowance(allowance: Allowance, nowMs: number): boolean {
  if (allowance.status !== "active") return false;
  if (allowance.windowExpiresAt !== null && Date.parse(allowance.windowExpiresAt) <= nowMs) {
    return false;
  }
  try {
    return parseDecimalAmount(allowance.availableAmount) > 0n;
  } catch {
    return false;
  }
}

async function resolveAllowanceId(
  settlement: TakoformV1SettlementEngine | undefined,
  principal: PrincipalInfo,
  requested: ParsedAllowanceRequest | undefined,
  jtiHash: string,
  nowMs: number,
): Promise<string | null> {
  if (!settlement) return null;
  // Reuse an already-active usable allowance so repeat exchanges stay idempotent.
  const listed = await settlement.listAllowances(principal, { limit: 20, status: "active" });
  const existing = listed.items.find((allowance) => isUsableAllowance(allowance, nowMs));
  if (existing) return existing.id;

  const idempotencyKey = `federated:${jtiHash.slice(0, 48)}`;
  if (!requested) {
    const free = await settlement.ensureCurrentFreeAllowance(principal);
    return free?.id ?? null;
  }
  if (requested.window === "standing") {
    const opened = await settlement.openPreferredOrgWalletAllowance(principal, {
      limit: requested.limit,
      window: "standing",
      idempotencyKey,
    });
    return opened?.id ?? null;
  }
  // For utc-month, prefer pure free credit first so cash balance is never touched
  // unnecessarily; fall back to normal org-wallet funding if no free grant applies.
  const free = await settlement.ensureCurrentFreeAllowance(principal, {
    maxAmount: requested.limit,
  });
  if (free) return free.id;
  const opened = await settlement.openPreferredOrgWalletAllowance(principal, {
    limit: requested.limit,
    window: "utc-month",
    idempotencyKey,
  });
  return opened?.id ?? null;
}

export function createTakoformV1FederatedLoginHandler(options: TakoformV1FederatedLoginOptions) {
  const clock = options.clock ?? (() => new Date());
  const sessionTtlSeconds = options.sessionTtlSeconds ?? DEFAULT_SESSION_TTL_SECONDS;
  if (!Number.isSafeInteger(sessionTtlSeconds) || sessionTtlSeconds < 1) {
    throw new TypeError("Invalid federated login sessionTtlSeconds");
  }
  const verifier = createFederatedOidcVerifier({
    issuers: options.issuers,
    clock,
    ...(options.fetch && { fetch: options.fetch }),
  });

  return async (_request: Request, body: JsonObject): Promise<FederatedLoginResponse> => {
    const parsed = parseFederatedLoginBody(body);
    const verified = await verifier.verify(parsed.assertion);
    const now = clock();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();

    // Atomic single-use jti replay claim after cryptographic + claim verification
    // and strictly before any principal/org/session/allowance provisioning.
    const jtiHash = await sha256Hex(`${verified.issuer}\0${verified.jti}`);
    const jtiKey = `${FEDERATED_JTI_PREFIX}${jtiHash}`;
    const expiresAtMs = Math.ceil(verified.exp * 1_000) + JTI_REPLAY_GRACE_MS;
    const claimed = await options.sql.run(
      `INSERT OR IGNORE INTO tf_v1_payment_rail_journal (key, value_json, updated_at)
       VALUES (?, ?, ?)`,
      [jtiKey, JSON.stringify({ expiresAtMs, issuer: verified.issuer }), nowIso],
    );
    if (claimed.changes !== 1) {
      throw unauthenticated({ detail: "Federated login assertion has already been used." });
    }

    const principalId = await resolveOrCreatePrincipal(options.sql, verified, nowIso);
    const suspendedPrincipal = await readEffectiveSuspension(options.sql, { principalId });
    if (suspendedPrincipal) {
      throw forbidden({ detail: "account_suspended" });
    }
    const organization = await resolveOrCreateOrganization(
      options.sql,
      options.accounts,
      principalId,
    );
    const suspended = await readEffectiveSuspension(options.sql, {
      principalId,
      organizationId: organization.id,
    });
    if (suspended) {
      throw forbidden({
        detail:
          suspended.subjectKind === "organization" ? "organization_suspended" : "account_suspended",
      });
    }
    const issuerHost = new URL(verified.issuer).host;
    const issued = await options.core.issueDirectLoginSession({
      principal: `org:${organization.id}`,
      actor: principalId,
      label: parsed.label ?? organization.name,
      clientName: parsed.label ?? `federated:${issuerHost}`,
      ttlSeconds: sessionTtlSeconds,
    });
    const sessionPrincipal: PrincipalInfo = {
      principal: `org:${organization.id}`,
      label: issued.session.label,
      actor: principalId,
      sessionId: issued.session.id,
    };
    let allowanceId: string | null = null;
    try {
      allowanceId = await resolveAllowanceId(
        options.settlement,
        sessionPrincipal,
        parsed.allowance,
        jtiHash,
        nowMs,
      );
    } catch (error) {
      // Avoid leaving an orphaned active session if an explicit allowance request fails.
      await options.core
        .revokeLoginSession(sessionPrincipal, issued.session.id)
        .catch(() => undefined);
      if (error instanceof TakoformV1Error) throw error;
      throw error;
    }

    return {
      id: issued.session.id,
      status: "approved",
      organizationId: organization.id,
      allowanceId,
      expiresAt: issued.session.expiresAt,
      session: issued.session,
      credential: issued.credential,
    };
  };
}
