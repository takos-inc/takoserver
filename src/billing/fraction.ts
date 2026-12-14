import { invalid } from "../core/problem.ts";

// Storage and the existing API retain integral millionths. A remainder is
// expressed in hundredths of one micro, never as a floating point amount.
export function atoms(micros: number, submicros = 0): bigint {
  if (
    !Number.isSafeInteger(micros) ||
    micros < 0 ||
    !Number.isSafeInteger(submicros) ||
    submicros < 0 ||
    submicros >= 100
  )
    invalid();
  return BigInt(micros) * 100n + BigInt(submicros);
}

export function split(value: bigint): { micros: number; submicros: number } {
  if (value < 0n || value / 100n > BigInt(Number.MAX_SAFE_INTEGER)) invalid();
  return { micros: Number(value / 100n), submicros: Number(value % 100n) };
}
