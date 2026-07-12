import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, openDb, type Db } from '../workspace/db.js';
import { listEventsByRun } from '../workspace/dao/events.js';
import { runMigrations } from '../workspace/migrate.js';

import { appendWorkflowEvent } from './append.js';
import { listWorkflowEventsSince } from './follow.js';

let db: Db;

beforeEach(() => {
  db = openDb({ path: ':memory:' });
  runMigrations(db);
  db.exec(`
    INSERT INTO projects (id, name, root_path, created_at)
      VALUES ('p1', 'p', '/', '2026-07-12');
    INSERT INTO workflow_definitions (id, project_id, name, created_at)
      VALUES ('wf1', 'p1', 'workflow', '2026-07-12');
    INSERT INTO workflow_versions
      (id, workflow_definition_id, version, source_kind, source_format,
       source_hash, source_body_utf8, api_version, compiler_version,
       adapter_id, adapter_version, normalized_draft_hash,
       policy_snapshot_hash, ir_version, ir_hash, ir_json, created_at)
      VALUES
      ('workflow-version-1', 'wf1', 1, 'workflow', 'json', 'sha256:source', '{}',
       'beaver.ai/v1', 'beaver.workflow-compiler/1',
       'beaver.workflow-source', 'beaver.ai/v1', 'sha256:draft', 'sha256:policy',
       'beaver.ir/v1', 'sha256:ir', '{}', '2026-07-12');
    INSERT INTO runs
      (id, project_id, goal, status, started_at, execution_id,
       workflow_version_id, ir_hash, runtime_schema_version)
      VALUES
      ('r1', 'p1', 'g', 'RUNNING', '2026-07-12', 'execution-1',
       'workflow-version-1', 'sha256:ir', 'beaver.runtime/v1');
    INSERT INTO runs
      (id, project_id, goal, status, started_at, execution_id,
       workflow_version_id, ir_hash, runtime_schema_version)
      VALUES
      ('r2', 'p1', 'g2', 'RUNNING', '2026-07-12', 'execution-2',
       'workflow-version-1', 'sha256:ir', 'beaver.runtime/v1');
    INSERT INTO node_runs
      (id, run_id, workflow_version_id, node_key, node_index, kind,
       node_spec_hash, status, created_at)
      VALUES
      ('n1', 'r1', 'workflow-version-1', 'research', 0, 'llm',
       'sha256:node-1', 'RUNNING', '2026-07-12'),
      ('n2', 'r2', 'workflow-version-1', 'research', 0, 'llm',
       'sha256:node-2', 'RUNNING', '2026-07-12');
    INSERT INTO node_attempts
      (id, node_run_id, ordinal, idempotency_key, status, created_at)
      VALUES
      ('a1', 'n1', 1, 'attempt-key-1', 'RUNNING', '2026-07-12'),
      ('a2', 'n2', 1, 'attempt-key-2', 'RUNNING', '2026-07-12');
  `);
});

afterEach(() => closeDb(db));

function append() {
  return appendWorkflowEvent(
    db,
    {
      specVersion: 'beaver.event/v1',
      type: 'run.created',
      occurredAt: '2026-07-12T00:00:00.000Z',
      executionId: 'execution-1',
      runId: 'r1',
      workflowVersionId: 'workflow-version-1',
      irHash: 'sha256:ir',
      correlation: {},
      source: 'scheduler',
      payload: { goalDigest: 'sha256:goal' },
    },
    { project: () => undefined },
  );
}

describe('appendWorkflowEvent', () => {
  it('round-trips a typed event through the SQLite ledger', () => {
    const event = append();
    expect(event.id).toBeGreaterThan(0);
    expect(event.specVersion).toBe('beaver.event/v1');
    expect(event.payload).toEqual({ goalDigest: 'sha256:goal' });
    expect(listWorkflowEventsSince(db, 'r1', 0)).toEqual([event]);
  });

  it('enforces v1 event append-only semantics against raw SQL writers', () => {
    const event = append();
    expect(() =>
      db.prepare("UPDATE events SET source = 'tampered' WHERE id = ?").run(event.id),
    ).toThrow(/append-only/);
    expect(() => db.prepare('DELETE FROM events WHERE id = ?').run(event.id)).toThrow(
      /append-only/,
    );
    expect(listWorkflowEventsSince(db, 'r1', 0)).toEqual([event]);
  });

  it('rolls the event back when its projection write fails', () => {
    expect(() =>
      appendWorkflowEvent(
        db,
        {
          specVersion: 'beaver.event/v1',
          type: 'run.created',
          executionId: 'execution-1',
          runId: 'r1',
          workflowVersionId: 'workflow-version-1',
          irHash: 'sha256:ir',
          source: 'scheduler',
          payload: { goalDigest: 'sha256:goal' },
        },
        {
          project: () => {
            db.prepare("UPDATE runs SET status = 'BROKEN' WHERE id = 'r1'").run();
            throw new Error('projection fault');
          },
        },
      ),
    ).toThrow('projection fault');
    expect(listEventsByRun(db, 'r1')).toEqual([]);
    expect(db.prepare("SELECT status FROM runs WHERE id = 'r1'").get()).toEqual({
      status: 'RUNNING',
    });
  });

  it('does not let legacy rows break a typed follower cursor', () => {
    db.exec(`
      INSERT INTO events (
        run_id, ts, source, type, spec_version, execution_id, payload_json
      ) VALUES (
        'r1', '2026-07-12', 'legacy', 'legacy.event',
        'beaver.event/legacy-v0', 'r1', NULL
      );
    `);
    const event = append();
    expect(listWorkflowEventsSince(db, 'r1', 0).map((item) => item.id)).toEqual([event.id]);
  });

  it('scans past a full page of legacy events to reach later v1 events', () => {
    const insert = db.prepare(
      `INSERT INTO events (
         run_id, ts, source, type, spec_version, execution_id, payload_json
       ) VALUES ('r1', '2026-07-12', 'legacy', 'legacy.event',
                 'beaver.event/legacy-v0', 'r1', NULL)`,
    );
    db.exec('BEGIN');
    for (let index = 0; index < 101; index += 1) insert.run();
    db.exec('COMMIT');
    const event = append();
    expect(listWorkflowEventsSince(db, 'r1', 0, 1).map((item) => item.id)).toEqual([event.id]);
  });

  it('fails closed on an unknown persisted event spec version', () => {
    db.exec(`
      INSERT INTO events (
        run_id, ts, source, type, spec_version, execution_id, payload_json
      ) VALUES (
        'r1', '2026-07-12', 'future', 'future.event',
        'beaver.event/v999', 'r1', NULL
      );
    `);
    expect(() => listWorkflowEventsSince(db, 'r1', 0)).toThrow(/unsupported event spec/);
  });

  it('binds node and attempt identities to the same run and workflow', () => {
    const valid = {
      specVersion: 'beaver.event/v1' as const,
      type: 'attempt.started' as const,
      executionId: 'execution-1',
      runId: 'r1',
      workflowVersionId: 'workflow-version-1',
      irHash: 'sha256:ir',
      node: { logicalKey: 'research', nodeRunId: 'n1', attemptId: 'a1', ordinal: 1 },
      correlation: {},
      source: 'scheduler',
      payload: {},
    };
    expect(appendWorkflowEvent(db, valid, { project: () => undefined }).node?.attemptId).toBe('a1');
    expect(() =>
      appendWorkflowEvent(
        db,
        { ...valid, node: { ...valid.node, logicalKey: 'wrong' } },
        { project: () => undefined },
      ),
    ).toThrow(/node identity mismatch/);
    expect(() =>
      appendWorkflowEvent(
        db,
        { ...valid, node: { ...valid.node, attemptId: 'a2' } },
        { project: () => undefined },
      ),
    ).toThrow(/attempt identity mismatch/);
  });

  it('rejects causation links from a different execution', () => {
    const foreignCause = appendWorkflowEvent(
      db,
      {
        specVersion: 'beaver.event/v1',
        type: 'run.created',
        executionId: 'execution-2',
        runId: 'r2',
        workflowVersionId: 'workflow-version-1',
        irHash: 'sha256:ir',
        correlation: {},
        source: 'scheduler',
        payload: { goalDigest: 'sha256:goal-2' },
      },
      { project: () => undefined },
    );
    expect(() =>
      appendWorkflowEvent(
        db,
        {
          specVersion: 'beaver.event/v1',
          type: 'run.state.changed',
          executionId: 'execution-1',
          runId: 'r1',
          workflowVersionId: 'workflow-version-1',
          irHash: 'sha256:ir',
          correlation: { causationEventId: foreignCause.id },
          source: 'scheduler',
          payload: { from: 'PENDING', to: 'RUNNING' },
        },
        { project: () => undefined },
      ),
    ).toThrow(/causation identity mismatch/);
  });

  it('rejects an event whose type-specific payload is incomplete', () => {
    expect(() =>
      appendWorkflowEvent(
        db,
        {
          specVersion: 'beaver.event/v1',
          type: 'run.created',
          executionId: 'execution-1',
          runId: 'r1',
          workflowVersionId: 'workflow-version-1',
          irHash: 'sha256:ir',
          correlation: {},
          source: 'scheduler',
          payload: {},
        },
        { project: () => undefined },
      ),
    ).toThrow(/goalDigest/);
  });
});
