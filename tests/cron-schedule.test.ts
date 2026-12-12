import { expect, test } from "bun:test";
import { cronMatches, nextCronMatch, parseCron } from "../src/edge/cron-schedule.ts";

function compile(source: string) {
  const result = parseCron(source);
  if (!result) throw new Error(`Invalid test cron: ${source}`);
  return result;
}

test("strict parser accepts ranges, lists and steps while rejecting extensions and overlaps", () => {
  for (const value of ["*/5 * * * *", "0 9 * * 1-5", "1,3,5 0 1 1 *", "0 0 29 2 *"])
    expect(parseCron(value)).not.toBeNull();
  for (const value of [
    " 0 * * * *",
    "0  * * * *",
    "0 * * * * ",
    "00 * * * *",
    "5/10 * * * *",
    "1-5/0 * * * *",
    "1-5,3 * * * *",
    "*/2,4 * * * *",
    "* * * * 7",
    "@hourly",
    "0 0 1 JAN *",
    "0 0 1 1 * *",
  ])
    expect(parseCron(value)).toBeNull();
});

test("UTC matching applies Vixie day OR, real calendar dates, and minute boundaries", () => {
  const monday = Date.UTC(2026, 11, 7, 9, 0);
  const tuesday = Date.UTC(2026, 11, 8, 9, 0);
  expect(cronMatches(compile("0 9 1 * 1"), monday)).toBe(true);
  expect(cronMatches(compile("0 9 1 * 1"), tuesday)).toBe(false);
  expect(cronMatches(compile("0 9 8 * 1"), tuesday)).toBe(true);
  expect(cronMatches(compile("0 9 8 * *"), tuesday)).toBe(true);
  expect(cronMatches(compile("0 9 * * 2"), tuesday)).toBe(true);
  expect(cronMatches(compile("1 9 * * *"), tuesday)).toBe(false);
  expect(cronMatches(compile("0 0 31 2 *"), Date.UTC(2026, 1, 28))).toBe(false);
});

test("next matching time is future-only, leap-aware and bounded", () => {
  const after = Date.UTC(2024, 0, 1, 0, 0);
  expect(nextCronMatch("0 0 29 2 *", after)).toBe(Date.UTC(2024, 1, 29));
  expect(nextCronMatch("0 0 31 2 *", after)).toBeNull();
  expect(nextCronMatch("* * * * *", Date.UTC(2024, 0, 1, 0, 0))).toBe(Date.UTC(2024, 0, 1, 0, 1));
  expect(nextCronMatch("30,5 * * * *", Date.UTC(2024, 0, 1, 0, 0))).toBe(
    Date.UTC(2024, 0, 1, 0, 5),
  );
});
