import { describe, expect, it } from 'vitest';

import { createDefaultModelRegistry } from '../models/defaults.js';
import { ModelRegistry } from '../models/registry.js';
import { ModelProfileSchema } from '../models/schema.js';

import { composeModelPrompt, resolveAndComposeModelPrompt } from './composer.js';
import { PromptPresetRegistry, PromptPresetRegistryError } from './presets.js';

describe('model prompt presets', () => {
  it('keeps the common core and appends family tuning, role, and task sections', () => {
    const profile = createDefaultModelRegistry().resolve({ provider: 'codex' });
    const resolved = resolveAndComposeModelPrompt({
      commonCore: 'COMMON SAFETY CORE',
      profile,
      rolePrompt: 'Implement the change.',
      taskPrompt: 'Add deterministic routing.',
    });

    expect(resolved.presetId).toBe('beaver-codex');
    expect(resolved.usedCoreOverride).toBe(false);
    expect(resolved.prompt).toContain('COMMON SAFETY CORE');
    expect(resolved.prompt).toContain('## Model tuning');
    expect(resolved.prompt).toContain('parallel');
    expect(resolved.prompt).toContain('## Role\n\nImplement the change.');
    expect(resolved.prompt).toContain('## Task\n\nAdd deterministic routing.');
    expect(resolved.prompt.endsWith('\n')).toBe(true);
  });

  it('uses explicit preset > profile metadata > family matcher', () => {
    const presets = new PromptPresetRegistry([
      { id: 'family', matcher: { families: ['codex'] }, tuningSection: 'family tuning' },
      { id: 'metadata', tuningSection: 'metadata tuning' },
      { id: 'explicit', tuningSection: 'explicit tuning' },
    ]);
    const registry = new ModelRegistry({
      profiles: ModelProfileSchema.array().parse([
        {
          id: 'custom',
          provider: 'codex',
          model: 'gpt-5.3-codex',
          promptPreset: 'metadata',
        },
      ]),
      defaultProfileId: 'custom',
    });
    const model = registry.getDefault();

    expect(presets.resolve(model)?.id).toBe('metadata');
    expect(presets.resolve(model, 'explicit')?.id).toBe('explicit');
  });

  it('supports an exceptional core replacement without leaking the common core', () => {
    const prompt = composeModelPrompt({
      commonCore: 'COMMON',
      preset: { id: 'exception', corePrompt: 'SPECIAL CORE', tuningSection: 'TUNE' },
    });
    expect(prompt).toContain('SPECIAL CORE');
    expect(prompt).not.toContain('COMMON');
    expect(prompt).toContain('## Model tuning\n\nTUNE');
  });

  it('fails closed for unknown metadata and equally specific matching presets', () => {
    const model = createDefaultModelRegistry().resolve({ provider: 'codex' });
    expect(() =>
      new PromptPresetRegistry([{ id: 'known', tuningSection: 'x' }]).resolve({
        ...model,
        promptPreset: 'missing',
      }),
    ).toThrow(PromptPresetRegistryError);

    const ambiguous = new PromptPresetRegistry([
      { id: 'a', priority: 10, matcher: { families: ['codex'] }, tuningSection: 'a' },
      { id: 'b', priority: 10, matcher: { families: ['codex'] }, tuningSection: 'b' },
    ]);
    expect(() => ambiguous.resolve(model)).toThrow(/ambiguous prompt preset/);
  });

  it('recomputes tuning when the active model changes', () => {
    const registry = createDefaultModelRegistry();
    const common = 'COMMON';
    const codex = resolveAndComposeModelPrompt({
      commonCore: common,
      profile: registry.resolve({ provider: 'codex' }),
    });
    const claude = resolveAndComposeModelPrompt({
      commonCore: common,
      profile: registry.resolve({ provider: 'claude-code' }),
    });

    expect(codex.presetId).toBe('beaver-codex');
    expect(claude.presetId).toBe('beaver-claude');
    expect(codex.prompt).not.toBe(claude.prompt);
    expect(claude.prompt).not.toContain('requested output schemas exact');
  });
});
