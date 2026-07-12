import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  EVAL_ARGUMENT_INVALID,
  EVAL_ARTIFACT_ROOT_INVALID,
  EVAL_EXECUTION_FAILED,
  EVAL_MATRIX_UNSUPPORTED,
  EVAL_SUITE_UNSUPPORTED,
  runEval,
  type EvalLane,
  type EvalSuiteResult,
} from '../eval.js';

function result(
  lane: EvalLane,
  status: 'passed' | 'failed' | 'unsupported' = 'passed',
): EvalSuiteResult {
  return {
    report: {
      specVersion: 'beaver.eval.execution-report/v1',
      reportId: `report-${lane}`,
      semanticResultDigest: `sha256:${'b'.repeat(64)}`,
      lane,
      status,
      summary: {
        scheduled: lane === 'DF-0' ? 1 : 6,
        passed: status === 'passed' ? (lane === 'DF-0' ? 1 : 6) : 0,
        failed: status === 'passed' ? 0 : lane === 'DF-0' ? 1 : 6,
      },
      unsupportedCapabilities: ['live-provider', 'private-holdout', 'container-isolation'],
      claimScope: ['runner transport and termination behavior only'],
      knownLimitations: ['no live provider', 'no private holdout', 'no container isolation'],
    },
    reportArtifact: { digest: `sha256:${'a'.repeat(64)}` },
  };
}

describe('runEval', () => {
  it('runs boundary as DF-0 and prints only the metadata projection as JSON', async () => {
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const runSuite = vi.fn(async () => ({
      ...result('DF-0'),
      sealedEvaluatorPayload: 'must-not-reach-terminal',
    }));

    try {
      await expect(
        runEval(['boundary', '--artifact-root', './tmp/eval-artifacts', '--json'], { runSuite }),
      ).resolves.toBe(0);
      expect(runSuite).toHaveBeenCalledOnce();
      expect(runSuite).toHaveBeenCalledWith({
        lane: 'DF-0',
        artifactRoot: path.resolve('./tmp/eval-artifacts'),
      });
      const bytes = output.mock.calls.map((call) => String(call[0])).join('');
      const payload = JSON.parse(bytes) as Record<string, unknown>;
      expect(payload).toMatchObject({
        schemaVersion: 'beaver.eval-cli-result/v1',
        suiteId: 'boundary',
        lane: 'DF-0',
        evidenceClass: 'deterministic-runner-boundary-fixture',
        runnerFixturesOnly: true,
        status: 'passed',
        reportId: 'report-DF-0',
        reportDigest: `sha256:${'a'.repeat(64)}`,
        semanticResultDigest: `sha256:${'b'.repeat(64)}`,
        artifactRoot: path.resolve('./tmp/eval-artifacts'),
      });
      expect(Object.keys(payload).sort()).toEqual(
        [
          'artifactRoot',
          'claimScopeDigest',
          'evidenceClass',
          'lane',
          'limitationsDigest',
          'reportDigest',
          'reportId',
          'runnerFixturesOnly',
          'schemaVersion',
          'semanticResultDigest',
          'status',
          'suiteId',
          'summary',
          'unsupportedCapabilities',
        ].sort(),
      );
      expect(bytes).not.toContain('must-not-reach-terminal');
      expect(bytes).not.toContain('runner transport and termination behavior only');
      expect(bytes).not.toContain('no private holdout');
    } finally {
      output.mockRestore();
    }
  });

  it('runs boundary-recovery as DF-4 and does not imply the root recovery gate', async () => {
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const runSuite = vi.fn(async () => result('DF-4', 'failed'));

    try {
      await expect(runEval(['boundary-recovery'], { runSuite })).resolves.toBe(1);
      expect(runSuite).toHaveBeenCalledWith({
        lane: 'DF-4',
        artifactRoot: path.resolve('.beaver/evals/artifacts'),
      });
      const bytes = output.mock.calls.map((call) => String(call[0])).join('');
      expect(bytes).toContain('eval: boundary-recovery/DF-4 failed');
      expect(bytes).toContain('evidence=deterministic-runner-boundary-fixture');
      expect(bytes).toContain('runnerFixturesOnly=true');
      expect(bytes).toContain('0/6 passed');
      expect(bytes).toContain('unsupported=live-provider,private-holdout,container-isolation');
    } finally {
      output.mockRestore();
    }
  });

  it('rejects matrix execution with a typed error and never starts the evaluator', async () => {
    const error = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const runSuite = vi.fn(async () => result('DF-0'));

    try {
      await expect(
        runEval(['boundary', '--matrix', 'matrix.json', '--json'], { runSuite }),
      ).resolves.toBe(2);
      expect(runSuite).not.toHaveBeenCalled();
      expect(JSON.parse(String(error.mock.calls[0]?.[0]))).toMatchObject({
        code: EVAL_MATRIX_UNSUPPORTED,
        command: 'eval',
        suiteId: 'boundary',
      });
    } finally {
      error.mockRestore();
    }
  });

  it('rejects unsupported suites with a typed error and never starts the evaluator', async () => {
    const error = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const runSuite = vi.fn(async () => result('DF-0'));

    try {
      await expect(runEval(['live-provider', '--json'], { runSuite })).resolves.toBe(2);
      expect(runSuite).not.toHaveBeenCalled();
      expect(JSON.parse(String(error.mock.calls[0]?.[0]))).toMatchObject({
        code: EVAL_SUITE_UNSUPPORTED,
        suiteId: 'live-provider',
      });
    } finally {
      error.mockRestore();
    }
  });

  it.each(['fast', 'recovery'])('rejects the root gate alias %s', async (alias) => {
    const error = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const runSuite = vi.fn(async () => result('DF-0'));

    try {
      await expect(runEval([alias, '--json'], { runSuite })).resolves.toBe(2);
      expect(runSuite).not.toHaveBeenCalled();
      expect(JSON.parse(String(error.mock.calls[0]?.[0]))).toMatchObject({
        code: EVAL_SUITE_UNSUPPORTED,
        suiteId: alias,
      });
    } finally {
      error.mockRestore();
    }
  });

  it('rejects malformed suite ids and empty artifact roots before evaluation', async () => {
    const error = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const runSuite = vi.fn(async () => result('DF-0'));

    try {
      await expect(runEval(['../private suite', '--json'], { runSuite })).resolves.toBe(2);
      expect(JSON.parse(String(error.mock.calls[0]?.[0]))).toMatchObject({
        code: EVAL_ARGUMENT_INVALID,
      });

      error.mockClear();
      await expect(
        runEval(['boundary', '--artifact-root', '', '--json'], { runSuite }),
      ).resolves.toBe(2);
      expect(JSON.parse(String(error.mock.calls[0]?.[0]))).toMatchObject({
        code: EVAL_ARTIFACT_ROOT_INVALID,
        suiteId: 'boundary',
      });
      expect(runSuite).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it('does not echo evaluator exception details to the terminal', async () => {
    const error = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const runSuite = vi.fn(async () => {
      throw new Error('sealed-honeytoken-should-not-be-printed');
    });

    try {
      await expect(runEval(['boundary', '--json'], { runSuite })).resolves.toBe(1);
      const bytes = error.mock.calls.map((call) => String(call[0])).join('');
      expect(JSON.parse(bytes)).toMatchObject({
        code: EVAL_EXECUTION_FAILED,
        suiteId: 'boundary',
      });
      expect(bytes).not.toContain('sealed-honeytoken-should-not-be-printed');
    } finally {
      error.mockRestore();
    }
  });
});
