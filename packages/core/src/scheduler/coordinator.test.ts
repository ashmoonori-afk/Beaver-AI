import { afterEach, describe, expect, it, vi } from 'vitest';

import { post } from '../feedback/checkpoint.js';
import { claimRunLease, type RunLease } from '../runtime/lease.js';
import { canonicalJson, sha256Id } from '../workflow/canonical-json.js';
import {
  CORE_EXECUTOR_KINDS,
  createExecutorRegistry,
  type CoreNodeExecutor,
  type NodeExecutorContext,
  type NodeExecutorOutcome,
} from '../workflow/executors/registry.js';
import type { CompiledWorkflowIRV1, WorkflowNodeDraft } from '../workflow/schema.js';
import { closeDb, openDb, type Db } from '../workspace/db.js';
import { runMigrations } from '../workspace/migrate.js';

import { prepareSchedulerTick, type CommitPassingEvidence } from './durable-scheduler.js';
import { requestCancellation } from './recovery.js';
import { coordinateDurableRun } from './coordinator.js';

const T0 = '2026-07-13T00:00:00.000Z';
const T1 = '2026-07-13T00:00:01.000Z';
const T5 = '2026-07-13T00:00:05.000Z';
const T10 = '2026-07-13T00:00:10.000Z';
const T60 = '2026-07-13T00:01:00.000Z';
const opened: Db[] = [];

afterEach(() => {
  for (const db of opened.splice(0)) closeDb(db);
});

function digest(value: string): `sha256:${string}` {
  return sha256Id(value);
}

function retryOnce(backoff: WorkflowNodeDraft['retry']['backoff']): WorkflowNodeDraft['retry'] {
  return {
    maxAttempts: 2,
    retryOn: ['provider.failed'],
    backoff,
  };
}

function agentNode(
  nodeKey: string,
  retry: WorkflowNodeDraft['retry'] = {
    maxAttempts: 1,
    retryOn: [],
    backoff: { kind: 'none' },
  },
): Extract<WorkflowNodeDraft, { kind: 'agent' }> {
  return {
    nodeKey,
    kind: 'agent',
    needs: [],
    inputs: {},
    outputs: {},
    requirements: { capabilities: [], credentialRefs: [] },
    retry,
    timeoutMs: 30_000,
    obligations: [],
    activation: 'normal',
    role: 'coder',
    prompt: `Execute ${nodeKey}`,
    isolation: 'git-worktree',
  };
}

function approvalNode(nodeKey: string): Extract<WorkflowNodeDraft, { kind: 'approval' }> {
  return {
    nodeKey,
    kind: 'approval',
    needs: [],
    inputs: {},
    outputs: {},
    requirements: { capabilities: [], credentialRefs: [] },
    retry: { maxAttempts: 1, retryOn: [], backoff: { kind: 'none' } },
    timeoutMs: 30_000,
    obligations: [],
    activation: 'normal',
    checkpointKind: 'plan-approval',
    prompt: 'Approve the plan?',
    allowedResponses: ['approve', 'reject'],
  };
}

function compiledIr(nodes: readonly WorkflowNodeDraft[]): CompiledWorkflowIRV1 {
  return {
    irVersion: 'beaver.ir/v1',
    definitionName: 'coordinator-fixture',
    inputs: {},
    policy: {
      maxParallel: 4,
      dataClass: 'source-code',
      approval: 'medium-risk-and-above',
    },
    nodes: [...nodes],
    topologicalOrder: nodes.map((node) => node.nodeKey),
  };
}

interface Fixture {
  readonly db: Db;
  readonly irHash: `sha256:${string}`;
  readonly lease: RunLease;
}

function fixture(nodes: readonly WorkflowNodeDraft[]): Fixture {
  const db = openDb({ path: ':memory:' });
  opened.push(db);
  runMigrations(db);
  const ir = compiledIr(nodes);
  const normalizedDraftHash = digest('draft');
  const policySnapshotHash = digest('policy');
  const irHash = digest(
    canonicalJson({
      compilerVersion: 'beaver.workflow-compiler/1',
      policySnapshotHash,
      adapter: {
        id: 'beaver.workflow-source',
        version: 'beaver.ai/v1',
        normalizedDraftHash,
      },
      ir,
    }),
  );

  db.prepare(
    `INSERT INTO projects (id, name, root_path, created_at)
     VALUES ('project-1', 'project', '/repo', ?)`,
  ).run(T0);
  db.prepare(
    `INSERT INTO workflow_definitions (id, project_id, name, created_at)
     VALUES ('workflow-1', 'project-1', 'coordinator-fixture', ?)`,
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
  ).run(digest('source'), normalizedDraftHash, policySnapshotHash, irHash, canonicalJson(ir), T0);
  db.prepare(
    `INSERT INTO runs
      (id, project_id, goal, status, started_at, execution_id,
       workflow_version_id, ir_hash, runtime_schema_version)
     VALUES ('run-1', 'project-1', 'goal', 'PENDING', ?, 'execution-1',
             'workflow-version-1', ?, 'beaver.runtime/v1')`,
  ).run(T0, irHash);
  const lease = claimRunLease(db, {
    runId: 'run-1',
    owner: 'coordinator-a',
    now: T0,
    ttlMs: 60_000,
    eligibleStatuses: ['PENDING', 'RUNNING', 'WAITING_APPROVAL', 'PAUSED'],
  });
  return { db, irHash, lease };
}

function registryWith(
  execute: (context: NodeExecutorContext) => NodeExecutorOutcome | Promise<NodeExecutorOutcome>,
) {
  return createExecutorRegistry(
    CORE_EXECUTOR_KINDS.map(
      (kind): CoreNodeExecutor => ({
        kind,
        execute,
      }),
    ),
  );
}

const unexpectedEvidenceCommit: CommitPassingEvidence = () => {
  throw new Error('evidence committer must not be called');
};

function input(
  target: Fixture,
  registry: ReturnType<typeof registryWith>,
  options: {
    readonly maxTicks?: number;
    readonly attemptTtlMs?: number;
    readonly now?: () => string;
  } = {},
) {
  return {
    runLease: target.lease,
    registry,
    commitPassingEvidence: unexpectedEvidenceCommit,
    workerOwner: 'worker',
    attemptTtlMs: options.attemptTtlMs ?? 10_000,
    maxConcurrency: 2,
    now: options.now ?? (() => T0),
    maxTicks: options.maxTicks ?? 8,
  } as const;
}

describe('durable run coordinator', () => {
  it('commits COMPLETED only for exact passing evidence and replays one last terminal event', async () => {
    const target = fixture([agentNode('build')]);
    const prepared = prepareSchedulerTick(target.db, { runLease: target.lease, now: T0 });
    const ready = prepared.ready[0];
    if (!ready) throw new Error('fixture ready node missing');
    const bundleHash = digest('passing-bundle');
    seedPassingEvidence(target.db, {
      nodeRunId: ready.nodeRunId,
      nodeSpecHash: ready.nodeSpecHash,
      attemptId: ready.attemptId,
      bundleHash,
    });
    const execute = vi.fn(() => ({ status: 'FAILED' as const, failureCode: 'must.not.run' }));
    const runInput = input(target, registryWith(execute));

    const receipt = await coordinateDurableRun(target.db, runInput);
    const replay = await coordinateDurableRun(target.db, runInput);

    expect(receipt).toMatchObject({
      state: 'COMPLETED',
      disposition: 'TERMINAL',
      reasonCode: 'coordinator.all-nodes-proven',
      idempotentReplay: false,
    });
    expect(replay).toMatchObject({
      state: 'COMPLETED',
      eventId: receipt.eventId,
      idempotentReplay: true,
    });
    expect(execute).not.toHaveBeenCalled();
    expect(
      target.db
        .prepare(
          `SELECT status, ended_at, lease_owner, lease_expires_at
           FROM runs WHERE id = 'run-1'`,
        )
        .get(),
    ).toEqual({
      status: 'COMPLETED',
      ended_at: T0,
      lease_owner: null,
      lease_expires_at: null,
    });
    expect(
      target.db.prepare("SELECT COUNT(*) AS count FROM events WHERE type = 'run.terminal'").get(),
    ).toEqual({ count: 1 });
    expect(target.db.prepare('SELECT type FROM events ORDER BY id DESC LIMIT 1').get()).toEqual({
      type: 'run.terminal',
    });
  });

  it('terminalizes an exhausted node failure as FAILED', async () => {
    const target = fixture([agentNode('build')]);

    const receipt = await coordinateDurableRun(
      target.db,
      input(
        target,
        registryWith(() => ({ status: 'FAILED', failureCode: 'provider.failed' })),
      ),
    );

    expect(receipt).toMatchObject({
      state: 'FAILED',
      disposition: 'TERMINAL',
      reasonCode: 'coordinator.node-failed',
      ticks: 1,
    });
    expect(target.db.prepare("SELECT status FROM runs WHERE id = 'run-1'").get()).toEqual({
      status: 'FAILED',
    });
    expect(target.db.prepare('SELECT type FROM events ORDER BY id DESC LIMIT 2').all()).toEqual([
      { type: 'run.terminal' },
      { type: 'node.failed' },
    ]);
  });

  it('projects an open approval checkpoint to WAITING_APPROVAL without another tick', async () => {
    const target = fixture([approvalNode('approve')]);
    const execute = vi.fn((context: NodeExecutorContext) => {
      const checkpoint = post(target.db, {
        runId: context.runId,
        kind: 'plan-approval',
        prompt: 'Approve the plan?',
        owner: { kind: 'node', runId: context.runId, nodeRunId: context.nodeRunId },
        generation: 0,
        payloadDigest: digest('plan-approval'),
      });
      return {
        status: 'WAITING' as const,
        reasonCode: 'approval.open',
        checkpointId: checkpoint.id,
      };
    });

    const receipt = await coordinateDurableRun(target.db, input(target, registryWith(execute)));

    expect(receipt).toMatchObject({
      state: 'WAITING_APPROVAL',
      disposition: 'SUSPENDED',
      reasonCode: 'coordinator.approval-open',
      ticks: 1,
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(
      target.db.prepare("SELECT COUNT(*) AS count FROM events WHERE type = 'run.terminal'").get(),
    ).toEqual({ count: 0 });
    expect(target.db.prepare("SELECT status FROM runs WHERE id = 'run-1'").get()).toEqual({
      status: 'WAITING_APPROVAL',
    });
    expect(
      target.db.prepare("SELECT lease_owner, lease_expires_at FROM runs WHERE id = 'run-1'").get(),
    ).toEqual({ lease_owner: null, lease_expires_at: null });
  });

  it('pauses once on a live WAITING attempt instead of busy-looping', async () => {
    const target = fixture([agentNode('build')]);
    const execute = vi.fn(() => ({ status: 'WAITING' as const, reasonCode: 'worker.waiting' }));

    const receipt = await coordinateDurableRun(
      target.db,
      input(target, registryWith(execute), { attemptTtlMs: 10_000 }),
    );

    expect(receipt).toMatchObject({
      state: 'PAUSED',
      disposition: 'SUSPENDED',
      reasonCode: 'coordinator.not-ready-yet',
      ticks: 1,
      wakeAt: T10,
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(
      target.db.prepare("SELECT lease_owner, lease_expires_at FROM runs WHERE id = 'run-1'").get(),
    ).toEqual({ lease_owner: null, lease_expires_at: null });
  });

  it('calculates retry backoff and suspends without consuming another tick', async () => {
    const target = fixture([agentNode('build', retryOnce({ kind: 'fixed', delayMs: 10_000 }))]);
    const execute = vi.fn(() => ({ status: 'FAILED' as const, failureCode: 'provider.failed' }));

    const receipt = await coordinateDurableRun(target.db, input(target, registryWith(execute)));

    expect(receipt).toMatchObject({
      state: 'PAUSED',
      reasonCode: 'coordinator.not-ready-yet',
      ticks: 1,
      wakeAt: T10,
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(target.db.prepare('SELECT status FROM node_attempts').get()).toEqual({
      status: 'FAILED',
    });
  });

  it('projects any uncertain node outcome to UNCERTAIN rather than FAILED', async () => {
    const target = fixture([agentNode('build')]);

    const receipt = await coordinateDurableRun(
      target.db,
      input(
        target,
        registryWith(() => ({
          status: 'UNCERTAIN',
          reasonCode: 'provider.receipt-unknown',
        })),
      ),
    );

    expect(receipt).toMatchObject({
      state: 'UNCERTAIN',
      disposition: 'SUSPENDED',
      reasonCode: 'coordinator.runtime-uncertain',
      ticks: 1,
    });
    expect(target.db.prepare("SELECT status FROM runs WHERE id = 'run-1'").get()).toEqual({
      status: 'UNCERTAIN',
    });
  });

  it('blocks COMPLETED while any provider hook session remains ACTIVE', async () => {
    const target = fixture([agentNode('build')]);
    const prepared = prepareSchedulerTick(target.db, { runLease: target.lease, now: T0 });
    const ready = prepared.ready[0];
    if (!ready) throw new Error('fixture ready node missing');
    seedPassingEvidence(target.db, {
      nodeRunId: ready.nodeRunId,
      nodeSpecHash: ready.nodeSpecHash,
      attemptId: ready.attemptId,
      bundleHash: digest('passing-with-stale-hook'),
    });
    seedStaleActiveHookSession(target.db, ready.nodeRunId, ready.attemptId);

    const receipt = await coordinateDurableRun(
      target.db,
      input(
        target,
        registryWith(() => ({ status: 'FAILED', failureCode: 'must.not.run' })),
      ),
    );

    expect(receipt).toMatchObject({
      state: 'PAUSED',
      disposition: 'SUSPENDED',
      reasonCode: 'coordinator.success-settlement-pending',
    });
    expect(
      target.db.prepare("SELECT COUNT(*) AS count FROM events WHERE type = 'run.terminal'").get(),
    ).toEqual({ count: 0 });
    expect(
      target.db
        .prepare("SELECT status FROM provider_hook_sessions WHERE id = 'hook-session-1'")
        .get(),
    ).toEqual({ status: 'ACTIVE' });
  });

  it('honors a cancellation race and commits ABORTED, never COMPLETED', async () => {
    const target = fixture([agentNode('build')]);
    let current = T0;
    const execute = vi.fn((context: NodeExecutorContext) => {
      current = T1;
      requestCancellation(target.db, {
        runId: context.runId,
        now: current,
        requestId: 'cancel-during-executor',
        actor: {
          principalId: 'operator-1',
          authenticationMethod: 'test-attested',
        },
      });
      return { status: 'CANCELLED' as const, reasonCode: 'operator.cancelled' };
    });

    const receipt = await coordinateDurableRun(
      target.db,
      input(target, registryWith(execute), { now: () => current }),
    );

    expect(receipt).toMatchObject({
      state: 'ABORTED',
      disposition: 'TERMINAL',
      reasonCode: 'coordinator.cancellation-settled',
    });
    expect(
      target.db.prepare("SELECT payload_json FROM events WHERE type = 'run.terminal'").get(),
    ).toEqual(
      expect.objectContaining({ payload_json: expect.stringContaining('"state":"ABORTED"') }),
    );
    expect(JSON.stringify(target.db.prepare('SELECT * FROM events').all())).not.toContain(
      '"state":"COMPLETED"',
    );
  });

  it('cancels materialized pending work and closes an initial cancellation as ABORTED', async () => {
    const target = fixture([agentNode('build')]);
    const prepared = prepareSchedulerTick(target.db, { runLease: target.lease, now: T0 });
    const ready = prepared.ready[0];
    if (!ready) throw new Error('fixture ready node missing');
    requestCancellation(target.db, {
      runId: 'run-1',
      now: T1,
      requestId: 'cancel-before-dispatch',
      actor: { principalId: 'operator-1', authenticationMethod: 'test-attested' },
    });
    const execute = vi.fn(() => ({ status: 'FAILED' as const, failureCode: 'must.not.run' }));

    const receipt = await coordinateDurableRun(
      target.db,
      input(target, registryWith(execute), { now: () => T1 }),
    );

    expect(receipt).toMatchObject({
      state: 'ABORTED',
      disposition: 'TERMINAL',
      reasonCode: 'coordinator.cancellation-settled',
      ticks: 0,
    });
    expect(execute).not.toHaveBeenCalled();
    expect(
      target.db.prepare('SELECT status FROM node_attempts WHERE id = ?').get(ready.attemptId),
    ).toEqual({ status: 'CANCELLED' });
    expect(
      target.db.prepare('SELECT status FROM node_runs WHERE id = ?').get(ready.nodeRunId),
    ).toEqual({ status: 'CANCELLED' });
    expect(target.db.prepare('SELECT type FROM events ORDER BY id DESC LIMIT 3').all()).toEqual([
      { type: 'run.terminal' },
      { type: 'node.cancelled' },
      { type: 'attempt.cancelled' },
    ]);
  });

  it('moves PREPARED provider ambiguity to UNCERTAIN without treating death as dispatch proof', async () => {
    const target = fixture([agentNode('build')]);
    const prepared = prepareSchedulerTick(target.db, { runLease: target.lease, now: T0 });
    const ready = prepared.ready[0];
    if (!ready) throw new Error('fixture ready node missing');
    target.db.prepare("UPDATE node_runs SET status = 'RUNNING' WHERE id = ?").run(ready.nodeRunId);
    target.db
      .prepare(
        `UPDATE node_attempts
         SET status = 'RUNNING', lease_owner = 'killed-worker', lease_epoch = 1,
             lease_expires_at = ?, heartbeat_at = ?
         WHERE id = ?`,
      )
      .run(T1, T0, ready.attemptId);
    target.db
      .prepare(
        `INSERT INTO provider_invocations
          (id, run_id, node_run_id, attempt_id, ordinal, status,
           requested_provider, requested_model, requested_profile_id,
           request_digest, prepared_at)
         VALUES ('provider-before-start-ack', 'run-1', ?, ?, 1, 'PREPARED',
                 'provider', 'model', 'profile', ?, ?)`,
      )
      .run(ready.nodeRunId, ready.attemptId, digest('provider-request'), T0);
    requestCancellation(target.db, {
      runId: 'run-1',
      now: T1,
      requestId: 'cancel-after-process-kill',
      actor: { principalId: 'operator-1', authenticationMethod: 'test-attested' },
    });
    const execute = vi.fn(() => ({ status: 'FAILED' as const, failureCode: 'must.not.run' }));

    const receipt = await coordinateDurableRun(
      target.db,
      input(target, registryWith(execute), { now: () => T10 }),
    );

    expect(receipt).toMatchObject({
      state: 'UNCERTAIN',
      disposition: 'SUSPENDED',
      reasonCode: 'coordinator.cancellation-uncertain',
      ticks: 0,
    });
    expect(execute).not.toHaveBeenCalled();
    expect(
      target.db
        .prepare('SELECT status FROM provider_invocations WHERE id = ?')
        .get('provider-before-start-ack'),
    ).toEqual({ status: 'PREPARED' });
    expect(
      target.db.prepare('SELECT status FROM node_attempts WHERE id = ?').get(ready.attemptId),
    ).toEqual({ status: 'UNCERTAIN' });
    expect(
      target.db.prepare("SELECT COUNT(*) AS count FROM events WHERE type = 'run.terminal'").get(),
    ).toEqual({ count: 0 });
  });

  it('reports a non-idempotent suspension when it settles expired work beside a live attempt', async () => {
    const target = fixture([agentNode('live'), agentNode('expired')]);
    const prepared = prepareSchedulerTick(target.db, { runLease: target.lease, now: T0 });
    const live = prepared.ready.find(({ nodeKey }) => nodeKey === 'live');
    const expired = prepared.ready.find(({ nodeKey }) => nodeKey === 'expired');
    if (!live || !expired) throw new Error('mixed cancellation fixture nodes missing');
    target.db
      .prepare("UPDATE node_runs SET status = 'RUNNING' WHERE id IN (?, ?)")
      .run(live.nodeRunId, expired.nodeRunId);
    target.db
      .prepare(
        `UPDATE node_attempts
         SET status = 'RUNNING', lease_owner = ?, lease_epoch = 1,
             lease_expires_at = ?, heartbeat_at = ?
         WHERE id = ?`,
      )
      .run('live-worker', T10, T0, live.attemptId);
    target.db
      .prepare(
        `UPDATE node_attempts
         SET status = 'RUNNING', lease_owner = ?, lease_epoch = 1,
             lease_expires_at = ?, heartbeat_at = ?
         WHERE id = ?`,
      )
      .run('expired-worker', T1, T0, expired.attemptId);
    requestCancellation(target.db, {
      runId: 'run-1',
      now: T1,
      requestId: 'cancel-mixed-leases',
      actor: { principalId: 'operator-1', authenticationMethod: 'test-attested' },
    });
    const execute = vi.fn(() => ({ status: 'FAILED' as const, failureCode: 'must.not.run' }));

    const receipt = await coordinateDurableRun(
      target.db,
      input(target, registryWith(execute), { now: () => T5 }),
    );

    expect(receipt).toMatchObject({
      state: 'CANCEL_REQUESTED',
      disposition: 'SUSPENDED',
      reasonCode: 'coordinator.cancellation-settlement-pending',
      idempotentReplay: false,
      eventId: expect.any(Number),
      wakeAt: T10,
      ticks: 0,
    });
    expect(execute).not.toHaveBeenCalled();
    expect(
      target.db
        .prepare('SELECT id, status FROM node_attempts WHERE id IN (?, ?) ORDER BY id')
        .all(live.attemptId, expired.attemptId),
    ).toEqual(
      [
        { id: live.attemptId, status: 'RUNNING' },
        { id: expired.attemptId, status: 'CANCELLED' },
      ].sort((left, right) => left.id.localeCompare(right.id)),
    );
    expect(
      target.db
        .prepare(
          `SELECT type FROM events
           WHERE type IN ('attempt.cancelled', 'node.cancelled') ORDER BY id`,
        )
        .all(),
    ).toEqual([{ type: 'attempt.cancelled' }, { type: 'node.cancelled' }]);
  });

  it('lets a stale run fence write no coordinator events or projections', async () => {
    const target = fixture([agentNode('build')]);
    target.db
      .prepare(
        `UPDATE runs
         SET lease_owner = 'coordinator-b', lease_epoch = lease_epoch + 1,
             lease_expires_at = ?
         WHERE id = 'run-1'`,
      )
      .run(T60);

    await expect(
      coordinateDurableRun(
        target.db,
        input(
          target,
          registryWith(() => ({ status: 'FAILED', failureCode: 'must.not.run' })),
        ),
      ),
    ).rejects.toMatchObject({ code: 'LEASE_FENCE_REJECTED' });
    expect(target.db.prepare("SELECT status FROM runs WHERE id = 'run-1'").get()).toEqual({
      status: 'PENDING',
    });
    expect(target.db.prepare('SELECT COUNT(*) AS count FROM events').get()).toEqual({ count: 0 });
  });

  it('fails closed when an empty graph has no possible ready node', async () => {
    const target = fixture([]);
    const execute = vi.fn(() => ({ status: 'FAILED' as const, failureCode: 'must.not.run' }));

    const receipt = await coordinateDurableRun(target.db, input(target, registryWith(execute)));

    expect(receipt).toMatchObject({
      state: 'FAILED',
      disposition: 'TERMINAL',
      reasonCode: 'coordinator.no-ready-deadlock',
      ticks: 1,
      readyNodesObserved: 0,
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it('enforces maxTicks and pauses a due retry at the invocation boundary', async () => {
    const target = fixture([agentNode('build', retryOnce({ kind: 'none' }))]);
    const execute = vi.fn(() => ({ status: 'FAILED' as const, failureCode: 'provider.failed' }));

    const receipt = await coordinateDurableRun(
      target.db,
      input(target, registryWith(execute), { maxTicks: 1 }),
    );

    expect(receipt).toMatchObject({
      state: 'PAUSED',
      reasonCode: 'coordinator.tick-limit-reached',
      ticks: 1,
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

function seedPassingEvidence(
  db: Db,
  input: {
    readonly nodeRunId: string;
    readonly nodeSpecHash: string;
    readonly attemptId: string;
    readonly bundleHash: string;
  },
): void {
  db.prepare(
    `UPDATE node_attempts
     SET status = 'SUCCEEDED', lease_epoch = 1, ended_at = ?, heartbeat_at = ?,
         result_digest = ?
     WHERE id = ?`,
  ).run(T1, T1, input.bundleHash, input.attemptId);
  db.prepare("UPDATE node_runs SET status = 'RUNNING' WHERE id = ?").run(input.nodeRunId);
  db.prepare(
    `INSERT INTO attempt_workspaces
      (id, attempt_id, generation, repo_root_realpath, worktree_path,
       branch, base_commit, status, created_at, updated_at)
     VALUES ('workspace-removed', ?, 1, '/repo', '/repo/.beaver/worktrees/removed',
             'beaver/removed', ?, 'UNCERTAIN', ?, ?)`,
  ).run(input.attemptId, 'a'.repeat(40), T0, T0);
  db.prepare(
    `UPDATE attempt_workspaces
     SET status = 'REMOVED', removed_at = ?, updated_at = ?
     WHERE id = 'workspace-removed'`,
  ).run(T1, T1);

  db.exec('DROP TRIGGER evidence_bundles_contract_insert');
  db.prepare(
    `INSERT INTO evidence_bundles
      (id, bundle_hash, schema_version, analyzer_version,
       workflow_version_id, ir_hash, run_id, execution_id,
       node_run_id, node_key, node_spec_hash, obligations_hash,
       policy_snapshot_hash, attempt_id, attempt_ordinal,
       attempt_idempotency_key, attempt_lease_epoch,
       workspace_id, workspace_generation, workspace_record_hash,
       workspace_root_realpath_hash, base_commit, base_tree, head_commit, head_tree,
       evidence_subject_hash, verification_policy_hash, change_manifest_hash,
       provider_provenance_hash, artifact_manifest_hash, integration_snapshot_hash,
       verdict, canonical_json, created_at)
     SELECT 'evidence-1', ?, 'beaver.evidence-bundle/v1', 'beaver.evidence-analyzer/1',
            run.workflow_version_id, run.ir_hash, run.id, run.execution_id,
            node.id, node.node_key, node.node_spec_hash, ?, ?,
            attempt.id, attempt.ordinal, attempt.idempotency_key, attempt.lease_epoch,
            'workspace-removed', 1, ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, NULL,
            'pass', ?, ?
     FROM runs AS run
     JOIN node_runs AS node ON node.run_id = run.id
     JOIN node_attempts AS attempt ON attempt.node_run_id = node.id
     WHERE run.id = 'run-1' AND node.id = ? AND attempt.id = ?`,
  ).run(
    input.bundleHash,
    digest('obligations'),
    digest('policy'),
    digest('workspace'),
    digest('realpath'),
    'a'.repeat(40),
    'b'.repeat(40),
    'c'.repeat(40),
    'd'.repeat(40),
    digest('subject'),
    digest('verification-policy'),
    digest('change'),
    digest('provider'),
    digest('artifact'),
    canonicalJson({ bundleHash: input.bundleHash, verdict: 'pass' }),
    T1,
    input.nodeRunId,
    input.attemptId,
  );
  expect(
    db.prepare('SELECT node_spec_hash FROM evidence_bundles WHERE id = ?').get('evidence-1'),
  ).toEqual({ node_spec_hash: input.nodeSpecHash });
}

function seedStaleActiveHookSession(db: Db, nodeRunId: string, attemptId: string): void {
  db.exec('DROP TRIGGER provider_invocations_contract_insert');
  db.prepare(
    `INSERT INTO provider_invocations
      (id, run_id, node_run_id, attempt_id, ordinal, status,
       requested_provider, requested_model, requested_profile_id,
       request_digest, result_status, prepared_at, completed_at)
     VALUES ('invocation-closed', 'run-1', ?, ?, 1, 'FAILED',
             'provider', 'model', 'profile', ?, 'failed', ?, ?)`,
  ).run(nodeRunId, attemptId, digest('hook-request'), T0, T1);
  db.exec('DROP TRIGGER hook_manifests_contract_insert');
  db.prepare(
    `INSERT INTO hook_manifests
      (id, schema_version, manifest_id, manifest_version, provider,
       hook_name, delivery_mode, identity_scope,
       native_payload_schema_digest, canonical_json, manifest_digest, created_at)
     VALUES ('hook-manifest-1', 'beaver.hook-manifest/v1', 'manifest', '1', 'provider',
             'pre-tool', 'static-session', 'invocation', ?, '{}', ?, ?)`,
  ).run(digest('native-schema'), digest('hook-manifest'), T0);
  db.exec('DROP TRIGGER provider_hook_sessions_contract_insert');
  db.prepare(
    `INSERT INTO provider_hook_sessions
      (id, token_digest, run_id, node_run_id, attempt_id, invocation_id,
       provider_session_id, child_process_id, child_process_start_marker,
       workspace_id, workspace_realpath, attempt_lease_owner,
       attempt_lease_epoch, attempt_lease_expires_at_issue,
       invocation_session_expires_at, hook_manifest_id, hook_manifest_digest,
       status, issued_at, expires_at)
     VALUES ('hook-session-1', ?, 'run-1', ?, ?, 'invocation-closed',
             'provider-session', 42, 'process-start', 'workspace-removed',
             '/repo/.beaver/worktrees/removed', 'worker', 1, ?, ?,
             'hook-manifest-1', ?, 'ACTIVE', ?, ?)`,
  ).run(digest('hook-token'), nodeRunId, attemptId, T60, T60, digest('hook-manifest'), T0, T60);
}
