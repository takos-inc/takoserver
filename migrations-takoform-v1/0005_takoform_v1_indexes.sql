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
