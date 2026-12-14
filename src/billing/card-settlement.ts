import { object } from "../core/json.ts";
import { invalid } from "../core/problem.ts";
import { decimal } from "../settlement/money.ts";
import { atoms } from "./fraction.ts";
import { wholeCents, type ThresholdTerms } from "./rates.ts";

// One cent expressed in the same 10^-8 USD units as the meter ledger.
// Usage, admission limits and Settlement receipts always retain that precision.
const cent = 1_000_000n;
export type CardAdjustment = {
  minimumMicros: number;
  thresholdMicros: number;
  final: boolean;
  subcent: string;
  belowMinimum: string;
};

export function cardUsageDue(due: bigint, terms: ThresholdTerms, final: boolean): bigint {
  if (due < 0n || due >= atoms(terms.thresholdMicros)) invalid();
  if (terms.cardMinimumMicros === undefined) return due;
  const payable = due - (due % cent);
  return final && payable < atoms(terms.cardMinimumMicros) ? 0n : payable;
}

// Derive the only allowed reduction from the whole period, independently
// of the number of transfers, reservation releases, apps and cancellations.
export function cardClosing(
  usage: bigint,
  minimumMicros: number,
  thresholdMicros: number,
  final: boolean,
): { adjustment: CardAdjustment; waived: bigint } {
  if (
    usage < 0n ||
    !wholeCents(minimumMicros) ||
    !wholeCents(thresholdMicros) ||
    minimumMicros > thresholdMicros
  )
    invalid();
  const subcent = usage % cent;
  const tail = (usage % atoms(thresholdMicros)) - subcent;
  const below = final && tail < atoms(minimumMicros) ? tail : 0n;
  return {
    adjustment: {
      minimumMicros,
      thresholdMicros,
      final,
      subcent: decimal(subcent),
      belowMinimum: decimal(below),
    },
    waived: subcent + below,
  };
}

export function validCardStatement(
  value: Record<string, unknown>,
  baseMicros: number,
  usage: bigint,
  total: bigint,
): boolean {
  const gross = atoms(baseMicros) + usage;
  if (!Object.hasOwn(value, "cardAdjustment")) return total === gross;
  const v = value.cardAdjustment;
  if (
    !object(v) ||
    Object.keys(v).length !== 5 ||
    !wholeCents(baseMicros) ||
    !wholeCents(v.minimumMicros) ||
    !wholeCents(v.thresholdMicros) ||
    v.minimumMicros > baseMicros ||
    v.minimumMicros > v.thresholdMicros ||
    typeof v.final !== "boolean" ||
    usage < 0n
  )
    return false;
  const { adjustment, waived } = cardClosing(usage, v.minimumMicros, v.thresholdMicros, v.final);
  return (
    v.subcent === adjustment.subcent &&
    v.belowMinimum === adjustment.belowMinimum &&
    total === gross - waived
  );
}
