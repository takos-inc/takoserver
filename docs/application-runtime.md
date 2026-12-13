# Application execution and qualification

The candidate profiles are explicit. [The catalog](../src/edge/fetch-forms.ts)
keeps every entry hidden. A fixture that enables a subset for a test does
not establish FormSupport.

| Profile | Candidate capabilities |
| --- | --- |
| `staticCatalog` | ModuleWorker, StaticAssetBundle, WorkerVersion, WorkerDeployment, WorkerEndpoint |
| `fetchCatalog`, `fetchKvCatalog` | WorkerBundle, three SQLite Forms, then EdgeKVNamespace |
| `fetchStorageCatalog`, `fetchDomainCatalog` | [ObjectBucket](object-bucket.md), then [WorkerCustomDomain](custom-domain.md) |
| `applicationCatalog` | 17 Forms including [Queue and Consumer](queue.md), [Cron](cron.md), [Actor](actor.md) and [Workflow](workflow.md) |
| `edgeCatalog` | The same set plus [Container](container.md) pending native runtime qualification |

## Admission and execution

One organization transaction checks the references and reserves the
deployment, endpoint, consumer, schedule and named class slots. Pending and
unresolved attachments constrain all weighted Versions. A failed initial
attachment can release a slot when the Host proves it never took effect.
Service bindings require HTTP capability of any selected deployment, and
survive a period with no active deployment. A namespace or workflow can
precede its first deployment. Its class constrains every later distribution.

[Version validation](../src/edge/version-spec.ts) shares one name space
across variables and all eight typed binding arrays. The target requires a
trusted compiler to resolve the immutable graph, handlers, callable named
class prototypes, and the authorized binding closure. The
[private receipt](../src/edge/version-exports.ts) pins both implementation
and closure digests to the normalized Version fingerprint. It is checked
again for publication and refresh. Only the legacy fetch profile accepts a
boolean preparation result. This code does not evaluate user JavaScript in
the Host. WorkerVersion private inputs are disabled by default.

## Private Version inputs

`createApplicationCatalog({ sensitive: true })` enables the frozen
`requiredSensitiveVars` validation in an unlisted catalog. The input names
must match exactly. Each value is a non-empty Unicode string without NUL
and has at most 16,384 code points. All values together fit in 65,536 UTF-8 bytes.
A keyed comparison on the Host record keeps the original values immutable
even after temporary delivery data expires. An explicit empty map declares
no private variables.

Configure the target with a [Version lifecycle](../src/edge/version-lifecycle.ts)
and a [vault](../src/edge/version-inputs.ts) with dedicated execution storage
and keys. Before preparing a script the selector records the prospective
Version identity. The vault seals a copy bound to the organization, UID and
Version fingerprint. Public observations, preparation metadata and selector
state contain no private values. Readback checks the snapshot and the
existing compiler receipt without provisioning. Opening a snapshot requires
current execution authority before and after decryption. Only the trusted
runtime may project the declared values into that invocation.

Deletion records a retirement intent before asking the operator to fence
preparation, code and I/O. A lost acknowledgement keeps references and the
snapshot pending. A confirmed retirement erases the snapshot and leaves a
tombstone to fence late delivery. This protocol needs an operator that can
prove retirement and protect the vault. The [local tests](../tests/version-inputs.test.ts)
exercise the protocol with a fixture operator.

[Ingress](../src/edge/ingress.ts) makes one weighted draw in a dedicated
selector, checks the lease, and pins the generation through dispatch.
Mixed static and dynamic Versions use the same lookup and 404 rules for
standard URLs, custom domains and internal services. A service call uses
only its sealed destination UID. It cannot use DNS or the caller's URL to
choose another Worker. The private dispatcher receives the caller's service
capabilities, the request, a freshness callback, the immutable executable
identity and a selection bound to the deployment generation. The selector
distinguishes a service invocation from public HTTP without reading request
headers. Keep the selection and execution receipts inside the operator.

A direct handler may return its HTTP `Response`. An adapter that can reject a
request before invocation must return a `FetchOutcome` with `origin: "operator"`
for its own replies and `origin: "worker"` for the handler's replies. Preserve
the result through middleware. Only a handler's 404 can fall back to an asset
or the SPA shell. No status, header or response body identifies the origin.
Each service call resolves this independently before returning HTTP to its caller.

Both ingresses accept an optional asset dispatcher. It wraps a matched
asset before opening storage. A Worker-first 404 that falls back to an
asset already passed through executable dispatch and counts as one request.
A service call creates a separate selection for the callee. A metered
operator must cover both dispatch paths, check freshness again after
reservation, and account for scheduled and queue deliveries as well.
The operator must enforce allocation and retirement throughout execution.

[The event adapter](../src/edge/event-runtime.ts) supplies the same
selection rules to queue consumers, scheduled events and workflow replay.
Run its [scheduler](event-scheduler.md) from a trusted periodic wake-up.
The caller must supply execution and retirement ports and keep separate
stores for the Host and the data plane. A retained event or workflow
instance is never a management outbox entry. Explicit stops prevent new
selections. Execution isolation, termination of running contexts, cold-wake
sockets, complete Worker environment projection and all native metering
remain separate qualification requirements.

## Reproduction

Run `bun test tests/application-ingress.test.ts tests/event-runtime.test.ts`.
The tests cover lease expiry and revocation, mixed assets, recursive service
calls, a 1-in-10,000 incompatible Version, generation changes, class
reservation and partial failures. The event journey restarts the scheduler,
replays a finished step, wakes the next step on a new Version, and checks
that suspended dispatch leaves a queued message unattempted. The compiler,
handlers and physical retirement proofs in these tests are synthetic.
See [the fetch and storage tests](fetch-forms.md) for actual local workerd
and native SQLite integration.

## Invocation environment

[prepareWorkerEnvironment](../src/edge/worker-environment.ts) validates the
normalized Version fingerprint before creating its factory. For each
invocation pass the selected identity, a current route and spend check,
the execution abort signal, and the trusted resolvers for the declared
binding families. The resulting environment has a null prototype. Own keys
are the declared variables, the Version's private variables and exactly
the declared bindings. JSON values are copied per invocation. Actor helper
methods remain synchronous. Actor stubs and Workflow instance handles
expose only their data-plane operations. Queue consumers cannot be
acknowledged by a producer.

A missing binding, a changed identity, an unavailable snapshot or revoked
invocation prevents opening the environment. Async operations recheck the
grant on every use. An owner must still check its fence at the point of
effect, settle uploads already in progress, and end outstanding streams
and execution. The projected object is a trusted in-process adapter for
the isolation boundary. Never import application modules into the Host.
