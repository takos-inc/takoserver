import { describe, expect, test } from "bun:test";
import type { Job } from "../src/core/model.ts";
import {
  claimActorExecution,
  recordActorStop,
  stageActorCompletion,
} from "../src/edge/actor-execution.ts";
import { CONTAINER_FORM } from "../src/edge/container-form.ts";
import { recordContainerSampleTx } from "../src/edge/container-meter.ts";
import {
  ACTOR_DURATION_METER,
  ACTOR_REQUESTS_METER,
  ACTOR_STORAGE_METER,
  actorStoragePolicy,
  BUCKET_CLASS_A_OPS_METER,
  BUCKET_CLASS_B_OPS_METER,
  BUCKET_STORAGE_METER,
  CONTAINER_EGRESS_BYTES_METER,
  CONTAINER_IMAGE_STORAGE_METER,
  CONTAINER_MEMORY_MIB_SECONDS_METER,
  CONTAINER_VCPU_MS_METER,
  type ContainerExecutionPlan,
  type ContainerNativeTotals,
  type ContainerRuntimePort,
  classifyBucketOperation,
  closeActorStorage,
  createContainerTarget,
  type DeliveredBatch,
  KV_DELETES_METER,
  KV_LISTS_METER,
  KV_READS_METER,
  KV_STORAGE_METER,
  KV_WRITES_METER,
  localBucketTarget,
  localKvTarget,
  localQueueTarget,
  QUEUE_OPERATIONS_METER,
  type QueueRuntimePort,
  retireActorStorage,
  setActorStorageBytes,
  startActorStorage,
  updateActorStorage,
  verifyActorStorage,
  verifyBucketOperations,
  verifyBucketStorage,
  verifyContainerLedger,
  verifyKvOperations,
  verifyKvStorage,
  verifyQueueOperations,
} from "../src/edge/index.ts";
import {
  AT_LEAST_ONCE_QUEUE_FORM,
  type ConsumerSpec,
  QUEUE_CONSUMER_FORM,
} from "../src/edge/queue-forms.ts";
import { EDGE_KV_NAMESPACE_FORM, OBJECT_BUCKET_FORM } from "../src/edge/storage-forms.ts";
import { scan } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const MINUTE = Date.UTC(2026, 11, 15, 0, 0);

describe("Frozen Edge Meters 1.0.0 exact URLs & barrel exports", () => {
  test("all frozen Edge Meter ExactUrl constants match specification", () => {
    expect(KV_READS_METER).toBe("https://edge.forms.takoform.com/meters/kv-reads/1.0.0");
    expect(KV_WRITES_METER).toBe("https://edge.forms.takoform.com/meters/kv-writes/1.0.0");
    expect(KV_DELETES_METER).toBe("https://edge.forms.takoform.com/meters/kv-deletes/1.0.0");
    expect(KV_LISTS_METER).toBe("https://edge.forms.takoform.com/meters/kv-lists/1.0.0");
    expect(KV_STORAGE_METER).toBe(
      "https://edge.forms.takoform.com/meters/kv-storage-byte-seconds/1.0.0",
    );
    expect(BUCKET_CLASS_A_OPS_METER).toBe(
      "https://edge.forms.takoform.com/meters/bucket-class-a-ops/1.0.0",
    );
    expect(BUCKET_CLASS_B_OPS_METER).toBe(
      "https://edge.forms.takoform.com/meters/bucket-class-b-ops/1.0.0",
    );
    expect(BUCKET_STORAGE_METER).toBe(
      "https://edge.forms.takoform.com/meters/bucket-storage-byte-seconds/1.0.0",
    );
    expect(QUEUE_OPERATIONS_METER).toBe(
      "https://edge.forms.takoform.com/meters/queue-operations/1.0.0",
    );
    expect(ACTOR_REQUESTS_METER).toBe(
      "https://edge.forms.takoform.com/meters/actor-requests/1.0.0",
    );
    expect(ACTOR_DURATION_METER).toBe(
      "https://edge.forms.takoform.com/meters/actor-duration-ms/1.0.0",
    );
    expect(ACTOR_STORAGE_METER).toBe(
      "https://edge.forms.takoform.com/meters/actor-storage-byte-seconds/1.0.0",
    );
    expect(CONTAINER_VCPU_MS_METER).toBe(
      "https://edge.forms.takoform.com/meters/container-vcpu-ms/1.0.0",
    );
    expect(CONTAINER_MEMORY_MIB_SECONDS_METER).toBe(
      "https://edge.forms.takoform.com/meters/container-memory-mib-seconds/1.0.0",
    );
    expect(CONTAINER_EGRESS_BYTES_METER).toBe(
      "https://edge.forms.takoform.com/meters/container-egress-bytes/1.0.0",
    );
    expect(CONTAINER_IMAGE_STORAGE_METER).toBe(
      "https://edge.forms.takoform.com/meters/container-image-storage-byte-seconds/1.0.0",
    );
  });
});

describe("EdgeKVNamespace 5 meters + bounded TTL sweep", () => {
  const organization = "kv-meter-org";
  const kvJob = (uid: string, action: "create" | "delete"): Job => ({
    organization,
    resourceUid: uid,
    form: EDGE_KV_NAMESPACE_FORM,
    spec: {},
    action,
    generation: action === "create" ? 1 : 2,
    operationId: `${uid}-${action}`,
  });

  test("tracks reads, writes, deletes, lists, and UTF-8 key+value byte-seconds with cuts & replay", async () => {
    const store = memoryStore();
    let tick = MINUTE + 1_000;
    const open = (metered = false) =>
      localKvTarget({
        store,
        organization,
        now: () => tick,
        cleanupRows: 4,
        ...(metered ? { storageMeter: { maximumBytes: 50 } } : {}),
      });
    const target = open(true);
    expect(await target.execute(kvJob("kv1", "create"), {})).toMatchObject({ status: "succeeded" });
    const binding = target.binding(organization, "kv1", () => {});

    // At +2s: put("あ", "bc") -> key "あ" = 3 UTF-8 bytes, value "bc" = 2 bytes -> 5 bytes.
    tick = MINUTE + 2_000;
    await binding.put("あ", "bc");
    // Missing read + hit read + getWithMetadata hit + invalid cursor (must not count!) + valid list
    expect(await binding.get("absent")).toBeNull();
    expect(await binding.get("あ")).not.toBeNull();
    expect(await binding.getWithMetadata("あ")).not.toBeNull();
    await expect(
      binding.list({ cursor: "cur_00000000000000000000000000000000" }),
    ).rejects.toThrow();
    expect((await binding.list()).keys).toEqual([{ name: "あ" }]);

    // At +5s: overwrite "あ" -> "1234567" (3 + 7 = 10 bytes), and capacity overflow must roll back!
    tick = MINUTE + 5_000;
    await binding.put("あ", "1234567");
    await expect(binding.put("overflow", "x".repeat(45))).rejects.toThrow();

    // At +7s: delete existing + delete absent (both count as kv-deletes)
    tick = MINUTE + 7_000;
    await binding.delete("あ");
    await binding.delete("never-existed");

    // At +10s: retire namespace
    tick = MINUTE + 10_000;
    let del = await target.execute(kvJob("kv1", "delete"), {});
    for (let i = 0; del.status === "unknown" && i < 20; i++)
      del = await open().reconcile(kvJob("kv1", "delete"));
    expect(del).toMatchObject({ status: "succeeded" });

    const cuts = [MINUTE + 5_000];
    const storage = await target.closeStorage(organization, "kv1", MINUTE, cuts);
    // [1s,2s): 0; [2s,5s): 5*3000=15000; [5s,7s): 10*2000=20000; [7s,10s): 0 => total 35000 byte-ms = 35 byte-s
    expect(storage).toEqual({
      resourceUid: "kv1",
      meter: KV_STORAGE_METER,
      maximumBytes: 50,
      from: MINUTE + 1_000,
      to: MINUTE + 10_000,
      byteMilliseconds: "35000",
      quantity: "35",
      parts: [
        { from: MINUTE + 1_000, to: MINUTE + 5_000, byteMilliseconds: "15000", quantity: "15" },
        { from: MINUTE + 5_000, to: MINUTE + 10_000, byteMilliseconds: "20000", quantity: "20" },
      ],
    });
    verifyKvStorage(storage, "kv1", 50, MINUTE + 1_000, MINUTE + 10_000, cuts);

    const ops = await target.closeOperations(organization, "kv1", MINUTE, cuts);
    expect(ops).toEqual({
      resourceUid: "kv1",
      from: MINUTE + 1_000,
      to: MINUTE + 10_000,
      meters: {
        reads: KV_READS_METER,
        writes: KV_WRITES_METER,
        deletes: KV_DELETES_METER,
        lists: KV_LISTS_METER,
      },
      reads: "3",
      writes: "2",
      deletes: "2",
      lists: "1",
      parts: [
        {
          from: MINUTE + 1_000,
          to: MINUTE + 5_000,
          reads: "3",
          writes: "1",
          deletes: "0",
          lists: "1",
        },
        {
          from: MINUTE + 5_000,
          to: MINUTE + 10_000,
          reads: "0",
          writes: "1",
          deletes: "2",
          lists: "0",
        },
      ],
    });
    verifyKvOperations(ops, "kv1", MINUTE + 1_000, MINUTE + 10_000, cuts);

    // Idempotent replay across restart (without storageMeter option)
    tick = MINUTE + 60_000;
    const restarted = open(false);
    expect(await restarted.closeStorage(organization, "kv1", MINUTE, cuts)).toEqual(storage);
    expect(await restarted.closeOperations(organization, "kv1", MINUTE, cuts)).toEqual(ops);
  });

  test("bounded collectExpired sweeps unread expired entries and reduces kv-storage-byte-seconds accurately", async () => {
    const store = memoryStore();
    let tick = MINUTE;
    const target = localKvTarget({
      store,
      organization,
      now: () => tick,
      storageMeter: { maximumBytes: 1_000 },
    });
    expect(await target.execute(kvJob("kv-ttl", "create"), {})).toMatchObject({
      status: "succeeded",
    });
    const binding = target.binding(organization, "kv-ttl", () => {});

    // Write 5 entries with 60s TTL (each key "kN" = 2 bytes, value "12345678" = 8 bytes -> 10 bytes each)
    for (let i = 0; i < 5; i++) {
      await binding.put(`k${i}`, "12345678", { expirationTtlSeconds: 60 });
    }
    // Overwrite k0 with a longer TTL (120s) to verify stale expiry index doesn't delete live entry!
    await binding.put("k0", "12345678", { expirationTtlSeconds: 120 });
    // Write 1 permanent entry ("perm" = 4 bytes, "abcdef" = 6 bytes -> 10 bytes)
    await binding.put("perm", "abcdef");
    // Total stored bytes = 60 bytes during [MINUTE, MINUTE + 60_000)

    // Close minute 0 at MINUTE + 60_000 before sweep (60 bytes * 60s = 3600 byte-seconds)
    tick = MINUTE + 60_000;
    const min0 = await target.closeStorage(organization, "kv-ttl", MINUTE);
    expect(min0.quantity).toBe("3600");

    // At MINUTE + 70_000, k1..k4 have expired (expiresAt = MINUTE + 60_000), k0 & perm are still live.
    // Sweep in bounded pages of limit = 2 WITHOUT ever calling get()!
    tick = MINUTE + 70_000;
    const page1 = await target.collectExpired(organization, "kv-ttl", tick, 2);
    expect(page1).toEqual({ removed: 2, freedBytes: 20, complete: false });
    const page2 = await target.collectExpired(organization, "kv-ttl", tick, 2);
    expect(page2).toEqual({ removed: 2, freedBytes: 20, complete: true });
    // Idempotent extra sweep does nothing
    const page3 = await target.collectExpired(organization, "kv-ttl", tick, 2);
    expect(page3).toEqual({ removed: 0, freedBytes: 0, complete: true });

    // k0 (120s TTL) and perm are still intact, and expired backing rows are physically removed!
    expect(await binding.get("k0")).not.toBeNull();
    expect(await binding.get("perm")).not.toBeNull();
    const rawKeys = await store.transact(organization, () =>
      scan("edge-kv-v1:kv-ttl", "k:", null, 20),
    );
    expect(rawKeys).toHaveLength(2);

    // Close minute 1 at MINUTE + 120_000:
    // [60s, 70s): 60 bytes * 10s = 600 byte-s; [70s, 120s): 20 bytes * 50s = 1000 byte-s => total 1600
    tick = MINUTE + 120_000;
    const min1 = await target.closeStorage(organization, "kv-ttl", MINUTE + 60_000, [
      MINUTE + 70_000,
    ]);
    expect(min1.quantity).toBe("1600");
    expect(min1.parts.map((p) => p.quantity)).toEqual(["600", "1000"]);

    // Lazy expiry via get("k0") at MINUTE + 125_000 drops k0 (10 bytes), leaving only perm (10 bytes)
    tick = MINUTE + 125_000;
    expect(await binding.get("k0")).toBeNull();
    // Subsequent collectExpired sees nothing left to free (no double subtraction!)
    expect(await target.collectExpired(organization, "kv-ttl", tick, 10)).toEqual({
      removed: 0,
      freedBytes: 0,
      complete: true,
    });
    tick = MINUTE + 180_000;
    const min2 = await target.closeStorage(organization, "kv-ttl", MINUTE + 120_000);
    // [120s, 125s): 20 * 5 = 100; [125s, 180s): 10 * 55 = 550 => total 650
    expect(min2.quantity).toBe("650");
  });

  test("closed KV operations interval rejects backdated operations", async () => {
    const store = memoryStore();
    let tick = MINUTE;
    const target = localKvTarget({
      store,
      organization,
      now: () => tick,
      operationsMeter: true,
    });
    await target.execute(kvJob("kv-fence", "create"), {});
    const binding = target.binding(organization, "kv-fence", () => {});
    await binding.put("a", "1");
    tick = MINUTE + 60_000;
    const closed = await target.closeOperations(organization, "kv-fence", MINUTE);
    expect(closed.writes).toBe("1");
    tick = MINUTE + 30_000;
    await expect(binding.put("late", "x")).rejects.toThrow();
    await expect(binding.get("a")).rejects.toThrow();
    tick = MINUTE + 60_000;
    expect(await target.closeOperations(organization, "kv-fence", MINUTE)).toEqual(closed);
  });

  test("same-millisecond and exact minute-boundary KV operations + retirement never drop ops (H5)", async () => {
    const store = memoryStore();
    // Case 1: mid-minute op + retirement in the exact same millisecond (at === retiredAt)
    let tick = MINUTE + 1_000;
    const target = localKvTarget({
      store,
      organization,
      now: () => tick,
      storageMeter: { maximumBytes: 1_000 },
    });
    expect(await target.execute(kvJob("kv-same-ms", "create"), {})).toMatchObject({
      status: "succeeded",
    });
    const kv1 = target.binding(organization, "kv-same-ms", () => {});
    tick = MINUTE + 10_000;
    await kv1.put("k", "val");
    expect(await kv1.get("k")).not.toBeNull();
    expect(await target.execute(kvJob("kv-same-ms", "delete"), {})).toMatchObject({
      status: "succeeded",
    });
    const midOps = await target.closeOperations(organization, "kv-same-ms", MINUTE);
    expect(midOps.from).toBe(MINUTE + 1_000);
    expect(midOps.to).toBe(MINUTE + 10_000);
    expect(midOps.writes).toBe("1");
    expect(midOps.reads).toBe("1");
    verifyKvOperations(midOps, "kv-same-ms", MINUTE + 1_000, MINUTE + 10_000, []);

    // Case 2: Minute 0 closed, then op + retirement at exact UTC minute boundary (MINUTE + 60_000)
    tick = MINUTE;
    expect(await target.execute(kvJob("kv-boundary", "create"), {})).toMatchObject({
      status: "succeeded",
    });
    const kv2 = target.binding(organization, "kv-boundary", () => {});
    tick = MINUTE + 5_000;
    await kv2.put("a", "1");
    tick = MINUTE + 60_000;
    const min0 = await target.closeOperations(organization, "kv-boundary", MINUTE);
    expect(min0.writes).toBe("1");
    // Exact boundary op + immediate delete at MINUTE + 60_000
    await kv2.put("b", "2");
    expect(await target.execute(kvJob("kv-boundary", "delete"), {})).toMatchObject({
      status: "succeeded",
    });
    // Minute 0 replay stays unchanged; Minute 1 closes cleanly at [60_000, 60_001) with boundary op!
    tick = MINUTE + 60_001;
    expect(await target.closeOperations(organization, "kv-boundary", MINUTE)).toEqual(min0);
    const min1 = await target.closeOperations(organization, "kv-boundary", MINUTE + 60_000);
    expect(min1.from).toBe(MINUTE + 60_000);
    expect(min1.to).toBe(MINUTE + 60_001);
    expect(min1.writes).toBe("1");
    verifyKvOperations(min1, "kv-boundary", MINUTE + 60_000, MINUTE + 60_001, []);
  });
});

describe("ObjectBucket Class A & Class B operations meters", () => {
  const organization = "bucket-ops-org";
  const bucketJob = (uid: string, action: "create" | "delete"): Job => ({
    organization,
    resourceUid: uid,
    form: OBJECT_BUCKET_FORM,
    spec: {},
    action,
    generation: action === "create" ? 1 : 2,
    operationId: `${uid}-${action}`,
  });

  test("classifies all 9 ObjectBucket operations per Edge Meters 1.0.0 and replays across cuts & restart", async () => {
    expect(classifyBucketOperation("put")).toBe("classA");
    expect(classifyBucketOperation("createMultipartUpload")).toBe("classA");
    expect(classifyBucketOperation("uploadPart")).toBe("classA");
    expect(classifyBucketOperation("completeMultipartUpload")).toBe("classA");
    expect(classifyBucketOperation("abortMultipartUpload")).toBe("classA");
    expect(classifyBucketOperation("list")).toBe("classA");
    expect(classifyBucketOperation("delete")).toBe("classA");
    expect(classifyBucketOperation("get")).toBe("classB");
    expect(classifyBucketOperation("head")).toBe("classB");

    const store = memoryStore();
    let tick = MINUTE + 1_000;
    const open = (metered = false) =>
      localBucketTarget({
        store,
        organization,
        now: () => tick,
        cleanupRows: 4,
        ...(metered ? { storageMeter: { maximumBytes: 2_000_000 } } : {}),
      });
    const target = open(true);
    expect(await target.execute(bucketJob("b1", "create"), {})).toMatchObject({
      status: "succeeded",
    });
    const binding = target.binding(organization, "b1", () => {});

    // First half [1s, 30s):
    tick = MINUTE + 2_000;
    // Multi-chunk put (> 512 KiB) must count as 1 Class A op!
    const large = new Uint8Array(600_000).fill(7);
    const putRes = await binding.put("big", large.buffer); // Class A #1
    // Failed precondition must NOT count!
    await expect(binding.put("big", "nope", { ifMatch: "wrong" })).rejects.toThrow();
    // head hit + head miss + get hit (multi-chunk) + get miss -> 4 Class B ops
    expect((await binding.head("big"))?.size).toBe(600_000); // Class B #1
    expect(await binding.head("missing")).toBeNull(); // Class B #2
    const got = await binding.get("big"); // Class B #3
    expect(got && (await new Response(got.body).bytes()).byteLength).toBe(600_000);
    expect(await binding.get("missing")).toBeNull(); // Class B #4
    // Failed range get must NOT count!
    await expect(binding.get("big", { range: { offset: 999_999 } })).rejects.toThrow();
    await binding.list(); // Class A #2

    // Second half [30s, 60s): multipart create + uploadPart + complete + create + abort + delete
    tick = MINUTE + 35_000;
    const mp1 = await binding.createMultipartUpload("mp"); // Class A #3
    const part1 = await binding.uploadPart("mp", mp1.uploadId, 1, "hello"); // Class A #4
    await binding.completeMultipartUpload("mp", mp1.uploadId, [part1]); // Class A #5
    const mp2 = await binding.createMultipartUpload("aborted"); // Class A #6
    await binding.abortMultipartUpload("aborted", mp2.uploadId); // Class A #7
    await binding.delete("big"); // Class A #8
    await binding.delete("missing"); // Class A #9
    expect(putRes.size).toBe(600_000);

    tick = MINUTE + 60_000;
    const cuts = [MINUTE + 30_000];
    const ops = await target.closeOperations(organization, "b1", MINUTE, cuts);
    expect(ops).toEqual({
      resourceUid: "b1",
      from: MINUTE + 1_000,
      to: MINUTE + 60_000,
      meters: {
        classA: BUCKET_CLASS_A_OPS_METER,
        classB: BUCKET_CLASS_B_OPS_METER,
      },
      classA: "9",
      classB: "4",
      parts: [
        { from: MINUTE + 1_000, to: MINUTE + 30_000, classA: "2", classB: "4" },
        { from: MINUTE + 30_000, to: MINUTE + 60_000, classA: "7", classB: "0" },
      ],
    });
    verifyBucketOperations(ops, "b1", MINUTE + 1_000, MINUTE + 60_000, cuts);

    // Storage meter continues working seamlessly alongside ops meter!
    const storage = await target.closeStorage(organization, "b1", MINUTE, cuts);
    verifyBucketStorage(storage, "b1", 2_000_000, MINUTE + 1_000, MINUTE + 60_000, cuts);
    expect(storage.meter).toBe(BUCKET_STORAGE_METER);

    // Restart readback is idempotent and backdated ops are rejected
    const restarted = open(false);
    expect(await restarted.closeOperations(organization, "b1", MINUTE, cuts)).toEqual(ops);
    tick = MINUTE + 50_000;
    await expect(restarted.binding(organization, "b1", () => {}).head("mp")).rejects.toThrow();
  });

  test("same-millisecond and exact minute-boundary Bucket operations + retirement never drop ops (H5)", async () => {
    const store = memoryStore();
    // Case 1: mid-minute op + retirement in the exact same millisecond
    let tick = MINUTE + 1_000;
    const target = localBucketTarget({
      store,
      organization,
      now: () => tick,
      storageMeter: { maximumBytes: 1_000_000 },
    });
    expect(await target.execute(bucketJob("b-same-ms", "create"), {})).toMatchObject({
      status: "succeeded",
    });
    const b1 = target.binding(organization, "b-same-ms", () => {});
    tick = MINUTE + 15_000;
    await b1.put("obj", "hello");
    await b1.head("obj");
    let del1 = await target.execute(bucketJob("b-same-ms", "delete"), {});
    for (let i = 0; del1.status === "unknown" && i < 10; i++)
      del1 = await target.reconcile(bucketJob("b-same-ms", "delete"));
    expect(del1).toMatchObject({ status: "succeeded" });
    const midOps = await target.closeOperations(organization, "b-same-ms", MINUTE);
    expect(midOps.from).toBe(MINUTE + 1_000);
    expect(midOps.to).toBe(MINUTE + 15_000);
    expect(midOps.classA).toBe("1");
    expect(midOps.classB).toBe("1");
    verifyBucketOperations(midOps, "b-same-ms", MINUTE + 1_000, MINUTE + 15_000, []);

    // Case 2: Minute 0 closed, then op + retirement at exact UTC minute boundary
    tick = MINUTE;
    expect(await target.execute(bucketJob("b-boundary", "create"), {})).toMatchObject({
      status: "succeeded",
    });
    const b2 = target.binding(organization, "b-boundary", () => {});
    tick = MINUTE + 5_000;
    await b2.put("x", "1");
    tick = MINUTE + 60_000;
    const min0 = await target.closeOperations(organization, "b-boundary", MINUTE);
    expect(min0.classA).toBe("1");
    await b2.head("x");
    let del2 = await target.execute(bucketJob("b-boundary", "delete"), {});
    for (let i = 0; del2.status === "unknown" && i < 10; i++)
      del2 = await target.reconcile(bucketJob("b-boundary", "delete"));
    expect(del2).toMatchObject({ status: "succeeded" });
    tick = MINUTE + 60_001;
    expect(await target.closeOperations(organization, "b-boundary", MINUTE)).toEqual(min0);
    const min1 = await target.closeOperations(organization, "b-boundary", MINUTE + 60_000);
    expect(min1.from).toBe(MINUTE + 60_000);
    expect(min1.to).toBe(MINUTE + 60_001);
    expect(min1.classA).toBe("0");
    expect(min1.classB).toBe("1");
    verifyBucketOperations(min1, "b-boundary", MINUTE + 60_000, MINUTE + 60_001, []);
  });
});

describe("Queue operations meter (queue-operations/1.0.0)", () => {
  const organization = "queue-meter-org";
  const queueSpec = { messageRetentionSeconds: 300, deliveryDelaySeconds: 0 };
  const consumerSpec: ConsumerSpec = {
    queue: { resourceUid: "q-src" },
    worker: { resourceUid: "w1" },
    maxBatchSize: 10,
    maxBatchTimeoutSeconds: 0,
    maxConcurrency: 1,
    maxRetries: 1,
    retryDelaySeconds: 0,
    deadLetterQueue: { resourceUid: "q-dlq" },
  };
  const qJob = (
    form: string,
    uid: string,
    action: Job["action"],
    generation: number,
    spec: Job["spec"] = {},
  ): Job => ({
    organization,
    form,
    resourceUid: uid,
    action,
    generation,
    spec,
    operationId: `${uid}-${action}-${generation}`,
  });

  test("tracks sends, deliveries, explicit ack/retry, DLQ transfers, and excludes not_invoked & implicit ack", async () => {
    const store = memoryStore();
    let tick = MINUTE + 1_000;
    let handler: (batch: DeliveredBatch) => Promise<undefined | "not_invoked"> = async () =>
      undefined;
    let allowRetire = true;
    const port: QueueRuntimePort = {
      queueName: async () => "jobs",
      verifyConsumer: async () => "ready",
      invoke: async (_w, batch) => handler(batch),
      retire: async () => allowRetire,
    };
    const open = (metered = false) =>
      localQueueTarget({
        store,
        organization,
        port,
        now: () => tick,
        leaseMs: 1_000,
        pageSize: 8,
        ...(metered ? { operationsMeter: true } : {}),
      });
    const target = open(true);
    await target.queueTarget.execute(
      qJob(AT_LEAST_ONCE_QUEUE_FORM, "q-src", "create", 1, queueSpec),
      {},
    );
    await target.queueTarget.execute(
      qJob(AT_LEAST_ONCE_QUEUE_FORM, "q-dlq", "create", 1, queueSpec),
      {},
    );
    await target.consumerTarget.execute(
      qJob(QUEUE_CONSUMER_FORM, "c1", "create", 1, consumerSpec),
      {},
    );

    const producer = target.producer(organization, "q-src", () => {});
    // At +2s: send 1 + sendBatch 2 => 3 sends
    tick = MINUTE + 2_000;
    await producer.send("m1");
    const [m2, m3] = await producer.sendBatch([{ body: "m2" }, { body: "m3" }]);
    if (!m2 || !m3) throw new Error("Missing batch message IDs");

    // At +5s: not_invoked must record 0 delivery attempts!
    tick = MINUTE + 5_000;
    handler = async () => "not_invoked";
    expect(await target.dispatch("c1")).toBe("unavailable");

    // At +10s: dispatch delivers all 3 messages (3 deliveries):
    // - explicit ack(m2) -> 1 ack
    // - explicit retry(m3) -> 1 retry
    // - m1 left unsettled -> implicitly acked on handler success (0 explicit acks!)
    tick = MINUTE + 10_000;
    handler = async (batch) => {
      await batch.acknowledge(m2);
      await batch.retry(m3);
      return undefined;
    };
    expect(await target.dispatch("c1")).toBe("delivered");

    // At +40s: dispatch m3 second time (1 delivery); explicit retryAll exceeds maxRetries=1 -> 1 retry + 1 dead_letter!
    tick = MINUTE + 40_000;
    handler = async (batch) => {
      await batch.retryAll();
      return undefined;
    };
    expect(await target.dispatch("c1")).toBe("delivered");
    // DLQ received m3, and DLQ must NOT double-count it as a send on q-dlq
    expect((await target.exportPage(organization, "q-dlq", () => {})).messages).toHaveLength(1);

    tick = MINUTE + 60_000;
    const cuts = [MINUTE + 30_000];
    const srcReading = await target.closeOperations(organization, "q-src", MINUTE, cuts);
    expect(srcReading).toEqual({
      resourceUid: "q-src",
      meter: QUEUE_OPERATIONS_METER,
      from: MINUTE + 1_000,
      to: MINUTE + 60_000,
      operations: "11",
      breakdown: {
        sends: "3",
        deliveries: "4",
        acks: "1",
        retries: "2",
        deadLetters: "1",
      },
      parts: [
        {
          from: MINUTE + 1_000,
          to: MINUTE + 30_000,
          operations: "8",
          breakdown: { sends: "3", deliveries: "3", acks: "1", retries: "1", deadLetters: "0" },
        },
        {
          from: MINUTE + 30_000,
          to: MINUTE + 60_000,
          operations: "3",
          breakdown: { sends: "0", deliveries: "1", acks: "0", retries: "1", deadLetters: "1" },
        },
      ],
    });
    verifyQueueOperations(srcReading, "q-src", MINUTE + 1_000, MINUTE + 60_000, cuts);

    const dlqReading = await target.closeOperations(organization, "q-dlq", MINUTE);
    expect(dlqReading.operations).toBe("0");

    // Idempotent replay after restart
    expect(await open(false).closeOperations(organization, "q-src", MINUTE, cuts)).toEqual(
      srcReading,
    );
    allowRetire = false;
    expect(allowRetire).toBe(false);
  });

  test("unresolved open batch blocks minute closure until lease recovery fences it without double-counting", async () => {
    const store = memoryStore();
    let tick = MINUTE + 1_000;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let allowRetire = false;
    const port: QueueRuntimePort = {
      queueName: async () => "jobs",
      verifyConsumer: async () => "ready",
      invoke: async () => {
        entered.resolve();
        await release.promise;
      },
      retire: async () => allowRetire,
    };
    const target = localQueueTarget({
      store,
      organization,
      port,
      now: () => tick,
      leaseMs: 1_000,
      operationsMeter: true,
    });
    await target.queueTarget.execute(
      qJob(AT_LEAST_ONCE_QUEUE_FORM, "q-crash", "create", 1, queueSpec),
      {},
    );
    const { deadLetterQueue: _omitDlq, ...crashConsumerSpec } = consumerSpec;
    await target.consumerTarget.execute(
      qJob(QUEUE_CONSUMER_FORM, "c-crash", "create", 1, {
        ...crashConsumerSpec,
        queue: { resourceUid: "q-crash" },
      }),
      {},
    );
    await target.producer(organization, "q-crash", () => {}).send("stuck");

    tick = MINUTE + 5_000;
    const inflight = target.dispatch("c-crash");
    await entered.promise;

    // Advance past minute end: minute 0 CANNOT close while the batch claimed at +5s is unresolved!
    tick = MINUTE + 60_000;
    await expect(target.closeOperations(organization, "q-crash", MINUTE)).rejects.toThrow(
      /unresolved batch/,
    );

    // Fence and recover expired batch at MINUTE + 60_000 -> attributes its 1 delivery back to claim time (+5s)!
    allowRetire = true;
    expect(await target.recover("c-crash")).toEqual({ recovered: 1, pending: 0 });
    release.resolve();
    expect(await inflight).toBe("unavailable");

    // Now minute 0 closes cleanly with 1 send + 1 delivery = 2 ops (no double-count when inflight resolved!)
    const closed = await target.closeOperations(organization, "q-crash", MINUTE);
    expect(closed.operations).toBe("2");
    expect(closed.breakdown).toEqual({
      sends: "1",
      deliveries: "1",
      acks: "0",
      retries: "0",
      deadLetters: "0",
    });
    expect(await target.closeOperations(organization, "q-crash", MINUTE)).toEqual(closed);
  });

  test("deleting a Queue with an in-flight batch waits for finalize or recover without wedging closeOperations (C2)", async () => {
    const store = memoryStore();
    // Case A: live handler completes (explicit ack + finalize) after DELETE enters deleting phase
    let tick = MINUTE + 1_000;
    const enteredA = Promise.withResolvers<void>();
    const releaseA = Promise.withResolvers<void>();
    let handlerA: (batch: DeliveredBatch) => Promise<void> = async (batch) => {
      enteredA.resolve();
      await releaseA.promise;
      await batch.acknowledgeAll();
    };
    const targetA = localQueueTarget({
      store,
      organization,
      port: {
        queueName: async () => "live-del",
        verifyConsumer: async () => "ready",
        invoke: async (_w, batch) => handlerA(batch),
        retire: async () => true,
      },
      now: () => tick,
      leaseMs: 10_000,
      operationsMeter: true,
    });
    await targetA.queueTarget.execute(
      qJob(AT_LEAST_ONCE_QUEUE_FORM, "q-del-live", "create", 1, queueSpec),
      {},
    );
    const { deadLetterQueue: _omitA, ...noDlqSpec } = consumerSpec;
    await targetA.consumerTarget.execute(
      qJob(QUEUE_CONSUMER_FORM, "c-del-live", "create", 1, {
        ...noDlqSpec,
        queue: { resourceUid: "q-del-live" },
      }),
      {},
    );
    tick = MINUTE + 2_000;
    await targetA.producer(organization, "q-del-live", () => {}).send("m-live");
    tick = MINUTE + 3_000;
    const inflightA = targetA.dispatch("c-del-live");
    await enteredA.promise;

    // DELETE while batch is in-flight must return unknown and fence new sends/dispatches.
    tick = MINUTE + 4_000;
    const delJobA = qJob(AT_LEAST_ONCE_QUEUE_FORM, "q-del-live", "delete", 2, queueSpec);
    expect(await targetA.queueTarget.execute(delJobA, {})).toEqual({ status: "unknown" });
    await expect(
      targetA.producer(organization, "q-del-live", () => {}).send("blocked"),
    ).rejects.toThrow();

    // Release live handler -> ack + finalize succeed cleanly, then reconcile DELETE succeeds!
    tick = MINUTE + 5_000;
    releaseA.resolve();
    expect(await inflightA).toBe("delivered");
    expect(await targetA.queueTarget.reconcile(delJobA)).toMatchObject({ status: "succeeded" });
    const closedA = await targetA.closeOperations(organization, "q-del-live", MINUTE);
    expect(closedA.operations).toBe("3"); // 1 send + 1 delivery + 1 ack
    expect(closedA.breakdown).toEqual({
      sends: "1",
      deliveries: "1",
      acks: "1",
      retries: "0",
      deadLetters: "0",
    });

    // Case B: consumer crashes while DELETE is pending -> recover() drains batch without DLQ transfer!
    tick = MINUTE + 1_000;
    const enteredB = Promise.withResolvers<void>();
    const releaseB = Promise.withResolvers<void>();
    handlerA = async () => {
      enteredB.resolve();
      await releaseB.promise;
    };
    const targetB = localQueueTarget({
      store,
      organization,
      port: {
        queueName: async () => "crash-del",
        verifyConsumer: async () => "ready",
        invoke: async (_w, batch) => handlerA(batch),
        retire: async () => true,
      },
      now: () => tick,
      leaseMs: 1_000,
      operationsMeter: true,
    });
    await targetB.queueTarget.execute(
      qJob(AT_LEAST_ONCE_QUEUE_FORM, "q-del-crash", "create", 1, queueSpec),
      {},
    );
    await targetB.queueTarget.execute(
      qJob(AT_LEAST_ONCE_QUEUE_FORM, "q-del-dlq", "create", 1, queueSpec),
      {},
    );
    await targetB.consumerTarget.execute(
      qJob(QUEUE_CONSUMER_FORM, "c-del-crash", "create", 1, {
        ...consumerSpec,
        maxRetries: 0,
        queue: { resourceUid: "q-del-crash" },
        deadLetterQueue: { resourceUid: "q-del-dlq" },
      }),
      {},
    );
    tick = MINUTE + 2_000;
    await targetB.producer(organization, "q-del-crash", () => {}).send("m-crash");
    tick = MINUTE + 3_000;
    const inflightB = targetB.dispatch("c-del-crash");
    await enteredB.promise;

    tick = MINUTE + 3_500;
    const delJobB = qJob(AT_LEAST_ONCE_QUEUE_FORM, "q-del-crash", "delete", 2, queueSpec);
    expect(await targetB.queueTarget.execute(delJobB, {})).toEqual({ status: "unknown" });

    // Expire lease and recover -> skips post-retirement DLQ transfer and unblocks DELETE + closeOperations!
    tick = MINUTE + 5_000;
    expect(await targetB.recover("c-del-crash")).toEqual({ recovered: 1, pending: 0 });
    releaseB.resolve();
    expect(await inflightB).toBe("unavailable");
    expect(await targetB.queueTarget.reconcile(delJobB)).toMatchObject({ status: "succeeded" });
    expect((await targetB.exportPage(organization, "q-del-dlq", () => {})).messages).toHaveLength(
      0,
    );
    const closedB = await targetB.closeOperations(organization, "q-del-crash", MINUTE);
    expect(closedB.operations).toBe("2"); // 1 send + 1 delivery, 0 DLQ
    expect(closedB.breakdown).toEqual({
      sends: "1",
      deliveries: "1",
      acks: "0",
      retries: "0",
      deadLetters: "0",
    });
  });

  test("same-millisecond and exact minute-boundary Queue operations + retirement never drop ops (H5)", async () => {
    const store = memoryStore();
    let tick = MINUTE + 1_000;
    const target = localQueueTarget({
      store,
      organization,
      port: {
        queueName: async () => "h5",
        verifyConsumer: async () => "ready",
        invoke: async () => undefined,
        retire: async () => true,
      },
      now: () => tick,
      operationsMeter: true,
    });
    // Case 1: same-millisecond send + delete mid-minute
    await target.queueTarget.execute(
      qJob(AT_LEAST_ONCE_QUEUE_FORM, "q-h5-mid", "create", 1, queueSpec),
      {},
    );
    tick = MINUTE + 12_000;
    await target.producer(organization, "q-h5-mid", () => {}).send("same-ms");
    expect(
      await target.queueTarget.execute(
        qJob(AT_LEAST_ONCE_QUEUE_FORM, "q-h5-mid", "delete", 2, queueSpec),
        {},
      ),
    ).toMatchObject({ status: "succeeded" });
    const mid = await target.closeOperations(organization, "q-h5-mid", MINUTE);
    expect(mid.from).toBe(MINUTE + 1_000);
    expect(mid.to).toBe(MINUTE + 12_000);
    expect(mid.operations).toBe("1");
    verifyQueueOperations(mid, "q-h5-mid", MINUTE + 1_000, MINUTE + 12_000, []);

    // Case 2: Minute 0 closed, then send + delete at exact UTC minute boundary
    tick = MINUTE;
    await target.queueTarget.execute(
      qJob(AT_LEAST_ONCE_QUEUE_FORM, "q-h5-bnd", "create", 1, queueSpec),
      {},
    );
    tick = MINUTE + 5_000;
    await target.producer(organization, "q-h5-bnd", () => {}).send("min0");
    tick = MINUTE + 60_000;
    const min0 = await target.closeOperations(organization, "q-h5-bnd", MINUTE);
    expect(min0.operations).toBe("1");
    await target.producer(organization, "q-h5-bnd", () => {}).send("bnd");
    expect(
      await target.queueTarget.execute(
        qJob(AT_LEAST_ONCE_QUEUE_FORM, "q-h5-bnd", "delete", 2, queueSpec),
        {},
      ),
    ).toMatchObject({ status: "succeeded" });
    tick = MINUTE + 60_001;
    expect(await target.closeOperations(organization, "q-h5-bnd", MINUTE)).toEqual(min0);
    const min1 = await target.closeOperations(organization, "q-h5-bnd", MINUTE + 60_000);
    expect(min1.from).toBe(MINUTE + 60_000);
    expect(min1.to).toBe(MINUTE + 60_001);
    expect(min1.operations).toBe("1");
    verifyQueueOperations(min1, "q-h5-bnd", MINUTE + 60_000, MINUTE + 60_001, []);
  });
});

describe("Actor storage byte-seconds meter core ledger", () => {
  const organization = "actor-storage-org";

  test("tracks multi-actor byte changes, enforces open-turn barrier, retirement, cuts, and replay", async () => {
    const store = memoryStore();
    let tick = MINUTE + 1_000;
    await store.transact(organization, () => startActorStorage("ns-1", tick, 100_000));
    expect(await store.transact(organization, () => actorStoragePolicy("ns-1"))).toEqual({
      resourceUid: "ns-1",
      since: MINUTE + 1_000,
      maximumBytes: 100_000,
      retiredAt: null,
    });

    // Actor A writes 4096 bytes at +2s, Actor B writes 8192 bytes at +5s -> total 12288
    tick = MINUTE + 2_000;
    await store.transact(organization, () => updateActorStorage("ns-1", "actor-a", tick, 4_096));
    tick = MINUTE + 5_000;
    await store.transact(organization, () => updateActorStorage("ns-1", "actor-b", tick, 8_192));

    // Open turn at +6s blocks storage closure until stopped
    const ticket = await claimActorExecution(
      store,
      organization,
      "ns-1",
      "a-open",
      () => MINUTE + 6_000,
    );
    tick = MINUTE + 60_000;
    await expect(
      closeActorStorage(store, organization, "ns-1", MINUTE, [], () => tick),
    ).rejects.toThrow(/unresolved turn/);

    // Complete turn and reconcile storage at +10s via setActorStorageBytes
    await stageActorCompletion(store, ticket, {
      startedAt: MINUTE + 6_000,
      events: [{ kind: "fetch", at: MINUTE + 6_000 }],
    });
    await recordActorStop(store, ticket, MINUTE + 7_000, MINUTE + 7_000);
    await store.transact(organization, () =>
      setActorStorageBytes(
        "ns-1",
        MINUTE + 10_000,
        new Map([
          ["actor-a", 4_096],
          ["actor-b", 4_096],
        ]),
      ),
    );
    await store.transact(organization, () => retireActorStorage("ns-1", MINUTE + 20_000));

    // [1s,2s): 0; [2s,5s): 4096*3=12288; [5s,10s): 12288*5=61440; [10s,20s): 8192*10=81920
    // Total = 155,648 byte-seconds
    const cuts = [MINUTE + 5_000, MINUTE + 10_000];
    const reading = await closeActorStorage(store, organization, "ns-1", MINUTE, cuts, () => tick);
    expect(reading).toEqual({
      resourceUid: "ns-1",
      meter: ACTOR_STORAGE_METER,
      maximumBytes: 100_000,
      from: MINUTE + 1_000,
      to: MINUTE + 20_000,
      byteMilliseconds: "155648000",
      quantity: "155648",
      parts: [
        {
          from: MINUTE + 1_000,
          to: MINUTE + 5_000,
          byteMilliseconds: "12288000",
          quantity: "12288",
        },
        {
          from: MINUTE + 5_000,
          to: MINUTE + 10_000,
          byteMilliseconds: "61440000",
          quantity: "61440",
        },
        {
          from: MINUTE + 10_000,
          to: MINUTE + 20_000,
          byteMilliseconds: "81920000",
          quantity: "81920",
        },
      ],
    });
    verifyActorStorage(reading, "ns-1", 100_000, MINUTE + 1_000, MINUTE + 20_000, cuts);
    // Idempotent replay
    expect(await closeActorStorage(store, organization, "ns-1", MINUTE, cuts, () => tick)).toEqual(
      reading,
    );
  });

  test("scalar setActorStorageBytes clears per-actor map so subsequent updateActorStorage never underflows (M10)", async () => {
    const store = memoryStore();
    await store.transact(organization, () => startActorStorage("ns-m10", MINUTE, 100_000));
    await store.transact(organization, () =>
      updateActorStorage("ns-m10", "actor-a", MINUTE + 1_000, 10_000),
    );
    // Reset total to scalar 2_000 (smaller than actor-a's prior 10_000)
    await store.transact(organization, () => setActorStorageBytes("ns-m10", MINUTE + 2_000, 2_000));
    // Updating actor-a again must NOT subtract stale 10_000 from 2_000!
    await store.transact(organization, () =>
      updateActorStorage("ns-m10", "actor-a", MINUTE + 3_000, 3_000),
    );
    // Total is now 2_000 + 3_000 = 5_000 bytes for [3s, 60s)
    const closed = await closeActorStorage(
      store,
      organization,
      "ns-m10",
      MINUTE,
      [],
      () => MINUTE + 60_000,
    );
    // [0,1s): 0; [1s,2s): 10_000; [2s,3s): 2_000; [3s,60s): 5_000*57 = 285_000 => 297_000 byte-seconds
    expect(closed.quantity).toBe("297000");
    verifyActorStorage(closed, "ns-m10", 100_000, MINUTE, MINUTE + 60_000, []);
  });
});

describe("Container meter ledger (all 4 frozen meters + crash/replay idempotency)", () => {
  const organization = "container-meter-org";
  const makeJob = (
    uid: string,
    action: Job["action"],
    generation: number,
    options: { digest?: string; outboundInternet?: boolean } = {},
  ): Job => ({
    organization,
    form: CONTAINER_FORM,
    resourceUid: uid,
    operationId: `${uid}-${action}-${generation}`,
    action,
    generation,
    spec: {
      image: `registry.example.test/app@sha256:${(options.digest ?? "a").repeat(64)}`,
      httpPort: 8080,
      healthPath: "/ready",
      workloadRevision: `r${generation}`,
      environment: {},
      requiredSensitiveVars: [],
      outboundInternet: options.outboundInternet ?? false,
    },
  });

  function containerFixture(
    config: {
      imageSizes?: Record<string, number>;
      vcpuMillicores?: number;
      memoryMib?: number;
      maximumImageBytes?: number;
    } = {},
  ) {
    const store = memoryStore();
    let tick = MINUTE + 1_000;
    const native = {
      route: "open" as "open" | "closed",
      closedAtMillis: null as number | null,
      serving: null as null | {
        generation: number;
        executableDigest: string;
        healthy: boolean;
        switchedAtMillis: number;
      },
      executions: new Map<number, boolean>(),
      meters: new Map<number, ContainerNativeTotals>(),
      releases: [] as number[],
      meterCalls: 0,
      failReleaseOnceFor: new Set<number>(),
      onMeter: null as null | ((generation: number) => Promise<void>),
    };
    const port: ContainerRuntimePort = {
      resolveImage: async (_job, spec) => {
        const executableDigest = spec.image.slice(spec.image.indexOf("@") + 1);
        return {
          executableDigest,
          imageRef: "img_ref",
          imageBytes: config.imageSizes?.[executableDigest] ?? 10_000,
        };
      },
      stageSecrets: async () => "secret_ref",
      start: async (plan: ContainerExecutionPlan) => {
        native.executions.set(plan.job.generation, true);
        if (!native.meters.has(plan.job.generation)) {
          native.meters.set(plan.job.generation, {
            runningMillis: 0,
            ingressBytes: 0,
            egressBytes: 0,
          });
        }
      },
      probe: async () => true,
      switch: async (plan) => {
        native.serving = {
          generation: plan.job.generation,
          executableDigest: plan.executableDigest,
          healthy: true,
          switchedAtMillis: tick,
        };
      },
      close: async () => {
        native.route = "closed";
        native.closedAtMillis ??= tick;
        native.serving = null;
      },
      inspect: async () => ({
        route: native.route,
        closedAtMillis: native.closedAtMillis,
        serving: native.serving,
        executions: [...native.executions].map(([generation, physicallyPresent]) => ({
          generation,
          physicallyPresent,
        })),
      }),
      retire: async (_uid, generation) => {
        native.executions.set(generation, false);
        return tick;
      },
      release: async (_uid, generation) => {
        native.releases.push(generation);
        if (native.failReleaseOnceFor.delete(generation)) throw new Error("lost release ACK");
        return true;
      },
      fence: async () => true,
      noReferences: async () => true,
      meter: async (_uid, generation) => {
        native.meterCalls++;
        if (native.onMeter) await native.onMeter(generation);
        return (
          native.meters.get(generation) ?? { runningMillis: 0, ingressBytes: 0, egressBytes: 0 }
        );
      },
    };
    const open = () =>
      createContainerTarget({
        store,
        organization,
        port,
        now: () => tick,
        meter: {
          vcpuMillicores: config.vcpuMillicores ?? 500, // 0.5 vCPU to test telescoping rounding
          memoryMib: config.memoryMib ?? 256,
          maximumImageBytes: config.maximumImageBytes ?? 1_000_000,
        },
      });
    return {
      store,
      native,
      open,
      clock: (next: number) => {
        tick = next;
      },
      setMeter: (generation: number, totals: ContainerNativeTotals) => {
        native.meters.set(generation, totals);
      },
    };
  }

  test("persists all 4 frozen meters, separates HTTP response vs outbound Internet egress, and deduplicates shared image digests", async () => {
    const digestA = `sha256:${"a".repeat(64)}`;
    const digestB = `sha256:${"b".repeat(64)}`;
    const f = containerFixture({
      imageSizes: { [digestA]: 10_000, [digestB]: 20_000 },
      vcpuMillicores: 500,
      memoryMib: 256,
      maximumImageBytes: 100_000,
    });
    const target = f.open();

    // CREATE gen 1 at MINUTE + 1s with outboundInternet: true
    f.setMeter(1, {
      runningMillis: 100,
      ingressBytes: 50,
      egressBytes: 600,
      outboundInternetEgressBytes: 400,
      httpResponseEgressBytes: 200,
    });
    expect(
      await target.execute(makeJob("c1", "create", 1, { digest: "a", outboundInternet: true }), {}),
    ).toMatchObject({ status: "succeeded" });

    // Unsampled active generation blocks closing minute 0!
    f.clock(MINUTE + 60_000);
    await expect(target.closeMeter(organization, "c1", MINUTE)).rejects.toThrow(
      /unsampled active generation/,
    );

    // Sample at MINUTE + 30s (move back before close? No, test monotonic sampling at +30s first in fresh tick)
    // Sample at MINUTE + 60s covering [1s, 60s):
    f.setMeter(1, {
      runningMillis: 59_001, // 0.5 vCPU => ceil(59001 * 500 / 1000) = 29501 vCPU-ms (telescoping!)
      ingressBytes: 1_000,
      egressBytes: 6_200,
      outboundInternetEgressBytes: 5_000,
      httpResponseEgressBytes: 1_200,
    });
    await target.sampleMeter(organization, "c1");
    // Repeated sample with identical totals is a pure idempotent no-op!
    await target.sampleMeter(organization, "c1");

    const cuts = [MINUTE + 30_000];
    const min0 = await target.closeMeter(organization, "c1", MINUTE, cuts);
    expect(min0.meters).toEqual({
      vcpuMs: CONTAINER_VCPU_MS_METER,
      memoryMibSeconds: CONTAINER_MEMORY_MIB_SECONDS_METER,
      egressBytes: CONTAINER_EGRESS_BYTES_METER,
      imageStorageByteSeconds: CONTAINER_IMAGE_STORAGE_METER,
    });
    expect(min0.vcpuMs).toBe("29501");
    expect(min0.memoryMibMilliseconds).toBe(String(256 * 59_001));
    expect(min0.memoryMibSeconds).toBe(String(Math.ceil((256 * 59_001) / 1000)));
    expect(min0.egressBytes).toBe("5000"); // ONLY outbound Internet egress!
    expect(min0.httpResponseEgressBytes).toBe("1200"); // Separated HTTP response egress!
    expect(min0.ingressBytes).toBe("1000");
    expect(min0.imageStorageByteMilliseconds).toBe(String(10_000 * 59_000));
    expect(min0.imageStorageByteSeconds).toBe("590000");
    verifyContainerLedger(
      min0,
      "c1",
      { vcpuMillicores: 500, memoryMib: 256 },
      100_000,
      MINUTE + 1_000,
      MINUTE + 60_000,
      cuts,
    );

    // Minute 1: at MINUTE + 70s, UPDATE gen 2 with SAME digestA & outboundInternet: false (legacy 3-field egress)
    // Gen 1 retires at +70s with final cumulative runningMillis=69_001 (+10_000 ms delta in minute 1)
    f.clock(MINUTE + 70_000);
    f.setMeter(1, {
      runningMillis: 69_001,
      ingressBytes: 1_200,
      egressBytes: 7_200,
      outboundInternetEgressBytes: 5_500,
      httpResponseEgressBytes: 1_700,
    });
    f.setMeter(2, {
      runningMillis: 2_000,
      ingressBytes: 100,
      egressBytes: 900, // outboundInternet: false => 0 outbound Internet egress, 900 HTTP response egress!
    });
    expect(
      await target.execute(
        makeJob("c1", "update", 2, { digest: "a", outboundInternet: false }),
        {},
      ),
    ).toMatchObject({ status: "succeeded" });

    // At MINUTE + 80s, DELETE retires gen 2 (with +8_000 ms more runningMillis and +100 HTTP egress)
    f.clock(MINUTE + 80_000);
    f.setMeter(2, {
      runningMillis: 10_000,
      ingressBytes: 250,
      egressBytes: 1_000,
    });
    expect(await target.execute(makeJob("c1", "delete", 3), {})).toMatchObject({
      status: "succeeded",
    });

    f.clock(MINUTE + 120_000);
    const min1 = await target.closeMeter(organization, "c1", MINUTE + 60_000, [MINUTE + 70_000]);
    // Gen 1 added 10_000 ms (5000 vCPU-ms, 500 outbound egress, 500 http egress) in [60s, 70s)
    // Gen 2 ran 10_000 ms total (5000 vCPU-ms, 0 outbound egress, 1000 http egress) in [70s, 80s)
    // Image was 10_000 bytes continuously for [60s, 80s) (deduplicated digestA!) = 200_000 byte-seconds
    expect(min1.from).toBe(MINUTE + 60_000);
    expect(min1.to).toBe(MINUTE + 80_000);
    expect(min1.vcpuMs).toBe("10000");
    expect(min1.memoryMibMilliseconds).toBe(String(256 * 20_000));
    expect(min1.memoryMibSeconds).toBe("5120");
    expect(min1.egressBytes).toBe("500"); // Gen 2's 1000 bytes HTTP response NOT billed as outbound Internet egress!
    expect(min1.httpResponseEgressBytes).toBe("1500");
    expect(min1.imageStorageByteSeconds).toBe("200000");
    verifyContainerLedger(
      min1,
      "c1",
      { vcpuMillicores: 500, memoryMib: 256 },
      100_000,
      MINUTE + 60_000,
      MINUTE + 80_000,
      [MINUTE + 70_000],
    );

    // Replay across restart is idempotent
    expect(await f.open().closeMeter(organization, "c1", MINUTE, cuts)).toEqual(min0);
    expect(
      await f.open().closeMeter(organization, "c1", MINUTE + 60_000, [MINUTE + 70_000]),
    ).toEqual(min1);
  });

  test("reconciles running samples and terminal stop.totals across lost release ACK and restart without double-counting", async () => {
    const f = containerFixture({ vcpuMillicores: 1_000, memoryMib: 512 });
    const target = f.open();

    // CREATE gen 1 at MINUTE + 1s with initial runningMillis = 1000
    f.setMeter(1, { runningMillis: 1_000, ingressBytes: 10, egressBytes: 100 });
    expect(
      await target.execute(makeJob("c-crash", "create", 1, { outboundInternet: true }), {}),
    ).toMatchObject({ status: "succeeded" });

    // Running sample at MINUTE + 20s with cumulative runningMillis = 20_000, egressBytes = 5_000
    f.clock(MINUTE + 20_000);
    f.setMeter(1, { runningMillis: 20_000, ingressBytes: 200, egressBytes: 5_000 });
    await target.sampleMeter(organization, "c-crash");

    // DELETE at MINUTE + 30s with final cumulative runningMillis = 30_000, egressBytes = 8_000,
    // AND inject lost release ACK so retirement must replay after restart!
    f.clock(MINUTE + 30_000);
    f.setMeter(1, { runningMillis: 30_000, ingressBytes: 300, egressBytes: 8_000 });
    f.native.failReleaseOnceFor.add(1);
    const del = makeJob("c-crash", "delete", 2);
    expect(await target.execute(del, {})).toEqual({ status: "unknown" });
    const callsAfterFirstAttempt = f.native.meterCalls;

    // Restart target and reconcile DELETE -> must NOT re-poll port.meter OR double-count stop.totals!
    f.clock(MINUTE + 35_000);
    expect(await f.open().reconcile(del)).toMatchObject({ status: "succeeded" });
    expect(f.native.meterCalls).toBe(callsAfterFirstAttempt);

    // Re-reconcile idempotently
    expect(await f.open().reconcile(del)).toMatchObject({ status: "succeeded" });

    f.clock(MINUTE + 60_000);
    const closed = await f.open().closeMeter(organization, "c-crash", MINUTE);
    // Exact cumulative totals across CREATE + sampleMeter + terminal stop.totals (ZERO double-counting!)
    expect(closed.vcpuMs).toBe("30000");
    expect(closed.memoryMibMilliseconds).toBe(String(512 * 30_000));
    expect(closed.memoryMibSeconds).toBe(String(512 * 30));
    expect(closed.egressBytes).toBe("8000");
    expect(closed.ingressBytes).toBe("300");
    // Image was held from +1s until release succeeded at +35s -> 34s * 10_000 = 340_000 byte-seconds
    expect(closed.imageStorageByteSeconds).toBe("340000");
    verifyContainerLedger(
      closed,
      "c-crash",
      { vcpuMillicores: 1_000, memoryMib: 512 },
      1_000_000,
      MINUTE + 1_000,
      MINUTE + 35_000,
      [],
    );
  });

  test("cross-minute running sample conserves exact totals across UTC minutes", async () => {
    const f = containerFixture({ vcpuMillicores: 1_000, memoryMib: 128 });
    const target = f.open();
    f.clock(MINUTE);
    f.setMeter(1, { runningMillis: 0, ingressBytes: 0, egressBytes: 0 });
    expect(
      await target.execute(makeJob("c-span", "create", 1, { outboundInternet: true }), {}),
    ).toMatchObject({ status: "succeeded" });

    // Single sample spanning 2 full UTC minutes with odd egressBytes = 1001
    f.clock(MINUTE + 120_000);
    f.setMeter(1, { runningMillis: 120_000, ingressBytes: 501, egressBytes: 1_001 });
    await target.sampleMeter(organization, "c-span");

    const m0 = await target.closeMeter(organization, "c-span", MINUTE);
    const m1 = await target.closeMeter(organization, "c-span", MINUTE + 60_000);
    expect(BigInt(m0.vcpuMs) + BigInt(m1.vcpuMs)).toBe(120_000n);
    expect(BigInt(m0.memoryMibSeconds) + BigInt(m1.memoryMibSeconds)).toBe(128n * 120n);
    expect(BigInt(m0.egressBytes) + BigInt(m1.egressBytes)).toBe(1_001n);
    expect(BigInt(m0.ingressBytes) + BigInt(m1.ingressBytes)).toBe(501n);
    expect(m0.egressBytes).toBe("501"); // earlier minute wins tie
    expect(m1.egressBytes).toBe("500");
  });

  test("terminal delta at exact UTC minute boundary never mutates closed minute or drops usage (C3)", async () => {
    // Case A: rolling UPDATE at exact minute boundary AFTER Minute 0 is already closed
    const f = containerFixture({ vcpuMillicores: 1_000, memoryMib: 256 });
    const target = f.open();
    f.clock(MINUTE);
    f.setMeter(1, { runningMillis: 0, ingressBytes: 0, egressBytes: 0 });
    expect(
      await target.execute(makeJob("c-c3-upd", "create", 1, { outboundInternet: true }), {}),
    ).toMatchObject({ status: "succeeded" });
    f.clock(MINUTE + 60_000);
    f.setMeter(1, { runningMillis: 60_000, ingressBytes: 100, egressBytes: 500 });
    await target.sampleMeter(organization, "c-c3-upd");
    const min0Before = await target.closeMeter(organization, "c-c3-upd", MINUTE);
    expect(min0Before.vcpuMs).toBe("60000");
    expect(min0Before.egressBytes).toBe("500");

    // Rolling UPDATE at exact boundary MINUTE + 60_000 where gen 1 has +1_500ms / +200B terminal delta
    f.setMeter(1, { runningMillis: 61_500, ingressBytes: 120, egressBytes: 700 });
    f.setMeter(2, { runningMillis: 0, ingressBytes: 0, egressBytes: 0 });
    expect(
      await target.execute(
        makeJob("c-c3-upd", "update", 2, { digest: "b", outboundInternet: true }),
        {},
      ),
    ).toMatchObject({ status: "succeeded" });

    // Minute 0 replay MUST stay identical (zero mutation of closed minute!)
    expect(await target.closeMeter(organization, "c-c3-upd", MINUTE)).toEqual(min0Before);

    // Minute 1 receives exact terminal delta from gen 1 + gen 2 usage!
    f.clock(MINUTE + 120_000);
    f.setMeter(2, { runningMillis: 60_000, ingressBytes: 50, egressBytes: 300 });
    await target.sampleMeter(organization, "c-c3-upd");
    const min1 = await target.closeMeter(organization, "c-c3-upd", MINUTE + 60_000);
    expect(min1.vcpuMs).toBe("61500"); // 1500 terminal delta from gen 1 + 60000 from gen 2
    expect(min1.egressBytes).toBe("500"); // 200 terminal delta from gen 1 + 300 from gen 2

    // Case B: DELETE at exact minute boundary AFTER Minute 0 is already closed
    const f2 = containerFixture({ vcpuMillicores: 1_000, memoryMib: 256 });
    const target2 = f2.open();
    f2.clock(MINUTE);
    f2.setMeter(1, { runningMillis: 0, ingressBytes: 0, egressBytes: 0 });
    expect(
      await target2.execute(makeJob("c-c3-del", "create", 1, { outboundInternet: true }), {}),
    ).toMatchObject({ status: "succeeded" });
    f2.clock(MINUTE + 60_000);
    f2.setMeter(1, { runningMillis: 60_000, ingressBytes: 0, egressBytes: 100 });
    await target2.sampleMeter(organization, "c-c3-del");
    const delMin0 = await target2.closeMeter(organization, "c-c3-del", MINUTE);

    f2.setMeter(1, { runningMillis: 60_750, ingressBytes: 0, egressBytes: 150 });
    expect(await target2.execute(makeJob("c-c3-del", "delete", 2), {})).toMatchObject({
      status: "succeeded",
    });
    f2.clock(MINUTE + 60_001);
    expect(await target2.closeMeter(organization, "c-c3-del", MINUTE)).toEqual(delMin0);
    const delMin1 = await target2.closeMeter(organization, "c-c3-del", MINUTE + 60_000);
    expect(delMin1.from).toBe(MINUTE + 60_000);
    expect(delMin1.to).toBe(MINUTE + 60_001);
    expect(delMin1.vcpuMs).toBe("750");
    expect(delMin1.egressBytes).toBe("50");
    expect(delMin1.imageStorageByteSeconds).toBe("0"); // zero phantom image storage in bumped 1ms slice
  });

  test("long-running container >24h (48h) without intermediate sampleMeter closes cleanly with exact conservation (H4)", async () => {
    const f = containerFixture({ vcpuMillicores: 1_000, memoryMib: 128 });
    const target = f.open();
    f.clock(MINUTE);
    f.setMeter(1, { runningMillis: 0, ingressBytes: 0, egressBytes: 0 });
    expect(
      await target.execute(makeJob("c-48h", "create", 1, { outboundInternet: true }), {}),
    ).toMatchObject({ status: "succeeded" });

    // Run 48 full hours (2,880 minutes = 172_800_000 ms) with ZERO intermediate sampleMeter polls!
    const HOURS_48_MIN = 2_880;
    const totalMs = HOURS_48_MIN * 60_000;
    const totalEgress = 1_000_007; // non-multiple of 2,880 to test exact conservation
    f.clock(MINUTE + totalMs);
    f.setMeter(1, { runningMillis: totalMs, ingressBytes: 9_999, egressBytes: totalEgress });
    await target.sampleMeter(organization, "c-48h");
    expect(await target.execute(makeJob("c-48h", "delete", 2), {})).toMatchObject({
      status: "succeeded",
    });

    let sumVcpu = 0n;
    let sumMemMs = 0n;
    let sumEgress = 0n;
    let sumIngress = 0n;
    let sumImgSec = 0n;
    for (let m = 0; m < HOURS_48_MIN; m++) {
      const start = MINUTE + m * 60_000;
      const reading = await target.closeMeter(organization, "c-48h", start);
      sumVcpu += BigInt(reading.vcpuMs);
      sumMemMs += BigInt(reading.memoryMibMilliseconds);
      sumEgress += BigInt(reading.egressBytes);
      sumIngress += BigInt(reading.ingressBytes);
      sumImgSec += BigInt(reading.imageStorageByteSeconds);
      if (m === 0 || m === HOURS_48_MIN - 1) {
        verifyContainerLedger(
          reading,
          "c-48h",
          { vcpuMillicores: 1_000, memoryMib: 128 },
          1_000_000,
          start,
          start + 60_000,
          [],
        );
      }
    }
    expect(sumVcpu).toBe(BigInt(totalMs));
    expect(sumMemMs).toBe(128n * BigInt(totalMs));
    expect(sumEgress).toBe(BigInt(totalEgress));
    expect(sumIngress).toBe(9_999n);
    expect(sumImgSec).toBe(10_000n * BigInt(HOURS_48_MIN * 60));
  });

  test("rolling UPDATE allows old+new image overlap > maximumImageBytes while rejecting oversized candidate with image_too_large (H6)", async () => {
    const digestA = `sha256:${"a".repeat(64)}`;
    const digestB = `sha256:${"b".repeat(64)}`;
    const digestHuge = `sha256:${"c".repeat(64)}`;
    const f = containerFixture({
      imageSizes: { [digestA]: 80_000, [digestB]: 80_000, [digestHuge]: 150_000 },
      vcpuMillicores: 1_000,
      memoryMib: 256,
      maximumImageBytes: 100_000,
    });
    const target = f.open();
    f.clock(MINUTE);
    f.setMeter(1, { runningMillis: 0, ingressBytes: 0, egressBytes: 0 });
    expect(await target.execute(makeJob("c-h6", "create", 1, { digest: "a" }), {})).toMatchObject({
      status: "succeeded",
    });

    // Rolling UPDATE with digestB (80_000 <= 100_000, overlap 160_000 > 100_000) MUST succeed!
    f.clock(MINUTE + 30_000);
    f.setMeter(1, { runningMillis: 30_000, ingressBytes: 0, egressBytes: 0 });
    f.setMeter(2, { runningMillis: 0, ingressBytes: 0, egressBytes: 0 });
    expect(await target.execute(makeJob("c-h6", "update", 2, { digest: "b" }), {})).toMatchObject({
      status: "succeeded",
    });

    // Oversized candidate digestHuge (150_000 > 100_000) MUST fail cleanly with code: "image_too_large"
    // (NOT status: "unknown") and retain serving generation 2!
    f.clock(MINUTE + 40_000);
    const oversized = await target.execute(makeJob("c-h6", "update", 3, { digest: "c" }), {});
    expect(oversized).toMatchObject({
      status: "failed",
      code: "image_too_large",
    });
    expect(f.native.serving?.generation).toBe(2);

    f.clock(MINUTE + 60_000);
    f.setMeter(2, { runningMillis: 30_000, ingressBytes: 0, egressBytes: 0 });
    await target.sampleMeter(organization, "c-h6");
    const closed = await target.closeMeter(organization, "c-h6", MINUTE);
    verifyContainerLedger(
      closed,
      "c-h6",
      { vcpuMillicores: 1_000, memoryMib: 256 },
      100_000,
      MINUTE,
      MINUTE + 60_000,
      [],
    );
  });

  test("sampleMeter respects persisted STOPS and stale concurrent sample is an idempotent no-op (H7)", async () => {
    const f = containerFixture({ vcpuMillicores: 1_000, memoryMib: 256 });
    const target = f.open();
    f.clock(MINUTE);
    f.setMeter(1, { runningMillis: 0, ingressBytes: 0, egressBytes: 0 });
    expect(
      await target.execute(makeJob("c-h7", "create", 1, { outboundInternet: true }), {}),
    ).toMatchObject({ status: "succeeded" });

    // Sample at +30s with runningMillis = 30_000
    f.clock(MINUTE + 30_000);
    f.setMeter(1, { runningMillis: 30_000, ingressBytes: 100, egressBytes: 500 });
    await target.sampleMeter(organization, "c-h7");

    // Stale out-of-order non-terminal sample at +20s with smaller counters -> idempotent no-op!
    await f.store.transact(organization, () =>
      recordContainerSampleTx(
        "c-h7",
        1,
        MINUTE + 20_000,
        { runningMillis: 20_000, ingressBytes: 50, egressBytes: 200 },
        { terminal: false },
      ),
    );
    // Counter growth at earlier timestamp (+20s < +30s) MUST fail closed!
    await expect(
      f.store.transact(organization, () =>
        recordContainerSampleTx(
          "c-h7",
          1,
          MINUTE + 20_000,
          { runningMillis: 35_000, ingressBytes: 100, egressBytes: 500 },
          { terminal: false },
        ),
      ),
    ).rejects.toThrow();
    // Counter regression at >= lastSampledAt (+35s >= +30s) MUST fail closed!
    await expect(
      f.store.transact(organization, () =>
        recordContainerSampleTx(
          "c-h7",
          1,
          MINUTE + 35_000,
          { runningMillis: 25_000, ingressBytes: 100, egressBytes: 500 },
          { terminal: false },
        ),
      ),
    ).rejects.toThrow();

    // Persist a STOPS record at +50s via lost release ACK during DELETE, then advance clock into Minute 1 (+70s)
    // and call sampleMeter -> MUST NOT spill pre-stop usage past stoppedAt (+50s) into Minute 1!
    f.clock(MINUTE + 50_000);
    f.setMeter(1, { runningMillis: 50_000, ingressBytes: 200, egressBytes: 1_000 });
    f.native.failReleaseOnceFor.add(1);
    const del = makeJob("c-h7", "delete", 2);
    expect(await target.execute(del, {})).toEqual({ status: "unknown" });

    // Clock advances into Minute 1 while DELETE waits for reconcile; calling sampleMeter must respect stoppedAt!
    f.clock(MINUTE + 70_000);
    await target.sampleMeter(organization, "c-h7");
    expect(await target.reconcile(del)).toMatchObject({ status: "succeeded" });

    f.clock(MINUTE + 120_000);
    const m0 = await target.closeMeter(organization, "c-h7", MINUTE);
    const m1 = await target.closeMeter(organization, "c-h7", MINUTE + 60_000);
    expect(m0.vcpuMs).toBe("50000");
    expect(m0.egressBytes).toBe("1000");
    expect(m1.vcpuMs).toBe("0");
    expect(m1.egressBytes).toBe("0");

    // End-to-end concurrent sampleMeter advancing lastSampledAt while finish() is awaiting port.meter
    // must treat finish()'s stale snapshot as an idempotent no-op instead of returning status: "unknown"!
    const race = containerFixture({ vcpuMillicores: 1_000, memoryMib: 256 });
    const raceTarget = race.open();
    race.clock(MINUTE + 1_000);
    race.setMeter(1, { runningMillis: 100, ingressBytes: 10, egressBytes: 20 });
    let triggered = false;
    race.native.onMeter = async () => {
      if (triggered) return;
      triggered = true;
      // Concurrent sampleMeter runs at +2s with newer totals while finish() holds the +1s snapshot.
      const stale = { runningMillis: 100, ingressBytes: 10, egressBytes: 20 };
      race.clock(MINUTE + 2_000);
      race.setMeter(1, { runningMillis: 1_100, ingressBytes: 50, egressBytes: 120 });
      await raceTarget.sampleMeter(organization, "c-h7-race");
      race.setMeter(1, stale);
    };
    expect(
      await raceTarget.execute(makeJob("c-h7-race", "create", 1, { outboundInternet: true }), {}),
    ).toMatchObject({ status: "succeeded" });
    race.clock(MINUTE + 60_000);
    race.setMeter(1, { runningMillis: 59_000, ingressBytes: 50, egressBytes: 120 });
    await raceTarget.sampleMeter(organization, "c-h7-race");
    const raceMin0 = await raceTarget.closeMeter(organization, "c-h7-race", MINUTE);
    expect(raceMin0.vcpuMs).toBe("59000");
    expect(raceMin0.egressBytes).toBe("120");
  });

  test("outboundInternet: false rejects external egress / HTTP mismatch and prevents egress overflow (M9)", async () => {
    const f = containerFixture({ vcpuMillicores: 1_000, memoryMib: 256 });
    const target = f.open();
    f.clock(MINUTE);
    f.setMeter(1, { runningMillis: 0, ingressBytes: 0, egressBytes: 0 });
    expect(
      await target.execute(makeJob("c-m9-off", "create", 1, { outboundInternet: false }), {}),
    ).toMatchObject({ status: "succeeded" });

    // outboundInternet: false rejects non-zero outboundInternetEgressBytes
    await expect(
      f.store.transact(organization, () =>
        recordContainerSampleTx(
          "c-m9-off",
          1,
          MINUTE + 10_000,
          {
            runningMillis: 10_000,
            ingressBytes: 0,
            egressBytes: 500,
            outboundInternetEgressBytes: 1,
          },
          { terminal: false },
        ),
      ),
    ).rejects.toThrow();
    // outboundInternet: false rejects httpResponseEgressBytes !== egressBytes
    await expect(
      f.store.transact(organization, () =>
        recordContainerSampleTx(
          "c-m9-off",
          1,
          MINUTE + 10_000,
          {
            runningMillis: 10_000,
            ingressBytes: 0,
            egressBytes: 500,
            httpResponseEgressBytes: 400,
          },
          { terminal: false },
        ),
      ),
    ).rejects.toThrow();

    // Overflow-safe check near Number.MAX_SAFE_INTEGER with outboundInternet: true
    expect(
      await target.execute(makeJob("c-m9-on", "create", 1, { outboundInternet: true }), {}),
    ).toMatchObject({ status: "succeeded" });
    await expect(
      f.store.transact(organization, () =>
        recordContainerSampleTx(
          "c-m9-on",
          1,
          MINUTE + 10_000,
          {
            runningMillis: 10_000,
            ingressBytes: 0,
            egressBytes: Number.MAX_SAFE_INTEGER,
            outboundInternetEgressBytes: Number.MAX_SAFE_INTEGER - 10,
            httpResponseEgressBytes: 100,
          },
          { terminal: false },
        ),
      ),
    ).rejects.toThrow();
  });

  test("readContainerLedger is strictly split-additive across subintervals for odd/unit counters (M11)", async () => {
    const f = containerFixture({ vcpuMillicores: 1_000, memoryMib: 256 });
    const target = f.open();
    f.clock(MINUTE);
    f.setMeter(1, { runningMillis: 0, ingressBytes: 0, egressBytes: 0 });
    expect(
      await target.execute(makeJob("c-m11", "create", 1, { outboundInternet: true }), {}),
    ).toMatchObject({ status: "succeeded" });

    // Single span across full minute [0, 60_000) with egressBytes = 1, vcpuMillis = 1, ingressBytes = 1
    f.clock(MINUTE + 60_000);
    f.setMeter(1, {
      runningMillis: 1,
      vcpuMillis: 1,
      ingressBytes: 1,
      egressBytes: 1,
      outboundInternetEgressBytes: 1,
      httpResponseEgressBytes: 0,
    });
    await target.sampleMeter(organization, "c-m11");

    const firstHalf = await target.readMeter(organization, "c-m11", MINUTE, MINUTE + 30_000);
    const secondHalf = await target.readMeter(
      organization,
      "c-m11",
      MINUTE + 30_000,
      MINUTE + 60_000,
    );
    const fullMinute = await target.readMeter(organization, "c-m11", MINUTE, MINUTE + 60_000);
    expect(BigInt(firstHalf.egressBytes) + BigInt(secondHalf.egressBytes)).toBe(
      BigInt(fullMinute.egressBytes),
    );
    expect(BigInt(firstHalf.vcpuMs) + BigInt(secondHalf.vcpuMs)).toBe(BigInt(fullMinute.vcpuMs));
    expect(BigInt(firstHalf.ingressBytes) + BigInt(secondHalf.ingressBytes)).toBe(
      BigInt(fullMinute.ingressBytes),
    );
    expect(firstHalf.egressBytes).toBe("1"); // tie goes to earlier subinterval
    expect(secondHalf.egressBytes).toBe("0");
    expect(fullMinute.egressBytes).toBe("1");
  });
});
