import { describe, expect, test } from "bun:test";
import { get, put } from "../src/storage/transaction.ts";
import { Settlement } from "../src/settlement/domain.ts";
import { amount, ceilCharge, decimal } from "../src/settlement/money.ts";
import type { Offering, PaymentMethod, SettlementConfig } from "../src/settlement/model.ts";
import { memoryStore } from "./memory.ts";

const now = "2026-12-12T00:00:00.000Z";
const method = "https://example.test/postpaid/1.0.0";
const form = "https://example.test/form/1.0.0";
const meter = "https://example.test/meter/1.0.0";
const paid: Offering = {
  id: "paid",
  revision: "r1",
  form,
  pricing: "metered",
  asset: "USD",
  taxMode: "exclusive",
  billingPrecision: 6,
  components: [
    { id: "create", kind: "action", action: "create", price: "0.20" },
    { id: "update", kind: "action", action: "update", price: "0.20" },
    { id: "bytes", kind: "metered", meter, unitQuantity: "3", unitPrice: "0.000001" },
  ],
  exitGraceSeconds: 86400,
  acceptedMethods: [method],
  termsUrl: "https://example.test/terms",
};
const free: Offering = {
  ...paid,
  id: "free",
  pricing: "free",
  components: [],
  acceptedMethods: [],
};
const included: Offering = { ...paid, id: "included", pricing: "included", components: [] };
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
function setup() {
  const config: SettlementConfig = {
    offerings: [paid, free, included],
    active: [
      { id: "paid", revision: "r1" },
      { id: "free", revision: "r1" },
      { id: "included", revision: "r1" },
    ],
    methods: [payment],
    taxMode: "exclusive",
    reconcileLimitSeconds: 60,
    usageDelayLimitSeconds: 60,
    includedEligible: () => true,
  };
  return { settlement: new Settlement(config), store: memoryStore() };
}
async function opened(maxAmount = "1") {
  const { settlement, store } = setup();
  const allowance = await store.transact("org", () =>
    settlement.open(
      true,
      "key_for_open_0001",
      "digest-open",
      "alw_1",
      { method, asset: "USD", maxAmount },
      now,
      true,
    ),
  );
  return { settlement, store, allowance };
}
async function confirmResource(store: ReturnType<typeof memoryStore>, uid = "res_1") {
  await store.transact("org", () =>
    put("resource", uid, { resource: { createdAt: now, confirmed: { generation: 1, spec: {} } } }),
  );
}

describe("Settlement exact accounting", () => {
  test("decimal arithmetic and interval ceiling use integer values", () => {
    expect(amount("0.00000001")).toBe(1n);
    expect(decimal(amount("0.20000000") + amount("0.10"))).toBe("0.3");
    expect(decimal(ceilCharge("2", "0.000001", "3", 6))).toBe("0.000001");
    expect(() => amount("1e-6")).toThrow();
  });
  test("postpaid opening is backed, replayed globally, and refuses a Core key", async () => {
    const { settlement, store } = setup();
    await expect(
      store.transact("org", () =>
        settlement.open(
          true,
          "key_for_open_0001",
          "digest-open",
          "alw_1",
          { method, asset: "USD", maxAmount: "1" },
          now,
          false,
        ),
      ),
    ).rejects.toMatchObject({ status: 402, code: "payment-failed" });
    expect(await store.transact("org", () => get("allowance", "alw_1"))).toBeNull();
    const first = await store.transact("org", () =>
      settlement.open(
        true,
        "key_for_open_0001",
        "digest-open",
        "alw_1",
        { method, asset: "USD", maxAmount: "1" },
        now,
        true,
      ),
    );
    expect(first.status).toBe("active");
    expect(
      (
        await store.transact("org", () =>
          settlement.open(
            true,
            "key_for_open_0001",
            "digest-open",
            "alw_2",
            { method, asset: "USD", maxAmount: "1" },
            now,
            false,
          ),
        )
      ).id,
    ).toBe("alw_1");
    await expect(
      store.transact("org", () =>
        settlement.open(
          true,
          "key_for_open_0001",
          "other",
          "alw_2",
          { method, asset: "USD", maxAmount: "1" },
          now,
          true,
        ),
      ),
    ).rejects.toMatchObject({ status: 409, code: "idempotency-conflict" });
    await store.transact("org", () =>
      put("replay", "core_key_00000001", { digest: "digest", operationId: "op_1" }),
    );
    await expect(
      store.transact("org", () =>
        settlement.open(
          true,
          "core_key_00000001",
          "digest",
          "alw_3",
          { method, asset: "USD", maxAmount: "1" },
          now,
          true,
        ),
      ),
    ).rejects.toMatchObject({ status: 409, code: "idempotency-conflict" });
  });
  test("free and included bindings, holds, success and failure", async () => {
    const { settlement, store } = await opened();
    const freeResult = await store.transact("org", () =>
      settlement.preflight(
        "org",
        form,
        { offering: { id: "free", revision: "r1" } },
        null,
        "create",
        false,
        now,
      ),
    );
    expect(freeResult.settlement.allowanceId).toBeNull();
    const includedResult = await store.transact("org", () =>
      settlement.preflight(
        "org",
        form,
        { offering: { id: "included", revision: "r1" }, allowanceId: "alw_1" },
        null,
        "create",
        false,
        now,
      ),
    );
    expect(includedResult.holdAmount).toBe("0");
    const bound = await store.transact("org", () =>
      settlement.preflight(
        "org",
        form,
        { offering: { id: "paid", revision: "r1" }, allowanceId: "alw_1" },
        null,
        "create",
        false,
        now,
      ),
    );
    await store.transact("org", () =>
      settlement.acceptBinding("res_1", bound.settlement, now, bound.holdAmount, "op_1", "create"),
    );
    expect(
      (await store.transact("org", () => settlement.allowance(true, "alw_1"))).heldAmount,
    ).toBe("0.2");
    const captured = await store.transact("org", () =>
      settlement.complete("op_1", "res_1", true, "2026-12-12T00:00:01.000Z"),
    );
    expect(captured?.status).toBe("captured");
    expect(
      (await store.transact("org", () => settlement.allowance(true, "alw_1"))).chargedAmount,
    ).toBe("0.2");
    const again = await store.transact("org", () =>
      settlement.preflight(
        "org",
        form,
        { offering: { id: "paid", revision: "r1" }, allowanceId: "alw_1" },
        bound.settlement,
        "update",
        true,
        now,
      ),
    );
    await store.transact("org", () =>
      settlement.acceptBinding("res_1", again.settlement, now, again.holdAmount, "op_2", "update"),
    );
    expect(
      (
        await store.transact("org", () =>
          settlement.complete("op_2", "res_1", false, "2026-12-12T00:00:02.000Z"),
        )
      )?.status,
    ).toBe("released");
    expect(
      (await store.transact("org", () => settlement.allowance(true, "alw_1"))).chargedAmount,
    ).toBe("0.2");
    const usage = await store.transact("org", () => settlement.usage(true, "alw_1"));
    expect(usage).toHaveLength(1);
    expect(usage[0]?.componentId).toBe("create");
  });
  test("metering rounds once, deduplicates, caps, and stops without inventing bill", async () => {
    const { settlement, store } = await opened("0.200001");
    const b = await store.transact("org", () =>
      settlement.preflight(
        "org",
        form,
        { offering: { id: "paid", revision: "r1" }, allowanceId: "alw_1" },
        null,
        "create",
        false,
        now,
      ),
    );
    await store.transact("org", () =>
      settlement.acceptBinding("res_1", b.settlement, now, b.holdAmount, "op_1", "create"),
    );
    await store.transact("org", () => settlement.complete("op_1", "res_1", true, now));
    await confirmResource(store);
    const reading = {
      measurementId: "measurement_1",
      resourceUid: "res_1",
      componentId: "bytes",
      quantity: "6",
      periodStart: now,
      periodEnd: "2026-12-12T00:01:00.000Z",
      recordedAt: "2026-12-12T00:01:01.000Z",
    };
    const usage = await store.transact("org", () =>
      settlement.recordMetered(reading, "2026-12-12T00:01:01.000Z"),
    );
    expect(usage?.amount).toBe("0.000001");
    expect((await store.transact("org", () => settlement.allowance(true, "alw_1"))).status).toBe(
      "exhausted",
    );
    expect(
      await store.transact("org", () =>
        settlement.recordMetered(reading, "2026-12-12T00:01:02.000Z"),
      ),
    ).toBeNull();
    await expect(
      store.transact("org", () =>
        settlement.recordMetered({ ...reading, quantity: "7" }, "2026-12-12T00:01:02.000Z"),
      ),
    ).rejects.toMatchObject({ status: 409, code: "idempotency-conflict" });
    const summary = await store.transact("org", () =>
      settlement.summary(true, "org", "2026-12-12T00:02:00.000Z"),
    );
    expect(summary.currencies[0]?.estimatedSpend).toBe("0.200001");
    expect(summary.currencies[0]?.billedSpend).toBe("0");
    expect(summary.latestReceipts).toEqual([]);
  });
  test("switch boundary is half-open and close stays pending without settlement evidence", async () => {
    const { settlement, store } = await opened();
    const b = await store.transact("org", () =>
      settlement.preflight(
        "org",
        form,
        { offering: { id: "paid", revision: "r1" }, allowanceId: "alw_1" },
        null,
        "create",
        false,
        now,
      ),
    );
    await store.transact("org", () =>
      settlement.acceptBinding("res_1", b.settlement, now, b.holdAmount, "op_1", "create"),
    );
    await store.transact("org", () => settlement.complete("op_1", "res_1", true, now));
    await confirmResource(store);
    const switched = await store.transact("org", () =>
      settlement.switchBinding(
        "org",
        "res_1",
        form,
        { offering: { id: "free", revision: "r1" } },
        "2026-12-12T00:01:00.000Z",
      ),
    );
    expect(switched.allowanceId).toBeNull();
    const reading = {
      measurementId: "measurement_2",
      resourceUid: "res_1",
      componentId: "bytes",
      quantity: "1",
      periodStart: "2026-12-12T00:00:30.000Z",
      periodEnd: "2026-12-12T00:01:30.000Z",
      recordedAt: "2026-12-12T00:01:31.000Z",
    };
    await expect(
      store.transact("org", () => settlement.recordMetered(reading, "2026-12-12T00:01:31.000Z")),
    ).rejects.toMatchObject({ status: 422 });
    const closing = await store.transact("org", () =>
      settlement.close(
        true,
        "key_for_close_0001",
        "digest-close",
        "alw_1",
        "2026-12-12T00:02:00.000Z",
      ),
    );
    expect(closing.status).toBe("closing");
    expect(closing.settlement).toBeNull();
    await expect(
      store.transact("org", () =>
        settlement.confirmClose("alw_1", "2026-12-12T00:03:00.000Z", false, false, "0", "0", null),
      ),
    ).rejects.toMatchObject({ status: 409 });
  });
  test("an ended Allowance closes by itself once its money is settled and the usage delay is over", async () => {
    const { settlement, store } = await opened();
    await confirmResource(store);
    const run = <T>(work: Parameters<typeof store.transact<T>>[1]) => store.transact("org", work);
    const read = () => run(() => settlement.allowance(true, "alw_1"));
    const binding = await run(() =>
      settlement.preflight(
        "org",
        form,
        { offering: { id: "paid", revision: "r1" }, allowanceId: "alw_1" },
        null,
        "create",
        false,
        now,
      ),
    );
    await run(() =>
      settlement.acceptBinding(
        "res_1",
        binding.settlement,
        now,
        binding.holdAmount,
        "op_1",
        "create",
      ),
    );
    expect(await run(() => settlement.nextClose())).toBeNull();
    const close = (key = "key_for_close_0001", at = "2026-12-12T00:00:10.000Z") =>
      run(() => settlement.close(true, key, "digest-close", "alw_1", at));
    expect((await close()).status).toBe("closing");

    // An open hold, then an unbilled charge: both still need more than time.
    const later = "2026-12-12T01:00:00.000Z";
    expect(await run(() => settlement.nextClose())).toBeNull();
    expect(await run(() => settlement.finishClosing(later))).toBe(0);
    await run(() => put("operation", "op_1", { action: "create" }));
    await run(() => settlement.complete("op_1", "res_1", true, "2026-12-12T00:00:20.000Z"));
    expect(await read()).toMatchObject({ heldAmount: "0", chargedAmount: "0.2" });
    expect(await run(() => settlement.nextClose())).toBeNull();
    expect(await run(() => settlement.finishClosing(later))).toBe(0);

    const billed = { ...(await read()), billedAmount: "0.2" };
    await run(() => put("allowance", "alw_1", billed));
    const at = "2026-12-12T00:01:10.000Z";
    expect(await run(() => settlement.nextClose())).toBe(Date.parse(at));
    expect(await run(() => settlement.finishClosing("2026-12-12T00:01:09.999Z"))).toBe(0);
    expect(await run(() => settlement.finishClosing(at))).toBe(1);
    expect(await read()).toMatchObject({
      status: "closed",
      settlement: {
        settledAt: at,
        closeReason: "client_requested",
        finalAmount: "0.2",
        billedAmount: "0.2",
        taxAmount: "0",
        refundedAmount: "0",
      },
    });
    expect(await run(() => settlement.nextClose())).toBeNull();
    expect(await run(() => settlement.finishClosing(later))).toBe(0);
    expect(await run(() => get("settlement_close", "alw_1"))).toBeNull();
    expect((await close()).status).toBe("closed");
    await expect(close("key_for_close_0002", later)).rejects.toMatchObject({ status: 409 });
  });
  test("overdue hold releases and cannot be captured by a late success", async () => {
    const { settlement, store } = await opened();
    const binding = await store.transact("org", () =>
      settlement.preflight(
        "org",
        form,
        { offering: { id: "paid", revision: "r1" }, allowanceId: "alw_1" },
        null,
        "create",
        false,
        now,
      ),
    );
    await store.transact("org", () =>
      settlement.acceptBinding(
        "res_1",
        binding.settlement,
        now,
        binding.holdAmount,
        "op_1",
        "create",
      ),
    );
    expect(
      await store.transact("org", () => settlement.releaseExpiredHolds("2026-12-12T00:01:01.000Z")),
    ).toBe(1);
    expect(
      (
        await store.transact("org", () =>
          settlement.complete("op_1", "res_1", true, "2026-12-12T00:01:02.000Z"),
        )
      )?.status,
    ).toBe("released");
    expect(
      (await store.transact("org", () => settlement.allowance(true, "alw_1"))).chargedAmount,
    ).toBe("0");
    expect(await store.transact("org", () => settlement.usage(true, "alw_1"))).toEqual([]);
  });
  test("finite expiry stops at exact window boundary and protects confirmed resource exit", async () => {
    const { settlement, store } = setup();
    await store.transact("org", () =>
      settlement.open(
        true,
        "key_for_open_0001",
        "digest-open",
        "alw_1",
        { method, asset: "USD", maxAmount: "1", windowSeconds: 60 },
        now,
        true,
      ),
    );
    const binding = await store.transact("org", () =>
      settlement.preflight(
        "org",
        form,
        { offering: { id: "paid", revision: "r1" }, allowanceId: "alw_1" },
        null,
        "create",
        false,
        now,
      ),
    );
    await store.transact("org", () =>
      settlement.acceptBinding(
        "res_1",
        binding.settlement,
        now,
        binding.holdAmount,
        "op_1",
        "create",
      ),
    );
    await store.transact("org", () => put("operation", "op_1", { action: "create" }));
    await store.transact("org", () => settlement.complete("op_1", "res_1", true, now));
    await store.transact("org", () =>
      put("resource", "res_1", { resource: { confirmed: { generation: 1, spec: {} } } }),
    );
    expect(await store.transact("org", () => settlement.expire("2026-12-12T00:01:05.000Z"))).toBe(
      1,
    );
    const a = await store.transact("org", () => settlement.allowance(true, "alw_1"));
    expect(a.status).toBe("closing");
    expect(a.stoppedAt).toBe("2026-12-12T00:01:00.000Z");
    expect((await store.transact("org", () => settlement.readBinding("res_1")))?.exitDeadline).toBe(
      "2026-12-13T00:01:00.000Z",
    );
    await store.transact("org", () =>
      settlement.close(
        true,
        "key_for_close_0001",
        "digest-close",
        "alw_1",
        "2026-12-12T00:01:05.000Z",
      ),
    );
    expect(
      (await store.transact("org", () => get<{ reason: string }>("settlement_close", "alw_1")))
        ?.reason,
    ).toBe("expired");
    await expect(
      store.transact("org", () =>
        settlement.preflight(
          "org",
          form,
          { offering: { id: "paid", revision: "r1" }, allowanceId: "alw_1" },
          binding.settlement,
          "update",
          true,
          "2026-12-12T00:01:05.000Z",
        ),
      ),
    ).rejects.toMatchObject({ status: 409 });
  });
  test("billing read permission replays an accepted open but cannot create another", async () => {
    const { settlement, store } = await opened();
    const replay = await store.transact("org", () =>
      settlement.open(
        true,
        "key_for_open_0001",
        "digest-open",
        "alw_2",
        { method, asset: "USD", maxAmount: "1" },
        now,
        false,
        false,
      ),
    );
    expect(replay.id).toBe("alw_1");
    await expect(
      store.transact("org", () =>
        settlement.open(
          true,
          "key_for_open_0002",
          "digest-open",
          "alw_2",
          { method, asset: "USD", maxAmount: "1" },
          now,
          true,
          false,
        ),
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
  test("recovered DELETE retains its stopped interval across billing switch and late metering", async () => {
    const { settlement, store } = await opened();
    const b = await store.transact("org", () =>
      settlement.preflight(
        "org",
        form,
        { offering: { id: "paid", revision: "r1" }, allowanceId: "alw_1" },
        null,
        "create",
        false,
        now,
      ),
    );
    await store.transact("org", () =>
      settlement.acceptBinding("res_1", b.settlement, now, b.holdAmount, "op_1", "create"),
    );
    await store.transact("org", () => settlement.complete("op_1", "res_1", true, now));
    await confirmResource(store);
    await store.transact("org", () => settlement.cutoff("res_1", "2026-12-12T00:01:00.000Z"));
    await store.transact("org", () => settlement.cutoff("res_1", "2026-12-12T00:01:30.000Z"));
    await store.transact("org", () =>
      settlement.switchBinding(
        "org",
        "res_1",
        form,
        { offering: { id: "free", revision: "r1" } },
        "2026-12-12T00:02:00.000Z",
      ),
    );
    await store.transact("org", () => settlement.clearCutoff("res_1", "2026-12-12T00:03:00.000Z"));
    const reading = {
      measurementId: "measurement_3",
      resourceUid: "res_1",
      componentId: "bytes",
      quantity: "4",
      periodStart: now,
      periodEnd: "2026-12-12T00:04:00.000Z",
      recordedAt: "2026-12-12T00:04:01.000Z",
    };
    const parts = [
      { periodStart: now, periodEnd: "2026-12-12T00:01:00.000Z", quantity: "1" },
      {
        periodStart: "2026-12-12T00:01:00.000Z",
        periodEnd: "2026-12-12T00:02:00.000Z",
        quantity: "1",
      },
      {
        periodStart: "2026-12-12T00:02:00.000Z",
        periodEnd: "2026-12-12T00:03:00.000Z",
        quantity: "1",
      },
      {
        periodStart: "2026-12-12T00:03:00.000Z",
        periodEnd: "2026-12-12T00:04:00.000Z",
        quantity: "1",
      },
    ];
    const result = await store.transact("org", () =>
      settlement.recordMeteredParts(reading, parts, "2026-12-12T00:04:01.000Z"),
    );
    expect(result).toHaveLength(1);
    expect(result[0]?.amount).toBe("0.000001");
    expect(
      await store.transact("org", () =>
        settlement.recordMeteredParts(reading, parts, "2026-12-12T00:04:02.000Z"),
      ),
    ).toEqual(result);
    await expect(
      store.transact("org", () => settlement.recordMetered(reading, "2026-12-12T00:04:02.000Z")),
    ).rejects.toMatchObject({ status: 409, code: "idempotency-conflict" });
    await expect(
      store.transact("org", () =>
        settlement.recordMetered(
          {
            ...reading,
            measurementId: "measurement_gap",
            periodStart: "2026-12-12T00:01:30.000Z",
            periodEnd: "2026-12-12T00:01:40.000Z",
            recordedAt: "2026-12-12T00:04:01.000Z",
          },
          "2026-12-12T00:04:01.000Z",
        ),
      ),
    ).rejects.toMatchObject({ status: 422 });
  });
  test("metering needs confirmation and a trustworthy time range", async () => {
    const { settlement, store } = await opened();
    const b = await store.transact("org", () =>
      settlement.preflight(
        "org",
        form,
        { offering: { id: "paid", revision: "r1" }, allowanceId: "alw_1" },
        null,
        "create",
        false,
        now,
      ),
    );
    await store.transact("org", () =>
      settlement.acceptBinding("res_1", b.settlement, now, b.holdAmount, "op_1", "create"),
    );
    const reading = {
      measurementId: "measurement_4",
      resourceUid: "res_1",
      componentId: "bytes",
      quantity: "1",
      periodStart: now,
      periodEnd: "2026-12-12T00:01:00.000Z",
      recordedAt: "2026-12-12T00:01:01.000Z",
    };
    await expect(
      store.transact("org", () => settlement.recordMetered(reading, "2026-12-12T00:01:01.000Z")),
    ).rejects.toMatchObject({ status: 422 });
    await confirmResource(store);
    await expect(
      store.transact("org", () =>
        settlement.recordMetered(
          { ...reading, periodStart: "2026-12-11T23:59:59.000Z" },
          "2026-12-12T00:01:01.000Z",
        ),
      ),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      store.transact("org", () =>
        settlement.recordMetered(
          { ...reading, recordedAt: "2026-12-12T00:00:59.000Z" },
          "2026-12-12T00:01:01.000Z",
        ),
      ),
    ).rejects.toMatchObject({ status: 400 });
  });
  test("a stopped old Allowance does not suppress a switched running Allowance", async () => {
    const { settlement, store } = await opened();
    await store.transact("org", () =>
      settlement.open(
        true,
        "key_for_open_0002",
        "digest-open-b",
        "alw_2",
        { method, asset: "USD", maxAmount: "1" },
        now,
        true,
      ),
    );
    const b = await store.transact("org", () =>
      settlement.preflight(
        "org",
        form,
        { offering: { id: "paid", revision: "r1" }, allowanceId: "alw_1" },
        null,
        "create",
        false,
        now,
      ),
    );
    await store.transact("org", () =>
      settlement.acceptBinding("res_1", b.settlement, now, b.holdAmount, "op_1", "create"),
    );
    await store.transact("org", () => settlement.complete("op_1", "res_1", true, now));
    await confirmResource(store);
    await store.transact("org", () =>
      settlement.close(
        true,
        "key_for_close_0001",
        "digest-close",
        "alw_1",
        "2026-12-12T00:01:00.000Z",
      ),
    );
    await store.transact("org", () =>
      settlement.switchBinding(
        "org",
        "res_1",
        form,
        { offering: { id: "paid", revision: "r1" }, allowanceId: "alw_2" },
        "2026-12-12T00:02:00.000Z",
      ),
    );
    const reading = {
      measurementId: "measurement_5",
      resourceUid: "res_1",
      componentId: "bytes",
      quantity: "3",
      periodStart: now,
      periodEnd: "2026-12-12T00:03:00.000Z",
      recordedAt: "2026-12-12T00:03:01.000Z",
    };
    const parts = [
      { periodStart: now, periodEnd: "2026-12-12T00:01:00.000Z", quantity: "1" },
      {
        periodStart: "2026-12-12T00:01:00.000Z",
        periodEnd: "2026-12-12T00:02:00.000Z",
        quantity: "1",
      },
      {
        periodStart: "2026-12-12T00:02:00.000Z",
        periodEnd: "2026-12-12T00:03:00.000Z",
        quantity: "1",
      },
    ];
    const usage = await store.transact("org", () =>
      settlement.recordMeteredParts(reading, parts, "2026-12-12T00:03:01.000Z"),
    );
    expect(usage.map((u) => u.allowanceId)).toEqual(["alw_1", "alw_2"]);
    expect(usage.map((u) => u.amount)).toEqual(["0.000001", "0.000001"]);
    const point = await store.transact("org", () =>
      settlement.recordMetered(
        {
          ...reading,
          measurementId: "measurement_point",
          quantity: "1",
          periodStart: "2026-12-12T00:02:00.000Z",
          periodEnd: "2026-12-12T00:02:00.000Z",
        },
        "2026-12-12T00:03:01.000Z",
      ),
    );
    expect(point?.allowanceId).toBe("alw_2");
  });
  test("late pre-stop usage cannot spend newly topped-up headroom", async () => {
    const { settlement, store } = await opened("0.200001");
    const b = await store.transact("org", () =>
      settlement.preflight(
        "org",
        form,
        { offering: { id: "paid", revision: "r1" }, allowanceId: "alw_1" },
        null,
        "create",
        false,
        now,
      ),
    );
    await store.transact("org", () =>
      settlement.acceptBinding("res_1", b.settlement, now, b.holdAmount, "op_1", "create"),
    );
    await store.transact("org", () => settlement.complete("op_1", "res_1", true, now));
    await confirmResource(store);
    const first = {
      measurementId: "measurement_first",
      resourceUid: "res_1",
      componentId: "bytes",
      quantity: "6",
      periodStart: "2026-12-12T00:00:50.000Z",
      periodEnd: "2026-12-12T00:01:00.000Z",
      recordedAt: "2026-12-12T00:01:01.000Z",
    };
    await store.transact("org", () => settlement.recordMetered(first, "2026-12-12T00:01:01.000Z"));
    await store.transact("org", () =>
      settlement.fund(
        true,
        "key_for_fund_0001",
        "digest-fund",
        "alw_1",
        { addAmount: "1" },
        "2026-12-12T00:02:00.000Z",
        true,
      ),
    );
    const late = {
      ...first,
      measurementId: "measurement_late",
      quantity: "3",
      periodStart: now,
      periodEnd: "2026-12-12T00:00:50.000Z",
      recordedAt: "2026-12-12T00:02:01.000Z",
    };
    const result = await store.transact("org", () =>
      settlement.recordMetered(late, "2026-12-12T00:02:01.000Z"),
    );
    expect(result?.amount).toBe("0");
    expect(
      (await store.transact("org", () => settlement.allowance(true, "alw_1"))).chargedAmount,
    ).toBe("0.200001");
    const resumed = {
      ...first,
      measurementId: "measurement_resumed",
      quantity: "3",
      periodStart: "2026-12-12T00:02:00.000Z",
      periodEnd: "2026-12-12T00:02:30.000Z",
      recordedAt: "2026-12-12T00:02:31.000Z",
    };
    expect(
      (
        await store.transact("org", () =>
          settlement.recordMetered(resumed, "2026-12-12T00:02:31.000Z"),
        )
      )?.amount,
    ).toBe("0.000001");
  });
  test("resolved blocking and outage extension preserve full exit grace", async () => {
    const { settlement, store } = setup();
    await store.transact("org", () =>
      settlement.open(
        true,
        "key_for_open_0001",
        "digest-open",
        "alw_1",
        { method, asset: "USD", maxAmount: "1", windowSeconds: 60 },
        now,
        true,
      ),
    );
    const b = await store.transact("org", () =>
      settlement.preflight(
        "org",
        form,
        { offering: { id: "paid", revision: "r1" }, allowanceId: "alw_1" },
        null,
        "create",
        false,
        now,
      ),
    );
    await store.transact("org", () =>
      settlement.acceptBinding("res_1", b.settlement, now, b.holdAmount, "op_1", "create"),
    );
    await confirmResource(store);
    await store.transact("org", () => settlement.expire("2026-12-12T00:01:00.000Z"));
    const extended = await store.transact("org", () =>
      settlement.releaseBlock("res_1", "2026-12-12T01:00:00.000Z"),
    );
    expect(extended?.exitDeadline).toBe("2026-12-13T01:00:00.000Z");
    const outage = await store.transact("org", () =>
      settlement.extendExit("res_1", "2026-12-14T00:00:00.000Z"),
    );
    expect(outage?.exitDeadline).toBe("2026-12-14T00:00:00.000Z");
    expect(
      (
        await store.transact("org", () =>
          settlement.extendExit("res_1", "2026-12-13T00:00:00.000Z"),
        )
      )?.exitDeadline,
    ).toBe("2026-12-14T00:00:00.000Z");
  });
  test("summary reads only recorded receipts in inverted issuance order", async () => {
    const { settlement, store } = await opened();
    const older = {
      id: "invoice_old",
      kind: "invoice",
      issuedAt: "2026-12-11T00:00:00.000Z",
      asset: "USD",
      subtotal: "1",
      taxAmount: "0",
      total: "1",
      url: null,
    };
    const newer = { ...older, id: "invoice_new", issuedAt: "2026-12-12T00:00:00.000Z" };
    await store.transact("org", () => put("settlement_receipt", "0002:invoice_old", older));
    await store.transact("org", () => put("settlement_receipt", "0001:invoice_new", newer));
    const summary = await store.transact("org", () => settlement.summary(true, "org", now));
    expect(summary.latestReceipts.map((r) => r.id)).toEqual(["invoice_new", "invoice_old"]);
  });
});
