import { scan, type Transaction } from "../storage/transaction.ts";
import { Problem } from "./problem.ts";
import { count, type RecordState } from "./records.ts";

/** A lower limit for some Forms, within the Host's limit for all resources.
 * `label` is the plural name that the customer reads, such as "Workers". */
export type ResourceLimit = {
  readonly label: string;
  readonly forms: readonly string[];
  readonly limit: number;
};

const positive = (value: number) => Number.isSafeInteger(value) && value > 0;
const PAGE = 128;

export function validCapacity(capacity: number, limits: readonly ResourceLimit[]): boolean {
  return (
    positive(capacity) &&
    limits.every(
      ({ label, forms, limit }) => label.trim().length > 0 && forms.length > 0 && positive(limit),
    )
  );
}

/** Time does not lift this limit, so it must not look like a rate limit:
 * clients retry 429. The Core registry has no type for it. */
export function resourceLimitReached(label: string, used: number, limit: number): Problem {
  return new Problem(
    409,
    "resource-limit-reached",
    undefined,
    `This account has reached its limit: ${used} of ${limit} ${label} are in use. ` +
      "Nothing was created. Delete what you no longer use, then try again.",
  );
}

/** Refuse a create that does not fit. Call it in the accepting transaction.
 * Failed and unfinished resources count until they are deleted. */
export function* admitResource(
  form: string,
  capacity: number,
  limits: readonly ResourceLimit[],
): Transaction<number> {
  const live = yield* count();
  if (live >= capacity) throw resourceLimitReached("resources", live, capacity);
  const own = limits.filter(({ forms }) => forms.includes(form));
  if (!own.length) return live;
  // Counted from the resources, so an older account needs no new counter.
  const used = own.map(() => 0);
  let after: string | null = null;
  do {
    const page: { key: string; value: RecordState }[] = yield* scan<RecordState>(
      "resource",
      "",
      after,
      PAGE,
    );
    for (const { value } of page)
      for (const [i, { forms }] of own.entries())
        if (forms.includes(value.resource.form)) used[i] = (used[i] ?? 0) + 1;
    after = page.length === PAGE ? (page.at(-1)?.key ?? null) : null;
  } while (after !== null);
  for (const [i, { label, limit }] of own.entries()) {
    const current = used[i] ?? 0;
    if (current >= limit) throw resourceLimitReached(label, current, limit);
  }
  return live;
}
