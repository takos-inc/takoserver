CREATE TABLE IF NOT EXISTS tf_v1_queue_clock_cursors (
    clock_key TEXT PRIMARY KEY CHECK ((length(clock_key) BETWEEN 1 AND 128 AND instr(clock_key, char(0)) = 0)),
    last_queue_id TEXT NOT NULL CHECK ((length(last_queue_id) BETWEEN 0 AND 255 AND instr(last_queue_id, char(0)) = 0)),
    updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
  ) STRICT;

CREATE TABLE IF NOT EXISTS tf_v1_actor_namespace_custody (
    namespace_uid TEXT PRIMARY KEY,
    principal TEXT NOT NULL,
    worker_uid TEXT NOT NULL,
    class_name TEXT NOT NULL CHECK ((length(class_name) BETWEEN 1 AND 64 AND instr(class_name, char(0)) = 0)),
    state TEXT NOT NULL CHECK (state IN ('registering', 'registered', 'unregistered')),
    generation INTEGER NOT NULL CHECK (generation >= 1),
    operation_id TEXT NOT NULL REFERENCES tf_v1_operations(id),
    lease_token TEXT NOT NULL CHECK ((length(lease_token) BETWEEN 1 AND 255 AND instr(lease_token, char(0)) = 0)),
    updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
    FOREIGN KEY (principal, namespace_uid) REFERENCES tf_v1_resources (principal, uid),
    FOREIGN KEY (principal, worker_uid) REFERENCES tf_v1_resources (principal, uid)
  ) STRICT;

CREATE INDEX IF NOT EXISTS tf_v1_actor_namespace_custody_worker
    ON tf_v1_actor_namespace_custody (principal, worker_uid, state);

CREATE UNIQUE INDEX IF NOT EXISTS tf_v1_actor_namespace_custody_active_class
    ON tf_v1_actor_namespace_custody (principal, worker_uid, class_name)
    WHERE state IN ('registering', 'registered');

CREATE TRIGGER IF NOT EXISTS tf_v1_actor_namespace_custody_insert_guard
  BEFORE INSERT ON tf_v1_actor_namespace_custody
  WHEN NEW.state NOT IN ('registering', 'registered') OR NOT EXISTS (
    SELECT 1 FROM tf_v1_operations op
    JOIN tf_v1_resources r ON r.uid = op.resource_uid
    WHERE op.id = NEW.operation_id
      AND op.principal = NEW.principal
      AND op.resource_uid = NEW.namespace_uid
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
    SELECT RAISE(ABORT, 'tf_v1_actor_namespace_custody_writer_fenced');
  END;

CREATE TRIGGER IF NOT EXISTS tf_v1_actor_namespace_custody_update_guard
  BEFORE UPDATE ON tf_v1_actor_namespace_custody
  WHEN OLD.state NOT IN ('registering', 'registered')
    OR (OLD.state = 'registered' AND NEW.state = 'registering')
    OR NEW.namespace_uid IS NOT OLD.namespace_uid
    OR NEW.principal IS NOT OLD.principal
    OR NEW.worker_uid IS NOT OLD.worker_uid
    OR NEW.class_name IS NOT OLD.class_name
    OR NEW.generation < OLD.generation
    OR (NEW.state IN ('registering', 'registered') AND NOT EXISTS (
    SELECT 1 FROM tf_v1_operations op
    JOIN tf_v1_resources r ON r.uid = op.resource_uid
    WHERE op.id = NEW.operation_id
      AND op.principal = NEW.principal
      AND op.resource_uid = NEW.namespace_uid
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
  ))
    OR (NEW.state = 'unregistered' AND NOT EXISTS (
    SELECT 1 FROM tf_v1_operations op
    JOIN tf_v1_resources r ON r.uid = op.resource_uid
    WHERE op.id = NEW.operation_id
      AND op.principal = NEW.principal
      AND op.resource_uid = NEW.namespace_uid
      AND op.generation = NEW.generation
      AND op.action IN ('delete')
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
  ))
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_actor_namespace_custody_update_fenced');
  END;

CREATE TRIGGER IF NOT EXISTS tf_v1_actor_namespace_custody_no_active_delete
  BEFORE DELETE ON tf_v1_actor_namespace_custody
  WHEN OLD.state IN ('registering', 'registered')
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_actor_namespace_custody_active_immutable');
  END;

CREATE TABLE IF NOT EXISTS tf_v1_workflow_custody (
    workflow_uid TEXT PRIMARY KEY,
    principal TEXT NOT NULL,
    worker_uid TEXT NOT NULL,
    class_name TEXT NOT NULL CHECK ((length(class_name) BETWEEN 1 AND 64 AND instr(class_name, char(0)) = 0)),
    state TEXT NOT NULL CHECK (state IN ('registering', 'registered', 'unregistered')),
    generation INTEGER NOT NULL CHECK (generation >= 1),
    operation_id TEXT NOT NULL REFERENCES tf_v1_operations(id),
    lease_token TEXT NOT NULL CHECK ((length(lease_token) BETWEEN 1 AND 255 AND instr(lease_token, char(0)) = 0)),
    updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
    FOREIGN KEY (principal, workflow_uid) REFERENCES tf_v1_resources (principal, uid),
    FOREIGN KEY (principal, worker_uid) REFERENCES tf_v1_resources (principal, uid)
  ) STRICT;

CREATE INDEX IF NOT EXISTS tf_v1_workflow_custody_worker
    ON tf_v1_workflow_custody (principal, worker_uid, state);

CREATE UNIQUE INDEX IF NOT EXISTS tf_v1_workflow_custody_active_class
    ON tf_v1_workflow_custody (principal, worker_uid, class_name)
    WHERE state IN ('registering', 'registered');

CREATE TRIGGER IF NOT EXISTS tf_v1_workflow_custody_insert_guard
  BEFORE INSERT ON tf_v1_workflow_custody
  WHEN NEW.state NOT IN ('registering', 'registered') OR NOT EXISTS (
    SELECT 1 FROM tf_v1_operations op
    JOIN tf_v1_resources r ON r.uid = op.resource_uid
    WHERE op.id = NEW.operation_id
      AND op.principal = NEW.principal
      AND op.resource_uid = NEW.workflow_uid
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
    SELECT RAISE(ABORT, 'tf_v1_workflow_custody_writer_fenced');
  END;

CREATE TRIGGER IF NOT EXISTS tf_v1_workflow_custody_update_guard
  BEFORE UPDATE ON tf_v1_workflow_custody
  WHEN OLD.state NOT IN ('registering', 'registered')
    OR (OLD.state = 'registered' AND NEW.state = 'registering')
    OR NEW.workflow_uid IS NOT OLD.workflow_uid
    OR NEW.principal IS NOT OLD.principal
    OR NEW.worker_uid IS NOT OLD.worker_uid
    OR NEW.class_name IS NOT OLD.class_name
    OR NEW.generation < OLD.generation
    OR (NEW.state IN ('registering', 'registered') AND NOT EXISTS (
    SELECT 1 FROM tf_v1_operations op
    JOIN tf_v1_resources r ON r.uid = op.resource_uid
    WHERE op.id = NEW.operation_id
      AND op.principal = NEW.principal
      AND op.resource_uid = NEW.workflow_uid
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
  ))
    OR (NEW.state = 'unregistered' AND NOT EXISTS (
    SELECT 1 FROM tf_v1_operations op
    JOIN tf_v1_resources r ON r.uid = op.resource_uid
    WHERE op.id = NEW.operation_id
      AND op.principal = NEW.principal
      AND op.resource_uid = NEW.workflow_uid
      AND op.generation = NEW.generation
      AND op.action IN ('delete')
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
  ))
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_workflow_custody_update_fenced');
  END;

CREATE TRIGGER IF NOT EXISTS tf_v1_workflow_custody_no_active_delete
  BEFORE DELETE ON tf_v1_workflow_custody
  WHEN OLD.state IN ('registering', 'registered')
  BEGIN
    SELECT RAISE(ABORT, 'tf_v1_workflow_custody_active_immutable');
  END;
