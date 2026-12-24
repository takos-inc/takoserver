import { identifier, object } from "../core/json.ts";
import { invalid } from "../core/problem.ts";
import type { Component, Offering } from "../settlement/model.ts";
import { decimal as moneyDecimal } from "../settlement/money.ts";
import type { Service } from "./ledger.ts";
import type { ManagementPriceCatalog } from "./management.ts";

type CatalogCommon = {
  taxMode: "inclusive";
  priceVersion: string;
  billingPeriod: "utc-monthly-anniversary";
};
export type CheckoutCatalog = CatalogCommon &
  (
    | {
        currency: "USD";
        minimumMicros: number;
        monthlyBaseMicros?: never;
        cardMinimumMicros?: never;
        collectionMode?: never;
        thresholdMicros?: never;
      }
    | {
        currency: "JPY";
        minimumMicros: 0;
        cardMinimumMicros?: never;
        monthlyBaseMicros: number;
        collectionMode?: never;
        thresholdMicros?: never;
      }
    | ThresholdTerms
  );

export type ThresholdTerms = {
  currency: "USD";
  collectionMode: "threshold-v1";
  minimumMicros: 0;
  monthlyBaseMicros: number;
  thresholdMicros: number;
  /** Opt in to monthly USD cent settlement and a final payment floor. */
  cardMinimumMicros?: number;
};

export function isThreshold<T>(value: T): value is T & ThresholdTerms {
  return (
    object(value) &&
    value.currency === "USD" &&
    value.collectionMode === "threshold-v1" &&
    value.minimumMicros === 0 &&
    wholeCents(value.monthlyBaseMicros) &&
    wholeCents(value.thresholdMicros) &&
    (!Object.hasOwn(value, "cardMinimumMicros") ||
      (wholeCents(value.cardMinimumMicros) &&
        value.cardMinimumMicros <= value.monthlyBaseMicros &&
        value.cardMinimumMicros <= value.thresholdMicros))
  );
}
export function wholeCents(v: unknown): v is number {
  return positive(v) && v % 10_000 === 0;
}
type UnitPrice = { unit: string; unitMicros: number };
export type ManagementRates = { runner: UnitPrice; state?: UnitPrice };
export type RuntimeRate = {
  id: string;
  revision: string;
  form: string;
  billingPrecision: 6 | 8;
  components: Component[];
};
export type CheckoutRates = { management?: ManagementRates; runtime?: RuntimeRate[] };
export type CheckoutTerms = CheckoutCatalog & {
  runtimeAllowance?: {
    method: string;
    asset: "USD" | "JPY";
    maximumAmount: string;
    renewal?: "monthly-usage-v1";
  };
} & ({ rates: CheckoutRates } | { prices: Record<Service, UnitPrice> });

const common = ["currency", "taxMode", "minimumMicros", "priceVersion", "billingPeriod"];
const exact = (v: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
const positive = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const decimal = (v: unknown): v is string =>
  typeof v === "string" && /^(?:0|[1-9][0-9]{0,25})(?:\.[0-9]{1,8})?$/.test(v);

function unitPrice(value: unknown, legacy = false): value is UnitPrice {
  return (
    object(value) &&
    exact(value, ["unit", "unitMicros"]) &&
    typeof value.unit === "string" &&
    value.unit.length <= 128 &&
    !!value.unit.trim() &&
    (positive(value.unitMicros) || (legacy && value.unitMicros === 0))
  );
}
function management(value: unknown): value is ManagementRates {
  return (
    object(value) &&
    unitPrice(value.runner) &&
    (exact(value, ["runner"]) || (exact(value, ["runner", "state"]) && unitPrice(value.state)))
  );
}
function component(value: unknown): value is Component {
  if (!object(value) || !identifier(value.id)) return false;
  if (value.kind === "action")
    return (
      exact(value, ["id", "kind", "action", "price"]) &&
      (value.action === "create" || value.action === "update") &&
      decimal(value.price)
    );
  return (
    value.kind === "metered" &&
    exact(value, ["id", "kind", "meter", "unitQuantity", "unitPrice"]) &&
    typeof value.meter === "string" &&
    value.meter.length <= 2048 &&
    !!value.meter.trim() &&
    typeof value.unitQuantity === "string" &&
    /^[1-9][0-9]{0,17}$/.test(value.unitQuantity) &&
    decimal(value.unitPrice)
  );
}
function sorted<T extends { id: string }>(
  value: unknown,
  validate: (x: unknown) => x is T,
): value is T[] {
  if (!Array.isArray(value)) return false;
  let previous = "";
  for (const item of value) {
    if (!validate(item) || item.id <= previous) return false;
    previous = item.id;
  }
  return true;
}
function offer(value: unknown): value is RuntimeRate {
  if (
    !object(value) ||
    !exact(value, ["id", "revision", "form", "billingPrecision", "components"]) ||
    !identifier(value.id) ||
    !identifier(value.revision) ||
    typeof value.form !== "string" ||
    !value.form.trim() ||
    value.form.length > 2048 ||
    (value.billingPrecision !== 6 && value.billingPrecision !== 8) ||
    !sorted(value.components, component) ||
    value.components.length === 0
  )
    return false;
  const distinct = new Set(
    value.components.map((c) => (c.kind === "action" ? `action.${c.action}` : `meter.${c.meter}`)),
  );
  return distinct.size === value.components.length;
}

export function validCheckoutTerms(
  value: unknown,
  services: readonly string[],
): value is CheckoutTerms {
  if (
    !object(value) ||
    services.length === 0 ||
    new Set(services).size !== services.length ||
    services.some((s) => s !== "management" && s !== "runtime")
  )
    return false;
  const legacy = Object.hasOwn(value, "prices");
  const hasAllowance = Object.hasOwn(value, "runtimeAllowance");
  const yen = value.currency === "JPY";
  const threshold = isThreshold(value);
  if (
    !exact(value, [
      ...common,
      ...(yen || threshold ? ["monthlyBaseMicros"] : []),
      ...(threshold ? ["collectionMode", "thresholdMicros"] : []),
      ...(threshold && value.cardMinimumMicros !== undefined ? ["cardMinimumMicros"] : []),
      legacy ? "prices" : "rates",
      ...(hasAllowance ? ["runtimeAllowance"] : []),
    ]) ||
    (value.currency !== "USD" && !yen) ||
    value.taxMode !== "inclusive" ||
    value.billingPeriod !== "utc-monthly-anniversary" ||
    (yen
      ? value.minimumMicros !== 0 ||
        !positive(value.monthlyBaseMicros) ||
        value.monthlyBaseMicros % 1_000_000 !== 0
      : !threshold && !positive(value.minimumMicros)) ||
    !identifier(value.priceVersion)
  )
    return false;
  if (hasAllowance) {
    const a = value.runtimeAllowance;
    if (
      !services.includes("runtime") ||
      !object(a) ||
      !exact(a, [
        "method",
        "asset",
        "maximumAmount",
        ...(Object.hasOwn(a, "renewal") ? ["renewal"] : []),
      ]) ||
      (Object.hasOwn(a, "renewal") && (!(yen || threshold) || a.renewal !== "monthly-usage-v1")) ||
      (threshold && a.renewal !== "monthly-usage-v1") ||
      typeof a.method !== "string" ||
      !a.method.length ||
      a.method.length > 2048 ||
      a.asset !== value.currency ||
      !decimal(a.maximumAmount) ||
      ((yen || threshold) && Number(a.maximumAmount) <= 0)
    )
      return false;
  }
  if (legacy) {
    if (yen || threshold) return false;
    const prices = value.prices;
    return (
      object(prices) &&
      exact(prices, ["management", "runtime"]) &&
      unitPrice(prices.management, true) &&
      unitPrice(prices.runtime, true)
    );
  }
  const rates = value.rates;
  return (
    object(rates) &&
    exact(rates, services) &&
    (!services.includes("management") || management(rates.management)) &&
    (!services.includes("runtime") ||
      (sorted(rates.runtime, offer) &&
        (!threshold || rates.runtime.length > 0) &&
        rates.runtime.every((o) => o.billingPrecision === (threshold ? 8 : 6))))
  );
}

export function validCheckoutAgreement(
  terms: unknown,
  consent: unknown,
  services: readonly string[],
): boolean {
  if (!validCheckoutTerms(terms, services) || !object(consent)) return false;
  const yen = terms.currency === "JPY";
  const threshold = isThreshold(terms);
  if (
    !exact(consent, [
      "currency",
      "taxMode",
      "minimumMicros",
      "maximumMicros",
      "priceVersion",
      "paymentMethodId",
      ...(yen || threshold ? ["monthlyBaseMicros"] : []),
      ...(threshold ? ["collectionMode", "thresholdMicros"] : []),
      ...(threshold && terms.cardMinimumMicros !== undefined ? ["cardMinimumMicros"] : []),
    ]) ||
    consent.currency !== terms.currency ||
    consent.taxMode !== terms.taxMode ||
    consent.minimumMicros !== terms.minimumMicros ||
    consent.priceVersion !== terms.priceVersion ||
    !identifier(consent.paymentMethodId) ||
    !positive(consent.maximumMicros) ||
    (threshold &&
      (!isThreshold(consent) ||
        terms.thresholdMicros !== consent.thresholdMicros ||
        terms.cardMinimumMicros !== consent.cardMinimumMicros)) ||
    (yen || threshold
      ? consent.monthlyBaseMicros !== terms.monthlyBaseMicros ||
        consent.maximumMicros % (yen ? 1_000_000 : 10_000) !== 0 ||
        consent.maximumMicros < terms.monthlyBaseMicros
      : consent.maximumMicros < terms.minimumMicros)
  )
    return false;
  if ((yen || threshold) && services.includes("runtime") && !terms.runtimeAllowance) return false;
  if (terms.runtimeAllowance) {
    const headroom = consent.maximumMicros - (yen || threshold ? terms.monthlyBaseMicros : 0);
    if (
      headroom <= 0 ||
      terms.runtimeAllowance.maximumAmount !== moneyDecimal(BigInt(headroom) * 100n)
    )
      return false;
  }
  return true;
}

export function managementRates(catalog: ManagementPriceCatalog): ManagementRates {
  const rates = {
    runner: { unit: catalog.runnerUnit, unitMicros: catalog.runnerUnitMicros },
    ...(catalog.stateUnit === undefined && catalog.stateUnitMicros === undefined
      ? {}
      : { state: { unit: catalog.stateUnit, unitMicros: catalog.stateUnitMicros } }),
  };
  if (!management(rates)) invalid();
  return rates;
}

export function runtimeRate(offering: Offering, currency: "USD" | "JPY" = "USD"): RuntimeRate {
  if (
    offering.pricing !== "metered" ||
    offering.asset !== currency ||
    offering.taxMode !== "inclusive" ||
    (offering.billingPrecision !== 6 && !(currency === "USD" && offering.billingPrecision === 8))
  )
    invalid();
  const rate = {
    id: offering.id,
    revision: offering.revision,
    form: offering.form,
    billingPrecision: offering.billingPrecision as 6 | 8,
    components: structuredClone(offering.components).sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    ),
  };
  if (!offer(rate)) invalid();
  return rate;
}
