import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProviderAdapter, RunOptions, RunResult } from '../types/provider.js';
import { closeDb, openDb, type Db } from '../workspace/db.js';
import { runMigrations } from '../workspace/migrate.js';
import { listPrdTasksByRunId } from '../workspace/dao/prd_tasks.js';
import { listEventsByType } from '../workspace/dao/events.js';

import { dispatchPrdTasks, MAX_PRD_TASK_ATTEMPTS } from './dispatcher.js';
import { collectWorkspaceDiff } from '../review/evidence.js';
import type { PrdReviewResult } from './reviewer.js';

let db: Db;
let repoRoot: string;

beforeEach(() => {
  db = openDb({ path: ':memory:' });
  runMigrations(db);
  db.exec(
    "INSERT INTO projects (id, name, root_path, created_at) VALUES ('p1', 'p', '/', '2026-04-29T00:00:00Z')",
  );
  db.exec(
    "INSERT INTO runs (id, project_id, goal, status, started_at, budget_usd) VALUES ('r1', 'p1', 'g', 'INITIALIZED', '2026-04-29T00:00:00Z', 20)",
  );
  db.exec(
    "INSERT INTO prd_runs (id, run_id, frozen_at, prd_path, prompt_path) VALUES ('prd-1', 'r1', '2026-04-29T00:00:01Z', '/tmp/prd.md', '/tmp/PROMPT.md')",
  );
  repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-disp-'));
  fs.mkdirSync(path.join(repoRoot, '.beaver'), { recursive: true });
});

afterEach(() => {
  closeDb(db);
  fs.rmSync(repoRoot, { recursive: true, force: true });
});

function writePrd(items: string[]): void {
  const body =
    '## Summary\nx\n\n## Background\ny\n\n## Users\n- u\n\n## Goals\n- g\n\n## Non-goals\n- n\n\n## Solution sketch\n- s\n\n## Acceptance\n' +
    items.map((t) => `- [ ] ${t}`).join('\n') +
    '\n\n## Risks\n- r\n';
  fs.writeFileSync(path.join(repoRoot, '.beaver', 'prd.md'), body, 'utf8');
}

function makeStubAdapter(summaries: string[]): ProviderAdapter {
  let i = 0;
  return {
    name: 'stub',
    capabilities: ['file-edit'],
    async run(_opts: RunOptions): Promise<RunResult> {
      const summary = summaries[Math.min(i, summaries.length - 1)] ?? 'noop';
      i += 1;
      return {
        status: 'ok',
        summary,
        artifacts: [],
        usage: { tokensIn: 1, tokensOut: 1, model: 'stub' },
        rawTranscriptPath: '/tmp/x',
      };
    },
    cost() {
      return { usd: 0, tokensIn: 0, tokensOut: 0 };
    },
  };
}

describe('dispatchPrdTasks', () => {
  it('collects real tracked and untracked diff evidence while excluding Beaver state', async () => {
    const git = (args: string[]): void => {
      const result = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
      if (result.status !== 0) throw new Error(result.stderr);
    };
    git(['init', '--quiet']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(repoRoot, 'tracked.ts'), 'before\n');
    git(['add', 'tracked.ts']);
    git(['commit', '--quiet', '-m', 'base']);

    fs.writeFileSync(path.join(repoRoot, 'tracked.ts'), 'after\n');
    fs.writeFileSync(path.join(repoRoot, 'new.ts'), 'new file\n');
    fs.writeFileSync(path.join(repoRoot, '.beaver', 'internal.log'), 'private state\n');

    const evidence = await collectWorkspaceDiff(repoRoot);
    expect(evidence).toContain('tracked.ts');
    expect(evidence).toContain('new.ts');
    expect(evidence).not.toContain('internal.log');
  });

  it('seeds prd_tasks from the workspace prd.md and runs them all to done', async () => {
    writePrd(['Add /health endpoint.', 'Add /version endpoint.']);
    const adapter = makeStubAdapter(['diff for /health', 'diff for /version']);
    const reviewer = vi.fn(
      async (): Promise<PrdReviewResult> => ({
        verdict: 'pass',
        reason: 'matches',
      }),
    );
    const result = await dispatchPrdTasks({
      db,
      runId: 'r1',
      prdRunId: 'prd-1',
      repoRoot,
      adapter,
      reviewer,
    });
    expect(result.totalTasks).toBe(2);
    expect(result.completed).toBe(2);
    expect(result.failed).toBe(0);
    expect(reviewer).toHaveBeenCalledTimes(2);
    const rows = listPrdTasksByRunId(db, 'r1');
    expect(rows.every((r) => r.status === 'done')).toBe(true);

    // prd.md checkboxes were toggled to [x].
    const body = fs.readFileSync(path.join(repoRoot, '.beaver', 'prd.md'), 'utf8');
    expect(body).toMatch(/- \[x\] Add \/health endpoint/);
    expect(body).toMatch(/- \[x\] Add \/version endpoint/);
  });

  it('runs PRD tasks in a worktree, commits agent edits, and integrates them', async () => {
    const git = (args: string[]): void => {
      const result = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
      if (result.status !== 0) throw new Error(result.stderr);
    };
    git(['init', '--quiet', '--initial-branch=main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(repoRoot, 'README.md'), 'base\n');
    git(['add', 'README.md']);
    git(['commit', '--quiet', '-m', 'base']);
    writePrd(['Add feature.ts.']);

    const adapter: ProviderAdapter = {
      name: 'writer',
      capabilities: ['file-edit'],
      async run(options): Promise<RunResult> {
        fs.writeFileSync(
          path.join(options.workdir, 'feature.ts'),
          'export const feature = true;\n',
        );
        return {
          status: 'ok',
          summary: 'wrote feature.ts',
          artifacts: [],
          usage: { tokensIn: 1, tokensOut: 1, model: 'stub' },
          rawTranscriptPath: '/tmp/transcript',
        };
      },
      cost(usage) {
        return { usd: 0, tokensIn: usage.tokensIn, tokensOut: usage.tokensOut };
      },
    };
    const reviewer = vi.fn(async (reviewInput): Promise<PrdReviewResult> => {
      expect(reviewInput.diff).toContain('feature.ts');
      return { verdict: 'pass', reason: 'diff proves the change' };
    });

    const result = await dispatchPrdTasks({
      db,
      runId: 'r1',
      prdRunId: 'prd-1',
      repoRoot,
      adapter,
      reviewer,
    });

    expect(result).toMatchObject({ completed: 1, failed: 0 });
    expect(fs.readFileSync(path.join(repoRoot, 'feature.ts'), 'utf8')).toContain('feature');
    expect(listEventsByType(db, 'r1', 'task.integrated')).toHaveLength(1);
    expect(fs.existsSync(path.join(repoRoot, '.beaver', 'worktrees', 'r1', 'prd-0'))).toBe(false);
  });

  it('retries up to MAX_PRD_TASK_ATTEMPTS then marks failed and stops', async () => {
    writePrd(['One.', 'Two.']);
    const adapter = makeStubAdapter(['diff', 'diff', 'diff', 'diff', 'diff']);
    const reviewer = vi.fn(
      async (): Promise<PrdReviewResult> => ({
        verdict: 'fail',
        reason: 'no',
        retryHint: 'try harder',
      }),
    );
    const result = await dispatchPrdTasks({
      db,
      runId: 'r1',
      prdRunId: 'prd-1',
      repoRoot,
      adapter,
      reviewer,
    });
    expect(result.completed).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.firstFailedTaskId).toBeDefined();
    // Reviewer called MAX_PRD_TASK_ATTEMPTS times for the FIRST task only;
    // the second task never starts because the dispatcher stops on fail.
    expect(reviewer).toHaveBeenCalledTimes(MAX_PRD_TASK_ATTEMPTS);
  });

  it('exercises a fail → retry → pass cycle (PRD M2 exit-criteria)', async () => {
    writePrd(['Add the thing.']);
    const adapter = makeStubAdapter(['attempt 0', 'attempt 1']);
    let called = 0;
    const reviewer = vi.fn(async (): Promise<PrdReviewResult> => {
      called += 1;
      if (called === 1) return { verdict: 'fail', reason: 'wrong', retryHint: 'fix it' };
      return { verdict: 'pass', reason: 'now correct' };
    });
    const result = await dispatchPrdTasks({
      db,
      runId: 'r1',
      prdRunId: 'prd-1',
      repoRoot,
      adapter,
      reviewer,
    });
    expect(result.completed).toBe(1);
    expect(result.failed).toBe(0);
    const rows = listPrdTasksByRunId(db, 'r1');
    expect(rows[0]?.attempt_count).toBe(2); // first fail, then pass
  });

  it('--always-accept mode (reviewer omitted) marks every task done after one coder call', async () => {
    writePrd(['First.', 'Second.', 'Third.']);
    const adapter = makeStubAdapter(['a', 'b', 'c']);
    const result = await dispatchPrdTasks({
      db,
      runId: 'r1',
      prdRunId: 'prd-1',
      repoRoot,
      adapter,
      // reviewer deliberately omitted.
    });
    expect(result.completed).toBe(3);
    expect(result.failed).toBe(0);
  });

  it('is idempotent under crash + replay (running rows reset to pending)', async () => {
    writePrd(['One.', 'Two.']);
    // Simulate a crash mid-task by manually inserting a row in
    // 'running' state, then running the dispatcher.
    const adapter = makeStubAdapter(['diff', 'diff']);
    const reviewer = vi.fn(
      async (): Promise<PrdReviewResult> => ({
        verdict: 'pass',
        reason: 'ok',
      }),
    );
    // First run: seed + complete one task.
    let attempt = 0;
    const flakyReviewer = vi.fn(async (): Promise<PrdReviewResult> => {
      attempt += 1;
      if (attempt === 1) return { verdict: 'pass', reason: 'first ok' };
      return { verdict: 'pass', reason: 'second ok' };
    });
    await dispatchPrdTasks({
      db,
      runId: 'r1',
      prdRunId: 'prd-1',
      repoRoot,
      adapter,
      reviewer: flakyReviewer,
    });
    // Manually set the LAST done task back to running to simulate
    // a process crash while it was in flight. SQLite's UPDATE
    // doesn't allow ORDER BY/LIMIT without compile flags, so we
    // resolve the id first.
    const lastDone = db
      .prepare(
        "SELECT id FROM prd_tasks WHERE run_id = 'r1' AND status = 'done' ORDER BY idx DESC LIMIT 1",
      )
      .get() as { id: string } | undefined;
    if (lastDone) {
      db.prepare("UPDATE prd_tasks SET status = 'running' WHERE id = ?").run(lastDone.id);
    }
    // Replay.
    const result2 = await dispatchPrdTasks({
      db,
      runId: 'r1',
      prdRunId: 'prd-1',
      repoRoot,
      adapter: makeStubAdapter(['replayed diff']),
      reviewer,
    });
    expect(result2.failed).toBe(0);
    const rows = listPrdTasksByRunId(db, 'r1');
    expect(rows.every((r) => r.status === 'done')).toBe(true);
  });
});
