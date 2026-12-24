import { expect, test } from "bun:test";
import {
  deliverServingStops,
  hasServingStops,
  queueServingStop,
  recordServingLease,
  watchServingStops,
  type ServingStop,
} from "../src/billing/serving.ts";
import { get, scan, type Store } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const org = "subscriber";

async function close(store: Store, allowanceId: string, ...workers: string[]) {
  await store.transact(org, function* () {
    for (const worker of workers) yield* watchServingStops(org, allowanceId, worker);
    yield* queueServingStop(org, allowanceId, 120);
  });
}

const pending = (store: Store, allowanceId: string) =>
  store.transact(org, function* () {
    return (yield* scan("billing-serving-lease", allowanceId + ":", null, 256)).map(
      (row) => row.key,
    );
  });

test("a missing reply does not delay the next Worker, and only its own stop is replayed", async () => {
  const store = memoryStore();
  await close(store, "old", "app", "site");
  const gate = Promise.withResolvers<void>();
  const sent: ServingStop[] = [];
  const flight = deliverServingStops(store, org, async (stop) => {
    sent.push(stop);
    if (stop.workerUid === "app") await gate.promise;
  });
  // Both sends and the independent ACK can run while the app is unreachable.
  await Bun.sleep(0);
  const before = await pending(store, "old");
  gate.reject(new Error("response lost"));
  await expect(flight).rejects.toThrow("response lost");
  expect(before).toEqual(["old:app"]);
  expect(sent.map((item) => item.workerUid).sort()).toEqual(["app", "site"]);
  expect(await hasServingStops(store, org)).toBe(true);
  const replay: ServingStop[] = [];
  expect(
    await deliverServingStops(store, org, async (stop) => {
      replay.push(stop);
    }),
  ).toBe(1);
  expect(replay).toEqual(sent.filter((item) => item.workerUid === "app"));
  expect(await hasServingStops(store, org)).toBe(false);
});

test("full pages of failures rotate across Workers and allowances, including after restart", async () => {
  const store = memoryStore();
  await close(store, "a", "a1", "a2", "a3", "a4", "a5");
  await close(store, "b", "b1");
  const calls: string[][] = [];
  const unavailable = new Set(["a1", "a2"]);
  for (let i = 0; i < 3; i++) {
    const page: string[] = [];
    calls.push(page);
    // A newly constructed sender receives only the restored Store.
    const attempt = deliverServingStops(
      { transact: store.transact },
      org,
      async (stop) => {
        page.push(stop.workerUid);
        if (unavailable.has(stop.workerUid)) throw new Error("offline");
      },
      2,
    );
    if (i === 0) await expect(attempt).rejects.toThrow("offline");
    else expect(await attempt).toBe(2);
  }
  expect(calls).toEqual([
    ["a1", "a2"],
    ["b1", "a3"],
    ["a4", "a5"],
  ]);
  expect(await pending(store, "a")).toEqual(["a:a1", "a:a2"]);
  expect(await pending(store, "b")).toEqual([]);
  expect(await hasServingStops(store, org)).toBe(true);
  const retried: string[] = [];
  expect(
    await deliverServingStops(store, org, async (stop) => {
      retried.push(stop.workerUid);
    }),
  ).toBe(2);
  expect(retried).toEqual(["a1", "a2"]);
  expect(await hasServingStops(store, org)).toBe(false);
  expect(await store.transact(org, () => scan("billing-serving-delivery", "", null, 1))).toEqual(
    [],
  );
});

test("a late ACK cannot delete a different recipient revision or affect another organization", async () => {
  const store = memoryStore();
  await close(store, "same", "app");
  await store.transact("other", function* () {
    yield* watchServingStops("other", "same", "app");
    yield* queueServingStop("other", "same", 110);
  });
  const arrived = Promise.withResolvers<void>();
  const wait = Promise.withResolvers<void>();
  const delivery = deliverServingStops(store, org, async () => {
    arrived.resolve();
    await wait.promise;
  });
  await arrived.promise;
  await store.transact(org, () =>
    recordServingLease({
      organization: org,
      workerUid: "app",
      allowanceId: "same",
      deploymentUid: "deploy",
      generation: 2,
      sequence: 9,
      issuedAt: 100,
      expiresAt: 300,
    }),
  );
  wait.resolve();
  await delivery;
  expect(await pending(store, "same")).toEqual(["same:app"]);
  expect(await hasServingStops(store, org)).toBe(true);
  expect(
    await store.transact("other", () => get("billing-serving-lease", "same:app")),
  ).toBeTruthy();
  expect(await hasServingStops(store, "other")).toBe(true);
});

test("within one page, wrapping past the final recipient never sends it twice", async () => {
  const store = memoryStore();
  await close(store, "old", "one", "two");
  await expect(
    deliverServingStops(
      store,
      org,
      async () => {
        throw new Error("offline");
      },
      1,
    ),
  ).rejects.toThrow("offline");
  const seen: string[] = [];
  expect(
    await deliverServingStops(
      store,
      org,
      async (stop) => {
        seen.push(stop.workerUid);
      },
      20,
    ),
  ).toBe(2);
  expect(seen).toEqual(["two", "one"]);
  expect(await hasServingStops(store, org)).toBe(false);
});
