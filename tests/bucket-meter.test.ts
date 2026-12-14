import {
  startBucketStorage,
  changeBucketStorage,
  closeBucketStorage,
} from "../src/edge/bucket-meter.ts";
import { remove, type Store, type Transaction } from "../src/storage/transaction.ts";
import { expect, test } from "bun:test";
import type { Job } from "../src/core/model.ts";
import { localBucketTarget } from "../src/edge/bucket-target.ts";
import { OBJECT_BUCKET_FORM } from "../src/edge/storage-forms.ts";
import { memoryStore } from "./memory.ts";

const minute = Date.UTC(2026, 11, 14, 0, 0);
const organization = "bucket-meter-local";

function job(uid: string, action: "create" | "delete"): Job {
  return {
    organization,
    resourceUid: uid,
    form: OBJECT_BUCKET_FORM,
    spec: {},
    action,
    generation: action === "create" ? 1 : 2,
    operationId: `${uid}-${action}`,
  };
}

function fixture(maximumBytes = 10) {
  const store = memoryStore();
  let at = minute + 1_000;
  const now = () => at;
  const clock = (value: number) => {
    at = value;
  };
  const open = (metered = false) =>
    localBucketTarget({
      store,
      organization,
      now,
      cleanupRows: 4,
      ...(metered ? { storageMeter: { maximumBytes } } : {}),
    });
  return { open, clock };
}

async function create(target: ReturnType<ReturnType<typeof fixture>["open"]>, uid: string) {
  expect(await target.execute(job(uid, "create"), {})).toMatchObject({ status: "succeeded" });
  return target.binding(organization, uid, () => {});
}

async function retire(target: ReturnType<ReturnType<typeof fixture>["open"]>, uid: string) {
  const drop = job(uid, "delete");
  let result = await target.execute(drop, {});
  for (let i = 0; result.status === "unknown" && i < 40; i++) result = await target.reconcile(drop);
  expect(result).toMatchObject({ status: "succeeded" });
}

test("committed sizes, deletion cutoff, and restart readback", async () => {
  const { open, clock } = fixture();
  const target = open(true);
  const binding = await create(target, "measured");
  clock(minute + 2_000);
  await binding.put("a", "abc");
  clock(minute + 3_000);
  await binding.put("b", "de");
  clock(minute + 5_000);
  await binding.put("a", "12345");
  clock(minute + 7_000);
  await binding.delete("b");
  clock(minute + 10_000);
  await retire(target, "measured");
  const cuts = [minute + 5_000];
  const closed = await target.closeStorage(organization, "measured", minute, cuts);
  expect(closed).toEqual({
    resourceUid: "measured",
    meter: "https://edge.forms.takoform.com/meters/bucket-storage-byte-seconds/1.0.0",
    maximumBytes: 10,
    from: minute + 1_000,
    to: minute + 10_000,
    byteMilliseconds: "42000",
    quantity: "42",
    parts: [
      { from: minute + 1_000, to: minute + 5_000, byteMilliseconds: "13000", quantity: "13" },
      { from: minute + 5_000, to: minute + 10_000, byteMilliseconds: "29000", quantity: "29" },
    ],
  });
  clock(minute + 60_000);
  expect(await open().closeStorage(organization, "measured", minute, cuts)).toEqual(closed);
  await expect(binding.put("late", "x")).rejects.toThrow();
});

test("multipart staging, abort, and failed put leave measured size unchanged", async () => {
  const { open, clock } = fixture();
  const target = open(true);
  const binding = await create(target, "staged");
  clock(minute + 2_000);
  const old = await binding.put("object", "abc");
  clock(minute + 3_000);
  const pending = await binding.createMultipartUpload("other");
  await binding.uploadPart("other", pending.uploadId, 1, "uncommitted");
  clock(minute + 4_000);
  await binding.abortMultipartUpload("other", pending.uploadId);
  clock(minute + 5_000);
  await expect(binding.put("object", "rejected", { ifMatch: "wrong" })).rejects.toMatchObject({
    name: "precondition_failed",
  });
  expect(await binding.head("object")).toMatchObject({ etag: old.etag, size: 3 });
  clock(minute + 60_000);
  const closed = await target.closeStorage(organization, "staged", minute);
  expect(closed).toMatchObject({
    from: minute + 1_000,
    to: minute + 60_000,
    byteMilliseconds: "174000",
    quantity: "174",
  });
  expect(closed.parts).toEqual([
    { from: minute + 1_000, to: minute + 60_000, byteMilliseconds: "174000", quantity: "174" },
  ]);
  expect(await open().closeStorage(organization, "staged", minute)).toEqual(closed);
});

test("multipart completion changes size only when its new head commits", async () => {
  const { open, clock } = fixture();
  const target = open(true);
  const binding = await create(target, "multipart");
  clock(minute + 2_000);
  await binding.put("object", "abc");
  clock(minute + 3_000);
  const upload = await binding.createMultipartUpload("object");
  const part = await binding.uploadPart("object", upload.uploadId, 1, "12345");
  expect((await binding.head("object"))?.size).toBe(3);
  clock(minute + 4_000);
  await binding.completeMultipartUpload("object", upload.uploadId, [part]);
  expect((await binding.head("object"))?.size).toBe(5);
  clock(minute + 60_000);
  expect(await target.closeStorage(organization, "multipart", minute)).toMatchObject({
    byteMilliseconds: "286000",
    quantity: "286",
  });
});

test("capacity covers all committed objects without retroactively metering an old UID", async () => {
  const { open, clock } = fixture(5);
  const old = open();
  const oldBinding = await create(old, "legacy");
  await oldBinding.put("unmetered", "123456789");
  clock(minute + 2_000);
  const metered = open(true);
  const binding = await create(metered, "capped");
  await binding.put("a", "abc");
  await binding.put("b", "de");
  await expect(binding.put("c", "x")).rejects.toThrow();
  await expect(binding.put("a", "1234")).rejects.toThrow();
  expect((await binding.list()).objects.map(({ key, size }) => [key, size])).toEqual([
    ["a", 3],
    ["b", 2],
  ]);
  await binding.delete("b");
  await binding.put("a", "1234");
  clock(minute + 60_000);
  expect(await metered.closeStorage(organization, "capped", minute)).toMatchObject({
    maximumBytes: 5,
    byteMilliseconds: "232000",
    quantity: "232",
  });
  await expect(metered.closeStorage(organization, "legacy", minute)).rejects.toThrow();
  expect((await oldBinding.head("unmetered"))?.size).toBe(9);
});

test("integer parts preserve the total and refuse an unrepresentable split", async () => {
  const { open, clock } = fixture();
  const target = open(true);
  const binding = await create(target, "rounding");
  clock(minute + 2_000);
  await binding.put("a", "abc");
  clock(minute + 3_000);
  await binding.delete("a");
  clock(minute + 60_000);
  expect(
    await target.closeStorage(organization, "rounding", minute, [minute + 2_500]),
  ).toMatchObject({
    byteMilliseconds: "3000",
    quantity: "3",
    parts: [
      { from: minute + 1_000, to: minute + 2_500, byteMilliseconds: "1500", quantity: "2" },
      { from: minute + 2_500, to: minute + 60_000, byteMilliseconds: "1500", quantity: "1" },
    ],
  });
  await expect(
    target.closeStorage(organization, "rounding", minute, [minute + 2_500, minute + 2_500]),
  ).rejects.toThrow();
  const other = await create(target, "too-fine");
  clock(minute + 61_000);
  await other.put("x", "x");
  clock(minute + 62_000);
  await other.delete("x");
  clock(minute + 120_000);
  await expect(
    target.closeStorage(organization, "too-fine", minute + 60_000, [minute + 61_500]),
  ).rejects.toThrow(/Unrepresentable bucket storage partition/);
});

test("same-millisecond changes and reversed time do not corrupt the integral", async () => {
  const { open, clock } = fixture();
  const target = open(true);
  const binding = await create(target, "clock");
  clock(minute + 2_000);
  await binding.put("a", "abc");
  await binding.put("a", "12345");
  await binding.delete("a");
  await binding.put("a", "z");
  clock(minute + 1_999);
  await expect(binding.put("a", "backward")).rejects.toThrow();
  expect((await binding.head("a"))?.size).toBe(1);
  clock(minute + 60_000);
  expect(await target.closeStorage(organization, "clock", minute)).toMatchObject({
    byteMilliseconds: "58000",
    quantity: "58",
  });
});

test("a closed minute uses bounded indexed reads across idle time and rejects later backdated publication", async () => {
  const owner = memoryStore();
  let scans = 0;
  const store: Store = {
    transact<T>(org: string, run: () => Transaction<T>) {
      return owner.transact(org, function* (): Transaction<T> {
        const tx = run();
        let step = tx.next();
        while (!step.done) {
          if (
            step.value.op === "scan" &&
            step.value.bucket.startsWith("bucket-storage-spans-v1:")
          ) {
            expect(step.value.limit).toBe(1);
            scans++;
          }
          step = tx.next(yield step.value);
        }
        return step.value;
      });
    },
  };
  let at = minute;
  const open = () =>
    localBucketTarget({ organization, store, now: () => at, storageMeter: { maximumBytes: 100 } });
  const t = open(),
    binding = await create(t, "days");
  await binding.put("k", "abc");
  at += 86_400_000;
  await binding.put("k", "abcde");
  const next = at;
  at += 60_000;
  const last = await open().closeStorage(organization, "days", next);
  expect(last.quantity).toBe("300");
  scans = 0;
  const first = await t.closeStorage(organization, "days", minute, [
    minute + 15_000,
    minute + 30_000,
  ]);
  expect(first.quantity).toBe("180");
  expect(first.parts.map((p) => p.quantity)).toEqual(["45", "45", "90"]);
  expect(scans).toBe(4);
  expect((await t.closeStorage(organization, "days", next - 60_000)).quantity).toBe("180");
  at--;
  await expect(binding.delete("k")).rejects.toThrow();
  expect((await binding.head("k"))?.size).toBe(5);
  at++;
  await binding.delete("k");
  expect(await t.closeStorage(organization, "days", next)).toEqual(last);
  await expect(t.closeStorage("another", "days", next)).rejects.toThrow();
  await expect(t.storagePolicy("another", "days")).rejects.toThrow();
  await expect(t.closeStorage(organization, "days", next + 1)).rejects.toThrow();
  await expect(t.closeStorage(organization, "days", next + 60_000)).rejects.toThrow();
});

test("an omitted storage span or missing policy does not become an empty bucket", async () => {
  const store = memoryStore();
  let at = minute;
  const t = localBucketTarget({
    organization,
    store,
    now: () => at,
    storageMeter: { maximumBytes: 20 },
  });
  const binding = await create(t, "fault");
  await binding.put("k", "abc");
  at += 5_000;
  await binding.put("k", "abcd");
  await store.transact(organization, () =>
    remove("bucket-storage-spans-v1:fault", String(at).padStart(16, "0")),
  );
  at = minute + 60_000;
  await expect(t.closeStorage(organization, "fault", minute)).rejects.toThrow();
  await store.transact(organization, () => remove("bucket-storage-policy-v1", "fault"));
  await expect(t.storagePolicy(organization, "fault")).rejects.toThrow();
  await expect(binding.put("k", "x")).rejects.toThrow();
  expect((await binding.head("k"))?.size).toBe(4);
});

test("randomized minute changes agree with a per-millisecond reference before and after closing", async () => {
  const { open, clock } = fixture(100);
  const t = open(true);
  const binding = await create(t, "timeline");
  let state = 711;
  const rand = (n: number) => {
    state = (state * 48271) % 2147483647;
    return state % n;
  };
  const samples = new Uint16Array(60_000);
  const lengths = new Map<string, number>();
  let at = 1_000;
  for (let i = 0; i < 140; i++) {
    at += rand(330);
    clock(minute + at);
    const key = `object-${rand(6)}`;
    if (rand(4) === 0) {
      await binding.delete(key);
      lengths.delete(key);
    } else {
      const size = rand(14);
      await binding.put(key, "a".repeat(size));
      lengths.set(key, size);
    }
    samples.fill(
      [...lengths.values()].reduce((a, b) => a + b, 0),
      at,
    );
  }
  clock(minute + 60_000);
  const cuts = [10_000, 30_000, 31_000, 50_000].map((t) => minute + t);
  const result = await open().closeStorage(organization, "timeline", minute, cuts);
  const reference = samples.reduce((a, b) => a + b, 0);
  expect(result.byteMilliseconds).toBe(String(reference));
  expect(result.quantity).toBe(String(Math.ceil(reference / 1_000)));
  expect(result.parts.reduce((n, p) => n + BigInt(p.quantity), 0n)).toBe(BigInt(result.quantity));
  for (const part of result.parts) {
    const raw = samples.slice(part.from - minute, part.to - minute).reduce((a, b) => a + b, 0);
    expect(part.byteMilliseconds).toBe(String(raw));
  }
  expect(await t.closeStorage(organization, "timeline", minute, cuts)).toEqual(result);
});

test("byte milliseconds do not lose precision above the safe integer limit", async () => {
  const store = memoryStore();
  const bytes = Number.MAX_SAFE_INTEGER;
  await store.transact(organization, function* () {
    yield* startBucketStorage("large", minute, bytes);
    yield* changeBucketStorage("large", minute, { previous: 0, next: bytes });
  });
  const whole = await closeBucketStorage(
    store,
    organization,
    "large",
    minute,
    [minute + 1],
    () => minute + 60_000,
  );
  expect(whole.quantity).toBe(String(BigInt(bytes) * 60n));
  expect(whole.byteMilliseconds).toBe(String(BigInt(bytes) * 60000n));
  expect(whole.parts[0]?.byteMilliseconds).toBe(String(bytes));
  expect(whole.parts.reduce((n, p) => n + BigInt(p.quantity), 0n)).toBe(BigInt(bytes) * 60n);
});
