import { canonical, identifier, object, type Document } from "../core/json.ts";
import type { Action, Form, Job, Operation, Resource } from "../core/model.ts";
import { dependencyConflict } from "../core/problem.ts";
import { get, put, remove, scan, type Store, type Transaction } from "../storage/transaction.ts";
import { ACTIVE, INSTALLED, type Active, type Installed } from "./selector-state.ts";
import { WORKER_DEPLOYMENT_FORM } from "./static-forms.ts";

export const WORKER_RETIREMENT_MS = 900_000;
const WORK = "edge-deployment-retirement";
const DELETING = "edge-deployment-retirement-delete";
const HOLD = "edge-deployment-retirement-hold";

export type RetirementIdentity = {
  organization: string;
  workerUid: string;
  deploymentUid: string;
  generation: number;
  versionUid: string;
};
export type RetirementWork = {
  identity: RetirementIdentity;
  publishedAt: number;
  deadline: number;
  proven: boolean;
};
export type RetirementProof = {
  identity: RetirementIdentity;
  // Reweighting can leave prior invocations alive across several
  // deployments of this same Version. Include all such generations.
  contextsThroughGeneration: number;
  contexts: "physically-terminated" | "fenced-lease";
  allCapabilitiesFenced?: true;
  leaseExpiredOrRevoked?: true;
  streamsClosed: true;
  objectCommitsSettled: true;
  containerBodyUploadsStopped: true;
  previousOwnerFenced: true;
};
export interface RetirementOperator {
  // The operator authenticates the exact identity and proves runtime,
  // capability, stream, object-commit, and native-upload termination.
  prove(work: RetirementWork, force: boolean): Promise<RetirementProof | null>;
}
export type RetirementOptions = { management: Store; operator: RetirementOperator };

function ref(spec: Document, field: string): string | null {
  const value = spec[field];
  return object(value) && typeof value.resourceUid === "string" ? value.resourceUid : null;
}
function selected(spec: Document): string[] {
  if (!Array.isArray(spec.versions)) return [];
  return spec.versions.flatMap((entry) =>
    object(entry) &&
    object(entry.workerVersion) &&
    typeof entry.workerVersion.resourceUid === "string"
      ? [entry.workerVersion.resourceUid]
      : [],
  );
}
function workKey(id: RetirementIdentity): string {
  return `${id.organization}:${id.deploymentUid}:${id.generation}:${id.versionUid}`;
}
function holdKey(id: RetirementIdentity, operationGeneration: number): string {
  return `${id.deploymentUid}:${id.generation}:${id.versionUid}:${operationGeneration}`;
}

// This runs inside the Core admission transaction. Core replaces confirmedRefs
// on success, so a separate reference index entry must survive confirmation.
export function withDeploymentRetirement(form: Form): Form {
  if (form.form !== WORKER_DEPLOYMENT_FORM) throw new TypeError("Expected WorkerDeployment");
  return {
    ...form,
    *admit(r: Resource, action: Action): Transaction<void> {
      if (form.admit) yield* form.admit(r, action);
      if (!r.confirmed || (action !== "update" && action !== "delete")) return;
      const workerUid = ref(r.confirmed.spec, "worker");
      if (!workerUid) dependencyConflict();
      const next = action === "delete" ? new Set<string>() : new Set(selected(r.spec));
      for (const versionUid of selected(r.confirmed.spec)) {
        if (next.has(versionUid)) continue;
        const identity: RetirementIdentity = {
          organization: "", // The management partition owns the namespace.
          workerUid,
          deploymentUid: r.uid,
          generation: r.confirmed.generation,
          versionUid,
        };
        const key = holdKey(identity, r.generation);
        yield* put(HOLD, key, identity);
        yield* put("reference", `${versionUid}:retirement:${key}`, true);
      }
    },
    *finish(r, op: Operation, delivery) {
      if (form.finish) yield* form.finish(r, op, delivery);
      // No publication occurred. The original confirmedRefs still protect it.
      if (op.status !== "failed" || op.effect !== "none") return;
      let after: string | null = null;
      for (;;) {
        const page: { key: string; value: RetirementIdentity }[] = yield* scan<RetirementIdentity>(
          HOLD,
          `${r.uid}:`,
          after,
          64,
        );
        for (const row of page) {
          if (!row.key.endsWith(`:${op.generation}`)) continue;
          yield* remove("reference", `${row.value.versionUid}:retirement:${row.key}`);
          yield* remove(HOLD, row.key);
        }
        if (page.length < 64) break;
        after = page.at(-1)?.key ?? null;
      }
    },
  };
}

export function* recordRetirements(
  organization: string,
  deploymentUid: string,
  workerUid: string,
  old: Active,
  oldGeneration: number,
  next: ReadonlySet<string>,
  now: number,
): Transaction<void> {
  if (old.organization !== organization || old.uid !== deploymentUid) dependencyConflict();
  if (
    !Number.isSafeInteger(now) ||
    now < 0 ||
    !Number.isSafeInteger(now + WORKER_RETIREMENT_MS) ||
    !Number.isSafeInteger(oldGeneration) ||
    oldGeneration < 1
  )
    throw new TypeError("Invalid retirement boundary");
  for (const version of old.versions) {
    if (next.has(version.resourceUid)) continue;
    const identity: RetirementIdentity = {
      organization,
      workerUid,
      deploymentUid,
      generation: oldGeneration,
      versionUid: version.resourceUid,
    };
    const key = workKey(identity);
    const prior = yield* get<RetirementWork>(WORK, key);
    if (prior && canonical(prior.identity) !== canonical(identity))
      throw new Error("Conflicting retirement identity");
    if (!prior)
      yield* put(WORK, key, {
        identity,
        publishedAt: now,
        deadline: now + WORKER_RETIREMENT_MS,
        proven: false,
      } satisfies RetirementWork);
  }
}

// Fence the selector before asking the operator for asynchronous proof.
export function* beginDeploymentDeletion(job: Job, now: number): Transaction<boolean> {
  const prior = yield* get<string>(DELETING, job.resourceUid);
  if (prior) return prior === canonical(job);
  const installed = yield* get<Installed>(INSTALLED, job.resourceUid);
  if (!installed) {
    const workerUid = ref(job.spec, "worker");
    if (!workerUid || (yield* get<Active>(ACTIVE, workerUid))) return false;
    yield* put(DELETING, job.resourceUid, canonical(job));
    return true;
  }
  if (installed.organization !== job.organization || installed.form !== job.form) return false;
  const workerUid = ref(installed.spec, "worker");
  if (!workerUid) return false;
  const active = yield* get<Active>(ACTIVE, workerUid);
  if (active && (active.organization !== job.organization || active.uid !== job.resourceUid))
    return false;
  {
    const previous: Active = active ?? {
      organization: job.organization,
      uid: job.resourceUid,
      versions: selected(installed.spec).map((resourceUid) => ({ resourceUid, weight: 1 })),
    };
    yield* recordRetirements(
      job.organization,
      job.resourceUid,
      workerUid,
      previous,
      installed.generation,
      new Set(),
      now,
    );
    if (active) yield* remove(ACTIVE, workerUid);
  }
  yield* put(DELETING, job.resourceUid, canonical(job));
  return true;
}

function validProof(work: RetirementWork, proof: RetirementProof | null): boolean {
  return !!(
    proof &&
    canonical(proof.identity) === canonical(work.identity) &&
    proof.contextsThroughGeneration === work.identity.generation &&
    (proof.contexts === "physically-terminated" ||
      (proof.contexts === "fenced-lease" &&
        proof.allCapabilitiesFenced === true &&
        proof.leaseExpiredOrRevoked === true)) &&
    proof.streamsClosed === true &&
    proof.objectCommitsSettled === true &&
    proof.containerBodyUploadsStopped === true &&
    proof.previousOwnerFenced === true
  );
}

async function releaseHolds(
  options: RetirementOptions,
  organization: string,
  work: RetirementWork,
): Promise<void> {
  const id = work.identity;
  await options.management.transact(organization, function* () {
    let after: string | null = null;
    for (;;) {
      const page: { key: string; value: RetirementIdentity }[] = yield* scan<RetirementIdentity>(
        HOLD,
        `${id.deploymentUid}:${id.generation}:${id.versionUid}:`,
        after,
        64,
      );
      for (const row of page) {
        if (
          row.value.workerUid !== id.workerUid ||
          row.value.deploymentUid !== id.deploymentUid ||
          row.value.generation !== id.generation ||
          row.value.versionUid !== id.versionUid
        )
          throw new Error("Retirement hold owner mismatch");
        yield* remove("reference", `${id.versionUid}:retirement:${row.key}`);
        yield* remove(HOLD, row.key);
      }
      if (page.length < 64) break;
      after = page.at(-1)?.key ?? null;
    }
  });
}

export async function nextDeploymentRetirementDueAt(
  selector: Store,
  partition: string,
  organization: string,
  deploymentUid?: string | null,
): Promise<number | null> {
  if (!identifier(organization)) throw new TypeError("Invalid retirement organization");
  if (deploymentUid != null && !identifier(deploymentUid))
    throw new TypeError("Invalid retirement deployment");
  const prefix = deploymentUid != null ? `${organization}:${deploymentUid}:` : `${organization}:`;
  return selector.transact(partition, function* () {
    let earliest: number | null = null;
    let after: string | null = null;
    for (;;) {
      const page: { key: string; value: RetirementWork }[] = yield* scan<RetirementWork>(
        WORK,
        prefix,
        after,
        64,
      );
      for (const row of page) {
        if (
          row.value.identity.organization !== organization ||
          (deploymentUid != null && row.value.identity.deploymentUid !== deploymentUid)
        )
          throw new Error("Retirement owner mismatch");
        const due = row.value.proven ? row.value.publishedAt : row.value.deadline;
        earliest = earliest === null ? due : Math.min(earliest, due);
      }
      if (page.length < 64) break;
      after = page.at(-1)?.key ?? null;
    }
    return earliest;
  });
}

export async function reconcileDeploymentRetirements(
  selector: Store,
  partition: string,
  organization: string,
  deploymentUid: string | null | undefined,
  options: RetirementOptions,
  now: number,
): Promise<boolean> {
  if (!identifier(organization)) throw new TypeError("Invalid retirement organization");
  if (deploymentUid != null && !identifier(deploymentUid))
    throw new TypeError("Invalid retirement deployment");
  if (!Number.isFinite(now)) throw new TypeError("Invalid retirement clock");
  const prefix = deploymentUid != null ? `${organization}:${deploymentUid}:` : `${organization}:`;
  const rows = await selector.transact(partition, function* () {
    const result: RetirementWork[] = [];
    let after: string | null = null;
    for (;;) {
      const page: { key: string; value: RetirementWork }[] = yield* scan<RetirementWork>(
        WORK,
        prefix,
        after,
        64,
      );
      for (const row of page) {
        if (
          row.value.identity.organization !== organization ||
          (deploymentUid != null && row.value.identity.deploymentUid !== deploymentUid)
        )
          throw new Error("Retirement owner mismatch");
        result.push(row.value);
      }
      if (page.length < 64) break;
      after = page.at(-1)?.key ?? null;
    }
    return result;
  });
  let all = true;
  for (const work of rows) {
    let proven = work.proven;
    if (!proven) {
      const proof = await options.operator.prove(structuredClone(work), now >= work.deadline);
      proven = validProof(work, proof);
      if (proven)
        await selector.transact(partition, function* () {
          const current = yield* get<RetirementWork>(WORK, workKey(work.identity));
          if (!current || canonical(current.identity) !== canonical(work.identity))
            throw new Error("Retirement intent changed");
          yield* put(WORK, workKey(work.identity), { ...current, proven: true });
        });
    }
    if (!proven) {
      all = false;
      continue;
    }
    await releaseHolds(options, organization, work);
    await selector.transact(partition, function* () {
      const current = yield* get<RetirementWork>(WORK, workKey(work.identity));
      if (current?.proven && canonical(current.identity) === canonical(work.identity))
        yield* remove(WORK, workKey(work.identity));
    });
  }
  return all;
}
