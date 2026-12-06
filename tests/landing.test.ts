import { describe, expect, test } from "bun:test";
import {
  landingHtml,
  notFoundHtml,
  orgWalletPaymentMethodHtml,
  termsHtml,
} from "../src/landing.ts";
import { EDGE_FORM_URLS } from "../src/takoform-v1/edge-catalog.ts";

/** "ModuleWorker 1.0.0" for each exact Edge Form URL in the canonical v1 catalog. */
function formLabel(url: string): string {
  const match = /^https:\/\/edge\.forms\.takoform\.com\/forms\/([^/]+)\/([^/]+)\/$/u.exec(url);
  if (!match) throw new TypeError(`unexpected Form URL ${url}`);
  return `${match[1]} ${match[2]}`;
}

const ALL_18_EDGE_FORMS = Object.values(EDGE_FORM_URLS).map(formLabel);

const STALE_STRINGS = [
  "Host API v2",
  "forms.takoform.com/v2",
  "No released Takoform client",
  "Use the console",
  "console.takoserver.example",
  "console.takoserver.com",
  "console.host.example",
  "/.well-known/takoform/v2",
  "takoform-expected-generation",
  "TAKOSERVER_TAKOFORM_V2_CONFIG",
  "TAKOSERVER_TAKOFORM_V2_CURSOR_KEY",
  "docs/takoform-v2.md",
  "/screens/",
  "Takoserver Console",
  "コンソールを使う",
  "コンソールを用意する",
] as const;

const site = {
  consoleOrigin: "https://console.takoserver.example",
  apiOrigin: "https://api.takoserver.example",
};

describe("Takoserver Takoform v1 public landing page", () => {
  test("presents the Takoform v1 service launch with zero stale v2 or Console SPA strings", () => {
    const english = landingHtml(site);
    const japanese = landingHtml({ ...site, locale: "ja" });

    expect(english).toContain("<title>Takoserver</title>");
    expect(english).toContain("Deploy Takoform v1.\nEdge cloud without lock-in.");
    expect(japanese).toContain('<html lang="ja">');
    expect(japanese).toContain("Takoform v1で動かす、\nロックインのないエッジクラウド。");

    for (const html of [english, japanese]) {
      expect(html).toContain("takoform.com/v1");
      expect(html).toContain('href="https://takoform.com"');
      expect(html).toContain('href="https://edge.forms.takoform.com"');
      expect(html).toContain('href="https://api.takoserver.example/.well-known/takoform"');
      expect(html).toContain('href="https://api.takoserver.example/takoform/v1/forms"');
      expect(html).toContain('href="https://api.takoserver.example/takoform/v1/offerings"');
      expect(html).toContain('href="https://api.takoserver.example/account/signin"');
      expect(html).toContain('href="https://api.takoserver.example/account"');
      expect(html).not.toContain("<script src=");
      for (const stale of STALE_STRINGS) {
        expect(html).not.toContain(stale);
      }
    }

    // Section ordering: forms -> quickstart -> account -> policy -> self-host -> ecosystem.
    const sections = ["forms", "quickstart", "account", "policy", "self-host", "ecosystem"].map(
      (id) => english.indexOf(`id="${id}"`),
    );
    expect(sections.every((index) => index > 0)).toBe(true);
    expect([...sections].sort((a, b) => a - b)).toEqual(sections);
  });

  test("lists all 18 canonical Edge Forms 1.0.0 in both English and Japanese", () => {
    expect(ALL_18_EDGE_FORMS).toHaveLength(18);
    const english = landingHtml(site);
    const japanese = landingHtml({ ...site, locale: "ja" });
    for (const form of ALL_18_EDGE_FORMS) {
      expect(english).toContain(`<code>${form}</code>`);
      expect(japanese).toContain(`<code>${form}</code>`);
    }
    expect(english).not.toMatch(/0\.2\.0|0\.3\.0|0\.4\.0|0\.5\.0/u);
    expect(japanese).not.toMatch(/0\.2\.0|0\.3\.0|0\.4\.0|0\.5\.0/u);
  });

  test("shows OpenTofu/Terraform quickstart, CLI Direct Login, and raw Takoform v1 HTTP/JSON", () => {
    const english = landingHtml(site);
    const japanese = landingHtml({ ...site, locale: "ja" });

    for (const html of [english, japanese]) {
      expect(html).toContain('source = "registry.terraform.io/tako0614/takoform"');
      expect(html).toContain('endpoint = "https://api.takoserver.example"');
      expect(html).toContain('resource "takoform_module_worker" "hello"');
      expect(html).toContain('resource "takoform_edge_kv_namespace" "cache"');
      expect(html).toContain("tofu init");
      expect(html).toContain("tofu apply");
      expect(html).toContain("POST https://api.takoserver.example/takoform/v1/login");
      expect(html).toContain("POST https://api.takoserver.example/takoform/v1/resources");
      expect(html).toContain("Idempotency-Key: create-hello-worker-001");
      expect(html).toContain("https://edge.forms.takoform.com/forms/ModuleWorker/1.0.0/");
      expect(html).toContain(
        'PUT "https://api.takoserver.example/takoform/v1/resources/$DEPLOYMENT_UID"',
      );
      expect(html).toContain("Expected-Generation: 1");
    }
  });

  test("documents retired Console SPA and same-origin zero-JS SSR /account & billing", () => {
    const english = landingHtml(site);
    const japanese = landingHtml({ ...site, locale: "ja" });

    expect(english).toContain("retires the separate Console SPA");
    expect(english).toContain("Stripe Checkout");
    expect(english).toContain("Stripe Billing Portal");
    expect(english).toContain("shared USD wallet");
    expect(english).toContain("CLI Direct Login");

    expect(japanese).toContain("別オリジンのConsole SPAを廃止しました");
    expect(japanese).toContain("Stripe Checkout");
    expect(japanese).toContain("Stripe Billing Portal");
    expect(japanese).toContain("共有USDウォレット");
    expect(japanese).toContain("CLI Direct Login");
  });

  test("includes public launch policy and transparency anchors (pricing, refundPolicy, taxMode, exit protection)", () => {
    const english = landingHtml(site);
    const japanese = landingHtml({ ...site, locale: "ja" });

    for (const html of [english, japanese]) {
      for (const anchor of ["policy", "pricing", "billing-policy", "terms", "privacy"]) {
        expect(html).toContain(`id="${anchor}"`);
      }
      expect(html).toContain("GET /takoform/v1/offerings");
      expect(html).toContain("https://takoserver.com/payment-methods/org-wallet/1.0.0");
      expect(html).not.toContain("stripe-checkout");
      expect(html).toContain('href="/terms"');
      expect(html).toContain('href="/payment-methods/org-wallet/1.0.0"');
      expect(html).toContain("refundPolicy");
      expect(html).toContain("taxMode");
      expect(html).toContain("exitDeadline");
      expect(html).toContain("termsUrl");
      expect(html).toContain("AGPL-3.0-or-later");
    }
  });

  test("accurately separates serverless Cloudflare Hosted Forms from self-hosted Container and filters Host root to active supportedForms", () => {
    const staticEn = landingHtml(site);
    const staticJa = landingHtml({ ...site, locale: "ja" });
    expect(staticEn).not.toContain("Edge Forms (18/18)");
    expect(staticJa).not.toContain("Edge Forms（18/18）");
    expect(staticEn).toContain("17 serverless Edge Forms 1.0.0");
    expect(staticEn).toContain("Container 1.0.0 runs on self-hosted Docker");
    expect(staticJa).toContain("17種のサーバーレスEdge Forms 1.0.0");
    expect(staticJa).toContain("Container 1.0.0はセルフホストDocker");

    const serverless17 = Object.values(EDGE_FORM_URLS).filter(
      (url) => url !== EDGE_FORM_URLS.Container,
    );
    expect(serverless17).toHaveLength(17);
    const host17 = landingHtml({
      apiOrigin: null,
      hostOrigin: "https://api.takoserver.com",
      supportedForms: serverless17,
    });
    expect(host17).toContain("Edge Forms (17 live)");
    expect(host17).toContain("Live Edge Forms 1.0.0 (17)");
    expect(host17).toContain("Queues, actors and workflows (4)");
    expect(host17).not.toContain("<code>Container 1.0.0</code>");
    expect(host17).not.toContain("Queues, actors, workflows and containers");
    expect(host17).toContain("Edge Forms（17種稼働中）");
    expect(host17).toContain("キュー・Actor・Workflow（4種）");
    for (const form of ALL_18_EDGE_FORMS.filter((label) => label !== "Container 1.0.0")) {
      expect(host17).toContain(`<code>${form}</code>`);
    }

    const host18 = landingHtml({
      apiOrigin: null,
      hostOrigin: "https://selfhost.example",
      supportedForms: Object.values(EDGE_FORM_URLS),
    });
    expect(host18).toContain("Edge Forms (18 live)");
    expect(host18).toContain("<code>Container 1.0.0</code>");
    expect(host18).toContain("This Host runs all 18 Edge Forms 1.0.0 live.");

    const hostCountOnly = landingHtml({
      apiOrigin: null,
      hostOrigin: "https://api.takoserver.com",
      activeFormCount: 17,
    });
    expect(hostCountOnly).toContain("Edge Forms (17 live)");
  });

  test("renders zero-JS Terms of Service (/terms) and Organization Wallet Payment Method (/payment-methods/org-wallet/1.0.0) pages", () => {
    const staticTerms = termsHtml({
      apiOrigin: "https://api.takoserver.example",
      siteAssets: true,
    });
    const hostTerms = termsHtml({
      apiOrigin: null,
      hostOrigin: "https://api.takoserver.example",
      siteAssets: false,
    });
    for (const html of [staticTerms, hostTerms]) {
      expect(html).not.toContain("<script");
      expect(html).toContain("<title>Terms of Service | Takoserver</title>");
      expect(html).toContain("USD");
      expect(html).toContain("credit_only");
      expect(html).toContain("taxMode");
      expect(html).toContain("exclusive");
      expect(html).toContain("86400");
      expect(html).toContain("Exit Grace Period");
      expect(html).toContain("Settlement &sect;7");
      expect(html).toContain("AGPL-3.0-or-later");
      expect(html).toContain("https://takoserver.com/payment-methods/org-wallet/1.0.0");
      expect(html).toContain("/payment-methods/org-wallet/1.0.0");
    }
    expect(staticTerms).toContain('<link rel="canonical" href="https://takoserver.com/terms">');
    expect(staticTerms).toContain('href="https://api.takoserver.example/account"');
    expect(hostTerms).toContain('<meta name="robots" content="noindex">');
    expect(hostTerms).toContain('href="/account"');

    const staticSpec = orgWalletPaymentMethodHtml({
      apiOrigin: "https://api.takoserver.example",
      siteAssets: true,
    });
    const hostSpec = orgWalletPaymentMethodHtml({
      apiOrigin: null,
      hostOrigin: "https://api.takoserver.example",
      siteAssets: false,
    });
    for (const html of [staticSpec, hostSpec]) {
      expect(html).not.toContain("<script");
      expect(html).toContain("https://takoserver.com/payment-methods/org-wallet/1.0.0");
      expect(html).toContain("<code>USD</code>");
      expect(html).toContain("<code>prepaid</code>");
      expect(html).toContain("supportsStanding");
      expect(html).toContain("maxWindowSeconds");
      expect(html).toContain("<code>null</code>");
      expect(html).toContain("supportsTopUp");
      expect(html).toContain("<code>credit_only</code>");
      expect(html).toContain("autonomous");
      expect(html).toContain("challengeRequired");
      expect(html).toContain("<code>false</code>");
      expect(html).toContain("Stripe Checkout");
      expect(html).toContain("/account");
      expect(html).toContain('href="/terms"');
    }
    expect(staticSpec).toContain(
      '<link rel="canonical" href="https://takoserver.com/payment-methods/org-wallet/1.0.0">',
    );
    expect(hostSpec).toContain('<meta name="robots" content="noindex">');
  });

  test("chooses the language without visible controls or stored preference", () => {
    const html = landingHtml(site);
    expect(html).not.toContain("data-locale=");
    expect(html).not.toContain("localStorage");
    expect(html).not.toContain("history.replaceState");
    expect(html).toContain('const pathLocale=location.pathname.split("/")[1]');
    expect(html).toContain("navigator.languages");
    expect(html).toContain(
      'setLocale(pathLocale==="ja"||pathLocale==="en"?pathLocale:browserLocale)',
    );
    expect(html.indexOf('location.replace("/ja/")')).toBeGreaterThan(0);
    expect(html.indexOf('location.replace("/ja/")')).toBeLessThan(html.indexOf("<body>"));
    expect(html).toContain(
      '<link rel="alternate" hreflang="ja" href="https://takoserver.com/ja/">',
    );
    expect(html).toContain(
      '<link rel="alternate" hreflang="x-default" href="https://takoserver.com/">',
    );
    expect(html).toContain('<link rel="canonical" href="https://takoserver.com/">');
    expect(html).not.toContain('content="noindex"');
    expect(html).not.toContain('<section class="here"');
    expect(html).not.toContain("data-origin>");
  });

  test("renders Host root with same-origin /account links, Takoform v1 discovery, and ignores legacy consoleOrigin", () => {
    const hostPage = landingHtml({
      consoleOrigin: "https://console.host.example",
      apiOrigin: null,
      hostOrigin: "https://api.host.example",
    });

    const here = hostPage.indexOf('<section class="here"');
    expect(here).toBeGreaterThan(hostPage.indexOf('<h1 id="headline">'));
    expect(here).toBeLessThan(hostPage.indexOf('data-i18n="lead"'));
    expect(hostPage).toContain("This is a Takoserver Host");
    expect(hostPage).toContain("<code>https://api.host.example/takoform/v1</code>");
    expect(hostPage).toContain('href="/account/signin"');
    expect(hostPage).toContain('href="/account"');
    expect(hostPage).toContain('href="https://api.host.example/.well-known/takoform"');
    expect(hostPage).toContain('href="https://api.host.example/takoform/v1/forms"');
    expect(hostPage).toContain('href="https://api.host.example/takoform/v1/offerings"');
    expect(hostPage).toContain('<meta property="og:url" content="https://api.host.example/">');
    expect(hostPage).toContain('<meta name="robots" content="noindex">');
    expect(hostPage).not.toContain('rel="canonical"');
    expect(hostPage).not.toContain("hreflang");
    expect(hostPage).not.toContain("/fonts/");
    expect(hostPage).not.toContain('location.replace("/ja/")');
    expect(hostPage).not.toContain("console.host.example");
    expect(hostPage).not.toContain("data-origin>");

    // Bare Host root without fixed hostOrigin dynamically substitutes location.origin in snippets.
    const bare = landingHtml({ consoleOrigin: null, apiOrigin: null });
    expect(bare).toContain("<code><span data-origin>$HOST</span>/takoform/v1</code>");
    expect(bare).toContain(
      'for(const node of document.querySelectorAll("[data-origin]"))node.textContent=location.origin;',
    );
    expect(bare).toContain('href="/account/signin"');
    expect(bare).toContain('href="/account"');

    // Custom v1BasePath is reflected cleanly.
    const customPath = landingHtml({
      consoleOrigin: null,
      apiOrigin: null,
      hostOrigin: "https://api.host.example",
      v1BasePath: "/custom/v1",
    });
    expect(customPath).toContain("<code>https://api.host.example/custom/v1</code>");
    expect(customPath).toContain('href="https://api.host.example/custom/v1/forms"');
    expect(customPath).toContain('href="https://api.host.example/custom/v1/offerings"');
  });

  test("keeps self-host guidance with v1 env vars, readiness probe, and ecosystem fit", () => {
    const english = landingHtml(site);
    const japanese = landingHtml({ ...site, locale: "ja" });

    expect(english).toContain("<code>TAKOSERVER_PUBLIC_ORIGIN</code>");
    expect(english).toContain("<code>TAKOSERVER_TAKOFORM_V1_CONFIG</code>");
    expect(english).toContain("<code>TAKOSERVER_TAKOFORM_V1_CURSOR_KEY</code>");
    expect(english).toContain("bun --no-env-file src/entry-bun.ts");
    expect(english).toContain("GET /_takoserver/health/ready");
    expect(english).toContain("docs/self-host-operations.md#monitoring");
    expect(english).toContain("docs/self-host-operations.md#cold-snapshot");
    expect(english).toContain("docs/self-host-operations.md#update-and-code-rollback");
    expect(english).toContain("README.md");
    expect(japanese).toContain(
      'href="https://github.com/tako0614/takoserver/blob/main/README.ja.md"',
    );
    expect(english).toContain('href="https://takosumi.com"');
    expect(english).toContain("Host-owned supply, not BYOC");
    expect(japanese).toContain("運用者が所有する環境（BYOCではありません）");
    expect(japanese).toContain("Takosumiは不要です");
  });

  test("answers unknown paths in the same visual system", () => {
    const html = notFoundHtml();
    expect(html).toContain("<title>404 | Takoserver</title>");
    expect(html).toContain('<meta name="robots" content="noindex">');
    expect(html).toContain('rel="icon"');
    expect(html).toContain('href="/"');
    expect(html).toContain('ja={title:"ページが見つかりません"');
    expect(html).toContain('if(first==="ja"||(first!=="en"&&browser==="ja"))');
    expect(html).toContain(
      'for(const link of document.querySelectorAll(\'[data-404="back"],.brand\'))link.href="/ja/"',
    );
  });

  test("provides top navigation and mobile wrap protections", () => {
    const english = landingHtml(site);
    const japanese = landingHtml({ ...site, locale: "ja" });

    for (const href of ["#forms", "#quickstart", "#account", "#policy", "#self-host"]) {
      expect(english).toContain(`<a class="top-link" href="${href}"`);
    }
    expect(english).toContain('<a class="brand" href="/"');
    expect(japanese).toContain('<a class="brand" href="/ja/"');
    expect(english).toContain(".more a { display: inline-flex;");
    expect(english).toContain("white-space: normal;");
    expect(english).toContain(".steps > li > pre, .steps > li > .chips { grid-column: 1 / -1; }");
    expect(english).toContain("@media (max-width: 360px) { .forms code { white-space: normal; } }");
  });
});
