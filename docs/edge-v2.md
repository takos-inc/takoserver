# Edge Forms 2.0.0 Native Runtime

Takoserver implements all 11 Takoform Edge Forms 2.0.0 and all 9 Edge Meters 2.0.0 directly on open Cloudflare Workers (`workerd` / WinterTC) runtime interfaces.

## Modules

- `src/edge-v2/` (exported as `./edge-v2`, browser and `workerd` compatible):
  - `catalog.ts`: all 11 Form definitions (`https://edge.forms.takoform.com/forms/<Name>/2.0.0/`), 7 Interfaces (`.../interfaces/<name>/2.0.0`), closed Edge Forms 2.0.0 normalizers, acyclic 3-layer reference graph, and full-replacement `privateInputs` validation (`http.md`, Section 8).
  - `meters.ts`: all 9 Meter definitions (`https://edge.forms.takoform.com/meters/<slug>/2.0.0`), exact UTC 1h/15m/1m alignment, event and non-zero-preserving proportional splits, and `EdgeV2MeterCollector`.
  - `ports.ts`: 9 shared backend interfaces (`WorkerPort`, `DomainPort`, `SqlitePort`, `KvPort`, `BucketPort`, `QueuePort`, `CronPort`, `ActorPort`, `ContainerPort`), SSRF-safe SHA-256 `createArtifactFetcher` ([below](#artifact-downloads)), durable `Store`-backed receipt/fence persistence, and `createEdgeV2Target`.
  - `export.ts`: read-only no-`PUT` Exit Grace handler at `GET {root}/ext/edge-v2/export/{uid}` (`SQLiteDatabase`, `KVNamespace`, `ObjectBucket`, `ActorNamespace`).
- `src/edge-v2/selfhost/` (exported as `./edge-v2/selfhost`, Linux Node/Bun self-host):
  - `workerd-worker.ts`: blue/green revision staging, Cap'n Proto generation, static assets (`htmlHandling`, hyphenated `notFoundHandling`, `ETag`/`304`, `405` on assets-only non-`GET`/`HEAD`). This package does not launch an isolated Workerd runtime for code Workers. It rejects code Worker provisioning with `target_unavailable` unless an operator explicitly enables and pre-registers the in-process test handler; that hook is for trusted tests only and must never execute tenant artifacts. A real code Worker install requires an Edge Host that actually runs the Worker bundle with its declared bindings, such as the deployed Host endpoint documented in the module quickstarts; this local SelfHost adapter is not a complete code-runtime target.
  - `caddy-domain.ts`: prompt `idle` with DNS instructions, live `?refresh=true` DNS/TLS verification, Caddy JSON route generation, and target swap preserving TLS.
  - `sqlite-d1.ts`: native SQLite >= 3.45 (`FTS5`, `JSON1`, `foreign_keys = ON`) exposing a `D1Database`-aligned binding, `SQLiteMigration` runner (>= 1000 statements, >= 1 MiB, fail-closed on `transactional: false`), and consistent `VACUUM INTO` export.
  - `kv-sqlite.ts`: SQLite-backed `KVNamespace` with lexicographical cursor pagination and NDJSON export.
  - `bucket-fs.ts`: filesystem + SQLite metadata `ObjectBucket` aligned to `R2Bucket` (atomic `onlyIf` ETag CAS, `Headers`, `writeHttpMetadata`, `bytes()`, `range`, `startAfter`, `put(..., null)`).
  - `queue-sqlite.ts`: SQLite-backed `Queue` and `QueueConsumer` (`MessageBatch` `ack`/`retry`/`ackAll`/`retryAll`, DLQ transfer, immutable unique `queueName`).
  - `cron-scheduler.ts`: 5-field UTC Vixie cron scheduler with non-optional `noRetry()`, `ctx.waitUntil`, and no missed-tick replay after pause.
  - `actor-workerd.ts`: `DurableObjectNamespace` (`idFromName`, `idFromString`, `newUniqueId`, `get`, `getByName`), per-actor SQLite storage (`storage.transaction`, `storage.sql`, `alarm`), WebSocket Hibernation `serializeAttachment`, and `.sqlite` export.
  - `container-docker.ts`: rootless Docker `ContainerPort` (digest-pinned `@sha256:`, only from the registries in `containerRegistries`, which is empty by default, `egress` `none`/`internet`/`allowlist`, `registryAuthSecret` isolated from container env, health-gated rollout, `SIGTERM` drain <= 30s).

## Artifact downloads

`createArtifactFetcher` downloads a manifest and its files. One error that passes by itself does not fail the operation: a file gets up to 4 tries, with pauses of about 0.5, 2 and 5 seconds.

| Tried again | Tried once |
| --- | --- |
| A connection that breaks or sends nothing for 30 seconds | A redirect, and any other 4xx |
| HTTP 408, 425, 429 and 5xx | A host that is not public, or that does not exist |
| A body that ends before its `Content-Length` | A wrong digest, a body longer than its `Content-Length`, an encoding, a size over the limit |
| A resolver that gives no answer | `Retry-After` of more than 60 seconds |

A shorter `Retry-After` is respected. The host is checked before each try. After the last try the customer reads the last reason with the name of the file. A body without a length that is cut off at the end of its connection looks like a wrong one, so it is refused.

Up to 6 files of a manifest are downloaded at the same time. Each manifest may hold one file in memory, and all manifests of the process together 8 MiB more. So `take` is called for several files at once and in any order. The result has the order of the manifest. Of several bad files the first one in the manifest is reported, as if they came one after another. A failure stops the files after it, and nothing runs on after the result.

A custom `checkHost` refuses the host with any error, except an `EdgeV2PortError` with `repeatAfterMs` and the resolver codes `EAI_AGAIN`, `ESERVFAIL` and `ETIMEOUT`. `timeoutMs` limits one manifest with all its files.

## Why an operation failed

**For the operator.** The Host writes one line of JSON to `console.error` for each attempt that failed or had no result. The line has `event: "operation_attempt_failed"`, the operation ID, resource UID, Form, action, `step` (`execute`, `reconcile`, `fence`, `recover` or `settle`), `status`, `effect`, `code` and `error`. `error` has the class, code and status of the error, its message (300 characters at most), the first frame of its stack and up to three causes. A lookup that finds no result yet writes nothing. An operation that the Host executes again writes `event: "operation_attempt_repeated"` with the same identifiers and the number of the repeat.

The line never holds the spec. Private input values and URLs in a message are replaced. The message of a `SyntaxError` is withheld, because a parser quotes its input. An error can set `logText` to name the text that a log may show instead of its message. A target must do so for an error that repeats what a backend or a customer sent.

**For the customer.** `Operation.error.message` is the `message` of the failed evidence. Without one, the Host says what the effect means and what to do next. `createEdgeV2Target` passes on only text that a port wrote for the customer:

```ts
throw new EdgeV2PortError("binding_conflict", customerText`Duplicate binding name ${name}`);
// For the operator only. The customer sees the fixed sentence.
throw new EdgeV2PortError("target_unavailable", "Worker list failed", "none", { cause: error });
```

The strings inserted in a `customerText` are left out of the log. Never insert a secret or the answer of a backend. When the log needs other words than the customer, keep the message for the operator and add the option `customer: customerText`...``.

**The effect.** A port reports `none` only for an error that it can prove happened before any change. An ordinary error from a port leaves the operation pending, and the Host looks it up again until `operationTimeoutSeconds`. A lost attempt then ends with the effect `unknown`.

**Executing again.** The Host executes an operation once. A target can offer `Target.mayRepeat` if its records can prove that every attempt has ended, that the resource was not changed, and that nothing an attempt sent can still change it. If it answers true, the Host sets the operation back to `reconciling: false` and `effect: "none"`, and the next delivery executes it with the same private inputs. This happens twice at most, and `operationTimeoutSeconds` still counts from the acceptance. The operation stays `pending`, so the Resource accepts no other change meanwhile. `createEdgeV2Target` has no `mayRepeat`.

## Failed first Create with an existing physical object

The internal `Host.resumeFailedCreate` capability is available only when a trusted operator adapter installs `authorizeFailedCreateRecovery`. It is not an HTTP Host API operation. It accepts only the four Edge v2 storage Forms `SQLiteDatabase`, `KVNamespace`, `ObjectBucket`, and `Queue`, and only when the original generation-one Create is the latest operation, failed with `partial` effect and `target_unavailable`, and the Resource has never been confirmed. Organization, UID, name, Form, client reference, normalized spec, current write and billing grants, active Offering and Allowance, runtime approval, capacity, and the absence of secrets and references are checked before a new operation is accepted. The original failed operation and its replay stay unchanged.

The new operation keeps the UID and advances the generation. Its outbox intent can invoke only `Target.recoverFailedCreate`, including after a timeout or lost response. The operator owner check runs before each dispatch and again after the private readback, immediately before settlement. Revocation during readback leaves the same operation pending for a later check. It never invokes the normal target `execute`, `reconcile`, or `fence` path. The private adapter must verify the exact physical ID, supply ownership, creation fence, capacity, complete WfP intermediary, and a durable receipt keyed by the new operation ID before reporting success. Core checks the receipt's operation, UID, generation, original operation, and Form identity; it cannot itself prove physical custody. Missing or mismatched proof leaves the operation pending. An uncertain original Create, a different failure, or a second recovery is not eligible.

This is an operator repair of a failed first Create, not another billed Create. Acceptance still rechecks current funding and approved rates, but creates no second action hold or usage charge. Physical readback and the adapter's one-time receipt must be qualified before any real repair; a local Core success alone does not confirm a Cloudflare resource.
