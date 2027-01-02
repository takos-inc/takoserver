import { RuntimeMeterAllocator } from "../src/billing/allocation.ts";
import { type CheckoutOptions, SubscriptionCheckout } from "../src/billing/checkout.ts";
import type { CollectionRail, CollectionReceipt } from "../src/billing/collection.ts";
import { BillingLedger, type Service } from "../src/billing/ledger.ts";
import { BINDING, type Grant } from "../src/billing/runtime-renewal.ts";
import type { Authorize } from "../src/core/access.ts";
import { Settlement } from "../src/settlement/domain.ts";
import type { Allowance, Offering } from "../src/settlement/model.ts";
import { get, put } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";
import { agreement } from "./threshold-contract.ts";

export const org = "raise-org";
export const who = { organization: org, actor: "owner", sessionId: null };
export const firstMonth = "2026-01-14T00:00:00.000Z";
export const secondMonth = "2026-02-14T00:00:00.000Z";
export const thirdMonth = "2026-03-14T00:00:00.000Z";
const method = "https://example.test/postpaid/1.0.0";
const ref = { id: "runtime", revision: "r1" };

// One unit costs 10^-8 USD, so every amount is checked to its last decimal.
export function rig() {
  const offering: Offering = {
    ...ref,
    form: "https://example.test/form/1.0.0",
    pricing: "metered",
    asset: "USD",
    taxMode: "inclusive",
    billingPrecision: 8,
    components: [
      {
        id: "atoms",
        kind: "metered",
        meter: "https://example.test/meter/atoms",
        unitQuantity: "1",
        unitPrice: "0.00000001",
      },
    ],
    exitGraceSeconds: 60,
    acceptedMethods: [method],
    termsUrl: "https://example.test/terms",
  };
  const store = memoryStore();
  const auth: Authorize = function* (principal) {
    yield* get("test", "auth");
    const { actor } = principal;
    return { write: !["reader", "viewer"].includes(actor), billing: actor !== "reader" };
  };
  const ledger = new BillingLedger(store, auth);
  const settlement = new Settlement({
    currency: "USD",
    collectionMode: "threshold-v1",
    offerings: [offering],
    active: [ref],
    methods: [
      {
        method,
        asset: "USD",
        billingModel: "postpaid",
        minAmount: "1",
        maxAmount: "1000",
        supportsStanding: true,
        maxWindowSeconds: null,
        supportsTopUp: true,
        refundPolicy: "none",
        autonomous: true,
      },
    ],
    taxMode: "inclusive",
    reconcileLimitSeconds: 60,
    usageDelayLimitSeconds: 60,
  });
  const clock = { at: firstMonth };
  const ready = { backing: true, replenishment: true, rail: true };
  /** What the card processor answers, and the cards that it no longer has. */
  const processor = { outcome: "paid" as CollectionReceipt["outcome"], removed: new Set<string>() };
  const payments: string[] = [];
  const cards: string[] = [];
  const checkout = new SubscriptionCheckout(store, auth, {
    now: () => clock.at,
    management: () => ({
      priceVersion: "usd-v1",
      runnerUnit: "runner-minute",
      runnerUnitMicros: 10_000,
      stateUnit: "state-86400000000000-byte-ms",
      stateUnitMicros: 1,
    }),
    terms: () => ({
      currency: "USD",
      collectionMode: "threshold-v1",
      taxMode: "inclusive",
      minimumMicros: 0,
      monthlyBaseMicros: 2_000_000,
      thresholdMicros: 10_000_000,
      priceVersion: "usd-v1",
      billingPeriod: "utc-monthly-anniversary",
    }),
    collection: { maximumUncollectedMicros: 2_000_000_000 },
    paymentMethodUsable: function* (_principal, _organization, card) {
      yield* get("test", "method");
      return ["card_1", "card_2"].includes(card) && !processor.removed.has(card);
    },
    runtime: {
      domain: settlement,
      method,
      hostOrigin: "https://host.example.test",
      backingConfirmed: function* () {
        yield* get("test", "backing");
        return ready.backing;
      },
      replenishmentConfirmed: function* () {
        yield* get("test", "replenishment");
        return ready.replenishment;
      },
    },
  } satisfies CheckoutOptions);
  const receipts = new Map<string, CollectionReceipt>();
  const rail: CollectionRail = {
    async lookup(key) {
      return receipts.get(key) ?? null;
    },
    async collect(request) {
      if (!ready.rail) throw new Error("Unknown outcome");
      payments.push(request.amount);
      cards.push(request.paymentMethodId);
      const receipt = { ...request, eventId: crypto.randomUUID(), outcome: processor.outcome };
      receipts.set(request.externalKey, receipt);
      return receipt;
    },
  };
  const allocator = new RuntimeMeterAllocator(store, ledger, settlement, "usd-v1", () => "app_1");
  const read = <T>(bucket: string, key: string) => store.transact(org, () => get<T>(bucket, key));
  const later = (milliseconds: number) => {
    clock.at = new Date(Date.parse(clock.at) + milliseconds).toISOString();
    return clock.at;
  };
  const grant = async () => {
    const row = await read<Grant>(BINDING, "current");
    if (!row) throw new Error("Missing runtime grant");
    return row;
  };
  const allowance = async () => {
    const row = await read<Allowance>("allowance", (await grant()).allowanceId);
    if (!row) throw new Error("Missing allowance");
    return row;
  };
  async function buy(services: Service[], maximumMicros: number, card = "card_1") {
    const order = await checkout.quote(who, org, {
      services,
      maximumMicros,
      paymentMethodId: card,
    });
    await checkout.approve(who, org, agreement(order));
    await checkout.advanceCollection(org, rail);
    return order;
  }
  let resources = 0;
  async function resource() {
    const uid = `res_${++resources}`;
    const { allowanceId } = await grant();
    await store.transact(org, function* () {
      const admitted = yield* settlement.preflight(
        org,
        offering.form,
        { offering: ref, allowanceId },
        null,
        "create",
        false,
        clock.at,
      );
      yield* settlement.acceptBinding(
        uid,
        admitted.settlement,
        clock.at,
        admitted.holdAmount,
        `create_${uid}`,
        "create",
      );
      yield* put("resource", uid, {
        resource: { uid, createdAt: clock.at, confirmed: { generation: 1, spec: {} } },
      });
    });
    return uid;
  }
  let uses = 0;
  /** Hold one 10 second interval that starts now. The answer settles it later. */
  async function hold(resourceUid: string, quantity: string, settled = quantity) {
    const id = `use_${++uses}`;
    const periodStart = clock.at;
    const periodEnd = new Date(Date.parse(periodStart) + 10_000).toISOString();
    await allocator.reserve(who, org, {
      id,
      resourceUid,
      allowanceId: (await grant()).allowanceId,
      offering: ref,
      componentId: "atoms",
      maxQuantity: quantity,
      periodStart,
      periodEnd,
      reservedAt: periodStart,
    });
    return async () => {
      if (clock.at < periodEnd) clock.at = periodEnd;
      const recordedAt = clock.at;
      await allocator.record(
        org,
        id,
        {
          measurementId: `reading_${id}`,
          resourceUid,
          componentId: "atoms",
          quantity: settled,
          periodStart,
          periodEnd,
          recordedAt,
        },
        recordedAt,
      );
    };
  }
  const spend = async (...use: Parameters<typeof hold>) => (await hold(...use))();
  async function raise(maximumMicros: number, person = who) {
    const review = await checkout.reviewThresholdCap(person, org, maximumMicros);
    if (!review) return null;
    await checkout.applyThresholdCap(person, org, review);
    return review;
  }
  return {
    store,
    ledger,
    settlement,
    checkout,
    clock,
    ready,
    processor,
    receipts,
    payments,
    cards,
    rail,
    read,
    later,
    grant,
    allowance,
    buy,
    resource,
    hold,
    spend,
    raise,
    limit: async () => (await checkout.current(who, org)).consent?.maximumMicros,
    advance: () => checkout.advanceCollection(org, rail),
  };
}
