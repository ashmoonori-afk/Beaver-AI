import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { getAgent } from './dao/agents.js';
import { getCheckpoint } from './dao/checkpoints.js';
import { listCostsByRun } from './dao/costs.js';
import { listEventsByRun } from './dao/events.js';
import { getPrdRunById } from './dao/prd_runs.js';
import { getPrdTaskById } from './dao/prd_tasks.js';
import { getRun } from './dao/runs.js';
import { getTask } from './dao/tasks.js';
import { closeDb, openDb, type Db } from './db.js';
import { runMigrations } from './migrate.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.join(HERE, 'fixtures', 'v7-legacy-workspace.sql');
const MIGRATIONS_DIR = path.join(HERE, 'migrations');
const LEGACY_MIGRATIONS = [
  '001_initial',
  '002_prd_runs',
  '003_prd_tasks',
  '004_log_lines',
  '005_cost_ticks',
  '006_cost_task_attribution',
  '007_remove_budget_columns',
];
const FROZEN_FIXTURE_BYTES = 8_751;
const FROZEN_FIXTURE_SHA256 = '0f49c91ae7077aa3744d37d272ebc34080a35233d6b9e92990cb3c3a08223f82';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function currentMigrationNames(): string[] {
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith('.sql'))
    .sort()
    .map((file) => path.basename(file, '.sql'));
}

function migrationMarkers(db: Db): string[] {
  return (
    db.prepare('SELECT name FROM _migrations ORDER BY name').all() as Array<{ name: string }>
  ).map((row) => row.name);
}

function columnNames(db: Db, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
    (column) => column.name,
  );
}

function assertLegacyRowsRemainQueryable(db: Db): void {
  expect(getRun(db, 'run-legacy')).toMatchObject({
    id: 'run-legacy',
    execution_id: 'run-legacy',
    workflow_version_id: null,
    ir_hash: null,
    runtime_schema_version: 'legacy/v7',
    lease_epoch: 0,
    spent_usd: 1.375,
  });
  expect(getTask(db, 'task-legacy')).toMatchObject({
    role: 'coder',
    status: 'RUNNING',
    spent_usd: 1.125,
  });
  expect(getAgent(db, 'agent-legacy')).toMatchObject({
    task_id: 'task-legacy',
    provider: 'claude',
    spent_usd: 0.875,
  });
  expect(listCostsByRun(db, 'run-legacy')).toEqual([
    expect.objectContaining({
      id: 17,
      task_id: 'task-legacy',
      agent_id: 'agent-legacy',
      tokens_in: 1_200,
      tokens_out: 350,
      usd: 0.875,
    }),
  ]);
  expect(listEventsByRun(db, 'run-legacy')).toEqual([
    expect.objectContaining({
      id: 41,
      spec_version: 'beaver.event/legacy-v0',
      execution_id: 'run-legacy',
      workflow_version_id: null,
      ir_hash: null,
      node_run_id: null,
      attempt_id: null,
      causation_event_id: null,
    }),
  ]);
  expect(getCheckpoint(db, 'checkpoint-open')).toMatchObject({
    lifecycle_state: 'OPEN',
    runtime_schema_version: 'legacy/v7',
    owner_kind: 'run',
    owner_id: 'run-legacy',
    generation: 1,
    payload_digest: 'legacy:checkpoint-open',
    prompt_hash: 'legacy:checkpoint-open',
    allowed_responses_json: '{"kind":"legacy"}',
  });
  expect(getCheckpoint(db, 'checkpoint-decided')).toMatchObject({
    lifecycle_state: 'DECIDED',
    runtime_schema_version: 'legacy/v7',
    owner_kind: 'run',
    owner_id: 'run-legacy',
    generation: 2,
    response: 'approve',
  });
  expect(getPrdRunById(db, 'prd-run-legacy')).toMatchObject({
    run_id: 'run-legacy',
    prd_path: '/srv/beaver/legacy/.beaver/prd.md',
  });
  expect(getPrdTaskById(db, 'prd-task-legacy')).toMatchObject({
    run_id: 'run-legacy',
    text: 'Keep legacy data queryable after upgrade',
    status: 'running',
    attempt_count: 1,
  });
}

describe('frozen v7 workspace migration', () => {
  it('pins the independent fixture bytes and digest', () => {
    const fixture = fs.readFileSync(FIXTURE_PATH);

    expect(fixture.byteLength).toBe(FROZEN_FIXTURE_BYTES);
    expect(createHash('sha256').update(fixture).digest('hex')).toBe(FROZEN_FIXTURE_SHA256);
  });

  it('forward-applies v8, preserves legacy reads, and retries idempotently after reopen', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-frozen-v7-'));
    temporaryDirectories.push(directory);
    const databasePath = path.join(directory, 'workspace.db');
    const fixtureSql = fs.readFileSync(FIXTURE_PATH, 'utf8');
    const allMigrations = currentMigrationNames();
    const forwardMigrations = allMigrations.filter((name) => !LEGACY_MIGRATIONS.includes(name));
    let db: Db | null = openDb({ path: databasePath });

    try {
      db.exec(fixtureSql);
      expect(migrationMarkers(db)).toEqual(LEGACY_MIGRATIONS);
      expect(columnNames(db, 'runs')).toEqual([
        'id',
        'project_id',
        'goal',
        'status',
        'started_at',
        'ended_at',
        'spent_usd',
      ]);
      expect(columnNames(db, 'tasks')).not.toContain('budget_usd');
      expect(columnNames(db, 'agents')).not.toContain('budget_usd');
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

      closeDb(db);
      db = openDb({ path: databasePath });

      const upgraded = runMigrations(db, MIGRATIONS_DIR);
      expect(forwardMigrations).toContain('008_workflow_runtime');
      expect(upgraded).toEqual({
        applied: forwardMigrations,
        skipped: LEGACY_MIGRATIONS,
      });
      expect(columnNames(db, 'runs')).toEqual(
        expect.arrayContaining([
          'execution_id',
          'workflow_version_id',
          'ir_hash',
          'runtime_schema_version',
        ]),
      );
      assertLegacyRowsRemainQueryable(db);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

      closeDb(db);
      db = openDb({ path: databasePath });

      const retried = runMigrations(db, MIGRATIONS_DIR);
      expect(retried).toEqual({ applied: [], skipped: allMigrations });
      expect(migrationMarkers(db)).toEqual(allMigrations);
      assertLegacyRowsRemainQueryable(db);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      if (db !== null) closeDb(db);
    }
  });
});
