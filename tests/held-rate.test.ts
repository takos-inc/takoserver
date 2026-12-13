import { describe, expect, test } from "bun:test";
import { Settlement } from "../src/settlement/domain.ts";
import { get, put } from "../src/storage/transaction.ts";
import type { Offering, SettlementConfig } from "../src/settlement/model.ts";
import { memoryStore } from "./memory.ts";

const at = "2026-12-12T00:00:00.000Z";
const start = "2026-12-12T00:00:10.000Z";
const end = "2026-12-12T00:00:20.000Z";
const recorded = "2026-12-12T00:00:21.000Z";
const method = "https://example.test/postpaid/1.0.0";
const form = "https://example.test/form/1.0.0";
const ref = { id: "paid", revision: "r1" };
const original: Offering = {
  ...ref,
  form,
  pricing: "metered",
  asset: "USD",
  taxMode: "exclusive",
  billingPrecision: 6,
  components: [
    { id: "create", kind: "action", action: "create", price: "0.2" },
    { id: "bytes", kind: "metered", meter: "old-meter", unitPrice: "0.000003", unitQuantity: "2" },
  ],
  exitGraceSeconds: 60,
  acceptedMethods: [method],
  termsUrl: "https://example.test/terms",
};
function settlement(offerings: Offering[]) {
  const config: SettlementConfig = {
    offerings,
    active: offerings.map(({ id, revision }) => ({ id, revision })),
    methods: [
      {
        method,
        asset: "USD",
        billingModel: "postpaid",
        minAmount: "0",
        maxAmount: "1",
        supportsStanding: true,
        maxWindowSeconds: 3600,
        supportsTopUp: true,
        refundPolicy: "none",
        autonomous: true,
      },
    ],
    taxMode: "exclusive",
    reconcileLimitSeconds: 60,
    usageDelayLimitSeconds: 60,
  };
  return new Settlement(config);
}
async function opened() {
  const store = memoryStore();
  const first = settlement([original]);
  await store.transact("org", () =>
    first.open(
      true,
      "key_for_open_0001",
      "digest-open",
      "alw_1",
      { method, asset: "USD", maxAmount: "1" },
      at,
      true,
    ),
  );
  const quote = await store.transact("org", () =>
    first.preflight(
      "org",
      form,
      { offering: ref, allowanceId: "alw_1" },
      null,
      "create",
      false,
      at,
    ),
  );
  return { store, first, quote };
}
async function bound() {
  const state = await opened();
  const { store, first, quote } = state;
  const hold = await store.transact("org", () =>
    first.acceptBinding("res_1", quote.settlement, at, quote.holdAmount, "op_1", "create"),
  );
  expect(hold).toEqual({ allowanceId: "alw_1", holdAmount: "0.2", status: "held" });
  await store.transact("org", () =>
    put("resource", "res_1", {
      resource: { createdAt: at, confirmed: { generation: 1, spec: {} } },
    }),
  );
  return state;
}
const reading = {
  measurementId: "measure_1",
  resourceUid: "res_1",
  componentId: "bytes",
  quantity: "3",
  periodStart: start,
  periodEnd: end,
  recordedAt: recorded,
};
function changed(): Offering {
  return {
    ...original,
    components: [
      { id: "different-create", kind: "action", action: "create", price: "0.9" },
      {
        id: "bytes",
        kind: "metered",
        meter: "new-meter",
        unitPrice: "0.000009",
        unitQuantity: "1",
      },
    ],
  };
}

describe("held rate evidence", () => {
  test.each([[[changed()]], [[]]] as Offering[][][])(
    "settles the accepted action after catalogue replacement or removal: %j",
    async (offerings) => {
      const { store } = await bound();
      const reopened = settlement(offerings);
      const result = await store.transact("org", () =>
        reopened.complete("op_1", "res_1", true, recorded),
      );
      expect(result).toEqual({ allowanceId: "alw_1", holdAmount: "0.2", status: "captured" });
      expect(
        await store.transact("org", () => reopened.complete("op_1", "res_1", true, recorded)),
      ).toEqual(result);
      const usage = await store.transact("org", () => reopened.usage(true, "alw_1"));
      expect(usage).toMatchObject([{ kind: "action", componentId: "create", amount: "0.2" }]);
      expect(usage).toHaveLength(1);
    },
  );

  test.each([[[changed()]], [[]]] as Offering[][][])(
    "settles the original meter after catalogue replacement or removal: %j",
    async (offerings) => {
      const { store, first } = await bound();
      await store.transact("org", () => first.complete("op_1", "res_1", true, at));
      const args = ["grant_1", "alw_1", "0.00001", "res_1", "bytes", ref, start, end, at] as const;
      const held = await store.transact("org", () => first.reserveMeteredHold(...args));
      expect(Object.keys(held)).not.toContain("heldRate");
      expect(await store.transact("org", () => first.reserveMeteredHold(...args))).toEqual(held);
      const reopened = settlement(offerings);
      expect(await store.transact("org", () => reopened.reserveMeteredHold(...args))).toEqual(held);
      const usage = await store.transact("org", () =>
        reopened.recordMeteredAgainstHold("grant_1", reading, recorded),
      );
      expect(usage).toMatchObject({
        componentId: "bytes",
        meter: "old-meter",
        amount: "0.000005",
        offering: ref,
      });
      expect(
        await store.transact("org", () =>
          reopened.recordMeteredAgainstHold("grant_1", reading, recorded),
        ),
      ).toEqual(usage);
      expect(
        (await store.transact("org", () => reopened.allowance(true, "alw_1"))).heldAmount,
      ).toBe("0");
    },
  );

  test("releases an unstarted reservation without a catalogue entry", async () => {
    const { store, first } = await bound();
    await store.transact("org", () =>
      first.reserveMeteredHold(
        "grant_1",
        "alw_1",
        "0.00001",
        "res_1",
        "bytes",
        ref,
        start,
        end,
        at,
      ),
    );
    const reopened = settlement([]);
    await store.transact("org", () => reopened.cutoff("res_1", start));
    await store.transact("org", () => reopened.releaseUnstartedMeteredHold("grant_1", start));
    await store.transact("org", () => reopened.releaseUnstartedMeteredHold("grant_1", start));
    expect((await store.transact("org", () => reopened.allowance(true, "alw_1"))).heldAmount).toBe(
      "0.2",
    );
  });

  test("unpriced legacy meter hold stays held for reconciliation", async () => {
    const { store, first } = await bound();
    await store.transact("org", () => first.complete("op_1", "res_1", true, at));
    await store.transact("org", () =>
      first.reserveMeteredHold(
        "grant_1",
        "alw_1",
        "0.00001",
        "res_1",
        "bytes",
        ref,
        start,
        end,
        at,
      ),
    );
    await store.transact("org", function* () {
      const hold = yield* get<Record<string, unknown>>("settlement_meter_hold", "grant_1");
      if (!hold) throw new Error("Missing fixture hold");
      delete hold.heldRate;
      yield* put("settlement_meter_hold", "grant_1", hold);
    });
    await expect(
      store.transact("org", () =>
        settlement([changed()]).recordMeteredAgainstHold("grant_1", reading, recorded),
      ),
    ).rejects.toThrow("Legacy metered hold lacks pinned rate");
    const held = await store.transact("org", () =>
      get<{ status: string }>("settlement_meter_hold", "grant_1"),
    );
    expect(held?.status).toBe("held");
    expect((await store.transact("org", () => first.allowance(true, "alw_1"))).heldAmount).toBe(
      "0.00001",
    );
  });
});
