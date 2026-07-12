import { z } from 'zod';

import type { Db } from '../workspace/db.js';

import { listWorkflowEventsSince } from './follow.js';
import {
  WorkflowRunStateSchema,
  type WorkflowEventEnvelope,
  type WorkflowRunState,
} from './schema.js';

const RunStateChangedPayloadSchema = z
  .object({ from: WorkflowRunStateSchema, to: WorkflowRunStateSchema })
  .passthrough();
const RunTerminalPayloadSchema = z
  .object({ state: z.enum(['COMPLETED', 'FAILED', 'ABORTED']) })
  .passthrough();
const CheckpointPayloadSchema = z
  .object({
    checkpointId: z.string().min(1),
    kind: z.string().min(1),
    ownerKind: z.enum(['run', 'node', 'effect']),
    ownerId: z.string().min(1),
    generation: z.number().int().nonnegative(),
    payloadDigest: z.string().min(1),
  })
  .passthrough();

export type ProjectedNodeState =
  | 'PENDING'
  | 'READY'
  | 'RUNNING'
  | 'WAITING_APPROVAL'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'CANCELLED'
  | 'UNCERTAIN';

export type ProjectedAttemptState =
  | 'PENDING'
  | 'LEASED'
  | 'RUNNING'
  | 'WAITING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'CANCELLED'
  | 'UNCERTAIN';

export interface WorkflowProjectionV1 {
  specVersion: 'beaver.projection/v1';
  runId: string;
  state: WorkflowRunState;
  lastEventId: number;
  nodes: Array<{ nodeRunId: string; logicalKey: string; state: ProjectedNodeState }>;
  attempts: Array<{ attemptId: string; nodeRunId: string; state: ProjectedAttemptState }>;
  checkpoints: Array<{
    checkpointId: string;
    kind: string;
    ownerKind: 'run' | 'node' | 'effect';
    ownerId: string;
    generation: number;
    payloadDigest: string;
    state: 'OPEN' | 'DECIDED' | 'EXPIRED' | 'CANCELLED';
  }>;
}

const NODE_STATES = {
  'node.ready': 'READY',
  'node.started': 'RUNNING',
  'node.waiting': 'WAITING_APPROVAL',
  'node.completed': 'SUCCEEDED',
  'node.failed': 'FAILED',
  'node.cancelled': 'CANCELLED',
  'node.uncertain': 'UNCERTAIN',
} as const;

const ATTEMPT_STATES = {
  'attempt.leased': 'LEASED',
  'attempt.recovered': 'LEASED',
  'attempt.started': 'RUNNING',
  'attempt.waiting': 'WAITING',
  'attempt.succeeded': 'SUCCEEDED',
  'attempt.failed': 'FAILED',
  'attempt.cancelled': 'CANCELLED',
  'attempt.uncertain': 'UNCERTAIN',
} as const;

const CHECKPOINT_STATES = {
  'checkpoint.opened': 'OPEN',
  'checkpoint.decided': 'DECIDED',
  'checkpoint.expired': 'EXPIRED',
  'checkpoint.cancelled': 'CANCELLED',
} as const;

export function projectWorkflowEvents(
  runId: string,
  events: readonly WorkflowEventEnvelope[],
): WorkflowProjectionV1 {
  let state: WorkflowRunState = 'PENDING';
  let lastEventId = 0;
  const nodes = new Map<
    string,
    { nodeRunId: string; logicalKey: string; state: ProjectedNodeState }
  >();
  const attempts = new Map<
    string,
    { attemptId: string; nodeRunId: string; state: ProjectedAttemptState }
  >();
  const checkpoints = new Map<string, WorkflowProjectionV1['checkpoints'][number]>();

  for (const event of events) {
    if (event.runId !== runId) {
      throw new Error(`projectWorkflowEvents: event ${event.id} belongs to run '${event.runId}'`);
    }
    if (event.id <= lastEventId) {
      throw new Error(
        `projectWorkflowEvents: event ids are not strictly increasing at ${event.id}`,
      );
    }
    lastEventId = event.id;

    if (event.type === 'run.created') {
      state = 'PENDING';
      continue;
    }
    if (event.type === 'run.state.changed') {
      const transition = RunStateChangedPayloadSchema.parse(event.payload);
      if (state !== transition.from) {
        throw new Error(
          `projectWorkflowEvents: run transition expected ${transition.from}, projected ${state}`,
        );
      }
      state = transition.to;
      continue;
    }
    if (event.type === 'run.cancellation.requested') {
      state = 'CANCEL_REQUESTED';
      continue;
    }
    if (event.type === 'run.terminal') {
      state = RunTerminalPayloadSchema.parse(event.payload).state;
      continue;
    }

    const nodeState = NODE_STATES[event.type as keyof typeof NODE_STATES];
    if (nodeState) {
      if (!event.node) throw new Error(`projectWorkflowEvents: ${event.type} has no node identity`);
      nodes.set(event.node.nodeRunId, {
        nodeRunId: event.node.nodeRunId,
        logicalKey: event.node.logicalKey,
        state: nodeState,
      });
      continue;
    }

    const attemptState = ATTEMPT_STATES[event.type as keyof typeof ATTEMPT_STATES];
    if (attemptState) {
      if (!event.node?.attemptId) {
        throw new Error(`projectWorkflowEvents: ${event.type} has no attempt identity`);
      }
      attempts.set(event.node.attemptId, {
        attemptId: event.node.attemptId,
        nodeRunId: event.node.nodeRunId,
        state: attemptState,
      });
      continue;
    }

    const checkpointState = CHECKPOINT_STATES[event.type as keyof typeof CHECKPOINT_STATES];
    if (checkpointState) {
      const checkpoint = CheckpointPayloadSchema.parse(event.payload);
      checkpoints.set(checkpoint.checkpointId, {
        ...checkpoint,
        state: checkpointState,
      });
    }
  }

  return {
    specVersion: 'beaver.projection/v1',
    runId,
    state,
    lastEventId,
    nodes: [...nodes.values()].sort((left, right) => left.nodeRunId.localeCompare(right.nodeRunId)),
    attempts: [...attempts.values()].sort((left, right) =>
      left.attemptId.localeCompare(right.attemptId),
    ),
    checkpoints: [...checkpoints.values()].sort((left, right) =>
      left.checkpointId.localeCompare(right.checkpointId),
    ),
  };
}

export function rebuildWorkflowProjection(db: Db, runId: string): WorkflowProjectionV1 {
  return projectWorkflowEvents(runId, listWorkflowEventsSince(db, runId, 0));
}
