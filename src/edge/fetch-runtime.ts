import type { Target } from "../core/model.ts";
import { WORKER_CUSTOM_DOMAIN_FORM } from "./custom-domain.ts";
import { EDGE_KV_NAMESPACE_FORM, OBJECT_BUCKET_FORM } from "./storage-forms.ts";
import { sqliteForms } from "../sqlite/forms.ts";
import { CONTAINER_FORM } from "./container-form.ts";
import { ACTOR_NAMESPACE_FORM } from "./actor-form.ts";
import { DURABLE_WORKFLOW_FORM } from "./workflow-forms.ts";
import { AT_LEAST_ONCE_QUEUE_FORM, QUEUE_CONSUMER_FORM } from "./queue-forms.ts";
import { WORKER_CRON_TRIGGER_FORM } from "./cron-runtime.ts";
import type { Preparation } from "./version-exports.ts";
import type { VersionLifecycle } from "./version-lifecycle.ts";
import type { FetchPlan } from "./fetch-plan.ts";
import {
  createSelectorTarget,
  type StaticTarget,
  type StaticTargetOptions,
} from "./static-runtime.ts";

export type { FetchIdentity, FetchPlan } from "./fetch-plan.ts";
export type FetchTargetOptions = StaticTargetOptions & {
  sqlite: Target;
  kv?: Target;
  bucket?: Target;
  customDomain?: Target;
  queue?: Target;
  consumer?: Target;
  cron?: Target;
  actor?: Target;
  workflow?: Target;
  container?: Target;
  lifecycle?: VersionLifecycle;
  // Read the operator's preparation receipt for this exact immutable plan.
  // It must cover module graph, exports, placement, and all resolved bindings.
  prepared: (plan: FetchPlan) => Promise<Preparation>;
};

export function createFetchTarget(options: FetchTargetOptions): StaticTarget {
  const selector = createSelectorTarget(
    options,
    async (plan) => {
      for (const [field, target] of [
        ["kvBindings", options.kv],
        ["bucketBindings", options.bucket],
        ["queueProducerBindings", options.queue],
        ["actorBindings", options.actor],
        ["workflowBindings", options.workflow],
        ["containerBindings", options.container],
      ] as const)
        if (!target && Array.isArray(plan.spec[field]) && plan.spec[field].length) return false;
      return options.prepared(plan);
    },
    options.lifecycle,
  );
  const { sqlite, organization } = options;
  const destinations = new Map<string, Target | undefined>([
    [WORKER_CUSTOM_DOMAIN_FORM, options.customDomain],
    [OBJECT_BUCKET_FORM, options.bucket],
    [EDGE_KV_NAMESPACE_FORM, options.kv],
    [AT_LEAST_ONCE_QUEUE_FORM, options.queue],
    [QUEUE_CONSUMER_FORM, options.consumer],
    [WORKER_CRON_TRIGGER_FORM, options.cron],
    [ACTOR_NAMESPACE_FORM, options.actor],
    [DURABLE_WORKFLOW_FORM, options.workflow],
    [CONTAINER_FORM, options.container],
  ]);
  for (const form of sqliteForms) destinations.set(form.form, sqlite);
  const route = (org: string, form: string) => {
    if (org !== organization) throw new Error("Invalid target organization");
    if (!destinations.has(form)) return selector;
    const destination = destinations.get(form);
    if (!destination) throw new Error("Execution target unavailable");
    return destination;
  };
  return {
    async execute(job, inputs) {
      return route(job.organization, job.form).execute(job, inputs);
    },
    async reconcile(job) {
      return route(job.organization, job.form).reconcile(job);
    },
    async fence(job) {
      const target = route(job.organization, job.form);
      return target.fence ? target.fence(job) : target.reconcile(job);
    },
    async observe(org, resource) {
      return route(org, resource.form).observe(org, resource);
    },
    reconcileRetirements(now, deploymentUid) {
      return selector.reconcileRetirements(now, deploymentUid);
    },
    nextRetirementDueAt(deploymentUid) {
      return selector.nextRetirementDueAt(deploymentUid);
    },
  };
}
