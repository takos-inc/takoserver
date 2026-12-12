import type { Action, Operation, Resource } from "../core/model.ts";
import { dependencyConflict, invalidSpec } from "../core/problem.ts";
import { object, identifier } from "../core/json.ts";
import { resource } from "../core/records.ts";
import { get, put, remove, type Transaction } from "../storage/transaction.ts";
import { staticForms, WORKER_ENDPOINT_FORM, WORKER_DEPLOYMENT_FORM } from "./static-forms.ts";

import { proveVersionClass } from "./version-exports.ts";
import {
  DEPLOYMENT_SLOT as deployment,
  withWorkerRequirement,
  withDeploymentRequirements,
} from "./attachments.ts";
const endpoint = "edge-endpoint";
function slot(r: Resource) {
  const ref = r.spec.worker;
  if (!object(ref) || !identifier(ref.resourceUid)) invalidSpec();
  return {
    bucket: r.form === WORKER_ENDPOINT_FORM ? endpoint : deployment,
    worker: ref.resourceUid,
  };
}
function* admit(r: Resource, action: Action): Transaction<void> {
  const { bucket, worker } = slot(r);
  const owner = yield* get<string>(bucket, worker);
  if (action === "delete") {
    // A failed, never-published candidate must not block another deployment's owner.
    if (owner === r.uid && bucket === deployment && (yield* get(endpoint, worker)))
      dependencyConflict();
    return;
  }
  if (owner && owner !== r.uid) dependencyConflict();
  if (bucket === endpoint) {
    const uid = yield* get<string>(deployment, worker);
    if (!uid) dependencyConflict();
    const active = (yield* resource(uid)).resource;
    if (
      !active.confirmed ||
      active.phase === "deleting" ||
      active.observed.active !== true ||
      active.observed.ready !== true
    )
      dependencyConflict();
  }
  yield* put(bucket, worker, r.uid);
}
function* finish(r: Resource, op: Operation): Transaction<void> {
  const removed = op.action === "delete" && op.status === "succeeded";
  const { bucket, worker } = slot(r);
  if (
    bucket === deployment &&
    op.status === "succeeded" &&
    (yield* get(bucket, worker)) === r.uid
  ) {
    const state = yield* resource(worker);
    const current = state.resource;
    if (!current.observedAt || op.updatedAt >= current.observedAt) {
      current.observed = { activeDeploymentUid: removed ? null : r.uid, ready: !removed };
      current.observedAt = op.updatedAt;
      yield* put("resource", worker, state);
    }
  }
  const neverPublished =
    !r.confirmed &&
    op.status === "failed" &&
    op.effect === "none" &&
    !(yield* resource(r.uid)).unresolved.length;
  if (!removed && !neverPublished) return;
  if ((yield* get(bucket, worker)) === r.uid) yield* remove(bucket, worker);
}

// This private catalog remains absent from discovery until every execution ABI is available.
export const staticCatalog = staticForms.map((f) =>
  f.form === WORKER_ENDPOINT_FORM
    ? withWorkerRequirement({ ...f, admit, finish }, "http")
    : f.form === WORKER_DEPLOYMENT_FORM
      ? withDeploymentRequirements({ ...f, admit, finish }, proveVersionClass)
      : f,
);
