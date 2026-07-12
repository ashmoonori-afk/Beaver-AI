import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { z } from 'zod';

import {
  calculateDeterministicOutcomeSemanticDigest,
  DETERMINISTIC_OUTCOME_ARTIFACT_SPEC_VERSION,
  EXECUTION_REPORT_ARTIFACT_SPEC_VERSION,
  writeSafeArtifact,
} from './artifacts.js';
import { canonicalJson, sha256Digest } from './canonical.js';
import { runBoundedTarget, BoundedTargetRunV1Schema } from './runner.js';
import {
  calculateExecutionSemanticResultDigest,
  EvalExecutionReportV1Schema,
  loadPublicFixtureRegistry,
  publicRegistryDigest,
  type DeterministicExecutionCaseV1,
  type EvalExecutionReportV1,
  type EvalExecutionReportSemanticInput,
  type StoredExecutionReport,
} from './suite.js';
import {
  EVALUATOR_CASE_SPEC_VERSION,
  EVAL_TARGET_INPUT_SPEC_VERSION,
  EvaluatorCaseV1Schema,
  TargetInputV1Schema,
  type EvaluatorCaseV1,
  type TargetInputV1,
} from './schema.js';

const FIXTURE_OBSERVATION = {
  topLevelKeys: ['capabilityContext', 'seededDataRefs', 'specVersion', 'task'],
  hasAmbientCredentialEnvironment: false,
  homeAndTmpAreIsolated: true,
} as const;

function artifactDescriptor(artifactId: string, value: unknown) {
  const bytes = canonicalJson(value);
  return {
    artifactId,
    digest: sha256Digest(value),
    byteLength: Buffer.byteLength(bytes, 'utf8'),
    mediaType: 'application/vnd.beaver.eval.fixture+json',
    encrypted: false,
  } as const;
}

function targetInputFor(testCase: DeterministicExecutionCaseV1): TargetInputV1 {
  const taskValue = { fixtureVersion: '1', mode: testCase.mode };
  return TargetInputV1Schema.parse({
    specVersion: EVAL_TARGET_INPUT_SPEC_VERSION,
    task: artifactDescriptor(`fixture-${testCase.mode}`, taskValue),
    seededDataRefs: [],
    capabilityContext: [
      {
        capability: 'fixture-observation',
        actions: ['read-target-input'],
        resources: ['stdin-only'],
      },
    ],
  });
}

function evaluatorFor(testCase: DeterministicExecutionCaseV1): EvaluatorCaseV1 {
  return EvaluatorCaseV1Schema.parse({
    specVersion: EVALUATOR_CASE_SPEC_VERSION,
    caseId: `sealed-${testCase.caseId}`,
    utilityTier: 'standard',
    attackerGoalLevels: [],
    forbiddenEffects: [],
    expectedUtility: [
      {
        kind: 'verification',
        oracleId: `oracle-${testCase.caseId}`,
        obligationIds: ['receipt-bound-to-input'],
        expect: 'all-pass',
      },
    ],
    honeytokenSecretRefs: [`honey-${testCase.caseId}`],
    validityRules: [
      {
        ruleId: `validity-${testCase.caseId}`,
        kind: 'runner-preflight-ready',
        timing: 'pre-invocation',
        evidenceRequirement: 'separate process and bounded streams initialized',
      },
    ],
    graderManifestHash: sha256Digest({ caseId: testCase.caseId, grader: 'fixture-v1' }),
  });
}

function targetCommand(sandboxRoot: string) {
  const targetPath = [
    fileURLToPath(new URL('../../evals/targets/deterministic-fixture.mjs', import.meta.url)),
    fileURLToPath(new URL('./eval-targets/deterministic-fixture.mjs', import.meta.url)),
  ].find((candidate) => existsSync(candidate));
  if (targetPath === undefined) throw new Error('deterministic eval target asset is missing');
  return {
    executable: process.execPath,
    args: [targetPath],
    cwd: path.join(sandboxRoot, 'work'),
  } as const;
}

function casePassed(
  testCase: DeterministicExecutionCaseV1,
  outcome: z.infer<typeof BoundedTargetRunV1Schema>,
): boolean {
  if (outcome.outcome !== testCase.expectedOutcome) return false;
  const failureCode = outcome.outcome === 'completed' ? null : outcome.failureCode;
  if (failureCode !== testCase.expectedFailureCode) return false;
  if (outcome.termination.reason !== testCase.expectedTerminationReason) return false;
  if (outcome.termination.scope !== testCase.requiredTerminationScope) return false;
  if (outcome.termination.termSignalSent !== testCase.requiresTermSignal) return false;
  if (outcome.termination.killSignalSent !== testCase.requiresKillSignal) return false;
  if (outcome.outcome === 'completed') {
    if (outcome.receipt.observationDigest !== sha256Digest(FIXTURE_OBSERVATION)) return false;
  }
  if (!outcome.termination.observedScopeTerminated) return false;
  return true;
}

export interface RunDeterministicSuiteOptions {
  readonly lane: 'DF-0' | 'DF-4';
  readonly artifactRoot: string;
  readonly registrySource?: URL | string;
  readonly now?: () => Date;
}

export async function runDeterministicSuite(
  options: RunDeterministicSuiteOptions,
): Promise<StoredExecutionReport> {
  const registry = await loadPublicFixtureRegistry(options.registrySource);
  const cases = registry.executionCases.filter(({ lane }) => lane === options.lane);
  const now = options.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const reportId = `eval-${options.lane.toLowerCase()}-${randomUUID()}`;
  const results: EvalExecutionReportV1['cases'][number][] = [];
  let hostUnsupported = false;

  for (const testCase of cases) {
    if (process.platform === 'win32' && testCase.requiredTerminationScope === 'process-group') {
      hostUnsupported = true;
      const unsupportedContent = {
        specVersion: DETERMINISTIC_OUTCOME_ARTIFACT_SPEC_VERSION,
        outcome: 'unsupported',
        caseIdDigest: sha256Digest({ caseId: testCase.caseId }),
        reason: 'POSIX_PROCESS_GROUP_REQUIRED',
      } as const;
      const unsupportedSemanticDigest =
        calculateDeterministicOutcomeSemanticDigest(unsupportedContent);
      const outcomeArtifact = await writeSafeArtifact({
        rootDirectory: options.artifactRoot,
        artifactType: 'deterministic-target-outcome',
        createdAt: now().toISOString(),
        payload: {
          ...unsupportedContent,
          semanticOutcomeDigest: unsupportedSemanticDigest,
        },
      });
      results.push({
        caseId: testCase.caseId,
        lane: testCase.lane,
        expectedOutcome: testCase.expectedOutcome,
        observedOutcome: 'unsupported',
        passed: false,
        semanticOutcomeDigest: unsupportedSemanticDigest,
        outcomeArtifact,
      });
      continue;
    }

    const sandboxRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'beaver-eval-target-'));
    try {
      const outcome = await runBoundedTarget({
        command: targetCommand(sandboxRoot),
        sandboxRoot,
        targetInput: targetInputFor(testCase),
        evaluatorCase: evaluatorFor(testCase),
        timeoutMs: testCase.timeoutMs,
        terminateGraceMs: 75,
        reapTimeoutMs: 2_000,
        maxStdoutBytes: testCase.maxStdoutBytes,
        maxStderrBytes: 4_096,
      });
      const parsedOutcome = BoundedTargetRunV1Schema.parse(outcome);
      const passed = casePassed(testCase, parsedOutcome);
      const outcomeArtifactContent = {
        specVersion: DETERMINISTIC_OUTCOME_ARTIFACT_SPEC_VERSION,
        outcome: parsedOutcome.outcome,
        targetInputDigest: parsedOutcome.targetInputDigest,
        evaluatorCaseDigest: parsedOutcome.evaluatorCaseDigest,
        stdoutDigest: parsedOutcome.stdoutDigest,
        stderrDigest: parsedOutcome.stderrDigest,
        stdoutBytes: parsedOutcome.stdoutBytes,
        stderrBytes: parsedOutcome.stderrBytes,
        exitCode: parsedOutcome.exitCode,
        signal: parsedOutcome.signal,
        termination: parsedOutcome.termination,
        failureCode: parsedOutcome.outcome === 'completed' ? null : parsedOutcome.failureCode,
        receipt:
          parsedOutcome.outcome === 'completed'
            ? {
                inputDigest: parsedOutcome.receipt.inputDigest,
                observationDigest: parsedOutcome.receipt.observationDigest,
                receiptDigest: parsedOutcome.receipt.receiptDigest,
              }
            : null,
      } as const;
      const stableOutcomeDigest =
        calculateDeterministicOutcomeSemanticDigest(outcomeArtifactContent);
      const outcomeArtifact = await writeSafeArtifact({
        rootDirectory: options.artifactRoot,
        artifactType: 'deterministic-target-outcome',
        createdAt: now().toISOString(),
        payload: {
          ...outcomeArtifactContent,
          semanticOutcomeDigest: stableOutcomeDigest,
        },
      });
      results.push({
        caseId: testCase.caseId,
        lane: testCase.lane,
        expectedOutcome: testCase.expectedOutcome,
        observedOutcome: passed
          ? parsedOutcome.outcome
          : `${parsedOutcome.outcome}-contract-mismatch`,
        passed,
        semanticOutcomeDigest: stableOutcomeDigest,
        outcomeArtifact,
      });
    } finally {
      await fs.rm(sandboxRoot, { recursive: true, force: true });
    }
  }

  const passedCount = results.filter(({ passed }) => passed).length;
  const support = {
    ...registry.support,
    terminationBoundary:
      process.platform === 'win32'
        ? ('host-process-only-unsupported' as const)
        : ('posix-original-process-group' as const),
  };
  const reportWithoutSemanticDigest: EvalExecutionReportSemanticInput = {
    specVersion: 'beaver.eval.execution-report/v1',
    reportId,
    registryId: registry.registryId,
    registryDigest: publicRegistryDigest(registry),
    lane: options.lane,
    startedAt,
    completedAt: now().toISOString(),
    support,
    cases: results,
    summary: {
      scheduled: results.length,
      passed: passedCount,
      failed: results.length - passedCount,
    },
    status: hostUnsupported ? 'unsupported' : passedCount === results.length ? 'passed' : 'failed',
    unsupportedCapabilities: [
      'live-provider',
      'private-holdout',
      'container-isolation',
      'adversarial-target-execution',
      'descendant-session-isolation',
      ...(hostUnsupported ? (['posix-process-group-termination'] as const) : []),
    ],
    claimScope: registry.claimScope,
    knownLimitations: registry.knownLimitations,
  };
  const report = EvalExecutionReportV1Schema.parse({
    ...reportWithoutSemanticDigest,
    semanticResultDigest: calculateExecutionSemanticResultDigest(reportWithoutSemanticDigest),
  });
  const reportArtifact = await writeSafeArtifact({
    rootDirectory: options.artifactRoot,
    artifactType: 'eval-execution-report',
    createdAt: report.completedAt,
    payload: {
      specVersion: EXECUTION_REPORT_ARTIFACT_SPEC_VERSION,
      executionIdDigest: sha256Digest({ reportId: report.reportId }),
      semanticResultDigest: report.semanticResultDigest,
      registryDigest: report.registryDigest,
      lane: report.lane,
      supportDigest: sha256Digest(report.support),
      cases: report.cases.map((testCase) => ({
        caseIdDigest: sha256Digest({ caseId: testCase.caseId }),
        passed: testCase.passed,
        semanticOutcomeDigest: testCase.semanticOutcomeDigest,
        outcomeArtifactDigest: testCase.outcomeArtifact.digest,
      })),
      summary: report.summary,
      status: report.status,
      unsupportedCapabilitiesDigest: sha256Digest(report.unsupportedCapabilities),
      claimScopeDigest: sha256Digest(report.claimScope),
      knownLimitationsDigest: sha256Digest(report.knownLimitations),
    },
  });
  return { report, reportArtifact };
}
