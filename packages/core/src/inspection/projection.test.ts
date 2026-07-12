import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { appendWorkflowEvent } from '../events/append.js';
import { post } from '../feedback/checkpoint.js';
import {
  commitProviderInvocationStart,
  prepareProviderInvocation,
  type PrepareProviderInvocationInput,
} from '../runtime/invocation.js';
import { claimAttemptLease, claimRunLease, type AttemptLease } from '../runtime/lease.js';
import { completeProviderInvocationUsage } from '../runtime/usage.js';
import { sha256Id } from '../workflow/canonical-json.js';
import { closeDb, openDb, type Db } from '../workspace/db.js';
import { runMigrations } from '../workspace/migrate.js';

import { canonicalRunInspection, inspectRun } from './projection.js';

const T0 = '2026-07-13T00:00:00.000Z';
const T1 = '2026-07-13T00:00:01.000Z';
const T2 = '2026-07-13T00:00:02.000Z';
const T3 = '2026-07-13T00:00:03.000Z';
const T4 = '2026-07-13T00:00:04.000Z';
const T30 = '2026-07-13T00:00:30.000Z';

const SECRETS = {
  goal: 'SUPER_SECRET_GOAL_DO_NOT_PRINT',
  system: 'SUPER_SECRET_SYSTEM_PROMPT',
  user: 'SUPER_SECRET_USER_PROMPT',
  context: 'SUPER_SECRET_CONTEXT_BODY',
  checkpoint: 'SUPER_SECRET_CHECKPOINT_PROMPT',
  providerRequest: 'SUPER_SECRET_PROVIDER_REQUEST',
  providerSession: 'SUPER_SECRET_PROVIDER_SESSION',
  externalEffect: 'SUPER_SECRET_EXTERNAL_EFFECT_ID',
  reconciliation: 'SUPER_SECRET_RECONCILIATION_DETAIL',
  artifactPath: 'SUPER_SECRET_ARTIFACT_PATH',
} as const;

let db: Db;

function digest(value: string): `sha256:${string}` {
  return sha256Id(value);
}

function encryptedRef(value: string): string {
  return `enc+local://sha256/${digest(value).slice('sha256:'.length)}`;
}

function seedRuntime(target: Db): void {
  const ir = JSON.stringify({
    nodes: [
      {
        nodeKey: 'build',
        obligations: [{ obligationId: 'obligation-1', kind: 'command' }],
      },
    ],
  });
  target
    .prepare(
      `INSERT INTO projects (id, name, root_path, created_at)
       VALUES ('project-1', 'project', '/tmp/project', ?)`,
    )
    .run(T0);
  target
    .prepare(
      `INSERT INTO workflow_definitions (id, project_id, name, created_at)
       VALUES ('workflow-1', 'project-1', 'workflow', ?)`,
    )
    .run(T0);
  target
    .prepare(
      `INSERT INTO workflow_versions
        (id, workflow_definition_id, version, source_kind, source_format,
         source_hash, source_body_utf8, api_version, compiler_version,
         adapter_id, adapter_version, normalized_draft_hash,
         policy_snapshot_hash, ir_version, ir_hash, ir_json, created_at)
       VALUES
        ('workflow-version-1', 'workflow-1', 1, 'workflow', 'json',
         'sha256:source', '{}', 'beaver.ai/v1', 'beaver.workflow-compiler/1',
         'beaver.workflow-source', 'beaver.ai/v1', 'sha256:policy',
         'sha256:policy', 'beaver.ir/v1', 'sha256:ir', ?, ?)`,
    )
    .run(ir, T0);
  target
    .prepare(
      `INSERT INTO runs
        (id, project_id, goal, status, started_at, execution_id,
         workflow_version_id, ir_hash, runtime_schema_version)
       VALUES
        ('run-1', 'project-1', ?, 'RUNNING', ?, 'execution-1',
         'workflow-version-1', 'sha256:ir', 'beaver.runtime/v1')`,
    )
    .run(SECRETS.goal, T0);
  target.exec(`
    INSERT INTO node_runs
      (id, run_id, workflow_version_id, node_key, node_index, kind,
       node_spec_hash, status, created_at)
      VALUES
      ('node-1', 'run-1', 'workflow-version-1', 'build', 0, 'agent',
       'sha256:node', 'RUNNING', '${T0}');
    INSERT INTO node_attempts
      (id, node_run_id, ordinal, idempotency_key, status, created_at)
      VALUES ('attempt-1', 'node-1', 1, 'attempt-key-1', 'PENDING', '${T0}');
    INSERT INTO model_catalog_snapshots
      (id, schema_version, catalog_hash, source, effective_at, canonical_json, created_at)
      VALUES
      ('catalog-1', 'beaver.model-catalog/v1', 'sha256:catalog',
       'private://catalog-source', '${T0}', '{"private":"catalog secret"}', '${T0}');
    INSERT INTO route_sets
      (id, run_id, workflow_version_id, catalog_snapshot_id,
       policy_snapshot_hash, recommendation_id, route_hash, canonical_json, created_at)
      VALUES
      ('route-set-1', 'run-1', 'workflow-version-1', 'catalog-1',
       'sha256:policy', 'recommendation-1', 'sha256:route',
       '{"private":"route secret"}', '${T0}');
  `);

  appendWorkflowEvent(
    target,
    {
      specVersion: 'beaver.event/v1',
      type: 'run.created',
      occurredAt: T0,
      executionId: 'execution-1',
      runId: 'run-1',
      workflowVersionId: 'workflow-version-1',
      irHash: 'sha256:ir',
      correlation: {},
      source: 'test',
      payload: { goalDigest: digest(SECRETS.goal) },
    },
    { project: () => undefined },
  );
  appendWorkflowEvent(
    target,
    {
      specVersion: 'beaver.event/v1',
      type: 'run.state.changed',
      occurredAt: T0,
      executionId: 'execution-1',
      runId: 'run-1',
      workflowVersionId: 'workflow-version-1',
      irHash: 'sha256:ir',
      correlation: {},
      source: 'test',
      payload: { from: 'PENDING', to: 'RUNNING' },
    },
    { project: () => undefined },
  );
}

function invocationInput(lease: AttemptLease): PrepareProviderInvocationInput {
  const policySnapshotHash = digest('policy-v1');
  return {
    lease,
    now: T1,
    ordinal: 1,
    requestedProvider: 'anthropic',
    requestedModel: 'claude-frontier',
    requestedProfileId: 'coder-frontier',
    policySnapshotHash,
    routeManifest: {
      schemaVersion: 'beaver.route-manifest/v1',
      routeSetId: 'route-set-1',
      routerId: 'beaver-router',
      routerVersion: '1.0.0',
      catalogSnapshotDigest: digest('catalog-v1'),
      policySnapshotHash,
      selected: {
        provider: 'anthropic',
        model: 'claude-frontier',
        profileId: 'coder-frontier',
      },
    },
    promptManifest: {
      schemaVersion: 'beaver.prompt-manifest/v1',
      composerId: 'prompt-composer',
      composerVersion: '1.0.0',
      presetId: 'senpi-claude',
      presetVersion: '1.0.0',
      profileId: 'coder-frontier',
      registryDigest: digest('registry'),
      bundleDigest: digest('bundle'),
      deliveryDigest: digest('delivery'),
      components: [],
    },
    contextManifest: {
      schemaVersion: 'beaver.context-manifest/v1',
      manifestId: 'context-1',
      entries: [],
      totalByteLength: 0,
    },
    harnessManifest: {
      schemaVersion: 'beaver.harness-manifest/v1',
      harnessId: 'claude-code',
      harnessVersion: '2.1.0',
      adapterId: 'beaver-anthropic',
      adapterVersion: '1.0.0',
      toolManifestDigest: digest('tools'),
      sandboxPolicyDigest: digest('sandbox'),
      capabilityLease: { id: 'capability-1', generation: 1 },
    },
    systemPrompt: { digest: digest(SECRETS.system), artifactRef: encryptedRef(SECRETS.system) },
    userPrompt: { digest: digest(SECRETS.user), artifactRef: encryptedRef(SECRETS.user) },
  };
}

function seedInvocationAndUsage(target: Db): { attemptLease: AttemptLease; invocationId: string } {
  const runLease = claimRunLease(target, {
    runId: 'run-1',
    owner: 'scheduler-secret-owner',
    now: T0,
    ttlMs: 60_000,
    eligibleStatuses: ['RUNNING'],
  });
  const attemptLease = claimAttemptLease(target, {
    attemptId: 'attempt-1',
    owner: 'worker-1',
    runLease,
    now: T0,
    ttlMs: 30_000,
  });
  const prepared = prepareProviderInvocation(target, invocationInput(attemptLease));
  commitProviderInvocationStart(target, {
    lease: attemptLease,
    invocationId: prepared.invocationId,
    now: T2,
    providerRequestId: SECRETS.providerRequest,
    providerSessionId: SECRETS.providerSession,
  });
  completeProviderInvocationUsage(target, {
    lease: attemptLease,
    invocationId: prepared.invocationId,
    now: T4,
    providerRequestId: SECRETS.providerRequest,
    observedProvider: 'anthropic',
    observedModel: 'claude-frontier-20260713',
    terminalStatus: 'SUCCEEDED',
    providerResultStatus: 'success',
    resultDigest: digest('provider-result'),
    resultArtifactRef: SECRETS.artifactPath,
    collectionMethod: 'inline-response',
    usage: {
      authority: 'authoritative',
      source: { sourceId: 'anthropic-response', sourceVersion: '2026-07-01' },
      tokens: {
        inputTokens: 1_000,
        outputTokens: 200,
        cacheReadInputTokens: 100,
        cacheWriteInputTokens: 50,
      },
    },
    rate: {
      schemaVersion: 'beaver.usd-rate/v1',
      kind: 'token-rate',
      source: 'anthropic-rate-card',
      version: '2026-07-01',
      effectiveAt: T0,
      currency: 'USD',
      inputUsdPerMillion: 10,
      outputUsdPerMillion: 20,
      cacheReadUsdPerMillion: 1,
      cacheWriteUsdPerMillion: 12,
    },
    observedAt: T3,
  });
  return { attemptLease, invocationId: prepared.invocationId };
}

function seedPromptAndContext(target: Db, invocationId: string): void {
  target
    .prepare(
      `INSERT INTO prompt_snapshots
        (id, invocation_id, schema_version, profile_id, preset_id, preset_version,
         manifest_hash, bundle_hash, delivery_hash, system_prompt_hash,
         user_prompt_hash, system_body_ref, user_body_ref, canonical_json, created_at)
       VALUES
        ('prompt-1', ?, 'beaver.prompt-snapshot/v1', 'coder-frontier',
         'senpi-claude', '1.0.0', 'sha256:prompt-manifest', 'sha256:prompt-bundle',
         'sha256:delivery', ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      invocationId,
      digest(SECRETS.system),
      digest(SECRETS.user),
      `enc://${SECRETS.system}`,
      `enc://${SECRETS.user}`,
      JSON.stringify({ system: SECRETS.system, user: SECRETS.user }),
      T1,
    );
  target
    .prepare(
      `INSERT INTO prompt_snapshot_components
        (prompt_snapshot_id, position, component_id, source_kind, trust,
         component_hash, artifact_ref)
       VALUES ('prompt-1', 0, 'system-prefix', 'preset', 'trusted-instruction', ?, ?)`,
    )
    .run(digest(SECRETS.system), SECRETS.artifactPath);
  target
    .prepare(
      `INSERT INTO context_manifests
        (id, invocation_id, schema_version, manifest_hash, total_byte_length,
         canonical_json, created_at)
       VALUES ('context-1', ?, 'beaver.context-manifest/v1', ?, ?, ?, ?)`,
    )
    .run(
      invocationId,
      digest(SECRETS.context),
      Buffer.byteLength(SECRETS.context),
      JSON.stringify({ body: SECRETS.context }),
      T1,
    );
}

function seedEffect(target: Db, attemptLease: AttemptLease, invocationId: string): void {
  target
    .prepare(
      `INSERT INTO capability_leases
        (id, run_id, node_run_id, attempt_id, generation, epoch, status,
         capabilities_json, scope_json, policy_snapshot_hash, issuer, issued_at, expires_at)
       VALUES
        ('capability-1', 'run-1', 'node-1', 'attempt-1', 1, ?, 'ACTIVE',
         '["git.push"]', '{"repository":"beaver"}', 'sha256:effect-policy',
         'test', ?, ?)`,
    )
    .run(attemptLease.epoch, T0, T30);
  target
    .prepare(
      `INSERT INTO guard_decisions
        (id, run_id, node_run_id, attempt_id, invocation_id, phase, decision,
         idempotency_key, payload_digest, policy_snapshot_hash,
         capability_lease_id, capability_lease_generation, reason_code, created_at)
       VALUES
        ('guard-1', 'run-1', 'node-1', 'attempt-1', ?,
         'effect.before-execute', 'allow', 'guard-effect-1', 'sha256:effect-request',
         'sha256:effect-policy', 'capability-1', 1, 'test.allow', ?)`,
    )
    .run(invocationId, T2);
  target
    .prepare(
      `INSERT INTO effect_receipts
        (id, run_id, node_run_id, attempt_id, invocation_id, effect_key, kind, status,
         request_digest, policy_snapshot_hash, lease_owner, lease_epoch,
         capability_lease_id, capability_lease_generation, guard_decision_id,
         prepared_at, updated_at)
       VALUES
        ('effect-1', 'run-1', 'node-1', 'attempt-1', ?, 'effect-key-1',
         'git.push', 'PREPARED', 'sha256:effect-request', 'sha256:effect-policy',
         'worker-1', ?, 'capability-1', 1, 'guard-1', ?, ?)`,
    )
    .run(invocationId, attemptLease.epoch, T2, T2);
  target
    .prepare(
      `UPDATE effect_receipts
       SET status = 'COMMITTED', external_id = ?, result_digest = 'sha256:effect-result',
           reconciliation_json = ?, completed_at = ?, updated_at = ?
       WHERE id = 'effect-1'`,
    )
    .run(SECRETS.externalEffect, JSON.stringify({ detail: SECRETS.reconciliation }), T3, T3);
}

function seedEvidence(target: Db, attemptLease: AttemptLease, invocationId: string): void {
  target
    .prepare(
      `INSERT INTO attempt_workspaces
        (id, attempt_id, generation, repo_root_realpath, worktree_path, branch,
         base_commit, status, created_at, updated_at)
       VALUES
        ('workspace-1', 'attempt-1', 1, '/repo', '/repo/.worktrees/attempt-1',
         'beaver/attempt-1', 'base-commit', 'UNCERTAIN', ?, ?)`,
    )
    .run(T0, T0);
  target
    .prepare(
      `UPDATE attempt_workspaces
       SET worktree_realpath = '/repo/.worktrees/attempt-1',
           record_hash = 'sha256:workspace-record', base_tree = 'base-tree',
           head_commit = 'head-commit', tree_hash = 'head-tree',
           status = 'COMMITTED', updated_at = ?
       WHERE id = 'workspace-1'`,
    )
    .run(T3);

  const attestation = {
    schemaVersion: 'beaver.collector-attestation/v1',
    workspaceId: 'workspace-1',
    workspaceGeneration: 1,
    workspaceRecordHash: 'sha256:workspace-record',
    artifactId: 'artifact-1',
    sourceKind: 'git-diff',
    contentHash: 'sha256:artifact-content',
    byteLength: 42,
    relativePath: null,
    observedRealpathHash: null,
    collectorId: 'collector-1',
    collectorVersion: '1.0.0',
  };
  target
    .prepare(
      `INSERT INTO artifact_provenance
        (id, attempt_id, workspace_id, workspace_generation, workspace_record_hash,
         artifact_id, artifact_kind, producer_kind, content_hash, byte_length,
         relative_path, observed_realpath_hash, collector_id, collector_version,
         collector_attestation_hash, collector_attestation_json, retention_class, created_at)
       VALUES
        ('provenance-1', 'attempt-1', 'workspace-1', 1, 'sha256:workspace-record',
         'artifact-1', 'git-diff', 'git-diff', 'sha256:artifact-content', 42,
         NULL, NULL, 'collector-1', '1.0.0', 'sha256:attestation', ?, 'audit', ?)`,
    )
    .run(JSON.stringify(attestation), T3);

  const canonical = {
    schemaVersion: 'beaver.evidence-bundle/v1',
    analyzerVersion: 'beaver.evidence-analyzer/1',
    bundleHash: 'sha256:evidence-bundle',
    verdict: 'pass',
    identity: {
      workflowVersionId: 'workflow-version-1',
      irHash: 'sha256:ir',
      runId: 'run-1',
      executionId: 'execution-1',
      nodeRunId: 'node-1',
      nodeKey: 'build',
      nodeSpecHash: 'sha256:node',
      obligationsHash: 'sha256:obligations',
      policySnapshotHash: 'sha256:policy',
      attemptId: 'attempt-1',
      attemptOrdinal: 1,
      attemptIdempotencyKey: 'attempt-key-1',
      attemptLeaseEpoch: attemptLease.epoch,
      workspace: {
        manifest: {
          workspaceId: 'workspace-1',
          generation: 1,
          rootRealpathHash: 'sha256:workspace-root',
        },
        recordHash: 'sha256:workspace-record',
      },
      gitSnapshot: {
        manifest: {
          base: { commit: 'base-commit', tree: 'base-tree' },
          head: { commit: 'head-commit', tree: 'head-tree' },
        },
      },
    },
    obligations: [{ obligationId: 'obligation-1', kind: 'command' }],
    evidenceSubjectHash: 'sha256:evidence-subject',
    verificationPolicy: { snapshotHash: 'sha256:verification-policy' },
    changeManifest: { manifestHash: 'sha256:change-manifest' },
    providerProvenance: { manifestHash: 'sha256:provider-provenance' },
    artifactManifest: { manifestHash: 'sha256:artifact-manifest' },
    integration: null,
  };
  target
    .prepare(
      `INSERT INTO evidence_bundles
        (id, bundle_hash, schema_version, analyzer_version, workflow_version_id,
         ir_hash, run_id, execution_id, node_run_id, node_key, node_spec_hash,
         obligations_hash, policy_snapshot_hash, attempt_id, attempt_ordinal,
         attempt_idempotency_key, attempt_lease_epoch, workspace_id,
         workspace_generation, workspace_record_hash, workspace_root_realpath_hash,
         base_commit, base_tree, head_commit, head_tree, evidence_subject_hash,
         verification_policy_hash, change_manifest_hash, provider_provenance_hash,
         artifact_manifest_hash, integration_snapshot_hash, verdict, canonical_json, created_at)
       VALUES
        ('bundle-1', 'sha256:evidence-bundle', 'beaver.evidence-bundle/v1',
         'beaver.evidence-analyzer/1', 'workflow-version-1', 'sha256:ir',
         'run-1', 'execution-1', 'node-1', 'build', 'sha256:node',
         'sha256:obligations', 'sha256:policy', 'attempt-1', 1,
         'attempt-key-1', ?, 'workspace-1', 1, 'sha256:workspace-record',
         'sha256:workspace-root', 'base-commit', 'base-tree', 'head-commit',
         'head-tree', 'sha256:evidence-subject', 'sha256:verification-policy',
         'sha256:change-manifest', 'sha256:provider-provenance',
         'sha256:artifact-manifest', NULL, 'pass', ?, ?)`,
    )
    .run(attemptLease.epoch, JSON.stringify(canonical), T4);
  target.exec(`
    INSERT INTO verification_results
      (id, evidence_bundle_id, obligation_id, evidence_kind, verdict,
       obligation_json, evidence_json, issues_json, result_hash, created_at)
      VALUES
      ('verification-1', 'bundle-1', 'obligation-1', 'command', 'pass',
       '{"obligationId":"obligation-1","kind":"command"}',
       '{"secret":"verification detail"}', '[]', 'sha256:verification-result', '${T4}');
  `);
  const snapshot = target
    .prepare('SELECT snapshot_digest FROM invocation_snapshots WHERE invocation_id = ?')
    .get(invocationId) as { snapshot_digest: string };
  target
    .prepare(
      `INSERT INTO review_verdicts
        (id, evidence_bundle_id, evaluation_id, obligation_id,
         provider_invocation_id, invocation_snapshot_hash, verdict,
         result_json, result_hash, created_at)
       VALUES
        ('review-1', 'bundle-1', 'evaluation-1', 'obligation-1', ?, ?,
         'pass', '{"secret":"review detail"}', 'sha256:review-result', ?)`,
    )
    .run(invocationId, snapshot.snapshot_digest, T4);
}

function seedInspectionGraph(target: Db): void {
  seedRuntime(target);
  const { attemptLease, invocationId } = seedInvocationAndUsage(target);
  seedPromptAndContext(target, invocationId);
  seedEffect(target, attemptLease, invocationId);
  seedEvidence(target, attemptLease, invocationId);
  post(target, {
    runId: 'run-1',
    kind: 'plan-approval',
    prompt: SECRETS.checkpoint,
    generation: 0,
    payloadDigest: digest(SECRETS.checkpoint),
  });
  target
    .prepare(
      `INSERT INTO costs
        (run_id, agent_id, task_id, provider, tokens_in, tokens_out, usd, model, ts)
       VALUES ('run-1', NULL, NULL, 'anthropic', 1000, 200, 0.0132,
               'claude-frontier', ?)`,
    )
    .run(T3);
  target
    .prepare(
      `INSERT INTO cost_ticks
        (run_id, ts, provider, model, tokens_in, tokens_out, usd)
       VALUES ('run-1', ?, 'anthropic', 'claude-frontier', 1000, 200, 0.0132)`,
    )
    .run(T3);
}

beforeEach(() => {
  db = openDb({ path: ':memory:' });
  runMigrations(db);
});

afterEach(() => closeDb(db));

describe('canonical read-only run inspection', () => {
  it('exposes route/prompt/context/invocation/evidence/effect/token/USD causation', () => {
    seedInspectionGraph(db);
    const inspection = inspectRun(db, 'run-1');
    expect(inspection).toMatchObject({
      schemaVersion: 'beaver.run-inspection/v1',
      run: { runId: 'run-1', status: 'RUNNING' },
      routes: [{ routeSetId: 'route-set-1', catalogSnapshotId: 'catalog-1' }],
      prompts: [{ promptSnapshotId: 'prompt-1', invocationId: expect.any(String) }],
      contexts: [{ contextManifestId: 'context-1', manifestHash: digest(SECRETS.context) }],
      evidenceBundles: [{ evidenceBundleId: 'bundle-1', verdict: 'pass' }],
      verificationResults: [{ verificationResultId: 'verification-1', verdict: 'pass' }],
      reviewVerdicts: [{ reviewVerdictId: 'review-1', verdict: 'pass' }],
      effects: [{ effectId: 'effect-1', status: 'COMMITTED' }],
      usageObservations: [
        {
          authority: 'authoritative',
          inputTokens: 1_000,
          outputTokens: 200,
        },
      ],
      invocationCostReceipts: [{ totalUsd: 0.0132 }],
      costSummary: {
        usageObservationCount: 1,
        unavailableUsageCount: 0,
        invocationCostReceiptCount: 1,
        invocationCostUsd: 0.0132,
      },
    });
    expect(inspection.causation).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'route-invocation', fromId: 'route-set-1' }),
        expect.objectContaining({ kind: 'invocation-prompt', toId: 'prompt-1' }),
        expect.objectContaining({ kind: 'invocation-context', toId: 'context-1' }),
        expect.objectContaining({ kind: 'attempt-evidence', toId: 'bundle-1' }),
        expect.objectContaining({ kind: 'attempt-effect', toId: 'effect-1' }),
        expect.objectContaining({ kind: 'invocation-usage' }),
        expect.objectContaining({ kind: 'usage-cost' }),
      ]),
    );
  });

  it('omits raw prompt/context/actor/session/external values and emits hashes instead', () => {
    seedInspectionGraph(db);
    const inspection = inspectRun(db, 'run-1');
    const encoded = canonicalRunInspection(inspection);
    for (const secret of Object.values(SECRETS)) expect(encoded).not.toContain(secret);
    expect(encoded).not.toContain('system_body_ref');
    expect(encoded).not.toContain('canonical_json');
    expect(inspection.run.goalDigest).toBe(digest(SECRETS.goal));
    expect(inspection.invocations[0]?.providerRequestIdHash).toBe(digest(SECRETS.providerRequest));
    expect(inspection.effects[0]?.externalIdHash).toBe(digest(SECRETS.externalEffect));
  });

  it('is byte-stable, deeply frozen, and performs zero writes', () => {
    seedInspectionGraph(db);
    const before = db.prepare('SELECT total_changes() AS count').get() as { count: number };
    const first = inspectRun(db, 'run-1');
    const second = inspectRun(db, 'run-1');
    const after = db.prepare('SELECT total_changes() AS count').get() as { count: number };
    expect(canonicalRunInspection(first)).toBe(canonicalRunInspection(second));
    expect(after).toEqual(before);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.prompts[0]?.components)).toBe(true);
  });

  it('remains read-only and identical across two connections while the run owner is live', () => {
    closeDb(db);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-inspection-'));
    const databasePath = path.join(directory, 'beaver.db');
    const writer = openDb({ path: databasePath });
    const observer = openDb({ path: databasePath });
    try {
      runMigrations(writer);
      seedInspectionGraph(writer);
      const before = observer.prepare('SELECT total_changes() AS count').get() as { count: number };
      const writerView = canonicalRunInspection(inspectRun(writer, 'run-1'));
      const observerView = canonicalRunInspection(inspectRun(observer, 'run-1'));
      const after = observer.prepare('SELECT total_changes() AS count').get() as { count: number };
      expect(observerView).toBe(writerView);
      expect(after).toEqual(before);
    } finally {
      closeDb(writer);
      closeDb(observer);
      fs.rmSync(directory, { recursive: true, force: true });
      db = openDb({ path: ':memory:' });
    }
  });

  it('rejects legacy runs instead of implying v1 causal completeness', () => {
    db.exec(`
      INSERT INTO projects (id, name, root_path, created_at)
        VALUES ('project-1', 'project', '/tmp/project', '${T0}');
      INSERT INTO runs (id, project_id, goal, status, started_at, runtime_schema_version)
        VALUES ('legacy-run', 'project-1', 'legacy', 'RUNNING', '${T0}', 'legacy/v7');
    `);
    expect(() => inspectRun(db, 'legacy-run')).toThrow(/no complete v1 runtime identity/);
  });
});
