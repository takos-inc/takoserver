/**
 * The page Takoserver shows a person who arrives without an application.
 *
 * One page, rendered in two places: a Host answers it at its own root (`/`),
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
   * rendered by a live Host. When provided, only those active Forms are listed
   * in the Host status panel.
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
const LICENSE_URL = `${REPOSITORY}/blob/main/LICENSE`;
const SECURITY_POLICY = `${REPOSITORY}/blob/main/SECURITY.md`;
const INSTALL_GUIDE = `${REPOSITORY}/blob/main/docs/self-host-operations.md#first-install-and-first-use`;
const DOCKER_GUIDE = `${REPOSITORY}/blob/main/docs/self-host-docker.md`;
const TAKOFORM = "https://takoform.com";
const PROVIDER_REPO = "https://github.com/takos-inc/terraform-provider-edge";

const landingMessages = {
  en: {
    description:
      "Takoserver is the open-source Takoform-native PaaS. Deploy apps straight from OpenTofu definitions on managed cloud or your own Linux server.",
    skip: "Skip to content",
    navPrimary: "Primary",
    navAccount: "Sign in",
    navFooter: "Links",
    lead: "The open-source Takoform-native PaaS.",
    lede: "Deploy apps straight from OpenTofu definitions: on managed cloud or your own Linux server.",
    heroAccount: "Open Console / Sign in",
    heroStart: "Get started",
    heroSource: "Source code",
    hereTitle: "This is a Takoserver Host",
    hereBody: "Deploy with OpenTofu or any Takoform v1 (takoform.com/v1) client at this endpoint:",
    hereAccount: "Open account",
    hereDiscovery: "Discovery",
    hereForms: "Forms",
    hereOfferings: "Offerings",
    hereActiveSummary: "",
    featuresTitle: "What runs on Takoserver",
    featuresIntro:
      "Everything your app needs (compute, data, and background execution) declared in one place and run natively.",
    workersTitle: "Workers and HTTPS",
    workersBody:
      "Deploy web apps and APIs behind HTTPS with immutable versions, weighted rollouts, and scheduled triggers.",
    dataTitle: "Databases and storage",
    dataBody:
      "Built-in SQLite databases with schema migrations, edge KV namespaces, and object storage buckets bound directly to your Workers.",
    asyncTitle: "Queues, Actors, and Workflows",
    asyncBody:
      "At-least-once queues and consumers, stateful Actors, and durable Workflows for reliable background and multi-step execution.",
    nativeTitle: "Takoform-native",
    nativeBody:
      "No proprietary YAML or dashboard lock-in. Every resource follows the open Takoform standard and deploys directly with OpenTofu.",
    deployTitle: "Deploy with OpenTofu",
    deployBody:
      "No proprietary deploy CLI to learn. Write standard OpenTofu definitions and ship updates with the workflow you already use.",
    deployProvider: "OpenTofu provider",
    deploySpec: "About Takoform",
    runTitle: "On managed cloud, or on your own server",
    cloudTitle: "Takoserver Cloud",
    cloudBody:
      "Ship apps immediately with no servers to maintain. Start with a $1.50/month free tier for your personal organization, with no credit card required. Paid plans and wallet top-ups are coming soon.",
    cloudAccount: "Open Console / Sign in",
    cloudTerms: "Terms",
    cloudPrivacy: "Privacy",
    selfHostTitle: "Open-source self-host",
    selfHostBody:
      "The server itself is open source under AGPL-3.0. Run it on your own Linux machine or in Docker with the exact same definitions.",
    selfHostGuide: "Self-host guide",
    selfHostDocker: "Docker",
    selfHostSource: "Source code",
    footerTerms: "Terms",
    footerPrivacy: "Privacy",
  },
  ja: {
    description:
      "Takoserver はオープンソースの Takoform ネイティブ PaaS です。OpenTofu の定義から、クラウドでも自分のサーバーでもそのまま動かせます。",
    skip: "本文へ移動",
    navPrimary: "主要リンク",
    navAccount: "サインイン",
    navFooter: "関連リンク",
    lead: "オープンソースの Takoform ネイティブ PaaS。",
    lede: "OpenTofu の定義から、クラウドでも自分のサーバーでもそのまま動かせます。",
    heroAccount: "コンソールを開く / サインイン",
    heroStart: "始め方",
    heroSource: "ソースコード",
    hereTitle: "ここは Takoserver の Host です",
    hereBody:
      "OpenTofu や Takoform v1（takoform.com/v1）対応クライアントから、このエンドポイントへデプロイできます。",
    hereAccount: "アカウントを開く",
    hereDiscovery: "ディスカバリー",
    hereForms: "対応 Form",
    hereOfferings: "料金仕様",
    hereActiveSummary: "",
    featuresTitle: "動かせるもの",
    featuresIntro:
      "Web アプリからバックグラウンド処理まで、必要な実行基盤をひとつの定義にまとめられます。",
    workersTitle: "Worker と HTTPS 公開",
    workersBody:
      "Web アプリや API をデプロイし、HTTPS ですぐに公開できます。バージョン切り替え、重み付け配信、定期実行に対応します。",
    dataTitle: "データベースとストレージ",
    dataBody:
      "Worker からそのまま使える SQLite データベース、マイグレーション適用、エッジ KV、オブジェクトストレージを用意しています。",
    asyncTitle: "キュー・Actor・Workflow",
    asyncBody:
      "非同期処理のキュー、状態を持つ Actor、長時間動く Workflow を組み合わせて動かせます。",
    nativeTitle: "Takoform ネイティブ",
    nativeBody:
      "ベンダー独自の管理画面や設定ファイルに閉じ込めません。すべてのリソースをオープンな Takoform 仕様と OpenTofu でそのまま扱えます。",
    deployTitle: "OpenTofu でそのままデプロイ",
    deployBody:
      "専用の CLI を覚え直す必要はありません。OpenTofu の定義を書くだけで、計画から適用、更新まで普段どおりの手順で完結します。",
    deployProvider: "OpenTofu プロバイダー",
    deploySpec: "Takoform について",
    runTitle: "クラウドでも、自分のサーバーでも",
    cloudTitle: "Takoserver クラウド",
    cloudBody:
      "インフラの構築や保守なしで、すぐアプリを動かせます。個人 Organization 向けの無料枠（毎月 $1.50 の無料クレジット）をクレジットカード不要で始められます。有料プランは順次提供予定です。",
    cloudAccount: "コンソールを開く / サインイン",
    cloudTerms: "利用規約",
    cloudPrivacy: "プライバシーポリシー",
    selfHostTitle: "オープンソースでセルフホスト",
    selfHostBody:
      "サーバー本体は AGPL-3.0 のオープンソースです。自分の Linux マシンや Docker に立てて、同じ定義をそのまま動かせます。",
    selfHostGuide: "導入手順",
    selfHostDocker: "Docker",
    selfHostSource: "ソースコード",
    footerTerms: "利用規約",
    footerPrivacy: "プライバシーポリシー",
  },
} as const;

const FEATURE_ROWS = [
  { title: "workersTitle", body: "workersBody" },
  { title: "dataTitle", body: "dataBody" },
  { title: "asyncTitle", body: "asyncBody" },
  { title: "nativeTitle", body: "nativeBody" },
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

function normalizeFormLabel(value: string): string {
  const match = /^https:\/\/edge\.forms\.takoform\.com\/forms\/([^/]+)\/([^/]+)\/?$/u.exec(
    value.trim(),
  );
  if (match?.[1] && match[2]) return `${match[1]} ${match[2]}`;
  return value.trim();
}

/** The product mark: the pixel tako, drawn once so the page can place it
 *  at any scale without duplicating rects. */
const TAKO_RECTS =
  '<rect x="9" y="0" width="17" height="8" fill="var(--accent)"/><rect x="8" y="1" width="1" height="30" fill="var(--accent)"/><rect x="26" y="1" width="1" height="33" fill="var(--accent)"/><rect x="7" y="2" width="1" height="30" fill="var(--accent)"/><rect x="27" y="2" width="1" height="30" fill="var(--accent)"/><rect x="6" y="3" width="1" height="31" fill="var(--accent)"/><rect x="28" y="3" width="1" height="22" fill="var(--accent)"/><rect x="29" y="4" width="1" height="20" fill="var(--accent)"/><rect x="5" y="5" width="1" height="29" fill="var(--accent)"/><rect x="4" y="6" width="1" height="15" fill="var(--accent)"/><rect x="30" y="6" width="1" height="17" fill="var(--accent)"/><rect x="3" y="7" width="1" height="13" fill="var(--accent)"/><rect x="31" y="7" width="1" height="15" fill="var(--accent)"/><rect x="2" y="8" width="1" height="9" fill="var(--accent)"/><rect x="9" y="8" width="4" height="23" fill="var(--accent)"/><rect x="15" y="8" width="5" height="3" fill="var(--accent)"/><rect x="22" y="8" width="4" height="23" fill="var(--accent)"/><rect x="32" y="8" width="1" height="13" fill="var(--accent)"/><rect x="1" y="10" width="1" height="4" fill="var(--accent)"/><rect x="13" y="10" width="2" height="21" fill="var(--accent)"/><rect x="20" y="10" width="2" height="24" fill="var(--accent)"/><rect x="33" y="10" width="1" height="10" fill="var(--accent)"/><rect x="17" y="11" width="3" height="20" fill="var(--accent)"/><rect x="16" y="12" width="1" height="1" fill="var(--accent)"/><rect x="15" y="14" width="1" height="20" fill="var(--accent)"/><rect x="16" y="16" width="1" height="18" fill="var(--accent)"/><rect x="0" y="20" width="3" height="2" fill="var(--accent)"/><rect x="1" y="22" width="2" height="2" fill="var(--accent)"/><rect x="3" y="23" width="2" height="8" fill="var(--accent)"/><rect x="2" y="24" width="1" height="2" fill="var(--accent)"/><rect x="28" y="27" width="1" height="4" fill="var(--accent)"/><rect x="29" y="28" width="1" height="3" fill="var(--accent)"/><rect x="2" y="29" width="1" height="2" fill="var(--accent)"/><rect x="30" y="29" width="1" height="2" fill="var(--accent)"/><rect x="1" y="30" width="1" height="1" fill="var(--accent)"/><rect x="31" y="30" width="1" height="1" fill="var(--accent)"/><rect x="10" y="31" width="3" height="1" fill="var(--accent)"/><rect x="17" y="31" width="1" height="1" fill="var(--accent)"/><rect x="22" y="31" width="1" height="1" fill="var(--accent)"/><rect x="25" y="31" width="1" height="3" fill="var(--accent)"/><rect x="10" y="32" width="2" height="2" fill="var(--accent)"/><rect x="13" y="8" width="2" height="2" fill="var(--mark-face)"/><rect x="20" y="8" width="2" height="2" fill="var(--mark-face)"/><rect x="15" y="11" width="2" height="1" fill="var(--mark-face)"/><rect x="15" y="12" width="1" height="2" fill="var(--mark-face)"/><rect x="16" y="13" width="1" height="3" fill="var(--mark-face)"/>';
const takoMark = (size: number, cls = "") =>
  `<svg viewBox="0 0 34 34" width="${size}" height="${size}" shape-rendering="crispEdges"${cls ? ` class="${cls}"` : ""} aria-hidden="true">${TAKO_RECTS}</svg>`;
const FAVICON_HREF = `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 34 34" shape-rendering="crispEdges">${TAKO_RECTS.replaceAll("var(--accent)", "#b0301f").replaceAll("var(--mark-face)", "#17100f")}</svg>`,
)}`;

/*
 * Takoserver's neutral visual system: white and near-black dark surfaces that
 * follow the device, with the pixel tako's restrained red as the sole accent.
 * Content sits in a calm 1160px column with a centered hero and pill actions.
 */
const pageStyles = `
:root {
  color-scheme: light dark;
  --ink-1: #18181b; --ink-2: #56565d; --ink-3: #6b6b73;
  --surface-0: #ffffff; --surface-2: #f5f5f6; --surface-3: #ececee;
  --line-1: #e7e7ea; --line-2: #d6d6da;
  --accent: #b0301f; --mark-face: #ffffff;
  --sans: ui-sans-serif, system-ui, -apple-system, "Segoe UI", "Helvetica Neue", "Hiragino Sans", "Noto Sans JP", sans-serif;
  --display: "Bricolage Grotesque", var(--sans);
  --mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --ink-1: #f3f3f4; --ink-2: #b2b2ba; --ink-3: #929299;
    --surface-0: #0a0a0b; --surface-2: #161618; --surface-3: #1f1f22;
    --line-1: #2a2a2e; --line-2: #3a3a40;
    --accent: #e45c46; --mark-face: #161618;
  }
}
* { box-sizing: border-box; }
html, body { overflow-x: clip; }
body { margin: 0; background: var(--surface-0); color: var(--ink-1); font: 400 16px/1.8 var(--sans); -webkit-font-smoothing: antialiased; letter-spacing: -0.01em; }
a { color: inherit; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 4px; }
.shell { width: min(1160px, calc(100% - 80px)); margin: 0 auto; }
.skip { position: absolute; top: -100px; left: 16px; padding: 8px 12px; background: var(--surface-0); z-index: 2; }
.skip:focus { top: 12px; }

.top { min-height: 88px; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px 24px; padding: 12px 0; }
.brand { display: inline-flex; align-items: center; gap: 10px; min-height: 44px; font-size: 17px; font-weight: 550; letter-spacing: -0.035em; text-decoration: none; white-space: nowrap; }
.brand svg { flex: none; }
.top-nav { display: flex; align-items: center; flex-wrap: wrap; gap: 0 24px; }
.top-link { display: inline-flex; align-items: center; min-height: 44px; font-size: 13px; color: var(--ink-2); text-decoration: none; white-space: nowrap; }
.top-link:hover { color: var(--ink-1); }

.hero { padding: 76px 0 40px; text-align: center; }
.hero-title { display: flex; align-items: center; justify-content: center; gap: 20px; }
.hero-title svg { width: 56px; height: 56px; flex: none; }
h1 { margin: 0; font-family: var(--display); font-size: clamp(42px, 5.5vw, 68px); font-weight: 500; line-height: 1.15; letter-spacing: -0.055em; overflow-wrap: anywhere; min-width: 0; }
.lead { margin: 24px auto 0; font-size: clamp(20px, 2.2vw, 26px); font-weight: 500; line-height: 1.55; color: var(--ink-1); white-space: pre-line; text-wrap: balance; word-break: auto-phrase; }
.lede { margin: 18px auto 0; max-width: 44em; color: var(--ink-2); font-size: 15px; line-height: 1.9; text-wrap: balance; word-break: auto-phrase; }
.actions { display: flex; justify-content: center; align-items: center; gap: 12px; margin-top: 32px; flex-wrap: wrap; }
.pill { display: inline-flex; align-items: center; justify-content: center; gap: 10px; min-height: 48px; padding: 12px 24px; border-radius: 999px; font-size: 14px; font-weight: 500; text-decoration: none; white-space: nowrap; transition: opacity 120ms ease-out, border-color 120ms ease-out; }
.pill.external::after { content: "\\2197"; }
.pill.primary { background: var(--ink-1); color: var(--surface-0); border: 1px solid var(--ink-1); }
.pill.secondary { background: var(--surface-2); border: 1px solid var(--line-1); }
.pill:active { opacity: 0.72; }
@media (hover: hover) { .pill.primary:hover { opacity: 0.86; } .pill.secondary:hover { border-color: var(--ink-3); } }

.here { margin: 40px auto 0; max-width: 760px; padding: 28px 32px; text-align: left; background: var(--surface-2); border: 1px solid var(--line-1); border-radius: 18px; }
.here h2 { font-size: clamp(20px, 2.2vw, 24px); }
.here p { margin: 12px 0 0; color: var(--ink-2); font-size: 14px; }
.here .address { margin-top: 10px; overflow-wrap: anywhere; color: var(--ink-1); font: 13.5px/1.6 var(--mono); }
.here .actions { justify-content: flex-start; margin-top: 20px; }
.here .host-forms { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 14px; }
.here .host-forms code { padding: 3px 9px; border: 1px solid var(--line-1); border-radius: 999px; background: var(--surface-0); color: var(--ink-2); font: 12px/1.6 var(--mono); white-space: nowrap; }

section.block { padding: 96px 0 0; scroll-margin-top: 24px; }
h2 { margin: 0; font-family: var(--display); font-size: clamp(28px, 3.2vw, 40px); font-weight: 500; line-height: 1.3; letter-spacing: -0.045em; text-wrap: balance; word-break: auto-phrase; }
.intro { margin: 16px 0 0; max-width: 44em; color: var(--ink-2); font-size: 15px; }
h3 { margin: 0; font-size: 17px; font-weight: 600; letter-spacing: -0.02em; }

.features { margin: 40px 0 0; padding: 0; border-top: 1px solid var(--line-1); }
.features > div { display: grid; grid-template-columns: minmax(0, 0.85fr) minmax(0, 1.65fr); gap: 12px 48px; padding: 28px 0; border-bottom: 1px solid var(--line-1); align-items: baseline; }
.features dt { margin: 0; }
.features dd { margin: 0; color: var(--ink-2); font-size: 15px; line-height: 1.8; max-width: 46em; }

.deploy { display: grid; grid-template-columns: minmax(0, 0.95fr) minmax(0, 1.05fr); gap: 48px; margin-top: 32px; align-items: start; }
.deploy-copy { min-width: 0; }
.deploy-copy p { margin: 0; color: var(--ink-2); font-size: 15px; line-height: 1.85; max-width: 38em; }
.code { display: grid; gap: 12px; min-width: 0; }
pre { margin: 0; padding: 18px 22px; border: 1px solid var(--line-1); border-radius: 14px; background: var(--surface-2); color: var(--ink-1); font: 13px/1.7 var(--mono); letter-spacing: 0; overflow-x: auto; }
pre .file { display: block; margin-bottom: 10px; color: var(--ink-3); }
pre .cmd { display: block; margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--line-1); color: var(--ink-2); }

.after { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 48px; margin-top: 40px; }
.after > div { min-width: 0; padding-top: 24px; border-top: 1px solid var(--line-1); }
.after p { margin: 12px 0 0; color: var(--ink-2); font-size: 15px; line-height: 1.85; }

.more { display: flex; flex-wrap: wrap; gap: 8px 24px; margin: 22px 0 0; }
.more a { display: inline-flex; align-items: center; min-height: 44px; font-size: 14px; font-weight: 500; line-height: 1.5; text-decoration: underline; text-decoration-color: var(--line-2); text-underline-offset: 4px; white-space: nowrap; }
.more a:hover { text-decoration-color: var(--ink-1); }

footer { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 16px; margin-top: 112px; padding: 24px 0 32px; border-top: 1px solid var(--line-1); color: var(--ink-3); font-size: 13px; }
.footer-brand { color: var(--ink-1); font-weight: 550; }
.footer-links { display: flex; flex-wrap: wrap; gap: 4px 24px; }
.footer-links a { display: inline-flex; align-items: center; min-height: 44px; text-decoration: none; white-space: nowrap; }
.footer-links a:hover { color: var(--ink-1); }

/* Static document pages (/terms, /payment-methods/org-wallet/1.0.0) & 404 */
.doc-body { max-width: 48rem; }
.doc-head { padding: 48px 0 28px; border-bottom: 1px solid var(--line-1); }
.doc-head h1 { font-size: clamp(30px, 3.8vw, 44px); }
.doc-lede { margin: 14px 0 0; max-width: 46em; color: var(--ink-2); font-size: 15px; line-height: 1.85; }
.doc-section { padding-top: 36px; }
.doc-section h2 { font-size: clamp(20px, 2.2vw, 24px); }
.doc-section p, .doc-section li { color: var(--ink-2); font-size: 15px; line-height: 1.85; }
.doc-section p { margin: 12px 0 0; }
.doc-section ul { margin: 12px 0 0; padding-left: 24px; }
.doc-section li { margin: 6px 0; }
.doc-section code, .spec-table code { padding: 2px 6px; border: 1px solid var(--line-1); border-radius: 6px; background: var(--surface-2); color: var(--ink-1); font: 13px/1.6 var(--mono); overflow-wrap: anywhere; }
.spec-table { width: 100%; border-collapse: collapse; margin-top: 16px; font-size: 14px; font-variant-numeric: tabular-nums; }
.spec-table th, .spec-table td { display: block; width: 100%; padding: 8px 12px; text-align: left; vertical-align: top; }
.spec-table th { color: var(--ink-1); font: 500 13px/1.6 var(--mono); background: var(--surface-2); border-top: 1px solid var(--line-1); }
.spec-table td { color: var(--ink-2); border-bottom: 1px solid var(--line-1); }

.error { min-height: 100svh; display: grid; place-items: center; padding: 24px; }
.error main { max-width: 28rem; }
.error .code-label { margin: 24px 0 8px; color: var(--ink-3); font: 13px var(--mono); }
.error h1 { font-size: 32px; }
.error p { margin: 12px 0 0; color: var(--ink-2); }
.error .pill { margin-top: 28px; }

@media (min-width: 640px) {
  .spec-table th, .spec-table td { display: table-cell; padding: 10px 14px; border-bottom: 1px solid var(--line-1); }
  .spec-table th { width: 32%; border-top: none; }
}
@media (max-width: 960px) {
  .deploy { grid-template-columns: minmax(0, 1fr); gap: 28px; }
}
@media (max-width: 760px) {
  .shell { width: calc(100% - 32px); }
  .top { min-height: 72px; gap: 4px 16px; }
  .top-nav { gap: 0 16px; }
  .hero { padding: 48px 0 28px; }
  .hero-title { gap: 12px; }
  .hero-title svg { width: 36px; height: 36px; }
  h1 { font-size: clamp(34px, 8.7vw, 56px); }
  .lead { font-size: 19px; margin-top: 20px; }
  .actions { margin-top: 28px; gap: 8px; }
  .pill { min-height: 44px; max-width: 100%; padding: 10px 18px; font-size: 13px; white-space: normal; text-align: center; }
  .here { margin-top: 28px; padding: 22px 20px; }
  section.block { padding-top: 64px; }
  .features > div, .after { grid-template-columns: minmax(0, 1fr); gap: 10px 24px; }
  .after { gap: 28px; }
  pre { padding: 14px 16px; font-size: 11.5px; }
  footer { margin-top: 76px; }
}
@media (max-width: 360px) {
  .here .host-forms code { white-space: normal; overflow-wrap: anywhere; }
}
@media (prefers-reduced-motion: reduce) { .pill { transition: none; } }
`;

type LandingCopy = { -readonly [K in keyof (typeof landingMessages)["en"]]: string };

function buildHostView(
  options: LandingOptions,
  v1BasePath: string,
): {
  readonly messages: { readonly en: LandingCopy; readonly ja: LandingCopy };
  readonly activeForms: readonly string[];
} {
  const en: LandingCopy = { ...landingMessages.en };
  const ja: LandingCopy = { ...landingMessages.ja };

  if (options.supportedForms !== undefined) {
    const activeForms = Array.from(
      new Set(options.supportedForms.map(normalizeFormLabel).filter((entry) => entry.length > 0)),
    );
    const activeCount = activeForms.length;
    en.hereActiveSummary = `${activeCount} active Forms advertised at ${v1BasePath}/forms:`;
    ja.hereActiveSummary = `${v1BasePath}/forms で ${activeCount} 種の Form が稼働しています。`;
    en.description = `Takoserver Takoform v1 Host running ${activeCount} active Forms at ${v1BasePath}/forms.`;
    ja.description = `この Takoserver Host では ${activeCount} 種の Form が ${v1BasePath}/forms で稼働しています。`;
    return { messages: { en, ja }, activeForms };
  }

  if (options.activeFormCount !== undefined) {
    const count = Math.max(0, Math.trunc(options.activeFormCount));
    en.hereActiveSummary = `${count} active Forms advertised at ${v1BasePath}/forms.`;
    ja.hereActiveSummary = `${v1BasePath}/forms で ${count} 種の Form を公開しています。`;
    return { messages: { en, ja }, activeForms: [] };
  }

  return { messages: { en, ja }, activeForms: [] };
}

export function landingHtml(options: LandingOptions): string {
  const locale = options.locale ?? "en";
  const siteAssets = options.siteAssets ?? options.apiOrigin !== null;
  const v1BasePath = normalizeV1BasePath(options.v1BasePath);
  const { messages: pageMessages, activeForms } = buildHostView(options, v1BasePath);
  const copy = pageMessages[locale];
  const safeApiOrigin = options.apiOrigin ? escapeHtml(options.apiOrigin) : null;
  const safeHostOrigin = options.hostOrigin ? escapeHtml(options.hostOrigin) : null;
  const safeV1BasePath = escapeHtml(v1BasePath);

  const base = safeApiOrigin ?? safeHostOrigin ?? "";
  const accountBase = siteAssets ? (safeApiOrigin ?? "https://api.takoserver.com") : "";
  const accountHref = `${accountBase}/account`;

  const pageUrl = safeHostOrigin
    ? `${safeHostOrigin}/`
    : `https://takoserver.com/${locale === "ja" ? "ja/" : ""}`;

  const hostAddress = safeHostOrigin ?? "<span data-origin>$HOST</span>";
  const endpointOrigin = siteAssets ? (safeApiOrigin ?? "https://api.takoserver.com") : hostAddress;

  const brandHref = siteAssets && locale === "ja" ? "/ja/" : "/";
  const text = (key: keyof LandingCopy, tag = "span", attributes = "") =>
    `<${tag}${attributes} data-i18n="${key}">${escapeHtml(copy[key])}</${tag}>`;

  const featureRows = FEATURE_ROWS.map(
    (row) => `<div><dt>${text(row.title, "h3")}</dt><dd>${text(row.body)}</dd></div>`,
  ).join("\n");

  const hostFormsMarkup =
    activeForms.length > 0
      ? `<div class="host-forms">${activeForms.map((form) => `<code>${escapeHtml(form)}</code>`).join("")}</div>`
      : "";
  const hostSummaryMarkup = copy.hereActiveSummary ? text("hereActiveSummary", "p") : "";

  const here = siteAssets
    ? ""
    : `<section class="here" aria-labelledby="here-title">
${text("hereTitle", "h2", ' id="here-title"')}
${text("hereBody", "p")}
<p class="address"><code>${hostAddress}${safeV1BasePath}</code></p>
${hostSummaryMarkup}
${hostFormsMarkup}
<div class="actions"><a class="pill primary" href="${accountHref}" data-i18n="hereAccount">${escapeHtml(copy.hereAccount)}</a></div>
<p class="more"><a href="${base}/.well-known/takoform" data-i18n="hereDiscovery">${escapeHtml(copy.hereDiscovery)}</a><a href="${base}${safeV1BasePath}/forms" data-i18n="hereForms">${escapeHtml(copy.hereForms)}</a><a href="${base}${safeV1BasePath}/offerings" data-i18n="hereOfferings">${escapeHtml(copy.hereOfferings)}</a></p>
</section>`;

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
<header class="top">
<a class="brand" href="${brandHref}" aria-label="Takoserver">${takoMark(26)}<span>takoserver</span></a>
<nav class="top-nav" aria-label="${escapeHtml(copy.navPrimary)}" data-i18n-aria-label="navPrimary">
<a class="top-link" href="${accountHref}" data-i18n="navAccount">${escapeHtml(copy.navAccount)}</a>
<a class="top-link" href="${REPOSITORY}">GitHub</a>
</nav>
</header>

<main id="main" tabindex="-1">
<section class="hero" aria-labelledby="headline">
<div class="hero-title">${takoMark(56)}<h1 id="headline">Takoserver</h1></div>
${here}
${text("lead", "p", ' class="lead"')}
${text("lede", "p", ' class="lede"')}
<div class="actions">
<a class="pill primary" href="${accountHref}" data-i18n="heroAccount">${escapeHtml(copy.heroAccount)}</a>
<a class="pill secondary" href="#deploy" data-i18n="heroStart">${escapeHtml(copy.heroStart)}</a>
<a class="pill secondary external" href="${REPOSITORY}" data-i18n="heroSource">${escapeHtml(copy.heroSource)}</a>
</div>
</section>

<section class="block" id="features" aria-labelledby="features-title">
${text("featuresTitle", "h2", ' id="features-title"')}
${text("featuresIntro", "p", ' class="intro"')}
<dl class="features">
${featureRows}
</dl>
</section>

<section class="block" id="deploy" aria-labelledby="deploy-title">
${text("deployTitle", "h2", ' id="deploy-title"')}
<div class="deploy">
<div class="deploy-copy">
${text("deployBody", "p")}
<p class="more">
<a href="${PROVIDER_REPO}" data-i18n="deployProvider">${escapeHtml(copy.deployProvider)}</a>
<a href="${TAKOFORM}" data-i18n="deploySpec">${escapeHtml(copy.deploySpec)}</a>
</p>
</div>
<div class="code">
<pre tabindex="0"><span class="file">main.tf</span>terraform {
  required_providers {
    edge = {
      source  = "takos-inc/edge"
      version = "~&gt; 1.0"
    }
  }
}

provider "edge" {
  endpoint = "${endpointOrigin}"
}

resource "edge_module_worker" "app" {
  name = "hello"
}

resource "edge_sqlite_database" "db" {
  name = "hello-db"
}<span class="cmd">$ tofu init &amp;&amp; tofu apply</span></pre>
</div>
</div>
</section>

<section class="block" id="run" aria-labelledby="run-title">
${text("runTitle", "h2", ' id="run-title"')}
<div class="after">
<div>
${text("cloudTitle", "h3")}
${text("cloudBody", "p")}
<p class="more">
<a href="${accountHref}" data-i18n="cloudAccount">${escapeHtml(copy.cloudAccount)}</a>
<a href="/terms" data-i18n="cloudTerms">${escapeHtml(copy.cloudTerms)}</a>
<a href="/privacy" data-i18n="cloudPrivacy">${escapeHtml(copy.cloudPrivacy)}</a>
</p>
</div>
<div>
${text("selfHostTitle", "h3")}
${text("selfHostBody", "p")}
<p class="more">
<a href="${INSTALL_GUIDE}" data-i18n="selfHostGuide">${escapeHtml(copy.selfHostGuide)}</a>
<a href="${DOCKER_GUIDE}" data-i18n="selfHostDocker">${escapeHtml(copy.selfHostDocker)}</a>
<a href="${REPOSITORY}" data-i18n="selfHostSource">${escapeHtml(copy.selfHostSource)}</a>
</p>
</div>
</div>
</section>
</main>

<footer>
<span class="footer-brand">takoserver</span>
<nav class="footer-links" aria-label="${escapeHtml(copy.navFooter)}" data-i18n-aria-label="navFooter">
<a href="${TAKOFORM}">Takoform</a>
<a href="/terms" data-i18n="footerTerms">${escapeHtml(copy.footerTerms)}</a>
<a href="/privacy" data-i18n="footerPrivacy">${escapeHtml(copy.footerPrivacy)}</a>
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
  const accountBase = siteAssets ? (safeApiOrigin ?? "https://api.takoserver.com") : "";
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
<header class="top">
<a class="brand" href="/" aria-label="Takoserver">${takoMark(26)}<span>takoserver</span></a>
<nav class="top-nav" aria-label="Primary">
<a class="top-link" href="${accountHref}">Account</a>
<a class="top-link" href="${REPOSITORY}">GitHub</a>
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
<span class="footer-brand">takoserver</span>
<nav class="footer-links" aria-label="Links">
<a href="/">Home</a>
<a href="/terms">Terms</a>
<a href="/privacy">Privacy</a>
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
  const siteAssets =
    options.siteAssets ?? (options.apiOrigin !== null && options.hostOrigin === undefined);
  const v1BasePath = normalizeV1BasePath(options.v1BasePath);
  const safeApiOrigin = options.apiOrigin ? escapeHtml(options.apiOrigin) : null;
  const safeHostOrigin = options.hostOrigin ? escapeHtml(options.hostOrigin) : null;
  const safeV1BasePath = escapeHtml(v1BasePath);
  const base = safeApiOrigin ?? safeHostOrigin ?? "";
  const accountHref = `${siteAssets ? (safeApiOrigin ?? "https://api.takoserver.com") : ""}/account`;

  const body = `
<section class="doc-section" id="scope">
<h2>1. Operating Entity, Service Scope &amp; Machine-Readable Discovery</h2>
<p>Takoserver Hosted is operated by <strong>Takos Inc.</strong> as an independent Takoform v1 (<code>takoform.com/v1</code>) Host on Host-owned supply. Takoserver is not a BYOC control plane and never asks for your cloud-provider credentials.</p>
<p>Live supported Edge Forms, published Offerings, pricing revisions, tax handling, and settlement limits are advertised machine-readably at <a href="${base}/.well-known/takoform"><code>GET /.well-known/takoform</code></a>, <a href="${base}${safeV1BasePath}/forms"><code>GET ${safeV1BasePath}/forms</code></a>, and <a href="${base}${safeV1BasePath}/offerings"><code>GET ${safeV1BasePath}/offerings</code></a>.</p>
</section>

<section class="doc-section" id="billing">
<h2>2. Prepaid Organization Wallet Billing (USD)</h2>
<p>Paid metered Resources on Takoserver Hosted are billed in <code>USD</code> at micro-dollar precision (<code>billingPrecision: 6</code>) using the <a href="/payment-methods/org-wallet/1.0.0"><code>https://takoserver.com/payment-methods/org-wallet/1.0.0</code></a> payment method.</p>
<ul>
<li>During the free-tier preview, eligible personal organizations receive a monthly free USD credit grant (for example, $1.50/month) with no credit card required. Monthly free credit applies only to the account&apos;s personal organization and expires at the start of the next UTC calendar month (<code>00:00:00Z</code>).</li>
<li>Stripe Checkout wallet top-ups, Stripe Billing Portal, and paid plans are available only when enabled by the operator (currently free-tier preview). When enabled, organizations pre-fund their shared USD wallet via Stripe Checkout at <a href="${accountHref}"><code>/account</code></a> and manage payment methods and receipts in Stripe Billing Portal.</li>
<li>Postpaid billing is not supported. Allowances backed by expiring monthly free credit require a finite window ending on or before the credit&apos;s expiration; standing Allowances require non-expiring purchased USD wallet balance.</li>
<li>Unit prices and billing precision are pinned per immutable Offering revision before you bind a Resource.</li>
</ul>
</section>

<section class="doc-section" id="taxes">
<h2>3. Taxes (<code>taxMode: &quot;exclusive&quot;</code>)</h2>
<p>Published Offering unit prices exclude applicable taxes (<code>taxMode: &quot;exclusive&quot;</code>). Any applicable sales tax, VAT, or similar government levy is calculated and disclosed prior to payment confirmation or checkout settlement.</p>
</section>

<section class="doc-section" id="refunds">
<h2>4. Refund Policy (<code>refundPolicy: &quot;credit_only&quot;</code>)</h2>
<p>When a Takoform v1 Allowance closes, usage metering drains and freezes, exact billed USD micros are settled, and any unused prepaid escrow is returned to its originating credit lot in the Organization&apos;s wallet while preserving its original credit class and expiration. Unused non-expiring purchased credit returns as non-expiring purchased credit; unused monthly free credit returns to its original expiring monthly free lot and never upgrades to non-expiring purchased credit (any expired free credit is dropped rather than resurrected).</p>
<p>Prepaid Organization Wallet balances are refundable only as Organization Wallet credit (<code>credit_only</code>) and are not refunded to the original payment instrument, except where a cash refund is required by applicable law. Stripe Checkout top-ups and paid plans are available only when enabled by the operator (currently free-tier preview). Failed resource operations release holds at $0.</p>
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
</section>

<section class="doc-section" id="privacy-contact">
<h2>8. Privacy, Support, Abuse &amp; DMCA Contact</h2>
<p>Collection and processing of account and operational data are governed by our <a href="/privacy">Privacy Policy</a>.</p>
<ul>
<li><strong>Operating entity:</strong> Takos Inc.</li>
<li><strong>General support &amp; privacy requests:</strong> <a href="mailto:support@takos.jp"><code>support@takos.jp</code></a></li>
<li><strong>Abuse, security &amp; DMCA takedown notices:</strong> <a href="mailto:abuse@takos.jp"><code>abuse@takos.jp</code></a></li>
</ul>
</section>

<section class="doc-section" id="governing-law">
<h2>9. Governing Law &amp; Jurisdiction</h2>
<p>These Terms of Service are governed by and construed in accordance with the laws of Japan, without regard to conflict-of-law principles. Any dispute arising out of or relating to Takoserver Hosted shall be subject to the exclusive jurisdiction of the Tokyo District Court in the first instance, except where mandatory consumer-protection law requires otherwise.</p>
<p class="more"><a href="/privacy">Privacy Policy</a><a href="/payment-methods/org-wallet/1.0.0">Payment method spec</a><a href="${accountHref}">Account</a><a href="${SECURITY_POLICY}">Security policy</a><a href="${LICENSE_URL}">AGPL-3.0-or-later</a></p>
</section>`;

  return staticDocumentShell({
    title: "Terms of Service | Takoserver",
    description:
      "Takoserver Hosted Takoform v1 Terms of Service operated by Takos Inc.: prepaid USD Organization Wallet billing, credit_only refund policy, taxMode exclusive, 24-hour (86400s) Exit Grace Period, Settlement §7 export window protection, governing law (Japan), and AGPL-3.0-or-later self-host portability.",
    canonicalPath: "/terms",
    heading: "Terms of Service",
    lede: "Commercial and operational terms for Takoserver Hosted Takoform v1 service operated by Takos Inc. Machine-readable settlement limits, active Offerings, and this termsUrl are published at GET /.well-known/takoform.",
    body,
    options,
  });
}

/**
 * Static zero-JS Privacy Policy page served at `/privacy` (and `/privacy/`) by
 * both the Host Worker and the static apex site (`takoserver.com`).
 */
export function privacyHtml(options: StaticDocumentOptions = {}): string {
  const siteAssets =
    options.siteAssets ?? (options.apiOrigin !== null && options.hostOrigin === undefined);
  const safeApiOrigin = options.apiOrigin ? escapeHtml(options.apiOrigin) : null;
  const accountHref = `${siteAssets ? (safeApiOrigin ?? "https://api.takoserver.com") : ""}/account`;

  const body = `
<section class="doc-section" id="operator">
<h2>1. Operating Entity</h2>
<p>Takoserver Hosted (<code>takoserver.com</code> and <code>api.takoserver.com</code>) is operated by <strong>Takos Inc.</strong> This Privacy Policy explains what personal and operational data we collect when you sign in to or deploy workloads on Takoserver Hosted, how we use it, which subprocessors process it, and how you can request deletion.</p>
</section>

<section class="doc-section" id="collected-data">
<h2>2. Data We Collect</h2>
<ul>
<li><strong>Authentication &amp; Identity Data:</strong> When you sign in via Google OIDC, GitHub OAuth, or a configured Federated OIDC issuer, we store your verified email address, immutable provider subject identifier, and display name.</li>
<li><strong>Organization, Session &amp; API Key Metadata:</strong> We store organization names, ownership links, cryptographic SHA-256 hashes (never raw secrets) of browser sessions, Direct Login tokens, and API keys, along with key labels, scopes, and creation/expiry/revocation timestamps.</li>
<li><strong>Resource &amp; Billing Ledger Metadata:</strong> We store declared Takoform resource configurations, deployment operation history, metered usage records, and prepaid Organization Wallet / Allowance ledger entries.</li>
<li><strong>Operational &amp; Security Logs:</strong> We process transient edge request metadata (such as IP address for rate limiting and abuse defense, HTTP method, route path, status code, and error identifiers) and runtime logs for reliability and security.</li>
</ul>
</section>

<section class="doc-section" id="purpose">
<h2>3. How We Use Data</h2>
<ul>
<li>Authenticate your account, enforce tenant and organization boundaries, and issue revocable sessions and API keys.</li>
<li>Provision, run, meter, and bill Takoform v1 Edge Forms and manage monthly free or prepaid Organization Wallet Allowances.</li>
<li>Prevent abuse, Sybil free-credit farming, unauthorized access, and denial-of-service traffic, and respond to legal or takedown obligations.</li>
<li>Diagnose service errors, maintain uptime, and fulfill account support requests.</li>
</ul>
</section>

<section class="doc-section" id="subprocessors">
<h2>4. Infrastructure Subprocessors</h2>
<ul>
<li><strong>Cloudflare, Inc.:</strong> Edge compute, Workers runtime, D1 state database, R2 object storage, DNS, TLS, and DDoS / rate-limiting infrastructure.</li>
<li><strong>Stripe, Inc. (when paid billing is enabled):</strong> Payment checkout, invoicing, and billing portal processing. Takos Inc. does not store raw payment card numbers.</li>
</ul>
</section>

<section class="doc-section" id="retention-deletion">
<h2>5. Retention &amp; Deletion Requests</h2>
<p>Expired session tokens, login attempts, replay guards, and completed operational records are pruned automatically on bounded schedules. Account records and active deployment metadata are retained while your account remains active or as required for billing reconciliation, abuse prevention, or applicable legal obligations.</p>
<p>To request access to, correction of, or deletion of your personal data or account, contact <strong>Takos Inc.</strong> at <a href="mailto:support@takos.jp"><code>support@takos.jp</code></a>. For abuse or security reports, contact <a href="mailto:abuse@takos.jp"><code>abuse@takos.jp</code></a>.</p>
<p class="more"><a href="/terms">Terms of Service</a><a href="${accountHref}">Account</a><a href="${SECURITY_POLICY}">Security policy</a></p>
</section>`;

  return staticDocumentShell({
    title: "Privacy Policy | Takoserver",
    description:
      "Privacy Policy for Takoserver Hosted operated by Takos Inc.: Google OIDC, GitHub OAuth, and Federated OIDC identity data, API key metadata, Cloudflare subprocessor, retention, and deletion requests.",
    canonicalPath: "/privacy",
    heading: "Privacy Policy",
    lede: "How Takos Inc. collects, uses, stores, and protects data on Takoserver Hosted.",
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
  const siteAssets =
    options.siteAssets ?? (options.apiOrigin !== null && options.hostOrigin === undefined);
  const v1BasePath = normalizeV1BasePath(options.v1BasePath);
  const safeApiOrigin = options.apiOrigin ? escapeHtml(options.apiOrigin) : null;
  const safeHostOrigin = options.hostOrigin ? escapeHtml(options.hostOrigin) : null;
  const safeV1BasePath = escapeHtml(v1BasePath);
  const base = safeApiOrigin ?? safeHostOrigin ?? "";
  const accountHref = `${siteAssets ? (safeApiOrigin ?? "https://api.takoserver.com") : ""}/account`;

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
<tr><th scope="row">maxAmount</th><td><code>9007199254.740991</code></td></tr>
<tr><th scope="row">supportsStanding</th><td><code>true</code></td></tr>
<tr><th scope="row">maxWindowSeconds</th><td><code>null</code> (unbounded standing Allowances supported via non-expiring purchased escrow; expiring monthly free credit requires a finite window ending on or before its expiry)</td></tr>
<tr><th scope="row">supportsTopUp</th><td><code>true</code></td></tr>
<tr><th scope="row">refundPolicy</th><td><code>credit_only</code></td></tr>
<tr><th scope="row">autonomous</th><td><code>true</code></td></tr>
<tr><th scope="row">challengeRequired</th><td><code>false</code></td></tr>
</tbody>
</table>
</section>

<section class="doc-section" id="funding">
<h2>2. Funding Source &amp; Principal Binding</h2>
<p>The Organization Wallet rail draws from the authenticated Organization Principal&apos;s (<code>org:&lt;organizationId&gt;</code>) available prepaid USD wallet balance, including operator-granted monthly free credit (for eligible personal organizations) and non-expiring purchased USD credit.</p>
<ul>
<li>Stripe Checkout top-ups, Stripe Billing Portal, and paid plans are available only when enabled by the operator (currently free-tier preview). When enabled, organizations add non-expiring purchased funds to their shared USD wallet via Stripe Checkout at <a href="${accountHref}"><code>/account</code></a> and manage payment methods and receipts through Stripe Billing Portal.</li>
<li>Because wallet funds are already present before Allowance creation, opening or topping up an Allowance executes autonomously (<code>autonomous: true</code>, <code>challengeRequired: false</code>) with no interactive browser redirect.</li>
<li>Standing Allowances (<code>windowSeconds: null</code>) require non-expiring purchased USD credit. Expiring monthly free credit can back finite-window Allowances whose window ends on or before the credit&apos;s expiration timestamp.</li>
</ul>
</section>

<section class="doc-section" id="lifecycle">
<h2>3. Allowance Lifecycle</h2>
<ul>
<li><strong>Open (<code>POST ${safeV1BasePath}/allowances</code>):</strong> Accepts <code>asset: &quot;USD&quot;</code>, <code>method: &quot;https://takoserver.com/payment-methods/org-wallet/1.0.0&quot;</code>, and a positive whole USD-micro <code>maxAmount</code> (at least <code>0.000001</code>), with either a finite <code>windowSeconds</code> (required when backed by expiring monthly free credit) or standing <code>windowSeconds: null</code> (backed by non-expiring purchased credit). Atomically reserves and escrows funds under the request&apos;s <code>Idempotency-Key</code>. Insufficient balance fails closed without creating partial funding.</li>
<li><strong>Top-up / extend (<code>POST ${safeV1BasePath}/allowances/{id}/fund</code>):</strong> Adds whole USD-micro prepaid escrow (<code>supportsTopUp: true</code>) or extends a finite window when existing backing covers the extended deadline.</li>
<li><strong>Close (<code>POST ${safeV1BasePath}/allowances/{id}/close</code>):</strong> Drains and freezes metered usage at <code>billingPrecision: 6</code>, settles exact billed USD micros, and returns any unused prepaid escrow to its originating credit lot in the Organization&apos;s wallet while preserving its original credit class and expiration (<code>refundPolicy: &quot;credit_only&quot;</code>).</li>
</ul>
</section>

<section class="doc-section" id="references">
<h2>4. Refund Semantics, Operator Availability &amp; Related Resources</h2>
<p>Unused Allowance escrow returns strictly to its originating credit lot preserving its original expiration: unused monthly free credit returns as expiring monthly free credit and never upgrades to non-expiring purchased credit (expired free credit is dropped rather than resurrected).</p>
<p>Stripe Checkout top-ups and paid plans are available only when enabled by the operator (currently free-tier preview). Use of this payment method is governed by the <a href="/terms">Takoserver Terms of Service</a> (<code>taxMode: &quot;exclusive&quot;</code>, 24-hour / <code>86400s</code> Exit Grace Period).</p>
<p class="more"><a href="/terms">Terms of Service</a><a href="${accountHref}">Account</a><a href="${base}${safeV1BasePath}/offerings">Offerings</a><a href="${base}/.well-known/takoform">Discovery</a></p>
</section>`;

  return staticDocumentShell({
    title: "Organization Wallet Payment Method 1.0.0 | Takoserver",
    description:
      "Takoform v1 Payment Method specification for https://takoserver.com/payment-methods/org-wallet/1.0.0: prepaid USD Organization Wallet with lot-preserving escrow return and operator-enabled Stripe Checkout top-ups at /account.",
    canonicalPath: "/payment-methods/org-wallet/1.0.0",
    heading: "Organization Wallet (1.0.0)",
    lede: "Canonical ExactUrl specification for https://takoserver.com/payment-methods/org-wallet/1.0.0: autonomous prepaid USD Settlement Allowances backed by an Organization's shared wallet (monthly free credit during the free-tier preview, plus Stripe Checkout top-ups at /account when enabled by the operator).",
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
<a class="brand" href="/" aria-label="Takoserver">${takoMark(26)}<span>takoserver</span></a>
<p class="code-label">404</p>
<h1 data-404="title">Page not found</h1>
<p data-404="body">This address does not name a page on takoserver.com.</p>
<a class="pill primary" href="/" data-404="back">Back to takoserver.com</a>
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
