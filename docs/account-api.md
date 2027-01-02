# Account checkout HTTP API

This is the public Takoserver account API for Takosumi Hosted and Takoserver's own `/account` UI. It is separate from Takoform v1. Prices and payment-method eligibility come from the operator's trusted checkout configuration. This API does not collect payments, receive processor callbacks, create measurements, or call deployment controls.

The handler is `createAccountApi(options)` from `src/billing/http.ts`. It returns a `(request: Request) => Promise<Response>` for composition at the configured `baseUrl`. All paths below are relative to `baseUrl`. For example, `https://host.example/api/v1` serves `GET https://host.example/api/v1/account/status`.

## Authentication and browser protection

The required `authenticate(request)` callback returns a verified `Principal` and a server-decided audience. It must validate a server-held browser session or non-cookie bearer credential. Request JSON, query parameters, `Origin`, and an asserted device header cannot choose the organization or audience.

| Audience returned by server auth | Credential | Allowed operations |
| --- | --- | --- |
| `web` | Cookie session plus server-held CSRF token | Read and purchase actions |
| `service` | Bearer credential, with no Cookie header | Read and purchase actions |
| `mobile-read` | Bearer credential, with no Cookie header | Status, usage and closed USD statements. An origin-free server call may also read the management decision. |

Web mutations require an exact `Origin` in `webOrigins` (or the API origin) and an `X-CSRF-Token` matching the nonempty, server-held session token. The API never accepts a client-provided organization or audience field. Cross-origin responses allow credentials only for explicitly configured origins and carry `Vary: Origin`; preflight permits only the documented methods and headers. Responses use `Cache-Control: no-store`. Browser session creation, issuing the CSRF token to the authenticated page, bearer validation, and any gateway rate limiting remain the responsibility of the operator integration. Mobile clients must not expose these purchase routes or link into purchase UI until store distribution conditions are separately verified.

## Routes

Every response is JSON. JSON writes require `Content-Type: application/json`, a single object body, exact documented members, and at most 16 KiB by default. The exact approval echo may use up to 64 KiB. An explicit `maxRequestBytes` overrides both limits. If the approval would exceed its bound, quoting fails before creating an order. Unknown members are rejected. Monthly amounts are nonnegative integer millionths of the selected currency. For [USD threshold checkout](threshold-billing.md), the monthly maximum, base and recurring threshold are whole cents. For [JPY checkout](yen-contract.md), the monthly maximum and base are whole yen. A maximum must be positive. `Idempotency-Key` is 16–128 identifier characters (`A–Z`, `a–z`, `0–9`, `.`, `_`, `-`) and is scoped to the authenticated organization.

| Method and path | Request | Result |
| --- | --- | --- |
| `GET /account/status` | No body | Current active management/runtime services, consent limit, and billing anchor. The payment-method ID is omitted. A new account shows `consent: null` and both services inactive. |
| `GET /account/checkout-context` | Purchase-authorized Web session or service bearer; no body | Returns `{paymentMethodId, paymentMethodUnavailable, pendingOrderId}`. The retained method ID is returned only when that method is currently usable by this buyer; otherwise it is null and `paymentMethodUnavailable` is true. A new account returns both method fields null/false. The returned pending order ID belongs to a current quote for this organization and actor. Web cookies use the standalone account scope. A service bearer requires a separately verified Workspace scope to discover a pending order. Mobile read credentials are forbidden. This route does not replace or weaken the public `/status` redaction. |
| `GET /account/management-authorization` | Trusted `mobile-read` bearer with no Origin, Cookie, body or parameters | Returns exactly `{organization, management}`. The caller must check the organization and literal boolean. The decision uses current membership, funded period and management interval at the server clock. It grants no spending or runtime rights and never renews a contract. |
| `GET /account/runtime-authorization` | Trusted service bearer, no browser origin | A current grant with `hostOrigin`, `principal`, `id`, `asset`, `method`, `maximumAmount` and `chargeAllowed: true`. Missing or inactive grants return 404. Browser and mobile callers get 403. |
| `GET /account/usage` | No body | Current period, as-of time, settled and reserved totals, projected total, minimum adjustment, management/runtime breakdown, and runtime app breakdown. This is a local organization snapshot; it does not trigger measurement or processor action. |
| `GET /account/statements/{startMs}/{after}` | No body or query. `startMs` is decimal `Date.parse(start)`; `after` is a nonnegative decimal zero-based payment offset. | Closed threshold USD statement and up to 20 applied payments, oldest first. Same billing read authorization as usage, including mobile read. No collection occurs. |
| `POST /account/quotes` | `Idempotency-Key`; `{ "services": ["management", "runtime"], "maximumMicros": 10000000, "paymentMethodId": "..." }` | `201` with a pending order, explicit terms, and consent. The request creates no paid service. Exact replay returns the same order; changed payload under the same key fails. Only selected services can later activate. |
| `GET /account/orders/{id}` | No body | Pending, expired, or approved order and current active services. Scoped orders require the same authenticated actor and originating scope to read or approve. A scoped buyer cannot open an older unscoped pending quote, which should be quoted again. Existing unscoped approved history remains readable under the original organization rules. |
| `POST /account/orders/{id}/approve` | `{ "orderId": "...", "accepted": true, "services": [...], "terms": {...}, "consent": {...} }` | `200` with approved status or a [USD collection state](threshold-billing.md#what-a-buyer-approves) while awaiting initial funding. The body must echo the exact quoted services, prices, tax mode, currency, minimum, maximum, and payment method. Checkout rechecks current membership, payment method, price version, expiry, and account revision inside the organization transaction. An identical retry returns the same approval. |
| `POST /account/cancellations` | `Idempotency-Key`; `{ "service": "management" }` or `{ "service": "runtime" }` | `200` with the stopped service and time. Only that service stops; data deletion and connection removal are separate actions. Exact replay returns the same result; reusing the key for the other service conflicts. |

The account UI should show both services, the shared base or minimum, the maximum and the remaining service before asking the user to approve or cancel. The approved purchase is the only action here that starts a service. A quote, login, account read, or mobile read never creates a paid contract. Both services in one organization share one base or minimum and one limit. An existing service is not silently repurchased when adding the other.

The service authenticator may attach an opaque `checkoutScope` from a verified server-side Workspace selection. The Account API separates these scopes from standalone cookie sessions. Session renewal can recover a new order without knowing its ID. Neither a form nor a query string changes the scope. The quote transaction stores the latest pending order for actor and scope within the organization. A later account GET may read that ID after a lost quote response, including after a client restart. Expired, approved, superseded, changed-price, and changed-revision orders are not auto-restored. A buyer can create a new quote with a new idempotency key while reviewing a pending one. Quote and approval still require their normal explicit steps; this read never approves spending.

### USD threshold collection

[USD collection by confirmed usage](threshold-billing.md) defines the
`collectionMode: "threshold-v1"` discriminator, the `collection` status
summary, eligible new services in `availableServices`, pending and failed
approval states, and the optional remainders
on usage amounts. The price review shows both the monthly base and the
repeating collection threshold. A first payment that is still processing cannot authorize work.
A USD agreement without this discriminator retains its inclusive minimum.

### Reviewing the monthly cap and deposit

A JPY quote shows the total monthly cap and the portion for metered work
after deducting the shared base once. They are limits, not balances.
A management-only quote may have a cap equal to its base. Warn the buyer
before approval that such a cap leaves no room for metered usage or a
runtime subscription. With that cap in force, keep cancellation and
management reactivation available. Do not present a runtime choice that
the Host would reject. Neither a deposit nor restarting changes the cap.

For a pending Web order, show the minimum whole-yen deposit required to
cover the base only when its currency, price and payment method still
match. Subtract available funds after holds, then round the positive
shortfall up to whole yen. A covered period needs no second base. A
reversal deficit has a separate label and cannot authorize a deposit.
The Account API and approval transaction decide whether a service can
start. No mobile purchase flow is added.

### Catalog and organization currency

Before first approval, a Web or service `GET /account/status` can include
`rateCard` for an unstarted USD threshold account. It contains the current
quote terms for exactly `availableServices`, without a runtime allowance,
payment method, reservation or order. A price read never starts service.
The checkout must still obtain a new quote and approve its exact terms.
Mobile reads, paused sales and existing agreements omit the preview.
If the initial rate card cannot be validated or exceeds 65,536 bytes,
the response retains account information with no new offers.

`GET /account/status` uses the approved currency and monthly base while
the customer views, replays or cancels an existing agreement. The optional
`quoteUnavailable: true` flag prevents the UI from offering a new purchase
that the active agreement or wallet cannot accept. The flag is omitted
for normal sales. It gives no authority to change the agreement, and the
issuer rechecks every order in its approval transaction.

A person can confirm a payment before approving a subscription. If that
organization has a JPY wallet and only a USD catalog is configured, the
status includes `quoteUnavailable: true`, `consent: null` and the JPY
wallet with `monthlyBaseMicros: null`. There is no agreed base. Both
services are inactive, the anchor and funded-through time are null, and
there is no reserved spend. The UI still shows the posted balance and
history. A null price never authorizes free work. An approved JPY
agreement always has a positive whole-yen base. An existing USD agreement
does not include a JPY wallet.

### JPY wallet history

The usage snapshot may include `walletHistory` for JPY. When present, this
object contains exactly two arrays. Either can be empty. They are available
to the same billing readers on Web and mobile, including after cancellation.

- `statements` contains up to six closed prepaid periods, newest period first.
  Each row has UTC `start` (inclusive) and `end` (exclusive), `baseMicros`,
  `managementMicros`, `runtimeMicros`, `releasedMicros` and `totalMicros`.
  Total is the base plus the two usage amounts. Released funds were held and
  never spent. A period awaiting final reports has no statement yet.
- `funding` contains up to six confirmed cash entries, newest posting first.
  Each row has `kind` (`deposit` or `reversal`), positive whole-yen
  `amountMicros` and UTC `postedAt`, or null when the posting time is unknown.
  The array records posting order even if the clock moves backward.

This summary contains no processor, payment method, operation, order, or
actor identifiers. It is a partial view. Use the current wallet for available
funds. Neither list infers a balance or renews a contract.

### USD threshold statements

For `collectionMode: "threshold-v1"`, usage includes `thresholdStatements`, an array
of up to six fully closed periods, newest first. It is `[]` when none have
closed. Other collection modes omit the member. Each row has `start`,
`end`, `baseMicros`, `managementAmount`, `runtimeAmount`, `total`, and
`paymentCount`. Times are canonical UTC ISO instants; the amount strings are
canonical USD decimals with up to eight fractional places. A card contract
adds `cardAdjustment` with `minimumMicros`, `thresholdMicros`, `final`,
`subcent` and `belowMinimum`. The last two are canonical USD amounts. Subtract
both from the base plus management and runtime usage to obtain `total`.
Exact-amount contracts omit the adjustment. A period pending final measurement
or payment is absent. See [monthly card settlement](threshold-billing.md#monthly-card-settlement).

The detail route returns exactly `{statement, after, nextAfter, payments}`.
`statement` is the same row. `nextAfter` is the next offset or null. Each
payment contains exactly `sequence`, `kind` (`activation`, `threshold`,
`renewal`, `final`), `settledAt`, `amount`, `appliedAmount`, and `component`
(`base` or `usage`). All allocations are positive and successful. `amount`
is the full payment; `appliedAmount` is the part belonging to this period.
A renewal that settles old usage and the new base appears in each affected
period with the same sequence and its respective applied amount. Neither
route exposes payment method, processor, receipt, or order IDs. Reads never
initiate payment.

An already funded period from before statement indexing may close without a
statement because its earlier payment allocations are unavailable. New
periods index allocations when payment is applied, then seal and reconcile
the statement on close. Existing orders and period closure do not depend on
historical statement availability.

## Which prices the customer approves

`CheckoutOptions.terms(organization)` supplies `currency`, `taxMode`, `minimumMicros`, `priceVersion` and `billingPeriod`. JPY and threshold USD catalogs also supply `monthlyBaseMicros` and set `minimumMicros` to zero. Threshold USD requires `collectionMode` and `thresholdMicros`. An optional `cardMinimumMicros` pins the payment floor and monthly settlement policy in new orders, their consent and the status collection. The operator provides the same local management catalog to `CheckoutOptions.management` and [management metering](management.md). Runtime rates come directly from the configured Settlement domain for the selected payment method. The buyer cannot supply either catalog.

Each new order stores a `terms.rates` object with exactly the selected service keys. An example for a combined order follows. All values are synthetic.

```json
{
  "management": {
    "runner": { "unit": "minute", "unitMicros": 500 },
    "state": { "unit": "MiB-hour", "unitMicros": 50 }
  },
  "runtime": [
    {
      "id": "worker",
      "revision": "r1",
      "form": "https://edge.forms.takoform.com/forms/ModuleWorker/1.0.0/",
      "billingPrecision": 6,
      "components": [
        { "kind": "action", "id": "create", "action": "create", "price": "0.75" },
        { "kind": "metered", "id": "requests", "meter": "https://edge.forms.takoform.com/meters/worker-requests/1.0.0", "unitQuantity": "100000", "unitPrice": "0.00000017" }
      ]
    }
  ]
}
```

A Runner-only catalog emits just `management.runner`. Omission of `management.state` excludes State from metering. Management units have positive integer prices in millionths of the contract currency. The runtime list contains active metered Offerings that accept the selected method, ordered by ID. Components are also ordered by ID. An empty list means no usage-based runtime rates are offered. Preserve `price`, `unitPrice` and `unitQuantity` as their original strings. The interval precision is eight decimal places for threshold USD and six for other contracts. Round up at the quoted precision. A small quoted unit price can therefore have more digits than the amount on the invoice. The optional runtime Allowance remains inside the organization's monthly cap.

For a funded storage meter with confirmed byte-millisecond evidence, apply the
quoted precision once to cumulative usage within the same organization,
resource, component, Offering revision, pinned price and billing period.
Each statement line carries only the change since the preceding measurement.
For example, 250 and 750 byte-milliseconds in two consecutive readings produce
one byte-second in total. A later reading may legitimately add no new rounded
quantity or charge. Intervals without funding or confirmed evidence do not
contribute to that total. A change of billing period or pinned rate starts a
new total. Individual statement quantities retain the 18-digit limit.

Both the review and the approval use the immutable order. Pending orders become ineligible when the account revision or selected terms change. An exact replay of a previously approved order returns its history and current service status, even after cancellation. A replay never starts another service or opens another Allowance. Legacy orders have `terms.prices` in place of `terms.rates`. Retain their original bytes and approval history. A pending legacy order reports `expired`, cannot be approved, and requires a new quote key. A retry with its old key still identifies the original order.

Once all previous service intervals have ended, the organization can request a fresh quote at a different price version. Keep the original minimum or monthly base, maximum, payment method, currency and tax mode. Show all selected rates again. Only exact approval of that new order changes the version and activates the selected services. While either service continues, adding the other requires the existing version. A new approval preserves the billing anniversary, cumulative usage, outstanding reservations and prior orders. Apply the base or inclusive minimum once for the whole billing period. Settle earlier reservations at their original prices.

A newly activated service interval links to the approved order. A new management reservation checks the complete approved set of meters, prices and units. Runtime admission, a change in the paid Offering, and each new metering window check the specific Offering revision, components and Allowance. Open obligations retain their original amounts and rate evidence. A legacy funded meter hold can recover its price from a matching persisted allocation in the same transaction. If the original evidence is missing or inconsistent, leave it for reconciliation. Never grant new billable work based on a legacy interval that lacks a complete rate table. The separate direct-ledger API records its own activation explicitly.

After a lost metering acknowledgment the issuer can read back the same funded window without consulting a replacement rate table. The caller must retain access to the original app, and the exact request, reservation, hold, attribution and interval must still agree. A missing record requires reconciliation. A replay cannot recreate the absent record or increase either budget.

## Boundaries

The handler only calls `SubscriptionCheckout` and the ledger's read-only `usageBreakdown` and `serviceFunded`; it has no payment rail, measurement, reservation, invoice close, or operator mutation route. Authorization is checked again by those domain methods in the organization's Store transaction. An authenticated member in another organization cannot see or approve this organization's order. The checkout order and cancellation IDs are durable replay keys. HTTP, local test, and static bundle checks do not establish payment-provider custody, real pricing, mobile store approval, or production readiness.

## Delegating the approved spending limit

For a runtime purchase, configure `runtime` with a canonical HTTPS Host origin, a published standing, autonomous postpaid method and the same Settlement instance used by the Host. The quote includes `terms.runtimeAllowance`. Its `maximumAmount` is a decimal string in the contract currency. New JPY and threshold USD runtime orders require this grant and exclude the monthly base from its cap. Display the method, currency and cap with the proposed services and echo the exact terms. The origin is pinned to the order on the server. A management-only order carries no delegation.

The operator's synchronous `backingConfirmed` reads trusted approval evidence for this organization, payment method, order and amount. Recheck it for approval and delegation. Network calls belong outside these transactions. Activation, opening the allowance and recording the receipt commit together. Failure rolls all three back. An exact retry returns the original order and the current services. The authorized service reads the active binding after approval and the consuming Host checks each use. Never copy an ID from a browser field. A plan without this adapter grants no allowance.

Cancelling management preserves the runtime grant. Cancelling runtime removes the current binding and starts closing the associated allowance. The operator must finish metering and settle outstanding amounts separately. The Host then closes the allowance by itself, once nothing is held or unbilled and `usageDelayLimitSeconds` have passed since it stopped. Replaying a prior approval cannot restore the binding. Period close preserves cumulative charges and the lifetime ceiling. An
increase needs explicit authorization. An unrecognized ceiling cannot be
used for automatic service or Direct Login.

For the [monthly option](yen-contract.md#optional-monthly-runtime-replenishment),
a JPY runtime quote can include `terms.runtimeAllowance.renewal` with the
single value `monthly-usage-v1`. Display and echo the entire immutable order.
The quoted `maximumAmount` is the initial amount. An active subscription
with this option also returns `runtimeRenewal` on `GET /account/status`.
Its fields are `policy: "monthly-usage-v1"` and `replenishedAmount`, a
canonical nonnegative decimal JPY string with up to six fractional digits.
It is the cumulative confirmed increase, initially `"0"`.
`GET /account/runtime-authorization` returns the same binding ID and the
current cumulative `maximumAmount`. Check that it equals the approved monthly
limit minus base plus the confirmed increase, using exact decimal arithmetic.
Without the option no increase may be inferred. Recheck at the next read if
the snapshots differ during renewal. A canceled grant has no current renewal
status. These reads perform no funding.

### Runner-only subscriptions

An optional `activeRunnerOnly: true` on account status means the active
threshold management order covers Runner time without a State rate. Runtime
can be active independently. The marker comes from the approved order and
is omitted after cancellation or when the order cannot be identified.
Clients must not infer historical prices, access or new sales eligibility
from this display hint.
