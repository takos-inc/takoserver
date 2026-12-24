# Runtime authorization at the application selector

This opt-in path is for paid deployments using the shared postpaid checkout.
A deployment earns no authority from a selector record alone. The private
operator sets `requireServingLease: true` and supplies `prepareServing`
on the target before publishing the deployment. The selector persists that setting and reads only its own
local state on an application request. Self-hosted operators who do not use
the checkout may continue to use their own access policy.

## Publish a paid deployment

The trusted callback obtains `checkout.prepareServing(principal, job)` for
the exact, already claimed Host operation. The organization transaction
checks the active contract, payment backing, allowance, pending action,
resource, spec, generation and any action hold. It records a stop destination
even if the selector never receives the reply. Return the candidate only
to that deployment operation. Never send it as a renewal.

The selector verifies the operation ID, scope, time and sequence and commits
the grant, selected versions and receipt in one local transaction. A newer
stop wins. A rejected candidate or unavailable version leaves the prior
selection untouched. A failed action releases its hold without adding a
usage line. A retry reads the receipt. Once a deployment uses this path,
a later update cannot drop the callback and silently downgrade its policy.

The old selection is usable while its own lease remains valid. If preparation
takes longer, or the operator cannot deliver renewals, requests fail closed.
This does not guarantee uninterrupted service during long outages. Setting
only `requireServingLease` keeps the more restrictive two-step workflow that
blocks a newly selected generation until a separate grant arrives.

## Grant and renewal

1. The trusted management adapter calls
   `checkout.servingLease(principal, organization, deploymentUid)` under the
   same transaction and account checks as the approved runtime grant.
   It requires a confirmed deployment backed by that allowance. The result
   is for one organization, ModuleWorker, deployment UID and generation.
2. Deliver this internal record to the matching selector with
   `deliverServingAccess`. The transport must authenticate the sender and
   derive the recipient independently. Never expose the receiver to end
   users, untrusted Workers, or anonymous network input. The record has no
   signature for transport across a public channel.
3. Renew before expiry. The current upper bound is 60 seconds, shortened at
   the billing boundary. A missing, mismatched, premature or expired grant
   blocks new requests. A new deployment generation cannot reuse the old
   grant.
   A new grant cannot raise an allowance or reserve money. Metered execution
   still needs separate bounded reservations and trusted measurement.

## Stop and recovery

Runtime cancellation closes the current allowance and persists a stop event
in the same organization transaction. Management cancellation does neither.
An operator calls `checkout.deliverRuntimeStops(organization, send, limit)`
in bounded batches. The limit counts attempts, including rejected deliveries.
The protected callback can run concurrently for up to that many selectors.
Supply a transport with a finite deadline. Each successful acknowledgement
retires only the matching event and recipient revision. If a delivery fails,
the call rejects after its siblings finish. An absent reply leaves the
recipient pending. Retrying a stop reuses the original sequence and cutoff.
The selector checks authorization for both static and dynamic selections.

For a full page the Host records where to continue, first between allowances
and then between Workers on each allowance. The positions in
`billing-serving-delivery` advance before any send. They only affect the
order of work. A restart or a missing position can cause another attempt,
never an acknowledgement. Each page wraps to earlier keys at most once.
A one-slot page may reach another Worker before retrying the first one.
The Host clears the positions as the stop outbox drains. Older stores can
start without these rows and use the same stop and lease records.

A stop prevents new selection when received. If notification is lost, the
previous grant can still admit requests until its deadline, subject to clock
accuracy. No post-stop use may be added to the customer's invoice. The
operator must account for the residual cost. A stopped endpoint remains
a managed resource until explicitly deleted. This protocol does not erase
application data, abort existing streams or provide a background scheduler.

## Qualification

Use `bun test tests/serving*.test.ts` for local grant and delivery checks.
The cross-product checkout in `takos-control:examples/next-checkout` checks
the published site before and after cancellation. Production requires a
trusted time source, renewal and stop delivery workers, per-application
propagation measurements, and validation of behavior at the rollover and
termination boundaries. The local TTL is an engineering setting, not a
customer service commitment.

## Closing a funded metering window

The issuer can reconstruct an Edge minute with `meterInterval` from the immutable
grant, billing assignment history, accepted DELETE intervals and Allowance
stops. Its returned end may precede the grant's first instant. For a grant
that had no active interval, the authorized operator can release both holds
only at that exact stored boundary, including a switch or a DELETE before the
window starts. A started window requires a measured final quantity.

A successful DELETE removes the live Resource. A late reading can still
settle against a previously confirmed metered hold when its entire interval
ends by the retained DELETE cutoff. A missing Resource on its own permits
neither a direct reading nor settlement without the matching cutoff.
These checks run inside the organization transaction and issue no external
requests. The caller must independently retain execution evidence and
exclude service after the cutoff. See `tests/allocation.test.ts`.
