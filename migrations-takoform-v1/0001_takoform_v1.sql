CREATE TABLE IF NOT EXISTS tf_v1_resources (
    uid TEXT PRIMARY KEY,
    principal TEXT NOT NULL,
    form_url TEXT NOT NULL,
    name TEXT NOT NULL,
    client_reference TEXT CHECK (
    length(json_extract(replace(replace(json_quote(client_reference), '\\', 'x'), '\u0000', 'x'), '$')) <= 128
  ),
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
  ) STRICT;

CREATE INDEX IF NOT EXISTS tf_v1_resources_live_uid
    ON tf_v1_resources (principal, uid) WHERE deleted_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS tf_v1_resources_live_name
    ON tf_v1_resources (principal, name) WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS tf_v1_resources_live_form
    ON tf_v1_resources (principal, form_url, uid) WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS tf_v1_resources_live_client_reference
    ON tf_v1_resources (principal, client_reference, uid) WHERE deleted_at IS NULL AND client_reference IS NOT NULL;

CREATE INDEX IF NOT EXISTS tf_v1_resources_live_phase
    ON tf_v1_resources (principal, phase, uid) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS tf_v1_resource_references (
    source_uid TEXT NOT NULL,
    principal TEXT NOT NULL,
    ref_set TEXT NOT NULL CHECK (ref_set IN ('confirmed', 'pending', 'unresolved')),
    target_uid TEXT NOT NULL,
    PRIMARY KEY (source_uid, ref_set, target_uid),
    CHECK (source_uid <> target_uid),
    FOREIGN KEY (principal, source_uid) REFERENCES tf_v1_resources (principal, uid),
    FOREIGN KEY (principal, target_uid) REFERENCES tf_v1_resources (principal, uid)
  ) STRICT;

CREATE INDEX IF NOT EXISTS tf_v1_resource_references_target
    ON tf_v1_resource_references (principal, target_uid, source_uid);

CREATE TABLE IF NOT EXISTS tf_v1_private_inputs (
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
  ) STRICT;

CREATE TABLE IF NOT EXISTS tf_v1_operations (
    id TEXT PRIMARY KEY,
    principal TEXT NOT NULL,
    resource_uid TEXT NOT NULL,
    client_reference TEXT CHECK (
    length(json_extract(replace(replace(json_quote(client_reference), '\\', 'x'), '\u0000', 'x'), '$')) <= 128
  ),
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
  ) STRICT;

CREATE INDEX IF NOT EXISTS tf_v1_operations_recent
    ON tf_v1_operations (principal, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS tf_v1_operations_resource
    ON tf_v1_operations (principal, resource_uid, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS tf_v1_operations_client_reference
    ON tf_v1_operations (principal, client_reference, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS tf_v1_operations_claim ON tf_v1_operations (status, lease_until_ms);

CREATE UNIQUE INDEX IF NOT EXISTS tf_v1_operations_one_pending
    ON tf_v1_operations (resource_uid) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS tf_v1_idempotency (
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
  ) STRICT;

CREATE TABLE IF NOT EXISTS tf_v1_login_sessions (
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
  ) STRICT;

CREATE INDEX IF NOT EXISTS tf_v1_login_sessions_principal ON tf_v1_login_sessions (principal, id);

CREATE TABLE IF NOT EXISTS tf_v1_login_pending (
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
  ) STRICT;

CREATE INDEX IF NOT EXISTS tf_v1_login_pending_expiry ON tf_v1_login_pending (expires_at_ms);

CREATE TABLE IF NOT EXISTS tf_v1_login_rate_limits (
    scope TEXT PRIMARY KEY CHECK (scope IN ('start','failed-poll')),
    window_start_ms INTEGER NOT NULL,
    attempts INTEGER NOT NULL CHECK (attempts > 0)
  ) STRICT;

CREATE TABLE IF NOT EXISTS tf_v1_allowances (
    id TEXT PRIMARY KEY,
    principal TEXT NOT NULL,
    method TEXT NOT NULL,
    asset TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'active', 'exhausted', 'closing', 'closed')),
    max_amount_scaled TEXT NOT NULL CHECK (length(max_amount_scaled) BETWEEN 1 AND 26
    AND instr(max_amount_scaled, char(0)) = 0 AND max_amount_scaled NOT GLOB '*[^0-9]*'
    AND (max_amount_scaled = '0' OR substr(max_amount_scaled, 1, 1) <> '0')),
    spent_amount_scaled TEXT NOT NULL CHECK (length(spent_amount_scaled) BETWEEN 1 AND 26
    AND instr(spent_amount_scaled, char(0)) = 0 AND spent_amount_scaled NOT GLOB '*[^0-9]*'
    AND (spent_amount_scaled = '0' OR substr(spent_amount_scaled, 1, 1) <> '0')),
    held_amount_scaled TEXT NOT NULL CHECK (length(held_amount_scaled) BETWEEN 1 AND 26
    AND instr(held_amount_scaled, char(0)) = 0 AND held_amount_scaled NOT GLOB '*[^0-9]*'
    AND (held_amount_scaled = '0' OR substr(held_amount_scaled, 1, 1) <> '0')),
    unbilled_amount_scaled TEXT NOT NULL DEFAULT '0' CHECK (length(unbilled_amount_scaled) BETWEEN 1 AND 26
    AND instr(unbilled_amount_scaled, char(0)) = 0 AND unbilled_amount_scaled NOT GLOB '*[^0-9]*'
    AND (unbilled_amount_scaled = '0' OR substr(unbilled_amount_scaled, 1, 1) <> '0')),
    tax_total_scaled TEXT NOT NULL DEFAULT '0' CHECK (length(tax_total_scaled) BETWEEN 1 AND 34
    AND instr(tax_total_scaled, char(0)) = 0 AND tax_total_scaled NOT GLOB '*[^0-9]*'
    AND (tax_total_scaled = '0' OR substr(tax_total_scaled, 1, 1) <> '0')),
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
    client_reference TEXT CHECK (
    length(json_extract(replace(replace(json_quote(client_reference), '\\', 'x'), '\u0000', 'x'), '$')) <= 128
  ),
    billing_model TEXT CHECK (billing_model IN ('prepaid', 'postpaid', 'authorize_capture')),
    refund_policy TEXT CHECK (refund_policy IN ('full', 'minus_rail_fee', 'credit_only', 'none')),
    window_started_at TEXT,
    receipt_url TEXT,
    failure_message TEXT,
    settlement_json TEXT,
    public_visible INTEGER NOT NULL DEFAULT 1 CHECK (public_visible IN (0, 1)),
    meter_overflow_pending INTEGER NOT NULL DEFAULT 0 CHECK (meter_overflow_pending IN (0, 1)),
    CHECK ((CAST(substr(spent_amount_scaled, 1, max(0, length(spent_amount_scaled) - 17)) AS INTEGER) + CAST(substr(held_amount_scaled, 1, max(0, length(held_amount_scaled) - 17)) AS INTEGER) + (CAST(substr(spent_amount_scaled, -17) AS INTEGER) + CAST(substr(held_amount_scaled, -17) AS INTEGER)) / 100000000000000000,
    (CAST(substr(spent_amount_scaled, -17) AS INTEGER) + CAST(substr(held_amount_scaled, -17) AS INTEGER)) % 100000000000000000) <= (CAST(substr(max_amount_scaled, 1, max(0, length(max_amount_scaled) - 17)) AS INTEGER), CAST(substr(max_amount_scaled, -17) AS INTEGER))),
    CHECK ((length(unbilled_amount_scaled), unbilled_amount_scaled) <= (length(spent_amount_scaled), spent_amount_scaled)),
    CHECK (state <> 'pending' OR max_amount_scaled = '0'),
    CHECK (state <> 'closed' OR held_amount_scaled = '0')
  ) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS tf_v1_allowances_principal ON tf_v1_allowances (principal, id);

CREATE INDEX IF NOT EXISTS tf_v1_allowances_state ON tf_v1_allowances (principal, state, id);

CREATE INDEX IF NOT EXISTS tf_v1_allowances_client_reference
    ON tf_v1_allowances (principal, client_reference, id) WHERE client_reference IS NOT NULL;

CREATE TABLE IF NOT EXISTS tf_v1_allowance_fundings (
    attempt_id TEXT PRIMARY KEY,
    allowance_id TEXT NOT NULL,
    principal TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('open', 'fund')),
    amount_scaled TEXT NOT NULL CHECK (length(amount_scaled) BETWEEN 1 AND 26
    AND instr(amount_scaled, char(0)) = 0 AND amount_scaled NOT GLOB '*[^0-9]*'
    AND (amount_scaled = '0' OR substr(amount_scaled, 1, 1) <> '0')),
    extend_seconds INTEGER CHECK (extend_seconds >= 1),
    status TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed', 'cancelled')),
    next_action_json TEXT,
    failure_detail TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    retain_until_ms INTEGER NOT NULL,
    dispatch_possible INTEGER NOT NULL DEFAULT 0 CHECK (dispatch_possible IN (0, 1)),
    FOREIGN KEY (principal, allowance_id) REFERENCES tf_v1_allowances (principal, id)
  ) STRICT;

CREATE INDEX IF NOT EXISTS tf_v1_allowance_fundings_status ON tf_v1_allowance_fundings (allowance_id, status);

CREATE UNIQUE INDEX IF NOT EXISTS tf_v1_allowance_fundings_one_pending
    ON tf_v1_allowance_fundings (allowance_id) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS tf_v1_resource_billing (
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
  ) STRICT;

CREATE INDEX IF NOT EXISTS tf_v1_resource_billing_allowance
    ON tf_v1_resource_billing (principal, allowance_id, resource_uid);

CREATE TABLE IF NOT EXISTS tf_v1_meter_readings (
    principal TEXT NOT NULL,
    resource_uid TEXT NOT NULL,
    dedupe_key TEXT NOT NULL,
    PRIMARY KEY (principal, resource_uid, dedupe_key),
    FOREIGN KEY (principal, resource_uid) REFERENCES tf_v1_resources (principal, uid)
  ) STRICT;

CREATE TABLE IF NOT EXISTS tf_v1_meter_quantities (
    principal TEXT NOT NULL, resource_uid TEXT NOT NULL, allowance_id TEXT NOT NULL,
    offering_id TEXT NOT NULL, offering_revision TEXT NOT NULL, component_id TEXT NOT NULL,
    meter TEXT NOT NULL, period_start TEXT NOT NULL, period_end TEXT NOT NULL,
    quantity TEXT NOT NULL CHECK (length(quantity) BETWEEN 1 AND 34
    AND instr(quantity, char(0)) = 0 AND quantity NOT GLOB '*[^0-9]*'
    AND (quantity = '0' OR substr(quantity, 1, 1) <> '0')),
    PRIMARY KEY (principal, resource_uid, allowance_id, offering_id, offering_revision,
      component_id, meter, period_start, period_end),
    FOREIGN KEY (principal, resource_uid) REFERENCES tf_v1_resources (principal, uid),
    FOREIGN KEY (principal, allowance_id) REFERENCES tf_v1_allowances (principal, id)
  ) STRICT;

CREATE TABLE IF NOT EXISTS tf_v1_usage_records (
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
    quantity TEXT NOT NULL CHECK (length(quantity) BETWEEN 1 AND 18
    AND instr(quantity, char(0)) = 0 AND quantity NOT GLOB '*[^0-9]*'
    AND (quantity = '0' OR substr(quantity, 1, 1) <> '0')),
    amount_scaled TEXT NOT NULL CHECK (length(amount_scaled) BETWEEN 1 AND 34
    AND instr(amount_scaled, char(0)) = 0 AND amount_scaled NOT GLOB '*[^0-9]*'
    AND (amount_scaled = '0' OR substr(amount_scaled, 1, 1) <> '0')),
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
  ) STRICT;

CREATE INDEX IF NOT EXISTS tf_v1_usage_records_allowance
    ON tf_v1_usage_records (principal, allowance_id, period_start, id);

CREATE INDEX IF NOT EXISTS tf_v1_usage_records_resource
    ON tf_v1_usage_records (principal, resource_uid, period_start);

CREATE INDEX IF NOT EXISTS tf_v1_usage_records_recorded
    ON tf_v1_usage_records (principal, allowance_id, created_at, id);

CREATE TABLE IF NOT EXISTS tf_v1_receipts (
    id TEXT PRIMARY KEY,
    principal TEXT NOT NULL,
    allowance_id TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('funding', 'invoice', 'credit_note')),
    asset TEXT NOT NULL,
    subtotal_scaled TEXT NOT NULL CHECK (length(subtotal_scaled) BETWEEN 1 AND 34
    AND instr(subtotal_scaled, char(0)) = 0 AND subtotal_scaled NOT GLOB '*[^0-9]*'
    AND (subtotal_scaled = '0' OR substr(subtotal_scaled, 1, 1) <> '0')),
    tax_scaled TEXT NOT NULL CHECK (length(tax_scaled) BETWEEN 1 AND 34
    AND instr(tax_scaled, char(0)) = 0 AND tax_scaled NOT GLOB '*[^0-9]*'
    AND (tax_scaled = '0' OR substr(tax_scaled, 1, 1) <> '0')),
    total_scaled TEXT NOT NULL CHECK (length(total_scaled) BETWEEN 1 AND 34
    AND instr(total_scaled, char(0)) = 0 AND total_scaled NOT GLOB '*[^0-9]*'
    AND (total_scaled = '0' OR substr(total_scaled, 1, 1) <> '0')),
    tax_mode TEXT NOT NULL CHECK (tax_mode IN ('exclusive', 'inclusive')),
    receipt_url TEXT,
    issued_at TEXT NOT NULL,
    CHECK ((CAST(substr(subtotal_scaled, 1, max(0, length(subtotal_scaled) - 17)) AS INTEGER) + CAST(substr(tax_scaled, 1, max(0, length(tax_scaled) - 17)) AS INTEGER) + (CAST(substr(subtotal_scaled, -17) AS INTEGER) + CAST(substr(tax_scaled, -17) AS INTEGER)) / 100000000000000000,
    (CAST(substr(subtotal_scaled, -17) AS INTEGER) + CAST(substr(tax_scaled, -17) AS INTEGER)) % 100000000000000000) = (CAST(substr(total_scaled, 1, max(0, length(total_scaled) - 17)) AS INTEGER), CAST(substr(total_scaled, -17) AS INTEGER))),
    FOREIGN KEY (principal, allowance_id) REFERENCES tf_v1_allowances (principal, id)
  ) STRICT;

CREATE INDEX IF NOT EXISTS tf_v1_receipts_recent ON tf_v1_receipts (principal, issued_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS tf_v1_payment_rail_journal (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;

CREATE TABLE IF NOT EXISTS tf_v1_invoice_months (
    principal TEXT NOT NULL, asset TEXT NOT NULL, month TEXT NOT NULL,
    high INTEGER NOT NULL, low INTEGER NOT NULL,
    CONSTRAINT tf_v1_monthly_invoice_bound CHECK (high >= 0 AND high < 1000000000000000000 AND low >= 0 AND low < 10000000000000000),
    PRIMARY KEY (principal, asset, month)
  ) STRICT;

CREATE TABLE IF NOT EXISTS tf_v1_close_invoice_reservations (
    allowance_id TEXT PRIMARY KEY REFERENCES tf_v1_allowances(id),
    issued_at TEXT NOT NULL, amount_scaled TEXT NOT NULL
  ) STRICT;

CREATE INDEX IF NOT EXISTS tf_v1_resources_live_form_global
    ON tf_v1_resources (form_url, uid)
    WHERE deleted_at IS NULL AND confirmed_generation IS NOT NULL AND phase <> 'deleting';

CREATE INDEX IF NOT EXISTS tf_v1_idempotency_target
    ON tf_v1_idempotency (principal, response_kind, target_id);

CREATE INDEX IF NOT EXISTS tf_v1_allowances_open_updated
    ON tf_v1_allowances (state, updated_at, id)
    WHERE state <> 'closed';

CREATE INDEX IF NOT EXISTS tf_v1_usage_records_principal_created
    ON tf_v1_usage_records (principal, created_at);

CREATE INDEX IF NOT EXISTS tf_v1_login_sessions_created
    ON tf_v1_login_sessions (principal, created_at, id);

CREATE INDEX IF NOT EXISTS tf_v1_idempotency_retain
    ON tf_v1_idempotency (retain_until_ms);

CREATE INDEX IF NOT EXISTS tf_v1_operations_terminal_retain
    ON tf_v1_operations (retain_until_ms, id)
    WHERE status IN ('succeeded', 'failed');

CREATE INDEX IF NOT EXISTS tf_v1_operations_pending_updated
    ON tf_v1_operations (updated_at, id)
    WHERE status = 'pending';

WITH seed AS MATERIALIZED (SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM tf_v1_invoice_months WHERE principal='' AND asset='' AND month='')), invoices AS (
    SELECT principal, asset, substr(issued_at,1,7) AS month,
      substr('000000000000000000000000000000000000' ||
        CASE WHEN tax_mode='inclusive' THEN total_scaled ELSE subtotal_scaled END,-36) AS padded
    FROM seed CROSS JOIN tf_v1_receipts WHERE kind='invoice'
  ), sums AS (
    SELECT principal, asset, month, sum(CAST(substr(padded,33,4) AS INTEGER)) AS d0, sum(CAST(substr(padded,29,4) AS INTEGER)) AS d1, sum(CAST(substr(padded,25,4) AS INTEGER)) AS d2, sum(CAST(substr(padded,21,4) AS INTEGER)) AS d3, sum(CAST(substr(padded,17,4) AS INTEGER)) AS d4, sum(CAST(substr(padded,13,4) AS INTEGER)) AS d5, sum(CAST(substr(padded,9,4) AS INTEGER)) AS d6, sum(CAST(substr(padded,5,4) AS INTEGER)) AS d7, sum(CAST(substr(padded,1,4) AS INTEGER)) AS d8 FROM invoices GROUP BY principal,asset,month
  )
  INSERT INTO tf_v1_invoice_months (principal,asset,month,high,low)
    SELECT principal,asset,month,CAST(CAST((d8 + ((d7 + ((d6 + ((d5 + ((d4 + ((d3 + ((d2 + ((d1 + ((d0 + 0)/10000))/10000))/10000))/10000))/10000))/10000))/10000))/10000)) AS TEXT) || printf('%04d',(d7 + ((d6 + ((d5 + ((d4 + ((d3 + ((d2 + ((d1 + ((d0 + 0)/10000))/10000))/10000))/10000))/10000))/10000))/10000))%10000) || printf('%04d',(d6 + ((d5 + ((d4 + ((d3 + ((d2 + ((d1 + ((d0 + 0)/10000))/10000))/10000))/10000))/10000))/10000))%10000) || printf('%04d',(d5 + ((d4 + ((d3 + ((d2 + ((d1 + ((d0 + 0)/10000))/10000))/10000))/10000))/10000))%10000) || printf('%04d',(d4 + ((d3 + ((d2 + ((d1 + ((d0 + 0)/10000))/10000))/10000))/10000))%10000) AS INTEGER),
      CAST(printf('%04d',(d3 + ((d2 + ((d1 + ((d0 + 0)/10000))/10000))/10000))%10000) || printf('%04d',(d2 + ((d1 + ((d0 + 0)/10000))/10000))%10000) || printf('%04d',(d1 + ((d0 + 0)/10000))%10000) || printf('%04d',(d0 + 0)%10000) AS INTEGER) FROM sums
    UNION ALL SELECT '', '', '', 0, 0 FROM seed;
