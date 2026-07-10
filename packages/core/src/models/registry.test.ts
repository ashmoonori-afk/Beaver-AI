import { describe, expect, it } from 'vitest';

import { ModelProfileSchema, type ModelProfile } from './schema.js';
import { ModelRegistry, ModelRegistryError } from './registry.js';
import { createDefaultModelRegistry, DEFAULT_MODEL_PROFILE_IDS } from './defaults.js';

function profile(input: Parameters<typeof ModelProfileSchema.parse>[0]): ModelProfile {
  return ModelProfileSchema.parse(input);
}

describe('ModelRegistry', () => {
  it('resolves default profiles, provider defaults, aliases, and exact provider/model pairs', () => {
    const registry = createDefaultModelRegistry();

    expect(registry.getDefault().id).toBe(DEFAULT_MODEL_PROFILE_IDS.claude);
    expect(registry.resolve({ provider: 'codex' }).id).toBe(DEFAULT_MODEL_PROFILE_IDS.codex);
    expect(registry.resolve({ profileId: 'SONNET' }).id).toBe(DEFAULT_MODEL_PROFILE_IDS.claude);
    expect(registry.resolve({ provider: 'claude-code', model: 'claude-sonnet-4-6' })).toMatchObject(
      {
        provider: 'claude-code',
        family: 'claude',
      },
    );
  });

  it('prefers a frontier orchestrator and respects provider constraints', () => {
    const registry = createDefaultModelRegistry();

    expect(registry.recommendOrchestrator().id).toBe(DEFAULT_MODEL_PROFILE_IDS.claudeBest);
    expect(registry.recommendOrchestrator({ provider: 'codex' }).id).toBe(
      DEFAULT_MODEL_PROFILE_IDS.codex,
    );
    expect(
      registry.listCandidates({ provider: 'claude-code' }).map((profile) => profile.id),
    ).toEqual([DEFAULT_MODEL_PROFILE_IDS.claudeBest, DEFAULT_MODEL_PROFILE_IDS.claude]);
  });

  it('rejects an exact profile that is not eligible to orchestrate', () => {
    const registry = new ModelRegistry({
      profiles: [
        profile({
          id: 'worker-only',
          provider: 'codex',
          model: 'worker-only',
          defaultForProvider: true,
        }),
      ],
      defaultProfileId: 'worker-only',
    });

    expect(() => registry.recommendOrchestrator({ profileId: 'worker-only' })).toThrow(
      /not eligible for orchestration/,
    );
  });

  it('rejects an orchestrator profile whose allowed roles exclude planner', () => {
    const registry = new ModelRegistry({
      profiles: [
        profile({
          id: 'coder-only-orchestrator',
          provider: 'codex',
          model: 'coder-only',
          defaultForProvider: true,
          orchestratorEligible: true,
          allowedRoles: ['coder'],
        }),
      ],
      defaultProfileId: 'coder-only-orchestrator',
    });

    expect(() => registry.recommendOrchestrator({ profileId: 'coder-only-orchestrator' })).toThrow(
      /not eligible for orchestration/,
    );
  });

  it('infers a family when custom profile metadata omits it', () => {
    const registry = new ModelRegistry({
      profiles: [
        profile({
          id: 'openai/gpt',
          provider: 'codex',
          model: 'gpt-5.4',
          defaultForProvider: true,
        }),
      ],
      defaultProfileId: 'openai/gpt',
    });

    expect(registry.getDefault().family).toBe('gpt');
  });

  it('fails closed when a model-only selector is ambiguous across providers', () => {
    const registry = new ModelRegistry({
      profiles: [
        profile({ id: 'a/shared', provider: 'claude-code', model: 'shared' }),
        profile({ id: 'b/shared', provider: 'codex', model: 'shared' }),
      ],
      defaultProfileId: 'a/shared',
    });

    expect(() => registry.resolve({ model: 'shared' })).toThrow(/ambiguous model/);
  });

  it.each([
    {
      name: 'duplicate id or alias',
      profiles: [
        profile({ id: 'a', provider: 'claude-code', model: 'a', aliases: ['shared'] }),
        profile({ id: 'b', provider: 'codex', model: 'b', aliases: ['SHARED'] }),
      ],
      message: /duplicate model id\/alias/,
    },
    {
      name: 'duplicate provider model',
      profiles: [
        profile({ id: 'a', provider: 'codex', model: 'same' }),
        profile({ id: 'b', provider: 'codex', model: 'SAME' }),
      ],
      message: /duplicate provider\/model/,
    },
    {
      name: 'multiple provider defaults',
      profiles: [
        profile({ id: 'a', provider: 'codex', model: 'a', defaultForProvider: true }),
        profile({ id: 'b', provider: 'codex', model: 'b', defaultForProvider: true }),
      ],
      message: /multiple defaults/,
    },
  ])('rejects $name at construction', ({ profiles, message }) => {
    expect(() => new ModelRegistry({ profiles, defaultProfileId: profiles[0]?.id ?? '' })).toThrow(
      message,
    );
  });

  it('throws a stable registry error for unknown profiles and missing provider defaults', () => {
    const registry = new ModelRegistry({
      profiles: [profile({ id: 'only', provider: 'codex', model: 'model' })],
      defaultProfileId: 'only',
    });

    expect(() => registry.resolve({ profileId: 'missing' })).toThrow(ModelRegistryError);
    expect(() => registry.resolve({ provider: 'codex' })).toThrow(/no default model profile/);
  });
});
