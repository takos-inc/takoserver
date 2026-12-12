import { type Offering, type PaymentMethod, Settlement } from "../src/index.ts";
import { probeForms } from "./probe-fixtures.ts";

const termsUrl = "https://example.test/terms";
export const method = "https://example.test/payment/postpaid/1.0.0";
export const checkoutMethod = "https://example.test/payment/checkout-postpaid/1.0.0";
export function probeProfile() {
  const policy: PaymentMethod = {
    method,
    asset: "USD",
    billingModel: "postpaid",
    minAmount: "0.01",
    maxAmount: "100.00",
    supportsStanding: true,
    maxWindowSeconds: 86400,
    supportsTopUp: true,
    refundPolicy: "none",
    autonomous: true,
  };
  const checkoutPolicy: PaymentMethod = {
    ...policy,
    method: checkoutMethod,
    autonomous: false,
  };
  const offerings: Offering[] = probeForms.map((f, i) => ({
    id: `paid-${i}`,
    revision: "r1",
    form: f.form,
    pricing: "metered",
    asset: "USD",
    taxMode: "inclusive",
    billingPrecision: 6,
    components: [
      { id: "create", kind: "action", action: "create", price: "0.000001" },
      { id: "update", kind: "action", action: "update", price: "0.000001" },
    ],
    exitGraceSeconds: 86400,
    acceptedMethods: [method],
    termsUrl,
  }));
  const domain = new Settlement({
    offerings,
    methods: [policy, checkoutPolicy],
    taxMode: "inclusive",
    active: offerings.map(({ id, revision }) => ({ id, revision })),
    publicOfferings: true,
    reconcileLimitSeconds: 60,
    usageDelayLimitSeconds: 60,
  });
  return {
    domain,
    termsUrl,
    verifyPostpaid: async () => true,
    // This profile runs only in the disposable probe harness; the address is inert.
    funding: async (request: { attemptId: string }) => ({
      status: "pending" as const,
      nextAction: {
        kind: "redirect",
        url: `https://checkout.example.test/confirm/${request.attemptId}`,
      },
    }),
  };
}
