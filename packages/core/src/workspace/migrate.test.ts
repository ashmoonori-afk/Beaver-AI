import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
  '007_remove_budget_columns',
];

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');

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

  it('removes spend-limit columns while preserving spent rollups', () => {
    const db = openDb({ path: ':memory:' });
    runMigrations(db);

    for (const table of ['runs', 'tasks', 'agents']) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      expect(columns.map((column) => column.name)).not.toContain('budget_usd');
      expect(columns.map((column) => column.name)).toContain('spent_usd');
    }
    closeDb(db);
  });

  it('upgrades an existing 006 database without losing rows or cost attribution', () => {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-migrations-006-'));
    const db = openDb({ path: ':memory:' });
    try {
      for (const name of EXPECTED_MIGRATIONS.slice(0, -1)) {
        fs.copyFileSync(
          path.join(MIGRATIONS_DIR, `${name}.sql`),
          path.join(legacyDir, `${name}.sql`),
        );
      }
      runMigrations(db, legacyDir);
      db.exec(`
        INSERT INTO projects (id, name, root_path, created_at)
          VALUES ('p1', 'p', '/', '2026-07-11');
        INSERT INTO runs
          (id, project_id, goal, status, started_at, budget_usd, spent_usd)
          VALUES ('r1', 'p1', 'g', 'RUNNING', '2026-07-11', 20, 1.25);
        INSERT INTO tasks
          (id, run_id, role, status, budget_usd, spent_usd)
          VALUES ('t1', 'r1', 'coder', 'RUNNING', 5, 0.75);
        INSERT INTO agents
          (id, task_id, provider, worktree_path, branch, status, budget_usd, spent_usd)
          VALUES ('a1', 't1', 'codex', '/wt', 'beaver/a1', 'RUNNING', 2, 0.5);
        INSERT INTO costs
          (run_id, task_id, agent_id, provider, tokens_in, tokens_out, usd, model, ts)
          VALUES ('r1', 't1', 'a1', 'codex', 10, 5, 0.5, 'codex', '2026-07-11');
      `);

      const upgraded = runMigrations(db, MIGRATIONS_DIR);
      expect(upgraded.applied).toEqual(['007_remove_budget_columns']);
      expect(upgraded.skipped).toEqual(EXPECTED_MIGRATIONS.slice(0, -1));

      expect(db.prepare("SELECT spent_usd FROM runs WHERE id = 'r1'").get()).toEqual({
        spent_usd: 1.25,
      });
      expect(db.prepare("SELECT spent_usd FROM tasks WHERE id = 't1'").get()).toEqual({
        spent_usd: 0.75,
      });
      expect(db.prepare("SELECT spent_usd FROM agents WHERE id = 'a1'").get()).toEqual({
        spent_usd: 0.5,
      });
      expect(db.prepare('SELECT task_id, agent_id, usd FROM costs').get()).toEqual({
        task_id: 't1',
        agent_id: 'a1',
        usd: 0.5,
      });

      const second = runMigrations(db, MIGRATIONS_DIR);
      expect(second.applied).toEqual([]);
      expect(second.skipped).toEqual(EXPECTED_MIGRATIONS);
    } finally {
      closeDb(db);
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  });
});
