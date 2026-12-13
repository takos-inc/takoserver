import { expect, test } from "bun:test";
import {
  deliverServingAccess,
  publishServingCandidate,
  servingLeaseFor,
  servingStopFor,
} from "../src/edge/serving.ts";
import { readServingSchedule } from "../src/edge/static-runtime.ts";
import { put, remove } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const lease = {
  organization: "owner",
  workerUid: "worker",
  deploymentUid: "deployment",
  generation: 1,
  sequence: 1,
  allowanceId: "first",
  issuedAt: 1000,
  expiresAt: 61000,
};
const stop = {
  organization: "owner",
  workerUid: "worker",
  allowanceId: "first",
  sequence: 2,
  stoppedAt: 2000,
};
function fixture() {
  const selector = memoryStore();
  const destination = { selector, partition: "worker", organization: "owner", workerUid: "worker" };
  const send = (message: typeof lease | typeof stop) => deliverServingAccess(destination, message);
  const access = (now: number, generation = 1, worker = "worker") =>
    selector.transact("worker", () =>
      servingLeaseFor("owner", worker, "deployment", generation, now),
    );
  return { send, access, selector };
}

test("a paid selector needs an exact unexpired grant, including after delayed delivery", async () => {
  const { send, access } = fixture();
  expect(await access(1000)).toBeNull();
  await send(lease);
  await send(lease);
  expect(await access(999)).toBeNull();
  expect(await access(1000)).toEqual(lease);
  expect(await access(60999)).toEqual(lease);
  expect(await access(61000)).toBeNull();
  expect(await access(1000, 2)).toBeNull();
  expect(await access(1000, 1, "other")).toBeNull();
  for (const patch of [
    { expiresAt: 61001 },
    { issuedAt: 1 },
    { workerUid: "other" },
    { organization: "other" },
    { generation: 0 },
    { sequence: 0 },
    { allowanceId: "" },
  ])
    await expect(send({ ...lease, ...patch })).rejects.toThrow();
  expect(await access(3000)).toEqual(lease);
});
test("stop wins across reorder and lost acknowledgement while a new contract has its own allowance", async () => {
  const { send, access } = fixture();
  await send(stop);
  await send(lease);
  await send(stop);
  expect(await access(3000)).toBeNull();
  await expect(send({ ...lease, sequence: 3 })).rejects.toThrow();
  await send({ ...lease, sequence: 3, allowanceId: "second" });
  await send(stop);
  expect(await access(3000)).toEqual({ ...lease, sequence: 3, allowanceId: "second" });
  await expect(send({ ...lease, sequence: 3, allowanceId: "changed" })).rejects.toThrow();
});

test("publication compares the exact candidate, expiry and latest stop inside the selector transaction", async () => {
  const { send, access, selector } = fixture();
  const scope = {
    organization: lease.organization,
    workerUid: lease.workerUid,
    deploymentUid: lease.deploymentUid,
    generation: 2,
    operationId: "rollout",
  };
  const next = { ...lease, generation: 2, sequence: 2 };
  const candidate = { operationId: scope.operationId, lease: next };
  const publish = (value: typeof candidate, at = 3000) =>
    selector.transact("worker", () => publishServingCandidate(value, scope, at));
  await send(lease);
  for (const patch of [
    { generation: 1 },
    { organization: "other" },
    { deploymentUid: "different" },
    { workerUid: "wrong" },
    { sequence: 1 },
    { expiresAt: 61001 },
  ]) {
    expect(await publish({ ...candidate, lease: { ...next, ...patch } })).toBe(false);
  }
  expect(await publish({ ...candidate, operationId: "other" })).toBe(false);
  expect(await publish(candidate, 999)).toBe(false);
  expect(await publish(candidate, 61000)).toBe(false);
  await expect(
    selector.transact("worker", function* () {
      expect(yield* publishServingCandidate(candidate, scope, 3000)).toBe(true);
      throw new Error("selection aborted");
    }),
  ).rejects.toThrow("selection aborted");
  expect(await access(3000)).toEqual(lease);
  await send({ ...stop, sequence: 3 });
  expect(await publish(candidate)).toBe(false);
  expect(await publish({ ...candidate, lease: { ...next, sequence: 4 } })).toBe(false);
  expect(await access(3000, 2)).toBeNull();
  const replacement = { ...next, allowanceId: "replacement", sequence: 5 };
  expect(await publish({ ...candidate, lease: replacement })).toBe(true);
  expect(await access(3000, 2)).toEqual(replacement);
});

test("a renewal hint survives lease expiry but never authorizes traffic, deletion or a different generation", async () => {
  const { send, access, selector } = fixture();
  const scope = {
    selector,
    partition: "worker",
    organization: lease.organization,
    workerUid: lease.workerUid,
  };
  const activate = (generation: number) =>
    selector.transact(scope.partition, () =>
      put("static-active", scope.workerUid, {
        uid: lease.deploymentUid,
        versions: [],
        paid: { organization: lease.organization, generation },
      }),
    );
  await send(lease);
  expect(await readServingSchedule(scope)).toBeNull();
  await activate(1);
  expect(await access(lease.expiresAt)).toBeNull();
  expect(await readServingSchedule(scope)).toEqual(lease);
  expect(await readServingSchedule({ ...scope, organization: "other" })).toBeNull();
  await activate(2);
  expect(await readServingSchedule(scope)).toBeNull();
  await activate(1);
  await send(stop);
  expect(await readServingSchedule(scope)).toBeNull();
  await send({ ...lease, sequence: 3, allowanceId: "other" });
  await selector.transact(scope.partition, () => remove("static-active", scope.workerUid));
  expect(await readServingSchedule(scope)).toBeNull();
});

test("late old-allowance stops remain available to close budgets without replacing newer service", async () => {
  const { send, access, selector } = fixture();
  const replacement = { ...lease, allowanceId: "replacement", sequence: 3 };
  await send(lease);
  await send(replacement);
  const read = (allowance = lease.allowanceId) =>
    selector.transact("worker", () =>
      servingStopFor(lease.organization, lease.workerUid, allowance),
    );
  expect(await read()).toBeNull();
  await send(stop);
  await send(stop);
  expect(await read()).toEqual(stop);
  expect(await read("replacement")).toBeNull();
  await expect(send({ ...stop, stoppedAt: 1900 })).rejects.toThrow("Conflicting");
  await expect(send({ ...stop, sequence: 4 })).rejects.toThrow("Conflicting");
  await expect(send({ ...lease, sequence: 5 })).rejects.toThrow("Retired");
  const scope = {
    organization: lease.organization,
    workerUid: lease.workerUid,
    deploymentUid: lease.deploymentUid,
    generation: 1,
    operationId: "stale",
  };
  expect(
    await selector.transact("worker", () =>
      publishServingCandidate(
        { operationId: "stale", lease: { ...lease, sequence: 6 } },
        scope,
        3500,
      ),
    ),
  ).toBe(false);
  expect(await read()).toEqual(stop);
  expect(await access(3500)).toEqual(replacement);
});

test("a contradictory stop predating the current grant cannot invent a cutoff", async () => {
  const { send, access, selector } = fixture();
  const granted = { ...lease, sequence: 3 };
  await send(granted);
  await expect(send(stop)).rejects.toThrow("predates");
  expect(
    await selector.transact("worker", () => servingStopFor("owner", "worker", "first")),
  ).toBeNull();
  expect(await access(3000)).toEqual(granted);
});
