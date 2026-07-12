import type { SQLInputValue } from 'node:sqlite';

import { appendWorkflowEvent, workflowEventFromRow } from '../events/append.js';
import type { WorkflowEventEnvelope, WorkflowRunState } from '../events/schema.js';
import { withRunLeaseFence, type RunLease } from '../runtime/lease.js';
import { deepFreeze } from '../workflow/canonical-json.js';
import {
  CompiledWorkflowIRV1Schema,
  type WorkflowNodeDraft,
  type WorkflowRetryReason,
} from '../workflow/schema.js';
import type { Db } from '../workspace/db.js';
import { EventRowSchema } from '../workspace/dao/events.js';

import {
  DurableSchedulerError,
  runSchedulerTick,
  type RunSchedulerTickInput,
  type SchedulerTickResult,
} from './durable-scheduler.js';
import { convergeCancellationSettlement } from './recovery.js';

export type RunCoordinatorErrorCode =
  | 'COORDINATOR_INVALID_ARGUMENT'
  | 'COORDINATOR_RUN_NOT_FOUND'
  | 'COORDINATOR_RUNTIME_IDENTITY_MISMATCH'
  | 'COORDINATOR_STATE_CHANGED'
  | 'COORDINATOR_TERMINAL_HISTORY_INVALID'
  | 'COORDINATOR_TERMINAL_COMMIT_REJECTED';

export class RunCoordinatorError extends Error {
  override readonly name = 'RunCoordinatorError';

  constructor(
    readonly code: RunCoordinatorErrorCode,
    readonly runId: string,
    readonly reason: string,
  ) {
    super(`${code}: ${runId}: ${reason}`);
  }
}

export interface CoordinateDurableRunInput extends RunSchedulerTickInput {
  /** Hard upper bound on scheduler waves executed by this invocation. */
  readonly maxTicks: number;
}

export type CoordinatedRunState =
  | 'WAITING_APPROVAL'
  | 'PAUSED'
  | 'CANCEL_REQUESTED'
  | 'UNCERTAIN'
  | 'COMPLETED'
  | 'FAILED'
  | 'ABORTED';

export interface RunCoordinatorReceipt {
  readonly schemaVersion: 'beaver.run-coordinator-receipt/v1';
  readonly runId: string;
  readonly state: CoordinatedRunState;
  readonly disposition: 'SUSPENDED' | 'TERMINAL';
  readonly reasonCode: string;
  readonly ticks: number;
  readonly readyNodesObserved: number;
  readonly eventId: number | null;
  readonly lastEventId: number;
  readonly wakeAt: string | null;
  readonly leaseOwner: string;
  readonly leaseEpoch: number;
  readonly idempotentReplay: boolean;
}

interface CoordinatorRunRow {
  readonly id: string;
  readonly status: WorkflowRunState;
  readonly execution_id: string | null;
  readonly workflow_version_id: string | null;
  readonly ir_hash: string | null;
  readonly runtime_schema_version: string;
  readonly lease_owner: string | null;
  readonly lease_epoch: number;
  readonly lease_expires_at: string | null;
  readonly cancellation_requested_at: string | null;
}

interface CountRow {
  readonly count: number;
}

interface CoordinatorSnapshot {
  readonly run: CoordinatorRunRow & {
    readonly execution_id: string;
    readonly workflow_version_id: string;
    readonly ir_hash: string;
  };
  readonly totalNodes: number;
  readonly succeededNodes: number;
  readonly failedNodes: number;
  readonly cancelledNodes: number;
  readonly waitingNodes: number;
  readonly uncertainNodes: number;
  readonly unprovenSucceededNodes: number;
  readonly activeAttempts: number;
  readonly uncertainAttempts: number;
  readonly activeInvocations: number;
  readonly uncertainInvocations: number;
  readonly activeEffects: number;
  readonly uncertainEffects: number;
  readonly activeWorkspaces: number;
  readonly uncertainWorkspaces: number;
  readonly activeCapabilities: number;
  readonly activeHookSessions: number;
  readonly openCheckpoints: number;
  readonly nextWakeAt: string | null;
}

interface StopContext {
  readonly ticks: number;
  readonly readyNodesObserved: number;
}

interface StateTransitionResult<
  State extends 'RUNNING' | 'WAITING_APPROVAL' | 'PAUSED' | 'UNCERTAIN' =
    | 'RUNNING'
    | 'WAITING_APPROVAL'
    | 'PAUSED'
    | 'UNCERTAIN',
> {
  readonly event: WorkflowEventEnvelope;
  readonly state: State;
}

const ACTIVE_ATTEMPT_STATES = ['PENDING', 'LEASED', 'RUNNING', 'WAITING'] as const;
const ACTIVE_INVOCATION_STATES = ['PREPARED', 'RUNNING'] as const;
const ACTIVE_WORKSPACE_STATES = ['ALLOCATED', 'DIRTY', 'COMMITTED'] as const;
const TERMINAL_RUN_STATES = new Set<WorkflowRunState>(['COMPLETED', 'FAILED', 'ABORTED']);

/**
 * Drive deterministic scheduler waves until the run reaches one durable stop
 * condition. This layer never executes an effect itself: executor callbacks
 * remain owned by runSchedulerTick, while this coordinator owns only run-level
 * classification and fenced event/projection commits.
 */
export async function coordinateDurableRun(
  db: Db,
  input: CoordinateDurableRunInput,
): Promise<RunCoordinatorReceipt> {
  assertCoordinatorInput(input);
  const runId = input.runLease.runId;
  let ticks = 0;
  let readyNodesObserved = 0;

  const initialRow = requireRun(db, runId);
  const terminalReplay = readTerminalReplay(db, initialRow, input.runLease, {
    ticks,
    readyNodesObserved,
  });
  if (terminalReplay) return terminalReplay;

  let now = coordinatorNow(runId, input.now());
  let snapshot = readFencedSnapshot(db, input.runLease, now);

  if (snapshot.run.status === 'CANCEL_REQUESTED') {
    return settleCancellation(db, input.runLease, snapshot, now, {
      ticks,
      readyNodesObserved,
    });
  }
  if (snapshot.run.status === 'UNCERTAIN') {
    return suspendedReceipt(
      db,
      input.runLease,
      now,
      'UNCERTAIN',
      'coordinator.reconciliation-required',
      {
        ticks,
        readyNodesObserved,
      },
    );
  }
  if (snapshot.openCheckpoints > 0) {
    if (snapshot.run.status === 'WAITING_APPROVAL') {
      return suspendedReceipt(
        db,
        input.runLease,
        now,
        'WAITING_APPROVAL',
        'coordinator.approval-open',
        {
          ticks,
          readyNodesObserved,
        },
      );
    }
    const transition = transitionRunState(db, {
      lease: input.runLease,
      now,
      from: snapshot.run.status,
      to: 'WAITING_APPROVAL',
      reasonCode: 'coordinator.approval-open',
    });
    return receiptFromTransition(db, input.runLease, transition, {
      ticks,
      readyNodesObserved,
    });
  }
  if (
    snapshot.run.status === 'PAUSED' &&
    snapshot.nextWakeAt !== null &&
    snapshot.nextWakeAt > now
  ) {
    return suspendedReceipt(
      db,
      input.runLease,
      now,
      'PAUSED',
      'coordinator.not-ready-yet',
      {
        ticks,
        readyNodesObserved,
      },
      snapshot.nextWakeAt,
    );
  }
  if (snapshot.run.status === 'WAITING_APPROVAL' || snapshot.run.status === 'PAUSED') {
    transitionRunState(db, {
      lease: input.runLease,
      now,
      from: snapshot.run.status,
      to: 'RUNNING',
      reasonCode: 'coordinator.resumed',
    });
  } else if (snapshot.run.status === 'PENDING') {
    transitionRunState(db, {
      lease: input.runLease,
      now,
      from: 'PENDING',
      to: 'RUNNING',
      reasonCode: 'coordinator.started',
    });
  } else if (snapshot.run.status !== 'RUNNING') {
    throw coordinatorError(
      'COORDINATOR_STATE_CHANGED',
      runId,
      `run status ${snapshot.run.status} cannot be coordinated`,
    );
  }

  while (ticks < input.maxTicks) {
    ticks += 1;
    let tick: SchedulerTickResult;
    try {
      tick = await runSchedulerTick(db, input);
    } catch (error) {
      now = coordinatorNow(runId, input.now());
      const current = requireRun(db, runId);
      const racedTerminal = readTerminalReplay(db, current, input.runLease, {
        ticks,
        readyNodesObserved,
      });
      if (racedTerminal) return racedTerminal;

      snapshot = readFencedSnapshot(db, input.runLease, now);
      if (snapshot.run.status === 'CANCEL_REQUESTED') {
        return settleCancellation(db, input.runLease, snapshot, now, {
          ticks,
          readyNodesObserved,
        });
      }
      if (error instanceof DurableSchedulerError && error.code === 'SCHEDULER_APPROVAL_PENDING') {
        const transition = transitionRunState(db, {
          lease: input.runLease,
          now,
          from: snapshot.run.status,
          to: 'WAITING_APPROVAL',
          reasonCode: 'coordinator.approval-open',
        });
        return receiptFromTransition(db, input.runLease, transition, {
          ticks,
          readyNodesObserved,
        });
      }
      if (hasUncertainty(snapshot)) {
        return transitionToUncertain(
          db,
          input.runLease,
          snapshot,
          now,
          {
            ticks,
            readyNodesObserved,
          },
          'coordinator.scheduler-uncertain',
        );
      }
      if (hasSettlementBlockers(snapshot)) {
        const transition = transitionRunState(db, {
          lease: input.runLease,
          now,
          from: snapshot.run.status,
          to: 'PAUSED',
          reasonCode: 'coordinator.scheduler-error-settlement-pending',
        });
        return receiptFromTransition(
          db,
          input.runLease,
          transition,
          {
            ticks,
            readyNodesObserved,
          },
          snapshot.nextWakeAt,
        );
      }
      return commitRunTerminal(db, {
        lease: input.runLease,
        now,
        expectedStatus: snapshot.run.status,
        state: 'FAILED',
        reasonCode: 'coordinator.scheduler-failed',
        ticks,
        readyNodesObserved,
      });
    }

    readyNodesObserved += tick.ready.length;
    now = coordinatorNow(runId, input.now());
    snapshot = readFencedSnapshot(db, input.runLease, now);
    const stop = classifyAfterTick(db, input.runLease, snapshot, tick, now, {
      ticks,
      readyNodesObserved,
    });
    if (stop) return stop;
  }

  now = coordinatorNow(runId, input.now());
  snapshot = readFencedSnapshot(db, input.runLease, now);
  if (snapshot.run.status === 'CANCEL_REQUESTED') {
    return settleCancellation(db, input.runLease, snapshot, now, {
      ticks,
      readyNodesObserved,
    });
  }
  if (hasUncertainty(snapshot)) {
    return transitionToUncertain(
      db,
      input.runLease,
      snapshot,
      now,
      {
        ticks,
        readyNodesObserved,
      },
      'coordinator.tick-limit-uncertain',
    );
  }
  const transition = transitionRunState(db, {
    lease: input.runLease,
    now,
    from: snapshot.run.status,
    to: 'PAUSED',
    reasonCode: 'coordinator.tick-limit-reached',
  });
  return receiptFromTransition(
    db,
    input.runLease,
    transition,
    {
      ticks,
      readyNodesObserved,
    },
    snapshot.nextWakeAt,
  );
}

function classifyAfterTick(
  db: Db,
  lease: RunLease,
  snapshot: CoordinatorSnapshot,
  tick: SchedulerTickResult,
  now: string,
  context: StopContext,
): RunCoordinatorReceipt | null {
  if (snapshot.run.status === 'CANCEL_REQUESTED') {
    return settleCancellation(db, lease, snapshot, now, context);
  }
  if (snapshot.run.status !== 'RUNNING') {
    throw coordinatorError(
      'COORDINATOR_STATE_CHANGED',
      lease.runId,
      `scheduler returned while run status was ${snapshot.run.status}`,
    );
  }
  if (hasUncertainty(snapshot)) {
    return transitionToUncertain(
      db,
      lease,
      snapshot,
      now,
      context,
      'coordinator.runtime-uncertain',
    );
  }
  if (snapshot.openCheckpoints > 0) {
    const transition = transitionRunState(db, {
      lease,
      now,
      from: 'RUNNING',
      to: 'WAITING_APPROVAL',
      reasonCode: 'coordinator.approval-open',
    });
    return receiptFromTransition(db, lease, transition, context);
  }
  if (snapshot.totalNodes > 0 && snapshot.succeededNodes === snapshot.totalNodes) {
    if (snapshot.unprovenSucceededNodes > 0 || hasSettlementBlockers(snapshot)) {
      const transition = transitionRunState(db, {
        lease,
        now,
        from: 'RUNNING',
        to: 'PAUSED',
        reasonCode: 'coordinator.success-settlement-pending',
      });
      return receiptFromTransition(db, lease, transition, context, snapshot.nextWakeAt);
    }
    return commitRunTerminal(db, {
      lease,
      now,
      expectedStatus: 'RUNNING',
      state: 'COMPLETED',
      reasonCode: 'coordinator.all-nodes-proven',
      ...context,
    });
  }
  if (snapshot.failedNodes > 0 || snapshot.cancelledNodes > 0) {
    if (hasSettlementBlockers(snapshot)) {
      const transition = transitionRunState(db, {
        lease,
        now,
        from: 'RUNNING',
        to: 'PAUSED',
        reasonCode: 'coordinator.failure-settlement-pending',
      });
      return receiptFromTransition(db, lease, transition, context, snapshot.nextWakeAt);
    }
    return commitRunTerminal(db, {
      lease,
      now,
      expectedStatus: 'RUNNING',
      state: 'FAILED',
      reasonCode: 'coordinator.node-failed',
      ...context,
    });
  }
  if (
    snapshot.waitingNodes > 0 ||
    snapshot.activeAttempts > 0 ||
    (snapshot.nextWakeAt !== null && snapshot.nextWakeAt > now)
  ) {
    const transition = transitionRunState(db, {
      lease,
      now,
      from: 'RUNNING',
      to: 'PAUSED',
      reasonCode:
        snapshot.nextWakeAt !== null && snapshot.nextWakeAt > now
          ? 'coordinator.not-ready-yet'
          : 'coordinator.live-worker-waiting',
    });
    return receiptFromTransition(db, lease, transition, context, snapshot.nextWakeAt);
  }
  if (tick.ready.length === 0) {
    return commitRunTerminal(db, {
      lease,
      now,
      expectedStatus: 'RUNNING',
      state: 'FAILED',
      reasonCode: 'coordinator.no-ready-deadlock',
      ...context,
    });
  }
  return null;
}

function settleCancellation(
  db: Db,
  lease: RunLease,
  snapshot: CoordinatorSnapshot,
  now: string,
  context: StopContext,
): RunCoordinatorReceipt {
  if (snapshot.run.status !== 'CANCEL_REQUESTED') {
    throw coordinatorError(
      'COORDINATOR_STATE_CHANGED',
      lease.runId,
      'cancellation settlement requires CANCEL_REQUESTED exactly',
    );
  }
  const convergence = convergeCancellationSettlement(db, { lease, now });
  const converged = readFencedSnapshot(db, lease, now);
  if (convergence.disposition === 'WAITING') {
    const typedSettlementEventWritten =
      convergence.cancelledAttemptIds.length > 0 ||
      convergence.uncertainAttemptIds.length > 0 ||
      convergence.cancelledNodeRunIds.length > 0 ||
      convergence.uncertainNodeRunIds.length > 0 ||
      convergence.cancelledCheckpointIds.length > 0;
    const anySettlementWrite =
      typedSettlementEventWritten ||
      convergence.settledCapabilityLeaseIds.length > 0 ||
      convergence.settledHookSessionIds.length > 0;
    const eventId = typedSettlementEventWritten ? convergence.lastSettlementEventId : null;
    return suspendedReceipt(
      db,
      lease,
      now,
      'CANCEL_REQUESTED',
      'coordinator.cancellation-settlement-pending',
      context,
      convergence.nextWakeAt ?? converged.nextWakeAt,
      { eventId, idempotentReplay: !anySettlementWrite },
    );
  }
  if (convergence.disposition === 'UNCERTAIN' || hasUncertainty(converged)) {
    return transitionToUncertain(
      db,
      lease,
      converged,
      now,
      context,
      'coordinator.cancellation-uncertain',
    );
  }
  if (hasSettlementBlockers(converged)) {
    return suspendedReceipt(
      db,
      lease,
      now,
      'CANCEL_REQUESTED',
      'coordinator.cancellation-settlement-pending',
      context,
      convergence.nextWakeAt ?? converged.nextWakeAt,
    );
  }
  return commitRunTerminal(db, {
    lease,
    now,
    expectedStatus: 'CANCEL_REQUESTED',
    state: 'ABORTED',
    reasonCode: 'coordinator.cancellation-settled',
    ...context,
  });
}

function transitionToUncertain(
  db: Db,
  lease: RunLease,
  snapshot: CoordinatorSnapshot,
  now: string,
  context: StopContext,
  reasonCode: string,
): RunCoordinatorReceipt {
  const transition = transitionRunState(db, {
    lease,
    now,
    from: snapshot.run.status,
    to: 'UNCERTAIN',
    reasonCode,
  });
  return receiptFromTransition(db, lease, transition, context);
}

function transitionRunState<State extends 'RUNNING' | 'WAITING_APPROVAL' | 'PAUSED' | 'UNCERTAIN'>(
  db: Db,
  input: {
    readonly lease: RunLease;
    readonly now: string;
    readonly from: WorkflowRunState;
    readonly to: State;
    readonly reasonCode: string;
  },
): StateTransitionResult<State> {
  return withRunLeaseFence(db, { lease: input.lease, now: input.now }, (transaction) => {
    const run = requireRuntimeRun(transaction, input.lease.runId);
    if (run.status !== input.from) {
      throw coordinatorError(
        'COORDINATOR_STATE_CHANGED',
        run.id,
        `expected ${input.from}, observed ${run.status}`,
      );
    }
    assertNoTerminalEvent(transaction, run.id);
    const event = appendWorkflowEvent(
      transaction,
      {
        specVersion: 'beaver.event/v1',
        type: 'run.state.changed',
        occurredAt: input.now,
        executionId: run.execution_id,
        runId: run.id,
        workflowVersionId: run.workflow_version_id,
        irHash: run.ir_hash,
        correlation: {},
        source: 'scheduler:coordinator',
        payload: {
          from: input.from,
          to: input.to,
          reasonCode: input.reasonCode,
          leaseEpoch: input.lease.epoch,
        },
      },
      {
        project: (_event, projection) => {
          const release = input.to !== 'RUNNING';
          const result = projection
            .prepare(
              `UPDATE runs
               SET status = ?, ended_at = NULL,
                   lease_owner = CASE WHEN ? THEN NULL ELSE lease_owner END,
                   lease_expires_at = CASE WHEN ? THEN NULL ELSE lease_expires_at END
               WHERE id = ? AND status = ?
                 AND lease_owner = ? AND lease_epoch = ? AND lease_expires_at > ?`,
            )
            .run(
              input.to,
              release ? 1 : 0,
              release ? 1 : 0,
              run.id,
              input.from,
              input.lease.owner,
              input.lease.epoch,
              input.now,
            );
          if (result.changes !== 1) {
            throw coordinatorError(
              'COORDINATOR_STATE_CHANGED',
              run.id,
              'run state transition lost its status or lease CAS',
            );
          }
        },
      },
    );
    return deepFreeze({ event, state: input.to });
  });
}

function commitRunTerminal(
  db: Db,
  input: {
    readonly lease: RunLease;
    readonly now: string;
    readonly expectedStatus: WorkflowRunState;
    readonly state: 'COMPLETED' | 'FAILED' | 'ABORTED';
    readonly reasonCode: string;
    readonly ticks: number;
    readonly readyNodesObserved: number;
  },
): RunCoordinatorReceipt {
  return withRunLeaseFence(db, { lease: input.lease, now: input.now }, (transaction) => {
    const run = requireRuntimeRun(transaction, input.lease.runId);
    if (run.status !== input.expectedStatus) {
      throw coordinatorError(
        'COORDINATOR_TERMINAL_COMMIT_REJECTED',
        run.id,
        `expected ${input.expectedStatus}, observed ${run.status}`,
      );
    }
    assertNoTerminalEvent(transaction, run.id);
    const snapshot = readSnapshot(transaction, run.id, input.now);
    assertTerminalReady(snapshot, input.state);

    const event = appendWorkflowEvent(
      transaction,
      {
        specVersion: 'beaver.event/v1',
        type: 'run.terminal',
        occurredAt: input.now,
        executionId: run.execution_id,
        runId: run.id,
        workflowVersionId: run.workflow_version_id,
        irHash: run.ir_hash,
        correlation: {},
        source: 'scheduler:coordinator',
        payload: {
          state: input.state,
          reasonCode: input.reasonCode,
          leaseEpoch: input.lease.epoch,
        },
      },
      {
        project: (_event, projection) => {
          const cancellationClause =
            input.state === 'COMPLETED' ? 'AND cancellation_requested_at IS NULL' : '';
          const result = projection
            .prepare(
              `UPDATE runs
               SET status = ?, ended_at = ?, lease_owner = NULL, lease_expires_at = NULL
               WHERE id = ? AND status = ?
                 AND lease_owner = ? AND lease_epoch = ? AND lease_expires_at > ?
                 ${cancellationClause}`,
            )
            .run(
              input.state,
              input.now,
              run.id,
              input.expectedStatus,
              input.lease.owner,
              input.lease.epoch,
              input.now,
            );
          if (result.changes !== 1) {
            throw coordinatorError(
              'COORDINATOR_TERMINAL_COMMIT_REJECTED',
              run.id,
              'terminal projection lost its status, cancellation, or lease CAS',
            );
          }
        },
      },
    );
    assertTerminalIsLastAndUnique(transaction, run.id, event.id);
    return makeReceipt(transaction, input.lease, {
      state: input.state,
      disposition: 'TERMINAL',
      reasonCode: input.reasonCode,
      ticks: input.ticks,
      readyNodesObserved: input.readyNodesObserved,
      eventId: event.id,
      wakeAt: null,
      idempotentReplay: false,
    });
  });
}

function assertTerminalReady(
  snapshot: CoordinatorSnapshot,
  state: 'COMPLETED' | 'FAILED' | 'ABORTED',
): void {
  if (hasUncertainty(snapshot) || hasSettlementBlockers(snapshot)) {
    throw coordinatorError(
      'COORDINATOR_TERMINAL_COMMIT_REJECTED',
      snapshot.run.id,
      'terminalization requires all runtime resources to be settled',
    );
  }
  if (state === 'COMPLETED') {
    if (
      snapshot.run.status !== 'RUNNING' ||
      snapshot.run.cancellation_requested_at !== null ||
      snapshot.totalNodes < 1 ||
      snapshot.succeededNodes !== snapshot.totalNodes ||
      snapshot.unprovenSucceededNodes !== 0
    ) {
      throw coordinatorError(
        'COORDINATOR_TERMINAL_COMMIT_REJECTED',
        snapshot.run.id,
        'COMPLETED requires every materialized node to have exact passing evidence',
      );
    }
    return;
  }
  if (state === 'ABORTED' && snapshot.run.status !== 'CANCEL_REQUESTED') {
    throw coordinatorError(
      'COORDINATOR_TERMINAL_COMMIT_REJECTED',
      snapshot.run.id,
      'ABORTED requires a durable cancellation marker',
    );
  }
  if (state === 'FAILED' && snapshot.run.status !== 'RUNNING') {
    throw coordinatorError(
      'COORDINATOR_TERMINAL_COMMIT_REJECTED',
      snapshot.run.id,
      'FAILED requires RUNNING exactly',
    );
  }
}

function hasUncertainty(snapshot: CoordinatorSnapshot): boolean {
  return (
    snapshot.uncertainNodes > 0 ||
    snapshot.uncertainAttempts > 0 ||
    snapshot.uncertainInvocations > 0 ||
    snapshot.uncertainEffects > 0 ||
    snapshot.uncertainWorkspaces > 0
  );
}

function hasSettlementBlockers(snapshot: CoordinatorSnapshot): boolean {
  return (
    snapshot.activeAttempts > 0 ||
    snapshot.activeInvocations > 0 ||
    snapshot.activeEffects > 0 ||
    snapshot.activeWorkspaces > 0 ||
    snapshot.activeCapabilities > 0 ||
    snapshot.activeHookSessions > 0 ||
    snapshot.openCheckpoints > 0
  );
}

function readFencedSnapshot(db: Db, lease: RunLease, now: string): CoordinatorSnapshot {
  return withRunLeaseFence(db, { lease, now }, (transaction) =>
    readSnapshot(transaction, lease.runId, now),
  );
}

function readSnapshot(db: Db, runId: string, now: string): CoordinatorSnapshot {
  const run = requireRuntimeRun(db, runId);
  const count = (sql: string, ...parameters: SQLInputValue[]): number => {
    const row = db.prepare(sql).get(...parameters) as unknown as CountRow | undefined;
    if (!row || !Number.isSafeInteger(row.count) || row.count < 0) {
      throw coordinatorError(
        'COORDINATOR_RUNTIME_IDENTITY_MISMATCH',
        runId,
        'runtime count query returned an invalid result',
      );
    }
    return row.count;
  };

  const totalNodes = count('SELECT COUNT(*) AS count FROM node_runs WHERE run_id = ?', runId);
  const succeededNodes = count(
    "SELECT COUNT(*) AS count FROM node_runs WHERE run_id = ? AND status = 'SUCCEEDED'",
    runId,
  );
  const unprovenSucceededNodes = count(
    `SELECT COUNT(*) AS count
     FROM node_runs AS node
     WHERE node.run_id = ? AND node.status = 'SUCCEEDED'
       AND NOT EXISTS (
         SELECT 1
         FROM evidence_bundles AS bundle
         JOIN node_attempts AS attempt ON attempt.id = bundle.attempt_id
         WHERE bundle.run_id = node.run_id
           AND bundle.execution_id = ?
           AND bundle.workflow_version_id = node.workflow_version_id
           AND bundle.ir_hash = ?
           AND bundle.node_run_id = node.id
           AND bundle.node_spec_hash = node.node_spec_hash
           AND bundle.verdict = 'pass'
           AND bundle.bundle_hash = node.output_digest
           AND attempt.node_run_id = node.id
           AND attempt.status = 'SUCCEEDED'
           AND attempt.result_digest = bundle.bundle_hash
           AND attempt.lease_epoch = bundle.attempt_lease_epoch
       )`,
    runId,
    run.execution_id,
    run.ir_hash,
  );

  return deepFreeze({
    run,
    totalNodes,
    succeededNodes,
    failedNodes: count(
      "SELECT COUNT(*) AS count FROM node_runs WHERE run_id = ? AND status = 'FAILED'",
      runId,
    ),
    cancelledNodes: count(
      "SELECT COUNT(*) AS count FROM node_runs WHERE run_id = ? AND status = 'CANCELLED'",
      runId,
    ),
    waitingNodes: count(
      "SELECT COUNT(*) AS count FROM node_runs WHERE run_id = ? AND status = 'WAITING_APPROVAL'",
      runId,
    ),
    uncertainNodes: count(
      "SELECT COUNT(*) AS count FROM node_runs WHERE run_id = ? AND status = 'UNCERTAIN'",
      runId,
    ),
    unprovenSucceededNodes,
    activeAttempts: count(
      `SELECT COUNT(*) AS count
       FROM node_attempts AS attempt
       JOIN node_runs AS node ON node.id = attempt.node_run_id
       WHERE node.run_id = ? AND attempt.status IN (${ACTIVE_ATTEMPT_STATES.map(() => '?').join(', ')})`,
      runId,
      ...ACTIVE_ATTEMPT_STATES,
    ),
    uncertainAttempts: count(
      `SELECT COUNT(*) AS count
       FROM node_attempts AS attempt
       JOIN node_runs AS node ON node.id = attempt.node_run_id
       WHERE node.run_id = ? AND attempt.status = 'UNCERTAIN'`,
      runId,
    ),
    activeInvocations: count(
      `SELECT COUNT(*) AS count FROM provider_invocations
       WHERE run_id = ? AND status IN (${ACTIVE_INVOCATION_STATES.map(() => '?').join(', ')})`,
      runId,
      ...ACTIVE_INVOCATION_STATES,
    ),
    uncertainInvocations: count(
      "SELECT COUNT(*) AS count FROM provider_invocations WHERE run_id = ? AND status = 'UNCERTAIN'",
      runId,
    ),
    activeEffects: count(
      "SELECT COUNT(*) AS count FROM effect_receipts WHERE run_id = ? AND status = 'PREPARED'",
      runId,
    ),
    uncertainEffects: count(
      "SELECT COUNT(*) AS count FROM effect_receipts WHERE run_id = ? AND status = 'UNCERTAIN'",
      runId,
    ),
    activeWorkspaces: count(
      `SELECT COUNT(*) AS count
       FROM attempt_workspaces AS workspace
       JOIN node_attempts AS attempt ON attempt.id = workspace.attempt_id
       JOIN node_runs AS node ON node.id = attempt.node_run_id
       WHERE node.run_id = ? AND workspace.status IN (${ACTIVE_WORKSPACE_STATES.map(() => '?').join(', ')})`,
      runId,
      ...ACTIVE_WORKSPACE_STATES,
    ),
    uncertainWorkspaces: count(
      `SELECT COUNT(*) AS count
       FROM attempt_workspaces AS workspace
       JOIN node_attempts AS attempt ON attempt.id = workspace.attempt_id
       JOIN node_runs AS node ON node.id = attempt.node_run_id
       WHERE node.run_id = ? AND workspace.status = 'UNCERTAIN'`,
      runId,
    ),
    activeCapabilities: count(
      "SELECT COUNT(*) AS count FROM capability_leases WHERE run_id = ? AND status = 'ACTIVE'",
      runId,
    ),
    activeHookSessions: count(
      "SELECT COUNT(*) AS count FROM provider_hook_sessions WHERE run_id = ? AND status = 'ACTIVE'",
      runId,
    ),
    openCheckpoints: count(
      `SELECT COUNT(*) AS count FROM checkpoints
       WHERE run_id = ? AND (
         lifecycle_state = 'OPEN' OR
         (lifecycle_state IS NULL AND status = 'pending')
       )`,
      runId,
    ),
    nextWakeAt: readNextWakeAt(db, run, now),
  });
}

function readNextWakeAt(db: Db, run: CoordinatorSnapshot['run'], now: string): string | null {
  const candidates: string[] = [];
  const liveAttempts = db
    .prepare(
      `SELECT attempt.lease_expires_at
       FROM node_attempts AS attempt
       JOIN node_runs AS node ON node.id = attempt.node_run_id
       WHERE node.run_id = ?
         AND attempt.status IN ('LEASED', 'RUNNING', 'WAITING')
         AND attempt.lease_expires_at IS NOT NULL
         AND attempt.lease_expires_at > ?
       ORDER BY attempt.lease_expires_at`,
    )
    .all(run.id, now) as Array<{ lease_expires_at: string }>;
  for (const row of liveAttempts)
    candidates.push(normalizeStoredTimestamp(run.id, row.lease_expires_at));

  const version = db
    .prepare('SELECT ir_json FROM workflow_versions WHERE id = ? AND ir_hash = ?')
    .get(run.workflow_version_id, run.ir_hash) as { ir_json: string } | undefined;
  if (!version) {
    throw coordinatorError(
      'COORDINATOR_RUNTIME_IDENTITY_MISMATCH',
      run.id,
      'pinned workflow version is missing',
    );
  }
  let nodesByKey: ReadonlyMap<string, WorkflowNodeDraft>;
  try {
    const ir = CompiledWorkflowIRV1Schema.parse(JSON.parse(version.ir_json) as unknown);
    nodesByKey = new Map(ir.nodes.map((node) => [node.nodeKey, node] as const));
  } catch {
    throw coordinatorError(
      'COORDINATOR_RUNTIME_IDENTITY_MISMATCH',
      run.id,
      'pinned workflow IR is invalid',
    );
  }
  const failedAttempts = db
    .prepare(
      `SELECT node.node_key, attempt.ordinal, attempt.failure_code,
              attempt.created_at, attempt.ended_at
       FROM node_runs AS node
       JOIN node_attempts AS attempt ON attempt.node_run_id = node.id
       WHERE node.run_id = ? AND attempt.status = 'FAILED'
         AND attempt.ordinal = (
           SELECT MAX(latest.ordinal) FROM node_attempts AS latest
           WHERE latest.node_run_id = node.id
         )
       ORDER BY node.node_index`,
    )
    .all(run.id) as Array<{
    node_key: string;
    ordinal: number;
    failure_code: string | null;
    created_at: string;
    ended_at: string | null;
  }>;
  for (const attempt of failedAttempts) {
    const node = nodesByKey.get(attempt.node_key);
    if (
      !node ||
      attempt.ordinal >= node.retry.maxAttempts ||
      !node.retry.retryOn.includes(attempt.failure_code as WorkflowRetryReason)
    ) {
      continue;
    }
    const wakeAt = retryAvailableAt(run.id, node, attempt);
    if (wakeAt > now) candidates.push(wakeAt);
  }
  candidates.sort();
  return candidates[0] ?? null;
}

function retryAvailableAt(
  runId: string,
  node: WorkflowNodeDraft,
  attempt: {
    readonly ordinal: number;
    readonly created_at: string;
    readonly ended_at: string | null;
  },
): string {
  const base = normalizeStoredTimestamp(runId, attempt.ended_at ?? attempt.created_at);
  if (node.retry.backoff.kind === 'none') return base;
  let delayMs: number;
  if (node.retry.backoff.kind === 'fixed') {
    delayMs = node.retry.backoff.delayMs;
  } else {
    delayMs = Math.min(
      node.retry.backoff.maxDelayMs,
      node.retry.backoff.initialDelayMs *
        node.retry.backoff.multiplier ** Math.max(0, attempt.ordinal - 1),
    );
  }
  return new Date(Date.parse(base) + delayMs).toISOString();
}

function readTerminalReplay(
  db: Db,
  run: CoordinatorRunRow,
  lease: RunLease,
  context: StopContext,
): RunCoordinatorReceipt | null {
  const terminalRows = db
    .prepare(
      `SELECT * FROM events
       WHERE run_id = ? AND spec_version = 'beaver.event/v1' AND type = 'run.terminal'
       ORDER BY id`,
    )
    .all(run.id) as unknown[];
  if (!TERMINAL_RUN_STATES.has(run.status)) {
    if (terminalRows.length > 0) {
      throw coordinatorError(
        'COORDINATOR_TERMINAL_HISTORY_INVALID',
        run.id,
        'non-terminal run already has a terminal event',
      );
    }
    return null;
  }
  if (terminalRows.length !== 1) {
    throw coordinatorError(
      'COORDINATOR_TERMINAL_HISTORY_INVALID',
      run.id,
      `terminal run must have exactly one terminal event, observed ${terminalRows.length}`,
    );
  }
  const event = workflowEventFromRow(EventRowSchema.parse(terminalRows[0]));
  if (event.payload.state !== run.status) {
    throw coordinatorError(
      'COORDINATOR_TERMINAL_HISTORY_INVALID',
      run.id,
      'terminal event and run projection disagree',
    );
  }
  assertTerminalIsLastAndUnique(db, run.id, event.id);
  return makeReceipt(db, lease, {
    state: run.status as Extract<CoordinatedRunState, 'COMPLETED' | 'FAILED' | 'ABORTED'>,
    disposition: 'TERMINAL',
    reasonCode:
      typeof event.payload.reasonCode === 'string'
        ? event.payload.reasonCode
        : 'coordinator.terminal-replay',
    ticks: context.ticks,
    readyNodesObserved: context.readyNodesObserved,
    eventId: event.id,
    wakeAt: null,
    idempotentReplay: true,
  });
}

function assertNoTerminalEvent(db: Db, runId: string): void {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count FROM events
       WHERE run_id = ? AND spec_version = 'beaver.event/v1' AND type = 'run.terminal'`,
    )
    .get(runId) as unknown as CountRow;
  if (row.count !== 0) {
    throw coordinatorError(
      'COORDINATOR_TERMINAL_HISTORY_INVALID',
      runId,
      'run already has a terminal event',
    );
  }
}

function assertTerminalIsLastAndUnique(db: Db, runId: string, eventId: number): void {
  const row = db
    .prepare(
      `SELECT
         SUM(CASE WHEN spec_version = 'beaver.event/v1' AND type = 'run.terminal' THEN 1 ELSE 0 END) AS terminal_count,
         MAX(id) AS last_event_id
       FROM events WHERE run_id = ?`,
    )
    .get(runId) as { terminal_count: number; last_event_id: number | null };
  if (row.terminal_count !== 1 || row.last_event_id !== eventId) {
    throw coordinatorError(
      'COORDINATOR_TERMINAL_HISTORY_INVALID',
      runId,
      'run.terminal must be unique and the final event',
    );
  }
}

function receiptFromTransition(
  db: Db,
  lease: RunLease,
  transition: StateTransitionResult<'WAITING_APPROVAL' | 'PAUSED' | 'UNCERTAIN'>,
  context: StopContext,
  wakeAt: string | null = null,
): RunCoordinatorReceipt {
  const reasonCode = transition.event.payload.reasonCode;
  if (typeof reasonCode !== 'string') {
    throw coordinatorError(
      'COORDINATOR_STATE_CHANGED',
      lease.runId,
      'state transition event omitted its reason code',
    );
  }
  return makeReceipt(db, lease, {
    state: transition.state,
    disposition: 'SUSPENDED',
    reasonCode,
    ticks: context.ticks,
    readyNodesObserved: context.readyNodesObserved,
    eventId: transition.event.id,
    wakeAt,
    idempotentReplay: false,
  });
}

function suspendedReceipt(
  db: Db,
  lease: RunLease,
  now: string,
  state: Extract<
    CoordinatedRunState,
    'WAITING_APPROVAL' | 'PAUSED' | 'CANCEL_REQUESTED' | 'UNCERTAIN'
  >,
  reasonCode: string,
  context: StopContext,
  wakeAt: string | null = null,
  settlement: {
    readonly eventId?: number | null;
    readonly idempotentReplay?: boolean;
  } = {},
): RunCoordinatorReceipt {
  releaseOwnedRunLease(db, lease, now, state);
  return makeReceipt(db, lease, {
    state,
    disposition: 'SUSPENDED',
    reasonCode,
    ticks: context.ticks,
    readyNodesObserved: context.readyNodesObserved,
    eventId: settlement.eventId ?? null,
    wakeAt,
    idempotentReplay: settlement.idempotentReplay ?? true,
  });
}

function releaseOwnedRunLease(
  db: Db,
  lease: RunLease,
  now: string,
  expectedStatus: Extract<
    CoordinatedRunState,
    'WAITING_APPROVAL' | 'PAUSED' | 'CANCEL_REQUESTED' | 'UNCERTAIN'
  >,
): void {
  withRunLeaseFence(db, { lease, now }, (transaction) => {
    const result = transaction
      .prepare(
        `UPDATE runs
         SET lease_owner = NULL, lease_expires_at = NULL
         WHERE id = ? AND status = ?
           AND lease_owner = ? AND lease_epoch = ? AND lease_expires_at > ?`,
      )
      .run(lease.runId, expectedStatus, lease.owner, lease.epoch, now);
    if (result.changes !== 1) {
      throw coordinatorError(
        'COORDINATOR_STATE_CHANGED',
        lease.runId,
        'suspension lost its run status or lease CAS',
      );
    }
  });
}

function makeReceipt(
  db: Db,
  lease: RunLease,
  input: {
    readonly state: CoordinatedRunState;
    readonly disposition: 'SUSPENDED' | 'TERMINAL';
    readonly reasonCode: string;
    readonly ticks: number;
    readonly readyNodesObserved: number;
    readonly eventId: number | null;
    readonly wakeAt: string | null;
    readonly idempotentReplay: boolean;
  },
): RunCoordinatorReceipt {
  const last = db.prepare('SELECT MAX(id) AS id FROM events WHERE run_id = ?').get(lease.runId) as {
    id: number | null;
  };
  return deepFreeze({
    schemaVersion: 'beaver.run-coordinator-receipt/v1',
    runId: lease.runId,
    ...input,
    lastEventId: last.id ?? 0,
    leaseOwner: lease.owner,
    leaseEpoch: lease.epoch,
  });
}

function requireRun(db: Db, runId: string): CoordinatorRunRow {
  const run = db
    .prepare(
      `SELECT id, status, execution_id, workflow_version_id, ir_hash,
              runtime_schema_version, lease_owner, lease_epoch, lease_expires_at,
              cancellation_requested_at
       FROM runs WHERE id = ?`,
    )
    .get(runId) as CoordinatorRunRow | undefined;
  if (!run) throw coordinatorError('COORDINATOR_RUN_NOT_FOUND', runId, 'run does not exist');
  return run;
}

function requireRuntimeRun(db: Db, runId: string): CoordinatorSnapshot['run'] {
  const run = requireRun(db, runId);
  if (
    run.runtime_schema_version !== 'beaver.runtime/v1' ||
    run.execution_id === null ||
    run.workflow_version_id === null ||
    run.ir_hash === null
  ) {
    throw coordinatorError(
      'COORDINATOR_RUNTIME_IDENTITY_MISMATCH',
      runId,
      'run has no complete immutable v1 runtime identity',
    );
  }
  return run as CoordinatorSnapshot['run'];
}

function assertCoordinatorInput(input: CoordinateDurableRunInput): void {
  if (!Number.isSafeInteger(input.maxTicks) || input.maxTicks < 1) {
    throw coordinatorError(
      'COORDINATOR_INVALID_ARGUMENT',
      input.runLease?.runId ?? '<invalid>',
      'maxTicks must be a positive safe integer',
    );
  }
}

function coordinatorNow(runId: string, value: string): string {
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) {
    throw coordinatorError(
      'COORDINATOR_INVALID_ARGUMENT',
      runId,
      'now() must return a valid ISO-8601 instant',
    );
  }
  return new Date(milliseconds).toISOString();
}

function normalizeStoredTimestamp(runId: string, value: string): string {
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) {
    throw coordinatorError(
      'COORDINATOR_RUNTIME_IDENTITY_MISMATCH',
      runId,
      'stored runtime timestamp is invalid',
    );
  }
  return new Date(milliseconds).toISOString();
}

function coordinatorError(
  code: RunCoordinatorErrorCode,
  runId: string,
  reason: string,
): RunCoordinatorError {
  return new RunCoordinatorError(code, runId, reason);
}
