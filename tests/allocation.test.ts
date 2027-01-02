import { expect, test } from "bun:test";
import { type RuntimeGrantRequest, RuntimeMeterAllocator } from "../src/billing/allocation.ts";
import { BillingLedger, cancelCheckout, type Reservation } from "../src/billing/ledger.ts";
import type { Authorize, Principal } from "../src/core/access.ts";
import { STORAGE_BYTE_SECONDS_METER } from "../src/edge-v2/meters.ts";
import { Host, HostKeys } from "../src/index.ts";
import { type MeterReading, Settlement } from "../src/settlement/domain.ts";
import { type Binding, type MeterWindowMs, retiredMeterForm } from "../src/settlement/interval.ts";
import type { Offering, PaymentMethod, UsageRecord } from "../src/settlement/model.ts";
import { get, put, remove, scan } from "../src/storage/transaction.ts";
import { key, operation, form as recordForm, target } from "./host-contract.ts";
import { memoryStore } from "./memory.ts";

const anchor = "2026-01-31T12:30:00.000Z",
  start = "2026-01-31T12:31:00.000Z",
  end = "2026-01-31T12:32:00.000Z";
const method = "https://example.test/postpaid/1.0.0",
  form = "https://example.test/form/1.0.0",
  meter = "https://example.test/meter/1.0.0";
const ref = { id: "paid", revision: "r1" };
const offering: Offering = {
  ...ref,
  form,
  pricing: "metered",
  asset: "USD",
  taxMode: "inclusive",
  billingPrecision: 6,
  components: [{ id: "cpu", kind: "metered", meter, unitQuantity: "1", unitPrice: "0.000001" }],
  exitGraceSeconds: 86400,
  acceptedMethods: [method],
  termsUrl: "https://example.test/terms",
};
const payment: PaymentMethod = {
  method,
  asset: "USD",
  billingModel: "postpaid",
  minAmount: "0",
  maxAmount: "100",
  supportsStanding: true,
  maxWindowSeconds: 3600,
  supportsTopUp: true,
  refundPolicy: "none",
  autonomous: true,
};
const principal: Principal = { organization: "org", actor: "owner", sessionId: null };
const authorize: Authorize = function* () {
  yield* get("test-grants", "current");
  return { write: true, billing: true };
};
const noApproval: Authorize = function* () {
  yield* get("test-grants", "current");
  return { write: false, billing: false };
};
const request = (
  id = "grant_1",
  overrides: Partial<RuntimeGrantRequest> = {},
): RuntimeGrantRequest => ({
  id,
  resourceUid: "res_1",
  allowanceId: "alw_1",
  offering: ref,
  componentId: "cpu",
  maxQuantity: "1",
  periodStart: start,
  periodEnd: end,
  reservedAt: anchor,
  ...overrides,
});
const reading = (
  id = "measurement_1",
  quantity = "1",
  overrides: Partial<MeterReading> = {},
): MeterReading => ({
  measurementId: id,
  resourceUid: "res_1",
  componentId: "cpu",
  quantity,
  periodStart: start,
  periodEnd: end,
  recordedAt: "2026-01-31T12:32:01.000Z",
  ...overrides,
});

async function fixture(
  allowanceCap = "10",
  budget = 10_000_000,
  auth = authorize,
  selected = offering,
) {
  const store = memoryStore();
  const settlement = new Settlement({
    offerings: [selected],
    active: [ref],
    methods: [payment],
    taxMode: "inclusive",
    reconcileLimitSeconds: 60,
    usageDelayLimitSeconds: 60,
  });
  const ledger = new BillingLedger(store, auth);
  await ledger.consent(principal, "org", "consent_1", {
    currency: "USD",
    taxMode: "inclusive",
    minimumMicros: 1,
    maximumMicros: budget,
    priceVersion: "mock_1",
    paymentMethodId: "postpaid_1",
  });
  await ledger.start(principal, "org", "start_1", "runtime", anchor);
  await store.transact("org", () =>
    settlement.open(
      true,
      "open_key_12345678",
      "digest",
      "alw_1",
      { method, asset: "USD", maxAmount: allowanceCap },
      anchor,
      true,
    ),
  );
  const prepared = await store.transact("org", () =>
    settlement.preflight(
      "org",
      form,
      { offering: ref, allowanceId: "alw_1" },
      null,
      "create",
      false,
      anchor,
    ),
  );
  await store.transact("org", () =>
    settlement.acceptBinding(
      "res_1",
      prepared.settlement,
      anchor,
      prepared.holdAmount,
      "create_1",
      "create",
    ),
  );
  await store.transact("org", () =>
    put("resource", "res_1", {
      resource: { uid: "res_1", createdAt: anchor, confirmed: { generation: 1, spec: {} } },
    }),
  );
  const allocator = new RuntimeMeterAllocator(store, ledger, settlement, "mock_1", () => "app_1");
  const balance = () => store.transact("org", () => settlement.allowance(true, "alw_1"));
  return { store, ledger, settlement, allocator, balance };
}

test("one transaction reserves both caps and trusted reading charges each once", async () => {
  const f = await fixture("0.000003", 3);
  const reserved = await f.allocator.reserve(
    principal,
    "org",
    request("grant_1", { maxQuantity: "2" }),
  );
  expect(reserved.reservedMicros).toBe(2);
  expect((await f.balance()).heldAmount).toBe("0.000002");
  expect((await f.ledger.view(principal, "org", start)).period?.reservedMicros).toBe(2);
  expect(
    (await f.allocator.reserve(principal, "org", request("grant_1", { maxQuantity: "2" })))
      .reservedMicros,
  ).toBe(2);
  expect((await f.balance()).heldAmount).toBe("0.000002");
  await expect(
    f.allocator.reserve(principal, "org", request("grant_2", { maxQuantity: "2" })),
  ).rejects.toMatchObject({ code: "billing-limit" });
  expect((await f.balance()).heldAmount).toBe("0.000002");
  const result = await f.allocator.record(
    "org",
    "grant_1",
    reading("measurement_1", "3"),
    "2026-01-31T12:32:01.000Z",
  );
  expect(result).toMatchObject({
    absorbedAmount: "0.000001",
    reservation: { settledMicros: 2, absorbedMicros: 0 },
  });
  expect(result.usage.amount).toBe("0.000002");
  expect((await f.balance()).chargedAmount).toBe("0.000002");
  expect((await f.balance()).heldAmount).toBe("0");
  expect((await f.balance()).status).toBe("active");
  const again = await f.allocator.record(
    "org",
    "grant_1",
    reading("measurement_1", "3"),
    "2026-01-31T12:33:00.000Z",
  );
  expect(again.usage.id).toBe(result.usage.id);
  expect((await f.balance()).chargedAmount).toBe("0.000002");
  await expect(
    f.allocator.record("org", "grant_1", reading("measurement_1", "4"), "2026-01-31T12:33:00.000Z"),
  ).rejects.toMatchObject({ code: "idempotency-conflict" });
  const invoice = await f.ledger.close(principal, "org", anchor, "2026-03-01T00:00:00.000Z");
  expect(invoice.lines).toEqual([
    {
      operationId: "meter_grant_1",
      service: "runtime",
      meter: "resource",
      appId: "app_1",
      amountMicros: 2,
    },
  ]);
  expect((await f.balance()).billedAmount).toBe("0.000002");
});

test("unknown execution retains funds; proven zero releases only its own hold", async () => {
  const f = await fixture("0.000002", 2);
  await f.allocator.reserve(principal, "org", request());
  expect((await f.balance()).availableAmount).toBe("0.000001");
  await expect(
    f.allocator.record(
      "org",
      "grant_1",
      reading("measurement_1", "0", { resourceUid: "other" }),
      "2026-01-31T12:32:01.000Z",
    ),
  ).rejects.toMatchObject({ code: "invalid-spec" });
  expect((await f.balance()).heldAmount).toBe("0.000001");
  const zero = await f.allocator.record(
    "org",
    "grant_1",
    reading("measurement_1", "0"),
    "2026-01-31T12:32:01.000Z",
  );
  expect(zero.usage.amount).toBe("0");
  expect((await f.balance()).heldAmount).toBe("0");
  expect((await f.balance()).availableAmount).toBe("0.000002");
  expect((await f.ledger.view(principal, "org", start)).period?.reservedMicros).toBe(0);
});

test("competing grants get one last slot and no second allowance hold", async () => {
  const f = await fixture("0.000001", 1);
  const results = await Promise.allSettled([
    f.allocator.reserve(principal, "org", request("left")),
    f.allocator.reserve(principal, "org", request("right")),
  ]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
  expect((await f.balance()).heldAmount).toBe("0.000001");
  expect((await f.ledger.view(principal, "org", start)).period?.reservedMicros).toBe(1);
});

test("Allowance refusal rolls back the monthly reservation and another hold", async () => {
  const f = await fixture("0.000001", 10);
  await expect(
    f.allocator.reserve(principal, "org", request("too_large", { maxQuantity: "2" })),
  ).rejects.toMatchObject({ code: "allowance-exhausted" });
  expect((await f.ledger.view(principal, "org", start)).period?.reservedMicros ?? 0).toBe(0);
  expect((await f.balance()).heldAmount).toBe("0");
  await f.allocator.reserve(principal, "org", request("small"));
  expect((await f.balance()).heldAmount).toBe("0.000001");
});

test("a different ID cannot reserve the same meter interval twice", async () => {
  const f = await fixture();
  await f.allocator.reserve(principal, "org", request("original"));
  await expect(f.allocator.reserve(principal, "org", request("duplicate"))).rejects.toMatchObject({
    code: "idempotency-conflict",
  });
  expect((await f.balance()).heldAmount).toBe("0.000001");
  expect((await f.ledger.view(principal, "org", start)).period?.reservedMicros).toBe(1);
});

test("unapproved, stale or forged grant cannot spend or change attribution", async () => {
  const f = await fixture();
  await expect(
    f.allocator.reserve({ ...principal, organization: "other" }, "org", request()),
  ).rejects.toMatchObject({ code: "forbidden" });
  await expect(
    f.allocator.reserve(
      principal,
      "org",
      request("bad_price", { offering: { id: "paid", revision: "old" } }),
    ),
  ).rejects.toMatchObject({ code: "not-found" });
  const stale = new RuntimeMeterAllocator(
    f.store,
    f.ledger,
    f.settlement,
    "old_price",
    () => "app_1",
  );
  await expect(stale.reserve(principal, "org", request("stale_price"))).rejects.toMatchObject({
    code: "billing-conflict",
  });
  await f.allocator.reserve(principal, "org", request());
  await expect(
    f.allocator.reserve(principal, "org", request("grant_1", { maxQuantity: "2" })),
  ).rejects.toMatchObject({ code: "idempotency-conflict" });
  expect((await f.balance()).heldAmount).toBe("0.000001");
  const deniedLedger = new BillingLedger(f.store, noApproval);
  const denied = new RuntimeMeterAllocator(f.store, deniedLedger, f.settlement, "mock_1", () => {
    throw new Error("resource read before grant check");
  });
  await expect(denied.reserve(principal, "org", request("denied"))).rejects.toMatchObject({
    code: "forbidden",
  });
  expect((await f.balance()).heldAmount).toBe("0.000001");
  const store = memoryStore(),
    ledger = new BillingLedger(store, noApproval);
  await expect(
    ledger.consent(principal, "org", "consent", {
      currency: "USD",
      taxMode: "inclusive",
      minimumMicros: 1,
      maximumMicros: 1,
      priceVersion: "mock_1",
      paymentMethodId: "pm",
    }),
  ).rejects.toMatchObject({ code: "forbidden" });
});

test("monthly boundary must be split; late delivery stays in original period", async () => {
  const f = await fixture();
  const edge = "2026-02-28T12:30:00.000Z";
  const first = request("old", {
    periodStart: "2026-02-28T12:29:30.000Z",
    periodEnd: edge,
    reservedAt: "2026-02-28T12:29:00.000Z",
  });
  const crossing = request("crossing", {
    periodStart: "2026-02-28T12:29:30.000Z",
    periodEnd: "2026-02-28T12:30:30.000Z",
    reservedAt: "2026-02-28T12:29:00.000Z",
  });
  await expect(f.allocator.reserve(principal, "org", crossing)).rejects.toMatchObject({
    code: "invalid-spec",
  });
  await f.allocator.reserve(principal, "org", first);
  const second = request("new", {
    periodStart: edge,
    periodEnd: "2026-02-28T12:30:30.000Z",
    reservedAt: "2026-02-28T12:29:00.000Z",
  });
  await f.allocator.reserve(principal, "org", second);
  const delivered = "2026-03-01T00:00:00.000Z";
  await f.allocator.record(
    "org",
    "old",
    reading("old_measurement", "1", {
      periodStart: first.periodStart,
      periodEnd: first.periodEnd,
      recordedAt: delivered,
    }),
    delivered,
  );
  await f.allocator.record(
    "org",
    "new",
    reading("new_measurement", "1", {
      periodStart: second.periodStart,
      periodEnd: second.periodEnd,
      recordedAt: delivered,
    }),
    delivered,
  );
  expect((await f.ledger.view(principal, "org", first.periodStart)).period?.usageMicros).toBe(1);
  expect((await f.ledger.view(principal, "org", second.periodStart)).period?.usageMicros).toBe(1);
  expect((await f.balance()).chargedAmount).toBe("0.000002");
});

test("switch and cutoff reject unsplit or late new grants while existing hold stays accounted", async () => {
  const f = await fixture();
  const earlier = request("earlier");
  await f.allocator.reserve(principal, "org", earlier);
  await f.store.transact("org", () => f.settlement.cutoff("res_1", "2026-01-31T12:31:30.000Z"));
  await expect(
    f.allocator.reserve(
      principal,
      "org",
      request("cutoff", { periodStart: "2026-01-31T12:31:30.000Z" }),
    ),
  ).rejects.toMatchObject({ code: "invalid-spec" });
  await f.allocator.record(
    "org",
    "earlier",
    reading("earlier_measurement", "1", {
      periodEnd: "2026-01-31T12:31:30.000Z",
      recordedAt: "2026-01-31T12:33:00.000Z",
    }),
    "2026-01-31T12:33:00.000Z",
  );
  expect((await f.balance()).chargedAmount).toBe("0.000001");
  await f.store.transact("org", () =>
    f.settlement.clearCutoff("res_1", "2026-01-31T12:31:40.000Z"),
  );
  const resumed = request("resumed", {
    periodStart: "2026-01-31T12:31:40.000Z",
    reservedAt: "2026-01-31T12:31:40.000Z",
  });
  await f.allocator.reserve(principal, "org", resumed);
  await f.allocator.record(
    "org",
    "resumed",
    reading("resumed_measurement", "1", { periodStart: resumed.periodStart }),
    "2026-01-31T12:32:01.000Z",
  );
  expect((await f.balance()).chargedAmount).toBe("0.000002");
});

test("a switch partitions the old and new Allowance without reassigning a late receipt", async () => {
  const f = await fixture();
  const old = request("before_switch");
  await f.allocator.reserve(principal, "org", old);
  await f.store.transact("org", () =>
    f.settlement.open(
      true,
      "open_key_87654321",
      "digest",
      "alw_2",
      { method, asset: "USD", maxAmount: "1" },
      anchor,
      true,
    ),
  );
  const edge = "2026-01-31T12:31:30.000Z";
  await f.store.transact("org", () =>
    f.settlement.switchBinding("org", "res_1", form, { offering: ref, allowanceId: "alw_2" }, edge),
  );
  await expect(
    f.allocator.reserve(principal, "org", request("stale", { periodStart: edge })),
  ).rejects.toMatchObject({ code: "invalid-spec" });
  await f.allocator.reserve(
    principal,
    "org",
    request("after_switch", { allowanceId: "alw_2", periodStart: edge }),
  );
  const delivered = "2026-01-31T12:33:00.000Z";
  const prior = await f.allocator.record(
    "org",
    "before_switch",
    reading("old_switch_measurement", "1", { periodEnd: edge, recordedAt: delivered }),
    delivered,
  );
  const next = await f.allocator.record(
    "org",
    "after_switch",
    reading("new_switch_measurement", "1", { periodStart: edge, recordedAt: delivered }),
    delivered,
  );
  expect([prior.usage.allowanceId, next.usage.allowanceId]).toEqual(["alw_1", "alw_2"]);
  expect((await f.balance()).chargedAmount).toBe("0.000001");
  expect(
    (await f.store.transact("org", () => f.settlement.allowance(true, "alw_2"))).chargedAmount,
  ).toBe("0.000001");
});

test("a confirmed stop at or before the first instant returns both unused holds exactly once", async () => {
  for (const stoppedAt of [anchor, start]) {
    const f = await fixture();
    await f.allocator.reserve(principal, "org", request());
    const release = (at = stoppedAt) =>
      f.store.transact("org", () => f.allocator.releaseUnstartedTransaction("grant_1", at));
    await expect(release()).rejects.toMatchObject({ code: "allowance-state-conflict" });
    await f.store.transact("org", () =>
      f.settlement.close(true, "close_key_12345678", "digest", "alw_1", stoppedAt),
    );
    await expect(release(stoppedAt === anchor ? start : anchor)).rejects.toMatchObject({
      code: "allowance-state-conflict",
    });
    expect((await f.balance()).heldAmount).toBe("0.000001");
    expect((await release()).status).toBe("released");
    expect((await release()).status).toBe("released");
    expect((await f.balance()).heldAmount).toBe("0");
    expect((await f.balance()).chargedAmount).toBe("0");
    expect((await f.ledger.view(principal, "org", start)).period?.reservedMicros).toBe(0);
    await expect(f.allocator.reserve(principal, "org", request())).rejects.toMatchObject({
      code: "idempotency-conflict",
    });
    await expect(
      f.allocator.record("org", "grant_1", reading(), reading().recordedAt),
    ).rejects.toMatchObject({ code: "idempotency-conflict" });
    expect((await f.balance()).chargedAmount).toBe("0");
  }
});
test("a stop after interval start requires a final reading and never releases unsettled usage", async () => {
  const f = await fixture();
  await f.allocator.reserve(principal, "org", request());
  const at = "2026-01-31T12:31:01.000Z";
  await f.store.transact("org", () =>
    f.settlement.close(true, "close_key_12345678", "digest", "alw_1", at),
  );
  await expect(
    f.store.transact("org", () => f.allocator.releaseUnstartedTransaction("grant_1", at)),
  ).rejects.toMatchObject({ code: "invalid-spec" });
  expect((await f.balance()).heldAmount).toBe("0.000001");
  const result = await f.allocator.record(
    "org",
    "grant_1",
    reading("partial", "1", { periodEnd: at }),
    reading().recordedAt,
  );
  expect(result.usage.quantity).toBe("1");
  expect((await f.balance()).chargedAmount).toBe("0.000001");
});

test("future metering does not defer checkout cancellation or move charges to the funding month", async () => {
  for (const cutoff of ["2026-02-28T12:29:30.000Z", "2026-02-28T12:30:00.000Z"]) {
    const f = await fixture();
    const future = request("next", {
      reservedAt: "2026-02-28T12:29:00.000Z",
      periodStart: "2026-02-28T12:30:00.000Z",
      periodEnd: "2026-02-28T12:31:00.000Z",
    });
    const funded = await f.allocator.reserve(principal, "org", future);
    expect(funded.periodStart).toBe(future.periodStart);
    expect((await f.ledger.view(principal, "org", future.reservedAt)).period?.reservedMicros).toBe(
      0,
    );
    const cancel = (at: string) =>
      f.store.transact("org", function* () {
        yield* cancelCheckout("runtime", at);
        yield* f.settlement.close(true, "cancel_future_123456", "digest", "alw_1", at);
      });
    await expect(cancel("2026-02-28T12:28:59.000Z")).rejects.toMatchObject({
      code: "billing-conflict",
    });
    await cancel(cutoff);
    expect((await f.ledger.view(principal, "org", cutoff)).active.runtime).toBe(false);
    expect((await f.ledger.view(principal, "org", future.periodStart)).period?.reservedMicros).toBe(
      1,
    );
    await f.store.transact("org", () => f.allocator.releaseUnstartedTransaction("next", cutoff));
    expect((await f.ledger.view(principal, "org", future.periodStart)).period?.reservedMicros).toBe(
      0,
    );
    expect((await f.balance()).heldAmount).toBe("0");
  }
});

test("successful Host DELETE retains only metering identity until after the operation expires", async () => {
  const f = await fixture();
  let clock = Date.parse(anchor);
  const host = new Host({
    store: f.store,
    profile: f.settlement,
    clock: () => clock,
    authorize,
    accounting: { ledger: f.ledger, priceVersion: "mock_1", appFor: () => "app_1" },
    forms: [{ ...recordForm, form }],
    capacity: 3,
    keys: await HostKeys.fromBytes(new Uint8Array(32).fill(1), new Uint8Array(32).fill(2)),
  });
  const create = operation(
    await host.mutate(principal, key("create-billed"), {
      action: "create",
      body: {
        form,
        name: "paid-record",
        spec: { value: "not-retained" },
        settlement: { offering: ref, allowanceId: "alw_1" },
      },
    }),
  );
  const uid = create.resourceUid;
  await host.dispatch("org", create.id, target);
  const retired = () => f.store.transact("org", () => retiredMeterForm(uid));
  const binding = () => f.store.transact("org", () => get<Binding>("settlement_binding", uid));
  expect(await retired()).toBeNull();
  await f.allocator.reserve(principal, "org", request("pre-delete", { resourceUid: uid }));
  const cutoff = "2026-01-31T12:31:17.123Z";
  clock = Date.parse(cutoff);
  const first = operation(
    await host.mutate(principal, key("delete-1"), { action: "delete", uid, generation: 1 }),
  );
  expect((await binding())?.retired).toBeUndefined();
  await host.dispatch("org", first.id, {
    ...target,
    execute: async () => ({ status: "failed", effect: "none", fenced: true }),
  });
  expect((await binding())?.retired).toBeUndefined();
  expect(await retired()).toBeNull();
  clock += 1_000;
  const retry = operation(
    await host.mutate(principal, key("delete-2"), { action: "delete", uid, generation: 2 }),
  );
  expect(await retired()).toBeNull();
  await host.dispatch("org", retry.id, target);
  await expect(host.read(principal, uid)).rejects.toMatchObject({ code: "not-found" });
  expect((await binding())?.retired).toEqual({ uid, form, cutoff });
  expect(await retired()).toBe(form);
  const after = reading("retired-charge", "1", { resourceUid: uid, periodEnd: cutoff });
  clock = Date.parse(after.recordedAt);
  await expect(
    f.allocator.record("org", "pre-delete", { ...after, periodEnd: end }, after.recordedAt),
  ).rejects.toMatchObject({ code: "invalid-spec" });
  const result = await f.allocator.record("org", "pre-delete", after, after.recordedAt);
  expect(result.usage.periodEnd).toBe(cutoff);
  expect((await f.balance()).chargedAmount).toBe("0.000001");
  clock += 86_400_001;
  await host.maintain("org");
  await expect(host.operation(principal, retry.id)).rejects.toMatchObject({ code: "not-found" });
  expect(await retired()).toBe(form);
  const replayed = await f.allocator.record(
    "org",
    "pre-delete",
    after,
    new Date(clock).toISOString(),
  );
  expect(replayed.usage.id).toBe(result.usage.id);
  expect((await f.balance()).chargedAmount).toBe("0.000001");
});

test("a late funded reading can settle after successful DELETE only up to its durable cutoff", async () => {
  const f = await fixture();
  await f.allocator.reserve(principal, "org", request());
  const deleted = "2026-01-31T12:31:17.123Z";
  await f.store.transact("org", function* () {
    yield* f.settlement.cutoff("res_1", deleted);
    yield* remove("resource", "res_1");
  });
  const r = reading("last", "1", { periodEnd: deleted });
  await expect(
    f.store.transact("org", () => f.settlement.recordMetered(r, r.recordedAt)),
  ).rejects.toMatchObject({ code: "invalid-spec" });
  await expect(
    f.allocator.record("org", "grant_1", { ...r, periodEnd: end }, r.recordedAt),
  ).rejects.toMatchObject({ code: "invalid-spec" });
  expect((await f.balance()).heldAmount).toBe("0.000001");
  const final = await f.allocator.record("org", "grant_1", r, r.recordedAt);
  expect(final.usage.periodEnd).toBe(deleted);
  expect((await f.allocator.record("org", "grant_1", r, r.recordedAt)).usage.id).toBe(
    final.usage.id,
  );
  expect((await f.balance()).chargedAmount).toBe("0.000001");
  expect((await f.balance()).heldAmount).toBe("0");
});

test("a vanished resource without DELETE evidence cannot settle a funded reading", async () => {
  const f = await fixture();
  await f.allocator.reserve(principal, "org", request());
  await f.store.transact("org", () => remove("resource", "res_1"));
  const r = reading();
  await expect(f.allocator.record("org", "grant_1", r, r.recordedAt)).rejects.toMatchObject({
    code: "invalid-spec",
  });
  expect((await f.balance()).heldAmount).toBe("0.000001");
});

for (const reason of ["delete", "switch"] as const) {
  test(
    "a confirmed " +
      reason +
      " before start releases the original future grant only at its exact cutoff",
    async () => {
      const f = await fixture();
      await f.allocator.reserve(principal, "org", request());
      const at = "2026-01-31T12:30:49.321Z";
      if (reason === "delete") {
        await f.store.transact("org", function* () {
          yield* f.settlement.cutoff("res_1", at);
          yield* remove("resource", "res_1");
        });
      } else {
        await f.store.transact("org", function* () {
          yield* f.settlement.open(
            true,
            "next_key_87654321",
            "digest",
            "alw_2",
            { method, asset: "USD", maxAmount: "1" },
            anchor,
            true,
          );
          yield* f.settlement.switchBinding(
            "org",
            "res_1",
            form,
            { offering: ref, allowanceId: "alw_2" },
            at,
          );
        });
      }
      const release = (at: string) =>
        f.store.transact("org", () => f.allocator.releaseUnstartedTransaction("grant_1", at));
      await expect(release(anchor)).rejects.toMatchObject({ code: "allowance-state-conflict" });
      expect((await f.balance()).heldAmount).toBe("0.000001");
      const result = await release(at);
      expect(result.status).toBe("released");
      expect(await release(at)).toEqual(result);
      expect((await f.balance()).heldAmount).toBe("0");
      expect((await f.balance()).chargedAmount).toBe("0");
      expect((await f.ledger.view(principal, "org", start)).period?.reservedMicros).toBe(0);
    },
  );
}

test("legacy funded windows recover exact prices from the allocation after catalog withdrawal", async () => {
  const f = await fixture();
  await f.allocator.reserve(principal, "org", request("legacy", { maxQuantity: "10" }));
  await f.store.transact("org", function* () {
    const hold = yield* get<Record<string, unknown>>("settlement_meter_hold", "legacy");
    if (!hold) throw new Error("missing old hold");
    delete hold.heldRate;
    yield* put("settlement_meter_hold", "legacy", hold);
  });
  const withdrawn = new Settlement({
    offerings: [],
    active: [],
    methods: [payment],
    taxMode: "inclusive",
    reconcileLimitSeconds: 60,
    usageDelayLimitSeconds: 60,
  });
  const reopened = new RuntimeMeterAllocator(
    f.store,
    f.ledger,
    withdrawn,
    "other-version",
    () => "other",
  );
  const complete = () =>
    reopened.record("org", "legacy", reading("legacy-reading", "3"), "2026-01-31T12:32:01.000Z");
  const original = await f.store.transact("org", () =>
    get<Record<string, unknown>>("billing-meter-allocation", "legacy"),
  );
  if (!original) throw new Error("missing old allocation");
  await f.store.transact("org", () =>
    put("billing-meter-allocation", "legacy", { ...original, unitPrice: "0.25" }),
  );
  await expect(complete()).rejects.toThrow("does not match allocation");
  expect((await f.balance()).heldAmount).toBe("0.00001");
  await f.store.transact("org", () => put("billing-meter-allocation", "legacy", original));
  const result = await complete();
  expect(result.usage).toMatchObject({ meter, amount: "0.000003" });
  expect(result.reservation).toMatchObject({
    appId: "app_1",
    priceVersion: "mock_1",
    settledMicros: 3,
  });
  expect(await complete()).toEqual(result);
  expect(await f.balance()).toMatchObject({ heldAmount: "0", chargedAmount: "0.000003" });
});

test("a lost allocation response replays the same funded window after withdrawal or repricing", async () => {
  const f = await fixture();
  const input = request("restart", { maxQuantity: "3" });
  const original = await f.allocator.reserve(principal, "org", input);
  const changed = {
    ...offering,
    components: [
      { id: "cpu", kind: "metered" as const, meter, unitQuantity: "1", unitPrice: "0.1" },
    ],
  };
  for (const offers of [[], [changed]]) {
    const reopened = new Settlement({
      offerings: offers,
      active: offers.length ? [ref] : [],
      methods: [payment],
      taxMode: "inclusive",
      reconcileLimitSeconds: 60,
      usageDelayLimitSeconds: 60,
    });
    const replay = (owner: string) =>
      new RuntimeMeterAllocator(f.store, f.ledger, reopened, "later", () => owner);
    expect(await replay("app_1").reserve(principal, "org", input)).toEqual(original);
    await expect(replay("other").reserve(principal, "org", input)).rejects.toMatchObject({
      code: "idempotency-conflict",
    });
    await expect(
      replay("app_1").reserve(principal, "org", { ...input, maxQuantity: "4" }),
    ).rejects.toMatchObject({ code: "idempotency-conflict" });
    const denied = new RuntimeMeterAllocator(
      f.store,
      new BillingLedger(f.store, noApproval),
      reopened,
      "later",
      () => "app_1",
    );
    await expect(denied.reserve(principal, "org", input)).rejects.toMatchObject({
      code: "forbidden",
    });
    expect((await f.balance()).heldAmount).toBe("0.000003");
    expect((await f.ledger.view(principal, "org", start)).period?.reservedMicros).toBe(3);
  }
});

test("internal allocation readback preserves the original held rate after restart without writes", async () => {
  const f = await fixture();
  const input = request("readback", { maxQuantity: "3" });
  const reserved = await f.allocator.reserve(principal, "org", input);
  const changed = {
    ...offering,
    components: [
      { id: "cpu", kind: "metered" as const, meter, unitQuantity: "1", unitPrice: "0.1" },
    ],
  };
  const reopened = new RuntimeMeterAllocator(
    f.store,
    f.ledger,
    new Settlement({
      offerings: [changed],
      active: [ref],
      methods: [payment],
      taxMode: "inclusive",
      reconcileLimitSeconds: 60,
      usageDelayLimitSeconds: 60,
    }),
    "later",
    () => {
      throw new Error("readback resolved current app");
    },
  );
  const read = (value: RuntimeGrantRequest, windowMs: MeterWindowMs = 60_000) =>
    f.store.transact("org", function* () {
      const tx = reopened.readAllocationTransaction(value, windowMs);
      let step = tx.next();
      while (!step.done) {
        if (step.value.op !== "get" && step.value.op !== "scan")
          throw new Error(`readback mutated ${step.value.bucket}`);
        step = tx.next(yield step.value);
      }
      return step.value;
    });
  const expected = {
    reservation: reserved,
    appId: "app_1",
    meter,
    unitPrice: "0.000001",
    unitQuantity: "1",
    precision: 6,
    priceVersion: "mock_1",
    periodEnd: end,
  };
  expect(await read(input)).toEqual(expected);
  expect(await read(input)).toEqual(expected);
  await expect(read({ ...input, maxQuantity: "4" })).rejects.toMatchObject({
    code: "idempotency-conflict",
  });
  await expect(read(input, 900_000)).rejects.toMatchObject({ code: "idempotency-conflict" });
  for (const [bucket, key, alter] of [
    ["billing-meter-allocation", input.id, { unitPrice: "0.1" }],
    ["billing-runtime-link", reserved.id, { uid: "other" }],
    ["billing-reservation", reserved.id, { appId: "other" }],
  ] as const) {
    const original = await f.store.transact("org", () => get<Record<string, unknown>>(bucket, key));
    if (!original) throw new Error(`missing ${bucket}`);
    await f.store.transact("org", () => put(bucket, key, { ...original, ...alter }));
    await expect(read(input)).rejects.toThrow();
    await f.store.transact("org", () => put(bucket, key, original));
  }
  expect(await read(input)).toEqual(expected);
});

test("internal allocation readback follows a settled cutoff and rejects missing or released evidence", async () => {
  const f = await fixture();
  const input = request("readback_cutoff");
  await f.allocator.reserve(principal, "org", input);
  const cutoff = "2026-01-31T12:31:23.000Z";
  await f.store.transact("org", () => f.settlement.cutoff("res_1", cutoff));
  await f.allocator.record(
    "org",
    input.id,
    reading("readback_cutoff_measurement", "1", { periodEnd: cutoff }),
    reading().recordedAt,
  );
  const read = () => f.store.transact("org", () => f.allocator.readAllocationTransaction(input));
  expect(await read()).toMatchObject({ reservation: { status: "settled" }, periodEnd: cutoff });
  expect(await read()).toMatchObject({ reservation: { status: "settled" }, periodEnd: cutoff });
  const rangeKey = `${input.resourceUid}:${input.componentId}:${start}:${start}:${input.id}`;
  const originalRange = await f.store.transact("org", () =>
    get<RuntimeGrantRequest>("billing-meter-range", rangeKey),
  );
  await f.store.transact("org", () => remove("billing-meter-range", rangeKey));
  await expect(read()).rejects.toThrow("Incomplete metered allocation");
  await f.store.transact("org", () => put("billing-meter-range", rangeKey, originalRange));
  await f.store.transact("org", () => put("billing-meter-range", rangeKey, input));
  await expect(read()).rejects.toThrow("Incomplete metered allocation");
  await f.store.transact("org", () => put("billing-meter-range", rangeKey, originalRange));
  const hold = await f.store.transact("org", () => get("settlement_meter_hold", input.id));
  await f.store.transact("org", () => remove("settlement_meter_hold", input.id));
  await expect(read()).rejects.toThrow("Incomplete metered allocation");
  await f.store.transact("org", () => put("settlement_meter_hold", input.id, hold));
  expect(await read()).toMatchObject({ periodEnd: cutoff });

  // A restored settlement needs the matching measurement and visible usage row.
  const measurementId = "readback_cutoff_measurement";
  const measurement = await f.store.transact("org", () =>
    get<{ recordId: string }>("settlement_measurement", measurementId),
  );
  if (!measurement) throw new Error("Expected recorded measurement");
  const usageKey = `${input.allowanceId}:${reading().recordedAt}:${measurement.recordId}`;
  const usage = await f.store.transact("org", () => get<UsageRecord>("usage", usageKey));
  if (!usage) throw new Error("Expected recorded usage");
  await f.store.transact("org", () => remove("settlement_measurement", measurementId));
  await expect(read()).rejects.toThrow("Incomplete metered allocation");
  await f.store.transact("org", () => put("settlement_measurement", measurementId, measurement));
  await f.store.transact("org", () => put("usage", usageKey, { ...usage, quantity: "2" }));
  await expect(read()).rejects.toThrow("Incomplete metered allocation");
  await f.store.transact("org", () => put("usage", usageKey, usage));
  expect(await read()).toMatchObject({ periodEnd: cutoff });

  const releasedFixture = await fixture();
  const future = request("readback_released", {
    periodStart: "2026-02-28T12:30:00.000Z",
    periodEnd: "2026-02-28T12:31:00.000Z",
    reservedAt: "2026-02-28T12:29:00.000Z",
  });
  await releasedFixture.allocator.reserve(principal, "org", future);
  const stopAt = "2026-02-28T12:29:30.000Z";
  await releasedFixture.store.transact("org", function* () {
    yield* cancelCheckout("runtime", stopAt);
    yield* releasedFixture.settlement.close(
      true,
      "readback_cancel_123456",
      "digest",
      "alw_1",
      stopAt,
    );
  });
  await releasedFixture.store.transact("org", () =>
    releasedFixture.allocator.releaseUnstartedTransaction(future.id, stopAt),
  );
  await expect(
    releasedFixture.store.transact("org", () =>
      releasedFixture.allocator.readAllocationTransaction(future),
    ),
  ).rejects.toMatchObject({ code: "idempotency-conflict" });
});

test("a replay with a missing original hold does not create a new charge", async () => {
  const f = await fixture();
  const input = request();
  await f.allocator.reserve(principal, "org", input);
  await f.store.transact("org", () => remove("settlement_meter_hold", input.id));
  await expect(f.allocator.reserve(principal, "org", input)).rejects.toThrow(
    "Incomplete metered allocation",
  );
  expect(await f.store.transact("org", () => get("settlement_meter_hold", input.id))).toBeNull();
  expect((await f.balance()).heldAmount).toBe("0.000001");
  expect((await f.ledger.view(principal, "org", start)).period?.reservedMicros).toBe(1);
});

test("a surviving reservation and hold cannot be adopted by a replacement allocation", async () => {
  const f = await fixture();
  const input = request();
  await f.allocator.reserve(principal, "org", input);
  await f.store.transact("org", () => remove("billing-meter-allocation", input.id));
  await expect(f.allocator.reserve(principal, "org", input)).rejects.toThrow(
    "Incomplete metered allocation",
  );
  expect(await f.store.transact("org", () => get("billing-meter-allocation", input.id))).toBeNull();
  expect((await f.balance()).heldAmount).toBe("0.000001");
  expect((await f.ledger.view(principal, "org", start)).period?.reservedMicros).toBe(1);
});

test("a clipped receipt is read-only on replay and cannot recreate a missing range", async () => {
  const f = await fixture();
  const cutoff = "2026-01-31T12:31:23.000Z";
  await f.allocator.reserve(principal, "org", request());
  await f.store.transact("org", () => f.settlement.cutoff("res_1", cutoff));
  const r = reading("clipped-replay", "1", { periodEnd: cutoff });
  const first = await f.allocator.record("org", "grant_1", r, r.recordedAt);
  const replay = await f.store.transact("org", function* () {
    const tx = f.allocator.recordTransaction("grant_1", r, r.recordedAt);
    let step = tx.next();
    while (!step.done) {
      if (step.value.op === "put" || step.value.op === "remove")
        throw Error("replay mutated " + step.value.bucket);
      step = tx.next(yield step.value);
    }
    return step.value;
  });
  expect(replay).toEqual(first);
  await f.store.transact("org", function* () {
    const [range] = yield* scan<RuntimeGrantRequest>("billing-meter-range", "", null, 1);
    if (!range) throw Error("missing cutoff");
    expect(range.value.periodEnd).toBe(cutoff);
    yield* remove("billing-meter-range", range.key);
  });
  await expect(f.allocator.record("org", "grant_1", r, r.recordedAt)).rejects.toThrow(
    "Inconsistent metered cutoff",
  );
  expect((await f.balance()).chargedAmount).toBe("0.000001");
});

const pairedOffering: Offering = {
  ...offering,
  components: [
    { id: "reads", kind: "metered", meter, unitQuantity: "1", unitPrice: "0.000001" },
    {
      id: "writes",
      kind: "metered",
      meter: "https://example.test/write/1.0.0",
      unitQuantity: "1",
      unitPrice: "0.000002",
    },
  ],
};
const pairedGrants = () =>
  [
    request("paired_reads", { componentId: "reads", maxQuantity: "1000" }),
    request("paired_writes", { componentId: "writes", maxQuantity: "1000" }),
  ] as const;
const pairedReadings = (reads: string, writes: string) =>
  [
    reading("paired_read_result", reads, { componentId: "reads" }),
    reading("paired_write_result", writes, { componentId: "writes" }),
  ] as const;

test("paired allocation readback preserves both original holds and rates without writes", async () => {
  const f = await fixture("0.006", 6000, authorize, pairedOffering);
  const [a, b] = pairedGrants();
  const reserved = await f.store.transact("org", () =>
    f.allocator.reservePairedTransaction(principal, "org", "paired_readback", a, b),
  );
  const reopened = new RuntimeMeterAllocator(
    f.store,
    f.ledger,
    new Settlement({
      offerings: [],
      active: [],
      methods: [payment],
      taxMode: "inclusive",
      reconcileLimitSeconds: 60,
      usageDelayLimitSeconds: 60,
    }),
    "later_price",
    () => {
      throw new Error("readback resolved current app");
    },
  );
  const read = (first = a, second = b, windowMs: MeterWindowMs = 60_000) =>
    f.store.transact("org", function* () {
      const tx = reopened.readPairedAllocationTransaction(
        "paired_readback",
        first,
        second,
        windowMs,
      );
      let step = tx.next();
      while (!step.done) {
        if (step.value.op !== "get" && step.value.op !== "scan")
          throw new Error(`readback mutated ${step.value.bucket}`);
        step = tx.next(yield step.value);
      }
      return step.value;
    });
  const expected = {
    reservation: reserved,
    appId: "app_1",
    first: { meter, unitPrice: "0.000001", unitQuantity: "1" },
    second: { meter: "https://example.test/write/1.0.0", unitPrice: "0.000002", unitQuantity: "1" },
    precision: 6,
    priceVersion: "mock_1",
    periodEnd: end,
    heldComponents: ["0.001", "0.002"] as const,
    heldAmount: "0.003",
  };
  expect(await read()).toEqual(expected);
  expect(await read()).toEqual(expected);
  await expect(read({ ...a, maxQuantity: "999" })).rejects.toMatchObject({
    code: "idempotency-conflict",
  });
  await expect(read(a, b, 900_000)).rejects.toMatchObject({ code: "idempotency-conflict" });

  for (const [bucket, key] of [
    ["billing-meter-pair", "paired_readback"],
    ["billing-reservation", reserved.id],
    ["billing-runtime-link", reserved.id],
    ["settlement_meter_hold", a.id],
    ["settlement_meter_hold", b.id],
    ["billing-meter-range", `${a.resourceUid}:${a.componentId}:${start}:${start}:${a.id}`],
    ["billing-meter-range", `${b.resourceUid}:${b.componentId}:${start}:${start}:${b.id}`],
  ] as const) {
    const original = await f.store.transact("org", () => get(bucket, key));
    if (!original) throw Error(`missing ${bucket}`);
    await f.store.transact("org", () => remove(bucket, key));
    await expect(read()).rejects.toThrow();
    await f.store.transact("org", () => put(bucket, key, original));
  }
  for (const [bucket, key, change] of [
    ["billing-meter-pair", "paired_readback", { heldAmount: "0.000001" }],
    ["billing-reservation", reserved.id, { appId: "other" }],
    ["billing-runtime-link", reserved.id, { uid: "other" }],
    ["settlement_meter_hold", a.id, { amount: "0.000001" }],
    ["settlement_meter_hold", b.id, { amount: "0.000001" }],
  ] as const) {
    const original = await f.store.transact("org", () => get<Record<string, unknown>>(bucket, key));
    if (!original) throw Error(`missing ${bucket}`);
    await f.store.transact("org", () => put(bucket, key, { ...original, ...change }));
    await expect(read()).rejects.toThrow();
    await f.store.transact("org", () => put(bucket, key, original));
  }
  for (const grant of [a, b]) {
    const original = await f.store.transact("org", () =>
      get<{ heldRate: { unitPrice: string } }>("settlement_meter_hold", grant.id),
    );
    if (!original) throw Error("missing held rate");
    await f.store.transact("org", () =>
      put("settlement_meter_hold", grant.id, {
        ...original,
        heldRate: { ...original.heldRate, unitPrice: "0.1" },
      }),
    );
    await expect(read()).rejects.toThrow("Incomplete paired allocation");
    await f.store.transact("org", () => put("settlement_meter_hold", grant.id, original));
  }
  expect(await read()).toEqual(expected);
  expect((await f.balance()).heldAmount).toBe("0.003");
});

test("settled paired readback checks both clipped ranges, measurements and usage", async () => {
  const f = await fixture("0.003", 3000, authorize, pairedOffering);
  const [a, b] = pairedGrants();
  await f.store.transact("org", () =>
    f.allocator.reservePairedTransaction(principal, "org", "paired_settled_read", a, b),
  );
  const cutoff = "2026-01-31T12:31:23.000Z";
  await f.store.transact("org", () => f.settlement.cutoff("res_1", cutoff));
  const [baseA, baseB] = pairedReadings("1", "1");
  const ra = { ...baseA, periodEnd: cutoff },
    rb = { ...baseB, periodEnd: cutoff };
  await f.store.transact("org", () =>
    f.allocator.recordPairedTransaction("paired_settled_read", ra, rb, ra.recordedAt),
  );
  const read = () =>
    f.store.transact("org", function* () {
      const tx = f.allocator.readPairedAllocationTransaction("paired_settled_read", a, b);
      let step = tx.next();
      while (!step.done) {
        if (step.value.op !== "get" && step.value.op !== "scan")
          throw Error(`settled readback mutated ${step.value.bucket}`);
        step = tx.next(yield step.value);
      }
      return step.value;
    });
  expect(await read()).toMatchObject({ reservation: { status: "settled" }, periodEnd: cutoff });
  for (const grant of [a, b]) {
    const key = `${grant.resourceUid}:${grant.componentId}:${start}:${start}:${grant.id}`;
    const range = await f.store.transact("org", () =>
      get<RuntimeGrantRequest>("billing-meter-range", key),
    );
    await f.store.transact("org", () => put("billing-meter-range", key, grant));
    await expect(read()).rejects.toThrow("Incomplete paired allocation");
    await f.store.transact("org", () => put("billing-meter-range", key, range));
  }
  for (const r of [ra, rb]) {
    const measurement = await f.store.transact("org", () =>
      get<{ recordId: string }>("settlement_measurement", r.measurementId),
    );
    if (!measurement) throw Error("missing measurement");
    const key = `${a.allowanceId}:${r.recordedAt}:${measurement.recordId}`;
    const usage = await f.store.transact("org", () => get("usage", key));
    await f.store.transact("org", () => remove("settlement_measurement", r.measurementId));
    await expect(read()).rejects.toThrow("Incomplete paired allocation");
    await f.store.transact("org", () =>
      put("settlement_measurement", r.measurementId, measurement),
    );
    await f.store.transact("org", () =>
      put("settlement_measurement", r.measurementId, { ...measurement, recordId: "other" }),
    );
    await expect(read()).rejects.toThrow("Incomplete paired allocation");
    await f.store.transact("org", () =>
      put("settlement_measurement", r.measurementId, measurement),
    );
    await f.store.transact("org", () => remove("usage", key));
    await expect(read()).rejects.toThrow("Incomplete paired allocation");
    await f.store.transact("org", () => put("usage", key, usage));
    const record = usage as UsageRecord;
    await f.store.transact("org", () => put("usage", key, { ...record, quantity: "99" }));
    await expect(read()).rejects.toThrow("Incomplete paired allocation");
    await f.store.transact("org", () => put("usage", key, usage));
  }
  expect(await read()).toMatchObject({ periodEnd: cutoff });
});

test("paired readback accepts a legitimately adjacent reservation", async () => {
  const f = await fixture("0.006", 6000, authorize, pairedOffering);
  const [a, b] = pairedGrants();
  await f.store.transact("org", () =>
    f.allocator.reservePairedTransaction(principal, "org", "adjacent_first", a, b),
  );
  const nextEnd = "2026-01-31T12:33:00.000Z";
  const nextA = {
    ...a,
    id: "adjacent_reads",
    periodStart: end,
    periodEnd: nextEnd,
    reservedAt: end,
  };
  const nextB = {
    ...b,
    id: "adjacent_writes",
    periodStart: end,
    periodEnd: nextEnd,
    reservedAt: end,
  };
  await f.store.transact("org", () =>
    f.allocator.reservePairedTransaction(principal, "org", "adjacent_second", nextA, nextB),
  );
  expect(
    await f.store.transact("org", () =>
      f.allocator.readPairedAllocationTransaction("adjacent_first", a, b),
    ),
  ).toMatchObject({ periodEnd: end });
  expect(
    await f.store.transact("org", () =>
      f.allocator.readPairedAllocationTransaction("adjacent_second", nextA, nextB),
    ),
  ).toMatchObject({ periodEnd: nextEnd });
});

test("paired holds use the full authorized amount for a different final meter mix", async () => {
  const f = await fixture("0.003", 3000, authorize, pairedOffering);
  const [a, b] = pairedGrants();
  const reserved = await f.store.transact("org", () =>
    f.allocator.reservePairedTransaction(principal, "org", "paired_1", a, b),
  );
  expect(reserved.reservedMicros).toBe(3000);
  expect((await f.balance()).heldAmount).toBe("0.003");
  expect((await f.ledger.view(principal, "org", start)).period?.reservedMicros).toBe(3000);
  expect(
    await f.store.transact("org", () =>
      f.allocator.reservePairedTransaction(principal, "org", "paired_1", a, b),
    ),
  ).toEqual(reserved);
  const [ra, rb] = pairedReadings("0", "1100");
  const result = await f.store.transact("org", () =>
    f.allocator.recordPairedTransaction("paired_1", ra, rb, ra.recordedAt),
  );
  expect(result.first.amount).toBe("0");
  expect(result.second.amount).toBe("0.0022");
  expect(result.absorbedAmount).toBe("0");
  expect(result.absorbedSecond).toBe("0");
  expect(result.reservation.settledMicros).toBe(2200);
  expect((await f.balance()).heldAmount).toBe("0");
  expect((await f.balance()).chargedAmount).toBe("0.0022");
  expect(
    await f.store.transact("org", () =>
      f.allocator.recordPairedTransaction("paired_1", ra, rb, ra.recordedAt),
    ),
  ).toEqual(result);
});

test("paired meter loss starts only beyond the combined hold", async () => {
  const f = await fixture("0.003", 3000, authorize, pairedOffering);
  const [a, b] = pairedGrants();
  await f.store.transact("org", () =>
    f.allocator.reservePairedTransaction(principal, "org", "paired_2", a, b),
  );
  const [ra, rb] = pairedReadings("0", "2500");
  const result = await f.store.transact("org", () =>
    f.allocator.recordPairedTransaction("paired_2", ra, rb, ra.recordedAt),
  );
  expect(result.first.amount).toBe("0");
  expect(result.second.amount).toBe("0.003");
  expect(result.absorbedAmount).toBe("0.002");
  expect(result.absorbedSecond).toBe("0.002");
  expect(result.reservation.settledMicros).toBe(3000);
  expect((await f.balance()).chargedAmount).toBe("0.003");
});

test("a missing paired component cannot settle or recreate its monetary hold", async () => {
  const f = await fixture("0.003", 3000, authorize, pairedOffering);
  const [a, b] = pairedGrants();
  await f.store.transact("org", () =>
    f.allocator.reservePairedTransaction(principal, "org", "paired_3", a, b),
  );
  await f.store.transact("org", () => remove("settlement_meter_hold", b.id));
  const [ra, rb] = pairedReadings("100", "100");
  await expect(
    f.store.transact("org", () =>
      f.allocator.recordPairedTransaction("paired_3", ra, rb, ra.recordedAt),
    ),
  ).rejects.toMatchObject({ code: "not-found" });
  expect((await f.balance()).heldAmount).toBe("0.003");
  expect((await f.ledger.view(principal, "org", start)).period?.reservedMicros).toBe(3000);
  await expect(
    f.store.transact("org", () =>
      f.allocator.reservePairedTransaction(principal, "org", "paired_3", a, b),
    ),
  ).rejects.toThrow("Incomplete paired allocation");
});

test("a trusted atomic SQL rejection releases the paired hold without measured usage", async () => {
  const f = await fixture("0.003", 3000, authorize, pairedOffering);
  const [a, b] = pairedGrants();
  await f.store.transact("org", () =>
    f.allocator.reservePairedTransaction(principal, "org", "rejected_pair", a, b),
  );
  const rejectedAt = "2026-01-31T12:31:10.000Z";
  const released = await f.store.transact("org", () =>
    f.allocator.releaseRejectedPairTransaction("rejected_pair", "native_rejection_1", rejectedAt),
  );
  expect(released.status).toBe("released");
  expect((await f.balance()).heldAmount).toBe("0");
  expect((await f.balance()).chargedAmount).toBe("0");
  const period = (await f.ledger.view(principal, "org", start)).period;
  expect(period?.reservedMicros).toBe(0);
  expect(period?.usageMicros).toBe(0);
  for (const grant of [a, b]) {
    const hold = await f.store.transact("org", () =>
      get<{ status: string; rejectionEvidenceId?: string; reading: unknown; record: unknown }>(
        "settlement_meter_hold",
        grant.id,
      ),
    );
    expect(hold).toMatchObject({
      status: "released",
      rejectionEvidenceId: "native_rejection_1",
      reading: null,
      record: null,
    });
  }
  const restarted = new RuntimeMeterAllocator(
    f.store,
    f.ledger,
    f.settlement,
    "mock_1",
    () => "app_1",
  );
  expect(
    await f.store.transact("org", () =>
      restarted.releaseRejectedPairTransaction("rejected_pair", "native_rejection_1", rejectedAt),
    ),
  ).toEqual(released);
  await expect(
    f.store.transact("org", () =>
      f.allocator.releaseRejectedPairTransaction("rejected_pair", "native_rejection_2", rejectedAt),
    ),
  ).rejects.toMatchObject({ code: "idempotency-conflict" });
  await expect(
    f.store.transact("org", () =>
      f.allocator.releaseRejectedPairTransaction(
        "rejected_pair",
        "native_rejection_1",
        "2026-01-31T12:31:11.000Z",
      ),
    ),
  ).rejects.toMatchObject({ code: "idempotency-conflict" });
  const [ra, rb] = pairedReadings("0", "0");
  await expect(
    f.store.transact("org", () =>
      f.allocator.recordPairedTransaction("rejected_pair", ra, rb, ra.recordedAt),
    ),
  ).rejects.toMatchObject({ code: "idempotency-conflict" });
  expect(
    await f.store.transact("org", () => get("settlement_measurement", ra.measurementId)),
  ).toBeNull();
});

test("a rejection evidence ID cannot release another pair or an already measured pair", async () => {
  const f = await fixture("0.003", 3000, authorize, pairedOffering);
  const [a, b] = pairedGrants();
  const rejectedAt = "2026-01-31T12:31:10.000Z";
  await f.store.transact("org", () =>
    f.allocator.reservePairedTransaction(principal, "org", "first_rejection", a, b),
  );
  await f.store.transact("org", () =>
    f.allocator.releaseRejectedPairTransaction("first_rejection", "one_native_result", rejectedAt),
  );
  const nextA = { ...a, id: "next_reads" },
    nextB = { ...b, id: "next_writes" };
  await f.store.transact("org", () =>
    f.allocator.reservePairedTransaction(principal, "org", "second_rejection", nextA, nextB),
  );
  await expect(
    f.store.transact("org", () =>
      f.allocator.releaseRejectedPairTransaction(
        "second_rejection",
        "one_native_result",
        rejectedAt,
      ),
    ),
  ).rejects.toMatchObject({ code: "idempotency-conflict" });
  expect((await f.balance()).heldAmount).toBe("0.003");
  const [ra, rb] = pairedReadings("1", "1");
  await f.store.transact("org", () =>
    f.allocator.recordPairedTransaction("second_rejection", ra, rb, ra.recordedAt),
  );
  await expect(
    f.store.transact("org", () =>
      f.allocator.releaseRejectedPairTransaction(
        "second_rejection",
        "fresh_native_result",
        ra.recordedAt,
      ),
    ),
  ).rejects.toMatchObject({ code: "idempotency-conflict" });
  expect((await f.balance()).chargedAmount).toBe("0.000003");
});

test("a missing paired hold rolls back rejection without releasing the ledger reservation", async () => {
  const f = await fixture("0.003", 3000, authorize, pairedOffering);
  const [a, b] = pairedGrants();
  await f.store.transact("org", () =>
    f.allocator.reservePairedTransaction(principal, "org", "partial_rejection", a, b),
  );
  await f.store.transact("org", () => remove("settlement_meter_hold", b.id));
  await expect(
    f.store.transact("org", () =>
      f.allocator.releaseRejectedPairTransaction(
        "partial_rejection",
        "partial_native_result",
        "2026-01-31T12:31:10.000Z",
      ),
    ),
  ).rejects.toThrow("Incomplete paired rejection allocation");
  expect((await f.balance()).heldAmount).toBe("0.003");
  expect((await f.ledger.view(principal, "org", start)).period?.reservedMicros).toBe(3000);
  expect(
    await f.store.transact("org", () =>
      get("billing-meter-rejected-evidence", "partial_native_result"),
    ),
  ).toBeNull();
});

test("a dispatched pair waiver releases money after its window but retains the covered interval", async () => {
  const f = await fixture("0.003", 3000, authorize, pairedOffering);
  const [a, b] = pairedGrants();
  await f.store.transact("org", () =>
    f.allocator.reservePairedTransaction(principal, "org", "lost_native_pair", a, b),
  );
  const waive = (at: string, evidence = "operator_disposition_1") =>
    f.store.transact("org", () =>
      f.allocator.waiveDispatchedPairTransaction("lost_native_pair", evidence, at),
    );
  await expect(waive("2026-01-31T12:31:59.999Z")).rejects.toMatchObject({
    code: "invalid-spec",
  });
  expect((await f.balance()).heldAmount).toBe("0.003");
  expect((await f.ledger.view(principal, "org", start)).period?.reservedMicros).toBe(3000);
  expect(
    await f.store.transact("org", () =>
      get("billing-meter-rejected-evidence", "operator_disposition_1"),
    ),
  ).toBeNull();

  const released = await waive(end);
  expect(released.status).toBe("released");
  expect(await waive(end)).toEqual(released);
  const restarted = new RuntimeMeterAllocator(
    f.store,
    f.ledger,
    f.settlement,
    "mock_1",
    () => "app_1",
  );
  expect(
    await f.store.transact("org", () =>
      restarted.waiveDispatchedPairTransaction("lost_native_pair", "operator_disposition_1", end),
    ),
  ).toEqual(released);
  expect((await f.balance()).heldAmount).toBe("0");
  expect((await f.balance()).chargedAmount).toBe("0");
  const period = (await f.ledger.view(principal, "org", start)).period;
  expect(period?.reservedMicros).toBe(0);
  expect(period?.usageMicros).toBe(0);
  for (const grant of [a, b]) {
    expect(
      await f.store.transact("org", () =>
        get<{ status: string; waiverEvidenceId: string; reading: unknown; record: unknown }>(
          "settlement_meter_hold",
          grant.id,
        ),
      ),
    ).toMatchObject({
      status: "released",
      waiverEvidenceId: "operator_disposition_1",
      reading: null,
      record: null,
    });
  }
  expect(await f.store.transact("org", () => scan("usage", "alw_1:", null, 256))).toEqual([]);
  expect(
    await f.store.transact("org", () => scan("settlement_measurement", "", null, 256)),
  ).toEqual([]);
  const ranges = await f.store.transact("org", () =>
    scan<RuntimeGrantRequest>("billing-meter-range", "res_1:", null, 256),
  );
  expect(ranges.map((row) => row.value.periodEnd)).toEqual([end, end]);
  const [ra, rb] = pairedReadings("0", "0");
  await expect(
    f.store.transact("org", () =>
      f.allocator.recordPairedTransaction("lost_native_pair", ra, rb, end),
    ),
  ).rejects.toMatchObject({ code: "idempotency-conflict" });
  await expect(
    f.store.transact("org", () =>
      f.allocator.reservePairedTransaction(principal, "org", "lost_native_pair", a, b),
    ),
  ).rejects.toMatchObject({ code: "idempotency-conflict" });
  await expect(
    f.store.transact("org", () =>
      f.allocator.reservePairedTransaction(
        principal,
        "org",
        "overlap_pair",
        { ...a, id: "overlap_reads" },
        { ...b, id: "overlap_writes" },
      ),
    ),
  ).rejects.toMatchObject({ code: "idempotency-conflict" });
  expect((await f.balance()).heldAmount).toBe("0");
});

test("waiver and atomic rejection claim evidence once and cannot relabel a terminal pair", async () => {
  const f = await fixture("0.006", 6000, authorize, pairedOffering);
  const [a, b] = pairedGrants();
  await f.store.transact("org", () =>
    f.allocator.reservePairedTransaction(principal, "org", "waived_pair", a, b),
  );
  const waiver = (pairId: string, evidenceId: string, at = end) =>
    f.store.transact("org", () =>
      f.allocator.waiveDispatchedPairTransaction(pairId, evidenceId, at),
    );
  await waiver("waived_pair", "shared_evidence");
  await expect(waiver("waived_pair", "other_evidence")).rejects.toMatchObject({
    code: "idempotency-conflict",
  });
  await expect(
    waiver("waived_pair", "shared_evidence", "2026-01-31T12:32:01.000Z"),
  ).rejects.toMatchObject({ code: "idempotency-conflict" });
  await expect(
    f.store.transact("org", () =>
      f.allocator.releaseRejectedPairTransaction("waived_pair", "shared_evidence", end),
    ),
  ).rejects.toMatchObject({ code: "idempotency-conflict" });
  const nextA = {
    ...a,
    id: "later_reads",
    periodStart: end,
    periodEnd: "2026-01-31T12:33:00.000Z",
    reservedAt: end,
  };
  const nextB = {
    ...b,
    id: "later_writes",
    periodStart: end,
    periodEnd: nextA.periodEnd,
    reservedAt: end,
  };
  await f.store.transact("org", () =>
    f.allocator.reservePairedTransaction(principal, "org", "later_pair", nextA, nextB),
  );
  await expect(waiver("later_pair", "shared_evidence", nextA.periodEnd)).rejects.toMatchObject({
    code: "idempotency-conflict",
  });
  await expect(
    f.store.transact("org", () =>
      f.allocator.releaseRejectedPairTransaction("later_pair", "shared_evidence", nextA.periodEnd),
    ),
  ).rejects.toMatchObject({ code: "idempotency-conflict" });
  expect((await f.balance()).heldAmount).toBe("0.003");
  await f.store.transact("org", () =>
    f.allocator.releaseRejectedPairTransaction("later_pair", "later_rejection", nextA.periodEnd),
  );
  await expect(waiver("waived_pair", "later_rejection")).rejects.toMatchObject({
    code: "idempotency-conflict",
  });
  expect((await f.balance()).heldAmount).toBe("0");
});

test("waiver refuses missing or modified paired state and leaves both holds intact", async () => {
  const f = await fixture("0.003", 3000, authorize, pairedOffering);
  const [a, b] = pairedGrants();
  await f.store.transact("org", () =>
    f.allocator.reservePairedTransaction(principal, "org", "forged_waiver", a, b),
  );
  const waive = () =>
    f.store.transact("org", () =>
      f.allocator.waiveDispatchedPairTransaction("forged_waiver", "operator_disposition_2", end),
    );
  await expect(
    f.store.transact("org", () =>
      f.allocator.waiveDispatchedPairTransaction("forged_waiver", "bad evidence", end),
    ),
  ).rejects.toMatchObject({ code: "invalid-request" });
  await expect(
    f.store.transact("org", () =>
      f.allocator.waiveDispatchedPairTransaction(
        "forged_waiver",
        "operator_disposition_2",
        "bad time",
      ),
    ),
  ).rejects.toMatchObject({ code: "invalid-request" });
  const hold = await f.store.transact("org", () => get("settlement_meter_hold", b.id));
  await f.store.transact("org", () => remove("settlement_meter_hold", b.id));
  await expect(waive()).rejects.toThrow("Incomplete paired waiver allocation");
  await f.store.transact("org", () => put("settlement_meter_hold", b.id, hold));
  const reservation = await f.store.transact("org", () =>
    get<Reservation>("billing-reservation", "meter_pair_forged_waiver"),
  );
  await f.store.transact("org", () =>
    put("billing-reservation", "meter_pair_forged_waiver", { ...reservation, reservedMicros: 1 }),
  );
  await expect(waive()).rejects.toThrow("Incomplete paired waiver allocation");
  await f.store.transact("org", () =>
    put("billing-reservation", "meter_pair_forged_waiver", reservation),
  );
  const pair = await f.store.transact("org", () =>
    get<{ first: RuntimeGrantRequest; second: RuntimeGrantRequest }>(
      "billing-meter-pair",
      "forged_waiver",
    ),
  );
  if (!pair) throw new Error("Missing paired allocation");
  await f.store.transact("org", () =>
    put("billing-meter-pair", "forged_waiver", {
      ...pair,
      second: { ...pair.second, periodEnd: "2026-01-31T12:33:00.000Z" },
    }),
  );
  await expect(waive()).rejects.toThrow("Incomplete paired waiver allocation");
  await f.store.transact("org", () => put("billing-meter-pair", "forged_waiver", pair));
  expect((await f.balance()).heldAmount).toBe("0.003");
  expect((await f.ledger.view(principal, "org", start)).period?.reservedMicros).toBe(3000);
  expect(
    await f.store.transact("org", () =>
      get("billing-meter-rejected-evidence", "operator_disposition_2"),
    ),
  ).toBeNull();
});

test("a measured pair cannot be waived after settlement", async () => {
  const f = await fixture("0.003", 3000, authorize, pairedOffering);
  const [a, b] = pairedGrants();
  await f.store.transact("org", () =>
    f.allocator.reservePairedTransaction(principal, "org", "measured_pair", a, b),
  );
  const [ra, rb] = pairedReadings("1", "1");
  await f.store.transact("org", () =>
    f.allocator.recordPairedTransaction("measured_pair", ra, rb, ra.recordedAt),
  );
  await expect(
    f.store.transact("org", () =>
      f.allocator.waiveDispatchedPairTransaction("measured_pair", "false_loss_1", ra.recordedAt),
    ),
  ).rejects.toMatchObject({ code: "idempotency-conflict" });
  expect((await f.balance()).chargedAmount).toBe("0.000003");
  expect(
    await f.store.transact("org", () => get("billing-meter-rejected-evidence", "false_loss_1")),
  ).toBeNull();
});

const storageOffering: Offering = {
  ...offering,
  components: [
    {
      id: "storage",
      kind: "metered",
      meter: STORAGE_BYTE_SECONDS_METER,
      unitQuantity: "120",
      unitPrice: "0.000001",
    },
  ],
};
const storageRequest = (id: string, from: string, to: string, maxQuantity = "60") =>
  request(id, {
    componentId: "storage",
    maxQuantity,
    periodStart: from,
    periodEnd: to,
  });
const storageReading = (id: string, from: string, to: string, byteMilliseconds: string) => ({
  measurementId: `reading_${id}`,
  resourceUid: "res_1",
  componentId: "storage",
  byteMilliseconds,
  periodStart: from,
  periodEnd: to,
  recordedAt: to,
});

test("trusted storage rounds cumulative usage and money once across windows, gaps and replay", async () => {
  const f = await fixture("0.00001", 10, authorize, storageOffering);
  const second = "2026-01-31T12:33:00.000Z";
  const third = "2026-01-31T12:34:00.000Z";
  await f.allocator.reserve(principal, "org", storageRequest("storage_1", start, end));
  const first = await f.store.transact("org", () =>
    f.allocator.recordStorageTransaction(
      "storage_1",
      storageReading("storage_1", start, end, "60000"),
      end,
    ),
  );
  expect(first.usage).toMatchObject({ quantity: "60", amount: "0.000001" });
  await f.allocator.reserve(principal, "org", storageRequest("storage_2", second, third));
  const later = await f.store.transact("org", () =>
    f.allocator.recordStorageTransaction(
      "storage_2",
      storageReading("storage_2", second, third, "60000"),
      third,
    ),
  );
  expect(later.usage).toMatchObject({ quantity: "60", amount: "0" });
  expect(later.reservation.settledMicros).toBe(0);
  const replay = await f.store.transact("org", () =>
    f.allocator.recordStorageTransaction(
      "storage_1",
      storageReading("storage_1", start, end, "60000"),
      third,
    ),
  );
  expect(replay.usage.id).toBe(first.usage.id);
  expect((await f.balance()).chargedAmount).toBe("0.000001");
  await expect(
    f.store.transact("org", () =>
      f.allocator.recordStorageTransaction(
        "storage_1",
        storageReading("storage_1", start, end, "61000"),
        third,
      ),
    ),
  ).rejects.toMatchObject({ code: "idempotency-conflict" });
});

test("storage evidence rejects wrong meter, excess integral, overlap, stale time and extra quantity", async () => {
  const f = await fixture("0.00001", 10, authorize, storageOffering);
  await f.allocator.reserve(principal, "org", storageRequest("storage_1", start, end));
  const direct = (id: string, evidence: ReturnType<typeof storageReading>, now = end) =>
    f.store.transact("org", () => f.allocator.recordStorageTransaction(id, evidence, now));
  await expect(
    direct("storage_1", storageReading("storage_1", start, end, "60001")),
  ).rejects.toMatchObject({ code: "invalid-spec" });
  await expect(
    direct("storage_1", storageReading("storage_1", start, end, "-1")),
  ).rejects.toMatchObject({ code: "invalid-request" });
  await expect(
    direct("storage_1", storageReading("storage_1", start, end, "60000"), start),
  ).rejects.toMatchObject({ code: "invalid-request" });
  await expect(
    direct("storage_1", { ...storageReading("storage_1", start, end, "60000"), recordedAt: start }),
  ).rejects.toMatchObject({ code: "invalid-spec" });
  await expect(
    direct("storage_1", {
      ...storageReading("storage_1", start, end, "60000"),
      recordedAt: "2026-01-31T12:32:01.000Z",
    }),
  ).rejects.toMatchObject({ code: "invalid-request" });
  await expect(
    direct("storage_1", {
      ...storageReading("storage_1", start, end, "60000"),
      quantity: "0",
    } as ReturnType<typeof storageReading>),
  ).rejects.toMatchObject({ code: "invalid-request" });
  const first = await direct("storage_1", storageReading("storage_1", start, end, "60000"));
  expect(first.usage.amount).toBe("0.000001");
  const second = "2026-01-31T12:33:00.000Z";
  await f.allocator.reserve(principal, "org", storageRequest("storage_2", end, second));
  await expect(
    direct("storage_2", storageReading("storage_2", start, second, "60000"), second),
  ).rejects.toMatchObject({ code: "invalid-spec" });
  const generic = await fixture("0.00001", 10);
  await generic.allocator.reserve(principal, "org", request());
  await expect(
    generic.store.transact("org", () =>
      generic.allocator.recordStorageTransaction(
        "grant_1",
        storageReading("grant_1", start, end, "1000"),
        end,
      ),
    ),
  ).rejects.toMatchObject({ code: "invalid-spec" });
});

test("tiny storage integrals, zero cutoff and billing renewal retain exact boundaries", async () => {
  const f = await fixture("0.00001", 10, authorize, storageOffering);
  const minute3 = "2026-01-31T12:33:00.000Z";
  const minute4 = "2026-01-31T12:34:00.000Z";
  await f.allocator.reserve(principal, "org", storageRequest("tiny_1", start, end, "1"));
  const tiny = await f.store.transact("org", () =>
    f.allocator.recordStorageTransaction("tiny_1", storageReading("tiny_1", start, end, "1"), end),
  );
  expect(tiny.usage).toMatchObject({ quantity: "1", amount: "0.000001" });
  await f.allocator.reserve(principal, "org", storageRequest("tiny_2", end, minute3, "1"));
  const rest = await f.store.transact("org", () =>
    f.allocator.recordStorageTransaction(
      "tiny_2",
      storageReading("tiny_2", end, minute3, "999"),
      minute3,
    ),
  );
  expect(rest.usage).toMatchObject({ quantity: "0", amount: "0" });
  await f.allocator.reserve(principal, "org", storageRequest("zero_cut", minute3, minute4, "1"));
  await expect(
    f.store.transact("org", () =>
      f.allocator.recordStorageTransaction(
        "zero_cut",
        storageReading("zero_cut", minute3, minute3, "1"),
        minute3,
      ),
    ),
  ).rejects.toMatchObject({ code: "invalid-spec" });
  const cutoff = await f.store.transact("org", () =>
    f.allocator.recordStorageTransaction(
      "zero_cut",
      storageReading("zero_cut", minute3, minute3, "0"),
      minute3,
    ),
  );
  expect(cutoff.usage).toMatchObject({ quantity: "0", amount: "0" });
  const before = "2026-02-28T12:29:00.000Z";
  const boundary = "2026-02-28T12:30:00.000Z";
  const after = "2026-02-28T12:31:00.000Z";
  await f.allocator.reserve(principal, "org", storageRequest("period_1", before, boundary));
  const oldPeriod = await f.store.transact("org", () =>
    f.allocator.recordStorageTransaction(
      "period_1",
      storageReading("period_1", before, boundary, "60000"),
      boundary,
    ),
  );
  await f.allocator.reserve(principal, "org", storageRequest("period_2", boundary, after));
  const nextPeriod = await f.store.transact("org", () =>
    f.allocator.recordStorageTransaction(
      "period_2",
      storageReading("period_2", boundary, after, "60000"),
      after,
    ),
  );
  expect(oldPeriod.usage.amount).toBe("0");
  expect(nextPeriod.usage.amount).toBe("0.000001");
  expect(oldPeriod.reservation.periodStart).not.toBe(nextPeriod.reservation.periodStart);
});

test("storage cutoff after a funded switch keeps the original hold and cumulative rate", async () => {
  const f = await fixture("0.00001", 10, authorize, storageOffering);
  await f.allocator.reserve(principal, "org", storageRequest("storage_old", start, end));
  await f.store.transact("org", () =>
    f.settlement.open(
      true,
      "open_key_87654321",
      "digest",
      "alw_2",
      { method, asset: "USD", maxAmount: "1" },
      anchor,
      true,
    ),
  );
  const cutoff = "2026-01-31T12:31:30.000Z";
  await f.store.transact("org", () =>
    f.settlement.switchBinding(
      "org",
      "res_1",
      form,
      { offering: ref, allowanceId: "alw_2" },
      cutoff,
    ),
  );
  const prior = await f.store.transact("org", () =>
    f.allocator.recordStorageTransaction(
      "storage_old",
      storageReading("storage_old", start, cutoff, "30000"),
      end,
    ),
  );
  await f.allocator.reserve(principal, "org", {
    ...storageRequest("storage_new", cutoff, end, "30"),
    allowanceId: "alw_2",
  });
  const after = await f.store.transact("org", () =>
    f.allocator.recordStorageTransaction(
      "storage_new",
      storageReading("storage_new", cutoff, end, "30000"),
      end,
    ),
  );
  expect(prior.usage).toMatchObject({ allowanceId: "alw_1", quantity: "30", amount: "0.000001" });
  expect(after.usage).toMatchObject({ allowanceId: "alw_2", quantity: "30", amount: "0" });
});

test("storage path does not reinterpret a previously settled ordinary reading", async () => {
  const f = await fixture("0.00001", 10, authorize, storageOffering);
  await f.allocator.reserve(principal, "org", storageRequest("ordinary", start, end));
  const ordinary = await f.allocator.record(
    "org",
    "ordinary",
    reading("ordinary_reading", "60", { componentId: "storage", recordedAt: end }),
    end,
  );
  await expect(
    f.store.transact("org", () =>
      f.allocator.recordStorageTransaction(
        "ordinary",
        storageReading("ordinary", start, end, "60000"),
        end,
      ),
    ),
  ).rejects.toMatchObject({ code: "idempotency-conflict" });
  expect((await f.balance()).chargedAmount).toBe(ordinary.usage.amount);
});

test("lost storage cursor or proof fails closed without spending a new grant", async () => {
  const f = await fixture("0.00001", 10, authorize, storageOffering);
  await f.allocator.reserve(principal, "org", storageRequest("stored_1", start, end));
  await f.store.transact("org", () =>
    f.allocator.recordStorageTransaction(
      "stored_1",
      storageReading("stored_1", start, end, "60000"),
      end,
    ),
  );
  await f.store.transact("org", () => remove("settlement_storage_proof", "stored_1"));
  await expect(
    f.store.transact("org", () =>
      f.allocator.recordStorageTransaction(
        "stored_1",
        storageReading("stored_1", start, end, "60000"),
        end,
      ),
    ),
  ).rejects.toMatchObject({ code: "idempotency-conflict" });
  await f.store.transact("org", function* () {
    const rows = yield* scan("settlement_storage_cursor", "", null, 1);
    if (!rows[0]) throw new Error("Missing cursor");
    yield* remove("settlement_storage_cursor", rows[0].key);
  });
  const next = "2026-01-31T12:33:00.000Z";
  await f.allocator.reserve(principal, "org", storageRequest("stored_2", end, next));
  await expect(
    f.store.transact("org", () =>
      f.allocator.recordStorageTransaction(
        "stored_2",
        storageReading("stored_2", end, next, "60000"),
        next,
      ),
    ),
  ).rejects.toThrow("Incomplete storage cumulative history");
  expect((await f.balance()).chargedAmount).toBe("0.000001");
  expect((await f.balance()).heldAmount).toBe("0.000001");
});

test("a later storage receipt fences a delayed earlier receipt without releasing its hold", async () => {
  const f = await fixture("0.00001", 10, authorize, storageOffering);
  const next = "2026-01-31T12:33:00.000Z";
  await f.allocator.reserve(principal, "org", storageRequest("delayed_1", start, end));
  await f.allocator.reserve(principal, "org", storageRequest("delayed_2", end, next));
  await f.store.transact("org", () =>
    f.allocator.recordStorageTransaction(
      "delayed_2",
      storageReading("delayed_2", end, next, "60000"),
      next,
    ),
  );
  await expect(
    f.store.transact("org", () =>
      f.allocator.recordStorageTransaction(
        "delayed_1",
        storageReading("delayed_1", start, end, "60000"),
        next,
      ),
    ),
  ).rejects.toMatchObject({ code: "invalid-spec" });
  expect((await f.balance()).heldAmount).toBe("0.000001");
});

test("a cumulative quantity may cross 18 digits while every metered reading stays bounded", async () => {
  const wide: Offering = {
    ...storageOffering,
    components: [
      {
        id: "storage",
        kind: "metered",
        meter: STORAGE_BYTE_SECONDS_METER,
        unitQuantity: "900000000000000000",
        unitPrice: "0.000001",
      },
    ],
  };
  const f = await fixture("0.00001", 10, authorize, wide);
  const next = "2026-01-31T12:33:00.000Z";
  for (const [id, from, to] of [
    ["huge_a", start, end],
    ["huge_b", end, next],
  ] as const) {
    await f.allocator.reserve(principal, "org", storageRequest(id, from, to, "600000000000000000"));
    const result = await f.store.transact("org", () =>
      f.allocator.recordStorageTransaction(
        id,
        storageReading(id, from, to, "600000000000000000000"),
        to,
      ),
    );
    expect(result.usage.quantity).toBe("600000000000000000");
  }
  expect((await f.balance()).chargedAmount).toBe("0.000002");
});

const waive = (f: Awaited<ReturnType<typeof fixture>>, reservationId: string, at: string) =>
  f.store.transact("org", () => f.allocator.waiveOverdueTransaction(reservationId, at));
const windowEnd = (f: Awaited<ReturnType<typeof fixture>>, reservationId: string) =>
  f.store.transact("org", function* () {
    const reservation = yield* get<Reservation>("billing-reservation", reservationId);
    if (!reservation) throw new Error("Missing reservation");
    return yield* f.allocator.openWindowEnd(reservation);
  });
const late = "2026-01-31T13:32:00.000Z";

test("a reservation without a measurement is given up, and a late reading costs nothing", async () => {
  const f = await fixture("0.000003", 3);
  await f.allocator.reserve(principal, "org", request("grant_1", { maxQuantity: "3" }));
  await expect(
    f.ledger.close(principal, "org", anchor, "2026-03-01T00:00:00.000Z"),
  ).rejects.toMatchObject({ code: "billing-conflict" });
  expect(await windowEnd(f, "meter_grant_1")).toBe(end);
  await expect(waive(f, "meter_grant_1", "2026-01-31T12:31:59.999Z")).rejects.toMatchObject({
    code: "invalid-spec",
  });
  expect((await f.balance()).heldAmount).toBe("0.000003");

  const released = await waive(f, "meter_grant_1", late);
  expect(released.status).toBe("released");
  expect(await waive(f, "meter_grant_1", "2026-01-31T14:00:00.000Z")).toEqual(released);
  expect(await windowEnd(f, "meter_grant_1")).toBeNull();
  expect(await f.balance()).toMatchObject({
    heldAmount: "0",
    chargedAmount: "0",
    availableAmount: "0.000003",
  });
  expect((await f.ledger.view(principal, "org", start)).period?.reservedMicros).toBe(0);

  const evidence = reading("measurement_1", "2", { recordedAt: late });
  for (let replay = 0; replay < 2; replay++)
    expect(await f.allocator.record("org", "grant_1", evidence, late)).toMatchObject({
      waived: true,
      absorbedAmount: "0",
      usage: { allowanceId: "alw_1", meter, quantity: "2", amount: "0", periodEnd: end },
      reservation: { status: "released" },
    });
  await expect(
    f.allocator.record("org", "grant_1", { ...evidence, resourceUid: "res_2" }, late),
  ).rejects.toMatchObject({ code: "invalid-spec" });
  expect((await f.balance()).chargedAmount).toBe("0");
  expect(await f.store.transact("org", () => scan("usage", "alw_1:", null, 256))).toEqual([]);

  // Its time stays covered: nobody can charge it again.
  await expect(f.allocator.reserve(principal, "org", request("again"))).rejects.toMatchObject({
    code: "idempotency-conflict",
  });
  const invoice = await f.ledger.close(principal, "org", anchor, "2026-03-01T00:00:00.000Z");
  expect(invoice.lines).toEqual([]);
});

test("a pair without its measurements is given up, and late readings cost nothing", async () => {
  const f = await fixture("0.003", 3000, authorize, pairedOffering);
  const [a, b] = pairedGrants();
  await f.store.transact("org", () =>
    f.allocator.reservePairedTransaction(principal, "org", "lost_pair", a, b),
  );
  const id = "meter_pair_lost_pair";
  expect(await windowEnd(f, id)).toBe(end);
  await expect(waive(f, id, "2026-01-31T12:31:59.999Z")).rejects.toMatchObject({
    code: "invalid-spec",
  });
  const released = await waive(f, id, late);
  expect(released.status).toBe("released");
  expect(await waive(f, id, "2026-01-31T14:00:00.000Z")).toEqual(released);
  expect(await windowEnd(f, id)).toBeNull();
  const [ra, rb] = pairedReadings("7", "9").map((r) => ({ ...r, recordedAt: late }));
  const record = (first = ra!) =>
    f.store.transact("org", () =>
      f.allocator.recordPairedTransaction("lost_pair", first, rb!, late),
    );
  for (let replay = 0; replay < 2; replay++)
    expect(await record()).toMatchObject({
      waived: true,
      absorbedAmount: "0",
      first: { meter, quantity: "7", amount: "0" },
      second: { meter: "https://example.test/write/1.0.0", quantity: "9", amount: "0" },
      reservation: { status: "released" },
    });
  await expect(record({ ...ra!, componentId: "writes" })).rejects.toMatchObject({
    code: "invalid-spec",
  });
  expect(await f.balance()).toMatchObject({ heldAmount: "0", chargedAmount: "0" });
  expect(await f.store.transact("org", () => scan("usage", "alw_1:", null, 256))).toEqual([]);
});

test("a stored-bytes window is given up without disturbing the next one", async () => {
  const f = await fixture("0.00001", 10, authorize, storageOffering);
  const second = "2026-01-31T12:33:00.000Z";
  await f.allocator.reserve(principal, "org", storageRequest("storage_1", start, end));
  await waive(f, "meter_storage_1", end);
  const record = (id: string, from: string, to: string, byteMilliseconds: string) =>
    f.store.transact("org", () =>
      f.allocator.recordStorageTransaction(id, storageReading(id, from, to, byteMilliseconds), to),
    );
  expect(await record("storage_1", start, end, "59001")).toMatchObject({
    waived: true,
    absorbedAmount: "0",
    usage: { meter: STORAGE_BYTE_SECONDS_METER, quantity: "60", amount: "0" },
  });
  await f.allocator.reserve(principal, "org", storageRequest("storage_2", end, second));
  const next = await record("storage_2", end, second, "60000");
  expect(next.waived).toBeUndefined();
  expect(next.usage).toMatchObject({ quantity: "60", amount: "0.000001" });
  expect((await f.balance()).chargedAmount).toBe("0.000001");
});

test("only an open reservation of a meter can be given up", async () => {
  const f = await fixture("0.00001", 2_000_000);
  await f.allocator.reserve(principal, "org", request());
  await f.allocator.record("org", "grant_1", reading(), "2026-01-31T12:32:01.000Z");
  expect(await windowEnd(f, "meter_grant_1")).toBeNull();
  await expect(waive(f, "meter_grant_1", late)).rejects.toMatchObject({
    code: "allowance-state-conflict",
  });
  expect((await f.balance()).chargedAmount).toBe("0.000001");
  await f.ledger.start(principal, "org", "start_2", "management", start);
  await f.ledger.reserve(principal, "org", {
    id: "meter_runner",
    service: "management",
    meter: "hosted-runner",
    at: start,
    priceVersion: "mock_1",
    appId: "app_1",
    amountMicros: 1,
  });
  expect(await windowEnd(f, "meter_runner")).toBeNull();
  await expect(waive(f, "meter_runner", late)).rejects.toMatchObject({ code: "not-found" });
  await expect(waive(f, "meter_unknown", late)).rejects.toMatchObject({ code: "not-found" });
});

test("an agreement that used nothing closes before its month does", async () => {
  const f = await fixture("0.000002", 2);
  await f.allocator.reserve(principal, "org", request());
  await f.allocator.record("org", "grant_1", reading("measurement_1", "0"), late);
  const stopped = "2026-01-31T13:00:00.000Z";
  await f.store.transact("org", () =>
    f.settlement.close(true, "close_key_1234567", "digest-close", "alw_1", stopped),
  );
  expect(await f.store.transact("org", () => f.settlement.finishClosing(late))).toBe(1);
  expect((await f.balance()).status).toBe("closed");
  expect(
    (await f.ledger.close(principal, "org", anchor, "2026-03-01T00:00:00.000Z")).totalMicros,
  ).toBe(1);
});
