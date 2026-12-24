import { Problem } from "../core/problem.ts";
import type { Identity } from "./index.ts";

export type VerifiedBrowserSession = {
  // All three values come from an operator-controlled, server-side IdP session.
  // sessionBinding is unique to that login session and rotates on reauthentication.
  // The callback reads cookies/headers only: the handler owns the POST body.
  // proof is passed only to Identity's trusted verifier, never to the browser.
  proof: unknown;
  sessionBinding: string;
  organizations: { id: string; label: string }[];
};
export type LoginVerificationOptions = {
  baseUrl: string;
  csrfKey: CryptoKey;
  authenticate: (request: Request) => Promise<VerifiedBrowserSession | null>;
  allowCodeAttempt: (
    request: Request,
    attemptId: string,
    sessionBinding: string,
  ) => Promise<{ allowed: boolean; retryAfterSeconds?: number }>;
  onUnauthenticated?: (request: Request) => Promise<Response> | Response;
  maxFormBytes?: number;
  now?: () => Date;
};

const encoder = new TextEncoder();
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c,
  );
}
function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
function unhex(text: string): Uint8Array | null {
  if (!/^[0-9a-f]+$/.test(text) || text.length % 2) return null;
  return Uint8Array.from(text.match(/../g) ?? [], (part) => Number.parseInt(part, 16));
}
function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const result = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(result).set(bytes);
  return result;
}
function csrfMessage(id: string, binding: string, nonce: string): Uint8Array {
  return encoder.encode(JSON.stringify(["takoserver-login-csrf-v1", id, binding, nonce]));
}
async function issueCsrf(key: CryptoKey, id: string, binding: string): Promise<string> {
  const nonce = hex(crypto.getRandomValues(new Uint8Array(16)));
  const mac = hex(
    new Uint8Array(
      await crypto.subtle.sign("HMAC", key, arrayBuffer(csrfMessage(id, binding, nonce))),
    ),
  );
  return `${nonce}.${mac}`;
}
async function verifyCsrf(
  key: CryptoKey,
  id: string,
  binding: string,
  token: string,
): Promise<boolean> {
  const match = /^([0-9a-f]{32})\.([0-9a-f]{64})$/.exec(token);
  if (!match) return false;
  const mac = unhex(match[2] ?? "");
  return (
    mac !== null &&
    crypto.subtle.verify(
      "HMAC",
      key,
      arrayBuffer(mac),
      arrayBuffer(csrfMessage(id, binding, match[1] ?? "")),
    )
  );
}
function cookieValue(header: string | null, name: string): string | null {
  const values = (header ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${name}=`));
  return values.length === 1 ? (values[0]?.slice(name.length + 1) ?? null) : null;
}
function headers(): Headers {
  return new Headers({
    "Cache-Control": "no-store, private",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    "Content-Type": "text/html; charset=utf-8",
  });
}
function page(title: string, body: string, status = 200, extra?: HeadersInit): Response {
  const h = headers();
  if (extra) for (const [key, value] of new Headers(extra)) h.set(key, value);
  return new Response(
    `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>:root{color-scheme:light dark;--bg:#ffffff;--surface:#f8f9fa;--surface-2:#f1f3f5;--ink:#111214;--sub:#4b5058;--line:#e2e5e9;--line-strong:#cdd2d9;--accent:#f38020;--accent-hover:#d96b12;--warn-bg:#fff8eb;--warn-line:#f0c36d}@media(prefers-color-scheme:dark){:root{--bg:#0c0d0f;--surface:#14161a;--surface-2:#1c1f25;--ink:#f3f4f6;--sub:#a0a7b4;--line:#252932;--line-strong:#343a46;--accent:#f38020;--accent-hover:#ff8c2b;--warn-bg:#271f0e;--warn-line:#6e5018}}*,*::before,*::after{box-sizing:border-box}html,body{overflow-x:clip}body{font:15px/1.6 "Inter",-apple-system,BlinkMacSystemFont,"Hiragino Kaku Gothic ProN","Yu Gothic UI","Segoe UI",sans-serif;color:var(--ink);background:var(--surface);margin:0;padding:0;-webkit-font-smoothing:antialiased}header{display:flex;align-items:center;gap:.55rem;background:var(--bg);border-bottom:1px solid var(--line);padding:.85rem 1.25rem;font-size:.92rem;font-weight:600}header::before{content:"";width:10px;height:10px;border-radius:2px;background:var(--accent);flex-shrink:0}main{max-width:32rem;margin:clamp(2rem,8vh,4.5rem) auto;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:clamp(1.25rem,4vw,2rem)}h1{font-size:1.3rem;font-weight:600;letter-spacing:-.02em;line-height:1.3;margin:0 0 .75rem;font-style:normal}label{display:block;font-weight:550;font-size:.9rem;margin-top:1.15rem}input,select,button{font:inherit;width:100%;min-height:2.6rem;border-radius:6px}input,select{border:1px solid var(--line-strong);background:var(--bg);color:var(--ink);padding:.5rem .65rem;margin-top:.35rem}button{border:1px solid transparent;padding:.5rem 1rem;cursor:pointer;font-size:.9rem;font-weight:600;margin-top:.75rem;white-space:nowrap}button:focus-visible,input:focus-visible,select:focus-visible{outline:2px solid var(--accent);outline-offset:2px}.approve{background:var(--accent);color:#111214}.approve:hover{background:var(--accent-hover)}.deny{background:var(--bg);color:var(--ink);border-color:var(--line-strong)}.deny:hover{background:var(--surface-2)}.hint{color:var(--sub);font-size:.9rem}.alert{background:var(--warn-bg);border:1px solid var(--warn-line);border-left:3px solid var(--accent);border-radius:6px;padding:.75rem .9rem;font-size:.9rem}@media(max-width:35rem){main{margin:1rem;border-radius:8px}}</style></head><body><header>Takoserver</header><main>${body}</main></body></html>`,
    { status, headers: h },
  );
}
function protectedResponse(response: Response): Response {
  const h = new Headers(response.headers);
  h.set("Cache-Control", "no-store, private");
  h.set("Referrer-Policy", "no-referrer");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: h,
  });
}
async function readForm(request: Request, maxBytes: number): Promise<URLSearchParams | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  try {
    for (const part of text.split("&"))
      for (const field of part.split("=")) decodeURIComponent(field.replace(/\+/g, " "));
  } catch {
    return null;
  }
  return new URLSearchParams(text);
}
function single(form: URLSearchParams, key: string): string | null {
  const values = form.getAll(key);
  return values.length === 1 ? (values[0] ?? null) : null;
}
function renderForm(
  id: string,
  clientName: string | null,
  choices: VerifiedBrowserSession["organizations"],
  csrf: string,
  error?: string,
): string {
  const options = choices
    .map(
      ({ id: organization, label }) =>
        `<option value="${escapeHtml(organization)}">${escapeHtml(label)}</option>`,
    )
    .join("");
  return `<h1>接続を確認</h1><p>別の端末で始めた接続を、このアカウントで許可するか選んでください。</p>${error ? `<p class="alert" role="alert">${escapeHtml(error)}</p>` : ""}<p><strong>接続するアプリ:</strong> ${escapeHtml(clientName ?? "名前の指定なし")}</p><p class="hint">確認コードが接続元の画面と一致することを確かめて入力してください。心当たりがなければ拒否してください。</p><form action="${escapeHtml(id)}" method="post" accept-charset="UTF-8"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><label for="userCode">確認コード</label><input id="userCode" name="userCode" type="text" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="64" required><label for="organization">接続先の組織</label><select id="organization" name="organization"><option value="">組織を選択</option>${options}</select><button class="approve" type="submit" name="action" value="approve">この組織への接続を許可</button><button class="deny" type="submit" name="action" value="deny">接続を拒否</button></form>`;
}

/** Opt-in browser endpoint for the URL returned by Identity.startLogin(). */
export function createLoginVerificationHandler(
  identity: Identity,
  options: LoginVerificationOptions,
): (request: Request) => Promise<Response> {
  const base = new URL(options.baseUrl);
  const prefix = `${base.pathname.replace(/\/$/, "")}/login/verify/`;
  const maxBytes = options.maxFormBytes ?? 4096;
  if (
    (base.protocol !== "https:" &&
      !(
        base.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname)
      )) ||
    base.username !== "" ||
    base.password !== "" ||
    base.search !== "" ||
    base.hash !== "" ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 256 ||
    maxBytes > 65_536
  )
    throw new TypeError("Invalid verification configuration");
  return async (request) => {
    const url = new URL(request.url);
    if (url.origin !== base.origin || !url.pathname.startsWith(prefix) || url.search || url.hash)
      return page("見つかりません", "<h1>接続が見つかりません</h1>", 404);
    const id = url.pathname.slice(prefix.length);
    if (!idPattern.test(id)) return page("見つかりません", "<h1>接続が見つかりません</h1>", 404);
    if (request.headers.has("host") && request.headers.get("host") !== base.host)
      return page("不正な要求", "<h1>要求を確認できません</h1>", 400);
    if (request.method !== "GET" && request.method !== "POST")
      return page("使用できません", "<h1>この方法は使用できません</h1>", 405, {
        Allow: "GET, POST",
      });
    if (
      request.method === "POST" &&
      (request.headers.get("origin") !== base.origin ||
        (request.headers.get("sec-fetch-site") &&
          request.headers.get("sec-fetch-site") !== "same-origin"))
    )
      return page("許可されません", "<h1>要求を確認できません</h1>", 403);
    let session: VerifiedBrowserSession | null;
    try {
      session = await options.authenticate(request);
    } catch {
      return page("一時的な問題", "<h1>認証を確認できません</h1>", 503);
    }
    if (!session) {
      if (!options.onUnauthenticated)
        return page("ログインが必要", "<h1>先にログインしてください</h1>", 401);
      try {
        return protectedResponse(await options.onUnauthenticated(request));
      } catch {
        return page("一時的な問題", "<h1>認証を開始できません</h1>", 503);
      }
    }
    if (
      typeof session.sessionBinding !== "string" ||
      session.sessionBinding.length < 1 ||
      session.sessionBinding.length > 512 ||
      !Array.isArray(session.organizations) ||
      session.organizations.length > 256 ||
      session.organizations.some(
        (choice) =>
          !choice ||
          !idPattern.test(choice.id) ||
          typeof choice.label !== "string" ||
          !choice.label.isWellFormed() ||
          [...choice.label].length > 128,
      )
    )
      return page("認証エラー", "<h1>認証を確認できません</h1>", 503);
    const now = options.now?.() ?? new Date();
    let attempt: Awaited<ReturnType<Identity["describeLogin"]>>;
    try {
      attempt = await identity.describeLogin(id, now);
    } catch {
      return page("一時的な問題", "<h1>接続を確認できません</h1>", 503);
    }
    if (!attempt)
      return page("見つかりません", "<h1>接続が見つからないか、期限が切れています</h1>", 404);
    const cookieName = `${base.protocol === "https:" ? "__Host-" : ""}tsn-confirm-${id}`;
    const cookieFlags = `Path=/; Max-Age=900; HttpOnly; SameSite=Strict${base.protocol === "https:" ? "; Secure" : ""}`;
    const fresh = async (error?: string, status = 200) => {
      const csrf = await issueCsrf(options.csrfKey, id, session.sessionBinding);
      return page(
        "接続を確認",
        renderForm(id, attempt.clientName, session.organizations, csrf, error),
        status,
        { "Set-Cookie": `${cookieName}=${csrf}; ${cookieFlags}` },
      );
    };
    if (request.method === "GET") return fresh();
    if (
      !/^application\/x-www-form-urlencoded(?:\s*;\s*charset=utf-8)?$/i.test(
        request.headers.get("content-type") ?? "",
      )
    )
      return page("不正な要求", "<h1>フォームを確認できません</h1>", 415);
    const form = await readForm(request, maxBytes);
    if (!form) return page("不正な要求", "<h1>フォームが大きすぎるか、読み取れません</h1>", 413);
    if (
      [...form.keys()].some((key) => !["csrf", "userCode", "organization", "action"].includes(key))
    )
      return fresh("フォームを確認してください。", 400);
    const csrf = single(form, "csrf"),
      code = single(form, "userCode"),
      organization = single(form, "organization"),
      action = single(form, "action");
    const cookie = cookieValue(request.headers.get("cookie"), cookieName);
    if (
      !csrf ||
      !cookie ||
      csrf !== cookie ||
      !(await verifyCsrf(options.csrfKey, id, session.sessionBinding, csrf))
    )
      return page("許可されません", "<h1>確認画面を開き直してください</h1>", 403);
    if (
      !code ||
      code.length > 64 ||
      (action !== "approve" && action !== "deny") ||
      organization === null
    )
      return fresh("コードと操作を確認してください。", 400);
    if (
      action === "approve" &&
      (!organization || !session.organizations.some((choice) => choice.id === organization))
    )
      return fresh("接続先の組織を選択してください。", 400);
    let allowed: { allowed: boolean; retryAfterSeconds?: number };
    try {
      allowed = await options.allowCodeAttempt(request, id, session.sessionBinding);
    } catch {
      return page("一時的な問題", "<h1>確認を続けられません</h1>", 503);
    }
    if (typeof allowed?.allowed !== "boolean")
      return page("一時的な問題", "<h1>確認を続けられません</h1>", 503);
    if (!allowed.allowed)
      return page("しばらくお待ちください", "<h1>試行回数が多すぎます</h1>", 429, {
        "Retry-After": String(
          Number.isSafeInteger(allowed.retryAfterSeconds) && (allowed.retryAfterSeconds ?? 0) > 0
            ? allowed.retryAfterSeconds
            : 30,
        ),
      });
    try {
      if (action === "approve")
        await identity.approveLogin(
          { id, userCode: code, proof: session.proof, organization },
          now,
        );
      else await identity.denyLogin({ id, userCode: code, proof: session.proof }, now);
    } catch (error) {
      if (error instanceof Problem) {
        if (error.status === 429)
          return fresh("コードを確認してください。繰り返し間違えると接続が無効になります。", 429);
        if (error.status === 403) return fresh("選択した組織への所属を確認できません。", 403);
        if (error.status === 404)
          return page("見つかりません", "<h1>接続が見つからないか、期限が切れています</h1>", 404);
      }
      return page("一時的な問題", "<h1>確認を続けられません</h1>", 503);
    }
    return page(
      action === "approve" ? "接続を許可しました" : "接続を拒否しました",
      action === "approve"
        ? "<h1>接続を許可しました</h1><p>接続元の画面に戻ってください。この画面に認証情報は表示しません。</p>"
        : "<h1>接続を拒否しました</h1><p>心当たりがなければ、そのまま閉じてください。</p>",
      200,
      {
        "Set-Cookie": `${cookieName}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict${base.protocol === "https:" ? "; Secure" : ""}`,
      },
    );
  };
}
