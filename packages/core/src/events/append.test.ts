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
       policy_snapshot_hash, ir_version, ir_hash, ir_json, created_at)
      VALUES
      ('workflow-version-1', 'wf1', 1, 'workflow', 'json', 'sha256:source', '{}',
       'beaver.ai/v1', 'beaver.workflow-compiler/1', 'sha256:policy',
       'beaver.ir/v1', 'sha256:ir', '{}', '2026-07-12');
    INSERT INTO runs
      (id, project_id, goal, status, started_at, execution_id,
       workflow_version_id, ir_hash, runtime_schema_version)
      VALUES
      ('r1', 'p1', 'g', 'RUNNING', '2026-07-12', 'execution-1',
       'workflow-version-1', 'sha256:ir', 'beaver.runtime/v1');
  `);
});

afterEach(() => closeDb(db));

function append() {
  return appendWorkflowEvent(db, {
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
  });
}

describe('appendWorkflowEvent', () => {
  it('round-trips a typed event through the SQLite ledger', () => {
    const event = append();
    expect(event.id).toBeGreaterThan(0);
    expect(event.specVersion).toBe('beaver.event/v1');
    expect(event.payload).toEqual({ goalDigest: 'sha256:goal' });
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
          payload: {},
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
});
