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
the asset directly. A script hit passes the selected identity, original
request, declared service capabilities and a callback to recheck the
same endpoint, slot, version and deployment generation. Dispatch must recheck the allocation, spend authority
and active route before invoking a script and before any later binding access.
The current route check does not terminate running code or open connections.

The [local test](../tests/fetch-sqlite.ts) admits only a known synthetic
module. A Miniflare service binding bridges its fixed counter action to native
SQLite. The test exercises an unsuccessful preparation, a successful rollout
and endpoint removal. It does not provision Workers for Platforms, implement
the full Worker ABI or perform a production cutover.

## Local KV opt-in

`fetchKvCatalog` adds the hidden EdgeKVNamespace 1.0.0 Form and accepts
`kvBindings`. It keeps the original SQLite-only catalog unchanged. Names
are unique across variables and both binding lists. Core checks each UID
against the exact Form and a confirmed, complete observation. Even an
unselected Version prevents deletion of any referenced namespace. The
preparation callback must cover all assigned bindings. A missing KV target
blocks preparation of a Version that needs it.

Supply `localKvTarget({store, organization})` as the `kv` target. Use a
dedicated execution store. The organization and namespace UID select the
data. The immutable publication record, operation receipts and paged cleanup
use that same store. A force update checks the existing namespace. A missing
confirmed namespace is observed as absent and the update fails. Deletion
prevents new binding operations from the first committed cleanup page until
the namespace is gone. A later deployment cannot reuse that UID.

Use the target's `binding(organization, resourceUid, authorize)` with a
trusted, transaction-local check on every read and write. The caller supplies
the active allocation and billing policy and must retain exit-grace access
to the owner's data separately from worker access. The local implementation
stores binary values in 32 KiB chunks, limits active cursors per namespace,
orders keys by their UTF-8 bytes and reclaims expired values lazily. A local
committed read can see a recent write immediately. Applications must still
tolerate eventual consistency as required by the portable contract.

The closed Worker test runs its SQLite counter and copies the last value
through a test-only KV service bridge. It checks persistence across a switch
and denies writes by a retired invocation. The SQLite-backed Durable Object
and disposable PostgreSQL tests recover a multi-chunk value, cursor and
operation receipt across process restart. These tests do not validate a
distributed KV provider, maximum-size throughput, automatic metering, a
general Worker binding ABI or production authorization. The larger
[application profiles](application-runtime.md) add an opt-in
[ObjectBucket target](object-bucket.md), service bindings and events.
