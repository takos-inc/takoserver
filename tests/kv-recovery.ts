import type { Job } from "../src/core/model.ts";
import {
  createEdgeV2Target,
  createStoreReceiptStore,
  EDGE_V2_KV_NAMESPACE_FORM,
  type KvPort,
} from "../src/edge-v2/index.ts";
import { get, put, remove, scan, type Store } from "../src/storage/transaction.ts";

const org = "kv-recovery";
const create: Job = {
  organization: org,
  resourceUid: "sample",
  form: EDGE_V2_KV_NAMESPACE_FORM,
  operationId: "kv-v2-create",
  action: "create",
  generation: 1,
  spec: {},
};
const drop: Job = { ...create, operationId: "kv-v2-remove", action: "delete", generation: 2 };

function storeKvPort(store: Store): KvPort {
  const metaBucket = "edge_v2_kv_meta";
  const dataBucket = (uid: string) => `edge_v2_kv_data_${uid}`;
  return {
    async create(ctx) {
      await store.transact(ctx.job.organization, () =>
        put(metaBucket, ctx.job.resourceUid, { createdAt: ctx.now() }),
      );
      return {
        observed: { exists: true },
        output: {},
        observedAt: new Date(ctx.now()).toISOString(),
      };
    },
    async remove(ctx) {
      await store.transact(ctx.job.organization, function* () {
        const bucket = dataBucket(ctx.job.resourceUid);
        for (;;) {
          const rows = yield* scan(bucket, "", null, 128);
          for (const row of rows) yield* remove(bucket, row.key);
          if (rows.length < 128) break;
        }
        yield* remove(metaBucket, ctx.job.resourceUid);
      });
    },
    async observe(organization, resource) {
      const exists = Boolean(
        await store.transact(organization, () => get(metaBucket, resource.uid)),
      );
      return {
        observed: { exists },
        output: {},
        observedAt: new Date().toISOString(),
      };
    },
    async exportPage(organization, resourceUid, cursor, limit) {
      const exists = Boolean(
        await store.transact(organization, () => get(metaBucket, resourceUid)),
      );
      if (!exists) return null;
      const rows = await store.transact(organization, () =>
        scan<{ valueBase64: string; metadata: unknown; expiration: number | null }>(
          dataBucket(resourceUid),
          "",
          cursor,
          limit + 1,
        ),
      );
      const hasMore = rows.length > limit;
      const slice = rows.slice(0, limit);
      return {
        entries: slice.map((r) => ({
          key: r.key,
          valueBase64: r.value.valueBase64,
          metadata: r.value.metadata,
          expiration: r.value.expiration,
        })),
        nextCursor: hasMore ? (slice.at(-1)?.key ?? null) : null,
      };
    },
  };
}

export async function kvRecovery(store: Store, step: "seed" | "resume") {
  const kv = storeKvPort(store);
  const target = createEdgeV2Target({
    ports: { kv },
    receipts: createStoreReceiptStore(store, "kv_v2_recovery"),
  });
  const dataBucket = `edge_v2_kv_data_${create.resourceUid}`;
  if (step === "seed") {
    if ((await target.execute(create, {})).status !== "succeeded")
      throw new Error("Edge v2 KV create failed");
    await store.transact(org, function* () {
      yield* put(dataBucket, "alpha", {
        valueBase64: "aGVsbG8=",
        metadata: { label: "a" },
        expiration: null,
      });
      yield* put(dataBucket, "beta", { valueBase64: "d29ybGQ=", metadata: null, expiration: null });
    });
    return;
  }
  if ((await target.reconcile(create)).status !== "succeeded")
    throw new Error("Edge v2 KV create receipt missing after restart");
  const page1 = await kv.exportPage(org, create.resourceUid, null, 1);
  if (!page1 || page1.entries[0]?.key !== "alpha" || page1.nextCursor !== "alpha")
    throw new Error("Edge v2 KV export page 1 mismatch after restart");
  const page2 = await kv.exportPage(org, create.resourceUid, page1.nextCursor, 1);
  if (!page2 || page2.entries[0]?.key !== "beta" || page2.nextCursor !== null)
    throw new Error("Edge v2 KV export page 2 mismatch after restart");
  if ((await target.execute(drop, {})).status !== "succeeded")
    throw new Error("Edge v2 KV delete failed");
  if ((await kv.exportPage(org, create.resourceUid, null, 10)) !== null)
    throw new Error("Edge v2 KV still present after delete");
}
