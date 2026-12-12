# ObjectBucket execution

The hidden ObjectBucket 1.0.0 candidate uses a dedicated execution store per
owner. The Host keeps Form state and references. The execution store owns
namespace creation, publication, multipart transfers, read leases, operation
receipts and cleanup. Only a trusted runtime can construct a binding with
`localBucketTarget({store, organization, remote})`. Supply the private R2
adapter for remote chunks, or omit it for transaction-local chunk storage.
Keep that placement stable while the namespace exists.

The binding accepts the nine operations in the pinned Form. A caller gets
the capability for one immutable UID. It receives no storage adapter,
scheduling methods or credentials. An authorization callback runs under the
execution lock on each operation. An execution also supplies an abort signal.
Closing the namespace prevents new operations before a bounded cleanup pass
can remove data.

## Visibility and failure

- The input adapter validates keys and closed options and stages at most
  512 KiB per chunk. It caps a key at 979 UTF-8 bytes, a single put at
  300 MiB and a completed multipart object at 5 GiB. Input streams must
  reach normal EOF with the declared byte count.
- Immutable chunks stay private until the final transaction rechecks
  ownership, any write condition and the exact upload. It replaces the
  visible object pointer as one change. Reads use the selected object and
  an inclusive start offset with a length. An overwrite cannot splice a new
  generation into a response. Readers must close or cancel response streams.
- An R2 transfer gets an intent before the first PUT. If the reply is lost,
  reclamation requires a positive read of the expected bytes and digest.
  An absent object or timeout alone cannot prove a pending native transfer
  will never land. An unresolved transfer blocks successful cleanup.
- The operator drives `collect(organization, uid)` on live buckets and
  reconciliation of pending DELETE operations. Cleanup uses bounded pages
  and may need many calls. Issuing another application write is never a
  cleanup operation.

The [input tests](../tests/bucket-input.test.ts) and
[namespace tests](../tests/bucket-target.test.ts) cover streaming,
conditions, multipart ordering, stale grants and recovery. Both durable
adapter suites call [the restart scenario](../tests/bucket-recovery.ts).
The local Worker exercises an R2 binding. These fixtures cannot qualify
remote capacity, provider billing accuracy or a production collection schedule.
