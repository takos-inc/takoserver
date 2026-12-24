const TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;

export type ParsedTimestamp = {
  ms: number;
  canonical: string;
};

/**
 * Parse a strict Takoform v1 RFC 3339 UTC Timestamp (0..3 fractional digits,
 * valid Gregorian calendar date, no :60 leap second).
 * Returns epoch milliseconds and canonical 24-character `.sssZ` form for lexicographic ordering.
 */
export function parseTimestamp(value: unknown): ParsedTimestamp | null {
  if (typeof value !== "string") return null;
  const match = TIMESTAMP_RE.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  const frac = match[7] ? Number(match[7].padEnd(3, "0")) : 0;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, frac);
  const ms = date.getTime();
  if (!Number.isSafeInteger(ms)) return null;
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() + 1 !== month ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second ||
    date.getUTCMilliseconds() !== frac
  )
    return null;
  return { ms, canonical: date.toISOString() };
}
