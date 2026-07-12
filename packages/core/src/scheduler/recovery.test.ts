import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { appendWorkflowEvent } from '../events/append.js';
import type { WorkflowEventInput } from '../events/schema.js';
import { post } from '../feedback/checkpoint.js';
import { claimAttemptLease, claimRunLease, commitAttemptCompletion } from '../runtime/lease.js';
import { closeDb, openDb, type Db } from '../workspace/db.js';
import { runMigrations } from '../workspace/migrate.js';

import {
  acquireRecoveryLease,
  canonicalReplayCheck,
  classifyResumeMode,
  commitOwnedRunTerminal,
  convergeCancellationSettlement,
  finalizeCancellationRecovery,
  replayCheck,
  requestCancellation,
} from './recovery.js';

const T0 = '2026-07-13T00:00:00.000Z';
const T1 = '2026-07-13T00:00:01.000Z';
const T5 = '2026-07-13T00:00:05.000Z';
const T6 = '2026-07-13T00:00:06.000Z';
const T10 = '2026-07-13T00:00:10.000Z';
const OPERATOR = {
  principalId: 'operator-1',
  authenticationMethod: 'test-attested',
} as const;

let db: Db;

function seedRuntime(target: Db, status = 'PENDING', id = 'run-1'): void {
  target.exec(`
    INSERT INTO projects (id, name, root_path, created_at)
      VALUES ('project-1', 'project', '/tmp/project', '${T0}');
    INSERT INTO workflow_definitions (id, project_id, name, created_at)
      VALUES ('workflow-1', 'project-1', 'workflow', '${T0}');
    INSERT INTO workflow_versions
      (id, workflow_definition_id, version, source_kind, source_format,
       source_hash, source_body_utf8, api_version, compiler_version,
       adapter_id, adapter_version, normalized_draft_hash,
       policy_snapshot_hash, ir_version, ir_hash, ir_json, created_at)
      VALUES
      ('workflow-version-1', 'workflow-1', 1, 'workflow', 'json',
       'sha256:source', '{}', 'beaver.ai/v1', 'beaver.workflow-compiler/1',
       'beaver.workflow-source', 'beaver.ai/v1', 'sha256:draft',
       'sha256:policy', 'beaver.ir/v1', 'sha256:ir', '{}', '${T0}');
    INSERT INTO runs
      (id, project_id, goal, status, started_at, execution_id,
       workflow_version_id, ir_hash, runtime_schema_version)
      VALUES
      ('${id}', 'project-1', 'goal', '${status}', '${T0}', 'execution-1',
       'workflow-version-1', 'sha256:ir', 'beaver.runtime/v1');
    INSERT INTO node_runs
      (id, run_id, workflow_version_id, node_key, node_index, kind,
       node_spec_hash, status, created_at)
      VALUES
      ('node-1', '${id}', 'workflow-version-1', 'build', 0, 'agent',
       'sha256:node', 'PENDING', '${T0}');
    INSERT INTO node_attempts
      (id, node_run_id, ordinal, idempotency_key, status, created_at)
      VALUES ('attempt-1', 'node-1', 1, 'attempt-key-1', 'PENDING', '${T0}');
  `);
}

function requestTestCancellation(target: Db = db, now = T1, requestId = 'test-cancellation'): void {
  requestCancellation(target, { runId: 'run-1', now, requestId, actor: OPERATOR });
}

function append(
  target: Db,
  input: Pick<WorkflowEventInput, 'type' | 'payload'> & {
    node?: WorkflowEventInput['node'];
  },
  project: (transaction: Db) => void = () => undefined,
): number {
  return appendWorkflowEvent(
    target,
    {
      specVersion: 'beaver.event/v1',
      type: input.type,
      occurredAt: T0,
      executionId: 'execution-1',
      runId: 'run-1',
      workflowVersionId: 'workflow-version-1',
      irHash: 'sha256:ir',
      ...(input.node === undefined ? {} : { node: input.node }),
      correlation: {},
      source: 'test',
      payload: input.payload,
    },
    { project: (_event, transaction) => project(transaction) },
  ).id;
}

function seedTypedStart(target = db): void {
  append(target, { type: 'run.created', payload: { goalDigest: 'sha256:goal' } });
  append(
    target,
    { type: 'run.state.changed', payload: { from: 'PENDING', to: 'RUNNING' } },
    (transaction) => {
      transaction.prepare("UPDATE runs SET status = 'RUNNING' WHERE id = 'run-1'").run();
    },
  );
}

function seedPreparedEffect(target = db): void {
  target.exec(`
    UPDATE node_attempts
    SET status = 'RUNNING', lease_owner = 'worker-1', lease_epoch = 1,
        lease_expires_at = '${T10}', heartbeat_at = '${T0}'
    WHERE id = 'attempt-1';
    INSERT INTO capability_leases
      (id, run_id, node_run_id, attempt_id, generation, epoch, status,
       capabilities_json, scope_json, policy_snapshot_hash, issuer, issued_at, expires_at)
      VALUES
      ('capability-1', 'run-1', 'node-1', 'attempt-1', 1, 1, 'ACTIVE',
       '["git.push"]', '{"repository":"beaver"}', 'sha256:policy',
       'test', '${T0}', '${T10}');
    INSERT INTO guard_decisions
      (id, run_id, node_run_id, attempt_id, invocation_id, phase, decision,
       idempotency_key, payload_digest, policy_snapshot_hash,
       capability_lease_id, capability_lease_generation,
       reason_code, created_at)
      VALUES
      ('guard-1', 'run-1', 'node-1', 'attempt-1', NULL,
       'effect.before-execute', 'allow', 'guard-key-1', 'sha256:effect-request',
       'sha256:policy', 'capability-1', 1, 'test.allow', '${T0}');
    INSERT INTO effect_receipts
      (id, run_id, node_run_id, attempt_id, invocation_id, effect_key, kind, status,
       request_digest, policy_snapshot_hash, lease_owner, lease_epoch,
       capability_lease_id, capability_lease_generation, guard_decision_id,
       prepared_at, updated_at)
      VALUES
      ('effect-1', 'run-1', 'node-1', 'attempt-1', NULL, 'effect-key-1',
       'git.push', 'PREPARED', 'sha256:effect-request', 'sha256:policy',
       'worker-1', 1, 'capability-1', 1, 'guard-1', '${T0}', '${T0}');
  `);
}

beforeEach(() => {
  db = openDb({ path: ':memory:' });
  runMigrations(db);
  seedRuntime(db);
});

afterEach(() => closeDb(db));

describe('resume mode classification', () => {
  it.each([
    ['PAUSED', 'normal'],
    ['WAITING_APPROVAL', 'normal'],
    ['CANCEL_REQUESTED', 'cancel-recovery'],
    ['UNCERTAIN', 'uncertainty-reconcile'],
  ] as const)('maps %s to its only legal branch', (status, mode) => {
    db.prepare('UPDATE runs SET status = ? WHERE id = ?').run(status, 'run-1');
    expect(classifyResumeMode(db, { runId: 'run-1', now: T5 })).toMatchObject({
      runStatus: status,
      mode,
      previousOwner: null,
    });
  });

  it('accepts RUNNING only with an expired real owner', () => {
    db.prepare(
      `UPDATE runs SET status = 'RUNNING', lease_owner = 'old-owner',
       lease_epoch = 4, lease_expires_at = ? WHERE id = 'run-1'`,
    ).run(T5);
    expect(classifyResumeMode(db, { runId: 'run-1', now: T5 })).toMatchObject({
      mode: 'normal',
      previousOwner: 'old-owner',
      previousEpoch: 4,
      previousLeaseExpired: true,
    });

    db.prepare(
      `UPDATE runs SET lease_owner = NULL, lease_expires_at = NULL WHERE id = 'run-1'`,
    ).run();
    expect(() => classifyResumeMode(db, { runId: 'run-1', now: T5 })).toThrowError(
      expect.objectContaining({ code: 'RECOVERY_RUNNING_OWNER_MISSING' }),
    );
  });

  it('rejects live owners, terminal states, PENDING, corrupt leases, and legacy rows', () => {
    db.prepare(
      `UPDATE runs SET status = 'PAUSED', lease_owner = 'live-owner', lease_epoch = 1,
       lease_expires_at = ? WHERE id = 'run-1'`,
    ).run(T10);
    expect(() => classifyResumeMode(db, { runId: 'run-1', now: T5 })).toThrowError(
      expect.objectContaining({ code: 'RECOVERY_LIVE_OWNER' }),
    );

    db.prepare(
      `UPDATE runs SET status = 'COMPLETED', lease_owner = NULL, lease_expires_at = NULL
       WHERE id = 'run-1'`,
    ).run();
    expect(() => classifyResumeMode(db, { runId: 'run-1', now: T5 })).toThrowError(
      expect.objectContaining({ code: 'RECOVERY_TERMINAL_RUN' }),
    );

    db.prepare("UPDATE runs SET status = 'PENDING' WHERE id = 'run-1'").run();
    expect(() => classifyResumeMode(db, { runId: 'run-1', now: T5 })).toThrowError(
      expect.objectContaining({ code: 'RECOVERY_STATUS_INELIGIBLE' }),
    );

    db.prepare(
      `UPDATE runs SET status = 'PAUSED', lease_owner = 'broken', lease_epoch = 0,
       lease_expires_at = ? WHERE id = 'run-1'`,
    ).run(T0);
    expect(() => classifyResumeMode(db, { runId: 'run-1', now: T5 })).toThrowError(
      expect.objectContaining({ code: 'RECOVERY_LEASE_STATE_INVALID' }),
    );

    db.prepare(
      `INSERT INTO runs
         (id, project_id, goal, status, started_at, runtime_schema_version)
       VALUES ('legacy-run', 'project-1', 'legacy', 'PAUSED', ?, 'legacy/v7')`,
    ).run(T0);
    expect(() => classifyResumeMode(db, { runId: 'legacy-run', now: T5 })).toThrowError(
      expect.objectContaining({ code: 'RECOVERY_RUNTIME_INCOMPATIBLE' }),
    );
  });
});

describe('fenced recovery acquisition', () => {
  it('returns owner/epoch, recovery point, reusable nodes, checkpoints, and effects', () => {
    db.exec(
      `UPDATE runs SET status = 'PAUSED' WHERE id = 'run-1';
       UPDATE node_runs SET status = 'SUCCEEDED', output_digest = 'sha256:output'
       WHERE id = 'node-1';`,
    );
    append(db, { type: 'run.created', payload: { goalDigest: 'sha256:goal' } });
    post(db, {
      runId: 'run-1',
      kind: 'plan-approval',
      prompt: 'secret prompt',
      generation: 0,
      payloadDigest: 'sha256:checkpoint',
    });
    seedPreparedEffect();

    const session = acquireRecoveryLease(db, {
      runId: 'run-1',
      mode: 'normal',
      owner: 'recovery-owner',
      now: T1,
      ttlMs: 5_000,
    });
    expect(session).toMatchObject({
      mode: 'normal',
      lease: { owner: 'recovery-owner', epoch: 1 },
      recoveryPoint: { runStatus: 'PAUSED', lastTypedEventType: 'checkpoint.opened' },
      reusedNodes: [
        {
          nodeRunId: 'node-1',
          outputDigest: 'sha256:output',
          evidenceBundleId: null,
        },
      ],
      openCheckpoints: [{ checkpointId: expect.any(String), generation: 0 }],
      uncertainEffects: [{ effectId: 'effect-1', status: 'PREPARED' }],
    });
    expect(Object.isFrozen(session)).toBe(true);
    expect(Object.isFrozen(session.uncertainEffects)).toBe(true);
  });

  it('requires the caller to name the exact branch', () => {
    requestTestCancellation();
    expect(() =>
      acquireRecoveryLease(db, {
        runId: 'run-1',
        mode: 'normal',
        owner: 'wrong-branch',
        now: T1,
        ttlMs: 5_000,
      }),
    ).toThrowError(expect.objectContaining({ code: 'RECOVERY_MODE_MISMATCH' }));
    expect(db.prepare("SELECT lease_owner FROM runs WHERE id = 'run-1'").get()).toEqual({
      lease_owner: null,
    });
  });

  it('allows exactly one recovery owner across two connections and rejects a live takeover', () => {
    closeDb(db);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-recovery-cas-'));
    const databasePath = path.join(directory, 'beaver.db');
    const first = openDb({ path: databasePath });
    const second = openDb({ path: databasePath });
    try {
      runMigrations(first);
      seedRuntime(first, 'PAUSED');
      const winner = acquireRecoveryLease(first, {
        runId: 'run-1',
        mode: 'normal',
        owner: 'winner',
        now: T0,
        ttlMs: 5_000,
      });
      expect(winner.lease.epoch).toBe(1);
      expect(() =>
        acquireRecoveryLease(second, {
          runId: 'run-1',
          mode: 'normal',
          owner: 'loser',
          now: T1,
          ttlMs: 5_000,
        }),
      ).toThrowError(expect.objectContaining({ code: 'RECOVERY_LIVE_OWNER' }));
    } finally {
      closeDb(first);
      closeDb(second);
      fs.rmSync(directory, { recursive: true, force: true });
      db = openDb({ path: ':memory:' });
    }
  });
});

describe('cancellation and terminal fencing', () => {
  it('rejects a blank cancellation reason before writing its event or projection', () => {
    expect(() =>
      requestCancellation(db, {
        runId: 'run-1',
        now: T0,
        requestId: 'blank-reason',
        actor: OPERATOR,
        reason: '   ',
      }),
    ).toThrowError(expect.objectContaining({ code: 'RECOVERY_INVALID_ARGUMENT' }));
    expect(db.prepare("SELECT status FROM runs WHERE id = 'run-1'").get()).toEqual({
      status: 'PENDING',
    });
    expect(
      db
        .prepare("SELECT COUNT(*) AS count FROM events WHERE type = 'run.cancellation.requested'")
        .get(),
    ).toEqual({ count: 0 });
  });

  it('rejects a cancellation projection that has no durable typed fact', () => {
    db.prepare("UPDATE runs SET status = 'CANCEL_REQUESTED' WHERE id = 'run-1'").run();
    const session = acquireRecoveryLease(db, {
      runId: 'run-1',
      mode: 'cancel-recovery',
      owner: 'cancel-owner',
      now: T0,
      ttlMs: 5_000,
    });

    expect(() =>
      convergeCancellationSettlement(db, { lease: session.lease, now: T1 }),
    ).toThrowError(expect.objectContaining({ code: 'RECOVERY_STATE_CHANGED' }));
    expect(
      db
        .prepare(
          `SELECT COUNT(*) AS count FROM events
           WHERE type IN ('checkpoint.cancelled', 'attempt.cancelled', 'node.cancelled')`,
        )
        .get(),
    ).toEqual({ count: 0 });
    expect(db.prepare("SELECT status FROM node_attempts WHERE id = 'attempt-1'").get()).toEqual({
      status: 'PENDING',
    });
  });

  it('atomically cancels zero-external attempts, nodes, checkpoints, and expired capabilities', () => {
    post(db, {
      runId: 'run-1',
      kind: 'plan-approval',
      prompt: 'Approve?',
      generation: 0,
      payloadDigest: 'sha256:cancel-checkpoint',
    });
    requestTestCancellation();
    db.exec(`
      UPDATE node_runs SET status = 'RUNNING' WHERE id = 'node-1';
      UPDATE node_attempts
      SET status = 'RUNNING', lease_owner = 'dead-worker', lease_epoch = 1,
          lease_expires_at = '${T1}', heartbeat_at = '${T0}'
      WHERE id = 'attempt-1';
      INSERT INTO capability_leases
        (id, run_id, node_run_id, attempt_id, generation, epoch, status,
         capabilities_json, scope_json, policy_snapshot_hash, issuer, issued_at, expires_at)
      VALUES
        ('capability-cancel', 'run-1', 'node-1', 'attempt-1', 1, 1, 'ACTIVE',
         '["git.push"]', '{"repository":"beaver"}', 'sha256:policy',
         'test', '${T0}', '${T1}');
    `);
    const session = acquireRecoveryLease(db, {
      runId: 'run-1',
      mode: 'cancel-recovery',
      owner: 'cancel-owner',
      now: T5,
      ttlMs: 5_000,
    });

    const settlement = convergeCancellationSettlement(db, { lease: session.lease, now: T6 });

    expect(settlement).toMatchObject({
      disposition: 'SETTLED',
      cancelledAttemptIds: ['attempt-1'],
      cancelledNodeRunIds: ['node-1'],
      cancelledCheckpointIds: [expect.stringMatching(/^cp-v1-/)],
      settledCapabilityLeaseIds: ['capability-cancel'],
      blockers: [],
      providerRecallAllowed: false,
      originalEffectReexecutionCount: 0,
    });
    expect(
      db
        .prepare(
          `SELECT status, lease_owner, lease_expires_at, failure_code
           FROM node_attempts WHERE id = 'attempt-1'`,
        )
        .get(),
    ).toEqual({
      status: 'CANCELLED',
      lease_owner: null,
      lease_expires_at: null,
      failure_code: 'run-cancellation-no-external-boundary',
    });
    expect(db.prepare("SELECT status FROM node_runs WHERE id = 'node-1'").get()).toEqual({
      status: 'CANCELLED',
    });
    expect(
      db.prepare("SELECT status FROM capability_leases WHERE id = 'capability-cancel'").get(),
    ).toEqual({ status: 'EXPIRED' });
    expect(
      db.prepare('SELECT lifecycle_state, status FROM checkpoints WHERE run_id = ?').get('run-1'),
    ).toEqual({ lifecycle_state: 'CANCELLED', status: 'cancelled' });
    expect(
      db
        .prepare(
          `SELECT type FROM events
           WHERE type IN ('checkpoint.cancelled', 'attempt.cancelled', 'node.cancelled')
           ORDER BY id`,
        )
        .all(),
    ).toEqual([
      { type: 'checkpoint.cancelled' },
      { type: 'attempt.cancelled' },
      { type: 'node.cancelled' },
    ]);
  });

  it('waits for a live attempt, then converges after a killed worker loses its lease', () => {
    requestTestCancellation(db, T0);
    db.exec(`
      UPDATE node_runs SET status = 'RUNNING' WHERE id = 'node-1';
      UPDATE node_attempts
      SET status = 'RUNNING', lease_owner = 'worker-process', lease_epoch = 1,
          lease_expires_at = '${T10}', heartbeat_at = '${T0}'
      WHERE id = 'attempt-1';
    `);
    const session = acquireRecoveryLease(db, {
      runId: 'run-1',
      mode: 'cancel-recovery',
      owner: 'cancel-owner',
      now: T0,
      ttlMs: 60_000,
    });

    expect(convergeCancellationSettlement(db, { lease: session.lease, now: T1 })).toMatchObject({
      disposition: 'WAITING',
      nextWakeAt: T10,
      cancelledAttemptIds: [],
      blockers: [expect.objectContaining({ id: 'attempt-1', reasonCode: 'live-attempt-lease' })],
    });
    expect(db.prepare("SELECT status FROM node_attempts WHERE id = 'attempt-1'").get()).toEqual({
      status: 'RUNNING',
    });

    expect(convergeCancellationSettlement(db, { lease: session.lease, now: T10 })).toMatchObject({
      disposition: 'SETTLED',
      cancelledAttemptIds: ['attempt-1'],
      cancelledNodeRunIds: ['node-1'],
    });
  });

  it('classifies PREPARED invocation ambiguity without treating process death as dispatch proof', () => {
    requestTestCancellation();
    db.exec(`
      UPDATE node_runs SET status = 'RUNNING' WHERE id = 'node-1';
      UPDATE node_attempts
      SET status = 'RUNNING', lease_owner = 'killed-provider-worker', lease_epoch = 1,
          lease_expires_at = '${T1}', heartbeat_at = '${T0}'
      WHERE id = 'attempt-1';
      INSERT INTO provider_invocations
        (id, run_id, node_run_id, attempt_id, ordinal, status,
         requested_provider, requested_model, requested_profile_id,
         request_digest, prepared_at)
      VALUES
        ('invocation-before-spawn-ack', 'run-1', 'node-1', 'attempt-1', 1, 'PREPARED',
         'provider', 'model', 'profile', 'sha256:request', '${T0}');
    `);
    const session = acquireRecoveryLease(db, {
      runId: 'run-1',
      mode: 'cancel-recovery',
      owner: 'cancel-owner',
      now: T5,
      ttlMs: 5_000,
    });

    const settlement = convergeCancellationSettlement(db, { lease: session.lease, now: T6 });

    expect(settlement).toMatchObject({
      disposition: 'UNCERTAIN',
      cancelledAttemptIds: [],
      uncertainAttemptIds: ['attempt-1'],
      uncertainNodeRunIds: ['node-1'],
      providerRecallAllowed: false,
      originalEffectReexecutionCount: 0,
      blockers: expect.arrayContaining([
        expect.objectContaining({
          kind: 'provider-invocation',
          id: 'invocation-before-spawn-ack',
          status: 'PREPARED',
        }),
      ]),
    });
    expect(
      db
        .prepare('SELECT status FROM provider_invocations WHERE id = ?')
        .get('invocation-before-spawn-ack'),
    ).toEqual({ status: 'PREPARED' });
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM events WHERE type = 'attempt.cancelled'").get(),
    ).toEqual({ count: 0 });
  });

  it('rejects a superseded fence and replays settlement idempotently across two connections', () => {
    closeDb(db);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-cancel-settle-cas-'));
    const databasePath = path.join(directory, 'beaver.db');
    const first = openDb({ path: databasePath });
    const second = openDb({ path: databasePath });
    try {
      runMigrations(first);
      seedRuntime(first);
      requestTestCancellation(first, T0);
      const firstLease = acquireRecoveryLease(first, {
        runId: 'run-1',
        mode: 'cancel-recovery',
        owner: 'first-owner',
        now: T0,
        ttlMs: 1_000,
      }).lease;
      const secondLease = acquireRecoveryLease(second, {
        runId: 'run-1',
        mode: 'cancel-recovery',
        owner: 'second-owner',
        now: T1,
        ttlMs: 5_000,
      }).lease;

      expect(() =>
        convergeCancellationSettlement(first, { lease: firstLease, now: T1 }),
      ).toThrowError(expect.objectContaining({ code: 'LEASE_FENCE_REJECTED' }));
      expect(
        first.prepare("SELECT COUNT(*) AS count FROM events WHERE type LIKE '%.cancelled'").get(),
      ).toEqual({ count: 0 });

      const winner = convergeCancellationSettlement(second, { lease: secondLease, now: T1 });
      const replay = convergeCancellationSettlement(first, { lease: secondLease, now: T1 });
      expect(winner).toMatchObject({ disposition: 'SETTLED', cancelledAttemptIds: ['attempt-1'] });
      expect(replay).toMatchObject({ disposition: 'SETTLED', cancelledAttemptIds: [] });
      expect(
        first
          .prepare(
            `SELECT type, COUNT(*) AS count FROM events
             WHERE type IN ('attempt.cancelled', 'node.cancelled') GROUP BY type ORDER BY type`,
          )
          .all(),
      ).toEqual([
        { type: 'attempt.cancelled', count: 1 },
        { type: 'node.cancelled', count: 1 },
      ]);
    } finally {
      closeDb(first);
      closeDb(second);
      fs.rmSync(directory, { recursive: true, force: true });
      db = openDb({ path: ':memory:' });
    }
  });

  it('fences a stale attempt callback after cancellation owns the expired attempt', () => {
    const runLease = claimRunLease(db, {
      runId: 'run-1',
      owner: 'scheduler-owner',
      now: T0,
      ttlMs: 60_000,
      eligibleStatuses: ['PENDING'],
    });
    const staleAttempt = claimAttemptLease(db, {
      attemptId: 'attempt-1',
      owner: 'worker-process',
      runLease,
      now: T0,
      ttlMs: 1_000,
    });
    requestCancellation(db, {
      runId: 'run-1',
      now: T0,
      requestId: 'cancel-stale-worker',
      actor: OPERATOR,
    });
    convergeCancellationSettlement(db, { lease: runLease, now: T1 });
    const projection = vi.fn();

    expect(() =>
      commitAttemptCompletion(
        db,
        {
          lease: staleAttempt,
          now: T1,
          outcome: { status: 'FAILED', failureCode: 'late-provider-callback' },
        },
        projection,
      ),
    ).toThrowError(expect.objectContaining({ code: 'LEASE_FENCE_REJECTED' }));
    expect(projection).not.toHaveBeenCalled();
    expect(db.prepare("SELECT status FROM node_attempts WHERE id = 'attempt-1'").get()).toEqual({
      status: 'CANCELLED',
    });
    expect(
      db
        .prepare(
          `SELECT type, COUNT(*) AS count FROM events
           WHERE type IN ('attempt.cancelled', 'attempt.failed') GROUP BY type`,
        )
        .all(),
    ).toEqual([{ type: 'attempt.cancelled', count: 1 }]);
  });

  it('rejects COMPLETED while proof-bearing nodes are unfinished', () => {
    seedTypedStart();
    const lease = claimRunLease(db, {
      runId: 'run-1',
      owner: 'scheduler-1',
      now: T0,
      ttlMs: 5_000,
      eligibleStatuses: ['RUNNING'],
    });
    expect(() => commitOwnedRunTerminal(db, { lease, now: T1, state: 'COMPLETED' })).toThrowError(
      expect.objectContaining({ code: 'RECOVERY_TERMINAL_COMMIT_REJECTED' }),
    );
    expect(db.prepare("SELECT status FROM runs WHERE id = 'run-1'").get()).toEqual({
      status: 'RUNNING',
    });
  });

  it('commits marker+event atomically, replays idempotently, and rejects stale normal completion', () => {
    seedTypedStart();
    const lease = claimRunLease(db, {
      runId: 'run-1',
      owner: 'scheduler-1',
      now: T0,
      ttlMs: 5_000,
      eligibleStatuses: ['RUNNING'],
    });
    const receipt = requestCancellation(db, {
      runId: 'run-1',
      now: T1,
      requestId: 'cancel-1',
      actor: OPERATOR,
      reason: 'stop safely',
    });
    expect(receipt.idempotentReplay).toBe(false);
    expect(
      db
        .prepare(
          `SELECT status, cancellation_requested_at, cancellation_requested_by,
                  cancellation_reason FROM runs WHERE id = 'run-1'`,
        )
        .get(),
    ).toEqual({
      status: 'CANCEL_REQUESTED',
      cancellation_requested_at: T1,
      cancellation_requested_by:
        '{"authenticationMethod":"test-attested","principalId":"operator-1"}',
      cancellation_reason: 'stop safely',
    });
    expect(
      requestCancellation(db, {
        runId: 'run-1',
        now: T1,
        requestId: 'cancel-1',
        actor: OPERATOR,
        reason: 'stop safely',
      }),
    ).toMatchObject({ eventId: receipt.eventId, idempotentReplay: true });

    expect(() => commitOwnedRunTerminal(db, { lease, now: T1, state: 'COMPLETED' })).toThrowError(
      expect.objectContaining({ code: 'RECOVERY_TERMINAL_COMMIT_REJECTED' }),
    );
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM events WHERE type = 'run.terminal'").get(),
    ).toEqual({ count: 0 });
  });

  it('lets an external cancellation preempt a live owner without stealing its lease', () => {
    seedTypedStart();
    const stale = claimRunLease(db, {
      runId: 'run-1',
      owner: 'stale-scheduler',
      now: T0,
      ttlMs: 5_000,
      eligibleStatuses: ['RUNNING'],
    });
    const recovered = acquireRecoveryLease(db, {
      runId: 'run-1',
      mode: 'normal',
      owner: 'recovery-owner',
      now: T5,
      ttlMs: 5_000,
    });
    expect(recovered.lease.epoch).toBe(stale.epoch + 1);
    const cancelled = requestCancellation(db, {
      runId: 'run-1',
      now: T6,
      requestId: 'external-cancel',
      actor: OPERATOR,
    });
    expect(cancelled).toMatchObject({
      observedLeaseOwner: 'recovery-owner',
      leaseEpoch: recovered.lease.epoch,
    });
    expect(() =>
      commitOwnedRunTerminal(db, { lease: recovered.lease, now: T6, state: 'COMPLETED' }),
    ).toThrowError(expect.objectContaining({ code: 'RECOVERY_TERMINAL_COMMIT_REJECTED' }));
    expect(() =>
      commitOwnedRunTerminal(db, { lease: stale, now: T6, state: 'COMPLETED' }),
    ).toThrowError(expect.objectContaining({ code: 'LEASE_FENCE_REJECTED' }));
    expect(
      db
        .prepare("SELECT COUNT(*) AS count FROM events WHERE type = 'run.cancellation.requested'")
        .get(),
    ).toEqual({ count: 1 });
  });

  it('terminalizes cancellation as ABORTED only when no unresolved effect exists', () => {
    requestTestCancellation(db, T0);
    const beforeInvocations = db
      .prepare('SELECT COUNT(*) AS count FROM provider_invocations')
      .get() as { count: number };
    const session = acquireRecoveryLease(db, {
      runId: 'run-1',
      mode: 'cancel-recovery',
      owner: 'cancel-owner',
      now: T0,
      ttlMs: 5_000,
    });
    const result = finalizeCancellationRecovery(db, { session, now: T1 });
    expect(result).toMatchObject({ state: 'ABORTED', unresolvedEffects: [] });
    expect(db.prepare("SELECT status, ended_at FROM runs WHERE id = 'run-1'").get()).toEqual({
      status: 'ABORTED',
      ended_at: T1,
    });
    expect(db.prepare('SELECT COUNT(*) AS count FROM provider_invocations').get()).toEqual(
      beforeInvocations,
    );
    expect(db.prepare('SELECT COUNT(*) AS count FROM effect_receipts').get()).toEqual({ count: 0 });
  });

  it('preserves unresolved effects and returns UNCERTAIN without invoking new work', () => {
    requestTestCancellation(db, T0);
    seedPreparedEffect();
    db.exec(`
      UPDATE node_attempts
      SET status = 'CANCELLED', lease_owner = NULL, lease_expires_at = NULL,
          heartbeat_at = '${T1}', ended_at = '${T1}', failure_code = 'operator.cancelled'
      WHERE id = 'attempt-1';
      UPDATE capability_leases
      SET status = 'REVOKED', revoked_at = '${T1}', revoke_reason = 'operator.cancelled'
      WHERE id = 'capability-1';
    `);
    const session = acquireRecoveryLease(db, {
      runId: 'run-1',
      mode: 'cancel-recovery',
      owner: 'cancel-owner',
      now: T0,
      ttlMs: 5_000,
    });
    const result = finalizeCancellationRecovery(db, { session, now: T1 });
    expect(result).toMatchObject({
      state: 'UNCERTAIN',
      unresolvedEffects: [{ effectId: 'effect-1', status: 'PREPARED' }],
    });
    expect(db.prepare("SELECT status FROM runs WHERE id = 'run-1'").get()).toEqual({
      status: 'UNCERTAIN',
    });
    expect(db.prepare("SELECT status FROM effect_receipts WHERE id = 'effect-1'").get()).toEqual({
      status: 'PREPARED',
    });
    expect(db.prepare('SELECT COUNT(*) AS count FROM provider_invocations').get()).toEqual({
      count: 0,
    });
  });

  it('refuses a false ABORTED result while runtime resources are still active', () => {
    requestTestCancellation(db, T0);
    seedPreparedEffect();
    const session = acquireRecoveryLease(db, {
      runId: 'run-1',
      mode: 'cancel-recovery',
      owner: 'cancel-owner',
      now: T0,
      ttlMs: 5_000,
    });
    expect(() => finalizeCancellationRecovery(db, { session, now: T1 })).toThrowError(
      expect.objectContaining({ code: 'RECOVERY_RECONCILIATION_INCOMPLETE' }),
    );
    expect(db.prepare("SELECT status FROM runs WHERE id = 'run-1'").get()).toEqual({
      status: 'CANCEL_REQUESTED',
    });
  });
});

describe('effect-free replay check', () => {
  it('compares typed projection with durable semantic rows without writes or callbacks', () => {
    append(db, { type: 'run.created', payload: { goalDigest: 'sha256:goal' } });
    append(
      db,
      {
        type: 'node.ready',
        node: { logicalKey: 'build', nodeRunId: 'node-1' },
        payload: {},
      },
      (transaction) => {
        transaction.prepare("UPDATE node_runs SET status = 'READY' WHERE id = 'node-1'").run();
      },
    );
    const totalChangesBefore = db.prepare('SELECT total_changes() AS count').get() as {
      count: number;
    };
    const first = replayCheck(db, 'run-1');
    const second = replayCheck(db, 'run-1');
    const totalChangesAfter = db.prepare('SELECT total_changes() AS count').get() as {
      count: number;
    };
    expect(first).toMatchObject({ ok: true, typedEventCount: 2, mismatches: [] });
    expect(canonicalReplayCheck(first)).toBe(canonicalReplayCheck(second));
    expect(totalChangesAfter).toEqual(totalChangesBefore);
  });

  it('returns a canonical mismatch instead of repairing tampered durable state', () => {
    append(db, { type: 'run.created', payload: { goalDigest: 'sha256:goal' } });
    db.prepare("UPDATE node_runs SET status = 'RUNNING' WHERE id = 'node-1'").run();
    const report = replayCheck(db, 'run-1');
    expect(report).toMatchObject({
      ok: false,
      mismatches: [
        {
          entity: 'node',
          id: 'node-1',
          reason: 'missing-event-projection',
          durableState: 'RUNNING',
        },
      ],
    });
    expect(db.prepare("SELECT status FROM node_runs WHERE id = 'node-1'").get()).toEqual({
      status: 'RUNNING',
    });
  });

  it('does not accept a partial typed history that omits run.created', () => {
    append(
      db,
      {
        type: 'node.ready',
        node: { logicalKey: 'build', nodeRunId: 'node-1' },
        payload: {},
      },
      (transaction) => {
        transaction.prepare("UPDATE node_runs SET status = 'READY' WHERE id = 'node-1'").run();
      },
    );
    expect(replayCheck(db, 'run-1')).toMatchObject({
      ok: false,
      mismatches: [expect.objectContaining({ entity: 'run', reason: 'missing-event-history' })],
    });
  });
});
