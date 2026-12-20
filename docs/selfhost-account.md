# Standalone self-host account composition

`createSelfHost(connection, options)` can serve the public account API and a same-origin `/account` page when `options.account` is supplied. This is an explicit operator opt-in. With no `account` option, neither account route is mounted. The Host, Direct Login, and ledger continue to use the caller-owned PostgreSQL connection.

Use a non-root `baseUrl`, such as `https://host.example/api/v1`. The account API is then at `/api/v1/account/*`, while the page is at `https://host.example/account`. A root API base URL is rejected because its account path would overlap the page. The returned `fetch` handles both routes; no second HTTP listener or network request is created. The returned `checkout` is available only to the trusted operator integration and is `undefined` without opt-in.

```ts
const selfHost = await createSelfHost(operatorPostgres, {
  ...hostOptions, // includes baseUrl, Identity, verification, Host keys and target
  account: {
    checkout: {
      terms: trustedVersionedTerms,
      paymentMethodUsable: trustedLocalPaymentMethodCheck,
    },
    authenticate: authenticateAccountRequest,
  },
});
// Mount selfHost.fetch on the operator's existing HTTP server.
```

## Required operator inputs

`account.checkout` is the existing `CheckoutOptions` contract. Supply current, versioned terms in one currency and a synchronous, transaction-local `paymentMethodUsable` check against the authenticated organization. The checkout does not choose prices, register payment methods, collect payments, or infer consent from login. A quote is pending and unpaid until the authorized person explicitly approves it. If runtime delegation is offered, configure its published standing postpaid method, canonical Host origin, the exact same Settlement domain supplied to `options.settlement`, and trusted `backingConfirmed` callback as described in [account-api.md](account-api.md). A different Settlement domain is rejected at setup. [JPY runtime checkout](yen-contract.md) also requires matching organization accounting, confirmed wallet funding and the operator schedule for `selfHost.checkout.renewWalletPeriod`. A runtime contract without that adapter does not mint a runtime allowance or serving grant. Do not advertise an unqualified service as ready to run. To offer management, supply the same `account.checkout.management` catalog used for [management usage](management.md). The management contract does not create Takosumi Hosted authority or a management executor.

`account.authenticate(request)` returns `null` or one of the exported `SelfHostAccountAuthentication` variants:

- `web`: a verified server-held cookie session, `Principal`, session CSRF token, organization label, and an already registered eligible payment method ID and safe display label (or `null`).
- `service`: a verified non-cookie bearer credential and `Principal`. The caller receives the API only; it cannot render the account page.
- `mobile-read`: a verified non-cookie bearer credential, `Principal`, and organization label. It can read status and usage and see the read-only page, but cannot read orders, buy, or cancel. Assign this audience from trusted server state, not a device header.

The callback must validate the original credential on both `/account` and `/api/v1/account/*`. The page's local bridge forwards only the browser credential to the API. The API independently authenticates it and checks the current `identity.authorize` membership and billing rights inside the organization transaction. The browser CSRF token must be unique to, and stored with, its server session. Never derive organization, audience, method, or CSRF secret from a query, form, `Origin`, or caller-provided device name. Revoke and rotate sessions and payment eligibility in the operator's trusted system. `onUnauthenticated` can redirect to the operator's login entry; it cannot grant access.

The existing Direct Login bearer can serve service or mobile access after `identity.authenticateBearer(token)` verifies it. The operator must decide which of those audiences a credential receives using trusted registration. Browser login/session issuance, CSRF issuance, and the eligible payment method display are not supplied by Direct Login. `webOrigins` extends the public API's CORS allowlist; same-origin `/account` needs no extra origin. TLS and gateway rate limiting remain operator responsibilities.

## Boundary and qualification

The account API exposes status, usage, quote, order readback, approval, cancellation, and trusted service runtime authorization. The page calls only that API and supports closing then reopening `?order=<id>` to inspect the same pending or approved order. It renders a responsive, script-free Web form for purchase and cancellation. The mobile audience receives a read-only page without purchase forms; mobile clients may also call status and usage directly. App navigation to purchasing remains out of scope until store distribution conditions are separately qualified. See [account-api.md](account-api.md) and [account-page.md](account-page.md) for exact request and response contracts.

This composition does not configure a processor, provider, measurement source, allowance, management runner, credentials, published price, tax/refund policy, or deployment. Supply those capabilities and qualify the services before enabling purchases. The disposable local account test covers route composition, authorization, replay, and persistence; it does not establish live payment, IdP, provider custody, or production readiness.

Direct Login approval is bound to the actor's membership at approval time. Call `setMembership` for membership changes, including removal, and avoid replaying it at startup. Every call advances the membership generation and invalidates existing sessions for that membership. A pending handoff approved under an older generation (including an approval stored without a generation) returns `denied`. Start a new login and approve it again.
