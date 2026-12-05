import type { Sql } from "../ports.ts";
import { invoiceSummaryBackfill, invoiceSummaryTables } from "./summary-bounds.ts";
import { TAKOFORM_V1_INDEXES_SCHEMA_STATEMENTS } from "./worker-schema.ts";

// SQLite length(TEXT) stops at U+0000. Mask literal backslashes and escaped NULs
// in JSON before counting, so an opaque clientReference can contain either.
const clientReference = String.raw`client_reference TEXT CHECK (
    length(json_extract(replace(replace(json_quote(client_reference), '\\', 'x'), '\u0000', 'x'), '$')) <= 128
  )`;

function unsignedDigits(column: string, digits: number): string {
  return `length(${column}) BETWEEN 1 AND ${digits}
    AND instr(${column}, char(0)) = 0 AND ${column} NOT GLOB '*[^0-9]*'
    AND (${column} = '0' OR substr(${column}, 1, 1) <> '0')`;
}

function amount(column: string, digits = 34, defaultZero = false): string {
  return `${column} TEXT NOT NULL${defaultZero ? " DEFAULT '0'" : ""} CHECK (${unsignedDigits(column, digits)})`;
}

// A scaled DecimalAmount has up to 34 digits. Two 17-digit limbs and their
// carry fit in SQLite integers even at the maximum. Never coerce a whole
// amount to NUMERIC (which silently promotes large values to floating point).
function compareSum(left: string, right: string, op: "<=" | "=", total: string): string {
  const high = (value: string) =>
    `CAST(substr(${value}, 1, max(0, length(${value}) - 17)) AS INTEGER)`;
  const low = (value: string) => `CAST(substr(${value}, -17) AS INTEGER)`;
  const sum = `(${low(left)} + ${low(right)})`;
  return `CHECK ((${high(left)} + ${high(right)} + ${sum} / 100000000000000000,
    ${sum} % 100000000000000000) ${op} (${high(total)}, ${low(total)}))`;
}

// Keep each additive column definition identical in fresh and upgraded ledgers.
const flag = (name: string, defaultValue: 0 | 1) =>
  `${name} INTEGER NOT NULL DEFAULT ${defaultValue} CHECK (${name} IN (0, 1))`;
const visible = flag("public_visible", 1);
const deferredOverflow = flag("meter_overflow_pending", 0);
const fundingDispatched = flag("dispatch_possible", 0);

// Host writes leave uid, principal, form_url, name and client_reference fixed
// and keep a tombstone after deletion. last_operation and historical operation
// IDs can outlive the corresponding Operation's retention window.
export const TAKOFORM_V1_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS tf_v1_resources (
    uid TEXT PRIMARY KEY,
    principal TEXT NOT NULL,
    form_url TEXT NOT NULL,
    name TEXT NOT NULL,
    ${clientReference},
    generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND 999999999999999),
    confirmed_generation INTEGER CHECK (confirmed_generation BETWEEN 1 AND generation),
    confirmed_spec_json TEXT,
    observed_at TEXT,
    phase TEXT NOT NULL CHECK (phase IN ('pending', 'idle', 'deleting', 'error')),
    spec_json TEXT NOT NULL,
    observed_json TEXT NOT NULL,
    output_json TEXT NOT NULL,
    last_operation TEXT NOT NULL,
    busy_operation TEXT,
    last_error_code TEXT,
    last_error_message TEXT,
    last_error_action TEXT CHECK (last_error_action IN ('create', 'update', 'delete')),
    last_error_effect TEXT CHECK (last_error_effect IN ('none', 'partial', 'unknown')),
    last_error_at TEXT,
    created_at TEXT NOT NULL,
    deleted_at TEXT,
    backend_id TEXT NOT NULL,
    target_key TEXT NOT NULL,
    confirmed_uid TEXT GENERATED ALWAYS AS (CASE WHEN confirmed_generation IS NOT NULL THEN uid END) VIRTUAL UNIQUE,
    CHECK ((confirmed_generation IS NULL) = (confirmed_spec_json IS NULL)),
    UNIQUE (principal, uid)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS tf_v1_resources_live_uid
    ON tf_v1_resources (principal, uid) WHERE deleted_at IS NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS tf_v1_resources_live_name
    ON tf_v1_resources (principal, name) WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS tf_v1_resources_live_form
    ON tf_v1_resources (principal, form_url, uid) WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS tf_v1_resources_live_client_reference
    ON tf_v1_resources (principal, client_reference, uid) WHERE deleted_at IS NULL AND client_reference IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS tf_v1_resources_live_phase
    ON tf_v1_resources (principal, phase, uid) WHERE deleted_at IS NULL`,

  `CREATE TABLE IF NOT EXISTS tf_v1_resource_references (
    source_uid TEXT NOT NULL,
    principal TEXT NOT NULL,
    ref_set TEXT NOT NULL CHECK (ref_set IN ('confirmed', 'pending', 'unresolved')),
    target_uid TEXT NOT NULL,
    PRIMARY KEY (source_uid, ref_set, target_uid),
    CHECK (source_uid <> target_uid),
    FOREIGN KEY (principal, source_uid) REFERENCES tf_v1_resources (principal, uid),
    FOREIGN KEY (principal, target_uid) REFERENCES tf_v1_resources (principal, uid)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS tf_v1_resource_references_target
    ON tf_v1_resource_references (principal, target_uid, source_uid)`,

  `CREATE TABLE IF NOT EXISTS tf_v1_private_inputs (
    resource_uid TEXT NOT NULL,
    slot TEXT NOT NULL CHECK (slot IN ('confirmed', 'staged')),
    principal TEXT NOT NULL,
    operation_id TEXT,
    sealed_json TEXT NOT NULL,
    expires_at_ms INTEGER,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (resource_uid, slot),
    CHECK ((slot = 'staged') = (operation_id IS NOT NULL)),
    FOREIGN KEY (principal, resource_uid) REFERENCES tf_v1_resources (principal, uid)
  ) STRICT`,

  `CREATE TABLE IF NOT EXISTS tf_v1_operations (
    id TEXT PRIMARY KEY,
    principal TEXT NOT NULL,
    resource_uid TEXT NOT NULL,
    ${clientReference},
    action TEXT NOT NULL CHECK (action IN ('create', 'update', 'delete')),
    generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND 999999999999999),
    status TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed')),
    reconciling INTEGER NOT NULL DEFAULT 0 CHECK (reconciling IN (0, 1)),
    effect TEXT NOT NULL CHECK (effect IN ('none', 'partial', 'unknown', 'complete')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    retain_until_ms INTEGER NOT NULL,
    error_code TEXT,
    error_message TEXT,
    settlement_json TEXT,
    accepted_spec_json TEXT NOT NULL,
    backend_key TEXT NOT NULL,
    lease_token TEXT,
    lease_until_ms INTEGER,
    dispatch_possible INTEGER NOT NULL DEFAULT 0 CHECK (dispatch_possible IN (0, 1)),
    CHECK ((error_code IS NULL) = (error_message IS NULL)),
    CHECK (
      (status = 'pending' AND reconciling = 0 AND effect IN ('none', 'partial')) OR
      (status = 'pending' AND reconciling = 1 AND effect = 'unknown') OR
      (status = 'succeeded' AND reconciling = 0 AND effect = 'complete' AND error_code IS NULL) OR
      (status = 'failed' AND reconciling = 0 AND effect <> 'complete' AND error_code IS NOT NULL)
    ),
    FOREIGN KEY (principal, resource_uid) REFERENCES tf_v1_resources (principal, uid) DEFERRABLE INITIALLY DEFERRED
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS tf_v1_operations_recent
    ON tf_v1_operations (principal, created_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS tf_v1_operations_resource
    ON tf_v1_operations (principal, resource_uid, created_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS tf_v1_operations_client_reference
    ON tf_v1_operations (principal, client_reference, created_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS tf_v1_operations_claim ON tf_v1_operations (status, lease_until_ms)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS tf_v1_operations_one_pending
    ON tf_v1_operations (resource_uid) WHERE status = 'pending'`,

  `CREATE TABLE IF NOT EXISTS tf_v1_idempotency (
    principal TEXT NOT NULL,
    key TEXT NOT NULL,
    method TEXT NOT NULL,
    route_path TEXT NOT NULL,
    query_canonical TEXT NOT NULL,
    expected_generation TEXT,
    body_fingerprint TEXT NOT NULL,
    private_inputs_hmac TEXT NOT NULL,
    response_kind TEXT NOT NULL CHECK (response_kind IN
      ('operation', 'no_content', 'allowance', 'allowance_funding', 'allowance_close', 'resource_billing')),
    target_id TEXT NOT NULL,
    status_code INTEGER NOT NULL,
    response_json TEXT,
    created_at_ms INTEGER NOT NULL,
    retain_until_ms INTEGER NOT NULL,
    PRIMARY KEY (principal, key),
    CHECK ((response_kind = 'no_content') = (status_code = 204)),
    CHECK (status_code <> 204 OR response_json IS NULL)
  ) STRICT`,

  `CREATE TABLE IF NOT EXISTS tf_v1_login_sessions (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    principal TEXT NOT NULL,
    actor TEXT,
    label TEXT,
    client_name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT,
    expires_at TEXT
  ) STRICT`,
  // UNIQUE(token_hash) supplies the token lookup index.
  `CREATE INDEX IF NOT EXISTS tf_v1_login_sessions_principal ON tf_v1_login_sessions (principal, id)`,
  `CREATE TABLE IF NOT EXISTS tf_v1_login_pending (
    id TEXT PRIMARY KEY,
    poll_secret_hash TEXT NOT NULL,
    user_code TEXT NOT NULL UNIQUE,
    client_name TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'denied', 'collected', 'expired')),
    principal TEXT,
    actor TEXT,
    label TEXT,
    session_id TEXT,
    issued_token_sealed TEXT,
    expires_at_ms INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    poll_attempts INTEGER NOT NULL DEFAULT 0 CHECK (poll_attempts >= 0),
    CHECK (state = 'approved' OR issued_token_sealed IS NULL)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS tf_v1_login_pending_expiry ON tf_v1_login_pending (expires_at_ms)`,
  `CREATE TABLE IF NOT EXISTS tf_v1_login_rate_limits (
    scope TEXT PRIMARY KEY CHECK (scope IN ('start','failed-poll')),
    window_start_ms INTEGER NOT NULL,
    attempts INTEGER NOT NULL CHECK (attempts > 0)
  ) STRICT`,

  `CREATE TABLE IF NOT EXISTS tf_v1_allowances (
    id TEXT PRIMARY KEY,
    principal TEXT NOT NULL,
    method TEXT NOT NULL,
    asset TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'active', 'exhausted', 'closing', 'closed')),
    ${amount("max_amount_scaled", 26)},
    ${amount("spent_amount_scaled", 26)},
    ${amount("held_amount_scaled", 26)},
    ${amount("unbilled_amount_scaled", 26, true)},
    ${amount("tax_total_scaled", 34, true)},
    window_seconds INTEGER CHECK (window_seconds >= 1),
    expires_at TEXT,
    stopped_at TEXT,
    stopped_intervals_json TEXT NOT NULL DEFAULT '[]',
    next_action_json TEXT,
    close_requested_at TEXT,
    closed_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    rail_ref TEXT,
    ${clientReference},
    billing_model TEXT CHECK (billing_model IN ('prepaid', 'postpaid', 'authorize_capture')),
    refund_policy TEXT CHECK (refund_policy IN ('full', 'minus_rail_fee', 'credit_only', 'none')),
    window_started_at TEXT,
    receipt_url TEXT,
    failure_message TEXT,
    settlement_json TEXT,
    ${visible},
    ${deferredOverflow},
    ${compareSum("spent_amount_scaled", "held_amount_scaled", "<=", "max_amount_scaled")},
    CHECK ((length(unbilled_amount_scaled), unbilled_amount_scaled) <= (length(spent_amount_scaled), spent_amount_scaled)),
    CHECK (state <> 'pending' OR max_amount_scaled = '0'),
    CHECK (state <> 'closed' OR held_amount_scaled = '0')
  ) STRICT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS tf_v1_allowances_principal ON tf_v1_allowances (principal, id)`,
  `CREATE INDEX IF NOT EXISTS tf_v1_allowances_state ON tf_v1_allowances (principal, state, id)`,
  `CREATE INDEX IF NOT EXISTS tf_v1_allowances_client_reference
    ON tf_v1_allowances (principal, client_reference, id) WHERE client_reference IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS tf_v1_allowance_fundings (
    attempt_id TEXT PRIMARY KEY,
    allowance_id TEXT NOT NULL,
    principal TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('open', 'fund')),
    ${amount("amount_scaled", 26)},
    extend_seconds INTEGER CHECK (extend_seconds >= 1),
    status TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed', 'cancelled')),
    next_action_json TEXT,
    failure_detail TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    retain_until_ms INTEGER NOT NULL,
    ${fundingDispatched},
    FOREIGN KEY (principal, allowance_id) REFERENCES tf_v1_allowances (principal, id)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS tf_v1_allowance_fundings_status ON tf_v1_allowance_fundings (allowance_id, status)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS tf_v1_allowance_fundings_one_pending
    ON tf_v1_allowance_fundings (allowance_id) WHERE status = 'pending'`,

  // A non-null deadline activates the second Resource FK. Only confirmed
  // Resources have a confirmed_uid, even if billing is updated independently.
  `CREATE TABLE IF NOT EXISTS tf_v1_resource_billing (
    resource_uid TEXT PRIMARY KEY,
    principal TEXT NOT NULL,
    offering_id TEXT NOT NULL,
    offering_revision TEXT NOT NULL,
    pricing TEXT NOT NULL CHECK (pricing IN ('metered', 'free', 'included')),
    allowance_id TEXT,
    exit_deadline TEXT,
    paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
    binding_segments_json TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL,
    deadline_resource_uid TEXT GENERATED ALWAYS AS (CASE WHEN exit_deadline IS NOT NULL THEN resource_uid END) VIRTUAL,
    CHECK (pricing = 'free' OR allowance_id IS NOT NULL),
    CHECK (allowance_id IS NOT NULL OR exit_deadline IS NULL),
    FOREIGN KEY (principal, resource_uid) REFERENCES tf_v1_resources (principal, uid),
    FOREIGN KEY (deadline_resource_uid) REFERENCES tf_v1_resources (confirmed_uid) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY (principal, allowance_id) REFERENCES tf_v1_allowances (principal, id)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS tf_v1_resource_billing_allowance
    ON tf_v1_resource_billing (principal, allowance_id, resource_uid)`,

  `CREATE TABLE IF NOT EXISTS tf_v1_meter_readings (
    principal TEXT NOT NULL,
    resource_uid TEXT NOT NULL,
    dedupe_key TEXT NOT NULL,
    PRIMARY KEY (principal, resource_uid, dedupe_key),
    FOREIGN KEY (principal, resource_uid) REFERENCES tf_v1_resources (principal, uid)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS tf_v1_meter_quantities (
    principal TEXT NOT NULL, resource_uid TEXT NOT NULL, allowance_id TEXT NOT NULL,
    offering_id TEXT NOT NULL, offering_revision TEXT NOT NULL, component_id TEXT NOT NULL,
    meter TEXT NOT NULL, period_start TEXT NOT NULL, period_end TEXT NOT NULL,
    quantity TEXT NOT NULL CHECK (${unsignedDigits("quantity", 34)}),
    PRIMARY KEY (principal, resource_uid, allowance_id, offering_id, offering_revision,
      component_id, meter, period_start, period_end),
    FOREIGN KEY (principal, resource_uid) REFERENCES tf_v1_resources (principal, uid),
    FOREIGN KEY (principal, allowance_id) REFERENCES tf_v1_allowances (principal, id)
  ) STRICT`,

  // Internal operation charges project to wire kind "action" with null meter,
  // quantity and period. Adjustment records are internal to the Host ledger.
  `CREATE TABLE IF NOT EXISTS tf_v1_usage_records (
    id TEXT PRIMARY KEY,
    principal TEXT NOT NULL,
    allowance_id TEXT NOT NULL,
    resource_uid TEXT NOT NULL,
    offering_id TEXT NOT NULL,
    offering_revision TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('operation', 'metered', 'adjustment')),
    meter TEXT,
    operation_id TEXT,
    period_start TEXT NOT NULL,
    period_end TEXT NOT NULL,
    quantity TEXT NOT NULL CHECK (${unsignedDigits("quantity", 18)}),
    ${amount("amount_scaled")},
    asset TEXT NOT NULL,
    dedupe_key TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    component_id TEXT,
    CHECK (
      (kind = 'operation' AND operation_id IS NOT NULL AND meter IS NULL) OR
      (kind = 'metered' AND operation_id IS NULL AND meter IS NOT NULL) OR
      kind = 'adjustment'
    ),
    FOREIGN KEY (principal, resource_uid) REFERENCES tf_v1_resources (principal, uid),
    FOREIGN KEY (principal, allowance_id) REFERENCES tf_v1_allowances (principal, id)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS tf_v1_usage_records_allowance
    ON tf_v1_usage_records (principal, allowance_id, period_start, id)`,
  `CREATE INDEX IF NOT EXISTS tf_v1_usage_records_resource
    ON tf_v1_usage_records (principal, resource_uid, period_start)`,
  `CREATE INDEX IF NOT EXISTS tf_v1_usage_records_recorded
    ON tf_v1_usage_records (principal, allowance_id, created_at, id)`,

  `CREATE TABLE IF NOT EXISTS tf_v1_receipts (
    id TEXT PRIMARY KEY,
    principal TEXT NOT NULL,
    allowance_id TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('funding', 'invoice', 'credit_note')),
    asset TEXT NOT NULL,
    ${amount("subtotal_scaled")},
    ${amount("tax_scaled")},
    ${amount("total_scaled")},
    tax_mode TEXT NOT NULL CHECK (tax_mode IN ('exclusive', 'inclusive')),
    receipt_url TEXT,
    issued_at TEXT NOT NULL,
    ${compareSum("subtotal_scaled", "tax_scaled", "=", "total_scaled")},
    FOREIGN KEY (principal, allowance_id) REFERENCES tf_v1_allowances (principal, id)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS tf_v1_receipts_recent ON tf_v1_receipts (principal, issued_at DESC, id DESC)`,
  `CREATE TABLE IF NOT EXISTS tf_v1_payment_rail_journal (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT`,
  ...invoiceSummaryTables,
  ...TAKOFORM_V1_INDEXES_SCHEMA_STATEMENTS,
];

// This SQL initializes new databases. Use applyTakoformV1Schema on existing
// installations so the funding dispatch marker is upgraded conservatively.
const bootstrap = [...TAKOFORM_V1_SCHEMA_STATEMENTS, invoiceSummaryBackfill];
export const TAKOFORM_V1_MIGRATION_SQL: string = `${bootstrap.join(";\n\n")};\n`;

// Prior releases recorded each reading directly in the usage ledger. Seed the
// interval quantity so the first new reading shares its original rounding bucket.
// Six-digit limbs keep each partial sum within a SQLite INTEGER throughout D1.
const backfillMeterQuantities = `WITH readings AS (
  SELECT principal, resource_uid, allowance_id, offering_id, offering_revision, component_id,
    meter, period_start, period_end, substr('000000000000000000' || quantity,-18) AS padded
  FROM tf_v1_usage_records WHERE kind='metered' AND component_id IS NOT NULL
), sums AS (
  SELECT principal, resource_uid, allowance_id, offering_id, offering_revision, component_id,
    meter, period_start, period_end, sum(CAST(substr(padded,1,6) AS INTEGER)) AS high,
    sum(CAST(substr(padded,7,6) AS INTEGER)) AS middle,
    sum(CAST(substr(padded,13,6) AS INTEGER)) AS low
  FROM readings GROUP BY principal,resource_uid,allowance_id,offering_id,offering_revision,
    component_id,meter,period_start,period_end
)
INSERT INTO tf_v1_meter_quantities (
  principal,resource_uid,allowance_id,offering_id,offering_revision,component_id,meter,period_start,period_end,quantity)
SELECT principal,resource_uid,allowance_id,offering_id,offering_revision,component_id,meter,period_start,period_end,
  coalesce(nullif(ltrim(printf('%d%06d%06d', high+(middle+low/1000000)/1000000,
    (middle+low/1000000)%1000000, low%1000000),'0'),''),'0') FROM sums`;

export async function applyTakoformV1Schema(sql: Sql): Promise<void> {
  await sql.batch(bootstrap.map((statement) => ({ sql: statement })));
  // CREATE IF NOT EXISTS preserves existing installations. Upgrade old rows in
  // a single batch so closing can never mistake an old payment for an unsent one.
  const columns = async () => {
    const [allowances, fundings] = await sql.batch([
      { sql: "PRAGMA table_info(tf_v1_allowances)" },
      { sql: "PRAGMA table_info(tf_v1_allowance_fundings)" },
    ]);
    const missing = [visible, deferredOverflow]
      .filter((def) => !allowances?.rows.some(({ name }) => name === def.split(" ")[0]))
      .map((def) => ({ sql: `ALTER TABLE tf_v1_allowances ADD COLUMN ${def}` }));
    if (!fundings?.rows.some(({ name }) => name === "dispatch_possible")) {
      missing.push(
        { sql: `ALTER TABLE tf_v1_allowance_fundings ADD COLUMN ${fundingDispatched}` },
        { sql: "UPDATE tf_v1_allowance_fundings SET dispatch_possible=1 WHERE status='pending'" },
        { sql: backfillMeterQuantities },
      );
    }
    return missing;
  };
  const upgrade = await columns();
  if (upgrade.length) {
    try {
      await sql.batch(upgrade);
    } catch (error) {
      // A concurrent schema initializer can commit the same batch first.
      if ((await columns()).length) throw error;
    }
  }
}
