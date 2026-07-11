import { describe, expect, it } from 'vitest';

import type { Task } from '../plan/schema.js';

import { createDefaultModelRouter } from './defaults.js';
import { prepareTaskInvocation } from './invocation.js';

function task(role: Task['role'], prompt: string): Task {
  return {
    id: `${role}-task`,
    role,
    goal: prompt,
    prompt,
    dependsOn: [],
    acceptanceCriteria: ['done'],
    capabilitiesNeeded: [],
  };
}

describe('prepareTaskInvocation', () => {
  it('prepares provider route, model-tuned system prompt, and untouched task prompt', () => {
    const invocation = prepareTaskInvocation({
      router: createDefaultModelRouter(),
      task: task('coder', 'implement routing'),
      commonCore: 'COMMON CORE',
      rolePrompts: { coder: 'CODER ROLE' },
    });

    expect(invocation.route).toMatchObject({ provider: 'codex', source: 'role' });
    expect(invocation.prompt).toBe('implement routing');
    expect(invocation.systemPrompt).toContain('COMMON CORE');
    expect(invocation.systemPrompt).toContain('## Role\n\nCODER ROLE');
    expect(invocation.promptPresetId).toBe('beaver-codex');
    expect(invocation.componentManifest.map((component) => component.kind)).toEqual([
      'policy-envelope',
      'execution-core',
      'model-tuning',
      'role',
    ]);
  });

  it('re-resolves route and prompt for an explicit model switch', () => {
    const router = createDefaultModelRouter();
    const coderTask = task('coder', 'implement routing');
    const automatic = prepareTaskInvocation({ router, task: coderTask, commonCore: 'CORE' });
    const switched = prepareTaskInvocation({
      router,
      task: coderTask,
      commonCore: 'CORE',
      explicitRoute: { provider: 'claude-code' },
    });

    expect(automatic.route.provider).toBe('codex');
    expect(switched.route).toMatchObject({ provider: 'claude-code', source: 'explicit' });
    expect(automatic.promptPresetId).toBe('beaver-codex');
    expect(switched.promptPresetId).toBe('beaver-claude');
    expect(switched.systemPrompt).not.toBe(automatic.systemPrompt);
  });

  it('uses an approved recommendation instead of an unapproved task hint', () => {
    const router = createDefaultModelRouter();
    const hinted = { ...task('coder', 'implement routing'), providerHint: 'codex' };
    const invocation = prepareTaskInvocation({
      router,
      task: hinted,
      commonCore: 'CORE',
      recommendedRoute: { profileId: 'claude-code/sonnet-4.6' },
    });

    expect(invocation.route).toMatchObject({
      source: 'recommendation',
      profileId: 'claude-code/sonnet-4.6',
    });
  });
});
