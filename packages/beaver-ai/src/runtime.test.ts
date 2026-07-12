import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CORE_EXECUTOR_KINDS,
  WORKFLOW_DATA_CLASSES,
  canonicalJson,
  closeDb,
  createExecutorRegistry,
  getRun,
  insertRuntimeRun,
  openDb,
  post,
  sha256Id,
  type CommitPassingEvidence,
  type CompiledWorkflowBundleV1,
  type CoreNodeExecutor,
  type ExecutorRegistry,
  type NodeExecutorContext,
  type NodeExecutorOutcome,
  type WorkflowCapabilitySnapshotV1,
  type WorkflowCompilePolicySnapshotV1,
  type WorkflowEventEnvelope,
  type WorkflowSourceV1Input,
} from '@beaver-ai/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BeaverRuntimeError, BeaverRuntimeV1, type CompileCheckRequest } from './runtime.js';

const T0 = '2026-07-13T00:00:00.000Z';
const T2 = '2026-07-13T00:00:02.000Z';
const T4 = '2026-07-13T00:00:04.000Z';

let rootPath: string;
let dbPath: string;
let now: string;

beforeEach(() => {
  rootPath = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-headless-v1-'));
  dbPath = path.join(rootPath, '.beaver', 'beaver.db');
  now = T0;
});

afterEach(() => {
  fs.rmSync(rootPath, { recursive: true, force: true });
});

function source(): WorkflowSourceV1Input {
  return {
    apiVersion: 'beaver.ai/v1',
    kind: 'Workflow',
    metadata: { name: 'headless-fixture' },
    spec: {
      policy: {
        maxParallel: 1,
        dataClass: 'source-code',
        approval: 'medium-risk-and-above',
      },
      nodes: {
        work: {
          kind: 'agent',
          role: 'coder',
          prompt: 'Execute the durable fixture.',
        },
      },
    },
  };
}

function policy(): WorkflowCompilePolicySnapshotV1 {
  return {
    snapshotId: 'headless-policy-v1',
    maxParallel: 4,
    maxAttemptsPerNode: 3,
    maxTimeoutMs: 600_000,
    maxMapItems: 100,
    maxMapConcurrency: 4,
    allowedNodeKinds: [...CORE_EXECUTOR_KINDS],
    allowedDataClasses: [...WORKFLOW_DATA_CLASSES],
    minimumApproval: 'medium-risk-and-above',
    modelPolicyIds: [],
    commandPolicyIds: [],
    pathPolicyIds: [],
    subworkflowPins: [],
  };
}

function capabilities(): WorkflowCapabilitySnapshotV1 {
  return {
    snapshotId: 'headless-capabilities-v1',
    availableCapabilities: [],
    availableCredentialRefs: [],
  };
}

function compileRequest(mode: 'check-only' = 'check-only'): CompileCheckRequest {
  const document = source();
  return {
    mode,
    sourceDocument: document,
    sourceSnapshot: {
      artifactId: 'headless-source-v1',
      kind: 'workflow',
      format: 'json',
      bodyUtf8: JSON.stringify(document),
    },
    policySnapshot: policy(),
    capabilitySnapshot: capabilities(),
  };
}

function registryWith(
  execute: (context: NodeExecutorContext) => NodeExecutorOutcome | Promise<NodeExecutorOutcome>,
): ExecutorRegistry {
  return createExecutorRegistry(
    CORE_EXECUTOR_KINDS.map(
      (kind): CoreNodeExecutor => ({
        kind,
        execute,
      }),
    ),
  );
}

const unusedEvidenceCommitter: CommitPassingEvidence = () => {
  throw new Error('evidence committer must not be called by this fixture');
};

function runtime(
  execute: (context: NodeExecutorContext) => NodeExecutorOutcome | Promise<NodeExecutorOutcome>,
): BeaverRuntimeV1 {
  return new BeaverRuntimeV1({
    rootPath,
    dbPath,
    registry: registryWith(execute),
    commitPassingEvidence: unusedEvidenceCommitter,
    now: () => now,
    ownerPrefix: 'headless-test',
    runLeaseTtlMs: 500,
    attemptLeaseTtlMs: 500,
    maxConcurrency: 1,
    maxTicks: 10,
  });
}

function ledgerCounts() {
  const db = openDb({ path: dbPath, wal: false });
  try {
    const count = (table: string): number => {
      const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number };
      return row.count;
    };
    return {
      runs: count('runs'),
      events: count('events'),
      providerInvocations: count('provider_invocations'),
      usageObservations: count('usage_observations'),
      workspaces: count('attempt_workspaces'),
      effects: count('effect_receipts'),
    };
  } finally {
    closeDb(db);
  }
}

describe('BeaverRuntimeV1 composition boundary', () => {
  it('does not create a database on read and rejects a partial migration ledger', () => {
    const headless = runtime(() => ({ status: 'WAITING', reasonCode: 'fixture.wait' }));

    expect(headless.compile(compileRequest()).report.valid).toBe(true);
    expect(fs.existsSync(dbPath)).toBe(false);
    expect(() => headless.inspect('run-missing')).toThrowError(
      expect.objectContaining<Partial<BeaverRuntimeError>>({ code: 'HEADLESS_NOT_INITIALIZED' }),
    );
    expect(fs.existsSync(dbPath)).toBe(false);

    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const partial = openDb({ path: dbPath });
    partial.exec('CREATE TABLE _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    closeDb(partial);

    expect(() => headless.inspect('run-missing')).toThrowError(
      expect.objectContaining<Partial<BeaverRuntimeError>>({ code: 'HEADLESS_NOT_INITIALIZED' }),
    );

    const forgedMarker = openDb({ path: dbPath, wal: false });
    forgedMarker
      .prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)')
      .run('012_terminal_event_guard', T0);
    closeDb(forgedMarker);
    expect(() => headless.inspect('run-missing')).toThrowError(
      expect.objectContaining<Partial<BeaverRuntimeError>>({ code: 'HEADLESS_NOT_INITIALIZED' }),
    );
  });

  it('canonicalizes a symlink root before deriving the project and default DB identities', () => {
    const alias = `${rootPath}-alias`;
    fs.symlinkSync(rootPath, alias, 'dir');
    try {
      const options = {
        registry: registryWith(() => ({ status: 'WAITING' as const, reasonCode: 'fixture.wait' })),
        commitPassingEvidence: unusedEvidenceCommitter,
        now: () => now,
      };
      const throughAlias = new BeaverRuntimeV1({ ...options, rootPath: alias });
      const throughRealPath = new BeaverRuntimeV1({ ...options, rootPath });

      expect(throughAlias.rootPath).toBe(fs.realpathSync.native(rootPath));
      expect(throughAlias.dbPath).toBe(throughRealPath.dbPath);
      expect(throughAlias.initialize().project.id).toBe(throughRealPath.initialize().project.id);
    } finally {
      fs.rmSync(alias, { force: true });
    }
  });

  it('initializes idempotently and keeps check-only compilation side-effect free', () => {
    const execute = vi.fn(() => ({ status: 'WAITING' as const, reasonCode: 'fixture.wait' }));
    const headless = runtime(execute);

    const first = headless.initialize();
    const second = headless.initialize();
    expect(first.project.id).toBe(second.project.id);
    expect(first.migrations.applied.length).toBeGreaterThan(0);
    expect(second.migrations.applied).toEqual([]);

    const before = ledgerCounts();
    const checked = headless.compile(compileRequest());
    const after = ledgerCounts();

    expect(checked.report).toMatchObject({
      valid: true,
      nodeCount: 1,
      topologicalOrder: ['work'],
      writes: {
        runs: 0,
        events: 0,
        providerInvocations: 0,
        usageObservations: 0,
        workspaces: 0,
        gitEffects: 0,
      },
    });
    expect(after).toEqual(before);
    expect(execute).not.toHaveBeenCalled();
  });

  it('rejects unsupported compile modes and structurally forged partial registries', () => {
    const headless = runtime(() => ({ status: 'WAITING', reasonCode: 'fixture.wait' }));
    headless.initialize();

    expect(() =>
      headless.compile({ ...compileRequest(), mode: 'execute' } as unknown as CompileCheckRequest),
    ).toThrowError(
      expect.objectContaining<Partial<BeaverRuntimeError>>({
        code: 'HEADLESS_EXECUTION_UNSUPPORTED',
      }),
    );

    expect(
      () =>
        new BeaverRuntimeV1({
          rootPath,
          dbPath,
          registry: {
            kinds: ['agent'],
            get: () => ({
              kind: 'agent',
              execute: () => ({ status: 'WAITING', reasonCode: 'fixture.wait' }),
            }),
          } as unknown as ExecutorRegistry,
          commitPassingEvidence: unusedEvidenceCommitter,
        }),
    ).toThrowError(
      expect.objectContaining<Partial<BeaverRuntimeError>>({ code: 'HEADLESS_REGISTRY_INVALID' }),
    );
  });

  it('rejects caller-rehashed compiler and source-adapter identities before persistence', async () => {
    const headless = runtime(() => ({ status: 'FAILED', failureCode: 'fixture.failed' }));
    headless.initialize();
    const checked = headless.compile(compileRequest());
    const forgedCompiler = structuredClone(checked.bundle) as unknown as Record<string, unknown>;
    forgedCompiler.compilerVersion = 'attacker.workflow-compiler/999';
    forgedCompiler.irHash = sha256Id(
      canonicalJson({
        compilerVersion: forgedCompiler.compilerVersion,
        policySnapshotHash: forgedCompiler.policySnapshotHash,
        adapter: forgedCompiler.adapter,
        ir: forgedCompiler.ir,
      }),
    );

    await expect(
      headless.start({
        requestId: 'forged-compiler',
        goal: 'Must not persist',
        bundle: forgedCompiler as unknown as CompiledWorkflowBundleV1,
      }),
    ).rejects.toMatchObject({ code: 'HEADLESS_EXECUTION_UNSUPPORTED' });

    const forgedAdapter = structuredClone(checked.bundle) as unknown as Record<string, unknown>;
    forgedAdapter.adapter = {
      ...(forgedAdapter.adapter as object),
      id: 'attacker.source-adapter',
    };
    forgedAdapter.irHash = sha256Id(
      canonicalJson({
        compilerVersion: forgedAdapter.compilerVersion,
        policySnapshotHash: forgedAdapter.policySnapshotHash,
        adapter: forgedAdapter.adapter,
        ir: forgedAdapter.ir,
      }),
    );
    await expect(
      headless.start({
        requestId: 'forged-adapter',
        goal: 'Must not persist',
        bundle: forgedAdapter as unknown as CompiledWorkflowBundleV1,
      }),
    ).rejects.toMatchObject({ code: 'HEADLESS_EXECUTION_UNSUPPORTED' });
    expect(ledgerCounts().runs).toBe(0);
  });

  it('recovers PENDING start and fork identities after a persist-before-lease fault', async () => {
    const execute = vi.fn(() => ({ status: 'FAILED' as const, failureCode: 'fixture.failed' }));
    const headless = runtime(execute);
    headless.initialize();
    const checked = headless.compile(compileRequest());

    const db = openDb({ path: dbPath });
    try {
      db.exec(`
        CREATE TRIGGER test_fail_fresh_run_claim
        BEFORE UPDATE OF lease_owner ON runs
        WHEN OLD.status = 'PENDING' AND NEW.lease_owner IS NOT NULL
        BEGIN
          SELECT RAISE(ABORT, 'simulated persist-before-lease crash');
        END;
      `);
    } finally {
      closeDb(db);
    }

    await expect(
      headless.start({
        requestId: 'persisted-before-crash',
        goal: 'Recover the PENDING run',
        bundle: checked.bundle,
      }),
    ).rejects.toThrow('simulated persist-before-lease crash');

    const repair = openDb({ path: dbPath });
    let pendingRunId: string;
    let forkChildId: string;
    try {
      repair.exec('DROP TRIGGER test_fail_fresh_run_claim');
      const source = repair.prepare("SELECT * FROM runs WHERE status = 'PENDING'").get() as {
        id: string;
        project_id: string;
        execution_id: string;
        workflow_version_id: string;
        ir_hash: string;
      };
      pendingRunId = source.id;
      forkChildId = 'run-fork-pending-fixture';
      insertRuntimeRun(repair, {
        id: forkChildId,
        project_id: source.project_id,
        goal: 'Recover a PENDING fork child',
        status: 'PENDING',
        started_at: T0,
        execution_id: source.execution_id,
        workflow_version_id: source.workflow_version_id,
        ir_hash: source.ir_hash,
        parent_run_id: source.id,
        fork_node_key: 'work',
      });
      const requestDigest = sha256Id('pending-fork-request');
      const forkId = 'fork-pending-fixture';
      const idempotencyKey = 'pending-fork-key';
      repair
        .prepare(
          `INSERT INTO workflow_forks
            (id, idempotency_key, request_digest, source_run_id, child_run_id,
             at_node_key, reused_node_keys_json, rerun_node_keys_json,
             canonical_json, created_at)
           VALUES (?, ?, ?, ?, ?, 'work', '[]', '["work"]', ?, ?)`,
        )
        .run(
          forkId,
          idempotencyKey,
          requestDigest,
          source.id,
          forkChildId,
          canonicalJson({
            forkId,
            idempotencyKey,
            requestDigest,
            sourceRunId: source.id,
            childRunId: forkChildId,
            atNodeKey: 'work',
            createdAt: T0,
          }),
          T0,
        );
    } finally {
      closeDb(repair);
    }

    now = T2;
    const recoveredStart = await headless.resume({ runId: pendingRunId });
    expect(recoveredStart.recovery).toMatchObject({
      mode: 'fresh-pending',
      recoveryPoint: { runStatus: 'PENDING' },
    });
    expect(recoveredStart.coordination).toMatchObject({ state: 'FAILED', disposition: 'TERMINAL' });

    now = T4;
    const recoveredFork = await headless.resume({ runId: forkChildId });
    expect(recoveredFork.recovery).toMatchObject({ mode: 'fresh-pending' });
    expect(recoveredFork.coordination).toMatchObject({ state: 'FAILED', disposition: 'TERMINAL' });
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('pins a new run, resumes through recovery CAS, and exposes read-only observe/inspect', async () => {
    let calls = 0;
    const execute = vi.fn((): NodeExecutorOutcome => {
      calls += 1;
      return calls === 1
        ? { status: 'WAITING', reasonCode: 'fixture.external-wait' }
        : { status: 'FAILED', failureCode: 'fixture.finished-failed' };
    });
    const headless = runtime(execute);
    headless.initialize();
    const checked = headless.compile(compileRequest());

    const started = await headless.start({
      requestId: 'request-1',
      goal: 'Exercise durable headless orchestration',
      bundle: checked.bundle,
    });
    expect(started.coordination).toMatchObject({
      runId: started.runId,
      state: 'PAUSED',
      disposition: 'SUSPENDED',
    });
    expect(execute).toHaveBeenCalledTimes(1);

    const beforeReads = ledgerCounts();
    const beforeReadMtime = fs.statSync(dbPath).mtimeMs;
    const beforeJournal = (() => {
      const read = openDb({ path: dbPath, wal: false });
      try {
        return (read.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode;
      } finally {
        closeDb(read);
      }
    })();
    const inspection = headless.inspect(started.runId);
    expect(inspection.run).toMatchObject({
      runId: started.runId,
      executionId: started.executionId,
      workflowVersionId: started.workflowVersionId,
      irHash: started.irHash,
      status: 'PAUSED',
    });

    const controller = new AbortController();
    const observedBeforeResume: WorkflowEventEnvelope[] = [];
    for await (const event of headless.observe(started.runId, {
      pollMs: 1,
      signal: controller.signal,
    })) {
      observedBeforeResume.push(event);
      if (
        event.type === 'run.state.changed' &&
        (event.payload as { to?: string }).to === 'PAUSED'
      ) {
        controller.abort();
      }
    }
    expect(observedBeforeResume.map((event) => event.type)).toContain('workflow.compiled');
    expect(ledgerCounts()).toEqual(beforeReads);
    const afterJournal = (() => {
      const read = openDb({ path: dbPath, wal: false });
      try {
        return (read.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode;
      } finally {
        closeDb(read);
      }
    })();
    expect(afterJournal).toBe(beforeJournal);
    expect(fs.statSync(dbPath).mtimeMs).toBe(beforeReadMtime);

    const db = openDb({ path: dbPath });
    const payloadDigest = sha256Id('approve durable resume');
    let checkpointId: string;
    try {
      checkpointId = post(db, {
        runId: started.runId,
        kind: 'plan-approval',
        prompt: 'Approve durable resume?',
        generation: 0,
        payloadDigest,
      }).id;
    } finally {
      closeDb(db);
    }
    const decision = headless.answer({
      checkpointId,
      generation: 0,
      payloadDigest,
      response: 'approve',
      actor: { principalId: 'operator-1', authenticationMethod: 'test-attested' },
    });
    expect(decision).toMatchObject({ checkpointId, lifecycleState: 'DECIDED' });

    now = T2;
    const resumed = await headless.resume({ runId: started.runId });
    expect(resumed.recovery).toMatchObject({ mode: 'normal', runId: started.runId });
    expect(resumed.coordination).toMatchObject({
      state: 'FAILED',
      disposition: 'TERMINAL',
    });
    expect(execute).toHaveBeenCalledTimes(2);

    const terminalEvents: WorkflowEventEnvelope[] = [];
    for await (const event of headless.observe(started.runId, { pollMs: 1 })) {
      terminalEvents.push(event);
    }
    expect(terminalEvents.at(-1)).toMatchObject({
      type: 'run.terminal',
      payload: { state: 'FAILED' },
    });

    await expect(
      headless.start({
        requestId: 'request-1',
        goal: 'A conflicting replay',
        bundle: checked.bundle,
      }),
    ).rejects.toMatchObject({ code: 'HEADLESS_IDENTITY_CONFLICT' });

    await expect(
      headless.fork({
        sourceRunId: started.runId,
        atNodeKey: 'work',
        idempotencyKey: 'fork-without-proof',
      }),
    ).rejects.toMatchObject({ code: 'FORK_BOUNDARY_NOT_PROVEN' });
  });

  it('reports terminal projection/event disagreement as ledger corruption', async () => {
    const headless = runtime(() => ({ status: 'WAITING', reasonCode: 'fixture.wait' }));
    headless.initialize();
    const started = await headless.start({
      requestId: 'corrupt-terminal',
      goal: 'Detect terminal corruption',
      bundle: headless.compile(compileRequest()).bundle,
    });
    const db = openDb({ path: dbPath });
    try {
      db.prepare("UPDATE runs SET status = 'FAILED', ended_at = ? WHERE id = ?").run(
        T2,
        started.runId,
      );
    } finally {
      closeDb(db);
    }

    expect(() => headless.inspect(started.runId)).toThrowError(
      expect.objectContaining<Partial<BeaverRuntimeError>>({ code: 'HEADLESS_LEDGER_CORRUPT' }),
    );
    await expect(async () => {
      for await (const _event of headless.observe(started.runId, { pollMs: 1 })) {
        // Drain until the observer validates the terminal boundary.
      }
    }).rejects.toMatchObject({ code: 'HEADLESS_LEDGER_CORRUPT' });
  });

  it('commits abort before signaling and settles effect-free cancel recovery', async () => {
    const execute = vi.fn(() => ({
      status: 'WAITING' as const,
      reasonCode: 'fixture.long-running',
    }));
    const headless = runtime(execute);
    headless.initialize();
    const checked = headless.compile(compileRequest());
    const started = await headless.start({
      requestId: 'request-abort',
      goal: 'Abort durably',
      bundle: checked.bundle,
    });

    now = T2;
    const cancellation = headless.requestAbort({
      runId: started.runId,
      requestId: 'cancel-request-1',
      actor: { principalId: 'operator-1', authenticationMethod: 'test-attested' },
      reason: 'operator requested stop',
    });
    expect(cancellation).toMatchObject({
      runId: started.runId,
      requestId: 'cancel-request-1',
      idempotentReplay: false,
    });
    expect(
      headless.requestAbort({
        runId: started.runId,
        requestId: 'cancel-request-1',
        actor: { principalId: 'operator-1', authenticationMethod: 'test-attested' },
        reason: 'operator requested stop',
      }),
    ).toMatchObject({ idempotentReplay: true, eventId: cancellation.eventId });

    await expect(headless.resume({ runId: started.runId, mode: 'normal' })).rejects.toMatchObject({
      code: 'HEADLESS_RESUME_MODE_MISMATCH',
    });

    now = T4;
    const recovery = await headless.resume({ runId: started.runId });
    expect(recovery.recovery.mode).toBe('cancel-recovery');
    expect(recovery.coordination).toMatchObject({
      state: 'ABORTED',
      disposition: 'TERMINAL',
      reasonCode: 'coordinator.cancellation-settled',
    });
    expect(execute).toHaveBeenCalledTimes(1);

    const db = openDb({ path: dbPath, wal: false });
    try {
      expect(getRun(db, started.runId)?.status).toBe('ABORTED');
      expect(db.prepare('SELECT COUNT(*) AS count FROM provider_invocations').get()).toEqual({
        count: 0,
      });
      expect(
        db.prepare("SELECT COUNT(*) AS count FROM events WHERE type = 'run.terminal'").get(),
      ).toEqual({ count: 1 });
      expect(
        db.prepare("SELECT payload_json FROM events WHERE type = 'run.terminal'").get(),
      ).toEqual(expect.objectContaining({ payload_json: expect.stringContaining('"ABORTED"') }));
    } finally {
      closeDb(db);
    }
  });
});
