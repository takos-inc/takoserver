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
the Host. WorkerVersion's optional private input capability remains disabled.

[Ingress](../src/edge/ingress.ts) makes one weighted draw in a dedicated
selector, checks the lease, and pins the generation through dispatch.
Mixed static and dynamic Versions use the same lookup and 404 rules for
standard URLs, custom domains and internal services. A service call uses
only its sealed destination UID. It cannot use DNS or the caller's URL to
choose another Worker. The private dispatcher receives only this caller's
service capabilities, an identity, the request and a freshness callback.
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
