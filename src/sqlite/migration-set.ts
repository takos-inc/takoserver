import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Document } from "../core/json.ts";
import type { AssetOriginKind, AssetSource } from "../edge/assets.ts";

export type MigrationEntry = Readonly<{ path: string; sha256: string }>;
export const MIGRATION_MANIFEST_LIMIT = 1_048_576;
export const MIGRATION_FILE_LIMIT = 16_777_216;
export const MIGRATION_SET_TOTAL_LIMIT = 134_217_728;
export const MIGRATION_FILE_COUNT_LIMIT = 512;

export type MigrationSetErrorCode =
  | "artifact_unavailable"
  | "artifact_invalid"
  | "artifact_too_large"
  | "backend_unavailable";

export class MigrationSetStageError extends Error {
  readonly code: MigrationSetErrorCode;
  constructor(code: MigrationSetErrorCode, detail?: string) {
    super(detail ?? code);
    this.code = code;
    this.name = code;
  }
}

export type StageMigrationSetOptions = {
  source: AssetSource;
  timeoutMs?: number;
  totalTimeoutMs?: number;
  maxRedirects?: number;
  signal?: AbortSignal;
};

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const REQUEST_HEADERS = { "Accept-Encoding": "identity" } as const;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_REDIRECTS = 5;
const PRIMITIVE_RE = /(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/y;
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const hash = /^[a-f0-9]{64}$/;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const invalid = (detail: string) => new MigrationSetStageError("artifact_invalid", detail);
const unavailable = (detail: string) => new MigrationSetStageError("artifact_unavailable", detail);
const tooLarge = (detail: string) => new MigrationSetStageError("artifact_too_large", detail);
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const exact = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

function parseJsonNoDuplicates(bytes: Uint8Array): unknown {
  let text: string;
  try {
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw invalid("BOM");
    text = utf8.decode(bytes);
  } catch {
    throw invalid("invalid UTF-8 manifest");
  }
  let i = 0;
  const ws = () => {
    while (/[\x20\t\r\n]/.test(text[i] ?? "")) i++;
  };
  const str = (): string => {
    if (text[i] !== '"') throw invalid("JSON string required");
    const start = i++;
    while (i < text.length) {
      if (text[i] === "\\") {
        i += 2;
        continue;
      }
      if (text[i] === '"') {
        i++;
        try {
          return JSON.parse(text.slice(start, i)) as string;
        } catch {
          throw invalid("invalid JSON string");
        }
      }
      i++;
    }
    throw invalid("unterminated JSON string");
  };
  const val = (depth: number): void => {
    if (depth > 8) throw invalid("manifest nesting");
    ws();
    if (text[i] === "{") {
      i++;
      ws();
      const seen = new Set<string>();
      if (text[i] === "}") {
        i++;
        return;
      }
      while (true) {
        const key = str();
        if (seen.has(key)) throw invalid("duplicate JSON key");
        seen.add(key);
        ws();
        if (text[i++] !== ":") throw invalid("invalid JSON object");
        val(depth + 1);
        ws();
        if (text[i] === "}") {
          i++;
          return;
        }
        if (text[i++] !== ",") throw invalid("invalid JSON object");
        ws();
      }
    }
    if (text[i] === "[") {
      i++;
      ws();
      if (text[i] === "]") {
        i++;
        return;
      }
      while (true) {
        val(depth + 1);
        ws();
        if (text[i] === "]") {
          i++;
          return;
        }
        if (text[i++] !== ",") throw invalid("invalid JSON array");
      }
    }
    if (text[i] === '"') {
      str();
      return;
    }
    PRIMITIVE_RE.lastIndex = i;
    const match = PRIMITIVE_RE.exec(text);
    if (!match) throw invalid("invalid JSON value");
    i = PRIMITIVE_RE.lastIndex;
  };
  val(0);
  ws();
  if (i !== text.length) throw invalid("trailing manifest JSON");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw invalid("invalid manifest JSON");
  }
}

function url(value: unknown): value is string {
  if (typeof value !== "string" || !/^[\x21-\x7e]+$/.test(value) || value.length > 8192)
    return false;
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === "https:" &&
      !!parsed.hostname &&
      !parsed.username &&
      !parsed.password &&
      !value.includes("?") &&
      !value.includes("#") &&
      parsed.href === value
    );
  } catch {
    return false;
  }
}

function path(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !value ||
    new TextEncoder().encode(value).length > 1024 ||
    value.startsWith("/") ||
    value.includes("\\") ||
    value.includes("?") ||
    value.includes("#") ||
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value) ||
    [...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  )
    return false;
  return value.split("/").every((part) => !!part && part !== "." && part !== "..");
}

function parseIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9][0-9]{0,2})$/.test(part)) return null;
    const value = Number(part);
    if (value < 0 || value > 255) return null;
    octets.push(value);
  }
  return [octets[0] ?? 0, octets[1] ?? 0, octets[2] ?? 0, octets[3] ?? 0];
}

function isBlockedIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 6to4 relay
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function parseIpv6(raw: string): number[] | null {
  if (!raw.includes(":")) return null;
  let text = raw;
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  let ipv4Groups: [number, number] | null = null;
  if (tail.includes(".")) {
    const octets = parseIpv4(tail);
    if (!octets) return null;
    ipv4Groups = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
    text =
      lastColon > 0 && text[lastColon - 1] === ":"
        ? text.slice(0, lastColon + 1)
        : text.slice(0, lastColon);
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parsePart = (segment: string): number[] | null => {
    if (!segment) return [];
    const groups = segment.split(":");
    const out: number[] = [];
    for (const group of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      out.push(Number.parseInt(group, 16));
    }
    return out;
  };
  const left = parsePart(halves[0] ?? "");
  const right = halves.length === 2 ? parsePart(halves[1] ?? "") : [];
  if (!left || !right) return null;
  const targetGroups = ipv4Groups ? 6 : 8;
  const present = left.length + right.length;
  if (halves.length === 1) {
    if (present !== targetGroups) return null;
    return ipv4Groups ? [...left, ...ipv4Groups] : left;
  }
  if (present >= targetGroups) return null;
  const zeros = Array.from({ length: targetGroups - present }, () => 0);
  return ipv4Groups ? [...left, ...zeros, ...right, ...ipv4Groups] : [...left, ...zeros, ...right];
}

function isBlockedIpv6(groups: readonly number[]): boolean {
  const [h0 = 0, h1 = 0] = groups;
  // Strict allowlist: ONLY permit IANA Global Unicast (2000::/3).
  // Automatically rejects 0000::/3 (::, ::1, ::ffff:0:0/96, 64:ff9b::/96, 100::/64),
  // 4000::/2, 8000::/2, c000::/3, e000::/4, f000::/5, f800::/6, fc00::/7,
  // fe00::/9, fe80::/10, fec0::/10, and ff00::/8.
  if ((h0 & 0xe000) !== 0x2000) return true;

  // Exclude special-use / non-globally-routable sub-blocks inside 2000::/3:
  // 2001:0000::/23 (IETF protocol assignments: Teredo 2001::/32, benchmarking
  // 2001:2::/48, ORCHID 2001:10::/28, ORCHIDv2 2001:20::/28, etc.)
  if (h0 === 0x2001 && (h1 & 0xfe00) === 0x0000) return true;
  // 2001:db8::/32 (documentation)
  if (h0 === 0x2001 && h1 === 0x0db8) return true;
  // 2002::/16 (6to4 relay / embedded IPv4)
  if (h0 === 0x2002) return true;
  // 3fff::/20 (RFC 9637 documentation)
  if (h0 === 0x3fff && (h1 & 0xf000) === 0x0000) return true;

  return false;
}

function hasWhitespaceOrControl(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Returns true if hostOrIp is a non-public, private, loopback, link-local,
 * metadata, multicast, reserved, or local-domain SSRF target.
 */
export function isBlockedSsrfAddress(hostOrIp: string): boolean {
  if (typeof hostOrIp !== "string") return true;
  let host = hostOrIp.trim().toLowerCase();
  if (!host || hasWhitespaceOrControl(host)) return true;
  // Reject IPv6 zone IDs outright rather than stripping them.
  if (host.includes("%")) return true;
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  while (host.endsWith(".")) host = host.slice(0, -1);
  if (!host) return true;

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "local" ||
    host.endsWith(".local") ||
    host === "internal" ||
    host.endsWith(".internal") ||
    host === "metadata.goog" ||
    host.endsWith(".metadata.goog") ||
    host === "metadata" ||
    host === "instance-data" ||
    host.endsWith(".arpa")
  )
    return true;

  if (host.includes(":")) {
    const ipv6 = parseIpv6(host);
    if (!ipv6) return true;
    return isBlockedIpv6(ipv6);
  }

  const ipv4 = parseIpv4(host);
  if (ipv4) return isBlockedIpv4(ipv4);

  // Reject dotted-hex, mixed-radix, octal, or shorthand numeric IPv4 literals
  // (e.g. 0x7f.0.0.1, 0xa9.0xfe.0xa9.0xfe, 0177.0.0.1, 127.1, 2130706433).
  const labels = host.split(".");
  if (
    labels.length >= 1 &&
    labels.length <= 4 &&
    labels.every((label) => /^(?:0x[0-9a-f]+|0[0-7]*|[0-9]+)$/.test(label))
  )
    return true;

  return false;
}

function validateStrictHttpsUrl(value: unknown, limit = 8192): URL {
  if (typeof value !== "string" || value.length > limit || !/^[\x21-\x7e]+$/.test(value))
    throw invalid("invalid HTTPS URL");
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw invalid("invalid HTTPS URL");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    value.includes("?") ||
    value.includes("#") ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parsed.port !== "" ||
    parsed.hostname === "" ||
    parsed.hostname !== parsed.hostname.toLowerCase() ||
    parsed.hostname.endsWith(".") ||
    parsed.href !== value
  )
    throw invalid("invalid HTTPS URL");
  return parsed;
}

function validateRedirectUrl(location: string, base: URL): URL {
  if (!/^[\x21-\x7e]+$/.test(location)) throw unavailable("invalid redirect location");
  let parsed: URL;
  try {
    parsed = new URL(location, base);
  } catch {
    throw unavailable("invalid redirect location");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.port !== "" ||
    parsed.hostname === "" ||
    parsed.hostname.endsWith(".") ||
    parsed.hostname !== parsed.hostname.toLowerCase()
  )
    throw unavailable("disallowed redirect target");
  return parsed;
}

async function admitTarget(source: AssetSource, target: URL): Promise<AssetOriginKind> {
  if (isBlockedSsrfAddress(target.hostname)) throw unavailable("blocked SSRF destination");
  let kind: AssetOriginKind;
  try {
    kind = await source.admit(new URL(target.href));
  } catch {
    throw unavailable("origin admission denied");
  }
  if (kind !== "public" && kind !== "private") throw unavailable("invalid origin classification");
  return kind;
}

function buildHopSignal(
  timeoutMs: number,
  deadlineAt: number,
  callerSignal?: AbortSignal,
): AbortSignal {
  if (callerSignal?.aborted) throw unavailable("migration staging aborted");
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw unavailable("migration staging deadline exceeded");
  const timer = AbortSignal.timeout(Math.min(timeoutMs, remaining));
  return callerSignal ? AbortSignal.any([callerSignal, timer]) : timer;
}

async function requestFollowingRedirects(
  source: AssetSource,
  start: URL,
  timeoutMs: number,
  deadlineAt: number,
  maxRedirects: number,
  callerSignal?: AbortSignal,
): Promise<Response> {
  let current = start;
  let originKind = await admitTarget(source, current);
  for (let redirects = 0; ; redirects++) {
    const signal = buildHopSignal(timeoutMs, deadlineAt, callerSignal);
    let response: Response;
    try {
      response = await source.request(new URL(current.href), {
        redirect: "manual",
        credentials: "omit",
        referrer: "",
        headers: { ...REQUEST_HEADERS },
        signal,
      });
    } catch {
      throw unavailable("migration artifact request failed");
    }
    if (callerSignal?.aborted || Date.now() >= deadlineAt) {
      await response.body?.cancel().catch(() => undefined);
      throw unavailable("migration staging deadline exceeded or aborted");
    }
    if (response.redirected) {
      await response.body?.cancel().catch(() => undefined);
      throw unavailable("unexpected automatic redirect");
    }
    if (response.url) {
      let responseUrl: string;
      try {
        responseUrl = new URL(response.url).href;
      } catch {
        await response.body?.cancel().catch(() => undefined);
        throw unavailable("invalid response URL");
      }
      if (responseUrl !== current.href) {
        await response.body?.cancel().catch(() => undefined);
        throw unavailable("response URL mismatch");
      }
    }
    if (!REDIRECT_STATUSES.has(response.status)) {
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => undefined);
        throw unavailable(`unexpected HTTP status ${response.status}`);
      }
      const encoding = response.headers.get("content-encoding");
      if (encoding !== null && encoding.trim().toLowerCase() !== "identity") {
        await response.body?.cancel().catch(() => undefined);
        throw invalid("non-identity content encoding");
      }
      return response;
    }
    await response.body?.cancel().catch(() => undefined);
    if (redirects >= maxRedirects) throw unavailable("too many redirects");
    const location = response.headers.get("location");
    if (!location) throw unavailable("redirect missing location");
    const next = validateRedirectUrl(location, current);
    const sameOrigin = next.origin === current.origin;
    const nextKind = await admitTarget(source, next);
    if ((originKind === "private" || nextKind === "private") && !sameOrigin)
      throw unavailable("cross-origin private redirect denied");
    current = next;
    originKind = nextKind;
  }
}

async function readBoundedResponse(
  response: Response,
  maximumBytes: number,
  deadlineAt: number,
  callerSignal?: AbortSignal,
  options?: { validateUtf8NoBom?: boolean },
): Promise<{ bytes: Uint8Array; sha256: string }> {
  const hashStream = createHash("sha256");
  const decoder = options?.validateUtf8NoBom
    ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
    : null;
  const firstBytes: number[] = [];
  let checkedBom = false;
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  try {
    if (reader) {
      for (;;) {
        if (callerSignal?.aborted || Date.now() >= deadlineAt) {
          await reader.cancel().catch(() => undefined);
          throw unavailable("migration staging deadline exceeded or aborted");
        }
        let next: Awaited<ReturnType<typeof reader.read>>;
        try {
          next = await reader.read();
        } catch {
          throw unavailable("stream read failed");
        }
        if (next.done) break;
        const chunk = next.value;
        size += chunk.byteLength;
        if (size > maximumBytes) {
          await reader.cancel().catch(() => undefined);
          throw tooLarge("migration artifact exceeds byte limit");
        }
        if (decoder) {
          if (!checkedBom) {
            for (const byte of chunk) {
              if (firstBytes.length < 3) firstBytes.push(byte);
              else break;
            }
            if (firstBytes.length === 3) {
              checkedBom = true;
              if (firstBytes[0] === 0xef && firstBytes[1] === 0xbb && firstBytes[2] === 0xbf) {
                await reader.cancel().catch(() => undefined);
                throw invalid("migration file UTF-8 BOM");
              }
            }
          }
          try {
            decoder.decode(chunk, { stream: true });
          } catch {
            await reader.cancel().catch(() => undefined);
            throw invalid("invalid UTF-8 migration SQL");
          }
        }
        hashStream.update(chunk);
        parts.push(chunk);
      }
    }
    if (decoder) {
      if (!checkedBom && firstBytes[0] === 0xef && firstBytes[1] === 0xbb && firstBytes[2] === 0xbf)
        throw invalid("migration file UTF-8 BOM");
      try {
        decoder.decode();
      } catch {
        throw invalid("invalid UTF-8 migration SQL");
      }
    }
  } catch (error) {
    await reader?.cancel().catch(() => undefined);
    if (error instanceof MigrationSetStageError) throw error;
    throw unavailable("stream processing failed");
  } finally {
    reader?.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return { bytes, sha256: hashStream.digest("hex") };
}

/**
 * Fetches, SSRF-checks, verifies, and constructs a ValidatedMigrationSet from
 * a SQLiteMigrationSet/1.0.0 spec over an operator-owned AssetSource.
 */
export async function stageMigrationSetFromHttp(
  spec: Document,
  options: StageMigrationSetOptions,
): Promise<ValidatedMigrationSet> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const totalTimeoutMs = options.totalTimeoutMs ?? Math.max(timeoutMs, DEFAULT_TOTAL_TIMEOUT_MS);
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000)
    throw new RangeError("invalid migration staging timeoutMs");
  if (!Number.isSafeInteger(totalTimeoutMs) || totalTimeoutMs < 1 || totalTimeoutMs > 600_000)
    throw new RangeError("invalid migration staging totalTimeoutMs");
  if (!Number.isSafeInteger(maxRedirects) || maxRedirects < 0 || maxRedirects > 5)
    throw new RangeError("invalid migration staging maxRedirects");
  const deadlineAt = Date.now() + totalTimeoutMs;
  const callerSignal = options.signal;
  if (callerSignal?.aborted) throw unavailable("migration staging aborted");

  if (
    !object(spec) ||
    !exact(spec, ["artifact"]) ||
    !object(spec.artifact) ||
    !exact(spec.artifact, ["url", "sha256"]) ||
    typeof spec.artifact.sha256 !== "string" ||
    !hash.test(spec.artifact.sha256)
  )
    throw invalid("invalid migration set spec");
  const manifestUrl = validateStrictHttpsUrl(spec.artifact.url);
  const expectedManifestSha256 = spec.artifact.sha256;

  const manifestResponse = await requestFollowingRedirects(
    options.source,
    manifestUrl,
    timeoutMs,
    deadlineAt,
    maxRedirects,
    callerSignal,
  );
  const { bytes: manifestBytes, sha256: actualManifestSha256 } = await readBoundedResponse(
    manifestResponse,
    MIGRATION_MANIFEST_LIMIT,
    deadlineAt,
    callerSignal,
  );
  if (actualManifestSha256 !== expectedManifestSha256) throw invalid("manifest digest mismatch");

  const parsed = parseJsonNoDuplicates(manifestBytes);
  if (!object(parsed) || !exact(parsed, ["files"]) || !Array.isArray(parsed.files))
    throw invalid("manifest shape");
  if (parsed.files.length > MIGRATION_FILE_COUNT_LIMIT) throw tooLarge("too many migration files");
  if (parsed.files.length < 1) throw invalid("empty migration manifest");

  const declared: { path: string; url: URL; sha256: string }[] = [];
  const seenPaths = new Set<string>();
  for (const raw of parsed.files) {
    if (
      !object(raw) ||
      !exact(raw, ["path", "url", "sha256", "mediaType"]) ||
      !path(raw.path) ||
      seenPaths.has(raw.path) ||
      typeof raw.sha256 !== "string" ||
      !hash.test(raw.sha256) ||
      raw.mediaType !== "application/sql"
    )
      throw invalid("invalid migration entry metadata");
    const entryUrl = validateStrictHttpsUrl(raw.url);
    seenPaths.add(raw.path);
    declared.push({ path: raw.path, url: entryUrl, sha256: raw.sha256 });
  }

  // Pre-admit manifest and every file origin before downloading SQL entries.
  await admitTarget(options.source, manifestUrl);
  for (const entry of declared) await admitTarget(options.source, entry.url);

  const fileBytes = new Map<string, Uint8Array>();
  let totalBytes = 0;
  for (const entry of declared) {
    const remainingTotal = MIGRATION_SET_TOTAL_LIMIT - totalBytes;
    const effectiveLimit = Math.min(MIGRATION_FILE_LIMIT, remainingTotal);
    const response = await requestFollowingRedirects(
      options.source,
      entry.url,
      timeoutMs,
      deadlineAt,
      maxRedirects,
      callerSignal,
    );
    const { bytes, sha256 } = await readBoundedResponse(
      response,
      effectiveLimit,
      deadlineAt,
      callerSignal,
      { validateUtf8NoBom: true },
    );
    if (sha256 !== entry.sha256) throw invalid(`file digest mismatch for ${entry.path}`);
    totalBytes += bytes.byteLength;
    fileBytes.set(entry.path, bytes);
  }

  return ValidatedMigrationSet.verify(manifestBytes, expectedManifestSha256, fileBytes);
}

export class ValidatedMigrationSet {
  readonly manifestSha256: string;
  readonly entries: readonly MigrationEntry[];
  #sql: readonly string[];
  #manifest: Uint8Array;
  #files: readonly Uint8Array[];
  private constructor(
    manifestSha256: string,
    entries: MigrationEntry[],
    sql: string[],
    manifest: Uint8Array,
    files: Uint8Array[],
  ) {
    this.manifestSha256 = manifestSha256;
    this.entries = Object.freeze(entries.map((entry) => Object.freeze({ ...entry })));
    this.#sql = Object.freeze(sql.slice());
    this.#manifest = Uint8Array.from(manifest);
    this.#files = Object.freeze(files.map((file) => Uint8Array.from(file)));
    Object.freeze(this);
  }

  static verify(
    manifestBytes: Uint8Array,
    expectedSha256: string,
    fileBytes: ReadonlyMap<string, Uint8Array>,
  ): ValidatedMigrationSet {
    if (
      !(manifestBytes instanceof Uint8Array) ||
      manifestBytes.length > 1_048_576 ||
      typeof expectedSha256 !== "string" ||
      !hash.test(expectedSha256) ||
      !(fileBytes instanceof Map) ||
      digest(manifestBytes) !== expectedSha256
    )
      throw invalid("manifest bytes or digest");
    const manifest = parseJsonNoDuplicates(manifestBytes);
    if (
      !object(manifest) ||
      !exact(manifest, ["files"]) ||
      !Array.isArray(manifest.files) ||
      manifest.files.length < 1 ||
      manifest.files.length > 512
    )
      throw invalid("manifest shape");
    const entries: MigrationEntry[] = [];
    const sql: string[] = [];
    const files: Uint8Array[] = [];
    const seen = new Set<string>();
    let total = 0;
    for (const raw of manifest.files) {
      if (
        !object(raw) ||
        !exact(raw, ["path", "url", "sha256", "mediaType"]) ||
        !path(raw.path) ||
        !url(raw.url) ||
        typeof raw.sha256 !== "string" ||
        !hash.test(raw.sha256) ||
        raw.mediaType !== "application/sql" ||
        seen.has(raw.path)
      )
        throw invalid("file metadata");
      seen.add(raw.path);
      const bytes = fileBytes.get(raw.path);
      if (!(bytes instanceof Uint8Array) || bytes.length > 16_777_216)
        throw invalid("file missing or too large");
      total += bytes.length;
      if (total > 134_217_728 || digest(bytes) !== raw.sha256)
        throw invalid("file digest or total size");
      if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw invalid("file BOM");
      let text: string;
      try {
        text = utf8.decode(bytes);
      } catch {
        throw invalid("file UTF-8");
      }
      entries.push({ path: raw.path, sha256: raw.sha256 });
      sql.push(text);
      files.push(Uint8Array.from(bytes));
    }
    return new ValidatedMigrationSet(expectedSha256, entries, sql, manifestBytes, files);
  }

  sqlAt(index: number): string {
    const text = this.#sql[index];
    if (text === undefined) throw new RangeError("migration index");
    return text;
  }

  metadata() {
    const files = this.entries.map((entry, i) => {
      const bytes = this.#files[i];
      if (!bytes) throw invalid("missing migration file");
      return { ...entry, mediaType: "application/sql" as const, byteSize: bytes.byteLength };
    });
    return {
      manifestSha256: this.manifestSha256,
      fileCount: files.length,
      totalBytes: files.reduce((sum, file) => sum + file.byteSize, 0),
      files,
    };
  }

  static storagePath(root: string, setUid: string): string {
    if (typeof setUid !== "string" || !setUid) throw new TypeError("invalid migration set UID");
    return join(root, `${createHash("sha256").update(setUid).digest("hex")}.sqlite-set`);
  }

  // An immutable local archive: magic, manifest length, manifest, then ordered
  // length-prefixed file bytes. No URL is fetched during storage or reload.
  store(root: string, setUid: string): void {
    const destination = ValidatedMigrationSet.storagePath(root, setUid);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (existsSync(destination)) {
      const existing = ValidatedMigrationSet.load(root, setUid, this.manifestSha256);
      if (existing.entries.length !== this.entries.length)
        throw invalid("migration set UID conflict");
      return;
    }
    const length =
      12 + this.#manifest.length + this.#files.reduce((sum, file) => sum + 4 + file.length, 0);
    const archive = Buffer.allocUnsafe(length);
    archive.write("TKSQLSET", 0, "ascii");
    archive.writeUInt32BE(this.#manifest.length, 8);
    let offset = 12;
    archive.set(this.#manifest, offset);
    offset += this.#manifest.length;
    for (const file of this.#files) {
      archive.writeUInt32BE(file.length, offset);
      offset += 4;
      archive.set(file, offset);
      offset += file.length;
    }
    const temporary = join(root, `.${randomUUID()}.sqlite-set.tmp`);
    try {
      writeFileSync(temporary, archive, { flag: "wx", mode: 0o600 });
      const fd = openSync(temporary, "r");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      try {
        linkSync(temporary, destination);
      } catch (cause) {
        if (!(cause instanceof Error && "code" in cause && cause.code === "EEXIST")) throw cause;
        ValidatedMigrationSet.load(root, setUid, this.manifestSha256);
        return;
      }
      const dir = openSync(root, "r");
      try {
        fsyncSync(dir);
      } finally {
        closeSync(dir);
      }
    } finally {
      if (existsSync(temporary)) unlinkSync(temporary);
    }
  }

  static load(root: string, setUid: string, expectedSha256: string): ValidatedMigrationSet {
    const storagePath = ValidatedMigrationSet.storagePath(root, setUid);
    if (statSync(storagePath).size > 1_048_576 + 134_217_728 + 512 * 4 + 12)
      throw invalid("migration set archive too large");
    const archive = readFileSync(storagePath);
    if (archive.length < 12 || archive.subarray(0, 8).toString("ascii") !== "TKSQLSET")
      throw invalid("migration set archive header");
    const manifestLength = archive.readUInt32BE(8);
    if (manifestLength > 1_048_576 || 12 + manifestLength > archive.length)
      throw invalid("migration set archive length");
    const manifest = archive.subarray(12, 12 + manifestLength);
    const parsed = parseJsonNoDuplicates(manifest);
    if (!object(parsed) || !Array.isArray(parsed.files) || parsed.files.length > 512)
      throw invalid("migration set archive manifest");
    let offset = 12 + manifestLength;
    const files = new Map<string, Uint8Array>();
    for (const raw of parsed.files) {
      if (!object(raw) || typeof raw.path !== "string" || offset + 4 > archive.length)
        throw invalid("migration set archive file");
      const length = archive.readUInt32BE(offset);
      offset += 4;
      if (length > 16_777_216 || offset + length > archive.length)
        throw invalid("migration set archive file length");
      files.set(raw.path, archive.subarray(offset, offset + length));
      offset += length;
    }
    if (offset !== archive.length) throw invalid("trailing migration set archive bytes");
    return ValidatedMigrationSet.verify(manifest, expectedSha256, files);
  }
}
