import {
  SubscriptionCheckout,
  type CheckoutOptions,
  type CheckoutOrder,
} from "../src/billing/checkout.ts";
import { settleAction, reserveAction } from "../src/billing/runtime.ts";
import { BillingLedger, type Service } from "../src/billing/ledger.ts";
import { creditWallet, YEN } from "../src/billing/wallet.ts";
import type { Operation, Resource } from "../src/core/model.ts";
import { Settlement } from "../src/settlement/domain.ts";
import { decimal } from "../src/settlement/money.ts";
import type { Store } from "../src/storage/transaction.ts";

export const organization = "renew-org";
export const buyer = { organization, actor: "buyer", sessionId: "session" };
export const first = "2026-01-14T00:00:00.000Z";
export const work = "2026-01-14T00:00:01.000Z";
export const completed = "2026-01-14T00:00:02.000Z";
export const next = "2026-02-14T00:00:00.000Z";
export const renewal = "2026-02-14T00:00:01.000Z";
export const nextEnd = "2026-03-14T00:00:00.000Z";
export const method = "https://example.test/postpaid/1.0.0";
const form = "https://example.test/form/1.0.0";
const offering = { id: "runtime", revision: "r1" };
const grant = function* () {
  yield* [];
  return { write: true, billing: true };
};
type Replenishment = {
  allowanceId: string;
  periodStart: string;
  previousMaximum: string;
  addAmount: string;
  maximumAmount: string;
};

export function renewalFixture(
  store: Store,
  options: { optIn?: boolean; topUp?: boolean; price?: string } = {},
) {
  const ledger = new BillingLedger(store, grant);
  let clock = first;
  let confirmed = true;
  let orderId = 0;
  const calls: Replenishment[] = [];
  const domain = new Settlement({
    currency: "JPY",
    taxMode: "inclusive",
    reconcileLimitSeconds: 6_000_000,
    usageDelayLimitSeconds: 6_000_000,
    active: [offering],
    offerings: [
      {
        ...offering,
        form,
        pricing: "metered",
        asset: "JPY",
        taxMode: "inclusive",
        billingPrecision: 6,
        components: [
          { id: "create", kind: "action", action: "create", price: options.price ?? "80" },
        ],
        exitGraceSeconds: 60,
        acceptedMethods: [method],
        termsUrl: "https://example.test/terms",
      },
    ],
    methods: [
      {
        method,
        asset: "JPY",
        billingModel: "postpaid",
        minAmount: "1",
        maxAmount: "1000",
        supportsStanding: true,
        maxWindowSeconds: null,
        supportsTopUp: options.topUp ?? true,
        refundPolicy: "none",
        autonomous: true,
      },
    ],
  });
  const runtime = {
    domain,
    method,
    hostOrigin: "https://host.example.test",
    backingConfirmed: function* () {
      yield* [];
      return true;
    },
    ...(options.optIn === false
      ? {}
      : {
          replenishmentConfirmed: function* (
            _organization: string,
            _order: Readonly<CheckoutOrder>,
            request: Readonly<Replenishment>,
          ) {
            yield* [];
            calls.push(structuredClone(request));
            return confirmed;
          },
        }),
  };
  const checkoutOptions: CheckoutOptions = {
    now: () => clock,
    newOrderId: () => `order-${++orderId}`,
    terms: () => ({
      currency: "JPY",
      minimumMicros: 0,
      monthlyBaseMicros: 100 * YEN,
      taxMode: "inclusive",
      priceVersion: "yen-v1",
      billingPeriod: "utc-monthly-anniversary",
    }),
    paymentMethodUsable: function* () {
      yield* [];
      return true;
    },
    management: () => ({
      currency: "JPY",
      priceVersion: "yen-v1",
      runnerUnit: "runner-minute",
      stateUnit: "MiB-hour",
      runnerUnitMicros: 1,
      stateUnitMicros: 2,
    }),
    runtime,
  };
  const checkout = new SubscriptionCheckout(store, grant, checkoutOptions);
  const credit = (yen: number, operationId = `credit-${yen}`) =>
    store.transact(organization, () =>
      creditWallet({
        organization,
        operationId,
        paymentId: `payment-${operationId}`,
        currency: "JPY",
        amountMicros: yen * YEN,
      }),
    );
  const quote = (services: Service[] = ["runtime"]) =>
    checkout.quote(buyer, organization, {
      services,
      maximumMicros: 200 * YEN,
      paymentMethodId: "method-1",
    });
  const approve = (order: CheckoutOrder) =>
    checkout.approve(buyer, organization, {
      orderId: order.id,
      accepted: true,
      services: order.services,
      terms: order.terms,
      consent: order.consent,
    });
  const allowance = async (id: string) =>
    store.transact(organization, () => domain.allowance(true, id));
  const status = () => checkout.current(buyer, organization);
  const renew = () => checkout.renewWalletPeriod(organization);
  const advance = () => checkout.advanceWalletPeriod(organization);
  async function charge(grantId: string, id: string, micros: number, at = work) {
    const uid = `resource-${id}`;
    const operationId = `operation-${id}`;
    const resource = { uid, settlement: null } as unknown as Resource;
    const operation = {
      id: operationId,
      resourceUid: uid,
      action: "create",
      createdAt: at,
      settlement: null,
    } as unknown as Operation;
    await store.transact(organization, function* () {
      const prepared = yield* domain.preflight(
        organization,
        form,
        { offering, allowanceId: grantId },
        null,
        "create",
        false,
        at,
      );
      const held = yield* domain.acceptBinding(
        uid,
        prepared.settlement,
        at,
        prepared.holdAmount,
        operationId,
        "create",
      );
      if (!held) throw new Error("Expected an action hold");
      if (held.holdAmount !== decimal(BigInt(micros) * 100n))
        throw new Error("Unexpected held price");
      yield* reserveAction(
        { currency: "JPY", ledger, priceVersion: "yen-v1", appFor: () => "app-1" },
        buyer,
        resource,
        { ...operation, settlement: held },
      );
    });
    const settle = async (when: string) =>
      store.transact(organization, function* () {
        const captured = yield* domain.complete(operationId, uid, true, when);
        if (captured?.status !== "captured") throw new Error("Expected capture");
        yield* settleAction({ ...operation, settlement: captured }, when);
      });
    return { settle };
  }
  return {
    store,
    ledger,
    domain,
    checkout,
    calls,
    credit,
    quote,
    approve,
    allowance,
    status,
    renew,
    advance,
    charge,
    time: (at: string) => {
      clock = at;
    },
    backing: (value: boolean) => {
      confirmed = value;
    },
  };
}
