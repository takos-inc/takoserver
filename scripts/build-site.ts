import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { faviconSvg, landingHtml, notFoundHtml, privacyHtml, termsHtml } from "../src/site.ts";

/**
 * Builds the static marketing site for https://takoserver.com (Edge Forms 2.0.0).
 *
 *   bun scripts/build-site.ts [--out <dir>] [--api <origin>] [--account <origin>] [--forms <origin>] [--site <origin>]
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
const apiOrigin = value("--api") ?? "https://api.takoserver.com";
const accountOrigin = value("--account") ?? "https://account.takoserver.com";
const formsOrigin = value("--forms") ?? "https://edge.forms.takoform.com";
const siteOrigin = value("--site") ?? "https://takoserver.com";

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

await Bun.write(
  join(outDir, "index.html"),
  landingHtml({
    locale: "en",
    apiOrigin,
    accountOrigin,
    formsOrigin,
    siteOrigin,
    autoLocaleRedirect: true,
  }),
);

for (const locale of ["en", "ja"] as const) {
  const localeDir = join(outDir, locale);
  mkdirSync(localeDir, { recursive: true });
  await Bun.write(
    join(localeDir, "index.html"),
    landingHtml({ locale, apiOrigin, accountOrigin, formsOrigin, siteOrigin }),
  );
}

const docOptions = { apiOrigin, accountOrigin, formsOrigin, siteOrigin };
const terms = termsHtml(docOptions);
await Bun.write(join(outDir, "terms.html"), terms);
mkdirSync(join(outDir, "terms"), { recursive: true });
await Bun.write(join(outDir, "terms", "index.html"), terms);

const privacy = privacyHtml(docOptions);
await Bun.write(join(outDir, "privacy.html"), privacy);
mkdirSync(join(outDir, "privacy"), { recursive: true });
await Bun.write(join(outDir, "privacy", "index.html"), privacy);

await Bun.write(join(outDir, "404.html"), notFoundHtml(docOptions));
await Bun.write(join(outDir, "favicon.svg"), faviconSvg());

const ogSource = join("site", "og.png");
if (existsSync(ogSource)) {
  copyFileSync(ogSource, join(outDir, "og.png"));
}

process.stdout.write(`site built into ${outDir}\n`);
