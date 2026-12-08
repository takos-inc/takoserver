import { describe, expect, test } from "bun:test";
import pricing from "../../config/shared-hosted-pricing.json";
import { buildApp } from "../../src/app.ts";
import { createAccounts, type IdentityProvider } from "../../src/auth.ts";
import {
  type BillingConfig,
  BillingConfigError,
  parseBillingConfig,
} from "../../src/billing-config.ts";
import { createLedger } from "../../src/ledger.ts";
import { createMemoryObjectStore } from "../../src/objects-mem.ts";
import { createOrgBilling } from "../../src/org-billing.ts";
import { createSqliteSql } from "../../src/sql-sqlite.ts";
import { parseTakoformV1ApplicationConfig } from "../../src/takoform-v1/config.ts";
import { EDGE_FORM_URLS, EDGE_METER_URLS } from "../../src/takoform-v1/edge-catalog.ts";
import { TAKOFORM_V1_PAYMENT_METHODS } from "../../src/takoform-v1/payment-rails.ts";
import { applyTakoformV1Schema } from "../../src/takoform-v1/schema.ts";
import { migratedDatabase } from "../helpers/migrated-database.ts";
import { TEST_TAKOFORM_V2_CONFIG } from "../helpers/takoform-v2-config.ts";

const ORIGIN = "https://api.takoserver.test";
const HOST = new URL(ORIGIN).host;
const ROOT = `${ORIGIN}/takoform/v1`;
const KEY = Buffer.alloc(32, 0x51).toString("base64url");

function makeBillingConfig(overrides: Record<string, unknown> = {}): BillingConfig {
  const parsed = parseBillingConfig(
    JSON.stringify({
      schemaVersion: 1,
      revision: pricing.revision,
      effectiveAt: "2026-10-01T00:00:00.000Z",
      currency: "USD",
      holdTtlSeconds: 86_400,
      freeIncludedMinor: 500, // $5.00 USD / month
      purchaseCreditExpiry: { kind: "none" },
      plans: {},
      meters: {},
      ...overrides,
    }),
  );
  if (!parsed) throw new Error("expected billing config");
  return parsed;
}

function v1Config() {
  const parsed = parseTakoformV1ApplicationConfig(
    JSON.stringify({
      enableSettlement: true,
      termsUrl: `${ORIGIN}/terms`,
      publicForms: true,
      publicOfferings: true,
      usageDelayLimitSeconds: 0,
    }),
    { TAKOSERVER_TAKOFORM_V1_CURSOR_KEY: KEY },
  );
  if (!parsed) throw new Error("expected v1 config");
  return parsed;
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

async function createHostFixture(
  options: { readonly billingConfig?: BillingConfig; readonly initialTime?: string } = {},
) {
  const db = migratedDatabase();
  const sql = createSqliteSql(db);
  await applyTakoformV1Schema(sql);
  let currentTime = options.initialTime ?? "2026-10-15T12:00:00.000Z";
  const clock = () => new Date(currentTime);
  const identity = {
    async verify({ assertion }: { readonly assertion: string }) {
      return {
        providerSubject: assertion,
        email: `${assertion}@example.test`,
        displayName: `User ${assertion}`,
      };
    },
  };
  const accounts = createAccounts({ sql, identity, clock });
  const ledger = createLedger(sql, clock);
  const billingConfig =
    options.billingConfig ??
    makeBillingConfig({
      freeIncludedMinor: 500,
      freeCreditEligibility: "personal-org-only",
    });

  const app = buildApp({
    sql,
    clock,
    objects: createMemoryObjectStore(),
    identity,
    settlement: {
      async verify() {
        throw new Error("external checkout disabled in test");
      },
    },
    billingConfig,
    publicOrigin: ORIGIN,
    consoleOrigin: ORIGIN,
    forms: [],
    hostForms: [],
    offerings: [],
    v2: TEST_TAKOFORM_V2_CONFIG,
    v1: v1Config(),
    v1PricingConfig: pricing,
    v1SimulateMissingBackends: true,
  });

  async function signInUser(provider: IdentityProvider, subject: string) {
    const signedIn = await accounts.signIn({ provider, assertion: subject });
    const actor = await accounts.authenticate(`Bearer ${signedIn.sessionToken}`);
    if (!actor) throw new Error("failed to authenticate session");
    return { ...signedIn, actor };
  }

  async function issueOrgKey(
    actor: Awaited<ReturnType<typeof signInUser>>["actor"],
    orgId: string,
  ) {
    const issued = await accounts.createApiKey({
      actor,
      organizationId: orgId,
      name: `key-${orgId}`,
      scopes: [
        "resources:read",
        "resources:write",
        "wallet:read",
        "wallet:write",
        "payments:write",
        "usage:read",
      ],
      expiresInSeconds: 120 * 24 * 3_600,
    });
    return issued.secret;
  }

  function v1Request(token: string, path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    if (!headers.has("Authorization")) headers.set("Authorization", `Bearer ${token}`);
    return app.fetch(new Request(`${ROOT}${path}`, { ...init, headers }));
  }

  async function createMeteredKv(token: string, allowanceId: string, name = "free-tier-kv") {
    const created = await readJson(
      await v1Request(token, "/resources", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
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
    const op = await app.tickTakoformV1();
    expect(op).toMatchObject({ id: created.body.id, status: "succeeded" });
    return String(created.body.resourceUid);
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
    signInUser,
    issueOrgKey,
    v1Request,
    createMeteredKv,
  };
}

describe("1-wallet free tier + anti-laundering lot-preserving org-wallet rail", () => {
  test("parseBillingConfig validates freeCreditEligibility and freeCreditProviders while preserving omitted compatibility", () => {
    const omitted = makeBillingConfig();
    expect("freeCreditEligibility" in omitted).toBe(false);
    expect("freeCreditProviders" in omitted).toBe(false);

    const personalOnly = makeBillingConfig({
      freeCreditEligibility: "personal-org-only",
      freeCreditProviders: ["takos-id"],
    });
    expect(personalOnly.freeCreditEligibility).toBe("personal-org-only");
    expect(personalOnly.freeCreditProviders).toEqual(["takos-id"]);

    const allExplicit = makeBillingConfig({ freeCreditEligibility: "all" });
    expect(allExplicit.freeCreditEligibility).toBe("all");

    expect(() => makeBillingConfig({ freeCreditEligibility: "invalid" })).toThrow(
      BillingConfigError,
    );
    expect(() => makeBillingConfig({ freeCreditProviders: [] })).toThrow(BillingConfigError);
    expect(() => makeBillingConfig({ freeCreditProviders: ["unknown-idp"] })).toThrow(
      BillingConfigError,
    );
    expect(() => makeBillingConfig({ freeCreditProviders: ["takos-id", "takos-id"] })).toThrow(
      BillingConfigError,
    );
  });

  test("freeCreditEligibility='personal-org-only' grants monthly free credit ONLY to the user's personal organization (2nd org gets $0)", async () => {
    const f = await createHostFixture();
    try {
      const user = await f.signInUser("google", "alice-personal");
      const personal = await f.accounts.createPersonalOrganization({ actor: user.actor });
      expect(personal.created).toBe(true);
      const secondOrg = await f.accounts.createOrganization({
        actor: user.actor,
        name: "Alice Team Org 2",
      });
      const thirdOrg = await f.accounts.createOrganization({
        actor: user.actor,
        name: "Alice Team Org 3",
      });

      const billing = createOrgBilling({
        sql: f.sql,
        clock: f.clock,
        ledger: f.ledger,
        config: makeBillingConfig({
          freeIncludedMinor: 500,
          freeCreditEligibility: "personal-org-only",
        }),
      });

      // Personal org receives the $5.00 monthly free grant
      const personalWallet = await billing.wallet(personal.organization.id);
      expect(personalWallet.availableMicros).toBe(5_000_000);
      const personalLots = await billing.lots(personal.organization.id);
      expect(personalLots.lots).toHaveLength(1);
      expect(personalLots.lots[0]).toMatchObject({
        kind: "plan-included",
        consumptionClass: "free",
        amountMicros: 5_000_000,
        availableMicros: 5_000_000,
        expiresAt: "2026-11-01T00:00:00.000Z",
      });
      const personalSummary = await billing.usageSummary(personal.organization.id);
      expect(personalSummary).toMatchObject({
        effectiveIncludedMicros: 5_000_000,
        availableMicros: 5_000_000,
      });

      // 2nd and 3rd orgs owned by the exact same user get $0 free credit (zero Sybil farming)
      for (const extraOrg of [secondOrg, thirdOrg]) {
        const wallet = await billing.wallet(extraOrg.id);
        expect(wallet.availableMicros).toBe(0);
        expect(wallet.settledMicros).toBe(0);
        expect((await billing.lots(extraOrg.id)).lots).toEqual([]);
        const summary = await billing.usageSummary(extraOrg.id);
        expect(summary).toMatchObject({
          effectiveIncludedMicros: 0,
          availableMicros: 0,
          limitReached: true,
        });
      }

      // Next month: personal org gets fresh $5, 2nd org STILL gets $0
      f.setTime("2026-11-02T00:00:00.000Z");
      expect((await billing.wallet(personal.organization.id)).availableMicros).toBe(5_000_000);
      expect((await billing.wallet(secondOrg.id)).availableMicros).toBe(0);
    } finally {
      f.db.close();
    }
  });

  test("freeCreditProviders restricts personal-org grants strictly to allowlisted providers (including takos-id)", async () => {
    const f = await createHostFixture();
    try {
      const googleUser = await f.signInUser("google", "bob-google");
      const googlePersonal = await f.accounts.createPersonalOrganization({
        actor: googleUser.actor,
      });
      const githubUser = await f.signInUser("github", "carol-github");
      const githubPersonal = await f.accounts.createPersonalOrganization({
        actor: githubUser.actor,
      });

      // Case 1: allowlist ["google"] accepts google personal org and rejects github personal org
      const googleOnlyBilling = createOrgBilling({
        sql: f.sql,
        clock: f.clock,
        ledger: f.ledger,
        config: makeBillingConfig({
          revision: "provider-google-r1",
          freeIncludedMinor: 500,
          freeCreditEligibility: "personal-org-only",
          freeCreditProviders: ["google"],
        }),
      });
      expect((await googleOnlyBilling.wallet(googlePersonal.organization.id)).availableMicros).toBe(
        5_000_000,
      );
      expect((await googleOnlyBilling.wallet(githubPersonal.organization.id)).availableMicros).toBe(
        0,
      );

      // Case 2: allowlist ["takos-id"] rejects google/github personal orgs and accepts verified takos-id personal org
      const db2 = migratedDatabase();
      try {
        const sql2 = createSqliteSql(db2);
        const clock2 = () => new Date("2026-10-15T12:00:00.000Z");
        const accounts2 = createAccounts({
          sql: sql2,
          clock: clock2,
          identity: {
            async verify({ provider, assertion }) {
              return {
                providerSubject: assertion,
                email: `${assertion}@example.test`,
                displayName: assertion,
                ...(provider === "takos-id"
                  ? {
                      organizations: [
                        {
                          id: "org_takos_personal",
                          name: "Takos ID Personal",
                          role: "owner" as const,
                        },
                      ],
                    }
                  : {}),
              };
            },
          },
        });
        const ledger2 = createLedger(sql2, clock2);
        const gUser = await accounts2.signIn({ provider: "google", assertion: "g-only" });
        const gActor = await accounts2.authenticate(`Bearer ${gUser.sessionToken}`);
        if (!gActor) throw new Error("missing gActor");
        const gPersonal = await accounts2.createPersonalOrganization({ actor: gActor });

        const takosUser = await accounts2.signIn({
          provider: "takos-id",
          assertion: "takos-human",
        });
        const takosOrgId = "org_takos_personal";

        // Simulate a database with a verified takos-id personal_organizations projection
        db2.exec("DROP TRIGGER personal_organizations_owner_insert");
        await sql2.run(
          "INSERT INTO personal_organizations (principal_id, org_id, created_at) VALUES (?, ?, ?)",
          [takosUser.principal.id, takosOrgId, clock2().toISOString()],
        );

        const takosIdOnlyBilling = createOrgBilling({
          sql: sql2,
          clock: clock2,
          ledger: ledger2,
          config: makeBillingConfig({
            revision: "provider-takos-id-r1",
            freeIncludedMinor: 500,
            freeCreditEligibility: "personal-org-only",
            freeCreditProviders: ["takos-id"],
          }),
        });

        // Google personal org is rejected ($0), verified takos-id personal org receives $5.00
        expect((await takosIdOnlyBilling.wallet(gPersonal.organization.id)).availableMicros).toBe(
          0,
        );
        expect((await takosIdOnlyBilling.wallet(takosOrgId)).availableMicros).toBe(5_000_000);
      } finally {
        db2.close();
      }
    } finally {
      f.db.close();
    }
  });

  test("standing org-wallet Allowance opens directly from monthly free credit (0 payments) and returns unused free credit with exact original expiresAt", async () => {
    const f = await createHostFixture({ initialTime: "2026-10-15T12:00:00.000Z" });
    try {
      const user = await f.signInUser("google", "free-standing-user");
      const personal = await f.accounts.createPersonalOrganization({ actor: user.actor });
      const orgId = personal.organization.id;
      const token = await f.issueOrgKey(user.actor, orgId);

      // Open $5 standing Allowance purely from monthly free credit (ZERO purchased balance / ZERO checkout)
      const openRes = await readJson(
        await f.v1Request(token, "/allowances", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify({
            method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
            asset: "USD",
            maxAmount: "5",
            windowSeconds: null,
          }),
        }),
      );
      expect(openRes.status, openRes.text).toBe(200);
      expect(openRes.body.status).toBe("active");
      expect((await f.ledger.wallet(orgId)).availableMicros).toBe(0);

      // Create resource and incur $1.50 metered spend (1,000,000 kv-reads @ $1.50/1M)
      const resourceUid = await f.createMeteredKv(token, openRes.body.id, "free-only-kv");
      const settlement = f.app.takoformV1Host?.settlement;
      if (!settlement) throw new Error("missing settlement engine");
      await settlement.recordMeteredUsage({
        principal: { principal: `org:${orgId}`, label: personal.organization.name },
        resourceUid,
        meter: EDGE_METER_URLS["kv-reads"],
        quantity: "1000000",
        periodStart: f.clock().toISOString(),
        periodEnd: f.clock().toISOString(),
        dedupeKey: "free-only-usage-1",
      });

      // Close Allowance before month end -> $3.50 returned strictly as plan-included/free with original Nov 1 expiry
      f.setTime("2026-10-20T00:00:00.000Z");
      const closeKey = crypto.randomUUID();
      const closeRes = await readJson(
        await f.v1Request(token, `/allowances/${openRes.body.id}/close`, {
          method: "POST",
          headers: { "Idempotency-Key": closeKey },
        }),
      );
      expect(closeRes.status, closeRes.text).toBe(200);
      expect(closeRes.body.status).toBe("closed");
      expect(closeRes.body.settlement).toMatchObject({
        finalAmount: "1.5",
        billedAmount: "1.5",
        refundedAmount: "3.5",
      });

      // Replay close is 100% idempotent
      const closeReplay = await readJson(
        await f.v1Request(token, `/allowances/${openRes.body.id}/close`, {
          method: "POST",
          headers: { "Idempotency-Key": closeKey },
        }),
      );
      expect(closeReplay.status).toBe(200);
      expect((await f.ledger.wallet(orgId)).availableMicros).toBe(3_500_000);

      // Inspect returned credit lot: MUST be plan-included / free with EXACT original expiresAt (NEVER purchased!)
      const refundedLots = await f.sql.query(
        `SELECT ref, kind, consumption_class, amount_micros, expires_at
         FROM wallet_credit_lots
         WHERE org_id = ? AND ref LIKE 'takoform-v1:escrow-credit:%'`,
        [orgId],
      );
      expect(refundedLots).toHaveLength(1);
      expect(refundedLots[0]).toMatchObject({
        kind: "plan-included",
        consumption_class: "free",
        amount_micros: 3_500_000,
        expires_at: "2026-11-01T00:00:00.000Z",
      });

      // Verify zero purchased lots were minted
      const purchasedLots = await f.sql.query(
        "SELECT * FROM wallet_credit_lots WHERE org_id = ? AND consumption_class = 'purchased'",
        [orgId],
      );
      expect(purchasedLots).toEqual([]);

      // Advance past Nov 1 -> the returned $3.50 Oct free lot expires to $0 (cannot carry across months!)
      f.setTime("2026-11-01T00:00:00.000Z");
      expect((await f.ledger.wallet(orgId)).availableMicros).toBe(0);
    } finally {
      f.db.close();
    }
  });

  test("anti-laundering: closing an Allowance AFTER free expiresAt drops expired free credit (0 credited) while returning unused purchased credit cleanly", async () => {
    const f = await createHostFixture({ initialTime: "2026-10-15T12:00:00.000Z" });
    try {
      const user = await f.signInUser("google", "anti-launder-expiry-user");
      const personal = await f.accounts.createPersonalOrganization({ actor: user.actor });
      const orgId = personal.organization.id;
      const token = await f.issueOrgKey(user.actor, orgId);

      // Case A: Free-only ($5) opened in Oct, closed in Nov (past Nov 1 expiry) -> $0 credited, NEVER resurrected!
      const openFree = await readJson(
        await f.v1Request(token, "/allowances", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify({
            method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
            asset: "USD",
            maxAmount: "5",
            windowSeconds: null,
          }),
        }),
      );
      expect(openFree.status, openFree.text).toBe(200);

      // Advance past Oct free lot expiry (Nov 1) before closing
      f.setTime("2026-11-05T00:00:00.000Z");
      const closeFree = await readJson(
        await f.v1Request(token, `/allowances/${openFree.body.id}/close`, {
          method: "POST",
          headers: { "Idempotency-Key": crypto.randomUUID() },
        }),
      );
      expect(closeFree.status, closeFree.text).toBe(200);
      expect(closeFree.body.status).toBe("closed");
      expect(closeFree.body.settlement).toMatchObject({
        finalAmount: "0",
        refundedAmount: "0",
      });
      // ZERO escrow-credit lots minted for the expired free slice
      const freeRefundLots = await f.sql.query(
        `SELECT * FROM wallet_credit_lots WHERE org_id = ? AND ref LIKE 'takoform-v1:escrow-credit:%'`,
        [orgId],
      );
      expect(freeRefundLots).toEqual([]);
      expect((await f.ledger.wallet(orgId)).availableMicros).toBe(0);

      // Case B: Mixed Nov free ($5, expires Dec 1) + purchased ($10, durable), opened in Nov, closed in Dec ->
      // expired Nov free ($5) is DROPPED while durable purchased ($10) IS returned cleanly!
      await f.ledger.fund({
        organizationId: orgId,
        fundingRef: "test:purchased:10",
        amountMicros: 10_000_000,
        kind: "purchased",
        consumptionClass: "purchased",
      });
      const openMixed = await readJson(
        await f.v1Request(token, "/allowances", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify({
            method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
            asset: "USD",
            maxAmount: "15",
            windowSeconds: null,
          }),
        }),
      );
      expect(openMixed.status, openMixed.text).toBe(200);
      expect((await f.ledger.wallet(orgId)).availableMicros).toBe(0);

      // Advance past Dec 1 (Nov free expires, purchased never expires)
      f.setTime("2026-12-05T00:00:00.000Z");
      const closeMixed = await readJson(
        await f.v1Request(token, `/allowances/${openMixed.body.id}/close`, {
          method: "POST",
          headers: { "Idempotency-Key": crypto.randomUUID() },
        }),
      );
      expect(closeMixed.status, closeMixed.text).toBe(200);
      expect(closeMixed.body.status).toBe("closed");
      expect(closeMixed.body.settlement).toMatchObject({
        finalAmount: "0",
        refundedAmount: "10",
      });

      // Only the $10 purchased slice was credited back; expired Nov free was dropped!
      expect((await f.ledger.wallet(orgId)).availableMicros).toBe(10_000_000);
      const mixedRefundLots = await f.sql.query(
        `SELECT kind, consumption_class, amount_micros, expires_at
         FROM wallet_credit_lots
         WHERE org_id = ? AND ref LIKE 'takoform-v1:escrow-credit:%'`,
        [orgId],
      );
      expect(mixedRefundLots).toEqual([
        {
          kind: "purchased",
          consumption_class: "purchased",
          amount_micros: 10_000_000,
          expires_at: null,
        },
      ]);
    } finally {
      f.db.close();
    }
  });

  test("mixed free ($5) + purchased ($10) escrow spends $3 from free first, returning $2 free (original expiresAt) + $10 purchased (durable)", async () => {
    const f = await createHostFixture({ initialTime: "2026-10-15T12:00:00.000Z" });
    try {
      const user = await f.signInUser("google", "mixed-spend-user");
      const personal = await f.accounts.createPersonalOrganization({ actor: user.actor });
      const orgId = personal.organization.id;
      const token = await f.issueOrgKey(user.actor, orgId);

      // Top up $10 durable purchased credit alongside $5 Oct monthly free credit
      await f.ledger.fund({
        organizationId: orgId,
        fundingRef: "test:mixed:purchased:10",
        amountMicros: 10_000_000,
        kind: "purchased",
        consumptionClass: "purchased",
      });

      const openRes = await readJson(
        await f.v1Request(token, "/allowances", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify({
            method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
            asset: "USD",
            maxAmount: "15",
            windowSeconds: null,
          }),
        }),
      );
      expect(openRes.status, openRes.text).toBe(200);
      expect((await f.ledger.wallet(orgId)).availableMicros).toBe(0);

      // Record exact $3.00 spend (2,000,000 kv-reads @ $1.50/1M)
      const resourceUid = await f.createMeteredKv(token, openRes.body.id, "mixed-kv");
      const settlement = f.app.takoformV1Host?.settlement;
      if (!settlement) throw new Error("missing settlement engine");
      await settlement.recordMeteredUsage({
        principal: { principal: `org:${orgId}`, label: personal.organization.name },
        resourceUid,
        meter: EDGE_METER_URLS["kv-reads"],
        quantity: "2000000",
        periodStart: f.clock().toISOString(),
        periodEnd: f.clock().toISOString(),
        dedupeKey: "mixed-spend-3-dollars",
      });

      // Close on Oct 20 (before Nov 1 expiry)
      f.setTime("2026-10-20T12:00:00.000Z");
      const closeRes = await readJson(
        await f.v1Request(token, `/allowances/${openRes.body.id}/close`, {
          method: "POST",
          headers: { "Idempotency-Key": crypto.randomUUID() },
        }),
      );
      expect(closeRes.status, closeRes.text).toBe(200);
      expect(closeRes.body.settlement).toMatchObject({
        finalAmount: "3",
        billedAmount: "3",
        refundedAmount: "12",
      });

      // Total available is $12 ($2 free expiring Nov 1 + $10 durable purchased)
      expect((await f.ledger.wallet(orgId)).availableMicros).toBe(12_000_000);
      const refundLots = await f.sql.query(
        `SELECT kind, consumption_class, amount_micros, expires_at
         FROM wallet_credit_lots
         WHERE org_id = ? AND ref LIKE 'takoform-v1:escrow-credit:%'
         ORDER BY CASE consumption_class WHEN 'free' THEN 0 WHEN 'subscription' THEN 1 ELSE 2 END`,
        [orgId],
      );
      expect(refundLots).toEqual([
        {
          kind: "plan-included",
          consumption_class: "free",
          amount_micros: 2_000_000,
          expires_at: "2026-11-01T00:00:00.000Z",
        },
        {
          kind: "purchased",
          consumption_class: "purchased",
          amount_micros: 10_000_000,
          expires_at: null,
        },
      ]);

      // Advance past Nov 1 -> $2 free expires, $10 purchased stays durable!
      f.setTime("2026-11-01T00:00:00.000Z");
      expect((await f.ledger.wallet(orgId)).availableMicros).toBe(10_000_000);
    } finally {
      f.db.close();
    }
  });

  test("three-tier spend priority (free -> subscription -> purchased) and earliest-expiry-first across top-ups", async () => {
    const f = await createHostFixture({ initialTime: "2026-10-15T12:00:00.000Z" });
    try {
      const user = await f.signInUser("google", "three-tier-user");
      const personal = await f.accounts.createPersonalOrganization({ actor: user.actor });
      const orgId = personal.organization.id;
      const token = await f.issueOrgKey(user.actor, orgId);

      // Seed $10 subscription credit (expires Nov 15) + $10 purchased credit (non-expiring)
      // alongside $5 Oct free credit (expires Nov 1)
      await f.ledger.fund({
        organizationId: orgId,
        fundingRef: "test:sub:10",
        amountMicros: 10_000_000,
        kind: "plan-included",
        consumptionClass: "subscription",
        expiresAt: "2026-11-15T00:00:00.000Z",
      });
      await f.ledger.fund({
        organizationId: orgId,
        fundingRef: "test:purchased:10",
        amountMicros: 10_000_000,
        kind: "purchased",
        consumptionClass: "purchased",
      });

      // Open $25 allowance consuming $5 free + $10 subscription + $10 purchased
      const openRes = await readJson(
        await f.v1Request(token, "/allowances", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify({
            method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
            asset: "USD",
            maxAmount: "25",
            windowSeconds: null,
          }),
        }),
      );
      expect(openRes.status, openRes.text).toBe(200);

      // Advance to Nov 2 and top up with $5 Nov free credit (expires Dec 1)
      f.setTime("2026-11-02T00:00:00.000Z");
      const fundRes = await readJson(
        await f.v1Request(token, `/allowances/${openRes.body.id}/fund`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify({ addAmount: "5" }),
        }),
      );
      expect(fundRes.status, fundRes.text).toBe(200);

      // Record $12.00 spend (8,000,000 kv-reads @ $1.50/1M):
      // Spend order:
      // 1) Oct free $5 (expires Nov 1) -> $5 spent, $0 unused
      // 2) Nov free $5 (expires Dec 1) -> $5 spent, $0 unused
      // 3) Subscription $10 (expires Nov 15) -> $2 spent, $8 unused
      // 4) Purchased $10 (null) -> $0 spent, $10 unused
      const resourceUid = await f.createMeteredKv(token, openRes.body.id, "three-tier-kv");
      const settlement = f.app.takoformV1Host?.settlement;
      if (!settlement) throw new Error("missing settlement engine");
      await settlement.recordMeteredUsage({
        principal: { principal: `org:${orgId}`, label: personal.organization.name },
        resourceUid,
        meter: EDGE_METER_URLS["kv-reads"],
        quantity: "8000000",
        periodStart: f.clock().toISOString(),
        periodEnd: f.clock().toISOString(),
        dedupeKey: "three-tier-spend-12",
      });

      // Close on Nov 5 (before Nov 15 subscription expiry)
      f.setTime("2026-11-05T00:00:00.000Z");
      const closeRes = await readJson(
        await f.v1Request(token, `/allowances/${openRes.body.id}/close`, {
          method: "POST",
          headers: { "Idempotency-Key": crypto.randomUUID() },
        }),
      );
      expect(closeRes.status, closeRes.text).toBe(200);
      expect(closeRes.body.settlement).toMatchObject({
        finalAmount: "12",
        refundedAmount: "18",
      });

      const refundLots = await f.sql.query(
        `SELECT kind, consumption_class, amount_micros, expires_at
         FROM wallet_credit_lots
         WHERE org_id = ? AND ref LIKE 'takoform-v1:escrow-credit:%'
         ORDER BY CASE consumption_class WHEN 'free' THEN 0 WHEN 'subscription' THEN 1 ELSE 2 END`,
        [orgId],
      );
      expect(refundLots).toEqual([
        {
          kind: "plan-included",
          consumption_class: "subscription",
          amount_micros: 8_000_000,
          expires_at: "2026-11-15T00:00:00.000Z",
        },
        {
          kind: "purchased",
          consumption_class: "purchased",
          amount_micros: 10_000_000,
          expires_at: null,
        },
      ]);
      expect((await f.ledger.wallet(orgId)).availableMicros).toBe(18_000_000);

      // Advance past Nov 15 -> $8 subscription expires, $10 purchased remains!
      f.setTime("2026-11-16T00:00:00.000Z");
      expect((await f.ledger.wallet(orgId)).availableMicros).toBe(10_000_000);
    } finally {
      f.db.close();
    }
  });

  test("expiring purchased credit remains rejected even when plan-included free credit is active", async () => {
    const f = await createHostFixture({ initialTime: "2026-10-15T12:00:00.000Z" });
    try {
      const user = await f.signInUser("google", "expiring-purchased-guard");
      const personal = await f.accounts.createPersonalOrganization({ actor: user.actor });
      const orgId = personal.organization.id;
      const token = await f.issueOrgKey(user.actor, orgId);

      // Add expiring purchased credit alongside the $5 monthly free lot
      await f.ledger.fund({
        organizationId: orgId,
        fundingRef: "test:expiring-purchased:10",
        amountMicros: 10_000_000,
        kind: "purchased",
        consumptionClass: "purchased",
        expiresAt: "2026-11-20T00:00:00.000Z",
      });

      // Opening $10 consumes $5 free + $5 expiring purchased -> MUST be rejected (402) and released!
      const opening = await readJson(
        await f.v1Request(token, "/allowances", {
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
        [orgId],
      );
      expect(hold?.state).toBe("released");
      const credits = await f.sql.query(
        "SELECT ref FROM wallet_credit_lots WHERE org_id = ? AND ref LIKE 'takoform-v1:escrow-credit:%'",
        [orgId],
      );
      expect(credits).toEqual([]);
      expect((await f.ledger.wallet(orgId)).availableMicros).toBe(15_000_000);
    } finally {
      f.db.close();
    }
  });

  test("GET /takoform/v1/offerings is 100% identical across anonymous, personal-org (free-eligible), non-personal-org, and zero-free configs", async () => {
    const fFree = await createHostFixture({
      billingConfig: makeBillingConfig({
        freeIncludedMinor: 500,
        freeCreditEligibility: "personal-org-only",
      }),
    });
    const fZero = await createHostFixture({
      billingConfig: makeBillingConfig({
        freeIncludedMinor: 0,
      }),
    });
    try {
      const user = await fFree.signInUser("google", "offerings-parity-user");
      const personal = await fFree.accounts.createPersonalOrganization({ actor: user.actor });
      const secondOrg = await fFree.accounts.createOrganization({
        actor: user.actor,
        name: "Non-Personal Offerings Org",
      });
      const personalKey = await fFree.issueOrgKey(user.actor, personal.organization.id);
      const secondKey = await fFree.issueOrgKey(user.actor, secondOrg.id);

      const anonFree = await readJson(await fFree.app.fetch(new Request(`${ROOT}/offerings`)));
      const authedPersonal = await readJson(await fFree.v1Request(personalKey, "/offerings"));
      const authedSecond = await readJson(await fFree.v1Request(secondKey, "/offerings"));
      const anonZero = await readJson(await fZero.app.fetch(new Request(`${ROOT}/offerings`)));

      expect(anonFree.status).toBe(200);
      expect(authedPersonal.status).toBe(200);
      expect(authedSecond.status).toBe(200);
      expect(anonZero.status).toBe(200);

      expect(authedPersonal.text).toBe(anonFree.text);
      expect(authedSecond.text).toBe(anonFree.text);
      expect(anonZero.text).toBe(anonFree.text);
    } finally {
      fFree.db.close();
      fZero.db.close();
    }
  });

  test("Account SSR Overview and Billing tab display Monthly Free, Subscription, and Purchased credit breakdown under strict zero-JS CSP", async () => {
    const f = await createHostFixture({ initialTime: "2026-10-15T12:00:00.000Z" });
    try {
      const user = await f.signInUser("google", "ssr-credit-user");
      const personal = await f.accounts.createPersonalOrganization({ actor: user.actor });
      const orgId = personal.organization.id;

      await f.ledger.fund({
        organizationId: orgId,
        fundingRef: "ssr:sub:10",
        amountMicros: 10_000_000,
        kind: "plan-included",
        consumptionClass: "subscription",
        expiresAt: "2026-11-15T00:00:00.000Z",
      });
      await f.ledger.fund({
        organizationId: orgId,
        fundingRef: "ssr:purchased:25",
        amountMicros: 25_000_000,
        kind: "purchased",
        consumptionClass: "purchased",
      });

      const cookie = `__Host-takoserver_session=${user.sessionToken}`;
      for (const path of [
        `/account?org=${encodeURIComponent(orgId)}`,
        `/account?org=${encodeURIComponent(orgId)}&tab=billing`,
      ]) {
        const res = await f.app.fetch(
          new Request(`${ORIGIN}${path}`, { headers: { host: HOST, cookie } }),
        );
        expect(res.status).toBe(200);
        expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
        const html = await res.text();
        expect(html).not.toContain("<script");
        expect(html).not.toContain("<style");
        expect(html).not.toMatch(/\sstyle=/iu);
        expect(html).toContain("Available balance: <strong>$40.00 USD</strong>");
        expect(html).toContain("Monthly Free");
        expect(html).toContain("$5.00 USD");
        expect(html).toContain("2026-11-01T00:00:00.000Z");
        expect(html).toContain("Subscription");
        expect(html).toContain("$10.00 USD");
        expect(html).toContain("2026-11-15T00:00:00.000Z");
        expect(html).toContain("Purchased");
        expect(html).toContain("$25.00 USD");
      }
    } finally {
      f.db.close();
    }
  });
});
