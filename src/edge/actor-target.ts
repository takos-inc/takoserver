import { canonical, type Document, identifier } from "../core/json.ts";
import type { Evidence, Job, Observation, Resource, Target } from "../core/model.ts";
import { get, put, type Store, type Transaction } from "../storage/transaction.ts";
import { ACTOR_NAMESPACE_FORM, actorNamespaceObservation } from "./actor-form.ts";
import { checkActorStorageLimit, ensureActorStorage } from "./actor-meter.ts";
import type { LocalActorRuntime } from "./actor-runtime.ts";

export type ActorPreparation = "ready" | "no-deployment" | "class-abi-mismatch" | "unavailable";
export type ActorTargetOptions = {
  organization: string;
  store: Store;
  runtime: Pick<LocalActorRuntime, "observe" | "retire">;
  // Trusted current Deployment and all accepted pending allocation check.
  prepare: (workerUid: string, className: string) => Promise<ActorPreparation>;
  servingReady?: (workerUid: string, className: string) => Promise<boolean>;
  now?: () => number;
  /** Optional durable actor-storage-byte-seconds/1.0.0 capacity on newly created namespaces. */
  storageMeter?: { maximumBytes: number };
};
export type ActorNamespaceState = Readonly<{
  workerUid: string;
  className: string;
  epoch: number;
  generation: number;
}>;
type State = {
  generation: number;
  phase: "ready" | "deleting" | "retired";
  spec: Document;
  epoch: number;
  everReady?: true;
  deletion?: string;
};
type Receipt = { fingerprint: string; evidence: Evidence };
const stateBucket = "actor-namespace-state-v1";
const receiptBucket = "actor-namespace-receipt-v1";
const unavailable = () =>
  Object.assign(new Error("Actor namespace unavailable"), { name: "backend_unavailable" });

/** Operator evidence needs a real installation, including after successful deletion. */
export function* requireActorMeterOwner(uid: string): Transaction<void> {
  if (!identifier(uid)) throw new TypeError("Invalid Actor meter UID");
  const state = yield* get<State>(stateBucket, uid);
  if (state?.phase !== "ready" && !(state?.phase === "retired" && state.everReady === true))
    throw new Error("Actor meter namespace was not initialized or is changing");
}

export function createActorTarget(options: ActorTargetOptions): Target & {
  assertActive: (namespaceUid: string, expectedEpoch?: number) => Promise<ActorNamespaceState>;
} {
  const {
    organization,
    store,
    runtime,
    prepare,
    servingReady,
    now = Date.now,
    storageMeter,
  } = options;
  if (!identifier(organization) || !store || !runtime || typeof prepare !== "function")
    throw new TypeError("invalid Actor target options");
  if (storageMeter !== undefined) checkActorStorageLimit(storageMeter.maximumBytes);
  const scope = (owner: string, uid: string, form: string) => {
    if (owner !== organization || !identifier(uid) || form !== ACTOR_NAMESPACE_FORM)
      throw new Error("invalid Actor target scope");
  };
  const specOf = (spec: Document): { workerUid: string; className: string } => {
    const worker = spec.worker as { resourceUid?: unknown } | undefined;
    if (!worker || !identifier(worker.resourceUid) || typeof spec.className !== "string")
      throw new Error("invalid Actor target spec");
    return { workerUid: worker.resourceUid, className: spec.className };
  };
  async function observation(
    uid: string,
    spec: Document,
    forcedReady?: boolean,
  ): Promise<Observation> {
    const { workerUid, className } = specOf(spec);
    const prepared =
      forcedReady === undefined
        ? await prepare(workerUid, className)
        : forcedReady
          ? "ready"
          : "no-deployment";
    if (prepared === "unavailable") throw unavailable();
    const counters = await runtime.observe(uid);
    const ready =
      prepared === "ready" && (!servingReady || (await servingReady(workerUid, className)));
    return {
      ...actorNamespaceObservation(
        ready,
        counters.activeActorCount,
        counters.pendingAlarmCount,
        counters.openSocketCount,
      ),
      observedAt: new Date(now()).toISOString(),
    };
  }
  async function apply(
    job: Job,
    inputs: Record<string, string>,
    mode: "execute" | "reconcile" | "fence",
  ): Promise<Evidence> {
    scope(job.organization, job.resourceUid, job.form);
    if (
      Object.keys(inputs).length ||
      !identifier(job.operationId) ||
      !Number.isSafeInteger(job.generation) ||
      job.generation < 1
    )
      throw new Error("invalid Actor target job");
    const { workerUid, className } = specOf(job.spec);
    const fingerprint = canonical(job);
    const prior = await store.transact(organization, function* (): Transaction<{
      receipt: Receipt | null;
      state: State | null;
    }> {
      return {
        receipt: yield* get<Receipt>(receiptBucket, job.operationId),
        state: yield* get<State>(stateBucket, job.resourceUid),
      };
    });
    if (prior.receipt) {
      if (prior.receipt.fingerprint !== fingerprint) throw new Error("conflicting Actor receipt");
      return prior.receipt.evidence;
    }
    const current = prior.state;
    if (current?.phase === "retired" || (current && job.generation < current.generation))
      return { status: "failed", effect: "none", fenced: true, code: "backend_unavailable" };
    const record = async (
      evidence: Evidence,
      state?: State,
      expected: State | null = current,
    ): Promise<Evidence> => {
      return store.transact(organization, function* (): Transaction<Evidence> {
        const receipt = yield* get<Receipt>(receiptBucket, job.operationId);
        if (receipt) {
          if (receipt.fingerprint !== fingerprint) throw new Error("conflicting Actor receipt");
          return receipt.evidence;
        }
        const actual = yield* get<State>(stateBucket, job.resourceUid);
        if (canonical(actual) !== canonical(expected)) return { status: "unknown" };
        if (state) {
          if (storageMeter && state.phase === "ready" && !expected?.everReady)
            yield* ensureActorStorage(job.resourceUid, now(), storageMeter.maximumBytes);
          yield* put(stateBucket, job.resourceUid, state);
        }
        yield* put(receiptBucket, job.operationId, { fingerprint, evidence } satisfies Receipt);
        return evidence;
      });
    };
    if (job.action === "delete") {
      const resumed = current?.phase === "deleting" && current.deletion === fingerprint;
      if (current?.phase === "deleting" && !resumed) return { status: "unknown" };
      if ((mode === "fence" || mode === "reconcile") && !resumed && current)
        return record({
          status: "failed",
          effect: "none",
          fenced: true,
          code: "backend_unavailable",
        });
      // Even a failed initial CREATE can be followed by DELETE. Fence late
      // creation and require retirement of any residual ownership first.
      const deleting: State = resumed
        ? current
        : {
            spec: current?.spec ?? job.spec,
            generation: job.generation,
            phase: "deleting",
            epoch: (current?.epoch ?? 0) + 1,
            ...(current?.everReady === true || current?.phase === "ready"
              ? { everReady: true as const }
              : {}),
            deletion: fingerprint,
          };
      if (!resumed) {
        const fenced = await store.transact(organization, function* (): Transaction<boolean> {
          const receipt = yield* get<Receipt>(receiptBucket, job.operationId);
          const actual = yield* get<State>(stateBucket, job.resourceUid);
          if (receipt || canonical(actual) !== canonical(current)) return false;
          yield* put(stateBucket, job.resourceUid, deleting);
          return true;
        });
        if (!fenced) return { status: "unknown" };
      }
      const retired = await runtime.retire(job.resourceUid);
      if (!retired) return { status: "unknown" };
      return record(
        {
          status: "succeeded",
          observation: {
            ...actorNamespaceObservation(false, 0, 0, 0),
            observedAt: new Date(now()).toISOString(),
          },
        },
        { ...deleting, phase: "retired" },
        deleting,
      );
    }
    if (mode === "fence" || mode === "reconcile")
      return record({
        status: "failed",
        effect: current ? "unknown" : "none",
        fenced: true,
        code: "backend_unavailable",
      });
    if (job.action === "create" && current)
      return record({
        status: "failed",
        effect: "none",
        fenced: true,
        code: "dependency_conflict",
      });
    if (
      job.action === "update" &&
      ((!current && job.generation < 2) ||
        (current && (current.phase !== "ready" || canonical(current.spec) !== canonical(job.spec))))
    )
      return record({
        status: "failed",
        effect: "none",
        fenced: true,
        code: "dependency_conflict",
      });
    const prepared = await prepare(workerUid, className);
    if (prepared === "class-abi-mismatch")
      return record({ status: "failed", effect: "none", fenced: true, code: "class_abi_mismatch" });
    if (prepared === "unavailable") return { status: "unknown" };
    const state: State = {
      generation: job.generation,
      phase: "ready",
      spec: job.spec,
      epoch: (current?.epoch ?? 0) + 1,
      everReady: true,
    };
    const observed = await observation(job.resourceUid, job.spec, prepared === "ready");
    return record({ status: "succeeded", observation: observed }, state);
  }
  return {
    execute: (job, inputs) => apply(job, inputs, "execute"),
    reconcile: (job) => apply(job, {}, "reconcile"),
    fence: (job) => apply(job, {}, "fence"),
    async observe(owner: string, resource: Resource) {
      scope(owner, resource.uid, resource.form);
      const state = await store.transact(organization, function* (): Transaction<State | null> {
        return yield* get<State>(stateBucket, resource.uid);
      });
      if (state?.phase !== "ready")
        return {
          ...actorNamespaceObservation(false, 0, 0, 0),
          observedAt: new Date(now()).toISOString(),
        };
      return observation(resource.uid, state.spec);
    },
    async assertActive(namespaceUid: string, expectedEpoch?: number) {
      if (!identifier(namespaceUid)) throw unavailable();
      const state = await store.transact(organization, function* (): Transaction<State | null> {
        return yield* get<State>(stateBucket, namespaceUid);
      });
      if (
        state?.phase !== "ready" ||
        (expectedEpoch !== undefined && state.epoch !== expectedEpoch)
      )
        throw unavailable();
      const { workerUid, className } = specOf(state.spec);
      return { workerUid, className, epoch: state.epoch, generation: state.generation };
    },
  };
}
