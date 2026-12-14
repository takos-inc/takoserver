import type { EventDelivery } from "./event-delivery.ts";
import type { Store } from "../storage/transaction.ts";
import {
  createCronTarget,
  hasCronWork,
  processCronTick,
  type CronTargetOptions,
  type CronEvent,
} from "./cron-runtime.ts";
import { createEventScheduler } from "./event-scheduler.ts";
import { checkHandlerVersions, selectHandler, type HandlerSelection } from "./ingress.ts";
import { localQueueTarget, type DeliveredBatch } from "./queue-target.ts";
import type { StaticPlane } from "./static-runtime.ts";
import {
  localWorkflowTarget,
  type WorkflowContext,
  type WorkflowSelectionRequest,
  type WorkflowTargetOptions,
} from "./workflow-target.ts";

// These callbacks remain inside the operator trust boundary. Only the Form
// ABI (event/batch/step) crosses into the application. Each execution must
// enforce its own isolation, concurrency, authority, and retirement fences.
export type EventExecution = {
  queue(selection: HandlerSelection, batch: DeliveredBatch, token: string): Promise<EventDelivery>;
  retireBatch(token: string): Promise<boolean>;
  scheduled(
    selection: HandlerSelection,
    event: CronEvent,
    signal: AbortSignal,
    runId: string,
  ): Promise<EventDelivery>;
  retireScheduled: CronTargetOptions["retire"];
  onScheduledFailure?: CronTargetOptions["onFailure"];
  openWorkflow(selection: HandlerSelection, request: WorkflowSelectionRequest): WorkflowContext;
  retireWorkflow: NonNullable<WorkflowTargetOptions["retireOwner"]>;
  workflowBudget?: WorkflowTargetOptions["budget"];
  workflowBudgetFor?: WorkflowTargetOptions["budgetFor"];
};
export type EventRuntimeOptions = {
  plane: Pick<StaticPlane, "selector" | "partition" | "now">;
  store: Store;
  organization: string;
  execution: EventExecution;
};
const unavailable = () =>
  Object.assign(new Error("Delivery unavailable"), { name: "backend_unavailable" });
export function createEventRuntime({ plane, store, organization, execution }: EventRuntimeOptions) {
  const shared = { store, organization, now: plane.now };
  const queue = localQueueTarget({
    ...shared,
    port: {
      queueName: async () => {
        throw unavailable();
      }, // Only a Host-copied immutable name is acceptable.
      async verifyConsumer(spec) {
        const result = await checkHandlerVersions(plane, organization, spec.worker.resourceUid, {
          kind: "queue",
        });
        if (result === "unavailable") throw unavailable();
        return result === "ready"
          ? "ready"
          : result === "handler-mismatch"
            ? "handler_mismatch"
            : "dependency_conflict";
      },
      canInvoke: async (uid) =>
        (await checkHandlerVersions(plane, organization, uid, { kind: "queue" }, true)) === "ready",
      async invoke(workerUid, batch, token) {
        let selection: HandlerSelection | null;
        try {
          selection = await selectHandler(plane, organization, workerUid, { kind: "queue" });
          if (!selection || !(await selection.isCurrent())) return "not_invoked";
        } catch {
          return "not_invoked";
        }
        return execution.queue(selection, batch, token);
      },
      retire: (token) => execution.retireBatch(token),
    },
  });
  const cron: CronTargetOptions = {
    ...shared,
    async select(uid) {
      const selected = await selectHandler(plane, organization, uid, { kind: "scheduled" });
      if (!selected) return null;
      return {
        isCurrent: selected.isCurrent,
        invoke: async (event, signal, runId) => {
          if (signal.aborted || !(await selected.isCurrent())) return "not_invoked";
          return execution.scheduled(selected, event, signal, runId);
        },
      };
    },
    retire: (id, worker) => execution.retireScheduled(id, worker),
    onFailure: execution.onScheduledFailure,
  };
  const workflow = localWorkflowTarget({
    ...shared,
    budget: execution.workflowBudget,
    budgetFor: execution.workflowBudgetFor,
    async select(request) {
      if (request.organization !== organization) return null;
      const selection = await selectHandler(plane, organization, request.workerUid, {
        kind: "workflow",
        className: request.className,
      });
      if (!selection) return null;
      return {
        versionUid: selection.identity.versionUid,
        isCurrent: selection.isCurrent,
        open: () => execution.openWorkflow(selection, request),
      };
    },
    retireOwner: (...args) => execution.retireWorkflow(...args),
  });
  const scheduler = createEventScheduler({
    ...shared,
    handlers: {
      async queue(uid) {
        await queue.collect(organization, uid);
      },
      async consumer(uid) {
        await queue.recover(uid);
        if ((await queue.dispatch(uid)) === "unavailable") throw unavailable();
      },
      async cron(minute) {
        await processCronTick(cron, minute);
      },
      async workflow(uid) {
        await workflow.wakeDue(organization, uid, 32);
      },
    },
  });
  return {
    targets: {
      queue: scheduler.wrap(queue.queueTarget),
      consumer: scheduler.wrap(queue.consumerTarget),
      cron: scheduler.wrap(createCronTarget(cron)),
      workflow: scheduler.wrap(workflow.target),
    },
    tick: scheduler.tick,
    wakePlan: () => scheduler.wakePlan(hasCronWork),
    queue,
    workflow,
  };
}
