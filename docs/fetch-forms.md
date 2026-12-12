# Fetch and SQLite Form catalog

`src/edge/fetch-forms.ts` exports an explicit, hidden `fetchCatalog` for a
bounded JavaScript `fetch` Worker with optional SQLite bindings. It preserves
`staticCatalog` Form semantics and the Deployment and Endpoint slot hooks,
adds the WorkerBundle and SQLite descriptors, and replaces only the Version
and Deployment validators within this opt-in catalog. Every entry remains
`listed: false` until the complete frozen 1.0.0 contracts are qualified.

The dynamic Version slice requires an exact WorkerBundle reference,
`handlers: ["fetch"]`, non-secret `vars`, and zero or more exact SQLiteDatabase
bindings. It rejects assets, secrets, and all other binding kinds. Optional
fields normalize to `{}` or `[]` according to the frozen WorkerVersion 1.0.0
specification at takoform-forms commit
`fda21a944123654a533a15865d69a72231ec7298`. The static-only Version
validator remains available through the same catalog. Deployment validation
keeps its existing sorted weight set and slot behavior while accepting a
confirmed dynamic Version only when `ready`, `resolvedBindings`, and
`bundleVerified` are all exactly `true`.

Readiness predicates check closed Resource observations and exact referenced
Form URLs through Core. Metadata cannot prove that retained bundle bytes,
module exports, SQLite bytes, or a deployed snapshot remain valid. The target
must perform those checks before reporting readiness. This catalog does not
publish FormSupport or enable production traffic.

## Routing and authority

The [target](../src/edge/fetch-runtime.ts) composes the SQLite target and
selector. It reopens the exact WorkerBundle and requires the operator's
`prepared` callback to attest to the complete normalized Version before
installation and before changing the selected deployment. Its fingerprint
includes the owner, ModuleWorker UID, Version UID, Bundle UID, manifest digest
and immutable spec. A missing preparation record prevents publication.
The operator is responsible for compiling and validating the module graph and
exports in isolation, provisioning immutable scripts and binding the authorized
storage. This library never imports application JavaScript into its Host.

`applicationIngress` draws one weighted slot per request. A static hit reads
the asset directly. A script hit passes only the selected identity, original
request and a callback to recheck the same endpoint, slot, version and
deployment generation. Dispatch must recheck the allocation, spend authority
and active route before invoking a script and before any later binding access.
The current route check does not terminate running code or open connections.

The [local test](../tests/fetch-sqlite.ts) admits only a known synthetic
module. A Miniflare service binding bridges its fixed counter action to native
SQLite. The test exercises an unsuccessful preparation, a successful rollout
and endpoint removal. It does not provision Workers for Platforms, implement
the full Worker ABI or perform a production cutover.
