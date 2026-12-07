/**
 * Shared zero-JS design system stylesheet and pixel tako SVG mark for
 * Takoserver's strict-CSP server-rendered surfaces (`/account`, `/account/signin`,
 * and `/takoform/v1/login/approve`).
 *
 * Served publicly at `GET /account/styles.css` so every SSR HTML response keeps
 * `default-src 'none'; style-src 'self'` with zero inline `<style>` tags, zero
 * inline `style="..."` attributes, and zero `<script>` tags.
 */

const TAKO_MARK_RECTS =
  '<rect class="tako-body" x="9" y="0" width="17" height="8"/>' +
  '<rect class="tako-body" x="8" y="1" width="1" height="30"/>' +
  '<rect class="tako-body" x="26" y="1" width="1" height="33"/>' +
  '<rect class="tako-body" x="7" y="2" width="1" height="30"/>' +
  '<rect class="tako-body" x="27" y="2" width="1" height="30"/>' +
  '<rect class="tako-body" x="6" y="3" width="1" height="31"/>' +
  '<rect class="tako-body" x="28" y="3" width="1" height="22"/>' +
  '<rect class="tako-body" x="29" y="4" width="1" height="20"/>' +
  '<rect class="tako-body" x="5" y="5" width="1" height="29"/>' +
  '<rect class="tako-body" x="4" y="6" width="1" height="15"/>' +
  '<rect class="tako-body" x="30" y="6" width="1" height="17"/>' +
  '<rect class="tako-body" x="3" y="7" width="1" height="13"/>' +
  '<rect class="tako-body" x="31" y="7" width="1" height="15"/>' +
  '<rect class="tako-body" x="2" y="8" width="1" height="9"/>' +
  '<rect class="tako-body" x="9" y="8" width="4" height="23"/>' +
  '<rect class="tako-body" x="15" y="8" width="5" height="3"/>' +
  '<rect class="tako-body" x="22" y="8" width="4" height="23"/>' +
  '<rect class="tako-body" x="32" y="8" width="1" height="13"/>' +
  '<rect class="tako-body" x="1" y="10" width="1" height="4"/>' +
  '<rect class="tako-body" x="13" y="10" width="2" height="21"/>' +
  '<rect class="tako-body" x="20" y="10" width="2" height="24"/>' +
  '<rect class="tako-body" x="33" y="10" width="1" height="10"/>' +
  '<rect class="tako-body" x="17" y="11" width="3" height="20"/>' +
  '<rect class="tako-body" x="16" y="12" width="1" height="1"/>' +
  '<rect class="tako-body" x="15" y="14" width="1" height="20"/>' +
  '<rect class="tako-body" x="16" y="16" width="1" height="18"/>' +
  '<rect class="tako-body" x="0" y="20" width="3" height="2"/>' +
  '<rect class="tako-body" x="1" y="22" width="2" height="2"/>' +
  '<rect class="tako-body" x="3" y="23" width="2" height="8"/>' +
  '<rect class="tako-body" x="2" y="24" width="1" height="2"/>' +
  '<rect class="tako-body" x="28" y="27" width="1" height="4"/>' +
  '<rect class="tako-body" x="29" y="28" width="1" height="3"/>' +
  '<rect class="tako-body" x="2" y="29" width="1" height="2"/>' +
  '<rect class="tako-body" x="30" y="29" width="1" height="2"/>' +
  '<rect class="tako-body" x="1" y="30" width="1" height="1"/>' +
  '<rect class="tako-body" x="31" y="30" width="1" height="1"/>' +
  '<rect class="tako-body" x="10" y="31" width="3" height="1"/>' +
  '<rect class="tako-body" x="17" y="31" width="1" height="1"/>' +
  '<rect class="tako-body" x="22" y="31" width="1" height="1"/>' +
  '<rect class="tako-body" x="25" y="31" width="1" height="3"/>' +
  '<rect class="tako-body" x="10" y="32" width="2" height="2"/>' +
  '<rect class="tako-face" x="13" y="8" width="2" height="2"/>' +
  '<rect class="tako-face" x="20" y="8" width="2" height="2"/>' +
  '<rect class="tako-face" x="15" y="11" width="2" height="1"/>' +
  '<rect class="tako-face" x="15" y="12" width="1" height="2"/>' +
  '<rect class="tako-face" x="16" y="13" width="1" height="3"/>';

/** Pixel tako SVG mark styled exclusively via CSS classes (no inline styles). */
export function takoMarkSvg(size = 24, className = "tako-mark"): string {
  const safeSize = Math.max(12, Math.min(96, Math.trunc(size)));
  const safeClass = /^[A-Za-z0-9 _-]+$/u.test(className) ? className : "tako-mark";
  return `<svg viewBox="0 0 34 34" width="${safeSize}" height="${safeSize}" shape-rendering="crispEdges" class="${safeClass}" aria-hidden="true">${TAKO_MARK_RECTS}</svg>`;
}

export const CONSOLE_STYLES_CSS = `/* Takoserver Console & Auth Stylesheet — zero-JS, strict-CSP */
:root {
  color-scheme: light dark;
  --surface-0: #ffffff;
  --surface-2: #f4f5f6;
  --surface-3: #eceef1;
  --ink-1: #0b0d10;
  --ink-2: #3d434d;
  --ink-3: #636b78;
  --line-1: rgba(11, 13, 16, 0.12);
  --line-2: rgba(11, 13, 16, 0.07);
  --accent: #b0301f;
  --accent-soft: rgba(176, 48, 31, 0.10);
  --mark-face: #ffffff;
  --ok: #157347;
  --ok-soft: rgba(21, 115, 71, 0.11);
  --warn: #a15c07;
  --warn-soft: rgba(161, 92, 7, 0.12);
  --err: #b0301f;
  --err-soft: rgba(176, 48, 31, 0.11);
  --sans: ui-sans-serif, system-ui, -apple-system, "Segoe UI", "Helvetica Neue", "Hiragino Sans", "Noto Sans JP", sans-serif;
  --mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
  --radius-sm: 8px;
  --radius-md: 12px;
  --radius-lg: 16px;
}

@media (prefers-color-scheme: dark) {
  :root {
    --surface-0: #0a0b0d;
    --surface-2: #121418;
    --surface-3: #191c22;
    --ink-1: #f4f5f7;
    --ink-2: #a8b0bc;
    --ink-3: #767f8c;
    --line-1: rgba(244, 245, 247, 0.12);
    --line-2: rgba(244, 245, 247, 0.07);
    --accent: #e45c46;
    --accent-soft: rgba(228, 92, 70, 0.16);
    --mark-face: #121418;
    --ok: #3fb97a;
    --ok-soft: rgba(63, 185, 122, 0.16);
    --warn: #e5a93c;
    --warn-soft: rgba(229, 169, 60, 0.16);
    --err: #ef6a54;
    --err-soft: rgba(239, 106, 84, 0.16);
  }
}

*, *::before, *::after { box-sizing: border-box; }
html, body { overflow-x: clip; }
body {
  margin: 0;
  background: var(--surface-0);
  color: var(--ink-1);
  font: 400 14.5px/1.6 var(--sans);
  -webkit-font-smoothing: antialiased;
  letter-spacing: -0.01em;
}
a { color: inherit; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

.tako-mark { flex: none; display: block; }
.tako-body { fill: var(--accent); }
.tako-face { fill: var(--mark-face); }

.skip {
  position: absolute;
  top: -100px;
  left: 16px;
  padding: 8px 12px;
  background: var(--surface-0);
  border: 1px solid var(--line-1);
  border-radius: var(--radius-sm);
  z-index: 10;
}
.skip:focus { top: 12px; }

.shell {
  width: min(1160px, calc(100% - 48px));
  margin: 0 auto;
}

/* Header */
.top {
  min-height: 68px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 20px;
  padding: 12px 0;
  border-bottom: 1px solid var(--line-1);
}
.top-left {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  min-width: 0;
}
.brand-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  text-decoration: none;
  flex: none;
}
.top-left nav {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 2px 18px;
}
.top-left nav a {
  display: inline-flex;
  align-items: center;
  min-height: 36px;
  font-size: 13.5px;
  color: var(--ink-2);
  text-decoration: none;
  white-space: nowrap;
}
.top-left nav a:first-child {
  font-size: 16px;
  font-weight: 600;
  letter-spacing: -0.03em;
  color: var(--ink-1);
  margin-right: 8px;
}
.top-left nav a:hover { color: var(--ink-1); }

.top-right {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 12px;
}
.user-chip {
  font-size: 13px;
  color: var(--ink-2);
  max-width: 280px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.org-switch {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin: 0;
}
.inline-form { display: inline-flex; align-items: center; gap: 6px; margin: 0; }

/* Page Header & Tabs */
.console-head {
  padding: 24px 0 0;
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px 24px;
}
.console-head h1 {
  margin: 0;
  font-size: clamp(22px, 2.8vw, 28px);
  font-weight: 600;
  letter-spacing: -0.03em;
  line-height: 1.25;
}
.console-sub {
  margin: 6px 0 0;
  color: var(--ink-2);
  font-size: 13.5px;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 12px;
}
.console-lede {
  margin: 10px 0 0;
  color: var(--ink-2);
  font-size: 13.5px;
  max-width: 72ch;
}

.tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  margin: 18px 0 24px;
  border-bottom: 1px solid var(--line-1);
  overflow-x: auto;
  scrollbar-width: thin;
}
.tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 10px 14px;
  margin-bottom: -1px;
  font-size: 13.5px;
  font-weight: 500;
  color: var(--ink-2);
  text-decoration: none;
  white-space: nowrap;
  border-bottom: 2px solid transparent;
  transition: color 120ms ease-out, border-color 120ms ease-out;
}
.tab:hover { color: var(--ink-1); }
.tab[aria-current="page"] {
  color: var(--ink-1);
  border-bottom-color: var(--accent);
  font-weight: 600;
}

/* Typography & Code */
h2 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  letter-spacing: -0.02em;
  line-height: 1.35;
}
h3 {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  letter-spacing: -0.01em;
}
p { margin: 8px 0 0; }
.muted { color: var(--ink-3); }
.secondary-text { color: var(--ink-2); font-size: 13.5px; }
.mono {
  font-family: var(--mono);
  font-size: 12.5px;
  font-variant-numeric: tabular-nums;
  letter-spacing: 0;
}
code {
  font-family: var(--mono);
  font-size: 12.5px;
  padding: 1px 6px;
  border: 1px solid var(--line-2);
  border-radius: 6px;
  background: var(--surface-2);
  color: var(--ink-1);
  overflow-wrap: anywhere;
}
pre {
  margin: 12px 0 0;
  padding: 14px 16px;
  border: 1px solid var(--line-1);
  border-radius: var(--radius-md);
  background: var(--surface-2);
  color: var(--ink-1);
  font: 12.5px/1.65 var(--mono);
  letter-spacing: 0;
  overflow-x: auto;
}
pre.json-pre {
  margin: 8px 0 0;
  padding: 10px 12px;
  font-size: 12px;
  line-height: 1.55;
  max-height: 300px;
  overflow: auto;
}
.code-file {
  display: block;
  margin-bottom: 8px;
  color: var(--ink-3);
  font-size: 11.5px;
}

/* Alerts & Banners */
.banner {
  margin: 16px 0 0;
  padding: 11px 14px;
  border-radius: var(--radius-md);
  border: 1px solid var(--line-1);
  font-size: 13.5px;
}
.banner-status {
  background: var(--ok-soft);
  border-color: var(--ok);
  color: var(--ink-1);
}
.banner-warn {
  background: var(--warn-soft);
  border-color: var(--warn);
  color: var(--ink-1);
}
.banner-error {
  background: var(--err-soft);
  border-color: var(--err);
  color: var(--ink-1);
}

/* KPI Grid */
.kpi-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 14px;
  margin-bottom: 20px;
}
.kpi-card {
  padding: 16px 18px;
  background: var(--surface-2);
  border: 1px solid var(--line-1);
  border-radius: var(--radius-md);
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.kpi-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--ink-3);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.kpi-value {
  font-size: 24px;
  font-weight: 600;
  letter-spacing: -0.03em;
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.kpi-sub {
  font-size: 12.5px;
  color: var(--ink-2);
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.kpi-link {
  margin-top: auto;
  padding-top: 6px;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--ink-2);
  text-decoration: underline;
  text-decoration-color: var(--line-1);
  text-underline-offset: 3px;
}
.kpi-link:hover { color: var(--ink-1); text-decoration-color: var(--ink-1); }

/* Panels & Layouts */
.stack { display: grid; gap: 18px; }
.panel-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 18px;
  align-items: start;
}
.panel {
  padding: 18px 20px;
  background: var(--surface-0);
  border: 1px solid var(--line-1);
  border-radius: var(--radius-lg);
  min-width: 0;
}
.panel-muted {
  background: var(--surface-2);
}
.panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 16px;
  margin-bottom: 12px;
}
.panel-head-sub {
  color: var(--ink-3);
  font-size: 12.5px;
}

/* Badges & Pills */
.badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 550;
  line-height: 1.5;
  border: 1px solid var(--line-1);
  background: var(--surface-2);
  color: var(--ink-2);
  white-space: nowrap;
}
.badge-ok {
  background: var(--ok-soft);
  border-color: transparent;
  color: var(--ok);
}
.badge-warn {
  background: var(--warn-soft);
  border-color: transparent;
  color: var(--warn);
}
.badge-err {
  background: var(--err-soft);
  border-color: transparent;
  color: var(--err);
}
.badge-accent {
  background: var(--accent-soft);
  border-color: transparent;
  color: var(--accent);
}
.badge-group {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  align-items: center;
}

/* Buttons */
.pill {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 38px;
  padding: 8px 16px;
  border-radius: 999px;
  font: 500 13.5px/1.2 var(--sans);
  text-decoration: none;
  white-space: nowrap;
  cursor: pointer;
  border: 1px solid var(--line-1);
  background: var(--surface-2);
  color: var(--ink-1);
  transition: opacity 120ms ease-out, border-color 120ms ease-out, background 120ms ease-out;
}
.pill.primary {
  background: var(--ink-1);
  color: var(--surface-0);
  border-color: var(--ink-1);
}
.pill.secondary {
  background: var(--surface-2);
  color: var(--ink-1);
  border-color: var(--line-1);
}
.pill.danger {
  background: var(--err-soft);
  color: var(--err);
  border-color: var(--err);
}
.pill.sm {
  min-height: 30px;
  padding: 5px 12px;
  font-size: 12.5px;
}
.pill.full { width: 100%; }
.pill:active { opacity: 0.76; }
@media (hover: hover) {
  .pill.primary:hover { opacity: 0.86; }
  .pill.secondary:hover { border-color: var(--ink-3); background: var(--surface-3); }
  .pill.danger:hover { background: var(--err); color: var(--surface-0); }
}

.action-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 10px;
  margin-top: 12px;
}
.action-link {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--ink-2);
  text-decoration: underline;
  text-decoration-color: var(--line-1);
  text-underline-offset: 3px;
  white-space: nowrap;
}
.action-link:hover { color: var(--ink-1); text-decoration-color: var(--ink-1); }
.ext-link {
  font-family: var(--mono);
  font-size: 12.5px;
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: 3px;
  overflow-wrap: anywhere;
}
.ext-link:hover { opacity: 0.82; }

/* Forms */
.field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin-top: 12px;
}
.field-label {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--ink-2);
}
input[type="text"],
input:not([type]),
select,
textarea {
  font: 400 13.5px/1.4 var(--sans);
  color: var(--ink-1);
  background: var(--surface-0);
  border: 1px solid var(--line-1);
  border-radius: var(--radius-sm);
  padding: 7px 10px;
  min-height: 36px;
  max-width: 100%;
}
textarea {
  font-family: var(--mono);
  font-size: 12.5px;
  width: 100%;
  min-height: 88px;
  resize: vertical;
}
select.compact-select {
  min-height: 30px;
  padding: 4px 8px;
  font-size: 12.5px;
  max-width: 210px;
}
.form-row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 10px 12px;
  margin-top: 12px;
}
.form-row label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12.5px;
  color: var(--ink-2);
}
.filter-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 10px 12px;
  padding: 14px 16px;
  margin-bottom: 16px;
  background: var(--surface-2);
  border: 1px solid var(--line-1);
  border-radius: var(--radius-md);
}
.filter-bar label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  font-weight: 500;
  color: var(--ink-2);
}

/* Tables */
.table-wrap {
  width: 100%;
  overflow-x: auto;
  border: 1px solid var(--line-1);
  border-radius: var(--radius-md);
  background: var(--surface-0);
}
table.data-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13.5px;
  font-variant-numeric: tabular-nums;
}
table.data-table th,
table.data-table td {
  padding: 10px 12px;
  text-align: left;
  vertical-align: top;
  border-bottom: 1px solid var(--line-2);
}
table.data-table thead th {
  font-size: 11.5px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--ink-3);
  background: var(--surface-2);
  border-bottom: 1px solid var(--line-1);
  white-space: nowrap;
}
table.data-table tbody tr:last-child td { border-bottom: none; }
table.data-table tbody tr:hover { background: var(--surface-2); }
.cell-stack {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.cell-sub {
  font-size: 12px;
  color: var(--ink-3);
}

/* Endpoint list & KV grids */
.kv-list {
  margin: 0;
  padding: 0;
  display: grid;
  gap: 8px;
}
.kv-row {
  display: grid;
  grid-template-columns: 120px minmax(0, 1fr);
  gap: 8px 12px;
  align-items: baseline;
  font-size: 13px;
}
.kv-row dt {
  margin: 0;
  color: var(--ink-3);
  font-weight: 500;
}
.kv-row dd {
  margin: 0;
  min-width: 0;
  overflow-wrap: anywhere;
}
.form-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 12px;
}
.form-chips code {
  font-size: 11.5px;
  padding: 2px 8px;
  border-radius: 999px;
}

/* Details disclosure drawers */
details.drawer {
  border: 1px solid var(--line-1);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  padding: 6px 10px;
}
details.drawer summary {
  cursor: pointer;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--ink-2);
  list-style: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
details.drawer summary::-webkit-details-marker { display: none; }
details.drawer summary::before {
  content: "\\25B8";
  font-size: 11px;
  color: var(--ink-3);
}
details.drawer[open] summary::before { content: "\\25BE"; }
details.drawer summary:hover { color: var(--ink-1); }
.drawer-body {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--line-2);
  display: grid;
  gap: 8px;
}
.drawer-section-label {
  font-size: 11.5px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--ink-3);
  margin: 4px 0 0;
}

/* Pagination */
.pager {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 14px;
  font-size: 13px;
  color: var(--ink-2);
}
.pager-links { display: flex; align-items: center; gap: 8px; }

/* Empty state */
.empty-state {
  padding: 24px 20px;
  text-align: center;
  background: var(--surface-2);
  border: 1px solid var(--line-1);
  border-radius: var(--radius-md);
  color: var(--ink-2);
}
.empty-state p { margin: 6px 0 0; font-size: 13.5px; }

/* Auth & Login Approval centered card */
.auth-main {
  min-height: calc(100svh - 150px);
  display: grid;
  place-items: center;
  padding: 32px 0 48px;
}
.auth-card {
  width: min(480px, 100%);
  padding: 28px 30px;
  background: var(--surface-0);
  border: 1px solid var(--line-1);
  border-radius: var(--radius-lg);
}
.auth-card-head {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 12px;
}
.auth-card h1 {
  margin: 0;
  font-size: 22px;
  font-weight: 600;
  letter-spacing: -0.03em;
}
.auth-providers {
  display: grid;
  gap: 10px;
  margin: 18px 0;
}
.auth-divider {
  margin: 18px 0 12px;
  border-top: 1px solid var(--line-1);
  padding-top: 14px;
}
.device-code-box {
  margin: 16px 0;
  padding: 16px;
  text-align: center;
  background: var(--surface-2);
  border: 1px solid var(--line-1);
  border-radius: var(--radius-md);
}
.device-code {
  display: block;
  font: 600 22px/1.3 var(--mono);
  letter-spacing: 0.14em;
  color: var(--ink-1);
  margin-top: 4px;
}
.wallet-balance-line {
  margin: 0;
  font-size: 15px;
  font-variant-numeric: tabular-nums;
}

/* Footer */
footer.console-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px 20px;
  margin-top: 48px;
  padding: 18px 0 28px;
  border-top: 1px solid var(--line-1);
  color: var(--ink-3);
  font-size: 12.5px;
}
.footer-brand { color: var(--ink-1); font-weight: 600; }
.footer-links { display: flex; flex-wrap: wrap; gap: 4px 18px; }
.footer-links a {
  display: inline-flex;
  align-items: center;
  min-height: 32px;
  text-decoration: none;
  white-space: nowrap;
}
.footer-links a:hover { color: var(--ink-1); }

@media (max-width: 960px) {
  .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .panel-grid { grid-template-columns: minmax(0, 1fr); }
}

@media (max-width: 640px) {
  .shell { width: calc(100% - 28px); }
  .kpi-grid { grid-template-columns: minmax(0, 1fr); }
  .kv-row { grid-template-columns: minmax(0, 1fr); gap: 2px; }
  .auth-card { padding: 22px 18px; }
  .user-chip { max-width: 100%; }
}

@media (prefers-reduced-motion: reduce) {
  .pill, .tab { transition: none; }
}
`;
