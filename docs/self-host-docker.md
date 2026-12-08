# Docker and Compose self-host

> **At a glance**
>
> - **Time:** about 5 minutes.
> - **What you get:** a local Takoserver Host listening on `127.0.0.1:8787` with
>   **Takoform v1 (`takoform.com/v1`)** ready for OpenTofu (`takos-inc/edge` / `takos-inc/takoform`)
>   and HTTP clients, operator sign-in, organizations, API keys, and 8 live Edge
>   Forms `1.0.0` (`EdgeKVNamespace`, `ObjectBucket`, `SQLiteDatabase`,
>   `AtLeastOnceQueue`, `WorkerBundle`, `StaticAssetBundle`, `SQLiteMigrationSet`,
>   and `SQLiteMigrationApplication`), backed by a persistent Docker volume.
> - **What the default `Dockerfile` does not include:** running Workers (`workerd`),
>   the Workflow execution guard, or TCP 443 Worker Endpoints. For a full-Workers
>   Linux x86-64 container image with the pinned closed-graph `workerd` binary and
>   `workflow-execution-guard`, see
>   [Full-Workers Docker image (`Dockerfile.workers`, Linux x86-64)](#full-workers-docker-image-dockerfileworkers-linux-x86-64)
>   below, or follow the native host setup in
>   [First install and first use](self-host-operations.md#first-install-and-first-use).

This runs the Host's Takoform v1 API, operator sign-in, organizations, API keys,
and local data, queue, artifact, and SQLite migration Forms in one container on
`127.0.0.1:8787`, with its SQLite state in a Docker volume. It runs no Workers:
the image has no `workerd` or Workflow execution guard. For native self-hosted
Worker execution, follow
[First install and first use](self-host-operations.md#first-install-and-first-use);
a Docker installation does not later convert into one that runs Workers, and a
native install starts with its own data root.

You need git, Docker Engine with Compose 2.30 or later (`docker compose
version`; the Compose file uses raw env-file values), python3, curl and jq. Get
the source, check out a reviewed commit of `main`, and run every command below
from that directory:

```sh
git clone https://github.com/takos-inc/takoserver
cd takoserver
COMMIT=$(git rev-parse origin/main)   # the commit to review and run
git checkout --detach "$COMMIT"
```

## Configure and start

Build the image:

```sh
docker build -t takoserver-selfhost:local .
```

The base image pins Bun 1.4.3, matching `.bun-version`, by its registry digest,
and dependencies come from the frozen lockfile. Only the source, its committed
pricing configuration, the vendored Takoform reference files, the lockfile and
package manifest, the license, and the operator and artifact CLIs enter the
build context; local credentials and data stay out. The image runs as UID/GID
1000, keeps its data root at mode 0700, and sets
`TAKOSERVER_V1_PUBLIC_ARTIFACT_FETCH_ENABLED=true` so the artifact and SQLite
migration Forms work out of the box when Takoform v1 is enabled (set it to
`false` if you want only local KV, bucket, SQLite, and queue Forms with no
outbound HTTPS artifact fetches).

Keep the required settings in a private file outside the checkout. This Python
example creates a new file without overwriting an existing cursor key. For a
quick local evaluation without a TLS front end, you can set
`TAKOSERVER_PUBLIC_ORIGIN=http://127.0.0.1:8787`; for real use behind HTTPS,
replace `https://api.example.com` with your own origin and send its host in the
`Host` header below:

```sh
export TAKOSERVER_ENV_FILE="$HOME/.config/takoserver/docker.env"
install -d -m 0700 "$(dirname "$TAKOSERVER_ENV_FILE")"
python3 - "$TAKOSERVER_ENV_FILE" <<'PY'
import json, os, secrets, sys
config = {
    "name": "My Takoserver",
    "publicForms": True,
    "login": True,
}
fd = os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, "w") as out:
    out.write("TAKOSERVER_PUBLIC_ORIGIN=https://api.example.com\n")
    out.write("TAKOSERVER_TAKOFORM_V1_CONFIG=" + json.dumps(config, separators=(",", ":")) + "\n")
    out.write("TAKOSERVER_TAKOFORM_V1_CURSOR_KEY=" + secrets.token_urlsafe(32) + "\n")
PY
printf 'TAKOSERVER_ENV_FILE=%s\n' "$TAKOSERVER_ENV_FILE" > .env
docker compose up -d --no-build
```

Every `docker compose` command reads `TAKOSERVER_ENV_FILE`. The `.env` file in
the checkout, which git and the image build both ignore, keeps it set for
`docker compose` in new shells; the shell variable itself is not, so the
commands below that need the path spell it out.

The image listens on `0.0.0.0:8787` inside the container. Compose publishes
only `127.0.0.1:8787` on the host; `TAKOSERVER_HTTP_PORT` changes that host port.
For real use, place an operator-controlled HTTPS proxy in front of it for the
configured public origin. In Docker nothing holds TCP 443 for Workers, so the
proxy may use it. With Caddy on this machine, for the example origin:

```caddyfile
api.example.com {
  @probes path /_takoserver/*
  respond @probes 404
  reverse_proxy 127.0.0.1:8787
}
```

The site address must match `TAKOSERVER_PUBLIC_ORIGIN`, port included: the Host
compares the whole host, so an origin mismatch gets `421` on every Takoform API
request. The matcher keeps the operational probes off the public origin, as in
[control API ingress](self-host-operations.md#4-https-and-tcp-443). A proxy on the
same host can reach the loopback port. A proxy in another container needs an
explicit private network connecting it to this service. Do not publish the
plaintext backend on a public interface.

Compose keeps `/var/lib/takoserver` (SQLite, the operator and signing keys, local
KV/object/SQLite storage, and stored artifacts) in a volume named
`<project>_takoserver-data`, where `<project>` is the checkout directory's name:
`takoserver_takoserver-data` for a clone named `takoserver`. Run every
`docker compose` command from that directory, or pass the same `-p <project>`;
from another directory Compose starts a new, empty installation. Keep the env
file and its cursor key stable across restarts and updates. Do not set
`TAKOSERVER_DB` or `TAKOSERVER_DATA_ROOT` outside that mount. A bind mount is
also possible if its short absolute path and ancestry satisfy the operations
guide, and its data directory is owned by UID/GID 1000 with mode 0700. Run only
one Host per data volume.

To use Docker directly instead of Compose, choose a fresh dedicated name and
volume. The rest of this guide uses Compose; with `docker run`, use
`docker exec takoserver-selfhost` where it says `docker compose exec takoserver`,
and adapt the stop, volume and backup commands of the update steps the same way.

```sh
docker run -d --init --stop-timeout 30 --restart unless-stopped --name takoserver-selfhost \
  --env-file ~/.config/takoserver/docker.env \
  -p 127.0.0.1:8787:8787 \
  --mount type=volume,source=takoserver-selfhost-data,target=/var/lib/takoserver \
  takoserver-selfhost:local
```

## Health and first use

Wait until `docker compose ps` shows the service as `healthy` (the first start
can take up to 30 seconds), then check readiness, Takoform v1 discovery, and the
live Form catalog:

```sh
docker compose ps
curl --fail --silent --show-error http://127.0.0.1:8787/_takoserver/health/live
curl --fail --silent --show-error http://127.0.0.1:8787/_takoserver/health/ready
curl --fail --silent --show-error -H 'Host: api.example.com' \
  http://127.0.0.1:8787/.well-known/takoform | jq .
curl --fail --silent --show-error -H 'Host: api.example.com' \
  http://127.0.0.1:8787/takoform/v1/forms | jq '[.items[].form]'
```

The health check uses the read-only readiness probe; a healthy API does not
prove public HTTPS or application readiness. See
[Monitoring](self-host-operations.md#monitoring). When `TAKOSERVER_PUBLIC_ORIGIN`
is `https://...`, Takoform v1 requests on the loopback port must carry the
configured public origin's host in the `Host` header; without it, the Host
answers `421`. (If you configured `TAKOSERVER_PUBLIC_ORIGIN=http://127.0.0.1:8787`
for local-only evaluation, you can omit `-H 'Host: ...'`.)

Then sign in as the operator, create an organization and an API key, and create
your first real `EdgeKVNamespace` Resource:

```sh
B=http://127.0.0.1:8787
H='Host: api.example.com'   # the host of TAKOSERVER_PUBLIC_ORIGIN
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

Poll `/takoform/v1/operations/$OPERATION` until `status` is `succeeded` or
`failed`, then inspect the Resource at `/takoform/v1/resources/<resourceUid>`.
To manage the same Host with OpenTofu (`takos-inc/edge` / `takos-inc/takoform`), export
`TAKOFORM_TOKEN="$KEY"` and point `provider "edge"` (or `provider "takoform"`) at your Host's
`TAKOSERVER_PUBLIC_ORIGIN` (with `allow_insecure_loopback = true` if you used
`http://127.0.0.1:8787`).

Keep the assertion, session, and API key out of shared logs and shell history,
and treat the container logs as credentials. Do not dump `docker inspect` or
`docker compose config`: the container environment holds the cursor key.

To keep an artifact (`WorkerBundle/1.0.0/`, `StaticAssetBundle/1.0.0/`, or
`SQLiteMigrationSet/1.0.0/`), publish the manifest and files over public HTTPS
and create the Resource by the manifest URL and SHA-256; the Host fetches and
verifies the bytes itself when `TAKOSERVER_V1_PUBLIC_ARTIFACT_FETCH_ENABLED=true`.
Once a `SQLiteDatabase/1.0.0/` and a `SQLiteMigrationSet/1.0.0/` exist, you can
apply the SQL migrations directly with `SQLiteMigrationApplication/1.0.0/`.

## Full-Workers Docker image (`Dockerfile.workers`, Linux x86-64)

The default `Dockerfile` intentionally stays lightweight and omits `workerd` and
`workflow-execution-guard`. When you want to run self-hosted Workers in Docker on
Linux x86-64 — including `ModuleWorker/1.0.0/`, `WorkerVersion/1.0.0/`,
`WorkerDeployment/1.0.0/`, `WorkerCronTrigger/1.0.0/`, `QueueConsumer/1.0.0/`,
`ActorNamespace/1.0.0/`, `DurableWorkflow/1.0.0/`, and optional TCP 443
`WorkerEndpoint/1.0.0/` — build the separate `Dockerfile.workers` image instead.

`Dockerfile.workers`:

- Compiles `services/workflow-execution-guard` from this checkout using the
  pinned Go 1.26.11 toolchain (`CGO_ENABLED=0`, Linux x86-64) and installs it at
  `/usr/local/bin/workflow-execution-guard` (`0755`, root-owned).
- Downloads the pinned closed-graph `workerd-closed-graph-2026-08-11-linux-x64`
  binary from GitHub Release `v2.0.0-rc.1`, verifies its exact SHA-256 digest
  (`c00638f195e4a9fda4bafb07bb7b1674e4d8324d0072efbf0ea57beb0ff08e52`), and
  installs it at `/usr/local/bin/workerd-closed-graph` (`0755`, root-owned).
- Keeps the same pinned Bun 1.4.3 runtime base, non-root `bun` user (UID 1000),
  and `0700` `/var/lib/takoserver` data root, while setting
  `TAKOSERVER_WORKERD_BINARY=/usr/local/bin/workerd-closed-graph` and
  `TAKOSERVER_WORKFLOW_EXECUTION_GUARD_BINARY=/usr/local/bin/workflow-execution-guard`.

Build directly (downloading and verifying `workerd` during build):

```sh
docker build -f Dockerfile.workers -t takoserver-selfhost-workers:local .
```

Or reuse an already-downloaded local `workerd-closed-graph-2026-08-11-linux-x64`
binary via BuildKit's `--build-context` (the `workerd-verify` stage still checks
its exact SHA-256 before copying it into the final image):

```sh
docker build -f Dockerfile.workers \
  --build-context workerd-artifact=/path/to/tools \
  -t takoserver-selfhost-workers:local .
```

At runtime, the container still applies strict fail-closed Form catalog
filtering:

- With `TAKOSERVER_TAKOFORM_V1_CONFIG` + `TAKOSERVER_TAKOFORM_V1_CURSOR_KEY`,
  `workerd` automatically enables `ModuleWorker`, `WorkerVersion`,
  `WorkerDeployment`, and `WorkerCronTrigger` alongside the 8 base storage,
  queue, artifact, and SQLite migration Forms (12 Forms).
- Add `TAKOSERVER_V2_WORKER_PRIVATE_PLANES` (five fixed loopback ports + private
  signing key files mounted or stored inside `/var/lib/takoserver` with mode
  `0600`) to enable KV, ObjectBucket, SQLite, and QueueProducer Worker bindings
  plus `QueueConsumer/1.0.0/`.
- Add `TAKOSERVER_V2_WORKER_RUNTIME_BOOT={"actor":true,"workflow":{"maximumRegistrations":64}}`
  to enable `ActorNamespace/1.0.0/` and `DurableWorkflow/1.0.0/` (using the
  bundled `workflow-execution-guard`).
- Optionally add `TAKOSERVER_RUNTIME_INPUT_SEAL_KEYRING` to enable sealed
  `WorkerVersion` `privateInputs`, and add `TAKOSERVER_V1_WORKER_ENDPOINT_HTTPS=1`,
  `TAKOSERVER_WORKER_ENDPOINT_SUFFIX`, TLS cert/key, and `-p 443:443` (with
  `--cap-add NET_BIND_SERVICE` if binding port 443 as non-root `bun`) to enable
  `WorkerEndpoint/1.0.0/`.

## Legacy Host API v2 mode

To run the container in Host API v2 mode instead of Takoform v1, set
`TAKOSERVER_TAKOFORM_V2_CONFIG` and `TAKOSERVER_TAKOFORM_V2_CURSOR_KEY` (and
omit `TAKOSERVER_TAKOFORM_V1_CONFIG`). You can also supply both v1 and v2
configuration together on an HTTPS origin to serve both surfaces during a
transition.

## Stop, update, and verify

`docker compose stop` sends the Host a graceful shutdown signal, with 30
seconds before Docker's deadline. It keeps the container and the data volume.
Never use `docker compose down -v` or Docker pruning on an installation you
keep.

To update, in the same checkout directory:

1. Stop the Host, copy the stopped volume and the env file into a private
   directory, and tag the image the Host was running so it stays available.
   Startup can apply forward SQLite migrations, so these copies are the way
   back:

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

   `docker compose run` mounts this project's own volume, so the copy cannot
   come from the wrong one. The copies hold the operator and signing keys and
   the cursor key; keep them private. Without the tag, rebuilding moves
   `takoserver-selfhost:local` and Docker pruning may delete the old image.
2. Check out the new reviewed commit of `main`, rebuild and start it:

   ```sh
   git fetch origin
   COMMIT=$(git rev-parse origin/main)   # the commit to review and run
   git checkout --detach "$COMMIT"
   docker build -t takoserver-selfhost:local .
   docker compose up -d --no-build
   ```

   If an earlier rollback added a `TAKOSERVER_DOCKER_IMAGE` line to `.env`,
   delete that line before `up`, or it starts the old image again; keep
   `COMPOSE_PROJECT_NAME`.
3. Rerun the health, discovery, and Forms checks above.

Going back means restoring the copy into a fresh volume and starting
`takoserver-selfhost:before-<stamp>` with it (`compose.yaml` takes its image from
`TAKOSERVER_DOCKER_IMAGE`), not reverting only the image. If the env file changed
after the copy, first put `~/takoserver-backups/takoserver-env-<stamp>` back in
its place. With this Host stopped, a new project name gives a fresh volume:

```sh
docker compose stop
STAMP=20261017T091500Z   # the stamp in the copy's file names
printf 'COMPOSE_PROJECT_NAME=takoserver-restore\nTAKOSERVER_DOCKER_IMAGE=takoserver-selfhost:before-%s\n' \
  "$STAMP" >> .env
docker compose run --rm --no-deps -T --entrypoint tar takoserver \
  -C /var/lib/takoserver -xpf - < ~/takoserver-backups/takoserver-data-$STAMP.tar
docker compose up -d --no-build
```

The two lines added to `.env` keep every later `docker compose` command, in any
shell, on the restored project and the old image. A command without them would
act on the original project instead, or, without the image line, start the
newer image on the restored volume, whose migrations would undo the rollback.
Remove them to return to the original project.

Maintainers, and anyone with Bun installed, can run the explicit local
regression check from the checkout:

```sh
bun run test:selfhost-docker
```

It builds a uniquely tagged image, starts Docker-run and Compose Hosts with
fresh named volumes and random local credentials, checks non-root execution,
mode 0700, loopback publication, health, discovery, rejection without a key,
operator sign-in, organization/API-key creation, Form support and authenticated
reads, then restarts both Hosts and confirms identity/state persistence.
It prints no credentials or container logs. The check stops its own containers
and retains them, their volumes, and its image for inspection; it does not
remove or touch existing resources. The canonical quality workflow runs this
check separately from the portable `bun run check` gate.

## Related

The opt-in private Docker container supply wiring is documented in
[Container Docker candidate](container-docker-candidate.md).
