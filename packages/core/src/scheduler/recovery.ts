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

export type CancellationSettlementDisposition = 'WAITING' | 'SETTLED' | 'UNCERTAIN';

export interface CancellationSettlementBlocker {
  readonly kind:
    | 'attempt-lease'
    | 'provider-invocation'
    | 'effect'
    | 'hook-session'
    | 'workspace'
    | 'capability-lease'
    | 'node';
  readonly id: string;
  readonly attemptId: string | null;
  readonly status: string;
  readonly reasonCode: string;
}

export interface CancellationSettlementReceipt {
  readonly schemaVersion: 'beaver.cancellation-settlement/v1';
  readonly runId: string;
  readonly disposition: CancellationSettlementDisposition;
  readonly cancelledAttemptIds: readonly string[];
  readonly uncertainAttemptIds: readonly string[];
  readonly cancelledNodeRunIds: readonly string[];
  readonly uncertainNodeRunIds: readonly string[];
  readonly cancelledCheckpointIds: readonly string[];
  readonly settledCapabilityLeaseIds: readonly string[];
  readonly settledHookSessionIds: readonly string[];
  /** Exact final settlement event appended inside the fenced transaction, if any. */
  readonly lastSettlementEventId: number | null;
  readonly blockers: readonly CancellationSettlementBlocker[];
  readonly nextWakeAt: string | null;
  /** Cancellation settlement may inspect old receipts, but never recall a provider. */
  readonly providerRecallAllowed: false;
  /** A PREPARED/UNCERTAIN effect is disposition evidence, never retry authority. */
  readonly originalEffectReexecutionCount: 0;
}

interface CancellationAttemptRow {
  readonly id: string;
  readonly node_run_id: string;
  readonly node_key: string;
  readonly ordinal: number;
  readonly status: string;
  readonly lease_owner: string | null;
  readonly lease_epoch: number;
  readonly lease_expires_at: string | null;
}

interface CancellationNodeRow {
  readonly id: string;
  readonly node_key: string;
  readonly status: string;
}

interface CancellationCheckpointRow {
  readonly id: string;
  readonly kind: string;
  readonly owner_kind: 'run' | 'node' | 'effect';
  readonly owner_id: string;
  readonly node_run_id: string | null;
  readonly generation: number;
  readonly payload_digest: string;
}

interface CancellationExternalRow {
  readonly kind: CancellationSettlementBlocker['kind'];
  readonly id: string;
  readonly attempt_id: string | null;
  readonly status: string;
}

/**
 * Converge cancellation-owned, ledger-only resources under the current run
 * fence. A live attempt remains authoritative until its committed deadline.
 * Once that deadline has elapsed, an attempt is CANCELLED only when the ledger
 * proves it has no provider/effect/hook/workspace boundary at all. Any such
 * boundary is classified UNCERTAIN; this function never calls a provider,
 * effect sink, workspace adapter, or executor.
 */
export function convergeCancellationSettlement(
  db: Db,
  input: { readonly lease: RunLease; readonly now: string },
): CancellationSettlementReceipt {
  const now = normalizeTimestamp(input.lease.runId, input.now, 'now');
  return withRunLeaseFence(db, { lease: input.lease, now }, (transaction) => {
    const run = requireRuntimeIdentity(transaction, input.lease.runId);
    if (run.status !== 'CANCEL_REQUESTED') {
      throw recoveryError(
        'RECOVERY_STATE_CHANGED',
        run.id,
        'cancellation settlement requires CANCEL_REQUESTED exactly',
        { status: run.status },
      );
    }

    const cancellationEventId = requireCancellationEvent(transaction, run);
    const cancelledCheckpoints = cancelOpenCheckpoints(transaction, run, now, cancellationEventId);
    const settledCapabilityLeaseIds = settleCancellationCapabilities(transaction, run.id, now);
    const settledHookSessionIds = settleClockOrSupersededHookSessions(transaction, run.id, now);
    const cancelledAttemptIds: string[] = [];
    const uncertainAttemptIds: string[] = [];
    const attemptEventIds = new Map<string, number>();

    const attempts = readCancellationAttempts(transaction, run.id);
    for (const attempt of attempts) {
      if (isLiveCancellationAttempt(attempt, now)) continue;
      const invalidLease = !isSafelyUnownedOrExpiredAttempt(attempt, now);
      const external = readAttemptExternalRows(transaction, attempt.id);
      const uncertain = invalidLease || external.length > 0;
      const event = appendCancellationAttemptEvent(transaction, {
        run,
        attempt,
        now,
        status: uncertain ? 'UNCERTAIN' : 'CANCELLED',
        causationEventId: cancellationEventId,
      });
      attemptEventIds.set(attempt.id, event.id);
      if (uncertain) uncertainAttemptIds.push(attempt.id);
      else cancelledAttemptIds.push(attempt.id);
    }

    // A terminal attempt/provider can now prove RECOVERY_SUPERSESSION for a
    // hook session even when its wall-clock deadline has not elapsed.
    settledHookSessionIds.push(
      ...settleClockOrSupersededHookSessions(transaction, run.id, now).filter(
        (id) => !settledHookSessionIds.includes(id),
      ),
    );

    const cancelledNodeRunIds: string[] = [];
    const uncertainNodeRunIds: string[] = [];
    const nodeEventIds: number[] = [];
    for (const node of readCancellationNodes(transaction, run.id)) {
      if (nodeHasLiveAttempt(transaction, node.id, now)) continue;
      const uncertain =
        nodeHasUncertainAttempt(transaction, node.id) ||
        readNodeExternalRows(transaction, node.id).length > 0;
      const cause = readLatestAttemptEventId(transaction, node.id, attemptEventIds);
      const nodeEvent = appendCancellationNodeEvent(transaction, {
        run,
        node,
        now,
        status: uncertain ? 'UNCERTAIN' : 'CANCELLED',
        causationEventId: cause ?? cancellationEventId,
      });
      nodeEventIds.push(nodeEvent.id);
      if (uncertain) uncertainNodeRunIds.push(node.id);
      else cancelledNodeRunIds.push(node.id);
    }

    const blockers = readCancellationSettlementBlockers(transaction, run.id, now);
    const liveAttemptRows = readLiveCancellationAttempts(transaction, run.id, now);
    const disposition: CancellationSettlementDisposition =
      liveAttemptRows.length > 0 ? 'WAITING' : blockers.length > 0 ? 'UNCERTAIN' : 'SETTLED';
    const nextWakeAt =
      disposition === 'WAITING'
        ? (liveAttemptRows
            .map((row) => row.lease_expires_at)
            .filter((value): value is string => value !== null)
            .map((value) => normalizeStoredTimestamp(run.id, value))
            .sort()[0] ?? null)
        : null;

    return deepFreeze({
      schemaVersion: 'beaver.cancellation-settlement/v1' as const,
      runId: run.id,
      disposition,
      cancelledAttemptIds: cancelledAttemptIds.sort(),
      uncertainAttemptIds: uncertainAttemptIds.sort(),
      cancelledNodeRunIds: cancelledNodeRunIds.sort(),
      uncertainNodeRunIds: uncertainNodeRunIds.sort(),
      cancelledCheckpointIds: cancelledCheckpoints.ids.sort(),
      settledCapabilityLeaseIds: settledCapabilityLeaseIds.sort(),
      settledHookSessionIds: settledHookSessionIds.sort(),
      lastSettlementEventId:
        [...cancelledCheckpoints.eventIds, ...attemptEventIds.values(), ...nodeEventIds].sort(
          (left, right) => right - left,
        )[0] ?? null,
      blockers,
      nextWakeAt,
      providerRecallAllowed: false as const,
      originalEffectReexecutionCount: 0 as const,
    });
  });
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
  readonly status: 'PREPARED' | 'RUNNING' | 'UNCERTAIN';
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
  const settlement = convergeCancellationSettlement(db, { lease: session.lease, now });
  if (settlement.disposition === 'WAITING') {
    throw recoveryError(
      'RECOVERY_RECONCILIATION_INCOMPLETE',
      session.runId,
      'cancellation recovery is waiting for a live attempt lease',
      {
        blockerCount: settlement.blockers.length,
        blockerDigest: sha256Id(canonicalJson(settlement.blockers)),
      },
    );
  }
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
    if (settlement.disposition === 'UNCERTAIN') {
      const unresolvedEffects = readUncertainEffects(transaction, session.runId);
      const unresolvedInvocations = readUncertainInvocations(transaction, session.runId);
      const event = appendRunStateChanged(
        transaction,
        run,
        session.lease,
        now,
        'CANCEL_REQUESTED',
        'UNCERTAIN',
        'unresolved-external-boundary',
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
       WHERE run_id = ? AND status IN ('PREPARED', 'RUNNING', 'UNCERTAIN')
       ORDER BY id`,
    )
    .all(runId) as Array<{
    id: string;
    node_run_id: string;
    attempt_id: string;
    status: 'PREPARED' | 'RUNNING' | 'UNCERTAIN';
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

function requireCancellationEvent(
  db: Db,
  run: RecoveryRunRow & { execution_id: string; workflow_version_id: string; ir_hash: string },
): number {
  const events = listWorkflowEventsSince(db, run.id, 0).filter(
    (event): event is WorkflowEventEnvelope<'run.cancellation.requested'> =>
      event.type === 'run.cancellation.requested',
  );
  if (events.length !== 1) {
    throw recoveryError(
      'RECOVERY_STATE_CHANGED',
      run.id,
      'CANCEL_REQUESTED requires exactly one durable cancellation fact',
      { cancellationEventCount: events.length },
    );
  }
  const event = events[0]!;
  if (run.cancellation_requested_at === null || run.cancellation_requested_by === null) {
    throw recoveryError(
      'RECOVERY_STATE_CHANGED',
      run.id,
      'cancellation projection is missing its timestamp or actor',
    );
  }
  let actor: TrustedCheckpointActor;
  try {
    actor = parseTrustedCheckpointActor(JSON.parse(run.cancellation_requested_by) as unknown);
  } catch {
    throw recoveryError(
      'RECOVERY_STATE_CHANGED',
      run.id,
      'cancellation projection actor is not a trusted canonical actor',
    );
  }
  const actorJson = canonicalJson(actor);
  const actorDigest = sha256Id(`beaver.cancellation-actor/v1\0${actorJson}`);
  const eventActorDigest = readPayloadString(event, 'actorDigest');
  const eventReason = readPayloadString(event, 'reason');
  if (
    run.cancellation_requested_at !== event.occurredAt ||
    run.cancellation_requested_by !== actorJson ||
    run.cancellation_reason !== eventReason ||
    event.payload.requestedBy !== actor.principalId ||
    eventActorDigest !== actorDigest
  ) {
    throw recoveryError(
      'RECOVERY_STATE_CHANGED',
      run.id,
      'cancellation event and projection do not describe the same request',
      { cancellationEventId: event.id },
    );
  }
  return event.id;
}

function cancelOpenCheckpoints(
  db: Db,
  run: RecoveryRunRow & { execution_id: string; workflow_version_id: string; ir_hash: string },
  now: string,
  cancellationEventId: number,
): { readonly ids: string[]; readonly eventIds: number[] } {
  const rows = db
    .prepare(
      `SELECT id, kind, owner_kind, owner_id, node_run_id, generation, payload_digest
       FROM checkpoints
       WHERE run_id = ? AND runtime_schema_version = 'beaver.runtime/v1'
         AND lifecycle_state = 'OPEN'
       ORDER BY generation, id`,
    )
    .all(run.id) as unknown as CancellationCheckpointRow[];
  const eventIds: number[] = [];
  for (const checkpoint of rows) {
    const nodeKey =
      checkpoint.node_run_id === null
        ? undefined
        : (
            db
              .prepare('SELECT node_key FROM node_runs WHERE id = ?')
              .get(checkpoint.node_run_id) as { node_key: string } | undefined
          )?.node_key;
    if (checkpoint.node_run_id !== null && nodeKey === undefined) {
      throw recoveryError(
        'RECOVERY_STATE_CHANGED',
        run.id,
        'checkpoint node identity disappeared during cancellation settlement',
        { checkpointId: checkpoint.id },
      );
    }
    const event = appendWorkflowEvent(
      db,
      {
        specVersion: 'beaver.event/v1',
        type: 'checkpoint.cancelled',
        occurredAt: now,
        executionId: run.execution_id,
        runId: run.id,
        workflowVersionId: run.workflow_version_id,
        irHash: run.ir_hash,
        ...(checkpoint.node_run_id === null
          ? {}
          : {
              node: {
                logicalKey: nodeKey!,
                nodeRunId: checkpoint.node_run_id,
              },
            }),
        correlation: { checkpointId: checkpoint.id, causationEventId: cancellationEventId },
        source: 'recovery:cancellation-settlement',
        payload: {
          checkpointId: checkpoint.id,
          kind: checkpoint.kind,
          ownerKind: checkpoint.owner_kind,
          ownerId: checkpoint.owner_id,
          generation: checkpoint.generation,
          payloadDigest: checkpoint.payload_digest,
        },
      },
      {
        project: (_event, projection) => {
          const updated = projection
            .prepare(
              `UPDATE checkpoints
               SET status = 'cancelled', lifecycle_state = 'CANCELLED'
               WHERE id = ? AND run_id = ? AND lifecycle_state = 'OPEN'
                 AND generation = ? AND payload_digest = ?`,
            )
            .run(checkpoint.id, run.id, checkpoint.generation, checkpoint.payload_digest);
          if (updated.changes !== 1) {
            throw recoveryError(
              'RECOVERY_STATE_CHANGED',
              run.id,
              'checkpoint cancellation lost its generation CAS',
              { checkpointId: checkpoint.id },
            );
          }
        },
      },
    );
    eventIds.push(event.id);
  }
  return { ids: rows.map((row) => row.id), eventIds };
}

function settleCancellationCapabilities(db: Db, runId: string, now: string): string[] {
  const rows = db
    .prepare(
      `SELECT capability.id, capability.expires_at,
              attempt.id AS attempt_id, attempt.status AS attempt_status,
              attempt.lease_owner, attempt.lease_epoch, attempt.lease_expires_at
       FROM capability_leases AS capability
       JOIN node_attempts AS attempt ON attempt.id = capability.attempt_id
       WHERE capability.run_id = ? AND capability.status = 'ACTIVE'
       ORDER BY capability.id`,
    )
    .all(runId) as Array<{
    id: string;
    expires_at: string;
    attempt_id: string;
    attempt_status: string;
    lease_owner: string | null;
    lease_epoch: number;
    lease_expires_at: string | null;
  }>;
  const settled: string[] = [];
  for (const row of rows) {
    if (normalizeStoredTimestamp(runId, row.expires_at) <= now) {
      const result = db
        .prepare(
          `UPDATE capability_leases
           SET status = 'EXPIRED'
           WHERE id = ? AND run_id = ? AND status = 'ACTIVE'
             AND julianday(expires_at) <= julianday(?)`,
        )
        .run(row.id, runId, now);
      if (result.changes !== 1) {
        throw recoveryError(
          'RECOVERY_STATE_CHANGED',
          runId,
          'capability expiry lost its status CAS',
          { capabilityLeaseId: row.id },
        );
      }
      settled.push(row.id);
      continue;
    }
    const attempt: CancellationAttemptRow = {
      id: row.attempt_id,
      node_run_id: '',
      node_key: '',
      ordinal: 0,
      status: row.attempt_status,
      lease_owner: row.lease_owner,
      lease_epoch: row.lease_epoch,
      lease_expires_at: row.lease_expires_at,
    };
    if (!isSafelyUnownedOrExpiredAttempt(attempt, now)) continue;
    const result = db
      .prepare(
        `UPDATE capability_leases
         SET status = 'REVOKED', revoked_at = ?, revoke_reason = 'run-cancellation'
         WHERE id = ? AND run_id = ? AND status = 'ACTIVE'`,
      )
      .run(now, row.id, runId);
    if (result.changes !== 1) {
      throw recoveryError(
        'RECOVERY_STATE_CHANGED',
        runId,
        'capability revocation lost its status CAS',
        { capabilityLeaseId: row.id },
      );
    }
    settled.push(row.id);
  }
  return settled;
}

function settleClockOrSupersededHookSessions(db: Db, runId: string, now: string): string[] {
  const rows = db
    .prepare(
      `SELECT session.id, session.issued_at, session.expires_at,
              session.attempt_lease_epoch,
              attempt.status AS attempt_status, attempt.lease_epoch AS current_attempt_epoch,
              invocation.status AS invocation_status
       FROM provider_hook_sessions AS session
       JOIN node_attempts AS attempt ON attempt.id = session.attempt_id
       JOIN provider_invocations AS invocation ON invocation.id = session.invocation_id
       WHERE session.run_id = ? AND session.status = 'ACTIVE'
       ORDER BY session.id`,
    )
    .all(runId) as Array<{
    id: string;
    issued_at: string;
    expires_at: string;
    attempt_lease_epoch: number;
    attempt_status: string;
    current_attempt_epoch: number;
    invocation_status: string;
  }>;
  const settled: string[] = [];
  for (const row of rows) {
    const expired = normalizeStoredTimestamp(runId, row.expires_at) <= now;
    const superseded =
      ['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNCERTAIN'].includes(row.attempt_status) ||
      row.current_attempt_epoch > row.attempt_lease_epoch ||
      ['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNCERTAIN'].includes(row.invocation_status);
    if (!expired && !superseded) continue;
    if (normalizeStoredTimestamp(runId, row.issued_at) > now) {
      throw recoveryError(
        'RECOVERY_STATE_CHANGED',
        runId,
        'hook session issue time postdates cancellation settlement',
        { hookSessionId: row.id },
      );
    }
    const status = expired ? 'EXPIRED' : 'REVOKED';
    const authority = expired ? 'CLOCK_EXPIRY' : 'RECOVERY_SUPERSESSION';
    const reason = expired ? 'run-cancellation-deadline' : 'run-cancellation-superseded';
    const result = db
      .prepare(
        `UPDATE provider_hook_sessions
         SET status = ?, terminal_at = ?, terminal_authority = ?, terminal_reason = ?
         WHERE id = ? AND run_id = ? AND status = 'ACTIVE'`,
      )
      .run(status, now, authority, reason, row.id, runId);
    if (result.changes !== 1) {
      throw recoveryError(
        'RECOVERY_STATE_CHANGED',
        runId,
        'hook session settlement lost its status CAS',
        { hookSessionId: row.id },
      );
    }
    settled.push(row.id);
  }
  return settled;
}

function readCancellationAttempts(db: Db, runId: string): CancellationAttemptRow[] {
  return db
    .prepare(
      `SELECT attempt.id, attempt.node_run_id, node.node_key, attempt.ordinal,
              attempt.status, attempt.lease_owner, attempt.lease_epoch,
              attempt.lease_expires_at
       FROM node_attempts AS attempt
       JOIN node_runs AS node ON node.id = attempt.node_run_id
       WHERE node.run_id = ?
         AND attempt.status IN ('PENDING', 'LEASED', 'RUNNING', 'WAITING')
       ORDER BY node.node_index, attempt.ordinal, attempt.id`,
    )
    .all(runId) as unknown as CancellationAttemptRow[];
}

function readLiveCancellationAttempts(
  db: Db,
  runId: string,
  now: string,
): CancellationAttemptRow[] {
  return readCancellationAttempts(db, runId).filter((attempt) =>
    isLiveCancellationAttempt(attempt, now),
  );
}

function isLiveCancellationAttempt(attempt: CancellationAttemptRow, now: string): boolean {
  return (
    ['LEASED', 'RUNNING', 'WAITING'].includes(attempt.status) &&
    attempt.lease_owner !== null &&
    attempt.lease_owner.trim().length > 0 &&
    attempt.lease_epoch >= 1 &&
    attempt.lease_expires_at !== null &&
    normalizeStoredTimestamp(attempt.id, attempt.lease_expires_at) > now
  );
}

function isSafelyUnownedOrExpiredAttempt(attempt: CancellationAttemptRow, now: string): boolean {
  if (attempt.status === 'PENDING') {
    return attempt.lease_owner === null && attempt.lease_expires_at === null;
  }
  if (!['LEASED', 'RUNNING', 'WAITING'].includes(attempt.status)) return true;
  return (
    attempt.lease_owner !== null &&
    attempt.lease_owner.trim().length > 0 &&
    attempt.lease_epoch >= 1 &&
    attempt.lease_expires_at !== null &&
    normalizeStoredTimestamp(attempt.id, attempt.lease_expires_at) <= now
  );
}

function readAttemptExternalRows(db: Db, attemptId: string): CancellationExternalRow[] {
  return readExternalRows(db, 'attempt.id = ?', attemptId);
}

function readNodeExternalRows(db: Db, nodeRunId: string): CancellationExternalRow[] {
  return readExternalRows(db, 'node.id = ?', nodeRunId);
}

function readExternalRows(
  db: Db,
  identityPredicate: 'attempt.id = ?' | 'node.id = ?',
  identity: string,
): CancellationExternalRow[] {
  const rows: CancellationExternalRow[] = [];
  const append = (
    kind: CancellationExternalRow['kind'],
    values: Array<{ id: string; attempt_id: string; status: string }>,
  ): void => {
    for (const value of values) rows.push({ kind, ...value });
  };
  append(
    'provider-invocation',
    db
      .prepare(
        `SELECT invocation.id, invocation.attempt_id, invocation.status
         FROM provider_invocations AS invocation
         JOIN node_attempts AS attempt ON attempt.id = invocation.attempt_id
         JOIN node_runs AS node ON node.id = attempt.node_run_id
         WHERE ${identityPredicate}
           AND invocation.status IN ('PREPARED', 'RUNNING', 'UNCERTAIN')
         ORDER BY invocation.id`,
      )
      .all(identity) as Array<{ id: string; attempt_id: string; status: string }>,
  );
  append(
    'effect',
    db
      .prepare(
        `SELECT effect.id, effect.attempt_id, effect.status
         FROM effect_receipts AS effect
         JOIN node_attempts AS attempt ON attempt.id = effect.attempt_id
         JOIN node_runs AS node ON node.id = attempt.node_run_id
         WHERE ${identityPredicate} AND effect.status IN ('PREPARED', 'UNCERTAIN')
         ORDER BY effect.id`,
      )
      .all(identity) as Array<{ id: string; attempt_id: string; status: string }>,
  );
  append(
    'hook-session',
    db
      .prepare(
        `SELECT session.id, session.attempt_id, session.status
         FROM provider_hook_sessions AS session
         JOIN node_attempts AS attempt ON attempt.id = session.attempt_id
         JOIN node_runs AS node ON node.id = attempt.node_run_id
         WHERE ${identityPredicate} AND session.status = 'ACTIVE'
         ORDER BY session.id`,
      )
      .all(identity) as Array<{ id: string; attempt_id: string; status: string }>,
  );
  append(
    'workspace',
    db
      .prepare(
        `SELECT workspace.id, attempt.id AS attempt_id, workspace.status
         FROM attempt_workspaces AS workspace
         JOIN node_attempts AS attempt ON attempt.id = workspace.attempt_id
         JOIN node_runs AS node ON node.id = attempt.node_run_id
         WHERE ${identityPredicate}
           AND workspace.status IN ('ALLOCATED', 'DIRTY', 'COMMITTED', 'UNCERTAIN')
         ORDER BY workspace.id`,
      )
      .all(identity) as Array<{ id: string; attempt_id: string; status: string }>,
  );
  return rows.sort(compareCancellationBlockerIdentity);
}

function appendCancellationAttemptEvent(
  db: Db,
  input: {
    readonly run: RecoveryRunRow & {
      execution_id: string;
      workflow_version_id: string;
      ir_hash: string;
    };
    readonly attempt: CancellationAttemptRow;
    readonly now: string;
    readonly status: 'CANCELLED' | 'UNCERTAIN';
    readonly causationEventId: number;
  },
): WorkflowEventEnvelope {
  const reasonCode =
    input.status === 'CANCELLED'
      ? 'run-cancellation-no-external-boundary'
      : 'run-cancellation-external-boundary-unresolved';
  return appendWorkflowEvent(
    db,
    {
      specVersion: 'beaver.event/v1',
      type: input.status === 'CANCELLED' ? 'attempt.cancelled' : 'attempt.uncertain',
      occurredAt: input.now,
      executionId: input.run.execution_id,
      runId: input.run.id,
      workflowVersionId: input.run.workflow_version_id,
      irHash: input.run.ir_hash,
      node: {
        logicalKey: input.attempt.node_key,
        nodeRunId: input.attempt.node_run_id,
        attemptId: input.attempt.id,
        ordinal: input.attempt.ordinal,
      },
      correlation: { causationEventId: input.causationEventId },
      source: 'recovery:cancellation-settlement',
      payload: input.status === 'CANCELLED' ? { reasonCode } : { reason: reasonCode },
    },
    {
      project: (_event, projection) => {
        const result = projection
          .prepare(
            `UPDATE node_attempts
             SET status = ?, lease_owner = NULL, lease_expires_at = NULL,
                 heartbeat_at = ?, ended_at = ?, result_digest = NULL,
                 failure_code = ?, failure_detail = NULL
             WHERE id = ? AND node_run_id = ? AND status = ?
               AND lease_owner IS ? AND lease_epoch = ? AND lease_expires_at IS ?`,
          )
          .run(
            input.status,
            input.now,
            input.now,
            reasonCode,
            input.attempt.id,
            input.attempt.node_run_id,
            input.attempt.status,
            input.attempt.lease_owner,
            input.attempt.lease_epoch,
            input.attempt.lease_expires_at,
          );
        if (result.changes !== 1) {
          throw recoveryError(
            'RECOVERY_STATE_CHANGED',
            input.run.id,
            'attempt cancellation settlement lost its lease-state CAS',
            { attemptId: input.attempt.id },
          );
        }
      },
    },
  );
}

function readCancellationNodes(db: Db, runId: string): CancellationNodeRow[] {
  return db
    .prepare(
      `SELECT id, node_key, status FROM node_runs
       WHERE run_id = ?
         AND status IN ('PENDING', 'READY', 'RUNNING', 'WAITING_APPROVAL')
       ORDER BY node_index, id`,
    )
    .all(runId) as unknown as CancellationNodeRow[];
}

function nodeHasLiveAttempt(db: Db, nodeRunId: string, now: string): boolean {
  const rows = db
    .prepare(
      `SELECT attempt.id, attempt.node_run_id, node.node_key, attempt.ordinal,
              attempt.status, attempt.lease_owner, attempt.lease_epoch,
              attempt.lease_expires_at
       FROM node_attempts AS attempt
       JOIN node_runs AS node ON node.id = attempt.node_run_id
       WHERE attempt.node_run_id = ?
         AND attempt.status IN ('PENDING', 'LEASED', 'RUNNING', 'WAITING')`,
    )
    .all(nodeRunId) as unknown as CancellationAttemptRow[];
  return rows.some((attempt) => isLiveCancellationAttempt(attempt, now));
}

function nodeHasUncertainAttempt(db: Db, nodeRunId: string): boolean {
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM node_attempts
         WHERE node_run_id = ? AND status = 'UNCERTAIN' LIMIT 1`,
      )
      .get(nodeRunId),
  );
}

function readLatestAttemptEventId(
  db: Db,
  nodeRunId: string,
  newlyAppended: ReadonlyMap<string, number>,
): number | undefined {
  const attemptIds = db
    .prepare('SELECT id FROM node_attempts WHERE node_run_id = ? ORDER BY ordinal DESC, id DESC')
    .all(nodeRunId) as Array<{ id: string }>;
  for (const attempt of attemptIds) {
    const id = newlyAppended.get(attempt.id);
    if (id !== undefined) return id;
  }
  const row = db
    .prepare(
      `SELECT id FROM events
       WHERE node_run_id = ? AND attempt_id IS NOT NULL
         AND type IN ('attempt.cancelled', 'attempt.uncertain')
       ORDER BY id DESC LIMIT 1`,
    )
    .get(nodeRunId) as { id: number } | undefined;
  return row?.id;
}

function appendCancellationNodeEvent(
  db: Db,
  input: {
    readonly run: RecoveryRunRow & {
      execution_id: string;
      workflow_version_id: string;
      ir_hash: string;
    };
    readonly node: CancellationNodeRow;
    readonly now: string;
    readonly status: 'CANCELLED' | 'UNCERTAIN';
    readonly causationEventId: number;
  },
): WorkflowEventEnvelope {
  const reasonCode =
    input.status === 'CANCELLED'
      ? 'run-cancellation-no-external-boundary'
      : 'run-cancellation-external-boundary-unresolved';
  return appendWorkflowEvent(
    db,
    {
      specVersion: 'beaver.event/v1',
      type: input.status === 'CANCELLED' ? 'node.cancelled' : 'node.uncertain',
      occurredAt: input.now,
      executionId: input.run.execution_id,
      runId: input.run.id,
      workflowVersionId: input.run.workflow_version_id,
      irHash: input.run.ir_hash,
      node: { logicalKey: input.node.node_key, nodeRunId: input.node.id },
      correlation: { causationEventId: input.causationEventId },
      source: 'recovery:cancellation-settlement',
      payload: input.status === 'CANCELLED' ? { reasonCode } : { reason: reasonCode },
    },
    {
      project: (_event, projection) => {
        const result = projection
          .prepare(
            `UPDATE node_runs
             SET status = ?, ended_at = ?, output_digest = NULL,
                 failure_code = ?, failure_detail = NULL
             WHERE id = ? AND run_id = ? AND status = ?`,
          )
          .run(input.status, input.now, reasonCode, input.node.id, input.run.id, input.node.status);
        if (result.changes !== 1) {
          throw recoveryError(
            'RECOVERY_STATE_CHANGED',
            input.run.id,
            'node cancellation settlement lost its status CAS',
            { nodeRunId: input.node.id },
          );
        }
      },
    },
  );
}

function readCancellationSettlementBlockers(
  db: Db,
  runId: string,
  now: string,
): CancellationSettlementBlocker[] {
  const blockers: CancellationSettlementBlocker[] = [];
  for (const attempt of readLiveCancellationAttempts(db, runId, now)) {
    blockers.push({
      kind: 'attempt-lease',
      id: attempt.id,
      attemptId: attempt.id,
      status: attempt.status,
      reasonCode: 'live-attempt-lease',
    });
  }
  const uncertainAttempts = db
    .prepare(
      `SELECT attempt.id, attempt.status
       FROM node_attempts AS attempt
       JOIN node_runs AS node ON node.id = attempt.node_run_id
       WHERE node.run_id = ? AND attempt.status = 'UNCERTAIN'
       ORDER BY attempt.id`,
    )
    .all(runId) as Array<{ id: string; status: string }>;
  for (const attempt of uncertainAttempts) {
    blockers.push({
      kind: 'attempt-lease',
      id: attempt.id,
      attemptId: attempt.id,
      status: attempt.status,
      reasonCode: 'attempt-settlement-uncertain',
    });
  }
  for (const external of readExternalRowsForRun(db, runId)) {
    blockers.push({
      kind: external.kind,
      id: external.id,
      attemptId: external.attempt_id,
      status: external.status,
      reasonCode: `${external.kind}-unresolved`,
    });
  }
  const activeCapabilities = db
    .prepare(
      `SELECT id, attempt_id, status FROM capability_leases
       WHERE run_id = ? AND status = 'ACTIVE' ORDER BY id`,
    )
    .all(runId) as Array<{ id: string; attempt_id: string; status: string }>;
  for (const capability of activeCapabilities) {
    blockers.push({
      kind: 'capability-lease',
      id: capability.id,
      attemptId: capability.attempt_id,
      status: capability.status,
      reasonCode: 'capability-lease-unresolved',
    });
  }
  const uncertainNodes = db
    .prepare(
      "SELECT id, status FROM node_runs WHERE run_id = ? AND status = 'UNCERTAIN' ORDER BY id",
    )
    .all(runId) as Array<{ id: string; status: string }>;
  for (const node of uncertainNodes) {
    blockers.push({
      kind: 'node',
      id: node.id,
      attemptId: null,
      status: node.status,
      reasonCode: 'node-settlement-uncertain',
    });
  }
  return blockers.sort(compareCancellationBlockers);
}

function readExternalRowsForRun(db: Db, runId: string): CancellationExternalRow[] {
  const nodeRows = db
    .prepare('SELECT id FROM node_runs WHERE run_id = ? ORDER BY id')
    .all(runId) as Array<{ id: string }>;
  const rows = nodeRows.flatMap((node) => readNodeExternalRows(db, node.id));
  const unique = new Map(rows.map((row) => [`${row.kind}\0${row.id}`, row] as const));
  return [...unique.values()].sort(compareCancellationBlockerIdentity);
}

function compareCancellationBlockerIdentity(
  left: CancellationExternalRow,
  right: CancellationExternalRow,
): number {
  return left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id);
}

function compareCancellationBlockers(
  left: CancellationSettlementBlocker,
  right: CancellationSettlementBlocker,
): number {
  return left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id);
}

interface RuntimeSettlementBlocker {
  readonly kind:
    | 'node'
    | 'attempt'
    | 'invocation'
    | 'capability-lease'
    | 'hook-session'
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
         WHERE node.run_id = ? AND attempt.status IN ('PENDING', 'LEASED', 'RUNNING', 'WAITING')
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
  append(
    'hook-session',
    db
      .prepare(
        `SELECT id, status FROM provider_hook_sessions
         WHERE run_id = ? AND status = 'ACTIVE' ORDER BY id`,
      )
      .all(runId) as Array<{ id: string; status: string }>,
  );
  append(
    'checkpoint',
    db
      .prepare(
        `SELECT id, lifecycle_state AS status FROM checkpoints
         WHERE run_id = ? AND runtime_schema_version = 'beaver.runtime/v1'
           AND lifecycle_state = 'OPEN' ORDER BY id`,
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
