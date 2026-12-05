export const HTTPS_SESSION_COOKIE = "__Host-takoserver_session";
export const HTTP_SESSION_COOKIE = "takoserver_session";

/** HTTPS origins pin the browser session cookie with `__Host-`; non-HTTPS local dev uses the bare name. */
export function sessionCookieName(secure: boolean): string {
  return secure ? HTTPS_SESSION_COOKIE : HTTP_SESSION_COOKIE;
}

function isSecureOrigin(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return true;
  }
}

/** Explicit credentials take precedence; cookies require the operator's exact allowed Origin. */
export function requestAuthorization(
  request: Request,
  consoleOrigin?: string,
  publicOrigin?: string,
): string | null {
  const header = request.headers.get("authorization");
  if (header) return header;
  const origin = request.headers.get("origin");
  if (origin === null) return null;
  if (origin !== consoleOrigin && origin !== publicOrigin) return null;
  const token = cookie(request, sessionCookieName(isSecureOrigin(publicOrigin ?? request.url)));
  return token ? `Bearer ${token}` : null;
}

function cookie(request: Request, name: string): string | null {
  let found: string | null = null;
  let count = 0;
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq);
    if (key !== name) continue;
    count += 1;
    if (count > 1) return null;
    const value = trimmed.slice(eq + 1);
    found = value.length > 0 ? value : null;
  }
  return found;
}
