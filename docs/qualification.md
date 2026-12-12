# Takoserver Next qualification

The 2026-12-12 baseline contains 31 Core requirements and 16 Settlement requirements. Local evidence is tracked separately from CI, operator integration and production. A test of the published example Forms does not certify a deployed Edge Form.

## Frozen inputs

| Input | Revision | Pinned artifact |
| --- | --- | --- |
| Takoform protocol | `5fac681ad4e6090c26222b190bf5064755d4c26b` | Five normative documents, the 47 requirements and the public, independent probe |
| Edge Forms | `fda21a944123654a533a15865d69a72231ec7298` | 18 exact Form URLs at 1.0.0 and a catalog of 23 Meters |

The verifier reads Git objects by commit and checks their digests. The probe loader checks its own inputs before running on a temporary loopback listener. Use the local checkout paths, even if the working copies have unrelated changes. The harness accepts no target URL, operator credentials or production database.

```sh
bun scripts/verify-spec.ts <takoform-path> <takoform-forms-path>
bun run test:probe <takoform-path> postgres core
bun run test:probe <takoform-path> postgres settlement
bun run test:edge-probe <takoform-path> core
bun run test:edge-probe <takoform-path> settlement
```

Both probe runners propagate incomplete coverage. Inspect the reported failed, partial and untested IDs separately. The local HTTP probe covers 28 Core IDs, with three additional fault requirements outside its reach. The autonomous postpaid fixture exercises 13 Settlement IDs, with partial coverage for the conditional next-action case. The other three IDs need additional tests. The [register](../tests/requirements.json) maps each ID to a local check. A result stays pending for release until the relevant configurations and faults are covered.

## Prototype delta

| Area | Earlier prototype | Current evidence and work left |
| --- | --- | --- |
| Requirement coverage | The upstream reference Host passed 42 tests after a timeout change. | It earns zero Next credit. The independent probe and the local fault suites run on this code. |
| Persistence | The PostgreSQL prototype had an initial schema plus separate unintegrated SQL fragments. | The two fresh adapters share transactional domain logic. Existing state is never imported. Production backups and restoration are unqualified. |
| HTTP and failure handling | The probe and recovery runners referenced missing files. | [Crash tests](../tests/crashes.ts) interrupt a disposable process at three boundaries and restart its database. [Fault checks](../tests/fault-contract.ts) exercise reference protection, temporary input expiry, retained errors and terminal fencing. |
| Identity and recovery | Membership was provisioned by the operator. | [Login verification](../tests/identity-browser.test.ts) checks organization selection and approval. The self-host flow includes revocation. Production federation and account recovery need operator integration. |
| Runtime and delivery | No complete execution, restoration or Edge qualification. | The examples use controlled targets. A hosted deployment still needs a queue, reconciliation and real supply verification. No partial implementation may be advertised. |

## Accounting evidence

[The combined test](../tests/billing-contract.ts) starts management and runtime on one account, accepts a resource, cancels management, updates the resource, rejects an over-limit update without a hold, and closes a period. It reconciles the runtime-only Settlement amount with the combined invoice. No real charge occurs. The [Settlement tests](../tests/settlement.test.ts) separately exercise exact rounding, standing limits, cutoff and exit rules.
