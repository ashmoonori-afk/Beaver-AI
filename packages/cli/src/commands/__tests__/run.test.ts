// Lighter-weight tests for `beaver run`: verifies the terminal-only flag
// policy, missing goal handling, and the one-active-run rule against a
// pre-seeded ledger. The full E2E (which actually spawns the orchestrator)
// is exercised by beaver-ai/api.test.ts; replicating it here would re-test
// the library, not the CLI surface.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  closeDb,
  getRun,
  insertProject,
  insertRun,
  openDb,
  projectIdForRoot,
  runMigrations,
} from '@beaver-ai/core';

import { setColorOverride } from '../../render/colors.js';
import { runRun } from '../run.js';

const beaverMock = vi.hoisted(() => ({
  constructorOptions: [] as unknown[],
  run: vi.fn(),
}));

vi.mock('beaver-ai', () => ({
  Beaver: class {
    constructor(options: unknown) {
      beaverMock.constructorOptions.push(options);
    }

    run(request: unknown): unknown {
      return beaverMock.run(request);
    }
  },
}));

let tmpDir: string;
let origCwd: string;
let origDbEnv: string | undefined;
let origIsTty: PropertyDescriptor | undefined;

beforeEach(() => {
  setColorOverride(false);
  origCwd = process.cwd();
  origDbEnv = process.env['BEAVER_DB'];
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-cli-run-'));
  process.chdir(tmpDir);
  fs.mkdirSync(path.join(tmpDir, '.beaver'));
  process.env['BEAVER_DB'] = path.join(tmpDir, '.beaver', 'beaver.db');
  origIsTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: false });
  beaverMock.constructorOptions.length = 0;
  beaverMock.run.mockReset().mockResolvedValue({
    runId: 'r-new',
    provider: 'claude-code',
    finalState: 'COMPLETED',
    routes: [],
  });
});

afterEach(() => {
  process.chdir(origCwd);
  if (origDbEnv === undefined) delete process.env['BEAVER_DB'];
  else process.env['BEAVER_DB'] = origDbEnv;
  if (origIsTty) Object.defineProperty(process.stdin, 'isTTY', origIsTty);
  else delete (process.stdin as { isTTY?: boolean }).isTTY;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('runRun', () => {
  it('rejects the removed --server flag with code 2', async () => {
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const code = await runRun(['--server', 'do something']);
    expect(code).toBe(2);
    const all = errSpy.mock.calls.map((c) => String(c[0])).join('');
    expect(all).toMatch(/unknown option '--server'/);
    errSpy.mockRestore();
  });

  it('missing goal exits with code 2', async () => {
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const code = await runRun([]);
    expect(code).toBe(2);
    errSpy.mockRestore();
  });

  it('rejects an invalid provider before starting a run', async () => {
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await expect(runRun(['--provider', 'unknown', 'goal'])).resolves.toBe(2);
    const all = errSpy.mock.calls.map((call) => String(call[0])).join('');
    expect(all).toContain('unsupported provider');
    errSpy.mockRestore();
  });

  it('requires both non-interactive approval flags when stdin has no TTY', async () => {
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    await expect(runRun(['--auto-approve', 'goal'])).resolves.toBe(2);
    await expect(runRun(['--approve-model-routes', 'goal'])).resolves.toBe(2);

    const all = errSpy.mock.calls.map((call) => String(call[0])).join('');
    expect(all).toContain(
      'non-interactive execution requires both --auto-approve and --approve-model-routes',
    );
    expect(beaverMock.run).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it('keeps model-route approval separate from generic checkpoint auto-approval', async () => {
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await expect(
      runRun(['--auto-approve', '--approve-model-routes', 'ship the change']),
    ).resolves.toBe(0);

    expect(beaverMock.constructorOptions.at(-1)).toMatchObject({
      autoApproveFinalReview: true,
      autoApproveModelRoutes: true,
    });
    expect(beaverMock.run).toHaveBeenCalledWith(
      expect.objectContaining({ goal: 'ship the change' }),
    );
    output.mockRestore();
  });

  it('rejects with code 1 when an active run exists in the project', async () => {
    const dbPath = process.env['BEAVER_DB']!;
    const db = openDb({ path: dbPath });
    runMigrations(db);
    const projId = projectIdForRoot(tmpDir);
    insertProject(db, {
      id: projId,
      name: path.basename(tmpDir),
      root_path: tmpDir,
      created_at: new Date().toISOString(),
    });
    insertRun(db, {
      id: 'r-active',
      project_id: projId,
      goal: 'g',
      status: 'RUNNING',
      started_at: new Date().toISOString(),
    });
    closeDb(db);

    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const code = await runRun(['another goal']);
    expect(code).toBe(1);
    const all = errSpy.mock.calls.map((c) => String(c[0])).join('');
    expect(all).toMatch(/already in progress/);
    errSpy.mockRestore();
  });

  it.each(['PENDING', 'RUNNING', 'PAUSED', 'WAITING_APPROVAL', 'CANCEL_REQUESTED', 'UNCERTAIN'])(
    'blocks a new run while a durable run is %s',
    async (status) => {
      const dbPath = process.env['BEAVER_DB']!;
      const db = openDb({ path: dbPath });
      runMigrations(db);
      const projId = projectIdForRoot(tmpDir);
      insertProject(db, {
        id: projId,
        name: path.basename(tmpDir),
        root_path: tmpDir,
        created_at: new Date().toISOString(),
      });
      insertRun(db, {
        id: 'r-durable-active',
        project_id: projId,
        goal: 'g',
        status,
        started_at: new Date().toISOString(),
      });
      closeDb(db);

      const error = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      await expect(runRun(['another goal'])).resolves.toBe(1);
      expect(beaverMock.run).not.toHaveBeenCalled();
      error.mockRestore();
    },
  );

  it('rejects --replace-active without changing the existing run', async () => {
    const dbPath = process.env['BEAVER_DB']!;
    const db = openDb({ path: dbPath });
    runMigrations(db);
    const projId = projectIdForRoot(tmpDir);
    insertProject(db, {
      id: projId,
      name: path.basename(tmpDir),
      root_path: tmpDir,
      created_at: new Date().toISOString(),
    });
    insertRun(db, {
      id: 'r-active',
      project_id: projId,
      goal: 'g',
      status: 'RUNNING',
      started_at: new Date().toISOString(),
    });
    closeDb(db);

    const error = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await expect(runRun(['--replace-active', 'another goal'])).resolves.toBe(2);
    const observer = openDb({ path: dbPath });
    expect(getRun(observer, 'r-active')?.status).toBe('RUNNING');
    closeDb(observer);
    expect(beaverMock.run).not.toHaveBeenCalled();
    expect(error.mock.calls.map((call) => String(call[0])).join('')).toContain(
      'RUN_REPLACE_ACTIVE_UNSUPPORTED',
    );
    error.mockRestore();
  });

  it('SIGINT only aborts the provider signal and does not write a terminal run state', async () => {
    const dbPath = process.env['BEAVER_DB']!;
    beaverMock.run.mockImplementation(
      (request: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          const db = openDb({ path: dbPath });
          runMigrations(db);
          const projId = projectIdForRoot(tmpDir);
          insertProject(db, {
            id: projId,
            name: path.basename(tmpDir),
            root_path: tmpDir,
            created_at: new Date().toISOString(),
          });
          insertRun(db, {
            id: 'r-created-by-provider',
            project_id: projId,
            goal: 'g',
            status: 'RUNNING',
            started_at: new Date().toISOString(),
          });
          closeDb(db);
          request.signal.addEventListener('abort', () => reject(new Error('provider aborted')), {
            once: true,
          });
        }),
    );
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const error = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const listenersBefore = new Set(process.listeners('SIGINT'));
    const result = runRun(['--auto-approve', '--approve-model-routes', 'goal']);
    await vi.waitFor(() => expect(beaverMock.run).toHaveBeenCalledTimes(1));
    const handler = process.listeners('SIGINT').find((listener) => !listenersBefore.has(listener));
    expect(handler).toBeDefined();
    (handler as () => void)();

    await expect(result).resolves.toBe(130);
    const observer = openDb({ path: dbPath });
    expect(getRun(observer, 'r-created-by-provider')?.status).toBe('RUNNING');
    closeDb(observer);
    expect(error.mock.calls.map((call) => String(call[0])).join('')).toContain(
      'CLI did not write a terminal state',
    );
    output.mockRestore();
    error.mockRestore();
  });
});
