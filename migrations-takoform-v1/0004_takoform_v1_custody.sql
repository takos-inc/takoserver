CREATE TABLE IF NOT EXISTS tf_v1_artifact_owners (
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
) STRICT;

CREATE TABLE IF NOT EXISTS tf_v1_artifact_chunks (
  resource_uid TEXT NOT NULL REFERENCES tf_v1_artifact_owners(resource_uid) ON DELETE CASCADE,
  file_index INTEGER NOT NULL CHECK (file_index BETWEEN 0 AND 511),
  chunk_index INTEGER NOT NULL CHECK (chunk_index BETWEEN 0 AND 255),
  -- One zero-byte sentinel represents an authorized and verified empty file.
  bytes BLOB NOT NULL CHECK (length(bytes) BETWEEN 0 AND 65536),
  operation_id TEXT NOT NULL,
  lease_token TEXT NOT NULL,
  PRIMARY KEY (resource_uid, file_index, chunk_index)
) STRICT;

CREATE TABLE IF NOT EXISTS tf_v1_artifact_progress (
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
) STRICT;

CREATE TRIGGER IF NOT EXISTS tf_v1_artifact_owner_insert_guard BEFORE INSERT ON tf_v1_artifact_owners
   WHEN NEW.state <> 'staging' OR NOT EXISTS (
    SELECT 1 FROM tf_v1_operations op JOIN tf_v1_resources r ON r.uid = op.resource_uid
    WHERE op.id = NEW.staged_operation_id AND op.lease_token = NEW.staged_lease_token
      AND op.status = 'pending' AND op.dispatch_possible = 1 AND op.action IN ('create', 'update')
      AND op.lease_until_ms > CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER)
      AND r.uid = NEW.resource_uid AND r.principal = op.principal AND r.form_url = NEW.form_url
      AND r.phase = 'pending' AND r.deleted_at IS NULL AND r.busy_operation = op.id
      AND r.last_operation = op.id AND r.generation = op.generation AND r.spec_json = op.accepted_spec_json
      AND r.target_key = r.uid AND json_valid(r.backend_id)
      AND json_array_length(r.backend_id) = 3 AND json_extract(r.backend_id,'$[0]') = 'v2'
      AND json_extract(r.backend_id,'$[1]') = CASE r.form_url WHEN 'https://edge.forms.takoform.com/forms/WorkerBundle/1.0.0/' THEN 'takoform-v1-worker-bundle-sql-v1' WHEN 'https://edge.forms.takoform.com/forms/StaticAssetBundle/1.0.0/' THEN 'takoform-v1-static-asset-bundle-sql-v1' WHEN 'https://edge.forms.takoform.com/forms/SQLiteMigrationSet/1.0.0/' THEN 'takoform-v1-sqlite-migration-set-sql-v1' END
      AND json_type(r.backend_id,'$[2]') = 'text' AND length(json_extract(r.backend_id,'$[2]')) > 0
  )
   BEGIN SELECT RAISE(ABORT, 'artifact owner writer fenced'); END;

CREATE TRIGGER IF NOT EXISTS tf_v1_artifact_owner_update_guard BEFORE UPDATE ON tf_v1_artifact_owners
   WHEN OLD.state <> 'staging' OR NEW.state <> 'verified'
     OR NEW.resource_uid IS NOT OLD.resource_uid OR NEW.form_url IS NOT OLD.form_url
     OR NEW.manifest_sha256 IS NOT OLD.manifest_sha256 OR NEW.manifest_bytes IS NOT OLD.manifest_bytes
     OR NEW.staged_operation_id IS NOT OLD.staged_operation_id OR NEW.staged_lease_token IS NOT OLD.staged_lease_token
     OR NOT EXISTS (
    SELECT 1 FROM tf_v1_operations op JOIN tf_v1_resources r ON r.uid = op.resource_uid
    WHERE op.id = NEW.verified_operation_id AND op.lease_token = NEW.verified_lease_token
      AND op.status = 'pending' AND op.dispatch_possible = 1 AND op.action IN ('create', 'update')
      AND op.lease_until_ms > CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER)
      AND r.uid = NEW.resource_uid AND r.principal = op.principal AND r.form_url = NEW.form_url
      AND r.phase = 'pending' AND r.deleted_at IS NULL AND r.busy_operation = op.id
      AND r.last_operation = op.id AND r.generation = op.generation AND r.spec_json = op.accepted_spec_json
      AND r.target_key = r.uid AND json_valid(r.backend_id)
      AND json_array_length(r.backend_id) = 3 AND json_extract(r.backend_id,'$[0]') = 'v2'
      AND json_extract(r.backend_id,'$[1]') = CASE r.form_url WHEN 'https://edge.forms.takoform.com/forms/WorkerBundle/1.0.0/' THEN 'takoform-v1-worker-bundle-sql-v1' WHEN 'https://edge.forms.takoform.com/forms/StaticAssetBundle/1.0.0/' THEN 'takoform-v1-static-asset-bundle-sql-v1' WHEN 'https://edge.forms.takoform.com/forms/SQLiteMigrationSet/1.0.0/' THEN 'takoform-v1-sqlite-migration-set-sql-v1' END
      AND json_type(r.backend_id,'$[2]') = 'text' AND length(json_extract(r.backend_id,'$[2]')) > 0
  )
   BEGIN SELECT RAISE(ABORT, 'artifact owner verification fenced'); END;

CREATE TRIGGER IF NOT EXISTS tf_v1_artifact_chunk_insert_guard BEFORE INSERT ON tf_v1_artifact_chunks
   WHEN NOT EXISTS (
    SELECT 1 FROM tf_v1_operations op JOIN tf_v1_resources r ON r.uid = op.resource_uid
    WHERE op.id = NEW.operation_id AND op.lease_token = NEW.lease_token
      AND op.status = 'pending' AND op.dispatch_possible = 1 AND op.action IN ('create', 'update')
      AND op.lease_until_ms > CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER)
      AND r.uid = NEW.resource_uid AND r.principal = op.principal AND r.form_url = (SELECT form_url FROM tf_v1_artifact_owners WHERE resource_uid = NEW.resource_uid AND state = 'staging')
      AND r.phase = 'pending' AND r.deleted_at IS NULL AND r.busy_operation = op.id
      AND r.last_operation = op.id AND r.generation = op.generation AND r.spec_json = op.accepted_spec_json
      AND r.target_key = r.uid AND json_valid(r.backend_id)
      AND json_array_length(r.backend_id) = 3 AND json_extract(r.backend_id,'$[0]') = 'v2'
      AND json_extract(r.backend_id,'$[1]') = CASE r.form_url WHEN 'https://edge.forms.takoform.com/forms/WorkerBundle/1.0.0/' THEN 'takoform-v1-worker-bundle-sql-v1' WHEN 'https://edge.forms.takoform.com/forms/StaticAssetBundle/1.0.0/' THEN 'takoform-v1-static-asset-bundle-sql-v1' WHEN 'https://edge.forms.takoform.com/forms/SQLiteMigrationSet/1.0.0/' THEN 'takoform-v1-sqlite-migration-set-sql-v1' END
      AND json_type(r.backend_id,'$[2]') = 'text' AND length(json_extract(r.backend_id,'$[2]')) > 0
  )
   BEGIN SELECT RAISE(ABORT, 'artifact chunk writer fenced'); END;

CREATE TRIGGER IF NOT EXISTS tf_v1_artifact_chunk_immutable BEFORE UPDATE ON tf_v1_artifact_chunks
   BEGIN SELECT RAISE(ABORT, 'artifact chunk immutable'); END;

CREATE TRIGGER IF NOT EXISTS tf_v1_artifact_progress_insert_guard BEFORE INSERT ON tf_v1_artifact_progress
     WHEN NOT EXISTS (
    SELECT 1 FROM tf_v1_operations op JOIN tf_v1_resources r ON r.uid = op.resource_uid
    WHERE op.id = NEW.operation_id AND op.lease_token = NEW.lease_token
      AND op.status = 'pending' AND op.dispatch_possible = 1 AND op.action IN ('create', 'update')
      AND op.lease_until_ms > CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER)
      AND r.uid = NEW.resource_uid AND r.principal = op.principal AND r.form_url = NEW.form_url
      AND r.phase = 'pending' AND r.deleted_at IS NULL AND r.busy_operation = op.id
      AND r.last_operation = op.id AND r.generation = op.generation AND r.spec_json = op.accepted_spec_json
      AND r.target_key = r.uid AND json_valid(r.backend_id)
      AND json_array_length(r.backend_id) = 3 AND json_extract(r.backend_id,'$[0]') = 'v2'
      AND json_extract(r.backend_id,'$[1]') = CASE r.form_url WHEN 'https://edge.forms.takoform.com/forms/WorkerBundle/1.0.0/' THEN 'takoform-v1-worker-bundle-sql-v1' WHEN 'https://edge.forms.takoform.com/forms/StaticAssetBundle/1.0.0/' THEN 'takoform-v1-static-asset-bundle-sql-v1' WHEN 'https://edge.forms.takoform.com/forms/SQLiteMigrationSet/1.0.0/' THEN 'takoform-v1-sqlite-migration-set-sql-v1' END
      AND json_type(r.backend_id,'$[2]') = 'text' AND length(json_extract(r.backend_id,'$[2]')) > 0
  )
     BEGIN SELECT RAISE(ABORT, 'artifact progress writer fenced'); END;

CREATE TRIGGER IF NOT EXISTS tf_v1_artifact_progress_update_guard BEFORE UPDATE ON tf_v1_artifact_progress
     WHEN NOT EXISTS (
    SELECT 1 FROM tf_v1_operations op JOIN tf_v1_resources r ON r.uid = op.resource_uid
    WHERE op.id = NEW.operation_id AND op.lease_token = NEW.lease_token
      AND op.status = 'pending' AND op.dispatch_possible = 1 AND op.action IN ('create', 'update')
      AND op.lease_until_ms > CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER)
      AND r.uid = NEW.resource_uid AND r.principal = op.principal AND r.form_url = NEW.form_url
      AND r.phase = 'pending' AND r.deleted_at IS NULL AND r.busy_operation = op.id
      AND r.last_operation = op.id AND r.generation = op.generation AND r.spec_json = op.accepted_spec_json
      AND r.target_key = r.uid AND json_valid(r.backend_id)
      AND json_array_length(r.backend_id) = 3 AND json_extract(r.backend_id,'$[0]') = 'v2'
      AND json_extract(r.backend_id,'$[1]') = CASE r.form_url WHEN 'https://edge.forms.takoform.com/forms/WorkerBundle/1.0.0/' THEN 'takoform-v1-worker-bundle-sql-v1' WHEN 'https://edge.forms.takoform.com/forms/StaticAssetBundle/1.0.0/' THEN 'takoform-v1-static-asset-bundle-sql-v1' WHEN 'https://edge.forms.takoform.com/forms/SQLiteMigrationSet/1.0.0/' THEN 'takoform-v1-sqlite-migration-set-sql-v1' END
      AND json_type(r.backend_id,'$[2]') = 'text' AND length(json_extract(r.backend_id,'$[2]')) > 0
  )
     BEGIN SELECT RAISE(ABORT, 'artifact progress writer fenced'); END;

CREATE TRIGGER IF NOT EXISTS tf_v1_artifact_progress_monotonic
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
END;

CREATE TRIGGER IF NOT EXISTS tf_v1_artifact_progress_no_early_delete
BEFORE DELETE ON tf_v1_artifact_progress
WHEN EXISTS (
  SELECT 1 FROM tf_v1_operations op
  WHERE op.id = OLD.operation_id AND op.status NOT IN ('succeeded', 'failed')
)
BEGIN
  SELECT RAISE(ABORT, 'tf_v1_artifact_progress_immutable');
END;

CREATE TRIGGER IF NOT EXISTS tf_v1_artifact_progress_terminal_gc AFTER UPDATE OF status ON tf_v1_operations
   WHEN OLD.status = 'pending' AND NEW.status IN ('succeeded','failed')
   BEGIN
     DELETE FROM tf_v1_artifact_progress WHERE operation_id = NEW.id;
     DELETE FROM tf_v1_artifact_owners WHERE NEW.status = 'failed' AND state = 'staging'
       AND resource_uid = NEW.resource_uid AND staged_operation_id = NEW.id;
   END;

CREATE TABLE IF NOT EXISTS tf_v1_edge_kv_native_custody (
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
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS tf_v1_edge_kv_one_create
  ON tf_v1_edge_kv_native_custody(resource_uid) WHERE action = 'create';

CREATE UNIQUE INDEX IF NOT EXISTS tf_v1_edge_kv_native_id
  ON tf_v1_edge_kv_native_custody(target_key, native_id)
  WHERE action = 'create' AND native_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS tf_v1_edge_kv_planned_title
  ON tf_v1_edge_kv_native_custody(target_key, planned_title)
  WHERE action = 'create';

CREATE INDEX IF NOT EXISTS tf_v1_edge_kv_resource_action
  ON tf_v1_edge_kv_native_custody(resource_uid, action);
