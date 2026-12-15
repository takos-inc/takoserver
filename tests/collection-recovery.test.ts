import { expect, test } from "bun:test";
import {
  type Attempt,
  type CollectionHead,
  collectionRecoveryPage,
} from "../src/billing/collection.ts";
import { canonical } from "../src/core/json.ts";
import type { CollectionRail } from "../src/index.ts";
import { get, put, remove, scan } from "../src/storage/transaction.ts";
import { cardFixture } from "./card-contract.ts";
import { memoryStore } from "./memory.ts";

const HEAD = "billing-collection-v1";
const HISTORY = "billing-collection-history-v1";
const EVENTS = "billing-collection-event-v1";
const headKey = "current";
const keyFor = (sequence: number) => String(Number.MAX_SAFE_INTEGER - sequence).padStart(16, "0");

async function seedHistory(count: number) {
  const store = memoryStore();
  const organization = "recovery-org";
  const fixture = cardFixture(store, organization);
  const order = await fixture.quote();
  await fixture.approve(order);
  const rail: CollectionRail = {
    lookup: async () => null,
    collect: async (request) => ({ ...request, eventId: "evt-recovery", outcome: "paid" }),
  };
  await fixture.advance(rail);

  await store.transact(organization, function* () {
    const [first] = yield* scan<Attempt>(HISTORY, "", null, 1);
    if (!first) throw new Error("Fixture did not create a collection attempt");
    const head = yield* get<CollectionHead>(HEAD, headKey);
    if (!head) throw new Error("Fixture did not create a collection head");
    for (let sequence = 2; sequence <= count; sequence += 1) {
      const row = structuredClone(first.value);
      row.item.sequence = sequence;
      row.item.status = "failed";
      row.request.externalKey = `recovery-${sequence}`;
      delete row.paidEventId;
      yield* put(HISTORY, keyFor(sequence), row);
    }
    head.sequence = count;
    yield* put(HEAD, headKey, head);
  });
  return { store, organization };
}

const readPage = (
  store: ReturnType<typeof memoryStore>,
  org: string,
  sequence: number,
  before?: number,
) => store.transact(org, () => collectionRecoveryPage(org, sequence, before));

test("recovery pages return complete verified history newest first beyond the recent summary window", async () => {
  const { store, organization } = await seedHistory(70);
  const first = await readPage(store, organization, 70);
  expect(first).toHaveLength(64);
  expect(first.map(({ item }) => item.sequence)).toEqual(
    Array.from({ length: 64 }, (_, index) => 70 - index),
  );
  expect(first.every(({ item }) => item.status === "failed")).toBe(true);

  const second = await readPage(store, organization, 70, 7);
  expect(second.map(({ item }) => item.sequence)).toEqual([6, 5, 4, 3, 2, 1]);
  expect(second.at(-1)?.item.status).toBe("paid");
});

test("recovery rejects gaps, rows newer than the head, and rows beyond sequence one", async () => {
  const gap = await seedHistory(70);
  await gap.store.transact(gap.organization, function* () {
    yield* remove(HISTORY, keyFor(34));
  });
  await expect(readPage(gap.store, gap.organization, 70)).rejects.toMatchObject({
    code: "billing-conflict",
  });

  const newer = await seedHistory(1);
  await newer.store.transact(newer.organization, function* () {
    const [first] = yield* scan<Attempt>(HISTORY, "", null, 1);
    if (!first) throw new Error("Missing attempt");
    const row = structuredClone(first.value);
    row.item.sequence = 2;
    row.item.status = "failed";
    row.request.externalKey = "recovery-2";
    delete row.paidEventId;
    yield* put(HISTORY, keyFor(2), row);
  });
  await expect(readPage(newer.store, newer.organization, 1)).rejects.toMatchObject({
    code: "billing-conflict",
  });

  const older = await seedHistory(1);
  await older.store.transact(older.organization, function* () {
    const [first] = yield* scan<Attempt>(HISTORY, "", null, 1);
    if (!first) throw new Error("Missing attempt");
    const row = structuredClone(first.value);
    row.item.sequence = 0;
    row.item.status = "failed";
    row.request.externalKey = "recovery-0";
    delete row.paidEventId;
    yield* put(HISTORY, String(Number.MAX_SAFE_INTEGER).padStart(16, "0"), row);
  });
  await expect(readPage(older.store, older.organization, 1)).rejects.toMatchObject({
    code: "billing-conflict",
  });
});

test("recovery requires the exact live head and matching durable paid receipt", async () => {
  const head = await seedHistory(70);
  await head.store.transact(head.organization, function* () {
    const value = yield* get<CollectionHead>(HEAD, headKey);
    if (!value) throw new Error("Missing head");
    value.sequence -= 1;
    yield* put(HEAD, headKey, value);
  });
  await expect(readPage(head.store, head.organization, 70)).rejects.toMatchObject({
    code: "billing-conflict",
  });

  const receipt = await seedHistory(1);
  await receipt.store.transact(receipt.organization, function* () {
    const row = yield* get<Attempt>(HISTORY, keyFor(1));
    if (!row?.paidEventId) throw new Error("Missing paid fixture row");
    yield* put(EVENTS, row.paidEventId, canonical({ tampered: true }));
  });
  await expect(readPage(receipt.store, receipt.organization, 1)).rejects.toMatchObject({
    code: "billing-conflict",
  });
});

test("empty recovery is valid only without a head or history, and cursors stay page-aligned", async () => {
  const empty = memoryStore();
  expect(await readPage(empty, "recovery-org", 0)).toEqual([]);

  const { store, organization } = await seedHistory(70);
  await expect(readPage(store, organization, 0)).rejects.toMatchObject({
    code: "billing-conflict",
  });
  await expect(readPage(store, organization, 70, 6)).rejects.toMatchObject({
    code: "billing-conflict",
  });
  await expect(
    readPage(store, organization, 70, Number.MAX_SAFE_INTEGER + 1),
  ).rejects.toMatchObject({ code: "billing-conflict" });
});

test("full and one-row tails do not hide an unexpected history row or a changed owner", async () => {
  const { store, organization } = await seedHistory(65);
  expect((await readPage(store, organization, 65)).length).toBe(64);
  expect((await readPage(store, organization, 65, 2)).map((r) => r.item.sequence)).toEqual([1]);
  await store.transact(organization, function* () {
    const row = yield* get<Attempt>(HISTORY, keyFor(1));
    if (!row) throw new Error("No history");
    row.request.organization = "foreign";
    yield* put(HISTORY, keyFor(1), row);
  });
  await expect(readPage(store, organization, 65, 2)).rejects.toMatchObject({
    code: "billing-conflict",
  });
  const full = await seedHistory(64);
  await full.store.transact(full.organization, () => put(HISTORY, "z", {}));
  await expect(readPage(full.store, full.organization, 64)).rejects.toMatchObject({
    code: "billing-conflict",
  });
});

test("a pending history entry must be the live outstanding attempt", async () => {
  const store = memoryStore();
  const f = cardFixture(store, "pending-org");
  await f.approve(await f.quote());
  expect((await readPage(store, f.organization, 1))[0]?.item.status).toBe("pending");
  await store.transact(f.organization, function* () {
    const head = yield* get<CollectionHead>(HEAD, headKey);
    if (!head) throw new Error("Missing head");
    yield* put(HEAD, headKey, { ...head, outstanding: null, enrollment: null });
  });
  await expect(readPage(store, f.organization, 1)).rejects.toMatchObject({
    code: "billing-conflict",
  });
});
