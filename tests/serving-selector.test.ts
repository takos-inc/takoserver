import { expect, test } from "bun:test";
import { deliverServingAccess, servingLeaseFor } from "../src/edge/serving.ts";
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
  return { send, access };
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
