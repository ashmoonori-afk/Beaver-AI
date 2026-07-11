import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  BEAVER_COMMON_CORE_PROMPT,
  BEAVER_IMMUTABLE_POLICY_ENVELOPE,
  ClaudeCodeAdapter,
  CodexAdapter,
  DEFAULT_MODEL_PROMPT_PRESETS,
  DEFAULT_ROLE_PROMPTS,
  PlanSchema,
  closeDb,
  getRun,
  insertRate,
  listCostsByRun,
  listEventsByRun,
  openDb,
  runMigrations,
  type Db,
  type ModelRecommender,
  type ProviderAdapter,
  type RunOptions,
  type TaskRole,
} from '@beaver-ai/core';

import { Beaver } from './api.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOCK_CLI = path.join(HERE, '..', '..', 'core', 'src', 'providers', '_test', 'mock-cli.js');
const FIXTURES = path.join(HERE, '..', '..', 'core', 'src', 'providers', '_test', 'fixtures');
const CODEX_FIXTURE = path.join(FIXTURES, 'prompt-dogfood-codex.json');
const CLAUDE_FIXTURE = path.join(FIXTURES, 'prompt-dogfood-claude.json');

const CODEX_TASK_PROMPT =
  'DOGFOOD_CODEX_TASK: inspect the disposable workspace without changing tracked files.';
const CLAUDE_TASK_PROMPT =
  'DOGFOOD_CLAUDE_TASK: review the disposable workspace without changing tracked files.';
const TRIAL_COUNT = 3;

const CONTROL_ENV_KEYS = [
  'BEAVER_PROVIDER',
  'BEAVER_REFINER',
  'BEAVER_PLANNER',
  'BEAVER_REVIEWER',
  'BEAVER_ALWAYS_ACCEPT',
  'BEAVER_MAX_PARALLEL_TASKS',
  'BEAVER_NO_FALLBACK',
] as const;

interface CapturedCall {
  provider: 'claude-code' | 'codex';
  model: string | undefined;
  prompt: string;
  systemPrompt: string;
  workdir: string;
}

interface TrialEvidence {
  runId: string;
  codexPromptHash: string;
  claudePromptHash: string;
  totalUsd: number;
}

const dogfoodRecommender: ModelRecommender = async ({ candidates }) => {
  const profile = (id: string): string => {
    const candidate = candidates.find((item) => item.id === id);
    if (!candidate) throw new Error(`dogfood candidate missing: ${id}`);
    return candidate.id;
  };
  const roleProfile = (role: TaskRole): string =>
    role === 'coder' ? profile('codex/default') : profile('claude-code/sonnet-4.6');

  return {
    version: 1,
    orchestrator: {
      profileId: profile('claude-code/best'),
      reason: 'frontier dogfood orchestrator',
      confidence: 1,
    },
    roles: (['planner', 'coder', 'reviewer', 'tester', 'integrator', 'summarizer'] as const).map(
      (role) => ({
        role,
        profileId: roleProfile(role),
        reason: `deterministic dogfood route for ${role}`,
        confidence: 1,
      }),
    ),
    notes: [],
  };
};

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd, encoding: 'utf8' }).trim();
}

function initDisposableRepo(root: string): { head: string; tree: string } {
  git(root, ['init', '--quiet']);
  git(root, ['config', 'user.email', 'dogfood@beaver.invalid']);
  git(root, ['config', 'user.name', 'Beaver Dogfood']);
  fs.writeFileSync(path.join(root, '.gitignore'), '.beaver/\n', 'utf8');
  fs.writeFileSync(path.join(root, 'sentinel.txt'), 'tracked dogfood sentinel\n', 'utf8');
  git(root, ['add', '.gitignore', 'sentinel.txt']);
  git(root, ['commit', '--quiet', '-m', 'dogfood baseline']);
  return {
    head: git(root, ['rev-parse', 'HEAD']),
    tree: git(root, ['rev-parse', 'HEAD^{tree}']),
  };
}

function promptTuning(presetId: string): string {
  const tuning = DEFAULT_MODEL_PROMPT_PRESETS.find(
    (preset) => preset.id === presetId,
  )?.tuningSection;
  if (!tuning) throw new Error(`dogfood prompt tuning missing: ${presetId}`);
  return tuning;
}

function expectedSystemPrompt(presetId: string, role: TaskRole): string {
  return (
    [
      BEAVER_IMMUTABLE_POLICY_ENVELOPE.trim(),
      BEAVER_COMMON_CORE_PROMPT.trim(),
      `## Model tuning\n\n${promptTuning(presetId).trim()}`,
      `## Role\n\n${DEFAULT_ROLE_PROMPTS[role].trim()}`,
    ].join('\n\n') + '\n'
  );
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function captureAdapter(
  provider: CapturedCall['provider'],
  delegate: ProviderAdapter,
  calls: CapturedCall[],
): ProviderAdapter {
  return {
    name: delegate.name,
    capabilities: delegate.capabilities,
    ...(delegate.promptDeliveryMode !== undefined
      ? { promptDeliveryMode: delegate.promptDeliveryMode }
      : {}),
    cost: (usage) => delegate.cost(usage),
    run: async (options: RunOptions) => {
      calls.push({
        provider,
        model: options.model,
        prompt: options.prompt,
        systemPrompt: options.systemPrompt ?? '',
        workdir: options.workdir,
      });
      return delegate.run(options);
    },
  };
}

function parsePayload<T>(payloadJson: string | null): T {
  if (payloadJson === null) throw new Error('dogfood event is missing payload_json');
  return JSON.parse(payloadJson) as T;
}

async function runTrial(trial: number): Promise<TrialEvidence> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `beaver-prompt-dogfood-${trial}-`));
  const dbPath = path.join(root, '.beaver', 'beaver.db');
  let db: Db | null = null;

  try {
    const baseline = initDisposableRepo(root);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    db = openDb({ path: dbPath });
    runMigrations(db);
    for (const [provider, model] of [
      ['codex', 'dogfood-codex'],
      ['claude-code', 'dogfood-claude'],
    ] as const) {
      insertRate(db, {
        provider,
        model,
        tokens_in_per_usd: 1_000_000,
        tokens_out_per_usd: 1_000_000,
        effective_from: '2026-01-01T00:00:00Z',
      });
    }

    const calls: CapturedCall[] = [];
    const codex = captureAdapter(
      'codex',
      new CodexAdapter({
        cliPath: process.execPath,
        defaultArgs: [MOCK_CLI, CODEX_FIXTURE],
        db,
        providerForRate: 'codex',
      }),
      calls,
    );
    const claude = captureAdapter(
      'claude-code',
      new ClaudeCodeAdapter({
        cliPath: process.execPath,
        defaultArgs: [MOCK_CLI, CLAUDE_FIXTURE],
        db,
        providerForRate: 'claude-code',
      }),
      calls,
    );

    const plan = PlanSchema.parse({
      version: 1,
      goal: 'Dogfood Beaver model-family prompt composition',
      tasks: [
        {
          id: 'codex-coder',
          role: 'coder',
          goal: 'Exercise the Codex prompt preset',
          prompt: CODEX_TASK_PROMPT,
          dependsOn: [],
          acceptanceCriteria: ['the Codex prompt probe succeeds'],
          capabilitiesNeeded: [],
          providerHint: 'claude-code',
        },
        {
          id: 'claude-reviewer',
          role: 'reviewer',
          goal: 'Exercise the Claude prompt preset',
          prompt: CLAUDE_TASK_PROMPT,
          dependsOn: ['codex-coder'],
          acceptanceCriteria: ['the Claude prompt probe succeeds'],
          capabilitiesNeeded: [],
          providerHint: 'codex',
        },
      ],
      createdAt: '2026-07-11T00:00:00.000Z',
    });
    const beaver = new Beaver({
      rootPath: root,
      dbPath,
      codexAdapter: codex,
      claudeAdapter: claude,
      modelRecommender: dogfoodRecommender,
      autoApproveModelRoutes: true,
      autoApprovePlan: true,
      autoApproveFinalReview: true,
      disableWikiHints: true,
    });

    const outcome = await beaver.run({ goal: plan.goal, plan });
    const events = listEventsByRun(db, outcome.runId);

    expect(outcome.finalState, JSON.stringify({ outcome, calls, events }, null, 2)).toBe(
      'COMPLETED',
    );
    expect(outcome.providers).toEqual(['codex', 'claude-code']);
    expect(outcome.routes).toEqual([
      expect.objectContaining({
        taskId: 'codex-coder',
        role: 'coder',
        source: 'recommendation',
        profileId: 'codex/default',
        provider: 'codex',
        promptPresetId: 'beaver-codex',
        routeSetId: outcome.approvedRouteSetId,
      }),
      expect.objectContaining({
        taskId: 'claude-reviewer',
        role: 'reviewer',
        source: 'recommendation',
        profileId: 'claude-code/sonnet-4.6',
        provider: 'claude-code',
        promptPresetId: 'beaver-claude',
        routeSetId: outcome.approvedRouteSetId,
      }),
    ]);
    expect(calls).toHaveLength(2);

    const codexCall = calls[0]!;
    const claudeCall = calls[1]!;
    const expectedCodexSystem = expectedSystemPrompt('beaver-codex', 'coder');
    const expectedClaudeSystem = expectedSystemPrompt('beaver-claude', 'reviewer');
    expect(codexCall).toMatchObject({
      provider: 'codex',
      model: 'codex',
      prompt: CODEX_TASK_PROMPT,
      systemPrompt: expectedCodexSystem,
    });
    expect(claudeCall).toMatchObject({
      provider: 'claude-code',
      model: 'claude-sonnet-4-6',
      prompt: CLAUDE_TASK_PROMPT,
      systemPrompt: expectedClaudeSystem,
    });
    expect(codexCall.systemPrompt).not.toContain(promptTuning('beaver-claude'));
    expect(codexCall.systemPrompt).not.toContain(DEFAULT_ROLE_PROMPTS.reviewer);
    expect(claudeCall.systemPrompt).not.toContain(promptTuning('beaver-codex'));
    expect(claudeCall.systemPrompt).not.toContain(DEFAULT_ROLE_PROMPTS.coder);

    const approval = events.find((event) => event.type === 'model.routes.approved');
    expect(approval).toBeDefined();
    const routeEvents = events.filter((event) => event.type === 'model.route.selected');
    const promptEvents = events.filter((event) => event.type === 'prompt.resolved');
    expect(routeEvents).toHaveLength(2);
    expect(promptEvents).toHaveLength(2);
    for (const event of [...routeEvents, ...promptEvents]) {
      expect(event.id).toBeGreaterThan(approval!.id);
    }

    type PromptPayload = {
      taskId?: string;
      profileId: string;
      promptPresetId: string | null;
      routeSetId?: string;
      deliveryMode: 'system-append' | 'user-prefix';
      hashScope: string;
      componentManifest: Array<{
        kind: string;
        id: string;
        order: number;
        sha256: string;
      }>;
      sha256: string;
    };
    const promptByTask = new Map(
      promptEvents.map((event) => {
        const payload = parsePayload<PromptPayload>(event.payload_json);
        return [payload.taskId, payload] as const;
      }),
    );
    const codexPrompt = promptByTask.get('codex-coder');
    const claudePrompt = promptByTask.get('claude-reviewer');
    expect(codexPrompt).toEqual(
      expect.objectContaining({
        profileId: 'codex/default',
        promptPresetId: 'beaver-codex',
        routeSetId: outcome.approvedRouteSetId,
        deliveryMode: 'user-prefix',
        hashScope: 'beaver-composed-instruction',
        sha256: sha256(expectedCodexSystem),
      }),
    );
    expect(claudePrompt).toEqual(
      expect.objectContaining({
        profileId: 'claude-code/sonnet-4.6',
        promptPresetId: 'beaver-claude',
        routeSetId: outcome.approvedRouteSetId,
        deliveryMode: 'user-prefix',
        hashScope: 'beaver-composed-instruction',
        sha256: sha256(expectedClaudeSystem),
      }),
    );
    for (const [payload, presetId] of [
      [codexPrompt!, 'beaver-codex'],
      [claudePrompt!, 'beaver-claude'],
    ] as const) {
      expect(payload.componentManifest.map(({ kind, id, order }) => ({ kind, id, order }))).toEqual(
        [
          { kind: 'policy-envelope', id: 'beaver.policy-envelope', order: 0 },
          { kind: 'execution-core', id: 'beaver.execution-core', order: 1 },
          { kind: 'model-tuning', id: `model-preset.${presetId}.tuning`, order: 2 },
          { kind: 'role', id: 'invocation.role', order: 3 },
        ],
      );
      expect(payload.componentManifest[0]!.sha256).toBe(
        sha256(BEAVER_IMMUTABLE_POLICY_ENVELOPE.trim()),
      );
      expect(payload.componentManifest[1]!.sha256).toBe(sha256(BEAVER_COMMON_CORE_PROMPT.trim()));
      for (const component of payload.componentManifest) {
        expect(component.sha256).toMatch(/^[a-f0-9]{64}$/);
      }
    }
    expect(codexPrompt!.sha256).not.toBe(claudePrompt!.sha256);

    const costs = listCostsByRun(db, outcome.runId);
    expect(costs).toHaveLength(2);
    expect(costs).toEqual([
      expect.objectContaining({
        provider: 'codex',
        model: 'dogfood-codex',
        tokens_in: 64,
        tokens_out: 24,
      }),
      expect.objectContaining({
        provider: 'claude-code',
        model: 'dogfood-claude',
        tokens_in: 80,
        tokens_out: 12,
      }),
    ]);
    expect(costs[0]!.usd).toBeCloseTo(0.000088, 12);
    expect(costs[1]!.usd).toBeCloseTo(0.000092, 12);
    const totalUsd = costs.reduce((total, cost) => total + cost.usd, 0);
    expect(totalUsd).toBeCloseTo(0.00018, 12);
    expect(getRun(db, outcome.runId)?.spent_usd).toBeCloseTo(0.00018, 12);

    expect(git(root, ['rev-parse', 'HEAD'])).toBe(baseline.head);
    expect(git(root, ['rev-parse', 'HEAD^{tree}'])).toBe(baseline.tree);
    expect(git(root, ['status', '--porcelain', '--untracked-files=all'])).toBe('');
    const worktreeCount = git(root, ['worktree', 'list', '--porcelain'])
      .split('\n')
      .filter((line) => line.startsWith('worktree ')).length;
    expect(worktreeCount).toBe(1);
    expect(git(root, ['branch', '--list', 'beaver/*'])).toBe('');
    for (const call of calls) expect(fs.existsSync(call.workdir)).toBe(false);

    return {
      runId: outcome.runId,
      codexPromptHash: codexPrompt!.sha256,
      claudePromptHash: claudePrompt!.sha256,
      totalUsd,
    };
  } finally {
    if (db !== null) closeDb(db);
    fs.rmSync(root, { recursive: true, force: true });
    expect(fs.existsSync(root)).toBe(false);
  }
}

describe('Beaver-on-Beaver prompt dogfood', () => {
  it('preserves approved senpi-style prompt injection across three clean trials', async () => {
    const previousEnv = new Map(CONTROL_ENV_KEYS.map((key) => [key, process.env[key]]));
    for (const key of CONTROL_ENV_KEYS) delete process.env[key];

    try {
      const trials: TrialEvidence[] = [];
      for (let trial = 1; trial <= TRIAL_COUNT; trial += 1) {
        trials.push(await runTrial(trial));
      }

      expect(new Set(trials.map((trial) => trial.runId)).size).toBe(TRIAL_COUNT);
      expect(new Set(trials.map((trial) => trial.codexPromptHash)).size).toBe(1);
      expect(new Set(trials.map((trial) => trial.claudePromptHash)).size).toBe(1);
      for (const trial of trials) expect(trial.totalUsd).toBeCloseTo(0.00018, 12);
    } finally {
      for (const [key, value] of previousEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }, 60_000);
});
