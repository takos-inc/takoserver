import { expect, test } from "bun:test";
import { SubscriptionCheckout, type CheckoutOptions } from "../src/billing/checkout.ts";
import { watchServingStops, type ServingStop } from "../src/billing/serving.ts";
import type { Authorize, Principal } from "../src/core/access.ts";
import type { Operation, Resource } from "../src/core/model.ts";
import type { RecordState } from "../src/core/records.ts";
import { Settlement } from "../src/settlement/domain.ts";
import type { Offering, PaymentMethod } from "../src/settlement/model.ts";
import { get, put } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const organization = "org-serving";
const owner: Principal = { organization, actor: "owner", sessionId: null };
const method = "https://payment.example.test/postpaid/1.0.0";
const form = "https://edge.forms.takoform.com/forms/WorkerDeployment/1.0.0/";
const offering = { id: "deployment-paid", revision: "r1" };

async function fixture() {
  const store = memoryStore();
  let now = "2026-01-31T12:30:34.567Z";
  let backing = true;
  let payment = true;
  let write = true;
  const policy: PaymentMethod = {
    method,
    asset: "USD",
    billingModel: "postpaid",
    minAmount: "0.01",
    maxAmount: "100",
    supportsStanding: true,
    maxWindowSeconds: 86400,
    supportsTopUp: true,
    refundPolicy: "none",
    autonomous: true,
  };
  const offer: Offering = {
    ...offering,
    form,
    pricing: "metered",
    asset: "USD",
    taxMode: "inclusive",
    billingPrecision: 6,
    components: [{ id: "create", kind: "action", action: "create", price: "0.000001" }],
    exitGraceSeconds: 86400,
    acceptedMethods: [method],
    termsUrl: "https://example.test/terms",
  };
  const domain = new Settlement({
    offerings: [offer],
    active: [offering],
    methods: [policy],
    taxMode: "inclusive",
    reconcileLimitSeconds: 60,
    usageDelayLimitSeconds: 60,
  });
  const authorize: Authorize = function* () {
    const revoked = yield* get<boolean>("test", "revoked");
    return { write: write && !revoked, billing: true };
  };
  const options: CheckoutOptions = {
    now: () => now,
    management: () => ({
      priceVersion: "price-1",
      runnerUnit: "minute",
      stateUnit: "MiB-hour",
      runnerUnitMicros: 1,
      stateUnitMicros: 2,
    }),
    terms: () => ({
      currency: "USD",
      taxMode: "inclusive",
      minimumMicros: 2_000_000,
      priceVersion: "price-1",
      billingPeriod: "utc-monthly-anniversary",
    }),
    paymentMethodUsable: function* () {
      const blocked = yield* get<boolean>("test", "payment-blocked");
      return payment && !blocked;
    },
    runtime: {
      domain,
      method,
      hostOrigin: "https://host.example.test",
      backingConfirmed: function* () {
        const blocked = yield* get<boolean>("test", "backing-blocked");
        return backing && !blocked;
      },
    },
  };
  const checkout = new SubscriptionCheckout(store, authorize, options);
  const order = await checkout.quote(owner, organization, {
    services: ["management", "runtime"],
    maximumMicros: 3_000_000,
    paymentMethodId: "payment-1",
  });
  await checkout.approve(owner, organization, {
    orderId: order.id,
    accepted: true,
    services: order.services,
    terms: order.terms,
    consent: order.consent,
  });
  const allowanceId = (await checkout.runtimeAuthorization(owner, organization)).id;
  return {
    store,
    checkout,
    domain,
    allowanceId,
    setTime: (value: string) => {
      now = value;
    },
    setWrite: (value: boolean) => {
      write = value;
    },
    setPayment: (value: boolean) => {
      payment = value;
    },
    setBacking: (value: boolean) => {
      backing = value;
    },
  };
}

async function seed(
  f: Awaited<ReturnType<typeof fixture>>,
  uid: string,
  workerUid: string,
  change: Partial<Resource> = {},
) {
  const spec = {
    worker: { resourceUid: workerUid },
    versions: [{ workerVersion: { resourceUid: `version-${uid}` }, weight: 10000 }],
  };
  const resource: Resource = {
    uid,
    form,
    name: uid,
    clientReference: null,
    generation: 1,
    confirmed: { generation: 1, spec },
    observedAt: "2026-01-31T12:30:34.567Z",
    phase: "idle",
    spec,
    observed: {
      ready: true,
      active: true,
      selectedVersions: [{ resourceUid: `version-${uid}`, weight: 10000 }],
    },
    output: {},
    lastOperation: "op-create",
    lastError: null,
    createdAt: "2026-01-31T12:30:34.567Z",
    settlement: {
      offering,
      allowanceId: f.allowanceId,
      paused: false,
      exitDeadline: null,
      exitGraceSeconds: 86400,
    },
    ...change,
  };
  await f.store.transact(organization, () =>
    put("resource", uid, {
      resource,
      confirmedRefs: [],
      stagedRefs: [],
      unresolved: [],
      secrets: null,
      staged: null,
    } satisfies RecordState),
  );
  return resource;
}

test("lease is scoped to exact paid active deployment and monthly period", async () => {
  const f = await fixture();
  await seed(f, "dep-1", "worker-1");
  await expect(
    f.checkout.servingLease({ ...owner, organization: "other" }, organization, "dep-1"),
  ).rejects.toMatchObject({ code: "forbidden" });
  await expect(f.checkout.servingLease(owner, organization, "missing")).rejects.toMatchObject({
    code: "not-found",
  });
  const first = await f.checkout.servingLease(owner, organization, "dep-1");
  expect(first).toMatchObject({
    organization,
    workerUid: "worker-1",
    deploymentUid: "dep-1",
    generation: 1,
    allowanceId: f.allowanceId,
    issuedAt: Date.parse("2026-01-31T12:30:34.567Z"),
    expiresAt: Date.parse("2026-01-31T12:31:34.567Z"),
    sequence: 1,
  });
  const [second, third] = await Promise.all([
    f.checkout.servingLease(owner, organization, "dep-1"),
    f.checkout.servingLease(owner, organization, "dep-1"),
  ]);
  expect([second.sequence, third.sequence].sort((a, b) => a - b)).toEqual([2, 3]);
  f.setWrite(false);
  await expect(f.checkout.servingLease(owner, organization, "dep-1")).rejects.toMatchObject({
    code: "forbidden",
  });
  f.setWrite(true);
  f.setPayment(false);
  await expect(f.checkout.servingLease(owner, organization, "dep-1")).rejects.toMatchObject({
    code: "not-found",
  });
  f.setPayment(true);
  f.setBacking(false);
  await expect(f.checkout.servingLease(owner, organization, "dep-1")).rejects.toMatchObject({
    code: "not-found",
  });
  f.setBacking(true);
  f.setTime("2026-02-28T12:29:59.990Z");
  const edge = await f.checkout.servingLease(owner, organization, "dep-1");
  expect(edge.expiresAt).toBe(Date.parse("2026-02-28T12:30:00.000Z"));
});

test("deployment must be confirmed, active, bound and unpaused; no-effect failure keeps old generation", async () => {
  const f = await fixture();
  const base = await seed(f, "dep-1", "worker-1");
  const failed: Operation = {
    id: "op-failed",
    resourceUid: base.uid,
    action: "update",
    generation: 2,
    status: "failed",
    reconciling: false,
    effect: "none",
    createdAt: "2026-01-31T12:30:34.567Z",
    updatedAt: "2026-01-31T12:30:34.567Z",
  };
  const stagedSpec = {
    worker: { resourceUid: "worker-1" },
    versions: [{ workerVersion: { resourceUid: "new-version" }, weight: 10000 }],
  };
  await seed(f, "dep-1", "worker-1", {
    generation: 2,
    phase: "error",
    spec: stagedSpec,
    confirmed: base.confirmed,
    lastOperation: failed.id,
    lastError: {
      code: "version_not_ready",
      message: "failed",
      action: "update",
      effect: "none",
      at: failed.updatedAt,
    },
  });
  await f.store.transact(organization, () => put("operation", failed.id, failed));
  expect((await f.checkout.servingLease(owner, organization, "dep-1")).generation).toBe(1);
  await f.store.transact(organization, () =>
    put("operation", failed.id, { ...failed, effect: "unknown" }),
  );
  await expect(f.checkout.servingLease(owner, organization, "dep-1")).rejects.toMatchObject({
    code: "not-found",
  });
  for (const change of [
    { ...base, phase: "pending" as const },
    { ...base, phase: "deleting" as const },
    { ...base, settlement: { ...base.settlement!, paused: true } },
    { ...base, settlement: { ...base.settlement!, exitDeadline: "2026-02-01T00:00:00.000Z" } },
    { ...base, observed: { ready: false, active: false, selectedVersions: [] } },
    { ...base, settlement: { ...base.settlement!, allowanceId: "another" } },
  ]) {
    await seed(f, "dep-1", "worker-1", change);
    await expect(f.checkout.servingLease(owner, organization, "dep-1")).rejects.toMatchObject({
      code: "not-found",
    });
  }
});

test("cancel queues one stop, delivery pages worker leases and retries dropped acknowledgement", async () => {
  const f = await fixture();
  await seed(f, "dep-1", "worker-1");
  await seed(f, "dep-2", "worker-2");
  const first = await f.checkout.servingLease(owner, organization, "dep-1");
  const second = await f.checkout.servingLease(owner, organization, "dep-2");
  f.setTime("2026-01-31T12:30:35.567Z");
  expect(await f.checkout.hasRuntimeStops(organization)).toBe(false);
  const result = await f.checkout.cancel(owner, organization, {
    operationId: "cancel-runtime-1",
    service: "runtime",
  });
  expect((await f.checkout.current(owner, organization)).active.management).toBe(true);
  await expect(f.checkout.servingLease(owner, organization, "dep-1")).rejects.toMatchObject({
    code: "not-found",
  });
  const event = await f.store.transact(organization, () =>
    get<{ sequence: number; stoppedAt: number }>("billing-serving-stop", f.allowanceId),
  );
  expect(event).toMatchObject({ sequence: 3, stoppedAt: Date.parse(result.stoppedAt) });
  expect(
    await f.checkout.cancel(owner, organization, {
      operationId: "cancel-runtime-1",
      service: "runtime",
    }),
  ).toEqual(result);
  expect(
    (
      await f.store.transact(organization, () =>
        get<{ sequence: number }>("billing-serving-stop", f.allowanceId),
      )
    )?.sequence,
  ).toBe(3);
  const received: ServingStop[] = [];
  await expect(
    f.checkout.deliverRuntimeStops(
      organization,
      async (stop) => {
        received.push(stop);
        throw new Error("response lost after delivery");
      },
      1,
    ),
  ).rejects.toThrow("response lost");
  expect(await f.checkout.hasRuntimeStops(organization)).toBe(true);
  expect(
    await f.checkout.deliverRuntimeStops(
      organization,
      async (stop) => {
        received.push(stop);
      },
      1,
    ),
  ).toBe(1);
  expect(
    await f.checkout.deliverRuntimeStops(
      organization,
      async (stop) => {
        received.push(stop);
      },
      1,
    ),
  ).toBe(1);
  expect(await f.checkout.deliverRuntimeStops(organization, async () => {})).toBe(0);
  expect(await f.checkout.hasRuntimeStops(organization)).toBe(false);
  expect(received).toHaveLength(3);
  // A one-slot page still lets the second Worker stop before replaying
  // the unacknowledged first message with its original sequence and cutoff.
  expect(received.map((stop) => stop.workerUid)).toEqual(["worker-1", "worker-2", "worker-1"]);
  expect(received[2]).toEqual(received[0]);
  expect(
    received.every((stop) => stop.sequence > first.sequence && stop.sequence > second.sequence),
  ).toBe(true);
  await expect(
    f.checkout.deliverRuntimeStops(organization, async () => {}, 257),
  ).rejects.toMatchObject({ code: "invalid-request" });
});

test("a candidate is scoped to the claimed delivery, exact spec, live allowance and pending hold", async () => {
  const f = await fixture();
  const resource = await seed(f, "dep-1", "worker-1", {
    phase: "pending",
    confirmed: null,
    observedAt: null,
  });
  const op: Operation = {
    id: resource.lastOperation,
    resourceUid: resource.uid,
    action: "create",
    generation: 1,
    status: "pending",
    effect: "unknown",
    reconciling: true,
    createdAt: resource.createdAt,
    updatedAt: resource.createdAt,
    settlement: { status: "held", allowanceId: f.allowanceId, holdAmount: "0.000001" },
  };
  const save = (claimed: boolean, change: Partial<Operation> = {}) =>
    f.store.transact(organization, function* () {
      yield* put("operation", op.id, { ...op, ...change });
      yield* put("outbox", op.id, { key: "create", claimed });
    });
  const job = {
    organization,
    resourceUid: resource.uid,
    operationId: op.id,
    action: op.action,
    form,
    generation: 1,
    spec: resource.spec,
  };
  await save(false);
  await expect(f.checkout.prepareServing(owner, job)).rejects.toMatchObject({ code: "not-found" });
  await save(true);
  for (const patch of [
    { spec: {} },
    { action: "delete" as const },
    { generation: 2 },
    { operationId: "other" },
  ]) {
    await expect(f.checkout.prepareServing(owner, { ...job, ...patch })).rejects.toMatchObject({
      code: "not-found",
    });
  }
  await expect(
    f.checkout.prepareServing({ ...owner, organization: "other" }, job),
  ).rejects.toMatchObject({ code: "forbidden" });
  const candidate = await f.checkout.prepareServing(owner, job);
  expect(candidate.operationId).toBe(op.id);
  expect(candidate.lease).toMatchObject({
    organization,
    workerUid: "worker-1",
    deploymentUid: resource.uid,
    generation: 1,
    allowanceId: f.allowanceId,
    sequence: 1,
  });
  await expect(f.checkout.servingLease(owner, organization, job.resourceUid)).rejects.toMatchObject(
    { code: "not-found" },
  );
  for (const change of [
    { reconciling: false },
    { status: "succeeded" as const },
    { settlement: { ...op.settlement!, status: "released" as const } },
    { settlement: { ...op.settlement!, allowanceId: "other" } },
  ]) {
    await save(true, change);
    await expect(f.checkout.prepareServing(owner, job)).rejects.toMatchObject({
      code: "not-found",
    });
  }
  await save(true);
  f.setPayment(false);
  await expect(f.checkout.prepareServing(owner, job)).rejects.toMatchObject({ code: "not-found" });
});

test("a pre-funded worker is a stop recipient before a serving lease exists", async () => {
  const f = await fixture();
  const subscribe = () =>
    f.store.transact(organization, () =>
      watchServingStops(organization, f.allowanceId, "prefunded"),
    );
  await subscribe();
  await subscribe();
  await expect(f.checkout.servingLease(owner, organization, "unpublished")).rejects.toMatchObject({
    code: "not-found",
  });
  f.setTime("2026-01-31T12:30:45.000Z");
  const result = await f.checkout.cancel(owner, organization, {
    operationId: "cancel-before-deploy",
    service: "runtime",
  });
  const messages: ServingStop[] = [];
  expect(
    await f.checkout.deliverRuntimeStops(organization, async (message) => {
      messages.push(message);
    }),
  ).toBe(1);
  expect(messages).toEqual([
    {
      organization,
      workerUid: "prefunded",
      allowanceId: f.allowanceId,
      stoppedAt: Date.parse(result.stoppedAt),
      sequence: 1,
    },
  ]);
  expect(await f.checkout.hasRuntimeStops(organization)).toBe(false);
});

test("an early allowance closure keeps its own cutoff when the later cancellation is delivered", async () => {
  const f = await fixture();
  await seed(f, "dep-1", "worker-1");
  const lease = await f.checkout.servingLease(owner, organization, "dep-1");
  const effective = "2026-01-31T12:30:40.000Z";
  await f.store.transact(organization, () =>
    f.domain.close(true, "earlier_stop_123456", "close", f.allowanceId, effective),
  );
  const later = "2026-01-31T12:30:45.000Z";
  f.setTime(later);
  const result = await f.checkout.cancel(owner, organization, {
    operationId: "cancel-after-close",
    service: "runtime",
  });
  expect(result.stoppedAt).toBe(later);
  const messages: ServingStop[] = [];
  expect(
    await f.checkout.deliverRuntimeStops(organization, async (message) => {
      messages.push(message);
    }),
  ).toBe(1);
  expect(messages).toEqual([
    {
      organization,
      workerUid: "worker-1",
      allowanceId: f.allowanceId,
      stoppedAt: Date.parse(effective),
      sequence: lease.sequence + 1,
    },
  ]);
});
