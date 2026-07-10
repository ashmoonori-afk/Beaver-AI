import { ModelRegistry } from './registry.js';
import { ModelProfileSchema, type ModelProfile } from './schema.js';

export const DEFAULT_MODEL_PROFILE_IDS = {
  claude: 'claude-code/sonnet-4.6',
  codex: 'codex/default',
} as const;

export const DEFAULT_MODEL_PROFILES: readonly ModelProfile[] = Object.freeze(
  ModelProfileSchema.array().parse([
    {
      id: DEFAULT_MODEL_PROFILE_IDS.claude,
      provider: 'claude-code',
      model: 'claude-sonnet-4-6',
      displayName: 'Claude Sonnet 4.6',
      aliases: ['claude', 'sonnet'],
      defaultForProvider: true,
    },
    {
      id: DEFAULT_MODEL_PROFILE_IDS.codex,
      provider: 'codex',
      model: 'codex',
      displayName: 'Codex default',
      aliases: ['openai-codex'],
      defaultForProvider: true,
    },
  ]),
);

export function createDefaultModelRegistry(): ModelRegistry {
  return new ModelRegistry({
    profiles: DEFAULT_MODEL_PROFILES,
    defaultProfileId: DEFAULT_MODEL_PROFILE_IDS.claude,
  });
}
