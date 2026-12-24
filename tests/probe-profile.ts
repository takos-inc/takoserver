import { Problem } from "../src/core/problem.ts";
import {
  type Allowance,
  confirmFunding,
  type Offering,
  type PaymentMethod,
  Settlement,
  type Store,
  type Transaction,
} from "../src/index.ts";
import type { FundingAttempt } from "../src/settlement/funding.ts";
import type { Binding } from "../src/settlement/interval.ts";
import { get, scan } from "../src/storage/transaction.ts";
import { probeForms } from "./probe-fixtures.ts";

const termsUrl = "https://example.test/terms";
const FORM_NOTE = "https://forms.publisher.example/immutable-note/1.0.0";
export const method = "https://example.test/payment/postpaid/1.0.0";
export const checkoutMethod = "https://example.test/payment/checkout-postpaid/1.0.0";
export const zeroMethod = "https://example.test/payment/postpaid-zero/1.0.0";
export const finiteMethod = "https://example.test/payment/postpaid-finite/1.0.0";

class ProbeSettlement extends Settlement {
  override *close(
    billing: boolean,
    key: string,
    digest: string,
    id: string,
    now: string,
    funding = true,
  ): Transaction<Allowance> {
    const before = yield* get<Allowance>("allowance", id);
    const result = yield* super.close(billing, key, digest, id, now, funding);
    if (
      funding &&
      before &&
      before.status !== "closed" &&
      result.status === "closing" &&
      result.heldAmount === "0" &&
      result.chargedAmount === "0" &&
      this.methods.find((m) => m.method === result.method && m.asset === result.asset)
        ?.autonomous === true
    ) {
      let hasBinding = false;
      let after: string | null = null;
      while (!hasBinding) {
        const rows: { key: string; value: Binding }[] = yield* scan(
          "settlement_binding",
          "",
          after,
          256,
        );
        for (const row of rows) {
          if (
            row.value.current.allowanceId === id ||
            row.value.segments.some((segment) => segment.allowanceId === id)
          ) {
            hasBinding = true;
            break;
          }
        }
        if (rows.length < 256) break;
        after = rows.at(-1)?.key ?? null;
      }
      if (!hasBinding) {
        return yield* this.confirmClose(id, now, true, true, "0", "0", null);
      }
    }
    return result;
  }
}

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
  const zeroPolicy: PaymentMethod = {
    ...policy,
    method: zeroMethod,
    minAmount: "0",
  };
  const finitePolicy: PaymentMethod = {
    ...policy,
    method: finiteMethod,
    supportsStanding: false,
  };
  const offerings: Offering[] = [
    ...probeForms.map((f, i) => ({
      id: `paid-${i}`,
      revision: "r1",
      form: f.form,
      pricing: "metered" as const,
      asset: "USD",
      taxMode: "inclusive" as const,
      billingPrecision: 6,
      components: [
        { id: "create", kind: "action" as const, action: "create" as const, price: "0.000001" },
        { id: "update", kind: "action" as const, action: "update" as const, price: "0.000001" },
      ],
      exitGraceSeconds: 86400,
      acceptedMethods:
        f.form === FORM_NOTE ? [method, zeroMethod, checkoutMethod] : [method, checkoutMethod],
      termsUrl,
    })),
    {
      id: "free-note",
      revision: "r1",
      form: FORM_NOTE,
      pricing: "free",
      asset: "USD",
      taxMode: "inclusive",
      billingPrecision: 6,
      components: [],
      exitGraceSeconds: 86400,
      acceptedMethods: [],
      termsUrl,
    },
    {
      id: "included-note",
      revision: "r1",
      form: FORM_NOTE,
      pricing: "included",
      asset: "USD",
      taxMode: "inclusive",
      billingPrecision: 6,
      components: [],
      exitGraceSeconds: 86400,
      acceptedMethods: [zeroMethod],
      termsUrl,
    },
  ];
  const domain = new ProbeSettlement({
    offerings,
    methods: [policy, checkoutPolicy, zeroPolicy, finitePolicy],
    taxMode: "inclusive",
    active: offerings.map(({ id, revision }) => ({ id, revision })),
    publicOfferings: true,
    reconcileLimitSeconds: 60,
    usageDelayLimitSeconds: 60,
    includedEligible: () => true,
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

export async function confirmProbeCheckout(
  domain: Settlement,
  store: Store,
  allowance: { id: string; nextAction?: { url?: string } | null },
  organizations: readonly string[] = ["primary", "secondary"],
): Promise<void> {
  const url = allowance.nextAction?.url;
  if (typeof url !== "string") throw new Error("Missing checkout URL");
  const attemptId = url.split("/").at(-1);
  if (!attemptId) throw new Error("Missing funding attempt ID");
  for (const organization of organizations) {
    const attempt = await store.transact(organization, () =>
      get<FundingAttempt>("settlement_funding", attemptId),
    );
    if (!attempt || attempt.allowanceId !== allowance.id) continue;
    await confirmFunding(domain, store, organization, {
      principal: organization,
      allowanceId: allowance.id,
      attemptId,
      amount: attempt.amount,
      asset: attempt.asset,
      outcome: "confirmed",
      at: new Date().toISOString(),
    });
    return;
  }
  throw new Problem(404, "not-found");
}
