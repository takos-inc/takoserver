# WorkerCronTrigger runtime

This document describes the hidden `WorkerCronTrigger/1.0.0` execution module in this worktree. It is not a discovery or support claim. The frozen Takoform Form remains the authority for the public contract.

## Schedule rules

`src/edge/cron-schedule.ts` accepts exactly five ASCII UTC fields, a single space between fields, bounded integer ranges, lists, ranges, and steps. It rejects names, macros, seconds, leading zeroes, duplicate expanded values, and day-of-week `7`. Day-of-month and day-of-week follow the frozen Vixie OR rule when both are restricted. Matching is UTC-only and never rolls impossible dates into another month.

`nextCronMatch` searches no more than eight Gregorian years. That window covers leap-day schedules while keeping observation calculation bounded. A schedule that has no match in that window omits `nextMatchAt`.

## Durable execution boundary

`createCronTarget` stores schedule state, management-operation receipts, and each pending/running `(trigger UID, cron, scheduledTime)` delivery record in its supplied execution `Store`. It does not use the Host management Store. Schedule evaluation and durable match recording share one Store transaction, so CREATE/UPDATE/DELETE cannot race a stale schedule snapshot. A per-trigger high-water timestamp prevents a replayed completed tick from re-creating work after successful or failed terminal receipts are removed. Separate pending/running indexes avoid rescanning terminal history, and a durable cursor gives bounded dispatch batches a path through older pending work. A tick rechecks the active schedule in the same transaction that claims a pending receipt; it then selects the worker's current scheduled handler and rechecks `isCurrent()` immediately before invocation. A handler failure is terminal for that invocation; a crash left in `running` may be retried only after its lease expires and `retire(runId, workerUid)` proves the old attempt was stopped or fenced.

CREATE and UPDATE replace the schedule in one Store transaction. Already-recorded due events keep the old cron string. DELETE marks the schedule as deleting, stops new match records, cancels recorded pending events, aborts locally active handler signals, and waits for the trusted retirement adapter before removing the schedule and succeeding. If retirement is uncertain, the operation remains reconcilable and returns `unknown`.

The runtime is intentionally bounded: Host admission reserves capacity for at most 4,096 trigger resources; tick evaluation verifies the complete bounded registration set before recording any matches; at most 128 selector attempts/calls are made by a default tick; and one drain handles at most 256 pending or running receipts before it requires reconciliation. Pending/running records remain durable. Terminal success/failure records are removed after the per-trigger high-water mark commits, which prevents duplicate delivery when old tick requests are replayed. DELETE compacts cancelled match history into one retirement tombstone after the drain is confirmed. The caller must invoke ticks at each UTC minute boundary during normal service; this module does not provide a timer or persistent queue consumer.

## Integration hooks

The Form carries management-store `admit` and `finish` hooks that reserve `(worker UID, cron)` through pending CREATE/UPDATE, retain both old and candidate slots during UPDATE, release a proven effect-none candidate, hold partial or unknown state, and release slots only after successful DELETE. The Form is still not connected to the Host catalog, public discovery, or paid deployment selection in this change. Parent integration must attach the Form and target internally, provide the trusted selector adapter and invocation bridge, and enforce the frozen preflight constraints against ModuleWorker and WorkerDeployment. The target's execution-store duplicate check remains a defensive invariant; the Host admission hook owns cross-resource serialization.
