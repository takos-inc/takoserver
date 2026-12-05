CREATE TABLE IF NOT EXISTS tf_v1_worker_native_effects (
    operation_id TEXT PRIMARY KEY REFERENCES tf_v1_operations(id),
    resource_uid TEXT NOT NULL,
    principal TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK (generation >= 1),
    native_identity TEXT NOT NULL CHECK (
      length(native_identity) BETWEEN 5 AND 255 AND instr(native_identity, char(0)) = 0 AND substr(native_identity, 1, 4) = 'v1w-'
    ),
    closure_digest TEXT NOT NULL CHECK ((length(closure_digest) = 71 AND instr(closure_digest, char(0)) = 0 AND substr(closure_digest, 1, 7) = 'sha256:' AND substr(closure_digest, 8) NOT GLOB '*[^0-9a-f]*')),
    confirmed_receipt TEXT CHECK ((confirmed_receipt IS NULL OR (length(confirmed_receipt) BETWEEN 1 AND 512 AND instr(confirmed_receipt, char(0)) = 0))),
    state TEXT NOT NULL CHECK (state IN ('intent', 'confirmed')),
    lease_token TEXT NOT NULL CHECK ((length(lease_token) BETWEEN 1 AND 255 AND instr(lease_token, char(0)) = 0)),
    updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
    CHECK ((state = 'intent' AND confirmed_receipt IS NULL) OR (state = 'confirmed' AND confirmed_receipt IS NOT NULL)),
    FOREIGN KEY (principal, resource_uid) REFERENCES tf_v1_resources (principal, uid)
  ) STRICT;

CREATE INDEX IF NOT EXISTS tf_v1_worker_native_effects_resource
    ON tf_v1_worker_native_effects (principal, resource_uid, generation DESC, operation_id);

CREATE INDEX IF NOT EXISTS tf_v1_worker_native_effects_identity
    ON tf_v1_worker_native_effects (native_identity, operation_id);

CREATE TRIGGER IF NOT EXISTS tf_v1_worker_native_effects_insert_guard
  BEFORE INSERT ON tf_v1_worker_native_effects
  WHEN NEW.state <> 'intent' OR NOT EXISTS (
    SELECT 1 FROM tf_v1_operations op
    JOIN tf_v1_resources r ON r.uid = op.resource_uid
    WHERE op.id = NEW.operation_id
      AND op.principal = NEW.principal
      AND op.resource_uid = NEW.resource_uid
      AND op.generation = NEW.generation
      AND op.action IN ('create', 'update')
      AND op.status = 'pending'
      AND op.dispatch_possible = 1
      AND op.lease_token IS NOT NULL
      AND op.lease_token = NEW.lease_token
      AND op.lease_until_ms > (CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER))
      AND r.principal = op.principal
      AND r.busy_operation = op.id
      AND r.last_operation = op.id
      AND r.generation = op.generation
      AND r.deleted_at IS NULL
  )
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_worker_native_effect_writer_fenced');
  END;

CREATE TRIGGER IF NOT EXISTS tf_v1_worker_native_effects_update_guard
  BEFORE UPDATE ON tf_v1_worker_native_effects
  WHEN OLD.state <> 'intent'
    OR NEW.state <> 'confirmed'
    OR NEW.operation_id IS NOT OLD.operation_id
    OR NEW.resource_uid IS NOT OLD.resource_uid
    OR NEW.principal IS NOT OLD.principal
    OR NEW.generation <> OLD.generation
    OR NEW.native_identity IS NOT OLD.native_identity
    OR NEW.closure_digest IS NOT OLD.closure_digest
    OR NOT EXISTS (
    SELECT 1 FROM tf_v1_operations op
    JOIN tf_v1_resources r ON r.uid = op.resource_uid
    WHERE op.id = NEW.operation_id
      AND op.principal = NEW.principal
      AND op.resource_uid = NEW.resource_uid
      AND op.generation = NEW.generation
      AND op.action IN ('create', 'update')
      AND op.status = 'pending'
      AND op.dispatch_possible = 1
      AND op.lease_token IS NOT NULL
      AND op.lease_token = NEW.lease_token
      AND op.lease_until_ms > (CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER))
      AND r.principal = op.principal
      AND r.busy_operation = op.id
      AND r.last_operation = op.id
      AND r.generation = op.generation
      AND r.deleted_at IS NULL
  )
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_worker_native_effect_update_fenced');
  END;

CREATE TRIGGER IF NOT EXISTS tf_v1_worker_native_effects_no_delete
  BEFORE DELETE ON tf_v1_worker_native_effects
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_worker_native_effect_immutable');
  END;

CREATE TABLE IF NOT EXISTS tf_v1_worker_native_deletions (
    operation_id TEXT NOT NULL REFERENCES tf_v1_operations(id),
    native_identity TEXT NOT NULL CHECK ((length(native_identity) BETWEEN 1 AND 255 AND instr(native_identity, char(0)) = 0)),
    resource_uid TEXT NOT NULL,
    principal TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'deleted')),
    lease_token TEXT NOT NULL CHECK ((length(lease_token) BETWEEN 1 AND 255 AND instr(lease_token, char(0)) = 0)),
    updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
    PRIMARY KEY (operation_id, native_identity),
    FOREIGN KEY (principal, resource_uid) REFERENCES tf_v1_resources (principal, uid)
  ) STRICT;

CREATE INDEX IF NOT EXISTS tf_v1_worker_native_deletions_resource
    ON tf_v1_worker_native_deletions (principal, resource_uid, state, operation_id);

CREATE TRIGGER IF NOT EXISTS tf_v1_worker_native_deletions_insert_guard
  BEFORE INSERT ON tf_v1_worker_native_deletions
  WHEN NEW.state <> 'pending' OR NOT EXISTS (
    SELECT 1 FROM tf_v1_operations op
    JOIN tf_v1_resources r ON r.uid = op.resource_uid
    WHERE op.id = NEW.operation_id
      AND op.principal = NEW.principal
      AND op.resource_uid = NEW.resource_uid
      AND op.action IN ('update', 'delete')
      AND op.status = 'pending'
      AND op.dispatch_possible = 1
      AND op.lease_token IS NOT NULL
      AND op.lease_token = NEW.lease_token
      AND op.lease_until_ms > (CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER))
      AND r.principal = op.principal
      AND r.busy_operation = op.id
      AND r.last_operation = op.id
      AND r.generation = op.generation
      AND r.deleted_at IS NULL
  )
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_worker_native_deletion_writer_fenced');
  END;

CREATE TRIGGER IF NOT EXISTS tf_v1_worker_native_deletions_update_guard
  BEFORE UPDATE ON tf_v1_worker_native_deletions
  WHEN OLD.state <> 'pending'
    OR NEW.state <> 'deleted'
    OR NEW.operation_id IS NOT OLD.operation_id
    OR NEW.native_identity IS NOT OLD.native_identity
    OR NEW.resource_uid IS NOT OLD.resource_uid
    OR NEW.principal IS NOT OLD.principal
    OR NOT EXISTS (
    SELECT 1 FROM tf_v1_operations op
    JOIN tf_v1_resources r ON r.uid = op.resource_uid
    WHERE op.id = NEW.operation_id
      AND op.principal = NEW.principal
      AND op.resource_uid = NEW.resource_uid
      AND op.action IN ('update', 'delete')
      AND op.status = 'pending'
      AND op.dispatch_possible = 1
      AND op.lease_token IS NOT NULL
      AND op.lease_token = NEW.lease_token
      AND op.lease_until_ms > (CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER))
      AND r.principal = op.principal
      AND r.busy_operation = op.id
      AND r.last_operation = op.id
      AND r.generation = op.generation
      AND r.deleted_at IS NULL
  )
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_worker_native_deletion_update_fenced');
  END;

CREATE TRIGGER IF NOT EXISTS tf_v1_worker_native_deletions_no_delete
  BEFORE DELETE ON tf_v1_worker_native_deletions
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_worker_native_deletion_immutable');
  END;

CREATE TABLE IF NOT EXISTS tf_v1_worker_version_configured_inputs (
    operation_id TEXT PRIMARY KEY REFERENCES tf_v1_operations(id),
    resource_uid TEXT NOT NULL,
    principal TEXT NOT NULL,
    sealed_json TEXT NOT NULL CHECK (length(sealed_json) BETWEEN 2 AND 131072 AND instr(sealed_json, char(0)) = 0 AND json_valid(sealed_json)),
    lease_token TEXT NOT NULL CHECK ((length(lease_token) BETWEEN 1 AND 255 AND instr(lease_token, char(0)) = 0)),
    updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
    FOREIGN KEY (principal, resource_uid) REFERENCES tf_v1_resources (principal, uid)
  ) STRICT;

CREATE INDEX IF NOT EXISTS tf_v1_worker_version_configured_inputs_resource
    ON tf_v1_worker_version_configured_inputs (principal, resource_uid);

CREATE TRIGGER IF NOT EXISTS tf_v1_worker_version_configured_inputs_insert_guard
  BEFORE INSERT ON tf_v1_worker_version_configured_inputs
  WHEN NOT EXISTS (
    SELECT 1 FROM tf_v1_operations op
    JOIN tf_v1_resources r ON r.uid = op.resource_uid
    WHERE op.id = NEW.operation_id
      AND op.principal = NEW.principal
      AND op.resource_uid = NEW.resource_uid
      AND op.action IN ('create', 'update')
      AND op.status = 'pending'
      AND op.dispatch_possible = 1
      AND op.lease_token IS NOT NULL
      AND op.lease_token = NEW.lease_token
      AND op.lease_until_ms > (CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER))
      AND r.principal = op.principal
      AND r.busy_operation = op.id
      AND r.last_operation = op.id
      AND r.generation = op.generation
      AND r.deleted_at IS NULL
  )
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_worker_version_configured_inputs_writer_fenced');
  END;

CREATE TRIGGER IF NOT EXISTS tf_v1_worker_version_configured_inputs_update_guard
  BEFORE UPDATE ON tf_v1_worker_version_configured_inputs
  WHEN NEW.operation_id IS NOT OLD.operation_id
    OR NEW.resource_uid IS NOT OLD.resource_uid
    OR NEW.principal IS NOT OLD.principal
    OR NOT EXISTS (
    SELECT 1 FROM tf_v1_operations op
    JOIN tf_v1_resources r ON r.uid = op.resource_uid
    WHERE op.id = NEW.operation_id
      AND op.principal = NEW.principal
      AND op.resource_uid = NEW.resource_uid
      AND op.action IN ('create', 'update')
      AND op.status = 'pending'
      AND op.dispatch_possible = 1
      AND op.lease_token IS NOT NULL
      AND op.lease_token = NEW.lease_token
      AND op.lease_until_ms > (CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER))
      AND r.principal = op.principal
      AND r.busy_operation = op.id
      AND r.last_operation = op.id
      AND r.generation = op.generation
      AND r.deleted_at IS NULL
  )
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_worker_version_configured_inputs_update_fenced');
  END;

CREATE TRIGGER IF NOT EXISTS tf_v1_worker_version_configured_inputs_fence_delete
  BEFORE DELETE ON tf_v1_worker_version_configured_inputs
  WHEN NOT EXISTS (
    SELECT 1 FROM tf_v1_operations op
    WHERE op.id = OLD.operation_id
      AND op.status IN ('succeeded', 'failed')
  )
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_worker_version_configured_inputs_active_immutable');
  END;

CREATE TRIGGER IF NOT EXISTS tf_v1_worker_version_configured_inputs_terminal_gc
  AFTER UPDATE OF status ON tf_v1_operations
  WHEN NEW.status IN ('succeeded', 'failed')
  BEGIN
    DELETE FROM tf_v1_worker_version_configured_inputs WHERE operation_id = NEW.id;
  END;

CREATE TABLE IF NOT EXISTS tf_v1_worker_invocations (
    invocation_id TEXT PRIMARY KEY CHECK ((length(invocation_id) BETWEEN 1 AND 128 AND instr(invocation_id, char(0)) = 0)),
    custody_token TEXT NOT NULL CHECK ((length(custody_token) BETWEEN 1 AND 128 AND instr(custody_token, char(0)) = 0)),
    principal TEXT NOT NULL,
    target_key TEXT NOT NULL CHECK ((length(target_key) BETWEEN 1 AND 255 AND instr(target_key, char(0)) = 0)),
    worker_uid TEXT NOT NULL,
    deployment_uid TEXT NOT NULL,
    deployment_generation INTEGER NOT NULL CHECK (deployment_generation >= 1),
    version_uid TEXT NOT NULL,
    version_generation INTEGER NOT NULL CHECK (version_generation >= 1),
    version_operation_id TEXT NOT NULL REFERENCES tf_v1_worker_native_effects(operation_id) CHECK ((length(version_operation_id) BETWEEN 1 AND 128 AND instr(version_operation_id, char(0)) = 0)),
    native_identity TEXT NOT NULL CHECK ((length(native_identity) BETWEEN 1 AND 255 AND instr(native_identity, char(0)) = 0)),
    closure_digest TEXT NOT NULL CHECK ((length(closure_digest) = 71 AND instr(closure_digest, char(0)) = 0 AND substr(closure_digest, 1, 7) = 'sha256:' AND substr(closure_digest, 8) NOT GLOB '*[^0-9a-f]*')),
    confirmed_receipt TEXT NOT NULL CHECK ((length(confirmed_receipt) BETWEEN 1 AND 512 AND instr(confirmed_receipt, char(0)) = 0)),
    ingress_kind TEXT NOT NULL CHECK (ingress_kind IN ('endpoint', 'custom_domain', 'service', 'cron', 'queue')),
    phase TEXT NOT NULL CHECK (phase IN ('admitted', 'send_authorized', 'retired', 'lease_expired_fenced')),
    lease_until_ms INTEGER NOT NULL CHECK (lease_until_ms >= 0),
    body_state TEXT NOT NULL DEFAULT 'open' CHECK (body_state IN ('open', 'streaming', 'closed', 'aborted')),
    sqlite_drain_state TEXT CHECK (sqlite_drain_state IS NULL OR sqlite_drain_state IN ('pending', 'drained')),
    retired_at_ms INTEGER CHECK (retired_at_ms IS NULL OR retired_at_ms >= 0),
    retirement_receipt_digest TEXT CHECK ((retirement_receipt_digest IS NULL OR (length(retirement_receipt_digest) = 71 AND instr(retirement_receipt_digest, char(0)) = 0 AND substr(retirement_receipt_digest, 1, 7) = 'sha256:' AND substr(retirement_receipt_digest, 8) NOT GLOB '*[^0-9a-f]*'))),
    CHECK (
      (phase = 'retired' AND retired_at_ms IS NOT NULL AND retirement_receipt_digest IS NOT NULL AND (sqlite_drain_state IS NULL OR sqlite_drain_state = 'drained'))
      OR (phase = 'lease_expired_fenced' AND retired_at_ms IS NOT NULL AND (retirement_receipt_digest IS NULL OR sqlite_drain_state = 'pending'))
      OR (phase = 'send_authorized' AND (
        (retired_at_ms IS NULL AND retirement_receipt_digest IS NULL)
        OR (sqlite_drain_state IN ('pending', 'drained') AND retired_at_ms IS NOT NULL AND retirement_receipt_digest IS NOT NULL)
      ))
      OR (phase = 'admitted' AND retired_at_ms IS NULL AND retirement_receipt_digest IS NULL)
    ),
    FOREIGN KEY (principal, worker_uid) REFERENCES tf_v1_resources (principal, uid),
    FOREIGN KEY (principal, deployment_uid) REFERENCES tf_v1_resources (principal, uid),
    FOREIGN KEY (principal, version_uid) REFERENCES tf_v1_resources (principal, uid)
  ) STRICT;

CREATE INDEX IF NOT EXISTS tf_v1_worker_invocations_active_worker
    ON tf_v1_worker_invocations (principal, worker_uid, lease_until_ms)
    WHERE phase IN ('admitted', 'send_authorized');

CREATE INDEX IF NOT EXISTS tf_v1_worker_invocations_active_deployment
    ON tf_v1_worker_invocations (principal, deployment_uid, deployment_generation, lease_until_ms)
    WHERE phase IN ('admitted', 'send_authorized');

CREATE INDEX IF NOT EXISTS tf_v1_worker_invocations_active_version
    ON tf_v1_worker_invocations (principal, version_uid, version_generation, lease_until_ms)
    WHERE phase IN ('admitted', 'send_authorized');

CREATE INDEX IF NOT EXISTS tf_v1_worker_invocations_active_lease
    ON tf_v1_worker_invocations (lease_until_ms)
    WHERE phase IN ('admitted', 'send_authorized');

CREATE TRIGGER IF NOT EXISTS tf_v1_worker_invocations_insert_guard
  BEFORE INSERT ON tf_v1_worker_invocations
  WHEN NEW.phase <> 'admitted'
    OR NEW.retired_at_ms IS NOT NULL
    OR NEW.retirement_receipt_digest IS NOT NULL
    OR NEW.sqlite_drain_state IS NOT NULL
    OR NOT EXISTS (
      SELECT 1 FROM tf_v1_worker_native_effects e
      WHERE e.operation_id = NEW.version_operation_id
        AND e.principal = NEW.principal
        AND e.resource_uid = NEW.version_uid
        AND e.generation = NEW.version_generation
        AND e.native_identity = NEW.native_identity
        AND e.closure_digest = NEW.closure_digest
        AND e.confirmed_receipt = NEW.confirmed_receipt
        AND e.state = 'confirmed'
    )
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_worker_invocation_insert_invalid');
  END;

CREATE TRIGGER IF NOT EXISTS tf_v1_worker_invocations_monotonic
  BEFORE UPDATE ON tf_v1_worker_invocations
  WHEN NEW.invocation_id IS NOT OLD.invocation_id
    OR NEW.custody_token IS NOT OLD.custody_token
    OR NEW.principal IS NOT OLD.principal
    OR NEW.target_key IS NOT OLD.target_key
    OR NEW.worker_uid IS NOT OLD.worker_uid
    OR NEW.deployment_uid IS NOT OLD.deployment_uid
    OR NEW.deployment_generation <> OLD.deployment_generation
    OR NEW.version_uid IS NOT OLD.version_uid
    OR NEW.version_generation <> OLD.version_generation
    OR NEW.version_operation_id IS NOT OLD.version_operation_id
    OR NEW.native_identity IS NOT OLD.native_identity
    OR NEW.closure_digest IS NOT OLD.closure_digest
    OR NEW.confirmed_receipt IS NOT OLD.confirmed_receipt
    OR NEW.ingress_kind IS NOT OLD.ingress_kind
    OR OLD.phase IN ('retired', 'lease_expired_fenced')
    OR (NEW.phase = 'admitted' AND OLD.phase <> 'admitted')
    OR (NEW.phase = 'send_authorized' AND OLD.phase NOT IN ('admitted', 'send_authorized'))
    OR (NEW.phase = 'lease_expired_fenced' AND OLD.lease_until_ms > (CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER)))
    OR (NEW.phase = 'lease_expired_fenced' AND NEW.retirement_receipt_digest IS NOT OLD.retirement_receipt_digest)
    OR (NEW.phase IN ('admitted', 'send_authorized') AND NEW.lease_until_ms < OLD.lease_until_ms)
    OR (NEW.phase IN ('retired', 'lease_expired_fenced') AND NEW.lease_until_ms <> OLD.lease_until_ms)
    OR (
      (NEW.phase IN ('admitted', 'send_authorized') OR NEW.sqlite_drain_state IS NOT OLD.sqlite_drain_state)
      AND NOT (
  OLD.phase = 'send_authorized'
  AND OLD.retirement_receipt_digest IS NOT NULL
  AND NEW.lease_until_ms = OLD.lease_until_ms
  AND (
    (OLD.sqlite_drain_state = 'pending' AND NEW.sqlite_drain_state = 'drained' AND NEW.phase IN ('send_authorized', 'retired'))
    OR (OLD.sqlite_drain_state = 'drained' AND NEW.sqlite_drain_state = 'drained' AND NEW.phase = 'retired')
  )
)
      AND (OLD.lease_until_ms <= (CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER)) OR NEW.lease_until_ms <= (CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER)))
    )
    OR (NEW.phase = 'retired' AND OLD.retirement_receipt_digest IS NULL AND OLD.lease_until_ms <= (CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER)))
    OR (OLD.body_state IN ('closed', 'aborted') AND NEW.body_state <> OLD.body_state)
    OR (OLD.body_state = 'streaming' AND NEW.body_state = 'open')
    OR (OLD.retirement_receipt_digest IS NOT NULL AND (NEW.retirement_receipt_digest IS NOT OLD.retirement_receipt_digest OR NEW.retired_at_ms IS NOT OLD.retired_at_ms))
    OR (
      OLD.retirement_receipt_digest IS NULL
      AND NEW.retirement_receipt_digest IS NOT NULL
      AND NOT (
        NEW.phase = 'retired'
        OR (NEW.phase = 'send_authorized' AND OLD.sqlite_drain_state = 'pending' AND NEW.sqlite_drain_state = 'pending')
      )
    )
    OR (OLD.sqlite_drain_state = 'pending' AND NEW.phase <> 'lease_expired_fenced' AND NEW.sqlite_drain_state NOT IN ('pending', 'drained'))
    OR (OLD.sqlite_drain_state = 'drained' AND NEW.sqlite_drain_state IS NOT 'drained')
    OR (NEW.sqlite_drain_state IS NOT NULL AND OLD.sqlite_drain_state IS NULL AND (NEW.phase <> 'send_authorized' OR NEW.sqlite_drain_state <> 'pending'))
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_worker_invocation_transition_invalid');
  END;

CREATE TRIGGER IF NOT EXISTS tf_v1_worker_invocations_no_active_delete
  BEFORE DELETE ON tf_v1_worker_invocations
  WHEN OLD.phase IN ('admitted', 'send_authorized')
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_worker_invocation_active_immutable');
  END;

CREATE TABLE IF NOT EXISTS tf_v1_worker_cron_matches (
    trigger_uid TEXT NOT NULL REFERENCES tf_v1_resources(uid),
    scheduled_minute_ms INTEGER NOT NULL CHECK (scheduled_minute_ms >= 0 AND scheduled_minute_ms % 60000 = 0),
    lease_token TEXT NOT NULL CHECK ((length(lease_token) BETWEEN 1 AND 255 AND instr(lease_token, char(0)) = 0)),
    lease_until_ms INTEGER NOT NULL CHECK (lease_until_ms >= 0),
    attempt INTEGER NOT NULL DEFAULT 1 CHECK (attempt >= 1),
    status TEXT NOT NULL CHECK (status IN ('claimed', 'dispatched', 'succeeded', 'failed')),
    invocation_id TEXT REFERENCES tf_v1_worker_invocations(invocation_id),
    updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
    PRIMARY KEY (trigger_uid, scheduled_minute_ms),
    CHECK (status <> 'dispatched' OR invocation_id IS NOT NULL)
  ) STRICT;

CREATE INDEX IF NOT EXISTS tf_v1_worker_cron_matches_status
    ON tf_v1_worker_cron_matches (trigger_uid, status, scheduled_minute_ms DESC);

CREATE TRIGGER IF NOT EXISTS tf_v1_worker_cron_matches_monotonic
  BEFORE UPDATE ON tf_v1_worker_cron_matches
  WHEN NEW.trigger_uid IS NOT OLD.trigger_uid
    OR NEW.scheduled_minute_ms <> OLD.scheduled_minute_ms
    OR OLD.status IN ('succeeded', 'failed')
    OR (OLD.status = 'dispatched' AND NEW.status = 'claimed')
    OR NEW.attempt < OLD.attempt
    OR (NEW.status = 'claimed' AND (
      OLD.status <> 'claimed'
      OR OLD.lease_until_ms > (CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER))
      OR NEW.lease_until_ms <= (CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER))
      OR NEW.attempt <> OLD.attempt + 1
      OR NEW.invocation_id IS NOT NULL
    ))
    OR (NEW.status = 'dispatched' AND (
      OLD.status <> 'claimed'
      OR NEW.lease_token IS NOT OLD.lease_token
      OR OLD.lease_until_ms <= (CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER))
      OR NEW.attempt <> OLD.attempt
    ))
    OR (NEW.status IN ('succeeded', 'failed') AND (
      NEW.lease_token IS NOT OLD.lease_token
      OR NEW.attempt <> OLD.attempt
      OR (OLD.status = 'claimed' AND OLD.lease_until_ms <= (CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER)))
      OR (OLD.invocation_id IS NOT NULL AND NEW.invocation_id IS NOT OLD.invocation_id)
    ))
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_worker_cron_match_transition_invalid');
  END;

CREATE TABLE IF NOT EXISTS tf_v1_custom_domains (
    resource_uid TEXT PRIMARY KEY,
    principal TEXT NOT NULL,
    hostname TEXT NOT NULL CHECK (length(hostname) BETWEEN 1 AND 253 AND instr(hostname, char(0)) = 0 AND hostname = lower(hostname)),
    cloudflare_hostname_id TEXT CHECK ((cloudflare_hostname_id IS NULL OR (length(cloudflare_hostname_id) BETWEEN 1 AND 255 AND instr(cloudflare_hostname_id, char(0)) = 0))),
    status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'pending_deletion', 'moved', 'deleted', 'failed')),
    ssl_status TEXT NOT NULL CHECK (ssl_status IN ('initializing', 'pending_validation', 'pending_issuance', 'pending_deployment', 'active', 'validation_timed_out', 'deleted', 'failed')),
    verification_records_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(verification_records_json) AND json_type(verification_records_json) = 'array'),
    active_operation_id TEXT REFERENCES tf_v1_operations(id),
    deleted_at_ms INTEGER CHECK (deleted_at_ms IS NULL OR deleted_at_ms >= 0),
    updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
    FOREIGN KEY (principal, resource_uid) REFERENCES tf_v1_resources (principal, uid)
  ) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS tf_v1_custom_domains_active_hostname
    ON tf_v1_custom_domains (hostname) WHERE deleted_at_ms IS NULL;

CREATE INDEX IF NOT EXISTS tf_v1_custom_domains_principal
    ON tf_v1_custom_domains (principal, resource_uid) WHERE deleted_at_ms IS NULL;

CREATE INDEX IF NOT EXISTS tf_v1_custom_domains_cf_id
    ON tf_v1_custom_domains (cloudflare_hostname_id) WHERE cloudflare_hostname_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS tf_v1_resources_active_worker_deployment
    ON tf_v1_resources (principal, json_extract(confirmed_spec_json, '$.worker.resourceUid'), uid)
    WHERE form_url = 'https://edge.forms.takoform.com/forms/WorkerDeployment/1.0.0/'
      AND deleted_at IS NULL
      AND confirmed_generation IS NOT NULL
      AND phase <> 'deleting'
      AND json_extract(observed_json, '$.active') = 1;
