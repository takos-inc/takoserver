import type { ServingCandidate, ServingLease } from "../billing/serving.ts";
import { publishServingCandidate, scheduledLease } from "./serving.ts";
import { sha256 } from "@noble/hashes/sha2.js";
import { canonical, type Document } from "../core/json.ts";
import type { Evidence, Job, Observation, Resource, Target } from "../core/model.ts";
import { normalizeHostname } from "../core/reservations.ts";
import { get, put, remove, type Store, type Transaction } from "../storage/transaction.ts";
import {
  AssetBundleError,
  stageAssetBundle,
  validateSpec,
  type AssetBundleStorage,
  type AssetSource,
  type VerifiedAssetManifest,
  type NotFoundHandling,
} from "./assets.ts";
import {
  validBundleMetadata,
  MODULE_WORKER_FORM,
  STATIC_ASSET_BUNDLE_FORM,
  WORKER_DEPLOYMENT_FORM,
  WORKER_ENDPOINT_FORM,
  WORKER_VERSION_FORM,
} from "./static-forms.ts";
import {
  WORKER_BUNDLE_FORM,
  stageWorkerBundle,
  validStoredWorkerManifest,
  verifyWorkerBundle,
  type VerifiedWorkerBundleManifest,
} from "./worker-bundle.ts";

import { approval, type Approval, type Preparation } from "./version-exports.ts";
import { fetchIdentity, type FetchPlan } from "./fetch-plan.ts";
import {
  beginRetirement,
  finishRetirement,
  inspectVersion,
  stageVersion,
  type VersionLifecycle,
} from "./version-lifecycle.ts";
import { validateVersionInputs } from "./version-inputs.ts";
import {
  beginDeploymentDeletion,
  nextDeploymentRetirementDueAt,
  reconcileDeploymentRetirements,
  recordRetirements,
  type RetirementOptions,
} from "./deployment-retirement.ts";
type Ref = { resourceUid: string };
type Version = {
  worker: Ref;
  assets: { runWorkerFirst: boolean; bundle: Ref; notFoundHandling: NotFoundHandling };
};
type Deployment = { worker: Ref; versions: { workerVersion: Ref; weight: number }[] };
type Selection = Ref & { weight: number };
type CheckedApproval = Approval & { plan?: FetchPlan };
type Receipt = { request: string; result: Evidence };
import {
  ACTIVE,
  INSTALLED,
  ROUTES,
  existing,
  type Active,
  type Installed,
  type Route,
} from "./selector-state.ts";
export type StaticPlane = {
  // Dedicated selector/target store. No management Store or Host is required for dispatch.
  selector: Store;
  partition: string;
  storage: AssetBundleStorage;
  now?: () => number;
};
export type StaticTargetOptions = StaticPlane & {
  organization: string;
  source: AssetSource;
  // Optional operator lookup for a previously staged bundle. Authenticate the
  // owner's reference and verify the stored bytes before returning metadata.
  resolveBundle?: (
    organization: string,
    uid: string,
    sha256: string,
  ) => Promise<VerifiedAssetManifest | null>;
  // Selector-only mode. The authorized organization has already staged the
  // code. Reopen verified bytes from shared Host storage, never an origin.
  authorizeStoredWorkerBundle?: (
    organization: string,
    uid: string,
    sha256: string,
  ) => Promise<boolean>;
  suffix: string;
  // The operator must verify actual TLS coverage and ingress ownership.
  ready: (hostname: string) => Promise<boolean>;
  // Persist this policy with every active selection.
  requireServingLease?: boolean;
  // An exact claimed deployment can switch its authorization with its versions.
  prepareServing?: (job: Job) => Promise<ServingCandidate | null>;
  // Opt in only together with the management Form retirement decorator.
  retirement?: RetirementOptions;
};
const RECEIPT = "static-receipts",
  RECHECK_FAILED = "worker-bundle-recheck-failed",
  GENERATION = "static-generation";
const denied: Evidence = { status: "failed", fenced: true, effect: "none" };

function* receipt(job: Job): Transaction<Evidence | null> {
  const row = yield* get<Receipt>(RECEIPT, job.operationId);
  if (row && row.request !== canonical(job)) throw new Error("Conflicting target receipt");
  return row?.result ?? null;
}
function* record(job: Job, result: Evidence): Transaction<Evidence> {
  const prior = yield* receipt(job);
  if (prior) return prior;
  const latest = (yield* get<number>(GENERATION, job.resourceUid)) ?? 0;
  if (job.generation > latest) yield* put(GENERATION, job.resourceUid, job.generation);
  yield* put(RECEIPT, job.operationId, { request: canonical(job), result } satisfies Receipt);
  return result;
}
function* observation(r: Installed, at: string): Transaction<Observation> {
  if (r.form === MODULE_WORKER_FORM) {
    const active = yield* get<Active>(ACTIVE, r.uid);
    return {
      observed: { activeDeploymentUid: active?.uid ?? null, ready: !!active },
      output: {},
      observedAt: at,
    };
  }
  if (r.form === WORKER_DEPLOYMENT_FORM) {
    const worker = (r.spec.worker as Ref).resourceUid;
    const active = yield* get<Active>(ACTIVE, worker);
    if (!active || active.uid !== r.uid || active.organization !== r.organization)
      return {
        observed: { active: false, ready: false, selectedVersions: [] },
        output: {},
        observedAt: at,
      };
  }
  return { ...r.observation, observedAt: at };
}
function* install(
  job: Job,
  at: string,
  manifest?: VerifiedAssetManifest,
  hostname?: string,
  approvals?: ReadonlyMap<string, CheckedApproval>,
  requireLease = false,
  candidate?: ServingCandidate,
  retirement = false,
): Transaction<Evidence> {
  const prior = yield* receipt(job);
  if (prior) return prior;
  const { resourceUid: uid, form, generation, spec } = job;
  if (((yield* get<number>(GENERATION, uid)) ?? 0) >= generation) return yield* record(job, denied);
  const installed = yield* get<Installed>(INSTALLED, uid);
  if (installed && (installed.form !== form || installed.organization !== job.organization))
    return yield* record(job, denied);
  // Inspection and lease preparation can both yield to a Version DELETE.
  // Recheck its intent in the same transaction that changes the selection.
  if (approvals) {
    for (const { plan } of approvals.values()) {
      if (plan && !(yield* inspectVersion(plan))) return yield* record(job, denied);
    }
  }
  const old = yield* existing(uid, form);
  if (job.action === "delete") {
    if (old?.form === WORKER_ENDPOINT_FORM) {
      const host = old.observation.output.hostname as string;
      if ((yield* get<Route>(ROUTES, host))?.uid === uid) yield* remove(ROUTES, host);
    }
    if (old?.form === WORKER_DEPLOYMENT_FORM) {
      const worker = (old.spec.worker as Ref).resourceUid;
      if ((yield* get<Active>(ACTIVE, worker))?.uid === uid) yield* remove(ACTIVE, worker);
    }
    if (form === WORKER_BUNDLE_FORM) yield* remove(RECHECK_FAILED, uid);
    yield* remove(INSTALLED, uid);
    return yield* record(job, {
      status: "succeeded",
      observation: { observed: {}, output: {}, observedAt: at },
    });
  }
  const r: Installed = {
    organization: job.organization,
    uid,
    generation,
    form,
    spec,
    observation: { observed: {}, output: {}, observedAt: at },
  };
  switch (form) {
    case MODULE_WORKER_FORM:
      r.observation = yield* observation(r, at);
      break;
    case STATIC_ASSET_BUNDLE_FORM:
    case WORKER_BUNDLE_FORM:
      if (!manifest) return yield* record(job, denied);
      r.observation.observed = manifest;
      if (form === WORKER_BUNDLE_FORM) yield* remove(RECHECK_FAILED, uid);
      break;
    case WORKER_VERSION_FORM: {
      const version = spec as Version;
      if (
        !(yield* existing(version.worker.resourceUid, MODULE_WORKER_FORM, job.organization)) ||
        (old && canonical(old.spec) !== canonical(spec))
      )
        return yield* record(job, denied);
      if (version.assets) {
        const asset = yield* existing(
          version.assets.bundle.resourceUid,
          STATIC_ASSET_BUNDLE_FORM,
          job.organization,
        );
        if (
          !asset ||
          !validBundleMetadata(
            asset.spec,
            asset.observation.observed,
            version.assets.notFoundHandling === "single_page_application",
          )
        )
          return yield* record(job, denied);
      }
      if (Object.hasOwn(spec, "bundle")) {
        const approved = approvals?.get(uid);
        if (!approved) return yield* record(job, denied);
        const bundle = yield* existing(
          approved.identity.bundleUid,
          WORKER_BUNDLE_FORM,
          job.organization,
        );
        if (
          !bundle ||
          bundle.observation.observed.manifestSha256 !== approved.identity.manifestSha256
        )
          return yield* record(job, denied);
        if (
          old &&
          (old.executable?.fingerprint !== approved.identity.fingerprint ||
            canonical(old.exports ?? null) !== canonical(approved.exports ?? null))
        )
          return yield* record(job, denied);
        r.executable = approved.identity;
        if (approved.exports) r.exports = approved.exports;
        r.observation.observed = { ready: true, resolvedBindings: true, bundleVerified: true };
      } else {
        if (!version.assets) return yield* record(job, denied);
        r.observation.observed = { ready: true, resolvedBindings: true };
      }
      break;
    }
    case WORKER_DEPLOYMENT_FORM: {
      const { worker, versions } = spec as Deployment;
      const active = yield* get<Active>(ACTIVE, worker.resourceUid);
      if (active && (active.uid !== uid || active.organization !== job.organization))
        return yield* record(job, denied);
      const selectedVersions: Selection[] = [];
      for (const { workerVersion, weight } of versions) {
        const version = yield* existing(
          workerVersion.resourceUid,
          WORKER_VERSION_FORM,
          job.organization,
        );
        if (!version || (version.spec as Version).worker.resourceUid !== worker.resourceUid)
          return yield* record(job, denied);
        if (
          version.executable &&
          (approvals?.get(version.uid)?.identity.fingerprint !== version.executable.fingerprint ||
            canonical(approvals?.get(version.uid)?.exports ?? null) !==
              canonical(version.exports ?? null))
        )
          return yield* record(job, denied);
        selectedVersions.push({ resourceUid: version.uid, weight });
      }
      if (!versions.length || versions.reduce((sum, v) => sum + v.weight, 0) !== 10000)
        return yield* record(job, denied);
      if (active?.paid && active.paid.organization !== job.organization)
        return yield* record(job, denied);
      if (active?.paid?.atomic && !candidate) return yield* record(job, denied);
      if (
        candidate &&
        !(yield* publishServingCandidate(
          candidate,
          {
            organization: job.organization,
            workerUid: worker.resourceUid,
            deploymentUid: uid,
            generation,
            operationId: job.operationId,
          },
          Date.parse(at),
        ))
      )
        return yield* record(job, denied);
      if (retirement && old) {
        const previous: Active = active ?? {
          organization: job.organization,
          uid,
          versions: (old.spec as Deployment).versions.map(({ workerVersion, weight }) => ({
            resourceUid: workerVersion.resourceUid,
            weight,
          })),
        };
        yield* recordRetirements(
          job.organization,
          uid,
          worker.resourceUid,
          previous,
          old.generation,
          new Set(selectedVersions.map((v) => v.resourceUid)),
          Date.parse(at),
        );
      }
      const paid =
        active?.paid || requireLease || candidate
          ? { organization: job.organization, generation, atomic: !!candidate }
          : undefined;
      yield* put(ACTIVE, worker.resourceUid, {
        organization: job.organization,
        uid,
        versions: selectedVersions,
        paid,
      } satisfies Active);
      r.observation.observed = { active: true, ready: true, selectedVersions };
      break;
    }
    case WORKER_ENDPOINT_FORM: {
      const worker = (spec.worker as Ref).resourceUid;
      if (!hostname || (yield* get<Active>(ACTIVE, worker))?.organization !== job.organization)
        return yield* record(job, denied);
      const route = yield* get<Route>(ROUTES, hostname);
      if ((route && route.uid !== uid) || (old && old.observation.output.hostname !== hostname))
        return yield* record(job, denied);
      yield* put(ROUTES, hostname, { uid, worker } satisfies Route);
      r.observation.output = { hostname, url: `https://${hostname}/` };
      r.observation.observed = { tlsReady: true, activeDeploymentRouteReady: true };
      break;
    }
    default:
      throw new Error("Unsupported execution form");
  }
  yield* put(INSTALLED, uid, r);
  return yield* record(job, {
    status: "succeeded",
    observation: r.observation,
    ...(r.exports ? { receipt: r.exports } : {}),
  });
}
function digestString(data: Uint8Array): string {
  return Array.from(data, (b) => b.toString(16).padStart(2, "0")).join("");
}
/** Internal route identity shared by the issuing target and its directory.
 * A generated hostname is an address only; activation requires an exact
 * successful endpoint receipt. Deletion can recompute it after output loss.
 */
export function staticEndpointHostname(organization: string, uid: string, suffix: string): string {
  const key = sha256(new TextEncoder().encode(canonical([organization, uid])));
  return normalizeHostname(`app-${digestString(key).slice(0, 40)}.${normalizeHostname(suffix)}`);
}

async function intact(manifest: VerifiedAssetManifest, storage: AssetBundleStorage) {
  // R2 and file storage can validate the entire bundle in one pass. Opening
  // each file individually also re-reads and re-parses the whole manifest.
  if (storage.openManifest) {
    const stored = await storage.openManifest(manifest.manifestSha256);
    return stored !== null && canonical(stored) === canonical(manifest);
  }
  for (const digest of [manifest.manifestSha256, ...manifest.files.map((file) => file.sha256)]) {
    const stream = await storage.openBlob(digest, manifest.manifestSha256);
    if (!stream) return false;
    const hash = sha256.create();
    const reader = stream.getReader();
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        hash.update(part.value);
      }
    } finally {
      reader.releaseLock();
    }
    if (digestString(hash.digest()) !== digest) return false;
  }
  return true;
}

/** Internal renewal hint only. An expired grant must never authorize application traffic. */
export function readServingSchedule({
  selector,
  partition,
  organization,
  workerUid,
}: Pick<StaticTargetOptions, "selector" | "partition" | "organization"> & {
  workerUid: string;
}): Promise<ServingLease | null> {
  return selector.transact(partition, function* () {
    const active = yield* get<Active>(ACTIVE, workerUid);
    if (!active?.paid || active.paid.organization !== organization) return null;
    return yield* scheduledLease(organization, workerUid, active.uid, active.paid.generation);
  });
}

export type StaticTarget = Target & {
  reconcileRetirements(now?: number, deploymentUid?: string): Promise<boolean>;
  nextRetirementDueAt(deploymentUid?: string): Promise<number | null>;
};

export function createStaticTarget(options: StaticTargetOptions): StaticTarget {
  return createSelectorTarget(options);
}
export function createSelectorTarget(
  options: StaticTargetOptions,
  prepared?: (plan: FetchPlan) => Promise<Preparation>,
  lifecycle?: VersionLifecycle,
): StaticTarget {
  const { selector, partition, organization, storage } = options;
  const suffix = normalizeHostname(options.suffix);
  const at = () => new Date((options.now ?? Date.now)()).toISOString();
  function run<T>(owner: string, tx: () => Transaction<T>) {
    if (owner !== organization) throw new Error("Invalid execution partition");
    return selector.transact(partition, tx);
  }
  async function approve(
    uid: string,
    spec: Document,
    staging?: { job: Job; inputs: Record<string, string> },
  ) {
    if (!prepared) return null;
    const bundleUid = (spec.bundle as Ref).resourceUid;
    const bundle = await run(organization, () =>
      existing(bundleUid, WORKER_BUNDLE_FORM, organization),
    );
    if (!bundle) return null;
    const manifest = await verifyWorkerBundle(
      bundle.observation.observed as VerifiedWorkerBundleManifest,
      storage,
    );
    if (!manifest) return null;
    const identity = fetchIdentity(organization, uid, spec, manifest.manifestSha256);
    const plan = { ...identity, spec: structuredClone(spec) };
    const sensitive =
      Array.isArray(spec.requiredSensitiveVars) && spec.requiredSensitiveVars.length > 0;
    if (sensitive && !lifecycle?.inputs) return null;
    if (lifecycle) {
      const admitted = await run(organization, function* () {
        if (!staging) return yield* inspectVersion(plan);
        const current = (yield* get<number>(GENERATION, uid)) ?? 0;
        if (current >= staging.job.generation || (yield* receipt(staging.job))) return false;
        return yield* stageVersion(plan);
      });
      if (!admitted) return null;
      if (sensitive && lifecycle.inputs) {
        if (staging) await lifecycle.inputs.seal(plan, staging.inputs);
        if (!(await lifecycle.inputs.ready(plan))) return null;
      }
    }
    const result = await (lifecycle && !staging ? lifecycle.inspect(plan) : prepared(plan));
    const approved = approval(identity, spec, result);
    return approved && lifecycle ? { ...approved, plan } : approved;
  }
  async function retire(
    job: Job,
    mode: "execute" | "fence" | "reconcile",
  ): Promise<Evidence | null> {
    if (
      !lifecycle ||
      job.form !== WORKER_VERSION_FORM ||
      job.action !== "delete" ||
      !Object.hasOwn(job.spec, "bundle")
    )
      return null;
    const check = await run(job.organization, function* () {
      const prior = yield* receipt(job);
      if (prior) return { prior };
      const latest = (yield* get<number>(GENERATION, job.resourceUid)) ?? 0;
      const stored = yield* get<Installed>(INSTALLED, job.resourceUid);
      if (
        latest >= job.generation ||
        (stored && (stored.form !== job.form || stored.organization !== job.organization))
      )
        return { prior: yield* record(job, denied) };
      const intent = yield* beginRetirement(job, mode !== "execute");
      if (intent === "selected" || (!intent && mode === "fence"))
        return { prior: yield* record(job, denied) };
      return { intent };
    });
    if (check.prior) return check.prior;
    if (!check.intent) return { status: "unknown" };
    const { plan } = check.intent;
    if (plan && (await lifecycle.retire(plan)) !== true) return { status: "unknown" };
    if (Array.isArray(job.spec.requiredSensitiveVars) && job.spec.requiredSensitiveVars.length) {
      if (!lifecycle.inputs) return { status: "unknown" };
      await lifecycle.inputs.retire(job.organization, job.resourceUid);
    }
    return run(job.organization, function* () {
      const prior = yield* receipt(job);
      if (prior) return prior;
      yield* finishRetirement(job);
      return yield* install(job, at());
    });
  }
  async function retireDeployment(job: Job): Promise<Evidence> {
    const prior = await run(job.organization, () => receipt(job));
    if (prior) return prior;
    const begun = await run(job.organization, () => beginDeploymentDeletion(job, Date.parse(at())));
    if (!begun) return run(job.organization, () => record(job, denied));
    if (!options.retirement) return { status: "unknown" };
    const proven = await reconcileDeploymentRetirements(
      selector,
      partition,
      job.organization,
      job.resourceUid,
      options.retirement,
      (options.now ?? Date.now)(),
    );
    if (!proven) return { status: "unknown" };
    return run(job.organization, () => install(job, at()));
  }
  return {
    async execute(job, inputs) {
      if (job.form === WORKER_VERSION_FORM && job.action !== "delete")
        validateVersionInputs(job.spec, inputs);
      else if (Object.keys(inputs).length) throw new Error("Unexpected private inputs");
      const prior = await run(job.organization, () => receipt(job));
      if (prior) return prior;
      const preflight = await run(job.organization, function* () {
        const latest = (yield* get<number>(GENERATION, job.resourceUid)) ?? 0;
        const current = yield* get<Installed>(INSTALLED, job.resourceUid);
        return (
          latest < job.generation &&
          (!current || (current.form === job.form && current.organization === job.organization))
        );
      });
      if (!preflight) return run(job.organization, () => record(job, denied));
      if (options.retirement && job.form === WORKER_DEPLOYMENT_FORM && job.action === "delete")
        return retireDeployment(job);
      if (job.form === WORKER_VERSION_FORM && job.action === "delete") {
        const retired = await retire(job, "execute");
        if (retired) return retired;
        if (Array.isArray(job.spec.requiredSensitiveVars) && job.spec.requiredSensitiveVars.length)
          return { status: "unknown" };
      }
      let manifest: VerifiedAssetManifest | undefined;
      let hostname: string | undefined;
      if (
        job.action !== "delete" &&
        (job.form === STATIC_ASSET_BUNDLE_FORM || job.form === WORKER_BUNDLE_FORM)
      ) {
        const old = await run(job.organization, () => existing(job.resourceUid, job.form));
        if (job.form === WORKER_BUNDLE_FORM && options.authorizeStoredWorkerBundle) {
          const { expectedSha256 } = validateSpec(job.spec);
          if (
            (old && canonical(old.spec) !== canonical(job.spec)) ||
            (await options.authorizeStoredWorkerBundle(
              job.organization,
              job.resourceUid,
              expectedSha256,
            )) !== true
          )
            return run(job.organization, () => record(job, denied));
          if (!storage.openManifest) throw new AssetBundleError("backend_unavailable");
          const verified = await storage.openManifest(expectedSha256);
          if (!validStoredWorkerManifest(verified))
            return run(job.organization, () => record(job, denied));
          const { entrypoint: _entrypoint, ...metadata } = verified;
          if (!validBundleMetadata(job.spec, metadata, false))
            return run(job.organization, () => record(job, denied));
          manifest = verified;
        } else if (old && job.form === WORKER_BUNDLE_FORM) {
          if (canonical(old.spec) !== canonical(job.spec))
            return run(job.organization, () => record(job, denied));
          const failedRecheck = await run(job.organization, () =>
            get<{
              generation: number;
              spec: string;
            }>(RECHECK_FAILED, job.resourceUid),
          );
          if (
            job.action === "update" &&
            failedRecheck?.generation === job.generation - 1 &&
            failedRecheck.spec === canonical(job.spec)
          ) {
            try {
              manifest = await stageWorkerBundle(job.spec, options);
            } catch (error) {
              if (!(error instanceof AssetBundleError) || error.code === "backend_unavailable")
                throw error;
              return run(job.organization, () => record(job, denied));
            }
          } else {
            const observed = old.observation.observed as VerifiedWorkerBundleManifest;
            const verified = await verifyWorkerBundle(observed, storage);
            if (!verified)
              return run(job.organization, function* () {
                const prior = yield* receipt(job);
                if (prior) return prior;
                yield* put(RECHECK_FAILED, job.resourceUid, {
                  generation: job.generation,
                  spec: canonical(job.spec),
                });
                return yield* record(job, denied);
              });
            manifest = verified;
          }
        } else if (old) {
          manifest = old.observation.observed as VerifiedAssetManifest;
          if (!(await intact(manifest, storage)))
            return run(job.organization, () => record(job, denied));
        } else if (job.form === WORKER_BUNDLE_FORM) {
          try {
            manifest = await stageWorkerBundle(job.spec, options);
          } catch (error) {
            if (!(error instanceof AssetBundleError) || error.code === "backend_unavailable")
              throw error;
            return run(job.organization, () => record(job, denied));
          }
        } else if (options.resolveBundle) {
          const digest = (job.spec.artifact as Document | undefined)?.sha256;
          if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest))
            return run(job.organization, () => record(job, denied));
          const resolved = await options.resolveBundle(job.organization, job.resourceUid, digest);
          if (!resolved || !validBundleMetadata(job.spec, resolved, false))
            return run(job.organization, () => record(job, denied));
          manifest = resolved;
        } else {
          try {
            manifest = await stageAssetBundle(job.spec, options);
          } catch (error) {
            if (!(error instanceof AssetBundleError) || error.code === "backend_unavailable")
              throw error;
            return run(job.organization, () => record(job, denied));
          }
        }
      }
      if (job.action !== "delete" && job.form === WORKER_ENDPOINT_FORM) {
        hostname = staticEndpointHostname(organization, job.resourceUid, suffix);
        if (!(await options.ready(hostname)))
          return run(job.organization, () => record(job, denied));
      }
      const approvals = new Map<string, CheckedApproval>();
      if (
        job.action !== "delete" &&
        job.form === WORKER_VERSION_FORM &&
        Object.hasOwn(job.spec, "bundle")
      ) {
        const identity = await approve(job.resourceUid, job.spec, { job, inputs });
        if (!identity) return run(job.organization, () => record(job, denied));
        approvals.set(job.resourceUid, identity);
      }
      if (job.action !== "delete" && job.form === WORKER_DEPLOYMENT_FORM && prepared) {
        for (const { workerVersion } of (job.spec as Deployment).versions) {
          const version = await run(job.organization, () =>
            existing(workerVersion.resourceUid, WORKER_VERSION_FORM, job.organization),
          );
          if (!version?.executable) continue;
          const candidate = await approve(version.uid, version.spec);
          if (!candidate || candidate.identity.fingerprint !== version.executable.fingerprint)
            return run(job.organization, () => record(job, denied));
          approvals.set(version.uid, candidate);
        }
      }
      let candidate: ServingCandidate | undefined;
      if (
        job.action !== "delete" &&
        job.form === WORKER_DEPLOYMENT_FORM &&
        options.prepareServing
      ) {
        const grant = await options.prepareServing(structuredClone(job));
        if (!grant) return run(job.organization, () => record(job, denied));
        candidate = structuredClone(grant);
      }
      return run(job.organization, () =>
        install(
          job,
          at(),
          manifest,
          hostname,
          approvals,
          options.requireServingLease,
          candidate,
          !!options.retirement,
        ),
      );
    },
    async reconcile(job) {
      if (options.retirement && job.form === WORKER_DEPLOYMENT_FORM && job.action === "delete")
        return retireDeployment(job);
      return (
        (await retire(job, "reconcile")) ??
        (await run(job.organization, () => receipt(job))) ?? { status: "unknown" }
      );
    },
    async fence(job) {
      if (options.retirement && job.form === WORKER_DEPLOYMENT_FORM && job.action === "delete")
        return retireDeployment(job);
      const retired = await retire(job, "fence");
      if (retired) return retired;
      // The selector is the only publication point. An in-flight stage cannot publish through a fence.
      return run(job.organization, () =>
        record(job, { status: "failed", effect: "unknown", fenced: true }),
      );
    },
    async observe(owner, r: Resource) {
      const value = await run(owner, function* () {
        const current = yield* existing(r.uid, r.form, owner);
        if (current) return yield* observation(current, at());
        return { observed: {}, output: r.output, observedAt: at() };
      });
      if (
        r.form === STATIC_ASSET_BUNDLE_FORM &&
        value.observed.files &&
        !(await intact(value.observed as VerifiedAssetManifest, storage))
      )
        value.observed = {};
      if (r.form === WORKER_BUNDLE_FORM && value.observed.files) {
        const verified = await verifyWorkerBundle(
          value.observed as VerifiedWorkerBundleManifest,
          storage,
        );
        value.observed = verified ?? {};
      }
      if (
        r.form === WORKER_VERSION_FORM &&
        Object.hasOwn(r.spec, "bundle") &&
        value.observed.bundleVerified === true
      ) {
        const checked = await approve(r.uid, r.spec);
        const installed = await run(owner, () => existing(r.uid, r.form, owner));
        if (
          !checked ||
          installed?.executable?.fingerprint !== checked.identity.fingerprint ||
          canonical(installed.exports ?? null) !== canonical(checked.exports ?? null)
        )
          value.observed = { ready: false, resolvedBindings: false, bundleVerified: false };
      }
      if (r.form === WORKER_ENDPOINT_FORM && typeof value.output.hostname === "string") {
        const enabled = value.observed.activeDeploymentRouteReady === true;
        value.observed = {
          tlsReady: await options.ready(value.output.hostname),
          activeDeploymentRouteReady: enabled,
        };
      }
      return value;
    },
    async reconcileRetirements(now?: number, deploymentUid?: string): Promise<boolean> {
      const atNow = now ?? (options.now ?? Date.now)();
      if (!Number.isFinite(atNow)) throw new TypeError("Invalid retirement clock");
      if (!options.retirement)
        return (
          (await nextDeploymentRetirementDueAt(
            selector,
            partition,
            organization,
            deploymentUid ?? null,
          )) === null
        );
      return reconcileDeploymentRetirements(
        selector,
        partition,
        organization,
        deploymentUid ?? null,
        options.retirement,
        atNow,
      );
    },
    async nextRetirementDueAt(deploymentUid?: string): Promise<number | null> {
      return nextDeploymentRetirementDueAt(
        selector,
        partition,
        organization,
        deploymentUid ?? null,
      );
    },
  };
}

export { applicationIngress, staticIngress, selectStaticAsset } from "./ingress.ts";
