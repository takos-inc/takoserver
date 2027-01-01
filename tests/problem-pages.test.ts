import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROBLEM_CODES, problemHtml } from "../src/problem-pages.ts";

const options = {
  apiOrigin: "https://api.takoserver.com",
  accountOrigin: "https://account.takoserver.com",
  siteAssets: true,
};
const out = mkdtempSync(join(tmpdir(), "site-"));
afterAll(() => rmSync(out, { recursive: true, force: true }));

test("every problem type that this Host names has a page", () => {
  const transport = readFileSync(new URL("../src/http/transport.ts", import.meta.url), "utf8");
  const named = [...transport.matchAll(/https:\/\/takoserver\.com\/problems\/([a-z-]+)/g)].map(
    (match) => match[1],
  );
  expect(named.length).toBeGreaterThan(0);
  for (const code of named) expect(PROBLEM_CODES as readonly string[]).toContain(code!);
});

test("each page says what happened, what to do and whether data is kept, in both languages", () => {
  for (const code of PROBLEM_CODES) {
    const en = problemHtml(code, "en", options);
    const ja = problemHtml(code, "ja", options);
    expect(en).toContain('<html lang="en">');
    expect(ja).toContain('<html lang="ja">');
    for (const id of ["happened", "action", "data"]) {
      expect(en).toContain(`id="${id}"`);
      expect(ja).toContain(`id="${id}"`);
    }
    expect(en).toContain(
      `<link rel="canonical" href="https://takoserver.com/en/problems/${code}">`,
    );
    expect(ja).toContain(
      `<link rel="canonical" href="https://takoserver.com/ja/problems/${code}">`,
    );
    expect(en).toContain(`href="/ja/problems/${code}"`);
    expect(ja).toContain(`href="/en/problems/${code}"`);
    expect(ja).not.toContain("Skip to content");
    expect(en + ja).not.toContain("undefined");
  }
});

test("the site serves each problem type URL and both languages", () => {
  const built = Bun.spawnSync(["bun", "scripts/build-site.ts", "--out", out], {
    cwd: join(import.meta.dir, ".."),
  });
  expect(built.stderr.toString()).toBe("");
  expect(built.exitCode).toBe(0);
  for (const code of PROBLEM_CODES)
    for (const prefix of ["", "en/", "ja/"])
      for (const file of [`${code}.html`, `${code}/index.html`])
        expect(existsSync(join(out, `${prefix}problems`, file))).toBe(true);
  const typeUrl = readFileSync(join(out, "problems/resource-limit-reached.html"), "utf8");
  // Only the address without a language follows the browser.
  expect(typeUrl).toContain('location.replace("/ja/problems/resource-limit-reached")');
  expect(readFileSync(join(out, "en/problems/resource-limit-reached.html"), "utf8")).not.toContain(
    "location.replace",
  );
});
