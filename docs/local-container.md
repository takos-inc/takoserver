# Local Container lifecycle exercise

This is an opt-in, disposable qualification of the current OSS `Container`
target against a local Docker Engine. It uses the real
`createContainerTarget` state machine and `createContainerBinding` wrapper with
a small test-owned native port. It is not a self-host product backend or a
publisher Form conformance claim. The public Form remains unlisted.

Run only on a machine where the fixed Unix socket and the cached Linux/amd64
`busybox:1.36` fixture are trusted:

```sh
bun tests/local-container.ts --run-local
```

The command refuses a different image ID, a missing cache or daemon, and any
arguments other than `--run-local`. It never pulls or builds an image. It runs
the image by immutable local image ID with `--pull=never`, `--network none`,
no published ports, no host mounts, a read-only root, a 64 KiB `/www` tmpfs,
all capabilities dropped, and `no-new-privileges`. The test checks these
settings with Docker inspect after each creation. The fixture's HTTP service
listens only on its own loopback address; `docker exec` makes the GET probes
from inside that same isolated guest. No external registry, site, secret,
database, payment system, or production service is contacted.

One run has a random ownership label. Cleanup enumerates only that label,
verifies each exact container ID still carries it, stops and removes those
containers, and checks physical absence. A failure to prove cleanup is an
error; inspect failure is not silently interpreted as absence when the daemon
is unavailable. The test does not remove fixture images or touch other
containers. `docker exec` and container lifecycle use the explicit local
socket, so running the command requires local Docker Engine authority.

The exercise checks:

1. Generation 1 starts, passes a real guest HTTP health GET, and returns
   `one` through the current Binding wrapper.
2. Generation 2 has no health file. The target returns `health_failed`,
   removes that candidate, and keeps generation 1 serving `one`.
3. Generation 3 passes health, becomes serving, returns `three`, and the
   previous generation is physically absent after cutover.
4. DELETE closes the route, retires all owned executions, verifies physical
   absence, and subsequent Binding access is denied.

The console prints wall-clock operation durations and the small payload byte
counts observed by this local GET dispatch. They are measurements of this run,
not runtime billing meters. The test-owned `authorize` and `noReferences`
callbacks accept a fixed local identity; no WorkerVersion, Deployment,
durable Store, or Host API authorization graph is exercised. Dispatch buffers
the fixed GET response; native streaming, cancellation, upload fencing,
full HTTP framing, and all-protocol egress enforcement are unproven. The
sample `meter` is local process time and counted payload bytes, not native
network accounting or settlement. `fence`, image retention, secret custody,
scale-to-zero, crash recovery, and route switching across Host processes are
also unproven. Docker's `--network none` and local loopback do not establish
MicroVM isolation or the Form's `outboundInternet:true` semantics.

On 2026-12-13 at checkout HEAD `ad517e75d8039bd28873833078f0030e6d3e5cda`,
the opt-in run completed in this local environment with image ID
`sha256:73aaf090f3d85aa34ee199857f03fa3a95c8ede2ffd4cc2cdb5b94e566b11662`:
create 439 ms, failed update 4,728 ms, healthy update 2,025 ms, DELETE
1,537 ms; local GET ingress 15 bytes and response payload 11 bytes. Docker
reported no run-labeled containers afterward. These numbers describe that
single local run, not a service-level deadline or production readiness.
