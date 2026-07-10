import type { ModelFamily, ResolvedModelProfile } from '../models/schema.js';

export interface PromptPresetMatcher {
  /** Every configured matcher dimension must match. */
  families?: readonly ModelFamily[];
  modelPatterns?: readonly RegExp[];
}

export interface ModelPromptPreset {
  id: string;
  /** Higher priority wins automatic matching. Equal top priorities fail closed. */
  priority?: number;
  matcher?: PromptPresetMatcher;
  /** Normal path: append a small model-specific section to the common core. */
  tuningSection?: string;
  /** Exceptional path for a model that cannot use the common core safely. */
  corePrompt?: string;
}

export class PromptPresetRegistryError extends Error {
  override readonly name = 'PromptPresetRegistryError';
}

function patternMatches(pattern: RegExp, value: string): boolean {
  pattern.lastIndex = 0;
  const matched = pattern.test(value);
  pattern.lastIndex = 0;
  return matched;
}

function matches(profile: ResolvedModelProfile, matcher: PromptPresetMatcher | undefined): boolean {
  if (!matcher) return false;
  const hasFamilyMatcher = matcher.families !== undefined && matcher.families.length > 0;
  const hasModelMatcher = matcher.modelPatterns !== undefined && matcher.modelPatterns.length > 0;
  if (!hasFamilyMatcher && !hasModelMatcher) return false;

  if (hasFamilyMatcher && !matcher.families?.includes(profile.family)) return false;
  if (hasModelMatcher) {
    const signals = [profile.id, profile.model, profile.displayName, ...profile.aliases].filter(
      (signal): signal is string => signal !== undefined,
    );
    if (
      !signals.some((signal) =>
        matcher.modelPatterns?.some((pattern) => patternMatches(pattern, signal)),
      )
    ) {
      return false;
    }
  }
  return true;
}

/** Immutable preset registry with senpi-style metadata -> matcher -> fallback resolution. */
export class PromptPresetRegistry {
  private readonly presets: readonly ModelPromptPreset[];
  private readonly byId: ReadonlyMap<string, ModelPromptPreset>;

  constructor(presets: readonly ModelPromptPreset[]) {
    const byId = new Map<string, ModelPromptPreset>();
    const normalized: ModelPromptPreset[] = [];
    for (const preset of presets) {
      const id = preset.id.trim();
      if (id.length === 0) throw new PromptPresetRegistryError('prompt preset id cannot be empty');
      if (byId.has(id)) throw new PromptPresetRegistryError(`duplicate prompt preset '${id}'`);
      if (!preset.corePrompt?.trim() && !preset.tuningSection?.trim()) {
        throw new PromptPresetRegistryError(
          `prompt preset '${id}' must define corePrompt or tuningSection`,
        );
      }
      const frozen = Object.freeze({ ...preset, id });
      byId.set(id, frozen);
      normalized.push(frozen);
    }
    this.presets = Object.freeze(normalized);
    this.byId = byId;
  }

  get(id: string): ModelPromptPreset | undefined {
    return this.byId.get(id);
  }

  resolve(profile: ResolvedModelProfile, explicitPresetId?: string): ModelPromptPreset | undefined {
    const metadataId = explicitPresetId ?? profile.promptPreset;
    if (metadataId !== undefined) {
      const preset = this.get(metadataId);
      if (!preset) {
        throw new PromptPresetRegistryError(`unknown prompt preset '${metadataId}'`);
      }
      return preset;
    }

    const matchesForProfile = this.presets.filter((preset) => matches(profile, preset.matcher));
    if (matchesForProfile.length === 0) return undefined;
    const highestPriority = Math.max(...matchesForProfile.map((preset) => preset.priority ?? 0));
    const winners = matchesForProfile.filter(
      (preset) => (preset.priority ?? 0) === highestPriority,
    );
    if (winners.length > 1) {
      throw new PromptPresetRegistryError(
        `ambiguous prompt preset for '${profile.id}' (${winners.map((preset) => preset.id).join(', ')})`,
      );
    }
    return winners[0];
  }
}

export const DEFAULT_MODEL_PROMPT_PRESETS: readonly ModelPromptPreset[] = Object.freeze([
  {
    id: 'beaver-codex',
    priority: 10,
    matcher: { families: ['codex'] },
    tuningSection:
      'Use explicit sections and ordered steps for multi-stage work. State which tool calls may run in parallel and which depend on earlier evidence. Keep requested output schemas exact.',
  },
  {
    id: 'beaver-claude',
    priority: 10,
    matcher: { families: ['claude'] },
    tuningSection:
      'Choose a well-supported approach and carry it through unless new evidence contradicts it. Apply set-wide requests to every item, and continue until all acceptance criteria are addressed.',
  },
  {
    id: 'beaver-gpt',
    priority: 10,
    matcher: { families: ['gpt'] },
    tuningSection:
      'Make dependencies between steps explicit. Use concise progress updates, validate structured outputs before returning them, and reserve deeper reasoning for ambiguous or multi-constraint decisions.',
  },
]);

export function createDefaultPromptPresetRegistry(): PromptPresetRegistry {
  return new PromptPresetRegistry(DEFAULT_MODEL_PROMPT_PRESETS);
}
