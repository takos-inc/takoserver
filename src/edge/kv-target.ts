import { identifier } from "../core/json.ts";
import { get, scan, type Transaction } from "../storage/transaction.ts";
import {
  collectExpiredEdgeKvPage,
  createEdgeKvBinding,
  type EdgeKvBindingOptions,
  type KvExpireSweepResult,
  removeEdgeKvPage,
} from "./kv-binding.ts";
import {
  changeKvStorage,
  checkKvStorageLimit,
  closeKvOperations,
  closeKvStorage,
  kvOperationsPolicy,
  kvStoragePolicy,
  readKvOperations,
  retireKvOperations,
  startKvOperations,
  startKvStorage,
} from "./kv-meter.ts";
import { type NamespaceTargetOptions, namespaceTarget } from "./namespace-target.ts";
import { EDGE_KV_NAMESPACE_FORM, edgeKvNamespaceObservation } from "./storage-forms.ts";

export type KvTargetOptions = NamespaceTargetOptions & {
  /** Synthetic storage capacity on newly created namespaces (also enables operations metering unless disabled). */
  storageMeter?: { maximumBytes: number };
  /** Enable durable KV operations metering (kv-reads, kv-writes, kv-deletes, kv-lists) on newly created namespaces. */
  operationsMeter?: boolean;
};

export function localKvTarget(options: KvTargetOptions) {
  const { store, organization, now = Date.now, cleanupRows = 64 } = options;
  const maximum = options.storageMeter?.maximumBytes;
  const meterOperations = options.operationsMeter ?? maximum !== undefined;
  if (options.storageMeter !== undefined) checkKvStorageLimit(options.storageMeter.maximumBytes);
  const { target, authority } = namespaceTarget(options, {
    name: "edge-kv",
    form: EDGE_KV_NAMESPACE_FORM,
    observation: edgeKvNamespaceObservation,
    *initialize(uid): Transaction<void> {
      const at = now();
      if (maximum !== undefined) {
        if ((yield* scan(`edge-kv-v1:${uid}`, "", null, 1)).length)
          throw new Error("New KV storage must be empty");
        yield* startKvStorage(uid, at, maximum);
      }
      if (meterOperations) yield* startKvOperations(uid, at);
    },
    *retire(uid): Transaction<void> {
      const at = now();
      yield* changeKvStorage(uid, at, { retire: true });
      yield* retireKvOperations(uid, at);
    },
    removePage: removeEdgeKvPage,
  });
  return {
    ...target,
    binding(owner: string, resourceUid: string, authorize: EdgeKvBindingOptions["authorize"]) {
      return createEdgeKvBinding({
        store,
        organization,
        resourceUid,
        now,
        authorize: authority(owner, resourceUid, authorize),
      });
    },
    async storagePolicy(owner: string, uid: string) {
      if (owner !== organization) throw new Error("Invalid KV storage scope");
      return store.transact(owner, () => kvStoragePolicy(uid));
    },
    async closeStorage(
      owner: string,
      uid: string,
      minuteStart: number,
      cuts: readonly number[] = [],
    ) {
      if (owner !== organization || !Array.isArray(cuts) || cuts.length > 64)
        throw new Error("Invalid KV storage scope");
      return closeKvStorage(store, organization, uid, minuteStart, [...cuts], now);
    },
    async operationsPolicy(owner: string, uid: string) {
      if (owner !== organization) throw new Error("Invalid KV operations scope");
      return store.transact(owner, () => kvOperationsPolicy(uid));
    },
    async readOperations(owner: string, uid: string, from: number, to: number) {
      if (owner !== organization) throw new Error("Invalid KV operations scope");
      return readKvOperations(store, organization, uid, from, to);
    },
    async closeOperations(
      owner: string,
      uid: string,
      minuteStart: number,
      cuts: readonly number[] = [],
    ) {
      if (owner !== organization || !Array.isArray(cuts) || cuts.length > 64)
        throw new Error("Invalid KV operations scope");
      return closeKvOperations(store, organization, uid, minuteStart, [...cuts], now);
    },
    /** Operator maintenance sweep removing up to `limit` expired entries and updating KV storage bytes. */
    async collectExpired(
      owner: string,
      uid: string,
      at?: number,
      limit: number = cleanupRows,
    ): Promise<KvExpireSweepResult> {
      if (owner !== organization || !identifier(uid)) throw new Error("Invalid KV sweep scope");
      return store.transact(organization, function* (): Transaction<KvExpireSweepResult> {
        const effectiveAt = at ?? now();
        const state = yield* get<{ phase?: string }>("edge-kv-state", uid);
        if (state?.phase !== "ready") return { removed: 0, freedBytes: 0, complete: true };
        return yield* collectExpiredEdgeKvPage(uid, effectiveAt, limit);
      });
    },
  };
}
