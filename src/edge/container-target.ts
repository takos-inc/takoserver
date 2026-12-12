import { canonical, identifier, type Document } from "../core/json.ts";
import type { Evidence, Job, Observation, Resource, Target } from "../core/model.ts";
import { get, put, type Store, type Transaction } from "../storage/transaction.ts";
import { CONTAINER_FORM, normalizeContainerSpec, type ContainerSpec } from "./container-form.ts";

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
  ): Promise<{ executableDigest: string; imageRef: string }>;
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
  meter(
    uid: string,
    generation: number,
  ): Promise<{ runningMillis: number; ingressBytes: number; egressBytes: number }>;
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
  | "cleanup";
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
};
type Pending = {
  job: Job;
  fingerprint: string;
  stage: Stage;
  candidate?: Pick<ContainerExecutionPlan, "executableDigest" | "imageRef"> & {
    secretRef?: string;
  };
  old: Serving | null;
  started: boolean;
  acceptedAtMillis: number;
  deadlineMillis?: number;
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
const retiredBy = (at: number | null, deadline: number): boolean =>
  at !== null && Number.isSafeInteger(at) && at >= 0 && at <= deadline;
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

export function createContainerTarget(options: ContainerTargetOptions): Target {
  const { store, organization, port, now = Date.now } = options;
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
  async function meter(uid: string, generation: number): Promise<void> {
    const reading = await port.meter(uid, generation);
    if (
      !reading ||
      [reading.runningMillis, reading.ingressBytes, reading.egressBytes].some(
        (amount) => !Number.isSafeInteger(amount) || amount < 0,
      )
    )
      throw new Error("Container native meter unavailable");
  }
  async function currentPending(uid: string, operationId: string): Promise<Pending> {
    const pending = (await read(uid))?.pending;
    if (!pending || pending.job.operationId !== operationId)
      throw new Error("Container intent unavailable");
    return pending;
  }
  async function mutate(
    uid: string,
    op: string,
    change: (state: State, pending: Pending) => void,
  ): Promise<State | null> {
    return store.transact(organization, function* (): Transaction<State | null> {
      const state = yield* get<State>(STATE, uid);
      if (!state || state.pending?.job.operationId !== op) return null;
      const before = state.pending.stage;
      change(state, state.pending);
      if (stageOrder[state.pending.stage] < stageOrder[before])
        throw new Error("Container stage regression");
      yield* put(STATE, uid, state);
      return state;
    });
  }
  async function finish(
    job: Job,
    fingerprint: string,
    evidence: Evidence,
    serving?: Serving | null,
  ): Promise<Evidence> {
    return store.transact(organization, function* (): Transaction<Evidence> {
      const oldReceipt = yield* get<Receipt>(RECEIPT, job.operationId);
      if (oldReceipt) {
        if (oldReceipt.fingerprint !== fingerprint)
          throw new Error("Conflicting Container receipt");
        return oldReceipt.evidence;
      }
      const state = yield* get<State>(STATE, job.resourceUid);
      if (!state || state.pending?.fingerprint !== fingerprint) return unknown();
      if (serving !== undefined) state.serving = serving;
      state.pending = null;
      if (evidence.status === "succeeded") state.unresolved = [];
      if (job.action === "delete" && evidence.status === "succeeded") state.retired = true;
      yield* put(STATE, job.resourceUid, state);
      yield* put(RECEIPT, job.operationId, { fingerprint, evidence } satisfies Receipt);
      return evidence;
    });
  }
  async function claim(job: Job): Promise<Pending | null> {
    const fingerprint = canonical(job);
    const acceptedAtMillis = now();
    return store.transact(organization, function* (): Transaction<Pending | null> {
      const prior = yield* get<Receipt>(RECEIPT, job.operationId);
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new Error("Conflicting Container receipt");
        return null;
      }
      const current = yield* get<State>(STATE, job.resourceUid);
      if (current?.pending)
        return current.pending.fingerprint === fingerprint ? current.pending : null;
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
    return native;
  }
  async function failure(
    job: Job,
    code: ContainerNativeFailure,
    pending: Pending,
  ): Promise<Evidence> {
    const uid = job.resourceUid;
    // A failed candidate may have native effects even before start acknowledged.
    // Fence and physically retire it before declaring a terminal failed operation.
    if (!(await port.fence(job))) return unknown();
    if (pending.candidate) {
      const deadline = now() + 30_000;
      if (!retiredBy(await port.retire(uid, job.generation, deadline), deadline)) return unknown();
      await meter(uid, job.generation);
    }
    if (!(await port.release(uid, job.generation))) return unknown();
    const native = await verified(uid);
    const old = pending.old;
    if (
      old &&
      (native.serving?.generation !== old.generation ||
        native.serving.executableDigest !== old.executableDigest)
    )
      return unknown();
    if (!old && native.serving !== null) return unknown();
    const result: Evidence = {
      status: "failed",
      effect: "none",
      fenced: true,
      code,
      observation: observation(native.serving, now),
    };
    return finish(job, pending.fingerprint, result);
  }
  async function run(job: Job, inputs: Readonly<Record<string, string>> | null): Promise<Evidence> {
    if (
      job.organization !== organization ||
      job.form !== CONTAINER_FORM ||
      !identifier(job.resourceUid) ||
      !identifier(job.operationId) ||
      !Number.isSafeInteger(job.generation) ||
      job.generation < 1
    )
      throw new TypeError("Invalid Container job scope");
    const priorReceipt = await receipt(job.operationId);
    const fingerprint = canonical(job);
    if (priorReceipt) {
      if (priorReceipt.fingerprint !== fingerprint)
        throw new Error("Conflicting Container receipt");
      return priorReceipt.evidence;
    }
    let pending = await claim(job);
    if (!pending) return unknown();
    const uid = job.resourceUid;
    try {
      if (job.action === "delete") {
        if (pending.stage === "intent") {
          if (!(await port.noReferences(uid))) return failure(job, "dependency_conflict", pending);
          await mutate(uid, job.operationId, (_s, p) => {
            p.stage = "closing";
          });
          pending.stage = "closing";
        }
        if (pending.stage === "closing") {
          await port.close(job);
          const closed = await verified(uid);
          if (closed.route !== "closed" || closed.closedAtMillis === null) return unknown();
          await mutate(uid, job.operationId, (_s, p) => {
            p.stage = "cleanup";
            p.deadlineMillis =
              Math.max(closed.closedAtMillis as number, p.acceptedAtMillis) + 30_000;
          });
          pending = (await read(uid))?.pending ?? pending;
        }
        const native = await verified(uid);
        if (native.route !== "closed") return unknown();
        const generations = new Set(native.executions.map((execution) => execution.generation));
        if (pending.old) generations.add(pending.old.generation);
        for (const generation of (await read(uid))?.unresolved ?? []) generations.add(generation);
        for (const generation of generations) {
          const deadline = pending.deadlineMillis ?? (native.closedAtMillis as number) + 30_000;
          if (
            native.executions.some(
              (execution) => execution.generation === generation && execution.physicallyPresent,
            ) &&
            !retiredBy(await port.retire(uid, generation, deadline), deadline)
          )
            return unknown();
          await meter(uid, generation);
          if (!(await port.release(uid, generation))) return unknown();
        }
        const done = await verified(uid);
        if (done.route !== "closed" || done.executions.some((row) => row.physicallyPresent))
          return unknown();
        return finish(
          job,
          fingerprint,
          { status: "succeeded", observation: observation(null, now) },
          null,
        );
      }
      const spec = normalizeContainerSpec(job.spec);
      if (pending.stage === "intent") {
        const resolved = await port.resolveImage(job, spec);
        if (!validDigest(resolved.executableDigest) || !identifier(resolved.imageRef))
          return unknown();
        await mutate(uid, job.operationId, (_s, p) => {
          p.candidate = {
            executableDigest: resolved.executableDigest,
            imageRef: resolved.imageRef,
          };
          p.stage = "resolved";
        });
        pending = await currentPending(uid, job.operationId);
      }
      if (pending.stage === "resolved") {
        const ref = await port.stageSecrets(
          job,
          spec.requiredSensitiveVars,
          inputs,
          pending.old?.secretRef ?? null,
        );
        if (!identifier(ref)) return unknown();
        await mutate(uid, job.operationId, (_s, p) => {
          if (!p.candidate) throw new Error("Container image intent unavailable");
          p.candidate.secretRef = ref;
          p.stage = "secrets";
        });
        pending = await currentPending(uid, job.operationId);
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
        await mutate(uid, job.operationId, (_s, p) => {
          p.stage = "starting";
          p.started = true;
        });
        await port.start(plan);
        if (!(await port.probe(plan))) return failure(job, "health_failed", pending);
        await mutate(uid, job.operationId, (_s, p) => {
          p.stage = "healthy";
        });
        pending = await currentPending(uid, job.operationId);
      }
      if (pending.stage === "healthy" || pending.stage === "switching") {
        await mutate(uid, job.operationId, (_s, p) => {
          p.stage = "switching";
        });
        const before = await verified(uid);
        if (before.serving?.generation !== job.generation) await port.switch(plan);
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
        await mutate(uid, job.operationId, (s, p) => {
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
        pending = await currentPending(uid, job.operationId);
      }
      if (pending.stage !== "retiring") return unknown();
      const retiring = new Set((await read(uid))?.unresolved ?? []);
      if (pending.old) retiring.add(pending.old.generation);
      for (const generation of retiring) {
        const deadline =
          generation === pending.old?.generation
            ? (pending.deadlineMillis ?? now() + 30_000)
            : now() + 30_000;
        if (!retiredBy(await port.retire(uid, generation, deadline), deadline)) return unknown();
        await meter(uid, generation);
        if (!(await port.release(uid, generation))) return unknown();
      }
      const native = await verified(uid);
      if (
        native.route !== "open" ||
        native.serving?.generation !== job.generation ||
        !native.serving.healthy ||
        native.executions.some((row) => row.generation !== job.generation && row.physicallyPresent)
      )
        return unknown();
      await meter(uid, job.generation);
      return finish(job, fingerprint, {
        status: "succeeded",
        observation: observation(native.serving, now),
      });
    } catch (error) {
      const code = nativeError(error);
      if (
        code &&
        pending.stage !== "switching" &&
        pending.stage !== "retiring" &&
        pending.stage !== "closing" &&
        pending.stage !== "cleanup"
      ) {
        try {
          return await failure(job, code, pending);
        } catch {
          return unknown();
        }
      }
      return unknown();
    }
  }
  return {
    execute: (job, inputs) => run(job, inputs),
    reconcile: (job) => run(job, null),
    fence: async (job) => {
      const seen = await receipt(job.operationId);
      if (seen) return seen.evidence;
      try {
        if (!(await port.fence(job))) return unknown();
        const result = await run(job, null);
        if (result.status !== "unknown") return result;
        const state = await read(job.resourceUid);
        const pending = state?.pending;
        if (
          !pending ||
          pending.fingerprint !== canonical(job) ||
          (pending.stage !== "retiring" && pending.stage !== "cleanup") ||
          pending.deadlineMillis === undefined ||
          now() < pending.deadlineMillis
        )
          return unknown();
        const native = await verified(job.resourceUid);
        if (
          pending.stage === "retiring" &&
          (native.route !== "open" || native.serving?.generation !== job.generation)
        )
          return unknown();
        if (pending.stage === "cleanup" && native.route !== "closed") return unknown();
        const unresolved = native.executions
          .filter((row) => row.physicallyPresent)
          .map((row) => row.generation);
        if (!unresolved.length) return unknown();
        await mutate(job.resourceUid, job.operationId, (s) => {
          s.unresolved = [...new Set([...s.unresolved, ...unresolved])];
        });
        return finish(job, pending.fingerprint, {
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
  };
}
