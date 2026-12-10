# Running the Bun Provisioner

Managed Cloudflare capacity and credentials belong to the separate private deployment composition. The public Bun entrypoint (`src/entry-bun.ts`) owns local self-host execution backed by local SQLite, filesystem storage, and the pinned closed-graph `workerd` runtime.

## Ordinary Stable Mode

Relevant Bun runtime variables:

| Variable | Purpose |
| --- | --- |
| `TAKOSERVER_PROVISIONER_TOKEN` | Optional shared credential enabling the authenticated remote provisioner route (unmounted when unset). |
| `TAKOSERVER_DATA_ROOT` / `TAKOSERVER_DB` | Durable local state directory (default `.takoserver`) and optional external control SQLite path. |
| `TAKOSERVER_WORKERD_BINARY` | Absolute path to the pinned closed-graph `workerd` binary. Verified by SHA-256, copied into the private data root, and probed for closed-graph enforcement; any mismatch disables Worker execution fail-closed without falling back to npm `workerd`. |
| `TAKOSERVER_SELFHOST_CONTAINER_DOCKER_SOCKET` / `TAKOSERVER_SELFHOST_CONTAINER_NETWORK` | Opt-in local Docker socket and internal bridge network (both or neither; see below). |
| `TAKOSERVER_SELFHOST_TENANT_RUN_CREDENTIALS` / `TAKOSERVER_SELFHOST_TENANT_RUN_CREDENTIAL_KEY_ID` | Set to `1` to mount `POST /v1/selfhost/tenant-run-credentials` (`resources:write` API key only; 300s Ed25519 bearer signed by a dedicated `0600` key distinct from `TAKOSERVER_SIGNING_KEY_ID`). |
| `TAKOSERVER_WORKER_ENDPOINT_SUFFIX` / `TAKOSERVER_SUFFIXES` | Allowed Worker endpoint hostname suffixes. |
| `TAKOSERVER_WORKERD_TLS_CERT_FILE` / `TAKOSERVER_WORKERD_TLS_KEY_FILE` (or inline `_CERT` / `_KEY`) | Wildcard TLS PEM pair for published Worker HTTPS endpoints. |
| `TAKOSERVER_WORKERD_PORT` / `TAKOSERVER_WORKER_ENDPOINT_PORT` | Retained pre-v2 Worker listener port (default `8788`) and external published port (`443` required to mint `https://` `WorkerEndpoint` URLs; see [ADR 0009](adr/0009-a-self-host-publishes-the-scheme-its-socket-serves.md)). |
| `TAKOSERVER_OPERATOR_PUBLIC_JWK` / `TAKOSERVER_OPERATOR_IDENTITY_PUBLIC_JWK` | Operator signing public key (generated if unset) and optional login-only identity key (never authorizes wallet funding). |
| `PORT` / `TAKOSERVER_DATA_PLANE_PORT` | Control API port (default `8787`) and optional fixed loopback port for KV/SQL data planes. |

The Bun entry rejects `TAKOSERVER_D1_DATABASE_ID`, `TAKOSERVER_R2_BUCKET`, `TAKOSERVER_ZONES`, and the retired `TAKOSERVER_EDGE_FORMS` switch before opening local state. Forward-only SQLite upgrades on Bun do not qualify protected Cloudflare D1 schema waves (see [deploy.md](deploy.md)).

### Local Container backend: source qualification

The opt-in local container runtime (`@takoserver/core/provider-extension/selfhost`: `createDockerHttpRevisionRuntime` and `createSelfhostContainerRuntime`) runs digest-pinned container images on an operator-managed internal Docker bridge network while ignoring ambient `DOCKER_HOST`.

Before pulling or running a revision, the runtime verifies the network's exact name, local `bridge` driver, `Internal=true`, `Ingress=false`, `Attachable=false`, and label `takoserver.installation=local.primary`:

```sh
docker network create --driver bridge --internal \
  --label takoserver.installation=local.primary takoserver-local-containers
```

Enforced defaults & guardrails:
- Per-revision limits: `256 MiB` memory, `0.5 CPU`, `128 PIDs`.
- Refuses `outboundInternet=true`, NUL bytes in environment values, and sensitive variables cleanly with `effect: "none"`.
- A missing runtime journal is treated as unknown state, never proof that a container is absent.

## Worker Storage, Bindings, and Lifecycle

- **Closed module verification:** `WorkerVersion` modules are inspected in an isolated `workerd` snapshot with zero outbound network access before publication.
- **Data-plane bindings:** SQLite (`execute`/`query`/`transaction`), KV, ObjectBucket (`edge.objects` facade per [ADR 0007](adr/0007-objectbucket-joins-the-implementation-catalog.md)), and Queues run over loopback `127.0.0.1` planes authenticated by per-Version tokens; Workers can reach only bindings declared in their Version.
- **Unpublishable receipts & reconciliation:** Provider mutations return typed classified tickets; failures that cannot prove `no_effect` remain open for reconciliation rather than silently re-creating resources ([ADR 0008](adr/0008-a-settled-refusal-about-the-host-is-re-attempted.md)).
- **Queues & Cron:** In-place `QueueConsumer` updates may adjust delivery/DLQ settings only on the same source queue and receiving Worker; target changes require replacement. Cron triggers run on the Host's scheduler and deliver to the active deployment.
- **Process supervision:** Crashed `workerd` children restart with exponential backoff (`100 ms`–`5 s`) only after child exit and port vacancy are proved; `SIGINT`/`SIGTERM`/`SIGHUP` drain in-flight requests and background passes before orderly shutdown.

## Retired Cloudflare ObjectBucket Drain

To observe and delete legacy beta Cloudflare ObjectBucket deployments only, start with `TAKOSERVER_RETIRED_PROVIDER_MODE=cloudflare-object-bucket-drain`, Cloudflare account credentials, and `TAKOSERVER_PROVISIONER_TOKEN`. Drain mode publishes zero current Offerings, disables runtime-input preparation, and rejects `TAKOSERVER_ZONES` and self-host provider settings.
