import { sha256 } from "@noble/hashes/sha2.js";
import type { Document } from "../core/json.ts";
import { parseStaticAssetManifest, type StaticAssetManifest } from "./static-forms.ts";

export { STATIC_ASSET_BUNDLE_FORM } from "./static-forms.ts";

export const MANIFEST_LIMIT = 1_048_576;
export const FILE_LIMIT = 16_777_216;
export const BUNDLE_LIMIT = 134_217_728;
export const FILE_COUNT_LIMIT = 512;
const SHA256_RE = /^[0-9a-f]{64}$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const REQUEST_HEADERS = { "Accept-Encoding": "identity" } as const;
const REQUEST_TIMEOUT_MS = 30_000;

export type AssetErrorCode =
  | "artifact_unavailable"
  | "artifact_invalid"
  | "artifact_too_large"
  | "backend_unavailable";
export class AssetBundleError extends Error {
  constructor(readonly code: AssetErrorCode) {
    super(code);
    this.name = "AssetBundleError";
  }
}

export type AssetOriginKind = "public" | "private";

/** Operator-owned admission and transport. Implementations must pin/check the actual connection IP. */
export interface AssetSource {
  admit(url: URL): Promise<AssetOriginKind>;
  request(
    url: URL,
    init: {
      redirect: "manual";
      credentials: "omit";
      referrer: "";
      headers: typeof REQUEST_HEADERS;
      signal: AbortSignal;
    },
  ): Promise<Response>;
}

export interface AssetBlobSink {
  write(chunk: Uint8Array): Promise<void>;
  commit(sha256: string): Promise<void>;
  abort(): Promise<void>;
}
export interface AssetBundleTransaction {
  beginBlob(): Promise<AssetBlobSink>;
  commit(manifest: VerifiedAssetManifest): Promise<void>;
  abort(): Promise<void>;
}
/** Storage stages bytes privately and publishes all content-addressed blobs in commit(). */
export interface AssetBundleStorage {
  beginBundle(): Promise<AssetBundleTransaction>;
  openBlob(sha256: string, manifestSha256?: string): Promise<ReadableStream<Uint8Array> | null>;
  /** Recheck the original manifest, file mapping, sizes and content digests
   * from storage on each call. Return null for authoritative absence. A
   * metadata-only cache must omit this capability. */
  openManifest?(sha256: string): Promise<VerifiedAssetManifest | null>;
}

export type VerifiedAssetFile = Readonly<{
  path: string;
  sha256: string;
  mediaType: string;
  byteSize: number;
}>;
/** Returned only after all bytes have been digested and the storage transaction commits. */
export type VerifiedAssetManifest = Readonly<{
  manifestSha256: string;
  fileCount: number;
  totalBytes: number;
  entrypoint?: string;
  files: readonly VerifiedAssetFile[];
}>;
export type DeclaredFile = StaticAssetManifest["files"][number];
function invalid(): never {
  throw new AssetBundleError("artifact_invalid");
}
function unavailable(): never {
  throw new AssetBundleError("artifact_unavailable");
}
function tooLarge(): never {
  throw new AssetBundleError("artifact_too_large");
}
function backendUnavailable(): never {
  throw new AssetBundleError("backend_unavailable");
}
function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && keys.every((key) => expected.includes(key));
}

function validateHttpsUrl(value: unknown, limit = 8192): URL {
  if (typeof value !== "string" || value.length > limit || !/^[\x21-\x7e]+$/.test(value)) invalid();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return invalid();
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    value.includes("?") ||
    value.includes("#") ||
    url.search !== "" ||
    url.hash !== "" ||
    url.port !== "" ||
    url.hostname === "" ||
    url.hostname !== url.hostname.toLowerCase() ||
    url.hostname.endsWith(".") ||
    url.href !== value
  )
    invalid();
  return url;
}

function validateRedirectUrl(value: string, base: URL): URL {
  if (!/^[\x21-\x7e]+$/.test(value)) unavailable();
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    return unavailable();
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    url.hostname.endsWith(".") ||
    url.hostname !== url.hostname.toLowerCase()
  )
    unavailable();
  return url;
}

export function validateSpec(spec: Document): { url: URL; expectedSha256: string } {
  if (
    !hasExactKeys(spec, ["artifact"]) ||
    !isObject(spec.artifact) ||
    !hasExactKeys(spec.artifact, ["url", "sha256"])
  )
    invalid();
  const url = validateHttpsUrl(spec.artifact.url);
  if (typeof spec.artifact.sha256 !== "string" || !SHA256_RE.test(spec.artifact.sha256)) invalid();
  return { url, expectedSha256: spec.artifact.sha256 };
}

function digestHex(bytes: Uint8Array): string {
  return Array.from(sha256(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function requestFollowingRedirects(source: AssetSource, start: URL): Promise<Response> {
  let url = start;
  let originKind: AssetOriginKind;
  try {
    originKind = await source.admit(new URL(url.href));
  } catch {
    return unavailable();
  }
  for (let redirects = 0; ; redirects++) {
    let response: Response;
    try {
      response = await source.request(new URL(url.href), {
        redirect: "manual",
        credentials: "omit",
        referrer: "",
        headers: { ...REQUEST_HEADERS },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      return unavailable();
    }
    if (response.redirected) {
      await response.body?.cancel().catch(() => undefined);
      return unavailable();
    }
    if (response.url) {
      let responseUrl: string;
      try {
        responseUrl = new URL(response.url).href;
      } catch {
        await response.body?.cancel().catch(() => undefined);
        return unavailable();
      }
      if (responseUrl !== url.href) {
        await response.body?.cancel().catch(() => undefined);
        return unavailable();
      }
    }
    if (!REDIRECT_STATUSES.has(response.status)) {
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => undefined);
        return unavailable();
      }
      const encoding = response.headers.get("content-encoding");
      if (encoding !== null && encoding.trim().toLowerCase() !== "identity") {
        await response.body?.cancel().catch(() => undefined);
        return invalid();
      }
      return response;
    }
    await response.body?.cancel().catch(() => undefined);
    if (redirects >= 5) return unavailable();
    const location = response.headers.get("location");
    if (!location) return unavailable();
    const next = validateRedirectUrl(location, url);
    const sameOrigin = next.origin === url.origin;
    let nextKind: AssetOriginKind;
    try {
      nextKind = await source.admit(new URL(next.href));
    } catch {
      return unavailable();
    }
    if ((originKind === "private" || nextKind === "private") && !sameOrigin) return unavailable();
    url = next;
    originKind = nextKind;
  }
}

async function bytesFromResponse(response: Response, maximum: number): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximum) {
        await reader.cancel();
        tooLarge();
      }
      parts.push(value);
    }
  } catch (error) {
    if (error instanceof AssetBundleError) throw error;
    unavailable();
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

async function streamIntoBlob(
  response: Response,
  maximum: number,
  sink: AssetBlobSink,
  textFile = false,
): Promise<{ digest: string; byteSize: number }> {
  const hash = sha256.create();
  let byteSize = 0;
  const decoder = textFile ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }) : null;
  const firstBytes: number[] = [];
  const reader = response.body?.getReader();
  try {
    if (reader) {
      while (true) {
        let next: Awaited<ReturnType<typeof reader.read>>;
        try {
          next = await reader.read();
        } catch {
          return unavailable();
        }
        if (next.done) break;
        const value = next.value;
        byteSize += value.byteLength;
        if (byteSize > maximum) tooLarge();
        if (decoder) {
          for (const byte of value) {
            if (firstBytes.length < 3) firstBytes.push(byte);
            else break;
          }
          try {
            decoder.decode(value, { stream: true });
          } catch {
            invalid();
          }
        }
        hash.update(value);
        try {
          await sink.write(value);
        } catch {
          return backendUnavailable();
        }
      }
    }
    if (decoder) {
      if (firstBytes[0] === 0xef && firstBytes[1] === 0xbb && firstBytes[2] === 0xbf) invalid();
      try {
        decoder.decode();
      } catch {
        invalid();
      }
    }
    return {
      digest: Array.from(hash.digest(), (byte) => byte.toString(16).padStart(2, "0")).join(""),
      byteSize,
    };
  } catch (error) {
    await reader?.cancel().catch(() => undefined);
    if (error instanceof AssetBundleError) throw error;
    return unavailable();
  } finally {
    reader?.releaseLock();
  }
}

async function stageBytes(
  transaction: AssetBundleTransaction,
  bytes: Uint8Array,
  expectedDigest: string,
  limit: number,
): Promise<void> {
  if (bytes.byteLength > limit) tooLarge();
  const sink = await transaction.beginBlob();
  try {
    await sink.write(bytes);
    if (digestHex(bytes) !== expectedDigest) invalid();
    await sink.commit(expectedDigest);
  } catch (error) {
    await sink.abort().catch(() => undefined);
    throw error;
  }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/** Fetches, verifies, and transactionally stores a StaticAssetBundle without ambient networking. */
export async function stageAssetBundle(
  spec: Document,
  deps: { source: AssetSource; storage: AssetBundleStorage },
): Promise<VerifiedAssetManifest> {
  return stageBundle(spec, deps, parseStaticAssetManifest);
}

/** Shared byte transport for distinct frozen bundle manifest schemas. */
export async function stageBundle<T extends { files: DeclaredFile[]; entrypoint?: string }>(
  spec: Document,
  deps: { source: AssetSource; storage: AssetBundleStorage },
  parseManifest: (input: Uint8Array) => T,
): Promise<VerifiedAssetManifest> {
  const { url: manifestUrl, expectedSha256 } = validateSpec(spec);
  const manifestResponse = await requestFollowingRedirects(deps.source, manifestUrl);
  const manifestBytes = await bytesFromResponse(manifestResponse, MANIFEST_LIMIT);
  const manifestSha256 = digestHex(manifestBytes);
  if (manifestSha256 !== expectedSha256) invalid();
  let parsedManifest: T;
  try {
    parsedManifest = parseManifest(manifestBytes);
  } catch {
    return invalid();
  }
  const declaredFiles: DeclaredFile[] = parsedManifest.files.map((file) => ({
    ...file,
    url: validateHttpsUrl(file.url).href,
  }));
  try {
    await deps.source.admit(new URL(manifestUrl.href));
    for (const file of declaredFiles) {
      const url = validateHttpsUrl(file.url);
      await deps.source.admit(new URL(url.href));
    }
  } catch {
    return unavailable();
  }
  const transaction = await deps.storage.beginBundle().catch(() => backendUnavailable());
  const files: VerifiedAssetFile[] = [];
  let totalBytes = 0;
  try {
    await stageBytes(transaction, manifestBytes, manifestSha256, MANIFEST_LIMIT);
    for (const declared of declaredFiles) {
      const response = await requestFollowingRedirects(deps.source, validateHttpsUrl(declared.url));
      const sink = await transaction.beginBlob().catch(() => backendUnavailable());
      const result = await streamIntoBlob(
        response,
        FILE_LIMIT,
        sink,
        parsedManifest.entrypoint !== undefined &&
          (declared.mediaType === "application/javascript+module" ||
            declared.mediaType === "text/plain"),
      );
      if (result.digest !== declared.sha256) {
        await sink.abort().catch(() => undefined);
        invalid();
      }
      if (totalBytes + result.byteSize > BUNDLE_LIMIT) {
        await sink.abort().catch(() => undefined);
        tooLarge();
      }
      totalBytes += result.byteSize;
      await sink.commit(declared.sha256).catch(() => backendUnavailable());
      files.push({
        path: declared.path,
        sha256: declared.sha256,
        mediaType: declared.mediaType,
        byteSize: result.byteSize,
      });
    }
    const manifest: VerifiedAssetManifest = deepFreeze({
      manifestSha256,
      fileCount: files.length,
      totalBytes,
      ...(parsedManifest.entrypoint === undefined ? {} : { entrypoint: parsedManifest.entrypoint }),
      files,
    });
    await transaction.commit(manifest).catch(() => backendUnavailable());
    return manifest;
  } catch (error) {
    await transaction.abort().catch(() => undefined);
    if (error instanceof AssetBundleError) throw error;
    backendUnavailable();
  }
}

export type NotFoundHandling = "none" | "single_page_application";
/** Only a completed handler invocation may trigger Worker-first asset fallback.
 * The operator carries this result outside the HTTP response. */
export type FetchOutcome = Readonly<{
  origin: "worker" | "operator";
  response: Response;
}>;
export function fetchOutcome(result: Response | FetchOutcome): FetchOutcome {
  if (result instanceof Response) return { origin: "worker", response: result };
  const { origin, response } = result;
  if ((origin !== "worker" && origin !== "operator") || !(response instanceof Response))
    throw new TypeError("Invalid dispatch result");
  return { origin, response };
}
export type AssetDispatchOptions = {
  runWorkerFirst: boolean;
  notFoundHandling: NotFoundHandling;
  fetchHandler?: (request: Request) => Promise<Response | FetchOutcome> | Response | FetchOutcome;
  /** Wrap one selected asset only when no Worker was already invoked. */
  deliverAsset?: (serve: () => Promise<Response>) => Promise<Response>;
};

function lookupPath(pathname: string): { path: string; valid: boolean } {
  if (!pathname.startsWith("/")) return { path: "", valid: false };
  if (pathname === "/") return { path: "index.html", valid: true };
  const encoded = pathname.slice(1).split("/");
  const trailingSlash = encoded.at(-1) === "";
  if (trailingSlash) encoded.pop();
  if (encoded.some((segment) => segment === "")) return { path: "", valid: false };
  const decoded: string[] = [];
  for (const segment of encoded) {
    let value: string;
    try {
      value = decodeURIComponent(segment);
    } catch {
      return { path: "", valid: false };
    }
    if (
      value.includes("/") ||
      value.includes("\\") ||
      hasControl(value) ||
      value === "." ||
      value === ".."
    )
      return { path: "", valid: false };
    decoded.push(value);
  }
  if (trailingSlash) decoded.push("index.html");
  return { path: decoded.join("/"), valid: true };
}

export type AssetLookup = Readonly<{
  path: string;
  valid: boolean;
  file: VerifiedAssetFile | null;
}>;

/** Resolves one percent-encoded URL pathname without normalization or network access. */
export function lookupAsset(pathname: string, manifest: VerifiedAssetManifest): AssetLookup {
  const key = lookupPath(pathname);
  return {
    path: key.path,
    valid: key.valid,
    file: key.valid ? (manifest.files.find((item) => item.path === key.path) ?? null) : null,
  };
}

export function rawPathname(url: string): string {
  const match = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*(\/[^?#]*)?/.exec(url);
  return match?.[1] || "/";
}

function hasControl(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function assetEtag(digest: string): string {
  return `"${digest}"`;
}

function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === "*") return true;
  let index = 0;
  while (index < trimmed.length) {
    while (index < trimmed.length && (trimmed[index] === " " || trimmed[index] === "\t")) index++;
    if (index >= trimmed.length) break;
    if (trimmed[index] === ",") {
      index++;
      continue;
    }
    const elementStart = index;
    if (trimmed.startsWith("W/", index)) index += 2;
    if (trimmed[index] !== '"') {
      const nextComma = trimmed.indexOf(",", elementStart);
      if (nextComma === -1) break;
      index = nextComma + 1;
      continue;
    }
    const close = trimmed.indexOf('"', index + 1);
    if (close === -1) break;
    const candidate = trimmed.slice(index, close + 1);
    index = close + 1;
    while (index < trimmed.length && (trimmed[index] === " " || trimmed[index] === "\t")) index++;
    if (index < trimmed.length && trimmed[index] !== ",") {
      const nextComma = trimmed.indexOf(",", index);
      if (nextComma === -1) break;
      index = nextComma + 1;
      continue;
    }
    if (candidate === etag) return true;
    if (index < trimmed.length && trimmed[index] === ",") index++;
  }
  return false;
}

function assetResponse(file: VerifiedAssetFile, body: ReadableStream<Uint8Array> | null): Response {
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": file.mediaType,
      "Content-Length": String(file.byteSize),
      ETag: assetEtag(file.sha256),
    },
  });
}

async function findAsset(
  path: string,
  manifest: VerifiedAssetManifest,
  storage: AssetBundleStorage,
  head: boolean,
  request: Pick<Request, "headers">,
  deliver?: AssetDispatchOptions["deliverAsset"],
): Promise<Response | null> {
  const file = manifest.files.find((item) => item.path === path);
  if (!file) return null;
  const serve = () =>
    serveStaticAsset({ file, manifestSha256: manifest.manifestSha256 }, storage, head, request);
  return deliver ? deliver(serve) : serve();
}

/** Private routing result for one request. No bundle inventory or body crosses the selector. */
export type StaticSelection = Readonly<{ manifestSha256: string; file: VerifiedAssetFile }>;
export async function serveStaticAsset(
  { file, manifestSha256 }: StaticSelection,
  storage: AssetBundleStorage,
  head: boolean,
  request?: Pick<Request, "headers"> | string | null,
): Promise<Response> {
  const etag = assetEtag(file.sha256);
  const ifNoneMatch =
    typeof request === "string" ? request : (request?.headers?.get("if-none-match") ?? null);
  if (matchesIfNoneMatch(ifNoneMatch, etag)) {
    return new Response(null, { status: 304, headers: { ETag: etag } });
  }
  if (head) return assetResponse(file, null);
  let body: ReadableStream<Uint8Array> | null;
  try {
    body = await storage.openBlob(file.sha256, manifestSha256);
  } catch {
    return backendUnavailable();
  }
  if (body === null) return backendUnavailable();
  return assetResponse(file, body);
}

/** Applies WorkerVersion §5 lookup, GET/HEAD, worker ordering, and SPA fallback rules. */
export async function dispatchAssetRequest(
  request: Request,
  manifest: VerifiedAssetManifest,
  storage: AssetBundleStorage,
  options: AssetDispatchOptions,
): Promise<Response> {
  const fetchHandler = options.fetchHandler;
  if (options.runWorkerFirst && !fetchHandler)
    throw new TypeError("runWorkerFirst requires a fetch handler");
  if (
    options.notFoundHandling === "single_page_application" &&
    !manifest.files.some((item) => item.path === "index.html")
  )
    throw new TypeError("SPA asset bundle requires index.html");
  const run = async () => (fetchHandler ? fetchOutcome(await fetchHandler(request)) : null);
  const miss = () => new Response(null, { status: 404 });
  if (request.method !== "GET" && request.method !== "HEAD")
    return (await run())?.response ?? miss();
  const first = options.runWorkerFirst ? await run() : null;
  if (first && (first.origin !== "worker" || first.response.status !== 404)) return first.response;
  const workerResponse = first?.response;
  const key = lookupPath(rawPathname(request.url));
  // A Worker-first 404 and its asset fallback are a single accepted HTTP
  // request, and the Worker dispatch already owns that request's measurement.
  const deliver = workerResponse ? undefined : options.deliverAsset;
  let response = key.valid
    ? await findAsset(key.path, manifest, storage, request.method === "HEAD", request, deliver)
    : null;
  if (!response && key.valid && options.notFoundHandling === "single_page_application")
    response = await findAsset(
      "index.html",
      manifest,
      storage,
      request.method === "HEAD",
      request,
      deliver,
    );
  if (response) {
    // An unused streaming 404 must not keep its execution context alive.
    // A cancellation handshake with a remote Worker must not block the asset.
    if (workerResponse?.body) void workerResponse.body.cancel().catch(() => {});
    return response;
  }
  return workerResponse ?? (await run())?.response ?? miss();
}
