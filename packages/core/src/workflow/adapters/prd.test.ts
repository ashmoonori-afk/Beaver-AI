import { describe, expect, it, vi } from 'vitest';

import { WorkflowCompileError } from '../errors.js';
import { WorkflowAdapterError } from './common.js';
import { compilePlanWorkflowV1 } from './plan.js';
import { compilePrdWorkflowV1 } from './prd.js';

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

const ACCEPTANCE = ['Implement the requested behavior.', 'Verify the requested behavior.'] as const;

function frozenPrd() {
  return {
    apiVersion: 'beaver.prd/v1',
    kind: 'FrozenPrd',
    goal: 'Verified change',
    markdownUtf8: [
      '# Verified change',
      '',
      '## Acceptance',
      `- [x] ${ACCEPTANCE[0]}`,
      `- [ ] ${ACCEPTANCE[1]}`,
      '',
      '## Risks',
      '- None.',
      '',
    ].join('\n'),
  };
}

function plan() {
  return {
    version: 1,
    goal: 'Verified change',
    tasks: [
      {
        id: 'implementation',
        role: 'coder',
        goal: ACCEPTANCE[0],
        prompt: ACCEPTANCE[0],
        dependsOn: [],
        acceptanceCriteria: [ACCEPTANCE[0]],
        capabilitiesNeeded: ['file-edit'],
      },
      {
        id: 'verification',
        role: 'coder',
        goal: ACCEPTANCE[1],
        prompt: ACCEPTANCE[1],
        dependsOn: ['implementation'],
        acceptanceCriteria: [ACCEPTANCE[1]],
        capabilitiesNeeded: ['file-edit'],
      },
    ],
    createdAt: '2026-07-12T00:00:00.000Z',
  };
}

function snapshot(kind: 'plan' | 'prd', document: unknown) {
  return {
    artifactId: `${kind}-artifact-v1`,
    kind,
    format: `${kind}-json`,
    bodyUtf8: JSON.stringify(document),
  };
}

function compilePrd(document: unknown = frozenPrd()) {
  return compilePrdWorkflowV1({
    frozenPrd: document,
    sourceSnapshot: snapshot('prd', document),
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

describe('compilePrdWorkflowV1', () => {
  it('makes semantically equivalent Plan and frozen PRD sources compile to the same IR', () => {
    const planDocument = plan();
    const prdDocument = frozenPrd();
    const fromPlan = compilePlanWorkflowV1({
      plan: planDocument,
      sourceSnapshot: snapshot('plan', planDocument),
      policySnapshot,
      capabilitySnapshot,
    });
    const fromPrd = compilePrd(prdDocument);

    expect(fromPrd.compiled.ir).toEqual(fromPlan.compiled.ir);
    expect(fromPrd.compiled.canonicalIrJson).toBe(fromPlan.compiled.canonicalIrJson);
    expect(fromPrd.receipt.normalizedDraftHash).toBe(fromPlan.receipt.normalizedDraftHash);
    expect(fromPrd.compiled.adapter.id).toBe('beaver.prd');
    expect(fromPlan.compiled.adapter.id).toBe('beaver.plan');
    expect(fromPrd.compiled.source.sourceHash).not.toBe(fromPlan.compiled.source.sourceHash);
    expect(fromPrd.receipt.provenance.nodeSources).toEqual([
      { nodeKey: 'task-0001', acceptanceIndex: 0, checkedAtCompile: true },
      { nodeKey: 'task-0002', acceptanceIndex: 1, checkedAtCompile: false },
    ]);
  });

  it('materializes every checklist item as a lexical task and evaluator proof obligation', () => {
    const result = compilePrd();

    expect(result.compiled.ir.topologicalOrder).toEqual(['task-0001', 'task-0002']);
    expect(result.compiled.ir.nodes.map((node) => node.needs)).toEqual([[], ['task-0001']]);
    expect(
      result.compiled.ir.nodes.flatMap((node) =>
        node.obligations.map((obligation) =>
          obligation.kind === 'evaluator' ? obligation.statement : undefined,
        ),
      ),
    ).toEqual(ACCEPTANCE);
    expect(result.receipt).toMatchObject({
      adapterId: 'beaver.prd',
      adapterVersion: '1',
      sourceHash: result.compiled.source.sourceHash,
      normalizedDraftHash: result.compiled.adapter.normalizedDraftHash,
    });
  });

  it('binds the normalized frozen PRD object to exact prd-json bytes', () => {
    const source = frozenPrd();
    const changed = { ...source, goal: 'A different goal' };
    expect(() =>
      compilePrdWorkflowV1({
        frozenPrd: source,
        sourceSnapshot: snapshot('prd', changed),
        policySnapshot,
        capabilitySnapshot,
      }),
    ).toThrowError(WorkflowCompileError);
  });

  it('rejects empty and malformed Acceptance before provider, ledger, worktree, or Git effects', () => {
    const cases = [
      {
        ...frozenPrd(),
        markdownUtf8: '# Empty\n\n## Acceptance\n\n## Risks\n- None.\n',
      },
      {
        ...frozenPrd(),
        markdownUtf8: '# Malformed\n\n## Acceptance\n- [] missing inner space\n',
      },
    ];

    for (const source of cases) {
      const observed = effects();
      expect(() => {
        const result = compilePrdWorkflowV1({
          frozenPrd: source,
          sourceSnapshot: snapshot('prd', source),
          policySnapshot,
          capabilitySnapshot,
        });
        observed.provider(result);
        observed.tokenOrUsdWrite(result);
        observed.worktree(result);
        observed.git(result);
        observed.db(result);
      }).toThrowError(WorkflowAdapterError);
      for (const effect of Object.values(observed)) expect(effect).not.toHaveBeenCalled();
    }
  });

  it('does not let checkbox completion state change executable IR', () => {
    const checked = frozenPrd();
    const unchecked = {
      ...checked,
      markdownUtf8: checked.markdownUtf8.replace('- [x]', '- [ ]'),
    };
    const first = compilePrd(checked);
    const second = compilePrd(unchecked);

    expect(first.compiled.canonicalIrJson).toBe(second.compiled.canonicalIrJson);
    expect(first.receipt.sourceHash).not.toBe(second.receipt.sourceHash);
    expect(first.receipt.provenance.nodeSources[0]?.checkedAtCompile).toBe(true);
    expect(second.receipt.provenance.nodeSources[0]?.checkedAtCompile).toBe(false);
  });
});
