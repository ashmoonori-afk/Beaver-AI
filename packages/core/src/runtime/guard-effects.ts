import { parseTrustedCheckpointActor } from '../feedback/checkpoint.js';
import type { Db } from '../workspace/db.js';
import { canonicalJson, deepFreeze, sha256Id } from '../workflow/canonical-json.js';

import type { AttemptLease, RunLease } from './lease.js';
import { withAttemptLeaseFence } from './lease.js';

export const GUARD_PHASES = [
  'run.preflight',
  'route.before-approval',
  'node.before-invoke',
  'effect.before-execute',
] as const;

export type GuardPhase = (typeof GUARD_PHASES)[number];
export type GuardDisposition = 'allow' | 'deny' | 'approval-required';

export type ApprovalCheckpointKind =
  | 'model-route-approval'
  | 'risky-change-confirmation'
  | 'escalation';

export interface GuardApprovalMetadata {
  readonly checkpointKind: ApprovalCheckpointKind;
  readonly message: string;
  readonly allowedResponses: readonly ['approve', 'reject'];
}

export interface RunPreflightGuardContext {
  readonly phase: 'run.preflight';
  readonly workflowVersionId: string;
  readonly irHash: string;
}

export interface RouteBeforeApprovalGuardContext {
  readonly phase: 'route.before-approval';
  readonly routeSetId: string;
  readonly requestedProfileId: string;
}

export interface NodeBeforeInvokeGuardContext {
  readonly phase: 'node.before-invoke';
  readonly nodeKey: string;
  readonly invocationId?: string;
}

export interface EffectBeforeExecuteGuardContext {
  readonly phase: 'effect.before-execute';
  readonly effectKey: string;
  readonly effectKind: string;
  readonly requestDigest: string;
  readonly requiredCapability: string;
  readonly scopeDigest: string;
  readonly approvalGrantId?: string;
}

export type GuardContext =
  | RunPreflightGuardContext
  | RouteBeforeApprovalGuardContext
  | NodeBeforeInvokeGuardContext
  | EffectBeforeExecuteGuardContext;

export interface GuardPolicyTerminalResult {
  readonly decision: 'allow' | 'deny';
  readonly reasonCode: string;
  readonly detail?: unknown;
}

export interface GuardPolicyApprovalResult extends GuardApprovalMetadata {
  readonly decision: 'approval-required';
  readonly reasonCode: string;
  readonly detail?: unknown;
}

export type GuardPolicyResult = GuardPolicyTerminalResult | GuardPolicyApprovalResult;

/**
 * Guard policies must be observation-only. They run sequentially in lexical
 * policy-id order so registration order cannot change the aggregate result.
 */
export interface GuardPolicy {
  readonly id: string;
  readonly phases: readonly GuardPhase[];
  readonly evaluate: (context: GuardContext) => unknown | Promise<unknown>;
}

interface NormalizedGuardPolicy {
  readonly id: string;
  readonly phases: readonly GuardPhase[];
  readonly evaluate: GuardPolicy['evaluate'];
}

interface PolicyTrace {
  readonly policyId: string;
  readonly decision: GuardDisposition;
  readonly reasonCode: string;
  readonly detail?: unknown;
  readonly approval?: GuardApprovalMetadata;
}

export class GuardRegistry {
  readonly timeoutMs: number;
  readonly policies: readonly NormalizedGuardPolicy[];

  constructor(policies: readonly GuardPolicy[], options: { readonly timeoutMs: number }) {
    if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1) {
      throw new GuardEffectError('INVALID_ARGUMENT', 'guard timeout must be a positive integer');
    }

    const normalized = policies.map((policy) => {
      assertNonEmpty(policy.id, 'guard policy id');
      if (typeof policy.evaluate !== 'function') {
        throw new GuardEffectError(
          'INVALID_ARGUMENT',
          `guard policy '${policy.id}' has no evaluator`,
        );
      }
      if (!Array.isArray(policy.phases) || policy.phases.length === 0) {
        throw new GuardEffectError(
          'INVALID_ARGUMENT',
          `guard policy '${policy.id}' must declare at least one phase`,
        );
      }
      const phases = new Set<GuardPhase>();
      for (const phase of policy.phases) {
        if (!isGuardPhase(phase)) {
          throw new GuardEffectError(
            'INVALID_ARGUMENT',
            `guard policy '${policy.id}' declares an unknown phase`,
          );
        }
        phases.add(phase);
      }
      return Object.freeze({
        id: policy.id,
        phases: Object.freeze([...phases].sort(lexical)),
        evaluate: policy.evaluate,
      });
    });
    normalized.sort((left, right) => lexical(left.id, right.id));
    for (let index = 1; index < normalized.length; index += 1) {
      if (normalized[index - 1]!.id === normalized[index]!.id) {
        throw new GuardEffectError(
          'INVALID_ARGUMENT',
          `duplicate guard policy id '${normalized[index]!.id}'`,
        );
      }
    }

    this.timeoutMs = options.timeoutMs;
    this.policies = Object.freeze(normalized);
    Object.freeze(this);
  }
}

export interface CapabilityLeaseRef {
  readonly leaseId: string;
  readonly generation: number;
}

export interface CapabilityLeaseRecord extends CapabilityLeaseRef {
  readonly runId: string;
  readonly nodeRunId: string;
  readonly attemptId: string;
  readonly epoch: number;
  readonly status: 'ACTIVE' | 'REVOKED' | 'EXPIRED';
  readonly capabilities: readonly string[];
  readonly scope: unknown;
  readonly policySnapshotHash: string;
  readonly issuer: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
  readonly revokeReason: string | null;
}

export interface IssueCapabilityLeaseInput {
  /** Stable caller-generated identity makes a committed retry idempotent. */
  readonly leaseId: string;
  /** Only the live scheduler owner may mint or rotate attempt authority. */
  readonly schedulerLease: RunLease;
  readonly attemptLease: AttemptLease;
  readonly capabilities: readonly string[];
  readonly scope: unknown;
  readonly policySnapshotHash: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
}

export interface RevokeCapabilityLeaseInput {
  readonly capability: CapabilityLeaseRef;
  readonly attemptLease: AttemptLease;
  readonly revokedAt: string;
  readonly reason: string;
}

/** Issue the next capability generation under the current attempt epoch. */
export function issueCapabilityLease(
  db: Db,
  input: IssueCapabilityLeaseInput,
): CapabilityLeaseRecord {
  assertRunLeaseRef(input.schedulerLease);
  return issueCapabilityLeaseWithAuthority(db, input, {
    issuer: `scheduler:${input.schedulerLease.owner}`,
    mode: 'scheduler-rotation',
  });
}

interface CapabilityIssuanceAuthority {
  readonly issuer: string;
  readonly mode: 'scheduler-rotation' | 'approval-elevation';
  readonly previous?: CapabilityLeaseRef;
}

function issueCapabilityLeaseWithAuthority(
  db: Db,
  input: IssueCapabilityLeaseInput,
  authority: CapabilityIssuanceAuthority,
): CapabilityLeaseRecord {
  assertNonEmpty(input.leaseId, 'capability lease id');
  assertNonEmpty(input.policySnapshotHash, 'policy snapshot hash');
  assertRunLeaseRef(input.schedulerLease);
  assertNonEmpty(authority.issuer, 'capability issuer');
  const issuedAt = normalizeTimestamp(input.issuedAt, 'issuedAt');
  const expiresAt = normalizeTimestamp(input.expiresAt, 'expiresAt');
  if (expiresAt <= issuedAt || expiresAt > input.attemptLease.expiresAt) {
    throw new GuardEffectError(
      'INVALID_ARGUMENT',
      'capability expiry must be after issuance and no later than the attempt lease expiry',
    );
  }
  const capabilities = normalizeCapabilities(input.capabilities);
  const capabilitiesJson = canonicalJson(capabilities);
  const normalizedScope = normalizeJsonValue(input.scope, 'capability scope');
  if (!isPlainRecord(normalizedScope)) {
    throw new GuardEffectError('INVALID_ARGUMENT', 'capability scope must be a JSON object');
  }
  const scopeJson = canonicalJson(normalizedScope);

  return withAttemptLeaseFence(db, { lease: input.attemptLease, now: issuedAt }, () => {
    assertRunFence(db, input.schedulerLease, issuedAt);
    if (input.schedulerLease.runId !== input.attemptLease.runId) {
      throw new GuardEffectError('IDENTITY_MISMATCH', 'scheduler and attempt run differ');
    }
    assertAttemptIdentity(db, input.attemptLease);
    const existing = readCapabilityById(db, input.leaseId);
    if (existing) {
      assertCapabilityIssueReplay(existing, input, authority.issuer, capabilitiesJson, scopeJson);
      return freezeCapability(existing);
    }

    const current = readActiveCapabilityForAttempt(db, input.attemptLease.attemptId);
    if (authority.previous) {
      if (
        !current ||
        current.id !== authority.previous.leaseId ||
        current.generation !== authority.previous.generation
      ) {
        throw new GuardEffectError(
          'CAPABILITY_INACTIVE',
          'approval elevation requires the exact current capability generation',
        );
      }
    }
    if (current) {
      assertCapabilityRotationDoesNotExpand(
        current,
        capabilities,
        parseJson(scopeJson),
        authority.mode,
      );
    } else if (authority.mode === 'approval-elevation') {
      throw new GuardEffectError(
        'CAPABILITY_INACTIVE',
        'approval elevation requires an active capability lease',
      );
    }

    const generationRow = db
      .prepare(
        `SELECT COALESCE(MAX(generation), 0) + 1 AS generation
         FROM capability_leases
         WHERE attempt_id = ?`,
      )
      .get(input.attemptLease.attemptId) as { generation: number };
    const generation = generationRow.generation;

    db.prepare(
      `UPDATE capability_leases
       SET status = 'REVOKED', revoked_at = ?, revoke_reason = 'superseded'
       WHERE attempt_id = ? AND status = 'ACTIVE'`,
    ).run(issuedAt, input.attemptLease.attemptId);

    db.prepare(
      `INSERT INTO capability_leases
         (id, run_id, node_run_id, attempt_id, generation, epoch, status,
          capabilities_json, scope_json, policy_snapshot_hash, issuer,
          issued_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.leaseId,
      input.attemptLease.runId,
      input.attemptLease.nodeRunId,
      input.attemptLease.attemptId,
      generation,
      input.attemptLease.epoch,
      capabilitiesJson,
      scopeJson,
      input.policySnapshotHash,
      authority.issuer,
      issuedAt,
      expiresAt,
    );
    return freezeCapability(readCapabilityRequired(db, input.leaseId));
  });
}

/** Revoke exactly one current generation; replaying the same revocation is safe. */
export function revokeCapabilityLease(
  db: Db,
  input: RevokeCapabilityLeaseInput,
): CapabilityLeaseRecord {
  assertCapabilityRef(input.capability);
  assertNonEmpty(input.reason, 'capability revoke reason');
  const revokedAt = normalizeTimestamp(input.revokedAt, 'revokedAt');

  return withAttemptLeaseFence(db, { lease: input.attemptLease, now: revokedAt }, () => {
    const row = readCapabilityRequired(db, input.capability.leaseId);
    assertCapabilityIdentity(
      row,
      input.attemptLease,
      input.capability,
      undefined,
      revokedAt,
      false,
    );
    if (row.status === 'REVOKED') {
      if (row.revoke_reason !== input.reason || row.revoked_at !== revokedAt) {
        throw new GuardEffectError(
          'IDEMPOTENCY_CONFLICT',
          'capability revocation replay changed its reason or timestamp',
        );
      }
      return freezeCapability(row);
    }
    if (row.status !== 'ACTIVE') {
      throw new GuardEffectError('CAPABILITY_INACTIVE', 'capability lease is not active');
    }
    db.prepare(
      `UPDATE capability_leases
       SET status = 'REVOKED', revoked_at = ?, revoke_reason = ?
       WHERE id = ? AND generation = ? AND status = 'ACTIVE'`,
    ).run(revokedAt, input.reason, input.capability.leaseId, input.capability.generation);
    return freezeCapability(readCapabilityRequired(db, input.capability.leaseId));
  });
}

export interface GuardDecisionRecord {
  readonly id: string;
  readonly runId: string;
  readonly nodeRunId: string;
  readonly attemptId: string;
  readonly invocationId: string | null;
  readonly phase: GuardPhase;
  readonly decision: GuardDisposition;
  readonly idempotencyKey: string;
  readonly payloadDigest: string;
  readonly policySnapshotHash: string;
  readonly capability: CapabilityLeaseRef | null;
  readonly approvalGrantId: string | null;
  readonly reasonCode: string;
  readonly detail: unknown;
  readonly createdAt: string;
}

export interface ApprovalIntent {
  readonly kind: 'approval-intent';
  readonly runId: string;
  readonly nodeRunId: string;
  readonly attemptId: string;
  readonly guardDecisionId: string;
  readonly capability: CapabilityLeaseRef;
  readonly payloadDigest: string;
  readonly policySnapshotHash: string;
  readonly checkpointKind: ApprovalCheckpointKind;
  readonly message: string;
  readonly allowedResponses: readonly ['approve', 'reject'];
  readonly approvalSnapshotHash: string;
}

export type GuardEvaluation =
  | { readonly kind: 'decision'; readonly decision: GuardDecisionRecord }
  | {
      readonly kind: 'approval-required';
      readonly decision: GuardDecisionRecord;
      readonly intent: ApprovalIntent;
    };

export interface EvaluateGuardInput<P extends GuardPhase = GuardPhase> {
  readonly registry: GuardRegistry;
  readonly context: Extract<GuardContext, { readonly phase: P }>;
  readonly attemptLease: AttemptLease;
  readonly invocationId?: string;
  readonly idempotencyKey: string;
  readonly payloadDigest: string;
  readonly policySnapshotHash: string;
  readonly capability?: CapabilityLeaseRef;
  readonly now: string;
}

/**
 * Evaluate a phase through the canonical registry and persist one fenced,
 * idempotent decision. Timeout, throw, malformed output, and missing policy all
 * become durable deny decisions rather than exceptional allow paths.
 */
export async function evaluateGuard<P extends GuardPhase>(
  db: Db,
  input: EvaluateGuardInput<P>,
): Promise<GuardEvaluation> {
  assertGuardInput(input);
  const now = normalizeTimestamp(input.now, 'guard now');
  const context = normalizeGuardContext(input.context);

  const replay = withAttemptLeaseFence(db, { lease: input.attemptLease, now }, () => {
    const existing = readGuardByIdempotencyKey(db, input.idempotencyKey);
    if (!existing) return null;
    assertGuardReplay(existing, input, context.phase);
    if (input.capability) {
      const capability = readCapabilityRequired(db, input.capability.leaseId);
      assertCapabilityIdentity(
        capability,
        input.attemptLease,
        input.capability,
        input.policySnapshotHash,
        now,
        true,
      );
    }
    return guardEvaluationFromRow(existing);
  });
  if (replay) return replay;

  const aggregate = await evaluateRegistry(input.registry, context);
  const detailJson = canonicalJson({
    attemptLeaseEpoch: input.attemptLease.epoch,
    context,
    contextDigest: guardContextDigest(context),
    policies: aggregate.traces,
    approval: aggregate.approval ?? null,
  });

  return withAttemptLeaseFence(db, { lease: input.attemptLease, now }, () => {
    assertAttemptIdentity(db, input.attemptLease);
    if (input.capability) {
      const capability = readCapabilityRequired(db, input.capability.leaseId);
      assertCapabilityIdentity(
        capability,
        input.attemptLease,
        input.capability,
        input.policySnapshotHash,
        now,
        true,
      );
    }

    const raced = readGuardByIdempotencyKey(db, input.idempotencyKey);
    if (raced) {
      assertGuardReplay(raced, input, context.phase);
      return guardEvaluationFromRow(raced);
    }

    const decisionId = deterministicId('guard', input.idempotencyKey);
    db.prepare(
      `INSERT INTO guard_decisions
         (id, run_id, node_run_id, attempt_id, invocation_id, phase, decision,
          idempotency_key, payload_digest, policy_snapshot_hash,
          capability_lease_id, capability_lease_generation, reason_code,
          detail_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      decisionId,
      input.attemptLease.runId,
      input.attemptLease.nodeRunId,
      input.attemptLease.attemptId,
      input.invocationId ?? null,
      context.phase,
      aggregate.decision,
      input.idempotencyKey,
      input.payloadDigest,
      input.policySnapshotHash,
      input.capability?.leaseId ?? null,
      input.capability?.generation ?? null,
      aggregate.reasonCode,
      detailJson,
      now,
    );
    return guardEvaluationFromRow(readGuardRequired(db, decisionId));
  });
}

export interface ApprovalGrantRecord {
  readonly id: string;
  readonly checkpointId: string;
  readonly guardDecisionId: string;
  readonly capability: CapabilityLeaseRef;
  readonly payloadDigest: string;
  readonly policySnapshotHash: string;
  readonly allowedResponse: string;
  readonly actor: unknown;
  readonly grantedAt: string;
  readonly revokedAt: string | null;
}

export interface MaterializeApprovalGrantInput {
  readonly grantId: string;
  /** Stable id for the post-approval capability generation. */
  readonly nextCapabilityLeaseId: string;
  readonly intent: ApprovalIntent;
  readonly checkpointId: string;
  /** A live scheduler lease is the trusted authority boundary. */
  readonly schedulerLease: RunLease;
  readonly attemptLease: AttemptLease;
  readonly grantedAt: string;
}

/**
 * Convert a decided checkpoint into an execution grant. Guard evaluation never
 * calls this function; only a scheduler holding both current fences can do so.
 */
export function materializeApprovalGrant(
  db: Db,
  input: MaterializeApprovalGrantInput,
): ApprovalGrantRecord {
  assertNonEmpty(input.grantId, 'approval grant id');
  assertNonEmpty(input.nextCapabilityLeaseId, 'post-approval capability lease id');
  assertNonEmpty(input.checkpointId, 'approval checkpoint id');
  assertRunLeaseRef(input.schedulerLease);
  const grantedAt = normalizeTimestamp(input.grantedAt, 'grantedAt');

  return withAttemptLeaseFence(db, { lease: input.attemptLease, now: grantedAt }, () => {
    assertRunFence(db, input.schedulerLease, grantedAt);
    if (input.schedulerLease.runId !== input.attemptLease.runId) {
      throw new GuardEffectError('IDENTITY_MISMATCH', 'scheduler and attempt run differ');
    }

    const decision = readGuardRequired(db, input.intent.guardDecisionId);
    assertIntentMatchesDecision(input.intent, decision, input.attemptLease);
    const checkpoint = db
      .prepare(
        `SELECT id, run_id, kind, status, prompt, response, runtime_schema_version,
                lifecycle_state, owner_kind, owner_id, node_run_id, effect_id,
                generation, payload_digest, allowed_responses_json, actor_json,
                decision_json, approved_snapshot_hash, approval_grant_id
         FROM checkpoints WHERE id = ?`,
      )
      .get(input.checkpointId) as CheckpointApprovalRow | undefined;
    if (!checkpoint) {
      throw new GuardEffectError('APPROVAL_INVALID', 'approval checkpoint does not exist');
    }
    assertCheckpointApprovalEvidence(checkpoint, input.intent, input.grantId);

    const existing = readApprovalById(db, input.grantId);
    if (existing) {
      assertApprovalReplay(existing, input, checkpoint);
      return freezeApproval(existing);
    }
    if (checkpoint.approval_grant_id !== null) {
      throw new GuardEffectError(
        'IDEMPOTENCY_CONFLICT',
        'checkpoint is already bound to another approval grant',
      );
    }

    const capability = readCapabilityRequired(db, input.intent.capability.leaseId);
    assertCapabilityIdentity(
      capability,
      input.attemptLease,
      input.intent.capability,
      input.intent.policySnapshotHash,
      grantedAt,
      true,
    );
    const elevated = issueCapabilityLeaseWithAuthority(
      db,
      {
        leaseId: input.nextCapabilityLeaseId,
        schedulerLease: input.schedulerLease,
        attemptLease: input.attemptLease,
        capabilities: parseJson(capability.capabilities_json) as string[],
        scope: parseJson(capability.scope_json),
        policySnapshotHash: capability.policy_snapshot_hash,
        issuedAt: grantedAt,
        expiresAt: capability.expires_at,
      },
      {
        issuer: `approval:${input.schedulerLease.owner}:${input.grantId}`,
        mode: 'approval-elevation',
        previous: input.intent.capability,
      },
    );
    if (elevated.generation !== capability.generation + 1) {
      throw new GuardEffectError(
        'STATE_INVALID',
        'approval must advance exactly one capability generation',
      );
    }

    db.prepare(
      `INSERT INTO approval_grants
         (id, checkpoint_id, guard_decision_id, capability_lease_id,
          capability_lease_generation, payload_digest, policy_snapshot_hash,
          allowed_response, actor_json, granted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.grantId,
      input.checkpointId,
      input.intent.guardDecisionId,
      elevated.leaseId,
      elevated.generation,
      input.intent.payloadDigest,
      input.intent.policySnapshotHash,
      checkpoint.response,
      checkpoint.actor_json,
      grantedAt,
    );
    db.prepare(
      `UPDATE guard_decisions SET approval_grant_id = ?
       WHERE id = ? AND approval_grant_id IS NULL`,
    ).run(input.grantId, input.intent.guardDecisionId);
    db.prepare(
      `UPDATE checkpoints SET approval_grant_id = ?
       WHERE id = ? AND approval_grant_id IS NULL`,
    ).run(input.grantId, input.checkpointId);
    return freezeApproval(readApprovalRequired(db, input.grantId));
  });
}

export interface EffectReceiptRecord {
  readonly id: string;
  readonly runId: string;
  readonly nodeRunId: string;
  readonly attemptId: string;
  readonly invocationId: string | null;
  readonly effectKey: string;
  readonly kind: string;
  readonly status:
    | 'PREPARED'
    | 'COMMITTED'
    | 'FAILED'
    | 'DENIED'
    | 'CANCELLED'
    | 'COMPENSATED'
    | 'UNCERTAIN';
  readonly requestDigest: string;
  readonly policySnapshotHash: string;
  readonly leaseOwner: string;
  readonly leaseEpoch: number;
  readonly capability: CapabilityLeaseRef;
  readonly guardDecisionId: string;
  readonly approvalGrantId: string | null;
  readonly externalId: string | null;
  readonly resultDigest: string | null;
  readonly reconciliation: unknown;
  readonly uncertaintyReason: string | null;
  readonly parentEffectId: string | null;
  readonly preparedAt: string;
  readonly completedAt: string | null;
  readonly updatedAt: string;
}

export interface PrepareEffectInput {
  readonly receiptId: string;
  readonly effectKey: string;
  readonly kind: string;
  /** The exact JSON request body the trusted effect adapter will receive. */
  readonly request: {
    readonly requiredCapability: string;
    readonly requestedScope: unknown;
    readonly payload: unknown;
  };
  readonly policySnapshotHash: string;
  readonly attemptLease: AttemptLease;
  readonly capability: CapabilityLeaseRef;
  readonly registry: GuardRegistry;
  readonly invocationId?: string;
  readonly approvalGrantId?: string;
  readonly parentEffectId?: string;
  readonly now: string;
}

export interface PreparedEffectDispatch {
  readonly kind: 'prepared-effect-dispatch';
  readonly receipt: EffectReceiptRecord;
}

export type PrepareEffectResult =
  | {
      readonly kind: 'prepared';
      readonly receipt: EffectReceiptRecord;
      readonly dispatch: PreparedEffectDispatch;
    }
  | {
      readonly kind: 'approval-required';
      readonly decision: GuardDecisionRecord;
      readonly intent: ApprovalIntent;
    }
  | {
      readonly kind: 'denied';
      readonly decision: GuardDecisionRecord;
      readonly receipt: EffectReceiptRecord;
    }
  | { readonly kind: 'replayed'; readonly receipt: EffectReceiptRecord }
  | { readonly kind: 'reconciliation-required'; readonly receipt: EffectReceiptRecord };

interface DispatchPermitState {
  readonly receiptId: string;
  readonly attemptLease: AttemptLease;
  readonly request: ExternalEffectRequest;
  consumed: boolean;
}

const dispatchPermits = new WeakMap<object, DispatchPermitState>();

/**
 * Authorize and durably PREPARE an effect. A replay that finds PREPARED or
 * UNCERTAIN returns reconciliation-required and never mints a dispatch permit.
 */
export async function prepareEffect(
  db: Db,
  input: PrepareEffectInput,
): Promise<PrepareEffectResult> {
  assertPrepareEffectInput(input);
  const now = normalizeTimestamp(input.now, 'effect prepare time');
  const request = normalizeEffectRequest(input);

  const replay = withAttemptLeaseFence(db, { lease: input.attemptLease, now }, () => {
    const existing = readEffectByKeyOrId(db, input.effectKey, input.receiptId);
    if (!existing) return null;
    assertEffectReplay(existing, input, request);
    return effectReplayResult(existing);
  });
  if (replay) return replay;

  withAttemptLeaseFence(db, { lease: input.attemptLease, now }, () => {
    const capability = readCapabilityRequired(db, input.capability.leaseId);
    assertCapabilityIdentity(
      capability,
      input.attemptLease,
      input.capability,
      input.policySnapshotHash,
      now,
      true,
    );
    assertCapabilityCoversRequest(capability, request);
  });

  const evaluated = await evaluateGuard(db, {
    registry: input.registry,
    context: {
      phase: 'effect.before-execute',
      effectKey: input.effectKey,
      effectKind: input.kind,
      requestDigest: request.requestDigest,
      requiredCapability: request.requiredCapability,
      scopeDigest: request.scopeDigest,
      ...(input.approvalGrantId === undefined ? {} : { approvalGrantId: input.approvalGrantId }),
    },
    attemptLease: input.attemptLease,
    ...(input.invocationId === undefined ? {} : { invocationId: input.invocationId }),
    idempotencyKey: effectGuardIdempotencyKey(input, request),
    payloadDigest: request.requestDigest,
    policySnapshotHash: input.policySnapshotHash,
    capability: input.capability,
    now,
  });

  if (evaluated.decision.decision === 'approval-required' && !input.approvalGrantId) {
    if (evaluated.kind !== 'approval-required') {
      throw new GuardEffectError('STATE_INVALID', 'approval decision did not produce an intent');
    }
    return evaluated;
  }
  return withAttemptLeaseFence(db, { lease: input.attemptLease, now }, () => {
    const raced = readEffectByKeyOrId(db, input.effectKey, input.receiptId);
    if (raced) {
      assertEffectReplay(raced, input, request);
      return effectReplayResult(raced);
    }

    const capability = readCapabilityRequired(db, input.capability.leaseId);
    assertCapabilityIdentity(
      capability,
      input.attemptLease,
      input.capability,
      input.policySnapshotHash,
      now,
      true,
    );
    assertCapabilityCoversRequest(capability, request);
    const decision = readGuardRequired(db, evaluated.decision.id);
    assertEffectGuardIdentity(decision, input, capability, request);

    let approval: ApprovalRow | null = null;
    if (decision.decision !== 'deny') {
      if (decision.decision === 'approval-required' && !input.approvalGrantId) {
        throw new GuardEffectError('APPROVAL_REQUIRED', 'effect requires an approval grant');
      }
      if (input.approvalGrantId) {
        approval = readApprovalRequired(db, input.approvalGrantId);
        assertApprovalForEffect(db, approval, input, decision, capability, request);
      } else if (capability.issuer.startsWith('approval:')) {
        throw new GuardEffectError(
          'APPROVAL_REQUIRED',
          'an approval-elevated capability requires its bound approval grant',
        );
      }
    }

    const status = decision.decision === 'deny' ? 'DENIED' : 'PREPARED';
    db.prepare(
      `INSERT INTO effect_receipts
         (id, run_id, node_run_id, attempt_id, invocation_id, effect_key,
          kind, status, request_digest, policy_snapshot_hash, lease_owner,
          lease_epoch, capability_lease_id, capability_lease_generation,
          guard_decision_id, approval_grant_id, parent_effect_id, prepared_at,
          completed_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.receiptId,
      input.attemptLease.runId,
      input.attemptLease.nodeRunId,
      input.attemptLease.attemptId,
      input.invocationId ?? null,
      input.effectKey,
      input.kind,
      status,
      request.requestDigest,
      input.policySnapshotHash,
      input.attemptLease.owner,
      input.attemptLease.epoch,
      input.capability.leaseId,
      input.capability.generation,
      decision.id,
      approval?.id ?? null,
      input.parentEffectId ?? null,
      now,
      status === 'DENIED' ? now : null,
      now,
    );
    const receipt = freezeEffect(readEffectRequired(db, input.receiptId));
    if (status === 'DENIED') return { kind: 'denied', decision: evaluated.decision, receipt };
    const dispatch = mintDispatchPermit(receipt, input.attemptLease, request);
    return { kind: 'prepared', receipt, dispatch };
  });
}

export interface ExternalEffectRequest {
  readonly specVersion: 'beaver.effect-request/v1';
  readonly receiptId: string;
  readonly effectKey: string;
  readonly kind: string;
  readonly requestDigest: string;
  readonly requiredCapability: string;
  readonly requestedScope: unknown;
  readonly scopeDigest: string;
  readonly payload: unknown;
}

export type ExternalEffectOutcome =
  | { readonly status: 'committed'; readonly externalId?: string; readonly resultDigest: string }
  | { readonly status: 'failed'; readonly resultDigest?: string; readonly reasonCode: string }
  | {
      readonly status: 'uncertain';
      readonly externalId?: string;
      readonly reasonCode: string;
    };

export type ExternalEffectSink = (request: ExternalEffectRequest) => unknown | Promise<unknown>;

export interface DispatchPreparedEffectInput {
  readonly dispatch: PreparedEffectDispatch;
  /** Fence/revalidation time immediately before the external call. */
  readonly now: string;
  /** Completion ledger time after the external call settles. */
  readonly completedAt: string;
}

export type DispatchEffectResult =
  | { readonly kind: 'committed'; readonly receipt: EffectReceiptRecord }
  | { readonly kind: 'failed'; readonly receipt: EffectReceiptRecord }
  | { readonly kind: 'uncertain'; readonly receipt: EffectReceiptRecord }
  | { readonly kind: 'denied'; readonly receipt: EffectReceiptRecord };

/**
 * Revalidate the complete receipt/guard/capability/grant chain under the
 * attempt fence, release the SQLite transaction, then invoke the async sink.
 */
export async function dispatchPreparedEffect(
  db: Db,
  input: DispatchPreparedEffectInput,
  sink: ExternalEffectSink,
): Promise<DispatchEffectResult> {
  const state = dispatchPermits.get(input.dispatch as object);
  if (!state || state.consumed) {
    throw new GuardEffectError(
      'DISPATCH_PERMIT_INVALID',
      'dispatch requires a fresh permit returned by prepareEffect',
    );
  }
  if (typeof sink !== 'function') {
    throw new GuardEffectError('INVALID_ARGUMENT', 'external effect sink must be a function');
  }
  const now = normalizeTimestamp(input.now, 'effect dispatch time');
  const completedAt = normalizeTimestamp(input.completedAt, 'effect completion time');
  if (completedAt < now) {
    throw new GuardEffectError('INVALID_ARGUMENT', 'completion time precedes dispatch time');
  }
  state.consumed = true;

  const dispatchReceipt = withAttemptLeaseFence(db, { lease: state.attemptLease, now }, () => {
    const receipt = readEffectRequired(db, state.receiptId);
    if (receipt.status !== 'PREPARED') {
      throw new GuardEffectError(
        'EFFECT_STATE_CONFLICT',
        `effect dispatch requires PREPARED, found ${receipt.status}`,
      );
    }
    assertReceiptAttemptFence(receipt, state.attemptLease);
    const authorization = validatePreparedAuthorization(
      db,
      receipt,
      state.attemptLease,
      state.request,
      now,
    );
    if (!authorization.ok) {
      db.prepare(
        `UPDATE effect_receipts
           SET status = 'DENIED', completed_at = ?, updated_at = ?,
               reconciliation_json = ?
           WHERE id = ? AND status = 'PREPARED'`,
      ).run(now, now, canonicalJson({ reasonCode: authorization.reasonCode }), receipt.id);
      return { denied: freezeEffect(readEffectRequired(db, receipt.id)) } as const;
    }
    return { receipt: freezeEffect(receipt) } as const;
  });
  if ('denied' in dispatchReceipt) return { kind: 'denied', receipt: dispatchReceipt.denied };

  let normalized: NormalizedExternalOutcome;
  try {
    const raw = await sink(state.request);
    normalized = normalizeExternalOutcome(raw);
  } catch {
    normalized = {
      status: 'UNCERTAIN',
      externalId: null,
      resultDigest: null,
      reconciliation: { source: 'external-callback', outcome: 'threw' },
      uncertaintyReason: 'external-callback-threw',
    };
  }

  return withAttemptLeaseFence(db, { lease: state.attemptLease, now: completedAt }, () => {
    const result = db
      .prepare(
        `UPDATE effect_receipts
           SET status = ?, external_id = ?, result_digest = ?,
               reconciliation_json = ?, uncertainty_reason = ?,
               completed_at = ?, updated_at = ?
           WHERE id = ? AND status = 'PREPARED'
             AND lease_owner = ? AND lease_epoch = ?
           RETURNING *`,
      )
      .get(
        normalized.status,
        normalized.externalId,
        normalized.resultDigest,
        canonicalJson(normalized.reconciliation),
        normalized.uncertaintyReason,
        completedAt,
        completedAt,
        state.receiptId,
        state.attemptLease.owner,
        state.attemptLease.epoch,
      ) as EffectRow | undefined;
    if (!result) {
      throw new GuardEffectError(
        'EFFECT_STATE_CONFLICT',
        'effect receipt changed after external execution',
      );
    }
    const receipt = freezeEffect(result);
    if (receipt.status === 'COMMITTED') return { kind: 'committed', receipt };
    if (receipt.status === 'FAILED') return { kind: 'failed', receipt };
    return { kind: 'uncertain', receipt };
  });
}

export type GuardEffectErrorCode =
  | 'INVALID_ARGUMENT'
  | 'IDENTITY_MISMATCH'
  | 'IDEMPOTENCY_CONFLICT'
  | 'CAPABILITY_INACTIVE'
  | 'CAPABILITY_EXPANSION_DENIED'
  | 'CAPABILITY_SCOPE_DENIED'
  | 'REQUEST_DIGEST_MISMATCH'
  | 'APPROVAL_REQUIRED'
  | 'APPROVAL_INVALID'
  | 'DISPATCH_PERMIT_INVALID'
  | 'EFFECT_STATE_CONFLICT'
  | 'STATE_INVALID';

export class GuardEffectError extends Error {
  override readonly name = 'GuardEffectError';

  constructor(
    readonly code: GuardEffectErrorCode,
    message: string,
  ) {
    super(message);
  }
}

interface CapabilityRow {
  readonly id: string;
  readonly run_id: string;
  readonly node_run_id: string;
  readonly attempt_id: string;
  readonly generation: number;
  readonly epoch: number;
  readonly status: 'ACTIVE' | 'REVOKED' | 'EXPIRED';
  readonly capabilities_json: string;
  readonly scope_json: string;
  readonly policy_snapshot_hash: string;
  readonly issuer: string;
  readonly issued_at: string;
  readonly expires_at: string;
  readonly revoked_at: string | null;
  readonly revoke_reason: string | null;
}

interface GuardRow {
  readonly id: string;
  readonly run_id: string;
  readonly node_run_id: string | null;
  readonly attempt_id: string | null;
  readonly invocation_id: string | null;
  readonly phase: GuardPhase;
  readonly decision: GuardDisposition;
  readonly idempotency_key: string;
  readonly payload_digest: string;
  readonly policy_snapshot_hash: string;
  readonly capability_lease_id: string | null;
  readonly capability_lease_generation: number | null;
  readonly approval_grant_id: string | null;
  readonly reason_code: string;
  readonly detail_json: string | null;
  readonly created_at: string;
}

interface ApprovalRow {
  readonly id: string;
  readonly checkpoint_id: string;
  readonly guard_decision_id: string | null;
  readonly capability_lease_id: string | null;
  readonly capability_lease_generation: number;
  readonly payload_digest: string;
  readonly policy_snapshot_hash: string;
  readonly allowed_response: string;
  readonly actor_json: string;
  readonly granted_at: string;
  readonly revoked_at: string | null;
}

interface CheckpointApprovalRow {
  readonly id: string;
  readonly run_id: string;
  readonly kind: string;
  readonly status: string;
  readonly prompt: string;
  readonly response: string | null;
  readonly runtime_schema_version: string | null;
  readonly lifecycle_state: string | null;
  readonly owner_kind: string | null;
  readonly owner_id: string | null;
  readonly node_run_id: string | null;
  readonly effect_id: string | null;
  readonly generation: number | null;
  readonly payload_digest: string | null;
  readonly allowed_responses_json: string | null;
  readonly actor_json: string | null;
  readonly decision_json: string | null;
  readonly approved_snapshot_hash: string | null;
  readonly approval_grant_id: string | null;
}

interface EffectRow {
  readonly id: string;
  readonly run_id: string;
  readonly node_run_id: string;
  readonly attempt_id: string;
  readonly invocation_id: string | null;
  readonly effect_key: string;
  readonly kind: string;
  readonly status: EffectReceiptRecord['status'];
  readonly request_digest: string;
  readonly policy_snapshot_hash: string;
  readonly lease_owner: string;
  readonly lease_epoch: number;
  readonly capability_lease_id: string | null;
  readonly capability_lease_generation: number | null;
  readonly guard_decision_id: string | null;
  readonly approval_grant_id: string | null;
  readonly external_id: string | null;
  readonly result_digest: string | null;
  readonly reconciliation_json: string | null;
  readonly uncertainty_reason: string | null;
  readonly parent_effect_id: string | null;
  readonly prepared_at: string;
  readonly completed_at: string | null;
  readonly updated_at: string;
}

interface RegistryAggregate {
  readonly decision: GuardDisposition;
  readonly reasonCode: string;
  readonly traces: readonly PolicyTrace[];
  readonly approval?: GuardApprovalMetadata;
}

interface NormalizedExternalOutcome {
  readonly status: 'COMMITTED' | 'FAILED' | 'UNCERTAIN';
  readonly externalId: string | null;
  readonly resultDigest: string | null;
  readonly reconciliation: unknown;
  readonly uncertaintyReason: string | null;
}

async function evaluateRegistry(
  registry: GuardRegistry,
  context: GuardContext,
): Promise<RegistryAggregate> {
  const policies = registry.policies.filter((policy) => policy.phases.includes(context.phase));
  if (policies.length === 0) {
    return {
      decision: 'deny',
      reasonCode: 'guard.no-policy',
      traces: [{ policyId: '<registry>', decision: 'deny', reasonCode: 'guard.no-policy' }],
    };
  }

  const traces: PolicyTrace[] = [];
  for (const policy of policies) {
    let raw: unknown;
    try {
      raw = await callWithTimeout(() => policy.evaluate(context), registry.timeoutMs);
    } catch (error) {
      const timedOut = error === GUARD_TIMEOUT;
      const trace = {
        policyId: policy.id,
        decision: 'deny',
        reasonCode: timedOut ? 'guard.timeout' : 'guard.exception',
      } as const;
      traces.push(trace);
      return { decision: 'deny', reasonCode: trace.reasonCode, traces };
    }
    const parsed = parsePolicyResult(raw, context.phase);
    if (!parsed) {
      const trace = {
        policyId: policy.id,
        decision: 'deny',
        reasonCode: 'guard.malformed',
      } as const;
      traces.push(trace);
      return { decision: 'deny', reasonCode: trace.reasonCode, traces };
    }
    if (context.phase === 'run.preflight' && parsed.decision === 'approval-required') {
      const trace = {
        policyId: policy.id,
        decision: 'deny',
        reasonCode: 'guard.preflight-approval-invalid',
      } as const;
      traces.push(trace);
      return { decision: 'deny', reasonCode: trace.reasonCode, traces };
    }
    const trace: PolicyTrace =
      parsed.decision === 'approval-required'
        ? {
            policyId: policy.id,
            decision: parsed.decision,
            reasonCode: parsed.reasonCode,
            approval: {
              checkpointKind: parsed.checkpointKind,
              message: parsed.message,
              allowedResponses: parsed.allowedResponses,
            },
            ...(parsed.detail === undefined ? {} : { detail: parsed.detail }),
          }
        : { policyId: policy.id, ...parsed };
    traces.push(trace);
    if (parsed.decision === 'deny') {
      return { decision: 'deny', reasonCode: parsed.reasonCode, traces };
    }
  }

  const approvals = traces.filter(
    (trace): trace is PolicyTrace & { readonly approval: GuardApprovalMetadata } =>
      trace.decision === 'approval-required' && trace.approval !== undefined,
  );
  if (approvals.length > 0) {
    const first = approvals[0]!;
    if (
      approvals.some((trace) => canonicalJson(trace.approval) !== canonicalJson(first.approval))
    ) {
      return {
        decision: 'deny',
        reasonCode: 'guard.approval-metadata-conflict',
        traces,
      };
    }
    return {
      decision: 'approval-required',
      reasonCode: first.reasonCode,
      traces,
      approval: first.approval,
    };
  }
  return { decision: 'allow', reasonCode: 'guard.all-allow', traces };
}

const GUARD_TIMEOUT = Symbol('guard-timeout');

async function callWithTimeout(work: () => unknown | Promise<unknown>, timeoutMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(work),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(GUARD_TIMEOUT), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function parsePolicyResult(value: unknown, phase: GuardPhase): GuardPolicyResult | null {
  if (!isPlainRecord(value)) return null;
  const keys = Object.keys(value);
  if (
    value.decision !== 'allow' &&
    value.decision !== 'deny' &&
    value.decision !== 'approval-required'
  ) {
    return null;
  }
  if (typeof value.reasonCode !== 'string' || value.reasonCode.trim().length === 0) return null;
  let detail: unknown;
  if ('detail' in value) {
    try {
      detail = JSON.parse(canonicalJson(value.detail)) as unknown;
    } catch {
      return null;
    }
  }
  if (value.decision !== 'approval-required') {
    if (keys.some((key) => key !== 'decision' && key !== 'reasonCode' && key !== 'detail')) {
      return null;
    }
    return deepFreeze({
      decision: value.decision,
      reasonCode: value.reasonCode,
      ...('detail' in value ? { detail } : {}),
    });
  }
  if (
    keys.some(
      (key) =>
        key !== 'decision' &&
        key !== 'reasonCode' &&
        key !== 'message' &&
        key !== 'checkpointKind' &&
        key !== 'allowedResponses' &&
        key !== 'detail',
    ) ||
    typeof value.message !== 'string' ||
    value.message.trim().length === 0 ||
    !isApprovalCheckpointKindForPhase(value.checkpointKind, phase) ||
    !isExactApprovalResponses(value.allowedResponses)
  ) {
    return null;
  }
  return deepFreeze({
    decision: value.decision,
    reasonCode: value.reasonCode,
    checkpointKind: value.checkpointKind,
    message: value.message,
    allowedResponses: ['approve', 'reject'] as const,
    ...('detail' in value ? { detail } : {}),
  });
}

function guardEvaluationFromRow(row: GuardRow): GuardEvaluation {
  const decision = freezeGuard(row);
  if (decision.decision !== 'approval-required') return { kind: 'decision', decision };
  if (!decision.capability) {
    throw new GuardEffectError(
      'STATE_INVALID',
      'approval-required guard decision has no capability identity',
    );
  }
  return {
    kind: 'approval-required',
    decision,
    intent: approvalIntent(decision, approvalMetadataFromDecision(decision)),
  };
}

function approvalIntent(
  decision: GuardDecisionRecord,
  approval: GuardApprovalMetadata,
): ApprovalIntent {
  if (!decision.capability) {
    throw new GuardEffectError('STATE_INVALID', 'approval intent requires a capability lease');
  }
  const base = {
    kind: 'approval-intent' as const,
    runId: decision.runId,
    nodeRunId: decision.nodeRunId,
    attemptId: decision.attemptId,
    guardDecisionId: decision.id,
    capability: decision.capability,
    payloadDigest: decision.payloadDigest,
    policySnapshotHash: decision.policySnapshotHash,
    checkpointKind: approval.checkpointKind,
    message: approval.message,
    allowedResponses: approval.allowedResponses,
  };
  return deepFreeze({
    ...base,
    approvalSnapshotHash: sha256Id(canonicalJson(base)),
  });
}

function approvalMetadataFromDecision(decision: GuardDecisionRecord): GuardApprovalMetadata {
  if (!isPlainRecord(decision.detail) || !isPlainRecord(decision.detail.approval)) {
    throw new GuardEffectError('STATE_INVALID', 'approval decision is missing checkpoint metadata');
  }
  const approval = decision.detail.approval;
  if (
    !isApprovalCheckpointKindForPhase(approval.checkpointKind, decision.phase) ||
    typeof approval.message !== 'string' ||
    approval.message.trim().length === 0 ||
    !isExactApprovalResponses(approval.allowedResponses)
  ) {
    throw new GuardEffectError('STATE_INVALID', 'approval decision metadata is malformed');
  }
  return deepFreeze({
    checkpointKind: approval.checkpointKind,
    message: approval.message,
    allowedResponses: ['approve', 'reject'] as const,
  });
}

function assertCheckpointApprovalEvidence(
  checkpoint: CheckpointApprovalRow,
  intent: ApprovalIntent,
  expectedGrantId: string,
): void {
  if (
    checkpoint.run_id !== intent.runId ||
    checkpoint.kind !== intent.checkpointKind ||
    checkpoint.prompt !== intent.message ||
    checkpoint.runtime_schema_version !== 'beaver.runtime/v1' ||
    checkpoint.status !== 'answered' ||
    checkpoint.lifecycle_state !== 'DECIDED' ||
    checkpoint.owner_kind !== 'node' ||
    checkpoint.owner_id !== intent.nodeRunId ||
    checkpoint.node_run_id !== intent.nodeRunId ||
    checkpoint.effect_id !== null ||
    checkpoint.generation === null ||
    !Number.isSafeInteger(checkpoint.generation) ||
    checkpoint.generation < 0 ||
    checkpoint.payload_digest !== intent.approvalSnapshotHash ||
    checkpoint.approved_snapshot_hash !== intent.approvalSnapshotHash ||
    checkpoint.response !== 'approve' ||
    checkpoint.actor_json === null ||
    checkpoint.decision_json === null ||
    checkpoint.allowed_responses_json === null ||
    (checkpoint.approval_grant_id !== null && checkpoint.approval_grant_id !== expectedGrantId)
  ) {
    throw new GuardEffectError(
      'APPROVAL_INVALID',
      'checkpoint is not the exact decided approval for this intent',
    );
  }

  const decision = parseJson(checkpoint.decision_json);
  if (
    !isPlainRecord(decision) ||
    Object.keys(decision).length !== 2 ||
    decision.kind !== 'selection' ||
    decision.value !== 'approve'
  ) {
    throw new GuardEffectError('APPROVAL_INVALID', 'checkpoint decision is not an approval');
  }
  const allowed = parseJson(checkpoint.allowed_responses_json);
  if (
    !isPlainRecord(allowed) ||
    allowed.schemaVersion !== 'beaver.checkpoint-response/v1' ||
    allowed.kind !== 'selection-or-comment' ||
    !isExactApprovalResponses(allowed.values)
  ) {
    throw new GuardEffectError('APPROVAL_INVALID', 'checkpoint response contract changed');
  }
  try {
    parseTrustedCheckpointActor(parseJson(checkpoint.actor_json));
  } catch {
    throw new GuardEffectError('APPROVAL_INVALID', 'checkpoint actor attestation is malformed');
  }
}

function validatePreparedAuthorization(
  db: Db,
  receipt: EffectRow,
  attemptLease: AttemptLease,
  request: ExternalEffectRequest,
  now: string,
): { readonly ok: true } | { readonly ok: false; readonly reasonCode: string } {
  if (!externalRequestMatchesReceipt(request, receipt)) {
    return { ok: false, reasonCode: 'effect.request-digest-mismatch' };
  }
  if (
    receipt.capability_lease_id === null ||
    receipt.capability_lease_generation === null ||
    receipt.guard_decision_id === null
  ) {
    return { ok: false, reasonCode: 'effect.identity-missing' };
  }
  const capability = readCapabilityById(db, receipt.capability_lease_id);
  if (
    !capability ||
    capability.status !== 'ACTIVE' ||
    capability.expires_at <= now ||
    capability.generation !== receipt.capability_lease_generation ||
    capability.epoch !== attemptLease.epoch ||
    capability.run_id !== receipt.run_id ||
    capability.node_run_id !== receipt.node_run_id ||
    capability.attempt_id !== receipt.attempt_id ||
    capability.policy_snapshot_hash !== receipt.policy_snapshot_hash
  ) {
    return { ok: false, reasonCode: 'effect.capability-invalid' };
  }
  try {
    assertCapabilityCoversRequest(capability, request);
  } catch {
    return { ok: false, reasonCode: 'effect.capability-scope-denied' };
  }
  const decision = readGuardById(db, receipt.guard_decision_id);
  if (
    !decision ||
    decision.phase !== 'effect.before-execute' ||
    decision.run_id !== receipt.run_id ||
    decision.node_run_id !== receipt.node_run_id ||
    decision.attempt_id !== receipt.attempt_id ||
    decision.payload_digest !== receipt.request_digest ||
    decision.policy_snapshot_hash !== receipt.policy_snapshot_hash ||
    decision.capability_lease_id !== capability.id ||
    decision.capability_lease_generation !== capability.generation ||
    decision.decision === 'deny' ||
    guardDecisionContextDigest(decision) !==
      guardContextDigest(effectGuardContextFromRequest(request, receipt.approval_grant_id))
  ) {
    return { ok: false, reasonCode: 'effect.guard-invalid' };
  }
  if (decision.decision === 'approval-required' || receipt.approval_grant_id !== null) {
    if (receipt.approval_grant_id === null) {
      return { ok: false, reasonCode: 'effect.approval-missing' };
    }
    const approval = readApprovalById(db, receipt.approval_grant_id);
    const approvingDecision =
      approval?.guard_decision_id === null || approval?.guard_decision_id === undefined
        ? undefined
        : readGuardById(db, approval.guard_decision_id);
    if (
      !approval ||
      !approvingDecision ||
      approval.revoked_at !== null ||
      approval.capability_lease_id !== capability.id ||
      approval.capability_lease_generation !== capability.generation ||
      approval.payload_digest !== receipt.request_digest ||
      approval.policy_snapshot_hash !== receipt.policy_snapshot_hash ||
      approval.allowed_response !== 'approve' ||
      approvingDecision.decision !== 'approval-required' ||
      approvingDecision.run_id !== receipt.run_id ||
      approvingDecision.node_run_id !== receipt.node_run_id ||
      approvingDecision.attempt_id !== receipt.attempt_id ||
      approvingDecision.payload_digest !== receipt.request_digest ||
      approvingDecision.policy_snapshot_hash !== receipt.policy_snapshot_hash ||
      approvingDecision.capability_lease_generation !== capability.generation - 1 ||
      approvingDecision.approval_grant_id !== approval.id
    ) {
      return { ok: false, reasonCode: 'effect.approval-invalid' };
    }
  } else if (capability.issuer.startsWith('approval:')) {
    return { ok: false, reasonCode: 'effect.approval-missing' };
  }
  return { ok: true };
}

function normalizeExternalOutcome(value: unknown): NormalizedExternalOutcome {
  if (!isPlainRecord(value) || typeof value.status !== 'string') {
    return uncertainMalformed();
  }
  if (value.status === 'committed') {
    if (
      typeof value.resultDigest !== 'string' ||
      value.resultDigest.trim().length === 0 ||
      (value.externalId !== undefined &&
        (typeof value.externalId !== 'string' || value.externalId.trim().length === 0))
    ) {
      return uncertainMalformed();
    }
    return {
      status: 'COMMITTED',
      externalId: typeof value.externalId === 'string' ? value.externalId : null,
      resultDigest: value.resultDigest,
      reconciliation: { source: 'external-callback', outcome: 'committed' },
      uncertaintyReason: null,
    };
  }
  if (value.status === 'failed') {
    if (
      typeof value.reasonCode !== 'string' ||
      value.reasonCode.trim().length === 0 ||
      (value.resultDigest !== undefined &&
        (typeof value.resultDigest !== 'string' || value.resultDigest.trim().length === 0))
    ) {
      return uncertainMalformed();
    }
    return {
      status: 'FAILED',
      externalId: null,
      resultDigest: typeof value.resultDigest === 'string' ? value.resultDigest : null,
      reconciliation: {
        source: 'external-callback',
        outcome: 'failed',
        reasonCode: value.reasonCode,
      },
      uncertaintyReason: null,
    };
  }
  if (value.status === 'uncertain') {
    if (
      typeof value.reasonCode !== 'string' ||
      value.reasonCode.trim().length === 0 ||
      (value.externalId !== undefined &&
        (typeof value.externalId !== 'string' || value.externalId.trim().length === 0))
    ) {
      return uncertainMalformed();
    }
    return {
      status: 'UNCERTAIN',
      externalId: typeof value.externalId === 'string' ? value.externalId : null,
      resultDigest: null,
      reconciliation: {
        source: 'external-callback',
        outcome: 'uncertain',
        reasonCode: value.reasonCode,
      },
      uncertaintyReason: value.reasonCode,
    };
  }
  return uncertainMalformed();
}

function uncertainMalformed(): NormalizedExternalOutcome {
  return {
    status: 'UNCERTAIN',
    externalId: null,
    resultDigest: null,
    reconciliation: { source: 'external-callback', outcome: 'malformed' },
    uncertaintyReason: 'external-result-malformed',
  };
}

interface EffectRequestBodyV1 {
  readonly specVersion: 'beaver.effect-request/v1';
  readonly effectKey: string;
  readonly kind: string;
  readonly requiredCapability: string;
  readonly requestedScope: unknown;
  readonly payload: unknown;
}

function normalizeEffectRequest(input: PrepareEffectInput): ExternalEffectRequest {
  const keys = Object.keys(input.request);
  if (
    keys.length !== 3 ||
    !keys.includes('requiredCapability') ||
    !keys.includes('requestedScope') ||
    !keys.includes('payload')
  ) {
    throw new GuardEffectError(
      'INVALID_ARGUMENT',
      'effect request must contain only requiredCapability, requestedScope, and payload',
    );
  }
  assertNonEmpty(input.request.requiredCapability, 'effect required capability');
  const requestedScope = normalizeJsonValue(input.request.requestedScope, 'effect requested scope');
  if (!isPlainRecord(requestedScope)) {
    throw new GuardEffectError('INVALID_ARGUMENT', 'effect requested scope must be a JSON object');
  }
  const payload = normalizeJsonValue(input.request.payload, 'effect payload');
  const body: EffectRequestBodyV1 = deepFreeze({
    specVersion: 'beaver.effect-request/v1',
    effectKey: input.effectKey,
    kind: input.kind,
    requiredCapability: input.request.requiredCapability,
    requestedScope,
    payload,
  });
  const scopeDigest = sha256Id(canonicalJson(requestedScope));
  const requestDigest = sha256Id(canonicalJson(body));
  return deepFreeze({
    ...body,
    receiptId: input.receiptId,
    requestDigest,
    scopeDigest,
  });
}

function normalizeJsonValue(value: unknown, field: string): unknown {
  try {
    return deepFreeze(JSON.parse(canonicalJson(value)) as unknown);
  } catch {
    throw new GuardEffectError('INVALID_ARGUMENT', `${field} must be canonical JSON`);
  }
}

function requestBody(request: ExternalEffectRequest): EffectRequestBodyV1 {
  return {
    specVersion: request.specVersion,
    effectKey: request.effectKey,
    kind: request.kind,
    requiredCapability: request.requiredCapability,
    requestedScope: request.requestedScope,
    payload: request.payload,
  };
}

function externalRequestMatchesReceipt(
  request: ExternalEffectRequest,
  receipt: EffectRow,
): boolean {
  try {
    return (
      request.specVersion === 'beaver.effect-request/v1' &&
      request.receiptId === receipt.id &&
      request.effectKey === receipt.effect_key &&
      request.kind === receipt.kind &&
      request.scopeDigest === sha256Id(canonicalJson(request.requestedScope)) &&
      request.requestDigest === sha256Id(canonicalJson(requestBody(request))) &&
      request.requestDigest === receipt.request_digest
    );
  } catch {
    return false;
  }
}

function effectGuardContextFromRequest(
  request: ExternalEffectRequest,
  approvalGrantId: string | null,
): EffectBeforeExecuteGuardContext {
  return {
    phase: 'effect.before-execute',
    effectKey: request.effectKey,
    effectKind: request.kind,
    requestDigest: request.requestDigest,
    requiredCapability: request.requiredCapability,
    scopeDigest: request.scopeDigest,
    ...(approvalGrantId === null ? {} : { approvalGrantId }),
  };
}

function effectGuardIdempotencyKey(
  input: PrepareEffectInput,
  request: ExternalEffectRequest,
): string {
  return `effect-guard:${sha256Id(
    canonicalJson({
      receiptId: input.receiptId,
      effectKey: input.effectKey,
      requestDigest: request.requestDigest,
      capabilityLeaseId: input.capability.leaseId,
      capabilityLeaseGeneration: input.capability.generation,
      approvalGrantId: input.approvalGrantId ?? null,
    }),
  )}`;
}

function assertCapabilityCoversRequest(
  capability: CapabilityRow,
  request: ExternalEffectRequest,
): void {
  const capabilities = parseJson(capability.capabilities_json);
  if (
    !Array.isArray(capabilities) ||
    capabilities.some((value) => typeof value !== 'string') ||
    !capabilities.includes(request.requiredCapability)
  ) {
    throw new GuardEffectError(
      'CAPABILITY_SCOPE_DENIED',
      `capability '${request.requiredCapability}' is not leased`,
    );
  }
  const grantedScope = parseJson(capability.scope_json);
  if (!isRecursiveScopeSubset(request.requestedScope, grantedScope)) {
    throw new GuardEffectError(
      'CAPABILITY_SCOPE_DENIED',
      'requested effect scope exceeds the capability lease scope',
    );
  }
}

function isRecursiveScopeSubset(requested: unknown, granted: unknown): boolean {
  if (Array.isArray(requested)) {
    if (!Array.isArray(granted)) return false;
    return requested.every((item) =>
      granted.some((candidate) => isRecursiveScopeSubset(item, candidate)),
    );
  }
  if (isPlainRecord(requested)) {
    if (!isPlainRecord(granted)) return false;
    return Object.entries(requested).every(
      ([key, value]) =>
        Object.prototype.hasOwnProperty.call(granted, key) &&
        isRecursiveScopeSubset(value, granted[key]),
    );
  }
  return Object.is(requested, granted);
}

function mintDispatchPermit(
  receipt: EffectReceiptRecord,
  attemptLease: AttemptLease,
  request: ExternalEffectRequest,
): PreparedEffectDispatch {
  const dispatch = deepFreeze({ kind: 'prepared-effect-dispatch' as const, receipt });
  dispatchPermits.set(dispatch, {
    receiptId: receipt.id,
    attemptLease,
    request,
    consumed: false,
  });
  return dispatch;
}

function effectReplayResult(row: EffectRow): PrepareEffectResult {
  const receipt = freezeEffect(row);
  if (receipt.status === 'PREPARED' || receipt.status === 'UNCERTAIN') {
    return { kind: 'reconciliation-required', receipt };
  }
  return { kind: 'replayed', receipt };
}

function assertPrepareEffectInput(input: PrepareEffectInput): void {
  assertNonEmpty(input.receiptId, 'effect receipt id');
  assertNonEmpty(input.effectKey, 'effect key');
  assertNonEmpty(input.kind, 'effect kind');
  assertNonEmpty(input.policySnapshotHash, 'policy snapshot hash');
  assertCapabilityRef(input.capability);
  if (!isPlainRecord(input.request)) {
    throw new GuardEffectError('INVALID_ARGUMENT', 'effect request must be an object');
  }
}

function assertGuardInput<P extends GuardPhase>(input: EvaluateGuardInput<P>): void {
  if (!(input.registry instanceof GuardRegistry)) {
    throw new GuardEffectError('INVALID_ARGUMENT', 'guard registry is invalid');
  }
  if (!isGuardPhase(input.context.phase)) {
    throw new GuardEffectError('INVALID_ARGUMENT', 'guard context phase is invalid');
  }
  validateGuardContext(input.context);
  assertNonEmpty(input.idempotencyKey, 'guard idempotency key');
  assertNonEmpty(input.payloadDigest, 'guard payload digest');
  assertNonEmpty(input.policySnapshotHash, 'guard policy snapshot hash');
  if (input.invocationId !== undefined) assertNonEmpty(input.invocationId, 'invocation id');
  if (input.context.phase === 'node.before-invoke') {
    const nodeContext = input.context as NodeBeforeInvokeGuardContext;
    if (nodeContext.invocationId !== undefined && nodeContext.invocationId !== input.invocationId) {
      throw new GuardEffectError(
        'IDENTITY_MISMATCH',
        'node guard context invocation differs from ledger invocation',
      );
    }
  }
  if (input.capability) assertCapabilityRef(input.capability);
  if (input.context.phase === 'effect.before-execute') {
    const effectContext = input.context as EffectBeforeExecuteGuardContext;
    if (!input.capability) {
      throw new GuardEffectError(
        'INVALID_ARGUMENT',
        'effect.before-execute requires a capability lease',
      );
    }
    if (effectContext.requestDigest !== input.payloadDigest) {
      throw new GuardEffectError(
        'IDENTITY_MISMATCH',
        'effect context request digest differs from guard payload digest',
      );
    }
  }
}

function normalizeGuardContext(context: GuardContext): GuardContext {
  // Policies receive a scheduler-owned frozen copy. They cannot mutate caller
  // input and change the phase or request identity while evaluation is pending.
  return deepFreeze(JSON.parse(canonicalJson(context)) as GuardContext);
}

function validateGuardContext(context: GuardContext): void {
  switch (context.phase) {
    case 'run.preflight':
      assertExactKeys(context, ['phase', 'workflowVersionId', 'irHash'], 'run.preflight context');
      assertNonEmpty(context.workflowVersionId, 'workflow version id');
      assertNonEmpty(context.irHash, 'workflow IR hash');
      return;
    case 'route.before-approval':
      assertExactKeys(
        context,
        ['phase', 'routeSetId', 'requestedProfileId'],
        'route.before-approval context',
      );
      assertNonEmpty(context.routeSetId, 'route set id');
      assertNonEmpty(context.requestedProfileId, 'requested profile id');
      return;
    case 'node.before-invoke':
      assertExactKeys(
        context,
        ['phase', 'nodeKey', ...(context.invocationId === undefined ? [] : ['invocationId'])],
        'node.before-invoke context',
      );
      assertNonEmpty(context.nodeKey, 'node key');
      if (context.invocationId !== undefined) {
        assertNonEmpty(context.invocationId, 'context invocation id');
      }
      return;
    case 'effect.before-execute':
      assertExactKeys(
        context,
        [
          'phase',
          'effectKey',
          'effectKind',
          'requestDigest',
          'requiredCapability',
          'scopeDigest',
          ...(context.approvalGrantId === undefined ? [] : ['approvalGrantId']),
        ],
        'effect.before-execute context',
      );
      assertNonEmpty(context.effectKey, 'effect context key');
      assertNonEmpty(context.effectKind, 'effect context kind');
      assertNonEmpty(context.requestDigest, 'effect context request digest');
      assertNonEmpty(context.requiredCapability, 'effect required capability');
      assertNonEmpty(context.scopeDigest, 'effect scope digest');
      if (context.approvalGrantId !== undefined) {
        assertNonEmpty(context.approvalGrantId, 'effect approval grant id');
      }
      return;
  }
}

function assertGuardReplay<P extends GuardPhase>(
  row: GuardRow,
  input: EvaluateGuardInput<P>,
  phase: GuardPhase,
): void {
  const detail = parseJson(row.detail_json);
  const epoch = isPlainRecord(detail) ? detail.attemptLeaseEpoch : undefined;
  const contextDigest = guardDecisionContextDigest(row);
  if (
    row.run_id !== input.attemptLease.runId ||
    row.node_run_id !== input.attemptLease.nodeRunId ||
    row.attempt_id !== input.attemptLease.attemptId ||
    row.invocation_id !== (input.invocationId ?? null) ||
    row.phase !== phase ||
    row.payload_digest !== input.payloadDigest ||
    row.policy_snapshot_hash !== input.policySnapshotHash ||
    row.capability_lease_id !== (input.capability?.leaseId ?? null) ||
    row.capability_lease_generation !== (input.capability?.generation ?? null) ||
    epoch !== input.attemptLease.epoch ||
    contextDigest !== guardContextDigest(input.context)
  ) {
    throw new GuardEffectError(
      'IDEMPOTENCY_CONFLICT',
      'guard idempotency key is already bound to different identity',
    );
  }
}

function assertEffectReplay(
  row: EffectRow,
  input: PrepareEffectInput,
  request: ExternalEffectRequest,
): void {
  if (
    row.id !== input.receiptId ||
    row.run_id !== input.attemptLease.runId ||
    row.node_run_id !== input.attemptLease.nodeRunId ||
    row.attempt_id !== input.attemptLease.attemptId ||
    row.invocation_id !== (input.invocationId ?? null) ||
    row.effect_key !== input.effectKey ||
    row.kind !== input.kind ||
    row.request_digest !== request.requestDigest ||
    row.policy_snapshot_hash !== input.policySnapshotHash ||
    row.capability_lease_id !== input.capability.leaseId ||
    row.capability_lease_generation !== input.capability.generation ||
    row.approval_grant_id !== (input.approvalGrantId ?? null) ||
    row.parent_effect_id !== (input.parentEffectId ?? null)
  ) {
    throw new GuardEffectError(
      'IDEMPOTENCY_CONFLICT',
      'effect key or receipt id is already bound to another request',
    );
  }
}

function assertEffectGuardIdentity(
  decision: GuardRow,
  input: PrepareEffectInput,
  capability: CapabilityRow,
  request: ExternalEffectRequest,
): void {
  if (
    decision.phase !== 'effect.before-execute' ||
    decision.run_id !== input.attemptLease.runId ||
    decision.node_run_id !== input.attemptLease.nodeRunId ||
    decision.attempt_id !== input.attemptLease.attemptId ||
    decision.invocation_id !== (input.invocationId ?? null) ||
    decision.payload_digest !== request.requestDigest ||
    decision.policy_snapshot_hash !== input.policySnapshotHash ||
    decision.capability_lease_id !== capability.id ||
    decision.capability_lease_generation !== capability.generation ||
    guardDecisionContextDigest(decision) !==
      guardContextDigest(effectGuardContextFromRequest(request, input.approvalGrantId ?? null))
  ) {
    throw new GuardEffectError('IDENTITY_MISMATCH', 'effect guard identity does not match receipt');
  }
}

function assertApprovalForEffect(
  db: Db,
  approval: ApprovalRow,
  input: PrepareEffectInput,
  decision: GuardRow,
  capability: CapabilityRow,
  request: ExternalEffectRequest,
): void {
  const approvingDecision =
    approval.guard_decision_id === null ? undefined : readGuardById(db, approval.guard_decision_id);
  if (
    approval.revoked_at !== null ||
    !approvingDecision ||
    approval.capability_lease_id !== capability.id ||
    approval.capability_lease_generation !== capability.generation ||
    approval.payload_digest !== request.requestDigest ||
    approval.policy_snapshot_hash !== input.policySnapshotHash ||
    approval.allowed_response !== 'approve' ||
    decision.decision === 'deny' ||
    approvingDecision.decision !== 'approval-required' ||
    approvingDecision.run_id !== input.attemptLease.runId ||
    approvingDecision.node_run_id !== input.attemptLease.nodeRunId ||
    approvingDecision.attempt_id !== input.attemptLease.attemptId ||
    approvingDecision.payload_digest !== request.requestDigest ||
    approvingDecision.policy_snapshot_hash !== input.policySnapshotHash ||
    approvingDecision.capability_lease_generation !== capability.generation - 1 ||
    approvingDecision.approval_grant_id !== approval.id
  ) {
    throw new GuardEffectError('APPROVAL_INVALID', 'approval grant does not match effect identity');
  }
}

function assertIntentMatchesDecision(
  intent: ApprovalIntent,
  decision: GuardRow,
  attemptLease: AttemptLease,
): void {
  const frozenDecision = freezeGuard(decision);
  const expected = approvalIntent(frozenDecision, approvalMetadataFromDecision(frozenDecision));
  if (
    intent.kind !== 'approval-intent' ||
    intent.runId !== attemptLease.runId ||
    intent.nodeRunId !== attemptLease.nodeRunId ||
    intent.attemptId !== attemptLease.attemptId ||
    decision.decision !== 'approval-required' ||
    decision.run_id !== intent.runId ||
    decision.node_run_id !== intent.nodeRunId ||
    decision.attempt_id !== intent.attemptId ||
    decision.capability_lease_id !== intent.capability.leaseId ||
    decision.capability_lease_generation !== intent.capability.generation ||
    decision.payload_digest !== intent.payloadDigest ||
    decision.policy_snapshot_hash !== intent.policySnapshotHash ||
    intent.checkpointKind !== expected.checkpointKind ||
    intent.message !== expected.message ||
    canonicalJson(intent.allowedResponses) !== canonicalJson(expected.allowedResponses) ||
    expected.approvalSnapshotHash !== intent.approvalSnapshotHash
  ) {
    throw new GuardEffectError('APPROVAL_INVALID', 'approval intent does not match guard decision');
  }
}

function assertApprovalReplay(
  row: ApprovalRow,
  input: MaterializeApprovalGrantInput,
  checkpoint: CheckpointApprovalRow,
): void {
  if (
    row.checkpoint_id !== input.checkpointId ||
    row.guard_decision_id !== input.intent.guardDecisionId ||
    row.capability_lease_id !== input.nextCapabilityLeaseId ||
    row.capability_lease_generation !== input.intent.capability.generation + 1 ||
    row.payload_digest !== input.intent.payloadDigest ||
    row.policy_snapshot_hash !== input.intent.policySnapshotHash ||
    row.allowed_response !== checkpoint.response ||
    row.actor_json !== checkpoint.actor_json ||
    row.granted_at !== input.grantedAt
  ) {
    throw new GuardEffectError(
      'IDEMPOTENCY_CONFLICT',
      'approval grant replay changed its evidence or identity',
    );
  }
}

function assertCapabilityIssueReplay(
  row: CapabilityRow,
  input: IssueCapabilityLeaseInput,
  issuer: string,
  capabilitiesJson: string,
  scopeJson: string,
): void {
  if (
    row.run_id !== input.attemptLease.runId ||
    row.node_run_id !== input.attemptLease.nodeRunId ||
    row.attempt_id !== input.attemptLease.attemptId ||
    row.epoch !== input.attemptLease.epoch ||
    row.capabilities_json !== capabilitiesJson ||
    row.scope_json !== scopeJson ||
    row.policy_snapshot_hash !== input.policySnapshotHash ||
    row.issuer !== issuer ||
    row.issued_at !== input.issuedAt ||
    row.expires_at !== input.expiresAt
  ) {
    throw new GuardEffectError(
      'IDEMPOTENCY_CONFLICT',
      'capability lease id is already bound to another issuance',
    );
  }
}

function assertCapabilityRotationDoesNotExpand(
  current: CapabilityRow,
  nextCapabilities: readonly string[],
  nextScope: unknown,
  mode: CapabilityIssuanceAuthority['mode'],
): void {
  const currentCapabilities = parseJson(current.capabilities_json);
  const currentScope = parseJson(current.scope_json);
  if (
    !Array.isArray(currentCapabilities) ||
    currentCapabilities.some((value) => typeof value !== 'string')
  ) {
    throw new GuardEffectError('STATE_INVALID', 'active capability list is malformed');
  }
  const currentSet = new Set(currentCapabilities as string[]);
  if (nextCapabilities.some((capability) => !currentSet.has(capability))) {
    throw new GuardEffectError(
      'CAPABILITY_EXPANSION_DENIED',
      'capability rotation cannot add authority to an active attempt',
    );
  }
  if (!isRecursiveScopeSubset(nextScope, currentScope)) {
    throw new GuardEffectError(
      'CAPABILITY_EXPANSION_DENIED',
      'capability rotation cannot widen its active scope',
    );
  }
  if (
    mode === 'approval-elevation' &&
    (canonicalJson(nextCapabilities) !== canonicalJson(currentCapabilities) ||
      canonicalJson(nextScope) !== canonicalJson(currentScope))
  ) {
    throw new GuardEffectError(
      'CAPABILITY_EXPANSION_DENIED',
      'approval generation must preserve the approved capability and scope exactly',
    );
  }
}

function assertCapabilityIdentity(
  row: CapabilityRow,
  attemptLease: AttemptLease,
  ref: CapabilityLeaseRef,
  policySnapshotHash: string | undefined,
  now: string,
  requireActive: boolean,
): void {
  if (
    row.id !== ref.leaseId ||
    row.generation !== ref.generation ||
    row.run_id !== attemptLease.runId ||
    row.node_run_id !== attemptLease.nodeRunId ||
    row.attempt_id !== attemptLease.attemptId ||
    row.epoch !== attemptLease.epoch ||
    (policySnapshotHash !== undefined && row.policy_snapshot_hash !== policySnapshotHash)
  ) {
    throw new GuardEffectError(
      'IDENTITY_MISMATCH',
      'capability lease is not bound to the current attempt identity',
    );
  }
  if (requireActive && (row.status !== 'ACTIVE' || row.expires_at <= now)) {
    throw new GuardEffectError('CAPABILITY_INACTIVE', 'capability lease is inactive or expired');
  }
}

function assertReceiptAttemptFence(row: EffectRow, attemptLease: AttemptLease): void {
  if (
    row.run_id !== attemptLease.runId ||
    row.node_run_id !== attemptLease.nodeRunId ||
    row.attempt_id !== attemptLease.attemptId ||
    row.lease_owner !== attemptLease.owner ||
    row.lease_epoch !== attemptLease.epoch
  ) {
    throw new GuardEffectError(
      'IDENTITY_MISMATCH',
      'receipt is not bound to dispatch attempt fence',
    );
  }
}

function assertAttemptIdentity(db: Db, lease: AttemptLease): void {
  const row = db
    .prepare(
      `SELECT attempt.node_run_id, node.run_id
       FROM node_attempts AS attempt
       JOIN node_runs AS node ON node.id = attempt.node_run_id
       WHERE attempt.id = ?`,
    )
    .get(lease.attemptId) as { node_run_id: string; run_id: string } | undefined;
  if (!row || row.node_run_id !== lease.nodeRunId || row.run_id !== lease.runId) {
    throw new GuardEffectError('IDENTITY_MISMATCH', 'attempt lease identity is inconsistent');
  }
}

function assertRunLeaseRef(lease: RunLease | undefined): asserts lease is RunLease {
  if (
    !lease ||
    lease.kind !== 'run' ||
    typeof lease.runId !== 'string' ||
    lease.runId.trim().length === 0 ||
    typeof lease.owner !== 'string' ||
    lease.owner.trim().length === 0 ||
    !Number.isSafeInteger(lease.epoch) ||
    lease.epoch < 1
  ) {
    throw new GuardEffectError('INVALID_ARGUMENT', 'a live scheduler lease is required');
  }
}

function assertRunFence(db: Db, lease: RunLease, now: string): void {
  const row = db
    .prepare(
      `UPDATE runs SET lease_expires_at = lease_expires_at
       WHERE id = ? AND runtime_schema_version = 'beaver.runtime/v1'
         AND lease_owner = ? AND lease_epoch = ? AND lease_expires_at > ?
         AND status NOT IN ('COMPLETED', 'FAILED', 'ABORTED')
       RETURNING id`,
    )
    .get(lease.runId, lease.owner, lease.epoch, now);
  if (!row) {
    throw new GuardEffectError('IDENTITY_MISMATCH', 'scheduler lease fence is stale');
  }
}

function readCapabilityById(db: Db, id: string): CapabilityRow | undefined {
  return db.prepare('SELECT * FROM capability_leases WHERE id = ?').get(id) as
    | CapabilityRow
    | undefined;
}

function readActiveCapabilityForAttempt(db: Db, attemptId: string): CapabilityRow | undefined {
  const rows = db
    .prepare(
      `SELECT * FROM capability_leases
       WHERE attempt_id = ? AND status = 'ACTIVE'
       ORDER BY generation DESC`,
    )
    .all(attemptId) as unknown as CapabilityRow[];
  if (rows.length > 1) {
    throw new GuardEffectError('STATE_INVALID', 'attempt has multiple active capability leases');
  }
  return rows[0];
}

function readCapabilityRequired(db: Db, id: string): CapabilityRow {
  const row = readCapabilityById(db, id);
  if (!row) throw new GuardEffectError('IDENTITY_MISMATCH', 'capability lease does not exist');
  return row;
}

function readGuardById(db: Db, id: string): GuardRow | undefined {
  return db.prepare('SELECT * FROM guard_decisions WHERE id = ?').get(id) as GuardRow | undefined;
}

function readGuardRequired(db: Db, id: string): GuardRow {
  const row = readGuardById(db, id);
  if (!row) throw new GuardEffectError('STATE_INVALID', 'guard decision does not exist');
  return row;
}

function readGuardByIdempotencyKey(db: Db, key: string): GuardRow | undefined {
  return db.prepare('SELECT * FROM guard_decisions WHERE idempotency_key = ?').get(key) as
    | GuardRow
    | undefined;
}

function readApprovalById(db: Db, id: string): ApprovalRow | undefined {
  return db.prepare('SELECT * FROM approval_grants WHERE id = ?').get(id) as
    | ApprovalRow
    | undefined;
}

function readApprovalRequired(db: Db, id: string): ApprovalRow {
  const row = readApprovalById(db, id);
  if (!row) throw new GuardEffectError('APPROVAL_INVALID', 'approval grant does not exist');
  return row;
}

function readEffectByKeyOrId(db: Db, effectKey: string, id: string): EffectRow | undefined {
  const rows = db
    .prepare('SELECT * FROM effect_receipts WHERE effect_key = ? OR id = ? ORDER BY id')
    .all(effectKey, id) as unknown as EffectRow[];
  if (rows.length > 1) {
    throw new GuardEffectError(
      'IDEMPOTENCY_CONFLICT',
      'effect key and receipt id identify different receipts',
    );
  }
  return rows[0];
}

function readEffectRequired(db: Db, id: string): EffectRow {
  const row = db.prepare('SELECT * FROM effect_receipts WHERE id = ?').get(id) as
    | EffectRow
    | undefined;
  if (!row) throw new GuardEffectError('EFFECT_STATE_CONFLICT', 'effect receipt does not exist');
  return row;
}

function freezeCapability(row: CapabilityRow): CapabilityLeaseRecord {
  return deepFreeze({
    leaseId: row.id,
    generation: row.generation,
    runId: row.run_id,
    nodeRunId: row.node_run_id,
    attemptId: row.attempt_id,
    epoch: row.epoch,
    status: row.status,
    capabilities: parseJson(row.capabilities_json) as string[],
    scope: parseJson(row.scope_json),
    policySnapshotHash: row.policy_snapshot_hash,
    issuer: row.issuer,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    revokeReason: row.revoke_reason,
  });
}

function freezeGuard(row: GuardRow): GuardDecisionRecord {
  if (row.node_run_id === null || row.attempt_id === null) {
    throw new GuardEffectError('STATE_INVALID', 'guard decision is missing attempt identity');
  }
  return deepFreeze({
    id: row.id,
    runId: row.run_id,
    nodeRunId: row.node_run_id,
    attemptId: row.attempt_id,
    invocationId: row.invocation_id,
    phase: row.phase,
    decision: row.decision,
    idempotencyKey: row.idempotency_key,
    payloadDigest: row.payload_digest,
    policySnapshotHash: row.policy_snapshot_hash,
    capability:
      row.capability_lease_id === null || row.capability_lease_generation === null
        ? null
        : {
            leaseId: row.capability_lease_id,
            generation: row.capability_lease_generation,
          },
    approvalGrantId: row.approval_grant_id,
    reasonCode: row.reason_code,
    detail: parseJson(row.detail_json),
    createdAt: row.created_at,
  });
}

function freezeApproval(row: ApprovalRow): ApprovalGrantRecord {
  if (row.guard_decision_id === null || row.capability_lease_id === null) {
    throw new GuardEffectError('STATE_INVALID', 'approval grant is missing bound identities');
  }
  return deepFreeze({
    id: row.id,
    checkpointId: row.checkpoint_id,
    guardDecisionId: row.guard_decision_id,
    capability: {
      leaseId: row.capability_lease_id,
      generation: row.capability_lease_generation,
    },
    payloadDigest: row.payload_digest,
    policySnapshotHash: row.policy_snapshot_hash,
    allowedResponse: row.allowed_response,
    actor: parseJson(row.actor_json),
    grantedAt: row.granted_at,
    revokedAt: row.revoked_at,
  });
}

function freezeEffect(row: EffectRow): EffectReceiptRecord {
  if (
    row.capability_lease_id === null ||
    row.capability_lease_generation === null ||
    row.guard_decision_id === null
  ) {
    throw new GuardEffectError('STATE_INVALID', 'effect receipt is missing bound identities');
  }
  return deepFreeze({
    id: row.id,
    runId: row.run_id,
    nodeRunId: row.node_run_id,
    attemptId: row.attempt_id,
    invocationId: row.invocation_id,
    effectKey: row.effect_key,
    kind: row.kind,
    status: row.status,
    requestDigest: row.request_digest,
    policySnapshotHash: row.policy_snapshot_hash,
    leaseOwner: row.lease_owner,
    leaseEpoch: row.lease_epoch,
    capability: {
      leaseId: row.capability_lease_id,
      generation: row.capability_lease_generation,
    },
    guardDecisionId: row.guard_decision_id,
    approvalGrantId: row.approval_grant_id,
    externalId: row.external_id,
    resultDigest: row.result_digest,
    reconciliation: parseJson(row.reconciliation_json),
    uncertaintyReason: row.uncertainty_reason,
    parentEffectId: row.parent_effect_id,
    preparedAt: row.prepared_at,
    completedAt: row.completed_at,
    updatedAt: row.updated_at,
  });
}

function normalizeCapabilities(capabilities: readonly string[]): readonly string[] {
  if (!Array.isArray(capabilities) || capabilities.length === 0) {
    throw new GuardEffectError('INVALID_ARGUMENT', 'at least one capability is required');
  }
  const normalized = capabilities.map((capability) => {
    assertNonEmpty(capability, 'capability');
    return capability;
  });
  normalized.sort(lexical);
  if (new Set(normalized).size !== normalized.length) {
    throw new GuardEffectError('INVALID_ARGUMENT', 'capabilities must be unique');
  }
  return Object.freeze(normalized);
}

function assertCapabilityRef(ref: CapabilityLeaseRef): void {
  assertNonEmpty(ref.leaseId, 'capability lease id');
  if (!Number.isSafeInteger(ref.generation) || ref.generation < 1) {
    throw new GuardEffectError('INVALID_ARGUMENT', 'capability generation must be positive');
  }
}

function parseJson(value: string | null): unknown {
  if (value === null) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new GuardEffectError('STATE_INVALID', 'ledger contains malformed JSON');
  }
}

function deterministicId(namespace: string, key: string): string {
  return `${namespace}-${sha256Id(key).slice('sha256:'.length, 'sha256:'.length + 32)}`;
}

function normalizeTimestamp(value: string, field: string): string {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    throw new GuardEffectError('INVALID_ARGUMENT', `${field} must be an ISO UTC timestamp`);
  }
  return value;
}

function assertNonEmpty(value: string, field: string): void {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new GuardEffectError('INVALID_ARGUMENT', `${field} must be a non-empty string`);
  }
}

function assertExactKeys(value: object, allowed: readonly string[], field: string): void {
  const allowedSet = new Set(allowed);
  if (Object.keys(value).some((key) => !allowedSet.has(key))) {
    throw new GuardEffectError('INVALID_ARGUMENT', `${field} contains an unknown field`);
  }
}

function guardContextDigest(context: GuardContext): string {
  return sha256Id(canonicalJson(context));
}

function guardDecisionContextDigest(decision: GuardRow): string | undefined {
  const detail = parseJson(decision.detail_json);
  if (!isPlainRecord(detail) || typeof detail.contextDigest !== 'string') return undefined;
  if ('context' in detail && sha256Id(canonicalJson(detail.context)) !== detail.contextDigest) {
    throw new GuardEffectError('STATE_INVALID', 'guard context digest is corrupted');
  }
  return detail.contextDigest;
}

function isExactApprovalResponses(value: unknown): value is readonly ['approve', 'reject'] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    value.includes('approve') &&
    value.includes('reject') &&
    new Set(value).size === 2
  );
}

function isApprovalCheckpointKindForPhase(
  value: unknown,
  phase: GuardPhase,
): value is ApprovalCheckpointKind {
  if (
    value !== 'model-route-approval' &&
    value !== 'risky-change-confirmation' &&
    value !== 'escalation'
  ) {
    return false;
  }
  if (phase === 'run.preflight') return true;
  if (phase === 'route.before-approval') return value === 'model-route-approval';
  if (phase === 'node.before-invoke') {
    return value === 'risky-change-confirmation' || value === 'escalation';
  }
  return value === 'risky-change-confirmation';
}

function isGuardPhase(value: unknown): value is GuardPhase {
  return typeof value === 'string' && (GUARD_PHASES as readonly string[]).includes(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function lexical(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
