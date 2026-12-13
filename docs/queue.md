# Hidden queue execution lane

This lane implements the frozen `AtLeastOnceQueue/1.0.0/` and `QueueConsumer/1.0.0/` contracts for a local synthetic Host. Both Forms remain unlisted until the owning Host's worker runtime, scheduler, and deployment checks are wired and qualified.

## Ownership and authority

`localQueueTarget` receives a **dedicated execution `Store`**. Queue messages, due and age indexes, batch leases, consumer configuration, and operation receipts live there. The Host management store contains only Resource records, reference edges, and the queue-specific consumer occupancy and DLQ graph index. Its management outbox is separate and cannot be used to transport application message bodies.

The Host supplies a trusted `QueueRuntimePort`. `verifyConsumer` checks the current active Deployment and every weighted Version's `queue` export. `invoke` selects one Version at the start of each batch and keeps it fixed. `retire(token)` may resolve `true` only after the old execution and every Binding and settlement capability issued under the token are physically stopped or synchronously fenced. A process restart alone is not a retirement proof. The runtime must enforce this token for external effects, not only for queue settlement. `queueName` resolves the immutable Resource name by UID. No cloud provider object or credential is exposed to either Form.

`producer(owner, queueUid, authorize, signal?)` creates only `send` and `sendBatch`. `authorize("write")` is evaluated inside each execution transaction. The caller must derive it from the current invocation's identity, permission, and retirement token; a Resource reference alone grants no access. `exportPage` requires the same kind of injected read authority and is an operator data access primitive, not an advertised extension. It returns a bounded page with opaque message IDs and copied bytes.

## Delivery and recovery

Each send commits a message row and due/age indexes atomically. A lost reply can leave a committed message; the Binding rejects `backend_unavailable`, and application retry may duplicate it. Batch send validates all bodies and limits before a single transaction. Message IDs are stable through source retries. A DLQ transfer atomically inserts a new message in the destination and removes the source in the same execution Store transaction. A transfer failure leaves the source in custody for recovery. The destination applies its current default delay.

`dispatch(consumerUid)` claims at most `maxBatchSize` due messages and respects `maxBatchTimeoutSeconds` and `maxConcurrency`. It persists a batch lease and a snapshot of the Consumer generation and policy before calling `invoke`. Explicit settlements are durable; handler success ACKs the remainder, and handler failure retries the remainder. Repeated single-message settlement rejects `already_settled`; the all-message methods settle only the remainder. Retry at the configured limit transfers to the DLQ or discards. The source message remains if DLQ transfer cannot commit.

After a lost completion or process restart, `recover(consumerUid)` considers expired leases only. It calls `retire(token)` and retries unsettled messages only after the port certifies fencing. `collect(owner, queueUid)` expires a bounded page under the current retention setting, including for queues without a Consumer; leased custody waits for retirement. A Consumer DELETE first commits a claim fence, then waits for all active batches to finish or recover; it does not delete queue messages. Queue DELETE uses bounded pages and resumes from a durable deletion state. `GET` and `?refresh=true` never claim or deliver messages.

## Scheduler and qualification boundary

The [event runtime](../src/edge/event-runtime.ts) registers queues and consumers in the durable scheduler. A tick calls `collect` even without a Consumer and runs `recover` before `dispatch` for a consumer. The caller must keep ticking when delayed messages become visible, leases expire or a process restarts. The local execution path uses the current weighted Deployment and checks the selected handler before invocation. A `waiting`, `busy`, or `unavailable` result is not a delivery receipt. This source lane has focused synthetic tests only; it does not establish a durable production scheduler, a real worker execution fence, provider capacity, live delivery latency, or public Form support.

## Repair and deletion

A rejected initial create with a definite no-effect result records
`uncreated` for that UID. Only a later generation can repair it. A missing
previously installed queue or consumer cannot be silently recreated by PUT.
Successful deletion leaves a generation tombstone. Delayed create and
repair work cannot reopen it, and repeated delivery of the same operation
uses its stored receipt.
