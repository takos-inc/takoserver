import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EDGE_FORM_URLS } from "../src/takoform-v1/edge-catalog.ts";

function edgeFormLabel(url: string): string {
  const match = /^https:\/\/edge\.forms\.takoform\.com\/forms\/([^/]+)\/([^/]+)\/$/u.exec(url);
  if (!match) throw new TypeError(`unexpected Edge Form URL ${url}`);
  return `${match[1]} ${match[2]}`;
}

const ALL_18_EDGE_FORMS = Object.values(EDGE_FORM_URLS).map(edgeFormLabel);

const STALE_OR_JARGON_STRINGS = [
  "Host API v2",
  "forms.takoform.com/v2",
  "No released Takoform client",
  "Use the console",
  "console.takoserver.example",
  "console.takoserver.com",
  "/.well-known/takoform/v2",
  "Takoserver Console",
  "コンソールを使う",
  "コンソールを用意する",
  "stripe-checkout",
  "protocol-strip",
  "クラウド Host",
  "GET /takoform/v1/forms",
  "GET /takoform/v1/offerings",
  "前払い USD ウォレット",
] as const;

describe("Takoserver public site build", () => {
  test("publishes clean Takoform-native PaaS Japanese and English static output without retired console assets", () => {
    const root = mkdtempSync(join(tmpdir(), "takoserver-site-build-"));
    try {
      const result = Bun.spawnSync({
        cmd: [
          process.execPath,
          "scripts/build-site.ts",
          "--out",
          root,
          "--console",
          "https://console.takoserver.example",
          "--api",
          "https://api.takoserver.example",
        ],
        cwd: join(import.meta.dir, ".."),
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.exitCode).toBe(0);
      const rootHtml = readFileSync(join(root, "index.html"), "utf8");
      const japaneseHtml = readFileSync(join(root, "ja", "index.html"), "utf8");
      const notFound = readFileSync(join(root, "404.html"), "utf8");

      expect(readFileSync(join(root, "en", "index.html"), "utf8")).toBe(rootHtml);
      expect(japaneseHtml).not.toBe(rootHtml);
      expect(notFound).toContain("<title>404 | Takoserver</title>");

      const termsFlat = readFileSync(join(root, "terms.html"), "utf8");
      const termsDir = readFileSync(join(root, "terms", "index.html"), "utf8");
      expect(termsFlat).toBe(termsDir);
      expect(termsFlat).not.toContain("<script");
      expect(termsFlat).toContain('<link rel="canonical" href="https://takoserver.com/terms">');
      expect(termsFlat).toContain('href="https://api.takoserver.example/account"');
      expect(termsFlat).toContain("Takos Inc.");
      expect(termsFlat).toContain("credit_only");
      expect(termsFlat).toContain("86400");

      const privacyFlat = readFileSync(join(root, "privacy.html"), "utf8");
      const privacyDir = readFileSync(join(root, "privacy", "index.html"), "utf8");
      expect(privacyFlat).toBe(privacyDir);
      expect(privacyFlat).not.toContain("<script");
      expect(privacyFlat).toContain('<link rel="canonical" href="https://takoserver.com/privacy">');
      expect(privacyFlat).toContain("Takos Inc.");
      expect(privacyFlat).toContain("Cloudflare");
      expect(privacyFlat).toContain("support@takos.jp");

      const walletFlat = readFileSync(
        join(root, "payment-methods", "org-wallet", "1.0.0.html"),
        "utf8",
      );
      const walletDir = readFileSync(
        join(root, "payment-methods", "org-wallet", "1.0.0", "index.html"),
        "utf8",
      );
      expect(walletFlat).toBe(walletDir);
      expect(walletFlat).not.toContain("<script");
      expect(walletFlat).toContain(
        '<link rel="canonical" href="https://takoserver.com/payment-methods/org-wallet/1.0.0">',
      );
      expect(walletFlat).toContain("https://takoserver.com/payment-methods/org-wallet/1.0.0");
      expect(walletFlat).toContain('href="https://api.takoserver.example/account"');

      for (const asset of ["og.png", "fonts/bricolage-grotesque-latin.woff2", "fonts/OFL.txt"]) {
        expect(readFileSync(join(root, asset))).toEqual(
          readFileSync(join(import.meta.dir, "..", "site", asset)),
        );
      }
      expect(existsSync(join(root, "screens"))).toBe(false);

      expect(ALL_18_EDGE_FORMS).toHaveLength(18);
      for (const html of [rootHtml, japaneseHtml]) {
        expect(html).toContain('<div class="hero-title">');
        expect(html).toContain("https://github.com/takos-inc/takoserver");
        expect(html).toContain('href="#deploy"');
        expect(html).toContain('href="/terms"');
        expect(html).not.toContain("/account/signin");
        for (const form of ALL_18_EDGE_FORMS) {
          expect(html).not.toContain(form);
        }
        for (const forbidden of STALE_OR_JARGON_STRINGS) {
          expect(html).not.toContain(forbidden);
        }
      }

      expect(rootHtml).toContain("The open-source Takoform-native PaaS.");
      expect(japaneseHtml).toContain('<html lang="ja">');
      expect(japaneseHtml).toContain("オープンソースの Takoform ネイティブ PaaS。");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("builds cleanly with default flags (public site assets)", () => {
    const root = mkdtempSync(join(tmpdir(), "takoserver-site-default-"));
    try {
      const result = Bun.spawnSync({
        cmd: [process.execPath, "scripts/build-site.ts", "--out", root],
        cwd: join(import.meta.dir, ".."),
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.exitCode).toBe(0);
      const html = readFileSync(join(root, "index.html"), "utf8");
      expect(html).toContain('<link rel="canonical" href="https://takoserver.com/">');
      expect(html).not.toContain('<section class="here"');
      expect(html).not.toContain("/account/signin");
      expect(html).toContain('href="https://api.takoserver.com/account"');
      expect(html).toContain("Open Console / Sign in");
      expect(html).toContain('href="#deploy"');
      expect(html).toContain('href="/terms"');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
