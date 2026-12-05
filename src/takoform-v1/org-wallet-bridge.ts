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

function prefixExclusiveUpperBound(prefix: string): string | null {
  const scalars = Array.from(prefix);
  for (let i = scalars.length - 1; i >= 0; i -= 1) {
    const cp = scalars[i]?.codePointAt(0);
    if (cp === undefined) continue;
    if (cp < 0x10ffff) {
      // UTF-8 byte order matches Unicode scalar order, skipping UTF-16 surrogates U+D800..U+DFFF.
      const next = cp === 0xd7ff ? 0xe000 : cp + 1;
      return scalars.slice(0, i).join("") + String.fromCodePoint(next);
    }
  }
  return null;
}

function prefixClause(prefix: string): {
  readonly sql: string;
  readonly params: readonly string[];
} {
  if (!prefix) return { sql: "1=1", params: [] };
  const upper = prefixExclusiveUpperBound(prefix);
  if (upper === null) return { sql: "key >= ?", params: [prefix] };
  return { sql: "key >= ? AND key < ?", params: [prefix, upper] };
}

/** The v1 schema must be applied before a journal is used. */
export function createSqlPaymentRailJournal(
  sql: Sql,
  clock: Clock = () => new Date(),
): PaymentRailJournal {
  const parseRow = (row: Record<string, unknown>) => {
    if (typeof row.key !== "string" || typeof row.value_json !== "string")
      throw new TypeError("Invalid payment rail journal row");
    const parsed: unknown = JSON.parse(row.value_json);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      throw new TypeError("Invalid payment rail journal value");
    return { key: row.key, value: parsed as JsonObject };
  };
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
      const range = prefixClause(prefix);
      const rows = await sql.query(
        `SELECT key, value_json FROM tf_v1_payment_rail_journal WHERE ${range.sql} ORDER BY key COLLATE BINARY`,
        [...range.params],
      );
      return rows.map(parseRow);
    },
    async unresolvedEscrow(prefix, limit) {
      const range = prefixClause(prefix);
      const rows = await sql.query(
        `SELECT key, value_json FROM tf_v1_payment_rail_journal
         WHERE ${range.sql}
           AND json_extract(value_json, '$.mode') = 'escrow'
           AND json_extract(value_json, '$.kind') IN ('open', 'fund')
           AND json_type(value_json, '$.terminalDetail') IS NULL
           AND json_type(value_json, '$.capturedMicros') IS NULL
         ORDER BY key COLLATE BINARY LIMIT ?`,
        [...range.params, limit],
      );
      return rows.map(parseRow);
    },
    async resolveEscrow(key, capturedMicros) {
      if (!Number.isSafeInteger(capturedMicros) || capturedMicros < 0)
        throw new TypeError("Invalid captured escrow amount");
      await sql.run(
        `UPDATE tf_v1_payment_rail_journal
         SET value_json = json_set(value_json, '$.capturedMicros', ?), updated_at = ?
         WHERE key = ? AND json_extract(value_json, '$.mode') = 'escrow'
           AND json_extract(value_json, '$.kind') IN ('open', 'fund')
           AND json_type(value_json, '$.capturedMicros') IS NULL`,
        [capturedMicros, clock().toISOString(), key],
      );
    },
    async summarizeEscrow(prefix, summaryKey) {
      const range = prefixClause(prefix);
      // Recompute and persist in one statement. Concurrent close attempts
      // cannot overwrite a newer snapshot with an older application result.
      // Split each safe integer into limbs before SUM to avoid normal wallet
      // totals overflowing SQLite's signed integer aggregate.
      const { rows } = await sql.run(
        `INSERT INTO tf_v1_payment_rail_journal (key, value_json, updated_at)
         WITH totals AS (
           SELECT SUM(CASE WHEN json_type(value_json, '$.capturedMicros') IS NULL THEN 1 ELSE 0 END) AS unresolved,
                  SUM(CASE WHEN json_type(value_json, '$.capturedMicros') IS NOT NULL
                            AND (json_type(value_json, '$.capturedMicros') <> 'integer'
                              OR json_extract(value_json, '$.capturedMicros') < 0
                              OR json_extract(value_json, '$.capturedMicros') > 9007199254740991)
                           THEN 1 ELSE 0 END) AS invalid,
                  SUM(CAST(json_extract(value_json, '$.capturedMicros') AS INTEGER) / 1000000) AS high,
                  SUM(CAST(json_extract(value_json, '$.capturedMicros') AS INTEGER) % 1000000) AS low
           FROM tf_v1_payment_rail_journal
           WHERE ${range.sql}
             AND json_extract(value_json, '$.mode') = 'escrow'
             AND json_extract(value_json, '$.kind') IN ('open', 'fund')
             AND json_type(value_json, '$.terminalDetail') IS NULL
         )
         SELECT ?, json_object(
           'kind', 'escrow-summary',
           'depositsMicros', CASE WHEN COALESCE(high, 0) = 0 AND COALESCE(low, 0) = 0 THEN '0'
             ELSE CAST(COALESCE(high, 0) + COALESCE(low, 0) / 1000000 AS TEXT)
                  || printf('%06d', COALESCE(low, 0) % 1000000) END,
           'unresolvedCount', COALESCE(unresolved, 0),
           'invalidCount', COALESCE(invalid, 0)), ?
         FROM totals WHERE 1
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
         RETURNING value_json`,
        [...range.params, summaryKey, clock().toISOString()],
      );
      const raw = rows[0]?.value_json;
      if (typeof raw !== "string") throw new TypeError("Missing escrow summary");
      const summary: unknown = JSON.parse(raw);
      if (typeof summary !== "object" || summary === null || Array.isArray(summary))
        throw new TypeError("Invalid escrow summary");
      const row = summary as Record<string, unknown>;
      if (row.kind !== "escrow-summary" || row.invalidCount !== 0)
        throw new TypeError("Invalid captured escrow journal amount");
      const unresolvedCount = Number(row.unresolvedCount);
      if (!Number.isSafeInteger(unresolvedCount) || unresolvedCount < 0)
        throw new TypeError("Invalid unresolved escrow count");
      if (typeof row.depositsMicros !== "string" || !/^\d+$/.test(row.depositsMicros))
        throw new TypeError("Invalid escrow summary amount");
      const depositsMicros = BigInt(row.depositsMicros).toString();
      return { depositsMicros, unresolvedCount };
    },
    async listWalletHolds(prefix) {
      const range = prefixClause(prefix);
      const rows = await sql.query(
        `SELECT key, value_json FROM tf_v1_payment_rail_journal
         WHERE ${range.sql}
           AND json_extract(value_json, '$.kind') IN ('open', 'fund')
           AND json_type(value_json, '$.terminalDetail') IS NULL
           AND COALESCE(json_extract(value_json, '$.mode'), 'hold') <> 'escrow'
         ORDER BY key COLLATE BINARY`,
        [...range.params],
      );
      return rows.map(parseRow);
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
