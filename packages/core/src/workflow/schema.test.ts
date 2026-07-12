import { describe, expect, it } from 'vitest';

import {
  WorkflowCapabilitySnapshotV1Schema,
  WorkflowCompilePolicySnapshotV1Schema,
  WorkflowDraftV1Schema,
  WorkflowSourceV1Schema,
} from './schema.js';

describe('workflow v1 strict schemas', () => {
  it('accepts a strict beaver.ai/v1 source and applies bounded defaults', () => {
    const parsed = WorkflowSourceV1Schema.parse({
      apiVersion: 'beaver.ai/v1',
      kind: 'Workflow',
      metadata: { name: 'verified-change' },
      spec: {
        nodes: {
          code: {
            kind: 'agent',
            role: 'coder',
            prompt: 'Implement the change.',
          },
        },
      },
    });

    expect(parsed.spec.policy).toEqual({
      maxParallel: 1,
      dataClass: 'source-code',
      approval: 'medium-risk-and-above',
    });
    expect(parsed.spec.nodes.code?.retry.maxAttempts).toBe(3);
    expect(parsed.spec.nodes.code?.timeoutMs).toBe(300_000);
  });

  it('rejects unknown envelope, node, policy, and capability fields', () => {
    expect(
      WorkflowSourceV1Schema.safeParse({
        apiVersion: 'beaver.ai/v1',
        kind: 'Workflow',
        metadata: { name: 'strict', surprise: true },
        spec: { nodes: {} },
      }).success,
    ).toBe(false);
    expect(
      WorkflowDraftV1Schema.safeParse({
        definitionName: 'strict',
        nodes: [{ nodeKey: 'code', kind: 'command', commandPolicyId: 'verify', shell: true }],
      }).success,
    ).toBe(false);
    expect(
      WorkflowCompilePolicySnapshotV1Schema.safeParse({
        ...policySnapshot(),
        permitAnything: true,
      }).success,
    ).toBe(false);
    expect(
      WorkflowCapabilitySnapshotV1Schema.safeParse({
        snapshotId: 'caps-v1',
        availableCapabilities: ['telepathy'],
        availableCredentialRefs: [],
      }).success,
    ).toBe(false);
  });

  it('requires bounded map controls and an exact subworkflow hash', () => {
    const map = WorkflowDraftV1Schema.safeParse({
      definitionName: 'map',
      nodes: [
        {
          nodeKey: 'fan-out',
          kind: 'map-agent',
          over: { kind: 'literal', value: [] },
          itemType: 'json',
          role: 'coder',
          prompt: 'Process item.',
        },
      ],
    });
    expect(map.success).toBe(false);

    const subworkflow = WorkflowDraftV1Schema.safeParse({
      definitionName: 'sub',
      nodes: [
        {
          nodeKey: 'child',
          kind: 'subworkflow',
          definitionId: 'child-workflow',
          versionId: 'child-v1',
          irHash: 'not-a-hash',
        },
      ],
    });
    expect(subworkflow.success).toBe(false);
  });
});

function policySnapshot() {
  return {
    snapshotId: 'policy-v1',
    maxParallel: 4,
    maxAttemptsPerNode: 3,
    maxTimeoutMs: 300_000,
    maxMapItems: 100,
    maxMapConcurrency: 4,
    allowedNodeKinds: ['agent'],
    allowedDataClasses: ['source-code'],
  };
}
