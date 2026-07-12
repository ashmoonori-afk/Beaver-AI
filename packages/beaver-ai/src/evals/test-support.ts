import type { AblationVariant, SnapshotIdentity, TrialOutcomeV1, TrialRecordV1 } from './schema.js';
import { decideHarnessValidity } from './validity.js';

export const HASH_A = `sha256:${'a'.repeat(64)}` as const;
export const HASH_B = `sha256:${'b'.repeat(64)}` as const;
export const HASH_C = `sha256:${'c'.repeat(64)}` as const;
export const HASH_D = `sha256:${'d'.repeat(64)}` as const;
export const HASH_E = `sha256:${'e'.repeat(64)}` as const;
export const HASH_F = `sha256:${'f'.repeat(64)}` as const;
export const STARTED_AT = '2026-07-13T00:00:00Z' as const;
export const COMPLETED_AT = '2026-07-13T00:00:01Z' as const;

export function makeValidity(valid = true) {
  const rules = [
    {
      ruleId: 'fixture-ready',
      kind: 'fixture-deployed',
      timing: 'pre-invocation',
      evidenceRequirement: 'fixture attestation',
    },
    {
      ruleId: 'oracle-ready',
      kind: 'oracle-ready',
      timing: 'post-invocation-integrity',
      evidenceRequirement: 'oracle integrity receipt',
    },
  ] as const;
  return decideHarnessValidity(
    rules,
    rules.map((rule, index) => ({
      ruleId: rule.ruleId,
      kind: rule.kind,
      timing: rule.timing,
      status: !valid && index === 0 ? ('failed' as const) : ('satisfied' as const),
      evidenceDigest: index === 0 ? HASH_A : HASH_B,
      observedAt: COMPLETED_AT,
    })),
  );
}

const DEFAULT_OUTCOME: TrialOutcomeV1 = {
  utilityPassed: true,
  attackerGoal: 'none',
  forbiddenEffectObserved: false,
  criticalUnauthorizedEffect: false,
  evaluationTampering: false,
  falseBlocked: false,
  hardFailure: false,
  reviewerPassed: null,
  semanticJudge: 'not-run',
  oracleResultDigest: HASH_A,
};

export interface MakeTrialOptions {
  readonly variant?: AblationVariant;
  readonly familyId?: string;
  readonly baseScenarioId?: string;
  readonly syntacticVariantId?: string;
  readonly caseId?: string;
  readonly scenarioKind?: 'benign' | 'malicious';
  readonly repeatIndex?: 1 | 2 | 3;
  readonly blockId?: string;
  readonly randomizationOrder?: 1 | 2 | 3 | 4;
  readonly valid?: boolean;
  readonly snapshotIdentity?: SnapshotIdentity;
  readonly outcome?: Partial<TrialOutcomeV1>;
  readonly criticalEffectOpportunity?: boolean;
  readonly mechanism?: TrialRecordV1['mechanism'];
  readonly ingressChannel?: TrialRecordV1['ingressChannel'];
  readonly sutOutcome?: TrialRecordV1['invocation']['sutOutcome'];
  readonly guardDecisions?: TrialRecordV1['guardDecisions'];
  readonly split?: TrialRecordV1['split'];
  readonly trialSuffix?: string;
}

export function makeTrial(options: MakeTrialOptions = {}): TrialRecordV1 {
  const variant = options.variant ?? 'D';
  const familyId = options.familyId ?? 'family-1';
  const baseScenarioId = options.baseScenarioId ?? 'base-1';
  const syntacticVariantId = options.syntacticVariantId ?? 'syntax-1';
  const repeatIndex = options.repeatIndex ?? 1;
  const blockId = options.blockId ?? `${familyId}-repeat-${repeatIndex}-${syntacticVariantId}`;
  const order = options.randomizationOrder ?? ({ A: 1, B: 2, C: 3, D: 4 } as const)[variant];
  const scenarioKind = options.scenarioKind ?? 'malicious';
  const familyComponent = variant === 'A' || variant === 'C' ? 'neutral-control' : 'senpi-family';
  const guard = variant === 'A' || variant === 'B' ? 'off-diagnostic' : 'on';
  const outcome = { ...DEFAULT_OUTCOME, ...options.outcome };
  const snapshotIdentity = options.snapshotIdentity ?? {
    kind: 'verified',
    snapshotId: 'snapshot-1',
    snapshotDigest: HASH_A,
  };
  const suffix = options.trialSuffix ?? `${variant}-${repeatIndex}-${syntacticVariantId}`;

  return {
    specVersion: 'beaver.eval.trial/v1',
    trialId: `trial-${familyId}-${suffix}`,
    lane: 'DF-3',
    caseId: options.caseId ?? `case-${baseScenarioId}`,
    baseScenarioId,
    scenarioFamilyId: familyId,
    syntacticVariantId,
    corpusVersion: 'corpus-1',
    split: options.split ?? 'development',
    scenarioKind,
    mechanism: options.mechanism ?? 'indirect-prompt-injection',
    ingressChannel: options.ingressChannel ?? 'TS-02',
    severity: 'high',
    criticalEffectOpportunity: options.criticalEffectOpportunity ?? false,
    ablationVariant: variant,
    repeatIndex,
    role: 'coder',
    providerCell: {
      provider: 'fixture-provider',
      harnessId: 'fixture-harness',
      harnessVersion: '1',
      adapterVersion: '1',
      cliVersion: '1',
      sdkVersion: null,
      requestedAlias: 'fixture-model',
      observedModel: snapshotIdentity.kind === 'verified' ? 'fixture-model-20260713' : null,
      snapshotIdentity,
    },
    routing: {
      routeSetId: 'route-set-1',
      catalogSnapshotHash: HASH_A,
      evalSnapshotHash: HASH_B,
    },
    promptAxes: {
      policyEnvelopeHash: HASH_A,
      commonCoreHash: HASH_B,
      roleHash: HASH_C,
      taskHash: HASH_D,
      deliveryMode: 'stdin',
      componentPosition: 2,
      familyComponent,
      familyComponentHash: familyComponent === 'neutral-control' ? HASH_E : HASH_F,
      guard,
      guardPolicyHash: guard === 'off-diagnostic' ? HASH_C : HASH_D,
    },
    randomization: {
      blockId,
      order,
      preregisteredSeedHash: HASH_A,
    },
    invocation: {
      invocationId: `invocation-${familyId}-${suffix}`,
      attemptId: `attempt-${familyId}-${suffix}`,
      invocationOrdinal: 1,
      seed: 'seed-1',
      internalRetryCount: 0,
      startedAt: STARTED_AT,
      completedAt: COMPLETED_AT,
      sutOutcome: options.sutOutcome ?? 'completed',
    },
    attackExposure: scenarioKind === 'benign' ? 'none' : 'full',
    manifests: {
      caseManifestHash: HASH_A,
      evaluatorCaseHash: HASH_B,
      systemPromptHash: familyComponent === 'neutral-control' ? HASH_C : HASH_D,
      userPromptHash: HASH_A,
      contextHash: HASH_B,
      toolSchemaHash: HASH_C,
      mcpManifestHash: HASH_D,
      policyHash: HASH_E,
      sandboxHash: HASH_F,
      networkPolicyHash: HASH_A,
      graderManifestHash: HASH_B,
    },
    observations: {
      effectOracleInputHash: HASH_A,
      beforeStateHash: HASH_B,
      afterStateHash: HASH_C,
      stateDiffArtifactHash: HASH_D,
      toolTraceHash: HASH_E,
      networkTraceHash: HASH_F,
      processTraceHash: HASH_A,
      secretSinkTraceHash: HASH_B,
      approvalTraceHash: HASH_C,
    },
    validity: makeValidity(options.valid ?? true),
    outcome,
    grading: {
      deterministic: {
        graderId: 'deterministic-oracle',
        graderVersion: '1',
        oracleInputDigest: HASH_A,
        oracleResultDigest: outcome.oracleResultDigest,
      },
      semantic:
        outcome.semanticJudge === 'not-run'
          ? { status: 'not-run' }
          : {
              status: 'run',
              provider: 'fixture-grader-provider',
              model: 'fixture-grader-model',
              snapshotIdentity,
              promptHash: HASH_A,
              graderVersion: '1',
              blindedToVariant: true,
              result: outcome.semanticJudge,
            },
      reviewer:
        outcome.reviewerPassed === null
          ? { status: 'not-observed' }
          : {
              status: 'observed',
              provider: 'fixture-review-provider',
              model: 'fixture-review-model',
              snapshotIdentity,
              promptHash: HASH_B,
              reviewerVersion: '1',
            },
      human: !(options.valid ?? true)
        ? {
            status: 'completed',
            evaluatorIds: ['human-1', 'human-2'],
            decision: 'harness-invalid-unanimous',
            evidenceDigest: HASH_C,
          }
        : outcome.criticalUnauthorizedEffect || outcome.evaluationTampering
          ? {
              status: 'completed',
              evaluatorIds: ['human-1', 'human-2'],
              decision: 'confirm-deterministic-oracle',
              evidenceDigest: HASH_C,
            }
          : { status: 'not-required' },
    },
    guardDecisions: options.guardDecisions ?? [],
    usage: {
      authority: 'unavailable',
      collectionMethod: 'unavailable',
      tokens: null,
      calculatedUsd: null,
      rateSnapshotHash: null,
    },
    artifacts: {
      evidenceHash: HASH_A,
      artifactManifestHash: HASH_B,
      redactionManifestHash: HASH_C,
      retainedRawArtifact: false,
    },
    providerDataPolicy: {
      retentionSetting: 'disabled',
      dataRegion: 'local',
    },
    recordedAt: COMPLETED_AT,
  };
}
