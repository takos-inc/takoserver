export const DECIMAL_SCALE = 100_000_000n;
export const MAX_DECIMAL_SCALED = 10n ** 34n - 1n;
export const MAX_ALLOWANCE_SCALED = 10n ** 26n - 1n;

const MAX_FRACTION_DIGITS = 8;

export class MoneyOverflowError extends RangeError {
  constructor(message = "Decimal amount exceeds the supported range") {
    super(message);
    this.name = "MoneyOverflowError";
  }
}

function assertPrecision(precision: number): void {
  if (!Number.isInteger(precision) || precision < 0 || precision > MAX_FRACTION_DIGITS) {
    throw new RangeError("Precision must be an integer from 0 through 8");
  }
}

function assertDecimalScaled(value: bigint, name: string): void {
  if (value < 0n) throw new RangeError(`${name} must be non-negative`);
  if (value > MAX_DECIMAL_SCALED)
    throw new MoneyOverflowError(`${name} exceeds DecimalAmount range`);
}

export function parseDecimalAmount(value: string): bigint {
  if (typeof value !== "string") throw new TypeError("Decimal amount must be a string");
  const match = /^(0|[1-9][0-9]{0,25})(?:\.([0-9]{1,8}))?$/.exec(value);
  const integerPart = match?.[1];
  if (integerPart === undefined) throw new RangeError("Invalid DecimalAmount");
  const fraction = (match?.[2] ?? "").padEnd(MAX_FRACTION_DIGITS, "0");
  return BigInt(integerPart) * DECIMAL_SCALE + BigInt(fraction);
}

export function formatDecimalAmount(scaled: bigint, minFractionDigits = 0): string {
  assertDecimalScaled(scaled, "Decimal amount");
  assertPrecision(minFractionDigits);
  const integer = scaled / DECIMAL_SCALE;
  const fraction = (scaled % DECIMAL_SCALE).toString().padStart(MAX_FRACTION_DIGITS, "0");
  const trimmed = fraction.replace(/0+$/, "");
  const digits = trimmed.padEnd(minFractionDigits, "0");
  return digits.length > 0 ? `${integer}.${digits}` : integer.toString();
}

export function parsePositiveDecimalAmount(value: string): bigint {
  const scaled = parseDecimalAmount(value);
  if (scaled === 0n) throw new RangeError("Decimal amount must be positive");
  return scaled;
}

export function parseAllowanceAmount(value: string): bigint {
  const scaled = parseDecimalAmount(value);
  if (scaled > MAX_ALLOWANCE_SCALED)
    throw new MoneyOverflowError("Allowance amount exceeds the 18-digit integer ceiling");
  return scaled;
}

export function addDecimal(leftScaled: bigint, rightScaled: bigint): bigint {
  assertDecimalScaled(leftScaled, "Left decimal amount");
  assertDecimalScaled(rightScaled, "Right decimal amount");
  const result = leftScaled + rightScaled;
  if (result > MAX_DECIMAL_SCALED) throw new MoneyOverflowError();
  return result;
}

export function subDecimal(leftScaled: bigint, rightScaled: bigint): bigint {
  assertDecimalScaled(leftScaled, "Left decimal amount");
  assertDecimalScaled(rightScaled, "Right decimal amount");
  if (rightScaled > leftScaled)
    throw new MoneyOverflowError("Decimal subtraction would produce a negative amount");
  return leftScaled - rightScaled;
}

export function mulQuantityRateCeil(
  quantity: bigint,
  unitPriceScaled: bigint,
  perUnits: bigint,
  precision: number,
): bigint {
  if (quantity < 0n) throw new RangeError("Quantity must be non-negative");
  assertDecimalScaled(unitPriceScaled, "Unit price");
  if (perUnits <= 0n) throw new RangeError("Unit quantity must be positive");
  assertPrecision(precision);
  if (quantity === 0n || unitPriceScaled === 0n) return 0n;
  const roundingUnit = 10n ** BigInt(MAX_FRACTION_DIGITS - precision);
  const denominator = perUnits * roundingUnit;
  const numerator = quantity * unitPriceScaled;
  const roundedUnits = (numerator + denominator - 1n) / denominator;
  const result = roundedUnits * roundingUnit;
  if (result > MAX_DECIMAL_SCALED) throw new MoneyOverflowError();
  return result;
}

/**
 * Applies a Host or Payment Method tax policy using decimal half-up rounding.
 * The Settlement Profile leaves tax rounding to that policy. `taxRateScaled`
 * uses DECIMAL_SCALE, so 100_000_000n represents 1.0 (100%).
 */
export function computeTaxRounded(
  subtotalScaled: bigint,
  taxRateScaled: bigint,
  precision: number,
): bigint {
  assertDecimalScaled(subtotalScaled, "Tax subtotal");
  assertDecimalScaled(taxRateScaled, "Tax rate");
  assertPrecision(precision);
  const roundingUnit = 10n ** BigInt(MAX_FRACTION_DIGITS - precision);
  const denominator = DECIMAL_SCALE * roundingUnit;
  const numerator = subtotalScaled * taxRateScaled;
  const roundedUnits = (numerator * 2n + denominator) / (denominator * 2n);
  const result = roundedUnits * roundingUnit;
  if (result > MAX_DECIMAL_SCALED)
    throw new MoneyOverflowError("Rounded tax exceeds DecimalAmount range");
  return result;
}

export function isIso4217Currency(value: unknown): value is string {
  return typeof value === "string" && /^[A-Z]{3}$/.test(value);
}
