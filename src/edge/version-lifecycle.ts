import { canonical } from "../core/json.ts";
import type { Job } from "../core/model.ts";
import { get, put, type Transaction } from "../storage/transaction.ts";
import type { FetchIdentity, FetchPlan } from "./fetch-plan.ts";
import type { Preparation } from "./version-exports.ts";
import type { VersionInputVault } from "./version-inputs.ts";
import { ACTIVE, type Active, existing } from "./selector-state.ts";
import { WORKER_VERSION_FORM } from "./static-forms.ts";

export interface VersionLifecycle {
  inputs?: VersionInputVault;
  // Read-back never creates a script or allocates new capacity.
  inspect(plan: FetchPlan): Promise<Preparation>;
  // Must fence concurrent preparation and prove all I/O and contexts are gone.
  // A false or lost reply retains the intent and every reference.
  retire(plan: FetchPlan): Promise<boolean>;
}

const scope = "worker-version-execution-copy";
type Intent =
  | { phase: "prepared-or-pending"; plan: FetchPlan }
  | { phase: "retiring"; operation: string; plan: FetchPlan | null }
  | { phase: "retired"; organization: string };

// Intent and selector share one transaction boundary. The operator can allocate
// a script only after we durably know which immutable identity needs cleanup.
export function* stageVersion(plan: FetchPlan): Transaction<boolean> {
  const state = yield* get<Intent>(scope, plan.versionUid);
  if (state)
    return state.phase === "prepared-or-pending" && canonical(state.plan) === canonical(plan);
  yield* put(scope, plan.versionUid, { phase: "prepared-or-pending", plan } satisfies Intent);
  return true;
}

export function* inspectVersion(plan: FetchPlan): Transaction<boolean> {
  const state = yield* get<Intent>(scope, plan.versionUid);
  return state?.phase === "prepared-or-pending" && canonical(state.plan) === canonical(plan);
}

// Only the selector that committed the exact Version DELETE can attest
// that this script is no longer eligible for selection. This says nothing
// about existing context or stream termination.
export function* versionSelectionStopped(identity: FetchIdentity): Transaction<boolean> {
  const state = yield* get<Intent>(scope, identity.versionUid);
  if (state?.phase !== "retiring" || !state.plan) return false;
  const plan = state.plan;
  if (
    plan.organization !== identity.organization ||
    plan.workerUid !== identity.workerUid ||
    plan.versionUid !== identity.versionUid ||
    plan.fingerprint !== identity.fingerprint ||
    plan.bundleUid !== identity.bundleUid ||
    plan.manifestSha256 !== identity.manifestSha256
  )
    return false;
  return !(yield* selected(plan));
}

function* selected(plan: FetchPlan): Transaction<boolean> {
  const active = yield* get<Active>(ACTIVE, plan.workerUid);
  return (
    !!active &&
    (active.organization !== plan.organization ||
      active.versions.some((version) => version.resourceUid === plan.versionUid))
  );
}

export function* beginRetirement(
  job: Job,
  resumeOnly: boolean,
): Transaction<{ plan: FetchPlan | null } | "selected" | null> {
  const uid = job.resourceUid;
  const state = yield* get<Intent>(scope, uid);
  if (state?.phase === "retired") return null;
  // A publication can win while the deletion request is in transit. Do
  // not call the execution owner or disturb its inputs while still routed.
  if (state?.plan && (yield* selected(state.plan))) {
    if (state.phase === "retiring") throw new Error("Retiring Version still selected");
    return "selected";
  }
  if (state?.phase === "retiring")
    return state.operation === canonical(job) ? { plan: state.plan } : null;
  if (resumeOnly) return null;
  const installed = yield* existing(uid, WORKER_VERSION_FORM, job.organization);
  const plan = state?.plan ?? null;
  if (installed?.executable && (!plan || plan.fingerprint !== installed.executable.fingerprint))
    throw new Error("Missing Version preparation evidence");
  if (
    plan &&
    (plan.organization !== job.organization ||
      plan.versionUid !== uid ||
      canonical(plan.spec) !== canonical(job.spec))
  )
    throw new Error("Version retirement identity mismatch");
  yield* put(scope, uid, { phase: "retiring", operation: canonical(job), plan } satisfies Intent);
  return { plan };
}

export function* finishRetirement(job: Job): Transaction<void> {
  const state = yield* get<Intent>(scope, job.resourceUid);
  if (state?.phase !== "retiring" || state.operation !== canonical(job))
    throw new Error("Missing Version retirement intent");
  yield* put(scope, job.resourceUid, {
    phase: "retired",
    organization: job.organization,
  } satisfies Intent);
}
