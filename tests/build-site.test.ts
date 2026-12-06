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

const STALE_STRINGS = [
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
] as const;

describe("Takoserver public site build", () => {
  test("publishes clean Takoform v1 Japanese and English static output without retired console assets", () => {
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
      expect(termsFlat).toContain("credit_only");
      expect(termsFlat).toContain("86400");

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
      // Retired Console SPA screenshots are no longer copied into the published static output.
      expect(existsSync(join(root, "screens"))).toBe(false);

      expect(ALL_18_EDGE_FORMS).toHaveLength(18);
      for (const html of [rootHtml, japaneseHtml]) {
        expect(html).toContain("takoform.com/v1");
        expect(html).toContain("registry.terraform.io/tako0614/takoform");
        expect(html).toContain("https://api.takoserver.example/account");
        expect(html).toContain("https://api.takoserver.example/account/signin");
        expect(html).toContain("https://api.takoserver.example/.well-known/takoform");
        expect(html).toContain("https://api.takoserver.example/takoform/v1/forms");
        expect(html).toContain("https://api.takoserver.example/takoform/v1/offerings");
        for (const form of ALL_18_EDGE_FORMS) {
          expect(html).toContain(`<code>${form}</code>`);
        }
        for (const stale of STALE_STRINGS) {
          expect(html).not.toContain(stale);
        }
      }

      expect(japaneseHtml).toContain('<html lang="ja">');
      expect(japaneseHtml).toContain("Takoform v1で動かす、\nロックインのないエッジクラウド。");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("builds cleanly with default flags (same-origin /account links and public site assets)", () => {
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
      expect(html).toContain('href="/account"');
      expect(html).toContain('href="/account/signin"');
      expect(html).toContain('href="/.well-known/takoform"');
      expect(html).toContain('href="/takoform/v1/forms"');
      expect(html).toContain('href="/takoform/v1/offerings"');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
