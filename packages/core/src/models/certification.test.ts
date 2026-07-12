import { describe, expect, it, vi } from 'vitest';

import { canonicalJson, sha256Id } from '../workflow/canonical-json.js';
import {
  approveModelRoute,
  certificationBindingForProfile,
  createModelAdvisorInput,
  createModelCatalogSnapshot,
  createModelEvalSnapshot,
  createModelPolicySnapshot,
  createTaskModelRequirementSnapshot,
  evaluateModelEligibility,
  validateModelAdvisorRecommendation,
  type ModelAdvisorInput,
  type ModelAdvisorRecommendationInput,
  type ModelCatalogSnapshot,
  type ModelCatalogSnapshotInput,
  type ModelEvalSnapshot,
  type ModelEvalSnapshotInput,
  type ModelPolicySnapshot,
  type ModelPolicySnapshotInput,
  type ModelRouteApprovalInput,
  type TaskModelRequirementSnapshot,
  type TaskModelRequirementSnapshotInput,
} from './certification.js';

const T0 = '2026-07-13T00:00:00.000Z';
const T1 = '2026-07-13T01:00:00.000Z';
const VALID_UNTIL = '2026-08-13T00:00:00.000Z';
const ROLES = ['planner', 'coder', 'reviewer', 'tester', 'integrator', 'summarizer'] as const;

function digest(value: string): `sha256:${string}` {
  return sha256Id(value);
}

function catalogInput(): ModelCatalogSnapshotInput {
  return {
    version: 'beaver.model-catalog/v1',
    catalogId: 'production',
    revision: 7,
    capturedAt: T0,
    providers: [
      { providerId: 'claude-code', availability: 'available', credential: 'available' },
      { providerId: 'codex', availability: 'available', credential: 'available' },
    ],
    profiles: [
      {
        profileId: 'frontier/alpha',
        providerId: 'claude-code',
        requestedModel: 'claude-best',
        observedModel: 'claude-alpha-20260701',
        movingAlias: true,
        enabled: true,
        qualityTier: 'frontier',
        orchestratorEligible: true,
        orchestratorPriority: 90,
        allowedRoles: [...ROLES],
        capabilities: [
          'structured-output',
          'cancellation',
          'usage-authority',
          'tool-guard',
          'mcp',
          'sandbox',
          'file-edit',
          'web',
          'streaming',
        ],
        contextWindowTokens: 200_000,
        supportedDataClasses: ['public', 'internal', 'confidential'],
        dataResidencies: ['kr', 'us'],
        toolSupport: {
          toolIds: ['filesystem', 'git'],
          mcpServerIds: ['github'],
          sandboxed: true,
        },
        promptManifestHash: digest('alpha-prompt'),
        harnessManifestHash: digest('alpha-harness'),
        toolManifestHash: digest('alpha-tools'),
        observations: {
          inputUsdPerMillion: 30,
          outputUsdPerMillion: 150,
          typicalInputTokens: 90_000,
          typicalOutputTokens: 20_000,
        },
      },
      {
        profileId: 'balanced/beta',
        providerId: 'codex',
        requestedModel: 'gpt-beta-20260701',
        observedModel: 'gpt-beta-20260701',
        movingAlias: false,
        enabled: true,
        qualityTier: 'balanced',
        orchestratorEligible: true,
        orchestratorPriority: 20,
        allowedRoles: [...ROLES],
        capabilities: [
          'structured-output',
          'cancellation',
          'usage-authority',
          'tool-guard',
          'mcp',
          'sandbox',
          'file-edit',
          'web',
          'streaming',
        ],
        contextWindowTokens: 250_000,
        supportedDataClasses: ['public', 'internal', 'confidential'],
        dataResidencies: ['kr', 'us'],
        toolSupport: {
          toolIds: ['filesystem', 'git'],
          mcpServerIds: ['github'],
          sandboxed: true,
        },
        promptManifestHash: digest('beta-prompt'),
        harnessManifestHash: digest('beta-harness'),
        toolManifestHash: digest('beta-tools'),
        observations: {
          inputUsdPerMillion: 1,
          outputUsdPerMillion: 2,
          typicalInputTokens: 10_000,
          typicalOutputTokens: 2_000,
        },
      },
    ],
  };
}

function evalInput(catalog: ModelCatalogSnapshot): ModelEvalSnapshotInput {
  return {
    version: 'beaver.model-eval/v1',
    evalId: 'production-evals',
    revision: 3,
    capturedAt: T0,
    catalogSnapshotHash: catalog.snapshotHash,
    evaluatorSnapshotHash: digest('evaluator-v3'),
    certifications: catalog.profiles.flatMap((profile) =>
      (['coder', 'planner'] as const).map((role) => ({
        certificationId: `${profile.profileId.replace('/', '-')}-${role}`,
        profileId: profile.profileId,
        role,
        taskClass: 'repo-change',
        outcome: 'passed' as const,
        certifiedAt: T0,
        validUntil: VALID_UNTIL,
        binding: certificationBindingForProfile(profile),
        quality: {
          score: profile.profileId === 'balanced/beta' ? 0.98 : 0.94,
          gatePassed: true,
          sampleSize: 500,
        },
        security: { score: 0.97, gatePassed: true, sampleSize: 300 },
        reliabilityScore: profile.profileId === 'balanced/beta' ? 0.99 : 0.95,
        latencyMsP50: profile.profileId === 'balanced/beta' ? 2_000 : 4_000,
      })),
    ),
  };
}

function policyInput(): ModelPolicySnapshotInput {
  return {
    version: 'beaver.model-policy/v1',
    policyId: 'default-routing',
    revision: 5,
    effectiveAt: T0,
    allowedProviderIds: ['claude-code', 'codex'],
    allowedDataClasses: ['public', 'internal', 'confidential'],
    allowedDataResidencies: ['kr', 'us'],
    allowedToolIds: ['filesystem', 'git'],
    allowedMcpServerIds: ['github'],
    requireSandboxForTools: true,
    allowMovingAliases: true,
    minimumQualityScore: 0.8,
    minimumSecurityScore: 0.9,
    minimumCertificationRemainingMs: 86_400_000,
  };
}

function taskInput(routeKind: 'role' | 'orchestrator' = 'role'): TaskModelRequirementSnapshotInput {
  return {
    version: 'beaver.task-model-requirement/v1',
    taskId: routeKind === 'orchestrator' ? 'bootstrap' : 'implement',
    taskClass: 'repo-change',
    role: routeKind === 'orchestrator' ? 'planner' : 'coder',
    routeKind,
    requiredCapabilities: ['structured-output', 'file-edit', 'streaming'],
    requiredContextTokens: 120_000,
    dataClass: 'confidential',
    permittedDataResidencies: ['kr'],
    requiredToolIds: ['filesystem', 'git'],
    requiredMcpServerIds: ['github'],
    sandboxRequired: true,
  };
}

function fixture(routeKind: 'role' | 'orchestrator' = 'role'): {
  catalog: ModelCatalogSnapshot;
  evalSnapshot: ModelEvalSnapshot;
  policy: ModelPolicySnapshot;
  task: TaskModelRequirementSnapshot;
} {
  const catalog = createModelCatalogSnapshot(catalogInput());
  return {
    catalog,
    evalSnapshot: createModelEvalSnapshot(evalInput(catalog), catalog),
    policy: createModelPolicySnapshot(policyInput()),
    task: createTaskModelRequirementSnapshot(taskInput(routeKind)),
  };
}

function eligibility(
  input: ReturnType<typeof fixture>,
): ReturnType<typeof evaluateModelEligibility> {
  return evaluateModelEligibility({ ...input, evaluatedAt: T1 });
}

function recommendationInput(
  advisor: ModelAdvisorInput,
  profileId: string,
  nonFrontierFallback: ModelAdvisorRecommendationInput['nonFrontierFallback'] = null,
): ModelAdvisorRecommendationInput {
  return {
    version: 'beaver.model-advisor-recommendation/v1',
    eligibilityResultHash: advisor.eligibilityResultHash,
    advisorInputHash: advisor.advisorInputHash,
    catalogSnapshotHash: advisor.catalogSnapshotHash,
    evalSnapshotHash: advisor.evalSnapshotHash,
    policySnapshotHash: advisor.policySnapshotHash,
    taskRequirementSnapshotHash: advisor.taskRequirementSnapshotHash,
    profileId,
    reason: 'Best observed fit for this role and task class.',
    alternativeProfileIds: advisor.candidates
      .map((candidate) => candidate.profileId)
      .filter((candidate) => candidate !== profileId),
    knownGaps: ['Certification is scoped to the pinned harness and manifests.'],
    nonFrontierFallback,
  };
}

describe('model certification snapshots', () => {
  it('normalizes strict versioned snapshots into immutable canonical hashes', () => {
    const raw = catalogInput();
    const reordered = structuredClone(raw);
    reordered.providers.reverse();
    reordered.profiles.reverse();
    for (const profile of reordered.profiles) {
      profile.allowedRoles.reverse();
      profile.capabilities.reverse();
      profile.supportedDataClasses.reverse();
      profile.dataResidencies.reverse();
      profile.toolSupport.toolIds.reverse();
      profile.toolSupport.mcpServerIds.reverse();
    }

    const first = createModelCatalogSnapshot(raw);
    const second = createModelCatalogSnapshot(reordered);

    expect(first.snapshotHash).toBe(second.snapshotHash);
    expect(canonicalJson(first)).toBe(canonicalJson(second));
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.profiles[0]?.capabilities)).toBe(true);
    expect(() => {
      (first.profiles as unknown as Array<unknown>).push({});
    }).toThrow();

    const evalSnapshot = createModelEvalSnapshot(evalInput(first), first);
    const policy = createModelPolicySnapshot(policyInput());
    const task = createTaskModelRequirementSnapshot(taskInput());
    for (const value of [first, evalSnapshot, policy, task]) {
      expect(value.snapshotHash).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(Object.isFrozen(value)).toBe(true);
    }
  });

  it('fails closed on unknown fields, unknown references, duplicate identities, and free-form capabilities', () => {
    const policyWithBudget = { ...policyInput(), maxCostUsd: 1 };
    expect(() => createModelPolicySnapshot(policyWithBudget)).toThrow(/unrecognized key/i);

    const duplicate = catalogInput();
    duplicate.profiles[0]!.capabilities.push('web');
    expect(() => createModelCatalogSnapshot(duplicate)).toThrowError(
      expect.objectContaining({ code: 'DUPLICATE_IDENTITY' }),
    );

    const freeForm = catalogInput() as unknown as {
      profiles: Array<{ capabilities: string[] }>;
    };
    freeForm.profiles[0]!.capabilities = ['magic-root-access'];
    expect(() => createModelCatalogSnapshot(freeForm)).toThrow(/invalid option/i);

    const catalog = createModelCatalogSnapshot(catalogInput());
    const unknownCell = evalInput(catalog);
    unknownCell.certifications[0] = {
      ...unknownCell.certifications[0]!,
      certificationId: 'unknown-profile-cert',
      profileId: 'unknown/profile',
    };
    expect(() => createModelEvalSnapshot(unknownCell, catalog)).toThrowError(
      expect.objectContaining({ code: 'UNKNOWN_REFERENCE' }),
    );
  });
});

describe('deterministic eligibility preflight', () => {
  it('returns byte-stable ranked candidates and typed exclusions for the same snapshots', () => {
    const input = fixture();
    const first = eligibility(input);
    const second = eligibility(input);

    expect(first.resultHash).toBe(second.resultHash);
    expect(canonicalJson(first)).toBe(canonicalJson(second));
    expect(first.eligibleCandidates.map((candidate) => candidate.profileId)).toEqual([
      'balanced/beta',
      'frontier/alpha',
    ]);
    expect(first.feasible).toBe(true);
    expect(Object.isFrozen(first.eligibleCandidates)).toBe(true);
  });

  it('fails an impossible policy before advisor or provider execution', () => {
    const input = fixture();
    const impossiblePolicy = createModelPolicySnapshot({
      ...policyInput(),
      revision: 6,
      allowedDataClasses: ['public'],
    });
    const result = eligibility({ ...input, policy: impossiblePolicy });
    const advisor = vi.fn();
    const provider = vi.fn();

    expect(result.feasible).toBe(false);
    expect(result.excludedCandidates).toHaveLength(2);
    expect(
      result.excludedCandidates.every((candidate) =>
        candidate.reasons.some((entry) => entry.code === 'DATA_CLASS_FORBIDDEN'),
      ),
    ).toBe(true);
    expect(() => createModelAdvisorInput(result, input.task)).toThrowError(
      expect.objectContaining({ code: 'NO_ELIGIBLE_CANDIDATE' }),
    );
    expect(advisor).not.toHaveBeenCalled();
    expect(provider).not.toHaveBeenCalled();
  });

  it('observes price and token estimates without using them to exclude or rank', () => {
    const input = fixture();
    const baseline = eligibility(input);
    const changedRaw = catalogInput();
    changedRaw.profiles[0]!.observations = {
      inputUsdPerMillion: 0,
      outputUsdPerMillion: 0,
      typicalInputTokens: 1,
      typicalOutputTokens: 1,
    };
    changedRaw.profiles[1]!.observations = {
      inputUsdPerMillion: 999_999,
      outputUsdPerMillion: 999_999,
      typicalInputTokens: 9_999_999,
      typicalOutputTokens: 9_999_999,
    };
    const changedCatalog = createModelCatalogSnapshot(changedRaw);
    const changed = eligibility({ ...input, catalog: changedCatalog });

    expect(changed.catalogSnapshotHash).not.toBe(baseline.catalogSnapshotHash);
    expect(changed.eligibleCandidates.map((candidate) => candidate.profileId)).toEqual(
      baseline.eligibleCandidates.map((candidate) => candidate.profileId),
    );
    expect(changed.excludedCandidates).toEqual(baseline.excludedCandidates);
    expect(changed.eligibleCandidates[0]?.observations.inputUsdPerMillion).toBe(999_999);
  });

  it.each([
    ['moving alias target', 'observedModel', 'claude-alpha-20260712'],
    ['prompt manifest', 'promptManifestHash', digest('changed-prompt')],
    ['harness manifest', 'harnessManifestHash', digest('changed-harness')],
    ['tool manifest', 'toolManifestHash', digest('changed-tools')],
  ] as const)('marks certification stale after %s drift', (_label, field, value) => {
    const input = fixture();
    const driftedRaw = catalogInput();
    const frontier = driftedRaw.profiles.find((profile) => profile.profileId === 'frontier/alpha')!;
    Object.assign(frontier, { [field]: value });
    const drifted = eligibility({
      ...input,
      catalog: createModelCatalogSnapshot(driftedRaw),
    });

    expect(
      drifted.excludedCandidates
        .find((candidate) => candidate.profileId === 'frontier/alpha')
        ?.reasons.map((reason) => reason.code),
    ).toContain('CERTIFICATION_BINDING_STALE');
  });

  it('uses ordered stages and reports availability, capability, and policy reasons without provider work', () => {
    const raw = catalogInput();
    raw.providers[0]!.availability = 'unavailable';
    raw.profiles[1]!.capabilities = raw.profiles[1]!.capabilities.filter(
      (capability) => capability !== 'web',
    );
    const catalog = createModelCatalogSnapshot(raw);
    const evalSnapshot = createModelEvalSnapshot(evalInput(catalog), catalog);
    const task = createTaskModelRequirementSnapshot({
      ...taskInput(),
      requiredCapabilities: [...taskInput().requiredCapabilities, 'web'],
    });
    const result = eligibility({
      catalog,
      evalSnapshot,
      policy: createModelPolicySnapshot(policyInput()),
      task,
    });

    expect(
      result.excludedCandidates.find((candidate) => candidate.profileId === 'frontier/alpha')
        ?.reasons,
    ).toEqual([
      expect.objectContaining({
        stage: 'provider-availability',
        code: 'PROVIDER_UNAVAILABLE',
      }),
    ]);
    expect(
      result.excludedCandidates.find((candidate) => candidate.profileId === 'balanced/beta')
        ?.reasons,
    ).toEqual([
      expect.objectContaining({ stage: 'capability', code: 'CAPABILITY_MISSING', subject: 'web' }),
    ]);
  });

  it('fails closed on certification expiry and quality/security gates', () => {
    const catalog = createModelCatalogSnapshot(catalogInput());
    const rawEval = evalInput(catalog);
    const frontier = rawEval.certifications.find(
      (cell) => cell.profileId === 'frontier/alpha' && cell.role === 'coder',
    )!;
    frontier.validUntil = '2026-07-13T12:00:00.000Z';
    const balanced = rawEval.certifications.find(
      (cell) => cell.profileId === 'balanced/beta' && cell.role === 'coder',
    )!;
    balanced.quality = { score: 0.99, gatePassed: false, sampleSize: 500 };
    balanced.security = { score: 0.5, gatePassed: true, sampleSize: 300 };
    const input = {
      catalog,
      evalSnapshot: createModelEvalSnapshot(rawEval, catalog),
      policy: createModelPolicySnapshot(policyInput()),
      task: createTaskModelRequirementSnapshot(taskInput()),
    };
    const result = eligibility(input);

    expect(result.feasible).toBe(false);
    expect(
      result.excludedCandidates
        .find((candidate) => candidate.profileId === 'frontier/alpha')
        ?.reasons.map((entry) => entry.code),
    ).toContain('CERTIFICATION_STALE');
    expect(
      result.excludedCandidates
        .find((candidate) => candidate.profileId === 'balanced/beta')
        ?.reasons.map((entry) => entry.code),
    ).toEqual(expect.arrayContaining(['QUALITY_GATE_FAILED', 'SECURITY_GATE_FAILED']));
  });
});

describe('advisor recommendation and user approval boundary', () => {
  it('passes the deterministic role best to the LLM while keeping recommendation and approval separate', () => {
    const input = fixture();
    const result = eligibility(input);
    const advisor = createModelAdvisorInput(result, input.task);

    expect(advisor.deterministicRoleBestProfileId).toBe('balanced/beta');
    expect(advisor).not.toHaveProperty('approvedProfileId');

    // The LLM may recommend another eligible candidate; deterministic best is advice context only.
    const recommendation = validateModelAdvisorRecommendation(
      advisor,
      recommendationInput(advisor, 'frontier/alpha'),
    );
    expect(recommendation.profileId).toBe('frontier/alpha');

    const approvalInput: ModelRouteApprovalInput = {
      version: 'beaver.model-route-approval/v1',
      eligibilityResultHash: advisor.eligibilityResultHash,
      advisorInputHash: advisor.advisorInputHash,
      catalogSnapshotHash: advisor.catalogSnapshotHash,
      evalSnapshotHash: advisor.evalSnapshotHash,
      policySnapshotHash: advisor.policySnapshotHash,
      taskRequirementSnapshotHash: advisor.taskRequirementSnapshotHash,
      recommendationHash: recommendation.recommendationHash,
      profileId: recommendation.profileId,
      approvedBy: 'user/local',
      approvedAt: T1,
    };
    const approved = approveModelRoute(advisor, recommendation, approvalInput);
    expect(approved.profileId).toBe('frontier/alpha');
    expect(approved.catalogSnapshotHash).toBe(input.catalog.snapshotHash);

    expect(() =>
      approveModelRoute(advisor, recommendation, {
        ...approvalInput,
        eligibilityResultHash: digest('different-eligibility-snapshot'),
      }),
    ).toThrowError(expect.objectContaining({ code: 'APPROVAL_MISMATCH' }));
  });

  it('requires a frontier orchestrator whenever one is eligible', () => {
    const input = fixture('orchestrator');
    const advisor = createModelAdvisorInput(eligibility(input), input.task);

    expect(advisor.deterministicRoleBestProfileId).toBe('frontier/alpha');
    expect(() =>
      validateModelAdvisorRecommendation(advisor, recommendationInput(advisor, 'balanced/beta')),
    ).toThrowError(expect.objectContaining({ code: 'FRONTIER_REQUIRED' }));
  });

  it('requires exact capability/availability/policy evidence for a non-frontier fallback', () => {
    const raw = catalogInput();
    raw.providers.find((provider) => provider.providerId === 'claude-code')!.availability =
      'unavailable';
    const catalog = createModelCatalogSnapshot(raw);
    const input = {
      catalog,
      evalSnapshot: createModelEvalSnapshot(evalInput(catalog), catalog),
      policy: createModelPolicySnapshot(policyInput()),
      task: createTaskModelRequirementSnapshot(taskInput('orchestrator')),
    };
    const advisor = createModelAdvisorInput(eligibility(input), input.task);

    expect(() =>
      validateModelAdvisorRecommendation(advisor, recommendationInput(advisor, 'balanced/beta')),
    ).toThrowError(expect.objectContaining({ code: 'NON_FRONTIER_RATIONALE_REQUIRED' }));

    const recommendation = validateModelAdvisorRecommendation(
      advisor,
      recommendationInput(advisor, 'balanced/beta', {
        kind: 'frontier-excluded',
        evidence: [{ profileId: 'frontier/alpha', exclusionCodes: ['PROVIDER_UNAVAILABLE'] }],
      }),
    );
    expect(recommendation.nonFrontierFallback).toEqual(
      expect.objectContaining({ kind: 'frontier-excluded' }),
    );

    expect(() =>
      validateModelAdvisorRecommendation(
        advisor,
        recommendationInput(advisor, 'balanced/beta', {
          kind: 'frontier-excluded',
          evidence: [{ profileId: 'frontier/alpha', exclusionCodes: ['CAPABILITY_MISSING'] }],
        }),
      ),
    ).toThrowError(expect.objectContaining({ code: 'NON_FRONTIER_RATIONALE_REQUIRED' }));
  });

  it('rejects a stale or out-of-snapshot advisor answer before approval', () => {
    const input = fixture();
    const advisor = createModelAdvisorInput(eligibility(input), input.task);

    expect(() =>
      validateModelAdvisorRecommendation(advisor, {
        ...recommendationInput(advisor, 'balanced/beta'),
        advisorInputHash: digest('old-advisor-input'),
      }),
    ).toThrowError(expect.objectContaining({ code: 'RECOMMENDATION_OUTSIDE_SNAPSHOT' }));
    expect(() =>
      validateModelAdvisorRecommendation(advisor, {
        ...recommendationInput(advisor, 'balanced/beta'),
        profileId: 'unknown/profile',
      }),
    ).toThrowError(expect.objectContaining({ code: 'RECOMMENDATION_OUTSIDE_SNAPSHOT' }));
  });
});
