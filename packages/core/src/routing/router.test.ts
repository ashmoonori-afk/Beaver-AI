import { describe, expect, it } from 'vitest';

import { ModelRegistry } from '../models/registry.js';
import { ModelProfileSchema } from '../models/schema.js';

import { createDefaultModelRouter } from './defaults.js';
import { ModelRouter, ModelRoutingError } from './router.js';

function makeRouter(): ModelRouter {
  const registry = new ModelRegistry({
    profiles: ModelProfileSchema.array().parse([
      {
        id: 'claude/standard',
        provider: 'claude-code',
        model: 'claude-sonnet-4-6',
        defaultForProvider: true,
      },
      {
        id: 'codex/standard',
        provider: 'codex',
        model: 'codex',
        defaultForProvider: true,
      },
      { id: 'codex/max', provider: 'codex', model: 'codex-max' },
    ]),
    defaultProfileId: 'claude/standard',
  });
  return new ModelRouter({
    registry,
    roleRoutes: {
      coder: { profileId: 'codex/standard' },
      reviewer: { profileId: 'claude/standard' },
    },
  });
}

describe('ModelRouter', () => {
  it('applies explicit > recommendation > task > role > default precedence without merging selectors', () => {
    const router = makeRouter();

    expect(
      router.resolve({
        role: 'coder',
        explicit: { profileId: 'codex/max' },
        task: { providerHint: 'claude-code' },
      }),
    ).toMatchObject({ source: 'explicit', profileId: 'codex/max', model: 'codex-max' });

    expect(
      router.resolve({
        role: 'coder',
        recommendation: { profileId: 'claude/standard' },
        task: { providerHint: 'codex', modelHint: 'codex-max' },
      }),
    ).toMatchObject({ source: 'recommendation', profileId: 'claude/standard' });

    expect(router.resolve({ role: 'coder', task: { providerHint: 'claude-code' } })).toMatchObject({
      source: 'task',
      profileId: 'claude/standard',
    });

    expect(router.resolve({ role: 'coder' })).toMatchObject({
      source: 'role',
      profileId: 'codex/standard',
    });

    expect(router.resolve({ role: 'integrator' })).toMatchObject({
      source: 'default',
      profileId: 'claude/standard',
    });
  });

  it('resolves task provider and model hints as one exact candidate', () => {
    expect(
      makeRouter().resolve({
        role: 'coder',
        task: { providerHint: 'codex', modelHint: 'codex-max' },
      }),
    ).toMatchObject({ source: 'task', provider: 'codex', model: 'codex-max' });
  });

  it('accepts a globally unique model-only task hint', () => {
    expect(
      makeRouter().resolve({ role: 'tester', task: { modelHint: 'codex-max' } }),
    ).toMatchObject({ source: 'task', profileId: 'codex/max' });
  });

  it('fails closed on invalid high-precedence task hints instead of using the role route', () => {
    const router = makeRouter();
    expect(() =>
      router.resolve({ role: 'coder', task: { providerHint: 'not-installed' } }),
    ).toThrow(ModelRoutingError);
    expect(() =>
      router.resolve({
        role: 'coder',
        task: { providerHint: 'codex', modelHint: 'missing' },
      }),
    ).toThrow(/unknown provider\/model/);
  });

  it('preserves Beaver historical role defaults', () => {
    const router = createDefaultModelRouter();
    expect(router.resolve({ role: 'coder' }).provider).toBe('codex');
    expect(router.resolve({ role: 'planner' }).provider).toBe('claude-code');
    expect(router.resolve({ role: 'reviewer' }).provider).toBe('claude-code');
  });

  it('selects the frontier-preferred bootstrap orchestrator', () => {
    const route = createDefaultModelRouter().resolveOrchestrator();
    expect(route).toMatchObject({
      source: 'orchestrator',
      profileId: 'claude-code/best',
      provider: 'claude-code',
      model: 'best',
    });
  });
});
