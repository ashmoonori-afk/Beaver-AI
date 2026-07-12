import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { listWorkflowEventsSince } from '../events/follow.js';
import { closeDb, openDb } from '../workspace/db.js';
import { getCheckpoint } from '../workspace/dao/checkpoints.js';
import { runMigrations } from '../workspace/migrate.js';

import { answer, post } from './checkpoint.js';

describe('checkpoint first-answer-wins across connections', () => {
  it('commits exactly one actor decision and one lifecycle event', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-checkpoint-race-'));
    const databasePath = path.join(directory, 'beaver.db');
    const first = openDb({ path: databasePath });
    let second: ReturnType<typeof openDb> | undefined;
    try {
      runMigrations(first);
      first.exec(`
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
          ('r1', 'p1', 'g', 'WAITING_APPROVAL', '2026-07-12', 'exec1',
           'wfv1', 'sha256:ir', 'beaver.runtime/v1');
      `);
      const { id } = post(first, {
        kind: 'plan-approval',
        runId: 'r1',
        prompt: 'approve?',
        generation: 0,
        payloadDigest: 'sha256:approval',
      });
      second = openDb({ path: databasePath });
      expect(getCheckpoint(first, id)?.lifecycle_state).toBe('OPEN');
      expect(getCheckpoint(second, id)?.lifecycle_state).toBe('OPEN');

      answer(first, id, 'approve', {
        actor: { principalId: 'actor-a', authenticationMethod: 'test-attested' },
        generation: 0,
        payloadDigest: 'sha256:approval',
      });
      expect(() =>
        answer(second!, id, 'reject', {
          actor: { principalId: 'actor-b', authenticationMethod: 'test-attested' },
          generation: 0,
          payloadDigest: 'sha256:approval',
        }),
      ).toThrow(/already decided/);

      const decidedEvents = listWorkflowEventsSince(second, 'r1', 0).filter(
        (event) => event.type === 'checkpoint.decided',
      );
      expect(decidedEvents).toHaveLength(1);
      expect(decidedEvents[0]?.payload).toMatchObject({ actorId: 'actor-a' });
      expect(JSON.parse(getCheckpoint(second, id)?.actor_json ?? '{}')).toMatchObject({
        principalId: 'actor-a',
      });
    } finally {
      if (second) closeDb(second);
      closeDb(first);
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
