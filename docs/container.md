# Container 1.0.0 candidate

This document describes the OSS control-plane candidate for the frozen
`https://edge.forms.takoform.com/forms/Container/1.0.0/` contract. The source
contract is Takoform Forms commit `fda21a944123654a533a15865d69a72231ec7298`,
`spec/forms/Container/1.0.0/index.md`. This implementation has **no live
MicroVM conformance evidence**. `containerForm.listed` remains `false`; a
deployment must not advertise Container support from these source tests.

The [local Docker exercise](local-container.md) measures the cutover for one
trusted, offline Linux fixture. It can be run independently of a MicroVM host.

## OSS boundary

`src/edge/container-form.ts` validates the closed public spec, private input
names and values, closed observations, and the exact WorkerVersion reference.
The normalized spec expands the three optional defaults, sorts secret names,
and keeps `outboundInternet` in the same Form URL for both `false` and `true`.
The Host must pass `privateInputsPresent` to the Form validator. Omitted PUT
inputs may retain a subset of the prior secret names; an explicit map must
exactly match the new names. The Host must retain only the selected encrypted
names on successful commit and must preserve the old confirmed map on failure.

`src/edge/container-target.ts` journals each operation before calling a
trusted `ContainerRuntimePort`. It records the verified executable digest and
opaque image/secret references before `start`, stages and probes a new
execution before `switch`, and confirms physical retirement before success.
The port must make every operation idempotent by operation ID and fenced by
generation across Host restarts. An exception or missing native proof leaves
the Operation unknown for reconciliation. A lost switch acknowledgement is
resolved by authoritative inspection; it does not replay application HTTP.
The target verifies a nonnegative cumulative native meter before completing
an operation; the private owner must retain and settle these readings without
double counting. Native `switchedAtMillis`, `closedAtMillis`, retirement proof,
and the target clock must use the same timebase.

Every asynchronous result is checked against the exact saved operation and
stage before it can advance the journal. A failed candidate enters a durable
discard stage. Late health results cannot undo a published generation.
Fencing permanently closes the operation to new launches, switches and
route closures. Inspection can still recognize effects completed before
the fence. The native port must also reject any outstanding calls arriving
after the fence, including a delayed upload or switch.

[Retirement](../src/edge/container-retirement.ts) records the observed stop
time, final cumulative running and transfer counters, and acknowledged
release separately per organization, UID and generation. A lost release
response can be retried without another measurement. The physical deadline
does not restart on replay. A missing meter after a confirmed timely stop
keeps the operation unresolved. An absent process alone supplies neither a
stop time nor a final reading. These records are internal evidence and do
not create charges.

After a proven missed retirement deadline, fencing can produce
`cleanup_failed` with partial effect. The same UID can then be repaired by a
new PUT or DELETE. A DELETE must recheck live and pending WorkerVersion
references atomically with route closure.

`src/edge/container-binding.ts` exposes only `fetch(Request)` to the Worker.
The trusted ports authorize the `(WorkerVersion UID, Container UID)` pair,
select one healthy serving generation atomically with cutover, and dispatch
private HTTP without exposing native addresses or credentials. The wrapper
checks request method, URL, headers, framing, and bounded streaming; strips
hop-by-hop headers; preserves application status and redirects; and does not
retry. The native port must enforce authorization revocation and physical
upload/response cancellation for all in-flight I/O, including when JavaScript
is not actively pulling a stream.

## Private runtime obligations

The `ContainerRuntimePort` and binding dispatch port are contracts for later
private composition. They are **not** a MicroVM implementation. The private
owner must prove, on the actual backend:

- OCI source/index/executable digest, config, layer and byte-limit validation;
  one `linux/amd64` selection; image retention until physical retirement;
  registry SSRF and credential isolation.
- Owned process and network isolation, default-deny egress, and public-only
  egress for `outboundInternet: true` across every protocol and port, including
  DNS rebinding, mapped IPv6, redirects, proxies, and route transformations.
- Secure generation-scoped secret custody and all-value replacement, with no
  values in public records, diagnostics, requests, or WorkerVersion env.
- Health GET 2xx without redirects, atomic route switch, old request pinning,
  scale-to-zero restart from retained config, and physical process, upload,
  socket and image-reference retirement within 30,000 ms of cutover or DELETE.
- Two-way streaming with backpressure, early response upload rules, framing
  errors before or after head, cancellation, no native retry, and actual
  running-time plus ingress/egress transfer metering through settlement.

The WorkerVersion execution/retirement deadline is separate from the
Container cutover/delete 30,000 ms physical retirement deadline. Native
proof, billing composition, Store application journeys, and Takos Computer/
Git trials remain outside this OSS source candidate.
