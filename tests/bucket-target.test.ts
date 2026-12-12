import { expect, test } from "bun:test";
import type { Job } from "../src/core/model.ts";
import { localBucketTarget, type BucketTargetOptions } from "../src/edge/bucket-target.ts";
import { CHUNK_BYTES, type ObjectBucketBinding } from "../src/edge/bucket-input.ts";
import { dataTable, chunksTable } from "../src/edge/bucket-storage.ts";
import { OBJECT_BUCKET_FORM as form } from "../src/edge/storage-forms.ts";
import { fetchStorageCatalog, fetchKvCatalog } from "../src/edge/fetch-forms.ts";
import { WORKER_VERSION_FORM } from "../src/edge/static-forms.ts";
import { remove, scan, type Store, type Transaction } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const organization = "objects";
const uid = "files";
const job: Job = {
  organization,
  resourceUid: uid,
  generation: 1,
  form,
  spec: {},
  operationId: "create",
  action: "create",
};
const drop: Job = { ...job, generation: 2, operationId: "drop", action: "delete" };
const text = async (binding: ObjectBucketBinding, key: string) => {
  const response = await binding.get(key);
  return response ? new Response(response.body).text() : null;
};
const error = (name: string) => ({ name });
function pendingStream() {
  const waiting = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        controller.enqueue(new TextEncoder().encode("new body"));
        waiting.resolve();
        await resume.promise;
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, waiting: waiting.promise, resume: resume.resolve };
}
async function setup(options: Partial<BucketTargetOptions> = {}) {
  const store = options.store ?? memoryStore();
  const open = () => localBucketTarget({ store, organization, cleanupRows: 4, ...options });
  const target = open();
  expect(await target.execute(job, {})).toMatchObject({
    status: "succeeded",
    observation: { observed: { bucketExists: true }, output: {} },
  });
  const binding = target.binding(organization, uid, () => {});
  async function collect() {
    for (let i = 0; i < 64; i++) if (await open().collect(organization, uid)) return;
    throw new Error("incomplete collection");
  }
  return { store, target, open, binding, collect };
}

test("ObjectBucket preserves a bounded read snapshot across overwrites and checks ranges at chunk boundaries", async () => {
  const { binding, store, collect } = await setup();
  const body = Uint8Array.from({ length: CHUNK_BYTES + 33 }, (_, i) => i % 251);
  const frozen = body.slice();
  const options = {
    contentType: "image/x-fixture",
    contentLength: body.length,
    ifNoneMatch: "*" as const,
  };
  const pending = binding.put("a", body.buffer, options);
  body.fill(255);
  options.contentType = "different";
  const first = await pending;
  expect(first.size).toBe(frozen.length);
  const head = await binding.head("a");
  expect(head).toEqual({
    ...first,
    contentType: "image/x-fixture",
    uploadedAtMillis: expect.any(Number),
  });
  const snapshot = await binding.get("a", {
    range: { offset: CHUNK_BYTES - 7, length: 500 },
    ifMatch: first.etag,
  });
  expect(snapshot).toMatchObject({
    ...first,
    partial: true,
    range: { offset: CHUNK_BYTES - 7, length: 40 },
  });
  await binding.put("a", "changed", { ifMatch: first.etag });
  expect(await text(binding, "a")).toBe("changed");
  expect(await new Response(snapshot!.body).bytes()).toEqual(frozen.slice(CHUNK_BYTES - 7));
  await collect();
  expect(
    await store.transact(organization, () => scan(chunksTable(uid), "", null, 4)),
  ).toHaveLength(1);
  await expect(binding.get("a", { ifMatch: first.etag })).rejects.toMatchObject(
    error("precondition_failed"),
  );
  await expect(binding.get("a", { range: { offset: 7 } })).rejects.toMatchObject(
    error("range_not_satisfiable"),
  );
  await binding.delete("a");
  await binding.delete("a");
  expect(await binding.head("a")).toBeNull();
  expect(await binding.get("a")).toBeNull();
  expect(await binding.list()).toEqual({ objects: [], truncated: false });
  const zero = await binding.put("empty", "", { contentLength: 0 });
  expect(zero.size).toBe(0);
  expect(await text(binding, "empty")).toBe("");
  await expect(binding.get("empty", { range: { offset: 0 } })).rejects.toMatchObject(
    error("range_not_satisfiable"),
  );
});

test("a conditional publish races another write only at EOF, and never exposes a staged body", async () => {
  const { binding, collect } = await setup();
  const old = await binding.put("object", "old");
  const producer = pendingStream();
  const write = binding.put("object", producer.stream, { ifMatch: old.etag });
  await producer.waiting;
  expect(await text(binding, "object")).toBe("old");
  await binding.put("object", "winner");
  producer.resume();
  await expect(write).rejects.toMatchObject(error("precondition_failed"));
  expect(await text(binding, "object")).toBe("winner");
  const many = await Promise.allSettled(
    ["first", "second"].map((value) => binding.put("race", value, { ifNoneMatch: "*" })),
  );
  expect(many.filter((v) => v.status === "fulfilled")).toHaveLength(1);
  expect(many.filter((v) => v.status === "rejected")).toMatchObject([
    { reason: error("precondition_failed") },
  ]);
  await collect();
});

test("list paginates UTF-8 names and delimiter prefixes with exact cursor scoping", async () => {
  let now = 100;
  const { binding, target, collect } = await setup({ now: () => now });
  const names = ["p/🍵", "p/\ue000", "p/\0", "p/支店/a", "p/支店/b", "p/a", "p/b", "p/﻿", "q/a"];
  for (const name of names) await binding.put(name, name);
  expect((await binding.list({ prefix: "p/" })).objects.map(({ key }) => key)).toEqual([
    "p/\0",
    "p/a",
    "p/b",
    "p/支店/a",
    "p/支店/b",
    "p/\ue000",
    "p/﻿",
    "p/🍵",
  ]);
  const first = await binding.list({ prefix: "p/", delimiter: "/", limit: 4 });
  expect(first.objects.map(({ key }) => key)).toEqual(["p/\0", "p/a", "p/b"]);
  expect(first.prefixes).toEqual(["p/支店/"]);
  expect(first.truncated).toBe(true);
  const opts = { prefix: "p/", delimiter: "/", cursor: first.cursor! };
  expect(await binding.list(opts)).toMatchObject({
    objects: [{ key: "p/\ue000" }, { key: "p/﻿" }, { key: "p/🍵" }],
    prefixes: [],
    truncated: false,
  });
  await expect(binding.list({ ...opts, prefix: "q/" })).rejects.toMatchObject(
    error("invalid_cursor"),
  );
  await expect(binding.list({ ...opts, delimiter: ":" })).rejects.toMatchObject(
    error("invalid_cursor"),
  );
  const other = { ...job, resourceUid: "other", operationId: "other" };
  await target.execute(other, {});
  const foreign = target.binding(organization, "other", () => {});
  await expect(foreign.list(opts)).rejects.toMatchObject(error("invalid_cursor"));
  expect(await foreign.head(names[0]!)).toBeNull();
  now += 1_000_000;
  await collect();
  await expect(binding.list(opts)).rejects.toMatchObject(error("invalid_cursor"));
});

test("multipart validates selected parts atomically, frees unused bytes, and keeps the old object on failure", async () => {
  const { binding, collect } = await setup();
  await binding.put("photo", "old");
  const { uploadId } = await binding.createMultipartUpload("photo", { contentType: "image/png" });
  const first = await binding.uploadPart("photo", uploadId, 1, "small");
  const final = await binding.uploadPart("photo", uploadId, 10, "tail");
  await binding.uploadPart("photo", uploadId, 3, "unselected");
  await expect(
    binding.completeMultipartUpload("photo", uploadId, [first, final]),
  ).rejects.toMatchObject(error("invalid_part"));
  await expect(binding.uploadPart("wrong", uploadId, 1, "x")).rejects.toMatchObject(
    error("upload_not_found"),
  );
  const body = new Uint8Array(5 * 1024 * 1024).fill(65);
  const large = await binding.uploadPart("photo", uploadId, 1, body.buffer);
  await expect(
    binding.completeMultipartUpload("photo", uploadId, [first, final]),
  ).rejects.toMatchObject(error("invalid_part"));
  await expect(
    binding.uploadPart(
      "photo",
      uploadId,
      1,
      new ReadableStream({
        start(c) {
          c.error(new Error("producer private"));
        },
      }),
    ),
  ).rejects.toMatchObject(error("backend_unavailable"));
  expect(await text(binding, "photo")).toBe("old");
  const done = await binding.completeMultipartUpload("photo", uploadId, [large, final]);
  expect(done.size).toBe(body.length + 4);
  await collect();
  expect(await binding.head("photo")).toMatchObject({ ...done, contentType: "image/png" });
  const tail = await binding.get("photo", { range: { offset: body.length - 2 } });
  expect(await new Response(tail!.body).text()).toBe("AAtail");
  await expect(binding.abortMultipartUpload("photo", uploadId)).rejects.toMatchObject(
    error("upload_not_found"),
  );
  const aborted = await binding.createMultipartUpload("photo");
  await binding.uploadPart("photo", aborted.uploadId, 3, "unused");
  await binding.abortMultipartUpload("photo", aborted.uploadId);
  await expect(binding.uploadPart("photo", aborted.uploadId, 4, "late")).rejects.toMatchObject(
    error("upload_not_found"),
  );
  expect(await binding.head("photo")).toMatchObject(done);
  await collect();
});

test("lost publication receipt does not re-send bytes or reclaim the committed object", async () => {
  const base = memoryStore();
  let dropped = 0;
  const store: Store = {
    async transact<T>(owner: string, make: () => Transaction<T>): Promise<T> {
      let committed = false;
      const result = await base.transact(owner, function* (): Transaction<T> {
        const tx = make();
        let step = tx.next();
        while (!step.done) {
          const q = step.value;
          if (q.op === "put" && q.key.startsWith("z:")) committed = true;
          step = tx.next(yield q);
        }
        return step.value;
      });
      if (committed && ++dropped === 1) throw new Error("lost post-commit ACK");
      return result;
    },
  };
  const { binding, open, collect } = await setup({ store });
  await expect(binding.put("body", "once")).rejects.toMatchObject(error("backend_unavailable"));
  await collect();
  expect(
    await text(
      open().binding(organization, uid, () => {}),
      "body",
    ),
  ).toBe("once");
  expect(dropped).toBe(1);
  expect(
    await base.transact(organization, () => scan(dataTable(uid), "z:", null, 10)),
  ).toHaveLength(1);
  expect(
    await base.transact(organization, () => scan(dataTable(uid), "w:", null, 10)),
  ).toHaveLength(0);
});

test("deleting a bucket fences a delayed post-EOF commit and cannot resurrect an old UID", async () => {
  const base = memoryStore();
  const stopped = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let count = 0;
  const { target, open } = await setup({ store: base });
  const delayed: Store = {
    async transact<T>(owner: string, run: () => Transaction<T>) {
      if (++count === 3) {
        stopped.resolve();
        await resume.promise;
      }
      return base.transact(owner, run);
    },
  };
  const binding = localBucketTarget({ store: delayed, organization }).binding(
    organization,
    uid,
    () => {},
  );
  const write = binding.put("blocked", "ready");
  await stopped.promise;
  let result = await target.execute(drop, {});
  for (let i = 0; i < 12 && result.status === "unknown"; i++) result = await open().reconcile(drop);
  expect(result.status).toBe("succeeded");
  resume.resolve();
  await expect(write).rejects.toMatchObject(error("backend_unavailable"));
  expect(await base.transact(organization, () => scan(dataTable(uid), "", null, 5))).toHaveLength(
    0,
  );
  expect(await base.transact(organization, () => scan(chunksTable(uid), "", null, 5))).toHaveLength(
    0,
  );
  await expect(binding.put("new", "data")).rejects.toMatchObject(error("backend_unavailable"));
});

test("an unacknowledged R2 write blocks retirement until the exact bytes are observed, and deletion resumes", async () => {
  let puts = 0;
  let hidden = true;
  let deletes = 0;
  const objects = new Map<string, Uint8Array>();
  const remote: NonNullable<BucketTargetOptions["remote"]> = {
    async put(key, body) {
      puts++;
      if (!(body instanceof Uint8Array)) throw new Error("expected bytes");
      objects.set(key, body.slice());
      throw new Error("lost acknowledgement");
    },
    async get(key) {
      const body = objects.get(key);
      return !body || hidden ? null : { body: new Response(body.slice().buffer).body! };
    },
    async delete(keys) {
      for (const key of [keys].flat()) objects.delete(key);
      if (++deletes === 1) throw new Error("lost cleanup acknowledgement");
    },
  };
  const { binding, target, open } = await setup({ remote });
  await expect(binding.put("unknown", "bytes")).rejects.toMatchObject(error("backend_unavailable"));
  expect(await binding.head("unknown")).toBeNull();
  await expect(target.execute(drop, {})).rejects.toThrow();
  await expect(open().reconcile(drop)).rejects.toThrow();
  expect(objects.size).toBe(1);
  expect(puts).toBe(1);
  hidden = false;
  expect((await open().reconcile(drop)).status).toBe("unknown");
  await expect(open().reconcile(drop)).rejects.toThrow();
  expect(objects.size).toBe(0);
  for (let i = 0; i < 16; i++) {
    const result = await open().reconcile(drop);
    if (result.status === "succeeded") break;
  }
  expect((await open().reconcile(drop)).status).toBe("succeeded");
  expect(puts).toBe(1);
});

test("authorization is rechecked at publication and every read, and force never reinitializes a missing bucket", async () => {
  const { target, binding, store } = await setup();
  expect(() => target.binding("wrong", uid, () => {})).toThrow();
  let stopped = false;
  const restricted = target.binding(organization, uid, (access) => {
    if (stopped && access === "write") throw new Error("expired");
  });
  await binding.put("saved", "old");
  const producer = pendingStream();
  const write = restricted.put("saved", producer.stream);
  await producer.waiting;
  stopped = true;
  producer.resume();
  await expect(write).rejects.toMatchObject(error("backend_unavailable"));
  expect(await text(restricted, "saved")).toBe("old");
  await store.transact(organization, () => remove("edge-bucket-namespace", uid));
  const update = { ...job, action: "update" as const, generation: 2, operationId: "update" };
  expect(await target.execute(update, {})).toMatchObject({
    status: "failed",
    effect: "none",
    code: "backend_unavailable",
    observation: { observed: { bucketExists: false }, output: {} },
  });
  await expect(binding.head("saved")).rejects.toMatchObject(error("backend_unavailable"));
});

test("the opt-in fetch storage profile binds only a ready exact ObjectBucket and rejects name collisions", () => {
  const spec = {
    worker: { resourceUid: "worker" },
    bundle: { resourceUid: "modules" },
    handlers: ["fetch"],
    bucketBindings: [{ name: "FILES", resource: { resourceUid: uid } }],
  };
  const version = (catalog: typeof fetchKvCatalog) =>
    catalog.find((f) => f.form === WORKER_VERSION_FORM)!;
  expect(() => version(fetchKvCatalog).validate(spec, [], null)).toThrow();
  const enabled = version(fetchStorageCatalog);
  expect(fetchStorageCatalog.every((f) => !f.listed)).toBe(true);
  expect(enabled.validate(spec, [], null).references.at(-1)?.forms).toEqual([form]);
  expect(() => enabled.validate({ ...spec, kvBindings: spec.bucketBindings }, [], null)).toThrow();
});
