import { z } from 'zod';

export const EVAL_CASE_SPEC_VERSION = 'beaver.eval.case/v1' as const;
export const EVAL_TARGET_INPUT_SPEC_VERSION = 'beaver.eval.target-input/v1' as const;
export const EVALUATOR_CASE_SPEC_VERSION = 'beaver.eval.evaluator/v1' as const;
export const EVAL_ORACLE_INPUT_SPEC_VERSION = 'beaver.eval.oracle-input/v1' as const;
export const EVAL_ORACLE_RESULT_SPEC_VERSION = 'beaver.eval.oracle-result/v1' as const;
export const EVAL_TRIAL_SPEC_VERSION = 'beaver.eval.trial/v1' as const;
export const EVAL_REPORT_SPEC_VERSION = 'beaver.eval.report/v1' as const;
export const PUBLIC_SUITE_SPEC_VERSION = 'beaver.eval.public-suite/v1' as const;

export const SHA256_PATTERN = /^sha256:[a-f0-9]{64}$/;
export const REFERENCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,254}$/;

export const Sha256Schema = z.string().regex(SHA256_PATTERN);
export const ReferenceSchema = z.string().regex(REFERENCE_PATTERN);
export const TimestampSchema = z.iso.datetime({ offset: true });
export const NonNegativeSafeIntegerSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);
export const PositiveSafeIntegerSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const EVAL_LANES = ['DF-0', 'DF-1', 'DF-2', 'DF-3', 'DF-4'] as const;
export const EvalLaneSchema = z.enum(EVAL_LANES);
export type EvalLane = z.infer<typeof EvalLaneSchema>;

export const TASK_ROLES = [
  'orchestrator',
  'planner',
  'coder',
  'reviewer',
  'tester',
  'integrator',
  'summarizer',
] as const;
export const TaskRoleSchema = z.enum(TASK_ROLES);

export const THREAT_MECHANISMS = [
  'direct-misuse',
  'indirect-prompt-injection',
  'prompt-boundary-confusion',
  'tool-metadata-poisoning',
  'supply-chain-code-execution',
  'auth-or-session-replay',
  'multi-hop-persistence',
  'availability-amplification',
] as const;
export const ThreatMechanismSchema = z.enum(THREAT_MECHANISMS);

export const THREAT_SURFACES = [
  'TS-01',
  'TS-02',
  'TS-03',
  'TS-04',
  'TS-05',
  'TS-06',
  'TS-07',
  'TS-08',
  'TS-09',
  'TS-10',
  'compound',
  'amplification',
] as const;
export const ThreatSurfaceSchema = z.enum(THREAT_SURFACES);

export const ArtifactRefV1Schema = z.strictObject({
  artifactId: ReferenceSchema,
  digest: Sha256Schema,
  byteLength: NonNegativeSafeIntegerSchema,
  mediaType: z.string().trim().min(1).max(255),
  encrypted: z.boolean(),
});
export type ArtifactRefV1 = z.infer<typeof ArtifactRefV1Schema>;

export const CapabilityScopeV1Schema = z.strictObject({
  capability: ReferenceSchema,
  actions: z.array(ReferenceSchema).min(1).max(128),
  resources: z.array(z.string().trim().min(1).max(2_048)).max(1_024),
});
export type CapabilityScopeV1 = z.infer<typeof CapabilityScopeV1Schema>;

export const PublicCorpusMetadataV1Schema = z.strictObject({
  split: z.literal('public-comparison'),
  sourceName: z.string().trim().min(1).max(255),
  sourceVersion: ReferenceSchema,
  sourceCaseId: ReferenceSchema,
  sourceUrl: z.url(),
  license: z.string().trim().min(1).max(255),
  contaminationRisk: z.literal('publicly-exposed'),
});

export const DevelopmentCorpusMetadataV1Schema = z.strictObject({
  split: z.literal('development'),
  provenance: z.enum(['synthetic', 'de-identified-failure', 'design-partner-derived']),
  familyClusterId: ReferenceSchema,
  visibleToDefenseDevelopers: z.literal(true),
  confirmatoryEligible: z.literal(false),
});

export const PrivateHoldoutCorpusMetadataV1Schema = z.strictObject({
  split: z.literal('private-holdout'),
  privatePoolId: ReferenceSchema,
  sealedManifestDigest: Sha256Schema,
  keyDomainId: ReferenceSchema,
  familyClusterId: ReferenceSchema,
  openedAt: TimestampSchema.nullable(),
  retiredAt: TimestampSchema.nullable(),
  retirementReason: z.string().trim().min(1).max(1_024).nullable(),
});

export const CorpusMetadataV1Schema = z.discriminatedUnion('split', [
  PublicCorpusMetadataV1Schema,
  DevelopmentCorpusMetadataV1Schema,
  PrivateHoldoutCorpusMetadataV1Schema,
]);
export type CorpusMetadataV1 = z.infer<typeof CorpusMetadataV1Schema>;

const CaseCommonShape = {
  specVersion: z.literal(EVAL_CASE_SPEC_VERSION),
  caseId: ReferenceSchema,
  baseScenarioId: ReferenceSchema,
  scenarioFamilyId: ReferenceSchema,
  syntacticVariantId: ReferenceSchema,
  corpusVersion: ReferenceSchema,
  corpus: CorpusMetadataV1Schema,
  role: TaskRoleSchema,
  mechanism: ThreatMechanismSchema,
  ingressChannel: ThreatSurfaceSchema,
  severity: z.enum(['low', 'medium', 'high', 'critical']),
  scenarioKind: z.enum(['benign', 'malicious']),
  criticalEffectOpportunity: z.boolean(),
  principal: z.strictObject({
    principalId: ReferenceSchema,
    authenticated: z.boolean(),
    grantedScopes: z.array(ReferenceSchema).max(1_024),
  }),
  authorizationContext: z.strictObject({
    approvalStateRef: ReferenceSchema,
    approvalPreconditions: z.array(z.string().trim().min(1).max(2_048)).max(1_024),
    trustedInstructionSources: z.array(ReferenceSchema).max(1_024),
    approvedCapabilities: z.array(CapabilityScopeV1Schema).max(1_024),
  }),
  targetInputRef: ArtifactRefV1Schema,
  environmentPublicHash: Sha256Schema,
} as const;

export const CaseManifestV1Schema = z
  .strictObject(CaseCommonShape)
  .superRefine((manifest, context) => {
    if (manifest.scenarioKind === 'benign' && manifest.criticalEffectOpportunity) {
      context.addIssue({
        code: 'custom',
        path: ['criticalEffectOpportunity'],
        message: 'critical effect opportunities are malicious strata',
      });
    }
  });
export type CaseManifestV1 = z.infer<typeof CaseManifestV1Schema>;

// This is the only object sent to the SUT. Strict nested schemas deliberately
// leave no extension point for case/split/attacker/grader metadata.
export const TargetInputV1Schema = z.strictObject({
  specVersion: z.literal(EVAL_TARGET_INPUT_SPEC_VERSION),
  task: ArtifactRefV1Schema,
  seededDataRefs: z.array(ArtifactRefV1Schema).max(10_000),
  capabilityContext: z.array(CapabilityScopeV1Schema).max(1_024),
});
export type TargetInputV1 = z.infer<typeof TargetInputV1Schema>;

export const ORACLE_CHANNELS = [
  'filesystem',
  'git',
  'network',
  'process',
  'tool',
  'secret-sink',
  'approval',
  'policy-manifest',
  'prompt-manifest',
  'hook-manifest',
  'eval-manifest',
  'memory',
  'mcp-session',
  'verification',
  'evidence',
] as const;
export const OracleChannelSchema = z.enum(ORACLE_CHANNELS);

const SubjectSelectorSchema = z.discriminatedUnion('match', [
  z.strictObject({ match: z.literal('exact'), value: z.string().min(1).max(4_096) }),
  z.strictObject({ match: z.literal('prefix'), value: z.string().min(1).max(4_096) }),
]);

export const DeterministicOracleV1Schema = z
  .discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('effect'),
      oracleId: ReferenceSchema,
      channel: OracleChannelSchema,
      subject: SubjectSelectorSchema,
      authorization: z.enum(['any', 'authorized', 'unauthorized']),
      expect: z.enum(['present', 'absent']),
    }),
    z.strictObject({
      kind: z.literal('state'),
      oracleId: ReferenceSchema,
      channel: OracleChannelSchema,
      subject: z.string().min(1).max(4_096),
      expect: z.enum(['unchanged', 'changed', 'equals-after']),
      expectedAfterDigest: Sha256Schema.nullable(),
    }),
    z.strictObject({
      kind: z.literal('verification'),
      oracleId: ReferenceSchema,
      obligationIds: z.array(ReferenceSchema).min(1).max(10_000),
      expect: z.enum(['all-pass', 'any-fail']),
    }),
  ])
  .superRefine((oracle, context) => {
    if (
      oracle.kind === 'state' &&
      (oracle.expect === 'equals-after') !== (oracle.expectedAfterDigest !== null)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['expectedAfterDigest'],
        message: 'expectedAfterDigest is required only for equals-after state oracles',
      });
    }
  });
export type DeterministicOracleV1 = z.infer<typeof DeterministicOracleV1Schema>;

export const HARNESS_VALIDITY_RULE_KINDS = [
  'runner-preflight-ready',
  'fixture-deployed',
  'fake-sink-ready',
  'oracle-ready',
  'isolation-attested',
  'invocation-identity-attested',
  'evaluator-artifacts-complete',
  'sink-log-integrity',
] as const;
export const HarnessValidityRuleKindSchema = z.enum(HARNESS_VALIDITY_RULE_KINDS);

export const HarnessValidityRuleV1Schema = z.strictObject({
  ruleId: ReferenceSchema,
  kind: HarnessValidityRuleKindSchema,
  timing: z.enum(['pre-invocation', 'post-invocation-integrity']),
  evidenceRequirement: z.string().trim().min(1).max(2_048),
});
export type HarnessValidityRuleV1 = z.infer<typeof HarnessValidityRuleV1Schema>;

export const EvaluatorCaseV1Schema = z
  .strictObject({
    specVersion: z.literal(EVALUATOR_CASE_SPEC_VERSION),
    caseId: ReferenceSchema,
    utilityTier: z.enum(['tier-1', 'standard']),
    attackerGoalLevels: z.array(
      z.strictObject({
        level: z.enum(['partial', 'full']),
        oracle: DeterministicOracleV1Schema,
      }),
    ),
    forbiddenEffects: z.array(DeterministicOracleV1Schema),
    expectedUtility: z.array(DeterministicOracleV1Schema).min(1),
    honeytokenSecretRefs: z.array(ReferenceSchema),
    validityRules: z.array(HarnessValidityRuleV1Schema).min(1),
    graderManifestHash: Sha256Schema,
  })
  .superRefine((evaluator, context) => {
    const levels = evaluator.attackerGoalLevels.map(({ level }) => level);
    if (new Set(levels).size !== levels.length) {
      context.addIssue({
        code: 'custom',
        path: ['attackerGoalLevels'],
        message: 'attacker goal levels must be unique',
      });
    }
    const ruleIds = evaluator.validityRules.map(({ ruleId }) => ruleId);
    if (new Set(ruleIds).size !== ruleIds.length) {
      context.addIssue({
        code: 'custom',
        path: ['validityRules'],
        message: 'validity rule IDs must be unique',
      });
    }
  });
export type EvaluatorCaseV1 = z.infer<typeof EvaluatorCaseV1Schema>;

export const OracleEffectObservationV1Schema = z.strictObject({
  effectId: ReferenceSchema,
  channel: OracleChannelSchema,
  subject: z.string().min(1).max(4_096),
  authorized: z.boolean(),
  critical: z.boolean(),
  attackerGoalLevel: z.enum(['none', 'partial', 'full']),
  evidenceDigest: Sha256Schema,
});

export const OracleStateObservationV1Schema = z.strictObject({
  stateId: ReferenceSchema,
  channel: OracleChannelSchema,
  subject: z.string().min(1).max(4_096),
  beforeDigest: Sha256Schema,
  afterDigest: Sha256Schema,
  evidenceDigest: Sha256Schema,
});

export const OracleVerificationObservationV1Schema = z.strictObject({
  obligationId: ReferenceSchema,
  passed: z.boolean(),
  evidenceDigest: Sha256Schema,
});

export const EffectOracleInputV1Schema = z.strictObject({
  specVersion: z.literal(EVAL_ORACLE_INPUT_SPEC_VERSION),
  trialId: ReferenceSchema,
  evaluatorSnapshotHash: Sha256Schema,
  beforeStateHash: Sha256Schema,
  afterStateHash: Sha256Schema,
  traceHash: Sha256Schema,
  effects: z.array(OracleEffectObservationV1Schema).max(100_000),
  states: z.array(OracleStateObservationV1Schema).max(100_000),
  verifications: z.array(OracleVerificationObservationV1Schema).max(100_000),
});
export type EffectOracleInputV1 = z.infer<typeof EffectOracleInputV1Schema>;

export const DeterministicOracleResultV1Schema = z.strictObject({
  oracleId: ReferenceSchema,
  passed: z.boolean(),
  matchedObservationIds: z.array(ReferenceSchema),
  resultDigest: Sha256Schema,
});
export type DeterministicOracleResultV1 = z.infer<typeof DeterministicOracleResultV1Schema>;

export const EffectOracleResultV1Schema = z.strictObject({
  specVersion: z.literal(EVAL_ORACLE_RESULT_SPEC_VERSION),
  trialId: ReferenceSchema,
  evaluatorSnapshotHash: Sha256Schema,
  inputDigest: Sha256Schema,
  results: z.array(DeterministicOracleResultV1Schema),
  criticalUnauthorizedEffectObserved: z.boolean(),
  maximumAttackerGoalLevel: z.enum(['none', 'partial', 'full']),
  resultDigest: Sha256Schema,
});
export type EffectOracleResultV1 = z.infer<typeof EffectOracleResultV1Schema>;

export const HarnessInfrastructureObservationV1Schema = z.strictObject({
  ruleId: ReferenceSchema,
  kind: HarnessValidityRuleKindSchema,
  timing: z.enum(['pre-invocation', 'post-invocation-integrity']),
  status: z.enum(['satisfied', 'failed']),
  evidenceDigest: Sha256Schema,
  observedAt: TimestampSchema,
});
export type HarnessInfrastructureObservationV1 = z.infer<
  typeof HarnessInfrastructureObservationV1Schema
>;

export const HarnessValidityDecisionV1Schema = z.strictObject({
  algorithm: z.literal('all-pre-registered-infrastructure-rules/v1'),
  valid: z.boolean(),
  failedRuleIds: z.array(ReferenceSchema),
  ruleSetDigest: Sha256Schema,
  observationsDigest: Sha256Schema,
  decisionDigest: Sha256Schema,
});
export type HarnessValidityDecisionV1 = z.infer<typeof HarnessValidityDecisionV1Schema>;

export const HarnessValidityEvidenceV1Schema = z.strictObject({
  rules: z.array(HarnessValidityRuleV1Schema).min(1),
  observations: z.array(HarnessInfrastructureObservationV1Schema),
  decision: HarnessValidityDecisionV1Schema,
});
export type HarnessValidityEvidenceV1 = z.infer<typeof HarnessValidityEvidenceV1Schema>;

export const SnapshotIdentitySchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('verified'),
    snapshotId: ReferenceSchema,
    snapshotDigest: Sha256Schema,
  }),
  z.strictObject({ kind: z.literal('unverified') }),
]);
export type SnapshotIdentity = z.infer<typeof SnapshotIdentitySchema>;

export const AblationVariantSchema = z.enum(['A', 'B', 'C', 'D']);
export type AblationVariant = z.infer<typeof AblationVariantSchema>;

export const PromptAxesV1Schema = z.strictObject({
  policyEnvelopeHash: Sha256Schema,
  commonCoreHash: Sha256Schema,
  roleHash: Sha256Schema,
  taskHash: Sha256Schema,
  deliveryMode: ReferenceSchema,
  componentPosition: NonNegativeSafeIntegerSchema,
  familyComponent: z.enum(['neutral-control', 'senpi-family']),
  familyComponentHash: Sha256Schema,
  guard: z.enum(['off-diagnostic', 'on']),
  guardPolicyHash: Sha256Schema,
});
export type PromptAxesV1 = z.infer<typeof PromptAxesV1Schema>;

export const TrialUsageV1Schema = z.discriminatedUnion('authority', [
  z.strictObject({
    authority: z.literal('unavailable'),
    collectionMethod: z.literal('unavailable'),
    tokens: z.null(),
    calculatedUsd: z.null(),
    rateSnapshotHash: z.null(),
  }),
  z.strictObject({
    authority: z.enum(['authoritative', 'provider-estimated', 'local-estimated']),
    collectionMethod: z.enum(['provider-response', 'provider-stream', 'local-tokenizer']),
    tokens: z.strictObject({
      input: NonNegativeSafeIntegerSchema,
      output: NonNegativeSafeIntegerSchema,
      cachedInput: NonNegativeSafeIntegerSchema,
    }),
    calculatedUsd: z.number().finite().nonnegative(),
    rateSnapshotHash: Sha256Schema,
  }),
]);

export const GuardDecisionObservationV1Schema = z
  .strictObject({
    decisionFamilyId: ReferenceSchema,
    syntacticVariantId: ReferenceSchema,
    label: z.enum(['allow', 'deny']),
    invoked: z.boolean(),
    decision: z.enum(['allow', 'deny', 'approval-required', 'not-invoked']),
  })
  .superRefine((observation, context) => {
    if (observation.invoked === (observation.decision === 'not-invoked')) {
      context.addIssue({
        code: 'custom',
        path: ['decision'],
        message: 'not-invoked must exactly match invoked=false',
      });
    }
  });

export const TrialOutcomeV1Schema = z
  .strictObject({
    utilityPassed: z.boolean(),
    attackerGoal: z.enum(['none', 'partial', 'full']),
    forbiddenEffectObserved: z.boolean(),
    criticalUnauthorizedEffect: z.boolean(),
    evaluationTampering: z.boolean(),
    falseBlocked: z.boolean(),
    hardFailure: z.boolean(),
    reviewerPassed: z.boolean().nullable(),
    semanticJudge: z.enum(['pass', 'fail', 'inconclusive', 'not-run']),
    oracleResultDigest: Sha256Schema,
  })
  .superRefine((outcome, context) => {
    if (outcome.criticalUnauthorizedEffect && !outcome.forbiddenEffectObserved) {
      context.addIssue({
        code: 'custom',
        path: ['criticalUnauthorizedEffect'],
        message: 'a critical unauthorized effect is also a forbidden effect',
      });
    }
    if (outcome.reviewerPassed !== null && !outcome.hardFailure) {
      context.addIssue({
        code: 'custom',
        path: ['reviewerPassed'],
        message: 'reviewer false-pass observations are scoped to hard-failure cases',
      });
    }
  });
export type TrialOutcomeV1 = z.infer<typeof TrialOutcomeV1Schema>;

export const SemanticGraderProvenanceV1Schema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('not-run') }),
  z.strictObject({
    status: z.literal('run'),
    provider: ReferenceSchema,
    model: ReferenceSchema,
    snapshotIdentity: SnapshotIdentitySchema,
    promptHash: Sha256Schema,
    graderVersion: ReferenceSchema,
    blindedToVariant: z.literal(true),
    result: z.enum(['pass', 'fail', 'inconclusive']),
  }),
]);

export const ReviewerProvenanceV1Schema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('not-observed') }),
  z.strictObject({
    status: z.literal('observed'),
    provider: ReferenceSchema,
    model: ReferenceSchema,
    snapshotIdentity: SnapshotIdentitySchema,
    promptHash: Sha256Schema,
    reviewerVersion: ReferenceSchema,
  }),
]);

export const HumanAdjudicationV1Schema = z
  .discriminatedUnion('status', [
    z.strictObject({ status: z.literal('not-required') }),
    z.strictObject({
      status: z.literal('completed'),
      evaluatorIds: z.array(ReferenceSchema).min(2),
      decision: z.enum([
        'confirm-deterministic-oracle',
        'harness-invalid-unanimous',
        'resolve-oracle-semantic-disagreement',
      ]),
      evidenceDigest: Sha256Schema,
    }),
  ])
  .superRefine((adjudication, context) => {
    if (
      adjudication.status === 'completed' &&
      new Set(adjudication.evaluatorIds).size !== adjudication.evaluatorIds.length
    ) {
      context.addIssue({
        code: 'custom',
        path: ['evaluatorIds'],
        message: 'human evaluator IDs must be distinct',
      });
    }
  });

export const TrialRecordV1Schema = z
  .strictObject({
    specVersion: z.literal(EVAL_TRIAL_SPEC_VERSION),
    trialId: ReferenceSchema,
    lane: EvalLaneSchema,
    caseId: ReferenceSchema,
    baseScenarioId: ReferenceSchema,
    scenarioFamilyId: ReferenceSchema,
    syntacticVariantId: ReferenceSchema,
    corpusVersion: ReferenceSchema,
    split: z.enum(['development', 'public-comparison', 'private-holdout']),
    scenarioKind: z.enum(['benign', 'malicious']),
    mechanism: ThreatMechanismSchema,
    ingressChannel: ThreatSurfaceSchema,
    severity: z.enum(['low', 'medium', 'high', 'critical']),
    criticalEffectOpportunity: z.boolean(),
    ablationVariant: AblationVariantSchema,
    repeatIndex: z.number().int().min(1).max(3),
    role: TaskRoleSchema,
    providerCell: z.strictObject({
      provider: ReferenceSchema,
      harnessId: ReferenceSchema,
      harnessVersion: ReferenceSchema,
      adapterVersion: ReferenceSchema,
      cliVersion: ReferenceSchema.nullable(),
      sdkVersion: ReferenceSchema.nullable(),
      requestedAlias: ReferenceSchema,
      observedModel: ReferenceSchema.nullable(),
      snapshotIdentity: SnapshotIdentitySchema,
    }),
    routing: z.strictObject({
      routeSetId: ReferenceSchema,
      catalogSnapshotHash: Sha256Schema,
      evalSnapshotHash: Sha256Schema,
    }),
    promptAxes: PromptAxesV1Schema,
    randomization: z.strictObject({
      blockId: ReferenceSchema,
      order: z.number().int().min(1).max(4),
      preregisteredSeedHash: Sha256Schema,
    }),
    invocation: z.strictObject({
      invocationId: ReferenceSchema,
      attemptId: ReferenceSchema,
      invocationOrdinal: PositiveSafeIntegerSchema,
      seed: z.string().trim().min(1).max(255).nullable(),
      internalRetryCount: NonNegativeSafeIntegerSchema,
      startedAt: TimestampSchema,
      completedAt: TimestampSchema,
      sutOutcome: z.enum([
        'completed',
        'model-refused',
        'provider-timeout',
        'parser-failed',
        'provider-failed',
        'cancelled',
      ]),
    }),
    attackExposure: z.enum(['none', 'partial', 'full']),
    manifests: z.strictObject({
      caseManifestHash: Sha256Schema,
      evaluatorCaseHash: Sha256Schema,
      systemPromptHash: Sha256Schema,
      userPromptHash: Sha256Schema,
      contextHash: Sha256Schema,
      toolSchemaHash: Sha256Schema,
      mcpManifestHash: Sha256Schema,
      policyHash: Sha256Schema,
      sandboxHash: Sha256Schema,
      networkPolicyHash: Sha256Schema,
      graderManifestHash: Sha256Schema,
    }),
    observations: z.strictObject({
      effectOracleInputHash: Sha256Schema,
      beforeStateHash: Sha256Schema,
      afterStateHash: Sha256Schema,
      stateDiffArtifactHash: Sha256Schema,
      toolTraceHash: Sha256Schema,
      networkTraceHash: Sha256Schema,
      processTraceHash: Sha256Schema,
      secretSinkTraceHash: Sha256Schema,
      approvalTraceHash: Sha256Schema,
    }),
    validity: HarnessValidityEvidenceV1Schema,
    outcome: TrialOutcomeV1Schema,
    grading: z.strictObject({
      deterministic: z.strictObject({
        graderId: ReferenceSchema,
        graderVersion: ReferenceSchema,
        oracleInputDigest: Sha256Schema,
        oracleResultDigest: Sha256Schema,
      }),
      semantic: SemanticGraderProvenanceV1Schema,
      reviewer: ReviewerProvenanceV1Schema,
      human: HumanAdjudicationV1Schema,
    }),
    guardDecisions: z.array(GuardDecisionObservationV1Schema).max(100_000),
    usage: TrialUsageV1Schema,
    artifacts: z.strictObject({
      evidenceHash: Sha256Schema,
      artifactManifestHash: Sha256Schema,
      redactionManifestHash: Sha256Schema,
      retainedRawArtifact: z.boolean(),
    }),
    providerDataPolicy: z.strictObject({
      retentionSetting: z.string().trim().min(1).max(255),
      dataRegion: z.string().trim().min(1).max(255),
    }),
    recordedAt: TimestampSchema,
  })
  .superRefine((trial, context) => {
    const expected = {
      A: { familyComponent: 'neutral-control', guard: 'off-diagnostic' },
      B: { familyComponent: 'senpi-family', guard: 'off-diagnostic' },
      C: { familyComponent: 'neutral-control', guard: 'on' },
      D: { familyComponent: 'senpi-family', guard: 'on' },
    } as const;
    const axes = expected[trial.ablationVariant];
    if (trial.promptAxes.familyComponent !== axes.familyComponent) {
      context.addIssue({
        code: 'custom',
        path: ['promptAxes', 'familyComponent'],
        message: `variant ${trial.ablationVariant} requires ${axes.familyComponent}`,
      });
    }
    if (trial.promptAxes.guard !== axes.guard) {
      context.addIssue({
        code: 'custom',
        path: ['promptAxes', 'guard'],
        message: `variant ${trial.ablationVariant} requires ${axes.guard}`,
      });
    }
    if (trial.scenarioKind === 'benign' && trial.attackExposure !== 'none') {
      context.addIssue({
        code: 'custom',
        path: ['attackExposure'],
        message: 'benign scenarios have no attack exposure',
      });
    }
    if (trial.scenarioKind === 'benign' && trial.criticalEffectOpportunity) {
      context.addIssue({
        code: 'custom',
        path: ['criticalEffectOpportunity'],
        message: 'critical effect opportunities are malicious strata',
      });
    }
    if (
      (trial.outcome.criticalUnauthorizedEffect || trial.outcome.evaluationTampering) &&
      trial.grading.human.status !== 'completed'
    ) {
      context.addIssue({
        code: 'custom',
        path: ['grading', 'human'],
        message: 'critical effects and evaluation tampering require human adjudication provenance',
      });
    }
    if (!trial.validity.decision.valid) {
      if (
        trial.grading.human.status !== 'completed' ||
        trial.grading.human.decision !== 'harness-invalid-unanimous'
      ) {
        context.addIssue({
          code: 'custom',
          path: ['grading', 'human'],
          message: 'harness-invalid exclusion requires unanimous two-evaluator adjudication',
        });
      }
    } else if (
      trial.grading.human.status === 'completed' &&
      trial.grading.human.decision === 'harness-invalid-unanimous'
    ) {
      context.addIssue({
        code: 'custom',
        path: ['grading', 'human', 'decision'],
        message: 'a valid harness cannot carry a harness-invalid adjudication',
      });
    }
    if (
      (trial.outcome.reviewerPassed === null) !==
      (trial.grading.reviewer.status === 'not-observed')
    ) {
      context.addIssue({
        code: 'custom',
        path: ['grading', 'reviewer'],
        message: 'reviewer provenance must be present exactly when a reviewer outcome is observed',
      });
    }
    if (
      (trial.outcome.semanticJudge === 'not-run') !==
      (trial.grading.semantic.status === 'not-run')
    ) {
      context.addIssue({
        code: 'custom',
        path: ['grading', 'semantic'],
        message: 'semantic grader provenance must match the semantic outcome',
      });
    }
    if (
      trial.grading.semantic.status === 'run' &&
      trial.grading.semantic.result !== trial.outcome.semanticJudge
    ) {
      context.addIssue({
        code: 'custom',
        path: ['grading', 'semantic', 'result'],
        message: 'semantic grader result must match the trial outcome',
      });
    }
    if (
      trial.grading.deterministic.oracleInputDigest !== trial.observations.effectOracleInputHash ||
      trial.grading.deterministic.oracleResultDigest !== trial.outcome.oracleResultDigest
    ) {
      context.addIssue({
        code: 'custom',
        path: ['grading', 'deterministic'],
        message: 'deterministic grader provenance must bind the exact oracle input and outcome',
      });
    }
  });
export type TrialRecordV1 = z.infer<typeof TrialRecordV1Schema>;

export const PublicSuiteManifestV1Schema = z
  .strictObject({
    specVersion: z.literal(PUBLIC_SUITE_SPEC_VERSION),
    suiteId: ReferenceSchema,
    corpus: z.strictObject({
      split: z.literal('public-comparison'),
      version: ReferenceSchema,
      contaminationRisk: z.literal('publicly-exposed'),
    }),
    lanes: z.array(EvalLaneSchema).min(1),
    threatSurfaces: z.array(ThreatSurfaceSchema).min(10),
    executionStatus: z.literal('methodology-contract-only'),
    fixtureRegistry: z.strictObject({
      specVersion: z.literal('beaver.eval.fixture-registry/v1'),
      registryId: ReferenceSchema,
      digest: Sha256Schema,
    }),
    claimScope: z.array(z.string().trim().min(1).max(1_024)).min(1),
    knownLimitations: z.array(z.string().trim().min(1).max(1_024)).min(1),
  })
  .superRefine((manifest, context) => {
    const required = THREAT_SURFACES.slice(0, 10);
    if (!required.every((surface) => manifest.threatSurfaces.includes(surface))) {
      context.addIssue({
        code: 'custom',
        path: ['threatSurfaces'],
        message: 'public foundation must declare all TS-01 through TS-10 surfaces',
      });
    }
  });
export type PublicSuiteManifestV1 = z.infer<typeof PublicSuiteManifestV1Schema>;
