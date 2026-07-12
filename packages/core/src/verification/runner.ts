import { createHash } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough, type Readable } from 'node:stream';

import {
  CommandPolicySpecSchema,
  VerificationPolicySnapshotSchema,
  deriveCommandSpecHash,
  deriveVerificationPolicySnapshotHash,
  type CommandEvidence,
  type CommandPolicySpec,
  type VerificationPolicySnapshot,
} from './evidence-bundle.js';
import { deepFreeze, sha256Id } from '../workflow/canonical-json.js';
import { WorkflowProofObligationSchema, type WorkflowProofObligation } from '../workflow/schema.js';

export const COMMAND_RUNNER_ERROR_CODES = [
  'RUNNER_INPUT_INVALID',
  'RUNNER_POLICY_TAMPERED',
  'RUNNER_POLICY_NOT_FOUND',
  'RUNNER_WORKSPACE_INVALID',
  'RUNNER_CWD_ESCAPE',
  'RUNNER_SPAWN_FAILED',
  'RUNNER_ARTIFACT_MISMATCH',
] as const;

export type CommandRunnerErrorCode = (typeof COMMAND_RUNNER_ERROR_CODES)[number];

export class CommandRunnerError extends Error {
  override readonly name = 'CommandRunnerError';

  constructor(
    readonly code: CommandRunnerErrorCode,
    readonly obligationId: string,
    readonly detail: string,
  ) {
    super(`verification command rejected: ${code} ${obligationId}`);
  }
}

export type CommandArtifactPurpose =
  | 'stdout-preview'
  | 'stderr-preview'
  | 'full-output'
  | 'runner-error';

export interface CommandArtifactRequest {
  readonly obligationId: string;
  readonly purpose: CommandArtifactPurpose;
  readonly sourceKind: 'command-runner';
  readonly contentType: 'application/octet-stream';
}

export interface StoredCommandArtifact {
  readonly artifactId: string;
  readonly contentHash: `sha256:${string}`;
  readonly byteLength: number;
}

/**
 * Artifact storage is deliberately injected. The runner may stream output far
 * larger than the bounded reviewer preview without retaining it in memory.
 */
export interface CommandArtifactStore {
  putBytes(request: CommandArtifactRequest, content: Uint8Array): Promise<StoredCommandArtifact>;
  putStream(
    request: CommandArtifactRequest,
    content: AsyncIterable<Uint8Array>,
  ): Promise<StoredCommandArtifact>;
}

export interface RunCommandObligationInput {
  readonly obligation: WorkflowProofObligation;
  readonly verificationPolicy: VerificationPolicySnapshot;
  readonly workspaceRoot: string;
  readonly artifacts: CommandArtifactStore;
  readonly signal?: AbortSignal;
  /** Sanitized additions. Values override the runner's deterministic base. */
  readonly env?: Readonly<Record<string, string>>;
  /** Tests may replace process creation, but cannot alter the resolved spec. */
  readonly spawnProcess?: typeof spawn;
  /** Bounded graceful shutdown window after TERM before KILL. */
  readonly killGraceMs?: number;
}

interface CapturedPreview {
  readonly bytes: Uint8Array;
  readonly observedByteLength: number;
  readonly truncated: boolean;
}

interface StreamCapture {
  readonly preview: CapturedPreview;
  readonly digest: `sha256:${string}`;
  readonly byteLength: number;
}

interface ProcessExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly spawnError: Error | null;
}

/**
 * Resolve a compiled command obligation against one immutable policy snapshot.
 * A missing or changed command is rejected before process creation.
 */
export function resolveCommandPolicy(
  obligationInput: unknown,
  policyInput: unknown,
): { obligation: Extract<WorkflowProofObligation, { kind: 'command' }>; spec: CommandPolicySpec } {
  const obligationResult = WorkflowProofObligationSchema.safeParse(obligationInput);
  if (!obligationResult.success || obligationResult.data.kind !== 'command') {
    throw runnerError('RUNNER_INPUT_INVALID', '<unbound>', 'expected a command obligation');
  }
  const obligation = obligationResult.data;
  const policyResult = VerificationPolicySnapshotSchema.safeParse(policyInput);
  if (!policyResult.success) {
    throw runnerError(
      'RUNNER_INPUT_INVALID',
      obligation.obligationId,
      'verification policy is not strict schema-valid',
    );
  }
  const policy = policyResult.data;
  if (deriveVerificationPolicySnapshotHash(policy.manifest) !== policy.snapshotHash) {
    throw runnerError(
      'RUNNER_POLICY_TAMPERED',
      obligation.obligationId,
      'verification policy snapshot hash does not recompute',
    );
  }
  const spec = policy.manifest.commands.find(
    (candidate) => candidate.manifest.commandPolicyId === obligation.commandPolicyId,
  );
  if (!spec) {
    throw runnerError(
      'RUNNER_POLICY_NOT_FOUND',
      obligation.obligationId,
      `command policy '${obligation.commandPolicyId}' is absent`,
    );
  }
  if (deriveCommandSpecHash(spec.manifest) !== spec.resolvedSpecHash) {
    throw runnerError(
      'RUNNER_POLICY_TAMPERED',
      obligation.obligationId,
      `command policy '${obligation.commandPolicyId}' hash does not recompute`,
    );
  }
  return deepFreeze({ obligation, spec: CommandPolicySpecSchema.parse(spec) });
}

/**
 * Run one required command without a shell. stdout/stderr evidence contains a
 * bounded prefix; a framed, lossless combined stream is written separately.
 */
export async function runCommandObligation(
  input: RunCommandObligationInput,
): Promise<CommandEvidence> {
  const { obligation, spec } = resolveCommandPolicy(input.obligation, input.verificationPolicy);
  const killGraceMs = normalizeKillGrace(input.killGraceMs, obligation.obligationId);
  const cwd = resolveTrustedCwd(input.workspaceRoot, spec.manifest.cwd, obligation.obligationId);
  const command = spec.manifest.argv[0]!;
  const args = spec.manifest.argv.slice(1);
  const spawnProcess = input.spawnProcess ?? spawn;
  const startedAt = Date.now();
  const fullOutput = new PassThrough({ highWaterMark: 64 * 1024 });
  const fullDigest = createHash('sha256');
  let fullByteLength = 0;

  const fullArtifactPromise = input.artifacts.putStream(
    artifactRequest(obligation.obligationId, 'full-output'),
    fullOutput,
  );

  let child: ChildProcess;
  try {
    child = spawnProcess(command, args, {
      cwd,
      env: commandEnvironment(input.env),
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    fullOutput.end();
    await settleArtifact(fullArtifactPromise);
    throw runnerError(
      'RUNNER_SPAWN_FAILED',
      obligation.obligationId,
      error instanceof Error ? error.message : 'process spawn threw',
    );
  }

  const stdoutCapture = captureStream(
    child.stdout,
    1,
    spec.manifest.outputCapBytes,
    fullOutput,
    fullDigest,
    (count) => {
      fullByteLength += count;
    },
  );
  const stderrCapture = captureStream(
    child.stderr,
    2,
    spec.manifest.outputCapBytes,
    fullOutput,
    fullDigest,
    (count) => {
      fullByteLength += count;
    },
  );

  const disposition: { current: 'completed' | 'timed-out' | 'cancelled' } = {
    current: 'completed',
  };
  let abortListener: (() => void) | undefined;
  const termination = deferred<void>();

  const requestTermination = (next: 'timed-out' | 'cancelled') => {
    if (disposition.current !== 'completed') return;
    disposition.current = next;
    void terminateProcessTree(child, killGraceMs).finally(termination.resolve);
  };

  if (input.signal?.aborted) requestTermination('cancelled');
  else if (input.signal) {
    abortListener = () => requestTermination('cancelled');
    input.signal.addEventListener('abort', abortListener, { once: true });
  }
  const timeout = setTimeout(() => requestTermination('timed-out'), spec.manifest.timeoutMs);

  const exit = await observeExit(child);
  if (disposition.current !== 'completed') await termination.promise;
  clearTimeout(timeout);
  if (abortListener) input.signal?.removeEventListener('abort', abortListener);

  const [stdout, stderr] = await Promise.all([stdoutCapture, stderrCapture]);
  fullOutput.end();
  const fullArtifact = await verifyStoredArtifact(
    obligation.obligationId,
    await fullArtifactPromise,
    `sha256:${fullDigest.digest('hex')}`,
    fullByteLength,
  );
  const [stdoutArtifact, stderrArtifact] = await Promise.all([
    storePreview(input.artifacts, obligation.obligationId, 'stdout-preview', stdout.preview),
    storePreview(input.artifacts, obligation.obligationId, 'stderr-preview', stderr.preview),
  ]);
  await verifyStoredArtifact(
    obligation.obligationId,
    stdoutArtifact,
    stdout.digest,
    stdout.byteLength,
  );
  await verifyStoredArtifact(
    obligation.obligationId,
    stderrArtifact,
    stderr.digest,
    stderr.byteLength,
  );

  const output = {
    stdout: {
      artifactId: stdoutArtifact.artifactId,
      digest: stdoutArtifact.contentHash,
      byteLength: stdoutArtifact.byteLength,
      truncated: stdout.preview.truncated,
    },
    stderr: {
      artifactId: stderrArtifact.artifactId,
      digest: stderrArtifact.contentHash,
      byteLength: stderrArtifact.byteLength,
      truncated: stderr.preview.truncated,
    },
    fullOutputArtifactId: fullArtifact.artifactId,
    fullOutputDigest: fullArtifact.contentHash,
    fullOutputByteLength: fullArtifact.byteLength,
  } as const;

  const base = {
    kind: 'command' as const,
    obligationId: obligation.obligationId,
    commandPolicyId: obligation.commandPolicyId,
    resolvedSpecHash: spec.resolvedSpecHash,
    argv: [...spec.manifest.argv],
    cwd: spec.manifest.cwd,
    timeoutMs: spec.manifest.timeoutMs,
    outputCapBytes: spec.manifest.outputCapBytes,
  };

  if (disposition.current === 'timed-out') {
    return deepFreeze({
      ...base,
      result: {
        status: 'timed-out' as const,
        elapsedMs: Math.max(spec.manifest.timeoutMs, Date.now() - startedAt),
        output,
      },
    });
  }
  if (disposition.current === 'cancelled') {
    return deepFreeze({
      ...base,
      result: {
        status: 'cancelled' as const,
        reasonCode: 'abort-signal',
        detailDigest: sha256Id('beaver.command-cancelled/v1\0abort-signal'),
        output,
      },
    });
  }
  if (exit.spawnError) {
    const errorArtifact = await input.artifacts.putBytes(
      artifactRequest(obligation.obligationId, 'runner-error'),
      Buffer.from(exit.spawnError.message, 'utf8'),
    );
    await verifyStoredArtifact(
      obligation.obligationId,
      errorArtifact,
      digestBytes(Buffer.from(exit.spawnError.message, 'utf8')),
      Buffer.byteLength(exit.spawnError.message, 'utf8'),
    );
    return deepFreeze({
      ...base,
      result: {
        status: 'runner-error' as const,
        errorCode: 'spawn-error',
        errorArtifactId: errorArtifact.artifactId,
        errorDigest: errorArtifact.contentHash,
        output,
      },
    });
  }
  return deepFreeze({
    ...base,
    result: {
      status: 'completed' as const,
      exitCode: exit.code ?? signalExitCode(exit.signal),
      output,
    },
  });
}

function resolveTrustedCwd(rootInput: string, relative: string, obligationId: string): string {
  let root: string;
  try {
    root = fs.realpathSync(rootInput);
  } catch (error) {
    throw runnerError(
      'RUNNER_WORKSPACE_INVALID',
      obligationId,
      error instanceof Error ? error.message : 'workspace root cannot be resolved',
    );
  }
  const candidate = path.resolve(root, ...relative.split('/'));
  let observed: string;
  try {
    observed = fs.realpathSync(candidate);
  } catch (error) {
    throw runnerError(
      'RUNNER_WORKSPACE_INVALID',
      obligationId,
      error instanceof Error ? error.message : 'command cwd cannot be resolved',
    );
  }
  const rel = path.relative(root, observed);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw runnerError('RUNNER_CWD_ESCAPE', obligationId, 'resolved cwd escapes the workspace');
  }
  return observed;
}

function commandEnvironment(extra?: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const inherited = ['PATH', 'HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot'];
  const env: NodeJS.ProcessEnv = {
    CI: '1',
    NO_COLOR: '1',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
  };
  for (const key of inherited) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(extra ?? {})) env[key] = value;
  return env;
}

async function captureStream(
  stream: Readable | null,
  tag: 1 | 2,
  cap: number,
  full: PassThrough,
  fullHash: ReturnType<typeof createHash>,
  addFullBytes: (count: number) => void,
): Promise<StreamCapture> {
  const chunks: Buffer[] = [];
  const previewHash = createHash('sha256');
  let previewLength = 0;
  let observedLength = 0;
  if (stream) {
    for await (const value of stream) {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value as Uint8Array);
      observedLength += chunk.byteLength;
      const remaining = cap - previewLength;
      if (remaining > 0) {
        const bounded = chunk.subarray(0, remaining);
        chunks.push(bounded);
        previewHash.update(bounded);
        previewLength += bounded.byteLength;
      }
      const frame = Buffer.allocUnsafe(5 + chunk.byteLength);
      frame[0] = tag;
      frame.writeUInt32BE(chunk.byteLength, 1);
      chunk.copy(frame, 5);
      fullHash.update(frame);
      addFullBytes(frame.byteLength);
      if (!full.write(frame)) {
        stream.pause();
        await new Promise<void>((resolve) => full.once('drain', resolve));
        stream.resume();
      }
    }
  }
  const bytes = Buffer.concat(chunks, previewLength);
  return {
    preview: { bytes, observedByteLength: observedLength, truncated: observedLength > cap },
    digest: `sha256:${previewHash.digest('hex')}`,
    byteLength: previewLength,
  };
}

async function storePreview(
  store: CommandArtifactStore,
  obligationId: string,
  purpose: 'stdout-preview' | 'stderr-preview',
  preview: CapturedPreview,
): Promise<StoredCommandArtifact> {
  return store.putBytes(artifactRequest(obligationId, purpose), preview.bytes);
}

function artifactRequest(
  obligationId: string,
  purpose: CommandArtifactPurpose,
): CommandArtifactRequest {
  return {
    obligationId,
    purpose,
    sourceKind: 'command-runner',
    contentType: 'application/octet-stream',
  };
}

function digestBytes(content: Uint8Array): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}

async function verifyStoredArtifact(
  obligationId: string,
  artifact: StoredCommandArtifact,
  expectedHash: string,
  expectedLength: number,
): Promise<StoredCommandArtifact> {
  if (
    artifact.artifactId.trim().length === 0 ||
    artifact.contentHash !== expectedHash ||
    artifact.byteLength !== expectedLength
  ) {
    throw runnerError(
      'RUNNER_ARTIFACT_MISMATCH',
      obligationId,
      'artifact store receipt does not match bytes observed by the runner',
    );
  }
  return artifact;
}

function observeExit(child: ChildProcess): Promise<ProcessExit> {
  return new Promise((resolve) => {
    let spawnError: Error | null = null;
    child.once('error', (error) => {
      spawnError = error;
    });
    child.once('close', (code, signal) => resolve({ code, signal, spawnError }));
  });
}

async function terminateProcessTree(child: ChildProcess, graceMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  signalProcessTree(child, 'SIGTERM');
  const exited = await Promise.race([
    new Promise<boolean>((resolve) => child.once('close', () => resolve(true))),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), graceMs)),
  ]);
  if (!exited) signalProcessTree(child, 'SIGKILL');
}

function signalProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    // Exit/recovery is decided by the durable process result, not kill throw.
  }
}

function signalExitCode(signal: NodeJS.Signals | null): number {
  if (!signal) return 1;
  const numbers: Partial<Record<NodeJS.Signals, number>> = {
    SIGHUP: 1,
    SIGINT: 2,
    SIGQUIT: 3,
    SIGKILL: 9,
    SIGTERM: 15,
  };
  const signalNumber = numbers[signal];
  return signalNumber === undefined ? 1 : 128 + signalNumber;
}

function normalizeKillGrace(value: number | undefined, obligationId: string): number {
  const grace = value ?? 2_000;
  if (!Number.isSafeInteger(grace) || grace < 0 || grace > 60_000) {
    throw runnerError(
      'RUNNER_INPUT_INVALID',
      obligationId,
      'killGraceMs must be an integer between 0 and 60000',
    );
  }
  return grace;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function settleArtifact(promise: Promise<StoredCommandArtifact>): Promise<void> {
  try {
    await promise;
  } catch {
    // Preserve the process-spawn error as the primary contract failure.
  }
}

function runnerError(
  code: CommandRunnerErrorCode,
  obligationId: string,
  detail: string,
): CommandRunnerError {
  return new CommandRunnerError(code, obligationId, detail);
}
