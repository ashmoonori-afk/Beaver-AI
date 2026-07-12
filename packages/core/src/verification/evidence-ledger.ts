import { appendWorkflowEvent, workflowEventFromRow } from '../events/append.js';
import { verifyInvocationSnapshot } from '../runtime/invocation.js';
import {
  commitAttemptCompletion,
  withAttemptLeaseFence,
  type AttemptLease,
  type CompletedAttempt,
} from '../runtime/lease.js';
import { canonicalJson, deepFreeze, sha256Id } from '../workflow/canonical-json.js';
import { CompiledWorkflowIRV1Schema, type WorkflowProofObligation } from '../workflow/schema.js';
import type { Db } from '../workspace/db.js';
import { EventRowSchema } from '../workspace/dao/events.js';

import {
  ArtifactManifestEntrySchema,
  WorkspaceIdentitySchema,
  deriveCollectorAttestationHash,
  deriveObligationsHash,
  deriveWorkspaceRecordHash,
  verifyEvidenceBundle,
  type ArtifactManifestEntry,
  type EvidenceBundle,
  type EvidenceIssue,
  type EvidenceVerdict,
  type EvaluatorEvidence,
  type WorkspaceIdentity,
} from './evidence-bundle.js';

export const EVIDENCE_LEDGER_ERROR_CODES = [
  'EVIDENCE_NOT_PASSING',
  'EVIDENCE_RUNTIME_IDENTITY_MISMATCH',
  'EVIDENCE_WORKSPACE_PROVENANCE_MISSING',
  'EVIDENCE_WORKSPACE_PROVENANCE_MISMATCH',
  'EVIDENCE_INVOCATION_PROVENANCE_MISSING',
  'EVIDENCE_INVOCATION_PROVENANCE_MISMATCH',
  'EVIDENCE_ARTIFACT_PROVENANCE_MISSING',
  'EVIDENCE_ARTIFACT_PROVENANCE_MISMATCH',
  'EVIDENCE_INTEGRATION_PROVENANCE_MISSING',
  'EVIDENCE_INTEGRATION_PROVENANCE_MISMATCH',
  'EVIDENCE_IDENTITY_COLLISION',
  'EVIDENCE_LEDGER_TAMPERED',
] as const;

export type EvidenceLedgerErrorCode = (typeof EVIDENCE_LEDGER_ERROR_CODES)[number];

export class EvidenceLedgerError extends Error {
  override readonly name = 'EvidenceLedgerError';

  constructor(
    readonly code: EvidenceLedgerErrorCode,
    readonly attemptId: string,
    readonly reason: string,
  ) {
    super(`evidence ledger rejected: ${code} ${attemptId}`);
  }
}

export type ArtifactRetentionClass = 'ephemeral' | 'run' | 'failure' | 'audit';

export interface RecordArtifactProvenanceInput {
  readonly lease: AttemptLease;
  readonly now: string;
  readonly workspace: unknown;
  readonly artifact: unknown;
  readonly retentionClass?: ArtifactRetentionClass;
}

export interface ArtifactProvenanceRecord {
  readonly id: string;
  readonly attemptId: string;
  readonly workspaceId: string;
  readonly workspaceGeneration: number;
  readonly workspaceRecordHash: string;
  readonly artifactId: string;
  readonly artifactKind: string;
  readonly producerKind: ArtifactManifestEntry['producerKind'];
  readonly contentHash: string;
  readonly byteLength: number;
  readonly relativePath: string | null;
  readonly observedRealpathHash: string | null;
  readonly collectorId: string;
  readonly collectorVersion: string;
  readonly collectorAttestationHash: string;
  readonly collectorAttestationJson: string;
  readonly retentionClass: ArtifactRetentionClass;
  readonly createdAt: string;
  readonly replayed: boolean;
}

export interface CommitAttemptEvidenceInput {
  readonly lease: AttemptLease;
  readonly now: string;
  readonly bundle: unknown;
  /** Deterministic durability boundary used by rollback/fault tests. */
  readonly afterBundleInsertBeforeResults?: (bundleId: string) => void;
  /** Deterministic durability boundary after both typed events are appended. */
  readonly afterEventsBeforeCommit?: (bundleId: string) => void;
}

export interface CommittedAttemptEvidence {
  readonly bundleId: string;
  readonly bundleHash: string;
  readonly evaluationId: string;
  readonly verdict: 'pass';
  readonly completion: CompletedAttempt;
  readonly replayed: boolean;
}

interface RuntimeIdentityRow {
  readonly workflow_version_id: string;
  readonly workflow_policy_snapshot_hash: string;
  readonly workflow_ir_hash: string;
  readonly ir_json: string;
  readonly run_id: string;
  readonly execution_id: string;
  readonly run_workflow_version_id: string;
  readonly run_ir_hash: string;
  readonly runtime_schema_version: string;
  readonly node_run_id: string;
  readonly node_key: string;
  readonly node_kind: string;
  readonly node_spec_hash: string;
  readonly attempt_id: string;
  readonly attempt_ordinal: number;
  readonly attempt_idempotency_key: string;
  readonly attempt_lease_epoch: number;
  readonly attempt_status: string;
  readonly attempt_result_digest: string | null;
  readonly attempt_heartbeat_at: string | null;
  readonly attempt_recovery_count: number;
  readonly attempt_ended_at: string | null;
  readonly attempt_failure_code: string | null;
  readonly attempt_failure_detail: string | null;
}

interface AttemptWorkspaceRow {
  readonly id: string;
  readonly attempt_id: string;
  readonly generation: number;
  readonly worktree_realpath: string | null;
  readonly record_hash: string | null;
  readonly base_commit: string;
  readonly base_tree: string | null;
  readonly head_commit: string | null;
  readonly tree_hash: string | null;
  readonly status: string;
}

interface InvocationProvenanceRow {
  readonly id: string;
  readonly run_id: string;
  readonly node_run_id: string;
  readonly attempt_id: string;
  readonly status: string;
  readonly requested_provider: string;
  readonly requested_model: string;
  readonly observed_provider: string | null;
  readonly observed_model: string | null;
  readonly result_status: string | null;
  readonly result_digest: string | null;
  readonly result_artifact_ref: string | null;
  readonly snapshot_digest: string;
  readonly route_digest: string;
  readonly prompt_digest: string;
  readonly context_digest: string;
  readonly harness_digest: string;
  readonly policy_snapshot_hash: string;
}

interface ArtifactProvenanceRow {
  readonly id: string;
  readonly attempt_id: string;
  readonly workspace_id: string;
  readonly workspace_generation: number;
  readonly workspace_record_hash: string;
  readonly artifact_id: string;
  readonly artifact_kind: string;
  readonly producer_kind: ArtifactManifestEntry['producerKind'];
  readonly content_hash: string;
  readonly byte_length: number;
  readonly relative_path: string | null;
  readonly observed_realpath_hash: string | null;
  readonly collector_id: string;
  readonly collector_version: string;
  readonly collector_attestation_hash: string;
  readonly collector_attestation_json: string;
  readonly retention_class: ArtifactRetentionClass;
  readonly created_at: string;
}

interface EvidenceBundleRow {
  readonly id: string;
  readonly attempt_id: string;
  readonly attempt_lease_epoch: number;
  readonly bundle_hash: string;
  readonly verdict: EvidenceVerdict;
  readonly canonical_json: string;
  readonly created_at: string;
}

interface VerificationProjection {
  readonly id: string;
  readonly obligationId: string;
  readonly evidenceKind: WorkflowProofObligation['kind'];
  readonly verdict: EvidenceVerdict;
  readonly obligationJson: string;
  readonly evidenceJson: string;
  readonly issuesJson: string;
  readonly resultHash: string;
}

interface ReviewProjection {
  readonly id: string;
  readonly evaluationId: string;
  readonly obligationId: string;
  readonly providerInvocationId: string;
  readonly invocationSnapshotHash: string;
  readonly verdict: EvidenceVerdict;
  readonly resultJson: string;
  readonly resultHash: string;
}

/**
 * Persist one trusted collector attestation before bundle assembly. Bundle
 * commit only reads this ledger; it never materializes provenance from claims
 * embedded in the candidate bundle.
 */
export function recordArtifactProvenance(
  db: Db,
  input: RecordArtifactProvenanceInput,
): ArtifactProvenanceRecord {
  const workspace = WorkspaceIdentitySchema.parse(input.workspace);
  const artifact = ArtifactManifestEntrySchema.parse(input.artifact);
  const retentionClass = input.retentionClass ?? 'run';
  if (!['ephemeral', 'run', 'failure', 'audit'].includes(retentionClass)) {
    throw ledgerError(
      'EVIDENCE_ARTIFACT_PROVENANCE_MISMATCH',
      input.lease.attemptId,
      `unsupported retention class '${String(retentionClass)}'`,
    );
  }
  assertWorkspaceIdentityIntegrity(input.lease.attemptId, workspace);
  assertArtifactAttestationIntegrity(input.lease.attemptId, workspace, artifact);

  const attestationJson = canonicalJson(artifact.collector.manifest);
  const id = `artifact-provenance:${sha256Id(
    `beaver.artifact-provenance/v1\0${canonicalJson({
      attemptId: input.lease.attemptId,
      artifactId: artifact.artifactId,
      attestationHash: artifact.collector.attestationHash,
    })}`,
  )}`;

  return withAttemptLeaseFence(db, { lease: input.lease, now: input.now }, (transaction) => {
    assertPersistedWorkspace(transaction, input.lease.attemptId, workspace);
    const existing = readArtifactProvenance(
      transaction,
      input.lease.attemptId,
      artifact.artifactId,
    );
    if (existing) {
      assertArtifactRowMatches(
        input.lease.attemptId,
        existing,
        workspace,
        artifact,
        retentionClass,
        attestationJson,
      );
      return freezeArtifactRecord(existing, true);
    }

    transaction
      .prepare(
        `INSERT INTO artifact_provenance
          (id, attempt_id, workspace_id, workspace_generation, workspace_record_hash,
           artifact_id, artifact_kind, producer_kind, content_hash, byte_length,
           relative_path, observed_realpath_hash, collector_id, collector_version,
           collector_attestation_hash, collector_attestation_json, retention_class, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.lease.attemptId,
        workspace.manifest.workspaceId,
        workspace.manifest.generation,
        workspace.recordHash,
        artifact.artifactId,
        artifact.artifactKind,
        artifact.producerKind,
        artifact.contentHash,
        artifact.byteLength,
        artifact.relativePath,
        artifact.collector.manifest.observedRealpathHash,
        artifact.collector.manifest.collectorId,
        artifact.collector.manifest.collectorVersion,
        artifact.collector.attestationHash,
        attestationJson,
        retentionClass,
        input.now,
      );

    const inserted = readArtifactProvenance(
      transaction,
      input.lease.attemptId,
      artifact.artifactId,
    );
    if (!inserted) {
      throw ledgerError(
        'EVIDENCE_LEDGER_TAMPERED',
        input.lease.attemptId,
        `artifact provenance ${artifact.artifactId} disappeared after insert`,
      );
    }
    return freezeArtifactRecord(inserted, false);
  });
}

/**
 * Verify every bundle claim against immutable runtime facts, persist its
 * obligation projections, append typed evidence events, and terminalize the
 * attempt with bundleHash as resultDigest in one SQLite transaction.
 */
export function commitAttemptEvidence(
  db: Db,
  input: CommitAttemptEvidenceInput,
): CommittedAttemptEvidence {
  const bundle = verifyEvidenceBundle(input.bundle);
  if (bundle.verdict !== 'pass') {
    throw ledgerError(
      'EVIDENCE_NOT_PASSING',
      bundle.identity.attemptId,
      `only pass may terminalize SUCCEEDED; observed ${bundle.verdict}`,
    );
  }
  assertLeaseClaimsBundle(input.lease, bundle);

  const replay = convergeCommittedReplay(db, input.lease, bundle);
  if (replay) return replay;

  const bundleId = evidenceBundleId(bundle.bundleHash);
  const evaluationId = aggregateEvaluationId(bundle.bundleHash);
  const projections = verificationProjections(bundle, bundleId);
  const reviews = reviewProjections(bundle, bundleId);

  try {
    const completion = commitAttemptCompletion(
      db,
      {
        lease: input.lease,
        now: input.now,
        outcome: { status: 'SUCCEEDED', resultDigest: bundle.bundleHash },
      },
      (transaction) => {
        assertPersistedRuntime(transaction, input.lease, bundle);
        assertPersistedInvocations(transaction, bundle);
        assertPersistedArtifacts(transaction, bundle);
        assertPersistedIntegration(transaction, bundle);
        assertNoBundleHashCollision(transaction, bundle);
        insertEvidenceBundle(transaction, bundleId, bundle, input.now);

        input.afterBundleInsertBeforeResults?.(bundleId);

        insertVerificationResults(transaction, bundleId, projections, input.now);
        insertReviewVerdicts(transaction, bundleId, reviews, input.now);
        appendEvidenceEvents(transaction, bundleId, evaluationId, bundle, input.now);

        input.afterEventsBeforeCommit?.(bundleId);
      },
    );

    return deepFreeze({
      bundleId,
      bundleHash: bundle.bundleHash,
      evaluationId,
      verdict: 'pass' as const,
      completion,
      replayed: false,
    });
  } catch (error) {
    // If another owner committed the exact idempotency domain while this call
    // waited on SQLite, converge to that durable result. A different bundle is
    // an identity collision and never masks the original failure.
    const concurrentReplay = convergeCommittedReplay(db, input.lease, bundle);
    if (concurrentReplay) return concurrentReplay;
    throw error;
  }
}

function assertLeaseClaimsBundle(lease: AttemptLease, bundle: EvidenceBundle): void {
  if (
    lease.kind !== 'attempt' ||
    lease.runId !== bundle.identity.runId ||
    lease.nodeRunId !== bundle.identity.nodeRunId ||
    lease.attemptId !== bundle.identity.attemptId ||
    lease.ordinal !== bundle.identity.attemptOrdinal ||
    lease.epoch !== bundle.identity.attemptLeaseEpoch
  ) {
    throw ledgerError(
      'EVIDENCE_RUNTIME_IDENTITY_MISMATCH',
      bundle.identity.attemptId,
      'supplied AttemptLease does not match the bundle attempt identity and fencing epoch',
    );
  }
}

function assertPersistedRuntime(db: Db, lease: AttemptLease, bundle: EvidenceBundle): void {
  const row = readRuntimeIdentity(db, bundle.identity.attemptId);
  if (!row) {
    throw ledgerError(
      'EVIDENCE_RUNTIME_IDENTITY_MISMATCH',
      bundle.identity.attemptId,
      'runtime identity row is missing',
    );
  }
  if (
    row.runtime_schema_version !== 'beaver.runtime/v1' ||
    row.workflow_version_id !== bundle.identity.workflowVersionId ||
    row.workflow_ir_hash !== bundle.identity.irHash ||
    row.workflow_policy_snapshot_hash !== bundle.identity.policySnapshotHash ||
    row.run_id !== bundle.identity.runId ||
    row.execution_id !== bundle.identity.executionId ||
    row.run_workflow_version_id !== bundle.identity.workflowVersionId ||
    row.run_ir_hash !== bundle.identity.irHash ||
    row.node_run_id !== bundle.identity.nodeRunId ||
    row.node_key !== bundle.identity.nodeKey ||
    row.node_spec_hash !== bundle.identity.nodeSpecHash ||
    row.attempt_id !== bundle.identity.attemptId ||
    row.attempt_ordinal !== bundle.identity.attemptOrdinal ||
    row.attempt_idempotency_key !== bundle.identity.attemptIdempotencyKey ||
    row.attempt_lease_epoch !== bundle.identity.attemptLeaseEpoch ||
    row.attempt_lease_epoch !== lease.epoch
  ) {
    throw ledgerError(
      'EVIDENCE_RUNTIME_IDENTITY_MISMATCH',
      bundle.identity.attemptId,
      'workflow, run, node, attempt, idempotency, or epoch claim differs from persisted runtime facts',
    );
  }

  let ir: ReturnType<typeof CompiledWorkflowIRV1Schema.parse>;
  try {
    ir = CompiledWorkflowIRV1Schema.parse(JSON.parse(row.ir_json) as unknown);
  } catch {
    throw ledgerError(
      'EVIDENCE_LEDGER_TAMPERED',
      bundle.identity.attemptId,
      'pinned workflow IR is not strict beaver.ir/v1 JSON',
    );
  }
  const node = ir.nodes.find((candidate) => candidate.nodeKey === bundle.identity.nodeKey);
  if (
    !node ||
    node.kind !== row.node_kind ||
    deriveObligationsHash(node.obligations) !== bundle.identity.obligationsHash ||
    canonicalJson(node.obligations) !== canonicalJson(bundle.obligations)
  ) {
    throw ledgerError(
      'EVIDENCE_RUNTIME_IDENTITY_MISMATCH',
      bundle.identity.attemptId,
      'bundle obligations are not the obligations pinned in the compiled IR node',
    );
  }
  assertPersistedWorkspace(db, bundle.identity.attemptId, bundle.identity.workspace, bundle);
}

function assertPersistedWorkspace(
  db: Db,
  attemptId: string,
  workspace: WorkspaceIdentity,
  bundle?: EvidenceBundle,
): AttemptWorkspaceRow {
  assertWorkspaceIdentityIntegrity(attemptId, workspace);
  const row = db
    .prepare(
      `SELECT id, attempt_id, generation, worktree_realpath, record_hash,
              base_commit, base_tree, head_commit, tree_hash, status
       FROM attempt_workspaces WHERE attempt_id = ?`,
    )
    .get(attemptId) as AttemptWorkspaceRow | undefined;
  if (!row || row.worktree_realpath === null || row.record_hash === null) {
    throw ledgerError(
      'EVIDENCE_WORKSPACE_PROVENANCE_MISSING',
      attemptId,
      'attempt workspace has no complete observed identity',
    );
  }
  if (
    row.id !== workspace.manifest.workspaceId ||
    row.attempt_id !== attemptId ||
    row.generation !== workspace.manifest.generation ||
    row.record_hash !== workspace.recordHash ||
    sha256Id(row.worktree_realpath) !== workspace.manifest.rootRealpathHash
  ) {
    throw ledgerError(
      'EVIDENCE_WORKSPACE_PROVENANCE_MISMATCH',
      attemptId,
      'workspace id, generation, realpath hash, or immutable record hash differs',
    );
  }
  if (
    bundle &&
    (row.base_commit !== bundle.identity.gitSnapshot.manifest.base.commit ||
      row.base_tree !== bundle.identity.gitSnapshot.manifest.base.tree ||
      row.head_commit !== bundle.identity.gitSnapshot.manifest.head.commit ||
      row.tree_hash !== bundle.identity.gitSnapshot.manifest.head.tree)
  ) {
    throw ledgerError(
      'EVIDENCE_WORKSPACE_PROVENANCE_MISMATCH',
      attemptId,
      'base/head commit or tree differs from the persisted workspace snapshot',
    );
  }
  return row;
}

function assertPersistedInvocations(db: Db, bundle: EvidenceBundle): void {
  const rows = db
    .prepare(
      `SELECT invocation.id, invocation.run_id, invocation.node_run_id,
              invocation.attempt_id, invocation.status,
              invocation.requested_provider, invocation.requested_model,
              invocation.observed_provider, invocation.observed_model,
              invocation.result_status, invocation.result_digest,
              invocation.result_artifact_ref,
              snapshot.snapshot_digest, snapshot.route_digest,
              snapshot.prompt_digest, snapshot.context_digest,
              snapshot.harness_digest, snapshot.policy_snapshot_hash
       FROM provider_invocations AS invocation
       LEFT JOIN invocation_snapshots AS snapshot ON snapshot.invocation_id = invocation.id
       WHERE invocation.attempt_id = ?
       ORDER BY invocation.ordinal`,
    )
    .all(bundle.identity.attemptId) as unknown as InvocationProvenanceRow[];
  const byId = new Map(rows.map((row) => [row.id, row] as const));
  const claimedIds = new Set(
    bundle.providerProvenance.entries.map((entry) => entry.providerInvocationId),
  );
  if (rows.length !== claimedIds.size || rows.some((row) => !claimedIds.has(row.id))) {
    throw ledgerError(
      'EVIDENCE_INVOCATION_PROVENANCE_MISSING',
      bundle.identity.attemptId,
      'provider provenance must cover every persisted invocation for the attempt exactly once',
    );
  }

  for (const entry of bundle.providerProvenance.entries) {
    const row = byId.get(entry.providerInvocationId);
    if (!row || row.snapshot_digest === null) {
      throw ledgerError(
        'EVIDENCE_INVOCATION_PROVENANCE_MISSING',
        bundle.identity.attemptId,
        `invocation or immutable snapshot is missing: ${entry.providerInvocationId}`,
      );
    }
    try {
      verifyInvocationSnapshot(db, entry.providerInvocationId);
    } catch {
      throw ledgerError(
        'EVIDENCE_INVOCATION_PROVENANCE_MISMATCH',
        bundle.identity.attemptId,
        `invocation snapshot does not recompute: ${entry.providerInvocationId}`,
      );
    }
    if (
      row.run_id !== bundle.identity.runId ||
      row.node_run_id !== bundle.identity.nodeRunId ||
      row.attempt_id !== bundle.identity.attemptId ||
      row.status !== 'SUCCEEDED' ||
      row.result_status === null ||
      row.requested_provider !== entry.requestedProvider ||
      row.requested_model !== entry.requestedModel ||
      row.observed_provider !== entry.observedProvider ||
      row.observed_model !== entry.observedModel ||
      row.result_artifact_ref !== entry.transcriptArtifactId ||
      row.result_digest !== entry.transcriptHash ||
      row.snapshot_digest !== entry.invocationSnapshotHash ||
      row.route_digest !== entry.routeSnapshotHash ||
      row.prompt_digest !== entry.promptSnapshotHash ||
      row.context_digest !== entry.contextSnapshotHash ||
      row.harness_digest !== entry.harnessSnapshotHash ||
      row.policy_snapshot_hash !== entry.policySnapshotHash ||
      row.policy_snapshot_hash !== bundle.identity.policySnapshotHash
    ) {
      throw ledgerError(
        'EVIDENCE_INVOCATION_PROVENANCE_MISMATCH',
        bundle.identity.attemptId,
        `provider completion or snapshot claim differs: ${entry.providerInvocationId}`,
      );
    }
  }
}

function assertPersistedArtifacts(db: Db, bundle: EvidenceBundle): void {
  for (const artifact of bundle.artifactManifest.entries) {
    const row = readArtifactProvenance(db, bundle.identity.attemptId, artifact.artifactId);
    if (!row) {
      throw ledgerError(
        'EVIDENCE_ARTIFACT_PROVENANCE_MISSING',
        bundle.identity.attemptId,
        `trusted collector attestation is missing: ${artifact.artifactId}`,
      );
    }
    assertArtifactRowMatches(
      bundle.identity.attemptId,
      row,
      bundle.identity.workspace,
      artifact,
      row.retention_class,
      canonicalJson(artifact.collector.manifest),
    );
  }
}

function assertPersistedIntegration(db: Db, bundle: EvidenceBundle): void {
  const committed = db
    .prepare(
      `SELECT id, run_id, node_run_id, attempt_id, effect_key, kind, status,
              request_digest, external_id, completed_at
       FROM effect_receipts
       WHERE attempt_id = ? AND kind = 'git-integrate' AND status = 'COMMITTED'
       ORDER BY id`,
    )
    .all(bundle.identity.attemptId) as unknown as Array<{
    id: string;
    run_id: string;
    node_run_id: string;
    attempt_id: string;
    effect_key: string;
    kind: string;
    status: string;
    request_digest: string;
    external_id: string | null;
    completed_at: string | null;
  }>;

  if (bundle.integration === null) {
    if (committed.length > 0) {
      throw ledgerError(
        'EVIDENCE_INTEGRATION_PROVENANCE_MISSING',
        bundle.identity.attemptId,
        'a committed git-integrate receipt is omitted from the bundle',
      );
    }
    return;
  }

  const expected = bundle.integration.manifest.effectReceipt;
  const row = committed.find((candidate) => candidate.id === expected.effectReceiptId);
  if (!row) {
    throw ledgerError(
      'EVIDENCE_INTEGRATION_PROVENANCE_MISSING',
      bundle.identity.attemptId,
      `committed integration receipt is missing: ${expected.effectReceiptId}`,
    );
  }
  if (
    committed.length !== 1 ||
    row.run_id !== bundle.identity.runId ||
    row.node_run_id !== bundle.identity.nodeRunId ||
    row.attempt_id !== bundle.identity.attemptId ||
    row.effect_key !== expected.effectKey ||
    row.kind !== expected.effectType ||
    row.status !== expected.status ||
    row.request_digest !== expected.payloadHash ||
    row.external_id !== expected.externalId ||
    row.completed_at === null
  ) {
    throw ledgerError(
      'EVIDENCE_INTEGRATION_PROVENANCE_MISMATCH',
      bundle.identity.attemptId,
      'integration effect receipt differs from the canonical bundle snapshot',
    );
  }
}

function insertEvidenceBundle(db: Db, bundleId: string, bundle: EvidenceBundle, now: string): void {
  const identity = bundle.identity;
  db.prepare(
    `INSERT INTO evidence_bundles
      (id, bundle_hash, schema_version, analyzer_version,
       workflow_version_id, ir_hash, run_id, execution_id,
       node_run_id, node_key, node_spec_hash, obligations_hash, policy_snapshot_hash,
       attempt_id, attempt_ordinal, attempt_idempotency_key, attempt_lease_epoch,
       workspace_id, workspace_generation, workspace_record_hash,
       workspace_root_realpath_hash, base_commit, base_tree, head_commit, head_tree,
       evidence_subject_hash, verification_policy_hash, change_manifest_hash,
       provider_provenance_hash, artifact_manifest_hash,
       integration_snapshot_hash, verdict, canonical_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    bundleId,
    bundle.bundleHash,
    bundle.schemaVersion,
    bundle.analyzerVersion,
    identity.workflowVersionId,
    identity.irHash,
    identity.runId,
    identity.executionId,
    identity.nodeRunId,
    identity.nodeKey,
    identity.nodeSpecHash,
    identity.obligationsHash,
    identity.policySnapshotHash,
    identity.attemptId,
    identity.attemptOrdinal,
    identity.attemptIdempotencyKey,
    identity.attemptLeaseEpoch,
    identity.workspace.manifest.workspaceId,
    identity.workspace.manifest.generation,
    identity.workspace.recordHash,
    identity.workspace.manifest.rootRealpathHash,
    identity.gitSnapshot.manifest.base.commit,
    identity.gitSnapshot.manifest.base.tree,
    identity.gitSnapshot.manifest.head.commit,
    identity.gitSnapshot.manifest.head.tree,
    bundle.evidenceSubjectHash,
    bundle.verificationPolicy.snapshotHash,
    bundle.changeManifest.manifestHash,
    bundle.providerProvenance.manifestHash,
    bundle.artifactManifest.manifestHash,
    bundle.integration?.snapshotHash ?? null,
    bundle.verdict,
    canonicalJson(bundle),
    now,
  );
}

function insertVerificationResults(
  db: Db,
  bundleId: string,
  projections: readonly VerificationProjection[],
  now: string,
): void {
  const insert = db.prepare(
    `INSERT INTO verification_results
      (id, evidence_bundle_id, obligation_id, evidence_kind, verdict,
       obligation_json, evidence_json, issues_json, result_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const result of projections) {
    insert.run(
      result.id,
      bundleId,
      result.obligationId,
      result.evidenceKind,
      result.verdict,
      result.obligationJson,
      result.evidenceJson,
      result.issuesJson,
      result.resultHash,
      now,
    );
  }
}

function insertReviewVerdicts(
  db: Db,
  bundleId: string,
  projections: readonly ReviewProjection[],
  now: string,
): void {
  const insert = db.prepare(
    `INSERT INTO review_verdicts
      (id, evidence_bundle_id, evaluation_id, obligation_id,
       provider_invocation_id, invocation_snapshot_hash, verdict,
       result_json, result_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const result of projections) {
    insert.run(
      result.id,
      bundleId,
      result.evaluationId,
      result.obligationId,
      result.providerInvocationId,
      result.invocationSnapshotHash,
      result.verdict,
      result.resultJson,
      result.resultHash,
      now,
    );
  }
}

function appendEvidenceEvents(
  db: Db,
  bundleId: string,
  evaluationId: string,
  bundle: EvidenceBundle,
  now: string,
): void {
  const common = {
    specVersion: 'beaver.event/v1' as const,
    occurredAt: now,
    executionId: bundle.identity.executionId,
    runId: bundle.identity.runId,
    workflowVersionId: bundle.identity.workflowVersionId,
    irHash: bundle.identity.irHash,
    node: {
      logicalKey: bundle.identity.nodeKey,
      nodeRunId: bundle.identity.nodeRunId,
      attemptId: bundle.identity.attemptId,
      ordinal: bundle.identity.attemptOrdinal,
    },
    source: 'verification:evidence-ledger',
  };
  const ready = appendWorkflowEvent(
    db,
    {
      ...common,
      type: 'evidence.bundle.ready',
      correlation: { evidenceBundleId: bundleId },
      payload: { evidenceBundleId: bundleId, bundleDigest: bundle.bundleHash },
    },
    { project: () => undefined },
  );
  appendWorkflowEvent(
    db,
    {
      ...common,
      type: 'evaluation.captured',
      correlation: { evidenceBundleId: bundleId, causationEventId: ready.id },
      payload: { evaluationId, verdict: bundle.verdict, evidenceBundleId: bundleId },
    },
    { project: () => undefined },
  );
}

function verificationProjections(
  bundle: EvidenceBundle,
  bundleId: string,
): VerificationProjection[] {
  return bundle.obligations.map((obligation) => {
    const evidence = bundle.evidence.filter(
      (entry) => entry.obligationId === obligation.obligationId,
    );
    const issues = bundle.issues.filter(
      (issue) => issue.obligationId === null || issue.obligationId === obligation.obligationId,
    );
    const verdict = obligationVerdict(issues);
    const content = {
      schemaVersion: 'beaver.verification-result/v1',
      evidenceBundleId: bundleId,
      obligation,
      evidence,
      issues,
      verdict,
    };
    const resultHash = sha256Id(`beaver.verification-result/v1\0${canonicalJson(content)}`);
    return {
      id: `verification:${resultHash}`,
      obligationId: obligation.obligationId,
      evidenceKind: obligation.kind,
      verdict,
      obligationJson: canonicalJson(obligation),
      evidenceJson: canonicalJson(evidence),
      issuesJson: canonicalJson(issues),
      resultHash,
    };
  });
}

function reviewProjections(bundle: EvidenceBundle, bundleId: string): ReviewProjection[] {
  return bundle.evidence
    .filter((entry): entry is EvaluatorEvidence => entry.kind === 'evaluator')
    .map((entry) => {
      const verdict = evaluatorVerdict(entry);
      const content = {
        schemaVersion: 'beaver.review-verdict/v1',
        evidenceBundleId: bundleId,
        evaluationId: entry.evaluationId,
        obligationId: entry.obligationId,
        providerInvocationId: entry.providerInvocationId,
        invocationSnapshotHash: entry.invocationSnapshotHash,
        verdict,
        evidence: entry,
      };
      const resultJson = canonicalJson(content);
      const resultHash = sha256Id(`beaver.review-verdict/v1\0${resultJson}`);
      return {
        id: `review:${resultHash}`,
        evaluationId: entry.evaluationId,
        obligationId: entry.obligationId,
        providerInvocationId: entry.providerInvocationId,
        invocationSnapshotHash: entry.invocationSnapshotHash,
        verdict,
        resultJson,
        resultHash,
      };
    });
}

function obligationVerdict(issues: readonly EvidenceIssue[]): EvidenceVerdict {
  if (issues.some((issue) => issue.disposition === 'fail')) return 'fail';
  if (issues.some((issue) => issue.disposition === 'inconclusive')) return 'inconclusive';
  return 'pass';
}

function evaluatorVerdict(entry: EvaluatorEvidence): EvidenceVerdict {
  return entry.result.status === 'completed' ? entry.result.verdict : 'inconclusive';
}

function convergeCommittedReplay(
  db: Db,
  lease: AttemptLease,
  bundle: EvidenceBundle,
): CommittedAttemptEvidence | undefined {
  const row = db
    .prepare(
      `SELECT id, attempt_id, attempt_lease_epoch, bundle_hash,
              verdict, canonical_json, created_at
       FROM evidence_bundles WHERE attempt_id = ?`,
    )
    .get(bundle.identity.attemptId) as EvidenceBundleRow | undefined;
  if (!row) return undefined;
  if (
    row.bundle_hash !== bundle.bundleHash ||
    row.canonical_json !== canonicalJson(bundle) ||
    row.verdict !== 'pass' ||
    row.attempt_lease_epoch !== lease.epoch
  ) {
    throw ledgerError(
      'EVIDENCE_IDENTITY_COLLISION',
      bundle.identity.attemptId,
      'attempt already has a different evidence bundle or fencing epoch',
    );
  }

  assertPersistedRuntime(db, lease, bundle);
  assertPersistedInvocations(db, bundle);
  assertPersistedArtifacts(db, bundle);
  assertPersistedIntegration(db, bundle);
  assertStoredProjections(db, row.id, bundle);

  const runtime = readRuntimeIdentity(db, bundle.identity.attemptId);
  if (
    !runtime ||
    runtime.attempt_status !== 'SUCCEEDED' ||
    runtime.attempt_result_digest !== bundle.bundleHash
  ) {
    throw ledgerError(
      'EVIDENCE_LEDGER_TAMPERED',
      bundle.identity.attemptId,
      'bundle exists without the matching terminal attempt result',
    );
  }
  const completion = completedAttemptFromRuntime(runtime, row.created_at);
  return deepFreeze({
    bundleId: row.id,
    bundleHash: row.bundle_hash,
    evaluationId: aggregateEvaluationId(row.bundle_hash),
    verdict: 'pass' as const,
    completion,
    replayed: true,
  });
}

function assertStoredProjections(db: Db, bundleId: string, bundle: EvidenceBundle): void {
  const expectedResults = verificationProjections(bundle, bundleId);
  const storedResults = db
    .prepare(
      `SELECT id, obligation_id, evidence_kind, verdict, obligation_json,
              evidence_json, issues_json, result_hash
       FROM verification_results WHERE evidence_bundle_id = ? ORDER BY obligation_id`,
    )
    .all(bundleId);
  const expectedResultRows = expectedResults
    .map((entry) => ({
      id: entry.id,
      obligation_id: entry.obligationId,
      evidence_kind: entry.evidenceKind,
      verdict: entry.verdict,
      obligation_json: entry.obligationJson,
      evidence_json: entry.evidenceJson,
      issues_json: entry.issuesJson,
      result_hash: entry.resultHash,
    }))
    .sort((left, right) => left.obligation_id.localeCompare(right.obligation_id));
  if (canonicalJson(storedResults) !== canonicalJson(expectedResultRows)) {
    throw ledgerError(
      'EVIDENCE_LEDGER_TAMPERED',
      bundle.identity.attemptId,
      'verification result projections do not recompute from the bundle',
    );
  }

  const expectedReviews = reviewProjections(bundle, bundleId);
  const storedReviews = db
    .prepare(
      `SELECT id, evaluation_id, obligation_id, provider_invocation_id,
              invocation_snapshot_hash, verdict, result_json, result_hash
       FROM review_verdicts WHERE evidence_bundle_id = ? ORDER BY evaluation_id`,
    )
    .all(bundleId);
  const expectedReviewRows = expectedReviews
    .map((entry) => ({
      id: entry.id,
      evaluation_id: entry.evaluationId,
      obligation_id: entry.obligationId,
      provider_invocation_id: entry.providerInvocationId,
      invocation_snapshot_hash: entry.invocationSnapshotHash,
      verdict: entry.verdict,
      result_json: entry.resultJson,
      result_hash: entry.resultHash,
    }))
    .sort((left, right) => left.evaluation_id.localeCompare(right.evaluation_id));
  if (canonicalJson(storedReviews) !== canonicalJson(expectedReviewRows)) {
    throw ledgerError(
      'EVIDENCE_LEDGER_TAMPERED',
      bundle.identity.attemptId,
      'review verdict projections do not recompute from the bundle',
    );
  }

  const eventRows = db
    .prepare(
      `SELECT * FROM events
       WHERE run_id = ? AND attempt_id = ?
         AND type IN ('evidence.bundle.ready', 'evaluation.captured')
       ORDER BY id`,
    )
    .all(bundle.identity.runId, bundle.identity.attemptId)
    .map((row) => EventRowSchema.parse(row));
  if (eventRows.length !== 2) {
    throw ledgerError(
      'EVIDENCE_LEDGER_TAMPERED',
      bundle.identity.attemptId,
      'typed evidence event pair is missing or duplicated',
    );
  }
  let events;
  try {
    events = eventRows.map(workflowEventFromRow);
  } catch {
    throw ledgerError(
      'EVIDENCE_LEDGER_TAMPERED',
      bundle.identity.attemptId,
      'typed evidence event envelope no longer validates',
    );
  }
  const ready = events.find((entry) => entry.type === 'evidence.bundle.ready');
  const captured = events.find((entry) => entry.type === 'evaluation.captured');
  const evaluationId = aggregateEvaluationId(bundle.bundleHash);
  const expectedNode = {
    logicalKey: bundle.identity.nodeKey,
    nodeRunId: bundle.identity.nodeRunId,
    attemptId: bundle.identity.attemptId,
    ordinal: bundle.identity.attemptOrdinal,
  };
  if (
    !ready ||
    !captured ||
    ready.source !== 'verification:evidence-ledger' ||
    captured.source !== 'verification:evidence-ledger' ||
    canonicalJson(ready.node ?? null) !== canonicalJson(expectedNode) ||
    canonicalJson(captured.node ?? null) !== canonicalJson(expectedNode) ||
    canonicalJson(ready.correlation) !== canonicalJson({ evidenceBundleId: bundleId }) ||
    canonicalJson(captured.correlation) !==
      canonicalJson({ evidenceBundleId: bundleId, causationEventId: ready.id }) ||
    canonicalJson(ready.payload) !==
      canonicalJson({ evidenceBundleId: bundleId, bundleDigest: bundle.bundleHash }) ||
    canonicalJson(captured.payload) !==
      canonicalJson({ evaluationId, verdict: 'pass', evidenceBundleId: bundleId })
  ) {
    throw ledgerError(
      'EVIDENCE_LEDGER_TAMPERED',
      bundle.identity.attemptId,
      'typed evidence events are not bound to the stored bundle',
    );
  }
}

function assertNoBundleHashCollision(db: Db, bundle: EvidenceBundle): void {
  const row = db
    .prepare('SELECT attempt_id FROM evidence_bundles WHERE bundle_hash = ?')
    .get(bundle.bundleHash) as { attempt_id: string } | undefined;
  if (row && row.attempt_id !== bundle.identity.attemptId) {
    throw ledgerError(
      'EVIDENCE_IDENTITY_COLLISION',
      bundle.identity.attemptId,
      'bundle hash is already bound to another attempt',
    );
  }
}

function assertWorkspaceIdentityIntegrity(attemptId: string, workspace: WorkspaceIdentity): void {
  if (workspace.recordHash !== deriveWorkspaceRecordHash(workspace.manifest)) {
    throw ledgerError(
      'EVIDENCE_WORKSPACE_PROVENANCE_MISMATCH',
      attemptId,
      'workspace record hash does not recompute',
    );
  }
}

function assertArtifactAttestationIntegrity(
  attemptId: string,
  workspace: WorkspaceIdentity,
  artifact: ArtifactManifestEntry,
): void {
  const attestation = artifact.collector.manifest;
  if (
    artifact.collector.attestationHash !== deriveCollectorAttestationHash(attestation) ||
    attestation.workspaceId !== workspace.manifest.workspaceId ||
    attestation.workspaceGeneration !== workspace.manifest.generation ||
    attestation.workspaceRecordHash !== workspace.recordHash ||
    attestation.artifactId !== artifact.artifactId ||
    attestation.sourceKind !== artifact.producerKind ||
    attestation.contentHash !== artifact.contentHash ||
    attestation.byteLength !== artifact.byteLength ||
    attestation.relativePath !== artifact.relativePath
  ) {
    throw ledgerError(
      'EVIDENCE_ARTIFACT_PROVENANCE_MISMATCH',
      attemptId,
      `collector attestation does not bind artifact ${artifact.artifactId}`,
    );
  }
}

function assertArtifactRowMatches(
  attemptId: string,
  row: ArtifactProvenanceRow,
  workspace: WorkspaceIdentity,
  artifact: ArtifactManifestEntry,
  retentionClass: ArtifactRetentionClass,
  attestationJson: string,
): void {
  assertArtifactAttestationIntegrity(attemptId, workspace, artifact);
  const attestation = artifact.collector.manifest;
  if (
    row.attempt_id !== attemptId ||
    row.workspace_id !== workspace.manifest.workspaceId ||
    row.workspace_generation !== workspace.manifest.generation ||
    row.workspace_record_hash !== workspace.recordHash ||
    row.artifact_id !== artifact.artifactId ||
    row.artifact_kind !== artifact.artifactKind ||
    row.producer_kind !== artifact.producerKind ||
    row.content_hash !== artifact.contentHash ||
    row.byte_length !== artifact.byteLength ||
    row.relative_path !== artifact.relativePath ||
    row.observed_realpath_hash !== attestation.observedRealpathHash ||
    row.collector_id !== attestation.collectorId ||
    row.collector_version !== attestation.collectorVersion ||
    row.collector_attestation_hash !== artifact.collector.attestationHash ||
    row.collector_attestation_json !== attestationJson ||
    row.retention_class !== retentionClass
  ) {
    throw ledgerError(
      'EVIDENCE_ARTIFACT_PROVENANCE_MISMATCH',
      attemptId,
      `persisted collector attestation differs: ${artifact.artifactId}`,
    );
  }
}

function readRuntimeIdentity(db: Db, attemptId: string): RuntimeIdentityRow | undefined {
  return db
    .prepare(
      `SELECT workflow.id AS workflow_version_id,
              workflow.policy_snapshot_hash AS workflow_policy_snapshot_hash,
              workflow.ir_hash AS workflow_ir_hash,
              workflow.ir_json,
              run.id AS run_id, run.execution_id,
              run.workflow_version_id AS run_workflow_version_id,
              run.ir_hash AS run_ir_hash, run.runtime_schema_version,
              node.id AS node_run_id, node.node_key, node.kind AS node_kind,
              node.node_spec_hash,
              attempt.id AS attempt_id, attempt.ordinal AS attempt_ordinal,
              attempt.idempotency_key AS attempt_idempotency_key,
              attempt.lease_epoch AS attempt_lease_epoch,
              attempt.status AS attempt_status,
              attempt.result_digest AS attempt_result_digest,
              attempt.heartbeat_at AS attempt_heartbeat_at,
              attempt.recovery_count AS attempt_recovery_count,
              attempt.ended_at AS attempt_ended_at,
              attempt.failure_code AS attempt_failure_code,
              attempt.failure_detail AS attempt_failure_detail
       FROM node_attempts AS attempt
       JOIN node_runs AS node ON node.id = attempt.node_run_id
       JOIN runs AS run ON run.id = node.run_id
       JOIN workflow_versions AS workflow ON workflow.id = run.workflow_version_id
       WHERE attempt.id = ?`,
    )
    .get(attemptId) as RuntimeIdentityRow | undefined;
}

function readArtifactProvenance(
  db: Db,
  attemptId: string,
  artifactId: string,
): ArtifactProvenanceRow | undefined {
  return db
    .prepare(
      `SELECT id, attempt_id, workspace_id, workspace_generation,
              workspace_record_hash, artifact_id, artifact_kind, producer_kind,
              content_hash, byte_length, relative_path, observed_realpath_hash,
              collector_id, collector_version, collector_attestation_hash,
              collector_attestation_json, retention_class, created_at
       FROM artifact_provenance WHERE attempt_id = ? AND artifact_id = ?`,
    )
    .get(attemptId, artifactId) as ArtifactProvenanceRow | undefined;
}

function freezeArtifactRecord(
  row: ArtifactProvenanceRow,
  replayed: boolean,
): ArtifactProvenanceRecord {
  return deepFreeze({
    id: row.id,
    attemptId: row.attempt_id,
    workspaceId: row.workspace_id,
    workspaceGeneration: row.workspace_generation,
    workspaceRecordHash: row.workspace_record_hash,
    artifactId: row.artifact_id,
    artifactKind: row.artifact_kind,
    producerKind: row.producer_kind,
    contentHash: row.content_hash,
    byteLength: row.byte_length,
    relativePath: row.relative_path,
    observedRealpathHash: row.observed_realpath_hash,
    collectorId: row.collector_id,
    collectorVersion: row.collector_version,
    collectorAttestationHash: row.collector_attestation_hash,
    collectorAttestationJson: row.collector_attestation_json,
    retentionClass: row.retention_class,
    createdAt: row.created_at,
    replayed,
  });
}

function completedAttemptFromRuntime(
  row: RuntimeIdentityRow,
  fallbackEndedAt: string,
): CompletedAttempt {
  return deepFreeze({
    attemptId: row.attempt_id,
    nodeRunId: row.node_run_id,
    ordinal: row.attempt_ordinal,
    status: 'SUCCEEDED' as const,
    leaseOwner: null,
    leaseEpoch: row.attempt_lease_epoch,
    leaseExpiresAt: null,
    heartbeatAt: row.attempt_heartbeat_at ?? fallbackEndedAt,
    recoveryCount: row.attempt_recovery_count,
    endedAt: row.attempt_ended_at ?? fallbackEndedAt,
    resultDigest: row.attempt_result_digest,
    failureCode: row.attempt_failure_code,
    failureDetail: row.attempt_failure_detail,
  });
}

function evidenceBundleId(bundleHash: string): string {
  return `evidence:${bundleHash}`;
}

function aggregateEvaluationId(bundleHash: string): string {
  return `evaluation:${sha256Id(`beaver.bundle-evaluation/v1\0${bundleHash}`)}`;
}

function ledgerError(
  code: EvidenceLedgerErrorCode,
  attemptId: string,
  reason: string,
): EvidenceLedgerError {
  return new EvidenceLedgerError(code, attemptId, reason);
}
