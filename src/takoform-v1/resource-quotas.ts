import { EDGE_FORM_URLS, type EdgeFormKind } from "./edge-catalog.ts";
import { isExactUrl, isPlainObject } from "./validation.ts";

/**
 * Optional operator-configured per-Principal resource creation limits for a
 * Takoform v1 Host. Omitted by default so self-hosted OSS deployments impose no
 * artificial limits unless explicitly configured.
 */
export interface TakoformV1ResourceQuotas {
  readonly maxTotalResourcesPerPrincipal?: number;
  /**
   * Per-Form caps keyed by either an Edge Form catalog kind (e.g.
   * `"ModuleWorker"`, `"Container"`, `"WorkerCustomDomain"`) or an exact Form
   * URL. A cap of `0` disables creating new resources of that Form.
   */
  readonly maxResourcesByForm?: Readonly<Record<string, number>>;
}

export interface NormalizedTakoformV1ResourceQuotas {
  readonly maxTotalResourcesPerPrincipal?: number;
  readonly maxResourcesByForm: ReadonlyMap<string, number>;
}

const QUOTA_KEYS = new Set(["maxTotalResourcesPerPrincipal", "maxResourcesByForm"]);

function nonNegativeInteger(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError("Invalid Takoform v1 resource quota limit");
  }
  return value;
}

function canonicalQuotaFormUrl(key: string): string {
  if (Object.hasOwn(EDGE_FORM_URLS, key)) {
    return EDGE_FORM_URLS[key as EdgeFormKind];
  }
  if (isExactUrl(key)) {
    return key;
  }
  throw new TypeError("Invalid Takoform v1 resource quota form key");
}

/** Validates and normalizes `resourceQuotas`, resolving catalog kinds to exact Form URLs. */
export function normalizeTakoformV1ResourceQuotas(
  input: unknown,
): NormalizedTakoformV1ResourceQuotas | undefined {
  if (input === undefined) return undefined;
  if (!isPlainObject(input)) {
    throw new TypeError("Invalid Takoform v1 resourceQuotas configuration");
  }
  const keys = Object.keys(input);
  if (keys.some((key) => !QUOTA_KEYS.has(key))) {
    throw new TypeError("Invalid Takoform v1 resourceQuotas configuration");
  }
  let maxTotalResourcesPerPrincipal: number | undefined;
  if (Object.hasOwn(input, "maxTotalResourcesPerPrincipal")) {
    maxTotalResourcesPerPrincipal = nonNegativeInteger(input.maxTotalResourcesPerPrincipal);
  }
  const maxResourcesByForm = new Map<string, number>();
  if (Object.hasOwn(input, "maxResourcesByForm")) {
    const rawMap = input.maxResourcesByForm;
    if (!isPlainObject(rawMap)) {
      throw new TypeError("Invalid Takoform v1 maxResourcesByForm configuration");
    }
    for (const [rawKey, rawLimit] of Object.entries(rawMap)) {
      const formUrl = canonicalQuotaFormUrl(rawKey);
      if (maxResourcesByForm.has(formUrl)) {
        throw new TypeError("Duplicate Takoform v1 resource quota form key");
      }
      maxResourcesByForm.set(formUrl, nonNegativeInteger(rawLimit));
    }
  }
  if (maxTotalResourcesPerPrincipal === undefined && maxResourcesByForm.size === 0) {
    return undefined;
  }
  return Object.freeze({
    ...(maxTotalResourcesPerPrincipal !== undefined ? { maxTotalResourcesPerPrincipal } : {}),
    maxResourcesByForm,
  });
}

/** Converts normalized quotas back into a frozen plain object for application config. */
export function serializeTakoformV1ResourceQuotas(
  normalized: NormalizedTakoformV1ResourceQuotas | undefined,
): TakoformV1ResourceQuotas | undefined {
  if (!normalized) return undefined;
  const byForm: Record<string, number> = Object.create(null);
  for (const [formUrl, limit] of normalized.maxResourcesByForm) {
    byForm[formUrl] = limit;
  }
  return Object.freeze({
    ...(normalized.maxTotalResourcesPerPrincipal !== undefined
      ? { maxTotalResourcesPerPrincipal: normalized.maxTotalResourcesPerPrincipal }
      : {}),
    ...(normalized.maxResourcesByForm.size > 0
      ? { maxResourcesByForm: Object.freeze(byForm) }
      : {}),
  });
}
