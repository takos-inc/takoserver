import { canonical, identifier } from "../core/json.ts";
import type { Evidence, Job, Target } from "../core/model.ts";
import { get, put, remove, type Store, type Transaction } from "../storage/transaction.ts";
import type { Document } from "../core/json.ts";

export type NamespaceAccess = "read" | "write";
export type NamespaceAuthority = (access: NamespaceAccess) => void | Transaction<void>;
export type CleanupPage = boolean | (() => Promise<void>);
type NamespaceKind = {
  name: string;
  form: string;
  observation: (exists: boolean) => { observed: Document; output: Document };
  removePage: (uid: string, limit: number) => Transaction<CleanupPage>;
  retirementCode?: "retirement_failed";
  // Optional execution-local state, committed with initial visibility and
  // the first deletion fence. Cleanup retries cannot move either boundary.
  initialize?: (uid: string) => Transaction<void>;
  retire?: (uid: string) => Transaction<void>;
};
type State = {
  generation: number;
  phase: "uncreated" | "ready" | "deleting" | "retired";
  deletion?: string;
  mayInitialize?: boolean;
};
type Receipt = { job: string; result: Evidence };
export type NamespaceTargetOptions = {
  store: Store;
  organization: string;
  now?: () => number;
  cleanupRows?: number;
};

// The namespace and the operation receipt share a dedicated execution store.
// No transaction here reaches the Host's management store or an external service.
export function namespaceTarget(options: NamespaceTargetOptions, kind: NamespaceKind) {
  const STATE = kind.name + "-state",
    NAMESPACE = kind.name + "-namespace",
    RECEIPT = kind.name + "-receipt";
  const { store, organization, now = Date.now, cleanupRows = 64 } = options;
  if (
    !identifier(organization) ||
    !Number.isSafeInteger(cleanupRows) ||
    cleanupRows < 1 ||
    cleanupRows > 255
  )
    throw new TypeError("Invalid namespace target");
  const observed = (exists: boolean) => ({
    ...kind.observation(exists),
    observedAt: new Date(now()).toISOString(),
  });
  function check(owner: string, uid: string, form: string) {
    if (owner !== organization || !identifier(uid) || form !== kind.form)
      throw new Error("Invalid namespace scope");
  }
  function* present(uid: string): Transaction<boolean> {
    return (yield* get<string>(NAMESPACE, uid)) === uid;
  }
  async function apply(input: Job, mode: "execute" | "reconcile" | "fence") {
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
      throw new Error("Invalid namespace operation");
    const fingerprint = canonical(job);
    // External cleanup follows the committed deletion fence. Retry only the
    // recorded page on a later reconciliation, never a fresh creation.
    const result = await store.transact(organization, function* (): Transaction<
      Evidence | (() => Promise<void>)
    > {
      const prior = yield* get<Receipt>(RECEIPT, id);
      if (prior) {
        if (prior.job !== fingerprint) throw new Error("Conflicting namespace receipt");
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
        return yield* record({
          ...failed,
          effect: resumed ? "partial" : "none",
          ...(resumed && kind.retirementCode ? { code: kind.retirementCode } : {}),
        });
      }
      if (action === "delete") {
        if (state.phase !== "deleting" && kind.retire) yield* kind.retire(uid);
        state.phase = "deleting";
        state.deletion = fingerprint;
        const page = yield* kind.removePage(uid, cleanupRows);
        if (page !== true) {
          yield* put(STATE, uid, state);
          return page || { status: "unknown" };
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
      if (!exists) {
        if (kind.initialize) yield* kind.initialize(uid);
        yield* put(NAMESPACE, uid, uid);
      }
      yield* put(STATE, uid, { generation, phase: "ready" } satisfies State);
      return yield* record({ status: "succeeded", observation: observed(true) });
    });
    if (typeof result !== "function") return result;
    await result();
    return { status: "unknown" as const };
  }
  const target: Target = {
    async execute(job, inputs) {
      if (Object.keys(inputs).length) throw new Error("Unexpected namespace private inputs");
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
  function authority(owner: string, uid: string, authorize: NamespaceAuthority) {
    check(owner, uid, kind.form);
    if (typeof authorize !== "function") throw new Error("Namespace authority required");
    return function* (access: NamespaceAccess): Transaction<void> {
      try {
        const state = yield* get<State>(STATE, uid);
        if (state?.phase !== "ready" || !(yield* present(uid)))
          throw new Error("Namespace inactive");
        const grant = authorize(access);
        if (grant !== undefined) yield* grant;
      } catch {
        throw Object.assign(new Error("Namespace unavailable"), { name: "backend_unavailable" });
      }
    };
  }
  return { target, authority };
}
