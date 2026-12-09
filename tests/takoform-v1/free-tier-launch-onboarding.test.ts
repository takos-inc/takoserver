import { describe, expect, test } from "bun:test";
import pricing from "../../config/shared-hosted-pricing.json";
import type { TakoformV1WorkerLogEntry } from "../../src/account-ssr.ts";
import { createAccountSsr } from "../../src/account-ssr.ts";
import { type AppPorts, buildApp } from "../../src/app.ts";
import { AuthError, createAccounts, parseMaxOrganizationsPerPrincipal } from "../../src/auth.ts";
import { type BillingConfig, parseBillingConfig } from "../../src/billing-config.ts";
import { createGoogleIdentity } from "../../src/google-identity.ts";
import { base64UrlEncode } from "../../src/json.ts";
import { createLedger } from "../../src/ledger.ts";
import { createMemoryObjectStore } from "../../src/objects-mem.ts";
import { createOrgBilling } from "../../src/org-billing.ts";
import {
  createOrgLimitPolicy,
  type OrgUsageWarning,
  type OrgUsageWarningTransport,
} from "../../src/org-limit-policy.ts";
import { type Sql, SqlError } from "../../src/ports.ts";
import { createSqliteSql } from "../../src/sql-sqlite.ts";
import {
  parseTakoformV1ApplicationConfig,
  type TakoformV1ResourceQuotas,
} from "../../src/takoform-v1/config.ts";
import { EDGE_FORM_URLS, EDGE_METER_URLS } from "../../src/takoform-v1/edge-catalog.ts";
import { createTakoserverOrgWalletRailDeps } from "../../src/takoform-v1/org-wallet-bridge.ts";
import {
  createOrgWalletPaymentRailAdapter,
  ORG_WALLET_EXPIRING_CREDIT_WINDOW_PRECONDITION,
  ORG_WALLET_PURE_FREE_CREDIT_PRECONDITION,
  TAKOFORM_V1_PAYMENT_METHODS,
} from "../../src/takoform-v1/payment-rails.ts";
import { temporarilyUnavailable } from "../../src/takoform-v1/problem.ts";
import { applyTakoformV1Schema } from "../../src/takoform-v1/schema.ts";
import { migratedDatabase } from "../helpers/migrated-database.ts";
import { TEST_TAKOFORM_V2_CONFIG } from "../helpers/takoform-v2-config.ts";

const ORIGIN = "https://api.takoserver.test";
const HOST = new URL(ORIGIN).host;
const V1_ROOT = `${ORIGIN}/takoform/v1`;
const V1_CURSOR_KEY = Buffer.alloc(32, 0x61).toString("base64url");
const GOOGLE_CLIENT_ID = "free-tier-launch-client.apps.googleusercontent.com";
const EXPECTED_STRICT_CSP =
  "default-src 'none'; style-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) throw new Error(`missing ${label}`);
  return value;
}

function assertStrictZeroJsPage(response: Response, html: string): void {
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-frame-options")).toBe("DENY");
  expect(response.headers.get("content-security-policy")).toBe(EXPECTED_STRICT_CSP);
  expect(response.headers.get("referrer-policy")).toBe("same-origin");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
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

async function readJson(response: Response) {
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    text,
    body: text ? JSON.parse(text) : null,
  };
}

function makeFreeTierOnlyBillingConfig(): BillingConfig {
  const parsed = parseBillingConfig(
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
  );
  if (!parsed) throw new Error("expected free-tier-only billing config");
  return parsed;
}

async function createFreeTierLaunchFixture(
  initialTime = "2026-10-15T12:00:00.000Z",
  options: {
    readonly maxOrganizationsPerPrincipal?: number;
    readonly resourceQuotas?: TakoformV1ResourceQuotas;
    readonly v1ListWorkerLogs?: AppPorts["v1ListWorkerLogs"];
  } = {},
) {
  const db = migratedDatabase();
  const sql = createSqliteSql(db);
  await applyTakoformV1Schema(sql);
  let currentTime = initialTime;
  const clock = () => new Date(currentTime);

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
  const kid = "google-free-tier-k1";
  const signGoogleIdToken = async (input: {
    readonly nonce: string;
    readonly sub: string;
    readonly email: string;
    readonly name: string;
  }) => {
    const header = base64UrlEncode(
      new TextEncoder().encode(JSON.stringify({ alg: "RS256", typ: "JWT", kid })),
    );
    const nowSeconds = Math.floor(clock().getTime() / 1000);
    const payload = base64UrlEncode(
      new TextEncoder().encode(
        JSON.stringify({
          iss: "https://accounts.google.com",
          aud: GOOGLE_CLIENT_ID,
          sub: input.sub,
          email: input.email,
          email_verified: true,
          name: input.name,
          nonce: input.nonce,
          iat: nowSeconds - 5,
          exp: nowSeconds + 300,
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

  const googleVerifier = createGoogleIdentity({
    clientId: GOOGLE_CLIENT_ID,
    clock,
    fetch: async () =>
      Response.json({ keys: [{ kty: "RSA", kid, alg: "RS256", n: pubJwk.n, e: pubJwk.e }] }),
  });

  // Composite verifier: real RS256 Google OIDC for browser flow, plus direct assertions for
  // seeding existing/legacy sessions across google, github, and takos-id.
  const identity = {
    async verify(input: Parameters<typeof googleVerifier.verify>[0]) {
      if (input.provider === "google" && input.method === "oidc") {
        return googleVerifier.verify(input);
      }
      return {
        providerSubject: input.assertion,
        email: `${input.assertion}@example.test`,
        displayName: `Direct ${input.assertion}`,
      };
    },
  };

  const accounts = createAccounts({
    sql,
    identity,
    clock,
    ...(options.maxOrganizationsPerPrincipal === undefined
      ? {}
      : { maxOrganizationsPerPrincipal: options.maxOrganizationsPerPrincipal }),
  });
  const ledger = createLedger(sql, clock);
  const v1 = must(
    parseTakoformV1ApplicationConfig(
      JSON.stringify({
        enableSettlement: true,
        termsUrl: `${ORIGIN}/terms`,
        publicForms: true,
        publicOfferings: true,
        usageDelayLimitSeconds: 0,
        ...(options.resourceQuotas === undefined ? {} : { resourceQuotas: options.resourceQuotas }),
      }),
      { TAKOSERVER_TAKOFORM_V1_CURSOR_KEY: V1_CURSOR_KEY },
    ),
    "v1 config",
  );

  // Free-tier-only launch configuration: Stripe checkout & billingPortal intentionally omitted!
  const app = buildApp({
    sql,
    clock,
    objects: createMemoryObjectStore(),
    identity,
    identityProviders: [
      { id: "google", displayName: "Google", method: "oidc", clientId: GOOGLE_CLIENT_ID },
    ],
    ...(options.maxOrganizationsPerPrincipal === undefined
      ? {}
      : { maxOrganizationsPerPrincipal: options.maxOrganizationsPerPrincipal }),
    settlement: {
      async verify(): Promise<never> {
        throw new Error("Stripe disabled in free-tier-only launch mode");
      },
    },
    billingConfig: makeFreeTierOnlyBillingConfig(),
    publicOrigin: ORIGIN,
    forms: [],
    hostForms: [],
    offerings: [],
    v2: TEST_TAKOFORM_V2_CONFIG,
    v1,
    v1PricingConfig: pricing,
    v1SimulateMissingBackends: true,
    ...(options.v1ListWorkerLogs === undefined
      ? {}
      : { v1ListWorkerLogs: options.v1ListWorkerLogs }),
  });

  async function completeGoogleOidcSignIn(input: {
    readonly sub: string;
    readonly email: string;
    readonly name: string;
    readonly returnTo?: string;
  }) {
    const startUrl = new URL(`${ORIGIN}/auth/google/login`);
    if (input.returnTo !== undefined) {
      startUrl.searchParams.set("returnTo", input.returnTo);
    }
    const loginStart = await app.fetch(
      new Request(startUrl.toString(), { headers: { host: HOST } }),
    );
    expect(loginStart.status).toBe(303);
    const authUrl = new URL(loginStart.headers.get("location") ?? "");
    const state = must(authUrl.searchParams.get("state"), "state");
    const nonce = must(authUrl.searchParams.get("nonce"), "nonce");
    const googleCookie = extractSetCookiePair(loginStart, "__Host-takoserver_oidc_google");
    const idToken = await signGoogleIdToken({
      nonce,
      sub: input.sub,
      email: input.email,
      name: input.name,
    });
    const callback = await app.fetch(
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
          id_token: idToken,
          iss: "https://accounts.google.com",
        }).toString(),
      }),
    );
    expect(callback.status).toBe(303);
    const cookie = extractSetCookiePair(callback, "__Host-takoserver_session");
    return {
      callback,
      cookie,
      location: callback.headers.get("location") ?? "",
    };
  }

  function v1Request(token: string, path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    if (!headers.has("Authorization")) headers.set("Authorization", `Bearer ${token}`);
    return app.fetch(new Request(`${V1_ROOT}${path}`, { ...init, headers }));
  }

  return {
    db,
    sql,
    app,
    accounts,
    ledger,
    clock,
    setTime(iso: string) {
      currentTime = iso;
    },
    completeGoogleOidcSignIn,
    v1Request,
  };
}

describe("Free-tier-only launch onboarding ($1.50/month Google personal-org + Takoform v1 Direct Login)", () => {
  test("Google OIDC callback -> auto personal org -> 1-click Direct Login -> non-expiring Bearer token -> $1.50 free Allowance -> create/delete resource -> lot-preserving close", async () => {
    const f = await createFreeTierLaunchFixture("2026-10-15T12:00:00.000Z");
    try {
      // 1. Client (Takosumi) starts Direct Login
      const startRes = await readJson(
        await f.app.fetch(
          new Request(`${V1_ROOT}/login`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ clientName: "Takosumi Workspace" }),
          }),
        ),
      );
      expect(startRes.status).toBe(202);
      const login = startRes.body as {
        id: string;
        userCode: string;
        pollSecret: string;
        verificationUrl: string;
      };
      const approvePath = `/takoform/v1/login/approve?userCode=${encodeURIComponent(login.userCode)}`;

      // 2. Unauthenticated browser visiting /takoform/v1/login/approve redirects to /account/signin
      const unauthApprove = await f.app.fetch(
        new Request(`${ORIGIN}${approvePath}`, { headers: { host: HOST } }),
      );
      expect(unauthApprove.status).toBe(303);
      expect(unauthApprove.headers.get("location")).toBe(
        `/account/signin?returnTo=${encodeURIComponent(approvePath)}`,
      );

      // 3. /account/signin displays accurate free-tier-only copy with strict CSP and zero JS
      const signInRes = await f.app.fetch(
        new Request(`${ORIGIN}${unauthApprove.headers.get("location")}`, {
          headers: { host: HOST },
        }),
      );
      expect(signInRes.status).toBe(200);
      const signInHtml = await signInRes.text();
      assertStrictZeroJsPage(signInRes, signInHtml);
      expect(signInHtml).toContain("$1.50/month Free credit included");
      expect(signInHtml).toContain("personal organization");
      expect(signInHtml).toContain("no credit card required");
      expect(signInHtml).toContain("Paid plans and wallet top-ups are not enabled yet.");

      // 4. Google OIDC callback automatically creates the user's single personal organization
      const signedIn = await f.completeGoogleOidcSignIn({
        sub: "google-launch-user-1",
        email: "launch1@example.test",
        name: "Mina Dev",
        returnTo: approvePath,
      });
      expect(signedIn.location).toBe(approvePath);

      const personalRows = await f.sql.query(
        "SELECT principal_id, org_id FROM personal_organizations",
      );
      expect(personalRows).toHaveLength(1);
      const personalOrgId = String(personalRows[0]?.org_id);
      expect(personalOrgId).toStartWith("org_");
      expect(await f.sql.query("SELECT id, name FROM orgs")).toEqual([
        { id: personalOrgId, name: "Mina Dev" },
      ]);

      // Repeat Google OIDC sign-in is 100% idempotent (no duplicate org created)
      const secondSignIn = await f.completeGoogleOidcSignIn({
        sub: "google-launch-user-1",
        email: "launch1@example.test",
        name: "Mina Dev",
        returnTo: approvePath,
      });
      expect(await f.sql.query("SELECT id FROM orgs")).toHaveLength(1);
      expect(await f.sql.query("SELECT org_id FROM personal_organizations")).toHaveLength(1);

      // 5. Direct Login approval page pre-selects personal org with 1-click Approve (no org creation wall!)
      const approveGet = await f.app.fetch(
        new Request(`${ORIGIN}${approvePath}`, {
          headers: { host: HOST, cookie: secondSignIn.cookie },
        }),
      );
      expect(approveGet.status).toBe(200);
      const approveHtml = await approveGet.text();
      assertStrictZeroJsPage(approveGet, approveHtml);
      expect(approveHtml).toContain("Takosumi Workspace");
      expect(approveHtml).toContain(`org:${personalOrgId}`);
      expect(approveHtml).toContain("Mina Dev");
      expect(approveHtml).toContain("Personal");
      expect(approveHtml).not.toContain("Switch organization");
      expect(extractFormInput(approveHtml, "/takoform/v1/login/approve", "organizationId")).toBe(
        personalOrgId,
      );
      const approveCsrf = extractFormInput(approveHtml, "/takoform/v1/login/approve", "csrf");

      const approved = await f.app.fetch(
        formPost(
          "/takoform/v1/login/approve",
          {
            userCode: login.userCode,
            organizationId: personalOrgId,
            csrf: approveCsrf,
            decision: "approve",
          },
          { cookie: secondSignIn.cookie },
        ),
      );
      expect(approved.status).toBe(200);

      // 6. Poll returns Direct Login Bearer token with non-expiring session (expiresAt: null)
      const polled = await readJson(
        await f.app.fetch(
          new Request(`${V1_ROOT}/login/${login.id}/poll`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ pollSecret: login.pollSecret }),
          }),
        ),
      );
      expect(polled.status).toBe(200);
      expect(polled.body.status).toBe("approved");
      expect(polled.body.session.principal).toBe(`org:${personalOrgId}`);
      expect(polled.body.session.expiresAt).toBeNull();
      const directToken = String(polled.body.credential.token);
      expect(directToken).toMatch(/^[0-9a-f]{64}$/u);

      // Verify Direct Login Bearer token works BEFORE user ever visits /account AND survives past the 12h browser cookie TTL
      f.setTime("2026-10-16T12:00:00.000Z"); // +24h (> 12h browser session TTL)
      const expiredBrowserAccount = await f.app.fetch(
        new Request(`${ORIGIN}/account`, {
          headers: { host: HOST, cookie: secondSignIn.cookie },
        }),
      );
      expect(expiredBrowserAccount.status).toBe(303); // browser cookie expired

      const meRes = await readJson(await f.v1Request(directToken, "/me"));
      expect(meRes.status).toBe(200);
      expect(meRes.body.principal).toBe(`org:${personalOrgId}`);

      const listBefore = await readJson(await f.v1Request(directToken, "/allowances"));
      expect(listBefore.status).toBe(200);
      expect(listBefore.body.items).toEqual([]);

      // 7a. Standing org-wallet Allowance (windowSeconds: null) backed by expiring free credit
      //     remains fail-closed (402 anti-hoarding invariant preserved) with hold released cleanly!
      const standingAttempt = await readJson(
        await f.v1Request(directToken, "/allowances", {
          method: "POST",
          headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
          body: JSON.stringify({
            method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
            asset: "USD",
            maxAmount: "1.5",
            windowSeconds: null,
          }),
        }),
      );
      expect(standingAttempt.status).toBe(402);
      expect(standingAttempt.body.detail).toBe(ORG_WALLET_EXPIRING_CREDIT_WINDOW_PRECONDITION);
      expect((await f.ledger.wallet(personalOrgId)).availableMicros).toBe(1_500_000);

      // 7b. Finite-window org-wallet Allowance ending on/before Nov 1 free expiry opens cleanly from $1.50 free credit!
      const secondsUntilNov1MinusBuffer =
        Math.floor((Date.parse("2026-11-01T00:00:00.000Z") - f.clock().getTime()) / 1000) - 60;
      const openAllowance = await readJson(
        await f.v1Request(directToken, "/allowances", {
          method: "POST",
          headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
          body: JSON.stringify({
            method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
            asset: "USD",
            maxAmount: "1.5",
            windowSeconds: secondsUntilNov1MinusBuffer,
            clientReference: "takosumi-monthly-free",
          }),
        }),
      );
      expect(openAllowance.status, openAllowance.text).toBe(200);
      expect(openAllowance.body).toMatchObject({
        status: "active",
        method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
        asset: "USD",
        maxAmount: "1.5",
        availableAmount: "1.5",
        clientReference: "takosumi-monthly-free",
      });
      const allowanceId = String(openAllowance.body.id);

      const listAfter = await readJson(await f.v1Request(directToken, "/allowances"));
      expect(listAfter.status).toBe(200);
      expect(listAfter.body.items).toHaveLength(1);
      expect(listAfter.body.items[0].id).toBe(allowanceId);

      // 8. Create a paid metered Edge Form resource against the free-funded Allowance, incur usage, then delete it
      const createResource = await readJson(
        await f.v1Request(directToken, "/resources", {
          method: "POST",
          headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
          body: JSON.stringify({
            form: EDGE_FORM_URLS.EdgeKVNamespace,
            name: "launch-free-kv",
            spec: {},
            settlement: {
              offering: { id: "EdgeKVNamespace", revision: pricing.revision },
              allowanceId,
            },
          }),
        }),
      );
      expect(createResource.status, createResource.text).toBe(202);
      const resourceUid = String(createResource.body.resourceUid);
      expect(await f.app.drainTakoformV1()).toBeGreaterThanOrEqual(1);

      const readResource = await readJson(
        await f.v1Request(directToken, `/resources/${resourceUid}`),
      );
      expect(readResource.status).toBe(200);
      expect(readResource.body.phase).toBe("idle");
      expect(readResource.body.confirmed).toMatchObject({ generation: 1 });
      const generation = Number(readResource.body.generation);

      // Record $0.30 metered spend (200,000 kv-reads @ $1.50/1M)
      const settlement = must(f.app.takoformV1Host?.settlement, "v1 settlement engine");
      await settlement.recordMeteredUsage({
        principal: { principal: `org:${personalOrgId}`, label: "Mina Dev" },
        resourceUid,
        meter: EDGE_METER_URLS["kv-reads"],
        quantity: "200000",
        periodStart: f.clock().toISOString(),
        periodEnd: f.clock().toISOString(),
        dedupeKey: "launch-free-usage-1",
      });

      // Delete resource with Direct Login Bearer token
      const deleteResource = await readJson(
        await f.v1Request(directToken, `/resources/${resourceUid}`, {
          method: "DELETE",
          headers: {
            "idempotency-key": crypto.randomUUID(),
            "expected-generation": String(generation),
          },
        }),
      );
      expect(deleteResource.status, deleteResource.text).toBe(202);
      expect(await f.app.drainTakoformV1()).toBeGreaterThanOrEqual(1);
      expect((await f.v1Request(directToken, `/resources/${resourceUid}`)).status).toBe(404);

      // 9. Close Allowance -> unused $1.20 returns strictly to plan-included/free with original Nov 1 expiresAt (NEVER purchased!)
      f.setTime("2026-10-20T00:00:00.000Z");
      const closeAllowance = await readJson(
        await f.v1Request(directToken, `/allowances/${allowanceId}/close`, {
          method: "POST",
          headers: { "idempotency-key": crypto.randomUUID() },
        }),
      );
      expect(closeAllowance.status, closeAllowance.text).toBe(200);
      expect(closeAllowance.body.status).toBe("closed");
      expect(closeAllowance.body.settlement).toMatchObject({
        finalAmount: "0.3",
        billedAmount: "0.3",
        refundedAmount: "1.2",
      });

      expect((await f.ledger.wallet(personalOrgId)).availableMicros).toBe(1_200_000);
      const refundedLots = await f.sql.query(
        `SELECT kind, consumption_class, amount_micros, expires_at
         FROM wallet_credit_lots
         WHERE org_id = ? AND ref LIKE 'takoform-v1:escrow-credit:%'`,
        [personalOrgId],
      );
      expect(refundedLots).toEqual([
        {
          kind: "plan-included",
          consumption_class: "free",
          amount_micros: 1_200_000,
          expires_at: "2026-11-01T00:00:00.000Z",
        },
      ]);
      expect(
        await f.sql.query(
          "SELECT * FROM wallet_credit_lots WHERE org_id = ? AND consumption_class = 'purchased'",
          [personalOrgId],
        ),
      ).toEqual([]);

      // Past Nov 1, returned Oct free credit expires to $0
      f.setTime("2026-11-01T00:00:00.000Z");
      expect((await f.ledger.wallet(personalOrgId)).availableMicros).toBe(0);
    } finally {
      f.db.close();
    }
  });

  test("free-tier-only /account renders Monthly Free credit with strict CSP and no Stripe buttons, and a 2nd manually created org gets $0 and cannot open a free Allowance", async () => {
    const f = await createFreeTierLaunchFixture("2026-10-15T12:00:00.000Z");
    try {
      const signedIn = await f.completeGoogleOidcSignIn({
        sub: "google-second-org-user",
        email: "secondorg@example.test",
        name: "Sora Maker",
        returnTo: "/account",
      });

      const [personalRow] = await f.sql.query("SELECT org_id FROM personal_organizations");
      const personalOrgId = String(personalRow?.org_id);
      expect(personalOrgId).toStartWith("org_");

      // 1. /account & /account?tab=billing show $1.50 USD Monthly Free credit, no Stripe buttons, strict CSP
      for (const path of ["/account", "/account?tab=billing"]) {
        const res = await f.app.fetch(
          new Request(`${ORIGIN}${path}`, {
            headers: { host: HOST, cookie: signedIn.cookie },
          }),
        );
        expect(res.status).toBe(200);
        const html = await res.text();
        assertStrictZeroJsPage(res, html);
        expect(html).toContain("Sora Maker");
        expect(html).toContain("Personal");
        expect(html).toContain("Available balance: <strong>$1.50 USD</strong>");
        expect(html).toContain("Monthly Free");
        expect(html).toContain("2026-11-01T00:00:00.000Z");
        expect(html).toContain("no credit card required");
        expect(html).toContain("Paid plans and wallet top-ups are not enabled yet.");
        expect(html).not.toContain("Top up via Stripe Checkout");
        expect(html).not.toContain("Manage billing in Stripe Portal");
        expect(html).not.toContain("/account/billing/checkout");
      }

      // 2. Create a 2nd organization via POST /account/organizations -> does NOT touch personal_organizations
      const overviewHtml = await (
        await f.app.fetch(
          new Request(`${ORIGIN}/account`, {
            headers: { host: HOST, cookie: signedIn.cookie },
          }),
        )
      ).text();
      const createOrgCsrf = extractFormInput(overviewHtml, "/account/organizations", "csrf");
      const createdSecond = await f.app.fetch(
        formPost(
          "/account/organizations",
          { name: "Sora Extra Org", csrf: createOrgCsrf },
          { cookie: signedIn.cookie },
        ),
      );
      expect(createdSecond.status).toBe(303);
      const secondOrgId = must(
        new URL(createdSecond.headers.get("location") ?? "", ORIGIN).searchParams.get("org"),
        "secondOrgId",
      );
      expect(secondOrgId).not.toBe(personalOrgId);
      expect(await f.sql.query("SELECT org_id FROM personal_organizations")).toEqual([
        { org_id: personalOrgId },
      ]);

      // 3. /account?org=<secondOrgId> shows $0.00 USD and non-personal-org free credit notice
      const secondAccountRes = await f.app.fetch(
        new Request(`${ORIGIN}/account?org=${encodeURIComponent(secondOrgId)}`, {
          headers: { host: HOST, cookie: signedIn.cookie },
        }),
      );
      expect(secondAccountRes.status).toBe(200);
      const secondAccountHtml = await secondAccountRes.text();
      assertStrictZeroJsPage(secondAccountRes, secondAccountHtml);
      expect(secondAccountHtml).toContain("Available balance: <strong>$0.00 USD</strong>");
      expect(secondAccountHtml).toContain(
        "Monthly free credit ($1.50 USD/month) applies only to your account&apos;s personal organization.",
      );
      expect(secondAccountHtml).toContain("Paid plans and wallet top-ups are not enabled yet.");
      expect(secondAccountHtml).not.toContain("Top up via Stripe Checkout");

      // 4. Direct Login approval without organizationId still pre-selects personal org for this 2-org user
      const loginStart = await readJson(
        await f.app.fetch(
          new Request(`${V1_ROOT}/login`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ clientName: "Extra Org CLI" }),
          }),
        ),
      );
      const defaultApprove = await f.app.fetch(
        new Request(`${V1_ROOT}/login/approve?userCode=${loginStart.body.userCode}`, {
          headers: { host: HOST, cookie: signedIn.cookie },
        }),
      );
      expect(defaultApprove.status).toBe(200);
      const defaultApproveHtml = await defaultApprove.text();
      assertStrictZeroJsPage(defaultApprove, defaultApproveHtml);
      expect(
        extractFormInput(defaultApproveHtml, "/takoform/v1/login/approve", "organizationId"),
      ).toBe(personalOrgId);
      expect(defaultApproveHtml).toContain("Switch organization");

      // Switch to 2nd org and approve Direct Login for it -> cannot open a free-funded Allowance (402)!
      const secondApprove = await f.app.fetch(
        new Request(
          `${V1_ROOT}/login/approve?userCode=${loginStart.body.userCode}&organizationId=${encodeURIComponent(secondOrgId)}`,
          { headers: { host: HOST, cookie: signedIn.cookie } },
        ),
      );
      expect(secondApprove.status).toBe(200);
      const secondApproveHtml = await secondApprove.text();
      const secondApproveCsrf = extractFormInput(
        secondApproveHtml,
        "/takoform/v1/login/approve",
        "csrf",
      );
      expect(
        (
          await f.app.fetch(
            formPost(
              "/takoform/v1/login/approve",
              {
                userCode: loginStart.body.userCode,
                organizationId: secondOrgId,
                csrf: secondApproveCsrf,
                decision: "approve",
              },
              { cookie: signedIn.cookie },
            ),
          )
        ).status,
      ).toBe(200);
      const polledSecond = await readJson(
        await f.app.fetch(
          new Request(`${V1_ROOT}/login/${loginStart.body.id}/poll`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ pollSecret: loginStart.body.pollSecret }),
          }),
        ),
      );
      expect(polledSecond.status).toBe(200);
      const secondToken = String(polledSecond.body.credential.token);

      const secondAllowance = await readJson(
        await f.v1Request(secondToken, "/allowances", {
          method: "POST",
          headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
          body: JSON.stringify({
            method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
            asset: "USD",
            maxAmount: "1.5",
            windowSeconds: 3600,
          }),
        }),
      );
      expect(secondAllowance.status).toBe(402);
      expect(secondAllowance.body.detail).toContain("insufficient funds");
      expect((await f.ledger.wallet(secondOrgId)).availableMicros).toBe(0);
    } finally {
      f.db.close();
    }
  });

  test("defensive fallback auto-creates personal org for existing 0-org Google/GitHub sessions on /takoform/v1/login/approve and /account, while preserving Takos ID authority", async () => {
    const f = await createFreeTierLaunchFixture("2026-10-15T12:00:00.000Z");
    try {
      // 1. Existing Google session with 0 orgs hits /takoform/v1/login/approve directly -> auto-creates & pre-selects personal org
      const googleDirect = await f.accounts.signIn({
        provider: "google",
        assertion: "existing-google-zero-org",
      });
      expect(await f.accounts.organizations(googleDirect.principal.id)).toEqual([]);

      const loginStart = await readJson(
        await f.app.fetch(
          new Request(`${V1_ROOT}/login`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ clientName: "Existing Session CLI" }),
          }),
        ),
      );
      const googleCookie = `__Host-takoserver_session=${googleDirect.sessionToken}`;
      const approveRes = await f.app.fetch(
        new Request(`${V1_ROOT}/login/approve?userCode=${loginStart.body.userCode}`, {
          headers: { host: HOST, cookie: googleCookie },
        }),
      );
      expect(approveRes.status).toBe(200);
      const approveHtml = await approveRes.text();
      assertStrictZeroJsPage(approveRes, approveHtml);
      expect(approveHtml).toContain("Existing Session CLI");
      expect(approveHtml).toContain("Personal");
      const autoOrgId = extractFormInput(
        approveHtml,
        "/takoform/v1/login/approve",
        "organizationId",
      );
      expect(autoOrgId).toStartWith("org_");
      expect(
        await f.sql.query("SELECT org_id FROM personal_organizations WHERE principal_id = ?", [
          googleDirect.principal.id,
        ]),
      ).toEqual([{ org_id: autoOrgId }]);

      // 2. Existing GitHub session with 0 orgs hits /account -> auto-creates personal org, gets $0 under google-only freeCreditProviders
      const githubDirect = await f.accounts.signIn({
        provider: "github",
        assertion: "existing-github-zero-org",
      });
      const githubAccountRes = await f.app.fetch(
        new Request(`${ORIGIN}/account`, {
          headers: { host: HOST, cookie: `__Host-takoserver_session=${githubDirect.sessionToken}` },
        }),
      );
      expect(githubAccountRes.status).toBe(200);
      const githubHtml = await githubAccountRes.text();
      assertStrictZeroJsPage(githubAccountRes, githubHtml);
      expect(githubHtml).toContain("Direct existing-github-zero-org");
      expect(githubHtml).toContain("Available balance: <strong>$0.00 USD</strong>");
      expect(githubHtml).toContain("applies to eligible personal organizations.");
      expect(
        await f.sql.query("SELECT org_id FROM personal_organizations WHERE principal_id = ?", [
          githubDirect.principal.id,
        ]),
      ).toHaveLength(1);

      // 3. Existing Takos ID session with 0 orgs NEVER creates a personal_organization
      const takosIdDirect = await f.accounts.signIn({
        provider: "takos-id",
        assertion: "takos-id-zero-org",
      });
      const takosIdAccount = await f.app.fetch(
        new Request(`${ORIGIN}/account`, {
          headers: {
            host: HOST,
            cookie: `__Host-takoserver_session=${takosIdDirect.sessionToken}`,
          },
        }),
      );
      expect(takosIdAccount.status).toBe(200);
      expect(await takosIdAccount.text()).toContain("You do not own any organizations yet.");
      expect(
        await f.sql.query("SELECT org_id FROM personal_organizations WHERE principal_id = ?", [
          takosIdDirect.principal.id,
        ]),
      ).toEqual([]);
    } finally {
      f.db.close();
    }
  });

  test("legacy unmapped Google owner signing in via Google OIDC callback is NOT blocked (PersonalOrganizationError caught cleanly)", async () => {
    const f = await createFreeTierLaunchFixture("2026-10-15T12:00:00.000Z");
    try {
      // Seed an existing Google principal who already owns a legacy generic organization (no personal_organizations row)
      const legacySignIn = await f.accounts.signIn({
        provider: "google",
        assertion: "legacy-google-sub-77",
      });
      const legacyActor = must(
        await f.accounts.authenticate(`Bearer ${legacySignIn.sessionToken}`),
        "legacyActor",
      );
      const legacyOrg = await f.accounts.createOrganization({
        actor: legacyActor,
        name: "Legacy Existing Org",
      });
      expect(await f.sql.query("SELECT * FROM personal_organizations")).toEqual([]);

      // User signs in via Google OIDC callback -> MUST succeed (303) and NEVER lock them out!
      const oidc = await f.completeGoogleOidcSignIn({
        sub: "legacy-google-sub-77",
        email: "legacy@example.test",
        name: "Legacy Owner",
        returnTo: "/account",
      });
      expect(oidc.callback.status).toBe(303);
      expect(oidc.location).toBe("/account");

      // Neither a second org nor a personal_organizations row was minted
      expect(await f.sql.query("SELECT id, name FROM orgs")).toEqual([
        { id: legacyOrg.id, name: "Legacy Existing Org" },
      ]);
      expect(await f.sql.query("SELECT * FROM personal_organizations")).toEqual([]);

      // /account loads their legacy organization cleanly with $0 balance and non-personal note
      const accountRes = await f.app.fetch(
        new Request(`${ORIGIN}/account`, {
          headers: { host: HOST, cookie: oidc.cookie },
        }),
      );
      expect(accountRes.status).toBe(200);
      const html = await accountRes.text();
      assertStrictZeroJsPage(accountRes, html);
      expect(html).toContain("Legacy Existing Org");
      expect(html).toContain("Available balance: <strong>$0.00 USD</strong>");
      expect(html).toContain(
        "Monthly free credit ($1.50 USD/month) applies only to your account&apos;s personal organization.",
      );
    } finally {
      f.db.close();
    }
  });

  test("[P0] POST /account/organizations for a 0-org Google user creates their personal_organization first (never locks them out of $1.50/month free credit)", async () => {
    const f = await createFreeTierLaunchFixture("2026-10-15T12:00:00.000Z");
    try {
      // Seed a Google principal with 0 orgs and a browser session cookie (simulating bypassing GET /account)
      const direct = await f.accounts.signIn({
        provider: "google",
        assertion: "zero-org-post-user",
      });
      expect(await f.accounts.organizations(direct.principal.id)).toEqual([]);

      // Derive the exact organizations.create CSRF token bound to this session
      const hmacKey = await crypto.subtle.importKey(
        "raw",
        Buffer.alloc(32, 0x61),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const hmacHex = async (domain: string, parts: readonly string[]): Promise<string> => {
        const sig = new Uint8Array(
          await crypto.subtle.sign(
            "HMAC",
            hmacKey,
            new TextEncoder().encode(JSON.stringify([domain, ...parts])),
          ),
        );
        return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
      };
      const sessionBinding = await hmacHex("takoserver:account-ssr:session-binding:v1", [
        direct.principal.id,
        direct.sessionToken,
      ]);
      const csrf = await hmacHex("takoserver:account-ssr:csrf:v1", [
        sessionBinding,
        "organizations.create",
        "",
      ]);

      const postOrg = await f.app.fetch(
        new Request(`${ORIGIN}/account/organizations`, {
          method: "POST",
          headers: {
            host: HOST,
            origin: ORIGIN,
            "content-type": "application/x-www-form-urlencoded",
            cookie: `__Host-takoserver_session=${direct.sessionToken}`,
          },
          body: new URLSearchParams({ name: "First Org Attempt", csrf }).toString(),
        }),
      );
      expect(postOrg.status).toBe(303);
      const location = must(postOrg.headers.get("location"), "redirect location");
      const createdOrgId = must(
        new URL(location, ORIGIN).searchParams.get("org"),
        "created org id",
      );

      // Must have mapped personal_organizations (NOT an unmapped generic org!)
      expect(
        await f.sql.query("SELECT org_id FROM personal_organizations WHERE principal_id = ?", [
          direct.principal.id,
        ]),
      ).toEqual([{ org_id: createdOrgId }]);

      // Replaying createPersonalOrganization must succeed idempotently (never throw unmappedOwnership!)
      const actor = must(await f.accounts.authenticate(`Bearer ${direct.sessionToken}`), "actor");
      const replayed = await f.accounts.createPersonalOrganization({ actor });
      expect(replayed.created).toBe(false);
      expect(replayed.organization.id).toBe(createdOrgId);

      // And the $1.50/month free credit is immediately available!
      const orgBilling = must(f.app.orgBilling, "orgBilling");
      const breakdown = await orgBilling.creditBreakdown(createdOrgId);
      expect(breakdown.freeAvailableMicros).toBe(1_500_000);
    } finally {
      f.db.close();
    }
  });

  test("[P1] /account/signin hides operator assertion drawer when operatorProviders is empty and omits wallet funding copy when Stripe is disabled", async () => {
    const f = await createFreeTierLaunchFixture("2026-10-15T12:00:00.000Z");
    try {
      const res = await f.app.fetch(
        new Request(`${ORIGIN}/account/signin`, { headers: { host: HOST } }),
      );
      expect(res.status).toBe(200);
      const html = await res.text();
      assertStrictZeroJsPage(res, html);
      expect(html).toContain("Sign in with Google");
      expect(html).toContain("$1.50/month Free credit included");
      expect(html).toContain("no credit card required");
      expect(html).not.toContain("Operator assertion sign-in");
      expect(html).not.toContain("Operator assertion");
      expect(html).not.toContain('action="/account/signin"');
      expect(html).not.toContain("fund your shared USD organization wallet");
    } finally {
      f.db.close();
    }
  });

  test("[P0] maxOrganizationsPerPrincipal guardrail enforces cap atomically via SSR & API, isolates principals, and stays unlimited when unset", async () => {
    expect(parseMaxOrganizationsPerPrincipal(undefined)).toBeUndefined();
    expect(parseMaxOrganizationsPerPrincipal("")).toBeUndefined();
    expect(parseMaxOrganizationsPerPrincipal("  ")).toBeUndefined();
    expect(parseMaxOrganizationsPerPrincipal("2")).toBe(2);
    for (const invalid of ["0", "-1", "1.5", "abc", "01", "99999999999999999999"]) {
      expect(() => parseMaxOrganizationsPerPrincipal(invalid)).toThrow(TypeError);
    }

    // 1. Default (unset): unlimited org creation works
    const unlimited = await createFreeTierLaunchFixture("2026-10-15T12:00:00.000Z");
    try {
      const signed = await unlimited.accounts.signIn({
        provider: "google",
        assertion: "unlimited-user",
      });
      const actor = must(
        await unlimited.accounts.authenticate(`Bearer ${signed.sessionToken}`),
        "actor",
      );
      await unlimited.accounts.createPersonalOrganization({ actor });
      await unlimited.accounts.createOrganization({ actor, name: "Org 2" });
      await unlimited.accounts.createOrganization({ actor, name: "Org 3" });
      await unlimited.accounts.createOrganization({ actor, name: "Org 4" });
      expect(await unlimited.accounts.organizations(signed.principal.id)).toHaveLength(4);
    } finally {
      unlimited.db.close();
    }

    // 2. Capped at 2 orgs per principal: atomic enforcement across SSR, API, concurrency, and principal isolation
    const capped = await createFreeTierLaunchFixture("2026-10-15T12:00:00.000Z", {
      maxOrganizationsPerPrincipal: 2,
    });
    try {
      const aliceOidc = await capped.completeGoogleOidcSignIn({
        sub: "alice-org-cap",
        email: "alice-cap@example.test",
        name: "Alice Cap",
      });
      expect(aliceOidc.callback.status).toBe(303);

      // Personal org (#1) was auto-created on sign-in. Load /account to get CSRF token.
      const accountGet = await capped.app.fetch(
        new Request(`${ORIGIN}/account`, {
          headers: { host: HOST, cookie: aliceOidc.cookie },
        }),
      );
      expect(accountGet.status).toBe(200);
      const createCsrf = extractFormInput(
        await accountGet.text(),
        "/account/organizations",
        "csrf",
      );

      // Creating 2nd org via POST /account/organizations succeeds (2 / 2)
      const secondOrgRes = await capped.app.fetch(
        new Request(`${ORIGIN}/account/organizations`, {
          method: "POST",
          headers: {
            host: HOST,
            origin: ORIGIN,
            "content-type": "application/x-www-form-urlencoded",
            cookie: aliceOidc.cookie,
          },
          body: new URLSearchParams({ name: "Alice Second", csrf: createCsrf }).toString(),
        }),
      );
      expect(secondOrgRes.status).toBe(303);

      // Creating 3rd org via POST /account/organizations fails cleanly with HTTP 403
      const thirdOrgSsr = await capped.app.fetch(
        new Request(`${ORIGIN}/account/organizations`, {
          method: "POST",
          headers: {
            host: HOST,
            origin: ORIGIN,
            "content-type": "application/x-www-form-urlencoded",
            cookie: aliceOidc.cookie,
          },
          body: new URLSearchParams({ name: "Alice Third", csrf: createCsrf }).toString(),
        }),
      );
      expect(thirdOrgSsr.status).toBe(403);
      expect(await thirdOrgSsr.text()).toContain("Organization limit reached");

      // Creating 3rd org via Accounts directly also throws AuthError("permission_denied")
      const aliceSessionToken = aliceOidc.cookie.slice("__Host-takoserver_session=".length);
      const aliceActor = must(
        await capped.accounts.authenticate(`Bearer ${aliceSessionToken}`),
        "aliceActor",
      );
      await expect(
        capped.accounts.createOrganization({ actor: aliceActor, name: "Alice Third API" }),
      ).rejects.toMatchObject({ name: "AuthError", code: "permission_denied" });
      expect(await capped.accounts.organizations(aliceActor.principalId)).toHaveLength(2);

      // Creating 3rd org via POST /v1/organizations also returns HTTP 403
      const thirdOrgApi = await capped.app.fetch(
        new Request(`${ORIGIN}/v1/organizations`, {
          method: "POST",
          headers: {
            host: HOST,
            authorization: `Bearer ${aliceSessionToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: "Alice Third REST" }),
        }),
      );
      expect(thirdOrgApi.status).toBe(403);

      // Independent principal Bob has his own quota and concurrent race admits at most 2
      const bobSignIn = await capped.accounts.signIn({
        provider: "google",
        assertion: "bob-org-cap",
      });
      const bobActor = must(
        await capped.accounts.authenticate(`Bearer ${bobSignIn.sessionToken}`),
        "bobActor",
      );
      await capped.accounts.createPersonalOrganization({ actor: bobActor });
      const raceResults = await Promise.allSettled([
        capped.accounts.createOrganization({ actor: bobActor, name: "Bob Race A" }),
        capped.accounts.createOrganization({ actor: bobActor, name: "Bob Race B" }),
        capped.accounts.createOrganization({ actor: bobActor, name: "Bob Race C" }),
      ]);
      const fulfilled = raceResults.filter((r) => r.status === "fulfilled");
      const rejected = raceResults.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(2);
      for (const r of rejected) {
        expect(r.reason).toBeInstanceOf(AuthError);
        expect((r.reason as AuthError).code).toBe("permission_denied");
      }
      expect(await capped.accounts.organizations(bobSignIn.principal.id)).toHaveLength(2);
    } finally {
      capped.db.close();
    }
  });

  test("[P0] Takoform v1 resourceQuotas enforces zero-cap Forms, per-Form caps, total caps, delete slot recovery, principal isolation, and config validation", async () => {
    // 1. Config parser validates & normalizes short Edge Form kinds + exact URLs, and fails closed on invalid inputs
    const validParsed = must(
      parseTakoformV1ApplicationConfig(
        JSON.stringify({
          resourceQuotas: {
            maxTotalResourcesPerPrincipal: 30,
            maxResourcesByForm: {
              Container: 0,
              WorkerCustomDomain: 0,
              ActorNamespace: 0,
              DurableWorkflow: 0,
              ModuleWorker: 5,
              SQLiteDatabase: 2,
              ObjectBucket: 2,
              EdgeKVNamespace: 2,
              AtLeastOnceQueue: 4,
              WorkerCronTrigger: 3,
              WorkerBundle: 10,
              StaticAssetBundle: 10,
            },
          },
        }),
        { TAKOSERVER_TAKOFORM_V1_CURSOR_KEY: V1_CURSOR_KEY },
      ),
      "parsed v1 config with quotas",
    );
    expect(validParsed.resourceQuotas?.maxTotalResourcesPerPrincipal).toBe(30);
    expect(validParsed.resourceQuotas?.maxResourcesByForm?.[EDGE_FORM_URLS.Container]).toBe(0);
    expect(validParsed.resourceQuotas?.maxResourcesByForm?.[EDGE_FORM_URLS.ModuleWorker]).toBe(5);

    for (const badQuotas of [
      { maxTotalResourcesPerPrincipal: -1 },
      { maxTotalResourcesPerPrincipal: 1.5 },
      { unknownKey: 1 },
      { maxResourcesByForm: { UnknownFormKind: 1 } },
      { maxResourcesByForm: { ModuleWorker: -1 } },
      {
        maxResourcesByForm: {
          ModuleWorker: 1,
          [EDGE_FORM_URLS.ModuleWorker]: 2,
        },
      },
    ]) {
      expect(() =>
        parseTakoformV1ApplicationConfig(JSON.stringify({ resourceQuotas: badQuotas }), {
          TAKOSERVER_TAKOFORM_V1_CURSOR_KEY: V1_CURSOR_KEY,
        }),
      ).toThrow(TypeError);
    }

    // 2. Runtime admission enforcement on free-tier Host
    const f = await createFreeTierLaunchFixture("2026-10-15T12:00:00.000Z", {
      resourceQuotas: {
        maxTotalResourcesPerPrincipal: 3,
        maxResourcesByForm: {
          Container: 0,
          WorkerCustomDomain: 0,
          ActorNamespace: 0,
          DurableWorkflow: 0,
          ModuleWorker: 2,
          EdgeKVNamespace: 1,
        },
      },
    });
    try {
      const signInAndIssueDirectToken = async (sub: string, name: string) => {
        const oidc = await f.completeGoogleOidcSignIn({
          sub,
          email: `${sub}@example.test`,
          name,
        });
        const start = await readJson(
          await f.app.fetch(
            new Request(`${V1_ROOT}/login`, {
              method: "POST",
              headers: { host: HOST, "content-type": "application/json" },
              body: JSON.stringify({ clientName: "quota-test" }),
            }),
          ),
        );
        const approveGet = await f.app.fetch(
          new Request(
            `${V1_ROOT}/login/approve?userCode=${encodeURIComponent(String(start.body.userCode))}`,
            {
              headers: { host: HOST, cookie: oidc.cookie },
            },
          ),
        );
        expect(approveGet.status).toBe(200);
        const html = await approveGet.text();
        const csrf = extractFormInput(html, "/takoform/v1/login/approve", "csrf");
        const orgId = extractFormInput(html, "/takoform/v1/login/approve", "organizationId");
        const approvePost = await f.app.fetch(
          new Request(`${V1_ROOT}/login/approve`, {
            method: "POST",
            headers: {
              host: HOST,
              origin: ORIGIN,
              "content-type": "application/x-www-form-urlencoded",
              cookie: oidc.cookie,
            },
            body: new URLSearchParams({
              userCode: String(start.body.userCode),
              organizationId: orgId,
              csrf,
              decision: "approve",
            }).toString(),
          }),
        );
        expect(approvePost.status).toBe(200);
        const poll = await readJson(
          await f.app.fetch(
            new Request(`${V1_ROOT}/login/${encodeURIComponent(String(start.body.id))}/poll`, {
              method: "POST",
              headers: { host: HOST, "content-type": "application/json" },
              body: JSON.stringify({ pollSecret: String(start.body.pollSecret) }),
            }),
          ),
        );
        const token = String(poll.body.credential.token);
        const allowanceRes = await readJson(
          await f.v1Request(token, "/allowances", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "idempotency-key": crypto.randomUUID(),
            },
            body: JSON.stringify({
              method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
              asset: "USD",
              maxAmount: "1.5",
              windowSeconds: 1_000_000,
            }),
          }),
        );
        expect(allowanceRes.status, allowanceRes.text).toBe(200);
        return { token, allowanceId: String(allowanceRes.body.id) };
      };

      const alice = await signInAndIssueDirectToken("quota-alice", "Quota Alice");
      const bob = await signInAndIssueDirectToken("quota-bob", "Quota Bob");

      const createRes = async (
        token: string,
        form: string,
        name: string,
        offeringId: string,
        allowanceId: string | null,
        spec: Record<string, unknown> = {},
        idempotencyKey = crypto.randomUUID(),
      ) =>
        readJson(
          await f.v1Request(token, "/resources", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "idempotency-key": idempotencyKey,
            },
            body: JSON.stringify({
              form,
              name,
              spec,
              settlement: {
                offering: { id: offeringId, revision: pricing.revision },
                ...(allowanceId === null ? {} : { allowanceId }),
              },
            }),
          }),
        );

      // (a) Cap-0 Forms are immediately rejected with structured RFC 9457 403 Problem
      const blockedDomain = await createRes(
        alice.token,
        EDGE_FORM_URLS.WorkerCustomDomain,
        "blocked-domain",
        "WorkerCustomDomain",
        null,
        { hostname: "blocked.example.test", worker: { resourceUid: crypto.randomUUID() } },
      );
      expect(blockedDomain.status).toBe(403);
      expect(blockedDomain.body.type).toBe("https://takoform.com/v1/problems/forbidden");
      expect(blockedDomain.body.detail).toContain("resource quota");

      const blockedContainer = await createRes(
        alice.token,
        EDGE_FORM_URLS.Container,
        "blocked-container",
        "Container",
        alice.allowanceId,
        {
          image:
            "registry.example.test/app@sha256:0000000000000000000000000000000000000000000000000000000000000000",
        },
      );
      expect(blockedContainer.status).toBe(403);
      expect(blockedContainer.body.type).toBe("https://takoform.com/v1/problems/forbidden");

      // (b) Per-Form cap (EdgeKVNamespace: 1) admits 1, rejects 2nd with 403, replays idempotent 1st!
      const kv1Key = crypto.randomUUID();
      const kv1 = await createRes(
        alice.token,
        EDGE_FORM_URLS.EdgeKVNamespace,
        "kv-one",
        "EdgeKVNamespace",
        alice.allowanceId,
        {},
        kv1Key,
      );
      expect(kv1.status, kv1.text).toBe(202);
      const kv1Uid = String(kv1.body.resourceUid);
      expect(await f.app.drainTakoformV1()).toBeGreaterThanOrEqual(1);

      // Replaying kv1's idempotency key still succeeds even though EdgeKVNamespace is at cap (1/1)
      const kv1Replay = await createRes(
        alice.token,
        EDGE_FORM_URLS.EdgeKVNamespace,
        "kv-one",
        "EdgeKVNamespace",
        alice.allowanceId,
        {},
        kv1Key,
      );
      expect(kv1Replay.status).toBe(200);
      expect(kv1Replay.body.resourceUid).toBe(kv1Uid);

      // 2nd EdgeKVNamespace rejected with 403
      const kv2 = await createRes(
        alice.token,
        EDGE_FORM_URLS.EdgeKVNamespace,
        "kv-two",
        "EdgeKVNamespace",
        alice.allowanceId,
      );
      expect(kv2.status).toBe(403);
      expect(kv2.body.type).toBe("https://takoform.com/v1/problems/forbidden");
      expect(kv2.body.detail).toContain("limit: 1");

      // (c) Total cap (3): create 2 ModuleWorkers (1 KV + 2 Workers = 3 total)
      const w1 = await createRes(
        alice.token,
        EDGE_FORM_URLS.ModuleWorker,
        "worker-one",
        "ModuleWorker",
        alice.allowanceId,
      );
      expect(w1.status, w1.text).toBe(202);
      const w2 = await createRes(
        alice.token,
        EDGE_FORM_URLS.ModuleWorker,
        "worker-two",
        "ModuleWorker",
        alice.allowanceId,
      );
      expect(w2.status, w2.text).toBe(202);
      expect(await f.app.drainTakoformV1()).toBeGreaterThanOrEqual(2);

      // 4th resource (uncapped Form ObjectBucket) hits total cap (3/3) -> 403
      const bucketBlocked = await createRes(
        alice.token,
        EDGE_FORM_URLS.ObjectBucket,
        "bucket-blocked",
        "ObjectBucket",
        alice.allowanceId,
      );
      expect(bucketBlocked.status).toBe(403);
      expect(bucketBlocked.body.type).toBe("https://takoform.com/v1/problems/forbidden");
      expect(bucketBlocked.body.detail).toContain("Total resource quota exceeded");

      // (d) Principal isolation: Bob is completely unaffected by Alice hitting her cap!
      const bobKv = await createRes(
        bob.token,
        EDGE_FORM_URLS.EdgeKVNamespace,
        "bob-kv-one",
        "EdgeKVNamespace",
        bob.allowanceId,
      );
      expect(bobKv.status, bobKv.text).toBe(202);
      expect(await f.app.drainTakoformV1()).toBeGreaterThanOrEqual(1);

      // (e) Deleting Alice's kv-one frees BOTH her EdgeKVNamespace slot AND total slot!
      const kv1Read = await readJson(await f.v1Request(alice.token, `/resources/${kv1Uid}`));
      const kv1Delete = await readJson(
        await f.v1Request(alice.token, `/resources/${kv1Uid}`, {
          method: "DELETE",
          headers: {
            "idempotency-key": crypto.randomUUID(),
            "expected-generation": String(kv1Read.body.generation),
          },
        }),
      );
      expect(kv1Delete.status, kv1Delete.text).toBe(202);
      expect(await f.app.drainTakoformV1()).toBeGreaterThanOrEqual(1);

      // Now creating a new EdgeKVNamespace succeeds again!
      const kvAfterDelete = await createRes(
        alice.token,
        EDGE_FORM_URLS.EdgeKVNamespace,
        "kv-replacement",
        "EdgeKVNamespace",
        alice.allowanceId,
      );
      expect(kvAfterDelete.status, kvAfterDelete.text).toBe(202);
      expect(await f.app.drainTakoformV1()).toBeGreaterThanOrEqual(1);

      // (f) Concurrent race for Bob (currently 1/3 total, 0/2 ModuleWorker; total cap 3 allows 2 more):
      // Launch 3 concurrent ModuleWorker creates -> per-Form cap 2 & total cap 3 admit strictly 2!
      const bobRace = await Promise.all([
        createRes(
          bob.token,
          EDGE_FORM_URLS.ModuleWorker,
          "bob-w1",
          "ModuleWorker",
          bob.allowanceId,
        ),
        createRes(
          bob.token,
          EDGE_FORM_URLS.ModuleWorker,
          "bob-w2",
          "ModuleWorker",
          bob.allowanceId,
        ),
        createRes(
          bob.token,
          EDGE_FORM_URLS.ModuleWorker,
          "bob-w3",
          "ModuleWorker",
          bob.allowanceId,
        ),
      ]);
      expect(bobRace.filter((r) => r.status === 202)).toHaveLength(2);
      expect(bobRace.filter((r) => r.status === 403)).toHaveLength(1);
    } finally {
      f.db.close();
    }

    // 3. When resourceQuotas is omitted (default OSS self-host), limits are completely off
    const unlimitedHost = await createFreeTierLaunchFixture("2026-10-15T12:00:00.000Z");
    try {
      const oidc = await unlimitedHost.completeGoogleOidcSignIn({
        sub: "unlimited-v1-user",
        email: "unlimited-v1@example.test",
        name: "Unlimited V1",
      });
      const start = await readJson(
        await unlimitedHost.app.fetch(
          new Request(`${V1_ROOT}/login`, {
            method: "POST",
            headers: { host: HOST, "content-type": "application/json" },
            body: JSON.stringify({ clientName: "unlimited-test" }),
          }),
        ),
      );
      const approveGet = await unlimitedHost.app.fetch(
        new Request(
          `${V1_ROOT}/login/approve?userCode=${encodeURIComponent(String(start.body.userCode))}`,
          { headers: { host: HOST, cookie: oidc.cookie } },
        ),
      );
      const html = await approveGet.text();
      await unlimitedHost.app.fetch(
        new Request(`${V1_ROOT}/login/approve`, {
          method: "POST",
          headers: {
            host: HOST,
            origin: ORIGIN,
            "content-type": "application/x-www-form-urlencoded",
            cookie: oidc.cookie,
          },
          body: new URLSearchParams({
            userCode: String(start.body.userCode),
            organizationId: extractFormInput(html, "/takoform/v1/login/approve", "organizationId"),
            csrf: extractFormInput(html, "/takoform/v1/login/approve", "csrf"),
            decision: "approve",
          }).toString(),
        }),
      );
      const poll = await readJson(
        await unlimitedHost.app.fetch(
          new Request(`${V1_ROOT}/login/${encodeURIComponent(String(start.body.id))}/poll`, {
            method: "POST",
            headers: { host: HOST, "content-type": "application/json" },
            body: JSON.stringify({ pollSecret: String(start.body.pollSecret) }),
          }),
        ),
      );
      const token = String(poll.body.credential.token);
      const allowanceRes = await readJson(
        await unlimitedHost.v1Request(token, "/allowances", {
          method: "POST",
          headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
          body: JSON.stringify({
            method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
            asset: "USD",
            maxAmount: "1.5",
            windowSeconds: 1_000_000,
          }),
        }),
      );
      expect(allowanceRes.status).toBe(200);
      const allowanceId = String(allowanceRes.body.id);
      for (const idx of [1, 2, 3, 4]) {
        const res = await readJson(
          await unlimitedHost.v1Request(token, "/resources", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "idempotency-key": crypto.randomUUID(),
            },
            body: JSON.stringify({
              form: EDGE_FORM_URLS.EdgeKVNamespace,
              name: `unlimited-kv-${idx}`,
              spec: {},
              settlement: {
                offering: { id: "EdgeKVNamespace", revision: pricing.revision },
                allowanceId,
              },
            }),
          }),
        );
        expect(res.status, res.text).toBe(202);
      }
      expect(await unlimitedHost.app.drainTakoformV1()).toBeGreaterThanOrEqual(4);
    } finally {
      unlimitedHost.db.close();
    }
  });

  test("[P2] POST /account/organizations fails closed with 503 on transient personal_organization DB error instead of minting an unmapped generic org", async () => {
    const db = migratedDatabase();
    try {
      const rawSql = createSqliteSql(db);
      await applyTakoformV1Schema(rawSql);
      let failPersonalInsertOnce = true;
      const flakySql: Sql = {
        query: (statement, params) => rawSql.query(statement, params),
        run: (statement, params) => rawSql.run(statement, params),
        batch: (statements) => {
          if (
            failPersonalInsertOnce &&
            statements.some((s) => s.sql.includes("INTO personal_organizations"))
          ) {
            failPersonalInsertOnce = false;
            return Promise.reject(new SqlError("unavailable", "transient D1 unavailable"));
          }
          return rawSql.batch(statements);
        },
      };

      const clock = () => new Date("2026-10-15T12:00:00.000Z");
      const identity = {
        async verify(input: { readonly assertion: string }) {
          return {
            providerSubject: input.assertion,
            email: `${input.assertion}@example.test`,
            displayName: "Flaky User",
          };
        },
      };
      const accounts = createAccounts({ sql: flakySql, identity, clock });
      const v1 = must(
        parseTakoformV1ApplicationConfig(
          JSON.stringify({
            enableSettlement: true,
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
        sql: flakySql,
        clock,
        objects: createMemoryObjectStore(),
        identity,
        identityProviders: [
          { id: "google", displayName: "Google", method: "oidc", clientId: GOOGLE_CLIENT_ID },
        ],
        settlement: {
          async verify(): Promise<never> {
            throw new Error("Stripe disabled");
          },
        },
        billingConfig: makeFreeTierOnlyBillingConfig(),
        publicOrigin: ORIGIN,
        forms: [],
        hostForms: [],
        offerings: [],
        v2: TEST_TAKOFORM_V2_CONFIG,
        v1,
        v1PricingConfig: pricing,
        v1SimulateMissingBackends: true,
      });

      const signed = await accounts.signIn({
        provider: "google",
        assertion: "transient-flaky-sub",
      });
      const hmacKey = await crypto.subtle.importKey(
        "raw",
        Buffer.alloc(32, 0x61),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const hmacHex = async (domain: string, parts: readonly string[]): Promise<string> => {
        const sig = new Uint8Array(
          await crypto.subtle.sign(
            "HMAC",
            hmacKey,
            new TextEncoder().encode(JSON.stringify([domain, ...parts])),
          ),
        );
        return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
      };
      const sessionBinding = await hmacHex("takoserver:account-ssr:session-binding:v1", [
        signed.principal.id,
        signed.sessionToken,
      ]);
      const csrf = await hmacHex("takoserver:account-ssr:csrf:v1", [
        sessionBinding,
        "organizations.create",
        "",
      ]);

      const postRequest = () =>
        new Request(`${ORIGIN}/account/organizations`, {
          method: "POST",
          headers: {
            host: HOST,
            origin: ORIGIN,
            "content-type": "application/x-www-form-urlencoded",
            cookie: `__Host-takoserver_session=${signed.sessionToken}`,
          },
          body: new URLSearchParams({ name: "Flaky First Org", csrf }).toString(),
        });

      // First attempt hits transient SqlError -> MUST return 503 and NOT mint an unmapped generic org!
      const first = await app.fetch(postRequest());
      expect(first.status).toBe(503);
      expect(await first.text()).toContain("Could not provision your personal organization");
      expect(await rawSql.query("SELECT id FROM orgs")).toEqual([]);
      expect(await rawSql.query("SELECT org_id FROM personal_organizations")).toEqual([]);

      // Retry after transient fault clears -> creates mapped personal org with $1.50/month free credit!
      const retry = await app.fetch(postRequest());
      expect(retry.status).toBe(303);
      const createdOrgId = must(
        new URL(must(retry.headers.get("location"), "retry location"), ORIGIN).searchParams.get(
          "org",
        ),
        "created org id",
      );
      expect(
        await rawSql.query("SELECT org_id FROM personal_organizations WHERE principal_id = ?", [
          signed.principal.id,
        ]),
      ).toEqual([{ org_id: createdOrgId }]);
      const breakdown = await must(app.orgBilling, "orgBilling").creditBreakdown(createdOrgId);
      expect(breakdown.freeAvailableMicros).toBe(1_500_000);
    } finally {
      db.close();
    }
  });

  test("freeCreditMidMonthActivation activates $1.50/month for new personal orgs on a D1 with a frozen $0 monthly tariff without mutating tariffs or backfilling prior orgs", async () => {
    const db = migratedDatabase();
    try {
      const sql = createSqliteSql(db);
      await applyTakoformV1Schema(sql);
      let currentTime = "2026-12-01T12:00:00.000Z";
      const clock = () => new Date(currentTime);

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
      const kid = "mid-month-k1";
      const signGoogleIdToken = async (input: {
        readonly nonce: string;
        readonly sub: string;
        readonly email: string;
        readonly name: string;
      }) => {
        const header = base64UrlEncode(
          new TextEncoder().encode(JSON.stringify({ alg: "RS256", typ: "JWT", kid })),
        );
        const iat = Math.floor(clock().getTime() / 1000);
        const payload = base64UrlEncode(
          new TextEncoder().encode(
            JSON.stringify({
              iss: "https://accounts.google.com",
              aud: GOOGLE_CLIENT_ID,
              sub: input.sub,
              email: input.email,
              email_verified: true,
              name: input.name,
              nonce: input.nonce,
              iat,
              exp: iat + 3600,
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
      const googleVerifier = createGoogleIdentity({
        clientId: GOOGLE_CLIENT_ID,
        clock,
        fetch: async () =>
          Response.json({ keys: [{ kty: "RSA", kid, alg: "RS256", n: pubJwk.n, e: pubJwk.e }] }),
      });
      const identity = {
        async verify(input: Parameters<typeof googleVerifier.verify>[0]) {
          if (input.provider === "google" && input.method === "oidc") {
            return googleVerifier.verify(input);
          }
          return {
            providerSubject: input.assertion,
            email: `${input.assertion}@example.test`,
            displayName: `Direct ${input.assertion}`,
          };
        },
      };

      const v1 = must(
        parseTakoformV1ApplicationConfig(
          JSON.stringify({
            enableSettlement: true,
            termsUrl: `${ORIGIN}/terms`,
            publicForms: true,
            publicOfferings: true,
            usageDelayLimitSeconds: 0,
          }),
          { TAKOSERVER_TAKOFORM_V1_CURSOR_KEY: V1_CURSOR_KEY },
        ),
        "v1 config",
      );
      const objects = createMemoryObjectStore();
      const buildWithBilling = (billingConfig: BillingConfig) =>
        buildApp({
          sql,
          clock,
          objects,
          identity,
          identityProviders: [
            { id: "google", displayName: "Google", method: "oidc", clientId: GOOGLE_CLIENT_ID },
          ],
          settlement: {
            async verify(): Promise<never> {
              throw new Error("Stripe disabled");
            },
          },
          billingConfig,
          publicOrigin: ORIGIN,
          forms: [],
          hostForms: [],
          offerings: [],
          v2: TEST_TAKOFORM_V2_CONFIG,
          v1,
          v1PricingConfig: pricing,
          v1SimulateMissingBackends: true,
        });

      // Phase 1 (2026-12-01): Freeze 2026-12 monthly tariff at $0 and snapshot existing smoke org
      const dec1Raw = {
        schemaVersion: 1,
        revision: "hosted-2026-12-v1",
        effectiveAt: "2026-12-01T00:00:00.000Z",
        currency: "USD",
        holdTtlSeconds: 86_400,
        freeIncludedMinor: 0,
        purchaseCreditExpiry: { kind: "none" },
        plans: {},
        meters: {},
      };
      const dec1Config = must(parseBillingConfig(JSON.stringify(dec1Raw)), "dec1Config");
      const appDec1 = buildWithBilling(dec1Config);
      const accounts = createAccounts({ sql, identity, clock });
      const smokeSignIn = await accounts.signIn({
        provider: "google",
        assertion: "smoke-org-owner",
      });
      const smokeActor = must(
        await accounts.authenticate(`Bearer ${smokeSignIn.sessionToken}`),
        "smokeActor",
      );
      const smokeOrg = await accounts.createOrganization({
        actor: smokeActor,
        name: "Pre-Launch Smoke Org",
      });
      await must(appDec1.orgBilling, "appDec1.orgBilling").wallet(smokeOrg.id);
      expect(
        await sql.query(
          "SELECT month, pricing_revision, amount_micros FROM org_wallet_monthly_tariffs",
        ),
      ).toEqual([{ month: "2026-12", pricing_revision: "hosted-2026-12-v1", amount_micros: 0 }]);
      expect(
        await sql.query(
          "SELECT org_id, pricing_revision, amount_micros FROM org_wallet_grant_snapshots",
        ),
      ).toEqual([{ org_id: smokeOrg.id, pricing_revision: "hosted-2026-12-v1", amount_micros: 0 }]);

      // Phase 2 (2026-12-08): Deploy Dec 8 mid-month activation revision on the SAME D1
      currentTime = "2026-12-08T18:00:00.000Z";
      const dec8Raw = {
        schemaVersion: 1,
        revision: "hosted-2026-12-v2",
        effectiveAt: "2026-12-08T18:00:00.000Z",
        currency: "USD",
        holdTtlSeconds: 86_400,
        freeIncludedMinor: 150,
        freeCreditEligibility: "personal-org-only",
        freeCreditProviders: ["google"],
        freeCreditMidMonthActivation: true,
        purchaseCreditExpiry: { kind: "none" },
        plans: {},
        meters: {},
        history: [dec1Raw],
      };
      const dec8Config = must(parseBillingConfig(JSON.stringify(dec8Raw)), "dec8Config");
      const appDec8 = buildWithBilling(dec8Config);
      const billingDec8 = must(appDec8.orgBilling, "appDec8.orgBilling");

      // (a) Existing smoke org stays $0 (no backfill), monthly tariff row untouched, and /wallet/usage-summary still succeeds!
      const smokeWallet = await billingDec8.wallet(smokeOrg.id);
      expect(smokeWallet.availableMicros).toBe(0);
      const smokeSummary = await billingDec8.usageSummary(smokeOrg.id);
      expect(smokeSummary.originalIncludedMicros).toBe(0);
      const smokeSignInDec8 = await accounts.signIn({
        provider: "google",
        assertion: "smoke-org-owner",
      });
      const smokeSummaryHttp = await readJson(
        await appDec8.fetch(
          new Request(`${ORIGIN}/v1/organizations/${smokeOrg.id}/wallet/usage-summary`, {
            headers: { host: HOST, authorization: `Bearer ${smokeSignInDec8.sessionToken}` },
          }),
        ),
      );
      expect(smokeSummaryHttp.status, smokeSummaryHttp.text).toBe(200);
      expect(
        (smokeSummaryHttp.body.usageSummary as Record<string, unknown>).originalIncludedMicros,
      ).toBe("0");

      // (b) /account/signin immediately displays the $1.50/month free credit banner mid-month
      const signInHtml = await (
        await appDec8.fetch(new Request(`${ORIGIN}/account/signin`, { headers: { host: HOST } }))
      ).text();
      expect(signInHtml).toContain("$1.50/month Free credit included");

      // (c) Brand-new Google user signs in via OIDC -> auto personal org -> IMMEDIATELY gets $1.50 expiring 2027-01-01!
      const loginStart = await appDec8.fetch(
        new Request(`${ORIGIN}/auth/google/login`, { headers: { host: HOST } }),
      );
      const authUrl = new URL(must(loginStart.headers.get("location"), "google auth url"));
      const oidcCookie = extractSetCookiePair(loginStart, "__Host-takoserver_oidc_google");
      const idToken = await signGoogleIdToken({
        nonce: must(authUrl.searchParams.get("nonce"), "nonce"),
        sub: "dec8-new-google-user",
        email: "dec8@example.test",
        name: "Dec8 Launch User",
      });
      const cb = await appDec8.fetch(
        new Request(`${ORIGIN}/auth/google/callback`, {
          method: "POST",
          headers: {
            host: HOST,
            origin: "https://accounts.google.com",
            "sec-fetch-site": "cross-site",
            "content-type": "application/x-www-form-urlencoded",
            cookie: oidcCookie,
          },
          body: new URLSearchParams({
            id_token: idToken,
            iss: "https://accounts.google.com",
            state: must(authUrl.searchParams.get("state"), "state"),
          }).toString(),
        }),
      );
      expect(cb.status).toBe(303);
      const userCookie = extractSetCookiePair(cb, "__Host-takoserver_session");
      const userSessionToken = userCookie.slice("__Host-takoserver_session=".length);
      const personalRow = (
        await sql.query("SELECT org_id, principal_id FROM personal_organizations LIMIT 1")
      )[0];
      const personalOrgId = String(must(personalRow?.org_id, "personal org id"));

      // Frozen monthly tariff row is STILL 100% untouched (amount_micros = 0, hosted-2026-12-v1)!
      const personalBreakdown = await billingDec8.creditBreakdown(personalOrgId);
      expect(personalBreakdown).toEqual({
        freeAvailableMicros: 1_500_000,
        freeExpiresAt: "2027-01-01T00:00:00.000Z",
        subscriptionAvailableMicros: 0,
        subscriptionExpiresAt: null,
        purchasedAvailableMicros: 0,
      });
      expect(
        await sql.query(
          "SELECT month, pricing_revision, amount_micros FROM org_wallet_monthly_tariffs",
        ),
      ).toEqual([{ month: "2026-12", pricing_revision: "hosted-2026-12-v1", amount_micros: 0 }]);

      // usageSummary AND /v1/organizations/:id/wallet/usage-summary succeed with originalIncludedMicros = 1_500_000!
      const personalSummary = await billingDec8.usageSummary(personalOrgId);
      expect(personalSummary.originalIncludedMicros).toBe(1_500_000);
      expect(personalSummary.availableMicros).toBe(1_500_000);
      expect(personalSummary.periodEnd).toBe("2027-01-01T00:00:00.000Z");
      const personalSummaryHttp = await readJson(
        await appDec8.fetch(
          new Request(`${ORIGIN}/v1/organizations/${personalOrgId}/wallet/usage-summary`, {
            headers: { host: HOST, authorization: `Bearer ${userSessionToken}` },
          }),
        ),
      );
      expect(personalSummaryHttp.status, personalSummaryHttp.text).toBe(200);
      expect(
        (personalSummaryHttp.body.usageSummary as Record<string, unknown>).originalIncludedMicros,
      ).toBe("1500000");

      // (d) Direct Login -> finite-window org-wallet Allowance -> create/delete resource -> lot-preserving close!
      const loginStartV1 = await readJson(
        await appDec8.fetch(
          new Request(`${V1_ROOT}/login`, {
            method: "POST",
            headers: { host: HOST, "content-type": "application/json" },
            body: JSON.stringify({ clientName: "dec8-cli" }),
          }),
        ),
      );
      const approveGet = await appDec8.fetch(
        new Request(
          `${V1_ROOT}/login/approve?userCode=${encodeURIComponent(String(loginStartV1.body.userCode))}`,
          { headers: { host: HOST, cookie: userCookie } },
        ),
      );
      const approveHtml = await approveGet.text();
      await appDec8.fetch(
        new Request(`${V1_ROOT}/login/approve`, {
          method: "POST",
          headers: {
            host: HOST,
            origin: ORIGIN,
            "content-type": "application/x-www-form-urlencoded",
            cookie: userCookie,
          },
          body: new URLSearchParams({
            userCode: String(loginStartV1.body.userCode),
            organizationId: extractFormInput(
              approveHtml,
              "/takoform/v1/login/approve",
              "organizationId",
            ),
            csrf: extractFormInput(approveHtml, "/takoform/v1/login/approve", "csrf"),
            decision: "approve",
          }).toString(),
        }),
      );
      const polled = await readJson(
        await appDec8.fetch(
          new Request(`${V1_ROOT}/login/${encodeURIComponent(String(loginStartV1.body.id))}/poll`, {
            method: "POST",
            headers: { host: HOST, "content-type": "application/json" },
            body: JSON.stringify({ pollSecret: String(loginStartV1.body.pollSecret) }),
          }),
        ),
      );
      const directToken = String(polled.body.credential.token);
      const windowSeconds =
        Math.floor((Date.parse("2027-01-01T00:00:00.000Z") - clock().getTime()) / 1000) - 60;
      const openAllowance = await readJson(
        await appDec8.fetch(
          new Request(`${V1_ROOT}/allowances`, {
            method: "POST",
            headers: {
              host: HOST,
              authorization: `Bearer ${directToken}`,
              "content-type": "application/json",
              "idempotency-key": crypto.randomUUID(),
            },
            body: JSON.stringify({
              method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
              asset: "USD",
              maxAmount: "1.5",
              windowSeconds,
            }),
          }),
        ),
      );
      expect(openAllowance.status, openAllowance.text).toBe(200);
      const allowanceId = String(openAllowance.body.id);

      const createKv = await readJson(
        await appDec8.fetch(
          new Request(`${V1_ROOT}/resources`, {
            method: "POST",
            headers: {
              host: HOST,
              authorization: `Bearer ${directToken}`,
              "content-type": "application/json",
              "idempotency-key": crypto.randomUUID(),
            },
            body: JSON.stringify({
              form: EDGE_FORM_URLS.EdgeKVNamespace,
              name: "dec8-kv",
              spec: {},
              settlement: {
                offering: { id: "EdgeKVNamespace", revision: pricing.revision },
                allowanceId,
              },
            }),
          }),
        ),
      );
      expect(createKv.status, createKv.text).toBe(202);
      const kvUid = String(createKv.body.resourceUid);
      expect(await appDec8.drainTakoformV1()).toBeGreaterThanOrEqual(1);
      await must(appDec8.takoformV1Host?.settlement, "v1 settlement").recordMeteredUsage({
        principal: { principal: `org:${personalOrgId}`, label: "Dec8 Launch User" },
        resourceUid: kvUid,
        meter: EDGE_METER_URLS["kv-reads"],
        quantity: "200000", // $0.30
        periodStart: clock().toISOString(),
        periodEnd: clock().toISOString(),
        dedupeKey: "dec8-usage-1",
      });
      const kvRead = await readJson(
        await appDec8.fetch(
          new Request(`${V1_ROOT}/resources/${kvUid}`, {
            headers: { host: HOST, authorization: `Bearer ${directToken}` },
          }),
        ),
      );
      const delKv = await readJson(
        await appDec8.fetch(
          new Request(`${V1_ROOT}/resources/${kvUid}`, {
            method: "DELETE",
            headers: {
              host: HOST,
              authorization: `Bearer ${directToken}`,
              "idempotency-key": crypto.randomUUID(),
              "expected-generation": String(kvRead.body.generation),
            },
          }),
        ),
      );
      expect(delKv.status, delKv.text).toBe(202);
      expect(await appDec8.drainTakoformV1()).toBeGreaterThanOrEqual(1);

      const closeRes = await readJson(
        await appDec8.fetch(
          new Request(`${V1_ROOT}/allowances/${allowanceId}/close`, {
            method: "POST",
            headers: {
              host: HOST,
              authorization: `Bearer ${directToken}`,
              "idempotency-key": crypto.randomUUID(),
            },
          }),
        ),
      );
      expect(closeRes.status, closeRes.text).toBe(200);
      expect(closeRes.body.status).toBe("closed");
      // Unused $1.20 returns strictly as expiring free credit (NEVER purchased!)
      expect(await billingDec8.creditBreakdown(personalOrgId)).toEqual({
        freeAvailableMicros: 1_200_000,
        freeExpiresAt: "2027-01-01T00:00:00.000Z",
        subscriptionAvailableMicros: 0,
        subscriptionExpiresAt: null,
        purchasedAvailableMicros: 0,
      });

      // (e) 2nd manual org for same user gets $0 and usageSummary succeeds cleanly
      const userActor = must(
        await accounts.authenticate(`Bearer ${userSessionToken}`),
        "userActor",
      );
      const secondOrg = await accounts.createOrganization({
        actor: userActor,
        name: "Dec8 Second Org",
      });
      expect((await billingDec8.creditBreakdown(secondOrg.id)).freeAvailableMicros).toBe(0);
      expect((await billingDec8.usageSummary(secondOrg.id)).originalIncludedMicros).toBe(0);

      // (f) Deploying a subsequent Dec 15 revision preserves valid usageSummary & workspaceUsage for the Dec 8 personal org!
      currentTime = "2026-12-15T00:00:00.000Z";
      const { history: _dec8History, ...dec8WithoutHistory } = dec8Raw;
      const dec15Config = must(
        parseBillingConfig(
          JSON.stringify({
            ...dec8WithoutHistory,
            revision: "hosted-2026-12-v3",
            effectiveAt: "2026-12-15T00:00:00.000Z",
            freeCreditMidMonthActivation: false,
            history: [dec1Raw, dec8WithoutHistory],
          }),
        ),
        "dec15Config",
      );
      const appDec15 = buildWithBilling(dec15Config);
      expect(
        (await must(appDec15.orgBilling, "appDec15.orgBilling").usageSummary(personalOrgId))
          .originalIncludedMicros,
      ).toBe(1_500_000);
      const dec15WorkspaceUsage = await must(
        appDec15.orgBilling,
        "appDec15.orgBilling",
      ).workspaceUsage(personalOrgId);
      expect(dec15WorkspaceUsage.usageSummary.originalIncludedMicros).toBe(1_500_000);

      // (g) Advancing clock to 2027-01-01 freezes 2027-01 naturally at 1_500_000 via normal month-start!
      currentTime = "2027-01-01T00:00:00.000Z";
      const janPersonal = await must(appDec15.orgBilling, "appDec15.orgBilling").creditBreakdown(
        personalOrgId,
      );
      expect(janPersonal).toEqual({
        freeAvailableMicros: 1_500_000,
        freeExpiresAt: "2027-02-01T00:00:00.000Z",
        subscriptionAvailableMicros: 0,
        subscriptionExpiresAt: null,
        purchasedAvailableMicros: 0,
      });
      expect(
        await sql.query(
          "SELECT month, pricing_revision, amount_micros FROM org_wallet_monthly_tariffs ORDER BY month",
        ),
      ).toEqual([
        { month: "2026-12", pricing_revision: "hosted-2026-12-v1", amount_micros: 0 },
        { month: "2027-01", pricing_revision: "hosted-2026-12-v3", amount_micros: 1_500_000 },
      ]);
      // Smoke org and 2nd org still get $0 in Jan 2027 under personal-org-only
      expect(
        (await must(appDec15.orgBilling, "appDec15.orgBilling").usageSummary(smokeOrg.id))
          .originalIncludedMicros,
      ).toBe(0);
      expect(
        (await must(appDec15.orgBilling, "appDec15.orgBilling").usageSummary(secondOrg.id))
          .originalIncludedMicros,
      ).toBe(0);
    } finally {
      db.close();
    }
  });

  test("OrgLimitPolicy 80% and 95% warnings fire cleanly for a mid-month activated personal org", async () => {
    const db = migratedDatabase();
    try {
      const sql = createSqliteSql(db);
      let currentTime = "2026-12-01T12:00:00.000Z";
      const clock = () => new Date(currentTime);
      const identity = {
        verify: async (input: { readonly provider: string; readonly assertion: string }) => ({
          providerSubject: input.assertion,
          email: `${input.assertion}@example.test`,
          displayName: input.assertion,
        }),
      };
      const accounts = createAccounts({ sql, identity, clock });
      const dec1Raw = {
        schemaVersion: 1,
        revision: "warn-2026-12-v1",
        effectiveAt: "2026-12-01T00:00:00.000Z",
        currency: "USD",
        holdTtlSeconds: 86_400,
        freeIncludedMinor: 0,
        purchaseCreditExpiry: { kind: "none" },
        plans: {},
        meters: {
          requests: { unit: "request", rate: { numeratorMicros: "1", denominator: "1" } },
        },
      };
      const dec1Config = must(parseBillingConfig(JSON.stringify(dec1Raw)), "dec1Config");
      const ledger = createLedger(sql, clock, { hostedPaidFreeExclusion: true });
      const limitPolicy = createOrgLimitPolicy({ sql, clock });
      const billingDec1 = createOrgBilling({
        sql,
        clock,
        ledger,
        config: dec1Config,
        hostedPaidFreeExclusion: true,
        limitPolicy,
      });

      // Freeze 2026-12 tariff at $0 on Dec 1
      const earlyUser = await accounts.signIn({ provider: "google", assertion: "warn-early" });
      const earlyOrg = await accounts.createOrganization({
        actor: must(await accounts.authenticate(`Bearer ${earlyUser.sessionToken}`), "earlyActor"),
        name: "Early Org",
      });
      expect((await billingDec1.wallet(earlyOrg.id)).availableMicros).toBe(0);

      // Dec 8: activate $1.50/month mid-month for new personal orgs
      currentTime = "2026-12-08T12:00:00.000Z";
      const dec8Config = must(
        parseBillingConfig(
          JSON.stringify({
            ...dec1Raw,
            revision: "warn-2026-12-v2",
            effectiveAt: "2026-12-08T12:00:00.000Z",
            freeIncludedMinor: 150,
            freeCreditEligibility: "personal-org-only",
            freeCreditProviders: ["google"],
            freeCreditMidMonthActivation: true,
            history: [dec1Raw],
          }),
        ),
        "dec8Config",
      );
      const billingDec8 = createOrgBilling({
        sql,
        clock,
        ledger,
        config: dec8Config,
        hostedPaidFreeExclusion: true,
        limitPolicy,
      });
      const personalSignIn = await accounts.signIn({
        provider: "google",
        assertion: "warn-personal",
      });
      const personalActor = must(
        await accounts.authenticate(`Bearer ${personalSignIn.sessionToken}`),
        "personalActor",
      );
      const { organization: personalOrg } = await accounts.createPersonalOrganization({
        actor: personalActor,
      });
      expect((await billingDec8.wallet(personalOrg.id)).availableMicros).toBe(1_500_000);

      // Spend 80% ($1.20) -> 80% warning recorded; then spend +15% ($1.425 total) -> 95% warning recorded
      currentTime = "2026-12-08T15:00:00.000Z";
      await billingDec8.usage({
        organizationId: personalOrg.id,
        reference: "midmonth-warn-80",
        meter: "requests",
        quantity: "1200000",
        quantityUnit: "request",
        periodStart: "2026-12-08T12:00:00.000Z",
        periodEnd: "2026-12-08T13:00:00.000Z",
        pricingRevision: dec8Config.revision,
        expectedMicros: 1_200_000,
        measurementFingerprint: "midmonth-80",
      });
      await billingDec8.usage({
        organizationId: personalOrg.id,
        reference: "midmonth-warn-95",
        meter: "requests",
        quantity: "225000",
        quantityUnit: "request",
        periodStart: "2026-12-08T13:00:00.000Z",
        periodEnd: "2026-12-08T14:00:00.000Z",
        pricingRevision: dec8Config.revision,
        expectedMicros: 225_000,
        measurementFingerprint: "midmonth-95",
      });
      const delivered: OrgUsageWarning[] = [];
      const transport: OrgUsageWarningTransport = {
        async deliver(warning) {
          delivered.push(warning);
          return { deliveryReference: `midmonth_notif_${delivered.length}` };
        },
      };
      const count = await limitPolicy.dispatchWarnings(transport, 10);
      expect(count).toBe(2);
      expect(delivered.map((w) => w.thresholdBasisPoints).sort((a, b) => a - b)).toEqual([
        8000, 9500,
      ]);
      expect(delivered.every((w) => w.organizationId === personalOrg.id)).toBe(true);
    } finally {
      db.close();
    }
  });

  test("free-tier-only mode with Stripe Checkout disabled does not render Stripe return confirmation form and rejects checkout verify POST with 404", async () => {
    const f = await createFreeTierLaunchFixture();
    try {
      const { cookie } = await f.completeGoogleOidcSignIn({
        sub: "google-no-stripe-checkout",
        email: "nostripe@example.test",
        name: "No Stripe User",
      });
      const personalRow = (
        await f.sql.query("SELECT org_id FROM personal_organizations LIMIT 1")
      )[0];
      const orgId = String(must(personalRow?.org_id, "personal org id"));

      // GET /account?org=...&checkout=cs_test_... must NOT render Stripe Checkout verification form
      const res = await f.app.fetch(
        new Request(
          `${ORIGIN}/account?org=${encodeURIComponent(orgId)}&checkout=cs_test_disabled_checkout_01`,
          { headers: { host: HOST, cookie } },
        ),
      );
      expect(res.status).toBe(200);
      const html = await res.text();
      assertStrictZeroJsPage(res, html);
      expect(html).not.toContain("/account/billing/checkout/verify");
      expect(html).not.toContain("Verify Checkout Payment");
      expect(html).toContain("Payment verification is unavailable for this account.");

      // POST /account/billing/checkout/verify must return 404 when Stripe Checkout is disabled
      const verifyRes = await f.app.fetch(
        formPost(
          "/account/billing/checkout/verify",
          {
            organizationId: orgId,
            checkoutSessionId: "cs_test_disabled_checkout_01",
            csrf: "unused",
          },
          { cookie },
        ),
      );
      expect(verifyRes.status).toBe(404);
    } finally {
      f.db.close();
    }
  });
});

describe("Free-tier monthly Allowance auto-rollover (UTC month boundary) & Console polish", () => {
  async function provisionGoogleUserWithToken(
    f: Awaited<ReturnType<typeof createFreeTierLaunchFixture>>,
    user: { readonly sub: string; readonly email: string; readonly name: string },
  ) {
    const startRes = await readJson(
      await f.app.fetch(
        new Request(`${V1_ROOT}/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ clientName: "Rollover Test Client" }),
        }),
      ),
    );
    expect(startRes.status).toBe(202);
    const login = startRes.body as { id: string; userCode: string; pollSecret: string };
    const approvePath = `/takoform/v1/login/approve?userCode=${encodeURIComponent(login.userCode)}`;
    const signedIn = await f.completeGoogleOidcSignIn({ ...user, returnTo: approvePath });
    const approveGet = await f.app.fetch(
      new Request(`${ORIGIN}${approvePath}`, {
        headers: { host: HOST, cookie: signedIn.cookie },
      }),
    );
    expect(approveGet.status).toBe(200);
    const approveHtml = await approveGet.text();
    const orgId = extractFormInput(approveHtml, "/takoform/v1/login/approve", "organizationId");
    const csrf = extractFormInput(approveHtml, "/takoform/v1/login/approve", "csrf");
    const approved = await f.app.fetch(
      formPost(
        "/takoform/v1/login/approve",
        { userCode: login.userCode, organizationId: orgId, csrf, decision: "approve" },
        { cookie: signedIn.cookie },
      ),
    );
    expect(approved.status).toBe(200);
    const polled = await readJson(
      await f.app.fetch(
        new Request(`${V1_ROOT}/login/${login.id}/poll`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ pollSecret: login.pollSecret }),
        }),
      ),
    );
    expect(polled.status).toBe(200);
    return {
      orgId,
      principal: `org:${orgId}`,
      token: String(polled.body.credential.token),
      cookie: signedIn.cookie,
    };
  }

  async function openDecemberFreeAllowance(
    f: Awaited<ReturnType<typeof createFreeTierLaunchFixture>>,
    token: string,
    maxAmount = "1.5",
  ): Promise<string> {
    const windowSeconds = Math.floor(
      (Date.parse("2027-01-01T00:00:00.000Z") - f.clock().getTime()) / 1000,
    );
    const opened = await readJson(
      await f.v1Request(token, "/allowances", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
        body: JSON.stringify({
          method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
          asset: "USD",
          maxAmount,
          windowSeconds,
          clientReference: "dec-2026-free",
        }),
      }),
    );
    expect(opened.status, opened.text).toBe(200);
    return String(opened.body.id);
  }

  async function createMeteredKv(
    f: Awaited<ReturnType<typeof createFreeTierLaunchFixture>>,
    token: string,
    name: string,
    allowanceId: string,
  ): Promise<string> {
    const created = await readJson(
      await f.v1Request(token, "/resources", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
        body: JSON.stringify({
          form: EDGE_FORM_URLS.EdgeKVNamespace,
          name,
          spec: {},
          settlement: {
            offering: { id: "EdgeKVNamespace", revision: pricing.revision },
            allowanceId,
          },
        }),
      }),
    );
    expect(created.status, created.text).toBe(202);
    expect(await f.app.drainTakoformV1()).toBeGreaterThanOrEqual(1);
    return String(created.body.resourceUid);
  }

  test("active Dec resource auto-rebinds to fresh $1.50 Jan Allowance at UTC month boundary with zero carryover of unused Dec credit", async () => {
    const f = await createFreeTierLaunchFixture("2026-12-10T12:00:00.000Z");
    try {
      const user = await provisionGoogleUserWithToken(f, {
        sub: "google-rollover-active",
        email: "active@example.test",
        name: "Active User",
      });
      const decAllowanceId = await openDecemberFreeAllowance(f, user.token);
      const kvUid = await createMeteredKv(f, user.token, "active-kv", decAllowanceId);

      // Spend $0.30 in Dec (leaving $1.20 unused Dec credit!)
      f.setTime("2026-12-15T12:00:00.000Z");
      const settlement = must(f.app.takoformV1Host?.settlement, "v1 settlement");
      await settlement.recordMeteredUsage({
        principal: { principal: user.principal, label: "Active User" },
        resourceUid: kvUid,
        meter: EDGE_METER_URLS["kv-reads"],
        quantity: "200000", // 200k @ $1.50/1M = $0.30
        periodStart: "2026-12-15T10:00:00.000Z",
        periodEnd: "2026-12-15T10:00:00.000Z",
        dedupeKey: "dec-usage-030",
      });

      // 1 second before midnight: STILL December -> NO premature rollover
      f.setTime("2026-12-31T23:59:59.000Z");
      await must(f.app.takoformV1Host, "v1 host").alarm();
      const decList = await readJson(await f.v1Request(user.token, "/allowances"));
      expect(decList.status).toBe(200);
      expect(decList.body.items).toHaveLength(1);
      expect(decList.body.items[0].id).toBe(decAllowanceId);

      // Cross UTC month boundary -> 2027-01-01T00:00:01Z: cron alarm rolls over!
      f.setTime("2027-01-01T00:00:01.000Z");
      await must(f.app.takoformV1Host, "v1 host").alarm();

      const janList = await readJson(await f.v1Request(user.token, "/allowances"));
      expect(janList.status).toBe(200);
      expect(janList.body.items).toHaveLength(2);
      const decAllowance = janList.body.items.find((a: { id: string }) => a.id === decAllowanceId);
      const janAllowance = janList.body.items.find((a: { id: string }) => a.id !== decAllowanceId);
      expect(decAllowance).toMatchObject({
        id: decAllowanceId,
        status: "closed",
        chargedAmount: "0.3",
        settlement: {
          closeReason: "expired",
          finalAmount: "0.3",
          refundedAmount: "0", // Unused $1.20 Dec credit expired cleanly, NEVER refunded as permanent cash!
        },
      });
      expect(janAllowance).toMatchObject({
        status: "active",
        method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
        asset: "USD",
        maxAmount: "1.5", // Strictly $1.50 — NEVER stacked to $2.70!
        availableAmount: "1.5",
        clientReference: "free-tier-monthly:2027-01",
      });
      expect(Date.parse(janAllowance.windowExpiresAt)).toBeLessThanOrEqual(
        Date.parse("2027-02-01T00:00:00.000Z"),
      );
      expect(Date.parse(janAllowance.windowExpiresAt)).toBeGreaterThan(
        Date.parse("2027-01-31T23:59:00.000Z"),
      );

      // Active resource automatically rebound to Jan Allowance without generation bump or exit deadline
      const kvAfter = await readJson(await f.v1Request(user.token, `/resources/${kvUid}`));
      expect(kvAfter.status).toBe(200);
      expect(kvAfter.body.generation).toBe(1);
      expect(kvAfter.body.confirmed).toMatchObject({ generation: 1 });
      expect(kvAfter.body.settlement).toMatchObject({
        allowanceId: janAllowance.id,
        exitDeadline: null,
        paused: false,
      });

      // Wallet has zero permanent/purchased credit leaked from Dec's unused $1.20
      const breakdown = await must(f.app.orgBilling, "orgBilling").creditBreakdown(user.orgId);
      expect(breakdown.purchasedAvailableMicros).toBe(0);
      expect(breakdown.freeAvailableMicros).toBe(0);

      // January metered usage charges the new Jan Allowance cleanly
      f.setTime("2027-01-02T00:00:00.000Z");
      await settlement.recordMeteredUsage({
        principal: { principal: user.principal, label: "Active User" },
        resourceUid: kvUid,
        meter: EDGE_METER_URLS["kv-reads"],
        quantity: "100000", // $0.15
        periodStart: "2027-01-01T01:00:00.000Z",
        periodEnd: "2027-01-01T02:00:00.000Z",
        dedupeKey: "jan-usage-015",
      });
      const janAfterUsage = await readJson(
        await f.v1Request(user.token, `/allowances/${janAllowance.id}`),
      );
      expect(janAfterUsage.body).toMatchObject({
        status: "active",
        chargedAmount: "0.15",
        availableAmount: "1.35",
      });
    } finally {
      f.db.close();
    }
  });

  test("exhausted Dec resource ($1.50 spent Dec 20) auto-recovers on Jan 1 while explicitly paused resource stays paused", async () => {
    const f = await createFreeTierLaunchFixture("2026-12-05T12:00:00.000Z");
    try {
      const user = await provisionGoogleUserWithToken(f, {
        sub: "google-rollover-exhausted",
        email: "exhausted@example.test",
        name: "Exhausted User",
      });
      const decAllowanceId = await openDecemberFreeAllowance(f, user.token);
      const exhaustedKv = await createMeteredKv(f, user.token, "exhausted-kv", decAllowanceId);
      const manualPausedKv = await createMeteredKv(
        f,
        user.token,
        "explicit-paused-kv",
        decAllowanceId,
      );

      // Explicitly pause manualPausedKv while Allowance is still active (exit_deadline = NULL, paused = 1)
      const store = must(f.app.takoformV1Host?.store, "v1 store");
      expect(
        await store.setResourceExitGrace(
          user.principal,
          manualPausedKv,
          null,
          true,
          "2026-12-06T00:00:00.000Z",
        ),
      ).toBe(true);

      // Exhaust all $1.50 on Dec 20 (overflowing the $1.50 cap triggers status="exhausted")
      f.setTime("2026-12-20T12:00:00.000Z");
      const settlement = must(f.app.takoformV1Host?.settlement, "v1 settlement");
      await settlement.recordMeteredUsage({
        principal: { principal: user.principal, label: "Exhausted User" },
        resourceUid: exhaustedKv,
        meter: EDGE_METER_URLS["kv-reads"],
        quantity: "1000001", // > $1.50 -> caps at $1.50 and marks Allowance exhausted
        periodStart: "2026-12-20T10:00:00.000Z",
        periodEnd: "2026-12-20T12:00:00.000Z",
        dedupeKey: "dec-exhaust-all",
      });
      const decExhausted = await readJson(
        await f.v1Request(user.token, `/allowances/${decAllowanceId}`),
      );
      expect(decExhausted.body.status).toBe("exhausted");

      // Simulate runtime pausing exhaustedKv after exit grace while Dec Allowance closes as expired on Dec 25
      f.setTime("2026-12-25T12:00:00.000Z");
      await must(f.app.takoformV1Host, "v1 host").alarm();
      expect(
        await store.setResourceExitGrace(
          user.principal,
          exhaustedKv,
          "2026-12-21T12:00:00.000Z",
          true,
          "2026-12-25T12:01:00.000Z",
        ),
      ).toBe(true);
      // Verify extendBoundGrace preserved explicit pause without stamping exit_deadline
      const pausedBeforeJan = await readJson(
        await f.v1Request(user.token, `/resources/${manualPausedKv}`),
      );
      expect(pausedBeforeJan.body.settlement).toMatchObject({
        allowanceId: decAllowanceId,
        exitDeadline: null,
        paused: true,
      });

      const decClosed = await readJson(
        await f.v1Request(user.token, `/allowances/${decAllowanceId}`),
      );
      expect(decClosed.body).toMatchObject({
        status: "closed",
        settlement: { closeReason: "expired" },
      });

      // Mid-December tick (Dec 28): MUST NOT grant early January credit
      f.setTime("2026-12-28T00:00:00.000Z");
      await must(f.app.takoformV1Host, "v1 host").alarm();
      expect(
        (await readJson(await f.v1Request(user.token, "/allowances"))).body.items,
      ).toHaveLength(1);

      // Jan 1 00:00:01Z: cron alarm recovers exhaustedKv onto fresh $1.50 Jan Allowance!
      f.setTime("2027-01-01T00:00:01.000Z");
      await must(f.app.takoformV1Host, "v1 host").alarm();

      const janList = await readJson(await f.v1Request(user.token, "/allowances"));
      expect(janList.body.items).toHaveLength(2);
      const janAllowance = janList.body.items.find((a: { id: string }) => a.id !== decAllowanceId);
      expect(janAllowance).toMatchObject({
        status: "active",
        maxAmount: "1.5",
        availableAmount: "1.5",
        clientReference: "free-tier-monthly:2027-01",
      });

      const recoveredRes = await readJson(
        await f.v1Request(user.token, `/resources/${exhaustedKv}`),
      );
      expect(recoveredRes.body.settlement).toMatchObject({
        allowanceId: janAllowance.id,
        exitDeadline: null,
        paused: false,
      });

      // Explicitly paused resource (paused=1, exit_deadline=NULL) was NOT touched or unpaused
      const stillPausedRes = await readJson(
        await f.v1Request(user.token, `/resources/${manualPausedKv}`),
      );
      expect(stillPausedRes.body.settlement).toMatchObject({
        allowanceId: decAllowanceId,
        exitDeadline: null,
        paused: true,
      });
    } finally {
      f.db.close();
    }
  });

  test("manually closed Allowances and custom paid/mixed Allowances are NEVER auto-rolled over", async () => {
    const f = await createFreeTierLaunchFixture("2026-12-10T12:00:00.000Z");
    try {
      // User A: opens Dec free Allowance, binds resource, then manually closes Allowance on Dec 15
      const userA = await provisionGoogleUserWithToken(f, {
        sub: "google-manual-close",
        email: "manual@example.test",
        name: "Manual Close",
      });
      const decA = await openDecemberFreeAllowance(f, userA.token);
      const kvA = await createMeteredKv(f, userA.token, "manual-close-kv", decA);

      f.setTime("2026-12-15T12:00:00.000Z");
      const closeRes = await readJson(
        await f.v1Request(userA.token, `/allowances/${decA}/close`, {
          method: "POST",
          headers: { "idempotency-key": crypto.randomUUID() },
        }),
      );
      expect(closeRes.status, closeRes.text).toBe(200);
      expect(closeRes.body).toMatchObject({
        status: "closed",
        settlement: { closeReason: "client_requested" },
      });

      // User B: has $5.00 purchased cash + $1.50 free credit, opens custom $5.00 finite Allowance
      const userB = await provisionGoogleUserWithToken(f, {
        sub: "google-paid-custom",
        email: "paid@example.test",
        name: "Paid Custom",
      });
      await f.ledger.fund({
        organizationId: userB.orgId,
        fundingRef: "purchased-topup-500",
        amountMicros: 5_000_000,
        kind: "purchased",
        consumptionClass: "purchased",
      });
      const decB = await openDecemberFreeAllowance(f, userB.token, "5");
      const kvB = await createMeteredKv(f, userB.token, "paid-custom-kv", decB);

      // Cross UTC month boundary to Jan 1 -> run alarm, GET /allowances, and GET /account
      f.setTime("2027-01-01T00:00:01.000Z");
      await must(f.app.takoformV1Host, "v1 host").alarm();

      const listA = await readJson(await f.v1Request(userA.token, "/allowances"));
      expect(listA.body.items).toHaveLength(1);
      expect(listA.body.items[0].id).toBe(decA);
      expect(
        (await readJson(await f.v1Request(userA.token, `/resources/${kvA}`))).body.settlement
          .allowanceId,
      ).toBe(decA);

      const listB = await readJson(await f.v1Request(userB.token, "/allowances"));
      expect(listB.body.items).toHaveLength(1);
      expect(listB.body.items[0].id).toBe(decB);
      expect(
        (await readJson(await f.v1Request(userB.token, `/resources/${kvB}`))).body.settlement
          .allowanceId,
      ).toBe(decB);
    } finally {
      f.db.close();
    }
  });

  test("concurrent rollover ticks and lazy GET /allowances + GET /account are 100% idempotent (single Jan Allowance)", async () => {
    const f = await createFreeTierLaunchFixture("2026-12-20T12:00:00.000Z");
    try {
      // User 1: concurrent alarm() + GET /allowances + GET /account race
      const user1 = await provisionGoogleUserWithToken(f, {
        sub: "google-concurrent-rollover-1",
        email: "conc1@example.test",
        name: "Concurrent One",
      });
      const dec1 = await openDecemberFreeAllowance(f, user1.token);
      const kv1 = await createMeteredKv(f, user1.token, "conc-kv-1", dec1);

      // User 2: lazy GET /account trigger ONLY (no cron alarm, no GET /allowances)
      const user2 = await provisionGoogleUserWithToken(f, {
        sub: "google-lazy-account-2",
        email: "lazy2@example.test",
        name: "Lazy Two",
      });
      const dec2 = await openDecemberFreeAllowance(f, user2.token);
      const kv2 = await createMeteredKv(f, user2.token, "lazy-kv-2", dec2);

      // Jump to Jan 1 and refresh User 2 browser session cookie
      f.setTime("2027-01-01T00:00:01.000Z");
      const user2FreshSignIn = await f.completeGoogleOidcSignIn({
        sub: "google-lazy-account-2",
        email: "lazy2@example.test",
        name: "Lazy Two",
      });

      // First test User 2 pure lazy GET /account BEFORE any alarm runs!
      const accountRes = await f.app.fetch(
        new Request(`${ORIGIN}/account?org=${encodeURIComponent(user2.orgId)}`, {
          headers: { host: HOST, cookie: user2FreshSignIn.cookie },
        }),
      );
      expect(accountRes.status).toBe(200);
      const kv2AfterAccount = await readJson(await f.v1Request(user2.token, `/resources/${kv2}`));
      expect(kv2AfterAccount.body.settlement.allowanceId).not.toBe(dec2);
      expect(kv2AfterAccount.body.settlement.exitDeadline).toBeNull();

      // Now test concurrent race on User 1: 2x alarm() + 2x GET /allowances simultaneously!
      const host = must(f.app.takoformV1Host, "v1 host");
      await Promise.all([
        host.alarm(),
        host.alarm(),
        f.v1Request(user1.token, "/allowances"),
        f.v1Request(user1.token, "/allowances"),
      ]);

      const janRows1 = await f.sql.query(
        "SELECT id, state, max_amount_scaled, client_reference FROM tf_v1_allowances WHERE principal = ? AND client_reference = 'free-tier-monthly:2027-01'",
        [user1.principal],
      );
      expect(janRows1).toHaveLength(1);
      expect(janRows1[0]).toMatchObject({
        state: "active",
        client_reference: "free-tier-monthly:2027-01",
      });
      const kv1After = await readJson(await f.v1Request(user1.token, `/resources/${kv1}`));
      expect(kv1After.body.settlement).toMatchObject({
        allowanceId: String(janRows1[0]?.id),
        exitDeadline: null,
        paused: false,
      });
    } finally {
      f.db.close();
    }
  });

  test("/account hides Create organization form at maxOrganizationsPerPrincipal limit and renders strictly scoped, HTML-escaped Worker Runtime Logs panel", async () => {
    const logCalls: { principal: string; workerUid: string; limit: number }[] = [];
    const sampleLogs: readonly TakoformV1WorkerLogEntry[] = [
      {
        at: "2026-12-09T10:00:01.000Z",
        handler: "fetch",
        status: 200,
        durationMs: 12,
        level: "info",
        message: "GET /health ok",
      },
      {
        at: "2026-12-09T10:00:02.000Z",
        handler: "queue",
        status: null,
        durationMs: 45,
        level: "warn",
        message: "retrying batch",
      },
      {
        at: "2026-12-09T10:00:03.000Z",
        handler: "scheduled",
        status: 500,
        durationMs: null,
        level: "error",
        message: "Unhandled <script>alert(1)</script>\r\n\u0000boom",
      },
    ];
    const f = await createFreeTierLaunchFixture("2026-12-09T10:00:00.000Z", {
      maxOrganizationsPerPrincipal: 1,
      v1ListWorkerLogs: async (principal, workerUid, limit) => {
        logCalls.push({ principal, workerUid, limit });
        return sampleLogs;
      },
    });
    try {
      const user1 = await provisionGoogleUserWithToken(f, {
        sub: "google-console-polish-1",
        email: "polish1@example.test",
        name: "Console User 1",
      });
      const user2 = await provisionGoogleUserWithToken(f, {
        sub: "google-console-polish-2",
        email: "polish2@example.test",
        name: "Console User 2",
      });

      // 1. Org limit reached (1 / 1) -> hides Create organization form on /account?tab=access and /account
      for (const path of [
        `/account?org=${encodeURIComponent(user1.orgId)}&tab=access`,
        `/account?org=${encodeURIComponent(user1.orgId)}`,
      ]) {
        const res = await f.app.fetch(
          new Request(`${ORIGIN}${path}`, { headers: { host: HOST, cookie: user1.cookie } }),
        );
        expect(res.status).toBe(200);
        const html = await res.text();
        assertStrictZeroJsPage(res, html);
        expect(html).toContain("Organization limit reached (1 / 1).");
        expect(html).not.toContain('action="/account/organizations"');
        expect(html).not.toContain("Create organization");
      }

      // 2. Create a ModuleWorker + EdgeKVNamespace for User 1, and a ModuleWorker for User 2
      const allowance1 = await openDecemberFreeAllowance(f, user1.token);
      const allowance2 = await openDecemberFreeAllowance(f, user2.token);
      const createWorker = async (token: string, name: string, allowanceId: string) => {
        const res = await readJson(
          await f.v1Request(token, "/resources", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "idempotency-key": crypto.randomUUID(),
            },
            body: JSON.stringify({
              form: EDGE_FORM_URLS.ModuleWorker,
              name,
              spec: {},
              settlement: {
                offering: { id: "ModuleWorker", revision: pricing.revision },
                allowanceId,
              },
            }),
          }),
        );
        expect(res.status, res.text).toBe(202);
        expect(await f.app.drainTakoformV1()).toBeGreaterThanOrEqual(1);
        return String(res.body.resourceUid);
      };
      const worker1Uid = await createWorker(user1.token, "my-api-worker", allowance1);
      const kv1Uid = await createMeteredKv(f, user1.token, "my-kv-store", allowance1);
      const worker2Uid = await createWorker(user2.token, "other-tenant-worker", allowance2);

      // 3. /account?tab=resources renders Logs link for ModuleWorker only
      const resourcesRes = await f.app.fetch(
        new Request(`${ORIGIN}/account?org=${encodeURIComponent(user1.orgId)}&tab=resources`, {
          headers: { host: HOST, cookie: user1.cookie },
        }),
      );
      expect(resourcesRes.status).toBe(200);
      const resourcesHtml = await resourcesRes.text();
      assertStrictZeroJsPage(resourcesRes, resourcesHtml);
      expect(resourcesHtml).toContain(`logs=${encodeURIComponent(worker1Uid)}`);
      expect(resourcesHtml).not.toContain(`logs=${encodeURIComponent(kv1Uid)}`);

      // 4. Opening /account?tab=resources&logs=<worker1Uid> renders sanitized, HTML-escaped zero-JS logs table
      const logsRes = await f.app.fetch(
        new Request(
          `${ORIGIN}/account?org=${encodeURIComponent(user1.orgId)}&tab=resources&logs=${encodeURIComponent(worker1Uid)}`,
          { headers: { host: HOST, cookie: user1.cookie } },
        ),
      );
      expect(logsRes.status).toBe(200);
      const logsHtml = await logsRes.text();
      assertStrictZeroJsPage(logsRes, logsHtml);
      expect(logCalls).toEqual([{ principal: user1.principal, workerUid: worker1Uid, limit: 50 }]);
      expect(logsHtml).toContain("Worker Runtime Logs: my-api-worker");
      expect(logsHtml).toContain("2026-12-09T10:00:01.000Z");
      expect(logsHtml).toContain("GET /health ok");
      expect(logsHtml).toContain("12 ms");
      expect(logsHtml).toContain("retrying batch");
      expect(logsHtml).toContain("45 ms");
      expect(logsHtml).toContain("Unhandled &lt;script&gt;alert(1)&lt;/script&gt; boom");
      expect(logsHtml).not.toContain("<script>alert(1)</script>");

      // 5. Cross-tenant Worker UID, non-Worker UID (KV), and invalid UID NEVER invoke listWorkerLogs!
      logCalls.length = 0;
      const crossTenantRes = await f.app.fetch(
        new Request(
          `${ORIGIN}/account?org=${encodeURIComponent(user1.orgId)}&tab=resources&logs=${encodeURIComponent(worker2Uid)}`,
          { headers: { host: HOST, cookie: user1.cookie } },
        ),
      );
      expect(crossTenantRes.status).toBe(200);
      expect(await crossTenantRes.text()).toContain("Worker not found in this organization.");
      expect(logCalls).toHaveLength(0);

      const nonWorkerRes = await f.app.fetch(
        new Request(
          `${ORIGIN}/account?org=${encodeURIComponent(user1.orgId)}&tab=resources&logs=${encodeURIComponent(kv1Uid)}`,
          { headers: { host: HOST, cookie: user1.cookie } },
        ),
      );
      expect(nonWorkerRes.status).toBe(200);
      expect(await nonWorkerRes.text()).toContain("Worker not found in this organization.");
      expect(logCalls).toHaveLength(0);

      const badIdRes = await f.app.fetch(
        new Request(
          `${ORIGIN}/account?org=${encodeURIComponent(user1.orgId)}&tab=resources&logs=${encodeURIComponent("../../etc/passwd")}`,
          { headers: { host: HOST, cookie: user1.cookie } },
        ),
      );
      expect(badIdRes.status).toBe(200);
      expect(await badIdRes.text()).toContain("Ignored invalid Worker logs filter.");
      expect(logCalls).toHaveLength(0);
    } finally {
      f.db.close();
    }
  });

  test("[P0] concurrent free-credit drain between creditBreakdown and orgBilling.hold refuses rollover without debiting 1 micro of purchased cash", async () => {
    const f = await createFreeTierLaunchFixture("2026-12-10T12:00:00.000Z");
    try {
      const user = await provisionGoogleUserWithToken(f, {
        sub: "google-toctou-free-only",
        email: "toctou@example.test",
        name: "TOCTOU Guard",
      });
      // Open pure free Dec Allowance ($1.50) BEFORE adding purchased cash
      const decAllowanceId = await openDecemberFreeAllowance(f, user.token);
      const kvUid = await createMeteredKv(f, user.token, "toctou-kv", decAllowanceId);

      // Now org tops up $10.00 permanent purchased cash in wallet
      await f.ledger.fund({
        organizationId: user.orgId,
        fundingRef: "purchased-1000-toctou",
        amountMicros: 10_000_000,
        kind: "purchased",
        consumptionClass: "purchased",
      });

      // Cross to Jan 1: wrap orgBilling.creditBreakdown to drain Jan free credit RIGHT AFTER
      // creditBreakdown returns $1.50 free (simulating a concurrent TOCTOU consumer!)
      f.setTime("2027-01-01T00:00:01.000Z");
      const orgBilling = must(f.app.orgBilling, "orgBilling");
      const origCreditBreakdown = orgBilling.creditBreakdown.bind(orgBilling);
      let drainedConcurrently = false;
      (orgBilling as { creditBreakdown: typeof orgBilling.creditBreakdown }).creditBreakdown =
        async (orgId) => {
          const res = await origCreditBreakdown(orgId);
          if (!drainedConcurrently && orgId === user.orgId && res.freeAvailableMicros > 0) {
            drainedConcurrently = true;
            // Concurrently consume $0.50 of Jan's free credit via another hold/usage BEFORE rollover calls orgBilling.hold($1.50)!
            await orgBilling.hold({
              organizationId: orgId,
              reference: "concurrent-consumer-500k",
              amountMicros: 500_000,
              pricingRevision: pricing.revision,
              measurementFingerprint: "concurrent-consumer-500k",
            });
          }
          return res;
        };

      // Run rollover tick: hold($1.50) allocates $1.00 free + $0.50 purchased -> MUST release hold BEFORE capture!
      await must(f.app.takoformV1Host, "v1 host").alarm();
      expect(drainedConcurrently).toBe(true);

      // 1. ZERO purchased cash was debited (remains exact $10.00 = 10_000_000 micros!)
      const breakdownAfter = await origCreditBreakdown(user.orgId);
      expect(breakdownAfter.purchasedAvailableMicros).toBe(10_000_000);
      // 2. Remaining $1.00 free credit was ALSO released back cleanly (not leaked/captured!)
      expect(breakdownAfter.freeAvailableMicros).toBe(1_000_000);
      // 3. Immediately after the declined alarm tick (before any subsequent lazy rollover),
      //    no visible Jan Allowance was activated; journal recorded pure-free precondition decline
      const visibleAfterDecline = await f.sql.query(
        "SELECT id FROM tf_v1_allowances WHERE principal = ? AND public_visible = 1",
        [user.principal],
      );
      expect(visibleAfterDecline).toEqual([{ id: decAllowanceId }]);
      const journalRows = await f.sql.query(
        "SELECT value_json FROM tf_v1_payment_rail_journal WHERE value_json LIKE ?",
        [`%${ORG_WALLET_PURE_FREE_CREDIT_PRECONDITION}%`],
      );
      expect(journalRows.length).toBeGreaterThanOrEqual(1);

      // 4. Subsequent alarm tick (with no further drain!) cleanly opens a $1.00 pure-free Jan Allowance
      //    using ONLY the remaining $1.00 free credit, STILL leaving $10.00 purchased cash untouched!
      await must(f.app.takoformV1Host, "v1 host").alarm();
      const allowancesNext = await readJson(await f.v1Request(user.token, "/allowances"));
      expect(allowancesNext.body.items).toHaveLength(2);
      const janAllowance = allowancesNext.body.items.find(
        (a: { id: string }) => a.id !== decAllowanceId,
      );
      expect(janAllowance).toMatchObject({
        status: "active",
        maxAmount: "1",
        availableAmount: "1",
        clientReference: "free-tier-monthly:2027-01",
      });
      const finalBreakdown = await origCreditBreakdown(user.orgId);
      expect(finalBreakdown.purchasedAvailableMicros).toBe(10_000_000);
      expect(finalBreakdown.freeAvailableMicros).toBe(0);
      const kvAfter = await readJson(await f.v1Request(user.token, `/resources/${kvUid}`));
      expect(kvAfter.body.settlement.allowanceId).toBe(janAllowance.id);
    } finally {
      f.db.close();
    }
  });

  test("[P1-2] cron rollover keyset cursor prevents head-of-line starvation behind 25 ineligible expired Allowances", async () => {
    const f = await createFreeTierLaunchFixture("2026-12-10T12:00:00.000Z");
    try {
      // Provision 1 real eligible personal org first, then force its org ID to sort AFTER "org_000_..."
      const eligible = await provisionGoogleUserWithToken(f, {
        sub: "google-tail-eligible",
        email: "tail@example.test",
        name: "Tail Eligible",
      });
      const eligibleDecAllowance = await openDecemberFreeAllowance(f, eligible.token);
      const eligibleKv = await createMeteredKv(f, eligible.token, "tail-kv", eligibleDecAllowance);

      // Seed 25 ineligible expired paid Allowances whose principals ("org:org_000_00" .. "org:org_000_24")
      // sort lexicographically strictly BEFORE `eligible.principal` ("org:org_<uuid>" / hex >= '0', wait: '000_' < all hex starting > '000_' or use 'org:!00_' which sorts before '0'-'z' in BINARY!)
      const nowIso = "2026-12-10T12:00:00.000Z";
      const decEndIso = "2026-12-31T23:59:59.000Z";
      for (let i = 0; i < 25; i += 1) {
        const padded = String(i).padStart(2, "0");
        const ineligiblePrincipal = `org:0000_ineligible_${padded}`;
        const ineligibleAllowanceId = `allow_ineligible_${padded}`;
        const ineligibleResourceUid = `res_ineligible_${padded}`;
        const ineligibleOpId = `op_ineligible_${padded}`;
        await f.sql.run(
          `INSERT INTO tf_v1_allowances
            (id, principal, method, asset, state, max_amount_scaled, spent_amount_scaled, held_amount_scaled,
             unbilled_amount_scaled, tax_total_scaled, window_seconds, window_started_at, expires_at,
             created_at, updated_at, billing_model, refund_policy, public_visible)
           VALUES (?, ?, ?, 'USD', 'closed', '500000000', '0', '0', '0', '0', 86400, ?, ?, ?, ?, 'prepaid', 'credit_only', 1)`,
          [
            ineligibleAllowanceId,
            ineligiblePrincipal,
            TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
            nowIso,
            decEndIso,
            nowIso,
            nowIso,
          ],
        );
        await f.sql.run(
          `INSERT INTO tf_v1_resources
            (uid, principal, form_url, name, generation, confirmed_generation, confirmed_spec_json,
             phase, spec_json, observed_json, output_json, last_operation, created_at, backend_id, target_key)
           VALUES (?, ?, ?, ?, 1, 1, '{}', 'idle', '{}', '{}', '{}', ?, ?, 'simulated:edge-v1', ?)`,
          [
            ineligibleResourceUid,
            ineligiblePrincipal,
            EDGE_FORM_URLS.EdgeKVNamespace,
            `ineligible-kv-${padded}`,
            ineligibleOpId,
            nowIso,
            ineligibleResourceUid,
          ],
        );
        await f.sql.run(
          `INSERT INTO tf_v1_resource_billing
            (resource_uid, principal, offering_id, offering_revision, pricing, allowance_id, binding_segments_json, updated_at)
           VALUES (?, ?, 'EdgeKVNamespace', ?, 'metered', ?, ?, ?)`,
          [
            ineligibleResourceUid,
            ineligiblePrincipal,
            pricing.revision,
            ineligibleAllowanceId,
            JSON.stringify([
              {
                offering: { id: "EdgeKVNamespace", revision: pricing.revision },
                pricing: "metered",
                asset: "USD",
                exitGraceSeconds: 3600,
                allowanceId: ineligibleAllowanceId,
                requiresMeteredHeadroom: true,
                start: nowIso,
                end: null,
              },
            ]),
            nowIso,
          ],
        );
      }
      expect(`org:0000_ineligible_24` < eligible.principal).toBe(true);

      // Advance to Jan 1: Tick 1 scans first 20 ineligible rows and advances cursor;
      // Tick 2 picks up from cursor, scans remaining 5 ineligible rows + `eligible`, and rolls over `eligible`!
      f.setTime("2027-01-01T00:00:01.000Z");
      const settlement = must(f.app.takoformV1Host?.settlement, "v1 settlement");
      await settlement.reconcilePendingAllowances(20);
      const afterTick1 = await readJson(
        await f.v1Request(eligible.token, `/resources/${eligibleKv}`),
      );
      expect(afterTick1.body.settlement.allowanceId).toBe(eligibleDecAllowance);

      await settlement.reconcilePendingAllowances(20);
      const afterTick2 = await readJson(
        await f.v1Request(eligible.token, `/resources/${eligibleKv}`),
      );
      expect(afterTick2.body.settlement.allowanceId).not.toBe(eligibleDecAllowance);
      expect(afterTick2.body.settlement.exitDeadline).toBeNull();
      expect(afterTick2.body.settlement.paused).toBe(false);
    } finally {
      f.db.close();
    }
  });

  test("[P1-4A + P2] hold-mode org-wallet persists creditSlices in journal and /account degrades cleanly on AggregateError(503)", async () => {
    const f = await createFreeTierLaunchFixture("2026-12-10T12:00:00.000Z");
    try {
      const user = await provisionGoogleUserWithToken(f, {
        sub: "google-hold-mode-slices",
        email: "holdmode@example.test",
        name: "Hold Mode User",
      });
      // Build a hold-mode org-wallet rail (credit omitted -> mode === "hold") and open a free hold
      const deps = createTakoserverOrgWalletRailDeps({
        sql: f.sql,
        clock: f.clock,
        orgBilling: must(f.app.orgBilling, "orgBilling"),
        ledger: f.ledger,
        pricingRevision: pricing.revision,
      });
      const holdModeRail = createOrgWalletPaymentRailAdapter({
        billing: deps.billing,
        organizationId: deps.organizationId,
        journal: deps.journal,
        pricingRevision: deps.pricingRevision,
        clock: f.clock,
        settlementBufferSeconds: 0,
        ...(deps.readHoldCreditSlices ? { readHoldCreditSlices: deps.readHoldCreditSlices } : {}),
      });
      const openResult = await holdModeRail.open(
        {
          principal: { principal: user.principal, label: "Hold Mode User" },
          allowanceId: "hold-mode-allow-1",
          attemptId: "hold-mode-attempt-1",
          idempotencyKey: "hold-mode-attempt-1",
        },
        {
          method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
          asset: "USD",
          maxAmount: "1.5",
          windowSeconds: 3600,
        },
      );
      expect(openResult.status).toBe("confirmed");
      const journalKey = `takoform-v1/payment/org-wallet/${encodeURIComponent(user.orgId)}/hold-mode-allow-1/hold-mode-attempt-1`;
      const journalEntry = await deps.journal.read(journalKey);
      expect(journalEntry).toMatchObject({
        mode: "hold",
        receiptStatus: "live",
        heldMicros: 1_500_000,
        creditSlices: [
          {
            kind: "plan-included",
            consumptionClass: "free",
            expiresAt: "2027-01-01T00:00:00.000Z",
            amountMicros: 1_500_000,
          },
        ],
      });

      // P2: AggregateError wrapping multiple transient 503s from reconcileFreeTierRollover degrades cleanly to 200 + warning banner
      const ssr = createAccountSsr({
        publicOrigin: ORIGIN,
        signingKey: Buffer.alloc(32, 0x77),
        sql: f.sql,
        accounts: f.accounts,
        identityProviders: [
          { id: "google", displayName: "Google", method: "oidc", clientId: GOOGLE_CLIENT_ID },
        ],
        ledger: f.ledger,
        clock: f.clock,
        takoformV1Console: {
          basePath: "/takoform/v1",
          discovery: must(f.app.takoformV1Host, "v1 host").discovery,
          forms: must(f.app.takoformV1Host, "v1 host").forms,
          listResources: async () => ({ items: [], nextCursor: null }),
          listOperations: async () => ({ items: [], nextCursor: null }),
          settlement: {
            getBillingSummary: async () => ({
              principal: user.principal,
              periodStart: "2026-12-01T00:00:00.000Z",
              periodEnd: "2027-01-01T00:00:00.000Z",
              asOf: "2026-12-10T12:00:00.000Z",
              currencies: [],
              latestReceipts: [],
            }),
            listAllowances: async () => ({ items: [], nextCursor: null }),
            listAllowanceUsage: async () => ({ items: [], nextCursor: null }),
            closeAllowance: async () => {
              throw temporarilyUnavailable();
            },
            reconcileFreeTierRollover: async () => {
              throw new AggregateError(
                [temporarilyUnavailable(), temporarilyUnavailable()],
                "Free-tier rollover failed",
              );
            },
          },
        },
      });
      const res = await ssr.fetchOrNull(
        new Request(`${ORIGIN}/account?org=${encodeURIComponent(user.orgId)}`, {
          headers: { host: HOST, cookie: user.cookie },
        }),
      );
      expect(res?.status).toBe(200);
      const html = await must(res, "ssr response").text();
      assertStrictZeroJsPage(must(res, "ssr response"), html);
      expect(html).toContain("Takoform v1 allowance rollover is in progress. Refresh shortly.");
    } finally {
      f.db.close();
    }
  });
});
