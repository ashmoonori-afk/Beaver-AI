import { ModelRegistry } from './registry.js';
import { ModelProfileSchema, type ModelProfile } from './schema.js';

export const DEFAULT_MODEL_PROFILE_IDS = {
  claudeBest: 'claude-code/best',
  claude: 'claude-code/sonnet-4.6',
  codex: 'codex/default',
} as const;

export const DEFAULT_MODEL_PROFILES: readonly ModelProfile[] = Object.freeze(
  ModelProfileSchema.array().parse([
    {
      id: DEFAULT_MODEL_PROFILE_IDS.claudeBest,
      provider: 'claude-code',
      model: 'best',
      displayName: 'Claude best available',
      family: 'claude',
      aliases: ['claude-best', 'opus'],
      qualityTier: 'frontier',
      movingAlias: true,
      orchestratorEligible: true,
      orchestratorPriority: 100,
      strengths: ['architecture', 'planning', 'review', 'integration', 'complex-reasoning'],
    },
    {
      id: DEFAULT_MODEL_PROFILE_IDS.claude,
      provider: 'claude-code',
      model: 'claude-sonnet-4-6',
      displayName: 'Claude Sonnet 4.6',
      aliases: ['claude', 'sonnet'],
      defaultForProvider: true,
      qualityTier: 'balanced',
      orchestratorEligible: true,
      orchestratorPriority: 50,
      strengths: ['implementation', 'review', 'testing', 'summarization'],
    },
    {
      id: DEFAULT_MODEL_PROFILE_IDS.codex,
      provider: 'codex',
      model: 'codex',
      displayName: 'Codex default',
      aliases: ['openai-codex'],
      defaultForProvider: true,
      qualityTier: 'frontier',
      movingAlias: true,
      orchestratorEligible: true,
      orchestratorPriority: 90,
      strengths: ['coding', 'repository-editing', 'testing', 'tool-use'],
    },
  ]),
);

export function createDefaultModelRegistry(): ModelRegistry {
  return new ModelRegistry({
    profiles: DEFAULT_MODEL_PROFILES,
    defaultProfileId: DEFAULT_MODEL_PROFILE_IDS.claude,
  });
}
