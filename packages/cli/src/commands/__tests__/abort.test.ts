import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  closeDb,
  getRun,
  insertProject,
  insertRun,
  listEventsByType,
  openDb,
  runMigrations,
} from '@beaver-ai/core';

import { setColorOverride } from '../../render/colors.js';
import {
  ABORT_LOCAL_TTY_REQUIRED,
  ABORT_RUNTIME_UNSUPPORTED,
  runAbort,
  type AbortHost,
} from '../abort.js';

const T0 = '2026-07-13T00:00:00.000Z';
const T1 = '2026-07-13T00:00:01.000Z';
const T2 = '2026-07-13T00:00:02.000Z';

let tmpDir: string;
let origCwd: string;
let origDbEnv: string | undefined;

beforeEach(() => {
  setColorOverride(false);
  origCwd = process.cwd();
  origDbEnv = process.env['BEAVER_DB'];
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-cli-abt-'));
  process.chdir(tmpDir);
  fs.mkdirSync(path.join(tmpDir, '.beaver'));
  process.env['BEAVER_DB'] = path.join(tmpDir, '.beaver', 'beaver.db');
  const db = openDb({ path: process.env['BEAVER_DB']! });
  runMigrations(db);
  insertProject(db, {
    id: 'p-1',
    name: 'p',
    root_path: tmpDir,
    created_at: T0,
  });
  insertRun(db, {
    id: 'r-1',
    project_id: 'p-1',
    goal: 'g',
    status: 'RUNNING',
    started_at: T0,
  });
  closeDb(db);
});

afterEach(() => {
  process.chdir(origCwd);
  if (origDbEnv === undefined) delete process.env['BEAVER_DB'];
  else process.env['BEAVER_DB'] = origDbEnv;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function ttyHost(now = T1): AbortHost {
  return {
    isTty: () => true,
    identity: () => ({
      platform: 'darwin',
      hostname: 'private-hostname',
      userId: 'user:private-operator',
    }),
    now: () => new Date(now),
  };
}

function promoteToRuntime(status = 'RUNNING'): void {
  const db = openDb({ path: process.env['BEAVER_DB']! });
  db.exec(`
    INSERT INTO workflow_definitions (id, project_id, name, created_at)
      VALUES ('workflow-1', 'p-1', 'workflow', '${T0}');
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
    UPDATE runs
    SET status = '${status}', execution_id = 'execution-1',
        workflow_version_id = 'workflow-version-1', ir_hash = 'sha256:ir',
        runtime_schema_version = 'beaver.runtime/v1'
    WHERE id = 'r-1';
  `);
  closeDb(db);
}

describe('runAbort', () => {
  it('commits one stable cancellation request and returns 3 while recovery is pending', async () => {
    promoteToRuntime();
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await expect(runAbort(['r-1'], { host: ttyHost(T1) })).resolves.toBe(3);
    await expect(runAbort(['r-1'], { host: ttyHost(T2) })).resolves.toBe(3);

    const db = openDb({ path: process.env['BEAVER_DB']! });
    const run = getRun(db, 'r-1');
    const events = listEventsByType(db, 'r-1', 'run.cancellation.requested');
    closeDb(db);
    expect(run).toMatchObject({
      status: 'CANCEL_REQUESTED',
      cancellation_requested_at: T1,
      cancellation_reason: 'cli.abort.requested',
    });
    expect(events).toHaveLength(1);
    expect(run?.cancellation_requested_by).toContain('"authenticationMethod":"local-tty"');
    const persisted = JSON.stringify({ run, events });
    expect(persisted).not.toContain('private-hostname');
    expect(persisted).not.toContain('private-operator');
    expect(output.mock.calls.map((call) => String(call[0])).join('')).toContain(
      'recovery has not terminalized',
    );
    output.mockRestore();
  });

  it('fails closed for a legacy run without changing its state', async () => {
    const error = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await expect(runAbort(['r-1'], { host: ttyHost() })).resolves.toBe(2);
    const db = openDb({ path: process.env['BEAVER_DB']! });
    const run = getRun(db, 'r-1');
    closeDb(db);
    expect(run?.status).toBe('RUNNING');
    expect(error.mock.calls.map((call) => String(call[0])).join('')).toContain(
      ABORT_RUNTIME_UNSUPPORTED,
    );
    error.mockRestore();
  });

  it('does not forge a local-tty actor for a non-TTY runtime caller', async () => {
    promoteToRuntime();
    const error = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const host = { ...ttyHost(), isTty: () => false };
    await expect(runAbort(['r-1'], { host })).resolves.toBe(2);
    const db = openDb({ path: process.env['BEAVER_DB']! });
    const run = getRun(db, 'r-1');
    const events = listEventsByType(db, 'r-1', 'run.cancellation.requested');
    closeDb(db);
    expect(run?.status).toBe('RUNNING');
    expect(events).toEqual([]);
    expect(error.mock.calls.map((call) => String(call[0])).join('')).toContain(
      ABORT_LOCAL_TTY_REQUIRED,
    );
    error.mockRestore();
  });

  it('returns zero without a cancellation write for an already-terminal runtime run', async () => {
    promoteToRuntime('COMPLETED');
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await expect(runAbort(['r-1'], { host: ttyHost() })).resolves.toBe(0);
    const db = openDb({ path: process.env['BEAVER_DB']! });
    expect(listEventsByType(db, 'r-1', 'run.cancellation.requested')).toEqual([]);
    closeDb(db);
    output.mockRestore();
  });

  it('returns 1 for an unknown run id', async () => {
    const error = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await expect(runAbort(['nope'], { host: ttyHost() })).resolves.toBe(1);
    error.mockRestore();
  });
});
