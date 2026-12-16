# Local SQLite workload benchmark

`tests/sqlite-workload.ts` is an opt-in synthetic benchmark for comparing the native SQLite application path across 1, 10, and 100 database UIDs. It creates each database and applies its schema through the Host API and `LocalSqliteTarget`, then runs work only through that target's UID-scoped binding. It does not change Host or application behavior.

## Run

Use Node 26 with the native `node:sqlite` module. Bun bundles the TypeScript entry point to plain JavaScript in a temporary directory; Node then runs the Host target and native SQLite. The example places temporary database files under `TMPDIR` and removes them after each cardinality finishes.

```sh
mkdir -p /root/dev/tmp
task_scratch=$(mktemp -d /root/dev/tmp/sqlite-workload.XXXXXX)
bun build tests/sqlite-workload.ts --target node --outfile "$task_scratch/sqlite-workload.mjs"
TMPDIR=/root/dev/tmp node "$task_scratch/sqlite-workload.mjs"
```

The default run uses 300 operations for each cardinality and compares two scenarios with exactly the same operation mix and total work. Use these options to change the run:

```sh
task_scratch=$(mktemp -d /root/dev/tmp/sqlite-workload.XXXXXX)
bun build tests/sqlite-workload.ts --target node --outfile "$task_scratch/sqlite-workload.mjs"
TMPDIR=/root/dev/tmp node "$task_scratch/sqlite-workload.mjs" \
  --databases 1,10,100 --workload 300 --concurrency 8
```

`--databases` accepts unique counts from 1 through 100. `--workload` is the total number of operations in each scenario (6–100,000). `--concurrency` is the number of async workload loops (1–128); `node:sqlite` itself is synchronous in this process, so this is not a multi-core or simultaneous-writer test.

To exercise the optional queue payload limit, add `--input-bytes 65536,262144,1048576`. This example bounds input to 64 KiB per database, 256 KiB per organization and 1 MiB for the isolate. These values are synthetic. The same [input budget](sqlite.md) remains in effect when the target reopens. Each scenario checks that all reservations are returned and records the maximum node payload sampled at dispatch completion. This sample excludes transport, validation and JavaScript object overhead. It is neither a heap measurement nor a customer charge. Omit the argument to keep the existing count-only behavior.

## Queue and execution limits

Use `--max-queue-wait-ms 30000` to reject work that waited too long to start. A rejected task has no dispatch timing. To include the [Linux execution budget](sqlite.md#optional-execution-budget-on-linux), build the library in the same private directory as the Node bundle and pass its digest. Omit the digest for the ordinary SQLite path. Keep all other inputs identical when comparing the two paths.

```sh
umask 077
task_scratch=$(mktemp -d /root/dev/tmp/sqlite-workload.XXXXXX)
bun build tests/sqlite-workload.ts --target node --outfile "$task_scratch/sqlite-workload.mjs"
cc -std=c11 -O2 -shared -fPIC -Wall -Wextra -Werror -pedantic \
  src/sqlite/execution-budget.c -o "$task_scratch/execution-budget.so"
digest=$(sha256sum "$task_scratch/execution-budget.so" | cut -d ' ' -f1)
TMPDIR="$task_scratch" node "$task_scratch/sqlite-workload.mjs" \
  --input-bytes 65536,262144,1048576 --max-queue-wait-ms 30000 --execution-sha256 "$digest"
```

The synthetic SQL limits are 64 progress callbacks, 30 seconds of thread CPU and 60 seconds of elapsed time per call or migration file. They also apply during setup and readback. Each scenario reports the calling thread's user and system CPU combined in `threadCpuMicros`. This covers the harness, queue, binding and embedded database during the measured loop. The optional `execution` object totals the narrower in-engine observations over those same operations. A successful run requires one sample per operation and zero stops. Short statements can finish with zero callbacks. These measurements do not cover other threads or servers. They cannot establish a customer price, a billable row count or an enforceable whole-process limit.

## Synthetic work and comparison

Each operation cycles through three paths:

- **Like:** one transaction inserts a like; a SQLite trigger writes its notification outbox row.
- **Search:** a read-only FTS5 query searches for a per-database marker and verifies the returned post UID.
- **Completion:** one transaction creates a run, conditionally marks it completed, records its message, and appends an outbox row.

The `quiet-distributed` scenario spreads the fixed operation count evenly over all database UIDs. `concentrated-noisy-neighbor` keeps that same total and operation mix: even-numbered operations are distributed across UIDs 1..N-1 and odd-numbered operations go to UID 0. These streams alternate throughout the run. The JSON records p95 for the other databases as a group and its percentage change from the quiet run. With one database there is no separate neighbor, so both scenarios target that one UID and cannot demonstrate cross-database isolation.

After each scenario, the harness closes the target, opens the same files again, and reads the durable rows from fresh bindings and checks exact expected counts, notification-trigger counts, completed-run/message/outbox counts, the database identity row, and absence of outbox rows attributed to another database UID. A failed SQL operation or a failed correctness assertion is reported as an error; latency values alone never fail the run.

## JSON output

The process writes one JSON document to stdout with schema `takoserver.sqlite-workload.v1`. It includes runtime and workload inputs, database count, scenario, exact work and noisy-operation counts, total elapsed time, throughput, sample and error counts, p50/p95/p99 elapsed milliseconds overall and by operation and UID, plus expected and observed durable counts for each UID. The output is suitable for saving and comparing local runs.

For each scenario, `dispatch.all` and `dispatch.neighbors` separate time in the queue (`waitMs`) from time spent after selection (`runMs`, including the grant recheck, opening the native session, SQL, validation, cleanup and promise settlement). Both include every dispatched operation. Time spent before submission is visible only in the end-to-end samples. `dispatch.notDispatched` counts calls rejected before selection. A successful run requires exactly one timing per binding call for every UID. Setup and post-reopen checks are outside the sample. At concurrency above 64 an individual database may hit its admission limit.

Percentiles use the nearest-rank sample (`ceil(p * n)`). Group throughput uses each group's successful sample count divided by the whole scenario's elapsed time. Error operations are excluded from latency samples, included in error counts/details, and set a nonzero process exit code. Correctness mismatches throw and also set a nonzero exit code.

## Local observation on 2026-12-13 before WAL retention and fair scheduling

Node 26.1.0 on Linux with `--databases 1,10,100 --workload 600 --concurrency 8`
completed 3,600 operations with zero errors, including the post-reopen checks.
The shared local disk also served concurrent workspace I/O.

| Databases | Scenario | All operations p95 / p99 (ms) | Other UIDs p95 (ms) | Operations/s |
| ---: | --- | ---: | ---: | ---: |
| 1 | Distributed | 219.73 / 2,431.98 | — | 90.6 |
| 1 | Concentrated | 241.82 / 266.53 | — | 66.6 |
| 10 | Distributed | 232.79 / 422.27 | 240.56 | 59.9 |
| 10 | Concentrated | 176.47 / 217.56 | 174.67 | 144.0 |
| 100 | Distributed | 141.45 / 171.39 | 141.66 | 73.3 |
| 100 | Concentrated | 146.01 / 188.46 | 138.42 | 168.6 |

Here the independent UIDs' p95 fell by 27.4% and 2.3% respectively when
one UID received half the operations. This changes how much work the other
UIDs receive. The large timing variation in the single-UID runs also shows
why this sample alone cannot establish isolation or a service-level target.

## Limits

This is a deterministic synthetic workload on one local Node process and one local filesystem. It measures the implementation and machine used for that run; it does not establish cloud capacity, multi-process contention, network delay, production demand, host placement, recovery performance, or a platform service level. The async loops do not make synchronous SQLite calls run in parallel, and the benchmark makes no capacity or latency claim. The 20% p95 comparison and 100 ms target in the app-database plan are review prompts for broader isolated testing, not pass/fail thresholds in this harness. Synthetic rows contain no live or production data and all database files are temporary. The generated bundle is also temporary and can be removed when the comparison is complete.
