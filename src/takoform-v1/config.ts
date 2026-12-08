/** Explicit, non-secret application settings for the embedded Takoform v1 Host. */
import { sha256 } from "@noble/hashes/sha2.js";
import { base64UrlDecode } from "../json.ts";
import { parseStrictJson } from "../strict-json.ts";
import { parseDecimalAmount } from "./money.ts";
import {
  normalizeTakoformV1ResourceQuotas,
  serializeTakoformV1ResourceQuotas,
  type TakoformV1ResourceQuotas,
} from "./resource-quotas.ts";
import { isSafeBrowserUrl } from "./validation.ts";

export type { TakoformV1ResourceQuotas } from "./resource-quotas.ts";

const MAX_CONFIG_BYTES = 64 * 1024;
const DEFAULT_BASE_PATH = "/takoform/v1";
const RESERVED_BASE_PATHS = ["/v1", "/apis", "/auth", "/.well-known"];
// Core multiplies seconds by 1,000; keep the resulting millisecond count exact.
const MAX_DURATION_SECONDS = Math.floor(Number.MAX_SAFE_INTEGER / 1_000);

export interface TakoformV1ApplicationEnvironmentKeys {
  readonly TAKOSERVER_TAKOFORM_V1_CURSOR_KEY?: string | undefined;
  readonly TAKOSERVER_TAKOFORM_V1_PRIVATE_INPUTS_KEY?: string | undefined;
}

export interface TakoformV1ApplicationConfig {
  readonly cursorKey: Uint8Array;
  readonly privateInputsSealKey?: Uint8Array;
  readonly basePath: string;
  readonly name?: string;
  readonly documentation?: string;
  readonly publicForms: boolean;
  readonly publicOfferings: boolean;
  readonly login: boolean;
  readonly privateInputs: boolean;
  readonly enableSettlement: boolean;
  readonly termsUrl?: string;
  readonly taxMode: "exclusive" | "inclusive";
  readonly taxRate?: string;
  readonly allowedOrigins?: readonly string[];
  readonly maxRequestBytes?: number;
  readonly maxPageSize?: number;
  readonly replayWindowSeconds?: number;
  readonly operationTimeoutSeconds?: number;
  readonly reconcileLimitSeconds?: number;
  readonly usageDelayLimitSeconds?: number;
  readonly exitGraceSeconds?: number;
  readonly resourceQuotas?: TakoformV1ResourceQuotas;
}

const CONFIG_KEYS = new Set([
  "basePath",
  "name",
  "documentation",
  "publicForms",
  "publicOfferings",
  "login",
  "privateInputs",
  "enableSettlement",
  "termsUrl",
  "taxMode",
  "taxRate",
  "allowedOrigins",
  "maxRequestBytes",
  "maxPageSize",
  "replayWindowSeconds",
  "operationTimeoutSeconds",
  "reconcileLimitSeconds",
  "usageDelayLimitSeconds",
  "exitGraceSeconds",
  "resourceQuotas",
]);

function invalid(): never {
  // Configuration and credentials are deliberately absent from startup errors.
  throw new TypeError("Invalid Takoform v1 application configuration");
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}

function optionalBoolean(config: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = config[key];
  if (value === undefined && !Object.hasOwn(config, key)) return fallback;
  if (typeof value !== "boolean") return invalid();
  return value;
}

function optionalInteger(
  config: Record<string, unknown>,
  key: string,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): number | undefined {
  if (!Object.hasOwn(config, key)) return undefined;
  const value = config[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
    return invalid();
  return value;
}

function optionalText(
  config: Record<string, unknown>,
  key: string,
  allowEmpty = false,
): string | undefined {
  if (!Object.hasOwn(config, key)) return undefined;
  const value = config[key];
  if (typeof value !== "string" || (!allowEmpty && value.length === 0)) return invalid();
  return value;
}

function keyBytes(value: string | undefined): Uint8Array {
  const decoded = typeof value === "string" ? base64UrlDecode(value) : null;
  if (!decoded || decoded.byteLength < 32) return invalid();
  return decoded;
}

function sealKeyBytes(value: string | undefined): Uint8Array {
  const decoded = keyBytes(value);
  if (decoded.byteLength === 32) return decoded;
  // AES-GCM accepts exactly 256 bits. Domain separation makes every byte of a
  // longer configured secret relevant to this Host's seal-key identity.
  const domain = new TextEncoder().encode("takoserver:takoform-v1:private-inputs-seal:v1\0");
  const material = new Uint8Array(domain.byteLength + decoded.byteLength);
  material.set(domain);
  material.set(decoded, domain.byteLength);
  return sha256(material);
}

function validBasePath(value: string): boolean {
  if (!value.startsWith("/") || value.endsWith("/") || value.includes("//") || value.includes(".."))
    return false;
  if (
    value === "/openapi.json" ||
    RESERVED_BASE_PATHS.some((path) => value === path || value.startsWith(`${path}/`))
  )
    return false;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 32 || code === 127 || char === "\\" || char === "?" || char === "#") return false;
  }
  if (/%(?![0-9a-fA-F]{2})/u.test(value)) return false;
  for (const segment of value.slice(1).split("/")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return false;
    }
    if (
      decoded === "." ||
      decoded.includes("..") ||
      decoded.includes("/") ||
      decoded.includes("\\")
    )
      return false;
    if ([...decoded].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))
      return false;
  }
  return new URL(value, "https://host.invalid").pathname === value;
}

/** An absent binding disables v1. A present binding is parsed in full before Host creation. */
export function parseTakoformV1ApplicationConfig(
  rawConfigJson: string | undefined,
  envKeys: TakoformV1ApplicationEnvironmentKeys,
): TakoformV1ApplicationConfig | undefined {
  if (rawConfigJson === undefined || rawConfigJson.trim() === "") return undefined;
  if (typeof rawConfigJson !== "string") return invalid();
  let parsed: unknown;
  try {
    parsed = parseStrictJson(new TextEncoder().encode(rawConfigJson), MAX_CONFIG_BYTES);
  } catch {
    return invalid();
  }
  const config = record(parsed);
  if (Object.keys(config).some((key) => !CONFIG_KEYS.has(key))) return invalid();

  const cursorKey = keyBytes(envKeys?.TAKOSERVER_TAKOFORM_V1_CURSOR_KEY);
  const encodedSealKey = envKeys?.TAKOSERVER_TAKOFORM_V1_PRIVATE_INPUTS_KEY;
  const privateInputsSealKey =
    encodedSealKey === undefined ? undefined : sealKeyBytes(encodedSealKey);

  const basePath = optionalText(config, "basePath") ?? DEFAULT_BASE_PATH;
  if (!validBasePath(basePath)) return invalid();
  const name = optionalText(config, "name", true);
  if (name !== undefined && ([...name].length > 128 || /[\uD800-\uDFFF]/u.test(name)))
    return invalid();
  const documentation = optionalText(config, "documentation");
  if (documentation !== undefined && !isSafeBrowserUrl(documentation)) return invalid();
  const termsUrl = optionalText(config, "termsUrl");
  if (termsUrl !== undefined && !isSafeBrowserUrl(termsUrl)) return invalid();
  const publicForms = optionalBoolean(config, "publicForms", true);
  const publicOfferings = optionalBoolean(config, "publicOfferings", true);
  const login = optionalBoolean(config, "login", true);
  const privateInputs = optionalBoolean(
    config,
    "privateInputs",
    privateInputsSealKey !== undefined,
  );
  const enableSettlement = optionalBoolean(config, "enableSettlement", false);
  if (enableSettlement && termsUrl === undefined) return invalid();
  const taxMode =
    config.taxMode === undefined && !Object.hasOwn(config, "taxMode")
      ? "exclusive"
      : config.taxMode;
  if (taxMode !== "exclusive" && taxMode !== "inclusive") return invalid();
  const taxRate = optionalText(config, "taxRate");
  if (taxRate !== undefined) {
    try {
      parseDecimalAmount(taxRate);
    } catch {
      return invalid();
    }
  }

  let allowedOrigins: readonly string[] | undefined;
  if (Object.hasOwn(config, "allowedOrigins")) {
    const values = config.allowedOrigins;
    if (!Array.isArray(values)) return invalid();
    const origins = new Set<string>();
    for (const value of values) {
      if (
        !isSafeBrowserUrl(value, { allowLoopbackHttp: true }) ||
        new URL(value).origin !== value ||
        origins.has(value)
      )
        return invalid();
      origins.add(value);
    }
    allowedOrigins = [...origins];
  }

  let resourceQuotas: TakoformV1ResourceQuotas | undefined;
  if (Object.hasOwn(config, "resourceQuotas")) {
    try {
      resourceQuotas = serializeTakoformV1ResourceQuotas(
        normalizeTakoformV1ResourceQuotas(config.resourceQuotas),
      );
    } catch {
      return invalid();
    }
  }

  if (privateInputs && !privateInputsSealKey) return invalid();

  return {
    cursorKey,
    ...(privateInputsSealKey && { privateInputsSealKey }),
    basePath,
    ...(name !== undefined && { name }),
    ...(documentation !== undefined && { documentation }),
    publicForms,
    publicOfferings,
    login,
    privateInputs,
    enableSettlement,
    ...(termsUrl !== undefined && { termsUrl }),
    taxMode,
    ...(taxRate !== undefined && { taxRate }),
    ...(allowedOrigins !== undefined && { allowedOrigins }),
    ...(resourceQuotas !== undefined && { resourceQuotas }),
    ...optionalNumberFields(config),
  };
}

function optionalNumberFields(config: Record<string, unknown>) {
  const maxRequestBytes = optionalInteger(config, "maxRequestBytes", 65_536, 524_288);
  const maxPageSize = optionalInteger(config, "maxPageSize", 1, 200);
  const replayWindowSeconds = optionalInteger(
    config,
    "replayWindowSeconds",
    1,
    MAX_DURATION_SECONDS,
  );
  const operationTimeoutSeconds = optionalInteger(
    config,
    "operationTimeoutSeconds",
    1,
    MAX_DURATION_SECONDS,
  );
  const reconcileLimitSeconds = optionalInteger(
    config,
    "reconcileLimitSeconds",
    1,
    MAX_DURATION_SECONDS,
  );
  const usageDelayLimitSeconds = optionalInteger(
    config,
    "usageDelayLimitSeconds",
    0,
    MAX_DURATION_SECONDS,
  );
  const exitGraceSeconds = optionalInteger(config, "exitGraceSeconds", 1, MAX_DURATION_SECONDS);
  return {
    ...(maxRequestBytes !== undefined && { maxRequestBytes }),
    ...(maxPageSize !== undefined && { maxPageSize }),
    ...(replayWindowSeconds !== undefined && { replayWindowSeconds }),
    ...(operationTimeoutSeconds !== undefined && { operationTimeoutSeconds }),
    ...(reconcileLimitSeconds !== undefined && { reconcileLimitSeconds }),
    ...(usageDelayLimitSeconds !== undefined && { usageDelayLimitSeconds }),
    ...(exitGraceSeconds !== undefined && { exitGraceSeconds }),
  };
}
