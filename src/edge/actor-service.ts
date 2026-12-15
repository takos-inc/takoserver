import { canonical, identifier } from "../core/json.ts";
import type { Store } from "../storage/transaction.ts";
import { get } from "../storage/transaction.ts";
import { type ActorNamespaceBinding, createActorNamespaceBinding } from "./actor-binding.ts";
import type { ActorRequestBudgetFor } from "./actor-meter.ts";
import {
  type ActorConstructor,
  type ActorExecution,
  type ActorSocketBroker,
  LocalActorRuntime,
  type RecoverActorExecution,
} from "./actor-runtime.ts";
import { createActorTarget } from "./actor-target.ts";
import type { FetchIdentity } from "./fetch-plan.ts";
import { checkHandlerVersions, type HandlerSelection, selectHandler } from "./ingress.ts";
import { INSTALLED, type Installed } from "./selector-state.ts";
import { WORKER_VERSION_FORM } from "./static-forms.ts";
import type { StaticPlane } from "./static-runtime.ts";

export type ActorExecutionPort = {
  // The operator loads this class only from the selected immutable executable.
  // No client-supplied source, export claim, or environment may enter here.
  open(
    selection: HandlerSelection,
    className: string,
    actorId: string,
    execution: ActorExecution,
  ): Promise<{
    constructor: ActorConstructor;
    env: Record<string, unknown>;
    cpuExhausted?: AbortSignal;
    terminate: () => Promise<void>;
  }>;
  recover?: RecoverActorExecution;
};
export type ActorCaller = Readonly<{
  identity: FetchIdentity;
  isCurrent: () => Promise<boolean>;
}>;
export type ActorServiceOptions = {
  plane: Pick<StaticPlane, "selector" | "partition" | "now">;
  organization: string;
  store: Store;
  root: string;
  broker: ActorSocketBroker;
  execution: ActorExecutionPort;
  requestBudgetFor?: ActorRequestBudgetFor;
  storageMeter?: { maximumBytes: number };
};
const unavailable = () =>
  Object.assign(new Error("Actor service unavailable"), { name: "backend_unavailable" });

/** Node-owned Actor adapter. It never advertises the Form on its own. */
export function createActorService(options: ActorServiceOptions) {
  const { plane, organization, store, root, broker, execution } = options;
  if (!identifier(organization) || !plane || !store || !root || !broker || !execution?.open)
    throw new TypeError("invalid Actor service options");
  let target!: ReturnType<typeof createActorTarget>;
  const runtime = new LocalActorRuntime({
    organization,
    root,
    store,
    broker,
    now: plane.now,
    ...(options.requestBudgetFor ? { requestBudgetFor: options.requestBudgetFor } : {}),
    ...(options.storageMeter ? { storageMeter: options.storageMeter } : {}),
    authorize: async (namespaceUid, _actorId, expectedEpoch) => {
      await target.assertActive(namespaceUid, expectedEpoch);
    },
    ...(execution.recover ? { recover: execution.recover.bind(execution) } : {}),
    select: async (namespaceUid, actorId, ticket) => {
      const choose = async () => {
        const namespace = await target.assertActive(namespaceUid);
        const need = { kind: "actor" as const, className: namespace.className };
        if (
          (await checkHandlerVersions(plane, organization, namespace.workerUid, need, true)) !==
          "ready"
        )
          return null;
        const selected = await selectHandler(plane, organization, namespace.workerUid, need);
        if (!selected || !(await selected.isCurrent())) return null;
        return { namespace, selected };
      };
      // No context has been opened during selection. Once open starts an
      // uncertain outcome must retain ownership for physical inspection.
      const chosen = await choose().catch(() => null);
      if (!chosen) return null;
      const { namespace, selected } = chosen;
      const opened = await execution.open(selected, namespace.className, actorId, ticket);
      try {
        await target.assertActive(namespaceUid, namespace.epoch);
        if (!(await selected.isCurrent())) throw unavailable();
        return {
          ...opened,
          versionUid: selected.identity.versionUid,
          namespaceEpoch: namespace.epoch,
          isCurrent: async () => {
            try {
              await target.assertActive(namespaceUid, namespace.epoch);
              return await selected.isCurrent();
            } catch {
              return false;
            }
          },
        };
      } catch {
        await opened.terminate();
        return null;
      }
    },
  });
  const need = (className: string) => ({ kind: "actor" as const, className });
  target = createActorTarget({
    organization,
    store,
    runtime,
    now: plane.now,
    ...(options.storageMeter ? { storageMeter: options.storageMeter } : {}),
    prepare: async (workerUid, className) => {
      const result = await checkHandlerVersions(plane, organization, workerUid, need(className));
      return result === "handler-mismatch" ? "unavailable" : result;
    },
    servingReady: async (workerUid, className) =>
      (await checkHandlerVersions(plane, organization, workerUid, need(className), true)) ===
      "ready",
  });

  async function bindingFor(caller: ActorCaller, name: string): Promise<ActorNamespaceBinding> {
    if (
      caller.identity.organization !== organization ||
      typeof name !== "string" ||
      !/^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(name)
    )
      throw unavailable();
    if (!(await caller.isCurrent())) throw unavailable();
    const installed = await plane.selector.transact(plane.partition, function* () {
      return yield* get<Installed>(INSTALLED, caller.identity.versionUid);
    });
    if (
      installed?.organization !== organization ||
      installed.form !== WORKER_VERSION_FORM ||
      !installed.executable ||
      canonical(installed.executable) !== canonical(caller.identity)
    )
      throw unavailable();
    const bindings = installed.spec.actorBindings;
    if (!Array.isArray(bindings)) throw unavailable();
    const matches = bindings.filter(
      (entry) => entry && typeof entry === "object" && "name" in entry && entry.name === name,
    );
    if (matches.length !== 1) throw unavailable();
    const entry = matches[0] as { resource?: { resourceUid?: unknown } };
    const namespaceUid = entry.resource?.resourceUid;
    if (!identifier(namespaceUid)) throw unavailable();
    await target.assertActive(namespaceUid);
    return createActorNamespaceBinding({
      namespaceUid,
      dispatch: async (actorId, request) => {
        if (!(await caller.isCurrent())) throw unavailable();
        return runtime.fetch(namespaceUid, actorId, request);
      },
    });
  }

  return { target, runtime, bindingFor };
}
