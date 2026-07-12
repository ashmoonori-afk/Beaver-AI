-- beaver:migration-transaction: runner
-- Immutable evidence and provenance ledger.
--
-- This migration deliberately leaves the legacy artifacts/costs shapes intact.
-- Runtime-v1 evidence is keyed by node attempt and content hashes; future cost
-- enrichment can be added once provider completion has a single authoritative
-- writer instead of weakening this append-only boundary with nullable claims.

CREATE TABLE model_catalog_snapshots (
  id                  TEXT PRIMARY KEY,
  schema_version      TEXT NOT NULL,
  catalog_hash        TEXT NOT NULL UNIQUE,
  source              TEXT NOT NULL,
  effective_at        TEXT NOT NULL,
  canonical_json      TEXT NOT NULL CHECK (json_valid(canonical_json) = 1),
  created_at          TEXT NOT NULL
);

CREATE TABLE route_sets (
  id                         TEXT PRIMARY KEY,
  run_id                     TEXT NOT NULL REFERENCES runs(id),
  workflow_version_id        TEXT NOT NULL REFERENCES workflow_versions(id),
  catalog_snapshot_id        TEXT NOT NULL REFERENCES model_catalog_snapshots(id),
  policy_snapshot_hash       TEXT NOT NULL,
  recommendation_id          TEXT NOT NULL,
  approval_grant_id          TEXT REFERENCES approval_grants(id),
  route_hash                 TEXT NOT NULL UNIQUE,
  canonical_json             TEXT NOT NULL CHECK (json_valid(canonical_json) = 1),
  created_at                 TEXT NOT NULL,
  UNIQUE(run_id, recommendation_id)
);

CREATE TABLE prompt_snapshots (
  id                    TEXT PRIMARY KEY,
  invocation_id         TEXT NOT NULL UNIQUE REFERENCES provider_invocations(id),
  schema_version        TEXT NOT NULL,
  profile_id            TEXT NOT NULL,
  preset_id             TEXT,
  preset_version        TEXT,
  manifest_hash         TEXT NOT NULL,
  bundle_hash           TEXT NOT NULL,
  delivery_hash         TEXT NOT NULL,
  system_prompt_hash    TEXT NOT NULL,
  user_prompt_hash      TEXT NOT NULL,
  system_body_ref       TEXT NOT NULL,
  user_body_ref         TEXT NOT NULL,
  canonical_json        TEXT NOT NULL CHECK (json_valid(canonical_json) = 1),
  created_at            TEXT NOT NULL
);

CREATE TABLE prompt_snapshot_components (
  prompt_snapshot_id  TEXT NOT NULL REFERENCES prompt_snapshots(id),
  position            INTEGER NOT NULL CHECK (position >= 0),
  component_id        TEXT NOT NULL,
  source_kind         TEXT NOT NULL,
  trust               TEXT NOT NULL CHECK (trust IN ('trusted-instruction', 'untrusted-data')),
  component_hash      TEXT NOT NULL,
  artifact_ref        TEXT NOT NULL,
  PRIMARY KEY(prompt_snapshot_id, position),
  UNIQUE(prompt_snapshot_id, component_id)
);

CREATE TABLE context_manifests (
  id                 TEXT PRIMARY KEY,
  invocation_id      TEXT NOT NULL UNIQUE REFERENCES provider_invocations(id),
  schema_version     TEXT NOT NULL,
  manifest_hash      TEXT NOT NULL,
  total_byte_length  INTEGER NOT NULL CHECK (total_byte_length >= 0),
  canonical_json     TEXT NOT NULL CHECK (json_valid(canonical_json) = 1),
  created_at         TEXT NOT NULL
);

-- Collector-owned rows exist before an EvidenceBundle is accepted. The
-- evidence ledger never creates these rows from bundle claims.
CREATE TABLE artifact_provenance (
  id                         TEXT PRIMARY KEY,
  attempt_id                 TEXT NOT NULL REFERENCES node_attempts(id),
  workspace_id               TEXT NOT NULL REFERENCES attempt_workspaces(id),
  workspace_generation       INTEGER NOT NULL CHECK (workspace_generation >= 1),
  workspace_record_hash      TEXT NOT NULL,
  artifact_id                TEXT NOT NULL,
  artifact_kind              TEXT NOT NULL,
  producer_kind              TEXT NOT NULL CHECK (
    producer_kind IN (
      'workspace-collector', 'command-runner', 'provider',
      'evaluator', 'git-diff', 'integration'
    )
  ),
  content_hash               TEXT NOT NULL,
  byte_length                INTEGER NOT NULL CHECK (byte_length >= 0),
  relative_path              TEXT,
  observed_realpath_hash     TEXT,
  collector_id               TEXT NOT NULL,
  collector_version          TEXT NOT NULL,
  collector_attestation_hash TEXT NOT NULL,
  collector_attestation_json TEXT NOT NULL CHECK (json_valid(collector_attestation_json) = 1),
  retention_class            TEXT NOT NULL DEFAULT 'run' CHECK (
    retention_class IN ('ephemeral', 'run', 'failure', 'audit')
  ),
  created_at                 TEXT NOT NULL,
  UNIQUE(attempt_id, artifact_id),
  UNIQUE(attempt_id, collector_attestation_hash)
);

CREATE INDEX artifact_provenance_attempt_idx
  ON artifact_provenance(attempt_id, artifact_id);
CREATE INDEX artifact_provenance_hash_idx
  ON artifact_provenance(content_hash, collector_attestation_hash);

CREATE TABLE evidence_bundles (
  id                           TEXT PRIMARY KEY,
  bundle_hash                  TEXT NOT NULL UNIQUE,
  schema_version               TEXT NOT NULL,
  analyzer_version             TEXT NOT NULL,
  workflow_version_id          TEXT NOT NULL REFERENCES workflow_versions(id),
  ir_hash                      TEXT NOT NULL,
  run_id                       TEXT NOT NULL REFERENCES runs(id),
  execution_id                 TEXT NOT NULL,
  node_run_id                  TEXT NOT NULL REFERENCES node_runs(id),
  node_key                     TEXT NOT NULL,
  node_spec_hash               TEXT NOT NULL,
  obligations_hash             TEXT NOT NULL,
  policy_snapshot_hash         TEXT NOT NULL,
  attempt_id                   TEXT NOT NULL UNIQUE REFERENCES node_attempts(id),
  attempt_ordinal              INTEGER NOT NULL CHECK (attempt_ordinal >= 1),
  attempt_idempotency_key      TEXT NOT NULL,
  attempt_lease_epoch          INTEGER NOT NULL CHECK (attempt_lease_epoch >= 1),
  workspace_id                 TEXT NOT NULL REFERENCES attempt_workspaces(id),
  workspace_generation         INTEGER NOT NULL CHECK (workspace_generation >= 1),
  workspace_record_hash        TEXT NOT NULL,
  workspace_root_realpath_hash TEXT NOT NULL,
  base_commit                  TEXT NOT NULL,
  base_tree                    TEXT NOT NULL,
  head_commit                  TEXT NOT NULL,
  head_tree                    TEXT NOT NULL,
  evidence_subject_hash        TEXT NOT NULL,
  verification_policy_hash     TEXT NOT NULL,
  change_manifest_hash         TEXT NOT NULL,
  provider_provenance_hash     TEXT NOT NULL,
  artifact_manifest_hash       TEXT NOT NULL,
  integration_snapshot_hash    TEXT,
  verdict                      TEXT NOT NULL CHECK (verdict IN ('pass', 'fail', 'inconclusive')),
  canonical_json               TEXT NOT NULL CHECK (json_valid(canonical_json) = 1),
  signing_key_id               TEXT,
  signature                    TEXT,
  created_at                   TEXT NOT NULL,
  CHECK ((signing_key_id IS NULL) = (signature IS NULL))
);

CREATE INDEX evidence_bundles_run_idx ON evidence_bundles(run_id, created_at);
CREATE INDEX evidence_bundles_node_idx ON evidence_bundles(node_run_id, attempt_ordinal);

CREATE TABLE verification_results (
  id               TEXT PRIMARY KEY,
  evidence_bundle_id TEXT NOT NULL REFERENCES evidence_bundles(id),
  obligation_id    TEXT NOT NULL,
  evidence_kind    TEXT NOT NULL CHECK (evidence_kind IN ('command', 'artifact', 'evaluator')),
  verdict          TEXT NOT NULL CHECK (verdict IN ('pass', 'fail', 'inconclusive')),
  obligation_json  TEXT NOT NULL CHECK (json_valid(obligation_json) = 1),
  evidence_json    TEXT NOT NULL CHECK (json_valid(evidence_json) = 1),
  issues_json      TEXT NOT NULL CHECK (json_valid(issues_json) = 1),
  result_hash      TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  UNIQUE(evidence_bundle_id, obligation_id)
);

CREATE INDEX verification_results_bundle_idx
  ON verification_results(evidence_bundle_id, obligation_id);

CREATE TABLE review_verdicts (
  id                       TEXT PRIMARY KEY,
  evidence_bundle_id       TEXT NOT NULL REFERENCES evidence_bundles(id),
  evaluation_id             TEXT NOT NULL,
  obligation_id             TEXT NOT NULL,
  provider_invocation_id    TEXT NOT NULL REFERENCES provider_invocations(id),
  invocation_snapshot_hash  TEXT NOT NULL,
  verdict                   TEXT NOT NULL CHECK (verdict IN ('pass', 'fail', 'inconclusive')),
  result_json               TEXT NOT NULL CHECK (json_valid(result_json) = 1),
  result_hash               TEXT NOT NULL,
  created_at                TEXT NOT NULL,
  UNIQUE(evidence_bundle_id, evaluation_id),
  UNIQUE(evidence_bundle_id, obligation_id)
);

CREATE INDEX review_verdicts_bundle_idx
  ON review_verdicts(evidence_bundle_id, verdict, evaluation_id);

CREATE TRIGGER artifact_provenance_contract_insert
BEFORE INSERT ON artifact_provenance
WHEN
  json_extract(NEW.collector_attestation_json, '$.schemaVersion') <> 'beaver.collector-attestation/v1' OR
  json_extract(NEW.collector_attestation_json, '$.workspaceId') IS NOT NEW.workspace_id OR
  json_extract(NEW.collector_attestation_json, '$.workspaceGeneration') IS NOT NEW.workspace_generation OR
  json_extract(NEW.collector_attestation_json, '$.workspaceRecordHash') IS NOT NEW.workspace_record_hash OR
  json_extract(NEW.collector_attestation_json, '$.artifactId') IS NOT NEW.artifact_id OR
  json_extract(NEW.collector_attestation_json, '$.sourceKind') IS NOT NEW.producer_kind OR
  json_extract(NEW.collector_attestation_json, '$.contentHash') IS NOT NEW.content_hash OR
  json_extract(NEW.collector_attestation_json, '$.byteLength') IS NOT NEW.byte_length OR
  json_extract(NEW.collector_attestation_json, '$.relativePath') IS NOT NEW.relative_path OR
  json_extract(NEW.collector_attestation_json, '$.observedRealpathHash') IS NOT NEW.observed_realpath_hash OR
  json_extract(NEW.collector_attestation_json, '$.collectorId') IS NOT NEW.collector_id OR
  json_extract(NEW.collector_attestation_json, '$.collectorVersion') IS NOT NEW.collector_version OR
  NOT EXISTS (
    SELECT 1 FROM attempt_workspaces AS workspace
    WHERE workspace.id = NEW.workspace_id
      AND workspace.attempt_id = NEW.attempt_id
      AND workspace.generation = NEW.workspace_generation
      AND workspace.record_hash = NEW.workspace_record_hash
  )
BEGIN
  SELECT RAISE(ABORT, 'invalid artifact provenance contract');
END;

CREATE TRIGGER evidence_bundles_contract_insert
BEFORE INSERT ON evidence_bundles
WHEN
  NEW.schema_version <> 'beaver.evidence-bundle/v1' OR
  NEW.analyzer_version <> 'beaver.evidence-analyzer/1' OR
  json_extract(NEW.canonical_json, '$.schemaVersion') IS NOT NEW.schema_version OR
  json_extract(NEW.canonical_json, '$.analyzerVersion') IS NOT NEW.analyzer_version OR
  json_extract(NEW.canonical_json, '$.bundleHash') IS NOT NEW.bundle_hash OR
  json_extract(NEW.canonical_json, '$.verdict') IS NOT NEW.verdict OR
  json_extract(NEW.canonical_json, '$.identity.workflowVersionId') IS NOT NEW.workflow_version_id OR
  json_extract(NEW.canonical_json, '$.identity.irHash') IS NOT NEW.ir_hash OR
  json_extract(NEW.canonical_json, '$.identity.runId') IS NOT NEW.run_id OR
  json_extract(NEW.canonical_json, '$.identity.executionId') IS NOT NEW.execution_id OR
  json_extract(NEW.canonical_json, '$.identity.nodeRunId') IS NOT NEW.node_run_id OR
  json_extract(NEW.canonical_json, '$.identity.nodeKey') IS NOT NEW.node_key OR
  json_extract(NEW.canonical_json, '$.identity.nodeSpecHash') IS NOT NEW.node_spec_hash OR
  json_extract(NEW.canonical_json, '$.identity.obligationsHash') IS NOT NEW.obligations_hash OR
  json_extract(NEW.canonical_json, '$.identity.policySnapshotHash') IS NOT NEW.policy_snapshot_hash OR
  json_extract(NEW.canonical_json, '$.identity.attemptId') IS NOT NEW.attempt_id OR
  json_extract(NEW.canonical_json, '$.identity.attemptOrdinal') IS NOT NEW.attempt_ordinal OR
  json_extract(NEW.canonical_json, '$.identity.attemptIdempotencyKey') IS NOT NEW.attempt_idempotency_key OR
  json_extract(NEW.canonical_json, '$.identity.attemptLeaseEpoch') IS NOT NEW.attempt_lease_epoch OR
  json_extract(NEW.canonical_json, '$.identity.workspace.manifest.workspaceId') IS NOT NEW.workspace_id OR
  json_extract(NEW.canonical_json, '$.identity.workspace.manifest.generation') IS NOT NEW.workspace_generation OR
  json_extract(NEW.canonical_json, '$.identity.workspace.recordHash') IS NOT NEW.workspace_record_hash OR
  json_extract(NEW.canonical_json, '$.identity.workspace.manifest.rootRealpathHash') IS NOT NEW.workspace_root_realpath_hash OR
  json_extract(NEW.canonical_json, '$.identity.gitSnapshot.manifest.base.commit') IS NOT NEW.base_commit OR
  json_extract(NEW.canonical_json, '$.identity.gitSnapshot.manifest.base.tree') IS NOT NEW.base_tree OR
  json_extract(NEW.canonical_json, '$.identity.gitSnapshot.manifest.head.commit') IS NOT NEW.head_commit OR
  json_extract(NEW.canonical_json, '$.identity.gitSnapshot.manifest.head.tree') IS NOT NEW.head_tree OR
  json_extract(NEW.canonical_json, '$.evidenceSubjectHash') IS NOT NEW.evidence_subject_hash OR
  json_extract(NEW.canonical_json, '$.verificationPolicy.snapshotHash') IS NOT NEW.verification_policy_hash OR
  json_extract(NEW.canonical_json, '$.changeManifest.manifestHash') IS NOT NEW.change_manifest_hash OR
  json_extract(NEW.canonical_json, '$.providerProvenance.manifestHash') IS NOT NEW.provider_provenance_hash OR
  json_extract(NEW.canonical_json, '$.artifactManifest.manifestHash') IS NOT NEW.artifact_manifest_hash OR
  json_extract(NEW.canonical_json, '$.integration.snapshotHash') IS NOT NEW.integration_snapshot_hash OR
  NOT EXISTS (
    SELECT 1
    FROM workflow_versions AS compiled,
         json_each(compiled.ir_json, '$.nodes') AS node
    WHERE compiled.id = NEW.workflow_version_id
      AND json_extract(node.value, '$.nodeKey') = NEW.node_key
      AND json(json_extract(node.value, '$.obligations')) =
          json(json_extract(NEW.canonical_json, '$.obligations'))
  ) OR
  NOT EXISTS (
    SELECT 1
    FROM node_attempts AS attempt
    JOIN node_runs AS node ON node.id = attempt.node_run_id
    JOIN runs AS run ON run.id = node.run_id
    JOIN workflow_versions AS workflow ON workflow.id = run.workflow_version_id
    JOIN attempt_workspaces AS workspace ON workspace.attempt_id = attempt.id
    WHERE attempt.id = NEW.attempt_id
      AND attempt.ordinal = NEW.attempt_ordinal
      AND attempt.idempotency_key = NEW.attempt_idempotency_key
      AND attempt.lease_epoch = NEW.attempt_lease_epoch
      AND node.id = NEW.node_run_id
      AND node.node_key = NEW.node_key
      AND node.node_spec_hash = NEW.node_spec_hash
      AND run.id = NEW.run_id
      AND run.execution_id = NEW.execution_id
      AND run.workflow_version_id = NEW.workflow_version_id
      AND run.ir_hash = NEW.ir_hash
      AND workflow.ir_hash = NEW.ir_hash
      AND workflow.policy_snapshot_hash = NEW.policy_snapshot_hash
      AND workspace.id = NEW.workspace_id
      AND workspace.generation = NEW.workspace_generation
      AND workspace.record_hash = NEW.workspace_record_hash
      AND workspace.base_commit = NEW.base_commit
      AND workspace.base_tree = NEW.base_tree
      AND workspace.head_commit = NEW.head_commit
      AND workspace.tree_hash = NEW.head_tree
  )
BEGIN
  SELECT RAISE(ABORT, 'invalid evidence bundle runtime identity');
END;

CREATE TRIGGER verification_results_contract_insert
BEFORE INSERT ON verification_results
WHEN NOT EXISTS (
  SELECT 1 FROM evidence_bundles AS bundle
  WHERE bundle.id = NEW.evidence_bundle_id
    AND json_extract(NEW.obligation_json, '$.obligationId') = NEW.obligation_id
    AND json_extract(NEW.obligation_json, '$.kind') = NEW.evidence_kind
)
BEGIN
  SELECT RAISE(ABORT, 'invalid verification result contract');
END;

CREATE TRIGGER review_verdicts_contract_insert
BEFORE INSERT ON review_verdicts
WHEN NOT EXISTS (
  SELECT 1
  FROM evidence_bundles AS bundle
  JOIN provider_invocations AS invocation
    ON invocation.id = NEW.provider_invocation_id
   AND invocation.attempt_id = bundle.attempt_id
  JOIN invocation_snapshots AS snapshot
    ON snapshot.invocation_id = invocation.id
   AND snapshot.snapshot_digest = NEW.invocation_snapshot_hash
  WHERE bundle.id = NEW.evidence_bundle_id
)
BEGIN
  SELECT RAISE(ABORT, 'invalid review verdict provenance');
END;

-- Every table in this migration is a fact/snapshot table. Corrections append a
-- superseding fact in a later schema; in-place mutation and deletion are never
-- valid recovery mechanisms.
CREATE TRIGGER model_catalog_snapshots_immutable_update BEFORE UPDATE ON model_catalog_snapshots
BEGIN SELECT RAISE(ABORT, 'model catalog snapshots are immutable'); END;
CREATE TRIGGER model_catalog_snapshots_immutable_delete BEFORE DELETE ON model_catalog_snapshots
BEGIN SELECT RAISE(ABORT, 'model catalog snapshots are immutable'); END;
CREATE TRIGGER route_sets_immutable_update BEFORE UPDATE ON route_sets
BEGIN SELECT RAISE(ABORT, 'route sets are immutable'); END;
CREATE TRIGGER route_sets_immutable_delete BEFORE DELETE ON route_sets
BEGIN SELECT RAISE(ABORT, 'route sets are immutable'); END;
CREATE TRIGGER prompt_snapshots_immutable_update BEFORE UPDATE ON prompt_snapshots
BEGIN SELECT RAISE(ABORT, 'prompt snapshots are immutable'); END;
CREATE TRIGGER prompt_snapshots_immutable_delete BEFORE DELETE ON prompt_snapshots
BEGIN SELECT RAISE(ABORT, 'prompt snapshots are immutable'); END;
CREATE TRIGGER prompt_snapshot_components_immutable_update BEFORE UPDATE ON prompt_snapshot_components
BEGIN SELECT RAISE(ABORT, 'prompt snapshot components are immutable'); END;
CREATE TRIGGER prompt_snapshot_components_immutable_delete BEFORE DELETE ON prompt_snapshot_components
BEGIN SELECT RAISE(ABORT, 'prompt snapshot components are immutable'); END;
CREATE TRIGGER context_manifests_immutable_update BEFORE UPDATE ON context_manifests
BEGIN SELECT RAISE(ABORT, 'context manifests are immutable'); END;
CREATE TRIGGER context_manifests_immutable_delete BEFORE DELETE ON context_manifests
BEGIN SELECT RAISE(ABORT, 'context manifests are immutable'); END;
CREATE TRIGGER artifact_provenance_immutable_update BEFORE UPDATE ON artifact_provenance
BEGIN SELECT RAISE(ABORT, 'artifact provenance is append-only'); END;
CREATE TRIGGER artifact_provenance_immutable_delete BEFORE DELETE ON artifact_provenance
BEGIN SELECT RAISE(ABORT, 'artifact provenance is append-only'); END;
CREATE TRIGGER evidence_bundles_immutable_update BEFORE UPDATE ON evidence_bundles
BEGIN SELECT RAISE(ABORT, 'evidence bundles are append-only'); END;
CREATE TRIGGER evidence_bundles_immutable_delete BEFORE DELETE ON evidence_bundles
BEGIN SELECT RAISE(ABORT, 'evidence bundles are append-only'); END;
CREATE TRIGGER verification_results_immutable_update BEFORE UPDATE ON verification_results
BEGIN SELECT RAISE(ABORT, 'verification results are append-only'); END;
CREATE TRIGGER verification_results_immutable_delete BEFORE DELETE ON verification_results
BEGIN SELECT RAISE(ABORT, 'verification results are append-only'); END;
CREATE TRIGGER review_verdicts_immutable_update BEFORE UPDATE ON review_verdicts
BEGIN SELECT RAISE(ABORT, 'review verdicts are append-only'); END;
CREATE TRIGGER review_verdicts_immutable_delete BEFORE DELETE ON review_verdicts
BEGIN SELECT RAISE(ABORT, 'review verdicts are append-only'); END;
