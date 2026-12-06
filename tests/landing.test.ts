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
  "stripe-checkout",
  "protocol-strip",
] as const;

const site = {
  consoleOrigin: "https://console.takoserver.example",
  apiOrigin: "https://api.takoserver.example",
};

describe("Takoserver Takoform v1 public landing page", () => {
  test("presents a concise Takoform v1 landing page with zero stale v2 or Console SPA strings", () => {
    const english = landingHtml(site);
    const japanese = landingHtml({ ...site, locale: "ja" });

    expect(english).toContain("<title>Takoserver</title>");
    expect(english).toContain("A cloud Host for Takoform v1.");
    expect(japanese).toContain('<html lang="ja">');
    expect(japanese).toContain("Takoform v1 で動かすクラウド Host。");

    for (const html of [english, japanese]) {
      expect(html).toContain("takoform.com/v1");
      expect(html).toContain('href="https://takoform.com"');
      expect(html).toContain('href="https://edge.forms.takoform.com"');
      expect(html).toContain('href="https://github.com/takos-inc/takoserver"');
      expect(html).toContain('href="https://api.takoserver.example/takoform/v1/offerings"');
      expect(html).toContain('href="https://api.takoserver.example/account/signin"');
      expect(html).toContain('href="https://api.takoserver.example/account"');
      expect(html).toContain('href="/terms"');
      expect(html).toContain('href="/payment-methods/org-wallet/1.0.0"');
      expect(html).not.toContain("<script src=");
      for (const stale of STALE_STRINGS) {
        expect(html).not.toContain(stale);
      }
    }
  });

  test("lists all 18 canonical Edge Forms 1.0.0 in the spec sheet and shows a minimal OpenTofu example", () => {
    expect(ALL_18_EDGE_FORMS).toHaveLength(18);
    const english = landingHtml(site);
    const japanese = landingHtml({ ...site, locale: "ja" });

    for (const html of [english, japanese]) {
      for (const form of ALL_18_EDGE_FORMS) {
        expect(html).toContain(`<span class="form-item">${form}</span>`);
      }
      expect(html).not.toMatch(/0\.2\.0|0\.3\.0|0\.4\.0|0\.5\.0/u);
      expect(html).toContain('endpoint = "https://api.takoserver.example"');
      expect(html).toContain('resource "takoform_module_worker" "app"');
      expect(html).toContain('resource "takoform_sqlite_database" "db"');
      expect(html).toContain("$ tofu init &amp;&amp; tofu apply");
      expect(html).toContain("bun --no-env-file src/entry-bun.ts");
      expect(html).toContain("AGPL-3.0");
    }
    expect(english).toContain("Container 1.0.0 runs on self-hosted Docker");
    expect(japanese).toContain("Container 1.0.0 はセルフホスト Docker");
    expect(japanese).toContain(
      'href="https://github.com/takos-inc/takoserver/blob/main/README.ja.md"',
    );
  });

  test("filters Host root spec sheet to active supportedForms without false capabilities", () => {
    const serverless16 = Object.values(EDGE_FORM_URLS).filter(
      (url) => url !== EDGE_FORM_URLS.Container && url !== EDGE_FORM_URLS.WorkerCustomDomain,
    );
    expect(serverless16).toHaveLength(16);
    const host16 = landingHtml({
      apiOrigin: null,
      hostOrigin: "https://v1.takoserver.com",
      supportedForms: serverless16,
    });
    expect(host16).toContain("This Host runs 16 live Edge Forms 1.0.0.");
    expect(host16).toContain("この Host では 16 種の Edge Forms 1.0.0 が稼働しています。");
    expect(host16).not.toContain("Container 1.0.0");
    expect(host16).not.toContain("WorkerCustomDomain 1.0.0");
    for (const form of ALL_18_EDGE_FORMS.filter(
      (label) => label !== "Container 1.0.0" && label !== "WorkerCustomDomain 1.0.0",
    )) {
      expect(host16).toContain(`<span class="form-item">${form}</span>`);
    }

    const host18 = landingHtml({
      apiOrigin: null,
      hostOrigin: "https://selfhost.example",
      supportedForms: Object.values(EDGE_FORM_URLS),
    });
    expect(host18).toContain("This Host runs 18 live Edge Forms 1.0.0.");
    expect(host18).toContain('<span class="form-item">Container 1.0.0</span>');

    const hostCountOnly = landingHtml({
      apiOrigin: null,
      hostOrigin: "https://v1.takoserver.com",
      activeFormCount: 16,
    });
    expect(hostCountOnly).toContain("This Host advertises 16 live Edge Forms 1.0.0");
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
    expect(html).not.toContain('<div class="host-bar">');
    expect(html).not.toContain("data-origin>");
  });

  test("renders Host root with same-origin /account links, compact host-bar discovery, and ignores legacy consoleOrigin", () => {
    const hostPage = landingHtml({
      consoleOrigin: "https://console.host.example",
      apiOrigin: null,
      hostOrigin: "https://api.host.example",
    });

    expect(hostPage).toContain('<div class="host-bar">');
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

    const bare = landingHtml({ consoleOrigin: null, apiOrigin: null });
    expect(bare).toContain("<code><span data-origin>$HOST</span>/takoform/v1</code>");
    expect(bare).toContain(
      'for(const node of document.querySelectorAll("[data-origin]"))node.textContent=location.origin;',
    );
    expect(bare).toContain('href="/account/signin"');
    expect(bare).toContain('href="/account"');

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

  test("enforces minimal nav and mobile-first responsive overflow/wrap protections", () => {
    const english = landingHtml(site);
    const japanese = landingHtml({ ...site, locale: "ja" });

    expect(english).toContain('<header class="nav-edge">');
    expect(english).toContain('<a class="brand" href="/"');
    expect(japanese).toContain('<a class="brand" href="/ja/"');
    expect(english).toContain("html, body { overflow-x: clip; }");
    expect(english).toContain("white-space: nowrap;");
    expect(english).toContain("min-height: 44px;");
    expect(english).toContain("@media (min-width: 40rem)");
    expect(english).toContain("@media (min-width: 60rem)");
  });
});
