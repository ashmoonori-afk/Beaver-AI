import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { answer, post } from '../feedback/checkpoint.js';
import { closeDb, openDb, type Db } from '../workspace/db.js';
import { runMigrations } from '../workspace/migrate.js';

import {
  dispatchPreparedEffect,
  evaluateGuard,
  evaluateRouteGuard,
  evaluateRunPreflightGuard,
  GuardRegistry,
  GUARD_PHASES,
  issueCapabilityLease,
  materializeApprovalGrant,
  materializeRouteApprovalGrant,
  prepareEffect,
  revokeCapabilityLease,
  type CapabilityLeaseRecord,
  type CapabilityLeaseRef,
  type ExternalEffectRequest,
  type GuardContext,
  type PrepareEffectInput,
} from './guard-effects.js';
import { claimAttemptLease, claimRunLease, type AttemptLease, type RunLease } from './lease.js';

const T0 = '2026-07-13T00:00:00.000Z';
const T1 = '2026-07-13T00:00:01.000Z';
const T2 = '2026-07-13T00:00:02.000Z';
const T3 = '2026-07-13T00:00:03.000Z';
const T4 = '2026-07-13T00:00:04.000Z';
const T5 = '2026-07-13T00:00:05.000Z';
const T50 = '2026-07-13T00:00:50.000Z';

let db: Db;

function seedRuntime(target: Db): void {
  target.exec(`
    INSERT INTO projects (id, name, root_path, created_at)
      VALUES ('project-1', 'project', '/tmp/project', '${T0}');
    INSERT INTO workflow_definitions (id, project_id, name, created_at)
      VALUES ('workflow-1', 'project-1', 'workflow', '${T0}');
    INSERT INTO workflow_versions
      (id, workflow_definition_id, version, source_kind, source_format,
       source_hash, source_body_utf8, api_version, compiler_version,
       adapter_id, adapter_version, normalized_draft_hash,
       policy_snapshot_hash, ir_version, ir_hash, ir_json, created_at)
      VALUES
      ('workflow-version-1', 'workflow-1', 1, 'workflow', 'json',
       'sha256:source', '{}', 'beaver.ai/v1', 'beaver.workflow-compiler/1',
       'beaver.workflow-source', 'beaver.ai/v1', 'sha256:draft',
       'sha256:policy', 'beaver.ir/v1', 'sha256:ir', '{}', '${T0}');
    INSERT INTO runs
      (id, project_id, goal, status, started_at, execution_id,
       workflow_version_id, ir_hash, runtime_schema_version)
      VALUES
      ('run-1', 'project-1', 'goal', 'PENDING', '${T0}', 'execution-1',
       'workflow-version-1', 'sha256:ir', 'beaver.runtime/v1');
    INSERT INTO node_runs
      (id, run_id, workflow_version_id, node_key, node_index, kind,
       node_spec_hash, status, created_at)
      VALUES
      ('node-run-1', 'run-1', 'workflow-version-1', 'build', 0, 'agent',
       'sha256:node', 'READY', '${T0}');
    INSERT INTO node_attempts
      (id, node_run_id, ordinal, idempotency_key, status, created_at)
      VALUES
      ('attempt-1', 'node-run-1', 1, 'attempt-key-1', 'PENDING', '${T0}');
  `);
}

function claimRuntime(options: { owner?: string; now?: string; ttlMs?: number } = {}): {
  runLease: RunLease;
  attemptLease: AttemptLease;
} {
  const owner = options.owner ?? 'scheduler-a';
  const now = options.now ?? T0;
  const ttlMs = options.ttlMs ?? 60_000;
  const runLease = claimRunLease(db, {
    runId: 'run-1',
    owner,
    now,
    ttlMs,
    eligibleStatuses: ['PENDING', 'RUNNING'],
  });
  const attemptLease = claimAttemptLease(db, {
    attemptId: 'attempt-1',
    owner: `${owner}-worker`,
    runLease,
    now,
    ttlMs,
  });
  return { runLease, attemptLease };
}

function issueCapability(
  schedulerLease: RunLease,
  attemptLease: AttemptLease,
  options: {
    id?: string;
    issuedAt?: string;
    expiresAt?: string;
    capabilities?: readonly string[];
    scope?: unknown;
  } = {},
): CapabilityLeaseRecord {
  return issueCapabilityLease(db, {
    leaseId: options.id ?? 'capability-1',
    schedulerLease,
    attemptLease,
    capabilities: options.capabilities ?? ['network.write', 'git.push'],
    scope: options.scope ?? { remotes: ['origin'], repository: 'Beaver-AI' },
    policySnapshotHash: 'sha256:policy',
    issuedAt: options.issuedAt ?? T1,
    expiresAt: options.expiresAt ?? T50,
  });
}

function registry(decision: 'allow' | 'deny' | 'approval-required'): GuardRegistry {
  return new GuardRegistry(
    [
      {
        id: 'policy-main',
        phases: GUARD_PHASES,
        evaluate: (context) =>
          decision === 'approval-required'
            ? {
                decision,
                reasonCode: `policy.${decision}`,
                message: 'Approve the requested privileged effect?',
                checkpointKind:
                  context.phase === 'route.before-approval'
                    ? 'model-route-approval'
                    : 'risky-change-confirmation',
                allowedResponses: ['approve', 'reject'],
              }
            : { decision, reasonCode: `policy.${decision}` },
      },
    ],
    { timeoutMs: 100 },
  );
}

function effectInput(
  attemptLease: AttemptLease,
  capability: CapabilityLeaseRef,
  policyRegistry: GuardRegistry,
  overrides: Partial<PrepareEffectInput> = {},
): PrepareEffectInput {
  return {
    receiptId: 'effect-1',
    effectKey: 'effect-key-1',
    kind: 'git.push',
    request: {
      requiredCapability: 'git.push',
      requestedScope: { remotes: ['origin'], repository: 'Beaver-AI' },
      payload: { branch: 'codex/runtime', remote: 'origin' },
    },
    policySnapshotHash: 'sha256:policy',
    attemptLease,
    capability,
    registry: policyRegistry,
    now: T2,
    ...overrides,
  };
}

beforeEach(() => {
  db = openDb({ path: ':memory:' });
  runMigrations(db);
  seedRuntime(db);
});

afterEach(() => closeDb(db));

describe('capability generation and attempt epoch binding', () => {
  it('issues monotonically, supersedes the old generation, and revokes idempotently', () => {
    const { runLease, attemptLease } = claimRuntime();
    const first = issueCapability(runLease, attemptLease);
    expect(first).toMatchObject({
      generation: 1,
      epoch: attemptLease.epoch,
      status: 'ACTIVE',
      capabilities: ['git.push', 'network.write'],
    });
    expect(issueCapability(runLease, attemptLease)).toEqual(first);

    const second = issueCapability(runLease, attemptLease, {
      id: 'capability-2',
      issuedAt: T2,
    });
    expect(second).toMatchObject({ generation: 2, status: 'ACTIVE' });
    expect(
      db
        .prepare('SELECT status, revoke_reason FROM capability_leases WHERE id = ?')
        .get(first.leaseId),
    ).toEqual({ status: 'REVOKED', revoke_reason: 'superseded' });

    const revoked = revokeCapabilityLease(db, {
      capability: second,
      attemptLease,
      revokedAt: T3,
      reason: 'operator-request',
    });
    expect(revoked).toMatchObject({ status: 'REVOKED', revokeReason: 'operator-request' });
    expect(
      revokeCapabilityLease(db, {
        capability: second,
        attemptLease,
        revokedAt: T3,
        reason: 'operator-request',
      }),
    ).toEqual(revoked);
  });

  it('requires the live scheduler fence and forbids capability or scope self-expansion', () => {
    const { runLease, attemptLease } = claimRuntime();
    const first = issueCapability(runLease, attemptLease);

    expect(() =>
      issueCapability({ ...runLease, epoch: runLease.epoch + 1 }, attemptLease, {
        id: 'capability-stale',
        issuedAt: T2,
      }),
    ).toThrowError(expect.objectContaining({ code: 'IDENTITY_MISMATCH' }));
    expect(() =>
      issueCapability(runLease, attemptLease, {
        id: 'capability-expanded',
        issuedAt: T2,
        capabilities: [...first.capabilities, 'credential.read'],
      }),
    ).toThrowError(expect.objectContaining({ code: 'CAPABILITY_EXPANSION_DENIED' }));
    expect(() =>
      issueCapability(runLease, attemptLease, {
        id: 'capability-scope-expanded',
        issuedAt: T2,
        scope: { remotes: ['origin', 'upstream'], repository: 'Beaver-AI' },
      }),
    ).toThrowError(expect.objectContaining({ code: 'CAPABILITY_EXPANSION_DENIED' }));
    expect(db.prepare("SELECT id FROM capability_leases WHERE status = 'ACTIVE'").get()).toEqual({
      id: first.leaseId,
    });
  });
});

describe('deterministic four-phase guard registry', () => {
  it('evaluates every owner-bound phase in lexical policy order and persists exact identities', async () => {
    const { runLease, attemptLease } = claimRuntime();
    const capability = issueCapability(runLease, attemptLease);
    const order: string[] = [];
    const policyRegistry = new GuardRegistry(
      [
        {
          id: 'z-last',
          phases: GUARD_PHASES,
          evaluate: (context) => {
            order.push(`z:${context.phase}`);
            return { decision: 'allow', reasonCode: 'z.allow' };
          },
        },
        {
          id: 'a-first',
          phases: GUARD_PHASES,
          evaluate: (context) => {
            order.push(`a:${context.phase}`);
            return { decision: 'allow', reasonCode: 'a.allow' };
          },
        },
      ],
      { timeoutMs: 100 },
    );
    const contexts: readonly GuardContext[] = [
      { phase: 'node.before-invoke', nodeKey: 'build' },
      {
        phase: 'effect.before-execute',
        effectKey: 'effect-key-phase',
        effectKind: 'git.push',
        requestDigest: 'sha256:phase-effect',
        requiredCapability: 'git.push',
        scopeDigest: 'sha256:phase-scope',
      },
    ];

    for (const [index, context] of contexts.entries()) {
      const result = await evaluateGuard(db, {
        registry: policyRegistry,
        context,
        attemptLease,
        idempotencyKey: `phase-${index}`,
        payloadDigest:
          context.phase === 'effect.before-execute'
            ? context.requestDigest
            : `sha256:phase-${index}`,
        policySnapshotHash: 'sha256:policy',
        capability,
        now: T2,
      });
      expect(result.decision).toMatchObject({
        phase: context.phase,
        decision: 'allow',
        capability: { leaseId: capability.leaseId, generation: capability.generation },
      });
    }

    expect(order).toEqual(
      contexts.flatMap((context) => [`a:${context.phase}`, `z:${context.phase}`]),
    );
    expect(
      db.prepare('SELECT phase FROM guard_decisions ORDER BY created_at, id').all(),
    ).toHaveLength(2);
  });

  it('evaluates route approval under only the run lease and appends one typed event', async () => {
    const schedulerLease = claimRunLease(db, {
      runId: 'run-1',
      owner: 'scheduler-route',
      now: T0,
      ttlMs: 60_000,
      eligibleStatuses: ['PENDING'],
    });
    const input = {
      registry: registry('approval-required'),
      context: {
        phase: 'route.before-approval' as const,
        routeSetId: 'route-set-1',
        requestedProfileId: 'frontier',
      },
      schedulerLease,
      executionId: 'execution-1',
      workflowVersionId: 'workflow-version-1',
      irHash: 'sha256:ir',
      idempotencyKey: 'route-approval-1',
      payloadDigest: 'sha256:route-set-1',
      policySnapshotHash: 'sha256:policy',
      now: T2,
    };
    const first = await evaluateRouteGuard(db, input);
    expect(first).toMatchObject({
      kind: 'approval-required',
      decision: {
        phase: 'route.before-approval',
        decision: 'approval-required',
      },
      intent: {
        kind: 'route-approval-intent',
        routeSetId: 'route-set-1',
        requestedProfileId: 'frontier',
        checkpointKind: 'model-route-approval',
      },
    });
    expect(
      db
        .prepare(
          `SELECT node_run_id, attempt_id, capability_lease_id
           FROM guard_decisions WHERE idempotency_key = ?`,
        )
        .get(input.idempotencyKey),
    ).toEqual({ node_run_id: null, attempt_id: null, capability_lease_id: null });
    expect(
      db
        .prepare(
          `SELECT COUNT(*) AS count FROM events
           WHERE type = 'guard.decided' AND json_extract(payload_json, '$.payload.guardDecisionId') = ?`,
        )
        .get(first.decision.id),
    ).toEqual({ count: 1 });
    expect(await evaluateRouteGuard(db, input)).toEqual(first);

    if (first.kind !== 'approval-required') throw new Error('expected route approval');
    const checkpoint = post(db, {
      kind: first.intent.checkpointKind,
      runId: first.intent.runId,
      prompt: first.intent.message,
      owner: { kind: 'run', runId: first.intent.runId },
      generation: 0,
      payloadDigest: first.intent.approvalSnapshotHash,
    });
    answer(db, checkpoint.id, 'approve', {
      actor: { principalId: 'route-owner', authenticationMethod: 'test-attested' },
      generation: 0,
      payloadDigest: first.intent.approvalSnapshotHash,
    });
    const grantInput = {
      grantId: 'route-grant-1',
      intent: first.intent,
      checkpointId: checkpoint.id,
      schedulerLease,
      grantedAt: T3,
    } as const;
    const grant = materializeRouteApprovalGrant(db, grantInput);
    expect(grant).toMatchObject({
      routeSetId: 'route-set-1',
      allowedResponse: 'approve',
      actor: { principalId: 'route-owner' },
    });
    expect(materializeRouteApprovalGrant(db, grantInput)).toEqual(grant);
    expect(
      db
        .prepare(
          `SELECT capability_lease_id, capability_lease_generation
           FROM approval_grants WHERE id = ?`,
        )
        .get(grant.id),
    ).toEqual({ capability_lease_id: null, capability_lease_generation: null });
  });

  it.each([
    {
      label: 'throw',
      evaluator: () => {
        throw new Error('secret provider detail');
      },
      reasonCode: 'guard.exception',
    },
    { label: 'malformed', evaluator: () => ({ decision: 'yes' }), reasonCode: 'guard.malformed' },
    {
      label: 'timeout',
      evaluator: () => new Promise(() => undefined),
      reasonCode: 'guard.timeout',
    },
  ])('fails closed on policy $label', async ({ label, evaluator, reasonCode }) => {
    const { runLease, attemptLease } = claimRuntime();
    const capability = issueCapability(runLease, attemptLease);
    const policyRegistry = new GuardRegistry(
      [{ id: 'fault-policy', phases: ['node.before-invoke'], evaluate: evaluator }],
      { timeoutMs: 5 },
    );
    const result = await evaluateGuard(db, {
      registry: policyRegistry,
      context: { phase: 'node.before-invoke', nodeKey: 'build' },
      attemptLease,
      idempotencyKey: `fault-${label}`,
      payloadDigest: `sha256:${label}`,
      policySnapshotHash: 'sha256:policy',
      capability,
      now: T2,
    });
    expect(result.decision).toMatchObject({ decision: 'deny', reasonCode });
    expect(JSON.stringify(result.decision.detail)).not.toContain('secret provider detail');
  });

  it('evaluates preflight without a run/node owner and maps approval to deny', async () => {
    const before = db.prepare('SELECT COUNT(*) AS count FROM guard_decisions').get() as {
      count: number;
    };
    const result = await evaluateRunPreflightGuard({
      registry: registry('approval-required'),
      context: {
        phase: 'run.preflight',
        workflowVersionId: 'workflow-version-1',
        irHash: 'sha256:ir',
      },
      idempotencyKey: 'invalid-preflight-approval',
      payloadDigest: 'sha256:preflight',
      policySnapshotHash: 'sha256:policy',
      now: T2,
    });
    expect(result).toMatchObject({
      kind: 'run-preflight-decision',
      phase: 'run.preflight',
      decision: 'deny',
      reasonCode: 'guard.preflight-approval-invalid',
    });
    expect(result.receiptHash).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(db.prepare('SELECT COUNT(*) AS count FROM guard_decisions').get()).toEqual(before);
    expect(
      await evaluateRunPreflightGuard({
        registry: registry('approval-required'),
        context: {
          phase: 'run.preflight',
          workflowVersionId: 'workflow-version-1',
          irHash: 'sha256:ir',
        },
        idempotencyKey: 'invalid-preflight-approval',
        payloadDigest: 'sha256:preflight',
        policySnapshotHash: 'sha256:policy',
        now: T2,
      }),
    ).toEqual(result);
  });

  it('persists only a digest of arbitrary policy detail', async () => {
    const { attemptLease } = claimRuntime();
    const policyRegistry = new GuardRegistry(
      [
        {
          id: 'detail-policy',
          phases: ['node.before-invoke'],
          evaluate: () => ({
            decision: 'allow',
            reasonCode: 'detail.allow',
            detail: { apiToken: 'raw-secret-value' },
          }),
        },
      ],
      { timeoutMs: 100 },
    );
    const result = await evaluateGuard(db, {
      registry: policyRegistry,
      context: { phase: 'node.before-invoke', nodeKey: 'build' },
      attemptLease,
      idempotencyKey: 'redacted-detail',
      payloadDigest: 'sha256:detail',
      policySnapshotHash: 'sha256:policy',
      now: T2,
    });
    expect(JSON.stringify(result)).not.toContain('raw-secret-value');
    const stored = db
      .prepare('SELECT detail_json FROM guard_decisions WHERE idempotency_key = ?')
      .get('redacted-detail') as { detail_json: string };
    expect(stored.detail_json).not.toContain('raw-secret-value');
    expect(stored.detail_json).toContain('detailDigest');
  });

  it('rejects an idempotency replay when canonical guard context changes', async () => {
    const { runLease, attemptLease } = claimRuntime();
    const capability = issueCapability(runLease, attemptLease);
    const base = {
      registry: registry('allow'),
      context: {
        phase: 'effect.before-execute' as const,
        effectKey: 'effect-context-1',
        effectKind: 'git.push',
        requestDigest: 'sha256:same-request',
        requiredCapability: 'git.push',
        scopeDigest: 'sha256:scope',
      },
      attemptLease,
      idempotencyKey: 'same-guard-key',
      payloadDigest: 'sha256:same-request',
      policySnapshotHash: 'sha256:policy',
      capability,
      now: T2,
    };
    await expect(evaluateGuard(db, base)).resolves.toMatchObject({
      decision: { decision: 'allow' },
    });
    await expect(
      evaluateGuard(db, {
        ...base,
        context: { ...base.context, effectKind: 'credential.export' },
      }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it.each([
    {
      label: 'missing message',
      result: {
        decision: 'approval-required',
        reasonCode: 'approval',
        checkpointKind: 'risky-change-confirmation',
        allowedResponses: ['approve', 'reject'],
      },
    },
    {
      label: 'wrong phase checkpoint kind',
      result: {
        decision: 'approval-required',
        reasonCode: 'approval',
        message: 'approve?',
        checkpointKind: 'model-route-approval',
        allowedResponses: ['approve', 'reject'],
      },
    },
    {
      label: 'expanded response set',
      result: {
        decision: 'approval-required',
        reasonCode: 'approval',
        message: 'approve?',
        checkpointKind: 'risky-change-confirmation',
        allowedResponses: ['approve', 'reject', 'force'],
      },
    },
  ])('fails closed on approval metadata: $label', async ({ result }) => {
    const { runLease, attemptLease } = claimRuntime();
    const capability = issueCapability(runLease, attemptLease);
    const policyRegistry = new GuardRegistry(
      [{ id: 'approval-policy', phases: ['node.before-invoke'], evaluate: () => result }],
      { timeoutMs: 100 },
    );
    const evaluated = await evaluateGuard(db, {
      registry: policyRegistry,
      context: { phase: 'node.before-invoke', nodeKey: 'build' },
      attemptLease,
      idempotencyKey: `malformed-approval-${JSON.stringify(result)}`,
      payloadDigest: 'sha256:approval-metadata',
      policySnapshotHash: 'sha256:policy',
      capability,
      now: T2,
    });
    expect(evaluated).toMatchObject({
      kind: 'decision',
      decision: { decision: 'deny', reasonCode: 'guard.malformed' },
    });
  });
});

describe('approval intent and trusted scheduler materialization', () => {
  it('returns intent only, rejects a stale scheduler, then binds decided evidence', async () => {
    const { runLease, attemptLease } = claimRuntime();
    const capability = issueCapability(runLease, attemptLease);
    const input = effectInput(attemptLease, capability, registry('approval-required'));
    const required = await prepareEffect(db, input);
    expect(required.kind).toBe('approval-required');
    if (required.kind !== 'approval-required') throw new Error('expected approval intent');
    expect(db.prepare('SELECT COUNT(*) AS count FROM approval_grants').get()).toEqual({ count: 0 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM effect_receipts').get()).toEqual({ count: 0 });

    const checkpoint = post(db, {
      kind: required.intent.checkpointKind,
      runId: required.intent.runId,
      prompt: required.intent.message,
      owner: {
        kind: 'node',
        runId: required.intent.runId,
        nodeRunId: required.intent.nodeRunId,
      },
      generation: 1,
      payloadDigest: required.intent.approvalSnapshotHash,
    });
    answer(db, checkpoint.id, 'approve', {
      actor: {
        principalId: 'operator-1',
        authenticationMethod: 'local-tty',
        sessionId: 'tty-1',
      },
      generation: 1,
      payloadDigest: required.intent.approvalSnapshotHash,
    });

    expect(() =>
      materializeApprovalGrant(db, {
        grantId: 'approval-1',
        nextCapabilityLeaseId: 'capability-approved-1',
        intent: required.intent,
        checkpointId: checkpoint.id,
        schedulerLease: { ...runLease, epoch: runLease.epoch + 1 },
        attemptLease,
        grantedAt: T3,
      }),
    ).toThrowError(expect.objectContaining({ code: 'IDENTITY_MISMATCH' }));
    expect(db.prepare('SELECT COUNT(*) AS count FROM approval_grants').get()).toEqual({ count: 0 });

    const grant = materializeApprovalGrant(db, {
      grantId: 'approval-1',
      nextCapabilityLeaseId: 'capability-approved-1',
      intent: required.intent,
      checkpointId: checkpoint.id,
      schedulerLease: runLease,
      attemptLease,
      grantedAt: T3,
    });
    expect(grant).toMatchObject({
      guardDecisionId: required.decision.id,
      payloadDigest: required.intent.payloadDigest,
      allowedResponse: 'approve',
      capability: { leaseId: 'capability-approved-1', generation: 2 },
    });
    expect(
      materializeApprovalGrant(db, {
        grantId: 'approval-1',
        nextCapabilityLeaseId: 'capability-approved-1',
        intent: required.intent,
        checkpointId: checkpoint.id,
        schedulerLease: runLease,
        attemptLease,
        grantedAt: T3,
      }),
    ).toEqual(grant);

    const prepared = await prepareEffect(
      db,
      effectInput(attemptLease, grant.capability, registry('approval-required'), {
        approvalGrantId: grant.id,
        now: T3,
      }),
    );
    expect(prepared.kind).toBe('prepared');
    if (prepared.kind !== 'prepared') throw new Error('expected prepared effect');
    expect(
      db
        .prepare(
          `SELECT idempotency_key, capability_lease_generation
           FROM guard_decisions WHERE phase = 'effect.before-execute'
           ORDER BY created_at, id`,
        )
        .all(),
    ).toEqual([
      expect.objectContaining({ capability_lease_generation: 1 }),
      expect.objectContaining({ capability_lease_generation: 2 }),
    ]);
    const guardKeys = (
      db
        .prepare(
          `SELECT idempotency_key FROM guard_decisions
           WHERE phase = 'effect.before-execute' ORDER BY created_at, id`,
        )
        .all() as Array<{ idempotency_key: string }>
    ).map((row) => row.idempotency_key);
    expect(new Set(guardKeys).size).toBe(2);
    expect(prepared.receipt).toMatchObject({
      approvalGrantId: grant.id,
      capability: { generation: 2 },
    });

    const sink = vi.fn(() => {
      expect((db as Db & { readonly isTransaction: boolean }).isTransaction).toBe(false);
      return {
        status: 'committed',
        externalId: 'remote-change-1',
        resultDigest: 'sha256:result',
      };
    });
    const completed = await dispatchPreparedEffect(
      db,
      { dispatch: prepared.dispatch, now: T3, completedAt: T4 },
      sink,
    );
    expect(completed).toMatchObject({
      kind: 'committed',
      receipt: { status: 'COMMITTED', externalId: 'remote-change-1' },
    });
    expect(sink).toHaveBeenCalledOnce();
    expect(
      db
        .prepare(
          `SELECT type FROM events
           WHERE attempt_id = ? AND type IN ('effect.prepared', 'effect.committed')
           ORDER BY id`,
        )
        .all(attemptLease.attemptId),
    ).toEqual([{ type: 'effect.prepared' }, { type: 'effect.committed' }]);
  });

  it.each(['comment:please narrow the remote scope', 'reject'])(
    'never materializes the non-approval response %s',
    async (response) => {
      const { runLease, attemptLease } = claimRuntime();
      const capability = issueCapability(runLease, attemptLease);
      const required = await prepareEffect(
        db,
        effectInput(attemptLease, capability, registry('approval-required')),
      );
      if (required.kind !== 'approval-required') throw new Error('expected approval intent');
      const checkpoint = post(db, {
        kind: required.intent.checkpointKind,
        runId: required.intent.runId,
        prompt: required.intent.message,
        owner: {
          kind: 'node',
          runId: required.intent.runId,
          nodeRunId: required.intent.nodeRunId,
        },
        generation: 1,
        payloadDigest: required.intent.approvalSnapshotHash,
      });
      answer(db, checkpoint.id, response, {
        actor: { principalId: 'operator-1', authenticationMethod: 'local-tty' },
        generation: 1,
        payloadDigest: required.intent.approvalSnapshotHash,
      });

      expect(() =>
        materializeApprovalGrant(db, {
          grantId: 'approval-rejected',
          nextCapabilityLeaseId: 'capability-rejected',
          intent: required.intent,
          checkpointId: checkpoint.id,
          schedulerLease: runLease,
          attemptLease,
          grantedAt: T3,
        }),
      ).toThrowError(expect.objectContaining({ code: 'APPROVAL_INVALID' }));
      expect(db.prepare('SELECT COUNT(*) AS count FROM approval_grants').get()).toEqual({
        count: 0,
      });
      expect(
        db.prepare("SELECT COUNT(*) AS count FROM capability_leases WHERE status = 'ACTIVE'").get(),
      ).toEqual({ count: 1 });
    },
  );
});

describe('effect receipt safety boundaries', () => {
  it('durably denies without minting a dispatch path', async () => {
    const { runLease, attemptLease } = claimRuntime();
    const capability = issueCapability(runLease, attemptLease);
    const denied = await prepareEffect(db, effectInput(attemptLease, capability, registry('deny')));
    expect(denied).toMatchObject({ kind: 'denied', receipt: { status: 'DENIED' } });
    expect(db.prepare('SELECT status FROM effect_receipts').get()).toEqual({ status: 'DENIED' });
    expect(
      db.prepare("SELECT type FROM events WHERE type LIKE 'effect.%' ORDER BY id").all(),
    ).toEqual([{ type: 'effect.denied' }]);
  });

  it.each([
    {
      label: 'missing capability',
      capabilities: ['network.write'],
      scope: { remotes: ['origin'], repository: 'Beaver-AI' },
    },
    {
      label: 'remote scope escape',
      capabilities: ['git.push'],
      scope: { remotes: ['upstream'], repository: 'Beaver-AI' },
    },
    {
      label: 'nested repository scope escape',
      capabilities: ['git.push'],
      scope: { remotes: ['origin'], repository: { owner: 'other', name: 'Beaver-AI' } },
    },
  ])('blocks $label before a receipt or sink exists', async ({ capabilities, scope }) => {
    const { runLease, attemptLease } = claimRuntime();
    const capability = issueCapability(runLease, attemptLease, {
      capabilities,
      scope: {
        remotes: ['origin'],
        repository: { owner: 'ashmoonori-afk', name: 'Beaver-AI' },
      },
    });
    const input = effectInput(attemptLease, capability, registry('allow'), {
      request: {
        requiredCapability: 'git.push',
        requestedScope: scope,
        payload: { branch: 'codex/runtime', remote: 'origin' },
      },
    });
    await expect(prepareEffect(db, input)).rejects.toMatchObject({
      code: 'CAPABILITY_SCOPE_DENIED',
    });
    expect(db.prepare('SELECT COUNT(*) AS count FROM effect_receipts').get()).toEqual({ count: 0 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM guard_decisions').get()).toEqual({ count: 0 });
  });

  it('binds the sink to a deep-frozen canonical copy when the caller mutates its request', async () => {
    const { runLease, attemptLease } = claimRuntime();
    const capability = issueCapability(runLease, attemptLease);
    const payload = { branch: 'codex/runtime', remote: 'origin' };
    const requestedScope = { remotes: ['origin'], repository: 'Beaver-AI' };
    const input = effectInput(attemptLease, capability, registry('allow'), {
      request: { requiredCapability: 'git.push', requestedScope, payload },
    });
    const prepared = await prepareEffect(db, input);
    if (prepared.kind !== 'prepared') throw new Error('expected prepared effect');
    payload.remote = 'upstream';
    requestedScope.remotes.push('upstream');

    const sink = vi.fn((request: ExternalEffectRequest) => {
      expect(request.payload).toEqual({ branch: 'codex/runtime', remote: 'origin' });
      expect(request.requestedScope).toEqual({
        remotes: ['origin'],
        repository: 'Beaver-AI',
      });
      expect(Object.isFrozen(request)).toBe(true);
      expect(Object.isFrozen(request.payload)).toBe(true);
      expect(Object.isFrozen(request.requestedScope)).toBe(true);
      return { status: 'committed', resultDigest: 'sha256:result' };
    });
    await expect(
      dispatchPreparedEffect(db, { dispatch: prepared.dispatch, now: T3, completedAt: T4 }, sink),
    ).resolves.toMatchObject({ kind: 'committed' });
    expect(sink).toHaveBeenCalledOnce();
  });

  it('does not reconstruct a dispatch permit across the PREPARED kill boundary', async () => {
    const { runLease, attemptLease } = claimRuntime();
    const capability = issueCapability(runLease, attemptLease);
    const input = effectInput(attemptLease, capability, registry('allow'));
    const first = await prepareEffect(db, input);
    expect(first.kind).toBe('prepared');

    // Simulate process death by dropping the one-shot permit. A restart sees
    // PREPARED and must reconcile instead of calling the external sink.
    const restarted = await prepareEffect(db, input);
    expect(restarted).toMatchObject({
      kind: 'reconciliation-required',
      receipt: { status: 'PREPARED' },
    });
    const sink = vi.fn();
    expect(sink).not.toHaveBeenCalled();
    expect(db.prepare('SELECT COUNT(*) AS count FROM effect_receipts').get()).toEqual({ count: 1 });
  });

  it('revalidates effect.before-execute and blocks a revoked capability before I/O', async () => {
    const { runLease, attemptLease } = claimRuntime();
    const capability = issueCapability(runLease, attemptLease);
    const prepared = await prepareEffect(
      db,
      effectInput(attemptLease, capability, registry('allow')),
    );
    if (prepared.kind !== 'prepared') throw new Error('expected prepared effect');

    revokeCapabilityLease(db, {
      capability,
      attemptLease,
      revokedAt: T3,
      reason: 'policy-changed',
    });
    const sink = vi.fn(() => ({ status: 'committed', resultDigest: 'sha256:bad' }));
    const result = await dispatchPreparedEffect(
      db,
      { dispatch: prepared.dispatch, now: T4, completedAt: T4 },
      sink,
    );
    expect(result).toMatchObject({ kind: 'denied', receipt: { status: 'DENIED' } });
    expect(sink).not.toHaveBeenCalled();
  });

  it('maps an ambiguous external throw to UNCERTAIN and never auto-reexecutes it', async () => {
    const { runLease, attemptLease } = claimRuntime();
    const capability = issueCapability(runLease, attemptLease);
    const input = effectInput(attemptLease, capability, registry('allow'));
    const prepared = await prepareEffect(db, input);
    if (prepared.kind !== 'prepared') throw new Error('expected prepared effect');

    const sink = vi.fn(() => {
      throw new Error('connection dropped after send');
    });
    const result = await dispatchPreparedEffect(
      db,
      { dispatch: prepared.dispatch, now: T3, completedAt: T4 },
      sink,
    );
    expect(result).toMatchObject({
      kind: 'uncertain',
      receipt: {
        status: 'UNCERTAIN',
        uncertaintyReason: 'external-callback-threw',
      },
    });
    expect((await prepareEffect(db, input)).kind).toBe('reconciliation-required');
    expect(sink).toHaveBeenCalledOnce();
  });

  it('rejects a stale attempt epoch before the sink and preserves PREPARED for reconciliation', async () => {
    const firstRuntime = claimRuntime({ ttlMs: 5_000 });
    const capability = issueCapability(firstRuntime.runLease, firstRuntime.attemptLease, {
      expiresAt: T4,
    });
    const prepared = await prepareEffect(
      db,
      effectInput(firstRuntime.attemptLease, capability, registry('allow')),
    );
    if (prepared.kind !== 'prepared') throw new Error('expected prepared effect');

    const recovered = claimRuntime({ owner: 'scheduler-b', now: T5, ttlMs: 5_000 });
    expect(recovered.attemptLease.epoch).toBe(firstRuntime.attemptLease.epoch + 1);
    const sink = vi.fn(() => ({ status: 'committed', resultDigest: 'sha256:result' }));
    await expect(
      dispatchPreparedEffect(db, { dispatch: prepared.dispatch, now: T5, completedAt: T5 }, sink),
    ).rejects.toMatchObject({ code: 'LEASE_FENCE_REJECTED' });
    expect(sink).not.toHaveBeenCalled();
    expect(db.prepare('SELECT status FROM effect_receipts').get()).toEqual({ status: 'PREPARED' });
  });

  it('leaves PREPARED when ownership changes after external success but before reconciliation', async () => {
    const firstRuntime = claimRuntime({ ttlMs: 5_000 });
    const capability = issueCapability(firstRuntime.runLease, firstRuntime.attemptLease, {
      expiresAt: T4,
    });
    const input = effectInput(firstRuntime.attemptLease, capability, registry('allow'));
    const prepared = await prepareEffect(db, input);
    if (prepared.kind !== 'prepared') throw new Error('expected prepared effect');

    let recoveredAttempt: AttemptLease | undefined;
    const sink = vi.fn(() => {
      expect((db as Db & { readonly isTransaction: boolean }).isTransaction).toBe(false);
      recoveredAttempt = claimRuntime({ owner: 'scheduler-b', now: T5, ttlMs: 5_000 }).attemptLease;
      return { status: 'committed', externalId: 'remote-1', resultDigest: 'sha256:result' };
    });
    await expect(
      dispatchPreparedEffect(db, { dispatch: prepared.dispatch, now: T3, completedAt: T5 }, sink),
    ).rejects.toMatchObject({ code: 'LEASE_FENCE_REJECTED' });
    expect(sink).toHaveBeenCalledOnce();
    expect(db.prepare('SELECT status FROM effect_receipts').get()).toEqual({ status: 'PREPARED' });
    if (!recoveredAttempt) throw new Error('expected recovered attempt');
    expect(
      (
        await prepareEffect(db, {
          ...input,
          attemptLease: recoveredAttempt,
          now: T5,
        })
      ).kind,
    ).toBe('reconciliation-required');
    expect(sink).toHaveBeenCalledOnce();
  });

  it('treats a malformed sink result as externally ambiguous', async () => {
    const { runLease, attemptLease } = claimRuntime();
    const capability = issueCapability(runLease, attemptLease);
    const prepared = await prepareEffect(
      db,
      effectInput(attemptLease, capability, registry('allow')),
    );
    if (prepared.kind !== 'prepared') throw new Error('expected prepared effect');
    const result = await dispatchPreparedEffect(
      db,
      { dispatch: prepared.dispatch, now: T3, completedAt: T4 },
      () => ({ status: 'committed' }),
    );
    expect(result).toMatchObject({
      kind: 'uncertain',
      receipt: { status: 'UNCERTAIN', uncertaintyReason: 'external-result-malformed' },
    });
  });

  it('records an explicit external failure and replays it without a second call', async () => {
    const { runLease, attemptLease } = claimRuntime();
    const capability = issueCapability(runLease, attemptLease);
    const input = effectInput(attemptLease, capability, registry('allow'));
    const prepared = await prepareEffect(db, input);
    if (prepared.kind !== 'prepared') throw new Error('expected prepared effect');
    const sink = vi.fn(() => ({
      status: 'failed',
      reasonCode: 'remote-rejected',
      resultDigest: 'sha256:failure',
    }));
    const result = await dispatchPreparedEffect(
      db,
      { dispatch: prepared.dispatch, now: T3, completedAt: T4 },
      sink,
    );
    expect(result).toMatchObject({
      kind: 'failed',
      receipt: { status: 'FAILED', resultDigest: 'sha256:failure' },
    });
    expect(await prepareEffect(db, input)).toMatchObject({
      kind: 'replayed',
      receipt: { status: 'FAILED' },
    });
    expect(sink).toHaveBeenCalledOnce();
  });

  it('rejects the same effect key or receipt id with a different request digest', async () => {
    const { runLease, attemptLease } = claimRuntime();
    const capability = issueCapability(runLease, attemptLease);
    const input = effectInput(attemptLease, capability, registry('allow'));
    expect((await prepareEffect(db, input)).kind).toBe('prepared');
    await expect(
      prepareEffect(db, {
        ...input,
        request: { ...input.request, payload: { branch: 'different', remote: 'origin' } },
      }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(db.prepare('SELECT COUNT(*) AS count FROM effect_receipts').get()).toEqual({ count: 1 });
  });
});
