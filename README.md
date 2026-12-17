# Takoserver Next

Takoserver is an independent Takoform v1 Host. This branch contains the Next implementation under development. It does not run the previous service or migrate its records. No production catalog, supply, price, credentials or payment processor is configured.

## Run the checks

Use Bun 1.4.2 and Node.js 26. The portable suite uses a temporary Miniflare instance with local SQLite Durable Objects. The PostgreSQL suite requires Docker and a locally available `postgres:17-alpine` image. It creates disposable loopback-only instances with random credentials and does not accept an existing database URL.

```sh
bun install --frozen-lockfile
bun run check
bun run test:postgres
```

The [qualification notes](docs/qualification.md) describe the pinned upstream inputs, independent public HTTP probes and their incomplete coverage. The probe Forms and operator identities exist only in test code. The public probes return a nonzero status for incomplete coverage even if every executed check passed.

## Embedding the Host

- `src/index.ts` exposes the Web API, Host and commercial modules. Supply an explicitly verified Form catalog, stable independent keys, an authorization adapter, durable storage and an execution target. Only expose the returned fetch handler publicly. Membership changes, target dispatch, recovery and accounting are trusted operator capabilities.
- For a new, dedicated single-writer PostgreSQL Store, the operator can call
  `claimPostgresWriter(sql, null)` once and keep the returned Store and generation together.
  A planned handoff calls it with the exact previous generation. The transition
  waits for admitted transactions. Stale handles fail before running their generator.
  Reconcile a lost acknowledgement with `postgresWriterGeneration(sql)` before
  making another explicit decision. A generation is a compare-and-swap value,
  never a credential or a way to reconstruct a handle. This opt-in layout has
  its own schema marker (-1) and writer row. Ordinary Stores remain version 1.
  Neither can open the other. Never convert an existing database in place.
  Only the operator may claim ownership. Fence former primaries, verify synchronous
  replication, stop old issuers and drain external operations before moving traffic.
  The transaction guard operates within one authoritative database and cannot
  prevent split brain between independently writable copies.
- `src/selfhost.ts` connects those services to a caller-owned PostgreSQL 17 connection. The operator provides the browser identity verifier and session context. The [standalone account](docs/selfhost-account.md) is opt-in. [The self-host test](tests/selfhost.ts) runs approval, execution after restart and revocation with a disposable identity.
- `src/storage/durable.ts` adapts one named SQLite-backed Durable Object to the same local transaction interface. The [local Worker](tests/durable-worker.ts) exercises the storage and Host contract. It is test code and must never be published.
- `src/core/accept.ts` persists an operation, its idempotency receipt, capacity, references, applicable holds and delivery intent together. The target must permanently fence superseded attempts and reconcile by the same operation ID. Recovery drains persisted work after notification loss. Unknown effects stay reserved.
- `src/settlement/` handles resource prices, authorizations and usage. `src/billing/` handles independent management and runtime contracts and combines them on an organization invoice. Runtime action holds and the monthly budget are reserved in one transaction when accounting is enabled. The test prices are illustrative.

A deployment must supply a trusted identity source, verified access to execution targets and contract-specific billing. Test credentials, probe URLs, fake receipts and the in-memory Store must stay out of deployments. Recovery against real supply, verified export paths, full metering, and actual end-user application journeys remain qualification work.

## Local integration paths

- The [account API](docs/account-api.md) and [server-rendered account page](docs/account-page.md) show both contracts and the organization limit. The [opt-in USD contract](docs/threshold-billing.md) collects a shared monthly base plus usage at a recurring threshold. The [JPY contract](docs/yen-contract.md) uses a shared monthly base plus prepaid usage. Legacy USD contracts retain their inclusive minimum. Verified mobile sessions can read usage. A server-side grant can be requested only after a backed purchase. The [billing test](tests/billing-contract.ts) covers loss of approval acknowledgement and service-specific cancellation.
- A [static site journey](tests/static-journey.ts) runs against the file store and a separate selector. The [R2 adapter](docs/r2.md) runs a separate persistent workerd test. It covers corrupted updates, recovery from a lost receipt and ingress during management loss. The TLS and remote source are fixtures. These Forms remain unlisted.
- The [native database adapter](docs/sqlite.md) uses a separate Node.js runtime. The organization ledger and application data have different owners and storage.
- `confirmFunding` accepts a correlated outcome after operator verification. No payment callback route is installed. The operator must verify the processor and retain reconciliation evidence.
- [Management metering](docs/management.md) binds the reservation to a machine, application and work ID. A separate collector verifies units at finalization.
- [Additional fault cases](docs/supplemental.md) run against both storage adapters. They include two successive statements against the same standing allowance.
- [Paid serving](docs/serving.md) binds an approved deployment to a short-lived grant, publishes the grant and selection together, and queues an independent stop on runtime cancellation. An operator must supply scheduling and authenticated delivery.
- [Application execution](docs/application-runtime.md) describes the hidden catalogs, weighted selection, mixed static and dynamic sites, service bindings and event delivery. [Storage](docs/object-bucket.md), [custom domains](docs/custom-domain.md), [events](docs/event-scheduler.md) and [Container](docs/container.md) have separate qualification limits.
- The [Durable Object restore test](docs/restore-durable.md) uses a local
  checkpoint and independent effect witnesses. The separate [PostgreSQL
  restore test](docs/restore-postgres.md) requires local Docker, a cached
  PostgreSQL 17 image and enough temporary disk for a physical backup.
