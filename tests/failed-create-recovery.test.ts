import { expect, test } from "bun:test";
import { Host } from "../src/core/host.ts";
import type { FailedCreateRecoveryRequest } from "../src/core/failed-create-recovery.ts";
import { HostKeys } from "../src/core/keys.ts";
import type { Target } from "../src/core/model.ts";
import { Settlement } from "../src/settlement/domain.ts";
import {
  EDGE_V2_KV_NAMESPACE_FORM,
  EDGE_V2_OBJECT_BUCKET_FORM,
  EDGE_V2_QUEUE_FORM,
  EDGE_V2_SQLITE_DATABASE_FORM,
  edgeV2Forms,
} from "../src/edge-v2/catalog.ts";
import { get, put } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const organization = "recovery-org";
const principal = { organization, actor: "owner", sessionId: null };
const forms = [
  EDGE_V2_SQLITE_DATABASE_FORM,
  EDGE_V2_KV_NAMESPACE_FORM,
  EDGE_V2_OBJECT_BUCKET_FORM,
  EDGE_V2_QUEUE_FORM,
];
const specs = [{}, {}, {}, { messageRetentionSeconds: 345_600 }];
const failedTarget: Target = {
  async execute() {
    return { status: "failed", effect: "partial", fenced: true, code: "target_unavailable" };
  },
  async reconcile() {
    throw new Error("no reconciliation after terminal failure");
  },
  async observe() {
    throw new Error("no observation");
  },
};
const observation = () => ({ observed: {}, output: {}, observedAt: new Date().toISOString() });
const receipt = (
  job: { operationId: string; resourceUid: string; generation: number; form: string },
  origin: { operationId: string; generation: number },
) => ({
  kind: "failed-create-recovery" as const,
  operationId: job.operationId,
  resourceUid: job.resourceUid,
  generation: job.generation,
  originalOperationId: origin.operationId,
  originalGeneration: origin.generation,
  form: job.form,
});

async function fixture(formIndex: number, authorizeRecovery = true) {
  const store = memoryStore();
  const keys = await HostKeys.fromBytes(new Uint8Array(32).fill(71), new Uint8Array(32).fill(72));
  const selected = edgeV2Forms().filter((form) => forms.includes(form.form));
  let now = Date.parse("2026-12-28T08:00:00.000Z");
  let ownerAllowed = true;
  const host = new Host({
    store,
    keys,
    forms: selected,
    capacity: 1,
    authorize: function* (p) {
      yield* get("test", "authorize");
      if (p.actor !== "owner") return { write: false, billing: false };
      return { write: true, billing: true };
    },
    authorizeFailedCreateRecovery: authorizeRecovery
      ? async (p) => ownerAllowed && p.organization === organization && p.actor === "owner"
      : undefined,
    clock: () => now,
    dispatchLeaseMs: 1,
  });
  const form = forms[formIndex];
  const name = `failed-${formIndex}`;
  const spec = specs[formIndex];
  if (!form || !spec) throw new Error("invalid fixture index");
  const selectedForm = selected.find((f) => f.form === form);
  if (!selectedForm) throw new Error("missing fixture Form");
  const originalKey = `failed-create-${formIndex}-00001`;
  const first = await host.mutate(principal, originalKey, {
    action: "create",
    body: { form, name, spec },
  });
  if (first.status === 204) throw new Error("expected Create operation");
  await host.dispatch(organization, first.body.id, failedTarget);
  const request: FailedCreateRecoveryRequest = {
    operationId: first.body.id,
    resourceUid: first.body.resourceUid,
    generation: 1,
    name,
    form,
    clientReference: null,
    spec: selectedForm.validate(spec, [], null).spec,
  };
  return {
    store,
    host,
    request,
    originalKey,
    advance: () => (now += 2),
    allowOwner: (allowed: boolean) => (ownerAllowed = allowed),
  };
}

for (let index = 0; index < forms.length; index++) {
  test(`failed first Create keeps ${forms[index]} and confirms same UID through private proof`, async () => {
    const { host, request, originalKey, advance } = await fixture(index);
    const calls: string[] = [];
    const target: Target = {
      async execute() {
        calls.push("execute");
        throw new Error("must not execute");
      },
      async reconcile() {
        calls.push("reconcile");
        throw new Error("must not reconcile");
      },
      async fence() {
        calls.push("fence");
        throw new Error("must not fence");
      },
      async recoverFailedCreate(job, origin) {
        calls.push("recover");
        expect(origin).toEqual({ operationId: request.operationId, generation: 1 });
        expect(job.resourceUid).toBe(request.resourceUid);
        expect(job.generation).toBe(2);
        return { status: "succeeded", observation: observation(), receipt: receipt(job, origin) };
      },
      async observe() {
        calls.push("observe");
        throw new Error("must not observe");
      },
    };
    const key = `failed-recovery-${index}-00001`;
    const accepted = await host.resumeFailedCreate(principal, key, request);
    expect(accepted.status).toBe(202);
    if (accepted.status === 204) throw new Error("expected recovery operation");
    expect(await host.resumeFailedCreate(principal, key, request)).toEqual(accepted);
    expect((await host.read(principal, request.resourceUid)).phase).toBe("pending");
    await expect(
      host.mutate(principal, `failed-update-${index}-00001`, {
        action: "update",
        uid: request.resourceUid,
        generation: 2,
        body: { spec: request.spec },
      }),
    ).rejects.toMatchObject({ code: "resource-busy" });
    await host.dispatch(organization, accepted.body.id, {
      ...target,
      recoverFailedCreate: undefined,
    });
    expect((await host.operation(principal, accepted.body.id)).status).toBe("pending");
    advance();
    await host.dispatch(organization, accepted.body.id, target);
    expect(calls).toEqual(["recover"]);
    const confirmed = await host.read(principal, request.resourceUid);
    expect(confirmed.phase).toBe("idle");
    expect(confirmed.confirmed).toEqual({ generation: 2, spec: request.spec });
    expect((await host.operation(principal, request.operationId)).status).toBe("failed");
    const oldReplay = await host.mutate(principal, originalKey, {
      action: "create",
      body: { form: request.form, name: request.name, spec: specs[index] ?? {} },
    });
    expect(oldReplay.status).toBe(200);
    if (oldReplay.status !== 204) expect(oldReplay.body.id).toBe(request.operationId);
    const replay = await host.resumeFailedCreate(principal, key, request);
    expect(replay.status).toBe(200);
    if (replay.status !== 204) expect(replay.body.id).toBe(accepted.body.id);
    await expect(
      host.resumeFailedCreate(principal, `failed-recovery-${index}-00002`, request),
    ).rejects.toMatchObject({ code: "dependency-conflict" });
  });
}

test("recovery rejects missing authority, foreign organization and stale or changed identity", async () => {
  const disabled = await fixture(0, false);
  await expect(
    disabled.host.resumeFailedCreate(principal, "recovery-disabled-0001", disabled.request),
  ).rejects.toMatchObject({ status: 403 });
  const { host, request } = await fixture(1);
  await expect(
    host.resumeFailedCreate(
      { organization: "other-org", actor: "owner", sessionId: null },
      "recovery-foreign-0001",
      request,
    ),
  ).rejects.toMatchObject({ status: 403 });
  for (const changed of [
    { ...request, generation: 2 },
    { ...request, name: "other" },
    { ...request, form: EDGE_V2_QUEUE_FORM },
    { ...request, spec: { locationHint: "elsewhere" } },
    { ...request, operationId: "op_other" },
  ])
    await expect(
      host.resumeFailedCreate(principal, "recovery-changed-0001", changed),
    ).rejects.toBeDefined();
  expect((await host.read(principal, request.resourceUid)).generation).toBe(1);
});

test("lost private proof response repeats only the proof path and keeps one new operation", async () => {
  const { host, request, advance } = await fixture(2);
  const key = "lost-proof-response-0001";
  const accepted = await host.resumeFailedCreate(principal, key, request);
  if (accepted.status === 204) throw new Error("expected operation");
  let calls = 0;
  const target: Target = {
    ...failedTarget,
    async execute() {
      throw new Error("execute forbidden");
    },
    async reconcile() {
      throw new Error("reconcile forbidden");
    },
    async recoverFailedCreate(job, origin) {
      calls++;
      if (calls === 1) throw new Error("receipt response lost");
      return { status: "succeeded", observation: observation(), receipt: receipt(job, origin) };
    },
  };
  await host.dispatch(organization, accepted.body.id, target);
  expect((await host.operation(principal, accepted.body.id)).status).toBe("pending");
  advance();
  await host.dispatch(organization, accepted.body.id, target);
  expect(calls).toBe(2);
  expect((await host.operation(principal, accepted.body.id)).status).toBe("succeeded");
  expect((await host.resumeFailedCreate(principal, key, request)).status).toBe(200);
});

test("a mismatched proof receipt cannot settle the recovery", async () => {
  const { host, request, advance } = await fixture(0);
  const accepted = await host.resumeFailedCreate(principal, "wrong-proof-receipt-0001", request);
  if (accepted.status === 204) throw new Error("expected operation");
  const target: Target = {
    ...failedTarget,
    async recoverFailedCreate(job, origin) {
      return {
        status: "succeeded",
        observation: observation(),
        receipt: { ...receipt(job, origin), originalOperationId: "op_wrong" },
      };
    },
  };
  await host.dispatch(organization, accepted.body.id, target);
  expect((await host.operation(principal, accepted.body.id)).status).toBe("pending");
  advance();
  await host.dispatch(organization, accepted.body.id, {
    ...target,
    async recoverFailedCreate(job, origin) {
      return { status: "succeeded", observation: observation(), receipt: receipt(job, origin) };
    },
  });
  expect((await host.operation(principal, accepted.body.id)).status).toBe("succeeded");
});

test("revoked owner cannot dispatch a previously accepted recovery", async () => {
  const { host, request, allowOwner } = await fixture(1);
  const accepted = await host.resumeFailedCreate(principal, "revoked-owner-recovery-0001", request);
  if (accepted.status === 204) throw new Error("expected operation");
  let calls = 0;
  const target: Target = {
    ...failedTarget,
    async recoverFailedCreate(job, origin) {
      calls++;
      return { status: "succeeded", observation: observation(), receipt: receipt(job, origin) };
    },
  };
  allowOwner(false);
  await host.dispatch(organization, accepted.body.id, target);
  expect(calls).toBe(0);
  expect((await host.operation(principal, accepted.body.id)).status).toBe("pending");
  allowOwner(true);
  await host.dispatch(organization, accepted.body.id, target);
  expect(calls).toBe(1);
  expect((await host.operation(principal, accepted.body.id)).status).toBe("succeeded");
});

test("revocation during physical readback leaves the same receipt and operation pending", async () => {
  const { host, request, allowOwner, originalKey } = await fixture(2);
  const key = "readback-revocation-0001";
  const accepted = await host.resumeFailedCreate(principal, key, request);
  if (accepted.status === 204) throw new Error("expected operation");
  let releaseReadback = () => {};
  let readbackStarted = () => {};
  const waitForRelease = new Promise<void>((resolve) => (releaseReadback = resolve));
  const waitForStart = new Promise<void>((resolve) => (readbackStarted = resolve));
  let calls = 0;
  let recordedOperation: string | null = null;
  let storedReceipt: ReturnType<typeof receipt> | null = null;
  let receiptsWritten = 0;
  const target: Target = {
    ...failedTarget,
    async execute() {
      throw new Error("ordinary execute forbidden");
    },
    async reconcile() {
      throw new Error("ordinary reconcile forbidden");
    },
    async recoverFailedCreate(job, origin) {
      calls++;
      if (recordedOperation !== null) expect(job.operationId).toBe(recordedOperation);
      recordedOperation = job.operationId;
      if (calls === 1) {
        readbackStarted();
        await waitForRelease;
      }
      if (storedReceipt === null) {
        storedReceipt = receipt(job, origin);
        receiptsWritten++;
      }
      return { status: "succeeded", observation: observation(), receipt: storedReceipt };
    },
  };
  const firstDispatch = host.dispatch(organization, accepted.body.id, target);
  await waitForStart;
  allowOwner(false);
  releaseReadback();
  await firstDispatch;
  expect(calls).toBe(1);
  expect(recordedOperation === accepted.body.id).toBe(true);
  expect((await host.operation(principal, accepted.body.id)).status).toBe("pending");
  expect((await host.read(principal, request.resourceUid)).confirmed).toBeNull();
  expect((await host.operation(principal, request.operationId)).status).toBe("failed");
  allowOwner(true);
  await host.dispatch(organization, accepted.body.id, target);
  expect(calls).toBe(2);
  expect(receiptsWritten).toBe(1);
  expect((await host.operation(principal, accepted.body.id)).status).toBe("succeeded");
  expect((await host.read(principal, request.resourceUid)).confirmed?.generation).toBe(2);
  expect((await host.resumeFailedCreate(principal, key, request)).status).toBe(200);
  const oldReplay = await host.mutate(principal, originalKey, {
    action: "create",
    body: { form: request.form, name: request.name, spec: specs[2] ?? {} },
  });
  expect(oldReplay.status).toBe(200);
  if (oldReplay.status !== 204) expect(oldReplay.body.id).toBe(request.operationId);
});

test("a funded failed Create retains its old released hold and charges no second Create", async () => {
  const store = memoryStore();
  const keys = await HostKeys.fromBytes(new Uint8Array(32).fill(73), new Uint8Array(32).fill(74));
  const form = edgeV2Forms().find((item) => item.form === EDGE_V2_QUEUE_FORM);
  if (!form) throw new Error("missing Queue Form");
  const offering = { id: "queue-offer", revision: "r1" };
  const method = "https://example.test/payment/1.0.0";
  const profile = new Settlement({
    offerings: [
      {
        ...offering,
        form: form.form,
        pricing: "metered",
        asset: "USD",
        taxMode: "inclusive",
        billingPrecision: 6,
        components: [
          { id: "create", kind: "action", action: "create", price: "0.75" },
          {
            id: "requests",
            kind: "metered",
            meter: "queue-message",
            unitQuantity: "1",
            unitPrice: "0.01",
          },
        ],
        exitGraceSeconds: 60,
        acceptedMethods: [method],
        termsUrl: "https://example.test/terms",
      },
    ],
    active: [offering],
    methods: [
      {
        method,
        asset: "USD",
        billingModel: "postpaid",
        minAmount: "0.01",
        maxAmount: "10",
        supportsStanding: true,
        maxWindowSeconds: 3600,
        supportsTopUp: true,
        refundPolicy: "none",
        autonomous: true,
      },
    ],
    taxMode: "inclusive",
    reconcileLimitSeconds: 60,
    usageDelayLimitSeconds: 60,
  });
  const now = "2026-12-28T08:00:00.000Z";
  const allowanceId = "queue-allowance-1";
  await store.transact(organization, () =>
    profile.open(
      true,
      "queue-open-allowance-0001",
      "digest",
      allowanceId,
      { method, asset: "USD", maxAmount: "2" },
      now,
      true,
    ),
  );
  const host = new Host({
    store,
    keys,
    forms: [form],
    capacity: 1,
    profile,
    authorize: function* () {
      yield* get("test", "authorize");
      return { write: true, billing: true };
    },
    authorizeFailedCreateRecovery: async () => true,
    clock: () => Date.parse(now),
  });
  const original = await host.mutate(principal, "funded-create-queue-0001", {
    action: "create",
    body: {
      form: form.form,
      name: "funded-queue",
      spec: {},
      settlement: { offering, allowanceId },
    },
  });
  if (original.status === 204) throw new Error("expected operation");
  expect(original.body.settlement?.status).toBe("held");
  await host.dispatch(organization, original.body.id, failedTarget);
  expect((await host.operation(principal, original.body.id)).settlement?.status).toBe("released");
  const request: FailedCreateRecoveryRequest = {
    operationId: original.body.id,
    resourceUid: original.body.resourceUid,
    generation: 1,
    name: "funded-queue",
    form: form.form,
    clientReference: null,
    spec: form.validate({}, [], null).spec,
  };
  await store.transact(organization, function* () {
    const row = yield* get<{ status: string }>("allowance", allowanceId);
    if (!row) throw new Error("missing allowance");
    row.status = "closed";
    yield* put("allowance", allowanceId, row);
  });
  await expect(
    host.resumeFailedCreate(principal, "unfunded-recovery-queue", request),
  ).rejects.toMatchObject({ code: "allowance-state-conflict" });
  await store.transact(organization, function* () {
    const row = yield* get<{ status: string }>("allowance", allowanceId);
    if (!row) throw new Error("missing allowance");
    row.status = "active";
    yield* put("allowance", allowanceId, row);
  });
  const accepted = await host.resumeFailedCreate(principal, "funded-recovery-queue-1", request);
  if (accepted.status === 204) throw new Error("expected operation");
  expect(accepted.body.settlement).toBeUndefined();
  expect(
    (await store.transact(organization, () => profile.allowance(true, allowanceId))).heldAmount,
  ).toBe("0");
  const target: Target = {
    ...failedTarget,
    async recoverFailedCreate(job, origin) {
      return { status: "succeeded", observation: observation(), receipt: receipt(job, origin) };
    },
  };
  await store.transact(organization, function* () {
    const row = yield* get<{ status: string }>("allowance", allowanceId);
    if (!row) throw new Error("missing allowance");
    row.status = "closed";
    yield* put("allowance", allowanceId, row);
  });
  await expect(host.dispatch(organization, accepted.body.id, target)).rejects.toMatchObject({
    code: "allowance-state-conflict",
  });
  expect((await host.operation(principal, accepted.body.id)).status).toBe("pending");
  await store.transact(organization, function* () {
    const row = yield* get<{ status: string }>("allowance", allowanceId);
    if (!row) throw new Error("missing allowance");
    row.status = "active";
    yield* put("allowance", allowanceId, row);
  });
  await host.dispatch(organization, accepted.body.id, target);
  const balance = await store.transact(organization, () => profile.allowance(true, allowanceId));
  expect(balance.heldAmount).toBe("0");
  expect(balance.chargedAmount).toBe("0");
  expect((await host.read(principal, request.resourceUid)).confirmed?.generation).toBe(2);
});

test("a changed target failure cannot be adopted", async () => {
  const { host, request, store } = await fixture(3);
  await store.transact(organization, function* () {
    const op = yield* get<{ error: { code: string } }>("operation", request.operationId);
    if (!op) throw new Error("missing source");
    op.error.code = "execution_failed";
    yield* put("operation", request.operationId, op);
  });
  await expect(
    host.resumeFailedCreate(principal, "wrong-failure-0001", request),
  ).rejects.toMatchObject({
    code: "dependency-conflict",
  });
});
