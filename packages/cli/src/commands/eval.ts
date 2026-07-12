import path from 'node:path';

import { Command, CommanderError } from 'commander';

import { runDeterministicSuite, sha256Digest } from 'beaver-ai';

import { printerr, println } from './_shared.js';

const SUITE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const DEFAULT_ARTIFACT_ROOT = path.join('.beaver', 'evals', 'artifacts');

export const EVAL_ARGUMENT_INVALID = 'EVAL_ARGUMENT_INVALID' as const;
export const EVAL_SUITE_UNSUPPORTED = 'EVAL_SUITE_UNSUPPORTED' as const;
export const EVAL_MATRIX_UNSUPPORTED = 'EVAL_MATRIX_UNSUPPORTED' as const;
export const EVAL_ARTIFACT_ROOT_INVALID = 'EVAL_ARTIFACT_ROOT_INVALID' as const;
export const EVAL_EXECUTION_FAILED = 'EVAL_EXECUTION_FAILED' as const;

export type EvalSuiteId = 'boundary' | 'boundary-recovery';
export type EvalLane = 'DF-0' | 'DF-4';

export interface EvalSuiteResult {
  readonly report: {
    readonly specVersion: string;
    readonly reportId: string;
    readonly semanticResultDigest: string;
    readonly lane: EvalLane;
    readonly status: 'passed' | 'failed' | 'unsupported';
    readonly summary: {
      readonly scheduled: number;
      readonly passed: number;
      readonly failed: number;
    };
    readonly unsupportedCapabilities: readonly string[];
    readonly claimScope: readonly string[];
    readonly knownLimitations: readonly string[];
  };
  readonly reportArtifact: {
    readonly digest: string;
  };
}

export type EvalSuiteRunner = (options: {
  readonly lane: EvalLane;
  readonly artifactRoot: string;
}) => Promise<EvalSuiteResult>;

export interface RunEvalDependencies {
  readonly runSuite?: EvalSuiteRunner;
}

interface EvalErrorOptions {
  readonly json: boolean;
  readonly suiteId?: string;
}

export async function runEval(
  argv: string[],
  dependencies: RunEvalDependencies = {},
): Promise<number> {
  const wantsJson = argv.includes('--json');
  const command = new Command('eval')
    .description('run deterministic runner-boundary fixtures')
    .argument('<suite>', 'boundary or boundary-recovery')
    .option('--artifact-root <path>', 'metadata-safe evaluation artifact directory')
    .option('--matrix [path]', 'unsupported provider/model matrix')
    .option('--json', 'machine-readable metadata output')
    .configureOutput({ writeErr: () => undefined })
    .exitOverride();
  try {
    command.parse(argv, { from: 'user' });
  } catch (error) {
    if (error instanceof CommanderError && error.code === 'commander.helpDisplayed') return 0;
    emitEvalError(
      EVAL_ARGUMENT_INVALID,
      'usage: beaver eval <boundary|boundary-recovery> [--artifact-root <path>] [--json]',
      { json: wantsJson },
    );
    return 2;
  }

  const suiteId = command.args[0];
  const options = command.opts<{
    artifactRoot?: string;
    matrix?: string | boolean;
    json?: boolean;
  }>();
  const json = options.json === true;

  if (!suiteId || !SUITE_ID_PATTERN.test(suiteId)) {
    emitEvalError(EVAL_ARGUMENT_INVALID, '<suite> must be a bounded machine-readable id', {
      json,
    });
    return 2;
  }
  if (options.matrix !== undefined) {
    emitEvalError(
      EVAL_MATRIX_UNSUPPORTED,
      'provider/model matrices are not part of the deterministic foundation evaluator',
      { json, suiteId },
    );
    return 2;
  }
  if (suiteId !== 'boundary' && suiteId !== 'boundary-recovery') {
    emitEvalError(
      EVAL_SUITE_UNSUPPORTED,
      "only runner-fixture suites 'boundary' and 'boundary-recovery' are supported; root eval gates are separate",
      { json, suiteId },
    );
    return 2;
  }

  const artifactRootArgument = options.artifactRoot ?? DEFAULT_ARTIFACT_ROOT;
  if (artifactRootArgument.trim().length === 0 || artifactRootArgument.includes('\0')) {
    emitEvalError(
      EVAL_ARTIFACT_ROOT_INVALID,
      '--artifact-root must be a non-empty filesystem path',
      { json, suiteId },
    );
    return 2;
  }

  let artifactRoot: string;
  try {
    artifactRoot = path.resolve(artifactRootArgument);
  } catch {
    emitEvalError(
      EVAL_ARTIFACT_ROOT_INVALID,
      '--artifact-root could not be resolved as a filesystem path',
      { json, suiteId },
    );
    return 2;
  }

  const lane: EvalLane = suiteId === 'boundary' ? 'DF-0' : 'DF-4';
  try {
    const result = await (dependencies.runSuite ?? runDeterministicSuite)({
      lane,
      artifactRoot,
    });
    const output = projectEvalResult(suiteId, artifactRoot, result);
    println(json ? JSON.stringify(output) : renderEvalResult(output));
    return result.report.status === 'passed' ? 0 : 1;
  } catch {
    emitEvalError(
      EVAL_EXECUTION_FAILED,
      'the deterministic foundation evaluator did not produce an accepted report',
      { json, suiteId },
    );
    return 1;
  }
}

interface EvalResultProjection {
  readonly schemaVersion: 'beaver.eval-cli-result/v1';
  readonly suiteId: EvalSuiteId;
  readonly lane: EvalLane;
  readonly evidenceClass: 'deterministic-runner-boundary-fixture';
  readonly runnerFixturesOnly: true;
  readonly status: 'passed' | 'failed' | 'unsupported';
  readonly summary: {
    readonly scheduled: number;
    readonly passed: number;
    readonly failed: number;
  };
  readonly reportId: string;
  readonly reportDigest: string;
  readonly semanticResultDigest: string;
  readonly artifactRoot: string;
  readonly unsupportedCapabilities: readonly string[];
  readonly claimScopeDigest: `sha256:${string}`;
  readonly limitationsDigest: `sha256:${string}`;
}

function projectEvalResult(
  suiteId: EvalSuiteId,
  artifactRoot: string,
  result: EvalSuiteResult,
): EvalResultProjection {
  return Object.freeze({
    schemaVersion: 'beaver.eval-cli-result/v1',
    suiteId,
    lane: result.report.lane,
    evidenceClass: 'deterministic-runner-boundary-fixture',
    runnerFixturesOnly: true,
    status: result.report.status,
    summary: Object.freeze({ ...result.report.summary }),
    reportId: result.report.reportId,
    reportDigest: result.reportArtifact.digest,
    semanticResultDigest: result.report.semanticResultDigest,
    artifactRoot,
    unsupportedCapabilities: Object.freeze([...result.report.unsupportedCapabilities]),
    claimScopeDigest: sha256Digest(result.report.claimScope),
    limitationsDigest: sha256Digest(result.report.knownLimitations),
  });
}

function renderEvalResult(result: EvalResultProjection): string {
  const unsupported =
    result.unsupportedCapabilities.length === 0 ? 'none' : result.unsupportedCapabilities.join(',');
  return [
    `eval: ${result.suiteId}/${result.lane} ${result.status}`,
    `evidence=${result.evidenceClass}`,
    `runnerFixturesOnly=${String(result.runnerFixturesOnly)}`,
    `${result.summary.passed}/${result.summary.scheduled} passed`,
    `report=${result.reportDigest}`,
    `semantic=${result.semanticResultDigest}`,
    `claimScope=${result.claimScopeDigest}`,
    `limitations=${result.limitationsDigest}`,
    `artifacts=${JSON.stringify(result.artifactRoot)}`,
    `unsupported=${unsupported}`,
  ].join(' · ');
}

function emitEvalError(code: string, message: string, options: EvalErrorOptions): void {
  if (options.json) {
    printerr(
      JSON.stringify({
        schemaVersion: 'beaver.cli-error/v1',
        code,
        command: 'eval',
        ...(options.suiteId === undefined ? {} : { suiteId: options.suiteId }),
        message,
      }),
    );
    return;
  }
  printerr(`eval: ${code}: ${message}`);
}
