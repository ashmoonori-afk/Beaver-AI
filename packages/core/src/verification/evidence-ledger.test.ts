import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import {
  commitProviderInvocationStart,
  prepareProviderInvocation,
  type PrepareProviderInvocationInput,
} from '../runtime/invocation.js';
import {
  claimAttemptLease,
  claimRunLease,
  type AttemptLease,
  type RunLease,
} from '../runtime/lease.js';
import { completeProviderInvocationUsage } from '../runtime/usage.js';
import { canonicalJson, sha256Id } from '../workflow/canonical-json.js';
import type { CompiledWorkflowIRV1, WorkflowProofObligation } from '../workflow/schema.js';
import { closeDb, openDb, type Db } from '../workspace/db.js';
import { runMigrations } from '../workspace/migrate.js';

import {
  createEvidenceBundle,
  deriveArtifactManifestHash,
  deriveChangeManifestHash,
  deriveCollectorAttestationHash,
  deriveEvaluatorObligationSubjectHash,
  deriveEvaluatorSnapshotHash,
  deriveEvidenceSubjectHash,
  deriveGitSnapshotHash,
  deriveIntegrationSnapshotHash,
  deriveObligationHash,
  deriveObligationsHash,
  deriveProviderProvenanceHash,
  deriveVerificationPolicySnapshotHash,
  deriveWorkspaceRecordHash,
  type ArtifactManifest,
  type ArtifactManifestEntry,
  type AttemptWorkspaceIdentity,
  type EvidenceBundle,
  type EvaluatorEvidence,
  type EvaluatorSnapshotManifest,
  type IntegrationSnapshot,
  type ProviderProvenance,
  type VerificationPolicySnapshot,
  type WorkspaceIdentity,
} from './evidence-bundle.js';
import { commitAttemptEvidence, recordArtifactProvenance } from './evidence-ledger.js';

const T0 = '2026-07-13T00:00:00.000Z';
const T1 = '2026-07-13T00:00:01.000Z';
const T2 = '2026-07-13T00:00:02.000Z';
const T3 = '2026-07-13T00:00:03.000Z';
const T4 = '2026-07-13T00:00:04.000Z';
const T5 = '2026-07-13T00:00:05.000Z';
const T11 = '2026-07-13T00:00:11.000Z';

const OBLIGATION: WorkflowProofObligation = {
  kind: 'evaluator',
  obligationId: 'verify-quality',
  statement: 'The implementation satisfies the acceptance criteria.',
  evaluatorRole: 'reviewer',
};

const opened: Db[] = [];

afterEach(() => {
  for (const db of opened.splice(0)) closeDb(db);
});

function digest(value: string): `sha256:${string}` {
  return sha256Id(value);
}

function oid(character: string): string {
  return character.repeat(40);
}

function encryptedRef(value: string): string {
  return `enc+local://sha256/${digest(value).slice('sha256:'.length)}`;
}

function freshDb(): Db {
  const db = openDb({ path: ':memory:' });
  opened.push(db);
  runMigrations(db);
  return db;
}

function verificationPolicy(): VerificationPolicySnapshot {
  const manifest = {
    schemaVersion: 'beaver.verification-policy/v1' as const,
    policyId: 'verification-policy',
    policyVersion: '1.0.0',
    commands: [],
    paths: [],
  };
  return { manifest, snapshotHash: deriveVerificationPolicySnapshotHash(manifest) };
}

function compiledIr(obligations: readonly WorkflowProofObligation[]): CompiledWorkflowIRV1 {
  return {
    irVersion: 'beaver.ir/v1',
    definitionName: 'evidence-workflow',
    inputs: {},
    policy: {
      maxParallel: 1,
      dataClass: 'source-code',
      approval: 'medium-risk-and-above',
    },
    nodes: [
      {
        nodeKey: 'build',
        kind: 'evaluator',
        needs: [],
        inputs: {},
        outputs: {},
        requirements: { capabilities: [], credentialRefs: [] },
        retry: {
          maxAttempts: 1,
          retryOn: [],
          backoff: { kind: 'none' },
        },
        timeoutMs: 120_000,
        obligations: [...obligations],
        activation: 'normal',
        role: 'reviewer',
        prompt: 'Review the evidence.',
      },
    ],
    topologicalOrder: ['build'],
  };
}

function workspaceIdentity(): WorkspaceIdentity {
  const manifest = {
    schemaVersion: 'beaver.workspace-identity/v1' as const,
    workspaceId: 'workspace-1',
    generation: 1,
    pathFlavor: 'posix' as const,
    rootRealpathHash: digest('/repo/.beaver/worktrees/attempt-1'),
  };
  return { manifest, recordHash: deriveWorkspaceRecordHash(manifest) };
}

interface FixtureOptions {
  attemptTtlMs?: number;
  includeIntegration?: boolean;
  persistIntegration?: boolean;
  omitArtifactId?: string;
}

interface LedgerFixture {
  db: Db;
  runLease: RunLease;
  lease: AttemptLease;
  bundle: EvidenceBundle;
  bundleInput: Parameters<typeof createEvidenceBundle>[0];
  invocationInput: PrepareProviderInvocationInput;
}

function makeFixture(options: FixtureOptions = {}): LedgerFixture {
  const db = freshDb();
  const policy = verificationPolicy();
  const obligations = [OBLIGATION];
  const ir = compiledIr(obligations);
  const irHash = digest('compiled-ir');
  const node = ir.nodes[0];
  if (!node) throw new Error('fixture node missing');
  const nodeSpecHash = digest(canonicalJson(node));
  const workspace = workspaceIdentity();
  const baseCommit = oid('a');
  const baseTree = oid('b');
  const headCommit = oid('c');
  const headTree = oid('d');

  db.prepare(
    `INSERT INTO projects (id, name, root_path, created_at)
     VALUES ('project-1', 'project', '/repo', ?)`,
  ).run(T0);
  db.prepare(
    `INSERT INTO workflow_definitions (id, project_id, name, created_at)
     VALUES ('workflow-1', 'project-1', 'evidence-workflow', ?)`,
  ).run(T0);
  db.prepare(
    `INSERT INTO workflow_versions
      (id, workflow_definition_id, version, source_kind, source_format,
       source_hash, source_body_utf8, api_version, compiler_version,
       adapter_id, adapter_version, normalized_draft_hash,
       policy_snapshot_hash, ir_version, ir_hash, ir_json, created_at)
     VALUES ('workflow-version-1', 'workflow-1', 1, 'workflow', 'json',
             ?, '{}', 'beaver.ai/v1', 'beaver.workflow-compiler/1',
             'beaver.workflow-source', 'beaver.ai/v1', ?, ?,
             'beaver.ir/v1', ?, ?, ?)`,
  ).run(digest('source'), digest('draft'), policy.snapshotHash, irHash, canonicalJson(ir), T0);
  db.prepare(
    `INSERT INTO runs
      (id, project_id, goal, status, started_at, execution_id,
       workflow_version_id, ir_hash, runtime_schema_version)
     VALUES ('run-1', 'project-1', 'goal', 'RUNNING', ?, 'execution-1',
             'workflow-version-1', ?, 'beaver.runtime/v1')`,
  ).run(T0, irHash);
  db.prepare(
    `INSERT INTO node_runs
      (id, run_id, workflow_version_id, node_key, node_index, kind,
       node_spec_hash, status, created_at)
     VALUES ('node-run-1', 'run-1', 'workflow-version-1', 'build', 0,
             'evaluator', ?, 'RUNNING', ?)`,
  ).run(nodeSpecHash, T0);
  db.prepare(
    `INSERT INTO node_attempts
      (id, node_run_id, ordinal, idempotency_key, status, created_at)
     VALUES ('attempt-1', 'node-run-1', 1, 'attempt-key-1', 'PENDING', ?)`,
  ).run(T0);
  db.prepare(
    `INSERT INTO attempt_workspaces
      (id, attempt_id, generation, repo_root_realpath, worktree_path,
       branch, base_commit, status, created_at, updated_at)
     VALUES ('workspace-1', 'attempt-1', 1, '/repo',
             '/repo/.beaver/worktrees/attempt-1', 'beaver/attempt-1', ?,
             'UNCERTAIN', ?, ?)`,
  ).run(baseCommit, T0, T0);

  const runLease = claimRunLease(db, {
    runId: 'run-1',
    owner: 'scheduler-a',
    now: T0,
    ttlMs: 60_000,
    eligibleStatuses: ['RUNNING'],
  });
  const lease = claimAttemptLease(db, {
    attemptId: 'attempt-1',
    owner: 'worker-a',
    runLease,
    now: T0,
    ttlMs: options.attemptTtlMs ?? 50_000,
  });

  db.prepare(
    `UPDATE attempt_workspaces
     SET worktree_realpath = ?, record_hash = ?, base_tree = ?,
         head_commit = ?, tree_hash = ?, status = 'DIRTY', updated_at = ?
     WHERE id = 'workspace-1'`,
  ).run(
    '/repo/.beaver/worktrees/attempt-1',
    workspace.recordHash,
    baseTree,
    headCommit,
    headTree,
    T1,
  );

  db.prepare(
    `INSERT INTO capability_leases
      (id, run_id, node_run_id, attempt_id, generation, epoch, status,
       capabilities_json, scope_json, policy_snapshot_hash, issuer,
       issued_at, expires_at)
     VALUES ('capability-1', 'run-1', 'node-run-1', 'attempt-1', 1, ?,
             'ACTIVE', '["git.integrate"]', '{}', ?, 'scheduler:scheduler-a',
             ?, ?)`,
  ).run(
    lease.epoch,
    policy.snapshotHash,
    T1,
    options.attemptTtlMs === 10_000 ? '2026-07-13T00:00:09.000Z' : '2026-07-13T00:00:40.000Z',
  );

  const invocationInput = invocationSnapshotInput(lease, policy.snapshotHash);
  const prepared = prepareProviderInvocation(db, invocationInput);
  commitProviderInvocationStart(db, {
    lease,
    invocationId: prepared.invocationId,
    now: T2,
    providerRequestId: 'provider-request-1',
  });
  const transcriptHash = digest('evaluator-transcript');
  completeProviderInvocationUsage(db, {
    lease,
    invocationId: prepared.invocationId,
    now: T3,
    providerRequestId: 'provider-request-1',
    observedProvider: 'anthropic',
    observedModel: 'claude-frontier-20260713',
    terminalStatus: 'SUCCEEDED',
    providerResultStatus: 'success',
    resultDigest: transcriptHash,
    resultArtifactRef: 'evaluator-transcript',
    collectionMethod: 'inline-response',
    usage: {
      authority: 'unavailable',
      source: { sourceId: 'evidence-fixture', sourceVersion: '1' },
      tokens: null,
    },
    rate: null,
    observedAt: T3,
  });

  const snapshot = db
    .prepare(
      `SELECT snapshot_digest, route_digest, prompt_digest,
              context_digest, harness_digest, policy_snapshot_hash
       FROM invocation_snapshots WHERE invocation_id = ?`,
    )
    .get(prepared.invocationId) as {
    snapshot_digest: `sha256:${string}`;
    route_digest: `sha256:${string}`;
    prompt_digest: `sha256:${string}`;
    context_digest: `sha256:${string}`;
    harness_digest: `sha256:${string}`;
    policy_snapshot_hash: `sha256:${string}`;
  };

  const gitManifest = {
    schemaVersion: 'beaver.git-snapshot/v1' as const,
    base: { commit: baseCommit, tree: baseTree },
    head: { commit: headCommit, tree: headTree },
  };
  const identity: AttemptWorkspaceIdentity = {
    workflowVersionId: 'workflow-version-1',
    irHash,
    runId: 'run-1',
    executionId: 'execution-1',
    nodeRunId: 'node-run-1',
    nodeKey: 'build',
    nodeSpecHash,
    obligationsHash: deriveObligationsHash(obligations),
    policySnapshotHash: policy.snapshotHash,
    attemptId: 'attempt-1',
    attemptOrdinal: 1,
    attemptIdempotencyKey: 'attempt-key-1',
    attemptLeaseEpoch: lease.epoch,
    workspace,
    gitSnapshot: {
      manifest: gitManifest,
      snapshotHash: deriveGitSnapshotHash(gitManifest),
    },
  };

  const diff = artifactEntry(identity, {
    artifactId: 'git-diff',
    artifactKind: 'git-diff',
    producerKind: 'git-diff',
    contentHash: digest('git-diff'),
    byteLength: 300,
  });
  const transcript = artifactEntry(identity, {
    artifactId: 'evaluator-transcript',
    artifactKind: 'evaluator-transcript',
    producerKind: 'evaluator',
    contentHash: transcriptHash,
    byteLength: 240,
  });
  const rationale = artifactEntry(identity, {
    artifactId: 'evaluator-rationale',
    artifactKind: 'evaluator-rationale',
    producerKind: 'evaluator',
    contentHash: digest('evaluator-rationale'),
    byteLength: 180,
  });
  const artifacts = artifactManifest([diff, transcript, rationale]);
  const providerEntry = {
    purpose: 'evaluator' as const,
    providerInvocationId: prepared.invocationId,
    invocationSnapshotHash: snapshot.snapshot_digest,
    routeSnapshotHash: snapshot.route_digest,
    promptSnapshotHash: snapshot.prompt_digest,
    contextSnapshotHash: snapshot.context_digest,
    harnessSnapshotHash: snapshot.harness_digest,
    policySnapshotHash: snapshot.policy_snapshot_hash,
    requestedProvider: 'anthropic',
    requestedModel: 'claude-frontier',
    observedProvider: 'anthropic',
    observedModel: 'claude-frontier-20260713',
    transcriptArtifactId: transcript.artifactId,
    transcriptHash: transcript.contentHash,
  };
  const provider = providerProvenance([providerEntry]);
  const changeContent = {
    schemaVersion: 'beaver.change-manifest/v1' as const,
    change: {
      kind: 'diff' as const,
      diffArtifactId: diff.artifactId,
      diffHash: diff.contentHash,
      diffByteLength: diff.byteLength,
    },
    changedPaths: ['src/change.ts'],
    untrackedPaths: [],
    outOfPolicyPaths: [],
  };
  const changeManifest = {
    ...changeContent,
    manifestHash: deriveChangeManifestHash(changeContent),
  };
  const subjectHash = deriveEvidenceSubjectHash({
    identity,
    obligations,
    verificationPolicy: policy,
    changeManifest,
    providerProvenance: provider,
    artifactManifest: artifacts,
    deterministicEvidence: [],
  });
  const evaluatorManifest: EvaluatorSnapshotManifest = {
    schemaVersion: 'beaver.evaluator-snapshot/v1',
    evaluatorId: 'structured-reviewer',
    evaluatorVersion: '1.0.0',
    evaluationId: 'evaluation-quality',
    providerInvocationId: prepared.invocationId,
    invocationSnapshotHash: snapshot.snapshot_digest,
    requestedProvider: providerEntry.requestedProvider,
    observedProvider: providerEntry.observedProvider,
    requestedModel: providerEntry.requestedModel,
    observedModel: providerEntry.observedModel,
    routeSnapshotHash: snapshot.route_digest,
    promptSnapshotHash: snapshot.prompt_digest,
    contextSnapshotHash: snapshot.context_digest,
    harnessSnapshotHash: snapshot.harness_digest,
    policySnapshotHash: policy.snapshotHash,
    targetObligationHash: deriveObligationHash(OBLIGATION),
    evidenceSubjectHash: subjectHash,
  };
  const evaluator: EvaluatorEvidence = {
    kind: 'evaluator',
    obligationId: OBLIGATION.obligationId,
    evaluationId: evaluatorManifest.evaluationId,
    providerInvocationId: prepared.invocationId,
    invocationSnapshotHash: snapshot.snapshot_digest,
    evidenceSubjectHash: subjectHash,
    obligationSubjectHash: deriveEvaluatorObligationSubjectHash({
      evidenceSubjectHash: subjectHash,
      obligation: OBLIGATION,
    }),
    snapshot: {
      manifest: evaluatorManifest,
      snapshotHash: deriveEvaluatorSnapshotHash(evaluatorManifest),
    },
    result: {
      status: 'completed',
      verdict: 'pass',
      rationaleArtifactId: rationale.artifactId,
      rationaleDigest: rationale.contentHash,
    },
  };

  let integration: IntegrationSnapshot | null = null;
  if (options.includeIntegration) {
    const payloadHash = digest('integration-payload');
    integration = integrationSnapshot(payloadHash);
    if (options.persistIntegration !== false) {
      persistIntegrationReceipt(db, lease, policy.snapshotHash, payloadHash);
    }
  }

  const bundleInput: Parameters<typeof createEvidenceBundle>[0] = {
    identity,
    obligations,
    verificationPolicy: policy,
    changeManifest,
    providerProvenance: provider,
    artifactManifest: artifacts,
    integration,
    evidence: [evaluator],
  };
  const bundle = createEvidenceBundle(bundleInput);

  for (const artifact of artifacts.entries) {
    if (artifact.artifactId === options.omitArtifactId) continue;
    recordArtifactProvenance(db, {
      lease,
      now: T4,
      workspace,
      artifact,
      retentionClass: 'audit',
    });
  }

  return { db, runLease, lease, bundle, bundleInput, invocationInput };
}

function invocationSnapshotInput(
  lease: AttemptLease,
  policySnapshotHash: string,
  ordinal = 1,
): PrepareProviderInvocationInput {
  return {
    lease,
    now: T1,
    ordinal,
    requestedProvider: 'anthropic',
    requestedModel: 'claude-frontier',
    requestedProfileId: 'reviewer-frontier',
    policySnapshotHash,
    routeManifest: {
      schemaVersion: 'beaver.route-manifest/v1',
      routeSetId: `route-set-${ordinal}`,
      routerId: 'beaver-router',
      routerVersion: '1.0.0',
      catalogSnapshotDigest: digest('catalog'),
      policySnapshotHash,
      selected: {
        provider: 'anthropic',
        model: 'claude-frontier',
        profileId: 'reviewer-frontier',
      },
    },
    promptManifest: {
      schemaVersion: 'beaver.prompt-manifest/v1',
      composerId: 'senpi-composer',
      composerVersion: '1.0.0',
      presetId: 'reviewer-default',
      presetVersion: '1',
      profileId: 'reviewer-frontier',
      registryDigest: digest('registry'),
      bundleDigest: digest('prompt-bundle'),
      deliveryDigest: digest('delivery'),
      components: [
        {
          position: 0,
          componentId: 'reviewer-role',
          componentDigest: digest('reviewer-role'),
          artifactRef: encryptedRef('reviewer-role'),
        },
      ],
    },
    contextManifest: {
      schemaVersion: 'beaver.context-manifest/v1',
      manifestId: `context-${ordinal}`,
      entries: [],
      totalByteLength: 0,
    },
    harnessManifest: {
      schemaVersion: 'beaver.harness-manifest/v1',
      harnessId: 'claude-code',
      harnessVersion: '2.1.0',
      adapterId: 'beaver-claude-code',
      adapterVersion: '1.0.0',
      toolManifestDigest: digest('tools'),
      sandboxPolicyDigest: digest('sandbox'),
      capabilityLease: { id: 'capability-1', generation: 1 },
    },
    systemPrompt: { digest: digest('system'), artifactRef: encryptedRef('system') },
    userPrompt: { digest: digest('user'), artifactRef: encryptedRef('user') },
  };
}

interface ArtifactEntryOptions {
  artifactId: string;
  artifactKind: string;
  producerKind: ArtifactManifestEntry['producerKind'];
  contentHash: `sha256:${string}`;
  byteLength: number;
  relativePath?: string;
}

function artifactEntry(
  identity: AttemptWorkspaceIdentity,
  options: ArtifactEntryOptions,
): ArtifactManifestEntry {
  const relativePath = options.relativePath ?? null;
  const manifest = {
    schemaVersion: 'beaver.collector-attestation/v1' as const,
    collectorId: 'trusted-collector',
    collectorVersion: '1.0.0',
    sourceKind: options.producerKind,
    workspaceId: identity.workspace.manifest.workspaceId,
    workspaceGeneration: identity.workspace.manifest.generation,
    workspaceRecordHash: identity.workspace.recordHash,
    artifactId: options.artifactId,
    relativePath,
    observedRealpathHash: relativePath === null ? null : digest(`realpath:${relativePath}`),
    contentHash: options.contentHash,
    byteLength: options.byteLength,
  };
  return {
    artifactId: options.artifactId,
    artifactKind: options.artifactKind,
    producerKind: options.producerKind,
    contentHash: options.contentHash,
    byteLength: options.byteLength,
    relativePath,
    collector: { manifest, attestationHash: deriveCollectorAttestationHash(manifest) },
  };
}

function artifactManifest(entries: ArtifactManifestEntry[]): ArtifactManifest {
  const content = { schemaVersion: 'beaver.artifact-manifest/v1' as const, entries };
  return { ...content, manifestHash: deriveArtifactManifestHash(content) };
}

function providerProvenance(entries: ProviderProvenance['entries']): ProviderProvenance {
  const manifest = { schemaVersion: 'beaver.provider-provenance/v1' as const, entries };
  return { ...manifest, manifestHash: deriveProviderProvenanceHash(manifest) };
}

function integrationSnapshot(payloadHash: `sha256:${string}`): IntegrationSnapshot {
  const manifest = {
    schemaVersion: 'beaver.integration-snapshot/v1' as const,
    before: { commit: oid('a'), tree: oid('b') },
    after: { commit: oid('c'), tree: oid('d') },
    effectReceipt: {
      effectReceiptId: 'integration-effect-1',
      effectKey: 'git-integrate:attempt-1',
      effectType: 'git-integrate' as const,
      payloadHash,
      status: 'COMMITTED' as const,
      externalId: 'merge-commit-1',
    },
  };
  return { manifest, snapshotHash: deriveIntegrationSnapshotHash(manifest) };
}

function persistIntegrationReceipt(
  db: Db,
  lease: AttemptLease,
  policySnapshotHash: string,
  payloadHash: string,
): void {
  db.prepare(
    `INSERT INTO guard_decisions
      (id, run_id, node_run_id, attempt_id, phase, decision,
       idempotency_key, payload_digest, policy_snapshot_hash,
       capability_lease_id, capability_lease_generation, reason_code, created_at)
     VALUES ('integration-guard-1', 'run-1', 'node-run-1', 'attempt-1',
             'effect.before-execute', 'allow', 'integration-guard-key', ?, ?,
             'capability-1', 1, 'policy-allow', ?)`,
  ).run(payloadHash, policySnapshotHash, T3);
  db.prepare(
    `INSERT INTO effect_receipts
      (id, run_id, node_run_id, attempt_id, effect_key, kind, status,
       request_digest, policy_snapshot_hash, lease_owner, lease_epoch,
       capability_lease_id, capability_lease_generation, guard_decision_id,
       prepared_at, updated_at)
     VALUES ('integration-effect-1', 'run-1', 'node-run-1', 'attempt-1',
             'git-integrate:attempt-1', 'git-integrate', 'PREPARED', ?, ?, ?, ?,
             'capability-1', 1, 'integration-guard-1', ?, ?)`,
  ).run(payloadHash, policySnapshotHash, lease.owner, lease.epoch, T3, T3);
  db.prepare(
    `UPDATE effect_receipts
     SET status = 'COMMITTED', external_id = 'merge-commit-1',
         result_digest = ?, completed_at = ?, updated_at = ?
     WHERE id = 'integration-effect-1'`,
  ).run(digest('integration-result'), T4, T4);
}

function alternatePassingBundle(fixture: LedgerFixture): EvidenceBundle {
  const input = structuredClone(fixture.bundleInput);
  const evaluator = input.evidence[0] as EvaluatorEvidence;
  evaluator.evaluationId = 'evaluation-quality-alternate';
  evaluator.snapshot.manifest.evaluationId = evaluator.evaluationId;
  evaluator.snapshot.snapshotHash = deriveEvaluatorSnapshotHash(evaluator.snapshot.manifest);
  return createEvidenceBundle(input);
}

function bundleWithVerdict(
  fixture: LedgerFixture,
  verdict: 'fail' | 'inconclusive',
): EvidenceBundle {
  const input = structuredClone(fixture.bundleInput);
  const evaluator = input.evidence[0] as EvaluatorEvidence;
  if (evaluator.result.status !== 'completed') throw new Error('fixture result is not completed');
  evaluator.result.verdict = verdict;
  return createEvidenceBundle(input);
}

describe('009 evidence provenance migration', () => {
  it('is runner-owned, atomic with its marker, forward-only, and immutable', () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-evidence-migrations-'));
    const source = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      '../workspace/migrations',
    );
    fs.cpSync(source, temp, { recursive: true });
    for (const file of fs.readdirSync(temp)) {
      const ordinal = Number.parseInt(file.slice(0, 3), 10);
      if (Number.isFinite(ordinal) && ordinal > 9) fs.rmSync(path.join(temp, file));
    }
    const db = openDb({ path: ':memory:' });
    opened.push(db);

    expect(() =>
      runMigrations(db, temp, {
        afterRunnerSqlBeforeMarker: (name) => {
          if (name === '009_evidence_provenance') throw new Error('fault-after-009-sql');
        },
      }),
    ).toThrow('fault-after-009-sql');
    expect(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='evidence_bundles'")
        .get(),
    ).toBeUndefined();
    expect(
      db.prepare("SELECT name FROM _migrations WHERE name='009_evidence_provenance'").get(),
    ).toBeUndefined();

    expect(runMigrations(db, temp).applied).toEqual(['009_evidence_provenance']);
    for (const table of [
      'model_catalog_snapshots',
      'route_sets',
      'prompt_snapshots',
      'prompt_snapshot_components',
      'context_manifests',
      'artifact_provenance',
      'evidence_bundles',
      'verification_results',
      'review_verdicts',
    ]) {
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table),
      ).toEqual({ name: table });
    }
    expect(runMigrations(db, temp).applied).toEqual([]);
    fs.rmSync(temp, { recursive: true, force: true });
  });
});

describe('EvidenceBundle durable completion ledger', () => {
  it('cross-checks all persisted facts and atomically completes with typed events', () => {
    const fixture = makeFixture({ includeIntegration: true });
    const committed = commitAttemptEvidence(fixture.db, {
      lease: fixture.lease,
      now: T5,
      bundle: fixture.bundle,
    });

    expect(committed).toMatchObject({
      bundleHash: fixture.bundle.bundleHash,
      verdict: 'pass',
      replayed: false,
      completion: { status: 'SUCCEEDED', resultDigest: fixture.bundle.bundleHash },
    });
    expect(
      fixture.db
        .prepare('SELECT status, result_digest FROM node_attempts WHERE id = ?')
        .get('attempt-1'),
    ).toEqual({ status: 'SUCCEEDED', result_digest: fixture.bundle.bundleHash });
    expect(fixture.db.prepare('SELECT COUNT(*) AS count FROM verification_results').get()).toEqual({
      count: 1,
    });
    expect(fixture.db.prepare('SELECT COUNT(*) AS count FROM review_verdicts').get()).toEqual({
      count: 1,
    });
    expect(
      fixture.db
        .prepare(
          `SELECT type FROM events
           WHERE type IN ('evidence.bundle.ready', 'evaluation.captured') ORDER BY id`,
        )
        .all(),
    ).toEqual([{ type: 'evidence.bundle.ready' }, { type: 'evaluation.captured' }]);
    expect(fixture.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    const replay = commitAttemptEvidence(fixture.db, {
      lease: fixture.lease,
      now: T5,
      bundle: fixture.bundle,
    });
    expect(replay.replayed).toBe(true);
    expect(fixture.db.prepare('SELECT COUNT(*) AS count FROM evidence_bundles').get()).toEqual({
      count: 1,
    });
    expect(fixture.db.prepare('SELECT COUNT(*) AS count FROM events').get()).toEqual({ count: 2 });

    expect(() => fixture.db.prepare("UPDATE evidence_bundles SET verdict='fail'").run()).toThrow(
      /append-only/,
    );
    expect(() => fixture.db.prepare('DELETE FROM artifact_provenance').run()).toThrow(
      /append-only/,
    );
  });

  it('rejects canonical tamper, attempt collision, and non-passing verdicts before effects', () => {
    const fixture = makeFixture();
    const tampered = structuredClone(fixture.bundle) as EvidenceBundle;
    tampered.identity.nodeKey = 'tampered';
    expect(() =>
      commitAttemptEvidence(fixture.db, {
        lease: fixture.lease,
        now: T5,
        bundle: tampered,
      }),
    ).toThrow();

    for (const verdict of ['fail', 'inconclusive'] as const) {
      const nonPassing = bundleWithVerdict(fixture, verdict);
      expect(() =>
        commitAttemptEvidence(fixture.db, {
          lease: fixture.lease,
          now: T5,
          bundle: nonPassing,
        }),
      ).toThrowError(expect.objectContaining({ code: 'EVIDENCE_NOT_PASSING' }));
    }
    expect(fixture.db.prepare('SELECT COUNT(*) AS count FROM evidence_bundles').get()).toEqual({
      count: 0,
    });
    expect(fixture.db.prepare('SELECT status FROM node_attempts').get()).toEqual({
      status: 'LEASED',
    });

    commitAttemptEvidence(fixture.db, {
      lease: fixture.lease,
      now: T5,
      bundle: fixture.bundle,
    });
    expect(() =>
      commitAttemptEvidence(fixture.db, {
        lease: fixture.lease,
        now: T5,
        bundle: alternatePassingBundle(fixture),
      }),
    ).toThrowError(expect.objectContaining({ code: 'EVIDENCE_IDENTITY_COLLISION' }));
  });

  it('rejects stale lease and missing artifact, invocation, or integration provenance', () => {
    const staleFixture = makeFixture({ attemptTtlMs: 10_000 });
    claimAttemptLease(staleFixture.db, {
      attemptId: 'attempt-1',
      owner: 'worker-b',
      runLease: staleFixture.runLease,
      now: T11,
      ttlMs: 10_000,
    });
    expect(() =>
      commitAttemptEvidence(staleFixture.db, {
        lease: staleFixture.lease,
        now: T11,
        bundle: staleFixture.bundle,
      }),
    ).toThrowError(expect.objectContaining({ code: 'LEASE_FENCE_REJECTED' }));
    expect(staleFixture.db.prepare('SELECT COUNT(*) AS count FROM evidence_bundles').get()).toEqual(
      {
        count: 0,
      },
    );

    const artifactFixture = makeFixture({ omitArtifactId: 'evaluator-rationale' });
    expect(() =>
      commitAttemptEvidence(artifactFixture.db, {
        lease: artifactFixture.lease,
        now: T5,
        bundle: artifactFixture.bundle,
      }),
    ).toThrowError(expect.objectContaining({ code: 'EVIDENCE_ARTIFACT_PROVENANCE_MISSING' }));
    expect(artifactFixture.db.prepare('SELECT status FROM node_attempts').get()).toEqual({
      status: 'LEASED',
    });

    const workspaceFixture = makeFixture();
    workspaceFixture.db
      .prepare(
        `UPDATE attempt_workspaces
         SET head_commit = ?, tree_hash = ?, updated_at = ?
         WHERE id = 'workspace-1'`,
      )
      .run(oid('e'), oid('f'), T5);
    expect(() =>
      commitAttemptEvidence(workspaceFixture.db, {
        lease: workspaceFixture.lease,
        now: T5,
        bundle: workspaceFixture.bundle,
      }),
    ).toThrowError(expect.objectContaining({ code: 'EVIDENCE_WORKSPACE_PROVENANCE_MISMATCH' }));

    const invocationFixture = makeFixture();
    const extra = prepareProviderInvocation(
      invocationFixture.db,
      invocationSnapshotInput(
        invocationFixture.lease,
        invocationFixture.bundle.identity.policySnapshotHash,
        2,
      ),
    );
    commitProviderInvocationStart(invocationFixture.db, {
      lease: invocationFixture.lease,
      invocationId: extra.invocationId,
      now: T2,
      providerRequestId: 'provider-request-2',
    });
    completeProviderInvocationUsage(invocationFixture.db, {
      lease: invocationFixture.lease,
      invocationId: extra.invocationId,
      now: T3,
      providerRequestId: 'provider-request-2',
      observedProvider: 'anthropic',
      observedModel: 'claude-frontier-20260713',
      terminalStatus: 'SUCCEEDED',
      providerResultStatus: 'success',
      resultDigest: digest('extra-transcript'),
      resultArtifactRef: 'extra-transcript',
      collectionMethod: 'inline-response',
      usage: {
        authority: 'unavailable',
        source: { sourceId: 'evidence-fixture', sourceVersion: '1' },
        tokens: null,
      },
      rate: null,
      observedAt: T3,
    });
    expect(() =>
      commitAttemptEvidence(invocationFixture.db, {
        lease: invocationFixture.lease,
        now: T5,
        bundle: invocationFixture.bundle,
      }),
    ).toThrowError(expect.objectContaining({ code: 'EVIDENCE_INVOCATION_PROVENANCE_MISSING' }));

    const integrationFixture = makeFixture({
      includeIntegration: true,
      persistIntegration: false,
    });
    expect(() =>
      commitAttemptEvidence(integrationFixture.db, {
        lease: integrationFixture.lease,
        now: T5,
        bundle: integrationFixture.bundle,
      }),
    ).toThrowError(expect.objectContaining({ code: 'EVIDENCE_INTEGRATION_PROVENANCE_MISSING' }));
  });

  it('rolls attempt CAS, projections, and events back at both fault boundaries', () => {
    for (const fault of ['after-bundle', 'after-events'] as const) {
      const fixture = makeFixture({ includeIntegration: true });
      const throwFault = (): never => {
        throw new Error(fault);
      };
      expect(() =>
        commitAttemptEvidence(fixture.db, {
          lease: fixture.lease,
          now: T5,
          bundle: fixture.bundle,
          ...(fault === 'after-bundle'
            ? { afterBundleInsertBeforeResults: throwFault }
            : { afterEventsBeforeCommit: throwFault }),
        }),
      ).toThrow(fault);
      expect(
        fixture.db
          .prepare('SELECT status, result_digest FROM node_attempts WHERE id = ?')
          .get('attempt-1'),
      ).toEqual({ status: 'LEASED', result_digest: null });
      for (const table of [
        'evidence_bundles',
        'verification_results',
        'review_verdicts',
        'events',
      ]) {
        expect(fixture.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({
          count: 0,
        });
      }

      expect(
        commitAttemptEvidence(fixture.db, {
          lease: fixture.lease,
          now: T5,
          bundle: fixture.bundle,
        }).completion.status,
      ).toBe('SUCCEEDED');
    }
  });
});
