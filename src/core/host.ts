import type { RuntimeAccounting } from "../billing/runtime.ts";
import { settleAction } from "../billing/runtime.ts";
import type { Settlement } from "../settlement/domain.ts";
import { put, type Store, scan, type Transaction } from "../storage/transaction.ts";
import { accept, validateMutation } from "./accept.ts";
import { customerMessage, logAttempt, logRepeat, withCause } from "./attempt.ts";
import {
  acceptFailedCreateRecovery,
  checkFailedCreateRecoveryFunding,
  type FailedCreateRecoveryRequest,
} from "./failed-create-recovery.ts";
import type { Authorize, Grants, Principal } from "./access.ts";
import { currentResource, switchResource } from "./binding.ts";
import { type ResourceLimit, validCapacity } from "./capacity.ts";
import {
  claim,
  DEFAULT_DISPATCH_LEASE_MS,
  isSuperseded,
  MAX_REPEATS,
  nextOutboxLeaseDeadline,
  releaseExpiredLeases,
  releaseLease,
  renewLease,
  repeat,
  settle,
  updateObservation,
} from "./delivery.ts";
import {
  clearRejectedDomainAdmission,
  completeDomainRelease,
  CUSTOM_DOMAIN_FORM,
  type DomainAdmissionIntent,
  type DomainRelease,
  dueDomainReleases,
  enqueueDomainRelease,
  isCustomDomainForm,
  markDomainUncertain,
  nextDomainAdmissionDeadline,
  nextDomainReleaseDeadline,
  planDomainAdmission,
  readDomainRelease,
  resolveDomainAdmission,
  retryDomainRelease,
  staleDomainAdmissions,
  WORKER_CUSTOM_DOMAIN_FORM,
} from "./domain-admission.ts";
import type { Document } from "./json.ts";
import type { HostKeys } from "./keys.ts";
import { type Filters, listOperations, listResources } from "./lists.ts";
import { nextDeadline, prune } from "./maintenance.ts";
import type {
  Evidence,
  FailedCreateRecoveryOrigin,
  Form,
  Job,
  Mutation,
  Resource,
  Result,
  Target,
} from "./model.ts";
import { busy, Problem } from "./problem.ts";
import { operation, resource } from "./records.ts";
import {
  type DomainReservations,
  pinDomain,
  type ReservationOwner,
  releaseDomain,
  reserveDomain,
} from "./reservations.ts";

export type HostOptions = {
  accounting?: RuntimeAccounting;
  profile?: Settlement;
  store: Store;
  /** A router-backed global store; domain claims must be shared by every organization.
   * A store keeps a hostname for the first organization until it deletes the resource,
   * proven or not. A Host for strangers needs a `DomainReservationAuthority` that
   * gives the hostname to the organization that can prove it. */
  domainReservations?: DomainReservations;
  keys: HostKeys;
  forms: readonly Form[];
  /** The most live resources of one organization. */
  capacity: number;
  /** Lower limits for Forms whose cost grows with each resource. */
  resourceLimits?: readonly ResourceLimit[];
  authorize: Authorize;
  /** Read-only owner check at acceptance and every dispatch, installed only by a trusted adapter. */
  authorizeFailedCreateRecovery?: (
    principal: Principal,
    request: FailedCreateRecoveryRequest,
  ) => Promise<boolean>;
  /** Private acceptance authority recheck before a queued external mutation. */
  authorizeDispatchCredential?: (
    organization: string,
    actor: string,
    credentialId: string,
  ) => Promise<boolean>;
  operationTimeoutSeconds?: number;
  temporaryInputSeconds?: number;
  dispatchLeaseMs?: number;
  clock?: () => number;
};
const untouched = (
  code: NonNullable<Extract<Evidence, { status: "failed" }>["code"]>,
  message: string,
) => ({ status: "failed", effect: "none", fenced: true, code, message }) as const;
const NOT_SENT: Evidence = { status: "failed", effect: "none", fenced: true };
const CREDENTIAL_REVOKED = untouched(
  "execution_failed",
  "The credential that requested this operation is no longer valid. Nothing was changed. Request it again with a valid credential.",
);
const PRIVATE_INPUTS_EXPIRED = untouched(
  "private_inputs_expired",
  "The private inputs expired before they were used. Nothing was changed. Send them again.",
);
const PRIVATE_INPUTS_UNREADABLE = untouched(
  "secret_unavailable",
  "The stored private inputs cannot be read. Nothing was changed. Send them again with the next update.",
);
function recoveryReceiptMatches(
  receipt: unknown,
  job: Job,
  origin: FailedCreateRecoveryOrigin,
): boolean {
  const fields = [
    "form",
    "generation",
    "kind",
    "operationId",
    "originalGeneration",
    "originalOperationId",
    "resourceUid",
  ];
  return (
    receipt !== null &&
    typeof receipt === "object" &&
    !Array.isArray(receipt) &&
    Object.keys(receipt)
      .sort()
      .every((key, index) => key === fields[index]) &&
    Object.keys(receipt).length === fields.length &&
    "kind" in receipt &&
    receipt.kind === "failed-create-recovery" &&
    "operationId" in receipt &&
    receipt.operationId === job.operationId &&
    "resourceUid" in receipt &&
    receipt.resourceUid === job.resourceUid &&
    "generation" in receipt &&
    receipt.generation === job.generation &&
    "originalOperationId" in receipt &&
    receipt.originalOperationId === origin.operationId &&
    "originalGeneration" in receipt &&
    receipt.originalGeneration === origin.generation &&
    "form" in receipt &&
    receipt.form === job.form
  );
}
export class Host {
  private readonly forms: Map<string, Form>;
  private readonly time: () => number;
  /** The operations that a target executes right now for this Host. */
  private readonly executing = new Set<string>();
  constructor(private readonly options: HostOptions) {
    this.time = options.clock ?? Date.now;
    if (options.accounting && !options.profile)
      throw new Error("Runtime accounting requires Settlement");
    if (
      options.accounting &&
      (options.accounting.currency ?? "USD") !== (options.profile?.config.currency ?? "USD")
    )
      throw new Error("Runtime accounting and Settlement currency mismatch");
    for (const seconds of [options.operationTimeoutSeconds, options.temporaryInputSeconds]) {
      if (
        seconds !== undefined &&
        (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 31536000)
      )
        throw new RangeError("Invalid expiry");
    }
    if (
      options.dispatchLeaseMs !== undefined &&
      (!Number.isSafeInteger(options.dispatchLeaseMs) ||
        options.dispatchLeaseMs < 1 ||
        options.dispatchLeaseMs > 300_000)
    )
      throw new RangeError("Invalid dispatch lease");
    this.forms = new Map(options.forms.map((f) => [f.form, f]));
    if (
      (this.forms.get(WORKER_CUSTOM_DOMAIN_FORM)?.listed ||
        this.forms.get(CUSTOM_DOMAIN_FORM)?.listed) &&
      !options.domainReservations
    )
      throw new Error("CustomDomain requires global domain reservations");
    if (
      this.forms.size !== options.forms.length ||
      !validCapacity(options.capacity, options.resourceLimits ?? [])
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
  private async finishDomainRelease(organization: string, row: DomainRelease): Promise<boolean> {
    const reservations = this.options.domainReservations;
    if (!reservations) return false;
    try {
      await releaseDomain(reservations, row.hostname, row.id, row.owner, {
        kind: "fenced-retired",
        ...row.owner,
      });
      await this.options.store.transact(organization, () => completeDomainRelease(row));
      return true;
    } catch {
      await this.options.store.transact(organization, () =>
        retryDomainRelease(row, this.time() + 60_000),
      );
      return false;
    }
  }
  async mutate(principal: Principal, key: string, input: Mutation): Promise<Result> {
    const mutation = structuredClone(input);
    validateMutation(key, mutation);
    let uid = mutation.action === "create" ? `res_${crypto.randomUUID()}` : mutation.uid;
    let id = `op_${crypto.randomUUID()}`;
    const { keys, capacity, resourceLimits } = this.options;
    const digest = await keys.digest("mutation", [principal.organization, mutation]);
    const now = new Date(this.time()).toISOString();
    const reservations = this.options.domainReservations;
    const owner = (intent: DomainAdmissionIntent): ReservationOwner => ({
      organization: principal.organization,
      operationId: intent.operationId,
      generation: intent.generation,
    });
    const accepted = async (domainIntent?: DomainAdmissionIntent): Promise<Result> => {
      const inputs = mutation.action === "delete" ? undefined : mutation.body.privateInputs;
      const [sealed, privateCommitment] = inputs
        ? await Promise.all([
            keys.seal(principal.organization, uid, inputs),
            keys.digest("private-input-equality.v1", [principal.organization, uid, inputs]),
          ])
        : [null, undefined];
      if (sealed && this.options.temporaryInputSeconds)
        sealed.expiresAt = Date.parse(now) + this.options.temporaryInputSeconds * 1000;
      return this.run(principal, (grants) =>
        accept({
          principal,
          accounting: this.options.accounting,
          profile: this.options.profile,
          forms: this.forms,
          capacity,
          resourceLimits,
          mutation,
          grants,
          key,
          digest,
          uid,
          id,
          now,
          sealed,
          privateCommitment,
          domainIntent,
        }),
      );
    };
    const pinAccepted = async (intent: DomainAdmissionIntent, result: Result): Promise<void> => {
      if (
        !reservations ||
        result.status === 204 ||
        result.body.id !== intent.operationId ||
        result.body.status !== "pending"
      )
        return;
      try {
        await pinDomain(reservations, intent.hostname, intent.operationId, owner(intent));
      } catch {
        // A fast, definitively effect-free failure may have released the claim.
        const current = await this.operation(principal, intent.operationId);
        if (current.status === "failed" && current.effect === "none") return;
        throw new Problem(503, "temporarily-unavailable");
      }
    };
    if (!reservations) return accepted();
    let plan = await this.run(principal, (grants) =>
      planDomainAdmission(
        this.forms,
        grants,
        key,
        digest,
        mutation,
        id,
        uid,
        crypto.randomUUID(),
        capacity,
        this.time(),
        resourceLimits,
      ),
    );
    if (plan?.kind === "cleanup") {
      const stale = plan.intent;
      await releaseDomain(reservations, stale.hostname, stale.operationId, owner(stale), {
        kind: "not-accepted",
        ...owner(stale),
      });
      await this.run(principal, () => clearRejectedDomainAdmission(key, stale));
      plan = await this.run(principal, (grants) =>
        planDomainAdmission(
          this.forms,
          grants,
          key,
          digest,
          mutation,
          id,
          uid,
          crypto.randomUUID(),
          capacity,
          this.time(),
          resourceLimits,
        ),
      );
    }
    if (!plan) return accepted();
    if (plan.kind === "replay") {
      const result = await accepted();
      if (plan.intent) await pinAccepted(plan.intent, result);
      return result;
    }
    if (plan.kind !== "reserve") throw new Problem(503, "temporarily-unavailable");
    const intent = plan.intent;
    uid = intent.resourceUid;
    id = intent.operationId;
    let claim: Awaited<ReturnType<typeof reserveDomain>>;
    try {
      claim = await reserveDomain(reservations, intent.hostname, id, owner(intent));
    } catch (error) {
      if (
        error instanceof Problem &&
        error.status === 409 &&
        error.code === "dependency-conflict"
      ) {
        const formUrl =
          mutation.action === "create"
            ? mutation.body.form
            : (await this.run(principal, () => resource(mutation.uid)))?.resource.form;
        if (formUrl === CUSTOM_DOMAIN_FORM) {
          throw new Problem(409, "name-conflict", error.operationId);
        }
      }
      throw error;
    }
    if (claim.state === "released") throw new Problem(503, "temporarily-unavailable");
    try {
      const result = await accepted(intent);
      await pinAccepted(intent, result);
      return result;
    } catch (error) {
      let resolution: "accepted" | "rejected" | "superseded";
      try {
        resolution = await this.run(principal, () => resolveDomainAdmission(key, digest, intent));
      } catch {
        throw new Problem(503, "temporarily-unavailable");
      }
      if (resolution === "accepted") {
        const result = await accepted();
        await pinAccepted(intent, result);
        return result;
      }
      if (resolution === "rejected") {
        try {
          await releaseDomain(reservations, intent.hostname, id, owner(intent), {
            kind: "not-accepted",
            ...owner(intent),
          });
        } catch {
          throw new Problem(503, "temporarily-unavailable");
        }
        throw error;
      }
      throw new Problem(503, "temporarily-unavailable");
    }
  }
  async resumeFailedCreate(
    principal: Principal,
    key: string,
    request: FailedCreateRecoveryRequest,
  ): Promise<Result> {
    const authorize = this.options.authorizeFailedCreateRecovery;
    const expected = structuredClone(request);
    if (!authorize || !(await authorize(principal, expected))) throw new Problem(403, "forbidden");
    const digest = await this.options.keys.digest("failed-create-recovery.v1", [
      principal.organization,
      expected,
    ]);
    const id = `op_${crypto.randomUUID()}`;
    const now = new Date(this.time()).toISOString();
    return this.run(principal, (grants) =>
      acceptFailedCreateRecovery({
        principal,
        grants,
        key,
        digest,
        id,
        now,
        request: expected,
        forms: this.forms,
        capacity: this.options.capacity,
        profile: this.options.profile,
        accounting: this.options.accounting,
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
        this.options.accounting?.priceVersion,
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
    const startedAt = new Date(this.time()).toISOString();
    const observed = await refresh.observe(p.organization, r).catch(async () => {
      if (profile)
        await this.run(p, () =>
          profile.extendHostDelay(
            uid,
            r.settlement?.allowanceId ?? null,
            r.generation,
            startedAt,
            new Date(this.time()).toISOString(),
          ),
        );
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
    const { store, profile, domainReservations: reservations } = this.options;
    const now = new Date(this.time()).toISOString();
    const { released, expired, closed, pruned, releasedLeases, domainRecovery, dueReleases } =
      await store.transact(organization, function* () {
        const released = profile ? yield* profile.releaseExpiredHolds(now, limit, settleAction) : 0;
        const expired = profile ? yield* profile.expire(now, limit) : 0;
        const closed = profile ? yield* profile.finishClosing(now, limit) : 0;
        const pruned = yield* prune(now, limit);
        const releasedLeases = yield* releaseExpiredLeases(now, limit);
        const domainRecovery = reservations
          ? yield* staleDomainAdmissions(Date.parse(now), Math.min(limit, 256))
          : { stale: [], more: false };
        const dueReleases = reservations
          ? yield* dueDomainReleases(Date.parse(now), Math.min(limit, 256))
          : { rows: [], more: false };
        return { released, expired, closed, pruned, releasedLeases, domainRecovery, dueReleases };
      });
    let domainRecoveryPending = false;
    if (reservations)
      for (const { key, intent } of domainRecovery.stale) {
        const owner: ReservationOwner = {
          organization,
          operationId: intent.operationId,
          generation: intent.generation,
        };
        try {
          await releaseDomain(reservations, intent.hostname, intent.operationId, owner, {
            kind: "not-accepted",
            ...owner,
          });
          await store.transact(organization, () => clearRejectedDomainAdmission(key, intent));
        } catch {
          domainRecoveryPending = true;
        }
      }
    for (const row of dueReleases.rows)
      if (!(await this.finishDomainRelease(organization, row))) domainRecoveryPending = true;
    return {
      released,
      expired,
      pruned,
      more:
        released === limit ||
        expired === limit ||
        closed === limit ||
        pruned === limit ||
        releasedLeases === limit ||
        domainRecovery.more ||
        dueReleases.more ||
        domainRecoveryPending,
    };
  }
  async nextMaintenance(organization: string) {
    const domainsEnabled = !!this.options.domainReservations;
    const profile = this.options.profile;
    return this.options.store.transact(organization, function* () {
      const ordinary = yield* nextDeadline();
      const expiry = profile ? yield* profile.nextExpiry() : null;
      const close = profile ? yield* profile.nextClose() : null;
      const lease = yield* nextOutboxLeaseDeadline();
      const domain = domainsEnabled ? yield* nextDomainAdmissionDeadline() : null;
      const release = domainsEnabled ? yield* nextDomainReleaseDeadline() : null;
      const deadlines = [ordinary, expiry, close, lease, domain, release].filter(
        (v): v is number => v !== null,
      );
      return deadlines.length ? Math.min(...deadlines) : null;
    });
  }
  async pending(organization: string, after: string | null = null, limit = 100) {
    const rows = await this.options.store.transact(organization, () =>
      scan("outbox", "", after, limit),
    );
    return rows.map((row) => row.key);
  }
  async dispatch(organization: string, id: string, target: Target) {
    const { store, keys } = this.options;
    const timeout = this.options.operationTimeoutSeconds;
    const leaseMs =
      this.options.dispatchLeaseMs ??
      (timeout !== undefined
        ? Math.min(DEFAULT_DISPATCH_LEASE_MS, Math.max(1, Math.floor((timeout * 1000) / 2)))
        : DEFAULT_DISPATCH_LEASE_MS);
    const intent = await store.transact(organization, () =>
      claim(organization, id, new Date(this.time()).toISOString(), leaseMs),
    );
    if (!intent) return;
    const { job, secrets, reconcile, attemptToken } = intent;
    let leaseReleased = false;
    let step: Parameters<typeof logAttempt>[1] = "execute";
    try {
      let evidence: Evidence;
      let inputs: Record<string, string> | undefined;
      let sent = false;
      try {
        if (intent.failedCreateRecovery) {
          // An expired lease or lost response must repeat only the private
          // proof path. Never fall through to ordinary execute/reconcile/fence.
          const recovery = intent.failedCreateRecovery;
          step = "recover";
          if (
            recovery.principal.organization !== organization ||
            !this.options.authorizeFailedCreateRecovery ||
            !(await this.options.authorizeFailedCreateRecovery(
              recovery.principal,
              recovery.request,
            ))
          )
            throw new Error("Recovery is not authorized");
          if (!target.recoverFailedCreate) throw new Error("Recovery is not supported");
          evidence = await target.recoverFailedCreate(job, recovery.origin);
          if (
            evidence.status === "succeeded" &&
            !recoveryReceiptMatches(evidence.receipt, job, recovery.origin)
          )
            throw new Error("Recovery receipt does not match");
        } else if (
          !reconcile &&
          intent.managementCredentialId &&
          this.options.authorizeDispatchCredential &&
          (!intent.managementActor ||
            !(await this.options.authorizeDispatchCredential(
              organization,
              intent.managementActor,
              intent.managementCredentialId,
            )))
        ) {
          evidence = CREDENTIAL_REVOKED;
        } else if (
          !reconcile &&
          secrets?.expiresAt !== undefined &&
          secrets.expiresAt <= this.time()
        ) {
          evidence = PRIVATE_INPUTS_EXPIRED;
        } else if (timeout !== undefined && this.time() >= intent.accepted + timeout * 1000) {
          step = "fence";
          evidence = target.fence ? await target.fence(job) : await target.reconcile(job);
          // No attempt was claimed since nothing was known to have changed.
          if (!reconcile && evidence.status === "failed" && evidence.effect !== "none")
            evidence = { ...evidence, effect: "none" };
        } else if (reconcile) {
          step = "reconcile";
          if (
            !this.executing.has(id) &&
            intent.repeats < MAX_REPEATS &&
            (await target.mayRepeat?.(job)) === true
          ) {
            const now = new Date(this.time()).toISOString();
            if (await store.transact(organization, () => repeat(id, intent, now)))
              logRepeat(job, intent.repeats + 1);
            evidence = { status: "unknown" };
          } else evidence = await target.reconcile(job);
        } else {
          // This attempt alone may execute now. A failed local open precedes all
          // target I/O. A thrown execute is still uncertain and must reconcile.
          let unopened: unknown;
          try {
            if (intent.privateSource && !secrets) throw new Error("Missing private inputs");
            const values = secrets ? await keys.open(organization, job.resourceUid, secrets) : {};
            if (
              intent.privateCommitment &&
              (await keys.digest("private-input-equality.v1", [
                organization,
                job.resourceUid,
                values,
              ])) !== intent.privateCommitment
            )
              throw new Error("Private input mismatch");
            inputs = values;
          } catch (error) {
            unopened = error;
          }
          if (
            inputs &&
            intent.managementCredentialId &&
            this.options.authorizeDispatchCredential &&
            (!intent.managementActor ||
              !(await this.options.authorizeDispatchCredential(
                organization,
                intent.managementActor,
                intent.managementCredentialId,
              )))
          ) {
            evidence = CREDENTIAL_REVOKED;
          } else if (inputs) {
            // A lookup may have called this attempt lost once its lease was over.
            if (
              this.time() >= intent.leaseUntil &&
              !(await store.transact(organization, () =>
                renewLease(id, intent, this.time() + leaseMs),
              ))
            )
              return;
            sent = true;
            this.executing.add(id);
            try {
              evidence = await target.execute(job, inputs);
            } finally {
              this.executing.delete(id);
            }
          } else
            evidence = withCause(
              intent.privateSource === "retained"
                ? PRIVATE_INPUTS_UNREADABLE
                : PRIVATE_INPUTS_EXPIRED,
              unopened,
            );
        }
      } catch (error) {
        if (sent || step !== "execute") {
          // No definitive receipt. Keep the request pending and reconcile by this exact operation ID.
          logAttempt(job, step, { status: "unknown" }, error, inputs);
          return;
        }
        // The target was not asked, and only this attempt could have asked it.
        evidence = withCause(NOT_SENT, error);
      }
      if (evidence.status !== "succeeded") logAttempt(job, step, evidence, undefined, inputs);
      if (evidence.status === "failed" && evidence.message !== undefined) {
        const { message, ...rest } = evidence;
        const shown = customerMessage(message, inputs);
        evidence = shown ? { ...rest, message: shown } : rest;
      }
      if (evidence.status === "unknown") {
        const pending = await store.transact(organization, function* () {
          yield* releaseLease(job.operationId, attemptToken);
          return yield* operation(job.operationId);
        });
        leaseReleased = true;
        return pending;
      }
      if (intent.failedCreateRecovery) {
        const recovery = intent.failedCreateRecovery;
        // The owner may have been revoked while the private target was reading
        // physical state. Do not confirm even a valid receipt in that case.
        if (
          !this.options.authorizeFailedCreateRecovery ||
          !(await this.options.authorizeFailedCreateRecovery(recovery.principal, recovery.request))
        ) {
          logAttempt(job, step, { status: "unknown" }, new Error("Recovery is not authorized"));
          return;
        }
      }
      const profile = this.options.profile;
      const form = this.forms.get(job.form);
      step = "settle";
      const settlementTime = new Date(this.time()).toISOString();
      const { authorize, accounting, capacity } = this.options;
      const result = await store.transact(organization, function* () {
        const before = yield* operation(job.operationId);
        if (before.status !== "pending") return { settled: before, release: false };
        // "Nothing was changed" holds for this attempt, but not for one after it.
        if (yield* isSuperseded(id, intent)) return { settled: before, release: false };
        if (intent.failedCreateRecovery && evidence.status === "succeeded") {
          const state = yield* resource(job.resourceUid);
          const grants = yield* authorize(intent.failedCreateRecovery.principal);
          yield* checkFailedCreateRecoveryFunding(
            intent.failedCreateRecovery.principal,
            grants,
            state.resource,
            before,
            settlementTime,
            capacity,
            profile,
            accounting,
          );
        }
        const previous = isCustomDomainForm(job.form)
          ? (yield* resource(job.resourceUid)).resource
          : null;
        const op = yield* settle(job, evidence, settlementTime, profile, form);
        if (!previous || op.status === "pending") return { settled: op, release: false };
        if (op.status === "failed" && op.effect !== "none")
          yield* markDomainUncertain(job.resourceUid);
        let release = false;
        const hostname = previous.spec.hostname;
        if (typeof hostname !== "string") throw new Error("Missing domain hostname");
        if (op.status === "succeeded" && job.action === "delete")
          release = yield* enqueueDomainRelease(
            job.resourceUid,
            organization,
            hostname,
            op.generation,
            "delete",
            previous.lastError?.effect ?? null,
            !!previous.confirmed,
            Date.parse(settlementTime),
          );
        if (
          op.status === "failed" &&
          op.effect === "none" &&
          job.action !== "delete" &&
          !previous.confirmed
        )
          release = yield* enqueueDomainRelease(
            job.resourceUid,
            organization,
            hostname,
            op.generation,
            "none",
            previous.lastError?.effect ?? null,
            false,
            Date.parse(settlementTime),
          );
        return { settled: op, release };
      });
      leaseReleased = true;
      if (result.release) {
        const release = await store.transact(organization, () =>
          readDomainRelease(job.resourceUid),
        );
        if (release) await this.finishDomainRelease(organization, release);
      }
      return result.settled;
    } catch (error) {
      logAttempt(job, step, { status: "unknown" }, error);
      throw error;
    } finally {
      if (!leaseReleased) {
        await store
          .transact(organization, () => releaseLease(job.operationId, attemptToken))
          .catch(() => undefined);
      }
    }
  }
}
