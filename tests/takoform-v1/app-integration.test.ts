import type { SQLQueryBindings } from "bun:sqlite";
import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import pricing from "../../config/shared-hosted-pricing.json";
import { buildApp } from "../../src/app.ts";
import { createAccounts } from "../../src/auth.ts";
import { type BillingConfig, parseBillingConfig } from "../../src/billing-config.ts";
import { createWorkerEntry, type WorkerEnv } from "../../src/entry-worker.ts";
import { createLedger } from "../../src/ledger.ts";
import { createMemoryObjectStore } from "../../src/objects-mem.ts";
import { createSqliteSql } from "../../src/sql-sqlite.ts";
import { parseTakoformV1ApplicationConfig } from "../../src/takoform-v1/config.ts";
import { EDGE_FORM_URLS } from "../../src/takoform-v1/edge-catalog.ts";
import {
  buildTakoserverBillingConfigFromHostedPricing,
  COMMITTED_SHARED_HOSTED_PRICING,
  listEdgeFormDefinitions,
} from "../../src/takoform-v1/index.ts";
import { createSqlPaymentRailJournal } from "../../src/takoform-v1/org-wallet-bridge.ts";
import {
  type StripeCheckoutClient,
  TAKOFORM_V1_PAYMENT_METHODS,
} from "../../src/takoform-v1/payment-rails.ts";
import { applyTakoformV1Schema } from "../../src/takoform-v1/schema.ts";
import { migratedDatabase } from "../helpers/migrated-database.ts";
import { TEST_TAKOFORM_V2_CONFIG } from "../helpers/takoform-v2-config.ts";

const ORIGIN = "https://api.takoserver.test";
const ROOT = `${ORIGIN}/takoform/v1`;
const TERMS = "https://takoserver.test/terms";
const KEY = Buffer.alloc(32, 0x6d).toString("base64url");
const v1ConfigJson = JSON.stringify({
  enableSettlement: true,
  termsUrl: TERMS,
  publicForms: true,
  publicOfferings: true,
  usageDelayLimitSeconds: 0,
  allowedOrigins: ["https://client.takoserver.test"],
});
const parsedBillingConfig = parseBillingConfig(
  JSON.stringify({
    schemaVersion: 1,
    revision: "takoform-v1-test-r1",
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

type ProbeResult = {
  ok: boolean;
  passed: number;
  failed: number;
  skipped: number;
  cleanupFailures: readonly unknown[];
  results: readonly { id: string; status: string; error?: string; detail?: string }[];
};

function parsedConfig(json = v1ConfigJson) {
  const config = parseTakoformV1ApplicationConfig(json, {
    TAKOSERVER_TAKOFORM_V1_CURSOR_KEY: KEY,
  });
  if (!config) throw new Error("v1 fixture config was disabled");
  return config;
}

async function fixture(
  origin = ORIGIN,
  freeCreditMicros = 0,
  stripe?: StripeCheckoutClient,
  expiringCreditMicros = 0,
) {
  const db = migratedDatabase();
  const sql = createSqliteSql(db);
  await applyTakoformV1Schema(sql);
  const clock = () => new Date();
  const identity = {
    async verify({ assertion }: { assertion: string }) {
      return {
        providerSubject: assertion,
        email: `${assertion}@example.test`,
        displayName: assertion,
      };
    },
  };
  const accounts = createAccounts({ sql, identity, clock });
  const ownerSession = await accounts.signIn({ provider: "google", assertion: "owner" });
  const owner = await accounts.authenticate(`Bearer ${ownerSession.sessionToken}`);
  if (!owner) throw new Error("owner session did not authenticate");
  const organization = await accounts.createOrganization({ actor: owner, name: "V1 Host Org" });
  const alternateOrganization = await accounts.createOrganization({
    actor: owner,
    name: "V1 Host Alternate Org",
  });
  const ownerSecondSession = await accounts.signIn({ provider: "google", assertion: "owner" });
  if (ownerSecondSession.sessionToken === ownerSession.sessionToken)
    throw new Error("second owner session token was reused");
  const apiKey = await accounts.createApiKey({
    actor: owner,
    organizationId: organization.id,
    name: "V1 Host key",
    scopes: [
      "resources:read",
      "resources:write",
      "wallet:read",
      "wallet:write",
      "payments:write",
      "usage:read",
    ],
    expiresInSeconds: 3_600,
  });
  const readOnlyKey = await accounts.createApiKey({
    actor: owner,
    organizationId: organization.id,
    name: "V1 Host reader",
    scopes: ["resources:read", "wallet:read", "usage:read"],
    expiresInSeconds: 3_600,
  });
  const secondarySession = await accounts.signIn({ provider: "google", assertion: "second-owner" });
  const secondaryOwner = await accounts.authenticate(`Bearer ${secondarySession.sessionToken}`);
  if (!secondaryOwner) throw new Error("secondary session did not authenticate");
  const secondaryOrganization = await accounts.createOrganization({
    actor: secondaryOwner,
    name: "Secondary V1 Host Org",
  });
  const secondaryKey = await accounts.createApiKey({
    actor: secondaryOwner,
    organizationId: secondaryOrganization.id,
    name: "Secondary V1 Host key",
    scopes: ["resources:read", "resources:write", "wallet:read", "wallet:write", "usage:read"],
    expiresInSeconds: 3_600,
  });
  const ledger = createLedger(sql, clock);
  if (freeCreditMicros > 0) {
    await ledger.fund({
      organizationId: organization.id,
      fundingRef: "test:v1:funding:free",
      amountMicros: freeCreditMicros,
      kind: "direct",
      consumptionClass: "free",
    });
  }
  if (expiringCreditMicros > 0) {
    await ledger.fund({
      organizationId: organization.id,
      fundingRef: "test:v1:funding:expiring",
      amountMicros: expiringCreditMicros,
      kind: "purchased",
      consumptionClass: "purchased",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
  }
  await ledger.fund({
    organizationId: organization.id,
    fundingRef: "test:v1:funding:50",
    amountMicros: 50_000_000,
    kind: "purchased",
    consumptionClass: "purchased",
  });
  await ledger.fund({
    organizationId: secondaryOrganization.id,
    fundingRef: "test:v1:funding:secondary:50",
    amountMicros: 50_000_000,
    kind: "purchased",
    consumptionClass: "purchased",
  });
  const app = buildApp({
    sql,
    clock,
    objects: createMemoryObjectStore(),
    identity,
    settlement: {
      async verify() {
        throw new Error("external funding is not configured");
      },
    },
    billingConfig,
    publicOrigin: origin,
    consoleOrigin: origin,
    forms: [],
    hostForms: [],
    offerings: [],
    v2: TEST_TAKOFORM_V2_CONFIG,
    v1: parsedConfig(),
    v1PricingConfig: pricing,
    v1SimulateMissingBackends: true,
    ...(stripe && {
      v1PaymentRails: {
        stripeCheckout: {
          stripe,
          successUrl: "https://takoserver.test/payment/success",
          cancelUrl: "https://takoserver.test/payment/cancel",
        },
      },
    }),
  });
  const root = `${origin}/takoform/v1`;
  const bearer = `Bearer ${apiKey.secret}`;
  async function request(path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    if (!headers.has("Authorization")) headers.set("Authorization", bearer);
    return app.fetch(new Request(`${root}${path}`, { ...init, headers }));
  }
  return {
    db,
    sql,
    app,
    accounts,
    organization,
    ownerSession,
    ownerSecondSession,
    apiKey,
    alternateOrganization,
    secondaryKey,
    readOnlyKey,
    ledger,
    root,
    request,
  };
}

async function jsonResponse(response: Response) {
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: text ? JSON.parse(text) : null,
    text,
  };
}

test("v1 startup parser accepts complete input and fails closed on unsafe config", () => {
  expect(parsedConfig()).toMatchObject({
    basePath: "/takoform/v1",
    enableSettlement: true,
    login: true,
    privateInputs: false,
  });
  expect(parseTakoformV1ApplicationConfig(undefined, {})).toBeUndefined();
  expect(parseTakoformV1ApplicationConfig("  ", {})).toBeUndefined();
  const config = parseTakoformV1ApplicationConfig("{}", {
    TAKOSERVER_TAKOFORM_V1_CURSOR_KEY: KEY,
    TAKOSERVER_TAKOFORM_V1_PRIVATE_INPUTS_KEY: Buffer.alloc(48, 77).toString("base64url"),
  });
  expect(config).toMatchObject({
    privateInputs: true,
    publicOfferings: true,
    enableSettlement: false,
  });
  expect(config?.privateInputsSealKey).toHaveLength(32);
  expect(() => parseTakoformV1ApplicationConfig("{}", {})).toThrow();
  expect(() =>
    parseTakoformV1ApplicationConfig("{}", {
      TAKOSERVER_TAKOFORM_V1_CURSOR_KEY: Buffer.alloc(8).toString("base64url"),
    }),
  ).toThrow();
  expect(() => parsedConfig(JSON.stringify({ privateInputs: true }))).toThrow();
  expect(() => parsedConfig(JSON.stringify({ enableSettlement: true }))).toThrow();
  for (const basePath of ["relative", "/trailing/", "/double//segment", "/v1/../escape"])
    expect(() => parsedConfig(JSON.stringify({ basePath }))).toThrow();
});

test("SQL payment journals read replacements and list a literal prefix in binary order", async () => {
  using db = migratedDatabase();
  const sql = createSqliteSql(db);
  await applyTakoformV1Schema(sql);
  const writer = createSqlPaymentRailJournal(sql);
  const reader = createSqlPaymentRailJournal(sql);
  for (const key of ["a%_/b", "a%_/A", "abc/b"]) await writer.write(key, { version: 1 });
  await writer.write("a%_/b", { version: 2 });
  expect(await reader.read("a%_/b")).toEqual({ version: 2 });
  expect(await reader.read("missing")).toBeNull();
  expect(await reader.list("a%_/")).toEqual([
    { key: "a%_/A", value: { version: 1 } },
    { key: "a%_/b", value: { version: 2 } },
  ]);
});

test("buildApp mounts v1 discovery, protects its routes and retains unrelated routing", async () => {
  const f = await fixture();
  try {
    const discovery = await jsonResponse(
      await f.app.fetch(new Request(`${ORIGIN}/.well-known/takoform`)),
    );
    expect(discovery).toMatchObject({
      status: 200,
      body: { api: "takoform.com/v1", baseUrl: ROOT, login: true },
    });
    expect(discovery.body.settlement).toBeDefined();
    const product = await jsonResponse(
      await f.app.fetch(new Request(`${ORIGIN}/.well-known/takoserver`)),
    );
    expect(product.status).toBe(200);
    expect(product.body.endpoints.takoformV1).toBe(ROOT);
    expect(product.body.endpoints.takoformDiscovery).toBe(`${ORIGIN}/.well-known/takoform`);
    expect(product.body.endpoints.takoform).toBe(`${ORIGIN}/apis/forms.takoform.com/v2`);
    for (const path of ["/", "/openapi.json"]) {
      expect((await f.app.fetch(new Request(ORIGIN + path))).status).toBe(200);
    }
    expect((await f.request("/me", { headers: { Authorization: "" } })).status).toBe(401);
    const me = await jsonResponse(await f.request("/me"));
    expect(me).toMatchObject({ status: 200, body: { principal: `org:${f.organization.id}` } });
    expect((await f.app.fetch(new Request(`${ORIGIN}/.well-known/takoform/v2`))).status).toBe(200);
    expect((await f.app.fetch(new Request(`${ORIGIN}/v1/catalog`))).status).not.toBe(404);
    expect((await f.app.fetch(new Request(`${ORIGIN}/takoform/v1-not-mounted/me`))).status).toBe(
      404,
    );
    const preflight = await f.app.fetch(
      new Request(`${ROOT}/resources`, {
        method: "OPTIONS",
        headers: {
          Origin: "https://client.takoserver.test",
          "Access-Control-Request-Method": "POST",
        },
      }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(
      "https://client.takoserver.test",
    );
    const denied = await f.app.fetch(
      new Request(`${ROOT}/resources`, {
        method: "OPTIONS",
        headers: { Origin: "https://untrusted.test", "Access-Control-Request-Method": "POST" },
      }),
    );
    expect(denied.status).toBe(403);
    expect(denied.headers.get("Access-Control-Allow-Origin")).toBeNull();
  } finally {
    f.db.close();
  }
});

test("buildApp boots v1-only loopback HTTP server with v2 omitted and serves discovery, sign-in, and login approval", async () => {
  using db = migratedDatabase();
  const sql = createSqliteSql(db);
  await applyTakoformV1Schema(sql);
  const clock = () => new Date();
  const loopbackOrigin = "http://127.0.0.1:41234";
  const loopbackHost = new URL(loopbackOrigin).host;
  const identity = {
    async verify({ assertion }: { assertion: string }) {
      return {
        providerSubject: assertion,
        email: `${assertion}@example.test`,
        displayName: assertion,
      };
    },
  };
  const accounts = createAccounts({ sql, identity, clock });
  const ownerSession = await accounts.signIn({ provider: "google", assertion: "loopback-owner" });
  const owner = await accounts.authenticate(`Bearer ${ownerSession.sessionToken}`);
  if (!owner) throw new Error("loopback owner session did not authenticate");
  await accounts.createOrganization({ actor: owner, name: "Loopback Org" });

  // Omitting BOTH v1 and v2 fails closed.
  expect(() =>
    buildApp({
      sql,
      clock,
      objects: createMemoryObjectStore(),
      identity,
      settlement: {
        async verify() {
          throw new Error("not configured");
        },
      },
      publicOrigin: loopbackOrigin,
      forms: [],
      hostForms: [],
      offerings: [],
    }),
  ).toThrow(TypeError);

  // Omitting v2 when v1 is configured boots cleanly on loopback HTTP.
  const app = buildApp({
    sql,
    clock,
    objects: createMemoryObjectStore(),
    identity,
    settlement: {
      async verify() {
        throw new Error("not configured");
      },
    },
    billingConfig,
    publicOrigin: loopbackOrigin,
    forms: [],
    hostForms: [],
    offerings: [],
    v1: parsedConfig(),
    v1PricingConfig: pricing,
    v1SimulateMissingBackends: true,
  });

  expect(await app.tickTakoformV2()).toBeNull();

  const discovery = await jsonResponse(
    await app.fetch(
      new Request(`${loopbackOrigin}/.well-known/takoform`, {
        headers: { Host: loopbackHost },
      }),
    ),
  );
  expect(discovery).toMatchObject({
    status: 200,
    body: {
      api: "takoform.com/v1",
      baseUrl: `${loopbackOrigin}/takoform/v1`,
      login: true,
    },
  });

  // v2 route cleanly falls through to 404 when v2 is omitted.
  const v2Discovery = await app.fetch(
    new Request(`${loopbackOrigin}/.well-known/takoform/v2`, {
      headers: { Host: loopbackHost },
    }),
  );
  expect(v2Discovery.status).toBe(404);

  const signIn = await app.fetch(
    new Request(`${loopbackOrigin}/account/signin`, {
      headers: { Host: loopbackHost },
    }),
  );
  expect(signIn.status).toBe(200);
  expect(signIn.headers.get("Referrer-Policy")).toBe("same-origin");

  // Unauthenticated GET /takoform/v1/login/approve redirects to /account/signin.
  const unauthApprove = await app.fetch(
    new Request(`${loopbackOrigin}/takoform/v1/login/approve`, {
      headers: { Host: loopbackHost },
    }),
  );
  expect(unauthApprove.status).toBe(303);
  expect(unauthApprove.headers.get("Referrer-Policy")).toBe("same-origin");
  expect(unauthApprove.headers.get("Location")).toBe(
    `/account/signin?returnTo=${encodeURIComponent("/takoform/v1/login/approve")}`,
  );

  // Authenticated GET /takoform/v1/login/approve renders the approval screen.
  const authApprove = await app.fetch(
    new Request(`${loopbackOrigin}/takoform/v1/login/approve`, {
      headers: {
        Host: loopbackHost,
        Cookie: `takoserver_session=${ownerSession.sessionToken}`,
      },
    }),
  );
  expect(authApprove.status).toBe(200);
  expect(authApprove.headers.get("Referrer-Policy")).toBe("same-origin");
});

test("POST /resources returns actionable RFC 9457 detail for unadvertised or malformed form URLs without echoing input", async () => {
  const f = await fixture();
  try {
    const missingTrailingSlash = EDGE_FORM_URLS.EdgeKVNamespace.replace(/\/$/u, "");
    const unadvertised = await jsonResponse(
      await f.request("/resources", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({
          form: missingTrailingSlash,
          name: "bad-form-slash",
          spec: {},
        }),
      }),
    );
    expect(unadvertised.status).toBe(422);
    expect(unadvertised.headers.get("Content-Type")).toContain("application/problem+json");
    expect(unadvertised.body).toMatchObject({
      type: "https://takoform.com/v1/problems/invalid-spec",
      status: 422,
      title: "Invalid content",
    });
    expect(typeof unadvertised.body.detail).toBe("string");
    expect(unadvertised.body.detail).toContain("GET /forms");
    expect(unadvertised.body.detail).not.toContain(missingTrailingSlash);

    const untrustedMalformed = "not-a-form-url-<script>";
    const malformed = await jsonResponse(
      await f.request("/resources", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({
          form: untrustedMalformed,
          name: "bad-form-syntax",
          spec: {},
        }),
      }),
    );
    expect(malformed.status).toBe(400);
    expect(malformed.headers.get("Content-Type")).toContain("application/problem+json");
    expect(malformed.body).toMatchObject({
      type: "https://takoform.com/v1/problems/invalid-request",
      status: 400,
      title: "Invalid request",
    });
    expect(typeof malformed.body.detail).toBe("string");
    expect(malformed.body.detail).toContain("GET /forms");
    expect(malformed.body.detail).not.toContain(untrustedMalformed);
  } finally {
    f.db.close();
  }
});

test("Direct Login requires a same-origin human confirmation and revokes the issued session", async () => {
  const f = await fixture();
  try {
    let wakes = 0;
    const started = await jsonResponse(
      await f.app.fetch(
        new Request(`${ROOT}/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clientName: "V1 <integration> client" }),
        }),
        {
          waitUntil: () => {},
          wakeTakoformV1: () => {
            wakes++;
          },
        },
      ),
    );
    expect(started.status, started.text).toBe(202);
    expect(wakes).toBe(1);
    expect(started.body.status).toBe("pending");
    expect(started.body.verificationUrl).toBe(`${ROOT}/login/approve`);
    expect(started.body.verificationUrl).not.toContain(started.body.pollSecret);
    const poll = () =>
      f.request(`/login/${started.body.id}/poll`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pollSecret: started.body.pollSecret }),
      });
    expect((await jsonResponse(await poll())).body.status).toBe("pending");
    const verification = new URL(started.body.verificationUrl);
    verification.searchParams.set("userCode", started.body.userCode);
    verification.searchParams.set("organizationId", f.organization.id);
    const browserHeaders = {
      Host: verification.host,
      Cookie: `__Host-takoserver_session=${f.ownerSession.sessionToken}`,
    };
    const anonymousGet = await f.app.fetch(new Request(verification));
    expect(anonymousGet.status).toBe(303);
    expect(anonymousGet.headers.get("Location")).toBe(
      `/account/signin?returnTo=${encodeURIComponent(`${verification.pathname}${verification.search}`)}`,
    );
    expect(anonymousGet.headers.get("Cache-Control")).toBe("no-store");
    for (let attempt = 0; attempt < 12; attempt++) {
      const anonymousLookup = await f.app.fetch(new Request(verification));
      expect(anonymousLookup.status).toBe(303);
    }
    const unauthenticated = await f.app.fetch(
      new Request(started.body.verificationUrl, {
        method: "POST",
        headers: { Host: verification.host, Origin: ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({
          userCode: started.body.userCode,
          csrf: "missing",
          decision: "approve",
        }),
      }),
    );
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get("Cache-Control")).toBe("no-store");
    const chooseOrganizationUrl = new URL(verification);
    chooseOrganizationUrl.searchParams.delete("organizationId");
    const chooseOrganization = await f.app.fetch(
      new Request(chooseOrganizationUrl, { headers: browserHeaders }),
    );
    expect(chooseOrganization.status).toBe(200);
    const organizationChoiceHtml = await chooseOrganization.text();
    expect(organizationChoiceHtml).toContain('name="organizationId"');
    expect(organizationChoiceHtml).not.toContain("V1 &lt;integration&gt; client");
    const form = await f.app.fetch(new Request(verification, { headers: browserHeaders }));
    expect(form.status).toBe(200);
    expect(form.headers.get("Content-Type")).toContain("text/html");
    expect(form.headers.get("Content-Security-Policy")).toContain("form-action 'self'");
    expect(form.headers.get("X-Frame-Options")).toBe("DENY");
    expect(form.headers.get("Cache-Control")).toBe("no-store");
    expect(form.headers.get("Referrer-Policy")).toBe("same-origin");
    const html = await form.text();
    expect(html).toContain("V1 &lt;integration&gt; client");
    expect(html).not.toContain("<integration>");
    const hidden = (name: string) => {
      const value = new RegExp(`name="${name}" value="([^"]+)"`, "u").exec(html)?.[1];
      if (!value) throw new Error(`missing ${name} confirmation field`);
      return value;
    };
    const decision = new URLSearchParams({
      userCode: hidden("userCode"),
      organizationId: f.organization.id,
      csrf: hidden("csrf"),
      decision: "approve",
    });
    const originalCsrf = hidden("csrf");
    const alternateVerification = new URL(verification);
    alternateVerification.searchParams.set("organizationId", f.alternateOrganization.id);
    const alternatePage = await f.app.fetch(
      new Request(alternateVerification, { headers: browserHeaders }),
    );
    expect(alternatePage.status).toBe(200);
    const alternateHtml = await alternatePage.text();
    const alternateCsrf = /name="csrf" value="([^"]+)"/u.exec(alternateHtml)?.[1];
    expect(alternateCsrf).toBeString();
    expect(alternateCsrf).not.toBe(originalCsrf);
    const otherSessionPage = await f.app.fetch(
      new Request(verification, {
        headers: {
          Host: verification.host,
          Cookie: `__Host-takoserver_session=${f.ownerSecondSession.sessionToken}`,
        },
      }),
    );
    const otherSessionCsrf = /name="csrf" value="([^"]+)"/u.exec(
      await otherSessionPage.text(),
    )?.[1];
    expect(otherSessionPage.status).toBe(200);
    expect(otherSessionCsrf).toBeString();
    expect(otherSessionCsrf).not.toBe(originalCsrf);
    const postDecision = (headers: Record<string, string>, body: URLSearchParams | string) =>
      f.app.fetch(
        new Request(started.body.verificationUrl, {
          method: "POST",
          headers: { ...browserHeaders, ...headers },
          body,
        }),
      );
    for (const evidence of [
      { Origin: "https://hostile.test" },
      { Origin: ORIGIN, "Sec-Fetch-Site": "cross-site" },
      {},
    ] as Record<string, string>[]) {
      expect((await postDecision(evidence, decision)).status).toBe(403);
    }
    const badCsrf = new URLSearchParams(decision);
    badCsrf.set("csrf", "0".repeat(64));
    expect((await postDecision({ Origin: ORIGIN }, badCsrf)).status).toBe(403);
    const switchedOrgWithOldCsrf = new URLSearchParams(decision);
    switchedOrgWithOldCsrf.set("organizationId", f.alternateOrganization.id);
    expect((await postDecision({ Origin: ORIGIN }, switchedOrgWithOldCsrf)).status).toBe(403);
    const crossSession = await f.app.fetch(
      new Request(started.body.verificationUrl, {
        method: "POST",
        headers: {
          Host: verification.host,
          Cookie: `__Host-takoserver_session=${f.ownerSecondSession.sessionToken}`,
          Origin: ORIGIN,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: decision,
      }),
    );
    expect(crossSession.status).toBe(403);
    const secondSessionCookie = {
      Host: verification.host,
      Cookie: `__Host-takoserver_session=${f.ownerSecondSession.sessionToken}`,
    };
    for (let attempt = 0; attempt < 8; attempt++) {
      const lookup = await f.app.fetch(
        new Request(
          `${started.body.verificationUrl}?userCode=AAAAAAAAAAAA&organizationId=${f.organization.id}`,
          {
            headers: secondSessionCookie,
          },
        ),
      );
      expect(lookup.status).toBe(404);
    }
    const secondSessionLimited = await f.app.fetch(
      new Request(
        `${started.body.verificationUrl}?userCode=AAAAAAAAAAAA&organizationId=${f.organization.id}`,
        {
          headers: secondSessionCookie,
        },
      ),
    );
    expect(secondSessionLimited.status).toBe(429);
    expect((await f.app.fetch(new Request(verification, { headers: browserHeaders }))).status).toBe(
      200,
    );
    expect(
      (
        await postDecision(
          {
            Origin: ORIGIN,
            Authorization: `Bearer ${f.apiKey.secret}`,
          },
          decision,
        )
      ).status,
    ).toBe(401);
    const approved = await f.app.fetch(
      new Request(started.body.verificationUrl, {
        method: "POST",
        headers: {
          ...browserHeaders,
          "Sec-Fetch-Site": "same-origin",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: decision,
      }),
    );
    expect(approved.status, await approved.text()).toBe(200);
    const collected = await jsonResponse(await poll());
    expect(collected).toMatchObject({
      status: 200,
      body: {
        status: "approved",
        session: { principal: `org:${f.organization.id}`, current: true },
        credential: { scheme: "Bearer" },
      },
    });
    const token = collected.body.credential.token;
    expect(
      (
        await jsonResponse(
          await f.request("/me", { headers: { Authorization: `Bearer ${token}` } }),
        )
      ).body,
    ).toMatchObject({
      principal: `org:${f.organization.id}`,
      sessionId: collected.body.session.id,
    });
    expect((await jsonResponse(await poll())).status).toBe(404);
    const revoked = await jsonResponse(
      await f.request(`/login/sessions/${collected.body.session.id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}`, "Idempotency-Key": crypto.randomUUID() },
      }),
    );
    expect(revoked).toMatchObject({ status: 200, body: { revoked: true } });
    expect((await f.request("/me", { headers: { Authorization: `Bearer ${token}` } })).status).toBe(
      401,
    );
    const another = (await jsonResponse(await f.request("/login", { method: "POST" }))).body;
    const anotherPage = await f.app.fetch(
      new Request(
        `${another.verificationUrl}?userCode=${another.userCode}&organizationId=${f.organization.id}`,
        {
          headers: browserHeaders,
        },
      ),
    );
    const csrf = /name="csrf" value="([^"]+)"/u.exec(await anotherPage.text())?.[1];
    expect(csrf).toBeString();
    const denial = JSON.stringify({
      decision: "deny",
      csrf,
      userCode: another.userCode,
      organizationId: f.organization.id,
    });
    const jsonHeaders = { "Content-Type": "application/json; charset=utf-8" };
    expect(
      (await postDecision({ ...jsonHeaders, "Sec-Fetch-Site": "same-origin" }, denial)).status,
    ).toBe(403);
    expect((await postDecision({ ...jsonHeaders, Origin: ORIGIN }, denial)).status).toBe(200);
    const denied = await jsonResponse(
      await f.request(`/login/${another.id}/poll`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ pollSecret: another.pollSecret }),
      }),
    );
    expect(denied).toMatchObject({ status: 200, body: { status: "denied" } });
  } finally {
    f.db.close();
  }
});

test("real org wallet funds and closes a metered Edge KV allowance", async () => {
  const f = await fixture();
  try {
    const before = await f.ledger.wallet(f.organization.id);
    expect(before.availableMicros).toBe(50_000_000);
    const catalog = await jsonResponse(await f.request("/offerings"));
    expect(catalog.status).toBe(200);
    const offering = catalog.body.items.find(
      (item: { form: string }) => item.form === EDGE_FORM_URLS.EdgeKVNamespace,
    );
    expect(offering).toBeDefined();
    const openKey = crypto.randomUUID();
    const openRequest = () =>
      f.request("/allowances", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": openKey },
        body: JSON.stringify({
          method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
          asset: "USD",
          maxAmount: "10",
          windowSeconds: null,
        }),
      });
    const opened = await jsonResponse(await openRequest());
    expect(opened.status, opened.text).toBe(200);
    expect(opened.body.status).toBe("active");
    expect((await jsonResponse(await openRequest())).body.id).toBe(opened.body.id);
    const escrowed = await f.ledger.wallet(f.organization.id);
    expect(escrowed.availableMicros).toBe(40_000_000);
    const created = await jsonResponse(
      await f.request("/resources", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({
          form: EDGE_FORM_URLS.EdgeKVNamespace,
          name: "wallet-kv",
          spec: {},
          settlement: {
            offering: { id: offering.id, revision: offering.revision },
            allowanceId: opened.body.id,
          },
        }),
      }),
    );
    expect(created.status, created.text).toBe(202);
    const operation = await f.app.tickTakoformV1();
    expect(operation).toMatchObject({ id: created.body.id, status: "succeeded" });
    const closeKey = crypto.randomUUID();
    const closeRequest = () =>
      f.request(`/allowances/${opened.body.id}/close`, {
        method: "POST",
        headers: { "Idempotency-Key": closeKey },
      });
    const closed = await jsonResponse(await closeRequest());
    expect([200, 202]).toContain(closed.status);
    expect(closed.body.status).toBe("closed");
    const after = await f.ledger.wallet(f.organization.id);
    expect(after.availableMicros).toBe(50_000_000);
    expect((await jsonResponse(await closeRequest())).body.id).toBe(opened.body.id);
    expect((await f.ledger.wallet(f.organization.id)).availableMicros).toBe(50_000_000);
  } finally {
    f.db.close();
  }
});

test("org wallet escrow rejects mixed free credit and releases the attempted hold", async () => {
  const f = await fixture(ORIGIN, 5_000_000);
  try {
    const opening = await jsonResponse(
      await f.request("/allowances", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({
          method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
          asset: "USD",
          maxAmount: "10",
          windowSeconds: null,
        }),
      }),
    );
    expect(opening.status, opening.text).toBe(402);
    const [hold] = await f.sql.query(
      "SELECT state FROM org_wallet_holds WHERE org_id = ? ORDER BY created_at DESC LIMIT 1",
      [f.organization.id],
    );
    expect(hold?.state).toBe("released");
    const balance = await f.ledger.wallet(f.organization.id);
    expect(balance.availableMicros).toBe(55_000_000);
    expect(balance.heldMicros).toBe(0);
  } finally {
    f.db.close();
  }
});

test("org wallet escrow rejects expiring purchased credit without minting durable credit", async () => {
  const f = await fixture(ORIGIN, 0, undefined, 5_000_000);
  try {
    const opening = await jsonResponse(
      await f.request("/allowances", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({
          method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
          asset: "USD",
          maxAmount: "10",
          windowSeconds: null,
        }),
      }),
    );
    expect(opening.status, opening.text).toBe(402);
    const [hold] = await f.sql.query(
      "SELECT state FROM org_wallet_holds WHERE org_id = ? ORDER BY created_at DESC LIMIT 1",
      [f.organization.id],
    );
    expect(hold?.state).toBe("released");
    const balance = await f.ledger.wallet(f.organization.id);
    expect(balance.availableMicros).toBe(55_000_000);
    expect(balance.heldMicros).toBe(0);
    const credits = await f.sql.query(
      "SELECT ref FROM wallet_credit_lots WHERE org_id = ? AND ref LIKE 'takoform-v1:escrow-credit:%'",
      [f.organization.id],
    );
    expect(credits).toEqual([]);
  } finally {
    f.db.close();
  }
});

test("the Host alarm credits late Stripe payment and finalizes close without client polling", async () => {
  let paid = false;
  const stripe: StripeCheckoutClient = {
    async createCheckoutSession() {
      return { id: "cs_v1_late", url: "https://checkout.stripe.test/v1-late" };
    },
    async getCheckoutSessionStatus() {
      return paid ? { status: "paid", amountCents: 1_000, currency: "USD" } : { status: "pending" };
    },
  };
  const f = await fixture(ORIGIN, 0, stripe);
  try {
    const opening = await jsonResponse(
      await f.request("/allowances", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({
          method: TAKOFORM_V1_PAYMENT_METHODS.stripeCheckout,
          asset: "USD",
          maxAmount: "10",
        }),
      }),
    );
    expect(opening).toMatchObject({ status: 202, body: { status: "pending" } });
    const id = opening.body.id;
    const close = await jsonResponse(
      await f.request(`/allowances/${id}/close`, {
        method: "POST",
        headers: { "Idempotency-Key": crypto.randomUUID() },
      }),
    );
    expect(close).toMatchObject({ status: 202, body: { status: "closing" } });
    expect((await f.ledger.wallet(f.organization.id)).availableMicros).toBe(50_000_000);

    paid = true;
    const host = f.app.takoformV1Host;
    if (!host) throw new Error("v1 Host was not composed");
    await host.alarm();
    await host.alarm();
    expect(await f.sql.query("SELECT state FROM tf_v1_allowances WHERE id=?", [id])).toEqual([
      { state: "closed" },
    ]);
    expect((await f.ledger.wallet(f.organization.id)).availableMicros).toBe(60_000_000);
  } finally {
    f.db.close();
  }
});

test("explicit Stripe checkout paid readback credits the organization wallet once", async () => {
  let paid = false;
  let created = 0;
  const stripe: StripeCheckoutClient = {
    async createCheckoutSession(input) {
      created++;
      expect(input.amountCents).toBe(1_000);
      expect(input.currency).toBe("usd");
      return { id: "cs_v1_integration", url: "https://checkout.stripe.test/v1-integration" };
    },
    async getCheckoutSessionStatus(sessionRef) {
      expect(sessionRef).toBe("cs_v1_integration");
      return paid
        ? { status: "paid" as const, amountCents: 1_000, currency: "USD" }
        : { status: "pending" as const };
    },
  };
  const f = await fixture(ORIGIN, 0, stripe);
  try {
    const before = await f.ledger.wallet(f.organization.id);
    expect(before.availableMicros).toBe(50_000_000);
    const openKey = crypto.randomUUID();
    const opening = () =>
      f.request("/allowances", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": openKey },
        body: JSON.stringify({
          method: TAKOFORM_V1_PAYMENT_METHODS.stripeCheckout,
          asset: "USD",
          maxAmount: "10",
          windowSeconds: null,
        }),
      });
    const pending = await jsonResponse(await opening());
    expect(pending.status, pending.text).toBe(202);
    expect(pending.body.status).toBe("pending");
    expect(created).toBe(1);
    expect((await f.ledger.wallet(f.organization.id)).availableMicros).toBe(50_000_000);
    paid = true;
    const active = await jsonResponse(await f.request(`/allowances/${pending.body.id}`));
    expect(active).toMatchObject({ status: 200, body: { status: "active", id: pending.body.id } });
    expect((await jsonResponse(await opening())).body.id).toBe(pending.body.id);
    expect(created).toBe(1);
    const closeKey = crypto.randomUUID();
    const close = () =>
      f.request(`/allowances/${pending.body.id}/close`, {
        method: "POST",
        headers: { "Idempotency-Key": closeKey },
      });
    const closed = await jsonResponse(await close());
    expect(closed).toMatchObject({ status: 200, body: { status: "closed" } });
    expect((await f.ledger.wallet(f.organization.id)).availableMicros).toBe(60_000_000);
    expect((await jsonResponse(await close())).body.id).toBe(pending.body.id);
    expect((await f.ledger.wallet(f.organization.id)).availableMicros).toBe(60_000_000);
  } finally {
    f.db.close();
  }
});

// buildApp also serves the HTTPS-only v2 Host. Give this disposable listener
// its own IP-SAN certificate and trust it only for the duration of the probes.
function loopbackTls() {
  const { privateKey: key } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const result = Bun.spawnSync(
    [
      "openssl",
      "req",
      "-new",
      "-x509",
      "-key",
      "/dev/stdin",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-days",
      "1",
    ],
    { stdin: Buffer.from(key) },
  );
  if (result.exitCode !== 0) throw new Error("Could not issue the local probe certificate");
  return { key, cert: result.stdout.toString() };
}

test("the mounted app passes independent Core and Settlement probes over a real listener", async () => {
  // @ts-expect-error The independent Takoform JavaScript probe does not publish declarations.
  const probe = await import("/root/dev/takos/takoform/conformance/v1/probe.mjs");
  let f: Awaited<ReturnType<typeof fixture>> | undefined;
  const background = new Set<Promise<unknown>>();
  const backgroundErrors: unknown[] = [];
  const track = (work: Promise<unknown>) => {
    background.add(work);
    void work.catch((error) => backgroundErrors.push(error)).finally(() => background.delete(work));
  };
  const tls = loopbackTls();
  const trusted = getCACertificates();
  let listener: ReturnType<typeof Bun.serve>;
  try {
    listener = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls,
      fetch: (request) =>
        f?.app.fetch(request, {
          waitUntil: track,
          wakeTakoformV1: () => {
            if (f) track(f.app.drainTakoformV1());
          },
        }) ?? new Response(null, { status: 503 }),
    });
  } catch (error) {
    throw new Error(`Bun.serve loopback bind failed: ${String(error)}`, { cause: error });
  }
  try {
    setDefaultCACertificates([...trusted, tls.cert]);
    const origin = `https://127.0.0.1:${listener.port}`;
    f = await fixture(origin);
    const options = {
      origin,
      token: f.apiKey.secret,
      secondaryToken: f.secondaryKey.secret,
      readOnlyToken: f.readOnlyKey.secret,
      disposable: true,
      allowLocalHttp: true,
      maxPollDelayMs: 25,
    };
    for (const [label, run, kind, createSpec, updateSpec] of [
      [
        "Core",
        probe.runCoreConformance,
        "AtLeastOnceQueue",
        { messageRetentionSeconds: 86400 },
        { messageRetentionSeconds: 172800 },
      ],
      ["Settlement", probe.runSettlementConformance, "EdgeKVNamespace", {}, {}],
    ] as const) {
      const report = (await run({
        ...options,
        fixtures: {
          form: EDGE_FORM_URLS[kind],
          createSpec,
          updateSpec,
          offering: { id: kind, revision: pricing.revision },
        },
      })) as ProbeResult;
      console.info(
        `mounted v1 ${label}: passed=${report.passed} failed=${report.failed} skipped=${report.skipped} cleanupFailures=${report.cleanupFailures.length}`,
      );
      expect(report.passed).toBeGreaterThan(0);
      expect(
        report.ok,
        JSON.stringify(report.results.filter((item) => item.status === "fail")),
      ).toBe(true);
      expect(report.cleanupFailures).toHaveLength(0);
    }
    await Promise.all(background);
    expect(backgroundErrors).toEqual([]);
  } finally {
    setDefaultCACertificates(trusted);
    await listener.stop(true);
    await Promise.allSettled(background);
    f?.db.close();
  }
}, 120_000);

test("createWorkerEntry boots a pure Takoform v1 Worker without v2 env vars and fails closed on partial v2", async () => {
  const db = migratedDatabase();
  try {
    db.exec("PRAGMA foreign_keys = ON");
    const sql = createSqliteSql(db);
    await sql.run(
      "INSERT INTO stripe_mode_realm (singleton, mode, pinned_at) VALUES (1, 'test', ?)",
      [new Date().toISOString()],
    );
    await applyTakoformV1Schema(sql);
    const changeCount = db.query<{ total: number; last: number }, []>(
      "SELECT total_changes() AS total, changes() AS last",
    );
    class LocalStmt {
      constructor(
        readonly source: string,
        readonly params: readonly SQLQueryBindings[] = [],
      ) {}
      bind(...values: readonly SQLQueryBindings[]) {
        return new LocalStmt(this.source, values);
      }
      execSync() {
        const before = changeCount.get()?.total;
        const rows = db
          .query<Record<string, unknown>, SQLQueryBindings[]>(this.source)
          .all(...this.params);
        const after = changeCount.get();
        return {
          success: true,
          results: rows,
          meta: { changes: after && after.total !== before ? after.last : 0 },
        };
      }
      async all() {
        return this.execSync();
      }
    }
    const STATE_DB: WorkerEnv["STATE_DB"] = {
      prepare: (source) => new LocalStmt(source) as never,
      batch: async (stmts) =>
        db.transaction(() => stmts.map((s) => (s as unknown as LocalStmt).execSync()))() as never,
    };
    const OBJECTS: WorkerEnv["OBJECTS"] = {
      put: async () => null,
      get: async () => null,
      head: async () => null,
      delete: async () => {},
      list: async () => ({ objects: [], truncated: false }),
    };
    const baseEnv: WorkerEnv = {
      STATE_DB,
      OBJECTS,
      WORKER_VERSION: { id: "00000000-0000-4000-8000-000000000099" },
      PUBLIC_ORIGIN: ORIGIN,
      TAKOSERVER_TAKOFORM_V1_CONFIG: JSON.stringify({
        enableSettlement: false,
        login: true,
        publicForms: true,
      }),
      TAKOSERVER_TAKOFORM_V1_CURSOR_KEY: KEY,
    };
    const entry = createWorkerEntry();
    const wellKnown = await entry.fetch(new Request(`${ORIGIN}/.well-known/takoform`), baseEnv);
    expect(wellKnown.status).toBe(200);
    const forms = await entry.fetch(new Request(`${ORIGIN}/takoform/v1/forms`), baseEnv);
    expect(forms.status).toBe(200);
    const signIn = await entry.fetch(new Request(`${ORIGIN}/account/signin`), baseEnv);
    expect(signIn.status).toBe(200);
    await entry.scheduled({}, baseEnv);

    // Partial v2 configuration alongside v1 must still fail closed.
    const partialV2Entry = createWorkerEntry();
    const rejected = await partialV2Entry.fetch(new Request(`${ORIGIN}/.well-known/takoform`), {
      ...baseEnv,
      TAKOSERVER_TAKOFORM_V2_CURSOR_KEY: KEY,
    });
    expect(rejected.status).toBe(503);
  } finally {
    db.close();
  }
});

test("Host Worker serves zero-JS /terms and /payment-methods/org-wallet/1.0.0, filters Offerings and landing Forms to active backends, and settles with derived billing config", async () => {
  const db = migratedDatabase();
  try {
    const sql = createSqliteSql(db);
    await applyTakoformV1Schema(sql);
    const clock = () => new Date("2026-12-06T12:00:00.000Z");
    const identity = {
      async verify({ assertion }: { assertion: string }) {
        return {
          providerSubject: assertion,
          email: `${assertion}@example.test`,
          displayName: assertion,
        };
      },
    };
    const accounts = createAccounts({ sql, identity, clock });
    const session = await accounts.signIn({ provider: "google", assertion: "owner-derived" });
    const actor = await accounts.authenticate(`Bearer ${session.sessionToken}`);
    if (!actor) throw new Error("missing test actor");
    const org = await accounts.createOrganization({ actor, name: "Derived Billing Org" });
    const ledger = createLedger(sql, clock);
    await ledger.fund({
      organizationId: org.id,
      fundingRef: "seed-derived-wallet",
      amountMicros: 20_000_000,
      kind: "purchased",
      consumptionClass: "purchased",
    });

    const serverless17Forms = listEdgeFormDefinitions().filter(
      (form) => form.form !== EDGE_FORM_URLS.Container,
    );
    expect(serverless17Forms).toHaveLength(17);

    const derivedBilling = buildTakoserverBillingConfigFromHostedPricing(
      COMMITTED_SHARED_HOSTED_PRICING,
    );
    expect(derivedBilling.revision).toBe(COMMITTED_SHARED_HOSTED_PRICING.revision);
    expect(derivedBilling.freeIncludedMinor).toBe(0);

    const app = buildApp({
      sql,
      objects: createMemoryObjectStore(),
      identity,
      settlement: {
        async verify() {
          throw new Error("unexpected settlement");
        },
      },
      publicOrigin: ORIGIN,
      billingConfig: derivedBilling,
      forms: [],
      hostForms: [],
      offerings: [],
      v1: parsedConfig(
        JSON.stringify({
          enableSettlement: true,
          termsUrl: `${ORIGIN}/terms`,
          publicForms: true,
          publicOfferings: true,
          usageDelayLimitSeconds: 0,
        }),
      ),
      v1Forms: serverless17Forms,
      v1SimulateMissingBackends: true,
      v1PricingConfig: COMMITTED_SHARED_HOSTED_PRICING,
      clock,
    });

    for (const path of [
      "/terms",
      "/terms/",
      "/payment-methods/org-wallet/1.0.0",
      "/payment-methods/org-wallet/1.0.0/",
    ]) {
      const getResponse = await app.fetch(new Request(`${ORIGIN}${path}`));
      expect(getResponse.status, `GET ${path}`).toBe(200);
      expect(getResponse.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(getResponse.headers.get("content-security-policy")).toContain("default-src 'none'");
      const html = await getResponse.text();
      expect(html).not.toContain("<script");
      if (path.startsWith("/terms")) {
        expect(html).toContain("Terms of Service");
        expect(html).toContain("credit_only");
        expect(html).toContain("86400");
      } else {
        expect(html).toContain("https://takoserver.com/payment-methods/org-wallet/1.0.0");
        expect(html).toContain("supportsStanding");
      }

      const headResponse = await app.fetch(new Request(`${ORIGIN}${path}`, { method: "HEAD" }));
      expect(headResponse.status, `HEAD ${path}`).toBe(200);
      expect(await headResponse.text()).toBe("");
    }

    // Host root renders only the 17 active Forms (never Container 1.0.0).
    const landingRes = await app.fetch(new Request(`${ORIGIN}/`));
    expect(landingRes.status).toBe(200);
    const landingBody = await landingRes.text();
    expect(landingBody).toContain("17 active Forms advertised at /takoform/v1/forms:");
    expect(landingBody).not.toContain("<code>Container 1.0.0</code>");

    // GET /takoform/v1/offerings only emits Offerings for the 17 active Forms.
    const offeringsRes = await app.fetch(new Request(`${ROOT}/offerings`));
    expect(offeringsRes.status).toBe(200);
    const offeringsJson = (await offeringsRes.json()) as {
      items: readonly { id: string; form: string; revision: string }[];
    };
    expect(offeringsJson.items).toHaveLength(17);
    expect(offeringsJson.items.some((item) => item.form === EDGE_FORM_URLS.Container)).toBe(false);
    expect(
      offeringsJson.items.every(
        (item) => item.revision === COMMITTED_SHARED_HOSTED_PRICING.revision,
      ),
    ).toBe(true);

    // Org-wallet allowance open & close succeeds cleanly with derived freeIncludedMinor=0 billing config.
    const authHeaders = {
      Authorization: `Bearer ${session.sessionToken}`,
      "Takoform-Organization": org.id,
      "Content-Type": "application/json",
    };
    const openRes = await app.fetch(
      new Request(`${ROOT}/allowances`, {
        method: "POST",
        headers: { ...authHeaders, "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({
          method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
          asset: "USD",
          maxAmount: "5",
          windowSeconds: null,
        }),
      }),
    );
    expect(openRes.status).toBe(200);
    const opened = (await openRes.json()) as { id: string; status: string };
    expect(opened.status).toBe("active");

    const closeRes = await app.fetch(
      new Request(`${ROOT}/allowances/${opened.id}/close`, {
        method: "POST",
        headers: { ...authHeaders, "Idempotency-Key": crypto.randomUUID() },
      }),
    );
    expect([200, 202]).toContain(closeRes.status);
  } finally {
    db.close();
  }
});
