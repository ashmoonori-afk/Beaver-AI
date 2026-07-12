import { describe, expect, it, vi } from 'vitest';

import {
  CORE_EXECUTOR_KINDS,
  ExecutorRegistryError,
  createExecutorRegistry,
  parseNodeExecutorOutcome,
  type CoreExecutorKind,
  type CoreNodeExecutor,
} from './registry.js';

function executor(kind: CoreExecutorKind): CoreNodeExecutor {
  return {
    kind,
    execute: vi.fn(() => ({ status: 'WAITING' as const, reasonCode: 'fixture.waiting' })),
  };
}

describe('createExecutorRegistry', () => {
  it('requires the exact six core executors in a stable public order', () => {
    const registry = createExecutorRegistry(CORE_EXECUTOR_KINDS.map(executor).reverse());

    expect(registry.kinds).toEqual(CORE_EXECUTOR_KINDS);
    for (const kind of CORE_EXECUTOR_KINDS) expect(registry.get(kind).kind).toBe(kind);
    expect(Object.isFrozen(registry)).toBe(true);
    expect(Object.isFrozen(registry.kinds)).toBe(true);
    expect(Object.isFrozen(CORE_EXECUTOR_KINDS)).toBe(true);
  });

  it('rejects duplicate, missing, and runtime-unknown kinds before execution', () => {
    expect(() =>
      createExecutorRegistry([...CORE_EXECUTOR_KINDS.map(executor), executor('agent')]),
    ).toThrowError(
      expect.objectContaining<Partial<ExecutorRegistryError>>({
        code: 'EXECUTOR_KIND_DUPLICATE',
        kind: 'agent',
      }),
    );

    expect(() => createExecutorRegistry(CORE_EXECUTOR_KINDS.slice(1).map(executor))).toThrowError(
      expect.objectContaining<Partial<ExecutorRegistryError>>({
        code: 'EXECUTOR_KIND_MISSING',
        kind: 'llm',
      }),
    );

    expect(() =>
      createExecutorRegistry([
        ...CORE_EXECUTOR_KINDS.map(executor),
        { kind: 'condition', execute: vi.fn() } as unknown as CoreNodeExecutor,
      ]),
    ).toThrowError(
      expect.objectContaining<Partial<ExecutorRegistryError>>({
        code: 'EXECUTOR_KIND_UNSUPPORTED',
        kind: 'condition',
      }),
    );
  });
});

describe('parseNodeExecutorOutcome', () => {
  it('accepts typed failure and WAITING outcomes and has no arbitrary success form', () => {
    expect(parseNodeExecutorOutcome({ status: 'FAILED', failureCode: 'provider.failed' })).toEqual({
      status: 'FAILED',
      failureCode: 'provider.failed',
    });
    expect(
      parseNodeExecutorOutcome({
        status: 'WAITING',
        reasonCode: 'approval.open',
        checkpointId: 'checkpoint-1',
        resumeToken: { generation: 1 },
      }),
    ).toMatchObject({ status: 'WAITING', checkpointId: 'checkpoint-1' });

    expect(() => parseNodeExecutorOutcome({ status: 'SUCCEEDED', output: 'trust-me' })).toThrow();
    expect(() =>
      parseNodeExecutorOutcome({
        status: 'FAILED',
        failureCode: 'provider.failed',
        unexpected: true,
      }),
    ).toThrow();
    expect(() =>
      parseNodeExecutorOutcome({ status: 'UNCERTAIN', reasonCode: 'contains a raw sentence' }),
    ).toThrow();
  });
});
