import { copyFileSync, cpSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  landingHtml,
  notFoundHtml,
  orgWalletPaymentMethodHtml,
  privacyHtml,
  termsHtml,
} from "../src/landing.ts";

/**
 * Builds the site served at the apex.
 *
 * The same page the API answers at its own root, as files a static host can
 * serve. One page rather than two written twice: a landing page that drifts
 * from the one the API serves is a landing page that describes a different
 * product.
 *
 *   bun scripts/build-site.ts [--out <dir>] [--console <origin>] [--api <origin>]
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
  consoleOrigin: value("--console") ?? null,
  apiOrigin: value("--api") ?? null,
  siteAssets: true,
};
const html = landingHtml({ ...commonOptions, locale: "en" });
await Bun.write(join(outDir, "index.html"), html);
// The social card: rendered from the committed site/og.svg and carried as a
// plain file because Pages serves the whole output directory.
copyFileSync("site/og.png", join(outDir, "og.png"));
// The display font (with its licence); the Host API root renders without it.
cpSync(join("site", "fonts"), join(outDir, "fonts"), { recursive: true });
for (const locale of ["ja", "en"] as const) {
  const localeDirectory = join(outDir, locale);
  mkdirSync(localeDirectory, { recursive: true });
  await Bun.write(join(localeDirectory, "index.html"), landingHtml({ ...commonOptions, locale }));
}

// Emit both `<path>.html` and `<path>/index.html` so Cloudflare Pages answers
// both exact extensionless URLs (including dotted versions like `1.0.0`) and
// trailing-slash URLs directly with HTTP 200 and zero redirect hops.
const documentOptions = { apiOrigin: commonOptions.apiOrigin, siteAssets: true };
const terms = termsHtml(documentOptions);
await Bun.write(join(outDir, "terms.html"), terms);
mkdirSync(join(outDir, "terms"), { recursive: true });
await Bun.write(join(outDir, "terms", "index.html"), terms);

const privacy = privacyHtml(documentOptions);
await Bun.write(join(outDir, "privacy.html"), privacy);
mkdirSync(join(outDir, "privacy"), { recursive: true });
await Bun.write(join(outDir, "privacy", "index.html"), privacy);

const orgWalletSpec = orgWalletPaymentMethodHtml(documentOptions);
const orgWalletDir = join(outDir, "payment-methods", "org-wallet", "1.0.0");
mkdirSync(orgWalletDir, { recursive: true });
await Bun.write(join(outDir, "payment-methods", "org-wallet", "1.0.0.html"), orgWalletSpec);
await Bun.write(join(orgWalletDir, "index.html"), orgWalletSpec);

await Bun.write(join(outDir, "404.html"), notFoundHtml());

process.stdout.write(`site built into ${outDir}\n`);
