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

/**
 * Builds a D1-safe SQLite predicate (no `LIKE`, bounded parameters) matching a
 * column against a canonical convergence email, including Gmail / Googlemail
 * dot-insensitivity and `+alias` folding.
 */
export function canonicalEmailSqlPredicate(
  columnExpr: string,
  canonicalEmail: string,
): { readonly sql: string; readonly params: readonly string[] } {
  const gmailLocal = canonicalEmail.endsWith("@gmail.com")
    ? canonicalEmail.slice(0, -"@gmail.com".length)
    : null;
  if (!gmailLocal) {
    return { sql: `lower(${columnExpr}) = ?`, params: [canonicalEmail] };
  }
  const lowered = `lower(${columnExpr})`;
  const localExpr = `substr(${lowered}, 1, instr(${lowered}, '@') - 1)`;
  return {
    sql: `(${lowered} = ? OR (
      (substr(${lowered}, -10) = '@gmail.com' OR substr(${lowered}, -15) = '@googlemail.com')
      AND replace(
        CASE
          WHEN instr(${localExpr}, '+') > 0
            THEN substr(${localExpr}, 1, instr(${localExpr}, '+') - 1)
          ELSE ${localExpr}
        END,
        '.',
        ''
      ) = ?
    ))`,
    params: [canonicalEmail, gmailLocal],
  };
}
