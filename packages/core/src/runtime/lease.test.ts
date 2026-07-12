import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, openDb, type Db } from '../workspace/db.js';
import { runMigrations } from '../workspace/migrate.js';

import { RuntimeLeaseError } from './errors.js';
import {
  claimAttemptLease,
  claimRunLease,
  commitAttemptCompletion,
  heartbeatAttemptLease,
  heartbeatRunLease,
  withAttemptLeaseFence,
  withRunLeaseFence,
} from './lease.js';

const T0 = '2026-07-12T00:00:00.000Z';
const T0_PLUS_1 = '2026-07-12T00:00:01.000Z';
const T0_PLUS_5 = '2026-07-12T00:00:05.000Z';
const T0_PLUS_6 = '2026-07-12T00:00:06.000Z';

let db: Db;

function seedRuntime(target: Db): void {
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
      ('run-1', 'project-1', 'goal', 'PENDING', '${T0}', 'execution-1',
       'workflow-version-1', 'sha256:ir', 'beaver.runtime/v1');
    INSERT INTO node_runs
      (id, run_id, workflow_version_id, node_key, node_index, kind,
       node_spec_hash, status, created_at)
      VALUES
      ('node-run-1', 'run-1', 'workflow-version-1', 'build', 0, 'agent',
       'sha256:node', 'READY', '${T0}');
    INSERT INTO node_attempts
      (id, node_run_id, ordinal, idempotency_key, status, created_at)
      VALUES
      ('attempt-1', 'node-run-1', 1, 'attempt-key-1', 'PENDING', '${T0}');
  `);
}

function claimScheduler(target = db, owner = 'scheduler-a', now = T0, ttlMs = 5_000) {
  return claimRunLease(target, {
    runId: 'run-1',
    owner,
    now,
    ttlMs,
    eligibleStatuses: ['PENDING', 'RUNNING'],
  });
}

beforeEach(() => {
  db = openDb({ path: ':memory:' });
  runMigrations(db);
  seedRuntime(db);
});

afterEach(() => closeDb(db));

describe('run lease CAS', () => {
  it('rejects a live takeover and recovers an expired lease with one epoch increment', () => {
    const first = claimScheduler();
    expect(first).toMatchObject({
      kind: 'run',
      runId: 'run-1',
      owner: 'scheduler-a',
      epoch: 1,
      expiresAt: T0_PLUS_5,
      recovered: false,
    });

    expect(() => claimScheduler(db, 'scheduler-b', T0_PLUS_1)).toThrowError(
      expect.objectContaining({
        name: 'RuntimeLeaseError',
        code: 'LEASE_LIVE',
        targetKind: 'run',
        targetId: 'run-1',
      }),
    );

    const recovered = claimScheduler(db, 'scheduler-b', T0_PLUS_5);
    expect(recovered).toMatchObject({
      owner: 'scheduler-b',
      epoch: 2,
      recovered: true,
    });
    expect(() => claimScheduler(db, 'scheduler-c', T0_PLUS_5)).toThrowError(
      expect.objectContaining({ code: 'LEASE_LIVE' }),
    );

    expect(
      db.prepare('SELECT lease_owner, lease_epoch FROM runs WHERE id = ?').get('run-1'),
    ).toEqual({ lease_owner: 'scheduler-b', lease_epoch: 2 });
  });

  it('requires owner and epoch for heartbeat and rejects an expired token', () => {
    const first = claimScheduler();
    const extended = heartbeatRunLease(db, {
      lease: first,
      now: T0_PLUS_1,
      ttlMs: 5_000,
    });
    expect(extended.expiresAt).toBe(T0_PLUS_6);

    expect(() =>
      heartbeatRunLease(db, {
        lease: { ...first, owner: 'scheduler-b' },
        now: T0_PLUS_1,
        ttlMs: 5_000,
      }),
    ).toThrowError(expect.objectContaining({ code: 'LEASE_FENCE_REJECTED' }));
    expect(() =>
      heartbeatRunLease(db, {
        lease: { ...first, epoch: first.epoch + 1 },
        now: T0_PLUS_1,
        ttlMs: 5_000,
      }),
    ).toThrowError(expect.objectContaining({ code: 'LEASE_FENCE_REJECTED' }));
    expect(() =>
      heartbeatRunLease(db, {
        lease: extended,
        now: T0_PLUS_6,
        ttlMs: 5_000,
      }),
    ).toThrowError(expect.objectContaining({ code: 'LEASE_FENCE_REJECTED' }));
  });

  it('fails closed instead of recovering an owned zero-epoch run lease', () => {
    db.prepare(
      `UPDATE runs
       SET lease_owner = 'corrupt-owner', lease_epoch = 0,
           lease_expires_at = '2026-07-11T23:59:59.000Z'
       WHERE id = 'run-1'`,
    ).run();

    expect(() => claimScheduler()).toThrowError(
      expect.objectContaining({ code: 'LEASE_STATE_INVALID' }),
    );
    expect(
      db.prepare('SELECT lease_owner, lease_epoch FROM runs WHERE id = ?').get('run-1'),
    ).toEqual({ lease_owner: 'corrupt-owner', lease_epoch: 0 });
  });
});

describe('attempt lease CAS and completion fence', () => {
  it('allows exactly one claimant across two SQLite connections', () => {
    closeDb(db);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-lease-cas-'));
    const dbPath = path.join(dir, 'beaver.db');
    const firstConnection = openDb({ path: dbPath });
    const secondConnection = openDb({ path: dbPath });
    try {
      runMigrations(firstConnection);
      seedRuntime(firstConnection);
      const runLease = claimScheduler(firstConnection);

      const winners: string[] = [];
      const errors: RuntimeLeaseError[] = [];
      for (const [owner, connection] of [
        ['worker-a', firstConnection],
        ['worker-b', secondConnection],
      ] as const) {
        try {
          claimAttemptLease(connection, {
            attemptId: 'attempt-1',
            owner,
            runLease,
            now: T0,
            ttlMs: 5_000,
          });
          winners.push(owner);
        } catch (error) {
          if (error instanceof RuntimeLeaseError) errors.push(error);
          else throw error;
        }
      }

      expect(winners).toEqual(['worker-a']);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ code: 'LEASE_LIVE', targetKind: 'attempt' });
      expect(
        secondConnection
          .prepare('SELECT lease_owner, lease_epoch FROM node_attempts WHERE id = ?')
          .get('attempt-1'),
      ).toEqual({ lease_owner: 'worker-a', lease_epoch: 1 });
    } finally {
      closeDb(secondConnection);
      closeDb(firstConnection);
      fs.rmSync(dir, { recursive: true, force: true });
      db = openDb({ path: ':memory:' });
    }
  });

  it('recovers an expired attempt once and fences the stale heartbeat', () => {
    const runLease = claimScheduler(db, 'scheduler-a', T0, 10_000);
    const first = claimAttemptLease(db, {
      attemptId: 'attempt-1',
      owner: 'worker-a',
      runLease,
      now: T0,
      ttlMs: 5_000,
    });
    expect(first).toMatchObject({
      status: 'LEASED',
      epoch: 1,
      recovered: false,
      recoveryCount: 0,
    });

    withAttemptLeaseFence(db, { lease: first, now: T0_PLUS_1 }, (transaction) => {
      transaction
        .prepare("UPDATE node_attempts SET status = 'RUNNING' WHERE id = 'attempt-1'")
        .run();
    });

    expect(() =>
      claimAttemptLease(db, {
        attemptId: 'attempt-1',
        owner: 'worker-b',
        runLease,
        now: T0_PLUS_1,
        ttlMs: 5_000,
      }),
    ).toThrowError(expect.objectContaining({ code: 'LEASE_LIVE' }));

    const recovered = claimAttemptLease(db, {
      attemptId: 'attempt-1',
      owner: 'worker-b',
      runLease,
      now: T0_PLUS_5,
      ttlMs: 5_000,
    });
    expect(recovered).toMatchObject({
      owner: 'worker-b',
      epoch: 2,
      status: 'RUNNING',
      recovered: true,
      recoveryCount: 1,
    });
    expect(() =>
      claimAttemptLease(db, {
        attemptId: 'attempt-1',
        owner: 'worker-c',
        runLease,
        now: T0_PLUS_5,
        ttlMs: 5_000,
      }),
    ).toThrowError(expect.objectContaining({ code: 'LEASE_LIVE' }));
    expect(() =>
      heartbeatAttemptLease(db, {
        lease: first,
        now: T0_PLUS_5,
        ttlMs: 5_000,
      }),
    ).toThrowError(expect.objectContaining({ code: 'LEASE_FENCE_REJECTED' }));
  });

  it('heartbeats and fences arbitrary attempt projection writes by owner and epoch', () => {
    const runLease = claimScheduler();
    const first = claimAttemptLease(db, {
      attemptId: 'attempt-1',
      owner: 'worker-a',
      runLease,
      now: T0,
      ttlMs: 5_000,
    });
    const extended = heartbeatAttemptLease(db, {
      lease: first,
      now: T0_PLUS_1,
      ttlMs: 5_000,
    });
    expect(extended).toMatchObject({ owner: 'worker-a', epoch: 1, expiresAt: T0_PLUS_6 });

    expect(() =>
      heartbeatAttemptLease(db, {
        lease: { ...extended, owner: 'worker-b' },
        now: T0_PLUS_1,
        ttlMs: 5_000,
      }),
    ).toThrowError(expect.objectContaining({ code: 'LEASE_FENCE_REJECTED' }));
    expect(() =>
      heartbeatAttemptLease(db, {
        lease: { ...extended, epoch: 2 },
        now: T0_PLUS_1,
        ttlMs: 5_000,
      }),
    ).toThrowError(expect.objectContaining({ code: 'LEASE_FENCE_REJECTED' }));

    const result = withAttemptLeaseFence(db, { lease: extended, now: T0_PLUS_1 }, (transaction) => {
      transaction.prepare("UPDATE node_runs SET status = 'RUNNING' WHERE id = 'node-run-1'").run();
      return 'committed';
    });
    expect(result).toBe('committed');
    expect(db.prepare("SELECT status FROM node_runs WHERE id = 'node-run-1'").get()).toEqual({
      status: 'RUNNING',
    });
  });

  it('rejects stale completion before any projection or event write', () => {
    const runLease = claimScheduler(db, 'scheduler-a', T0, 10_000);
    const stale = claimAttemptLease(db, {
      attemptId: 'attempt-1',
      owner: 'worker-a',
      runLease,
      now: T0,
      ttlMs: 5_000,
    });
    const current = claimAttemptLease(db, {
      attemptId: 'attempt-1',
      owner: 'worker-b',
      runLease,
      now: T0_PLUS_5,
      ttlMs: 5_000,
    });

    let staleCallbackCalls = 0;
    expect(() =>
      commitAttemptCompletion(
        db,
        {
          lease: stale,
          now: T0_PLUS_5,
          outcome: { status: 'SUCCEEDED', resultDigest: 'sha256:stale' },
        },
        (transaction) => {
          staleCallbackCalls += 1;
          transaction
            .prepare("UPDATE node_runs SET status = 'SUCCEEDED' WHERE id = 'node-run-1'")
            .run();
          transaction
            .prepare(
              `INSERT INTO events (run_id, ts, source, type, payload_json)
               VALUES ('run-1', ?, 'worker-a', 'attempt.succeeded', '{}')`,
            )
            .run(T0_PLUS_5);
        },
      ),
    ).toThrowError(expect.objectContaining({ code: 'LEASE_FENCE_REJECTED' }));

    expect(staleCallbackCalls).toBe(0);
    expect(db.prepare("SELECT status FROM node_runs WHERE id = 'node-run-1'").get()).toEqual({
      status: 'READY',
    });
    expect(db.prepare('SELECT COUNT(*) AS count FROM events').get()).toEqual({ count: 0 });

    const completed = commitAttemptCompletion(
      db,
      {
        lease: current,
        now: T0_PLUS_5,
        outcome: { status: 'SUCCEEDED', resultDigest: 'sha256:current' },
      },
      (transaction) => {
        transaction
          .prepare("UPDATE node_runs SET status = 'SUCCEEDED' WHERE id = 'node-run-1'")
          .run();
        transaction
          .prepare(
            `INSERT INTO events (run_id, ts, source, type, payload_json)
             VALUES ('run-1', ?, 'worker-b', 'attempt.succeeded', '{}')`,
          )
          .run(T0_PLUS_5);
      },
    );

    expect(completed).toMatchObject({
      status: 'SUCCEEDED',
      resultDigest: 'sha256:current',
      leaseOwner: null,
      leaseExpiresAt: null,
    });
    expect(db.prepare("SELECT status FROM node_runs WHERE id = 'node-run-1'").get()).toEqual({
      status: 'SUCCEEDED',
    });
    expect(db.prepare('SELECT COUNT(*) AS count FROM events').get()).toEqual({ count: 1 });
  });

  it('rolls the completion CAS back when the atomic projection fails', () => {
    const runLease = claimScheduler();
    const attemptLease = claimAttemptLease(db, {
      attemptId: 'attempt-1',
      owner: 'worker-a',
      runLease,
      now: T0,
      ttlMs: 5_000,
    });

    expect(() =>
      commitAttemptCompletion(
        db,
        {
          lease: attemptLease,
          now: T0_PLUS_1,
          outcome: { status: 'SUCCEEDED', resultDigest: 'sha256:result' },
        },
        (transaction) => {
          transaction
            .prepare("UPDATE node_runs SET status = 'SUCCEEDED' WHERE id = 'node-run-1'")
            .run();
          throw new Error('projection failed');
        },
      ),
    ).toThrow('projection failed');

    expect(
      db
        .prepare(
          `SELECT status, lease_owner, lease_epoch, result_digest, ended_at
           FROM node_attempts WHERE id = 'attempt-1'`,
        )
        .get(),
    ).toEqual({
      status: 'LEASED',
      lease_owner: 'worker-a',
      lease_epoch: 1,
      result_digest: null,
      ended_at: null,
    });
    expect(db.prepare("SELECT status FROM node_runs WHERE id = 'node-run-1'").get()).toEqual({
      status: 'READY',
    });
  });
});

describe('generic run fence', () => {
  it('prevents a stale scheduler from committing terminal state', () => {
    const stale = claimScheduler();
    const current = claimScheduler(db, 'scheduler-b', T0_PLUS_5);
    let staleCallbackCalls = 0;

    expect(() =>
      withRunLeaseFence(db, { lease: stale, now: T0_PLUS_5 }, (transaction) => {
        staleCallbackCalls += 1;
        transaction.prepare("UPDATE runs SET status = 'COMPLETED' WHERE id = 'run-1'").run();
      }),
    ).toThrowError(expect.objectContaining({ code: 'LEASE_FENCE_REJECTED' }));
    expect(staleCallbackCalls).toBe(0);
    expect(db.prepare("SELECT status FROM runs WHERE id = 'run-1'").get()).toEqual({
      status: 'PENDING',
    });

    withRunLeaseFence(db, { lease: current, now: T0_PLUS_5 }, (transaction) => {
      transaction.prepare("UPDATE runs SET status = 'COMPLETED' WHERE id = 'run-1'").run();
    });
    expect(db.prepare("SELECT status FROM runs WHERE id = 'run-1'").get()).toEqual({
      status: 'COMPLETED',
    });
  });
});

describe('typed failures', () => {
  it('returns stable codes for invalid input, missing targets, and ineligible status', () => {
    expect(() =>
      claimRunLease(db, {
        runId: 'run-1',
        owner: '',
        now: T0,
        ttlMs: 1_000,
        eligibleStatuses: ['PENDING'],
      }),
    ).toThrowError(
      expect.objectContaining({
        code: 'LEASE_INVALID_ARGUMENT',
        targetKind: 'run',
        targetId: 'run-1',
      }),
    );
    expect(() =>
      claimRunLease(db, {
        runId: 'missing',
        owner: 'scheduler-a',
        now: T0,
        ttlMs: 1_000,
        eligibleStatuses: ['PENDING'],
      }),
    ).toThrowError(expect.objectContaining({ code: 'LEASE_TARGET_NOT_FOUND' }));

    db.prepare("UPDATE runs SET status = 'COMPLETED' WHERE id = 'run-1'").run();
    let failure: unknown;
    try {
      claimScheduler();
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(RuntimeLeaseError);
    expect(failure).toMatchObject({
      code: 'LEASE_STATUS_INELIGIBLE',
      targetKind: 'run',
      targetId: 'run-1',
    });
    expect((failure as RuntimeLeaseError).message).toBe(
      'runtime lease rejected: LEASE_STATUS_INELIGIBLE run:run-1',
    );
  });
});
