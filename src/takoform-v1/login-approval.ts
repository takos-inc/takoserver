import {
  type Accounts,
  type Actor,
  AuthError,
  type Organization,
  PersonalOrganizationError,
} from "../auth.ts";
import { takoMarkSvg } from "../console-styles.ts";
import { type Clock, type Sql, SqlError } from "../ports.ts";
import { HTTP_SESSION_COOKIE, sessionCookieName } from "../request-authorization.ts";
import { readBoundedRequestBody } from "../request-body.ts";
import { parseStrictJson } from "../strict-json.ts";
import type { TakoformV1CoreEngine } from "./core-engine.ts";
import type { TakoformV1Store } from "./store.ts";
import type { PrincipalInfo } from "./types.ts";
import { hmacSha256Hex, timingSafeEqualStr } from "./validation.ts";

type BrowserAccounts = Pick<Accounts, "authenticate" | "requireOwner"> &
  Partial<Pick<Accounts, "organizations" | "principal" | "createPersonalOrganization">>;

export interface TakoformV1LoginApprovalOptions {
  readonly baseUrl: string;
  readonly cursorKey: Uint8Array;
  readonly sql: Sql;
  readonly store: TakoformV1Store;
  readonly core: TakoformV1CoreEngine;
  readonly clock?: Clock;
  /** Operator browser authority. It must return a verified human actor and recoverable Principal. */
  readonly authenticateBrowser?: (request: Request) => Promise<PrincipalInfo | null>;
  readonly accounts?: BrowserAccounts;
  /** Optional relative same-origin sign-in path for unauthenticated GET redirect (303). */
  readonly signInPath?: string;
}

const headers = {
  "Cache-Control": "no-store",
  "Content-Type": "text/html; charset=utf-8",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  // Keeps the exact same-origin Origin on browser form POSTs while stripping Referer cross-origin.
  "Referrer-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
} as const;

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

type ApprovalLang = "en" | "ja";

function resolveApprovalLang(request: Request, url: URL): ApprovalLang {
  const queryLang = url.searchParams.get("lang")?.trim().toLowerCase();
  if (queryLang === "ja") return "ja";
  if (queryLang === "en") return "en";
  const acceptLanguage = request.headers.get("accept-language");
  if (!acceptLanguage) return "en";
  let bestLang: ApprovalLang = "en";
  let bestQ = -1;
  for (const part of acceptLanguage.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [rawTag, ...params] = trimmed.split(";");
    const tag = rawTag?.trim().toLowerCase() ?? "";
    let q = 1;
    for (const param of params) {
      const m = /^q=([0-9]+(?:\.[0-9]+)?)$/iu.exec(param.trim());
      if (m?.[1]) q = Number(m[1]);
    }
    if (!Number.isFinite(q) || q <= 0) continue;
    if (tag === "ja" || tag.startsWith("ja-")) {
      if (q > bestQ) {
        bestQ = q;
        bestLang = "ja";
      }
    } else if (tag === "en" || tag.startsWith("en-")) {
      if (q > bestQ) {
        bestQ = q;
        bestLang = "en";
      }
    }
  }
  return bestLang;
}

function page(title: string, body: string, status = 200, lang: ApprovalLang = "en"): Response {
  return new Response(
    `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><link rel="icon" href="data:,"><link rel="stylesheet" href="/account/styles.css"><title>${escapeHtml(title)} | Takoserver</title></head><body><div class="shell"><header class="top"><div class="top-left"><a class="brand-icon" href="/" aria-hidden="true" tabindex="-1">${takoMarkSvg(26)}</a><nav aria-label="Takoserver"><a href="/">Takoserver</a><a href="/account">Account</a><a href="/terms">Terms</a><a href="/privacy">Privacy</a></nav></div></header><main class="auth-main"><section class="auth-card"><div class="auth-card-head">${takoMarkSvg(28)}<h1>${escapeHtml(title)}</h1></div>${body}</section></main></div></body></html>`,
    { status, headers },
  );
}

const SHARED_SESSION_COOKIE = "__Host-takoserver_shared_session";

function hasCookie(request: Request, name: string): boolean {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    const key = eq >= 0 ? trimmed.slice(0, eq) : trimmed;
    if (key === name) return true;
  }
  return false;
}

function cookieSession(request: Request, sessionCookie: string, secure: boolean): string | null {
  const hasLocal =
    hasCookie(request, sessionCookie) || (secure && hasCookie(request, HTTP_SESSION_COOKIE));
  if (hasLocal && hasCookie(request, SHARED_SESSION_COOKIE)) {
    return null;
  }
  let found: string | null = null;
  let count = 0;
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq);
    if (name !== sessionCookie) continue;
    count += 1;
    if (count > 1) return null;
    const value = trimmed.slice(eq + 1);
    found = value.length > 0 ? value : null;
  }
  return found;
}

function field(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  return values.length === 1 ? (values[0] ?? null) : null;
}

const formMedia = /^application\/x-www-form-urlencoded(?:\s*;\s*charset=utf-8)?$/iu;
const jsonMedia = /^application\/json(?:\s*;\s*charset=utf-8)?$/iu;
const fields = new Set(["userCode", "organizationId", "csrf", "decision"]);
const maxBodyBytes = 4096;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** A same-origin browser screen for explicit device-code confirmation. */
export function createTakoformV1LoginApproval(options: TakoformV1LoginApprovalOptions) {
  const approvalUrl = new URL(`${options.baseUrl}/login/approve`);
  const secureCookies = approvalUrl.protocol === "https:";
  const sessionCookie = sessionCookieName(secureCookies);
  const signInPath = options.signInPath;
  if (
    signInPath !== undefined &&
    (!signInPath.startsWith("/") ||
      signInPath.startsWith("//") ||
      signInPath.includes("\\") ||
      signInPath.includes("?") ||
      signInPath.includes("#") ||
      hasControlChar(signInPath))
  ) {
    throw new TypeError("Invalid login approval signInPath");
  }
  const now = () => options.clock?.().getTime() ?? Date.now();
  const accountAuth = async (request: Request): Promise<Actor | null> => {
    const cookie = cookieSession(request, sessionCookie, secureCookies);
    const authorization =
      request.headers.get("authorization") ?? (cookie ? `Bearer ${cookie}` : null);
    if (!authorization || !options.accounts) return null;
    const actor = await options.accounts.authenticate(authorization);
    return actor?.kind === "session" ? actor : null;
  };
  const sessionBindingFor = (
    request: Request,
    actor: Actor | null,
    browser: PrincipalInfo | null,
  ) => {
    if (browser) {
      if (!browser.sessionId || !browser.actor || !browser.principal) return null;
      return hmacSha256Hex(
        options.cursorKey,
        JSON.stringify([
          "takoform-v1:login-approval:browser-session:v1",
          browser.actor,
          browser.sessionId,
        ]),
      );
    }
    if (!actor) return null;
    const cookie = cookieSession(request, sessionCookie, secureCookies);
    const authorization =
      request.headers.get("authorization") ?? (cookie ? `Bearer ${cookie}` : null);
    if (!authorization) return null;
    return hmacSha256Hex(
      options.cursorKey,
      JSON.stringify([
        "takoform-v1:login-approval:account-session:v1",
        actor.principalId,
        authorization,
      ]),
    );
  };
  const csrfFor = (
    sessionBinding: string,
    principal: PrincipalInfo,
    userCode: string,
    loginId: string,
    expiresAtMs: number,
  ) =>
    hmacSha256Hex(
      options.cursorKey,
      JSON.stringify([
        "takoform-v1:login-approval:v2",
        sessionBinding,
        principal.principal,
        userCode,
        loginId,
        expiresAtMs,
      ]),
    );
  const admitCode = async (actorAndSession: string) => {
    const time = now();
    const windowStart = Math.floor(time / 60_000) * 60_000;
    const result = await options.sql.run(
      `INSERT INTO tf_v1_payment_rail_journal (key,value_json,updated_at)
       VALUES ('approval:'||?,json_object('windowStart',?,'attempts',1),?)
       ON CONFLICT(key) DO UPDATE SET
       value_json=json_object(
         'windowStart',excluded.value_json->>'$.windowStart',
         'attempts',CASE WHEN CAST(tf_v1_payment_rail_journal.value_json->>'$.windowStart' AS INTEGER)<CAST(excluded.value_json->>'$.windowStart' AS INTEGER)
           THEN 1 ELSE CAST(tf_v1_payment_rail_journal.value_json->>'$.attempts' AS INTEGER)+1 END),
       updated_at=excluded.updated_at
       WHERE CAST(tf_v1_payment_rail_journal.value_json->>'$.windowStart' AS INTEGER)<CAST(excluded.value_json->>'$.windowStart' AS INTEGER)
          OR (tf_v1_payment_rail_journal.value_json->>'$.windowStart'=excluded.value_json->>'$.windowStart'
              AND CAST(tf_v1_payment_rail_journal.value_json->>'$.attempts' AS INTEGER)<10)`,
      [actorAndSession, windowStart, new Date(time).toISOString()],
    );
    return result.changes === 1;
  };
  const pendingFor = async (code: string) => {
    if (!/^[0-9A-F]{12}$/u.test(code)) return null;
    const pending = await options.store.getPendingLoginByUserCode(code);
    return pending?.state === "pending" && pending.expiresAtMs > now() ? pending : null;
  };
  const personalOrganizationIdFor = async (principalId: string): Promise<string | null> => {
    try {
      const rows = await options.sql.query(
        "SELECT org_id FROM personal_organizations WHERE principal_id = ? LIMIT 1",
        [principalId],
      );
      return typeof rows[0]?.org_id === "string" ? rows[0].org_id : null;
    } catch (error) {
      if (error instanceof SqlError) return null;
      throw error;
    }
  };
  const ownedOrganizationsFor = async (
    actor: Actor,
    allowAutoCreate: boolean,
  ): Promise<{
    readonly organizations: readonly Organization[];
    readonly personalOrgId: string | null;
  }> => {
    if (!options.accounts?.organizations) {
      return { organizations: [], personalOrgId: null };
    }
    let owned = (await options.accounts.organizations(actor.principalId)).filter(
      (organization) => organization.ownerPrincipalId === actor.principalId,
    );
    let personalOrgId: string | null = null;
    if (allowAutoCreate && owned.length === 0 && options.accounts.createPersonalOrganization) {
      let eligibleProvider = true;
      if (options.accounts.principal) {
        const principal = await options.accounts.principal(actor.principalId);
        eligibleProvider =
          principal !== null &&
          (principal.provider === "google" || principal.provider === "github");
      }
      if (eligibleProvider) {
        try {
          const created = await options.accounts.createPersonalOrganization({ actor });
          owned = [created.organization];
          personalOrgId = created.organization.id;
        } catch (error) {
          if (
            !(
              error instanceof PersonalOrganizationError ||
              (error instanceof AuthError && error.code === "permission_denied")
            )
          ) {
            throw error;
          }
        }
      }
    }
    if (personalOrgId === null && owned.length > 0) {
      personalOrgId = await personalOrganizationIdFor(actor.principalId);
    }
    return { organizations: owned, personalOrgId };
  };
  const organizationFor = async (
    actor: Actor,
    organizationId: string | null,
    preloaded?: {
      readonly organizations: readonly Organization[];
      readonly personalOrgId: string | null;
    },
  ) => {
    if (!options.accounts) return null;
    const owned =
      !organizationId && preloaded
        ? preloaded.organizations
        : !organizationId && options.accounts.organizations
          ? (await options.accounts.organizations(actor.principalId)).filter(
              (organization) => organization.ownerPrincipalId === actor.principalId,
            )
          : [];
    const personalFallback =
      !organizationId &&
      preloaded?.personalOrgId &&
      owned.some((organization) => organization.id === preloaded.personalOrgId)
        ? preloaded.personalOrgId
        : null;
    const selected =
      organizationId || (owned.length === 1 ? owned[0]?.id : null) || personalFallback;
    if (!selected) return null;
    try {
      const organization = await options.accounts.requireOwner(actor, selected);
      return {
        principal: `org:${organization.id}`,
        actor: actor.principalId,
        label: organization.name,
      };
    } catch (error) {
      if (error instanceof AuthError && error.code === "not_found") return null;
      throw error;
    }
  };
  const handle = async (request: Request, url: URL): Promise<Response> => {
    const origin = request.headers.get("origin");
    const fetchSite = request.headers.get("sec-fetch-site");
    const safeTopLevelGetNavigation =
      request.method === "GET" &&
      origin === null &&
      (fetchSite === "same-site" || fetchSite === "cross-site") &&
      request.headers.get("sec-fetch-mode") === "navigate" &&
      request.headers.get("sec-fetch-dest") === "document";
    const sameOriginNullOriginFormPost =
      request.method === "POST" &&
      (origin === null || origin === "null") &&
      fetchSite === "same-origin" &&
      formMedia.test(request.headers.get("content-type") ?? "");
    if (
      (request.headers.get("host") ?? url.host) !== approvalUrl.host ||
      (origin !== null && origin !== approvalUrl.origin && !sameOriginNullOriginFormPost) ||
      (fetchSite !== null &&
        fetchSite !== "same-origin" &&
        fetchSite !== "none" &&
        !safeTopLevelGetNavigation)
    )
      return page("Forbidden", "", 403);
    if (request.method !== "GET" && request.method !== "POST")
      return new Response(null, { status: 405, headers: { ...headers, Allow: "GET, POST" } });
    if (request.method === "POST" && origin !== approvalUrl.origin && !sameOriginNullOriginFormPost)
      return page("Forbidden", "", 403);
    const browserPrincipal = options.authenticateBrowser
      ? await options.authenticateBrowser(request)
      : null;
    const actor = !options.authenticateBrowser ? await accountAuth(request) : null;
    const sessionBinding = await sessionBindingFor(request, actor, browserPrincipal);
    if (!sessionBinding) {
      if (request.method === "GET" && signInPath !== undefined) {
        return new Response(null, {
          status: 303,
          headers: {
            ...headers,
            Location: `${signInPath}?returnTo=${encodeURIComponent(`${url.pathname}${url.search}`)}`,
          },
        });
      }
      return page("Sign in required", "<p>Sign in to the Host and return to this page.</p>", 401);
    }
    if (request.method === "GET") {
      const lang = resolveApprovalLang(request, url);
      const isJa = lang === "ja";
      const switchUrlFor = (targetLang: ApprovalLang): string => {
        const next = new URL(url.toString());
        next.searchParams.set("lang", targetLang);
        return `${next.pathname}${next.search}`;
      };
      const langSwitcherHtml =
        `<p class="secondary-text" aria-label="Language">` +
        (isJa
          ? `<a class="action-link" href="${escapeHtml(switchUrlFor("en"))}">English</a> / <strong>日本語</strong>`
          : `<strong>English</strong> / <a class="action-link" href="${escapeHtml(switchUrlFor("ja"))}">日本語</a>`) +
        `</p>`;
      const code = url.searchParams.get("userCode")?.trim().toUpperCase() ?? "";
      const selectedOrg = url.searchParams.get("organizationId") ?? "";
      const ownedState = actor
        ? await ownedOrganizationsFor(actor, true)
        : { organizations: [], personalOrgId: null };
      const { organizations, personalOrgId } = ownedState;
      const currentPath = `${url.pathname}${url.search}`;
      const accountCreateHref = `/account?returnTo=${encodeURIComponent(currentPath)}`;
      const renderOrganizationInput = (activeOrgId: string) =>
        options.authenticateBrowser
          ? ""
          : organizations.length
            ? `<div class="field"><label class="field-label" for="org-select">${isJa ? "Organization" : "Organization"}</label><select id="org-select" name="organizationId">${organizations
                .map(
                  (organization) =>
                    `<option value="${escapeHtml(organization.id)}"${organization.id === activeOrgId ? " selected" : ""}>${escapeHtml(organization.name)}${organization.id === personalOrgId ? (isJa ? " (個人)" : " (Personal)") : ""}</option>`,
                )
                .join("")}</select></div>`
            : `<div class="field"><label class="field-label" for="org-input">${isJa ? "Organization ID" : "Organization ID"}</label><input id="org-input" name="organizationId" value="${escapeHtml(activeOrgId)}"></div>`;
      const defaultSelectedOrg =
        selectedOrg ||
        (personalOrgId && organizations.some((org) => org.id === personalOrgId)
          ? personalOrgId
          : (organizations[0]?.id ?? ""));
      if (!code) {
        if (
          actor &&
          options.accounts?.organizations &&
          organizations.length === 0 &&
          signInPath !== undefined
        ) {
          return page(
            isJa ? "デバイスログインを承認" : "Approve device login",
            langSwitcherHtml +
              (isJa
                ? `<p class="secondary-text">まだ Organization を所有していません。<a class="action-link" href="${escapeHtml(accountCreateHref)}">アカウントページで Organization を作成</a>してから、このページに戻ってデバイスコードを入力してください。</p>`
                : `<p class="secondary-text">You do not own an organization yet. <a class="action-link" href="${escapeHtml(accountCreateHref)}">Create an organization in your account</a>, then return to this page to enter your device code.</p>`),
            200,
            lang,
          );
        }
        return page(
          isJa ? "デバイスログインを承認" : "Approve device login",
          langSwitcherHtml +
            `<form method="get" action="${escapeHtml(approvalUrl.pathname)}"><div class="field"><label class="field-label" for="device-code-input">${isJa ? "デバイスに表示されたコード" : "Code from your device"}</label><input id="device-code-input" class="mono" name="userCode" value="${escapeHtml(code)}" required></div>${renderOrganizationInput(defaultSelectedOrg)}<div class="action-row"><button class="pill primary" type="submit">${isJa ? "次へ" : "Continue"}</button></div></form>`,
          200,
          lang,
        );
      }
      const principal = actor
        ? await organizationFor(actor, selectedOrg || null, ownedState)
        : browserPrincipal;
      if (!principal) {
        if (actor && organizations.length > 0 && !selectedOrg) {
          return page(
            isJa ? "Organization を選択" : "Select an organization",
            langSwitcherHtml +
              `<form method="get" action="${escapeHtml(approvalUrl.pathname)}"><input type="hidden" name="userCode" value="${escapeHtml(code)}">${renderOrganizationInput(defaultSelectedOrg)}<div class="action-row"><button class="pill primary" type="submit">${isJa ? "次へ" : "Continue"}</button></div></form>`,
            200,
            lang,
          );
        }
        if (actor && organizations.length === 0 && !selectedOrg && signInPath !== undefined) {
          return page(
            isJa
              ? "続行するには所有する Organization を選択してください。"
              : "Select an organization you own to continue.",
            langSwitcherHtml +
              (isJa
                ? `<p class="secondary-text">まだ Organization を所有していません。<a class="action-link" href="${escapeHtml(accountCreateHref)}">アカウントページで Organization を作成</a>してから、このページに戻って承認してください。</p>`
                : `<p class="secondary-text">You do not own an organization yet. <a class="action-link" href="${escapeHtml(accountCreateHref)}">Create an organization in your account</a>, then return to this page to approve your device login.</p>`),
            403,
            lang,
          );
        }
        return page(
          isJa
            ? "続行するには所有する Organization を選択してください。"
            : "Select an organization you own to continue.",
          "",
          403,
          lang,
        );
      }
      if (!(await admitCode(sessionBinding))) {
        return page(isJa ? "試行回数が多すぎます" : "Too many attempts", "", 429, lang);
      }
      const pending = await pendingFor(code);
      if (!pending) {
        return page(
          isJa ? "コードが無効または期限切れです" : "Code unavailable",
          isJa
            ? "<p>コードを確認して、もう一度お試しください。</p>"
            : "<p>Check the code and try again.</p>",
          404,
          lang,
        );
      }
      const csrf = await csrfFor(sessionBinding, principal, code, pending.id, pending.expiresAtMs);
      const activeOrgId = actor ? principal.principal.slice(4) : "";
      const isPersonalSelected =
        actor !== null && personalOrgId !== null && activeOrgId === personalOrgId;
      const orgSwitcherHtml =
        actor && organizations.length > 1
          ? `<div class="auth-divider"><form method="get" action="${escapeHtml(approvalUrl.pathname)}"><input type="hidden" name="userCode" value="${escapeHtml(code)}">${renderOrganizationInput(activeOrgId)}<div class="action-row"><button class="pill secondary sm" type="submit">${isJa ? "Organization を切り替え" : "Switch organization"}</button></div></form></div>`
          : "";
      return page(
        isJa ? "デバイスログインの確認" : "Confirm device login",
        langSwitcherHtml +
          `<div class="device-code-box"><span class="kpi-label">${isJa ? "デバイスコード" : "Device code"}</span><strong class="device-code">${escapeHtml(code)}</strong></div>` +
          `<dl class="kv-list"><div class="kv-row"><dt>${isJa ? "クライアント" : "Client"}</dt><dd>${escapeHtml(pending.clientName || (isJa ? "名称未設定のクライアント" : "Unnamed client"))}</dd></div>` +
          `<div class="kv-row"><dt>${isJa ? "プリンシパル" : "Principal"}</dt><dd><code>${escapeHtml(principal.principal)}</code>${principal.label ? ` <span class="muted">(${escapeHtml(principal.label)})</span>` : ""}${isPersonalSelected ? ` <span class="badge badge-ok">${isJa ? "個人" : "Personal"}</span>` : ""}</dd></div></dl>` +
          `<p class="secondary-text">${isJa ? "このコードがご自身の操作しているデバイスに表示されていることを確認してください。" : "Confirm that this code is shown on a device you control."}</p>` +
          `<form method="post" action="${escapeHtml(approvalUrl.pathname)}">` +
          `<input type="hidden" name="userCode" value="${escapeHtml(code)}">` +
          `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">` +
          (actor
            ? `<input type="hidden" name="organizationId" value="${escapeHtml(activeOrgId)}">`
            : "") +
          `<div class="action-row"><button class="pill primary" type="submit" name="decision" value="approve">${isJa ? "承認する" : "Approve"}</button><button class="pill secondary" type="submit" name="decision" value="deny">${isJa ? "拒否する" : "Deny"}</button></div>` +
          `</form>` +
          orgSwitcherHtml,
        200,
        lang,
      );
    }
    const contentType = request.headers.get("content-type") ?? "";
    const declared = request.headers.get("content-length");
    if (
      !(formMedia.test(contentType) || jsonMedia.test(contentType)) ||
      (declared !== null && (!/^[0-9]+$/u.test(declared) || Number(declared) > maxBodyBytes))
    )
      return page("Invalid request", "", 400);
    const body = await readBoundedRequestBody(request, maxBodyBytes);
    if (body === null) return page("Invalid request", "", 400);
    let params: URLSearchParams;
    try {
      if (jsonMedia.test(contentType)) {
        const parsed = parseStrictJson(body, maxBodyBytes);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new TypeError();
        params = new URLSearchParams();
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof value !== "string") throw new TypeError();
          params.append(key, value);
        }
      } else {
        const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
        params = new URLSearchParams(text);
      }
    } catch {
      return page("Invalid request", "", 400);
    }
    if ([...params.keys()].some((key) => !fields.has(key) || params.getAll(key).length !== 1))
      return page("Invalid request", "", 400);
    const code = field(params, "userCode");
    const organizationId = field(params, "organizationId");
    const csrf = field(params, "csrf");
    const decision = field(params, "decision");
    if (!code || !csrf || (decision !== "approve" && decision !== "deny"))
      return page("Invalid request", "", 400);
    const principal = actor ? await organizationFor(actor, organizationId) : browserPrincipal;
    if (!principal) return page("Forbidden", "", 403);
    if (!(await admitCode(sessionBinding))) return page("Too many attempts", "", 429);
    const pending = await pendingFor(code);
    if (!pending) return page("Code unavailable", "", 404);
    const expected = await csrfFor(
      sessionBinding,
      principal,
      code,
      pending.id,
      pending.expiresAtMs,
    );
    if (!(await timingSafeEqualStr(csrf, expected))) return page("Forbidden", "", 403);
    const changed =
      decision === "approve"
        ? await options.core.approveLogin(pending.id, principal)
        : await options.core.denyLogin(pending.id);
    return changed
      ? page(
          decision === "approve" ? "Login approved" : "Login denied",
          `<p class="secondary-text">You may close this page or open your account console.</p><div class="action-row"><a class="pill secondary" href="/account">Open account console</a></div>`,
        )
      : page("Code unavailable", "", 409);
  };
  return {
    async fetchOrNull(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.pathname !== approvalUrl.pathname) return null;
      if (url.origin !== approvalUrl.origin) return page("Forbidden", "", 403);
      try {
        return await handle(request, url);
      } catch (error) {
        if (
          error instanceof AuthError &&
          (error.code === "account_suspended" || error.code === "organization_suspended")
        ) {
          return page(
            error.code === "organization_suspended"
              ? "Organization suspended"
              : "Account suspended",
            "<p>This account or organization has been suspended. Contact support@takos.jp if you believe this is an error.</p>",
            403,
          );
        }
        const response = page(
          "Login approval temporarily unavailable",
          "<p>Try again shortly.</p>",
          503,
        );
        response.headers.set("Retry-After", "1");
        return response;
      }
    },
  };
}
