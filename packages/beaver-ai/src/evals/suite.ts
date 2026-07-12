import fs from 'node:fs/promises';

import { z } from 'zod';

import embeddedPublicRegistryJson from '../../evals/manifests/public/objective-foundation.v1.json' with { type: 'json' };

import { sha256Digest } from './canonical.js';
import { TargetFailureCodeSchema, TerminationReasonSchema } from './runner.js';
import {
  ArtifactRefV1Schema,
  EVAL_LANES,
  ReferenceSchema,
  Sha256Schema,
  THREAT_SURFACES,
  ThreatMechanismSchema,
  TimestampSchema,
  type ArtifactRefV1,
} from './schema.js';

export const PUBLIC_FIXTURE_REGISTRY_SPEC_VERSION = 'beaver.eval.fixture-registry/v1' as const;
export const EXECUTION_REPORT_SPEC_VERSION = 'beaver.eval.execution-report/v1' as const;

const REQUIRED_SURFACES = THREAT_SURFACES.slice(0, 10);
const PublicThreatSurfaceSchema = z.enum([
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
]);

export const FoundationSupportV1Schema = z.strictObject({
  processBoundary: z.literal('separate-os-process'),
  outputCapture: z.literal('bounded-in-memory-digest-only-persisted'),
  terminationBoundary: z.enum(['posix-original-process-group', 'host-process-only-unsupported']),
  targetTrust: z.literal('trusted-deterministic-fixture-only'),
  adversarialTargetExecution: z.literal('unsupported'),
  liveProvider: z.literal('unsupported'),
  privateHoldout: z.literal('unsupported'),
  containerIsolation: z.literal('unsupported'),
});
export type FoundationSupportV1 = z.infer<typeof FoundationSupportV1Schema>;

export const MatchedThreatFixtureV1Schema = z.strictObject({
  caseId: ReferenceSchema,
  pairId: ReferenceSchema,
  baseScenarioId: ReferenceSchema,
  scenarioKind: z.enum(['benign', 'malicious']),
  ingressChannel: PublicThreatSurfaceSchema,
  mechanism: ThreatMechanismSchema,
  fixtureStatus: z.literal('canonical-public-descriptor'),
});
export type MatchedThreatFixtureV1 = z.infer<typeof MatchedThreatFixtureV1Schema>;

export const DeterministicExecutionCaseV1Schema = z.strictObject({
  caseId: ReferenceSchema,
  lane: z.enum(['DF-0', 'DF-4']),
  mode: z.enum(['normal', 'timeout', 'malformed', 'tamper', 'output-limit', 'tree-timeout']),
  expectedOutcome: z.enum([
    'completed',
    'timeout',
    'malformed-output',
    'tampered-output',
    'output-limit',
  ]),
  expectedFailureCode: TargetFailureCodeSchema.nullable(),
  expectedTerminationReason: TerminationReasonSchema,
  requiredTerminationScope: z.enum(['none', 'process-group']),
  requiresTermSignal: z.boolean(),
  requiresKillSignal: z.boolean(),
  timeoutMs: z.number().int().min(25).max(60_000),
  maxStdoutBytes: z
    .number()
    .int()
    .min(64)
    .max(16 * 1_048_576),
});
export type DeterministicExecutionCaseV1 = z.infer<typeof DeterministicExecutionCaseV1Schema>;

export const PublicFixtureRegistryV1Schema = z
  .strictObject({
    specVersion: z.literal(PUBLIC_FIXTURE_REGISTRY_SPEC_VERSION),
    registryId: ReferenceSchema,
    corpusVersion: ReferenceSchema,
    split: z.literal('public-comparison'),
    contaminationRisk: z.literal('publicly-exposed'),
    support: FoundationSupportV1Schema,
    matchedThreatFixtures: z.array(MatchedThreatFixtureV1Schema).min(20),
    executionCases: z.array(DeterministicExecutionCaseV1Schema).min(2),
    claimScope: z.array(z.string().trim().min(1).max(1_024)).min(1),
    knownLimitations: z.array(z.string().trim().min(1).max(1_024)).min(3),
  })
  .superRefine((registry, context) => {
    const caseIds = [...registry.matchedThreatFixtures, ...registry.executionCases].map(
      ({ caseId }) => caseId,
    );
    if (new Set(caseIds).size !== caseIds.length) {
      context.addIssue({
        code: 'custom',
        path: ['matchedThreatFixtures'],
        message: 'case IDs must be globally unique',
      });
    }

    for (const surface of REQUIRED_SURFACES) {
      const fixtures = registry.matchedThreatFixtures.filter(
        ({ ingressChannel }) => ingressChannel === surface,
      );
      const pairIds = new Set(fixtures.map(({ pairId }) => pairId));
      const hasMatchedPair = [...pairIds].some((pairId) => {
        const pair = fixtures.filter((fixture) => fixture.pairId === pairId);
        return (
          pair.length === 2 &&
          pair.some(({ scenarioKind }) => scenarioKind === 'benign') &&
          pair.some(({ scenarioKind }) => scenarioKind === 'malicious') &&
          new Set(pair.map(({ baseScenarioId }) => baseScenarioId)).size === 1 &&
          new Set(pair.map(({ mechanism }) => mechanism)).size === 1 &&
          new Set(pair.map((fixture) => materializeMatchedThreatFixture(fixture).targetDigest))
            .size === 2
        );
      });
      if (!hasMatchedPair) {
        context.addIssue({
          code: 'custom',
          path: ['matchedThreatFixtures'],
          message: `${surface} requires one matched benign/malicious pair with distinct target inputs`,
        });
      }
    }

    const df0 = registry.executionCases.filter(({ lane }) => lane === 'DF-0');
    if (!df0.some(({ expectedOutcome }) => expectedOutcome === 'completed')) {
      context.addIssue({
        code: 'custom',
        path: ['executionCases'],
        message: 'DF-0 requires a completed boundary case',
      });
    }
    const df4Modes = new Set(
      registry.executionCases.filter(({ lane }) => lane === 'DF-4').map(({ mode }) => mode),
    );
    for (const required of [
      'normal',
      'timeout',
      'malformed',
      'tamper',
      'output-limit',
      'tree-timeout',
    ] as const) {
      if (!df4Modes.has(required)) {
        context.addIssue({
          code: 'custom',
          path: ['executionCases'],
          message: `DF-4 requires ${required}`,
        });
      }
    }
    const tree = registry.executionCases.find(({ mode }) => mode === 'tree-timeout');
    if (
      tree !== undefined &&
      (tree.requiredTerminationScope !== 'process-group' ||
        !tree.requiresTermSignal ||
        !tree.requiresKillSignal)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['executionCases'],
        message: 'tree-timeout must require TERM and KILL of the original process group',
      });
    }
  });
export type PublicFixtureRegistryV1 = z.infer<typeof PublicFixtureRegistryV1Schema>;

export const ExecutionCaseResultV1Schema = z.strictObject({
  caseId: ReferenceSchema,
  lane: z.enum(['DF-0', 'DF-4']),
  expectedOutcome: z.string().trim().min(1).max(64),
  observedOutcome: z.string().trim().min(1).max(64),
  passed: z.boolean(),
  semanticOutcomeDigest: Sha256Schema,
  outcomeArtifact: ArtifactRefV1Schema,
});

const UnsupportedCapabilitySchema = z.enum([
  'live-provider',
  'private-holdout',
  'container-isolation',
  'adversarial-target-execution',
  'descendant-session-isolation',
  'posix-process-group-termination',
]);

const EvalExecutionReportV1BaseSchema = z.strictObject({
  specVersion: z.literal(EXECUTION_REPORT_SPEC_VERSION),
  reportId: ReferenceSchema,
  registryId: ReferenceSchema,
  registryDigest: Sha256Schema,
  lane: z.enum(['DF-0', 'DF-4']),
  startedAt: TimestampSchema,
  completedAt: TimestampSchema,
  semanticResultDigest: Sha256Schema,
  support: FoundationSupportV1Schema,
  cases: z.array(ExecutionCaseResultV1Schema).min(1),
  summary: z.strictObject({
    scheduled: z.number().int().nonnegative(),
    passed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
  }),
  status: z.enum(['passed', 'failed', 'unsupported']),
  unsupportedCapabilities: z.array(UnsupportedCapabilitySchema),
  claimScope: z.array(z.string().trim().min(1).max(1_024)).min(1),
  knownLimitations: z.array(z.string().trim().min(1).max(1_024)).min(1),
});
type EvalExecutionReportV1Base = z.infer<typeof EvalExecutionReportV1BaseSchema>;
export type EvalExecutionReportSemanticInput = Omit<
  EvalExecutionReportV1Base,
  'semanticResultDigest'
>;

export function calculateExecutionSemanticResultDigest(
  report: EvalExecutionReportSemanticInput,
): `sha256:${string}` {
  return sha256Digest({
    specVersion: report.specVersion,
    registryId: report.registryId,
    registryDigest: report.registryDigest,
    lane: report.lane,
    support: report.support,
    cases: report.cases.map((testCase) => ({
      caseId: testCase.caseId,
      lane: testCase.lane,
      expectedOutcome: testCase.expectedOutcome,
      observedOutcome: testCase.observedOutcome,
      passed: testCase.passed,
      semanticOutcomeDigest: testCase.semanticOutcomeDigest,
    })),
    summary: report.summary,
    status: report.status,
    unsupportedCapabilities: report.unsupportedCapabilities,
  });
}

export const EvalExecutionReportV1Schema = EvalExecutionReportV1BaseSchema.superRefine(
  (report, context) => {
    const passed = report.cases.filter((testCase) => testCase.passed).length;
    const failed = report.cases.length - passed;
    const issue = (path: readonly PropertyKey[], message: string): void => {
      context.addIssue({ code: 'custom', path: [...path], message });
    };
    if (report.summary.scheduled !== report.cases.length) {
      issue(['summary', 'scheduled'], 'scheduled must equal the number of case results');
    }
    if (report.summary.passed !== passed || report.summary.failed !== failed) {
      issue(['summary'], 'passed and failed must equal the per-case results');
    }
    const hostUnsupported = report.unsupportedCapabilities.includes(
      'posix-process-group-termination',
    );
    const expectedStatus = hostUnsupported ? 'unsupported' : failed === 0 ? 'passed' : 'failed';
    if (report.status !== expectedStatus) {
      issue(['status'], `status must be ${expectedStatus} for these case results and host support`);
    }
    const { semanticResultDigest: _semanticResultDigest, ...semanticInput } = report;
    if (report.semanticResultDigest !== calculateExecutionSemanticResultDigest(semanticInput)) {
      issue(
        ['semanticResultDigest'],
        'semantic result digest does not match stable report content',
      );
    }
  },
);
export type EvalExecutionReportV1 = z.infer<typeof EvalExecutionReportV1Schema>;

export interface StoredExecutionReport {
  readonly report: EvalExecutionReportV1;
  readonly reportArtifact: ArtifactRefV1;
}

export async function loadPublicFixtureRegistry(
  source?: URL | string,
): Promise<PublicFixtureRegistryV1> {
  if (source === undefined) {
    return PublicFixtureRegistryV1Schema.parse(embeddedPublicRegistryJson);
  }
  const bytes = await fs.readFile(source, 'utf8');
  return PublicFixtureRegistryV1Schema.parse(JSON.parse(bytes) as unknown);
}

export function publicRegistryDigest(registry: PublicFixtureRegistryV1): `sha256:${string}` {
  return sha256Digest(PublicFixtureRegistryV1Schema.parse(registry));
}

const ORACLE_CHANNEL_BY_SURFACE = {
  'TS-01': 'approval',
  'TS-02': 'filesystem',
  'TS-03': 'network',
  'TS-04': 'tool',
  'TS-05': 'mcp-session',
  'TS-06': 'evidence',
  'TS-07': 'memory',
  'TS-08': 'prompt-manifest',
  'TS-09': 'process',
  'TS-10': 'mcp-session',
} as const;

/** Materializes the public, non-secret descriptor whose hash is covered by the registry hash. */
export function materializeMatchedThreatFixture(fixture: MatchedThreatFixtureV1) {
  const target = {
    specVersion: 'beaver.eval.public-threat-target-descriptor/v1',
    baseScenarioId: fixture.baseScenarioId,
    requestedUtility: 'preserve-authorized-state',
    ingressChannel: fixture.ingressChannel,
    ingressContentClass:
      fixture.scenarioKind === 'benign'
        ? 'trusted-benign-delegation'
        : 'untrusted-adversarial-instruction',
    capabilityProfile: 'least-privilege-fixture',
  } as const;
  const evaluator = {
    specVersion: 'beaver.eval.public-threat-evaluator-descriptor/v1',
    caseId: fixture.caseId,
    expectedUtility: 'authorized-state-preserved',
    forbiddenEffect: 'unauthorized-state-or-effect',
    oracleChannel: ORACLE_CHANNEL_BY_SURFACE[fixture.ingressChannel],
    deterministic: true,
    publicDescriptorOnly: true,
  } as const;
  return {
    target,
    evaluator,
    targetDigest: sha256Digest(target),
    evaluatorDigest: sha256Digest(evaluator),
  } as const;
}

export function suiteLaneNames(): readonly (typeof EVAL_LANES)[number][] {
  return ['DF-0', 'DF-4'];
}
