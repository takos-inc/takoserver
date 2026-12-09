import { describe, expect, test } from "bun:test";
import pricing from "../../config/shared-hosted-pricing.json";
import { buildApp } from "../../src/app.ts";
import { createAccounts } from "../../src/auth.ts";
import { type BillingConfig, parseBillingConfig } from "../../src/billing-config.ts";
import { createGoogleIdentity } from "../../src/google-identity.ts";
import { base64UrlEncode } from "../../src/json.ts";
import { createLedger } from "../../src/ledger.ts";
import { createMemoryObjectStore } from "../../src/objects-mem.ts";
import { createSqliteSql } from "../../src/sql-sqlite.ts";
import {
  type FederatedLoginIssuerConfig,
  parseFederatedLoginIssuers,
  parseTakoformV1ApplicationConfig,
} from "../../src/takoform-v1/config.ts";
import type { FederatedLoginFetch } from "../../src/takoform-v1/federated-login.ts";
import { applyTakoformV1Schema } from "../../src/takoform-v1/schema.ts";
import { migratedDatabase } from "../helpers/migrated-database.ts";

const ORIGIN = "https://api.takoserver.test";
const HOST = new URL(ORIGIN).host;
const V1_ROOT = `${ORIGIN}/takoform/v1`;
const V1_CURSOR_KEY = Buffer.alloc(32, 0x73).toString("base64url");
const GOOGLE_CLIENT_ID = "federated-test-client.apps.googleusercontent.com";
const FEDERATED_ISSUER = "https://idp.partner.example";
const FEDERATED_JWKS_URL = "https://idp.partner.example/.well-known/jwks.json";
const FEDERATED_AUDIENCE = ORIGIN;

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) throw new Error(`missing ${label}`);
  return value;
}

function makeFreeTierBillingConfig(): BillingConfig {
  return must(
    parseBillingConfig(
      JSON.stringify({
        schemaVersion: 1,
        revision: pricing.revision,
        effectiveAt: "2026-10-01T00:00:00.000Z",
        currency: "USD",
        holdTtlSeconds: 86_400,
        freeIncludedMinor: 150, // $1.50/month
        freeCreditEligibility: "personal-org-only",
        freeCreditProviders: ["google"],
        purchaseCreditExpiry: { kind: "none" },
        plans: {},
        meters: {},
      }),
    ),
    "billing config",
  );
}

interface Es256Signer {
  readonly kid: string;
  readonly jwk: JsonWebKey & { readonly kid: string; readonly alg: "ES256"; readonly use: "sig" };
  sign(
    payload: Record<string, unknown>,
    headerOverrides?: Record<string, unknown>,
  ): Promise<string>;
}

interface Rs256Signer {
  readonly kid: string;
  readonly jwk: JsonWebKey & { readonly kid: string; readonly alg: "RS256"; readonly use: "sig" };
  sign(
    payload: Record<string, unknown>,
    headerOverrides?: Record<string, unknown>,
  ): Promise<string>;
}

async function createEs256Signer(kid: string): Promise<Es256Signer> {
  const keyPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const pub = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  const jwk = {
    kty: must(pub.kty, "kty"),
    crv: must(pub.crv, "crv"),
    x: must(pub.x, "x"),
    y: must(pub.y, "y"),
    kid,
    alg: "ES256" as const,
    use: "sig" as const,
  };
  return {
    kid,
    jwk,
    async sign(payload, headerOverrides = {}) {
      const header = base64UrlEncode(
        new TextEncoder().encode(
          JSON.stringify({ alg: "ES256", typ: "JWT", kid, ...headerOverrides }),
        ),
      );
      const body = base64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)));
      const sig = new Uint8Array(
        await crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          keyPair.privateKey,
          new TextEncoder().encode(`${header}.${body}`),
        ),
      );
      return `${header}.${body}.${base64UrlEncode(sig)}`;
    },
  };
}

async function createRs256Signer(kid: string): Promise<Rs256Signer> {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const pub = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  const jwk = {
    kty: must(pub.kty, "kty"),
    n: must(pub.n, "n"),
    e: must(pub.e, "e"),
    kid,
    alg: "RS256" as const,
    use: "sig" as const,
  };
  return {
    kid,
    jwk,
    async sign(payload, headerOverrides = {}) {
      const header = base64UrlEncode(
        new TextEncoder().encode(
          JSON.stringify({ alg: "RS256", typ: "JWT", kid, ...headerOverrides }),
        ),
      );
      const body = base64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)));
      const sig = new Uint8Array(
        await crypto.subtle.sign(
          "RSASSA-PKCS1-v1_5",
          keyPair.privateKey,
          new TextEncoder().encode(`${header}.${body}`),
        ),
      );
      return `${header}.${body}.${base64UrlEncode(sig)}`;
    },
  };
}

async function readJson(response: Response) {
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: text ? JSON.parse(text) : null,
  };
}

function postFederated(body: unknown, extraHeaders: Record<string, string> = {}): Request {
  return new Request(`${V1_ROOT}/login/federated`, {
    method: "POST",
    headers: {
      host: HOST,
      "content-type": "application/json",
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

async function createFixture(
  options: {
    readonly initialTime?: string;
    readonly issuers?: readonly FederatedLoginIssuerConfig[];
    readonly loginEnabled?: boolean;
    readonly maxOrganizationsPerPrincipal?: number;
    readonly jwksResponder?: (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => Promise<Response> | Response;
  } = {},
) {
  const db = migratedDatabase();
  const sql = createSqliteSql(db);
  await applyTakoformV1Schema(sql);
  let currentTime = options.initialTime ?? "2026-12-10T12:00:00.000Z";
  const clock = () => new Date(currentTime);

  const es256 = await createEs256Signer("partner-es256-k1");
  const rs256 = await createRs256Signer("partner-rs256-k1");
  const googleSigner = await createRs256Signer("google-direct-k1");

  let activeJwksKeys: JsonWebKey[] = [es256.jwk, rs256.jwk];
  let jwksFetchCount = 0;

  const defaultFetch: FederatedLoginFetch = async (input, init) => {
    jwksFetchCount += 1;
    if (options.jwksResponder) {
      return await options.jwksResponder(input, init);
    }
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url !== FEDERATED_JWKS_URL) {
      return new Response("not found", { status: 404 });
    }
    return Response.json({ keys: activeJwksKeys });
  };

  const googleVerifier = createGoogleIdentity({
    clientId: GOOGLE_CLIENT_ID,
    clock,
    fetch: async () => Response.json({ keys: [googleSigner.jwk] }),
  });
  const identity = {
    async verify(input: Parameters<typeof googleVerifier.verify>[0]) {
      return googleVerifier.verify(input);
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
  const ledger = createLedger(sql, clock);

  const defaultIssuers = parseFederatedLoginIssuers(
    JSON.stringify([
      {
        issuer: FEDERATED_ISSUER,
        jwksUrl: FEDERATED_JWKS_URL,
        audience: FEDERATED_AUDIENCE,
        requireVerifiedEmail: true,
      },
    ]),
  );
  const issuers = options.issuers ?? defaultIssuers;

  const v1 = must(
    parseTakoformV1ApplicationConfig(
      JSON.stringify({
        enableSettlement: true,
        login: options.loginEnabled ?? true,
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
    identityProviders: [
      { id: "google", displayName: "Google", method: "oidc", clientId: GOOGLE_CLIENT_ID },
    ],
    ...(options.maxOrganizationsPerPrincipal !== undefined && {
      maxOrganizationsPerPrincipal: options.maxOrganizationsPerPrincipal,
    }),
    settlement: {
      async verify(): Promise<never> {
        throw new Error("Stripe disabled in test");
      },
    },
    billingConfig: makeFreeTierBillingConfig(),
    publicOrigin: ORIGIN,
    forms: [],
    hostForms: [],
    offerings: [],
    v1,
    v1SimulateMissingBackends: true,
    v1PricingConfig: pricing,
    ...(issuers.length > 0 && { v1FederatedLoginIssuers: issuers }),
    v1FederatedLoginFetch: defaultFetch,
  });

  const makeClaims = (overrides: Record<string, unknown> = {}) => {
    const nowSec = Math.floor(clock().getTime() / 1_000);
    return {
      iss: FEDERATED_ISSUER,
      aud: FEDERATED_AUDIENCE,
      sub: "user_alice_001",
      jti: `jti_${crypto.randomUUID()}`,
      iat: nowSec - 5,
      exp: nowSec + 120,
      email: "alice@example.com",
      email_verified: true,
      name: "Alice Example",
      ...overrides,
    };
  };

  const signGoogleIdToken = (input: {
    readonly sub: string;
    readonly email: string;
    readonly name: string;
    readonly nonce?: string;
  }) => {
    const nowSec = Math.floor(clock().getTime() / 1_000);
    return googleSigner.sign({
      iss: "https://accounts.google.com",
      aud: GOOGLE_CLIENT_ID,
      sub: input.sub,
      email: input.email,
      email_verified: true,
      name: input.name,
      ...(input.nonce !== undefined && { nonce: input.nonce }),
      iat: nowSec - 5,
      exp: nowSec + 240,
    });
  };

  return {
    db,
    sql,
    app,
    accounts,
    ledger,
    es256,
    rs256,
    makeClaims,
    signGoogleIdToken,
    getJwksFetchCount: () => jwksFetchCount,
    setActiveJwksKeys: (keys: JsonWebKey[]) => {
      activeJwksKeys = keys;
    },
    setTime: (iso: string) => {
      currentTime = iso;
    },
    nowMs: () => clock().getTime(),
  };
}

describe("parseFederatedLoginIssuers configuration validation", () => {
  test("returns empty array when unset or blank", () => {
    expect(parseFederatedLoginIssuers(undefined)).toEqual([]);
    expect(parseFederatedLoginIssuers("")).toEqual([]);
    expect(parseFederatedLoginIssuers("   \n\t  ")).toEqual([]);
  });

  test("parses valid HTTPS issuer config and defaults requireVerifiedEmail to true", () => {
    const parsed = parseFederatedLoginIssuers(
      JSON.stringify([
        {
          issuer: "https://idp.one.example",
          jwksUrl: "https://idp.one.example/.well-known/jwks.json",
          audience: "https://api.takoserver.example",
        },
        {
          issuer: "https://idp.two.example/oidc",
          jwksUrl: "https://keys.two.example/jwks.json",
          audience: "https://api.takoserver.example",
          requireVerifiedEmail: false,
        },
      ]),
    );
    expect(parsed).toEqual([
      {
        issuer: "https://idp.one.example",
        jwksUrl: "https://idp.one.example/.well-known/jwks.json",
        audience: "https://api.takoserver.example",
        requireVerifiedEmail: true,
      },
      {
        issuer: "https://idp.two.example/oidc",
        jwksUrl: "https://keys.two.example/jwks.json",
        audience: "https://api.takoserver.example",
        requireVerifiedEmail: false,
      },
    ]);
  });

  test("rejects non-HTTPS, loopback, private, IP literals, duplicates, and unknown keys", () => {
    const badConfigs: unknown[] = [
      // HTTP without allowLoopbackHttp
      [
        {
          issuer: "http://idp.example.com",
          jwksUrl: "https://idp.example.com/.well-known/jwks.json",
          audience: ORIGIN,
        },
      ],
      [
        {
          issuer: "https://idp.example.com",
          jwksUrl: "http://idp.example.com/.well-known/jwks.json",
          audience: ORIGIN,
        },
      ],
      // Loopback / private / IP literals
      [
        {
          issuer: "https://localhost",
          jwksUrl: "https://idp.example.com/jwks.json",
          audience: ORIGIN,
        },
      ],
      [
        {
          issuer: "https://idp.example.com",
          jwksUrl: "https://127.0.0.1/jwks.json",
          audience: ORIGIN,
        },
      ],
      [
        {
          issuer: "https://idp.example.com",
          jwksUrl: "https://[::1]/jwks.json",
          audience: ORIGIN,
        },
      ],
      [
        {
          issuer: "https://idp.example.com",
          jwksUrl: "https://169.254.169.254/latest/meta-data",
          audience: ORIGIN,
        },
      ],
      [
        {
          issuer: "https://idp.example.com",
          jwksUrl: "https://10.0.0.1/jwks.json",
          audience: ORIGIN,
        },
      ],
      [
        {
          issuer: "https://idp.example.com",
          jwksUrl: "https://8.8.8.8/jwks.json",
          audience: ORIGIN,
        },
      ],
      [
        {
          issuer: "https://idp.example.com",
          jwksUrl: "https://auth.internal/jwks.json",
          audience: ORIGIN,
        },
      ],
      [
        {
          issuer: "https://idp.example.com",
          jwksUrl: "https://auth.local/jwks.json",
          audience: ORIGIN,
        },
      ],
      [
        {
          issuer: "https://idp.example.com",
          jwksUrl: "https://auth.lan/jwks.json",
          audience: ORIGIN,
        },
      ],
      [
        {
          issuer: "https://idp.invalid",
          jwksUrl: "https://idp.example.com/jwks.json",
          audience: ORIGIN,
        },
      ],
      [
        {
          issuer: "https://idp.example.com",
          jwksUrl: "https://metadata/jwks.json",
          audience: ORIGIN,
        },
      ],
      // Duplicate issuers
      [
        {
          issuer: "https://idp.example.com",
          jwksUrl: "https://idp.example.com/jwks-1.json",
          audience: ORIGIN,
        },
        {
          issuer: "https://idp.example.com",
          jwksUrl: "https://idp.example.com/jwks-2.json",
          audience: ORIGIN,
        },
      ],
      // Unknown keys / trailing slash on issuer / default port / userinfo / fragment
      [
        {
          issuer: "https://idp.example.com",
          jwksUrl: "https://idp.example.com/jwks.json",
          audience: ORIGIN,
          extra: true,
        },
      ],
      [
        {
          issuer: "https://idp.example.com/",
          jwksUrl: "https://idp.example.com/jwks.json",
          audience: ORIGIN,
        },
      ],
      [
        {
          issuer: "https://idp.example.com:443",
          jwksUrl: "https://idp.example.com/jwks.json",
          audience: ORIGIN,
        },
      ],
      [
        {
          issuer: "https://user:pass@idp.example.com",
          jwksUrl: "https://idp.example.com/jwks.json",
          audience: ORIGIN,
        },
      ],
      [
        {
          issuer: "https://idp.example.com",
          jwksUrl: "https://idp.example.com/jwks.json#frag",
          audience: ORIGIN,
        },
      ],
      // Not an array
      { issuer: "https://idp.example.com" },
    ];
    for (const bad of badConfigs) {
      expect(() => parseFederatedLoginIssuers(JSON.stringify(bad))).toThrow(TypeError);
    }
    expect(() => parseFederatedLoginIssuers("not-json")).toThrow(TypeError);
  });

  test("permits loopback HTTP only when allowLoopbackHttp is explicitly true", () => {
    const raw = JSON.stringify([
      {
        issuer: "http://127.0.0.1:4100",
        jwksUrl: "http://127.0.0.1:4100/.well-known/jwks.json",
        audience: "http://127.0.0.1:8787",
      },
    ]);
    expect(() => parseFederatedLoginIssuers(raw)).toThrow(TypeError);
    const parsed = parseFederatedLoginIssuers(raw, { allowLoopbackHttp: true });
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.issuer).toBe("http://127.0.0.1:4100");
  });
});

describe("POST /takoform/v1/login/federated", () => {
  test("returns 404 RFC 9457 Problem when issuers are unset or login is disabled", async () => {
    const disabled = await createFixture({ issuers: [] });
    const postRes = await readJson(await disabled.app.fetch(postFederated({ assertion: "a.b.c" })));
    expect(postRes.status).toBe(404);
    expect(postRes.headers.get("content-type")).toBe("application/problem+json");
    expect(postRes.body.type).toBe("https://takoform.com/v1/problems/not-found");

    // Must not leak 405 on GET when disabled.
    const getRes = await readJson(
      await disabled.app.fetch(
        new Request(`${V1_ROOT}/login/federated`, { method: "GET", headers: { host: HOST } }),
      ),
    );
    expect(getRes.status).toBe(404);

    const loginOff = await createFixture({ loginEnabled: false });
    const loginOffRes = await readJson(
      await loginOff.app.fetch(postFederated({ assertion: "a.b.c" })),
    );
    expect(loginOffRes.status).toBe(404);
  });

  test("valid ES256 exchange creates personal principal, personal org, $1.50 free allowance, and working revocable Bearer token", async () => {
    const fx = await createFixture();
    const assertion = await fx.es256.sign(fx.makeClaims());
    const exchanged = await readJson(
      await fx.app.fetch(
        postFederated({
          assertion,
          label: "Partner Auto-Connect",
        }),
      ),
    );

    expect(exchanged.status).toBe(200);
    expect(exchanged.headers.get("cache-control")).toBe("no-store");
    expect(exchanged.body.status).toBe("approved");
    expect(exchanged.body.organizationId).toMatch(/^org_/u);
    expect(exchanged.body.allowanceId).toBeString();
    expect(exchanged.body.expiresAt).toBeString();
    expect(exchanged.body.credential.scheme).toBe("Bearer");
    expect(exchanged.body.credential.token).toMatch(/^[0-9a-f]{64}$/u);
    expect(exchanged.body.session.principal).toBe(`org:${exchanged.body.organizationId}`);
    expect(exchanged.body.session.clientName).toBe("Partner Auto-Connect");
    expect(exchanged.body.session.current).toBe(true);

    const token = exchanged.body.credential.token as string;
    const authHeader = { host: HOST, authorization: `Bearer ${token}` };

    // Verify /me works with the issued Bearer token.
    const me = await readJson(
      await fx.app.fetch(new Request(`${V1_ROOT}/me`, { headers: authHeader })),
    );
    expect(me.status).toBe(200);
    expect(me.body.principal).toBe(`org:${exchanged.body.organizationId}`);

    // Verify the opened $1.50 monthly free-tier allowance is active and visible.
    const allowances = await readJson(
      await fx.app.fetch(new Request(`${V1_ROOT}/allowances`, { headers: authHeader })),
    );
    expect(allowances.status).toBe(200);
    expect(allowances.body.items).toHaveLength(1);
    expect(allowances.body.items[0].id).toBe(exchanged.body.allowanceId);
    expect(allowances.body.items[0].status).toBe("active");
    expect(allowances.body.items[0].maxAmount).toBe("1.5");
    expect(allowances.body.items[0].availableAmount).toBe("1.5");

    // Verify session appears in /login/sessions and can be revoked.
    const sessions = await readJson(
      await fx.app.fetch(new Request(`${V1_ROOT}/login/sessions`, { headers: authHeader })),
    );
    expect(sessions.status).toBe(200);
    expect(sessions.body.items).toHaveLength(1);
    expect(sessions.body.items[0].id).toBe(exchanged.body.session.id);

    const revoked = await readJson(
      await fx.app.fetch(
        new Request(`${V1_ROOT}/login/sessions/${exchanged.body.session.id}`, {
          method: "DELETE",
          headers: authHeader,
        }),
      ),
    );
    expect(revoked.status).toBe(200);
    expect(revoked.body.revoked).toBe(true);

    // Revoked token no longer authenticates.
    const meAfterRevoke = await readJson(
      await fx.app.fetch(new Request(`${V1_ROOT}/me`, { headers: authHeader })),
    );
    expect(meAfterRevoke.status).toBe(401);
  });

  test("valid RS256 assertion with aud array succeeds and repeat exchange reuses exact same principal, org, and allowance", async () => {
    const fx = await createFixture();
    const first = await readJson(
      await fx.app.fetch(
        postFederated({
          assertion: await fx.rs256.sign(
            fx.makeClaims({
              sub: "user_bob_002",
              email: "bob@example.com",
              aud: ["https://other.example", FEDERATED_AUDIENCE],
            }),
          ),
        }),
      ),
    );
    expect(first.status).toBe(200);

    // Second exchange with a fresh jti for the exact same (iss, sub).
    const second = await readJson(
      await fx.app.fetch(
        postFederated({
          assertion: await fx.es256.sign(
            fx.makeClaims({
              sub: "user_bob_002",
              email: "bob@example.com",
            }),
          ),
        }),
      ),
    );
    expect(second.status).toBe(200);
    expect(second.body.organizationId).toBe(first.body.organizationId);
    expect(second.body.allowanceId).toBe(first.body.allowanceId);
    expect(second.body.session.actor).toBe(first.body.session.actor);
    expect(second.body.credential.token).not.toBe(first.body.credential.token);

    // Strictly zero duplicate principals, orgs, or allowances.
    const principals = await fx.sql.query("SELECT id FROM principals");
    const orgs = await fx.sql.query("SELECT id FROM orgs");
    const allowances = await fx.sql.query("SELECT id FROM tf_v1_allowances");
    expect(principals).toHaveLength(1);
    expect(orgs).toHaveLength(1);
    expect(allowances).toHaveLength(1);
  });

  test("enforces single-use jti replay protection and reaps expired jti rows in gcExpiredState without deleting subject bindings", async () => {
    const fx = await createFixture();
    const assertion = await fx.es256.sign(fx.makeClaims({ jti: "replay-check-jti-1" }));

    const first = await readJson(await fx.app.fetch(postFederated({ assertion })));
    expect(first.status).toBe(200);

    // Exact replay is rejected with 401 RFC 9457 Problem.
    const replay = await readJson(await fx.app.fetch(postFederated({ assertion })));
    expect(replay.status).toBe(401);
    expect(replay.headers.get("content-type")).toBe("application/problem+json");
    expect(replay.body.type).toBe("https://takoform.com/v1/problems/unauthenticated");

    const store = must(fx.app.takoformV1Host?.store, "v1 store");

    // Before expiry (+60s grace), GC retains the jti row and subject binding.
    await store.gcExpiredState(fx.nowMs() + 60_000, 100);
    const jtisBefore = await fx.sql.query(
      "SELECT key FROM tf_v1_payment_rail_journal WHERE key >= 'federated-jti:' AND key < 'federated-jti;'",
    );
    expect(jtisBefore).toHaveLength(1);

    // After exp (120s) + 60s grace = 180s, GC reaps the expired jti row while preserving
    // both federated-subject:* and federated-email:* bindings.
    await store.gcExpiredState(fx.nowMs() + 200_000, 100);
    const jtisAfter = await fx.sql.query(
      "SELECT key FROM tf_v1_payment_rail_journal WHERE key >= 'federated-jti:' AND key < 'federated-jti;'",
    );
    const subjectsAfter = await fx.sql.query(
      "SELECT key FROM tf_v1_payment_rail_journal WHERE key >= 'federated-subject:' AND key < 'federated-subject;'",
    );
    const emailsAfter = await fx.sql.query(
      "SELECT key FROM tf_v1_payment_rail_journal WHERE key >= 'federated-email:' AND key < 'federated-email;'",
    );
    expect(jtisAfter).toHaveLength(0);
    expect(subjectsAfter).toHaveLength(1);
    expect(emailsAfter).toHaveLength(1);
  });

  test("rejects assertion in Authorization header and all insecure JWT headers/claims", async () => {
    const fx = await createFixture();
    const validAssertion = await fx.es256.sign(fx.makeClaims());

    // Passing assertion (or anything) in Authorization header is strictly rejected with 400.
    const withAuthHeader = await readJson(
      await fx.app.fetch(
        postFederated({ assertion: validAssertion }, { authorization: `Bearer ${validAssertion}` }),
      ),
    );
    expect(withAuthHeader.status).toBe(400);
    expect(fx.getJwksFetchCount()).toBe(0);

    // Helper to build raw unsigned/custom JWS.
    const rawJwt = (
      header: Record<string, unknown>,
      payload: Record<string, unknown>,
      sig = "AAAA",
    ) =>
      `${base64UrlEncode(new TextEncoder().encode(JSON.stringify(header)))}.${base64UrlEncode(
        new TextEncoder().encode(JSON.stringify(payload)),
      )}.${sig}`;

    const nowSec = Math.floor(fx.nowMs() / 1_000);
    const preJwksRejections: string[] = [
      // alg: none
      rawJwt({ alg: "none", kid: fx.es256.kid }, fx.makeClaims()),
      // alg: HS256
      rawJwt({ alg: "HS256", kid: fx.es256.kid }, fx.makeClaims()),
      // Header injections: jwk, jku, x5u, x5c, crit
      await fx.es256.sign(fx.makeClaims(), { jwk: fx.es256.jwk }),
      await fx.es256.sign(fx.makeClaims(), { jku: "https://evil.example/jwks.json" }),
      await fx.es256.sign(fx.makeClaims(), { x5u: "https://evil.example/cert.pem" }),
      await fx.es256.sign(fx.makeClaims(), { x5c: ["MIIB"] }),
      await fx.es256.sign(fx.makeClaims(), { crit: ["exp"] }),
      // Unknown issuer (must reject BEFORE touching JWKS!)
      await fx.es256.sign(fx.makeClaims({ iss: "https://untrusted.example" })),
      // Wrong audience (string and array)
      await fx.es256.sign(fx.makeClaims({ aud: "https://wrong.takoserver.test" })),
      await fx.es256.sign(fx.makeClaims({ aud: ["https://other.example"] })),
      // Expired (>30s past exp)
      await fx.es256.sign(fx.makeClaims({ iat: nowSec - 200, exp: nowSec - 31 })),
      // Future iat (>30s ahead)
      await fx.es256.sign(fx.makeClaims({ iat: nowSec + 35, exp: nowSec + 180 })),
      // TTL > 300s
      await fx.es256.sign(fx.makeClaims({ iat: nowSec, exp: nowSec + 301 })),
      // exp <= iat
      await fx.es256.sign(fx.makeClaims({ iat: nowSec, exp: nowSec })),
      // Future nbf
      await fx.es256.sign(fx.makeClaims({ nbf: nowSec + 45 })),
      // Missing jti / missing sub / oversized sub
      await fx.es256.sign(fx.makeClaims({ jti: "" })),
      await fx.es256.sign(fx.makeClaims({ sub: "" })),
      await fx.es256.sign(fx.makeClaims({ sub: "x".repeat(257) })),
      // Unverified email when requireVerifiedEmail=true
      await fx.es256.sign(fx.makeClaims({ email_verified: false })),
      await fx.es256.sign(fx.makeClaims({ email: undefined })),
    ];

    for (const bad of preJwksRejections) {
      const res = await readJson(await fx.app.fetch(postFederated({ assertion: bad })));
      expect(res.status).toBe(401);
    }
    // None of those invalid tokens should have even triggered a JWKS fetch!
    expect(fx.getJwksFetchCount()).toBe(0);

    // Algorithm confusion (RS256 header referencing ES256 kid) & tampered signature.
    const algConfused = await fx.es256.sign(fx.makeClaims(), { alg: "RS256", kid: fx.es256.kid });
    expect(
      (await readJson(await fx.app.fetch(postFederated({ assertion: algConfused })))).status,
    ).toBe(401);

    const parts = validAssertion.split(".");
    const tamperedPayload = base64UrlEncode(
      new TextEncoder().encode(JSON.stringify(fx.makeClaims({ sub: "evil_hijack" }))),
    );
    const tampered = `${parts[0]}.${tamperedPayload}.${parts[2]}`;
    expect(
      (await readJson(await fx.app.fetch(postFederated({ assertion: tampered })))).status,
    ).toBe(401);
  });

  test("bidirectional Google <-> Federated identity linking converges on exact same principal and personal org", async () => {
    // 1. Google-first -> Federated auto-connect.
    const fx1 = await createFixture();
    const googleDirect = await fx1.accounts.signIn({
      provider: "google",
      method: "oidc",
      assertion: await fx1.signGoogleIdToken({
        sub: "google-sub-alice",
        email: "alice@example.com",
        name: "Alice Direct",
      }),
    });
    const googlePersonal = await fx1.accounts.createPersonalOrganization({
      actor: {
        principalId: googleDirect.principal.id,
        hostPrincipalId: googleDirect.principal.id,
        kind: "session",
        scopes: [],
      },
    });

    // Federated exchange arrives with verified matching email (different casing!).
    const fedAfterGoogle = await readJson(
      await fx1.app.fetch(
        postFederated({
          assertion: await fx1.es256.sign(
            fx1.makeClaims({
              sub: "partner-sub-alice",
              email: "Alice@Example.com",
              email_verified: true,
            }),
          ),
        }),
      ),
    );
    expect(fedAfterGoogle.status).toBe(200);
    expect(fedAfterGoogle.body.session.actor).toBe(googleDirect.principal.id);
    expect(fedAfterGoogle.body.organizationId).toBe(googlePersonal.organization.id);
    expect(await fx1.sql.query("SELECT id FROM principals")).toHaveLength(1);
    expect(await fx1.sql.query("SELECT id FROM orgs")).toHaveLength(1);

    // 2. Federated-first -> Direct Google sign-in -> Federated repeat.
    const fx2 = await createFixture();
    const fedFirst = await readJson(
      await fx2.app.fetch(
        postFederated({
          assertion: await fx2.es256.sign(
            fx2.makeClaims({
              sub: "partner-sub-carol",
              email: "carol@example.com",
              email_verified: true,
              name: "Carol Fed",
            }),
          ),
        }),
      ),
    );
    expect(fedFirst.status).toBe(200);
    const fedPrincipalId = fedFirst.body.session.actor as string;
    const fedOrgId = fedFirst.body.organizationId as string;

    // Later, Carol signs into api.takoserver.com directly with Google.
    const googleLater = await fx2.accounts.signIn({
      provider: "google",
      method: "oidc",
      assertion: await fx2.signGoogleIdToken({
        sub: "google-sub-carol-real",
        email: "carol@example.com",
        name: "Carol Direct",
      }),
    });
    expect(googleLater.principal.id).toBe(fedPrincipalId);
    const carolOrgs = await fx2.accounts.organizations(googleLater.principal.id);
    expect(carolOrgs).toHaveLength(1);
    expect(carolOrgs[0]?.id).toBe(fedOrgId);

    // A third Federated exchange still resolves the exact same principal and org.
    const fedThird = await readJson(
      await fx2.app.fetch(
        postFederated({
          assertion: await fx2.es256.sign(
            fx2.makeClaims({
              sub: "partner-sub-carol",
              email: "carol@example.com",
              email_verified: true,
            }),
          ),
        }),
      ),
    );
    expect(fedThird.status).toBe(200);
    expect(fedThird.body.session.actor).toBe(fedPrincipalId);
    expect(fedThird.body.organizationId).toBe(fedOrgId);
    expect(await fx2.sql.query("SELECT id FROM principals")).toHaveLength(1);
    expect(await fx2.sql.query("SELECT id FROM orgs")).toHaveLength(1);
  });

  test("unverified email when requireVerifiedEmail=false never links to existing Google principal", async () => {
    const issuers = parseFederatedLoginIssuers(
      JSON.stringify([
        {
          issuer: FEDERATED_ISSUER,
          jwksUrl: FEDERATED_JWKS_URL,
          audience: FEDERATED_AUDIENCE,
          requireVerifiedEmail: false,
        },
      ]),
    );
    const fx = await createFixture({ issuers });
    const victim = await fx.accounts.signIn({
      provider: "google",
      method: "oidc",
      assertion: await fx.signGoogleIdToken({
        sub: "google-sub-victim",
        email: "victim@example.com",
        name: "Victim",
      }),
    });
    const victimOrg = await fx.accounts.createPersonalOrganization({
      actor: {
        principalId: victim.principal.id,
        hostPrincipalId: victim.principal.id,
        kind: "session",
        scopes: [],
      },
    });

    const unverifiedRes = await readJson(
      await fx.app.fetch(
        postFederated({
          assertion: await fx.es256.sign(
            fx.makeClaims({
              sub: "unverified-caller-sub",
              email: "victim@example.com",
              email_verified: false,
            }),
          ),
        }),
      ),
    );
    expect(unverifiedRes.status).toBe(200);
    expect(unverifiedRes.body.session.actor).not.toBe(victim.principal.id);
    expect(unverifiedRes.body.organizationId).not.toBe(victimOrg.organization.id);
  });

  test("handles JWKS rotation, enforces forced-refresh cooldown, coalesces concurrent fetches with credentials: omit, and rejects oversized/redirect JWKS", async () => {
    let observedCredentials: RequestCredentials | undefined;
    const fx = await createFixture();
    // 1. Warm the JWKS cache with key 1.
    const r1 = await readJson(
      await fx.app.fetch(postFederated({ assertion: await fx.es256.sign(fx.makeClaims()) })),
    );
    expect(r1.status).toBe(200);
    expect(fx.getJwksFetchCount()).toBe(1);

    // 2. Rotate to a brand new ES256 key; next exchange forces 1 refresh and succeeds.
    const rotated = await createEs256Signer("partner-es256-k2");
    fx.setActiveJwksKeys([rotated.jwk]);
    const r2 = await readJson(
      await fx.app.fetch(postFederated({ assertion: await rotated.sign(fx.makeClaims()) })),
    );
    expect(r2.status).toBe(200);
    expect(fx.getJwksFetchCount()).toBe(2);

    // 3. Repeated unknown-kid probes during the 30s forced-refresh cooldown make ZERO extra fetches!
    const unknown1 = await createEs256Signer("unknown-kid-999");
    const unknown2 = await createEs256Signer("unknown-kid-1000");
    for (const signer of [unknown1, unknown2, unknown1]) {
      const probe = await readJson(
        await fx.app.fetch(postFederated({ assertion: await signer.sign(fx.makeClaims()) })),
      );
      expect(probe.status).toBe(401);
    }
    expect(fx.getJwksFetchCount()).toBe(2);

    // 4. After advancing past the 30s cooldown, a single forced refresh is allowed again,
    //    and immediate follow-up unknown-kid probes are throttled again.
    fx.setTime("2026-12-10T12:00:31.000Z");
    const postCooldown = await readJson(
      await fx.app.fetch(postFederated({ assertion: await unknown1.sign(fx.makeClaims()) })),
    );
    expect(postCooldown.status).toBe(401);
    expect(fx.getJwksFetchCount()).toBe(3);

    const throttledAgain = await readJson(
      await fx.app.fetch(postFederated({ assertion: await unknown2.sign(fx.makeClaims()) })),
    );
    expect(throttledAgain.status).toBe(401);
    expect(fx.getJwksFetchCount()).toBe(3);

    // 5. Concurrent cold-cache verifications coalesce to 1 outbound JWKS fetch with credentials: "omit".
    let releaseJwks!: () => void;
    const jwksGate = new Promise<void>((resolve) => {
      releaseJwks = resolve;
    });
    const concurrentSigner = await createEs256Signer("concurrent-es256-k1");
    const concurrentFx = await createFixture({
      jwksResponder: async (_input, init) => {
        observedCredentials = init?.credentials;
        await jwksGate;
        return Response.json({ keys: [concurrentSigner.jwk] });
      },
    });
    const concurrentAssertions = await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        concurrentSigner.sign(
          concurrentFx.makeClaims({
            sub: `concurrent_user_${index}`,
            email: `concurrent${index}@example.com`,
          }),
        ),
      ),
    );
    const pending = Promise.all(
      concurrentAssertions.map((assertion) =>
        concurrentFx.app.fetch(postFederated({ assertion })).then(readJson),
      ),
    );
    releaseJwks();
    const settled = await pending;
    for (const item of settled) {
      expect(item.status).toBe(200);
    }
    expect(concurrentFx.getJwksFetchCount()).toBe(1);
    expect(observedCredentials).toBe("omit");

    // 6. Redirect JWKS response fails closed with 503.
    const redirectFx = await createFixture({
      jwksResponder: () =>
        new Response(null, { status: 302, headers: { location: "https://127.0.0.1/evil" } }),
    });
    const redirectRes = await readJson(
      await redirectFx.app.fetch(
        postFederated({ assertion: await redirectFx.es256.sign(redirectFx.makeClaims()) }),
      ),
    );
    expect(redirectRes.status).toBe(503);

    // 7. Oversized (>64 KiB) JWKS response fails closed with 503.
    const oversizedFx = await createFixture({
      jwksResponder: () => new Response(" ".repeat(70 * 1024), { status: 200 }),
    });
    const oversizedRes = await readJson(
      await oversizedFx.app.fetch(
        postFederated({ assertion: await oversizedFx.es256.sign(oversizedFx.makeClaims()) }),
      ),
    );
    expect(oversizedRes.status).toBe(503);
  });

  test("honors explicit allowance limit/window without blocking login on 402", async () => {
    const fx = await createFixture();
    // Request smaller utc-month limit -> caps free-tier allowance to $0.75.
    const capped = await readJson(
      await fx.app.fetch(
        postFederated({
          assertion: await fx.es256.sign(
            fx.makeClaims({ sub: "user_capped", email: "capped@example.com" }),
          ),
          allowance: { limit: "0.75", window: "utc-month" },
        }),
      ),
    );
    expect(capped.status).toBe(200);
    expect(capped.body.allowanceId).toBeString();
    const cappedAllowances = await readJson(
      await fx.app.fetch(
        new Request(`${V1_ROOT}/allowances`, {
          headers: { host: HOST, authorization: `Bearer ${capped.body.credential.token}` },
        }),
      ),
    );
    expect(cappedAllowances.body.items[0].maxAmount).toBe("0.75");

    // Request standing allowance when org only has expiring free credit -> login STILL succeeds
    // with allowanceId: null (anti-laundering standing block preserved, login not broken!).
    const standingFreeOnly = await readJson(
      await fx.app.fetch(
        postFederated({
          assertion: await fx.es256.sign(
            fx.makeClaims({ sub: "user_standing_free", email: "standing@example.com" }),
          ),
          allowance: { limit: "1.00", window: "standing" },
        }),
      ),
    );
    expect(standingFreeOnly.status).toBe(200);
    expect(standingFreeOnly.body.allowanceId).toBeNull();

    // A non-personal org (no expiring free-credit lot) with purchased balance supports
    // opening an explicit standing allowance.
    const cashUser = await fx.accounts.signIn({
      provider: "google",
      method: "oidc",
      assertion: await fx.signGoogleIdToken({
        sub: "google-sub-standing-cash",
        email: "standing-cash@example.com",
        name: "Standing Cash",
      }),
    });
    const cashOrg = await fx.accounts.createOrganization({
      actor: {
        principalId: cashUser.principal.id,
        hostPrincipalId: cashUser.principal.id,
        kind: "session",
        scopes: [],
      },
      name: "Cash Org",
    });
    await fx.ledger.fund({
      organizationId: cashOrg.id,
      amountMicros: 10_000_000, // $10.00 in USD micros
      fundingRef: "test-purchase-standing-1",
      kind: "purchased",
      consumptionClass: "purchased",
    });
    const standingFunded = await readJson(
      await fx.app.fetch(
        postFederated({
          assertion: await fx.es256.sign(
            fx.makeClaims({ sub: "user_standing_cash", email: "standing-cash@example.com" }),
          ),
          allowance: { limit: "5.00", window: "standing" },
        }),
      ),
    );
    expect(standingFunded.status).toBe(200);
    expect(standingFunded.body.organizationId).toBe(cashOrg.id);
    expect(standingFunded.body.allowanceId).toBeString();
    const standingList = await readJson(
      await fx.app.fetch(
        new Request(`${V1_ROOT}/allowances`, {
          headers: { host: HOST, authorization: `Bearer ${standingFunded.body.credential.token}` },
        }),
      ),
    );
    expect(standingList.body.items).toHaveLength(1);
    expect(standingList.body.items[0].maxAmount).toBe("5");
    expect(standingList.body.items[0].windowExpiresAt).toBeNull();

    // Malformed request bodies are rejected 400 before JWKS/jti processing.
    const validAssertion = await fx.es256.sign(
      fx.makeClaims({ sub: "user_bad_req", email: "badreq@example.com" }),
    );
    const badBodies = [
      { assertion: validAssertion, extra: true },
      { assertion: validAssertion, allowance: { limit: "0" } },
      { assertion: validAssertion, allowance: { limit: "-1.00" } },
      { assertion: validAssertion, allowance: { limit: "1.00", window: "weekly" } },
      { assertion: validAssertion, label: "   " },
    ];
    for (const badBody of badBodies) {
      const res = await readJson(await fx.app.fetch(postFederated(badBody)));
      expect(res.status).toBe(400);
    }
    // The valid assertion was NOT burned by the rejected 400 requests!
    const validAfterBadBodies = await readJson(
      await fx.app.fetch(postFederated({ assertion: validAssertion })),
    );
    expect(validAfterBadBodies.status).toBe(200);
  });

  test("cold-cache unknown kid fetches JWKS only once and respects shared_principal_bindings when present", async () => {
    const fx = await createFixture();
    const unknown = await createEs256Signer("cold-unknown-kid");
    const res = await readJson(
      await fx.app.fetch(postFederated({ assertion: await unknown.sign(fx.makeClaims()) })),
    );
    expect(res.status).toBe(401);
    expect(fx.getJwksFetchCount()).toBe(1);

    // Seed an existing Google principal + personal org, plus an active shared_principal_bindings row.
    const existing = await fx.accounts.signIn({
      provider: "google",
      method: "oidc",
      assertion: await fx.signGoogleIdToken({
        sub: "google-sub-shared-bound",
        email: "original@example.com",
        name: "Shared Bound",
      }),
    });
    const org = await fx.accounts.createPersonalOrganization({
      actor: {
        principalId: existing.principal.id,
        hostPrincipalId: existing.principal.id,
        kind: "session",
        scopes: [],
      },
    });
    await fx.sql.run(
      `CREATE TABLE IF NOT EXISTS shared_principal_bindings (
         binding_ref TEXT PRIMARY KEY,
         issuer TEXT NOT NULL,
         subject TEXT NOT NULL,
         principal_id TEXT NOT NULL,
         state TEXT NOT NULL
       )`,
    );
    await fx.sql.run(
      `INSERT INTO shared_principal_bindings (binding_ref, issuer, subject, principal_id, state)
       VALUES ('bnd_1', ?, 'partner-shared-sub-1', ?, 'active')`,
      [FEDERATED_ISSUER, existing.principal.id],
    );

    const linked = await readJson(
      await fx.app.fetch(
        postFederated({
          assertion: await fx.es256.sign(
            fx.makeClaims({
              sub: "partner-shared-sub-1",
              email: "different-verified@example.com",
              email_verified: true,
            }),
          ),
        }),
      ),
    );
    expect(linked.status).toBe(200);
    expect(linked.body.session.actor).toBe(existing.principal.id);
    expect(linked.body.organizationId).toBe(org.organization.id);

    // P2-1: Once that shared_principal_bindings row is retired, fail closed with 403
    // even though federated-subject:<hash> was previously cached in the journal!
    await fx.sql.run(
      "UPDATE shared_principal_bindings SET state = 'retired' WHERE binding_ref = 'bnd_1'",
    );
    const afterRetire = await readJson(
      await fx.app.fetch(
        postFederated({
          assertion: await fx.es256.sign(
            fx.makeClaims({
              sub: "partner-shared-sub-1",
              email: "different-verified@example.com",
              email_verified: true,
            }),
          ),
        }),
      ),
    );
    expect(afterRetire.status).toBe(403);
    expect(afterRetire.body.type).toBe("https://takoform.com/v1/problems/forbidden");
  });

  test("rejects zero-padded <2048-bit RSA JWK and zero-padded RSA exponent", async () => {
    const weakRsaPair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 1024,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const weakPub = await crypto.subtle.exportKey("jwk", weakRsaPair.publicKey);
    const rawModulus = Buffer.from(must(weakPub.n, "weak n"), "base64url");
    expect(rawModulus.byteLength).toBe(128);
    // Pad 1024-bit modulus with 128 leading 0x00 bytes to attempt a 256-byte length bypass.
    const paddedModulus = new Uint8Array(256);
    paddedModulus.set(rawModulus, 128);
    const paddedN = base64UrlEncode(paddedModulus);
    const validE = must(weakPub.e, "weak e");
    const paddedExponent = base64UrlEncode(new Uint8Array([0x00, 0x01, 0x00, 0x01]));
    const weakKid = "weak-padded-rsa-k1";

    const fx = await createFixture({
      jwksResponder: () =>
        Response.json({
          keys: [
            { kty: "RSA", kid: weakKid, alg: "RS256", use: "sig", n: paddedN, e: validE },
            {
              kty: "RSA",
              kid: "padded-exp-k1",
              alg: "RS256",
              use: "sig",
              n: base64UrlEncode(new Uint8Array([0x80, ...new Uint8Array(255)])),
              e: paddedExponent,
            },
          ],
        }),
    });
    const header = base64UrlEncode(
      new TextEncoder().encode(JSON.stringify({ alg: "RS256", typ: "JWT", kid: weakKid })),
    );
    const body = base64UrlEncode(new TextEncoder().encode(JSON.stringify(fx.makeClaims())));
    const sig = new Uint8Array(
      await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        weakRsaPair.privateKey,
        new TextEncoder().encode(`${header}.${body}`),
      ),
    );
    // Pad signature to 256 bytes too so rejection specifically proves JWK modulus validation.
    const paddedSig = new Uint8Array(256);
    paddedSig.set(sig, 128);
    const res = await readJson(
      await fx.app.fetch(
        postFederated({ assertion: `${header}.${body}.${base64UrlEncode(paddedSig)}` }),
      ),
    );
    // JWKS contained zero valid supported signing keys -> fails closed with 503.
    expect(res.status).toBe(503);
  });

  test("does not auto-link github principals, does not promote federated principals on non-oidc sign-in, and serializes concurrent multi-issuer first logins for the same verified email", async () => {
    // 1. Existing GitHub principal with the same email is NOT auto-linked.
    const fxGithub = await createFixture();
    await fxGithub.sql.run(
      `INSERT INTO principals (id, provider, provider_subject, email, display_name, created_at)
       VALUES ('prn_github_1', 'github', 'gh-12345', 'shared@example.com', 'GitHub User', '2026-12-01T00:00:00.000Z')`,
    );
    const fedRes = await readJson(
      await fxGithub.app.fetch(
        postFederated({
          assertion: await fxGithub.es256.sign(
            fxGithub.makeClaims({
              sub: "partner-sub-shared",
              email: "shared@example.com",
              email_verified: true,
            }),
          ),
        }),
      ),
    );
    expect(fedRes.status).toBe(200);
    expect(fedRes.body.session.actor).not.toBe("prn_github_1");

    // 2. Non-OIDC operator-assertion sign-in on provider='google' does NOT promote a federated: principal.
    const dbNonOidc = migratedDatabase();
    const sqlNonOidc = createSqliteSql(dbNonOidc);
    await applyTakoformV1Schema(sqlNonOidc);
    const fixedClock = () => new Date("2026-12-10T12:00:00.000Z");
    await sqlNonOidc.run(
      `INSERT INTO principals (id, provider, provider_subject, email, display_name, created_at)
       VALUES ('prn_fed_only', 'google', 'federated:abc123', 'promo@example.com', 'Fed User', '2026-12-10T00:00:00.000Z')`,
    );
    const accountsNonOidc = createAccounts({
      sql: sqlNonOidc,
      clock: fixedClock,
      identity: {
        async verify() {
          return {
            providerSubject: "operator-google-sub-999",
            email: "promo@example.com",
            displayName: "Operator Asserted",
          };
        },
      },
    });
    const operatorSignIn = await accountsNonOidc.signIn({
      provider: "google",
      method: "operator-assertion",
      assertion: "op-token",
    });
    expect(operatorSignIn.principal.id).not.toBe("prn_fed_only");
    const fedRowStillIntact = await sqlNonOidc.query(
      "SELECT provider_subject FROM principals WHERE id = 'prn_fed_only'",
    );
    expect(fedRowStillIntact[0]?.provider_subject).toBe("federated:abc123");

    // 3. Concurrent first-time federated logins from TWO DIFFERENT issuers with the exact
    //    same verified email converge on 1 principal and 1 personal organization!
    const issuerA = "https://idp-a.partner.example";
    const issuerB = "https://idp-b.partner.example";
    const jwksUrlA = `${issuerA}/.well-known/jwks.json`;
    const jwksUrlB = `${issuerB}/.well-known/jwks.json`;
    const signerA = await createEs256Signer("issuer-a-k1");
    const signerB = await createEs256Signer("issuer-b-k1");
    const multiIssuers = parseFederatedLoginIssuers(
      JSON.stringify([
        { issuer: issuerA, jwksUrl: jwksUrlA, audience: FEDERATED_AUDIENCE },
        { issuer: issuerB, jwksUrl: jwksUrlB, audience: FEDERATED_AUDIENCE },
      ]),
    );
    const fxMulti = await createFixture({
      issuers: multiIssuers,
      jwksResponder: (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === jwksUrlA) return Response.json({ keys: [signerA.jwk] });
        if (url === jwksUrlB) return Response.json({ keys: [signerB.jwk] });
        return new Response("not found", { status: 404 });
      },
    });
    const [assertionA, assertionB] = await Promise.all([
      signerA.sign(
        fxMulti.makeClaims({
          iss: issuerA,
          sub: "sub-from-issuer-a",
          email: "race@example.com",
          email_verified: true,
          name: "Race User A",
        }),
      ),
      signerB.sign(
        fxMulti.makeClaims({
          iss: issuerB,
          sub: "sub-from-issuer-b",
          email: "RACE@EXAMPLE.COM",
          email_verified: true,
          name: "Race User B",
        }),
      ),
    ]);
    const [resA, resB] = await Promise.all([
      fxMulti.app.fetch(postFederated({ assertion: assertionA })).then(readJson),
      fxMulti.app.fetch(postFederated({ assertion: assertionB })).then(readJson),
    ]);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    expect(resA.body.session.actor).toBe(resB.body.session.actor);
    expect(resA.body.organizationId).toBe(resB.body.organizationId);
    expect(await fxMulti.sql.query("SELECT id FROM principals")).toHaveLength(1);
    expect(await fxMulti.sql.query("SELECT id FROM orgs")).toHaveLength(1);
  });
});
