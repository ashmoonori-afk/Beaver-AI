import { z } from 'zod';

import { TaskRoleSchema, type TaskRole } from '../plan/schema.js';

/** Providers with a production adapter in Beaver today. */
export const MODEL_PROVIDERS = ['claude-code', 'codex'] as const;
export const ModelProviderIdSchema = z.enum(MODEL_PROVIDERS);
export type ModelProviderId = z.infer<typeof ModelProviderIdSchema>;

/** Coarse capability tier used by the recommendation advisor. */
export const MODEL_QUALITY_TIERS = ['frontier', 'balanced', 'fast'] as const;
export const ModelQualityTierSchema = z.enum(MODEL_QUALITY_TIERS);
export type ModelQualityTier = z.infer<typeof ModelQualityTierSchema>;

/**
 * Prompt-relevant model families. `other` is an intentional fallback:
 * registering a new model must not require a core release, while prompt
 * presets can still opt into a precise model-id matcher.
 */
export const MODEL_FAMILIES = [
  'claude',
  'codex',
  'gpt',
  'gemini',
  'glm',
  'kimi',
  'deepseek',
  'other',
] as const;
export const ModelFamilySchema = z.enum(MODEL_FAMILIES);
export type ModelFamily = z.infer<typeof ModelFamilySchema>;

export const ModelProfileSchema = z.strictObject({
  /** Stable Beaver-facing id, independent of an upstream model rename. */
  id: z.string().trim().min(1),
  provider: ModelProviderIdSchema,
  /** Exact model argument understood by the selected provider. */
  model: z.string().trim().min(1),
  displayName: z.string().trim().min(1).optional(),
  /** Omit to infer from model id/name through the family matcher. */
  family: ModelFamilySchema.optional(),
  /** Model metadata wins over family matching during prompt resolution. */
  promptPreset: z.string().trim().min(1).optional(),
  aliases: z.array(z.string().trim().min(1)).default([]),
  /** Required for deterministic provider-only routing. */
  defaultForProvider: z.boolean().default(false),
  /** Advisor-facing quality tier. This is metadata, never an execution guarantee. */
  qualityTier: ModelQualityTierSchema.default('balanced'),
  /** Moving aliases resolve to the newest model available to the user's account. */
  movingAlias: z.boolean().default(false),
  /** Disabled profiles remain parseable in old ledgers but cannot be recommended. */
  enabled: z.boolean().default(true),
  /** Omit to allow every Beaver task role. */
  allowedRoles: z.array(TaskRoleSchema).optional(),
  /** Whether this profile may bootstrap planning and model recommendation. */
  orchestratorEligible: z.boolean().default(false),
  /** Higher values win when several frontier orchestrator profiles are available. */
  orchestratorPriority: z.number().int().default(0),
  /** Short capability labels exposed to the LLM recommendation prompt. */
  strengths: z.array(z.string().trim().min(1)).default([]),
});
export type ModelProfileInput = z.input<typeof ModelProfileSchema>;
export type ModelProfile = z.output<typeof ModelProfileSchema>;

/** Normalized registry output: family/default fields are always materialized. */
export interface ResolvedModelProfile {
  readonly id: string;
  readonly provider: ModelProviderId;
  readonly model: string;
  readonly displayName?: string;
  readonly family: ModelFamily;
  readonly promptPreset?: string;
  readonly aliases: readonly string[];
  readonly defaultForProvider: boolean;
  readonly qualityTier: ModelQualityTier;
  readonly movingAlias: boolean;
  readonly enabled: boolean;
  readonly allowedRoles?: readonly TaskRole[];
  readonly orchestratorEligible: boolean;
  readonly orchestratorPriority: number;
  readonly strengths: readonly string[];
}

const ProfileSelectorSchema = z.strictObject({ profileId: z.string().trim().min(1) });
const ProviderSelectorSchema = z.strictObject({
  provider: ModelProviderIdSchema,
  model: z.string().trim().min(1).optional(),
});
const ModelSelectorSchema = z.strictObject({ model: z.string().trim().min(1) });

/**
 * A route selector deliberately has no partial-profile overlay semantics.
 * The highest-precedence selector is resolved as one unit, which prevents a
 * task's provider hint from accidentally inheriting a model from another
 * provider's role configuration.
 */
export const ModelRouteSelectorSchema = z.union([
  ProfileSelectorSchema,
  ProviderSelectorSchema,
  ModelSelectorSchema,
]);
export type ModelRouteSelector = z.infer<typeof ModelRouteSelectorSchema>;
