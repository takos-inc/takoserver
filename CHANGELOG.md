# Changelog

All notable changes to Takoserver are recorded here. Takoserver has its own
[Semantic Versioning](https://semver.org/spec/v2.0.0.html) stream; it is not
released in lockstep with other Takos products. Numbers in parentheses are pull
requests in `takos-inc/takoserver`. Each section is published verbatim as the
GitHub Release notes of its tag (see [docs/release.md](docs/release.md)).

## [2.0.0] - 2026-12-08

Takoserver 2.0.0 is the general-availability release of Takoserver 2.x. It ships
full **Takoform v1 (`takoform.com/v1`)** Host support (including Settlement,
Offerings, Allowances, Usage, Receipts, Private Inputs, Direct Login, and all
self-host Worker-family Edge Forms 1.0.0 on the pinned closed-graph `workerd`
and `workflow-execution-guard`), alongside the Host API v2 engine introduced in
`2.0.0-rc.1`. Official OpenTofu and Terraform providers are published on both
the Terraform Registry and the OpenTofu Registry as `takos-inc/takoform`
(`v1.0.0`) and `takos-inc/edge` (`v1.0.0`).

It is a breaking major release relative to 1.0.0: the legacy `v1alpha3` /
`v1beta1` lanes that 1.0.0 served are gone, a self-host data root that was used
under 1.0.0 is not upgraded in place, and the Bun self-host requires explicit
configuration before startup. With the release of 2.0.0, 1.0.0 reaches end of
security support ([SECURITY.md](SECURITY.md)).

### Release assets

- `workerd-closed-graph-2026-08-11-linux-x64`: the pinned closed-graph
  workerd, the only binary the Host accepts as `TAKOSERVER_WORKERD_BINARY`.
  SHA-256 `c00638f195e4a9fda4bafb07bb7b1674e4d8324d0072efbf0ea57beb0ff08e52`,
  273,943,488 bytes, `workerd --version` prints `workerd 2026-08-11`. Linux
  x86-64 with glibc 2.38 or newer. It is upstream `cloudflare/workerd` with
  Takoserver's closed-module-graph patches, distributed under
  AGPL-3.0-or-later; it is not an official Cloudflare build.
- `workerd-closed-graph-2026-08-11-notices.tar.gz`: the upstream Apache-2.0
  license, the modification notice, the AGPL-3.0 text, the patches, the
  Corresponding Source directions pointing at `v2.0.0`, and the third-party
  notices for that binary.
- `SHA256SUMS` for both files.

The Workflow execution guard is not attached; build it from this tag with the
reproducible command in [docs/release-assets.md](docs/release-assets.md)
(`CGO_ENABLED=0 GOOS=linux GOARCH=amd64 GOTOOLCHAIN=go1.26.11 go build -trimpath -buildvcs=false -ldflags=-buildid= -o workflow-execution-guard ./cmd/workflow-execution-guard`),
which produces SHA-256
`33a5d6c4cbf273f4d4f4e78777a335da22db337901cb45023b1d8f2708299b4d`
(4,452,064 bytes) for this guard source.

### Highlights since 2.0.0-rc.1

- **Takoform v1 (`takoform.com/v1`) Host & Edge Forms 1.0.0.** Full discovery
  (`/.well-known/takoform`), public Forms and Offerings catalogs, Resources,
  async Operations, Private Inputs, Direct Login (`POST /takoform/v1/login`),
  and Settlement (Allowances, Usage, Receipts) conforming to the Takoform v1
  probe and managed directly via `takos-inc/takoform` (`v1.0.0`) and
  `takos-inc/edge` (`v1.0.0`) from both Terraform Registry and OpenTofu
  Registry.
- **Full self-host Takoform v1 Worker stack + `Dockerfile.workers`.** Wired all
  eight Worker-family Edge Forms 1.0.0 (`ModuleWorker`, `WorkerVersion`,
  `WorkerDeployment`, `WorkerEndpoint`, `WorkerCronTrigger`, `QueueConsumer`,
  `ActorNamespace`, `DurableWorkflow`) onto the real pinned closed-graph
  `workerd` and `workflow-execution-guard` with fail-closed phased shutdown,
  workflow run preemption on close, mid-delete suspension guards, and
  `Dockerfile.workers` with hardcoded SHA-256 verification.
- **Zero-JS, strict-CSP `/account` Takoform v1 Console.** Five-tab server-rendered
  console (`Overview`, `Resources`, `Operations`, `Billing & Usage`,
  `Access & CLI`) served with `style-src 'self'` (`/account/styles.css`),
  zero `<script>` / inline `<style>` / `style=` attributes, live credit lot
  breakdown, and styled Direct Login approval flows.
- **Unified `org-wallet` free tier & anti-laundering settlement rail.** Added
  `freeCreditEligibility: "personal-org-only"` (with optional verified provider
  allowlist `freeCreditProviders: ["google", "github"]`) so each verified
  identity receives one monthly free-credit grant while Organizations remain
  freely creatable per project, paired with a lot-preserving `org-wallet`
  settlement rail enforcing strict finite-window expiry bounds, atomic close
  plans, and truthful refund accounting without converting expiring free/plan
  credits into non-expiring purchased balance.
- **Security & packaging fixes.** Upgraded `ws` to `8.23.1` (resolving
  GHSA-37g9-w4hg-h9qr), included required pricing JSON fixtures in the Docker
  image, and made Takoform v1 conformance probe discovery portable via
  `TAKOFORM_ROOT`.

### Breaking changes

- **A used 1.0.0 self-host is not upgraded in place.** At startup the Bun Host
  reads an existing control database read-only, before any migration write,
  and refuses one that records wallet ledger history, a legacy 1.0.0 Resource,
  or a live 1.0.0 provider Deployment. Install 2.0.0 alongside on a new data
  root and recreate Resources through Takoform v1 (`takoform.com/v1`) or v2.
  Follow
  [Upgrading from v1.0.0](docs/self-host-operations.md#upgrading-from-v100).
  (#284)
- **Legacy `v1alpha3` and `v1beta1` lanes are removed.** 2.0.0 serves the
  standardized Takoform v1 (`/.well-known/takoform`, `/takoform/v1`) and
  Takoform Host API v2 (`/.well-known/takoform/v2`,
  `/apis/forms.takoform.com/v2`) lanes. Product APIs under `/v1` (sessions,
  organizations, API keys, wallet, billing, AI) remain. (#31, #195, #197)
- **The S3 credential route is removed.**
  `POST /v1/organizations/{organizationId}/resources/{resourceUid}/s3-credentials`
  no longer exists. Object storage is reached by a Worker through the exact
  ObjectBucket Binding
  ([ADR 0005](docs/adr/0005-object-storage-is-an-exact-objectbucket-binding.md),
  [ADR 0007](docs/adr/0007-objectbucket-joins-the-implementation-catalog.md)).
- **Explicit self-host startup configuration and loopback binding.** Startup
  requires canonical configuration (bare `https://` `TAKOSERVER_PUBLIC_ORIGIN`
  for public deployments, 32-byte unpadded base64url cursor keys), binds
  `127.0.0.1` by default, enforces single-use operator sign-in assertions, and
  bounds `TAKOSERVER_DATA_ROOT` / `TMPDIR` lengths for Unix socket paths. (#197,
  #281, #286)
- **Worker execution requires the pinned closed-graph `workerd`.** 2.0.0 runs
  Workers only with the exact patched binary (SHA-256
  `c00638f195e4a9fda4bafb07bb7b1674e4d8324d0072efbf0ea57beb0ff08e52`) named by
  `TAKOSERVER_WORKERD_BINARY`, and Workflows also require
  `TAKOSERVER_WORKFLOW_EXECUTION_GUARD_BINARY`. See
  [docs/release-assets.md](docs/release-assets.md) and
  [docs/self-host-docker.md](docs/self-host-docker.md).

### Added

- **Takoform v1 (`takoform.com/v1`) & Host API v2.** Discovery, exact-Form
  support, Resource create/list/read/update/delete by UID, Operations, Private
  Inputs, Direct Login, and Settlement (Offerings, Allowances, Usage, Receipts),
  with durable acceptance, principal-scoped replay, generation fences, and
  claim-fenced reconciliation.
- **Artifact Forms.** `SQLiteMigrationSet`, `WorkerBundle`, and
  `StaticAssetBundle` validate and retain operator-held bytes on both Bun and
  Worker entries. (#196, #198, #200)
- **Complete local Worker profile on the Bun self-host.** Supports all 16
  self-host Edge Forms 1.0.0 (`ModuleWorker`, `WorkerVersion`,
  `WorkerDeployment`, `WorkerEndpoint`, `WorkerCronTrigger`, `SQLiteDatabase`,
  `SQLiteMigrationSet`, `SQLiteMigrationApplication`, `EdgeKVNamespace`,
  `ObjectBucket`, `StaticAssetBundle`, `WorkerBundle`, `AtLeastOnceQueue`,
  `QueueConsumer`, `ActorNamespace`, `DurableWorkflow`) on the pinned
  closed-graph `workerd` and `workflow-execution-guard`.
- **Crash and restart recovery, health probes, operator artifact CLI, generated
  OpenAPI & error taxonomy, and Takos ID / Google / GitHub sign-in.** (#18,
  #26, #71, #72, #160, #211, #222, #228, #276-#279, #285, #287)

### Changed & Fixed

- **Migrations 0016 to 0100 + Takoform v1 0001 to 0005.** Forward-only SQLite /
  D1 migrations applied cleanly at self-host startup or via owning deploy
  surfaces on Hosted D1.
- **Hardened runtime stability & conformance.** Includes all crash-recovery,
  queue lease refund, temporary-directory isolation, WorkerEndpoint ordering,
  phased shutdown, and SQLite chunked-streaming fixes landed through `2.0.0-rc.1`
  (#277-#298) plus Takoform v1 runtime and billing hardening.

### Security

- Upgraded `ws` to `8.23.1` (GHSA-37g9-w4hg-h9qr), `drizzle-orm` to `>=0.45.2`,
  and pinned patched `undici` and `sharp` overrides; Go modules updated for
  GO-2026-6443, -6348, -6603, -6611, -6612, and -6617 with `govulncheck` and
  dependency-audit CI gates.
- Tenant Workers run in the closed-module-graph `workerd` build
  ([workerd/README.md](workerd/README.md)); `/account` Console enforces strict
  zero-JS CSP (`default-src 'none'; style-src 'self'`).
- [SECURITY.md](SECURITY.md): 2.x is the current supported major line; 1.0.0
  support ends on 2026-12-08.

### Known limitations

- **The attached closed-graph `workerd` is built outside CI** on Linux x86-64
  (glibc 2.38+, upstream `2026-08-11`) and verified by exact SHA-256; build it
  from source via [docs/release-assets.md](docs/release-assets.md) if you need
  an independent build.
- **Single-host self-host isolation.** Self-host data roots are single-machine
  with V8 isolate separation (`workerd` runs under the Host user); do not
  colocate mutually untrusted tenants on one self-host instance without OS-level
  isolation.
- **Hosted / Cloudflare Workers for Platforms composition** lives in the
  separate `takoserver-private` composition repository, where all 18/18 Edge
  Forms 1.0.0 (including `WorkerCustomDomain 1.0.0` via Cloudflare for SaaS and
  `Container 1.0.0` via Cloudflare Containers) are deployed via owning
  `bun run deploy` surfaces.

## [2.0.0-rc.1] - 2026-10-12

Release candidate of 2.0.0. Its changes are listed under 2.0.0.

## [1.0.0] - 2026-08-20

The first generally available release: a provider-neutral Takoform Host
(`v1alpha3` and `v1beta1` lanes) with Offerings, Deployments, Attachments and
Migrations; prepaid wallet billing and metering; S3 credentials and an
OpenAI-compatible AI API as ordinary data APIs; Cloudflare R2, D1, KV, Queues
and Workers production adapters; the public API and Console; and a fail-closed
owning deploy surface.
