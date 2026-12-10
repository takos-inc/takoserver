# Takoform Host API v2 Adoption (Retained Compatibility)

> **Status:** Takoform v1 (`takoform.com/v1`, `/.well-known/takoform`, `/takoform/v1`) is Takoserver's primary Host API on both Cloudflare Workers and Bun/Docker self-host. Host API v2 (`forms.takoform.com/v2`) remains retained on the Bun self-host entry for existing native Linux x86-64 `workerd` installations and can run alongside Takoform v1 on an HTTPS origin during transitions.

This document summarizes Takoserver's Host API v2 implementation ([Host API v2 spec](https://takoform.com/spec/host-api/v2/)) and operator setup.

## Implementation Boundary

```text
HTTP request → authentication → v2 engine → atomic SQL acceptance
                                    ↓
                         Resource + Operation + replay
                                    ↓
                         explicit background executor
                                    ↓
                         selected backend / reconciliation
```

- `src/takoform-v2/routes.ts` handles wire framing; the v2 engine owns authorization, generations, idempotency, and operation state over the atomic `Sql` port.
- Backends report explicit completion, partial failure, `no_effect` (only when delayed previously authorized sends are excluded), `continue` (after durable checkpointing, re-eligible after 1s), or `unknown` (reconciled with backoff without creating duplicate targets).
- Read requests never execute operations; background execution runs via `tickTakoformV2()` (1s interval on Bun) independently of legacy `tick()` maintenance (30s).
- `forms` defines complete public Forms advertised at `/support`; code-only `retainedForms` supports read/replay/recovery/delete of already accepted historical resources without accepting fresh creates or updates.
- `TAKOSERVER_TAKOFORM_V2_CURSOR_KEY` (32+ random bytes, canonical unpadded base64url) authenticates pagination cursors; keep it stable across restarts and outside logs/source.

## Organization Ownership and Credential Permissions

- Each organization owns one v2 Space equal to its organization ID, under stable principal `org:<organizationId>`.
- Authorized organization API keys (`resources:read` for reads; `resources:write` for reads and mutations) and the owner's browser session (selecting `takoform-organization`) share `org:<id>`, so rotating an API key never strands resources.
- Because credentials under one organization share the idempotency-key namespace, clients must generate distinct operation keys per request.

## Normal application and operator setup

Required operator settings when mounting Host API v2 (`/apis/forms.takoform.com/v2` and `/.well-known/takoform/v2`):

| Setting | Purpose |
| --- | --- |
| `TAKOSERVER_PUBLIC_ORIGIN` (Bun) / `PUBLIC_ORIGIN` (Worker) | Bare external HTTPS origin for this Host (v2 requires HTTPS). |
| `TAKOSERVER_TAKOFORM_V2_CONFIG` | Strict non-secret JSON containing HTTPS `documentation` and `authenticationDocumentation` URLs plus optional `sqliteMigrationSet`, `workerBundle`, and `staticAssetBundle` held-artifact blocks. |
| `TAKOSERVER_TAKOFORM_V2_CURSOR_KEY` | 32+ random bytes encoded as unpadded base64url. |

Minimal non-secret config with no Form backends enabled:

```json
{
  "documentation": "https://host.example/docs/resources",
  "authenticationDocumentation": "https://host.example/docs/access"
}
```

Optional local Linux x86-64 Worker runtime settings: `TAKOSERVER_WORKERD_BINARY`, `TAKOSERVER_WORKFLOW_EXECUTION_GUARD_BINARY`, `TAKOSERVER_V2_WORKER_PRIVATE_PLANES`, `TAKOSERVER_V2_WORKER_RUNTIME_BOOT`, `TAKOSERVER_V2_WORKER_ENDPOINT_HTTPS=1` (with `TAKOSERVER_WORKER_ENDPOINT_SUFFIX` and `TAKOSERVER_WORKERD_TLS_*`), and `TAKOSERVER_RUNTIME_INPUT_SEAL_KEYRING`.

## Bun self-host Form support

- **Artifact-only profile:** Configuring `SQLiteMigrationSet`, `WorkerBundle`, or `StaticAssetBundle` blocks in `TAKOSERVER_TAKOFORM_V2_CONFIG` composes `SQLiteMigrationSet 0.4.0`, `WorkerBundle 0.2.0`, and `StaticAssetBundle 0.2.0` (verified byte custody only).
- **Complete local Worker profile:** Advertised only when **all** prerequisites pass at startup — pinned `workerd`, `workerBundle` + `staticAssetBundle` targeting `selfhost-v2-worker-primary`, Actor + Workflow boot with `workflow-execution-guard`, all five private planes (`sqlite`, `kv`, `objectBucket`, `queue`, `queueProducer`), and clean owner restore:
  - `ModuleWorker 0.3.0`, `WorkerVersion 0.5.0`, `WorkerDeployment 0.4.0`, `WorkerCronTrigger 0.3.0`
  - `SQLiteDatabase 0.2.0`, `SQLiteMigrationApplication 0.4.0` (when `sqliteMigrationSet` is configured), `EdgeKVNamespace 0.2.0`, `ObjectBucket 0.2.0`
  - `AtLeastOnceQueue 0.2.0`, `QueueConsumer 0.3.0`, `ActorNamespace 0.3.0`, `DurableWorkflow 0.3.0`
  - `WorkerEndpoint 0.3.0` (additionally requires `TAKOSERVER_V2_WORKER_ENDPOINT_HTTPS=1`, wildcard TLS cert/key, and `TAKOSERVER_WORKER_ENDPOINT_SUFFIX`)

Partial Worker configurations fail closed and do not advertise a reduced v2 Worker subset. For existing `v1.0.0` installations, see [Upgrading from v1.0.0](self-host-operations.md#upgrading-from-v100).
