import { canonical, type Document, identifier } from "../core/json.ts";
import type { Evidence, Job, Observation, Resource, Target } from "../core/model.ts";
import { get, put, type Store, type Transaction } from "../storage/transaction.ts";
import { CONTAINER_FORM, type ContainerSpec, normalizeContainerSpec } from "./container-form.ts";
import {
  activeContainerGenerationsTx,
  type ContainerAllocation,
  type ContainerMeterPolicy,
  type ContainerMeterReading,
  type ContainerMeterUsage,
  type ContainerNativeTotals,
  checkContainerAllocation,
  checkContainerImageStorageLimit,
  closeContainerLedger,
  containerMeterPolicy,
  DEFAULT_CONTAINER_ALLOCATION,
  DEFAULT_CONTAINER_MAX_IMAGE_BYTES,
  ensureContainerMeterTx,
  readContainerLedger,
  recordContainerSampleTx,
  registerContainerGenerationTx,
  retainContainerImageTx,
  retireContainerMeterTx,
} from "./container-meter.ts";
import {
  containerRetirement,
  readContainerMeter,
  readContainerStopTx,
  timelyStop,
} from "./container-retirement.ts";

export type ContainerNativeFailure =
  | "private_inputs_expired"
  | "dependency_conflict"
  | "image_unavailable"
  | "image_invalid"
  | "image_too_large"
  | "secret_unavailable"
  | "startup_failed"
  | "health_failed"
  | "cleanup_failed";

/** All methods are trusted Host ports, never application supplied callbacks. */
export interface ContainerRuntimePort {
  /** Validates source/index/config/layer digests, linux/amd64, bytes, SSRF, and retains image ownership. Idempotent by operation ID; typed failure proves no unowned image remains. */
  resolveImage(
    job: Job,
    spec: ContainerSpec,
  ): Promise<{ executableDigest: string; imageRef: string; imageBytes?: number }>;
  /** Stores a complete generation secret map in non-public custody. Repeated calls must return the same reference. */
  stageSecrets(
    job: Job,
    names: readonly string[],
    values: Readonly<Record<string, string>> | null,
    previousRef: string | null,
  ): Promise<string>;
  /** Idempotent and generation fenced. Uses verified image, ENTRYPOINT/CMD, and enforced all-protocol egress. */
  start(plan: ContainerExecutionPlan): Promise<void>;
  /** Performs GET of healthPath on httpPort, accepts only 2xx, discards body, never follows redirects. */
  probe(plan: ContainerExecutionPlan): Promise<boolean>;
  /** Atomically pins new calls to this execution; previously pinned calls remain on the old one. */
  switch(plan: ContainerExecutionPlan): Promise<void>;
  /** Atomically rechecks references, rejects new calls, and cancels I/O. Idempotent by operation ID. */
  close(job: Job): Promise<void>;
  /** Authoritative state, including physical process and socket ownership; unknown must throw. */
  inspect(uid: string): Promise<ContainerNativeState>;
  /** Physically stops execution, native uploads, inbound/outbound sockets. Null is not proof. */
  retire(uid: string, generation: number, deadlineMillis: number): Promise<number | null>;
  /** Releases only this UID/generation's image and secret references after physical retirement. */
  release(uid: string, generation: number): Promise<boolean>;
  /** Permanent operation fence. False or error leaves outcome unknown. */
  fence(job: Job): Promise<boolean>;
  /** Checks all live and pending WorkerVersion references with authoritative ownership. */
  noReferences(uid: string): Promise<boolean>;
  /** Cumulative native meters include running time and ingress/egress bytes, including drain. */
  meter(uid: string, generation: number): Promise<ContainerNativeTotals>;
}
export type ContainerExecutionPlan = {
  job: Job;
  spec: ContainerSpec;
  executableDigest: string;
  imageRef: string;
  secretRef: string;
};
export type ContainerNativeState = {
  route: "open" | "closed";
  closedAtMillis: number | null;
  serving: null | {
    generation: number;
    executableDigest: string;
    healthy: boolean;
    switchedAtMillis: number;
  };
  executions: readonly { generation: number; physicallyPresent: boolean }[];
};
export type ContainerTargetOptions = {
  store: Store;
  organization: string;
  port: ContainerRuntimePort;
  now?: () => number;
  /** Optional resource allocation and OCI image capacity used by the durable Container meter ledger. */
  meter?: {
    vcpuMillicores?: number;
    memoryMib?: number;
    maximumImageBytes?: number;
  };
};
export type ContainerMeterTarget = Target & {
  /** Poll active serving/running generations via port.meter and persist idempotent deltas into the ledger. */
  sampleMeter(owner: string, uid: string): Promise<void>;
  meterPolicy(owner: string, uid: string): Promise<ContainerMeterPolicy>;
  readMeter(owner: string, uid: string, from: number, to: number): Promise<ContainerMeterUsage>;
  closeMeter(
    owner: string,
    uid: string,
    minuteStart: number,
    cuts?: readonly number[],
  ): Promise<ContainerMeterReading>;
};

type Serving = {
  generation: number;
  executableDigest: string;
  imageRef: string;
  secretRef: string;
  switchedAtMillis: number;
};
type Stage =
  | "intent"
  | "resolved"
  | "secrets"
  | "starting"
  | "healthy"
  | "switching"
  | "retiring"
  | "closing"
  | "cleanup"
  | "discarding";
const stageOrder: Record<Stage, number> = {
  intent: 0,
  resolved: 1,
  secrets: 2,
  starting: 3,
  healthy: 4,
  switching: 5,
  retiring: 6,
  closing: 1,
  cleanup: 2,
  discarding: 7,
};
type Pending = {
  job: Job;
  fingerprint: string;
  stage: Stage;
  candidate?: Pick<ContainerExecutionPlan, "executableDigest" | "imageRef"> & {
    secretRef?: string;
    imageBytes?: number;
  };
  old: Serving | null;
  started: boolean;
  acceptedAtMillis: number;
  deadlineMillis?: number;
  failureCode?: ContainerNativeFailure | "execution_failed";
  fencing?: true;
};
type State = {
  generation: number;
  serving: Serving | null;
  pending: Pending | null;
  retired: boolean;
  unresolved: number[];
};
type Receipt = { fingerprint: string; evidence: Evidence };
const STATE = "edge-container-v1:state";
const RECEIPT = "edge-container-v1:receipt";
const iso = (now: () => number) => new Date(now()).toISOString();
const unknown = (): Evidence => ({ status: "unknown" });
const validDigest = (value: unknown): value is string =>
  typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value);
const nativeError = (error: unknown): ContainerNativeFailure | null => {
  if (!error || typeof error !== "object") return null;
  const code = (error as { code?: unknown }).code;
  return code === "dependency_conflict" ||
    code === "private_inputs_expired" ||
    code === "image_unavailable" ||
    code === "image_invalid" ||
    code === "image_too_large" ||
    code === "secret_unavailable" ||
    code === "startup_failed" ||
    code === "health_failed" ||
    code === "cleanup_failed"
    ? code
    : null;
};
function observation(serving: ContainerNativeState["serving"], now: () => number): Observation {
  const observed: Document =
    serving === null
      ? { ready: false }
      : {
          ready: serving.healthy,
          servingGeneration: serving.generation,
          imageDigest: serving.executableDigest,
        };
  return { observed, output: {}, observedAt: iso(now) };
}
function validateNative(native: ContainerNativeState): void {
  if (
    !native ||
    (native.route !== "open" && native.route !== "closed") ||
    !Array.isArray(native.executions) ||
    (native.route === "closed" && native.serving !== null) ||
    (native.route === "open" && native.closedAtMillis !== null) ||
    (native.route === "closed" &&
      (!Number.isSafeInteger(native.closedAtMillis) || (native.closedAtMillis as number) < 0))
  )
    throw new Error("Untrusted Container observation");
  if (
    native.serving !== null &&
    (!native.serving ||
      !Number.isSafeInteger(native.serving.generation) ||
      native.serving.generation < 1 ||
      !validDigest(native.serving.executableDigest) ||
      typeof native.serving.healthy !== "boolean" ||
      !Number.isSafeInteger(native.serving.switchedAtMillis) ||
      native.serving.switchedAtMillis < 0)
  )
    throw new Error("Untrusted Container observation");
  if (
    native.executions.some(
      (row) =>
        !Number.isSafeInteger(row.generation) ||
        row.generation < 1 ||
        typeof row.physicallyPresent !== "boolean",
    )
  )
    throw new Error("Untrusted Container observation");
  if (
    new Set(native.executions.map((row) => row.generation)).size !== native.executions.length ||
    (native.serving?.healthy &&
      !native.executions.some(
        (row) => row.generation === native.serving?.generation && row.physicallyPresent,
      ))
  )
    throw new Error("Untrusted Container observation");
}

export function createContainerTarget(options: ContainerTargetOptions): ContainerMeterTarget {
  const { store, organization, port, now = Date.now } = options;
  const allocation: ContainerAllocation = {
    vcpuMillicores: options.meter?.vcpuMillicores ?? DEFAULT_CONTAINER_ALLOCATION.vcpuMillicores,
    memoryMib: options.meter?.memoryMib ?? DEFAULT_CONTAINER_ALLOCATION.memoryMib,
  };
  const maximumImageBytes = options.meter?.maximumImageBytes ?? DEFAULT_CONTAINER_MAX_IMAGE_BYTES;
  checkContainerAllocation(allocation);
  checkContainerImageStorageLimit(maximumImageBytes);
  if (
    !store ||
    !identifier(organization) ||
    !port ||
    [
      "resolveImage",
      "stageSecrets",
      "start",
      "probe",
      "switch",
      "close",
      "inspect",
      "retire",
      "release",
      "fence",
      "noReferences",
      "meter",
    ].some((key) => typeof port[key as keyof ContainerRuntimePort] !== "function")
  )
    throw new TypeError("Invalid Container target options");
  const read = (uid: string) => store.transact(organization, () => get<State>(STATE, uid));
  const receipt = (id: string) => store.transact(organization, () => get<Receipt>(RECEIPT, id));
  const retire = containerRetirement({ store, organization, port, now, inspect: verified });
  // Each transition consumes the exact checkpoint that authorized it. A
  // duplicate delivery can observe a later stage after any native await.
  async function mutate(
    expected: Pending,
    change: (state: State, pending: Pending) => void,
    effect?: () => Transaction<void>,
  ): Promise<Pending> {
    const uid = expected.job.resourceUid;
    return store.transact(organization, function* (): Transaction<Pending> {
      const state = yield* get<State>(STATE, uid);
      if (!state?.pending || canonical(state.pending) !== canonical(expected))
        throw new Error("Stale Container checkpoint");
      change(state, state.pending);
      if (stageOrder[state.pending.stage] < stageOrder[expected.stage])
        throw new Error("Container stage regression");
      if (effect) yield* effect();
      yield* put(STATE, uid, state);
      return state.pending;
    });
  }
  async function finish(
    job: Job,
    expected: Pending,
    evidence: Evidence,
    serving?: Serving | null,
    effect?: () => Transaction<void>,
  ): Promise<Evidence> {
    const { fingerprint } = expected;
    return store.transact(organization, function* (): Transaction<Evidence> {
      const oldReceipt = yield* get<Receipt>(RECEIPT, job.operationId);
      if (oldReceipt) {
        if (oldReceipt.fingerprint !== fingerprint)
          throw new Error("Conflicting Container receipt");
        return oldReceipt.evidence;
      }
      const state = yield* get<State>(STATE, job.resourceUid);
      if (!state?.pending || canonical(state.pending) !== canonical(expected)) return unknown();
      if (serving !== undefined) state.serving = serving;
      state.pending = null;
      if (evidence.status === "succeeded") state.unresolved = [];
      if (job.action === "delete" && evidence.status === "succeeded") {
        state.retired = true;
        yield* retireContainerMeterTx(job.resourceUid, now());
      }
      if (effect) yield* effect();
      yield* put(STATE, job.resourceUid, state);
      yield* put(RECEIPT, job.operationId, { fingerprint, evidence } satisfies Receipt);
      return evidence;
    });
  }
  async function claim(job: Job, stop: boolean): Promise<Pending | null> {
    const fingerprint = canonical(job);
    const acceptedAtMillis = now();
    return store.transact(organization, function* (): Transaction<Pending | null> {
      const prior = yield* get<Receipt>(RECEIPT, job.operationId);
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new Error("Conflicting Container receipt");
        return null;
      }
      const current = yield* get<State>(STATE, job.resourceUid);
      if (current?.pending) {
        if (current.pending.fingerprint !== fingerprint) return null;
        if (stop && !current.pending.fencing) {
          current.pending.fencing = true;
          yield* put(STATE, job.resourceUid, current);
        }
        return current.pending;
      }
      if (
        current?.retired ||
        (current && job.generation <= current.generation) ||
        (job.action === "create" && current) ||
        (job.action === "update" && !current)
      )
        return null;
      const pending: Pending = {
        job,
        fingerprint,
        stage: "intent",
        old: current?.serving ?? null,
        started: false,
        acceptedAtMillis,
        ...(stop ? { fencing: true as const } : {}),
      };
      const state: State = {
        generation: job.generation,
        serving: current?.serving ?? null,
        pending,
        retired: false,
        unresolved: current?.unresolved ?? [],
      };
      yield* put(STATE, job.resourceUid, state);
      return pending;
    });
  }
  async function verified(uid: string): Promise<ContainerNativeState> {
    const native = await port.inspect(uid);
    validateNative(native);
    const at = now();
    if (
      (native.serving && native.serving.switchedAtMillis > at) ||
      (native.closedAtMillis !== null && native.closedAtMillis > at)
    )
      throw new Error("Future Container observation");
    return native;
  }
  // Once a failure is durable, a retry may finish the original cleanup
  // but may never start or publish the declined candidate again.
  async function discard(pending: Pending): Promise<Evidence> {
    const { job, failureCode, deadlineMillis } = pending;
    if (pending.stage !== "discarding" || !failureCode || deadlineMillis === undefined)
      return unknown();
    const uid = job.resourceUid;
    const priorServing = (state: ContainerNativeState) =>
      pending.old
        ? state.serving?.generation === pending.old.generation &&
          state.serving.executableDigest === pending.old.executableDigest
        : state.serving === null;
    if (!priorServing(await verified(uid)) || !(await port.fence(job))) return unknown();
    if (pending.candidate) {
      if (!(await retire(uid, job.generation, deadlineMillis))) return unknown();
    } else if (job.action !== "delete" && !(await port.release(uid, job.generation))) {
      // Resolution might have staged image bytes before losing the reply.
      // No start is possible until the candidate is durably recorded.
      return unknown();
    }
    const native = await verified(uid);
    if (
      !priorServing(native) ||
      native.executions.some((row) => row.generation === job.generation && row.physicallyPresent)
    )
      return unknown();
    return finish(job, pending, {
      status: "failed",
      effect: "none",
      fenced: true,
      code: failureCode,
      observation: observation(native.serving, now),
    });
  }
  async function failure(
    code: ContainerNativeFailure | "execution_failed",
    pending: Pending,
  ): Promise<Evidence> {
    if (
      code !== "execution_failed" &&
      !["intent", "resolved", "secrets", "starting"].includes(pending.stage)
    )
      return unknown();
    try {
      const deadline = now() + 30_000;
      if (!Number.isSafeInteger(deadline) || deadline < 30_000) return unknown();
      const rejecting = await mutate(pending, (_state, p) => {
        p.stage = "discarding";
        p.failureCode = code;
        p.deadlineMillis = deadline;
      });
      return await discard(rejecting);
    } catch {
      return unknown();
    }
  }
  function selected(pending: Pending, native: ContainerNativeState) {
    const active = native.serving;
    return (
      native.route === "open" &&
      active !== null &&
      active.healthy &&
      active.generation === pending.job.generation &&
      active.executableDigest === pending.candidate?.executableDigest &&
      active.switchedAtMillis + 30_000 === pending.deadlineMillis
    );
  }
  function validateJob(job: Job) {
    if (
      job.organization !== organization ||
      job.form !== CONTAINER_FORM ||
      !["create", "update", "delete"].includes(job.action) ||
      !identifier(job.resourceUid) ||
      !identifier(job.operationId) ||
      !Number.isSafeInteger(job.generation) ||
      job.generation < 1
    )
      throw new TypeError("Invalid Container job scope");
  }
  async function run(
    job: Job,
    inputs: Readonly<Record<string, string>> | null,
    stop = false,
  ): Promise<Evidence> {
    validateJob(job);
    const priorReceipt = await receipt(job.operationId);
    const fingerprint = canonical(job);
    if (priorReceipt) {
      if (priorReceipt.fingerprint !== fingerprint)
        throw new Error("Conflicting Container receipt");
      return priorReceipt.evidence;
    }
    let pending = await claim(job, stop);
    if (!pending) return unknown();
    const uid = job.resourceUid;
    try {
      // A timeout closes the operation to new effects permanently. Persist
      // this even if the native fence itself loses its acknowledgement.
      if (pending.stage === "discarding") return await discard(pending);
      if (pending.fencing) {
        if (!(await port.fence(job))) return unknown();
        if (pending.stage !== "retiring" && pending.stage !== "cleanup") {
          const native = await verified(uid);
          const published =
            pending.stage === "switching" && native.serving?.generation === job.generation;
          const closed = pending.stage === "closing" && native.route === "closed";
          if (!published && !closed) return failure("execution_failed", pending);
        }
      }
      if (job.action === "delete") {
        if (pending.stage === "intent") {
          if (!(await port.noReferences(uid))) return failure("dependency_conflict", pending);
          pending = await mutate(pending, (_s, p) => {
            p.stage = "closing";
          });
        }
        if (pending.stage === "closing") {
          if (!pending.fencing) await port.close(job);
          const closed = await verified(uid);
          if (closed.route !== "closed" || closed.closedAtMillis === null) return unknown();
          pending = await mutate(pending, (_s, p) => {
            p.stage = "cleanup";
            p.deadlineMillis =
              Math.max(closed.closedAtMillis as number, p.acceptedAtMillis) + 30_000;
          });
        }
        const native = await verified(uid);
        if (native.route !== "closed") return unknown();
        const generations = new Set(native.executions.map((execution) => execution.generation));
        if (pending.old) generations.add(pending.old.generation);
        for (const generation of (await read(uid))?.unresolved ?? []) generations.add(generation);
        for (const generation of generations) {
          if (
            pending.deadlineMillis === undefined ||
            !(await retire(uid, generation, pending.deadlineMillis))
          )
            return unknown();
        }
        const done = await verified(uid);
        if (done.route !== "closed" || done.executions.some((row) => row.physicallyPresent))
          return unknown();
        return finish(
          job,
          pending,
          { status: "succeeded", observation: observation(null, now) },
          null,
        );
      }
      const spec = normalizeContainerSpec(job.spec);
      if (pending.stage === "intent") {
        const resolved = await port.resolveImage(job, spec);
        if (
          !validDigest(resolved.executableDigest) ||
          !identifier(resolved.imageRef) ||
          (resolved.imageBytes !== undefined &&
            (!Number.isSafeInteger(resolved.imageBytes) || resolved.imageBytes < 0))
        )
          return unknown();
        const acceptedAt = pending.acceptedAtMillis;
        const imageBytes = resolved.imageBytes ?? 0;
        pending = await mutate(
          pending,
          (_s, p) => {
            p.candidate = {
              executableDigest: resolved.executableDigest,
              imageRef: resolved.imageRef,
              ...(resolved.imageBytes === undefined ? {} : { imageBytes: resolved.imageBytes }),
            };
            p.stage = "resolved";
          },
          function* () {
            const at = now();
            yield* ensureContainerMeterTx(uid, acceptedAt, allocation, maximumImageBytes);
            yield* registerContainerGenerationTx(uid, job.generation, {
              ...allocation,
              outboundInternet: spec.outboundInternet,
              startedAt: at,
            });
            yield* retainContainerImageTx(
              uid,
              job.generation,
              resolved.executableDigest,
              imageBytes,
              at,
            );
          },
        );
      }
      if (pending.stage === "resolved") {
        const ref = await port.stageSecrets(
          job,
          spec.requiredSensitiveVars,
          inputs,
          pending.old?.secretRef ?? null,
        );
        if (!identifier(ref)) return unknown();
        pending = await mutate(pending, (_s, p) => {
          if (!p.candidate) throw new Error("Container image intent unavailable");
          p.candidate.secretRef = ref;
          p.stage = "secrets";
        });
      }
      const c = pending.candidate;
      if (!c?.secretRef || !validDigest(c.executableDigest) || !identifier(c.imageRef))
        return unknown();
      const plan: ContainerExecutionPlan = {
        job,
        spec,
        executableDigest: c.executableDigest,
        imageRef: c.imageRef,
        secretRef: c.secretRef,
      };
      if (pending.stage === "secrets" || pending.stage === "starting") {
        pending = await mutate(pending, (_s, p) => {
          p.stage = "starting";
          p.started = true;
        });
        await port.start(plan);
        if (!(await port.probe(plan))) return failure("health_failed", pending);
        pending = await mutate(pending, (_s, p) => {
          p.stage = "healthy";
        });
      }
      if (pending.stage === "healthy" || pending.stage === "switching") {
        pending = await mutate(pending, (_s, p) => {
          p.stage = "switching";
        });
        const before = await verified(uid);
        if (before.serving?.generation !== job.generation) {
          if (pending.fencing) return unknown();
          await port.switch(plan);
        }
        const native = await verified(uid);
        if (
          native.route !== "open" ||
          native.serving?.generation !== job.generation ||
          native.serving.executableDigest !== c.executableDigest ||
          !native.serving.healthy
        )
          return unknown();
        const active = native.serving;
        const secretRef = c.secretRef;
        pending = await mutate(pending, (s, p) => {
          s.serving = {
            generation: job.generation,
            executableDigest: c.executableDigest,
            imageRef: c.imageRef,
            secretRef,
            switchedAtMillis: active.switchedAtMillis,
          };
          p.deadlineMillis = active.switchedAtMillis + 30_000;
          p.stage = "retiring";
        });
      }
      if (pending.stage !== "retiring" || !selected(pending, await verified(uid))) return unknown();
      const retiring = new Set((await read(uid))?.unresolved ?? []);
      if (pending.old) retiring.add(pending.old.generation);
      for (const generation of retiring) {
        if (
          pending.deadlineMillis === undefined ||
          !(await retire(uid, generation, pending.deadlineMillis))
        )
          return unknown();
      }
      const native = await verified(uid);
      if (
        !selected(pending, native) ||
        native.executions.some((row) => row.generation !== job.generation && row.physicallyPresent)
      )
        return unknown();
      const sampledAt = now();
      const totals = await readContainerMeter(port, uid, job.generation);
      return finish(
        job,
        pending,
        {
          status: "succeeded",
          observation: observation(native.serving, now),
        },
        undefined,
        () => recordContainerSampleTx(uid, job.generation, sampledAt, totals, { terminal: false }),
      );
    } catch (error) {
      const code = nativeError(error);
      return code && !pending.fencing ? failure(code, pending) : unknown();
    }
  }
  return {
    execute: (job, inputs) => run(job, inputs),
    reconcile: (job) => run(job, null),
    fence: async (job) => {
      const result = await run(job, null, true);
      try {
        if (result.status !== "unknown") return result;
        const state = await read(job.resourceUid);
        const pending = state?.pending;
        if (
          !pending ||
          pending.fingerprint !== canonical(job) ||
          (pending.stage !== "retiring" &&
            pending.stage !== "cleanup" &&
            pending.stage !== "discarding") ||
          pending.deadlineMillis === undefined ||
          now() < pending.deadlineMillis
        )
          return unknown();
        const native = await verified(job.resourceUid);
        if (pending.stage === "retiring" && !selected(pending, native)) return unknown();
        if (pending.stage === "cleanup" && native.route !== "closed") return unknown();
        const unresolved = native.executions
          .filter(
            (row) =>
              row.physicallyPresent &&
              row.generation !== native.serving?.generation &&
              (pending.stage !== "discarding" || row.generation === job.generation),
          )
          .map((row) => row.generation);
        // A stopped process can disappear from the native inventory before
        // the terminal response arrives. Its disappearance does not establish
        // a timely retirement. Preserve ownership for a later repair. In
        // contrast, a missing meter alone must never be a cleanup failure.
        const expected =
          pending.stage === "discarding"
            ? pending.candidate
              ? [job.generation]
              : []
            : [...state.unresolved, ...(pending.old ? [pending.old.generation] : [])];
        for (const generation of new Set(expected)) {
          if (
            native.serving?.generation !== generation &&
            !unresolved.includes(generation) &&
            !(await timelyStop(
              store,
              organization,
              job.resourceUid,
              generation,
              pending.deadlineMillis,
            ))
          )
            unresolved.push(generation);
        }
        if (!unresolved.length || !pending.fencing || !(await port.fence(job))) return unknown();
        await mutate(pending, (s) => {
          s.unresolved = [...new Set([...s.unresolved, ...unresolved])];
        });
        return finish(job, pending, {
          status: "failed",
          effect: "partial",
          fenced: true,
          code: "cleanup_failed",
          observation: observation(native.serving, now),
        });
      } catch {
        return unknown();
      }
    },
    observe: async (scope, resource: Resource) => {
      if (scope !== organization || resource.form !== CONTAINER_FORM)
        throw new TypeError("Invalid Container observation scope");
      const state = await read(resource.uid);
      if (!state || state.retired) throw new Error("Container owner state unavailable");
      const native = await verified(resource.uid);
      if (native.route === "closed") return observation(null, now);
      return observation(native.serving, now);
    },
    async sampleMeter(owner: string, uid: string) {
      if (owner !== organization || !identifier(uid))
        throw new Error("Invalid Container meter scope");
      const active = await store.transact(organization, () => activeContainerGenerationsTx(uid));
      for (const generation of active) {
        const stop = await store.transact(organization, () => readContainerStopTx(uid, generation));
        if (stop !== null) {
          if (stop.totals !== null) {
            const finalTotals = stop.totals;
            await store.transact(organization, () =>
              recordContainerSampleTx(uid, generation, stop.stoppedAt, finalTotals, {
                terminal: true,
              }),
            );
          }
          continue;
        }
        const sampledAt = now();
        const totals = await readContainerMeter(port, uid, generation);
        await store.transact(organization, function* (): Transaction<void> {
          // Recheck STOPS atomically so a concurrent retirement never spills usage past stoppedAt.
          if ((yield* readContainerStopTx(uid, generation)) !== null) return;
          yield* recordContainerSampleTx(uid, generation, sampledAt, totals, { terminal: false });
        });
      }
    },
    async meterPolicy(owner: string, uid: string) {
      if (owner !== organization) throw new Error("Invalid Container meter scope");
      return store.transact(owner, () => containerMeterPolicy(uid));
    },
    async readMeter(owner: string, uid: string, from: number, to: number) {
      if (owner !== organization) throw new Error("Invalid Container meter scope");
      return readContainerLedger(store, organization, uid, from, to);
    },
    async closeMeter(
      owner: string,
      uid: string,
      minuteStart: number,
      cuts: readonly number[] = [],
    ) {
      if (owner !== organization || !Array.isArray(cuts) || cuts.length > 64)
        throw new Error("Invalid Container meter scope");
      return closeContainerLedger(store, organization, uid, minuteStart, [...cuts], now);
    },
  };
}
