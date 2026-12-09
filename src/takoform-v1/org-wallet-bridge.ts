/** Takoserver-owned storage and wallet authority for the portable v1 rail. */
import {
  type BillingConfig,
  parseBillingConfig,
  selectCurrentBillingConfig,
} from "../billing-config.ts";
import type { Ledger } from "../ledger.ts";
import { minorToMicros } from "../money.ts";
import type { HoldReceipt, OrgBilling } from "../org-billing.ts";
import { type Clock, type JsonObject, type Sql, SqlError } from "../ports.ts";
import { parseAllowanceAmount } from "./money.ts";
import {
  type EscrowCreditSlice,
  type EscrowCreditSliceAggregate,
  isCanonicalIsoDateTime,
  isValidEscrowCreditSliceClassification,
  type OrgWalletRailDependencies,
  type PaymentRailJournal,
  type StripeCheckoutClient,
  type StripeCheckoutRailDependencies,
} from "./payment-rails.ts";
import type { FreeTierMonthlyRolloverProvider } from "./settlement-engine.ts";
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
  const parseValueJson = (raw: unknown): JsonObject => {
    if (typeof raw !== "string") throw new TypeError("Invalid payment rail journal value");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      throw new TypeError("Invalid payment rail journal value");
    return parsed as JsonObject;
  };
  const parseRow = (row: Record<string, unknown>) => {
    if (typeof row.key !== "string") throw new TypeError("Invalid payment rail journal row");
    return { key: row.key, value: parseValueJson(row.value_json) };
  };
  return {
    async read(key) {
      const rows = await sql.query(
        "SELECT value_json FROM tf_v1_payment_rail_journal WHERE key = ?",
        [key],
      );
      const raw = rows[0]?.value_json;
      if (raw === undefined) return null;
      return parseValueJson(raw);
    },
    async write(key, value) {
      await sql.run(
        "INSERT OR REPLACE INTO tf_v1_payment_rail_journal (key, value_json, updated_at) VALUES (?, ?, ?)",
        [key, JSON.stringify(value), clock().toISOString()],
      );
    },
    async writeIfAbsent(key, value) {
      const [, selected] = await sql.batch([
        {
          sql: "INSERT OR IGNORE INTO tf_v1_payment_rail_journal (key, value_json, updated_at) VALUES (?, ?, ?)",
          params: [key, JSON.stringify(value), clock().toISOString()],
        },
        {
          sql: "SELECT value_json FROM tf_v1_payment_rail_journal WHERE key = ?",
          params: [key],
        },
      ]);
      return parseValueJson(selected?.rows[0]?.value_json);
    },
    async freezeClosePlan(key, candidateRecord, refundPlan) {
      const nowIso = clock().toISOString();
      const [, , selected] = await sql.batch([
        {
          sql: "INSERT OR IGNORE INTO tf_v1_payment_rail_journal (key, value_json, updated_at) VALUES (?, ?, ?)",
          params: [key, JSON.stringify(candidateRecord), nowIso],
        },
        {
          sql: `UPDATE tf_v1_payment_rail_journal
                SET value_json = json_set(value_json, '$.refundPlan', json(?)), updated_at = ?
                WHERE key = ?
                  AND json_extract(value_json, '$.kind') = 'close'
                  AND json_extract(value_json, '$.status') <> 'confirmed'
                  AND json_type(value_json, '$.refundPlan') IS NULL`,
          params: [JSON.stringify(refundPlan), nowIso, key],
        },
        {
          sql: "SELECT value_json FROM tf_v1_payment_rail_journal WHERE key = ?",
          params: [key],
        },
      ]);
      return parseValueJson(selected?.rows[0]?.value_json);
    },
    async confirmClose(key, confirmedRecord) {
      const nowIso = clock().toISOString();
      const [, , selected] = await sql.batch([
        {
          sql: "INSERT OR IGNORE INTO tf_v1_payment_rail_journal (key, value_json, updated_at) VALUES (?, ?, ?)",
          params: [key, JSON.stringify(confirmedRecord), nowIso],
        },
        {
          sql: `UPDATE tf_v1_payment_rail_journal
                SET value_json = ?, updated_at = ?
                WHERE key = ?
                  AND json_extract(value_json, '$.kind') = 'close'
                  AND json_extract(value_json, '$.status') <> 'confirmed'`,
          params: [JSON.stringify(confirmedRecord), nowIso, key],
        },
        {
          sql: "SELECT value_json FROM tf_v1_payment_rail_journal WHERE key = ?",
          params: [key],
        },
      ]);
      return parseValueJson(selected?.rows[0]?.value_json);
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
    async resolveEscrow(key, capturedMicros, creditSlices) {
      if (!Number.isSafeInteger(capturedMicros) || capturedMicros < 0)
        throw new TypeError("Invalid captured escrow amount");
      const nowIso = clock().toISOString();
      if (creditSlices !== undefined) {
        let sum = 0n;
        for (const slice of creditSlices) {
          if (
            !isValidEscrowCreditSliceClassification(
              slice.kind,
              slice.consumptionClass,
              slice.expiresAt,
            ) ||
            !Number.isSafeInteger(slice.amountMicros) ||
            slice.amountMicros <= 0
          ) {
            throw new TypeError("Invalid captured escrow credit slice");
          }
          sum += BigInt(slice.amountMicros);
        }
        if (sum !== BigInt(capturedMicros)) {
          throw new TypeError("Captured escrow credit slices do not sum to captured amount");
        }
        await sql.run(
          `UPDATE tf_v1_payment_rail_journal
           SET value_json = json_set(value_json, '$.capturedMicros', ?, '$.creditSlices', json(?)), updated_at = ?
           WHERE key = ? AND json_extract(value_json, '$.mode') = 'escrow'
             AND json_extract(value_json, '$.kind') IN ('open', 'fund')
             AND json_type(value_json, '$.capturedMicros') IS NULL`,
          [capturedMicros, JSON.stringify(creditSlices), nowIso, key],
        );
        return;
      }
      await sql.run(
        `UPDATE tf_v1_payment_rail_journal
         SET value_json = json_set(value_json, '$.capturedMicros', ?), updated_at = ?
         WHERE key = ? AND json_extract(value_json, '$.mode') = 'escrow'
           AND json_extract(value_json, '$.kind') IN ('open', 'fund')
           AND json_type(value_json, '$.capturedMicros') IS NULL`,
        [capturedMicros, nowIso, key],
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
    async summarizeEscrowSlices(prefix) {
      const range = prefixClause(prefix);
      const rows = await sql.query(
        `WITH escrow_rows AS (
           SELECT value_json
           FROM tf_v1_payment_rail_journal
           WHERE ${range.sql}
             AND json_extract(value_json, '$.mode') = 'escrow'
             AND json_extract(value_json, '$.kind') IN ('open', 'fund')
             AND json_type(value_json, '$.terminalDetail') IS NULL
             AND json_type(value_json, '$.capturedMicros') IS NOT NULL
             AND CAST(json_extract(value_json, '$.capturedMicros') AS INTEGER) > 0
         ),
         slices AS (
           SELECT
             json_extract(s.value, '$.kind') AS kind,
             json_extract(s.value, '$.consumptionClass') AS consumption_class,
             json_extract(s.value, '$.expiresAt') AS expires_at,
             json_type(s.value, '$.amountMicros') AS amount_type,
             json_extract(s.value, '$.amountMicros') AS amount_raw
           FROM (
             SELECT value_json FROM escrow_rows
             WHERE json_type(value_json, '$.creditSlices') = 'array'
           ) r, json_each(r.value_json, '$.creditSlices') s
           UNION ALL
           SELECT
             'purchased' AS kind,
             'purchased' AS consumption_class,
             NULL AS expires_at,
             json_type(r.value_json, '$.capturedMicros') AS amount_type,
             json_extract(r.value_json, '$.capturedMicros') AS amount_raw
           FROM escrow_rows r
           WHERE json_type(r.value_json, '$.creditSlices') IS NULL
         ),
         grouped AS (
           SELECT
             kind,
             consumption_class,
             expires_at,
             SUM(CASE WHEN amount_type <> 'integer' OR amount_raw <= 0 OR amount_raw > 9007199254740991 THEN 1 ELSE 0 END) AS invalid_count,
             SUM(CAST(amount_raw AS INTEGER) / 1000000) AS high,
             SUM(CAST(amount_raw AS INTEGER) % 1000000) AS low
           FROM slices
           GROUP BY kind, consumption_class, expires_at
         )
         SELECT
           kind,
           consumption_class,
           expires_at,
           invalid_count,
           CASE WHEN COALESCE(high, 0) = 0 AND COALESCE(low, 0) = 0 THEN '0'
             ELSE CAST(COALESCE(high, 0) + COALESCE(low, 0) / 1000000 AS TEXT)
                  || printf('%06d', COALESCE(low, 0) % 1000000) END AS amount_micros
         FROM grouped
         ORDER BY
           CASE consumption_class WHEN 'free' THEN 0 WHEN 'subscription' THEN 1 ELSE 2 END,
           CASE WHEN expires_at IS NULL THEN 1 ELSE 0 END,
           expires_at,
           kind`,
        [...range.params],
      );
      const output: EscrowCreditSliceAggregate[] = [];
      for (const row of rows) {
        if (Number(row.invalid_count) !== 0) {
          throw new TypeError("Invalid escrow credit slice amount");
        }
        const expiresAt = row.expires_at === null ? null : String(row.expires_at);
        if (!isValidEscrowCreditSliceClassification(row.kind, row.consumption_class, expiresAt)) {
          throw new TypeError("Invalid escrow credit slice classification");
        }
        if (typeof row.amount_micros !== "string" || !/^\d+$/u.test(row.amount_micros)) {
          throw new TypeError("Invalid escrow credit slice summary amount");
        }
        const normalized = BigInt(row.amount_micros);
        if (normalized <= 0n) throw new TypeError("Escrow credit slice amount must be positive");
        output.push({
          kind: row.kind as EscrowCreditSlice["kind"],
          consumptionClass: row.consumption_class as EscrowCreditSlice["consumptionClass"],
          expiresAt,
          amountMicros: normalized.toString(),
        });
      }
      return output;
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
  readonly ledger: Pick<Ledger, "fund"> & Partial<Pick<Ledger, "hasFunding">>;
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

  // OrgBilling allocates ordinary holds from all eligible wallet lots.
  // Escrow holds accept non-expiring purchased/direct-purchased lots AND
  // plan-included (`free` / `subscription`) lots whose exact lot provenance
  // (kind, consumptionClass, expiresAt) is recorded so unused credit is never
  // promoted to purchased credit or resurrected past expiry on close.
  // Expiring purchased credit and direct free/subscription credit remain rejected.
  async function readQualifiedAllocation(
    organizationId: string,
    reference: string,
    debitType: "hold" | "capture",
    expectedMicros: number,
  ): Promise<readonly EscrowCreditSlice[] | null> {
    if (!Number.isSafeInteger(expectedMicros) || expectedMicros <= 0) return null;
    const rows = await options.sql.query(
      `SELECT a.amount_micros, l.kind, l.consumption_class, l.expires_at
       FROM wallet_credit_allocations a
       LEFT JOIN wallet_credit_lots l ON l.org_id = a.org_id AND l.ref = a.lot_ref
       WHERE a.org_id = ? AND a.debit_type = ? AND a.debit_ref = ?
       ORDER BY CASE l.consumption_class WHEN 'free' THEN 0 WHEN 'subscription' THEN 1 ELSE 2 END,
         CASE WHEN l.expires_at IS NULL THEN 1 ELSE 0 END, l.expires_at, l.created_at, l.ref`,
      [organizationId, debitType, `org-hold:${reference}`],
    );
    if (!rows.length) return null;
    let total = 0n;
    const grouped = new Map<string, EscrowCreditSlice>();
    for (const row of rows) {
      const amount = Number(row.amount_micros);
      if (!Number.isSafeInteger(amount) || amount <= 0) return null;
      let normalizedKind: EscrowCreditSlice["kind"];
      let consumptionClass: EscrowCreditSlice["consumptionClass"];
      let expiresAt: string | null;
      if (
        (row.kind === "direct" || row.kind === "purchased") &&
        row.consumption_class === "purchased" &&
        row.expires_at === null
      ) {
        normalizedKind = "purchased";
        consumptionClass = "purchased";
        expiresAt = null;
      } else if (
        row.kind === "plan-included" &&
        (row.consumption_class === "free" || row.consumption_class === "subscription") &&
        (row.expires_at === null || isCanonicalIsoDateTime(row.expires_at))
      ) {
        normalizedKind = "plan-included";
        consumptionClass = row.consumption_class;
        expiresAt = row.expires_at === null ? null : String(row.expires_at);
      } else {
        return null;
      }
      total += BigInt(amount);
      const key = `${normalizedKind}\u0000${consumptionClass}\u0000${expiresAt ?? ""}`;
      const existing = grouped.get(key);
      if (existing) {
        const merged = existing.amountMicros + amount;
        if (!Number.isSafeInteger(merged)) return null;
        grouped.set(key, { ...existing, amountMicros: merged });
      } else {
        grouped.set(key, {
          kind: normalizedKind,
          consumptionClass,
          expiresAt,
          amountMicros: amount,
        });
      }
    }
    if (total !== BigInt(expectedMicros)) return null;
    return [...grouped.values()];
  }

  async function qualifiedReceipt(receipt: HoldReceipt): Promise<HoldReceipt> {
    if (receipt.status === "live") {
      if (
        (await readQualifiedAllocation(
          receipt.organizationId,
          receipt.reference,
          "hold",
          receipt.amountMicros,
        )) !== null
      )
        return receipt;
      // A rejected, still-live hold must be returned before the rail sees it.
      // If release loses an ACK, the next read repeats this check and release.
      const released = await options.orgBilling.release(receipt.organizationId, receipt.reference);
      return qualifiedReceipt(released);
    }
    if (
      receipt.status === "captured" &&
      (await readQualifiedAllocation(
        receipt.organizationId,
        receipt.reference,
        "capture",
        receipt.capturedMicros,
      )) === null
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
    ...(options.clock !== undefined && { clock: options.clock }),
    ...(options.settlementBufferSeconds !== undefined && {
      settlementBufferSeconds: options.settlementBufferSeconds,
    }),
    organizationId: organizationIdFromPrincipal,
    async readHoldCreditSlices(organizationId, reference, expectedMicros) {
      if (expectedMicros === 0) return [];
      const slices = await readQualifiedAllocation(
        organizationId,
        reference,
        "hold",
        expectedMicros,
      );
      if (!slices) throw new TypeError("Live wallet hold has ineligible source credit");
      return slices;
    },
    async readCapturedCreditSlices(organizationId, reference, expectedMicros) {
      if (expectedMicros === 0) return [];
      const slices = await readQualifiedAllocation(
        organizationId,
        reference,
        "capture",
        expectedMicros,
      );
      if (!slices) throw new TypeError("Captured wallet escrow has ineligible source credit");
      return slices;
    },
    async credit({
      organizationId,
      amountMicros,
      idempotencyKey,
      kind = "purchased",
      consumptionClass = "purchased",
      expiresAt = null,
    }) {
      if (!isIdentifier(organizationId) || !Number.isSafeInteger(amountMicros) || amountMicros <= 0)
        throw new TypeError("Invalid organization wallet escrow credit");
      if (!isValidEscrowCreditSliceClassification(kind, consumptionClass, expiresAt))
        throw new TypeError("Invalid organization wallet escrow credit classification");
      const fundingRef = creditFundingRef("escrow", idempotencyKey);
      await options.ledger.fund({
        organizationId,
        fundingRef,
        amountMicros,
        kind,
        consumptionClass,
        expiresAt,
      });
      const persisted = options.ledger.hasFunding
        ? await options.ledger.hasFunding({ organizationId, fundingRef })
        : (
            await options.sql.query(
              "SELECT 1 FROM ledger WHERE org_id = ? AND type = 'funding' AND ref = ? LIMIT 1",
              [organizationId, fundingRef],
            )
          ).length === 1;
      return persisted ? amountMicros : 0;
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

export interface TakoserverFreeTierRolloverOptions {
  readonly sql: Sql;
  readonly orgBilling: Pick<OrgBilling, "creditBreakdown">;
  readonly billingConfig: BillingConfig;
}

/**
 * Materializes and bounds current-month free credit for eligible personal
 * organizations during monthly org-wallet Allowance rollover. Never carries
 * over prior-month credit and never exceeds the active monthly `freeIncludedMinor`.
 */
export function createTakoserverFreeTierMonthlyRollover(
  options: TakoserverFreeTierRolloverOptions,
): FreeTierMonthlyRolloverProvider {
  return {
    async ensureCurrentMonthFreeCredit(principal, now) {
      let organizationId: string;
      try {
        organizationId = organizationIdFromPrincipal(principal);
      } catch {
        return null;
      }
      const instant = now.toISOString();
      const month = instant.slice(0, 7);
      const monthStart = `${month}-01T00:00:00.000Z`;
      const nextMonth = new Date(monthStart);
      nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
      const nextMonthIso = nextMonth.toISOString();

      const tariffAt = async (at: string): Promise<BillingConfig | undefined> => {
        let stored: BillingConfig | undefined;
        try {
          const row = (
            await options.sql.query(
              "SELECT config_json FROM org_wallet_pricing_revisions WHERE effective_at <= ? ORDER BY effective_at DESC LIMIT 1",
              [at],
            )
          )[0];
          if (typeof row?.config_json === "string") {
            stored = parseBillingConfig(row.config_json);
          }
        } catch (error) {
          if (!(error instanceof SqlError)) throw error;
        }
        const configured = selectCurrentBillingConfig([options.billingConfig], at);
        if (stored && configured) {
          return stored.effectiveAt >= configured.effectiveAt ? stored : configured;
        }
        return stored ?? configured;
      };

      const monthly = await tariffAt(monthStart);
      const current = await tariffAt(instant);
      const effective =
        (monthly?.freeIncludedMinor ?? 0) === 0 &&
        current?.freeCreditMidMonthActivation === true &&
        current.freeCreditEligibility === "personal-org-only" &&
        current.freeIncludedMinor > 0
          ? current
          : monthly;
      if (
        effective?.freeCreditEligibility !== "personal-org-only" ||
        effective.freeIncludedMinor <= 0
      ) {
        return null;
      }

      const personalRows = await options.sql.query(
        `SELECT p.provider
         FROM personal_organizations po
         JOIN principals p ON p.id = po.principal_id
         WHERE po.org_id = ?
         LIMIT 1`,
        [organizationId],
      );
      const provider = personalRows[0]?.provider;
      if (typeof provider !== "string") return null;
      if (
        effective.freeCreditProviders !== undefined &&
        !(effective.freeCreditProviders as readonly string[]).includes(provider)
      ) {
        return null;
      }

      const maxMonthlyFreeMicros = minorToMicros(effective.freeIncludedMinor);
      const breakdown = await options.orgBilling.creditBreakdown(organizationId);
      const amountMicros = Math.min(breakdown.freeAvailableMicros, maxMonthlyFreeMicros);
      const expiresAt = breakdown.freeExpiresAt;
      if (
        !Number.isSafeInteger(amountMicros) ||
        amountMicros <= 0 ||
        expiresAt === null ||
        !isCanonicalIsoDateTime(expiresAt) ||
        expiresAt <= instant ||
        expiresAt > nextMonthIso
      ) {
        return null;
      }
      return { month, amountMicros, expiresAt };
    },
  };
}
