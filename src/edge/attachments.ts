import { identifier, object, type Document } from "../core/json.ts";
import type { Form, Resource } from "../core/model.ts";
import { busy, dependencyConflict, invalidSpec } from "../core/problem.ts";
import { resource } from "../core/records.ts";
import { get, put, remove, scan, type Transaction } from "../storage/transaction.ts";
import { WORKER_DEPLOYMENT_FORM, WORKER_VERSION_FORM } from "./static-forms.ts";

export type IngressKind = "http" | "queue" | "scheduled" | "service";
export type ClassKind = "actor" | "workflow";
export type Requirement = { kind: IngressKind } | { kind: ClassKind; className: string };
type Attached = { requirement: Requirement; uncertain: boolean };
const REQUIRED = "edge-attachment-requirements";
const CLASS_NAMES = "edge-attached-classes";
function classKey(worker: string, need: Extract<Requirement, { className: string }>) {
  return worker + ":" + need.kind + ":" + need.className;
}
function* release(worker: string, uid: string, requirement: Requirement): Transaction<void> {
  if ("className" in requirement) {
    const key = classKey(worker, requirement);
    if ((yield* get<string>(CLASS_NAMES, key)) === uid) yield* remove(CLASS_NAMES, key);
  }
  yield* remove(REQUIRED, worker + ":" + uid);
}
export const DEPLOYMENT_SLOT = "edge-deployment";

// Proof is read in the same organization transaction as the declaration.
// Only an operator's verified immutable Version receipt may supply class ABI.
export type ProveClass = (
  version: Resource,
  kind: ClassKind,
  className: string,
) => Transaction<boolean>;

function workerUid(spec: Document) {
  if (!object(spec.worker) || !identifier(spec.worker.resourceUid)) invalidSpec();
  return spec.worker.resourceUid;
}

function* requireVersion(
  version: Resource,
  need: Requirement,
  proveClass?: ProveClass,
): Transaction<void> {
  if (
    version.form !== WORKER_VERSION_FORM ||
    !version.confirmed ||
    version.phase === "deleting" ||
    version.observed.ready !== true ||
    version.observed.resolvedBindings !== true
  )
    dependencyConflict();
  const spec = version.confirmed.spec;
  if ((need.kind === "http" || need.kind === "service") && object(spec.assets)) return;
  if (!object(spec.bundle) || version.observed.bundleVerified !== true) dependencyConflict();
  if ("className" in need) {
    if (!proveClass || !(yield* proveClass(version, need.kind, need.className)))
      dependencyConflict();
    return;
  }
  const handler = need.kind === "http" || need.kind === "service" ? "fetch" : need.kind;
  if (!Array.isArray(spec.handlers) || !spec.handlers.includes(handler)) dependencyConflict();
}

function* versions(spec: Document): Transaction<Resource[]> {
  const worker = workerUid(spec);
  if (!Array.isArray(spec.versions) || !spec.versions.length) dependencyConflict();
  const selected: Resource[] = [];
  for (const item of spec.versions) {
    if (!object(item) || !object(item.workerVersion) || !identifier(item.workerVersion.resourceUid))
      dependencyConflict();
    const version = (yield* resource(item.workerVersion.resourceUid)).resource;
    if (!version.confirmed || workerUid(version.confirmed.spec) !== worker) dependencyConflict();
    selected.push(version);
  }
  return selected;
}

export function* requireCurrent(
  worker: string,
  need: Requirement,
  proveClass?: ProveClass,
): Transaction<void> {
  const uid = yield* get<string>(DEPLOYMENT_SLOT, worker);
  if (!uid) {
    if ("className" in need || need.kind === "service") return;
    dependencyConflict();
  }
  const active = (yield* resource(uid)).resource;
  if (active.phase === "pending" || active.phase === "deleting") {
    if (active.phase === "pending" && "className" in need) {
      const specs = active.confirmed ? [active.confirmed.spec, active.spec] : [active.spec];
      for (const spec of specs)
        for (const version of yield* versions(spec))
          yield* requireVersion(version, need, proveClass);
    }
    busy(active.lastOperation);
  }
  if (
    !active.confirmed ||
    active.observed.active !== true ||
    active.observed.ready !== true ||
    workerUid(active.confirmed.spec) !== worker
  )
    dependencyConflict();
  for (const version of yield* versions(active.confirmed.spec))
    yield* requireVersion(version, need, proveClass);
}

// Runs for both pending and confirmed attachments. A failed update cannot
// remove an earlier requirement whose external state is still unresolved.
export function withWorkerRequirement(
  form: Form,
  kind: IngressKind | ClassKind,
  proveClass?: ProveClass,
): Form {
  return {
    ...form,
    *admit(r, action) {
      if (form.admit) yield* form.admit(r, action);
      if (action === "delete") return;
      const worker = workerUid(r.spec);
      const requirement: Requirement =
        kind === "actor" || kind === "workflow"
          ? { kind, className: r.spec.className as string }
          : { kind };
      if ("className" in requirement) {
        const unique = classKey(worker, requirement);
        const occupant = yield* get<string>(CLASS_NAMES, unique);
        if (occupant && occupant !== r.uid) dependencyConflict();
        yield* put(CLASS_NAMES, unique, r.uid);
      }
      yield* requireCurrent(worker, requirement, proveClass);
      const key = worker + ":" + r.uid;
      const prior = yield* get<Attached>(REQUIRED, key);
      yield* put(REQUIRED, key, {
        requirement,
        uncertain: prior?.uncertain ?? false,
      } satisfies Attached);
    },
    *finish(r, op, delivery) {
      if (form.finish) yield* form.finish(r, op, delivery);
      const worker = workerUid(r.spec);
      const key = worker + ":" + r.uid;
      const prior = yield* get<Attached>(REQUIRED, key);
      if (!prior) return;
      if (op.action === "delete" && op.status === "succeeded") {
        yield* release(worker, r.uid, prior.requirement);
        return;
      }
      if (op.status !== "failed" || r.confirmed || op.action === "delete") return;
      if (op.effect === "none" && !prior.uncertain)
        yield* release(worker, r.uid, prior.requirement);
      else yield* put(REQUIRED, key, { ...prior, uncertain: true });
    },
  };
}

export function* protectDeployment(
  r: Resource,
  deleting: boolean,
  proveClass?: ProveClass,
): Transaction<void> {
  const worker = workerUid(r.spec);
  const selected = deleting ? [] : yield* versions(r.spec);
  let after: string | null = null;
  const checked = new Set<string>();
  for (;;) {
    const page: { key: string; value: Attached }[] = yield* scan<Attached>(
      REQUIRED,
      worker + ":",
      after,
      64,
    );
    for (const {
      value: { requirement: need },
    } of page) {
      if (deleting) {
        if (!("className" in need) && need.kind !== "service") dependencyConflict();
        continue;
      }
      const id = "className" in need ? need.kind + ":" + need.className : need.kind;
      if (checked.has(id)) continue;
      checked.add(id);
      for (const version of selected) yield* requireVersion(version, need, proveClass);
    }
    if (page.length < 64) return;
    after = page.at(-1)!.key;
  }
}

export function withDeploymentRequirements(form: Form, proveClass?: ProveClass): Form {
  if (form.form !== WORKER_DEPLOYMENT_FORM) throw new TypeError("Expected WorkerDeployment");
  return {
    ...form,
    *admit(r, action) {
      if (form.admit) yield* form.admit(r, action);
      if (action !== "delete" || (yield* get(DEPLOYMENT_SLOT, workerUid(r.spec))) === r.uid)
        yield* protectDeployment(r, action === "delete", proveClass);
    },
  };
}

// A service points to a stable ModuleWorker UID. It constrains every future
// distribution, but unlike an endpoint it does not own the deployment.
function destinations(spec: Document) {
  const uids = new Set<string>();
  if (Array.isArray(spec.serviceBindings))
    for (const item of spec.serviceBindings) {
      if (!object(item) || !object(item.resource) || !identifier(item.resource.resourceUid))
        invalidSpec();
      uids.add(item.resource.resourceUid);
    }
  return uids;
}
export function withServiceRequirements(form: Form): Form {
  if (form.form !== WORKER_VERSION_FORM) throw new TypeError("Expected WorkerVersion");
  return {
    ...form,
    *admit(r, action) {
      if (form.admit) yield* form.admit(r, action);
      if (action === "delete") return;
      for (const uid of destinations(r.spec)) {
        const requirement = { kind: "service" } as const;
        yield* requireCurrent(uid, requirement);
        const key = uid + ":" + r.uid;
        const prior = yield* get<Attached>(REQUIRED, key);
        yield* put(REQUIRED, key, {
          requirement,
          uncertain: prior?.uncertain ?? false,
        } satisfies Attached);
      }
    },
    *finish(r, op, delivery) {
      if (form.finish) yield* form.finish(r, op, delivery);
      if (
        !(op.action === "delete" && op.status === "succeeded") &&
        !(op.action !== "delete" && op.status === "failed" && !r.confirmed)
      )
        return;
      for (const uid of destinations(r.spec)) {
        const key = uid + ":" + r.uid;
        const prior = yield* get<Attached>(REQUIRED, key);
        if (!prior) continue;
        if (op.action === "delete" || (op.effect === "none" && !prior.uncertain))
          yield* remove(REQUIRED, key);
        else yield* put(REQUIRED, key, { ...prior, uncertain: true });
      }
    },
  };
}
