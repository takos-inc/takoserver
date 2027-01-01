# Takoserver Next

Takoserver is an independent Takoform v1 Host implementing Edge Forms 2.0.0 natively on open `workerd` / WinterTC runtime interfaces. No production catalog, supply, price, credentials, or payment processor is configured in this repository.

## Run the checks

Use Bun 1.4.3 and Node.js 24+. Self-host SQLiteDatabase and ActorNamespace on Node.js 24 require **24.12.0+**: the connection guard uses [`setAuthorizer`](https://nodejs.org/download/release/v24.10.0/docs/api/sqlite.html#databasesetauthorizercallback) (added in 24.10.0) and [`enableDefensive`](https://nodejs.org/download/release/v24.12.0/docs/api/sqlite.html#databaseenabledefensiveactive) (added in 24.12.0). Other Node.js releases must provide both APIs; older runtimes fail closed. The portable suite uses a temporary Miniflare instance with local SQLite Durable Objects. The PostgreSQL suite requires Docker and a locally available `postgres:17-alpine` image.

```sh
bun install --frozen-lockfile
bun run check
bun run test:postgres
```

## Architecture

- `src/core/`: Takoform v1 Resource, Operation, idempotency, DAG reference validation, global custom domain admission (`CustomDomain/2.0.0`), and outbox delivery.
- `src/core/capacity.ts`: the most live resources one organization may hold (`capacity`), and optional lower limits for some Forms (`resourceLimits`). A create over a limit has no effect and answers `409` with the type `https://takoserver.com/problems/resource-limit-reached` and a sentence with the limit and the current count. Clients must not retry it. `429` is only for refusals that end with time.
- `src/http/`: Takoform v1 HTTP transport (`createApi`) with origin checks, discovery, and pluggable extension routes (`extraRoutes` / `extensions`).
- `src/identity/`, `src/settlement/`, `src/billing/`: Direct Login, Settlement allowances/meters (1m/15m/1h UTC windows), billing ledgers, checkout, and account API/page.
- `src/storage/`: PostgreSQL 17 (`./postgres`) and SQLite Durable Object (`./durable`) transactional stores.
- `src/edge-v2/`: platform-neutral Edge Forms 2.0.0 catalog (11 Forms, 7 Interfaces), 9 Meters, backend ports, `createEdgeV2Target`, and read-only Exit Grace export (`GET {root}/ext/edge-v2/export/{uid}`). See [docs/edge-v2.md](docs/edge-v2.md).
- `src/edge-v2/selfhost/`: OSS self-host implementations (`workerd`, Caddy, native SQLite `D1Database`, SQLite KV/Queue, filesystem `R2Bucket`, Vixie cron, `DurableObjectNamespace`, rootless Docker `Container`).
- `src/selfhost.ts`: combines PostgreSQL, identity, billing, Takoform HTTP API, and optional Edge v2 Exit Grace export routes.
