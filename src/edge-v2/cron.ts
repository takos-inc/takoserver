const CRON_NUM_RE = /^[0-9]+$/;
/** Longer than an expression that lists every value of every field. */
const MAX_CRON_LENGTH = 512;

const CRON_RANGES: readonly {
  readonly min: number;
  readonly max: number;
  readonly names?: Readonly<Record<string, number>>;
}[] = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  {
    min: 1,
    max: 12,
    names: {
      JAN: 1,
      FEB: 2,
      MAR: 3,
      APR: 4,
      MAY: 5,
      JUN: 6,
      JUL: 7,
      AUG: 8,
      SEP: 9,
      OCT: 10,
      NOV: 11,
      DEC: 12,
    },
  },
  {
    min: 0,
    max: 6,
    names: {
      SUN: 0,
      MON: 1,
      TUE: 2,
      WED: 3,
      THU: 4,
      FRI: 5,
      SAT: 6,
    },
  },
];

export interface ParsedEdgeCron {
  readonly expression: string;
  readonly fields: readonly [
    readonly boolean[],
    readonly boolean[],
    readonly boolean[],
    readonly boolean[],
    readonly boolean[],
  ];
  readonly domWildcard: boolean;
  readonly dowWildcard: boolean;
}

function parseCronAtom(token: string, fieldIndex: number): number | null {
  const spec = CRON_RANGES[fieldIndex];
  if (!spec) return null;
  const name = token.toUpperCase();
  if (spec.names && Object.hasOwn(spec.names, name)) return spec.names[name] ?? null;
  if (!CRON_NUM_RE.test(token)) return null;
  const value = Number(token);
  if (!Number.isSafeInteger(value) || value < spec.min || value > spec.max) return null;
  return value;
}

/**
 * Parse a 5-field UTC Vixie cron expression for CronTrigger/2.0.0:
 * minute (0-59), hour (0-23), day-of-month (1-31), month (1-12 or JAN-DEC),
 * day-of-week (0-6 or SUN-SAT), separated by single ASCII spaces.
 * As in Vixie cron, names have no case, values may repeat or have leading zeros,
 * and `5/10` means from 5 to the end of the field in steps of 10.
 * Rejects @ aliases, L, W, #, ? and 7 for Sunday.
 */
export function parseEdgeCron(expression: string): ParsedEdgeCron | null {
  if (expression.length === 0 || expression.length > MAX_CRON_LENGTH) return null;
  const parts = expression.split(" ");
  if (parts.length !== 5) return null;

  const fields: boolean[][] = [];
  for (let i = 0; i < 5; i += 1) {
    const field = parts[i];
    const spec = CRON_RANGES[i];
    if (!field || !spec) return null;
    const selected = new Array<boolean>(spec.max + 1).fill(false);

    for (const term of field.split(",")) {
      if (!term) return null;
      const slashIdx = term.indexOf("/");
      const hasStep = slashIdx !== -1;
      const base = hasStep ? term.slice(0, slashIdx) : term;
      const stepStr = hasStep ? term.slice(slashIdx + 1) : "";
      if (hasStep && !CRON_NUM_RE.test(stepStr)) return null;
      const step = hasStep ? Number(stepStr) : 1;
      if (!Number.isSafeInteger(step) || step < 1 || step > spec.max - spec.min + 1) return null;

      let lo: number;
      let hi: number;
      if (base === "*") {
        lo = spec.min;
        hi = spec.max;
      } else {
        const dashIdx = base.indexOf("-");
        if (dashIdx !== -1) {
          const left = base.slice(0, dashIdx);
          const right = base.slice(dashIdx + 1);
          if (right.includes("-")) return null;
          const parsedLeft = parseCronAtom(left, i);
          const parsedRight = parseCronAtom(right, i);
          if (parsedLeft === null || parsedRight === null || parsedLeft > parsedRight) return null;
          lo = parsedLeft;
          hi = parsedRight;
        } else {
          const parsed = parseCronAtom(base, i);
          if (parsed === null) return null;
          lo = parsed;
          hi = hasStep ? spec.max : parsed;
        }
      }

      for (let n = lo; n <= hi; n += step) selected[n] = true;
    }
    fields.push(selected);
  }

  return {
    expression,
    fields: fields as unknown as ParsedEdgeCron["fields"],
    domWildcard: parts[2] === "*",
    dowWildcard: parts[4] === "*",
  };
}

export function isValidEdgeCron(expression: string): boolean {
  return parseEdgeCron(expression) !== null;
}

/** Evaluates Vixie cron union semantics in UTC at the given Date or epoch ms. */
export function matchesEdgeCron(cron: string | ParsedEdgeCron, at: Date | number): boolean {
  const parsed = typeof cron === "string" ? parseEdgeCron(cron) : cron;
  if (!parsed) return false;
  const d = typeof at === "number" ? new Date(at) : at;
  if (Number.isNaN(d.getTime())) return false;
  const minute = d.getUTCMinutes();
  const hour = d.getUTCHours();
  const dom = d.getUTCDate();
  const month = d.getUTCMonth() + 1;
  const dow = d.getUTCDay();

  if (!parsed.fields[0][minute] || !parsed.fields[1][hour] || !parsed.fields[3][month]) {
    return false;
  }
  const domMatch = Boolean(parsed.fields[2][dom]);
  const dowMatch = Boolean(parsed.fields[4][dow]);
  if (!parsed.domWildcard && !parsed.dowWildcard) return domMatch || dowMatch;
  return domMatch && dowMatch;
}

/** Returns the next matching UTC minute boundary strictly after `afterMs`, or null within 5 years. */
export function nextEdgeCronTick(cron: string | ParsedEdgeCron, afterMs: number): number | null {
  const parsed = typeof cron === "string" ? parseEdgeCron(cron) : cron;
  if (!parsed || !Number.isFinite(afterMs)) return null;
  const start = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  const limit = start + 5 * 366 * 24 * 60 * 60_000;
  const cursor = new Date(start);

  while (cursor.getTime() <= limit) {
    const month = cursor.getUTCMonth() + 1;
    if (!parsed.fields[3][month]) {
      cursor.setUTCMonth(cursor.getUTCMonth() + 1, 1);
      cursor.setUTCHours(0, 0, 0, 0);
      continue;
    }
    const dom = cursor.getUTCDate();
    const dow = cursor.getUTCDay();
    const domMatch = Boolean(parsed.fields[2][dom]);
    const dowMatch = Boolean(parsed.fields[4][dow]);
    const dayOk =
      !parsed.domWildcard && !parsed.dowWildcard ? domMatch || dowMatch : domMatch && dowMatch;
    if (!dayOk) {
      cursor.setUTCDate(cursor.getUTCDate() + 1);
      cursor.setUTCHours(0, 0, 0, 0);
      continue;
    }
    const hour = cursor.getUTCHours();
    if (!parsed.fields[1][hour]) {
      cursor.setUTCHours(cursor.getUTCHours() + 1, 0, 0, 0);
      continue;
    }
    const minute = cursor.getUTCMinutes();
    if (!parsed.fields[0][minute]) {
      cursor.setUTCMinutes(minute + 1, 0, 0);
      continue;
    }
    return cursor.getTime();
  }
  return null;
}
