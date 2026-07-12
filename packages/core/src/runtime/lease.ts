import type { Db } from '../workspace/db.js';
import { withTransaction } from '../workspace/transaction.js';

import { RuntimeLeaseError, type RuntimeLeaseTargetKind } from './errors.js';

export const RUN_LEASE_ELIGIBLE_STATUSES = [
  'PENDING',
  'RUNNING',
  'PAUSED',
  'WAITING_APPROVAL',
  'CANCEL_REQUESTED',
  'UNCERTAIN',
] as const;

export type RunLeaseEligibleStatus = (typeof RUN_LEASE_ELIGIBLE_STATUSES)[number];
export type AttemptLeaseStatus = 'LEASED' | 'RUNNING' | 'WAITING';

const RUN_LEASE_ELIGIBLE_STATUS_SET: ReadonlySet<string> = new Set(RUN_LEASE_ELIGIBLE_STATUSES);
const ATTEMPT_LEASE_ELIGIBLE_STATUSES = ['PENDING', 'LEASED', 'RUNNING', 'WAITING'] as const;
const ATTEMPT_LEASE_ELIGIBLE_STATUS_SET: ReadonlySet<string> = new Set(
  ATTEMPT_LEASE_ELIGIBLE_STATUSES,
);

export interface RunLease {
  readonly kind: 'run';
  readonly runId: string;
  readonly owner: string;
  readonly epoch: number;
  readonly expiresAt: string;
  readonly recovered: boolean;
}

export interface AttemptLease {
  readonly kind: 'attempt';
  readonly runId: string;
  readonly nodeRunId: string;
  readonly attemptId: string;
  readonly ordinal: number;
  /** Recovery preserves RUNNING/WAITING instead of erasing the restart point. */
  readonly status: AttemptLeaseStatus;
  readonly owner: string;
  readonly epoch: number;
  readonly expiresAt: string;
  readonly recovered: boolean;
  readonly recoveryCount: number;
}

export interface ClaimRunLeaseInput {
  readonly runId: string;
  readonly owner: string;
  readonly now: string;
  readonly ttlMs: number;
  readonly eligibleStatuses: readonly RunLeaseEligibleStatus[];
}

export interface HeartbeatRunLeaseInput {
  readonly lease: RunLease;
  readonly now: string;
  readonly ttlMs: number;
}

export interface ClaimAttemptLeaseInput {
  readonly attemptId: string;
  readonly owner: string;
  /** The scheduler lease authorizing creation or recovery of this worker lease. */
  readonly runLease: RunLease;
  readonly now: string;
  readonly ttlMs: number;
}

export interface HeartbeatAttemptLeaseInput {
  readonly lease: AttemptLease;
  readonly now: string;
  readonly ttlMs: number;
}

export interface LeaseFenceInput<TLease extends RunLease | AttemptLease> {
  readonly lease: TLease;
  readonly now: string;
}

export type AttemptCompletionOutcome =
  | { readonly status: 'SUCCEEDED'; readonly resultDigest: string }
  | {
      readonly status: 'FAILED' | 'CANCELLED' | 'UNCERTAIN';
      readonly failureCode: string;
      readonly failureDetail?: string;
    };

export interface CommitAttemptCompletionInput {
  readonly lease: AttemptLease;
  readonly now: string;
  readonly outcome: AttemptCompletionOutcome;
}

export interface CompletedAttempt {
  readonly attemptId: string;
  readonly nodeRunId: string;
  readonly ordinal: number;
  readonly status: AttemptCompletionOutcome['status'];
  readonly leaseOwner: null;
  readonly leaseEpoch: number;
  readonly leaseExpiresAt: null;
  readonly heartbeatAt: string;
  readonly recoveryCount: number;
  readonly endedAt: string;
  readonly resultDigest: string | null;
  readonly failureCode: string | null;
  readonly failureDetail: string | null;
}

interface RunLeaseRow {
  readonly id: string;
  readonly status: string;
  readonly runtime_schema_version: string;
  readonly lease_owner: string | null;
  readonly lease_epoch: number;
  readonly lease_expires_at: string | null;
}

interface AttemptLeaseRow {
  readonly id: string;
  readonly node_run_id: string;
  readonly ordinal: number;
  readonly status: string;
  readonly lease_owner: string | null;
  readonly lease_epoch: number;
  readonly lease_expires_at: string | null;
  readonly heartbeat_at: string | null;
  readonly recovery_count: number;
  readonly result_digest: string | null;
  readonly failure_code: string | null;
  readonly failure_detail: string | null;
  readonly ended_at: string | null;
}

interface AttemptIdentityRow extends AttemptLeaseRow {
  readonly run_id: string;
}

interface LeaseWindow {
  readonly now: string;
  readonly expiresAt: string;
}

/**
 * CAS-acquire a scheduler lease for one pinned v1 run.
 *
 * A live lease is never replaced, including by the same owner. The owner must
 * heartbeat instead. Reacquisition after expiry increments the epoch once,
 * producing a new fencing token.
 */
export function claimRunLease(db: Db, input: ClaimRunLeaseInput): RunLease {
  assertIdentifier('run', input.runId, 'runId');
  assertOwner('run', input.runId, input.owner);
  const window = leaseWindow('run', input.runId, input.now, input.ttlMs);
  const eligibleStatuses = normalizeRunStatuses(input.runId, input.eligibleStatuses);
  const placeholders = eligibleStatuses.map(() => '?').join(', ');

  return withTransaction(db, () => {
    const row = db
      .prepare(
        `UPDATE runs
         SET lease_owner = ?,
             lease_epoch = lease_epoch + 1,
             lease_expires_at = ?
         WHERE id = ?
           AND runtime_schema_version = 'beaver.runtime/v1'
           AND status IN (${placeholders})
           AND (
             (lease_owner IS NULL AND lease_expires_at IS NULL)
             OR
             (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL
              AND lease_epoch >= 1 AND lease_expires_at <= ?)
           )
         RETURNING id, status, runtime_schema_version, lease_owner,
                   lease_epoch, lease_expires_at`,
      )
      .get(input.owner, window.expiresAt, input.runId, ...eligibleStatuses, window.now) as
      | RunLeaseRow
      | undefined;

    if (!row) {
      throwClaimFailure(db, 'run', input.runId, window.now, eligibleStatuses);
    }
    return freezeRunLease(row);
  });
}

/** Extend a live run lease without changing its fencing epoch. */
export function heartbeatRunLease(db: Db, input: HeartbeatRunLeaseInput): RunLease {
  assertRunLease(input.lease);
  const window = leaseWindow('run', input.lease.runId, input.now, input.ttlMs);

  return withTransaction(db, () => {
    const row = updateRunFence(db, input.lease, window.now, window.expiresAt);
    if (!row) throwFenceFailure(db, input.lease, window.now);
    return freezeRunLease(row, input.lease.recovered);
  });
}

/**
 * Execute synchronous SQLite projection writes only while the run fencing
 * token is current. The validation UPDATE acquires the write lock before the
 * callback, so a takeover cannot interleave between the fence and its writes.
 */
export function withRunLeaseFence<T>(
  db: Db,
  input: LeaseFenceInput<RunLease>,
  write: (transaction: Db) => T,
): T {
  assertRunLease(input.lease);
  const now = normalizeTimestamp('run', input.lease.runId, input.now, 'now');

  return withTransaction(db, () => {
    const row = db
      .prepare(
        `UPDATE runs
         SET lease_expires_at = lease_expires_at
         WHERE id = ?
           AND runtime_schema_version = 'beaver.runtime/v1'
           AND lease_owner = ?
           AND lease_epoch = ?
           AND lease_expires_at > ?
           AND status NOT IN ('COMPLETED', 'FAILED', 'ABORTED')
         RETURNING id`,
      )
      .get(input.lease.runId, input.lease.owner, input.lease.epoch, now);
    if (!row) throwFenceFailure(db, input.lease, now);
    return runSynchronousWrite('run', input.lease.runId, write, db);
  });
}

/**
 * CAS-acquire a node attempt. A current run lease is required so a stale
 * scheduler cannot create or recover worker ownership after its own takeover.
 */
export function claimAttemptLease(db: Db, input: ClaimAttemptLeaseInput): AttemptLease {
  assertIdentifier('attempt', input.attemptId, 'attemptId');
  assertOwner('attempt', input.attemptId, input.owner);
  assertRunLease(input.runLease);
  const window = leaseWindow('attempt', input.attemptId, input.now, input.ttlMs);

  return withTransaction(db, () => {
    const row = db
      .prepare(
        `UPDATE node_attempts
         SET status = CASE WHEN status = 'PENDING' THEN 'LEASED' ELSE status END,
             lease_owner = ?,
             lease_epoch = lease_epoch + 1,
             lease_expires_at = ?,
             heartbeat_at = ?,
             recovery_count = recovery_count +
               CASE WHEN lease_epoch > 0 OR status <> 'PENDING' THEN 1 ELSE 0 END
         WHERE id = ?
           AND status IN ('PENDING', 'LEASED', 'RUNNING', 'WAITING')
           AND (
             (lease_owner IS NULL AND lease_expires_at IS NULL)
             OR
             (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL
              AND lease_epoch >= 1 AND lease_expires_at <= ?)
           )
           AND EXISTS (
             SELECT 1
             FROM node_runs AS node
             JOIN runs AS run ON run.id = node.run_id
             WHERE node.id = node_attempts.node_run_id
               AND run.id = ?
               AND run.runtime_schema_version = 'beaver.runtime/v1'
               AND run.lease_owner = ?
               AND run.lease_epoch = ?
               AND run.lease_expires_at > ?
               AND run.status NOT IN ('COMPLETED', 'FAILED', 'ABORTED')
           )
         RETURNING id, node_run_id, ordinal, status, lease_owner, lease_epoch,
                   lease_expires_at, heartbeat_at, recovery_count,
                   result_digest, failure_code, failure_detail, ended_at`,
      )
      .get(
        input.owner,
        window.expiresAt,
        window.now,
        input.attemptId,
        window.now,
        input.runLease.runId,
        input.runLease.owner,
        input.runLease.epoch,
        window.now,
      ) as AttemptLeaseRow | undefined;

    if (!row) {
      throwAttemptClaimFailure(db, input, window.now);
    }
    return freezeAttemptLease(input.runLease.runId, row);
  });
}

/** Extend a live attempt lease; owner and epoch are both mandatory. */
export function heartbeatAttemptLease(db: Db, input: HeartbeatAttemptLeaseInput): AttemptLease {
  assertAttemptLease(input.lease);
  const window = leaseWindow('attempt', input.lease.attemptId, input.now, input.ttlMs);

  return withTransaction(db, () => {
    const row = db
      .prepare(
        `UPDATE node_attempts
         SET lease_expires_at = ?, heartbeat_at = ?
         WHERE id = ?
           AND lease_owner = ?
           AND lease_epoch = ?
           AND lease_expires_at > ?
           AND status IN ('LEASED', 'RUNNING', 'WAITING')
         RETURNING id, node_run_id, ordinal, status, lease_owner, lease_epoch,
                   lease_expires_at, heartbeat_at, recovery_count,
                   result_digest, failure_code, failure_detail, ended_at`,
      )
      .get(
        window.expiresAt,
        window.now,
        input.lease.attemptId,
        input.lease.owner,
        input.lease.epoch,
        window.now,
      ) as AttemptLeaseRow | undefined;
    if (!row) throwFenceFailure(db, input.lease, window.now);
    return freezeAttemptLease(input.lease.runId, row);
  });
}

/**
 * Guard any synchronous attempt-owned ledger writes with a write-locking CAS.
 * Stale callbacks are never invoked, so output, cost, event, and node writes
 * remain at zero when the token is rejected.
 */
export function withAttemptLeaseFence<T>(
  db: Db,
  input: LeaseFenceInput<AttemptLease>,
  write: (transaction: Db) => T,
): T {
  assertAttemptLease(input.lease);
  const now = normalizeTimestamp('attempt', input.lease.attemptId, input.now, 'now');

  return withTransaction(db, () => {
    const row = db
      .prepare(
        `UPDATE node_attempts
         SET heartbeat_at = heartbeat_at
         WHERE id = ?
           AND lease_owner = ?
           AND lease_epoch = ?
           AND lease_expires_at > ?
           AND status IN ('LEASED', 'RUNNING', 'WAITING')
         RETURNING id`,
      )
      .get(input.lease.attemptId, input.lease.owner, input.lease.epoch, now);
    if (!row) throwFenceFailure(db, input.lease, now);
    return runSynchronousWrite('attempt', input.lease.attemptId, write, db);
  });
}

/**
 * Atomically terminalize an attempt and write its semantic projections/event.
 * The attempt CAS happens first in the same transaction; a stale writer never
 * reaches `writeProjection`.
 */
export function commitAttemptCompletion(
  db: Db,
  input: CommitAttemptCompletionInput,
  writeProjection: (transaction: Db, completion: CompletedAttempt) => unknown,
): CompletedAttempt {
  assertAttemptLease(input.lease);
  const now = normalizeTimestamp('attempt', input.lease.attemptId, input.now, 'now');
  const outcome = normalizeOutcome(input.lease.attemptId, input.outcome);

  return withTransaction(db, () => {
    const row = db
      .prepare(
        `UPDATE node_attempts
         SET status = ?,
             lease_owner = NULL,
             lease_expires_at = NULL,
             heartbeat_at = ?,
             ended_at = ?,
             result_digest = ?,
             failure_code = ?,
             failure_detail = ?
         WHERE id = ?
           AND lease_owner = ?
           AND lease_epoch = ?
           AND lease_expires_at > ?
           AND status IN ('LEASED', 'RUNNING', 'WAITING')
         RETURNING id, node_run_id, ordinal, status, lease_owner, lease_epoch,
                   lease_expires_at, heartbeat_at, recovery_count,
                   result_digest, failure_code, failure_detail, ended_at`,
      )
      .get(
        outcome.status,
        now,
        now,
        outcome.resultDigest,
        outcome.failureCode,
        outcome.failureDetail,
        input.lease.attemptId,
        input.lease.owner,
        input.lease.epoch,
        now,
      ) as AttemptLeaseRow | undefined;
    if (!row) throwFenceFailure(db, input.lease, now);

    const completion = freezeCompletedAttempt(row);
    runSynchronousWrite(
      'attempt',
      input.lease.attemptId,
      () => writeProjection(db, completion),
      db,
    );
    return completion;
  });
}

function updateRunFence(
  db: Db,
  lease: RunLease,
  now: string,
  expiresAt: string,
): RunLeaseRow | undefined {
  return db
    .prepare(
      `UPDATE runs
       SET lease_expires_at = ?
       WHERE id = ?
         AND runtime_schema_version = 'beaver.runtime/v1'
         AND lease_owner = ?
         AND lease_epoch = ?
         AND lease_expires_at > ?
         AND status NOT IN ('COMPLETED', 'FAILED', 'ABORTED')
       RETURNING id, status, runtime_schema_version, lease_owner,
                 lease_epoch, lease_expires_at`,
    )
    .get(expiresAt, lease.runId, lease.owner, lease.epoch, now) as RunLeaseRow | undefined;
}

function throwAttemptClaimFailure(db: Db, input: ClaimAttemptLeaseInput, now: string): never {
  const attempt = readAttemptIdentity(db, input.attemptId);
  if (!attempt) {
    throw leaseError('LEASE_TARGET_NOT_FOUND', 'attempt', input.attemptId);
  }

  const run = readRun(db, attempt.run_id);
  if (
    !run ||
    attempt.run_id !== input.runLease.runId ||
    run.runtime_schema_version !== 'beaver.runtime/v1' ||
    run.lease_owner !== input.runLease.owner ||
    run.lease_epoch !== input.runLease.epoch ||
    !run.lease_expires_at ||
    run.lease_expires_at <= now ||
    isRunTerminal(run.status)
  ) {
    throw fenceError(input.runLease, run);
  }

  classifyClaimableRow('attempt', attempt, now, ATTEMPT_LEASE_ELIGIBLE_STATUS_SET);
  throw leaseError('LEASE_CAS_CONFLICT', 'attempt', input.attemptId, rowDetails(attempt));
}

function throwClaimFailure(
  db: Db,
  kind: 'run',
  id: string,
  now: string,
  eligibleStatuses: readonly string[],
): never {
  const row = readRun(db, id);
  if (!row) throw leaseError('LEASE_TARGET_NOT_FOUND', kind, id);
  if (row.runtime_schema_version !== 'beaver.runtime/v1') {
    throw leaseError('LEASE_RUNTIME_INCOMPATIBLE', kind, id, rowDetails(row));
  }
  classifyClaimableRow(kind, row, now, new Set(eligibleStatuses));
  throw leaseError('LEASE_CAS_CONFLICT', kind, id, rowDetails(row));
}

function classifyClaimableRow(
  kind: RuntimeLeaseTargetKind,
  row: RunLeaseRow | AttemptLeaseRow,
  now: string,
  eligibleStatuses: ReadonlySet<string>,
): void {
  if (!eligibleStatuses.has(row.status)) {
    throw leaseError('LEASE_STATUS_INELIGIBLE', kind, row.id, rowDetails(row));
  }

  const ownerPresent = row.lease_owner !== null;
  const expiryPresent = row.lease_expires_at !== null;
  if (ownerPresent !== expiryPresent) {
    throw leaseError('LEASE_STATE_INVALID', kind, row.id, {
      ...rowDetails(row),
      reason: 'lease owner and expiry must either both be present or both be null',
    });
  }
  if (!Number.isSafeInteger(row.lease_epoch) || row.lease_epoch < 0) {
    throw leaseError('LEASE_STATE_INVALID', kind, row.id, {
      ...rowDetails(row),
      reason: 'lease epoch must be a non-negative safe integer',
    });
  }
  if (
    ownerPresent &&
    (row.lease_epoch < 1 || row.lease_owner === null || row.lease_owner.trim().length === 0)
  ) {
    throw leaseError('LEASE_STATE_INVALID', kind, row.id, {
      ...rowDetails(row),
      reason: 'an owned lease requires a positive epoch and non-empty owner',
    });
  }
  if (row.lease_expires_at !== null) {
    const expiryMs = Date.parse(row.lease_expires_at);
    if (!Number.isFinite(expiryMs)) {
      throw leaseError('LEASE_STATE_INVALID', kind, row.id, {
        ...rowDetails(row),
        reason: 'current lease expiry must be a valid timestamp',
      });
    }
    const currentExpiry = new Date(expiryMs).toISOString();
    if (currentExpiry > now) {
      throw leaseError('LEASE_LIVE', kind, row.id, rowDetails(row));
    }
  }
}

function throwFenceFailure(db: Db, lease: RunLease | AttemptLease, now: string): never {
  if (lease.kind === 'run') {
    const row = readRun(db, lease.runId);
    if (!row) throw leaseError('LEASE_TARGET_NOT_FOUND', 'run', lease.runId);
    throw fenceError(lease, row, now);
  }

  const row = readAttempt(db, lease.attemptId);
  if (!row) throw leaseError('LEASE_TARGET_NOT_FOUND', 'attempt', lease.attemptId);
  throw fenceError(lease, row, now);
}

function fenceError(
  lease: RunLease | AttemptLease,
  row: RunLeaseRow | AttemptLeaseRow | null | undefined,
  _now?: string,
): RuntimeLeaseError {
  const kind = lease.kind;
  const id = lease.kind === 'run' ? lease.runId : lease.attemptId;
  return leaseError('LEASE_FENCE_REJECTED', kind, id, row ? rowDetails(row) : {});
}

function readRun(db: Db, id: string): RunLeaseRow | undefined {
  return db
    .prepare(
      `SELECT id, status, runtime_schema_version, lease_owner,
              lease_epoch, lease_expires_at
       FROM runs WHERE id = ?`,
    )
    .get(id) as RunLeaseRow | undefined;
}

function readAttempt(db: Db, id: string): AttemptLeaseRow | undefined {
  return db
    .prepare(
      `SELECT id, node_run_id, ordinal, status, lease_owner, lease_epoch,
              lease_expires_at, heartbeat_at, recovery_count, result_digest,
              failure_code, failure_detail, ended_at
       FROM node_attempts WHERE id = ?`,
    )
    .get(id) as AttemptLeaseRow | undefined;
}

function readAttemptIdentity(db: Db, id: string): AttemptIdentityRow | undefined {
  return db
    .prepare(
      `SELECT attempt.id, attempt.node_run_id, attempt.ordinal, attempt.status,
              attempt.lease_owner, attempt.lease_epoch, attempt.lease_expires_at,
              attempt.heartbeat_at, attempt.recovery_count, attempt.result_digest,
              attempt.failure_code, attempt.failure_detail, attempt.ended_at,
              node.run_id
       FROM node_attempts AS attempt
       JOIN node_runs AS node ON node.id = attempt.node_run_id
       WHERE attempt.id = ?`,
    )
    .get(id) as AttemptIdentityRow | undefined;
}

function normalizeRunStatuses(
  runId: string,
  statuses: readonly RunLeaseEligibleStatus[],
): RunLeaseEligibleStatus[] {
  if (!Array.isArray(statuses) || statuses.length === 0) {
    throw leaseError('LEASE_INVALID_ARGUMENT', 'run', runId, {
      reason: 'eligibleStatuses must contain at least one status',
    });
  }
  const unique = [...new Set<string>(statuses)].sort();
  if (unique.some((status) => !RUN_LEASE_ELIGIBLE_STATUS_SET.has(status))) {
    throw leaseError('LEASE_INVALID_ARGUMENT', 'run', runId, {
      reason: 'eligibleStatuses contains an unsupported or terminal status',
    });
  }
  return unique as RunLeaseEligibleStatus[];
}

function leaseWindow(
  kind: RuntimeLeaseTargetKind,
  id: string,
  nowInput: string,
  ttlMs: number,
): LeaseWindow {
  const now = normalizeTimestamp(kind, id, nowInput, 'now');
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw leaseError('LEASE_INVALID_ARGUMENT', kind, id, {
      reason: 'ttlMs must be a positive safe integer',
    });
  }
  const expiresMs = Date.parse(now) + ttlMs;
  if (!Number.isFinite(expiresMs)) {
    throw leaseError('LEASE_INVALID_ARGUMENT', kind, id, {
      reason: 'ttlMs produces an invalid expiry',
    });
  }
  let expiresAt: string;
  try {
    expiresAt = new Date(expiresMs).toISOString();
  } catch {
    throw leaseError('LEASE_INVALID_ARGUMENT', kind, id, {
      reason: 'ttlMs produces an out-of-range expiry',
    });
  }
  return { now, expiresAt };
}

function normalizeTimestamp(
  kind: RuntimeLeaseTargetKind,
  id: string,
  input: string,
  field: string,
): string {
  if (typeof input !== 'string' || input.length === 0) {
    throw leaseError('LEASE_INVALID_ARGUMENT', kind, id, {
      reason: `${field} must be a valid timestamp`,
    });
  }
  const milliseconds = Date.parse(input);
  if (!Number.isFinite(milliseconds)) {
    throw leaseError('LEASE_INVALID_ARGUMENT', kind, id, {
      reason: `${field} must be a valid timestamp`,
    });
  }
  return new Date(milliseconds).toISOString();
}

function normalizeOutcome(
  attemptId: string,
  outcome: AttemptCompletionOutcome,
): {
  status: AttemptCompletionOutcome['status'];
  resultDigest: string | null;
  failureCode: string | null;
  failureDetail: string | null;
} {
  if (outcome.status === 'SUCCEEDED') {
    assertNonEmpty('attempt', attemptId, outcome.resultDigest, 'resultDigest');
    return {
      status: outcome.status,
      resultDigest: outcome.resultDigest,
      failureCode: null,
      failureDetail: null,
    };
  }
  assertNonEmpty('attempt', attemptId, outcome.failureCode, 'failureCode');
  return {
    status: outcome.status,
    resultDigest: null,
    failureCode: outcome.failureCode,
    failureDetail: outcome.failureDetail ?? null,
  };
}

function assertRunLease(lease: RunLease): void {
  if (!lease || lease.kind !== 'run') {
    throw leaseError('LEASE_INVALID_ARGUMENT', 'run', '<invalid>', {
      reason: 'expected a run lease',
    });
  }
  assertIdentifier('run', lease.runId, 'runId');
  assertOwner('run', lease.runId, lease.owner);
  assertEpoch('run', lease.runId, lease.epoch);
}

function assertAttemptLease(lease: AttemptLease): void {
  if (!lease || lease.kind !== 'attempt') {
    throw leaseError('LEASE_INVALID_ARGUMENT', 'attempt', '<invalid>', {
      reason: 'expected an attempt lease',
    });
  }
  assertIdentifier('attempt', lease.attemptId, 'attemptId');
  assertOwner('attempt', lease.attemptId, lease.owner);
  assertEpoch('attempt', lease.attemptId, lease.epoch);
}

function assertIdentifier(kind: RuntimeLeaseTargetKind, id: string, field: string): void {
  assertNonEmpty(kind, id || '<invalid>', id, field);
}

function assertOwner(kind: RuntimeLeaseTargetKind, id: string, owner: string): void {
  assertNonEmpty(kind, id, owner, 'owner');
}

function assertEpoch(kind: RuntimeLeaseTargetKind, id: string, epoch: number): void {
  if (!Number.isSafeInteger(epoch) || epoch < 1) {
    throw leaseError('LEASE_INVALID_ARGUMENT', kind, id, {
      reason: 'epoch must be a positive safe integer',
    });
  }
}

function assertNonEmpty(
  kind: RuntimeLeaseTargetKind,
  id: string,
  value: string,
  field: string,
): void {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw leaseError('LEASE_INVALID_ARGUMENT', kind, id, {
      reason: `${field} must be a non-empty string`,
    });
  }
}

function freezeRunLease(row: RunLeaseRow, recovered = row.lease_epoch > 1): RunLease {
  if (row.lease_owner === null || row.lease_expires_at === null) {
    throw leaseError('LEASE_STATE_INVALID', 'run', row.id, rowDetails(row));
  }
  return Object.freeze({
    kind: 'run',
    runId: row.id,
    owner: row.lease_owner,
    epoch: row.lease_epoch,
    expiresAt: row.lease_expires_at,
    recovered,
  });
}

function freezeAttemptLease(runId: string, row: AttemptLeaseRow): AttemptLease {
  if (row.lease_owner === null || row.lease_expires_at === null) {
    throw leaseError('LEASE_STATE_INVALID', 'attempt', row.id, rowDetails(row));
  }
  if (row.status !== 'LEASED' && row.status !== 'RUNNING' && row.status !== 'WAITING') {
    throw leaseError('LEASE_STATE_INVALID', 'attempt', row.id, rowDetails(row));
  }
  return Object.freeze({
    kind: 'attempt',
    runId,
    nodeRunId: row.node_run_id,
    attemptId: row.id,
    ordinal: row.ordinal,
    status: row.status,
    owner: row.lease_owner,
    epoch: row.lease_epoch,
    expiresAt: row.lease_expires_at,
    recovered: row.recovery_count > 0,
    recoveryCount: row.recovery_count,
  });
}

function freezeCompletedAttempt(row: AttemptLeaseRow): CompletedAttempt {
  if (row.lease_owner !== null || row.lease_expires_at !== null || row.ended_at === null) {
    throw leaseError('LEASE_STATE_INVALID', 'attempt', row.id, rowDetails(row));
  }
  return Object.freeze({
    attemptId: row.id,
    nodeRunId: row.node_run_id,
    ordinal: row.ordinal,
    status: row.status as AttemptCompletionOutcome['status'],
    leaseOwner: null,
    leaseEpoch: row.lease_epoch,
    leaseExpiresAt: null,
    heartbeatAt: row.heartbeat_at!,
    recoveryCount: row.recovery_count,
    endedAt: row.ended_at,
    resultDigest: row.result_digest,
    failureCode: row.failure_code,
    failureDetail: row.failure_detail,
  });
}

function runSynchronousWrite<T>(
  kind: RuntimeLeaseTargetKind,
  id: string,
  write: (transaction: Db) => T,
  db: Db,
): T {
  const result = write(db);
  if (result instanceof Promise) {
    throw leaseError('LEASE_ASYNC_TRANSACTION_UNSUPPORTED', kind, id, {
      reason: 'fenced transaction callbacks must be synchronous',
    });
  }
  return result;
}

function rowDetails(row: RunLeaseRow | AttemptLeaseRow) {
  return {
    status: row.status,
    currentOwner: row.lease_owner,
    currentEpoch: row.lease_epoch,
    currentExpiresAt: row.lease_expires_at,
  } as const;
}

function isRunTerminal(status: string): boolean {
  return status === 'COMPLETED' || status === 'FAILED' || status === 'ABORTED';
}

function leaseError(
  code: ConstructorParameters<typeof RuntimeLeaseError>[0],
  kind: RuntimeLeaseTargetKind,
  id: string,
  details: ConstructorParameters<typeof RuntimeLeaseError>[3] = {},
): RuntimeLeaseError {
  return new RuntimeLeaseError(code, kind, id, details);
}
