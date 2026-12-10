# Takoserver

Takoserver is the open-source [Takoform](https://takoform.com)-native PaaS. Declare Workers, SQLite databases, KV namespaces, object buckets, queues, Actors, Workflows, and containers in standard OpenTofu or Terraform definitions using [`takos-inc/edge`](https://github.com/takos-inc/terraform-provider-edge) and [`takos-inc/takoform`](https://github.com/takos-inc/terraform-provider-takoform), and run them on Takoserver Cloud or self-hosted on your own Linux server or Docker host.

This AGPL-3.0 repository contains the Host and its self-host runtime. Both the Cloudflare Worker entry (`api.takoserver.com`) and the Bun/Docker self-host entry natively implement **Takoform v1 (`takoform.com/v1`, [spec](https://takoform.com/spec/v1/))** and Edge Forms `1.0.0`. Host API v2 (`forms.takoform.com/v2`) remains retained on the Bun entry for existing native Linux x86-64 `workerd` deployments.

## Managed Cloud (`takoserver.com`)

- **Endpoint:** `https://api.takoserver.com` (Discovery: `GET /.well-known/takoform`, Forms: `GET /takoform/v1/forms`, Developer Console: `https://api.takoserver.com/account`).
- **Free tier:** **$1.50/month free credit** for personal organizations with no credit card required (auto-rolling `utc-month` allowance; `standing` allowances draw from purchased balance only). Paid plans and wallet top-ups are operator-controlled via the Org Wallet payment method (`https://takoserver.com/payment-methods/org-wallet/1.0.0`, `taxMode: exclusive`, internal USD micros where `1 USD = 1,000,000 micros`).
- **Managed base domains:** Worker Endpoints publish under managed HTTPS base domains (`*.apps.takoserver.com` and `*.apps.takos.jp`).
- **Authentication:** Zero-JS `/account` console supporting Google OAuth, opt-in GitHub OAuth (`TAKOSERVER_GITHUB_MIN_ACCOUNT_AGE_DAYS`, verified primary email), and Takos ID with symmetric verified-email convergence; Takoform v1 Direct Login (`POST /takoform/v1/login` with browser approval at `/takoform/v1/login/approve`); opt-in Federated OIDC login exchange (`POST /takoform/v1/login/federated`); and scoped organization API keys (`resources:read`, `resources:write`, `ai:invoke`, `wallet:read`). Organization suspension is enforced across both browser sessions and API keys.

### Deploy to Takoserver Cloud with OpenTofu

Published providers (`v1.0.1`):
- `takos-inc/edge`: [Terraform Registry](https://registry.terraform.io/providers/takos-inc/edge/latest) · [OpenTofu Registry](https://search.opentofu.org/provider/takos-inc/edge/latest)
- `takos-inc/takoform`: [Terraform Registry](https://registry.terraform.io/providers/takos-inc/takoform/latest) · [OpenTofu Registry](https://search.opentofu.org/provider/takos-inc/takoform/latest)

```hcl
terraform {
  required_version = ">= 1.11.0"
  required_providers {
    edge = {
      source  = "takos-inc/edge"
      version = ">= 1.0.1, < 2.0"
    }
  }
}

provider "edge" {
  endpoint = "https://api.takoserver.com"
  # Reads TAKOFORM_TOKEN and TAKOFORM_ALLOWANCE_ID from the environment.
}

resource "edge_kv_namespace" "cache" {
  name = "app-cache"
}

resource "edge_sqlite_database" "main" {
  name = "app-db"
}
```

## Quick Start (Self-Host)

### Option 1: Local Bun Host (~2 minutes)

Requires Bun (`1.4.3`, matching `.bun-version`), `curl`, and `jq`:

```sh
git clone https://github.com/takos-inc/takoserver
cd takoserver
bun install --frozen-lockfile

export TAKOSERVER_PUBLIC_ORIGIN="http://127.0.0.1:8787"
export TAKOSERVER_TAKOFORM_V1_CONFIG='{"name":"Local Takoserver","publicForms":true,"login":true}'
export TAKOSERVER_TAKOFORM_V1_CURSOR_KEY="$(bun -e 'console.log(Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"))')"
export TAKOSERVER_V1_PUBLIC_ARTIFACT_FETCH_ENABLED=true

bun --no-env-file src/entry-bun.ts
```

Verify discovery and live Edge Forms `1.0.0`, then sign in with the generated `.takoserver/operator-key.jwk` and mint an organization API key:

```sh
B="http://127.0.0.1:8787"
curl -sS "$B/.well-known/takoform" | jq .
curl -sS "$B/takoform/v1/forms" | jq '[.items[].form]'

ASSERTION=$(TAKOSERVER_OPERATOR_KEY=.takoserver/operator-key.jwk \
  TAKOSERVER_PUBLIC_ORIGIN="$B" \
  bun --no-env-file scripts/operator-key.ts sign-in google operator operator@localhost Operator)
SESSION=$(jq -n --arg assertion "$ASSERTION" \
  '{provider:"google",method:"operator-assertion",$assertion}' |
  curl -sS --fail-with-body -H 'content-type: application/json' --data @- "$B/v1/sessions" | jq -r .sessionToken)
ORG=$(curl -sS --fail-with-body -H "authorization: Bearer $SESSION" \
  -H 'content-type: application/json' --data '{"name":"Local Org"}' \
  "$B/v1/organizations" | jq -r .organization.id)
export TAKOFORM_TOKEN=$(curl -sS --fail-with-body -H "authorization: Bearer $SESSION" \
  -H 'content-type: application/json' \
  --data '{"name":"local-v1","scopes":["resources:read","resources:write"],"expiresInSeconds":86400}' \
  "$B/v1/organizations/$ORG/api-keys" | jq -r .secret)
```

Create a resource via `provider "edge"` (`endpoint = "http://127.0.0.1:8787"`, `allow_insecure_loopback = true`) or directly over HTTP:

```sh
OP=$(curl -sS --fail-with-body -X POST "$B/takoform/v1/resources" \
  -H "authorization: Bearer $TAKOFORM_TOKEN" \
  -H 'content-type: application/json' \
  -H "idempotency-key: create-app-cache-$(date +%s)" \
  --data '{"form":"https://edge.forms.takoform.com/forms/EdgeKVNamespace/1.0.0/","name":"app-cache","spec":{}}' | jq -er .id)
curl -sS --fail-with-body -H "authorization: Bearer $TAKOFORM_TOKEN" \
  "$B/takoform/v1/operations/$OP" | jq .
```

Loopback HTTP (`http://127.0.0.1:<port>` / `http://localhost:<port>`) is permitted for local Takoform v1 evaluation; any non-loopback deployment must use a canonical `https://` `TAKOSERVER_PUBLIC_ORIGIN` behind TLS termination.

### Option 2: Docker & Compose (~5 minutes)

See [Docker and Compose self-host](docs/self-host-docker.md). The default `Dockerfile` runs as UID/GID 1000 with `TAKOSERVER_V1_PUBLIC_ARTIFACT_FETCH_ENABLED=true`, exposing all 8 local Takoform v1 storage, queue, artifact, and SQLite migration Forms on `127.0.0.1:8787`. For a containerized Linux x86-64 build that includes the pinned closed-graph `workerd` and `workflow-execution-guard`, use `Dockerfile.workers` in the [Full-Workers Docker image](docs/self-host-docker.md#full-workers-docker-image-dockerfileworkers-linux-x86-64) section.

### Option 3: Native Linux x86-64 with `workerd`

To serve self-hosted Workers over HTTPS on Linux x86-64 (glibc 2.38+, pinned closed-graph `workerd`, Go-built `workflow-execution-guard`, wildcard DNS/TLS on TCP 443, and a reverse proxy such as Caddy for the control API), follow [First install and first use](docs/self-host-operations.md#first-install-and-first-use).

## Supported Profiles & Forms

A Takoserver Host advertises **only** the Forms backed by its actual configured runtime — unsupported capabilities are omitted and refused fail-closed, never simulated. Always inspect `GET /takoform/v1/forms` on the target Host.

### Takoform v1 (`takoform.com/v1`) — Edge Forms `1.0.0`

| Profile | Live Edge Forms `1.0.0` | Backing Runtime |
| --- | --- | --- |
| **Bun / Docker minimal** | `EdgeKVNamespace`, `ObjectBucket`, `SQLiteDatabase`, `AtLeastOnceQueue` (4 Forms) | Local SQLite and filesystem stores under `<dataRoot>/takoform-v1/`. |
| **Bun / Docker standard** (`TAKOSERVER_V1_PUBLIC_ARTIFACT_FETCH_ENABLED=true` or `TAKOSERVER_V1_HELD_ARTIFACTS`) | Adds `WorkerBundle`, `StaticAssetBundle`, `SQLiteMigrationSet`, `SQLiteMigrationApplication` (8 Forms) | Verified exact-SHA-256 artifact custody (direct HTTP 200 strict JSON manifests, zero redirects) and real SQL DDL execution against local `SQLiteDatabase` files. |
| **Bun + Docker container runtime** (`TAKOSERVER_SELFHOST_CONTAINER_DOCKER_SOCKET` + `TAKOSERVER_SELFHOST_CONTAINER_NETWORK`) | Adds `Container` (up to 9 Forms) | Digest-pinned images on an operator-owned internal Docker bridge (`outboundInternet=true` and sensitive vars refused cleanly with `effect: "none"`). |
| **Linux x86-64 `workerd` Workers** (native or `Dockerfile.workers`) | Adds `ModuleWorker`, `WorkerVersion`, `WorkerDeployment`, `WorkerCronTrigger`, plus optional `WorkerEndpoint` (TCP 443 TLS + suffix), `QueueConsumer` (Queue plane), `ActorNamespace` (Actor boot), and `DurableWorkflow` (`workflow-execution-guard` + Workflow boot) (up to 16 Forms, 17 with `Container`) | Pinned closed-graph `workerd` and fail-closed runtime prerequisite checks. |
| **Managed Cloud (`takoserver.com`)** | Edge Forms `1.0.0` for Workers, artifacts, storage, queues, Actors, Workflows, and custom domains | Backed by Cloudflare Workers for Platforms in the separately operated managed deployment. |

### Host API v2 (`forms.takoform.com/v2`) — Retained Compatibility

When `TAKOSERVER_TAKOFORM_V2_CONFIG` and the native Linux x86-64 Worker prerequisites are configured, the Bun Host serves up to 16 v2 Forms (`0.2.0`–`0.5.0`) at `/apis/forms.takoform.com/v2`. Both v1 and v2 may run side-by-side on an HTTPS origin during transitions. See [Takoform Host API v2 adoption](docs/takoform-v2.md).

## Key Runtime Mechanics

- **Async Operations & concurrency:** Every create, update, or delete returns `202 Accepted` with an Operation ID; poll `GET /takoform/v1/operations/{id}` until `succeeded` or `failed`. Mutations require `Idempotency-Key`; updates and deletes require `Expected-Generation`.
- **Organization ownership:** Resources belong to an organization (`org:<id>`). API keys and owner sessions act under the same principal, so key rotation never strands resources.
- **Content-addressed artifacts:** `WorkerBundle`, `StaticAssetBundle`, and `SQLiteMigrationSet` pin immutable HTTPS manifest URLs and exact SHA-256 digests verified before custody is confirmed.
- **Dependency-safe deletion:** Resources bound by UID (databases, KV namespaces, buckets, queues, services, Actors, Workflows) cannot be deleted while dependents remain attached.
- **Host-owned supply only:** Takoserver executes resources on operator-owned capacity and never onboards tenant BYOC cloud credentials. It works standalone with Takoform and does not depend on Takosumi.

## Essential Configuration

The Bun entry (`src/entry-bun.ts`) refuses to start unless at least one of Takoform v1 or v2 is configured, and rejects Cloudflare-only variables (`TAKOSERVER_D1_DATABASE_ID`, `TAKOSERVER_R2_BUCKET`).

### Takoform v1 Core Settings

| Variable | Purpose |
| --- | --- |
| `TAKOSERVER_PUBLIC_ORIGIN` | Canonical bare `https://` origin behind TLS termination, or loopback `http://127.0.0.1:<port>` / `http://localhost:<port>` for local v1 evaluation. |
| `TAKOSERVER_TAKOFORM_V1_CONFIG` | Strict non-secret JSON, e.g. `{"name":"My Takoserver","publicForms":true,"login":true}`. Optional fields: `basePath` (default `/takoform/v1`), `allowPlainHttpPrivateInputs`, `enableSettlement`. |
| `TAKOSERVER_TAKOFORM_V1_CURSOR_KEY` | 32+ random bytes as canonical unpadded base64url. Keep stable across restarts. |
| `TAKOSERVER_TAKOFORM_V1_PRIVATE_INPUTS_KEY` | Optional 32+ byte base64url key enabling encrypted apply-time `privateInputs` staging. |
| `TAKOSERVER_V1_PUBLIC_ARTIFACT_FETCH_ENABLED` | Set to `true` (`Dockerfile` default) to fetch verified public HTTPS artifacts for `WorkerBundle`, `StaticAssetBundle`, `SQLiteMigrationSet`, and `SQLiteMigrationApplication`. |
| `TAKOSERVER_V1_HELD_ARTIFACTS` | Optional JSON array of operator-held artifact grants (`{url, sha256, objectKey, grants}`) stored in the local object store. |
| `TAKOSERVER_V1_TARGET_KEY` | Logical target identifier for local v1 backends (default `selfhost-v1-primary`; keep stable). |

### Listener, Auth, Workers, Billing, and AI

| Variable | Purpose |
| --- | --- |
| `TAKOSERVER_DATA_ROOT` / `TAKOSERVER_DB` | Durable state directory (default `.takoserver`) and optional external SQLite path. |
| `PORT` / `TAKOSERVER_LISTEN_HOST` | Control API port (default `8787`) and bind IP literal (default `127.0.0.1`; set `0.0.0.0` or `::` inside containers). |
| `GOOGLE_CLIENT_ID` | Enables Google OAuth sign-in. Absent falls back to operator Ed25519 assertions (`scripts/operator-key.ts`). |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | Enables opt-in GitHub OAuth browser sign-in (`/auth/github/start`, `/auth/github/callback`; requires HTTPS and verified primary email). |
| `TAKOSERVER_GITHUB_MIN_ACCOUNT_AGE_DAYS` | Optional minimum GitHub account age in days before sign-in is accepted (default `0`). |
| `TAKOSERVER_FEDERATED_LOGIN_ISSUERS` | Optional JSON allowlist of trusted OIDC issuers (`issuer`, `jwksUrl`, `audience`, `requireVerifiedEmail`) for `POST /takoform/v1/login/federated`. |
| `TAKOSERVER_WORKERD_BINARY` / `TAKOSERVER_WORKFLOW_EXECUTION_GUARD_BINARY` | Absolute paths to the pinned closed-graph `workerd` and locally built `workflow-execution-guard` for Linux x86-64 Workers. |
| `TAKOSERVER_V2_WORKER_PRIVATE_PLANES` / `TAKOSERVER_V2_WORKER_RUNTIME_BOOT` | Five private loopback planes (`sqlite`, `kv`, `objectBucket`, `queue`, `queueProducer`) and Actor/Workflow runtime boot JSON. |
| `TAKOSERVER_V1_WORKER_ENDPOINT_HTTPS` / `TAKOSERVER_V2_WORKER_ENDPOINT_HTTPS` / `TAKOSERVER_WORKER_ENDPOINT_SUFFIX` | Set HTTPS flag to `1` with TLS cert/key (`TAKOSERVER_WORKERD_TLS_CERT_FILE` / `_KEY_FILE`) and wildcard DNS suffix to publish `WorkerEndpoint` on TCP 443. |
| `TAKOSERVER_SELFHOST_CONTAINER_DOCKER_SOCKET` / `TAKOSERVER_SELFHOST_CONTAINER_NETWORK` | Opt-in local Docker socket and internal bridge network for `Container 1.0.0`. |
| `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` | Enables Stripe Checkout wallet funding, `/v1/payments/stripe/webhook`, and 5-minute reconciliation. |
| `TAKOSERVER_AI_BASE_URL` / `TAKOSERVER_AI_MODELS` / `TAKOSERVER_AI_TOKEN_FILE` | Enables `/v1/ai` non-streaming idempotent chat completions billed against the USD-micros organization wallet. See [AI live qualification](docs/ai-live-qualification.md). |

Full self-host installation, hardening, backup, and rollback instructions live in [Self-host operations](docs/self-host-operations.md), [Docker self-host](docs/self-host-docker.md), and [Self-host security](docs/self-host-security.md).

## Architecture & Cloudflare Deployment

Takoserver isolates all infrastructure behind provider-neutral ports (`Sql`, `ObjectStore`, `Provider Pack`, `ExternalIdentityVerifier`, `FundingSettlementVerifier`, `PaymentEvents`, `AiGateway`) enforced statically by `scripts/check-imports.ts` (`core` -> `adapters` -> `domain` -> `routes` -> `composition` -> `entries`).

- **No parent Cloudflare token on the public Worker:** In managed Cloudflare deployments, the public control-plane Worker never receives `CLOUDFLARE_API_TOKEN`; provider execution runs behind a route-less executor service binding ([ADR 0001](docs/adr/0001-provision-from-the-worker.md)).
- **Sealed runtime inputs:** Sensitive Worker variables are never persisted in portable Resource specs; they travel separately via `RuntimeInputAuthority` ([ADR 0004](docs/adr/0004-runtime-input-authority.md), [ADR 0006](docs/adr/0006-runtime-input-wire-contract-v2.md)).
- **Owning deploy entrypoint:** Inspect the read-only `takos.deploy-contract@v2` contract with `bun run deploy -- --contract`. See [Deploy surfaces](docs/deploy.md) and [Landing site deploy](docs/deploy-site.md).

## Documentation Map

| Guide | Covers |
| --- | --- |
| [CONTEXT.md](CONTEXT.md) | Architecture boundaries and Resource/Supply/Access glossary |
| [docs/self-host-docker.md](docs/self-host-docker.md) | Docker & Compose setup, `Dockerfile.workers`, backups, and updates |
| [docs/self-host-operations.md](docs/self-host-operations.md) | Native Linux x86-64 `workerd` install (steps 1–13), monitoring, cold snapshots, updates, and v1.0.0 upgrade boundary |
| [docs/self-host-security.md](docs/self-host-security.md) | Trust boundaries, listener exposure, sign-in limits, and systemd hardening |
| [docs/deploy.md](docs/deploy.md) & [docs/deploy-site.md](docs/deploy-site.md) | Cloudflare Worker, D1 schema, credential, Form-authority, and Pages deploy surfaces |
| [docs/hosted-billing-api-spec.md](docs/hosted-billing-api-spec.md) & [docs/org-billing-micros.md](docs/org-billing-micros.md) | USD-micros organization wallet, free tier, plans, Stripe webhooks, and migration boundary |
| [docs/takoform-v2.md](docs/takoform-v2.md) | Retained Host API v2 architecture and Bun operator setup |
| [docs/provisioner.md](docs/provisioner.md), [docs/workflow-runtime.md](docs/workflow-runtime.md), [docs/form-authority.md](docs/form-authority.md) | Bun provisioner internals, Workflow execution guard/runtime, and Form authority Workers |
| [docs/release.md](docs/release.md) & [docs/release-assets.md](docs/release-assets.md) | Release runbook, pinned closed-graph `workerd` build/verification, and AGPL/notices bundle |
| [docs/adr/README.md](docs/adr/README.md) | Architecture Decision Records (ADR 0001–0010) |

## Development

```sh
bun run check          # Portable gate: format, lint, import boundaries, types, tests, builds
bun run fmt            # Format source files
bun run test:changed   # Fast changed-file test subset against origin/main (not the gate)
```

- `bun run check` is read-only and skips nothing; `scripts/run-tests.ts` isolates each test file in its own worker process (`TAKOSERVER_TEST_WORKERS` overrides concurrency).
- `tests/selfhost-takoform-v1.test.ts` exercises a real `src/entry-bun.ts` process end to end for Takoform v1 (`/.well-known/takoform`, `/takoform/v1/forms`, auth, local storage/queues, artifacts, SQLite migrations, restarts, and `Container 1.0.0`).
- `tests/takoform-v2-host-api-conformance.test.ts` runs the vendored Host API v2 conformance probe ([vendor/takoform/host-api-v2-conformance/README.md](vendor/takoform/host-api-v2-conformance/README.md)).
- A green portable gate does not substitute for live TLS/DNS, Cloudflare D1/WfP, or release qualification.

## Security & License

- Report vulnerabilities privately per [SECURITY.md](SECURITY.md).
- Licensed under [GNU Affero General Public License v3.0](LICENSE). If you offer a modified Takoserver over a network, its users are entitled to your modifications.
