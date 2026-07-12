// Library API E2E test using a mock-cli-driven ClaudeCodeAdapter.
// Verifies a goal flows through PLANNING -> EXECUTING -> REVIEWING ->
// FINAL_REVIEW_PENDING -> COMPLETED end-to-end without any real LLM CLI.

import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import {
  ClaudeCodeAdapter,
  CodexAdapter,
  DEFAULT_MODEL_PROMPT_PRESETS,
  PlanSchema,
  PromptPresetRegistry,
  answer as answerCheckpoint,
  insertRate,
  listCostsByRun,
  listEventsByRun,
  listEventsByType,
  listLogLinesSince,
  listPendingCheckpoints,
  listTasksByRun,
  getRun,
  openDb,
  closeDb,
  runMigrations,
  type ModelRecommender,
  type ProviderAdapter,
  type RunOptions,
  type RunResult,
  type TaskRole,
} from '@beaver-ai/core';

import { Beaver, providerForGoal } from './api.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOCK_CLI = path.join(HERE, '..', '..', 'core', 'src', 'providers', '_test', 'mock-cli.js');
const FX_DIR = path.join(HERE, '..', '..', 'core', 'src', 'providers', '_test', 'fixtures');

let tmpDir: string;
let dbPath: string;

const testModelRecommender: ModelRecommender = async ({ candidates, bootstrapAdvisor }) => {
  const chooseForRole = (role: TaskRole) => {
    const preferred =
      role === 'coder'
        ? candidates.find((candidate) => candidate.provider === 'codex')
        : candidates.find((candidate) => candidate.id === 'claude-code/sonnet-4.6');
    return preferred ?? candidates[0]!;
  };
  return {
    version: 1,
    orchestrator: {
      profileId: bootstrapAdvisor.id,
      reason: 'best eligible control-plane profile in the constrained catalog',
      confidence: 1,
    },
    roles: (['planner', 'coder', 'reviewer', 'tester', 'integrator', 'summarizer'] as const).map(
      (role) => ({
        role,
        profileId: chooseForRole(role).id,
        reason: `fixture route for ${role}`,
        confidence: 1,
      }),
    ),
    notes: [],
  };
};

const MODEL_APPROVAL_OPTIONS = {
  autoApproveModelRoutes: true,
  modelRecommender: testModelRecommender,
} as const;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-api-'));
  dbPath = path.join(tmpDir, '.beaver', 'beaver.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const db = openDb({ path: dbPath });
  runMigrations(db);
  insertRate(db, {
    provider: 'claude-code',
    model: 'test-model',
    tokens_in_per_usd: 1_000_000,
    tokens_out_per_usd: 1_000_000,
    effective_from: '2026-01-01T00:00:00Z',
  });
  insertRate(db, {
    provider: 'codex',
    model: 'codex-test',
    tokens_in_per_usd: 1_000_000,
    tokens_out_per_usd: 1_000_000,
    effective_from: '2026-01-01T00:00:00Z',
  });
  closeDb(db);
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('Beaver.run() — W.12.4 auto-inject refiner+planner', () => {
  it('explicit refiner option is threaded into the orchestrator', async () => {
    const db = openDb({ path: dbPath });
    try {
      const adapter = new ClaudeCodeAdapter({
        cliPath: process.execPath,
        defaultArgs: [MOCK_CLI, path.join(FX_DIR, 'claude-normal.json')],
        db,
        providerForRate: 'claude-code',
      });
      let refinerCalls = 0;
      let createdRunId = '';
      const beaver = new Beaver({
        ...MODEL_APPROVAL_OPTIONS,
        rootPath: tmpDir,
        dbPath,
        claudeAdapter: adapter,
        onRunCreated: ({ runId }) => {
          createdRunId = runId;
        },
        refiner: async () => {
          expect(listEventsByType(db, createdRunId, 'model.routes.approved')).toHaveLength(1);
          refinerCalls += 1;
          return { enrichedGoal: 'go', assumptions: [], questions: [], ready: true };
        },
      });
      const r = await beaver.run({ goal: 'do a thing' });
      expect(refinerCalls).toBe(1);
      expect(r.finalState).toBe('COMPLETED');
    } finally {
      closeDb(db);
    }
  }, 30_000);

  it('runs the bootstrap advisor read-only outside the repo and uses the approved planner role', async () => {
    const previousPlanner = process.env.BEAVER_PLANNER;
    process.env.BEAVER_PLANNER = 'llm';
    const calls: RunOptions[] = [];
    const recommendation = {
      version: 1,
      orchestrator: {
        profileId: 'claude-code/best',
        reason: 'frontier control-plane reasoning',
        confidence: 1,
      },
      roles: (['planner', 'coder', 'reviewer', 'tester', 'integrator', 'summarizer'] as const).map(
        (role) => ({
          role,
          profileId: role === 'planner' ? 'claude-code/sonnet-4.6' : 'claude-code/best',
          reason: `approved ${role} route`,
          confidence: 1,
        }),
      ),
      notes: [],
    };
    const planned = {
      version: 1,
      goal: 'secure routing',
      tasks: [
        {
          id: 'implement',
          role: 'coder',
          goal: 'implement',
          prompt: 'implement',
          dependsOn: [],
          acceptanceCriteria: ['done'],
          capabilitiesNeeded: [],
        },
      ],
      createdAt: '2026-07-11T00:00:00.000Z',
    };
    const messages = [JSON.stringify(recommendation), JSON.stringify(planned), 'done'];
    const adapter: ProviderAdapter = {
      name: 'claude-code',
      capabilities: [],
      cost: (usage) => ({ usd: 0, tokensIn: usage.tokensIn, tokensOut: usage.tokensOut }),
      run: async (options): Promise<RunResult> => {
        calls.push({ ...options });
        const message = messages.shift()!;
        return {
          status: 'ok',
          summary: message,
          finalAssistantMessage: message,
          artifacts: [],
          usage: { tokensIn: 0, tokensOut: 0, model: options.model ?? 'test-model' },
          rawTranscriptPath: path.join(options.workdir, 'transcript.jsonl'),
        };
      },
    };

    try {
      const beaver = new Beaver({
        rootPath: tmpDir,
        dbPath,
        claudeAdapter: adapter,
        autoApproveModelRoutes: true,
      });
      const result = await beaver.run({ goal: 'secure routing' });

      expect(result.finalState).toBe('COMPLETED');
      expect(calls).toHaveLength(3);
      expect(calls[0]).toMatchObject({ model: 'best', readOnly: true, tools: [] });
      expect(path.resolve(calls[0]!.workdir).startsWith(path.resolve(tmpDir))).toBe(false);
      expect(fs.existsSync(calls[0]!.workdir)).toBe(false);
      expect(calls[0]!.systemPrompt).toContain("Beaver's model-routing advisor");
      expect(calls[0]!.systemPrompt).not.toContain('implementation agent in Beaver');
      expect(calls[1]).toMatchObject({ model: 'claude-sonnet-4-6' });
      expect(calls[1]!.readOnly).not.toBe(true);
      expect(result.routes.map((route) => [route.role, route.profileId])).toEqual([
        ['planner', 'claude-code/best'],
        ['planner', 'claude-code/sonnet-4.6'],
        ['coder', 'claude-code/best'],
      ]);
    } finally {
      if (previousPlanner === undefined) delete process.env.BEAVER_PLANNER;
      else process.env.BEAVER_PLANNER = previousPlanner;
    }
  }, 30_000);

  it('does not let general auto-approval bypass a rejected model-route checkpoint', async () => {
    const db = openDb({ path: dbPath });
    let poll: ReturnType<typeof setInterval> | undefined;
    try {
      const adapter = new ClaudeCodeAdapter({
        cliPath: process.execPath,
        defaultArgs: [MOCK_CLI, path.join(FX_DIR, 'claude-normal.json')],
        db,
        providerForRate: 'claude-code',
      });
      let providerCalls = 0;
      const beaver = new Beaver({
        rootPath: tmpDir,
        dbPath,
        claudeAdapter: {
          ...adapter,
          name: adapter.name,
          capabilities: adapter.capabilities,
          cost: (usage) => adapter.cost(usage),
          run: async (options) => {
            providerCalls += 1;
            return adapter.run(options);
          },
        },
        modelRecommender: testModelRecommender,
        autoApproveFinalReview: true,
        onRunCreated: ({ runId }) => {
          poll = setInterval(() => {
            const checkpoint = listPendingCheckpoints(db, runId).find(
              (candidate) => candidate.kind === 'model-route-approval',
            );
            if (checkpoint) {
              answerCheckpoint(db, checkpoint.id, 'reject');
              if (poll) clearInterval(poll);
            }
          }, 10);
        },
      });

      const result = await beaver.run({ goal: 'must wait for route approval' });

      expect(result.finalState).toBe('ABORTED');
      expect(providerCalls).toBe(0);
      expect(result.routes).toEqual([]);
      expect(listCostsByRun(db, result.runId)).toEqual([]);
      expect(listEventsByType(db, result.runId, 'model.routes.rejected')).toHaveLength(1);
    } finally {
      if (poll) clearInterval(poll);
      closeDb(db);
    }
  }, 30_000);

  it('explicit planner overrides stub plan', async () => {
    const db = openDb({ path: dbPath });
    try {
      const adapter = new ClaudeCodeAdapter({
        cliPath: process.execPath,
        defaultArgs: [MOCK_CLI, path.join(FX_DIR, 'claude-normal.json')],
        db,
        providerForRate: 'claude-code',
      });
      let plannerCalls = 0;
      const beaver = new Beaver({
        ...MODEL_APPROVAL_OPTIONS,
        rootPath: tmpDir,
        dbPath,
        claudeAdapter: adapter,
        planner: async () => {
          plannerCalls += 1;
          return PlanSchema.parse({
            version: 1,
            goal: 'planner-task',
            tasks: [
              {
                id: 'planner-task',
                role: 'coder',
                goal: 'planner-task',
                prompt: 'planner-task',
                dependsOn: [],
                acceptanceCriteria: ['ok'],
                capabilitiesNeeded: [],
              },
            ],
            createdAt: '2026-04-28T00:00:00.000Z',
          });
        },
      });
      const r = await beaver.run({ goal: 'do a thing' });
      expect(plannerCalls).toBe(1);
      expect(r.finalState).toBe('COMPLETED');
    } finally {
      closeDb(db);
    }
  }, 30_000);
});

describe('Beaver.run() E2E (mock-cli driven)', () => {
  it('drives a goal to COMPLETED with auto-approved final-review', async () => {
    const db = openDb({ path: dbPath });
    try {
      const adapter = new ClaudeCodeAdapter({
        cliPath: process.execPath,
        defaultArgs: [MOCK_CLI, path.join(FX_DIR, 'claude-normal.json')],
        db,
        providerForRate: 'claude-code',
      });
      // Re-seed under test-model so adapter.cost() works (claude-normal.json
      // emits usage with model='test-model').
      const beaver = new Beaver({
        ...MODEL_APPROVAL_OPTIONS,
        rootPath: tmpDir,
        dbPath,
        claudeAdapter: adapter,
      });
      const r = await beaver.run({ goal: 'create hello.txt with body hi' });
      expect(r.runId).toMatch(/^r-/);
      expect(r.provider).toBe('claude-code');
      expect(r.routes.at(-1)).toMatchObject({
        role: 'coder',
        source: 'recommendation',
        profileId: 'claude-code/best',
      });
      // Auto-approver should drive us to COMPLETED.
      expect(r.finalState).toBe('COMPLETED');
      expect(
        fs.existsSync(path.join(tmpDir, '.beaver', 'runs', r.runId, 'plan', 'plan-v1.json')),
      ).toBe(true);
    } finally {
      closeDb(db);
    }
  }, 30_000);

  it('routes frontend/web goals to Codex', async () => {
    expect(providerForGoal('build a web html css landing page')).toBe('codex');
    expect(providerForGoal('build a backend service')).toBe('claude-code');
    expect(providerForGoal('백엔드 API 서버를 만들어줘')).toBe('claude-code');

    const db = openDb({ path: dbPath });
    try {
      const codexAdapter = new CodexAdapter({
        cliPath: process.execPath,
        defaultArgs: [MOCK_CLI, path.join(FX_DIR, 'codex-normal.json')],
        db,
        providerForRate: 'codex',
      });
      const beaver = new Beaver({
        ...MODEL_APPROVAL_OPTIONS,
        rootPath: tmpDir,
        dbPath,
        codexAdapter,
      });
      const r = await beaver.run({ goal: 'build a web html css landing page' });
      expect(r.provider).toBe('codex');
      expect(r.finalState).toBe('COMPLETED');
    } finally {
      closeDb(db);
    }
  }, 30_000);

  it('falls back from Codex to Claude when codex stream emits a usage-limit error', async () => {
    const db = openDb({ path: dbPath });
    try {
      const codexAdapter = new CodexAdapter({
        cliPath: process.execPath,
        defaultArgs: [MOCK_CLI, path.join(FX_DIR, 'codex-usage-limit.json')],
        db,
        providerForRate: 'codex',
      });
      const claudeAdapter = new ClaudeCodeAdapter({
        cliPath: process.execPath,
        defaultArgs: [MOCK_CLI, path.join(FX_DIR, 'claude-normal.json')],
        db,
        providerForRate: 'claude-code',
      });
      const beaver = new Beaver({
        ...MODEL_APPROVAL_OPTIONS,
        rootPath: tmpDir,
        dbPath,
        codexAdapter,
        claudeAdapter,
      });
      // Frontend goal -> auto-routed to codex first, fails on usage-limit,
      // automatic retry on claude-code.
      const r = await beaver.run({ goal: 'build a web html landing page' });
      expect(r.provider).toBe('claude-code');
      expect(r.fallbackFrom).toMatch(/^r-/);
      expect(r.finalState).toBe('COMPLETED');
    } finally {
      closeDb(db);
    }
  }, 30_000);

  it('falls back opposite the failed task provider in a mixed-provider run and re-approves routes', async () => {
    const db = openDb({ path: dbPath });
    try {
      const roles = ['planner', 'coder', 'reviewer', 'tester', 'integrator', 'summarizer'] as const;
      const firstRecommendation = JSON.stringify({
        version: 1,
        orchestrator: {
          profileId: 'claude-code/best',
          reason: 'frontier orchestrator',
          confidence: 1,
        },
        roles: roles.map((role) => ({
          role,
          profileId: role === 'coder' ? 'codex/default' : 'claude-code/sonnet-4.6',
          reason: `first ${role} route`,
          confidence: 1,
        })),
        notes: [],
      });
      const fallbackRecommendation = JSON.stringify({
        version: 1,
        orchestrator: {
          profileId: 'claude-code/best',
          reason: 'fallback frontier orchestrator',
          confidence: 1,
        },
        roles: roles.map((role) => ({
          role,
          profileId: 'claude-code/sonnet-4.6',
          reason: `fallback ${role} route`,
          confidence: 1,
        })),
        notes: [],
      });
      const claudeMessages = [firstRecommendation, fallbackRecommendation, 'fallback done'];
      let claudeCalls = 0;
      const claudeAdapter: ProviderAdapter = {
        name: 'claude-code',
        capabilities: [],
        cost: (usage) => ({ usd: 0, tokensIn: usage.tokensIn, tokensOut: usage.tokensOut }),
        run: async (options) => {
          claudeCalls += 1;
          const message = claudeMessages.shift()!;
          return {
            status: 'ok',
            summary: message,
            finalAssistantMessage: message,
            artifacts: [],
            usage: { tokensIn: 0, tokensOut: 0, model: options.model ?? 'claude' },
            rawTranscriptPath: path.join(options.workdir, 'claude.jsonl'),
          };
        },
      };
      let codexCalls = 0;
      const codexAdapter: ProviderAdapter = {
        name: 'codex',
        capabilities: [],
        cost: (usage) => ({ usd: 0, tokensIn: usage.tokensIn, tokensOut: usage.tokensOut }),
        run: async (options) => {
          codexCalls += 1;
          return {
            status: 'failed',
            summary: 'usage limit reached',
            finalAssistantMessage: 'usage limit reached',
            artifacts: [],
            usage: { tokensIn: 0, tokensOut: 0, model: options.model ?? 'codex' },
            rawTranscriptPath: path.join(options.workdir, 'codex.jsonl'),
          };
        },
      };
      const plan = PlanSchema.parse({
        version: 1,
        goal: 'mixed fallback',
        tasks: [
          {
            id: 'implement',
            role: 'coder',
            goal: 'implement',
            prompt: 'implement',
            dependsOn: [],
            acceptanceCriteria: ['done'],
            capabilitiesNeeded: [],
          },
        ],
        createdAt: '2026-07-11T00:00:00.000Z',
      });
      const beaver = new Beaver({
        rootPath: tmpDir,
        dbPath,
        claudeAdapter,
        codexAdapter,
        autoApproveModelRoutes: true,
      });

      const result = await beaver.run({ goal: 'implement a backend service', plan });

      expect(result.finalState).toBe('COMPLETED');
      expect(result.provider).toBe('claude-code');
      expect(result.fallbackFrom).toMatch(/^r-/);
      expect(codexCalls).toBe(1);
      expect(claudeCalls).toBe(3);
      expect(listEventsByRun(db, result.fallbackFrom!).map((event) => event.type)).toContain(
        'model.routes.approved',
      );
      expect(listEventsByType(db, result.runId, 'model.routes.approved')).toHaveLength(1);
    } finally {
      closeDb(db);
    }
  }, 30_000);

  it('tracks the actual failed provider when parallel dispatch order ends on another route', async () => {
    const previousParallel = process.env.BEAVER_MAX_PARALLEL_TASKS;
    process.env.BEAVER_MAX_PARALLEL_TASKS = '2';
    execFileSync('git', ['init', '--quiet'], { cwd: tmpDir });
    execFileSync('git', ['config', 'user.email', 'beaver@example.invalid'], { cwd: tmpDir });
    execFileSync('git', ['config', 'user.name', 'Beaver Test'], { cwd: tmpDir });
    fs.writeFileSync(path.join(tmpDir, 'baseline.txt'), 'baseline\n');
    execFileSync('git', ['add', 'baseline.txt'], { cwd: tmpDir });
    execFileSync('git', ['commit', '--quiet', '-m', 'baseline'], { cwd: tmpDir });

    const db = openDb({ path: dbPath });
    try {
      let codexCalls = 0;
      const codexAdapter: ProviderAdapter = {
        name: 'codex',
        capabilities: [],
        cost: (usage) => ({ usd: 0, tokensIn: usage.tokensIn, tokensOut: usage.tokensOut }),
        run: async (options) => {
          codexCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, 120));
          return {
            status: 'failed',
            summary: 'usage limit reached',
            artifacts: [],
            usage: { tokensIn: 0, tokensOut: 0, model: options.model ?? 'codex' },
            rawTranscriptPath: path.join(options.workdir, 'codex.jsonl'),
          };
        },
      };
      let claudeCalls = 0;
      const claudeAdapter: ProviderAdapter = {
        name: 'claude-code',
        capabilities: [],
        cost: (usage) => ({ usd: 0, tokensIn: usage.tokensIn, tokensOut: usage.tokensOut }),
        run: async (options) => {
          claudeCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, 10));
          return {
            status: 'ok',
            summary: 'done',
            artifacts: [],
            usage: { tokensIn: 0, tokensOut: 0, model: options.model ?? 'claude' },
            rawTranscriptPath: path.join(options.workdir, 'claude.jsonl'),
          };
        },
      };
      const plan = PlanSchema.parse({
        version: 1,
        goal: 'parallel fallback',
        tasks: [
          {
            id: 'slow-codex',
            role: 'coder',
            goal: 'slow failure',
            prompt: 'slow failure',
            dependsOn: [],
            acceptanceCriteria: ['done'],
            capabilitiesNeeded: [],
          },
          {
            id: 'fast-claude',
            role: 'reviewer',
            goal: 'fast success',
            prompt: 'fast success',
            dependsOn: [],
            acceptanceCriteria: ['done'],
            capabilitiesNeeded: [],
          },
        ],
        createdAt: '2026-07-11T00:00:00.000Z',
      });
      const beaver = new Beaver({
        ...MODEL_APPROVAL_OPTIONS,
        rootPath: tmpDir,
        dbPath,
        claudeAdapter,
        codexAdapter,
      });

      const result = await beaver.run({ goal: 'implement backend tasks in parallel', plan });

      expect(result.finalState).toBe('COMPLETED');
      expect(result.fallbackFrom).toMatch(/^r-/);
      expect(codexCalls).toBe(1);
      expect(claudeCalls).toBe(3);
      const firstRoutes = listEventsByType(db, result.fallbackFrom!, 'model.route.selected').map(
        (event) => JSON.parse(event.payload_json!) as { provider: string },
      );
      expect(firstRoutes.at(-1)?.provider).toBe('claude-code');
      const failure = listEventsByType(db, result.fallbackFrom!, 'model.invocation.failed').map(
        (event) => JSON.parse(event.payload_json!) as { provider: string },
      );
      expect(failure).toEqual([expect.objectContaining({ provider: 'codex' })]);
      const fallback = listEventsByType(db, result.fallbackFrom!, 'agent.provider.fallback').map(
        (event) => JSON.parse(event.payload_json!) as { nextProvider: string },
      );
      expect(fallback).toEqual([expect.objectContaining({ nextProvider: 'claude-code' })]);
    } finally {
      if (previousParallel === undefined) delete process.env.BEAVER_MAX_PARALLEL_TASKS;
      else process.env.BEAVER_MAX_PARALLEL_TASKS = previousParallel;
      closeDb(db);
    }
  }, 30_000);

  it('does not fall back when BEAVER_NO_FALLBACK=1', async () => {
    const prev = process.env.BEAVER_NO_FALLBACK;
    process.env.BEAVER_NO_FALLBACK = '1';
    try {
      const db = openDb({ path: dbPath });
      try {
        const codexAdapter = new CodexAdapter({
          cliPath: process.execPath,
          defaultArgs: [MOCK_CLI, path.join(FX_DIR, 'codex-usage-limit.json')],
          db,
          providerForRate: 'codex',
        });
        const beaver = new Beaver({
          ...MODEL_APPROVAL_OPTIONS,
          rootPath: tmpDir,
          dbPath,
          codexAdapter,
        });
        const r = await beaver.run({ goal: 'build a web html landing page' });
        expect(r.provider).toBe('codex');
        expect(r.finalState).toBe('FAILED');
        expect(r.fallbackFrom).toBeUndefined();
      } finally {
        closeDb(db);
      }
    } finally {
      if (prev === undefined) delete process.env.BEAVER_NO_FALLBACK;
      else process.env.BEAVER_NO_FALLBACK = prev;
    }
  }, 30_000);

  it('routes each task by role and records prompt, provider, and cost evidence', async () => {
    const db = openDb({ path: dbPath });
    try {
      const claudeAdapter = new ClaudeCodeAdapter({
        cliPath: process.execPath,
        defaultArgs: [MOCK_CLI, path.join(FX_DIR, 'claude-normal.json')],
        db,
        providerForRate: 'claude-code',
      });
      const codexDelegate = new CodexAdapter({
        cliPath: process.execPath,
        defaultArgs: [MOCK_CLI, path.join(FX_DIR, 'codex-normal.json')],
        db,
        providerForRate: 'codex',
      });
      const coderSystemPrompts: string[] = [];
      const codexAdapter: ProviderAdapter = {
        name: codexDelegate.name,
        capabilities: codexDelegate.capabilities,
        promptDeliveryMode: codexDelegate.promptDeliveryMode,
        cost: (usage) => codexDelegate.cost(usage),
        run: (options) => {
          coderSystemPrompts.push(options.systemPrompt ?? '');
          return codexDelegate.run(options);
        },
      };
      const promptPresetRegistry = new PromptPresetRegistry(
        DEFAULT_MODEL_PROMPT_PRESETS.map((preset) =>
          preset.id === 'beaver-codex'
            ? {
                ...preset,
                tuningSection: `${preset.tuningSection ?? ''}\n\nAPI_PRESET_REGISTRY_CANARY`,
              }
            : preset,
        ),
      );
      const plan = PlanSchema.parse({
        version: 1,
        goal: 'multi model',
        tasks: [
          {
            id: 'implement',
            role: 'coder',
            goal: 'implement',
            prompt: 'implement',
            dependsOn: [],
            acceptanceCriteria: ['done'],
            capabilitiesNeeded: [],
            providerHint: 'claude-code',
          },
          {
            id: 'verify',
            role: 'reviewer',
            goal: 'verify',
            prompt: 'verify',
            dependsOn: ['implement'],
            acceptanceCriteria: ['verified'],
            capabilitiesNeeded: [],
            providerHint: 'codex',
          },
        ],
        createdAt: new Date().toISOString(),
      });
      const beaver = new Beaver({
        ...MODEL_APPROVAL_OPTIONS,
        rootPath: tmpDir,
        dbPath,
        claudeAdapter,
        codexAdapter,
        promptPresetRegistry,
      });

      const result = await beaver.run({ goal: 'multi-model workflow', plan });

      expect(result.finalState).toBe('COMPLETED');
      expect(result.approvedRouteSetId).toMatch(/:model-routes:1$/);
      expect(result.modelRecommendation?.orchestrator.profileId).toBe('claude-code/best');
      expect(result.providers).toEqual(['codex', 'claude-code']);
      expect(result.routes.map((route) => [route.taskId, route.provider])).toEqual([
        ['implement', 'codex'],
        ['verify', 'claude-code'],
      ]);
      expect(listEventsByType(db, result.runId, 'model.route.selected')).toHaveLength(2);
      expect(listEventsByType(db, result.runId, 'prompt.resolved')).toHaveLength(2);
      expect(coderSystemPrompts).toHaveLength(1);
      expect(coderSystemPrompts[0]).toContain('API_PRESET_REGISTRY_CANARY');
      expect(listEventsByType(db, result.runId, 'agent.usage')).toHaveLength(2);
      expect(listLogLinesSince(db, result.runId, 0).length).toBeGreaterThan(0);
      expect(listCostsByRun(db, result.runId)).toHaveLength(2);
      expect(listTasksByRun(db, result.runId).map((task) => task.status)).toEqual([
        'COMPLETED',
        'COMPLETED',
      ]);
      expect(getRun(db, result.runId)?.spent_usd).toBeGreaterThan(0);
    } finally {
      closeDb(db);
    }
  }, 30_000);

  it('never stops on accumulated cost and records every call in the token/USD ledger', async () => {
    const db = openDb({ path: dbPath });
    try {
      const adapter = new ClaudeCodeAdapter({
        cliPath: process.execPath,
        defaultArgs: [MOCK_CLI, path.join(FX_DIR, 'claude-normal.json')],
        db,
        providerForRate: 'claude-code',
      });
      const beaver = new Beaver({
        ...MODEL_APPROVAL_OPTIONS,
        rootPath: tmpDir,
        dbPath,
        claudeAdapter: adapter,
      });
      const plan = PlanSchema.parse({
        version: 1,
        goal: 'two accounted tasks',
        tasks: [
          {
            id: 'first',
            role: 'coder',
            goal: 'first task',
            prompt: 'first task',
            dependsOn: [],
            acceptanceCriteria: ['done'],
            capabilitiesNeeded: [],
          },
          {
            id: 'second',
            role: 'tester',
            goal: 'second task',
            prompt: 'second task',
            dependsOn: ['first'],
            acceptanceCriteria: ['done'],
            capabilitiesNeeded: [],
          },
        ],
        createdAt: new Date().toISOString(),
      });
      const result = await beaver.run({ goal: 'two accounted tasks', plan });

      expect(result.finalState).toBe('COMPLETED');
      expect(listCostsByRun(db, result.runId)).toHaveLength(2);
      expect(getRun(db, result.runId)?.spent_usd).toBeGreaterThan(0);
      expect(listEventsByType(db, result.runId, 'cost.usage.recorded')).toHaveLength(2);
    } finally {
      closeDb(db);
    }
  }, 30_000);
});
