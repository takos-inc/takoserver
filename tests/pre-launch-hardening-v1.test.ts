import { describe, expect, test } from "bun:test";
import pricing from "../config/shared-hosted-pricing.json";
import { createAccountSsr } from "../src/account-ssr.ts";
import { buildApp } from "../src/app.ts";
import { createAccounts, createSingleUseCredentials } from "../src/auth.ts";
import { type BillingConfig, parseBillingConfig } from "../src/billing-config.ts";
import { canonicalConvergenceEmail, isSyntheticOrNoreplyEmail } from "../src/email-canonical.ts";
import {
  createGithubIdentity,
  GITHUB_ACCESS_TOKEN_URL,
  GITHUB_USER_API_URL,
  GITHUB_USER_EMAILS_API_URL,
  GithubIdentityError,
  parseGithubMinAccountAgeDays,
} from "../src/github-identity.ts";
import { createGoogleIdentity } from "../src/google-identity.ts";
import { resolveIdentity } from "../src/identity-setup.ts";
import { base64UrlEncode } from "../src/json.ts";
import { createLedger } from "../src/ledger.ts";
import { createMemoryObjectStore } from "../src/objects-mem.ts";
import {
  createOperatorAbuseControlVerifier,
  OPERATOR_ABUSE_CONTROL_PURPOSE,
} from "../src/operator-credentials.ts";
import { OrgBillingError } from "../src/org-billing.ts";
import { type Sql, SqlError } from "../src/ports.ts";
import { createRequestRateLimiter } from "../src/rate-limit.ts";
import { isTransientSqlUnavailable } from "../src/sql-error.ts";
import { createSqliteSql } from "../src/sql-sqlite.ts";
import { writeSuspension } from "../src/suspension.ts";
import {
  parseFederatedLoginIssuers,
  parseTakoformV1ApplicationConfig,
} from "../src/takoform-v1/config.ts";
import { allowanceStateConflict, forbidden, invalidRequest } from "../src/takoform-v1/problem.ts";
import { applyTakoformV1Schema } from "../src/takoform-v1/schema.ts";
import { createTakoformV1Store } from "../src/takoform-v1/store.ts";
import { migratedDatabase } from "./helpers/migrated-database.ts";

const ORIGIN = "https://api.takoserver.test";
const HOST = new URL(ORIGIN).host;
const V1_CURSOR_KEY = Buffer.alloc(32, 0x51).toString("base64url");
const GOOGLE_CLIENT_ID = "1234567890-hardening.apps.googleusercontent.com";
const GITHUB_CLIENT_ID = "Ov23liHardeningClient01";
const GITHUB_CLIENT_SECRET = "ghs_hardening_secret_never_leak_0001";

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) throw new Error(`missing ${label}`);
  return value;
}

function makeBillingConfig(
  freeCreditProviders: readonly ("google" | "github")[] = ["google", "github"],
): BillingConfig {
  return must(
    parseBillingConfig(
      JSON.stringify({
        schemaVersion: 1,
        revision: pricing.revision,
        effectiveAt: "2026-10-01T00:00:00.000Z",
        currency: "USD",
        holdTtlSeconds: 86_400,
        freeIncludedMinor: 150,
        freeCreditEligibility: "personal-org-only",
        freeCreditProviders,
        purchaseCreditExpiry: { kind: "none" },
        plans: {},
        meters: {},
      }),
    ),
    "billing config",
  );
}

function findSetCookie(response: Response, prefix: string): string {
  const found = response.headers.getSetCookie().find((header) => header.startsWith(`${prefix}=`));
  if (!found) throw new Error(`missing Set-Cookie for ${prefix}`);
  return found;
}

function cookiePair(setCookie: string): string {
  return setCookie.split(";", 1)[0] ?? "";
}

function extractFormInput(html: string, action: string, name: string): string {
  const formPattern = new RegExp(
    `<form[^>]*action="${action.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}"[^>]*>([\\s\\S]*?)<\\/form>`,
    "u",
  );
  const formMatch = formPattern.exec(html);
  if (!formMatch?.[1]) throw new Error(`missing form for action=${action}`);
  const inputPattern = new RegExp(`name="${name}"\\s+value="([^"]*)"`, "u");
  const inputMatch = inputPattern.exec(formMatch[1]);
  if (!inputMatch?.[1]) throw new Error(`missing input ${name} in form ${action}`);
  return inputMatch[1].replaceAll("&amp;", "&").replaceAll("&quot;", '"');
}

async function createHardeningFixture(
  options: {
    readonly githubMinAccountAgeDays?: number;
    readonly rateLimits?: Parameters<typeof buildApp>[0]["rateLimits"];
    readonly wrapSql?: (base: Sql) => Sql;
    readonly requireFederatedVerifiedEmail?: boolean;
    readonly initialNowIso?: string;
    readonly enableOperatorSignIn?: boolean;
  } = {},
) {
  const db = migratedDatabase();
  const rawSql = createSqliteSql(db);
  await applyTakoformV1Schema(rawSql);
  const sql = options.wrapSql ? options.wrapSql(rawSql) : rawSql;
  let now = Date.parse(options.initialNowIso ?? "2026-12-10T12:00:00.000Z");
  const clock = () => new Date(now);

  // Operator Ed25519 key pair for Abuse Kill-Switch tests.
  const operatorKeyPair = (await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const operatorPub = (await crypto.subtle.exportKey("jwk", operatorKeyPair.publicKey)) as {
    readonly kty: string;
    readonly crv: string;
    readonly x: string;
  };
  const signOperatorAbuse = async (claims: Record<string, unknown>) => {
    const nowSec = Math.floor(now / 1_000);
    const payload = base64UrlEncode(
      new TextEncoder().encode(
        JSON.stringify({
          aud: ORIGIN,
          purpose: OPERATOR_ABUSE_CONTROL_PURPOSE,
          jti: `jti_${crypto.randomUUID().replaceAll("-", "")}`,
          iat: nowSec - 1,
          exp: nowSec + 55,
          ...claims,
        }),
      ),
    );
    const sig = new Uint8Array(
      await crypto.subtle.sign(
        "Ed25519",
        operatorKeyPair.privateKey,
        new TextEncoder().encode(payload),
      ),
    );
    return `${payload}.${base64UrlEncode(sig)}`;
  };

  // Mock GitHub OAuth endpoints.
  const githubState: {
    user: Record<string, unknown>;
    emails: unknown;
  } = {
    user: {
      id: 777001,
      login: "hardened-octo",
      name: "Hardened Octo",
      created_at: "2024-01-01T00:00:00Z",
    },
    emails: [{ email: "alice.smith+gh@gmail.com", primary: true, verified: true }],
  };
  const githubFetch = async (request: Request): Promise<Response> => {
    if (request.url === GITHUB_ACCESS_TOKEN_URL) {
      return Response.json({ access_token: "gho_hardening_tok", token_type: "bearer" });
    }
    if (request.url === GITHUB_USER_API_URL) {
      return Response.json(githubState.user);
    }
    if (request.url === GITHUB_USER_EMAILS_API_URL) {
      return Response.json(githubState.emails);
    }
    return new Response("not found", { status: 404 });
  };

  // Mock Google RS256 OIDC verifier.
  const googleKeyPair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const googlePub = await crypto.subtle.exportKey("jwk", googleKeyPair.publicKey);
  const googleKid = "google-hardening-k1";
  const signGoogleIdToken = async (input: {
    readonly sub: string;
    readonly email: string;
    readonly name: string;
  }) => {
    const nowSec = Math.floor(now / 1_000);
    const header = base64UrlEncode(
      new TextEncoder().encode(JSON.stringify({ alg: "RS256", typ: "JWT", kid: googleKid })),
    );
    const body = base64UrlEncode(
      new TextEncoder().encode(
        JSON.stringify({
          iss: "https://accounts.google.com",
          aud: GOOGLE_CLIENT_ID,
          sub: input.sub,
          email: input.email,
          email_verified: true,
          name: input.name,
          iat: nowSec - 5,
          exp: nowSec + 240,
        }),
      ),
    );
    const sig = new Uint8Array(
      await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        googleKeyPair.privateKey,
        new TextEncoder().encode(`${header}.${body}`),
      ),
    );
    return `${header}.${body}.${base64UrlEncode(sig)}`;
  };
  const googleVerifier = createGoogleIdentity({
    clientId: GOOGLE_CLIENT_ID,
    clock,
    fetch: async () =>
      Response.json({
        keys: [
          {
            kty: "RSA",
            kid: googleKid,
            alg: "RS256",
            n: must(googlePub.n, "n"),
            e: must(googlePub.e, "e"),
          },
        ],
      }),
  });

  const resolved = resolveIdentity(
    options.enableOperatorSignIn
      ? { operatorPublicKeyJwk: operatorPub, operatorAudience: ORIGIN, clock }
      : {
          googleClientId: GOOGLE_CLIENT_ID,
          github: {
            clientId: GITHUB_CLIENT_ID,
            clientSecret: GITHUB_CLIENT_SECRET,
            ...(options.githubMinAccountAgeDays !== undefined
              ? { minAccountAgeDays: options.githubMinAccountAgeDays }
              : {}),
            fetch: githubFetch,
          },
          clock,
        },
  );
  const identity = {
    async verify(input: Parameters<typeof resolved.verifier.verify>[0]) {
      if (input.provider === "google" && input.method === "oidc") {
        return googleVerifier.verify(input);
      }
      return resolved.verifier.verify(input);
    },
  };
  const accounts = createAccounts({ sql, identity, clock, maxOrganizationsPerPrincipal: 1 });

  // Mock Federated ES256 issuer.
  const fedKeyPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const fedPub = await crypto.subtle.exportKey("jwk", fedKeyPair.publicKey);
  const fedKid = "fed-hardening-k1";
  const federatedIssuer = "https://idp.hardening.example";
  const federatedIssuers = parseFederatedLoginIssuers(
    JSON.stringify([
      {
        issuer: federatedIssuer,
        jwksUrl: `${federatedIssuer}/.well-known/jwks.json`,
        audience: ORIGIN,
        requireVerifiedEmail: options.requireFederatedVerifiedEmail ?? true,
      },
    ]),
  );
  const signFederatedAssertion = async (input: {
    readonly sub: string;
    readonly email: string;
    readonly emailVerified?: boolean;
    readonly name?: string;
  }) => {
    const nowSec = Math.floor(now / 1_000);
    const header = base64UrlEncode(
      new TextEncoder().encode(JSON.stringify({ alg: "ES256", typ: "JWT", kid: fedKid })),
    );
    const body = base64UrlEncode(
      new TextEncoder().encode(
        JSON.stringify({
          iss: federatedIssuer,
          aud: ORIGIN,
          sub: input.sub,
          jti: `jti_${crypto.randomUUID()}`,
          iat: nowSec - 5,
          exp: nowSec + 120,
          email: input.email,
          email_verified: input.emailVerified ?? true,
          name: input.name ?? "Fed User",
        }),
      ),
    );
    const sig = new Uint8Array(
      await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        fedKeyPair.privateKey,
        new TextEncoder().encode(`${header}.${body}`),
      ),
    );
    return `${header}.${body}.${base64UrlEncode(sig)}`;
  };

  const v1 = must(
    parseTakoformV1ApplicationConfig(
      JSON.stringify({
        enableSettlement: true,
        login: true,
        termsUrl: `${ORIGIN}/terms`,
        publicForms: true,
        publicOfferings: true,
        usageDelayLimitSeconds: 0,
      }),
      { TAKOSERVER_TAKOFORM_V1_CURSOR_KEY: V1_CURSOR_KEY },
    ),
    "v1 config",
  );

  const app = buildApp({
    sql,
    clock,
    objects: createMemoryObjectStore(),
    identity,
    identityProviders: resolved.providers,
    maxOrganizationsPerPrincipal: 1,
    operatorAbuseControl: createOperatorAbuseControlVerifier({
      publicKeyJwk: operatorPub,
      audience: ORIGIN,
      clock,
    }),
    ...(options.rateLimits ? { rateLimits: options.rateLimits } : {}),
    settlement: {
      async verify(): Promise<never> {
        throw new Error("Stripe disabled in test");
      },
    },
    billingConfig: makeBillingConfig(["google", "github"]),
    publicOrigin: ORIGIN,
    forms: [],
    hostForms: [],
    offerings: [],
    v1,
    v1SimulateMissingBackends: true,
    v1PricingConfig: pricing,
    v1FederatedLoginIssuers: federatedIssuers,
    v1FederatedLoginFetch: async () =>
      Response.json({
        keys: [
          {
            kty: "EC",
            crv: "P-256",
            x: must(fedPub.x, "x"),
            y: must(fedPub.y, "y"),
            kid: fedKid,
            alg: "ES256",
            use: "sig",
          },
        ],
      }),
  });

  async function completeGithubOAuth() {
    const startRes = await app.fetch(
      new Request(`${ORIGIN}/auth/github/start`, { headers: { host: HOST } }),
    );
    expect(startRes.status).toBe(303);
    const authorizeUrl = new URL(must(startRes.headers.get("location")));
    const state = must(authorizeUrl.searchParams.get("state"));
    const oauthSetCookie = findSetCookie(startRes, "__Host-takoserver_oauth_github");
    const callbackRes = await app.fetch(
      new Request(
        `${ORIGIN}/auth/github/callback?code=gh_${crypto.randomUUID()}&state=${encodeURIComponent(state)}`,
        {
          headers: {
            host: HOST,
            cookie: cookiePair(oauthSetCookie),
            "sec-fetch-site": "cross-site",
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
          },
        },
      ),
    );
    return { startRes, callbackRes };
  }

  return {
    db,
    sql,
    rawSql,
    app,
    accounts,
    githubState,
    clock,
    signOperatorAbuse,
    signOperatorIdentity: async (claims: Record<string, unknown>) => {
      const nowSec = Math.floor(now / 1_000);
      const payload = base64UrlEncode(
        new TextEncoder().encode(
          JSON.stringify({
            aud: ORIGIN,
            purpose: "sign-in",
            jti: `idjti_${crypto.randomUUID().replaceAll("-", "")}`,
            iat: nowSec - 1,
            exp: nowSec + 55,
            ...claims,
          }),
        ),
      );
      const sig = new Uint8Array(
        await crypto.subtle.sign(
          "Ed25519",
          operatorKeyPair.privateKey,
          new TextEncoder().encode(payload),
        ),
      );
      return `${payload}.${base64UrlEncode(sig)}`;
    },
    signGoogleIdToken,
    signFederatedAssertion,
    completeGithubOAuth,
    advanceMs: (deltaMs: number) => {
      now += deltaMs;
    },
  };
}

describe("P0-8C: SQL transient unavailable vs structural schema errors", () => {
  test("isTransientSqlUnavailable distinguishes transient D1/SQLite failures from structural missing-table/column defects", () => {
    expect(
      isTransientSqlUnavailable(new SqlError("unavailable", "SQLITE_BUSY: database is locked")),
    ).toBe(true);
    expect(isTransientSqlUnavailable(new SqlError("unavailable", "D1_OVERLOAD: overloaded"))).toBe(
      true,
    );
    expect(
      isTransientSqlUnavailable(new SqlError("unavailable", "no such table: shared_app_bindings")),
    ).toBe(false);
    expect(
      isTransientSqlUnavailable(new SqlError("unavailable", "no such column: missing_col")),
    ).toBe(false);
    expect(isTransientSqlUnavailable(new SqlError("constraint", "UNIQUE constraint failed"))).toBe(
      false,
    );
    expect(isTransientSqlUnavailable(new SqlError("invalid", "syntax error"))).toBe(false);
  });
});

describe("P0-4: Operator Abuse Kill-Switch API", () => {
  test("suspends principal with immediate revocation of sessions/API keys/federated tokens/allowances, blocks all logins & allowances with 403, rejects replay/user calls, and cleanly unsuspends", async () => {
    const fx = await createHardeningFixture();

    // 1. User signs in via Google, gets personal org + API key + Federated OIDC token + active $1.50 allowance.
    const googleSignIn = await fx.accounts.signIn({
      provider: "google",
      method: "oidc",
      assertion: await fx.signGoogleIdToken({
        sub: "google-abuse-1",
        email: "abuser@example.com",
        name: "Abuse Test",
      }),
    });
    const principalId = googleSignIn.principal.id;
    const { organization } = await fx.accounts.createPersonalOrganization({
      actor: {
        principalId,
        hostPrincipalId: principalId,
        kind: "session",
        scopes: [],
      },
    });
    const apiKey = await fx.accounts.createApiKey({
      actor: { principalId, hostPrincipalId: principalId, kind: "session", scopes: [] },
      organizationId: organization.id,
      name: "ci-key",
      scopes: ["resources:write", "wallet:read", "wallet:write"],
      expiresInSeconds: 3_600,
    });
    const fedRes = await fx.app.fetch(
      new Request(`${ORIGIN}/takoform/v1/login/federated`, {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({
          assertion: await fx.signFederatedAssertion({
            sub: "fed-abuse-1",
            email: "abuser@example.com",
          }),
        }),
      }),
    );
    expect(fedRes.status).toBe(200);
    const fedBody = (await fedRes.json()) as {
      readonly organizationId: string;
      readonly allowanceId: string;
      readonly credential: { readonly token: string };
    };
    expect(fedBody.organizationId).toBe(organization.id);
    expect(fedBody.allowanceId).toBeString();

    // Sanity check: API key works BEFORE suspension.
    const apiKeyBefore = await fx.app.fetch(
      new Request(`${ORIGIN}/takoform/v1/allowances`, {
        headers: { host: HOST, authorization: `Bearer ${apiKey.secret}` },
      }),
    );
    expect(apiKeyBefore.status).toBe(200);

    // Normal user CANNOT call operator abuse endpoints (even with their valid session or API key).
    const userAttempt = await fx.app.fetch(
      new Request(`${ORIGIN}/v1/operator/abuse/suspend`, {
        method: "POST",
        headers: {
          host: HOST,
          authorization: `Bearer ${googleSignIn.sessionToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ assertion: "not-a-valid-operator-assertion" }),
      }),
    );
    expect(userAttempt.status).toBe(401);

    // 2. Operator suspends principal with signed Ed25519 assertion.
    const suspendAssertion = await fx.signOperatorAbuse({
      action: "suspend",
      subjectKind: "principal",
      subjectId: principalId,
      reason: "Crypto mining abuse",
    });
    const suspendRes = await fx.app.fetch(
      new Request(`${ORIGIN}/v1/operator/abuse/suspend`, {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({ assertion: suspendAssertion }),
      }),
    );
    expect(suspendRes.status).toBe(200);
    const suspendBody = (await suspendRes.json()) as {
      readonly suspension: { readonly suspended: boolean; readonly reason: string };
      readonly revoked: {
        readonly authTokens: number;
        readonly loginSessions: number;
        readonly allowances: number;
      };
    };
    expect(suspendBody.suspension.suspended).toBe(true);
    expect(suspendBody.suspension.reason).toBe("Crypto mining abuse");
    expect(suspendBody.revoked.authTokens).toBeGreaterThanOrEqual(2);
    expect(suspendBody.revoked.loginSessions).toBeGreaterThanOrEqual(1);
    expect(suspendBody.revoked.allowances).toBeGreaterThanOrEqual(1);

    // Replaying the exact same suspend assertion MUST fail (single-use!).
    const replayRes = await fx.app.fetch(
      new Request(`${ORIGIN}/v1/operator/abuse/suspend`, {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({ assertion: suspendAssertion }),
      }),
    );
    expect(replayRes.status).toBe(401);

    // 3. Existing tokens are immediately dead, allowance is closed (host_terminated), and ALL logins fail 403!
    const meCheck = await fx.app.fetch(
      new Request(`${ORIGIN}/v1/me`, {
        headers: { host: HOST, authorization: `Bearer ${googleSignIn.sessionToken}` },
      }),
    );
    expect(meCheck.status).toBe(401); // Revoked immediately in DB!

    const apiKeyCheck = await fx.app.fetch(
      new Request(`${ORIGIN}/takoform/v1/allowances`, {
        headers: { host: HOST, authorization: `Bearer ${apiKey.secret}` },
      }),
    );
    expect(apiKeyCheck.status).toBe(401); // Revoked immediately in DB!

    const fedTokenCheck = await fx.app.fetch(
      new Request(`${ORIGIN}/takoform/v1/allowances`, {
        headers: { host: HOST, authorization: `Bearer ${fedBody.credential.token}` },
      }),
    );
    expect(fedTokenCheck.status).toBe(401); // Revoked immediately in DB!

    const allowanceRow = (
      await fx.sql.query("SELECT state, settlement_json FROM tf_v1_allowances WHERE id = ?", [
        fedBody.allowanceId,
      ])
    )[0];
    expect(allowanceRow?.state).toBe("closed");
    expect(String(allowanceRow?.settlement_json)).toContain('"closeReason":"host_terminated"');

    // Subsequent Google OIDC login blocked 403 account_suspended!
    await expect(
      fx.accounts.signIn({
        provider: "google",
        method: "oidc",
        assertion: await fx.signGoogleIdToken({
          sub: "google-abuse-1",
          email: "abuser@example.com",
          name: "Abuse Test",
        }),
      }),
    ).rejects.toMatchObject({ code: "account_suspended" });

    // Subsequent GitHub OAuth login for same verified email blocked 403!
    fx.githubState.emails = [{ email: "abuser@example.com", primary: true, verified: true }];
    const ghBlocked = await fx.completeGithubOAuth();
    expect(ghBlocked.callbackRes.status).toBe(403);
    expect(await ghBlocked.callbackRes.text()).toContain("Account suspended");

    // Subsequent Federated OIDC login blocked 403 account_suspended!
    const fedBlocked = await fx.app.fetch(
      new Request(`${ORIGIN}/takoform/v1/login/federated`, {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({
          assertion: await fx.signFederatedAssertion({
            sub: "fed-abuse-1",
            email: "abuser@example.com",
          }),
        }),
      }),
    );
    expect(fedBlocked.status).toBe(403);
    expect(await fedBlocked.text()).toContain("account_suspended");

    // Direct settlement engine allowance open ALSO refused 403!
    await expect(
      fx.app.takoformV1Host?.settlement?.openPreferredOrgWalletAllowance(
        { principal: `org:${organization.id}`, actor: principalId, label: organization.name },
        { limit: "1.00", window: "utc-month", idempotencyKey: `open-${crypto.randomUUID()}` },
      ),
    ).rejects.toMatchObject({ status: 403, detail: "account_suspended" });

    // 4. Operator unsuspends -> user can sign in cleanly again (old revoked tokens remain dead).
    const unsuspendRes = await fx.app.fetch(
      new Request(`${ORIGIN}/v1/operator/abuse/unsuspend`, {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({
          assertion: await fx.signOperatorAbuse({
            action: "unsuspend",
            subjectKind: "principal",
            subjectId: principalId,
          }),
        }),
      }),
    );
    expect(unsuspendRes.status).toBe(200);
    const freshSignIn = await fx.accounts.signIn({
      provider: "google",
      method: "oidc",
      assertion: await fx.signGoogleIdToken({
        sub: "google-abuse-1",
        email: "abuser@example.com",
        name: "Abuse Test",
      }),
    });
    expect(freshSignIn.principal.id).toBe(principalId);
    // Previously revoked API key stays revoked even after unsuspend!
    expect(await fx.accounts.authenticate(`Bearer ${apiKey.secret}`)).toBeNull();

    // 5. Organization-level suspension blocks federated login & allowances with 403 organization_suspended.
    const suspendOrgRes = await fx.app.fetch(
      new Request(`${ORIGIN}/v1/operator/abuse/suspend`, {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({
          assertion: await fx.signOperatorAbuse({
            action: "suspend",
            subjectKind: "organization",
            subjectId: organization.id,
            reason: "Org abuse",
          }),
        }),
      }),
    );
    expect(suspendOrgRes.status).toBe(200);
    const fedOrgBlocked = await fx.app.fetch(
      new Request(`${ORIGIN}/takoform/v1/login/federated`, {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({
          assertion: await fx.signFederatedAssertion({
            sub: "fed-abuse-1",
            email: "abuser@example.com",
          }),
        }),
      }),
    );
    expect(fedOrgBlocked.status).toBe(403);
    expect(await fedOrgBlocked.text()).toContain("organization_suspended");
  });
});

describe("P0-5 & P1-1: Free-credit Sybil protection, Gmail canonicalization, GitHub account age, and rate limiting", () => {
  test("canonicalizes Gmail/Googlemail (+alias and dots), blocks free credit on synthetic/noreply emails, and prevents 3x free-credit farming", async () => {
    expect(canonicalConvergenceEmail("Alice.Smith+work@Gmail.com")).toBe("alicesmith@gmail.com");
    expect(canonicalConvergenceEmail("a.l.i.c.e.s.m.i.t.h+tag@googlemail.com")).toBe(
      "alicesmith@gmail.com",
    );
    expect(canonicalConvergenceEmail("12345+octo@users.noreply.github.com")).toBeNull();
    expect(canonicalConvergenceEmail("federated-abc@invalid.local")).toBeNull();
    expect(isSyntheticOrNoreplyEmail("12345+octo@users.noreply.github.com")).toBe(true);
    expect(isSyntheticOrNoreplyEmail("federated-abc@invalid.local")).toBe(true);

    // 1. Gmail / Googlemail variants across Google OIDC + GitHub OAuth + Federated OIDC converge to 1 principal & 1 $1.50 org!
    const fx = await createHardeningFixture();
    const g1 = await fx.accounts.signIn({
      provider: "google",
      method: "oidc",
      assertion: await fx.signGoogleIdToken({
        sub: "google-gmail-1",
        email: "Alice.Smith+first@gmail.com",
        name: "Alice",
      }),
    });
    const org1 = await fx.accounts.createPersonalOrganization({
      actor: {
        principalId: g1.principal.id,
        hostPrincipalId: g1.principal.id,
        kind: "session",
        scopes: [],
      },
    });
    fx.githubState.emails = [
      { email: "alicesmith+github@googlemail.com", primary: true, verified: true },
    ];
    const gh = await fx.completeGithubOAuth();
    expect(gh.callbackRes.status).toBe(303);
    const ghCookie = cookiePair(findSetCookie(gh.callbackRes, "__Host-takoserver_session"));
    const ghActor = await fx.accounts.authenticate(`Bearer ${ghCookie.split("=")[1]}`);
    expect(ghActor?.principalId).toBe(g1.principal.id);

    const fedRes = await fx.app.fetch(
      new Request(`${ORIGIN}/takoform/v1/login/federated`, {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({
          assertion: await fx.signFederatedAssertion({
            sub: "fed-gmail-1",
            email: "a.l.i.c.e.s.m.i.t.h+fed@gmail.com",
          }),
        }),
      }),
    );
    expect(fedRes.status).toBe(200);
    const fedBody = (await fedRes.json()) as {
      readonly organizationId: string;
      readonly session: { readonly actor: string };
    };
    expect(fedBody.session.actor).toBe(g1.principal.id);
    expect(fedBody.organizationId).toBe(org1.organization.id);
    expect(await fx.sql.query("SELECT id FROM principals")).toHaveLength(1);
    expect(await fx.sql.query("SELECT id FROM orgs")).toHaveLength(1);

    // 2. GitHub @users.noreply.github.com personal org gets $0 free credit!
    const fxNoreply = await createHardeningFixture();
    fxNoreply.githubState.user = { id: 888001, login: "noreply-dev", name: "NoReply" };
    fxNoreply.githubState.emails = [
      { email: "888001+noreply-dev@users.noreply.github.com", primary: true, verified: true },
    ];
    const ghNoreply = await fxNoreply.completeGithubOAuth();
    expect(ghNoreply.callbackRes.status).toBe(303);
    const noreplyOrg = (
      await fxNoreply.sql.query("SELECT org_id FROM personal_organizations LIMIT 1")
    )[0];
    expect(noreplyOrg?.org_id).toBeString();
    expect(
      (await fxNoreply.app.orgBilling?.creditBreakdown(String(noreplyOrg?.org_id)))
        ?.freeAvailableMicros,
    ).toBe(0);

    // 3. Synthetic federated-*@invalid.local personal org (requireVerifiedEmail=false) gets $0 free credit!
    const fxSynth = await createHardeningFixture({ requireFederatedVerifiedEmail: false });
    const synthRes = await fxSynth.app.fetch(
      new Request(`${ORIGIN}/takoform/v1/login/federated`, {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({
          assertion: await fxSynth.signFederatedAssertion({
            sub: "unverified-sybil-1",
            email: "unverified@example.com",
            emailVerified: false,
          }),
        }),
      }),
    );
    expect(synthRes.status).toBe(200);
    const synthBody = (await synthRes.json()) as {
      readonly organizationId: string;
      readonly allowanceId: string | null;
    };
    expect(synthBody.allowanceId).toBeNull();
    expect(
      (await fxSynth.app.orgBilling?.creditBreakdown(synthBody.organizationId))
        ?.freeAvailableMicros,
    ).toBe(0);

    // 4. Defense-in-depth in org-billing: two distinct legacy principals with canonical-equal Gmail aliases
    //    only grant $1.50 free credit to the earliest personal org!
    const fxDedup = await createHardeningFixture();
    await fxDedup.sql.run(
      "INSERT INTO principals (id, provider, provider_subject, email, display_name, created_at) VALUES (?, 'google', ?, ?, ?, ?)",
      ["prn_gm_1", "sub_gm_1", "bob.jones+a@gmail.com", "Bob 1", "2026-12-01T00:00:00.000Z"],
    );
    const gmOrg1 = await fxDedup.accounts.createPersonalOrganization({
      actor: { principalId: "prn_gm_1", hostPrincipalId: "prn_gm_1", kind: "session", scopes: [] },
    });
    fxDedup.advanceMs(1_000);
    await fxDedup.sql.run(
      "INSERT INTO principals (id, provider, provider_subject, email, display_name, created_at) VALUES (?, 'github', ?, ?, ?, ?)",
      ["prn_gm_2", "sub_gm_2", "bobjones+b@googlemail.com", "Bob 2", "2026-12-02T00:00:00.000Z"],
    );
    const gmOrg2 = await fxDedup.accounts.createPersonalOrganization({
      actor: { principalId: "prn_gm_2", hostPrincipalId: "prn_gm_2", kind: "session", scopes: [] },
    });
    expect(
      (await fxDedup.app.orgBilling?.creditBreakdown(gmOrg1.organization.id))?.freeAvailableMicros,
    ).toBe(1_500_000);
    expect(
      (await fxDedup.app.orgBilling?.creditBreakdown(gmOrg2.organization.id))?.freeAvailableMicros,
    ).toBe(0);
  });

  test("enforces configurable minGithubAccountAgeDays and returns 403 for newly created GitHub accounts", async () => {
    const fixedNow = () => new Date("2026-12-10T12:00:00.000Z");
    const mockFetch = (createdAt: string) => async (request: Request) => {
      if (request.url === GITHUB_ACCESS_TOKEN_URL) {
        return Response.json({ access_token: "gho_age_tok", token_type: "bearer" });
      }
      if (request.url === GITHUB_USER_API_URL) {
        return Response.json({ id: 9001, login: "newacct", name: "New", created_at: createdAt });
      }
      if (request.url === GITHUB_USER_EMAILS_API_URL) {
        return Response.json([{ email: "newacct@example.com", primary: true, verified: true }]);
      }
      return new Response("not found", { status: 404 });
    };

    const tooNewVerifier = createGithubIdentity({
      clientId: GITHUB_CLIENT_ID,
      clientSecret: GITHUB_CLIENT_SECRET,
      minAccountAgeDays: 7,
      clock: fixedNow,
      fetch: mockFetch("2026-12-08T00:00:00Z"),
    });
    await expect(
      tooNewVerifier.verify({
        provider: "github",
        method: "oauth",
        assertion: "code-new",
        audience: ORIGIN,
      }),
    ).rejects.toThrow(new GithubIdentityError("account_too_new"));

    const oldEnoughVerifier = createGithubIdentity({
      clientId: GITHUB_CLIENT_ID,
      clientSecret: GITHUB_CLIENT_SECRET,
      minAccountAgeDays: 7,
      clock: fixedNow,
      fetch: mockFetch("2026-11-01T00:00:00Z"),
    });
    const verified = await oldEnoughVerifier.verify({
      provider: "github",
      method: "oauth",
      assertion: "code-old",
      audience: ORIGIN,
    });
    expect(verified.email).toBe("newacct@example.com");

    // End-to-end callback returns 403 for brand-new GitHub account when minAccountAgeDays=7.
    const fx = await createHardeningFixture({ githubMinAccountAgeDays: 7 });
    fx.githubState.user = {
      id: 9002,
      login: "brandnew",
      name: "Brand New",
      created_at: "2026-12-09T12:00:00Z",
    };
    const res = await fx.completeGithubOAuth();
    expect(res.callbackRes.status).toBe(403);
    expect(await res.callbackRes.text()).toContain("minimum account age");
  });

  test("enforces rate limiting with bounded per-isolate fallback and Cloudflare Rate Limiter binding preference", async () => {
    const fx = await createHardeningFixture({
      rateLimits: {
        rules: {
          auth: { maxRequests: 2, windowSeconds: 60 },
          org_write: { maxRequests: 1, windowSeconds: 60 },
        },
        bindings: {
          login: {
            async limit() {
              return { success: false };
            },
          },
        },
      },
    });

    // Cloudflare binding rejects /takoform/v1/login/* immediately with 429 Problem JSON + Retry-After.
    const loginBlocked = await fx.app.fetch(
      new Request(`${ORIGIN}/takoform/v1/login/federated`, {
        method: "POST",
        headers: {
          host: HOST,
          "content-type": "application/json",
          "cf-connecting-ip": "203.0.113.10",
        },
        body: JSON.stringify({ assertion: "ignored" }),
      }),
    );
    expect(loginBlocked.status).toBe(429);
    expect(loginBlocked.headers.get("retry-after")).toBe("60");
    expect(loginBlocked.headers.get("content-type")).toContain("application/problem+json");

    // Per-isolate fallback allows 2 requests to /auth/github/start then rejects the 3rd with 429.
    for (let i = 0; i < 2; i += 1) {
      const ok = await fx.app.fetch(
        new Request(`${ORIGIN}/auth/github/start`, {
          headers: { host: HOST, "cf-connecting-ip": "203.0.113.11" },
        }),
      );
      expect(ok.status).toBe(303);
    }
    const authLimited = await fx.app.fetch(
      new Request(`${ORIGIN}/auth/github/start`, {
        headers: { host: HOST, "cf-connecting-ip": "203.0.113.11" },
      }),
    );
    expect(authLimited.status).toBe(429);
    expect(Number(authLimited.headers.get("retry-after"))).toBeGreaterThan(0);

    // Advancing past window resets quota cleanly.
    fx.advanceMs(61_000);
    const afterWindow = await fx.app.fetch(
      new Request(`${ORIGIN}/auth/github/start`, {
        headers: { host: HOST, "cf-connecting-ip": "203.0.113.11" },
      }),
    );
    expect(afterWindow.status).toBe(303);
  });
});

describe("P0-10, P0-12, P1-4, P2-1: Privacy, Terms, Healthz/Readyz, Security Headers, Logging, and Bounded GC", () => {
  test("serves /privacy, updated /terms (Takos Inc., contacts, Japan governing law), /healthz, /readyz, and strict security headers on GET / and API routes", async () => {
    let failReadyProbe = false;
    const fx = await createHardeningFixture({
      wrapSql: (base) => ({
        query: (statement, params) => {
          if (failReadyProbe && statement.trim() === "SELECT 1 AS ok") {
            return Promise.reject(new SqlError("unavailable", "D1 unreachable"));
          }
          return base.query(statement, params);
        },
        run: (statement, params) => base.run(statement, params),
        batch: (statements) => base.batch(statements),
      }),
    });

    // GET / carries full security headers!
    const rootRes = await fx.app.fetch(new Request(`${ORIGIN}/`, { headers: { host: HOST } }));
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get("strict-transport-security")).toBe(
      "max-age=31536000; includeSubDomains",
    );
    expect(rootRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(rootRes.headers.get("x-frame-options")).toBe("DENY");
    expect(rootRes.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    const rootHtml = await rootRes.text();
    expect(rootHtml).toContain('href="/privacy"');
    expect(rootHtml).not.toContain("—");

    // GET /privacy and /privacy/
    for (const path of ["/privacy", "/privacy/"]) {
      const privacyRes = await fx.app.fetch(
        new Request(`${ORIGIN}${path}`, { headers: { host: HOST } }),
      );
      expect(privacyRes.status).toBe(200);
      expect(privacyRes.headers.get("strict-transport-security")).toBe(
        "max-age=31536000; includeSubDomains",
      );
      const html = await privacyRes.text();
      expect(html).toContain("Takos Inc.");
      expect(html).toContain("Google OIDC");
      expect(html).toContain("GitHub OAuth");
      expect(html).toContain("Federated OIDC");
      expect(html).toContain("Cloudflare");
      expect(html).toContain("support@takos.jp");
    }

    // GET /terms includes Takos Inc., contacts, /privacy link, and governing law (Japan).
    const termsRes = await fx.app.fetch(
      new Request(`${ORIGIN}/terms`, { headers: { host: HOST } }),
    );
    expect(termsRes.status).toBe(200);
    const termsHtml = await termsRes.text();
    expect(termsHtml).toContain("Takos Inc.");
    expect(termsHtml).toContain("support@takos.jp");
    expect(termsHtml).toContain("abuse@takos.jp");
    expect(termsHtml).toContain('href="/privacy"');
    expect(termsHtml).toContain("laws of Japan");

    // GET /healthz & /readyz
    const healthRes = await fx.app.fetch(
      new Request(`${ORIGIN}/healthz`, { headers: { host: HOST } }),
    );
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ ok: true, status: "ok" });

    const readyOk = await fx.app.fetch(
      new Request(`${ORIGIN}/readyz`, { headers: { host: HOST } }),
    );
    expect(readyOk.status).toBe(200);
    expect(await readyOk.json()).toEqual({ ok: true, status: "ready" });

    failReadyProbe = true;
    const readyFail = await fx.app.fetch(
      new Request(`${ORIGIN}/readyz`, { headers: { host: HOST } }),
    );
    expect(readyFail.status).toBe(503);
    expect(readyFail.headers.get("retry-after")).toBe("1");
    expect(await readyFail.json()).toEqual({ ok: false, status: "unavailable" });
  });

  test("emits redacted structured console.error with requestId on v1 500 errors and includes requestId in response", async () => {
    const logged: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map((a) => String(a)).join(" "));
    };
    try {
      const fx = await createHardeningFixture({
        wrapSql: (base) => ({
          query: (statement, params) => {
            if (statement.includes("FROM tf_v1_resources")) {
              return Promise.reject(new Error("boom secret=super-secret-value"));
            }
            return base.query(statement, params);
          },
          run: (statement, params) => base.run(statement, params),
          batch: (statements) => base.batch(statements),
        }),
      });
      const fedRes = await fx.app.fetch(
        new Request(`${ORIGIN}/takoform/v1/login/federated`, {
          method: "POST",
          headers: { host: HOST, "content-type": "application/json" },
          body: JSON.stringify({
            assertion: await fx.signFederatedAssertion({
              sub: "fed-log-1",
              email: "logger@example.com",
            }),
          }),
        }),
      );
      const fedBody = (await fedRes.json()) as { readonly credential: { readonly token: string } };
      const errRes = await fx.app.fetch(
        new Request(`${ORIGIN}/takoform/v1/resources`, {
          headers: { host: HOST, authorization: `Bearer ${fedBody.credential.token}` },
        }),
      );
      expect(errRes.status).toBe(500);
      const reqIdHeader = must(errRes.headers.get("x-request-id"), "x-request-id");
      const errBody = (await errRes.json()) as { readonly requestId?: string };
      expect(errBody.requestId).toBe(reqIdHeader);
      expect(logged.length).toBeGreaterThanOrEqual(1);
      const parsed = JSON.parse(must(logged.at(-1))) as Record<string, unknown>;
      expect(parsed.event).toBe("takoserver.v1.internal_error");
      expect(parsed.requestId).toBe(reqIdHeader);
      expect(parsed.method).toBe("GET");
      expect(parsed.path).toBe("/takoform/v1/resources");
      expect(parsed.errorName).toBe("Error");
      // Redacted: must NEVER leak raw error message / secrets!
      expect(JSON.stringify(parsed)).not.toContain("super-secret-value");
    } finally {
      console.error = origError;
    }
  });

  test("gcExpiredState reaps expired auth_tokens, tf_v1_login_sessions, tf_v1_login_pending (LIMIT <= 200) and runtime_grant_replays prune is bounded to 200", async () => {
    const fx = await createHardeningFixture();
    const nowMs = fx.clock().getTime();
    const expiredIso = new Date(nowMs - 60_000).toISOString();
    const liveIso = new Date(nowMs + 3_600_000).toISOString();

    // Seed 205 expired + 1 live auth_tokens
    for (let i = 0; i < 205; i += 1) {
      await fx.sql.run(
        `INSERT INTO auth_tokens (secret_digest, id, kind, principal_id, org_id, name, scopes_json, created_at, expires_at)
         VALUES (?, ?, 'session', 'prn_1', NULL, 's', '[]', ?, ?)`,
        [`sha256:${String(i).padStart(64, "0")}`, `tok_exp_${i}`, expiredIso, expiredIso],
      );
    }
    await fx.sql.run(
      `INSERT INTO auth_tokens (secret_digest, id, kind, principal_id, org_id, name, scopes_json, created_at, expires_at)
       VALUES (?, ?, 'session', 'prn_1', NULL, 's', '[]', ?, ?)`,
      [`sha256:${"f".repeat(64)}`, "tok_live", expiredIso, liveIso],
    );

    // Seed 2 expired + 1 live tf_v1_login_sessions
    for (let i = 0; i < 2; i += 1) {
      await fx.sql.run(
        `INSERT INTO tf_v1_login_sessions (id, token_hash, principal, actor, label, client_name, created_at, expires_at)
         VALUES (?, ?, 'org:1', 'prn_1', 'org', 'cli', ?, ?)`,
        [`ses_exp_${i}`, `hash_exp_${i}`, expiredIso, expiredIso],
      );
    }
    await fx.sql.run(
      `INSERT INTO tf_v1_login_sessions (id, token_hash, principal, actor, label, client_name, created_at, expires_at)
       VALUES (?, ?, 'org:1', 'prn_1', 'org', 'cli', ?, ?)`,
      ["ses_live", "hash_live", expiredIso, liveIso],
    );

    // Seed 2 expired + 1 live tf_v1_login_pending
    for (let i = 0; i < 2; i += 1) {
      await fx.sql.run(
        `INSERT INTO tf_v1_login_pending (id, poll_secret_hash, user_code, client_name, state, expires_at_ms, created_at)
         VALUES (?, ?, ?, 'cli', 'pending', ?, ?)`,
        [`pend_exp_${i}`, `ph_${i}`, `CODEEXP${i}`, nowMs - 1_000, expiredIso],
      );
    }
    await fx.sql.run(
      `INSERT INTO tf_v1_login_pending (id, poll_secret_hash, user_code, client_name, state, expires_at_ms, created_at)
       VALUES (?, ?, ?, 'cli', 'pending', ?, ?)`,
      ["pend_live", "ph_live", "CODELIVE", nowMs + 60_000, expiredIso],
    );

    const store = createTakoformV1Store({
      sql: fx.sql,
      cursorKey: new Uint8Array(32).fill(1),
      nowMs: () => nowMs,
    });
    const firstPass = await store.gcExpiredState(nowMs, 256);
    // Auth cleanup is strictly capped at 200 per pass!
    expect(firstPass.authTokens).toBe(200);
    expect(firstPass.loginSessions).toBe(2);
    expect(firstPass.loginPending).toBe(2);
    expect(await fx.sql.query("SELECT id FROM auth_tokens")).toHaveLength(6); // 5 remaining expired + 1 live
    expect(await fx.sql.query("SELECT id FROM tf_v1_login_sessions")).toEqual([{ id: "ses_live" }]);
    expect(await fx.sql.query("SELECT id FROM tf_v1_login_pending")).toEqual([{ id: "pend_live" }]);

    const secondPass = await store.gcExpiredState(nowMs, 256);
    expect(secondPass.authTokens).toBe(5);
    expect(await fx.sql.query("SELECT id FROM auth_tokens")).toEqual([{ id: "tok_live" }]);

    // Bounded inline prune on runtime_grant_replays (<= 200 per spend).
    const nowSec = Math.floor(nowMs / 1_000);
    for (let i = 0; i < 210; i += 1) {
      await fx.sql.run(
        `INSERT INTO runtime_grant_replays (grant_id, expires_at_epoch_seconds, consumed_at_epoch_seconds)
         VALUES (?, ?, ?)`,
        [`test-ns:sha256:${String(i).padStart(64, "0")}`, nowSec - 600, nowSec - 700],
      );
    }
    const singleUse = createSingleUseCredentials(fx.sql, fx.clock);
    await singleUse.spend({
      namespace: "test-ns",
      digest: `sha256:${"a".repeat(64)}`,
      expiresAtEpochSeconds: nowSec + 300,
    });
    // 210 expired - 200 pruned + 1 newly inserted = 11 rows remaining!
    const remainingReplays = await fx.sql.query(
      "SELECT grant_id FROM runtime_grant_replays WHERE grant_id > 'test-ns:' AND grant_id < 'test-ns;'",
    );
    expect(remainingReplays).toHaveLength(11);
  });
});

describe("P1-6, P1-8, P2-2: Console Create Allowance, Confirm Close, Quickstart, Consent & Bilingual Auth Pages", () => {
  test("creates Allowance from /account?tab=billing, requires confirmClose=yes on Close, includes TAKOFORM_ALLOWANCE_ID in quickstarts, and renders bilingual JP/EN /account/signin & /takoform/v1/login/approve", async () => {
    const fx = await createHardeningFixture();

    // 1. /account/signin consent notice + bilingual EN/JA (?lang=ja and Accept-Language: ja).
    const enSignin = await fx.app.fetch(
      new Request(`${ORIGIN}/account/signin`, { headers: { host: HOST } }),
    );
    expect(enSignin.status).toBe(200);
    const enHtml = await enSignin.text();
    expect(enHtml).toContain('<html lang="en">');
    expect(enHtml).toContain("By signing in, you agree to the");
    expect(enHtml).toContain('href="/terms"');
    expect(enHtml).toContain('href="/privacy"');
    expect(enHtml).toContain("Sign in with Google");
    expect(enHtml).toContain("Sign in with GitHub");

    const jaSigninQuery = await fx.app.fetch(
      new Request(`${ORIGIN}/account/signin?lang=ja`, { headers: { host: HOST } }),
    );
    expect(jaSigninQuery.status).toBe(200);
    const jaHtml = await jaSigninQuery.text();
    expect(jaHtml).toContain('<html lang="ja">');
    expect(jaHtml).toContain("サインインすることで");
    expect(jaHtml).toContain("プライバシーポリシー");
    expect(jaHtml).toContain("Google でサインイン");
    expect(jaHtml).toContain("GitHub でサインイン");

    const jaSigninHeader = await fx.app.fetch(
      new Request(`${ORIGIN}/account/signin`, {
        headers: { host: HOST, "accept-language": "ja-JP,ja;q=0.9,en;q=0.5" },
      }),
    );
    expect(await jaSigninHeader.text()).toContain('<html lang="ja">');

    // 2. Sign in via GitHub OAuth to get browser session cookie + personal org ($1.50 free credit).
    fx.githubState.emails = [{ email: "console-ux@example.com", primary: true, verified: true }];
    const gh = await fx.completeGithubOAuth();
    expect(gh.callbackRes.status).toBe(303);
    const sessionCookie = cookiePair(findSetCookie(gh.callbackRes, "__Host-takoserver_session"));
    const orgRow = (await fx.sql.query("SELECT org_id FROM personal_organizations LIMIT 1"))[0];
    const orgId = String(orgRow?.org_id);

    // 3. /takoform/v1/login/approve supports JP/EN + links /privacy.
    const approveJa = await fx.app.fetch(
      new Request(`${ORIGIN}/takoform/v1/login/approve?lang=ja`, {
        headers: { host: HOST, cookie: sessionCookie },
      }),
    );
    expect(approveJa.status).toBe(200);
    const approveJaHtml = await approveJa.text();
    expect(approveJaHtml).toContain('<html lang="ja">');
    expect(approveJaHtml).toContain("デバイスログインを承認");
    expect(approveJaHtml).toContain('href="/privacy"');

    // 4. Overview & Access quickstarts include TAKOFORM_ALLOWANCE_ID and zero em-dashes!
    const overviewRes = await fx.app.fetch(
      new Request(`${ORIGIN}/account?org=${encodeURIComponent(orgId)}`, {
        headers: { host: HOST, cookie: sessionCookie },
      }),
    );
    const overviewHtml = await overviewRes.text();
    expect(overviewHtml).toContain("export TAKOFORM_ALLOWANCE_ID=");
    expect(overviewHtml).not.toContain("&mdash;");
    expect(overviewHtml).not.toContain("—");

    const accessRes = await fx.app.fetch(
      new Request(`${ORIGIN}/account?org=${encodeURIComponent(orgId)}&tab=access`, {
        headers: { host: HOST, cookie: sessionCookie },
      }),
    );
    expect(await accessRes.text()).toContain("export TAKOFORM_ALLOWANCE_ID=");

    // 5. Billing tab has Create Allowance form -> open $1.50 utc-month allowance via POST!
    const billingRes = await fx.app.fetch(
      new Request(`${ORIGIN}/account?org=${encodeURIComponent(orgId)}&tab=billing`, {
        headers: { host: HOST, cookie: sessionCookie },
      }),
    );
    const billingHtml = await billingRes.text();
    expect(billingHtml).toContain("Create Allowance");
    const createCsrf = extractFormInput(billingHtml, "/account/takoform-v1/allowances", "csrf");
    const createAllowanceRes = await fx.app.fetch(
      new Request(`${ORIGIN}/account/takoform-v1/allowances`, {
        method: "POST",
        headers: {
          host: HOST,
          origin: ORIGIN,
          cookie: sessionCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          organizationId: orgId,
          csrf: createCsrf,
          maxAmount: "1.50",
          window: "utc-month",
        }).toString(),
      }),
    );
    expect(createAllowanceRes.status).toBe(303);
    expect(createAllowanceRes.headers.get("location")).toBe(
      `/account?org=${encodeURIComponent(orgId)}&tab=billing&notice=allowance_created`,
    );

    // Reload billing tab: newly created allowance has <details> + confirmClose checkbox!
    const billingWithAllowance = await (
      await fx.app.fetch(
        new Request(`${ORIGIN}/account?org=${encodeURIComponent(orgId)}&tab=billing`, {
          headers: { host: HOST, cookie: sessionCookie },
        }),
      )
    ).text();
    expect(billingWithAllowance).toContain('name="confirmClose" value="yes" required');
    const allowanceRow = (await fx.sql.query("SELECT id FROM tf_v1_allowances LIMIT 1"))[0];
    const allowanceId = String(allowanceRow?.id);
    const closeAction = `/account/takoform-v1/allowances/${encodeURIComponent(allowanceId)}/close`;
    const closeCsrf = extractFormInput(billingWithAllowance, closeAction, "csrf");

    // Closing WITHOUT confirmClose=yes is refused 400!
    const unconfirmedClose = await fx.app.fetch(
      new Request(`${ORIGIN}${closeAction}`, {
        method: "POST",
        headers: {
          host: HOST,
          origin: ORIGIN,
          cookie: sessionCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ organizationId: orgId, csrf: closeCsrf }).toString(),
      }),
    );
    expect(unconfirmedClose.status).toBe(400);

    // Closing WITH confirmClose=yes succeeds 303!
    const confirmedClose = await fx.app.fetch(
      new Request(`${ORIGIN}${closeAction}`, {
        method: "POST",
        headers: {
          host: HOST,
          origin: ORIGIN,
          cookie: sessionCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          organizationId: orgId,
          csrf: closeCsrf,
          confirmClose: "yes",
        }).toString(),
      }),
    );
    expect(confirmedClose.status).toBe(303);
    expect(confirmedClose.headers.get("location")).toBe(
      `/account?org=${encodeURIComponent(orgId)}&tab=billing&notice=allowance_closed`,
    );
  });
});

describe("Review regression checks (P0-1, P1-1, P1-2, P1-3, P2)", () => {
  test("P0-1: organization suspension blocks active browser sessions across v1, /v1/organizations/:id/api-keys, /account, and /takoform/v1/login/approve (403, no Retry-After) without leaking existence to non-owners", async () => {
    const fx = await createHardeningFixture();

    // Owner signs in via Google and gets personal org + active browser session.
    const ownerSignIn = await fx.accounts.signIn({
      provider: "google",
      method: "oidc",
      assertion: await fx.signGoogleIdToken({
        sub: "google-org-susp-owner",
        email: "org-owner@example.com",
        name: "Org Owner",
      }),
    });
    const ownerOrg = (
      await fx.accounts.createPersonalOrganization({
        actor: {
          principalId: ownerSignIn.principal.id,
          hostPrincipalId: ownerSignIn.principal.id,
          kind: "session",
          scopes: [],
        },
      })
    ).organization;

    // Unrelated user (non-owner) signs in to verify suspension status cannot be probed.
    const otherSignIn = await fx.accounts.signIn({
      provider: "google",
      method: "oidc",
      assertion: await fx.signGoogleIdToken({
        sub: "google-org-susp-other",
        email: "other-user@example.com",
        name: "Other User",
      }),
    });

    // Start a device login to obtain a live userCode for /takoform/v1/login/approve.
    const startLoginRes = await fx.app.fetch(
      new Request(`${ORIGIN}/takoform/v1/login`, {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({ clientName: "cli-test" }),
      }),
    );
    expect(startLoginRes.status).toBe(202);
    const loginPayload = (await startLoginRes.json()) as { readonly userCode: string };

    // Suspend ONLY the organization (NOT the principal) while browser session remains active.
    const suspendOrgRes = await fx.app.fetch(
      new Request(`${ORIGIN}/v1/operator/abuse/suspend`, {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({
          assertion: await fx.signOperatorAbuse({
            action: "suspend",
            subjectKind: "organization",
            subjectId: ownerOrg.id,
            reason: "Org abuse",
          }),
        }),
      }),
    );
    expect(suspendOrgRes.status).toBe(200);

    // 1. Browser-session + Takoform-Organization v1 route -> 403 organization_suspended!
    const v1Res = await fx.app.fetch(
      new Request(`${ORIGIN}/takoform/v1/allowances`, {
        headers: {
          host: HOST,
          authorization: `Bearer ${ownerSignIn.sessionToken}`,
          "takoform-organization": ownerOrg.id,
        },
      }),
    );
    expect(v1Res.status).toBe(403);
    expect(await v1Res.text()).toContain("organization_suspended");

    // 2. Control API POST /v1/organizations/:id/api-keys with browser session -> 403 organization_suspended!
    const apiKeyRes = await fx.app.fetch(
      new Request(`${ORIGIN}/v1/organizations/${encodeURIComponent(ownerOrg.id)}/api-keys`, {
        method: "POST",
        headers: {
          host: HOST,
          authorization: `Bearer ${ownerSignIn.sessionToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "blocked-key", scopes: ["resources:read"] }),
      }),
    );
    expect(apiKeyRes.status).toBe(403);
    expect(await apiKeyRes.text()).toContain("organization_suspended");

    // 3. Non-owner calling /v1/organizations/:id/api-keys STILL gets 404 (cannot probe suspension!).
    const nonOwnerRes = await fx.app.fetch(
      new Request(`${ORIGIN}/v1/organizations/${encodeURIComponent(ownerOrg.id)}/api-keys`, {
        method: "POST",
        headers: {
          host: HOST,
          authorization: `Bearer ${otherSignIn.sessionToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "probe-key", scopes: ["resources:read"] }),
      }),
    );
    expect(nonOwnerRes.status).toBe(404);

    // 4. GET /account?org=<suspendedOrg> -> 403 Organization suspended (without clearing browser session cookie)!
    const accountRes = await fx.app.fetch(
      new Request(`${ORIGIN}/account?org=${encodeURIComponent(ownerOrg.id)}`, {
        headers: {
          host: HOST,
          cookie: `__Host-takoserver_session=${ownerSignIn.sessionToken}`,
        },
      }),
    );
    expect(accountRes.status).toBe(403);
    expect(await accountRes.text()).toContain("Organization suspended");
    expect(accountRes.headers.getSetCookie().join(";")).not.toContain("Max-Age=0");

    // 5. GET /takoform/v1/login/approve with org suspension -> 403 and NO Retry-After!
    const approveOrgRes = await fx.app.fetch(
      new Request(
        `${ORIGIN}/takoform/v1/login/approve?userCode=${encodeURIComponent(loginPayload.userCode)}&organizationId=${encodeURIComponent(ownerOrg.id)}`,
        {
          headers: {
            host: HOST,
            cookie: `__Host-takoserver_session=${ownerSignIn.sessionToken}`,
          },
        },
      ),
    );
    expect(approveOrgRes.status).toBe(403);
    expect(approveOrgRes.headers.get("retry-after")).toBeNull();
    expect(await approveOrgRes.text()).toContain("Organization suspended");

    // 6. Principal suspension with a still-present session -> /takoform/v1/login/approve returns 403 with NO Retry-After!
    await writeSuspension(fx.sql, {
      subjectKind: "principal",
      subjectId: otherSignIn.principal.id,
      reason: "Principal abuse",
      suspendedAt: fx.clock().toISOString(),
    });
    const approvePrincipalRes = await fx.app.fetch(
      new Request(
        `${ORIGIN}/takoform/v1/login/approve?userCode=${encodeURIComponent(loginPayload.userCode)}`,
        {
          headers: {
            host: HOST,
            cookie: `__Host-takoserver_session=${otherSignIn.sessionToken}`,
          },
        },
      ),
    );
    expect(approvePrincipalRes.status).toBe(403);
    expect(approvePrincipalRes.headers.get("retry-after")).toBeNull();
    expect(await approvePrincipalRes.text()).toContain("Account suspended");
  });

  test("P1-1: federated: principal with dotted/aliased Gmail promotes provider_subject on subsequent Google OIDC login", async () => {
    const fx = await createHardeningFixture();

    // First login via Federated OIDC with aliased dotted Gmail -> creates federated:<hash> principal + 1 personal org.
    const fedRes = await fx.app.fetch(
      new Request(`${ORIGIN}/takoform/v1/login/federated`, {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({
          assertion: await fx.signFederatedAssertion({
            sub: "fed-gmail-promote-1",
            email: "first.last+cli@gmail.com",
            name: "First Last",
          }),
        }),
      }),
    );
    expect(fedRes.status).toBe(200);
    const fedBody = (await fedRes.json()) as {
      readonly organizationId: string;
      readonly session: { readonly actor: string };
    };
    const beforeRow = (
      await fx.sql.query("SELECT id, provider_subject FROM principals WHERE id = ?", [
        fedBody.session.actor,
      ])
    )[0];
    expect(String(beforeRow?.provider_subject)).toStartWith("federated:");

    // Subsequent Google OIDC login with canonical-equivalent dotted Gmail promotes provider_subject in place!
    const googleSignIn = await fx.accounts.signIn({
      provider: "google",
      method: "oidc",
      assertion: await fx.signGoogleIdToken({
        sub: "google-sub-promoted-1",
        email: "first.last@gmail.com",
        name: "First Last",
      }),
    });
    expect(googleSignIn.principal.id).toBe(fedBody.session.actor);
    const afterRow = (
      await fx.sql.query("SELECT id, provider_subject FROM principals WHERE id = ?", [
        fedBody.session.actor,
      ])
    )[0];
    expect(afterRow?.provider_subject).toBe("google-sub-promoted-1");
    expect(await fx.sql.query("SELECT id FROM principals")).toHaveLength(1);
    expect(await fx.sql.query("SELECT id FROM orgs")).toHaveLength(1);
  });

  test("P1-2: monthly free-tier cron rollover skips suspended organizations cleanly with zero failures", async () => {
    const fx = await createHardeningFixture({ initialNowIso: "2026-11-15T12:00:00.000Z" });
    const settlement = must(fx.app.takoformV1Host?.settlement, "v1 settlement");

    // User obtains a Nov 2026 free-tier Allowance via federated login.
    const fedRes = await fx.app.fetch(
      new Request(`${ORIGIN}/takoform/v1/login/federated`, {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({
          assertion: await fx.signFederatedAssertion({
            sub: "fed-rollover-susp-1",
            email: "rollover-susp@example.com",
          }),
        }),
      }),
    );
    expect(fedRes.status).toBe(200);
    const fedBody = (await fedRes.json()) as {
      readonly organizationId: string;
      readonly allowanceId: string;
      readonly session: { readonly actor: string };
    };
    const principalInfo = {
      principal: `org:${fedBody.organizationId}`,
      actor: fedBody.session.actor,
      label: "Suspended Org",
    };

    // Bind a running resource row to that Nov allowance so reconcilePendingAllowances selects it as a rollover candidate.
    const nowIso = fx.clock().toISOString();
    await fx.sql.run(
      `INSERT INTO tf_v1_resources (
         uid, principal, form_url, name, generation, phase,
         spec_json, observed_json, output_json, last_operation,
         created_at, backend_id, target_key
       ) VALUES ('res_rollover_susp', ?, 'https://takoform.com/forms/edge-worker', 'w', 1, 'idle', '{}', '{}', '{}', 'op_1', ?, 'sim', 'sim:w')`,
      [principalInfo.principal, nowIso],
    );
    await fx.sql.run(
      `INSERT INTO tf_v1_resource_billing (
         resource_uid, principal, offering_id, offering_revision,
         pricing, allowance_id, updated_at
       ) VALUES ('res_rollover_susp', ?, 'edge-worker-free', '1', 'metered', ?, ?)`,
      [principalInfo.principal, fedBody.allowanceId, nowIso],
    );

    // Record organization suspension and advance past UTC month boundary into Dec 2026.
    await writeSuspension(fx.sql, {
      subjectKind: "organization",
      subjectId: fedBody.organizationId,
      reason: "Abuse suspension before rollover",
      suspendedAt: fx.clock().toISOString(),
    });
    fx.advanceMs(Date.parse("2026-12-01T00:05:00.000Z") - fx.clock().getTime());

    // Cron reconcilePendingAllowances, rolloverFreeAllowancesForPrincipal, and ensureCurrentFreeAllowance all succeed cleanly!
    expect(await settlement.reconcilePendingAllowances()).toBeGreaterThanOrEqual(0);
    expect(await settlement.rolloverFreeAllowancesForPrincipal(principalInfo)).toBe(0);
    expect(await settlement.ensureCurrentFreeAllowance(principalInfo)).toBeNull();

    // Still only the original Nov allowance exists (no Dec rollover allowance opened for suspended org).
    const allAllowances = await fx.sql.query(
      "SELECT id FROM tf_v1_allowances WHERE principal = ?",
      [principalInfo.principal],
    );
    expect(allAllowances).toHaveLength(1);
    expect(allAllowances[0]?.id).toBe(fedBody.allowanceId);
  });

  test("P1-3: handleCreateAllowancePost maps TakoformV1Error statuses cleanly (not 503) and isEligibleForFreeGrant wraps transient SqlError as OrgBillingError(503)", async () => {
    // 1. handleCreateAllowancePost maps 403/409/400 TakoformV1Error instead of falling through to 503.
    const fx = await createHardeningFixture();
    fx.githubState.emails = [{ email: "err-class@example.com", primary: true, verified: true }];
    const gh = await fx.completeGithubOAuth();
    expect(gh.callbackRes.status).toBe(303);
    const sessionCookie = cookiePair(findSetCookie(gh.callbackRes, "__Host-takoserver_session"));
    const orgId = String(
      (await fx.sql.query("SELECT org_id FROM personal_organizations LIMIT 1"))[0]?.org_id,
    );

    let injectedError: Error = forbidden({ detail: "organization_suspended" });
    const ssr = createAccountSsr({
      publicOrigin: ORIGIN,
      sql: fx.sql,
      accounts: fx.accounts,
      identityProviders: [],
      ledger: createLedger(fx.sql, fx.clock),
      orgBilling: must(fx.app.orgBilling, "orgBilling"),
      signingKey: new Uint8Array(32).fill(0x51),
      clock: fx.clock,
      takoformV1Console: {
        basePath: "/takoform/v1",
        discovery: {
          api: "takoform.com/v1",
          baseUrl: `${ORIGIN}/takoform/v1`,
          authentication: { schemes: ["bearer"] },
          publicForms: true,
          login: true,
          privateInputs: false,
          extensions: {},
          limits: {
            maxRequestBytes: 1_048_576,
            maxPageSize: 100,
            replayWindowSeconds: 86_400,
          },
        },
        forms: [],
        listResources: async () => ({ items: [], nextCursor: null }),
        listOperations: async () => ({ items: [], nextCursor: null }),
        settlement: {
          getBillingSummary: async (principal) => ({
            principal: principal.principal,
            periodStart: "2026-12-01T00:00:00.000Z",
            periodEnd: "2027-01-01T00:00:00.000Z",
            asOf: fx.clock().toISOString(),
            currencies: [],
            latestReceipts: [],
          }),
          listAllowances: async () => ({ items: [], nextCursor: null }),
          listAllowanceUsage: async () => ({ items: [], nextCursor: null }),
          closeAllowance: async () => ({}) as never,
          openAllowance: async () => {
            throw injectedError;
          },
        },
      },
    });
    const billingRes = await ssr.fetchOrNull(
      new Request(`${ORIGIN}/account?org=${encodeURIComponent(orgId)}&tab=billing`, {
        headers: { host: HOST, cookie: sessionCookie },
      }),
    );
    const billingHtml = await must(billingRes).text();
    const createCsrf = extractFormInput(billingHtml, "/account/takoform-v1/allowances", "csrf");

    for (const [err, expectedStatus] of [
      [forbidden({ detail: "organization_suspended" }), 403],
      [allowanceStateConflict({ detail: "duplicate" }), 409],
      [invalidRequest({ detail: "bad amount" }), 400],
    ] as const) {
      injectedError = err;
      const postRes = await ssr.fetchOrNull(
        new Request(`${ORIGIN}/account/takoform-v1/allowances`, {
          method: "POST",
          headers: {
            host: HOST,
            origin: ORIGIN,
            cookie: sessionCookie,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            organizationId: orgId,
            csrf: createCsrf,
            maxAmount: "1.00",
            window: "utc-month",
          }).toString(),
        }),
      );
      expect(must(postRes).status).toBe(expectedStatus);
    }

    // 2. isEligibleForFreeGrant wraps transient SqlError on earlier-org dedup query as OrgBillingError("billing_unavailable", 503).
    let failEarlierDedup = false;
    const fxBilling = await createHardeningFixture({
      wrapSql: (base) => ({
        query: (statement, params) => {
          if (failEarlierDedup && statement.includes("WHERE po.org_id <> ?")) {
            return Promise.reject(new SqlError("unavailable", "D1_OVERLOAD: busy"));
          }
          return base.query(statement, params);
        },
        run: (statement, params) => base.run(statement, params),
        batch: (statements) => base.batch(statements),
      }),
    });
    const g = await fxBilling.accounts.signIn({
      provider: "google",
      method: "oidc",
      assertion: await fxBilling.signGoogleIdToken({
        sub: "google-billing-err-1",
        email: "billing-err@gmail.com",
        name: "Billing Err",
      }),
    });
    const billingOrg = (
      await fxBilling.accounts.createPersonalOrganization({
        actor: {
          principalId: g.principal.id,
          hostPrincipalId: g.principal.id,
          kind: "session",
          scopes: [],
        },
      })
    ).organization;

    failEarlierDedup = true;
    await expect(fxBilling.app.orgBilling?.wallet(billingOrg.id)).rejects.toThrow(
      new OrgBillingError("billing_unavailable", 503),
    );
  });

  test("P2: parseGithubMinAccountAgeDays fails closed, rate limiter guards throwing binding + per-entry expiresAtMs, and POST /account/signin returns 403 for suspended principals", async () => {
    // 1. Strict fail-closed parsing for TAKOSERVER_GITHUB_MIN_ACCOUNT_AGE_DAYS.
    expect(parseGithubMinAccountAgeDays(undefined)).toBeUndefined();
    expect(parseGithubMinAccountAgeDays("")).toBeUndefined();
    expect(parseGithubMinAccountAgeDays("   ")).toBeUndefined();
    expect(parseGithubMinAccountAgeDays("0")).toBe(0);
    expect(parseGithubMinAccountAgeDays("14")).toBe(14);
    for (const bad of ["-1", "abc", "1.5", "1e2", "999999"]) {
      expect(() => parseGithubMinAccountAgeDays(bad)).toThrow(TypeError);
    }

    // 2. Rate limiter catches Cloudflare binding.limit() failures, logs redacted warning, and falls back to per-isolate limiter.
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((a) => String(a)).join(" "));
    };
    try {
      let nowMs = Date.parse("2026-12-10T12:00:00.000Z");
      const limiter = createRequestRateLimiter({
        clock: () => new Date(nowMs),
        rules: {
          auth: { maxRequests: 1, windowSeconds: 10 },
          login: { maxRequests: 1, windowSeconds: 60 },
        },
        bindings: {
          login: {
            async limit() {
              throw new Error("CF_RATE_LIMIT_UNAVAILABLE secret-ip=203.0.113.77");
            },
          },
        },
      });
      const loginReq = () =>
        new Request(`${ORIGIN}/takoform/v1/login/federated`, {
          method: "POST",
          headers: { "cf-connecting-ip": "203.0.113.77" },
        });
      const loginUrl = new URL(`${ORIGIN}/takoform/v1/login/federated`);
      const first = await limiter.check(loginReq(), loginUrl);
      expect(first?.allowed).toBe(true);
      const second = await limiter.check(loginReq(), loginUrl);
      expect(second?.allowed).toBe(false);
      expect(warnings.length).toBe(2);
      const parsedWarn = JSON.parse(must(warnings[0])) as Record<string, unknown>;
      expect(parsedWarn.event).toBe("takoserver.rate_limit.binding_failed");
      expect(parsedWarn.bucket).toBe("login");
      expect(parsedWarn.errorName).toBe("Error");
      expect(JSON.stringify(parsedWarn)).not.toContain("203.0.113.77");

      // Verify per-entry expiresAtMs allows auth (10s window) to expire independently of login (60s window).
      const authUrl = new URL(`${ORIGIN}/auth/github/start`);
      const authReq = () =>
        new Request(authUrl.toString(), { headers: { "cf-connecting-ip": "203.0.113.78" } });
      expect((await limiter.check(authReq(), authUrl))?.allowed).toBe(true);
      expect((await limiter.check(authReq(), authUrl))?.allowed).toBe(false);
      nowMs += 11_000;
      expect((await limiter.check(authReq(), authUrl))?.allowed).toBe(true);
      // Login entry (60s window) is still active at +11s!
      expect((await limiter.check(loginReq(), loginUrl))?.allowed).toBe(false);
    } finally {
      console.warn = origWarn;
    }

    // 3. POST /account/signin (operator assertion) returns 403 (not 401) for a suspended principal.
    const fxOp = await createHardeningFixture({ enableOperatorSignIn: true });
    const firstAssertion = await fxOp.signOperatorIdentity({
      provider: "google",
      subject: "op-susp-sub-1",
      email: "op-susp@example.com",
      displayName: "Op Susp",
    });
    const signedIn = await fxOp.accounts.signIn({
      provider: "google",
      method: "operator-assertion",
      assertion: firstAssertion,
      audience: ORIGIN,
    });
    await writeSuspension(fxOp.sql, {
      subjectKind: "principal",
      subjectId: signedIn.principal.id,
      reason: "Suspended operator user",
      suspendedAt: fxOp.clock().toISOString(),
    });
    const signinGet = await fxOp.app.fetch(
      new Request(`${ORIGIN}/account/signin`, { headers: { host: HOST } }),
    );
    const signinCsrfCookie = cookiePair(findSetCookie(signinGet, "__Host-takoserver_signin_csrf"));
    const signinCsrf = extractFormInput(await signinGet.text(), "/account/signin", "csrf");
    const secondAssertion = await fxOp.signOperatorIdentity({
      provider: "google",
      subject: "op-susp-sub-1",
      email: "op-susp@example.com",
      displayName: "Op Susp",
    });
    const signinPost = await fxOp.app.fetch(
      new Request(`${ORIGIN}/account/signin`, {
        method: "POST",
        headers: {
          host: HOST,
          origin: ORIGIN,
          cookie: signinCsrfCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          provider: "google",
          assertion: secondAssertion,
          returnTo: "/account",
          csrf: signinCsrf,
        }).toString(),
      }),
    );
    expect(signinPost.status).toBe(403);
    expect(await signinPost.text()).toContain("Account suspended");
  });
});
