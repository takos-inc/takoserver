import type { Target } from "../core/model.ts";
import { sqliteForms } from "../sqlite/forms.ts";
import type { FetchPlan } from "./fetch-plan.ts";
import { createSelectorTarget, type StaticTargetOptions } from "./static-runtime.ts";

export type { FetchIdentity, FetchPlan } from "./fetch-plan.ts";
export type FetchTargetOptions = StaticTargetOptions & {
  sqlite: Target;
  // Read the operator's preparation receipt for this exact immutable plan.
  // It must cover module graph, exports, placement, and all resolved bindings.
  prepared: (plan: FetchPlan) => Promise<boolean>;
};

export function createFetchTarget(options: FetchTargetOptions): Target {
  const selector = createSelectorTarget(options, options.prepared);
  const { sqlite, organization } = options;
  const route = (org: string, form: string) => {
    if (org !== organization) throw new Error("Invalid target organization");
    return sqliteForms.some((f) => f.form === form) ? sqlite : selector;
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
  };
}
