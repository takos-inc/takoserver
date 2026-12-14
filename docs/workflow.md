# Hidden DurableWorkflow v1 execution candidate

This module implements a synthetic execution candidate for the pinned
`DurableWorkflow/1.0.0/` contract. It is hidden from `GET /forms` until the
real deployment selector, execution isolation, retirement proof, and both
supported storage adapters pass the complete contract gate. Its dedicated
`Store` holds the resource execution state, instance IDs, step history, and
unmatched events; Core's management Store remains separate.

`localWorkflowTarget` accepts an authorized `select` callback with the exact
organization, Workflow UID, Worker UID, class name, and instance ID. The
callback returns a pinned version UID and a context factory. A new context is
selected for each retry or wake. The module does not load or evaluate Worker
source. Optional `selection.isCurrent()` rechecks the authorized allocation
before instance acceptance and on both sides of a durable execution claim.
A failed post-claim check returns only the same running epoch to the queue.
A concurrent replacement, stop or completion wins. `open()` runs only
after the durable claim and must be all or nothing without application side
effects before `run()`. A failed `open()` releases its claim with a higher
owner epoch. `WorkflowContext.retire()` must prove physical termination or an
externally enforced owner fence before the engine publishes sleeping, waiting,
or terminal state. `retireOwner` provides that proof for a running owner
recovered after process loss. Without this proof, progress and deletion remain
blocked. These callbacks are an authority boundary for any real executor.

The Caller Binding validates closed inputs and detached DataDocuments before
acceptance. A supplied instance ID prevents a lost create response from
causing a second execution; `sendEvent` has no deduplication key. The engine
stores completed step results and failures, replays them without repeating
effects, and starts retries in a fresh context. `wakeDue(owner, uid, limit?)`
advances eligible sleep, retry, and event waits. With a limit, it persists a
per-Workflow cursor and scans at most that many instances per call; one
instance's failure does not stop the rest of the page. Caller instance IDs
use reversible visible ASCII Store keys while retaining the original public
Unicode value. Terminal instance data is retained indefinitely
until explicit Workflow deletion, exceeding the 30 day minimum. The authorized
`exportInstance` hook provides the retained history for exit handling.

The [event runtime](../src/edge/event-runtime.ts) supplies the selector's weighted
Version, class check and freshness callback. Its scheduler wakes bounded pages
of instances. The [runtime tests](../tests/event-runtime.test.ts) exercise a
new selection on wake. The [target tests](../tests/workflow-target.test.ts)
include a stale selection, an unavailable selector and a replacement owner
finishing while the first check is in flight. These checks use synthetic
contexts and an in-memory Store. No live
Worker source, provider, deployment, payment system, or production data is
used. A real executor still needs to enforce the selection callback's weighted
Deployment and class ABI decisions, external-effect fencing, scheduling, and
isolation. Form advertising must remain disabled until those conditions are
verified end to end.

## Operator-side workflow step evidence

The target records `https://edge.forms.takoform.com/meters/workflow-steps/1.0.0`
as immutable one-unit events in its dedicated Store. Instance creation and
selection alone record nothing. A start is counted at the first durable
execution authorization after the selected context opens and owner fencing is
checked. A completed `step.do` attempt is counted when its result or failure
history is committed; every committed retry attempt counts once. `sleep` and
`waitForEvent` count once when the first pending or immediately completed
checkpoint is committed. Wake completion, event handoff, replay, termination,
and failed or stale execution claims add no units. Pre-meter instance records
without the explicit start marker cannot acquire a retroactive start count.

Each event stores its original millisecond time, a random non-caller identity,
and a monotonic instance sequence in the same transaction as its execution
transition. No input parameters, step names, results, or caller instance IDs
enter the meter event. `meterEvents` requires the exact organization and an
operator authority callback, and returns at most 256 events per page for a
half-open `[from, to)` range. A reader can split UTC 60-second intervals at
an Allowance switch, stop, or DELETE cutoff and count only events actually
inside each part. Repeated reads identify the same events, but a diagnostic
page can gain a checkpoint while an earlier execution is outstanding.

For settlement, use `closedMeterEvents` with the same scope and page arguments.
A new namespace records its observation start. A claim registers an indexed
writer before execution and keeps it through physical retirement. Closing a
range in the ready or retired namespace requires the owner clock to have
reached the end, the range to start at or after initialization, and no
outstanding writer from before the exclusive end. Reading a page and advancing
the cutoff commit together. Claims below the cutoff and checkpoints before
their claim are rejected, including after restart or clock rollback. A range
must stay within one UTC minute and can end at a stop or funding boundary.
Earlier evidence remains readable. Legacy namespaces without this proof
support diagnostic reads only. A missing owner cannot certify zero use.

Workflow deletion purges instance history but retains these evidence rows for
late reconciliation. This path does not create UsageRecords, set prices,
activate an Offering, or authorize billing. An operator still has to enforce
settlement, stop boundaries, and evidence retention before charging or pruning
the ledger. One row is retained per start or checkpoint, so capacity planning
and an operator-owned retention policy are required before production use.

## Final usage after deletion

Accepting a DELETE starts the non-chargeable interval. On confirmed
deletion the Host saves only the UID, Form and original cutoff on the
historical Settlement binding, atomically with removing the live Resource.
A funded interval ending by that cutoff can still be verified after the
ordinary operation receipt has expired. A missing or mismatched proof
cannot establish the Form of a missing Resource. A late reading still
requires the original reservation and closed execution evidence. This
record alone grants no execution, data access or spending authority.

## Internal paid execution budget

A trusted executor may inject `EventExecution.workflowBudget` (or
`WorkflowTargetOptions.budget`) for a paid Workflow. The port runs inside the
Workflow Store transaction. `available` confirms an active funded window;
it may remain true when no unspent slots remain so a recorded step can replay
or a waiting step can complete. `consume` must durably reserve a unique,
one-based decimal `slot` and return its `holdId`, `admittedAt` and `expiresAt`.
The injector owns issuance, uniqueness, reservation reconciliation, and the
funding decision. A missing port on an instance created for paid execution
blocks new execution. An instance created without the port cannot silently
switch to paid execution.

For mixed prices in one organization, the executor instead supplies the
synchronous, side-effect-free `workflowBudgetFor(organization, workflowUid)`
selector. It must return a paid port or explicit `null` for each UID; an
exception or missing result is not a free decision. The single `workflowBudget`
port remains the default for environments that do not use the selector. The
initial paid/free decision is saved on each new Workflow namespace. Subsequent
instance creation and execution require the selected mode to match the saved
one. A saved free namespace stays free when another UID gains a paid port;
it is not accidentally charged. A saved paid namespace cannot become free
because its port is missing or a restart selector returns `null`. An
incorrect paid selection for a saved free namespace is rejected as well.
Reads, instance export, termination, and DELETE do not require a functioning
pricing selector.

Older namespaces without a saved decision are not guessed from the current
single port. One bounded page can establish a mode from exactly one instance
with an explicit persisted paid/free flag. An empty or larger unclassified
namespace requires an explicit trusted UID selector; a conflicting observed
instance flag still blocks adoption. Unknown legacy instances cannot execute
until an operator resolves their classification. This is a local migration
boundary, not a Form or HTTP contract change.

The first start reserves one slot after selection is confirmed and before
opening the guest. An unopened start may reuse its still-valid permit; if its
failure proves that no guest ran and the permit expires, a new funded window
can reserve a different slot. A resumed instance checks the current active
window without consuming another start. Each new `step.do` attempt reserves
one slot before invoking its effect. An unconfirmed attempt keeps its permit
pending across owner recovery and cannot be rerun or reallocated without an
operator resolution. The meter stays open while such an attempt is unresolved,
including after physical retirement. Only an attempt known to have stopped
before invoking the effect can release that barrier without a result. Its
unconsumed work does not produce a billable event. Initial `sleep` and
`waitForEvent` checkpoints reserve
and record a slot in their transaction, including immediate completions.
Recorded results, wake completion, and replay add no slots. Denial, expiry,
missing budget authority, and budget errors suspend before a new guest effect.

Each paid meter event retains the exact permit used for that execution. A
`step.do` event uses its actual result commit time even if that time falls in
a later funding window; the old permit remains attached for settlement review.
Free execution leaves the `permit` field absent. The port does not create a
UsageRecord or activate a price. A private issuer and settlement reconciler
must verify each permit and handle spent slots without confirmed results.
