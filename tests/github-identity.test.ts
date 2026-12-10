import { describe, expect, test } from "bun:test";
import pricing from "../config/shared-hosted-pricing.json";
import { deploymentVariables, expectedWorkerSecrets } from "../scripts/deploy/realized-config.ts";
import { parseDeployTarget } from "../scripts/deploy/target.ts";
import { buildApp } from "../src/app.ts";
import { createAccounts } from "../src/auth.ts";
import { type BillingConfig, parseBillingConfig } from "../src/billing-config.ts";
import { workerCredentials } from "../src/entry-worker.ts";
import {
  createGithubIdentity,
  GITHUB_ACCESS_TOKEN_URL,
  GITHUB_AUTHORIZE_URL,
  GITHUB_USER_API_URL,
  GITHUB_USER_EMAILS_API_URL,
  GithubIdentityError,
} from "../src/github-identity.ts";
import { createGoogleIdentity } from "../src/google-identity.ts";
import { resolveIdentity } from "../src/identity-setup.ts";
import { base64UrlEncode } from "../src/json.ts";
import { createMemoryObjectStore } from "../src/objects-mem.ts";
import { type Sql, SqlError } from "../src/ports.ts";
import { createSqliteSql } from "../src/sql-sqlite.ts";
import {
  parseFederatedLoginIssuers,
  parseTakoformV1ApplicationConfig,
} from "../src/takoform-v1/config.ts";
import { applyTakoformV1Schema } from "../src/takoform-v1/schema.ts";
import { migratedDatabase } from "./helpers/migrated-database.ts";

const ORIGIN = "https://api.takoserver.test";
const HOST = new URL(ORIGIN).host;
const V1_CURSOR_KEY = Buffer.alloc(32, 0x47).toString("base64url");
const GOOGLE_CLIENT_ID = "1234567890-githubtest.apps.googleusercontent.com";
const GITHUB_CLIENT_ID = "Ov23liTestClientId012345";
const GITHUB_CLIENT_SECRET = "ghs_test_super_secret_do_not_leak_987654321";
const EXPECTED_STRICT_CSP =
  "default-src 'none'; style-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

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

interface MockGithubState {
  accessToken: string;
  tokenError?: string;
  tokenStatus?: number;
  user: Record<string, unknown>;
  userStatus?: number;
  emails: unknown;
  emailsStatus?: number;
  lastTokenForm?: URLSearchParams;
  lastTokenHeaders?: Headers;
  lastUserHeaders?: Headers;
  lastEmailsHeaders?: Headers;
  fetchCount: number;
}

function createMockGithubFetch(state: MockGithubState): (request: Request) => Promise<Response> {
  return async (request: Request) => {
    state.fetchCount += 1;
    if (request.url === GITHUB_ACCESS_TOKEN_URL) {
      state.lastTokenHeaders = request.headers;
      state.lastTokenForm = new URLSearchParams(await request.text());
      if (state.tokenStatus !== undefined && state.tokenStatus !== 200) {
        return new Response("upstream error", { status: state.tokenStatus });
      }
      if (state.tokenError) {
        return Response.json({ error: state.tokenError });
      }
      return Response.json({
        access_token: state.accessToken,
        token_type: "bearer",
        scope: "read:user,user:email",
      });
    }
    if (request.url === GITHUB_USER_API_URL) {
      state.lastUserHeaders = request.headers;
      if (state.userStatus !== undefined && state.userStatus !== 200) {
        return new Response("user error", { status: state.userStatus });
      }
      return Response.json(state.user);
    }
    if (request.url === GITHUB_USER_EMAILS_API_URL) {
      state.lastEmailsHeaders = request.headers;
      if (state.emailsStatus !== undefined && state.emailsStatus !== 200) {
        return new Response("emails error", { status: state.emailsStatus });
      }
      return Response.json(state.emails);
    }
    return new Response("not found", { status: 404 });
  };
}

async function createSsrFixture(
  options: {
    readonly publicOrigin?: string;
    readonly enableGoogle?: boolean;
    readonly enableGithub?: boolean;
    readonly githubClientId?: string;
    readonly githubClientSecret?: string;
    readonly freeCreditProviders?: readonly ("google" | "github")[];
    readonly maxOrganizationsPerPrincipal?: number;
    readonly federatedIssuer?: string;
    readonly wrapSql?: (base: Sql) => Sql;
  } = {},
) {
  const publicOrigin = options.publicOrigin ?? ORIGIN;
  const host = new URL(publicOrigin).host;
  const db = migratedDatabase();
  const rawSql = createSqliteSql(db);
  await applyTakoformV1Schema(rawSql);
  const sql = options.wrapSql ? options.wrapSql(rawSql) : rawSql;
  let now = Date.parse("2026-12-10T12:00:00.000Z");
  const clock = () => new Date(now);

  const githubState: MockGithubState = {
    accessToken: "gho_test_access_token_12345",
    user: { id: 987654321, login: "octocat", name: "Mona Octocat" },
    emails: [
      { email: "secondary@example.com", primary: false, verified: true },
      { email: "OctoCat@Example.com", primary: true, verified: true },
    ],
    fetchCount: 0,
  };
  const githubFetch = createMockGithubFetch(githubState);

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
  const googleKid = "google-test-k1";
  const signGoogleIdToken = async (input: {
    readonly sub: string;
    readonly email: string;
    readonly name: string;
    readonly nonce?: string;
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
          ...(input.nonce !== undefined ? { nonce: input.nonce } : {}),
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

  const enableGoogle = options.enableGoogle ?? true;
  const enableGithub = options.enableGithub ?? true;
  const resolved = resolveIdentity({
    ...(enableGoogle ? { googleClientId: GOOGLE_CLIENT_ID } : {}),
    ...(enableGithub
      ? {
          github: {
            clientId: options.githubClientId ?? GITHUB_CLIENT_ID,
            clientSecret: options.githubClientSecret ?? GITHUB_CLIENT_SECRET,
            fetch: githubFetch,
          },
        }
      : {}),
    clock,
  });

  // Wire mock Google JWKS verifier cleanly when Google is enabled alongside GitHub.
  const identity = {
    async verify(input: Parameters<typeof resolved.verifier.verify>[0]) {
      if (input.provider === "google" && input.method === "oidc" && enableGoogle) {
        return googleVerifier.verify(input);
      }
      return resolved.verifier.verify(input);
    },
  };

  const accounts = createAccounts({
    sql,
    identity,
    clock,
    ...(options.maxOrganizationsPerPrincipal !== undefined && {
      maxOrganizationsPerPrincipal: options.maxOrganizationsPerPrincipal,
    }),
  });

  // Optional federated ES256 signer for cross-provider convergence testing.
  const fedKeyPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const fedPub = await crypto.subtle.exportKey("jwk", fedKeyPair.publicKey);
  const fedKid = "fed-es256-k1";
  const federatedIssuer = options.federatedIssuer ?? "https://idp.partner.example";
  const federatedIssuers = parseFederatedLoginIssuers(
    JSON.stringify([
      {
        issuer: federatedIssuer,
        jwksUrl: `${federatedIssuer}/.well-known/jwks.json`,
        audience: publicOrigin,
      },
    ]),
  );
  const signFederatedAssertion = async (input: {
    readonly sub: string;
    readonly email: string;
    readonly name: string;
  }) => {
    const nowSec = Math.floor(now / 1_000);
    const header = base64UrlEncode(
      new TextEncoder().encode(JSON.stringify({ alg: "ES256", typ: "JWT", kid: fedKid })),
    );
    const body = base64UrlEncode(
      new TextEncoder().encode(
        JSON.stringify({
          iss: federatedIssuer,
          aud: publicOrigin,
          sub: input.sub,
          jti: `jti_${crypto.randomUUID()}`,
          iat: nowSec - 5,
          exp: nowSec + 120,
          email: input.email,
          email_verified: true,
          name: input.name,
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
    ...(options.maxOrganizationsPerPrincipal !== undefined && {
      maxOrganizationsPerPrincipal: options.maxOrganizationsPerPrincipal,
    }),
    settlement: {
      async verify(): Promise<never> {
        throw new Error("Stripe disabled in test");
      },
    },
    billingConfig: makeBillingConfig(options.freeCreditProviders ?? ["google", "github"]),
    publicOrigin,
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

  async function completeGithubOAuth(
    input: {
      readonly returnTo?: string;
      readonly code?: string;
      readonly callbackHeaders?: Record<string, string | undefined>;
    } = {},
  ) {
    const startUrl = new URL(`${publicOrigin}/auth/github/start`);
    if (input.returnTo !== undefined) {
      startUrl.searchParams.set("returnTo", input.returnTo);
    }
    const startRes = await app.fetch(new Request(startUrl.toString(), { headers: { host } }));
    expect(startRes.status).toBe(303);
    const authorizeLocation = must(startRes.headers.get("location"), "authorize location");
    const authorizeUrl = new URL(authorizeLocation);
    const state = must(authorizeUrl.searchParams.get("state"), "oauth state");
    const oauthSetCookie = findSetCookie(startRes, "__Host-takoserver_oauth_github");

    const callbackUrl = new URL(`${publicOrigin}/auth/github/callback`);
    callbackUrl.searchParams.set("code", input.code ?? `gh_code_${crypto.randomUUID()}`);
    callbackUrl.searchParams.set("state", state);

    const headers = new Headers({
      host,
      cookie: cookiePair(oauthSetCookie),
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
    });
    if (input.callbackHeaders) {
      for (const [key, value] of Object.entries(input.callbackHeaders)) {
        if (value === undefined) headers.delete(key);
        else headers.set(key, value);
      }
    }

    const callbackRes = await app.fetch(
      new Request(callbackUrl.toString(), {
        headers,
      }),
    );
    return { startRes, authorizeUrl, oauthSetCookie, state, callbackUrl, callbackRes };
  }

  return {
    sql,
    app,
    accounts,
    githubState,
    resolved,
    signGoogleIdToken,
    signFederatedAssertion,
    completeGithubOAuth,
    advanceMs: (deltaMs: number) => {
      now += deltaMs;
    },
  };
}

describe("GitHub OAuth configuration fail-closed behavior", () => {
  test("does not advertise GitHub when either GITHUB_CLIENT_ID or GITHUB_CLIENT_SECRET is missing or blank", async () => {
    const onlyId = workerCredentials({ GITHUB_CLIENT_ID }, ORIGIN);
    expect(onlyId.identityProviders).toEqual([]);

    const onlySecret = workerCredentials({ GITHUB_CLIENT_SECRET }, ORIGIN);
    expect(onlySecret.identityProviders).toEqual([]);

    const blankSecret = workerCredentials(
      { GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET: "   " },
      ORIGIN,
    );
    expect(blankSecret.identityProviders).toEqual([]);

    const both = workerCredentials({ GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET }, ORIGIN);
    expect(both.identityProviders).toEqual([
      { id: "github", displayName: "GitHub", method: "oauth", clientId: GITHUB_CLIENT_ID },
    ]);
    // Secret must never appear in serialized provider metadata.
    expect(JSON.stringify(both.identityProviders)).not.toContain(GITHUB_CLIENT_SECRET);

    // /auth/github/start and /auth/github/callback return 404 when GitHub is not configured.
    const missingSecretFx = await createSsrFixture({
      enableGoogle: false,
      enableGithub: true,
      githubClientId: GITHUB_CLIENT_ID,
      githubClientSecret: "",
    });
    const startRes = await missingSecretFx.app.fetch(
      new Request(`${ORIGIN}/auth/github/start`, { headers: { host: HOST } }),
    );
    expect(startRes.status).toBe(404);
    const cbRes = await missingSecretFx.app.fetch(
      new Request(`${ORIGIN}/auth/github/callback?code=x&state=y`, { headers: { host: HOST } }),
    );
    expect(cbRes.status).toBe(404);
    const signInHtml = await (
      await missingSecretFx.app.fetch(
        new Request(`${ORIGIN}/account/signin`, { headers: { host: HOST } }),
      )
    ).text();
    expect(signInHtml).not.toContain("/auth/github/start");
    expect(signInHtml).not.toContain("Sign in with GitHub");
  });

  test("rejects combining takosId with direct GitHub sign-in", () => {
    expect(() =>
      resolveIdentity({
        takosId: { issuer: "https://id.example.test", clientId: "takos-client" },
        github: { clientId: GITHUB_CLIENT_ID, clientSecret: GITHUB_CLIENT_SECRET },
      }),
    ).toThrow(TypeError);
  });

  test("POST /v1/sessions cannot bypass GitHub callback CSRF state cookie (explicit or omitted method)", async () => {
    const fx = await createSsrFixture({ enableGoogle: false, enableGithub: true });
    // Explicit method: "oauth" is rejected by /v1/sessions control validation (400).
    const explicitOauth = await fx.app.fetch(
      new Request(`${ORIGIN}/v1/sessions`, {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({
          provider: "github",
          method: "oauth",
          assertion: "stolen-code",
        }),
      }),
    );
    expect(explicitOauth.status).toBe(400);
    expect(fx.githubState.fetchCount).toBe(0);

    // Omitted method must NOT auto-fallback to "oauth" even when GitHub is the sole provider!
    const omittedMethod = await fx.app.fetch(
      new Request(`${ORIGIN}/v1/sessions`, {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({
          provider: "github",
          assertion: "stolen-code",
        }),
      }),
    );
    expect(omittedMethod.status).toBe(400);
    expect(fx.githubState.fetchCount).toBe(0);
  });
});

describe("createGithubIdentity unit verification", () => {
  test("exchanges code with PKCE code_verifier, fetches /user + /user/emails, and returns normalized verified primary email", async () => {
    const state: MockGithubState = {
      accessToken: "gho_unit_token_1",
      user: { id: 424242, login: "octo-dev", name: "  Octo Dev  " },
      emails: [
        { email: "unverified@example.com", primary: false, verified: false },
        { email: "Octo.Dev@Example.COM", primary: true, verified: true },
      ],
      fetchCount: 0,
    };
    const verifier = createGithubIdentity({
      clientId: GITHUB_CLIENT_ID,
      clientSecret: GITHUB_CLIENT_SECRET,
      fetch: createMockGithubFetch(state),
    });

    const verified = await verifier.verify({
      provider: "github",
      method: "oauth",
      assertion: "valid-auth-code-1",
      nonce: "pkce-verifier-value-12345",
      audience: ORIGIN,
    });
    expect(verified.providerSubject).toBe("424242");
    expect(verified.email).toBe("octo.dev@example.com");
    expect(verified.displayName).toBe("Octo Dev");
    expect(verified.singleUse?.namespace).toBe("github-oauth-code");
    expect(state.lastTokenForm?.get("client_id")).toBe(GITHUB_CLIENT_ID);
    expect(state.lastTokenForm?.get("client_secret")).toBe(GITHUB_CLIENT_SECRET);
    expect(state.lastTokenForm?.get("code")).toBe("valid-auth-code-1");
    expect(state.lastTokenForm?.get("redirect_uri")).toBe(`${ORIGIN}/auth/github/callback`);
    expect(state.lastTokenForm?.get("code_verifier")).toBe("pkce-verifier-value-12345");
    expect(state.lastTokenHeaders?.get("accept")).toBe("application/json");
    expect(state.lastTokenHeaders?.get("user-agent")).toBe("takoserver");
    expect(state.lastUserHeaders?.get("user-agent")).toBe("takoserver");
    expect(state.lastEmailsHeaders?.get("user-agent")).toBe("takoserver");
  });

  test("strictly requires primary === true && verified === true email", async () => {
    // Primary email unverified even though secondary email IS verified -> MUST REJECT!
    const unverifiedPrimaryState: MockGithubState = {
      accessToken: "gho_unit_token_2",
      user: { id: 1001, login: "unverified-primary", name: null },
      emails: [
        { email: "primary@example.com", primary: true, verified: false },
        { email: "secondary@example.com", primary: false, verified: true },
      ],
      fetchCount: 0,
    };
    const verifier = createGithubIdentity({
      clientId: GITHUB_CLIENT_ID,
      clientSecret: GITHUB_CLIENT_SECRET,
      fetch: createMockGithubFetch(unverifiedPrimaryState),
    });

    await expect(
      verifier.verify({
        provider: "github",
        method: "oauth",
        assertion: "code-unverified-primary",
        audience: ORIGIN,
      }),
    ).rejects.toThrow(new GithubIdentityError("unverified_email"));
  });

  test("handles GitHub token exchange errors and upstream failures cleanly", async () => {
    const tokenErrState: MockGithubState = {
      accessToken: "",
      tokenError: "bad_verification_code",
      user: { id: 1, login: "x" },
      emails: [],
      fetchCount: 0,
    };
    const errVerifier = createGithubIdentity({
      clientId: GITHUB_CLIENT_ID,
      clientSecret: GITHUB_CLIENT_SECRET,
      fetch: createMockGithubFetch(tokenErrState),
    });
    await expect(
      errVerifier.verify({
        provider: "github",
        method: "oauth",
        assertion: "expired-code",
        audience: ORIGIN,
      }),
    ).rejects.toThrow(new GithubIdentityError("token_exchange_failed"));

    const upstream500State: MockGithubState = {
      accessToken: "",
      tokenStatus: 502,
      user: { id: 1, login: "x" },
      emails: [],
      fetchCount: 0,
    };
    const upVerifier = createGithubIdentity({
      clientId: GITHUB_CLIENT_ID,
      clientSecret: GITHUB_CLIENT_SECRET,
      fetch: createMockGithubFetch(upstream500State),
    });
    await expect(
      upVerifier.verify({
        provider: "github",
        method: "oauth",
        assertion: "code-502",
        audience: ORIGIN,
      }),
    ).rejects.toThrow(new GithubIdentityError("upstream_unavailable"));

    const rateLimit429State: MockGithubState = {
      accessToken: "gho_ok",
      user: { id: 1, login: "x" },
      emails: [],
      emailsStatus: 429,
      fetchCount: 0,
    };
    const rateLimitVerifier = createGithubIdentity({
      clientId: GITHUB_CLIENT_ID,
      clientSecret: GITHUB_CLIENT_SECRET,
      fetch: createMockGithubFetch(rateLimit429State),
    });
    await expect(
      rateLimitVerifier.verify({
        provider: "github",
        method: "oauth",
        assertion: "code-429",
        audience: ORIGIN,
      }),
    ).rejects.toThrow(new GithubIdentityError("upstream_unavailable"));
  });
});

describe("GitHub OAuth browser sign-in HTTP & SSR integration", () => {
  test("rejects open-redirect returnTo values on GET /auth/github/start", async () => {
    const fx = await createSsrFixture();
    const badReturnTos = [
      "https://evil.example/steal",
      "http://evil.example/",
      "//evil.example/path",
      "/\\evil.example",
      "/account\\..\\evil",
      "javascript:alert(1)",
      "/account/signin",
      "/auth/github/callback",
    ];
    for (const bad of badReturnTos) {
      const res = await fx.app.fetch(
        new Request(`${ORIGIN}/auth/github/start?returnTo=${encodeURIComponent(bad)}`, {
          headers: { host: HOST },
        }),
      );
      expect(res.status).toBe(400);
      expect(res.headers.getSetCookie()).toHaveLength(0);
    }
    // Duplicate returnTo params also rejected 400.
    const dupRes = await fx.app.fetch(
      new Request(`${ORIGIN}/auth/github/start?returnTo=/account&returnTo=https://evil.example`, {
        headers: { host: HOST },
      }),
    );
    expect(dupRes.status).toBe(400);
  });

  test("sets __Host- HttpOnly Secure SameSite=Lax Path=/ (no Domain) cookie, rejects CSRF state mismatch/expiry/replay, and refuses non-HTTPS", async () => {
    const fx = await createSsrFixture();
    const startRes = await fx.app.fetch(
      new Request(`${ORIGIN}/auth/github/start?returnTo=%2Faccount`, {
        headers: { host: HOST },
      }),
    );
    expect(startRes.status).toBe(303);
    const authorize = new URL(must(startRes.headers.get("location"), "location"));
    expect(`${authorize.origin}${authorize.pathname}`).toBe(GITHUB_AUTHORIZE_URL);
    expect(authorize.searchParams.get("client_id")).toBe(GITHUB_CLIENT_ID);
    expect(authorize.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/auth/github/callback`);
    expect(authorize.searchParams.get("scope")).toBe("read:user user:email");
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("code_challenge")).toBeString();
    const state = must(authorize.searchParams.get("state"), "state");

    const setCookie = findSetCookie(startRes, "__Host-takoserver_oauth_github");
    expect(setCookie).toContain("Path=/;");
    expect(setCookie).not.toMatch(/Domain=/iu);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Max-Age=600");

    // 1. State mismatch -> 403 + clear cookie + 0 outbound calls.
    const mismatchRes = await fx.app.fetch(
      new Request(`${ORIGIN}/auth/github/callback?code=c1&state=wrong-state`, {
        headers: { host: HOST, cookie: cookiePair(setCookie) },
      }),
    );
    expect(mismatchRes.status).toBe(403);
    expect(findSetCookie(mismatchRes, "__Host-takoserver_oauth_github")).toContain("Max-Age=0");
    expect(fx.githubState.fetchCount).toBe(0);

    // 2. Missing cookie -> 403.
    const missingCookieRes = await fx.app.fetch(
      new Request(`${ORIGIN}/auth/github/callback?code=c1&state=${encodeURIComponent(state)}`, {
        headers: { host: HOST },
      }),
    );
    expect(missingCookieRes.status).toBe(403);

    // 3. Valid callback succeeds once...
    const validRes = await fx.app.fetch(
      new Request(
        `${ORIGIN}/auth/github/callback?code=valid-code-1&state=${encodeURIComponent(state)}`,
        {
          headers: {
            host: HOST,
            cookie: cookiePair(setCookie),
            "sec-fetch-site": "cross-site",
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
          },
        },
      ),
    );
    expect(validRes.status).toBe(303);
    expect(validRes.headers.get("location")).toBe("/account");
    const fetchesAfterSuccess = fx.githubState.fetchCount;
    expect(fetchesAfterSuccess).toBe(3);

    // 4. ...and replaying the EXACT SAME (cookie, state) even with a brand-new code is rejected 403
    //    with ZERO outbound calls to GitHub!
    const replayRes = await fx.app.fetch(
      new Request(
        `${ORIGIN}/auth/github/callback?code=different-code-2&state=${encodeURIComponent(state)}`,
        {
          headers: { host: HOST, cookie: cookiePair(setCookie) },
        },
      ),
    );
    expect(replayRes.status).toBe(403);
    expect(fx.githubState.fetchCount).toBe(fetchesAfterSuccess);

    // 5. Expired state cookie (>10 min) -> 403.
    const start2 = await fx.app.fetch(
      new Request(`${ORIGIN}/auth/github/start`, { headers: { host: HOST } }),
    );
    const cookie2 = findSetCookie(start2, "__Host-takoserver_oauth_github");
    const state2 = must(new URL(must(start2.headers.get("location"))).searchParams.get("state"));
    fx.advanceMs(11 * 60 * 1_000);
    const expiredRes = await fx.app.fetch(
      new Request(`${ORIGIN}/auth/github/callback?code=c3&state=${encodeURIComponent(state2)}`, {
        headers: { host: HOST, cookie: cookiePair(cookie2) },
      }),
    );
    expect(expiredRes.status).toBe(403);

    // 6. Non-HTTPS origin fails closed 400.
    const httpFx = await createSsrFixture({ publicOrigin: "http://127.0.0.1:8787" });
    const httpStart = await httpFx.app.fetch(
      new Request("http://127.0.0.1:8787/auth/github/start", {
        headers: { host: "127.0.0.1:8787" },
      }),
    );
    expect(httpStart.status).toBe(400);
  });

  test("rejects unverified primary email and GitHub token exchange errors in callback without creating session or principal", async () => {
    const fx = await createSsrFixture();
    fx.githubState.emails = [{ email: "octo@example.com", primary: true, verified: false }];
    const unverified = await fx.completeGithubOAuth();
    expect(unverified.callbackRes.status).toBe(403);
    expect(
      unverified.callbackRes.headers
        .getSetCookie()
        .some((c) => c.startsWith("__Host-takoserver_session=")),
    ).toBe(false);
    expect(await fx.sql.query("SELECT id FROM principals")).toHaveLength(0);

    fx.githubState.emails = [{ email: "octo@example.com", primary: true, verified: true }];
    fx.githubState.tokenError = "bad_verification_code";
    const tokenFail = await fx.completeGithubOAuth();
    expect(tokenFail.callbackRes.status).toBe(401);
    expect(await fx.sql.query("SELECT id FROM principals")).toHaveLength(0);
  });

  test("completes full GitHub OAuth sign-in, auto-creates personal org, respects freeCreditProviders, and flows through Direct Login approval", async () => {
    // 1. With freeCreditProviders: ["google", "github"] -> personal org receives $1.50 free credit!
    const fx = await createSsrFixture({ freeCreditProviders: ["google", "github"] });
    const approveReturnTo = "/takoform/v1/login/approve?userCode=TESTCODE12";
    const { callbackRes } = await fx.completeGithubOAuth({ returnTo: approveReturnTo });
    expect(callbackRes.status).toBe(303);
    expect(callbackRes.headers.get("location")).toBe(approveReturnTo);
    const sessionSetCookie = findSetCookie(callbackRes, "__Host-takoserver_session");
    expect(sessionSetCookie).toContain("HttpOnly");
    expect(sessionSetCookie).toContain("Secure");
    expect(findSetCookie(callbackRes, "__Host-takoserver_oauth_github")).toContain("Max-Age=0");

    const principals = await fx.sql.query(
      "SELECT id, provider, provider_subject, email FROM principals",
    );
    expect(principals).toHaveLength(1);
    expect(principals[0]?.provider).toBe("github");
    expect(principals[0]?.provider_subject).toBe("987654321");
    expect(principals[0]?.email).toBe("octocat@example.com");

    const personalOrgs = await fx.sql.query(
      "SELECT principal_id, org_id FROM personal_organizations",
    );
    expect(personalOrgs).toHaveLength(1);
    const orgId = String(personalOrgs[0]?.org_id);

    // /account renders authenticated console with $1.50 Monthly Free credit for GitHub personal org!
    const accountRes = await fx.app.fetch(
      new Request(`${ORIGIN}/account`, {
        headers: { host: HOST, cookie: cookiePair(sessionSetCookie) },
      }),
    );
    expect(accountRes.status).toBe(200);
    const accountHtml = await accountRes.text();
    expect(accountHtml).toContain("Mona Octocat");
    expect(accountHtml).toContain("$1.50");

    // Repeat GitHub sign-in lands on exact same principal and org with zero duplicates.
    const second = await fx.completeGithubOAuth();
    expect(second.callbackRes.status).toBe(303);
    expect(await fx.sql.query("SELECT id FROM principals")).toHaveLength(1);
    expect(await fx.sql.query("SELECT id FROM orgs")).toHaveLength(1);
    const orgsAfter = await fx.sql.query("SELECT id FROM orgs");
    expect(orgsAfter[0]?.id).toBe(orgId);

    // 2. With freeCreditProviders: ["google"] only -> GitHub still gets personal org, but $0 free credit!
    const googleOnlyFreeFx = await createSsrFixture({ freeCreditProviders: ["google"] });
    const ghSignIn = await googleOnlyFreeFx.completeGithubOAuth();
    expect(ghSignIn.callbackRes.status).toBe(303);
    const ghOrgRow = (
      await googleOnlyFreeFx.sql.query("SELECT org_id FROM personal_organizations")
    )[0];
    expect(ghOrgRow?.org_id).toBeString();
    const breakdown = await googleOnlyFreeFx.app.orgBilling?.creditBreakdown(
      String(ghOrgRow?.org_id),
    );
    expect(breakdown?.freeAvailableMicros).toBe(0);
  });

  test("converges verified-email GitHub OAuth sign-in onto existing Google and Federated principals without duplicating orgs (maxOrganizationsPerPrincipal=1)", async () => {
    // 1. Existing Google OIDC principal + personal org -> GitHub OAuth with same verified email.
    const fx1 = await createSsrFixture({ maxOrganizationsPerPrincipal: 1 });
    const googleUser = await fx1.accounts.signIn({
      provider: "google",
      method: "oidc",
      assertion: await fx1.signGoogleIdToken({
        sub: "google-sub-converge-1",
        email: "alice@example.com",
        name: "Alice Google",
      }),
    });
    const googleOrg = await fx1.accounts.createPersonalOrganization({
      actor: {
        principalId: googleUser.principal.id,
        hostPrincipalId: googleUser.principal.id,
        kind: "session",
        scopes: [],
      },
    });
    fx1.githubState.user = { id: 555001, login: "alice-gh", name: "Alice GH" };
    fx1.githubState.emails = [{ email: "Alice@Example.com", primary: true, verified: true }];

    const { callbackRes } = await fx1.completeGithubOAuth();
    expect(callbackRes.status).toBe(303);
    const ghSession = cookiePair(findSetCookie(callbackRes, "__Host-takoserver_session"));
    const actor = await fx1.accounts.authenticate(`Bearer ${ghSession.split("=")[1]}`);
    expect(actor?.principalId).toBe(googleUser.principal.id);
    const orgs = await fx1.accounts.organizations(googleUser.principal.id);
    expect(orgs).toHaveLength(1);
    expect(orgs[0]?.id).toBe(googleOrg.organization.id);
    expect(await fx1.sql.query("SELECT id FROM principals")).toHaveLength(1);
    expect(await fx1.sql.query("SELECT id FROM orgs")).toHaveLength(1);

    // 2. Existing Federated OIDC principal + personal org -> GitHub OAuth with same verified email.
    const fx2 = await createSsrFixture({ maxOrganizationsPerPrincipal: 1 });
    const fedAssertion = await fx2.signFederatedAssertion({
      sub: "fed-sub-bob",
      email: "bob@example.com",
      name: "Bob Fed",
    });
    const fedRes = await fx2.app.fetch(
      new Request(`${ORIGIN}/takoform/v1/login/federated`, {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({ assertion: fedAssertion }),
      }),
    );
    expect(fedRes.status).toBe(200);
    const fedBody = (await fedRes.json()) as {
      readonly organizationId: string;
      readonly session: { readonly actor: string };
    };
    fx2.githubState.user = { id: 555002, login: "bob-gh", name: "Bob GH" };
    fx2.githubState.emails = [{ email: "bob@example.com", primary: true, verified: true }];

    const ghAfterFed = await fx2.completeGithubOAuth();
    expect(ghAfterFed.callbackRes.status).toBe(303);
    const ghBobCookie = cookiePair(
      findSetCookie(ghAfterFed.callbackRes, "__Host-takoserver_session"),
    );
    const ghBobActor = await fx2.accounts.authenticate(`Bearer ${ghBobCookie.split("=")[1]}`);
    expect(ghBobActor?.principalId).toBe(fedBody.session.actor);
    expect(await fx2.sql.query("SELECT id FROM principals")).toHaveLength(1);
    expect(await fx2.sql.query("SELECT id FROM orgs")).toHaveLength(1);
    const bobOrgs = await fx2.accounts.organizations(fedBody.session.actor);
    expect(bobOrgs[0]?.id).toBe(fedBody.organizationId);

    // Subsequent direct Google OIDC sign-in ALSO promotes and converges onto the exact same 1 principal & 1 org!
    const googleAfterGh = await fx2.accounts.signIn({
      provider: "google",
      method: "oidc",
      assertion: await fx2.signGoogleIdToken({
        sub: "google-sub-bob-real",
        email: "bob@example.com",
        name: "Bob Google",
      }),
    });
    expect(googleAfterGh.principal.id).toBe(fedBody.session.actor);
    expect(await fx2.sql.query("SELECT id FROM principals")).toHaveLength(1);
    expect(await fx2.sql.query("SELECT id FROM orgs")).toHaveLength(1);
  });

  test("symmetrically converges GitHub -> Google, GitHub -> Federated, and concurrent GitHub + Google first logins onto 1 principal and 1 personal org without duplicating $1.50 free credit", async () => {
    // 1. Brand-new GitHub OAuth first -> subsequent Google OIDC with same verified email.
    const fx1 = await createSsrFixture({
      freeCreditProviders: ["google", "github"],
      maxOrganizationsPerPrincipal: 1,
    });
    fx1.githubState.user = { id: 666001, login: "alice-sym", name: "Alice Sym" };
    fx1.githubState.emails = [{ email: "alice-sym@example.com", primary: true, verified: true }];
    const gh1 = await fx1.completeGithubOAuth();
    expect(gh1.callbackRes.status).toBe(303);
    const gh1Session = cookiePair(findSetCookie(gh1.callbackRes, "__Host-takoserver_session"));
    const gh1Actor = await fx1.accounts.authenticate(`Bearer ${gh1Session.split("=")[1]}`);
    const gh1PrincipalId = must(gh1Actor?.principalId, "gh1 principalId");
    const gh1Orgs = await fx1.accounts.organizations(gh1PrincipalId);
    expect(gh1Orgs).toHaveLength(1);
    const gh1OrgId = must(gh1Orgs[0]?.id, "gh1 orgId");
    expect((await fx1.app.orgBilling?.creditBreakdown(gh1OrgId))?.freeAvailableMicros).toBe(
      1_500_000,
    );

    const googleAfterGh1 = await fx1.accounts.signIn({
      provider: "google",
      method: "oidc",
      assertion: await fx1.signGoogleIdToken({
        sub: "google-sub-alice-sym",
        email: "ALICE-SYM@EXAMPLE.COM",
        name: "Alice Google",
      }),
    });
    expect(googleAfterGh1.principal.id).toBe(gh1PrincipalId);
    const googleOrgAttempt = await fx1.accounts.createPersonalOrganization({
      actor: {
        principalId: googleAfterGh1.principal.id,
        hostPrincipalId: googleAfterGh1.principal.id,
        kind: "session",
        scopes: [],
      },
    });
    expect(googleOrgAttempt.organization.id).toBe(gh1OrgId);
    expect(await fx1.sql.query("SELECT id FROM principals")).toHaveLength(1);
    expect(await fx1.sql.query("SELECT id FROM orgs")).toHaveLength(1);
    expect(await fx1.sql.query("SELECT org_id FROM personal_organizations")).toHaveLength(1);
    expect((await fx1.app.orgBilling?.creditBreakdown(gh1OrgId))?.freeAvailableMicros).toBe(
      1_500_000,
    );

    // 2. Brand-new GitHub OAuth first -> subsequent Federated OIDC with same verified email.
    const fx2 = await createSsrFixture({
      freeCreditProviders: ["google", "github"],
      maxOrganizationsPerPrincipal: 1,
    });
    fx2.githubState.user = { id: 666002, login: "bob-sym", name: "Bob Sym" };
    fx2.githubState.emails = [{ email: "bob-sym@example.com", primary: true, verified: true }];
    const gh2 = await fx2.completeGithubOAuth();
    expect(gh2.callbackRes.status).toBe(303);
    const gh2Session = cookiePair(findSetCookie(gh2.callbackRes, "__Host-takoserver_session"));
    const gh2Actor = await fx2.accounts.authenticate(`Bearer ${gh2Session.split("=")[1]}`);
    const gh2PrincipalId = must(gh2Actor?.principalId, "gh2 principalId");
    const gh2Orgs = await fx2.accounts.organizations(gh2PrincipalId);
    expect(gh2Orgs).toHaveLength(1);
    const gh2OrgId = must(gh2Orgs[0]?.id, "gh2 orgId");
    expect((await fx2.app.orgBilling?.creditBreakdown(gh2OrgId))?.freeAvailableMicros).toBe(
      1_500_000,
    );

    const fedAfterGh2 = await fx2.app.fetch(
      new Request(`${ORIGIN}/takoform/v1/login/federated`, {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({
          assertion: await fx2.signFederatedAssertion({
            sub: "fed-sub-bob-sym",
            email: "BOB-SYM@EXAMPLE.COM",
            name: "Bob Fed",
          }),
        }),
      }),
    );
    expect(fedAfterGh2.status).toBe(200);
    const fedBody = (await fedAfterGh2.json()) as {
      readonly organizationId: string;
      readonly allowanceId: string | null;
      readonly session: { readonly actor: string };
    };
    expect(fedBody.session.actor).toBe(gh2PrincipalId);
    expect(fedBody.organizationId).toBe(gh2OrgId);
    expect(await fx2.sql.query("SELECT id FROM principals")).toHaveLength(1);
    expect(await fx2.sql.query("SELECT id FROM orgs")).toHaveLength(1);
    expect(await fx2.sql.query("SELECT org_id FROM personal_organizations")).toHaveLength(1);
    // Federated login holds the existing $1.50 monthly free lot into the auto-opened Allowance,
    // minting zero additional free-credit lots.
    expect(fedBody.allowanceId).toBeString();
    expect((await fx2.app.orgBilling?.creditBreakdown(gh2OrgId))?.freeAvailableMicros).toBe(0);
    const fx2Lots = await fx2.sql.query("SELECT amount_micros FROM wallet_credit_lots");
    expect(fx2Lots).toHaveLength(1);
    expect(Number(fx2Lots[0]?.amount_micros)).toBe(1_500_000);

    // 3. Deterministic concurrent GitHub OAuth + Google OIDC first sign-ins for brand-new verified email.
    let barrierArrivals = 0;
    let releaseBarrier!: () => void;
    const bothReadEmptyEmailAnchor = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const fxRace = await createSsrFixture({
      freeCreditProviders: ["google", "github"],
      maxOrganizationsPerPrincipal: 1,
      wrapSql: (base) => ({
        async query(statement, params) {
          const rows = await base.query(statement, params);
          if (
            statement.includes("SELECT value_json FROM tf_v1_payment_rail_journal WHERE key = ?") &&
            rows.length === 0 &&
            barrierArrivals < 2
          ) {
            barrierArrivals += 1;
            if (barrierArrivals === 2) releaseBarrier();
            await bothReadEmptyEmailAnchor;
          }
          return rows;
        },
        run: (statement, params) => base.run(statement, params),
        batch: (statements) => base.batch(statements),
      }),
    });
    fxRace.githubState.user = { id: 666003, login: "race-user", name: "Race User" };
    fxRace.githubState.emails = [{ email: "race-gh-g@example.com", primary: true, verified: true }];
    const googleRaceToken = await fxRace.signGoogleIdToken({
      sub: "google-sub-race-1",
      email: "RACE-GH-G@EXAMPLE.COM",
      name: "Race Google",
    });

    const [ghRace, googleRace] = await Promise.all([
      fxRace.completeGithubOAuth(),
      fxRace.accounts.signIn({
        provider: "google",
        method: "oidc",
        assertion: googleRaceToken,
      }),
    ]);
    expect(barrierArrivals).toBe(2);
    expect(ghRace.callbackRes.status).toBe(303);
    const ghRaceCookie = cookiePair(findSetCookie(ghRace.callbackRes, "__Host-takoserver_session"));
    const ghRaceActor = await fxRace.accounts.authenticate(`Bearer ${ghRaceCookie.split("=")[1]}`);
    expect(ghRaceActor?.principalId).toBe(googleRace.principal.id);

    const googleRaceOrg = await fxRace.accounts.createPersonalOrganization({
      actor: {
        principalId: googleRace.principal.id,
        hostPrincipalId: googleRace.principal.id,
        kind: "session",
        scopes: [],
      },
    });
    expect(await fxRace.sql.query("SELECT id FROM principals")).toHaveLength(1);
    expect(await fxRace.sql.query("SELECT id FROM orgs")).toHaveLength(1);
    expect(await fxRace.sql.query("SELECT org_id FROM personal_organizations")).toHaveLength(1);
    expect(
      (await fxRace.app.orgBilling?.creditBreakdown(googleRaceOrg.organization.id))
        ?.freeAvailableMicros,
    ).toBe(1_500_000);

    // 4. Synthetic/noreply addresses (@users.noreply.github.com and @invalid.local) never converge.
    const fxNoreply = await createSsrFixture({ maxOrganizationsPerPrincipal: 1 });
    fxNoreply.githubState.user = { id: 666004, login: "noreply-user", name: "NoReply" };
    fxNoreply.githubState.emails = [
      { email: "666004+noreply-user@users.noreply.github.com", primary: true, verified: true },
    ];
    const ghNoreply = await fxNoreply.completeGithubOAuth();
    expect(ghNoreply.callbackRes.status).toBe(303);
    const journalEmailRows = await fxNoreply.sql.query(
      "SELECT key FROM tf_v1_payment_rail_journal WHERE key LIKE 'federated-email:%'",
    );
    expect(journalEmailRows).toHaveLength(0);

    const googleNoreply = await fxNoreply.accounts.signIn({
      provider: "google",
      method: "oidc",
      assertion: await fxNoreply.signGoogleIdToken({
        sub: "google-sub-noreply",
        email: "666004+noreply-user@users.noreply.github.com",
        name: "NoReply Google",
      }),
    });
    const ghNoreplyCookie = cookiePair(
      findSetCookie(ghNoreply.callbackRes, "__Host-takoserver_session"),
    );
    const ghNoreplyActor = await fxNoreply.accounts.authenticate(
      `Bearer ${ghNoreplyCookie.split("=")[1]}`,
    );
    expect(googleNoreply.principal.id).not.toBe(ghNoreplyActor?.principalId);
    expect(await fxNoreply.sql.query("SELECT id FROM principals")).toHaveLength(2);
  });

  test("allows Safari/WebKit Origin: null top-level document navigation on GET /auth/github/callback while rejecting non-navigation and cross-origin", async () => {
    const fx = await createSsrFixture();

    // 1. Modern Safari/WebKit consent POST -> 302 -> GET callback with Origin: null + top-level navigate/document -> 303!
    const safariModern = await fx.completeGithubOAuth({
      callbackHeaders: {
        origin: "null",
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
      },
    });
    expect(safariModern.callbackRes.status).toBe(303);
    expect(findSetCookie(safariModern.callbackRes, "__Host-takoserver_session")).toContain(
      "HttpOnly",
    );

    // 2. Older Safari without Fetch Metadata headers + Origin: null -> 303!
    const safariLegacy = await fx.completeGithubOAuth({
      callbackHeaders: {
        origin: "null",
        "sec-fetch-site": undefined,
        "sec-fetch-mode": undefined,
        "sec-fetch-dest": undefined,
      },
    });
    expect(safariLegacy.callbackRes.status).toBe(303);
    expect(findSetCookie(safariLegacy.callbackRes, "__Host-takoserver_session")).toContain(
      "HttpOnly",
    );

    const fetchesBeforeRejects = fx.githubState.fetchCount;

    // 3. Non-navigation cross-site fetch with Origin: null -> 403, zero outbound GitHub calls!
    const corsNullCross = await fx.completeGithubOAuth({
      callbackHeaders: {
        origin: "null",
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "cors",
        "sec-fetch-dest": "empty",
      },
    });
    expect(corsNullCross.callbackRes.status).toBe(403);
    expect(fx.githubState.fetchCount).toBe(fetchesBeforeRejects);

    // 4. Non-navigation same-origin fetch with Origin: null -> 403, zero outbound GitHub calls!
    const corsNullSame = await fx.completeGithubOAuth({
      callbackHeaders: {
        origin: "null",
        "sec-fetch-site": "same-origin",
        "sec-fetch-mode": "cors",
        "sec-fetch-dest": "empty",
      },
    });
    expect(corsNullSame.callbackRes.status).toBe(403);
    expect(fx.githubState.fetchCount).toBe(fetchesBeforeRejects);

    // 5. Real cross-origin Origin: https://evil.example even with navigate/document -> 403, zero outbound calls!
    const evilOrigin = await fx.completeGithubOAuth({
      callbackHeaders: {
        origin: "https://evil.example",
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
      },
    });
    expect(evilOrigin.callbackRes.status).toBe(403);
    expect(fx.githubState.fetchCount).toBe(fetchesBeforeRejects);

    // 6. Same-site tenant subdomain navigation (sec-fetch-site: same-site) MUST be rejected 403
    //    both without Origin and with Origin: null (legitimate GitHub callbacks are cross-site/none).
    const sameSiteNoOrigin = await fx.completeGithubOAuth({
      callbackHeaders: {
        origin: undefined,
        "sec-fetch-site": "same-site",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
      },
    });
    expect(sameSiteNoOrigin.callbackRes.status).toBe(403);
    const sameSiteNullOrigin = await fx.completeGithubOAuth({
      callbackHeaders: {
        origin: "null",
        "sec-fetch-site": "same-site",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
      },
    });
    expect(sameSiteNullOrigin.callbackRes.status).toBe(403);
    expect(fx.githubState.fetchCount).toBe(fetchesBeforeRejects);
  });

  test("returns 503 on GitHub HTTP 429 rate-limit and transient SqlError('unavailable') during callback", async () => {
    // 1. GitHub HTTP 429 during token exchange -> 503 + clear cookie + no session/principal.
    const fx429 = await createSsrFixture();
    fx429.githubState.tokenStatus = 429;
    const rateLimited = await fx429.completeGithubOAuth();
    expect(rateLimited.callbackRes.status).toBe(503);
    expect(findSetCookie(rateLimited.callbackRes, "__Host-takoserver_oauth_github")).toContain(
      "Max-Age=0",
    );
    expect(
      rateLimited.callbackRes.headers
        .getSetCookie()
        .some((c) => c.startsWith("__Host-takoserver_session=")),
    ).toBe(false);
    expect(await fx429.sql.query("SELECT id FROM principals")).toHaveLength(0);

    // 2. Transient SqlError("unavailable") during single-use OAuth state spend -> 503 (NOT 403), zero GitHub calls.
    const fxSpendUnavailable = await createSsrFixture({
      wrapSql: (base) => ({
        query: (statement, params) => base.query(statement, params),
        run: (statement, params) => {
          if (statement.includes("runtime_grant_replays")) {
            return Promise.reject(new SqlError("unavailable", "D1 temporarily overloaded"));
          }
          return base.run(statement, params);
        },
        batch: (statements) => base.batch(statements),
      }),
    });
    const spendFail = await fxSpendUnavailable.completeGithubOAuth();
    expect(spendFail.callbackRes.status).toBe(503);
    expect(findSetCookie(spendFail.callbackRes, "__Host-takoserver_oauth_github")).toContain(
      "Max-Age=0",
    );
    expect(fxSpendUnavailable.githubState.fetchCount).toBe(0);

    // 3. Transient SqlError("unavailable") during accounts.signIn -> 503 (NOT 401), clear cookie, no session.
    const fxSignInUnavailable = await createSsrFixture({
      wrapSql: (base) => ({
        query: (statement, params) => {
          if (statement.includes("FROM principals")) {
            return Promise.reject(new SqlError("unavailable", "D1 temporarily overloaded"));
          }
          return base.query(statement, params);
        },
        run: (statement, params) => base.run(statement, params),
        batch: (statements) => base.batch(statements),
      }),
    });
    const signInFail = await fxSignInUnavailable.completeGithubOAuth();
    expect(signInFail.callbackRes.status).toBe(503);
    expect(findSetCookie(signInFail.callbackRes, "__Host-takoserver_oauth_github")).toContain(
      "Max-Age=0",
    );
    expect(
      signInFail.callbackRes.headers
        .getSetCookie()
        .some((c) => c.startsWith("__Host-takoserver_session=")),
    ).toBe(false);
  });

  test("renders /account/signin cleanly for Google-only, GitHub-only, and both configured (strict zero-JS CSP)", async () => {
    const returnTo = "/takoform/v1/login/approve?userCode=XYZ987";

    // Google-only
    const googleOnly = await createSsrFixture({ enableGoogle: true, enableGithub: false });
    const gRes = await googleOnly.app.fetch(
      new Request(`${ORIGIN}/account/signin?returnTo=${encodeURIComponent(returnTo)}`, {
        headers: { host: HOST },
      }),
    );
    const gHtml = await gRes.text();
    expect(gRes.headers.get("content-security-policy")).toBe(EXPECTED_STRICT_CSP);
    expect(gHtml).toContain(`href="/auth/google/login?returnTo=${encodeURIComponent(returnTo)}"`);
    expect(gHtml).toContain("Sign in with Google");
    expect(gHtml).not.toContain("/auth/github/start");
    expect(gHtml).not.toContain("<script");

    // GitHub-only
    const githubOnly = await createSsrFixture({ enableGoogle: false, enableGithub: true });
    const ghRes = await githubOnly.app.fetch(
      new Request(`${ORIGIN}/account/signin?returnTo=${encodeURIComponent(returnTo)}`, {
        headers: { host: HOST },
      }),
    );
    const ghHtml = await ghRes.text();
    expect(ghRes.headers.get("content-security-policy")).toBe(EXPECTED_STRICT_CSP);
    expect(ghHtml).toContain(`href="/auth/github/start?returnTo=${encodeURIComponent(returnTo)}"`);
    expect(ghHtml).toContain("Sign in with GitHub");
    expect(ghHtml).not.toContain("/auth/google/login");
    expect(ghHtml).not.toContain("Operator assertion");
    expect(ghHtml).not.toContain("<script");

    // Both Google and GitHub
    const both = await createSsrFixture({ enableGoogle: true, enableGithub: true });
    const bothRes = await both.app.fetch(
      new Request(`${ORIGIN}/account/signin?returnTo=${encodeURIComponent(returnTo)}`, {
        headers: { host: HOST },
      }),
    );
    const bothHtml = await bothRes.text();
    expect(bothRes.headers.get("content-security-policy")).toBe(EXPECTED_STRICT_CSP);
    expect(bothHtml).toContain(
      `href="/auth/google/login?returnTo=${encodeURIComponent(returnTo)}"`,
    );
    expect(bothHtml).toContain(
      `href="/auth/github/start?returnTo=${encodeURIComponent(returnTo)}"`,
    );
    expect(bothHtml).toContain("Sign in with Google");
    expect(bothHtml).toContain("Sign in with GitHub");
    expect(bothHtml).not.toContain("Operator assertion");
    expect(bothHtml).not.toContain(GITHUB_CLIENT_SECRET);
    expect(bothHtml).not.toContain("<script");

    // Unauthenticated /takoform/v1/login/approve redirects to /account/signin with returnTo preserved.
    const approveRedirect = await both.app.fetch(
      new Request(`${ORIGIN}${returnTo}`, { headers: { host: HOST } }),
    );
    expect(approveRedirect.status).toBe(303);
    expect(approveRedirect.headers.get("location")).toBe(
      `/account/signin?returnTo=${encodeURIComponent(returnTo)}`,
    );
  });
});

describe("Deploy target & realized config for GitHub OAuth", () => {
  const BASE_TARGET = {
    kind: "takoserver.deploy-target@v2",
    environment: "production",
    accountId: "0123456789abcdef0123456789abcdef",
    workerName: "takoserver-prod",
    d1: {
      databaseName: "takoserver-prod",
      databaseId: "01234567-89ab-cdef-0123-456789abcdef",
    },
    r2: { bucketName: "takoserver-prod-objects" },
    publicOrigin: "https://api.takoserver.example",
    signing: { currentKeyId: "takoserver-prod-1" },
  };

  test("parses optional githubClientId, emits GITHUB_CLIENT_ID var, requires GITHUB_CLIENT_SECRET in expectedWorkerSecrets, and rejects plaintext secrets", () => {
    const withoutGithub = parseDeployTarget(BASE_TARGET, "test-target.json", "production");
    expect(withoutGithub.githubClientId).toBeUndefined();
    expect(expectedWorkerSecrets(withoutGithub)).not.toContain("GITHUB_CLIENT_SECRET");
    const varsWithout = deploymentVariables(withoutGithub, "takoserver-prod-1").vars as Record<
      string,
      string
    >;
    expect(varsWithout.GITHUB_CLIENT_ID).toBeUndefined();

    const withGithub = parseDeployTarget(
      {
        ...BASE_TARGET,
        googleClientId: GOOGLE_CLIENT_ID,
        githubClientId: GITHUB_CLIENT_ID,
      },
      "test-target.json",
      "production",
    );
    expect(withGithub.githubClientId).toBe(GITHUB_CLIENT_ID);
    const varsWith = deploymentVariables(withGithub, "takoserver-prod-1").vars as Record<
      string,
      string
    >;
    expect(varsWith.GOOGLE_CLIENT_ID).toBe(GOOGLE_CLIENT_ID);
    expect(varsWith.GITHUB_CLIENT_ID).toBe(GITHUB_CLIENT_ID);
    expect(varsWith.GITHUB_CLIENT_SECRET).toBeUndefined();
    expect(expectedWorkerSecrets(withGithub)).toContain("GITHUB_CLIENT_SECRET");

    // Plaintext secret key in target JSON is strictly refused.
    expect(() =>
      parseDeployTarget(
        {
          ...BASE_TARGET,
          githubClientId: GITHUB_CLIENT_ID,
          githubClientSecret: "secret-must-be-rejected",
        },
        "test-target.json",
        "production",
      ),
    ).toThrow();

    // Invalid githubClientId pattern is rejected.
    expect(() =>
      parseDeployTarget(
        { ...BASE_TARGET, githubClientId: "bad id with spaces" },
        "test-target.json",
        "production",
      ),
    ).toThrow();

    // Cannot combine takosId and githubClientId.
    expect(() =>
      parseDeployTarget(
        {
          ...BASE_TARGET,
          takosId: { issuer: "https://id.example.com", clientId: "takos-prod-1" },
          githubClientId: GITHUB_CLIENT_ID,
        },
        "test-target.json",
        "production",
      ),
    ).toThrow();
  });
});
