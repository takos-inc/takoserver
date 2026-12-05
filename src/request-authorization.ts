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
  const token = cookie(request, "takoserver_session");
  return token ? `Bearer ${token}` : null;
}

function cookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=") || null;
  }
  return null;
}
