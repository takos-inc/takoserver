import { canonical, identifier } from "../core/json.ts";
import type { Evidence, Job, Target } from "../core/model.ts";
import { get, put, remove, type Store, type Transaction } from "../storage/transaction.ts";
import { createEdgeKvBinding, removeEdgeKvPage, type EdgeKvBindingOptions } from "./kv-binding.ts";
import { EDGE_KV_NAMESPACE_FORM, edgeKvNamespaceObservation } from "./storage-forms.ts";

const STATE = "edge-kv-state",
  NAMESPACE = "edge-kv-namespace",
  RECEIPT = "edge-kv-receipt";
type State = {
  generation: number;
  phase: "uncreated" | "ready" | "deleting" | "retired";
  deletion?: string;
  mayInitialize?: boolean;
};
type Receipt = { job: string; result: Evidence };
export type KvTargetOptions = {
  store: Store;
  organization: string;
  now?: () => number;
  cleanupRows?: number;
};

// The namespace and the operation receipt share a dedicated execution store.
// No transaction here reaches the Host's management store or an external service.
export function localKvTarget(options: KvTargetOptions) {
  const { store, organization, now = Date.now, cleanupRows = 64 } = options;
  if (
    !identifier(organization) ||
    !Number.isSafeInteger(cleanupRows) ||
    cleanupRows < 1 ||
    cleanupRows > 255
  )
    throw new TypeError("Invalid KV target");
  const observed = (exists: boolean) => ({
    ...edgeKvNamespaceObservation(exists),
    observedAt: new Date(now()).toISOString(),
  });
  function check(owner: string, uid: string, form: string) {
    if (owner !== organization || !identifier(uid) || form !== EDGE_KV_NAMESPACE_FORM)
      throw new Error("Invalid KV scope");
  }
  function* present(uid: string): Transaction<boolean> {
    return (yield* get<string>(NAMESPACE, uid)) === uid;
  }
  function apply(input: Job, mode: "execute" | "reconcile" | "fence") {
    const job = structuredClone(input);
    const { resourceUid: uid, operationId: id, generation, action } = job;
    check(job.organization, uid, job.form);
    if (
      !identifier(id) ||
      !Number.isSafeInteger(generation) ||
      generation < 1 ||
      !["create", "update", "delete"].includes(action) ||
      canonical(job.spec) !== "{}"
    )
      throw new Error("Invalid KV operation");
    const fingerprint = canonical(job);
    return store.transact(organization, function* (): Transaction<Evidence> {
      const prior = yield* get<Receipt>(RECEIPT, id);
      if (prior) {
        if (prior.job !== fingerprint) throw new Error("Conflicting KV receipt");
        return prior.result;
      }
      const state = (yield* get<State>(STATE, uid)) ?? { generation: 0, phase: "uncreated" };
      function* record(result: Evidence): Transaction<Evidence> {
        yield* put(RECEIPT, id, { job: fingerprint, result } satisfies Receipt);
        return result;
      }
      const failed: Evidence = {
        status: "failed",
        fenced: true,
        effect: "none",
        code: "backend_unavailable",
      };
      const resumed = state.phase === "deleting" && state.deletion === fingerprint;
      if (
        generation < state.generation ||
        (generation === state.generation && !resumed) ||
        state.phase === "retired"
      )
        return yield* record(failed);
      const wasUncreated = state.phase === "uncreated" && state.mayInitialize === true;
      state.generation = generation;
      // A missing receipt and no saved progress prove an absent effect in this
      // local store. Fence the original attempt instead of re-running creation.
      if (mode === "fence" || (!resumed && mode === "reconcile")) {
        if (action === "create" && generation === 1 && state.phase === "uncreated")
          state.mayInitialize = true;
        yield* put(STATE, uid, state);
        return yield* record({ ...failed, effect: resumed ? "partial" : "none" });
      }
      if (action === "delete") {
        state.phase = "deleting";
        state.deletion = fingerprint;
        if (!(yield* removeEdgeKvPage(uid, cleanupRows))) {
          yield* put(STATE, uid, state);
          return { status: "unknown" };
        }
        yield* remove(NAMESPACE, uid);
        yield* put(STATE, uid, { phase: "retired", generation } satisfies State);
        return yield* record({ status: "succeeded", observation: observed(false) });
      }
      const exists = yield* present(uid);
      if (
        state.phase === "deleting" ||
        (action === "create" && (state.phase !== "uncreated" || exists || generation !== 1))
      ) {
        yield* put(STATE, uid, state);
        return yield* record(failed);
      }
      if (
        action === "update" &&
        !(state.phase === "ready" && exists) &&
        !(wasUncreated && !exists)
      ) {
        yield* put(STATE, uid, state);
        return yield* record(exists ? failed : { ...failed, observation: observed(false) });
      }
      if (!exists) yield* put(NAMESPACE, uid, uid);
      yield* put(STATE, uid, { generation, phase: "ready" } satisfies State);
      return yield* record({ status: "succeeded", observation: observed(true) });
    });
  }
  const target: Target = {
    async execute(job, inputs) {
      if (Object.keys(inputs).length) throw new Error("Unexpected KV private inputs");
      return apply(job, "execute");
    },
    reconcile: (job) => apply(job, "reconcile"),
    fence: (job) => apply(job, "fence"),
    async observe(owner, r) {
      check(owner, r.uid, r.form);
      return store.transact(organization, function* () {
        return observed(yield* present(r.uid));
      });
    },
  };
  return {
    ...target,
    binding(owner: string, resourceUid: string, authorize: EdgeKvBindingOptions["authorize"]) {
      check(owner, resourceUid, EDGE_KV_NAMESPACE_FORM);
      if (typeof authorize !== "function") throw new Error("KV authority required");
      return createEdgeKvBinding({
        store,
        organization,
        resourceUid,
        now,
        authorize: function* (access) {
          try {
            const state = yield* get<State>(STATE, resourceUid);
            if (state?.phase !== "ready" || !(yield* present(resourceUid)))
              throw new Error("Namespace inactive");
            const grant = authorize(access);
            if (grant !== undefined) yield* grant;
          } catch {
            throw Object.assign(new Error("KV unavailable"), { name: "backend_unavailable" });
          }
        },
      });
    },
  };
}
