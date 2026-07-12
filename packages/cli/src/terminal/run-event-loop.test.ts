import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  appendWorkflowEvent,
  closeDb,
  openDb,
  runMigrations,
  type Db,
  type WorkflowEventInput,
} from '@beaver-ai/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runEventLoop } from './run-event-loop.js';

let directory: string;
let databasePath: string;
let db: Db;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-run-event-loop-'));
  databasePath = path.join(directory, 'beaver.db');
  db = openDb({ path: databasePath });
  runMigrations(db);
  db.exec(`
    INSERT INTO projects (id, name, root_path, created_at)
      VALUES ('p1', 'p', '/', '2026-07-12');
    INSERT INTO workflow_definitions (id, project_id, name, created_at)
      VALUES ('wf1', 'p1', 'workflow', '2026-07-12');
    INSERT INTO workflow_versions
      (id, workflow_definition_id, version, source_kind, source_format,
       source_hash, source_body_utf8, api_version, compiler_version,
       adapter_id, adapter_version, normalized_draft_hash,
       policy_snapshot_hash, ir_version, ir_hash, ir_json, created_at)
      VALUES
      ('wfv1', 'wf1', 1, 'workflow', 'json', 'sha256:source', '{}',
       'beaver.ai/v1', 'beaver.workflow-compiler/1',
       'beaver.workflow-source', 'beaver.ai/v1', 'sha256:draft',
       'sha256:policy', 'beaver.ir/v1', 'sha256:ir', '{}', '2026-07-12');
    INSERT INTO runs
      (id, project_id, goal, status, started_at, execution_id,
       workflow_version_id, ir_hash, runtime_schema_version)
      VALUES
      ('r1', 'p1', 'g', 'RUNNING', '2026-07-12', 'exec1',
       'wfv1', 'sha256:ir', 'beaver.runtime/v1');
  `);
});

afterEach(() => {
  closeDb(db);
  fs.rmSync(directory, { recursive: true, force: true });
});

function append(input: Pick<WorkflowEventInput, 'type' | 'payload' | 'correlation'>) {
  return appendWorkflowEvent(
    db,
    {
      specVersion: 'beaver.event/v1',
      executionId: 'exec1',
      runId: 'r1',
      workflowVersionId: 'wfv1',
      irHash: 'sha256:ir',
      source: 'test',
      ...input,
    },
    { project: () => undefined },
  );
}

describe('runEventLoop', () => {
  it('delivers committed facts in event-id order and isolates renderer failure', async () => {
    append({ type: 'run.created', correlation: {}, payload: { goalDigest: 'sha256:goal' } });
    append({
      type: 'run.state.changed',
      correlation: {},
      payload: { from: 'PENDING', to: 'RUNNING' },
    });
    append({
      type: 'run.terminal',
      correlation: {},
      payload: { state: 'COMPLETED' },
    });
    const delivered: number[] = [];
    const errors = vi.fn();
    const result = await runEventLoop({
      dbPath: databasePath,
      runId: 'r1',
      signal: new AbortController().signal,
      onEvent: async (event) => {
        delivered.push(event.id);
        if (event.type === 'run.created') throw new Error('renderer fault');
      },
      onHookError: errors,
      pollMs: 5,
    });
    expect(delivered).toEqual([...delivered].sort((left, right) => left - right));
    expect(delivered).toHaveLength(3);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ lastEventId: delivered[2], terminalSeen: true });
  });

  it('tails newly committed events and exits promptly on abort', async () => {
    const controller = new AbortController();
    const delivered: string[] = [];
    const following = runEventLoop({
      dbPath: databasePath,
      runId: 'r1',
      signal: controller.signal,
      onEvent: (event) => delivered.push(event.type),
      stopOnTerminal: false,
      pollMs: 5,
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    append({ type: 'run.created', correlation: {}, payload: { goalDigest: 'sha256:goal' } });
    await vi.waitFor(() => expect(delivered).toEqual(['run.created']));
    controller.abort();
    await expect(following).resolves.toMatchObject({ terminalSeen: false });
  });

  it('resumes strictly after the supplied durable cursor', async () => {
    const first = append({
      type: 'run.created',
      correlation: {},
      payload: { goalDigest: 'sha256:goal' },
    });
    const terminal = append({
      type: 'run.terminal',
      correlation: { causationEventId: first.id },
      payload: { state: 'FAILED' },
    });
    const delivered: number[] = [];
    const result = await runEventLoop({
      dbPath: databasePath,
      runId: 'r1',
      signal: new AbortController().signal,
      fromEventId: first.id,
      onEvent: (event) => delivered.push(event.id),
      pollMs: 5,
    });
    expect(delivered).toEqual([terminal.id]);
    expect(result.lastEventId).toBe(terminal.id);
  });
});
