-- beaver:migration-transaction: runner
-- Immutable fork request and proof-bearing reused-node lineage.

CREATE TABLE workflow_forks (
  id                     TEXT PRIMARY KEY,
  idempotency_key        TEXT NOT NULL UNIQUE,
  request_digest         TEXT NOT NULL,
  source_run_id          TEXT NOT NULL REFERENCES runs(id),
  child_run_id           TEXT NOT NULL UNIQUE REFERENCES runs(id),
  at_node_key            TEXT NOT NULL,
  reused_node_keys_json  TEXT NOT NULL CHECK (json_valid(reused_node_keys_json) = 1),
  rerun_node_keys_json   TEXT NOT NULL CHECK (json_valid(rerun_node_keys_json) = 1),
  canonical_json         TEXT NOT NULL CHECK (json_valid(canonical_json) = 1),
  created_at             TEXT NOT NULL CHECK (julianday(created_at) IS NOT NULL)
);

CREATE INDEX workflow_forks_source_idx
  ON workflow_forks(source_run_id, created_at);

CREATE TRIGGER workflow_forks_contract_insert
BEFORE INSERT ON workflow_forks
WHEN
  NEW.source_run_id = NEW.child_run_id OR
  length(NEW.request_digest) <> 71 OR
  substr(NEW.request_digest, 1, 7) <> 'sha256:' OR
  substr(NEW.request_digest, 8) GLOB '*[^0-9a-f]*' OR
  json_type(NEW.reused_node_keys_json) <> 'array' OR
  json_type(NEW.rerun_node_keys_json) <> 'array' OR
  json_extract(NEW.canonical_json, '$.forkId') IS NOT NEW.id OR
  json_extract(NEW.canonical_json, '$.idempotencyKey') IS NOT NEW.idempotency_key OR
  json_extract(NEW.canonical_json, '$.requestDigest') IS NOT NEW.request_digest OR
  json_extract(NEW.canonical_json, '$.sourceRunId') IS NOT NEW.source_run_id OR
  json_extract(NEW.canonical_json, '$.childRunId') IS NOT NEW.child_run_id OR
  json_extract(NEW.canonical_json, '$.atNodeKey') IS NOT NEW.at_node_key OR
  json_extract(NEW.canonical_json, '$.createdAt') IS NOT NEW.created_at OR
  NOT EXISTS (
    SELECT 1
    FROM runs AS source
    JOIN runs AS child ON child.id = NEW.child_run_id
    WHERE source.id = NEW.source_run_id
      AND source.runtime_schema_version = 'beaver.runtime/v1'
      AND child.runtime_schema_version = 'beaver.runtime/v1'
      AND child.parent_run_id = source.id
      AND child.fork_node_key = NEW.at_node_key
      AND child.execution_id = source.execution_id
      AND child.workflow_version_id = source.workflow_version_id
      AND child.ir_hash = source.ir_hash
  )
BEGIN
  SELECT RAISE(ABORT, 'invalid workflow fork contract');
END;

CREATE TRIGGER workflow_forks_immutable_update
BEFORE UPDATE ON workflow_forks
BEGIN
  SELECT RAISE(ABORT, 'workflow forks are immutable');
END;

CREATE TRIGGER workflow_forks_immutable_delete
BEFORE DELETE ON workflow_forks
BEGIN
  SELECT RAISE(ABORT, 'workflow forks are immutable');
END;

CREATE TABLE fork_reused_nodes (
  child_node_run_id          TEXT PRIMARY KEY REFERENCES node_runs(id),
  child_run_id               TEXT NOT NULL REFERENCES runs(id),
  source_run_id              TEXT NOT NULL REFERENCES runs(id),
  source_node_run_id         TEXT NOT NULL REFERENCES node_runs(id),
  source_attempt_id          TEXT NOT NULL REFERENCES node_attempts(id),
  source_evidence_bundle_id  TEXT NOT NULL REFERENCES evidence_bundles(id),
  node_key                   TEXT NOT NULL,
  node_spec_hash             TEXT NOT NULL,
  output_digest              TEXT NOT NULL,
  canonical_json             TEXT NOT NULL CHECK (json_valid(canonical_json) = 1),
  reused_at                  TEXT NOT NULL CHECK (julianday(reused_at) IS NOT NULL),
  UNIQUE(child_run_id, node_key),
  UNIQUE(child_run_id, source_node_run_id)
);

CREATE INDEX fork_reused_nodes_source_idx
  ON fork_reused_nodes(source_run_id, source_node_run_id);

CREATE TRIGGER fork_reused_nodes_contract_insert
BEFORE INSERT ON fork_reused_nodes
WHEN
  NEW.child_run_id = NEW.source_run_id OR
  length(NEW.node_spec_hash) <> 71 OR
  substr(NEW.node_spec_hash, 1, 7) <> 'sha256:' OR
  substr(NEW.node_spec_hash, 8) GLOB '*[^0-9a-f]*' OR
  length(NEW.output_digest) <> 71 OR
  substr(NEW.output_digest, 1, 7) <> 'sha256:' OR
  substr(NEW.output_digest, 8) GLOB '*[^0-9a-f]*' OR
  json_extract(NEW.canonical_json, '$.childNodeRunId') IS NOT NEW.child_node_run_id OR
  json_extract(NEW.canonical_json, '$.childRunId') IS NOT NEW.child_run_id OR
  json_extract(NEW.canonical_json, '$.sourceRunId') IS NOT NEW.source_run_id OR
  json_extract(NEW.canonical_json, '$.sourceNodeRunId') IS NOT NEW.source_node_run_id OR
  json_extract(NEW.canonical_json, '$.sourceAttemptId') IS NOT NEW.source_attempt_id OR
  json_extract(NEW.canonical_json, '$.sourceEvidenceBundleId')
    IS NOT NEW.source_evidence_bundle_id OR
  json_extract(NEW.canonical_json, '$.nodeKey') IS NOT NEW.node_key OR
  json_extract(NEW.canonical_json, '$.nodeSpecHash') IS NOT NEW.node_spec_hash OR
  json_extract(NEW.canonical_json, '$.outputDigest') IS NOT NEW.output_digest OR
  json_extract(NEW.canonical_json, '$.reusedAt') IS NOT NEW.reused_at OR
  NOT EXISTS (
    SELECT 1
    FROM node_runs AS child_node
    JOIN runs AS child_run ON child_run.id = child_node.run_id
    JOIN node_runs AS source_node ON source_node.id = NEW.source_node_run_id
    JOIN runs AS source_run ON source_run.id = source_node.run_id
    JOIN node_attempts AS source_attempt ON source_attempt.id = NEW.source_attempt_id
    JOIN evidence_bundles AS evidence ON evidence.id = NEW.source_evidence_bundle_id
    WHERE child_node.id = NEW.child_node_run_id
      AND child_node.run_id = NEW.child_run_id
      AND child_node.node_key = NEW.node_key
      AND child_node.node_spec_hash = NEW.node_spec_hash
      AND child_node.status = 'SUCCEEDED'
      AND child_node.output_digest = NEW.output_digest
      AND child_run.parent_run_id = NEW.source_run_id
      AND child_run.workflow_version_id = source_run.workflow_version_id
      AND child_run.ir_hash = source_run.ir_hash
      AND source_run.id = NEW.source_run_id
      AND source_node.node_key = NEW.node_key
      AND source_node.node_spec_hash = NEW.node_spec_hash
      AND source_node.status = 'SUCCEEDED'
      AND source_node.output_digest = NEW.output_digest
      AND source_attempt.node_run_id = source_node.id
      AND source_attempt.status = 'SUCCEEDED'
      AND source_attempt.result_digest = NEW.output_digest
      AND evidence.attempt_id = source_attempt.id
      AND evidence.run_id = source_run.id
      AND evidence.node_run_id = source_node.id
      AND evidence.node_spec_hash = NEW.node_spec_hash
      AND evidence.bundle_hash = NEW.output_digest
      AND evidence.verdict = 'pass'
  )
BEGIN
  SELECT RAISE(ABORT, 'invalid fork reused-node proof');
END;

CREATE TRIGGER fork_reused_nodes_immutable_update
BEFORE UPDATE ON fork_reused_nodes
BEGIN
  SELECT RAISE(ABORT, 'fork reused nodes are immutable');
END;

CREATE TRIGGER fork_reused_nodes_immutable_delete
BEFORE DELETE ON fork_reused_nodes
BEGIN
  SELECT RAISE(ABORT, 'fork reused nodes are immutable');
END;
