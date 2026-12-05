import type { JsonObject, JsonValue } from "../ports.ts";

const encoder = new TextEncoder();
const MAX_URL_BYTES = 2048;
// Enough for a hex-encoded keyset containing a full 2048-octet Form URL.
const MAX_CURSOR_CHARS = 8192;
const MIN_TIMESTAMP_MS = Date.parse("0000-01-01T00:00:00Z");
const MAX_TIMESTAMP_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{16,128}$/u;
const EXPECTED_GENERATION = /^[1-9][0-9]{0,14}$/u;
const TIMESTAMP =
  /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,3}))?Z$/u;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const EXACT_PATH = /^(?:[A-Za-z0-9._~!$&'()*+,;=:@%-]|\/)*$/u;
const CURSOR_DOMAIN = "takoform-v1:cursor:v1";
const PRIVATE_INPUTS_DOMAIN = "takoform-v1:private-inputs:v1";

interface ParsedRawUrl {
  readonly url: URL;
  readonly scheme: string;
  readonly host: string;
  readonly port: string | null;
  readonly path: string;
  readonly hasQuery: boolean;
  readonly hasFragment: boolean;
}

function rawUrl(value: unknown, maxBytes?: number): ParsedRawUrl | null {
  if (typeof value !== "string") return null;
  if (
    maxBytes !== undefined &&
    (value.length > maxBytes || encoder.encode(value).length > maxBytes)
  )
    return null;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 32 || code === 127 || code === 92) return null;
  }
  const match = /^(https?):\/\/([^/?#]+)([^?#]*)(\?[^#]*)?(#.*)?$/iu.exec(value);
  if (!match) return null;
  const [, scheme, authority, path, query, fragment] = match;
  if (!scheme || !authority || path === undefined || authority.includes("@")) return null;
  // URL would canonicalize these; inspect authority and path before constructing it.
  const authorityMatch = /^(\[[^\]]+\]|[^:]+)(?::([1-9][0-9]{0,4}))?$/u.exec(authority);
  if (!authorityMatch?.[1]) return null;
  const host = authorityMatch[1];
  const port = authorityMatch[2] ?? null;
  if (port !== null && Number(port) > 65535) return null;
  if (path && !path.startsWith("/")) return null;
  if (!validPathSegments(path)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== `${scheme.toLowerCase()}:` || url.username || url.password) return null;
  return {
    url,
    scheme,
    host,
    port,
    path,
    hasQuery: query !== undefined,
    hasFragment: fragment !== undefined,
  };
}

function validPathSegments(path: string): boolean {
  if (/%(?![0-9a-fA-F]{2})/u.test(path)) return false;
  for (const segment of path.split("/")) {
    const dotsDecoded = segment.replace(/%2e/giu, ".");
    if (dotsDecoded === "." || dotsDecoded === "..") return false;
  }
  return true;
}

function isDnsName(host: string): boolean {
  if (host.length > 253 || host.endsWith(".")) return false;
  const labels = host.split(".");
  const last = labels[labels.length - 1];
  if (!last || /^(?:[0-9]+|0x[0-9a-f]+)$/iu.test(last)) return false;
  return labels.every((label) => label.length <= 63 && DNS_LABEL.test(label));
}

function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "[::1]" || host === "localhost";
}

export function isExactUrl(value: unknown): value is string {
  const parsed = rawUrl(value, MAX_URL_BYTES);
  if (parsed?.scheme !== "https" || parsed.hasQuery || parsed.hasFragment) return false;
  if (
    !parsed.path.startsWith("/") ||
    !isDnsName(parsed.host) ||
    parsed.url.hostname !== parsed.host ||
    /^[0-9]+(?:\.[0-9]+){3}$/u.test(parsed.host)
  )
    return false;
  if (parsed.port !== null && Number(parsed.port) === 443) return false;
  if (parsed.path.includes("//") || !EXACT_PATH.test(parsed.path)) return false;
  try {
    decodeURIComponent(parsed.path);
  } catch {
    return false;
  }
  return true;
}

export function isSafeBrowserUrl(
  value: unknown,
  options: { readonly allowLoopbackHttp?: boolean } = {},
): value is string {
  const parsed = rawUrl(value, MAX_URL_BYTES);
  if (!parsed) return false;
  return (
    parsed.scheme === "https" ||
    (parsed.scheme === "http" && options.allowLoopbackHttp === true && isLoopbackHost(parsed.host))
  );
}

export function parseBaseUrl(
  value: unknown,
  options: { readonly allowLoopbackHttp?: boolean } = {},
): URL | null {
  const parsed = rawUrl(value, MAX_URL_BYTES);
  if (!parsed || parsed.hasQuery || parsed.hasFragment || parsed.path.endsWith("/")) {
    return null;
  }
  if (parsed.scheme.toLowerCase() === "http") {
    if (
      !options.allowLoopbackHttp ||
      !isLoopbackHost(parsed.host) ||
      (parsed.port !== null && Number(parsed.port) === 80)
    ) {
      return null;
    }
  } else if (
    parsed.scheme.toLowerCase() !== "https" ||
    (parsed.port !== null && Number(parsed.port) === 443)
  ) {
    return null;
  }
  return parsed.url;
}

export function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && IDENTIFIER.test(value);
}

export function isIdempotencyKey(value: unknown): value is string {
  return typeof value === "string" && IDEMPOTENCY_KEY.test(value);
}

export function parseExpectedGeneration(value: unknown): number | null {
  return typeof value === "string" && EXPECTED_GENERATION.test(value) ? Number(value) : null;
}

export function isWithinYear9999(value: number): boolean {
  return Number.isInteger(value) && value >= MIN_TIMESTAMP_MS && value <= MAX_TIMESTAMP_MS;
}

export function parseTimestampMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = TIMESTAMP.exec(value);
  if (!match) return null;
  const parsed = Date.parse(value);
  if (!isWithinYear9999(parsed)) return null;
  const date = new Date(parsed);
  if (
    date.getUTCFullYear() !== Number(match[1]) ||
    date.getUTCMonth() + 1 !== Number(match[2]) ||
    date.getUTCDate() !== Number(match[3]) ||
    date.getUTCHours() !== Number(match[4]) ||
    date.getUTCMinutes() !== Number(match[5]) ||
    date.getUTCSeconds() !== Number(match[6])
  ) {
    return null;
  }
  return parsed;
}

export function isTimestamp(value: unknown): value is string {
  return parseTimestampMs(value) !== null;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function ownGet(value: unknown, key: string): unknown {
  return isPlainObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

function compareCodePoints(a: string, b: string): number {
  const aa = Array.from(a);
  const bb = Array.from(b);
  for (let i = 0; i < Math.min(aa.length, bb.length); i++) {
    const difference = (aa[i]?.codePointAt(0) ?? 0) - (bb[i]?.codePointAt(0) ?? 0);
    if (difference !== 0) return difference;
  }
  return aa.length - bb.length;
}

export function canonicalDeterministicJson(value: JsonValue): string {
  const ancestors = new Set<object>();
  function serialize(item: JsonValue): string {
    if (item === null || typeof item === "boolean" || typeof item === "string") {
      return JSON.stringify(item);
    }
    if (typeof item === "number") {
      if (!Number.isFinite(item)) throw new TypeError("Non-finite JSON number");
      return JSON.stringify(item === 0 ? 0 : item);
    }
    if (ancestors.has(item)) throw new TypeError("Cyclic JSON value");
    ancestors.add(item);
    let result: string;
    if (Array.isArray(item)) {
      result = `[${Array.from(item, serialize).join(",")}]`;
    } else {
      if (!isPlainObject(item)) throw new TypeError("Expected a plain JSON object");
      result = `{${Object.keys(item)
        .sort(compareCodePoints)
        .map((key) => `${JSON.stringify(key)}:${serialize(item[key] as JsonValue)}`)
        .join(",")}}`;
    }
    ancestors.delete(item);
    return result;
  }
  return serialize(value);
}

function bytes(value: string | Uint8Array): Uint8Array {
  return typeof value === "string" ? encoder.encode(value) : value;
}

function hex(octets: Uint8Array): string {
  return Array.from(octets, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function buffer(value: Uint8Array): ArrayBuffer {
  return new Uint8Array(value).buffer;
}

export async function sha256Hex(message: string | Uint8Array): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", buffer(bytes(message)))));
}

export async function hmacSha256Hex(
  keyBytes: Uint8Array,
  message: string | Uint8Array,
): Promise<string> {
  const key = await importHmacKey(keyBytes);
  return hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, buffer(bytes(message)))));
}

function importHmacKey(keyBytes: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    buffer(keyBytes),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export async function timingSafeEqualStr(a: string, b: string): Promise<boolean> {
  const key = await importHmacKey(crypto.getRandomValues(new Uint8Array(32)));
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    buffer(encoder.encode(JSON.stringify(a))),
  );
  return crypto.subtle.verify("HMAC", key, signature, buffer(encoder.encode(JSON.stringify(b))));
}

export async function privateInputsDigest(
  keyBytes: Uint8Array,
  privateInputs: Readonly<Record<string, string>> | undefined,
): Promise<string> {
  const payload: JsonValue =
    privateInputs === undefined ? [PRIVATE_INPUTS_DOMAIN] : [PRIVATE_INPUTS_DOMAIN, privateInputs];
  return hmacSha256Hex(keyBytes, canonicalDeterministicJson(payload));
}

export interface CursorContext {
  readonly route: string;
  readonly principal: string;
  readonly sort: string;
  readonly normalizedFilters: JsonObject;
}

// Cursor syntax validates the hex alphabet and even length before decoding.
function hexBytes(encoded: string): Uint8Array {
  const bytes = new Uint8Array(encoded.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(encoded.slice(2 * i, 2 * i + 2), 16);
  }
  return bytes;
}

export async function encodeCursor(
  keyBytes: Uint8Array,
  context: CursorContext,
  keyset: JsonValue,
  expiresAtMs: number,
): Promise<string> {
  if (!Number.isSafeInteger(expiresAtMs)) throw new TypeError("Invalid cursor expiry");
  if (keyset === null) throw new TypeError("Cursor keyset must be non-null");
  const payload: JsonObject = { v: 1, keyset, expiresAtMs };
  const data = hex(encoder.encode(canonicalDeterministicJson(payload)));
  const signature = await hmacSha256Hex(keyBytes, cursorSigningMessage(context, data));
  const cursor = `v1.${data}.${signature}`;
  if (cursor.length > MAX_CURSOR_CHARS) throw new TypeError("Cursor is too large");
  return cursor;
}

export async function decodeCursor(
  keyBytes: Uint8Array,
  cursor: unknown,
  context: CursorContext,
  nowMs: number,
): Promise<JsonValue | null> {
  if (
    typeof cursor !== "string" ||
    cursor.length > MAX_CURSOR_CHARS ||
    !Number.isSafeInteger(nowMs)
  )
    return null;
  const match = /^v1\.((?:[0-9a-f]{2})+)\.([0-9a-f]{64})$/u.exec(cursor);
  const encoded = match?.[1];
  const tag = match?.[2];
  if (!encoded || !tag) return null;
  const signature = hexBytes(tag);
  const signingKey = await importHmacKey(keyBytes);
  if (
    !(await crypto.subtle.verify(
      "HMAC",
      signingKey,
      buffer(signature),
      buffer(encoder.encode(cursorSigningMessage(context, encoded))),
    ))
  )
    return null;
  const encodedBytes = hexBytes(encoded);
  if (
    encodedBytes.byteLength >= 3 &&
    encodedBytes[0] === 0xef &&
    encodedBytes[1] === 0xbb &&
    encodedBytes[2] === 0xbf
  )
    return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(encodedBytes),
    );
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || ownGet(parsed, "v") !== 1) return null;
  const expiry = ownGet(parsed, "expiresAtMs");
  if (typeof expiry !== "number" || !Number.isSafeInteger(expiry) || expiry <= nowMs) return null;
  // JSON.parse yields only JSON values. Missing keysets are invalid cursors.
  return (ownGet(parsed, "keyset") as JsonValue | undefined) ?? null;
}

function cursorSigningMessage(context: CursorContext, encodedPayload: string): string {
  return canonicalDeterministicJson([
    CURSOR_DOMAIN,
    context.route,
    context.principal,
    context.sort,
    context.normalizedFilters,
    encodedPayload,
  ]);
}
