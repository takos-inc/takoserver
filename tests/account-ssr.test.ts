import { describe, expect, test } from "bun:test";
import pricing from "../config/shared-hosted-pricing.json";
import { sanitizeReturnTo } from "../src/account-ssr.ts";
import { buildApp } from "../src/app.ts";
import { type BillingConfig, parseBillingConfig } from "../src/billing-config.ts";
import { createGoogleIdentity } from "../src/google-identity.ts";
import { createCanonicalHostedBillingComposition } from "../src/hosted-billing-composition.ts";
import { verifyHostedBillingFinancialRealm } from "../src/hosted-billing-realm.ts";
import { compilePricingAuthoring, parseHostedPricing } from "../src/hosted-pricing.ts";
import { resolveIdentity } from "../src/identity-setup.ts";
import { base64UrlEncode } from "../src/json.ts";
import { createLedger } from "../src/ledger.ts";
import { createMemoryObjectStore } from "../src/objects-mem.ts";
import { signOperatorAssertion } from "../src/operator-key.ts";
import { createOrgTopUps } from "../src/org-top-up.ts";
import { resolveValidatedBillingReturnBase } from "../src/payment-settings.ts";
import { resolvePayment } from "../src/payment-setup.ts";
import { requestAuthorization } from "../src/request-authorization.ts";
import { createSqliteSql } from "../src/sql-sqlite.ts";
import {
  createStripeBillingClient,
  createStripeBillingPortal,
} from "../src/stripe-billing-client.ts";
import { claimFreshStripeModeRealm } from "../src/stripe-mode-realm.ts";
import {
  createStripeClient,
  validateBillingPortalSessionUrl,
  validateStripeCheckoutSessionUrl,
} from "../src/stripe-settlement.ts";
import { parseTakoformV1ApplicationConfig } from "../src/takoform-v1/config.ts";
import { EDGE_FORM_URLS, EDGE_METER_URLS } from "../src/takoform-v1/edge-catalog.ts";
import { TAKOFORM_V1_PAYMENT_METHODS } from "../src/takoform-v1/payment-rails.ts";
import { applyTakoformV1Schema } from "../src/takoform-v1/schema.ts";
import { createTakosIdIdentity } from "../src/takos-id-identity.ts";
import { migratedDatabase } from "./helpers/migrated-database.ts";
import { TEST_TAKOFORM_V2_CONFIG } from "./helpers/takoform-v2-config.ts";

const ORIGIN = "https://api.takoserver.test";
const HOST = new URL(ORIGIN).host;
const V1_ROOT = `${ORIGIN}/takoform/v1`;
const V1_CURSOR_KEY = Buffer.alloc(32, 0x42).toString("base64url");

const EXPECTED_CSP =
  "default-src 'none'; style-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
const EXPECTED_ACCOUNT_BILLING_CSP =
  "default-src 'none'; style-src 'self'; img-src 'self' data:; form-action 'self' https://checkout.stripe.com https://billing.stripe.com; base-uri 'none'; frame-ancestors 'none'";

const parsedBillingConfig = parseBillingConfig(
  JSON.stringify({
    schemaVersion: 1,
    revision: "account-ssr-test-r1",
    effectiveAt: "2026-10-01T00:00:00.000Z",
    currency: "USD",
    holdTtlSeconds: 86_400,
    freeIncludedMinor: 0,
    purchaseCreditExpiry: { kind: "none" },
    plans: {},
    meters: {},
  }),
);
if (!parsedBillingConfig) throw new Error("billing fixture config was disabled");
const billingConfig: BillingConfig = parsedBillingConfig;

function v1Config(extra: Record<string, unknown> = {}) {
  const parsed = parseTakoformV1ApplicationConfig(
    JSON.stringify({
      enableSettlement: true,
      termsUrl: "https://takoserver.test/terms",
      publicForms: true,
      publicOfferings: true,
      usageDelayLimitSeconds: 0,
      ...extra,
    }),
    { TAKOSERVER_TAKOFORM_V1_CURSOR_KEY: V1_CURSOR_KEY },
  );
  if (!parsed) throw new Error("v1 config failed");
  return parsed;
}

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) throw new Error(`missing ${label}`);
  return value;
}

function assertStrictSsrHeaders(response: Response, expectedCsp = EXPECTED_CSP): void {
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-frame-options")).toBe("DENY");
  expect(response.headers.get("content-security-policy")).toBe(expectedCsp);
  expect(response.headers.get("referrer-policy")).toBe("same-origin");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("access-control-allow-origin")).toBeNull();
  expect(response.headers.get("access-control-allow-credentials")).toBeNull();
}

function assertZeroJsZeroInlineStyle(html: string): void {
  expect(html).not.toContain("<script");
  expect(html).not.toContain("<style");
  expect(html).not.toMatch(/\sstyle=/iu);
}

function extractSetCookiePair(response: Response, name: string): string {
  const raw = response.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
  if (!raw) throw new Error(`missing Set-Cookie for ${name}`);
  return raw.split(";", 1)[0] ?? "";
}

function extractFormInput(html: string, formAction: string, inputName: string): string {
  const escapedAction = formAction.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const formMatch = new RegExp(
    `<form[^>]*method="post"[^>]*action="${escapedAction}"[^>]*>([\\s\\S]*?)</form>`,
    "u",
  ).exec(html);
  if (!formMatch?.[1]) throw new Error(`missing POST form action=${formAction}`);
  const inputMatch = new RegExp(`<input[^>]*name="${inputName}"[^>]*value="([^"]*)"`, "u").exec(
    formMatch[1],
  );
  if (!inputMatch?.[1]) throw new Error(`missing input ${inputName} in form ${formAction}`);
  return inputMatch[1]
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'");
}

function formPost(
  path: string,
  fields: Record<string, string>,
  extraHeaders: Record<string, string> = {},
): Request {
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: {
      host: HOST,
      origin: ORIGIN,
      "sec-fetch-site": "same-origin",
      "content-type": "application/x-www-form-urlencoded",
      ...extraHeaders,
    },
    body: new URLSearchParams(fields).toString(),
  });
}

async function createOperatorFixture(
  options: {
    readonly stripeFetch?: (request: Request) => Promise<Response>;
    readonly disableBilling?: boolean;
    readonly v1Extra?: Record<string, unknown>;
    readonly clock?: () => Date;
  } = {},
) {
  const db = migratedDatabase();
  const sql = createSqliteSql(db);
  await claimFreshStripeModeRealm(sql, "test");
  await applyTakoformV1Schema(sql);
  const clock = options.clock ?? (() => new Date());

  const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const privateJwk = JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));
  const identity = resolveIdentity({
    operatorPublicKeyJwk: { kty: "OKP", crv: "Ed25519", x: String(publicJwk.x) },
    operatorAudience: ORIGIN,
    clock,
  });

  const stripeRequests: { method: string; url: string; body: string }[] = [];
  const defaultStripeFetch = async (request: Request): Promise<Response> => {
    const body = request.method === "POST" ? await request.text() : "";
    stripeRequests.push({ method: request.method, url: request.url, body });
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname.startsWith("/v1/customers/")) {
      const id = url.pathname.slice("/v1/customers/".length);
      return Response.json({
        id,
        object: "customer",
        livemode: false,
        deleted: false,
        metadata: {},
      });
    }
    if (request.method === "POST" && url.pathname === "/v1/checkout/sessions") {
      return Response.json({
        id: "cs_test_topup_1",
        livemode: false,
        url: "https://checkout.stripe.com/c/pay/cs_test_topup_1",
      });
    }
    if (request.method === "POST" && url.pathname === "/v1/billing_portal/sessions") {
      const form = new URLSearchParams(body);
      return Response.json({
        id: "bps_test_portal_1",
        object: "billing_portal.session",
        livemode: false,
        customer: form.get("customer"),
        return_url: form.get("return_url"),
        url: "https://billing.stripe.com/p/session/test_portal_1",
      });
    }
    return new Response("", { status: 404 });
  };

  // Console-less payment setup: consoleOrigin is deliberately omitted!
  const payment = options.disableBilling
    ? {}
    : resolvePayment({
        stripeSecretKey: "sk_test_consoleless_account_ssr",
        publicOrigin: ORIGIN,
        fetch: options.stripeFetch ?? defaultStripeFetch,
      });

  const app = buildApp({
    sql,
    clock,
    objects: createMemoryObjectStore(),
    identity: identity.verifier,
    identityProviders: identity.providers,
    settlement: payment.settlement ?? {
      async verify(): Promise<never> {
        throw new Error("not configured");
      },
    },
    ...(payment.checkout ? { checkout: payment.checkout } : {}),
    ...(payment.billingPortal ? { billingPortal: payment.billingPortal } : {}),
    billingConfig,
    publicOrigin: ORIGIN,
    // consoleOrigin deliberately undefined!
    forms: [],
    hostForms: [],
    offerings: [],
    v2: TEST_TAKOFORM_V2_CONFIG,
    v1: v1Config(options.v1Extra),
    v1PricingConfig: pricing,
    v1SimulateMissingBackends: true,
  });

  const signAssertion = async (subject: string, email = `${subject}@example.test`) =>
    signOperatorAssertion({
      privateJwk,
      claims: {
        purpose: "sign-in",
        aud: ORIGIN,
        provider: "google",
        subject,
        email,
        displayName: `User ${subject}`,
      },
      nowSeconds: Math.floor(Date.now() / 1_000),
      lifetimeSeconds: 300,
    });

  const signInThroughSsr = async (
    subject: string,
    returnTo = "/account",
  ): Promise<{ cookie: string; redirectLocation: string }> => {
    const getRes = await app.fetch(
      new Request(`${ORIGIN}/account/signin?returnTo=${encodeURIComponent(returnTo)}`, {
        headers: { host: HOST, "sec-fetch-site": "none" },
      }),
    );
    expect(getRes.status).toBe(200);
    assertStrictSsrHeaders(getRes);
    const getHtml = await getRes.text();
    expect(getHtml).not.toContain("<script");
    const rawCsrfCookie = must(
      getRes.headers.getSetCookie().find((c) => c.startsWith("__Host-takoserver_signin_csrf=")),
      "signin csrf Set-Cookie",
    );
    expect(rawCsrfCookie).toContain("Path=/");
    expect(rawCsrfCookie).toContain("Secure");
    const csrfCookie = extractSetCookiePair(getRes, "__Host-takoserver_signin_csrf");
    const csrf = extractFormInput(getHtml, "/account/signin", "csrf");
    const assertion = await signAssertion(subject);
    const postRes = await app.fetch(
      formPost(
        "/account/signin",
        { provider: "google", assertion, returnTo, csrf },
        { cookie: csrfCookie },
      ),
    );
    expect(postRes.status).toBe(303);
    assertStrictSsrHeaders(postRes);
    const cookie = extractSetCookiePair(postRes, "__Host-takoserver_session");
    return { cookie, redirectLocation: postRes.headers.get("location") ?? "" };
  };

  return { db, sql, app, stripeRequests, signAssertion, signInThroughSsr };
}

describe("Account SSR surface (console-less api.takoserver.com)", () => {
  test("advertises endpoints.account on /.well-known/takoserver and keeps CORS off SSR routes", async () => {
    const f = await createOperatorFixture();
    try {
      const discovery = await f.app.fetch(new Request(`${ORIGIN}/.well-known/takoserver`));
      expect(discovery.status).toBe(200);
      const body = (await discovery.json()) as { endpoints: Record<string, string> };
      expect(body.endpoints.account).toBe(`${ORIGIN}/account`);
      expect(body.endpoints).not.toHaveProperty("console");

      // OPTIONS on /account must NOT return 204 with Access-Control-Allow-Origin: *
      const opt = await f.app.fetch(
        new Request(`${ORIGIN}/account`, {
          method: "OPTIONS",
          headers: { origin: "https://evil.example" },
        }),
      );
      expect(opt.status).toBe(405);
      assertStrictSsrHeaders(opt);
    } finally {
      f.db.close();
    }
  });

  test("complete CLI device login -> 303 /account/signin -> operator assertion -> approve -> valid v1 token -> revoke & revoke-all", async () => {
    const f = await createOperatorFixture();
    try {
      // 1. CLI starts device login
      const start1 = await f.app.fetch(
        new Request(`${V1_ROOT}/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ clientName: "CLI Laptop 1" }),
        }),
      );
      expect(start1.status).toBe(202);
      const login1 = (await start1.json()) as {
        id: string;
        userCode: string;
        pollSecret: string;
        verificationUrl: string;
      };
      const approveUrl1 = `${login1.verificationUrl}?userCode=${encodeURIComponent(login1.userCode)}`;

      // 2. Unauthenticated browser hits /takoform/v1/login/approve -> 303 to /account/signin?returnTo=...
      const unauthApprove = await f.app.fetch(
        new Request(approveUrl1, { headers: { host: HOST } }),
      );
      expect(unauthApprove.status).toBe(303);
      expect(unauthApprove.headers.get("cache-control")).toBe("no-store");
      const signInLoc = unauthApprove.headers.get("location") ?? "";
      expect(signInLoc).toBe(
        `/account/signin?returnTo=${encodeURIComponent(`/takoform/v1/login/approve?userCode=${login1.userCode}`)}`,
      );

      // 3. Sign in via operator assertion through /account/signin
      const returnTo = must(new URL(signInLoc, ORIGIN).searchParams.get("returnTo"), "returnTo");
      const { cookie, redirectLocation } = await f.signInThroughSsr("alice", returnTo);
      expect(redirectLocation).toBe(`/takoform/v1/login/approve?userCode=${login1.userCode}`);

      // 4. Sign-in auto-creates Alice's personal organization; Alice can also create an additional organization via POST /account/organizations
      const firstAccount = await f.app.fetch(
        new Request(`${ORIGIN}/account`, { headers: { host: HOST, cookie } }),
      );
      expect(firstAccount.status).toBe(200);
      assertStrictSsrHeaders(firstAccount, EXPECTED_ACCOUNT_BILLING_CSP);
      const firstHtml = await firstAccount.text();
      expect(firstHtml).toContain("alice@example.test");
      expect(firstHtml).toContain("User alice");
      const createOrgCsrf = extractFormInput(firstHtml, "/account/organizations", "csrf");

      const createdOrgRes = await f.app.fetch(
        formPost(
          "/account/organizations",
          { name: "Alice Cloud", csrf: createOrgCsrf },
          { cookie },
        ),
      );
      expect(createdOrgRes.status).toBe(303);
      assertStrictSsrHeaders(createdOrgRes);
      const createdOrgLoc = createdOrgRes.headers.get("location") ?? "";
      const orgId = must(new URL(createdOrgLoc, ORIGIN).searchParams.get("org"), "orgId");
      expect(orgId).toStartWith("org_");

      // 5. Return to /takoform/v1/login/approve with session cookie and approve login1 for Alice Cloud
      const approvePage = await f.app.fetch(
        new Request(`${ORIGIN}${redirectLocation}&organizationId=${encodeURIComponent(orgId)}`, {
          headers: { host: HOST, cookie },
        }),
      );
      expect(approvePage.status).toBe(200);
      const approveHtml = await approvePage.text();
      expect(approveHtml).toContain("CLI Laptop 1");
      const approvalCsrf = extractFormInput(approveHtml, "/takoform/v1/login/approve", "csrf");

      const approved = await f.app.fetch(
        formPost(
          "/takoform/v1/login/approve",
          {
            userCode: login1.userCode,
            organizationId: orgId,
            csrf: approvalCsrf,
            decision: "approve",
          },
          { cookie },
        ),
      );
      expect(approved.status).toBe(200);

      // 6. CLI polls and receives valid v1 bearer token
      const poll1 = await f.app.fetch(
        new Request(`${V1_ROOT}/login/${login1.id}/poll`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ pollSecret: login1.pollSecret }),
        }),
      );
      expect(poll1.status).toBe(200);
      const issued1 = (await poll1.json()) as {
        credential: { scheme: string; token: string };
        session: { id: string };
      };
      expect(issued1.credential.scheme).toBe("Bearer");
      expect(typeof issued1.credential.token).toBe("string");
      expect(
        (
          await f.app.fetch(
            new Request(`${V1_ROOT}/me`, {
              headers: { authorization: `Bearer ${issued1.credential.token}` },
            }),
          )
        ).status,
      ).toBe(200);

      // Issue a second CLI session so we can test both single revoke and revoke-all
      const start2 = await f.app.fetch(
        new Request(`${V1_ROOT}/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ clientName: "CLI Laptop 2" }),
        }),
      );
      const login2 = (await start2.json()) as {
        id: string;
        userCode: string;
        pollSecret: string;
        verificationUrl: string;
      };
      const approvePage2 = await f.app.fetch(
        new Request(
          `${login2.verificationUrl}?userCode=${login2.userCode}&organizationId=${orgId}`,
          {
            headers: { host: HOST, cookie },
          },
        ),
      );
      const approveHtml2 = await approvePage2.text();
      const approvalCsrf2 = extractFormInput(approveHtml2, "/takoform/v1/login/approve", "csrf");
      expect(
        (
          await f.app.fetch(
            formPost(
              "/takoform/v1/login/approve",
              {
                userCode: login2.userCode,
                organizationId: orgId,
                csrf: approvalCsrf2,
                decision: "approve",
              },
              { cookie },
            ),
          )
        ).status,
      ).toBe(200);
      const poll2 = await f.app.fetch(
        new Request(`${V1_ROOT}/login/${login2.id}/poll`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ pollSecret: login2.pollSecret }),
        }),
      );
      const issued2 = (await poll2.json()) as {
        credential: { scheme: string; token: string };
        session: { id: string };
      };

      // 7. Create a legacy org API key via /v1/organizations/:id/api-keys
      const sessionToken = cookie.slice("__Host-takoserver_session=".length);
      const createdKeyRes = await f.app.fetch(
        new Request(`${ORIGIN}/v1/organizations/${orgId}/api-keys`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${sessionToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            name: "legacy-ci-key",
            scopes: ["wallet:read"],
            expiresInSeconds: 3600,
          }),
        }),
      );
      expect(createdKeyRes.status).toBe(201);
      const createdKey = (await createdKeyRes.json()) as {
        apiKey: { id: string };
        secret: string;
      };

      // 8. Load GET /account?org=... -> verify org, sessions, legacy API key, and wallet balance appear
      const accountRes = await f.app.fetch(
        new Request(`${ORIGIN}/account?org=${encodeURIComponent(orgId)}`, {
          headers: { host: HOST, cookie },
        }),
      );
      expect(accountRes.status).toBe(200);
      assertStrictSsrHeaders(accountRes, EXPECTED_ACCOUNT_BILLING_CSP);
      const accountHtml = await accountRes.text();
      expect(accountHtml).toContain("Alice Cloud");
      expect(accountHtml).toContain("CLI Laptop 1");
      expect(accountHtml).toContain("CLI Laptop 2");
      expect(accountHtml).toContain(issued1.session.id);
      expect(accountHtml).toContain("legacy-ci-key");
      expect(accountHtml).toContain(createdKey.apiKey.id);
      expect(accountHtml).toContain("$0.00 USD");

      // 9. Revoke session 1 via POST /account/sessions/revoke
      const revokeOneCsrf = extractFormInput(accountHtml, "/account/sessions/revoke", "csrf");
      const revoked1 = await f.app.fetch(
        formPost(
          "/account/sessions/revoke",
          { organizationId: orgId, sessionId: issued1.session.id, csrf: revokeOneCsrf },
          { cookie },
        ),
      );
      expect(revoked1.status).toBe(303);
      assertStrictSsrHeaders(revoked1);
      // Session 1 immediately invalidated; session 2 still works!
      expect(
        (
          await f.app.fetch(
            new Request(`${V1_ROOT}/me`, {
              headers: { authorization: `Bearer ${issued1.credential.token}` },
            }),
          )
        ).status,
      ).toBe(401);
      expect(
        (
          await f.app.fetch(
            new Request(`${V1_ROOT}/me`, {
              headers: { authorization: `Bearer ${issued2.credential.token}` },
            }),
          )
        ).status,
      ).toBe(200);

      // 10. Revoke all remaining sessions via POST /account/sessions/revoke-all
      const revokeAllCsrf = extractFormInput(accountHtml, "/account/sessions/revoke-all", "csrf");
      const revokedAll = await f.app.fetch(
        formPost(
          "/account/sessions/revoke-all",
          { organizationId: orgId, csrf: revokeAllCsrf },
          { cookie },
        ),
      );
      expect(revokedAll.status).toBe(303);
      expect(
        (
          await f.app.fetch(
            new Request(`${V1_ROOT}/me`, {
              headers: { authorization: `Bearer ${issued2.credential.token}` },
            }),
          )
        ).status,
      ).toBe(401);

      // 11. Revoke legacy API key via POST /account/api-keys/revoke
      expect(
        (
          await f.app.fetch(
            new Request(`${ORIGIN}/v1/organizations/${orgId}/wallet`, {
              headers: { authorization: `Bearer ${createdKey.secret}` },
            }),
          )
        ).status,
      ).toBe(200);
      const revokeKeyCsrf = extractFormInput(accountHtml, "/account/api-keys/revoke", "csrf");
      const revokedKey = await f.app.fetch(
        formPost(
          "/account/api-keys/revoke",
          { organizationId: orgId, apiKeyId: createdKey.apiKey.id, csrf: revokeKeyCsrf },
          { cookie },
        ),
      );
      expect(revokedKey.status).toBe(303);
      expect(
        (
          await f.app.fetch(
            new Request(`${ORIGIN}/v1/organizations/${orgId}/wallet`, {
              headers: { authorization: `Bearer ${createdKey.secret}` },
            }),
          )
        ).status,
      ).toBe(401);

      // 12. Sign out via POST /account/signout
      const signoutCsrf = extractFormInput(accountHtml, "/account/signout", "csrf");
      const signoutRes = await f.app.fetch(
        formPost("/account/signout", { csrf: signoutCsrf }, { cookie }),
      );
      expect(signoutRes.status).toBe(303);
      assertStrictSsrHeaders(signoutRes);
      expect(signoutRes.headers.get("location")).toBe("/account/signin");
      const clearedCookies = signoutRes.headers.getSetCookie();
      expect(
        clearedCookies.some(
          (c) => c.startsWith("__Host-takoserver_session=;") && c.includes("Max-Age=0"),
        ),
      ).toBe(true);
      expect(
        clearedCookies.some(
          (c) => c.startsWith("__Host-takoserver_shared_session=;") && c.includes("Max-Age=0"),
        ),
      ).toBe(true);

      // Old browser cookie is now rejected -> 303 to /account/signin
      const afterSignout = await f.app.fetch(
        new Request(`${ORIGIN}/account`, { headers: { host: HOST, cookie } }),
      );
      expect(afterSignout.status).toBe(303);
      expect(afterSignout.headers.get("location")).toBe("/account/signin?returnTo=%2Faccount");
    } finally {
      f.db.close();
    }
  });

  test("console-less Stripe Checkout + zero-side-effect GET /account?org=...&checkout=cs_... + POST verify + Stripe Billing Portal", async () => {
    let checkoutOrgId = "";
    const stripeCalls: { method: string; path: string; body: string }[] = [];
    const f = await createOperatorFixture({
      stripeFetch: async (request) => {
        const url = new URL(request.url);
        const body = request.method === "POST" ? await request.text() : "";
        stripeCalls.push({ method: request.method, path: url.pathname, body });
        if (request.method === "GET" && url.pathname === "/v1/customers/cus_test_billing_01") {
          return Response.json({
            id: "cus_test_billing_01",
            object: "customer",
            livemode: false,
            deleted: false,
            metadata: { organizationId: checkoutOrgId },
          });
        }
        if (request.method === "POST" && url.pathname === "/v1/checkout/sessions") {
          return Response.json({
            id: "cs_test_consoleless_25",
            livemode: false,
            url: "https://checkout.stripe.com/c/pay/cs_test_consoleless_25",
          });
        }
        if (
          request.method === "GET" &&
          url.pathname === "/v1/checkout/sessions/cs_test_consoleless_25"
        ) {
          return Response.json({
            id: "cs_test_consoleless_25",
            livemode: false,
            mode: "payment",
            payment_status: "paid",
            amount_total: 2_500,
            currency: "usd",
            metadata: {
              organizationId: checkoutOrgId,
              takoserverPurpose: "wallet_funding",
            },
            payment_intent: {
              livemode: false,
              status: "succeeded",
              latest_charge: {
                livemode: false,
                refunded: false,
                amount_refunded: 0,
                disputed: false,
              },
            },
          });
        }
        if (request.method === "POST" && url.pathname === "/v1/billing_portal/sessions") {
          const form = new URLSearchParams(body);
          return Response.json({
            id: "bps_test_portal_99",
            object: "billing_portal.session",
            livemode: false,
            customer: form.get("customer"),
            return_url: form.get("return_url"),
            url: "https://billing.stripe.com/p/session/test_99",
          });
        }
        return new Response("", { status: 404 });
      },
    });
    try {
      const { cookie } = await f.signInThroughSsr("billing-owner");
      const firstAccount = await f.app.fetch(
        new Request(`${ORIGIN}/account`, { headers: { host: HOST, cookie } }),
      );
      const createOrgCsrf = extractFormInput(
        await firstAccount.text(),
        "/account/organizations",
        "csrf",
      );
      const orgRes = await f.app.fetch(
        formPost(
          "/account/organizations",
          { name: "Billing Org", csrf: createOrgCsrf },
          { cookie },
        ),
      );
      checkoutOrgId = must(
        new URL(orgRes.headers.get("location") ?? "", ORIGIN).searchParams.get("org"),
        "checkoutOrgId",
      );

      // Insert Stripe customer record so Billing Portal button appears
      await f.sql.run(
        "INSERT INTO stripe_billing_customers (org_id, customer_id, created_at) VALUES (?, ?, ?)",
        [checkoutOrgId, "cus_test_billing_01", new Date().toISOString()],
      );

      const accountPage = await f.app.fetch(
        new Request(`${ORIGIN}/account?org=${encodeURIComponent(checkoutOrgId)}`, {
          headers: { host: HOST, cookie },
        }),
      );
      assertStrictSsrHeaders(accountPage, EXPECTED_ACCOUNT_BILLING_CSP);
      const html = await accountPage.text();
      expect(html).toContain("Top up via Stripe Checkout");
      expect(html).toContain("Manage billing in Stripe Portal");

      // 1. Begin console-less Stripe Checkout -> success_url includes org=...&checkout={CHECKOUT_SESSION_ID}
      const checkoutCsrf = extractFormInput(html, "/account/billing/checkout", "csrf");
      const checkoutRes = await f.app.fetch(
        formPost(
          "/account/billing/checkout",
          { organizationId: checkoutOrgId, amountUsd: "25.00", csrf: checkoutCsrf },
          { cookie },
        ),
      );
      expect(checkoutRes.status).toBe(303);
      assertStrictSsrHeaders(checkoutRes);
      expect(checkoutRes.headers.get("location")).toBe(
        "https://checkout.stripe.com/c/pay/cs_test_consoleless_25",
      );
      const checkoutPost = must(
        stripeCalls.find((c) => c.path === "/v1/checkout/sessions"),
        "checkoutPost",
      );
      const sentForm = new URLSearchParams(checkoutPost.body);
      expect(sentForm.get("success_url")).toBe(
        `${ORIGIN}/account?org=${encodeURIComponent(checkoutOrgId)}&checkout={CHECKOUT_SESSION_ID}`,
      );
      expect(sentForm.get("cancel_url")).toBe(
        `${ORIGIN}/account?org=${encodeURIComponent(checkoutOrgId)}&checkout=cancelled`,
      );
      expect(sentForm.get("line_items[0][price_data][unit_amount]")).toBe("2500");

      // 2. Return from Stripe Checkout (cross-site top-level GET navigation): ZERO Stripe calls and ZERO ledger mutation!
      const callsBeforeReturn = stripeCalls.length;
      const returned = await f.app.fetch(
        new Request(
          `${ORIGIN}/account?org=${encodeURIComponent(checkoutOrgId)}&checkout=cs_test_consoleless_25`,
          {
            headers: {
              host: HOST,
              cookie,
              "sec-fetch-site": "cross-site",
              "sec-fetch-mode": "navigate",
              "sec-fetch-dest": "document",
            },
          },
        ),
      );
      expect(returned.status).toBe(200);
      assertStrictSsrHeaders(returned, EXPECTED_ACCOUNT_BILLING_CSP);
      expect(stripeCalls.length).toBe(callsBeforeReturn);
      const returnedHtml = await returned.text();
      expect(returnedHtml).toContain("Available balance: <strong>$0.00 USD</strong>");
      expect(returnedHtml).toContain('action="/account/billing/checkout/verify"');
      const verifyCsrf = extractFormInput(returnedHtml, "/account/billing/checkout/verify", "csrf");
      expect(
        extractFormInput(returnedHtml, "/account/billing/checkout/verify", "checkoutSessionId"),
      ).toBe("cs_test_consoleless_25");

      // 2b. POST /account/billing/checkout/verify credits $25.00 once and redirects with notice=checkout_credited
      const verified = await f.app.fetch(
        formPost(
          "/account/billing/checkout/verify",
          {
            organizationId: checkoutOrgId,
            checkoutSessionId: "cs_test_consoleless_25",
            csrf: verifyCsrf,
          },
          { cookie },
        ),
      );
      expect(verified.status).toBe(303);
      assertStrictSsrHeaders(verified);
      expect(verified.headers.get("location")).toBe(
        `/account?org=${encodeURIComponent(checkoutOrgId)}&notice=checkout_credited`,
      );

      const creditedPage = await f.app.fetch(
        new Request(`${ORIGIN}${verified.headers.get("location")}`, {
          headers: { host: HOST, cookie },
        }),
      );
      expect(creditedPage.status).toBe(200);
      const creditedHtml = await creditedPage.text();
      expect(creditedHtml).toContain("Payment verified and credited to your organization wallet.");
      expect(creditedHtml).toContain("Available balance: <strong>$25.00 USD</strong>");

      // Replay POST verify -> idempotent, balance stays $25.00 USD (not $50.00!)
      const replayed = await f.app.fetch(
        formPost(
          "/account/billing/checkout/verify",
          {
            organizationId: checkoutOrgId,
            checkoutSessionId: "cs_test_consoleless_25",
            csrf: verifyCsrf,
          },
          { cookie },
        ),
      );
      expect(replayed.status).toBe(303);
      const afterReplay = await f.app.fetch(
        new Request(`${ORIGIN}/account?org=${encodeURIComponent(checkoutOrgId)}`, {
          headers: { host: HOST, cookie },
        }),
      );
      expect(await afterReplay.text()).toContain("Available balance: <strong>$25.00 USD</strong>");

      // Cancelled return shows banner
      const cancelled = await f.app.fetch(
        new Request(
          `${ORIGIN}/account?org=${encodeURIComponent(checkoutOrgId)}&checkout=cancelled`,
          {
            headers: { host: HOST, cookie },
          },
        ),
      );
      expect(cancelled.status).toBe(200);
      expect(await cancelled.text()).toContain("Checkout was cancelled.");

      // 3. Open Stripe Billing Portal -> verifies customer binding via GET /v1/customers/ first, then 303!
      const portalCsrf = extractFormInput(html, "/account/billing/portal", "csrf");
      const portalRes = await f.app.fetch(
        formPost(
          "/account/billing/portal",
          { organizationId: checkoutOrgId, csrf: portalCsrf },
          { cookie },
        ),
      );
      expect(portalRes.status).toBe(303);
      assertStrictSsrHeaders(portalRes);
      expect(portalRes.headers.get("location")).toBe(
        "https://billing.stripe.com/p/session/test_99",
      );
      const customerIdx = stripeCalls.findIndex(
        (c) => c.method === "GET" && c.path === "/v1/customers/cus_test_billing_01",
      );
      const portalIdx = stripeCalls.findIndex(
        (c) => c.method === "POST" && c.path === "/v1/billing_portal/sessions",
      );
      expect(customerIdx).toBeGreaterThanOrEqual(0);
      expect(portalIdx).toBeGreaterThan(customerIdx);
      const portalCall = must(stripeCalls[portalIdx], "portalCall");
      const portalForm = new URLSearchParams(portalCall.body);
      expect(portalForm.get("customer")).toBe("cus_test_billing_01");
      expect(portalForm.get("return_url")).toBe(
        `${ORIGIN}/account?org=${encodeURIComponent(checkoutOrgId)}`,
      );
    } finally {
      f.db.close();
    }
  });

  test("Takos ID OIDC PKCE login & callback flow sets session cookie and redirects to returnTo", async () => {
    const db = migratedDatabase();
    const sql = createSqliteSql(db);
    await applyTakoformV1Schema(sql);
    const clock = () => new Date();
    const issuer = "https://id.takos.test";
    const clientId = "takoserver-public";

    // Generate ES256 keypair for stubbed Takos ID issuer
    const keyPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ]);
    const pubJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
    const kid = "takos-id-k1";
    const signIdToken = async () => {
      const header = base64UrlEncode(
        new TextEncoder().encode(JSON.stringify({ alg: "ES256", typ: "JWT", kid })),
      );
      const now = Math.floor(Date.now() / 1000);
      const payload = base64UrlEncode(
        new TextEncoder().encode(
          JSON.stringify({
            iss: issuer,
            aud: clientId,
            sub: "takos-user-42",
            email: "takos-user@example.test",
            email_verified: true,
            name: "Takos User",
            iat: now - 5,
            exp: now + 300,
          }),
        ),
      );
      const sig = new Uint8Array(
        await crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          keyPair.privateKey,
          new TextEncoder().encode(`${header}.${payload}`),
        ),
      );
      return `${header}.${payload}.${base64UrlEncode(sig)}`;
    };

    const tokenCalls: URLSearchParams[] = [];
    const stubFetch = async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      if (url.href === `${issuer}/.well-known/openid-configuration`) {
        return Response.json({ issuer, jwks_uri: `${issuer}/.well-known/jwks.json` });
      }
      if (url.href === `${issuer}/.well-known/jwks.json`) {
        return Response.json({
          keys: [{ ...pubJwk, kid, alg: "ES256", use: "sig" }],
        });
      }
      if (request.method === "POST" && url.href === `${issuer}/oauth/token`) {
        tokenCalls.push(new URLSearchParams(await request.text()));
        return Response.json({ id_token: await signIdToken(), token_type: "Bearer" });
      }
      return new Response("", { status: 404 });
    };

    const verifier = createTakosIdIdentity({ issuer, clientId, clock, fetch: stubFetch });
    const app = buildApp({
      sql,
      clock,
      objects: createMemoryObjectStore(),
      identity: verifier,
      identityProviders: [
        { id: "takos-id", displayName: "Takos ID", method: "oidc", issuer, clientId },
      ],
      settlement: {
        async verify(): Promise<never> {
          throw new Error("not configured");
        },
      },
      publicOrigin: ORIGIN,
      forms: [],
      hostForms: [],
      offerings: [],
      v2: TEST_TAKOFORM_V2_CONFIG,
      oidcFetch: stubFetch,
    });

    try {
      const signInPage = await app.fetch(
        new Request(
          `${ORIGIN}/account/signin?returnTo=%2Ftakoform%2Fv1%2Flogin%2Fapprove%3FuserCode%3DABCDEF123456`,
          {
            headers: { host: HOST },
          },
        ),
      );
      expect(signInPage.status).toBe(200);
      expect(await signInPage.text()).toContain("/auth/takos-id/login?returnTo=");

      const loginStart = await app.fetch(
        new Request(
          `${ORIGIN}/auth/takos-id/login?returnTo=${encodeURIComponent("/takoform/v1/login/approve?userCode=ABCDEF123456")}`,
          { headers: { host: HOST } },
        ),
      );
      expect(loginStart.status).toBe(303);
      assertStrictSsrHeaders(loginStart);
      const authUrl = new URL(loginStart.headers.get("location") ?? "");
      expect(authUrl.origin).toBe(issuer);
      expect(authUrl.pathname).toBe("/oauth/authorize");
      expect(authUrl.searchParams.get("client_id")).toBe(clientId);
      expect(authUrl.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/auth/takos-id/callback`);
      expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
      const state = must(authUrl.searchParams.get("state"), "state");
      const challenge = must(authUrl.searchParams.get("code_challenge"), "challenge");
      const rawOidcSetCookie = must(
        loginStart.headers
          .getSetCookie()
          .find((c) => c.startsWith("__Host-takoserver_oidc_takos_id=")),
        "takos-id set-cookie",
      );
      expect(rawOidcSetCookie).toContain("Path=/");
      expect(rawOidcSetCookie).toContain("Secure");
      const oidcCookie = extractSetCookiePair(loginStart, "__Host-takoserver_oidc_takos_id");

      // Cross-site non-navigation fetch rejected (H1)
      const crossSiteFetch = await app.fetch(
        new Request(
          `${ORIGIN}/auth/takos-id/callback?code=authcode1&state=${encodeURIComponent(state)}`,
          {
            headers: {
              host: HOST,
              cookie: oidcCookie,
              "sec-fetch-site": "cross-site",
              "sec-fetch-mode": "cors",
              "sec-fetch-dest": "empty",
            },
          },
        ),
      );
      expect(crossSiteFetch.status).toBe(403);

      // Wrong state rejected WITHOUT clearing OIDC cookie (M3), even if error=access_denied is set
      const badState = await app.fetch(
        new Request(
          `${ORIGIN}/auth/takos-id/callback?code=authcode1&error=access_denied&state=wrong-state`,
          {
            headers: {
              host: HOST,
              cookie: oidcCookie,
              "sec-fetch-site": "cross-site",
              "sec-fetch-mode": "navigate",
              "sec-fetch-dest": "document",
            },
          },
        ),
      );
      expect(badState.status).toBe(403);
      expect(badState.headers.getSetCookie()).toHaveLength(0);

      // Valid callback top-level navigation completes PKCE exchange and sets session cookie
      const callback = await app.fetch(
        new Request(
          `${ORIGIN}/auth/takos-id/callback?code=authcode1&state=${encodeURIComponent(state)}`,
          {
            headers: {
              host: HOST,
              cookie: oidcCookie,
              "sec-fetch-site": "cross-site",
              "sec-fetch-mode": "navigate",
              "sec-fetch-dest": "document",
            },
          },
        ),
      );
      expect(callback.status).toBe(303);
      assertStrictSsrHeaders(callback);
      expect(callback.headers.get("location")).toBe(
        "/takoform/v1/login/approve?userCode=ABCDEF123456",
      );
      expect(tokenCalls).toHaveLength(1);
      const verifierParam = must(tokenCalls[0]?.get("code_verifier"), "code_verifier");
      const computedChallenge = base64UrlEncode(
        new Uint8Array(
          await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifierParam)),
        ),
      );
      expect(computedChallenge).toBe(challenge);

      const sessionCookie = extractSetCookiePair(callback, "__Host-takoserver_session");
      const account = await app.fetch(
        new Request(`${ORIGIN}/account`, { headers: { host: HOST, cookie: sessionCookie } }),
      );
      expect(account.status).toBe(200);
      expect(await account.text()).toContain("takos-user@example.test");
    } finally {
      db.close();
    }
  });

  test("Google OIDC form_post login & callback verifies origin, state, nonce, and RS256 id_token", async () => {
    const db = migratedDatabase();
    const sql = createSqliteSql(db);
    await applyTakoformV1Schema(sql);
    const clock = () => new Date();
    const clientId = "google-client-123.apps.googleusercontent.com";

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
    const pubJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
    const kid = "google-k1";
    const signGoogleIdToken = async (nonce: string) => {
      const header = base64UrlEncode(
        new TextEncoder().encode(JSON.stringify({ alg: "RS256", typ: "JWT", kid })),
      );
      const now = Math.floor(Date.now() / 1000);
      const payload = base64UrlEncode(
        new TextEncoder().encode(
          JSON.stringify({
            iss: "https://accounts.google.com",
            aud: clientId,
            sub: "google-sub-999",
            email: "guser@example.test",
            email_verified: true,
            name: "Google User",
            nonce,
            iat: now - 5,
            exp: now + 300,
          }),
        ),
      );
      const sig = new Uint8Array(
        await crypto.subtle.sign(
          "RSASSA-PKCS1-v1_5",
          keyPair.privateKey,
          new TextEncoder().encode(`${header}.${payload}`),
        ),
      );
      return `${header}.${payload}.${base64UrlEncode(sig)}`;
    };

    const verifier = createGoogleIdentity({
      clientId,
      clock,
      fetch: async () =>
        Response.json({ keys: [{ kty: "RSA", kid, alg: "RS256", n: pubJwk.n, e: pubJwk.e }] }),
    });
    const app = buildApp({
      sql,
      clock,
      objects: createMemoryObjectStore(),
      identity: verifier,
      identityProviders: [{ id: "google", displayName: "Google", method: "oidc", clientId }],
      settlement: {
        async verify(): Promise<never> {
          throw new Error("not configured");
        },
      },
      publicOrigin: ORIGIN,
      forms: [],
      hostForms: [],
      offerings: [],
      v2: TEST_TAKOFORM_V2_CONFIG,
    });

    try {
      const loginStart = await app.fetch(
        new Request(`${ORIGIN}/auth/google/login?returnTo=/account`, {
          headers: { host: HOST },
        }),
      );
      expect(loginStart.status).toBe(303);
      assertStrictSsrHeaders(loginStart);
      const authUrl = new URL(loginStart.headers.get("location") ?? "");
      expect(authUrl.href).toStartWith("https://accounts.google.com/o/oauth2/v2/auth?");
      expect(authUrl.searchParams.get("response_type")).toBe("id_token");
      expect(authUrl.searchParams.get("response_mode")).toBe("form_post");
      expect(authUrl.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/auth/google/callback`);
      const state = must(authUrl.searchParams.get("state"), "state");
      const nonce = must(authUrl.searchParams.get("nonce"), "nonce");
      const googleCookie = extractSetCookiePair(loginStart, "__Host-takoserver_oidc_google");
      const rawSetCookie = must(
        loginStart.headers
          .getSetCookie()
          .find((c) => c.startsWith("__Host-takoserver_oidc_google=")),
        "google set-cookie",
      );
      expect(rawSetCookie).toContain("Path=/");
      expect(rawSetCookie).toContain("SameSite=None");
      expect(rawSetCookie).toContain("Secure");

      const validToken = await signGoogleIdToken(nonce);
      const wrongNonceToken = await signGoogleIdToken("different-nonce");

      // Cross-origin attacker rejected
      const evilOrigin = await app.fetch(
        new Request(`${ORIGIN}/auth/google/callback`, {
          method: "POST",
          headers: {
            host: HOST,
            origin: "https://evil.example",
            cookie: googleCookie,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({ state, id_token: validToken }).toString(),
        }),
      );
      expect(evilOrigin.status).toBe(403);

      // Wrong state (even with error=access_denied) does NOT clear OIDC cookie (M3)
      const wrongStateGoogle = await app.fetch(
        new Request(`${ORIGIN}/auth/google/callback`, {
          method: "POST",
          headers: {
            host: HOST,
            origin: "https://accounts.google.com",
            cookie: googleCookie,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            state: "wrong-state",
            error: "access_denied",
          }).toString(),
        }),
      );
      expect(wrongStateGoogle.status).toBe(403);
      expect(wrongStateGoogle.headers.getSetCookie()).toHaveLength(0);

      // Bad iss rejected when state matches (M3)
      const badIss = await app.fetch(
        new Request(`${ORIGIN}/auth/google/callback`, {
          method: "POST",
          headers: {
            host: HOST,
            origin: "https://accounts.google.com",
            cookie: googleCookie,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            state,
            id_token: validToken,
            iss: "https://evil.example",
          }).toString(),
        }),
      );
      expect(badIss.status).toBe(403);

      // Wrong nonce rejected
      const badNonce = await app.fetch(
        new Request(`${ORIGIN}/auth/google/callback`, {
          method: "POST",
          headers: {
            host: HOST,
            origin: "https://accounts.google.com",
            cookie: googleCookie,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({ state, id_token: wrongNonceToken }).toString(),
        }),
      );
      expect(badNonce.status).toBe(401);

      // Valid Google form_post with extra standard OAuth/OIDC fields (iss, session_state, version_info) succeeds (M3)
      const ok = await app.fetch(
        new Request(`${ORIGIN}/auth/google/callback`, {
          method: "POST",
          headers: {
            host: HOST,
            origin: "https://accounts.google.com",
            "sec-fetch-site": "cross-site",
            cookie: googleCookie,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            state,
            id_token: validToken,
            iss: "https://accounts.google.com",
            session_state: "sess-state-1",
            version_info: "v2",
            authuser: "0",
          }).toString(),
        }),
      );
      expect(ok.status).toBe(303);
      assertStrictSsrHeaders(ok);
      expect(ok.headers.get("location")).toBe("/account");
      const sessionCookie = extractSetCookiePair(ok, "__Host-takoserver_session");

      const account = await app.fetch(
        new Request(`${ORIGIN}/account`, { headers: { host: HOST, cookie: sessionCookie } }),
      );
      expect(account.status).toBe(200);
      expect(await account.text()).toContain("guser@example.test");
    } finally {
      db.close();
    }
  });

  test("security: rejects open redirects, bad/missing CSRF, cross-origin POSTs, and cross-org IDOR", async () => {
    const f = await createOperatorFixture();
    try {
      // 1. Open redirect rejection
      for (const bad of [
        "//evil.com",
        "https://evil.com/phish",
        "/\\evil.com",
        "///evil.com",
        "/foo\\bar",
        "/account\r\nX-Injected: 1",
        "javascript:alert(1)",
        "",
      ]) {
        expect(sanitizeReturnTo(bad, ORIGIN)).toBe("/account");
      }
      expect(sanitizeReturnTo("/takoform/v1/login/approve?userCode=ABC", ORIGIN)).toBe(
        "/takoform/v1/login/approve?userCode=ABC",
      );

      // Open redirect attempted through /account/signin
      const openRedir = await f.signInThroughSsr("victim", "//evil.com/steal");
      expect(openRedir.redirectLocation).toBe("/account");

      // Create Victim's org, API key, Stripe customer, and v1 CLI session
      const victimPage1 = await f.app.fetch(
        new Request(`${ORIGIN}/account`, { headers: { host: HOST, cookie: openRedir.cookie } }),
      );
      const victimOrgRes = await f.app.fetch(
        formPost(
          "/account/organizations",
          {
            name: "Victim Org",
            csrf: extractFormInput(await victimPage1.text(), "/account/organizations", "csrf"),
          },
          { cookie: openRedir.cookie },
        ),
      );
      const victimOrgId = must(
        new URL(victimOrgRes.headers.get("location") ?? "", ORIGIN).searchParams.get("org"),
        "victimOrgId",
      );
      await f.sql.run(
        "INSERT INTO stripe_billing_customers (org_id, customer_id, created_at) VALUES (?, ?, ?)",
        [victimOrgId, "cus_victim_01", new Date().toISOString()],
      );
      const victimToken = openRedir.cookie.slice("__Host-takoserver_session=".length);
      const victimKeyRes = await f.app.fetch(
        new Request(`${ORIGIN}/v1/organizations/${victimOrgId}/api-keys`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${victimToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            name: "victim-key",
            scopes: ["wallet:read"],
            expiresInSeconds: 3600,
          }),
        }),
      );
      const victimKey = (await victimKeyRes.json()) as { apiKey: { id: string }; secret: string };

      const victimAccountRes = await f.app.fetch(
        new Request(`${ORIGIN}/account?org=${encodeURIComponent(victimOrgId)}`, {
          headers: { host: HOST, cookie: openRedir.cookie },
        }),
      );
      const victimHtml = await victimAccountRes.text();
      const victimKeyCsrf = extractFormInput(victimHtml, "/account/api-keys/revoke", "csrf");

      // 2. Missing / bad CSRF tokens rejected
      expect(
        (
          await f.app.fetch(
            formPost(
              "/account/api-keys/revoke",
              { organizationId: victimOrgId, apiKeyId: victimKey.apiKey.id, csrf: "bad" },
              { cookie: openRedir.cookie },
            ),
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await f.app.fetch(
            formPost(
              "/account/api-keys/revoke",
              { organizationId: victimOrgId, apiKeyId: victimKey.apiKey.id },
              { cookie: openRedir.cookie },
            ),
          )
        ).status,
      ).toBe(403);

      // 3. Cross-origin POSTs and bad Host/Sec-Fetch-Site rejected
      expect(
        (
          await f.app.fetch(
            formPost(
              "/account/api-keys/revoke",
              { organizationId: victimOrgId, apiKeyId: victimKey.apiKey.id, csrf: victimKeyCsrf },
              { cookie: openRedir.cookie, origin: "https://evil.example" },
            ),
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await f.app.fetch(
            formPost(
              "/account/api-keys/revoke",
              { organizationId: victimOrgId, apiKeyId: victimKey.apiKey.id, csrf: victimKeyCsrf },
              { cookie: openRedir.cookie, "sec-fetch-site": "cross-site" },
            ),
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await f.app.fetch(
            formPost(
              "/account/api-keys/revoke",
              { organizationId: victimOrgId, apiKeyId: victimKey.apiKey.id, csrf: victimKeyCsrf },
              { cookie: openRedir.cookie, host: "evil.example" },
            ),
          )
        ).status,
      ).toBe(403);

      // 4. Cross-org IDOR by Attacker
      const attacker = await f.signInThroughSsr("attacker");
      const attackerReadVictim = await f.app.fetch(
        new Request(`${ORIGIN}/account?org=${encodeURIComponent(victimOrgId)}`, {
          headers: { host: HOST, cookie: attacker.cookie },
        }),
      );
      expect(attackerReadVictim.status).toBe(403);

      for (const [path, body] of [
        [
          "/account/api-keys/revoke",
          { organizationId: victimOrgId, apiKeyId: victimKey.apiKey.id, csrf: victimKeyCsrf },
        ],
        [
          "/account/sessions/revoke",
          { organizationId: victimOrgId, sessionId: "sess_1", csrf: victimKeyCsrf },
        ],
        ["/account/sessions/revoke-all", { organizationId: victimOrgId, csrf: victimKeyCsrf }],
        [
          "/account/billing/checkout",
          { organizationId: victimOrgId, amountUsd: "10.00", csrf: victimKeyCsrf },
        ],
        ["/account/billing/portal", { organizationId: victimOrgId, csrf: victimKeyCsrf }],
      ] as const) {
        const res = await f.app.fetch(formPost(path, body, { cookie: attacker.cookie }));
        expect(res.status).toBe(403);
      }

      // Victim's API key is still intact!
      expect(
        (
          await f.app.fetch(
            new Request(`${ORIGIN}/v1/organizations/${victimOrgId}/wallet`, {
              headers: { authorization: `Bearer ${victimKey.secret}` },
            }),
          )
        ).status,
      ).toBe(200);
    } finally {
      f.db.close();
    }
  });

  test("same-origin POST /v1/sessions sets __Host-takoserver_session cookie even without consoleOrigin", async () => {
    const f = await createOperatorFixture();
    try {
      const assertion = await f.signAssertion("same-origin-user");
      const res = await f.app.fetch(
        new Request(`${ORIGIN}/v1/sessions`, {
          method: "POST",
          headers: { origin: ORIGIN, "content-type": "application/json" },
          body: JSON.stringify({
            provider: "google",
            method: "operator-assertion",
            assertion,
          }),
        }),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).not.toHaveProperty("sessionToken");
      const cookie = extractSetCookiePair(res, "__Host-takoserver_session");
      expect(cookie).toStartWith("__Host-takoserver_session=");

      const me = await f.app.fetch(
        new Request(`${ORIGIN}/v1/me`, { headers: { origin: ORIGIN, cookie } }),
      );
      expect(me.status).toBe(200);
    } finally {
      f.db.close();
    }
  });

  test("console-less Stripe helpers validate portal URLs and default org top-ups to /account", async () => {
    // StripeClient.createBillingPortalSession rejects non-billing.stripe.com URLs, bad object/customer/return_url, and bad paths
    const badPortalClient = createStripeClient({
      secretKey: "sk_test_portal_check",
      fetch: async () =>
        Response.json({
          id: "bps_bad",
          object: "billing_portal.session",
          livemode: false,
          customer: "cus_valid_1",
          return_url: `${ORIGIN}/account`,
          url: "https://evil.example/phish",
        }),
    });
    await expect(
      badPortalClient.createBillingPortalSession({
        customerId: "cus_valid_1",
        returnUrl: `${ORIGIN}/account`,
      }),
    ).rejects.toMatchObject({ code: "unavailable" });

    // Mismatched customer / return_url / object in Stripe Billing Portal response rejected (C2)
    for (const mutated of [
      { object: "checkout.session", customer: "cus_valid_1", return_url: `${ORIGIN}/account` },
      { object: "billing_portal.session", customer: "cus_other", return_url: `${ORIGIN}/account` },
      {
        object: "billing_portal.session",
        customer: "cus_valid_1",
        return_url: "https://evil.example/account",
      },
    ]) {
      const mismatchClient = createStripeClient({
        secretKey: "sk_test_portal_check",
        fetch: async () =>
          Response.json({
            id: "bps_mismatch",
            livemode: false,
            url: "https://billing.stripe.com/p/session/test_ok",
            ...mutated,
          }),
      });
      await expect(
        mismatchClient.createBillingPortalSession({
          customerId: "cus_valid_1",
          returnUrl: `${ORIGIN}/account`,
        }),
      ).rejects.toMatchObject({ code: "unavailable" });
    }

    // M9: URL validators reject control chars and wrong paths, return normalized parsed.href
    expect(
      validateBillingPortalSessionUrl("https://billing.stripe.com:443/p/session/test_ok"),
    ).toBe("https://billing.stripe.com/p/session/test_ok");
    expect(
      validateStripeCheckoutSessionUrl("https://checkout.stripe.com:443/c/pay/cs_test_1"),
    ).toBe("https://checkout.stripe.com/c/pay/cs_test_1");
    for (const badPortal of [
      "https://billing.stripe.com/not-session/abc",
      "https://billing.stripe.com/p/session/",
      "https://billing.stripe.com/p/session/abc\r\nX-Inject: 1",
    ]) {
      expect(() => validateBillingPortalSessionUrl(badPortal)).toThrow();
    }
    for (const badCheckout of [
      "https://checkout.stripe.com/not-pay/cs_1",
      "https://checkout.stripe.com/c/pay/",
      "https://checkout.stripe.com/c/pay/cs_1\nEvil: 1",
    ]) {
      expect(() => validateStripeCheckoutSessionUrl(badCheckout)).toThrow();
    }

    // StripeBillingClient billing_portal/sessions + createStripeBillingPortal
    const db = migratedDatabase();
    const sql = createSqliteSql(db);
    try {
      const billingClient = createStripeBillingClient({
        secretKey: "sk_test_portal_check",
        fetch: async (request) => {
          const path = new URL(request.url).pathname;
          if (request.method === "GET" && path === "/v1/customers/cus_valid_1") {
            return Response.json({
              id: "cus_valid_1",
              object: "customer",
              livemode: false,
              deleted: false,
              metadata: { organizationId: "org_1" },
            });
          }
          expect(path).toBe("/v1/billing_portal/sessions");
          const form = new URLSearchParams(await request.text());
          return Response.json({
            id: "bps_valid_1",
            object: "billing_portal.session",
            livemode: false,
            customer: form.get("customer"),
            return_url: form.get("return_url"),
            url: "https://billing.stripe.com/p/session/test_ok",
          });
        },
      });
      const portal = createStripeBillingPortal(billingClient);
      expect(
        await portal.createSession({
          sql,
          organizationId: "org_1",
          customerId: "cus_valid_1",
          returnUrl: `${ORIGIN}/account`,
        }),
      ).toEqual({ url: "https://billing.stripe.com/p/session/test_ok" });

      // Wrong organizationId metadata rejected before portal POST (C2)
      await expect(
        portal.createSession({
          sql,
          organizationId: "org_other",
          customerId: "cus_valid_1",
          returnUrl: `${ORIGIN}/account`,
        }),
      ).rejects.toMatchObject({ code: "wrong_organization" });

      // createOrgTopUps with publicOrigin (no consoleOrigin) defaults to ${publicOrigin}/account with org=...
      await sql.run(
        "INSERT INTO principals (id, provider, provider_subject, email, display_name, created_at) VALUES ('p1','google','s1','a@b.test','A','2026-10-01T00:00:00.000Z')",
      );
      await sql.run(
        "INSERT INTO orgs (id, name, owner_principal_id, created_at) VALUES ('org_1','Org 1','p1','2026-10-01T00:00:00.000Z')",
      );
      let capturedSuccessUrl = "";
      let capturedCancelUrl = "";
      const topUps = createOrgTopUps({
        sql,
        clock: () => new Date("2026-10-01T00:00:00.000Z"),
        publicOrigin: ORIGIN,
        bounds: { minimumMinor: 500, maximumMinor: 50_000 },
        pin: async () => ({
          customerId: "cus_1",
          accountId: "acct_1",
          livemode: false,
          financialRealm: "test-realm",
          pricingRevision: "r1",
          purchaseCreditExpiry: { kind: "none" },
        }),
        client: {
          async create(command) {
            capturedSuccessUrl = command.successUrl;
            capturedCancelUrl = command.cancelUrl;
            return {
              id: "cs_test_topup_org1",
              url: "https://checkout.stripe.com/c/pay/cs_test_topup_org1",
              status: "open",
              paymentStatus: "unpaid",
              organizationId: command.organizationId,
              reference: command.reference,
              amountMinor: command.amountMinor,
              currency: "USD",
              purpose: command.purpose,
              mode: "payment",
              customerId: command.customerId,
              accountId: command.accountId,
              livemode: command.livemode,
              financialRealm: command.financialRealm,
              pricingRevision: command.pricingRevision,
              purchaseCreditExpiry: command.purchaseCreditExpiry,
            };
          },
          async read() {
            return null;
          },
          async recover() {
            return null;
          },
        },
      });
      const started = await topUps.begin({
        organizationId: "org_1",
        reference: "ref-consoleless-1",
        amountMinor: 1000,
      });
      expect(started.url).toBe("https://checkout.stripe.com/c/pay/cs_test_topup_org1");
      expect(capturedSuccessUrl).toBe(`${ORIGIN}/account?org=org_1&checkout={CHECKOUT_SESSION_ID}`);
      expect(capturedCancelUrl).toBe(`${ORIGIN}/account?org=org_1&checkout=cancelled`);
    } finally {
      db.close();
    }
  });

  test("C2 & M4: Hosted mode disables direct SSR checkout, verifies realm+customer binding for Billing Portal, and validates return URLs", async () => {
    // M4: resolveValidatedBillingReturnBase rejects non-loopback http, credentials, query/hash, control chars
    expect(resolveValidatedBillingReturnBase({ publicOrigin: "http://127.0.0.1:8787" })).toBe(
      "http://127.0.0.1:8787/account",
    );
    expect(resolveValidatedBillingReturnBase({ consoleOrigin: "http://localhost:3000" })).toBe(
      "http://localhost:3000/billing",
    );
    expect(
      resolveValidatedBillingReturnBase({ billingReturnUrl: "https://app.example.test/pay///" }),
    ).toBe("https://app.example.test/pay");
    for (const invalid of [
      { consoleOrigin: "http://evil.example.test" },
      { publicOrigin: "http://evil.example.test" },
      { billingReturnUrl: "http://evil.example.test/account" },
      { billingReturnUrl: "https://user:pass@app.example.test/account" },
      { billingReturnUrl: "https://app.example.test/account?foo=1" },
      { billingReturnUrl: "https://app.example.test/account#frag" },
      { billingReturnUrl: "https://app.example.test/account\r\n" },
    ]) {
      expect(() => resolveValidatedBillingReturnBase(invalid)).toThrow(TypeError);
    }

    // Build canonical Hosted billing composition WITHOUT consoleOrigin (using publicOrigin — M4)
    const db = migratedDatabase();
    const sql = createSqliteSql(db);
    await applyTakoformV1Schema(sql);
    const clock = () => new Date("2026-10-15T12:00:00.000Z");
    try {
      const sharedPricingWithIds = {
        ...pricing,
        plans: pricing.plans.map((plan, index) => ({
          ...plan,
          stripePriceId: `price_hostedssr${index + 1}`,
        })),
      };
      const meters = Object.fromEntries(
        Object.entries(sharedPricingWithIds.meters)
          .filter(([, meter]) => meter.cloudflareCostMicros !== "0")
          .map(([name, meter]) => [
            name,
            {
              unit: meter.unit,
              rate: {
                numeratorMicros: (BigInt(meter.cloudflareCostMicros) * 3n).toString(),
                denominator: meter.quantity,
              },
            },
          ]),
      );
      const compiled = compilePricingAuthoring({
        authoringVersion: 2,
        sharedPricing: sharedPricingWithIds,
        planIds: { free: "free", usage: "usage" },
        billingConfig: {
          schemaVersion: 1,
          revision: sharedPricingWithIds.revision,
          effectiveAt: "2026-10-01T00:00:00.000Z",
          currency: "USD",
          holdTtlSeconds: 300,
          freeIncludedMinor: 150,
          purchaseCreditExpiry: { kind: "none" },
          plans: Object.fromEntries(
            sharedPricingWithIds.plans.map((plan) => [
              plan.planId,
              {
                includedMinor: Number(BigInt(plan.includedMicros) / 10_000n),
                stripePriceId: plan.stripePriceId,
              },
            ]),
          ),
          meters,
        },
        checkout: { minimumMinor: 50, maximumMinor: 10000 },
      });
      const hostedPricing = parseHostedPricing(compiled.environment.TAKOSERVER_HOSTED_PRICING);
      const hostedBillingConfig = parseBillingConfig(
        compiled.environment.TAKOSERVER_BILLING_CONFIG,
      );
      if (!hostedPricing || !hostedBillingConfig) throw new Error("hosted pricing missing");
      const paidPlans = hostedPricing.hostedPlanTable.plans.filter(
        (plan) => plan.tier === "subscription",
      );

      await sql.run("INSERT INTO stripe_mode_realm VALUES (1, 'test', ?)", [clock().toISOString()]);
      await sql.run(
        "INSERT INTO stripe_billing_account_realms VALUES (1, 'acct_hostedssr', 'test', 'hosted-ssr-test', ?)",
        [clock().toISOString()],
      );

      let customerMetaOrg = "";
      let expectedFinancialRealm = "";
      let portalCalls = 0;
      const client = createStripeBillingClient({
        secretKey: "sk_test_hosted_ssr_c2",
        async fetch(request) {
          const url = new URL(request.url);
          if (url.pathname === "/v1/account") {
            return Response.json({ id: "acct_hostedssr", object: "account" });
          }
          const plan = paidPlans.find((p) => url.pathname === `/v1/prices/${p.stripePriceId}`);
          if (plan) {
            return Response.json({
              id: plan.stripePriceId,
              object: "price",
              livemode: false,
              active: true,
              currency: "usd",
              unit_amount: plan.monthlyAmountMinor,
              type: "recurring",
              billing_scheme: "per_unit",
              recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
            });
          }
          if (request.method === "GET" && url.pathname === "/v1/customers/cus_hosted_1") {
            return Response.json({
              id: "cus_hosted_1",
              object: "customer",
              livemode: false,
              deleted: false,
              metadata: {
                organizationId: customerMetaOrg,
                takoserverPurpose: "hosted_subscription",
                stripeAccountId: "acct_hostedssr",
                financialRealm: expectedFinancialRealm,
              },
            });
          }
          if (request.method === "POST" && url.pathname === "/v1/billing_portal/sessions") {
            portalCalls += 1;
            const form = new URLSearchParams(await request.text());
            return Response.json({
              id: "bps_hosted_1",
              object: "billing_portal.session",
              livemode: false,
              customer: form.get("customer"),
              return_url: form.get("return_url"),
              url: "https://billing.stripe.com/p/session/hosted_ok",
            });
          }
          return new Response("", { status: 404 });
        },
      });
      const realm = await verifyHostedBillingFinancialRealm({
        sql,
        reader: { client },
        expected: {
          accountId: "acct_hostedssr",
          mode: "test",
          billingAuthority: "hosted-ssr-test",
        },
        prices: paidPlans.map((plan) => ({
          priceId: plan.stripePriceId,
          monthlyAmountMinor: plan.monthlyAmountMinor,
        })),
      });
      expectedFinancialRealm = realm.financialRealm;
      const hostedBilling = await createCanonicalHostedBillingComposition({
        sql,
        clock,
        billingConfig: hostedBillingConfig,
        pricing: hostedPricing,
        client,
        realm,
        publicOrigin: ORIGIN,
        webhookSecret: "whsec_hosted_ssr_c2_test",
        warnings: { state: "unavailable", reason: "transport-not-composed" },
      });

      const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
      const pubJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
      const privJwk = JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));
      const identity = resolveIdentity({
        operatorPublicKeyJwk: { kty: "OKP", crv: "Ed25519", x: String(pubJwk.x) },
        operatorAudience: ORIGIN,
        clock,
      });

      // Passing an independent billingPortal alongside hostedBilling is forbidden by buildApp (C2)
      expect(() =>
        buildApp({
          sql,
          clock,
          objects: createMemoryObjectStore(),
          identity: identity.verifier,
          identityProviders: identity.providers,
          settlement: {
            async verify(): Promise<never> {
              throw new Error("unused");
            },
          },
          billingConfig: hostedBillingConfig,
          hostedBilling,
          billingPortal: createStripeBillingPortal(client),
          publicOrigin: ORIGIN,
          forms: [],
          hostForms: [],
          offerings: [],
          v2: TEST_TAKOFORM_V2_CONFIG,
        }),
      ).toThrow(TypeError);

      const app = buildApp({
        sql,
        clock,
        objects: createMemoryObjectStore(),
        identity: identity.verifier,
        identityProviders: identity.providers,
        settlement: {
          async verify(): Promise<never> {
            throw new Error("unused");
          },
        },
        billingConfig: hostedBillingConfig,
        hostedBilling,
        publicOrigin: ORIGIN,
        forms: [],
        hostForms: [],
        offerings: [],
        v2: TEST_TAKOFORM_V2_CONFIG,
      });

      // Sign in via SSR
      const signInGet = await app.fetch(
        new Request(`${ORIGIN}/account/signin`, { headers: { host: HOST } }),
      );
      const csrfCookie = extractSetCookiePair(signInGet, "__Host-takoserver_signin_csrf");
      const signInCsrf = extractFormInput(await signInGet.text(), "/account/signin", "csrf");
      const assertion = await signOperatorAssertion({
        privateJwk: privJwk,
        claims: {
          purpose: "sign-in",
          aud: ORIGIN,
          provider: "google",
          subject: "hosted-owner",
          email: "hosted@example.test",
          displayName: "Hosted Owner",
        },
        nowSeconds: Math.floor(clock().getTime() / 1000),
        lifetimeSeconds: 300,
      });
      const signInPost = await app.fetch(
        formPost(
          "/account/signin",
          { provider: "google", assertion, returnTo: "/account", csrf: signInCsrf },
          { cookie: csrfCookie },
        ),
      );
      const cookie = extractSetCookiePair(signInPost, "__Host-takoserver_session");

      const emptyAccount = await app.fetch(
        new Request(`${ORIGIN}/account`, { headers: { host: HOST, cookie } }),
      );
      const orgRes = await app.fetch(
        formPost(
          "/account/organizations",
          {
            name: "Hosted Org",
            csrf: extractFormInput(await emptyAccount.text(), "/account/organizations", "csrf"),
          },
          { cookie },
        ),
      );
      const orgId = must(
        new URL(orgRes.headers.get("location") ?? "", ORIGIN).searchParams.get("org"),
        "hosted orgId",
      );
      await sql.run(
        "INSERT INTO stripe_billing_customers (org_id, customer_id, created_at) VALUES (?, ?, ?)",
        [orgId, "cus_hosted_1", clock().toISOString()],
      );

      // Direct SSR checkout form is hidden in Hosted mode; POST /account/billing/checkout returns 403!
      const hostedAccount = await app.fetch(
        new Request(`${ORIGIN}/account?org=${encodeURIComponent(orgId)}`, {
          headers: { host: HOST, cookie },
        }),
      );
      expect(hostedAccount.status).toBe(200);
      assertStrictSsrHeaders(hostedAccount, EXPECTED_ACCOUNT_BILLING_CSP);
      const hostedHtml = await hostedAccount.text();
      expect(hostedHtml).not.toContain('action="/account/billing/checkout"');
      expect(hostedHtml).toContain("Hosted billing continuation flow");
      expect(hostedHtml).toContain('action="/account/billing/portal"');

      const directCheckout = await app.fetch(
        formPost(
          "/account/billing/checkout",
          { organizationId: orgId, amountUsd: "10.00", csrf: "ignored" },
          { cookie },
        ),
      );
      expect(directCheckout.status).toBe(403);

      // Hosted Billing Portal fails closed (403) when customer metadata binds a different org!
      const portalCsrf = extractFormInput(hostedHtml, "/account/billing/portal", "csrf");
      customerMetaOrg = "org_someone_else";
      const wrongBindingPortal = await app.fetch(
        formPost(
          "/account/billing/portal",
          { organizationId: orgId, csrf: portalCsrf },
          { cookie },
        ),
      );
      expect(wrongBindingPortal.status).toBe(403);
      expect(portalCalls).toBe(0);

      // When customer binding matches org + realm, Hosted Billing Portal succeeds (303)!
      customerMetaOrg = orgId;
      const okPortal = await app.fetch(
        formPost(
          "/account/billing/portal",
          { organizationId: orgId, csrf: portalCsrf },
          { cookie },
        ),
      );
      expect(okPortal.status).toBe(303);
      expect(okPortal.headers.get("location")).toBe(
        "https://billing.stripe.com/p/session/hosted_ok",
      );
      expect(portalCalls).toBe(1);
    } finally {
      db.close();
    }
  });

  test("H1 & H2: allows top-level GET document navigations, blocks cross-site subresources/POSTs, and scopes billing CSP", async () => {
    const f = await createOperatorFixture({ disableBilling: true });
    try {
      const { cookie } = await f.signInThroughSsr("nav-user");

      // H2: When billing is disabled, GET /account uses strict form-action 'self'
      const noBillingAccount = await f.app.fetch(
        new Request(`${ORIGIN}/account`, { headers: { host: HOST, cookie } }),
      );
      expect(noBillingAccount.status).toBe(200);
      assertStrictSsrHeaders(noBillingAccount, EXPECTED_CSP);

      // H1: Top-level GET document navigations (same-site & cross-site) succeed on /account, /account/signin, /takoform/v1/login/approve
      for (const site of ["same-site", "cross-site"] as const) {
        const navHeaders = {
          host: HOST,
          cookie,
          "sec-fetch-site": site,
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
        };
        expect(
          (await f.app.fetch(new Request(`${ORIGIN}/account`, { headers: navHeaders }))).status,
        ).toBe(200);
        expect(
          (
            await f.app.fetch(
              new Request(`${ORIGIN}/account/signin`, {
                headers: {
                  host: HOST,
                  "sec-fetch-site": site,
                  "sec-fetch-mode": "navigate",
                  "sec-fetch-dest": "document",
                },
              }),
            )
          ).status,
        ).toBe(200);
        const approveNav = await f.app.fetch(
          new Request(`${V1_ROOT}/login/approve`, { headers: navHeaders }),
        );
        expect(approveNav.status).toBe(200);
        expect(approveNav.headers.get("content-security-policy")).toBe(EXPECTED_CSP);

        // Cross-site/same-site non-navigation fetches (cors / no-cors / iframe / image) are rejected (403)!
        for (const [mode, dest] of [
          ["cors", "empty"],
          ["no-cors", "image"],
          ["navigate", "iframe"],
        ] as const) {
          const badHeaders = {
            host: HOST,
            cookie,
            "sec-fetch-site": site,
            "sec-fetch-mode": mode,
            "sec-fetch-dest": dest,
          };
          expect(
            (await f.app.fetch(new Request(`${ORIGIN}/account`, { headers: badHeaders }))).status,
          ).toBe(403);
          expect(
            (await f.app.fetch(new Request(`${V1_ROOT}/login/approve`, { headers: badHeaders })))
              .status,
          ).toBe(403);
        }

        // Cross-site / same-site POSTs are ALWAYS rejected (403), even with navigate+document!
        expect(
          (
            await f.app.fetch(
              new Request(`${ORIGIN}/account/signout`, {
                method: "POST",
                headers: {
                  host: HOST,
                  cookie,
                  "sec-fetch-site": site,
                  "sec-fetch-mode": "navigate",
                  "sec-fetch-dest": "document",
                  "content-type": "application/x-www-form-urlencoded",
                },
                body: "csrf=x",
              }),
            )
          ).status,
        ).toBe(403);
        expect(
          (
            await f.app.fetch(
              new Request(`${V1_ROOT}/login/approve`, {
                method: "POST",
                headers: {
                  host: HOST,
                  cookie,
                  "sec-fetch-site": site,
                  "sec-fetch-mode": "navigate",
                  "sec-fetch-dest": "document",
                  "content-type": "application/x-www-form-urlencoded",
                },
                body: "userCode=ABCDEF123456&csrf=x&decision=approve",
              }),
            )
          ).status,
        ).toBe(403);
      }
    } finally {
      f.db.close();
    }
  });

  test("M1 & M2: respects maxPageSize < 100, atomically revokes all sessions, and fails closed on duplicate/dual cookies", async () => {
    const f = await createOperatorFixture({ v1Extra: { maxPageSize: 10 } });
    try {
      const { cookie } = await f.signInThroughSsr("page-owner");
      const firstAccount = await f.app.fetch(
        new Request(`${ORIGIN}/account`, { headers: { host: HOST, cookie } }),
      );
      const orgRes = await f.app.fetch(
        formPost(
          "/account/organizations",
          {
            name: "SmallPage Org",
            csrf: extractFormInput(await firstAccount.text(), "/account/organizations", "csrf"),
          },
          { cookie },
        ),
      );
      const orgId = must(
        new URL(orgRes.headers.get("location") ?? "", ORIGIN).searchParams.get("org"),
        "orgId",
      );

      const ownerRow = (
        await f.sql.query("SELECT owner_principal_id FROM orgs WHERE id = ?", [orgId])
      )[0];
      const ownerPrincipalId = String(ownerRow?.owner_principal_id ?? "");
      expect(ownerPrincipalId).not.toBe("");

      // Seed 12 active v1 login sessions (> maxPageSize of 10)
      const tokens: string[] = [];
      for (let i = 0; i < 12; i++) {
        const nowIso = new Date().toISOString();
        const rawTok = `tok_m1_${i}_${crypto.randomUUID()}`;
        const hashBytes = new Uint8Array(
          await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawTok)),
        );
        const tokenHash = Array.from(hashBytes, (b) => b.toString(16).padStart(2, "0")).join("");
        await f.sql.run(
          `INSERT INTO tf_v1_login_sessions (id, token_hash, principal, actor, label, client_name, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            `sess_m1_${i}`,
            tokenHash,
            `org:${orgId}`,
            ownerPrincipalId,
            "SmallPage Org",
            `CLI ${i}`,
            nowIso,
          ],
        );
        tokens.push(rawTok);
      }

      // M1: GET /account succeeds even though maxPageSize is 10 (< 100!)
      const accountPage = await f.app.fetch(
        new Request(`${ORIGIN}/account?org=${encodeURIComponent(orgId)}`, {
          headers: { host: HOST, cookie },
        }),
      );
      expect(accountPage.status).toBe(200);
      const html = await accountPage.text();
      expect(html).toContain("Active Takoform v1 Login Sessions");

      // M1: POST /account/sessions/revoke-all atomically revokes ALL 12 sessions in one statement
      const revokeAllCsrf = extractFormInput(html, "/account/sessions/revoke-all", "csrf");
      const revokeAllRes = await f.app.fetch(
        formPost(
          "/account/sessions/revoke-all",
          { organizationId: orgId, csrf: revokeAllCsrf },
          { cookie },
        ),
      );
      expect(revokeAllRes.status).toBe(303);
      const remaining = await f.sql.query(
        "SELECT id FROM tf_v1_login_sessions WHERE principal = ? AND revoked_at IS NULL",
        [`org:${orgId}`],
      );
      expect(remaining).toHaveLength(0);

      // M2: Duplicate cookie names fail closed in account-ssr, requestAuthorization, and login-approval!
      const dupCookie = `${cookie}; __Host-takoserver_session=forged`;
      expect(
        requestAuthorization(
          new Request(`${ORIGIN}/v1/me`, { headers: { origin: ORIGIN, cookie: dupCookie } }),
          undefined,
          ORIGIN,
        ),
      ).toBeNull();
      expect(
        (
          await f.app.fetch(
            new Request(`${ORIGIN}/account`, { headers: { host: HOST, cookie: dupCookie } }),
          )
        ).status,
      ).toBe(303); // unauthenticated -> redirect to /account/signin
      expect(
        (
          await f.app.fetch(
            new Request(`${V1_ROOT}/login/approve`, { headers: { host: HOST, cookie: dupCookie } }),
          )
        ).status,
      ).toBe(303); // unauthenticated -> redirect to /account/signin

      // M2: Dual cookie (takoserver_session + __Host-takoserver_shared_session) fails closed in login-approval & account-ssr!
      const dualCookie = `${cookie}; __Host-takoserver_shared_session=shared_tok`;
      expect(
        (
          await f.app.fetch(
            new Request(`${ORIGIN}/account`, { headers: { host: HOST, cookie: dualCookie } }),
          )
        ).status,
      ).toBe(303);
      expect(
        (
          await f.app.fetch(
            new Request(`${V1_ROOT}/login/approve`, {
              headers: { host: HOST, cookie: dualCookie },
            }),
          )
        ).status,
      ).toBe(303);
    } finally {
      f.db.close();
    }
  });

  test("Referrer-Policy is same-origin and POST accepts Origin: null only when Sec-Fetch-Site is same-origin", async () => {
    const f = await createOperatorFixture();
    try {
      const signInGet = await f.app.fetch(
        new Request(`${ORIGIN}/account/signin`, {
          headers: { host: HOST, "sec-fetch-site": "none" },
        }),
      );
      expect(signInGet.status).toBe(200);
      assertStrictSsrHeaders(signInGet);
      const signInHtml = await signInGet.text();
      const csrfCookie = extractSetCookiePair(signInGet, "__Host-takoserver_signin_csrf");
      const signInCsrf = extractFormInput(signInHtml, "/account/signin", "csrf");
      const assertion = await f.signAssertion("null-origin-user");
      const signInBody = new URLSearchParams({
        provider: "google",
        assertion,
        returnTo: "/account",
        csrf: signInCsrf,
      }).toString();

      // Origin: "null" with cross-site, same-site, none, or absent Sec-Fetch-Site MUST be rejected (403)
      for (const badHeaders of [
        { origin: "null", "sec-fetch-site": "cross-site" },
        { origin: "null", "sec-fetch-site": "same-site" },
        { origin: "null", "sec-fetch-site": "none" },
        { origin: "null" },
      ] as Record<string, string>[]) {
        const rejected = await f.app.fetch(
          new Request(`${ORIGIN}/account/signin`, {
            method: "POST",
            headers: {
              host: HOST,
              cookie: csrfCookie,
              "content-type": "application/x-www-form-urlencoded",
              ...badHeaders,
            },
            body: signInBody,
          }),
        );
        expect(rejected.status).toBe(403);
        assertStrictSsrHeaders(rejected);
      }

      // Origin: "null" with non-form content-type MUST still be rejected (403) even with same-origin
      const nonFormNullOrigin = await f.app.fetch(
        new Request(`${ORIGIN}/account/signin`, {
          method: "POST",
          headers: {
            host: HOST,
            cookie: csrfCookie,
            origin: "null",
            "sec-fetch-site": "same-origin",
            "content-type": "application/json",
          },
          body: JSON.stringify({ csrf: signInCsrf }),
        }),
      );
      expect(nonFormNullOrigin.status).toBe(403);

      // Origin: "null" + Sec-Fetch-Site: same-origin + form media + valid CSRF succeeds!
      const signInPost = await f.app.fetch(
        new Request(`${ORIGIN}/account/signin`, {
          method: "POST",
          headers: {
            host: HOST,
            cookie: csrfCookie,
            origin: "null",
            "sec-fetch-site": "same-origin",
            "content-type": "application/x-www-form-urlencoded",
          },
          body: signInBody,
        }),
      );
      expect(signInPost.status).toBe(303);
      assertStrictSsrHeaders(signInPost);
      const sessionCookie = extractSetCookiePair(signInPost, "__Host-takoserver_session");

      // GET with Origin: "null" stays rejected (read guard does not accept literal "null")
      const getNullOrigin = await f.app.fetch(
        new Request(`${ORIGIN}/account`, {
          headers: {
            host: HOST,
            cookie: sessionCookie,
            origin: "null",
            "sec-fetch-site": "same-origin",
          },
        }),
      );
      expect(getNullOrigin.status).toBe(403);

      // Authenticated POST (/account/organizations) also accepts Origin: "null" + Sec-Fetch-Site: same-origin
      const accountGet = await f.app.fetch(
        new Request(`${ORIGIN}/account`, { headers: { host: HOST, cookie: sessionCookie } }),
      );
      expect(accountGet.status).toBe(200);
      assertStrictSsrHeaders(accountGet, EXPECTED_ACCOUNT_BILLING_CSP);
      const createOrgCsrf = extractFormInput(
        await accountGet.text(),
        "/account/organizations",
        "csrf",
      );

      for (const badHeaders of [
        { origin: "null", "sec-fetch-site": "cross-site" },
        { origin: "null" },
      ] as Record<string, string>[]) {
        const rejectedOrg = await f.app.fetch(
          new Request(`${ORIGIN}/account/organizations`, {
            method: "POST",
            headers: {
              host: HOST,
              cookie: sessionCookie,
              "content-type": "application/x-www-form-urlencoded",
              ...badHeaders,
            },
            body: new URLSearchParams({ name: "Blocked Org", csrf: createOrgCsrf }).toString(),
          }),
        );
        expect(rejectedOrg.status).toBe(403);
      }

      const createdOrg = await f.app.fetch(
        new Request(`${ORIGIN}/account/organizations`, {
          method: "POST",
          headers: {
            host: HOST,
            cookie: sessionCookie,
            origin: "null",
            "sec-fetch-site": "same-origin",
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({ name: "Null Origin Org", csrf: createOrgCsrf }).toString(),
        }),
      );
      expect(createdOrg.status).toBe(303);
      assertStrictSsrHeaders(createdOrg);
    } finally {
      f.db.close();
    }
  });

  test("Round-3 [H7, H8, M3, M4, L1]: __Host- session cookie on HTTPS vs bare on HTTP, 0-org returnTo round-trip, favicon/CSP, checkout StripeSettlementError, auth returnTo rejection, and Google OIDC non-HTTPS fail-closed", async () => {
    // [M4] sanitizeReturnTo rejects auth-entry paths to prevent redirect loops
    for (const authPath of [
      "/account/signin",
      "/account/signin?returnTo=%2Faccount",
      "/account/signout",
      "/auth",
      "/auth/google/login",
      "/auth/takos-id/callback?code=1",
    ]) {
      expect(sanitizeReturnTo(authPath, ORIGIN)).toBe("/account");
    }

    const f = await createOperatorFixture();
    try {
      // [M3] /favicon.ico fast-paths to 204 with Cache-Control on GET & HEAD
      for (const method of ["GET", "HEAD"] as const) {
        const fav = await f.app.fetch(new Request(`${ORIGIN}/favicon.ico`, { method }));
        expect(fav.status).toBe(204);
        expect(fav.headers.get("cache-control")).toBe("public, max-age=86400");
      }

      // Seed an existing principal with orphan owner membership so PersonalOrganizationError keeps
      // this user in the 0-owned-org fallback state without blocking sign-in (H8).
      const orphanPrincipalId = "prn_zero_org_h8";
      const seededAt = new Date().toISOString();
      await f.sql.run(
        "INSERT INTO principals (id, provider, provider_subject, email, display_name, created_at) VALUES (?, 'google', ?, ?, ?, ?)",
        [
          orphanPrincipalId,
          "zero-org-user",
          "zero-org-user@example.test",
          "User zero-org-user",
          seededAt,
        ],
      );
      await f.sql.run(
        "INSERT INTO org_memberships (org_id, principal_id, role, created_at) VALUES (?, ?, 'owner', ?)",
        ["org_missing_orphan_h8", orphanPrincipalId, seededAt],
      );

      // [H7] HTTPS sign-in sets __Host-takoserver_session (Path=/, Secure, HttpOnly, SameSite=Lax, no Domain)
      //      and ignores bare takoserver_session on HTTPS
      const signInGet = await f.app.fetch(
        new Request(`${ORIGIN}/account/signin`, { headers: { host: HOST } }),
      );
      const signInHtml = await signInGet.text();
      expect(signInHtml).toContain('<link rel="icon" href="data:,">');
      const csrfCookie = extractSetCookiePair(signInGet, "__Host-takoserver_signin_csrf");
      const signInCsrf = extractFormInput(signInHtml, "/account/signin", "csrf");
      const assertion = await f.signAssertion("zero-org-user");
      const signInPost = await f.app.fetch(
        formPost(
          "/account/signin",
          { provider: "google", assertion, returnTo: "/account", csrf: signInCsrf },
          { cookie: csrfCookie },
        ),
      );
      expect(signInPost.status).toBe(303);
      const rawSessionSetCookie = must(
        signInPost.headers.getSetCookie().find((c) => c.startsWith("__Host-takoserver_session=")),
        "__Host-takoserver_session",
      );
      expect(rawSessionSetCookie).toContain("Path=/");
      expect(rawSessionSetCookie).toContain("Secure");
      expect(rawSessionSetCookie).toContain("HttpOnly");
      expect(rawSessionSetCookie).toContain("SameSite=Lax");
      expect(rawSessionSetCookie).not.toContain("Domain=");
      const sessionCookie = rawSessionSetCookie.split(";", 1)[0] ?? "";
      const bareCookie = sessionCookie.replace("__Host-takoserver_session=", "takoserver_session=");
      const rejectedBareOnHttps = await f.app.fetch(
        new Request(`${ORIGIN}/account`, { headers: { host: HOST, cookie: bareCookie } }),
      );
      expect(rejectedBareOnHttps.status).toBe(303);

      // [H8] 0-org user visiting /takoform/v1/login/approve without userCode sees link to /account?returnTo=... (no bare organizationId text input)
      const approveNoCode = await f.app.fetch(
        new Request(`${V1_ROOT}/login/approve`, { headers: { host: HOST, cookie: sessionCookie } }),
      );
      expect(approveNoCode.status).toBe(200);
      expect(approveNoCode.headers.get("content-security-policy")).toContain(
        "img-src 'self' data:",
      );
      const noCodeHtml = await approveNoCode.text();
      expect(noCodeHtml).toContain('<link rel="icon" href="data:,">');
      expect(noCodeHtml).toContain(
        `href="/account?returnTo=${encodeURIComponent("/takoform/v1/login/approve")}"`,
      );
      expect(noCodeHtml).not.toContain('name="organizationId"');

      // [H8] Full 0-org round-trip: /takoform/v1/login/approve?userCode=CODE -> 403 link -> /account?returnTo=... -> POST /account/organizations -> redirects back with organizationId!
      const startRes = await f.app.fetch(
        new Request(`${V1_ROOT}/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ clientName: "Round-3 CLI" }),
        }),
      );
      expect(startRes.status).toBe(202);
      const started = (await startRes.json()) as { userCode: string };
      expect(started.userCode).toBeString();
      const approvePath = `/takoform/v1/login/approve?userCode=${started.userCode}`;
      const noOrgApprove = await f.app.fetch(
        new Request(`${ORIGIN}${approvePath}`, { headers: { host: HOST, cookie: sessionCookie } }),
      );
      expect(noOrgApprove.status).toBe(403);
      const noOrgHtml = await noOrgApprove.text();
      const expectedAccountLink = `/account?returnTo=${encodeURIComponent(approvePath)}`;
      expect(noOrgHtml).toContain(`href="${expectedAccountLink}"`);

      const accountWithReturnTo = await f.app.fetch(
        new Request(`${ORIGIN}${expectedAccountLink}`, {
          headers: { host: HOST, cookie: sessionCookie },
        }),
      );
      expect(accountWithReturnTo.status).toBe(200);
      const accountHtml = await accountWithReturnTo.text();
      expect(accountHtml).toContain('<link rel="icon" href="data:,">');
      expect(extractFormInput(accountHtml, "/account/organizations", "returnTo")).toBe(approvePath);
      const createOrgCsrf = extractFormInput(accountHtml, "/account/organizations", "csrf");

      const createdOrgRes = await f.app.fetch(
        formPost(
          "/account/organizations",
          { name: "Round-3 Org", csrf: createOrgCsrf, returnTo: approvePath },
          { cookie: sessionCookie },
        ),
      );
      expect(createdOrgRes.status).toBe(303);
      const backLoc = createdOrgRes.headers.get("location") ?? "";
      const backUrl = new URL(backLoc, ORIGIN);
      expect(backUrl.pathname).toBe("/takoform/v1/login/approve");
      expect(backUrl.searchParams.get("userCode")).toBe(started.userCode);
      const createdOrgId = must(backUrl.searchParams.get("organizationId"), "organizationId");
      expect(createdOrgId).toStartWith("org_");

      // [M4] checkout.begin() throwing StripeSettlementError is mapped cleanly (503, not unhandled crash)
      const failFix = await createOperatorFixture({
        stripeFetch: async () => new Response("upstream down", { status: 500 }),
      });
      try {
        const { cookie: sc1 } = await failFix.signInThroughSsr("stripe-err-user", "/account");
        const a1 = await failFix.app.fetch(
          new Request(`${ORIGIN}/account`, { headers: { host: HOST, cookie: sc1 } }),
        );
        const oc1 = extractFormInput(await a1.text(), "/account/organizations", "csrf");
        const org1Res = await failFix.app.fetch(
          formPost("/account/organizations", { name: "Err Org", csrf: oc1 }, { cookie: sc1 }),
        );
        const org1Id = must(
          new URL(org1Res.headers.get("location") ?? "", ORIGIN).searchParams.get("org"),
          "org1Id",
        );
        const a2 = await failFix.app.fetch(
          new Request(`${ORIGIN}/account?org=${encodeURIComponent(org1Id)}`, {
            headers: { host: HOST, cookie: sc1 },
          }),
        );
        const cc1 = extractFormInput(await a2.text(), "/account/billing/checkout", "csrf");
        const checkoutErrRes = await failFix.app.fetch(
          formPost(
            "/account/billing/checkout",
            { organizationId: org1Id, amountUsd: "10.00", csrf: cc1 },
            { cookie: sc1 },
          ),
        );
        expect(checkoutErrRes.status).toBe(503);
        expect(await checkoutErrRes.text()).toContain("Stripe Checkout is temporarily unavailable");
      } finally {
        failFix.db.close();
      }
    } finally {
      f.db.close();
    }

    // [H7 & L1] Non-HTTPS local HTTP origin emits bare takoserver_session AND fails closed on Google OIDC!
    const httpDb = migratedDatabase();
    const httpSql = createSqliteSql(httpDb);
    await applyTakoformV1Schema(httpSql);
    try {
      const httpOrigin = "http://127.0.0.1:8787";
      const httpHost = new URL(httpOrigin).host;
      const clock = () => new Date();
      const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
      const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
      const privateJwk = JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));
      const resolved = resolveIdentity({
        operatorPublicKeyJwk: { kty: "OKP", crv: "Ed25519", x: String(publicJwk.x) },
        operatorAudience: httpOrigin,
        clock,
      });
      const google = createGoogleIdentity({ clientId: "google-local-test-client" });
      const httpApp = buildApp({
        sql: httpSql,
        objects: createMemoryObjectStore(),
        publicOrigin: httpOrigin,
        settlement: {
          async verify(): Promise<never> {
            throw new Error("not configured");
          },
        },
        identity: {
          verify: async (input) =>
            input.provider === "google" && input.method === "oidc"
              ? google.verify(input)
              : resolved.verifier.verify(input),
        },
        identityProviders: [
          ...resolved.providers,
          {
            id: "google",
            displayName: "Google",
            method: "oidc",
            clientId: "google-local-test-client",
          },
        ],
        v1: must(
          parseTakoformV1ApplicationConfig(
            JSON.stringify({ enableSettlement: false, publicForms: true }),
            { TAKOSERVER_TAKOFORM_V1_CURSOR_KEY: V1_CURSOR_KEY },
          ),
          "http v1 config",
        ),
        forms: [],
        bindings: [],
        hostForms: [],
        hostBindings: [],
        providers: [],
        offerings: [],
      });

      // [L1] Google OIDC on non-HTTPS fails closed (400, no Set-Cookie, no redirect)
      const googleHttp = await httpApp.fetch(
        new Request(`${httpOrigin}/auth/google/login`, { headers: { host: httpHost } }),
      );
      expect(googleHttp.status).toBe(400);
      expect(googleHttp.headers.getSetCookie()).toEqual([]);
      expect(googleHttp.headers.get("location")).toBeNull();
      expect(await googleHttp.text()).toContain("HTTPS");

      // [H7] Local HTTP sign-in emits bare takoserver_session (without Secure) and authenticates with it
      const gHttp = await httpApp.fetch(
        new Request(`${httpOrigin}/account/signin`, { headers: { host: httpHost } }),
      );
      const csrfHttpCookie = extractSetCookiePair(gHttp, "takoserver_signin_csrf");
      const csrfHttp = extractFormInput(await gHttp.text(), "/account/signin", "csrf");
      const assHttp = await signOperatorAssertion({
        privateJwk,
        claims: {
          purpose: "sign-in",
          aud: httpOrigin,
          provider: "google",
          subject: "local-http-user",
          email: "local@example.test",
          displayName: "Local Dev",
        },
        nowSeconds: Math.floor(clock().getTime() / 1000),
        lifetimeSeconds: 300,
      });
      const pHttp = await httpApp.fetch(
        new Request(`${httpOrigin}/account/signin`, {
          method: "POST",
          headers: {
            host: httpHost,
            origin: httpOrigin,
            cookie: csrfHttpCookie,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            provider: "google",
            assertion: assHttp,
            returnTo: "/account",
            csrf: csrfHttp,
          }).toString(),
        }),
      );
      expect(pHttp.status).toBe(303);
      const rawHttpSession = must(
        pHttp.headers.getSetCookie().find((c) => c.startsWith("takoserver_session=")),
        "takoserver_session",
      );
      expect(rawHttpSession).not.toContain("Secure");
      expect(rawHttpSession).toContain("HttpOnly");
      const httpSessionPair = rawHttpSession.split(";", 1)[0] ?? "";
      const acctHttp = await httpApp.fetch(
        new Request(`${httpOrigin}/account`, {
          headers: { host: httpHost, cookie: httpSessionPair },
        }),
      );
      expect(acctHttp.status).toBe(200);
      expect(await acctHttp.text()).toContain("local@example.test");
    } finally {
      httpDb.close();
    }
  });

  test("serves refreshed Takoform v1 landing at / and clean top navigation back to / on /account/signin and /account under strict zero-JS CSP", async () => {
    const f = await createOperatorFixture();
    try {
      const rootResponse = await f.app.fetch(
        new Request(`${ORIGIN}/`, { headers: { host: HOST } }),
      );
      expect(rootResponse.status).toBe(200);
      const rootHtml = await rootResponse.text();
      expect(rootHtml).toContain("takoform.com/v1");
      expect(rootHtml).toContain("https://github.com/takos-inc/terraform-provider-edge");
      expect(rootHtml).toContain('href="/account"');
      expect(rootHtml).toContain('href="/terms"');
      expect(rootHtml).not.toContain("/account/signin");
      expect(rootHtml).not.toContain("tako0614/takoform");
      expect(rootHtml).not.toContain("Host API v2");
      expect(rootHtml).not.toContain("Use the console");

      const signInResponse = await f.app.fetch(
        new Request(`${ORIGIN}/account/signin`, { headers: { host: HOST } }),
      );
      expect(signInResponse.status).toBe(200);
      assertStrictSsrHeaders(signInResponse, EXPECTED_CSP);
      const signInHtml = await signInResponse.text();
      expect(signInHtml).toContain('<link rel="stylesheet" href="/account/styles.css">');
      expect(signInHtml).toContain('<nav aria-label="Takoserver"><a href="/">Takoserver</a>');
      expect(signInHtml).toContain('href="/#deploy"');
      expect(signInHtml).toContain('href="/terms"');
      expect(signInHtml).toContain("takoform.com/v1");
      expect(signInHtml).toContain("takos-inc/edge");
      expect(signInHtml).toContain("takos-inc/takoform");
      expect(signInHtml).not.toContain("tako0614/takoform");
      expect(signInHtml).not.toContain("all 18");
      assertZeroJsZeroInlineStyle(signInHtml);

      const { cookie: sessionCookie } = await f.signInThroughSsr("nav-user");
      const accountResponse = await f.app.fetch(
        new Request(`${ORIGIN}/account`, { headers: { host: HOST, cookie: sessionCookie } }),
      );
      expect(accountResponse.status).toBe(200);
      assertStrictSsrHeaders(accountResponse, EXPECTED_ACCOUNT_BILLING_CSP);
      const accountHtml = await accountResponse.text();
      expect(accountHtml).toContain('<link rel="stylesheet" href="/account/styles.css">');
      expect(accountHtml).toContain('<nav aria-label="Takoserver"><a href="/">Takoserver</a>');
      expect(accountHtml).toContain('href="/#deploy"');
      expect(accountHtml).toContain('href="/terms"');
      expect(accountHtml).toContain("takoform.com/v1");
      expect(accountHtml).toContain("takos-inc/edge");
      expect(accountHtml).toContain("takos-inc/takoform");
      expect(accountHtml).not.toContain("tako0614/takoform");
      assertZeroJsZeroInlineStyle(accountHtml);
    } finally {
      f.db.close();
    }
  });

  test("serves /account/styles.css publicly with strict headers and wires it into /account, /account/signin, and /takoform/v1/login/approve", async () => {
    const f = await createOperatorFixture();
    try {
      // Public GET without session cookie succeeds
      const cssGet = await f.app.fetch(
        new Request(`${ORIGIN}/account/styles.css`, { headers: { host: HOST } }),
      );
      expect(cssGet.status).toBe(200);
      expect(cssGet.headers.get("content-type")).toBe("text/css; charset=utf-8");
      expect(cssGet.headers.get("x-content-type-options")).toBe("nosniff");
      expect(cssGet.headers.get("cache-control")).toBe("public, max-age=3600");
      expect(cssGet.headers.get("referrer-policy")).toBe("same-origin");
      expect(cssGet.headers.get("access-control-allow-origin")).toBeNull();
      const cssBody = await cssGet.text();
      expect(cssBody).toContain("color-scheme: light dark");
      expect(cssBody).toContain("--surface-0: #ffffff");
      expect(cssBody).toContain("--surface-0: #0a0b0d");
      expect(cssBody).toContain("--accent: #b0301f");
      expect(cssBody).toContain(".tako-body");
      expect(cssBody).toContain(".kpi-grid");
      expect(cssBody).toContain(".tabs");

      // Public HEAD returns empty body with identical headers
      const cssHead = await f.app.fetch(
        new Request(`${ORIGIN}/account/styles.css`, { method: "HEAD", headers: { host: HOST } }),
      );
      expect(cssHead.status).toBe(200);
      expect(cssHead.headers.get("content-type")).toBe("text/css; charset=utf-8");
      expect(await cssHead.text()).toBe("");

      // Non-GET/HEAD methods return 405 without CORS wildcard
      const cssPost = await f.app.fetch(
        new Request(`${ORIGIN}/account/styles.css`, {
          method: "POST",
          headers: { host: HOST, origin: "https://evil.example" },
        }),
      );
      expect(cssPost.status).toBe(405);
      expect(cssPost.headers.get("allow")).toBe("GET, HEAD");
      assertStrictSsrHeaders(cssPost);

      // Login approval page also links /account/styles.css under style-src 'self' with zero inline styles/scripts
      const { cookie } = await f.signInThroughSsr("style-owner");
      const approveRes = await f.app.fetch(
        new Request(`${V1_ROOT}/login/approve`, { headers: { host: HOST, cookie } }),
      );
      expect(approveRes.status).toBe(200);
      assertStrictSsrHeaders(approveRes, EXPECTED_CSP);
      const approveHtml = await approveRes.text();
      expect(approveHtml).toContain('<link rel="stylesheet" href="/account/styles.css">');
      expect(approveHtml).toContain('class="tako-mark"');
      assertZeroJsZeroInlineStyle(approveHtml);
    } finally {
      f.db.close();
    }
  });

  test("renders Takoform v1 Overview KPIs, Resources, Operations, Billing & Usage (with allowance close), Access & CLI tabs, and enforces strict cross-org isolation", async () => {
    let nowMs = Date.now();
    const clock = () => new Date(nowMs);
    const f = await createOperatorFixture({ v1Extra: { maxPageSize: 2 }, clock });
    try {
      const ledger = createLedger(f.sql, clock);

      const createOrgAndSession = async (subject: string, orgName: string) => {
        const { cookie } = await f.signInThroughSsr(subject);
        const firstAccount = await f.app.fetch(
          new Request(`${ORIGIN}/account`, { headers: { host: HOST, cookie } }),
        );
        const createOrgCsrf = extractFormInput(
          await firstAccount.text(),
          "/account/organizations",
          "csrf",
        );
        const orgRes = await f.app.fetch(
          formPost("/account/organizations", { name: orgName, csrf: createOrgCsrf }, { cookie }),
        );
        const orgId = must(
          new URL(orgRes.headers.get("location") ?? "", ORIGIN).searchParams.get("org"),
          "orgId",
        );
        const sessionToken = cookie.slice("__Host-takoserver_session=".length);
        const v1Req = (path: string, init: RequestInit = {}) =>
          f.app.fetch(
            new Request(`${V1_ROOT}${path}`, {
              ...init,
              headers: {
                authorization: `Bearer ${sessionToken}`,
                "takoform-organization": orgId,
                ...(init.headers as Record<string, string> | undefined),
              },
            }),
          );
        return { cookie, orgId, sessionToken, v1Req };
      };

      const orgA = await createOrgAndSession("console-alice", "Alpha Org");
      const orgB = await createOrgAndSession("console-bob", "Beta Org");

      // Fund both organizations' wallets ($50.00 each)
      await ledger.fund({
        organizationId: orgA.orgId,
        fundingRef: "fund_alpha_1",
        amountMicros: 50_000_000,
        kind: "purchased",
        consumptionClass: "purchased",
      });
      await ledger.fund({
        organizationId: orgB.orgId,
        fundingRef: "fund_beta_1",
        amountMicros: 50_000_000,
        kind: "purchased",
        consumptionClass: "purchased",
      });

      // Fetch offerings across pages (maxPageSize is 2!)
      const offerings: { id: string; revision: string; form: string; pricing: string }[] = [];
      let offCursor: string | null = null;
      do {
        const res = await f.app.fetch(
          new Request(
            `${V1_ROOT}/offerings${offCursor ? `?cursor=${encodeURIComponent(offCursor)}` : ""}`,
          ),
        );
        expect(res.status).toBe(200);
        const page = (await res.json()) as {
          items: { id: string; revision: string; form: string; pricing: string }[];
          nextCursor: string | null;
        };
        offerings.push(...page.items);
        offCursor = page.nextCursor;
      } while (offCursor);

      const offeringFor = (formUrl: string) => {
        const found = offerings.find((item) => item.form === formUrl);
        if (!found) throw new Error(`missing offering for ${formUrl}`);
        return found;
      };

      // Open standing Org Wallet allowances for Org A and Org B
      const openAllowance = async (
        v1Req: typeof orgA.v1Req,
        maxAmount: string,
        clientReference: string,
      ) => {
        const res = await v1Req("/allowances", {
          method: "POST",
          headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
          body: JSON.stringify({
            method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
            asset: "USD",
            maxAmount,
            windowSeconds: null,
            clientReference,
          }),
        });
        expect(res.status).toBe(200);
        return (await res.json()) as { id: string; status: string };
      };

      const allowanceA = await openAllowance(orgA.v1Req, "12", "alpha-prod-budget");
      const allowanceB = await openAllowance(orgB.v1Req, "15", "beta-secret-budget");

      const createV1Resource = async (
        v1Req: typeof orgA.v1Req,
        form: string,
        name: string,
        spec: Record<string, unknown>,
        allowanceId: string | null,
      ) => {
        const off = offeringFor(form);
        const res = await v1Req("/resources", {
          method: "POST",
          headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
          body: JSON.stringify({
            form,
            name,
            spec,
            settlement: {
              offering: { id: off.id, revision: off.revision },
              ...(off.pricing === "free" ? {} : { allowanceId }),
            },
          }),
        });
        const resText = await res.text();
        expect(res.status, `${name}: ${resText}`).toBe(202);
        const op = JSON.parse(resText) as { id: string; resourceUid: string };
        await f.app.drainTakoformV1();
        return op;
      };

      // Org A resources: KV, ModuleWorker + WorkerEndpoint (failed because worker has no ready deployment!), plus ready WorkerBundle -> WorkerVersion -> WorkerDeployment -> WorkerEndpoint!
      const kvA1 = await createV1Resource(
        orgA.v1Req,
        EDGE_FORM_URLS.EdgeKVNamespace,
        "alpha-cache",
        {},
        allowanceA.id,
      );
      const kvA2 = await createV1Resource(
        orgA.v1Req,
        EDGE_FORM_URLS.EdgeKVNamespace,
        "alpha-sessions",
        {},
        allowanceA.id,
      );
      const workerA = await createV1Resource(
        orgA.v1Req,
        EDGE_FORM_URLS.ModuleWorker,
        "alpha-api",
        {},
        allowanceA.id,
      );
      // Create a ready WorkerBundle + WorkerVersion + WorkerDeployment + WorkerEndpoint so we get a clickable https://<hostname>/ output!
      const bundleA = await createV1Resource(
        orgA.v1Req,
        EDGE_FORM_URLS.WorkerBundle,
        "alpha-bundle",
        {
          artifact: {
            url: "https://artifacts.example.invalid/alpha-bundle.json",
            sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          },
        },
        allowanceA.id,
      );
      const versionA = await createV1Resource(
        orgA.v1Req,
        EDGE_FORM_URLS.WorkerVersion,
        "alpha-v1",
        {
          worker: { resourceUid: workerA.resourceUid },
          bundle: { resourceUid: bundleA.resourceUid },
          handlers: ["fetch"],
        },
        allowanceA.id,
      );
      await createV1Resource(
        orgA.v1Req,
        EDGE_FORM_URLS.WorkerDeployment,
        "alpha-deploy",
        {
          worker: { resourceUid: workerA.resourceUid },
          versions: [{ workerVersion: { resourceUid: versionA.resourceUid }, weight: 10000 }],
        },
        allowanceA.id,
      );
      const liveEndpointA = await createV1Resource(
        orgA.v1Req,
        EDGE_FORM_URLS.WorkerEndpoint,
        "alpha-live-endpoint",
        { worker: { resourceUid: workerA.resourceUid } },
        allowanceA.id,
      );

      // Produce a real failed operation + error resource by expiring an undispatched operation past operationTimeoutSeconds
      const kvOff = offeringFor(EDGE_FORM_URLS.EdgeKVNamespace);
      const timedOutRes = await orgA.v1Req("/resources", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
        body: JSON.stringify({
          form: EDGE_FORM_URLS.EdgeKVNamespace,
          name: "alpha-timed-out-kv",
          spec: {},
          settlement: {
            offering: { id: kvOff.id, revision: kvOff.revision },
            allowanceId: allowanceA.id,
          },
        }),
      });
      expect(timedOutRes.status).toBe(202);
      const failedOpA = (await timedOutRes.json()) as { id: string; resourceUid: string };
      nowMs += 305_000;
      await f.app.drainTakoformV1();

      // Read live endpoint hostname from v1 API so we can assert the exact clickable URL in the Resources tab
      const liveEpRes = await orgA.v1Req(`/resources/${liveEndpointA.resourceUid}`);
      expect(liveEpRes.status).toBe(200);
      const liveEpData = (await liveEpRes.json()) as {
        output: { hostname?: string; url?: string };
      };
      const expectedEndpointUrl = must(liveEpData.output.url, "live endpoint url");
      expect(expectedEndpointUrl).toStartWith("https://");

      // Record metered usage on Org A's KV so Billing & Usage shows usage rows & estimatedSpend > 0
      const settlementEngine = must(f.app.takoformV1Host?.settlement, "v1 settlement engine");
      const nowIso = clock().toISOString();
      await settlementEngine.recordMeteredUsage({
        principal: { principal: `org:${orgA.orgId}`, label: "Alpha Org" },
        resourceUid: kvA1.resourceUid,
        meter: EDGE_METER_URLS["kv-reads"],
        quantity: "2500000",
        periodStart: nowIso,
        periodEnd: nowIso,
        dedupeKey: "usage-kv-alpha-1",
      });

      // Org B resources: distinct secret name so we can verify zero leakage to Org A!
      const kvB = await createV1Resource(
        orgB.v1Req,
        EDGE_FORM_URLS.EdgeKVNamespace,
        "beta-confidential-kv",
        {},
        allowanceB.id,
      );

      // 1. Overview tab: KPIs, live endpoints, quickstart, recent ops, zero JS/inline styles
      const overviewRes = await f.app.fetch(
        new Request(`${ORIGIN}/account?org=${encodeURIComponent(orgA.orgId)}`, {
          headers: { host: HOST, cookie: orgA.cookie },
        }),
      );
      expect(overviewRes.status).toBe(200);
      assertStrictSsrHeaders(overviewRes, EXPECTED_ACCOUNT_BILLING_CSP);
      const overviewHtml = await overviewRes.text();
      assertZeroJsZeroInlineStyle(overviewHtml);
      expect(overviewHtml).toContain("Active Resources");
      expect(overviewHtml).toContain("Available Balance");
      expect(overviewHtml).toContain("Active CLI Sessions");
      expect(overviewHtml).toContain("Advertised Forms");
      expect(overviewHtml).toContain("Live Endpoints &amp; Quickstart");
      expect(overviewHtml).toContain("Recent Operations");
      expect(overviewHtml).toContain(`endpoint = &quot;${ORIGIN}&quot;`);
      expect(overviewHtml).toContain("takos-inc/edge");
      expect(overviewHtml).toContain("takos-inc/takoform");
      expect(overviewHtml).toContain("TAKOFORM_ENDPOINT");
      expect(overviewHtml).toContain("$38.00 USD"); // $50 funded - $12 escrowed
      expect(overviewHtml).toContain('aria-current="page">Overview</a>');
      expect(overviewHtml).not.toContain("beta-confidential-kv");
      expect(overviewHtml).not.toContain(kvB.resourceUid);

      // 2. Resources tab: listing, pagination, form/phase filtering, clickable endpoint URL, inspect details
      const resPage1 = await f.app.fetch(
        new Request(`${ORIGIN}/account?org=${encodeURIComponent(orgA.orgId)}&tab=resources`, {
          headers: { host: HOST, cookie: orgA.cookie },
        }),
      );
      expect(resPage1.status).toBe(200);
      assertStrictSsrHeaders(resPage1, EXPECTED_CSP);
      const resHtml1 = await resPage1.text();
      assertZeroJsZeroInlineStyle(resHtml1);
      expect(resHtml1).toContain('aria-current="page">Resources</a>');
      expect(resHtml1).toContain("Next page &rarr;");
      expect(resHtml1).toContain("<summary>Inspect</summary>");
      expect(resHtml1).not.toContain("beta-confidential-kv");
      expect(resHtml1).not.toContain(kvB.resourceUid);

      // Follow Next page cursor
      const nextCursorMatch = /tab=resources&amp;cursor=([^"&]+)/u.exec(resHtml1);
      const nextCursor = decodeURIComponent(must(nextCursorMatch?.[1], "resources nextCursor"));
      const resPage2 = await f.app.fetch(
        new Request(
          `${ORIGIN}/account?org=${encodeURIComponent(orgA.orgId)}&tab=resources&cursor=${encodeURIComponent(nextCursor)}`,
          { headers: { host: HOST, cookie: orgA.cookie } },
        ),
      );
      expect(resPage2.status).toBe(200);
      const resHtml2 = await resPage2.text();
      expect(resHtml2).toContain("&larr; First page");

      // Filter by Form=WorkerEndpoint & phase=idle -> shows live clickable endpoint URL!
      const endpointRes = await f.app.fetch(
        new Request(
          `${ORIGIN}/account?org=${encodeURIComponent(orgA.orgId)}&tab=resources&form=${encodeURIComponent(EDGE_FORM_URLS.WorkerEndpoint)}&phase=idle`,
          { headers: { host: HOST, cookie: orgA.cookie } },
        ),
      );
      expect(endpointRes.status).toBe(200);
      const endpointHtml = await endpointRes.text();
      expect(endpointHtml).toContain("alpha-live-endpoint");
      expect(endpointHtml).toContain(liveEndpointA.resourceUid);
      expect(endpointHtml).toContain(`href="${expectedEndpointUrl}"`);
      expect(endpointHtml).not.toContain("alpha-timed-out-kv");
      expect(endpointHtml).not.toContain("alpha-cache");

      // Filter by phase=error -> shows timed-out KV with Last Error inside Inspect drawer
      const errorResources = await f.app.fetch(
        new Request(
          `${ORIGIN}/account?org=${encodeURIComponent(orgA.orgId)}&tab=resources&phase=error`,
          { headers: { host: HOST, cookie: orgA.cookie } },
        ),
      );
      expect(errorResources.status).toBe(200);
      const errorResHtml = await errorResources.text();
      expect(errorResHtml).toContain("alpha-timed-out-kv");
      expect(errorResHtml).toContain("Last Error");
      expect(errorResHtml).toContain("execution_failed");

      // Invalid cursor falls back gracefully with warning banner (200, not 500/503)
      const badCursorRes = await f.app.fetch(
        new Request(
          `${ORIGIN}/account?org=${encodeURIComponent(orgA.orgId)}&tab=resources&cursor=not-a-valid-cursor`,
          { headers: { host: HOST, cookie: orgA.cookie } },
        ),
      );
      expect(badCursorRes.status).toBe(200);
      expect(await badCursorRes.text()).toContain("Pagination cursor expired or invalid.");

      // 3. Operations tab: listing, status/resource filtering, error diagnostics, pagination
      const opsFailed = await f.app.fetch(
        new Request(
          `${ORIGIN}/account?org=${encodeURIComponent(orgA.orgId)}&tab=operations&resource=${encodeURIComponent(failedOpA.resourceUid)}&status=failed`,
          { headers: { host: HOST, cookie: orgA.cookie } },
        ),
      );
      expect(opsFailed.status).toBe(200);
      assertStrictSsrHeaders(opsFailed, EXPECTED_CSP);
      const opsFailedHtml = await opsFailed.text();
      assertZeroJsZeroInlineStyle(opsFailedHtml);
      expect(opsFailedHtml).toContain('aria-current="page">Operations</a>');
      expect(opsFailedHtml).toContain(failedOpA.id);
      expect(opsFailedHtml).toContain("Error diagnostics");
      expect(opsFailedHtml).toContain("execution_failed");
      expect(opsFailedHtml).not.toContain(kvA2.resourceUid);
      expect(opsFailedHtml).not.toContain(kvB.resourceUid);

      // Unfiltered operations tab paginates (maxPageSize = 2)
      const opsPage1 = await f.app.fetch(
        new Request(`${ORIGIN}/account?org=${encodeURIComponent(orgA.orgId)}&tab=operations`, {
          headers: { host: HOST, cookie: orgA.cookie },
        }),
      );
      expect(opsPage1.status).toBe(200);
      const opsHtml1 = await opsPage1.text();
      expect(opsHtml1).toContain("Next page &rarr;");

      // 4. Billing & Usage tab: v1 billing summary, allowances, usage rows, receipts, CSRF-protected close POST
      const billingRes = await f.app.fetch(
        new Request(`${ORIGIN}/account?org=${encodeURIComponent(orgA.orgId)}&tab=billing`, {
          headers: { host: HOST, cookie: orgA.cookie },
        }),
      );
      expect(billingRes.status).toBe(200);
      assertStrictSsrHeaders(billingRes, EXPECTED_ACCOUNT_BILLING_CSP);
      const billingHtml = await billingRes.text();
      assertZeroJsZeroInlineStyle(billingHtml);
      expect(billingHtml).toContain('aria-current="page">Billing &amp; Usage</a>');
      expect(billingHtml).toContain("Takoform v1 Billing Summary");
      expect(billingHtml).toContain("Allowances");
      expect(billingHtml).toContain("Latest Receipts");
      expect(billingHtml).toContain(allowanceA.id);
      expect(billingHtml).toContain("alpha-prod-budget");
      expect(billingHtml).toContain("kv-reads");
      expect(billingHtml).toContain("2500000");
      expect(billingHtml).toContain("funding");
      expect(billingHtml).not.toContain(allowanceB.id);
      expect(billingHtml).not.toContain("beta-secret-budget");

      const closeAction = `/account/takoform-v1/allowances/${encodeURIComponent(allowanceA.id)}/close`;
      const closeCsrf = extractFormInput(billingHtml, closeAction, "csrf");

      // Bad CSRF rejected on allowance close
      expect(
        (
          await f.app.fetch(
            formPost(
              closeAction,
              { organizationId: orgA.orgId, csrf: "wrong-csrf" },
              { cookie: orgA.cookie },
            ),
          )
        ).status,
      ).toBe(403);

      // Cross-origin POST rejected on allowance close
      expect(
        (
          await f.app.fetch(
            formPost(
              closeAction,
              { organizationId: orgA.orgId, csrf: closeCsrf },
              { cookie: orgA.cookie, origin: "https://evil.example" },
            ),
          )
        ).status,
      ).toBe(403);

      // Missing explicit confirmation checkbox is rejected 400 so one click cannot halt apps.
      expect(
        (
          await f.app.fetch(
            formPost(
              closeAction,
              { organizationId: orgA.orgId, csrf: closeCsrf },
              { cookie: orgA.cookie },
            ),
          )
        ).status,
      ).toBe(400);

      // Valid CSRF + explicit confirmation closes Org A's allowance and redirects to tab=billing&notice=allowance_closed
      const closeRes = await f.app.fetch(
        formPost(
          closeAction,
          { organizationId: orgA.orgId, csrf: closeCsrf, confirmClose: "yes" },
          { cookie: orgA.cookie },
        ),
      );
      expect(closeRes.status).toBe(303);
      assertStrictSsrHeaders(closeRes, EXPECTED_CSP);
      expect(closeRes.headers.get("location")).toBe(
        `/account?org=${encodeURIComponent(orgA.orgId)}&tab=billing&notice=allowance_closed`,
      );

      // Reload Billing & Usage: allowance is closed, Final Settlement & invoice receipt visible
      const billingAfter = await f.app.fetch(
        new Request(`${ORIGIN}${closeRes.headers.get("location")}`, {
          headers: { host: HOST, cookie: orgA.cookie },
        }),
      );
      expect(billingAfter.status).toBe(200);
      const billingAfterHtml = await billingAfter.text();
      expect(billingAfterHtml).toContain("Allowance close requested.");
      expect(billingAfterHtml).toContain("Final Settlement");
      expect(billingAfterHtml).toContain("client_requested");
      expect(billingAfterHtml).toContain("invoice");

      // Re-closing already closed allowance fails cleanly with 409
      const reclose = await f.app.fetch(
        formPost(
          closeAction,
          { organizationId: orgA.orgId, csrf: closeCsrf, confirmClose: "yes" },
          { cookie: orgA.cookie },
        ),
      );
      expect(reclose.status).toBe(409);

      // 5. Access & CLI tab
      const accessRes = await f.app.fetch(
        new Request(`${ORIGIN}/account?org=${encodeURIComponent(orgA.orgId)}&tab=access`, {
          headers: { host: HOST, cookie: orgA.cookie },
        }),
      );
      expect(accessRes.status).toBe(200);
      assertStrictSsrHeaders(accessRes, EXPECTED_CSP);
      const accessHtml = await accessRes.text();
      assertZeroJsZeroInlineStyle(accessHtml);
      expect(accessHtml).toContain('aria-current="page">Access &amp; CLI</a>');
      expect(accessHtml).toContain("OpenTofu &amp; CLI Authentication");
      expect(accessHtml).toContain(`export TAKOFORM_ENDPOINT=&quot;${ORIGIN}&quot;`);
      expect(accessHtml).toContain("TAKOFORM_TOKEN");
      expect(accessHtml).toContain("Active Takoform v1 Login Sessions");
      expect(accessHtml).toContain("Legacy Organization API Keys");
      expect(accessHtml).toContain("Alpha Org");
      expect(accessHtml).not.toContain("Beta Org");

      // 6. Strict cross-org isolation: Org A CANNOT view ANY tab of Org B or close Org B's allowance!
      for (const tab of ["overview", "resources", "operations", "billing", "access"] as const) {
        const crossOrgRead = await f.app.fetch(
          new Request(`${ORIGIN}/account?org=${encodeURIComponent(orgB.orgId)}&tab=${tab}`, {
            headers: { host: HOST, cookie: orgA.cookie },
          }),
        );
        expect(crossOrgRead.status).toBe(403);
        const text = await crossOrgRead.text();
        expect(text).not.toContain("Beta Org");
        expect(text).not.toContain("beta-confidential-kv");
        expect(text).not.toContain(allowanceB.id);
      }

      // Org A attempting to close Org B's allowance fails closed (403) with Org B's orgId or Org A's orgId
      const closeOrgBAction = `/account/takoform-v1/allowances/${encodeURIComponent(allowanceB.id)}/close`;
      expect(
        (
          await f.app.fetch(
            formPost(
              closeOrgBAction,
              { organizationId: orgB.orgId, csrf: closeCsrf },
              { cookie: orgA.cookie },
            ),
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await f.app.fetch(
            formPost(
              closeOrgBAction,
              { organizationId: orgA.orgId, csrf: closeCsrf },
              { cookie: orgA.cookie },
            ),
          )
        ).status,
      ).toBe(403);

      // Even if Org B's real CSRF token were leaked to Org A, Org A's session binding fails CSRF -> 403!
      const orgBBilling = await f.app.fetch(
        new Request(`${ORIGIN}/account?org=${encodeURIComponent(orgB.orgId)}&tab=billing`, {
          headers: { host: HOST, cookie: orgB.cookie },
        }),
      );
      const orgBCloseCsrf = extractFormInput(await orgBBilling.text(), closeOrgBAction, "csrf");
      expect(
        (
          await f.app.fetch(
            formPost(
              closeOrgBAction,
              { organizationId: orgB.orgId, csrf: orgBCloseCsrf },
              { cookie: orgA.cookie },
            ),
          )
        ).status,
      ).toBe(403);

      // Confirm Org B's allowance is STILL active!
      const orgBAllowanceCheck = await orgB.v1Req(`/allowances/${allowanceB.id}`);
      expect(orgBAllowanceCheck.status).toBe(200);
      expect(((await orgBAllowanceCheck.json()) as { status: string }).status).toBe("active");
    } finally {
      f.db.close();
    }
  });
});
