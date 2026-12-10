# Docker and Compose Self-Host

Run a local **Takoform v1 (`takoform.com/v1`)** Takoserver Host on `127.0.0.1:8787` with persistent SQLite and filesystem storage in a Docker volume (~5 minutes).

- **Default `Dockerfile` (8 Edge Forms `1.0.0`):** `EdgeKVNamespace`, `ObjectBucket`, `SQLiteDatabase`, `AtLeastOnceQueue`, `WorkerBundle`, `StaticAssetBundle`, `SQLiteMigrationSet`, and `SQLiteMigrationApplication`. Does not include `workerd` or `workflow-execution-guard`.
- **Full-Workers `Dockerfile.workers` (Linux x86-64):** Bundles pinned closed-graph `workerd` and `workflow-execution-guard` for Worker execution — see [Full-Workers Docker image (`Dockerfile.workers`, Linux x86-64)](#full-workers-docker-image-dockerfileworkers-linux-x86-64) below, or follow [First install and first use](self-host-operations.md#first-install-and-first-use) for a native Linux host. A default Docker installation does not convert in place into a native Worker host.

## Prerequisites & Checkout

Requires `git`, Docker Engine with Compose 2.30+ (`docker compose version`), `python3`, `curl`, and `jq`. Run all commands from a reviewed checkout:

```sh
git clone https://github.com/takos-inc/takoserver
cd takoserver
COMMIT=$(git rev-parse origin/main)
git checkout --detach "$COMMIT"
```

## Configure and Start

Build the image (pins Bun `1.4.3` by digest, runs as UID/GID `1000`, `/var/lib/takoserver` mode `0700`, `TAKOSERVER_V1_PUBLIC_ARTIFACT_FETCH_ENABLED=true`):

```sh
docker build -t takoserver-selfhost:local .
```

Create an operator-private environment file outside the checkout without overwriting an existing cursor key. Use `http://127.0.0.1:8787` for local evaluation, or your canonical `https://` origin behind a TLS proxy:

```sh
export TAKOSERVER_ENV_FILE="$HOME/.config/takoserver/docker.env"
install -d -m 0700 "$(dirname "$TAKOSERVER_ENV_FILE")"
python3 - "$TAKOSERVER_ENV_FILE" <<'PY'
import json, os, secrets, sys
config = {"name": "My Takoserver", "publicForms": True, "login": True}
fd = os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, "w") as out:
    out.write("TAKOSERVER_PUBLIC_ORIGIN=https://api.example.com\n")
    out.write("TAKOSERVER_TAKOFORM_V1_CONFIG=" + json.dumps(config, separators=(",", ":")) + "\n")
    out.write("TAKOSERVER_TAKOFORM_V1_CURSOR_KEY=" + secrets.token_urlsafe(32) + "\n")
PY
printf 'TAKOSERVER_ENV_FILE=%s\n' "$TAKOSERVER_ENV_FILE" > .env
docker compose up -d --no-build
```

The container listens on `0.0.0.0:8787` internally; Compose publishes only `127.0.0.1:8787` (`TAKOSERVER_HTTP_PORT` overrides the host port). For HTTPS deployments, front it with a reverse proxy whose site address matches `TAKOSERVER_PUBLIC_ORIGIN` (host mismatches return `421`) and block `/_takoserver/*` externally ([Control API ingress](self-host-operations.md#4-https-and-tcp-443)):

```caddyfile
api.example.com {
  @probes path /_takoserver/*
  respond @probes 404
  reverse_proxy 127.0.0.1:8787
}
```

Compose persists `/var/lib/takoserver` in `<project>_takoserver-data`. Run every `docker compose` command from the same checkout directory (or with the same `-p <project>`), keep the env file and cursor key stable, do not set `TAKOSERVER_DB` or `TAKOSERVER_DATA_ROOT` outside the mount, and run only one Host per volume.

Plain `docker run` equivalent:

```sh
docker run -d --init --stop-timeout 30 --restart unless-stopped --name takoserver-selfhost \
  --env-file ~/.config/takoserver/docker.env \
  -p 127.0.0.1:8787:8787 \
  --mount type=volume,source=takoserver-selfhost-data,target=/var/lib/takoserver \
  takoserver-selfhost:local
```

## Health and First Use

Wait for `docker compose ps` to report `healthy`, then verify probes, Takoform v1 discovery, and live Forms (omit `-H 'Host: ...'` if using `http://127.0.0.1:8787` directly):

```sh
docker compose ps
curl --fail --silent --show-error http://127.0.0.1:8787/_takoserver/health/live
curl --fail --silent --show-error http://127.0.0.1:8787/_takoserver/health/ready
curl --fail --silent --show-error -H 'Host: api.example.com' \
  http://127.0.0.1:8787/.well-known/takoform | jq .
curl --fail --silent --show-error -H 'Host: api.example.com' \
  http://127.0.0.1:8787/takoform/v1/forms | jq '[.items[].form]'
```

See [Monitoring](self-host-operations.md#monitoring) for probe semantics. Sign in as the operator, create an organization and API key, and create an `EdgeKVNamespace` Resource:

```sh
B=http://127.0.0.1:8787
H='Host: api.example.com'
ASSERTION=$(docker compose exec -T \
    -e TAKOSERVER_OPERATOR_KEY=/var/lib/takoserver/operator-key.jwk takoserver \
    bun --no-env-file scripts/operator-key.ts sign-in google operator operator@localhost Operator)
SESSION=$(jq -n --arg assertion "$ASSERTION" \
    '{provider: "google", method: "operator-assertion", $assertion}' |
  curl -sS --fail-with-body -H "$H" -H 'content-type: application/json' \
    --data @- "$B/v1/sessions" | jq -r .sessionToken)
ORG=$(curl -sS --fail-with-body -H "$H" -H "authorization: Bearer $SESSION" \
    -H 'content-type: application/json' --data '{"name":"My organization"}' \
    "$B/v1/organizations" | jq -r .organization.id)
KEY=$(curl -sS --fail-with-body -H "$H" -H "authorization: Bearer $SESSION" \
    -H 'content-type: application/json' \
    --data '{"name":"takoform-v1","scopes":["resources:read","resources:write"],"expiresInSeconds":86400}' \
    "$B/v1/organizations/$ORG/api-keys" | jq -r .secret)

OPERATION=$(jq -n \
    '{form: "https://edge.forms.takoform.com/forms/EdgeKVNamespace/1.0.0/",
      name: "demo-kv", spec: {}}' |
  curl -sS --fail-with-body -H "$H" -H "authorization: Bearer $KEY" \
    -H 'content-type: application/json' \
    -H "idempotency-key: create-demo-kv-$(date +%s)" \
    --data @- "$B/takoform/v1/resources" | jq -er .id)
curl -sS --fail-with-body -H "$H" -H "authorization: Bearer $KEY" \
  "$B/takoform/v1/operations/$OPERATION" | jq -c '{status, effect, resourceUid, error}'
```

To manage this Host with OpenTofu (`takos-inc/edge` `>= 1.0.1, < 2.0` or `takos-inc/takoform`), export `TAKOFORM_TOKEN="$KEY"` and point `endpoint` at `TAKOSERVER_PUBLIC_ORIGIN` (with `allow_insecure_loopback = true` for loopback HTTP). Keep assertions, sessions, API keys, `docker inspect`, and `docker compose config` out of shared logs.

## Full-Workers Docker image (`Dockerfile.workers`, Linux x86-64)

`Dockerfile.workers` adds self-hosted Worker execution on Linux x86-64:
- Compiles `services/workflow-execution-guard` with pinned Go `1.26.11` (`CGO_ENABLED=0`, `/usr/local/bin/workflow-execution-guard`).
- Verifies and installs `workerd-closed-graph-2026-08-11-linux-x64` (`SHA-256: c00638f195e4a9fda4bafb07bb7b1674e4d8324d0072efbf0ea57beb0ff08e52`, `/usr/local/bin/workerd-closed-graph`).
- Runs as non-root `bun` (UID 1000) with `TAKOSERVER_WORKERD_BINARY` and `TAKOSERVER_WORKFLOW_EXECUTION_GUARD_BINARY` pre-wired.

```sh
docker build -f Dockerfile.workers -t takoserver-selfhost-workers:local .
# Or supply a local workerd binary (still SHA-256 verified):
docker build -f Dockerfile.workers \
  --build-context workerd-artifact=/path/to/tools \
  -t takoserver-selfhost-workers:local .
```

Catalog filtering remains fail-closed:
- Base v1 config + `workerd` enables 12 Forms (the 8 local Forms + `ModuleWorker`, `WorkerVersion`, `WorkerDeployment`, `WorkerCronTrigger`).
- Add `TAKOSERVER_V2_WORKER_PRIVATE_PLANES` (five loopback ports + `0600` key files under `/var/lib/takoserver`) for KV, ObjectBucket, SQLite, QueueProducer bindings, and `QueueConsumer/1.0.0/`.
- Add `TAKOSERVER_V2_WORKER_RUNTIME_BOOT={"actor":true,"workflow":{"maximumRegistrations":64}}` for `ActorNamespace/1.0.0/` and `DurableWorkflow/1.0.0/`.
- Optionally add `TAKOSERVER_RUNTIME_INPUT_SEAL_KEYRING` for sealed `privateInputs`, and `TAKOSERVER_V1_WORKER_ENDPOINT_HTTPS=1`, `TAKOSERVER_WORKER_ENDPOINT_SUFFIX`, TLS cert/key, and `-p 443:443` (`--cap-add NET_BIND_SERVICE`) for `WorkerEndpoint/1.0.0/`.

## Legacy Host API v2 Mode

Set `TAKOSERVER_TAKOFORM_V2_CONFIG` and `TAKOSERVER_TAKOFORM_V2_CURSOR_KEY` (instead of or alongside Takoform v1 on an HTTPS origin).

## Stop, Update, and Rollback

Use `docker compose stop` (30s graceful drain). Never run `docker compose down -v` or prune volumes on a live installation.

1. **Back up the stopped volume, env file, and current image tag:**

   ```sh
   install -d -m 0700 ~/takoserver-backups
   STAMP=$(date -u +%Y%m%dT%H%M%SZ)
   docker compose stop
   ( umask 077
     docker compose run --rm --no-deps -T --entrypoint tar takoserver \
       -C /var/lib/takoserver -cpf - . > ~/takoserver-backups/takoserver-data-$STAMP.tar
     cp ~/.config/takoserver/docker.env ~/takoserver-backups/takoserver-env-$STAMP )
   docker tag "$(docker inspect -f '{{.Image}}' "$(docker compose ps -aq takoserver)")" \
     takoserver-selfhost:before-$STAMP
   ```

2. **Check out the reviewed commit, rebuild, and start** (remove any rollback `TAKOSERVER_DOCKER_IMAGE` override in `.env` first):

   ```sh
   git fetch origin
   COMMIT=$(git rev-parse origin/main)
   git checkout --detach "$COMMIT"
   docker build -t takoserver-selfhost:local .
   docker compose up -d --no-build
   ```

3. **Re-run health, discovery, and Forms checks.**

Because startup can apply forward-only SQLite migrations, rollback restores the backup into a fresh volume paired with the tagged prior image:

```sh
docker compose stop
STAMP=20261017T091500Z
printf 'COMPOSE_PROJECT_NAME=takoserver-restore\nTAKOSERVER_DOCKER_IMAGE=takoserver-selfhost:before-%s\n' \
  "$STAMP" >> .env
docker compose run --rm --no-deps -T --entrypoint tar takoserver \
  -C /var/lib/takoserver -xpf - < ~/takoserver-backups/takoserver-data-$STAMP.tar
docker compose up -d --no-build
```

### Local Docker Regression Check

Run `bun run test:selfhost-docker` (separate from portable `bun run check`) to build a uniquely tagged image, verify non-root execution, `0700` data root, loopback binding, health, discovery, auth, Forms, and restart persistence across both `docker run` and Compose.
