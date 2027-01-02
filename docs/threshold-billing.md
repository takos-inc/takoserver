# USD collection by confirmed usage

This optional contract is identified by `currency: "USD"` and
`collectionMode: "threshold-v1"` together. It requires an operator-supplied
payment adapter and an organization scheduler. No processor or tariff is
enabled by default. Existing USD minimum contracts and [prepaid JPY](yen-contract.md)
keep their original approvals, arithmetic and collection paths.

## What a buyer approves

The [account API](account-api.md) transmits a versioned, inclusive-tax offer,
the full rates for the selected services and the exact consent. Set
`minimumMicros: 0` and include positive `monthlyBaseMicros` and
`thresholdMicros` in both terms and consent. These amounts and the buyer's
`maximumMicros` are integer millionths of a dollar in whole cents. The
maximum covers the shared base, confirmed usage and pending reservations.
Collecting a payment does not reset the maximum. The base includes no usage.

For example, with a $2 base and a $10 threshold, the first approved purchase
requires $2. Adding the second service that month costs no additional base.
If combined confirmed usage reaches $23.40, two $10 payments leave $3.40.
Renewal collects $5.40, including one new base. Ending both services before
renewal leaves only $3.40. The customer never has to purchase a stored balance.

A quote, a GET or a login cannot collect money. Echo the approved terms
exactly, including the selected services, payment method, price version and
limit. The first approval durably records the agreement and an intent. The
order stays `pending` while its response state is `collecting` or
`payment-failed`. Do not admit work on either state. Poll the same order or
read the account status. The initial period begins when the paid service can
be activated. A second approval of an already funded service period can
complete locally. Keep the service-specific cancellation controls separate.

### Changing the monthly maximum

The private Account application may offer an explicit change to the shared
`maximumMicros` during a funded period. It first calls
`inspectThresholdCap(principal, organization, maximumMicros)` for a read-only
eligibility check, then `reviewThresholdCap` for the exact amount the buyer
accepts. The latter stores one organization-local, one-use review. Keep the
review and its nonce on the server. Immediately before apply, use
`readThresholdCapReview` to retrieve that same review without replacing it.
Then call `applyThresholdCap` with the exact object. Apply rechecks current
billing and write authority, actor and session, the current payment method,
funded base, collection state and the current period's posted and held amounts
at eight-place precision in one organization transaction. A later lease may
settle while the buyer reviews the amount. Apply reads current usage and
refuses any limit below the latest total. A second review supersedes
the first. Each review expires in five minutes and is consumed on success.
The current limit and an append-only receipt commit in the same transaction.
Each receipt records the organization-local account revision, review ID and
digest, actor, times, period, original orders, price version,
currency, and both limits. It contains no session or card identifier. A
repeated or occupied revision cannot replace an earlier receipt.

A funded agreement can use this path, also after both services ended in the
current period. The new maximum must cover the current base, posted usage and
held work. An outstanding or due collection, missing card, delinquency,
unresolved previous period or backwards clock prevents amendment. It does not
charge a card, replace a payment method, or change a price or period anchor.
Immutable orders, attempts and receipts retain their original amounts.

While the runtime is active the maximum can only go up. The same transaction
adds the same amount to the running Allowance and records it on the grant as
`raisedAmount`. The approved ceiling of a grant is its order's amount, plus its
raises, plus the restored use of earlier months; an external `/fund` still
never widens it. The bounds are those of a purchase: the raise is at least the
payment method's `minAmount`, the new runtime part is at most its `maxAmount`,
and the operator confirms backing and replenishment again. An Allowance that
was exhausted becomes active again. The next month opens with the new maximum.
`capAmendment.runtimeOrder` names the active runtime order with the maximum it
approved, next to the management order. Rows without these fields keep their
meaning. To lower the maximum, the buyer ends the runtime, reviews the lower
maximum and signs up again. The public Account API has no cap-amendment route;
the [account page](account-page.md) can offer the operator's private one.

### Monthly card settlement

For a new USD card agreement, the operator supplies `cardMinimumMicros`
in the catalog. It is a positive whole-cent multiple in millionths of USD,
no greater than the base or the threshold. The exact value appears in the
quote terms, approval consent and status collection. A buyer cannot set
it. Use a new price version and verify the payment method can handle that
minimum. An omitted field preserves the original exact-amount agreement.

The ledger still meters usage and enforces the cap in units of $0.00000001.
While the period is open, each full threshold is collected as usual. At
close, add both services' usage, subtract all confirmed usage allocations
and discard the fractional cent once. A renewal adds the remaining cents
to the new base. If both services have ended, hold the residual until the
original close date, including all reactivations in the same period. When
the residual is below the card minimum, waive those cents too. Exactly the
minimum is payable. Never emit a zero transfer or carry a fraction forward.

For a $0.50 minimum and $0.49999999 residual, a $2 renewal costs $2.49.
If the customer ends all services instead, the final payment is omitted.
The statement reports $0.00999999 in fractional cents and $0.49 in waived
whole cents. No adjustment can close the period while reservations, failed
payments or ambiguous outcomes remain unresolved.

## Reading status and usage

`GET /account/status` includes `collection` for this offer or agreement.
It holds the mode, base and threshold, `basePaidMicros`, `collectedUsage`,
`uncollectedUsage`, `pendingAmount` and up to 20 recent attempts, newest first.
The three amount strings are canonical USD decimals with at most eight
fractional digits. They describe usage in the period being settled and the
amount awaiting confirmation. Pending usage is part of uncollected usage.
A paid attempt may still be applying locally with a zero pending amount.
Do not add the attempt history to usage or infer authority from a receipt.
A charge for usage that is `due`, `pending`, `action-required` or `failed` does
not stop a service inside a month whose base is paid. Its amount stays in the
open exposure, so `maximumUncollectedMicros` ends unpaid use. New agreements and
changed terms wait for the result, and so does the next month.

| State | Meaning |
| --- | --- |
| `unstarted` | No period is currently funded or awaiting collection. |
| `current` | The current period has funding. Check service authorization separately. |
| `due` | Collection or period close is due. |
| `pending` | A transfer or its local effect is unresolved. |
| `action-required` | The provider needs customer action on the same attempt. |
| `failed` | A definitive decline requires recovery. |

Each attempt contains `sequence`, `kind` (activation, threshold, renewal or
final), `status` (pending, action-required, paid, failed or voided), `amount`,
`usageAmount`, `baseMicros`, nullable `usagePeriodStart` and `basePeriodStart`,
`createdAt` and nullable `settledAt`. The last timestamp is set on a terminal
result, including failure. A renewal voided before submission has no payment.
No processor key, method ID or receipt ID belongs
in this view.

`GET /account/usage` shows the current calendar window for the billing
anniversary. While renewal is pending, the collection summary may still be
settling the preceding window. In that case `collection.closingPeriod`
contains the earlier `start` and `end` in UTC. Its base and transfers belong
to that window. The new usage window has no base or spend until activation.
Keep payment status and cancellation available during reconciliation.
Read `collectionMode` and `baseChargeMicros`
on the usage response. As for existing USD usage, `currency` is omitted.
To recover an exact amount, compute `BigInt(usageMicros) * 100n +
BigInt(usageSubmicros ?? 0)` in units of $0.00000001. The same rule applies
to reserved and projected amounts, and to usage and reservations in service
and application breakdowns. Remainders are integers from 1 through 99 when
present. Preserve all digits and sum before display rounding.

### New purchases

`GET /account/status` also exposes `availableServices` in management,
runtime order. It is the subset currently on sale, independent of active
subscriptions. An empty list disables new orders. A page reading an older
response may omit this check if the field is absent. The issuer checks
again on each quote and approval. A pending offer that loses eligibility
cannot be approved. Confirmed orders, in-progress payments, history,
cancellations and contracted usage retain their existing paths.

An operator can supply the local, synchronous
`CheckoutOptions.collection.availableServices(organization, at)` callback.
Reject missing or expired review evidence in this callback. Malformed output
or a failed read closes new sales. Runtime also requires an active, metered
eight-place Offering and a compatible standing method. A customer using a
different cloud can therefore buy only management without approving an
application grant.

## Operator contract

1. Supply `CheckoutOptions.collection.maximumUncollectedMicros` at least as
   large as the threshold. Size it for the risk the operator accepts.
   Outstanding usage and the maximum cost of admitted work share this limit.
   Reserve enough for the interval until execution can actually stop.
   Decline work outside either limit before execution.
2. Use the same trusted management catalog for quote and measurement. For
   runtime, use the matching USD Settlement mode, eight-place rates, a
   standing method and explicit `monthly-usage-v1` backing. The starting
   grant excludes the base. At renewal only confirmed prior usage may be
   restored, after operator verification. Recheck the cumulative grant
   against `runtimeRenewal.replenishedAmount` using exact arithmetic.
3. Arm a durable wake before committing a change that can create work.
   Call `checkout.advanceCollection(organization, rail)` from a trusted
   scheduler. Its local, read-only `collectionDueInMs(organization)` method
   returns the delay until work is due, zero for immediate work or null for
   no scheduled work. Run the transfer outside any local write barrier.
   `advanceCollection` drives at most one intent, returning the next UTC time in
   epoch milliseconds or null for no timer. Preserve the wake on a crash,
   error or concurrent new work. Continue closing existing reservations even
   while admission is suspended. A late wake skips unused intervening months.
   The last service cancellation voids an unsubmitted renewal. Once submission
   is authorized its result must be reconciled before any further transfer.
4. Implement `CollectionRail.lookup(externalKey)` with authoritative readback.
   Only confirmed absence returns null. Throw on uncertainty. The adapter's
   `collect` must be atomically idempotent for the full lifetime of the key,
   including concurrent calls. Return the exact key, organization, method,
   USD currency and amount with a unique immutable event ID and outcome.
   Never round a request. Unknown results keep the same attempt. Reconcile
   a challenge through the same key. A terminal decline stops automatic
   collection. If the failed attempt was a renewal, both services are
   cancelled, and its remaining usage is zero or waived by the approved card
   minimum, the scheduler closes the old period without a new charge. A read
   or preview does not release the failed attempt. For other declines a
   trusted operator can call `retryCollection(organization, sequence)` for
   that exact failed attempt. The authenticated Account application can also
   use `reviewThresholdPayment` followed by `applyThresholdPayment` after
   the buyer approves the exact amount and card. Keep the review on the
   server. It contains confidential ledger information. These methods check
   billing and write authority, active subscriptions, the purchase revision,
   payment eligibility and the original attempt in the organization store.
   Registering a new card by itself cannot change an existing agreement.
   After both services ended the next agreement keeps that card too, so the same
   review also changes it then, once no bill is open.
   Replacing the card on an active agreement without a pending payment
   invalidates older quotes and never submits a charge.
5. A verified payment is committed before service activation or renewal.
   Retry the local effect without a second capture. Keep invoice reporting
   separate from charging. The legacy invoice collector cannot collect
   these periods.

## Closed monthly statements

`GET /account/usage` includes `thresholdStatements` for this collection mode:
up to six fully closed periods, newest first, or `[]`. Each redacted row
contains canonical UTC `start` and `end`, `baseMicros`, exact USD decimal
`managementAmount`, `runtimeAmount`, `total`, and `paymentCount`. The total
equals base plus both usage components less any operator adjustment.
Card invoices and statements always include `cardAdjustment`, even when
both reductions are zero. It records the approved `minimumMicros` and
`thresholdMicros`, a boolean `final` for a close without renewal, and
nonnegative canonical USD amounts `subcent` and `belowMinimum`. The
payment count and allocation sum include only actual payments. Resource
charges, Settlement UsageRecords and the gross per-service amounts retain
their original precision. The adjustment belongs to the organization.

`GET /account/statements/{startMs}/{after}`
pages the positive successful payment allocations for one closed period, at
most 20 oldest-first per call. The `startMs` path member is `Date.parse(start)`;
`after` is a zero-based offset. A renewal payment covering old usage and the
new base appears in each period with the same sequence, full payment amount,
and the amount applied to that period. Both routes use the same billing read
authorization, including mobile read, and never collect money. Pre-index
periods with incomplete payment history are not represented as complete
statements; they can still close and existing pending orders can recover.

Before real sales, qualify processor minimums and currency precision, final
residuals, challenge handling, reversals, recovery and the operator's credit
limit. An adapter that cannot honor an amount exactly must leave it unresolved
and prevent new work. The local fixture can transfer eight-place amounts.
It is not evidence of real card support.

The [exact-amount restart contract](../tests/threshold-contract.ts) and
[card recovery contract](../tests/card-contract.ts) exercise identical
outcomes in memory, PostgreSQL and Durable Objects. [Web checkout](../tests/threshold-web.test.ts)
and [exact runtime usage](../tests/usd-collection-precision.test.ts) cover the
corresponding customer views and grant changes.
