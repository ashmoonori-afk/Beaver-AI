import { appendWorkflowEvent } from '../events/append.js';
import { listWorkflowEventsSince } from '../events/follow.js';
import { projectWorkflowEvents } from '../events/projection.js';
import type { WorkflowEventEnvelope, WorkflowRunState } from '../events/schema.js';
import { WorkflowEventTypeSchema, type WorkflowEventType } from '../events/schema.js';
import {
  parseTrustedCheckpointActor,
  type TrustedCheckpointActor,
} from '../feedback/checkpoint.js';
import {
  claimRunLease,
  withRunLeaseFence,
  type RunLease,
  type RunLeaseEligibleStatus,
} from '../runtime/lease.js';
import { canonicalJson, deepFreeze, sha256Id } from '../workflow/canonical-json.js';
import type { Db } from '../workspace/db.js';
import { withTransaction } from '../workspace/transaction.js';

export const RECOVERY_MODES = ['normal', 'cancel-recovery', 'uncertainty-reconcile'] as const;

export type RecoveryMode = (typeof RECOVERY_MODES)[number];

export type RecoveryErrorCode =
  | 'RECOVERY_INVALID_ARGUMENT'
  | 'RECOVERY_RUN_NOT_FOUND'
  | 'RECOVERY_RUNTIME_INCOMPATIBLE'
  | 'RECOVERY_TERMINAL_RUN'
  | 'RECOVERY_LIVE_OWNER'
  | 'RECOVERY_LEASE_STATE_INVALID'
  | 'RECOVERY_RUNNING_OWNER_MISSING'
  | 'RECOVERY_STATUS_INELIGIBLE'
  | 'RECOVERY_MODE_MISMATCH'
  | 'RECOVERY_STATE_CHANGED'
  | 'RECOVERY_RECONCILIATION_INCOMPLETE'
  | 'RECOVERY_TERMINAL_COMMIT_REJECTED';

export class RecoveryError extends Error {
  readonly code: RecoveryErrorCode;
  readonly runId: string;
  readonly details: Readonly<Record<string, string | number | boolean | null>>;

  constructor(
    code: RecoveryErrorCode,
    runId: string,
    message: string,
    details: Record<string, string | number | boolean | null> = {},
  ) {
    super(message);
    this.name = 'RecoveryError';
    this.code = code;
    this.runId = runId;
    this.details = Object.freeze({ ...details });
  }
}

interface RecoveryRunRow {
  readonly id: string;
  readonly status: string;
  readonly execution_id: string | null;
  readonly workflow_version_id: string | null;
  readonly ir_hash: string | null;
  readonly runtime_schema_version: string;
  readonly lease_owner: string | null;
  readonly lease_epoch: number;
  readonly lease_expires_at: string | null;
  readonly cancellation_requested_at: string | null;
  readonly cancellation_requested_by: string | null;
  readonly cancellation_reason: string | null;
}

export interface ResumeClassification {
  readonly schemaVersion: 'beaver.resume-classification/v1';
  readonly runId: string;
  readonly runStatus: 'RUNNING' | 'PAUSED' | 'WAITING_APPROVAL' | 'CANCEL_REQUESTED' | 'UNCERTAIN';
  readonly mode: RecoveryMode;
  readonly previousOwner: string | null;
  readonly previousEpoch: number;
  readonly previousLeaseExpired: boolean;
}

export interface ReusedNode {
  readonly nodeRunId: string;
  readonly nodeKey: string;
  readonly nodeIndex: number;
  readonly outputDigest: string;
  readonly evidenceBundleId: string | null;
  readonly evidenceBundleHash: string | null;
}

export interface OpenRecoveryCheckpoint {
  readonly checkpointId: string;
  readonly kind: string;
  readonly ownerKind: 'run' | 'node' | 'effect';
  readonly ownerId: string;
  readonly generation: number;
  readonly payloadDigest: string;
  readonly deadlineAt: string | null;
}

export interface UncertainEffect {
  readonly effectId: string;
  readonly effectKey: string;
  readonly kind: string;
  readonly status: 'PREPARED' | 'UNCERTAIN';
  readonly requestDigest: string;
  readonly nodeRunId: string;
  readonly attemptId: string;
  readonly parentEffectId: string | null;
}

export interface RecoveryPoint {
  readonly runStatus: ResumeClassification['runStatus'];
  readonly lastTypedEventId: number;
  readonly lastTypedEventType: WorkflowEventType | null;
}

export interface RecoverySession {
  readonly schemaVersion: 'beaver.recovery-session/v1';
  readonly runId: string;
  readonly executionId: string;
  readonly workflowVersionId: string;
  readonly irHash: string;
  readonly mode: RecoveryMode;
  readonly lease: RunLease;
  readonly recoveryPoint: RecoveryPoint;
  readonly reusedNodes: readonly ReusedNode[];
  readonly openCheckpoints: readonly OpenRecoveryCheckpoint[];
  readonly uncertainEffects: readonly UncertainEffect[];
}

export interface AcquireRecoveryLeaseInput {
  readonly runId: string;
  readonly mode: RecoveryMode;
  readonly owner: string;
  readonly now: string;
  readonly ttlMs: number;
}

const TERMINAL_STATES = new Set(['COMPLETED', 'FAILED', 'ABORTED']);

/**
 * Classify the one and only recovery branch allowed by durable run state.
 *
 * This function is read-only. In particular, RUNNING is recoverable only when
 * it carries a real, expired owner token; an ownerless RUNNING row is treated
 * as corrupt rather than silently converted into a fresh execution.
 */
export function classifyResumeMode(
  db: Db,
  input: { readonly runId: string; readonly now: string },
): ResumeClassification {
  assertNonEmpty(input.runId, input.runId, 'runId');
  const now = normalizeTimestamp(input.runId, input.now, 'now');
  const row = readRecoveryRun(db, input.runId);
  if (!row) {
    throw recoveryError('RECOVERY_RUN_NOT_FOUND', input.runId, 'run does not exist');
  }
  if (
    row.runtime_schema_version !== 'beaver.runtime/v1' ||
    row.execution_id === null ||
    row.workflow_version_id === null ||
    row.ir_hash === null
  ) {
    throw recoveryError(
      'RECOVERY_RUNTIME_INCOMPATIBLE',
      input.runId,
      'legacy or incomplete runtime rows cannot be resumed',
      { runtimeSchemaVersion: row.runtime_schema_version },
    );
  }
  if (TERMINAL_STATES.has(row.status)) {
    throw recoveryError('RECOVERY_TERMINAL_RUN', input.runId, 'terminal runs cannot be resumed', {
      status: row.status,
    });
  }
  assertStoredLeaseState(input.runId, row);

  const leaseExpiresAt = row.lease_expires_at;
  const hasPreviousOwner = row.lease_owner !== null;
  const previousLeaseExpired =
    leaseExpiresAt === null ? false : normalizeStoredTimestamp(input.runId, leaseExpiresAt) <= now;
  if (hasPreviousOwner && !previousLeaseExpired) {
    throw recoveryError(
      'RECOVERY_LIVE_OWNER',
      input.runId,
      'a live run owner must be allowed to keep its fencing token',
      {
        status: row.status,
        owner: row.lease_owner,
        epoch: row.lease_epoch,
        expiresAt: leaseExpiresAt,
      },
    );
  }

  let mode: RecoveryMode;
  let status: ResumeClassification['runStatus'];
  switch (row.status) {
    case 'PAUSED':
    case 'WAITING_APPROVAL':
      mode = 'normal';
      status = row.status;
      break;
    case 'RUNNING':
      if (!hasPreviousOwner || !previousLeaseExpired) {
        throw recoveryError(
          'RECOVERY_RUNNING_OWNER_MISSING',
          input.runId,
          'RUNNING recovery requires an expired prior owner',
          { status: row.status },
        );
      }
      mode = 'normal';
      status = row.status;
      break;
    case 'CANCEL_REQUESTED':
      mode = 'cancel-recovery';
      status = row.status;
      break;
    case 'UNCERTAIN':
      mode = 'uncertainty-reconcile';
      status = row.status;
      break;
    default:
      throw recoveryError(
        'RECOVERY_STATUS_INELIGIBLE',
        input.runId,
        'run state is not eligible for recovery',
        { status: row.status },
      );
  }

  return deepFreeze({
    schemaVersion: 'beaver.resume-classification/v1',
    runId: input.runId,
    runStatus: status,
    mode,
    previousOwner: row.lease_owner,
    previousEpoch: row.lease_epoch,
    previousLeaseExpired,
  });
}

/**
 * Atomically classify and CAS-acquire the exact recovery branch requested by
 * the caller. A status change or competing owner between classification and
 * claim loses the SQLite CAS and returns an error; it never broadens the list
 * of eligible statuses.
 */
export function acquireRecoveryLease(db: Db, input: AcquireRecoveryLeaseInput): RecoverySession {
  assertRecoveryMode(input.runId, input.mode);
  assertNonEmpty(input.runId, input.owner, 'owner');
  normalizeTimestamp(input.runId, input.now, 'now');

  return withTransaction(db, () => {
    const classification = classifyResumeMode(db, { runId: input.runId, now: input.now });
    if (classification.mode !== input.mode) {
      throw recoveryError(
        'RECOVERY_MODE_MISMATCH',
        input.runId,
        `run requires '${classification.mode}', not '${input.mode}'`,
        { requestedMode: input.mode, requiredMode: classification.mode },
      );
    }

    const lease = claimRunLease(db, {
      runId: input.runId,
      owner: input.owner,
      now: input.now,
      ttlMs: input.ttlMs,
      eligibleStatuses: [classification.runStatus as RunLeaseEligibleStatus],
    });
    const identity = readRecoveryRun(db, input.runId);
    if (
      !identity ||
      identity.execution_id === null ||
      identity.workflow_version_id === null ||
      identity.ir_hash === null ||
      identity.status !== classification.runStatus
    ) {
      throw recoveryError(
        'RECOVERY_STATE_CHANGED',
        input.runId,
        'run identity or state changed while acquiring recovery ownership',
      );
    }

    const lastEventRow = db
      .prepare(
        `SELECT id, type
         FROM events
         WHERE run_id = ? AND spec_version = 'beaver.event/v1'
         ORDER BY id DESC LIMIT 1`,
      )
      .get(input.runId) as { id: number; type: string } | undefined;
    const lastEvent =
      lastEventRow === undefined
        ? undefined
        : { id: lastEventRow.id, type: WorkflowEventTypeSchema.parse(lastEventRow.type) };

    return deepFreeze({
      schemaVersion: 'beaver.recovery-session/v1',
      runId: input.runId,
      executionId: identity.execution_id,
      workflowVersionId: identity.workflow_version_id,
      irHash: identity.ir_hash,
      mode: input.mode,
      lease,
      recoveryPoint: {
        runStatus: classification.runStatus,
        lastTypedEventId: lastEvent?.id ?? 0,
        lastTypedEventType: lastEvent?.type ?? null,
      },
      reusedNodes: readReusedNodes(db, input.runId),
      openCheckpoints: readOpenCheckpoints(db, input.runId),
      uncertainEffects: readUncertainEffects(db, input.runId),
    });
  });
}

export interface RequestCancellationInput {
  readonly runId: string;
  readonly now: string;
  readonly requestId: string;
  readonly actor: TrustedCheckpointActor;
  readonly reason?: string;
}

export interface CancellationRequestReceipt {
  readonly schemaVersion: 'beaver.cancellation-request/v1';
  readonly runId: string;
  readonly requestId: string;
  readonly eventId: number;
  readonly observedLeaseOwner: string | null;
  readonly leaseEpoch: number;
  readonly actorDigest: string;
  readonly requestedAt: string;
  readonly idempotentReplay: boolean;
}

/** Commit the cancellation marker, typed fact, and run projection together. */
export function requestCancellation(
  db: Db,
  input: RequestCancellationInput,
): CancellationRequestReceipt {
  assertNonEmpty(input.runId, input.runId, 'runId');
  assertNonEmpty(input.runId, input.requestId, 'requestId');
  let actor: TrustedCheckpointActor;
  try {
    actor = parseTrustedCheckpointActor(input.actor);
  } catch {
    throw recoveryError(
      'RECOVERY_INVALID_ARGUMENT',
      input.runId,
      'cancellation requires a trusted actor context',
      { field: 'actor' },
    );
  }
  const actorJson = canonicalJson(actor);
  const actorDigest = sha256Id(`beaver.cancellation-actor/v1\0${actorJson}`);
  if (input.reason !== undefined && input.reason.trim().length === 0) {
    throw recoveryError(
      'RECOVERY_INVALID_ARGUMENT',
      input.runId,
      'reason must be non-empty when supplied',
      { field: 'reason' },
    );
  }
  const now = normalizeTimestamp(input.runId, input.now, 'now');

  return withTransaction(db, () => {
    const run = readRecoveryRun(db, input.runId);
    if (
      !run ||
      run.runtime_schema_version !== 'beaver.runtime/v1' ||
      run.execution_id === null ||
      run.workflow_version_id === null ||
      run.ir_hash === null
    ) {
      throw recoveryError(
        'RECOVERY_STATE_CHANGED',
        input.runId,
        'run identity disappeared while requesting cancellation',
      );
    }
    assertStoredLeaseState(input.runId, run);

    if (run.status === 'CANCEL_REQUESTED') {
      const existing = findCancellationEvent(db, input.runId, input.requestId);
      if (
        !existing ||
        run.cancellation_requested_at !== existing.occurredAt ||
        run.cancellation_requested_by !== actorJson ||
        run.cancellation_reason !== (input.reason ?? null)
      ) {
        throw recoveryError(
          'RECOVERY_STATE_CHANGED',
          input.runId,
          'run already has a different cancellation request',
        );
      }
      return deepFreeze({
        schemaVersion: 'beaver.cancellation-request/v1',
        runId: input.runId,
        requestId: input.requestId,
        eventId: existing.id,
        observedLeaseOwner: run.lease_owner,
        leaseEpoch: run.lease_epoch,
        actorDigest,
        requestedAt: existing.occurredAt,
        idempotentReplay: true,
      });
    }
    if (!['PENDING', 'RUNNING', 'PAUSED', 'WAITING_APPROVAL'].includes(run.status)) {
      throw recoveryError(
        'RECOVERY_STATUS_INELIGIBLE',
        input.runId,
        'current run state does not accept an ordinary cancellation request',
        { status: run.status },
      );
    }

    const event = appendWorkflowEvent(
      db,
      {
        specVersion: 'beaver.event/v1',
        type: 'run.cancellation.requested',
        occurredAt: now,
        executionId: run.execution_id,
        runId: input.runId,
        workflowVersionId: run.workflow_version_id,
        irHash: run.ir_hash,
        correlation: {},
        source: 'recovery',
        payload: {
          requestId: input.requestId,
          requestedBy: actor.principalId,
          actorDigest,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
        },
      },
      {
        project: (_event, projectionDb) => {
          const result = projectionDb
            .prepare(
              `UPDATE runs
               SET status = 'CANCEL_REQUESTED',
                   cancellation_requested_at = ?,
                   cancellation_requested_by = ?,
                   cancellation_reason = ?
               WHERE id = ?
                 AND status = ?`,
            )
            .run(now, actorJson, input.reason ?? null, input.runId, run.status);
          if (result.changes !== 1) {
            throw recoveryError(
              'RECOVERY_STATE_CHANGED',
              input.runId,
              'cancellation projection lost its status or lease CAS',
            );
          }
        },
      },
    );

    return deepFreeze({
      schemaVersion: 'beaver.cancellation-request/v1',
      runId: input.runId,
      requestId: input.requestId,
      eventId: event.id,
      observedLeaseOwner: run.lease_owner,
      leaseEpoch: run.lease_epoch,
      actorDigest,
      requestedAt: now,
      idempotentReplay: false,
    });
  });
}

export interface CommitOwnedRunTerminalInput {
  readonly lease: RunLease;
  readonly now: string;
  readonly state: 'COMPLETED' | 'FAILED';
}

export interface RunTerminalReceipt {
  readonly schemaVersion: 'beaver.run-terminal-receipt/v1';
  readonly runId: string;
  readonly state: 'COMPLETED' | 'FAILED' | 'ABORTED' | 'UNCERTAIN';
  readonly eventId: number;
  readonly leaseOwner: string;
  readonly leaseEpoch: number;
  readonly unresolvedEffects: readonly UncertainEffect[];
  readonly unresolvedInvocations: readonly UncertainInvocation[];
}

export interface UncertainInvocation {
  readonly invocationId: string;
  readonly nodeRunId: string;
  readonly attemptId: string;
  readonly status: 'UNCERTAIN';
  readonly providerRequestId: string | null;
  readonly resultDigest: string | null;
}

/**
 * Safe normal-execution terminal boundary. It accepts RUNNING exactly, so the
 * same still-live token cannot overwrite a committed CANCEL_REQUESTED marker.
 */
export function commitOwnedRunTerminal(
  db: Db,
  input: CommitOwnedRunTerminalInput,
): RunTerminalReceipt {
  const now = normalizeTimestamp(input.lease.runId, input.now, 'now');
  return withRunLeaseFence(db, { lease: input.lease, now }, (transaction) => {
    const run = requireRuntimeIdentity(transaction, input.lease.runId);
    if (run.status !== 'RUNNING') {
      throw recoveryError(
        'RECOVERY_TERMINAL_COMMIT_REJECTED',
        input.lease.runId,
        'normal terminal completion requires RUNNING exactly',
        { status: run.status, requestedState: input.state },
      );
    }
    assertNormalTerminalReady(transaction, input.lease.runId, input.state);
    const event = appendRunTerminal(transaction, run, input.lease, now, input.state, 'RUNNING');
    return deepFreeze({
      schemaVersion: 'beaver.run-terminal-receipt/v1',
      runId: input.lease.runId,
      state: input.state,
      eventId: event.id,
      leaseOwner: input.lease.owner,
      leaseEpoch: input.lease.epoch,
      unresolvedEffects: [],
      unresolvedInvocations: [],
    });
  });
}

/**
 * Close the cancellation branch from ledger facts only. This API has no
 * executor/provider/tool callback by construction. External abort delivery and
 * receipt reconciliation must finish before it is called. Any still PREPARED
 * or UNCERTAIN effect makes the durable result UNCERTAIN instead of a false
 * ABORTED claim.
 */
export function finalizeCancellationRecovery(
  db: Db,
  input: { readonly session: RecoverySession; readonly now: string },
): RunTerminalReceipt {
  const { session } = input;
  if (session.mode !== 'cancel-recovery') {
    throw recoveryError(
      'RECOVERY_MODE_MISMATCH',
      session.runId,
      'cancellation finalization requires a cancel-recovery lease',
      { requestedMode: session.mode, requiredMode: 'cancel-recovery' },
    );
  }
  const now = normalizeTimestamp(session.runId, input.now, 'now');
  return withRunLeaseFence(db, { lease: session.lease, now }, (transaction) => {
    const run = requireRuntimeIdentity(transaction, session.runId);
    if (run.status !== 'CANCEL_REQUESTED') {
      throw recoveryError(
        'RECOVERY_STATE_CHANGED',
        session.runId,
        'cancellation recovery can close CANCEL_REQUESTED only',
        { status: run.status },
      );
    }
    const incomplete = readCancellationReconciliationBlockers(transaction, session.runId);
    if (incomplete.length > 0) {
      throw recoveryError(
        'RECOVERY_RECONCILIATION_INCOMPLETE',
        session.runId,
        'cancellation recovery still has live or unsettled runtime resources',
        { blockerCount: incomplete.length, blockerDigest: sha256Id(canonicalJson(incomplete)) },
      );
    }
    const unresolvedEffects = readUncertainEffects(transaction, session.runId);
    const unresolvedInvocations = readUncertainInvocations(transaction, session.runId);
    if (unresolvedEffects.length > 0 || unresolvedInvocations.length > 0) {
      const event = appendRunStateChanged(
        transaction,
        run,
        session.lease,
        now,
        'CANCEL_REQUESTED',
        'UNCERTAIN',
        'unresolved-external-receipt',
      );
      return deepFreeze({
        schemaVersion: 'beaver.run-terminal-receipt/v1',
        runId: session.runId,
        state: 'UNCERTAIN',
        eventId: event.id,
        leaseOwner: session.lease.owner,
        leaseEpoch: session.lease.epoch,
        unresolvedEffects,
        unresolvedInvocations,
      });
    }
    const event = appendRunTerminal(
      transaction,
      run,
      session.lease,
      now,
      'ABORTED',
      'CANCEL_REQUESTED',
    );
    return deepFreeze({
      schemaVersion: 'beaver.run-terminal-receipt/v1',
      runId: session.runId,
      state: 'ABORTED',
      eventId: event.id,
      leaseOwner: session.lease.owner,
      leaseEpoch: session.lease.epoch,
      unresolvedEffects: [],
      unresolvedInvocations: [],
    });
  });
}

export type ReplayEntity = 'run' | 'node' | 'attempt' | 'checkpoint' | 'invocation' | 'effect';

export interface ReplayMismatch {
  readonly entity: ReplayEntity;
  readonly id: string;
  readonly reason:
    | 'missing-event-history'
    | 'missing-durable-row'
    | 'missing-event-projection'
    | 'state-mismatch'
    | 'projection-error';
  readonly eventState: string | null;
  readonly durableState: string | null;
  readonly detailHash?: string;
}

export interface ReplayCheckReport {
  readonly schemaVersion: 'beaver.replay-check/v1';
  readonly runId: string;
  readonly ok: boolean;
  readonly typedEventCount: number;
  readonly lastTypedEventId: number;
  readonly mismatches: readonly ReplayMismatch[];
}

/**
 * Effect-free, callback-free replay verification. It reads typed events and
 * semantic rows and returns a canonical diff; it never runs an executor or
 * mutates a projection to make the comparison pass.
 */
export function replayCheck(db: Db, runId: string): ReplayCheckReport {
  assertNonEmpty(runId, runId, 'runId');
  const run = readRecoveryRun(db, runId);
  if (!run) throw recoveryError('RECOVERY_RUN_NOT_FOUND', runId, 'run does not exist');
  if (run.runtime_schema_version !== 'beaver.runtime/v1') {
    throw recoveryError(
      'RECOVERY_RUNTIME_INCOMPATIBLE',
      runId,
      'legacy event history cannot establish a v1 replay claim',
      { runtimeSchemaVersion: run.runtime_schema_version },
    );
  }

  const events = listWorkflowEventsSince(db, runId, 0);
  const mismatches: ReplayMismatch[] = [];
  const createdEvents = events.filter((event) => event.type === 'run.created');
  if (events.length === 0 || createdEvents.length !== 1) {
    mismatches.push({
      entity: 'run',
      id: runId,
      reason: 'missing-event-history',
      eventState: createdEvents.length === 0 ? null : `run.created:${createdEvents.length}`,
      durableState: run.status,
    });
  }
  if (events.length > 0) {
    compareEventProjection(db, runId, run.status, events, mismatches);
    compareReceiptProjection(db, runId, events, mismatches);
  }

  mismatches.sort(compareMismatch);
  return deepFreeze({
    schemaVersion: 'beaver.replay-check/v1',
    runId,
    ok: mismatches.length === 0,
    typedEventCount: events.length,
    lastTypedEventId: events.at(-1)?.id ?? 0,
    mismatches,
  });
}

export function canonicalReplayCheck(report: ReplayCheckReport): string {
  return canonicalJson(report);
}

function compareEventProjection(
  db: Db,
  runId: string,
  durableRunState: string,
  events: readonly WorkflowEventEnvelope[],
  mismatches: ReplayMismatch[],
): void {
  let projection;
  try {
    projection = projectWorkflowEvents(runId, events);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    mismatches.push({
      entity: 'run',
      id: runId,
      reason: 'projection-error',
      eventState: null,
      durableState: durableRunState,
      detailHash: sha256Id(message),
    });
    return;
  }
  compareState(mismatches, 'run', runId, projection.state, durableRunState);

  const durableNodes = db
    .prepare('SELECT id, status FROM node_runs WHERE run_id = ? ORDER BY id')
    .all(runId) as Array<{ id: string; status: string }>;
  compareStateMaps(
    mismatches,
    'node',
    new Map(projection.nodes.map((node) => [node.nodeRunId, node.state])),
    new Map(durableNodes.map((node) => [node.id, node.status])),
    'PENDING',
  );

  const durableAttempts = db
    .prepare(
      `SELECT attempt.id, attempt.status
       FROM node_attempts AS attempt
       JOIN node_runs AS node ON node.id = attempt.node_run_id
       WHERE node.run_id = ? ORDER BY attempt.id`,
    )
    .all(runId) as Array<{ id: string; status: string }>;
  compareStateMaps(
    mismatches,
    'attempt',
    new Map(projection.attempts.map((attempt) => [attempt.attemptId, attempt.state])),
    new Map(durableAttempts.map((attempt) => [attempt.id, attempt.status])),
    'PENDING',
  );

  const durableCheckpoints = db
    .prepare(
      `SELECT id, lifecycle_state AS status
       FROM checkpoints
       WHERE run_id = ? AND runtime_schema_version = 'beaver.runtime/v1'
       ORDER BY id`,
    )
    .all(runId) as Array<{ id: string; status: string }>;
  compareStateMaps(
    mismatches,
    'checkpoint',
    new Map(
      projection.checkpoints.map((checkpoint) => [checkpoint.checkpointId, checkpoint.state]),
    ),
    new Map(durableCheckpoints.map((checkpoint) => [checkpoint.id, checkpoint.status])),
  );
}

function compareReceiptProjection(
  db: Db,
  runId: string,
  events: readonly WorkflowEventEnvelope[],
  mismatches: ReplayMismatch[],
): void {
  const invocationEvents = new Map<string, string>();
  const effectEvents = new Map<string, string>();
  for (const event of events) {
    const invocationState = INVOCATION_EVENT_STATES[event.type];
    if (invocationState) {
      const invocationId = readPayloadString(event, 'invocationId');
      if (invocationId !== null) invocationEvents.set(invocationId, invocationState);
    }
    const effectState = EFFECT_EVENT_STATES[event.type];
    if (effectState) {
      const effectId = readPayloadString(event, 'effectId');
      if (effectId !== null) effectEvents.set(effectId, effectState);
    }
  }

  const durableInvocations = db
    .prepare('SELECT id, status FROM provider_invocations WHERE run_id = ? ORDER BY id')
    .all(runId) as Array<{ id: string; status: string }>;
  compareStateMaps(
    mismatches,
    'invocation',
    invocationEvents,
    new Map(durableInvocations.map((invocation) => [invocation.id, invocation.status])),
    'PREPARED',
  );

  const durableEffects = db
    .prepare('SELECT id, status FROM effect_receipts WHERE run_id = ? ORDER BY id')
    .all(runId) as Array<{ id: string; status: string }>;
  compareStateMaps(
    mismatches,
    'effect',
    effectEvents,
    new Map(durableEffects.map((effect) => [effect.id, effect.status])),
  );
}

const INVOCATION_EVENT_STATES: Partial<Record<WorkflowEventType, string>> = {
  'invocation.started': 'RUNNING',
  'invocation.succeeded': 'SUCCEEDED',
  'invocation.failed': 'FAILED',
  'invocation.uncertain': 'UNCERTAIN',
};

const EFFECT_EVENT_STATES: Partial<Record<WorkflowEventType, string>> = {
  'effect.prepared': 'PREPARED',
  'effect.committed': 'COMMITTED',
  'effect.failed': 'FAILED',
  'effect.denied': 'DENIED',
  'effect.cancelled': 'CANCELLED',
  'effect.uncertain': 'UNCERTAIN',
  'effect.compensated': 'COMPENSATED',
};

function compareStateMaps(
  mismatches: ReplayMismatch[],
  entity: Exclude<ReplayEntity, 'run'>,
  eventStates: ReadonlyMap<string, string>,
  durableStates: ReadonlyMap<string, string>,
  absentEventDefault?: string,
): void {
  const ids = [...new Set([...eventStates.keys(), ...durableStates.keys()])].sort();
  for (const id of ids) {
    const storedEventState = eventStates.get(id);
    const durableState = durableStates.get(id);
    if (durableState === undefined) {
      mismatches.push({
        entity,
        id,
        reason: 'missing-durable-row',
        eventState: storedEventState ?? null,
        durableState: null,
      });
      continue;
    }
    if (storedEventState === undefined && durableState !== absentEventDefault) {
      mismatches.push({
        entity,
        id,
        reason: 'missing-event-projection',
        eventState: null,
        durableState,
      });
      continue;
    }
    const eventState = storedEventState ?? absentEventDefault;
    if (eventState !== durableState)
      compareState(mismatches, entity, id, eventState ?? null, durableState);
  }
}

function compareState(
  mismatches: ReplayMismatch[],
  entity: ReplayEntity,
  id: string,
  eventState: string | null,
  durableState: string | null,
): void {
  if (eventState === durableState) return;
  mismatches.push({ entity, id, reason: 'state-mismatch', eventState, durableState });
}

function compareMismatch(left: ReplayMismatch, right: ReplayMismatch): number {
  return (
    left.entity.localeCompare(right.entity) ||
    left.id.localeCompare(right.id) ||
    left.reason.localeCompare(right.reason)
  );
}

function appendRunTerminal(
  db: Db,
  run: RecoveryRunRow & { execution_id: string; workflow_version_id: string; ir_hash: string },
  lease: RunLease,
  now: string,
  state: 'COMPLETED' | 'FAILED' | 'ABORTED',
  expectedStatus: 'RUNNING' | 'CANCEL_REQUESTED',
): WorkflowEventEnvelope<'run.terminal'> {
  return appendWorkflowEvent(
    db,
    {
      specVersion: 'beaver.event/v1',
      type: 'run.terminal',
      occurredAt: now,
      executionId: run.execution_id,
      runId: run.id,
      workflowVersionId: run.workflow_version_id,
      irHash: run.ir_hash,
      correlation: {},
      source: 'recovery',
      payload: { state },
    },
    {
      project: (_event, projectionDb) => {
        const result = projectionDb
          .prepare(
            `UPDATE runs
             SET status = ?, ended_at = ?, lease_owner = NULL, lease_expires_at = NULL
             WHERE id = ? AND status = ?
               AND lease_owner = ? AND lease_epoch = ? AND lease_expires_at > ?`,
          )
          .run(state, now, run.id, expectedStatus, lease.owner, lease.epoch, now);
        if (result.changes !== 1) {
          throw recoveryError(
            'RECOVERY_TERMINAL_COMMIT_REJECTED',
            run.id,
            'terminal projection lost its status or lease CAS',
            { expectedStatus, requestedState: state },
          );
        }
      },
    },
  ) as WorkflowEventEnvelope<'run.terminal'>;
}

function appendRunStateChanged(
  db: Db,
  run: RecoveryRunRow & { execution_id: string; workflow_version_id: string; ir_hash: string },
  lease: RunLease,
  now: string,
  from: WorkflowRunState,
  to: WorkflowRunState,
  reasonCode: string,
): WorkflowEventEnvelope<'run.state.changed'> {
  return appendWorkflowEvent(
    db,
    {
      specVersion: 'beaver.event/v1',
      type: 'run.state.changed',
      occurredAt: now,
      executionId: run.execution_id,
      runId: run.id,
      workflowVersionId: run.workflow_version_id,
      irHash: run.ir_hash,
      correlation: {},
      source: 'recovery',
      payload: { from, to, reasonCode },
    },
    {
      project: (_event, projectionDb) => {
        const result = projectionDb
          .prepare(
            `UPDATE runs
             SET status = ?, ended_at = NULL, lease_owner = NULL, lease_expires_at = NULL
             WHERE id = ? AND status = ?
               AND lease_owner = ? AND lease_epoch = ? AND lease_expires_at > ?`,
          )
          .run(to, run.id, from, lease.owner, lease.epoch, now);
        if (result.changes !== 1) {
          throw recoveryError(
            'RECOVERY_STATE_CHANGED',
            run.id,
            'uncertainty projection lost its status or lease CAS',
          );
        }
      },
    },
  ) as WorkflowEventEnvelope<'run.state.changed'>;
}

function requireRuntimeIdentity(
  db: Db,
  runId: string,
): RecoveryRunRow & { execution_id: string; workflow_version_id: string; ir_hash: string } {
  const run = readRecoveryRun(db, runId);
  if (
    !run ||
    run.runtime_schema_version !== 'beaver.runtime/v1' ||
    run.execution_id === null ||
    run.workflow_version_id === null ||
    run.ir_hash === null
  ) {
    throw recoveryError(
      'RECOVERY_RUNTIME_INCOMPATIBLE',
      runId,
      'run has no complete v1 runtime identity',
    );
  }
  return run as RecoveryRunRow & {
    execution_id: string;
    workflow_version_id: string;
    ir_hash: string;
  };
}

function readRecoveryRun(db: Db, runId: string): RecoveryRunRow | undefined {
  return db
    .prepare(
      `SELECT id, status, execution_id, workflow_version_id, ir_hash,
              runtime_schema_version, lease_owner, lease_epoch, lease_expires_at,
              cancellation_requested_at, cancellation_requested_by, cancellation_reason
       FROM runs WHERE id = ?`,
    )
    .get(runId) as RecoveryRunRow | undefined;
}

function readReusedNodes(db: Db, runId: string): ReusedNode[] {
  const rows = db
    .prepare(
      `SELECT node.id AS node_run_id, node.node_key, node.node_index, node.output_digest,
              (SELECT bundle.id FROM evidence_bundles AS bundle
               WHERE bundle.node_run_id = node.id AND bundle.verdict = 'pass'
               ORDER BY bundle.created_at DESC, bundle.id DESC LIMIT 1) AS evidence_bundle_id,
              (SELECT bundle.bundle_hash FROM evidence_bundles AS bundle
               WHERE bundle.node_run_id = node.id AND bundle.verdict = 'pass'
               ORDER BY bundle.created_at DESC, bundle.id DESC LIMIT 1) AS evidence_bundle_hash
       FROM node_runs AS node
       WHERE node.run_id = ? AND node.status = 'SUCCEEDED' AND node.output_digest IS NOT NULL
       ORDER BY node.node_index, node.id`,
    )
    .all(runId) as Array<{
    node_run_id: string;
    node_key: string;
    node_index: number;
    output_digest: string;
    evidence_bundle_id: string | null;
    evidence_bundle_hash: string | null;
  }>;
  return rows.map((row) => ({
    nodeRunId: row.node_run_id,
    nodeKey: row.node_key,
    nodeIndex: row.node_index,
    outputDigest: row.output_digest,
    evidenceBundleId: row.evidence_bundle_id,
    evidenceBundleHash: row.evidence_bundle_hash,
  }));
}

function readOpenCheckpoints(db: Db, runId: string): OpenRecoveryCheckpoint[] {
  const rows = db
    .prepare(
      `SELECT id, kind, owner_kind, owner_id, generation, payload_digest, deadline_at
       FROM checkpoints
       WHERE run_id = ? AND runtime_schema_version = 'beaver.runtime/v1'
         AND lifecycle_state = 'OPEN'
       ORDER BY generation, id`,
    )
    .all(runId) as Array<{
    id: string;
    kind: string;
    owner_kind: 'run' | 'node' | 'effect';
    owner_id: string;
    generation: number;
    payload_digest: string;
    deadline_at: string | null;
  }>;
  return rows.map((row) => ({
    checkpointId: row.id,
    kind: row.kind,
    ownerKind: row.owner_kind,
    ownerId: row.owner_id,
    generation: row.generation,
    payloadDigest: row.payload_digest,
    deadlineAt: row.deadline_at,
  }));
}

function readUncertainEffects(db: Db, runId: string): UncertainEffect[] {
  const rows = db
    .prepare(
      `SELECT id, effect_key, kind, status, request_digest, node_run_id,
              attempt_id, parent_effect_id
       FROM effect_receipts
       WHERE run_id = ? AND status IN ('PREPARED', 'UNCERTAIN')
       ORDER BY prepared_at, id`,
    )
    .all(runId) as Array<{
    id: string;
    effect_key: string;
    kind: string;
    status: 'PREPARED' | 'UNCERTAIN';
    request_digest: string;
    node_run_id: string;
    attempt_id: string;
    parent_effect_id: string | null;
  }>;
  return rows.map((row) => ({
    effectId: row.id,
    effectKey: row.effect_key,
    kind: row.kind,
    status: row.status,
    requestDigest: row.request_digest,
    nodeRunId: row.node_run_id,
    attemptId: row.attempt_id,
    parentEffectId: row.parent_effect_id,
  }));
}

function readUncertainInvocations(db: Db, runId: string): UncertainInvocation[] {
  const rows = db
    .prepare(
      `SELECT id, node_run_id, attempt_id, status, provider_request_id, result_digest
       FROM provider_invocations
       WHERE run_id = ? AND status = 'UNCERTAIN'
       ORDER BY id`,
    )
    .all(runId) as Array<{
    id: string;
    node_run_id: string;
    attempt_id: string;
    status: 'UNCERTAIN';
    provider_request_id: string | null;
    result_digest: string | null;
  }>;
  return rows.map((row) => ({
    invocationId: row.id,
    nodeRunId: row.node_run_id,
    attemptId: row.attempt_id,
    status: row.status,
    providerRequestId: row.provider_request_id,
    resultDigest: row.result_digest,
  }));
}

interface RuntimeSettlementBlocker {
  readonly kind:
    | 'node'
    | 'attempt'
    | 'invocation'
    | 'capability-lease'
    | 'workspace'
    | 'checkpoint'
    | 'evidence';
  readonly id: string;
  readonly status: string;
}

function readCancellationReconciliationBlockers(db: Db, runId: string): RuntimeSettlementBlocker[] {
  const blockers: RuntimeSettlementBlocker[] = [];
  const append = (
    kind: RuntimeSettlementBlocker['kind'],
    rows: Array<{ id: string; status: string }>,
  ): void => {
    for (const row of rows) blockers.push({ kind, id: row.id, status: row.status });
  };
  append(
    'attempt',
    db
      .prepare(
        `SELECT attempt.id, attempt.status
         FROM node_attempts AS attempt
         JOIN node_runs AS node ON node.id = attempt.node_run_id
         WHERE node.run_id = ? AND attempt.status IN ('LEASED', 'RUNNING', 'WAITING')
         ORDER BY attempt.id`,
      )
      .all(runId) as Array<{ id: string; status: string }>,
  );
  append(
    'invocation',
    db
      .prepare(
        `SELECT id, status FROM provider_invocations
         WHERE run_id = ? AND status IN ('PREPARED', 'RUNNING') ORDER BY id`,
      )
      .all(runId) as Array<{ id: string; status: string }>,
  );
  append(
    'capability-lease',
    db
      .prepare(
        `SELECT id, status FROM capability_leases
         WHERE run_id = ? AND status = 'ACTIVE' ORDER BY id`,
      )
      .all(runId) as Array<{ id: string; status: string }>,
  );
  append(
    'workspace',
    db
      .prepare(
        `SELECT workspace.id, workspace.status
         FROM attempt_workspaces AS workspace
         JOIN node_attempts AS attempt ON attempt.id = workspace.attempt_id
         JOIN node_runs AS node ON node.id = attempt.node_run_id
         WHERE node.run_id = ?
           AND workspace.status IN ('ALLOCATED', 'DIRTY', 'COMMITTED', 'UNCERTAIN')
         ORDER BY workspace.id`,
      )
      .all(runId) as Array<{ id: string; status: string }>,
  );
  blockers.sort(
    (left, right) => left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id),
  );
  return blockers;
}

function assertNormalTerminalReady(
  db: Db,
  runId: string,
  state: CommitOwnedRunTerminalInput['state'],
): void {
  const blockers = readCancellationReconciliationBlockers(db, runId);
  const effects = readUncertainEffects(db, runId);
  const uncertainInvocations = readUncertainInvocations(db, runId);
  const openCheckpoints = db
    .prepare(
      `SELECT id, lifecycle_state AS status FROM checkpoints
       WHERE run_id = ? AND runtime_schema_version = 'beaver.runtime/v1'
         AND lifecycle_state = 'OPEN'
       ORDER BY id`,
    )
    .all(runId) as Array<{ id: string; status: string }>;
  blockers.push(
    ...openCheckpoints.map((row) => ({
      kind: 'checkpoint' as const,
      id: row.id,
      status: row.status,
    })),
  );
  if (state === 'COMPLETED') {
    const incompleteNodes = db
      .prepare(
        `SELECT id, status FROM node_runs
         WHERE run_id = ? AND status <> 'SUCCEEDED' ORDER BY id`,
      )
      .all(runId) as Array<{ id: string; status: string }>;
    blockers.push(
      ...incompleteNodes.map((row) => ({
        kind: 'node' as const,
        id: row.id,
        status: row.status,
      })),
    );
    const incompleteAttempts = db
      .prepare(
        `SELECT attempt.id, attempt.status
         FROM node_attempts AS attempt
         JOIN node_runs AS node ON node.id = attempt.node_run_id
         WHERE node.run_id = ?
           AND attempt.status IN ('PENDING', 'LEASED', 'RUNNING', 'WAITING', 'UNCERTAIN')
         ORDER BY attempt.id`,
      )
      .all(runId) as Array<{ id: string; status: string }>;
    blockers.push(
      ...incompleteAttempts.map((row) => ({
        kind: 'attempt' as const,
        id: row.id,
        status: row.status,
      })),
    );
    const unprovenNodes = db
      .prepare(
        `SELECT node.id, node.status
         FROM node_runs AS node
         WHERE node.run_id = ? AND node.status = 'SUCCEEDED'
           AND NOT EXISTS (
             SELECT 1 FROM evidence_bundles AS bundle
             WHERE bundle.node_run_id = node.id AND bundle.verdict = 'pass'
           )
         ORDER BY node.id`,
      )
      .all(runId) as Array<{ id: string; status: string }>;
    blockers.push(
      ...unprovenNodes.map((row) => ({
        kind: 'evidence' as const,
        id: row.id,
        status: 'MISSING_PASS_BUNDLE',
      })),
    );
  }
  if (blockers.length === 0 && effects.length === 0 && uncertainInvocations.length === 0) return;
  const evidence = { blockers, effects, uncertainInvocations };
  throw recoveryError(
    'RECOVERY_TERMINAL_COMMIT_REJECTED',
    runId,
    'run terminalization requires settled attempts, invocations, capabilities, workspaces, checkpoints, and effects',
    {
      status: state,
      blockerCount: blockers.length + effects.length + uncertainInvocations.length,
      blockerDigest: sha256Id(canonicalJson(evidence)),
    },
  );
}

function findCancellationEvent(
  db: Db,
  runId: string,
  requestId: string,
): WorkflowEventEnvelope<'run.cancellation.requested'> | undefined {
  return listWorkflowEventsSince(db, runId, 0)
    .filter(
      (event): event is WorkflowEventEnvelope<'run.cancellation.requested'> =>
        event.type === 'run.cancellation.requested',
    )
    .find((event) => event.payload.requestId === requestId);
}

function readPayloadString(event: WorkflowEventEnvelope, key: string): string | null {
  const value = (event.payload as Record<string, unknown>)[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function assertStoredLeaseState(runId: string, row: RecoveryRunRow): void {
  const ownerPresent = row.lease_owner !== null;
  const expiryPresent = row.lease_expires_at !== null;
  if (
    ownerPresent !== expiryPresent ||
    !Number.isSafeInteger(row.lease_epoch) ||
    row.lease_epoch < 0
  ) {
    throw recoveryError(
      'RECOVERY_LEASE_STATE_INVALID',
      runId,
      'stored lease owner, epoch, and expiry are inconsistent',
      { epoch: row.lease_epoch, ownerPresent, expiryPresent },
    );
  }
  if (ownerPresent && (row.lease_epoch < 1 || row.lease_owner?.trim().length === 0)) {
    throw recoveryError(
      'RECOVERY_LEASE_STATE_INVALID',
      runId,
      'owned leases require a positive epoch and non-empty owner',
      { epoch: row.lease_epoch },
    );
  }
  if (row.lease_expires_at !== null) normalizeStoredTimestamp(runId, row.lease_expires_at);
}

function assertRecoveryMode(runId: string, mode: string): asserts mode is RecoveryMode {
  if (!(RECOVERY_MODES as readonly string[]).includes(mode)) {
    throw recoveryError('RECOVERY_INVALID_ARGUMENT', runId, 'unsupported recovery mode', { mode });
  }
}

function assertNonEmpty(runId: string, value: string, field: string): void {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw recoveryError('RECOVERY_INVALID_ARGUMENT', runId, `${field} must be non-empty`, {
      field,
    });
  }
}

function normalizeTimestamp(runId: string, value: string, field: string): string {
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) {
    throw recoveryError('RECOVERY_INVALID_ARGUMENT', runId, `${field} must be a valid timestamp`, {
      field,
    });
  }
  return new Date(milliseconds).toISOString();
}

function normalizeStoredTimestamp(runId: string, value: string): string {
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) {
    throw recoveryError(
      'RECOVERY_LEASE_STATE_INVALID',
      runId,
      'stored lease expiry is not a valid timestamp',
    );
  }
  return new Date(milliseconds).toISOString();
}

function recoveryError(
  code: RecoveryErrorCode,
  runId: string,
  message: string,
  details: Record<string, string | number | boolean | null> = {},
): RecoveryError {
  return new RecoveryError(code, runId, message, details);
}
