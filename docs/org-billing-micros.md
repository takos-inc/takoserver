# Organization Billing: USD-Micros Model and Migration Boundary

Takoserver accounts for organization wallet balances, credit lots, allocations, holds, and usage debits in integer **USD micros** (`1 USD = 1,000,000 micros`, `1 cent = 10,000 micros`). Commercial Stripe payment fields (`amountMinor`) remain integer cents and convert to micros via checked multiplication at ledger boundaries.

## Money Representation & Accounting Invariants

- **Public fields:** Canonical decimal strings (`amountMicros`, `settledMicros`, `heldMicros`, `availableMicros`). Signed deltas (`settledDeltaMicros`, `heldDeltaMicros`) exclude `-0`. Internal values stay within JS safe integers; measured usage uses exact BigInt rationals quantized once at settlement (`captureMicros = min(actualMicros, originalHoldMicros)`).
- **Legacy unit isolation:** Historical `usage_events.amount_micros` from migration `0018` represents **microcents** (`microcent-v1`) and is never silently reinterpreted as USD micros.
- **Lot consumption priority:** Eligible free allowance -> subscription credit -> purchased credit, ordered by earliest expiry and stable creation/reference ties within each class. Postpaid is not a wallet lot and remains disabled.
- **Atomic settlement:** Each meter fold claims exact pending rows and commits its lot allocation/debit in one atomic SQL batch. Concurrent claims or failed allocations roll back cleanly; lost acknowledgements never create duplicate debits.
- **AI & Stripe interop:** AI prices remain cents per million tokens quantized once per completion (`usd-micros-v2`). Legacy completed AI receipts replay read-only after exact organization/fingerprint checks; legacy pending/staged receipts cannot enter the new writer epoch.

## Forward Migrations (`0093` / `0094`) and Startup Guard

- [`0093_wallet_credit_classification_proofs.sql`](../migrations/0093_wallet_credit_classification_proofs.sql) adds the classification evidence table for operator-reviewed provenance/disposition of legacy `direct` and `plan-included` credits without converting money.
- [`0094_wallet_usd_micros.sql`](../migrations/0094_wallet_usd_micros.sql) runs only with stopped money writers, protected preimages, exact classification evidence, and independent review. In one transaction it refuses live holds, pending usage/settlement, unresolved Stripe events, or legacy AI work; verifies conservation and safe bounds; preserves immutable preimages; multiplies cents by `10,000`; and freezes historical receipt fingerprints and legacy units.
- **Bun startup refusal (`src/migrate-sqlite.ts`):** Startup refuses any pre-cutover billing history before its first write (including a prepared `0093` database) and repeats the check under the write lock, with no bypass flag. Fresh local databases and never-billed predecessors initialize the micros schema directly.
- **Worker publication boundary:** Normal Cloudflare Worker publication requires the complete micros schema and selected-mode Stripe realm pin even when billing options are disabled. Monetary schema conversion is not reversible by redeploying an older cents binary — never reset balances or fabricate a schema checkpoint to force startup.
