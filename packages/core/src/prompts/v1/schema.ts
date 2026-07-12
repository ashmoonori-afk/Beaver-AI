import { z } from 'zod';

export const PROMPT_REGISTRY_SCHEMA_VERSION = 'beaver.prompt-registry/v1' as const;
export const PROMPT_RESOLVER_VERSION = 'beaver.prompt-resolver/v1' as const;

const NonBlankStringSchema = z.string().refine((value) => value.trim().length > 0, {
  message: 'must contain a non-whitespace character',
});
const IdentifierSchema = z.string().trim().min(1);
const Sha256IdSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);

export const PromptPresetRefSchema = z.strictObject({
  id: IdentifierSchema,
  version: IdentifierSchema,
});

const ExactModelIdentitySchema = z.strictObject({
  provider: IdentifierSchema,
  model: IdentifierSchema,
});

const PromptPresetCompatibilitySchema = z.strictObject({
  providers: z.array(IdentifierSchema).min(1).optional(),
  families: z.array(IdentifierSchema).min(1).optional(),
  exactModels: z.array(ExactModelIdentitySchema).min(1).optional(),
});

const PromptPresetContentSchema = z.discriminatedUnion('coreMode', [
  z.strictObject({
    coreMode: z.literal('tuning'),
    tuningSection: NonBlankStringSchema,
  }),
  z.strictObject({
    coreMode: z.literal('replace'),
    corePrompt: NonBlankStringSchema,
  }),
]);

export const PromptPresetSourceSchema = z.strictObject({
  id: IdentifierSchema,
  version: IdentifierSchema,
  sourceRevision: IdentifierSchema,
  license: IdentifierSchema,
  compatibility: PromptPresetCompatibilitySchema.optional(),
  content: PromptPresetContentSchema,
});

const ExactModelRuleSchema = z.strictObject({
  id: IdentifierSchema,
  kind: z.literal('exact-model'),
  provider: IdentifierSchema,
  model: IdentifierSchema,
  preset: PromptPresetRefSchema,
});

const FamilyRuleSchema = z.strictObject({
  id: IdentifierSchema,
  kind: z.literal('family'),
  provider: IdentifierSchema.optional(),
  family: IdentifierSchema,
  preset: PromptPresetRefSchema,
});

const FallbackRuleSchema = z.strictObject({
  id: IdentifierSchema,
  kind: z.literal('fallback'),
  provider: IdentifierSchema.optional(),
  preset: PromptPresetRefSchema,
});

export const PromptPresetRuleSchema = z.discriminatedUnion('kind', [
  ExactModelRuleSchema,
  FamilyRuleSchema,
  FallbackRuleSchema,
]);

export const PromptRegistrySourceSchema = z.strictObject({
  schemaVersion: z.literal(PROMPT_REGISTRY_SCHEMA_VERSION),
  sourceRevision: IdentifierSchema,
  license: IdentifierSchema,
  presets: z.array(PromptPresetSourceSchema),
  rules: z.array(PromptPresetRuleSchema),
});

const RequestedModelIdentitySchema = z.strictObject({
  profileId: IdentifierSchema,
  provider: IdentifierSchema,
  model: IdentifierSchema,
  family: IdentifierSchema,
  profilePreset: PromptPresetRefSchema.optional(),
});

const TrustedPolicyForcedSelectorSchema = z.strictObject({
  preset: PromptPresetRefSchema,
  policySnapshotHash: Sha256IdSchema,
});

const ApprovedExplicitSelectorSchema = z.strictObject({
  preset: PromptPresetRefSchema,
  approvalGrantId: IdentifierSchema,
  approvedSnapshotHash: Sha256IdSchema,
});

const UntrustedProposalSchema = z.strictObject({
  source: z.enum(['repository', 'project']),
  preset: PromptPresetRefSchema,
});

export const ResolvePromptPresetRequestSchema = z.strictObject({
  identity: RequestedModelIdentitySchema,
  trustedPolicyForced: TrustedPolicyForcedSelectorSchema.optional(),
  approvedExplicit: ApprovedExplicitSelectorSchema.optional(),
  untrustedProposals: z.array(UntrustedProposalSchema).optional(),
});

export type PromptPresetRefInput = z.output<typeof PromptPresetRefSchema>;
export type PromptPresetSourceInput = z.output<typeof PromptPresetSourceSchema>;
export type PromptPresetRuleInput = z.output<typeof PromptPresetRuleSchema>;
export type PromptRegistrySourceInput = z.output<typeof PromptRegistrySourceSchema>;
export type ResolvePromptPresetRequest = z.output<typeof ResolvePromptPresetRequestSchema>;
