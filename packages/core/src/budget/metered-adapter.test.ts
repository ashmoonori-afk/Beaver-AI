import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { AgentEvent } from '../types/event.js';
import type { Capabilities, ProviderAdapter, RunOptions, RunResult } from '../types/provider.js';
import type { CostEstimate, Usage } from '../types/usage.js';
import { getAgent } from '../workspace/dao/agents.js';
import { getCostTickTotals } from '../workspace/dao/cost_ticks.js';
import { listCostsByRun } from '../workspace/dao/costs.js';
import { listEventsByRun } from '../workspace/dao/events.js';
import { getRun } from '../workspace/dao/runs.js';
import { getTask } from '../workspace/dao/tasks.js';
import { closeDb, openDb, type Db } from '../workspace/db.js';
import { runMigrations } from '../workspace/migrate.js';

import { BudgetAccountingError, BudgetExceededError, BudgetManager } from './manager.js';
import { MeteredProviderAdapter } from './metered-adapter.js';

let db: Db;

beforeEach(() => {
  db = openDb({ path: ':memory:' });
  runMigrations(db);
  db.exec(`
    INSERT INTO projects (id, name, root_path, created_at)
      VALUES ('p1', 'p', '/', '2026-07-10T00:00:00Z');
    INSERT INTO runs (id, project_id, goal, status, started_at, budget_usd)
      VALUES ('r1', 'p1', 'g', 'RUNNING', '2026-07-10T00:00:00Z', 1.0);
    INSERT INTO tasks (id, run_id, role, status, budget_usd)
      VALUES ('t1', 'r1', 'coder', 'RUNNING', 0.5);
    INSERT INTO agents (id, task_id, provider, worktree_path, branch, status, budget_usd)
      VALUES ('a1', 't1', 'fake', '/wt', 'beaver/a1', 'RUNNING', 0.4);
  `);
});

afterEach(() => closeDb(db));

describe('MeteredProviderAdapter', () => {
  it('caps every call by the tightest remaining budget and atomically accumulates spend', async () => {
    const delegate = new QueueAdapter([
      usageResult(100, 100),
      usageResult(100, 50),
      usageResult(50, 50),
    ]);
    const manager = new BudgetManager({
      db,
      runId: 'r1',
      taskId: 't1',
      agentId: 'a1',
      warnThresholdPct: 50,
      now: () => new Date('2026-07-10T00:00:00Z'),
    });
    const metered = new MeteredProviderAdapter(delegate, manager);
    const observed: AgentEvent[] = [];

    await expect(
      metered.run({ prompt: 'one', workdir: '/', onEvent: (event) => observed.push(event) }),
    ).resolves.toMatchObject({ status: 'ok' });
    await expect(metered.run({ prompt: 'two', workdir: '/' })).resolves.toMatchObject({
      status: 'ok',
    });
    await expect(metered.run({ prompt: 'three', workdir: '/' })).resolves.toMatchObject({
      status: 'budget_exceeded',
    });

    expect(delegate.budgets[0]).toBeCloseTo(0.4, 10);
    expect(delegate.budgets[1]).toBeCloseTo(0.2, 10);
    expect(delegate.budgets[2]).toBeCloseTo(0.05, 10);
    expect(listCostsByRun(db, 'r1')).toHaveLength(3);
    expect(listCostsByRun(db, 'r1').map((row) => row.task_id)).toEqual(['t1', 't1', 't1']);
    expect(getRun(db, 'r1')?.spent_usd).toBeCloseTo(0.45, 10);
    expect(getTask(db, 't1')?.spent_usd).toBeCloseTo(0.45, 10);
    expect(getAgent(db, 'a1')?.spent_usd).toBeCloseTo(0.45, 10);
    expect(getCostTickTotals(db, 'r1').usd).toBeCloseTo(0.45, 10);

    const eventTypes = listEventsByRun(db, 'r1').map((event) => event.type);
    expect(eventTypes.filter((type) => type === 'budget.usage.recorded')).toHaveLength(3);
    expect(eventTypes).toContain('budget.threshold.reached');
    expect(eventTypes).toContain('budget.exceeded');
    expect(observed.map((event) => event.type)).toContain('budget.usage.recorded');

    await expect(metered.run({ prompt: 'blocked', workdir: '/' })).rejects.toBeInstanceOf(
      BudgetExceededError,
    );
    expect(delegate.calls).toBe(3);
    expect(listEventsByRun(db, 'r1').at(-1)?.type).toBe('budget.invocation.rejected');
  });

  it('enforces a task budget without requiring an agent row', async () => {
    db.prepare('UPDATE tasks SET budget_usd = 0.15 WHERE id = ?').run('t1');
    const delegate = new QueueAdapter([usageResult(100, 100)]);
    const metered = new MeteredProviderAdapter(
      delegate,
      new BudgetManager({ db, runId: 'r1', taskId: 't1' }),
    );

    const result = await metered.run({ prompt: 'task', workdir: '/' });
    expect(result.status).toBe('budget_exceeded');
    expect(listCostsByRun(db, 'r1')[0]).toMatchObject({ task_id: 't1', agent_id: null });
    expect(getTask(db, 't1')?.spent_usd).toBeCloseTo(0.2, 10);
  });

  it('fails closed when usage cannot be priced and records a typed audit event', async () => {
    const delegate = new QueueAdapter([usageResult(10, 10)]);
    delegate.costError = new Error('missing rate');
    const metered = new MeteredProviderAdapter(delegate, new BudgetManager({ db, runId: 'r1' }));

    await expect(metered.run({ prompt: 'unpriced', workdir: '/' })).rejects.toBeInstanceOf(
      BudgetAccountingError,
    );
    expect(listCostsByRun(db, 'r1')).toEqual([]);
    expect(listEventsByRun(db, 'r1').map((event) => event.type)).toContain(
      'budget.accounting.failed',
    );
  });

  it('persists streamed usage before rethrowing a provider failure', async () => {
    const delegate = new ThrowingUsageAdapter();
    const metered = new MeteredProviderAdapter(
      delegate,
      new BudgetManager({ db, runId: 'r1', taskId: 't1' }),
    );

    await expect(metered.run({ prompt: 'fail', workdir: '/' })).rejects.toThrow(
      'provider exploded',
    );
    expect(listCostsByRun(db, 'r1')).toHaveLength(1);
    expect(listCostsByRun(db, 'r1')[0]).toMatchObject({
      tokens_in: 25,
      tokens_out: 25,
      usd: 0.05,
      task_id: 't1',
    });
  });

  it('rejects a task from another run before invoking the provider', async () => {
    db.exec(`
      INSERT INTO runs (id, project_id, goal, status, started_at, budget_usd)
        VALUES ('r2', 'p1', 'other', 'RUNNING', '2026-07-10T00:00:00Z', 1.0);
      INSERT INTO tasks (id, run_id, role, status, budget_usd)
        VALUES ('t2', 'r2', 'coder', 'RUNNING', 0.5);
    `);
    const delegate = new QueueAdapter([usageResult(10, 10)]);
    const metered = new MeteredProviderAdapter(
      delegate,
      new BudgetManager({ db, runId: 'r1', taskId: 't2' }),
    );

    await expect(metered.run({ prompt: 'wrong run', workdir: '/' })).rejects.toBeInstanceOf(
      BudgetAccountingError,
    );
    expect(delegate.calls).toBe(0);
  });
});

class QueueAdapter implements ProviderAdapter {
  readonly name = 'fake';
  readonly capabilities: Capabilities = ['streaming'];
  calls = 0;
  budgets: number[] = [];
  costError: Error | null = null;

  constructor(private readonly results: RunResult[]) {}

  async run(opts: RunOptions): Promise<RunResult> {
    this.calls += 1;
    this.budgets.push(opts.budget?.usd ?? Number.NaN);
    const result = this.results.shift();
    if (!result) throw new Error('no queued result');
    return result;
  }

  cost(usage: Usage): CostEstimate {
    if (this.costError) throw this.costError;
    return {
      usd: (usage.tokensIn + usage.tokensOut) / 1000,
      tokensIn: usage.tokensIn,
      tokensOut: usage.tokensOut,
    };
  }
}

class ThrowingUsageAdapter implements ProviderAdapter {
  readonly name = 'fake';
  readonly capabilities: Capabilities = ['streaming'];

  async run(opts: RunOptions): Promise<RunResult> {
    opts.onEvent?.({
      ts: '2026-07-10T00:00:00Z',
      source: 'fake',
      type: 'agent.usage',
      payload: { tokensIn: 25, tokensOut: 25, model: 'fake-model' },
    });
    throw new Error('provider exploded');
  }

  cost(usage: Usage): CostEstimate {
    return {
      usd: (usage.tokensIn + usage.tokensOut) / 1000,
      tokensIn: usage.tokensIn,
      tokensOut: usage.tokensOut,
    };
  }
}

function usageResult(tokensIn: number, tokensOut: number): RunResult {
  return {
    status: 'ok',
    summary: 'done',
    artifacts: [],
    usage: { tokensIn, tokensOut, model: 'fake-model' },
    rawTranscriptPath: '/tmp/transcript.jsonl',
  };
}
