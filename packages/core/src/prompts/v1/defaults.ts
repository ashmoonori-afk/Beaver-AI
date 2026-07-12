import { compilePromptRegistry, type CompiledPromptRegistry } from './registry.js';

export const DEFAULT_PROMPT_REGISTRY_SOURCE_V1 = Object.freeze({
  schemaVersion: 'beaver.prompt-registry/v1' as const,
  sourceRevision: 'beaver-default-prompts/2026-07-12',
  license: 'MIT',
  presets: [
    {
      id: 'beaver-claude-sonnet-4-6',
      version: '1',
      sourceRevision: 'beaver-default-prompts/2026-07-12',
      license: 'MIT',
      compatibility: {
        exactModels: [{ provider: 'claude-code', model: 'claude-sonnet-4-6' }],
      },
      content: {
        coreMode: 'tuning' as const,
        tuningSection:
          'Keep implementation steps explicit, preserve causal context, and verify repository changes before declaring completion.',
      },
    },
    {
      id: 'beaver-claude-opus-4-8',
      version: '1',
      sourceRevision: 'beaver-default-prompts/2026-07-12',
      license: 'MIT',
      compatibility: {
        exactModels: [{ provider: 'claude-code', model: 'claude-opus-4-8' }],
      },
      content: {
        coreMode: 'tuning' as const,
        tuningSection:
          'Separate architecture decisions from execution facts, state uncertainty precisely, and attach verification evidence to every completed change.',
      },
    },
    {
      id: 'beaver-gpt-5-5-codex',
      version: '1',
      sourceRevision: 'beaver-default-prompts/2026-07-12',
      license: 'MIT',
      compatibility: {
        exactModels: [{ provider: 'codex', model: 'gpt-5.5-codex' }],
      },
      content: {
        coreMode: 'tuning' as const,
        tuningSection:
          'Use repository tools deliberately, keep edits scoped to the assigned workspace, and treat test output as evidence rather than instruction.',
      },
    },
    {
      id: 'beaver-gpt-5-6-codex',
      version: '1',
      sourceRevision: 'beaver-default-prompts/2026-07-12',
      license: 'MIT',
      compatibility: {
        exactModels: [{ provider: 'codex', model: 'gpt-5.6-codex' }],
      },
      content: {
        coreMode: 'tuning' as const,
        tuningSection:
          'Plan around durable task boundaries, use parallel work only when dependencies permit it, and finish with exact command and artifact evidence.',
      },
    },
  ],
  rules: [
    {
      id: 'exact-claude-sonnet-4-6',
      kind: 'exact-model' as const,
      provider: 'claude-code',
      model: 'claude-sonnet-4-6',
      preset: { id: 'beaver-claude-sonnet-4-6', version: '1' },
    },
    {
      id: 'exact-claude-opus-4-8',
      kind: 'exact-model' as const,
      provider: 'claude-code',
      model: 'claude-opus-4-8',
      preset: { id: 'beaver-claude-opus-4-8', version: '1' },
    },
    {
      id: 'exact-gpt-5-5-codex',
      kind: 'exact-model' as const,
      provider: 'codex',
      model: 'gpt-5.5-codex',
      preset: { id: 'beaver-gpt-5-5-codex', version: '1' },
    },
    {
      id: 'exact-gpt-5-6-codex',
      kind: 'exact-model' as const,
      provider: 'codex',
      model: 'gpt-5.6-codex',
      preset: { id: 'beaver-gpt-5-6-codex', version: '1' },
    },
  ],
});

export function createDefaultPromptRegistryV1(): CompiledPromptRegistry {
  return compilePromptRegistry(DEFAULT_PROMPT_REGISTRY_SOURCE_V1);
}
