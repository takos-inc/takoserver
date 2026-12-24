import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { landingHtml, privacyHtml, termsHtml } from "../src/site.ts";

test("Edge v2 landing page advertises all 11 Forms, accurate API/account origins, and no v1/console links", () => {
  const en = landingHtml({ locale: "en", autoLocaleRedirect: true });
  const ja = landingHtml({ locale: "ja" });

  for (const html of [en, ja]) {
    expect(html).toContain("Takoform Edge Forms 2.0.0");
    expect(html).toContain("https://api.takoserver.com");
    expect(html).toContain("https://account.takoserver.com/account");
    expect(html).toContain("https://edge.forms.takoform.com");
    expect(html).toContain("registry.opentofu.org/takos-inc/edge");
    expect(html).toContain("prefers-color-scheme: dark");
    expect(html).toContain("#f38020");
    expect(html).not.toContain("console.takoserver.com");
    expect(html).not.toContain("18 active Forms");
    expect(html).not.toContain("takoform.com/v1");
    for (const formName of [
      "Worker",
      "SQLiteDatabase",
      "SQLiteMigration",
      "KVNamespace",
      "ObjectBucket",
      "Queue",
      "QueueConsumer",
      "CronTrigger",
      "ActorNamespace",
      "Container",
      "CustomDomain",
    ]) {
      expect(html).toContain(formName);
    }
  }
  expect(en).toContain("navigator.languages");
  expect(ja).toContain('lang="ja"');
  expect(ja).not.toContain("location.replace");
});

test("terms and privacy pages reflect Edge v2 and exclude retired console links", () => {
  for (const html of [termsHtml(), privacyHtml()]) {
    expect(html).toContain("https://account.takoserver.com");
    expect(html).not.toContain("console.takoserver.com");
    expect(html).not.toContain("18 active Forms");
    expect(html).not.toContain("takoform.com/v1");
  }
});

test("build-site emits root, en, ja, terms, privacy, 404, and favicon", () => {
  const outDir = mkdtempSync(join(tmpdir(), "takoserver-site-test-"));
  try {
    execFileSync("bun", ["scripts/build-site.ts", "--out", outDir], { stdio: "pipe" });
    for (const rel of [
      "index.html",
      "en/index.html",
      "ja/index.html",
      "terms.html",
      "terms/index.html",
      "privacy.html",
      "privacy/index.html",
      "404.html",
      "favicon.svg",
    ]) {
      expect(existsSync(join(outDir, rel))).toBe(true);
    }
    expect(readFileSync(join(outDir, "index.html"), "utf8")).toContain("Takoserver");
    expect(readFileSync(join(outDir, "ja/index.html"), "utf8")).toContain("11 リソース");
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});
