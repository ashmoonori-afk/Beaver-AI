import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import { createLedgerToolGuardObserver } from './ledger-tool-guard-observer.js';

const originalDbPath = process.env['BEAVER_DB'];
const temporaryRoots: string[] = [];

afterEach(() => {
  if (originalDbPath === undefined) delete process.env['BEAVER_DB'];
  else process.env['BEAVER_DB'] = originalDbPath;
  for (const root of temporaryRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('ledger tool-guard observer boundary', () => {
  it('fails closed without creating a missing ledger', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-cli-hook-observer-'));
    temporaryRoots.push(root);
    const dbPath = path.join(root, 'missing.db');
    process.env['BEAVER_DB'] = dbPath;

    await expect(
      createLedgerToolGuardObserver().observe({
        nativePayload: { tool: 'shell', input: { command: 'git status' } },
        sessionToken: 'not-a-real-token',
        now: '2026-07-13T00:00:00.000Z',
        processId: 42,
        processStartMarker: 'host-start',
        workspaceRealpath: root,
      }),
    ).rejects.toThrow(/ledger is unavailable/);
    expect(fs.existsSync(dbPath)).toBe(false);
  });

  it('does not initialize or migrate an existing incomplete database', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-cli-hook-schema-'));
    temporaryRoots.push(root);
    const dbPath = path.join(root, 'incomplete.db');
    new DatabaseSync(dbPath).close();
    process.env['BEAVER_DB'] = dbPath;

    await expect(
      createLedgerToolGuardObserver().observe({
        nativePayload: { tool: 'shell', input: { command: 'git status' } },
        sessionToken: 'not-a-real-token',
        now: '2026-07-13T00:00:00.000Z',
        processId: 42,
        processStartMarker: 'host-start',
        workspaceRealpath: root,
      }),
    ).rejects.toThrow();

    const observer = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(observer.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual(
        [],
      );
    } finally {
      observer.close();
    }
  });
});
