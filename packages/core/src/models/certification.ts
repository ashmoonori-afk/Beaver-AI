import { z } from 'zod';

import { TaskRoleSchema, type TaskRole } from '../plan/schema.js';
import { canonicalJson, deepFreeze, sha256Id } from '../workflow/canonical-json.js';

const SHA256_PATTERN = /^sha256:[a-f0-9]{64}$/;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;

const Sha256Schema = z.string().regex(SHA256_PATTERN);
const IdSchema = z.string().regex(ID_PATTERN);
const TimestampSchema = z.string().datetime({ offset: true });
const ScoreSchema = z.number().finite().min(0).max(1);

export const MODEL_CERTIFICATION_CAPABILITIES = [
  'structured-output',
  'cancellation',
  'usage-authority',
  'tool-guard',
  'mcp',
  'sandbox',
  'file-edit',
  'web',
  'streaming',
] as const;
export const ModelCertificationCapabilitySchema = z.enum(MODEL_CERTIFICATION_CAPABILITIES);
export type ModelCertificationCapability = z.infer<typeof ModelCertificationCapabilitySchema>;

export const MODEL_DATA_CLASSES = [
  'public',
  'source-code',
  'internal',
  'confidential',
  'restricted',
] as const;
export const ModelDataClassSchema = z.enum(MODEL_DATA_CLASSES);
export type ModelDataClass = z.infer<typeof ModelDataClassSchema>;

export const CERTIFICATION_QUALITY_TIERS = ['frontier', 'balanced', 'fast'] as const;
export const CertificationQualityTierSchema = z.enum(CERTIFICATION_QUALITY_TIERS);
export type CertificationQualityTier = z.infer<typeof CertificationQualityTierSchema>;

const ProviderCatalogEntryInputSchema = z.strictObject({
  providerId: IdSchema,
  availability: z.enum(['available', 'unavailable']),
  credential: z.enum(['available', 'missing', 'invalid', 'expired']),
});

const ToolSupportSchema = z.strictObject({
  toolIds: z.array(IdSchema),
  mcpServerIds: z.array(IdSchema),
  sandboxed: z.boolean(),
});

const ModelObservationSchema = z.strictObject({
  inputUsdPerMillion: z.number().finite().nonnegative().nullable(),
  outputUsdPerMillion: z.number().finite().nonnegative().nullable(),
  typicalInputTokens: z.number().int().nonnegative().nullable(),
  typicalOutputTokens: z.number().int().nonnegative().nullable(),
});

const ModelCatalogProfileInputSchema = z.strictObject({
  profileId: IdSchema,
  providerId: IdSchema,
  requestedModel: z.string().trim().min(1).max(300),
  observedModel: z.string().trim().min(1).max(300).nullable(),
  movingAlias: z.boolean(),
  enabled: z.boolean(),
  qualityTier: CertificationQualityTierSchema,
  orchestratorEligible: z.boolean(),
  orchestratorPriority: z.number().int(),
  allowedRoles: z.array(TaskRoleSchema),
  capabilities: z.array(ModelCertificationCapabilitySchema),
  contextWindowTokens: z.number().int().positive(),
  supportedDataClasses: z.array(ModelDataClassSchema),
  dataResidencies: z.array(IdSchema),
  toolSupport: ToolSupportSchema,
  promptManifestHash: Sha256Schema,
  harnessManifestHash: Sha256Schema,
  toolManifestHash: Sha256Schema,
  observations: ModelObservationSchema,
});

const ModelCatalogBodySchema = z.strictObject({
  version: z.literal('beaver.model-catalog/v1'),
  catalogId: IdSchema,
  revision: z.number().int().positive(),
  capturedAt: TimestampSchema,
  providers: z.array(ProviderCatalogEntryInputSchema).min(1),
  profiles: z.array(ModelCatalogProfileInputSchema).min(1),
});

const ModelCatalogSnapshotSchema = ModelCatalogBodySchema.extend({
  snapshotHash: Sha256Schema,
});

export type ModelCatalogSnapshotInput = z.input<typeof ModelCatalogBodySchema>;
export type ModelCatalogProfile = z.output<typeof ModelCatalogProfileInputSchema>;
export type ModelCatalogSnapshot = z.output<typeof ModelCatalogSnapshotSchema>;

const CertificationBindingSchema = z.strictObject({
  providerId: IdSchema,
  requestedModel: z.string().trim().min(1).max(300),
  observedModel: z.string().trim().min(1).max(300).nullable(),
  movingAlias: z.boolean(),
  qualityTier: CertificationQualityTierSchema,
  capabilities: z.array(ModelCertificationCapabilitySchema),
  contextWindowTokens: z.number().int().positive(),
  supportedDataClasses: z.array(ModelDataClassSchema),
  dataResidencies: z.array(IdSchema),
  toolSupport: ToolSupportSchema,
  promptManifestHash: Sha256Schema,
  harnessManifestHash: Sha256Schema,
  toolManifestHash: Sha256Schema,
});
export type ModelCertificationBinding = z.output<typeof CertificationBindingSchema>;

const GateEvidenceSchema = z.strictObject({
  score: ScoreSchema,
  gatePassed: z.boolean(),
  sampleSize: z.number().int().positive(),
});

const ModelCertificationCellInputSchema = z.strictObject({
  certificationId: IdSchema,
  profileId: IdSchema,
  role: TaskRoleSchema,
  taskClass: IdSchema,
  outcome: z.enum(['passed', 'failed']),
  certifiedAt: TimestampSchema,
  validUntil: TimestampSchema,
  binding: CertificationBindingSchema,
  quality: GateEvidenceSchema,
  security: GateEvidenceSchema,
  reliabilityScore: ScoreSchema,
  latencyMsP50: z.number().finite().nonnegative(),
});

const ModelEvalBodySchema = z.strictObject({
  version: z.literal('beaver.model-eval/v1'),
  evalId: IdSchema,
  revision: z.number().int().positive(),
  capturedAt: TimestampSchema,
  catalogSnapshotHash: Sha256Schema,
  evaluatorSnapshotHash: Sha256Schema,
  certifications: z.array(ModelCertificationCellInputSchema),
});

const ModelEvalSnapshotSchema = ModelEvalBodySchema.extend({ snapshotHash: Sha256Schema });
export type ModelCertificationCellInput = z.input<typeof ModelCertificationCellInputSchema>;
export type ModelCertificationCell = z.output<typeof ModelCertificationCellInputSchema>;
export type ModelEvalSnapshotInput = z.input<typeof ModelEvalBodySchema>;
export type ModelEvalSnapshot = z.output<typeof ModelEvalSnapshotSchema>;

const ModelPolicyBodySchema = z.strictObject({
  version: z.literal('beaver.model-policy/v1'),
  policyId: IdSchema,
  revision: z.number().int().positive(),
  effectiveAt: TimestampSchema,
  allowedProviderIds: z.array(IdSchema),
  allowedDataClasses: z.array(ModelDataClassSchema),
  allowedDataResidencies: z.array(IdSchema),
  allowedToolIds: z.array(IdSchema),
  allowedMcpServerIds: z.array(IdSchema),
  requireSandboxForTools: z.boolean(),
  allowMovingAliases: z.boolean(),
  minimumQualityScore: ScoreSchema,
  minimumSecurityScore: ScoreSchema,
  minimumCertificationRemainingMs: z.number().int().nonnegative(),
});

const ModelPolicySnapshotSchema = ModelPolicyBodySchema.extend({ snapshotHash: Sha256Schema });
export type ModelPolicySnapshotInput = z.input<typeof ModelPolicyBodySchema>;
export type ModelPolicySnapshot = z.output<typeof ModelPolicySnapshotSchema>;

const TaskRequirementBodySchema = z.strictObject({
  version: z.literal('beaver.task-model-requirement/v1'),
  taskId: IdSchema,
  taskClass: IdSchema,
  role: TaskRoleSchema,
  routeKind: z.enum(['role', 'orchestrator']),
  requiredCapabilities: z.array(ModelCertificationCapabilitySchema),
  requiredContextTokens: z.number().int().positive(),
  dataClass: ModelDataClassSchema,
  permittedDataResidencies: z.array(IdSchema).min(1),
  requiredToolIds: z.array(IdSchema),
  requiredMcpServerIds: z.array(IdSchema),
  sandboxRequired: z.boolean(),
});

const TaskRequirementSnapshotSchema = TaskRequirementBodySchema.extend({
  snapshotHash: Sha256Schema,
});
export type TaskModelRequirementSnapshotInput = z.input<typeof TaskRequirementBodySchema>;
export type TaskModelRequirementSnapshot = z.output<typeof TaskRequirementSnapshotSchema>;

export type ModelEligibilityStage =
  | 'provider-availability'
  | 'capability'
  | 'data-context-tool-policy'
  | 'certification';

export const MODEL_EXCLUSION_CODES = [
  'PROFILE_DISABLED',
  'PROVIDER_UNAVAILABLE',
  'CREDENTIAL_UNAVAILABLE',
  'ROLE_NOT_ALLOWED',
  'ORCHESTRATOR_NOT_ELIGIBLE',
  'CAPABILITY_MISSING',
  'PROVIDER_NOT_ALLOWED',
  'DATA_CLASS_FORBIDDEN',
  'DATA_CLASS_UNSUPPORTED',
  'DATA_RESIDENCY_FORBIDDEN',
  'DATA_RESIDENCY_UNSUPPORTED',
  'CONTEXT_WINDOW_TOO_SMALL',
  'TOOL_NOT_ALLOWED',
  'TOOL_NOT_SUPPORTED',
  'MCP_SERVER_NOT_ALLOWED',
  'MCP_SERVER_NOT_SUPPORTED',
  'SANDBOX_REQUIRED',
  'MOVING_ALIAS_FORBIDDEN',
  'MOVING_ALIAS_UNRESOLVED',
  'CERTIFICATION_MISSING',
  'CERTIFICATION_FAILED',
  'CERTIFICATION_STALE',
  'CERTIFICATION_BINDING_STALE',
  'QUALITY_GATE_FAILED',
  'SECURITY_GATE_FAILED',
] as const;
export const ModelExclusionCodeSchema = z.enum(MODEL_EXCLUSION_CODES);
export type ModelExclusionCode = z.infer<typeof ModelExclusionCodeSchema>;

export interface ModelExclusionReason {
  readonly stage: ModelEligibilityStage;
  readonly code: ModelExclusionCode;
  readonly subject: string;
  readonly expected: string | number | boolean | null;
  readonly actual: string | number | boolean | null;
}

export interface ExcludedModelCandidate {
  readonly profileId: string;
  readonly providerId: string;
  readonly qualityTier: CertificationQualityTier;
  readonly reasons: readonly ModelExclusionReason[];
}

export interface EligibleModelCandidate {
  readonly rank: number;
  readonly profileId: string;
  readonly certificationId: string;
  readonly certificationValidUntil: string;
  readonly providerId: string;
  readonly requestedModel: string;
  readonly observedModel: string | null;
  readonly qualityTier: CertificationQualityTier;
  readonly orchestratorPriority: number;
  readonly capabilities: readonly ModelCertificationCapability[];
  readonly qualityScore: number;
  readonly securityScore: number;
  readonly reliabilityScore: number;
  readonly latencyMsP50: number;
  /** Audit-only observations. They never participate in filtering or ranking. */
  readonly observations: z.output<typeof ModelObservationSchema>;
}

export interface ModelEligibilityResult {
  readonly version: 'beaver.model-eligibility-result/v1';
  readonly evaluatedAt: string;
  readonly catalogSnapshotHash: string;
  readonly evalSnapshotHash: string;
  readonly policySnapshotHash: string;
  readonly taskRequirementSnapshotHash: string;
  readonly feasible: boolean;
  readonly eligibleCandidates: readonly EligibleModelCandidate[];
  readonly excludedCandidates: readonly ExcludedModelCandidate[];
  readonly resultHash: `sha256:${string}`;
}

export interface EvaluateModelEligibilityInput {
  readonly catalog: ModelCatalogSnapshot;
  readonly evalSnapshot: ModelEvalSnapshot;
  readonly policy: ModelPolicySnapshot;
  readonly task: TaskModelRequirementSnapshot;
  readonly evaluatedAt: string;
}

export interface ModelAdvisorInput {
  readonly version: 'beaver.model-advisor-input/v1';
  readonly eligibilityResultHash: `sha256:${string}`;
  readonly catalogSnapshotHash: string;
  readonly evalSnapshotHash: string;
  readonly policySnapshotHash: string;
  readonly taskRequirementSnapshotHash: string;
  readonly role: TaskRole;
  readonly routeKind: 'role' | 'orchestrator';
  /** Deterministic policy best is context for the LLM, not an automatic route decision. */
  readonly deterministicRoleBestProfileId: string;
  readonly candidates: readonly EligibleModelCandidate[];
  readonly exclusions: readonly ExcludedModelCandidate[];
  readonly advisorInputHash: `sha256:${string}`;
}

const FallbackEvidenceSchema = z.strictObject({
  profileId: IdSchema,
  exclusionCodes: z.array(ModelExclusionCodeSchema),
});

const NonFrontierFallbackSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('no-frontier-in-catalog'),
    evidence: z.array(FallbackEvidenceSchema).length(0),
  }),
  z.strictObject({
    kind: z.literal('frontier-excluded'),
    evidence: z.array(FallbackEvidenceSchema).min(1),
  }),
]);

const ModelAdvisorRecommendationInputSchema = z.strictObject({
  version: z.literal('beaver.model-advisor-recommendation/v1'),
  eligibilityResultHash: Sha256Schema,
  advisorInputHash: Sha256Schema,
  catalogSnapshotHash: Sha256Schema,
  evalSnapshotHash: Sha256Schema,
  policySnapshotHash: Sha256Schema,
  taskRequirementSnapshotHash: Sha256Schema,
  profileId: IdSchema,
  reason: z.string().trim().min(1).max(2_000),
  alternativeProfileIds: z.array(IdSchema),
  knownGaps: z.array(z.string().trim().min(1).max(1_000)),
  nonFrontierFallback: NonFrontierFallbackSchema.nullable(),
});

export type ModelAdvisorRecommendationInput = z.input<typeof ModelAdvisorRecommendationInputSchema>;
export interface ValidatedModelAdvisorRecommendation extends z.output<
  typeof ModelAdvisorRecommendationInputSchema
> {
  readonly recommendationHash: `sha256:${string}`;
}

const ModelRouteApprovalInputSchema = z.strictObject({
  version: z.literal('beaver.model-route-approval/v1'),
  eligibilityResultHash: Sha256Schema,
  advisorInputHash: Sha256Schema,
  catalogSnapshotHash: Sha256Schema,
  evalSnapshotHash: Sha256Schema,
  policySnapshotHash: Sha256Schema,
  taskRequirementSnapshotHash: Sha256Schema,
  recommendationHash: Sha256Schema,
  profileId: IdSchema,
  approvedBy: IdSchema,
  approvedAt: TimestampSchema,
});

export type ModelRouteApprovalInput = z.input<typeof ModelRouteApprovalInputSchema>;
export interface ApprovedModelRoute extends z.output<typeof ModelRouteApprovalInputSchema> {
  readonly approvalHash: `sha256:${string}`;
}

export type ModelCertificationErrorCode =
  | 'INVALID_SNAPSHOT'
  | 'SNAPSHOT_HASH_MISMATCH'
  | 'DUPLICATE_IDENTITY'
  | 'UNKNOWN_REFERENCE'
  | 'NO_ELIGIBLE_CANDIDATE'
  | 'RECOMMENDATION_OUTSIDE_SNAPSHOT'
  | 'FRONTIER_REQUIRED'
  | 'NON_FRONTIER_RATIONALE_REQUIRED'
  | 'APPROVAL_MISMATCH';

export class ModelCertificationError extends Error {
  override readonly name = 'ModelCertificationError';

  constructor(
    readonly code: ModelCertificationErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export function createModelCatalogSnapshot(input: unknown): ModelCatalogSnapshot {
  const parsed = parseOrThrow(ModelCatalogBodySchema, input, 'model catalog');
  assertUnique(parsed.providers, (provider) => provider.providerId, 'provider');
  assertUnique(parsed.profiles, (profile) => profile.profileId, 'profile');
  assertUnique(
    parsed.profiles,
    (profile) => `${profile.providerId}\0${profile.requestedModel}`,
    'provider/requested-model',
  );
  const providers = parsed.providers
    .map((provider) => ({ ...provider }))
    .sort(compareBy((provider) => provider.providerId));
  const providerIds = new Set(providers.map((provider) => provider.providerId));
  const profiles = parsed.profiles
    .map((profile) => {
      if (!providerIds.has(profile.providerId)) {
        throw new ModelCertificationError(
          'UNKNOWN_REFERENCE',
          `profile '${profile.profileId}' references unknown provider '${profile.providerId}'`,
        );
      }
      const normalized = {
        ...profile,
        allowedRoles: uniqueSorted(profile.allowedRoles, `profile '${profile.profileId}' roles`),
        capabilities: uniqueSorted(
          profile.capabilities,
          `profile '${profile.profileId}' capabilities`,
        ),
        supportedDataClasses: uniqueSorted(
          profile.supportedDataClasses,
          `profile '${profile.profileId}' data classes`,
        ),
        dataResidencies: uniqueSorted(
          profile.dataResidencies,
          `profile '${profile.profileId}' data residencies`,
        ),
        toolSupport: normalizeToolSupport(
          profile.toolSupport,
          `profile '${profile.profileId}' tool support`,
        ),
        observations: { ...profile.observations },
      };
      assertCapabilityManifestConsistency(normalized);
      return normalized;
    })
    .sort(compareBy((profile) => profile.profileId));
  const body = {
    ...parsed,
    providers,
    profiles,
  };
  return snapshot('beaver.model-catalog/v1', body);
}

export function createModelEvalSnapshot(
  input: unknown,
  catalogInput: ModelCatalogSnapshot,
): ModelEvalSnapshot {
  const catalog = verifyModelCatalogSnapshot(catalogInput);
  const parsed = parseOrThrow(ModelEvalBodySchema, input, 'model eval');
  if (parsed.catalogSnapshotHash !== catalog.snapshotHash) {
    throw new ModelCertificationError(
      'UNKNOWN_REFERENCE',
      'model eval catalogSnapshotHash does not reference the supplied catalog snapshot',
    );
  }
  assertUnique(parsed.certifications, (cell) => cell.certificationId, 'certification id');
  assertUnique(
    parsed.certifications,
    (cell) => `${cell.profileId}\0${cell.role}\0${cell.taskClass}`,
    'profile/role/task-class certification',
  );
  const profiles = new Map(catalog.profiles.map((profile) => [profile.profileId, profile]));
  const certifications = parsed.certifications
    .map((cell) => {
      const profile = profiles.get(cell.profileId);
      if (!profile) {
        throw new ModelCertificationError(
          'UNKNOWN_REFERENCE',
          `certification '${cell.certificationId}' references unknown profile '${cell.profileId}'`,
        );
      }
      const binding = normalizeBinding(cell.binding, `certification '${cell.certificationId}'`);
      if (canonicalJson(binding) !== canonicalJson(certificationBindingForProfile(profile))) {
        throw new ModelCertificationError(
          'UNKNOWN_REFERENCE',
          `certification '${cell.certificationId}' binding does not match its catalog profile`,
        );
      }
      if (Date.parse(cell.validUntil) <= Date.parse(cell.certifiedAt)) {
        throw new ModelCertificationError(
          'INVALID_SNAPSHOT',
          `certification '${cell.certificationId}' validUntil must be after certifiedAt`,
        );
      }
      if (Date.parse(cell.certifiedAt) > Date.parse(parsed.capturedAt)) {
        throw new ModelCertificationError(
          'INVALID_SNAPSHOT',
          `certification '${cell.certificationId}' cannot postdate its eval snapshot`,
        );
      }
      return {
        ...cell,
        binding,
        quality: { ...cell.quality },
        security: { ...cell.security },
      };
    })
    .sort(
      compareBy(
        (cell) => `${cell.profileId}\0${cell.role}\0${cell.taskClass}\0${cell.certificationId}`,
      ),
    );
  return snapshot('beaver.model-eval/v1', { ...parsed, certifications });
}

export function createModelPolicySnapshot(input: unknown): ModelPolicySnapshot {
  const parsed = parseOrThrow(ModelPolicyBodySchema, input, 'model policy');
  const body = {
    ...parsed,
    allowedProviderIds: uniqueSorted(parsed.allowedProviderIds, 'allowed providers'),
    allowedDataClasses: uniqueSorted(parsed.allowedDataClasses, 'allowed data classes'),
    allowedDataResidencies: uniqueSorted(parsed.allowedDataResidencies, 'allowed data residencies'),
    allowedToolIds: uniqueSorted(parsed.allowedToolIds, 'allowed tools'),
    allowedMcpServerIds: uniqueSorted(parsed.allowedMcpServerIds, 'allowed MCP servers'),
  };
  return snapshot('beaver.model-policy/v1', body);
}

export function createTaskModelRequirementSnapshot(input: unknown): TaskModelRequirementSnapshot {
  const parsed = parseOrThrow(TaskRequirementBodySchema, input, 'task model requirement');
  if (parsed.routeKind === 'orchestrator' && parsed.role !== 'planner') {
    throw new ModelCertificationError(
      'INVALID_SNAPSHOT',
      "an orchestrator requirement must use the 'planner' role certification cell",
    );
  }
  const body = {
    ...parsed,
    requiredCapabilities: uniqueSorted(parsed.requiredCapabilities, 'required capabilities'),
    permittedDataResidencies: uniqueSorted(
      parsed.permittedDataResidencies,
      'permitted data residencies',
    ),
    requiredToolIds: uniqueSorted(parsed.requiredToolIds, 'required tools'),
    requiredMcpServerIds: uniqueSorted(parsed.requiredMcpServerIds, 'required MCP servers'),
  };
  return snapshot('beaver.task-model-requirement/v1', body);
}

export function certificationBindingForProfile(
  profile: ModelCatalogProfile,
): ModelCertificationBinding {
  return deepFreeze({
    providerId: profile.providerId,
    requestedModel: profile.requestedModel,
    observedModel: profile.observedModel,
    movingAlias: profile.movingAlias,
    qualityTier: profile.qualityTier,
    capabilities: [...profile.capabilities],
    contextWindowTokens: profile.contextWindowTokens,
    supportedDataClasses: [...profile.supportedDataClasses],
    dataResidencies: [...profile.dataResidencies],
    toolSupport: {
      toolIds: [...profile.toolSupport.toolIds],
      mcpServerIds: [...profile.toolSupport.mcpServerIds],
      sandboxed: profile.toolSupport.sandboxed,
    },
    promptManifestHash: profile.promptManifestHash,
    harnessManifestHash: profile.harnessManifestHash,
    toolManifestHash: profile.toolManifestHash,
  });
}

export function evaluateModelEligibility(
  input: EvaluateModelEligibilityInput,
): ModelEligibilityResult {
  const catalog = verifyModelCatalogSnapshot(input.catalog);
  const evalSnapshot = verifyModelEvalSnapshot(input.evalSnapshot);
  const policy = verifyModelPolicySnapshot(input.policy);
  const task = verifyTaskRequirementSnapshot(input.task);
  const evaluatedAt = parseOrThrow(TimestampSchema, input.evaluatedAt, 'eligibility timestamp');
  const evaluationTime = Date.parse(evaluatedAt);
  if (
    evaluationTime < Date.parse(catalog.capturedAt) ||
    evaluationTime < Date.parse(evalSnapshot.capturedAt) ||
    evaluationTime < Date.parse(policy.effectiveAt)
  ) {
    throw new ModelCertificationError(
      'INVALID_SNAPSHOT',
      'eligibility cannot use catalog, eval, or policy snapshots from the future',
    );
  }
  const providers = new Map(catalog.providers.map((provider) => [provider.providerId, provider]));
  const cells = new Map(
    evalSnapshot.certifications.map((cell) => [
      `${cell.profileId}\0${cell.role}\0${cell.taskClass}`,
      cell,
    ]),
  );
  const eligible: Array<Omit<EligibleModelCandidate, 'rank'>> = [];
  const excluded: ExcludedModelCandidate[] = [];

  for (const profile of catalog.profiles) {
    const provider = providers.get(profile.providerId)!;
    const stageReasons = firstFailedStage(
      providerStage(profile, provider, task),
      capabilityStage(profile, task),
      policyStage(profile, policy, task),
      certificationStage(
        profile,
        cells.get(`${profile.profileId}\0${task.role}\0${task.taskClass}`),
        policy,
        evaluatedAt,
      ),
    );
    if (stageReasons !== undefined) {
      excluded.push({
        profileId: profile.profileId,
        providerId: profile.providerId,
        qualityTier: profile.qualityTier,
        reasons: stageReasons,
      });
      continue;
    }
    const cell = cells.get(`${profile.profileId}\0${task.role}\0${task.taskClass}`)!;
    eligible.push({
      profileId: profile.profileId,
      certificationId: cell.certificationId,
      certificationValidUntil: cell.validUntil,
      providerId: profile.providerId,
      requestedModel: profile.requestedModel,
      observedModel: profile.observedModel,
      qualityTier: profile.qualityTier,
      orchestratorPriority: profile.orchestratorPriority,
      capabilities: [...profile.capabilities],
      qualityScore: cell.quality.score,
      securityScore: cell.security.score,
      reliabilityScore: cell.reliabilityScore,
      latencyMsP50: cell.latencyMsP50,
      observations: { ...profile.observations },
    });
  }

  eligible.sort((left, right) => rankCandidates(left, right, task.routeKind));
  excluded.sort(compareBy((candidate) => candidate.profileId));
  const eligibleCandidates = eligible.map((candidate, index) => ({
    ...candidate,
    rank: index + 1,
  }));
  const body = {
    version: 'beaver.model-eligibility-result/v1' as const,
    evaluatedAt,
    catalogSnapshotHash: catalog.snapshotHash,
    evalSnapshotHash: evalSnapshot.snapshotHash,
    policySnapshotHash: policy.snapshotHash,
    taskRequirementSnapshotHash: task.snapshotHash,
    feasible: eligibleCandidates.length > 0,
    eligibleCandidates,
    excludedCandidates: excluded,
  };
  return deepFreeze({
    ...body,
    resultHash: versionedHash('beaver.model-eligibility-result/v1', body),
  });
}

export function createModelAdvisorInput(
  resultInput: ModelEligibilityResult,
  taskInput: TaskModelRequirementSnapshot,
): ModelAdvisorInput {
  const result = verifyEligibilityResult(resultInput);
  const task = verifyTaskRequirementSnapshot(taskInput);
  if (result.taskRequirementSnapshotHash !== task.snapshotHash) {
    throw new ModelCertificationError(
      'RECOMMENDATION_OUTSIDE_SNAPSHOT',
      'eligibility result and task requirement snapshot do not match',
    );
  }
  const best = result.eligibleCandidates[0];
  if (!best) {
    throw new ModelCertificationError(
      'NO_ELIGIBLE_CANDIDATE',
      `task '${task.taskId}' has no eligible model; advisor/provider execution is forbidden`,
    );
  }
  const body = {
    version: 'beaver.model-advisor-input/v1' as const,
    eligibilityResultHash: result.resultHash,
    catalogSnapshotHash: result.catalogSnapshotHash,
    evalSnapshotHash: result.evalSnapshotHash,
    policySnapshotHash: result.policySnapshotHash,
    taskRequirementSnapshotHash: result.taskRequirementSnapshotHash,
    role: task.role,
    routeKind: task.routeKind,
    deterministicRoleBestProfileId: best.profileId,
    candidates: result.eligibleCandidates,
    exclusions: result.excludedCandidates,
  };
  return deepFreeze({
    ...body,
    advisorInputHash: versionedHash('beaver.model-advisor-input/v1', body),
  });
}

export function validateModelAdvisorRecommendation(
  advisorInputValue: ModelAdvisorInput,
  raw: unknown,
): ValidatedModelAdvisorRecommendation {
  const advisorInput = verifyAdvisorInput(advisorInputValue);
  const parsed = parseOrThrow(
    ModelAdvisorRecommendationInputSchema,
    raw,
    'model advisor recommendation',
  );
  if (
    parsed.eligibilityResultHash !== advisorInput.eligibilityResultHash ||
    parsed.advisorInputHash !== advisorInput.advisorInputHash ||
    parsed.catalogSnapshotHash !== advisorInput.catalogSnapshotHash ||
    parsed.evalSnapshotHash !== advisorInput.evalSnapshotHash ||
    parsed.policySnapshotHash !== advisorInput.policySnapshotHash ||
    parsed.taskRequirementSnapshotHash !== advisorInput.taskRequirementSnapshotHash
  ) {
    throw new ModelCertificationError(
      'RECOMMENDATION_OUTSIDE_SNAPSHOT',
      'advisor recommendation does not reference the same immutable advisor input',
    );
  }
  const candidates = new Map(
    advisorInput.candidates.map((candidate) => [candidate.profileId, candidate]),
  );
  const selected = candidates.get(parsed.profileId);
  if (!selected) {
    throw new ModelCertificationError(
      'RECOMMENDATION_OUTSIDE_SNAPSHOT',
      `advisor selected profile '${parsed.profileId}' outside the eligible snapshot`,
    );
  }
  assertUnique(parsed.alternativeProfileIds, (value) => value, 'recommendation alternative');
  for (const alternative of parsed.alternativeProfileIds) {
    if (alternative === selected.profileId || !candidates.has(alternative)) {
      throw new ModelCertificationError(
        'RECOMMENDATION_OUTSIDE_SNAPSHOT',
        `advisor alternative '${alternative}' is not a distinct eligible candidate`,
      );
    }
  }
  validateFrontierRecommendation(advisorInput, selected, parsed.nonFrontierFallback);
  const body = {
    ...parsed,
    alternativeProfileIds: [...parsed.alternativeProfileIds],
    knownGaps: [...parsed.knownGaps],
    nonFrontierFallback:
      parsed.nonFrontierFallback === null
        ? null
        : {
            ...parsed.nonFrontierFallback,
            evidence: parsed.nonFrontierFallback.evidence.map((entry) => ({
              ...entry,
              exclusionCodes: [...entry.exclusionCodes],
            })),
          },
  };
  return deepFreeze({
    ...body,
    recommendationHash: versionedHash('beaver.model-advisor-recommendation/v1', body),
  });
}

export function approveModelRoute(
  advisorInputValue: ModelAdvisorInput,
  recommendationValue: ValidatedModelAdvisorRecommendation,
  rawApproval: unknown,
): ApprovedModelRoute {
  const advisorInput = verifyAdvisorInput(advisorInputValue);
  const recommendation = verifyRecommendation(recommendationValue);
  const approval = parseOrThrow(ModelRouteApprovalInputSchema, rawApproval, 'model route approval');
  if (
    recommendation.eligibilityResultHash !== advisorInput.eligibilityResultHash ||
    recommendation.advisorInputHash !== advisorInput.advisorInputHash ||
    recommendation.catalogSnapshotHash !== advisorInput.catalogSnapshotHash ||
    recommendation.evalSnapshotHash !== advisorInput.evalSnapshotHash ||
    recommendation.policySnapshotHash !== advisorInput.policySnapshotHash ||
    recommendation.taskRequirementSnapshotHash !== advisorInput.taskRequirementSnapshotHash ||
    approval.eligibilityResultHash !== advisorInput.eligibilityResultHash ||
    approval.advisorInputHash !== advisorInput.advisorInputHash ||
    approval.catalogSnapshotHash !== advisorInput.catalogSnapshotHash ||
    approval.evalSnapshotHash !== advisorInput.evalSnapshotHash ||
    approval.policySnapshotHash !== advisorInput.policySnapshotHash ||
    approval.taskRequirementSnapshotHash !== advisorInput.taskRequirementSnapshotHash ||
    approval.recommendationHash !== recommendation.recommendationHash ||
    approval.profileId !== recommendation.profileId ||
    !advisorInput.candidates.some((candidate) => candidate.profileId === approval.profileId)
  ) {
    throw new ModelCertificationError(
      'APPROVAL_MISMATCH',
      'approval, recommendation, eligible candidate, and immutable snapshots must match exactly',
    );
  }
  const body = {
    ...approval,
  };
  return deepFreeze({
    ...body,
    approvalHash: versionedHash('beaver.approved-model-route/v1', body),
  });
}

function providerStage(
  profile: ModelCatalogProfile,
  provider: z.output<typeof ProviderCatalogEntryInputSchema>,
  task: TaskModelRequirementSnapshot,
): readonly ModelExclusionReason[] {
  const reasons: ModelExclusionReason[] = [];
  if (!profile.enabled)
    reasons.push(reason('provider-availability', 'PROFILE_DISABLED', 'enabled', true, false));
  if (provider.availability !== 'available') {
    reasons.push(
      reason(
        'provider-availability',
        'PROVIDER_UNAVAILABLE',
        profile.providerId,
        'available',
        provider.availability,
      ),
    );
  }
  if (provider.credential !== 'available') {
    reasons.push(
      reason(
        'provider-availability',
        'CREDENTIAL_UNAVAILABLE',
        profile.providerId,
        'available',
        provider.credential,
      ),
    );
  }
  if (!profile.allowedRoles.includes(task.role)) {
    reasons.push(reason('provider-availability', 'ROLE_NOT_ALLOWED', task.role, true, false));
  }
  if (task.routeKind === 'orchestrator' && !profile.orchestratorEligible) {
    reasons.push(
      reason('provider-availability', 'ORCHESTRATOR_NOT_ELIGIBLE', profile.profileId, true, false),
    );
  }
  return reasons;
}

function capabilityStage(
  profile: ModelCatalogProfile,
  task: TaskModelRequirementSnapshot,
): readonly ModelExclusionReason[] {
  const required = new Set(task.requiredCapabilities);
  if (task.requiredToolIds.length > 0) required.add('tool-guard');
  if (task.requiredMcpServerIds.length > 0) required.add('mcp');
  if (task.sandboxRequired) required.add('sandbox');
  const available = new Set(profile.capabilities);
  return [...required]
    .sort()
    .filter((capability) => !available.has(capability))
    .map((capability) => reason('capability', 'CAPABILITY_MISSING', capability, true, false));
}

function policyStage(
  profile: ModelCatalogProfile,
  policy: ModelPolicySnapshot,
  task: TaskModelRequirementSnapshot,
): readonly ModelExclusionReason[] {
  const reasons: ModelExclusionReason[] = [];
  if (!policy.allowedProviderIds.includes(profile.providerId)) {
    reasons.push(
      reason('data-context-tool-policy', 'PROVIDER_NOT_ALLOWED', profile.providerId, true, false),
    );
  }
  if (!policy.allowedDataClasses.includes(task.dataClass)) {
    reasons.push(
      reason('data-context-tool-policy', 'DATA_CLASS_FORBIDDEN', task.dataClass, true, false),
    );
  }
  if (!profile.supportedDataClasses.includes(task.dataClass)) {
    reasons.push(
      reason('data-context-tool-policy', 'DATA_CLASS_UNSUPPORTED', task.dataClass, true, false),
    );
  }
  const permittedByPolicy = intersection(
    task.permittedDataResidencies,
    policy.allowedDataResidencies,
  );
  if (permittedByPolicy.length === 0) {
    reasons.push(
      reason(
        'data-context-tool-policy',
        'DATA_RESIDENCY_FORBIDDEN',
        task.permittedDataResidencies.join(','),
        'policy intersection',
        null,
      ),
    );
  } else if (intersection(permittedByPolicy, profile.dataResidencies).length === 0) {
    reasons.push(
      reason(
        'data-context-tool-policy',
        'DATA_RESIDENCY_UNSUPPORTED',
        permittedByPolicy.join(','),
        'profile intersection',
        null,
      ),
    );
  }
  if (profile.contextWindowTokens < task.requiredContextTokens) {
    reasons.push(
      reason(
        'data-context-tool-policy',
        'CONTEXT_WINDOW_TOO_SMALL',
        'contextWindowTokens',
        task.requiredContextTokens,
        profile.contextWindowTokens,
      ),
    );
  }
  for (const toolId of task.requiredToolIds) {
    if (!policy.allowedToolIds.includes(toolId)) {
      reasons.push(reason('data-context-tool-policy', 'TOOL_NOT_ALLOWED', toolId, true, false));
    } else if (!profile.toolSupport.toolIds.includes(toolId)) {
      reasons.push(reason('data-context-tool-policy', 'TOOL_NOT_SUPPORTED', toolId, true, false));
    }
  }
  for (const serverId of task.requiredMcpServerIds) {
    if (!policy.allowedMcpServerIds.includes(serverId)) {
      reasons.push(
        reason('data-context-tool-policy', 'MCP_SERVER_NOT_ALLOWED', serverId, true, false),
      );
    } else if (!profile.toolSupport.mcpServerIds.includes(serverId)) {
      reasons.push(
        reason('data-context-tool-policy', 'MCP_SERVER_NOT_SUPPORTED', serverId, true, false),
      );
    }
  }
  const mustSandbox =
    task.sandboxRequired ||
    (policy.requireSandboxForTools &&
      (task.requiredToolIds.length > 0 || task.requiredMcpServerIds.length > 0));
  if (mustSandbox && !profile.toolSupport.sandboxed) {
    reasons.push(reason('data-context-tool-policy', 'SANDBOX_REQUIRED', 'sandboxed', true, false));
  }
  if (profile.movingAlias && !policy.allowMovingAliases) {
    reasons.push(
      reason(
        'data-context-tool-policy',
        'MOVING_ALIAS_FORBIDDEN',
        profile.requestedModel,
        false,
        true,
      ),
    );
  }
  if (profile.movingAlias && profile.observedModel === null) {
    reasons.push(
      reason(
        'data-context-tool-policy',
        'MOVING_ALIAS_UNRESOLVED',
        profile.requestedModel,
        'exact observed model',
        null,
      ),
    );
  }
  return reasons;
}

function certificationStage(
  profile: ModelCatalogProfile,
  cell: ModelCertificationCell | undefined,
  policy: ModelPolicySnapshot,
  evaluatedAt: string,
): readonly ModelExclusionReason[] {
  if (!cell) {
    return [reason('certification', 'CERTIFICATION_MISSING', profile.profileId, true, false)];
  }
  const reasons: ModelExclusionReason[] = [];
  if (cell.outcome !== 'passed') {
    reasons.push(
      reason('certification', 'CERTIFICATION_FAILED', cell.certificationId, 'passed', cell.outcome),
    );
  }
  const requiredValidUntil = Date.parse(evaluatedAt) + policy.minimumCertificationRemainingMs;
  if (Date.parse(cell.validUntil) < requiredValidUntil) {
    reasons.push(
      reason(
        'certification',
        'CERTIFICATION_STALE',
        cell.certificationId,
        new Date(requiredValidUntil).toISOString(),
        cell.validUntil,
      ),
    );
  }
  reasons.push(...bindingDriftReasons(cell.binding, certificationBindingForProfile(profile)));
  if (!cell.quality.gatePassed || cell.quality.score < policy.minimumQualityScore) {
    reasons.push(
      reason(
        'certification',
        'QUALITY_GATE_FAILED',
        cell.certificationId,
        policy.minimumQualityScore,
        cell.quality.score,
      ),
    );
  }
  if (!cell.security.gatePassed || cell.security.score < policy.minimumSecurityScore) {
    reasons.push(
      reason(
        'certification',
        'SECURITY_GATE_FAILED',
        cell.certificationId,
        policy.minimumSecurityScore,
        cell.security.score,
      ),
    );
  }
  return reasons;
}

function validateFrontierRecommendation(
  input: ModelAdvisorInput,
  selected: EligibleModelCandidate,
  fallback: z.output<typeof NonFrontierFallbackSchema> | null,
): void {
  if (input.routeKind !== 'orchestrator') {
    if (fallback !== null) {
      throw new ModelCertificationError(
        'NON_FRONTIER_RATIONALE_REQUIRED',
        'non-frontier fallback evidence is valid only for the orchestrator route',
      );
    }
    return;
  }
  const eligibleFrontier = input.candidates.filter(
    (candidate) => candidate.qualityTier === 'frontier',
  );
  if (selected.qualityTier === 'frontier') {
    if (fallback !== null) {
      throw new ModelCertificationError(
        'NON_FRONTIER_RATIONALE_REQUIRED',
        'a frontier recommendation must not claim non-frontier fallback evidence',
      );
    }
    return;
  }
  if (eligibleFrontier.length > 0) {
    throw new ModelCertificationError(
      'FRONTIER_REQUIRED',
      'an eligible frontier model must be recommended for the orchestrator',
    );
  }
  const excludedFrontier = input.exclusions.filter(
    (candidate) => candidate.qualityTier === 'frontier',
  );
  if (excludedFrontier.length === 0) {
    if (fallback?.kind !== 'no-frontier-in-catalog') {
      throw new ModelCertificationError(
        'NON_FRONTIER_RATIONALE_REQUIRED',
        'non-frontier orchestrator requires an explicit no-frontier catalog rationale',
      );
    }
    return;
  }
  if (fallback?.kind !== 'frontier-excluded') {
    throw new ModelCertificationError(
      'NON_FRONTIER_RATIONALE_REQUIRED',
      'non-frontier orchestrator requires capability, availability, or policy exclusion evidence',
    );
  }
  assertUnique(fallback.evidence, (entry) => entry.profileId, 'frontier fallback profile');
  const supplied = new Map(fallback.evidence.map((entry) => [entry.profileId, entry]));
  for (const candidate of excludedFrontier) {
    const evidence = supplied.get(candidate.profileId);
    if (!evidence) {
      throw new ModelCertificationError(
        'NON_FRONTIER_RATIONALE_REQUIRED',
        `frontier exclusion evidence is missing for '${candidate.profileId}'`,
      );
    }
    assertUnique(evidence.exclusionCodes, (code) => code, 'frontier fallback exclusion code');
    const actualCodes = new Set(candidate.reasons.map((entry) => entry.code));
    if (
      evidence.exclusionCodes.length === 0 ||
      evidence.exclusionCodes.some((code) => !actualCodes.has(code as ModelExclusionCode))
    ) {
      throw new ModelCertificationError(
        'NON_FRONTIER_RATIONALE_REQUIRED',
        `frontier exclusion evidence for '${candidate.profileId}' is not backed by eligibility`,
      );
    }
  }
  if (supplied.size !== excludedFrontier.length) {
    throw new ModelCertificationError(
      'NON_FRONTIER_RATIONALE_REQUIRED',
      'frontier fallback evidence includes a profile outside the excluded frontier set',
    );
  }
}

function verifyModelCatalogSnapshot(input: unknown): ModelCatalogSnapshot {
  const parsed = verifySnapshot(
    ModelCatalogSnapshotSchema,
    input,
    'beaver.model-catalog/v1',
    'model catalog',
  );
  const { snapshotHash: _snapshotHash, ...body } = parsed;
  const normalized = createModelCatalogSnapshot(body);
  if (canonicalJson(normalized) !== canonicalJson(parsed)) {
    throw new ModelCertificationError(
      'INVALID_SNAPSHOT',
      'model catalog snapshot is not in canonical normalized form',
    );
  }
  return normalized;
}

function verifyModelEvalSnapshot(input: unknown): ModelEvalSnapshot {
  const parsed = verifySnapshot(
    ModelEvalSnapshotSchema,
    input,
    'beaver.model-eval/v1',
    'model eval',
  );
  assertUnique(parsed.certifications, (cell) => cell.certificationId, 'certification id');
  assertUnique(
    parsed.certifications,
    (cell) => `${cell.profileId}\0${cell.role}\0${cell.taskClass}`,
    'profile/role/task-class certification',
  );
  for (const cell of parsed.certifications) {
    const normalized = normalizeBinding(cell.binding, `certification '${cell.certificationId}'`);
    if (canonicalJson(normalized) !== canonicalJson(cell.binding)) {
      throw new ModelCertificationError(
        'INVALID_SNAPSHOT',
        `certification '${cell.certificationId}' binding is not canonical`,
      );
    }
    if (
      Date.parse(cell.validUntil) <= Date.parse(cell.certifiedAt) ||
      Date.parse(cell.certifiedAt) > Date.parse(parsed.capturedAt)
    ) {
      throw new ModelCertificationError(
        'INVALID_SNAPSHOT',
        `certification '${cell.certificationId}' has an invalid evaluation interval`,
      );
    }
  }
  const sorted = [...parsed.certifications].sort(
    compareBy(
      (cell) => `${cell.profileId}\0${cell.role}\0${cell.taskClass}\0${cell.certificationId}`,
    ),
  );
  if (canonicalJson(sorted) !== canonicalJson(parsed.certifications)) {
    throw new ModelCertificationError(
      'INVALID_SNAPSHOT',
      'model eval certifications are not in canonical order',
    );
  }
  return parsed;
}

function verifyModelPolicySnapshot(input: unknown): ModelPolicySnapshot {
  const parsed = verifySnapshot(
    ModelPolicySnapshotSchema,
    input,
    'beaver.model-policy/v1',
    'model policy',
  );
  const { snapshotHash: _snapshotHash, ...body } = parsed;
  const normalized = createModelPolicySnapshot(body);
  if (canonicalJson(normalized) !== canonicalJson(parsed)) {
    throw new ModelCertificationError(
      'INVALID_SNAPSHOT',
      'model policy snapshot is not in canonical normalized form',
    );
  }
  return normalized;
}

function verifyTaskRequirementSnapshot(input: unknown): TaskModelRequirementSnapshot {
  const parsed = verifySnapshot(
    TaskRequirementSnapshotSchema,
    input,
    'beaver.task-model-requirement/v1',
    'task model requirement',
  );
  const { snapshotHash: _snapshotHash, ...body } = parsed;
  const normalized = createTaskModelRequirementSnapshot(body);
  if (canonicalJson(normalized) !== canonicalJson(parsed)) {
    throw new ModelCertificationError(
      'INVALID_SNAPSHOT',
      'task model requirement snapshot is not in canonical normalized form',
    );
  }
  return normalized;
}

function verifyEligibilityResult(input: ModelEligibilityResult): ModelEligibilityResult {
  const { resultHash, ...body } = input;
  if (versionedHash('beaver.model-eligibility-result/v1', body) !== resultHash) {
    throw new ModelCertificationError(
      'SNAPSHOT_HASH_MISMATCH',
      'model eligibility result hash does not match canonical content',
    );
  }
  if (input.feasible !== input.eligibleCandidates.length > 0) {
    throw new ModelCertificationError(
      'INVALID_SNAPSHOT',
      'model eligibility feasibility does not match the candidate set',
    );
  }
  assertUnique(input.eligibleCandidates, (candidate) => candidate.profileId, 'eligible profile');
  assertUnique(input.excludedCandidates, (candidate) => candidate.profileId, 'excluded profile');
  const eligibleIds = new Set(input.eligibleCandidates.map((candidate) => candidate.profileId));
  if (input.excludedCandidates.some((candidate) => eligibleIds.has(candidate.profileId))) {
    throw new ModelCertificationError(
      'INVALID_SNAPSHOT',
      'a model profile cannot be both eligible and excluded',
    );
  }
  if (input.eligibleCandidates.some((candidate, index) => candidate.rank !== index + 1)) {
    throw new ModelCertificationError(
      'INVALID_SNAPSHOT',
      'eligible candidate ranks must be contiguous and ordered',
    );
  }
  return input;
}

function verifyAdvisorInput(input: ModelAdvisorInput): ModelAdvisorInput {
  const { advisorInputHash, ...body } = input;
  if (versionedHash('beaver.model-advisor-input/v1', body) !== advisorInputHash) {
    throw new ModelCertificationError(
      'SNAPSHOT_HASH_MISMATCH',
      'model advisor input hash does not match canonical content',
    );
  }
  if (
    input.candidates.length === 0 ||
    input.deterministicRoleBestProfileId !== input.candidates[0]?.profileId
  ) {
    throw new ModelCertificationError(
      'INVALID_SNAPSHOT',
      'model advisor input must preserve the non-empty deterministic candidate order',
    );
  }
  assertUnique(input.candidates, (candidate) => candidate.profileId, 'advisor candidate');
  assertUnique(input.exclusions, (candidate) => candidate.profileId, 'advisor exclusion');
  return input;
}

function verifyRecommendation(
  input: ValidatedModelAdvisorRecommendation,
): ValidatedModelAdvisorRecommendation {
  const { recommendationHash, ...body } = input;
  if (versionedHash('beaver.model-advisor-recommendation/v1', body) !== recommendationHash) {
    throw new ModelCertificationError(
      'SNAPSHOT_HASH_MISMATCH',
      'model advisor recommendation hash does not match canonical content',
    );
  }
  return input;
}

function verifySnapshot<T extends { snapshotHash: string }>(
  schema: z.ZodType<T>,
  input: unknown,
  version: string,
  label: string,
): T {
  const parsed = parseOrThrow(schema, input, label);
  const { snapshotHash, ...body } = parsed;
  if (versionedHash(version, body) !== snapshotHash) {
    throw new ModelCertificationError(
      'SNAPSHOT_HASH_MISMATCH',
      `${label} snapshot hash does not match canonical content`,
    );
  }
  return deepFreeze(parsed);
}

function snapshot<T extends Record<string, unknown>, V extends string>(
  version: V,
  body: T,
): T & { readonly snapshotHash: `sha256:${string}` } {
  return deepFreeze({ ...body, snapshotHash: versionedHash(version, body) });
}

function normalizeBinding(
  binding: ModelCertificationBinding,
  label: string,
): ModelCertificationBinding {
  return {
    ...binding,
    capabilities: uniqueSorted(binding.capabilities, `${label} binding capabilities`),
    supportedDataClasses: uniqueSorted(
      binding.supportedDataClasses,
      `${label} binding data classes`,
    ),
    dataResidencies: uniqueSorted(binding.dataResidencies, `${label} binding data residencies`),
    toolSupport: normalizeToolSupport(binding.toolSupport, `${label} binding tool support`),
  };
}

function normalizeToolSupport(
  support: z.output<typeof ToolSupportSchema>,
  label: string,
): z.output<typeof ToolSupportSchema> {
  return {
    toolIds: uniqueSorted(support.toolIds, `${label} tool ids`),
    mcpServerIds: uniqueSorted(support.mcpServerIds, `${label} MCP server ids`),
    sandboxed: support.sandboxed,
  };
}

function assertCapabilityManifestConsistency(
  profile: Pick<ModelCatalogProfile, 'profileId' | 'capabilities' | 'toolSupport'>,
): void {
  const capabilities = new Set(profile.capabilities);
  const mismatches: string[] = [];
  if (profile.toolSupport.toolIds.length > 0 && !capabilities.has('tool-guard')) {
    mismatches.push("tool ids require the 'tool-guard' capability");
  }
  if (profile.toolSupport.mcpServerIds.length > 0 && !capabilities.has('mcp')) {
    mismatches.push("MCP server ids require the 'mcp' capability");
  }
  if (profile.toolSupport.sandboxed && !capabilities.has('sandbox')) {
    mismatches.push("sandboxed tool support requires the 'sandbox' capability");
  }
  if (mismatches.length > 0) {
    throw new ModelCertificationError(
      'INVALID_SNAPSHOT',
      `profile '${profile.profileId}' capability manifest mismatch: ${mismatches.join('; ')}`,
    );
  }
}

function bindingDriftReasons(
  certified: ModelCertificationBinding,
  current: ModelCertificationBinding,
): readonly ModelExclusionReason[] {
  const comparisons: ReadonlyArray<{
    subject: string;
    expected: string | number | boolean | null;
    actual: string | number | boolean | null;
  }> = [
    { subject: 'providerId', expected: current.providerId, actual: certified.providerId },
    {
      subject: 'requestedModel',
      expected: current.requestedModel,
      actual: certified.requestedModel,
    },
    {
      subject: 'observedModel',
      expected: current.observedModel,
      actual: certified.observedModel,
    },
    { subject: 'movingAlias', expected: current.movingAlias, actual: certified.movingAlias },
    { subject: 'qualityTier', expected: current.qualityTier, actual: certified.qualityTier },
    {
      subject: 'capabilities',
      expected: canonicalJson(current.capabilities),
      actual: canonicalJson(certified.capabilities),
    },
    {
      subject: 'contextWindowTokens',
      expected: current.contextWindowTokens,
      actual: certified.contextWindowTokens,
    },
    {
      subject: 'supportedDataClasses',
      expected: canonicalJson(current.supportedDataClasses),
      actual: canonicalJson(certified.supportedDataClasses),
    },
    {
      subject: 'dataResidencies',
      expected: canonicalJson(current.dataResidencies),
      actual: canonicalJson(certified.dataResidencies),
    },
    {
      subject: 'toolSupport',
      expected: canonicalJson(current.toolSupport),
      actual: canonicalJson(certified.toolSupport),
    },
    {
      subject: 'promptManifestHash',
      expected: current.promptManifestHash,
      actual: certified.promptManifestHash,
    },
    {
      subject: 'harnessManifestHash',
      expected: current.harnessManifestHash,
      actual: certified.harnessManifestHash,
    },
    {
      subject: 'toolManifestHash',
      expected: current.toolManifestHash,
      actual: certified.toolManifestHash,
    },
  ];
  return comparisons
    .filter((entry) => entry.expected !== entry.actual)
    .map((entry) =>
      reason(
        'certification',
        'CERTIFICATION_BINDING_STALE',
        entry.subject,
        entry.expected,
        entry.actual,
      ),
    );
}

function firstFailedStage(
  ...stages: readonly (readonly ModelExclusionReason[])[]
): readonly ModelExclusionReason[] | undefined {
  return stages.find((reasons) => reasons.length > 0);
}

function reason(
  stage: ModelEligibilityStage,
  code: ModelExclusionCode,
  subject: string,
  expected: string | number | boolean | null,
  actual: string | number | boolean | null,
): ModelExclusionReason {
  return { stage, code, subject, expected, actual };
}

function rankCandidates(
  left: Omit<EligibleModelCandidate, 'rank'>,
  right: Omit<EligibleModelCandidate, 'rank'>,
  routeKind: 'role' | 'orchestrator',
): number {
  if (routeKind === 'orchestrator') {
    const tier = tierRank(right.qualityTier) - tierRank(left.qualityTier);
    if (tier !== 0) return tier;
  }
  return (
    right.qualityScore - left.qualityScore ||
    right.securityScore - left.securityScore ||
    right.reliabilityScore - left.reliabilityScore ||
    (routeKind === 'orchestrator' ? right.orchestratorPriority - left.orchestratorPriority : 0) ||
    lexical(left.profileId, right.profileId)
  );
}

function tierRank(tier: CertificationQualityTier): number {
  if (tier === 'frontier') return 2;
  if (tier === 'balanced') return 1;
  return 0;
}

function intersection(left: readonly string[], right: readonly string[]): readonly string[] {
  const allowed = new Set(right);
  return left.filter((value) => allowed.has(value));
}

function uniqueSorted<T extends string>(values: readonly T[], label: string): T[] {
  assertUnique(values, (value) => value, label);
  return [...values].sort(lexical);
}

function assertUnique<T>(values: readonly T[], keyFor: (value: T) => string, label: string): void {
  const seen = new Set<string>();
  for (const value of values) {
    const key = keyFor(value);
    if (seen.has(key)) {
      throw new ModelCertificationError(
        'DUPLICATE_IDENTITY',
        `${label} contains duplicate '${key.replaceAll('\0', '/')}'`,
      );
    }
    seen.add(key);
  }
}

function compareBy<T>(keyFor: (value: T) => string): (left: T, right: T) => number {
  return (left, right) => lexical(keyFor(left), keyFor(right));
}

function lexical(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function parseOrThrow<T>(schema: z.ZodType<T>, input: unknown, label: string): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new ModelCertificationError(
      'INVALID_SNAPSHOT',
      `${label} is invalid: ${z.prettifyError(parsed.error)}`,
      { cause: parsed.error },
    );
  }
  return parsed.data;
}

function versionedHash(version: string, value: unknown): `sha256:${string}` {
  return sha256Id(`${version}\0${canonicalJson(value)}`);
}
