/**
 * Email canonicalization for verified-email identity convergence and
 * free-tier Sybil deduplication.
 *
 * Raw user emails remain untouched for display and record storage; this module
 * computes only the canonical lookup/deduplication identity.
 */

const SYNTHETIC_OR_NOREPLY_SUFFIXES = ["@invalid.local", "@users.noreply.github.com"] as const;

export function isSyntheticOrNoreplyEmail(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  if (normalized.length === 0) return true;
  return SYNTHETIC_OR_NOREPLY_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

/**
 * Computes the canonical verified-email convergence / free-credit dedup key.
 *
 * - Returns `null` for empty, malformed, synthetic (`@invalid.local`), or
 *   GitHub noreply (`@users.noreply.github.com`) addresses.
 * - Canonicalizes `gmail.com` and `googlemail.com` by folding the domain to
 *   `gmail.com`, stripping `+alias` suffixes, and removing local-part dots.
 */
export function canonicalConvergenceEmail(email: string): string | null {
  const normalized = email.trim().toLowerCase();
  if (isSyntheticOrNoreplyEmail(normalized)) return null;
  const atIndex = normalized.lastIndexOf("@");
  if (atIndex <= 0 || atIndex === normalized.length - 1) return null;
  let local = normalized.slice(0, atIndex);
  let domain = normalized.slice(atIndex + 1);
  if (domain === "gmail.com" || domain === "googlemail.com") {
    domain = "gmail.com";
    const plusIndex = local.indexOf("+");
    if (plusIndex >= 0) local = local.slice(0, plusIndex);
    local = local.replaceAll(".", "");
    if (local.length === 0) return null;
  }
  return `${local}@${domain}`;
}
