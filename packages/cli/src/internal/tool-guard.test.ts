import { describe, expect, it, vi } from 'vitest';

import { runInternalHook } from '../commands/internal-hook.js';
import { runToolGuard, type ToolGuardHost, type ToolGuardObserver } from './tool-guard.js';

function host(input: string, env: NodeJS.ProcessEnv = {}): ToolGuardHost & { errors: string[] } {
  const errors: string[] = [];
  return {
    env,
    errors,
    readStdin: vi.fn().mockResolvedValue(input),
    now: () => new Date('2026-07-13T01:02:03.456Z'),
    providerProcessId: () => 4242,
    processStartMarker: () => 'host-start-marker',
    workspaceRealpath: () => '/canonical/worktree',
    writeError: (message) => errors.push(message),
  };
}

function observer(): ToolGuardObserver & { observe: ReturnType<typeof vi.fn> } {
  return {
    observe: vi.fn().mockResolvedValue({ attestationId: 'attestation-1', oneTime: true }),
  };
}

describe('hidden tool-guard transport', () => {
  it('uses only native payload credentials and host-derived identity', async () => {
    const native = JSON.stringify({
      tool: 'shell',
      input: { command: 'git status' },
      now: '1900-01-01T00:00:00Z',
      processId: 1,
      processStartMarker: 'forged',
      cwd: '/forged',
      runId: 'stdin-run',
      attemptId: 'stdin-attempt',
    });
    const toolHost = host(native, {
      BEAVER_HOOK_SESSION_TOKEN: 'session-secret',
      BEAVER_HOOK_NONCE: 'nonce-secret',
      BEAVER_RUN_ID: 'env-forged-run',
      BEAVER_CWD: '/env-forged',
    });
    const toolObserver = observer();

    await expect(runToolGuard([], { observer: toolObserver, host: toolHost })).resolves.toBe(0);
    expect(toolObserver.observe).toHaveBeenCalledTimes(1);
    const observed = toolObserver.observe.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(observed).toMatchObject({
      sessionToken: 'session-secret',
      nonce: 'nonce-secret',
      now: '2026-07-13T01:02:03.456Z',
      processId: 4242,
      processStartMarker: 'host-start-marker',
      workspaceRealpath: '/canonical/worktree',
    });
    expect(observed).not.toHaveProperty('runId');
    expect(observed).not.toHaveProperty('attemptId');
    expect(Object.isFrozen(observed)).toBe(true);
    expect(Object.isFrozen(observed['nativePayload'])).toBe(true);
    expect(toolHost.errors).toEqual([]);
  });

  it('rejects malformed or extra internal input before invoking the observer', async () => {
    const toolObserver = observer();
    const malformedHost = host('{not-json', { BEAVER_HOOK_SESSION_TOKEN: 'token' });
    await expect(runToolGuard([], { observer: toolObserver, host: malformedHost })).resolves.toBe(
      2,
    );
    expect(toolObserver.observe).not.toHaveBeenCalled();
    expect(malformedHost.errors.join('')).toContain('TOOL_GUARD_INVALID_PAYLOAD');

    const extraHost = host('{}', { BEAVER_HOOK_SESSION_TOKEN: 'token' });
    await expect(
      runToolGuard(['--run-id', 'forged'], { observer: toolObserver, host: extraHost }),
    ).resolves.toBe(2);
    expect(extraHost.readStdin).not.toHaveBeenCalled();
    expect(toolObserver.observe).not.toHaveBeenCalled();
  });

  it('fails closed when the observer fails and cannot mutate the frozen payload', async () => {
    const toolHost = host('{"tool":"shell"}', { BEAVER_HOOK_SESSION_TOKEN: 'token' });
    const toolObserver: ToolGuardObserver = {
      observe: vi.fn().mockImplementation(async (input) => {
        expect(() => {
          (input.nativePayload as { tool: string }).tool = 'mutated';
        }).toThrow();
        throw new Error('observer offline');
      }),
    };

    await expect(runToolGuard([], { observer: toolObserver, host: toolHost })).resolves.toBe(2);
    expect(toolHost.errors).toEqual(['tool-guard: TOOL_GUARD_OBSERVER_FAILED\n']);
  });

  it('dispatches only the exact hidden tool-guard name', async () => {
    const toolHost = host('{}', { BEAVER_HOOK_SESSION_TOKEN: 'token' });
    const toolObserver = observer();
    await expect(
      runInternalHook(['tool-guard'], { observer: toolObserver, host: toolHost }),
    ).resolves.toBe(0);
    await expect(
      runInternalHook(['unknown'], { observer: toolObserver, host: toolHost }),
    ).resolves.toBe(2);
    expect(toolHost.errors.at(-1)).toBe('beaver: unknown internal hook\n');
  });
});
