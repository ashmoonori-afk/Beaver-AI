import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { RuntimeLeaseError } from '../runtime/errors.js';
import {
  claimAttemptLease,
  claimRunLease,
  withAttemptLeaseFence,
  type AttemptLease,
} from '../runtime/lease.js';
import { deriveWorkspaceRecordHash } from '../verification/evidence-bundle.js';
import { closeDb, openDb, type Db } from '../workspace/db.js';
import { runMigrations } from '../workspace/migrate.js';
import { sha256Id } from '../workflow/canonical-json.js';
import {
  attemptWorkspaceCoordinates,
  createNodeWorkspaceGitAdapter,
  WorkspaceManager,
  WorkspaceSafetyError,
  type IntegratedWorkspaceCleanupAuthorization,
  type WorkspaceGitAdapter,
  type WorkspaceGitEffectBoundary,
  type WorkspaceGitEffectIntent,
  type WorkspaceGitEffectReconciliation,
  type WorkspaceGitEffectSinkOutcome,
} from './workspace-manager.js';

const T0 = '2026-07-13T00:00:00.000Z';
const T2 = '2026-07-13T00:02:00.000Z';
const EVIDENCE_DIGEST = `sha256:${'a'.repeat(64)}`;

let scratch: string;
let repoRoot: string;
let dbPath: string;
let db: Db | undefined;
let lease: AttemptLease;

interface EffectLogEntry {
  phase: 'prepare' | 'complete' | 'reconcile';
  operation: WorkspaceGitEffectIntent['operation'];
  status?: WorkspaceGitEffectSinkOutcome['status'];
}

interface EffectTestRow {
  idempotency_key: string;
  request_digest: string;
  status: 'PREPARED' | 'COMMITTED' | 'FAILED' | 'CANCELLED' | 'UNCERTAIN';
  dispatch_count: number;
  completion_count: number;
}

function runGit(cwd: string, args: string[]): void {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${result.status}): ${result.stderr}`);
  }
}

function readGit(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${result.status}): ${result.stderr}`);
  }
  return result.stdout.trim();
}

function seedRuntime(connection: Db): void {
  runMigrations(connection);
  connection.exec(`
    CREATE TABLE workspace_effect_test (
      idempotency_key TEXT PRIMARY KEY,
      request_digest TEXT NOT NULL,
      status TEXT NOT NULL CHECK (
        status IN ('PREPARED', 'COMMITTED', 'FAILED', 'CANCELLED', 'UNCERTAIN')
      ),
      dispatch_count INTEGER NOT NULL DEFAULT 0,
      completion_count INTEGER NOT NULL DEFAULT 0,
      reason_code TEXT
    );
    INSERT INTO projects (id, name, root_path, created_at)
      VALUES ('p1', 'project', '${repoRoot.replaceAll("'", "''")}', '2026-07-13');
    INSERT INTO workflow_definitions (id, project_id, name, created_at)
      VALUES ('wf1', 'p1', 'workflow', '2026-07-13');
    INSERT INTO workflow_versions
      (id, workflow_definition_id, version, source_kind, source_format,
       source_hash, source_body_utf8, api_version, compiler_version,
       adapter_id, adapter_version, normalized_draft_hash,
       policy_snapshot_hash, ir_version, ir_hash, ir_json, created_at)
      VALUES
      ('wfv1', 'wf1', 1, 'workflow', 'json', 'sha256:source', '{}',
       'beaver.ai/v1', 'beaver.workflow-compiler/1', 'beaver.workflow-source',
       'beaver.ai/v1', 'sha256:draft', 'sha256:policy', 'beaver.ir/v1',
       'sha256:ir', '{}', '2026-07-13');
    INSERT INTO runs
      (id, project_id, goal, status, started_at, execution_id,
       workflow_version_id, ir_hash, runtime_schema_version)
      VALUES
      ('r1', 'p1', 'goal', 'RUNNING', '2026-07-13', 'execution-1',
       'wfv1', 'sha256:ir', 'beaver.runtime/v1');
    INSERT INTO node_runs
      (id, run_id, workflow_version_id, node_key, node_index, kind,
       node_spec_hash, status, created_at)
      VALUES
      ('n1', 'r1', 'wfv1', 'implement', 0, 'llm', 'sha256:node',
       'RUNNING', '2026-07-13');
    INSERT INTO node_attempts
      (id, node_run_id, ordinal, idempotency_key, status, created_at)
      VALUES ('attempt-1', 'n1', 1, 'attempt-key-1', 'RUNNING', '2026-07-13');
  `);
}

function openSeededDb(): Db {
  const connection = openDb({ path: dbPath });
  seedRuntime(connection);
  return connection;
}

function claimLease(
  connection: Db,
  options: { owner?: string; now?: string; ttlMs?: number } = {},
): AttemptLease {
  const owner = options.owner ?? 'worker-1';
  const now = options.now ?? T0;
  const ttlMs = options.ttlMs ?? 60_000;
  const runLease = claimRunLease(connection, {
    runId: 'r1',
    owner: `scheduler:${owner}`,
    now,
    ttlMs,
    eligibleStatuses: ['RUNNING'],
  });
  return claimAttemptLease(connection, {
    attemptId: 'attempt-1',
    owner,
    runLease,
    now,
    ttlMs,
  });
}

function createEffectBoundary(
  connection: Db,
  log: EffectLogEntry[] = [],
  options: { beforeSink?: (intent: WorkspaceGitEffectIntent) => void } = {},
): WorkspaceGitEffectBoundary {
  const minted = new Set<string>();

  const read = (key: string): EffectTestRow | undefined =>
    connection.prepare('SELECT * FROM workspace_effect_test WHERE idempotency_key = ?').get(key) as
      | EffectTestRow
      | undefined;

  const assertIdentity = (intent: WorkspaceGitEffectIntent, row: EffectTestRow): void => {
    if (row.request_digest !== intent.requestDigest) {
      throw new Error(`effect request collision: ${intent.idempotencyKey}`);
    }
  };

  const persistCompletion = (
    intent: WorkspaceGitEffectIntent,
    outcome: WorkspaceGitEffectSinkOutcome | WorkspaceGitEffectReconciliation,
  ): void => {
    const current = read(intent.idempotencyKey);
    if (current) assertIdentity(intent, current);
    connection
      .prepare(
        `INSERT INTO workspace_effect_test
           (idempotency_key, request_digest, status, dispatch_count,
            completion_count, reason_code)
         VALUES (?, ?, ?, 0, 1, ?)
         ON CONFLICT(idempotency_key) DO UPDATE SET
           status = excluded.status,
           completion_count = workspace_effect_test.completion_count + 1,
           reason_code = excluded.reason_code`,
      )
      .run(intent.idempotencyKey, intent.requestDigest, outcome.status, outcome.reasonCode);
  };

  return {
    execute: async (intent, _observation, sink) => {
      const prepared = withAttemptLeaseFence(connection, { lease: intent.lease, now: T0 }, () => {
        let current = read(intent.idempotencyKey);
        if (current) assertIdentity(intent, current);
        if (current?.status === 'COMMITTED') return false;
        if (current?.status === 'PREPARED' && minted.has(intent.idempotencyKey)) return false;
        if (!current) {
          connection
            .prepare(
              `INSERT INTO workspace_effect_test
                   (idempotency_key, request_digest, status, dispatch_count, completion_count)
                 VALUES (?, ?, 'PREPARED', 0, 0)`,
            )
            .run(intent.idempotencyKey, intent.requestDigest);
        }
        connection
          .prepare(
            `UPDATE workspace_effect_test
                  SET status = 'PREPARED', dispatch_count = dispatch_count + 1
                WHERE idempotency_key = ? AND request_digest = ?`,
          )
          .run(intent.idempotencyKey, intent.requestDigest);
        current = read(intent.idempotencyKey);
        if (!current) throw new Error('prepared effect disappeared');
        minted.add(intent.idempotencyKey);
        log.push({ phase: 'prepare', operation: intent.operation });
        return true;
      });
      if (!prepared) {
        return {
          kind: 'not-dispatched',
          disposition: 'RECONCILE_ONLY',
          reasonCode: 'effect-replay-requires-reconciliation',
        };
      }

      options.beforeSink?.(intent);
      withAttemptLeaseFence(connection, { lease: intent.lease, now: T0 }, () => undefined);
      const outcome = await sink({
        operation: intent.operation,
        idempotencyKey: intent.idempotencyKey,
        requestDigest: intent.requestDigest,
      });
      if (
        outcome.operation !== intent.operation ||
        outcome.idempotencyKey !== intent.idempotencyKey ||
        outcome.requestDigest !== intent.requestDigest
      ) {
        throw new Error('sink outcome binding mismatch');
      }
      withAttemptLeaseFence(connection, { lease: intent.lease, now: T0 }, () => {
        persistCompletion(intent, outcome);
      });
      log.push({
        phase: 'complete',
        operation: intent.operation,
        status: outcome.status,
      });
      return { kind: 'executed', outcome };
    },
    reconcile: async (reconciliation) => {
      withAttemptLeaseFence(connection, { lease: reconciliation.intent.lease, now: T0 }, () =>
        persistCompletion(reconciliation.intent, reconciliation),
      );
      log.push({
        phase: 'reconcile',
        operation: reconciliation.intent.operation,
        status: reconciliation.status,
      });
    },
  };
}

function createManager(
  options: {
    connection?: Db;
    git?: WorkspaceGitAdapter;
    effects?: WorkspaceGitEffectBoundary;
    effectLog?: EffectLogEntry[];
    worktreesRoot?: string;
    now?: string;
  } = {},
): WorkspaceManager {
  const connection = options.connection ?? db;
  if (!connection) throw new Error('test database is closed');
  return new WorkspaceManager({
    db: connection,
    repoRoot,
    ...(options.worktreesRoot === undefined ? {} : { worktreesRoot: options.worktreesRoot }),
    git: options.git ?? createNodeWorkspaceGitAdapter(),
    effects: options.effects ?? createEffectBoundary(connection, options.effectLog),
    now: () => options.now ?? T0,
  });
}

function cleanupAuthorization(headCommit: string): IntegratedWorkspaceCleanupAuthorization {
  return {
    kind: 'integrated',
    headCommit,
    evidenceBundleDigest: EVIDENCE_DIGEST,
    integrationEffectId: 'effect:integration:1',
  };
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-workspace-manager-'));
  repoRoot = path.join(scratch, 'repo');
  dbPath = path.join(scratch, 'runtime.db');
  fs.mkdirSync(repoRoot);
  runGit(repoRoot, ['init', '--quiet', '--initial-branch=main']);
  runGit(repoRoot, ['config', 'user.email', 'beaver-test@example.com']);
  runGit(repoRoot, ['config', 'user.name', 'Beaver Test']);
  runGit(repoRoot, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(repoRoot, 'README.md'), '# workspace manager\n');
  runGit(repoRoot, ['add', 'README.md']);
  runGit(repoRoot, ['commit', '--quiet', '-m', 'initial']);
  db = openSeededDb();
  lease = claimLease(db);
});

afterEach(() => {
  if (db) closeDb(db);
  db = undefined;
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('WorkspaceManager allocation and recovery', () => {
  it('pins deterministic attempt-only coordinates and deduplicates the Git effect', async () => {
    const effectLog: EffectLogEntry[] = [];
    const manager = createManager({ effectLog });
    const originalHead = readGit(repoRoot, ['rev-parse', 'HEAD']);
    const originalTree = readGit(repoRoot, ['rev-parse', 'HEAD^{tree}']);

    const first = await manager.allocateOrRead({ lease, baseRef: 'main' });
    expect(first).toMatchObject({
      status: 'ALLOCATED',
      generation: 1,
      baseCommit: originalHead,
      baseTree: originalTree,
      headCommit: originalHead,
    });
    expect(first.workspaceRecordHash).toBe(
      deriveWorkspaceRecordHash({
        schemaVersion: 'beaver.workspace-identity/v1',
        workspaceId: first.id,
        generation: first.generation,
        pathFlavor: process.platform === 'win32' ? 'win32' : 'posix',
        rootRealpathHash: sha256Id(first.worktreeRealpath ?? ''),
      }),
    );
    expect(first.branch).toMatch(/^beaver\/attempt\/[0-9a-f]{64}$/);
    expect(path.dirname(first.worktreePath)).toBe(manager.worktreesRootRealpath);

    fs.writeFileSync(path.join(repoRoot, 'source-after-allocation.txt'), 'source commit\n');
    runGit(repoRoot, ['add', 'source-after-allocation.txt']);
    runGit(repoRoot, ['commit', '--quiet', '-m', 'move source HEAD']);

    const duplicate = await manager.allocateOrRead({ lease, baseRef: 'HEAD' });
    expect(duplicate.baseCommit).toBe(originalHead);
    expect(effectLog.filter((entry) => entry.phase === 'prepare')).toHaveLength(1);
    expect(effectLog[0]).toMatchObject({ phase: 'prepare', operation: 'workspace.allocate' });
  });

  it('recovers a row-before-Git failure under the same fenced attempt', async () => {
    const base = createNodeWorkspaceGitAdapter();
    let fail = true;
    const faulting: WorkspaceGitAdapter = {
      ...base,
      allocate: async (input) => {
        if (fail) {
          fail = false;
          throw new Error('fault before Git allocation');
        }
        return base.allocate(input);
      },
    };
    const manager = createManager({ git: faulting });

    await expect(manager.allocateOrRead({ lease })).rejects.toThrow('fault before Git allocation');
    expect(manager.get('attempt-1')).toMatchObject({ status: 'UNCERTAIN', worktreeRealpath: null });
    await expect(manager.allocateOrRead({ lease })).resolves.toMatchObject({ status: 'ALLOCATED' });
  });

  it('replays SIGKILL after durable PREPARED and before the boundary invokes its sink', async () => {
    if (!db) throw new Error('test database is closed');
    closeDb(db);
    db = undefined;

    const managerUrl = pathToFileURL(
      path.resolve('packages/core/src/agent-runtime/workspace-manager.ts'),
    ).href;
    const dbUrl = pathToFileURL(path.resolve('packages/core/src/workspace/db.ts')).href;
    const childSource = `
      import { openDb } from ${JSON.stringify(dbUrl)};
      import { createNodeWorkspaceGitAdapter, WorkspaceManager } from ${JSON.stringify(managerUrl)};
      const db = openDb({ path: ${JSON.stringify(dbPath)} });
      const manager = new WorkspaceManager({
        db,
        repoRoot: ${JSON.stringify(repoRoot)},
        git: createNodeWorkspaceGitAdapter(),
        effects: {
          execute: async (intent, _observation, _sink) => {
            db.prepare(\`INSERT INTO workspace_effect_test
              (idempotency_key, request_digest, status, dispatch_count, completion_count)
              VALUES (?, ?, 'PREPARED', 1, 0)
              ON CONFLICT(idempotency_key) DO NOTHING\`).run(intent.idempotencyKey, intent.requestDigest);
            process.kill(process.pid, 'SIGKILL');
          },
          reconcile: async () => {},
        },
        now: () => ${JSON.stringify(T0)},
      });
      await manager.allocateOrRead({ lease: ${JSON.stringify(lease)} });
    `;
    const killed = spawnSync(
      process.execPath,
      ['--import=tsx', '--input-type=module', '--eval', childSource],
      { cwd: path.resolve('.'), encoding: 'utf8', timeout: 20_000 },
    );
    expect(killed.signal).toBe('SIGKILL');

    db = openDb({ path: dbPath });
    const pending = createManager().get(lease.attemptId);
    expect(pending).toMatchObject({ status: 'UNCERTAIN', worktreeRealpath: null });
    if (!pending) throw new Error('missing pending workspace');
    expect(fs.existsSync(pending.worktreePath)).toBe(false);
    await expect(createManager().allocateOrRead({ lease })).resolves.toMatchObject({
      status: 'ALLOCATED',
    });
  });

  it('reconciles SIGKILL after Git allocation from a durable PREPARED intent', async () => {
    if (!db) throw new Error('test database is closed');
    closeDb(db);
    db = undefined;

    const managerUrl = pathToFileURL(
      path.resolve('packages/core/src/agent-runtime/workspace-manager.ts'),
    ).href;
    const dbUrl = pathToFileURL(path.resolve('packages/core/src/workspace/db.ts')).href;
    const childSource = `
      import { openDb } from ${JSON.stringify(dbUrl)};
      import { createNodeWorkspaceGitAdapter, WorkspaceManager } from ${JSON.stringify(managerUrl)};
      const db = openDb({ path: ${JSON.stringify(dbPath)} });
      const base = createNodeWorkspaceGitAdapter();
      const effects = {
        execute: async (intent, _observation, sink) => {
          db.prepare(\`INSERT INTO workspace_effect_test
            (idempotency_key, request_digest, status, dispatch_count, completion_count)
            VALUES (?, ?, 'PREPARED', 1, 0)
            ON CONFLICT(idempotency_key) DO NOTHING\`).run(intent.idempotencyKey, intent.requestDigest);
          const outcome = await sink({
            operation: intent.operation,
            idempotencyKey: intent.idempotencyKey,
            requestDigest: intent.requestDigest,
          });
          return { kind: 'executed', outcome };
        },
        reconcile: async () => {},
      };
      const manager = new WorkspaceManager({
        db,
        repoRoot: ${JSON.stringify(repoRoot)},
        git: {
          ...base,
          allocate: async (input) => {
            await base.allocate(input);
            process.kill(process.pid, 'SIGKILL');
          },
        },
        effects,
        now: () => ${JSON.stringify(T0)},
      });
      await manager.allocateOrRead({ lease: ${JSON.stringify(lease)} });
    `;
    const killed = spawnSync(
      process.execPath,
      ['--import=tsx', '--input-type=module', '--eval', childSource],
      { cwd: path.resolve('.'), encoding: 'utf8', timeout: 20_000 },
    );
    expect(killed.signal).toBe('SIGKILL');

    db = openDb({ path: dbPath });
    expect(createManager().get('attempt-1')).toMatchObject({
      status: 'UNCERTAIN',
      worktreeRealpath: null,
    });
    const recovered = await createManager().allocateOrRead({ lease });
    expect(recovered.status).toBe('ALLOCATED');
    const effect = db
      .prepare('SELECT status FROM workspace_effect_test WHERE idempotency_key LIKE ?')
      .get('%:allocate') as { status: string };
    expect(effect.status).toBe('COMMITTED');
  });

  it('recovers when completion persisted but projection finalization crashed', async () => {
    if (!db) throw new Error('test database is closed');
    const durable = createEffectBoundary(db);
    let fault = true;
    const effects: WorkspaceGitEffectBoundary = {
      ...durable,
      execute: async (intent, observation, sink) => {
        const result = await durable.execute(intent, observation, sink);
        if (result.kind === 'executed' && fault) {
          fault = false;
          throw new Error('projection finalize fault');
        }
        return result;
      },
    };
    const manager = createManager({ effects });
    await expect(manager.allocateOrRead({ lease })).rejects.toThrow('projection finalize fault');
    expect(manager.get('attempt-1')?.status).toBe('UNCERTAIN');

    closeDb(db);
    db = openDb({ path: dbPath });
    await expect(createManager().allocateOrRead({ lease })).resolves.toMatchObject({
      status: 'ALLOCATED',
    });
  });

  it('recovers an exact base-pinned branch left by a partial worktree add', async () => {
    const base = createNodeWorkspaceGitAdapter();
    let partial = true;
    const adapter: WorkspaceGitAdapter = {
      ...base,
      allocate: async (input) => {
        if (partial) {
          partial = false;
          runGit(input.repoRootRealpath, ['branch', input.branch, input.baseCommit]);
          throw new Error('killed after branch creation');
        }
        return base.allocate(input);
      },
    };
    const manager = createManager({ git: adapter });
    await expect(manager.allocateOrRead({ lease })).rejects.toThrow('killed after branch creation');
    expect(manager.get('attempt-1')?.status).toBe('UNCERTAIN');
    await expect(manager.allocateOrRead({ lease })).resolves.toMatchObject({ status: 'ALLOCATED' });
  });
});

describe('WorkspaceManager status, evidence authorization, and cleanup', () => {
  it('preserves dirty work and leaves a dirty source repository byte-identical', async () => {
    fs.writeFileSync(path.join(repoRoot, 'user-source-draft.txt'), 'do not touch\n');
    const manager = createManager();
    const allocated = await manager.allocateOrRead({ lease });
    fs.writeFileSync(path.join(allocated.worktreePath, 'agent-draft.txt'), 'uncommitted\n');

    await expect(manager.markDirty(lease)).resolves.toMatchObject({ status: 'DIRTY' });
    const preserved = await manager.cleanup({ lease });
    expect(preserved.status).toBe('PRESERVED');
    expect(fs.readFileSync(path.join(allocated.worktreePath, 'agent-draft.txt'), 'utf8')).toBe(
      'uncommitted\n',
    );
    expect(fs.readFileSync(path.join(repoRoot, 'user-source-draft.txt'), 'utf8')).toBe(
      'do not touch\n',
    );
  });

  it('preserves COMMITTED work without integration evidence', async () => {
    const manager = createManager();
    const allocated = await manager.allocateOrRead({ lease });
    fs.writeFileSync(path.join(allocated.worktreePath, 'result.txt'), 'complete\n');
    runGit(allocated.worktreePath, ['add', 'result.txt']);
    runGit(allocated.worktreePath, ['commit', '--quiet', '-m', 'agent result']);
    const committed = await manager.markCommitted(lease);

    const preserved = await manager.cleanup({ lease });
    expect(preserved.status).toBe('PRESERVED');
    expect(fs.existsSync(allocated.worktreePath)).toBe(true);
    expect(readGit(repoRoot, ['branch', '--list', committed.branch])).toContain(committed.branch);
  });

  it('removes a committed branch only with head-bound integration evidence', async () => {
    const manager = createManager();
    const allocated = await manager.allocateOrRead({ lease });
    fs.writeFileSync(path.join(allocated.worktreePath, 'result.txt'), 'complete\n');
    runGit(allocated.worktreePath, ['add', 'result.txt']);
    runGit(allocated.worktreePath, ['commit', '--quiet', '-m', 'agent result']);
    const committed = await manager.markCommitted(lease);
    if (!committed.headCommit) throw new Error('missing committed head');

    const removed = await manager.cleanup({
      lease,
      authorization: cleanupAuthorization(committed.headCommit),
    });
    expect(removed.status).toBe('REMOVED');
    expect(fs.existsSync(allocated.worktreePath)).toBe(false);
    expect(readGit(repoRoot, ['branch', '--list', committed.branch])).toBe('');
    await expect(manager.cleanup({ lease })).resolves.toEqual(removed);
  });

  it('recovers worktree-removed/branch-present partial cleanup without duplicate removal', async () => {
    const base = createNodeWorkspaceGitAdapter();
    let partial = true;
    const adapter: WorkspaceGitAdapter = {
      ...base,
      remove: async (input) => {
        if (partial && input.mode === 'worktree-and-branch') {
          partial = false;
          runGit(input.repoRootRealpath, ['worktree', 'remove', input.worktreePath]);
          throw new Error('killed before branch deletion');
        }
        return base.remove(input);
      },
    };
    const manager = createManager({ git: adapter });
    const allocated = await manager.allocateOrRead({ lease });
    await expect(manager.cleanup({ lease })).rejects.toThrow('killed before branch deletion');
    expect(fs.existsSync(allocated.worktreePath)).toBe(false);
    expect(readGit(repoRoot, ['branch', '--list', allocated.branch])).toContain(allocated.branch);

    await expect(manager.cleanup({ lease })).resolves.toMatchObject({ status: 'REMOVED' });
    expect(readGit(repoRoot, ['branch', '--list', allocated.branch])).toBe('');
  });

  it('reconciles removal completion persisted before projection finalization', async () => {
    if (!db) throw new Error('test database is closed');
    const durable = createEffectBoundary(db);
    let fault = true;
    const effects: WorkspaceGitEffectBoundary = {
      ...durable,
      execute: async (intent, observation, sink) => {
        const result = await durable.execute(intent, observation, sink);
        if (intent.operation === 'workspace.remove' && result.kind === 'executed' && fault) {
          fault = false;
          throw new Error('removal projection fault');
        }
        return result;
      },
    };
    const manager = createManager({ effects });
    const allocated = await manager.allocateOrRead({ lease });
    await expect(manager.cleanup({ lease })).rejects.toThrow('removal projection fault');
    expect(fs.existsSync(allocated.worktreePath)).toBe(false);
    expect(manager.get('attempt-1')?.status).toBe('UNCERTAIN');

    closeDb(db);
    db = openDb({ path: dbPath });
    await expect(createManager().cleanup({ lease })).resolves.toMatchObject({ status: 'REMOVED' });
  });

  it('honors explicit preservation without preparing a remove effect', async () => {
    const effectLog: EffectLogEntry[] = [];
    const manager = createManager({ effectLog });
    const allocated = await manager.allocateOrRead({ lease });
    const preserved = await manager.cleanup({ lease, preserve: true });
    expect(preserved.status).toBe('PRESERVED');
    expect(fs.existsSync(allocated.worktreePath)).toBe(true);
    expect(effectLog.filter((entry) => entry.operation === 'workspace.remove')).toEqual([]);
  });

  it('uses non-force removal so a final dirty race is preserved', async () => {
    const base = createNodeWorkspaceGitAdapter();
    let injectDirty = false;
    const adapter: WorkspaceGitAdapter = {
      ...base,
      remove: async (input) => {
        if (injectDirty) {
          fs.writeFileSync(path.join(input.worktreePath, 'late-agent-edit.txt'), 'preserve\n');
        }
        return base.remove(input);
      },
    };
    const manager = createManager({ git: adapter });
    const allocated = await manager.allocateOrRead({ lease });
    injectDirty = true;

    const result = await manager.cleanup({ lease });
    expect(result.status).toBe('PRESERVED');
    expect(fs.readFileSync(path.join(allocated.worktreePath, 'late-agent-edit.txt'), 'utf8')).toBe(
      'preserve\n',
    );
  });
});

describe('WorkspaceManager fencing and concurrency', () => {
  it('rejects a stale lease before any Git mutation', async () => {
    if (!db) throw new Error('test database is closed');
    const stale = lease;
    const second = openDb({ path: dbPath });
    try {
      const fresh = claimLease(second, { owner: 'worker-2', now: T2, ttlMs: 60_000 });
      expect(fresh.epoch).toBeGreaterThan(stale.epoch);
      const base = createNodeWorkspaceGitAdapter();
      let mutations = 0;
      const counting: WorkspaceGitAdapter = {
        ...base,
        allocate: async (input) => {
          mutations += 1;
          return base.allocate(input);
        },
      };
      const staleManager = createManager({ git: counting, now: T2 });
      await expect(staleManager.allocateOrRead({ lease: stale })).rejects.toBeInstanceOf(
        RuntimeLeaseError,
      );
      expect(mutations).toBe(0);
    } finally {
      closeDb(second);
    }
  });

  it('revalidates the lease after PREPARED and invokes the sink zero times when it expires', async () => {
    if (!db) throw new Error('test database is closed');
    const base = createNodeWorkspaceGitAdapter();
    let mutations = 0;
    const counting: WorkspaceGitAdapter = {
      ...base,
      allocate: async (input) => {
        mutations += 1;
        return base.allocate(input);
      },
    };
    const effects = createEffectBoundary(db, [], {
      beforeSink: () => {
        db?.prepare('UPDATE node_attempts SET lease_expires_at = ? WHERE id = ?').run(
          T0,
          lease.attemptId,
        );
      },
    });

    await expect(
      createManager({ git: counting, effects }).allocateOrRead({ lease }),
    ).rejects.toBeInstanceOf(RuntimeLeaseError);
    expect(mutations).toBe(0);
    const effect = db
      .prepare(
        'SELECT status, dispatch_count FROM workspace_effect_test WHERE idempotency_key LIKE ?',
      )
      .get('%:allocate') as { status: string; dispatch_count: number };
    expect(effect).toEqual({ status: 'PREPARED', dispatch_count: 1 });
  });

  it('honors a boundary revocation/denial with zero sink calls', async () => {
    const base = createNodeWorkspaceGitAdapter();
    let mutations = 0;
    const counting: WorkspaceGitAdapter = {
      ...base,
      allocate: async (input) => {
        mutations += 1;
        return base.allocate(input);
      },
    };
    const effects: WorkspaceGitEffectBoundary = {
      execute: async () => ({
        kind: 'not-dispatched',
        disposition: 'DENIED',
        reasonCode: 'capability-revoked-before-sink',
      }),
      reconcile: async () => undefined,
    };

    await expect(
      createManager({ git: counting, effects }).allocateOrRead({ lease }),
    ).rejects.toThrow(/was not dispatched.*capability-revoked-before-sink/);
    expect(mutations).toBe(0);
  });

  it('rejects a mismatched sink request before any Git mutation', async () => {
    const base = createNodeWorkspaceGitAdapter();
    let mutations = 0;
    const counting: WorkspaceGitAdapter = {
      ...base,
      allocate: async (input) => {
        mutations += 1;
        return base.allocate(input);
      },
    };
    const effects: WorkspaceGitEffectBoundary = {
      execute: async (intent, _observation, sink) => ({
        kind: 'executed',
        outcome: await sink({
          operation: intent.operation,
          idempotencyKey: intent.idempotencyKey,
          requestDigest: `sha256:${'0'.repeat(64)}`,
        }),
      }),
      reconcile: async () => undefined,
    };

    await expect(
      createManager({ git: counting, effects }).allocateOrRead({ lease }),
    ).rejects.toThrow(/sink request does not match/);
    expect(mutations).toBe(0);
  });

  it('does not resurrect PRESERVED when cleanup loses a two-connection CAS race', async () => {
    if (!db) throw new Error('test database is closed');
    const base = createNodeWorkspaceGitAdapter();
    let blockInspect = false;
    let removeCalls = 0;
    let releaseInspect: (() => void) | undefined;
    let signalInspect: (() => void) | undefined;
    const inspectStarted = new Promise<void>((resolve) => {
      signalInspect = resolve;
    });
    const inspectRelease = new Promise<void>((resolve) => {
      releaseInspect = resolve;
    });
    const blocking: WorkspaceGitAdapter = {
      ...base,
      inspect: async (...args) => {
        const observation = await base.inspect(...args);
        if (blockInspect) {
          signalInspect?.();
          await inspectRelease;
        }
        return observation;
      },
      remove: async (input) => {
        removeCalls += 1;
        return base.remove(input);
      },
    };
    const first = createManager({ git: blocking });
    const allocated = await first.allocateOrRead({ lease });
    const secondConnection = openDb({ path: dbPath });
    try {
      const second = createManager({ connection: secondConnection });
      blockInspect = true;
      const cleanup = first.cleanup({ lease });
      await inspectStarted;
      expect(second.preserve(lease).status).toBe('PRESERVED');
      releaseInspect?.();
      await expect(cleanup).resolves.toMatchObject({ status: 'PRESERVED' });
      expect(removeCalls).toBe(0);
      expect(fs.existsSync(allocated.worktreePath)).toBe(true);
    } finally {
      releaseInspect?.();
      closeDb(secondConnection);
    }
  });
});

describe('WorkspaceManager containment and Git identity', () => {
  it('hashes traversal ids and rejects a worktrees root outside the repo', () => {
    const coordinates = attemptWorkspaceCoordinates('/managed/root', '../../victim');
    expect(coordinates.worktreePath).toMatch(/^\/managed\/root\/[0-9a-f]{64}$/);
    expect(coordinates.branch).not.toContain('..');

    const outside = path.join(scratch, 'outside-worktrees');
    expect(() => createManager({ worktreesRoot: outside })).toThrow(WorkspaceSafetyError);
    expect(fs.existsSync(outside)).toBe(false);
  });

  it('rejects symlink ancestors before creating anything through them', () => {
    const outside = path.join(scratch, 'outside');
    const beaverDir = path.join(repoRoot, '.beaver');
    fs.mkdirSync(outside);
    fs.mkdirSync(beaverDir);
    fs.symlinkSync(outside, path.join(beaverDir, 'redirect'));
    const configured = path.join(beaverDir, 'redirect', 'nested', 'worktrees');

    expect(() => createManager({ worktreesRoot: configured })).toThrow(WorkspaceSafetyError);
    expect(fs.existsSync(path.join(outside, 'nested'))).toBe(false);
  });

  it('treats a dangling symlink as an occupied path and never marks it removed', async () => {
    const base = createNodeWorkspaceGitAdapter();
    let fail = true;
    const manager = createManager({
      git: {
        ...base,
        allocate: async (input) => {
          if (fail) {
            fail = false;
            throw new Error('leave allocation intent');
          }
          return base.allocate(input);
        },
      },
    });
    await expect(manager.allocateOrRead({ lease })).rejects.toThrow('leave allocation intent');
    const coordinates = attemptWorkspaceCoordinates(manager.worktreesRootRealpath, lease.attemptId);
    fs.symlinkSync(path.join(scratch, 'missing-target'), coordinates.worktreePath);

    await expect(manager.cleanup({ lease })).rejects.toThrow(/symbolic link|not the recorded/);
    expect(fs.lstatSync(coordinates.worktreePath).isSymbolicLink()).toBe(true);
    expect(manager.get(lease.attemptId)?.status).not.toBe('REMOVED');
  });

  it('never removes an unrelated directory or registered worktree', async () => {
    const manager = createManager();
    const coordinates = attemptWorkspaceCoordinates(manager.worktreesRootRealpath, lease.attemptId);
    fs.mkdirSync(coordinates.worktreePath);
    const marker = path.join(coordinates.worktreePath, 'owned-by-user.txt');
    fs.writeFileSync(marker, 'preserve me\n');
    await expect(manager.allocateOrRead({ lease })).rejects.toThrow(/occupied/);
    await expect(manager.cleanup({ lease })).rejects.toThrow(/not the recorded/);
    expect(fs.readFileSync(marker, 'utf8')).toBe('preserve me\n');

    fs.rmSync(coordinates.worktreePath, { recursive: true });
    runGit(repoRoot, [
      'worktree',
      'add',
      '--quiet',
      '-b',
      'unrelated-owner',
      coordinates.worktreePath,
      'HEAD',
    ]);
    await expect(manager.allocateOrRead({ lease })).rejects.toThrow(/unrelated worktree branch/);
    expect(fs.existsSync(path.join(coordinates.worktreePath, 'README.md'))).toBe(true);
  });

  it('rejects persisted identity redirection before the manager can observe it', async () => {
    const manager = createManager();
    await manager.allocateOrRead({ lease });
    const victim = path.join(scratch, 'victim');
    fs.mkdirSync(victim);
    fs.writeFileSync(path.join(victim, 'keep.txt'), 'safe\n');
    if (!db) throw new Error('test database is closed');
    expect(() =>
      db
        ?.prepare(
          "UPDATE attempt_workspaces SET worktree_path = ?, status = 'UNCERTAIN' WHERE attempt_id = ?",
        )
        .run(victim, lease.attemptId),
    ).toThrow(/identity is immutable/);
    expect(fs.readFileSync(path.join(victim, 'keep.txt'), 'utf8')).toBe('safe\n');
  });

  it('rejects a clean branch whose HEAD no longer descends from the pinned base', async () => {
    const manager = createManager();
    const allocated = await manager.allocateOrRead({ lease });

    runGit(repoRoot, ['checkout', '--quiet', '--orphan', 'unrelated-root']);
    fs.rmSync(path.join(repoRoot, 'README.md'));
    fs.writeFileSync(path.join(repoRoot, 'unrelated.txt'), 'unrelated\n');
    runGit(repoRoot, ['add', '-A']);
    runGit(repoRoot, ['commit', '--quiet', '-m', 'unrelated root']);
    const unrelated = readGit(repoRoot, ['rev-parse', 'HEAD']);
    runGit(repoRoot, ['checkout', '--quiet', 'main']);
    runGit(allocated.worktreePath, ['reset', '--hard', '--quiet', unrelated]);

    await expect(manager.refresh(lease)).rejects.toThrow(/incomplete or inconsistent/);
    expect(manager.get(lease.attemptId)?.status).not.toBe('COMMITTED');
  });

  it('sanitizes inherited GIT_DIR before resolving or mutating the repository', async () => {
    const other = path.join(scratch, 'other-repo');
    fs.mkdirSync(other);
    runGit(other, ['init', '--quiet', '--initial-branch=main']);
    runGit(other, ['config', 'user.email', 'beaver-test@example.com']);
    runGit(other, ['config', 'user.name', 'Beaver Test']);
    fs.writeFileSync(path.join(other, 'other.txt'), 'other\n');
    runGit(other, ['add', 'other.txt']);
    runGit(other, ['commit', '--quiet', '-m', 'other']);
    const expected = readGit(repoRoot, ['rev-parse', 'HEAD']);
    const previous = process.env.GIT_DIR;
    process.env.GIT_DIR = path.join(other, '.git');
    try {
      const allocated = await createManager().allocateOrRead({ lease });
      expect(allocated.baseCommit).toBe(expected);
      expect(fs.existsSync(path.join(allocated.worktreePath, 'README.md'))).toBe(true);
      expect(fs.existsSync(path.join(allocated.worktreePath, 'other.txt'))).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previous;
    }
  });
});
