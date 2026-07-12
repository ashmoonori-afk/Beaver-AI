import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, openDb, type Db } from '../db.js';
import { runMigrations } from '../migrate.js';

import {
  getRun,
  insertRun,
  insertRuntimeRun,
  listRunsByProject,
  updateRunStatus,
  type InsertRunInput,
} from './runs.js';

let db: Db;

const baseInput: InsertRunInput = {
  id: 'r1',
  project_id: 'p1',
  goal: 'goal',
  status: 'RUNNING',
  started_at: '2026-04-27T00:00:00Z',
};

beforeEach(() => {
  db = openDb({ path: ':memory:' });
  runMigrations(db);
  // Satisfy FK without importing the projects DAO (owned by another agent).
  db.exec(
    "INSERT INTO projects (id, name, root_path, created_at) VALUES ('p1', 'p', '/tmp', '2026-04-27T00:00:00Z')",
  );
  db.exec(
    "INSERT INTO projects (id, name, root_path, created_at) VALUES ('p2', 'p', '/tmp', '2026-04-27T00:00:00Z')",
  );
});

afterEach(() => closeDb(db));

describe('runs DAO', () => {
  it('insert + get round-trip applies defaults', () => {
    const row = insertRun(db, baseInput);
    expect(row.spent_usd).toBe(0);
    expect(row.ended_at).toBeNull();
    expect(row.id).toBe('r1');
    expect(getRun(db, 'r1')).toEqual(row);
  });

  it('get returns null for unknown id', () => {
    expect(getRun(db, 'missing')).toBeNull();
  });

  it('updateRunStatus changes the row', () => {
    insertRun(db, baseInput);
    updateRunStatus(db, 'r1', 'DONE');
    expect(getRun(db, 'r1')?.status).toBe('DONE');
  });

  it('sets ended_at for terminal states and clears it when resumed', () => {
    insertRun(db, baseInput);
    updateRunStatus(db, 'r1', 'FAILED');
    expect(getRun(db, 'r1')?.ended_at).not.toBeNull();
    updateRunStatus(db, 'r1', 'RUNNING');
    expect(getRun(db, 'r1')?.ended_at).toBeNull();
  });

  it('rejects insert with unknown project_id (FK)', () => {
    expect(() => insertRun(db, { ...baseInput, project_id: 'ghost' })).toThrow();
  });

  it('creates a fully pinned v1 run and keeps its runtime identity immutable', () => {
    db.exec(`
      INSERT INTO workflow_definitions (id, project_id, name, created_at)
        VALUES ('wf1', 'p1', 'workflow', '2026-04-27');
      INSERT INTO workflow_versions
        (id, workflow_definition_id, version, source_kind, source_format,
         source_hash, source_body_utf8, api_version, compiler_version,
         adapter_id, adapter_version, normalized_draft_hash,
         policy_snapshot_hash, ir_version, ir_hash, ir_json, created_at)
        VALUES
        ('wfv1', 'wf1', 1, 'workflow', 'json', 'sha256:source', '{}',
         'beaver.ai/v1', 'beaver.workflow-compiler/1',
         'beaver.workflow-source', 'beaver.ai/v1', 'sha256:draft', 'sha256:policy',
         'beaver.ir/v1', 'sha256:ir', '{}', '2026-04-27');
    `);
    const row = insertRuntimeRun(db, {
      ...baseInput,
      status: 'PENDING',
      execution_id: 'execution-1',
      workflow_version_id: 'wfv1',
      ir_hash: 'sha256:ir',
    });
    expect(row).toMatchObject({
      execution_id: 'execution-1',
      workflow_version_id: 'wfv1',
      ir_hash: 'sha256:ir',
      runtime_schema_version: 'beaver.runtime/v1',
    });
    expect(() =>
      db.prepare("UPDATE runs SET execution_id = 'other' WHERE id = 'r1'").run(),
    ).toThrow(/identity is immutable/);
  });

  it('listRunsByProject returns only that project rows ordered by started_at', () => {
    insertRun(db, { ...baseInput, id: 'r1', started_at: '2026-04-27T00:00:01Z' });
    insertRun(db, { ...baseInput, id: 'r2', started_at: '2026-04-27T00:00:00Z' });
    insertRun(db, { ...baseInput, id: 'r3', project_id: 'p2' });
    const list = listRunsByProject(db, 'p1');
    expect(list.map((r) => r.id)).toEqual(['r2', 'r1']);
  });
});
