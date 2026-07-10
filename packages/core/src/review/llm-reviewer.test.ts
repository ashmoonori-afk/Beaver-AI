import { describe, expect, it } from 'vitest';

import type { Task } from '../plan/schema.js';
import type { ProviderAdapter, RunResult } from '../types/provider.js';

import { makeLlmReviewer } from './llm-reviewer.js';

function task(id: string, criteria: string[] = ['compiles']): Task {
  return {
    id,
    role: 'coder',
    goal: `goal ${id}`,
    prompt: `do ${id}`,
    dependsOn: [],
    acceptanceCriteria: criteria,
    capabilitiesNeeded: [],
  };
}

function ok(): RunResult {
  return {
    status: 'ok',
    summary: 'wrote login.ts and tests',
    artifacts: [],
    usage: { tokensIn: 1, tokensOut: 1, model: 'm' },
    rawTranscriptPath: '/tmp/x',
  };
}

function fakeAdapter(text: string): ProviderAdapter {
  return {
    run: async () => ({
      status: 'ok',
      summary: text.slice(0, 100),
      artifacts: [],
      usage: { tokensIn: 1, tokensOut: 1, model: 'm' },
      rawTranscriptPath: '/tmp/x',
      finalAssistantMessage: text,
    }),
  } as unknown as ProviderAdapter;
}

describe('makeLlmReviewer', () => {
  it('parses { verdict: "accept", reason: "…" } from the LLM', async () => {
    const adapter = fakeAdapter('{"verdict":"accept","reason":"criteria met"}');
    const tasks = new Map([['t1', task('t1')]]);
    const reviewer = makeLlmReviewer({ adapter, tasksById: tasks });
    const v = await reviewer('t1', ok());
    expect(v.verdict).toBe('accept');
    expect(v.reason).toBe('criteria met');
  });

  it('parses retry verdict', async () => {
    const adapter = fakeAdapter('{"verdict":"retry","reason":"flaky test runner"}');
    const tasks = new Map([['t1', task('t1')]]);
    const reviewer = makeLlmReviewer({ adapter, tasksById: tasks });
    const v = await reviewer('t1', ok());
    expect(v.verdict).toBe('retry');
  });

  it('parses escalate verdict', async () => {
    const adapter = fakeAdapter(
      '```json\n{"verdict":"escalate","reason":"plan exceeds scope"}\n```',
    );
    const tasks = new Map([['t1', task('t1')]]);
    const reviewer = makeLlmReviewer({ adapter, tasksById: tasks });
    const v = await reviewer('t1', ok());
    expect(v.verdict).toBe('escalate');
  });

  it('fails closed with retry on garbage output', async () => {
    const adapter = fakeAdapter('hi! looks fine to me.');
    const tasks = new Map([['t1', task('t1')]]);
    const reviewer = makeLlmReviewer({ adapter, tasksById: tasks });
    const v = await reviewer('t1', ok());
    expect(v.verdict).toBe('retry');
    expect(v.reason).toMatch(/no JSON object|not a JSON|unrecognised|no message/);
  });

  it('fails closed with retry when an unrecognised verdict comes back', async () => {
    const adapter = fakeAdapter('{"verdict":"bogus","reason":"x"}');
    const tasks = new Map([['t1', task('t1')]]);
    const reviewer = makeLlmReviewer({ adapter, tasksById: tasks });
    const v = await reviewer('t1', ok());
    expect(v.verdict).toBe('retry');
    expect(v.reason).toMatch(/unrecognised verdict/);
  });

  it('escalates when the task is not in the dictionary', async () => {
    const adapter = fakeAdapter('{"verdict":"retry"}');
    const reviewer = makeLlmReviewer({ adapter, tasksById: new Map() });
    const v = await reviewer('missing', ok());
    expect(v.verdict).toBe('escalate');
    expect(v.reason).toMatch(/no task/);
  });

  it('truncates very long reasons to 240 chars', async () => {
    const longReason = 'x'.repeat(500);
    const adapter = fakeAdapter(`{"verdict":"accept","reason":"${longReason}"}`);
    const tasks = new Map([['t1', task('t1')]]);
    const reviewer = makeLlmReviewer({ adapter, tasksById: tasks });
    const v = await reviewer('t1', ok());
    expect(v.reason.length).toBeLessThanOrEqual(240);
  });
});
