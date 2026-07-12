import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  closeDb,
  getCheckpoint,
  insertProject,
  insertRun,
  openDb,
  post,
  runMigrations,
} from '@beaver-ai/core';

import type { LocalTtyActorHost } from '../../internal/local-tty-actor.js';
import { setColorOverride } from '../../render/colors.js';
import { ANSWER_LOCAL_TTY_REQUIRED, runAnswer } from '../answer.js';

const T0 = '2026-07-13T00:00:00.000Z';

let tmpDir: string;
let origCwd: string;
let origDbEnv: string | undefined;
let cpId: string;

beforeEach(() => {
  setColorOverride(false);
  origCwd = process.cwd();
  origDbEnv = process.env['BEAVER_DB'];
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-cli-ans-'));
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
  cpId = post(db, { kind: 'plan-approval', runId: 'r-1', prompt: 'q' }).id;
  closeDb(db);
});

afterEach(() => {
  process.chdir(origCwd);
  if (origDbEnv === undefined) delete process.env['BEAVER_DB'];
  else process.env['BEAVER_DB'] = origDbEnv;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function ttyHost(isTty = true): LocalTtyActorHost {
  return {
    isTty: () => isTty,
    identity: () => ({
      platform: 'darwin',
      hostname: 'private-hostname',
      userId: 'user:private-operator',
    }),
  };
}

function postRuntimeCheckpoint(): string {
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
    INSERT INTO runs
      (id, project_id, goal, status, started_at, execution_id,
       workflow_version_id, ir_hash, runtime_schema_version)
      VALUES
      ('r-runtime', 'p-1', 'runtime goal', 'WAITING_APPROVAL', '${T0}', 'execution-1',
       'workflow-version-1', 'sha256:ir', 'beaver.runtime/v1');
  `);
  const result = post(db, {
    kind: 'plan-approval',
    runId: 'r-runtime',
    prompt: 'approve runtime plan?',
    generation: 7,
    payloadDigest: 'sha256:runtime-approval',
  });
  closeDb(db);
  return result.id;
}

describe('runAnswer', () => {
  it('keeps legacy checkpoint compatibility', async () => {
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await expect(runAnswer([cpId, 'approve'], { host: ttyHost(false) })).resolves.toBe(0);
    const db = openDb({ path: process.env['BEAVER_DB']! });
    const row = getCheckpoint(db, cpId);
    closeDb(db);
    expect(row).toMatchObject({ status: 'answered', response: 'approve' });
    output.mockRestore();
  });

  it('binds a runtime answer to stored generation, digest, and hashed local TTY actor', async () => {
    const runtimeCheckpointId = postRuntimeCheckpoint();
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await expect(runAnswer([runtimeCheckpointId, 'approve'], { host: ttyHost() })).resolves.toBe(0);

    const db = openDb({ path: process.env['BEAVER_DB']! });
    const row = getCheckpoint(db, runtimeCheckpointId);
    closeDb(db);
    expect(row).toMatchObject({
      lifecycle_state: 'DECIDED',
      generation: 7,
      payload_digest: 'sha256:runtime-approval',
      approved_snapshot_hash: 'sha256:runtime-approval',
      response: 'approve',
    });
    const actor = JSON.parse(row?.actor_json ?? '{}') as Record<string, unknown>;
    expect(actor).toMatchObject({ authenticationMethod: 'local-tty' });
    expect(actor['principalId']).toMatch(/^local:[a-f0-9]{64}$/);
    expect(row?.actor_json).not.toContain('private-hostname');
    expect(row?.actor_json).not.toContain('private-operator');
    output.mockRestore();
  });

  it('does not forge an actor or decide a runtime checkpoint without a TTY', async () => {
    const runtimeCheckpointId = postRuntimeCheckpoint();
    const error = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await expect(
      runAnswer([runtimeCheckpointId, 'approve'], { host: ttyHost(false) }),
    ).resolves.toBe(2);
    const db = openDb({ path: process.env['BEAVER_DB']! });
    const row = getCheckpoint(db, runtimeCheckpointId);
    closeDb(db);
    expect(row).toMatchObject({ lifecycle_state: 'OPEN', status: 'pending', actor_json: null });
    expect(error.mock.calls.map((call) => String(call[0])).join('')).toContain(
      ANSWER_LOCAL_TTY_REQUIRED,
    );
    error.mockRestore();
  });

  it('returns 1 with an actionable message for unknown id', async () => {
    const error = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await expect(runAnswer(['nope', 'approve'], { host: ttyHost() })).resolves.toBe(1);
    expect(error.mock.calls.map((call) => String(call[0])).join('')).toMatch(/no such checkpoint/);
    error.mockRestore();
  });
});
