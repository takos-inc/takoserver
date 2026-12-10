import type { Clock, Sql } from "./ports.ts";
import { SqlError } from "./ports.ts";

/**
 * Durable abuse-suspension state stored in `tf_v1_payment_rail_journal`
 * (which already exists in live production D1 and in Takoform v1 schema),
 * requiring zero schema migrations to activate on live deployments while
 * preserving strict Auth103 / audited100 migration immutability.
 */

export type SuspensionSubjectKind = "principal" | "organization";

export interface SuspensionRecord {
  readonly subjectKind: SuspensionSubjectKind;
  readonly subjectId: string;
  readonly reason: string;
  readonly suspendedAt: string;
}

export interface RevocationSummary {
  readonly authTokens: number;
  readonly loginSessions: number;
  readonly allowances: number;
}

const PRINCIPAL_PREFIX = "suspension:principal:";
const ORGANIZATION_PREFIX = "suspension:organization:";
const MISSING_TABLE_PATTERN = /\bno\s+such\s+table\b/iu;

export function suspensionJournalKey(
  subjectKind: SuspensionSubjectKind,
  subjectId: string,
): string {
  return `${subjectKind === "principal" ? PRINCIPAL_PREFIX : ORGANIZATION_PREFIX}${subjectId}`;
}

export function extractOrganizationIdFromV1Principal(principal: string): string | null {
  return principal.startsWith("org:") && principal.length > 4 ? principal.slice(4) : null;
}

function isMissingTableError(error: unknown): boolean {
  return error instanceof SqlError && MISSING_TABLE_PATTERN.test(error.message);
}

function parseSuspensionRecord(
  raw: unknown,
  fallbackKind: SuspensionSubjectKind,
  fallbackId: string,
): SuspensionRecord | null {
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const subjectKind: SuspensionSubjectKind =
      record.subjectKind === "principal" || record.subjectKind === "organization"
        ? record.subjectKind
        : fallbackKind;
    const subjectId = typeof record.subjectId === "string" ? record.subjectId : fallbackId;
    const reason = typeof record.reason === "string" ? record.reason : "Abuse policy violation";
    const suspendedAt = typeof record.suspendedAt === "string" ? record.suspendedAt : "";
    return { subjectKind, subjectId, reason, suspendedAt };
  } catch {
    return null;
  }
}

async function hasTable(sql: Sql, tableName: string): Promise<boolean> {
  const rows = await sql.query(
    "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ? LIMIT 1",
    [tableName],
  );
  return rows.length > 0;
}

export async function readSuspension(
  sql: Sql,
  subjectKind: SuspensionSubjectKind,
  subjectId: string,
): Promise<SuspensionRecord | null> {
  if (!subjectId) return null;
  const key = suspensionJournalKey(subjectKind, subjectId);
  try {
    const rows = await sql.query(
      "SELECT value_json FROM tf_v1_payment_rail_journal WHERE key = ? LIMIT 1",
      [key],
    );
    return rows[0] ? parseSuspensionRecord(rows[0].value_json, subjectKind, subjectId) : null;
  } catch (error) {
    if (isMissingTableError(error)) return null;
    throw error;
  }
}

export async function readEffectiveSuspension(
  sql: Sql,
  input: {
    readonly principalId?: string | null | undefined;
    readonly organizationId?: string | null | undefined;
  },
): Promise<SuspensionRecord | null> {
  let principalId =
    typeof input.principalId === "string" && input.principalId.length > 0
      ? input.principalId
      : null;
  const organizationId =
    typeof input.organizationId === "string" && input.organizationId.length > 0
      ? input.organizationId
      : null;
  if (!principalId && !organizationId) return null;
  if (!principalId && organizationId) {
    try {
      const owners = await sql.query("SELECT owner_principal_id FROM orgs WHERE id = ? LIMIT 1", [
        organizationId,
      ]);
      if (typeof owners[0]?.owner_principal_id === "string") {
        principalId = owners[0].owner_principal_id;
      }
    } catch (error) {
      if (!isMissingTableError(error)) throw error;
    }
  }
  const keys: string[] = [];
  const principalKey = principalId ? suspensionJournalKey("principal", principalId) : null;
  const organizationKey = organizationId
    ? suspensionJournalKey("organization", organizationId)
    : null;
  if (principalKey) keys.push(principalKey);
  if (organizationKey) keys.push(organizationKey);
  try {
    const rows =
      keys.length === 1
        ? await sql.query(
            "SELECT key, value_json FROM tf_v1_payment_rail_journal WHERE key = ? LIMIT 1",
            keys,
          )
        : await sql.query(
            "SELECT key, value_json FROM tf_v1_payment_rail_journal WHERE key IN (?, ?) LIMIT 2",
            keys,
          );
    if (rows.length === 0) return null;
    // Prefer principal suspension if both are active so callers get the primary identity reason.
    if (principalKey && principalId) {
      const principalRow = rows.find((row) => row.key === principalKey);
      if (principalRow) {
        return parseSuspensionRecord(principalRow.value_json, "principal", principalId);
      }
    }
    if (organizationKey && organizationId) {
      const orgRow = rows.find((row) => row.key === organizationKey);
      if (orgRow) {
        return parseSuspensionRecord(orgRow.value_json, "organization", organizationId);
      }
    }
    return null;
  } catch (error) {
    if (isMissingTableError(error)) return null;
    throw error;
  }
}

export async function writeSuspension(sql: Sql, record: SuspensionRecord): Promise<void> {
  if (!(await hasTable(sql, "tf_v1_payment_rail_journal"))) {
    await sql.run(
      `CREATE TABLE IF NOT EXISTS tf_v1_payment_rail_journal (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT`,
    );
  }
  const key = suspensionJournalKey(record.subjectKind, record.subjectId);
  await sql.run(
    `INSERT INTO tf_v1_payment_rail_journal (key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    [key, JSON.stringify(record), record.suspendedAt],
  );
}

export async function clearSuspension(
  sql: Sql,
  subjectKind: SuspensionSubjectKind,
  subjectId: string,
): Promise<boolean> {
  const key = suspensionJournalKey(subjectKind, subjectId);
  try {
    const deleted = await sql.run("DELETE FROM tf_v1_payment_rail_journal WHERE key = ?", [key]);
    return deleted.changes > 0;
  } catch (error) {
    if (isMissingTableError(error)) return false;
    throw error;
  }
}

export async function revokeSubjectCredentials(
  sql: Sql,
  clock: Clock,
  input: {
    readonly subjectKind: SuspensionSubjectKind;
    readonly subjectId: string;
    readonly closeOrgAllowances?: ((organizationId: string) => Promise<number>) | undefined;
  },
): Promise<RevocationSummary> {
  const nowIso = clock().toISOString();
  const affectedOrgIds = new Set<string>();
  let authTokens = 0;
  let loginSessions = 0;
  let allowances = 0;

  if (input.subjectKind === "organization") {
    affectedOrgIds.add(input.subjectId);
    if (await hasTable(sql, "auth_tokens")) {
      const revoked = await sql.run(
        "UPDATE auth_tokens SET revoked_at = ? WHERE revoked_at IS NULL AND org_id = ?",
        [nowIso, input.subjectId],
      );
      authTokens += revoked.changes;
    }
    if (await hasTable(sql, "tf_v1_login_sessions")) {
      const revoked = await sql.run(
        "UPDATE tf_v1_login_sessions SET revoked_at = ? WHERE revoked_at IS NULL AND principal = ?",
        [nowIso, `org:${input.subjectId}`],
      );
      loginSessions += revoked.changes;
    }
  } else {
    if (await hasTable(sql, "personal_organizations")) {
      const personalRows = await sql.query(
        "SELECT org_id FROM personal_organizations WHERE principal_id = ?",
        [input.subjectId],
      );
      for (const row of personalRows) {
        if (typeof row.org_id === "string" && row.org_id.length > 0) {
          affectedOrgIds.add(row.org_id);
        }
      }
    }
    if (await hasTable(sql, "orgs")) {
      const ownedRows = await sql.query("SELECT id FROM orgs WHERE owner_principal_id = ?", [
        input.subjectId,
      ]);
      for (const row of ownedRows) {
        if (typeof row.id === "string" && row.id.length > 0) {
          affectedOrgIds.add(row.id);
        }
      }
    }
    if (await hasTable(sql, "org_memberships")) {
      const memberRows = await sql.query(
        "SELECT org_id FROM org_memberships WHERE principal_id = ? AND role = 'owner'",
        [input.subjectId],
      );
      for (const row of memberRows) {
        if (typeof row.org_id === "string" && row.org_id.length > 0) {
          affectedOrgIds.add(row.org_id);
        }
      }
    }
    if (await hasTable(sql, "auth_tokens")) {
      const revokedPrincipal = await sql.run(
        "UPDATE auth_tokens SET revoked_at = ? WHERE revoked_at IS NULL AND principal_id = ?",
        [nowIso, input.subjectId],
      );
      authTokens += revokedPrincipal.changes;
      for (const orgId of affectedOrgIds) {
        const revokedOrg = await sql.run(
          "UPDATE auth_tokens SET revoked_at = ? WHERE revoked_at IS NULL AND org_id = ?",
          [nowIso, orgId],
        );
        authTokens += revokedOrg.changes;
      }
    }
    if (await hasTable(sql, "tf_v1_login_sessions")) {
      const revokedActor = await sql.run(
        "UPDATE tf_v1_login_sessions SET revoked_at = ? WHERE revoked_at IS NULL AND actor = ?",
        [nowIso, input.subjectId],
      );
      loginSessions += revokedActor.changes;
      for (const orgId of affectedOrgIds) {
        const revokedOrg = await sql.run(
          "UPDATE tf_v1_login_sessions SET revoked_at = ? WHERE revoked_at IS NULL AND principal = ?",
          [nowIso, `org:${orgId}`],
        );
        loginSessions += revokedOrg.changes;
      }
    }
  }

  if (input.closeOrgAllowances) {
    for (const orgId of affectedOrgIds) {
      allowances += await input.closeOrgAllowances(orgId);
    }
  }

  return { authTokens, loginSessions, allowances };
}
