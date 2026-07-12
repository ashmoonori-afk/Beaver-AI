-- beaver:migration-transaction: runner
-- Beaver runtime ledger v1.
--
-- This is the first runner-owned migration. The migration runner commits this
-- SQL and its _migrations marker in one transaction. Migrations 001-007 remain
-- immutable and retain their historical transaction behaviour.

CREATE TABLE workflow_definitions (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id),
  name        TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  UNIQUE(project_id, name)
);

CREATE INDEX workflow_definitions_project_idx
  ON workflow_definitions(project_id);

CREATE TABLE workflow_versions (
  id                      TEXT PRIMARY KEY,
  workflow_definition_id  TEXT NOT NULL REFERENCES workflow_definitions(id),
  version                 INTEGER NOT NULL CHECK (version >= 1),
  source_kind             TEXT NOT NULL CHECK (source_kind IN ('workflow', 'plan', 'prd')),
  source_format           TEXT NOT NULL,
  source_artifact_id      TEXT,
  source_hash             TEXT NOT NULL,
  source_body_utf8        TEXT NOT NULL,
  api_version             TEXT NOT NULL,
  compiler_version        TEXT NOT NULL,
  adapter_id              TEXT NOT NULL,
  adapter_version         TEXT NOT NULL,
  normalized_draft_hash   TEXT NOT NULL,
  policy_snapshot_hash    TEXT NOT NULL,
  ir_version              TEXT NOT NULL,
  ir_hash                 TEXT NOT NULL,
  ir_json                 TEXT NOT NULL,
  created_at              TEXT NOT NULL,
  UNIQUE(workflow_definition_id, version),
  UNIQUE(
    workflow_definition_id, source_hash, compiler_version,
    adapter_id, adapter_version, policy_snapshot_hash
  )
);

CREATE INDEX workflow_versions_definition_idx
  ON workflow_versions(workflow_definition_id, version);
CREATE UNIQUE INDEX workflow_versions_definition_ir_idx
  ON workflow_versions(workflow_definition_id, ir_hash, compiler_version, policy_snapshot_hash);

CREATE TRIGGER workflow_versions_immutable_update
BEFORE UPDATE ON workflow_versions
BEGIN
  SELECT RAISE(ABORT, 'workflow_versions are immutable');
END;

CREATE TRIGGER workflow_versions_immutable_delete
BEFORE DELETE ON workflow_versions
BEGIN
  SELECT RAISE(ABORT, 'workflow_versions are immutable');
END;

ALTER TABLE runs ADD COLUMN execution_id TEXT;
ALTER TABLE runs ADD COLUMN workflow_version_id TEXT REFERENCES workflow_versions(id);
ALTER TABLE runs ADD COLUMN ir_hash TEXT;
ALTER TABLE runs ADD COLUMN runtime_schema_version TEXT NOT NULL DEFAULT 'legacy/v7';
ALTER TABLE runs ADD COLUMN parent_run_id TEXT REFERENCES runs(id);
ALTER TABLE runs ADD COLUMN fork_node_key TEXT;
ALTER TABLE runs ADD COLUMN lease_owner TEXT;
ALTER TABLE runs ADD COLUMN lease_epoch INTEGER NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0);
ALTER TABLE runs ADD COLUMN lease_expires_at TEXT;
ALTER TABLE runs ADD COLUMN cancellation_requested_at TEXT;
ALTER TABLE runs ADD COLUMN cancellation_requested_by TEXT;
ALTER TABLE runs ADD COLUMN cancellation_reason TEXT;

UPDATE runs
SET execution_id = id,
    runtime_schema_version = 'legacy/v7'
WHERE execution_id IS NULL;

-- Legacy insertRun() callers do not know about execution_id yet. Preserve
-- their correlation identity while the v1 DAO is introduced; the v1 DAO will
-- always provide an explicit execution_id and workflow pin.
CREATE TRIGGER runs_fill_legacy_execution_id
AFTER INSERT ON runs
WHEN NEW.execution_id IS NULL
BEGIN
  UPDATE runs SET execution_id = NEW.id WHERE id = NEW.id;
END;

CREATE INDEX runs_execution_idx ON runs(execution_id);
CREATE INDEX runs_workflow_version_idx ON runs(workflow_version_id);
CREATE INDEX runs_parent_idx ON runs(parent_run_id);
CREATE INDEX runs_lease_idx ON runs(status, lease_expires_at, lease_epoch);

CREATE TRIGGER runs_v1_identity_insert
BEFORE INSERT ON runs
WHEN NEW.runtime_schema_version = 'beaver.runtime/v1' AND (
  NEW.execution_id IS NULL OR NEW.workflow_version_id IS NULL OR NEW.ir_hash IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'beaver.runtime/v1 run requires workflow identity');
END;

CREATE TRIGGER runs_v1_identity_immutable
BEFORE UPDATE ON runs
WHEN OLD.runtime_schema_version = 'beaver.runtime/v1' AND (
  NEW.runtime_schema_version IS NOT OLD.runtime_schema_version OR
  NEW.execution_id IS NOT OLD.execution_id OR
  NEW.workflow_version_id IS NOT OLD.workflow_version_id OR
  NEW.ir_hash IS NOT OLD.ir_hash OR
  NEW.parent_run_id IS NOT OLD.parent_run_id OR
  NEW.fork_node_key IS NOT OLD.fork_node_key
)
BEGIN
  SELECT RAISE(ABORT, 'beaver.runtime/v1 run identity is immutable');
END;

CREATE TABLE node_runs (
  id                   TEXT PRIMARY KEY,
  run_id               TEXT NOT NULL REFERENCES runs(id),
  workflow_version_id  TEXT NOT NULL REFERENCES workflow_versions(id),
  node_key             TEXT NOT NULL,
  node_index           INTEGER NOT NULL CHECK (node_index >= 0),
  kind                 TEXT NOT NULL,
  node_spec_hash       TEXT NOT NULL,
  status               TEXT NOT NULL CHECK (
    status IN (
      'PENDING', 'READY', 'RUNNING', 'WAITING_APPROVAL',
      'SUCCEEDED', 'FAILED', 'CANCELLED', 'UNCERTAIN'
    )
  ),
  created_at           TEXT NOT NULL,
  ready_at             TEXT,
  started_at           TEXT,
  ended_at             TEXT,
  output_digest        TEXT,
  failure_code         TEXT,
  failure_detail       TEXT,
  UNIQUE(run_id, node_key),
  UNIQUE(run_id, node_index)
);

CREATE INDEX node_runs_run_status_idx ON node_runs(run_id, status, node_index);
CREATE INDEX node_runs_workflow_idx ON node_runs(workflow_version_id);

CREATE TABLE node_attempts (
  id                TEXT PRIMARY KEY,
  node_run_id       TEXT NOT NULL REFERENCES node_runs(id),
  ordinal           INTEGER NOT NULL CHECK (ordinal >= 1),
  idempotency_key   TEXT NOT NULL UNIQUE,
  status            TEXT NOT NULL CHECK (
    status IN (
      'PENDING', 'LEASED', 'RUNNING', 'WAITING',
      'SUCCEEDED', 'FAILED', 'CANCELLED', 'UNCERTAIN'
    )
  ),
  lease_owner       TEXT,
  lease_epoch       INTEGER NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
  lease_expires_at  TEXT,
  heartbeat_at      TEXT,
  recovery_count    INTEGER NOT NULL DEFAULT 0 CHECK (recovery_count >= 0),
  created_at        TEXT NOT NULL,
  started_at        TEXT,
  ended_at          TEXT,
  result_digest     TEXT,
  failure_code      TEXT,
  failure_detail    TEXT,
  UNIQUE(node_run_id, ordinal)
);

CREATE INDEX node_attempts_node_status_idx ON node_attempts(node_run_id, status, ordinal);
CREATE INDEX node_attempts_claim_idx
  ON node_attempts(status, lease_expires_at, node_run_id, ordinal);

CREATE TABLE attempt_workspaces (
  id                  TEXT PRIMARY KEY,
  attempt_id          TEXT NOT NULL UNIQUE REFERENCES node_attempts(id),
  generation          INTEGER NOT NULL DEFAULT 1 CHECK (generation >= 1),
  repo_root_realpath  TEXT NOT NULL,
  worktree_path       TEXT NOT NULL,
  worktree_realpath   TEXT,
  record_hash         TEXT,
  branch              TEXT NOT NULL,
  base_commit         TEXT NOT NULL,
  base_tree           TEXT,
  head_commit         TEXT,
  tree_hash           TEXT,
  status              TEXT NOT NULL CHECK (
    status IN ('ALLOCATED', 'DIRTY', 'COMMITTED', 'PRESERVED', 'REMOVED', 'UNCERTAIN')
  ),
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  preserved_at        TEXT,
  removed_at          TEXT
);

CREATE INDEX attempt_workspaces_status_idx ON attempt_workspaces(status, updated_at);
CREATE UNIQUE INDEX attempt_workspaces_path_idx ON attempt_workspaces(worktree_path);

CREATE TRIGGER attempt_workspaces_contract_insert
BEFORE INSERT ON attempt_workspaces
WHEN
  NEW.status <> 'UNCERTAIN' OR
  NEW.worktree_realpath IS NOT NULL OR NEW.record_hash IS NOT NULL OR
  NEW.base_tree IS NOT NULL OR NEW.head_commit IS NOT NULL OR NEW.tree_hash IS NOT NULL OR
  NEW.preserved_at IS NOT NULL OR NEW.removed_at IS NOT NULL OR
  NOT EXISTS (SELECT 1 FROM node_attempts WHERE id = NEW.attempt_id)
BEGIN
  SELECT RAISE(ABORT, 'invalid attempt workspace allocation intent');
END;

CREATE TRIGGER attempt_workspaces_observed_identity_immutable
BEFORE UPDATE ON attempt_workspaces
WHEN
  (OLD.worktree_realpath IS NOT NULL AND NEW.worktree_realpath IS NOT OLD.worktree_realpath) OR
  (OLD.record_hash IS NOT NULL AND NEW.record_hash IS NOT OLD.record_hash) OR
  (OLD.base_tree IS NOT NULL AND NEW.base_tree IS NOT OLD.base_tree)
BEGIN
  SELECT RAISE(ABORT, 'observed attempt workspace identity is immutable');
END;

CREATE TRIGGER attempt_workspaces_identity_immutable
BEFORE UPDATE ON attempt_workspaces
WHEN
  NEW.id IS NOT OLD.id OR
  NEW.attempt_id IS NOT OLD.attempt_id OR
  NEW.generation IS NOT OLD.generation OR
  NEW.repo_root_realpath IS NOT OLD.repo_root_realpath OR
  NEW.worktree_path IS NOT OLD.worktree_path OR
  NEW.branch IS NOT OLD.branch OR
  NEW.base_commit IS NOT OLD.base_commit OR
  NEW.created_at IS NOT OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'attempt workspace identity is immutable');
END;

CREATE TRIGGER attempt_workspaces_status_transition
BEFORE UPDATE OF status ON attempt_workspaces
WHEN NOT (
  NEW.status = OLD.status OR
  (OLD.status = 'UNCERTAIN' AND NEW.status IN (
    'ALLOCATED', 'DIRTY', 'COMMITTED', 'PRESERVED', 'REMOVED'
  )) OR
  (OLD.status IN ('ALLOCATED', 'DIRTY', 'COMMITTED') AND NEW.status IN (
    'ALLOCATED', 'DIRTY', 'COMMITTED', 'UNCERTAIN', 'PRESERVED'
  ))
)
BEGIN
  SELECT RAISE(ABORT, 'invalid attempt workspace status transition');
END;

CREATE TRIGGER attempt_workspaces_status_metadata
BEFORE UPDATE ON attempt_workspaces
WHEN
  (NEW.status = 'PRESERVED' AND NEW.preserved_at IS NULL) OR
  (NEW.status = 'REMOVED' AND NEW.removed_at IS NULL) OR
  (NEW.status IN ('ALLOCATED', 'DIRTY', 'COMMITTED', 'PRESERVED') AND (
    NEW.worktree_realpath IS NULL OR NEW.record_hash IS NULL OR NEW.base_tree IS NULL
  )) OR
  (NEW.status NOT IN ('PRESERVED', 'REMOVED', 'UNCERTAIN') AND (
    NEW.preserved_at IS NOT NULL OR NEW.removed_at IS NOT NULL
  ))
BEGIN
  SELECT RAISE(ABORT, 'invalid attempt workspace status metadata');
END;

CREATE TRIGGER attempt_workspaces_terminal_immutable
BEFORE UPDATE ON attempt_workspaces
WHEN OLD.status IN ('PRESERVED', 'REMOVED')
BEGIN
  SELECT RAISE(ABORT, 'terminal attempt workspace is immutable');
END;

CREATE TRIGGER attempt_workspaces_immutable_delete
BEFORE DELETE ON attempt_workspaces
BEGIN
  SELECT RAISE(ABORT, 'attempt workspaces are append-only');
END;

CREATE TABLE provider_invocations (
  id                    TEXT PRIMARY KEY,
  run_id                TEXT NOT NULL REFERENCES runs(id),
  node_run_id           TEXT NOT NULL REFERENCES node_runs(id),
  attempt_id            TEXT NOT NULL REFERENCES node_attempts(id),
  ordinal               INTEGER NOT NULL CHECK (ordinal >= 1),
  status                TEXT NOT NULL CHECK (
    status IN ('PREPARED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'UNCERTAIN')
  ),
  requested_provider    TEXT NOT NULL,
  requested_model       TEXT NOT NULL,
  requested_profile_id  TEXT NOT NULL,
  route_set_id          TEXT,
  provider_request_id   TEXT,
  provider_session_id   TEXT,
  provider_process_id   INTEGER,
  provider_process_ref  TEXT,
  observed_provider     TEXT,
  observed_model        TEXT,
  request_digest        TEXT NOT NULL,
  result_status         TEXT,
  result_digest         TEXT,
  result_artifact_ref   TEXT,
  prepared_at           TEXT NOT NULL,
  started_at            TEXT,
  completed_at          TEXT,
  UNIQUE(attempt_id, ordinal)
);

CREATE INDEX provider_invocations_attempt_idx
  ON provider_invocations(attempt_id, status, ordinal);
CREATE UNIQUE INDEX provider_invocations_provider_request_idx
  ON provider_invocations(requested_provider, provider_request_id)
  WHERE provider_request_id IS NOT NULL;

CREATE TABLE invocation_snapshots (
  id                       TEXT PRIMARY KEY,
  invocation_id            TEXT NOT NULL UNIQUE REFERENCES provider_invocations(id),
  schema_version           TEXT NOT NULL,
  route_manifest_json      TEXT NOT NULL,
  route_digest             TEXT NOT NULL,
  prompt_manifest_json     TEXT NOT NULL,
  prompt_digest            TEXT NOT NULL,
  context_manifest_json    TEXT NOT NULL,
  context_digest           TEXT NOT NULL,
  harness_manifest_json    TEXT NOT NULL,
  harness_digest           TEXT NOT NULL,
  policy_snapshot_hash     TEXT NOT NULL,
  system_prompt_digest     TEXT NOT NULL,
  user_prompt_digest       TEXT NOT NULL,
  system_body_ref          TEXT NOT NULL,
  user_body_ref            TEXT NOT NULL,
  canonical_snapshot_json  TEXT NOT NULL,
  snapshot_digest          TEXT NOT NULL,
  created_at               TEXT NOT NULL
);

CREATE UNIQUE INDEX invocation_snapshots_digest_idx
  ON invocation_snapshots(invocation_id, snapshot_digest);

CREATE TRIGGER invocation_snapshots_immutable_update
BEFORE UPDATE ON invocation_snapshots
BEGIN
  SELECT RAISE(ABORT, 'invocation_snapshots are immutable');
END;

CREATE TRIGGER invocation_snapshots_immutable_delete
BEFORE DELETE ON invocation_snapshots
BEGIN
  SELECT RAISE(ABORT, 'invocation_snapshots are immutable');
END;

CREATE TRIGGER provider_invocations_identity_immutable
BEFORE UPDATE ON provider_invocations
WHEN
  NEW.run_id IS NOT OLD.run_id OR
  NEW.node_run_id IS NOT OLD.node_run_id OR
  NEW.attempt_id IS NOT OLD.attempt_id OR
  NEW.ordinal IS NOT OLD.ordinal OR
  NEW.requested_provider IS NOT OLD.requested_provider OR
  NEW.requested_model IS NOT OLD.requested_model OR
  NEW.requested_profile_id IS NOT OLD.requested_profile_id OR
  NEW.route_set_id IS NOT OLD.route_set_id OR
  NEW.request_digest IS NOT OLD.request_digest OR
  NEW.prepared_at IS NOT OLD.prepared_at
BEGIN
  SELECT RAISE(ABORT, 'provider invocation request identity is immutable');
END;

CREATE TRIGGER provider_invocations_snapshot_before_transition
BEFORE UPDATE OF status ON provider_invocations
WHEN NEW.status <> 'PREPARED' AND NOT EXISTS (
  SELECT 1 FROM invocation_snapshots WHERE invocation_id = OLD.id
)
BEGIN
  SELECT RAISE(ABORT, 'provider invocation requires immutable snapshot');
END;

CREATE TRIGGER provider_invocations_status_transition
BEFORE UPDATE OF status ON provider_invocations
WHEN NOT (
  NEW.status = OLD.status OR
  (OLD.status = 'PREPARED' AND NEW.status IN ('RUNNING', 'FAILED', 'CANCELLED')) OR
  (OLD.status = 'RUNNING' AND NEW.status IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'UNCERTAIN')) OR
  (OLD.status = 'UNCERTAIN' AND NEW.status IN ('SUCCEEDED', 'FAILED', 'CANCELLED'))
)
BEGIN
  SELECT RAISE(ABORT, 'invalid provider invocation status transition');
END;

CREATE TRIGGER provider_invocations_immutable_delete
BEFORE DELETE ON provider_invocations
BEGIN
  SELECT RAISE(ABORT, 'provider invocations are append-only receipts');
END;

CREATE TABLE capability_leases (
  id                    TEXT PRIMARY KEY,
  run_id                TEXT NOT NULL REFERENCES runs(id),
  node_run_id           TEXT NOT NULL REFERENCES node_runs(id),
  attempt_id            TEXT NOT NULL REFERENCES node_attempts(id),
  generation            INTEGER NOT NULL CHECK (generation >= 1),
  epoch                 INTEGER NOT NULL CHECK (epoch >= 0),
  status                TEXT NOT NULL CHECK (status IN ('ACTIVE', 'REVOKED', 'EXPIRED')),
  capabilities_json     TEXT NOT NULL,
  scope_json            TEXT NOT NULL,
  policy_snapshot_hash  TEXT NOT NULL,
  issuer                TEXT NOT NULL,
  issued_at             TEXT NOT NULL,
  expires_at            TEXT NOT NULL,
  revoked_at            TEXT,
  revoke_reason         TEXT,
  UNIQUE(attempt_id, generation)
);

CREATE INDEX capability_leases_active_idx
  ON capability_leases(attempt_id, status, expires_at, generation);

CREATE TABLE guard_decisions (
  id                           TEXT PRIMARY KEY,
  run_id                       TEXT NOT NULL REFERENCES runs(id),
  node_run_id                  TEXT REFERENCES node_runs(id),
  attempt_id                   TEXT REFERENCES node_attempts(id),
  invocation_id                TEXT REFERENCES provider_invocations(id),
  phase                        TEXT NOT NULL CHECK (
    phase IN ('run.preflight', 'route.before-approval', 'node.before-invoke', 'effect.before-execute')
  ),
  decision                     TEXT NOT NULL CHECK (decision IN ('allow', 'deny', 'approval-required')),
  idempotency_key              TEXT NOT NULL UNIQUE,
  payload_digest               TEXT NOT NULL,
  policy_snapshot_hash         TEXT NOT NULL,
  capability_lease_id          TEXT REFERENCES capability_leases(id),
  capability_lease_generation  INTEGER,
  approval_grant_id            TEXT REFERENCES approval_grants(id),
  reason_code                  TEXT NOT NULL,
  detail_json                  TEXT,
  created_at                   TEXT NOT NULL
);

CREATE INDEX guard_decisions_run_phase_idx ON guard_decisions(run_id, phase, created_at);
CREATE INDEX guard_decisions_attempt_idx ON guard_decisions(attempt_id, invocation_id);

CREATE TABLE approval_grants (
  id                           TEXT PRIMARY KEY,
  checkpoint_id                TEXT NOT NULL REFERENCES checkpoints(id),
  guard_decision_id            TEXT REFERENCES guard_decisions(id),
  capability_lease_id          TEXT REFERENCES capability_leases(id),
  capability_lease_generation  INTEGER CHECK (
    capability_lease_generation IS NULL OR capability_lease_generation >= 1
  ),
  payload_digest               TEXT NOT NULL,
  policy_snapshot_hash         TEXT NOT NULL,
  allowed_response             TEXT NOT NULL,
  actor_json                   TEXT NOT NULL,
  granted_at                   TEXT NOT NULL,
  revoked_at                   TEXT,
  UNIQUE(checkpoint_id, capability_lease_generation)
);

CREATE INDEX approval_grants_lease_idx
  ON approval_grants(capability_lease_id, capability_lease_generation);
CREATE UNIQUE INDEX approval_grants_checkpoint_once_idx
  ON approval_grants(checkpoint_id);

CREATE TABLE effect_receipts (
  id                           TEXT PRIMARY KEY,
  run_id                       TEXT NOT NULL REFERENCES runs(id),
  node_run_id                  TEXT NOT NULL REFERENCES node_runs(id),
  attempt_id                   TEXT NOT NULL REFERENCES node_attempts(id),
  invocation_id                TEXT REFERENCES provider_invocations(id),
  effect_key                   TEXT NOT NULL UNIQUE,
  kind                         TEXT NOT NULL,
  status                       TEXT NOT NULL CHECK (
    status IN ('PREPARED', 'COMMITTED', 'FAILED', 'DENIED', 'CANCELLED', 'COMPENSATED', 'UNCERTAIN')
  ),
  request_digest               TEXT NOT NULL,
  policy_snapshot_hash         TEXT NOT NULL,
  lease_owner                  TEXT NOT NULL,
  lease_epoch                  INTEGER NOT NULL CHECK (lease_epoch >= 0),
  capability_lease_id          TEXT REFERENCES capability_leases(id),
  capability_lease_generation  INTEGER,
  guard_decision_id            TEXT REFERENCES guard_decisions(id),
  approval_grant_id            TEXT REFERENCES approval_grants(id),
  external_id                  TEXT,
  result_digest                TEXT,
  reconciliation_json          TEXT,
  uncertainty_reason           TEXT,
  parent_effect_id             TEXT REFERENCES effect_receipts(id),
  prepared_at                  TEXT NOT NULL,
  completed_at                 TEXT,
  updated_at                   TEXT NOT NULL
);

CREATE INDEX effect_receipts_attempt_idx
  ON effect_receipts(attempt_id, status, prepared_at);
CREATE INDEX effect_receipts_reconcile_idx
  ON effect_receipts(status, updated_at);
CREATE INDEX effect_receipts_parent_idx ON effect_receipts(parent_effect_id);

-- Capability, guard, approval, and effect rows are the privileged-effect
-- authority chain. Application fencing is necessary but not sufficient: a
-- stale or accidental raw SQL writer must fail at the database boundary too.
CREATE UNIQUE INDEX capability_leases_one_active_idx
  ON capability_leases(attempt_id)
  WHERE status = 'ACTIVE';

CREATE TRIGGER capability_leases_contract_insert
BEFORE INSERT ON capability_leases
WHEN
  NEW.status <> 'ACTIVE' OR
  json_valid(NEW.capabilities_json) <> 1 OR
  json_type(NEW.capabilities_json) <> 'array' OR
  json_array_length(NEW.capabilities_json) < 1 OR
  json_valid(NEW.scope_json) <> 1 OR
  json_type(NEW.scope_json) <> 'object' OR
  julianday(NEW.issued_at) IS NULL OR julianday(NEW.expires_at) IS NULL OR
  julianday(NEW.expires_at) <= julianday(NEW.issued_at) OR
  NEW.revoked_at IS NOT NULL OR NEW.revoke_reason IS NOT NULL OR
  NOT EXISTS (
    SELECT 1
    FROM node_attempts AS attempt
    JOIN node_runs AS node ON node.id = attempt.node_run_id
    WHERE attempt.id = NEW.attempt_id
      AND node.id = NEW.node_run_id
      AND node.run_id = NEW.run_id
      AND attempt.lease_epoch = NEW.epoch
      AND attempt.lease_expires_at IS NOT NULL
      AND julianday(NEW.expires_at) <= julianday(attempt.lease_expires_at)
  )
BEGIN
  SELECT RAISE(ABORT, 'invalid capability lease contract');
END;

CREATE TRIGGER capability_leases_identity_immutable
BEFORE UPDATE ON capability_leases
WHEN
  NEW.id IS NOT OLD.id OR
  NEW.run_id IS NOT OLD.run_id OR
  NEW.node_run_id IS NOT OLD.node_run_id OR
  NEW.attempt_id IS NOT OLD.attempt_id OR
  NEW.generation IS NOT OLD.generation OR
  NEW.epoch IS NOT OLD.epoch OR
  NEW.capabilities_json IS NOT OLD.capabilities_json OR
  NEW.scope_json IS NOT OLD.scope_json OR
  NEW.policy_snapshot_hash IS NOT OLD.policy_snapshot_hash OR
  NEW.issuer IS NOT OLD.issuer OR
  NEW.issued_at IS NOT OLD.issued_at OR
  NEW.expires_at IS NOT OLD.expires_at
BEGIN
  SELECT RAISE(ABORT, 'capability lease identity is immutable');
END;

CREATE TRIGGER capability_leases_status_transition
BEFORE UPDATE ON capability_leases
WHEN NOT (
  NEW.status = OLD.status OR
  (OLD.status = 'ACTIVE' AND NEW.status IN ('REVOKED', 'EXPIRED'))
)
BEGIN
  SELECT RAISE(ABORT, 'invalid capability lease status transition');
END;

CREATE TRIGGER capability_leases_status_metadata
BEFORE UPDATE ON capability_leases
WHEN
  (NEW.status = 'ACTIVE' AND (NEW.revoked_at IS NOT NULL OR NEW.revoke_reason IS NOT NULL)) OR
  ((NEW.revoked_at IS NULL) <> (NEW.revoke_reason IS NULL)) OR
  (NEW.status = 'REVOKED' AND (NEW.revoked_at IS NULL OR NEW.revoke_reason IS NULL))
BEGIN
  SELECT RAISE(ABORT, 'invalid capability lease status metadata');
END;

CREATE TRIGGER capability_leases_immutable_delete
BEFORE DELETE ON capability_leases
BEGIN
  SELECT RAISE(ABORT, 'capability leases are append-only authority records');
END;

CREATE TRIGGER guard_decisions_contract_insert
BEFORE INSERT ON guard_decisions
WHEN
  NEW.approval_grant_id IS NOT NULL OR
  (NEW.detail_json IS NOT NULL AND json_valid(NEW.detail_json) <> 1) OR
  ((NEW.capability_lease_id IS NULL) <> (NEW.capability_lease_generation IS NULL)) OR
  (NEW.phase = 'run.preflight') OR
  (NEW.decision = 'approval-required' AND
   NEW.phase IN ('node.before-invoke', 'effect.before-execute') AND
   NEW.capability_lease_id IS NULL) OR
  (NEW.phase = 'route.before-approval' AND (
    NEW.node_run_id IS NOT NULL OR NEW.attempt_id IS NOT NULL OR
    NEW.invocation_id IS NOT NULL OR NEW.capability_lease_id IS NOT NULL OR
    NEW.capability_lease_generation IS NOT NULL
  )) OR
  (NEW.phase IN ('node.before-invoke', 'effect.before-execute') AND (
    NEW.node_run_id IS NULL OR NEW.attempt_id IS NULL
  )) OR
  (NEW.phase = 'effect.before-execute' AND NEW.capability_lease_id IS NULL) OR
  (NEW.attempt_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM node_attempts AS attempt
    JOIN node_runs AS node ON node.id = attempt.node_run_id
    WHERE attempt.id = NEW.attempt_id
      AND node.id = NEW.node_run_id
      AND node.run_id = NEW.run_id
  )) OR
  (NEW.invocation_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM provider_invocations AS invocation
    WHERE invocation.id = NEW.invocation_id
      AND invocation.run_id = NEW.run_id
      AND invocation.node_run_id = NEW.node_run_id
      AND invocation.attempt_id = NEW.attempt_id
  )) OR
  (NEW.capability_lease_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM capability_leases AS capability
    WHERE capability.id = NEW.capability_lease_id
      AND capability.generation = NEW.capability_lease_generation
      AND capability.run_id = NEW.run_id
      AND capability.node_run_id = NEW.node_run_id
      AND capability.attempt_id = NEW.attempt_id
      AND capability.policy_snapshot_hash = NEW.policy_snapshot_hash
  ))
BEGIN
  SELECT RAISE(ABORT, 'invalid guard decision contract');
END;

CREATE TRIGGER guard_decisions_immutable_update
BEFORE UPDATE ON guard_decisions
WHEN
  NEW.id IS NOT OLD.id OR
  NEW.run_id IS NOT OLD.run_id OR
  NEW.node_run_id IS NOT OLD.node_run_id OR
  NEW.attempt_id IS NOT OLD.attempt_id OR
  NEW.invocation_id IS NOT OLD.invocation_id OR
  NEW.phase IS NOT OLD.phase OR
  NEW.decision IS NOT OLD.decision OR
  NEW.idempotency_key IS NOT OLD.idempotency_key OR
  NEW.payload_digest IS NOT OLD.payload_digest OR
  NEW.policy_snapshot_hash IS NOT OLD.policy_snapshot_hash OR
  NEW.capability_lease_id IS NOT OLD.capability_lease_id OR
  NEW.capability_lease_generation IS NOT OLD.capability_lease_generation OR
  NEW.reason_code IS NOT OLD.reason_code OR
  NEW.detail_json IS NOT OLD.detail_json OR
  NEW.created_at IS NOT OLD.created_at OR
  (OLD.approval_grant_id IS NOT NULL AND NEW.approval_grant_id IS NOT OLD.approval_grant_id) OR
  (OLD.approval_grant_id IS NULL AND NEW.approval_grant_id IS NULL) OR
  (NEW.approval_grant_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM approval_grants AS approval
    WHERE approval.id = NEW.approval_grant_id
      AND approval.guard_decision_id = OLD.id
  ))
BEGIN
  SELECT RAISE(ABORT, 'guard decisions are immutable except one approval binding');
END;

CREATE TRIGGER guard_decisions_immutable_delete
BEFORE DELETE ON guard_decisions
BEGIN
  SELECT RAISE(ABORT, 'guard decisions are append-only');
END;

CREATE TRIGGER approval_grants_contract_insert
BEFORE INSERT ON approval_grants
WHEN
  NEW.allowed_response <> 'approve' OR
  NEW.revoked_at IS NOT NULL OR
  json_valid(NEW.actor_json) <> 1 OR
  NOT EXISTS (
    SELECT 1
    FROM guard_decisions AS decision
    JOIN checkpoints AS checkpoint ON checkpoint.id = NEW.checkpoint_id
    LEFT JOIN capability_leases AS previous_capability
      ON previous_capability.id = decision.capability_lease_id
     AND previous_capability.generation = decision.capability_lease_generation
    LEFT JOIN capability_leases AS elevated_capability
      ON elevated_capability.id = NEW.capability_lease_id
     AND elevated_capability.generation = NEW.capability_lease_generation
    WHERE decision.id = NEW.guard_decision_id
      AND decision.decision = 'approval-required'
      AND decision.approval_grant_id IS NULL
      AND decision.payload_digest = NEW.payload_digest
      AND decision.policy_snapshot_hash = NEW.policy_snapshot_hash
      AND checkpoint.run_id = decision.run_id
      AND checkpoint.lifecycle_state = 'DECIDED'
      AND checkpoint.status = 'answered'
      AND checkpoint.response = 'approve'
      AND checkpoint.actor_json = NEW.actor_json
      AND checkpoint.approved_snapshot_hash = checkpoint.payload_digest
      AND checkpoint.approval_grant_id IS NULL
      AND (
        (
          decision.phase = 'route.before-approval'
          AND decision.node_run_id IS NULL
          AND decision.attempt_id IS NULL
          AND decision.capability_lease_id IS NULL
          AND decision.capability_lease_generation IS NULL
          AND NEW.capability_lease_id IS NULL
          AND NEW.capability_lease_generation IS NULL
          AND checkpoint.owner_kind = 'run'
          AND checkpoint.owner_id = decision.run_id
          AND checkpoint.node_run_id IS NULL
          AND checkpoint.effect_id IS NULL
          AND checkpoint.kind = 'model-route-approval'
        ) OR (
          decision.phase IN ('node.before-invoke', 'effect.before-execute')
          AND previous_capability.id IS NOT NULL
          AND elevated_capability.id IS NOT NULL
          AND checkpoint.owner_kind = 'node'
          AND checkpoint.owner_id = decision.node_run_id
          AND checkpoint.node_run_id = decision.node_run_id
          AND checkpoint.effect_id IS NULL
          AND checkpoint.kind IN ('risky-change-confirmation', 'escalation')
          AND elevated_capability.attempt_id = previous_capability.attempt_id
          AND elevated_capability.generation = previous_capability.generation + 1
          AND elevated_capability.policy_snapshot_hash = NEW.policy_snapshot_hash
          AND elevated_capability.issuer LIKE 'approval:%'
        )
      )
  )
BEGIN
  SELECT RAISE(ABORT, 'invalid approval grant contract');
END;

CREATE TRIGGER approval_grants_immutable_update
BEFORE UPDATE ON approval_grants
WHEN
  NEW.id IS NOT OLD.id OR
  NEW.checkpoint_id IS NOT OLD.checkpoint_id OR
  NEW.guard_decision_id IS NOT OLD.guard_decision_id OR
  NEW.capability_lease_id IS NOT OLD.capability_lease_id OR
  NEW.capability_lease_generation IS NOT OLD.capability_lease_generation OR
  NEW.payload_digest IS NOT OLD.payload_digest OR
  NEW.policy_snapshot_hash IS NOT OLD.policy_snapshot_hash OR
  NEW.allowed_response IS NOT OLD.allowed_response OR
  NEW.actor_json IS NOT OLD.actor_json OR
  NEW.granted_at IS NOT OLD.granted_at OR
  (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS NOT OLD.revoked_at)
BEGIN
  SELECT RAISE(ABORT, 'approval grant identity is immutable');
END;

CREATE TRIGGER approval_grants_immutable_delete
BEFORE DELETE ON approval_grants
BEGIN
  SELECT RAISE(ABORT, 'approval grants are append-only');
END;

CREATE TRIGGER effect_receipts_contract_insert
BEFORE INSERT ON effect_receipts
WHEN EXISTS (
  SELECT 1 FROM runs
  WHERE id = NEW.run_id AND runtime_schema_version = 'beaver.runtime/v1'
) AND (
  NEW.status NOT IN ('PREPARED', 'DENIED') OR
  NEW.capability_lease_id IS NULL OR NEW.capability_lease_generation IS NULL OR
  NEW.guard_decision_id IS NULL OR
  (NEW.reconciliation_json IS NOT NULL AND json_valid(NEW.reconciliation_json) <> 1) OR
  (NEW.status = 'PREPARED' AND (
    NEW.completed_at IS NOT NULL OR NEW.external_id IS NOT NULL OR
    NEW.result_digest IS NOT NULL OR NEW.uncertainty_reason IS NOT NULL
  )) OR
  (NEW.status = 'DENIED' AND NEW.completed_at IS NULL) OR
  (NEW.status = 'DENIED' AND NEW.approval_grant_id IS NOT NULL) OR
  NEW.parent_effect_id = NEW.id OR
  NOT EXISTS (
    SELECT 1
    FROM node_attempts AS attempt
    JOIN node_runs AS node ON node.id = attempt.node_run_id
    WHERE attempt.id = NEW.attempt_id
      AND node.id = NEW.node_run_id
      AND node.run_id = NEW.run_id
      AND attempt.lease_owner = NEW.lease_owner
      AND attempt.lease_epoch = NEW.lease_epoch
  ) OR
  NOT EXISTS (
    SELECT 1 FROM capability_leases AS capability
    WHERE capability.id = NEW.capability_lease_id
      AND capability.generation = NEW.capability_lease_generation
      AND capability.run_id = NEW.run_id
      AND capability.node_run_id = NEW.node_run_id
      AND capability.attempt_id = NEW.attempt_id
      AND capability.policy_snapshot_hash = NEW.policy_snapshot_hash
  ) OR
  NOT EXISTS (
    SELECT 1 FROM guard_decisions AS decision
    WHERE decision.id = NEW.guard_decision_id
      AND decision.phase = 'effect.before-execute'
      AND decision.run_id = NEW.run_id
      AND decision.node_run_id = NEW.node_run_id
      AND decision.attempt_id = NEW.attempt_id
      AND decision.invocation_id IS NEW.invocation_id
      AND decision.payload_digest = NEW.request_digest
      AND decision.policy_snapshot_hash = NEW.policy_snapshot_hash
      AND decision.capability_lease_id = NEW.capability_lease_id
      AND decision.capability_lease_generation = NEW.capability_lease_generation
      AND (
        (NEW.status = 'DENIED' AND decision.decision = 'deny') OR
        (NEW.status = 'PREPARED' AND decision.decision IN ('allow', 'approval-required'))
      )
      AND (decision.decision <> 'approval-required' OR NEW.approval_grant_id IS NOT NULL)
  ) OR
  (NEW.approval_grant_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM approval_grants AS approval
    WHERE approval.id = NEW.approval_grant_id
      AND approval.capability_lease_id = NEW.capability_lease_id
      AND approval.capability_lease_generation = NEW.capability_lease_generation
      AND approval.payload_digest = NEW.request_digest
      AND approval.policy_snapshot_hash = NEW.policy_snapshot_hash
      AND approval.allowed_response = 'approve'
      AND approval.revoked_at IS NULL
  ))
)
BEGIN
  SELECT RAISE(ABORT, 'invalid effect receipt contract');
END;

CREATE TRIGGER effect_receipts_identity_immutable
BEFORE UPDATE ON effect_receipts
WHEN
  NEW.id IS NOT OLD.id OR
  NEW.run_id IS NOT OLD.run_id OR
  NEW.node_run_id IS NOT OLD.node_run_id OR
  NEW.attempt_id IS NOT OLD.attempt_id OR
  NEW.invocation_id IS NOT OLD.invocation_id OR
  NEW.effect_key IS NOT OLD.effect_key OR
  NEW.kind IS NOT OLD.kind OR
  NEW.request_digest IS NOT OLD.request_digest OR
  NEW.policy_snapshot_hash IS NOT OLD.policy_snapshot_hash OR
  NEW.lease_owner IS NOT OLD.lease_owner OR
  NEW.lease_epoch IS NOT OLD.lease_epoch OR
  NEW.capability_lease_id IS NOT OLD.capability_lease_id OR
  NEW.capability_lease_generation IS NOT OLD.capability_lease_generation OR
  NEW.guard_decision_id IS NOT OLD.guard_decision_id OR
  NEW.approval_grant_id IS NOT OLD.approval_grant_id OR
  NEW.parent_effect_id IS NOT OLD.parent_effect_id OR
  NEW.prepared_at IS NOT OLD.prepared_at
BEGIN
  SELECT RAISE(ABORT, 'effect receipt request identity is immutable');
END;

CREATE TRIGGER effect_receipts_status_transition
BEFORE UPDATE OF status ON effect_receipts
WHEN NOT (
  NEW.status = OLD.status OR
  (OLD.status = 'PREPARED' AND NEW.status IN (
    'COMMITTED', 'FAILED', 'DENIED', 'CANCELLED', 'UNCERTAIN'
  )) OR
  (OLD.status = 'UNCERTAIN' AND NEW.status IN ('COMMITTED', 'FAILED', 'CANCELLED')) OR
  (OLD.status = 'COMMITTED' AND NEW.status = 'COMPENSATED')
)
BEGIN
  SELECT RAISE(ABORT, 'invalid effect receipt status transition');
END;

CREATE TRIGGER effect_receipts_status_metadata
BEFORE UPDATE ON effect_receipts
WHEN
  (NEW.status = 'PREPARED' AND (
    NEW.completed_at IS NOT NULL OR NEW.external_id IS NOT NULL OR
    NEW.result_digest IS NOT NULL OR NEW.uncertainty_reason IS NOT NULL
  )) OR
  (NEW.status = 'COMMITTED' AND (NEW.completed_at IS NULL OR NEW.result_digest IS NULL)) OR
  (NEW.status = 'UNCERTAIN' AND (
    NEW.completed_at IS NULL OR NEW.uncertainty_reason IS NULL
  )) OR
  (NEW.status IN ('FAILED', 'DENIED', 'CANCELLED', 'COMPENSATED') AND NEW.completed_at IS NULL) OR
  (NEW.reconciliation_json IS NOT NULL AND json_valid(NEW.reconciliation_json) <> 1)
BEGIN
  SELECT RAISE(ABORT, 'invalid effect receipt status metadata');
END;

CREATE TRIGGER effect_receipts_immutable_delete
BEFORE DELETE ON effect_receipts
BEGIN
  SELECT RAISE(ABORT, 'effect receipts are append-only');
END;

ALTER TABLE events
  ADD COLUMN spec_version TEXT NOT NULL DEFAULT 'beaver.event/legacy-v0';
ALTER TABLE events ADD COLUMN execution_id TEXT;
ALTER TABLE events ADD COLUMN workflow_version_id TEXT REFERENCES workflow_versions(id);
ALTER TABLE events ADD COLUMN ir_hash TEXT;
ALTER TABLE events ADD COLUMN node_run_id TEXT REFERENCES node_runs(id);
ALTER TABLE events ADD COLUMN attempt_id TEXT REFERENCES node_attempts(id);
ALTER TABLE events ADD COLUMN causation_event_id INTEGER REFERENCES events(id);

UPDATE events
SET spec_version = 'beaver.event/legacy-v0',
    execution_id = run_id,
    workflow_version_id = (SELECT workflow_version_id FROM runs WHERE runs.id = events.run_id),
    ir_hash = (SELECT ir_hash FROM runs WHERE runs.id = events.run_id);

CREATE INDEX events_execution_idx ON events(execution_id, id);
CREATE INDEX events_workflow_version_idx ON events(workflow_version_id, id);
CREATE INDEX events_node_run_idx ON events(node_run_id, id);
CREATE INDEX events_attempt_idx ON events(attempt_id, id);
CREATE INDEX events_causation_idx ON events(causation_event_id);

-- V1 events are the authoritative semantic ledger. DAO-only append discipline
-- is not sufficient against raw SQL recovery or administrative writers.
CREATE TRIGGER events_v1_immutable_update
BEFORE UPDATE ON events
WHEN OLD.spec_version = 'beaver.event/v1'
BEGIN
  SELECT RAISE(ABORT, 'beaver.event/v1 events are append-only');
END;

CREATE TRIGGER events_v1_immutable_delete
BEFORE DELETE ON events
WHEN OLD.spec_version = 'beaver.event/v1'
BEGIN
  SELECT RAISE(ABORT, 'beaver.event/v1 events are append-only');
END;

ALTER TABLE checkpoints ADD COLUMN runtime_schema_version TEXT;
ALTER TABLE checkpoints ADD COLUMN lifecycle_state TEXT CHECK (
  lifecycle_state IN ('OPEN', 'DECIDED', 'EXPIRED', 'CANCELLED')
);
ALTER TABLE checkpoints ADD COLUMN owner_kind TEXT CHECK (owner_kind IN ('run', 'node', 'effect'));
ALTER TABLE checkpoints ADD COLUMN owner_id TEXT;
ALTER TABLE checkpoints ADD COLUMN node_run_id TEXT REFERENCES node_runs(id);
ALTER TABLE checkpoints ADD COLUMN effect_id TEXT REFERENCES effect_receipts(id);
ALTER TABLE checkpoints ADD COLUMN generation INTEGER CHECK (generation >= 0);
ALTER TABLE checkpoints ADD COLUMN payload_digest TEXT;
ALTER TABLE checkpoints ADD COLUMN payload_artifact_id TEXT;
ALTER TABLE checkpoints ADD COLUMN prompt_hash TEXT;
ALTER TABLE checkpoints ADD COLUMN allowed_responses_json TEXT;
ALTER TABLE checkpoints ADD COLUMN actor_json TEXT;
ALTER TABLE checkpoints ADD COLUMN opened_at TEXT;
ALTER TABLE checkpoints ADD COLUMN deadline_at TEXT;
ALTER TABLE checkpoints ADD COLUMN decided_at TEXT;
ALTER TABLE checkpoints ADD COLUMN decision_json TEXT;
ALTER TABLE checkpoints ADD COLUMN approved_snapshot_hash TEXT;
ALTER TABLE checkpoints ADD COLUMN approval_grant_id TEXT REFERENCES approval_grants(id);

UPDATE checkpoints
SET runtime_schema_version = 'legacy/v7',
    lifecycle_state = CASE
      WHEN status = 'pending' THEN 'OPEN'
      WHEN status = 'answered' THEN 'DECIDED'
      ELSE 'CANCELLED'
    END,
    owner_kind = 'run',
    owner_id = run_id,
    generation = rowid,
    payload_digest = 'legacy:' || id,
    prompt_hash = 'legacy:' || id,
    allowed_responses_json = '{"kind":"legacy"}',
    opened_at = (SELECT started_at FROM runs WHERE runs.id = checkpoints.run_id);

CREATE TRIGGER checkpoints_v1_contract_insert
BEFORE INSERT ON checkpoints
WHEN NEW.runtime_schema_version = 'beaver.runtime/v1'
BEGIN
  SELECT CASE WHEN
    NEW.lifecycle_state IS NULL OR
    NEW.owner_kind IS NULL OR NEW.owner_id IS NULL OR
    NEW.generation IS NULL OR NEW.payload_digest IS NULL OR
    NEW.prompt_hash IS NULL OR NEW.allowed_responses_json IS NULL OR
    NEW.opened_at IS NULL OR
    (NEW.owner_kind = 'run' AND (
      NEW.owner_id <> NEW.run_id OR NEW.node_run_id IS NOT NULL OR NEW.effect_id IS NOT NULL
    )) OR
    (NEW.owner_kind = 'node' AND (
      NEW.owner_id <> NEW.node_run_id OR NEW.effect_id IS NOT NULL OR
      NOT EXISTS (
        SELECT 1 FROM node_runs
        WHERE id = NEW.node_run_id AND run_id = NEW.run_id
      )
    )) OR
    (NEW.owner_kind = 'effect' AND (
      NEW.owner_id <> NEW.effect_id OR NEW.node_run_id IS NULL OR
      NOT EXISTS (
        SELECT 1 FROM effect_receipts
        WHERE id = NEW.effect_id AND run_id = NEW.run_id AND node_run_id = NEW.node_run_id
      )
    )) OR
    (NEW.lifecycle_state = 'OPEN' AND (
      NEW.status <> 'pending' OR NEW.response IS NOT NULL OR NEW.actor_json IS NOT NULL OR
      NEW.decided_at IS NOT NULL OR NEW.decision_json IS NOT NULL OR
      NEW.approved_snapshot_hash IS NOT NULL
    )) OR
    (NEW.lifecycle_state = 'DECIDED' AND (
      NEW.status <> 'answered' OR NEW.response IS NULL OR NEW.actor_json IS NULL OR
      NEW.decided_at IS NULL OR NEW.decision_json IS NULL OR
      NEW.approved_snapshot_hash IS NULL
    ))
  THEN RAISE(ABORT, 'invalid beaver.runtime/v1 checkpoint contract') END;
END;

CREATE TRIGGER checkpoints_v1_contract_update
BEFORE UPDATE ON checkpoints
WHEN NEW.runtime_schema_version = 'beaver.runtime/v1'
BEGIN
  SELECT CASE WHEN
    NEW.owner_kind IS NULL OR NEW.owner_id IS NULL OR
    NEW.generation IS NULL OR NEW.payload_digest IS NULL OR
    NEW.prompt_hash IS NULL OR NEW.allowed_responses_json IS NULL OR
    NEW.opened_at IS NULL OR
    NEW.owner_kind <> OLD.owner_kind OR NEW.owner_id <> OLD.owner_id OR
    NEW.generation <> OLD.generation OR NEW.kind <> OLD.kind OR
    NEW.payload_digest <> OLD.payload_digest OR NEW.prompt_hash <> OLD.prompt_hash OR
    (NEW.owner_kind = 'run' AND (
      NEW.owner_id <> NEW.run_id OR NEW.node_run_id IS NOT NULL OR NEW.effect_id IS NOT NULL
    )) OR
    (NEW.owner_kind = 'node' AND (
      NEW.owner_id <> NEW.node_run_id OR NEW.effect_id IS NOT NULL OR
      NOT EXISTS (
        SELECT 1 FROM node_runs
        WHERE id = NEW.node_run_id AND run_id = NEW.run_id
      )
    )) OR
    (NEW.owner_kind = 'effect' AND (
      NEW.owner_id <> NEW.effect_id OR NEW.node_run_id IS NULL OR
      NOT EXISTS (
        SELECT 1 FROM effect_receipts
        WHERE id = NEW.effect_id AND run_id = NEW.run_id AND node_run_id = NEW.node_run_id
      )
    )) OR
    (NEW.lifecycle_state = 'OPEN' AND (
      NEW.status <> 'pending' OR NEW.response IS NOT NULL OR NEW.actor_json IS NOT NULL OR
      NEW.decided_at IS NOT NULL OR NEW.decision_json IS NOT NULL OR
      NEW.approved_snapshot_hash IS NOT NULL
    )) OR
    (NEW.lifecycle_state = 'DECIDED' AND (
      NEW.status <> 'answered' OR NEW.response IS NULL OR NEW.actor_json IS NULL OR
      NEW.decided_at IS NULL OR NEW.decision_json IS NULL OR
      NEW.approved_snapshot_hash IS NULL
    ))
  THEN RAISE(ABORT, 'invalid beaver.runtime/v1 checkpoint contract') END;
END;

CREATE UNIQUE INDEX checkpoints_runtime_owner_generation_kind_idx
  ON checkpoints(owner_kind, owner_id, generation, kind)
  WHERE owner_kind IS NOT NULL AND owner_id IS NOT NULL AND generation IS NOT NULL;
CREATE INDEX checkpoints_node_run_idx ON checkpoints(node_run_id, lifecycle_state);
CREATE INDEX checkpoints_effect_idx ON checkpoints(effect_id, lifecycle_state);
CREATE INDEX checkpoints_approval_grant_idx ON checkpoints(approval_grant_id);
