// Library API E2E test using a mock-cli-driven ClaudeCodeAdapter.
// Verifies a goal flows through PLANNING -> EXECUTING -> REVIEWING ->
// FINAL_REVIEW_PENDING -> COMPLETED end-to-end without any real LLM CLI.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import {
  ClaudeCodeAdapter,
  CodexAdapter,
  PlanSchema,
  insertRate,
  listCostsByRun,
  listEventsByType,
  listLogLinesSince,
  listTasksByRun,
  getRun,
  openDb,
  closeDb,
  runMigrations,
} from '@beaver-ai/core';

import { Beaver, providerForGoal } from './api.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOCK_CLI = path.join(HERE, '..', '..', 'core', 'src', 'providers', '_test', 'mock-cli.js');
const FX_DIR = path.join(HERE, '..', '..', 'core', 'src', 'providers', '_test', 'fixtures');

let tmpDir: string;
let dbPath: string;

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
      const beaver = new Beaver({
        rootPath: tmpDir,
        dbPath,
        claudeAdapter: adapter,
        refiner: async () => {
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
        rootPath: tmpDir,
        dbPath,
        claudeAdapter: adapter,
      });
      const r = await beaver.run({ goal: 'create hello.txt with body hi' });
      expect(r.runId).toMatch(/^r-/);
      expect(r.provider).toBe('claude-code');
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
      const codexAdapter = new CodexAdapter({
        cliPath: process.execPath,
        defaultArgs: [MOCK_CLI, path.join(FX_DIR, 'codex-normal.json')],
        db,
        providerForRate: 'codex',
      });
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
          },
          {
            id: 'verify',
            role: 'reviewer',
            goal: 'verify',
            prompt: 'verify',
            dependsOn: ['implement'],
            acceptanceCriteria: ['verified'],
            capabilitiesNeeded: [],
          },
        ],
        createdAt: new Date().toISOString(),
      });
      const beaver = new Beaver({
        rootPath: tmpDir,
        dbPath,
        claudeAdapter,
        codexAdapter,
      });

      const result = await beaver.run({ goal: 'multi-model workflow', plan });

      expect(result.finalState).toBe('COMPLETED');
      expect(result.providers).toEqual(['codex', 'claude-code']);
      expect(result.routes.map((route) => [route.taskId, route.provider])).toEqual([
        ['implement', 'codex'],
        ['verify', 'claude-code'],
      ]);
      expect(listEventsByType(db, result.runId, 'model.route.selected')).toHaveLength(2);
      expect(listEventsByType(db, result.runId, 'prompt.resolved')).toHaveLength(2);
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

  it('fails closed and audits spend when a provider crosses the run budget', async () => {
    const db = openDb({ path: dbPath });
    try {
      const adapter = new ClaudeCodeAdapter({
        cliPath: process.execPath,
        defaultArgs: [MOCK_CLI, path.join(FX_DIR, 'claude-normal.json')],
        db,
        providerForRate: 'claude-code',
      });
      const beaver = new Beaver({ rootPath: tmpDir, dbPath, claudeAdapter: adapter });
      const plan = PlanSchema.parse({
        version: 1,
        goal: 'budgeted task',
        tasks: [
          {
            id: 'budgeted',
            role: 'coder',
            goal: 'budgeted task',
            prompt: 'budgeted task',
            dependsOn: [],
            acceptanceCriteria: ['done'],
            capabilitiesNeeded: [],
            budgetUsd: 0.000005,
          },
        ],
        createdAt: new Date().toISOString(),
      });
      const result = await beaver.run({
        goal: 'budgeted task',
        plan,
        budgetUsd: 0.00001,
      });

      expect(result.finalState).toBe('FAILED');
      expect(getRun(db, result.runId)?.spent_usd).toBeGreaterThan(0.00001);
      expect(listEventsByType(db, result.runId, 'budget.exceeded')).toHaveLength(2);
    } finally {
      closeDb(db);
    }
  }, 30_000);
});
