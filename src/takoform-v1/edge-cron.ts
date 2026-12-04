const ranges = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 6],
] as const;

/** Validate the five-field UTC expression and, when present, its reported matching minute. */
export function isEdgeCron(value: unknown, matchingMinute?: Date): value is string {
  if (typeof value !== "string" || value.length > 64) return false;
  const parts = value.split(" ");
  if (parts.length !== ranges.length) return false;
  const match = matchingMinute && [
    matchingMinute.getUTCMinutes(),
    matchingMinute.getUTCHours(),
    matchingMinute.getUTCDate(),
    matchingMinute.getUTCMonth() + 1,
    matchingMinute.getUTCDay(),
  ];
  const matches: boolean[] = [];
  for (const [i, [min, max]] of ranges.entries()) {
    const selected = new Set<number>();
    for (const term of (parts[i] ?? "").split(",")) {
      const m = /^(?:(\*)|(0|[1-9]\d*)(?:-(0|[1-9]\d*))?)(?:\/([1-9]\d*))?$/u.exec(term);
      if (!m || (m[4] && !m[1] && !m[3])) return false;
      const lo = m[1] ? min : Number(m[2]);
      const hi = m[1] ? max : Number(m[3] ?? m[2]);
      const step = Number(m[4] ?? 1);
      if (lo < min || hi > max || lo > hi || step > max - min + 1) return false;
      for (let n = lo; n <= hi; n += step) {
        if (selected.has(n)) return false;
        selected.add(n);
      }
    }
    if (match) matches.push(selected.has(match[i] as number));
  }
  if (!match) return true;
  const dayMatches =
    parts[2] === "*" || parts[4] === "*" ? matches[2] && matches[4] : matches[2] || matches[4];
  return Boolean(matches[0] && matches[1] && matches[3] && dayMatches);
}
