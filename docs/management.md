# Management metering API

This is the Takoserver server-to-server API for Takosumi Hosted's **management** usage. It is separate from the public `/account` API and from Takoform Resource settlement. The API records hosted runner work and optionally hosted management state against the same organization monthly limit used by runtime usage. It does not start a subscription or move money.

The handler is `createManagementApi` in `src/billing/management.ts`. Mount it only after configuring a dedicated machine credential verifier, trusted price catalog, and local ownership and measurement verifiers. No production verifier or price catalog is shipped here.

## Authority and units

`verifyMachineCredential(request)` must verify a dedicated server credential and return `{ audience: "management-metering", principal, sourceId }`. `principal.organization` is the billed organization; `sourceId` is the stable Hosted source identity. The verifier must reject ordinary Account `service` bearer tokens, browser sessions, mobile tokens, expired credentials, and a credential for another organization. The ledger must grant that verified machine principal write permission. Request JSON, a header asserting an organization, and the quote ID cannot choose an organization or source.

The handler requires `Authorization: Bearer <dedicated-machine-token>` and rejects `Cookie` and `Origin`. It exposes no CORS path. The bearer value must not be logged. The machine verifier and service mounting are operator responsibilities; this module does not mint credentials or add a member route.

Use the same trusted `priceCatalog(organization)` function for checkout and management metering. It supplies a `priceVersion` identifier, a nonempty `runnerUnit` label and positive safe integer `runnerUnitMicros`. For paid State, supply both `stateUnit` and `stateUnitMicros` under the same constraints. Omit both in a new Runner-only price version. This rejects new State quotes and reservations with HTTP 409. Keep existing agreements on their original catalog and settle existing holds at their original price. The customer reviews the offered units and prices on the [order](account-api.md#which-prices-the-customer-approves). Request bodies contain **integer units, never prices or monetary amounts**. The deployed catalog and Hosted metering integration must agree on the exact physical unit for each meter before use. This module does not declare a runner duration or storage size unit on behalf of a production operator. Both sides must pin the same price version and unit definition. Use integer millionths of the contract currency with overflow rejection. The catalog selects USD by default or JPY explicitly. The quote reports the same currency including tax.

Two local Store transaction callbacks are required:

- `ownsWork(identity, {workId, appId, meter})` proves the source owns that app and stable billable work identity. It runs on every lifecycle call.
- `verifyMeasurement(identity, {workId, appId, meter}, units)` proves the exact final units against trusted telemetry. A caller's number alone must not be treated as measurement evidence. Replayed finalizations use the stored outcome.

These callbacks should read durable operator evidence in the same organization Store transaction. They must not make network calls from inside that transaction. If evidence is produced elsewhere, the operator must stage or verify it before finalization. The local tests use deterministic stand-ins and do not establish external telemetry custody.

The operator must retain historical ownership evidence for in-flight work. If a machine credential or ownership grant is revoked while a reservation is open, this API denies finalization and release; clearing that hold then requires an operator reconciliation path with its own authority and evidence. This module does not create that path.

## HTTP contract

All paths are relative to `baseUrl`, for example `https://host.example/api/v1/management/metering/quotes`. All methods are `POST`. JSON bodies require `Content-Type: application/json`, have an 8 KiB cap, and reject unknown members. Responses are JSON with `Cache-Control: no-store`.

| Path | Body | Success |
| --- | --- | --- |
| `/management/metering/quotes` | `{ "workId": "run-1", "appId": "app-1", "meter": "hosted-runner", "maxUnits": 3 }` | `201` quote. Meter is `hosted-runner` or `hosted-state`. `workId` is the stable idempotency identity within the billed organization. No capacity is reserved yet. |
| `/management/metering/quotes/{id}/reserve` | No body | `200` quote with `status: "reserved"` after the ledger atomically reserves `maxUnits * unitMicros` under the shared monthly cap. |
| `/management/metering/quotes/{id}/finalize` | `{ "units": 2 }` | `200` quote with `status: "finalized"` and `settledMicros`. Units may be zero but cannot exceed `maxUnits`; trusted telemetry must match. The reserved amount is replaced by the exact charge in the same transaction. |
| `/management/metering/quotes/{id}/release` | No body | `200` quote with `status: "released"`; the reservation is removed from the monthly cap in the same transaction. |

A quote contains `id`, `organization`, `sourceId`, `workId`, `appId`, `meter`, `priceVersion`, `currency`, `taxMode`, `maxUnits`, `unitMicros`, `maximumMicros`, `createdAt`, `expiresAt`, `reservationId`, `status`, `finalUnits`, and `settledMicros`. The reservation ID is a readback aid, not a caller-supplied claim or authority. A quote expires after five minutes by default; the operator can configure one to 3,600 seconds. Reserve requires an active management subscription, the quoted catalog version and price, and available shared cap. Finalize uses the already reserved price even if the current catalog later changes.

Repeating a quote with the same `workId`, source, app, meter, and `maxUnits` returns the same durable quote, including its latest status. Changed content or a second source claiming that work ID fails. Repeating reserve, finalize with the same units, or release returns the stored result. A different final unit count, a release after finalization, a finalization after release, and an expired or repriced unreserved quote fail with `409 billing-conflict`. A credential for a different source fails with `403 forbidden`. Responses contain no raw credential or internal verifier error. There is no separate `Idempotency-Key` header: `workId` and quote ID are the replay keys.

## Hosted caller sequence

1. Choose a stable `workId` for one billable run or bounded state interval and a stable `appId`. Reuse them for retries; do not reuse a work ID for different work or a different app.
2. Quote with the appropriate meter and maximum units. Show or use the server's quoted version, unit price, and cap; do not send a monetary amount back.
3. Reserve before starting billable work. If reserve fails, do not start new work against the unreserved amount.
4. Finalize after trusted measurement evidence is available. Send the measured units and retry the same request after a lost response. If no chargeable work occurred, finalize zero or release the reservation according to the operator's accounting policy.
5. Release an abandoned reservation. Do not treat an unknown outcome as released; read back by replaying the same operation.

The management quote, ownership binding, reservation, and finalization share the organization Store. The ledger's reservation namespace rejects an existing runtime reservation with the same ID; finalization and release check that the row is a management reservation for the pinned app, meter, version, and amount before changing it. Management usage appears in the management invoice lines and never in Takoform Resource usage. The account's single minimum and maximum still cover both services.

Local memory tests cover quote/replay, dedicated audience and source/app fencing, trusted price/version drift, finalize exactly once, telemetry denial, release, and a runtime reservation collision. They do not prove a production machine credential, real usage evidence, provider settlement, or deployed service routing.
