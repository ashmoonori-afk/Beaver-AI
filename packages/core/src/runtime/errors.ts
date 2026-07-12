export const RUNTIME_LEASE_ERROR_CODES = [
  'LEASE_INVALID_ARGUMENT',
  'LEASE_TARGET_NOT_FOUND',
  'LEASE_RUNTIME_INCOMPATIBLE',
  'LEASE_STATUS_INELIGIBLE',
  'LEASE_STATE_INVALID',
  'LEASE_LIVE',
  'LEASE_FENCE_REJECTED',
  'LEASE_CAS_CONFLICT',
  'LEASE_ASYNC_TRANSACTION_UNSUPPORTED',
] as const;

export type RuntimeLeaseErrorCode = (typeof RUNTIME_LEASE_ERROR_CODES)[number];
export type RuntimeLeaseTargetKind = 'run' | 'attempt';

export interface RuntimeLeaseErrorDetails {
  readonly status?: string;
  readonly currentOwner?: string | null;
  readonly currentEpoch?: number;
  readonly currentExpiresAt?: string | null;
  readonly reason?: string;
}

/**
 * Stable, machine-readable failure from a run or attempt lease operation.
 *
 * Messages deliberately contain no wall-clock or SQLite text. Callers branch
 * on `code`; `details` are diagnostic facts from the rejected row.
 */
export class RuntimeLeaseError extends Error {
  override readonly name = 'RuntimeLeaseError';
  readonly details: Readonly<RuntimeLeaseErrorDetails>;

  constructor(
    readonly code: RuntimeLeaseErrorCode,
    readonly targetKind: RuntimeLeaseTargetKind,
    readonly targetId: string,
    details: RuntimeLeaseErrorDetails = {},
  ) {
    super(`runtime lease rejected: ${code} ${targetKind}:${targetId}`);
    this.details = Object.freeze({ ...details });
  }
}
