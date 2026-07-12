import { describe, expect, it, vi } from 'vitest';

import { WorkflowCompileError } from '../errors.js';
import { WorkflowAdapterError } from './common.js';
import { compilePlanWorkflowV1 } from './plan.js';

const policySnapshot = {
  snapshotId: 'policy-v1',
  maxParallel: 8,
  maxAttemptsPerNode: 5,
  maxTimeoutMs: 600_000,
  maxMapItems: 100,
  maxMapConcurrency: 8,
  allowedNodeKinds: ['agent'],
  allowedDataClasses: ['source-code'],
};

const capabilitySnapshot = {
  snapshotId: 'capabilities-v1',
  availableCapabilities: ['file-edit'],
  availableCredentialRefs: [],
};

function task(
  id: string,
  text: string,
  dependsOn: string[] = [],
  capabilitiesNeeded: string[] = ['file-edit'],
) {
  return {
    id,
    role: 'coder',
    goal: text,
    prompt: text,
    dependsOn,
    acceptanceCriteria: [text],
    capabilitiesNeeded,
  };
}

function plan() {
  return {
    version: 3,
    goal: 'Verified change',
    tasks: [
      task('z-implementation', 'Implement the requested behavior.'),
      task('a-verification', 'Verify the requested behavior.', ['z-implementation']),
    ],
    createdAt: '2026-07-12T00:00:00.000Z',
  };
}

function sourceSnapshot(document: unknown) {
  return {
    artifactId: 'plan-artifact-v3',
    kind: 'plan',
    format: 'plan-json',
    bodyUtf8: JSON.stringify(document),
  };
}

function compile(document: unknown = plan()) {
  return compilePlanWorkflowV1({
    plan: document,
    sourceSnapshot: sourceSnapshot(document),
    policySnapshot,
    capabilitySnapshot,
  });
}

function effects() {
  return {
    provider: vi.fn(),
    tokenOrUsdWrite: vi.fn(),
    worktree: vi.fn(),
    git: vi.fn(),
    db: vi.fn(),
  };
}

function expectNoEffects(record: ReturnType<typeof effects>): void {
  for (const effect of Object.values(record)) expect(effect).not.toHaveBeenCalled();
}

describe('compilePlanWorkflowV1', () => {
  it('normalizes a Plan into deterministic lexical nodes and evaluator obligations', () => {
    const first = compile();
    const second = compile();

    expect(first.compiled.canonicalIrJson).toBe(second.compiled.canonicalIrJson);
    expect(first.receipt).toEqual(second.receipt);
    expect(first.compiled.ir.topologicalOrder).toEqual(['task-0001', 'task-0002']);
    expect(first.compiled.ir.nodes).toMatchObject([
      {
        nodeKey: 'task-0001',
        needs: [],
        retry: { maxAttempts: 3, backoff: { kind: 'none' } },
        timeoutMs: 300_000,
        obligations: [
          {
            kind: 'evaluator',
            obligationId: 'acceptance-0001',
            statement: 'Implement the requested behavior.',
          },
        ],
      },
      {
        nodeKey: 'task-0002',
        needs: ['task-0001'],
        obligations: [
          {
            kind: 'evaluator',
            obligationId: 'acceptance-0001',
            statement: 'Verify the requested behavior.',
          },
        ],
      },
    ]);
    expect(first.receipt).toMatchObject({
      adapterId: 'beaver.plan',
      adapterVersion: '1',
      sourceHash: first.compiled.source.sourceHash,
      normalizedDraftHash: first.compiled.adapter.normalizedDraftHash,
      provenance: {
        sourceKind: 'plan',
        planVersion: 3,
        nodeSources: [
          { nodeKey: 'task-0001', taskId: 'z-implementation' },
          { nodeKey: 'task-0002', taskId: 'a-verification' },
        ],
      },
    });
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.receipt.provenance.nodeSources)).toBe(true);
  });

  it('binds the raw Plan object to its exact source bytes', () => {
    const document = plan();
    const changed = plan();
    changed.tasks[0]!.prompt = 'Different prompt.';

    expect(() =>
      compilePlanWorkflowV1({
        plan: document,
        sourceSnapshot: sourceSnapshot(changed),
        policySnapshot,
        capabilitySnapshot,
      }),
    ).toThrowError(WorkflowCompileError);
  });

  it('fails malformed, empty-acceptance, and unavailable-capability input before effects', () => {
    const cases: unknown[] = [
      { ...plan(), version: 0 },
      {
        ...plan(),
        tasks: [{ ...plan().tasks[0], acceptanceCriteria: [] }],
      },
      {
        ...plan(),
        tasks: [task('unsupported', 'Use the unavailable web capability.', [], ['web'])],
      },
    ];

    for (const document of cases) {
      const observed = effects();
      expect(() => {
        const result = compilePlanWorkflowV1({
          plan: document,
          sourceSnapshot: sourceSnapshot(document),
          policySnapshot,
          capabilitySnapshot,
        });
        observed.provider(result);
        observed.tokenOrUsdWrite(result);
        observed.worktree(result);
        observed.git(result);
        observed.db(result);
      }).toThrow();
      expectNoEffects(observed);
    }
  });

  it('rejects arbitrary capability strings instead of widening the public schema', () => {
    const document = {
      ...plan(),
      tasks: [task('unknown', 'Attempt an unknown capability.', [], ['shell-root'])],
    };
    expect(() => compile(document)).toThrowError(WorkflowCompileError);
  });

  it('reports Plan shape and acceptance errors as adapter input errors', () => {
    expect(() => compile({ ...plan(), tasks: [] })).toThrowError(WorkflowAdapterError);
    expect(() =>
      compile({
        ...plan(),
        tasks: [{ ...plan().tasks[0], acceptanceCriteria: ['   '] }],
      }),
    ).toThrowError(WorkflowAdapterError);
  });
});
