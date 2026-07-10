import { describe, it, expect } from 'vitest';

import { closeDb, openDb, type Db } from './db.js';
import { runMigrations } from './migrate.js';

const EXPECTED_TABLES = [
  'agents',
  'artifacts',
  'checkpoints',
  'cost_ticks',
  'costs',
  'events',
  'log_lines',
  'plans',
  'prd_runs',
  'prd_tasks',
  'projects',
  'rate_table',
  'runs',
  'tasks',
];

const EXPECTED_MIGRATIONS = [
  '001_initial',
  '002_prd_runs',
  '003_prd_tasks',
  '004_log_lines',
  '005_cost_ticks',
  '006_cost_task_attribution',
];

function listUserTables(db: Db): string[] {
  const rows = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as { name: string }[];
  return rows.map((r) => r.name);
}

describe('runMigrations', () => {
  it('applies all migrations on an empty :memory: db', () => {
    const db = openDb({ path: ':memory:' });
    const r = runMigrations(db);
    expect(r.applied).toEqual(EXPECTED_MIGRATIONS);
    expect(r.skipped).toEqual([]);

    const tables = listUserTables(db);
    for (const name of EXPECTED_TABLES) expect(tables).toContain(name);
    expect(tables).toContain('_migrations');
    closeDb(db);
  });

  it('is idempotent on re-run', () => {
    const db = openDb({ path: ':memory:' });
    runMigrations(db);
    const second = runMigrations(db);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual(EXPECTED_MIGRATIONS);
    closeDb(db);
  });

  it('records each applied migration in _migrations', () => {
    const db = openDb({ path: ':memory:' });
    runMigrations(db);
    const rows = db.prepare('SELECT name FROM _migrations ORDER BY name').all() as {
      name: string;
    }[];
    expect(rows.map((r) => r.name)).toEqual(EXPECTED_MIGRATIONS);
    closeDb(db);
  });
});
