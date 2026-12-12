import type { Principal } from "../core/access.ts";
import type { Invoice, BillingLedger } from "./ledger.ts";

export type PaymentReceipt = {
  externalKey: string;
  eventId: string;
  outcome: "paid" | "failed";
};

export interface PaymentRail {
  /** Return a definitive receipt, or null only when the provider confirms no attempt exists. */
  lookup(externalKey: string): Promise<PaymentReceipt | null>;
  /** Use the organization and invoice scoped external key as the provider's idempotency key. */
  collect(invoice: Invoice, externalKey: string): Promise<PaymentReceipt>;
}

async function externalKey(
  organization: string,
  periodStart: string,
  intentKey: string,
): Promise<string> {
  const input = new TextEncoder().encode(JSON.stringify([organization, periodStart, intentKey]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  let binary = "";
  for (const byte of digest) binary += String.fromCharCode(byte);
  const encoded = btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
  return `pay_${encoded}`;
}

/**
 * Prepare and reconcile one postpaid invoice. Provider errors leave its durable
 * intent pending; the next call must look up that same key before another attempt.
 */
export async function collectPostpaidInvoice(
  ledger: BillingLedger,
  principal: Principal,
  organization: string,
  periodStart: string,
  intentKey: string,
  rail: PaymentRail,
): Promise<Invoice> {
  const invoice = await ledger.preparePayment(principal, organization, periodStart, intentKey);
  if (invoice.payment === "paid") return invoice;
  const providerKey = await externalKey(
    organization,
    periodStart,
    invoice.paymentIntentKey ?? intentKey,
  );

  let receipt: PaymentReceipt | null;
  try {
    receipt = await rail.lookup(providerKey);
  } catch {
    return ledger.invoice(principal, organization, periodStart);
  }

  if (receipt === null) {
    try {
      receipt = await rail.collect(invoice, providerKey);
    } catch {
      // The provider may have completed the charge. Leave the intent pending
      // until a later invocation resolves it through lookup.
      return ledger.invoice(principal, organization, periodStart);
    }
  }

  if (receipt.externalKey !== providerKey)
    throw new Error("Payment rail returned a receipt for a different invoice intent");

  return ledger.recordPaymentEvent(
    principal,
    organization,
    periodStart,
    intentKey,
    receipt.eventId,
    receipt.outcome,
  );
}
