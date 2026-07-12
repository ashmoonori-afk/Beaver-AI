// Foundation-level integration tests for the SQLite ledger.
// These exercise behaviors that only show up against a real on-disk
// database file — durability across reopen, multi-connection reads while
// one connection holds a write transaction, and migration idempotency
// on a persisted db.
//
// Hermetic via mkdtempSync; cleaned up in afterEach.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { closeDb, openDb, type Db } from './db.js';
import { runMigrations } from './migrate.js';

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-durability-'));
  dbPath = path.join(dir, 'beaver.db');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('durability', () => {
  it('inserted rows survive close + reopen (WAL)', () => {
    const a = openDb({ path: dbPath });
    runMigrations(a);
    a.exec(`
      INSERT INTO projects (id, name, root_path, created_at)
      VALUES ('p1', 'p', '/', '2026-04-27T00:00:00Z');
      INSERT INTO runs (id, project_id, goal, status, started_at)
      VALUES ('r1', 'p1', 'g', 'RUNNING', '2026-04-27T00:00:00Z');
    `);
    closeDb(a);

    const b = openDb({ path: dbPath });
    const projects = b.prepare('SELECT * FROM projects').all();
    const runs = b.prepare('SELECT * FROM runs').all();
    expect(projects).toHaveLength(1);
    expect(runs).toHaveLength(1);
    closeDb(b);
  });

  it('migrations are idempotent across reopen', () => {
    const a = openDb({ path: dbPath });
    const first = runMigrations(a);
    closeDb(a);

    const b = openDb({ path: dbPath });
    const second = runMigrations(b);
    closeDb(b);

    expect(first.applied).toEqual([
      '001_initial',
      '002_prd_runs',
      '003_prd_tasks',
      '004_log_lines',
      '005_cost_ticks',
      '006_cost_task_attribution',
      '007_remove_budget_columns',
      '008_workflow_runtime',
      '009_evidence_provenance',
      '010_hook_runtime',
      '011_fork_lineage',
      '012_terminal_event_guard',
    ]);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual([
      '001_initial',
      '002_prd_runs',
      '003_prd_tasks',
      '004_log_lines',
      '005_cost_ticks',
      '006_cost_task_attribution',
      '007_remove_budget_columns',
      '008_workflow_runtime',
      '009_evidence_provenance',
      '010_hook_runtime',
      '011_fork_lineage',
      '012_terminal_event_guard',
    ]);
  });

  it('preserves pinned workflow source and IR hashes across reopen', () => {
    const a = openDb({ path: dbPath });
    runMigrations(a);
    a.exec(`
      INSERT INTO projects (id, name, root_path, created_at)
        VALUES ('p1', 'p', '/', '2026-07-12T00:00:00Z');
      INSERT INTO workflow_definitions (id, project_id, name, created_at)
        VALUES ('wf1', 'p1', 'workflow', '2026-07-12T00:00:00Z');
      INSERT INTO workflow_versions
        (id, workflow_definition_id, version, source_kind, source_format,
         source_hash, source_body_utf8, api_version, compiler_version,
         adapter_id, adapter_version, normalized_draft_hash,
         policy_snapshot_hash, ir_version, ir_hash, ir_json, created_at)
        VALUES
        ('wfv1', 'wf1', 1, 'workflow', 'json', 'sha256:source',
         '{"apiVersion":"beaver.ai/v1"}', 'beaver.ai/v1',
         'beaver.workflow-compiler/1', 'beaver.workflow-source', 'beaver.ai/v1',
         'sha256:draft', 'sha256:policy', 'beaver.ir/v1',
         'sha256:ir', '{"irVersion":"beaver.ir/v1"}', '2026-07-12T00:00:00Z');
      INSERT INTO runs
        (id, project_id, goal, status, started_at, execution_id,
         workflow_version_id, ir_hash, runtime_schema_version)
        VALUES
        ('r1', 'p1', 'g', 'PENDING', '2026-07-12T00:00:00Z', 'exec1',
         'wfv1', 'sha256:ir', 'beaver.runtime/v1');
    `);
    closeDb(a);

    const b = openDb({ path: dbPath });
    expect(
      b
        .prepare(
          `SELECT source_hash, source_body_utf8, policy_snapshot_hash, ir_hash, ir_json
           FROM workflow_versions WHERE id = 'wfv1'`,
        )
        .get(),
    ).toEqual({
      source_hash: 'sha256:source',
      source_body_utf8: '{"apiVersion":"beaver.ai/v1"}',
      policy_snapshot_hash: 'sha256:policy',
      ir_hash: 'sha256:ir',
      ir_json: '{"irVersion":"beaver.ir/v1"}',
    });
    expect(
      b
        .prepare(
          'SELECT execution_id, workflow_version_id, ir_hash, runtime_schema_version FROM runs WHERE id = ?',
        )
        .get('r1'),
    ).toEqual({
      execution_id: 'exec1',
      workflow_version_id: 'wfv1',
      ir_hash: 'sha256:ir',
      runtime_schema_version: 'beaver.runtime/v1',
    });
    closeDb(b);
  });
});

describe('concurrent reads while one connection writes (WAL)', () => {
  let writer: Db;
  let reader1: Db;
  let reader2: Db;

  beforeEach(() => {
    writer = openDb({ path: dbPath });
    runMigrations(writer);
    writer.exec(`
      INSERT INTO projects (id, name, root_path, created_at)
      VALUES ('p1', 'p', '/', '2026-04-27T00:00:00Z');
    `);
    reader1 = openDb({ path: dbPath });
    reader2 = openDb({ path: dbPath });
  });

  afterEach(() => {
    closeDb(reader2);
    closeDb(reader1);
    closeDb(writer);
  });

  it('readers see the pre-transaction snapshot without SQLITE_BUSY', () => {
    writer.exec('BEGIN');
    writer.exec(
      `INSERT INTO projects (id, name, root_path, created_at)
       VALUES ('p2', 'p', '/', '2026-04-27T00:00:00Z')`,
    );

    // Both readers must succeed against an open write transaction. Under
    // the rollback-journal default they would block / SQLITE_BUSY; under
    // WAL they observe the last committed snapshot.
    const r1 = reader1.prepare('SELECT id FROM projects ORDER BY id').all();
    const r2 = reader2.prepare('SELECT id FROM projects ORDER BY id').all();

    expect(r1).toEqual([{ id: 'p1' }]);
    expect(r2).toEqual([{ id: 'p1' }]);

    writer.exec('COMMIT');

    const r1After = reader1.prepare('SELECT id FROM projects ORDER BY id').all();
    expect(r1After).toEqual([{ id: 'p1' }, { id: 'p2' }]);
  });
});
