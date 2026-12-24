# Supplemental conformance checks

Observed 2026-12-12 in the Next qualification worktree. `tests/supplemental-contract.ts`
adds targeted checks for three Settlement IDs using the caller-supplied fresh organization and
Store, so the same contract can run against memory, PostgreSQL, and workerd adapters.

## Added evidence

- `SETT-ALW-05`: two anniversary billing periods create distinct invoices; the same standing
  Allowance accumulates billed value and keeps its latest receipt URL, duplicate close returns the
  prior invoice, and runtime authorization remains active. Each period's charge is reserved and
  settled through `RuntimeMeterAllocator` and its trusted metering record; the post-collection crash cases run separately in
  `tests/payment-crash.ts` and `tests/durable-crash.ts`.
- `SETT-LEDGER-02`: a metering report split at an exact billing switch is charged against each
  segment's own Allowance and Offering, and a zero-duration reading at the boundary belongs to the
  new segment. Existing `tests/settlement.test.ts` coverage still supplies stop history, delete
  cutoff, recovery, cap, and zero-cost cases.
- `SETT-EXIT-01`: closing the current Allowance gives a confirmed Resource the configured full
  grace interval beginning at the stop time. The [exit contract](../tests/exit-contract.ts)
  also checks late confirmation, release after an outstanding operation,
  generation-specific outage extensions, rejected stale evidence and free DELETE.
  A live provider must still support owner export and verified retention.

The existing Core requirements remain assigned to their current suites: `CORE-RES-07` and
`CORE-PRIV-02` are exercised in `tests/fault-contract.ts`. `CORE-OP-03` is exercised in
`tests/crashes.ts` and `tests/durable-crash.ts`. They are reused as evidence and are not repeated by this Settlement contract.

Passing this supplement with memoryStore is local evidence only. Adapter parity requires each
PostgreSQL and workerd qualification runner to invoke this exported function successfully; neither
result establishes operator integration or production behavior.

## Abrupt termination of the local Worker

`bun run test:durable` first checks orderly restart. A separate Node process
then starts one disposable local workerd with a persistent SQLite-backed DO.
The [crash test](../tests/durable-crash.ts) uses the child handle captured
during that startup. It refuses to signal anything unless it can identify
exactly one such child. It never searches the system process list.

The test holds external responses until there is one accepted operation,
one interrupted before its effect, one with an effect already recorded, and
a synthetic payment with a receipt held outside the Worker. It terminates
the Worker with SIGKILL and reopens the same directory. It checks the pending
and reconciling states before recovery, the same IDs on replay, the deadline
fence, the external calls, an empty outbox, and one collection across lookup
and replay for the interrupted period. The next anniversary period is
collected separately. The external service is a fixture in the surviving
Node process. The [standing ledger](../tests/standing-ledger-contract.ts)
also checks the boundary between billing sources.
This does not cover an outage of both systems, refunds, a deployed Worker,
or any additional IDs in the published probe.
