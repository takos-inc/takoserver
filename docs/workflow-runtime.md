# Workflow Runtime Implementation

This document summarizes Takoserver's internal durable workflow persistence, guarded self-host execution carrier, and library entrypoints ([ADR 0010](adr/0010-durable-workflow-has-no-provider-owner.md)).

## Architecture & Source Ownership

- **[`src/workflow/`](../src/workflow/):** Owns instance persistence, step journaling, durable event delivery, termination fences, and the execution coordinator.
- **[`src/workflow/workflow-instances.ts`](../src/workflow/workflow-instances.ts):** Persists instance identity, status, step receipts, event retention, and expiry behind the atomic `Sql` port (shared by self-host SQLite and managed SQL adapters). Public instance IDs are scoped per tenant and `DurableWorkflow` incarnation; events commit atomically before `sendEvent` resolves.
- **Durable target data vs execution authority:** `createWorkflowResourceGraphReader` reads persisted `DurableWorkflow` + `ModuleWorker` relations in one SQL snapshot as factual metadata only; execution always requires active Form support and verified class-export binding closure.
- **Step determinism & retries:** Normalized `retryDelaysSeconds` arrays are journaled on first use and replayed verbatim across code updates. Step results are data-only encoded and committed before returning; SQL infrastructure failures never fabricate application `step_failed` outcomes.

## Guarded Self-Host Execution (`workflow-execution-guard`)

Self-hosted `DurableWorkflow` execution runs inside isolated `workerd` executions supervised by [`services/workflow-execution-guard`](../services/workflow-execution-guard) (zero-dependency Linux x86-64 Go binary built from the same checkout; see [release-assets.md](release-assets.md#workflow-execution-guard)):

- Communicates over Host-private Unix sockets under `<dataRoot>/s/` with one-use frame journals and an HTTP turn controller.
- Enforces termination-intent fences before committing terminal writes or claiming new steps.
- Denies arbitrary outbound network access from Workflow runtime isolates and exposes only declared, UID-pinned private service/data bindings.

## Host-runtime library entrypoints

Three internal source-library entrypoints expose the workflow runtime to Host embedders without defining a new public API or provider extension:

| Entrypoint | Exports |
| --- | --- |
| `@takoserver/core/workflow-runtime` | Platform-neutral instance store, step/event coordinator, and persistence ports. |
| `@takoserver/core/workflow-runtime/transport` | In-memory one-use frame journal, HTTP turn controller, and bundled trusted bootstrap source/digest. |
| `@takoserver/core/workflow-runtime/workerd` | Linux/Bun guarded execution carrier (`workflow-execution-guard`), resolved `WorkerVersion` graph compilation, and per-execution preparation/disposal. |

Enabling `DurableWorkflow` on a self-hosted Bun Host requires `TAKOSERVER_WORKERD_BINARY`, `TAKOSERVER_WORKFLOW_EXECUTION_GUARD_BINARY`, `TAKOSERVER_V2_WORKER_RUNTIME_BOOT` (with `workflow.maximumRegistrations`), and all five private planes (see [Self-host operations](self-host-operations.md#3-configuration)).
