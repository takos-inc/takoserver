import { describe, expect, test } from "bun:test";
import { landingHtml, notFoundHtml, privacyHtml, termsHtml } from "../src/landing.ts";

const OUTDATED_PATTERNS = [
  "edge_module_worker",
  "~> 1.0",
  "~&gt; 1.0",
  "$1.50",
  "console.takoserver.com",
  "Open Console",
  "Workflows",
  "Edge Forms 1.0.0",
  "self-host-docker.md",
  "api.takoserver.com/account",
  "api.takoserver.com/takoform/v1/offerings",
  "/payment-methods/org-wallet/1.0.0",
  "SECURITY.md",
] as const;

describe("takoserver.com landing & legal pages", () => {
  test("preserves exact original visual design tokens and structure", () => {
    const html = landingHtml({
      locale: "en",
      apiOrigin: "https://api.takoserver.com",
      accountOrigin: "https://account.takoserver.com",
      siteAssets: true,
    });
    expect(html).toContain("#b0301f");
    expect(html).toContain("#e45c46");
    expect(html).toContain("Bricolage Grotesque");
    expect(html).toContain('shape-rendering="crispEdges"');
    expect(html).toContain('class="hero-title"');
    expect(html).toContain("width: min(1160px, calc(100% - 80px));");
    expect(html).toContain("background: var(--surface-0);");
  });

  test("renders accurate Edge Forms 2.0.0 content and links in EN, JA, Terms, and Privacy", () => {
    const options = {
      apiOrigin: "https://api.takoserver.com",
      accountOrigin: "https://account.takoserver.com",
      siteAssets: true,
    };
    const en = landingHtml({ ...options, locale: "en" });
    const ja = landingHtml({ ...options, locale: "ja" });
    const terms = termsHtml(options);
    const privacy = privacyHtml(options);
    const missing = notFoundHtml();

    for (const doc of [en, ja, terms, privacy]) {
      expect(doc).toContain("https://account.takoserver.com/account");
      expect(doc).toContain("Edge Forms 2.0.0");
      for (const forbidden of OUTDATED_PATTERNS) {
        expect(doc).not.toContain(forbidden);
      }
    }

    expect(en).toContain("~&gt; 2.0");
    expect(en).toContain('resource "edge_worker" "app"');
    expect(en).toContain('resource "edge_sqlite_database" "db"');
    // Takoserver Cloud offers neither of these yet. See /limits.
    for (const early of ["Containers", "custom domains"]) expect(en).not.toContain(early);
    for (const early of ["コンテナ", "ドメイン"]) expect(ja).not.toContain(early);
    expect(ja).toContain("アカウントを開く");
    expect(terms).toContain("taxMode: &quot;inclusive&quot;");
    expect(terms).toContain("https://payments.takoserver.com/card");
    expect(privacy).toContain("Fly.io");
    expect(missing).toContain("#b0301f");
  });
});
