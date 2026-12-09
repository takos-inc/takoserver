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

const STALE_OR_JARGON_STRINGS = [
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
  "クラウド Host",
  "GET /takoform/v1/forms",
  "GET /takoform/v1/offerings",
  "前払い USD ウォレット",
  "bun --no-env-file src/entry-bun.ts",
] as const;

const site = {
  consoleOrigin: "https://console.takoserver.example",
  apiOrigin: "https://api.takoserver.example",
};

describe("Takoserver Takoform-native PaaS public landing page", () => {
  test("restores the centered Takoserver hero with plain PaaS copy and zero internal schema dumps", () => {
    const english = landingHtml(site);
    const japanese = landingHtml({ ...site, locale: "ja" });

    expect(english).toContain("<title>Takoserver</title>");
    expect(english).toContain("The open-source Takoform-native PaaS.");
    expect(english).toContain("Open Console / Sign in");
    expect(english).toContain("$1.50/month free tier");
    expect(english).toContain("no credit card required");
    expect(english).toContain('href="https://api.takoserver.example/account"');
    expect(japanese).toContain('<html lang="ja">');
    expect(japanese).toContain("オープンソースの Takoform ネイティブ PaaS。");
    expect(japanese).toContain("コンソールを開く / サインイン");
    expect(japanese).toContain("$1.50");
    expect(japanese).toContain("クレジットカード不要");
    expect(japanese).not.toContain("従量課金");

    for (const html of [english, japanese]) {
      expect(html).toContain('<div class="hero-title">');
      expect(html).toContain('class="pill primary"');
      expect(html).toContain('class="pill secondary external"');
      expect(html).toContain('href="https://takoform.com"');
      expect(html).toContain('href="https://github.com/takos-inc/takoserver"');
      expect(html).toContain('href="https://github.com/takos-inc/terraform-provider-edge"');
      expect(html).toContain('href="#deploy"');
      expect(html).toContain('href="/terms"');
      expect(html).not.toContain("/account/signin");
      expect(html).toContain("required_providers");
      expect(html).toContain('source  = "takos-inc/edge"');
      expect(html).toContain('version = "~&gt; 1.0"');
      expect(html).toContain('endpoint = "https://api.takoserver.example"');
      expect(html).toContain('resource "edge_module_worker" "app"');
      expect(html).toContain('resource "edge_sqlite_database" "db"');
      expect(html).toContain("$ tofu init &amp;&amp; tofu apply");
      expect(html).toContain("AGPL-3.0");
      expect(html).not.toContain("<script src=");
      expect(html).not.toMatch(/0\.2\.0|0\.3\.0|0\.4\.0|0\.5\.0/u);
      for (const form of ALL_18_EDGE_FORMS) {
        expect(html).not.toContain(form);
      }
      for (const forbidden of STALE_OR_JARGON_STRINGS) {
        expect(html).not.toContain(forbidden);
      }
    }
  });

  test("renders live Host root status panel with exact active supportedForms and no false capabilities", () => {
    const serverless16 = Object.values(EDGE_FORM_URLS).filter(
      (url) => url !== EDGE_FORM_URLS.Container && url !== EDGE_FORM_URLS.WorkerCustomDomain,
    );
    expect(serverless16).toHaveLength(16);
    const host16 = landingHtml({
      apiOrigin: null,
      hostOrigin: "https://v1.takoserver.com",
      supportedForms: serverless16,
    });
    expect(host16).toContain('<section class="here"');
    expect(host16).toContain("16 active Forms advertised at /takoform/v1/forms:");
    expect(host16).toContain("/takoform/v1/forms で 16 種の Form が稼働しています。");
    expect(host16).not.toContain("Container 1.0.0");
    expect(host16).not.toContain("WorkerCustomDomain 1.0.0");
    for (const form of ALL_18_EDGE_FORMS.filter(
      (label) => label !== "Container 1.0.0" && label !== "WorkerCustomDomain 1.0.0",
    )) {
      expect(host16).toContain(`<code>${form}</code>`);
    }

    const host18 = landingHtml({
      apiOrigin: null,
      hostOrigin: "https://selfhost.example",
      supportedForms: Object.values(EDGE_FORM_URLS),
    });
    expect(host18).toContain("18 active Forms advertised at /takoform/v1/forms:");
    expect(host18).toContain("<code>Container 1.0.0</code>");

    const hostCountOnly = landingHtml({
      apiOrigin: null,
      hostOrigin: "https://v1.takoserver.com",
      activeFormCount: 16,
    });
    expect(hostCountOnly).toContain("16 active Forms advertised at /takoform/v1/forms.");
    expect(hostCountOnly).not.toContain('<div class="host-forms">');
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
      expect(html).toContain("originating credit lot");
      expect(html).toContain("never upgrades to non-expiring purchased credit");
      expect(html).toContain("available only when enabled by the operator");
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
      expect(html).toContain("<code>9007199254.740991</code>");
      expect(html).not.toContain("90071992547409.91");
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
      expect(html).toContain("originating credit lot");
      expect(html).toContain("never upgrades to non-expiring purchased credit");
      expect(html).toContain("available only when enabled by the operator");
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

  test("renders Host root with same-origin /account links, .here discovery panel, and ignores legacy consoleOrigin", () => {
    const hostPage = landingHtml({
      consoleOrigin: "https://console.host.example",
      apiOrigin: null,
      hostOrigin: "https://api.host.example",
    });

    expect(hostPage).toContain('<section class="here"');
    expect(hostPage).toContain("takoform.com/v1");
    expect(hostPage).toContain("<code>https://api.host.example/takoform/v1</code>");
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
    expect(html).toContain('class="pill primary"');
    expect(html).toContain('ja={title:"ページが見つかりません"');
    expect(html).toContain('if(first==="ja"||(first!=="en"&&browser==="ja"))');
    expect(html).toContain(
      'for(const link of document.querySelectorAll(\'[data-404="back"],.brand\'))link.href="/ja/"',
    );
  });

  test("keeps original calm 1160px shell, minimal top nav, and mobile overflow protections", () => {
    const english = landingHtml(site);
    const japanese = landingHtml({ ...site, locale: "ja" });

    expect(english).toContain('<header class="top">');
    expect(english).toContain('<a class="brand" href="/"');
    expect(japanese).toContain('<a class="brand" href="/ja/"');
    expect(english).toContain("width: min(1160px, calc(100% - 80px))");
    expect(english).toContain("html, body { overflow-x: clip; }");
    expect(english).toContain("min-height: 44px;");
    expect(english).toContain("@media (max-width: 760px)");
  });
});
