import { canonical, identifier, object, type Document } from "../core/json.ts";
import type {
  Evidence,
  Form,
  Job,
  Observation,
  Reference,
  Resource,
  Target,
} from "../core/model.ts";
import { invalidSpec } from "../core/problem.ts";
import {
  confirmDomain,
  normalizeHostname,
  pinDomain,
  reserveDomain,
  type ReservationOwner,
  type DomainReservations,
} from "../core/reservations.ts";
import { get, put, remove, type Store, type Transaction } from "../storage/transaction.ts";
import { MODULE_WORKER_FORM } from "./static-forms.ts";

export const WORKER_CUSTOM_DOMAIN_FORM =
  "https://edge.forms.takoform.com/forms/WorkerCustomDomain/1.0.0/";
type DomainSpec = { hostname: string; worker: { resourceUid: string } };
export type RequiredDnsRecord = { type: "TXT" | "CNAME"; name: string; value: string };
export type DomainObserved = {
  dnsControlVerified?: boolean;
  tlsReady?: boolean;
  activeDeploymentRouteReady?: boolean;
  requiredDnsRecords?: RequiredDnsRecord[];
};
export type DomainScope = {
  organization: string;
  resourceUid: string;
  operationId: string;
  generation: number;
  hostname: string;
  workerUid: string;
};
export type DomainFailureCode =
  | "dependency_conflict"
  | "handler_mismatch"
  | "dns_verification_failed"
  | "tls_unavailable"
  | "route_unavailable"
  | "retirement_failed"
  | "backend_unavailable"
  | "cleanup_failed";

/** The adapter must authenticate the exact organization/hostname, operate only
 * on this attachment, and bind the worker's existing paid active selection.
 * It must never synthesize or bypass the deployment selector. */
export interface CustomDomainAuthority {
  httpDeployment(scope: DomainScope): Promise<"ready" | "busy" | "missing" | "handler-mismatch">;
  verifyDns(
    scope: DomainScope,
  ): Promise<{ verified: boolean; requiredDnsRecords?: RequiredDnsRecord[] }>;
  ensureTls(scope: DomainScope): Promise<void>;
  ensureRoute(scope: DomainScope): Promise<void>;
  observe(scope: DomainScope): Promise<DomainObserved | null>;
  retire(scope: DomainScope): Promise<void>;
  fence(scope: DomainScope): Promise<boolean>;
}
export class CustomDomainFailure extends Error {
  constructor(
    readonly code: DomainFailureCode,
    readonly effect: "none" | "partial" | "unknown",
    readonly fenced: boolean,
  ) {
    super(code);
  }
}
function exact(value: unknown, keys: readonly string[]): value is Document {
  return (
    object(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((k) => Object.hasOwn(value, k))
  );
}
export function validateWorkerCustomDomainSpec(
  spec: Document,
  privateNames: readonly string[],
  prior: Document | null,
): { spec: Document; references: Reference[]; initialOutput: Document } {
  if (
    privateNames.length ||
    !exact(spec, ["hostname", "worker"]) ||
    typeof spec.hostname !== "string" ||
    !exact(spec.worker, ["resourceUid"]) ||
    !identifier(spec.worker.resourceUid)
  )
    return invalidSpec();
  const normalized: DomainSpec = {
    hostname: normalizeHostname(spec.hostname),
    worker: { resourceUid: spec.worker.resourceUid },
  };
  if (prior && canonical(normalized) !== canonical(prior)) return invalidSpec();
  return {
    spec: normalized,
    initialOutput: output(normalized.hostname),
    references: [
      {
        uid: normalized.worker.resourceUid,
        forms: [MODULE_WORKER_FORM],
        busyWhenPending: true,
        ready: (r) =>
          r.phase === "idle" &&
          !!r.confirmed &&
          r.observed.ready === true &&
          typeof r.observed.activeDeploymentUid === "string",
      },
    ],
  };
}
const failureCodes = [
  "dependency_conflict",
  "handler_mismatch",
  "dns_verification_failed",
  "tls_unavailable",
  "route_unavailable",
  "retirement_failed",
  "backend_unavailable",
  "cleanup_failed",
] as const;
export const workerCustomDomainForm: Form = {
  form: WORKER_CUSTOM_DOMAIN_FORM,
  update: true,
  privateInputs: false,
  interfaces: [],
  listed: false,
  retainFailedReferences: true,
  failureCodes,
  acceptsFailureObservation: (job, failure, value) =>
    failure.effect === "none" &&
    failure.code === "dns_verification_failed" &&
    validDomainObserved(value.observed) &&
    value.observed.dnsControlVerified === false &&
    value.observed.tlsReady === false &&
    value.observed.activeDeploymentRouteReady === false &&
    canonical(value.output) ===
      canonical({
        hostname: (job.spec as DomainSpec).hostname,
        url: `https://${(job.spec as DomainSpec).hostname}/`,
      }),
  validate: validateWorkerCustomDomainSpec,
};
function validRecordName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 253 &&
    value.split(".").length >= 2 &&
    value
      .split(".")
      .every(
        (label) => label.length <= 63 && /^(?:[a-z0-9]|[a-z0-9_][a-z0-9_-]*[a-z0-9])$/.test(label),
      )
  );
}
function scalarCompare(a: string, b: string): number {
  const left = Array.from(a, (char) => char.codePointAt(0) as number);
  const right = Array.from(b, (char) => char.codePointAt(0) as number);
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    if (left[index] !== right[index]) return (left[index] as number) - (right[index] as number);
  }
  return left.length - right.length;
}
export function validDomainObserved(value: unknown): value is DomainObserved {
  if (
    !object(value) ||
    Object.keys(value).some(
      (k) =>
        ![
          "dnsControlVerified",
          "tlsReady",
          "activeDeploymentRouteReady",
          "requiredDnsRecords",
        ].includes(k),
    )
  )
    return false;
  for (const key of ["dnsControlVerified", "tlsReady", "activeDeploymentRouteReady"] as const)
    if (value[key] !== undefined && typeof value[key] !== "boolean") return false;
  if (value.requiredDnsRecords === undefined) return true;
  if (
    !Array.isArray(value.requiredDnsRecords) ||
    value.requiredDnsRecords.length < 1 ||
    value.requiredDnsRecords.length > 16
  )
    return false;
  let previous = "";
  for (const record of value.requiredDnsRecords) {
    if (
      !exact(record, ["type", "name", "value"]) ||
      !["TXT", "CNAME"].includes(record.type as string) ||
      !validRecordName(record.name) ||
      typeof record.value !== "string" ||
      !record.value.isWellFormed() ||
      Array.from(record.value).length < 1 ||
      Array.from(record.value).length > 1024 ||
      Array.from(record.value).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) ||
      (record.type === "CNAME" && !validRecordName(record.value))
    )
      return false;
    const key = `${record.type}\u0000${record.name}\u0000${record.value}`;
    if (scalarCompare(key, previous) <= 0) return false;
    previous = key;
  }
  return true;
}

type Reservation = { id: string; owner: ReservationOwner };
type Intent = {
  request: string;
  scope: DomainScope;
  reservation: Reservation;
  hadAttachment: boolean;
  result?: Evidence;
};
type Attachment = { scope: DomainScope; reservation: Reservation };
const INTENT = "custom-domain-intent",
  ATTACHMENT = "custom-domain-attachment";
const intentKey = (job: Job) => `${job.organization}:${job.operationId}`;
const attachmentKey = (organization: string, uid: string) => `${organization}:${uid}`;
const output = (hostname: string) => ({ hostname, url: `https://${hostname}/` });
const observation = (observed: DomainObserved, hostname: string, at: string): Observation => ({
  observed,
  output: output(hostname),
  observedAt: at,
});
const ownerOf = (scope: DomainScope): ReservationOwner => ({
  organization: scope.organization,
  operationId: scope.operationId,
  generation: scope.generation,
});
const scopeOf = (job: Job): DomainScope => ({
  organization: job.organization,
  resourceUid: job.resourceUid,
  operationId: job.operationId,
  generation: job.generation,
  hostname: (job.spec as DomainSpec).hostname,
  workerUid: (job.spec as DomainSpec).worker.resourceUid,
});

export type CustomDomainTargetOptions = {
  store: Store;
  reservationStore: DomainReservations;
  partition: string;
  authority: CustomDomainAuthority;
  now?: () => number;
};
export function createCustomDomainTarget(options: CustomDomainTargetOptions): Target {
  const { store, reservationStore, partition, authority } = options;
  const at = () => new Date((options.now ?? Date.now)()).toISOString();
  const run = <T>(tx: () => Transaction<T>) => store.transact(partition, tx);
  const prior = (job: Job) => run(() => get<Intent>(INTENT, intentKey(job)));
  async function finish(job: Job, result: Evidence): Promise<Evidence> {
    return run(function* () {
      const row = yield* get<Intent>(INTENT, intentKey(job));
      if (!row || row.request !== canonical(job)) throw new Error("Conflicting domain intent");
      if (row.result) return row.result;
      row.result = result;
      yield* put(INTENT, intentKey(job), row);
      if (result.status === "succeeded") {
        if (job.action === "delete")
          yield* remove(ATTACHMENT, attachmentKey(job.organization, job.resourceUid));
        else
          yield* put(ATTACHMENT, attachmentKey(job.organization, job.resourceUid), {
            scope: row.scope,
            reservation: row.reservation,
          } satisfies Attachment);
      } else if (result.status === "failed" && result.effect === "none" && !row.hadAttachment) {
        yield* remove(ATTACHMENT, attachmentKey(job.organization, job.resourceUid));
      }
      return result;
    });
  }
  async function failure(
    job: Job,
    code: DomainFailureCode,
    effect: "none" | "partial" | "unknown",
    fenced: boolean,
    observed?: DomainObserved,
  ): Promise<Evidence> {
    return fenced
      ? finish(job, {
          status: "failed",
          code,
          effect,
          fenced: true,
          ...(observed
            ? { observation: observation(observed, (job.spec as DomainSpec).hostname, at()) }
            : {}),
        })
      : { status: "unknown" };
  }
  return {
    async execute(job, inputs) {
      if (job.form !== WORKER_CUSTOM_DOMAIN_FORM || Object.keys(inputs).length)
        throw new Error("Invalid domain job");
      const spec = validateWorkerCustomDomainSpec(job.spec, [], null).spec as DomainSpec;
      const scope = scopeOf({ ...job, spec });
      const request = canonical(job);
      const oldIntent = await prior(job);
      if (oldIntent) {
        if (oldIntent.request !== request) throw new Error("Conflicting domain intent");
        return oldIntent.result ?? { status: "unknown" };
      }
      const old = await run(() =>
        get<Attachment>(ATTACHMENT, attachmentKey(job.organization, job.resourceUid)),
      );
      if (
        old &&
        (old.scope.hostname !== scope.hostname ||
          old.scope.workerUid !== scope.workerUid ||
          old.scope.organization !== scope.organization ||
          old.scope.generation >= scope.generation)
      )
        return { status: "failed", effect: "none", fenced: true, code: "dependency_conflict" };
      const reservation = old?.reservation ?? { id: job.operationId, owner: ownerOf(scope) };
      if (job.action === "create" || (job.action === "update" && !old)) {
        await reserveDomain(reservationStore, scope.hostname, reservation.id, reservation.owner);
        await pinDomain(reservationStore, scope.hostname, reservation.id, reservation.owner);
      }
      await run(function* () {
        if (yield* get(INTENT, intentKey(job))) throw new Error("Concurrent domain intent");
        yield* put(INTENT, intentKey(job), {
          request,
          scope,
          reservation,
          hadAttachment: !!old,
        } satisfies Intent);
        if (!old)
          yield* put(ATTACHMENT, attachmentKey(job.organization, job.resourceUid), {
            scope,
            reservation,
          } satisfies Attachment);
      });
      try {
        if (job.action !== "delete") {
          const deployment = await authority.httpDeployment(scope);
          if (deployment !== "ready")
            throw new CustomDomainFailure(
              deployment === "handler-mismatch" ? "handler_mismatch" : "dependency_conflict",
              "none",
              true,
            );
        }
        if (job.action === "delete") {
          if (old) {
            await authority.retire(scope);
          }
          const observed = await authority.observe(scope);
          if (
            observed !== null &&
            (observed.tlsReady !== false || observed.activeDeploymentRouteReady !== false)
          )
            return { status: "unknown" };
          return finish(job, {
            status: "succeeded",
            observation: observation({}, scope.hostname, at()),
          });
        }
        const proof = await authority.verifyDns(scope);
        const unverified: DomainObserved = {
          dnsControlVerified: false,
          tlsReady: false,
          activeDeploymentRouteReady: false,
          ...(proof.requiredDnsRecords ? { requiredDnsRecords: proof.requiredDnsRecords } : {}),
        };
        if (!validDomainObserved(unverified)) throw new Error("Invalid DNS evidence");
        if (!proof.verified) {
          const failed = await failure(job, "dns_verification_failed", "none", true, unverified);
          return failed;
        }
        await authority.ensureTls(scope);
        await authority.ensureRoute(scope);
        const observed = await authority.observe(scope);
        if (
          !observed ||
          !validDomainObserved(observed) ||
          observed.dnsControlVerified !== true ||
          observed.tlsReady !== true ||
          observed.activeDeploymentRouteReady !== true
        )
          return { status: "unknown" };
        await confirmDomain(reservationStore, scope.hostname, reservation.id, reservation.owner);
        return finish(job, {
          status: "succeeded",
          observation: observation(observed, scope.hostname, at()),
        });
      } catch (error) {
        if (error instanceof CustomDomainFailure) {
          if (!error.fenced) return { status: "unknown" };
          if (error.effect === "none" && !old) {
            try {
              const observed = await authority.observe(scope);
              if (
                observed &&
                (observed.tlsReady !== false || observed.activeDeploymentRouteReady !== false)
              )
                return { status: "unknown" };
            } catch {
              return { status: "unknown" };
            }
          }
          const failed = await failure(job, error.code, error.effect, true);
          return failed;
        }
        return { status: "unknown" };
      }
    },
    async reconcile(job) {
      const row = await prior(job);
      if (!row) return this.execute(job, {});
      if (row.request !== canonical(job)) return { status: "unknown" };
      if (row.result) return row.result;
      try {
        const observed = await authority.observe(row.scope);
        if (job.action === "delete") {
          if (
            observed !== null &&
            (observed.tlsReady !== false || observed.activeDeploymentRouteReady !== false)
          )
            return { status: "unknown" };
          return finish(job, {
            status: "succeeded",
            observation: observation({}, row.scope.hostname, at()),
          });
        }
        if (
          !observed ||
          !validDomainObserved(observed) ||
          observed.dnsControlVerified !== true ||
          observed.tlsReady !== true ||
          observed.activeDeploymentRouteReady !== true
        )
          return { status: "unknown" };
        await confirmDomain(
          reservationStore,
          row.scope.hostname,
          row.reservation.id,
          row.reservation.owner,
        );
        return finish(job, {
          status: "succeeded",
          observation: observation(observed, row.scope.hostname, at()),
        });
      } catch {
        return { status: "unknown" };
      }
    },
    async fence(job) {
      const row = await prior(job);
      if (!row) {
        // No intent means no external method has started. A terminal receipt
        // fences any execute that was still between reservation and intent.
        const scope = scopeOf(job);
        const old = await run(() =>
          get<Attachment>(ATTACHMENT, attachmentKey(job.organization, job.resourceUid)),
        );
        const reservation = old?.reservation ?? { id: job.operationId, owner: ownerOf(scope) };
        if (!old && job.action !== "delete") {
          await reserveDomain(reservationStore, scope.hostname, reservation.id, reservation.owner);
          await pinDomain(reservationStore, scope.hostname, reservation.id, reservation.owner);
        }
        const terminal: Evidence = {
          status: "failed",
          code: "backend_unavailable",
          effect: "none",
          fenced: true,
        };
        const result = await run(function* () {
          const current = yield* get<Intent>(INTENT, intentKey(job));
          if (current) return null;
          yield* put(INTENT, intentKey(job), {
            request: canonical(job),
            scope,
            reservation,
            hadAttachment: !!old,
            result: terminal,
          } satisfies Intent);
          return terminal;
        });
        if (!result) return this.fence!(job);
        return result;
      }
      if (row.request !== canonical(job)) return { status: "unknown" };
      if (row.result) return this.reconcile(job);
      const settled = await this.reconcile(job);
      if (settled.status !== "unknown") return settled;
      if (!(await authority.fence(row.scope))) return { status: "unknown" };
      return failure(job, "backend_unavailable", "unknown", true);
    },
    async observe(organization, resource: Resource) {
      const attachment = await run(() =>
        get<Attachment>(ATTACHMENT, attachmentKey(organization, resource.uid)),
      );
      const scope = attachment
        ? {
            ...attachment.scope,
            operationId: resource.lastOperation,
            generation: resource.generation,
          }
        : scopeOf({
            organization,
            resourceUid: resource.uid,
            operationId: resource.lastOperation,
            generation: resource.generation,
            form: resource.form,
            action: "update",
            spec: resource.spec,
          });
      if (scope.organization !== organization) throw new Error("Wrong domain owner");
      const observed = await authority.observe(scope);
      if (observed !== null && !validDomainObserved(observed))
        throw new Error("Invalid domain observation");
      return observation(
        observed ?? {
          dnsControlVerified: false,
          tlsReady: false,
          activeDeploymentRouteReady: false,
        },
        scope.hostname,
        at(),
      );
    },
  };
}
