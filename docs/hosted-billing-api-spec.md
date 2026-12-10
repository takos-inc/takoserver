# Hosted Billing API Specification

Takoserver owns organization wallet balances, USD-micros holds/settlement, free monthly allowances, subscription/top-up Stripe settlement, and Takoform v1 Org Wallet settlement profiles. Exact wire routes and schemas are defined in [`src/route-table.ts`](../src/route-table.ts), [`src/control.ts`](../src/control.ts), and [`openapi/takoserver.openapi.json`](../openapi/takoserver.openapi.json).

## Money, Plans, and Free Tier

- **Unit:** Integer **USD micros** (`1 USD = 1,000,000 micros`, `1 cent = 10,000 micros`). Public amount fields (`amountMicros`, `settledMicros`, `heldMicros`, `availableMicros`) are canonical non-negative decimal integer strings; ledger deltas (`settledDeltaMicros`, `heldDeltaMicros`) permit signed integers without `-0`. Stripe cash amounts (`amountMinor`) remain integer cents converted via checked multiplication. See [org-billing-micros.md](org-billing-micros.md).
- **Takoform v1 Settlement Profile:** Payment method URL `https://takoserver.com/payment-methods/org-wallet/1.0.0`, `taxMode: exclusive`, 86,400s exit grace.
- **Allowances:**
  - `utc-month` window: automatically rolls over each UTC calendar month and draws from the personal organization's **$1.50/month (`1500000` micros) free credit** (no credit card required) before purchased credit.
  - `standing` window: draws strictly from purchased balance.

| Plan / Funding | Monthly Cash | Included Consumption |
| --- | --- | --- |
| Free (personal org) | $0 (no credit card required) | `1500000` micros ($1.50 / UTC month) |
| Paid tiers (operator-configured) | Configured Stripe Price (cents) | Configured monthly micros grant for verified invoice service period |
| Top-up (`POST /v1/organizations/{id}/wallet/checkout`) | Bounded user-selected cents | Exact `amountMinor * 10000` micros (does not reset monthly) |

Paid plans and wallet top-ups are enabled only when explicitly configured by the operator. Postpaid remains disabled.

## Lot Priority & Accounting Invariants

- **Consumption order:** Eligible free allowance -> subscription included credit -> purchased credit, ordered by earliest expiry and stable creation/reference ties within each class. Free credit does not stack with active paid subscription coverage.
- **Holds & capture:** Every priced hold requires a TTL; capture is bounded by `captureMicros = min(actualMicros, originalHoldMicros)` and releases any remainder in the same atomic SQL batch.
- **Usage pricing:** Exact rational quantities/rates are accumulated per closed measurement window and quantized once to integer micros (never rounded per request).

## Ownership & Authorization Scopes

Authenticate and verify the exact organization, active (non-suspended) status, and scope before reading billing rows or parsing request bodies:

| Operation | Route(s) | Required Authority |
| --- | --- | --- |
| Wallet, usage summary, breakdown, limit policy, subscription read | `GET /v1/organizations/{id}/wallet*`, `/payments/subscription` | `wallet:read` API key or owner session |
| Holds, capture, release | Wallet hold routes | `wallet:write` |
| Usage submission / listing | Usage routes | `usage:write` / `usage:read` |
| Subscription & top-up commands, limit policy updates | `POST`/`PATCH .../payments/subscription`, `POST .../wallet/checkout`, `PATCH .../wallet/limit-policy` | `payments:write` or owner session (`wallet:write` cannot authorize card charges) |
| Personal organization creation | `POST /v1/organizations/personal` | Authenticated local principal session only |
| Stripe webhook | `POST /v1/payments/stripe/webhook` | Valid Stripe signature over exact raw bytes + realm verification |
| On-demand reconciliation | `POST /v1/operator/payments/reconcile` | 1-minute operator-signed `payments-reconcile` assertion only |

One organization balance and allowance cover all resources and workspaces owned by that organization. Self-hosted Takoserver deployments maintain independent local wallets and never inherit managed cloud commercial defaults.

## Stripe Delivery, Custody & Reconciliation

- **Idempotent crediting:** Browser checkout return, signed Stripe webhooks (`checkout.session.completed`, `checkout.session.async_payment_succeeded`), and the 5-minute reconcile pass all re-read the session from Stripe with its PaymentIntent/latest charge and credit under the unique reference `stripe:<sessionId>`. Refunded, disputed, wrong-currency, or unknown-organization payments are never credited (`takoserver.stripe.uncredited_payments` log).
- **Webhook deduplication:** Every delivery is deduplicated by Stripe event ID in `stripe_events`.
- **Customer custody:** Internal `createStripeCustomerCustody()` ensures at most one Stripe Customer binding per organization without abandoning an in-flight Customer creation command.

## Canonical TEST Entry Selection

Both Bun and Worker entries activate the full canonical Stripe TEST billing lane only when `TAKOSERVER_HOSTED_BILLING=canonical-test` together with:
- `TAKOSERVER_STRIPE_MODE=test` (LIVE is refused by this selector)
- `TAKOSERVER_BILLING_CONFIG` & `TAKOSERVER_HOSTED_PRICING` (matching published tariff, Checkout bounds, and paid Price IDs)
- `TAKOSERVER_HOSTED_BILLING_ACCOUNT_ID` & `TAKOSERVER_HOSTED_BILLING_AUTHORITY` (verified against Stripe account and D1 financial realm pin)
- `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `TAKOSERVER_CONSOLE_ORIGIN`, and complete micros schema (`0094`+)

Missing or mismatched inputs fail startup closed without mutating realms or inventing prices.
