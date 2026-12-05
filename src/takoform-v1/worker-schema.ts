import type { Sql } from "../ports.ts";

const DB_NOW_MS =
  "(CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER))";

function sha256DigestCheck(column: string, nullable = false): string {
  const valid = `(length(${column}) = 71 AND instr(${column}, char(0)) = 0 AND substr(${column}, 1, 7) = 'sha256:' AND substr(${column}, 8) NOT GLOB '*[^0-9a-f]*')`;
  return nullable ? `(${column} IS NULL OR ${valid})` : valid;
}

function boundedTextCheck(column: string, min: number, max: number, nullable = false): string {
  const valid = `(length(${column}) BETWEEN ${min} AND ${max} AND instr(${column}, char(0)) = 0)`;
  return nullable ? `(${column} IS NULL OR ${valid})` : valid;
}

const PARKED_INVOCATION_SQLITE_DRAIN_TRANSITION = `(
  OLD.phase = 'send_authorized'
  AND OLD.retirement_receipt_digest IS NOT NULL
  AND NEW.lease_until_ms = OLD.lease_until_ms
  AND (
    (OLD.sqlite_drain_state = 'pending' AND NEW.sqlite_drain_state = 'drained' AND NEW.phase IN ('send_authorized', 'retired'))
    OR (OLD.sqlite_drain_state = 'drained' AND NEW.sqlite_drain_state = 'drained' AND NEW.phase = 'retired')
  )
)`;

function activeV1LeasePredicate(input: {
  readonly resourceUidExpr: string;
  readonly actions: string;
  readonly checkGeneration?: boolean;
}): string {
  return `EXISTS (
    SELECT 1 FROM tf_v1_operations op
    JOIN tf_v1_resources r ON r.uid = op.resource_uid
    WHERE op.id = NEW.operation_id
      AND op.principal = NEW.principal
      AND op.resource_uid = ${input.resourceUidExpr}${
        input.checkGeneration ? "\n      AND op.generation = NEW.generation" : ""
      }
      AND op.action IN (${input.actions})
      AND op.status = 'pending'
      AND op.dispatch_possible = 1
      AND op.lease_token IS NOT NULL
      AND op.lease_token = NEW.lease_token
      AND op.lease_until_ms > ${DB_NOW_MS}
      AND r.principal = op.principal
      AND r.busy_operation = op.id
      AND r.last_operation = op.id
      AND r.generation = op.generation
      AND r.deleted_at IS NULL
  )`;
}

/** Additive v1 Worker custody, invocation, cron-match, and custom-domain schema (0002). */
export const TAKOFORM_V1_WORKERS_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS tf_v1_worker_native_effects (
    operation_id TEXT PRIMARY KEY REFERENCES tf_v1_operations(id),
    resource_uid TEXT NOT NULL,
    principal TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK (generation >= 1),
    native_identity TEXT NOT NULL CHECK (
      length(native_identity) BETWEEN 5 AND 255 AND instr(native_identity, char(0)) = 0 AND substr(native_identity, 1, 4) = 'v1w-'
    ),
    closure_digest TEXT NOT NULL CHECK (${sha256DigestCheck("closure_digest")}),
    confirmed_receipt TEXT CHECK (${boundedTextCheck("confirmed_receipt", 1, 512, true)}),
    state TEXT NOT NULL CHECK (state IN ('intent', 'confirmed')),
    lease_token TEXT NOT NULL CHECK (${boundedTextCheck("lease_token", 1, 255)}),
    updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
    CHECK ((state = 'intent' AND confirmed_receipt IS NULL) OR (state = 'confirmed' AND confirmed_receipt IS NOT NULL)),
    FOREIGN KEY (principal, resource_uid) REFERENCES tf_v1_resources (principal, uid)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS tf_v1_worker_native_effects_resource
    ON tf_v1_worker_native_effects (principal, resource_uid, generation DESC, operation_id)`,
  `CREATE INDEX IF NOT EXISTS tf_v1_worker_native_effects_identity
    ON tf_v1_worker_native_effects (native_identity, operation_id)`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_worker_native_effects_insert_guard
  BEFORE INSERT ON tf_v1_worker_native_effects
  WHEN NEW.state <> 'intent' OR NOT ${activeV1LeasePredicate({
    resourceUidExpr: "NEW.resource_uid",
    actions: "'create', 'update'",
    checkGeneration: true,
  })}
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_worker_native_effect_writer_fenced');
  END`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_worker_native_effects_update_guard
  BEFORE UPDATE ON tf_v1_worker_native_effects
  WHEN OLD.state <> 'intent'
    OR NEW.state <> 'confirmed'
    OR NEW.operation_id IS NOT OLD.operation_id
    OR NEW.resource_uid IS NOT OLD.resource_uid
    OR NEW.principal IS NOT OLD.principal
    OR NEW.generation <> OLD.generation
    OR NEW.native_identity IS NOT OLD.native_identity
    OR NEW.closure_digest IS NOT OLD.closure_digest
    OR NOT ${activeV1LeasePredicate({
      resourceUidExpr: "NEW.resource_uid",
      actions: "'create', 'update'",
      checkGeneration: true,
    })}
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_worker_native_effect_update_fenced');
  END`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_worker_native_effects_no_delete
  BEFORE DELETE ON tf_v1_worker_native_effects
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_worker_native_effect_immutable');
  END`,

  `CREATE TABLE IF NOT EXISTS tf_v1_worker_native_deletions (
    operation_id TEXT NOT NULL REFERENCES tf_v1_operations(id),
    native_identity TEXT NOT NULL CHECK (${boundedTextCheck("native_identity", 1, 255)}),
    resource_uid TEXT NOT NULL,
    principal TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'deleted')),
    lease_token TEXT NOT NULL CHECK (${boundedTextCheck("lease_token", 1, 255)}),
    updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
    PRIMARY KEY (operation_id, native_identity),
    FOREIGN KEY (principal, resource_uid) REFERENCES tf_v1_resources (principal, uid)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS tf_v1_worker_native_deletions_resource
    ON tf_v1_worker_native_deletions (principal, resource_uid, state, operation_id)`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_worker_native_deletions_insert_guard
  BEFORE INSERT ON tf_v1_worker_native_deletions
  WHEN NEW.state <> 'pending' OR NOT ${activeV1LeasePredicate({
    resourceUidExpr: "NEW.resource_uid",
    actions: "'update', 'delete'",
  })}
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_worker_native_deletion_writer_fenced');
  END`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_worker_native_deletions_update_guard
  BEFORE UPDATE ON tf_v1_worker_native_deletions
  WHEN OLD.state <> 'pending'
    OR NEW.state <> 'deleted'
    OR NEW.operation_id IS NOT OLD.operation_id
    OR NEW.native_identity IS NOT OLD.native_identity
    OR NEW.resource_uid IS NOT OLD.resource_uid
    OR NEW.principal IS NOT OLD.principal
    OR NOT ${activeV1LeasePredicate({
      resourceUidExpr: "NEW.resource_uid",
      actions: "'update', 'delete'",
    })}
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_worker_native_deletion_update_fenced');
  END`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_worker_native_deletions_no_delete
  BEFORE DELETE ON tf_v1_worker_native_deletions
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_worker_native_deletion_immutable');
  END`,

  `CREATE TABLE IF NOT EXISTS tf_v1_worker_version_configured_inputs (
    operation_id TEXT PRIMARY KEY REFERENCES tf_v1_operations(id),
    resource_uid TEXT NOT NULL,
    principal TEXT NOT NULL,
    sealed_json TEXT NOT NULL CHECK (length(sealed_json) BETWEEN 2 AND 131072 AND instr(sealed_json, char(0)) = 0 AND json_valid(sealed_json)),
    lease_token TEXT NOT NULL CHECK (${boundedTextCheck("lease_token", 1, 255)}),
    updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
    FOREIGN KEY (principal, resource_uid) REFERENCES tf_v1_resources (principal, uid)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS tf_v1_worker_version_configured_inputs_resource
    ON tf_v1_worker_version_configured_inputs (principal, resource_uid)`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_worker_version_configured_inputs_insert_guard
  BEFORE INSERT ON tf_v1_worker_version_configured_inputs
  WHEN NOT ${activeV1LeasePredicate({
    resourceUidExpr: "NEW.resource_uid",
    actions: "'create', 'update'",
  })}
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_worker_version_configured_inputs_writer_fenced');
  END`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_worker_version_configured_inputs_update_guard
  BEFORE UPDATE ON tf_v1_worker_version_configured_inputs
  WHEN NEW.operation_id IS NOT OLD.operation_id
    OR NEW.resource_uid IS NOT OLD.resource_uid
    OR NEW.principal IS NOT OLD.principal
    OR NOT ${activeV1LeasePredicate({
      resourceUidExpr: "NEW.resource_uid",
      actions: "'create', 'update'",
    })}
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_worker_version_configured_inputs_update_fenced');
  END`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_worker_version_configured_inputs_fence_delete
  BEFORE DELETE ON tf_v1_worker_version_configured_inputs
  WHEN NOT EXISTS (
    SELECT 1 FROM tf_v1_operations op
    WHERE op.id = OLD.operation_id
      AND op.status IN ('succeeded', 'failed')
  )
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_worker_version_configured_inputs_active_immutable');
  END`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_worker_version_configured_inputs_terminal_gc
  AFTER UPDATE OF status ON tf_v1_operations
  WHEN NEW.status IN ('succeeded', 'failed')
  BEGIN
    DELETE FROM tf_v1_worker_version_configured_inputs WHERE operation_id = NEW.id;
  END`,

  `CREATE TABLE IF NOT EXISTS tf_v1_worker_invocations (
    invocation_id TEXT PRIMARY KEY CHECK (${boundedTextCheck("invocation_id", 1, 128)}),
    custody_token TEXT NOT NULL CHECK (${boundedTextCheck("custody_token", 1, 128)}),
    principal TEXT NOT NULL,
    target_key TEXT NOT NULL CHECK (${boundedTextCheck("target_key", 1, 255)}),
    worker_uid TEXT NOT NULL,
    deployment_uid TEXT NOT NULL,
    deployment_generation INTEGER NOT NULL CHECK (deployment_generation >= 1),
    version_uid TEXT NOT NULL,
    version_generation INTEGER NOT NULL CHECK (version_generation >= 1),
    version_operation_id TEXT NOT NULL REFERENCES tf_v1_worker_native_effects(operation_id) CHECK (${boundedTextCheck("version_operation_id", 1, 128)}),
    native_identity TEXT NOT NULL CHECK (${boundedTextCheck("native_identity", 1, 255)}),
    closure_digest TEXT NOT NULL CHECK (${sha256DigestCheck("closure_digest")}),
    confirmed_receipt TEXT NOT NULL CHECK (${boundedTextCheck("confirmed_receipt", 1, 512)}),
    ingress_kind TEXT NOT NULL CHECK (ingress_kind IN ('endpoint', 'custom_domain', 'service', 'cron', 'queue')),
    phase TEXT NOT NULL CHECK (phase IN ('admitted', 'send_authorized', 'retired', 'lease_expired_fenced')),
    lease_until_ms INTEGER NOT NULL CHECK (lease_until_ms >= 0),
    body_state TEXT NOT NULL DEFAULT 'open' CHECK (body_state IN ('open', 'streaming', 'closed', 'aborted')),
    sqlite_drain_state TEXT CHECK (sqlite_drain_state IS NULL OR sqlite_drain_state IN ('pending', 'drained')),
    retired_at_ms INTEGER CHECK (retired_at_ms IS NULL OR retired_at_ms >= 0),
    retirement_receipt_digest TEXT CHECK (${sha256DigestCheck("retirement_receipt_digest", true)}),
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
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS tf_v1_worker_invocations_active_worker
    ON tf_v1_worker_invocations (principal, worker_uid, lease_until_ms)
    WHERE phase IN ('admitted', 'send_authorized')`,
  `CREATE INDEX IF NOT EXISTS tf_v1_worker_invocations_active_deployment
    ON tf_v1_worker_invocations (principal, deployment_uid, deployment_generation, lease_until_ms)
    WHERE phase IN ('admitted', 'send_authorized')`,
  `CREATE INDEX IF NOT EXISTS tf_v1_worker_invocations_active_version
    ON tf_v1_worker_invocations (principal, version_uid, version_generation, lease_until_ms)
    WHERE phase IN ('admitted', 'send_authorized')`,
  `CREATE INDEX IF NOT EXISTS tf_v1_worker_invocations_active_lease
    ON tf_v1_worker_invocations (lease_until_ms)
    WHERE phase IN ('admitted', 'send_authorized')`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_worker_invocations_insert_guard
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
  END`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_worker_invocations_monotonic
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
    OR (NEW.phase = 'lease_expired_fenced' AND OLD.lease_until_ms > ${DB_NOW_MS})
    OR (NEW.phase = 'lease_expired_fenced' AND NEW.retirement_receipt_digest IS NOT OLD.retirement_receipt_digest)
    OR (NEW.phase IN ('admitted', 'send_authorized') AND NEW.lease_until_ms < OLD.lease_until_ms)
    OR (NEW.phase IN ('retired', 'lease_expired_fenced') AND NEW.lease_until_ms <> OLD.lease_until_ms)
    OR (
      (NEW.phase IN ('admitted', 'send_authorized') OR NEW.sqlite_drain_state IS NOT OLD.sqlite_drain_state)
      AND NOT ${PARKED_INVOCATION_SQLITE_DRAIN_TRANSITION}
      AND (OLD.lease_until_ms <= ${DB_NOW_MS} OR NEW.lease_until_ms <= ${DB_NOW_MS})
    )
    OR (NEW.phase = 'retired' AND OLD.retirement_receipt_digest IS NULL AND OLD.lease_until_ms <= ${DB_NOW_MS})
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
  END`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_worker_invocations_no_active_delete
  BEFORE DELETE ON tf_v1_worker_invocations
  WHEN OLD.phase IN ('admitted', 'send_authorized')
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_worker_invocation_active_immutable');
  END`,

  `CREATE TABLE IF NOT EXISTS tf_v1_worker_cron_matches (
    trigger_uid TEXT NOT NULL REFERENCES tf_v1_resources(uid),
    scheduled_minute_ms INTEGER NOT NULL CHECK (scheduled_minute_ms >= 0 AND scheduled_minute_ms % 60000 = 0),
    lease_token TEXT NOT NULL CHECK (${boundedTextCheck("lease_token", 1, 255)}),
    lease_until_ms INTEGER NOT NULL CHECK (lease_until_ms >= 0),
    attempt INTEGER NOT NULL DEFAULT 1 CHECK (attempt >= 1),
    status TEXT NOT NULL CHECK (status IN ('claimed', 'dispatched', 'succeeded', 'failed')),
    invocation_id TEXT REFERENCES tf_v1_worker_invocations(invocation_id),
    updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
    PRIMARY KEY (trigger_uid, scheduled_minute_ms),
    CHECK (status <> 'dispatched' OR invocation_id IS NOT NULL)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS tf_v1_worker_cron_matches_status
    ON tf_v1_worker_cron_matches (trigger_uid, status, scheduled_minute_ms DESC)`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_worker_cron_matches_monotonic
  BEFORE UPDATE ON tf_v1_worker_cron_matches
  WHEN NEW.trigger_uid IS NOT OLD.trigger_uid
    OR NEW.scheduled_minute_ms <> OLD.scheduled_minute_ms
    OR OLD.status IN ('succeeded', 'failed')
    OR (OLD.status = 'dispatched' AND NEW.status = 'claimed')
    OR NEW.attempt < OLD.attempt
    OR (NEW.status = 'claimed' AND (
      OLD.status <> 'claimed'
      OR OLD.lease_until_ms > ${DB_NOW_MS}
      OR NEW.lease_until_ms <= ${DB_NOW_MS}
      OR NEW.attempt <> OLD.attempt + 1
      OR NEW.invocation_id IS NOT NULL
    ))
    OR (NEW.status = 'dispatched' AND (
      OLD.status <> 'claimed'
      OR NEW.lease_token IS NOT OLD.lease_token
      OR OLD.lease_until_ms <= ${DB_NOW_MS}
      OR NEW.attempt <> OLD.attempt
    ))
    OR (NEW.status IN ('succeeded', 'failed') AND (
      NEW.lease_token IS NOT OLD.lease_token
      OR NEW.attempt <> OLD.attempt
      OR (OLD.status = 'claimed' AND OLD.lease_until_ms <= ${DB_NOW_MS})
      OR (OLD.invocation_id IS NOT NULL AND NEW.invocation_id IS NOT OLD.invocation_id)
    ))
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_worker_cron_match_transition_invalid');
  END`,

  `CREATE TABLE IF NOT EXISTS tf_v1_custom_domains (
    resource_uid TEXT PRIMARY KEY,
    principal TEXT NOT NULL,
    hostname TEXT NOT NULL CHECK (length(hostname) BETWEEN 1 AND 253 AND instr(hostname, char(0)) = 0 AND hostname = lower(hostname)),
    cloudflare_hostname_id TEXT CHECK (${boundedTextCheck("cloudflare_hostname_id", 1, 255, true)}),
    status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'pending_deletion', 'moved', 'deleted', 'failed')),
    ssl_status TEXT NOT NULL CHECK (ssl_status IN ('initializing', 'pending_validation', 'pending_issuance', 'pending_deployment', 'active', 'validation_timed_out', 'deleted', 'failed')),
    verification_records_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(verification_records_json) AND json_type(verification_records_json) = 'array'),
    active_operation_id TEXT REFERENCES tf_v1_operations(id),
    deleted_at_ms INTEGER CHECK (deleted_at_ms IS NULL OR deleted_at_ms >= 0),
    updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
    FOREIGN KEY (principal, resource_uid) REFERENCES tf_v1_resources (principal, uid)
  ) STRICT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS tf_v1_custom_domains_active_hostname
    ON tf_v1_custom_domains (hostname) WHERE deleted_at_ms IS NULL`,
  `CREATE INDEX IF NOT EXISTS tf_v1_custom_domains_principal
    ON tf_v1_custom_domains (principal, resource_uid) WHERE deleted_at_ms IS NULL`,
  `CREATE INDEX IF NOT EXISTS tf_v1_custom_domains_cf_id
    ON tf_v1_custom_domains (cloudflare_hostname_id) WHERE cloudflare_hostname_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS tf_v1_resources_active_worker_deployment
    ON tf_v1_resources (principal, json_extract(confirmed_spec_json, '$.worker.resourceUid'), uid)
    WHERE form_url = 'https://edge.forms.takoform.com/forms/WorkerDeployment/1.0.0/'
      AND deleted_at IS NULL
      AND confirmed_generation IS NOT NULL
      AND phase <> 'deleting'
      AND json_extract(observed_json, '$.active') = 1`,
];

export const TAKOFORM_V1_WORKERS_SCHEMA_SQL: string = `${TAKOFORM_V1_WORKERS_SCHEMA_STATEMENTS.join(";\n\n")};\n`;

/** Additive v1 Queue clock cursor, ActorNamespace custody, and DurableWorkflow custody schema (0003). */
export const TAKOFORM_V1_STATEFUL_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS tf_v1_queue_clock_cursors (
    clock_key TEXT PRIMARY KEY CHECK (${boundedTextCheck("clock_key", 1, 128)}),
    last_queue_id TEXT NOT NULL CHECK (${boundedTextCheck("last_queue_id", 0, 255)}),
    updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
  ) STRICT`,

  `CREATE TABLE IF NOT EXISTS tf_v1_actor_namespace_custody (
    namespace_uid TEXT PRIMARY KEY,
    principal TEXT NOT NULL,
    worker_uid TEXT NOT NULL,
    class_name TEXT NOT NULL CHECK (${boundedTextCheck("class_name", 1, 64)}),
    state TEXT NOT NULL CHECK (state IN ('registering', 'registered', 'unregistered')),
    generation INTEGER NOT NULL CHECK (generation >= 1),
    operation_id TEXT NOT NULL REFERENCES tf_v1_operations(id),
    lease_token TEXT NOT NULL CHECK (${boundedTextCheck("lease_token", 1, 255)}),
    updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
    FOREIGN KEY (principal, namespace_uid) REFERENCES tf_v1_resources (principal, uid),
    FOREIGN KEY (principal, worker_uid) REFERENCES tf_v1_resources (principal, uid)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS tf_v1_actor_namespace_custody_worker
    ON tf_v1_actor_namespace_custody (principal, worker_uid, state)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS tf_v1_actor_namespace_custody_active_class
    ON tf_v1_actor_namespace_custody (principal, worker_uid, class_name)
    WHERE state IN ('registering', 'registered')`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_actor_namespace_custody_insert_guard
  BEFORE INSERT ON tf_v1_actor_namespace_custody
  WHEN NEW.state NOT IN ('registering', 'registered') OR NOT ${activeV1LeasePredicate({
    resourceUidExpr: "NEW.namespace_uid",
    actions: "'create', 'update'",
    checkGeneration: true,
  })}
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_actor_namespace_custody_writer_fenced');
  END`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_actor_namespace_custody_update_guard
  BEFORE UPDATE ON tf_v1_actor_namespace_custody
  WHEN OLD.state NOT IN ('registering', 'registered')
    OR (OLD.state = 'registered' AND NEW.state = 'registering')
    OR NEW.namespace_uid IS NOT OLD.namespace_uid
    OR NEW.principal IS NOT OLD.principal
    OR NEW.worker_uid IS NOT OLD.worker_uid
    OR NEW.class_name IS NOT OLD.class_name
    OR NEW.generation < OLD.generation
    OR (NEW.state IN ('registering', 'registered') AND NOT ${activeV1LeasePredicate({
      resourceUidExpr: "NEW.namespace_uid",
      actions: "'create', 'update'",
      checkGeneration: true,
    })})
    OR (NEW.state = 'unregistered' AND NOT ${activeV1LeasePredicate({
      resourceUidExpr: "NEW.namespace_uid",
      actions: "'delete'",
      checkGeneration: true,
    })})
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_actor_namespace_custody_update_fenced');
  END`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_actor_namespace_custody_no_active_delete
  BEFORE DELETE ON tf_v1_actor_namespace_custody
  WHEN OLD.state IN ('registering', 'registered')
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_actor_namespace_custody_active_immutable');
  END`,

  `CREATE TABLE IF NOT EXISTS tf_v1_workflow_custody (
    workflow_uid TEXT PRIMARY KEY,
    principal TEXT NOT NULL,
    worker_uid TEXT NOT NULL,
    class_name TEXT NOT NULL CHECK (${boundedTextCheck("class_name", 1, 64)}),
    state TEXT NOT NULL CHECK (state IN ('registering', 'registered', 'unregistered')),
    generation INTEGER NOT NULL CHECK (generation >= 1),
    operation_id TEXT NOT NULL REFERENCES tf_v1_operations(id),
    lease_token TEXT NOT NULL CHECK (${boundedTextCheck("lease_token", 1, 255)}),
    updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
    FOREIGN KEY (principal, workflow_uid) REFERENCES tf_v1_resources (principal, uid),
    FOREIGN KEY (principal, worker_uid) REFERENCES tf_v1_resources (principal, uid)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS tf_v1_workflow_custody_worker
    ON tf_v1_workflow_custody (principal, worker_uid, state)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS tf_v1_workflow_custody_active_class
    ON tf_v1_workflow_custody (principal, worker_uid, class_name)
    WHERE state IN ('registering', 'registered')`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_workflow_custody_insert_guard
  BEFORE INSERT ON tf_v1_workflow_custody
  WHEN NEW.state NOT IN ('registering', 'registered') OR NOT ${activeV1LeasePredicate({
    resourceUidExpr: "NEW.workflow_uid",
    actions: "'create', 'update'",
    checkGeneration: true,
  })}
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_workflow_custody_writer_fenced');
  END`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_workflow_custody_update_guard
  BEFORE UPDATE ON tf_v1_workflow_custody
  WHEN OLD.state NOT IN ('registering', 'registered')
    OR (OLD.state = 'registered' AND NEW.state = 'registering')
    OR NEW.workflow_uid IS NOT OLD.workflow_uid
    OR NEW.principal IS NOT OLD.principal
    OR NEW.worker_uid IS NOT OLD.worker_uid
    OR NEW.class_name IS NOT OLD.class_name
    OR NEW.generation < OLD.generation
    OR (NEW.state IN ('registering', 'registered') AND NOT ${activeV1LeasePredicate({
      resourceUidExpr: "NEW.workflow_uid",
      actions: "'create', 'update'",
      checkGeneration: true,
    })})
    OR (NEW.state = 'unregistered' AND NOT ${activeV1LeasePredicate({
      resourceUidExpr: "NEW.workflow_uid",
      actions: "'delete'",
      checkGeneration: true,
    })})
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_workflow_custody_update_fenced');
  END`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_workflow_custody_no_active_delete
  BEFORE DELETE ON tf_v1_workflow_custody
  WHEN OLD.state IN ('registering', 'registered')
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_workflow_custody_active_immutable');
  END`,
];

export const TAKOFORM_V1_STATEFUL_SCHEMA_SQL: string = `${TAKOFORM_V1_STATEFUL_SCHEMA_STATEMENTS.join(";\n\n")};\n`;

const V1_ARTIFACT_CUSTODY_FORMS = [
  {
    url: "https://edge.forms.takoform.com/forms/WorkerBundle/1.0.0/",
    id: "takoform-v1-worker-bundle-sql-v1",
  },
  {
    url: "https://edge.forms.takoform.com/forms/StaticAssetBundle/1.0.0/",
    id: "takoform-v1-static-asset-bundle-sql-v1",
  },
  {
    url: "https://edge.forms.takoform.com/forms/SQLiteMigrationSet/1.0.0/",
    id: "takoform-v1-sqlite-migration-set-sql-v1",
  },
] as const;

function v1ArtifactCustodyWriter(operationId: string, token: string, formUrl: string): string {
  const backendCases = V1_ARTIFACT_CUSTODY_FORMS.map(
    (form) => `WHEN '${form.url}' THEN '${form.id}'`,
  ).join(" ");
  return `EXISTS (
    SELECT 1 FROM tf_v1_operations op JOIN tf_v1_resources r ON r.uid = op.resource_uid
    WHERE op.id = ${operationId} AND op.lease_token = ${token}
      AND op.status = 'pending' AND op.dispatch_possible = 1 AND op.action IN ('create', 'update')
      AND op.lease_until_ms > CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER)
      AND r.uid = NEW.resource_uid AND r.principal = op.principal AND r.form_url = ${formUrl}
      AND r.phase = 'pending' AND r.deleted_at IS NULL AND r.busy_operation = op.id
      AND r.last_operation = op.id AND r.generation = op.generation AND r.spec_json = op.accepted_spec_json
      AND r.target_key = r.uid AND json_valid(r.backend_id)
      AND json_array_length(r.backend_id) = 3 AND json_extract(r.backend_id,'$[0]') = 'v2'
      AND json_extract(r.backend_id,'$[1]') = CASE r.form_url ${backendCases} END
      AND json_type(r.backend_id,'$[2]') = 'text' AND length(json_extract(r.backend_id,'$[2]')) > 0
  )`;
}

/** Additive v1 Artifact custody and EdgeKV native custody schema (0004). */
export const TAKOFORM_V1_CUSTODY_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS tf_v1_artifact_owners (
  resource_uid TEXT PRIMARY KEY REFERENCES tf_v1_resources(uid),
  form_url TEXT NOT NULL,
  manifest_sha256 TEXT NOT NULL CHECK (length(manifest_sha256) = 64),
  manifest_bytes BLOB NOT NULL CHECK (length(manifest_bytes) <= 1048576),
  staged_operation_id TEXT NOT NULL,
  staged_lease_token TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('staging', 'verified')),
  observation_json TEXT,
  verified_operation_id TEXT,
  verified_lease_token TEXT,
  CHECK ((state = 'staging' AND observation_json IS NULL AND verified_operation_id IS NULL
    AND verified_lease_token IS NULL) OR
    (state = 'verified' AND observation_json IS NOT NULL AND verified_operation_id IS NOT NULL
    AND verified_lease_token IS NOT NULL))
) STRICT`,
  `CREATE TABLE IF NOT EXISTS tf_v1_artifact_chunks (
  resource_uid TEXT NOT NULL REFERENCES tf_v1_artifact_owners(resource_uid) ON DELETE CASCADE,
  file_index INTEGER NOT NULL CHECK (file_index BETWEEN 0 AND 511),
  chunk_index INTEGER NOT NULL CHECK (chunk_index BETWEEN 0 AND 255),
  -- One zero-byte sentinel represents an authorized and verified empty file.
  bytes BLOB NOT NULL CHECK (length(bytes) BETWEEN 0 AND 65536),
  operation_id TEXT NOT NULL,
  lease_token TEXT NOT NULL,
  PRIMARY KEY (resource_uid, file_index, chunk_index)
) STRICT`,
  `CREATE TABLE IF NOT EXISTS tf_v1_artifact_progress (
  operation_id TEXT PRIMARY KEY REFERENCES tf_v1_operations(id),
  resource_uid TEXT NOT NULL REFERENCES tf_v1_resources(uid),
  form_url TEXT NOT NULL,
  next_file_index INTEGER NOT NULL DEFAULT 0 CHECK (next_file_index BETWEEN 0 AND 512),
  current_file_bytes INTEGER CHECK (current_file_bytes BETWEEN 0 AND 16777216),
  current_file_sha256 TEXT CHECK (
    current_file_sha256 IS NULL OR
    (length(current_file_sha256) = 64 AND
      current_file_sha256 NOT GLOB '*[^0-9a-f]*')
  ),
  file_sizes_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(file_sizes_json) AND json_type(file_sizes_json) = 'array' AND
    json_array_length(file_sizes_json) = next_file_index AND length(file_sizes_json) <= 8192
  ),
  total_bytes INTEGER NOT NULL DEFAULT 0 CHECK (total_bytes BETWEEN 0 AND 134217728),
  lease_token TEXT NOT NULL CHECK (length(lease_token) > 0),
  CHECK ((current_file_bytes IS NULL) = (current_file_sha256 IS NULL))
) STRICT`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_artifact_owner_insert_guard BEFORE INSERT ON tf_v1_artifact_owners
   WHEN NEW.state <> 'staging' OR NOT ${v1ArtifactCustodyWriter("NEW.staged_operation_id", "NEW.staged_lease_token", "NEW.form_url")}
   BEGIN SELECT RAISE(ABORT, 'artifact owner writer fenced'); END`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_artifact_owner_update_guard BEFORE UPDATE ON tf_v1_artifact_owners
   WHEN OLD.state <> 'staging' OR NEW.state <> 'verified'
     OR NEW.resource_uid IS NOT OLD.resource_uid OR NEW.form_url IS NOT OLD.form_url
     OR NEW.manifest_sha256 IS NOT OLD.manifest_sha256 OR NEW.manifest_bytes IS NOT OLD.manifest_bytes
     OR NEW.staged_operation_id IS NOT OLD.staged_operation_id OR NEW.staged_lease_token IS NOT OLD.staged_lease_token
     OR NOT ${v1ArtifactCustodyWriter("NEW.verified_operation_id", "NEW.verified_lease_token", "NEW.form_url")}
   BEGIN SELECT RAISE(ABORT, 'artifact owner verification fenced'); END`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_artifact_chunk_insert_guard BEFORE INSERT ON tf_v1_artifact_chunks
   WHEN NOT ${v1ArtifactCustodyWriter("NEW.operation_id", "NEW.lease_token", "(SELECT form_url FROM tf_v1_artifact_owners WHERE resource_uid = NEW.resource_uid AND state = 'staging')")}
   BEGIN SELECT RAISE(ABORT, 'artifact chunk writer fenced'); END`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_artifact_chunk_immutable BEFORE UPDATE ON tf_v1_artifact_chunks
   BEGIN SELECT RAISE(ABORT, 'artifact chunk immutable'); END`,
  ...(["INSERT", "UPDATE"] as const).map(
    (action) =>
      `CREATE TRIGGER IF NOT EXISTS tf_v1_artifact_progress_${action.toLowerCase()}_guard BEFORE ${action} ON tf_v1_artifact_progress
     WHEN NOT ${v1ArtifactCustodyWriter("NEW.operation_id", "NEW.lease_token", "NEW.form_url")}
     BEGIN SELECT RAISE(ABORT, 'artifact progress writer fenced'); END`,
  ),
  `CREATE TRIGGER IF NOT EXISTS tf_v1_artifact_progress_monotonic
BEFORE UPDATE ON tf_v1_artifact_progress
WHEN NEW.operation_id IS NOT OLD.operation_id OR
  NEW.resource_uid IS NOT OLD.resource_uid OR NEW.form_url IS NOT OLD.form_url OR
  NOT (
    (NEW.next_file_index = OLD.next_file_index AND
      NEW.file_sizes_json IS OLD.file_sizes_json AND
      NEW.total_bytes = OLD.total_bytes AND
      ((OLD.current_file_bytes IS NULL AND
          (NEW.current_file_bytes IS NULL OR NEW.current_file_bytes BETWEEN 0 AND 16777216)) OR
       (NEW.current_file_bytes IS OLD.current_file_bytes AND
        NEW.current_file_sha256 IS OLD.current_file_sha256))) OR
    (NEW.next_file_index = OLD.next_file_index + 1 AND
      OLD.current_file_bytes IS NOT NULL AND
      NEW.current_file_bytes IS NULL AND NEW.current_file_sha256 IS NULL AND
      NEW.total_bytes = OLD.total_bytes + OLD.current_file_bytes AND
      json_remove(NEW.file_sizes_json, '$[#-1]') = OLD.file_sizes_json AND
      json_extract(NEW.file_sizes_json, '$[#-1]') = OLD.current_file_bytes)
  )
BEGIN
  SELECT RAISE(ABORT, 'tf_v1_artifact_progress_not_monotonic');
END`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_artifact_progress_no_early_delete
BEFORE DELETE ON tf_v1_artifact_progress
WHEN EXISTS (
  SELECT 1 FROM tf_v1_operations op
  WHERE op.id = OLD.operation_id AND op.status NOT IN ('succeeded', 'failed')
)
BEGIN
  SELECT RAISE(ABORT, 'tf_v1_artifact_progress_immutable');
END`,
  `CREATE TRIGGER IF NOT EXISTS tf_v1_artifact_progress_terminal_gc AFTER UPDATE OF status ON tf_v1_operations
   WHEN OLD.status = 'pending' AND NEW.status IN ('succeeded','failed')
   BEGIN
     DELETE FROM tf_v1_artifact_progress WHERE operation_id = NEW.id;
     DELETE FROM tf_v1_artifact_owners WHERE NEW.status = 'failed' AND state = 'staging'
       AND resource_uid = NEW.resource_uid AND staged_operation_id = NEW.id;
   END`,
  `CREATE TABLE IF NOT EXISTS tf_v1_edge_kv_native_custody (
  operation_id TEXT PRIMARY KEY REFERENCES tf_v1_operations(id),
  resource_uid TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('create', 'delete')),
  principal TEXT NOT NULL,
  space TEXT NOT NULL,
  backend_key TEXT NOT NULL,
  backend_id TEXT NOT NULL,
  target_key TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  accepted_spec_json TEXT NOT NULL CHECK (accepted_spec_json = '{}'),
  planned_title TEXT NOT NULL CHECK (length(planned_title) BETWEEN 1 AND 512),
  closure_digest TEXT NOT NULL CHECK (
    length(closure_digest) = 71 AND substr(closure_digest, 1, 7) = 'sha256:'
    AND substr(closure_digest, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  source_operation_id TEXT REFERENCES tf_v1_operations(id),
  native_id TEXT CHECK (native_id IS NULL OR length(native_id) BETWEEN 1 AND 255),
  grant_lease_token TEXT NOT NULL,
  granted_at_ms INTEGER NOT NULL CHECK (granted_at_ms >= 0),
  acknowledged_receipt TEXT CHECK (
    acknowledged_receipt IS NULL OR length(acknowledged_receipt) BETWEEN 1 AND 255
  ),
  confirmed_receipt TEXT CHECK (
    confirmed_receipt IS NULL OR length(confirmed_receipt) BETWEEN 1 AND 255
  ),
  FOREIGN KEY (principal, resource_uid) REFERENCES tf_v1_resources(principal, uid),
  CHECK (
    (action = 'create' AND source_operation_id IS NULL
      AND (native_id IS NULL) = (acknowledged_receipt IS NULL)
      AND (confirmed_receipt IS NULL OR acknowledged_receipt IS NOT NULL))
    OR (action = 'delete' AND source_operation_id IS NOT NULL AND native_id IS NOT NULL)
  )
) STRICT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS tf_v1_edge_kv_one_create
  ON tf_v1_edge_kv_native_custody(resource_uid) WHERE action = 'create'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS tf_v1_edge_kv_native_id
  ON tf_v1_edge_kv_native_custody(target_key, native_id)
  WHERE action = 'create' AND native_id IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS tf_v1_edge_kv_planned_title
  ON tf_v1_edge_kv_native_custody(target_key, planned_title)
  WHERE action = 'create'`,
  `CREATE INDEX IF NOT EXISTS tf_v1_edge_kv_resource_action
  ON tf_v1_edge_kv_native_custody(resource_uid, action)`,
];

export const TAKOFORM_V1_CUSTODY_SCHEMA_SQL: string = `${TAKOFORM_V1_CUSTODY_SCHEMA_STATEMENTS.join(";\n\n")};\n`;

/** Additive hot-path and GC indexes for Takoform v1 (0005). */
export const TAKOFORM_V1_INDEXES_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS tf_v1_resources_live_form_global
    ON tf_v1_resources (form_url, uid)
    WHERE deleted_at IS NULL AND confirmed_generation IS NOT NULL AND phase <> 'deleting'`,
  `CREATE INDEX IF NOT EXISTS tf_v1_idempotency_target
    ON tf_v1_idempotency (principal, response_kind, target_id)`,
  `CREATE INDEX IF NOT EXISTS tf_v1_allowances_open_updated
    ON tf_v1_allowances (state, updated_at, id)
    WHERE state <> 'closed'`,
  `CREATE INDEX IF NOT EXISTS tf_v1_usage_records_principal_created
    ON tf_v1_usage_records (principal, created_at)`,
  `CREATE INDEX IF NOT EXISTS tf_v1_login_sessions_created
    ON tf_v1_login_sessions (principal, created_at, id)`,
  `CREATE INDEX IF NOT EXISTS tf_v1_idempotency_retain
    ON tf_v1_idempotency (retain_until_ms)`,
  `CREATE INDEX IF NOT EXISTS tf_v1_operations_terminal_retain
    ON tf_v1_operations (retain_until_ms, id)
    WHERE status IN ('succeeded', 'failed')`,
  `CREATE INDEX IF NOT EXISTS tf_v1_operations_pending_updated
    ON tf_v1_operations (updated_at, id)
    WHERE status = 'pending'`,
];

export const TAKOFORM_V1_INDEXES_SCHEMA_SQL: string = `${TAKOFORM_V1_INDEXES_SCHEMA_STATEMENTS.join(";\n\n")};\n`;

/** Apply the additive v1 Workers custody schema (0002) after applyTakoformV1Schema(sql). */
export async function applyTakoformV1WorkersSchema(sql: Sql): Promise<void> {
  await sql.batch(TAKOFORM_V1_WORKERS_SCHEMA_STATEMENTS.map((statement) => ({ sql: statement })));
}

/** Apply the additive v1 Stateful custody schema (0003) after applyTakoformV1Schema(sql). */
export async function applyTakoformV1StatefulSchema(sql: Sql): Promise<void> {
  await sql.batch(TAKOFORM_V1_STATEFUL_SCHEMA_STATEMENTS.map((statement) => ({ sql: statement })));
}

/** Apply the additive v1 Artifact + EdgeKV custody schema (0004) after applyTakoformV1Schema(sql). */
export async function applyTakoformV1CustodySchema(sql: Sql): Promise<void> {
  await sql.batch(TAKOFORM_V1_CUSTODY_SCHEMA_STATEMENTS.map((statement) => ({ sql: statement })));
}

/** Apply the additive v1 hot-path and GC indexes (0005) after applyTakoformV1Schema(sql). */
export async function applyTakoformV1IndexesSchema(sql: Sql): Promise<void> {
  await sql.batch(TAKOFORM_V1_INDEXES_SCHEMA_STATEMENTS.map((statement) => ({ sql: statement })));
}
