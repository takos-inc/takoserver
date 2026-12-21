# WorkerDeployment execution context retirement

2026-12-12. This is an opt-in local execution path for the frozen
`WorkerDeployment/1.0.0` and `WorkerVersion/1.0.0` contracts. Both Forms remain
unlisted. The default fixture and static-only paths retain their existing
behavior.

## Enrollment and ownership

The management Host must use `createApplicationCatalog({ retirement: true })`.
The selector target must receive `retirement: { management, operator }` in
`createFetchTarget` or `createStaticTarget`. `management` is the same Store used
by the Host. Both opt-ins are required: the Form decorator protects Version
DELETE before admission, while the target owns publication and execution
retirement. An operator must arrange a durable recovery loop that calls
`reconcileDeploymentRetirements(selector, partition, organization,
deploymentUid, retirement, now)` for every deployment with outstanding work,
including after Host restart and after successful updates. The local target
calls it itself while deleting.

Admission creates indexed reference holds for every Version removed from a
confirmed distribution, in the same management transaction as the accepted
Operation. The Core reference index therefore rejects Version DELETE with
`409 dependency-conflict` after a successful update removes its confirmed
reference. Holds survive failed operations with uncertain effects and later
retries. A terminal `effect: none` failure removes only the hold created for
that operation; the unchanged confirmed reference still protects the Version.
An initial candidate without a confirmed distribution and a no-op update add
no holds.

The selector records one retirement intent per exact organization, worker,
deployment, old deployment generation, and Version UID in the same transaction
that publishes the replacement. New invocations see only the new distribution.
An A→B→A sequence retains distinct A and B retirement intents; neither Version
is permanently marked retired. DELETE closes the selector and persists the
intent before calling the operator. It remains nonterminal until all outstanding
intents are proven. A successful proof first marks an intent as proven, then
releases its management holds, then removes the selector work row. A crash
between these steps is resumable and leaves holds in place until cleanup.

## Version deletion during publication

With a Version lifecycle installed, the selector rechecks each execution
plan inside the transaction that publishes a Version or distribution.
If deletion has begun while the operator was inspecting a candidate or
preparing its lease, the prior route stays in place. If publication wins,
a late DELETE for a selected Version receives a durable failure before
any operator cleanup. Replay preserves that decision after a rollback.
Remove the Version from the distribution before a new deletion attempt.

These checks protect selection. Existing contexts and streams still
require the operator proof below.

## Operator proof

The operator port must authenticate the exact identity and obtain evidence
from the execution runtime. A Version can remain weighted through several
reconfigurations. The proof's `contextsThroughGeneration` must equal the
displaced generation and cover every earlier invocation of that Version
in this deployment. It cannot retire a newer selection of the same Version.
The operator may return `contexts: "physically-terminated"`,
or `contexts: "fenced-lease"` with both synchronous enforcement across every
Binding and external side-effect capability and a bounded lease expiry or
authoritative revocation. Either path also requires closed streams, settled
ObjectBucket commits, stopped native Container request-body uploads, and the
previous owner fenced. A JavaScript Promise rejection or an unenforced flag
is insufficient. The stored Worker deadline is 900,000 ms from publication,
separate from Container's 30,000 ms drain; after it, `force: true` asks the
operator to cancel remaining contexts. Time alone never proves retirement or
releases a hold. A missing or mismatched proof leaves work and the DELETE
Operation pending.

The operator implementation and its recovery scheduler are deployment-owned
ports. This OSS module validates the returned evidence shape and identity but
cannot establish physical termination or capability enforcement by itself.
