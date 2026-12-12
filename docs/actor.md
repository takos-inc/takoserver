# ActorNamespace local execution candidate

2026-12-12. This documents the hidden `ActorNamespace/1.0.0` implementation candidate in Takoserver Next. It is not a claim of Form conformance or provider availability.

## Contract and integration

`src/edge/actor-form.ts` validates the exact two-field namespace spec, the immutable `worker` and `className`, and the pinned ModuleWorker reference. The Form is `listed: false`. The owning Host must additionally enforce `(worker UID, className)` uniqueness, the accepted Deployment allocation ABI checks, live Actor Binding deletion protection, and Worker deletion protection under its management transaction.

`createActorTarget` accepts the organization store, a local runtime and a trusted `prepare(workerUid, className)` port. `prepare` must check the active Deployment and every accepted pending allocation. It returns `ready`, `no-deployment`, `class-abi-mismatch`, or `unavailable`. Management receipts and namespace state are persisted under the organization. Deletion writes a fence before invoking runtime retirement; a failed retirement stays unresolved for reconciliation. `assertActive` returns the namespace's worker, class, generation and epoch and rejects stale epochs. The Host must also check current authorization and Deployment before each data-plane invocation and after any asynchronous gap.

`createActorService` is the Node adapter for the current selector and local runtime. Its trusted execution port loads a class from the selected immutable executable. It checks the installed caller's declared Actor Binding, current paid serving access, selected Version and namespace epoch before dispatch. The adapter does not advertise the Form or supply an executable loader or socket broker.

`LocalActorRuntime` takes a trusted selector that returns a constructible Actor class, isolated declared `env`, version UID and a physical `terminate()` proof callback for the selected execution context. The runtime validates the prototype ABI without calling accessors, constructs a fresh instance, runs optional `start`, and serializes turns per Actor ID. A SQLite write lease per Actor ID serializes runtime instances sharing one local root while allowing distinct IDs to progress. The response body keeps the lease and turn occupied until its stream finishes or is cancelled. Namespace deletion fences new turns, then acquires existing ID leases to drain other runtime instances before deleting SQL files. The per-Actor SQL file is keyed by namespace UID and Actor ID and survives context recreation. Alarm state retains separate `next` and `delivering` slots so a failed callback does not erase the delivery obligation.

`createActorNamespaceBinding` computes stable namespace-scoped name IDs and disjoint unique IDs synchronously. Stub construction does not contact the control plane. `stub.fetch` delegates the actual authority and Deployment check to the runtime port and streams the request. Host-created 500 responses resolve the call.

The socket broker is a required trusted port. It owns handshake reservation and branded 101 responses, socket identity, attachment persistence, transport queues, close codes and hibernation. The runtime loads the broker's live socket list before `start`, forwards socket callbacks serially, validates portable frame/attachment/close bounds at its facade, and settles terminal callbacks once. The broker must ensure only a direct client upgrade reaches `runtime.fetch(..., allowUpgrade: true)`; Caller Binding calls use `false`.

## Remaining conformance work

This local candidate must remain hidden. SQLite leases only coordinate runtimes sharing one root and filesystem; distributed placement still needs a durable lease or single-owner placement with fencing across every capability and measured child retirement. The injected executable loader and socket broker have no production implementation here, so actual process isolation, durable hibernation, one-use 101 aliases, and transport backpressure are unproven. The runtime does not yet enforce the 30-second constructor/start and active CPU limits or 15-minute callback limit. SQL supports safe single statements, private DDL, transactions, bounded values and rollback, but the full Actor PRAGMA/introspection grammar and result/error matrix still need conformance tests. The management target's preparation port and the Host's transaction-level uniqueness/reference checks need integration and failure injection. No separate-process, provider or deployment evidence exists.

Do not add this Form to advertised `GET /forms` until those gaps and the frozen ActorNamespace 1.0.0 suite pass end to end. The frozen reference is Takoform Forms commit `fda21a944123654a533a15865d69a72231ec7298`, `spec/forms/ActorNamespace/1.0.0/index.md`.

## Local verification

The focused runtime, target and Node adapter cases live in `tests/actor-runtime.ts` and `tests/actor-service.ts` and require the existing esbuild-to-Node test runner because the core model contains TypeScript parameter properties. Native SQL cases live in `tests/actor-sql.ts` and run with `node --experimental-strip-types --test`. The Bun-discovered cases are `tests/actor-form.test.ts` and `tests/actor-binding.test.ts`. These checks exercise a synthetic organization and local files only; they do not establish a production lease, broker, provider, or data-plane serving result.
