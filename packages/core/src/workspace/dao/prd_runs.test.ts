import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, openDb, type Db } from '../db.js';
import { runMigrations } from '../migrate.js';

import { getPrdRunById, insertPrdRun, listPrdRunsByRunId } from './prd_runs.js';

let db: Db;

beforeEach(() => {
  db = openDb({ path: ':memory:' });
  runMigrations(db);
  db.exec(
    "INSERT INTO projects (id, name, root_path, created_at) VALUES ('p1', 'p', '/', '2026-04-29T00:00:00Z')",
  );
  db.exec(
    "INSERT INTO runs (id, project_id, goal, status, started_at, budget_usd) VALUES ('r1', 'p1', 'g', 'INITIALIZED', '2026-04-29T00:00:00Z', 20)",
  );
});

afterEach(() => {
  closeDb(db);
});

describe('prd_runs DAO', () => {
  it('inserts a row and reads it back', () => {
    const inserted = insertPrdRun(db, {
      id: 'prd-1',
      run_id: 'r1',
      frozen_at: '2026-04-29T00:01:00Z',
      prd_path: '/tmp/.beaver/prd.md',
      prompt_path: '/tmp/.beaver/PROMPT.md',
    });
    expect(inserted.id).toBe('prd-1');
    expect(inserted.run_id).toBe('r1');
    expect(getPrdRunById(db, 'prd-1')).toEqual(inserted);
  });

  it('lists rows by run_id in frozen_at order', () => {
    insertPrdRun(db, {
      id: 'prd-2',
      run_id: 'r1',
      frozen_at: '2026-04-29T00:02:00Z',
      prd_path: '/tmp/2/prd.md',
      prompt_path: '/tmp/2/PROMPT.md',
    });
    insertPrdRun(db, {
      id: 'prd-1',
      run_id: 'r1',
      frozen_at: '2026-04-29T00:01:00Z',
      prd_path: '/tmp/1/prd.md',
      prompt_path: '/tmp/1/PROMPT.md',
    });
    const rows = listPrdRunsByRunId(db, 'r1');
    expect(rows.map((r) => r.id)).toEqual(['prd-1', 'prd-2']);
  });

  it('throws on duplicate primary key', () => {
    insertPrdRun(db, {
      id: 'prd-x',
      run_id: 'r1',
      frozen_at: '2026-04-29T00:00:00Z',
      prd_path: 'a',
      prompt_path: 'b',
    });
    expect(() =>
      insertPrdRun(db, {
        id: 'prd-x',
        run_id: 'r1',
        frozen_at: '2026-04-29T00:00:00Z',
        prd_path: 'c',
        prompt_path: 'd',
      }),
    ).toThrow();
  });

  it('returns null for unknown id', () => {
    expect(getPrdRunById(db, 'nope')).toBeNull();
  });
});
