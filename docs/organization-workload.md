# Organization workload measurement

This opt-in synthetic fixture compares ordinary Host resource updates stored in SQLite-backed Miniflare Durable Objects and a disposable local PostgreSQL 17 instance. It records local evidence for TASK-0140 phase 7; it does not establish capacity, readiness, pricing, or production behavior.

## Run

Run on the NVMe checkout with Bun and Docker available. PostgreSQL is created by the existing disposable test helper and is removed after the run. The Miniflare SQLite state and all temporary files are placed under `/root/dev/tmp` by this example and removed at exit.

```sh
mkdir -p /root/dev/tmp
TMPDIR=/root/dev/tmp bun tests/organization-workload.ts
```

The default measures 1, 100, and 1,000 organizations using an equal-total profile of 1,000 updates and a per-organization profile of 10 updates per organization. A smaller local proof can select one organization and a few updates:

```sh
TMPDIR=/root/dev/tmp bun tests/organization-workload.ts \
  --organizations 2 --total-work 4 --per-organization 2 --concurrency 2
```

Options are `--organizations 1..1000` (the default set is `1,100,1000`), `--total-work 1..30000`, `--per-organization 1..10000`, `--concurrency 1..128`, and `--profile both|equal-total|per-organization`. Each invocation is limited to 30,000 updates across selected profiles and cardinalities; the per-organization input also must stay within that total. For the equal-total profile, `--total-work` must be at least the largest selected organization count so each organization receives an update. Both adapters run the same deterministic counts and update ordering. The equal-total profile distributes one fixed operation count as evenly as possible across the selected organizations. The per-organization profile fixes the operation count per organization, so total work grows with organization count. Set a small count explicitly for a quick proof; the defaults are a longer measurement.

## Work and observations

Each organization is initialized with one fixture resource outside the timed workload. Every timed operation uses the Host's ordinary update mutation, idempotency key, persisted outbox, synthetic target dispatch, and read-back. Updates within one organization are sequenced; configured concurrency applies across independent organizations. The fixture does not synthesize Cloudflare placement or simulate networked external providers.

The JSON output schema is `takoserver.organization-workload.v1`. A shared scheduler runs both adapters with the same per-organization sequencing and concurrency limit. For every operation, the outer Bun caller measures from before the update adapter call until its result and confirmed readback have returned. `callerObservedOperationMs` reports p95/p99 of those per-operation samples. The scheduler also reports `callerMonotonicElapsedMs`, `callerWallElapsedMs`, throughput based on caller wall time, and maximum in-flight work. `runtimeClockPhaseSamplesMs` contains internal acceptance, dispatch, total, and queue-wait samples from the adapter runtime; those phase timings are not caller-visible latency. Setup and isolation checks are excluded from throughput. The report also includes pending outbox depth observed before dispatch and up to eight neighboring organization pairs read in both directions to check isolation. It checks exactly the planned sample count, a successful read after every completed update, unique operation IDs, unique per-organization resource IDs, expected generation, and cross-organization `not-found`. Percentiles use nearest rank. Measurement values are observations, not pass/fail latency targets.

### Observed local run — 2026-12-13

Run with `--total-work 1000 --per-organization 2 --concurrency 8` to reproduce the input sizes below. Both profiles completed 10,404 updates across the two adapters on the same local machine and NVMe filesystem with all reported invariants passing. Caller p95/p99 include the complete update call and confirmed readback. Equal-total sent 1,000 updates at each organization count; per-organization sent two updates per organization.

| Adapter | Profile | Scope | Caller p95 / p99 (ms) | Wall (ms) | Throughput (ops/s) | Errors |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| PostgreSQL 17 | Equal-total | 1 org / 1,000 total | 37.9 / 54.7 | 25,970 | 38.5 | 0 |
| PostgreSQL 17 | Equal-total | 100 orgs / 1,000 total | 48.0 / 66.7 | 4,453 | 224.6 | 0 |
| PostgreSQL 17 | Equal-total | 1,000 orgs / 1,000 total | 52.8 / 75.2 | 5,091 | 196.4 | 0 |
| PostgreSQL 17 | Per-organization | 1 org / 2 total | 26.5 / 26.5 | 48 | 41.7 | 0 |
| PostgreSQL 17 | Per-organization | 100 orgs / 200 total | 56.0 / 58.5 | 1,008 | 198.4 | 0 |
| PostgreSQL 17 | Per-organization | 1,000 orgs / 2,000 total | 41.9 / 62.1 | 5,845 | 342.2 | 0 |
| Miniflare SQLite DO | Equal-total | 1 org / 1,000 total | 16.9 / 25.6 | 6,814 | 146.8 | 0 |
| Miniflare SQLite DO | Equal-total | 100 orgs / 1,000 total | 28.6 / 30.7 | 3,002 | 333.1 | 0 |
| Miniflare SQLite DO | Equal-total | 1,000 orgs / 1,000 total | 106.2 / 120.2 | 14,032 | 71.3 | 0 |
| Miniflare SQLite DO | Per-organization | 1 org / 2 total | 15.5 / 15.5 | 27 | 74.1 | 0 |
| Miniflare SQLite DO | Per-organization | 100 orgs / 200 total | 141.2 / 151.9 | 2,946 | 67.9 | 0 |
| Miniflare SQLite DO | Per-organization | 1,000 orgs / 2,000 total | 486.6 / 1,638.4 | 285,340 | 7.0 | 0 |

This is a small synthetic local sample, not a controlled platform comparison. Both adapters share the machine's local disk, and concurrent workspace I/O can affect results. The 1,000-organization Durable Objects per-organization run's 285,340 ms wall time and wider p99 reflect this local caller path; they do not establish Cloudflare capacity or a service target. The saved full and tiny JSON outputs are local scratch evidence, not repository inputs.

Queue wait is the elapsed time between Host acceptance and the fixture's dispatch call, including the outbox read used to sample queued work. Pending work counts Host outbox entries at that point. No dispatch delay is injected. The synthetic target completes in process, and the fixture does not measure a real queue service or its delivery delay.

## Limits

This compares one local Bun/Miniflare runtime against one local PostgreSQL 17 container on one machine. Each invocation is hard-limited to 30,000 total update operations across its selected profiles and cardinalities; per-organization setup is dispatched in small batches and workload concurrency is bounded by `--concurrency`. It does not prove Cloudflare production behavior, multi-machine contention, organization placement, failover, recovery, external queue delivery, commercial capacity, service levels, or cost. The equal-total and per-organization profiles describe synthetic input only. Keep the full measurement and any later isolated-environment results separate from this local proof. The test changes no tracked database, active configuration, production resource, or external credential.
