import { validWalletHistory } from "./wallet-history.ts";
import { identifier, object } from "../core/json.ts";
import type { CheckoutContext, CheckoutOrder, CheckoutStatus } from "./checkout.ts";
import type { Service, UsageBreakdown } from "./ledger.ts";
import { type RuntimeRate, validCheckoutTerms } from "./rates.ts";

export type AccountPageSession =
  | {
      audience: "web";
      organizationLabel: string;
      csrfToken: string;
      paymentMethod: { id: string; label: string } | null;
      fundingPath?: string;
    }
  | { audience: "mobile-read"; organizationLabel: string };
export type AccountPageOptions = {
  pageUrl: string;
  apiBaseUrl: string;
  // The host authenticates the incoming browser request and decides audience.
  authenticate: (request: Request) => Promise<AccountPageSession | null>;
  // Local composition with createAccountApi. The host forwards verified auth
  // from browserRequest; this page never reads, stores, or renders credentials.
  apiFetch: (apiRequest: Request, browserRequest: Request) => Promise<Response>;
  onUnauthenticated?: (request: Request) => Promise<Response> | Response;
};

type Status = {
  consent:
    | { currency: "USD"; minimumMicros: number; maximumMicros: number }
    | {
        currency: "JPY";
        minimumMicros: 0;
        monthlyBaseMicros: number;
        maximumMicros: number;
      }
    | null;
  active: Record<Service, boolean>;
  anchor: string | null;
  quoteUnavailable?: true;
  wallet?: {
    currency: "JPY";
    monthlyBaseMicros: number | null;
    balanceMicros: number;
    reservedMicros: number;
    availableMicros: number;
    deficitMicros: number;
    fundedThrough: string | null;
    suspended: boolean;
  };
};
type AccountUsage = UsageBreakdown & {
  currency?: "USD" | "JPY";
  baseChargeMicros?: number;
};
type View = {
  status: Status;
  usage: AccountUsage;
  order: CheckoutStatus | null;
  canManage: boolean;
  paymentMethodAvailable: boolean;
};
const serviceNames: Record<Service, string> = {
  management: "Takosumi の管理",
  runtime: "Takoserver の稼働",
};
const keyPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{15,127}$/;
function esc(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c,
  );
}
function dollars(micros: number): string {
  if (!Number.isSafeInteger(micros) || micros < 0) throw new TypeError("Invalid money");
  const whole = BigInt(micros) / 1_000_000n;
  const fraction = String(BigInt(micros) % 1_000_000n)
    .padStart(6, "0")
    .replace(/0+$/, "")
    .padEnd(2, "0");
  return `$${whole.toLocaleString("en-US")}.${fraction}`;
}
function money(micros: number, currency: "USD" | "JPY"): string {
  if (currency === "USD") return dollars(micros);
  if (!Number.isSafeInteger(micros) || micros < 0) throw new TypeError("Invalid money");
  const whole = BigInt(micros) / 1_000_000n;
  const fraction = String(BigInt(micros) % 1_000_000n)
    .padStart(6, "0")
    .replace(/0+$/, "");
  return `¥${whole.toLocaleString("ja-JP")}${fraction ? `.${fraction}` : ""}`;
}
function decimalPrice(value: string, currency: "USD" | "JPY"): string {
  return `${currency === "JPY" ? "JPY ¥" : "USD "}${esc(value)}`;
}
function micros(text: string): number | null {
  if (!/^(?:0|[1-9][0-9]{0,9})(?:\.[0-9]{1,6})?$/.test(text)) return null;
  const [whole, fraction = ""] = text.split(".");
  const amount = BigInt(whole ?? "0") * 1_000_000n + BigInt(fraction.padEnd(6, "0"));
  return amount <= BigInt(Number.MAX_SAFE_INTEGER) && amount > 0n ? Number(amount) : null;
}
function amountMicros(text: string, currency: "USD" | "JPY"): number | null {
  if (currency === "USD") return micros(text);
  if (!/^[1-9][0-9]{0,9}$/.test(text)) return null;
  const amount = BigInt(text) * 1_000_000n;
  return amount <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(amount) : null;
}
function randomKey(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}
function safeId(value: unknown): value is string {
  return identifier(value);
}
function safeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}
function validContext(value: unknown): value is CheckoutContext {
  return (
    object(value) &&
    (value.paymentMethodId === null || safeId(value.paymentMethodId)) &&
    typeof value.paymentMethodUnavailable === "boolean" &&
    (!value.paymentMethodUnavailable || value.paymentMethodId === null) &&
    (value.pendingOrderId === null || safeId(value.pendingOrderId))
  );
}
function validSession(value: AccountPageSession): boolean {
  if (
    typeof value.organizationLabel !== "string" ||
    !value.organizationLabel.isWellFormed() ||
    [...value.organizationLabel].length > 128
  )
    return false;
  if (value.audience === "mobile-read") return true;
  return (
    value.audience === "web" &&
    /^[A-Za-z0-9._~-]{32,256}$/.test(value.csrfToken) &&
    (value.fundingPath === undefined ||
      (typeof value.fundingPath === "string" && safeFundingPath(value.fundingPath))) &&
    (value.paymentMethod === null ||
      (safeId(value.paymentMethod.id) &&
        typeof value.paymentMethod.label === "string" &&
        value.paymentMethod.label.isWellFormed() &&
        [...value.paymentMethod.label].length <= 128))
  );
}
function safeFundingPath(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 512 &&
    /^\/(?!\/)[A-Za-z0-9._~/-]*$/.test(value) &&
    value.split("/").every((part) => part !== "." && part !== "..")
  );
}
function validStatus(value: unknown): value is Status {
  if (
    !object(value) ||
    !object(value.active) ||
    typeof value.active.management !== "boolean" ||
    typeof value.active.runtime !== "boolean"
  )
    return false;
  if (Object.hasOwn(value, "quoteUnavailable") && value.quoteUnavailable !== true) return false;
  if (value.consent !== null) {
    const consent = value.consent;
    if (!object(consent) || !safeInteger(consent.maximumMicros)) return false;
    if (consent.currency === "USD") {
      if (
        !safeInteger(consent.minimumMicros) ||
        consent.minimumMicros <= 0 ||
        consent.maximumMicros < consent.minimumMicros ||
        Object.hasOwn(consent, "monthlyBaseMicros")
      )
        return false;
    } else if (
      consent.currency !== "JPY" ||
      consent.minimumMicros !== 0 ||
      !safeInteger(consent.monthlyBaseMicros) ||
      consent.monthlyBaseMicros <= 0 ||
      consent.monthlyBaseMicros % 1_000_000 !== 0 ||
      consent.maximumMicros < consent.monthlyBaseMicros ||
      consent.maximumMicros % 1_000_000 !== 0
    )
      return false;
  }
  if (Object.hasOwn(value, "wallet")) {
    const wallet = value.wallet;
    if (!object(wallet) || wallet.currency !== "JPY") return false;
    if (
      (wallet.monthlyBaseMicros === null
        ? value.quoteUnavailable !== true ||
          value.consent !== null ||
          value.anchor !== null ||
          wallet.fundedThrough !== null ||
          wallet.reservedMicros !== 0
        : !safeInteger(wallet.monthlyBaseMicros) ||
          wallet.monthlyBaseMicros <= 0 ||
          wallet.monthlyBaseMicros % 1_000_000 !== 0) ||
      !safeInteger(wallet.balanceMicros) ||
      wallet.balanceMicros < 0 ||
      !safeInteger(wallet.reservedMicros) ||
      wallet.reservedMicros < 0 ||
      !safeInteger(wallet.availableMicros) ||
      wallet.availableMicros < 0 ||
      !safeInteger(wallet.deficitMicros) ||
      wallet.deficitMicros < 0 ||
      (wallet.fundedThrough !== null && typeof wallet.fundedThrough !== "string") ||
      typeof wallet.suspended !== "boolean"
    )
      return false;
    if (
      (wallet.fundedThrough !== null &&
        (!Number.isFinite(Date.parse(wallet.fundedThrough)) ||
          new Date(wallet.fundedThrough).toISOString() !== wallet.fundedThrough)) ||
      // A reversal can produce a deficit after all holds have settled.
      // Held funds still belong to their original execution receipts.
      (wallet.suspended
        ? wallet.availableMicros !== 0 || (wallet.deficitMicros > 0 && wallet.balanceMicros !== 0)
        : wallet.deficitMicros !== 0 ||
          wallet.availableMicros !== wallet.balanceMicros - wallet.reservedMicros)
    )
      return false;
    if (object(value.consent)) {
      if (value.consent.currency === "JPY") {
        if (value.consent.monthlyBaseMicros !== wallet.monthlyBaseMicros) return false;
      } else if (value.consent.currency === "USD") return false;
    }
  }
  if (object(value.consent) && value.consent.currency === "JPY" && !Object.hasOwn(value, "wallet"))
    return false;
  if (
    value.quoteUnavailable &&
    value.consent === null &&
    (!object(value.wallet) || value.wallet.monthlyBaseMicros !== null)
  )
    return false;
  if ((value.active.management || value.active.runtime) && value.consent === null) return false;
  return value.anchor === null || typeof value.anchor === "string";
}
function validUsage(value: unknown): value is AccountUsage {
  if (
    !object(value) ||
    typeof value.asOf !== "string" ||
    !safeInteger(value.usageMicros) ||
    !safeInteger(value.reservedMicros) ||
    !safeInteger(value.projectedMicros) ||
    !safeInteger(value.minimumAdjustmentMicros) ||
    !object(value.byService) ||
    !object(value.byApp) ||
    typeof value.blocked !== "boolean"
  )
    return false;
  if (
    Object.hasOwn(value, "walletHistory") &&
    (value.currency !== "JPY" || !validWalletHistory(value.walletHistory, value.asOf))
  )
    return false;
  const byService = value.byService,
    byApp = value.byApp;
  if (
    (value.currency !== undefined && value.currency !== "USD" && value.currency !== "JPY") ||
    (value.baseChargeMicros !== undefined &&
      (!safeInteger(value.baseChargeMicros) || value.baseChargeMicros < 0))
  )
    return false;
  if (
    value.usageMicros < 0 ||
    value.reservedMicros < 0 ||
    value.projectedMicros < 0 ||
    value.minimumAdjustmentMicros < 0 ||
    (value.currency === "JPY" && value.minimumAdjustmentMicros !== 0)
  )
    return false;
  return (
    ["management", "runtime"].every((name) => {
      const row = byService[name];
      return (
        object(row) &&
        Number.isSafeInteger(row.usageMicros) &&
        Number(row.usageMicros) >= 0 &&
        Number.isSafeInteger(row.reservedMicros) &&
        Number(row.reservedMicros) >= 0
      );
    }) &&
    Object.values(byApp).every(
      (row) =>
        object(row) &&
        Number.isSafeInteger(row.usageMicros) &&
        Number(row.usageMicros) >= 0 &&
        Number.isSafeInteger(row.reservedMicros) &&
        Number(row.reservedMicros) >= 0,
    )
  );
}
function validOrder(value: unknown): value is CheckoutStatus {
  if (
    !object(value) ||
    !object(value.order) ||
    !["pending", "expired", "approved"].includes(String(value.state)) ||
    !safeId(value.order.id) ||
    !Array.isArray(value.order.services) ||
    !value.order.services.every((s) => s === "management" || s === "runtime") ||
    !object(value.order.terms) ||
    !object(value.order.consent)
  )
    return false;
  const terms = value.order.terms,
    consent = value.order.consent;
  return (
    validCheckoutTerms(terms, value.order.services) &&
    consent.currency === terms.currency &&
    consent.taxMode === terms.taxMode &&
    consent.priceVersion === terms.priceVersion &&
    consent.minimumMicros === terms.minimumMicros &&
    (terms.currency !== "JPY" ||
      ("monthlyBaseMicros" in consent && consent.monthlyBaseMicros === terms.monthlyBaseMicros)) &&
    (terms.currency !== "USD" || !("monthlyBaseMicros" in consent)) &&
    typeof consent.maximumMicros === "number" &&
    Number.isSafeInteger(consent.maximumMicros) &&
    (terms.currency === "JPY"
      ? "monthlyBaseMicros" in terms &&
        consent.maximumMicros >= terms.monthlyBaseMicros &&
        consent.maximumMicros % 1_000_000 === 0 &&
        (!value.order.services.includes("runtime") ||
          (!!terms.runtimeAllowance &&
            terms.runtimeAllowance.asset === "JPY" &&
            Number(terms.runtimeAllowance.maximumAmount) > 0 &&
            Number(terms.runtimeAllowance.maximumAmount) ===
              (consent.maximumMicros - terms.monthlyBaseMicros) / 1_000_000))
      : consent.maximumMicros >= terms.minimumMicros) &&
    safeId(consent.paymentMethodId) &&
    typeof value.order.expiresAt === "string"
  );
}
function headers(): Headers {
  return new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store, private",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  });
}
function html(title: string, main: string, status = 200, extra?: HeadersInit): Response {
  const h = headers();
  if (extra) for (const [key, value] of new Headers(extra)) h.set(key, value);
  return new Response(
    `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} | Takoserver</title><style>:root{color-scheme:light;--ink:#172d3d;--sub:#526777;--line:#d9e2e7;--sky:#eef5f8;--blue:#0956a4;--navy:#123d5d;--red:#9b3434}*{box-sizing:border-box}body{margin:0;background:#f7fafb;color:var(--ink);font:16px/1.6 system-ui,sans-serif}header{background:var(--navy);color:white;padding:1rem max(1.25rem,calc((100vw - 70rem)/2))}header strong{font-size:1.1rem;letter-spacing:.02em}main{max-width:70rem;margin:auto;padding:clamp(1rem,3vw,2rem)}h1,h2,h3{line-height:1.3}h1{font-size:clamp(1.8rem,4vw,2.5rem);margin:.3rem 0 1.5rem}h2{font-size:1.25rem;margin:0 0 .7rem}.eyebrow{font-size:.8rem;letter-spacing:.08em;font-weight:700;color:var(--sub);text-transform:uppercase}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,20rem),1fr));gap:1rem}.card{background:white;border:1px solid var(--line);border-radius:1rem;padding:1.3rem;box-shadow:0 3px 14px #1731450a;margin-bottom:1rem;overflow-wrap:anywhere}.hero{background:linear-gradient(130deg,#e8f3f8,#fff)}.amount{font-size:clamp(2rem,5vw,3rem);font-weight:750;line-height:1.1;letter-spacing:-.03em}.muted{color:var(--sub)}.pill{display:inline-block;border-radius:99px;background:#e4f2ec;color:#17634a;padding:.15rem .65rem;font-size:.8rem;font-weight:700}.off{background:#edf1f3;color:#526777}.fund{display:inline-flex;align-items:center;justify-content:center;min-height:2.8rem;padding:.45rem 1rem;border-radius:.55rem;background:var(--blue);color:#fff;font-weight:700;text-decoration:none}.fund:focus-visible{outline:3px solid #ffbb48;outline-offset:2px}.notice{border-left:4px solid var(--blue);padding:.8rem 1rem;background:#eaf3fc;border-radius:.35rem;margin-bottom:1rem}.error{border-left-color:var(--red);background:#fff0ee}label{display:block;font-weight:650;margin:.75rem 0 .3rem}input[type=text],select{font:inherit;width:100%;min-height:2.8rem;border:1px solid #778c98;border-radius:.5rem;padding:.5rem;background:white}input[type=checkbox]{width:1.2rem;height:1.2rem;vertical-align:middle;margin-right:.5rem}button{font:inherit;font-weight:700;border:0;border-radius:.55rem;background:var(--blue);color:white;min-height:2.8rem;padding:.5rem 1rem;cursor:pointer;margin-top:1rem;width:100%}button.secondary{background:white;color:var(--navy);border:1px solid var(--navy)}button.danger{background:#8a3333}button:focus-visible,input:focus-visible{outline:3px solid #ffbb48;outline-offset:2px}.row{display:flex;justify-content:space-between;gap:1rem;border-bottom:1px solid var(--line);padding:.5rem 0}.row:last-child{border:0}.row>span{min-width:0}.row>span:last-child{text-align:right;font-weight:650;flex-shrink:0;max-width:50%}.small{font-size:.9rem}meter{width:100%;height:1rem}ul{padding-left:1.3rem}.rate-refs{display:flex;flex-wrap:wrap;list-style:none;padding:0;gap:.35rem;font-size:.85rem}.rate-refs li{padding:.15rem .45rem;background:var(--sky);border-radius:.3rem;max-width:100%}.warning{background:#fff7e9;border:1px solid #eed7a2;border-radius:.7rem;padding:1rem}form{margin-top:.8rem}footer{color:var(--sub);font-size:.85rem;margin:2rem 0}@media(max-width:39rem){header{padding:1rem}main{padding:1rem}.card{padding:1rem}.row{align-items:flex-start}}</style></head><body><header><strong>Takoserver</strong> <span aria-hidden="true">/</span> アカウント</header><main>${main}<footer>表示通貨は契約により USD または JPY。利用実績と予約は表示時点の記録です。契約とデータの削除は別の操作です。</footer></main></body></html>`,
    { status, headers: h },
  );
}
function redirect(url: URL): Response {
  return new Response(null, {
    status: 303,
    headers: {
      Location: url.toString(),
      "Cache-Control": "no-store, private",
      "Referrer-Policy": "no-referrer",
    },
  });
}
function error(message: string, status: number): Response {
  return html(
    "確認できません",
    `<div class="card"><h1>確認できません</h1><p>${esc(message)}</p></div>`,
    status,
  );
}
async function form(request: Request): Promise<URLSearchParams | null> {
  if (
    !/^application\/x-www-form-urlencoded(?:\s*;\s*charset=utf-8)?$/i.test(
      request.headers.get("content-type") ?? "",
    )
  )
    return null;
  const declared = request.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > 4096)) return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    length += part.value.byteLength;
    if (length > 4096) {
      await reader.cancel();
      return null;
    }
    chunks.push(part.value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    for (const pair of text.split("&"))
      for (const field of pair.split("=")) decodeURIComponent(field.replace(/\+/g, " "));
  } catch {
    return null;
  }
  return new URLSearchParams(text);
}
function one(fields: URLSearchParams, name: string): string | null {
  const all = fields.getAll(name);
  return all.length === 1 ? (all[0] ?? null) : null;
}
async function json(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new TypeError("Empty API response");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > 262_144) {
        await reader.cancel();
        throw new TypeError("Large API response");
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
}
function apiUrl(base: URL, path: string): string {
  return `${base.toString().replace(/\/$/, "")}/account${path}`;
}
function formFields(action: string, csrf: string, extra: string): string {
  return `<input type="hidden" name="action" value="${esc(action)}"><input type="hidden" name="csrf" value="${esc(csrf)}">${extra}`;
}
function usageCard(view: View): string {
  const { status, usage } = view;
  const currency = status.consent?.currency ?? status.wallet?.currency ?? usage.currency ?? "USD";
  const maximum = status.consent?.maximumMicros ?? 0;
  const limit =
    maximum > 0
      ? `<meter min="0" max="${maximum}" value="${Math.min(usage.projectedMicros, maximum)}" aria-label="月間上限に対する請求見込み"></meter><p class="small muted">合意した月間上限 ${money(maximum, currency)}。超過する新しい有料処理は停止します。</p>`
      : '<p class="muted">有料契約はありません。</p>';
  const baseCharge =
    usage.baseChargeMicros === undefined ? "—" : money(usage.baseChargeMicros, currency);
  const products = (["management", "runtime"] as const)
    .map(
      (name) =>
        `<div class="row"><span>${serviceNames[name]} <span class="pill ${status.active[name] ? "" : "off"}">${status.active[name] ? "利用中" : "停止"}</span></span><span>${money(usage.byService[name].usageMicros, currency)}<br><small class="muted">予約 ${money(usage.byService[name].reservedMicros, currency)}</small></span></div>`,
    )
    .join("");
  const apps =
    Object.entries(usage.byApp)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([name, amounts]) =>
          `<div class="row"><span>${esc(name)}</span><span>${money(amounts.usageMicros, currency)}<br><small class="muted">予約 ${money(amounts.reservedMicros, currency)}</small></span></div>`,
      )
      .join("") || '<p class="muted">この期間のアプリ別利用はありません。</p>';
  return `<section class="card hero" aria-labelledby="usage-title"><p class="eyebrow">今期の合計</p><h2 id="usage-title">請求見込み</h2><div class="amount">${money(usage.projectedMicros, currency)}</div><p class="muted">基本料 ${baseCharge} ・従量利用 ${money(usage.usageMicros, currency)} ・予約中 ${money(usage.reservedMicros, currency)}${currency === "USD" ? ` ・最低月額との差額 ${money(usage.minimumAdjustmentMicros, currency)}` : ""}</p>${limit}<p class="small muted">集計時点 ${esc(usage.asOf)} UTC</p></section><div class="grid"><section class="card" aria-labelledby="product-title"><h2 id="product-title">製品別の内訳</h2>${products}</section><section class="card" aria-labelledby="app-title"><h2 id="app-title">アプリ別の内訳</h2>${apps}</section></div>`;
}
function walletHistoryCard(usage: AccountUsage): string {
  const history = usage.walletHistory;
  if (!history || (!history.statements.length && !history.funding.length)) return "";
  const yen = (value: number) => money(value, "JPY");
  const date = (value: string) => esc(value.slice(0, 16).replace("T", " ")) + " UTC";
  const statements = history.statements
    .map(
      (line) =>
        `<div class="row"><span>${date(line.start)} から<br>${date(line.end)} まで</span><strong>${yen(line.totalMicros)}</strong></div><p class="small">基本料 ${yen(line.baseMicros)} ・管理 ${yen(line.managementMicros)} ・稼働 ${yen(line.runtimeMicros)}</p><p class="small muted">未使用の予約解除額 ${yen(line.releasedMicros)}</p>`,
    )
    .join("");
  const funding = history.funding
    .map(
      (line) =>
        `<div class="row"><span>${line.kind === "deposit" ? "入金" : "入金取消"}<br><small class="muted">${line.postedAt ? date(line.postedAt) : "記録日時なし"}</small></span><strong>${line.kind === "deposit" ? "+" : "−"}${yen(line.amountMicros)}</strong></div>`,
    )
    .join("");
  return `<details class="card"><summary>確定明細と入金履歴</summary>${statements ? `<h3>確定した利用料</h3><p class="small muted">直近6期間まで表示します。予約を解除した金額は利用料に含みません。</p>${statements}` : ""}${funding ? `<h3>入金と取消</h3><p class="small muted">直近6件まで表示します。入金は利用料とは別に記録します。</p>${funding}` : ""}</details>`;
}
function remainingBudget({ status, usage }: View): string {
  const { wallet, consent } = status;
  if (!wallet || consent?.currency !== "JPY") return "";
  // The monthly projection already includes the base and this period's
  // outstanding holds. Wallet funds can span several billing periods.
  const remaining = Math.max(0, consent.maximumMicros - usage.projectedMicros);
  const active = status.active.management || status.active.runtime;
  const canSpend =
    active &&
    !usage.blocked &&
    !wallet.suspended &&
    wallet.fundedThrough !== null &&
    Date.parse(wallet.fundedThrough) > Date.parse(usage.asOf);
  const reason = !canSpend
    ? ""
    : remaining === 0
      ? "今期の月間上限に達したため、新しい従量利用を停止しています。"
      : wallet.availableMicros === 0
        ? "利用可能な残高がないため、新しい従量利用を停止しています。"
        : "";
  return `<div class="row"><span>今期の残り上限</span><span>${money(remaining, "JPY")}</span></div>${reason ? `<p class="notice">${reason}</p>` : ""}`;
}
function walletCard(view: View, session: AccountPageSession): string {
  const wallet = view.status.wallet;
  if (!wallet) return "";
  const expired =
    (view.status.active.management || view.status.active.runtime) &&
    wallet.fundedThrough !== null &&
    Number.isFinite(Date.parse(wallet.fundedThrough)) &&
    Date.parse(wallet.fundedThrough) <= Date.parse(view.usage.asOf);
  const fundingLink =
    session.audience === "web" && wallet.monthlyBaseMicros !== null
      ? session.fundingPath
      : undefined;
  return `<section class="card" aria-labelledby="wallet-title"><h2 id="wallet-title">組織の共通ウォレット</h2><p class="small muted">管理と稼働の基本料・利用分を同じ入金済み残高から支払います。基本料は有効な契約がある月に組織あたり一度だけ発生します。Runner を実行しなくても公式の管理契約には基本料がかかります。</p><div class="row"><span>残高</span><span>${money(wallet.balanceMicros, "JPY")}</span></div><div class="row"><span>確保中</span><span>${money(wallet.reservedMicros, "JPY")}</span></div><div class="row"><span>利用可能</span><span>${money(wallet.availableMicros, "JPY")}</span></div>${remainingBudget(view)}<div class="row"><span>月額基本料</span><span>${wallet.monthlyBaseMicros === null ? "未契約" : `${money(wallet.monthlyBaseMicros, "JPY")} / 月`}</span></div>${wallet.deficitMicros ? `<div class="row"><span>入金取消による不足額</span><span>${money(wallet.deficitMicros, "JPY")}</span></div>` : ""}<p class="small muted">利用可能額は残高から確保中の金額を引いた額です。停止中は 0 円です。今期の利用には月間上限も適用します。資金は換金・送金できず、有料サービスの支払いに使います。${wallet.fundedThrough ? `入金済み期間は ${esc(wallet.fundedThrough)} UTC までです。` : "有効な入金期間はありません。"}</p>${wallet.deficitMicros > 0 ? '<div class="notice error" role="alert">入金の取消により、精算済みの利用分に不足額があります。</div>' : ""}${wallet.suspended ? '<div class="notice error" role="alert">ウォレットは停止中です。残高の確認と運営側の照合が終わるまで、新しい有料処理を停止します。契約の終了はできます。</div>' : ""}${expired ? '<div class="notice error" role="alert">入金済み期間が終了しています。更新が確認できるまで新しい有料処理は停止しています。</div>' : ""}${fundingLink ? `<p><a href="${esc(fundingLink)}">支払い方法の登録または入金を確認</a></p>` : ""}</section>`;
}
function quoteForm(view: View, session: Extract<AccountPageSession, { audience: "web" }>): string {
  const consent = view.status.consent;
  const baseOnly =
    consent?.currency === "JPY" && consent.maximumMicros === consent.monthlyBaseMicros;
  const available = (["management", "runtime"] as const).filter(
    (name) => !view.status.active[name] && !(baseOnly && name === "runtime"),
  );
  if (view.status.wallet?.suspended) return "";
  if (view.status.active.management && view.status.active.runtime) return "";
  if (view.status.quoteUnavailable)
    return '<p class="notice">現在の料金表では新しい申込みを受け付けていません。残高や明細の確認、契約の終了は引き続き行えます。</p>';
  if (!available.length) return baseOnlyNotice;
  if (!session.paymentMethod || !view.paymentMethodAvailable)
    return `<section class="card"><h2>サービスの追加</h2><p>${view.status.consent ? "前の支払い方法を現在利用できません。支払い方法を確認してから、この画面を開き直してください。" : "登録済みの支払い方法が必要です。アカウント管理者に確認してください。"}</p></section>`;
  const choices = available
    .map(
      (name) =>
        `<label><input type="checkbox" name="service" value="${name}">${serviceNames[name]}</label>`,
    )
    .join("");
  const currency = consent?.currency ?? view.status.wallet?.currency ?? "USD";
  const restarting = consent && !view.status.active.management && !view.status.active.runtime;
  const limit = consent
    ? `value="${currency === "JPY" ? String(consent.maximumMicros / 1_000_000) : dollars(consent.maximumMicros).slice(1).replaceAll(",", "")}" readonly`
    : currency === "JPY"
      ? `placeholder="例: ${view.status.wallet?.monthlyBaseMicros ? view.status.wallet.monthlyBaseMicros / 1_000_000 : "1"} 以上" required`
      : 'placeholder="例: 10.00" required';
  const hint = consent
    ? currency === "JPY"
      ? `月額基本料 ${money("monthlyBaseMicros" in consent ? consent.monthlyBaseMicros : 0, "JPY")}、月間上限、支払い方法、請求期間を引き継ぎます。基本料は同じ組織で月に一度だけです。`
      : `最低月額 ${money(consent.minimumMicros, "USD")}、月間上限、支払い方法、請求期間を引き継ぎます。`
    : currency === "JPY"
      ? `月額基本料 ${money(view.status.wallet?.monthlyBaseMicros ?? 0, "JPY")}。有料契約が一つ以上あれば組織あたり月に一度だけ請求し、管理と稼働で二重にはなりません。上限には基本料を含めます。Runner などの従量利用や稼働契約の追加には、基本料より大きい上限が必要です。`
      : "追加利用に同意しない場合は、見積もりに表示される最低月額と同じ額を選べます。";
  const details = `<input type="hidden" name="requestId" value="${randomKey()}">${choices}
    <label for="maximum">${currency === "JPY" ? "月間の総額上限 (円)" : "月間の総額上限 (USD)"}</label>
    <input id="maximum" name="maximum" type="text" inputmode="${currency === "JPY" ? "numeric" : "decimal"}" autocomplete="off" ${limit}>
    <p class="small muted">${hint}</p>${baseOnly ? baseOnlyNotice : ""}
    <p class="small">支払い方法　<strong>${esc(session.paymentMethod.label)}</strong></p>
    <button type="submit">選択したサービスの見積もりへ</button>`;
  return `<section class="card" aria-labelledby="quote-title">
    <p class="eyebrow">${restarting ? "サービスの再開" : "サービスを追加"}</p>
    <h2 id="quote-title">選んだサービスだけを見積もる</h2>
    <p class="muted">${restarting ? "現在の単価を確認し、承認すると再開します。これまでの利用分には当時の単価が適用されます。" : `見積もりだけでは料金は発生しません。次の画面で単価、${currency === "JPY" ? "基本料" : "最低額"}、上限を確認します。`}</p>
    <form method="post">${formFields("quote", session.csrfToken, details)}</form></section>`;
}
// Presentation only. Preserve the original order for approval, and never
// combine different Forms, components, quantities, prices or precision.
function matchingRates(offers: readonly RuntimeRate[]) {
  const groups = new Map<string, { offer: RuntimeRate; members: RuntimeRate[] }>();
  for (const offer of offers) {
    const key = JSON.stringify([offer.form, offer.billingPrecision, offer.components]);
    const group = groups.get(key);
    if (group) group.members.push(offer);
    else groups.set(key, { offer, members: [offer] });
  }
  return groups.values();
}
function orderPrices(order: CheckoutOrder): string {
  const { terms } = order;
  const currency = terms.currency;
  const row = (label: string, value: string) =>
    `<div class="row"><span>${label}</span><span>${value}</span></div>`;
  if ("prices" in terms) {
    return (["management", "runtime"] as const)
      .map((service) => {
        const price = terms.prices[service];
        const selected = order.services.includes(service) ? "" : "（未選択）";
        return row(
          `${serviceNames[service]}${selected} / ${esc(price.unit)}`,
          money(price.unitMicros, currency),
        );
      })
      .join("");
  }
  const { management, runtime } = terms.rates;
  const parts: string[] = [];
  if (management) {
    parts.push(`<h3>Takosumi の管理費</h3>`);
    for (const key of ["runner", "state"] as const) {
      const { unit, unitMicros } = management[key];
      const label = key === "runner" ? "Runner の実行" : "管理データの保存";
      const quantity = unit === "minute" ? "1分" : `1 ${esc(unit)}`;
      parts.push(row(`${label} · ${quantity}あたり`, money(unitMicros, currency)));
    }
  }
  if (runtime) {
    parts.push("<h3>Takoserver の稼働費</h3>");
    if (!runtime.length)
      parts.push(
        '<p class="small muted">この注文には従量課金の対象となる稼働項目がありません。</p>',
      );
    let metered = false;
    for (const { offer, members } of matchingRates(runtime)) {
      const title =
        members.length === 1
          ? `<strong>${esc(offer.id)}</strong> · リビジョン ${esc(offer.revision)}`
          : `<strong>${members.length} 件に共通の単価</strong>`;
      parts.push(`<p>${title}<br><span class="small muted">Form ${esc(offer.form)}</span></p>`);
      for (const component of offer.components) {
        const id = esc(component.id);
        if (component.kind === "action") {
          const action = component.action === "create" ? "作成" : "更新";
          parts.push(row(`${action} 1回 · ${id}`, decimalPrice(component.price, currency)));
        } else {
          metered = true;
          parts.push(
            row(
              `${id} · ${esc(component.unitQuantity)}単位ごと<br><span class="small muted">計測項目 ${esc(component.meter)}</span>`,
              decimalPrice(component.unitPrice, currency),
            ),
          );
        }
      }
      if (members.length > 1) {
        const refs = members
          .map(({ id, revision }) => `<li>${esc(id)} (${esc(revision)})</li>`)
          .join("");
        parts.push(
          `<p class="small muted">適用先（リビジョン）</p><ul class="rate-refs">${refs}</ul>`,
        );
      }
    }
    if (metered)
      parts.push(
        `<p class="small muted">従量料金は計測区間ごとに${currency === "JPY" ? "円" : "米ドル"}の小数点以下6桁に切り上げます。</p>`,
      );
  }
  return parts.join("");
}
const baseOnlyNotice =
  '<p class="notice">月間上限が基本料と同額のため、従量利用や稼働契約の追加はできません。入金や再契約で上限は変わりません。</p>';

function orderNotice(
  { order, state }: CheckoutStatus,
  session: Extract<AccountPageSession, { audience: "web" }>,
  view: View,
): string | { depositMicros: number } | null {
  if (state === "approved") return "この注文は承認済みです。";
  if (view.status.quoteUnavailable) return "現在の料金表ではこの見積もりを承認できません。";
  if ("prices" in order.terms)
    return "この旧見積もりは承認できません。現在の単価で新しい見積もりを作成してください。";
  if (state !== "pending")
    return "この見積もりの期限が切れました。必要なら新しい見積もりを作成してください。";
  const { terms, consent } = order;
  const { wallet } = view.status;
  const currency = view.status.consent?.currency ?? wallet?.currency;
  if (
    (currency && terms.currency !== currency) ||
    (terms.currency === "JPY" && terms.monthlyBaseMicros !== wallet?.monthlyBaseMicros)
  )
    return "通貨または月額基本料が変わりました。現在の条件で見積もりを作り直してください。";
  if (session.paymentMethod?.id !== consent.paymentMethodId)
    return "支払い方法が変わりました。現在の方法で見積もりを作り直してください。";
  if (terms.currency !== "JPY") return null;
  if (!wallet || wallet.suspended || wallet.deficitMicros > 0)
    return "支払い状態を確認するまで新しい申込みを停止しています。契約の終了は引き続きできます。";
  if (wallet.fundedThrough && Date.parse(wallet.fundedThrough) > Date.parse(view.usage.asOf))
    return null;
  const gap = terms.monthlyBaseMicros - wallet.availableMicros;
  if (gap <= 0) return null;
  // Only deposits require whole yen. Keep all usage, holds and balances exact.
  return { depositMicros: Math.ceil(gap / 1_000_000) * 1_000_000 };
}

function orderCard(
  orderStatus: CheckoutStatus,
  session: Extract<AccountPageSession, { audience: "web" }>,
  view: View,
): string {
  const { order, state } = orderStatus;
  const labels = order.services.map((name) => serviceNames[name]).join("、");
  const terms = order.terms;
  const prices = orderPrices(order);
  const allowance = terms.runtimeAllowance;
  const runtimeCap =
    order.services.includes("runtime") && allowance
      ? `<div class="row"><span>実行サービスの利用枠 / ${esc(allowance.method)}</span><span>${decimalPrice(allowance.maximumAmount, allowance.asset)}</span></div><p class="small muted">${allowance.renewal === "monthly-usage-v1" ? "毎月、前の期間までに支払った稼働費の分だけ利用枠を補います。未使用の予約は含みません。基本料・管理費を含む月間上限と残高の範囲で利用できます。枠の補充で入金やカード決済は発生しません。" : allowance.asset === "JPY" ? "この利用枠は累計です。月が替わっても自動で補充されません。基本料・管理費を含む月間上限も適用します。" : "この枠は稼働費の累計上限です。月間上限も適用され、利用枠に別の料金は加算されません。"}</p>`
      : "";
  const notice = orderNotice(orderStatus, session, view);
  const message =
    notice === null
      ? ""
      : typeof notice === "string"
        ? `<p class="notice${state === "approved" ? "" : " error"}">${esc(notice)}</p>`
        : `<div class="notice"><strong>基本料の支払いに必要な入金額は ${money(notice.depositMicros, "JPY")} です</strong><p class="small">この契約はまだ有効化されていません。入金だけでは契約は始まりません。入金後にこの見積もりを確認し、承認してください。</p>${session.fundingPath ? `<a class="fund" href="${esc(session.fundingPath)}">入金額を選ぶ</a>` : ""}</div>`;
  const confirmation =
    notice === null
      ? `<form method="post">${formFields("approve", session.csrfToken, `<input type="hidden" name="orderId" value="${esc(order.id)}"><label><input type="checkbox" name="confirm" value="yes" required>対象サービス、価格、${terms.currency === "JPY" ? "基本料" : "最低月額"}、上限と更新条件を確認して申し込みます。</label><button type="submit">選んだサービスを有効にする</button>`)}</form>`
      : "";
  const meteredLimit =
    terms.currency === "JPY" && "monthlyBaseMicros" in terms
      ? `<div class="row"><span>従量料金の月間上限</span><span>${money(order.consent.maximumMicros - terms.monthlyBaseMicros, "JPY")}</span></div>${order.consent.maximumMicros === terms.monthlyBaseMicros ? baseOnlyNotice : ""}`
      : "";
  const orderTime =
    state === "approved" && order.approvedAt
      ? `承認日時 ${esc(order.approvedAt)}`
      : `見積もりの有効期限 ${esc(order.expiresAt)}`;
  const baseRow =
    terms.currency === "JPY" && "monthlyBaseMicros" in terms
      ? `<div class="row"><span>組織共通の月額基本料</span><span>${money(terms.monthlyBaseMicros, "JPY")} / 月</span></div>`
      : `<div class="row"><span>最低月額</span><span>${money(terms.minimumMicros, terms.currency)}</span></div>`;
  return `<section class="card" aria-labelledby="order-title"><p class="eyebrow">見積もりと承認</p><h2 id="order-title">${esc(labels)}</h2>${message}<p class="small muted">料金のバージョン ${esc(terms.priceVersion)} · ${orderTime} UTC</p><div class="row"><span>請求通貨・税</span><span>${terms.currency} / 税込み</span></div>${baseRow}<div class="row"><span>同意する月間総額上限</span><span>${money(order.consent.maximumMicros, terms.currency)}</span></div>${meteredLimit}${prices}${runtimeCap}<p class="small">支払い方法　${esc(session.paymentMethod?.id === order.consent.paymentMethodId ? session.paymentMethod.label : "登録時の支払い方法（現在の表示なし）")}</p><p class="small muted">${terms.currency === "JPY" ? "最初の契約時と、有料サービスを一つでも継続する毎月の更新時に、基本料を組織の残高から一度だけ引き落とします。実行がない月もかかります。残高不足で更新できない場合は新しい有料処理を停止し、入金後に更新を再試行します。カードからの自動入金はありません。" : "管理と稼働の最低月額は組織で共通です。"}上限を超える新しい利用は受け付けません。</p>${confirmation}</section>`;
}
function cancelCards(
  view: View,
  session: Extract<AccountPageSession, { audience: "web" }>,
): string {
  return (["management", "runtime"] as const)
    .filter((name) => view.status.active[name])
    .map((name) => {
      const other = name === "management" ? "runtime" : "management";
      const impact =
        name === "management"
          ? "Takosumi の管理機能を終了します。Takoserver 上のアプリとデータは残ります。"
          : "アプリの稼働契約を終了します。データの取り出しや削除は別の操作です。";
      const remaining = view.status.active[other]
        ? `終了後も ${serviceNames[other]} は利用中です。`
        : view.status.wallet
          ? "両方の有料サービスが終了すると、次の期間から月額基本料はかかりません。"
          : "両方の有料サービスが終了すると、その後の期間の最低額は発生しません。";
      return `<section class="card" aria-labelledby="cancel-${name}"><h3 id="cancel-${name}">${serviceNames[name]}を終了</h3><div class="warning"><p>${impact}</p><p><strong>${remaining}</strong></p><p class="small">接続解除やデータ削除は行いません。停止までの利用は後から確定する場合があります。</p></div><form method="post">${formFields("cancel", session.csrfToken, `<input type="hidden" name="service" value="${name}"><input type="hidden" name="requestId" value="${randomKey()}"><label><input type="checkbox" name="confirm" value="yes" required>このサービスだけを終了することを確認しました。</label><button class="danger" type="submit">${serviceNames[name]}を終了する</button>`)}</form></section>`;
    })
    .join("");
}
function render(
  view: View,
  session: AccountPageSession,
  notice?: string,
  problem?: string,
): Response {
  const banner = problem
    ? `<div class="notice error" role="alert">${esc(problem)}</div>`
    : notice
      ? `<div class="notice" role="status">${esc(notice)}</div>`
      : "";
  const web = session.audience === "web" && view.canManage;
  // A returning payer should see the order or the next choice before
  // the billing history. Orders still require review of every rate.
  const order =
    web && view.order
      ? orderCard(
          view.order,
          view.paymentMethodAvailable ? session : { ...session, paymentMethod: null },
          view,
        )
      : "";
  const signup =
    !order &&
    !view.status.active.management &&
    !view.status.active.runtime &&
    !view.usage.blocked &&
    !view.status.wallet?.suspended;
  const purchase = web
    ? `<div class="grid">${quoteForm(view, session)}${cancelCards(view, session)}</div>`
    : "";
  const heading = `<p class="eyebrow">組織の請求と利用</p><h1>${esc(session.organizationLabel)}</h1>`;
  const blocked = view.usage.blocked
    ? '<div class="notice error" role="alert">支払いの確認が必要です。新しい有料処理は停止しています。</div>'
    : "";
  return html(
    "アカウント",
    `${heading}${banner}${blocked}${order}${signup ? purchase : ""}${walletCard(view, session)}${usageCard(view)}${signup ? "" : purchase}${walletHistoryCard(view.usage)}`,
  );
}

/** Server-rendered, JavaScript-free account page backed only by public account API calls. */
export function createAccountPage(
  options: AccountPageOptions,
): (request: Request) => Promise<Response> {
  const page = new URL(options.pageUrl),
    apiBase = new URL(options.apiBaseUrl);
  if (
    (page.protocol !== "https:" &&
      !(
        page.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(page.hostname)
      )) ||
    page.username ||
    page.password ||
    page.search ||
    page.hash
  )
    throw new TypeError("Invalid account page URL");
  if (
    (apiBase.protocol !== "https:" &&
      !(
        apiBase.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(apiBase.hostname)
      )) ||
    apiBase.username ||
    apiBase.password ||
    apiBase.search ||
    apiBase.hash
  )
    throw new TypeError("Invalid account API URL");
  async function call(
    browser: Request,
    path: string,
    method = "GET",
    value?: unknown,
    key?: string,
    token?: string,
  ): Promise<Response> {
    const headers = new Headers({
      Origin: page.origin,
      ...(value === undefined
        ? {}
        : { "Content-Type": "application/json", "X-CSRF-Token": token ?? "" }),
      ...(key ? { "Idempotency-Key": key } : {}),
    });
    return options.apiFetch(
      new Request(apiUrl(apiBase, path), {
        method,
        headers,
        ...(value === undefined ? {} : { body: JSON.stringify(value) }),
      }),
      browser,
    );
  }
  async function load(
    browser: Request,
    session: AccountPageSession,
    orderId: string | null,
  ): Promise<View> {
    const [statusResponse, usageResponse, contextResponse] = await Promise.all([
      call(browser, "/status"),
      call(browser, "/usage"),
      session.audience === "web" ? call(browser, "/checkout-context") : Promise.resolve(null),
    ]);
    if (
      !statusResponse.ok ||
      !usageResponse.ok ||
      (contextResponse && !contextResponse.ok && contextResponse.status !== 403)
    )
      throw new TypeError("Account API unavailable");
    const [status, usage] = await Promise.all([json(statusResponse), json(usageResponse)]);
    if (!validStatus(status) || !validUsage(usage)) throw new TypeError("Invalid account data");
    const currency = status.consent?.currency ?? status.wallet?.currency ?? usage.currency;
    if (
      (status.wallet && usage.currency !== "JPY") ||
      (status.consent?.currency === "JPY" &&
        (usage.currency !== "JPY" || usage.baseChargeMicros === undefined)) ||
      (currency === "JPY" &&
        usage.baseChargeMicros !== undefined &&
        (!Number.isSafeInteger(usage.baseChargeMicros + usage.usageMicros + usage.reservedMicros) ||
          usage.projectedMicros !==
            usage.baseChargeMicros + usage.usageMicros + usage.reservedMicros)) ||
      (currency === "USD" && usage.currency === "JPY")
    )
      throw new TypeError("Inconsistent account currency or projection");
    const context = contextResponse?.ok ? await json(contextResponse) : null;
    if (contextResponse?.ok && !validContext(context))
      throw new TypeError("Invalid checkout context");
    const purchase = validContext(context) ? context : null;
    const selected = orderId ?? purchase?.pendingOrderId;
    let order: CheckoutStatus | null = null;
    if (session.audience === "web" && purchase && selected) {
      const response = await call(browser, `/orders/${selected}`);
      if (response.status === 404) throw new RangeError("Order not found");
      if (!response.ok) throw new TypeError("Order unavailable");
      const decoded = await json(response);
      if (!validOrder(decoded) || decoded.order.id !== selected)
        throw new TypeError("Invalid order data");
      order = decoded;
    }
    return {
      status,
      usage,
      order,
      canManage: purchase !== null,
      paymentMethodAvailable:
        session.audience === "web" &&
        !!session.paymentMethod &&
        !!purchase &&
        !purchase.paymentMethodUnavailable &&
        (status.consent
          ? purchase.paymentMethodId === session.paymentMethod.id
          : purchase.paymentMethodId === null),
    };
  }
  return async (request) => {
    const url = new URL(request.url);
    if (
      url.origin !== page.origin ||
      url.pathname !== page.pathname ||
      (request.headers.has("Host") && request.headers.get("Host") !== page.host)
    )
      return error("ページを開けません。", 404);
    if (request.method !== "GET" && request.method !== "POST")
      return error("この操作は使用できません。", 405);
    let session: AccountPageSession | null;
    try {
      session = await options.authenticate(request);
    } catch {
      return error("認証を確認できません。", 503);
    }
    if (!session) {
      if (!options.onUnauthenticated) return error("ログインが必要です。", 401);
      try {
        const response = await options.onUnauthenticated(request);
        const h = new Headers(response.headers);
        h.set("Cache-Control", "no-store, private");
        h.set("Referrer-Policy", "no-referrer");
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: h,
        });
      } catch {
        return error("ログインを開始できません。", 503);
      }
    }
    if (session.audience !== "web" && session.audience !== "mobile-read")
      return error("この画面はブラウザー専用です。", 403);
    if (!validSession(session)) return error("認証を確認できません。", 503);
    if (request.method === "GET") {
      if (
        [...url.searchParams.keys()].some((key) => key !== "order") ||
        url.searchParams.getAll("order").length > 1
      )
        return error("表示内容を確認できません。", 400);
      const order = url.searchParams.get("order");
      if (order !== null && !safeId(order)) return error("注文を確認できません。", 400);
      try {
        return render(await load(request, session, order), session);
      } catch (reason) {
        return reason instanceof RangeError
          ? error("この注文は見つかりません。", 404)
          : error("現在の利用状況を確認できません。", 503);
      }
    }
    if (session.audience !== "web") return error("この画面から購入や変更はできません。", 403);
    if (
      request.headers.get("Origin") !== page.origin ||
      (request.headers.get("Sec-Fetch-Site") &&
        request.headers.get("Sec-Fetch-Site") !== "same-origin") ||
      url.search
    )
      return error("確認画面を開き直してください。", 403);
    const fields = await form(request);
    if (!fields) return error("フォームを読み取れません。", 400);
    const action = one(fields, "action"),
      csrf = one(fields, "csrf"),
      confirm = one(fields, "confirm");
    if (csrf !== session.csrfToken || !action) return error("確認画面を開き直してください。", 403);
    let body: unknown,
      path = "",
      key: string | undefined,
      approvedOrderId: string | null = null;
    if (action === "quote") {
      if (
        [...fields.keys()].some(
          (field) => !["action", "csrf", "requestId", "service", "maximum"].includes(field),
        ) ||
        confirm !== null
      )
        return error("フォームを確認してください。", 400);
      const selected = fields.getAll("service");
      const maximum = one(fields, "maximum"),
        requestId = one(fields, "requestId");
      if (
        !session.paymentMethod ||
        !requestId ||
        !keyPattern.test(requestId) ||
        !selected.length ||
        selected.length > 2 ||
        new Set(selected).size !== selected.length ||
        selected.some((name) => name !== "management" && name !== "runtime") ||
        maximum === null
      )
        return error("サービスと月間上限を確認してください。", 400);
      let amount: number | null = null;
      try {
        const [statusResponse, response] = await Promise.all([
          call(request, "/status"),
          call(request, "/checkout-context"),
        ]);
        const current = statusResponse.ok ? await json(statusResponse) : null;
        if (!validStatus(current)) throw new TypeError("Invalid current status");
        const currency = current.consent?.currency ?? current.wallet?.currency ?? "USD";
        if (current.quoteUnavailable)
          return error("現在の料金表では新しい申込みを受け付けていません。", 409);
        amount = amountMicros(maximum, currency);
        if (
          amount === null ||
          (currency === "JPY" &&
            (!current.wallet ||
              current.wallet.monthlyBaseMicros === null ||
              amount < current.wallet.monthlyBaseMicros ||
              amount % 1_000_000 !== 0))
        )
          return error("月間上限は基本料以上の整数円で入力してください。", 400);
        if (
          currency === "JPY" &&
          selected.includes("runtime") &&
          amount === current.wallet?.monthlyBaseMicros
        )
          return error("Takoserver の稼働を選ぶ場合は、基本料を超える月間上限が必要です。", 400);
        if (response.status === 403) return error("この操作の権限を確認できません。", 403);
        const context = response.ok ? await json(response) : null;
        if (!validContext(context)) throw new TypeError("Invalid checkout context");
        if (
          context.paymentMethodUnavailable ||
          (context.paymentMethodId !== null && context.paymentMethodId !== session.paymentMethod.id)
        )
          return error("前の支払い方法を確認してから、見積もりを作り直してください。", 409);
      } catch {
        return error("支払い方法を確認できません。時間をおいてもう一度お試しください。", 503);
      }
      if (amount === null) return error("月間上限を確認してください。", 400);
      body = {
        services: selected,
        maximumMicros: amount,
        paymentMethodId: session.paymentMethod.id,
      };
      path = "/quotes";
      key = requestId;
    } else if (action === "approve") {
      if (
        [...fields.keys()].some(
          (field) => !["action", "csrf", "orderId", "confirm"].includes(field),
        ) ||
        confirm !== "yes"
      )
        return error("見積もり内容の確認が必要です。", 400);
      const id = one(fields, "orderId");
      if (!safeId(id)) return error("注文を確認できません。", 400);
      let status: CheckoutStatus;
      try {
        const response = await call(request, `/orders/${id}`);
        const data = await json(response);
        if (!response.ok || !validOrder(data) || data.order.id !== id)
          throw new TypeError("Invalid order");
        status = data;
      } catch {
        return error("注文を確認できません。", 409);
      }
      if (status.state === "approved") {
        const target = new URL(page.toString());
        target.searchParams.set("order", id);
        return redirect(target);
      }
      if (
        status.state !== "pending" ||
        session.paymentMethod?.id !== status.order.consent.paymentMethodId
      )
        return error("見積もりを作り直してください。", 409);
      const order: CheckoutOrder = status.order;
      body = {
        orderId: order.id,
        accepted: true,
        services: order.services,
        terms: order.terms,
        consent: order.consent,
      };
      path = `/orders/${id}/approve`;
      approvedOrderId = id;
    } else if (action === "cancel") {
      if (
        [...fields.keys()].some(
          (field) => !["action", "csrf", "service", "requestId", "confirm"].includes(field),
        ) ||
        confirm !== "yes"
      )
        return error("終了するサービスの確認が必要です。", 400);
      const selected = one(fields, "service"),
        requestId = one(fields, "requestId");
      if (
        (selected !== "management" && selected !== "runtime") ||
        !requestId ||
        !keyPattern.test(requestId)
      )
        return error("終了するサービスを確認してください。", 400);
      body = { service: selected };
      path = "/cancellations";
      key = requestId;
    } else return error("この操作は使用できません。", 400);
    try {
      const response = await call(request, path, "POST", body, key, session.csrfToken);
      if (!response.ok) {
        const message =
          response.status === 409
            ? "状態が変わりました。利用状況と見積もりを確認してください。"
            : response.status === 403
              ? "この操作の権限を確認できません。"
              : "操作を完了できませんでした。";
        return render(await load(request, session, null), session, undefined, message);
      }
      const data = await json(response);
      const target = new URL(page.toString());
      if (action === "quote") {
        if (!object(data) || !safeId(data.id)) throw new TypeError("Invalid quote");
        target.searchParams.set("order", data.id);
      } else if (action === "approve" && approvedOrderId)
        target.searchParams.set("order", approvedOrderId);
      return redirect(target);
    } catch {
      return error("操作結果を確認できません。再送する前に現在の状態を確認してください。", 503);
    }
  };
}
