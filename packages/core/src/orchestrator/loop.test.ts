import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Plan, Task } from '../plan/schema.js';
import type { RunResult } from '../types/provider.js';
import { closeDb, openDb, type Db } from '../workspace/db.js';
import { runMigrations } from '../workspace/migrate.js';
import { answerCheckpoint, getCheckpoint } from '../workspace/dao/checkpoints.js';
import { listEventsByRun, listEventsByType } from '../workspace/dao/events.js';
import { getRun } from '../workspace/dao/runs.js';

import { runOrchestrator as runOrchestratorProduction, type OrchestratorContext } from './loop.js';
import { transition, type RunState } from './fsm.js';

let db: Db;
let workdir: string;

function runOrchestrator(ctx: OrchestratorContext) {
  // Production defaults repoRoot to process.cwd(). Tests must never create
  // worktrees or branches in the repository running Vitest, so use the
  // per-test non-Git directory unless a case supplies an explicit fixture.
  return runOrchestratorProduction({ ...ctx, repoRoot: ctx.repoRoot ?? workdir });
}

beforeEach(() => {
  db = openDb({ path: ':memory:' });
  runMigrations(db);
  db.exec(
    "INSERT INTO projects (id, name, root_path, created_at) VALUES ('p1', 'p', '/', '2026-04-27T00:00:00Z')",
  );
  db.exec(
    "INSERT INTO runs (id, project_id, goal, status, started_at, budget_usd) VALUES ('r1', 'p1', 'g', 'INITIALIZED', '2026-04-27T00:00:00Z', 20)",
  );
  workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-orch-loop-'));
});

afterEach(() => {
  closeDb(db);
  fs.rmSync(workdir, { recursive: true, force: true });
});

function task(id: string): Task {
  return {
    id,
    role: 'coder',
    goal: 'g',
    prompt: 'do',
    dependsOn: [],
    acceptanceCriteria: ['compiles'],
    capabilitiesNeeded: [],
  };
}

function plan(tasks: Task[]): Plan {
  return {
    version: 1,
    goal: 'build',
    tasks,
    createdAt: '2026-04-27T00:00:00Z',
  };
}

function okResult(): RunResult {
  return {
    status: 'ok',
    summary: 'done',
    artifacts: [],
    usage: { tokensIn: 1, tokensOut: 1, model: 'm' },
    rawTranscriptPath: '/tmp/x',
  };
}

function failedResult(): RunResult {
  return {
    ...okResult(),
    status: 'failed',
    summary: 'adapter failed before producing output',
  };
}

async function approveSoon(checkpointId: string, timeoutMs = 2000): Promise<void> {
  // Wait briefly so the orchestrator has inserted the checkpoint, then approve.
  await new Promise((r) => setTimeout(r, 50));
  const runId = checkpointId.split(':', 1)[0] ?? 'r1';
  const diagnostic = (): string => {
    const runStatus = getRun(db, runId)?.status ?? 'missing';
    const recentEvents = listEventsByRun(db, runId)
      .slice(-5)
      .map((event) => `${event.type}:${event.payload_json ?? '{}'}`)
      .join(' | ');
    return `run=${runId}, status=${runStatus}, events=${recentEvents}`;
  };
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (getCheckpoint(db, checkpointId)) {
      answerCheckpoint(db, checkpointId, 'approve');
      return;
    }
    const runStatus = getRun(db, runId)?.status;
    if (runStatus === 'FAILED' || runStatus === 'ABORTED' || runStatus === 'COMPLETED') {
      throw new Error(`approveSoon: run became terminal before checkpoint (${diagnostic()})`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`approveSoon: checkpoint never appeared (${diagnostic()})`);
}

describe('runOrchestrator — empty plan', () => {
  it('PLANNING -> FINAL_REVIEW_PENDING -> COMPLETED after approve', async () => {
    const ctx = {
      db,
      runId: 'r1',
      goal: 'g',
      plan: plan([]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      autoApprovePlan: true,
    };

    const approval = approveSoon('r1:final-review');
    const [result] = await Promise.all([runOrchestrator(ctx), approval]);

    expect(result.finalState).toBe('COMPLETED');
    expect(getRun(db, 'r1')?.status).toBe('COMPLETED');

    const states = listEventsByType(db, 'r1', 'state.transition').map(
      (e) => JSON.parse(e.payload_json ?? '{}') as { from: string; to: string },
    );
    const sequence = states.map((s) => s.to);
    expect(sequence).toEqual(['PLANNING', 'FINAL_REVIEW_PENDING', 'COMPLETED']);
  });

  it('writes plan-v1.json under runs/<runId>/plan/', async () => {
    const ctx = {
      db,
      runId: 'r1',
      goal: 'g',
      plan: plan([]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      autoApprovePlan: true,
    };
    const approval = approveSoon('r1:final-review');
    await Promise.all([runOrchestrator(ctx), approval]);

    const planPath = path.join(workdir, 'r1', 'plan', 'plan-v1.json');
    expect(fs.existsSync(planPath)).toBe(true);
    const parsed = JSON.parse(fs.readFileSync(planPath, 'utf8')) as Plan;
    expect(parsed.version).toBe(1);
  });
});

describe('runOrchestrator — single-task plan', () => {
  it('drives planner -> executor -> reviewer -> final-review and writes transitions', async () => {
    const calls: string[] = [];
    const ctx = {
      db,
      runId: 'r1',
      goal: 'g',
      plan: plan([task('t1')]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      autoApprovePlan: true,
      executor: async (t: Task): Promise<RunResult> => {
        calls.push(`exec:${t.id}`);
        return okResult();
      },
    };

    const approval = approveSoon('r1:final-review');
    const [result] = await Promise.all([runOrchestrator(ctx), approval]);

    expect(result.finalState).toBe('COMPLETED');
    expect(calls).toEqual(['exec:t1']);

    const sequence = listEventsByType(db, 'r1', 'state.transition')
      .map((e) => JSON.parse(e.payload_json ?? '{}') as { to: string })
      .map((e) => e.to);
    expect(sequence).toEqual([
      'PLANNING',
      'EXECUTING',
      'EXECUTING', // TASK_DISPATCHED self-loop
      'REVIEWING',
      'FINAL_REVIEW_PENDING',
      'COMPLETED',
    ]);

    const verdicts = listEventsByType(db, 'r1', 'review.verdict');
    expect(verdicts.length).toBe(1);
  });

  it('fails before review when the executor returns a non-ok status', async () => {
    const ctx = {
      db,
      runId: 'r1',
      goal: 'g',
      plan: plan([task('t1')]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 200,
      autoApprovePlan: true,
      executor: async (): Promise<RunResult> => failedResult(),
    };

    const result = await runOrchestrator(ctx);

    expect(result.finalState).toBe('FAILED');
    expect(getRun(db, 'r1')?.status).toBe('FAILED');
    expect(listEventsByType(db, 'r1', 'review.verdict')).toHaveLength(0);
  });
});

describe('runOrchestrator — multi-task plan (v0.1.1-A)', () => {
  it('runs every task in order and ends in COMPLETED', async () => {
    const calls: string[] = [];
    const ctx = {
      db,
      runId: 'r1',
      goal: 'g',
      plan: plan([task('t1'), task('t2'), task('t3')]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      autoApprovePlan: true,
      executor: async (t: Task): Promise<RunResult> => {
        calls.push(`exec:${t.id}`);
        return okResult();
      },
    };

    const approval = approveSoon('r1:final-review');
    const [result] = await Promise.all([runOrchestrator(ctx), approval]);

    expect(result.finalState).toBe('COMPLETED');
    expect(calls).toEqual(['exec:t1', 'exec:t2', 'exec:t3']);

    // One review.verdict per task (no longer truncated).
    const verdicts = listEventsByType(db, 'r1', 'review.verdict');
    expect(verdicts).toHaveLength(3);

    // No more plan.multitask_truncated event — multi-task is real now.
    expect(listEventsByType(db, 'r1', 'plan.multitask_truncated')).toHaveLength(0);

    // FSM should loop EXECUTING ↔ REVIEWING for each task except the last,
    // which transitions REVIEWING → FINAL_REVIEW_PENDING.
    const sequence = listEventsByType(db, 'r1', 'state.transition')
      .map((e) => JSON.parse(e.payload_json ?? '{}') as { to: string })
      .map((e) => e.to);
    // review-pass v0.1.1: TASK_DISPATCHED fires once at the start of
    // EXECUTING. Subsequent tasks reach EXECUTING via REVIEW_DONE
    // alone — no redundant self-loop in the audit ledger.
    expect(sequence).toEqual([
      'PLANNING',
      'EXECUTING', // PLAN_APPROVED
      'EXECUTING', // task 1 TASK_DISPATCHED (only fired once)
      'REVIEWING', // task 1 TASK_COMPLETED
      'EXECUTING', // task 1 REVIEW_DONE — loop back for task 2
      'REVIEWING', // task 2 TASK_COMPLETED
      'EXECUTING', // task 2 REVIEW_DONE — loop back for task 3
      'REVIEWING', // task 3 TASK_COMPLETED
      'FINAL_REVIEW_PENDING',
      'COMPLETED',
    ]);
  });

  it('fail-fast: a non-ok executor result aborts the remaining tasks', async () => {
    const calls: string[] = [];
    const ctx = {
      db,
      runId: 'r1',
      goal: 'g',
      plan: plan([task('t1'), task('t2'), task('t3')]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 200,
      autoApprovePlan: true,
      executor: async (t: Task): Promise<RunResult> => {
        calls.push(`exec:${t.id}`);
        return t.id === 't2' ? failedResult() : okResult();
      },
    };

    const result = await runOrchestrator(ctx);

    expect(result.finalState).toBe('FAILED');
    // t1 ran, t2 failed and aborted; t3 never dispatched.
    expect(calls).toEqual(['exec:t1', 'exec:t2']);
    expect(getRun(db, 'r1')?.status).toBe('FAILED');
    // Only t1 produced a verdict — t2 failed before review.
    expect(listEventsByType(db, 'r1', 'review.verdict')).toHaveLength(1);
  });

  it('fail-fast: a reviewer non-accept verdict aborts the remaining tasks', async () => {
    const calls: string[] = [];
    const ctx = {
      db,
      runId: 'r1',
      goal: 'g',
      plan: plan([task('t1'), task('t2'), task('t3')]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 200,
      autoApprovePlan: true,
      executor: async (t: Task): Promise<RunResult> => {
        calls.push(`exec:${t.id}`);
        return okResult();
      },
      reviewer: async (taskId: string) => {
        return taskId === 't2'
          ? { verdict: 'escalate' as const, reason: 'needs human eyes' }
          : { verdict: 'accept' as const, reason: '' };
      },
    };

    const result = await runOrchestrator(ctx);

    expect(result.finalState).toBe('FAILED');
    expect(calls).toEqual(['exec:t1', 'exec:t2']); // t3 skipped
    expect(getRun(db, 'r1')?.status).toBe('FAILED');
    // Both t1 and t2 got verdicts (t1 accept, t2 escalate); t3 never reviewed.
    expect(listEventsByType(db, 'r1', 'review.verdict')).toHaveLength(2);
  });
});

describe('runOrchestrator — handoff validation (Phase 7.3)', () => {
  it('FAILS the run + posts an escalation checkpoint when role/provider mismatches', async () => {
    const badPlan: Plan = {
      version: 1,
      goal: 'build',
      createdAt: '2026-04-27T00:00:00Z',
      tasks: [
        {
          ...task('t1'),
          role: 'planner',
          providerHint: 'codex',
        },
      ],
    };
    const ctx = {
      db,
      runId: 'r1',
      goal: 'g',
      plan: badPlan,
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      autoApprovePlan: true,
      executor: async (): Promise<RunResult> => okResult(),
    };
    const result = await runOrchestrator(ctx);
    expect(result.finalState).toBe('FAILED');
    expect(getRun(db, 'r1')?.status).toBe('FAILED');
    expect(getCheckpoint(db, 'r1:handoff-escalation')?.kind).toBe('escalation');
    expect(listEventsByType(db, 'r1', 'handoff.failed')).toHaveLength(1);
  });

  it('FAILS the run when budgetUsd sum exceeds runCapUsd', async () => {
    const ctx = {
      db,
      runId: 'r1',
      goal: 'g',
      plan: plan([
        { ...task('t1'), budgetUsd: 12 },
        { ...task('t2'), budgetUsd: 12 },
      ]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      autoApprovePlan: true,
      runCapUsd: 20,
      executor: async (): Promise<RunResult> => okResult(),
    };
    const result = await runOrchestrator(ctx);
    expect(result.finalState).toBe('FAILED');
    expect(getCheckpoint(db, 'r1:handoff-escalation')).not.toBeNull();
    const events = listEventsByType(db, 'r1', 'handoff.failed');
    expect(events).toHaveLength(1);
    const payload = JSON.parse(events[0]?.payload_json ?? '{}') as {
      errors: Array<{ validator: string }>;
    };
    expect(payload.errors.some((e) => e.validator === 'budget-sum')).toBe(true);
  });

  it('FAILS the run on a dependency cycle (defensive even when PlanSchema accepted it)', async () => {
    // Construct a cyclic plan directly (skipping PlanSchema parse) to
    // prove the orchestrator's pre-dispatch check is independent.
    const cyclicPlan = {
      version: 1,
      goal: 'build',
      createdAt: '2026-04-27T00:00:00Z',
      tasks: [
        { ...task('a'), dependsOn: ['b'] },
        { ...task('b'), dependsOn: ['a'] },
      ],
    };
    const ctx = {
      db,
      runId: 'r1',
      goal: 'g',
      plan: cyclicPlan,
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      autoApprovePlan: true,
      executor: async (): Promise<RunResult> => okResult(),
    };
    const result = await runOrchestrator(ctx);
    expect(result.finalState).toBe('FAILED');
    const events = listEventsByType(db, 'r1', 'handoff.failed');
    const payload = JSON.parse(events[0]?.payload_json ?? '{}') as {
      errors: Array<{ validator: string }>;
    };
    expect(payload.errors.some((e) => e.validator === 'no-dependency-cycle')).toBe(true);
  });

  it('skipHandoffValidation=true bypasses the validator', async () => {
    // Same bad plan, but the test injects skipHandoffValidation so
    // existing tests with intentional shapes still run end-to-end.
    const badPlan: Plan = {
      version: 1,
      goal: 'build',
      createdAt: '2026-04-27T00:00:00Z',
      tasks: [{ ...task('t1'), role: 'planner', providerHint: 'codex' }],
    };
    const ctx = {
      db,
      runId: 'r1',
      goal: 'g',
      plan: badPlan,
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      autoApprovePlan: true,
      executor: async (): Promise<RunResult> => okResult(),
      skipHandoffValidation: true,
    };
    const approval = approveSoon('r1:final-review');
    const [result] = await Promise.all([runOrchestrator(ctx), approval]);
    expect(result.finalState).toBe('COMPLETED');
    expect(getCheckpoint(db, 'r1:handoff-escalation')).toBeNull();
  });
});

describe('runOrchestrator — refinement loop (W.11)', () => {
  function readyRefinement(rawGoal: string) {
    return {
      enrichedGoal: `enriched: ${rawGoal}`,
      assumptions: [],
      questions: [],
      ready: true,
    };
  }

  function unreadyRefinement(rawGoal: string, iteration: number) {
    return {
      enrichedGoal: `iter-${iteration}: ${rawGoal}`,
      assumptions: ['single-user'],
      questions: [],
      clarifyingQuestions: [
        {
          id: 'Q1',
          text: 'Auth?',
          options: [
            { label: 'A', value: 'email' },
            { label: 'B', value: 'none' },
          ],
        },
      ],
      ready: false,
    };
  }

  it('skips refinement when ctx.refiner is omitted (backward compat)', async () => {
    const ctx = {
      db,
      runId: 'r1',
      goal: 'g',
      plan: plan([task('t1')]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      autoApprovePlan: true,
      executor: async (): Promise<RunResult> => okResult(),
    };
    const approval = approveSoon('r1:final-review');
    const [result] = await Promise.all([runOrchestrator(ctx), approval]);
    expect(result.finalState).toBe('COMPLETED');
    // No goal-refinement checkpoint was posted.
    expect(getCheckpoint(db, 'r1:goal-refinement:0')).toBeNull();
  });

  it('auto-advances to PLANNING when refiner returns ready=true (no checkpoint)', async () => {
    const refiner = vi.fn(async ({ rawGoal }: { rawGoal: string }) => readyRefinement(rawGoal));
    const ctx = {
      db,
      runId: 'r1',
      goal: 'build a todo app',
      plan: plan([task('t1')]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      autoApprovePlan: true,
      autoConfirmReadyRefinement: true,
      executor: async (): Promise<RunResult> => okResult(),
      refiner,
    };
    const approval = approveSoon('r1:final-review');
    const [result] = await Promise.all([runOrchestrator(ctx), approval]);
    expect(result.finalState).toBe('COMPLETED');
    expect(refiner).toHaveBeenCalledTimes(1);
    expect(getCheckpoint(db, 'r1:goal-refinement:0')).toBeNull();
    // The goal.refined event was emitted with ready=true.
    const events = listEventsByType(db, 'r1', 'goal.refined');
    expect(events).toHaveLength(1);
    const payload = JSON.parse(events[0]?.payload_json ?? '{}') as { ready: boolean };
    expect(payload.ready).toBe(true);
  });

  it('requires explicit confirmation for ready=true refinements by default', async () => {
    const refiner = vi.fn(async ({ rawGoal }: { rawGoal: string }) => readyRefinement(rawGoal));
    const ctx = {
      db,
      runId: 'r1',
      goal: 'build a todo app',
      plan: plan([task('t1')]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      autoApprovePlan: true,
      executor: async (): Promise<RunResult> => okResult(),
      refiner,
    };
    const confirmRefinement = (async () => {
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        if (getCheckpoint(db, 'r1:goal-refinement:0')) {
          const transitionsBeforeApproval = listEventsByType(db, 'r1', 'state.transition').map(
            (event) => (JSON.parse(event.payload_json ?? '{}') as { to: string }).to,
          );
          expect(transitionsBeforeApproval).not.toContain('PLANNING');
          answerCheckpoint(db, 'r1:goal-refinement:0', 'approve');
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error('ready refinement checkpoint never appeared');
    })();
    const finalApproval = approveSoon('r1:final-review');

    const [result] = await Promise.all([runOrchestrator(ctx), confirmRefinement, finalApproval]);

    expect(result.finalState).toBe('COMPLETED');
    expect(getCheckpoint(db, 'r1:goal-refinement:0')?.status).toBe('answered');
  });

  it('posts a goal-refinement checkpoint and re-calls refiner with section edits on comment', async () => {
    let calls = 0;
    const refiner = vi.fn(
      async ({
        rawGoal,
        sectionEdits,
      }: {
        rawGoal: string;
        sectionEdits?: Record<string, string>;
      }) => {
        calls += 1;
        // First call returns unready; second call (after comment) returns ready.
        if (calls === 1) return unreadyRefinement(rawGoal, 0);
        // Verify the comment was parsed into a section edit.
        expect(sectionEdits).toBeDefined();
        expect(sectionEdits!['prd:goals']).toContain('add latency');
        return readyRefinement(rawGoal);
      },
    );
    const ctx = {
      db,
      runId: 'r1',
      goal: 'todo app',
      plan: plan([task('t1')]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      autoApprovePlan: true,
      autoConfirmReadyRefinement: true,
      executor: async (): Promise<RunResult> => okResult(),
      refiner,
    };
    // Wait for the first refinement checkpoint, send a section-targeted comment.
    const refineComment = (async () => {
      await new Promise((r) => setTimeout(r, 50));
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        if (getCheckpoint(db, 'r1:goal-refinement:0')) {
          answerCheckpoint(db, 'r1:goal-refinement:0', 'comment:[prd:goals] add latency budget');
          return;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error('refinement checkpoint never appeared');
    })();
    const approval = approveSoon('r1:final-review');
    const [result] = await Promise.all([runOrchestrator(ctx), refineComment, approval]);
    expect(result.finalState).toBe('COMPLETED');
    expect(refiner).toHaveBeenCalledTimes(2);
    // The first goal-refinement checkpoint was answered (status moved off pending).
    expect(getCheckpoint(db, 'r1:goal-refinement:0')?.status).toBe('answered');
  });

  it('FAILS the run cleanly when the user rejects refinement', async () => {
    const refiner = vi.fn(async ({ rawGoal }: { rawGoal: string }) =>
      unreadyRefinement(rawGoal, 0),
    );
    const ctx = {
      db,
      runId: 'r1',
      goal: 'todo app',
      plan: plan([task('t1')]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      autoApprovePlan: true,
      autoConfirmReadyRefinement: true,
      executor: async (): Promise<RunResult> => okResult(),
      refiner,
    };
    const reject = (async () => {
      await new Promise((r) => setTimeout(r, 50));
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        if (getCheckpoint(db, 'r1:goal-refinement:0')) {
          answerCheckpoint(db, 'r1:goal-refinement:0', 'reject');
          return;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error('refinement checkpoint never appeared');
    })();
    const [result] = await Promise.all([runOrchestrator(ctx), reject]);
    expect(result.finalState).toBe('FAILED');
    expect(getRun(db, 'r1')?.status).toBe('FAILED');
    expect(refiner).toHaveBeenCalledTimes(1);
  });

  it('caps iterations at MAX_REFINEMENT_ITERATIONS and falls through to PLANNING', async () => {
    const refiner = vi.fn(async ({ rawGoal }: { rawGoal: string }) =>
      unreadyRefinement(rawGoal, 0),
    );
    const ctx = {
      db,
      runId: 'r1',
      goal: 'todo app',
      plan: plan([task('t1')]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      autoApprovePlan: true,
      executor: async (): Promise<RunResult> => okResult(),
      refiner,
    };
    // Comment three times in a row — never approve, never reject.
    const commentLoop = (async () => {
      for (let i = 0; i < 3; i += 1) {
        const id = `r1:goal-refinement:${i}`;
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          if (getCheckpoint(db, id)) {
            answerCheckpoint(db, id, `comment:[prd:goals] iteration ${i}`);
            break;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
      }
    })();
    const approval = approveSoon('r1:final-review');
    const [result] = await Promise.all([runOrchestrator(ctx), commentLoop, approval]);
    expect(result.finalState).toBe('COMPLETED');
    // Refiner called exactly MAX (3) times.
    expect(refiner).toHaveBeenCalledTimes(3);
    // Audit log records the cap-out.
    const events = listEventsByType(db, 'r1', 'goal.refined');
    const last = events.at(-1);
    const payload = JSON.parse(last?.payload_json ?? '{}') as { decision?: string };
    expect(payload.decision).toBe('iteration-cap');
  });
});

describe('runOrchestrator — PRD-driven planner (W.12.3)', () => {
  function readyRefinementWithPRD(rawGoal: string) {
    return {
      enrichedGoal: `enriched: ${rawGoal}`,
      assumptions: ['single-user'],
      questions: [],
      ready: true,
      prd: {
        overview: 'A minimal local app.',
        goals: ['create item fast'],
        userStories: [
          {
            id: 'US-001',
            title: 'Create',
            description: 'As a user I want X so that Y.',
            acceptanceCriteria: ['empty rejected'],
          },
        ],
        nonGoals: ['no sync'],
        successMetrics: ['tests pass'],
      },
      mvp: {
        pitch: 'Offline-first.',
        features: ['add'],
        deferred: ['auth'],
        scope: '~3 days',
      },
    };
  }

  it('completes a full INITIALIZED -> REFINING_GOAL -> PLANNING -> EXECUTING -> COMPLETED with planner', async () => {
    const refiner = vi.fn(async ({ rawGoal }: { rawGoal: string }) =>
      readyRefinementWithPRD(rawGoal),
    );
    const planner = vi.fn(async ({ refinement }: { refinement?: unknown }) => {
      // Verify the refinement (PRD/MVP) was threaded into the planner.
      expect(refinement).toBeDefined();
      return plan([task('t1')]);
    });
    const ctx = {
      db,
      runId: 'r1',
      goal: 'todo app',
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      autoApprovePlan: true,
      autoConfirmReadyRefinement: true,
      executor: async (): Promise<RunResult> => okResult(),
      refiner,
      planner,
    };
    const approval = approveSoon('r1:final-review');
    const [result] = await Promise.all([runOrchestrator(ctx), approval]);
    expect(result.finalState).toBe('COMPLETED');
    expect(refiner).toHaveBeenCalledTimes(1);
    expect(planner).toHaveBeenCalledTimes(1);
    // Planner saw the PRD via refinement.
    const plannerCall = (planner as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(plannerCall?.[0]?.refinement?.prd?.userStories).toHaveLength(1);
  });

  it('uses ctx.plan when no planner is supplied (backward compat)', async () => {
    const ctx = {
      db,
      runId: 'r1',
      goal: 'todo app',
      plan: plan([task('t1')]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      autoApprovePlan: true,
      executor: async (): Promise<RunResult> => okResult(),
    };
    const approval = approveSoon('r1:final-review');
    const [result] = await Promise.all([runOrchestrator(ctx), approval]);
    expect(result.finalState).toBe('COMPLETED');
  });

  it('throws when neither plan nor planner is supplied', async () => {
    const ctx = {
      db,
      runId: 'r1',
      goal: 'g',
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      autoApprovePlan: true,
      executor: async (): Promise<RunResult> => okResult(),
    };
    await expect(runOrchestrator(ctx)).rejects.toThrow(/ctx\.plan or ctx\.planner/);
  });

  it('planner overrides ctx.plan when both are supplied', async () => {
    const stubPlan = plan([task('stub-task')]);
    const llmPlan = plan([task('planner-task')]);
    const planner = vi.fn(async () => llmPlan);
    const ctx = {
      db,
      runId: 'r1',
      goal: 'todo',
      plan: stubPlan,
      planner,
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      autoApprovePlan: true,
      executor: async (taskRecv: Task): Promise<RunResult> => {
        expect(taskRecv.id).toBe('planner-task'); // not stub-task
        return okResult();
      },
    };
    const approval = approveSoon('r1:final-review');
    const [result] = await Promise.all([runOrchestrator(ctx), approval]);
    expect(result.finalState).toBe('COMPLETED');
    expect(planner).toHaveBeenCalledTimes(1);
  });
});

describe('runOrchestrator — Phase 2-A parallel multi-task path', () => {
  let repoRoot: string;
  let scratch: string;

  function git(cwd: string, args: string[]): void {
    const res = spawnSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' });
    if (res.status !== 0) {
      throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
    }
  }

  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-orch-parallel-'));
    repoRoot = path.join(scratch, 'repo');
    fs.mkdirSync(repoRoot);
    git(repoRoot, ['init', '--quiet', '--initial-branch=main']);
    git(repoRoot, ['config', 'user.email', 'beaver-test@example.com']);
    git(repoRoot, ['config', 'user.name', 'Beaver Test']);
    git(repoRoot, ['config', 'commit.gpgsign', 'false']);
    fs.writeFileSync(path.join(repoRoot, 'README.md'), '# test\n');
    git(repoRoot, ['add', '.']);
    git(repoRoot, ['commit', '--quiet', '-m', 'init']);
  });

  afterEach(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  /** Executor stub: writes a uniquely-named file in the per-task worktree.
   *  The production boundary must auto-commit it before integration. */
  function makeWritingExecutor(): (t: Task, opts?: { workdir?: string }) => Promise<RunResult> {
    return async (t, opts) => {
      const workdir = opts?.workdir ?? repoRoot;
      const file = path.join(workdir, `${t.id}.txt`);
      fs.writeFileSync(file, `task ${t.id}\n`);
      return okResult();
    };
  }

  it('runs every task in parallel and ends in COMPLETED via INTEGRATING', async () => {
    const ctx = {
      db,
      runId: 'r1',
      goal: 'g',
      plan: plan([task('t1'), task('t2'), task('t3')]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      autoApprovePlan: true,
      executor: makeWritingExecutor(),
      maxParallelTasks: 3,
      repoRoot,
    };

    // Heavier than the in-memory tests: real worktree and merge operations
    // can be delayed substantially by suite-level process contention. Keep
    // the deadline below Vitest's 60 s cap; approveSoon still fails early if
    // the run reaches a terminal state before posting the checkpoint.
    const approval = approveSoon('r1:final-review', 45_000);
    const [result] = await Promise.all([runOrchestrator(ctx), approval]);

    expect(result.finalState).toBe('COMPLETED');

    // All three task files landed on the user's main branch.
    expect(fs.existsSync(path.join(repoRoot, 't1.txt'))).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, 't2.txt'))).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, 't3.txt'))).toBe(true);

    // Audit ledger has per-task dispatched + completed + integrated events.
    expect(listEventsByType(db, 'r1', 'task.dispatched')).toHaveLength(3);
    const completedEvents = listEventsByType(db, 'r1', 'task.completed');
    expect(completedEvents).toHaveLength(3);
    expect(
      completedEvents.every(
        (event) =>
          (JSON.parse(event.payload_json ?? '{}') as { autoCommitted?: boolean }).autoCommitted ===
          true,
      ),
    ).toBe(true);
    const integratedEvents = listEventsByType(db, 'r1', 'task.integrated');
    expect(integratedEvents).toHaveLength(3);
    expect(
      integratedEvents.map(
        (event) => (JSON.parse(event.payload_json ?? '{}') as { taskId: string }).taskId,
      ),
    ).toEqual(['t1', 't2', 't3']);

    // FSM transitions include INTEGRATING — the parallel path's signature.
    const sequence = listEventsByType(db, 'r1', 'state.transition')
      .map((e) => JSON.parse(e.payload_json ?? '{}') as { to: string })
      .map((e) => e.to);
    expect(sequence).toContain('INTEGRATING');
    expect(sequence).toContain('FINAL_REVIEW_PENDING');
    expect(sequence).toContain('COMPLETED');
    // No REVIEWING transitions in the parallel path — per-task review
    // happens inside the worker pool, not as FSM events.
    expect(sequence).not.toContain('REVIEWING');
  });

  it('honors strict dependsOn — dependent task starts only after parent integrates', async () => {
    const startTimes = new Map<string, number>();
    const integrateTimes = new Map<string, number>();
    const ctx = {
      db,
      runId: 'r1',
      goal: 'g',
      plan: plan([task('parent'), { ...task('child'), dependsOn: ['parent'] }]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      autoApprovePlan: true,
      executor: async (t: Task, opts?: { workdir?: string }): Promise<RunResult> => {
        startTimes.set(t.id, Date.now());
        // Slow the parent down so the child is waiting on integrate.
        if (t.id === 'parent') await new Promise((r) => setTimeout(r, 100));
        const workdirPath = opts?.workdir ?? repoRoot;
        const file = path.join(workdirPath, `${t.id}.txt`);
        fs.writeFileSync(file, `task ${t.id}\n`);
        return okResult();
      },
      maxParallelTasks: 4,
      repoRoot,
    };

    // Hook the integrate event so we can compare timings.
    const approval = approveSoon('r1:final-review', 45_000);
    await Promise.all([runOrchestrator(ctx), approval]);

    const parentIntegrated = listEventsByType(db, 'r1', 'task.integrated').find(
      (e) => (JSON.parse(e.payload_json ?? '{}') as { taskId: string }).taskId === 'parent',
    );
    expect(parentIntegrated).toBeDefined();
    integrateTimes.set('parent', new Date(parentIntegrated!.ts).getTime());

    const parentStart = startTimes.get('parent');
    const childStart = startTimes.get('child');
    const parentInt = integrateTimes.get('parent');
    expect(parentStart).toBeDefined();
    expect(childStart).toBeDefined();
    expect(parentInt).toBeDefined();
    // Strict dependsOn = child's executor cannot start until parent
    // has integrated. The integrate event is server-side wall-clock,
    // so it's a strict-enough proxy.
    expect(childStart!).toBeGreaterThanOrEqual(parentInt!);
  });

  it('FAILS the run when a parallel task executor returns non-ok', async () => {
    const ctx = {
      db,
      runId: 'r1',
      goal: 'g',
      plan: plan([task('t1'), task('t2')]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 200,
      autoApprovePlan: true,
      executor: async (t: Task, opts?: { workdir?: string }): Promise<RunResult> => {
        if (t.id === 't2') return failedResult();
        const workdirPath = opts?.workdir ?? repoRoot;
        fs.writeFileSync(path.join(workdirPath, `${t.id}.txt`), 'x\n');
        return okResult();
      },
      maxParallelTasks: 2,
      repoRoot,
    };

    const result = await runOrchestrator(ctx);
    expect(result.finalState).toBe('FAILED');
    expect(getRun(db, 'r1')?.status).toBe('FAILED');
  });

  it('falls back to sequential mode when maxParallelTasks=1 (no INTEGRATING transition)', async () => {
    const ctx = {
      db,
      runId: 'r1',
      goal: 'g',
      plan: plan([task('t1'), task('t2')]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      autoApprovePlan: true,
      executor: async (received: Task, opts?: { workdir?: string }): Promise<RunResult> => {
        fs.writeFileSync(
          path.join(opts?.workdir ?? repoRoot, `${received.id}.txt`),
          'uncommitted\n',
        );
        return okResult();
      },
      maxParallelTasks: 1,
      repoRoot,
    };

    const approval = approveSoon('r1:final-review', 45_000);
    const [result] = await Promise.all([runOrchestrator(ctx), approval]);
    expect(result.finalState).toBe('COMPLETED');
    const sequence = listEventsByType(db, 'r1', 'state.transition')
      .map((e) => JSON.parse(e.payload_json ?? '{}') as { to: string })
      .map((e) => e.to);
    // Sequential path has REVIEWING; INTEGRATING never appears.
    expect(sequence).toContain('REVIEWING');
    expect(sequence).not.toContain('INTEGRATING');
    expect(listEventsByType(db, 'r1', 'task.integrated')).toHaveLength(2);
    expect(fs.existsSync(path.join(repoRoot, 't1.txt'))).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, 't2.txt'))).toBe(true);
  });
});

describe('runOrchestrator — plan-approval (Sprint A)', () => {
  it('posts a plan-approval checkpoint and waits for approve when autoApprovePlan is unset', async () => {
    const ctx = {
      db,
      runId: 'r1',
      goal: 'g',
      plan: plan([task('t1')]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      planApprovalTimeoutMs: 5_000,
      executor: async (): Promise<RunResult> => okResult(),
    };
    const planApproval = approveSoon('r1:plan-approval');
    const finalApproval = approveSoon('r1:final-review');
    const [result] = await Promise.all([runOrchestrator(ctx), planApproval, finalApproval]);

    expect(result.finalState).toBe('COMPLETED');
    const cp = getCheckpoint(db, 'r1:plan-approval');
    expect(cp).not.toBeNull();
    expect(cp?.kind).toBe('plan-approval');
    expect(cp?.prompt).toMatch(/Plan ready for approval/);
    expect(cp?.prompt).toMatch(/Tasks \(1\)/);
    expect(cp?.status).toBe('answered');

    const events = listEventsByType(db, 'r1', 'plan.approved');
    expect(events).toHaveLength(1);
  });

  it('ABORTS the run when the user rejects the plan', async () => {
    const ctx = {
      db,
      runId: 'r1',
      goal: 'g',
      plan: plan([task('t1')]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      planApprovalTimeoutMs: 5_000,
      executor: async (): Promise<RunResult> => okResult(),
    };
    const reject = (async () => {
      await new Promise((r) => setTimeout(r, 50));
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        if (getCheckpoint(db, 'r1:plan-approval')) {
          answerCheckpoint(db, 'r1:plan-approval', 'reject');
          return;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error('plan-approval checkpoint never appeared');
    })();
    const [result] = await Promise.all([runOrchestrator(ctx), reject]);

    expect(result.finalState).toBe('ABORTED');
    expect(getRun(db, 'r1')?.status).toBe('ABORTED');
    const events = listEventsByType(db, 'r1', 'plan.rejected');
    expect(events).toHaveLength(1);
    // Executor never ran because the plan wasn't approved.
    expect(listEventsByType(db, 'r1', 'review.verdict')).toHaveLength(0);
  });

  it('autoApprovePlan: true skips the checkpoint entirely', async () => {
    const ctx = {
      db,
      runId: 'r1',
      goal: 'g',
      plan: plan([task('t1')]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      autoApprovePlan: true,
      executor: async (): Promise<RunResult> => okResult(),
    };
    const finalApproval = approveSoon('r1:final-review');
    const [result] = await Promise.all([runOrchestrator(ctx), finalApproval]);

    expect(result.finalState).toBe('COMPLETED');
    expect(getCheckpoint(db, 'r1:plan-approval')).toBeNull();
  });

  it('BEAVER_AUTO_APPROVE_PLAN=1 env overrides and skips the checkpoint', async () => {
    const prior = process.env['BEAVER_AUTO_APPROVE_PLAN'];
    process.env['BEAVER_AUTO_APPROVE_PLAN'] = '1';
    try {
      const ctx = {
        db,
        runId: 'r1',
        goal: 'g',
        plan: plan([task('t1')]),
        runsRoot: workdir,
        pollIntervalMs: 25,
        pollTimeoutMs: 5_000,
        // Note: autoApprovePlan not set; env should win.
        executor: async (): Promise<RunResult> => okResult(),
      };
      const finalApproval = approveSoon('r1:final-review');
      const [result] = await Promise.all([runOrchestrator(ctx), finalApproval]);

      expect(result.finalState).toBe('COMPLETED');
      expect(getCheckpoint(db, 'r1:plan-approval')).toBeNull();
    } finally {
      if (prior === undefined) delete process.env['BEAVER_AUTO_APPROVE_PLAN'];
      else process.env['BEAVER_AUTO_APPROVE_PLAN'] = prior;
    }
  });
});

describe('runOrchestrator — wikiQuery hint (Sprint C)', () => {
  it('prepends a [hint] line to the plan-approval prompt when wikiQuery returns a hint', async () => {
    const wikiQuery = vi.fn(async () => ({
      hint: 'last similar plan stalled at task t2 because of flaky tests',
      sourcePages: ['decisions/2026-04-01-test-flake.md'],
    }));
    const ctx = {
      db,
      runId: 'r1',
      goal: 'g',
      plan: plan([task('t1')]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      planApprovalTimeoutMs: 5_000,
      executor: async (): Promise<RunResult> => okResult(),
      wikiQuery,
    };
    const planApproval = approveSoon('r1:plan-approval');
    const finalApproval = approveSoon('r1:final-review');
    await Promise.all([runOrchestrator(ctx), planApproval, finalApproval]);

    expect(wikiQuery).toHaveBeenCalledWith(
      'plan-approval',
      expect.objectContaining({ goal: 'g', taskCount: 1 }),
    );
    const cp = getCheckpoint(db, 'r1:plan-approval');
    expect(cp?.prompt).toMatch(/^\[hint\] last similar plan stalled/);
    expect(cp?.prompt).toMatch(/decisions\/2026-04-01-test-flake\.md/);
  });

  it('falls back to the plain prompt when wikiQuery returns no hint', async () => {
    const wikiQuery = vi.fn(async () => ({ sourcePages: [] }));
    const ctx = {
      db,
      runId: 'r1',
      goal: 'g',
      plan: plan([task('t1')]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      planApprovalTimeoutMs: 5_000,
      executor: async (): Promise<RunResult> => okResult(),
      wikiQuery,
    };
    const planApproval = approveSoon('r1:plan-approval');
    const finalApproval = approveSoon('r1:final-review');
    await Promise.all([runOrchestrator(ctx), planApproval, finalApproval]);

    const cp = getCheckpoint(db, 'r1:plan-approval');
    expect(cp?.prompt).not.toMatch(/^\[hint\]/);
    expect(cp?.prompt).toMatch(/Plan ready for approval/);
  });

  it('swallows wikiQuery errors so a flaky wiki cannot block a checkpoint', async () => {
    const wikiQuery = vi.fn(async () => {
      throw new Error('wiki LLM timed out');
    });
    const ctx = {
      db,
      runId: 'r1',
      goal: 'g',
      plan: plan([task('t1')]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      planApprovalTimeoutMs: 5_000,
      executor: async (): Promise<RunResult> => okResult(),
      wikiQuery,
    };
    const planApproval = approveSoon('r1:plan-approval');
    const finalApproval = approveSoon('r1:final-review');
    const [result] = await Promise.all([runOrchestrator(ctx), planApproval, finalApproval]);

    expect(result.finalState).toBe('COMPLETED');
    const cp = getCheckpoint(db, 'r1:plan-approval');
    expect(cp?.prompt).toMatch(/Plan ready for approval/);
    expect(cp?.prompt).not.toMatch(/^\[hint\]/);
  });
});

describe('runOrchestrator — PRD draft persistence (Sprint v0.2 M1.3b)', () => {
  function readyRefinement(rawGoal: string) {
    return {
      enrichedGoal: `enriched: ${rawGoal}`,
      assumptions: ['solo user'],
      questions: [],
      ready: true,
      prd: {
        overview: 'one-line app overview.',
        goals: ['ship fast', 'be small'],
        userStories: [
          {
            id: 'US-1',
            title: 'Use it',
            description: 'As a user, I want to add an item.',
            acceptanceCriteria: ['empty input rejected', 'item appears in list'],
          },
        ],
        nonGoals: ['no auth'],
        successMetrics: ['load < 1s'],
      },
      mvp: {
        pitch: 'Two-screen demo.',
        features: ['add screen', 'list screen'],
        deferred: ['edit'],
        scope: '1-2 days',
      },
    };
  }

  it('writes <repoRoot>/.beaver/prd-draft.md when ctx.repoRoot is set and refiner runs', async () => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-prd-draft-'));
    try {
      const refiner = vi.fn(async ({ rawGoal }: { rawGoal: string }) => readyRefinement(rawGoal));
      const ctx = {
        db,
        runId: 'r1',
        goal: 'build a tiny todo',
        plan: plan([task('t1')]),
        runsRoot: workdir,
        pollIntervalMs: 25,
        pollTimeoutMs: 5_000,
        autoApprovePlan: true,
        autoConfirmReadyRefinement: true,
        executor: async (): Promise<RunResult> => okResult(),
        refiner,
        repoRoot,
      };
      const approval = approveSoon('r1:final-review');
      const [result] = await Promise.all([runOrchestrator(ctx), approval]);
      expect(result.finalState).toBe('COMPLETED');

      const draftPath = path.join(repoRoot, '.beaver', 'prd-draft.md');
      expect(fs.existsSync(draftPath)).toBe(true);
      const body = fs.readFileSync(draftPath, 'utf8');
      expect(body).toMatch(/## Summary/);
      expect(body).toMatch(/## Acceptance/);
      expect(body).toMatch(/- \[ \]/);
      expect(body).toMatch(/build a tiny todo/);
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('does NOT write prd-draft.md when ctx.repoRoot is unset', async () => {
    // Sequential test path with no repoRoot. We can't directly assert
    // a file was not written without owning the path, so we instead
    // verify the orchestrator completes cleanly when render would fail
    // (no repoRoot → skip path) — the absence of an exception is the
    // signal. The previous test covers the positive path.
    const refiner = vi.fn(async ({ rawGoal }: { rawGoal: string }) => readyRefinement(rawGoal));
    const ctx = {
      db,
      runId: 'r1',
      goal: 'g',
      plan: plan([task('t1')]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      autoApprovePlan: true,
      autoConfirmReadyRefinement: true,
      executor: async (): Promise<RunResult> => okResult(),
      refiner,
      // repoRoot: deliberately omitted
    };
    const approval = approveSoon('r1:final-review');
    const [result] = await Promise.all([runOrchestrator(ctx), approval]);
    expect(result.finalState).toBe('COMPLETED');
    expect(refiner).toHaveBeenCalledTimes(1);
  });

  it('overwrites prd-draft.md on each refiner iteration', async () => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-prd-iter-'));
    try {
      let calls = 0;
      const refiner = vi.fn(async ({ rawGoal }: { rawGoal: string }) => {
        calls += 1;
        if (calls === 1) {
          return {
            enrichedGoal: 'iter-1',
            assumptions: [],
            questions: [],
            clarifyingQuestions: [
              {
                id: 'Q1',
                text: 'auth?',
                options: [
                  { label: 'A', value: 'email' },
                  { label: 'B', value: 'none' },
                ],
              },
            ],
            ready: false,
          };
        }
        return readyRefinement(rawGoal);
      });
      const ctx = {
        db,
        runId: 'r1',
        goal: 'todo app',
        plan: plan([task('t1')]),
        runsRoot: workdir,
        pollIntervalMs: 25,
        pollTimeoutMs: 5_000,
        autoApprovePlan: true,
        autoConfirmReadyRefinement: true,
        executor: async (): Promise<RunResult> => okResult(),
        refiner,
        repoRoot,
      };
      // Send a comment so refiner runs a second time.
      const refineComment = (async () => {
        await new Promise((r) => setTimeout(r, 50));
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline) {
          if (getCheckpoint(db, 'r1:goal-refinement:0')) {
            answerCheckpoint(db, 'r1:goal-refinement:0', 'comment:[prd:goals] add latency budget');
            return;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        throw new Error('refinement checkpoint never appeared');
      })();
      const approval = approveSoon('r1:final-review');
      const [result] = await Promise.all([runOrchestrator(ctx), refineComment, approval]);
      expect(result.finalState).toBe('COMPLETED');

      const body = fs.readFileSync(path.join(repoRoot, '.beaver', 'prd-draft.md'), 'utf8');
      // Final write came from the iter-2 readyRefinement, so the body
      // should be the full PRD (not the iter-1 unready stub).
      expect(body).toMatch(/one-line app overview/);
      expect(body).not.toMatch(/iter-1/);
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

describe('runOrchestrator — PRD freeze on goal-refinement approve (Sprint v0.2 M1.5)', () => {
  function unreadyRefinement() {
    return {
      enrichedGoal: 'enriched',
      assumptions: ['solo'],
      questions: [],
      clarifyingQuestions: [
        {
          id: 'Q1',
          text: 'auth?',
          options: [
            { label: 'A', value: 'email' },
            { label: 'B', value: 'none' },
          ],
        },
      ],
      ready: false,
      // v0.2 M2 freeze gate requires a real prd object; otherwise
      // the orchestrator skips the freeze and the v0.1 plan path
      // takes over. Include a minimal one so this M1.5 test still
      // exercises the freeze branch.
      prd: {
        overview: 'short',
        goals: ['g1'],
        userStories: [
          {
            id: 'US-1',
            title: 't',
            description: 'As a user, I want X.',
            acceptanceCriteria: ['it works'],
          },
        ],
        nonGoals: ['no'],
        successMetrics: ['m'],
      },
    };
  }

  it('freezes prd-draft.md → prd.md and inserts a prd_runs row when the user approves', async () => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-prd-freeze-'));
    try {
      const refiner = vi.fn(async () => unreadyRefinement());
      const ctx = {
        db,
        runId: 'r1',
        goal: 'todo app',
        plan: plan([task('t1')]),
        runsRoot: workdir,
        pollIntervalMs: 25,
        pollTimeoutMs: 5_000,
        autoApprovePlan: true,
        autoConfirmReadyRefinement: true,
        executor: async (): Promise<RunResult> => okResult(),
        refiner,
        repoRoot,
      };
      const approveRefinement = (async () => {
        await new Promise((r) => setTimeout(r, 50));
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline) {
          if (getCheckpoint(db, 'r1:goal-refinement:0')) {
            answerCheckpoint(db, 'r1:goal-refinement:0', 'approve');
            return;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        throw new Error('refinement checkpoint never appeared');
      })();
      const finalApproval = approveSoon('r1:final-review');
      const [result] = await Promise.all([runOrchestrator(ctx), approveRefinement, finalApproval]);
      expect(result.finalState).toBe('COMPLETED');

      // The freeze produced prd.md + PROMPT.md.
      const prdPath = path.join(repoRoot, '.beaver', 'prd.md');
      const promptPath = path.join(repoRoot, '.beaver', 'PROMPT.md');
      expect(fs.existsSync(prdPath)).toBe(true);
      expect(fs.existsSync(promptPath)).toBe(true);
      expect(fs.readFileSync(promptPath, 'utf8')).toContain('You are Beaver.');
      expect(fs.readFileSync(prdPath, 'utf8')).toMatch(/## Summary/);

      // And inserted exactly one prd_runs row.
      const prdRows = db.prepare('SELECT * FROM prd_runs WHERE run_id = ?').all('r1') as Array<{
        id: string;
        run_id: string;
        prd_path: string;
        prompt_path: string;
      }>;
      expect(prdRows).toHaveLength(1);
      expect(prdRows[0]?.id).toMatch(/^prd-/);
      expect(prdRows[0]?.prd_path).toBe(prdPath);
      expect(prdRows[0]?.prompt_path).toBe(promptPath);

      // Audit event recorded.
      expect(listEventsByType(db, 'r1', 'prd.frozen')).toHaveLength(1);
      expect(listEventsByType(db, 'r1', 'prd.freeze_failed')).toHaveLength(0);
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('also freezes when refiner returns ready=true (auto-approve path)', async () => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-prd-ready-'));
    try {
      const refiner = vi.fn(async ({ rawGoal }: { rawGoal: string }) => ({
        enrichedGoal: `enriched: ${rawGoal}`,
        assumptions: [],
        questions: [],
        ready: true,
        prd: {
          overview: 'x',
          goals: ['g'],
          userStories: [
            {
              id: 'US-1',
              title: 't',
              description: 'As a u, I want it.',
              acceptanceCriteria: ['ok'],
            },
          ],
          nonGoals: ['n'],
          successMetrics: ['s'],
        },
      }));
      const ctx = {
        db,
        runId: 'r1',
        goal: 'todo',
        plan: plan([task('t1')]),
        runsRoot: workdir,
        pollIntervalMs: 25,
        pollTimeoutMs: 5_000,
        autoApprovePlan: true,
        autoConfirmReadyRefinement: true,
        executor: async (): Promise<RunResult> => okResult(),
        refiner,
        repoRoot,
      };
      const approval = approveSoon('r1:final-review');
      const [result] = await Promise.all([runOrchestrator(ctx), approval]);
      expect(result.finalState).toBe('COMPLETED');
      expect(fs.existsSync(path.join(repoRoot, '.beaver', 'prd.md'))).toBe(true);
      expect(listEventsByType(db, 'r1', 'prd.frozen')).toHaveLength(1);
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('records prd.freeze_failed when prd-draft.md is missing but does not abort the run', async () => {
    // We make the orchestrator skip writePrdDraft by replacing
    // fs.promises.writeFile? Simpler: pass a refiner that returns
    // ready=true on the FIRST call, and delete prd-draft.md before
    // the freeze runs. Because writePrdDraft is fire-and-forget
    // (`void`), we can't reliably interleave; instead, check the
    // failure path by manually deleting after the run starts is
    // racy. Use a fake refiner whose own fs side-effects clear the
    // draft to simulate an atomic delete from another process.
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-prd-fail-'));
    try {
      const refiner = vi.fn(async ({ rawGoal }: { rawGoal: string }) => {
        // Deliberately wipe .beaver/ AFTER the orchestrator's
        // writePrdDraft would have run. Since writePrdDraft is
        // fire-and-forget, we wait one tick to give it a chance
        // to land, then delete it before approve fires the freeze.
        await new Promise((r) => setTimeout(r, 30));
        const beaverDir = path.join(repoRoot, '.beaver');
        if (fs.existsSync(beaverDir)) {
          fs.rmSync(beaverDir, { recursive: true, force: true });
        }
        return {
          enrichedGoal: `enriched: ${rawGoal}`,
          assumptions: [],
          questions: [],
          ready: true,
          // Include a real prd so the v0.2 freeze gate fires.
          prd: {
            overview: 'x',
            goals: ['g'],
            userStories: [
              {
                id: 'US-1',
                title: 't',
                description: 'As a u, I want it.',
                acceptanceCriteria: ['ok'],
              },
            ],
            nonGoals: ['n'],
            successMetrics: ['s'],
          },
        };
      });
      const ctx = {
        db,
        runId: 'r1',
        goal: 'todo',
        plan: plan([task('t1')]),
        runsRoot: workdir,
        pollIntervalMs: 25,
        pollTimeoutMs: 5_000,
        autoApprovePlan: true,
        autoConfirmReadyRefinement: true,
        executor: async (): Promise<RunResult> => okResult(),
        refiner,
        repoRoot,
      };
      const approval = approveSoon('r1:final-review');
      const [result] = await Promise.all([runOrchestrator(ctx), approval]);
      // Run must still complete; freeze failure is best-effort.
      expect(result.finalState).toBe('COMPLETED');
      // Either the write succeeded (race won) or the freeze recorded
      // a failure event. Either way the run is terminal.
      const failed = listEventsByType(db, 'r1', 'prd.freeze_failed');
      const succeeded = listEventsByType(db, 'r1', 'prd.frozen');
      expect(failed.length + succeeded.length).toBeGreaterThanOrEqual(1);
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

describe('runOrchestrator — PRD confirm gate guard (Sprint v0.2 M1.6)', () => {
  function unreadyRefinement() {
    return {
      enrichedGoal: 'enriched',
      assumptions: [],
      questions: [],
      clarifyingQuestions: [
        {
          id: 'Q1',
          text: 'auth?',
          options: [
            { label: 'A', value: 'email' },
            { label: 'B', value: 'none' },
          ],
        },
      ],
      ready: false,
      prd: {
        overview: 'x',
        goals: ['g'],
        userStories: [
          {
            id: 'US-1',
            title: 't',
            description: 'As a u, I want it.',
            acceptanceCriteria: ['ok'],
          },
        ],
        nonGoals: ['n'],
        successMetrics: ['s'],
      },
    };
  }

  it('prd.frozen audit event always precedes the first plan-approval / EXECUTING transition', async () => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-prd-guard-'));
    try {
      const refiner = vi.fn(async () => unreadyRefinement());
      const ctx = {
        db,
        runId: 'r1',
        goal: 'g',
        plan: plan([task('t1')]),
        runsRoot: workdir,
        pollIntervalMs: 25,
        pollTimeoutMs: 5_000,
        autoApprovePlan: true,
        executor: async (): Promise<RunResult> => okResult(),
        refiner,
        repoRoot,
      };
      const approveRefinement = (async () => {
        await new Promise((r) => setTimeout(r, 50));
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline) {
          if (getCheckpoint(db, 'r1:goal-refinement:0')) {
            answerCheckpoint(db, 'r1:goal-refinement:0', 'approve');
            return;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        throw new Error('refinement checkpoint never appeared');
      })();
      const finalApproval = approveSoon('r1:final-review');
      const [result] = await Promise.all([runOrchestrator(ctx), approveRefinement, finalApproval]);
      expect(result.finalState).toBe('COMPLETED');

      // M1.6 guard: the prd.frozen audit row must appear strictly
      // before the first state.transition into EXECUTING, proving
      // the FSM did not reach coding before the PRD was committed.
      const allEvents = listEventsByRun(db, 'r1');
      const frozenIdx = allEvents.findIndex((e) => e.type === 'prd.frozen');
      expect(frozenIdx).toBeGreaterThanOrEqual(0);
      const firstExecutingIdx = allEvents.findIndex((e) => {
        if (e.type !== 'state.transition') return false;
        const payload = JSON.parse(e.payload_json ?? '{}') as { to?: string };
        return payload.to === 'EXECUTING';
      });
      expect(firstExecutingIdx).toBeGreaterThan(frozenIdx);
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('does not transition to PLANNING when the user rejects the goal-refinement checkpoint', async () => {
    const refiner = vi.fn(async () => unreadyRefinement());
    const ctx = {
      db,
      runId: 'r1',
      goal: 'g',
      plan: plan([task('t1')]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 200,
      autoApprovePlan: true,
      executor: async (): Promise<RunResult> => okResult(),
      refiner,
    };
    const reject = (async () => {
      await new Promise((r) => setTimeout(r, 50));
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        if (getCheckpoint(db, 'r1:goal-refinement:0')) {
          answerCheckpoint(db, 'r1:goal-refinement:0', 'reject');
          return;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    })();
    const [result] = await Promise.all([runOrchestrator(ctx), reject]);
    expect(result.finalState).toBe('FAILED');

    // No PLANNING / EXECUTING / plan-approval ever fired.
    const transitions = listEventsByType(db, 'r1', 'state.transition').map(
      (e) => (JSON.parse(e.payload_json ?? '{}') as { to: string }).to,
    );
    expect(transitions).not.toContain('PLANNING');
    expect(transitions).not.toContain('EXECUTING');
    expect(getCheckpoint(db, 'r1:plan-approval')).toBeNull();
  });
});

describe('runOrchestrator — v0.1 happy path regression (Sprint v0.2 M1.7)', () => {
  it('drives a single-task plan with no refiner and no PRD artifacts (v0.1 contract)', async () => {
    // The legacy v0.1 path: caller passes a pre-built plan, no
    // refiner. Goal-refinement, PRD draft writes, and PRD freeze
    // must all be skipped. The run still completes through the
    // existing planner → executor → reviewer → final-review loop.
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-v01-regression-'));
    try {
      const ctx = {
        db,
        runId: 'r1',
        goal: 'add a route',
        plan: plan([task('t1')]),
        runsRoot: workdir,
        pollIntervalMs: 25,
        pollTimeoutMs: 5_000,
        autoApprovePlan: true,
        executor: async (): Promise<RunResult> => okResult(),
        repoRoot,
        // No refiner, no planner, no wikiQuery — pure v0.1 contract.
      };
      const approval = approveSoon('r1:final-review');
      const [result] = await Promise.all([runOrchestrator(ctx), approval]);
      expect(result.finalState).toBe('COMPLETED');

      // No PRD artifacts on disk because the refiner did not run.
      expect(fs.existsSync(path.join(repoRoot, '.beaver', 'prd-draft.md'))).toBe(false);
      expect(fs.existsSync(path.join(repoRoot, '.beaver', 'prd.md'))).toBe(false);
      expect(fs.existsSync(path.join(repoRoot, '.beaver', 'PROMPT.md'))).toBe(false);

      // No prd_runs row, no prd.frozen audit event.
      const prdRows = db
        .prepare('SELECT count(*) as c FROM prd_runs WHERE run_id = ?')
        .get('r1') as {
        c: number;
      };
      expect(prdRows.c).toBe(0);
      expect(listEventsByType(db, 'r1', 'prd.frozen')).toHaveLength(0);
      expect(listEventsByType(db, 'r1', 'goal.refined')).toHaveLength(0);

      // FSM walked the v0.1 sequence: PLANNING → EXECUTING → … → COMPLETED.
      const transitions = listEventsByType(db, 'r1', 'state.transition').map(
        (e) => (JSON.parse(e.payload_json ?? '{}') as { to: string }).to,
      );
      expect(transitions[0]).toBe('PLANNING');
      expect(transitions).toContain('EXECUTING');
      expect(transitions).toContain('REVIEWING');
      expect(transitions).toContain('FINAL_REVIEW_PENDING');
      expect(transitions[transitions.length - 1]).toBe('COMPLETED');
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('uses the legacy stub plan when neither plan nor planner is supplied AND the legacy single-task path runs', async () => {
    // From api.ts perspective: when BEAVER_PLANNER is unset and req.plan
    // is omitted, Beaver builds a stubPlanFor(goal) single-task plan.
    // This reproduces that flow at the orchestrator level by passing a
    // single-task plan and no planner. v0.1 callers see no behaviour
    // change from M1.x changes.
    const ctx = {
      db,
      runId: 'r1',
      goal: 'do the thing',
      plan: plan([task('t1')]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      autoApprovePlan: true,
      executor: async (t: Task): Promise<RunResult> => {
        expect(t.id).toBe('t1');
        return okResult();
      },
    };
    const approval = approveSoon('r1:final-review');
    const [result] = await Promise.all([runOrchestrator(ctx), approval]);
    expect(result.finalState).toBe('COMPLETED');
  });
});

describe('runOrchestrator — crash + replay rebuilds FSM state', () => {
  it('replaying state.transition events reconstructs the last state', async () => {
    // Drive a happy run to completion, then prove that replaying the
    // persisted state.transition events rebuilds the same final state via
    // the same `transition` function the loop uses.
    const ctx = {
      db,
      runId: 'r1',
      goal: 'g',
      plan: plan([task('t1')]),
      runsRoot: workdir,
      pollIntervalMs: 25,
      pollTimeoutMs: 5_000,
      autoApprovePlan: true,
      executor: async (): Promise<RunResult> => okResult(),
    };
    const approval = approveSoon('r1:final-review');
    await Promise.all([runOrchestrator(ctx), approval]);

    const all = listEventsByRun(db, 'r1').filter((e) => e.type === 'state.transition');
    expect(all.length).toBeGreaterThan(0);

    let state: RunState = 'INITIALIZED';
    for (const row of all) {
      const ev = JSON.parse(row.payload_json ?? '{}') as {
        from: RunState;
        to: RunState;
        event: string;
      };
      // Reapply the same event via the FSM; it must yield the recorded `to`.
      // For FAIL/ABORT we synthesize the reason — the loop's payload omits it.
      const payload =
        ev.event === 'FAIL' || ev.event === 'ABORT'
          ? { type: ev.event as 'FAIL' | 'ABORT', reason: 'replay' }
          : { type: ev.event as Exclude<string, 'FAIL' | 'ABORT'> };
      const replayed = transition(state, payload as Parameters<typeof transition>[1]);
      expect(replayed).toBe(ev.to);
      state = replayed;
    }
    expect(state).toBe('COMPLETED');
  });
});
