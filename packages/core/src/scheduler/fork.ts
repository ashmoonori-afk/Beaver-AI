import { appendWorkflowEvent } from '../events/append.js';
import { insertRuntimeRun } from '../workspace/dao/runs.js';
import type { Db } from '../workspace/db.js';
import { withTransaction } from '../workspace/transaction.js';
import { canonicalJson, deepFreeze, sha256Id } from '../workflow/canonical-json.js';
import { CompiledWorkflowIRV1Schema, type CompiledWorkflowIRV1 } from '../workflow/schema.js';

import { deriveNodeRunIdentity } from './durable-scheduler.js';

const REFERENCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,254}$/;
const SHA256_PATTERN = /^sha256:[a-f0-9]{64}$/;
const FORKABLE_SOURCE_STATES = new Set(['COMPLETED', 'FAILED', 'ABORTED', 'PAUSED']);

export type WorkflowForkErrorCode =
  | 'FORK_INVALID_ARGUMENT'
  | 'FORK_SOURCE_NOT_FOUND'
  | 'FORK_SOURCE_INCOMPATIBLE'
  | 'FORK_SOURCE_NOT_QUIESCENT'
  | 'FORK_NODE_NOT_FOUND'
  | 'FORK_BOUNDARY_NOT_PROVEN'
  | 'FORK_SOURCE_PROOF_INVALID'
  | 'FORK_IDEMPOTENCY_CONFLICT';

export class WorkflowForkError extends Error {
  override readonly name = 'WorkflowForkError';

  constructor(
    readonly code: WorkflowForkErrorCode,
    readonly sourceRunId: string,
    readonly reason: string,
  ) {
    super(`${code}: ${sourceRunId}: ${reason}`);
  }
}

export interface ForkWorkflowRunInput {
  readonly sourceRunId: string;
  readonly atNodeKey: string;
  /** Stable caller request identity. The resulting child run ID is derived from it. */
  readonly idempotencyKey: string;
  readonly now: string;
}

export interface ReusedForkNode {
  readonly nodeKey: string;
  readonly childNodeRunId: string;
  readonly sourceNodeRunId: string;
  readonly sourceAttemptId: string;
  readonly sourceEvidenceBundleId: string;
  readonly nodeSpecHash: `sha256:${string}`;
  readonly outputDigest: `sha256:${string}`;
}

export interface ForkWorkflowRunResult {
  readonly schemaVersion: 'beaver.workflow-fork/v1';
  readonly forkId: string;
  readonly sourceRunId: string;
  readonly childRunId: string;
  readonly executionId: string;
  readonly workflowVersionId: string;
  readonly irHash: string;
  readonly atNodeKey: string;
  readonly requestDigest: `sha256:${string}`;
  readonly reusedNodes: readonly ReusedForkNode[];
  readonly rerunNodeKeys: readonly string[];
  readonly createdAt: string;
  readonly replayed: boolean;
}

interface SourceRunRow {
  readonly id: string;
  readonly project_id: string;
  readonly goal: string;
  readonly status: string;
  readonly execution_id: string | null;
  readonly workflow_version_id: string | null;
  readonly ir_hash: string | null;
  readonly runtime_schema_version: string;
  readonly lease_owner: string | null;
  readonly lease_epoch: number;
  readonly lease_expires_at: string | null;
  readonly parent_run_id: string | null;
  readonly fork_node_key: string | null;
  readonly ir_json: string | null;
  readonly version_ir_hash: string | null;
  readonly compiler_version: string | null;
  readonly policy_snapshot_hash: string | null;
  readonly adapter_id: string | null;
  readonly adapter_version: string | null;
  readonly normalized_draft_hash: string | null;
}

interface SourceNodeRow {
  readonly id: string;
  readonly run_id: string;
  readonly workflow_version_id: string;
  readonly node_key: string;
  readonly node_index: number;
  readonly kind: string;
  readonly node_spec_hash: string;
  readonly status: string;
  readonly output_digest: string | null;
}

interface SourceProofRow {
  readonly attempt_id: string;
  readonly attempt_status: string;
  readonly attempt_result_digest: string | null;
  readonly evidence_id: string;
  readonly evidence_bundle_hash: string;
  readonly evidence_verdict: string;
  readonly evidence_run_id: string;
  readonly evidence_node_run_id: string;
  readonly evidence_node_spec_hash: string;
}

interface ForkRow {
  readonly id: string;
  readonly idempotency_key: string;
  readonly request_digest: string;
  readonly source_run_id: string;
  readonly child_run_id: string;
  readonly at_node_key: string;
  readonly reused_node_keys_json: string;
  readonly rerun_node_keys_json: string;
  readonly canonical_json: string;
  readonly created_at: string;
}

interface ReusedRow {
  readonly child_node_run_id: string;
  readonly child_run_id: string;
  readonly source_run_id: string;
  readonly source_node_run_id: string;
  readonly source_attempt_id: string;
  readonly source_evidence_bundle_id: string;
  readonly node_key: string;
  readonly node_spec_hash: string;
  readonly output_digest: string;
}

interface LoadedSource {
  readonly row: SourceRunRow;
  readonly ir: CompiledWorkflowIRV1;
  readonly nodesByKey: ReadonlyMap<string, CompiledWorkflowIRV1['nodes'][number]>;
}

interface SourceProof {
  readonly node: SourceNodeRow;
  readonly attemptId: string;
  readonly evidenceBundleId: string;
  readonly outputDigest: `sha256:${string}`;
}

/**
 * Fork one immutable runtime at a proven committed node boundary.
 *
 * v1 deliberately accepts no workflow-input, route, prompt, or policy override.
 * Such an override needs compiler-produced dependency impact metadata; silently
 * trusting caller-provided affected-node lists would make unsafe reuse possible.
 */
export function forkWorkflowRun(db: Db, input: ForkWorkflowRunInput): ForkWorkflowRunResult {
  const sourceRunId = parseReference(input.sourceRunId, 'sourceRunId', input.sourceRunId);
  const atNodeKey = parseReference(input.atNodeKey, 'atNodeKey', sourceRunId);
  const idempotencyKey = parseReference(input.idempotencyKey, 'idempotencyKey', sourceRunId);
  const now = parseTimestamp(input.now, 'now', sourceRunId);
  const requestDigest = sha256Id(
    `beaver.workflow-fork-request/v1\0${canonicalJson({ sourceRunId, atNodeKey })}`,
  );

  return withTransaction(db, () => {
    const replay = readForkByIdempotencyKey(db, idempotencyKey);
    if (replay) {
      assertForkReplay(replay, sourceRunId, atNodeKey, requestDigest);
      return resultFromStoredFork(db, replay, true);
    }

    const source = loadSource(db, sourceRunId, now);
    if (!source.nodesByKey.has(atNodeKey)) {
      throw forkError('FORK_NODE_NOT_FOUND', sourceRunId, `node '${atNodeKey}' is not in the IR`);
    }
    // A user-selected boundary must itself already be evidence-proven even
    // though the child will rerun it. This prevents forking "from" an
    // uncommitted or merely claimed checkpoint.
    if (!readReusableProof(db, source, atNodeKey)) {
      throw forkError(
        'FORK_BOUNDARY_NOT_PROVEN',
        sourceRunId,
        `node '${atNodeKey}' has no exact passing evidence-bound output`,
      );
    }

    const rerun = downstreamClosure(source.ir, new Set([atNodeKey]));
    const proofs = new Map<string, SourceProof>();
    // Any node outside the requested closure that lacks a safe proof expands
    // the rerun closure, including all of its descendants. This is the
    // conservative convergence rule for partially completed source runs.
    for (const nodeKey of source.ir.topologicalOrder) {
      if (rerun.has(nodeKey)) continue;
      const proof = readReusableProof(db, source, nodeKey);
      if (proof) proofs.set(nodeKey, proof);
      else
        for (const affected of downstreamClosure(source.ir, new Set([nodeKey])))
          rerun.add(affected);
    }

    const reusedNodeKeys = source.ir.topologicalOrder.filter((nodeKey) => !rerun.has(nodeKey));
    const rerunNodeKeys = source.ir.topologicalOrder.filter((nodeKey) => rerun.has(nodeKey));
    for (const nodeKey of reusedNodeKeys) {
      const proof = proofs.get(nodeKey) ?? readReusableProof(db, source, nodeKey);
      if (!proof) {
        throw forkError(
          'FORK_SOURCE_PROOF_INVALID',
          sourceRunId,
          `reuse candidate '${nodeKey}' lost its proof during fork`,
        );
      }
      proofs.set(nodeKey, proof);
    }

    const childRunId = deterministicId('run-fork', idempotencyKey, requestDigest);
    const forkId = deterministicId('fork', idempotencyKey, requestDigest);
    insertRuntimeRun(db, {
      id: childRunId,
      project_id: source.row.project_id,
      goal: source.row.goal,
      status: 'PENDING',
      started_at: now,
      execution_id: required(source.row.execution_id),
      workflow_version_id: required(source.row.workflow_version_id),
      ir_hash: required(source.row.ir_hash),
      parent_run_id: sourceRunId,
      fork_node_key: atNodeKey,
    });

    const identity = {
      specVersion: 'beaver.event/v1' as const,
      executionId: required(source.row.execution_id),
      runId: childRunId,
      workflowVersionId: required(source.row.workflow_version_id),
      irHash: required(source.row.ir_hash),
      occurredAt: now,
    };
    const created = appendWorkflowEvent(
      db,
      {
        ...identity,
        type: 'run.created',
        correlation: {},
        source: 'scheduler:fork',
        payload: { goalDigest: sha256Id(source.row.goal) },
      },
      { project: () => undefined },
    );
    appendWorkflowEvent(
      db,
      {
        ...identity,
        type: 'run.forked',
        correlation: { causationEventId: created.id },
        source: 'scheduler:fork',
        payload: {
          sourceRunId,
          atNodeKey,
          forkId,
          requestDigest,
          reusedNodeKeys,
          rerunNodeKeys,
        },
      },
      { project: () => undefined },
    );

    const reused: ReusedForkNode[] = [];
    for (const [nodeIndex, nodeKey] of source.ir.topologicalOrder.entries()) {
      const node = source.nodesByKey.get(nodeKey);
      if (!node) throw forkError('FORK_SOURCE_INCOMPATIBLE', sourceRunId, 'IR node is missing');
      const childIdentity = deriveNodeRunIdentity({
        runId: childRunId,
        workflowVersionId: required(source.row.workflow_version_id),
        irHash: required(source.row.ir_hash),
        node,
      });
      const proof = proofs.get(nodeKey);
      db.prepare(
        `INSERT INTO node_runs
          (id, run_id, workflow_version_id, node_key, node_index, kind,
           node_spec_hash, status, created_at, ended_at, output_digest)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        childIdentity.nodeRunId,
        childRunId,
        required(source.row.workflow_version_id),
        nodeKey,
        nodeIndex,
        node.kind,
        childIdentity.nodeSpecHash,
        proof ? 'SUCCEEDED' : 'PENDING',
        now,
        proof ? now : null,
        proof?.outputDigest ?? null,
      );
      if (!proof) continue;

      const lineage = {
        childNodeRunId: childIdentity.nodeRunId,
        childRunId,
        sourceRunId,
        sourceNodeRunId: proof.node.id,
        sourceAttemptId: proof.attemptId,
        sourceEvidenceBundleId: proof.evidenceBundleId,
        nodeKey,
        nodeSpecHash: childIdentity.nodeSpecHash,
        outputDigest: proof.outputDigest,
        reusedAt: now,
      };
      db.prepare(
        `INSERT INTO fork_reused_nodes
          (child_node_run_id, child_run_id, source_run_id, source_node_run_id,
           source_attempt_id, source_evidence_bundle_id, node_key,
           node_spec_hash, output_digest, canonical_json, reused_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        lineage.childNodeRunId,
        lineage.childRunId,
        lineage.sourceRunId,
        lineage.sourceNodeRunId,
        lineage.sourceAttemptId,
        lineage.sourceEvidenceBundleId,
        lineage.nodeKey,
        lineage.nodeSpecHash,
        lineage.outputDigest,
        canonicalJson(lineage),
        lineage.reusedAt,
      );
      appendWorkflowEvent(
        db,
        {
          ...identity,
          type: 'node.completed',
          node: { logicalKey: nodeKey, nodeRunId: childIdentity.nodeRunId },
          correlation: { evidenceBundleId: proof.evidenceBundleId },
          source: 'scheduler:fork',
          payload: {
            outputDigest: proof.outputDigest,
            reused: true,
            sourceRunId,
            sourceNodeRunId: proof.node.id,
            sourceAttemptId: proof.attemptId,
          },
        },
        { project: () => undefined },
      );
      reused.push({
        nodeKey,
        childNodeRunId: childIdentity.nodeRunId,
        sourceNodeRunId: proof.node.id,
        sourceAttemptId: proof.attemptId,
        sourceEvidenceBundleId: proof.evidenceBundleId,
        nodeSpecHash: childIdentity.nodeSpecHash,
        outputDigest: proof.outputDigest,
      });
    }

    const forkRecord = {
      forkId,
      idempotencyKey,
      requestDigest,
      sourceRunId,
      childRunId,
      atNodeKey,
      reusedNodeKeys,
      rerunNodeKeys,
      createdAt: now,
    };
    db.prepare(
      `INSERT INTO workflow_forks
        (id, idempotency_key, request_digest, source_run_id, child_run_id,
         at_node_key, reused_node_keys_json, rerun_node_keys_json,
         canonical_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      forkId,
      idempotencyKey,
      requestDigest,
      sourceRunId,
      childRunId,
      atNodeKey,
      canonicalJson(reusedNodeKeys),
      canonicalJson(rerunNodeKeys),
      canonicalJson(forkRecord),
      now,
    );

    return deepFreeze({
      schemaVersion: 'beaver.workflow-fork/v1' as const,
      forkId,
      sourceRunId,
      childRunId,
      executionId: required(source.row.execution_id),
      workflowVersionId: required(source.row.workflow_version_id),
      irHash: required(source.row.ir_hash),
      atNodeKey,
      requestDigest,
      reusedNodes: reused,
      rerunNodeKeys,
      createdAt: now,
      replayed: false,
    });
  });
}

/** Validate the exact immutable proof for a scheduler-visible reused node. */
export function assertForkReusedNodeProof(
  db: Db,
  input: { readonly runId: string; readonly nodeRunId: string; readonly outputDigest: string },
): void {
  const row = db
    .prepare(
      `SELECT lineage.child_node_run_id, lineage.output_digest,
              child.status AS child_status, child.output_digest AS child_output,
              source.status AS source_status, source.output_digest AS source_output,
              attempt.status AS attempt_status, attempt.result_digest AS attempt_result,
              evidence.verdict, evidence.bundle_hash
       FROM fork_reused_nodes AS lineage
       JOIN node_runs AS child ON child.id = lineage.child_node_run_id
       JOIN node_runs AS source ON source.id = lineage.source_node_run_id
       JOIN node_attempts AS attempt ON attempt.id = lineage.source_attempt_id
       JOIN evidence_bundles AS evidence ON evidence.id = lineage.source_evidence_bundle_id
       WHERE lineage.child_run_id = ? AND lineage.child_node_run_id = ?`,
    )
    .get(input.runId, input.nodeRunId) as
    | {
        child_node_run_id: string;
        output_digest: string;
        child_status: string;
        child_output: string | null;
        source_status: string;
        source_output: string | null;
        attempt_status: string;
        attempt_result: string | null;
        verdict: string;
        bundle_hash: string;
      }
    | undefined;
  if (
    !row ||
    row.output_digest !== input.outputDigest ||
    row.child_status !== 'SUCCEEDED' ||
    row.child_output !== input.outputDigest ||
    row.source_status !== 'SUCCEEDED' ||
    row.source_output !== input.outputDigest ||
    row.attempt_status !== 'SUCCEEDED' ||
    row.attempt_result !== input.outputDigest ||
    row.verdict !== 'pass' ||
    row.bundle_hash !== input.outputDigest
  ) {
    throw forkError(
      'FORK_SOURCE_PROOF_INVALID',
      input.runId,
      `reused node '${input.nodeRunId}' has no exact immutable source proof`,
    );
  }
}

function loadSource(db: Db, sourceRunId: string, now: string): LoadedSource {
  const row = db
    .prepare(
      `SELECT run.id, run.project_id, run.goal, run.status, run.execution_id,
              run.workflow_version_id, run.ir_hash, run.runtime_schema_version,
              run.lease_owner, run.lease_epoch, run.lease_expires_at,
              run.parent_run_id, run.fork_node_key,
              version.ir_json, version.ir_hash AS version_ir_hash,
              version.compiler_version, version.policy_snapshot_hash,
              version.adapter_id, version.adapter_version,
              version.normalized_draft_hash
       FROM runs AS run
       LEFT JOIN workflow_versions AS version ON version.id = run.workflow_version_id
       WHERE run.id = ?`,
    )
    .get(sourceRunId) as SourceRunRow | undefined;
  if (!row) throw forkError('FORK_SOURCE_NOT_FOUND', sourceRunId, 'source run does not exist');
  if (
    row.runtime_schema_version !== 'beaver.runtime/v1' ||
    row.execution_id === null ||
    row.workflow_version_id === null ||
    row.ir_hash === null ||
    row.ir_json === null ||
    row.version_ir_hash !== row.ir_hash ||
    row.compiler_version === null ||
    row.policy_snapshot_hash === null ||
    row.adapter_id === null ||
    row.adapter_version === null ||
    row.normalized_draft_hash === null
  ) {
    throw forkError(
      'FORK_SOURCE_INCOMPATIBLE',
      sourceRunId,
      'source has no complete immutable v1 runtime identity',
    );
  }
  if (!FORKABLE_SOURCE_STATES.has(row.status)) {
    throw forkError(
      'FORK_SOURCE_NOT_QUIESCENT',
      sourceRunId,
      `source state ${row.status} is not forkable`,
    );
  }
  const ownerPresent = row.lease_owner !== null;
  const expiryPresent = row.lease_expires_at !== null;
  if (ownerPresent !== expiryPresent || (ownerPresent && row.lease_epoch < 1)) {
    throw forkError('FORK_SOURCE_INCOMPATIBLE', sourceRunId, 'source lease tuple is corrupt');
  }
  if (row.lease_expires_at !== null) {
    const expiry = parseTimestamp(row.lease_expires_at, 'stored lease expiry', sourceRunId);
    if (expiry > now) {
      throw forkError('FORK_SOURCE_NOT_QUIESCENT', sourceRunId, 'source still has a live owner');
    }
  }

  let ir: CompiledWorkflowIRV1;
  try {
    ir = CompiledWorkflowIRV1Schema.parse(JSON.parse(row.ir_json));
    if (canonicalJson(ir) !== row.ir_json) throw new Error('IR JSON is not canonical');
    const computed = sha256Id(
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
    if (computed !== row.ir_hash) throw new Error('IR hash does not bind its immutable inputs');
  } catch (error) {
    throw forkError(
      'FORK_SOURCE_INCOMPATIBLE',
      sourceRunId,
      error instanceof Error ? error.message : String(error),
    );
  }
  return deepFreeze({
    row,
    ir,
    nodesByKey: new Map(ir.nodes.map((node) => [node.nodeKey, node] as const)),
  });
}

function readReusableProof(db: Db, source: LoadedSource, nodeKey: string): SourceProof | null {
  const node = source.nodesByKey.get(nodeKey);
  if (!node) throw forkError('FORK_NODE_NOT_FOUND', source.row.id, `node '${nodeKey}' is missing`);
  const row = db
    .prepare('SELECT * FROM node_runs WHERE run_id = ? AND node_key = ?')
    .get(source.row.id, nodeKey) as SourceNodeRow | undefined;
  const expectedIndex = source.ir.topologicalOrder.indexOf(nodeKey);
  const expectedIdentity = deriveNodeRunIdentity({
    runId: source.row.id,
    workflowVersionId: required(source.row.workflow_version_id),
    irHash: required(source.row.ir_hash),
    node,
  });
  if (
    !row ||
    row.id !== expectedIdentity.nodeRunId ||
    row.workflow_version_id !== source.row.workflow_version_id ||
    row.node_index !== expectedIndex ||
    row.kind !== node.kind ||
    row.node_spec_hash !== expectedIdentity.nodeSpecHash
  ) {
    throw forkError(
      'FORK_SOURCE_PROOF_INVALID',
      source.row.id,
      `source node '${nodeKey}' does not match the pinned IR`,
    );
  }
  if (row.status !== 'SUCCEEDED') return null;
  if (row.output_digest === null || !SHA256_PATTERN.test(row.output_digest)) {
    throw forkError(
      'FORK_SOURCE_PROOF_INVALID',
      source.row.id,
      `source node '${nodeKey}' has no SHA-256 output`,
    );
  }
  const proofs = db
    .prepare(
      `SELECT attempt.id AS attempt_id, attempt.status AS attempt_status,
              attempt.result_digest AS attempt_result_digest,
              evidence.id AS evidence_id, evidence.bundle_hash AS evidence_bundle_hash,
              evidence.verdict AS evidence_verdict, evidence.run_id AS evidence_run_id,
              evidence.node_run_id AS evidence_node_run_id,
              evidence.node_spec_hash AS evidence_node_spec_hash
       FROM node_attempts AS attempt
       JOIN evidence_bundles AS evidence ON evidence.attempt_id = attempt.id
       WHERE attempt.node_run_id = ? AND attempt.status = 'SUCCEEDED'
       ORDER BY attempt.ordinal`,
    )
    .all(row.id) as unknown as SourceProofRow[];
  if (proofs.length !== 1) {
    throw forkError(
      'FORK_SOURCE_PROOF_INVALID',
      source.row.id,
      `source node '${nodeKey}' requires exactly one passing successful proof`,
    );
  }
  const proof = proofs[0]!;
  if (
    proof.attempt_status !== 'SUCCEEDED' ||
    proof.attempt_result_digest !== row.output_digest ||
    proof.evidence_bundle_hash !== row.output_digest ||
    proof.evidence_verdict !== 'pass' ||
    proof.evidence_run_id !== source.row.id ||
    proof.evidence_node_run_id !== row.id ||
    proof.evidence_node_spec_hash !== row.node_spec_hash
  ) {
    throw forkError(
      'FORK_SOURCE_PROOF_INVALID',
      source.row.id,
      `source node '${nodeKey}' evidence identity is inconsistent`,
    );
  }
  return deepFreeze({
    node: row,
    attemptId: proof.attempt_id,
    evidenceBundleId: proof.evidence_id,
    outputDigest: row.output_digest as `sha256:${string}`,
  });
}

function downstreamClosure(ir: CompiledWorkflowIRV1, seeds: ReadonlySet<string>): Set<string> {
  const closure = new Set(seeds);
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of ir.nodes) {
      if (!closure.has(node.nodeKey) && node.needs.some((dependency) => closure.has(dependency))) {
        closure.add(node.nodeKey);
        changed = true;
      }
    }
  }
  return closure;
}

function readForkByIdempotencyKey(db: Db, idempotencyKey: string): ForkRow | undefined {
  return db
    .prepare('SELECT * FROM workflow_forks WHERE idempotency_key = ?')
    .get(idempotencyKey) as ForkRow | undefined;
}

function assertForkReplay(
  row: ForkRow,
  sourceRunId: string,
  atNodeKey: string,
  requestDigest: string,
): void {
  if (
    row.source_run_id !== sourceRunId ||
    row.at_node_key !== atNodeKey ||
    row.request_digest !== requestDigest
  ) {
    throw forkError(
      'FORK_IDEMPOTENCY_CONFLICT',
      sourceRunId,
      'idempotency key is already bound to a different fork request',
    );
  }
}

function resultFromStoredFork(db: Db, row: ForkRow, replayed: boolean): ForkWorkflowRunResult {
  const child = db
    .prepare(
      `SELECT execution_id, workflow_version_id, ir_hash
       FROM runs WHERE id = ? AND parent_run_id = ? AND fork_node_key = ?`,
    )
    .get(row.child_run_id, row.source_run_id, row.at_node_key) as
    | { execution_id: string; workflow_version_id: string; ir_hash: string }
    | undefined;
  if (!child) {
    throw forkError(
      'FORK_SOURCE_PROOF_INVALID',
      row.source_run_id,
      'stored child identity is absent',
    );
  }
  const reusedRows = db
    .prepare('SELECT * FROM fork_reused_nodes WHERE child_run_id = ? ORDER BY node_key')
    .all(row.child_run_id) as unknown as ReusedRow[];
  const reusedNodes = reusedRows.map((lineage) => ({
    nodeKey: lineage.node_key,
    childNodeRunId: lineage.child_node_run_id,
    sourceNodeRunId: lineage.source_node_run_id,
    sourceAttemptId: lineage.source_attempt_id,
    sourceEvidenceBundleId: lineage.source_evidence_bundle_id,
    nodeSpecHash: lineage.node_spec_hash as `sha256:${string}`,
    outputDigest: lineage.output_digest as `sha256:${string}`,
  }));
  const reusedNodeKeys = parseStringArray(row.reused_node_keys_json, row.source_run_id);
  if (
    canonicalJson(reusedNodes.map(({ nodeKey }) => nodeKey).sort()) !==
    canonicalJson([...reusedNodeKeys].sort())
  ) {
    throw forkError(
      'FORK_SOURCE_PROOF_INVALID',
      row.source_run_id,
      'stored reused-node list disagrees with lineage rows',
    );
  }
  return deepFreeze({
    schemaVersion: 'beaver.workflow-fork/v1' as const,
    forkId: row.id,
    sourceRunId: row.source_run_id,
    childRunId: row.child_run_id,
    executionId: child.execution_id,
    workflowVersionId: child.workflow_version_id,
    irHash: child.ir_hash,
    atNodeKey: row.at_node_key,
    requestDigest: row.request_digest as `sha256:${string}`,
    reusedNodes,
    rerunNodeKeys: parseStringArray(row.rerun_node_keys_json, row.source_run_id),
    createdAt: row.created_at,
    replayed,
  });
}

function parseStringArray(value: string, sourceRunId: string): readonly string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== 'string'))
      throw new Error();
    return parsed as string[];
  } catch {
    throw forkError('FORK_SOURCE_PROOF_INVALID', sourceRunId, 'stored fork key list is invalid');
  }
}

function deterministicId(kind: string, idempotencyKey: string, digest: string): string {
  const hash = sha256Id(`beaver.${kind}/v1\0${canonicalJson({ idempotencyKey, digest })}`);
  return `${kind}:${hash.slice('sha256:'.length)}`;
}

function required(value: string | null): string {
  if (value === null) throw new Error('required runtime identity is absent');
  return value;
}

function parseReference(value: string, field: string, sourceRunId: string): string {
  if (typeof value !== 'string' || !REFERENCE_PATTERN.test(value)) {
    throw forkError('FORK_INVALID_ARGUMENT', sourceRunId, `${field} is not a valid reference`);
  }
  return value;
}

function parseTimestamp(value: string, field: string, sourceRunId: string): string {
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) {
    throw forkError('FORK_INVALID_ARGUMENT', sourceRunId, `${field} is not an ISO-8601 instant`);
  }
  return new Date(milliseconds).toISOString();
}

function forkError(
  code: WorkflowForkErrorCode,
  sourceRunId: string,
  reason: string,
): WorkflowForkError {
  return new WorkflowForkError(code, sourceRunId, reason);
}
