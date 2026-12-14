# ActorNamespace local execution candidate

2026-12-12. This documents the hidden `ActorNamespace/1.0.0` implementation candidate in Takoserver Next. It is not a claim of Form conformance or provider availability.

## Contract and integration

`src/edge/actor-form.ts` validates the exact two-field namespace spec, the immutable `worker` and `className`, and the pinned ModuleWorker reference. The Form is `listed: false`. The hidden application catalog claims each `(worker UID, className)` in the Host transaction and checks class proofs across current and pending weighted Versions. The reference index prevents deleting a referenced Worker or a namespace bound by a caller Version. A completed delete or proven no-effect failure on first creation releases the class claim.

`createActorTarget` accepts the organization store, a local runtime and a trusted `prepare(workerUid, className)` port. `prepare` must check the active Deployment and every accepted pending allocation. It returns `ready`, `no-deployment`, `class-abi-mismatch`, or `unavailable`. Management receipts and namespace state are persisted under the organization. Deletion writes a fence before invoking runtime retirement; a failed retirement stays unresolved for reconciliation. `assertActive` returns the namespace's worker, class, generation and epoch and rejects stale epochs. The Host must check current authorization and Deployment before each data-plane invocation. The selected context stays fixed for that event. Preflight checks run again after asynchronous admission.

`createActorService` is the Node adapter for the current selector and local runtime. Its trusted execution port loads a class from the selected immutable executable. It checks the installed caller's declared Actor Binding, current paid serving access, selected Version and namespace epoch before dispatch. The adapter does not advertise the Form or supply an executable loader or socket broker.

`LocalActorRuntime` takes a trusted selector that returns a constructible Actor class, isolated declared `env`, version UID and a physical `terminate()` proof callback for the selected execution context. The runtime validates the prototype ABI without calling accessors, constructs a fresh instance, runs optional `start`, and serializes turns per Actor ID. A SQLite write lease per Actor ID serializes runtime instances sharing one local root while allowing distinct IDs to progress. The response body keeps the lease and turn occupied until its stream finishes or is cancelled. Namespace deletion fences new turns, then acquires existing ID leases to drain other runtime instances before deleting SQL files. The per-Actor SQL file is keyed by namespace UID and Actor ID and survives context recreation. Alarm state retains separate `next` and `delivering` slots so a failed callback does not erase the delivery obligation.

`createActorNamespaceBinding` computes stable namespace-scoped name IDs and disjoint unique IDs synchronously. Stub construction does not contact the control plane. `stub.fetch` delegates the actual authority and Deployment check to the runtime port and streams the request. Host-created 500 responses resolve the call.

The local runtime records `actor-requests/1.0.0` and `actor-duration-ms/1.0.0` in the organization Store under the namespace UID. These are separate from ModuleWorker `worker-requests`: a Caller Binding dispatch does not add an Actor event to that Worker meter. After selection, epoch and serving authorization, each turn gets a durable meter row before constructing the instance. A `fetch` callback, delivered socket message frame, or alarm callback adds one request event before invocation, including callbacks that return 500 or fail. A committed socket upgrade adds a separate connection event. Terminal socket close/error callbacks occupy measured instance time but add no frame request. Missing sockets and rejected authorization add no event. Each dispatch and alarm retry is a distinct attempt. A reserved turn rechecks placement and authorization before constructing the instance. A refusal at that point retires its context without counting a request or duration. The per-ID lease orders both callback and meter writes across local runtimes sharing the root.

Duration starts just before construction and ends after the selected execution context's `terminate()` proof, including `start`, callbacks and response-stream lifetime. It excludes queued lease wait and broker-held idle sockets after the turn. The row remains open during a stream and across an uncertain termination or store failure. Event timestamps are captured synchronously with invocation, with no storage delay between the final grant and the callback. Finalization atomically indexes all events and the completed turn under each UTC minute it touches and removes the open row. `runtime.meter(namespaceUid, from, to)` (also reachable through `createActorService(...).runtime`) is an internal, organization-scoped read for one UTC minute or a boundary-split subinterval `[from, to)` in Unix milliseconds. It scans only that minute's completed turns and the namespace's open turns, returns canonical decimal `requests` and `durationMs` quantities, allocates completed turn duration by exact overlap, and rejects a range touched by any unresolved turn. Restart and namespace retirement retain completed meter rows. A process crash can leave an open row: the runtime does not infer a stop time or present that interval as settled usage. Use the trusted recovery callback below with independent termination evidence before reporting such usage. A single turn spanning over 1,440 UTC minutes cannot be finalized by this local index and remains unresolved rather than being partially counted.

An operator can call `runtime.closeMeter(namespaceUid, from, to)` for a finished UTC minute or a subinterval split at a billing, stop or deletion boundary. The trusted clock must have reached `to`. A single Store transaction checks initialization, all unresolved turns starting before the cutoff, and the completed turns. It advances the namespace cutoff only after a successful read. New work may start exactly at that cutoff. Delayed claims and clock rollback cannot introduce earlier turns, even after restart. A later cutoff seals any intervening unbilled gap and leaves earlier evidence readable. The caller must still split intervals at every actual funding boundary.

An active namespace proves initialization. The `everReady` marker retains this proof after deletion. An unknown namespace, a deletion still in progress or a retired namespace without this proof cannot supply a final zero. `meter()` remains available for diagnostic reads without closing a range. Both calls require trusted operator access to this specific organization.

For the isolated request-funded trial, the trusted Node adapter may provide `requestBudgetFor(organization, namespaceUid)`. A returned `ActorRequestBudget` opts that UID into paid request admission; explicit `null` keeps it free. A configured resolver returning `undefined` fails closed. The decision is stored per UID. Once paid, a missing or null port cannot silently turn it free after restart. Before opening a guest, the runtime checks `available`; before constructing the instance it calls `consume` for each fetch, delivered frame or alarm attempt. After `start` and authorization waits it rechecks `available` against the same hold immediately before callback entry, even if no new slots remain. A failed, revoked or expired permit prevents callback entry. A committed socket upgrade needs a second permit before broker commit; an absent second slot leaves the connection uncommitted. Terminal socket close/error cleanup does not consume a request slot. No new HTTP wall deadline or duration cap is imposed.

The first free or paid decision is fixed for that UID. A conflicting
selection blocks execution. The isolated trial does not migrate an existing
namespace between pricing modes. The trusted recipient calls
`registerActorRequestWindow` in the same Store transaction that installs a
grant. This records its ID, interval and maximum so an unused reservation
can be closed with a verified zero. Missing registration or a mismatch keeps
it unresolved. The final cutoff may shorten the registered period.

Each spent permit has a durable organization-scoped row keyed by its original hold and positive decimal slot. The row binds the execution ID, event kind and admission interval; reusing a slot fails. Only an actual callback or committed connection produces an event, and finalization links that event to its spent permit. An unused spent slot is not an inferred request. `runtime.closeFundedRequests(namespaceUid, from, to, holdId, maxQuantity)` returns `{ requests, durationMs, requestHoldId }` after checking the same source closure conditions plus a unique matching slot within `1..maxQuantity` and the original event timestamp inside the permit interval for every request event. Unknown, mixed-hold, expired or legacy unpermitted events leave that page pending instead of being reassigned to a new hold. It does not settle money or expose a public usage API.

The caller must split at each 60-second UTC boundary and at billing, `stoppedAt`, and DELETE cutoffs before settlement, and must avoid assigning post-cutoff usage to an Allowance. This local candidate has no settlement writer or public usage API. `actor-storage-byte-seconds/1.0.0` is unsupported: SQLite file sizes or snapshots do not prove the exact time integral of durable bytes, so no value is estimated or emitted. The frozen Edge Meters 1.0.0 reference is Takoform Forms commit `fda21a944123654a533a15865d69a72231ec7298`, `spec/meters/1.0.0/index.md`.

The socket broker is a required trusted port. It owns handshake reservation and branded 101 responses, socket identity, attachment persistence, transport queues, close codes and hibernation. The runtime loads the broker's live socket list before `start`, forwards socket callbacks serially, validates portable frame/attachment/close bounds at its facade, and settles terminal callbacks once. The broker must ensure only a direct client upgrade reaches `runtime.fetch(..., allowUpgrade: true)`; Caller Binding calls use `false`.

For a paid upgrade, the broker must additionally implement `commitFunded(response, execution, permit)`. The trusted broker enforces the permit expiry at the physical connection commit instant and returns either `{ kind: "committed", execution, permit, committedAt }` or `{ kind: "not-committed", execution, permit }` as proof of no connection. The runtime stores a pending upgrade marker under the exact execution owner before calling the broker. It checks the returned execution and permit, verifies that `committedAt` is no earlier than the stored send time and earlier than the original permit expiry, and records that original commit time even when the reply arrives in a later minute. A proven no-effect result records no connection request. A missing port cannot commit a paid upgrade. Free execution keeps the legacy `commit` path. The original fetch is recorded before sending the upgrade. A final permission check after that write can still prevent submission. The broker must preserve the original outcome if a cancellation or discard follows its physical acceptance.

A lost reply, thrown call, mismatched proof, impossible timestamp or abort with unknown broker effect keeps the pending marker and execution owner. Physical `terminate()` is still awaited. The ordinary stop writer and a termination-only recovery proof cannot remove that row or settle its meter; recovery also needs a read-only `lookupFunded(execution, permit)` on the trusted broker. On the next claim or retirement the runtime requests that record and the executor’s independent `recorded` termination proof. Unknown or mismatched answers retain the hold. A matching reply appends the original event at most once, without submitting another upgrade. No extra HTTP wall deadline is introduced.

## Execution ownership and deadlines

Under the per-ID lease the Host reserves a random execution ID in the Store
before asking the executor to open a context. The operator receives a ticket
scoped to its organization, namespace, hashed Actor ID and execution ID.
Keep it with the execution owner. Never expose it to application code.
An explicit null selection proves no launch. A failed open with an uncertain
effect keeps the reservation. Rejected preflight checks still terminate a
context returned by the executor.

The Host stages callback timestamps, discards unused upgrade reservations,
terminates the selected execution and releases the owner in the same
transaction that publishes its final meter rows. If the process is lost,
the next turn for this ID and DELETE cannot start a replacement or remove
state on the strength of the file lock alone. A fresh observation also
refuses to claim zero activity for an unknown owner. Other IDs can run.

The optional trusted `recover` callback must inspect the exact ticket and
confirm context, stream and pending upgrade closure. Supply the actual
stop time and use `recorded` for a staged result. If the owner disappeared
before staging, the operator needs independent proof of no application
entry or the exact measured callback history. A stale ticket, absent proof,
future timestamp or incompatible result keeps the operation unresolved.
The journal cannot manufacture facts missing from the underlying executor.

Startup has a 30-second wall deadline covering construction and `start`.
Alarm and socket callbacks have 900 seconds. An HTTP response has no
independent wall deadline. A trusted executor can signal active CPU
exhaustion through `cpuExhausted`. The Host returns 504 before response
headers and reports an interrupted response body as `response_aborted`.
Caller cancellation uses `request_aborted`. A timeout does not itself
release the Actor ID. A blocked synchronous callback still needs physical
interruption by the execution substrate.

## Remaining conformance work

This local candidate must remain hidden. SQLite leases only coordinate runtimes sharing one root and filesystem; distributed placement still needs a durable lease or single-owner placement with fencing across every capability and measured child retirement. The injected executable loader and socket broker have no production implementation here, so actual process isolation, durable hibernation, one-use 101 aliases, and transport backpressure are unproven. The local runtime enforces asynchronous startup and callback deadlines. Reliable cancellation of synchronous guest code and the 30-second active CPU limit require the execution port to interrupt the actual isolate and report exhaustion. SQL supports safe single statements, private DDL, transactions, bounded values and rollback, but the full Actor PRAGMA/introspection grammar and result/error matrix still need conformance tests. The preparation port still needs a qualified compiler and deployment backend under failure injection. No separate-process, provider or deployment evidence exists.

Do not add this Form to advertised `GET /forms` until those gaps and the frozen ActorNamespace 1.0.0 suite pass end to end. The frozen reference is Takoform Forms commit `fda21a944123654a533a15865d69a72231ec7298`, `spec/forms/ActorNamespace/1.0.0/index.md`.

## Local verification

The focused runtime, target and Node adapter cases live in `tests/actor-runtime.ts` and `tests/actor-service.ts` and require the existing esbuild-to-Node test runner because the core model contains TypeScript parameter properties. Native SQL cases live in `tests/actor-sql.ts` and run with `node --experimental-strip-types --test`. The Bun-discovered cases include `tests/actor-form.test.ts`, `tests/actor-binding.test.ts` and `tests/actor-admission.test.ts`. The last uses the real Host with synthetic compiler receipts to check uniqueness before and after delivery, Worker deletion protection, class proof across weighted Versions and claim release. These checks exercise a synthetic organization and local files only; they do not establish a production lease, broker, provider, or data-plane serving result.

## Final usage after deletion

Accepting a DELETE starts the non-chargeable interval. On confirmed
deletion the Host saves only the UID, Form and original cutoff on the
historical Settlement binding, atomically with removing the live Resource.
A funded interval ending by that cutoff can still be verified after the
ordinary operation receipt has expired. A missing or mismatched proof
cannot establish the Form of a missing Resource. A late reading still
requires the original reservation and closed execution evidence. This
record alone grants no execution, data access or spending authority.
