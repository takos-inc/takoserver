import { prune, nextDeadline } from "./maintenance.ts";
import { settleAction } from "../billing/runtime.ts";
import type { RuntimeAccounting } from "../billing/runtime.ts";
import type { Settlement } from "../settlement/domain.ts";
import type { Document } from "./json.ts";
import { currentResource, switchResource } from "./binding.ts";
import { listResources, listOperations, type Filters } from "./lists.ts";
import { scan, put, type Store, type Transaction } from "../storage/transaction.ts";
import type { Authorize, Grants, Principal } from "./access.ts";
import { accept, validateMutation } from "./accept.ts";
import { claim, settle, updateObservation } from "./delivery.ts";
import type { HostKeys } from "./keys.ts";
import type { Form, Mutation, Result, Target, Evidence, Resource } from "./model.ts";
import { operation, resource } from "./records.ts";
import { busy, Problem } from "./problem.ts";

export type HostOptions = {
  accounting?: RuntimeAccounting;
  profile?: Settlement;
  store: Store;
  keys: HostKeys;
  forms: readonly Form[];
  capacity: number;
  authorize: Authorize;
  operationTimeoutSeconds?: number;
  temporaryInputSeconds?: number;
  clock?: () => number;
};
export class Host {
  private readonly forms: Map<string, Form>;
  private readonly time: () => number;
  constructor(private readonly options: HostOptions) {
    this.time = options.clock ?? Date.now;
    if (options.accounting && !options.profile)
      throw new Error("Runtime accounting requires Settlement");
    for (const seconds of [options.operationTimeoutSeconds, options.temporaryInputSeconds]) {
      if (
        seconds !== undefined &&
        (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 31536000)
      )
        throw new RangeError("Invalid expiry");
    }
    this.forms = new Map(options.forms.map((f) => [f.form, f]));
    if (
      this.forms.size !== options.forms.length ||
      !Number.isSafeInteger(options.capacity) ||
      options.capacity < 1
    )
      throw new Error("Invalid Host configuration");
  }
  private run<T>(principal: Principal, fn: (grants: Grants) => Transaction<T>) {
    const { store, authorize } = this.options;
    return store.transact(principal.organization, function* () {
      const grants = yield* authorize(principal);
      return yield* fn(grants);
    });
  }
  async mutate(principal: Principal, key: string, input: Mutation): Promise<Result> {
    const mutation = structuredClone(input);
    validateMutation(key, mutation);
    const uid = mutation.action === "create" ? "res_" + crypto.randomUUID() : mutation.uid;
    const id = "op_" + crypto.randomUUID();
    const { keys, capacity } = this.options;
    const inputs = mutation.action === "delete" ? undefined : mutation.body.privateInputs;
    const [digest, sealed] = await Promise.all([
      keys.digest("mutation", [principal.organization, mutation]),
      inputs ? keys.seal(principal.organization, uid, inputs) : null,
    ]);
    const now = new Date(this.time()).toISOString();
    if (sealed && this.options.temporaryInputSeconds)
      sealed.expiresAt = Date.parse(now) + this.options.temporaryInputSeconds * 1000;
    return this.run(principal, (grants) =>
      accept({
        principal,
        accounting: this.options.accounting,
        profile: this.options.profile,
        forms: this.forms,
        capacity,
        mutation,
        grants,
        key,
        digest,
        uid,
        id,
        now,
        sealed,
      }),
    );
  }
  async switchBilling(p: Principal, key: string, uid: string, generation: number, body: Document) {
    const profile = this.options.profile;
    if (!profile) throw new Problem(404, "not-found");
    const digest = await this.options.keys.digest("switch", [
      p.organization,
      uid,
      generation,
      body,
    ]);
    return this.run(p, (grants) =>
      switchResource(
        profile,
        p.organization,
        grants,
        uid,
        generation,
        body,
        key,
        digest,
        new Date(this.time()).toISOString(),
      ),
    );
  }
  operation(p: Principal, id: string) {
    return this.run(p, () => operation(id));
  }
  async read(p: Principal, uid: string, refresh?: Target): Promise<Resource> {
    const profile = this.options.profile;
    const r = await this.run(p, function* () {
      return yield* currentResource(profile, (yield* resource(uid)).resource);
    });
    if (!refresh) return r;
    if (r.phase === "pending" || r.phase === "deleting") busy(r.lastOperation);
    const observed = await refresh.observe(p.organization, r).catch(() => {
      throw new Problem(503, "temporarily-unavailable");
    });
    return this.run(p, function* () {
      const state = yield* resource(uid);
      const latest = state.resource;
      if (latest.phase === "pending" || latest.phase === "deleting") busy(latest.lastOperation);
      if (latest.generation !== r.generation) throw new Problem(503, "temporarily-unavailable");
      updateObservation(latest, observed);
      yield* put("resource", uid, state);
      return yield* currentResource(profile, latest);
    });
  }
  resources(p: Principal, filters: Filters, after: string | null, limit: number) {
    return this.run(p, () =>
      listResources(this.options.profile, this.forms, filters, after, limit),
    );
  }
  operations(p: Principal, filters: Filters, after: string | null, limit: number) {
    return this.run(p, () => listOperations(filters, after, limit));
  }
  // Called by the platform alarm or the self-host operator's scheduler, even when there is no traffic.
  async maintain(organization: string, limit = 64) {
    const { store, profile } = this.options;
    const now = new Date(this.time()).toISOString();
    return store.transact(organization, function* () {
      const released = profile ? yield* profile.releaseExpiredHolds(now, limit, settleAction) : 0;
      const pruned = yield* prune(now, limit);
      return { released, pruned, more: released === limit || pruned === limit };
    });
  }
  async nextMaintenance(organization: string) {
    return this.options.store.transact(organization, nextDeadline);
  }
  async pending(organization: string, after: string | null = null, limit = 100) {
    const rows = await this.options.store.transact(organization, () =>
      scan("outbox", "", after, limit),
    );
    return rows.map((row) => row.key);
  }
  async dispatch(organization: string, id: string, target: Target) {
    const { store, keys } = this.options;
    const intent = await store.transact(organization, () =>
      claim(organization, id, new Date(this.time()).toISOString()),
    );
    if (!intent) return;
    const { job, secrets, reconcile } = intent;
    let evidence: Evidence;
    try {
      const timeout = this.options.operationTimeoutSeconds;
      if (!reconcile && secrets?.expiresAt !== undefined && secrets.expiresAt <= this.time()) {
        evidence = {
          status: "failed",
          effect: "none",
          fenced: true,
          code: "private_inputs_expired",
        };
      } else if (timeout !== undefined && this.time() >= intent.accepted + timeout * 1000) {
        evidence = target.fence ? await target.fence(job) : await target.reconcile(job);
      } else {
        evidence = reconcile
          ? await target.reconcile(job)
          : await target.execute(
              job,
              secrets ? await keys.open(organization, job.resourceUid, secrets) : {},
            );
      }
    } catch {
      // No definitive receipt. Keep the request pending and reconcile by this exact operation ID.
      return;
    }
    return store.transact(organization, () =>
      settle(
        job,
        evidence,
        new Date(this.time()).toISOString(),
        this.options.profile,
        this.forms.get(job.form),
      ),
    );
  }
}
