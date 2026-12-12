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
before instance acceptance and before an execution claim. `open()` runs only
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

The current tests use only synthetic contexts and an in-memory Store. No live
Worker source, provider, deployment, payment system, or production data is
used. A real executor still needs to enforce the selection callback's weighted
Deployment and class ABI decisions, external-effect fencing, scheduling, and
isolation. Form advertising must remain disabled until those conditions are
verified end to end.
