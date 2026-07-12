import { describe, expect, it } from 'vitest';

import type { WorkflowEventEnvelope, WorkflowEventType } from './schema.js';
import { projectWorkflowEvents } from './projection.js';

function event(
  id: number,
  type: WorkflowEventType,
  payload: Record<string, string | number>,
  node?: { logicalKey: string; nodeRunId: string; attemptId?: string },
): WorkflowEventEnvelope {
  return {
    specVersion: 'beaver.event/v1',
    id,
    type,
    occurredAt: '2026-07-12T00:00:00.000Z',
    executionId: 'execution-1',
    runId: 'run-1',
    workflowVersionId: 'workflow-version-1',
    irHash: 'sha256:ir',
    ...(node ? { node } : {}),
    correlation: {},
    source: 'test',
    payload,
  };
}

describe('projectWorkflowEvents', () => {
  it('rebuilds run, node, attempt, and checkpoint state in event-id order', () => {
    const projection = projectWorkflowEvents('run-1', [
      event(1, 'run.created', {}),
      event(2, 'run.state.changed', { from: 'PENDING', to: 'RUNNING' }),
      event(3, 'node.ready', {}, { logicalKey: 'build', nodeRunId: 'node-1' }),
      event(
        4,
        'attempt.leased',
        {},
        {
          logicalKey: 'build',
          nodeRunId: 'node-1',
          attemptId: 'attempt-1',
        },
      ),
      event(5, 'checkpoint.opened', {
        checkpointId: 'checkpoint-1',
        kind: 'plan-approval',
        ownerKind: 'run',
        ownerId: 'run-1',
        generation: 0,
        payloadDigest: 'sha256:payload',
      }),
      event(6, 'checkpoint.decided', {
        checkpointId: 'checkpoint-1',
        kind: 'plan-approval',
        ownerKind: 'run',
        ownerId: 'run-1',
        generation: 0,
        payloadDigest: 'sha256:payload',
      }),
      event(7, 'node.completed', {}, { logicalKey: 'build', nodeRunId: 'node-1' }),
      event(
        8,
        'attempt.succeeded',
        {},
        {
          logicalKey: 'build',
          nodeRunId: 'node-1',
          attemptId: 'attempt-1',
        },
      ),
      event(9, 'run.terminal', { state: 'COMPLETED' }),
    ]);

    expect(projection).toMatchObject({
      state: 'COMPLETED',
      lastEventId: 9,
      nodes: [{ nodeRunId: 'node-1', logicalKey: 'build', state: 'SUCCEEDED' }],
      attempts: [{ attemptId: 'attempt-1', nodeRunId: 'node-1', state: 'SUCCEEDED' }],
      checkpoints: [{ checkpointId: 'checkpoint-1', state: 'DECIDED' }],
    });
  });

  it('rejects timestamp-sorted or duplicated event IDs', () => {
    expect(() =>
      projectWorkflowEvents('run-1', [
        event(2, 'run.created', {}),
        event(1, 'run.state.changed', { from: 'PENDING', to: 'RUNNING' }),
      ]),
    ).toThrow(/strictly increasing/);
  });

  it('rejects a transition whose expected state disagrees with replay state', () => {
    expect(() =>
      projectWorkflowEvents('run-1', [
        event(1, 'run.created', {}),
        event(2, 'run.state.changed', { from: 'PAUSED', to: 'RUNNING' }),
      ]),
    ).toThrow(/expected PAUSED/);
  });

  it('requires attempt identity on attempt events', () => {
    expect(() =>
      projectWorkflowEvents('run-1', [
        event(1, 'attempt.started', {}, { logicalKey: 'build', nodeRunId: 'node-1' }),
      ]),
    ).toThrow(/no attempt identity/);
  });
});
