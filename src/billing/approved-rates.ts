import { canonical } from "../core/json.ts";
import { Problem } from "../core/problem.ts";
import type { Allowance, Offering } from "../settlement/model.ts";
import { BINDING, matchesRuntimeCeiling, type Grant } from "./runtime-renewal.ts";
import { get, type Transaction } from "../storage/transaction.ts";
import type { CheckoutOrder } from "./checkout.ts";
import { activeOrderId, type Service } from "./ledger.ts";
import type { ManagementPriceCatalog } from "./management.ts";
import { managementRates, runtimeRate, validCheckoutAgreement } from "./rates.ts";

export const ORDER = "billing-checkout-order";

function conflict(): never {
  throw new Problem(409, "billing-conflict");
}

// The subscription interval and immutable order are written together. The
// separate direct-ledger API has no checkout or customer-facing catalog.
function* approved(organization: string, service: Service, priceVersion: string) {
  const id = yield* activeOrderId(service);
  if (id === null) return null;
  const order = yield* get<CheckoutOrder>(ORDER, id);
  if (
    !order ||
    order.id !== id ||
    order.organization !== organization ||
    order.status !== "approved" ||
    !order.services.includes(service) ||
    order.consent.priceVersion !== priceVersion ||
    order.terms.priceVersion !== priceVersion ||
    !("rates" in order.terms) ||
    !validCheckoutAgreement(order.terms, order.consent, order.services)
  )
    conflict();
  return { id, terms: order.terms };
}

// Display only. A missing historical checkout must not block account reads
// or cancellation. New work still requires the full rate check below.
export function* activeRunnerOnly(
  organization: string,
  priceVersion: string,
): Transaction<boolean> {
  try {
    const purchase = yield* approved(organization, "management", priceVersion);
    const rates = purchase?.terms.rates.management;
    return purchase?.terms.collectionMode === "threshold-v1" && !!rates && !rates.state;
  } catch (error) {
    if (error instanceof Problem && error.code === "billing-conflict") return false;
    throw error;
  }
}

export function* requireManagementRates(
  organization: string,
  catalog: ManagementPriceCatalog,
): Transaction<void> {
  const purchase = yield* approved(organization, "management", catalog.priceVersion);
  if (!purchase) return;
  if (
    purchase.terms.currency !== (catalog.currency ?? "USD") ||
    canonical(purchase.terms.rates.management) !== canonical(managementRates(catalog))
  )
    conflict();
}

// Gate only new, priced uses. Existing commitments settle against their
// original evidence even after cancellation or withdrawal from the catalog.
export function* requireRuntimeRate(
  organization: string,
  priceVersion: string,
  allowanceId: string,
  offering: Offering,
): Transaction<void> {
  if (offering.pricing !== "metered") return;
  const purchase = yield* approved(organization, "runtime", priceVersion);
  if (!purchase) return;
  const grant = yield* get<Grant>(BINDING, "current");
  const allowance = purchase.terms.runtimeAllowance;
  const expected = purchase.terms.rates.runtime?.find(
    (rate) => rate.id === offering.id && rate.revision === offering.revision,
  );
  if (
    !grant ||
    grant.orderId !== purchase.id ||
    grant.allowanceId !== allowanceId ||
    !allowance ||
    allowance.asset !== purchase.terms.currency ||
    offering.asset !== purchase.terms.currency ||
    !offering.acceptedMethods.includes(allowance.method) ||
    !expected ||
    canonical(expected) !== canonical(runtimeRate(offering, purchase.terms.currency))
  )
    conflict();
  if (allowance.renewal || grant.monthly) {
    const current = yield* get<Allowance>("allowance", allowanceId);
    if (!current || !matchesRuntimeCeiling(grant, allowance, current)) conflict();
  }
}
