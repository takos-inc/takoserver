const FIELD = [
  { min: 0, max: 59, stepMax: 60 },
  { min: 0, max: 23, stepMax: 24 },
  { min: 1, max: 31, stepMax: 31 },
  { min: 1, max: 12, stepMax: 12 },
  { min: 0, max: 6, stepMax: 7 },
] as const;

export type CronSchedule = Readonly<{
  source: string;
  fields: readonly ReadonlySet<number>[];
  dayOfMonthStar: boolean;
  dayOfWeekStar: boolean;
}>;

function integer(text: string): number | null {
  if (!/^(?:0|[1-9][0-9]*)$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

function parseField(text: string, index: number): Set<number> | null {
  const bounds = FIELD[index];
  if (!bounds) return null;
  const { min, max, stepMax } = bounds;
  const values = new Set<number>();
  for (const part of text.split(",")) {
    if (!part) return null;
    const halves = part.split("/");
    if (halves.length > 2) return null;
    const base = halves[0];
    if (base === undefined) return null;
    const stepText = halves[1];
    const step = halves.length === 2 && stepText !== undefined ? integer(stepText) : 1;
    if (step === null || step < 1 || step > stepMax) return null;

    let low: number;
    let high: number;
    if (base === "*") {
      low = min;
      high = max;
    } else if (base.includes("-")) {
      if (halves.length > 1 && !/^(?:0|[1-9][0-9]*)-(?:0|[1-9][0-9]*)$/.test(base)) return null;
      const ends = base.split("-");
      if (ends.length !== 2) return null;
      const parsedLow = integer(ends[0] ?? "");
      const parsedHigh = integer(ends[1] ?? "");
      if (parsedLow === null || parsedHigh === null) return null;
      low = parsedLow;
      high = parsedHigh;
      if (low > high) return null;
    } else {
      if (halves.length !== 1) return null;
      const value = integer(base);
      if (value === null) return null;
      low = value;
      high = value;
    }
    if (low < min || high > max) return null;
    for (let value = low; value <= high; value += step) {
      if (values.has(value)) return null;
      values.add(value);
    }
  }
  return values.size ? values : null;
}

/** Parse the frozen WorkerCronTrigger 1.0.0 five-field ASCII grammar. */
export function parseCron(source: string): CronSchedule | null {
  if (
    typeof source !== "string" ||
    source.length < 1 ||
    source.length > 64 ||
    !/^[\x21-\x7e]+(?: [\x21-\x7e]+){4}$/.test(source)
  )
    return null;
  const parts = source.split(" ");
  const fields = parts.map((part, index) => parseField(part, index));
  if (fields.some((field) => field === null)) return null;
  return {
    source,
    fields: fields as Set<number>[],
    dayOfMonthStar: parts[2] === "*",
    dayOfWeekStar: parts[4] === "*",
  };
}

export function cronMatches(schedule: CronSchedule, timestamp: number): boolean {
  if (!Number.isSafeInteger(timestamp) || timestamp < 0 || timestamp % 60_000 !== 0) return false;
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return false;
  const minute = date.getUTCMinutes();
  const hour = date.getUTCHours();
  const day = date.getUTCDate();
  const month = date.getUTCMonth() + 1;
  const weekday = date.getUTCDay();
  const [minutes, hours, monthDays, months, weekdays] = schedule.fields;
  if (!minutes?.has(minute) || !hours?.has(hour) || !months?.has(month) || !monthDays || !weekdays)
    return false;
  const dom = monthDays.has(day);
  const dow = weekdays.has(weekday);
  const dayMatches = schedule.dayOfMonthStar || schedule.dayOfWeekStar ? dom && dow : dom || dow;
  return dayMatches;
}

/** Find the next strictly future match, with an eight-year bounded horizon. */
export function nextCronMatch(expression: string, after: number): number | null {
  const schedule = parseCron(expression);
  if (!schedule || !Number.isFinite(after) || after < 0) return null;
  const start = Math.floor(after / 60_000) * 60_000 + 60_000;
  const end = start + 8 * 366 * 24 * 60 * 60_000;
  for (
    let dayStart = Math.floor(start / 86_400_000) * 86_400_000;
    dayStart <= end;
    dayStart += 86_400_000
  ) {
    const date = new Date(dayStart);
    const [minutes, hours, monthDays, months, weekdays] = schedule.fields;
    if (!months?.has(date.getUTCMonth() + 1) || !monthDays || !weekdays || !hours || !minutes)
      continue;
    const dom = monthDays.has(date.getUTCDate());
    const dow = weekdays.has(date.getUTCDay());
    if (!(schedule.dayOfMonthStar || schedule.dayOfWeekStar ? dom && dow : dom || dow)) continue;
    for (const hour of [...hours].sort((a, b) => a - b)) {
      for (const minute of [...minutes].sort((a, b) => a - b)) {
        const candidate = dayStart + hour * 3_600_000 + minute * 60_000;
        if (candidate >= start && candidate <= end) return candidate;
      }
    }
  }
  return null;
}
