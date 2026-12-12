# Account checkout HTTP API

This is the public Takoserver account API for Takosumi Hosted and Takoserver's own `/account` UI. It is separate from Takoform v1. Prices and payment-method eligibility come from the operator's trusted checkout configuration. This API does not collect payments, receive processor callbacks, create measurements, or call deployment controls.

The handler is `createAccountApi(options)` from `src/billing/http.ts`. It returns a `(request: Request) => Promise<Response>` for composition at the configured `baseUrl`. All paths below are relative to `baseUrl`. For example, `https://host.example/api/v1` serves `GET https://host.example/api/v1/account/status`.

## Authentication and browser protection

The required `authenticate(request)` callback returns a verified `Principal` and a server-decided audience. It must validate a server-held browser session or non-cookie bearer credential. Request JSON, query parameters, `Origin`, and an asserted device header cannot choose the organization or audience.

| Audience returned by server auth | Credential | Allowed operations |
| --- | --- | --- |
| `web` | Cookie session plus server-held CSRF token | Read and purchase actions |
| `service` | Bearer credential, with no Cookie header | Read and purchase actions |
| `mobile-read` | Bearer credential, with no Cookie header | Status and usage only |

Web mutations require an exact `Origin` in `webOrigins` (or the API origin) and an `X-CSRF-Token` matching the nonempty, server-held session token. The API never accepts a client-provided organization or audience field. Cross-origin responses allow credentials only for explicitly configured origins and carry `Vary: Origin`; preflight permits only the documented methods and headers. Responses use `Cache-Control: no-store`. Browser session creation, issuing the CSRF token to the authenticated page, bearer validation, and any gateway rate limiting remain the responsibility of the operator integration. Mobile clients must not expose these purchase routes or link into purchase UI until store distribution conditions are separately verified.

## Routes

Every response is JSON. JSON writes require `Content-Type: application/json`, a single object body, exact documented members, and at most 16 KiB by default. Unknown members are rejected. Monetary values are nonnegative integer micro-USD; a maximum must be positive. `Idempotency-Key` is 16–128 identifier characters (`A–Z`, `a–z`, `0–9`, `.`, `_`, `-`) and is scoped to the authenticated organization.

| Method and path | Request | Result |
| --- | --- | --- |
| `GET /account/status` | No body | Current active management/runtime services, consent limit, and billing anchor. The payment-method ID is omitted. A new account shows `consent: null` and both services inactive. |
| `GET /account/runtime-authorization` | Trusted service bearer, no browser origin | A current grant with `hostOrigin`, `principal`, `id`, `asset`, `method`, `maximumAmount` and `chargeAllowed: true`. Missing or inactive grants return 404. Browser and mobile callers get 403. |
| `GET /account/usage` | No body | Current period, as-of time, settled and reserved totals, projected total, minimum adjustment, management/runtime breakdown, and runtime app breakdown. This is a local organization snapshot; it does not trigger measurement or processor action. |
| `POST /account/quotes` | `Idempotency-Key`; `{ "services": ["management", "runtime"], "maximumMicros": 10000000, "paymentMethodId": "..." }` | `201` with a pending order, explicit terms, and consent. The request creates no paid service. Exact replay returns the same order; changed payload under the same key fails. Only selected services can later activate. |
| `GET /account/orders/{id}` | No body | Pending, expired, or approved order and current active services. This is the resume/readback path after a closed page or lost response, provided the order ID was retained. |
| `POST /account/orders/{id}/approve` | `{ "orderId": "...", "accepted": true, "services": [...], "terms": {...}, "consent": {...} }` | `200` with approved status. The body must echo the exact quoted services, prices, tax mode, currency, minimum, maximum, and payment method. Checkout rechecks current membership, payment method, price version, expiry, and account revision inside the organization transaction. An identical retry returns the same approval. |
| `POST /account/cancellations` | `Idempotency-Key`; `{ "service": "management" }` or `{ "service": "runtime" }` | `200` with the stopped service and time. Only that service stops; data deletion and connection removal are separate actions. Exact replay returns the same result; reusing the key for the other service conflicts. |

The account UI should show both services, the shared minimum and maximum, and the remaining service before asking the user to approve or cancel. The approved purchase is the only action here that starts a service. A quote, login, account read, or mobile read never creates a paid contract. Both services in one organization share one minimum and one limit. An existing service is not silently repurchased when adding the other.

## Boundaries

The handler only calls `SubscriptionCheckout` and the ledger's read-only `usageBreakdown`; it has no payment rail, measurement, reservation, invoice close, or operator mutation route. Authorization is checked again by those domain methods in the organization's Store transaction. An authenticated member in another organization cannot see or approve this organization's order. The checkout order and cancellation IDs are durable replay keys. HTTP, local test, and static bundle checks do not establish payment-provider custody, real pricing, mobile store approval, or production readiness.

## Delegating the approved spending limit

For a runtime purchase, configure `runtime` with a canonical HTTPS Host origin, a published standing, autonomous postpaid method and the same Settlement instance used by the Host. The quote includes `terms.runtimeAllowance`. Its `maximumAmount` is a USD decimal string, inside the shared monthly maximum. Display the method, currency and cap with the proposed services and echo the exact terms. The origin is pinned to the order on the server. A management-only order carries no delegation.

The operator's synchronous `backingConfirmed` reads trusted approval evidence for this organization, payment method, order and amount. Recheck it for approval and delegation. Network calls belong outside these transactions. Activation, opening the allowance and recording the receipt commit together. Failure rolls all three back. An exact retry returns the original order and the current services. The authorized service reads the active binding after approval and the consuming Host checks each use. Never copy an ID from a browser field. A plan without this adapter grants no allowance.

Cancelling management preserves the runtime grant. Cancelling runtime removes the current binding and starts closing the associated allowance. The operator must finish metering and settle outstanding amounts separately. Replaying a prior approval cannot restore the binding. Period close preserves cumulative charges and the lifetime ceiling. Any increase requires separate explicit approval. The read route refuses a changed ceiling until it has been authorized and bound again.
