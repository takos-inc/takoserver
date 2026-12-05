import { describe, expect, test } from "bun:test";
import pricing from "../config/shared-hosted-pricing.json";
import { sanitizeReturnTo } from "../src/account-ssr.ts";
import { buildApp } from "../src/app.ts";
import { type BillingConfig, parseBillingConfig } from "../src/billing-config.ts";
import { createGoogleIdentity } from "../src/google-identity.ts";
import { resolveIdentity } from "../src/identity-setup.ts";
import { base64UrlEncode } from "../src/json.ts";
import { createMemoryObjectStore } from "../src/objects-mem.ts";
import { signOperatorAssertion } from "../src/operator-key.ts";
import { createOrgTopUps } from "../src/org-top-up.ts";
import { resolvePayment } from "../src/payment-setup.ts";
import { createSqliteSql } from "../src/sql-sqlite.ts";
import {
  createStripeBillingClient,
  createStripeBillingPortal,
} from "../src/stripe-billing-client.ts";
import { createStripeClient } from "../src/stripe-settlement.ts";
import { parseTakoformV1ApplicationConfig } from "../src/takoform-v1/config.ts";
import { applyTakoformV1Schema } from "../src/takoform-v1/schema.ts";
import { createTakosIdIdentity } from "../src/takos-id-identity.ts";
import { migratedDatabase } from "./helpers/migrated-database.ts";
import { TEST_TAKOFORM_V2_CONFIG } from "./helpers/takoform-v2-config.ts";

const ORIGIN = "https://api.takoserver.test";
const HOST = new URL(ORIGIN).host;
const V1_ROOT = `${ORIGIN}/takoform/v1`;
const V1_CURSOR_KEY = Buffer.alloc(32, 0x42).toString("base64url");

const EXPECTED_CSP =
  "default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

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

function v1Config() {
  const parsed = parseTakoformV1ApplicationConfig(
    JSON.stringify({
      enableSettlement: true,
      termsUrl: "https://takoserver.test/terms",
      publicForms: true,
      publicOfferings: true,
      usageDelayLimitSeconds: 0,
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

function assertStrictSsrHeaders(response: Response): void {
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-frame-options")).toBe("DENY");
  expect(response.headers.get("content-security-policy")).toBe(EXPECTED_CSP);
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("access-control-allow-origin")).toBeNull();
  expect(response.headers.get("access-control-allow-credentials")).toBeNull();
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
  options: { readonly stripeFetch?: (request: Request) => Promise<Response> } = {},
) {
  const db = migratedDatabase();
  const sql = createSqliteSql(db);
  await applyTakoformV1Schema(sql);
  const clock = () => new Date();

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
    if (request.method === "POST" && url.pathname === "/v1/checkout/sessions") {
      return Response.json({
        id: "cs_test_topup_1",
        livemode: false,
        url: "https://checkout.stripe.com/c/pay/cs_test_topup_1",
      });
    }
    if (request.method === "POST" && url.pathname === "/v1/billing_portal/sessions") {
      return Response.json({
        id: "bps_test_portal_1",
        object: "billing_portal.session",
        livemode: false,
        url: "https://billing.stripe.com/p/session/test_portal_1",
      });
    }
    return new Response("", { status: 404 });
  };

  // Console-less payment setup: consoleOrigin is deliberately omitted!
  const payment = resolvePayment({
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
    settlement: must(payment.settlement, "settlement"),
    checkout: payment.checkout,
    billingPortal: payment.billingPortal,
    billingConfig,
    publicOrigin: ORIGIN,
    // consoleOrigin deliberately undefined!
    forms: [],
    hostForms: [],
    offerings: [],
    v2: TEST_TAKOFORM_V2_CONFIG,
    v1: v1Config(),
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
    const csrfCookie = extractSetCookiePair(getRes, "takoserver_signin_csrf");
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
    const cookie = extractSetCookiePair(postRes, "takoserver_session");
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

      // 4. Create an organization via POST /account/organizations (user initially has none)
      const emptyAccount = await f.app.fetch(
        new Request(`${ORIGIN}/account`, { headers: { host: HOST, cookie } }),
      );
      expect(emptyAccount.status).toBe(200);
      assertStrictSsrHeaders(emptyAccount);
      const emptyHtml = await emptyAccount.text();
      expect(emptyHtml).toContain("alice@example.test");
      expect(emptyHtml).toContain("You do not own any organizations yet.");
      const createOrgCsrf = extractFormInput(emptyHtml, "/account/organizations", "csrf");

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

      // 5. Return to /takoform/v1/login/approve with session cookie and approve login1
      const approvePage = await f.app.fetch(
        new Request(`${ORIGIN}${redirectLocation}`, { headers: { host: HOST, cookie } }),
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
      const sessionToken = cookie.slice("takoserver_session=".length);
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

      // 8. Load GET /account -> verify org, sessions, legacy API key, and wallet balance appear
      const accountRes = await f.app.fetch(
        new Request(`${ORIGIN}/account`, { headers: { host: HOST, cookie } }),
      );
      expect(accountRes.status).toBe(200);
      assertStrictSsrHeaders(accountRes);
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
        clearedCookies.some((c) => c.startsWith("takoserver_session=;") && c.includes("Max-Age=0")),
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

  test("console-less Stripe Checkout + idempotent GET /account?checkout=cs_... + Stripe Billing Portal", async () => {
    let checkoutOrgId = "";
    const stripeCalls: { method: string; path: string; body: string }[] = [];
    const f = await createOperatorFixture({
      stripeFetch: async (request) => {
        const url = new URL(request.url);
        const body = request.method === "POST" ? await request.text() : "";
        stripeCalls.push({ method: request.method, path: url.pathname, body });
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
          return Response.json({
            id: "bps_test_portal_99",
            object: "billing_portal.session",
            livemode: false,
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
      const html = await accountPage.text();
      expect(html).toContain("Top up via Stripe Checkout");
      expect(html).toContain("Manage billing in Stripe Portal");

      // 1. Begin console-less Stripe Checkout -> success_url points to ${ORIGIN}/account?checkout={CHECKOUT_SESSION_ID}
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
      expect(sentForm.get("success_url")).toBe(`${ORIGIN}/account?checkout={CHECKOUT_SESSION_ID}`);
      expect(sentForm.get("cancel_url")).toBe(`${ORIGIN}/account?checkout=cancelled`);
      expect(sentForm.get("line_items[0][price_data][unit_amount]")).toBe("2500");

      // 2. Return from Stripe Checkout (including cross-site navigate headers) -> verifies & credits $25.00
      const returned = await f.app.fetch(
        new Request(`${ORIGIN}/account?checkout=cs_test_consoleless_25`, {
          headers: {
            host: HOST,
            cookie,
            "sec-fetch-site": "cross-site",
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
          },
        }),
      );
      expect(returned.status).toBe(200);
      assertStrictSsrHeaders(returned);
      const returnedHtml = await returned.text();
      expect(returnedHtml).toContain("Payment verified: $25.00 USD credited to Billing Org.");
      expect(returnedHtml).toContain("$25.00 USD");

      // Replay return -> idempotent, balance stays $25.00 USD (not $50.00!)
      const replayed = await f.app.fetch(
        new Request(`${ORIGIN}/account?checkout=cs_test_consoleless_25`, {
          headers: { host: HOST, cookie },
        }),
      );
      expect(replayed.status).toBe(200);
      expect(await replayed.text()).toContain("Available balance: <strong>$25.00 USD</strong>");

      // Cancelled return shows banner
      const cancelled = await f.app.fetch(
        new Request(`${ORIGIN}/account?checkout=cancelled`, {
          headers: { host: HOST, cookie },
        }),
      );
      expect(cancelled.status).toBe(200);
      expect(await cancelled.text()).toContain("Checkout was cancelled.");

      // 3. Open Stripe Billing Portal -> 303 to https://billing.stripe.com/p/session/test_99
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
      const portalCall = must(
        stripeCalls.find((c) => c.path === "/v1/billing_portal/sessions"),
        "portalCall",
      );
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
      const oidcCookie = extractSetCookiePair(loginStart, "takoserver_oidc_takos_id");

      // Wrong state rejected
      const badState = await app.fetch(
        new Request(`${ORIGIN}/auth/takos-id/callback?code=authcode1&state=wrong-state`, {
          headers: { host: HOST, cookie: oidcCookie, "sec-fetch-site": "cross-site" },
        }),
      );
      expect(badState.status).toBe(403);

      // Valid callback completes PKCE exchange and sets session cookie
      const callback = await app.fetch(
        new Request(
          `${ORIGIN}/auth/takos-id/callback?code=authcode1&state=${encodeURIComponent(state)}`,
          { headers: { host: HOST, cookie: oidcCookie, "sec-fetch-site": "cross-site" } },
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

      const sessionCookie = extractSetCookiePair(callback, "takoserver_session");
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
      const googleCookie = extractSetCookiePair(loginStart, "takoserver_oidc_google");
      const rawSetCookie = must(
        loginStart.headers.getSetCookie().find((c) => c.startsWith("takoserver_oidc_google=")),
        "google set-cookie",
      );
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

      // Valid Google form_post succeeds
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
          body: new URLSearchParams({ state, id_token: validToken }).toString(),
        }),
      );
      expect(ok.status).toBe(303);
      assertStrictSsrHeaders(ok);
      expect(ok.headers.get("location")).toBe("/account");
      const sessionCookie = extractSetCookiePair(ok, "takoserver_session");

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
      const victimToken = openRedir.cookie.slice("takoserver_session=".length);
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
        new Request(`${ORIGIN}/account`, { headers: { host: HOST, cookie: openRedir.cookie } }),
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

  test("same-origin POST /v1/sessions sets takoserver_session cookie even without consoleOrigin", async () => {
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
      const cookie = extractSetCookiePair(res, "takoserver_session");
      expect(cookie).toStartWith("takoserver_session=");

      const me = await f.app.fetch(
        new Request(`${ORIGIN}/v1/me`, { headers: { origin: ORIGIN, cookie } }),
      );
      expect(me.status).toBe(200);
    } finally {
      f.db.close();
    }
  });

  test("console-less Stripe helpers validate portal URLs and default org top-ups to /account", async () => {
    // StripeClient.createBillingPortalSession rejects non-billing.stripe.com URLs
    const badPortalClient = createStripeClient({
      secretKey: "sk_test_portal_check",
      fetch: async () =>
        Response.json({
          id: "bps_bad",
          livemode: false,
          url: "https://evil.example/phish",
        }),
    });
    await expect(
      badPortalClient.createBillingPortalSession({
        customerId: "cus_valid_1",
        returnUrl: `${ORIGIN}/account`,
      }),
    ).rejects.toMatchObject({ code: "unavailable" });

    // StripeBillingClient billing_portal/sessions + createStripeBillingPortal
    const billingClient = createStripeBillingClient({
      secretKey: "sk_test_portal_check",
      fetch: async (request) => {
        expect(new URL(request.url).pathname).toBe("/v1/billing_portal/sessions");
        return Response.json({
          id: "bps_valid_1",
          object: "billing_portal.session",
          livemode: false,
          url: "https://billing.stripe.com/p/session/test_ok",
        });
      },
    });
    const portal = createStripeBillingPortal(billingClient);
    expect(
      await portal.createSession({
        customerId: "cus_valid_1",
        returnUrl: `${ORIGIN}/account`,
      }),
    ).toEqual({ url: "https://billing.stripe.com/p/session/test_ok" });

    // createOrgTopUps with publicOrigin (no consoleOrigin) defaults to ${publicOrigin}/account
    const db = migratedDatabase();
    const sql = createSqliteSql(db);
    try {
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
      expect(capturedSuccessUrl).toBe(`${ORIGIN}/account?checkout={CHECKOUT_SESSION_ID}`);
      expect(capturedCancelUrl).toBe(`${ORIGIN}/account?checkout=cancelled`);
    } finally {
      db.close();
    }
  });
});
