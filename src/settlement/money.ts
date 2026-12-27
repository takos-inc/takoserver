import { invalid } from "../core/problem.ts";

const SCALE = 100000000n;
const DECIMAL = /^(0|[1-9][0-9]{0,25})(?:\.([0-9]{1,8}))?$/;
export const MAX_CAP = 99999999999999999999999999n;
export function amount(value: string): bigint {
  const match = DECIMAL.exec(value);
  if (!match) invalid();
  return BigInt(match[1] as string) * SCALE + BigInt((match[2] ?? "").padEnd(8, "0") || "0");
}
export function decimal(value: bigint): string {
  if (value < 0n) throw new RangeError("Negative amount");
  const whole = value / SCALE;
  const fraction = (value % SCALE).toString().padStart(8, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}
export function ceilCharge(
  quantity: string,
  unitPrice: string,
  unitQuantity: string,
  precision: number,
): bigint {
  if (!/^(0|[1-9][0-9]{0,17})$/.test(quantity)) invalid();
  return cumulativeCharge(BigInt(quantity), unitPrice, unitQuantity, precision);
}

/** A billing period can include many valid 18-digit readings. Only the
 * internal cumulative counter is wider; each emitted quantity stays bounded. */
export function cumulativeCharge(
  quantity: bigint,
  unitPrice: string,
  unitQuantity: string,
  precision: number,
): bigint {
  if (
    quantity < 0n ||
    quantity >= 10n ** 26n ||
    !/^[1-9][0-9]{0,17}$/.test(unitQuantity) ||
    !Number.isInteger(precision) ||
    precision < 0 ||
    precision > 8
  )
    invalid();
  const factor = 10n ** BigInt(8 - precision);
  const numerator = quantity * amount(unitPrice);
  const denominator = BigInt(unitQuantity) * factor;
  return ((numerator + denominator - 1n) / denominator) * factor;
}
