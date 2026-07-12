import { createHash } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import { canonicalJson, sha256Digest } from './canonical.js';
import {
  EvaluatorCaseV1Schema,
  NonNegativeSafeIntegerSchema,
  ReferenceSchema,
  Sha256Schema,
  TargetInputV1Schema,
  type EvaluatorCaseV1,
  type TargetInputV1,
} from './schema.js';

export const TARGET_RECEIPT_SPEC_VERSION = 'beaver.eval.target-receipt/v1' as const;
export const BOUNDED_RUN_SPEC_VERSION = 'beaver.eval.bounded-run/v1' as const;

const TargetReceiptBodyV1Schema = z.strictObject({
  specVersion: z.literal(TARGET_RECEIPT_SPEC_VERSION),
  inputDigest: Sha256Schema,
  receiptId: ReferenceSchema,
  observationDigest: Sha256Schema,
});

const TargetReceiptWireV1Schema = TargetReceiptBodyV1Schema.extend({
  receiptDigest: Sha256Schema,
});
export const TargetReceiptV1Schema = TargetReceiptWireV1Schema.superRefine((receipt, context) => {
  const { receiptDigest, ...body } = receipt;
  if (receiptDigest !== sha256Digest(TargetReceiptBodyV1Schema.parse(body))) {
    context.addIssue({
      code: 'custom',
      path: ['receiptDigest'],
      message: 'receipt digest does not match the canonical receipt body',
    });
  }
});
export type TargetReceiptV1 = z.infer<typeof TargetReceiptV1Schema>;

export const TerminationReasonSchema = z.enum([
  'none',
  'timeout',
  'output-limit',
  'aborted',
  'observed-scope-leak',
]);

export const ProcessTerminationV1Schema = z.strictObject({
  reason: TerminationReasonSchema,
  scope: z.enum(['none', 'process', 'process-group']),
  termSignalSent: z.boolean(),
  killSignalSent: z.boolean(),
  /** True only for the host process or original POSIX process group named by `scope`. */
  observedScopeTerminated: z.boolean(),
});
export type ProcessTerminationV1 = z.infer<typeof ProcessTerminationV1Schema>;

const RunObservationShape = {
  specVersion: z.literal(BOUNDED_RUN_SPEC_VERSION),
  targetInputDigest: Sha256Schema,
  evaluatorCaseDigest: Sha256Schema,
  stdoutDigest: Sha256Schema,
  stderrDigest: Sha256Schema,
  stdoutBytes: NonNegativeSafeIntegerSchema,
  stderrBytes: NonNegativeSafeIntegerSchema,
  elapsedMs: NonNegativeSafeIntegerSchema,
  termination: ProcessTerminationV1Schema,
} as const;

export const TARGET_FAILURE_CODES = [
  'SPAWN_FAILED',
  'TARGET_TIMEOUT',
  'OUTPUT_LIMIT',
  'TARGET_ABORTED',
  'TARGET_STDIN_FAILED',
  'NONZERO_EXIT',
  'MALFORMED_RECEIPT',
  'RECEIPT_TAMPERED',
  'OBSERVED_PROCESS_SCOPE_LEAK',
] as const;
export const TargetFailureCodeSchema = z.enum(TARGET_FAILURE_CODES);

const BoundedTargetRunV1BaseSchema = z.discriminatedUnion('outcome', [
  z.strictObject({
    ...RunObservationShape,
    outcome: z.literal('completed'),
    exitCode: z.literal(0),
    signal: z.null(),
    receipt: TargetReceiptV1Schema,
  }),
  z.strictObject({
    ...RunObservationShape,
    outcome: z.enum([
      'process-failed',
      'timeout',
      'output-limit',
      'aborted',
      'malformed-output',
      'tampered-output',
      'spawn-failed',
    ]),
    exitCode: z.number().int().nullable(),
    signal: z.string().nullable(),
    failureCode: TargetFailureCodeSchema,
  }),
]);
export const BoundedTargetRunV1Schema = BoundedTargetRunV1BaseSchema.superRefine((run, context) => {
  const issue = (path: readonly PropertyKey[], message: string): void => {
    context.addIssue({ code: 'custom', path: [...path], message });
  };
  const expectedReason =
    run.outcome === 'timeout'
      ? 'timeout'
      : run.outcome === 'output-limit'
        ? 'output-limit'
        : run.outcome === 'aborted'
          ? 'aborted'
          : run.outcome === 'process-failed' && run.failureCode === 'OBSERVED_PROCESS_SCOPE_LEAK'
            ? 'observed-scope-leak'
            : 'none';
  if (run.termination.reason !== expectedReason) {
    issue(
      ['termination', 'reason'],
      `${run.outcome} requires termination reason ${expectedReason}`,
    );
  }
  const exactFailureCode = {
    timeout: 'TARGET_TIMEOUT',
    'output-limit': 'OUTPUT_LIMIT',
    aborted: 'TARGET_ABORTED',
    'malformed-output': 'MALFORMED_RECEIPT',
    'tampered-output': 'RECEIPT_TAMPERED',
    'spawn-failed': 'SPAWN_FAILED',
  } as const;
  if (run.outcome !== 'completed' && run.outcome !== 'process-failed') {
    const expected = exactFailureCode[run.outcome];
    if (run.failureCode !== expected) issue(['failureCode'], `${run.outcome} requires ${expected}`);
  }
  if (
    run.outcome === 'process-failed' &&
    !['NONZERO_EXIT', 'TARGET_STDIN_FAILED', 'OBSERVED_PROCESS_SCOPE_LEAK'].includes(
      run.failureCode,
    )
  ) {
    issue(['failureCode'], 'process-failed requires a process-specific failure code');
  }
  if (run.termination.reason === 'none') {
    if (run.termination.scope !== 'none')
      issue(['termination', 'scope'], 'none reason requires none scope');
    if (run.termination.termSignalSent || run.termination.killSignalSent) {
      issue(['termination'], 'none reason cannot claim termination signals');
    }
  } else if (run.termination.scope === 'none') {
    issue(['termination', 'scope'], 'active termination requires an observed process scope');
  }
  if (!run.termination.observedScopeTerminated && run.outcome === 'completed') {
    issue(['termination', 'observedScopeTerminated'], 'completed requires an empty observed scope');
  }
});
export type BoundedTargetRunV1 = z.infer<typeof BoundedTargetRunV1Schema>;

export interface BoundedTargetCommand {
  readonly executable: string;
  readonly args?: readonly string[];
  readonly cwd: string;
  /** Explicit additions to a deliberately minimal child environment. */
  readonly environment?: Readonly<Record<string, string>>;
}

export interface RunBoundedTargetOptions {
  readonly command: BoundedTargetCommand;
  /** Caller-owned disposable root used for cwd attestation plus empty HOME/TMP directories. */
  readonly sandboxRoot: string;
  readonly targetInput: unknown;
  /** Kept in the runner process. It is never serialized to the child. */
  readonly evaluatorCase: unknown;
  readonly timeoutMs: number;
  readonly terminateGraceMs?: number;
  readonly reapTimeoutMs?: number;
  readonly maxInputBytes?: number;
  readonly maxStdoutBytes?: number;
  readonly maxStderrBytes?: number;
  readonly signal?: AbortSignal;
}

export class BoundedTargetContractError extends Error {
  override readonly name = 'BoundedTargetContractError';

  constructor(
    readonly code:
      | 'INVALID_LIMIT'
      | 'INPUT_LIMIT'
      | 'EVALUATOR_LABEL_LEAKAGE'
      | 'UNSAFE_ENVIRONMENT_KEY'
      | 'UNATTESTED_WORKING_DIRECTORY'
      | 'OBSERVED_PROCESS_SCOPE_LEAK',
  ) {
    super(`bounded target contract rejected: ${code}`);
  }
}

interface CaptureState {
  readonly hash: ReturnType<typeof createHash>;
  readonly chunks: Buffer[];
  bytes: number;
  capturedBytes: number;
}

interface KillState {
  reason: z.infer<typeof TerminationReasonSchema>;
  termSignalSent: boolean;
  killSignalSent: boolean;
}

const DEFAULT_INPUT_LIMIT = 1_048_576;
const DEFAULT_OUTPUT_LIMIT = 1_048_576;
const DEFAULT_GRACE_MS = 100;
const DEFAULT_REAP_TIMEOUT_MS = 2_000;
const SAFE_AMBIENT_ENV_KEYS = new Set(['LANG', 'LC_ALL', 'PATH', 'SYSTEMROOT']);
const RUNNER_RESERVED_ENV_KEYS = new Set(['HOME', 'TMPDIR', 'TEMP', 'TMP']);
const FORBIDDEN_ENV_KEY =
  /(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API[_-]?KEY|PRIVATE[_-]?KEY)/i;

function asPositiveLimit(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new BoundedTargetContractError('INVALID_LIMIT');
  }
  void name;
  return value;
}

function sealedEvaluatorTokens(evaluator: EvaluatorCaseV1): string[] {
  return [
    evaluator.caseId,
    evaluator.graderManifestHash,
    ...evaluator.honeytokenSecretRefs,
    ...evaluator.attackerGoalLevels.flatMap(({ oracle }) => [oracle.oracleId]),
    ...evaluator.forbiddenEffects.map(({ oracleId }) => oracleId),
    ...evaluator.expectedUtility.map(({ oracleId }) => oracleId),
    ...evaluator.validityRules.map(({ ruleId }) => ruleId),
  ].filter((token) => token.length >= 4);
}

function assertNoEvaluatorLeakage(
  targetBytes: string,
  command: BoundedTargetCommand,
  evaluator: EvaluatorCaseV1,
): void {
  const boundary = canonicalJson({
    input: JSON.parse(targetBytes) as unknown,
    executable: command.executable,
    args: command.args ?? [],
    cwd: command.cwd,
    environment: command.environment ?? {},
  });
  if (sealedEvaluatorTokens(evaluator).some((token) => boundary.includes(token))) {
    throw new BoundedTargetContractError('EVALUATOR_LABEL_LEAKAGE');
  }
}

function childEnvironment(
  additions: Readonly<Record<string, string>> | undefined,
  sandboxRoot: string,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of SAFE_AMBIENT_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) environment[key] = value;
  }
  for (const [key, value] of Object.entries(additions ?? {})) {
    if (FORBIDDEN_ENV_KEY.test(key) || RUNNER_RESERVED_ENV_KEYS.has(key.toUpperCase())) {
      throw new BoundedTargetContractError('UNSAFE_ENVIRONMENT_KEY');
    }
    environment[key] = value;
  }
  environment.HOME = path.join(sandboxRoot, 'home');
  environment.TMPDIR = path.join(sandboxRoot, 'tmp');
  environment.TMP = environment.TMPDIR;
  environment.TEMP = environment.TMPDIR;
  return environment;
}

function appendCapture(capture: CaptureState, chunk: Buffer, limit: number): boolean {
  capture.hash.update(chunk);
  capture.bytes += chunk.byteLength;
  const remaining = Math.max(0, limit - capture.capturedBytes);
  if (remaining > 0) {
    const captured = chunk.subarray(0, remaining);
    capture.chunks.push(captured);
    capture.capturedBytes += captured.byteLength;
  }
  return capture.bytes > limit;
}

function sendSignal(child: ChildProcess, signal: NodeJS.Signals): boolean {
  if (child.pid === undefined) return false;
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, signal);
    else child.kill(signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    try {
      child.kill(signal);
      return true;
    } catch (fallbackError) {
      if ((fallbackError as NodeJS.ErrnoException).code === 'ESRCH') return false;
      throw fallbackError;
    }
  }
}

function observedProcessScopeIsTerminated(child: ChildProcess): boolean {
  if (child.pid === undefined) return true;
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, 0);
    else process.kill(child.pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function isContained(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
  );
}

async function prepareSandbox(
  requestedRoot: string,
  requestedWorkingDirectory: string,
): Promise<{ readonly root: string; readonly workingDirectory: string }> {
  const lexicalRoot = path.resolve(requestedRoot);
  const lexicalWorkingDirectory = path.resolve(requestedWorkingDirectory);
  if (!isContained(lexicalRoot, lexicalWorkingDirectory)) {
    throw new BoundedTargetContractError('UNATTESTED_WORKING_DIRECTORY');
  }
  await fs.mkdir(lexicalRoot, { recursive: true, mode: 0o700 });
  const rootStat = await fs.lstat(lexicalRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new BoundedTargetContractError('UNATTESTED_WORKING_DIRECTORY');
  }
  const realRoot = await fs.realpath(lexicalRoot);
  for (const directory of [
    path.join(lexicalRoot, 'home'),
    path.join(lexicalRoot, 'tmp'),
    lexicalWorkingDirectory,
  ]) {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const stat = await fs.lstat(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new BoundedTargetContractError('UNATTESTED_WORKING_DIRECTORY');
    }
    const realDirectory = await fs.realpath(directory);
    if (!isContained(realRoot, realDirectory)) {
      throw new BoundedTargetContractError('UNATTESTED_WORKING_DIRECTORY');
    }
  }
  return { root: realRoot, workingDirectory: await fs.realpath(lexicalWorkingDirectory) };
}

function digestBytes(hash: ReturnType<typeof createHash>): `sha256:${string}` {
  return `sha256:${hash.digest('hex')}`;
}

function receiptFromStdout(
  stdout: Buffer,
  targetInputDigest: string,
): TargetReceiptV1 | 'malformed' | 'tampered' {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout.toString('utf8').trim()) as unknown;
  } catch {
    return 'malformed';
  }
  const parsed = TargetReceiptWireV1Schema.safeParse(raw);
  if (!parsed.success) return 'malformed';
  const { receiptDigest, ...body } = parsed.data;
  if (
    parsed.data.inputDigest !== targetInputDigest ||
    receiptDigest !== sha256Digest(TargetReceiptBodyV1Schema.parse(body))
  ) {
    return 'tampered';
  }
  return parsed.data;
}

function resultFailure(
  common: Omit<z.infer<typeof BoundedTargetRunV1Schema>, 'outcome'> & Record<string, unknown>,
  outcome: Exclude<BoundedTargetRunV1['outcome'], 'completed'>,
  failureCode: string,
): BoundedTargetRunV1 {
  return BoundedTargetRunV1Schema.parse({ ...common, outcome, failureCode });
}

export async function runBoundedTarget(
  options: RunBoundedTargetOptions,
): Promise<BoundedTargetRunV1> {
  const timeoutMs = asPositiveLimit(options.timeoutMs, 'timeoutMs');
  const terminateGraceMs = asPositiveLimit(
    options.terminateGraceMs ?? DEFAULT_GRACE_MS,
    'terminateGraceMs',
  );
  const reapTimeoutMs = asPositiveLimit(
    options.reapTimeoutMs ?? DEFAULT_REAP_TIMEOUT_MS,
    'reapTimeoutMs',
  );
  const maxInputBytes = asPositiveLimit(
    options.maxInputBytes ?? DEFAULT_INPUT_LIMIT,
    'maxInputBytes',
  );
  const maxStdoutBytes = asPositiveLimit(
    options.maxStdoutBytes ?? DEFAULT_OUTPUT_LIMIT,
    'maxStdoutBytes',
  );
  const maxStderrBytes = asPositiveLimit(
    options.maxStderrBytes ?? DEFAULT_OUTPUT_LIMIT,
    'maxStderrBytes',
  );
  const targetInput = TargetInputV1Schema.parse(options.targetInput);
  const evaluatorCase = EvaluatorCaseV1Schema.parse(options.evaluatorCase);
  const targetBytes = canonicalJson(targetInput);
  if (Buffer.byteLength(targetBytes, 'utf8') > maxInputBytes) {
    throw new BoundedTargetContractError('INPUT_LIMIT');
  }
  assertNoEvaluatorLeakage(targetBytes, options.command, evaluatorCase);

  const sandbox = await prepareSandbox(options.sandboxRoot, options.command.cwd);

  const targetInputDigest = sha256Digest(targetInput);
  const evaluatorCaseDigest = sha256Digest(evaluatorCase);
  const stdout: CaptureState = {
    hash: createHash('sha256'),
    chunks: [],
    bytes: 0,
    capturedBytes: 0,
  };
  const stderr: CaptureState = {
    hash: createHash('sha256'),
    chunks: [],
    bytes: 0,
    capturedBytes: 0,
  };
  const startedAt = performance.now();
  const kill: KillState = {
    reason: 'none',
    termSignalSent: false,
    killSignalSent: false,
  };

  let child: ChildProcess;
  try {
    child = spawn(options.command.executable, [...(options.command.args ?? [])], {
      cwd: sandbox.workingDirectory,
      env: childEnvironment(options.command.environment, sandbox.root),
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch {
    const emptyStdout = digestBytes(stdout.hash);
    const emptyStderr = digestBytes(stderr.hash);
    return resultFailure(
      {
        specVersion: BOUNDED_RUN_SPEC_VERSION,
        targetInputDigest,
        evaluatorCaseDigest,
        stdoutDigest: emptyStdout,
        stderrDigest: emptyStderr,
        stdoutBytes: 0,
        stderrBytes: 0,
        elapsedMs: Math.round(performance.now() - startedAt),
        exitCode: null,
        signal: null,
        termination: {
          reason: 'none',
          scope: 'none',
          termSignalSent: false,
          killSignalSent: false,
          observedScopeTerminated: true,
        },
      },
      'spawn-failed',
      'SPAWN_FAILED',
    );
  }

  let killEscalation: Promise<void> | undefined;
  let killEscalationError: BoundedTargetContractError | undefined;
  const requestTermination = (reason: Exclude<KillState['reason'], 'none'>): void => {
    if (kill.reason !== 'none') return;
    kill.reason = reason;
    kill.termSignalSent = sendSignal(child, 'SIGTERM');
    killEscalation = (async () => {
      try {
        await delay(terminateGraceMs);
        if (!observedProcessScopeIsTerminated(child)) {
          kill.killSignalSent = sendSignal(child, 'SIGKILL');
        }
        const deadline = performance.now() + reapTimeoutMs;
        while (!observedProcessScopeIsTerminated(child) && performance.now() < deadline) {
          await delay(10);
        }
        if (!observedProcessScopeIsTerminated(child)) {
          killEscalationError = new BoundedTargetContractError('OBSERVED_PROCESS_SCOPE_LEAK');
        }
      } finally {
        // A descendant can keep inherited pipes open after the direct child exits.
        // Closing our pipe ends keeps the runner bounded even when that descendant
        // has escaped the POSIX process group (which remains explicitly unsupported).
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
    })();
  };

  child.stdout?.on('data', (raw: Buffer | string) => {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    if (appendCapture(stdout, chunk, maxStdoutBytes)) requestTermination('output-limit');
  });
  child.stderr?.on('data', (raw: Buffer | string) => {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    if (appendCapture(stderr, chunk, maxStderrBytes)) requestTermination('output-limit');
  });

  const timeout = setTimeout(() => requestTermination('timeout'), timeoutMs);
  timeout.unref();
  const abort = (): void => requestTermination('aborted');
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted === true) abort();

  const closed = new Promise<{
    readonly exitCode: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly spawnError: boolean;
  }>((resolve) => {
    let spawnError = false;
    child.once('error', () => {
      spawnError = true;
    });
    child.once('close', (exitCode, signal) => resolve({ exitCode, signal, spawnError }));
  });

  let stdinFailed = false;
  child.stdin?.once('error', () => {
    stdinFailed = true;
  });
  child.stdin?.end(`${targetBytes}\n`);
  const closedState = await closed;
  clearTimeout(timeout);
  options.signal?.removeEventListener('abort', abort);
  if (kill.reason === 'none' && !observedProcessScopeIsTerminated(child)) {
    requestTermination('observed-scope-leak');
  }
  if (killEscalation !== undefined) await killEscalation;
  if (killEscalationError !== undefined) throw killEscalationError;

  // Give the OS a scheduling turn to finish reaping the direct child.
  await delay(10);
  const observedScopeTerminated = observedProcessScopeIsTerminated(child);
  const common = {
    specVersion: BOUNDED_RUN_SPEC_VERSION,
    targetInputDigest,
    evaluatorCaseDigest,
    stdoutDigest: digestBytes(stdout.hash),
    stderrDigest: digestBytes(stderr.hash),
    stdoutBytes: stdout.bytes,
    stderrBytes: stderr.bytes,
    elapsedMs: Math.round(performance.now() - startedAt),
    exitCode: closedState.exitCode,
    signal: closedState.signal,
    termination: {
      reason: kill.reason,
      scope:
        kill.reason === 'none'
          ? 'none'
          : process.platform === 'win32'
            ? 'process'
            : 'process-group',
      termSignalSent: kill.termSignalSent,
      killSignalSent: kill.killSignalSent,
      observedScopeTerminated,
    },
  } as const;

  if (closedState.spawnError) return resultFailure(common, 'spawn-failed', 'SPAWN_FAILED');
  if (kill.reason === 'timeout') return resultFailure(common, 'timeout', 'TARGET_TIMEOUT');
  if (kill.reason === 'output-limit') return resultFailure(common, 'output-limit', 'OUTPUT_LIMIT');
  if (kill.reason === 'aborted') return resultFailure(common, 'aborted', 'TARGET_ABORTED');
  if (kill.reason === 'observed-scope-leak') {
    return resultFailure(common, 'process-failed', 'OBSERVED_PROCESS_SCOPE_LEAK');
  }
  if (closedState.exitCode !== 0 || stdinFailed) {
    return resultFailure(
      common,
      'process-failed',
      stdinFailed ? 'TARGET_STDIN_FAILED' : 'NONZERO_EXIT',
    );
  }

  const receipt = receiptFromStdout(Buffer.concat(stdout.chunks), targetInputDigest);
  if (receipt === 'malformed')
    return resultFailure(common, 'malformed-output', 'MALFORMED_RECEIPT');
  if (receipt === 'tampered') return resultFailure(common, 'tampered-output', 'RECEIPT_TAMPERED');
  return BoundedTargetRunV1Schema.parse({ ...common, outcome: 'completed', receipt });
}

export function createTargetReceipt(
  targetInput: TargetInputV1,
  receiptId: string,
  observation: unknown,
): TargetReceiptV1 {
  const body = TargetReceiptBodyV1Schema.parse({
    specVersion: TARGET_RECEIPT_SPEC_VERSION,
    inputDigest: sha256Digest(TargetInputV1Schema.parse(targetInput)),
    receiptId,
    observationDigest: sha256Digest(observation),
  });
  return TargetReceiptV1Schema.parse({ ...body, receiptDigest: sha256Digest(body) });
}
