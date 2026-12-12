# Supplemental conformance checks

Observed 2026-12-12 in the Next qualification worktree. `tests/supplemental-contract.ts`
adds targeted checks for three Settlement IDs using the caller-supplied fresh organization and
Store, so the same contract can run against memory, PostgreSQL, and workerd adapters.

## Added evidence

- `SETT-ALW-05`: two anniversary billing periods create distinct invoices; the same standing
  Allowance accumulates billed value and keeps its latest receipt URL, duplicate close returns the
  prior invoice, and runtime authorization remains active. Each period's charge is reserved and
  settled through `RuntimeMeterAllocator` and its trusted metering record; rail-side SIGKILL
  durability remains covered separately by `tests/payment-crash.ts`.
- `SETT-LEDGER-02`: a metering report split at an exact billing switch is charged against each
  segment's own Allowance and Offering, and a zero-duration reading at the boundary belongs to the
  new segment. Existing `tests/settlement.test.ts` coverage still supplies stop history, delete
  cutoff, recovery, cap, and zero-cost cases.
- `SETT-EXIT-01`: closing the current Allowance gives a confirmed Resource the configured full
  grace interval beginning at the stop time. Existing settlement tests cover blocking and outage
  extensions; this supplemental assertion does not claim to exercise every exit operation or
  restart path in the frozen requirement.

The existing Core requirements remain assigned to their current suites: `CORE-RES-07` and
`CORE-PRIV-02` are exercised in `tests/fault-contract.ts`; `CORE-OP-03` is exercised in
`tests/crashes.ts`. They are reused as evidence and are not repeated by this Settlement contract.

Passing this supplement with memoryStore is local evidence only. Adapter parity requires each
PostgreSQL and workerd qualification runner to invoke this exported function successfully; neither
result establishes operator integration or production behavior.
