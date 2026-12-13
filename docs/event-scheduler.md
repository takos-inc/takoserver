# Durable event scheduler boundary

This is an isolated local scheduler for the hidden queue, Consumer, workflow, and cron lanes. The Host supplies a durable scheduler `Store` and four trusted handlers through `createEventScheduler`. It wraps each relevant `Target` before the Host uses that target. It does not publish a Form, change a management request into an event delivery, or call a provider.

`wrap(target)` records a successful create or update for an exact `AtLeastOnceQueue/1.0.0/`, `QueueConsumer/1.0.0/`, or `DurableWorkflow/1.0.0/` UID. A successful DELETE removes the active entry and retains a generation tombstone. Older delayed receipts cannot resurrect it. The registry write happens before success is returned to the Host. If that write is uncertain, the wrapper returns `unknown`, leaving the management Operation pending for a later `reconcile`. A lost target reply is reconciled once by the original Operation ID before indexing. Reads, including refresh, pass through without scheduling work.

`tick({limit})` does at most `limit` handler attempts per call (default 64, range 1–256). It persists a UTC minute cursor for `handlers.cron(minute)`, where `minute` is an epoch millisecond value divisible by 60,000. Before invoking a wrapped `WorkerCronTrigger/1.0.0/` create or update, it stores that operation's minute. On successful registration, including a later reconciliation after a lost reply, it seeds or rewinds the cursor to that minute. Later ticks process every subsequent missed minute in order after downtime, over as many bounded calls as needed. A rewind can replay minutes already handled for other triggers, so the Cron handler must deduplicate by minute and trigger identity. Without a wrapped Cron registration, the first tick establishes the current minute as the start of service. A failed minute is retried on the next tick and never skipped.

The scheduler rereads the stored predecessor after a Cron callback returns.
If another operation rewound the clock or a concurrent tick already advanced
it, the old callback cannot overwrite that cursor. Its attempt counts toward
the limit. The next tick resumes from the durable minute. Advancing the cursor
does not prevent duplicate attempts during overlapping calls. Use a single
wake owner per organization and retain the handler's delivery deduplication.

Active Resource UIDs have a separate durable round-robin cursor. Handler failure is isolated to that UID and does not stop the next one. A crash after cursor advancement may delay a UID until the next circuit; it cannot erase the active entry. With both cron backlog and active UIDs, each tick divides work between them; one-item ticks alternate. The supplied queue, Consumer, and workflow handlers must inspect their own durable due work, enforce generation and authority, and be safe under repeated calls. Queue handlers should call retention collection and delivery; Consumer handlers should recover expired custody and dispatch; workflow handlers should wake and recover. The scheduler itself grants no Binding or execution authority.

The composed event runtime exposes a read-only `wakePlan()`. It inspects
one row at most from each of the existing active, schedule, pending and running
indexes plus the saved minute cursor. `resources` indicates whether queue,
consumer or workflow polling is needed. `cronAt` gives the next UTC minute
to process, including overdue work, or `null` if no Cron work remains.
Reading a plan never seeds or advances the clock. Use this hint only with
the actual event runtime and its Cron store. Custom scheduler handlers can
own different indexes. The wake owner must protect registration against a
concurrent decision to go idle.

An operator timer or alarm must call `tick` repeatedly. No request path starts background polling. Minutes before the first wrapped Cron registration or first tick cannot be reconstructed; existing Resources created without the wrapper require an explicit trusted backfill or successful reconciliation. A lost registry write stays pending only if the Host continues Operation reconciliation. Clock correctness, scheduler Store durability, handler idempotence, and real runtime retirement remain external qualification inputs. This source does not claim live timing, provider delivery, or production readiness.

## Confirmed non-delivery

The trusted Queue and Cron executor ports support `EventDelivery`. A
successful handler completes with no return value. An operator that can
prove the application never started returns `not_invoked`. Examples include
loss of a selected version and rejection of a local spend reservation.
Return this outcome through every operator relay. Discard the application's
own return value. A thrown error or an uncertain transport result must not
be converted into proof that the application never ran.

- A refused queue batch returns to its original due time with the same
  message IDs, bytes and attempt counts. The old token can no longer settle
  it. A prior explicit settlement contradicts the refusal. In that case
  the batch lease expires immediately and the existing retirement and
  retry logic governs remaining messages. Prior settlements stand.
- A refused Cron match remains pending with its original `cron` and
  `scheduledTime` unless its schedule was removed. The next claim has a
  new execution ID. A real handler exception still completes the match
  as a failed invocation and does not automatically replay it.

The [queue tests](../tests/queue-target.test.ts) cover zero permitted
retries and contradictory settlement. The [Cron tests](../tests/cron-runtime.test.ts)
check exact redispatch, failure diagnostics and deletion.
