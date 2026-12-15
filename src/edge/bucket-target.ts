import { scan, type Transaction } from "../storage/transaction.ts";
import { bucketBinding } from "./bucket-binding.ts";
import {
  bucketOperationsPolicy,
  bucketStoragePolicy,
  changeBucketStorage,
  checkStorageLimit,
  closeBucketOperations,
  closeBucketStorage,
  readBucketOperations,
  retireBucketOperations,
  startBucketOperations,
  startBucketStorage,
} from "./bucket-meter.ts";
import {
  type BucketData,
  chunksTable,
  collectBucketPage,
  dataTable,
  removeBucketPage,
  runBucket,
} from "./bucket-storage.ts";
import {
  type NamespaceAuthority,
  type NamespaceTargetOptions,
  namespaceTarget,
} from "./namespace-target.ts";
import { OBJECT_BUCKET_FORM, objectBucketObservation } from "./storage-forms.ts";

export type BucketTargetOptions = NamespaceTargetOptions & {
  // Omit for transaction-local storage. Bind only an operator-owned, private
  // bucket with stable placement for the lifetime of this target.
  remote?: BucketData["remote"];
  // Synthetic capacity on newly created namespaces only. A restart reads
  // the original policy regardless of the next target's local defaults.
  storageMeter?: { maximumBytes: number };
  // Enable durable Class A / Class B operations metering (defaults to true when storageMeter is set).
  operationsMeter?: boolean;
};

export function localBucketTarget(options: BucketTargetOptions) {
  const { store, organization, remote, now = Date.now, cleanupRows = 64 } = options;
  const maximum = options.storageMeter?.maximumBytes;
  const meterOperations = options.operationsMeter ?? maximum !== undefined;
  if (options.storageMeter !== undefined) checkStorageLimit(options.storageMeter.maximumBytes);
  const { target, authority } = namespaceTarget(options, {
    name: "edge-bucket",
    form: OBJECT_BUCKET_FORM,
    observation: objectBucketObservation,
    retirementCode: "retirement_failed",
    *initialize(uid): Transaction<void> {
      const at = now();
      if (maximum !== undefined) {
        for (const table of [dataTable(uid), chunksTable(uid)]) {
          if ((yield* scan(table, "", null, 1)).length)
            throw new Error("New bucket storage must be empty");
        }
        yield* startBucketStorage(uid, at, maximum);
      }
      if (meterOperations) yield* startBucketOperations(uid, at);
    },
    *retire(uid): Transaction<void> {
      const at = now();
      yield* changeBucketStorage(uid, at, { retire: true });
      yield* retireBucketOperations(uid, at);
    },
    removePage: (uid, limit) =>
      removeBucketPage(
        dataFor(organization, uid, () => {}),
        limit,
      ),
  });
  function dataFor(
    owner: string,
    uid: string,
    authorize: NamespaceAuthority,
    signal?: AbortSignal,
  ): BucketData {
    return {
      store,
      organization,
      uid,
      table: dataTable(uid),
      chunks: chunksTable(uid),
      now,
      remote,
      signal,
      authorize: authority(owner, uid, authorize),
    };
  }
  return {
    ...target,
    binding(owner: string, uid: string, authorize: NamespaceAuthority, signal?: AbortSignal) {
      return bucketBinding(dataFor(owner, uid, authorize, signal));
    },
    async storagePolicy(owner: string, uid: string) {
      if (owner !== organization) throw new Error("Invalid bucket storage scope");
      return store.transact(owner, () => bucketStoragePolicy(uid));
    },
    async closeStorage(
      owner: string,
      uid: string,
      minuteStart: number,
      cuts: readonly number[] = [],
    ) {
      if (owner !== organization || !Array.isArray(cuts) || cuts.length > 64)
        throw new Error("Invalid bucket storage scope");
      return closeBucketStorage(store, organization, uid, minuteStart, [...cuts], now);
    },
    async operationsPolicy(owner: string, uid: string) {
      if (owner !== organization) throw new Error("Invalid bucket operations scope");
      return store.transact(owner, () => bucketOperationsPolicy(uid));
    },
    async readOperations(owner: string, uid: string, from: number, to: number) {
      if (owner !== organization) throw new Error("Invalid bucket operations scope");
      return readBucketOperations(store, organization, uid, from, to);
    },
    async closeOperations(
      owner: string,
      uid: string,
      minuteStart: number,
      cuts: readonly number[] = [],
    ) {
      if (owner !== organization || !Array.isArray(cuts) || cuts.length > 64)
        throw new Error("Invalid bucket operations scope");
      return closeBucketOperations(store, organization, uid, minuteStart, [...cuts], now);
    },
    // Operator maintenance only. No client controls transaction owner or
    // cleanup target. False means expired or retired rows may still remain.
    async collect(owner: string, uid: string) {
      const data = dataFor(owner, uid, () => {});
      const step = await runBucket(data, "write", () => collectBucketPage(data, cleanupRows));
      if (typeof step !== "function") return step;
      await step();
      return false;
    },
  };
}
