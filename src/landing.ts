/**
 * The page Takoserver shows a person who arrives without an application.
 *
 * One page, rendered in two places: the Host answers it at its own root (`/`),
 * and the apex (`takoserver.com`) serves it as static files.
 *
 * Terms of Service (`/terms`), the Organization Wallet Payment Method
 * specification (`/payment-methods/org-wallet/1.0.0`), and 404 share the same
 * token system and are emitted by `scripts/build-site.ts` and served directly
 * by the Host Worker.
 */

export interface LandingOptions {
  /** Retained for backward compatibility with legacy callers; unused. */
  readonly consoleOrigin?: string | null;
  /** Prefix for API and account links. Null when the page is served by the Host directly. */
  readonly apiOrigin: string | null;
  /** Static locale for the page body; the Host root defaults to English. */
  readonly locale?: "en" | "ja";
  /**
   * The Host's public origin, when a Host serves the page directly at `/`.
   * Takoform v1 answers there, so the page names it rather than `location.origin`.
   */
  readonly hostOrigin?: string;
  /** Optional Takoform v1 base path on this Host (defaults to `/takoform/v1`). */
  readonly v1BasePath?: string;
  /**
   * Active Form URLs (or `"Kind Version"` labels) enabled on this Host, when
   * rendered by a live Host. When provided, only those active Forms are shown.
   */
  readonly supportedForms?: readonly string[];
  /**
   * Optional active Form count when a Host caller passes a count without the
   * full Form list. Ignored when `supportedForms` is supplied.
   */
  readonly activeFormCount?: number;
  /**
   * Whether to emit public-site static assets (canonical URL, hreflang, webfont).
   * Defaults to `options.apiOrigin !== null`.
   */
  readonly siteAssets?: boolean;
}

export interface StaticDocumentOptions {
  /** Prefix for API and account links. Null when served by the Host directly. */
  readonly apiOrigin?: string | null;
  /** The Host's public origin when served directly by a Host. */
  readonly hostOrigin?: string;
  /** Optional Takoform v1 base path on this Host (defaults to `/takoform/v1`). */
  readonly v1BasePath?: string;
  /**
   * Whether to emit public-site static assets (canonical URL, webfont).
   * Defaults to `options.apiOrigin !== null && options.hostOrigin === undefined`.
   */
  readonly siteAssets?: boolean;
}

const REPOSITORY = "https://github.com/takos-inc/takoserver";
const README_EN = `${REPOSITORY}/blob/main/README.md`;
const README_JA = `${REPOSITORY}/blob/main/README.ja.md`;
const LICENSE_URL = `${REPOSITORY}/blob/main/LICENSE`;
const SECURITY_POLICY = `${REPOSITORY}/blob/main/SECURITY.md`;
const INSTALL_GUIDE = `${REPOSITORY}/blob/main/docs/self-host-operations.md#first-install-and-first-use`;
const DOCKER_GUIDE = `${REPOSITORY}/blob/main/docs/self-host-docker.md`;
const TAKOFORM = "https://takoform.com";
const EDGE_FORMS = "https://edge.forms.takoform.com";
const PROVIDER_REGISTRY = "https://registry.terraform.io/providers/tako0614/takoform";

const landingMessages = {
  en: {
    description:
      "Takoserver is an open-source cloud Host for Takoform v1 (takoform.com/v1) and Edge Forms 1.0.0. Run Workers, SQLite, KV, object storage, queues, actors, and workflows on our hosted service or your own Linux server.",
    skip: "Skip to content",
    navPrimary: "Primary",
    navFooter: "Links",
    navSignIn: "Sign in",
    lead: "A cloud Host for Takoform v1.",
    lede: "Run Workers, SQLite, KV, object storage, queues, actors, and workflows from standard OpenTofu definitions. Use the hosted service or run the same open-source server on your own Linux machine.",
    heroSignIn: "Sign in",
    heroSelfHost: "Self-host guide",
    hostEndpointLabel: "Host endpoint",
    formsTitle: "What runs",
    formsIntro:
      "Implements Takoform v1 and Edge Forms 1.0.0. Inspect live schemas at GET /takoform/v1/forms.",
    formsFootnote:
      "Container 1.0.0 runs on self-hosted Docker or Container-enabled Hosts; hosted capabilities are listed at GET /takoform/v1/forms.",
    workersLabel: "Workers",
    dataLabel: "Data",
    asyncLabel: "Async",
    artifactsLabel: "Artifacts",
    extraLabel: "Additional",
    hostedTitle: "Hosted",
    hostedBody:
      "Create an organization, manage API keys and CLI login approvals, and fund a prepaid USD wallet at /account. Live unit prices are published at GET /takoform/v1/offerings.",
    hostedAccount: "Account",
    hostedOfferings: "Offerings",
    hostedTerms: "Terms",
    selfHostTitle: "Self-host",
    selfHostBody:
      "Open source under AGPL-3.0-or-later. Run the same Host on Linux x86-64 (Ubuntu 24.04) with Bun, or try it locally in Docker.",
    selfHostGuide: "Install guide",
    selfHostDocker: "Docker",
    selfHostReadme: "README",
    providerLink: "OpenTofu provider",
    discoveryLink: "Discovery",
    formsLink: "Forms",
    offeringsLink: "Offerings",
    termsLink: "Terms",
    paymentMethodLink: "Payment method",
  },
  ja: {
    description:
      "TakoserverはTakoform v1（takoform.com/v1）とEdge Forms 1.0.0を動かすオープンソースのクラウドHostです。Worker・SQLite・KV・オブジェクトストレージ・キュー・Actor・Workflowをホスト提供または自分のLinuxサーバーで実行できます。",
    skip: "本文へ移動",
    navPrimary: "主要リンク",
    navFooter: "フッターリンク",
    navSignIn: "サインイン",
    lead: "Takoform v1 で動かすクラウド Host。",
    lede: "OpenTofu の標準定義から、Worker・SQLite・KV・オブジェクトストレージ・キュー・Actor・Workflow を動かせます。ホスト提供でも、自分の Linux サーバーでも同じソフトウェアが動きます。",
    heroSignIn: "サインイン",
    heroSelfHost: "セルフホスト手順",
    hostEndpointLabel: "Host エンドポイント",
    formsTitle: "動かせるリソース",
    formsIntro:
      "Takoform v1 と Edge Forms 1.0.0 に対応します。有効なスキーマは GET /takoform/v1/forms で確認できます。",
    formsFootnote:
      "Container 1.0.0 はセルフホスト Docker または Container 対応 Host で動作します。稼働中の対応一覧は GET /takoform/v1/forms を参照してください。",
    workersLabel: "Workers",
    dataLabel: "データ",
    asyncLabel: "非同期・実行",
    artifactsLabel: "成果物",
    extraLabel: "その他",
    hostedTitle: "ホスト提供",
    hostedBody:
      "組織の作成・API キー管理・CLI ログイン承認・前払い USD ウォレットの入金は /account で行えます。単価は GET /takoform/v1/offerings で公開しています。",
    hostedAccount: "アカウント",
    hostedOfferings: "料金・Offerings",
    hostedTerms: "利用規約",
    selfHostTitle: "セルフホスト",
    selfHostBody:
      "本体は AGPL-3.0-or-later のオープンソースです。Ubuntu 24.04（Linux x86-64）と Bun、または Docker でそのまま動かせます。",
    selfHostGuide: "導入手順",
    selfHostDocker: "Docker",
    selfHostReadme: "日本語ガイド",
    providerLink: "OpenTofu プロバイダー",
    discoveryLink: "ディスカバリー",
    formsLink: "Form 一覧",
    offeringsLink: "料金",
    termsLink: "利用規約",
    paymentMethodLink: "決済手段仕様",
  },
} as const;

const FORM_GROUPS = [
  {
    label: "workersLabel",
    forms: [
      "ModuleWorker 1.0.0",
      "WorkerVersion 1.0.0",
      "WorkerDeployment 1.0.0",
      "WorkerEndpoint 1.0.0",
      "WorkerCustomDomain 1.0.0",
      "WorkerCronTrigger 1.0.0",
    ],
  },
  {
    label: "dataLabel",
    forms: [
      "SQLiteDatabase 1.0.0",
      "SQLiteMigrationApplication 1.0.0",
      "EdgeKVNamespace 1.0.0",
      "ObjectBucket 1.0.0",
    ],
  },
  {
    label: "asyncLabel",
    forms: [
      "AtLeastOnceQueue 1.0.0",
      "QueueConsumer 1.0.0",
      "ActorNamespace 1.0.0",
      "DurableWorkflow 1.0.0",
      "Container 1.0.0",
    ],
  },
  {
    label: "artifactsLabel",
    forms: ["WorkerBundle 1.0.0", "StaticAssetBundle 1.0.0", "SQLiteMigrationSet 1.0.0"],
  },
] as const;

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, (character) => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

function normalizeV1BasePath(value: string | undefined): string {
  if (!value || value === "/") return "/takoform/v1";
  const trimmed = value.endsWith("/") ? value.slice(0, -1) : value;
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

/** The product mark — the pixel tako, drawn once so the page can place it
 *  at any scale without duplicating rects. */
const TAKO_RECTS =
  '<rect x="9" y="0" width="17" height="8" fill="var(--color-accent)"/><rect x="8" y="1" width="1" height="30" fill="var(--color-accent)"/><rect x="26" y="1" width="1" height="33" fill="var(--color-accent)"/><rect x="7" y="2" width="1" height="30" fill="var(--color-accent)"/><rect x="27" y="2" width="1" height="30" fill="var(--color-accent)"/><rect x="6" y="3" width="1" height="31" fill="var(--color-accent)"/><rect x="28" y="3" width="1" height="22" fill="var(--color-accent)"/><rect x="29" y="4" width="1" height="20" fill="var(--color-accent)"/><rect x="5" y="5" width="1" height="29" fill="var(--color-accent)"/><rect x="4" y="6" width="1" height="15" fill="var(--color-accent)"/><rect x="30" y="6" width="1" height="17" fill="var(--color-accent)"/><rect x="3" y="7" width="1" height="13" fill="var(--color-accent)"/><rect x="31" y="7" width="1" height="15" fill="var(--color-accent)"/><rect x="2" y="8" width="1" height="9" fill="var(--color-accent)"/><rect x="9" y="8" width="4" height="23" fill="var(--color-accent)"/><rect x="15" y="8" width="5" height="3" fill="var(--color-accent)"/><rect x="22" y="8" width="4" height="23" fill="var(--color-accent)"/><rect x="32" y="8" width="1" height="13" fill="var(--color-accent)"/><rect x="1" y="10" width="1" height="4" fill="var(--color-accent)"/><rect x="13" y="10" width="2" height="21" fill="var(--color-accent)"/><rect x="20" y="10" width="2" height="24" fill="var(--color-accent)"/><rect x="33" y="10" width="1" height="10" fill="var(--color-accent)"/><rect x="17" y="11" width="3" height="20" fill="var(--color-accent)"/><rect x="16" y="12" width="1" height="1" fill="var(--color-accent)"/><rect x="15" y="14" width="1" height="20" fill="var(--color-accent)"/><rect x="16" y="16" width="1" height="18" fill="var(--color-accent)"/><rect x="0" y="20" width="3" height="2" fill="var(--color-accent)"/><rect x="1" y="22" width="2" height="2" fill="var(--color-accent)"/><rect x="3" y="23" width="2" height="8" fill="var(--color-accent)"/><rect x="2" y="24" width="1" height="2" fill="var(--color-accent)"/><rect x="28" y="27" width="1" height="4" fill="var(--color-accent)"/><rect x="29" y="28" width="1" height="3" fill="var(--color-accent)"/><rect x="2" y="29" width="1" height="2" fill="var(--color-accent)"/><rect x="30" y="29" width="1" height="2" fill="var(--color-accent)"/><rect x="1" y="30" width="1" height="1" fill="var(--color-accent)"/><rect x="31" y="30" width="1" height="1" fill="var(--color-accent)"/><rect x="10" y="31" width="3" height="1" fill="var(--color-accent)"/><rect x="17" y="31" width="1" height="1" fill="var(--color-accent)"/><rect x="22" y="31" width="1" height="1" fill="var(--color-accent)"/><rect x="25" y="31" width="1" height="3" fill="var(--color-accent)"/><rect x="10" y="32" width="2" height="2" fill="var(--color-accent)"/><rect x="13" y="8" width="2" height="2" fill="var(--color-mark-face)"/><rect x="20" y="8" width="2" height="2" fill="var(--color-mark-face)"/><rect x="15" y="11" width="2" height="1" fill="var(--color-mark-face)"/><rect x="15" y="12" width="1" height="2" fill="var(--color-mark-face)"/><rect x="16" y="13" width="1" height="3" fill="var(--color-mark-face)"/>';
const takoMark = (size: number) =>
  `<svg viewBox="0 0 34 34" width="${size}" height="${size}" shape-rendering="crispEdges" aria-hidden="true">${TAKO_RECTS}</svg>`;
const FAVICON_HREF = `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 34 34" shape-rendering="crispEdges">${TAKO_RECTS.replaceAll("var(--color-accent)", "#b0301f").replaceAll("var(--color-mark-face)", "#17100f")}</svg>`,
)}`;

/* Hallmark · genre: modern-minimal · macrostructure: Split Studio · H2 Split Diptych knobs: ratio=5.5/6.5, right=code-proof, divider=negative-space · F3 Tabular spec sheet · nav: N9 Edge-aligned minimal · footer: Ft2 Inline single line · theme: custom (warm-neutral OKLCH + pixel-tako red) · enrichment: none */
const pageStyles = `
:root {
  color-scheme: light dark;
  --color-paper: oklch(98.5% 0.003 28);
  --color-surface: oklch(95.8% 0.005 28);
  --color-rule: oklch(88% 0.006 28);
  --color-rule-strong: oklch(74% 0.008 28);
  --color-ink: oklch(17% 0.008 28);
  --color-muted: oklch(42% 0.008 28);
  --color-subtle: oklch(52% 0.006 28);
  --color-accent: oklch(49% 0.165 28);
  --color-focus: oklch(49% 0.165 28);
  --color-mark-face: oklch(98.5% 0.003 28);

  --font-display: "Bricolage Grotesque", ui-sans-serif, system-ui, -apple-system, "Hiragino Sans", "Noto Sans JP", sans-serif;
  --font-body: ui-sans-serif, system-ui, -apple-system, "Segoe UI", "Hiragino Sans", "Noto Sans JP", sans-serif;
  --font-mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;

  --space-2xs: 0.25rem;
  --space-xs: 0.5rem;
  --space-sm: 0.75rem;
  --space-md: 1rem;
  --space-lg: 1.5rem;
  --space-xl: 2.5rem;
  --space-2xl: 4rem;
  --space-3xl: 5.5rem;

  --radius-control: 6px;
  --ease-out: cubic-bezier(0.16, 1, 0.3, 1);
  --dur-short: 140ms;
}
@media (prefers-color-scheme: dark) {
  :root {
    --color-paper: oklch(13% 0.006 28);
    --color-surface: oklch(16.5% 0.008 28);
    --color-rule: oklch(25% 0.008 28);
    --color-rule-strong: oklch(36% 0.01 28);
    --color-ink: oklch(94% 0.005 28);
    --color-muted: oklch(72% 0.007 28);
    --color-subtle: oklch(60% 0.006 28);
    --color-accent: oklch(64% 0.165 28);
    --color-focus: oklch(64% 0.165 28);
    --color-mark-face: oklch(16.5% 0.008 28);
  }
}

* { box-sizing: border-box; }
html, body { overflow-x: clip; }
body {
  margin: 0;
  background: var(--color-paper);
  color: var(--color-ink);
  font-family: var(--font-body);
  font-size: 1rem;
  line-height: 1.65;
  -webkit-font-smoothing: antialiased;
}
a { color: inherit; }
:focus-visible { outline: 2px solid var(--color-focus); outline-offset: 3px; }

.shell {
  width: min(1080px, 100%);
  margin-inline: auto;
  padding-inline: clamp(1rem, 4vw, 2.5rem);
}
.skip {
  position: absolute;
  top: -100px;
  left: var(--space-md);
  padding: var(--space-xs) var(--space-sm);
  background: var(--color-paper);
  border: 1px solid var(--color-rule-strong);
}
.skip:focus { top: var(--space-sm); }

/* N9 Edge-aligned minimal nav */
.nav-edge {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-md);
  padding-block: var(--space-md);
  border-bottom: 1px solid var(--color-rule);
}
.brand {
  display: inline-flex;
  align-items: center;
  gap: var(--space-sm);
  min-height: 44px;
  font-family: var(--font-display);
  font-size: 1.0625rem;
  font-weight: 600;
  letter-spacing: -0.025em;
  text-decoration: none;
  white-space: nowrap;
}
.brand svg { flex: none; }
.nav-actions {
  display: flex;
  align-items: center;
  gap: var(--space-lg);
}
.nav-link {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  font-size: 0.875rem;
  color: var(--color-muted);
  text-decoration: none;
  white-space: nowrap;
  transition: color var(--dur-short) var(--ease-out);
}
.nav-link:hover { color: var(--color-ink); }

/* H2 Split Diptych hero */
.hero {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--space-xl);
  padding-block: var(--space-xl) var(--space-2xl);
  align-items: start;
}
.hero-copy { min-width: 0; }
h1 {
  margin: 0;
  font-family: var(--font-display);
  font-style: normal;
  font-size: clamp(2.25rem, 4.5vw, 3.5rem);
  font-weight: 600;
  line-height: 1.1;
  letter-spacing: -0.035em;
  overflow-wrap: anywhere;
  min-width: 0;
}
.lead {
  margin: var(--space-md) 0 0;
  font-family: var(--font-display);
  font-size: clamp(1.1875rem, 2vw, 1.4375rem);
  font-weight: 500;
  line-height: 1.4;
  letter-spacing: -0.02em;
  color: var(--color-ink);
}
.lede {
  margin: var(--space-sm) 0 0;
  max-width: 54ch;
  color: var(--color-muted);
  font-size: 0.9375rem;
  line-height: 1.75;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-sm);
  margin-top: var(--space-lg);
}
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 44px;
  padding: 0 var(--space-lg);
  border-radius: var(--radius-control);
  font-size: 0.875rem;
  font-weight: 500;
  text-decoration: none;
  white-space: nowrap;
  transition: opacity var(--dur-short) var(--ease-out), border-color var(--dur-short) var(--ease-out);
}
.btn-primary {
  background: var(--color-ink);
  color: var(--color-paper);
  border: 1px solid var(--color-ink);
}
.btn-secondary {
  background: transparent;
  color: var(--color-ink);
  border: 1px solid var(--color-rule-strong);
}
.btn:active { opacity: 0.78; }
.btn:disabled, .btn[aria-disabled="true"] { opacity: 0.55; cursor: not-allowed; pointer-events: none; }
@media (hover: hover) {
  .btn-primary:hover { opacity: 0.88; }
  .btn-secondary:hover { border-color: var(--color-ink); }
}

.host-bar {
  margin-top: var(--space-lg);
  padding-top: var(--space-md);
  border-top: 1px solid var(--color-rule);
  font-size: 0.875rem;
}
.host-bar-label {
  margin: 0;
  color: var(--color-subtle);
  font-size: 0.8125rem;
}
.host-bar-url {
  margin: var(--space-2xs) 0 0;
  font-family: var(--font-mono);
  font-size: 0.875rem;
  overflow-wrap: anywhere;
}
.host-bar-links {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-xs) var(--space-md);
  margin: var(--space-xs) 0 0;
}

/* Typographic code proof (no fake window chrome) */
.proof {
  min-width: 0;
  border-top: 1px solid var(--color-rule-strong);
  border-bottom: 1px solid var(--color-rule);
}
.proof-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-sm);
  padding: var(--space-xs) 0;
  border-bottom: 1px solid var(--color-rule);
  color: var(--color-subtle);
  font-family: var(--font-mono);
  font-size: 0.8125rem;
}
.proof pre, .cmd pre {
  margin: 0;
  padding: var(--space-md);
  background: var(--color-surface);
  color: var(--color-ink);
  font-family: var(--font-mono);
  font-size: 0.8125rem;
  line-height: 1.65;
  overflow-x: auto;
}
.proof-cmd {
  margin: 0;
  padding: var(--space-xs) var(--space-md);
  border-top: 1px solid var(--color-rule);
  color: var(--color-muted);
  font-family: var(--font-mono);
  font-size: 0.8125rem;
  overflow-x: auto;
  white-space: nowrap;
}

/* F3 Tabular spec sheet */
.band {
  padding-block: var(--space-2xl) 0;
  border-top: 1px solid var(--color-rule);
}
.band-tight {
  padding-block: var(--space-xl) 0;
  margin-top: var(--space-2xl);
  border-top: 1px solid var(--color-rule);
}
h2 {
  margin: 0;
  font-family: var(--font-display);
  font-style: normal;
  font-size: clamp(1.375rem, 2.2vw, 1.75rem);
  font-weight: 600;
  line-height: 1.25;
  letter-spacing: -0.03em;
  overflow-wrap: anywhere;
  min-width: 0;
}
.band-intro {
  margin: var(--space-xs) 0 0;
  max-width: 60ch;
  color: var(--color-muted);
  font-size: 0.9375rem;
}

.spec-sheet {
  width: 100%;
  border-collapse: collapse;
  margin-top: var(--space-lg);
  font-variant-numeric: tabular-nums;
}
.spec-sheet tr {
  display: block;
  padding-block: var(--space-md);
  border-top: 1px solid var(--color-rule);
}
.spec-sheet tr:last-child { border-bottom: 1px solid var(--color-rule); }
.spec-sheet th {
  display: block;
  text-align: left;
  font-weight: 600;
  font-size: 0.875rem;
  color: var(--color-ink);
  padding: 0 0 var(--space-2xs) 0;
}
.spec-sheet td {
  display: block;
  padding: 0;
  color: var(--color-muted);
  font-family: var(--font-mono);
  font-size: 0.8125rem;
  line-height: 1.75;
}
.form-list {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2xs) var(--space-lg);
}
.form-item { white-space: nowrap; }
.footnote {
  margin: var(--space-md) 0 0;
  color: var(--color-subtle);
  font-size: 0.8125rem;
  max-width: 65ch;
}

/* Split run modes: Hosted vs Self-host */
.split {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--space-xl);
}
.split-col { min-width: 0; }
.split-col p {
  margin: var(--space-sm) 0 0;
  max-width: 52ch;
  color: var(--color-muted);
  font-size: 0.9375rem;
}
.cmd {
  margin-top: var(--space-md);
  border: 1px solid var(--color-rule);
  border-radius: var(--radius-control);
  overflow: hidden;
}
.links {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-xs) var(--space-lg);
  margin: var(--space-md) 0 0;
}
.text-link {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  font-size: 0.875rem;
  font-weight: 500;
  text-decoration: underline;
  text-decoration-color: var(--color-rule-strong);
  text-underline-offset: 4px;
  white-space: nowrap;
  transition: text-decoration-color var(--dur-short) var(--ease-out);
}
.text-link:hover { text-decoration-color: var(--color-ink); }

/* Ft2 Inline-rule single line footer */
footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-sm) var(--space-lg);
  margin-top: var(--space-3xl);
  padding-block: var(--space-lg) var(--space-xl);
  border-top: 1px solid var(--color-rule);
  color: var(--color-subtle);
  font-size: 0.8125rem;
}
.footer-meta {
  display: inline-flex;
  align-items: center;
  gap: var(--space-sm);
  white-space: nowrap;
}
.footer-brand {
  color: var(--color-ink);
  font-family: var(--font-display);
  font-weight: 600;
}
.footer-links {
  display: flex;
  flex-wrap: wrap;
  gap: 0 var(--space-lg);
}
.footer-links a {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  text-decoration: none;
  white-space: nowrap;
  transition: color var(--dur-short) var(--ease-out);
}
.footer-links a:hover { color: var(--color-ink); }

/* Static document pages (/terms, /payment-methods/org-wallet/1.0.0) & 404 */
.doc-body { max-width: 48rem; }
.doc-head {
  padding-block: var(--space-xl) var(--space-lg);
  border-bottom: 1px solid var(--color-rule);
}
.doc-head h1 { font-size: clamp(1.875rem, 3.5vw, 2.75rem); }
.doc-lede {
  margin: var(--space-sm) 0 0;
  max-width: 60ch;
  color: var(--color-muted);
  font-size: 0.9375rem;
  line-height: 1.75;
}
.doc-section { padding-top: var(--space-xl); }
.doc-section h2 { font-size: clamp(1.1875rem, 2vw, 1.4375rem); }
.doc-section p, .doc-section li {
  color: var(--color-muted);
  font-size: 0.9375rem;
  line-height: 1.75;
}
.doc-section p { margin: var(--space-sm) 0 0; }
.doc-section ul { margin: var(--space-sm) 0 0; padding-left: var(--space-lg); }
.doc-section li { margin: var(--space-xs) 0; }
.doc-section code, .spec-table code {
  padding: 1px 5px;
  border: 1px solid var(--color-rule);
  border-radius: 4px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-family: var(--font-mono);
  font-size: 0.8125rem;
  overflow-wrap: anywhere;
}
.spec-table {
  width: 100%;
  border-collapse: collapse;
  margin-top: var(--space-md);
  font-size: 0.875rem;
  font-variant-numeric: tabular-nums;
}
.spec-table th, .spec-table td {
  display: block;
  width: 100%;
  padding: var(--space-xs) var(--space-sm);
  text-align: left;
  vertical-align: top;
}
.spec-table th {
  color: var(--color-ink);
  font-family: var(--font-mono);
  font-size: 0.8125rem;
  font-weight: 500;
  background: var(--color-surface);
  border-top: 1px solid var(--color-rule);
}
.spec-table td {
  color: var(--color-muted);
  border-bottom: 1px solid var(--color-rule);
}

.error {
  min-height: 100svh;
  display: grid;
  place-items: center;
  padding: var(--space-lg);
}
.error main { max-width: 26rem; }
.error .code-label {
  margin: var(--space-lg) 0 var(--space-xs);
  color: var(--color-subtle);
  font-family: var(--font-mono);
  font-size: 0.8125rem;
}
.error h1 { font-size: 2rem; }
.error p { margin: var(--space-sm) 0 0; color: var(--color-muted); }
.error .btn { margin-top: var(--space-lg); }

@media (min-width: 40rem) {
  .spec-sheet tr {
    display: table-row;
    padding-block: 0;
  }
  .spec-sheet th {
    display: table-cell;
    width: 10rem;
    padding: var(--space-md) var(--space-lg) var(--space-md) 0;
    vertical-align: baseline;
  }
  .spec-sheet td {
    display: table-cell;
    padding: var(--space-md) 0;
    vertical-align: baseline;
  }
  .spec-table th, .spec-table td {
    display: table-cell;
    padding: var(--space-sm) var(--space-md);
    border-bottom: 1px solid var(--color-rule);
  }
  .spec-table th { width: 32%; border-top: none; }
}

@media (min-width: 60rem) {
  .hero {
    grid-template-columns: minmax(0, 5.5fr) minmax(0, 6.5fr);
    gap: var(--space-2xl);
    padding-block: var(--space-2xl) var(--space-3xl);
  }
  .split {
    grid-template-columns: minmax(0, 5fr) minmax(0, 7fr);
    gap: var(--space-2xl);
  }
}

@media (prefers-reduced-motion: reduce) {
  .btn, .nav-link, .text-link, .footer-links a { transition: none; }
}
`;

type LandingCopy = { -readonly [K in keyof (typeof landingMessages)["en"]]: string };

function normalizeFormLabel(value: string): string {
  const match = /^https:\/\/edge\.forms\.takoform\.com\/forms\/([^/]+)\/([^/]+)\/?$/u.exec(
    value.trim(),
  );
  if (match?.[1] && match[2]) return `${match[1]} ${match[2]}`;
  return value.trim();
}

interface RenderedFormRow {
  readonly label: keyof LandingCopy;
  readonly forms: readonly string[];
}

function buildLandingFormView(
  options: LandingOptions,
  v1BasePath: string,
): {
  readonly messages: { readonly en: LandingCopy; readonly ja: LandingCopy };
  readonly rows: readonly RenderedFormRow[];
  readonly showFootnote: boolean;
} {
  const en: LandingCopy = { ...landingMessages.en };
  const ja: LandingCopy = { ...landingMessages.ja };

  if (options.supportedForms === undefined && options.activeFormCount === undefined) {
    return {
      messages: { en, ja },
      rows: FORM_GROUPS,
      showFootnote: true,
    };
  }

  if (options.supportedForms !== undefined) {
    const normalized = Array.from(
      new Set(options.supportedForms.map(normalizeFormLabel).filter((entry) => entry.length > 0)),
    );
    const activeSet = new Set(normalized);
    const knownSet = new Set<string>(FORM_GROUPS.flatMap((group) => group.forms));
    const rows: RenderedFormRow[] = [];

    for (const group of FORM_GROUPS) {
      const activeForms = group.forms.filter((form) => activeSet.has(form));
      if (activeForms.length === 0) continue;
      rows.push({ label: group.label, forms: activeForms });
    }

    const extraForms = normalized.filter((form) => !knownSet.has(form));
    if (extraForms.length > 0) {
      rows.push({ label: "extraLabel", forms: extraForms });
    }

    const activeCount = normalized.length;
    en.formsIntro = `This Host runs ${activeCount} live Edge Forms 1.0.0. Inspect schemas at GET ${v1BasePath}/forms.`;
    ja.formsIntro = `この Host では ${activeCount} 種の Edge Forms 1.0.0 が稼働しています。スキーマは GET ${v1BasePath}/forms で確認できます。`;
    en.formsFootnote = "";
    ja.formsFootnote = "";
    en.description = `Takoserver Takoform v1 Host running ${activeCount} live Edge Forms 1.0.0 at ${v1BasePath}/forms.`;
    ja.description = `この Takoserver Host では ${activeCount} 種の Edge Forms 1.0.0 が ${v1BasePath}/forms で稼働しています。`;

    return { messages: { en, ja }, rows, showFootnote: false };
  }

  const count = Math.max(0, Math.trunc(options.activeFormCount ?? 0));
  en.formsIntro = `This Host advertises ${count} live Edge Forms 1.0.0 at GET ${v1BasePath}/forms.`;
  ja.formsIntro = `この Host は GET ${v1BasePath}/forms で ${count} 種の Edge Forms 1.0.0 を公開しています。`;
  en.formsFootnote = "";
  ja.formsFootnote = "";
  return { messages: { en, ja }, rows: FORM_GROUPS, showFootnote: false };
}

export function landingHtml(options: LandingOptions): string {
  const locale = options.locale ?? "en";
  const siteAssets = options.siteAssets ?? options.apiOrigin !== null;
  const v1BasePath = normalizeV1BasePath(options.v1BasePath);
  const {
    messages: pageMessages,
    rows: renderedRows,
    showFootnote,
  } = buildLandingFormView(options, v1BasePath);
  const copy = pageMessages[locale];
  const safeApiOrigin = options.apiOrigin ? escapeHtml(options.apiOrigin) : null;
  const safeHostOrigin = options.hostOrigin ? escapeHtml(options.hostOrigin) : null;
  const safeV1BasePath = escapeHtml(v1BasePath);

  const base = safeApiOrigin ?? safeHostOrigin ?? "";
  const accountBase = safeApiOrigin ?? "";
  const accountHref = `${accountBase}/account`;
  const signInHref = `${accountBase}/account/signin`;

  const pageUrl = safeHostOrigin
    ? `${safeHostOrigin}/`
    : `https://takoserver.com/${locale === "ja" ? "ja/" : ""}`;

  const hostAddress = safeHostOrigin ?? "<span data-origin>$HOST</span>";
  const endpointOrigin = siteAssets ? (safeApiOrigin ?? "https://api.takoserver.com") : hostAddress;

  const brandHref = siteAssets && locale === "ja" ? "/ja/" : "/";
  const readmeHref = locale === "ja" ? README_JA : README_EN;
  const text = (key: keyof LandingCopy, tag = "span", attributes = "") =>
    `<${tag}${attributes} data-i18n="${key}">${escapeHtml(copy[key])}</${tag}>`;

  const specRows = renderedRows
    .map((row) => {
      const items = row.forms
        .map((form) => `<span class="form-item">${escapeHtml(form)}</span>`)
        .join("");
      return `<tr><th scope="row">${text(row.label)}</th><td><div class="form-list">${items}</div></td></tr>`;
    })
    .join("\n");

  const hostBar = siteAssets
    ? ""
    : `<div class="host-bar">
${text("hostEndpointLabel", "p", ' class="host-bar-label"')}
<p class="host-bar-url"><code>${hostAddress}${safeV1BasePath}</code></p>
<p class="host-bar-links"><a class="text-link" href="${base}/.well-known/takoform" data-i18n="discoveryLink">${escapeHtml(copy.discoveryLink)}</a><a class="text-link" href="${base}${safeV1BasePath}/forms" data-i18n="formsLink">${escapeHtml(copy.formsLink)}</a><a class="text-link" href="${base}${safeV1BasePath}/offerings" data-i18n="offeringsLink">${escapeHtml(copy.offeringsLink)}</a></p>
</div>`;

  const locales = `<link rel="alternate" hreflang="en" href="https://takoserver.com/en/">
<link rel="alternate" hreflang="ja" href="https://takoserver.com/ja/">
<link rel="alternate" hreflang="x-default" href="https://takoserver.com/">`;

  const rootLanguage = siteAssets
    ? `<script>if(location.pathname==="/"&&(navigator.languages??[navigator.language]).map(l=>String(l).toLowerCase().split("-")[0]).find(l=>l==="ja"||l==="en")==="ja")location.replace("/ja/")</script>`
    : "";

  return `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Takoserver</title>
<meta name="description" content="${escapeHtml(copy.description)}">
<meta property="og:title" content="Takoserver">
<meta property="og:description" content="${escapeHtml(copy.description)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Takoserver">
<meta property="og:locale" content="${locale === "ja" ? "ja_JP" : "en_US"}">
<meta property="og:url" content="${pageUrl}">
<meta property="og:image" content="https://takoserver.com/og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
${siteAssets ? `<link rel="canonical" href="${pageUrl}">` : '<meta name="robots" content="noindex">'}
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="Takoserver">
<meta name="twitter:description" content="${escapeHtml(copy.description)}">
<meta name="twitter:image" content="https://takoserver.com/og.png">
<meta name="color-scheme" content="light dark">
${siteAssets ? locales : ""}
${rootLanguage}
<link rel="icon" href="${FAVICON_HREF}">
${siteAssets ? '<link rel="preload" href="/fonts/bricolage-grotesque-latin.woff2" as="font" type="font/woff2" crossorigin>' : ""}
<style>${pageStyles}
${siteAssets ? '@font-face { font-family: "Bricolage Grotesque"; font-style: normal; font-display: swap; font-weight: 200 800; src: url("/fonts/bricolage-grotesque-latin.woff2") format("woff2"); }' : ""}
</style>
</head>
<body>
<a class="skip" href="#main" data-i18n="skip">${escapeHtml(copy.skip)}</a>
<div class="shell">
<header class="nav-edge">
<a class="brand" href="${brandHref}" aria-label="Takoserver">${takoMark(24)}<span>takoserver</span></a>
<nav class="nav-actions" aria-label="${escapeHtml(copy.navPrimary)}" data-i18n-aria-label="navPrimary">
<a class="nav-link" href="${signInHref}" data-i18n="navSignIn">${escapeHtml(copy.navSignIn)}</a>
<a class="nav-link" href="${REPOSITORY}">GitHub</a>
</nav>
</header>

<main id="main" tabindex="-1">
<section class="hero" aria-labelledby="headline">
<div class="hero-copy">
<h1 id="headline">Takoserver</h1>
${text("lead", "p", ' class="lead"')}
${text("lede", "p", ' class="lede"')}
<div class="actions">
<a class="btn btn-primary" href="${signInHref}" data-i18n="heroSignIn">${escapeHtml(copy.heroSignIn)}</a>
<a class="btn btn-secondary" href="${INSTALL_GUIDE}" data-i18n="heroSelfHost">${escapeHtml(copy.heroSelfHost)}</a>
</div>
${hostBar}
</div>
<div class="proof">
<div class="proof-head"><span>main.tf</span><span>takoform.com/v1</span></div>
<pre tabindex="0">provider "takoform" {
  endpoint = "${endpointOrigin}"
}

resource "takoform_module_worker" "app" {
  name = "hello"
}

resource "takoform_sqlite_database" "db" {
  name = "hello-db"
}</pre>
<p class="proof-cmd">$ tofu init &amp;&amp; tofu apply</p>
</div>
</section>

<section class="band" id="forms" aria-labelledby="forms-title">
${text("formsTitle", "h2", ' id="forms-title"')}
${text("formsIntro", "p", ' class="band-intro"')}
<table class="spec-sheet">
<tbody>
${specRows}
</tbody>
</table>
${showFootnote ? text("formsFootnote", "p", ' class="footnote"') : ""}
</section>

<section class="band-tight" id="run" aria-label="Hosted and Self-host">
<div class="split">
<div class="split-col">
${text("hostedTitle", "h2")}
${text("hostedBody", "p")}
<p class="links">
<a class="text-link" href="${accountHref}" data-i18n="hostedAccount">${escapeHtml(copy.hostedAccount)}</a>
<a class="text-link" href="${base}${safeV1BasePath}/offerings" data-i18n="hostedOfferings">${escapeHtml(copy.hostedOfferings)}</a>
<a class="text-link" href="/terms" data-i18n="hostedTerms">${escapeHtml(copy.hostedTerms)}</a>
</p>
</div>
<div class="split-col">
${text("selfHostTitle", "h2")}
${text("selfHostBody", "p")}
<div class="cmd"><pre tabindex="0">git clone ${REPOSITORY}
cd takoserver
bun install --frozen-lockfile
bun --no-env-file src/entry-bun.ts</pre></div>
<p class="links">
<a class="text-link" href="${INSTALL_GUIDE}" data-i18n="selfHostGuide">${escapeHtml(copy.selfHostGuide)}</a>
<a class="text-link" href="${DOCKER_GUIDE}" data-i18n="selfHostDocker">${escapeHtml(copy.selfHostDocker)}</a>
<a class="text-link" href="${readmeHref}" data-locale-href-en="${README_EN}" data-locale-href-ja="${README_JA}" data-i18n="selfHostReadme">${escapeHtml(copy.selfHostReadme)}</a>
<a class="text-link" href="${PROVIDER_REGISTRY}" data-i18n="providerLink">${escapeHtml(copy.providerLink)}</a>
</p>
</div>
</div>
</section>
</main>

<footer>
<span class="footer-meta"><span class="footer-brand">takoserver</span><span>&middot;</span><a href="${LICENSE_URL}">AGPL-3.0</a></span>
<nav class="footer-links" aria-label="${escapeHtml(copy.navFooter)}" data-i18n-aria-label="navFooter">
<a href="${TAKOFORM}">Takoform v1</a>
<a href="${EDGE_FORMS}">Edge Forms</a>
<a href="${base}${safeV1BasePath}/offerings" data-i18n="offeringsLink">${escapeHtml(copy.offeringsLink)}</a>
<a href="/terms" data-i18n="termsLink">${escapeHtml(copy.termsLink)}</a>
<a href="/payment-methods/org-wallet/1.0.0" data-i18n="paymentMethodLink">${escapeHtml(copy.paymentMethodLink)}</a>
<a href="${REPOSITORY}">GitHub</a>
</nav>
</footer>
</div>
<script>
const messages=${JSON.stringify(pageMessages).replaceAll("<", "\\u003c")};
const pathLocale=location.pathname.split("/")[1];
const setLocale=(locale)=>{const lang=locale==="ja"?"ja":"en";document.documentElement.lang=lang;for(const selector of['meta[name="description"]','meta[property="og:description"]','meta[name="twitter:description"]'])document.querySelector(selector).content=messages[lang].description;for(const node of document.querySelectorAll("[data-i18n]"))node.textContent=messages[lang][node.dataset.i18n];for(const node of document.querySelectorAll("[data-i18n-aria-label]"))node.setAttribute("aria-label",messages[lang][node.dataset.i18nAriaLabel]);for(const node of document.querySelectorAll("[data-locale-href-en]"))node.href=lang==="ja"?node.dataset.localeHrefJa:node.dataset.localeHrefEn};
const browserLocale=(navigator.languages??[navigator.language]).map(language=>String(language).toLowerCase().split("-")[0]).find(language=>language==="ja"||language==="en")??"en";
setLocale(pathLocale==="ja"||pathLocale==="en"?pathLocale:browserLocale);
${siteAssets ? "" : 'for(const node of document.querySelectorAll("[data-origin]"))node.textContent=location.origin;'}
</script>
</body>
</html>
`;
}

const staticDocumentShell = (input: {
  readonly title: string;
  readonly description: string;
  readonly canonicalPath: string;
  readonly heading: string;
  readonly lede: string;
  readonly body: string;
  readonly options?: StaticDocumentOptions;
}): string => {
  const options = input.options ?? {};
  const siteAssets =
    options.siteAssets ?? (options.apiOrigin !== null && options.hostOrigin === undefined);
  const v1BasePath = normalizeV1BasePath(options.v1BasePath);
  const safeApiOrigin = options.apiOrigin ? escapeHtml(options.apiOrigin) : null;
  const safeHostOrigin = options.hostOrigin ? escapeHtml(options.hostOrigin) : null;
  const safeV1BasePath = escapeHtml(v1BasePath);
  const base = safeApiOrigin ?? safeHostOrigin ?? "";
  const accountBase = safeApiOrigin ?? "";
  const accountHref = `${accountBase}/account`;
  const canonicalUrl = `https://takoserver.com${input.canonicalPath}`;
  const pageUrl = safeHostOrigin ? `${safeHostOrigin}${input.canonicalPath}` : canonicalUrl;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${escapeHtml(input.title)}</title>
<meta name="description" content="${escapeHtml(input.description)}">
<meta property="og:title" content="${escapeHtml(input.title)}">
<meta property="og:description" content="${escapeHtml(input.description)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Takoserver">
<meta property="og:url" content="${pageUrl}">
${siteAssets ? `<link rel="canonical" href="${canonicalUrl}">` : '<meta name="robots" content="noindex">'}
<meta name="color-scheme" content="light dark">
<link rel="icon" href="${FAVICON_HREF}">
${siteAssets ? '<link rel="preload" href="/fonts/bricolage-grotesque-latin.woff2" as="font" type="font/woff2" crossorigin>' : ""}
<style>${pageStyles}
${siteAssets ? '@font-face { font-family: "Bricolage Grotesque"; font-style: normal; font-display: swap; font-weight: 200 800; src: url("/fonts/bricolage-grotesque-latin.woff2") format("woff2"); }' : ""}
</style>
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<div class="shell">
<header class="nav-edge">
<a class="brand" href="/" aria-label="Takoserver">${takoMark(24)}<span>takoserver</span></a>
<nav class="nav-actions" aria-label="Primary">
<a class="nav-link" href="${accountHref}">Account</a>
<a class="nav-link" href="${REPOSITORY}">GitHub</a>
</nav>
</header>
<main id="main" tabindex="-1" class="doc-body">
<header class="doc-head">
<h1>${escapeHtml(input.heading)}</h1>
<p class="doc-lede">${escapeHtml(input.lede)}</p>
</header>
${input.body}
</main>
<footer>
<span class="footer-meta"><span class="footer-brand">takoserver</span><span>&middot;</span><a href="${LICENSE_URL}">AGPL-3.0-or-later</a></span>
<nav class="footer-links" aria-label="Links">
<a href="/">Home</a>
<a href="/terms">Terms</a>
<a href="/payment-methods/org-wallet/1.0.0">Payment method</a>
<a href="${base}${safeV1BasePath}/offerings">Offerings</a>
<a href="${accountHref}">Account</a>
<a href="${REPOSITORY}">GitHub</a>
</nav>
</footer>
</div>
</body>
</html>
`;
};

/**
 * Static zero-JS Terms of Service page served at `/terms` (and `/terms/`) by
 * both the Host Worker and the static apex site (`takoserver.com`).
 */
export function termsHtml(options: StaticDocumentOptions = {}): string {
  const v1BasePath = normalizeV1BasePath(options.v1BasePath);
  const safeApiOrigin = options.apiOrigin ? escapeHtml(options.apiOrigin) : null;
  const safeHostOrigin = options.hostOrigin ? escapeHtml(options.hostOrigin) : null;
  const safeV1BasePath = escapeHtml(v1BasePath);
  const base = safeApiOrigin ?? safeHostOrigin ?? "";
  const accountHref = `${safeApiOrigin ?? ""}/account`;

  const body = `
<section class="doc-section" id="scope">
<h2>1. Service Scope &amp; Machine-Readable Discovery</h2>
<p>Takoserver Hosted operates an independent Takoform v1 (<code>takoform.com/v1</code>) Host on Host-owned supply. Takoserver is not a BYOC control plane and never asks for your cloud-provider credentials.</p>
<p>Live supported Edge Forms, published Offerings, pricing revisions, tax handling, and settlement limits are advertised machine-readably at <a href="${base}/.well-known/takoform"><code>GET /.well-known/takoform</code></a>, <a href="${base}${safeV1BasePath}/forms"><code>GET ${safeV1BasePath}/forms</code></a>, and <a href="${base}${safeV1BasePath}/offerings"><code>GET ${safeV1BasePath}/offerings</code></a>.</p>
</section>

<section class="doc-section" id="billing">
<h2>2. Prepaid Organization Wallet Billing (USD)</h2>
<p>Paid metered Resources on Takoserver Hosted are billed in <code>USD</code> at micro-dollar precision (<code>billingPrecision: 6</code>) using the <a href="/payment-methods/org-wallet/1.0.0"><code>https://takoserver.com/payment-methods/org-wallet/1.0.0</code></a> payment method.</p>
<ul>
<li>Organizations pre-fund their shared USD wallet via Stripe Checkout at <a href="${accountHref}"><code>/account</code></a> and manage payment methods and receipts in Stripe Billing Portal.</li>
<li>Postpaid billing is not supported. Standing and windowed Allowances require prepaid Organization Wallet balance.</li>
<li>Unit prices and billing precision are pinned per immutable Offering revision before you bind a Resource.</li>
</ul>
</section>

<section class="doc-section" id="taxes">
<h2>3. Taxes (<code>taxMode: &quot;exclusive&quot;</code>)</h2>
<p>Published Offering unit prices exclude applicable taxes (<code>taxMode: &quot;exclusive&quot;</code>). Any applicable sales tax, VAT, or similar government levy is calculated and disclosed prior to payment confirmation or checkout settlement.</p>
</section>

<section class="doc-section" id="refunds">
<h2>4. Refund Policy (<code>refundPolicy: &quot;credit_only&quot;</code>)</h2>
<p>When a Takoform v1 Allowance closes, usage metering drains and freezes, exact billed USD micros are settled, and any unused prepaid escrow is returned to the Organization&apos;s wallet as non-expiring purchased USD credit.</p>
<p>Prepaid Organization Wallet balances are refundable only as Organization Wallet credit (<code>credit_only</code>) and are not refunded to the original payment instrument, except where a cash refund is required by applicable law. Failed resource operations release holds at $0.</p>
</section>

<section class="doc-section" id="exit-grace">
<h2>5. Exit Grace Period (24 Hours / <code>86400s</code>)</h2>
<p>When an Allowance is closed, exhausted, or expires, bound Resources are not immediately destroyed. Resources enter a minimum 24-hour (<code>86400</code> seconds) Exit Grace Period with a visible <code>exitDeadline</code> timestamp.</p>
<p>During the Exit Grace Period, the Principal may attach a new funded Allowance, export data, or <code>DELETE</code> bound Resources at no additional charge.</p>
</section>

<section class="doc-section" id="fair-use">
<h2>6. Fair Use &amp; Abuse Suspension (Takoform v1 Settlement &sect;7)</h2>
<p>You may not use Takoserver Hosted for unlawful activity, unauthorized network scanning or attack traffic, malware distribution, credential abuse, or attempts to bypass Host isolation, rate limits, or capacity boundaries.</p>
<p>If Takoserver suspends execution for abuse or a policy violation, active execution is halted while preserving a data-export window in accordance with Takoform v1 Settlement &sect;7, except where immediate deletion or preservation lock is required by law or to prevent ongoing harm.</p>
</section>

<section class="doc-section" id="open-source">
<h2>7. Open-Source Software &amp; Self-Host Portability</h2>
<p>Takoserver&apos;s Host software is open source under <a href="${LICENSE_URL}"><code>AGPL-3.0-or-later</code></a>. Infrastructure definitions use the portable Takoform v1 Edge Forms 1.0.0 contract so you can self-host Takoserver on your own infrastructure or move workloads to any other conforming Takoform v1 Host.</p>
<p class="links"><a class="text-link" href="/payment-methods/org-wallet/1.0.0">Payment method spec</a><a class="text-link" href="${accountHref}">Account</a><a class="text-link" href="${SECURITY_POLICY}">Security policy</a><a class="text-link" href="${LICENSE_URL}">AGPL-3.0-or-later</a></p>
</section>`;

  return staticDocumentShell({
    title: "Terms of Service | Takoserver",
    description:
      "Takoserver Hosted Takoform v1 Terms of Service: prepaid USD Organization Wallet billing, credit_only refund policy, taxMode exclusive, 24-hour (86400s) Exit Grace Period, Settlement §7 export window protection, and AGPL-3.0-or-later self-host portability.",
    canonicalPath: "/terms",
    heading: "Terms of Service",
    lede: "Commercial and operational terms for Takoserver Hosted Takoform v1 service. Machine-readable settlement limits, active Offerings, and this termsUrl are published at GET /.well-known/takoform.",
    body,
    options,
  });
}

/**
 * Static zero-JS Payment Method Specification page served at
 * `/payment-methods/org-wallet/1.0.0` (and with trailing slash) by both the
 * Host Worker and the static apex site (`takoserver.com`).
 */
export function orgWalletPaymentMethodHtml(options: StaticDocumentOptions = {}): string {
  const v1BasePath = normalizeV1BasePath(options.v1BasePath);
  const safeApiOrigin = options.apiOrigin ? escapeHtml(options.apiOrigin) : null;
  const safeHostOrigin = options.hostOrigin ? escapeHtml(options.hostOrigin) : null;
  const safeV1BasePath = escapeHtml(v1BasePath);
  const base = safeApiOrigin ?? safeHostOrigin ?? "";
  const accountHref = `${safeApiOrigin ?? ""}/account`;

  const body = `
<section class="doc-section" id="contract">
<h2>1. Declared Payment Method Contract</h2>
<p>This document specifies the canonical Takoform v1 Settlement Payment Method identified by the <code>ExactUrl</code> <code>https://takoserver.com/payment-methods/org-wallet/1.0.0</code>.</p>
<table class="spec-table">
<tbody>
<tr><th scope="row">method</th><td><code>https://takoserver.com/payment-methods/org-wallet/1.0.0</code></td></tr>
<tr><th scope="row">label</th><td><code>Organization wallet</code></td></tr>
<tr><th scope="row">asset</th><td><code>USD</code></td></tr>
<tr><th scope="row">billingModel</th><td><code>prepaid</code></td></tr>
<tr><th scope="row">settlementQuantum</th><td><code>0.000001</code> (1 USD micro)</td></tr>
<tr><th scope="row">minAmount</th><td><code>0.000001</code></td></tr>
<tr><th scope="row">maxAmount</th><td><code>90071992547409.91</code></td></tr>
<tr><th scope="row">supportsStanding</th><td><code>true</code></td></tr>
<tr><th scope="row">maxWindowSeconds</th><td><code>null</code> (unbounded standing Allowances supported via prepaid escrow)</td></tr>
<tr><th scope="row">supportsTopUp</th><td><code>true</code></td></tr>
<tr><th scope="row">refundPolicy</th><td><code>credit_only</code></td></tr>
<tr><th scope="row">autonomous</th><td><code>true</code></td></tr>
<tr><th scope="row">challengeRequired</th><td><code>false</code></td></tr>
</tbody>
</table>
</section>

<section class="doc-section" id="funding">
<h2>2. Funding Source &amp; Principal Binding</h2>
<p>The Organization Wallet rail draws exclusively from the authenticated Organization Principal&apos;s (<code>org:&lt;organizationId&gt;</code>) prepaid, non-expiring purchased USD wallet balance.</p>
<ul>
<li>Organizations add funds to their shared USD wallet via Stripe Checkout at <a href="${accountHref}"><code>/account</code></a> and manage payment methods and receipts through Stripe Billing Portal.</li>
<li>Because wallet funds are pre-deposited before Allowance creation, opening or topping up an Allowance executes autonomously (<code>autonomous: true</code>, <code>challengeRequired: false</code>) with no interactive browser redirect.</li>
<li>Only non-expiring purchased USD wallet credit is eligible to back Allowance escrow, ensuring unused balances returned on Allowance close remain non-expiring purchased credit.</li>
</ul>
</section>

<section class="doc-section" id="lifecycle">
<h2>3. Allowance Lifecycle</h2>
<ul>
<li><strong>Open (<code>POST ${safeV1BasePath}/allowances</code>):</strong> Accepts <code>asset: &quot;USD&quot;</code>, <code>method: &quot;https://takoserver.com/payment-methods/org-wallet/1.0.0&quot;</code>, and a positive whole USD-micro <code>maxAmount</code> (at least <code>0.000001</code>), with either a finite <code>windowSeconds</code> or standing <code>windowSeconds: null</code>. Atomically reserves and escrows funds under the request&apos;s <code>Idempotency-Key</code>. Insufficient balance fails closed without creating partial funding.</li>
<li><strong>Top-up / extend (<code>POST ${safeV1BasePath}/allowances/{id}/fund</code>):</strong> Adds whole USD-micro prepaid escrow (<code>supportsTopUp: true</code>) or extends a finite window when existing backing covers the extended deadline.</li>
<li><strong>Close (<code>POST ${safeV1BasePath}/allowances/{id}/close</code>):</strong> Drains and freezes metered usage at <code>billingPrecision: 6</code>, settles exact billed USD micros, and credits any unused prepaid escrow back to the Organization&apos;s non-expiring purchased wallet balance (<code>refundPolicy: &quot;credit_only&quot;</code>).</li>
</ul>
</section>

<section class="doc-section" id="references">
<h2>4. Related Resources</h2>
<p>Use of this payment method is governed by the <a href="/terms">Takoserver Terms of Service</a> (<code>taxMode: &quot;exclusive&quot;</code>, 24-hour / <code>86400s</code> Exit Grace Period).</p>
<p class="links"><a class="text-link" href="/terms">Terms of Service</a><a class="text-link" href="${accountHref}">Account</a><a class="text-link" href="${base}${safeV1BasePath}/offerings">Offerings</a><a class="text-link" href="${base}/.well-known/takoform">Discovery</a></p>
</section>`;

  return staticDocumentShell({
    title: "Organization Wallet Payment Method 1.0.0 | Takoserver",
    description:
      "Takoform v1 Payment Method specification for https://takoserver.com/payment-methods/org-wallet/1.0.0: prepaid USD Organization Wallet funded via Stripe Checkout at /account.",
    canonicalPath: "/payment-methods/org-wallet/1.0.0",
    heading: "Organization Wallet (1.0.0)",
    lede: "Canonical ExactUrl specification for https://takoserver.com/payment-methods/org-wallet/1.0.0: autonomous prepaid USD Settlement Allowances backed by an Organization's shared wallet funded via Stripe Checkout at /account.",
    body,
    options,
  });
}

/**
 * The missing-page response, in the same visual system: one page for every
 * missing address. It reads in the language the rest of the site would:
 * Japanese under /ja/, English under /en/, and otherwise the browser's first
 * choice of the two.
 */
export function notFoundHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>404 | Takoserver</title>
<meta name="robots" content="noindex">
<meta name="color-scheme" content="light dark">
<link rel="icon" href="${FAVICON_HREF}">
<style>${pageStyles}</style>
</head>
<body class="error">
<main>
<a class="brand" href="/" aria-label="Takoserver">${takoMark(24)}<span>takoserver</span></a>
<p class="code-label">404</p>
<h1 data-404="title">Page not found</h1>
<p data-404="body">This address does not name a page on takoserver.com.</p>
<a class="btn btn-primary" href="/" data-404="back">Back to takoserver.com</a>
</main>
<script>
const ja={title:"ページが見つかりません",body:"このアドレスにtakoserver.comのページはありません。",back:"takoserver.comに戻る"};
const first=location.pathname.split("/")[1];
const browser=(navigator.languages??[navigator.language]).map(l=>String(l).toLowerCase().split("-")[0]).find(l=>l==="ja"||l==="en");
if(first==="ja"||(first!=="en"&&browser==="ja")){document.documentElement.lang="ja";for(const node of document.querySelectorAll("[data-404]"))node.textContent=ja[node.dataset["404"]];for(const link of document.querySelectorAll('[data-404="back"],.brand'))link.href="/ja/";}
</script>
</body>
</html>
`;
}
