import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { createDefaultModelRegistry } from '../models/defaults.js';
import { ModelRegistry } from '../models/registry.js';
import { ModelProfileSchema } from '../models/schema.js';

import { composeModelPrompt, resolveAndComposeModelPrompt } from './composer.js';
import { BEAVER_IMMUTABLE_POLICY_ENVELOPE } from './defaults.js';
import { PromptPresetRegistry, PromptPresetRegistryError } from './presets.js';

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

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
    expect(resolved.prompt.startsWith(BEAVER_IMMUTABLE_POLICY_ENVELOPE)).toBe(true);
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

  it('keeps the immutable envelope when an exceptional preset replaces only the execution core', () => {
    const profile = createDefaultModelRegistry().resolve({ provider: 'codex' });
    const exceptionalPreset = {
      id: 'exception',
      corePrompt: 'SPECIAL CORE',
      tuningSection: 'TUNE',
    } as const;
    const presetRegistry = new PromptPresetRegistry([exceptionalPreset]);
    const directlyComposed = composeModelPrompt({
      commonCore: 'COMMON EXECUTION CORE',
      preset: exceptionalPreset,
    });
    const resolved = resolveAndComposeModelPrompt({
      commonCore: 'COMMON EXECUTION CORE',
      profile,
      presetRegistry,
      explicitPresetId: 'exception',
    });

    expect(resolved.presetId).toBe('exception');
    expect(resolved.usedCoreOverride).toBe(true);
    expect(directlyComposed.startsWith(BEAVER_IMMUTABLE_POLICY_ENVELOPE)).toBe(true);
    expect(directlyComposed).not.toContain('COMMON EXECUTION CORE');
    expect(resolved.prompt.startsWith(BEAVER_IMMUTABLE_POLICY_ENVELOPE)).toBe(true);
    expect(resolved.prompt).toContain('SPECIAL CORE');
    expect(resolved.prompt).not.toContain('COMMON EXECUTION CORE');
    expect(resolved.prompt).toContain('## Model tuning\n\nTUNE');
    expect(resolved.componentManifest.slice(0, 2)).toMatchObject([
      { kind: 'policy-envelope', id: 'beaver.policy-envelope', source: 'beaver', order: 0 },
      {
        kind: 'execution-core',
        id: 'model-preset.exception.execution-core',
        source: 'model-preset',
        order: 1,
      },
    ]);
  });

  it('returns a deterministic ordered manifest of component hashes without prompt bodies', () => {
    const profile = createDefaultModelRegistry().resolve({ provider: 'codex' });
    const presetRegistry = new PromptPresetRegistry([
      { id: 'manifest', tuningSection: 'MODEL TUNING' },
    ]);
    const input = {
      commonCore: 'COMMON CORE',
      profile,
      presetRegistry,
      explicitPresetId: 'manifest',
      rolePrompt: 'CODER ROLE',
      taskPrompt: 'TASK BODY',
      additionalSections: [{ heading: 'Runtime facts', content: 'attempt=2' }],
    } as const;

    const first = resolveAndComposeModelPrompt(input);
    const second = resolveAndComposeModelPrompt(input);
    const renderedComponents = [
      BEAVER_IMMUTABLE_POLICY_ENVELOPE.trim(),
      'COMMON CORE',
      '## Model tuning\n\nMODEL TUNING',
      '## Role\n\nCODER ROLE',
      '## Task\n\nTASK BODY',
      '## Runtime facts\n\nattempt=2',
    ];

    expect(second).toEqual(first);
    expect(first.presetId).toBe('manifest');
    expect(
      first.componentManifest.map(({ kind, id, source, order }) => ({
        kind,
        id,
        source,
        order,
      })),
    ).toEqual([
      {
        kind: 'policy-envelope',
        id: 'beaver.policy-envelope',
        source: 'beaver',
        order: 0,
      },
      {
        kind: 'execution-core',
        id: 'invocation.execution-core',
        source: 'invocation',
        order: 1,
      },
      {
        kind: 'model-tuning',
        id: 'model-preset.manifest.tuning',
        source: 'model-preset',
        order: 2,
      },
      { kind: 'role', id: 'invocation.role', source: 'invocation', order: 3 },
      { kind: 'task', id: 'invocation.task', source: 'invocation', order: 4 },
      {
        kind: 'additional',
        id: 'invocation.additional.0',
        source: 'invocation',
        order: 5,
      },
    ]);
    expect(first.componentManifest.map((component) => component.sha256)).toEqual(
      renderedComponents.map(sha256),
    );
    expect(first.componentManifest.every((component) => component.version === '1.0.0')).toBe(true);
    expect(first.componentManifest.map((component) => Object.keys(component).sort())).toEqual(
      Array.from({ length: renderedComponents.length }, () =>
        ['id', 'kind', 'order', 'sha256', 'source', 'version'].sort(),
      ),
    );
    expect(JSON.stringify(first.componentManifest)).not.toContain('COMMON CORE');
    expect(JSON.stringify(first.componentManifest)).not.toContain('TASK BODY');
    expect(Object.isFrozen(first.componentManifest)).toBe(true);
    expect(first.componentManifest.every(Object.isFrozen)).toBe(true);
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
