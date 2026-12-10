import type { Clock } from "./ports.ts";

/**
 * Lightweight request rate limiter supporting Cloudflare's native Rate Limit
 * binding when injected, with a bounded per-isolate fixed-window fallback.
 */

export interface CloudflareRateLimitBinding {
  limit(options: { readonly key: string }): Promise<{ readonly success: boolean }>;
}

export type RateLimitBucket = "auth" | "login" | "org_write" | "v1_write";

export interface RateLimitRule {
  readonly maxRequests: number;
  readonly windowSeconds: number;
}

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly retryAfterSeconds: number;
  readonly bucket: RateLimitBucket;
}

export interface RequestRateLimiter {
  check(request: Request, url: URL): Promise<RateLimitDecision | null>;
}

export interface CreateRequestRateLimiterOptions {
  readonly clock?: Clock;
  /** Optional Cloudflare Rate Limiter bindings per bucket. */
  readonly bindings?: Readonly<Partial<Record<RateLimitBucket, CloudflareRateLimitBinding>>>;
  /** Optional overrides for per-isolate fallback budgets. */
  readonly rules?: Readonly<Partial<Record<RateLimitBucket, RateLimitRule>>>;
  /** Maximum tracked keys per isolate before evicting oldest entries. */
  readonly maxTrackedKeys?: number;
  /** Custom Takoform v1 base path (default `/takoform/v1`). */
  readonly v1BasePath?: string;
}

const DEFAULT_RULES: Readonly<Record<RateLimitBucket, RateLimitRule>> = {
  auth: { maxRequests: 30, windowSeconds: 60 },
  login: { maxRequests: 60, windowSeconds: 60 },
  org_write: { maxRequests: 30, windowSeconds: 60 },
  v1_write: { maxRequests: 120, windowSeconds: 60 },
};

const DEFAULT_MAX_TRACKED_KEYS = 4_096;

interface WindowCounter {
  expiresAtMs: number;
  count: number;
}

export function classifyRateLimitBucket(
  method: string,
  pathname: string,
  v1BasePath = "/takoform/v1",
): RateLimitBucket | null {
  if (pathname.startsWith("/auth/google/") || pathname.startsWith("/auth/github/")) {
    return "auth";
  }
  const normalizedBase = v1BasePath.endsWith("/") ? v1BasePath.slice(0, -1) : v1BasePath;
  if (pathname.startsWith(`${normalizedBase}/login/`)) {
    return "login";
  }
  if (method === "POST") {
    if (
      pathname === "/v1/orgs" ||
      pathname === "/v1/organizations" ||
      pathname === "/v1/organizations/personal" ||
      /^\/v1\/(?:orgs|organizations)\/[^/]+\/api-keys$/u.test(pathname)
    ) {
      return "org_write";
    }
    if (pathname === `${normalizedBase}/allowances` || pathname === `${normalizedBase}/resources`) {
      return "v1_write";
    }
  }
  return null;
}

function clientIdentifier(request: Request): string {
  const cfIp = request.headers.get("cf-connecting-ip")?.trim();
  if (cfIp && cfIp.length <= 128) return `ip:${cfIp}`;
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",", 1)[0]?.trim();
    if (first && first.length <= 128) return `ip:${first}`;
  }
  return "ip:anonymous";
}

export function createRequestRateLimiter(
  options: CreateRequestRateLimiterOptions = {},
): RequestRateLimiter {
  const clock = options.clock ?? (() => new Date());
  const bindings = options.bindings ?? {};
  const rules: Record<RateLimitBucket, RateLimitRule> = {
    auth: options.rules?.auth ?? DEFAULT_RULES.auth,
    login: options.rules?.login ?? DEFAULT_RULES.login,
    org_write: options.rules?.org_write ?? DEFAULT_RULES.org_write,
    v1_write: options.rules?.v1_write ?? DEFAULT_RULES.v1_write,
  };
  const maxTrackedKeys = Math.max(64, options.maxTrackedKeys ?? DEFAULT_MAX_TRACKED_KEYS);
  const v1BasePath = options.v1BasePath ?? "/takoform/v1";
  const counters = new Map<string, WindowCounter>();

  function evictIfFull(nowMs: number): void {
    if (counters.size < maxTrackedKeys) return;
    for (const [key, entry] of counters) {
      if (nowMs >= entry.expiresAtMs) {
        counters.delete(key);
        if (counters.size < maxTrackedKeys) return;
      }
    }
    // Map preserves insertion order; drop oldest entry if still at capacity.
    const oldest = counters.keys().next().value;
    if (oldest !== undefined) counters.delete(oldest);
  }

  return {
    async check(request: Request, url: URL): Promise<RateLimitDecision | null> {
      const bucket = classifyRateLimitBucket(request.method, url.pathname, v1BasePath);
      if (!bucket) return null;
      const rule = rules[bucket];
      if (rule.maxRequests <= 0 || rule.windowSeconds <= 0) return null;
      const key = `${bucket}:${clientIdentifier(request)}`;

      const binding = bindings[bucket];
      if (binding) {
        try {
          const result = await binding.limit({ key });
          return {
            allowed: result.success,
            retryAfterSeconds: rule.windowSeconds,
            bucket,
          };
        } catch (error) {
          const errorName = error instanceof Error ? error.name : typeof error;
          console.warn(
            JSON.stringify({
              event: "takoserver.rate_limit.binding_failed",
              bucket,
              errorName,
            }),
          );
        }
      }

      const nowMs = clock().getTime();
      const windowMs = rule.windowSeconds * 1_000;
      const existing = counters.get(key);
      if (!existing || nowMs >= existing.expiresAtMs) {
        if (!existing) evictIfFull(nowMs);
        counters.set(key, { expiresAtMs: nowMs + windowMs, count: 1 });
        return { allowed: true, retryAfterSeconds: rule.windowSeconds, bucket };
      }
      if (existing.count >= rule.maxRequests) {
        const remainingMs = Math.max(1_000, existing.expiresAtMs - nowMs);
        return {
          allowed: false,
          retryAfterSeconds: Math.ceil(remainingMs / 1_000),
          bucket,
        };
      }
      existing.count += 1;
      return { allowed: true, retryAfterSeconds: rule.windowSeconds, bucket };
    },
  };
}
