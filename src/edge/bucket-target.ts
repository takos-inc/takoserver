import { bucketBinding } from "./bucket-binding.ts";
import {
  type BucketData,
  chunksTable,
  collectBucketPage,
  dataTable,
  removeBucketPage,
  runBucket,
} from "./bucket-storage.ts";
import {
  namespaceTarget,
  type NamespaceAuthority,
  type NamespaceTargetOptions,
} from "./namespace-target.ts";
import { OBJECT_BUCKET_FORM, objectBucketObservation } from "./storage-forms.ts";

export type BucketTargetOptions = NamespaceTargetOptions & {
  // Omit for transaction-local storage. Bind only an operator-owned, private
  // bucket with stable placement for the lifetime of this target.
  remote?: BucketData["remote"];
};

export function localBucketTarget(options: BucketTargetOptions) {
  const { store, organization, remote, now = Date.now, cleanupRows = 64 } = options;
  const { target, authority } = namespaceTarget(options, {
    name: "edge-bucket",
    form: OBJECT_BUCKET_FORM,
    observation: objectBucketObservation,
    retirementCode: "retirement_failed",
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
