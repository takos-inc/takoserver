/**
 * The operator's payment settings: amounts and windows, never constants.
 *
 * Kept free of imports so the Bun entry, the Worker entry and the deploy
 * target validate the same names against the same bounds. A value outside its
 * bounds refuses startup (or the deploy) rather than charging an amount the
 * operator did not write.
 */

/** Every amount and window here is configuration, never a constant a deployment is stuck with. */
export interface PaymentSettings {
  /** Smallest single Checkout payment, in minor units. */
  readonly checkoutMinimumMinor?: number;
  /** Largest single Checkout payment, in minor units. */
  readonly checkoutMaximumMinor?: number;
  /** How far a webhook's signed timestamp may be from this Host's clock. */
  readonly webhookToleranceSeconds?: number;
  /** How far back the reconcile pass looks for completed Checkout Sessions. */
  readonly reconcileLookbackSeconds?: number;
}

/** Defaults: a payment small enough to be a mistake, or large enough to be one. */
export const DEFAULT_CHECKOUT_MINIMUM_MINOR = 500;
export const DEFAULT_CHECKOUT_MAXIMUM_MINOR = 1_000_000;
/** Stripe's own limits for a USD Checkout line, which no setting may exceed. */
const STRIPE_USD_MINIMUM_MINOR = 50;
const STRIPE_USD_MAXIMUM_MINOR = 99_999_999;

/** Environment names, shared by the Bun entry, the Worker entry and the deploy target. */
export const PAYMENT_SETTING_VARIABLES = {
  checkoutMinimumMinor: "TAKOSERVER_STRIPE_CHECKOUT_MINIMUM_MINOR",
  checkoutMaximumMinor: "TAKOSERVER_STRIPE_CHECKOUT_MAXIMUM_MINOR",
  webhookToleranceSeconds: "TAKOSERVER_STRIPE_WEBHOOK_TOLERANCE_SECONDS",
  reconcileLookbackSeconds: "TAKOSERVER_STRIPE_RECONCILE_LOOKBACK_SECONDS",
} as const satisfies Record<keyof PaymentSettings, string>;

const SETTING_BOUNDS: Readonly<
  Record<keyof PaymentSettings, { readonly minimum: number; readonly maximum: number }>
> = {
  checkoutMinimumMinor: { minimum: STRIPE_USD_MINIMUM_MINOR, maximum: STRIPE_USD_MAXIMUM_MINOR },
  checkoutMaximumMinor: { minimum: STRIPE_USD_MINIMUM_MINOR, maximum: STRIPE_USD_MAXIMUM_MINOR },
  webhookToleranceSeconds: { minimum: 1, maximum: 3_600 },
  reconcileLookbackSeconds: { minimum: 3_600, maximum: 30 * 24 * 60 * 60 },
};

export class PaymentSettingsError extends Error {
  constructor(readonly setting: string) {
    super(`${setting} is not a valid payment setting`);
    this.name = "PaymentSettingsError";
  }
}

/**
 * Reads the payment settings from environment text. Blank is unset; anything
 * else must be a whole number inside its bounds, or startup is refused rather
 * than silently charging a different amount than the operator wrote.
 */
export function paymentSettingsFromEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): PaymentSettings {
  const settings: Record<string, number> = {};
  for (const [setting, variable] of Object.entries(PAYMENT_SETTING_VARIABLES)) {
    const raw = environment[variable]?.trim();
    if (!raw) continue;
    if (!/^[0-9]{1,12}$/u.test(raw)) throw new PaymentSettingsError(variable);
    settings[setting] = Number(raw);
  }
  return validatePaymentSettings(settings as PaymentSettings, (setting) => {
    return PAYMENT_SETTING_VARIABLES[setting];
  });
}

/** Checks bounds and the minimum/maximum order; names the offending setting. */
export function validatePaymentSettings(
  settings: PaymentSettings,
  name: (setting: keyof PaymentSettings) => string = (setting) => setting,
): PaymentSettings {
  for (const setting of Object.keys(SETTING_BOUNDS) as (keyof PaymentSettings)[]) {
    const value = settings[setting];
    if (value === undefined) continue;
    const { minimum, maximum } = SETTING_BOUNDS[setting];
    if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
      throw new PaymentSettingsError(name(setting));
    }
  }
  const minimum = settings.checkoutMinimumMinor ?? DEFAULT_CHECKOUT_MINIMUM_MINOR;
  const maximum = settings.checkoutMaximumMinor ?? DEFAULT_CHECKOUT_MAXIMUM_MINOR;
  if (minimum > maximum) {
    throw new PaymentSettingsError(
      name(
        settings.checkoutMinimumMinor === undefined
          ? "checkoutMaximumMinor"
          : "checkoutMinimumMinor",
      ),
    );
  }
  return settings;
}

const MAX_BILLING_RETURN_URL_LENGTH = 2048;

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1";
}

function assertAllowedBillingReturnUrl(parsed: URL, label: string): void {
  const allowedProtocol =
    parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname));
  if (!allowedProtocol || parsed.username || parsed.password) {
    throw new TypeError(`${label} must be an https URL (or loopback http URL) without credentials`);
  }
}

function validateBareOrigin(raw: string, label: string): string {
  if (
    raw.length > MAX_BILLING_RETURN_URL_LENGTH ||
    hasAsciiControlChar(raw) ||
    raw.includes("?") ||
    raw.includes("#")
  ) {
    throw new TypeError(`${label} is invalid`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new TypeError(`${label} is invalid`);
  }
  assertAllowedBillingReturnUrl(parsed, label);
  if (parsed.origin !== raw || parsed.search || parsed.hash) {
    throw new TypeError(`${label} must be a canonical bare origin`);
  }
  return parsed.origin;
}

function validateBillingReturnPageUrl(raw: string, label: string): string {
  if (
    raw.length > MAX_BILLING_RETURN_URL_LENGTH ||
    hasAsciiControlChar(raw) ||
    raw.includes("?") ||
    raw.includes("#")
  ) {
    throw new TypeError(`${label} is invalid`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new TypeError(`${label} is invalid`);
  }
  assertAllowedBillingReturnUrl(parsed, label);
  if (parsed.search || parsed.hash) {
    throw new TypeError(`${label} must not contain a query string or fragment`);
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/u, "");
  return `${parsed.origin}${normalizedPath}`;
}

/**
 * Resolves and strictly validates the billing return page base URL (without
 * query/fragment). Precedence: `consoleOrigin` -> `${origin}/billing`,
 * `billingReturnUrl` -> canonicalized path, `publicOrigin` -> `${origin}/account`.
 * Non-loopback `http:`, credentials, query/hash, and ASCII control characters
 * are rejected with `TypeError`.
 */
export function resolveValidatedBillingReturnBase(options: {
  readonly consoleOrigin?: string | undefined;
  readonly billingReturnUrl?: string | undefined;
  readonly publicOrigin?: string | undefined;
}): string | undefined {
  if (options.consoleOrigin !== undefined && options.consoleOrigin !== "") {
    return `${validateBareOrigin(options.consoleOrigin, "consoleOrigin")}/billing`;
  }
  if (options.billingReturnUrl !== undefined && options.billingReturnUrl !== "") {
    return validateBillingReturnPageUrl(options.billingReturnUrl, "billingReturnUrl");
  }
  if (options.publicOrigin !== undefined && options.publicOrigin !== "") {
    return `${validateBareOrigin(options.publicOrigin, "publicOrigin")}/account`;
  }
  return undefined;
}
