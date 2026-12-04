/** Takoserver-owned storage and wallet authority for the portable v1 rail. */
import type { Ledger } from "../ledger.ts";
import type { HoldReceipt, OrgBilling } from "../org-billing.ts";
import type { Clock, JsonObject, Sql } from "../ports.ts";
import { parseAllowanceAmount } from "./money.ts";
import type {
  OrgWalletRailDependencies,
  PaymentRailJournal,
  StripeCheckoutClient,
  StripeCheckoutRailDependencies,
} from "./payment-rails.ts";
import type { PrincipalInfo } from "./types.ts";
import { isIdempotencyKey, isIdentifier, isSafeBrowserUrl } from "./validation.ts";

function organizationIdFromPrincipal(principal: PrincipalInfo): string {
  const value = principal.principal;
  if (!value.startsWith("org:"))
    throw new TypeError("Organization Principal required for payment rail");
  const organizationId = value.slice(4);
  if (!isIdentifier(organizationId))
    throw new TypeError("Invalid organization Principal for payment rail");
  return organizationId;
}

function creditFundingRef(kind: "escrow" | "stripe", idempotencyKey: string): string {
  if (!isIdempotencyKey(idempotencyKey))
    throw new TypeError("Invalid payment rail credit reference");
  return `takoform-v1:${kind}-credit:${idempotencyKey}`;
}

/** The v1 schema must be applied before a journal is used. */
export function createSqlPaymentRailJournal(
  sql: Sql,
  clock: Clock = () => new Date(),
): PaymentRailJournal {
  return {
    async read(key) {
      const rows = await sql.query(
        "SELECT value_json FROM tf_v1_payment_rail_journal WHERE key = ?",
        [key],
      );
      const raw = rows[0]?.value_json;
      if (raw === undefined) return null;
      if (typeof raw !== "string") throw new TypeError("Invalid payment rail journal value");
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
        throw new TypeError("Invalid payment rail journal value");
      return parsed as JsonObject;
    },
    async write(key, value) {
      await sql.run(
        "INSERT OR REPLACE INTO tf_v1_payment_rail_journal (key, value_json, updated_at) VALUES (?, ?, ?)",
        [key, JSON.stringify(value), clock().toISOString()],
      );
    },
    async list(prefix) {
      const rows = await sql.query(
        "SELECT key, value_json FROM tf_v1_payment_rail_journal WHERE substr(key, 1, length(?)) = ? ORDER BY key COLLATE BINARY",
        [prefix, prefix],
      );
      return rows.map((row) => {
        if (typeof row.key !== "string" || typeof row.value_json !== "string")
          throw new TypeError("Invalid payment rail journal row");
        const parsed: unknown = JSON.parse(row.value_json);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
          throw new TypeError("Invalid payment rail journal value");
        return { key: row.key, value: parsed as JsonObject };
      });
    },
  };
}

export interface TakoserverOrgWalletRailBridgeOptions {
  readonly sql: Sql;
  readonly clock?: Clock;
  readonly orgBilling: Pick<OrgBilling, "hold" | "readHold" | "capture" | "release">;
  readonly ledger: Pick<Ledger, "fund">;
  readonly pricingRevision: string;
  readonly settlementBufferSeconds?: number;
}

/** Use the authenticated organization Principal; no customer-supplied account selection. */
export function createTakoserverOrgWalletRailDeps(
  options: TakoserverOrgWalletRailBridgeOptions,
): OrgWalletRailDependencies {
  if (!isIdentifier(options.pricingRevision))
    throw new TypeError("Invalid organization wallet pricing revision");
  if (
    options.settlementBufferSeconds !== undefined &&
    (!Number.isSafeInteger(options.settlementBufferSeconds) || options.settlementBufferSeconds < 0)
  )
    throw new TypeError("Invalid organization wallet settlement buffer");

  // OrgBilling allocates ordinary holds from all eligible wallet lots. An
  // escrow capture can only be returned as purchased credit when every source
  // lot was itself purchased, non-expiring credit. Check the precise ledger
  // allocation, including after capture/replay; wallet totals cannot prove it.
  async function qualifiedAllocation(
    organizationId: string,
    reference: string,
    debitType: "hold" | "capture",
    expectedMicros: number,
  ): Promise<boolean> {
    const rows = await options.sql.query(
      `SELECT a.amount_micros, l.kind, l.consumption_class, l.expires_at
       FROM wallet_credit_allocations a
       LEFT JOIN wallet_credit_lots l ON l.org_id = a.org_id AND l.ref = a.lot_ref
       WHERE a.org_id = ? AND a.debit_type = ? AND a.debit_ref = ?`,
      [organizationId, debitType, `org-hold:${reference}`],
    );
    if (!rows.length) return false;
    let total = 0n;
    for (const row of rows) {
      const amount = Number(row.amount_micros);
      if (
        !Number.isSafeInteger(amount) ||
        amount <= 0 ||
        (row.kind !== "direct" && row.kind !== "purchased") ||
        row.consumption_class !== "purchased" ||
        row.expires_at !== null
      )
        return false;
      total += BigInt(amount);
    }
    return total === BigInt(expectedMicros);
  }

  async function qualifiedReceipt(receipt: HoldReceipt): Promise<HoldReceipt> {
    if (receipt.status === "live") {
      if (
        await qualifiedAllocation(
          receipt.organizationId,
          receipt.reference,
          "hold",
          receipt.amountMicros,
        )
      )
        return receipt;
      // A rejected, still-live hold must be returned before the rail sees it.
      // If release loses an ACK, the next read repeats this check and release.
      const released = await options.orgBilling.release(receipt.organizationId, receipt.reference);
      return qualifiedReceipt(released);
    }
    if (
      receipt.status === "captured" &&
      !(await qualifiedAllocation(
        receipt.organizationId,
        receipt.reference,
        "capture",
        receipt.capturedMicros,
      ))
    )
      throw new TypeError("Captured wallet escrow has ineligible source credit");
    return receipt;
  }

  const billing: OrgWalletRailDependencies["billing"] = {
    hold: async (input) => qualifiedReceipt(await options.orgBilling.hold(input)),
    readHold: async (organizationId, reference) =>
      qualifiedReceipt(await options.orgBilling.readHold(organizationId, reference)),
    capture: async (input) => {
      const before = await qualifiedReceipt(
        await options.orgBilling.readHold(input.organizationId, input.reference),
      );
      if (before.status === "released" || before.status === "expired") return before;
      return qualifiedReceipt(await options.orgBilling.capture(input));
    },
    release: (organizationId, reference) => options.orgBilling.release(organizationId, reference),
  };
  return {
    billing,
    journal: createSqlPaymentRailJournal(options.sql, options.clock),
    pricingRevision: options.pricingRevision,
    ...(options.settlementBufferSeconds !== undefined && {
      settlementBufferSeconds: options.settlementBufferSeconds,
    }),
    organizationId: organizationIdFromPrincipal,
    async credit({ organizationId, amountMicros, idempotencyKey }) {
      if (!isIdentifier(organizationId) || !Number.isSafeInteger(amountMicros) || amountMicros <= 0)
        throw new TypeError("Invalid organization wallet escrow credit");
      await options.ledger.fund({
        organizationId,
        fundingRef: creditFundingRef("escrow", idempotencyKey),
        amountMicros,
        kind: "purchased",
        consumptionClass: "purchased",
      });
    },
  };
}

export interface TakoserverStripeCheckoutRailBridgeOptions {
  readonly sql: Sql;
  readonly clock?: Clock;
  readonly ledger: Pick<Ledger, "fund">;
  readonly stripe: StripeCheckoutClient;
  readonly successUrl: string;
  readonly cancelUrl: string;
}

/** Only an explicitly supplied, authoritative Checkout client enables this rail. */
export function createTakoserverStripeCheckoutRailDeps(
  options: TakoserverStripeCheckoutRailBridgeOptions,
): StripeCheckoutRailDependencies {
  if (!isSafeBrowserUrl(options.successUrl) || !isSafeBrowserUrl(options.cancelUrl))
    throw new TypeError("Invalid Stripe Checkout return URL");
  return {
    stripe: options.stripe,
    journal: createSqlPaymentRailJournal(options.sql, options.clock),
    organizationId: organizationIdFromPrincipal,
    successUrl: options.successUrl,
    cancelUrl: options.cancelUrl,
    async credit({ organizationId, amount, idempotencyKey }) {
      if (!isIdentifier(organizationId)) throw new TypeError("Invalid Stripe credit organization");
      const scaled = parseAllowanceAmount(amount);
      if (scaled === 0n || scaled % 100n !== 0n || scaled / 100n > BigInt(Number.MAX_SAFE_INTEGER))
        throw new TypeError("Stripe credit must be exact, positive USD micros");
      await options.ledger.fund({
        organizationId,
        fundingRef: creditFundingRef("stripe", idempotencyKey),
        amountMicros: Number(scaled / 100n),
        kind: "purchased",
        consumptionClass: "purchased",
      });
    },
  };
}
