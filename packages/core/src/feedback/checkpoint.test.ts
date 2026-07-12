import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, openDb, type Db } from '../workspace/db.js';
import { getCheckpoint } from '../workspace/dao/checkpoints.js';
import { listEventsByType } from '../workspace/dao/events.js';
import { runMigrations } from '../workspace/migrate.js';

import { answer, pendingFor, post, waitForAnswer } from './checkpoint.js';

let db: Db;

beforeEach(() => {
  db = openDb({ path: ':memory:' });
  runMigrations(db);
  db.exec(`
    INSERT INTO projects (id, name, root_path, created_at)
      VALUES ('p1', 'p', '/', '2026-04-27');
    INSERT INTO workflow_definitions (id, project_id, name, created_at)
      VALUES ('wf1', 'p1', 'workflow', '2026-04-27');
    INSERT INTO workflow_versions
      (id, workflow_definition_id, version, source_kind, source_format,
       source_hash, source_body_utf8, api_version, compiler_version,
       adapter_id, adapter_version, normalized_draft_hash,
       policy_snapshot_hash, ir_version, ir_hash, ir_json, created_at)
      VALUES
      ('wfv1', 'wf1', 1, 'workflow', 'json', 'sha256:source', '{}',
       'beaver.ai/v1', 'beaver.workflow-compiler/1',
       'beaver.workflow-source', 'beaver.ai/v1', 'sha256:draft', 'sha256:policy',
       'beaver.ir/v1', 'sha256:ir', '{}', '2026-04-27');
    INSERT INTO runs
      (id, project_id, goal, status, started_at, execution_id,
       workflow_version_id, ir_hash, runtime_schema_version)
      VALUES
      ('r1', 'p1', 'g', 'RUNNING', '2026-04-27', 'exec1',
       'wfv1', 'sha256:ir', 'legacy/v7');
    INSERT INTO node_runs
      (id, run_id, workflow_version_id, node_key, node_index, kind,
       node_spec_hash, status, created_at)
      VALUES
      ('node-1', 'r1', 'wfv1', 'node-key-1', 0, 'agent',
       'sha256:node', 'RUNNING', '2026-04-27');
    INSERT INTO node_attempts
      (id, node_run_id, ordinal, idempotency_key, status, created_at)
      VALUES ('attempt-1', 'node-1', 1, 'attempt-key-1', 'RUNNING', '2026-04-27');
    INSERT INTO effect_receipts
      (id, run_id, node_run_id, attempt_id, effect_key, kind, status,
       request_digest, policy_snapshot_hash, lease_owner, lease_epoch,
       prepared_at, updated_at)
      VALUES
      ('effect-1', 'r1', 'node-1', 'attempt-1', 'effect-key-1', 'git', 'PREPARED',
       'sha256:request', 'sha256:policy', 'worker-1', 1,
       '2026-04-27', '2026-04-27');
  `);
});

afterEach(() => closeDb(db));

describe('checkpoint primitive', () => {
  it('post + answer round-trip; pendingFor reflects state', () => {
    const { id } = post(db, { kind: 'plan-approval', runId: 'r1', prompt: 'ok?' });
    expect(pendingFor(db, 'r1').map((c) => c.id)).toEqual([id]);
    answer(db, id, 'approve');
    expect(pendingFor(db, 'r1')).toEqual([]);
    expect(getCheckpoint(db, id)).toMatchObject({
      lifecycle_state: 'DECIDED',
      owner_kind: 'run',
      owner_id: 'r1',
      generation: 0,
    });
    expect(listEventsByType(db, 'r1', 'checkpoint.opened')).toHaveLength(1);
    expect(listEventsByType(db, 'r1', 'checkpoint.decided')).toHaveLength(1);
  });

  it('returns the same checkpoint for an explicit generation replay', () => {
    const input = {
      kind: 'plan-approval',
      runId: 'r1',
      prompt: 'ok?',
      generation: 4,
      payloadDigest: 'sha256:payload',
    } as const;
    const first = post(db, input);
    const replay = post(db, input);
    expect(replay).toEqual(first);
    expect(listEventsByType(db, 'r1', 'checkpoint.opened')).toHaveLength(1);
  });

  it('records node ownership without trusting a separate owner id', () => {
    const { id } = post(db, {
      kind: 'risky-change-confirmation',
      runId: 'r1',
      prompt: 'allow?',
      owner: { kind: 'node', runId: 'r1', nodeRunId: 'node-1' },
      generation: 2,
    });
    expect(getCheckpoint(db, id)).toMatchObject({
      owner_kind: 'node',
      owner_id: 'node-1',
      node_run_id: 'node-1',
      generation: 2,
    });
  });

  it('post rejects unknown kind at the API boundary', () => {
    expect(() => post(db, { kind: 'bogus-kind', runId: 'r1', prompt: 'q' })).toThrow();
  });

  it('answer rejects unknown id', () => {
    expect(() => answer(db, 'no-such', 'approve')).toThrow(/no such checkpoint/);
  });

  it('answer rejects malformed plan-approval response', () => {
    const { id } = post(db, { kind: 'plan-approval', runId: 'r1', prompt: 'q' });
    expect(() => answer(db, id, 'maybe')).toThrow();
  });

  it('model-route-approval requires an explicit approval-style response', () => {
    const { id } = post(db, { kind: 'model-route-approval', runId: 'r1', prompt: 'q' });
    expect(() => answer(db, id, 'continue')).toThrow();
    expect(() => answer(db, id, 'comment:')).toThrow();
    answer(db, id, 'approve');
    expect(pendingFor(db, 'r1')).toEqual([]);
  });

  it('accepts comment:<text> on approve-style checkpoints', () => {
    const { id } = post(db, { kind: 'plan-approval', runId: 'r1', prompt: 'q' });
    answer(db, id, 'comment:skip auth');
    expect(pendingFor(db, 'r1')).toEqual([]);
  });

  it('does not allow an answered checkpoint to be rewritten', () => {
    const { id } = post(db, { kind: 'model-route-approval', runId: 'r1', prompt: 'q' });
    answer(db, id, 'approve');
    expect(() => answer(db, id, 'reject')).toThrow(/already decided/);
    expect(getCheckpoint(db, id)?.response).toBe('approve');
  });

  it('rolls the decision back if its lifecycle event cannot be appended', () => {
    const { id } = post(db, { kind: 'plan-approval', runId: 'r1', prompt: 'q' });
    db.exec(`
      CREATE TRIGGER reject_checkpoint_decided
      BEFORE INSERT ON events
      WHEN NEW.type = 'checkpoint.decided'
      BEGIN
        SELECT RAISE(ABORT, 'event fault');
      END;
    `);
    expect(() => answer(db, id, 'approve')).toThrow(/event fault/);
    expect(getCheckpoint(db, id)).toMatchObject({
      lifecycle_state: 'OPEN',
      status: 'pending',
      response: null,
      decision_json: null,
    });
  });

  it('persists authenticated actor metadata with the first decision', () => {
    const { id } = post(db, { kind: 'plan-approval', runId: 'r1', prompt: 'q' });
    answer(db, id, 'approve', {
      actor: {
        principalId: 'developer-1',
        authenticationMethod: 'local-tty',
        sessionId: 'tty-1',
      },
      generation: getCheckpoint(db, id)!.generation,
      payloadDigest: getCheckpoint(db, id)!.payload_digest,
    });
    expect(JSON.parse(getCheckpoint(db, id)?.actor_json ?? '{}')).toEqual({
      principalId: 'developer-1',
      authenticationMethod: 'local-tty',
      sessionId: 'tty-1',
    });
  });

  it('requires an authenticated actor and emits v1 events for a v1 checkpoint', () => {
    db.prepare(
      "UPDATE runs SET runtime_schema_version = 'beaver.runtime/v1' WHERE id = 'r1'",
    ).run();
    const { id } = post(db, {
      kind: 'plan-approval',
      runId: 'r1',
      prompt: 'q',
      generation: 0,
      payloadDigest: 'sha256:approval',
    });
    expect(() => answer(db, id, 'approve')).toThrow(/bound answer context/);
    answer(db, id, 'approve', {
      actor: {
        principalId: 'developer-1',
        authenticationMethod: 'local-tty',
      },
      generation: 0,
      payloadDigest: 'sha256:approval',
    });
    expect(listEventsByType(db, 'r1', 'checkpoint.opened')[0]?.spec_version).toBe(
      'beaver.event/v1',
    );
    expect(listEventsByType(db, 'r1', 'checkpoint.decided')[0]?.spec_version).toBe(
      'beaver.event/v1',
    );
    expect(getCheckpoint(db, id)).toMatchObject({
      approved_snapshot_hash: 'sha256:approval',
      payload_artifact_id: null,
    });
    expect(JSON.parse(getCheckpoint(db, id)?.allowed_responses_json ?? '{}')).toEqual({
      schemaVersion: 'beaver.checkpoint-response/v1',
      kind: 'selection-or-comment',
      values: ['approve', 'reject'],
    });
  });

  it('accepts only the declared effect disposition vocabulary', () => {
    const { id } = post(db, {
      kind: 'effect-disposition',
      runId: 'r1',
      prompt: 'reconcile?',
      owner: { kind: 'effect', runId: 'r1', nodeRunId: 'node-1', effectId: 'effect-1' },
    });
    expect(() => answer(db, id, 'retry')).toThrow(/evidence-bound recovery API/);
    expect(() => answer(db, id, 'abort')).toThrow(/evidence-bound recovery API/);
  });

  it('goal-refinement (Phase 7) accepts approve / reject / comment:<text>', () => {
    const a = post(db, { kind: 'goal-refinement', runId: 'r1', prompt: 'enriched goal ok?' });
    answer(db, a.id, 'approve');
    const b = post(db, { kind: 'goal-refinement', runId: 'r1', prompt: 'try again?' });
    answer(db, b.id, 'reject');
    const c = post(db, { kind: 'goal-refinement', runId: 'r1', prompt: 'final?' });
    answer(db, c.id, 'comment:add tests');
    expect(pendingFor(db, 'r1')).toEqual([]);
  });

  it('goal-refinement rejects free-form responses', () => {
    const { id } = post(db, { kind: 'goal-refinement', runId: 'r1', prompt: 'q' });
    expect(() => answer(db, id, 'looks good')).toThrow();
  });

  it('waitForAnswer resolves within 500 ms of an answer write', async () => {
    const { id } = post(db, { kind: 'plan-approval', runId: 'r1', prompt: 'q' });
    const t0 = Date.now();
    const p = waitForAnswer(db, id, { pollMs: 25 });
    setTimeout(() => answer(db, id, 'approve'), 50);
    const r = await p;
    expect(r).toBe('approve');
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it('waitForAnswer aborts within 100 ms when the signal fires', async () => {
    const { id } = post(db, { kind: 'plan-approval', runId: 'r1', prompt: 'q' });
    const ac = new AbortController();
    const t0 = Date.now();
    const p = waitForAnswer(db, id, { pollMs: 25, signal: ac.signal });
    setTimeout(() => ac.abort(), 25);
    await expect(p).rejects.toThrow(/aborted/);
    expect(Date.now() - t0).toBeLessThan(150);
  });

  it('two pollers see the same answer', async () => {
    const { id } = post(db, { kind: 'plan-approval', runId: 'r1', prompt: 'q' });
    const a = waitForAnswer(db, id, { pollMs: 25 });
    const b = waitForAnswer(db, id, { pollMs: 25 });
    setTimeout(() => answer(db, id, 'approve'), 30);
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra).toBe('approve');
    expect(rb).toBe('approve');
  });

  it('waitForAnswer rejects immediately when signal is already aborted', async () => {
    const { id } = post(db, { kind: 'plan-approval', runId: 'r1', prompt: 'q' });
    const ac = new AbortController();
    ac.abort();
    await expect(waitForAnswer(db, id, { signal: ac.signal })).rejects.toThrow(/aborted/);
  });
});
