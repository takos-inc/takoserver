import { copyFileSync, cpSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { landingHtml, notFoundHtml, privacyHtml, termsHtml } from "../src/landing.ts";
import { limitsHtml } from "../src/limits-page.ts";
import { PROBLEM_CODES, problemHtml } from "../src/problem-pages.ts";

/**
 * Builds the static site served at the apex (`takoserver.com`).
 *
 *   bun scripts/build-site.ts [--out <dir>] [--api <origin>] [--account <origin>]
 */

const args = process.argv.slice(2);
const value = (flag: string): string | undefined => {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  const next = args[index + 1];
  if (next === undefined || next.startsWith("--")) {
    process.stderr.write(`${flag} needs a value\n`);
    process.exit(2);
  }
  return next;
};

const outDir = value("--out") ?? "site/dist";
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const commonOptions = {
  apiOrigin: value("--api") ?? "https://api.takoserver.com",
  accountOrigin: value("--account") ?? "https://account.takoserver.com",
  siteAssets: true,
};
const html = landingHtml({ ...commonOptions, locale: "en" });
await Bun.write(join(outDir, "index.html"), html);
copyFileSync("site/og.png", join(outDir, "og.png"));
cpSync(join("site", "fonts"), join(outDir, "fonts"), { recursive: true });
for (const locale of ["ja", "en"] as const) {
  const localeDirectory = join(outDir, locale);
  mkdirSync(localeDirectory, { recursive: true });
  await Bun.write(join(localeDirectory, "index.html"), landingHtml({ ...commonOptions, locale }));
}

const documentOptions = {
  apiOrigin: commonOptions.apiOrigin,
  accountOrigin: commonOptions.accountOrigin,
  siteAssets: true,
};
const terms = termsHtml(documentOptions);
await Bun.write(join(outDir, "terms.html"), terms);
mkdirSync(join(outDir, "terms"), { recursive: true });
await Bun.write(join(outDir, "terms", "index.html"), terms);

const privacy = privacyHtml(documentOptions);
await Bun.write(join(outDir, "privacy.html"), privacy);
mkdirSync(join(outDir, "privacy"), { recursive: true });
await Bun.write(join(outDir, "privacy", "index.html"), privacy);

/** One page in both languages, and at the address without a language. */
const writeLocalized = async (path: string, pages: Record<"" | "en" | "ja", string>) => {
  for (const [locale, page] of Object.entries(pages)) {
    await Bun.write(join(outDir, locale, `${path}.html`), page);
    await Bun.write(join(outDir, locale, path, "index.html"), page);
  }
};
await writeLocalized("limits", {
  "": limitsHtml("en", { ...documentOptions, followBrowser: true }),
  en: limitsHtml("en", documentOptions),
  ja: limitsHtml("ja", documentOptions),
});
for (const code of PROBLEM_CODES)
  await writeLocalized(`problems/${code}`, {
    "": problemHtml(code, "en", { ...documentOptions, typeUrl: true }),
    en: problemHtml(code, "en", documentOptions),
    ja: problemHtml(code, "ja", documentOptions),
  });

await Bun.write(join(outDir, "404.html"), notFoundHtml());

process.stdout.write(`site built into ${outDir}\n`);
