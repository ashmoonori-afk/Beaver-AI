import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  answer,
  closeDb,
  getCheckpoint,
  insertProject,
  insertRun,
  openDb,
  post,
  runMigrations,
  type Db,
} from '@beaver-ai/core';

import {
  normalizeCheckpointResponse,
  runCheckpointLoop,
  type TerminalCheckpointIo,
} from './checkpoint-loop.js';

const roots: string[] = [];

function seedRuntimeV1(db: Db, root: string): void {
  db.exec(`
    INSERT INTO projects (id, name, root_path, created_at)
      VALUES ('p-v1', 'test', '${root.replaceAll("'", "''")}', '2026-07-12T00:00:00.000Z');
    INSERT INTO workflow_definitions (id, project_id, name, created_at)
      VALUES ('wf-v1', 'p-v1', 'workflow', '2026-07-12T00:00:00.000Z');
    INSERT INTO workflow_versions
      (id, workflow_definition_id, version, source_kind, source_format,
       source_hash, source_body_utf8, api_version, compiler_version,
       adapter_id, adapter_version, normalized_draft_hash,
       policy_snapshot_hash, ir_version, ir_hash, ir_json, created_at)
      VALUES
      ('wfv-v1', 'wf-v1', 1, 'workflow', 'json', 'sha256:source', '{}',
       'beaver.ai/v1', 'beaver.workflow-compiler/1', 'beaver.workflow-source',
       'beaver.ai/v1', 'sha256:draft', 'sha256:policy', 'beaver.ir/v1',
       'sha256:ir', '{}', '2026-07-12T00:00:00.000Z');
    INSERT INTO runs
      (id, project_id, goal, status, started_at, execution_id,
       workflow_version_id, ir_hash, runtime_schema_version)
      VALUES
      ('r-v1', 'p-v1', 'goal', 'RUNNING', '2026-07-12T00:00:00.000Z',
       'exec-v1', 'wfv-v1', 'sha256:ir', 'beaver.runtime/v1');
  `);
}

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
    expect(normalizeCheckpointResponse('model-route-approval', ' approve ')).toBe('approve');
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
    });
    const checkpointId = post(db, {
      runId: 'r-test',
      kind: 'plan-approval',
      prompt: 'Approve this plan?',
    }).id;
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
    expect(getCheckpoint(checkDb, checkpointId)).toMatchObject({
      status: 'answered',
      response: 'approve',
    });
    closeDb(checkDb);
    expect(output.join('')).toContain('Approve this plan?');
    expect(output.join('')).toContain('answered');
  });

  it('answers a runtime-v1 checkpoint through the hook follower with bound actor context', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-checkpoint-loop-v1-'));
    roots.push(root);
    const dbPath = path.join(root, 'beaver.db');
    const db = openDb({ path: dbPath });
    runMigrations(db);
    seedRuntimeV1(db, root);
    const checkpointId = post(db, {
      runId: 'r-v1',
      kind: 'plan-approval',
      prompt: 'Approve runtime plan?',
      generation: 0,
      payloadDigest: 'sha256:runtime-plan',
    }).id;
    closeDb(db);

    const output: string[] = [];
    const abort = new AbortController();
    const loop = runCheckpointLoop({
      dbPath,
      runId: 'r-v1',
      signal: abort.signal,
      actor: {
        principalId: 'operator-v1',
        authenticationMethod: 'test-attested',
        sessionId: 'session-v1',
      },
      io: {
        write: (text) => output.push(text),
        question: async () => 'approve',
        close: () => undefined,
      },
      pollMs: 5,
    });

    await expect
      .poll(() => {
        const checkDb = openDb({ path: dbPath });
        try {
          return getCheckpoint(checkDb, checkpointId)?.status;
        } finally {
          closeDb(checkDb);
        }
      })
      .toBe('answered');
    abort.abort();
    await loop;

    const checkDb = openDb({ path: dbPath });
    const checkpoint = getCheckpoint(checkDb, checkpointId);
    closeDb(checkDb);
    expect(checkpoint).toMatchObject({ status: 'answered', response: 'approve' });
    expect(JSON.parse(checkpoint?.actor_json ?? '{}')).toEqual({
      principalId: 'operator-v1',
      authenticationMethod: 'test-attested',
      sessionId: 'session-v1',
    });
    expect(output.join('')).toContain('Approve runtime plan?');
  });

  it('cancels a blocked local prompt when another terminal commits the decision', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-checkpoint-loop-race-'));
    roots.push(root);
    const dbPath = path.join(root, 'beaver.db');
    const db = openDb({ path: dbPath });
    runMigrations(db);
    seedRuntimeV1(db, root);
    const checkpointId = post(db, {
      runId: 'r-v1',
      kind: 'risky-change-confirmation',
      prompt: 'Allow the effect?',
      generation: 0,
      payloadDigest: 'sha256:effect-snapshot',
    }).id;
    closeDb(db);

    const abort = new AbortController();
    let promptStarted = false;
    let promptAborted = false;
    const output: string[] = [];
    const loop = runCheckpointLoop({
      dbPath,
      runId: 'r-v1',
      signal: abort.signal,
      io: {
        write: (text) => output.push(text),
        question: (_prompt, signal) =>
          new Promise<string>((_resolve, reject) => {
            promptStarted = true;
            signal.addEventListener(
              'abort',
              () => {
                promptAborted = true;
                reject(new DOMException('aborted', 'AbortError'));
              },
              { once: true },
            );
          }),
        close: () => undefined,
      },
      pollMs: 5,
    });

    await expect.poll(() => promptStarted).toBe(true);
    const other = openDb({ path: dbPath });
    const current = getCheckpoint(other, checkpointId);
    if (!current) throw new Error('checkpoint missing');
    answer(other, checkpointId, 'approve', {
      actor: { principalId: 'terminal-b', authenticationMethod: 'test-attested' },
      generation: current.generation,
      payloadDigest: current.payload_digest,
    });
    closeDb(other);

    await expect.poll(() => promptAborted).toBe(true);
    abort.abort();
    await loop;

    const checkDb = openDb({ path: dbPath });
    const checkpoint = getCheckpoint(checkDb, checkpointId);
    const decidedEvents = checkDb
      .prepare(
        "SELECT COUNT(*) AS count FROM events WHERE run_id = ? AND type = 'checkpoint.decided'",
      )
      .get('r-v1') as { count: number };
    closeDb(checkDb);
    expect(checkpoint).toMatchObject({ status: 'answered', response: 'approve' });
    expect(decidedEvents.count).toBe(1);
    expect(output.join('')).not.toContain('checkpoint: ' + checkpointId + ' answered');
  });
});
