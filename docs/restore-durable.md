# Local Durable Object restore rehearsal

This focused rehearsal checks a local Miniflare SQLite Durable Object checkpoint
for Host state, Settlement allowance state, encrypted key material, and a
separately stored artifact. It is a deterministic local fixture; it does not
exercise Cloudflare backup APIs, production PITR, a live database, a payment
provider, or credentials.

Run it from the repository root with Node.js and the checked-out dependencies:

```sh
unset NODE_ENV
bun run test:restore-durable
```

The test creates a unique directory under the configured temporary directory
(set `TMPDIR` to choose a local disk) and removes it on exit. It seeds one
completed Host operation and one operation whose outcome is unknown, plus a
pending postpaid invoice, an active Settlement allowance,
ciphertext sealed with generated Host keys, and an artifact digest. After
disposing Miniflare, it copies the SQLite persistence directory and copies the
key and artifact files separately into a local checkpoint. The seeded Host
dispatch records one synthetic operation effect and loses its reply before the
checkpoint is copied, leaving the original operation pending and marked
uncertain in the checkpoint. After the checkpoint, the source records one
synthetic payment and loses its reply, leaving the invoice intent pending, then
writes a source-only marker.
Source key and artifact files are changed to confirm that the checkpoint copies
are independent.

The checkpoint includes one USD 1.25 runtime charge above the USD 1 minimum and an outstanding USD 0.35 reservation in the following period. The restore verifies the invoice, separately stored line detail, and per-app and per-service balances. A synthetic payment lookup outage leaves the intent and second-period hold pending. The fixture refuses a write at this point even though the uncertain Host operation has been resolved. After payment lookup succeeds, the fixture replays the closed-period reading and submits the new USD 0.20 reading twice against the original hold. It checks that usage is counted once and the remainder released. These amounts test the ledger independently of production meters.

A second named object holds an independent JPY order for management and runtime.
From a synthetic JPY 500 deposit, the first statement charges JPY 100 base,
JPY 20 management and JPY 80 runtime. Renewal charges one more JPY 100 base
and replenishes only the JPY 80 runtime usage on the same allowance. A JPY 20
management reservation is still open at the checkpoint. The source settles it
and cancels both services after the copy. The restored object must first show
the original hold, the same allowance ID and the unchanged JPY 200 monthly cap.
Replaying the deposit, approval and renewal must have no second effect.
Reporting JPY 8 twice releases JPY 12 once. After both services are cancelled,
another restart must show two statements and JPY 192 remaining.

## Restoring an older authority snapshot

The fixture deliberately cancels both JPY services on the source after taking
the checkpoint. It then asks the real `BillingLedger.serviceFunded` decision on
both stores at the same instant. The later source rejects management and runtime
admission, while the restored checkpoint accepts both and still shows the old
allowance, monthly cap, open reservation, and incomplete statement history.
Only replaying the later cancellation and final reading makes the restored
decision reject admission. This is a rollback hazard demonstrated by the test,
not a safe automatic recovery path.

Keep checkout, management admission, runtime execution, dispatch, and collection
stopped while restoring an older snapshot. Before reopening, reconcile every
post-checkpoint authority and ledger change against an independent trusted
record: membership and grants, service cancellation, consent and spending caps,
payment attempts and reversals, reservations, measurements, and resource effects.
Preserve original operation, payment, and measurement IDs when replaying; an
unknown outcome remains blocked until its original external effect is read back.
If the later record is missing or its completeness cannot be established, keep
the affected organization stopped and repair forward. The fixture's `resume`
route only checks its own outbox, invoice, and hold; the deployed service has no
restore-wide write barrier or source-generation check demonstrated by this test.

The copied SQLite state is opened in a new Miniflare instance with the copied
key and artifact files. Assertions check the restored Host generation and
operation records, pending outbox entry, invoice and payment intent, active
allowance, decryption of the sealed key proof, and matching artifact digest.
The later source marker is absent. Resume returns `409` while the operation and
payment still need reconciliation, without making an external call. Reconcile
uses synthetic lookup responses for both effects; it does not execute the
operation or collect payment again. After reconciliation, the test accepts and
dispatches a new Host write, then replays the same idempotency key and requires
the same operation ID. The final assertions require exactly one operation
effect and one payment collection total, lookup evidence for both witnesses, an
empty outbox, and successful resume. The output reports those effect and lookup
counts and the post-restore idempotent operation ID.

This proves the fixture's checkpoint-copy, response-loss recovery, and
post-reconciliation idempotency behavior only. Its JPY cancellation replay is
explicitly supplied by the test; the fixture does not discover missed events.
The synthetic effect witness is process-local, keys and artifact are generated
fixture files, and the marker timestamps are not an RPO measurement. It makes
no claim about provider backup guarantees, production recovery-point or
recovery-time objectives, live external-system reconciliation, or recovery
from a deployed Worker environment.

On 2026-12-13, the focused local rehearsal passed: the operation effect and
payment collection each occurred once, restored reconciliation performed one
operation lookup and two payment lookups, and the post-restore idempotent write
replay returned the original operation ID. The run completed at
`2026-12-13T02:26:07.267Z`; this fixture timing is not a recovery-time
guarantee.
