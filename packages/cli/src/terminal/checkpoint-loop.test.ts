import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  closeDb,
  getCheckpoint,
  insertCheckpoint,
  insertProject,
  insertRun,
  openDb,
  runMigrations,
} from '@beaver-ai/core';

import {
  normalizeCheckpointResponse,
  runCheckpointLoop,
  type TerminalCheckpointIo,
} from './checkpoint-loop.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('normalizeCheckpointResponse', () => {
  it('maps the human-friendly comment syntax to the durable response syntax', () => {
    expect(normalizeCheckpointResponse('plan-approval', ' comment change the API ')).toBe(
      'comment:change the API',
    );
  });

  it('leaves ordinary responses intact after trimming', () => {
    expect(normalizeCheckpointResponse('budget-exceeded', ' stop ')).toBe('stop');
  });
});

describe('runCheckpointLoop', () => {
  it('renders and answers a pending checkpoint from terminal input', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-checkpoint-loop-'));
    roots.push(root);
    const dbPath = path.join(root, 'beaver.db');
    const db = openDb({ path: dbPath });
    runMigrations(db);
    insertProject(db, {
      id: 'p-test',
      name: 'test',
      root_path: root,
      created_at: new Date().toISOString(),
    });
    insertRun(db, {
      id: 'r-test',
      project_id: 'p-test',
      goal: 'test',
      status: 'RUNNING',
      started_at: new Date().toISOString(),
      budget_usd: 20,
    });
    insertCheckpoint(db, {
      id: 'cp-test',
      run_id: 'r-test',
      kind: 'plan-approval',
      status: 'pending',
      prompt: 'Approve this plan?',
    });
    closeDb(db);

    const output: string[] = [];
    const abort = new AbortController();
    const io: TerminalCheckpointIo = {
      write: (text) => output.push(text),
      question: async () => 'approve',
      close: () => undefined,
    };
    const loop = runCheckpointLoop({
      dbPath,
      runId: 'r-test',
      signal: abort.signal,
      io,
      pollMs: 5,
    });

    await new Promise((resolve) => setTimeout(resolve, 30));
    abort.abort();
    await loop;

    const checkDb = openDb({ path: dbPath });
    expect(getCheckpoint(checkDb, 'cp-test')).toMatchObject({
      status: 'answered',
      response: 'approve',
    });
    closeDb(checkDb);
    expect(output.join('')).toContain('Approve this plan?');
    expect(output.join('')).toContain('answered');
  });
});
