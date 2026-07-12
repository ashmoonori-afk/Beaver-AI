import { afterEach, describe, expect, it } from 'vitest';

import { claimRunLease } from '../runtime/lease.js';
import { closeDb, openDb, type Db } from '../workspace/db.js';
import { runMigrations } from '../workspace/migrate.js';
import { canonicalJson, sha256Id } from '../workflow/canonical-json.js';
import { compileWorkflowV1 } from '../workflow/compiler.js';
import { persistCompiledWorkflowRun } from '../workflow/persist.js';
import {
  WORKFLOW_CAPABILITIES,
  WORKFLOW_DATA_CLASSES,
  WORKFLOW_NODE_KINDS,
} from '../workflow/schema.js';

import {
  deriveAttemptIdentity,
  deriveNodeRunIdentity,
  prepareSchedulerTick,
} from './durable-scheduler.js';
import { forkWorkflowRun } from './fork.js';

const T0 = '2026-07-13T00:00:00.000Z';
const T1 = '2026-07-13T00:00:01.000Z';
const T2 = '2026-07-13T00:00:02.000Z';
const T20 = '2026-07-13T00:00:20.000Z';
const opened: Db[] = [];

afterEach(() => {
  for (const db of opened.splice(0)) closeDb(db);
});

function digest(value: string): `sha256:${string}` {
  return sha256Id(value);
}

function workflowDocument() {
  return {
    apiVersion: 'beaver.ai/v1',
    kind: 'Workflow',
    metadata: { name: 'fork-fixture' },
    spec: {
      nodes: {
        a: { kind: 'agent', role: 'coder', prompt: 'A' },
        b: { kind: 'agent', role: 'coder', prompt: 'B', needs: ['a'] },
        c: { kind: 'agent', role: 'coder', prompt: 'C', needs: ['b'] },
      },
    },
  };
}

function fixture(): { db: Db; sourceSnapshot: string } {
  const db = openDb({ path: ':memory:' });
  opened.push(db);
  runMigrations(db);
  db.prepare(
    "INSERT INTO projects (id, name, root_path, created_at) VALUES ('project-1', 'p', '/repo', ?)",
  ).run(T0);
  const document = workflowDocument();
  const bundle = compileWorkflowV1({
    sourceDocument: document,
    sourceSnapshot: {
      artifactId: 'source-1',
      kind: 'workflow',
      format: 'json',
      bodyUtf8: JSON.stringify(document),
    },
    policySnapshot: {
      snapshotId: 'policy-1',
      maxParallel: 8,
      maxAttemptsPerNode: 5,
      maxTimeoutMs: 600_000,
      maxMapItems: 10,
      maxMapConcurrency: 2,
      allowedNodeKinds: [...WORKFLOW_NODE_KINDS],
      allowedDataClasses: [...WORKFLOW_DATA_CLASSES],
    },
    capabilitySnapshot: {
      snapshotId: 'capability-1',
      availableCapabilities: [...WORKFLOW_CAPABILITIES],
      availableCredentialRefs: [],
    },
  });
  persistCompiledWorkflowRun(db, {
    projectId: 'project-1',
    definitionId: 'definition-1',
    workflowVersionId: 'workflow-version-1',
    workflowVersion: 1,
    runId: 'source-run',
    executionId: 'execution-1',
    goal: 'Run the fork fixture',
    startedAt: T0,
    bundle,
  });

  db.exec('DROP TRIGGER evidence_bundles_contract_insert');
  for (const [nodeIndex, nodeKey] of bundle.ir.topologicalOrder.entries()) {
    const node = bundle.ir.nodes.find((candidate) => candidate.nodeKey === nodeKey);
    if (!node) throw new Error('fixture node missing');
    const nodeIdentity = deriveNodeRunIdentity({
      runId: 'source-run',
      workflowVersionId: 'workflow-version-1',
      irHash: bundle.irHash,
      node,
    });
    const attemptIdentity = deriveAttemptIdentity({
      runId: 'source-run',
      nodeRunId: nodeIdentity.nodeRunId,
      nodeSpecHash: nodeIdentity.nodeSpecHash,
      ordinal: 1,
    });
    const outputDigest = digest(`output:${nodeKey}`);
    db.prepare(
      `INSERT INTO node_runs
        (id, run_id, workflow_version_id, node_key, node_index, kind,
         node_spec_hash, status, created_at, ready_at, started_at, ended_at,
         output_digest)
       VALUES (?, 'source-run', 'workflow-version-1', ?, ?, ?, ?,
               'SUCCEEDED', ?, ?, ?, ?, ?)`,
    ).run(
      nodeIdentity.nodeRunId,
      nodeKey,
      nodeIndex,
      node.kind,
      nodeIdentity.nodeSpecHash,
      T0,
      T0,
      T0,
      T1,
      outputDigest,
    );
    db.prepare(
      `INSERT INTO node_attempts
        (id, node_run_id, ordinal, idempotency_key, status, lease_epoch,
         heartbeat_at, created_at, started_at, ended_at, result_digest)
       VALUES (?, ?, 1, ?, 'SUCCEEDED', 1, ?, ?, ?, ?, ?)`,
    ).run(
      attemptIdentity.attemptId,
      nodeIdentity.nodeRunId,
      attemptIdentity.idempotencyKey,
      T1,
      T0,
      T0,
      T1,
      outputDigest,
    );

    const workspaceId = `workspace-${nodeKey}`;
    const worktree = `/repo/.beaver/worktrees/${nodeKey}`;
    db.prepare(
      `INSERT INTO attempt_workspaces
        (id, attempt_id, repo_root_realpath, worktree_path, branch, base_commit,
         status, created_at, updated_at)
       VALUES (?, ?, '/repo', ?, ?, ?, 'UNCERTAIN', ?, ?)`,
    ).run(
      workspaceId,
      attemptIdentity.attemptId,
      worktree,
      `fork/${nodeKey}`,
      'a'.repeat(40),
      T0,
      T0,
    );
    db.prepare(
      `UPDATE attempt_workspaces
       SET status = 'COMMITTED', worktree_realpath = worktree_path,
           record_hash = ?, base_tree = ?, head_commit = ?, tree_hash = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      digest(`workspace:${nodeKey}`),
      'b'.repeat(40),
      'c'.repeat(40),
      'd'.repeat(40),
      T1,
      workspaceId,
    );

    const evidenceId = `evidence-${nodeKey}`;
    db.prepare(
      `INSERT INTO evidence_bundles
        (id, bundle_hash, schema_version, analyzer_version,
         workflow_version_id, ir_hash, run_id, execution_id,
         node_run_id, node_key, node_spec_hash, obligations_hash,
         policy_snapshot_hash, attempt_id, attempt_ordinal,
         attempt_idempotency_key, attempt_lease_epoch,
         workspace_id, workspace_generation, workspace_record_hash,
         workspace_root_realpath_hash, base_commit, base_tree, head_commit, head_tree,
         evidence_subject_hash, verification_policy_hash, change_manifest_hash,
         provider_provenance_hash, artifact_manifest_hash, integration_snapshot_hash,
         verdict, canonical_json, created_at)
       VALUES (?, ?, 'beaver.evidence-bundle/v1', 'fixture-analyzer',
               'workflow-version-1', ?, 'source-run', 'execution-1',
               ?, ?, ?, ?, ?, ?, 1, ?, 1,
               ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL,
               'pass', ?, ?)`,
    ).run(
      evidenceId,
      outputDigest,
      bundle.irHash,
      nodeIdentity.nodeRunId,
      nodeKey,
      nodeIdentity.nodeSpecHash,
      digest(`obligations:${nodeKey}`),
      bundle.policySnapshotHash,
      attemptIdentity.attemptId,
      attemptIdentity.idempotencyKey,
      workspaceId,
      digest(`workspace:${nodeKey}`),
      digest(`realpath:${nodeKey}`),
      'a'.repeat(40),
      'b'.repeat(40),
      'c'.repeat(40),
      'd'.repeat(40),
      digest(`subject:${nodeKey}`),
      digest(`verify:${nodeKey}`),
      digest(`change:${nodeKey}`),
      digest(`provider:${nodeKey}`),
      digest(`artifact:${nodeKey}`),
      canonicalJson({ bundleHash: outputDigest, verdict: 'pass' }),
      T1,
    );
  }
  db.prepare("UPDATE runs SET status = 'COMPLETED', ended_at = ? WHERE id = 'source-run'").run(T1);
  return { db, sourceSnapshot: snapshotSource(db) };
}

function snapshotSource(db: Db): string {
  return canonicalJson({
    run: db.prepare("SELECT * FROM runs WHERE id = 'source-run'").get(),
    nodes: db
      .prepare("SELECT * FROM node_runs WHERE run_id = 'source-run' ORDER BY node_index")
      .all(),
    attempts: db
      .prepare(
        `SELECT attempt.* FROM node_attempts AS attempt
         JOIN node_runs AS node ON node.id = attempt.node_run_id
         WHERE node.run_id = 'source-run' ORDER BY node.node_index, attempt.ordinal`,
      )
      .all(),
    evidence: db
      .prepare("SELECT * FROM evidence_bundles WHERE run_id = 'source-run' ORDER BY node_key")
      .all(),
    events: db.prepare("SELECT * FROM events WHERE run_id = 'source-run' ORDER BY id").all(),
  });
}

describe('forkWorkflowRun', () => {
  it('reuses only evidence-proven upstream nodes and leaves the source byte-identical', () => {
    const target = fixture();
    const result = forkWorkflowRun(target.db, {
      sourceRunId: 'source-run',
      atNodeKey: 'b',
      idempotencyKey: 'fork-request-1',
      now: T2,
    });

    expect(result).toMatchObject({
      sourceRunId: 'source-run',
      executionId: 'execution-1',
      atNodeKey: 'b',
      rerunNodeKeys: ['b', 'c'],
      replayed: false,
    });
    expect(result.reusedNodes.map(({ nodeKey }) => nodeKey)).toEqual(['a']);
    expect(snapshotSource(target.db)).toBe(target.sourceSnapshot);
    expect(
      target.db
        .prepare('SELECT node_key, status FROM node_runs WHERE run_id = ? ORDER BY node_index')
        .all(result.childRunId),
    ).toEqual([
      { node_key: 'a', status: 'SUCCEEDED' },
      { node_key: 'b', status: 'PENDING' },
      { node_key: 'c', status: 'PENDING' },
    ]);
    expect(
      target.db
        .prepare('SELECT type FROM events WHERE run_id = ? ORDER BY id')
        .all(result.childRunId),
    ).toEqual([{ type: 'run.created' }, { type: 'run.forked' }, { type: 'node.completed' }]);

    const lease = claimRunLease(target.db, {
      runId: result.childRunId,
      owner: 'fork-worker',
      now: T2,
      ttlMs: 10_000,
      eligibleStatuses: ['PENDING'],
    });
    const prepared = prepareSchedulerTick(target.db, { runLease: lease, now: T2 });
    expect(prepared.ready.map(({ nodeKey }) => nodeKey)).toEqual(['b']);
  });

  it('converges an identical idempotent replay and rejects key reuse with another boundary', () => {
    const target = fixture();
    const first = forkWorkflowRun(target.db, {
      sourceRunId: 'source-run',
      atNodeKey: 'b',
      idempotencyKey: 'fork-request-1',
      now: T2,
    });
    const replay = forkWorkflowRun(target.db, {
      sourceRunId: 'source-run',
      atNodeKey: 'b',
      idempotencyKey: 'fork-request-1',
      now: T20,
    });
    expect(replay).toEqual({ ...first, replayed: true });
    expect(target.db.prepare('SELECT count(*) AS count FROM workflow_forks').get()).toEqual({
      count: 1,
    });
    expect(target.db.prepare('SELECT count(*) AS count FROM runs').get()).toEqual({ count: 2 });

    expect(() =>
      forkWorkflowRun(target.db, {
        sourceRunId: 'source-run',
        atNodeKey: 'c',
        idempotencyKey: 'fork-request-1',
        now: T20,
      }),
    ).toThrowError(expect.objectContaining({ code: 'FORK_IDEMPOTENCY_CONFLICT' }));
  });

  it('rejects an unproven selected boundary without creating a child', () => {
    const target = fixture();
    target.db
      .prepare(
        "UPDATE node_runs SET status = 'FAILED', output_digest = NULL WHERE run_id = 'source-run' AND node_key = 'b'",
      )
      .run();

    expect(() =>
      forkWorkflowRun(target.db, {
        sourceRunId: 'source-run',
        atNodeKey: 'b',
        idempotencyKey: 'fork-request-unproven',
        now: T2,
      }),
    ).toThrowError(expect.objectContaining({ code: 'FORK_BOUNDARY_NOT_PROVEN' }));
    expect(target.db.prepare('SELECT count(*) AS count FROM runs').get()).toEqual({ count: 1 });
  });

  it('rejects a source with a live owner even if its status is terminal', () => {
    const target = fixture();
    target.db
      .prepare(
        "UPDATE runs SET lease_owner = 'stale-process', lease_epoch = 1, lease_expires_at = ? WHERE id = 'source-run'",
      )
      .run(T20);

    expect(() =>
      forkWorkflowRun(target.db, {
        sourceRunId: 'source-run',
        atNodeKey: 'b',
        idempotencyKey: 'fork-request-live',
        now: T2,
      }),
    ).toThrowError(expect.objectContaining({ code: 'FORK_SOURCE_NOT_QUIESCENT' }));
  });
});
