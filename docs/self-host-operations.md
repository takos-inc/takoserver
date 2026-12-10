# Self-Host Operations: Install, Update, and Recovery

> **Takoform v1 (`takoform.com/v1`) note:** For OpenTofu deployments with `takos-inc/edge` / `takos-inc/takoform` (`>= 1.0.1, < 2.0`), see the Takoform v1 quickstart in [README.md](../README.md) and [Docker self-host](self-host-docker.md). This runbook covers native Linux x86-64 Bun + `workerd` host operations (supporting both Takoform v1 native Worker hosts and retained Host API v2 setups).

Select a reviewed commit of `main` and retain its exact source and binary provenance.

## First install and first use

This runbook takes a clean Linux x86-64 machine from checkout to a self-hosted Worker served over HTTPS. Each setup block runs either as **root** (installing tools, `/etc/takoserver`, `systemctl`) or as the dedicated **`takoserver` user** (`runuser -u takoserver -- bash`, `cd /opt/takoserver`).

| Stage | Steps | Outcome |
| --- | --- | --- |
| **Host setup** | [1. Prerequisites](#1-prerequisites) → [2. Data root](#2-data-root) → [3. Configuration](#3-configuration) → [4. HTTPS and TCP 443](#4-https-and-tcp-443) → [5. First boot and operator sign-in](#5-first-boot-and-operator-sign-in) | Running Host, operator session, organization (`$ORG`), API key (`$KEY`) |
| **First Worker** | [6. Seed held artifacts](#6-seed-held-artifacts) → [7. Check Form support](#7-check-form-support) → [8. Create and serve a Worker](#8-create-and-serve-a-worker) → [9. Verify](#9-verify) | `hello` Worker answering over HTTPS on your wildcard domain |
| **Updates & data** | [10. Ship a new version](#10-ship-a-new-version) · [11. Bind a SQLite database](#11-bind-a-sqlite-database) · [12. Bind KV, a bucket and a queue](#12-bind-kv-a-bucket-and-a-queue) · [13. Delete Resources](#13-delete-resources) | Zero-drop rollouts, bindings, and reference-order cleanup |
| **Lifecycle** | [Monitoring](#monitoring) · [Cold snapshot](#cold-snapshot) · [Update and code rollback](#update-and-code-rollback) · [Upgrading from v1.0.0](#upgrading-from-v100) | Health probes, backups, safe updates, and recovery |

The Host advertises only the Forms whose runtime prerequisites are complete and verified at startup ([Bun self-host Form support](takoform-v2.md#bun-self-host-form-support)).

### 1. Prerequisites

- **OS:** Linux x86-64 with glibc 2.38+ (e.g., Ubuntu 24.04), `/proc`, `/bin/sh`, `/usr/bin/setpriv`, and packages `git curl jq unzip ca-certificates`.
- **Dedicated system user** (as root):

  ```sh
  useradd --system --user-group --home-dir /var/lib/takoserver --no-create-home \
    --shell /usr/sbin/nologin takoserver
  ```

- **Reviewed checkout** (root-owned, read-only to `takoserver`) + **Bun 1.4.3** (matching `.bun-version`) + dependencies:

  ```sh
  git clone https://github.com/takos-inc/takoserver /opt/takoserver
  COMMIT=$(git -C /opt/takoserver rev-parse origin/main)
  git -C /opt/takoserver checkout --detach "$COMMIT"
  curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash -s bun-v1.4.3
  cd /opt/takoserver && bun install --frozen-lockfile
  ```

- **Two native binaries** under `/usr/local/libexec/takoserver` (root-owned `0755`, as root):
  1. **Pinned closed-graph `workerd`** (attached to [v2.0.0-rc.1](https://github.com/takos-inc/takoserver/releases/tag/v2.0.0-rc.1); or build from source per [workerd/README.md](../workerd/README.md) and verify per [What an operator verifies](release-assets.md#what-an-operator-verifies)):

     ```sh
     install -d -m 0755 /usr/local/libexec/takoserver
     base=https://github.com/takos-inc/takoserver/releases/download/v2.0.0-rc.1
     for file in workerd-closed-graph-2026-08-11-linux-x64 workerd-closed-graph-2026-08-11-notices.tar.gz SHA256SUMS; do
       curl -fsSLO "$base/$file"
     done
     sha256sum --check SHA256SUMS &&
       install -m 0755 -o root -g root workerd-closed-graph-2026-08-11-linux-x64 \
         /usr/local/libexec/takoserver/workerd-c00638f195e4a9fda4bafb07bb7b1674e4d8324d0072efbf0ea57beb0ff08e52
     ```

  2. **Workflow execution guard** (built from the same checkout with Go `1.26.11`, matching `services/workflow-execution-guard/go.mod`):

     ```sh
     cd /opt/takoserver/services/workflow-execution-guard
     CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build \
       -o /usr/local/libexec/takoserver/workflow-execution-guard ./cmd/workflow-execution-guard
     ```

### 2. Data root

Create a short, local, mode-`0700` data root owned by `takoserver` (as root):

```sh
install -d -m 0700 -o takoserver -g takoserver /var/lib/takoserver
```

Enforced startup requirements:
- **Short path:** ≤ 61 bytes for `TAKOSERVER_DATA_ROOT` and ≤ 73 bytes for `TMPDIR` when Actors or Workflows run (Unix socket path limits).
- **Private ownership:** Mode `0700` owned by `takoserver`; every ancestor owned by `root` or `takoserver` and not group/world-writable.
- **Stable local path:** Never change `TAKOSERVER_DATA_ROOT` string for existing SQLite databases or place it on a network filesystem.
- **Private `/tmp`:** Use systemd `PrivateTmp=yes` so `/tmp/tw-<hash>` per-Worker socket directories stay isolated and clean up on service stop.

### 3. Configuration

Generate the five private-plane keys and a cursor key as the `takoserver` user:

```sh
umask 077
install -d -m 0700 /var/lib/takoserver/plane-keys /var/lib/takoserver/sqlite-staging
for plane in sqlite kv object-bucket queue queue-producer; do
  head -c 32 /dev/urandom > "/var/lib/takoserver/plane-keys/$plane.key"
done
bun -e 'console.log(Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"))'
```

Create `/etc/takoserver/takoserver.env` (`root:takoserver`, `0640`), `/etc/takoserver/tls` (`root:takoserver`, `0750`), and `/etc/takoserver/v2` (`takoserver:takoserver`, `0700`) as root:

```sh
install -d -m 0755 /etc/takoserver
install -m 0640 -o root -g takoserver /dev/null /etc/takoserver/takoserver.env
install -d -m 0750 -o root -g takoserver /etc/takoserver/tls
install -d -m 0700 -o takoserver -g takoserver /etc/takoserver/v2
```

Populate `/etc/takoserver/takoserver.env` (add `TAKOSERVER_TAKOFORM_V1_CONFIG` + `TAKOSERVER_TAKOFORM_V1_CURSOR_KEY` + `TAKOSERVER_V1_WORKER_ENDPOINT_HTTPS=1` to serve Takoform v1 natively; include `TAKOSERVER_TAKOFORM_V2_CURSOR_KEY` + `TAKOSERVER_V2_WORKER_ENDPOINT_HTTPS=1` for Host API v2):

```sh
TAKOSERVER_PUBLIC_ORIGIN=https://api.example.com:8443
TAKOSERVER_DATA_ROOT=/var/lib/takoserver
TAKOSERVER_TAKOFORM_V1_CONFIG='{"name":"My Takoserver","publicForms":true,"login":true}'
TAKOSERVER_TAKOFORM_V1_CURSOR_KEY=<43-char base64url secret>
TAKOSERVER_V1_PUBLIC_ARTIFACT_FETCH_ENABLED=true
TAKOSERVER_TAKOFORM_V2_CURSOR_KEY=<43-char base64url secret>
TAKOSERVER_WORKERD_BINARY=/usr/local/libexec/takoserver/workerd-c00638f195e4a9fda4bafb07bb7b1674e4d8324d0072efbf0ea57beb0ff08e52
TAKOSERVER_WORKFLOW_EXECUTION_GUARD_BINARY=/usr/local/libexec/takoserver/workflow-execution-guard
TAKOSERVER_V2_WORKER_RUNTIME_BOOT='{"actor":true,"workflow":{"maximumRegistrations":64}}'
TAKOSERVER_V2_WORKER_PRIVATE_PLANES='{"sqlite":{"privatePort":28101,"signingKeyFile":"/var/lib/takoserver/plane-keys/sqlite.key","stagingRoot":"/var/lib/takoserver/sqlite-staging"},"kv":{"privatePort":28102,"signingKeyFile":"/var/lib/takoserver/plane-keys/kv.key"},"objectBucket":{"privatePort":28103,"signingKeyFile":"/var/lib/takoserver/plane-keys/object-bucket.key"},"queue":{"privatePort":28104,"signingKeyFile":"/var/lib/takoserver/plane-keys/queue.key"},"queueProducer":{"privatePort":28105,"signingKeyFile":"/var/lib/takoserver/plane-keys/queue-producer.key"}}'
TAKOSERVER_V1_WORKER_ENDPOINT_HTTPS=1
TAKOSERVER_V2_WORKER_ENDPOINT_HTTPS=1
TAKOSERVER_WORKER_ENDPOINT_SUFFIX=apps.example.com
TAKOSERVER_WORKERD_TLS_CERT_FILE=/etc/takoserver/tls/apps.example.com.crt
TAKOSERVER_WORKERD_TLS_KEY_FILE=/etc/takoserver/tls/apps.example.com.key
```

If enabling Host API v2, create `/etc/takoserver/v2/takoform-v2.json` as `takoserver`:

```json
{"documentation":"https://docs.example.com/resources","authenticationDocumentation":"https://docs.example.com/access","workerBundle":{"targetKey":"selfhost-v2-worker-primary","heldArtifacts":[]},"staticAssetBundle":{"targetKey":"selfhost-v2-worker-primary","heldArtifacts":[]}}
```

Install the wrapper `/usr/local/bin/takoserver-run` and systemd unit (keep the `[Service]` block identical to [Self-host security](self-host-security.md#recommended-os-hardening)) as root:

```sh
cat > /usr/local/bin/takoserver-run <<'EOF'
#!/bin/sh
cd /opt/takoserver || exit 1
set -a; . /etc/takoserver/takoserver.env; set +a
if [ -f /etc/takoserver/v2/takoform-v2.json ]; then
  export TAKOSERVER_TAKOFORM_V2_CONFIG="$(cat /etc/takoserver/v2/takoform-v2.json)"
fi
exec /usr/local/bin/bun --no-env-file src/entry-bun.ts
EOF
chown root:root /usr/local/bin/takoserver-run && chmod 0755 /usr/local/bin/takoserver-run
```

```ini
# /etc/systemd/system/takoserver.service
[Unit]
Description=Takoserver Host
Wants=network-online.target
After=network-online.target

[Service]
User=takoserver
Group=takoserver
WorkingDirectory=/opt/takoserver
ExecStart=/usr/local/bin/takoserver-run
KillMode=mixed
StateDirectory=takoserver
StateDirectoryMode=0700
Environment=TAKOSERVER_DATA_ROOT=/var/lib/takoserver
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectSystem=strict
ProtectHome=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
SystemCallArchitectures=native
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
AmbientCapabilities=CAP_NET_BIND_SERVICE

[Install]
WantedBy=multi-user.target
```

Run `systemctl daemon-reload`. Optional: set `TAKOSERVER_RUNTIME_INPUT_SEAL_KEYRING` to enable sealed `WorkerVersion` `privateInputs`.

### 4. HTTPS and TCP 443

- **Worker Endpoints (`0.0.0.0:443`):** With `TAKOSERVER_V1_WORKER_ENDPOINT_HTTPS=1` / `TAKOSERVER_V2_WORKER_ENDPOINT_HTTPS=1`, Takoserver binds TCP 443 directly (via `CAP_NET_BIND_SERVICE`). Point wildcard DNS `*.apps.example.com` to this host and place the wildcard TLS certificate/key in `/etc/takoserver/tls/` (`root:takoserver`, key `0640`). Restart `takoserver.service` via your ACME deploy hook whenever the certificate renews.
- **Control API (`127.0.0.1:8787`):** Front the Bun listener with a TLS reverse proxy on another port (such as `:8443`, matching `TAKOSERVER_PUBLIC_ORIGIN`) or on a separate host (`TAKOSERVER_LISTEN_HOST` + firewall). Block `/_takoserver/*` publicly ([Network exposure](self-host-security.md#network-exposure)):

  ```caddyfile
  api.example.com:8443 {
    @probes path /_takoserver/*
    respond @probes 404
    reverse_proxy 127.0.0.1:8787
  }
  ```

### 5. First boot and operator sign-in

Start the service as root (`systemctl enable --now takoserver.service`) and confirm `/_takoserver/health/ready` returns `200`. On a fresh data root without external OAuth, Takoserver creates `/var/lib/takoserver/operator-key.jwk` and prints a single-use 10-minute sign-in assertion (or mint one as `takoserver` with `scripts/operator-key.ts`, see [Sign-in and request limits](self-host-security.md#sign-in-and-request-limits)).

Exchange the assertion for a session, create an organization, and mint an API key (`resources:read`, `resources:write`) as `takoserver`:

```sh
set -a; . /etc/takoserver/takoserver.env; set +a
B="$TAKOSERVER_PUBLIC_ORIGIN"
ASSERTION=$(TAKOSERVER_OPERATOR_KEY=/var/lib/takoserver/operator-key.jwk \
  bun --no-env-file scripts/operator-key.ts sign-in google operator operator@localhost Operator)
SESSION=$(jq -n --arg assertion "$ASSERTION" '{provider:"google",method:"operator-assertion",$assertion}' |
  curl -sS --fail-with-body -H 'content-type: application/json' --data @- "$B/v1/sessions" | jq -r .sessionToken)
ORG=$(curl -sS --fail-with-body -H "authorization: Bearer $SESSION" \
  -H 'content-type: application/json' --data '{"name":"Primary"}' \
  "$B/v1/organizations" | jq -r .organization.id)
KEY=$(curl -sS --fail-with-body -H "authorization: Bearer $SESSION" \
  -H 'content-type: application/json' \
  --data '{"name":"ops","scopes":["resources:read","resources:write"],"expiresInSeconds":86400}' \
  "$B/v1/organizations/$ORG/api-keys" | jq -r .secret)
```

### 6. Seed held artifacts

Artifacts (`WorkerBundle`, `StaticAssetBundle`, `SQLiteMigrationSet`) pin exact HTTPS URLs and SHA-256 digests. Publish them over public HTTPS, or seed operator-held bytes locally while the Host is stopped (`systemctl stop takoserver.service`):

```sh
set -a; . /etc/takoserver/takoserver.env; set +a
bun --no-env-file scripts/selfhost-artifact.ts seed worker-bundle ./dist \
  --base-url https://artifacts.example.com/hello/v1/ \
  --organization "$ORG" --entrypoint worker.js \
  --config /etc/takoserver/v2/takoform-v2.json > hello-v1.json
```

Start the Host again (`systemctl start takoserver.service`). Use `bun --no-env-file scripts/selfhost-artifact.ts verify` to validate held entries read-only at any time. Linux limits one env var to 131,072 bytes (~350 held files in `TAKOSERVER_TAKOFORM_V2_CONFIG`); once all Resources referencing a held entry are created, its config entry can be removed.

### 7. Check Form support

- **Takoform v1:** `curl -fsS "$B/.well-known/takoform" | jq .` and `curl -fsS "$B/takoform/v1/forms" | jq '[.items[].form]'`
- **Host API v2:** `curl -fsS -H "authorization: Bearer $KEY" "$B/apis/forms.takoform.com/v2/support?form=<url-encoded-form-url>" | jq .`

### 8. Create and serve a Worker

With **Takoform v1**, declare `edge_worker_bundle`, `edge_module_worker`, `edge_worker_version`, `edge_worker_deployment`, and `edge_worker_endpoint` in OpenTofu using `takos-inc/edge` (`>= 1.0.1, < 2.0`), or POST each Resource to `$B/takoform/v1/resources` with a unique `Idempotency-Key` and poll `/takoform/v1/operations/{id}` until `status == "succeeded"`.

With **Host API v2**, create Resources in dependency order (`ModuleWorker` → `WorkerBundle` → `WorkerVersion` → `WorkerDeployment` → `WorkerEndpoint`) against `$B/apis/forms.takoform.com/v2/resources`, polling `/apis/forms.takoform.com/v2/operations/{id}`.

### 9. Verify

Read the `WorkerEndpoint` Resource's `output.url` (e.g. `https://<label>.apps.example.com/`) and verify an HTTPS request reaches your Worker:

```sh
curl -fsS "https://<label>.apps.example.com/"
```

### 10. Ship a new version

Create a new immutable `WorkerBundle` and `WorkerVersion` referencing the same `ModuleWorker` UID, then update `WorkerDeployment` (supplying `Expected-Generation` on v1 or `If-Match` / generation guard on v2) to shift traffic weights to the new Version. Active requests on the prior Version finish without drops. To roll back code, update `WorkerDeployment` back to the prior `WorkerVersion` UID.

### 11. Bind a SQLite database

Create a `SQLiteDatabase` Resource, seed or host a `SQLiteMigrationSet`, apply it via `SQLiteMigrationApplication` (which records applied DDL in the database's migration ledger), and reference the `SQLiteDatabase` UID in a new `WorkerVersion`'s `sqliteBindings`.

### 12. Bind KV, a bucket and a queue

Create `EdgeKVNamespace`, `ObjectBucket`, and `AtLeastOnceQueue` Resources, bind their UIDs in `WorkerVersion` (`kvBindings`, `bucketBindings`, `queueProducerBindings`), and optionally attach a `QueueConsumer` Resource to deliver batches to a `ModuleWorker`.

### 13. Delete Resources

Delete Resources in reverse dependency order: `WorkerEndpoint` / `WorkerCronTrigger` / `QueueConsumer` → `WorkerDeployment` → `WorkerVersion` → `ModuleWorker` / `SQLiteMigrationApplication` → `WorkerBundle` / `StaticAssetBundle` / `SQLiteMigrationSet` / `SQLiteDatabase` / `EdgeKVNamespace` / `ObjectBucket` / `AtLeastOnceQueue`. Referenced Resources fail deletion cleanly until dependents are removed.

### Container Endpoint HTTPS listener

The opt-in Bun Container lane can bind TCP 443 (`TAKOSERVER_SELFHOST_CONTAINER_ENDPOINT_SUFFIX` + `TAKOSERVER_WORKERD_TLS_*`) exclusively for `ce-<40-hex>.<suffix>` Container Endpoints; do not share port 443 with the control listener or `workerd` Worker Endpoints simultaneously.

## Update and code rollback

Update by moving to a reviewed detached worktree beside `/opt/takoserver` (as root):

1. **Prepare new worktree & install deps:**

   ```sh
   git -C /opt/takoserver fetch origin
   NEW=$(git -C /opt/takoserver rev-parse origin/main)
   DIR=/opt/takoserver-$(git -C /opt/takoserver rev-parse --short=12 "$NEW")
   git -C /opt/takoserver worktree add --detach "$DIR" "$NEW"
   cd "$DIR" && bun install --frozen-lockfile
   ```

2. **Check pinned toolchain versions:** Compare `$DIR/.bun-version`, `$DIR/src/workerd-artifact.ts` (`sha256`), and `$DIR/services/workflow-execution-guard/go.mod` (`toolchain`) against installed tools; update any changed tool before starting.
3. **Stop & take a [Cold snapshot](#cold-snapshot)** (leave the Host stopped).
4. **Switch & rebuild guard:** Point `/usr/local/bin/takoserver-run` and `takoserver.service` (`WorkingDirectory=`) to `$DIR`, rebuild `workflow-execution-guard` from `$DIR`, and run `systemctl daemon-reload`.
5. **Start & verify:** `systemctl start takoserver.service`, inspect journal logs, verify `/.well-known/takoform` (or `/.well-known/takoform/v2`), Forms catalog, and authenticated Resource readback.

**Code rollback vs database rollback:** SQLite migrations are forward-only. You may switch back to the retained previous worktree (and rebuild its matching guard) only if its migration reader accepts the database's recorded migration history. Never restore an older database merely to run an older binary; if the new version migrated the schema, repair forward or execute a fenced cold restore below.

## Upgrading from v1.0.0

`v1.0.0` served the retired `v1alpha3`/`v1beta1` Host API. Moving from a used `v1.0.0` installation to `2.x` is a breaking major upgrade — no in-place converter exists.

- At startup, the Bun Host inspects an existing control database read-only before opening it for writes. Any database with `v1.0.0` wallet ledger history, v1 Takoform Resources, or undeleted v1 provider Deployments is refused with exit status `1` leaving the database untouched (except rolling back a hot SQLite rollback journal if `v1.0.0` crashed mid-transaction).
- An unused `v1.0.0` database (only booted or signed in with organizations/keys, zero ledger/resource rows) migrates forward in place; once migrated, `v1.0.0` will refuse it.
- `v1.0.0` installations backed by `TAKOSERVER_D1_DATABASE_ID` are rejected before opening local state; do not apply `2.x` migrations to a `v1.0.0` D1 database.

To migrate from a used `v1.0.0` host:
1. Stop `v1.0.0` and take a [Cold snapshot](#cold-snapshot).
2. Install `2.x` in its own worktree with a fresh `TAKOSERVER_DATA_ROOT` (and distinct `PORT` / `TAKOSERVER_WORKERD_PORT` if running side by side).
3. Create organizations, mint new API keys, and recreate Resources via Takoform v1 (or Host API v2); copy any object/SQL data while `v1.0.0` runs on its old root.
4. Delete old `v1.0.0` Resources so upstream provider state is released, then retire `v1.0.0`.

## Monitoring

Two unauthenticated, no-store probes run on `PORT` (default `8787`, block `/_takoserver/*` at the reverse proxy):

- `GET /_takoserver/health/live` — returns `200` while the HTTP listener responds.
- `GET /_takoserver/health/ready` — executes a 1-second read-only `SELECT 1`, observes runtime listeners/owners within bounded timeouts, and returns the latest background backlog sample (refreshed every 20s; stale > 60s reports `"unavailable"`). Returns `503` when SQLite fails, boot restore failed (`restore-failed`), or owner state cannot be read; returns `200` with `degraded: true` when tenant Worker owners are unavailable, operations or queue deliveries stall > 600s of uptime, or background passes fail (`self-host background pass failed: <name>: <cause>` on stderr).

Example check:

```sh
curl -fsS --max-time 5 http://127.0.0.1:8787/_takoserver/health/ready \
  | jq -e '.status == "ready" and (.degraded | not)'
```

Probes carry no identifiers or secrets and never mutate state or trigger recovery. Collect stdout/stderr supervisor logs alongside probe alerts.

## Backup and restore preparation

Cold snapshots require a fully stopped, quiescent installation; there is no hot-snapshot command or read-only restore boot mode.

## What belongs to one installation

Back up the **entire** `TAKOSERVER_DATA_ROOT` (including `control.sqlite`, `objects/`, `takoform-v1/`, `v2-*`, `workers/`, `runtime-probes/`, and generated `*.jwk` keys) plus any external `TAKOSERVER_DB` (with `-wal`/`-shm`/`-journal` sidecars). Separately protect external configuration and binaries:
- `/etc/takoserver/takoserver.env` (cursor keys, `TAKOSERVER_TAKOFORM_V1_CONFIG`, plane config, TLS/auth/billing/AI settings) and `/etc/takoserver/v2/takoform-v2.json`
- Private-plane `signingKeyFile` files (mode `0600`) and TLS cert/key files
- Exact pinned `workerd` and `workflow-execution-guard` binaries

Do **not** copy ephemeral socket directories `/tmp/tw-*` or `$TMPDIR/tactor-*` (recreated automatically on start).

## Cold snapshot

```sh
systemctl stop takoserver.service
systemctl is-active takoserver.service   # confirm inactive and all workerd/guard children exited
SNAP=/var/backups/takoserver/$(date -u +%Y%m%dT%H%M%SZ)
install -d -m 0700 "$SNAP"
cp -a /var/lib/takoserver "$SNAP/data"
cp -a /etc/takoserver "$SNAP/etc"
```

Record the source host, timestamp, commit SHA, and external file paths outside secret files before restarting `takoserver.service`.

## Restore boundary

Starting `src/entry-bun.ts` on a restored copy is an active operation (opens/migrates SQLite, restores Workers, starts queue/cron delivery). Never run a restored copy alongside a live source on the same public origin or external services.

1. Fence the source instance so no writer can return.
2. Restore the complete data root, external `TAKOSERVER_DB`, `/etc/takoserver`, private-plane keys, and empty `stagingRoot` to the **same `TAKOSERVER_DATA_ROOT` path**.
3. Run a build whose migration reader recognizes the database's recorded history, start the service, and verify discovery, Form support, and authenticated Resource readback.
