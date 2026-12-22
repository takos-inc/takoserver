import type { Job } from "../src/core/model.ts";
import {
  type BucketPort,
  createEdgeV2Target,
  createStoreReceiptStore,
  EDGE_V2_OBJECT_BUCKET_FORM,
} from "../src/edge-v2/index.ts";
import { get, put, remove, scan, type Store } from "../src/storage/transaction.ts";

const organization = "kv-recovery";
const resourceUid = "bucket";
const prefix = "edge-v2-bucket/";
const create: Job = {
  organization,
  resourceUid,
  action: "create",
  generation: 1,
  operationId: "create-objects-v2",
  spec: {},
  form: EDGE_V2_OBJECT_BUCKET_FORM,
};
const drop: Job = { ...create, action: "delete", generation: 2, operationId: "drop-objects-v2" };

function storeBucketPort(store: Store, remote?: R2Bucket): BucketPort {
  const metaBucket = "edge_v2_bucket_meta";
  const indexBucket = (uid: string) => `edge_v2_bucket_obj_${uid}`;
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
      const bucket = indexBucket(ctx.job.resourceUid);
      const allKeys: string[] = [];
      let after: string | null = null;
      for (;;) {
        const rows = await store.transact(ctx.job.organization, () => scan(bucket, "", after, 128));
        for (const row of rows) allKeys.push(row.key);
        if (rows.length < 128) break;
        after = rows.at(-1)?.key ?? null;
      }
      if (remote) {
        for (const key of allKeys) await remote.delete(`${prefix}${ctx.job.resourceUid}/${key}`);
      }
      await store.transact(ctx.job.organization, function* () {
        for (const key of allKeys) yield* remove(bucket, key);
        yield* remove(metaBucket, ctx.job.resourceUid);
      });
    },
    async observe(org, resource) {
      const exists = Boolean(await store.transact(org, () => get(metaBucket, resource.uid)));
      return { observed: { exists }, output: {}, observedAt: new Date().toISOString() };
    },
    async exportIndex(org, uid, cursor, limit) {
      const exists = Boolean(await store.transact(org, () => get(metaBucket, uid)));
      if (!exists) return null;
      const rows = await store.transact(org, () =>
        scan<{ size: number; etag: string; uploaded: string; bodyBase64: string }>(
          indexBucket(uid),
          "",
          cursor,
          limit + 1,
        ),
      );
      const hasMore = rows.length > limit;
      const slice = rows.slice(0, limit);
      return {
        objects: slice.map((r) => ({
          key: r.key,
          size: r.value.size,
          etag: r.value.etag,
          uploaded: r.value.uploaded,
          httpMetadata: { contentType: "application/octet-stream" },
          customMetadata: null,
        })),
        nextCursor: hasMore ? (slice.at(-1)?.key ?? null) : null,
      };
    },
    async exportObject(org, uid, key) {
      if (remote) {
        const obj = await remote.get(`${prefix}${uid}/${key}`);
        if (!obj) return null;
        const bytes = new Uint8Array(await obj.arrayBuffer());
        return { body: bytes, etag: obj.httpEtag, size: bytes.byteLength, httpMetadata: null };
      }
      const row = await store.transact(org, () =>
        get<{ size: number; etag: string; bodyBase64: string }>(indexBucket(uid), key),
      );
      if (!row) return null;
      const raw = atob(row.bodyBase64);
      const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
      return { body: bytes, etag: row.etag, size: bytes.byteLength, httpMetadata: null };
    },
  };
}

export async function bucketRecovery(store: Store, step: "seed" | "resume", remote?: R2Bucket) {
  const bucket = storeBucketPort(store, remote);
  const target = createEdgeV2Target({
    ports: { bucket },
    receipts: createStoreReceiptStore(store, "bucket_v2_recovery"),
  });
  const payload = new TextEncoder().encode("edge-v2-durable-object-payload");
  const idx = `edge_v2_bucket_obj_${resourceUid}`;
  if (step === "seed") {
    if ((await target.execute(create, {})).status !== "succeeded")
      throw new Error("Edge v2 ObjectBucket create failed");
    if (remote) await remote.put(`${prefix}${resourceUid}/hello.txt`, payload);
    await store.transact(organization, () =>
      put(idx, "hello.txt", {
        size: payload.byteLength,
        etag: '"etag-v2-hello"',
        uploaded: "2026-12-22T00:00:00.000Z",
        bodyBase64: btoa(String.fromCharCode(...payload)),
      }),
    );
    return;
  }
  if ((await target.reconcile(create)).status !== "succeeded")
    throw new Error("Edge v2 ObjectBucket receipt missing after restart");
  const index = await bucket.exportIndex(organization, resourceUid, null, 10);
  if (!index || index.objects.length !== 1 || index.objects[0]?.key !== "hello.txt")
    throw new Error("Edge v2 ObjectBucket index mismatch after restart");
  const obj = await bucket.exportObject(organization, resourceUid, "hello.txt");
  if (!obj || new TextDecoder().decode(obj.body as Uint8Array) !== "edge-v2-durable-object-payload")
    throw new Error("Edge v2 ObjectBucket payload mismatch after restart");
  if ((await target.execute(drop, {})).status !== "succeeded")
    throw new Error("Edge v2 ObjectBucket delete failed");
  if ((await bucket.exportIndex(organization, resourceUid, null, 10)) !== null)
    throw new Error("Edge v2 ObjectBucket still exists after delete");
}
