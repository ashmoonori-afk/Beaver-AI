import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  closeDb,
  insertCost,
  insertProject,
  insertRun,
  openDb,
  projectIdForRoot,
  runMigrations,
} from '@beaver-ai/core';

import { setColorOverride } from '../../render/colors.js';
import { runCosts } from '../costs.js';

let root: string;
let originalCwd: string;
let originalDb: string | undefined;

beforeEach(() => {
  setColorOverride(false);
  originalCwd = process.cwd();
  originalDb = process.env['BEAVER_DB'];
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-cli-costs-'));
  process.chdir(root);
  fs.mkdirSync(path.join(root, '.beaver'));
  process.env['BEAVER_DB'] = path.join(root, '.beaver', 'beaver.db');

  const db = openDb({ path: process.env['BEAVER_DB'] });
  runMigrations(db);
  const projectId = projectIdForRoot(root);
  insertProject(db, {
    id: projectId,
    name: path.basename(root),
    root_path: root,
    created_at: new Date().toISOString(),
  });
  insertRun(db, {
    id: 'r-costs',
    project_id: projectId,
    goal: 'meter this',
    status: 'COMPLETED',
    started_at: new Date().toISOString(),
  });
  insertCost(db, {
    run_id: 'r-costs',
    provider: 'codex',
    model: 'gpt-5',
    tokens_in: 1_000,
    tokens_out: 200,
    usd: 0.25,
    ts: new Date().toISOString(),
  });
  closeDb(db);
});

afterEach(() => {
  process.chdir(originalCwd);
  if (originalDb === undefined) delete process.env['BEAVER_DB'];
  else process.env['BEAVER_DB'] = originalDb;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('runCosts', () => {
  it('shows provider totals for the most recent project run', async () => {
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const code = await runCosts([]);
    expect(code).toBe(0);
    const text = output.mock.calls.map((call) => String(call[0])).join('');
    expect(text).toContain('codex / gpt-5');
    expect(text).toContain('$0.2500');
    output.mockRestore();
  });

  it('emits a machine-readable summary', async () => {
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const code = await runCosts(['--json']);
    expect(code).toBe(0);
    const parsed = JSON.parse(String(output.mock.calls[0]![0])) as Record<string, unknown>;
    expect(parsed.spentUsd).toBe(0.25);
    expect(Object.keys(parsed).sort()).toEqual(['groups', 'runId', 'spentUsd']);
    output.mockRestore();
  });
});
