import { z } from 'zod';

import { appendWorkflowEvent, workflowEventFromRow } from '../events/append.js';
import type { WorkflowEventEnvelope, WorkflowRunState } from '../events/schema.js';
import {
  claimAttemptLease,
  commitAttemptCompletion,
  heartbeatAttemptLease,
  heartbeatRunLease,
  withAttemptLeaseFence,
  withRunLeaseFence,
  type AttemptLease,
  type RunLease,
} from '../runtime/lease.js';
import { canonicalJson, deepFreeze, sha256Id } from '../workflow/canonical-json.js';
import {
  CORE_EXECUTOR_KINDS,
  parseNodeExecutorOutcome,
  type CoreNodeExecutor,
  type CoreWorkflowNode,
  type ExecutorRegistry,
  type NodeExecutorContext,
  type NodeExecutorOutcome,
} from '../workflow/executors/registry.js';
import {
  CompiledWorkflowIRV1Schema,
  type CompiledWorkflowIRV1,
  type WorkflowNodeDraft,
  type WorkflowRetryReason,
} from '../workflow/schema.js';
import type { Db } from '../workspace/db.js';
import { EventRowSchema } from '../workspace/dao/events.js';
import { commitAttemptEvidence } from '../verification/evidence-ledger.js';

const SHA256_PATTERN = /^sha256:[a-f0-9]{64}$/;
const TERMINAL_NODE_STATES = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNCERTAIN']);
const UNSUCCESSFUL_NODE_STATES = new Set(['FAILED', 'CANCELLED', 'UNCERTAIN']);
const ACTIVE_ATTEMPT_STATES = new Set(['PENDING', 'LEASED', 'RUNNING', 'WAITING']);
const TERMINAL_ATTEMPT_STATES = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNCERTAIN']);

export type DurableSchedulerErrorCode =
  | 'SCHEDULER_INVALID_ARGUMENT'
  | 'SCHEDULER_RUNTIME_IDENTITY_MISMATCH'
  | 'SCHEDULER_PINNED_IR_INVALID'
  | 'SCHEDULER_NODE_MATERIALIZATION_COLLISION'
  | 'SCHEDULER_ATTEMPT_STATE_INVALID'
  | 'SCHEDULER_EVIDENCE_PROOF_INVALID'
  | 'SCHEDULER_NODE_KIND_UNSUPPORTED'
  | 'SCHEDULER_NODE_ACTIVATION_UNSUPPORTED'
  | 'SCHEDULER_APPROVAL_PENDING';

export class DurableSchedulerError extends Error {
  override readonly name = 'DurableSchedulerError';

  constructor(
    readonly code: DurableSchedulerErrorCode,
    readonly runId: string,
    readonly reason: string,
  ) {
    super(`${code}: ${runId}: ${reason}`);
  }
}

export interface DerivedNodeRunIdentity {
  readonly nodeRunId: string;
  readonly nodeSpecHash: `sha256:${string}`;
}

export interface DerivedAttemptIdentity {
  readonly attemptId: string;
  readonly idempotencyKey: `sha256:${string}`;
}

export interface PreparedSchedulerNode extends DerivedNodeRunIdentity, DerivedAttemptIdentity {
  readonly nodeKey: string;
  readonly nodeIndex: number;
  readonly ordinal: number;
  readonly recovered: boolean;
  readonly node: CoreWorkflowNode;
}

export interface PreparedSchedulerTick {
  readonly runId: string;
  readonly executionId: string;
  readonly workflowVersionId: string;
  readonly irHash: string;
  readonly maxParallel: number;
  /** Full claimable dependency-ready set, independent of worker concurrency. */
  readonly ready: readonly PreparedSchedulerNode[];
}

export interface EvidenceSuccessProof {
  readonly bundleHash: `sha256:${string}`;
}

export interface CommitPassingEvidenceInput {
  readonly db: Db;
  readonly lease: AttemptLease;
  readonly node: PreparedSchedulerNode;
  readonly evidence: unknown;
  readonly now: string;
}

/**
 * This callback owns the atomic proof boundary. Before resolving it must have
 * committed a passing immutable evidence_bundles row and terminalized the
 * matching attempt with result_digest=bundle_hash in one transaction. The
 * scheduler distrusts the return value and verifies those durable facts.
 */
export type CommitPassingEvidence = (
  input: CommitPassingEvidenceInput,
) => EvidenceSuccessProof | Promise<EvidenceSuccessProof>;

/** Production adapter for the immutable evidence ledger's atomic success gate. */
export const commitPassingEvidenceBundle: CommitPassingEvidence = ({
  db,
  lease,
  evidence,
  now,
}) => {
  const committed = commitAttemptEvidence(db, { lease, bundle: evidence, now });
  if (!SHA256_PATTERN.test(committed.bundleHash)) {
    throw schedulerError(
      'SCHEDULER_EVIDENCE_PROOF_INVALID',
      lease.runId,
      'evidence ledger returned a non-SHA-256 bundle hash',
    );
  }
  return Object.freeze({ bundleHash: committed.bundleHash as `sha256:${string}` });
};

export interface RunSchedulerTickInput {
  readonly runLease: RunLease;
  readonly registry: ExecutorRegistry;
  readonly commitPassingEvidence: CommitPassingEvidence;
  readonly workerOwner: string;
  readonly attemptTtlMs: number;
  readonly maxConcurrency: number;
  readonly now: () => string;
  readonly signal?: AbortSignal;
}

export type SchedulerNodeResult =
  | {
      readonly nodeRunId: string;
      readonly attemptId: string;
      readonly status: 'EVIDENCE_COMMITTED';
      readonly bundleHash: `sha256:${string}`;
    }
  | {
      readonly nodeRunId: string;
      readonly attemptId: string;
      readonly status: 'WAITING';
      readonly reasonCode: string;
    }
  | {
      readonly nodeRunId: string;
      readonly attemptId: string;
      readonly status: 'FAILED';
      readonly failureCode: string;
      readonly retryScheduled: boolean;
    }
  | {
      readonly nodeRunId: string;
      readonly attemptId: string;
      readonly status: 'CANCELLED' | 'UNCERTAIN';
      readonly reasonCode: string;
    };

export interface SchedulerTickResult extends PreparedSchedulerTick {
  readonly results: readonly SchedulerNodeResult[];
}

interface RuntimeRow {
  readonly id: string;
  readonly status: WorkflowRunState;
  readonly execution_id: string | null;
  readonly workflow_version_id: string | null;
  readonly ir_hash: string | null;
  readonly runtime_schema_version: string;
  readonly version_id: string | null;
  readonly version_ir_hash: string | null;
  readonly ir_version: string | null;
  readonly ir_json: string | null;
  readonly compiler_version: string | null;
  readonly policy_snapshot_hash: string | null;
  readonly adapter_id: string | null;
  readonly adapter_version: string | null;
  readonly normalized_draft_hash: string | null;
}

interface PinnedRuntime {
  readonly runId: string;
  readonly executionId: string;
  readonly workflowVersionId: string;
  readonly irHash: string;
  readonly runStatus: WorkflowRunState;
  readonly ir: CompiledWorkflowIRV1;
  readonly nodesByKey: ReadonlyMap<string, WorkflowNodeDraft>;
}

interface NodeRunRow {
  readonly id: string;
  readonly run_id: string;
  readonly workflow_version_id: string;
  readonly node_key: string;
  readonly node_index: number;
  readonly kind: string;
  readonly node_spec_hash: string;
  readonly status: string;
  readonly created_at: string;
  readonly ready_at: string | null;
  readonly started_at: string | null;
  readonly ended_at: string | null;
  readonly output_digest: string | null;
  readonly failure_code: string | null;
  readonly failure_detail: string | null;
}

interface AttemptRow {
  readonly id: string;
  readonly node_run_id: string;
  readonly ordinal: number;
  readonly idempotency_key: string;
  readonly status: string;
  readonly lease_owner: string | null;
  readonly lease_epoch: number;
  readonly lease_expires_at: string | null;
  readonly created_at: string;
  readonly started_at: string | null;
  readonly ended_at: string | null;
  readonly result_digest: string | null;
  readonly failure_code: string | null;
  readonly failure_detail: string | null;
}

interface PassingEvidenceRow {
  readonly id: string;
  readonly bundle_hash: string;
  readonly verdict: string;
  readonly attempt_id: string;
  readonly attempt_lease_epoch: number;
  readonly run_id: string;
  readonly node_run_id: string;
  readonly node_spec_hash: string;
  readonly canonical_json: string;
  readonly attempt_status: string;
  readonly attempt_result_digest: string | null;
}

interface EventIdentity {
  readonly executionId: string;
  readonly runId: string;
  readonly workflowVersionId: string;
  readonly irHash: string;
}

export function deriveNodeRunIdentity(input: {
  readonly runId: string;
  readonly workflowVersionId: string;
  readonly irHash: string;
  readonly node: WorkflowNodeDraft;
}): DerivedNodeRunIdentity {
  const nodeSpecHash = sha256Id(canonicalJson(input.node));
  const identityHash = sha256Id(
    `beaver.node-run/v1\0${canonicalJson({
      runId: input.runId,
      workflowVersionId: input.workflowVersionId,
      irHash: input.irHash,
      nodeKey: input.node.nodeKey,
      nodeSpecHash,
    })}`,
  );
  return deepFreeze({
    nodeRunId: `node-run:${identityHash.slice('sha256:'.length)}`,
    nodeSpecHash,
  });
}

export function deriveAttemptIdentity(input: {
  readonly runId: string;
  readonly nodeRunId: string;
  readonly nodeSpecHash: string;
  readonly ordinal: number;
}): DerivedAttemptIdentity {
  if (!Number.isSafeInteger(input.ordinal) || input.ordinal < 1) {
    throw schedulerError(
      'SCHEDULER_INVALID_ARGUMENT',
      input.runId,
      'attempt ordinal must be a positive safe integer',
    );
  }
  const content = canonicalJson({
    runId: input.runId,
    nodeRunId: input.nodeRunId,
    nodeSpecHash: input.nodeSpecHash,
    ordinal: input.ordinal,
  });
  const attemptHash = sha256Id(`beaver.node-attempt/v1\0${content}`);
  return deepFreeze({
    attemptId: `attempt:${attemptHash.slice('sha256:'.length)}`,
    idempotencyKey: sha256Id(`beaver.node-attempt-idempotency/v1\0${content}`),
  });
}

/**
 * Materialize the pinned graph, converge durable terminal attempts, and
 * return the complete claimable ready set in compiler topological order.
 */
export function prepareSchedulerTick(
  db: Db,
  input: { readonly runLease: RunLease; readonly now: string },
): PreparedSchedulerTick {
  const now = normalizeSchedulerTimestamp(input.runLease.runId, input.now);
  return withRunLeaseFence(db, { lease: input.runLease, now }, (transaction) => {
    const runtime = loadPinnedRuntime(transaction, input.runLease.runId);
    assertDispatchableRun(runtime);
    assertNoOpenCheckpoint(transaction, runtime.runId);
    transitionRunToRunning(transaction, runtime, now);
    materializeNodeRuns(transaction, runtime, now);
    reconcileTerminalAttempts(transaction, runtime, now);
    reconcileDependencyState(transaction, runtime, now);
    const ready = materializeReadyAttempts(transaction, runtime, now);

    return deepFreeze({
      runId: runtime.runId,
      executionId: runtime.executionId,
      workflowVersionId: runtime.workflowVersionId,
      irHash: runtime.irHash,
      maxParallel: runtime.ir.policy.maxParallel,
      ready,
    });
  });
}

/** Execute one deterministic ready wave with a bounded worker pool. */
export async function runSchedulerTick(
  db: Db,
  input: RunSchedulerTickInput,
): Promise<SchedulerTickResult> {
  assertTickInput(input);
  const now = () => normalizeSchedulerTimestamp(input.runLease.runId, input.now());
  const prepared = prepareSchedulerTick(db, {
    runLease: input.runLease,
    now: now(),
  });
  const controller = input.signal ? null : new AbortController();
  const signal = input.signal ?? controller?.signal;
  if (!signal) {
    throw schedulerError(
      'SCHEDULER_INVALID_ARGUMENT',
      input.runLease.runId,
      'an AbortSignal could not be created',
    );
  }

  const results = await mapConcurrent(
    prepared.ready,
    Math.min(input.maxConcurrency, prepared.maxParallel),
    async (node) => {
      if (signal.aborted) {
        throw schedulerError(
          'SCHEDULER_INVALID_ARGUMENT',
          prepared.runId,
          'abort signal forbids a new executor claim',
        );
      }
      const executor = input.registry.get(node.node.kind);
      const claimed = claimAndStartAttempt(db, {
        runLease: input.runLease,
        prepared,
        node,
        owner: `${input.workerOwner}:${node.attemptId}`,
        ttlMs: input.attemptTtlMs,
        now: now(),
      });
      const attempt = claimed.attempt;
      const outcome = await executeWithLeaseSupervision(db, {
        executor,
        prepared,
        node,
        attempt,
        recoveryPoint: claimed.recoveryPoint,
        runLease: input.runLease,
        attemptTtlMs: input.attemptTtlMs,
        baseSignal: signal,
        now,
      });

      return settleExecutorOutcome(db, {
        runLease: input.runLease,
        prepared,
        node,
        attempt,
        outcome,
        commitPassingEvidence: input.commitPassingEvidence,
        now,
      });
    },
  );

  return deepFreeze({ ...prepared, results });
}

export async function settleExecutorOutcome(
  db: Db,
  input: {
    readonly runLease: RunLease;
    readonly prepared: PreparedSchedulerTick;
    readonly node: PreparedSchedulerNode;
    readonly attempt: AttemptLease;
    readonly outcome: NodeExecutorOutcome;
    readonly commitPassingEvidence: CommitPassingEvidence;
    readonly now: () => string;
  },
): Promise<SchedulerNodeResult> {
  if (input.outcome.status === 'EVIDENCE_READY') {
    let proof: EvidenceSuccessProof;
    try {
      proof = EvidenceSuccessProofSchema.parse(
        await input.commitPassingEvidence({
          db,
          lease: input.attempt,
          node: input.node,
          evidence: input.outcome.evidence,
          now: input.now(),
        }),
      );
      finalizePassingEvidence(db, {
        runLease: input.runLease,
        prepared: input.prepared,
        node: input.node,
        attempt: input.attempt,
        proof,
        now: input.now(),
      });
    } catch (error) {
      const current = readAttempt(db, input.attempt.attemptId);
      if (current && ACTIVE_ATTEMPT_STATES.has(current.status)) {
        return settleTerminalOutcome(db, {
          ...input,
          outcome: {
            status: 'FAILED',
            failureCode: 'evidence.proof.invalid',
            failureDetail: boundedErrorDetail(error),
          },
          now: input.now(),
        });
      }
      throw error;
    }
    return deepFreeze({
      nodeRunId: input.node.nodeRunId,
      attemptId: input.node.attemptId,
      status: 'EVIDENCE_COMMITTED' as const,
      bundleHash: proof.bundleHash,
    });
  }

  if (input.outcome.status === 'WAITING') {
    settleWaitingOutcome(db, {
      runLease: input.runLease,
      prepared: input.prepared,
      node: input.node,
      attempt: input.attempt,
      outcome: input.outcome,
      now: input.now(),
    });
    return deepFreeze({
      nodeRunId: input.node.nodeRunId,
      attemptId: input.node.attemptId,
      status: 'WAITING' as const,
      reasonCode: input.outcome.reasonCode,
    });
  }

  return settleTerminalOutcome(db, {
    ...input,
    outcome: input.outcome,
    now: input.now(),
  });
}

async function executeWithLeaseSupervision(
  db: Db,
  input: {
    readonly executor: CoreNodeExecutor;
    readonly prepared: PreparedSchedulerTick;
    readonly node: PreparedSchedulerNode;
    readonly attempt: AttemptLease;
    readonly recoveryPoint: 'PENDING' | 'LEASED' | 'RUNNING' | 'WAITING';
    readonly runLease: RunLease;
    readonly attemptTtlMs: number;
    readonly baseSignal: AbortSignal;
    readonly now: () => string;
  },
): Promise<NodeExecutorOutcome> {
  const startedAt = input.now();
  const runTtlMs = Date.parse(input.runLease.expiresAt) - Date.parse(startedAt);
  if (!Number.isSafeInteger(runTtlMs) || runTtlMs < 1) {
    throw schedulerError(
      'SCHEDULER_INVALID_ARGUMENT',
      input.prepared.runId,
      'run lease has no positive supervision window',
    );
  }
  const localAbort = new AbortController();
  const signal = AbortSignal.any([input.baseSignal, localAbort.signal]);
  const context: NodeExecutorContext = Object.freeze({
    executionId: input.prepared.executionId,
    runId: input.prepared.runId,
    workflowVersionId: input.prepared.workflowVersionId,
    irHash: input.prepared.irHash,
    nodeRunId: input.node.nodeRunId,
    nodeSpecHash: input.node.nodeSpecHash,
    node: input.node.node,
    attempt: input.attempt,
    recovered: input.attempt.recovered,
    recoveryPoint: input.recoveryPoint,
    signal,
  });

  let timeoutTriggered = false;
  let heartbeatError: unknown;
  const heartbeatIntervalMs = Math.max(
    1,
    Math.min(5_000, Math.floor(Math.min(runTtlMs, input.attemptTtlMs) / 3)),
  );
  const heartbeat = setInterval(() => {
    if (localAbort.signal.aborted || input.baseSignal.aborted) return;
    try {
      const at = input.now();
      heartbeatRunLease(db, { lease: input.runLease, now: at, ttlMs: runTtlMs });
      heartbeatAttemptLease(db, {
        lease: input.attempt,
        now: at,
        ttlMs: input.attemptTtlMs,
      });
    } catch (error) {
      heartbeatError = error;
      localAbort.abort(error);
    }
  }, heartbeatIntervalMs);
  const timeout = setTimeout(() => {
    timeoutTriggered = true;
    localAbort.abort(new Error('executor timeout'));
  }, input.node.node.timeoutMs);

  try {
    let raw: unknown;
    let thrown: unknown;
    if (!input.baseSignal.aborted) {
      try {
        raw = await input.executor.execute(context);
      } catch (error) {
        thrown = error;
      }
    }
    if (heartbeatError !== undefined) {
      return { status: 'UNCERTAIN', reasonCode: 'scheduler.lease-heartbeat-failed' };
    }
    if (timeoutTriggered) {
      return {
        status: 'FAILED',
        failureCode: timeoutFailureCode(input.node.node.kind),
        failureDetail: digestOpaqueDetail('executor timeout'),
      };
    }
    if (input.baseSignal.aborted) {
      return { status: 'CANCELLED', reasonCode: 'scheduler.abort-signal' };
    }
    if (thrown !== undefined) {
      return {
        status: 'FAILED',
        failureCode: 'executor.threw',
        failureDetail: boundedErrorDetail(thrown),
      };
    }
    try {
      return parseNodeExecutorOutcome(raw);
    } catch (error) {
      return {
        status: 'FAILED',
        failureCode: 'executor.threw',
        failureDetail: boundedErrorDetail(error),
      };
    }
  } finally {
    clearInterval(heartbeat);
    clearTimeout(timeout);
  }
}

function timeoutFailureCode(kind: CoreWorkflowNode['kind']): string {
  return kind === 'llm' || kind === 'agent' || kind === 'evaluator'
    ? 'provider.timeout'
    : 'verification.failed';
}

const EvidenceSuccessProofSchema: z.ZodType<EvidenceSuccessProof> = z.strictObject({
  bundleHash: z.string().regex(SHA256_PATTERN) as z.ZodType<`sha256:${string}`>,
});

function assertTickInput(input: RunSchedulerTickInput): void {
  if (!Number.isSafeInteger(input.attemptTtlMs) || input.attemptTtlMs < 1) {
    throw schedulerError(
      'SCHEDULER_INVALID_ARGUMENT',
      input.runLease.runId,
      'attemptTtlMs must be a positive safe integer',
    );
  }
  if (!Number.isSafeInteger(input.maxConcurrency) || input.maxConcurrency < 1) {
    throw schedulerError(
      'SCHEDULER_INVALID_ARGUMENT',
      input.runLease.runId,
      'maxConcurrency must be a positive safe integer',
    );
  }
  if (typeof input.workerOwner !== 'string' || input.workerOwner.trim().length === 0) {
    throw schedulerError(
      'SCHEDULER_INVALID_ARGUMENT',
      input.runLease.runId,
      'workerOwner must be non-empty',
    );
  }
}

function loadPinnedRuntime(db: Db, runId: string): PinnedRuntime {
  const row = db
    .prepare(
      `SELECT run.id, run.status, run.execution_id, run.workflow_version_id,
              run.ir_hash, run.runtime_schema_version,
              version.id AS version_id, version.ir_hash AS version_ir_hash,
              version.ir_version, version.ir_json, version.compiler_version,
              version.policy_snapshot_hash, version.adapter_id,
              version.adapter_version, version.normalized_draft_hash
       FROM runs AS run
       LEFT JOIN workflow_versions AS version ON version.id = run.workflow_version_id
       WHERE run.id = ?`,
    )
    .get(runId) as RuntimeRow | undefined;
  if (
    !row ||
    row.runtime_schema_version !== 'beaver.runtime/v1' ||
    row.execution_id === null ||
    row.workflow_version_id === null ||
    row.ir_hash === null ||
    row.version_id !== row.workflow_version_id ||
    row.version_ir_hash !== row.ir_hash ||
    row.ir_version !== 'beaver.ir/v1' ||
    row.ir_json === null ||
    row.compiler_version === null ||
    row.policy_snapshot_hash === null ||
    row.adapter_id === null ||
    row.adapter_version === null ||
    row.normalized_draft_hash === null
  ) {
    throw schedulerError(
      'SCHEDULER_RUNTIME_IDENTITY_MISMATCH',
      runId,
      'run is not bound to one immutable beaver.ir/v1 workflow version',
    );
  }

  let ir: CompiledWorkflowIRV1;
  try {
    const raw = JSON.parse(row.ir_json) as unknown;
    ir = CompiledWorkflowIRV1Schema.parse(raw);
    if (canonicalJson(ir) !== row.ir_json) {
      throw new Error('IR JSON is not canonical');
    }
    const computedIrHash = sha256Id(
      canonicalJson({
        compilerVersion: row.compiler_version,
        policySnapshotHash: row.policy_snapshot_hash,
        adapter: {
          id: row.adapter_id,
          version: row.adapter_version,
          normalizedDraftHash: row.normalized_draft_hash,
        },
        ir,
      }),
    );
    if (computedIrHash !== row.ir_hash) {
      throw new Error('IR hash does not match its compiler, policy, adapter, and canonical body');
    }
    validateTopologicalOrder(ir);
    const unsupportedActivation = ir.nodes.find((node) => node.activation === 'compensation-only');
    if (unsupportedActivation) {
      throw schedulerError(
        'SCHEDULER_NODE_ACTIVATION_UNSUPPORTED',
        runId,
        `node '${unsupportedActivation.nodeKey}' requires compensation scheduling, which is not implemented`,
      );
    }
  } catch (error) {
    if (error instanceof DurableSchedulerError) throw error;
    throw schedulerError(
      'SCHEDULER_PINNED_IR_INVALID',
      runId,
      error instanceof Error ? error.message : String(error),
    );
  }

  const nodesByKey = new Map(ir.nodes.map((node) => [node.nodeKey, node] as const));
  return deepFreeze({
    runId,
    executionId: row.execution_id,
    workflowVersionId: row.workflow_version_id,
    irHash: row.ir_hash,
    runStatus: row.status,
    ir,
    nodesByKey,
  });
}

function validateTopologicalOrder(ir: CompiledWorkflowIRV1): void {
  if (ir.nodes.length !== ir.topologicalOrder.length) {
    throw new Error('topological order does not cover every node exactly once');
  }
  const nodes = new Map<string, WorkflowNodeDraft>();
  for (const node of ir.nodes) {
    if (nodes.has(node.nodeKey)) throw new Error(`duplicate node key '${node.nodeKey}'`);
    nodes.set(node.nodeKey, node);
  }
  const positions = new Map<string, number>();
  ir.topologicalOrder.forEach((nodeKey, index) => {
    if (!nodes.has(nodeKey) || positions.has(nodeKey)) {
      throw new Error(`topological order contains invalid node '${nodeKey}'`);
    }
    positions.set(nodeKey, index);
  });
  for (const node of ir.nodes) {
    const position = positions.get(node.nodeKey);
    if (position === undefined) throw new Error(`node '${node.nodeKey}' is not ordered`);
    for (const dependency of node.needs) {
      const dependencyPosition = positions.get(dependency);
      if (dependencyPosition === undefined || dependencyPosition >= position) {
        throw new Error(`dependency '${dependency}' is not before '${node.nodeKey}'`);
      }
    }
  }
}

function assertDispatchableRun(runtime: PinnedRuntime): void {
  if (
    runtime.runStatus === 'CANCEL_REQUESTED' ||
    runtime.runStatus === 'UNCERTAIN' ||
    runtime.runStatus === 'COMPLETED' ||
    runtime.runStatus === 'FAILED' ||
    runtime.runStatus === 'ABORTED'
  ) {
    throw schedulerError(
      'SCHEDULER_INVALID_ARGUMENT',
      runtime.runId,
      `run status ${runtime.runStatus} does not allow dispatch`,
    );
  }
}

function assertNoOpenCheckpoint(db: Db, runId: string): void {
  const row = db
    .prepare(
      `SELECT id FROM checkpoints
       WHERE run_id = ? AND runtime_schema_version = 'beaver.runtime/v1'
         AND lifecycle_state = 'OPEN'
       ORDER BY generation, id LIMIT 1`,
    )
    .get(runId) as { id: string } | undefined;
  if (row) {
    throw schedulerError(
      'SCHEDULER_APPROVAL_PENDING',
      runId,
      `checkpoint '${row.id}' must be decided before scheduler dispatch`,
    );
  }
}

function transitionRunToRunning(db: Db, runtime: PinnedRuntime, now: string): void {
  if (runtime.runStatus === 'RUNNING') return;
  if (
    runtime.runStatus !== 'PENDING' &&
    runtime.runStatus !== 'PAUSED' &&
    runtime.runStatus !== 'WAITING_APPROVAL'
  ) {
    throw schedulerError(
      'SCHEDULER_INVALID_ARGUMENT',
      runtime.runId,
      `run status ${runtime.runStatus} cannot transition to RUNNING`,
    );
  }
  appendWorkflowEvent(
    db,
    {
      specVersion: 'beaver.event/v1',
      ...eventIdentity(runtime),
      type: 'run.state.changed',
      occurredAt: now,
      correlation: {},
      source: 'scheduler:durable',
      payload: {
        from: runtime.runStatus,
        to: 'RUNNING',
        reasonCode: runtime.runStatus === 'PENDING' ? 'scheduler.started' : 'scheduler.resumed',
      },
    },
    {
      project: (_event, transaction) => {
        const result = transaction
          .prepare('UPDATE runs SET status = ? WHERE id = ? AND status = ?')
          .run('RUNNING', runtime.runId, runtime.runStatus);
        if (result.changes !== 1) {
          throw schedulerError(
            'SCHEDULER_RUNTIME_IDENTITY_MISMATCH',
            runtime.runId,
            'run state changed during scheduler transition',
          );
        }
      },
    },
  );
}

function materializeNodeRuns(db: Db, runtime: PinnedRuntime, now: string): void {
  for (const [nodeIndex, nodeKey] of runtime.ir.topologicalOrder.entries()) {
    const node = runtime.nodesByKey.get(nodeKey);
    if (!node) {
      throw schedulerError(
        'SCHEDULER_PINNED_IR_INVALID',
        runtime.runId,
        `ordered node '${nodeKey}' is missing`,
      );
    }
    const identity = deriveNodeRunIdentity({
      runId: runtime.runId,
      workflowVersionId: runtime.workflowVersionId,
      irHash: runtime.irHash,
      node,
    });
    db.prepare(
      `INSERT OR IGNORE INTO node_runs
        (id, run_id, workflow_version_id, node_key, node_index, kind,
         node_spec_hash, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)`,
    ).run(
      identity.nodeRunId,
      runtime.runId,
      runtime.workflowVersionId,
      node.nodeKey,
      nodeIndex,
      node.kind,
      identity.nodeSpecHash,
      now,
    );
    const row = readNodeRunByKey(db, runtime.runId, node.nodeKey);
    if (
      !row ||
      row.id !== identity.nodeRunId ||
      row.workflow_version_id !== runtime.workflowVersionId ||
      row.node_index !== nodeIndex ||
      row.kind !== node.kind ||
      row.node_spec_hash !== identity.nodeSpecHash
    ) {
      throw schedulerError(
        'SCHEDULER_NODE_MATERIALIZATION_COLLISION',
        runtime.runId,
        `node '${node.nodeKey}' does not match its deterministic identity`,
      );
    }
  }

  const rows = db
    .prepare('SELECT node_key FROM node_runs WHERE run_id = ? ORDER BY node_index')
    .all(runtime.runId) as Array<{ node_key: string }>;
  if (
    rows.length !== runtime.ir.topologicalOrder.length ||
    rows.some((row, index) => row.node_key !== runtime.ir.topologicalOrder[index])
  ) {
    throw schedulerError(
      'SCHEDULER_NODE_MATERIALIZATION_COLLISION',
      runtime.runId,
      'persisted node set differs from the pinned IR',
    );
  }
}

function reconcileTerminalAttempts(db: Db, runtime: PinnedRuntime, now: string): void {
  for (const nodeKey of runtime.ir.topologicalOrder) {
    const node = requiredNode(runtime, nodeKey);
    const row = requiredNodeRun(db, runtime.runId, nodeKey);
    const attempt = readLatestAttempt(db, row.id);
    if (!attempt) {
      if (row.status === 'SUCCEEDED') {
        assertReusedNodeSucceeded(db, runtime, row);
      }
      continue;
    }
    if (!TERMINAL_ATTEMPT_STATES.has(attempt.status)) continue;

    if (attempt.status === 'SUCCEEDED') {
      finalizeSucceededAttempt(db, runtime, node, row, attempt, now);
      continue;
    }

    const attemptEvent = ensureAttemptTerminalEvent(db, runtime, node, row, attempt, now);
    if (attempt.status === 'FAILED' && isRetryable(node, attempt)) {
      continue;
    }
    const expectedNodeStatus =
      attempt.status === 'FAILED'
        ? 'FAILED'
        : attempt.status === 'CANCELLED'
          ? 'CANCELLED'
          : 'UNCERTAIN';
    const eventType =
      attempt.status === 'FAILED'
        ? 'node.failed'
        : attempt.status === 'CANCELLED'
          ? 'node.cancelled'
          : 'node.uncertain';
    ensureNodeTerminalEvent(
      db,
      runtime,
      node,
      row,
      attempt,
      expectedNodeStatus,
      eventType,
      attemptEvent.id,
      now,
    );
  }
}

function assertReusedNodeSucceeded(db: Db, runtime: PinnedRuntime, node: NodeRunRow): void {
  const lineage = db
    .prepare(
      `SELECT reused.output_digest, reused.node_spec_hash,
              source.status AS source_status, source.output_digest AS source_output,
              attempt.status AS attempt_status, attempt.result_digest AS attempt_result,
              evidence.verdict, evidence.bundle_hash, evidence.run_id AS evidence_run_id,
              evidence.node_run_id AS evidence_node_run_id,
              evidence.node_spec_hash AS evidence_node_spec_hash
       FROM fork_reused_nodes AS reused
       JOIN node_runs AS source ON source.id = reused.source_node_run_id
       JOIN node_attempts AS attempt ON attempt.id = reused.source_attempt_id
       JOIN evidence_bundles AS evidence ON evidence.id = reused.source_evidence_bundle_id
       WHERE reused.child_run_id = ? AND reused.child_node_run_id = ?`,
    )
    .get(runtime.runId, node.id) as
    | {
        output_digest: string;
        node_spec_hash: string;
        source_status: string;
        source_output: string | null;
        attempt_status: string;
        attempt_result: string | null;
        verdict: string;
        bundle_hash: string;
        evidence_run_id: string;
        evidence_node_run_id: string;
        evidence_node_spec_hash: string;
      }
    | undefined;
  const completedEvent = readSingleNodeTerminalEvent(db, 'node.completed', node.id);
  if (
    !lineage ||
    !node.output_digest ||
    lineage.output_digest !== node.output_digest ||
    lineage.node_spec_hash !== node.node_spec_hash ||
    lineage.source_status !== 'SUCCEEDED' ||
    lineage.source_output !== node.output_digest ||
    lineage.attempt_status !== 'SUCCEEDED' ||
    lineage.attempt_result !== node.output_digest ||
    lineage.verdict !== 'pass' ||
    lineage.bundle_hash !== node.output_digest ||
    lineage.evidence_node_spec_hash !== node.node_spec_hash ||
    !completedEvent ||
    completedEvent.payload.outputDigest !== node.output_digest ||
    completedEvent.payload.reused !== true
  ) {
    throw schedulerError(
      'SCHEDULER_EVIDENCE_PROOF_INVALID',
      runtime.runId,
      `succeeded node '${node.node_key}' has neither an attempt nor an exact fork reuse proof`,
    );
  }
}

function reconcileDependencyState(db: Db, runtime: PinnedRuntime, now: string): void {
  for (const nodeKey of runtime.ir.topologicalOrder) {
    const node = requiredNode(runtime, nodeKey);
    if (node.activation === 'compensation-only') continue;
    let row = requiredNodeRun(db, runtime.runId, nodeKey);
    if (TERMINAL_NODE_STATES.has(row.status)) continue;
    const dependencies = node.needs.map((dependency) =>
      requiredNodeRun(db, runtime.runId, dependency),
    );
    if (dependencies.some((dependency) => UNSUCCESSFUL_NODE_STATES.has(dependency.status))) {
      appendNodeEvent(
        db,
        runtime,
        node,
        row,
        undefined,
        'node.cancelled',
        { reasonCode: 'dependency-not-succeeded' },
        now,
        (_event, transaction) => {
          const result = transaction
            .prepare(
              `UPDATE node_runs
               SET status = 'CANCELLED', ended_at = ?, failure_code = ?
               WHERE id = ? AND status NOT IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'UNCERTAIN')`,
            )
            .run(now, 'dependency-not-succeeded', row.id);
          if (result.changes !== 1) {
            throw schedulerError(
              'SCHEDULER_ATTEMPT_STATE_INVALID',
              runtime.runId,
              `node '${nodeKey}' changed while dependency cancellation was committed`,
            );
          }
        },
      );
      continue;
    }
    if (!dependencies.every((dependency) => dependency.status === 'SUCCEEDED')) continue;

    const attempt = readLatestAttempt(db, row.id);
    const retryDue =
      attempt?.status === 'FAILED' && isRetryable(node, attempt)
        ? retryAvailableAt(node, attempt) <= now
        : false;
    const mayBecomeReady =
      (row.status === 'PENDING' && (!attempt || ACTIVE_ATTEMPT_STATES.has(attempt.status))) ||
      (retryDue && ['PENDING', 'RUNNING', 'WAITING_APPROVAL'].includes(row.status));
    if (!mayBecomeReady) continue;

    appendNodeEvent(
      db,
      runtime,
      node,
      row,
      attempt ?? undefined,
      'node.ready',
      {},
      now,
      (_event, transaction) => {
        const result = transaction
          .prepare(
            `UPDATE node_runs
             SET status = 'READY', ready_at = ?
             WHERE id = ? AND status IN ('PENDING', 'RUNNING', 'WAITING_APPROVAL')`,
          )
          .run(now, row.id);
        if (result.changes !== 1) {
          throw schedulerError(
            'SCHEDULER_ATTEMPT_STATE_INVALID',
            runtime.runId,
            `node '${nodeKey}' changed while becoming ready`,
          );
        }
      },
    );
    row = requiredNodeRun(db, runtime.runId, nodeKey);
  }
}

function materializeReadyAttempts(
  db: Db,
  runtime: PinnedRuntime,
  now: string,
): readonly PreparedSchedulerNode[] {
  const ready: PreparedSchedulerNode[] = [];
  for (const [nodeIndex, nodeKey] of runtime.ir.topologicalOrder.entries()) {
    const node = requiredNode(runtime, nodeKey);
    if (node.activation === 'compensation-only') continue;
    const row = requiredNodeRun(db, runtime.runId, nodeKey);
    if (!['READY', 'RUNNING', 'WAITING_APPROVAL'].includes(row.status)) continue;
    const dependencyStates = node.needs.map(
      (dependency) => requiredNodeRun(db, runtime.runId, dependency).status,
    );
    if (!dependencyStates.every((status) => status === 'SUCCEEDED')) continue;

    let attempt = readLatestAttempt(db, row.id);
    if (!attempt) {
      attempt = insertPendingAttempt(db, runtime, row, 1, now);
    } else if (attempt.status === 'FAILED' && isRetryable(node, attempt)) {
      if (retryAvailableAt(node, attempt) > now) continue;
      attempt = insertPendingAttempt(db, runtime, row, attempt.ordinal + 1, now);
    }
    if (!attempt || !ACTIVE_ATTEMPT_STATES.has(attempt.status)) continue;
    if (!isAttemptClaimable(runtime.runId, attempt, now)) continue;
    const coreNode = asCoreNode(runtime.runId, node);
    const identity = deriveAttemptIdentity({
      runId: runtime.runId,
      nodeRunId: row.id,
      nodeSpecHash: row.node_spec_hash,
      ordinal: attempt.ordinal,
    });
    if (attempt.id !== identity.attemptId || attempt.idempotency_key !== identity.idempotencyKey) {
      throw schedulerError(
        'SCHEDULER_ATTEMPT_STATE_INVALID',
        runtime.runId,
        `attempt ${attempt.id} does not match its deterministic identity`,
      );
    }
    ready.push(
      deepFreeze({
        nodeRunId: row.id,
        nodeSpecHash: row.node_spec_hash as `sha256:${string}`,
        attemptId: attempt.id,
        idempotencyKey: attempt.idempotency_key as `sha256:${string}`,
        nodeKey,
        nodeIndex,
        ordinal: attempt.ordinal,
        recovered: attempt.lease_epoch > 0 || attempt.status !== 'PENDING',
        node: coreNode,
      }),
    );
  }
  return deepFreeze(ready);
}

function insertPendingAttempt(
  db: Db,
  runtime: PinnedRuntime,
  node: NodeRunRow,
  ordinal: number,
  now: string,
): AttemptRow {
  const identity = deriveAttemptIdentity({
    runId: runtime.runId,
    nodeRunId: node.id,
    nodeSpecHash: node.node_spec_hash,
    ordinal,
  });
  db.prepare(
    `INSERT OR IGNORE INTO node_attempts
      (id, node_run_id, ordinal, idempotency_key, status, created_at)
     VALUES (?, ?, ?, ?, 'PENDING', ?)`,
  ).run(identity.attemptId, node.id, ordinal, identity.idempotencyKey, now);
  const attempt = readAttempt(db, identity.attemptId);
  if (
    !attempt ||
    attempt.node_run_id !== node.id ||
    attempt.ordinal !== ordinal ||
    attempt.idempotency_key !== identity.idempotencyKey
  ) {
    throw schedulerError(
      'SCHEDULER_ATTEMPT_STATE_INVALID',
      runtime.runId,
      `attempt ordinal ${ordinal} collided with another durable identity`,
    );
  }
  return attempt;
}

function claimAndStartAttempt(
  db: Db,
  input: {
    readonly runLease: RunLease;
    readonly prepared: PreparedSchedulerTick;
    readonly node: PreparedSchedulerNode;
    readonly owner: string;
    readonly ttlMs: number;
    readonly now: string;
  },
): {
  readonly attempt: AttemptLease;
  readonly recoveryPoint: 'PENDING' | 'LEASED' | 'RUNNING' | 'WAITING';
} {
  return withRunLeaseFence(db, { lease: input.runLease, now: input.now }, (transaction) => {
    const run = transaction
      .prepare('SELECT status FROM runs WHERE id = ?')
      .get(input.prepared.runId) as { status: string } | undefined;
    if (run?.status !== 'RUNNING') {
      throw schedulerError(
        'SCHEDULER_INVALID_ARGUMENT',
        input.prepared.runId,
        `run status ${run?.status ?? '<missing>'} does not allow a new executor claim`,
      );
    }
    const row = readAttempt(transaction, input.node.attemptId);
    if (
      !row ||
      row.node_run_id !== input.node.nodeRunId ||
      row.ordinal !== input.node.ordinal ||
      row.idempotency_key !== input.node.idempotencyKey
    ) {
      throw schedulerError(
        'SCHEDULER_ATTEMPT_STATE_INVALID',
        input.prepared.runId,
        `prepared attempt '${input.node.attemptId}' changed before claim`,
      );
    }
    if (!['PENDING', 'LEASED', 'RUNNING', 'WAITING'].includes(row.status)) {
      throw schedulerError(
        'SCHEDULER_ATTEMPT_STATE_INVALID',
        input.prepared.runId,
        `prepared attempt '${input.node.attemptId}' has no recoverable start point`,
      );
    }
    const recoveryPoint = row.status as 'PENDING' | 'LEASED' | 'RUNNING' | 'WAITING';
    const lease = claimAttemptLease(transaction, {
      attemptId: input.node.attemptId,
      owner: input.owner,
      runLease: input.runLease,
      now: input.now,
      ttlMs: input.ttlMs,
    });
    const leaseEvent = appendAttemptEvent(
      transaction,
      input.prepared,
      input.node,
      lease,
      lease.recovered ? 'attempt.recovered' : 'attempt.leased',
      lease.recovered
        ? {
            leaseOwner: lease.owner,
            leaseEpoch: lease.epoch,
            leaseExpiresAt: lease.expiresAt,
            recoveryPoint,
          }
        : {
            leaseOwner: lease.owner,
            leaseEpoch: lease.epoch,
            leaseExpiresAt: lease.expiresAt,
          },
      input.now,
      () => undefined,
    );

    withAttemptLeaseFence(transaction, { lease, now: input.now }, (attemptTransaction) => {
      const startedEvent = appendAttemptEvent(
        attemptTransaction,
        input.prepared,
        input.node,
        lease,
        'attempt.started',
        {},
        input.now,
        (_event, projection) => {
          const result = projection
            .prepare(
              `UPDATE node_attempts
               SET status = 'RUNNING', started_at = COALESCE(started_at, ?)
               WHERE id = ? AND lease_owner = ? AND lease_epoch = ?
                 AND status IN ('LEASED', 'RUNNING', 'WAITING')`,
            )
            .run(input.now, lease.attemptId, lease.owner, lease.epoch);
          if (result.changes !== 1) {
            throw schedulerError(
              'SCHEDULER_ATTEMPT_STATE_INVALID',
              input.prepared.runId,
              `attempt '${lease.attemptId}' changed while starting`,
            );
          }
        },
        leaseEvent.id,
      );
      appendNodeEvent(
        attemptTransaction,
        input.prepared,
        input.node.node,
        requiredNodeRun(attemptTransaction, input.prepared.runId, input.node.nodeKey),
        readAttempt(attemptTransaction, lease.attemptId),
        'node.started',
        {},
        input.now,
        (_event, projection) => {
          const result = projection
            .prepare(
              `UPDATE node_runs
               SET status = 'RUNNING', started_at = COALESCE(started_at, ?)
               WHERE id = ? AND status IN ('READY', 'RUNNING', 'WAITING_APPROVAL')`,
            )
            .run(input.now, input.node.nodeRunId);
          if (result.changes !== 1) {
            throw schedulerError(
              'SCHEDULER_ATTEMPT_STATE_INVALID',
              input.prepared.runId,
              `node '${input.node.nodeKey}' changed while starting`,
            );
          }
        },
        startedEvent.id,
      );
    });

    return Object.freeze({
      attempt: Object.freeze({ ...lease, status: 'RUNNING' as const }),
      recoveryPoint,
    });
  });
}

function settleWaitingOutcome(
  db: Db,
  input: {
    readonly runLease: RunLease;
    readonly prepared: PreparedSchedulerTick;
    readonly node: PreparedSchedulerNode;
    readonly attempt: AttemptLease;
    readonly outcome: Extract<NodeExecutorOutcome, { status: 'WAITING' }>;
    readonly now: string;
  },
): void {
  if (input.node.node.kind === 'approval' && !input.outcome.checkpointId) {
    throw schedulerError(
      'SCHEDULER_ATTEMPT_STATE_INVALID',
      input.prepared.runId,
      `approval node '${input.node.nodeKey}' must persist a checkpoint before WAITING`,
    );
  }
  withRunLeaseFence(db, { lease: input.runLease, now: input.now }, (transaction) => {
    withAttemptLeaseFence(transaction, { lease: input.attempt, now: input.now }, (attemptDb) => {
      const waitingEvent = appendAttemptEvent(
        attemptDb,
        input.prepared,
        input.node,
        input.attempt,
        'attempt.waiting',
        {
          reasonCode: input.outcome.reasonCode,
          ...(input.outcome.checkpointId ? { checkpointId: input.outcome.checkpointId } : {}),
          ...(input.outcome.resumeToken !== undefined
            ? { resumeTokenDigest: sha256Id(canonicalJson(input.outcome.resumeToken)) }
            : {}),
        },
        input.now,
        (_event, projection) => {
          const result = projection
            .prepare(
              `UPDATE node_attempts SET status = 'WAITING'
               WHERE id = ? AND lease_owner = ? AND lease_epoch = ?
                 AND status = 'RUNNING'`,
            )
            .run(input.attempt.attemptId, input.attempt.owner, input.attempt.epoch);
          if (result.changes !== 1) {
            throw schedulerError(
              'SCHEDULER_ATTEMPT_STATE_INVALID',
              input.prepared.runId,
              `attempt '${input.attempt.attemptId}' changed while waiting`,
            );
          }
        },
      );
      appendNodeEvent(
        attemptDb,
        input.prepared,
        input.node.node,
        requiredNodeRun(attemptDb, input.prepared.runId, input.node.nodeKey),
        readAttempt(attemptDb, input.attempt.attemptId),
        'node.waiting',
        { reasonCode: input.outcome.reasonCode },
        input.now,
        (_event, projection) => {
          const result = projection
            .prepare(
              `UPDATE node_runs SET status = 'WAITING_APPROVAL'
               WHERE id = ? AND status = 'RUNNING'`,
            )
            .run(input.node.nodeRunId);
          if (result.changes !== 1) {
            throw schedulerError(
              'SCHEDULER_ATTEMPT_STATE_INVALID',
              input.prepared.runId,
              `node '${input.node.nodeKey}' changed while waiting`,
            );
          }
        },
        waitingEvent.id,
      );
    });
  });
}

function settleTerminalOutcome(
  db: Db,
  input: {
    readonly runLease: RunLease;
    readonly prepared: PreparedSchedulerTick;
    readonly node: PreparedSchedulerNode;
    readonly attempt: AttemptLease;
    readonly outcome: Exclude<NodeExecutorOutcome, { status: 'EVIDENCE_READY' | 'WAITING' }>;
    readonly now: string;
  },
): SchedulerNodeResult {
  const completionStatus = input.outcome.status;
  const reasonCode =
    input.outcome.status === 'FAILED'
      ? input.outcome.failureCode
      : input.outcome.status === 'CANCELLED'
        ? input.outcome.reasonCode
        : input.outcome.reasonCode;
  const failureDetailDigest =
    input.outcome.status === 'FAILED' && input.outcome.failureDetail !== undefined
      ? SHA256_PATTERN.test(input.outcome.failureDetail)
        ? input.outcome.failureDetail
        : digestOpaqueDetail(input.outcome.failureDetail)
      : undefined;
  let retryScheduled = false;

  withRunLeaseFence(db, { lease: input.runLease, now: input.now }, (transaction) => {
    commitAttemptCompletion(
      transaction,
      {
        lease: input.attempt,
        now: input.now,
        outcome: {
          status: completionStatus,
          failureCode: reasonCode,
          ...(failureDetailDigest === undefined ? {} : { failureDetail: failureDetailDigest }),
        },
      },
      (projection, completion) => {
        const attemptEvent = appendAttemptEvent(
          projection,
          input.prepared,
          input.node,
          input.attempt,
          completionStatus === 'FAILED'
            ? 'attempt.failed'
            : completionStatus === 'CANCELLED'
              ? 'attempt.cancelled'
              : 'attempt.uncertain',
          completionStatus === 'FAILED'
            ? { failureCode: reasonCode }
            : completionStatus === 'CANCELLED'
              ? { reasonCode }
              : { reason: reasonCode },
          input.now,
          () => undefined,
        );

        if (
          completionStatus === 'FAILED' &&
          isRetryable(input.node.node, {
            ...readAttemptRequired(projection, completion.attemptId, input.prepared.runId),
            status: 'FAILED',
            failure_code: reasonCode,
          })
        ) {
          retryScheduled = true;
          return;
        }

        appendNodeEvent(
          projection,
          input.prepared,
          input.node.node,
          requiredNodeRun(projection, input.prepared.runId, input.node.nodeKey),
          readAttempt(projection, completion.attemptId),
          completionStatus === 'FAILED'
            ? 'node.failed'
            : completionStatus === 'CANCELLED'
              ? 'node.cancelled'
              : 'node.uncertain',
          completionStatus === 'FAILED'
            ? { failureCode: reasonCode }
            : completionStatus === 'CANCELLED'
              ? { reasonCode }
              : { reason: reasonCode },
          input.now,
          (_event, nodeDb) => {
            const result = nodeDb
              .prepare(
                `UPDATE node_runs
                 SET status = ?, ended_at = ?, output_digest = NULL,
                     failure_code = ?, failure_detail = ?
                 WHERE id = ? AND status IN ('READY', 'RUNNING', 'WAITING_APPROVAL')`,
              )
              .run(
                completionStatus,
                input.now,
                reasonCode,
                failureDetailDigest ?? null,
                input.node.nodeRunId,
              );
            if (result.changes !== 1) {
              throw schedulerError(
                'SCHEDULER_ATTEMPT_STATE_INVALID',
                input.prepared.runId,
                `node '${input.node.nodeKey}' changed while terminalizing`,
              );
            }
          },
          attemptEvent.id,
        );
      },
    );
  });

  if (input.outcome.status === 'FAILED') {
    return deepFreeze({
      nodeRunId: input.node.nodeRunId,
      attemptId: input.node.attemptId,
      status: 'FAILED' as const,
      failureCode: input.outcome.failureCode,
      retryScheduled,
    });
  }
  return deepFreeze({
    nodeRunId: input.node.nodeRunId,
    attemptId: input.node.attemptId,
    status: input.outcome.status,
    reasonCode,
  });
}

function finalizePassingEvidence(
  db: Db,
  input: {
    readonly runLease: RunLease;
    readonly prepared: PreparedSchedulerTick;
    readonly node: PreparedSchedulerNode;
    readonly attempt: AttemptLease;
    readonly proof: EvidenceSuccessProof;
    readonly now: string;
  },
): void {
  withRunLeaseFence(db, { lease: input.runLease, now: input.now }, (transaction) => {
    const evidence = readPassingEvidence(
      transaction,
      input.node,
      input.attempt,
      input.proof.bundleHash,
    );
    assertPassingEvidence(input.prepared.runId, input.node, input.attempt, evidence);
    const attemptEvent = ensureAttemptSucceededEvent(
      transaction,
      input.prepared,
      input.node,
      input.attempt,
      input.proof.bundleHash,
      input.now,
    );
    const row = requiredNodeRun(transaction, input.prepared.runId, input.node.nodeKey);
    ensureNodeCompletedEvent(
      transaction,
      input.prepared,
      input.node.node,
      row,
      readAttemptRequired(transaction, input.attempt.attemptId, input.prepared.runId),
      input.proof.bundleHash,
      attemptEvent.id,
      input.now,
    );
  });
}

function finalizeSucceededAttempt(
  db: Db,
  runtime: PinnedRuntime,
  node: WorkflowNodeDraft,
  row: NodeRunRow,
  attempt: AttemptRow,
  now: string,
): void {
  if (!attempt.result_digest) {
    throw schedulerError(
      'SCHEDULER_EVIDENCE_PROOF_INVALID',
      runtime.runId,
      `succeeded attempt '${attempt.id}' has no result digest`,
    );
  }
  const prepared = preparedNodeFromRows(runtime, node, row, attempt);
  const lease: AttemptLease = Object.freeze({
    kind: 'attempt',
    runId: runtime.runId,
    nodeRunId: row.id,
    attemptId: attempt.id,
    ordinal: attempt.ordinal,
    status: 'RUNNING',
    owner: '<completed>',
    epoch: attempt.lease_epoch,
    expiresAt: attempt.ended_at ?? now,
    recovered: attempt.lease_epoch > 1,
    recoveryCount: 0,
  });
  const evidence = readPassingEvidence(db, prepared, lease, attempt.result_digest);
  assertPassingEvidence(runtime.runId, prepared, lease, evidence);
  const identity = eventIdentity(runtime);
  const attemptEvent = ensureAttemptSucceededEvent(
    db,
    identity,
    prepared,
    lease,
    attempt.result_digest as `sha256:${string}`,
    now,
  );
  ensureNodeCompletedEvent(
    db,
    identity,
    node,
    row,
    attempt,
    attempt.result_digest,
    attemptEvent.id,
    now,
  );
}

function readPassingEvidence(
  db: Db,
  node: PreparedSchedulerNode,
  attempt: AttemptLease,
  bundleHash: string,
): PassingEvidenceRow | undefined {
  return db
    .prepare(
      `SELECT evidence.id, evidence.bundle_hash, evidence.verdict,
              evidence.attempt_id, evidence.attempt_lease_epoch,
              evidence.run_id, evidence.node_run_id, evidence.node_spec_hash,
              evidence.canonical_json,
              attempt.status AS attempt_status,
              attempt.result_digest AS attempt_result_digest
       FROM evidence_bundles AS evidence
       JOIN node_attempts AS attempt ON attempt.id = evidence.attempt_id
       WHERE evidence.bundle_hash = ? AND evidence.attempt_id = ?`,
    )
    .get(bundleHash, attempt.attemptId) as PassingEvidenceRow | undefined;
}

function assertPassingEvidence(
  runId: string,
  node: PreparedSchedulerNode,
  attempt: AttemptLease,
  evidence: PassingEvidenceRow | undefined,
): asserts evidence is PassingEvidenceRow {
  let canonicalBundleHash: unknown;
  let canonicalVerdict: unknown;
  try {
    const parsed = JSON.parse(evidence?.canonical_json ?? 'null') as {
      bundleHash?: unknown;
      verdict?: unknown;
    } | null;
    canonicalBundleHash = parsed?.bundleHash;
    canonicalVerdict = parsed?.verdict;
  } catch {
    canonicalBundleHash = null;
    canonicalVerdict = null;
  }
  if (
    !evidence ||
    evidence.verdict !== 'pass' ||
    evidence.attempt_id !== attempt.attemptId ||
    evidence.attempt_lease_epoch !== attempt.epoch ||
    evidence.run_id !== runId ||
    evidence.node_run_id !== node.nodeRunId ||
    evidence.node_spec_hash !== node.nodeSpecHash ||
    evidence.attempt_status !== 'SUCCEEDED' ||
    evidence.attempt_result_digest !== evidence.bundle_hash ||
    !SHA256_PATTERN.test(evidence.bundle_hash) ||
    canonicalBundleHash !== evidence.bundle_hash ||
    canonicalVerdict !== 'pass'
  ) {
    throw schedulerError(
      'SCHEDULER_EVIDENCE_PROOF_INVALID',
      runId,
      `attempt '${attempt.attemptId}' lacks an exact passing immutable evidence proof`,
    );
  }
}

function ensureAttemptSucceededEvent(
  db: Db,
  identity: EventIdentity,
  node: PreparedSchedulerNode,
  attempt: AttemptLease,
  bundleHash: `sha256:${string}`,
  now: string,
): WorkflowEventEnvelope {
  const existing = readSingleTerminalEvent(db, 'attempt.succeeded', attempt.attemptId);
  if (existing) {
    assertStoredEventDigest(identity.runId, existing, 'resultDigest', bundleHash);
    return existing;
  }
  return appendAttemptEvent(
    db,
    identity,
    node,
    attempt,
    'attempt.succeeded',
    { resultDigest: bundleHash },
    now,
    () => undefined,
  );
}

function ensureNodeCompletedEvent(
  db: Db,
  identity: EventIdentity,
  node: WorkflowNodeDraft,
  row: NodeRunRow,
  attempt: AttemptRow,
  bundleHash: string,
  causationEventId: number,
  now: string,
): WorkflowEventEnvelope {
  const existing = readSingleNodeTerminalEvent(db, 'node.completed', row.id);
  if (existing) {
    assertStoredEventDigest(identity.runId, existing, 'outputDigest', bundleHash);
    if (row.status !== 'SUCCEEDED' || row.output_digest !== bundleHash) {
      throw schedulerError(
        'SCHEDULER_ATTEMPT_STATE_INVALID',
        identity.runId,
        `node '${node.nodeKey}' event and projection disagree`,
      );
    }
    return existing;
  }
  return appendNodeEvent(
    db,
    identity,
    node,
    row,
    attempt,
    'node.completed',
    { outputDigest: bundleHash },
    now,
    (_event, projection) => {
      const result = projection
        .prepare(
          `UPDATE node_runs
           SET status = 'SUCCEEDED', ended_at = ?, output_digest = ?,
               failure_code = NULL, failure_detail = NULL
           WHERE id = ? AND status IN ('PENDING', 'READY', 'RUNNING', 'WAITING_APPROVAL', 'SUCCEEDED')`,
        )
        .run(now, bundleHash, row.id);
      if (result.changes !== 1) {
        throw schedulerError(
          'SCHEDULER_ATTEMPT_STATE_INVALID',
          identity.runId,
          `node '${node.nodeKey}' cannot converge to SUCCEEDED`,
        );
      }
    },
    causationEventId,
  );
}

function ensureAttemptTerminalEvent(
  db: Db,
  runtime: PinnedRuntime,
  node: WorkflowNodeDraft,
  row: NodeRunRow,
  attempt: AttemptRow,
  now: string,
): WorkflowEventEnvelope {
  const eventType =
    attempt.status === 'FAILED'
      ? 'attempt.failed'
      : attempt.status === 'CANCELLED'
        ? 'attempt.cancelled'
        : 'attempt.uncertain';
  const existing = readSingleTerminalEvent(db, eventType, attempt.id);
  if (existing) return existing;
  const prepared = preparedNodeFromRows(runtime, node, row, attempt);
  const lease = completedAttemptLease(runtime.runId, row.id, attempt, now);
  return appendAttemptEvent(
    db,
    runtime,
    prepared,
    lease,
    eventType,
    attempt.status === 'FAILED'
      ? { failureCode: attempt.failure_code ?? 'attempt.failed' }
      : attempt.status === 'CANCELLED'
        ? { reasonCode: attempt.failure_code ?? 'attempt.cancelled' }
        : { reason: attempt.failure_code ?? 'attempt.uncertain' },
    now,
    () => undefined,
  );
}

function ensureNodeTerminalEvent(
  db: Db,
  runtime: PinnedRuntime,
  node: WorkflowNodeDraft,
  row: NodeRunRow,
  attempt: AttemptRow,
  expectedStatus: 'FAILED' | 'CANCELLED' | 'UNCERTAIN',
  eventType: 'node.failed' | 'node.cancelled' | 'node.uncertain',
  causationEventId: number,
  now: string,
): void {
  const existing = readSingleNodeTerminalEvent(db, eventType, row.id);
  if (existing) {
    if (row.status !== expectedStatus) {
      throw schedulerError(
        'SCHEDULER_ATTEMPT_STATE_INVALID',
        runtime.runId,
        `node '${node.nodeKey}' terminal event and projection disagree`,
      );
    }
    return;
  }
  appendNodeEvent(
    db,
    runtime,
    node,
    row,
    attempt,
    eventType,
    eventType === 'node.failed'
      ? { failureCode: attempt.failure_code ?? 'attempt.failed' }
      : eventType === 'node.cancelled'
        ? { reasonCode: attempt.failure_code ?? 'attempt.cancelled' }
        : { reason: attempt.failure_code ?? 'attempt.uncertain' },
    now,
    (_event, projection) => {
      const result = projection
        .prepare(
          `UPDATE node_runs
           SET status = ?, ended_at = ?, failure_code = ?, failure_detail = ?
           WHERE id = ? AND (
             status NOT IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'UNCERTAIN') OR status = ?
           )`,
        )
        .run(
          expectedStatus,
          now,
          attempt.failure_code,
          attempt.failure_detail,
          row.id,
          expectedStatus,
        );
      if (result.changes !== 1) {
        throw schedulerError(
          'SCHEDULER_ATTEMPT_STATE_INVALID',
          runtime.runId,
          `node '${node.nodeKey}' cannot converge to ${expectedStatus}`,
        );
      }
    },
    causationEventId,
  );
}

function appendAttemptEvent(
  db: Db,
  identity: EventIdentity,
  node: PreparedSchedulerNode,
  attempt: AttemptLease,
  type:
    | 'attempt.leased'
    | 'attempt.recovered'
    | 'attempt.started'
    | 'attempt.waiting'
    | 'attempt.succeeded'
    | 'attempt.failed'
    | 'attempt.cancelled'
    | 'attempt.uncertain',
  payload: Record<string, string | number>,
  now: string,
  project: (event: WorkflowEventEnvelope, db: Db) => void,
  causationEventId?: number,
): WorkflowEventEnvelope {
  return appendWorkflowEvent(
    db,
    {
      specVersion: 'beaver.event/v1',
      executionId: identity.executionId,
      runId: identity.runId,
      workflowVersionId: identity.workflowVersionId,
      irHash: identity.irHash,
      type,
      occurredAt: now,
      node: {
        logicalKey: node.nodeKey,
        nodeRunId: node.nodeRunId,
        attemptId: attempt.attemptId,
        ordinal: attempt.ordinal,
      },
      correlation: causationEventId === undefined ? {} : { causationEventId },
      source: 'scheduler:durable',
      payload,
    },
    { project },
  );
}

function appendNodeEvent(
  db: Db,
  identity: EventIdentity,
  node: WorkflowNodeDraft,
  row: NodeRunRow,
  attempt: AttemptRow | undefined,
  type:
    | 'node.ready'
    | 'node.started'
    | 'node.waiting'
    | 'node.completed'
    | 'node.failed'
    | 'node.cancelled'
    | 'node.uncertain',
  payload: Record<string, string | number>,
  now: string,
  project: (event: WorkflowEventEnvelope, db: Db) => void,
  causationEventId?: number,
): WorkflowEventEnvelope {
  return appendWorkflowEvent(
    db,
    {
      specVersion: 'beaver.event/v1',
      executionId: identity.executionId,
      runId: identity.runId,
      workflowVersionId: identity.workflowVersionId,
      irHash: identity.irHash,
      type,
      occurredAt: now,
      node: {
        logicalKey: node.nodeKey,
        nodeRunId: row.id,
        ...(attempt ? { attemptId: attempt.id, ordinal: attempt.ordinal } : {}),
      },
      correlation: causationEventId === undefined ? {} : { causationEventId },
      source: 'scheduler:durable',
      payload,
    },
    { project },
  );
}

function readSingleTerminalEvent(
  db: Db,
  type: string,
  attemptId: string,
): WorkflowEventEnvelope | undefined {
  const rows = db
    .prepare(
      `SELECT * FROM events
       WHERE spec_version = 'beaver.event/v1' AND type = ? AND attempt_id = ?
       ORDER BY id`,
    )
    .all(type, attemptId) as unknown[];
  if (rows.length > 1) {
    throw new Error(`duplicate terminal attempt event '${type}' for '${attemptId}'`);
  }
  return rows[0] ? workflowEventFromRow(EventRowSchema.parse(rows[0])) : undefined;
}

function readSingleNodeTerminalEvent(
  db: Db,
  type: string,
  nodeRunId: string,
): WorkflowEventEnvelope | undefined {
  const rows = db
    .prepare(
      `SELECT * FROM events
       WHERE spec_version = 'beaver.event/v1' AND type = ? AND node_run_id = ?
       ORDER BY id`,
    )
    .all(type, nodeRunId) as unknown[];
  if (rows.length > 1) {
    throw new Error(`duplicate terminal node event '${type}' for '${nodeRunId}'`);
  }
  return rows[0] ? workflowEventFromRow(EventRowSchema.parse(rows[0])) : undefined;
}

function assertStoredEventDigest(
  runId: string,
  event: WorkflowEventEnvelope,
  key: string,
  expected: string,
): void {
  if (event.payload[key] !== expected) {
    throw schedulerError(
      'SCHEDULER_ATTEMPT_STATE_INVALID',
      runId,
      `stored ${event.type} event disagrees on ${key}`,
    );
  }
}

function readNodeRunByKey(db: Db, runId: string, nodeKey: string): NodeRunRow | undefined {
  return db
    .prepare('SELECT * FROM node_runs WHERE run_id = ? AND node_key = ?')
    .get(runId, nodeKey) as NodeRunRow | undefined;
}

function requiredNodeRun(db: Db, runId: string, nodeKey: string): NodeRunRow {
  const row = readNodeRunByKey(db, runId, nodeKey);
  if (!row) {
    throw schedulerError(
      'SCHEDULER_NODE_MATERIALIZATION_COLLISION',
      runId,
      `node '${nodeKey}' is missing`,
    );
  }
  return row;
}

function readAttempt(db: Db, attemptId: string): AttemptRow | undefined {
  return db.prepare('SELECT * FROM node_attempts WHERE id = ?').get(attemptId) as
    | AttemptRow
    | undefined;
}

function readAttemptRequired(db: Db, attemptId: string, runId: string): AttemptRow {
  const attempt = readAttempt(db, attemptId);
  if (!attempt) {
    throw schedulerError(
      'SCHEDULER_ATTEMPT_STATE_INVALID',
      runId,
      `attempt '${attemptId}' is missing`,
    );
  }
  return attempt;
}

function readLatestAttempt(db: Db, nodeRunId: string): AttemptRow | undefined {
  return db
    .prepare('SELECT * FROM node_attempts WHERE node_run_id = ? ORDER BY ordinal DESC LIMIT 1')
    .get(nodeRunId) as AttemptRow | undefined;
}

function requiredNode(runtime: PinnedRuntime, nodeKey: string): WorkflowNodeDraft {
  const node = runtime.nodesByKey.get(nodeKey);
  if (!node) {
    throw schedulerError(
      'SCHEDULER_PINNED_IR_INVALID',
      runtime.runId,
      `node '${nodeKey}' is missing from pinned IR`,
    );
  }
  return node;
}

function asCoreNode(runId: string, node: WorkflowNodeDraft): CoreWorkflowNode {
  if (!(CORE_EXECUTOR_KINDS as readonly string[]).includes(node.kind)) {
    throw schedulerError(
      'SCHEDULER_NODE_KIND_UNSUPPORTED',
      runId,
      `node '${node.nodeKey}' kind '${node.kind}' has no core executor`,
    );
  }
  return node as CoreWorkflowNode;
}

function isAttemptClaimable(runId: string, attempt: AttemptRow, now: string): boolean {
  const ownerPresent = attempt.lease_owner !== null;
  const expiryPresent = attempt.lease_expires_at !== null;
  if (ownerPresent !== expiryPresent || (ownerPresent && attempt.lease_epoch < 1)) {
    throw schedulerError(
      'SCHEDULER_ATTEMPT_STATE_INVALID',
      runId,
      `attempt '${attempt.id}' has a corrupt lease tuple`,
    );
  }
  if (!ownerPresent) return true;
  const expiry = Date.parse(attempt.lease_expires_at ?? '');
  if (!Number.isFinite(expiry)) {
    throw schedulerError(
      'SCHEDULER_ATTEMPT_STATE_INVALID',
      runId,
      `attempt '${attempt.id}' has an invalid lease expiry`,
    );
  }
  return new Date(expiry).toISOString() <= now;
}

function isRetryable(node: WorkflowNodeDraft, attempt: AttemptRow): boolean {
  return (
    attempt.status === 'FAILED' &&
    attempt.ordinal < node.retry.maxAttempts &&
    node.retry.retryOn.includes(attempt.failure_code as WorkflowRetryReason)
  );
}

function retryAvailableAt(node: WorkflowNodeDraft, attempt: AttemptRow): string {
  const endedAt = attempt.ended_at;
  if (!endedAt || node.retry.backoff.kind === 'none') return endedAt ?? attempt.created_at;
  const endedMs = Date.parse(endedAt);
  if (!Number.isFinite(endedMs)) return '9999-12-31T23:59:59.999Z';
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
  return new Date(endedMs + delayMs).toISOString();
}

function preparedNodeFromRows(
  runtime: PinnedRuntime,
  node: WorkflowNodeDraft,
  row: NodeRunRow,
  attempt: AttemptRow,
): PreparedSchedulerNode {
  return deepFreeze({
    nodeRunId: row.id,
    nodeSpecHash: row.node_spec_hash as `sha256:${string}`,
    attemptId: attempt.id,
    idempotencyKey: attempt.idempotency_key as `sha256:${string}`,
    nodeKey: node.nodeKey,
    nodeIndex: row.node_index,
    ordinal: attempt.ordinal,
    recovered: true,
    node: asCoreNode(runtime.runId, node),
  });
}

function completedAttemptLease(
  runId: string,
  nodeRunId: string,
  attempt: AttemptRow,
  now: string,
): AttemptLease {
  return Object.freeze({
    kind: 'attempt',
    runId,
    nodeRunId,
    attemptId: attempt.id,
    ordinal: attempt.ordinal,
    status: 'RUNNING',
    owner: '<completed>',
    epoch: attempt.lease_epoch,
    expiresAt: attempt.ended_at ?? now,
    recovered: true,
    recoveryCount: 0,
  });
}

function eventIdentity(runtime: PinnedRuntime): EventIdentity {
  return {
    executionId: runtime.executionId,
    runId: runtime.runId,
    workflowVersionId: runtime.workflowVersionId,
    irHash: runtime.irHash,
  };
}

function schedulerError(
  code: DurableSchedulerErrorCode,
  runId: string,
  reason: string,
): DurableSchedulerError {
  return new DurableSchedulerError(code, runId, reason);
}

function normalizeSchedulerTimestamp(runId: string, value: string): string {
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) {
    throw schedulerError(
      'SCHEDULER_INVALID_ARGUMENT',
      runId,
      'scheduler timestamp must be a valid ISO-8601 instant',
    );
  }
  return new Date(milliseconds).toISOString();
}

function boundedErrorDetail(error: unknown): string {
  const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return digestOpaqueDetail(detail.slice(0, 100_000));
}

function digestOpaqueDetail(detail: string): string {
  return sha256Id(`beaver.scheduler-error-detail/v1\0${detail}`);
}

async function mapConcurrent<T, R>(
  values: readonly T[],
  concurrency: number,
  worker: (value: T) => Promise<R>,
): Promise<readonly R[]> {
  const results = new Array<R>(values.length);
  let cursor = 0;
  const workerCount = Math.min(concurrency, values.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const index = cursor;
        cursor += 1;
        if (index >= values.length) return;
        const value = values[index];
        if (value === undefined) return;
        results[index] = await worker(value);
      }
    }),
  );
  return results;
}
