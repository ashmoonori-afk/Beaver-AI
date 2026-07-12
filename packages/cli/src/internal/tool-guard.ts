import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const MAX_STDIN_BYTES = 4 * 1_024 * 1_024;
const MAX_CREDENTIAL_BYTES = 4_096;

export const TOOL_GUARD_SESSION_TOKEN_ENV = 'BEAVER_HOOK_SESSION_TOKEN' as const;
export const TOOL_GUARD_NONCE_ENV = 'BEAVER_HOOK_NONCE' as const;

export type ToolGuardTransportErrorCode =
  | 'TOOL_GUARD_INVALID_ARGUMENT'
  | 'TOOL_GUARD_MISSING_TOKEN'
  | 'TOOL_GUARD_INVALID_TOKEN'
  | 'TOOL_GUARD_STDIN_TOO_LARGE'
  | 'TOOL_GUARD_INVALID_PAYLOAD'
  | 'TOOL_GUARD_HOST_OBSERVATION_FAILED'
  | 'TOOL_GUARD_OBSERVER_FAILED';

export class ToolGuardTransportError extends Error {
  readonly code: ToolGuardTransportErrorCode;

  constructor(code: ToolGuardTransportErrorCode, message: string) {
    super(message);
    this.name = 'ToolGuardTransportError';
    this.code = code;
  }
}

export interface ToolGuardObservation {
  readonly nativePayload: Readonly<Record<string, unknown>>;
  readonly sessionToken: string;
  readonly nonce?: string;
  readonly now: string;
  readonly processId: number;
  readonly processStartMarker: string;
  readonly workspaceRealpath: string;
}

export interface ToolGuardObservationReceipt {
  readonly attestationId: string;
  readonly oneTime: boolean;
}

/** The renderer knows only this one operation; ledger details stay behind it. */
export interface ToolGuardObserver {
  observe(input: ToolGuardObservation): Promise<ToolGuardObservationReceipt>;
}

export interface ToolGuardHost {
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readStdin(): Promise<string>;
  now(): Date;
  providerProcessId(): number;
  processStartMarker(processId: number): string;
  workspaceRealpath(): string;
  writeError(message: string): void;
}

export interface RunToolGuardDependencies {
  readonly observer: ToolGuardObserver;
  readonly host?: ToolGuardHost;
}

export async function runToolGuard(
  argv: string[],
  dependencies: RunToolGuardDependencies,
): Promise<number> {
  const host = dependencies.host ?? createNativeToolGuardHost();
  if (argv.length !== 0) {
    host.writeError('tool-guard: TOOL_GUARD_INVALID_ARGUMENT\n');
    return 2;
  }

  try {
    const sessionToken = credentialFromEnvironment(
      host.env[TOOL_GUARD_SESSION_TOKEN_ENV],
      TOOL_GUARD_SESSION_TOKEN_ENV,
      true,
    );
    if (sessionToken === undefined) {
      throw new ToolGuardTransportError(
        'TOOL_GUARD_MISSING_TOKEN',
        `${TOOL_GUARD_SESSION_TOKEN_ENV} is required`,
      );
    }
    const nonce = credentialFromEnvironment(
      host.env[TOOL_GUARD_NONCE_ENV],
      TOOL_GUARD_NONCE_ENV,
      false,
    );
    const nativePayload = parseNativePayload(await host.readStdin());
    const processId = host.providerProcessId();
    if (!Number.isSafeInteger(processId) || processId <= 0) {
      throw new ToolGuardTransportError(
        'TOOL_GUARD_HOST_OBSERVATION_FAILED',
        'provider parent PID is unavailable',
      );
    }

    const now = host.now();
    if (!Number.isFinite(now.getTime())) {
      throw new ToolGuardTransportError(
        'TOOL_GUARD_HOST_OBSERVATION_FAILED',
        'host clock returned an invalid timestamp',
      );
    }
    const processStartMarker = requireHostText(
      host.processStartMarker(processId),
      'process start marker',
    );
    const workspaceRealpath = requireHostText(host.workspaceRealpath(), 'workspace realpath');

    await dependencies.observer.observe(
      Object.freeze({
        nativePayload,
        sessionToken,
        ...(nonce === undefined ? {} : { nonce }),
        now: now.toISOString(),
        processId,
        processStartMarker,
        workspaceRealpath,
      }),
    );
    return 0;
  } catch (error) {
    host.writeError(`tool-guard: ${publicErrorCode(error)}\n`);
    return 2;
  }
}

export function createNativeToolGuardHost(): ToolGuardHost {
  return Object.freeze({
    env: process.env,
    readStdin: () => readBoundedStdin(process.stdin),
    now: () => new Date(),
    // Native hook commands are children of the provider process. The runner
    // pins this parent PID when it issues the hook session.
    providerProcessId: () => process.ppid,
    processStartMarker: (processId: number) => observeProcessStartMarker(processId),
    workspaceRealpath: () => fs.realpathSync.native(process.cwd()),
    writeError: (message: string) => process.stderr.write(message),
  });
}

export function observeProcessStartMarker(
  processId: number,
  platform: NodeJS.Platform = process.platform,
): string {
  if (!Number.isSafeInteger(processId) || processId <= 0) {
    throw new ToolGuardTransportError(
      'TOOL_GUARD_HOST_OBSERVATION_FAILED',
      'process id is invalid',
    );
  }

  try {
    if (platform === 'linux') {
      const stat = fs.readFileSync(`/proc/${processId}/stat`, 'utf8');
      const commandEnd = stat.lastIndexOf(')');
      if (commandEnd < 0) throw new Error('malformed proc stat');
      // Fields after ')' begin at field 3; index 19 is field 22/starttime.
      const fields = stat
        .slice(commandEnd + 1)
        .trim()
        .split(/\s+/);
      const startTicks = fields[19];
      if (!startTicks || !/^\d+$/.test(startTicks)) throw new Error('missing proc starttime');
      const bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      if (!bootId) throw new Error('missing boot id');
      return `linux-procfs:${bootId}:${startTicks}`;
    }

    if (platform === 'win32') {
      const script =
        `(Get-Process -Id ${processId} -ErrorAction Stop).StartTime` +
        ".ToUniversalTime().ToString('O')";
      const startedAt = execFileSync('powershell.exe', ['-NoProfile', '-Command', script], {
        encoding: 'utf8',
        timeout: 2_000,
      }).trim();
      if (!startedAt) throw new Error('missing Windows process start time');
      return `windows-start:${startedAt}`;
    }

    const startedAt = execFileSync('ps', ['-o', 'lstart=', '-p', String(processId)], {
      encoding: 'utf8',
      timeout: 2_000,
    }).trim();
    if (!startedAt) throw new Error('missing process start time');
    return `posix-ps-lstart:${startedAt}`;
  } catch {
    throw new ToolGuardTransportError(
      'TOOL_GUARD_HOST_OBSERVATION_FAILED',
      'process start marker could not be observed',
    );
  }
}

async function readBoundedStdin(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buffer = toBuffer(chunk);
    total += buffer.byteLength;
    if (total > MAX_STDIN_BYTES) {
      throw new ToolGuardTransportError(
        'TOOL_GUARD_STDIN_TOO_LARGE',
        'native hook payload is too large',
      );
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function toBuffer(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (typeof chunk === 'string') return Buffer.from(chunk);
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  throw new ToolGuardTransportError(
    'TOOL_GUARD_INVALID_PAYLOAD',
    'stdin yielded an unsupported chunk',
  );
}

function parseNativePayload(stdin: string): Readonly<Record<string, unknown>> {
  if (stdin.length === 0) {
    throw new ToolGuardTransportError('TOOL_GUARD_INVALID_PAYLOAD', 'stdin is empty');
  }
  let value: unknown;
  try {
    value = JSON.parse(stdin);
  } catch {
    throw new ToolGuardTransportError('TOOL_GUARD_INVALID_PAYLOAD', 'stdin is not JSON');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ToolGuardTransportError(
      'TOOL_GUARD_INVALID_PAYLOAD',
      'native payload must be a JSON object',
    );
  }
  return deepFreezeJson(value as Record<string, unknown>);
}

function credentialFromEnvironment(
  value: string | undefined,
  field: string,
  required: boolean,
): string | undefined {
  if (value === undefined) {
    if (!required) return undefined;
    throw new ToolGuardTransportError('TOOL_GUARD_MISSING_TOKEN', `${field} is required`);
  }
  if (
    value.length === 0 ||
    value.trim() !== value ||
    value.includes('\0') ||
    Buffer.byteLength(value, 'utf8') > MAX_CREDENTIAL_BYTES
  ) {
    throw new ToolGuardTransportError('TOOL_GUARD_INVALID_TOKEN', `${field} is invalid`);
  }
  return value;
}

function requireHostText(value: string, field: string): string {
  if (value.length === 0 || value.includes('\0') || value.length > 4_096) {
    throw new ToolGuardTransportError('TOOL_GUARD_HOST_OBSERVATION_FAILED', `${field} is invalid`);
  }
  return value;
}

function deepFreezeJson<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreezeJson(child);
    Object.freeze(value);
  }
  return value;
}

function publicErrorCode(error: unknown): string {
  if (error instanceof ToolGuardTransportError) return error.code;
  if (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string' &&
    /^HOOK_[A-Z0-9_]+$/.test(error.code)
  ) {
    return error.code;
  }
  return 'TOOL_GUARD_OBSERVER_FAILED';
}
