# Yen contract in the isolated Next billing implementation

This public implementation supports an opt-in JPY sale for one organization wallet. It does not choose a production price or connect a payment provider. The trusted commercial catalog supplies the monthly base, unit prices, price version, and method; confirmed funds enter through the internal wallet transaction only.

The JPY checkout catalog and approved consent carry `currency: "JPY"`, `minimumMicros: 0`, and a positive whole-yen `monthlyBaseMicros`. The quoted monthly maximum must be whole yen and at least the base. A runtime order grants a postpaid Takoform Allowance in JPY for **maximum minus base**, with positive runtime headroom. That Allowance authorizes spending; it is not cash. Every new runtime reservation also requires funded organization wallet balance and the remaining monthly cap. The order pins all selected management and runtime rates; stale or mismatched prices cannot authorize new work. Existing reservations and measurements settle at their original recorded prices.

The public account status exposes a JPY wallet readback even before consent when the trusted catalog selects JPY. No browser endpoint directly credits it. The management catalog selects JPY explicitly; an omitted currency retains USD. The JPY runtime adapter sets `RuntimeAccounting.currency: "JPY"`, which gates new free, included, and priced create/update work on the paid runtime subscription and positive wallet availability while allowing deletion and recovery paths. Runtime authorization for serving has the same wallet availability gate. Settlement configuration selects one asset (`currency`, default USD), and its methods, Offerings, Allowances, usage, summaries, and standing receipts must agree. Historical USD rows remain in USD and are excluded from JPY summaries.

## Choosing the organization currency

Opening a quote or reviewing a payment method leaves the currency unassigned.
The operator calls `openYenWallet(organization)` in the same transaction
as the first explicitly confirmed JPY funding instruction. The new balance
is zero. This operation never creates a credit, subscription, invoice or
standing authorization. A failed or delayed payment leaves the organization
in JPY so a later success for the original key still has a destination.
Only a matching confirmed receipt can increase the balance.

If the USD agreement commits first, opening a yen wallet fails. If the JPY
wallet commits first, new USD quotes and approvals fail, including direct
ledger consent. Outstanding USD orders expire. An approved agreement and
its replay keep their currency and original base when the sales catalog
changes. Configure the operator's catalog per organization. A JPY wallet
without an agreement requires a JPY catalog to obtain a new quote.

## Paid period and recovery

The first approval sets a UTC anniversary at minute precision. A missing day clips to the last day of a short month and returns to the original day in the next month. The same organization period has one base receipt, including when management has no Runner activity or the second service starts later. A pre-existing hold cannot fund a renewal. Closing a period after its last hold settles records the base separately and produces a paid invoice without a collection key. For cancellation and renewal with the same timestamp, transaction order decides. Cancellation first prevents the renewal. A previously posted debit remains visible in both the estimate and the final invoice.

Schedule `SubscriptionCheckout.renewWalletPeriod(organization)` on the issuer clock at the returned end time. The operator supplies the organization from its own scheduler. No HTTP route accepts a renewal date or amount. The transaction rereads the current open intervals and exact approved orders before debiting that period. It returns null for an inactive account. A missed period is never charged retroactively. When funding is insufficient, leave the contract visible, stop new paid work, allow cancellation and retry after a confirmed deposit. A full reversal freezes new work without losing holds. Resolve disputes separately. An operator running PostgreSQL must provide its own scheduler.

Check `GET /account/management-authorization` for every official management admission after independent Workspace authorization. This read admits paid management even with no Runner use or with a customer-owned Runner. It exposes only the organization and a boolean. An inactive subscription, expired paid period, or suspended wallet cannot supply a positive decision. Runtime permission and actual usage reservations remain independent.

Legacy USD checkout objects keep their original shape, minimum inclusive postpaid billing, approved order replay, and historical pricing. JPY does not convert or migrate USD obligations. The implementation is unactivated Next source; deployment, provider settlement, production funds, and store policy qualification remain separate work.

## Optional monthly runtime replenishment

An opt-in `CheckoutOptions.runtime.replenishmentConfirmed` callback and an
eligible standing method with top-up support allow a new JPY quote to offer
`runtimeAllowance.renewal: "monthly-usage-v1"`. The exact approval must
include that term. Old approvals and their replays retain the original fixed
ceiling. An older pending order whose terms would now differ needs a new quote.

An Allowance's `maxAmount` is cumulative. Its initial amount is the approved
monthly limit less the shared base. On a funded anniversary, the issuer may
add only previously settled runtime charges for that same binding, less all
confirmed replenishments. Management charges, released holds, deposits and
current-period runtime charges never increase this figure. A late charge is
assigned by its original billing period. A method minimum never rounds the
increment up. The uncredited balance can accumulate across periods.

The issuer transaction checks the active order, origin, lifetime ceiling,
settled and held amounts, method availability, pending funding, original
backing and a local approval of the exact increase. The callback must verify
current authority, payment method and mandate for the supplied organization,
order, Allowance, period, old maximum, increment and new maximum. It may not
perform I/O or external collection. Settlement funding, its replay record and
the binding's cumulative increase commit together. Neither the order nor the
shared monthly cap changes. An independent ceiling change needs reconciliation.

For example, an approved monthly limit of 200 yen and a base of 100 yen
open a 100 yen Allowance. Settling 80 yen of runtime in period one permits
a cumulative cap of 180 yen in period two. The original 80 yen remains
charged. No new deposit or payment is implied. Every new reservation must
also fit the shared monthly budget and spendable wallet.

An operator can use `advanceWalletPeriod` to receive the paid period end
and an independent retry flag. Retry a deferred replenishment within an hour.
When runtime alone has no usable headroom and no confirmed replenishment,
a debit for a new unusable month is rolled back. A continuing management
contract can still renew independently. Prior runtime holds stay intact.
Use the earlier pending statement deadline and recheck late settlements
within 15 minutes, even if the closing delay is longer.

## Statement scheduling

Schedule `advanceWalletStatements(store, organization, at, delaySeconds)`
on the issuer clock even after cancellation. Supply the configured reporting
delay in seconds. Each paid period enters a durable due index in the same
transaction as its base debit. The function returns the next wake time in
epoch milliseconds or null. One call closes at most one period and uses the
same receipt and invoice transaction as an explicit close. A pending hold
defers that period for 15 minutes without blocking a newer month. No hold
expires on a timer. Empty unfunded periods create no wallet statement.
The read model indexes only confirmed cash entries and closed statements.
Posting and deduplication are atomic. See [account usage](account-api.md#jpy-wallet-history).

## Reversal review

The displayed balance and deficit represent the positive and negative parts
of posted funds. A pending hold is separate. During suspension the spendable
amount is zero, even after a new deposit. Each reversed payment requires its
own trusted operator review via `resolveWalletReversal`. Resolve only after
the replacement balance covers all outstanding holds. A replay cannot clear
a newer dispute. The operation credits nothing and does not renew a cancelled
contract. Unversioned legacy suspensions without a count require separate
reconciliation. No public wallet release route is installed.
