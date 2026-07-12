import { afterEach, describe, expect, it, vi } from 'vitest';

import { post } from '../feedback/checkpoint.js';
import { claimRunLease, type RunLease } from '../runtime/lease.js';
import { requestCancellation } from './recovery.js';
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

import {
  deriveNodeRunIdentity,
  prepareSchedulerTick,
  runSchedulerTick,
  type CommitPassingEvidence,
} from './durable-scheduler.js';

const T0 = '2026-07-13T00:00:00.000Z';
const T1 = '2026-07-13T00:00:01.000Z';
const T2 = '2026-07-13T00:00:02.000Z';
const T6 = '2026-07-13T00:00:06.000Z';
const opened: Db[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const db of opened.splice(0)) closeDb(db);
});

function digest(value: string): `sha256:${string}` {
  return sha256Id(value);
}

function agentNode(
  nodeKey: string,
  needs: readonly string[] = [],
  retry: WorkflowNodeDraft['retry'] = {
    maxAttempts: 1,
    retryOn: [],
    backoff: { kind: 'none' },
  },
): Extract<WorkflowNodeDraft, { kind: 'agent' }> {
  return {
    nodeKey,
    kind: 'agent',
    needs: [...needs],
    inputs: {},
    outputs: {},
    requirements: { capabilities: [], credentialRefs: [] },
    retry,
    timeoutMs: 60_000,
    obligations: [],
    activation: 'normal',
    role: 'coder',
    prompt: `Execute ${nodeKey}`,
    isolation: 'git-worktree',
  };
}

function compiledIr(nodes: readonly WorkflowNodeDraft[], topologicalOrder: readonly string[]) {
  return {
    irVersion: 'beaver.ir/v1',
    definitionName: 'scheduler-fixture',
    inputs: {},
    policy: {
      maxParallel: 8,
      dataClass: 'source-code',
      approval: 'medium-risk-and-above',
    },
    nodes: [...nodes],
    topologicalOrder: [...topologicalOrder],
  } satisfies CompiledWorkflowIRV1;
}

interface Fixture {
  db: Db;
  ir: CompiledWorkflowIRV1;
  irHash: `sha256:${string}`;
  lease: RunLease;
}

function fixture(
  nodes: readonly WorkflowNodeDraft[],
  topologicalOrder: readonly string[],
  leaseTtlMs = 20_000,
): Fixture {
  const db = openDb({ path: ':memory:' });
  opened.push(db);
  runMigrations(db);
  const ir = compiledIr(nodes, topologicalOrder);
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
     VALUES ('workflow-1', 'project-1', 'scheduler-fixture', ?)`,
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
    owner: 'scheduler-a',
    now: T0,
    ttlMs: leaseTtlMs,
    eligibleStatuses: ['PENDING', 'RUNNING', 'WAITING_APPROVAL', 'PAUSED'],
  });
  return { db, ir, irHash, lease };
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

describe('deterministic materialization and dependency-ready set', () => {
  it('produces byte-stable node/attempt identities and one ready event per node', () => {
    const nodes = [agentNode('alpha'), agentNode('beta'), agentNode('child', ['alpha'])];
    const first = fixture(nodes, ['alpha', 'beta', 'child']);
    const second = fixture(nodes, ['alpha', 'beta', 'child']);

    const firstTick = prepareSchedulerTick(first.db, { runLease: first.lease, now: T0 });
    const replay = prepareSchedulerTick(first.db, { runLease: first.lease, now: T0 });
    const secondTick = prepareSchedulerTick(second.db, { runLease: second.lease, now: T0 });

    expect(firstTick.ready.map((entry) => entry.nodeKey)).toEqual(['alpha', 'beta']);
    expect(firstTick.ready).toEqual(secondTick.ready);
    expect(replay.ready).toEqual(firstTick.ready);
    expect(
      first.db.prepare("SELECT count(*) AS count FROM events WHERE type = 'node.ready'").get(),
    ).toEqual({ count: 2 });
    expect(first.db.prepare('SELECT count(*) AS count FROM node_runs').get()).toEqual({ count: 3 });
    expect(first.db.prepare('SELECT count(*) AS count FROM node_attempts').get()).toEqual({
      count: 2,
    });

    const derived = deriveNodeRunIdentity({
      runId: 'run-1',
      workflowVersionId: 'workflow-version-1',
      irHash: first.irHash,
      node: nodes[0] as WorkflowNodeDraft,
    });
    expect(firstTick.ready[0]).toMatchObject(derived);
  });

  it('rolls back both event and projection when a deterministic identity collides', () => {
    const one = agentNode('one');
    const target = fixture([one], ['one']);
    target.db
      .prepare(
        `INSERT INTO node_runs
        (id, run_id, workflow_version_id, node_key, node_index, kind,
         node_spec_hash, status, created_at)
       VALUES ('attacker-id', 'run-1', 'workflow-version-1', 'one', 0,
               'agent', ?, 'PENDING', ?)`,
      )
      .run(digest('attacker'), T0);

    expect(() => prepareSchedulerTick(target.db, { runLease: target.lease, now: T0 })).toThrowError(
      expect.objectContaining({ code: 'SCHEDULER_NODE_MATERIALIZATION_COLLISION' }),
    );
    expect(target.db.prepare("SELECT status FROM runs WHERE id = 'run-1'").get()).toEqual({
      status: 'PENDING',
    });
    expect(
      target.db
        .prepare("SELECT count(*) AS count FROM events WHERE type = 'run.state.changed'")
        .get(),
    ).toEqual({ count: 0 });
  });

  it('refuses dispatch while any durable checkpoint is still open', () => {
    const target = fixture([agentNode('one')], ['one']);
    post(target.db, {
      runId: 'run-1',
      kind: 'model-route-approval',
      prompt: 'Approve the pinned route set?',
      generation: 0,
      payloadDigest: digest('route-approval'),
    });

    expect(() => prepareSchedulerTick(target.db, { runLease: target.lease, now: T0 })).toThrowError(
      expect.objectContaining({ code: 'SCHEDULER_APPROVAL_PENDING' }),
    );
    expect(target.db.prepare("SELECT status FROM runs WHERE id = 'run-1'").get()).toEqual({
      status: 'PENDING',
    });
    expect(target.db.prepare('SELECT count(*) AS count FROM node_attempts').get()).toEqual({
      count: 0,
    });
  });

  it('recomputes the compiler/policy/adapter-bound IR hash before materialization', () => {
    const target = fixture([agentNode('one')], ['one']);
    const tampered = { ...target.ir, definitionName: 'tampered-definition' };
    target.db.exec('DROP TRIGGER workflow_versions_immutable_update');
    target.db
      .prepare("UPDATE workflow_versions SET ir_json = ? WHERE id = 'workflow-version-1'")
      .run(canonicalJson(tampered));

    expect(() => prepareSchedulerTick(target.db, { runLease: target.lease, now: T0 })).toThrowError(
      expect.objectContaining({ code: 'SCHEDULER_PINNED_IR_INVALID' }),
    );
    expect(target.db.prepare('SELECT count(*) AS count FROM node_runs').get()).toEqual({
      count: 0,
    });
  });

  it('fails closed instead of silently skipping compensation-only nodes', () => {
    const node = { ...agentNode('compensate'), activation: 'compensation-only' as const };
    const target = fixture([node], ['compensate']);

    expect(() => prepareSchedulerTick(target.db, { runLease: target.lease, now: T0 })).toThrowError(
      expect.objectContaining({ code: 'SCHEDULER_NODE_ACTIVATION_UNSUPPORTED' }),
    );
    expect(target.db.prepare('SELECT count(*) AS count FROM node_runs').get()).toEqual({
      count: 0,
    });
  });
});

describe('bounded shared execution', () => {
  it('uses the same complete topological ready wave for concurrency 1 and N', async () => {
    const nodes = [agentNode('alpha'), agentNode('beta'), agentNode('child', ['alpha'])];
    const serial = fixture(nodes, ['alpha', 'beta', 'child']);
    const parallel = fixture(nodes, ['alpha', 'beta', 'child']);
    const serialCalls: string[] = [];
    const parallelCalls: string[] = [];

    const serialResult = await runSchedulerTick(serial.db, {
      runLease: serial.lease,
      registry: registryWith((context) => {
        serialCalls.push(context.node.nodeKey);
        expect(context.signal).toBeInstanceOf(AbortSignal);
        return { status: 'WAITING', reasonCode: 'fixture.waiting' };
      }),
      commitPassingEvidence: unexpectedEvidenceCommit,
      workerOwner: 'worker',
      attemptTtlMs: 10_000,
      maxConcurrency: 1,
      now: () => T0,
    });
    const parallelResult = await runSchedulerTick(parallel.db, {
      runLease: parallel.lease,
      registry: registryWith((context) => {
        parallelCalls.push(context.node.nodeKey);
        expect(context.signal).toBeInstanceOf(AbortSignal);
        return { status: 'WAITING', reasonCode: 'fixture.waiting' };
      }),
      commitPassingEvidence: unexpectedEvidenceCommit,
      workerOwner: 'worker',
      attemptTtlMs: 10_000,
      maxConcurrency: 8,
      now: () => T0,
    });

    expect(serialResult.ready).toEqual(parallelResult.ready);
    expect(serialCalls).toEqual(['alpha', 'beta']);
    expect(parallelCalls).toEqual(['alpha', 'beta']);
    expect(serialCalls).not.toContain('child');
    expect(parallelCalls).not.toContain('child');
    expect(serialResult.results.map((result) => result.status)).toEqual(['WAITING', 'WAITING']);
  });

  it('does not dispatch a second worker while a WAITING attempt lease is live', async () => {
    const target = fixture([agentNode('one')], ['one']);
    const execute = vi.fn(() => ({ status: 'WAITING' as const, reasonCode: 'approval.open' }));
    const registry = registryWith(execute);

    await runSchedulerTick(target.db, {
      runLease: target.lease,
      registry,
      commitPassingEvidence: unexpectedEvidenceCommit,
      workerOwner: 'worker-a',
      attemptTtlMs: 10_000,
      maxConcurrency: 2,
      now: () => T0,
    });
    const replay = await runSchedulerTick(target.db, {
      runLease: target.lease,
      registry,
      commitPassingEvidence: unexpectedEvidenceCommit,
      workerOwner: 'worker-b',
      attemptTtlMs: 10_000,
      maxConcurrency: 2,
      now: () => T1,
    });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(replay.ready).toEqual([]);
    expect(replay.results).toEqual([]);
  });

  it('does not claim a queued executor after an external cancellation marker commits', async () => {
    const target = fixture([agentNode('alpha'), agentNode('beta')], ['alpha', 'beta']);
    const execute = vi.fn((context: NodeExecutorContext) => {
      requestCancellation(target.db, {
        runId: context.runId,
        now: T1,
        requestId: 'cancel-between-workers',
        actor: { principalId: 'operator-1', authenticationMethod: 'test-attested' },
      });
      return { status: 'CANCELLED' as const, reasonCode: 'operator.cancelled' };
    });

    await expect(
      runSchedulerTick(target.db, {
        runLease: target.lease,
        registry: registryWith(execute),
        commitPassingEvidence: unexpectedEvidenceCommit,
        workerOwner: 'worker',
        attemptTtlMs: 10_000,
        maxConcurrency: 1,
        now: (() => {
          let first = true;
          return () => {
            if (first) {
              first = false;
              return T0;
            }
            return T1;
          };
        })(),
      }),
    ).rejects.toMatchObject({ code: 'SCHEDULER_INVALID_ARGUMENT' });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(target.db.prepare("SELECT status FROM runs WHERE id = 'run-1'").get()).toEqual({
      status: 'CANCEL_REQUESTED',
    });
    expect(
      target.db
        .prepare("SELECT count(*) AS count FROM node_attempts WHERE status = 'RUNNING'")
        .get(),
    ).toEqual({ count: 0 });
  });

  it('reuses the node lifecycle but allocates the next deterministic attempt for an allowed retry', async () => {
    const target = fixture(
      [
        agentNode('one', [], {
          maxAttempts: 2,
          retryOn: ['provider.failed'],
          backoff: { kind: 'none' },
        }),
      ],
      ['one'],
    );
    let calls = 0;
    const registry = registryWith(() => {
      calls += 1;
      return calls === 1
        ? { status: 'FAILED', failureCode: 'provider.failed' }
        : { status: 'WAITING', reasonCode: 'retry.waiting' };
    });

    const first = await runSchedulerTick(target.db, {
      runLease: target.lease,
      registry,
      commitPassingEvidence: unexpectedEvidenceCommit,
      workerOwner: 'worker',
      attemptTtlMs: 10_000,
      maxConcurrency: 1,
      now: () => T0,
    });
    const second = await runSchedulerTick(target.db, {
      runLease: target.lease,
      registry,
      commitPassingEvidence: unexpectedEvidenceCommit,
      workerOwner: 'worker',
      attemptTtlMs: 10_000,
      maxConcurrency: 1,
      now: () => T1,
    });

    expect(first.results).toEqual([
      expect.objectContaining({
        status: 'FAILED',
        failureCode: 'provider.failed',
        retryScheduled: true,
      }),
    ]);
    expect(second.results).toEqual([
      expect.objectContaining({ status: 'WAITING', reasonCode: 'retry.waiting' }),
    ]);
    expect(
      target.db.prepare('SELECT ordinal, status FROM node_attempts ORDER BY ordinal').all(),
    ).toEqual([
      { ordinal: 1, status: 'FAILED' },
      { ordinal: 2, status: 'WAITING' },
    ]);
    expect(
      target.db.prepare("SELECT count(*) AS count FROM events WHERE type = 'node.failed'").get(),
    ).toEqual({ count: 0 });
  });
});

describe('restart and fencing', () => {
  it('heartbeats both leases while an executor is active', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const target = fixture([agentNode('one')], ['one'], 30);
    const run = runSchedulerTick(target.db, {
      runLease: target.lease,
      registry: registryWith(
        () =>
          new Promise<NodeExecutorOutcome>((resolve) => {
            setTimeout(() => resolve({ status: 'WAITING', reasonCode: 'fixture.waiting' }), 50);
          }),
      ),
      commitPassingEvidence: unexpectedEvidenceCommit,
      workerOwner: 'worker',
      attemptTtlMs: 30,
      maxConcurrency: 1,
      now: () => new Date(Date.now()).toISOString(),
    });

    await vi.advanceTimersByTimeAsync(50);
    await expect(run).resolves.toEqual(
      expect.objectContaining({ results: [expect.objectContaining({ status: 'WAITING' })] }),
    );
    const runRow = target.db
      .prepare('SELECT lease_expires_at FROM runs WHERE id = ?')
      .get('run-1') as { lease_expires_at: string };
    const attemptRow = target.db
      .prepare('SELECT heartbeat_at, lease_expires_at FROM node_attempts')
      .get() as { heartbeat_at: string; lease_expires_at: string };
    expect(Date.parse(runRow.lease_expires_at)).toBeGreaterThan(Date.parse(target.lease.expiresAt));
    expect(Date.parse(attemptRow.heartbeat_at)).toBeGreaterThan(Date.parse(T0));
    expect(Date.parse(attemptRow.lease_expires_at)).toBeGreaterThan(
      Date.parse(target.lease.expiresAt),
    );
  });

  it('aborts a cooperative executor at its node timeout and records only provider.timeout', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const node = { ...agentNode('one'), timeoutMs: 25 };
    const target = fixture([node], ['one'], 1_000);
    const execute = vi.fn(
      (context: NodeExecutorContext) =>
        new Promise<NodeExecutorOutcome>((resolve) => {
          context.signal.addEventListener(
            'abort',
            () => resolve({ status: 'CANCELLED', reasonCode: 'adapter.observed-abort' }),
            { once: true },
          );
        }),
    );
    const run = runSchedulerTick(target.db, {
      runLease: target.lease,
      registry: registryWith(execute),
      commitPassingEvidence: unexpectedEvidenceCommit,
      workerOwner: 'worker',
      attemptTtlMs: 1_000,
      maxConcurrency: 1,
      now: () => new Date(Date.now()).toISOString(),
    });

    await vi.advanceTimersByTimeAsync(25);
    await expect(run).resolves.toEqual(
      expect.objectContaining({
        results: [
          expect.objectContaining({
            status: 'FAILED',
            failureCode: 'provider.timeout',
          }),
        ],
      }),
    );
    expect(execute).toHaveBeenCalledTimes(1);
    expect(target.db.prepare('SELECT status, failure_code FROM node_attempts').get()).toEqual({
      status: 'FAILED',
      failure_code: 'provider.timeout',
    });
  });

  it('recovers one expired RUNNING attempt without allocating a replacement', async () => {
    const target = fixture([agentNode('one')], ['one']);
    const prepared = prepareSchedulerTick(target.db, { runLease: target.lease, now: T0 });
    const ready = prepared.ready[0];
    if (!ready) throw new Error('fixture ready node missing');
    target.db
      .prepare(
        `UPDATE node_attempts
       SET status = 'RUNNING', lease_owner = 'dead-worker', lease_epoch = 1,
           lease_expires_at = ?, heartbeat_at = ?, started_at = ?
       WHERE id = ?`,
      )
      .run(T1, T0, T0, ready.attemptId);
    target.db.prepare("UPDATE node_runs SET status = 'RUNNING' WHERE id = ?").run(ready.nodeRunId);
    const seen: Array<{ recovered: boolean; recoveryPoint: string; epoch: number }> = [];

    const result = await runSchedulerTick(target.db, {
      runLease: target.lease,
      registry: registryWith((context) => {
        seen.push({
          recovered: context.recovered,
          recoveryPoint: context.recoveryPoint,
          epoch: context.attempt.epoch,
        });
        return { status: 'WAITING', reasonCode: 'recovered.waiting' };
      }),
      commitPassingEvidence: unexpectedEvidenceCommit,
      workerOwner: 'worker-b',
      attemptTtlMs: 10_000,
      maxConcurrency: 1,
      now: () => T2,
    });

    expect(result.ready).toHaveLength(1);
    expect(seen).toEqual([{ recovered: true, recoveryPoint: 'RUNNING', epoch: 2 }]);
    expect(target.db.prepare('SELECT count(*) AS count FROM node_attempts').get()).toEqual({
      count: 1,
    });
    expect(
      target.db
        .prepare('SELECT status, lease_epoch, recovery_count FROM node_attempts WHERE id = ?')
        .get(ready.attemptId),
    ).toEqual({ status: 'WAITING', lease_epoch: 2, recovery_count: 1 });
    expect(
      target.db
        .prepare("SELECT count(*) AS count FROM events WHERE type = 'attempt.recovered'")
        .get(),
    ).toEqual({ count: 1 });
  });

  it('lets a stale run epoch write zero completion projection rows or events', async () => {
    const target = fixture([agentNode('one')], ['one'], 5_000);
    let current = T0;

    await expect(
      runSchedulerTick(target.db, {
        runLease: target.lease,
        registry: registryWith(() => {
          current = T6;
          return { status: 'FAILED', failureCode: 'provider.failed' };
        }),
        commitPassingEvidence: unexpectedEvidenceCommit,
        workerOwner: 'worker',
        attemptTtlMs: 20_000,
        maxConcurrency: 1,
        now: () => current,
      }),
    ).rejects.toMatchObject({ code: 'LEASE_FENCE_REJECTED' });

    expect(target.db.prepare('SELECT status FROM node_attempts').get()).toEqual({
      status: 'RUNNING',
    });
    expect(target.db.prepare('SELECT status FROM node_runs').get()).toEqual({ status: 'RUNNING' });
    expect(
      target.db
        .prepare(
          "SELECT count(*) AS count FROM events WHERE type IN ('attempt.failed', 'node.failed')",
        )
        .get(),
    ).toEqual({ count: 0 });
  });
});

describe('evidence-only success boundary', () => {
  it('stores only a digest when an executor failure detail contains a secret', async () => {
    const target = fixture([agentNode('one')], ['one']);
    const secret = 'SUPER_SECRET_EXECUTOR_ERROR';
    await runSchedulerTick(target.db, {
      runLease: target.lease,
      registry: registryWith(() => ({
        status: 'FAILED',
        failureCode: 'provider.failed',
        failureDetail: secret,
      })),
      commitPassingEvidence: unexpectedEvidenceCommit,
      workerOwner: 'worker',
      attemptTtlMs: 10_000,
      maxConcurrency: 1,
      now: () => T0,
    });

    const persisted = JSON.stringify({
      attempt: target.db.prepare('SELECT * FROM node_attempts').get(),
      node: target.db.prepare('SELECT * FROM node_runs').get(),
      events: target.db.prepare('SELECT payload_json FROM events ORDER BY id').all(),
    });
    expect(persisted).not.toContain(secret);
    expect(persisted).toContain('sha256:');
  });

  it('turns a runtime-forged SUCCEEDED outcome into typed failure, never success', async () => {
    const target = fixture([agentNode('one')], ['one']);
    const forged = registryWith((() => ({
      status: 'SUCCEEDED',
      outputDigest: digest('forged'),
    })) as unknown as (context: NodeExecutorContext) => NodeExecutorOutcome);

    const result = await runSchedulerTick(target.db, {
      runLease: target.lease,
      registry: forged,
      commitPassingEvidence: unexpectedEvidenceCommit,
      workerOwner: 'worker',
      attemptTtlMs: 10_000,
      maxConcurrency: 1,
      now: () => T0,
    });

    expect(result.results).toEqual([
      expect.objectContaining({ status: 'FAILED', failureCode: 'executor.threw' }),
    ]);
    expect(target.db.prepare('SELECT status, result_digest FROM node_attempts').get()).toEqual({
      status: 'FAILED',
      result_digest: null,
    });
    expect(target.db.prepare('SELECT status, output_digest FROM node_runs').get()).toEqual({
      status: 'FAILED',
      output_digest: null,
    });
    expect(target.db.prepare('SELECT count(*) AS count FROM evidence_bundles').get()).toEqual({
      count: 0,
    });
  });

  it('rejects a committer response that has no matching durable passing proof', async () => {
    const target = fixture([agentNode('one')], ['one']);
    const bundleHash = digest('missing-bundle');

    const result = await runSchedulerTick(target.db, {
      runLease: target.lease,
      registry: registryWith(() => ({ status: 'EVIDENCE_READY', evidence: { candidate: true } })),
      commitPassingEvidence: () => ({ bundleHash }),
      workerOwner: 'worker',
      attemptTtlMs: 10_000,
      maxConcurrency: 1,
      now: () => T0,
    });

    expect(result.results).toEqual([
      expect.objectContaining({ status: 'FAILED', failureCode: 'evidence.proof.invalid' }),
    ]);
    expect(target.db.prepare('SELECT status, result_digest FROM node_attempts').get()).toEqual({
      status: 'FAILED',
      result_digest: null,
    });
    expect(
      target.db
        .prepare(
          "SELECT count(*) AS count FROM events WHERE type IN ('attempt.succeeded', 'node.completed')",
        )
        .get(),
    ).toEqual({ count: 0 });
  });

  it('reconciles a committed passing attempt after restart without invoking an executor', async () => {
    const target = fixture([agentNode('one')], ['one']);
    const prepared = prepareSchedulerTick(target.db, { runLease: target.lease, now: T0 });
    const ready = prepared.ready[0];
    if (!ready) throw new Error('fixture ready node missing');
    const bundleHash = digest('passing-bundle');
    seedPassingEvidence(
      target.db,
      ready.nodeRunId,
      ready.nodeSpecHash,
      ready.attemptId,
      bundleHash,
    );
    const execute = vi.fn(() => ({ status: 'WAITING' as const, reasonCode: 'must-not-run' }));

    const result = await runSchedulerTick(target.db, {
      runLease: target.lease,
      registry: registryWith(execute),
      commitPassingEvidence: unexpectedEvidenceCommit,
      workerOwner: 'worker',
      attemptTtlMs: 10_000,
      maxConcurrency: 1,
      now: () => T1,
    });

    expect(execute).not.toHaveBeenCalled();
    expect(result.ready).toEqual([]);
    expect(target.db.prepare('SELECT status, output_digest FROM node_runs').get()).toEqual({
      status: 'SUCCEEDED',
      output_digest: bundleHash,
    });
    expect(
      target.db
        .prepare(
          "SELECT type FROM events WHERE type IN ('attempt.succeeded', 'node.completed') ORDER BY id",
        )
        .all(),
    ).toEqual([{ type: 'attempt.succeeded' }, { type: 'node.completed' }]);

    const secondReplay = await runSchedulerTick(target.db, {
      runLease: target.lease,
      registry: registryWith(execute),
      commitPassingEvidence: unexpectedEvidenceCommit,
      workerOwner: 'worker',
      attemptTtlMs: 10_000,
      maxConcurrency: 1,
      now: () => T2,
    });
    expect(secondReplay.ready).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
    expect(
      target.db
        .prepare(
          "SELECT count(*) AS count FROM events WHERE type IN ('attempt.succeeded', 'node.completed')",
        )
        .get(),
    ).toEqual({ count: 2 });
  });
});

function seedPassingEvidence(
  db: Db,
  nodeRunId: string,
  nodeSpecHash: string,
  attemptId: string,
  bundleHash: string,
): void {
  db.prepare(
    `UPDATE node_attempts
     SET status = 'SUCCEEDED', lease_epoch = 1, ended_at = ?, heartbeat_at = ?,
         result_digest = ?
     WHERE id = ?`,
  ).run(T1, T1, bundleHash, attemptId);
  db.prepare("UPDATE node_runs SET status = 'RUNNING' WHERE id = ?").run(nodeRunId);
  db.prepare(
    `INSERT INTO attempt_workspaces
      (id, attempt_id, repo_root_realpath, worktree_path, branch, base_commit,
       status, created_at, updated_at)
     VALUES ('workspace-1', ?, '/repo', '/repo/.beaver/worktrees/attempt',
             'beaver/attempt', ?, 'UNCERTAIN', ?, ?)`,
  ).run(attemptId, 'a'.repeat(40), T0, T0);
  db.prepare(
    `UPDATE attempt_workspaces
     SET status = 'COMMITTED', worktree_realpath = worktree_path,
         record_hash = ?, base_tree = ?, head_commit = ?, tree_hash = ?, updated_at = ?
     WHERE id = 'workspace-1'`,
  ).run(digest('workspace'), 'b'.repeat(40), 'c'.repeat(40), 'd'.repeat(40), T1);

  // The scheduler test is about restart dispatch and its independent durable
  // proof query. Migration trigger conformance is covered by evidence-ledger
  // tests, so this fixture drops only the insert validator while retaining all
  // foreign keys and append-only update/delete triggers.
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
            'workflow-version-1', run.ir_hash, run.id, run.execution_id,
            node.id, node.node_key, node.node_spec_hash, ?, ?,
            attempt.id, attempt.ordinal, attempt.idempotency_key, attempt.lease_epoch,
            'workspace-1', 1, ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, NULL,
            'pass', ?, ?
     FROM runs AS run
     JOIN node_runs AS node ON node.run_id = run.id
     JOIN node_attempts AS attempt ON attempt.node_run_id = node.id
     WHERE run.id = 'run-1' AND node.id = ? AND attempt.id = ?`,
  ).run(
    bundleHash,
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
    canonicalJson({ bundleHash, verdict: 'pass' }),
    T1,
    nodeRunId,
    attemptId,
  );
}
