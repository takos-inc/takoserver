import {
  createV2HeldArtifactSource,
  readV2BoundedArtifactBytes,
  V2_ARTIFACT_SOURCE_MAX_BYTES,
  type V2ArtifactSource,
  V2ArtifactSourceError,
  type V2HeldArtifactSourceOptions,
} from "./artifact-source.ts";
import { isArtifactUrl } from "./artifact-validation.ts";

const SHA256 = /^[0-9a-f]{64}$/u;
// Keep the whole per-pass acquisition budget strictly below Workers' 18s
// cooperative wall-clock yield budget, with each single attempt <= 10s.
const DEFAULT_TIMEOUT_MILLISECONDS = 15_000;
const DEFAULT_ATTEMPT_TIMEOUT_MILLISECONDS = 8_000;
const MAX_TIMEOUT_MILLISECONDS = 120_000;
const DEFAULT_MAX_RETRIES = 3;
const MAX_RETRIES_LIMIT = 5;
const DEFAULT_BASE_BACKOFF_MILLISECONDS = 250;
const MAX_BACKOFF_MILLISECONDS = 2_000;
const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const NONPUBLIC_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".lan",
  ".home.arpa",
  ".test",
  ".invalid",
  ".example",
];

/**
 * Trusted operator capability: its connection path must enforce public-only DNS
 * and IP resolution, including DNS rebinding. URL validation here cannot do so.
 * It must honor the Request's manual redirect and abort signal.
 */
export type V2PublicOnlyArtifactFetch = (request: Request) => Promise<Response>;

export interface V2PublicHttpsArtifactSourceOptions {
  readonly fetchPublic: V2PublicOnlyArtifactFetch;
  /** Total per-pass acquisition budget across initial attempt and transient retries. */
  readonly timeoutMilliseconds?: number;
  /** Single-attempt fetch deadline (clamped to timeoutMilliseconds by default). */
  readonly attemptTimeoutMilliseconds?: number;
  /** Maximum transient retries inside one pass (0..5; default 3). */
  readonly maxRetries?: number;
  /** Base exponential backoff in milliseconds before jitter (default 250). */
  readonly baseBackoffMilliseconds?: number;
  /** Optional deterministic seams for testing. */
  readonly now?: () => number;
  readonly random?: () => number;
  readonly sleep?: (milliseconds: number) => Promise<void>;
}

function publicArtifactUrl(value: unknown): value is string {
  if (!isArtifactUrl(value)) return false;
  try {
    const url = new URL(value);
    const host = url.hostname;
    return (
      url.href === value &&
      url.port === "" &&
      host.includes(".") &&
      !host.startsWith("[") &&
      !host.endsWith(".") &&
      !/^[0-9.]+$/u.test(host) &&
      !NONPUBLIC_SUFFIXES.some((suffix) => host.endsWith(suffix))
    );
  } catch {
    return false;
  }
}

function discard(body: ReadableStream<Uint8Array> | null): void {
  try {
    if (body) void body.cancel().catch(() => undefined);
  } catch {
    // Cleanup must not expose a transport response or replace the safe error.
  }
}

const MAX_ERROR_CAUSE_HOPS = 6;
const PERMANENT_TLS_CERT_CODES = new Set([
  "CERT_HAS_EXPIRED",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);
const PERMANENT_TLS_CERT_MESSAGE =
  /\b(?:CERT_HAS_EXPIRED|UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|ERR_TLS_CERT_ALTNAME_INVALID)\b/u;

function isPermanentTransportRefusal(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (
    let hop = 0;
    hop <= MAX_ERROR_CAUSE_HOPS && current !== undefined && current !== null;
    hop += 1
  ) {
    if (typeof current === "object") {
      if (seen.has(current)) break;
      seen.add(current);
      if ("code" in current) {
        const code = (current as { code?: unknown }).code;
        if (typeof code === "string" && PERMANENT_TLS_CERT_CODES.has(code)) {
          return true;
        }
      }
    }
    if (current instanceof Error) {
      if (
        /^public artifact (?:request|DNS|protocol upgrade) refused$/u.test(current.message) ||
        PERMANENT_TLS_CERT_MESSAGE.test(current.message)
      ) {
        return true;
      }
      current = current.cause;
    } else if (typeof current === "object" && "cause" in current) {
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return false;
}

function parseRetryAfterMilliseconds(header: string | null, nowMs: number): number | undefined {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return undefined;
  // Reject signed/negative numeric strings before Date.parse so values like "-5"
  // fall back to jittered backoff rather than parsing as an old date (0ms).
  if (/^[+-]\d+(?:\.\d+)?$/u.test(trimmed)) return undefined;
  if (/^\d+$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1_000 : undefined;
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isFinite(parsedDate)) return undefined;
  return Math.max(0, parsedDate - nowMs);
}

function jitteredBackoffMilliseconds(
  attempt: number,
  baseBackoffMilliseconds: number,
  random: () => number,
): number {
  const cap = Math.min(MAX_BACKOFF_MILLISECONDS, baseBackoffMilliseconds * 2 ** attempt);
  if (cap <= 0) return 0;
  const sample = random();
  const unit = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 0.5;
  return Math.floor(cap * (0.5 + 0.5 * unit));
}

function defaultSleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Anonymous public HTTPS acquisition; never selects global fetch by default.
 * This mode has no per-URL principal/Space grant: the accepted Host Operation
 * must already authorize its caller, and only code-selected policy enables it.
 * Private publisher credentials are not present in the Form or source port.
 */
export function createV2PublicHttpsArtifactSource(
  options: V2PublicHttpsArtifactSourceOptions,
): V2ArtifactSource {
  if (!options || typeof options.fetchPublic !== "function")
    throw new TypeError("public-only artifact transport is required");
  const fetchPublic = options.fetchPublic;
  const timeoutMilliseconds = options.timeoutMilliseconds ?? DEFAULT_TIMEOUT_MILLISECONDS;
  if (
    !Number.isSafeInteger(timeoutMilliseconds) ||
    timeoutMilliseconds <= 0 ||
    timeoutMilliseconds > MAX_TIMEOUT_MILLISECONDS
  )
    throw new TypeError("invalid public artifact source timeout");
  const attemptTimeoutMilliseconds =
    options.attemptTimeoutMilliseconds ??
    Math.min(DEFAULT_ATTEMPT_TIMEOUT_MILLISECONDS, timeoutMilliseconds);
  if (
    !Number.isSafeInteger(attemptTimeoutMilliseconds) ||
    attemptTimeoutMilliseconds <= 0 ||
    attemptTimeoutMilliseconds > timeoutMilliseconds
  )
    throw new TypeError("invalid public artifact source attempt timeout");
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0 || maxRetries > MAX_RETRIES_LIMIT)
    throw new TypeError("invalid public artifact source maxRetries");
  const baseBackoffMilliseconds =
    options.baseBackoffMilliseconds ?? DEFAULT_BASE_BACKOFF_MILLISECONDS;
  if (
    !Number.isSafeInteger(baseBackoffMilliseconds) ||
    baseBackoffMilliseconds < 0 ||
    baseBackoffMilliseconds > MAX_TIMEOUT_MILLISECONDS
  )
    throw new TypeError("invalid public artifact source backoff");
  const now = options.now ?? (() => Date.now());
  const random = options.random ?? (() => Math.random());
  const sleep = options.sleep ?? defaultSleep;

  return {
    async read(input): Promise<Uint8Array> {
      if (
        !input ||
        typeof input.principal !== "string" ||
        input.principal.length === 0 ||
        typeof input.space !== "string" ||
        input.space.length === 0 ||
        !publicArtifactUrl(input.url) ||
        typeof input.sha256 !== "string" ||
        !SHA256.test(input.sha256) ||
        !Number.isSafeInteger(input.maxBytes) ||
        input.maxBytes < 0 ||
        input.maxBytes > V2_ARTIFACT_SOURCE_MAX_BYTES
      )
        throw new V2ArtifactSourceError("unavailable", { retryable: false });

      const url = input.url;
      const sha256 = input.sha256;
      const maxBytes = input.maxBytes;
      const effectivePassBudgetMs =
        typeof input.timeoutMilliseconds === "number" &&
        Number.isSafeInteger(input.timeoutMilliseconds) &&
        input.timeoutMilliseconds > 0
          ? Math.min(timeoutMilliseconds, input.timeoutMilliseconds)
          : timeoutMilliseconds;
      const passDeadline = now() + effectivePassBudgetMs;
      let lastError: V2ArtifactSourceError | undefined;

      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        const remainingBefore = passDeadline - now();
        if (remainingBefore <= 0) {
          throw lastError ?? new V2ArtifactSourceError("timeout");
        }
        const perAttemptTimeout = Math.min(attemptTimeoutMilliseconds, remainingBefore);
        const abort = new AbortController();
        let retryAfterMs: number | undefined;
        try {
          return await readV2BoundedArtifactBytes({
            open: async () => {
              // Keep anonymous Fetch semantics for runtimes which support credentials;
              // Workers' RequestInit is narrower and has no cookie-jar option.
              const headers = new Headers();
              headers.set("accept-encoding", "identity");
              const anonymousRequest = {
                method: "GET",
                headers,
                credentials: "omit" as const,
                redirect: "manual" as const,
                signal: abort.signal,
              };
              const request = new Request(url, anonymousRequest);
              let response: Response;
              try {
                response = await fetchPublic(request);
              } catch (error) {
                if (error instanceof V2ArtifactSourceError) throw error;
                if (isPermanentTransportRefusal(error)) {
                  throw new V2ArtifactSourceError("unavailable", { retryable: false });
                }
                throw new V2ArtifactSourceError("unavailable", { retryable: true });
              }
              // Security refusals (redirects / mutated response URL) are permanent
              // with zero retries regardless of HTTP status.
              if (response.redirected || (response.url !== "" && response.url !== url)) {
                discard(response.body);
                throw new V2ArtifactSourceError("unavailable", { retryable: false });
              }
              if (RETRYABLE_HTTP_STATUSES.has(response.status)) {
                retryAfterMs = parseRetryAfterMilliseconds(
                  response.headers.get("retry-after"),
                  now(),
                );
                discard(response.body);
                throw new V2ArtifactSourceError("unavailable", { retryable: true });
              }
              const encoding = response.headers.get("content-encoding");
              if (
                response.status !== 200 ||
                (encoding !== null && encoding.trim().toLowerCase() !== "identity") ||
                !response.body
              ) {
                discard(response.body);
                throw new V2ArtifactSourceError("unavailable", { retryable: false });
              }
              return { body: response.body };
            },
            expectedSha256: sha256,
            maxBytes,
            timeoutMilliseconds: perAttemptTimeout,
            onTimeout: () => abort.abort(),
            retryableTransportErrors: true,
          });
        } catch (error) {
          if (!(error instanceof V2ArtifactSourceError)) {
            throw new V2ArtifactSourceError("unavailable", { retryable: false });
          }
          // Non-retryable failures (400/401/403/404/410, redirects, SSRF/DNS refusal,
          // too_large, integrity_failure) MUST terminate immediately with zero retries.
          if (!error.retryable || attempt >= maxRetries) {
            throw error;
          }
          lastError = error;
          const remainingAfter = passDeadline - now();
          if (remainingAfter <= 0) {
            throw error;
          }
          const delayMs =
            retryAfterMs !== undefined
              ? retryAfterMs
              : jitteredBackoffMilliseconds(attempt, baseBackoffMilliseconds, random);
          if (delayMs >= remainingAfter) {
            throw error;
          }
          if (delayMs > 0) {
            await sleep(delayMs);
          }
          if (passDeadline - now() <= 0) {
            throw error;
          }
        }
      }

      throw lastError ?? new V2ArtifactSourceError("timeout");
    },
  };
}

/** Held URL ownership is exclusive, including wrong digests and denied grants. */
export function createV2HeldOrPublicArtifactSource(
  options: V2HeldArtifactSourceOptions & V2PublicHttpsArtifactSourceOptions,
): V2ArtifactSource {
  const entries = [...options.entries];
  const held = createV2HeldArtifactSource({
    objects: options.objects,
    entries,
    ...(options.timeoutMilliseconds === undefined
      ? {}
      : { timeoutMilliseconds: options.timeoutMilliseconds }),
  });
  const heldUrls = new Set(entries.map((entry) => entry.url));
  const publicHttps = createV2PublicHttpsArtifactSource(options);
  return {
    read: (input) => (heldUrls.has(input.url) ? held.read(input) : publicHttps.read(input)),
  };
}
