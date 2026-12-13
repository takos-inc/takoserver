# Japanese `/account` page

`src/billing/account-page.ts` exports `createAccountPage(options): (request: Request) => Promise<Response>`. It serves a responsive, JavaScript-free account page. It calls only the public account API described in [account-api.md](account-api.md). The page does not import the billing ledger, collect payments, create measurements, or invoke runtime authorization.

## Host composition

Provide these values from the operator's verified server session:

- `pageUrl`: the exact browser URL, such as `https://host.example/account`.
- `apiBaseUrl`: the public account API root, such as `https://host.example/api/v1`.
- `authenticate(request)`: either `null`, `{ audience: "web", organizationLabel, csrfToken, paymentMethod: { id, label } | null }`, or `{ audience: "mobile-read", organizationLabel }`. The organization label and payment label are display text; `paymentMethod.id` is the already registered, eligible method's opaque ID. The CSRF token is unique to the server-held browser session. Do not derive audience, organization, or method from a form or an asserted device header.
- `apiFetch(apiRequest, browserRequest)`: a local bridge into `createAccountApi`. The host forwards the verified browser session or read-only credential from `browserRequest` to the API. The page never reads or renders that credential. Configure the page origin in the API's `webOrigins` if the origins differ.
- Optional `onUnauthenticated(request)` to redirect to the operator's login entry. The page adds `no-store` and `no-referrer` to its response.

The host must supply authentication, session rotation, a server-held CSRF token, an eligible registered payment method and its safe label, and any gateway request rate limit. No payment registration or processor flow is present in this page. Render it only in an ordinary browser context authorized for purchasing. The `mobile-read` audience gets status and usage only, with no purchase forms, scripts, links, or order lookup. Service bearer credentials do not render the page.

## User flow

The page shows the organization's projected total and shared monthly cap first, followed by management/runtime and app usage. A new account shows zero usage. An authorized Web user may select only currently inactive services and enter a USD monthly total limit. A quote creates a pending order and redirects to `?order={id}`. The query lets the same user reopen the order after closing the page. The order screen displays the selected services, unit prices, tax mode, minimum, maximum, method label, and expiry before an explicit confirmation checkbox and approval POST. When runtime terms include `runtimeAllowance`, the screen displays its method and USD cap as part of runtime spending inside the shared monthly limit, not as another charge. The page echoes the full terms to the public approval API. It never calls `/account/runtime-authorization`; that route is for trusted service clients.

For an existing agreement the page checks the purchase-only checkout context before showing or submitting a quote. It presents the session's eligible method only when it matches the retained method currently allowed by Takoserver. Otherwise it asks the buyer to review the previous payment method and does not offer an impossible quote. `/account/status` continues to omit the method ID. After a lost quote redirect, a fresh browser session for the same actor and organization can reopen the latest valid standalone quote on a plain GET. The explicit `?order=` link still takes precedence. Hosted Workspace orders have their own scope. A billing member without write access sees usage only. An unavailable retained method also suppresses approval of a pending order.

The review displays the [full price table](account-api.md#which-prices-the-customer-approves) for each selected service. Identical components on the same Form with the same precision share one visible price table. Every applicable Offering ID and revision appears next to that table. Approval still submits the ungrouped original order. Legacy orders retain both original reference prices with unselected services identified. Unapproved legacy quotes can be replaced from the quote form. An approved order can be reopened without a second purchase.

Each active service has its own cancellation card. The warning names what continues, states that connection removal and data deletion are separate, and requires a confirmation checkbox. Cancellation sends one service and a replay key to the public API. Retrying the same submitted form uses the same key and returns the same result. The page redirects back to current status after success; it does not trust a query string to assert that a purchase or cancellation succeeded.

All POSTs require the exact page `Origin`, a bounded UTF-8 form, and the session's CSRF token. Service choices, amounts, IDs, and actions are validated server-side; the API rechecks organization permissions and price/payment state in its own transaction. The HTML escapes all labels and API strings, has no executable script, uses a restrictive CSP, and sends `Cache-Control: no-store` and `Referrer-Policy: no-referrer`.

Local tests cover Web quote/approve/replay, selected-service cancellation, current usage, runtime cap display, unsafe labels, invalid forms, and the mobile read-only branch. They do not prove a real IdP session, payment eligibility, browser store policy, or production serving.
