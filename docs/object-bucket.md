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

## Committed body storage

This isolated capacity trial starts with a new, empty UID. Supply
`storageMeter: { maximumBytes }` when constructing the target that creates
the namespace. The execution owner persists the capacity and start instant.
Omitting the option on a later boot cannot disable recording. Selecting it
for a namespace created without a baseline cannot reconstruct past use.
The cap represents the storage available in this local trial. It does not
change the Form's per-operation size limits or advertise support.

A successful put, multipart completion or object removal publishes the new
total with the same transaction that replaces the visible head. A write
beyond available capacity cannot publish its new head. Only committed body
bytes count, including any bytes the application has put inside that body.
Metadata held separately, keys, staging chunks, superseded copies, aborted
uploads and background reclamation do not count. The first committed
namespace deletion fence ends accumulation. This local owner timestamp
does not establish the earlier Host DELETE acceptance instant for billing.

The [meter](../src/edge/bucket-meter.ts) stores a cumulative byte-millisecond
integer and the current visible size. Size changes at the same millisecond
have no intervening exposure. It indexes each completed span by its exclusive
end, so a boundary needs at most one indexed seek. Long idle intervals
produce no periodic writes. Only the aggregate, timestamps and UID survive
namespace cleanup in these tables. Do not drop this evidence while a
reservation, billing dispute or restore may depend on it.

The trusted operator can read `storagePolicy(owner, uid)` and call
`closeStorage(owner, uid, minuteStart, cuts)`. Neither method is exposed on
the customer Binding. Use a UTC minute start in Unix milliseconds. Pass up
to 64 increasing internal boundaries for this local reader. The result
covers the part of the minute from creation until the deletion fence.
A future or unknown interval, a clock regression, missing evidence or a
malformed partition cannot certify a charge. Sealing the interval rules out
backdated publication. The same measured history can be read again with
a newly established cutoff, including after retirement.

Each result contains exact `byteMilliseconds`. Its 18-digit decimal
`quantity` rounds the total up once in byte-seconds. Each part keeps at
least its integer share and at least one unit for a positive exposure.
Remaining units go to the largest fractional remainders, earlier first
on ties. If the total cannot meet all minima, the trial refuses the split.
For example, two 0.5 byte-second parts cannot both be positive and sum
to one integer unit. The operator must resolve such cases before offering
a price. `verifyBucketStorage` checks the scope, bounds and arithmetic of
a response. It cannot establish the source identity.

[Meter tests](../tests/bucket-meter.test.ts) compare the closed intervals
with directly sampled body sizes and cover precision beyond safe JavaScript
integers. The [persistence test](../tests/bucket-recovery.ts) reopens the
same UID through the two Store adapters. These checks do not establish
provider pricing, real-time clock consistency across nodes, commercial
capacity, or a retention and export policy.
