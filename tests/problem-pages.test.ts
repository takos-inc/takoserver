import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIMIT_SECTIONS, PROBLEM_CODES, problemHtml } from "../src/problem-pages.ts";

const options = {
  apiOrigin: "https://api.takoserver.com",
  accountOrigin: "https://account.takoserver.com",
  siteAssets: true,
};
const out = mkdtempSync(join(tmpdir(), "site-"));
afterAll(() => rmSync(out, { recursive: true, force: true }));

/** Codes of Takoserver Cloud that need a page. Sources in the hosted service: src/storage-gate.ts,
 * src/edge-v2/hosted/keyed-capacity.ts, src/organization-hold.ts, src/edge-v2/hosted/storage-wire.ts. */
const HOSTED_CODES = [
  "storage-busy",
  "storage-capacity-exceeded",
  "organization-suspended",
  "queue-backlog-limit",
  "failed-statement-limit",
  "unproven-run-limit",
  "actor-app-stopped",
] as const;
/** Codes of Takoform that no correction of the request solves. Their type URL
 * leads to Takoform. Our pages say what to do in Takoserver Cloud. */
const TAKOFORM_CODES = [
  "payment-required",
  "payment-failed",
  "offering-changed",
  "allowance-exhausted",
  "rate-limited",
  "resource-busy",
  "temporarily-unavailable",
] as const;

test("every problem type that is named has a page", () => {
  const src = new URL("../src/", import.meta.url).pathname;
  const named = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .flatMap((file) => [
      ...readFileSync(join(src, file), "utf8").matchAll(
        /https:\/\/takoserver\.com\/problems\/([a-z-]+)/g,
      ),
    ])
    .map((match) => match[1] as string);
  expect(named.length).toBeGreaterThan(0);
  for (const code of [...named, ...HOSTED_CODES, ...TAKOFORM_CODES])
    expect(PROBLEM_CODES as readonly string[]).toContain(code);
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
  expect(typeUrl).toContain('location.replace("/ja/problems/resource-limit-reached"');
  expect(readFileSync(join(out, "en/problems/resource-limit-reached.html"), "utf8")).not.toContain(
    "location.replace",
  );
  for (const prefix of ["", "en/", "ja/"])
    for (const file of ["limits.html", "limits/index.html"])
      expect(existsSync(join(out, prefix, file))).toBe(true);
  expect(readFileSync(join(out, "limits.html"), "utf8")).toContain('location.replace("/ja/limits"');
});

test("each link of the site leads to a page and a part that exist", () => {
  const files = readdirSync(out, { recursive: true, encoding: "utf8" }).filter((file) =>
    file.endsWith(".html"),
  );
  expect(files.length).toBeGreaterThan(PROBLEM_CODES.length * 6);
  const read = (file: string) => readFileSync(join(out, file), "utf8");
  for (const file of files) {
    for (const [, href] of read(file).matchAll(/ (?:href|data-locale-href-[a-z]+)="([^"]+)"/g)) {
      const url = new URL(href as string, `https://takoserver.com/${file}`);
      if (url.origin !== "https://takoserver.com" || url.protocol === "mailto:") continue;
      const path = url.pathname.slice(1);
      const target = [path, `${path}.html`, join(path, "index.html")].find(
        (name) => /\.[a-z0-9]+$/.test(name) && existsSync(join(out, name)),
      );
      expect(target, `${file} links to ${href}`).toBeDefined();
      if (url.hash && target)
        expect(read(target), `${file} links to ${href}`).toContain(`id="${url.hash.slice(1)}"`);
    }
  }
  for (const locale of ["en", "ja"]) {
    const limits = read(`${locale}/limits.html`);
    for (const [code, part] of Object.entries(LIMIT_SECTIONS)) {
      expect(read(`${locale}/problems/${code}.html`)).toContain(`href="/${locale}/limits#${part}"`);
      // The cause without a limit of its own is not in the list.
      if (!["allowance-exhausted", "payment-failed"].includes(code))
        expect(limits).toContain(`href="/${locale}/problems/${code}"`);
    }
    for (const page of [`${locale}/index.html`, `${locale}/problems/rate-limited.html`])
      expect(read(page)).toContain(`href="/${locale}/limits"`);
  }
});
