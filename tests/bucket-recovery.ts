import type { Job } from "../src/core/model.ts";
import { localBucketTarget, type BucketTargetOptions } from "../src/edge/bucket-target.ts";
import { CHUNK_BYTES } from "../src/edge/bucket-input.ts";
import { chunksTable, dataTable } from "../src/edge/bucket-storage.ts";
import { OBJECT_BUCKET_FORM as form } from "../src/edge/storage-forms.ts";
import { get, put, scan, type Store } from "../src/storage/transaction.ts";

const organization = "kv-recovery";
const resourceUid = "bucket";
const create: Job = {
  organization,
  resourceUid,
  action: "create",
  generation: 1,
  operationId: "create-objects",
  spec: {},
  form,
};
const drop: Job = { ...create, action: "delete", generation: 2, operationId: "drop-objects" };
const key = "写真/\u0000🍵";
const reference = Uint8Array.from({ length: CHUNK_BYTES + 11 }, (_, i) => (i * 197) % 251);

export async function bucketRecovery(
  store: Store,
  step: "seed" | "resume",
  remote?: BucketTargetOptions["remote"],
) {
  const open = () => localBucketTarget({ organization, store, remote, cleanupRows: 5 });
  const target = open();
  const binding = target.binding(organization, resourceUid, () => {});
  if (step === "seed") {
    if ((await target.execute(create, {})).status !== "succeeded")
      throw new Error("Bucket creation failed");
    const written = await binding.put(
      key,
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(reference.subarray(0, 7));
          controller.enqueue(reference.subarray(7));
          controller.close();
        },
      }),
      { ifNoneMatch: "*", contentType: "image/example" },
    );
    const { uploadId } = await binding.createMultipartUpload("new");
    const part = await binding.uploadPart("new", uploadId, 2, "pending");
    await binding.put("first", "α");
    const page = await binding.list({ limit: 1 });
    if (!page.cursor || page.objects[0]?.key !== "first" || !page.truncated)
      throw new Error("Bucket first page failed");
    await store.transact(organization, () =>
      put("test-state", "objects", { uploadId, part, etag: written.etag, cursor: page.cursor }),
    );
    return;
  }
  if ((await target.reconcile(create)).status !== "succeeded")
    throw new Error("Bucket receipt missing");
  const state = await store.transact(organization, () =>
    get<{
      uploadId: string;
      part: { etag: string; partNumber: number };
      etag: string;
      cursor: string;
    }>("test-state", "objects"),
  );
  if (!state) throw new Error("Bucket recovery checkpoint missing");
  const head = await binding.head(key);
  if (
    head?.etag !== state.etag ||
    head.contentType !== "image/example" ||
    head.size !== reference.length
  )
    throw new Error("Bucket head changed");
  const page = await binding.list({ cursor: state.cursor });
  if (page.truncated || page.objects.length !== 1 || page.objects[0]?.key !== key)
    throw new Error("Bucket cursor changed");
  const obj = await binding.get(key, { range: { offset: CHUNK_BYTES - 4 }, ifMatch: state.etag });
  if (!obj || !obj.partial || obj.range?.length !== 15) throw new Error("Bucket range missing");
  const data = new Uint8Array(await new Response(obj.body).arrayBuffer());
  if (data.length !== 15 || !data.every((b, i) => b === reference[CHUNK_BYTES - 4 + i]))
    throw new Error("Bucket bytes changed");
  await binding.completeMultipartUpload("new", state.uploadId, [state.part]);
  const completed = await binding.get("new");
  if (!completed || (await new Response(completed.body).text()) !== "pending")
    throw new Error("Bucket part recovery failed");
  if ((await target.execute(drop, {})).status !== "unknown")
    throw new Error("Bucket retirement must page");
  for (let i = 0; i < 40; i++) {
    if ((await open().reconcile(drop)).status === "succeeded") {
      for (const table of [dataTable(resourceUid), chunksTable(resourceUid)]) {
        if ((await store.transact(organization, () => scan(table, "", null, 1))).length)
          throw new Error("Bucket retirement leaked storage");
      }
      return;
    }
  }
  throw new Error("Bucket retirement incomplete");
}
