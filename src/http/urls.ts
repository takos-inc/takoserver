/** Return whether a value is a syntactically valid protocol ExactUrl. */
export function validExactUrl(value: unknown): value is string {
  if (typeof value !== "string" || new TextEncoder().encode(value).length > 2048) return false;
  if (!value.startsWith("https://") || value.includes("?") || value.includes("#")) return false;

  const match = /^https:\/\/([^/]+)(\/[^?#]*)?$/.exec(value);
  const authority = match?.[1];
  const path = match?.[2];
  if (!path) return false;
  if (!authority || authority.includes("@") || authority.includes("\\")) return false;

  const hostPort = /^([a-z0-9.-]+)(?::([0-9]+))?$/.exec(authority);
  const host = hostPort?.[1];
  if (!host || host.length > 253 || host.endsWith(".")) return false;
  const labels = host.split(".");
  if (
    labels.some(
      (label) =>
        label.length < 1 || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
    )
  )
    return false;
  const lastLabel = labels.at(-1);
  if (!lastLabel || /^[0-9]+$/.test(lastLabel) || /^0x[0-9a-f]+$/.test(lastLabel)) return false;

  const portText = hostPort?.[2];
  if (portText !== undefined) {
    if (!/^[1-9][0-9]{0,4}$/.test(portText)) return false;
    const port = Number(portText);
    if (port < 1 || port > 65535 || port === 443) return false;
  }

  if (!path.startsWith("/") || path.includes("//")) return false;
  if (!/^\/(?:[A-Za-z0-9\-._~!$&'()*+,;=:@%/]|%[0-9A-Fa-f]{2})*$/.test(path)) return false;
  const segments = path.split("/");
  for (const segment of segments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return false;
    }
    if (decoded === "." || decoded === "..") return false;
  }
  return true;
}

/** Return whether a value is a syntactically valid protocol AssetCode (ISO 4217 or ExactUrl). */
export function validAssetCode(value: unknown): value is string {
  return typeof value === "string" && (/^[A-Z]{3}$/.test(value) || validExactUrl(value));
}
