import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';

import { z } from 'zod';

import { canonicalJson, deepFreeze, sha256Id } from '../workflow/canonical-json.js';
import type { Db } from '../workspace/db.js';
import { withTransaction } from '../workspace/transaction.js';

import { InvocationHarnessManifestSchema, verifyInvocationSnapshot } from './invocation.js';
import { type AttemptLease, withAttemptLeaseFence } from './lease.js';

export const HOOK_MANIFEST_SCHEMA_VERSION = 'beaver.hook-manifest/v1' as const;

const MAX_HOOK_SESSION_TTL_MS = 24 * 60 * 60 * 1_000;
const MAX_NATIVE_PAYLOAD_BYTES = 4 * 1_024 * 1_024;
const SHA256_PATTERN = /^sha256:[a-f0-9]{64}$/;
const REFERENCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,254}$/;
const REASON_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,254}$/;
const IMMEDIATE_TRANSACTION_MAX_RETRIES = 20;
const IMMEDIATE_TRANSACTION_MAX_DELAY_MS = 16;
const IMMEDIATE_TRANSACTION_WAIT = new Int32Array(new SharedArrayBuffer(4));

const ReferenceSchema = z.string().regex(REFERENCE_PATTERN);
const Sha256Schema = z.string().regex(SHA256_PATTERN);

export const ProviderHookManifestSchema = z.strictObject({
  schemaVersion: z.literal(HOOK_MANIFEST_SCHEMA_VERSION),
  manifestId: ReferenceSchema,
  manifestVersion: ReferenceSchema,
  provider: ReferenceSchema,
  hookName: ReferenceSchema,
  deliveryMode: z.enum(['nonce-capable', 'static-session']),
  identityScope: z.enum(['invocation', 'effect']),
  nativePayloadSchemaDigest: Sha256Schema,
});

export type ProviderHookManifest = z.infer<typeof ProviderHookManifestSchema>;
export type ProviderHookDeliveryMode = ProviderHookManifest['deliveryMode'];
export type ProviderHookIdentityScope = ProviderHookManifest['identityScope'];
export type ProviderHookSessionStatus = 'ACTIVE' | 'REVOKED' | 'EXPIRED';

export interface ProviderHookPayloadValidator {
  readonly schemaDigest: `sha256:${string}`;
  /** Synchronous, observation-only validation. It must throw on malformed input. */
  readonly validate: (nativePayload: unknown) => void;
}

/** Exact digest-addressed validators configured by the bundled provider adapter. */
export class ProviderHookPayloadValidatorRegistry {
  readonly schemaDigests: readonly `sha256:${string}`[];
  readonly #validators: ReadonlyMap<string, ProviderHookPayloadValidator['validate']>;

  constructor(validators: readonly ProviderHookPayloadValidator[]) {
    const byDigest = new Map<string, ProviderHookPayloadValidator['validate']>();
    for (const validator of validators) {
      const digest = Sha256Schema.parse(validator.schemaDigest) as `sha256:${string}`;
      if (typeof validator.validate !== 'function' || byDigest.has(digest)) {
        throw hookError(
          'HOOK_INVALID_INPUT',
          `payload validator '${digest}' is duplicate or has no validator`,
        );
      }
      byDigest.set(digest, validator.validate);
    }
    this.schemaDigests = Object.freeze(
      [...byDigest.keys()].sort(),
    ) as readonly `sha256:${string}`[];
    this.#validators = byDigest;
    Object.freeze(this);
  }

  assertRegistered(schemaDigest: string): void {
    if (!this.#validators.has(schemaDigest)) {
      throw hookError(
        'HOOK_PAYLOAD_SCHEMA_UNAVAILABLE',
        'the pinned native payload schema has no configured validator',
      );
    }
  }

  validate(schemaDigest: string, nativePayload: unknown): void {
    const validator = this.#validators.get(schemaDigest);
    if (!validator) {
      throw hookError(
        'HOOK_PAYLOAD_SCHEMA_UNAVAILABLE',
        'the pinned native payload schema has no configured validator',
      );
    }
    try {
      validator(nativePayload);
    } catch {
      throw hookError(
        'HOOK_NATIVE_PAYLOAD_INVALID',
        'native provider payload failed its pinned schema validator',
      );
    }
  }
}

export type HookAttestationErrorCode =
  | 'HOOK_INVALID_INPUT'
  | 'HOOK_MANIFEST_VERSION_CONFLICT'
  | 'HOOK_INVOCATION_NOT_RUNNING'
  | 'HOOK_INVOCATION_IDENTITY_INCOMPLETE'
  | 'HOOK_WORKSPACE_IDENTITY_MISMATCH'
  | 'HOOK_SESSION_ALREADY_ACTIVE'
  | 'HOOK_TOKEN_REJECTED'
  | 'HOOK_SESSION_INACTIVE'
  | 'HOOK_SESSION_EXPIRED'
  | 'HOOK_SESSION_IDENTITY_MISMATCH'
  | 'HOOK_DELIVERY_MODE_MISMATCH'
  | 'HOOK_EFFECT_IDENTITY_REJECTED'
  | 'HOOK_EFFECT_BINDING_REQUIRED'
  | 'HOOK_EFFECT_BINDING_CONFLICT'
  | 'HOOK_NONCE_REJECTED'
  | 'HOOK_NONCE_REPLAY'
  | 'HOOK_NONCE_EXPIRED'
  | 'HOOK_LEDGER_BUSY'
  | 'HOOK_MANIFEST_NOT_PINNED'
  | 'HOOK_PAYLOAD_SCHEMA_UNAVAILABLE'
  | 'HOOK_NATIVE_PAYLOAD_INVALID'
  | 'HOOK_RECOVERY_NOT_PROVEN';

export class HookAttestationError extends Error {
  readonly code: HookAttestationErrorCode;

  constructor(code: HookAttestationErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'HookAttestationError';
    this.code = code;
  }
}

export interface HookProcessObservation {
  /** Observed child PID from the hook transport, never from native stdin. */
  readonly processId: number;
  /** OS/process-supervisor start marker, protecting against PID reuse. */
  readonly processStartMarker: string;
  /** Already-canonical provider working directory. Aliases and symlinks fail. */
  readonly workspaceRealpath: string;
}

export interface IssueProviderHookSessionInput {
  readonly lease: AttemptLease;
  readonly invocationId: string;
  readonly workspaceRealpath: string;
  readonly hookManifest: unknown;
  readonly validatorRegistry: ProviderHookPayloadValidatorRegistry;
  readonly now: string;
  /** Requested token lifetime. It is clamped to both authoritative deadlines. */
  readonly ttlMs: number;
}

export interface ProviderHookSessionAttestation {
  readonly sessionId: string;
  readonly runId: string;
  readonly nodeRunId: string;
  readonly attemptId: string;
  readonly invocationId: string;
  readonly providerSessionId: string;
  readonly processId: number;
  readonly processStartMarker: string;
  readonly workspaceId: string;
  readonly workspaceRealpath: string;
  readonly attemptLeaseOwner: string;
  readonly attemptLeaseEpoch: number;
  readonly attemptLeaseExpiresAtIssue: string;
  readonly invocationSessionExpiresAt: string;
  readonly manifestId: string;
  readonly manifestVersion: string;
  readonly manifestDigest: string;
  readonly deliveryMode: ProviderHookDeliveryMode;
  readonly identityScope: ProviderHookIdentityScope;
  readonly status: ProviderHookSessionStatus;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly terminalAt: string | null;
  readonly terminalAuthority: string | null;
  readonly terminalReason: string | null;
}

export interface IssuedProviderHookSession extends ProviderHookSessionAttestation {
  /** Returned once. The raw token is never recoverable from the ledger. */
  readonly sessionToken: string;
}

export interface IssueProviderHookNonceInput {
  readonly lease: AttemptLease;
  /** Runner-owned ID returned by issueProviderHookSession; not hook stdin. */
  readonly sessionId: string;
  /** Required exactly when the pinned manifest is effect-scoped. */
  readonly effectReceiptId?: string;
  readonly now: string;
  readonly ttlMs: number;
}

export interface IssuedProviderHookNonce {
  readonly nonceId: string;
  readonly sessionId: string;
  readonly effectReceiptId: string | null;
  readonly issuedAt: string;
  readonly expiresAt: string;
  /** Returned once. Only its digest is stored. */
  readonly nonce: string;
}

export interface BindStaticProviderHookEffectInput {
  readonly lease: AttemptLease;
  readonly sessionId: string;
  readonly effectReceiptId: string;
  readonly nativePayload: unknown;
  readonly validatorRegistry: ProviderHookPayloadValidatorRegistry;
  readonly now: string;
}

export interface StaticProviderHookEffectBinding {
  readonly bindingId: string;
  readonly sessionId: string;
  readonly effectReceiptId: string;
  readonly nativePayloadDigest: string;
  readonly boundAt: string;
  readonly replayed: boolean;
}

export interface AttestProviderHookCallBaseInput extends HookProcessObservation {
  readonly sessionToken: string;
  readonly nativePayload: unknown;
  readonly validatorRegistry: ProviderHookPayloadValidatorRegistry;
  readonly now: string;
}

export interface ConsumeProviderHookNonceInput extends AttestProviderHookCallBaseInput {
  readonly nonce: string;
}

export interface ProviderHookCallAttestation {
  readonly callId: string;
  readonly attestationId: string;
  readonly sessionId: string;
  readonly nonceId: string | null;
  readonly runId: string;
  readonly nodeRunId: string;
  readonly attemptId: string;
  readonly invocationId: string;
  readonly effectReceiptId: string | null;
  readonly attestationScope: 'one-time-nonce' | 'session';
  readonly oneTime: boolean;
  readonly nativePayloadDigest: string;
  readonly calledAt: string;
}

export interface RevokeProviderHookSessionInput {
  readonly lease: AttemptLease;
  readonly sessionId: string;
  readonly now: string;
  /** Bounded machine-readable code; never pass provider output or secrets. */
  readonly reasonCode: string;
}

export interface RecoverProviderHookSessionInput {
  readonly sessionId: string;
  readonly now: string;
  readonly reasonCode: string;
}

export interface ExpireProviderHookSessionInput {
  readonly sessionId: string;
  readonly now: string;
  readonly reasonCode?: string;
}

export interface ProviderHookSessionTerminalResult extends ProviderHookSessionAttestation {
  readonly replayed: boolean;
}

interface InvocationAuthorityRow {
  readonly invocation_id: string;
  readonly run_id: string;
  readonly node_run_id: string;
  readonly attempt_id: string;
  readonly invocation_status: string;
  readonly requested_provider: string;
  readonly provider_session_id: string | null;
  readonly provider_process_id: number | null;
  readonly provider_process_ref: string | null;
  readonly provider_session_expires_at: string | null;
  readonly attempt_status: string;
  readonly lease_owner: string | null;
  readonly lease_epoch: number;
  readonly lease_expires_at: string | null;
  readonly workspace_id: string | null;
  readonly workspace_realpath: string | null;
  readonly workspace_status: string | null;
  readonly harness_manifest_json: string;
}

interface HookManifestRow {
  readonly id: string;
  readonly schema_version: typeof HOOK_MANIFEST_SCHEMA_VERSION;
  readonly manifest_id: string;
  readonly manifest_version: string;
  readonly provider: string;
  readonly hook_name: string;
  readonly delivery_mode: ProviderHookDeliveryMode;
  readonly identity_scope: ProviderHookIdentityScope;
  readonly native_payload_schema_digest: string;
  readonly canonical_json: string;
  readonly manifest_digest: string;
  readonly created_at: string;
}

interface HookSessionRow {
  readonly id: string;
  readonly token_digest: string;
  readonly run_id: string;
  readonly node_run_id: string;
  readonly attempt_id: string;
  readonly invocation_id: string;
  readonly provider_session_id: string;
  readonly child_process_id: number;
  readonly child_process_start_marker: string;
  readonly workspace_id: string;
  readonly workspace_realpath: string;
  readonly attempt_lease_owner: string;
  readonly attempt_lease_epoch: number;
  readonly attempt_lease_expires_at_issue: string;
  readonly invocation_session_expires_at: string;
  readonly hook_manifest_id: string;
  readonly hook_manifest_digest: string;
  readonly status: ProviderHookSessionStatus;
  readonly issued_at: string;
  readonly expires_at: string;
  readonly terminal_at: string | null;
  readonly terminal_authority: string | null;
  readonly terminal_reason: string | null;
  readonly manifest_id: string;
  readonly manifest_version: string;
  readonly delivery_mode: ProviderHookDeliveryMode;
  readonly identity_scope: ProviderHookIdentityScope;
  readonly native_payload_schema_digest: string;
  readonly current_invocation_status: string;
  readonly current_provider_session_id: string | null;
  readonly current_process_id: number | null;
  readonly current_process_start_marker: string | null;
  readonly current_attempt_status: string;
  readonly current_lease_owner: string | null;
  readonly current_lease_epoch: number;
  readonly current_lease_expires_at: string | null;
  readonly current_workspace_realpath: string | null;
  readonly current_workspace_status: string | null;
}

interface NonceRow {
  readonly id: string;
  readonly session_id: string;
  readonly effect_receipt_id: string | null;
  readonly issued_at: string;
  readonly expires_at: string;
  readonly consumed_at: string | null;
}

interface StaticBindingRow {
  readonly id: string;
  readonly session_id: string;
  readonly effect_receipt_id: string;
  readonly native_payload_digest: string;
  readonly bound_at: string;
}

/**
 * Mint a random provider-session bearer under the live attempt fence.
 *
 * The provider invocation, process, provider session, workspace, and attempt
 * ownership all come from committed rows. The caller can choose only a shorter
 * lifetime and the manifest; it cannot assert any runtime identity.
 */
export function issueProviderHookSession(
  db: Db,
  input: IssueProviderHookSessionInput,
): IssuedProviderHookSession {
  const invocationId = parseReference(input.invocationId, 'invocationId');
  const now = parseTimestamp(input.now, 'now');
  const ttlMs = parseTtl(input.ttlMs, 'ttlMs');
  const workspaceRealpath = requireExactRealpath(input.workspaceRealpath);
  const manifest = parseManifest(input.hookManifest);
  const canonicalManifest = canonicalJson(manifest);
  const manifestDigest = digestProviderHookManifest(manifest);
  requireValidatorRegistry(input.validatorRegistry).assertRegistered(
    manifest.nativePayloadSchemaDigest,
  );
  const manifestRowId = digestOwnedId('hook-manifest', manifestDigest);
  const sessionToken = randomBearer('bhk1');
  const tokenDigest = digestSessionToken(sessionToken);
  const sessionId = `hook-session:${randomUUID()}`;

  return withAttemptLeaseFence(db, { lease: input.lease, now }, (transaction) => {
    verifyInvocationSnapshot(transaction, invocationId);
    const authority = readInvocationAuthority(transaction, invocationId);
    assertIssueAuthority(authority, input.lease, workspaceRealpath, manifest, manifestDigest);
    const invocationSessionExpiresAt = parseFutureTimestamp(
      authority.provider_session_expires_at,
      now,
      'committed provider session deadline',
    );
    const leaseExpiresAt = parseTimestamp(input.lease.expiresAt, 'lease.expiresAt');
    const requestedExpiresAt = addMilliseconds(now, ttlMs);
    const expiresAt = earliestTimestamp(
      requestedExpiresAt,
      leaseExpiresAt,
      invocationSessionExpiresAt,
    );
    if (Date.parse(expiresAt) <= Date.parse(now)) {
      throw hookError('HOOK_INVALID_INPUT', 'session deadline is not later than issuance');
    }

    const manifestRow = convergeManifest(
      transaction,
      manifestRowId,
      manifest,
      canonicalManifest,
      manifestDigest,
      now,
    );
    const active = transaction
      .prepare(
        `SELECT id FROM provider_hook_sessions
         WHERE invocation_id = ? AND hook_manifest_id = ? AND status = 'ACTIVE'`,
      )
      .get(invocationId, manifestRow.id);
    if (active) {
      throw hookError(
        'HOOK_SESSION_ALREADY_ACTIVE',
        'the invocation already has an active session for this hook manifest',
      );
    }
    transaction
      .prepare(
        `INSERT INTO provider_hook_sessions
          (id, token_digest, run_id, node_run_id, attempt_id, invocation_id,
           provider_session_id, child_process_id, child_process_start_marker,
           workspace_id, workspace_realpath, attempt_lease_owner,
           attempt_lease_epoch, attempt_lease_expires_at_issue,
           invocation_session_expires_at, hook_manifest_id,
           hook_manifest_digest, status, issued_at, expires_at,
           terminal_at, terminal_authority, terminal_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                 'ACTIVE', ?, ?, NULL, NULL, NULL)`,
      )
      .run(
        sessionId,
        tokenDigest,
        authority.run_id,
        authority.node_run_id,
        authority.attempt_id,
        authority.invocation_id,
        authority.provider_session_id,
        authority.provider_process_id,
        authority.provider_process_ref,
        authority.workspace_id,
        workspaceRealpath,
        input.lease.owner,
        input.lease.epoch,
        leaseExpiresAt,
        invocationSessionExpiresAt,
        manifestRow.id,
        manifestDigest,
        now,
        expiresAt,
      );

    const stored = readSessionById(transaction, sessionId);
    if (!stored) throw new Error('provider hook session insert did not persist');
    return deepFreeze({ ...sessionAttestation(stored), sessionToken });
  });
}

/** Issue a one-time nonce for a nonce-capable pinned manifest. */
export function issueProviderHookNonce(
  db: Db,
  input: IssueProviderHookNonceInput,
): IssuedProviderHookNonce {
  const sessionId = parseReference(input.sessionId, 'sessionId');
  const now = parseTimestamp(input.now, 'now');
  const ttlMs = parseTtl(input.ttlMs, 'ttlMs');
  const nonce = randomBearer('bhn1');
  const nonceDigest = digestNonce(nonce);
  const nonceId = `hook-nonce:${randomUUID()}`;

  return withAttemptLeaseFence(db, { lease: input.lease, now }, (transaction) => {
    const session = readSessionById(transaction, sessionId);
    assertRunnerSessionAuthority(session, input.lease, now);
    if (session.delivery_mode !== 'nonce-capable') {
      throw hookError('HOOK_DELIVERY_MODE_MISMATCH', 'manifest is not nonce-capable');
    }
    const effectReceiptId = resolveRunnerEffectIdentity(
      transaction,
      session,
      input.effectReceiptId,
      now,
    );
    const expiresAt = earliestTimestamp(addMilliseconds(now, ttlMs), session.expires_at);
    if (Date.parse(expiresAt) <= Date.parse(now)) {
      throw hookError('HOOK_NONCE_EXPIRED', 'nonce deadline is not later than issuance');
    }
    transaction
      .prepare(
        `INSERT INTO provider_hook_nonces
          (id, session_id, nonce_digest, effect_receipt_id, issued_at,
           expires_at, consumed_at, consumer_call_id, consumed_payload_digest)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
      )
      .run(nonceId, sessionId, nonceDigest, effectReceiptId, now, expiresAt);

    return deepFreeze({
      nonceId,
      sessionId,
      effectReceiptId,
      issuedAt: now,
      expiresAt,
      nonce,
    });
  });
}

/**
 * Bind an effect-scoped static hook by canonical payload digest under the live
 * attempt fence. This is the only effect resolver used by static hook stdin.
 */
export function bindStaticProviderHookEffect(
  db: Db,
  input: BindStaticProviderHookEffectInput,
): StaticProviderHookEffectBinding {
  const sessionId = parseReference(input.sessionId, 'sessionId');
  const effectReceiptId = parseReference(input.effectReceiptId, 'effectReceiptId');
  const now = parseTimestamp(input.now, 'now');

  return withAttemptLeaseFence(db, { lease: input.lease, now }, (transaction) => {
    const session = readSessionById(transaction, sessionId);
    assertRunnerSessionAuthority(session, input.lease, now);
    const nativePayloadDigest = validateAndDigestNativePayload(
      input.validatorRegistry,
      session.native_payload_schema_digest,
      input.nativePayload,
    );
    if (session.delivery_mode !== 'static-session') {
      throw hookError('HOOK_DELIVERY_MODE_MISMATCH', 'manifest is not static-session');
    }
    if (session.identity_scope !== 'effect') {
      throw hookError(
        'HOOK_DELIVERY_MODE_MISMATCH',
        'invocation-scoped static sessions do not accept effect bindings',
      );
    }
    resolveRunnerEffectIdentity(transaction, session, effectReceiptId, now);

    const byDigest = readStaticBindingByDigest(transaction, sessionId, nativePayloadDigest);
    if (byDigest) {
      if (byDigest.effect_receipt_id !== effectReceiptId) {
        throw hookError(
          'HOOK_EFFECT_BINDING_CONFLICT',
          'native payload digest is already bound to another effect',
        );
      }
      return freezeStaticBinding(byDigest, true);
    }
    const bindingId = `hook-binding:${randomUUID()}`;
    transaction
      .prepare(
        `INSERT INTO provider_hook_static_effect_bindings
          (id, session_id, effect_receipt_id, native_payload_digest, bound_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(bindingId, sessionId, effectReceiptId, nativePayloadDigest, now);
    return deepFreeze({
      bindingId,
      sessionId,
      effectReceiptId,
      nativePayloadDigest,
      boundAt: now,
      replayed: false,
    });
  });
}

/** Atomically consume a one-time nonce and append the digest-only call fact. */
export function consumeProviderHookNonce(
  db: Db,
  input: ConsumeProviderHookNonceInput,
): ProviderHookCallAttestation {
  const observation = normalizeHookProcessObservation(input);
  const sessionTokenDigest = digestSessionToken(input.sessionToken);
  const nonceDigest = digestNonce(input.nonce);
  const callId = `hook-call:${randomUUID()}`;
  const preliminarySession = readSessionByTokenDigest(db, sessionTokenDigest);
  if (!preliminarySession) {
    throw hookError('HOOK_TOKEN_REJECTED', 'provider hook bearer was rejected');
  }
  // Payload validation may execute adapter code. Keep it outside the write
  // lock, then re-read and revalidate every authority fact after BEGIN
  // IMMEDIATE. The manifest/schema binding is immutable.
  const normalized = completeHookCallObservation(
    observation,
    input.validatorRegistry,
    preliminarySession.native_payload_schema_digest,
    input.nativePayload,
  );

  return withImmediateHookTransaction(db, () => {
    const session = readSessionByTokenDigest(db, sessionTokenDigest);
    if (!session || session.id !== preliminarySession.id) {
      throw hookError('HOOK_TOKEN_REJECTED', 'provider hook bearer was rejected');
    }
    assertHookObservation(session, normalized);
    if (session.delivery_mode !== 'nonce-capable') {
      throw hookError('HOOK_DELIVERY_MODE_MISMATCH', 'manifest is not nonce-capable');
    }
    const nonce = db
      .prepare(
        `SELECT id, session_id, effect_receipt_id, issued_at, expires_at, consumed_at
         FROM provider_hook_nonces
         WHERE session_id = ? AND nonce_digest = ?`,
      )
      .get(session.id, nonceDigest) as NonceRow | undefined;
    if (!nonce) throw hookError('HOOK_NONCE_REJECTED', 'nonce is not valid for this session');
    if (nonce.consumed_at !== null) {
      throw hookError('HOOK_NONCE_REPLAY', 'nonce was already consumed');
    }
    if (Date.parse(normalized.now) < Date.parse(nonce.issued_at)) {
      throw hookError('HOOK_NONCE_REJECTED', 'hook call precedes nonce issuance');
    }
    if (Date.parse(nonce.expires_at) <= Date.parse(normalized.now)) {
      throw hookError('HOOK_NONCE_EXPIRED', 'nonce has expired');
    }

    const consumed = db
      .prepare(
        `UPDATE provider_hook_nonces
         SET consumed_at = ?, consumer_call_id = ?, consumed_payload_digest = ?
         WHERE id = ? AND session_id = ? AND consumed_at IS NULL AND expires_at > ?
         RETURNING id`,
      )
      .get(
        normalized.now,
        callId,
        normalized.nativePayloadDigest,
        nonce.id,
        session.id,
        normalized.now,
      );
    if (!consumed) {
      const raced = db
        .prepare('SELECT consumed_at, expires_at FROM provider_hook_nonces WHERE id = ?')
        .get(nonce.id) as { consumed_at: string | null; expires_at: string } | undefined;
      if (raced?.consumed_at) {
        throw hookError('HOOK_NONCE_REPLAY', 'nonce consumption lost the one-time CAS');
      }
      throw hookError('HOOK_NONCE_EXPIRED', 'nonce expired before its one-time CAS');
    }

    insertHookCall(db, {
      callId,
      session,
      nonceId: nonce.id,
      effectReceiptId: nonce.effect_receipt_id,
      attestationScope: 'one-time-nonce',
      nativePayloadDigest: normalized.nativePayloadDigest,
      calledAt: normalized.now,
    });
    return freezeCallAttestation(
      callId,
      session,
      nonce.id,
      nonce.effect_receipt_id,
      'one-time-nonce',
      normalized.nativePayloadDigest,
      normalized.now,
    );
  });
}

/**
 * Append one static-session call. Repeated identical calls remain distinct and
 * are explicitly labelled session-scoped; no one-time property is claimed.
 */
export function recordStaticProviderHookCall(
  db: Db,
  input: AttestProviderHookCallBaseInput,
): ProviderHookCallAttestation {
  const observation = normalizeHookProcessObservation(input);
  const callId = `hook-call:${randomUUID()}`;

  return withTransaction(db, () => {
    const session = readSessionByTokenDigest(db, digestSessionToken(input.sessionToken));
    if (!session) throw hookError('HOOK_TOKEN_REJECTED', 'provider hook bearer was rejected');
    const normalized = completeHookCallObservation(
      observation,
      input.validatorRegistry,
      session.native_payload_schema_digest,
      input.nativePayload,
    );
    assertHookObservation(session, normalized);
    if (session.delivery_mode !== 'static-session') {
      throw hookError('HOOK_DELIVERY_MODE_MISMATCH', 'manifest is not static-session');
    }

    let effectReceiptId: string | null = null;
    if (session.identity_scope === 'effect') {
      const binding = readStaticBindingByDigest(db, session.id, normalized.nativePayloadDigest);
      if (!binding) {
        throw hookError(
          'HOOK_EFFECT_BINDING_REQUIRED',
          'no fenced effect binding matches this native payload digest',
        );
      }
      if (Date.parse(normalized.now) < Date.parse(binding.bound_at)) {
        throw hookError('HOOK_EFFECT_BINDING_REQUIRED', 'hook call precedes effect binding');
      }
      effectReceiptId = binding.effect_receipt_id;
    }

    insertHookCall(db, {
      callId,
      session,
      nonceId: null,
      effectReceiptId,
      attestationScope: 'session',
      nativePayloadDigest: normalized.nativePayloadDigest,
      calledAt: normalized.now,
    });
    return freezeCallAttestation(
      callId,
      session,
      null,
      effectReceiptId,
      'session',
      normalized.nativePayloadDigest,
      normalized.now,
    );
  });
}

/** Revoke an ACTIVE session only through the current live attempt fence. */
export function revokeProviderHookSession(
  db: Db,
  input: RevokeProviderHookSessionInput,
): ProviderHookSessionTerminalResult {
  const sessionId = parseReference(input.sessionId, 'sessionId');
  const now = parseTimestamp(input.now, 'now');
  const reasonCode = parseReasonCode(input.reasonCode);

  return withAttemptLeaseFence(db, { lease: input.lease, now }, (transaction) => {
    const session = readSessionById(transaction, sessionId);
    if (!session) throw hookError('HOOK_TOKEN_REJECTED', 'hook session does not exist');
    if (session.attempt_id !== input.lease.attemptId) {
      throw hookError('HOOK_SESSION_IDENTITY_MISMATCH', 'session belongs to another attempt');
    }
    if (session.status !== 'ACTIVE') {
      assertTerminalReplay(
        session,
        'REVOKED',
        'LIVE_ATTEMPT_FENCE',
        reasonCode,
        'live-fence revocation',
      );
      return deepFreeze({ ...sessionAttestation(session), replayed: true });
    }
    assertNotBeforeIssue(session, now, 'revocation');
    assertSessionActiveAt(session, now);
    transaction
      .prepare(
        `UPDATE provider_hook_sessions
         SET status = 'REVOKED', terminal_at = ?,
             terminal_authority = 'LIVE_ATTEMPT_FENCE', terminal_reason = ?
         WHERE id = ? AND status = 'ACTIVE'`,
      )
      .run(now, reasonCode, sessionId);
    const terminal = readSessionById(transaction, sessionId);
    if (!terminal) throw new Error('revoked hook session vanished');
    return deepFreeze({ ...sessionAttestation(terminal), replayed: false });
  });
}

/**
 * Revoke without a live old fence only when committed state proves the old
 * authority was superseded: a newer attempt epoch or terminal attempt/provider.
 */
export function revokeProviderHookSessionForRecovery(
  db: Db,
  input: RecoverProviderHookSessionInput,
): ProviderHookSessionTerminalResult {
  const sessionId = parseReference(input.sessionId, 'sessionId');
  const now = parseTimestamp(input.now, 'now');
  const reasonCode = parseReasonCode(input.reasonCode);

  return withTransaction(db, () => {
    const session = readSessionById(db, sessionId);
    if (!session) throw hookError('HOOK_TOKEN_REJECTED', 'hook session does not exist');
    if (session.status !== 'ACTIVE') {
      assertTerminalReplay(
        session,
        'REVOKED',
        'RECOVERY_SUPERSESSION',
        reasonCode,
        'recovery revocation',
      );
      return deepFreeze({ ...sessionAttestation(session), replayed: true });
    }
    assertNotBeforeIssue(session, now, 'recovery revocation');
    if (!recoverySupersessionProven(session)) {
      throw hookError(
        'HOOK_RECOVERY_NOT_PROVEN',
        'database state does not prove lease supersession or terminal ownership',
      );
    }
    const updated = db
      .prepare(
        `UPDATE provider_hook_sessions
         SET status = 'REVOKED', terminal_at = ?,
             terminal_authority = 'RECOVERY_SUPERSESSION', terminal_reason = ?
         WHERE id = ? AND status = 'ACTIVE'
         RETURNING id`,
      )
      .get(now, reasonCode, sessionId);
    if (!updated) {
      throw hookError('HOOK_SESSION_INACTIVE', 'session terminalization lost its CAS');
    }
    const terminal = readSessionById(db, sessionId);
    if (!terminal) throw new Error('recovery-revoked hook session vanished');
    return deepFreeze({ ...sessionAttestation(terminal), replayed: false });
  });
}

/** Mark an ACTIVE session expired only at or after its committed deadline. */
export function expireProviderHookSession(
  db: Db,
  input: ExpireProviderHookSessionInput,
): ProviderHookSessionTerminalResult {
  const sessionId = parseReference(input.sessionId, 'sessionId');
  const now = parseTimestamp(input.now, 'now');
  const reasonCode = parseReasonCode(input.reasonCode ?? 'session-deadline');

  return withTransaction(db, () => {
    const session = readSessionById(db, sessionId);
    if (!session) throw hookError('HOOK_TOKEN_REJECTED', 'hook session does not exist');
    if (session.status !== 'ACTIVE') {
      assertTerminalReplay(session, 'EXPIRED', 'CLOCK_EXPIRY', reasonCode, 'expiry');
      return deepFreeze({ ...sessionAttestation(session), replayed: true });
    }
    if (Date.parse(now) < Date.parse(session.expires_at)) {
      throw hookError('HOOK_RECOVERY_NOT_PROVEN', 'session deadline has not elapsed');
    }
    const updated = db
      .prepare(
        `UPDATE provider_hook_sessions
         SET status = 'EXPIRED', terminal_at = ?,
             terminal_authority = 'CLOCK_EXPIRY', terminal_reason = ?
         WHERE id = ? AND status = 'ACTIVE'
         RETURNING id`,
      )
      .get(now, reasonCode, sessionId);
    if (!updated) {
      throw hookError('HOOK_SESSION_INACTIVE', 'session expiry lost its compare-and-swap');
    }
    const terminal = readSessionById(db, sessionId);
    if (!terminal) throw new Error('expired hook session vanished');
    return deepFreeze({ ...sessionAttestation(terminal), replayed: false });
  });
}

/** Canonical digest shared by pre-binding and hidden hook ingestion. */
export function digestHookNativePayload(nativePayload: unknown): `sha256:${string}` {
  let encoded: string;
  try {
    encoded = canonicalJson(nativePayload);
  } catch (error) {
    throw hookError(
      'HOOK_INVALID_INPUT',
      `native payload is not canonical JSON: ${error instanceof Error ? error.message : 'invalid'}`,
    );
  }
  if (Buffer.byteLength(encoded, 'utf8') > MAX_NATIVE_PAYLOAD_BYTES) {
    throw hookError(
      'HOOK_INVALID_INPUT',
      `native payload exceeds ${MAX_NATIVE_PAYLOAD_BYTES} canonical UTF-8 bytes`,
    );
  }
  return sha256Id(`beaver.provider-hook-native-payload/v1\0${encoded}`);
}

export function digestProviderHookManifest(value: unknown): `sha256:${string}` {
  const manifest = parseManifest(value);
  return sha256Id(`${HOOK_MANIFEST_SCHEMA_VERSION}\0${canonicalJson(manifest)}`);
}

/**
 * Nonce consumption must select and consume from one fresh write snapshot.
 * A deferred transaction can read an unconsumed nonce and then fail its WAL
 * read-to-write upgrade with SQLITE_BUSY_SNAPSHOT. BEGIN IMMEDIATE acquires
 * writer order before the authoritative read, so the loser observes the
 * winner's committed consumption and converges to HOOK_NONCE_REPLAY.
 *
 * This helper deliberately does not mutate PRAGMA busy_timeout. That setting
 * is connection-wide and changing it here would leak latency policy into
 * unrelated ledger operations. Short retries cover explicitly zero-timeout
 * hook connections; exhausted contention becomes a typed error, never a raw
 * SQLite exception.
 */
function withImmediateHookTransaction<T>(db: Db, work: () => T): T {
  if (db.isTransaction) {
    throw hookError(
      'HOOK_INVALID_INPUT',
      'nonce consumption requires an autocommit database connection',
    );
  }
  beginImmediateWithRetry(db);
  try {
    const result = work();
    if (result instanceof Promise) {
      throw hookError('HOOK_INVALID_INPUT', 'nonce transaction work must be synchronous');
    }
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Preserve the authority or SQLite error that caused the rollback.
      }
    }
    if (isSqliteBusy(error)) {
      throw hookError('HOOK_LEDGER_BUSY', 'hook ledger remained busy during nonce consumption');
    }
    throw error;
  }
}

function beginImmediateWithRetry(db: Db): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      db.exec('BEGIN IMMEDIATE');
      return;
    } catch (error) {
      if (!isSqliteBusy(error)) throw error;
      if (attempt >= IMMEDIATE_TRANSACTION_MAX_RETRIES) {
        throw hookError(
          'HOOK_LEDGER_BUSY',
          'hook ledger remained busy before nonce authority could be read',
        );
      }
      const delay = Math.min(2 ** attempt, IMMEDIATE_TRANSACTION_MAX_DELAY_MS);
      Atomics.wait(IMMEDIATE_TRANSACTION_WAIT, 0, 0, delay);
    }
  }
}

function isSqliteBusy(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const sqlite = error as Error & { readonly errcode?: unknown; readonly errstr?: unknown };
  return (
    (typeof sqlite.errcode === 'number' && (sqlite.errcode & 0xff) === 5) ||
    sqlite.errstr === 'database is locked' ||
    /database (?:is|table is) locked/i.test(error.message)
  );
}

function requireValidatorRegistry(
  registry: ProviderHookPayloadValidatorRegistry,
): ProviderHookPayloadValidatorRegistry {
  if (!(registry instanceof ProviderHookPayloadValidatorRegistry)) {
    throw hookError('HOOK_INVALID_INPUT', 'a trusted payload validator registry is required');
  }
  return registry;
}

function validateAndDigestNativePayload(
  registry: ProviderHookPayloadValidatorRegistry,
  schemaDigest: string,
  nativePayload: unknown,
): `sha256:${string}` {
  requireValidatorRegistry(registry).validate(schemaDigest, nativePayload);
  return digestHookNativePayload(nativePayload);
}

function convergeManifest(
  db: Db,
  id: string,
  manifest: ProviderHookManifest,
  canonicalManifest: string,
  manifestDigest: string,
  now: string,
): HookManifestRow {
  const byVersion = db
    .prepare(
      `SELECT id, schema_version, manifest_id, manifest_version, provider,
              hook_name, delivery_mode, identity_scope,
              native_payload_schema_digest, canonical_json, manifest_digest,
              created_at
       FROM hook_manifests WHERE manifest_id = ? AND manifest_version = ?`,
    )
    .get(manifest.manifestId, manifest.manifestVersion) as HookManifestRow | undefined;
  if (byVersion) {
    if (
      byVersion.id !== id ||
      byVersion.manifest_digest !== manifestDigest ||
      byVersion.canonical_json !== canonicalManifest
    ) {
      throw hookError(
        'HOOK_MANIFEST_VERSION_CONFLICT',
        'manifest ID/version is already pinned to different bytes',
      );
    }
    return byVersion;
  }
  db.prepare(
    `INSERT INTO hook_manifests
      (id, schema_version, manifest_id, manifest_version, provider, hook_name,
       delivery_mode, identity_scope, native_payload_schema_digest,
       canonical_json, manifest_digest, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    manifest.schemaVersion,
    manifest.manifestId,
    manifest.manifestVersion,
    manifest.provider,
    manifest.hookName,
    manifest.deliveryMode,
    manifest.identityScope,
    manifest.nativePayloadSchemaDigest,
    canonicalManifest,
    manifestDigest,
    now,
  );
  const inserted = db
    .prepare(
      `SELECT id, schema_version, manifest_id, manifest_version, provider,
              hook_name, delivery_mode, identity_scope,
              native_payload_schema_digest, canonical_json, manifest_digest,
              created_at
       FROM hook_manifests WHERE id = ?`,
    )
    .get(id) as HookManifestRow | undefined;
  if (!inserted) throw new Error('hook manifest insert did not persist');
  return inserted;
}

function readInvocationAuthority(db: Db, invocationId: string): InvocationAuthorityRow | undefined {
  return db
    .prepare(
      `SELECT invocation.id AS invocation_id, invocation.run_id,
              invocation.node_run_id, invocation.attempt_id,
              invocation.status AS invocation_status,
              invocation.requested_provider,
              invocation.provider_session_id, invocation.provider_process_id,
              invocation.provider_process_ref,
              invocation.provider_session_expires_at,
              attempt.status AS attempt_status, attempt.lease_owner,
              attempt.lease_epoch, attempt.lease_expires_at,
              workspace.id AS workspace_id,
              workspace.worktree_realpath AS workspace_realpath,
              workspace.status AS workspace_status,
              snapshot.harness_manifest_json
       FROM provider_invocations AS invocation
       JOIN invocation_snapshots AS snapshot ON snapshot.invocation_id = invocation.id
       JOIN node_attempts AS attempt ON attempt.id = invocation.attempt_id
       JOIN node_runs AS node ON node.id = attempt.node_run_id
       LEFT JOIN attempt_workspaces AS workspace ON workspace.attempt_id = attempt.id
       WHERE invocation.id = ? AND node.id = invocation.node_run_id
         AND node.run_id = invocation.run_id`,
    )
    .get(invocationId) as InvocationAuthorityRow | undefined;
}

function assertIssueAuthority(
  authority: InvocationAuthorityRow | undefined,
  lease: AttemptLease,
  workspaceRealpath: string,
  manifest: ProviderHookManifest,
  manifestDigest: string,
): asserts authority is InvocationAuthorityRow & {
  provider_session_id: string;
  provider_process_id: number;
  provider_process_ref: string;
  provider_session_expires_at: string;
  workspace_id: string;
  workspace_realpath: string;
} {
  if (!authority || authority.invocation_status !== 'RUNNING') {
    throw hookError('HOOK_INVOCATION_NOT_RUNNING', 'provider invocation is not RUNNING');
  }
  if (
    authority.provider_session_id === null ||
    authority.provider_process_id === null ||
    authority.provider_process_ref === null ||
    authority.provider_session_expires_at === null
  ) {
    throw hookError(
      'HOOK_INVOCATION_IDENTITY_INCOMPLETE',
      'provider session, deadline, child PID, and process start marker are required',
    );
  }
  if (
    !Number.isSafeInteger(authority.provider_process_id) ||
    authority.provider_process_id <= 0 ||
    authority.provider_session_id.length === 0 ||
    authority.provider_session_id.length > 1_024 ||
    authority.provider_process_ref.length === 0 ||
    authority.provider_process_ref.length > 1_024 ||
    authority.provider_session_id.includes('\0') ||
    authority.provider_process_ref.includes('\0')
  ) {
    throw hookError(
      'HOOK_INVOCATION_IDENTITY_INCOMPLETE',
      'provider process identity is malformed',
    );
  }
  if (
    authority.attempt_id !== lease.attemptId ||
    authority.run_id !== lease.runId ||
    authority.node_run_id !== lease.nodeRunId ||
    authority.lease_owner !== lease.owner ||
    authority.lease_epoch !== lease.epoch ||
    authority.lease_expires_at !== parseTimestamp(lease.expiresAt, 'lease.expiresAt')
  ) {
    throw hookError('HOOK_SESSION_IDENTITY_MISMATCH', 'invocation is outside the fenced attempt');
  }
  if (
    authority.workspace_id === null ||
    authority.workspace_realpath !== workspaceRealpath ||
    !['ALLOCATED', 'DIRTY', 'COMMITTED'].includes(authority.workspace_status ?? '')
  ) {
    throw hookError(
      'HOOK_WORKSPACE_IDENTITY_MISMATCH',
      'observed realpath does not equal the committed attempt workspace',
    );
  }
  if (authority.requested_provider !== manifest.provider) {
    throw hookError(
      'HOOK_SESSION_IDENTITY_MISMATCH',
      'hook manifest provider does not match the pinned invocation provider',
    );
  }
  let harness: z.infer<typeof InvocationHarnessManifestSchema>;
  try {
    harness = InvocationHarnessManifestSchema.parse(JSON.parse(authority.harness_manifest_json));
  } catch {
    throw hookError(
      'HOOK_MANIFEST_NOT_PINNED',
      'invocation harness manifest is missing or malformed',
    );
  }
  if (!(harness.hookManifestDigests ?? []).includes(manifestDigest)) {
    throw hookError(
      'HOOK_MANIFEST_NOT_PINNED',
      'hook manifest is not a member of the immutable invocation harness snapshot',
    );
  }
}

function readSessionByTokenDigest(db: Db, tokenDigest: string): HookSessionRow | undefined {
  return readSession(db, 'session.token_digest = ?', tokenDigest);
}

function readSessionById(db: Db, sessionId: string): HookSessionRow | undefined {
  return readSession(db, 'session.id = ?', sessionId);
}

function readSession(db: Db, predicate: string, value: string): HookSessionRow | undefined {
  return db
    .prepare(
      `SELECT session.*,
              manifest.manifest_id, manifest.manifest_version,
              manifest.delivery_mode, manifest.identity_scope,
              manifest.native_payload_schema_digest,
              invocation.status AS current_invocation_status,
              invocation.provider_session_id AS current_provider_session_id,
              invocation.provider_process_id AS current_process_id,
              invocation.provider_process_ref AS current_process_start_marker,
              attempt.status AS current_attempt_status,
              attempt.lease_owner AS current_lease_owner,
              attempt.lease_epoch AS current_lease_epoch,
              attempt.lease_expires_at AS current_lease_expires_at,
              workspace.worktree_realpath AS current_workspace_realpath,
              workspace.status AS current_workspace_status
       FROM provider_hook_sessions AS session
       JOIN hook_manifests AS manifest ON manifest.id = session.hook_manifest_id
       JOIN provider_invocations AS invocation ON invocation.id = session.invocation_id
       JOIN node_attempts AS attempt ON attempt.id = session.attempt_id
       JOIN attempt_workspaces AS workspace ON workspace.id = session.workspace_id
       WHERE ${predicate}`,
    )
    .get(value) as HookSessionRow | undefined;
}

function assertRunnerSessionAuthority(
  session: HookSessionRow | undefined,
  lease: AttemptLease,
  now: string,
): asserts session is HookSessionRow {
  if (!session) throw hookError('HOOK_TOKEN_REJECTED', 'hook session does not exist');
  if (
    session.attempt_id !== lease.attemptId ||
    session.run_id !== lease.runId ||
    session.node_run_id !== lease.nodeRunId ||
    session.attempt_lease_owner !== lease.owner ||
    session.attempt_lease_epoch !== lease.epoch
  ) {
    throw hookError('HOOK_SESSION_IDENTITY_MISMATCH', 'session is outside the fenced attempt');
  }
  assertSessionActiveAt(session, now);
}

interface NormalizedHookProcessObservation extends HookProcessObservation {
  readonly now: string;
}

interface NormalizedHookCallObservation extends NormalizedHookProcessObservation {
  readonly nativePayloadDigest: `sha256:${string}`;
}

function normalizeHookProcessObservation(
  input: AttestProviderHookCallBaseInput,
): NormalizedHookProcessObservation {
  return deepFreeze({
    processId: parseProcessId(input.processId),
    processStartMarker: parseBoundedText(input.processStartMarker, 'processStartMarker', 1_024),
    workspaceRealpath: requireExactRealpath(input.workspaceRealpath),
    now: parseTimestamp(input.now, 'now'),
  });
}

function completeHookCallObservation(
  observation: NormalizedHookProcessObservation,
  registry: ProviderHookPayloadValidatorRegistry,
  schemaDigest: string,
  nativePayload: unknown,
): NormalizedHookCallObservation {
  return deepFreeze({
    ...observation,
    nativePayloadDigest: validateAndDigestNativePayload(registry, schemaDigest, nativePayload),
  });
}

function assertHookObservation(
  session: HookSessionRow | undefined,
  observation: NormalizedHookCallObservation,
): asserts session is HookSessionRow {
  if (!session) {
    throw hookError('HOOK_TOKEN_REJECTED', 'provider hook bearer was rejected');
  }
  assertNotBeforeIssue(session, observation.now, 'hook call');
  assertSessionActiveAt(session, observation.now);
  if (
    session.child_process_id !== observation.processId ||
    session.child_process_start_marker !== observation.processStartMarker ||
    session.workspace_realpath !== observation.workspaceRealpath
  ) {
    throw hookError(
      'HOOK_SESSION_IDENTITY_MISMATCH',
      'process or workspace observation does not match the attested session',
    );
  }
  if (
    session.current_invocation_status !== 'RUNNING' ||
    session.current_provider_session_id !== session.provider_session_id ||
    session.current_process_id !== session.child_process_id ||
    session.current_process_start_marker !== session.child_process_start_marker ||
    !['LEASED', 'RUNNING', 'WAITING'].includes(session.current_attempt_status) ||
    session.current_lease_owner !== session.attempt_lease_owner ||
    session.current_lease_epoch !== session.attempt_lease_epoch ||
    session.current_lease_expires_at === null ||
    Date.parse(session.current_lease_expires_at) <= Date.parse(observation.now) ||
    Date.parse(session.current_lease_expires_at) < Date.parse(session.expires_at) ||
    session.current_workspace_realpath !== session.workspace_realpath ||
    !['ALLOCATED', 'DIRTY', 'COMMITTED'].includes(session.current_workspace_status ?? '')
  ) {
    throw hookError(
      'HOOK_SESSION_IDENTITY_MISMATCH',
      'committed invocation, lease, or workspace identity changed',
    );
  }
}

function assertSessionActiveAt(session: HookSessionRow, now: string): void {
  if (session.status !== 'ACTIVE') {
    throw hookError('HOOK_SESSION_INACTIVE', `session is ${session.status.toLowerCase()}`);
  }
  if (Date.parse(session.expires_at) <= Date.parse(now)) {
    throw hookError('HOOK_SESSION_EXPIRED', 'session deadline has elapsed');
  }
}

function assertNotBeforeIssue(session: HookSessionRow, now: string, operation: string): void {
  if (Date.parse(now) < Date.parse(session.issued_at)) {
    throw hookError('HOOK_INVALID_INPUT', `${operation} precedes session issuance`);
  }
}

function resolveRunnerEffectIdentity(
  db: Db,
  session: HookSessionRow,
  claimedEffectReceiptId: string | undefined,
  now: string,
): string | null {
  if (session.identity_scope === 'invocation') {
    if (claimedEffectReceiptId !== undefined) {
      throw hookError(
        'HOOK_EFFECT_IDENTITY_REJECTED',
        'invocation-scoped manifest must not bind an effect',
      );
    }
    return null;
  }
  if (claimedEffectReceiptId === undefined) {
    throw hookError('HOOK_EFFECT_BINDING_REQUIRED', 'effect-scoped manifest requires an effect');
  }
  const effectReceiptId = parseReference(claimedEffectReceiptId, 'effectReceiptId');
  const effect = db
    .prepare(
      `SELECT id FROM effect_receipts
       WHERE id = ? AND run_id = ? AND node_run_id = ? AND attempt_id = ?
         AND invocation_id = ? AND status = 'PREPARED'
         AND julianday(prepared_at) <= julianday(?)`,
    )
    .get(
      effectReceiptId,
      session.run_id,
      session.node_run_id,
      session.attempt_id,
      session.invocation_id,
      now,
    );
  if (!effect) {
    throw hookError(
      'HOOK_EFFECT_IDENTITY_REJECTED',
      'effect is not a PREPARED receipt owned by the attested invocation',
    );
  }
  return effectReceiptId;
}

function readStaticBindingByDigest(
  db: Db,
  sessionId: string,
  nativePayloadDigest: string,
): StaticBindingRow | undefined {
  return db
    .prepare(
      `SELECT id, session_id, effect_receipt_id, native_payload_digest, bound_at
       FROM provider_hook_static_effect_bindings
       WHERE session_id = ? AND native_payload_digest = ?`,
    )
    .get(sessionId, nativePayloadDigest) as StaticBindingRow | undefined;
}

function insertHookCall(
  db: Db,
  input: {
    readonly callId: string;
    readonly session: HookSessionRow;
    readonly nonceId: string | null;
    readonly effectReceiptId: string | null;
    readonly attestationScope: 'one-time-nonce' | 'session';
    readonly nativePayloadDigest: string;
    readonly calledAt: string;
  },
): void {
  db.prepare(
    `INSERT INTO provider_hook_calls
      (id, session_id, nonce_id, run_id, node_run_id, attempt_id,
       invocation_id, effect_receipt_id, attestation_scope,
       native_payload_digest, called_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.callId,
    input.session.id,
    input.nonceId,
    input.session.run_id,
    input.session.node_run_id,
    input.session.attempt_id,
    input.session.invocation_id,
    input.effectReceiptId,
    input.attestationScope,
    input.nativePayloadDigest,
    input.calledAt,
  );
}

function freezeCallAttestation(
  callId: string,
  session: HookSessionRow,
  nonceId: string | null,
  effectReceiptId: string | null,
  attestationScope: 'one-time-nonce' | 'session',
  nativePayloadDigest: string,
  calledAt: string,
): ProviderHookCallAttestation {
  return deepFreeze({
    callId,
    attestationId: callId,
    sessionId: session.id,
    nonceId,
    runId: session.run_id,
    nodeRunId: session.node_run_id,
    attemptId: session.attempt_id,
    invocationId: session.invocation_id,
    effectReceiptId,
    attestationScope,
    oneTime: attestationScope === 'one-time-nonce',
    nativePayloadDigest,
    calledAt,
  });
}

function freezeStaticBinding(
  row: StaticBindingRow,
  replayed: boolean,
): StaticProviderHookEffectBinding {
  return deepFreeze({
    bindingId: row.id,
    sessionId: row.session_id,
    effectReceiptId: row.effect_receipt_id,
    nativePayloadDigest: row.native_payload_digest,
    boundAt: row.bound_at,
    replayed,
  });
}

function recoverySupersessionProven(session: HookSessionRow): boolean {
  return (
    ['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNCERTAIN'].includes(session.current_attempt_status) ||
    session.current_lease_epoch > session.attempt_lease_epoch ||
    ['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNCERTAIN'].includes(session.current_invocation_status)
  );
}

function assertTerminalReplay(
  session: HookSessionRow,
  expectedStatus: ProviderHookSessionStatus,
  expectedAuthority: string,
  expectedReason: string,
  operation: string,
): void {
  if (
    session.status !== expectedStatus ||
    session.terminal_authority !== expectedAuthority ||
    session.terminal_reason !== expectedReason
  ) {
    throw hookError(
      'HOOK_SESSION_INACTIVE',
      `${operation} replay does not match the committed terminal fact`,
    );
  }
}

function sessionAttestation(row: HookSessionRow): ProviderHookSessionAttestation {
  return deepFreeze({
    sessionId: row.id,
    runId: row.run_id,
    nodeRunId: row.node_run_id,
    attemptId: row.attempt_id,
    invocationId: row.invocation_id,
    providerSessionId: row.provider_session_id,
    processId: row.child_process_id,
    processStartMarker: row.child_process_start_marker,
    workspaceId: row.workspace_id,
    workspaceRealpath: row.workspace_realpath,
    attemptLeaseOwner: row.attempt_lease_owner,
    attemptLeaseEpoch: row.attempt_lease_epoch,
    attemptLeaseExpiresAtIssue: row.attempt_lease_expires_at_issue,
    invocationSessionExpiresAt: row.invocation_session_expires_at,
    manifestId: row.manifest_id,
    manifestVersion: row.manifest_version,
    manifestDigest: row.hook_manifest_digest,
    deliveryMode: row.delivery_mode,
    identityScope: row.identity_scope,
    status: row.status,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    terminalAt: row.terminal_at,
    terminalAuthority: row.terminal_authority,
    terminalReason: row.terminal_reason,
  });
}

function parseManifest(value: unknown): ProviderHookManifest {
  try {
    return deepFreeze(ProviderHookManifestSchema.parse(value));
  } catch (error) {
    throw hookError(
      'HOOK_INVALID_INPUT',
      `hook manifest is invalid: ${error instanceof Error ? error.message : 'invalid'}`,
    );
  }
}

function parseReference(value: unknown, field: string): string {
  const parsed = ReferenceSchema.safeParse(value);
  if (!parsed.success) throw hookError('HOOK_INVALID_INPUT', `${field} is not a valid reference`);
  return parsed.data;
}

function parseReasonCode(value: unknown): string {
  if (typeof value !== 'string' || !REASON_CODE_PATTERN.test(value)) {
    throw hookError('HOOK_INVALID_INPUT', 'reasonCode must be a bounded machine-readable code');
  }
  return value;
}

function parseBoundedText(value: unknown, field: string, maxLength: number): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > maxLength ||
    value.includes('\0')
  ) {
    throw hookError('HOOK_INVALID_INPUT', `${field} must be non-empty bounded text`);
  }
  return value;
}

function parseProcessId(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw hookError('HOOK_INVALID_INPUT', 'processId must be a positive safe integer');
  }
  return value as number;
}

function parseTimestamp(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw hookError('HOOK_INVALID_INPUT', `${field} must be an ISO timestamp`);
  }
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) {
    throw hookError('HOOK_INVALID_INPUT', `${field} must be an ISO timestamp`);
  }
  return new Date(milliseconds).toISOString();
}

function parseFutureTimestamp(value: unknown, now: string, field: string): string {
  const timestamp = parseTimestamp(value, field);
  if (Date.parse(timestamp) <= Date.parse(now)) {
    throw hookError('HOOK_INVALID_INPUT', `${field} must be later than now`);
  }
  return timestamp;
}

function parseTtl(value: unknown, field: string): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) <= 0 ||
    (value as number) > MAX_HOOK_SESSION_TTL_MS
  ) {
    throw hookError(
      'HOOK_INVALID_INPUT',
      `${field} must be a positive integer no greater than ${MAX_HOOK_SESSION_TTL_MS}`,
    );
  }
  return value as number;
}

function requireExactRealpath(value: unknown): string {
  const candidate = parseBoundedText(value, 'workspaceRealpath', 4_096);
  let realpath: string;
  try {
    realpath = fs.realpathSync.native(candidate);
  } catch {
    throw hookError('HOOK_WORKSPACE_IDENTITY_MISMATCH', 'workspace realpath does not exist');
  }
  if (realpath !== candidate) {
    throw hookError(
      'HOOK_WORKSPACE_IDENTITY_MISMATCH',
      'workspace path must already equal its exact filesystem realpath',
    );
  }
  return realpath;
}

function addMilliseconds(timestamp: string, ttlMs: number): string {
  const value = Date.parse(timestamp) + ttlMs;
  if (!Number.isSafeInteger(value)) {
    throw hookError('HOOK_INVALID_INPUT', 'timestamp plus ttl is outside the safe range');
  }
  return new Date(value).toISOString();
}

function earliestTimestamp(...timestamps: readonly string[]): string {
  return timestamps.reduce((earliest, candidate) =>
    Date.parse(candidate) < Date.parse(earliest) ? candidate : earliest,
  );
}

function randomBearer(prefix: 'bhk1' | 'bhn1'): string {
  return `${prefix}.${randomBytes(32).toString('base64url')}`;
}

function digestSessionToken(token: unknown): `sha256:${string}` {
  const normalized = parseBearer(token, 'bhk1');
  return sha256Id(`beaver.provider-hook-session-token/v1\0${normalized}`);
}

function digestNonce(nonce: unknown): `sha256:${string}` {
  const normalized = parseBearer(nonce, 'bhn1');
  return sha256Id(`beaver.provider-hook-nonce/v1\0${normalized}`);
}

function parseBearer(value: unknown, prefix: 'bhk1' | 'bhn1'): string {
  if (typeof value !== 'string' || !new RegExp(`^${prefix}\\.[A-Za-z0-9_-]{43}$`).test(value)) {
    throw hookError(
      prefix === 'bhk1' ? 'HOOK_TOKEN_REJECTED' : 'HOOK_NONCE_REJECTED',
      'provider hook credential was rejected',
    );
  }
  return value;
}

function digestOwnedId(namespace: string, digest: string): string {
  return `${namespace}:${digest.slice('sha256:'.length)}`;
}

function hookError(code: HookAttestationErrorCode, message: string): HookAttestationError {
  return new HookAttestationError(code, message);
}
