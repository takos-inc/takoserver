# Japanese `/account` page

`src/billing/account-page.ts` exports `createAccountPage(options): (request: Request) => Promise<Response>`. It serves a responsive, JavaScript-free account page. It calls only the public account API described in [account-api.md](account-api.md). The page does not import the billing ledger, collect payments, create measurements, or invoke runtime authorization.

## Host composition

Provide these values from the operator's verified server session:

- `pageUrl`: the exact browser URL, such as `https://host.example/account`.
- `apiBaseUrl`: the public account API root, such as `https://host.example/api/v1`.
- `authenticate(request)`: either `null`, `{ audience: "web", organizationLabel, csrfToken, paymentMethod: { id, label } | null, fundingPath?, paymentMethodPath? }`, or `{ audience: "mobile-read", organizationLabel }`. The organization label and payment label are display text; `paymentMethod.id` is the already registered, eligible method's opaque ID. Optional `fundingPath` is an operator-configured local absolute path such as `/account/funding`; the page accepts only a same-origin path made from safe URL path characters and never adds a query string. The optional `paymentMethodPath` is allowed only for USD `threshold-v1`, must be exactly `/account/payment-method`, and cannot be combined with `fundingPath`. It is a link to an operator-managed same-origin route; this page does not implement registration or receive payment credentials. Do not provide an external purchase URL or put user data in either path. The CSRF token is unique to the server-held browser session. Do not derive audience, organization, or method from a form or an asserted device header.
- `apiFetch(apiRequest, browserRequest)`: a local bridge into `createAccountApi`. The host forwards the verified browser session or read-only credential from `browserRequest` to the API. The page never reads or renders that credential. Configure the page origin in the API's `webOrigins` if the origins differ.
- Optional `onUnauthenticated(request)` to redirect to the operator's login entry. The page adds `no-store` and `no-referrer` to its response.

The host must supply authentication, session rotation, a server-held CSRF token, an eligible registered payment method and its safe label, and any gateway request rate limit. No payment registration or processor flow is present in this page. For USD `threshold-v1`, `paymentMethodPath` can provide one registration link before an available checkout, a separate recovery link after a failed or action-required payment, or a quiet review link for an already registered method. The link itself does not register a method, prove payment, or activate a service; returning to this page never changes billing state. The optional local `fundingPath` is a navigation link only; it does not claim that a payment method was registered or money was added. Render the page only in an ordinary browser context authorized for purchasing. The `mobile-read` audience gets status and usage only, with no purchase forms, scripts, funding links, payment-method links, or order lookup. Service bearer credentials do not render the page.

## User flow

New USD `threshold-v1` prices come from the Host API. Even before a payment method is registered, `/account/status.collection` lets the Web page show the monthly base and the configured threshold. A quote fixes the base, threshold, all selected rates, monthly total cap, and payment method in the order. The Web page accepts a cap in whole cents at or above the base; a runtime order needs positive headroom. Approval begins collection of the first base payment. While the order is `collecting` or `payment-failed`, it remains inactive and the page does not offer another approval. It becomes active only after payment succeeds. The page never embeds an official price or selects a Provider for the operator.

After activation, the USD summary separates the current period's base paid, usage collected, usage uncollected, and payment pending. It shows recent collection attempts and their paid, pending, failed, or additional-confirmation status. The monthly headroom continues to include the base, all settled usage, and outstanding reservations; intermediate collection does not increase it. Amounts from the API retain eight decimal places when needed, including the hundredths of a micro USD returned by `/account/usage`. The displayed storage rate for the `state-86400000000000-byte-ms` unit is derived from the server rate as its equivalent for 1 GB over 30 days. The Runner minute price is likewise taken from the server rate. No cost or margin data appears in customer HTML.

Existing USD minimum agreements, JPY wallet purchase, balance, funding, cancellation, and mobile read-only access retain their own behavior. New USD orders show no minimum adjustment or manual top-up prompt. The page checks the server's mode, monetary precision, collection history, and usage breakdown before rendering purchase controls; invalid data produces an unavailable page instead of an approval form.

The page shows the organization's shared wallet when the public status contains one, followed by its projected total and monthly cap, management/runtime usage, and app usage. A JPY-configured status includes its monthly base price, paid balance, reserved amount, available amount, deficit, funding expiry, and suspension state even before a service is enrolled. The page does not assume JPY for a status without this wallet; that preserves the existing USD contract. The JPY monthly cap input accepts whole yen, includes the monthly base, and cannot be lower than the base. When one or both services are selected, the same organization pays the monthly base once for the period; Takosumi management incurs it even when no Runner runs. Runtime allowance is shown as the positive amount remaining after the base. A pending order is not presented as activated when the wallet is suspended, short of the base, in deficit, or past its funded-through instant. Existing USD agreement amounts and approved order history continue to use USD.

A collapsible JPY history shows at most six confirmed statements and six
funding entries on Web and mobile. The page validates the date ranges,
amounts and totals, shows released holds separately, and never counts a
deposit or reversal as usage. The approval screen discloses the recurring
base debit, insufficient-balance pause and absence of automatic card top-ups.

An authorized Web user may select only currently inactive services and enter the cap in the configured currency. A quote creates a pending order and redirects to `?order={id}`. The query lets the same user reopen the order after closing the page. The order screen displays the selected services, currency-specific unit prices, tax mode, monthly base or legacy minimum, total cap, runtime allowance, method label, and expiry before an explicit confirmation checkbox and approval POST. The page echoes the full terms to the public approval API. It never calls `/account/runtime-authorization`; that route is for trusted service clients.

For an existing agreement the page checks the purchase-only checkout context before showing or submitting a quote. It presents the session's eligible method only when it matches the retained method currently allowed by Takoserver. Otherwise it asks the buyer to review the previous payment method and does not offer an impossible quote. `/account/status` continues to omit the method ID. After a lost quote redirect, a fresh browser session for the same actor and organization can reopen the latest valid standalone quote on a plain GET. The explicit `?order=` link still takes precedence. Hosted Workspace orders have their own scope. A billing member without write access sees usage only. An unavailable retained method also suppresses approval of a pending order.

The runtime section shows explicitly when a new JPY order permits restoring
prior settled runtime spend in later periods. No replenishment is authorized
by the monthly base alone, a wallet deposit or an account read. Earlier JPY
orders without this term retain their fixed cumulative cap.

The review displays the [full price table](account-api.md#which-prices-the-customer-approves) for each selected service. Identical components on the same Form with the same precision share one visible price table. Every applicable Offering ID and revision appears next to that table. Approval still submits the ungrouped original order. Legacy orders retain both original reference prices with unselected services identified. Unapproved legacy quotes can be replaced from the quote form. An approved order can be reopened without a second purchase.

Each active service has its own cancellation card. The warning names what continues, states that connection removal and data deletion are separate, and requires a confirmation checkbox. Cancellation sends one service and a replay key to the public API. Retrying the same submitted form uses the same key and returns the same result. The page redirects back to current status after success; it does not trust a query string to assert that a purchase or cancellation succeeded.

All POSTs require the exact page `Origin`, a bounded UTF-8 form, and the session's CSRF token. Service choices, amounts, IDs, and actions are validated server-side; the API rechecks organization permissions and price/payment state in its own transaction. The HTML escapes all labels and API strings, has no executable script, uses a restrictive CSP, and sends `Cache-Control: no-store` and `Referrer-Policy: no-referrer`.

Local tests cover Web quote/approve/replay, selected-service cancellation, USD compatibility, JPY base and shared-wallet display, funding-link containment, blocked activation on insufficient funds, runtime cap display, unsafe labels, invalid forms, and the mobile read-only branch. They do not prove a real IdP session, payment eligibility, browser store policy, or production serving.

A payment reversal can leave a deficit even after the last hold settles.
The page keeps the wallet state and cancellation controls visible during
review and shows zero spendable funds until the issuer clears the suspension.
