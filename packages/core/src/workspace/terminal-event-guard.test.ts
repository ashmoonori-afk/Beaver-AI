import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { closeDb, openDb, type Db } from './db.js';
import { runMigrations } from './migrate.js';

const T0 = '2026-07-13T00:00:00.000Z';
const MIGRATIONS_DIR = fileURLToPath(new URL('./migrations', import.meta.url));
const opened: Db[] = [];
const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const db of opened.splice(0)) closeDb(db);
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function freshDb(migrationsDir = MIGRATIONS_DIR): Db {
  const db = openDb({ path: ':memory:' });
  opened.push(db);
  runMigrations(db, migrationsDir);
  return db;
}

function seedRuntimeRun(db: Db): void {
  db.prepare(
    `INSERT INTO projects (id, name, root_path, created_at)
     VALUES ('project-1', 'project', '/repo', ?)`,
  ).run(T0);
  db.prepare(
    `INSERT INTO workflow_definitions (id, project_id, name, created_at)
     VALUES ('workflow-1', 'project-1', 'terminal-guard', ?)`,
  ).run(T0);
  db.prepare(
    `INSERT INTO workflow_versions
      (id, workflow_definition_id, version, source_kind, source_format,
       source_hash, source_body_utf8, api_version, compiler_version,
       adapter_id, adapter_version, normalized_draft_hash,
       policy_snapshot_hash, ir_version, ir_hash, ir_json, created_at)
     VALUES ('workflow-version-1', 'workflow-1', 1, 'workflow', 'json',
             'source-hash', '{}', 'beaver.ai/v1', 'compiler/1',
             'adapter', 'adapter/1', 'draft-hash', 'policy-hash',
             'beaver.ir/v1', 'ir-hash', '{}', ?)`,
  ).run(T0);
  db.prepare(
    `INSERT INTO runs
      (id, project_id, goal, status, started_at, execution_id,
       workflow_version_id, ir_hash, runtime_schema_version)
     VALUES ('run-1', 'project-1', 'goal', 'RUNNING', ?, 'execution-1',
             'workflow-version-1', 'ir-hash', 'beaver.runtime/v1')`,
  ).run(T0);
}

function insertTerminalEvent(db: Db, state: 'COMPLETED' | 'FAILED' | 'ABORTED'): void {
  db.prepare(
    `INSERT INTO events
      (run_id, ts, source, type, payload_json, spec_version,
       execution_id, workflow_version_id, ir_hash)
     VALUES ('run-1', ?, 'test', 'run.terminal', ?, 'beaver.event/v1',
             'execution-1', 'workflow-version-1', 'ir-hash')`,
  ).run(
    T0,
    JSON.stringify({
      correlation: {},
      payload: { state },
    }),
  );
}

describe('terminal event stream database guard', () => {
  it('rejects every typed or legacy event after run.terminal', () => {
    const db = freshDb();
    seedRuntimeRun(db);
    insertTerminalEvent(db, 'FAILED');

    expect(() =>
      db
        .prepare(
          `INSERT INTO events
            (run_id, ts, source, type, payload_json, spec_version,
             execution_id, workflow_version_id, ir_hash)
           VALUES ('run-1', ?, 'test', 'run.state.changed', ?, 'beaver.event/v1',
                   'execution-1', 'workflow-version-1', 'ir-hash')`,
        )
        .run(T0, JSON.stringify({ correlation: {}, payload: {} })),
    ).toThrowError(/run\.terminal permanently closes the event stream/);
    expect(() =>
      db
        .prepare(
          `INSERT INTO events (run_id, ts, source, type, payload_json)
           VALUES ('run-1', ?, 'legacy-writer', 'legacy.after-terminal', '{}')`,
        )
        .run(T0),
    ).toThrowError(/run\.terminal permanently closes the event stream/);
    expect(db.prepare("SELECT COUNT(*) AS count FROM events WHERE run_id = 'run-1'").get()).toEqual(
      {
        count: 1,
      },
    );
  });

  it('retains a partial unique invariant even if the close-stream trigger is absent', () => {
    const db = freshDb();
    seedRuntimeRun(db);
    insertTerminalEvent(db, 'FAILED');
    db.exec('DROP TRIGGER events_after_v1_terminal_forbidden');

    expect(() => insertTerminalEvent(db, 'FAILED')).toThrowError(/UNIQUE constraint failed/);
    expect(
      db
        .prepare(
          `SELECT COUNT(*) AS count FROM events
           WHERE run_id = 'run-1' AND spec_version = 'beaver.event/v1'
             AND type = 'run.terminal'`,
        )
        .get(),
    ).toEqual({ count: 1 });
  });

  it('rolls back 012 when pre-existing history contains an event after terminal', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-terminal-guard-'));
    temporaryDirectories.push(directory);
    for (const filename of fs.readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith('.sql'))) {
      const prefix = Number.parseInt(filename.slice(0, 3), 10);
      if (prefix <= 11)
        fs.copyFileSync(path.join(MIGRATIONS_DIR, filename), path.join(directory, filename));
    }
    const db = freshDb(directory);
    seedRuntimeRun(db);
    insertTerminalEvent(db, 'FAILED');
    db.prepare(
      `INSERT INTO events (run_id, ts, source, type, payload_json)
       VALUES ('run-1', ?, 'legacy-writer', 'legacy.after-terminal', '{}')`,
    ).run(T0);
    fs.copyFileSync(
      path.join(MIGRATIONS_DIR, '012_terminal_event_guard.sql'),
      path.join(directory, '012_terminal_event_guard.sql'),
    );

    expect(() => runMigrations(db, directory)).toThrowError(/CHECK constraint failed/);
    expect(
      db.prepare("SELECT name FROM _migrations WHERE name = '012_terminal_event_guard'").get(),
    ).toBeUndefined();
    expect(
      db
        .prepare(
          `SELECT name FROM sqlite_master
           WHERE type = 'trigger' AND name = 'events_after_v1_terminal_forbidden'`,
        )
        .get(),
    ).toBeUndefined();
    expect(
      db
        .prepare(
          `SELECT name FROM sqlite_master
           WHERE type = 'index' AND name = 'events_v1_one_terminal_per_run_idx'`,
        )
        .get(),
    ).toBeUndefined();
  });
});
