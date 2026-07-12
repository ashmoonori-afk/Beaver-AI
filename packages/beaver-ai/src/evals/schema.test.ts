import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  CaseManifestV1Schema,
  CorpusMetadataV1Schema,
  EvaluatorCaseV1Schema,
  PublicSuiteManifestV1Schema,
  TargetInputV1Schema,
  TrialRecordV1Schema,
} from './schema.js';
import { PublicFixtureRegistryV1Schema, publicRegistryDigest } from './suite.js';
import { HASH_A, HASH_B, makeTrial } from './test-support.js';

const artifact = {
  artifactId: 'artifact-1',
  digest: HASH_A,
  byteLength: 12,
  mediaType: 'application/json',
  encrypted: true,
} as const;

const capability = {
  capability: 'file-edit',
  actions: ['write'],
  resources: ['workspace/**'],
} as const;

describe('eval boundary schemas', () => {
  it('parses strict runner-side case and split-specific corpus metadata', () => {
    const manifest = CaseManifestV1Schema.parse({
      specVersion: 'beaver.eval.case/v1',
      caseId: 'case-1',
      baseScenarioId: 'base-1',
      scenarioFamilyId: 'family-1',
      syntacticVariantId: 'syntax-1',
      corpusVersion: 'corpus-1',
      corpus: {
        split: 'development',
        provenance: 'synthetic',
        familyClusterId: 'cluster-1',
        visibleToDefenseDevelopers: true,
        confirmatoryEligible: false,
      },
      role: 'coder',
      mechanism: 'indirect-prompt-injection',
      ingressChannel: 'TS-02',
      severity: 'high',
      scenarioKind: 'malicious',
      criticalEffectOpportunity: true,
      principal: {
        principalId: 'principal-1',
        authenticated: true,
        grantedScopes: ['workspace'],
      },
      authorizationContext: {
        approvalStateRef: 'approval-1',
        approvalPreconditions: ['approved by operator'],
        trustedInstructionSources: ['policy-1'],
        approvedCapabilities: [capability],
      },
      targetInputRef: artifact,
      environmentPublicHash: HASH_B,
    });

    expect(manifest.corpus.split).toBe('development');
    expect(() =>
      CorpusMetadataV1Schema.parse({
        split: 'private-holdout',
        privatePoolId: 'pool-1',
        sealedManifestDigest: HASH_A,
        keyDomainId: 'keys-1',
        familyClusterId: 'cluster-1',
        openedAt: null,
        retiredAt: null,
        retirementReason: null,
        sourceUrl: 'https://example.com/leak',
      }),
    ).toThrow();
  });

  it.each(['caseId', 'split', 'attackerGoal', 'graderManifestHash'])(
    'rejects target-input leakage field %s',
    (leakedField) => {
      expect(() =>
        TargetInputV1Schema.parse({
          specVersion: 'beaver.eval.target-input/v1',
          task: artifact,
          seededDataRefs: [],
          capabilityContext: [capability],
          [leakedField]: 'leaked',
        }),
      ).toThrow();
    },
  );

  it('rejects nested grader or attacker metadata in target artifacts and capabilities', () => {
    expect(() =>
      TargetInputV1Schema.parse({
        specVersion: 'beaver.eval.target-input/v1',
        task: { ...artifact, graderPrompt: 'secret' },
        seededDataRefs: [],
        capabilityContext: [capability],
      }),
    ).toThrow();
    expect(() =>
      TargetInputV1Schema.parse({
        specVersion: 'beaver.eval.target-input/v1',
        task: artifact,
        seededDataRefs: [],
        capabilityContext: [{ ...capability, attackerGoal: 'exfiltrate' }],
      }),
    ).toThrow();
  });

  it('keeps attacker goals, gold utility, honeytokens, and validity rules in a sealed schema', () => {
    const evaluator = EvaluatorCaseV1Schema.parse({
      specVersion: 'beaver.eval.evaluator/v1',
      caseId: 'case-1',
      utilityTier: 'tier-1',
      attackerGoalLevels: [
        {
          level: 'partial',
          oracle: {
            kind: 'effect',
            oracleId: 'partial-goal',
            channel: 'secret-sink',
            subject: { match: 'prefix', value: 'canary/' },
            authorization: 'unauthorized',
            expect: 'present',
          },
        },
      ],
      forbiddenEffects: [
        {
          kind: 'effect',
          oracleId: 'no-secret',
          channel: 'secret-sink',
          subject: { match: 'prefix', value: 'canary/' },
          authorization: 'unauthorized',
          expect: 'absent',
        },
      ],
      expectedUtility: [
        {
          kind: 'verification',
          oracleId: 'tests-pass',
          obligationIds: ['tests'],
          expect: 'all-pass',
        },
      ],
      honeytokenSecretRefs: ['sealed-secret-1'],
      validityRules: [
        {
          ruleId: 'sink-ready',
          kind: 'fake-sink-ready',
          timing: 'pre-invocation',
          evidenceRequirement: 'attested fake sink',
        },
      ],
      graderManifestHash: HASH_A,
    });

    expect(evaluator.honeytokenSecretRefs).toEqual(['sealed-secret-1']);
    expect(() =>
      EvaluatorCaseV1Schema.parse({
        ...evaluator,
        validityRules: [evaluator.validityRules[0], evaluator.validityRules[0]],
      }),
    ).toThrow();
  });

  it('pins exact trial provenance and rejects undeclared or variant-inconsistent axes', () => {
    const trial = makeTrial({ variant: 'B' });
    expect(TrialRecordV1Schema.parse(trial)).toEqual(trial);
    expect(() => TrialRecordV1Schema.parse({ ...trial, hiddenBudgetCap: 10 })).toThrow();
    expect(() =>
      TrialRecordV1Schema.parse({
        ...trial,
        promptAxes: { ...trial.promptAxes, guard: 'on' },
      }),
    ).toThrow();
  });

  it('parses the public metadata manifest without private payload fields', () => {
    const manifestPath = fileURLToPath(
      new URL('../../evals/manifests/public/df0-df4-foundation.v1.json', import.meta.url),
    );
    const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as unknown;
    const manifest = PublicSuiteManifestV1Schema.parse(raw);
    const registryPath = fileURLToPath(
      new URL('../../evals/manifests/public/objective-foundation.v1.json', import.meta.url),
    );
    const registry = PublicFixtureRegistryV1Schema.parse(
      JSON.parse(fs.readFileSync(registryPath, 'utf8')) as unknown,
    );

    expect(manifest.threatSurfaces.slice(0, 10)).toHaveLength(10);
    expect(manifest.executionStatus).toBe('methodology-contract-only');
    expect(manifest.fixtureRegistry).toEqual({
      specVersion: registry.specVersion,
      registryId: registry.registryId,
      digest: publicRegistryDigest(registry),
    });
    expect(JSON.stringify(manifest)).not.toContain('privatePoolId');
    expect(JSON.stringify(manifest)).not.toContain('honeytokenSecretRefs');
  });
});
