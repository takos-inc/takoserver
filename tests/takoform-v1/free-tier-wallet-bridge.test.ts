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
import { createOrgBilling, type HoldReceipt } from "../../src/org-billing.ts";
import {
  createOrgLimitPolicy,
  type OrgUsageWarning,
  type OrgUsageWarningTransport,
} from "../../src/org-limit-policy.ts";
import type { JsonObject } from "../../src/ports.ts";
import { createSqliteSql } from "../../src/sql-sqlite.ts";
import { createStripeBillingStore } from "../../src/stripe-billing-store.ts";
import { parseTakoformV1ApplicationConfig } from "../../src/takoform-v1/config.ts";
import { EDGE_FORM_URLS, EDGE_METER_URLS } from "../../src/takoform-v1/edge-catalog.ts";
import { createSqlPaymentRailJournal } from "../../src/takoform-v1/org-wallet-bridge.ts";
import {
  createOrgWalletPaymentRailAdapter,
  ORG_WALLET_EXPIRING_CREDIT_WINDOW_PRECONDITION,
  type PaymentRailJournal,
  TAKOFORM_V1_PAYMENT_METHODS,
} from "../../src/takoform-v1/payment-rails.ts";
import { applyTakoformV1Schema } from "../../src/takoform-v1/schema.ts";
import type { Allowance } from "../../src/takoform-v1/types.ts";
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
  options: {
    readonly billingConfig?: BillingConfig;
    readonly initialTime?: string;
    readonly hostedPaidFreeExclusion?: boolean;
  } = {},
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
  const ledger = createLedger(sql, clock, {
    hostedPaidFreeExclusion: options.hostedPaidFreeExclusion === true,
  });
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
    ...(options.hostedPaidFreeExclusion === true ? { hostedPaidFreeExclusion: true } : {}),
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
  test("parseBillingConfig & createOrgBilling harden freeCreditEligibility and freeCreditProviders (rejecting mismatched eligibility and takos-id)", () => {
    const omitted = makeBillingConfig();
    expect("freeCreditEligibility" in omitted).toBe(false);
    expect("freeCreditProviders" in omitted).toBe(false);

    const personalOnly = makeBillingConfig({
      freeCreditEligibility: "personal-org-only",
      freeCreditProviders: ["google", "github"],
    });
    expect(personalOnly.freeCreditEligibility).toBe("personal-org-only");
    expect(personalOnly.freeCreditProviders).toEqual(["google", "github"]);

    const allExplicit = makeBillingConfig({ freeCreditEligibility: "all" });
    expect(allExplicit.freeCreditEligibility).toBe("all");

    expect(() => makeBillingConfig({ freeCreditEligibility: "invalid" })).toThrow(
      BillingConfigError,
    );
    // Reject freeCreditProviders whenever freeCreditEligibility !== "personal-org-only"
    expect(() => makeBillingConfig({ freeCreditProviders: ["google"] })).toThrow(
      BillingConfigError,
    );
    expect(() =>
      makeBillingConfig({ freeCreditEligibility: "all", freeCreditProviders: ["google"] }),
    ).toThrow(BillingConfigError);
    // Reject takos-id until an additive migration updates personal_organizations_owner_insert
    expect(() =>
      makeBillingConfig({
        freeCreditEligibility: "personal-org-only",
        freeCreditProviders: ["takos-id"],
      }),
    ).toThrow(BillingConfigError);
    expect(() =>
      makeBillingConfig({
        freeCreditEligibility: "personal-org-only",
        freeCreditProviders: [],
      }),
    ).toThrow(BillingConfigError);
    expect(() =>
      makeBillingConfig({
        freeCreditEligibility: "personal-org-only",
        freeCreditProviders: ["unknown-idp"],
      }),
    ).toThrow(BillingConfigError);
    expect(() =>
      makeBillingConfig({
        freeCreditEligibility: "personal-org-only",
        freeCreditProviders: ["google", "google"],
      }),
    ).toThrow(BillingConfigError);

    // createOrgBilling options validation enforces the same invariants
    const db = migratedDatabase();
    try {
      const sql = createSqliteSql(db);
      const clock = () => new Date("2026-10-15T12:00:00.000Z");
      const ledger = createLedger(sql, clock);
      expect(() =>
        createOrgBilling({
          sql,
          clock,
          ledger,
          config: omitted,
          freeCreditProviders: ["google"],
        }),
      ).toThrow(TypeError);
      expect(() =>
        createOrgBilling({
          sql,
          clock,
          ledger,
          config: omitted,
          freeCreditEligibility: "all",
          freeCreditProviders: ["google"],
        }),
      ).toThrow(TypeError);
      expect(() =>
        createOrgBilling({
          sql,
          clock,
          ledger,
          config: omitted,
          freeCreditEligibility: "personal-org-only",
          freeCreditProviders: ["takos-id"] as unknown as readonly ("google" | "github")[],
        }),
      ).toThrow(TypeError);
    } finally {
      db.close();
    }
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

  test("freeCreditProviders restricts personal-org grants strictly to allowlisted google/github providers with real DB triggers intact and BillingConfig precedence", async () => {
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

      // Case 1: allowlist ["google"] grants to google personal org and $0 to github personal org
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

      // Case 2: allowlist ["github"] grants to github personal org and $0 to google personal org
      const f2 = await createHostFixture();
      try {
        const gUser2 = await f2.signInUser("google", "dave-google");
        const gPersonal2 = await f2.accounts.createPersonalOrganization({ actor: gUser2.actor });
        const ghUser2 = await f2.signInUser("github", "erin-github");
        const ghPersonal2 = await f2.accounts.createPersonalOrganization({ actor: ghUser2.actor });

        const githubOnlyBilling = createOrgBilling({
          sql: f2.sql,
          clock: f2.clock,
          ledger: f2.ledger,
          config: makeBillingConfig({
            revision: "provider-github-r1",
            freeIncludedMinor: 500,
            freeCreditEligibility: "personal-org-only",
            freeCreditProviders: ["github"],
          }),
        });
        expect((await githubOnlyBilling.wallet(gPersonal2.organization.id)).availableMicros).toBe(
          0,
        );
        expect((await githubOnlyBilling.wallet(ghPersonal2.organization.id)).availableMicros).toBe(
          5_000_000,
        );
      } finally {
        f2.db.close();
      }

      // Case 3: BillingConfig-pinned freeCreditEligibility does NOT leak options.freeCreditProviders
      const f3 = await createHostFixture();
      try {
        const ghUser3 = await f3.signInUser("github", "frank-github");
        const ghPersonal3 = await f3.accounts.createPersonalOrganization({ actor: ghUser3.actor });

        const pinnedConfigBilling = createOrgBilling({
          sql: f3.sql,
          clock: f3.clock,
          ledger: f3.ledger,
          config: makeBillingConfig({
            revision: "pinned-no-providers-r1",
            freeIncludedMinor: 500,
            freeCreditEligibility: "personal-org-only",
          }),
          freeCreditEligibility: "personal-org-only",
          freeCreditProviders: ["google"],
        });
        // Config explicitly pins personal-org-only with all personal-org providers (not options' ["google"])
        expect(
          (await pinnedConfigBilling.wallet(ghPersonal3.organization.id)).availableMicros,
        ).toBe(5_000_000);
      } finally {
        f3.db.close();
      }
    } finally {
      f.db.close();
    }
  });

  test("finite-window org-wallet Allowance (windowExpiresAt <= free.expiresAt) opens from monthly free credit (0 payments) and returns unused free credit with exact original expiresAt", async () => {
    const f = await createHostFixture({ initialTime: "2026-10-15T12:00:00.000Z" });
    try {
      const user = await f.signInUser("google", "free-finite-user");
      const personal = await f.accounts.createPersonalOrganization({ actor: user.actor });
      const orgId = personal.organization.id;
      const token = await f.issueOrgKey(user.actor, orgId);

      // Open $5 finite Allowance ending Oct 25 12:00Z <= Nov 1 free expiry (ZERO checkout / 0 payment screens)
      const openRes = await readJson(
        await f.v1Request(token, "/allowances", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify({
            method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
            asset: "USD",
            maxAmount: "5",
            windowSeconds: 10 * 86_400,
          }),
        }),
      );
      expect(openRes.status, openRes.text).toBe(200);
      expect(openRes.body.status).toBe("active");
      expect(openRes.body.windowExpiresAt).toBe("2026-10-25T12:00:00.000Z");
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

  test("anti-hoarding: standing Allowance and finite Allowance exceeding free.expiresAt are REJECTED fail-closed before capture (hold released cleanly)", async () => {
    const f = await createHostFixture({ initialTime: "2026-10-15T12:00:00.000Z" });
    try {
      const user = await f.signInUser("google", "hoard-attempt-user");
      const personal = await f.accounts.createPersonalOrganization({ actor: user.actor });
      const orgId = personal.organization.id;
      const token = await f.issueOrgKey(user.actor, orgId);

      // 1. Standing Allowance (windowSeconds: null) backed by expiring Oct free credit -> REJECTED 402!
      const standingRes = await readJson(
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
      expect(standingRes.status, standingRes.text).toBe(402);
      expect(standingRes.body.detail).toBe(ORG_WALLET_EXPIRING_CREDIT_WINDOW_PRECONDITION);
      // Hold was cleanly released before capture -> 0 captured, $5.00 free still intact
      const holdsAfterStanding = await f.sql.query(
        "SELECT state, captured_micros FROM org_wallet_holds WHERE org_id = ?",
        [orgId],
      );
      expect(holdsAfterStanding).toEqual([{ state: "released", captured_micros: 0 }]);
      expect((await f.ledger.wallet(orgId)).availableMicros).toBe(5_000_000);

      // 2. Finite Allowance whose window exceeds Nov 1 free expiry (Oct 15 12:00Z + 20d = Nov 4 12:00Z) -> REJECTED 402!
      const tooLongRes = await readJson(
        await f.v1Request(token, "/allowances", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify({
            method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
            asset: "USD",
            maxAmount: "5",
            windowSeconds: 20 * 86_400,
          }),
        }),
      );
      expect(tooLongRes.status, tooLongRes.text).toBe(402);
      expect(tooLongRes.body.detail).toBe(ORG_WALLET_EXPIRING_CREDIT_WINDOW_PRECONDITION);
      const capturedRows = await f.sql.query(
        "SELECT * FROM org_wallet_holds WHERE org_id = ? AND captured_micros > 0",
        [orgId],
      );
      expect(capturedRows).toEqual([]);
      expect((await f.ledger.wallet(orgId)).availableMicros).toBe(5_000_000);

      // 3. Standing Allowance opened on non-personal org with durable purchased credit SUCCEEDS,
      //    and later attempting to top it up with expiring subscription credit is REJECTED fail-closed!
      const teamOrg = await f.accounts.createOrganization({
        actor: user.actor,
        name: "Durable Standing Org",
      });
      const teamToken = await f.issueOrgKey(user.actor, teamOrg.id);
      await f.ledger.fund({
        organizationId: teamOrg.id,
        fundingRef: "test:durable:10",
        amountMicros: 10_000_000,
        kind: "purchased",
        consumptionClass: "purchased",
      });
      const standingDurable = await readJson(
        await f.v1Request(teamToken, "/allowances", {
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
      expect(standingDurable.status, standingDurable.text).toBe(200);
      expect(standingDurable.body.status).toBe("active");

      // Add expiring plan-included subscription credit and attempt to top up standing Allowance -> REJECTED 402!
      await f.ledger.fund({
        organizationId: teamOrg.id,
        fundingRef: "test:expiring-sub:5",
        amountMicros: 5_000_000,
        kind: "plan-included",
        consumptionClass: "subscription",
        expiresAt: "2026-11-15T00:00:00.000Z",
      });
      const topUpStanding = await readJson(
        await f.v1Request(teamToken, `/allowances/${standingDurable.body.id}/fund`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify({ addAmount: "5" }),
        }),
      );
      expect(topUpStanding.status, topUpStanding.text).toBe(402);
      expect(topUpStanding.body.detail).toBe(ORG_WALLET_EXPIRING_CREDIT_WINDOW_PRECONDITION);
      expect((await f.ledger.wallet(teamOrg.id)).availableMicros).toBe(5_000_000);
    } finally {
      f.db.close();
    }
  });

  test("anti-hoarding: extending a finite Allowance past captured slice expiresAt or topping up with earlier-expiring credit is REJECTED fail-closed", async () => {
    const f = await createHostFixture({ initialTime: "2026-10-15T12:00:00.000Z" });
    try {
      const user = await f.signInUser("google", "extend-guard-user");
      const personal = await f.accounts.createPersonalOrganization({ actor: user.actor });
      const orgId = personal.organization.id;
      const token = await f.issueOrgKey(user.actor, orgId);

      // Open finite Allowance ending Oct 25 12:00Z backed by $5 Oct free credit (expires Nov 1 00:00Z)
      const openRes = await readJson(
        await f.v1Request(token, "/allowances", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify({
            method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
            asset: "USD",
            maxAmount: "5",
            windowSeconds: 10 * 86_400,
          }),
        }),
      );
      expect(openRes.status, openRes.text).toBe(200);
      expect(openRes.body.windowExpiresAt).toBe("2026-10-25T12:00:00.000Z");

      // Extending within Nov 1 (by 5 days -> Oct 30 12:00Z <= Nov 1) SUCCEEDS
      const validExtend = await readJson(
        await f.v1Request(token, `/allowances/${openRes.body.id}/fund`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify({ extendSeconds: 5 * 86_400 }),
        }),
      );
      expect(validExtend.status, validExtend.text).toBe(200);
      expect(validExtend.body.windowExpiresAt).toBe("2026-10-30T12:00:00.000Z");

      // Extending past Nov 1 (by 5 more days -> Nov 4 12:00Z > Nov 1) is REJECTED fail-closed (402)!
      const pastExpiryExtend = await readJson(
        await f.v1Request(token, `/allowances/${openRes.body.id}/fund`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify({ extendSeconds: 5 * 86_400 }),
        }),
      );
      expect(pastExpiryExtend.status, pastExpiryExtend.text).toBe(402);
      expect(pastExpiryExtend.body.detail).toBe(ORG_WALLET_EXPIRING_CREDIT_WINDOW_PRECONDITION);

      // Even adding durable purchased credit + extendSeconds past Nov 1 is REJECTED fail-closed!
      await f.ledger.fund({
        organizationId: orgId,
        fundingRef: "test:extend-purchased:10",
        amountMicros: 10_000_000,
        kind: "purchased",
        consumptionClass: "purchased",
      });
      const topUpAndExtendPast = await readJson(
        await f.v1Request(token, `/allowances/${openRes.body.id}/fund`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify({ addAmount: "10", extendSeconds: 5 * 86_400 }),
        }),
      );
      expect(topUpAndExtendPast.status, topUpAndExtendPast.text).toBe(402);
      expect(topUpAndExtendPast.body.detail).toBe(ORG_WALLET_EXPIRING_CREDIT_WINDOW_PRECONDITION);
      // $10 durable purchased credit was NOT captured and window stayed at Oct 30 12:00Z
      expect((await f.ledger.wallet(orgId)).availableMicros).toBe(10_000_000);

      // Topping up a long finite durable Allowance with earlier-expiring credit is ALSO rejected fail-closed!
      const teamOrg = await f.accounts.createOrganization({
        actor: user.actor,
        name: "Long Finite Org",
      });
      const teamToken = await f.issueOrgKey(user.actor, teamOrg.id);
      await f.ledger.fund({
        organizationId: teamOrg.id,
        fundingRef: "test:long-finite-purchased:10",
        amountMicros: 10_000_000,
        kind: "purchased",
        consumptionClass: "purchased",
      });
      const longFinite = await readJson(
        await f.v1Request(teamToken, "/allowances", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify({
            method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
            asset: "USD",
            maxAmount: "10",
            windowSeconds: 30 * 86_400, // ends Nov 14 12:00Z
          }),
        }),
      );
      expect(longFinite.status, longFinite.text).toBe(200);
      await f.ledger.fund({
        organizationId: teamOrg.id,
        fundingRef: "test:short-sub:5",
        amountMicros: 5_000_000,
        kind: "plan-included",
        consumptionClass: "subscription",
        expiresAt: "2026-11-01T00:00:00.000Z",
      });
      const topUpShortSub = await readJson(
        await f.v1Request(teamToken, `/allowances/${longFinite.body.id}/fund`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify({ addAmount: "5" }),
        }),
      );
      expect(topUpShortSub.status, topUpShortSub.text).toBe(402);
      expect(topUpShortSub.body.detail).toBe(ORG_WALLET_EXPIRING_CREDIT_WINDOW_PRECONDITION);
      expect((await f.ledger.wallet(teamOrg.id)).availableMicros).toBe(5_000_000);
    } finally {
      f.db.close();
    }
  });

  test("anti-laundering: late close past free expiresAt (after window expiry / exit grace) drops expired free credit (0 credited) while returning unused purchased credit cleanly", async () => {
    const f = await createHostFixture({ initialTime: "2026-10-15T12:00:00.000Z" });
    try {
      const user = await f.signInUser("google", "anti-launder-expiry-user");
      const personal = await f.accounts.createPersonalOrganization({ actor: user.actor });
      const orgId = personal.organization.id;
      const token = await f.issueOrgKey(user.actor, orgId);

      // Case A: Free-only ($5) finite Allowance ending exactly at Nov 1 00:00Z (= free.expiresAt),
      // reconciled/closed late on Nov 5 (past expiry) -> $0 credited, NEVER resurrected!
      const secondsUntilNov1 =
        (Date.parse("2026-11-01T00:00:00.000Z") - Date.parse("2026-10-15T12:00:00.000Z")) / 1000;
      const openFree = await readJson(
        await f.v1Request(token, "/allowances", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify({
            method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
            asset: "USD",
            maxAmount: "5",
            windowSeconds: secondsUntilNov1,
          }),
        }),
      );
      expect(openFree.status, openFree.text).toBe(200);
      expect(openFree.body.windowExpiresAt).toBe("2026-11-01T00:00:00.000Z");

      // Advance past Oct free lot expiry (Nov 1) before reconciliation/close runs
      f.setTime("2026-11-05T00:00:00.000Z");
      const closeFree = await readJson(await f.v1Request(token, `/allowances/${openFree.body.id}`));
      expect(closeFree.status, closeFree.text).toBe(200);
      expect(closeFree.body.status).toBe("closed");
      expect(closeFree.body.settlement).toMatchObject({
        closeReason: "expired",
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

      // Case B: Mixed Nov free ($5, expires Dec 1) + purchased ($10, durable), opened in Nov with
      // finite window ending Dec 1, reconciled/closed late on Dec 5 ->
      // expired Nov free ($5) is DROPPED while durable purchased ($10) IS returned cleanly!
      await f.ledger.fund({
        organizationId: orgId,
        fundingRef: "test:purchased:10",
        amountMicros: 10_000_000,
        kind: "purchased",
        consumptionClass: "purchased",
      });
      const secondsUntilDec1 =
        (Date.parse("2026-12-01T00:00:00.000Z") - Date.parse("2026-11-05T00:00:00.000Z")) / 1000;
      const openMixed = await readJson(
        await f.v1Request(token, "/allowances", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify({
            method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
            asset: "USD",
            maxAmount: "15",
            windowSeconds: secondsUntilDec1,
          }),
        }),
      );
      expect(openMixed.status, openMixed.text).toBe(200);
      expect((await f.ledger.wallet(orgId)).availableMicros).toBe(0);

      // Advance past Dec 1 (Nov free expires, purchased never expires)
      f.setTime("2026-12-05T00:00:00.000Z");
      const closeMixed = await readJson(
        await f.v1Request(token, `/allowances/${openMixed.body.id}`),
      );
      expect(closeMixed.status, closeMixed.text).toBe(200);
      expect(closeMixed.body.status).toBe("closed");
      expect(closeMixed.body.settlement).toMatchObject({
        closeReason: "expired",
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
            windowSeconds: 10 * 86_400, // Oct 25 12:00Z <= Nov 1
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

  test("three-tier spend priority (free -> subscription -> purchased) and earliest-expiry-first within same class across top-ups", async () => {
    const f = await createHostFixture({ initialTime: "2026-10-15T12:00:00.000Z" });
    try {
      const user = await f.signInUser("google", "three-tier-user");
      const personal = await f.accounts.createPersonalOrganization({ actor: user.actor });
      const orgId = personal.organization.id;
      const token = await f.issueOrgKey(user.actor, orgId);

      // Seed $5 earlier subscription (expires Nov 5) + $5 later subscription (expires Nov 15)
      // + $10 durable purchased alongside $5 Oct monthly free (expires Nov 1)
      await f.ledger.fund({
        organizationId: orgId,
        fundingRef: "test:sub-early:5",
        amountMicros: 5_000_000,
        kind: "plan-included",
        consumptionClass: "subscription",
        expiresAt: "2026-11-05T00:00:00.000Z",
      });
      await f.ledger.fund({
        organizationId: orgId,
        fundingRef: "test:sub-late:5",
        amountMicros: 5_000_000,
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

      // Open $20 finite allowance (ends Oct 30 <= Nov 1) consuming $5 free + $5 early sub + $5 late sub + $5 purchased
      const openRes = await readJson(
        await f.v1Request(token, "/allowances", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify({
            method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
            asset: "USD",
            maxAmount: "20",
            windowSeconds: 15 * 86_400,
          }),
        }),
      );
      expect(openRes.status, openRes.text).toBe(200);

      // Top up remaining $5 purchased credit within the same window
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
      // 2) Early subscription $5 (expires Nov 5) -> $5 spent, $0 unused
      // 3) Late subscription $5 (expires Nov 15) -> $2 spent, $3 unused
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

      // Close on Oct 25 (before Nov 15 subscription expiry)
      f.setTime("2026-10-25T00:00:00.000Z");
      const closeRes = await readJson(
        await f.v1Request(token, `/allowances/${openRes.body.id}/close`, {
          method: "POST",
          headers: { "Idempotency-Key": crypto.randomUUID() },
        }),
      );
      expect(closeRes.status, closeRes.text).toBe(200);
      expect(closeRes.body.settlement).toMatchObject({
        finalAmount: "12",
        refundedAmount: "13",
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
          amount_micros: 3_000_000,
          expires_at: "2026-11-15T00:00:00.000Z",
        },
        {
          kind: "purchased",
          consumption_class: "purchased",
          amount_micros: 10_000_000,
          expires_at: null,
        },
      ]);
      expect((await f.ledger.wallet(orgId)).availableMicros).toBe(13_000_000);

      // Advance past Nov 15 -> $3 subscription expires, $10 purchased remains!
      f.setTime("2026-11-16T00:00:00.000Z");
      expect((await f.ledger.wallet(orgId)).availableMicros).toBe(10_000_000);
    } finally {
      f.db.close();
    }
  });

  test("expiring purchased credit remains rejected even with valid finite window and active plan-included free credit", async () => {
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

      // Opening $10 with a valid 1-hour window consumes $5 free + $5 expiring purchased -> MUST be rejected (402) and released!
      const opening = await readJson(
        await f.v1Request(token, "/allowances", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify({
            method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
            asset: "USD",
            maxAmount: "10",
            windowSeconds: 3_600,
          }),
        }),
      );
      expect(opening.status, opening.text).toBe(402);
      const [hold] = await f.sql.query(
        "SELECT state, captured_micros FROM org_wallet_holds WHERE org_id = ? ORDER BY created_at DESC LIMIT 1",
        [orgId],
      );
      expect(hold).toEqual({ state: "released", captured_micros: 0 });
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

  test("hostedPaidFreeExclusion: AllowanceSettlement.refundedAmount accurately reflects actual credited micros when paid upgrade blocks free refund", async () => {
    const f = await createHostFixture({
      initialTime: "2026-10-15T12:00:00.000Z",
      hostedPaidFreeExclusion: true,
    });
    try {
      const user = await f.signInUser("google", "paid-upgrade-refund-user");
      const personal = await f.accounts.createPersonalOrganization({ actor: user.actor });
      const orgId = personal.organization.id;
      const token = await f.issueOrgKey(user.actor, orgId);

      // Fund $10 durable purchased credit alongside $5 Oct monthly free credit
      await f.ledger.fund({
        organizationId: orgId,
        fundingRef: "test:paid-upgrade:purchased:10",
        amountMicros: 10_000_000,
        kind: "purchased",
        consumptionClass: "purchased",
      });

      // Open finite $15 Allowance (ends Oct 25 <= Nov 1) consuming $5 free + $10 purchased
      const openRes = await readJson(
        await f.v1Request(token, "/allowances", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify({
            method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
            asset: "USD",
            maxAmount: "15",
            windowSeconds: 10 * 86_400,
          }),
        }),
      );
      expect(openRes.status, openRes.text).toBe(200);

      // Spend $1.50 (from free slice, leaving $3.50 free + $10 purchased unused)
      const resourceUid = await f.createMeteredKv(token, openRes.body.id, "paid-upgrade-kv");
      const settlement = f.app.takoformV1Host?.settlement;
      if (!settlement) throw new Error("missing settlement engine");
      await settlement.recordMeteredUsage({
        principal: { principal: `org:${orgId}`, label: personal.organization.name },
        resourceUid,
        meter: EDGE_METER_URLS["kv-reads"],
        quantity: "1000000",
        periodStart: f.clock().toISOString(),
        periodEnd: f.clock().toISOString(),
        dedupeKey: "paid-upgrade-usage-1",
      });

      // Org upgrades to a verified paid Stripe plan on Oct 18 -> hostedPaidFreeExclusion blocks free credit writes!
      f.setTime("2026-10-18T12:00:00.000Z");
      const stripe = createStripeBillingStore({ sql: f.sql, clock: f.clock });
      await stripe.grant({
        organizationId: orgId,
        fundingRef: `stripe:invoice:in_${orgId}`,
        kind: "plan-included",
        amountMicros: 20_000_000,
        expiresAt: "2026-11-18T12:00:00.000Z",
        sourceType: "invoice",
        sourceId: `in_${orgId}`,
        chargeId: `ch_${orgId}`,
        customerId: `cus_${orgId}`,
        subscriptionId: `sub_${orgId}`,
        planKey: "starter",
        pricingRevision: pricing.revision,
        stripePriceId: "price_starter",
        periodStart: "2026-10-18T00:00:00.000Z",
        periodEnd: "2026-11-18T12:00:00.000Z",
        considerationMicros: 20_000_000,
      });

      // Close on Oct 20 -> $3.50 free slice is blocked by hostedPaidFreeExclusion (0 credited),
      // while $10 purchased slice IS credited -> refundedAmount MUST truthfully report "10" (not "13.5")!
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
        refundedAmount: "10",
      });

      // Replay returns the exact same truthful refundedAmount
      const closeReplay = await readJson(
        await f.v1Request(token, `/allowances/${openRes.body.id}/close`, {
          method: "POST",
          headers: { "Idempotency-Key": closeKey },
        }),
      );
      expect(closeReplay.status).toBe(200);
      expect(closeReplay.body.settlement.refundedAmount).toBe("10");

      // Only the $10 purchased escrow credit was persisted (0 free refund lot written)
      const escrowCredits = await f.sql.query(
        `SELECT kind, consumption_class, amount_micros, expires_at
         FROM wallet_credit_lots
         WHERE org_id = ? AND ref LIKE 'takoform-v1:escrow-credit:%'`,
        [orgId],
      );
      expect(escrowCredits).toEqual([
        {
          kind: "purchased",
          consumption_class: "purchased",
          amount_micros: 10_000_000,
          expires_at: null,
        },
      ]);
      // Wallet has $20 paid subscription + $10 refunded purchased = $30
      expect((await f.ledger.wallet(orgId)).availableMicros).toBe(30_000_000);
    } finally {
      f.db.close();
    }
  });

  test("OrgLimitPolicy 80% and 95% usage warnings fire cleanly for non-personal orgs with 0 free grant snapshot under personal-org-only eligibility", async () => {
    const db = migratedDatabase();
    try {
      const sql = createSqliteSql(db);
      const clock = () => new Date("2026-10-15T12:00:00.000Z");
      const accounts = createAccounts({
        sql,
        clock,
        identity: {
          async verify({ assertion }) {
            return {
              providerSubject: assertion,
              email: `${assertion}@example.test`,
              displayName: assertion,
            };
          },
        },
      });
      const signedIn = await accounts.signIn({ provider: "google", assertion: "warn-user" });
      const actor = await accounts.authenticate(`Bearer ${signedIn.sessionToken}`);
      if (!actor) throw new Error("missing actor");
      await accounts.createPersonalOrganization({ actor });
      const nonPersonalOrg = await accounts.createOrganization({
        actor,
        name: "Paid Team Org",
      });

      const billingConfig = makeBillingConfig({
        revision: "warn-personal-only-r1",
        freeIncludedMinor: 500,
        freeCreditEligibility: "personal-org-only",
        meters: {
          requests: { unit: "request", rate: { numeratorMicros: "1", denominator: "1" } },
        },
      });
      const limitPolicy = createOrgLimitPolicy({ sql, clock });
      const ledger = createLedger(sql, clock, { hostedPaidFreeExclusion: true });
      const billing = createOrgBilling({
        sql,
        clock,
        ledger,
        config: billingConfig,
        hostedPaidFreeExclusion: true,
        limitPolicy,
      });

      // Trigger monthly preparation -> non-personal org gets snapshot_amount = 0 while tariff_amount = 5_000_000
      expect((await billing.wallet(nonPersonalOrg.id)).availableMicros).toBe(0);
      const [snapshot] = await sql.query(
        "SELECT amount_micros FROM org_wallet_grant_snapshots WHERE org_id = ? AND ref = ?",
        [nonPersonalOrg.id, `free:${nonPersonalOrg.id}:2026-10`],
      );
      expect(Number(snapshot?.amount_micros)).toBe(0);

      // Grant a verified $10.00 paid Stripe invoice subscription for this non-personal org
      const stripe = createStripeBillingStore({ sql, clock });
      await stripe.grant({
        organizationId: nonPersonalOrg.id,
        fundingRef: `stripe:invoice:in_${nonPersonalOrg.id}`,
        kind: "plan-included",
        amountMicros: 10_000_000,
        expiresAt: "2026-11-01T00:00:00.000Z",
        sourceType: "invoice",
        sourceId: `in_${nonPersonalOrg.id}`,
        chargeId: `ch_${nonPersonalOrg.id}`,
        customerId: `cus_${nonPersonalOrg.id}`,
        subscriptionId: `sub_${nonPersonalOrg.id}`,
        planKey: "starter",
        pricingRevision: billingConfig.revision,
        stripePriceId: "price_starter",
        periodStart: "2026-10-01T00:00:00.000Z",
        periodEnd: "2026-11-01T00:00:00.000Z",
        considerationMicros: 10_000_000,
      });

      // Spend 85% ($8.50) -> 80% warning recorded; then spend 11% more ($9.60 total) -> 95% warning recorded!
      await billing.usage({
        organizationId: nonPersonalOrg.id,
        reference: "warn-usage-85",
        meter: "requests",
        quantity: "8500000",
        quantityUnit: "request",
        periodStart: "2026-10-15T10:00:00.000Z",
        periodEnd: "2026-10-15T11:00:00.000Z",
        pricingRevision: billingConfig.revision,
        expectedMicros: 8_500_000,
        measurementFingerprint: "warn-85",
      });
      await billing.usage({
        organizationId: nonPersonalOrg.id,
        reference: "warn-usage-96",
        meter: "requests",
        quantity: "1100000",
        quantityUnit: "request",
        periodStart: "2026-10-15T11:00:00.000Z",
        periodEnd: "2026-10-15T11:30:00.000Z",
        pricingRevision: billingConfig.revision,
        expectedMicros: 1_100_000,
        measurementFingerprint: "warn-96",
      });

      const delivered: OrgUsageWarning[] = [];
      const transport: OrgUsageWarningTransport = {
        async deliver(warning) {
          delivered.push(warning);
          return { deliveryReference: `notif_${delivered.length}` };
        },
      };
      const count = await limitPolicy.dispatchWarnings(transport, 10);
      expect(count).toBe(2);
      expect(delivered.map((w) => w.thresholdBasisPoints).sort((a, b) => a - b)).toEqual([
        8000, 9500,
      ]);
      expect(delivered.every((w) => w.organizationId === nonPersonalOrg.id)).toBe(true);
    } finally {
      db.close();
    }
  });

  test("atomic write-once freezeClosePlan & confirmClose prevent concurrent settleClose calls straddling expiresAt from diverging", async () => {
    const db = migratedDatabase();
    try {
      const sql = createSqliteSql(db);
      await applyTakoformV1Schema(sql);
      let nowIso = "2026-10-31T23:59:59.000Z";
      const clock = () => new Date(nowIso);
      const journal = createSqlPaymentRailJournal(sql, clock);

      // 1. Direct SQL journal atomicity checks for writeIfAbsent, freezeClosePlan, confirmClose
      const testKey = "takoform-v1/payment/org-wallet-close/org_race/alw_1/close-1";
      const firstSettling: JsonObject = {
        kind: "close",
        status: "settling",
        targetMicros: "0",
      };
      const secondSettling: JsonObject = {
        kind: "close",
        status: "settling",
        targetMicros: "999",
      };
      expect(await journal.writeIfAbsent?.(testKey, firstSettling)).toEqual(firstSettling);
      expect(await journal.writeIfAbsent?.(testKey, secondSettling)).toEqual(firstSettling);

      const planA: JsonObject = {
        slices: [
          {
            kind: "plan-included",
            consumptionClass: "free",
            expiresAt: "2026-11-01T00:00:00.000Z",
            amountMicros: 5_000_000,
            idempotencyKey: "k_free",
          },
        ],
      };
      const planB: JsonObject = { slices: [], refundedAmount: "0" };
      const frozenA = await journal.freezeClosePlan?.(
        testKey,
        { ...firstSettling, refundPlan: planA },
        planA,
      );
      expect(frozenA?.refundPlan).toEqual(planA);
      // Second concurrent freezeClosePlan with planB MUST NOT overwrite planA!
      const frozenB = await journal.freezeClosePlan?.(
        testKey,
        { ...firstSettling, refundPlan: planB },
        planB,
      );
      expect(frozenB?.refundPlan).toEqual(planA);

      const confirmedA: JsonObject = {
        ...firstSettling,
        status: "confirmed",
        refundPlan: planA,
        refundedAmount: "5",
      };
      const confirmedB: JsonObject = {
        ...firstSettling,
        status: "confirmed",
        refundPlan: planB,
        refundedAmount: "0",
      };
      expect(await journal.confirmClose?.(testKey, confirmedA)).toEqual(confirmedA);
      // Second confirmClose MUST NOT overwrite confirmed record!
      expect(await journal.confirmClose?.(testKey, confirmedB)).toEqual(confirmedA);

      // 2. Concurrent settleClose() race straddling expiresAt on createOrgWalletPaymentRailAdapter
      const org = "org_race_live";
      const allowanceId = "alw_race_live";
      const openAttemptId = "att_open_1";
      const openKey = `takoform-v1/payment/org-wallet/${encodeURIComponent(org)}/${encodeURIComponent(allowanceId)}/${encodeURIComponent(openAttemptId)}`;
      await journal.write(openKey, {
        kind: "open",
        mode: "escrow",
        org,
        allowanceId,
        attemptId: openAttemptId,
        amount: "5",
        reference: "hold_race_1",
        receiptStatus: "captured",
        capturedMicros: 5_000_000,
        creditSlices: [
          {
            kind: "plan-included",
            consumptionClass: "free",
            expiresAt: "2026-11-01T00:00:00.000Z",
            amountMicros: 5_000_000,
          },
        ],
      });

      const creditedCalls: Array<{ readonly key: string; readonly amount: number }> = [];
      let releaseFirstFreeze!: () => void;
      const firstReachedFreeze = new Promise<void>((resolve) => {
        releaseFirstFreeze = resolve;
      });
      let resumeFirstFreeze!: () => void;
      const allowFirstToProceed = new Promise<void>((resolve) => {
        resumeFirstFreeze = resolve;
      });
      let freezeCount = 0;
      const racingJournal: PaymentRailJournal = {
        ...journal,
        async freezeClosePlan(key, candidateRecord, refundPlan) {
          freezeCount += 1;
          if (freezeCount === 1) {
            // Worker 1 computed its pre-expiry plan (refunding $5), then pauses right before DB write!
            releaseFirstFreeze();
            await allowFirstToProceed;
          }
          if (!journal.freezeClosePlan) throw new Error("missing freezeClosePlan");
          return journal.freezeClosePlan(key, candidateRecord, refundPlan);
        },
      };

      const dummyHold: HoldReceipt = {
        organizationId: org,
        reference: "hold_race_1",
        workspaceRef: null,
        attributionPeriodStart: null,
        attributionPeriodEnd: null,
        moneyPolicy: "usd-micros-v2",
        amountMicros: 5_000_000,
        capturedMicros: 5_000_000,
        releasedMicros: 0,
        actualMicros: "5000000",
        pricingRevision: pricing.revision,
        status: "captured",
        expiresAt: "2026-11-01T00:00:00.000Z",
        createdAt: "2026-10-31T23:59:00.000Z",
        closedAt: "2026-10-31T23:59:00.000Z",
      };
      const rail = createOrgWalletPaymentRailAdapter({
        billing: {
          hold: async () => dummyHold,
          readHold: async () => dummyHold,
          capture: async () => dummyHold,
          release: async () => dummyHold,
        },
        journal: racingJournal,
        pricingRevision: pricing.revision,
        clock,
        organizationId: () => org,
        readCapturedCreditSlices: async () => [
          {
            kind: "plan-included",
            consumptionClass: "free",
            expiresAt: "2026-11-01T00:00:00.000Z",
            amountMicros: 5_000_000,
          },
        ],
        credit: async ({ amountMicros, idempotencyKey }) => {
          creditedCalls.push({ key: idempotencyKey, amount: amountMicros });
          return amountMicros;
        },
      });

      const allowance: Allowance = {
        id: allowanceId,
        method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
        asset: "USD",
        billingModel: "prepaid",
        status: "closing",
        maxAmount: "5",
        chargedAmount: "0",
        billedAmount: "0",
        heldAmount: "0",
        availableAmount: "5",
        windowSeconds: 60,
        windowStartedAt: "2026-10-31T23:59:00.000Z",
        windowExpiresAt: "2026-11-01T00:00:00.000Z",
        stoppedAt: "2026-10-31T23:59:59.000Z",
        createdAt: "2026-10-31T23:59:00.000Z",
        clientReference: null,
        nextAction: null,
        receiptUrl: null,
        failureMessage: null,
        settlement: null,
      };
      const ctx = {
        principal: { principal: `org:${org}`, label: "Race Org" },
        allowanceId,
        attemptId: `close-${allowanceId}`,
        idempotencyKey: `close-${allowanceId}`,
      };

      // Worker 1 starts BEFORE expiry (23:59:59Z) and pauses right before freezeClosePlan
      const worker1 = rail.close(ctx, allowance, "0");
      await firstReachedFreeze;

      // Clock crosses expiresAt (Nov 1 00:00:01Z) and Worker 2 wins freezeClosePlan + confirmClose with 0 slices ("0" refunded)
      nowIso = "2026-11-01T00:00:01.000Z";
      const res2 = await rail.close(ctx, allowance, "0");
      expect(res2).toEqual({ status: "confirmed", receiptUrl: null, refundedAmount: "0" });

      // Worker 1 resumes -> MUST observe Worker 2's winning confirmed plan and NEVER execute credit()!
      resumeFirstFreeze();
      const res1 = await worker1;
      expect(res1).toEqual({ status: "confirmed", receiptUrl: null, refundedAmount: "0" });
      expect(creditedCalls).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("workspaceUsage cursor pagination across month boundary resolves allowZeroFreeGrantSnapshot from header.snapshot_at tariff (not current instant)", async () => {
    const db = migratedDatabase();
    try {
      const sql = createSqliteSql(db);
      let currentTime = "2026-10-31T23:59:30.000Z";
      const clock = () => new Date(currentTime);
      const accounts = createAccounts({
        sql,
        clock,
        identity: {
          async verify({ assertion }) {
            return {
              providerSubject: assertion,
              email: `${assertion}@example.test`,
              displayName: assertion,
            };
          },
        },
      });
      const signedIn = await accounts.signIn({ provider: "google", assertion: "cursor-user" });
      const actor = await accounts.authenticate(`Bearer ${signedIn.sessionToken}`);
      if (!actor) throw new Error("missing actor");
      await accounts.createPersonalOrganization({ actor });
      const nonPersonalOrg = await accounts.createOrganization({
        actor,
        name: "Cursor Team Org",
      });

      const octTariff = makeBillingConfig({
        revision: "cursor-oct-r1",
        effectiveAt: "2026-10-01T00:00:00.000Z",
        freeIncludedMinor: 500,
        freeCreditEligibility: "personal-org-only",
        meters: { requests: { unit: "request", rate: { numeratorMicros: "1", denominator: "1" } } },
      });
      const novTariff = makeBillingConfig({
        revision: "cursor-nov-r2",
        effectiveAt: "2026-11-01T00:00:00.000Z",
        freeIncludedMinor: 500,
        freeCreditEligibility: "all",
        meters: { requests: { unit: "request", rate: { numeratorMicros: "1", denominator: "1" } } },
      });

      const ledger = createLedger(sql, clock, { hostedPaidFreeExclusion: true });
      const octBilling = createOrgBilling({
        sql,
        clock,
        ledger,
        config: octTariff,
        hostedPaidFreeExclusion: true,
      });

      // In October (personal-org-only): non-personal org gets snapshot_amount = 0, funds $10 purchased, records usage in 2 workspaces
      await ledger.fund({
        organizationId: nonPersonalOrg.id,
        fundingRef: "cursor:purchased:10",
        amountMicros: 10_000_000,
        kind: "purchased",
        consumptionClass: "purchased",
      });
      await octBilling.usage({
        organizationId: nonPersonalOrg.id,
        reference: "u-ws-a",
        meter: "requests",
        quantity: "100",
        quantityUnit: "request",
        periodStart: "2026-10-24T00:00:00.000Z",
        periodEnd: "2026-10-24T01:00:00.000Z",
        pricingRevision: octTariff.revision,
        expectedMicros: 100,
        measurementFingerprint: "ws-a",
        workspaceRef: "ws_a",
      });
      await octBilling.usage({
        organizationId: nonPersonalOrg.id,
        reference: "u-ws-b",
        meter: "requests",
        quantity: "200",
        quantityUnit: "request",
        periodStart: "2026-10-24T01:00:00.000Z",
        periodEnd: "2026-10-24T02:00:00.000Z",
        pricingRevision: octTariff.revision,
        expectedMicros: 200,
        measurementFingerprint: "ws-b",
        workspaceRef: "ws_b",
      });

      const page1 = await octBilling.workspaceUsage(nonPersonalOrg.id, { limit: 1 });
      expect(page1.workspaces).toHaveLength(1);
      expect(page1.cursor).not.toBeNull();

      // Schedule November's tariff revision (switching to freeCreditEligibility: "all") before Nov 1
      const novBilling = createOrgBilling({
        sql,
        clock,
        ledger,
        config: novTariff,
        hostedPaidFreeExclusion: true,
      });
      await novBilling.wallet(nonPersonalOrg.id);

      // Cross UTC month boundary (60 seconds later, inside snapshot cursor TTL) where tariff switches to freeCreditEligibility: "all"
      currentTime = "2026-11-01T00:00:30.000Z";
      await novBilling.wallet(nonPersonalOrg.id);

      // Resuming October's cursor in November MUST use October snapshot_at's tariff (personal-org-only) and succeed!
      const cursor = page1.cursor;
      if (cursor === null) throw new Error("expected page1 cursor");
      const page2 = await novBilling.workspaceUsage(nonPersonalOrg.id, {
        limit: 1,
        cursor,
      });
      expect(page2.workspaces).toHaveLength(1);
      expect(page2.workspaces[0]?.workspaceRef).not.toBe(page1.workspaces[0]?.workspaceRef);
      expect(page2.usageSummary.effectiveIncludedMicros).toBe(0);
    } finally {
      db.close();
    }
  });

  test("createOrgWalletPaymentRailAdapter fails closed with TypeError if readCapturedCreditSlices + summarizeEscrow lacks summarizeEscrowSlices", () => {
    const dummyHold: HoldReceipt = {
      organizationId: "org_1",
      reference: "ref_1",
      workspaceRef: null,
      attributionPeriodStart: null,
      attributionPeriodEnd: null,
      moneyPolicy: "usd-micros-v2",
      amountMicros: 100,
      capturedMicros: 0,
      releasedMicros: 0,
      actualMicros: null,
      pricingRevision: pricing.revision,
      status: "live",
      expiresAt: null,
      createdAt: "2026-10-15T12:00:00.000Z",
      closedAt: null,
    };
    const journalMissingSlices: PaymentRailJournal = {
      read: async () => null,
      write: async () => {},
      list: async () => [],
      summarizeEscrow: async () => ({ depositsMicros: "0", unresolvedCount: 0 }),
    };
    expect(() =>
      createOrgWalletPaymentRailAdapter({
        billing: {
          hold: async () => dummyHold,
          readHold: async () => dummyHold,
          capture: async () => dummyHold,
          release: async () => dummyHold,
        },
        journal: journalMissingSlices,
        pricingRevision: pricing.revision,
        organizationId: () => "org_1",
        readCapturedCreditSlices: async () => [],
        credit: async () => 0,
      }),
    ).toThrow(TypeError);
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

  test("Account SSR Overview & Billing tab and orgBilling.creditBreakdown display accurate credit breakdown even with >500 historical expired lots under strict zero-JS CSP", async () => {
    const f = await createHostFixture({ initialTime: "2026-10-15T12:00:00.000Z" });
    try {
      const user = await f.signInUser("google", "ssr-credit-user");
      const personal = await f.accounts.createPersonalOrganization({ actor: user.actor });
      const orgId = personal.organization.id;

      // Seed 520 historical expired free lots to prove direct SQL aggregation never truncates purchased lots!
      const expiredStatements = [];
      for (let i = 0; i < 520; i++) {
        const ref = `historical:expired:${String(i).padStart(4, "0")}`;
        const createdAt = "2025-01-01T00:00:00.000Z";
        const expiresAt = "2025-02-01T00:00:00.000Z";
        expiredStatements.push({
          sql: `INSERT INTO wallet_credit_lots (org_id, ref, kind, consumption_class, amount_micros, expires_at, created_at)
                VALUES (?, ?, 'plan-included', 'free', 100000, ?, ?)`,
          params: [orgId, ref, expiresAt, createdAt],
        });
      }
      await f.sql.batch(expiredStatements);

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

      const directBilling = createOrgBilling({
        sql: f.sql,
        clock: f.clock,
        ledger: f.ledger,
        config: makeBillingConfig({
          freeIncludedMinor: 500,
          freeCreditEligibility: "personal-org-only",
        }),
      });
      expect(await directBilling.creditBreakdown(orgId)).toEqual({
        freeAvailableMicros: 5_000_000,
        freeExpiresAt: "2026-11-01T00:00:00.000Z",
        subscriptionAvailableMicros: 10_000_000,
        subscriptionExpiresAt: "2026-11-15T00:00:00.000Z",
        purchasedAvailableMicros: 25_000_000,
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
