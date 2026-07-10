import { matchModelFamily, normalizeModelSignal } from './family.js';
import {
  ModelProfileSchema,
  ModelRouteSelectorSchema,
  type ModelProfile,
  type ModelProfileInput,
  type ModelProviderId,
  type ModelRouteSelector,
  type ResolvedModelProfile,
} from './schema.js';

export class ModelRegistryError extends Error {
  override readonly name = 'ModelRegistryError';
}

export interface ModelRegistryOptions {
  profiles: readonly ModelProfileInput[];
  /** Used when no explicit, task, or role selector is present. */
  defaultProfileId: string;
}

function profileProviderModelKey(provider: ModelProviderId, model: string): string {
  return `${provider}/${normalizeModelSignal(model)}`;
}

function freezeProfile(profile: ModelProfile): ResolvedModelProfile {
  const aliases = Object.freeze([...profile.aliases]);
  const family =
    profile.family ?? matchModelFamily(profile.model, profile.displayName, ...profile.aliases);

  return Object.freeze({
    id: profile.id,
    provider: profile.provider,
    model: profile.model,
    ...(profile.displayName !== undefined ? { displayName: profile.displayName } : {}),
    family,
    ...(profile.promptPreset !== undefined ? { promptPreset: profile.promptPreset } : {}),
    aliases,
    defaultForProvider: profile.defaultForProvider,
  });
}

/**
 * Immutable, fail-closed model catalog. Duplicate ids, aliases, or
 * provider/model pairs are rejected at construction so later resolution never
 * depends on registration order.
 */
export class ModelRegistry {
  readonly defaultProfileId: string;

  private readonly profiles: readonly ResolvedModelProfile[];
  private readonly byIdOrAlias: ReadonlyMap<string, ResolvedModelProfile>;
  private readonly byProviderModel: ReadonlyMap<string, ResolvedModelProfile>;
  private readonly defaultByProvider: ReadonlyMap<ModelProviderId, ResolvedModelProfile>;

  constructor(options: ModelRegistryOptions) {
    if (options.profiles.length === 0) {
      throw new ModelRegistryError('model registry requires at least one profile');
    }

    const profiles: ResolvedModelProfile[] = [];
    const byIdOrAlias = new Map<string, ResolvedModelProfile>();
    const byProviderModel = new Map<string, ResolvedModelProfile>();
    const defaultByProvider = new Map<ModelProviderId, ResolvedModelProfile>();

    for (const input of options.profiles) {
      const profile = freezeProfile(ModelProfileSchema.parse(input));
      const identitySignals = [profile.id, ...profile.aliases];
      for (const signal of identitySignals) {
        const key = normalizeModelSignal(signal);
        const previous = byIdOrAlias.get(key);
        if (previous) {
          throw new ModelRegistryError(
            `duplicate model id/alias '${signal}' (${previous.id}, ${profile.id})`,
          );
        }
        byIdOrAlias.set(key, profile);
      }

      const providerModelKey = profileProviderModelKey(profile.provider, profile.model);
      const duplicateModel = byProviderModel.get(providerModelKey);
      if (duplicateModel) {
        throw new ModelRegistryError(
          `duplicate provider/model '${profile.provider}/${profile.model}' (${duplicateModel.id}, ${profile.id})`,
        );
      }
      byProviderModel.set(providerModelKey, profile);

      if (profile.defaultForProvider) {
        const previousDefault = defaultByProvider.get(profile.provider);
        if (previousDefault) {
          throw new ModelRegistryError(
            `provider '${profile.provider}' has multiple defaults (${previousDefault.id}, ${profile.id})`,
          );
        }
        defaultByProvider.set(profile.provider, profile);
      }
      profiles.push(profile);
    }

    const defaultProfile = byIdOrAlias.get(normalizeModelSignal(options.defaultProfileId));
    if (!defaultProfile) {
      throw new ModelRegistryError(`unknown default profile '${options.defaultProfileId}'`);
    }

    this.defaultProfileId = defaultProfile.id;
    this.profiles = Object.freeze(profiles);
    this.byIdOrAlias = byIdOrAlias;
    this.byProviderModel = byProviderModel;
    this.defaultByProvider = defaultByProvider;
  }

  list(): readonly ResolvedModelProfile[] {
    return this.profiles;
  }

  get(profileIdOrAlias: string): ResolvedModelProfile | undefined {
    return this.byIdOrAlias.get(normalizeModelSignal(profileIdOrAlias));
  }

  getDefault(): ResolvedModelProfile {
    // Constructor proves this exists.
    return this.get(this.defaultProfileId) as ResolvedModelProfile;
  }

  resolve(input: ModelRouteSelector): ResolvedModelProfile {
    const selector = ModelRouteSelectorSchema.parse(input);

    if ('profileId' in selector) {
      const profile = this.get(selector.profileId);
      if (!profile) {
        throw new ModelRegistryError(`unknown model profile '${selector.profileId}'`);
      }
      return profile;
    }

    if ('provider' in selector) {
      if (selector.model !== undefined) {
        const profile = this.byProviderModel.get(
          profileProviderModelKey(selector.provider, selector.model),
        );
        if (!profile) {
          throw new ModelRegistryError(
            `unknown provider/model '${selector.provider}/${selector.model}'`,
          );
        }
        return profile;
      }

      const providerDefault = this.defaultByProvider.get(selector.provider);
      if (!providerDefault) {
        throw new ModelRegistryError(
          `provider '${selector.provider}' has no default model profile`,
        );
      }
      return providerDefault;
    }

    const signal = normalizeModelSignal(selector.model);
    const matches = this.profiles.filter(
      (profile) =>
        normalizeModelSignal(profile.model) === signal ||
        profile.aliases.some((alias) => normalizeModelSignal(alias) === signal),
    );
    if (matches.length === 0) {
      throw new ModelRegistryError(`unknown model '${selector.model}'`);
    }
    if (matches.length > 1) {
      throw new ModelRegistryError(
        `ambiguous model '${selector.model}' (${matches.map((profile) => profile.id).join(', ')})`,
      );
    }
    return matches[0] as ResolvedModelProfile;
  }
}
