import { canonical, identifier } from "../core/json.ts";
import { normalizeHostname } from "../core/reservations.ts";
import { get, put, remove, type Transaction } from "../storage/transaction.ts";
import {
  type DomainScope,
  type CustomDomainAuthority,
  type DomainObserved,
  CustomDomainFailure,
} from "./custom-domain.ts";
import { ACTIVE, ROUTES, existing, type Active, type Route } from "./selector-state.ts";
import { WORKER_DEPLOYMENT_FORM, WORKER_VERSION_FORM } from "./static-forms.ts";
import type { StaticPlane } from "./static-runtime.ts";

type CertificateProof = {
  organization: string;
  hostname: string;
  resourceUid: string;
  workerUid: string;
  dnsControlVerified: boolean;
  tlsReady: boolean;
  validUntil: number;
  requiredDnsRecords?: DomainObserved["requiredDnsRecords"];
};
// Only a trusted operator can implement this port. TLS issue/retire must
// enforce the operation/generation fence across crashes at the provider.
export type CertificateAuthority = Pick<
  CustomDomainAuthority,
  "verifyDns" | "ensureTls" | "retire" | "fence"
> & {
  inspect(scope: DomainScope): Promise<CertificateProof | null>;
};
type DomainOptions = Pick<StaticPlane, "selector" | "partition" | "now"> & {
  organization: string;
  endpointSuffix: string;
  certificates: CertificateAuthority;
};
const OWNERS = "custom-domain-selector";
type Entry = { scope: DomainScope; phase: "verified" | "routed" | "retired" | "fenced" };
const sameAttachment = (left: CertificateProof | DomainScope, right: DomainScope) =>
  left.hostname === right.hostname &&
  left.workerUid === right.workerUid &&
  left.organization === right.organization &&
  left.resourceUid === right.resourceUid;

function* httpDeployment(
  scope: DomainScope,
): Transaction<"ready" | "missing" | "handler-mismatch"> {
  const active = yield* get<Active>(ACTIVE, scope.workerUid);
  if (!active?.paid || active.paid.organization !== scope.organization || !active.versions.length)
    return "missing";
  const deployment = yield* existing(active.uid, WORKER_DEPLOYMENT_FORM);
  if (!deployment || deployment.generation !== active.paid.generation) return "missing";
  for (const version of active.versions) {
    const installed = yield* existing(version.resourceUid, WORKER_VERSION_FORM);
    if (
      !installed ||
      !(
        installed.spec.assets ||
        (installed.executable?.organization === scope.organization &&
          installed.executable.workerUid === scope.workerUid &&
          Array.isArray(installed.spec.handlers) &&
          installed.spec.handlers.includes("fetch"))
      )
    )
      return "handler-mismatch";
  }
  return "ready";
}

export function selectorDomainAuthority(options: DomainOptions): CustomDomainAuthority {
  const { selector, partition, organization, certificates, now = Date.now } = options;
  const suffix = normalizeHostname(options.endpointSuffix);
  function check(scope: DomainScope) {
    if (
      organization !== scope.organization ||
      !identifier(organization) ||
      !identifier(scope.resourceUid) ||
      !identifier(scope.operationId) ||
      !identifier(scope.workerUid) ||
      !Number.isSafeInteger(scope.generation) ||
      scope.generation < 1 ||
      normalizeHostname(scope.hostname) !== scope.hostname ||
      scope.hostname === suffix ||
      scope.hostname.endsWith("." + suffix)
    )
      throw new CustomDomainFailure("dependency_conflict", "none", true);
  }
  function run<T>(scope: DomainScope, tx: () => Transaction<T>) {
    check(scope);
    return selector.transact(partition, tx);
  }
  async function inspect(scope: DomainScope) {
    check(scope);
    const proof = await certificates.inspect(scope);
    if (
      proof !== null &&
      (!sameAttachment(proof, scope) ||
        !Number.isSafeInteger(proof.validUntil) ||
        typeof proof.dnsControlVerified !== "boolean" ||
        typeof proof.tlsReady !== "boolean")
    )
      throw new Error("Unusable certificate evidence");
    return proof;
  }
  function* current(scope: DomainScope): Transaction<Entry | null> {
    const prior = yield* get<Entry>(OWNERS, scope.resourceUid);
    if (
      prior &&
      (!sameAttachment(prior.scope, scope) ||
        prior.scope.generation > scope.generation ||
        (prior.scope.generation === scope.generation &&
          prior.scope.operationId !== scope.operationId))
    )
      throw new Error("Obsolete domain operation");
    return prior;
  }
  function* verified(scope: DomainScope): Transaction<void> {
    const state = yield* current(scope);
    if (
      !state ||
      canonical(state.scope) !== canonical(scope) ||
      !["verified", "routed"].includes(state.phase)
    )
      throw new Error("Missing DNS authorization");
  }
  async function detach(scope: DomainScope, phase: "retired" | "fenced") {
    await run(scope, function* () {
      const prior = yield* current(scope);
      const route = yield* get<Route>(ROUTES, scope.hostname);
      if (
        route &&
        route.uid === scope.resourceUid &&
        route.worker === scope.workerUid &&
        route.domain?.organization === organization
      )
        yield* remove(ROUTES, scope.hostname);
      if (prior?.phase !== "retired")
        yield* put(OWNERS, scope.resourceUid, { scope, phase } satisfies Entry);
    });
  }
  return {
    httpDeployment: (scope) => run(scope, () => httpDeployment(scope)),
    async verifyDns(scope) {
      check(scope);
      const result = await certificates.verifyDns(scope);
      if (result.verified === true)
        await run(scope, function* () {
          const prior = yield* current(scope);
          if (
            prior?.phase === "retired" ||
            (prior?.phase === "fenced" && prior.scope.generation === scope.generation)
          )
            throw new Error("Closed domain authority");
          yield* put(OWNERS, scope.resourceUid, { scope, phase: "verified" } satisfies Entry);
        });
      return result;
    },
    async ensureTls(scope) {
      await run(scope, () => verified(scope));
      await certificates.ensureTls(scope);
    },
    async ensureRoute(scope) {
      const proof = await inspect(scope);
      await run(scope, function* () {
        yield* verified(scope);
        if (
          !proof?.dnsControlVerified ||
          !proof.tlsReady ||
          !Number.isSafeInteger(now()) ||
          proof.validUntil <= now()
        )
          throw new Error("Missing current certificate");
        if ((yield* httpDeployment(scope)) !== "ready") throw new Error("Deployment not ready");
        const route = yield* get<Route>(ROUTES, scope.hostname);
        if (
          route &&
          (route.uid !== scope.resourceUid ||
            route.worker !== scope.workerUid ||
            route.domain?.organization !== organization)
        )
          throw new Error("Route conflict");
        yield* put(ROUTES, scope.hostname, {
          uid: scope.resourceUid,
          worker: scope.workerUid,
          domain: { organization, validUntil: proof.validUntil },
        } satisfies Route);
        yield* put(OWNERS, scope.resourceUid, { scope, phase: "routed" } satisfies Entry);
      });
    },
    async observe(scope) {
      const proof = await inspect(scope);
      return run(scope, function* () {
        const route = yield* get<Route>(ROUTES, scope.hostname);
        const attached =
          route?.uid === scope.resourceUid &&
          route.worker === scope.workerUid &&
          route.domain?.organization === organization;
        if (!proof && !attached) return null;
        const tlsReady = !!proof?.tlsReady && proof.validUntil > now();
        // Never mistake an expired or temporarily inaccessible certificate for
        // a proven absence when retiring an attachment.
        if (!proof && attached) throw new Error("Route without certificate");
        const owner = yield* get<Entry>(OWNERS, scope.resourceUid);
        if (
          (owner?.phase === "retired" || owner?.phase === "fenced") &&
          (proof?.tlsReady || attached)
        )
          throw new Error("Retirement not confirmed");
        return {
          dnsControlVerified: proof?.dnsControlVerified === true,
          tlsReady,
          activeDeploymentRouteReady:
            !!attached &&
            tlsReady &&
            route!.domain!.validUntil > now() &&
            (yield* httpDeployment(scope)) === "ready",
          ...(proof?.requiredDnsRecords ? { requiredDnsRecords: proof.requiredDnsRecords } : {}),
        };
      });
    },
    async retire(scope) {
      await detach(scope, "retired");
      await certificates.retire(scope);
    },
    async fence(scope) {
      await detach(scope, "fenced");
      return certificates.fence(scope);
    },
  };
}
