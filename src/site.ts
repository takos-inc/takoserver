/**
 * Static website renderer for takoserver.com (Edge Forms 2.0.0).
 *
 * Design: Cloudflare-inspired technical modern-minimal (light + automatic
 * `prefers-color-scheme: dark`, hairline 1px borders, 6px/8px radii, restrained
 * signal orange `#f38020`, zero manual theme/language toggles, zero fake window
 * chrome, zero invented metrics).
 *
 * Pure function with zero runtime dependencies.
 */

export type SiteLocale = "en" | "ja";

export interface SiteOptions {
  readonly locale: SiteLocale;
  readonly apiOrigin?: string;
  readonly accountOrigin?: string;
  readonly formsOrigin?: string;
  readonly siteOrigin?: string;
  readonly autoLocaleRedirect?: boolean;
}

const DEFAULT_API_ORIGIN = "https://api.takoserver.com";
const DEFAULT_ACCOUNT_ORIGIN = "https://account.takoserver.com";
const DEFAULT_FORMS_ORIGIN = "https://edge.forms.takoform.com";
const DEFAULT_SITE_ORIGIN = "https://takoserver.com";
const GITHUB_URL = "https://github.com/takos-inc/takoserver";
const PROVIDER_URL = "https://registry.opentofu.org/providers/takos-inc/edge/latest";

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#111214"/><rect x="7" y="7" width="18" height="5" rx="1" fill="#f38020"/><rect x="7" y="14" width="12" height="4" rx="1" fill="#f3f4f6"/><rect x="7" y="20" width="18" height="5" rx="1" fill="#f3f4f6"/></svg>`;

export function faviconSvg(): string {
  return FAVICON_SVG;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function sharedCss(): string {
  return `
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --surface: #f8f9fa;
  --surface-2: #f1f3f5;
  --ink: #111214;
  --ink-2: #4b5058;
  --ink-3: #6b7280;
  --line: #e2e5e9;
  --line-strong: #cdd2d9;
  --accent: #f38020;
  --accent-ink: #b94e00;
  --accent-hover: #d96b12;
  --accent-soft: #fff4eb;
  --ok: #137333;
  --radius: 6px;
  --radius-panel: 8px;
  --font-sans: "Inter", -apple-system, BlinkMacSystemFont, "Hiragino Kaku Gothic ProN", "Yu Gothic UI", "Segoe UI", sans-serif;
  --font-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0c0d0f;
    --surface: #14161a;
    --surface-2: #1c1f25;
    --ink: #f3f4f6;
    --ink-2: #a0a7b4;
    --ink-3: #767e8c;
    --line: #252932;
    --line-strong: #343a46;
    --accent: #f38020;
    --accent-ink: #ff9c42;
    --accent-hover: #ff8c2b;
    --accent-soft: #2a1a0c;
    --ok: #4ade80;
  }
}
*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  overflow-x: clip;
  background: var(--bg);
  color: var(--ink);
  font: 15px/1.6 var(--font-sans);
  -webkit-font-smoothing: antialiased;
}
a { color: inherit; }
a:focus-visible, button:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.skip {
  position: absolute;
  left: -9999px;
  top: 0;
  background: var(--ink);
  color: var(--bg);
  padding: 8px 14px;
  font-size: 13px;
  z-index: 50;
}
.skip:focus { left: 12px; top: 12px; }
.wrap {
  width: 100%;
  max-width: 1120px;
  margin: 0 auto;
  padding: 0 24px;
}
.site-header {
  border-bottom: 1px solid var(--line);
  background: var(--bg);
}
.nav {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  min-height: 60px;
}
.brand {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  font-size: 15px;
  font-weight: 600;
  letter-spacing: -0.015em;
  text-decoration: none;
  white-space: nowrap;
  flex-shrink: 0;
}
.brand svg { width: 22px; height: 22px; flex-shrink: 0; }
.nav-links {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}
.nav-links a {
  display: inline-flex;
  align-items: center;
  min-height: 36px;
  padding: 0 12px;
  border-radius: var(--radius);
  font-size: 13.5px;
  font-weight: 500;
  color: var(--ink-2);
  text-decoration: none;
  white-space: nowrap;
  transition: color 120ms ease, background-color 120ms ease;
}
.nav-links a:hover { color: var(--ink); background: var(--surface-2); }
.nav-links a.nav-cta {
  margin-left: 6px;
  background: var(--surface);
  border: 1px solid var(--line-strong);
  color: var(--ink);
}
.nav-links a.nav-cta:hover { background: var(--surface-2); }

.hero {
  padding: 56px 0 48px;
  border-bottom: 1px solid var(--line);
}
.hero-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.05fr) minmax(0, 0.95fr);
  gap: 40px;
  align-items: center;
}
.hero-copy { min-width: 0; }
.hero-status {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--ink-2);
  padding: 4px 10px;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  margin-bottom: 18px;
}
.hero-status .dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent);
  flex-shrink: 0;
}
h1 {
  margin: 0;
  font-size: clamp(2rem, 3.6vw, 3rem);
  font-weight: 650;
  line-height: 1.12;
  letter-spacing: -0.035em;
  font-style: normal;
  overflow-wrap: anywhere;
  min-width: 0;
}
.lead {
  margin: 16px 0 0;
  font-size: 16px;
  line-height: 1.65;
  color: var(--ink-2);
  max-width: 46ch;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 26px;
}
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 42px;
  padding: 0 18px;
  border-radius: var(--radius);
  font-size: 14px;
  font-weight: 600;
  text-decoration: none;
  white-space: nowrap;
  border: 1px solid transparent;
  transition: background-color 120ms ease, border-color 120ms ease;
}
.btn-primary {
  background: var(--accent);
  color: #111214;
}
.btn-primary:hover { background: var(--accent-hover); }
.btn-secondary {
  background: var(--bg);
  color: var(--ink);
  border-color: var(--line-strong);
}
.btn-secondary:hover { background: var(--surface-2); }
.endpoint {
  margin-top: 20px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-family: var(--font-mono);
  font-size: 12.5px;
  color: var(--ink-3);
}
.endpoint code {
  color: var(--ink);
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 4px;
  padding: 3px 8px;
  overflow-wrap: anywhere;
}

.code-panel {
  min-width: 0;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius-panel);
  overflow: hidden;
}
.code-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 9px 14px;
  border-bottom: 1px solid var(--line);
  background: var(--surface-2);
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--ink-2);
}
.code-panel pre {
  margin: 0;
  padding: 16px;
  overflow-x: auto;
  font: 12.5px/1.62 var(--font-mono);
  color: var(--ink);
}
.code-cmd {
  padding: 10px 16px;
  border-top: 1px solid var(--line);
  font: 12.5px/1.5 var(--font-mono);
  color: var(--ink-2);
  overflow-x: auto;
  white-space: nowrap;
}
.code-cmd strong { color: var(--accent-ink); font-weight: 600; }

.section {
  padding: 56px 0;
  border-bottom: 1px solid var(--line);
}
.section-head {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 16px 40px;
  align-items: end;
  margin-bottom: 28px;
}
h2 {
  margin: 0;
  font-size: clamp(1.4rem, 2.2vw, 1.8rem);
  font-weight: 650;
  letter-spacing: -0.028em;
  line-height: 1.22;
  font-style: normal;
}
.section-desc {
  margin: 0;
  color: var(--ink-2);
  font-size: 14.5px;
  line-height: 1.6;
}

.forms-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  border-top: 1px solid var(--line);
  border-left: 1px solid var(--line);
}
.form-cell {
  min-width: 0;
  padding: 18px 20px;
  border-right: 1px solid var(--line);
  border-bottom: 1px solid var(--line);
  background: var(--bg);
}
.form-name {
  font-family: var(--font-mono);
  font-size: 13px;
  font-weight: 600;
  color: var(--ink);
  margin: 0 0 6px;
  overflow-wrap: anywhere;
}
.form-cell p {
  margin: 0;
  font-size: 13.5px;
  line-height: 1.55;
  color: var(--ink-2);
}

.table-wrap {
  overflow-x: auto;
  border: 1px solid var(--line);
  border-radius: var(--radius-panel);
}
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13.5px;
  text-align: left;
}
th, td {
  padding: 11px 14px;
  border-bottom: 1px solid var(--line);
  vertical-align: top;
}
tbody tr:last-child td { border-bottom: 0; }
th {
  font-weight: 600;
  font-size: 12.5px;
  color: var(--ink-2);
  background: var(--surface);
  white-space: nowrap;
}
td.mono {
  font-family: var(--font-mono);
  font-size: 12.5px;
  white-space: nowrap;
}

.split {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
}
.panel {
  min-width: 0;
  padding: 22px 24px;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius-panel);
}
.panel h3 {
  margin: 0 0 8px;
  font-size: 16px;
  font-weight: 650;
  letter-spacing: -0.015em;
  font-style: normal;
}
.panel p {
  margin: 0 0 12px;
  font-size: 14px;
  color: var(--ink-2);
  line-height: 1.65;
}
.panel ul {
  margin: 0;
  padding-left: 18px;
  font-size: 13.5px;
  color: var(--ink-2);
}
.panel li { margin-bottom: 6px; }
.panel li:last-child { margin-bottom: 0; }
.panel-link {
  display: inline-flex;
  align-items: center;
  margin-top: 14px;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--accent-ink);
  text-decoration: none;
  white-space: nowrap;
}
.panel-link:hover { text-decoration: underline; }

.doc {
  max-width: 740px;
  padding: 48px 0 64px;
}
.doc h1 {
  font-size: clamp(1.7rem, 3vw, 2.2rem);
  margin-bottom: 10px;
}
.doc .doc-meta {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--ink-3);
  margin: 0 0 28px;
}
.doc h2 {
  font-size: 1.12rem;
  margin: 28px 0 8px;
}
.doc p, .doc li {
  color: var(--ink-2);
  font-size: 14.5px;
  line-height: 1.72;
}
.doc code {
  font-family: var(--font-mono);
  font-size: 12.5px;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 4px;
  padding: 1px 5px;
  color: var(--ink);
}

footer {
  padding: 24px 0 32px;
}
.footer-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px 24px;
  font-size: 13px;
  color: var(--ink-3);
}
.footer-brand {
  color: var(--ink);
  font-weight: 600;
}
.footer-links {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 20px;
}
.footer-links a {
  text-decoration: none;
  white-space: nowrap;
}
.footer-links a:hover { color: var(--ink); }

@media (max-width: 900px) {
  .hero-grid, .section-head { grid-template-columns: minmax(0, 1fr); gap: 24px; }
  .forms-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 640px) {
  .wrap { padding: 0 16px; }
  .nav { min-height: 54px; }
  .nav-links a { padding: 0 8px; font-size: 13px; }
  .nav-links a.hide-sm { display: none; }
  .hero { padding: 36px 0 32px; }
  .section { padding: 40px 0; }
  .forms-grid, .split { grid-template-columns: minmax(0, 1fr); }
  .btn { flex: 1 1 auto; }
}
`;
}

function pageShell(params: {
  lang: SiteLocale;
  title: string;
  description: string;
  canonicalUrl: string;
  siteOrigin: string;
  body: string;
  formsOrigin: string;
  accountOrigin: string;
  autoLocaleRedirect?: boolean;
  noindex?: boolean;
}): string {
  const redirectScript = params.autoLocaleRedirect
    ? `<script>(function(){try{var p=location.pathname;if(p!=="/"||location.search||location.hash)return;var ls=navigator.languages||[navigator.language||""];for(var i=0;i<ls.length;i++){var l=String(ls[i]||"").toLowerCase();if(l.indexOf("ja")===0){location.replace("/ja/");return;}if(l.indexOf("en")===0)return;}}catch(e){}})();</script>`
    : "";
  const formsLabel = params.lang === "ja" ? "仕様" : "Edge Forms";
  const accountLabel = params.lang === "ja" ? "アカウント" : "Account";
  const termsLabel = params.lang === "ja" ? "利用規約" : "Terms";
  const privacyLabel = params.lang === "ja" ? "プライバシー" : "Privacy";
  return `<!doctype html>
<html lang="${params.lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${escapeHtml(params.title)}</title>
<meta name="description" content="${escapeHtml(params.description)}">
<meta property="og:title" content="${escapeHtml(params.title)}">
<meta property="og:description" content="${escapeHtml(params.description)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Takoserver">
<meta property="og:url" content="${escapeHtml(params.canonicalUrl)}">
<meta property="og:image" content="${escapeHtml(params.siteOrigin)}/og.png">
<meta name="twitter:card" content="summary_large_image">
<link rel="canonical" href="${escapeHtml(params.canonicalUrl)}">
${params.noindex ? '<meta name="robots" content="noindex">' : ""}
<meta name="color-scheme" content="light dark">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
${redirectScript}
<style>${sharedCss()}</style>
</head>
<body>
<a class="skip" href="#main">${params.lang === "ja" ? "本文へ移動" : "Skip to content"}</a>
<header class="site-header">
  <div class="wrap nav">
    <a class="brand" href="${params.lang === "ja" ? "/ja/" : "/"}">${FAVICON_SVG}<span>Takoserver</span></a>
    <nav class="nav-links" aria-label="${params.lang === "ja" ? "主要ナビゲーション" : "Primary"}">
      <a class="hide-sm" href="${escapeHtml(params.formsOrigin)}">${formsLabel}</a>
      <a class="hide-sm" href="${escapeHtml(GITHUB_URL)}">GitHub</a>
      <a class="nav-cta" href="${escapeHtml(params.accountOrigin)}/account">${accountLabel}</a>
    </nav>
  </div>
</header>
<main id="main">${params.body}</main>
<footer>
  <div class="wrap footer-row">
    <div><span class="footer-brand">Takoserver</span> · Takoform Edge Forms 2.0.0</div>
    <div class="footer-links">
      <a href="/terms">${termsLabel}</a>
      <a href="/privacy">${privacyLabel}</a>
      <a href="${escapeHtml(params.formsOrigin)}">Edge Forms 2.0</a>
      <a href="${escapeHtml(GITHUB_URL)}">GitHub</a>
    </div>
  </div>
</footer>
</body>
</html>`;
}

const EDGE_FORMS_EN: ReadonlyArray<readonly [string, string]> = [
  ["Worker", "HTTP handlers and static assets deployed from immutable manifests behind HTTPS."],
  ["SQLiteDatabase", "Durable per-database SQLite storage with full binary export."],
  ["SQLiteMigration", "Versioned, ordered SQL schema migrations bound to a SQLiteDatabase."],
  ["KVNamespace", "Low-latency key-value storage bound directly into your Worker runtime."],
  ["ObjectBucket", "S3-style object storage with zero egress fee on reads."],
  ["Queue", "Durable at-least-once message queue for background jobs and buffering."],
  ["QueueConsumer", "Configurable batch size, timeout, retries, and dead-letter routing."],
  ["CronTrigger", "UTC cron schedules invoking your Worker's scheduled handler."],
  ["ActorNamespace", "Stateful single-threaded actors with attached SQLite storage."],
  ["Container", "Managed Linux container runtime for workloads outside Workers isolates."],
  ["CustomDomain", "Verified custom HTTPS hostnames routed directly to your Worker."],
];

const EDGE_FORMS_JA: ReadonlyArray<readonly [string, string]> = [
  ["Worker", "不変マニフェストから配備する HTTP ハンドラと静的アセット。HTTPS で即時配信。"],
  ["SQLiteDatabase", "永続 SQLite データベース。バイナリ単位の完全エクスポートに対応。"],
  ["SQLiteMigration", "SQLiteDatabase に紐づくバージョン管理済みのスキーママイグレーション。"],
  ["KVNamespace", "Worker から直接バインドできる低レイテンシな Key-Value ストレージ。"],
  ["ObjectBucket", "エグレス課金ゼロで利用できるオブジェクトストレージ。"],
  ["Queue", "バックグラウンド処理やバッファリング向けの at-least-once キュー。"],
  ["QueueConsumer", "バッチ件数・タイムアウト・リトライ・DLQ を宣言的に設定。"],
  ["CronTrigger", "UTC の cron スケジュールで Worker の scheduled ハンドラを起動。"],
  ["ActorNamespace", "SQLite を備えたステートフルなシングルスレッド Actor。"],
  ["Container", "Workers isolate 外のワークロード向けのマネージド Linux コンテナ。"],
  ["CustomDomain", "所有確認済みのカスタムドメインを HTTPS で Worker へ接続。"],
];

const PRICING_ROWS_EN: ReadonlyArray<readonly [string, string, string]> = [
  ["Worker", "Requests / CPU", "$1.00 / 1M req · $0.03 / 1M CPU-ms · $0 egress"],
  ["CronTrigger", "Invocations", "$1.00 / 1M invocations"],
  ["SQLiteDatabase", "Rows / Storage", "$0.25 / 1M read · $1.80 / 1M write · $0.35 / GB-mo"],
  ["KVNamespace", "Ops / Storage", "$0.75 / 1M read · $7.50 / 1M write · $0.75 / GB-mo"],
  [
    "ObjectBucket",
    "Ops / Storage",
    "$0.55 / 1M Class B · $6.80 / 1M Class A · $0.03 / GB-mo · $0 egress",
  ],
  ["Queue / Consumer", "Messages", "$1.80 / 1M write · $1.20 / 1M read · $1.00 / 1M delivery"],
  ["ActorNamespace", "Turns / Memory", "$1.00 / 1M turns · $19.00 / 1B MiB-s · SQLite rates"],
  [
    "Container",
    "vCPU / RAM / Egress",
    "$0.018 / 1M milli-vCPU-s · $12.00 / GiB-mo · $0.07 / GB egress",
  ],
];

const PRICING_ROWS_JA: ReadonlyArray<readonly [string, string, string]> = [
  ["Worker", "リクエスト / CPU", "$1.00 / 100万 req · $0.03 / 100万 CPU-ms · エグレス $0"],
  ["CronTrigger", "起動回数", "$1.00 / 100万回"],
  ["SQLiteDatabase", "行操作 / 保存量", "$0.25 / 100万読込 · $1.80 / 100万書込 · $0.35 / GB-月"],
  ["KVNamespace", "操作 / 保存量", "$0.75 / 100万読込 · $7.50 / 100万書込 · $0.75 / GB-月"],
  [
    "ObjectBucket",
    "操作 / 保存量",
    "$0.55 / 100万読込 · $6.80 / 100万書込 · $0.03 / GB-月 · エグレス $0",
  ],
  ["Queue / Consumer", "メッセージ", "$1.80 / 100万書込 · $1.20 / 100万読込 · $1.00 / 100万配信"],
  ["ActorNamespace", "ターン / メモリ", "$1.00 / 100万ターン · $19.00 / 10億 MiB-s · SQLite 料率"],
  ["Container", "vCPU / RAM / 転送", "$0.018 / 100万 milli-vCPU-s · $12.00 / GiB-月 · $0.07 / GB"],
];

const SAMPLE_HCL = `terraform {
  required_version = ">= 1.11.0"
  required_providers {
    edge = {
      source  = "registry.opentofu.org/takos-inc/edge"
      version = "~> 2.0"
    }
  }
}

provider "edge" {
  endpoint = "https://api.takoserver.com"
}

resource "edge_kv_namespace" "counter" {
  name = "app-counter"
}

resource "edge_worker" "app" {
  name = "my-app"
  spec = {
    compatibility_date = "2026-04-01"
    code = {
      manifest = {
        url    = var.worker_manifest_url
        sha256 = var.worker_manifest_sha256
      }
    }
    bindings = {
      kv = {
        COUNTER = {
          resource_uid = edge_kv_namespace.counter.id
        }
      }
    }
  }
}`;

export function landingHtml(options: SiteOptions): string {
  const apiOrigin = options.apiOrigin ?? DEFAULT_API_ORIGIN;
  const accountOrigin = options.accountOrigin ?? DEFAULT_ACCOUNT_ORIGIN;
  const formsOrigin = options.formsOrigin ?? DEFAULT_FORMS_ORIGIN;
  const siteOrigin = options.siteOrigin ?? DEFAULT_SITE_ORIGIN;
  const isJa = options.locale === "ja";
  const canonicalUrl = isJa ? `${siteOrigin}/ja/` : `${siteOrigin}/`;

  const forms = isJa ? EDGE_FORMS_JA : EDGE_FORMS_EN;
  const pricingRows = isJa ? PRICING_ROWS_JA : PRICING_ROWS_EN;

  const formsHtml = forms
    .map(
      ([name, desc]) =>
        `<div class="form-cell"><h3 class="form-name">${escapeHtml(name)}</h3><p>${escapeHtml(desc)}</p></div>`,
    )
    .join("");

  const pricingHtml = pricingRows
    .map(
      ([resource, meter, rate]) =>
        `<tr><td class="mono">${escapeHtml(resource)}</td><td>${escapeHtml(meter)}</td><td class="mono">${escapeHtml(rate)}</td></tr>`,
    )
    .join("");

  const body = isJa
    ? `
<section class="hero">
  <div class="wrap hero-grid">
    <div class="hero-copy">
      <div class="hero-status"><span class="dot" aria-hidden="true"></span><span>Takoform Edge Forms 2.0.0</span></div>
      <h1>Takoserver</h1>
      <p class="lead">OpenTofu 定義からそのまま動く、Takoform ネイティブのエッジ PaaS。マネージドクラウドでも、AGPL-3.0 のセルフホストでも同じコードで動きます。</p>
      <div class="actions">
        <a class="btn btn-primary" href="${escapeHtml(accountOrigin)}/account">アカウントを開く</a>
        <a class="btn btn-secondary" href="${escapeHtml(formsOrigin)}">Edge Forms 2.0 仕様</a>
      </div>
      <div class="endpoint"><span>API</span><code>${escapeHtml(apiOrigin)}</code></div>
    </div>
    <div class="code-panel">
      <div class="code-meta"><span>main.tf</span><span>takos-inc/edge ~&gt; 2.0</span></div>
      <pre><code>${escapeHtml(SAMPLE_HCL)}</code></pre>
      <div class="code-cmd"><strong>$</strong> tofu init &amp;&amp; tofu apply</div>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <div class="section-head">
      <h2>Edge Forms 2.0.0 の 11 リソース</h2>
      <p class="section-desc">独自の YAML やコンソール操作に閉じ込めず、オープンな Takoform 仕様と OpenTofu プロバイダーだけで構成を宣言します。</p>
    </div>
    <div class="forms-grid">${formsHtml}</div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <div class="section-head">
      <h2>使った分だけの従量課金</h2>
      <p class="section-desc">アイドル時の固定課金や座席単価はありません。Worker と ObjectBucket のエグレス料金は $0 です。</p>
    </div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>リソース</th><th>計測対象</th><th>USD 料率（税込）</th></tr></thead>
        <tbody>${pricingHtml}</tbody>
      </table>
    </div>
  </div>
</section>

<section class="section" style="border-bottom:0">
  <div class="wrap split">
    <div class="panel">
      <h3>マネージドクラウド</h3>
      <p>Takoserver API エンドポイントに OpenTofu を向けるだけで、HTTPS 配信・TLS・従量課金・エクスポートまでまとめて稼働します。</p>
      <ul>
        <li>API 専用の純粋なエンドポイント（<code>api.takoserver.com</code>）</li>
        <li>ブラウザ確認・Stripe 決済登録・解約・データ出力を <code>account.takoserver.com</code> に集約</li>
        <li>SQLite データベースのバイナリ出力に対応</li>
      </ul>
      <a class="panel-link" href="${escapeHtml(accountOrigin)}/account">アカウント管理を開く →</a>
    </div>
    <div class="panel">
      <h3>セルフホスト（AGPL-3.0）</h3>
      <p>同じリポジトリ・同じ Edge Forms 2.0.0 契約のまま、自分の Linux サーバー上で Takoserver Host を構築できます。</p>
      <ul>
        <li>ベンダーロックインなし（<code>takos-inc/edge</code> プロバイダー共通）</li>
        <li>OpenTofu モジュールとアーティファクト形式をそのまま移行</li>
        <li>ソースコードと仕様をすべて公開</li>
      </ul>
      <a class="panel-link" href="${escapeHtml(PROVIDER_URL)}">OpenTofu Provider を見る →</a>
    </div>
  </div>
</section>`
    : `
<section class="hero">
  <div class="wrap hero-grid">
    <div class="hero-copy">
      <div class="hero-status"><span class="dot" aria-hidden="true"></span><span>Takoform Edge Forms 2.0.0</span></div>
      <h1>Takoserver</h1>
      <p class="lead">The open-source Takoform-native edge PaaS. Deploy standard OpenTofu definitions on managed cloud or self-host under AGPL-3.0.</p>
      <div class="actions">
        <a class="btn btn-primary" href="${escapeHtml(accountOrigin)}/account">Open Account</a>
        <a class="btn btn-secondary" href="${escapeHtml(formsOrigin)}">Edge Forms 2.0 Spec</a>
      </div>
      <div class="endpoint"><span>API</span><code>${escapeHtml(apiOrigin)}</code></div>
    </div>
    <div class="code-panel">
      <div class="code-meta"><span>main.tf</span><span>takos-inc/edge ~&gt; 2.0</span></div>
      <pre><code>${escapeHtml(SAMPLE_HCL)}</code></pre>
      <div class="code-cmd"><strong>$</strong> tofu init &amp;&amp; tofu apply</div>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <div class="section-head">
      <h2>11 Edge Forms 2.0.0 primitives</h2>
      <p class="section-desc">No proprietary YAML or dashboard-only config. Declare compute, storage, queues, actors, containers, and custom domains through OpenTofu.</p>
    </div>
    <div class="forms-grid">${formsHtml}</div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <div class="section-head">
      <h2>Metered pay-as-you-go pricing</h2>
      <p class="section-desc">No seat fees and zero writes on idle windows. Worker and ObjectBucket egress are zero-rated.</p>
    </div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Resource</th><th>Meter</th><th>Published USD rate</th></tr></thead>
        <tbody>${pricingHtml}</tbody>
      </table>
    </div>
  </div>
</section>

<section class="section" style="border-bottom:0">
  <div class="wrap split">
    <div class="panel">
      <h3>Managed Cloud</h3>
      <p>Point OpenTofu at the API-only Host endpoint for managed HTTPS delivery, custom domains, metered billing, and data export.</p>
      <ul>
        <li>Pure API endpoint at <code>api.takoserver.com</code> (no web console clutter)</li>
        <li>Standalone login approval, Stripe billing, cancellation, and export at <code>account.takoserver.com</code></li>
        <li>Full binary SQLite export when moving off-platform</li>
      </ul>
      <a class="panel-link" href="${escapeHtml(accountOrigin)}/account">Open Account →</a>
    </div>
    <div class="panel">
      <h3>Self-Host (AGPL-3.0)</h3>
      <p>Run the exact same Takoserver codebase and Edge Forms 2.0.0 contract on your own Linux server.</p>
      <ul>
        <li>Shared <code>takos-inc/edge</code> OpenTofu provider across managed and self-hosted hosts</li>
        <li>Portable artifact manifests and resource definitions</li>
        <li>Open source repository and public specification</li>
      </ul>
      <a class="panel-link" href="${escapeHtml(PROVIDER_URL)}">View OpenTofu Provider →</a>
    </div>
  </div>
</section>`;

  return pageShell({
    lang: options.locale,
    title: isJa ? "Takoserver | Takoform Edge Forms 2.0" : "Takoserver",
    description: isJa
      ? "OpenTofu と Takoform Edge Forms 2.0.0 でアプリを配備できるオープンソースのエッジ PaaS。"
      : "The open-source Takoform-native edge PaaS. Deploy standard OpenTofu definitions on managed cloud or self-host under AGPL-3.0.",
    canonicalUrl,
    siteOrigin,
    body,
    formsOrigin,
    accountOrigin,
    autoLocaleRedirect: options.autoLocaleRedirect,
  });
}

export function termsHtml(options?: Partial<SiteOptions>): string {
  const apiOrigin = options?.apiOrigin ?? DEFAULT_API_ORIGIN;
  const accountOrigin = options?.accountOrigin ?? DEFAULT_ACCOUNT_ORIGIN;
  const formsOrigin = options?.formsOrigin ?? DEFAULT_FORMS_ORIGIN;
  const siteOrigin = options?.siteOrigin ?? DEFAULT_SITE_ORIGIN;
  const body = `<article class="wrap doc">
  <h1>Terms of Service</h1>
  <p class="doc-meta">Takoserver Hosted · Edge Forms 2.0.0 · Operated by Takos Inc.</p>
  <h2>1. Service Scope</h2>
  <p>Takoserver Hosted is operated by Takos Inc. as a Takoform Edge Forms 2.0.0 host. Machine-readable discovery and active Forms are served at <code>${escapeHtml(apiOrigin)}/.well-known/takoform</code> and <code>${escapeHtml(apiOrigin)}/takoform/v1/forms</code>.</p>
  <h2>2. Metered Billing (USD)</h2>
  <p>Billable resources are metered in USD according to the rates published on <code>${escapeHtml(siteOrigin)}</code> and in the Host offering catalog. Payment method registration, usage review, cancellations, and statements are handled at <code>${escapeHtml(accountOrigin)}/account</code> via Stripe.</p>
  <h2>3. Cancellation &amp; Data Export</h2>
  <p>Cancelling runtime allowances stops public serving and metering for those resources. SQLite database binary exports remain accessible through <code>${escapeHtml(accountOrigin)}/account</code> during the configured exit grace period (24 hours by default).</p>
  <h2>4. Self-Host Portability</h2>
  <p>Takoserver source code is published under AGPL-3.0-or-later. Workloads declared with <code>takos-inc/edge</code> and Takoform Edge Forms 2.0.0 can be migrated to any compatible host.</p>
  <h2>5. Governing Law</h2>
  <p>These terms are governed by the laws of Japan.</p>
</article>`;
  return pageShell({
    lang: "en",
    title: "Terms of Service | Takoserver",
    description:
      "Terms of Service for Takoserver Hosted (Takoform Edge Forms 2.0.0), operated by Takos Inc.",
    canonicalUrl: `${siteOrigin}/terms`,
    siteOrigin,
    body,
    formsOrigin,
    accountOrigin,
  });
}

export function privacyHtml(options?: Partial<SiteOptions>): string {
  const apiOrigin = options?.apiOrigin ?? DEFAULT_API_ORIGIN;
  const accountOrigin = options?.accountOrigin ?? DEFAULT_ACCOUNT_ORIGIN;
  const formsOrigin = options?.formsOrigin ?? DEFAULT_FORMS_ORIGIN;
  const siteOrigin = options?.siteOrigin ?? DEFAULT_SITE_ORIGIN;
  const body = `<article class="wrap doc">
  <h1>Privacy Policy</h1>
  <p class="doc-meta">Takoserver Hosted · Operated by Takos Inc.</p>
  <h2>1. Operating Entity</h2>
  <p>Takoserver Hosted (<code>${escapeHtml(siteOrigin)}</code>, <code>${escapeHtml(apiOrigin)}</code>, and <code>${escapeHtml(accountOrigin)}</code>) is operated by Takos Inc.</p>
  <h2>2. Data We Collect</h2>
  <ul>
    <li>Identity and session metadata from configured OIDC providers (provider subject ID, email address, display name, and hashed session tokens).</li>
    <li>Declared Takoform resource configurations, deployment history, and metered usage ledger entries.</li>
    <li>Transient request metadata (IP address for rate limiting and abuse prevention, HTTP method, path, status code, and error identifiers).</li>
  </ul>
  <h2>3. Subprocessors</h2>
  <p>Managed infrastructure is operated on Cloudflare (Workers, Durable Objects, R2, Queues, DNS, TLS) and Fly.io (Container runtime). Payment processing is handled by Stripe; raw card numbers are never stored by Takoserver.</p>
  <h2>4. Retention &amp; Deletion</h2>
  <p>Operational records and billing ledgers are retained as required for service operation, security, and legal compliance. Resources and SQLite data can be deleted or exported via the API and account portal.</p>
</article>`;
  return pageShell({
    lang: "en",
    title: "Privacy Policy | Takoserver",
    description:
      "Privacy Policy for Takoserver Hosted operated by Takos Inc., including subprocessors and data handling.",
    canonicalUrl: `${siteOrigin}/privacy`,
    siteOrigin,
    body,
    formsOrigin,
    accountOrigin,
  });
}

export function notFoundHtml(options?: Partial<SiteOptions>): string {
  const accountOrigin = options?.accountOrigin ?? DEFAULT_ACCOUNT_ORIGIN;
  const formsOrigin = options?.formsOrigin ?? DEFAULT_FORMS_ORIGIN;
  const siteOrigin = options?.siteOrigin ?? DEFAULT_SITE_ORIGIN;
  const body = `<section class="wrap doc">
  <h1>404</h1>
  <p>This page does not exist on Takoserver. For API requests, use <code>https://api.takoserver.com</code>.</p>
  <div class="actions">
    <a class="btn btn-primary" href="/">Back to Takoserver</a>
    <a class="btn btn-secondary" href="${escapeHtml(accountOrigin)}/account">Open Account</a>
  </div>
</section>`;
  return pageShell({
    lang: "en",
    title: "Not Found | Takoserver",
    description: "Page not found.",
    canonicalUrl: `${siteOrigin}/404`,
    siteOrigin,
    body,
    formsOrigin,
    accountOrigin,
    noindex: true,
  });
}
