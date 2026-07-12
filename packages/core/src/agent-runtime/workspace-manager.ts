import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { type AttemptLease, withAttemptLeaseFence } from '../runtime/lease.js';
import { deriveWorkspaceRecordHash } from '../verification/evidence-bundle.js';
import { sha256Id } from '../workflow/canonical-json.js';
import type { Db } from '../workspace/db.js';
import { branchName } from './worktree.js';

export const ATTEMPT_WORKSPACE_STATUSES = [
  'ALLOCATED',
  'DIRTY',
  'COMMITTED',
  'PRESERVED',
  'REMOVED',
  'UNCERTAIN',
] as const;

export type AttemptWorkspaceStatus = (typeof ATTEMPT_WORKSPACE_STATUSES)[number];

export interface AttemptWorkspaceRecord {
  id: string;
  attemptId: string;
  generation: number;
  workspaceRecordHash: string | null;
  repoRootRealpath: string;
  worktreePath: string;
  worktreeRealpath: string | null;
  branch: string;
  baseCommit: string;
  baseTree: string | null;
  headCommit: string | null;
  treeHash: string | null;
  status: AttemptWorkspaceStatus;
  createdAt: string;
  updatedAt: string;
  preservedAt: string | null;
  removedAt: string | null;
}

interface AttemptWorkspaceRow {
  id: string;
  attempt_id: string;
  generation: number;
  repo_root_realpath: string;
  worktree_path: string;
  worktree_realpath: string | null;
  record_hash: string | null;
  branch: string;
  base_commit: string;
  base_tree: string | null;
  head_commit: string | null;
  tree_hash: string | null;
  status: AttemptWorkspaceStatus;
  created_at: string;
  updated_at: string;
  preserved_at: string | null;
  removed_at: string | null;
}

export interface AttemptWorkspaceCoordinates {
  workspaceId: string;
  attemptKey: string;
  branch: string;
  worktreePath: string;
}

/**
 * Derive opaque Git identifiers from an attempt id. Raw Plan/PRD task labels
 * never become path segments or ref names, so an attempt such as `../../x`
 * cannot escape the managed root.
 */
export function attemptWorkspaceCoordinates(
  worktreesRootRealpath: string,
  attemptId: string,
): AttemptWorkspaceCoordinates {
  if (attemptId.trim().length === 0) throw new Error('attemptId must not be empty');
  const attemptKey = createHash('sha256').update(attemptId, 'utf8').digest('hex');
  return {
    workspaceId: `attempt-workspace:${attemptKey}`,
    attemptKey,
    branch: branchName('attempt', attemptKey),
    worktreePath: path.join(worktreesRootRealpath, attemptKey),
  };
}

export interface WorkspaceGitObservation {
  pathExists: boolean;
  pathIsSymbolicLink?: boolean;
  pathRealpath?: string;
  registered: boolean;
  registeredBranch?: string;
  registeredHead?: string;
  branchExists: boolean;
  branchCommit?: string;
  branchRegisteredPath?: string;
  baseTree?: string;
  headCommit?: string;
  treeHash?: string;
  dirty?: boolean;
  baseIsAncestor?: boolean;
}

export interface AllocateWorkspaceGitInput {
  repoRootRealpath: string;
  worktreePath: string;
  attemptKey: string;
  branch: string;
  baseCommit: string;
  idempotencyKey: string;
  /** Reuse only an exact, unregistered branch pinned to baseCommit. */
  reuseBranch: boolean;
}

export interface RemoveWorkspaceGitInput {
  repoRootRealpath: string;
  worktreePath: string;
  branch: string;
  expectedHeadCommit: string;
  idempotencyKey: string;
  mode: 'worktree-and-branch' | 'branch-only';
}

export interface WorkspaceGitEffectIntent {
  operation: 'workspace.allocate' | 'workspace.remove';
  idempotencyKey: string;
  requestDigest: string;
  lease: AttemptLease;
  workspaceId: string;
  workspaceGeneration: number;
  workspaceRecordHash: string | null;
  repoRootRealpath: string;
  worktreePath: string;
  branch: string;
  baseCommit: string;
  baseTree: string | null;
  expectedHeadCommit: string | null;
  cleanupAuthorizationDigest: string | null;
}

export interface WorkspaceGitEffectSinkRequest {
  readonly operation: WorkspaceGitEffectIntent['operation'];
  readonly idempotencyKey: string;
  readonly requestDigest: string;
}

export interface WorkspaceGitEffectSinkOutcome extends WorkspaceGitEffectSinkRequest {
  readonly status: 'COMMITTED' | 'FAILED' | 'CANCELLED' | 'UNCERTAIN';
  readonly observation: WorkspaceGitObservation | null;
  readonly reasonCode: string;
  /** Process-local diagnostic only; a boundary must never persist this value directly. */
  readonly error?: unknown;
}

export type WorkspaceGitEffectSink = (
  request: WorkspaceGitEffectSinkRequest,
) => Promise<WorkspaceGitEffectSinkOutcome>;

export type WorkspaceGitEffectExecutionResult =
  | { readonly kind: 'executed'; readonly outcome: WorkspaceGitEffectSinkOutcome }
  | {
      readonly kind: 'not-dispatched';
      readonly disposition: 'DENIED' | 'CANCELLED' | 'RECONCILE_ONLY';
      readonly reasonCode: string;
    };

export interface WorkspaceGitEffectReconciliation {
  readonly intent: WorkspaceGitEffectIntent;
  readonly status: 'COMMITTED' | 'FAILED' | 'UNCERTAIN';
  readonly observation: WorkspaceGitObservation;
  readonly reasonCode: string;
}

/**
 * Durable external-effect boundary. `execute` owns PREPARED persistence,
 * guard/capability/attempt revalidation immediately before invoking `sink`,
 * single dispatch, and completion persistence. Manager code never sees a
 * dispatch token and cannot invoke Git outside the supplied sink. Replay,
 * denial, cancellation, or unresolved PREPARED state must return
 * `not-dispatched` and invoke the sink zero times. All operations are
 * idempotent by intent.idempotencyKey and reject request-digest collisions.
 */
export interface WorkspaceGitEffectBoundary {
  execute(
    intent: WorkspaceGitEffectIntent,
    observation: WorkspaceGitObservation,
    sink: WorkspaceGitEffectSink,
  ): Promise<WorkspaceGitEffectExecutionResult>;
  reconcile(reconciliation: WorkspaceGitEffectReconciliation): Promise<void>;
}

/** All Git mutations are behind this injectable boundary. */
export interface WorkspaceGitAdapter {
  resolveCommit(repoRootRealpath: string, ref: string): Promise<string>;
  inspect(
    repoRootRealpath: string,
    worktreePath: string,
    branch: string,
    baseCommit: string,
  ): Promise<WorkspaceGitObservation>;
  allocate(input: AllocateWorkspaceGitInput): Promise<void>;
  remove(input: RemoveWorkspaceGitInput): Promise<void>;
}

export interface WorkspaceManagerOptions {
  db: Db;
  repoRoot: string;
  worktreesRoot?: string;
  git: WorkspaceGitAdapter;
  effects: WorkspaceGitEffectBoundary;
  now?: () => string;
}

export interface AllocateAttemptWorkspaceInput {
  lease: AttemptLease;
  /** Resolved once for a new attempt; the resulting commit is then pinned. */
  baseRef?: string;
}

export interface IntegratedWorkspaceCleanupAuthorization {
  readonly kind: 'integrated';
  readonly headCommit: string;
  readonly evidenceBundleDigest: string;
  readonly integrationEffectId: string;
}

export interface CleanupAttemptWorkspaceInput {
  lease: AttemptLease;
  /** Preserve even a clean worktree. Dirty worktrees are always preserved. */
  preserve?: boolean;
  /** Required before a committed branch may be deleted. */
  authorization?: IntegratedWorkspaceCleanupAuthorization;
}

export class WorkspaceSafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceSafetyError';
  }
}

export class WorkspaceDirtyRaceError extends WorkspaceSafetyError {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceDirtyRaceError';
  }
}

/**
 * Durable, workflow-source-agnostic owner of one Git worktree per attempt.
 *
 * SQLite records intent before an external mutation. A later invocation can
 * therefore reconcile both crash windows: row-before-Git and Git-before-row.
 * The manager never performs recursive deletion; removal is delegated only
 * after Git proves the exact path/branch pair is a registered worktree.
 */
export class WorkspaceManager {
  readonly repoRootRealpath: string;
  readonly worktreesRootRealpath: string;

  private readonly db: Db;
  private readonly git: WorkspaceGitAdapter;
  private readonly effects: WorkspaceGitEffectBoundary;
  private readonly now: () => string;

  constructor(options: WorkspaceManagerOptions) {
    this.db = options.db;
    this.git = options.git;
    this.effects = options.effects;
    this.now = options.now ?? (() => new Date().toISOString());

    this.repoRootRealpath = fs.realpathSync(options.repoRoot);
    const configuredRoot = options.worktreesRoot
      ? path.resolve(options.worktreesRoot)
      : path.join(this.repoRootRealpath, '.beaver', 'worktrees');
    assertStrictlyInside(configuredRoot, this.repoRootRealpath, 'worktrees root');
    mkdirInsideWithoutSymlink(configuredRoot, this.repoRootRealpath);
    this.worktreesRootRealpath = fs.realpathSync(configuredRoot);
    assertStrictlyInside(this.worktreesRootRealpath, this.repoRootRealpath, 'worktrees root');
  }

  async allocateOrRead(input: AllocateAttemptWorkspaceInput): Promise<AttemptWorkspaceRecord> {
    this.assertLease(input.lease);
    const attemptId = input.lease.attemptId;
    const coordinates = attemptWorkspaceCoordinates(this.worktreesRootRealpath, attemptId);
    this.assertManagedPath(coordinates.worktreePath);

    let row = this.readFenced(input.lease);
    if (!row) {
      const baseCommit = normalizeObjectId(
        await this.git.resolveCommit(this.repoRootRealpath, input.baseRef ?? 'HEAD'),
        'base commit',
      );
      const timestamp = this.now();
      row = withAttemptLeaseFence(
        this.db,
        { lease: input.lease, now: timestamp },
        (transaction) => {
          transaction
            .prepare(
              `INSERT INTO attempt_workspaces
                 (id, attempt_id, generation, repo_root_realpath, worktree_path, branch,
                  base_commit, status, created_at, updated_at)
               VALUES (?, ?, 1, ?, ?, ?, ?, 'UNCERTAIN', ?, ?)
               ON CONFLICT(attempt_id) DO NOTHING`,
            )
            .run(
              coordinates.workspaceId,
              attemptId,
              this.repoRootRealpath,
              coordinates.worktreePath,
              coordinates.branch,
              baseCommit,
              timestamp,
              timestamp,
            );
          return this.getRequiredRow(attemptId, transaction);
        },
      );
    }
    this.assertRecordIdentity(row, coordinates);
    if (isTerminalWorkspaceStatus(row.status)) return toRecord(row);

    const observation = await this.inspect(row);
    this.assertSafeObservation(row, observation);
    if (observation.registered) {
      if (this.isRemovalIntent(row)) {
        throw new WorkspaceSafetyError(
          `workspace ${row.id} has a prepared removal and must be reconciled by cleanup`,
        );
      }
      await this.reconcileCommittedEffect(
        this.allocateIntent(input.lease, row),
        observation,
        'registered-worktree-observed',
      );
      return toRecord(this.updateFromObservation(input.lease, row, observation));
    }
    if (observation.pathExists) {
      this.markUncertain(input.lease, row.id);
      throw new WorkspaceSafetyError(`workspace path is occupied: ${row.worktree_path}`);
    }

    const reuseBranch = this.isExactPartialAllocation(row, observation);
    if (observation.branchExists && !reuseBranch) {
      this.markUncertain(input.lease, row.id);
      throw new WorkspaceSafetyError(`workspace branch is occupied: ${row.branch}`);
    }
    if (
      !reuseBranch &&
      (row.status !== 'UNCERTAIN' || row.worktree_realpath !== null || row.removed_at !== null)
    ) {
      this.markUncertain(input.lease, row.id);
      throw new WorkspaceSafetyError(
        `workspace ${row.id} disappeared after allocation; refusing to recreate it`,
      );
    }

    const allocation: AllocateWorkspaceGitInput = {
      repoRootRealpath: this.repoRootRealpath,
      worktreePath: row.worktree_path,
      attemptKey: coordinates.attemptKey,
      branch: row.branch,
      baseCommit: row.base_commit,
      idempotencyKey: `${row.id}:allocate`,
      reuseBranch,
    };
    const intent = this.allocateIntent(input.lease, row);
    const execution = await this.effects.execute(intent, observation, async (request) => {
      if (!matchesSinkRequest(intent, request)) {
        return sinkOutcome(
          intent,
          'FAILED',
          observation,
          'allocation-sink-request-mismatch',
          new WorkspaceSafetyError('allocation sink request does not match its prepared intent'),
        );
      }

      try {
        const beforeSink = this.readRequiredFenced(input.lease);
        this.assertRecordIdentity(beforeSink, coordinates);
        if (isTerminalWorkspaceStatus(beforeSink.status)) {
          return sinkOutcome(
            intent,
            'CANCELLED',
            observation,
            'workspace-terminal-before-allocation-sink',
          );
        }
        this.assertSameSnapshot(row, beforeSink, 'allocation preflight');
      } catch (error) {
        return sinkOutcome(
          intent,
          'CANCELLED',
          observation,
          'allocation-preflight-fence-rejected',
          error,
        );
      }

      let gitError: unknown;
      try {
        await this.git.allocate(allocation);
      } catch (error) {
        gitError = error;
      }

      let after: WorkspaceGitObservation;
      try {
        after = await this.inspect(row);
        this.assertSafeObservation(row, after);
      } catch (error) {
        return sinkOutcome(
          intent,
          'UNCERTAIN',
          null,
          'allocation-post-inspection-failed',
          gitError ?? error,
        );
      }
      if (after.registered) {
        return sinkOutcome(
          intent,
          'COMMITTED',
          after,
          gitError === undefined
            ? 'git-allocation-completed'
            : 'git-returned-error-but-worktree-exists',
        );
      }
      if (gitError !== undefined && !this.isExactPartialAllocation(row, after)) {
        return sinkOutcome(
          intent,
          'FAILED',
          after,
          'git-allocation-failed-without-observed-effect',
          gitError,
        );
      }
      return sinkOutcome(
        intent,
        'UNCERTAIN',
        after,
        this.isExactPartialAllocation(row, after)
          ? 'partial-branch-allocation'
          : 'git-reported-allocation-without-worktree',
        gitError ?? new WorkspaceSafetyError('Git allocation result is not observable'),
      );
    });
    return this.finishAllocationExecution(input.lease, row, intent, execution);
  }

  /** Observe Git and derive ALLOCATED, DIRTY, or COMMITTED without trusting a caller claim. */
  async refresh(lease: AttemptLease): Promise<AttemptWorkspaceRecord> {
    const row = this.readRequiredFenced(lease);
    if (isTerminalWorkspaceStatus(row.status)) return toRecord(row);
    const observation = await this.inspect(row);
    this.assertSafeObservation(row, observation);
    if (observation.registered) {
      if (this.isRemovalIntent(row)) {
        throw new WorkspaceSafetyError(
          `workspace ${row.id} has a prepared removal and must be reconciled by cleanup`,
        );
      }
      await this.reconcileCommittedEffect(
        this.allocateIntent(lease, row),
        observation,
        'workspace-refresh',
      );
      return toRecord(this.updateFromObservation(lease, row, observation));
    }
    this.markUncertain(lease, row.id);
    throw new WorkspaceSafetyError(
      `workspace ${row.id} is not present at its recorded Git location`,
    );
  }

  async markDirty(lease: AttemptLease): Promise<AttemptWorkspaceRecord> {
    const refreshed = await this.refresh(lease);
    if (refreshed.status !== 'DIRTY') {
      throw new WorkspaceSafetyError(`workspace ${refreshed.id} is not dirty`);
    }
    return refreshed;
  }

  async markCommitted(lease: AttemptLease): Promise<AttemptWorkspaceRecord> {
    const refreshed = await this.refresh(lease);
    if (refreshed.status !== 'COMMITTED') {
      throw new WorkspaceSafetyError(
        `workspace ${refreshed.id} has no clean commit after its base`,
      );
    }
    return refreshed;
  }

  preserve(lease: AttemptLease): AttemptWorkspaceRecord {
    const row = this.readRequiredFenced(lease);
    return toRecord(this.preserveRow(lease, row));
  }

  async cleanup(input: CleanupAttemptWorkspaceInput): Promise<AttemptWorkspaceRecord> {
    this.assertLease(input.lease);
    let row = this.readRequiredFenced(input.lease);
    this.assertRecordIdentity(
      row,
      attemptWorkspaceCoordinates(this.worktreesRootRealpath, input.lease.attemptId),
    );
    if (isTerminalWorkspaceStatus(row.status)) return toRecord(row);
    if (input.preserve === true) return this.preserve(input.lease);

    this.assertManagedPath(row.worktree_path);
    let observation = await this.inspect(row);
    this.assertSafeObservation(row, observation);

    if (!observation.registered) {
      if (observation.pathExists) {
        this.markUncertain(input.lease, row.id);
        throw new WorkspaceSafetyError(
          `refusing cleanup: ${row.worktree_path} is not the recorded Git worktree`,
        );
      }
      if (observation.branchExists) {
        if (!this.isExactPartialRemoval(row, observation)) {
          this.markUncertain(input.lease, row.id);
          throw new WorkspaceSafetyError(
            `refusing cleanup: branch ${row.branch} does not match the recorded removal`,
          );
        }
        if (this.requiresCommittedCleanupAuthorization(row, input.authorization)) {
          throw new WorkspaceSafetyError(
            `committed workspace ${row.id} requires integration evidence before branch cleanup`,
          );
        }
        return this.executeRemoval(
          input.lease,
          row,
          observation,
          'branch-only',
          input.authorization ?? null,
        );
      }
      if (this.isRemovalIntent(row)) {
        if (this.requiresCommittedCleanupAuthorization(row, input.authorization)) {
          throw new WorkspaceSafetyError(
            `committed workspace ${row.id} requires its original integration evidence to reconcile removal`,
          );
        }
        await this.reconcileCommittedEffect(
          this.removeIntent(input.lease, row, input.authorization ?? null),
          observation,
          'removal-observed-complete',
        );
        return toRecord(this.updateRemoved(input.lease, row));
      }
      this.markUncertain(input.lease, row.id);
      throw new WorkspaceSafetyError(`workspace ${row.id} disappeared without a prepared removal`);
    }

    if (observation.dirty !== false) {
      return toRecord(this.preserveFromObservation(input.lease, row, observation));
    }

    if (this.isRemovalIntent(row)) {
      if (this.requiresCommittedCleanupAuthorization(row, input.authorization)) {
        return toRecord(this.preserveFromObservation(input.lease, row, observation));
      }
      return this.executeRemoval(
        input.lease,
        row,
        observation,
        'worktree-and-branch',
        input.authorization ?? null,
      );
    }

    row = this.updateFromObservation(input.lease, row, observation);
    if (isTerminalWorkspaceStatus(row.status)) return toRecord(row);
    if (this.requiresCommittedCleanupAuthorization(row, input.authorization)) {
      return toRecord(this.preserveFromObservation(input.lease, row, observation));
    }
    row = this.prepareRemoval(input.lease, row);
    if (isTerminalWorkspaceStatus(row.status)) return toRecord(row);
    observation = await this.inspect(row);
    this.assertSafeObservation(row, observation);
    return this.executeRemoval(
      input.lease,
      row,
      observation,
      'worktree-and-branch',
      input.authorization ?? null,
    );
  }

  get(attemptId: string): AttemptWorkspaceRecord | undefined {
    const row = this.getRow(attemptId);
    if (!row) return undefined;
    this.assertRecordIdentity(
      row,
      attemptWorkspaceCoordinates(this.worktreesRootRealpath, attemptId),
    );
    return toRecord(row);
  }

  private async executeRemoval(
    lease: AttemptLease,
    row: AttemptWorkspaceRow,
    observation: WorkspaceGitObservation,
    mode: RemoveWorkspaceGitInput['mode'],
    authorization: IntegratedWorkspaceCleanupAuthorization | null,
  ): Promise<AttemptWorkspaceRecord> {
    const expectedHeadCommit = row.head_commit ?? row.base_commit;
    const intent = this.removeIntent(lease, row, authorization);
    const execution = await this.effects.execute(intent, observation, async (request) => {
      if (!matchesSinkRequest(intent, request)) {
        return sinkOutcome(
          intent,
          'FAILED',
          observation,
          'removal-sink-request-mismatch',
          new WorkspaceSafetyError('removal sink request does not match its prepared intent'),
        );
      }

      try {
        const beforeSink = this.readRequiredFenced(lease);
        if (isTerminalWorkspaceStatus(beforeSink.status)) {
          return sinkOutcome(
            intent,
            'CANCELLED',
            observation,
            'workspace-terminal-before-removal-sink',
          );
        }
        this.assertSameSnapshot(row, beforeSink, 'removal preflight');
      } catch (error) {
        return sinkOutcome(
          intent,
          'CANCELLED',
          observation,
          'removal-preflight-fence-rejected',
          error,
        );
      }

      let gitError: unknown;
      try {
        await this.git.remove({
          repoRootRealpath: this.repoRootRealpath,
          worktreePath: row.worktree_path,
          branch: row.branch,
          expectedHeadCommit,
          idempotencyKey: `${row.id}:remove`,
          mode,
        });
      } catch (error) {
        gitError = error;
      }

      let after: WorkspaceGitObservation;
      try {
        after = await this.inspect(row);
        this.assertSafeObservation(row, after);
      } catch (error) {
        return sinkOutcome(
          intent,
          'UNCERTAIN',
          null,
          'removal-post-inspection-failed',
          gitError ?? error,
        );
      }
      if (this.isFullyAbsent(after)) {
        return sinkOutcome(
          intent,
          'COMMITTED',
          after,
          gitError === undefined
            ? 'git-removal-completed'
            : 'git-returned-error-but-removal-complete',
        );
      }
      if (after.registered && after.dirty === true) {
        return sinkOutcome(
          intent,
          'FAILED',
          after,
          'worktree-became-dirty-before-remove',
          gitError,
        );
      }
      return sinkOutcome(
        intent,
        'UNCERTAIN',
        after,
        this.isExactPartialRemoval(row, after)
          ? 'worktree-removed-branch-remains'
          : 'git-removal-failed-with-ambiguous-state',
        gitError ?? new WorkspaceSafetyError('Git cleanup left a worktree or branch'),
      );
    });
    return this.finishRemovalExecution(lease, row, intent, execution);
  }

  private async finishAllocationExecution(
    lease: AttemptLease,
    row: AttemptWorkspaceRow,
    intent: WorkspaceGitEffectIntent,
    execution: WorkspaceGitEffectExecutionResult,
  ): Promise<AttemptWorkspaceRecord> {
    if (execution.kind === 'not-dispatched') {
      if (execution.disposition !== 'RECONCILE_ONLY') {
        this.markUncertain(lease, row.id);
        throw new WorkspaceSafetyError(
          `allocation ${intent.idempotencyKey} was not dispatched: ${execution.reasonCode}`,
        );
      }
      const replayed = await this.inspect(row);
      this.assertSafeObservation(row, replayed);
      if (replayed.registered) {
        await this.reconcileCommittedEffect(intent, replayed, execution.reasonCode);
        return toRecord(this.updateFromObservation(lease, row, replayed));
      }
      this.markUncertain(lease, row.id);
      throw new WorkspaceSafetyError(
        `allocation ${intent.idempotencyKey} was not dispatched: ${execution.reasonCode}`,
      );
    }

    const outcome = execution.outcome;
    assertSinkOutcome(intent, outcome);
    if (outcome.observation === null) {
      this.markUncertain(lease, row.id);
      throwSinkOutcome(outcome);
    }
    this.assertSafeObservation(row, outcome.observation);
    if (outcome.status === 'COMMITTED' && outcome.observation.registered) {
      return toRecord(this.updateFromObservation(lease, row, outcome.observation));
    }
    if (outcome.status === 'CANCELLED') {
      const current = this.readRequiredFenced(lease);
      if (isTerminalWorkspaceStatus(current.status)) return toRecord(current);
    }
    this.markUncertain(lease, row.id);
    throwSinkOutcome(outcome);
  }

  private async finishRemovalExecution(
    lease: AttemptLease,
    row: AttemptWorkspaceRow,
    intent: WorkspaceGitEffectIntent,
    execution: WorkspaceGitEffectExecutionResult,
  ): Promise<AttemptWorkspaceRecord> {
    if (execution.kind === 'not-dispatched') {
      if (execution.disposition !== 'RECONCILE_ONLY') {
        this.markUncertain(lease, row.id);
        throw new WorkspaceSafetyError(
          `removal ${intent.idempotencyKey} was not dispatched: ${execution.reasonCode}`,
        );
      }
      const replayed = await this.inspect(row);
      this.assertSafeObservation(row, replayed);
      if (this.isFullyAbsent(replayed)) {
        await this.reconcileCommittedEffect(intent, replayed, execution.reasonCode);
        return toRecord(this.updateRemoved(lease, row));
      }
      this.markUncertain(lease, row.id);
      throw new WorkspaceSafetyError(
        `removal ${intent.idempotencyKey} was not dispatched: ${execution.reasonCode}`,
      );
    }

    const outcome = execution.outcome;
    assertSinkOutcome(intent, outcome);
    if (outcome.observation === null) {
      this.markUncertain(lease, row.id);
      throwSinkOutcome(outcome);
    }
    this.assertSafeObservation(row, outcome.observation);
    if (outcome.status === 'COMMITTED' && this.isFullyAbsent(outcome.observation)) {
      return toRecord(this.updateRemoved(lease, row));
    }
    if (
      outcome.status === 'FAILED' &&
      outcome.observation.registered &&
      outcome.observation.dirty === true
    ) {
      return toRecord(this.preserveFromObservation(lease, row, outcome.observation));
    }
    if (outcome.status === 'CANCELLED') {
      const current = this.readRequiredFenced(lease);
      if (isTerminalWorkspaceStatus(current.status)) return toRecord(current);
    }
    this.markUncertain(lease, row.id);
    throwSinkOutcome(outcome);
  }

  private async inspect(row: AttemptWorkspaceRow): Promise<WorkspaceGitObservation> {
    this.assertManagedPath(row.worktree_path);
    return this.git.inspect(this.repoRootRealpath, row.worktree_path, row.branch, row.base_commit);
  }

  private async reconcileCommittedEffect(
    intent: WorkspaceGitEffectIntent,
    observation: WorkspaceGitObservation,
    reasonCode: string,
  ): Promise<void> {
    await this.effects.reconcile({
      intent,
      status: 'COMMITTED',
      observation,
      reasonCode,
    });
  }

  private updateFromObservation(
    lease: AttemptLease,
    row: AttemptWorkspaceRow,
    observation: WorkspaceGitObservation,
  ): AttemptWorkspaceRow {
    this.assertCompleteRegisteredObservation(row, observation);
    const status: AttemptWorkspaceStatus = observation.dirty
      ? 'DIRTY'
      : observation.headCommit === row.base_commit
        ? 'ALLOCATED'
        : 'COMMITTED';
    const recordHash = workspaceRecordHash(row, observation.pathRealpath);
    const baseTree = observation.baseTree;
    return withAttemptLeaseFence(this.db, { lease, now: this.now() }, (transaction) => {
      const updated = transaction
        .prepare(
          `UPDATE attempt_workspaces
              SET worktree_realpath = ?, record_hash = ?, base_tree = ?,
                  head_commit = ?, tree_hash = ?,
                  status = ?, removed_at = NULL, updated_at = ?
            WHERE id = ?
              AND status = ? AND worktree_realpath IS ? AND record_hash IS ?
              AND base_tree IS ? AND head_commit IS ? AND tree_hash IS ?
              AND preserved_at IS ? AND removed_at IS ?
            RETURNING *`,
        )
        .get(
          observation.pathRealpath,
          recordHash,
          baseTree,
          observation.headCommit,
          observation.treeHash,
          status,
          this.now(),
          row.id,
          ...snapshotParameters(row),
        ) as AttemptWorkspaceRow | undefined;
      if (updated) return updated;
      return this.resolveConcurrentUpdate(row, transaction, 'workspace observation');
    });
  }

  private preserveFromObservation(
    lease: AttemptLease,
    row: AttemptWorkspaceRow,
    observation: WorkspaceGitObservation,
  ): AttemptWorkspaceRow {
    this.assertCompleteRegisteredObservation(row, observation);
    const timestamp = this.now();
    const recordHash = workspaceRecordHash(row, observation.pathRealpath);
    const baseTree = observation.baseTree;
    return withAttemptLeaseFence(this.db, { lease, now: timestamp }, (transaction) => {
      const updated = transaction
        .prepare(
          `UPDATE attempt_workspaces
              SET worktree_realpath = ?, record_hash = ?, base_tree = ?,
                  head_commit = ?, tree_hash = ?,
                  status = 'PRESERVED', preserved_at = ?, removed_at = NULL, updated_at = ?
            WHERE id = ?
              AND status = ? AND worktree_realpath IS ? AND record_hash IS ?
              AND base_tree IS ? AND head_commit IS ? AND tree_hash IS ?
              AND preserved_at IS ? AND removed_at IS ?
            RETURNING *`,
        )
        .get(
          observation.pathRealpath,
          recordHash,
          baseTree,
          observation.headCommit,
          observation.treeHash,
          timestamp,
          timestamp,
          row.id,
          ...snapshotParameters(row),
        ) as AttemptWorkspaceRow | undefined;
      if (updated) return updated;
      return this.resolveConcurrentUpdate(row, transaction, 'workspace preservation');
    });
  }

  private preserveRow(lease: AttemptLease, row: AttemptWorkspaceRow): AttemptWorkspaceRow {
    if (isTerminalWorkspaceStatus(row.status)) return row;
    if (row.worktree_realpath === null || row.record_hash === null || row.base_tree === null) {
      throw new WorkspaceSafetyError(
        'cannot preserve a workspace before exact realpath observation',
      );
    }
    const timestamp = this.now();
    return withAttemptLeaseFence(this.db, { lease, now: timestamp }, (transaction) => {
      const updated = transaction
        .prepare(
          `UPDATE attempt_workspaces
              SET status = 'PRESERVED', preserved_at = ?, removed_at = NULL, updated_at = ?
            WHERE id = ?
              AND status = ? AND worktree_realpath IS ? AND record_hash IS ?
              AND base_tree IS ? AND head_commit IS ? AND tree_hash IS ?
              AND preserved_at IS ? AND removed_at IS ?
            RETURNING *`,
        )
        .get(timestamp, timestamp, row.id, ...snapshotParameters(row)) as
        | AttemptWorkspaceRow
        | undefined;
      if (updated) return updated;
      return this.resolveConcurrentUpdate(row, transaction, 'workspace preservation');
    });
  }

  private prepareRemoval(lease: AttemptLease, row: AttemptWorkspaceRow): AttemptWorkspaceRow {
    const timestamp = this.now();
    return withAttemptLeaseFence(this.db, { lease, now: timestamp }, (transaction) => {
      const updated = transaction
        .prepare(
          `UPDATE attempt_workspaces
              SET status = 'UNCERTAIN', removed_at = ?, updated_at = ?
            WHERE id = ?
              AND status = ? AND worktree_realpath IS ? AND record_hash IS ?
              AND base_tree IS ? AND head_commit IS ? AND tree_hash IS ?
              AND preserved_at IS ? AND removed_at IS ?
            RETURNING *`,
        )
        .get(timestamp, timestamp, row.id, ...snapshotParameters(row)) as
        | AttemptWorkspaceRow
        | undefined;
      if (updated) return updated;
      return this.resolveConcurrentUpdate(row, transaction, 'workspace removal preparation');
    });
  }

  private updateRemoved(lease: AttemptLease, row: AttemptWorkspaceRow): AttemptWorkspaceRow {
    const timestamp = this.now();
    return withAttemptLeaseFence(this.db, { lease, now: timestamp }, (transaction) => {
      const updated = transaction
        .prepare(
          `UPDATE attempt_workspaces
              SET status = 'REMOVED', removed_at = ?, updated_at = ?
            WHERE id = ? AND status = 'UNCERTAIN' AND removed_at IS NOT NULL
              AND status = ? AND worktree_realpath IS ? AND record_hash IS ?
              AND base_tree IS ? AND head_commit IS ? AND tree_hash IS ?
              AND preserved_at IS ? AND removed_at IS ?
            RETURNING *`,
        )
        .get(timestamp, timestamp, row.id, ...snapshotParameters(row)) as
        | AttemptWorkspaceRow
        | undefined;
      if (updated) return updated;
      return this.resolveConcurrentUpdate(row, transaction, 'workspace removal completion');
    });
  }

  private resolveConcurrentUpdate(
    expected: AttemptWorkspaceRow,
    transaction: Db,
    operation: string,
  ): AttemptWorkspaceRow {
    const current = this.getRequiredRow(expected.attempt_id, transaction);
    this.assertRecordIdentity(
      current,
      attemptWorkspaceCoordinates(this.worktreesRootRealpath, expected.attempt_id),
    );
    if (isTerminalWorkspaceStatus(current.status)) return current;
    throw new WorkspaceSafetyError(`${operation} lost its compare-and-swap fence`);
  }

  private assertCompleteRegisteredObservation(
    row: AttemptWorkspaceRow,
    observation: WorkspaceGitObservation,
  ): asserts observation is WorkspaceGitObservation & {
    pathRealpath: string;
    registeredBranch: string;
    registeredHead: string;
    branchCommit: string;
    baseTree: string;
    headCommit: string;
    treeHash: string;
    dirty: boolean;
    baseIsAncestor: true;
  } {
    if (
      !observation.registered ||
      observation.pathRealpath === undefined ||
      observation.registeredBranch !== row.branch ||
      observation.registeredHead === undefined ||
      observation.branchCommit === undefined ||
      observation.baseTree === undefined ||
      observation.headCommit === undefined ||
      observation.treeHash === undefined ||
      observation.dirty === undefined ||
      observation.baseIsAncestor !== true ||
      observation.registeredHead !== observation.headCommit ||
      observation.branchCommit !== observation.headCommit ||
      (observation.headCommit === row.base_commit && observation.baseTree !== observation.treeHash)
    ) {
      throw new WorkspaceSafetyError(
        'registered worktree observation is incomplete or inconsistent',
      );
    }
  }

  private assertSafeObservation(
    row: AttemptWorkspaceRow,
    observation: WorkspaceGitObservation,
  ): void {
    this.assertManagedPath(row.worktree_path);
    if (observation.pathExists) {
      const stat = lstatRequired(row.worktree_path);
      if (stat.isSymbolicLink() || observation.pathIsSymbolicLink === true) {
        throw new WorkspaceSafetyError('managed worktree path must not be a symbolic link');
      }
      if (!stat.isDirectory()) {
        throw new WorkspaceSafetyError('managed worktree path must be a directory');
      }
      if (observation.pathRealpath === undefined) {
        throw new WorkspaceSafetyError('existing worktree path has no realpath observation');
      }
      assertStrictlyInside(
        observation.pathRealpath,
        this.worktreesRootRealpath,
        'worktree realpath',
      );
      assertStrictlyInside(observation.pathRealpath, this.repoRootRealpath, 'worktree realpath');
      if (path.resolve(observation.pathRealpath) !== path.resolve(row.worktree_path)) {
        throw new WorkspaceSafetyError('worktree realpath does not match its deterministic path');
      }
    }
    if (observation.registered && observation.registeredBranch !== row.branch) {
      throw new WorkspaceSafetyError(
        `refusing unrelated worktree branch ${observation.registeredBranch ?? '<detached>'}`,
      );
    }
    if (
      observation.branchRegisteredPath !== undefined &&
      path.resolve(observation.branchRegisteredPath) !== path.resolve(row.worktree_path)
    ) {
      throw new WorkspaceSafetyError(
        `workspace branch is registered at another path: ${observation.branchRegisteredPath}`,
      );
    }
    if (observation.branchExists && observation.branchCommit === undefined) {
      throw new WorkspaceSafetyError('existing workspace branch has no commit observation');
    }
    if (observation.registered) this.assertCompleteRegisteredObservation(row, observation);
  }

  private assertManagedPath(candidate: string): void {
    assertStableDirectory(this.repoRootRealpath, 'repository root');
    assertStableDirectory(this.worktreesRootRealpath, 'worktrees root');
    assertStrictlyInside(candidate, this.worktreesRootRealpath, 'worktree path');
    assertStrictlyInside(candidate, this.repoRootRealpath, 'worktree path');
  }

  private isExactPartialAllocation(
    row: AttemptWorkspaceRow,
    observation: WorkspaceGitObservation,
  ): boolean {
    return (
      !observation.pathExists &&
      !observation.registered &&
      observation.branchExists &&
      observation.branchCommit === row.base_commit &&
      observation.branchRegisteredPath === undefined &&
      row.worktree_realpath === null &&
      row.removed_at === null
    );
  }

  private isExactPartialRemoval(
    row: AttemptWorkspaceRow,
    observation: WorkspaceGitObservation,
  ): boolean {
    return (
      this.isRemovalIntent(row) &&
      !observation.pathExists &&
      !observation.registered &&
      observation.branchExists &&
      observation.branchCommit === (row.head_commit ?? row.base_commit) &&
      observation.branchRegisteredPath === undefined
    );
  }

  private isRemovalIntent(row: AttemptWorkspaceRow): boolean {
    return row.status === 'UNCERTAIN' && row.worktree_realpath !== null && row.removed_at !== null;
  }

  private isFullyAbsent(observation: WorkspaceGitObservation): boolean {
    return !observation.pathExists && !observation.registered && !observation.branchExists;
  }

  private requiresCommittedCleanupAuthorization(
    row: AttemptWorkspaceRow,
    authorization: IntegratedWorkspaceCleanupAuthorization | undefined,
  ): boolean {
    const headCommit = row.head_commit ?? row.base_commit;
    if (headCommit === row.base_commit) return false;
    return !isValidCleanupAuthorization(authorization, headCommit);
  }

  private allocateIntent(lease: AttemptLease, row: AttemptWorkspaceRow): WorkspaceGitEffectIntent {
    return makeEffectIntent({
      operation: 'workspace.allocate',
      idempotencyKey: `${row.id}:allocate`,
      lease,
      row,
      expectedHeadCommit: null,
      cleanupAuthorizationDigest: null,
    });
  }

  private removeIntent(
    lease: AttemptLease,
    row: AttemptWorkspaceRow,
    authorization: IntegratedWorkspaceCleanupAuthorization | null,
  ): WorkspaceGitEffectIntent {
    return makeEffectIntent({
      operation: 'workspace.remove',
      idempotencyKey: `${row.id}:remove`,
      lease,
      row,
      expectedHeadCommit: row.head_commit ?? row.base_commit,
      cleanupAuthorizationDigest:
        authorization === null ? null : digestCleanupAuthorization(authorization),
    });
  }

  private assertRecordIdentity(
    row: AttemptWorkspaceRow,
    coordinates: AttemptWorkspaceCoordinates,
  ): void {
    if (
      row.id !== coordinates.workspaceId ||
      row.generation !== 1 ||
      row.repo_root_realpath !== this.repoRootRealpath ||
      row.worktree_path !== coordinates.worktreePath ||
      row.branch !== coordinates.branch
    ) {
      throw new WorkspaceSafetyError(`attempt workspace identity mismatch for ${row.attempt_id}`);
    }
    if (
      (row.worktree_realpath === null) !== (row.record_hash === null) ||
      (row.worktree_realpath === null) !== (row.base_tree === null)
    ) {
      throw new WorkspaceSafetyError(
        `attempt workspace observed identity is incomplete for ${row.id}`,
      );
    }
    if (
      row.worktree_realpath !== null &&
      row.record_hash !== workspaceRecordHash(row, row.worktree_realpath)
    ) {
      throw new WorkspaceSafetyError(`attempt workspace record hash mismatch for ${row.id}`);
    }
  }

  private assertLease(lease: AttemptLease): void {
    if (lease.kind !== 'attempt' || lease.attemptId.trim().length === 0) {
      throw new WorkspaceSafetyError('a valid attempt lease is required');
    }
  }

  private readFenced(lease: AttemptLease): AttemptWorkspaceRow | undefined {
    this.assertLease(lease);
    return withAttemptLeaseFence(this.db, { lease, now: this.now() }, (transaction) =>
      this.getRow(lease.attemptId, transaction),
    );
  }

  private readRequiredFenced(lease: AttemptLease): AttemptWorkspaceRow {
    const row = this.readFenced(lease);
    if (!row) throw new Error(`attempt workspace not found: ${lease.attemptId}`);
    this.assertRecordIdentity(
      row,
      attemptWorkspaceCoordinates(this.worktreesRootRealpath, lease.attemptId),
    );
    return row;
  }

  private getRow(attemptId: string, connection: Db = this.db): AttemptWorkspaceRow | undefined {
    return connection
      .prepare('SELECT * FROM attempt_workspaces WHERE attempt_id = ?')
      .get(attemptId) as AttemptWorkspaceRow | undefined;
  }

  private getRequiredRow(attemptId: string, connection: Db = this.db): AttemptWorkspaceRow {
    const row = this.getRow(attemptId, connection);
    if (!row) throw new Error(`attempt workspace not found: ${attemptId}`);
    return row;
  }

  private markUncertain(lease: AttemptLease, id: string): void {
    const timestamp = this.now();
    withAttemptLeaseFence(this.db, { lease, now: timestamp }, (transaction) => {
      transaction
        .prepare(
          `UPDATE attempt_workspaces
              SET status = 'UNCERTAIN', updated_at = ?
            WHERE id = ? AND status NOT IN ('PRESERVED', 'REMOVED')`,
        )
        .run(timestamp, id);
    });
  }

  private assertSameSnapshot(
    expected: AttemptWorkspaceRow,
    actual: AttemptWorkspaceRow,
    operation: string,
  ): void {
    if (!sameSnapshot(expected, actual)) {
      throw new WorkspaceSafetyError(`${operation} lost its compare-and-swap fence`);
    }
  }
}

/** Production adapter with bounded, environment-sanitized Git subprocesses. */
export function createNodeWorkspaceGitAdapter(): WorkspaceGitAdapter {
  return {
    resolveCommit: async (repoRootRealpath, ref) =>
      normalizeObjectId(
        await runGitCapture(repoRootRealpath, [
          'rev-parse',
          '--verify',
          '--end-of-options',
          `${ref}^{commit}`,
        ]),
        'resolved commit',
      ),

    inspect: async (repoRootRealpath, worktreePath, branch, baseCommit) => {
      const stat = lstatOrNull(worktreePath);
      const pathExists = stat !== null;
      const pathIsSymbolicLink = stat?.isSymbolicLink() ?? false;
      const pathRealpath =
        pathExists && !pathIsSymbolicLink ? fs.realpathSync(worktreePath) : undefined;
      const records = parseWorktreeList(
        await runGitCapture(repoRootRealpath, ['worktree', 'list', '--porcelain', '-z']),
      );
      const targetPath = path.resolve(worktreePath);
      const registered = records.find((record) => path.resolve(record.path) === targetPath);
      const branchRecord = records.find((record) => record.branch === branch);
      const ref = `refs/heads/${branch}`;
      const branchProbe = await runGitResult(repoRootRealpath, [
        'show-ref',
        '--verify',
        '--quiet',
        ref,
      ]);
      if (branchProbe.code !== 0 && branchProbe.code !== 1) {
        throw gitFailure(['show-ref', '--verify', '--quiet', ref], branchProbe);
      }
      const branchExists = branchProbe.code === 0;
      const branchCommit = branchExists
        ? normalizeObjectId(
            await runGitCapture(repoRootRealpath, [
              'rev-parse',
              '--verify',
              '--end-of-options',
              `${ref}^{commit}`,
            ]),
            'workspace branch commit',
          )
        : undefined;

      const common = {
        pathExists,
        ...(pathIsSymbolicLink ? { pathIsSymbolicLink: true } : {}),
        ...(pathRealpath === undefined ? {} : { pathRealpath }),
        branchExists,
        ...(branchCommit === undefined ? {} : { branchCommit }),
        ...(branchRecord === undefined ? {} : { branchRegisteredPath: branchRecord.path }),
      };

      if (!registered) {
        return {
          ...common,
          registered: false,
        };
      }

      const registeredBranch = registered.branch;
      const registeredHead =
        registered.head === undefined
          ? undefined
          : normalizeObjectId(registered.head, 'registered worktree HEAD');
      if (!pathExists || pathIsSymbolicLink) {
        return {
          ...common,
          registered: true,
          ...(registeredBranch === undefined ? {} : { registeredBranch }),
          ...(registeredHead === undefined ? {} : { registeredHead }),
        };
      }
      const [headCommit, treeHash, baseTree, status] = await Promise.all([
        runGitCapture(worktreePath, ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}']),
        runGitCapture(worktreePath, ['rev-parse', '--verify', '--end-of-options', 'HEAD^{tree}']),
        runGitCapture(worktreePath, [
          'rev-parse',
          '--verify',
          '--end-of-options',
          `${baseCommit}^{tree}`,
        ]),
        runGitCapture(worktreePath, ['status', '--porcelain', '--untracked-files=all']),
      ]);
      const normalizedHead = normalizeObjectId(headCommit, 'worktree HEAD');
      const normalizedTree = normalizeObjectId(treeHash, 'worktree tree');
      const normalizedBaseTree = normalizeObjectId(baseTree, 'workspace base tree');
      const ancestry = await runGitResult(worktreePath, [
        'merge-base',
        '--is-ancestor',
        baseCommit,
        normalizedHead,
      ]);
      if (ancestry.code !== 0 && ancestry.code !== 1) {
        throw gitFailure(['merge-base', '--is-ancestor', baseCommit, normalizedHead], ancestry);
      }
      return {
        ...common,
        registered: true,
        ...(registeredBranch === undefined ? {} : { registeredBranch }),
        ...(registeredHead === undefined ? {} : { registeredHead }),
        baseTree: normalizedBaseTree,
        headCommit: normalizedHead,
        treeHash: normalizedTree,
        dirty: status.length > 0,
        baseIsAncestor: ancestry.code === 0,
      };
    },

    allocate: async (input) => {
      if (input.branch !== branchName('attempt', input.attemptKey)) {
        throw new WorkspaceSafetyError('allocation branch does not match its attempt identity');
      }
      if (lstatOrNull(input.worktreePath) !== null) {
        throw new WorkspaceSafetyError('allocation path became occupied before Git worktree add');
      }
      const args = input.reuseBranch
        ? ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', input.worktreePath, input.branch]
        : [
            '-c',
            'core.hooksPath=/dev/null',
            'worktree',
            'add',
            '-b',
            input.branch,
            input.worktreePath,
            input.baseCommit,
          ];
      await runGitVoid(input.repoRootRealpath, args);
    },

    remove: async (input) => {
      if (input.mode === 'worktree-and-branch') {
        const stat = lstatRequired(input.worktreePath);
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          throw new WorkspaceSafetyError('refusing to remove a non-directory or symbolic link');
        }
        if (
          path.resolve(fs.realpathSync(input.worktreePath)) !== path.resolve(input.worktreePath)
        ) {
          throw new WorkspaceSafetyError('refusing to remove a redirected worktree path');
        }
        const [head, branchHead, status] = await Promise.all([
          runGitCapture(input.worktreePath, [
            'rev-parse',
            '--verify',
            '--end-of-options',
            'HEAD^{commit}',
          ]),
          runGitCapture(input.repoRootRealpath, [
            'rev-parse',
            '--verify',
            '--end-of-options',
            `refs/heads/${input.branch}^{commit}`,
          ]),
          runGitCapture(input.worktreePath, ['status', '--porcelain', '--untracked-files=all']),
        ]);
        if (
          normalizeObjectId(head, 'removal worktree HEAD') !== input.expectedHeadCommit ||
          normalizeObjectId(branchHead, 'removal branch HEAD') !== input.expectedHeadCommit
        ) {
          throw new WorkspaceSafetyError('worktree or branch changed before removal');
        }
        if (status.length > 0) {
          throw new WorkspaceDirtyRaceError('worktree became dirty before final removal');
        }
        await runGitVoid(input.repoRootRealpath, [
          '-c',
          'core.hooksPath=/dev/null',
          'worktree',
          'remove',
          input.worktreePath,
        ]);
      } else if (lstatOrNull(input.worktreePath) !== null) {
        throw new WorkspaceSafetyError('branch-only cleanup found an occupied worktree path');
      }

      const records = parseWorktreeList(
        await runGitCapture(input.repoRootRealpath, ['worktree', 'list', '--porcelain', '-z']),
      );
      if (records.some((record) => record.branch === input.branch)) {
        throw new WorkspaceSafetyError('refusing to delete a branch registered by a worktree');
      }
      const branchHead = normalizeObjectId(
        await runGitCapture(input.repoRootRealpath, [
          'rev-parse',
          '--verify',
          '--end-of-options',
          `refs/heads/${input.branch}^{commit}`,
        ]),
        'branch cleanup HEAD',
      );
      if (branchHead !== input.expectedHeadCommit) {
        throw new WorkspaceSafetyError('branch changed before final deletion');
      }
      await runGitVoid(input.repoRootRealpath, ['branch', '-D', '--', input.branch]);
    },
  };
}

interface PorcelainWorktree {
  path: string;
  head?: string;
  branch?: string;
}

function parseWorktreeList(output: string): PorcelainWorktree[] {
  const records: PorcelainWorktree[] = [];
  let current: PorcelainWorktree | undefined;
  for (const field of output.split('\0')) {
    if (field.startsWith('worktree ')) {
      if (current) records.push(current);
      current = { path: field.slice('worktree '.length) };
    } else if (current && field.startsWith('HEAD ')) {
      current.head = field.slice('HEAD '.length);
    } else if (current && field.startsWith('branch refs/heads/')) {
      current.branch = field.slice('branch refs/heads/'.length);
    } else if (field.length === 0 && current) {
      records.push(current);
      current = undefined;
    }
  }
  if (current) records.push(current);
  return records;
}

function assertStrictlyInside(candidate: string, parent: string, label: string): void {
  const relative = path.relative(parent, candidate);
  if (
    relative.length === 0 ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new WorkspaceSafetyError(`${label} must be strictly inside ${parent}: ${candidate}`);
  }
}

function mkdirInsideWithoutSymlink(candidate: string, parentRealpath: string): void {
  assertStableDirectory(parentRealpath, 'repository root');
  const relative = path.relative(parentRealpath, candidate);
  assertStrictlyInside(candidate, parentRealpath, 'worktrees root');
  let cursor = parentRealpath;
  for (const segment of relative.split(path.sep)) {
    cursor = path.join(cursor, segment);
    let stat = lstatOrNull(cursor);
    if (!stat) {
      try {
        fs.mkdirSync(cursor, { mode: 0o700 });
      } catch (error) {
        if (!isNodeError(error, 'EEXIST')) throw error;
      }
      stat = lstatRequired(cursor);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new WorkspaceSafetyError(
        `worktrees root contains a non-directory or symlink: ${cursor}`,
      );
    }
  }
}

function assertStableDirectory(candidate: string, label: string): void {
  const stat = lstatRequired(candidate);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new WorkspaceSafetyError(`${label} is not a stable directory: ${candidate}`);
  }
  if (path.resolve(fs.realpathSync(candidate)) !== path.resolve(candidate)) {
    throw new WorkspaceSafetyError(`${label} was redirected: ${candidate}`);
  }
}

function lstatOrNull(candidate: string): fs.Stats | null {
  try {
    return fs.lstatSync(candidate);
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return null;
    throw error;
  }
}

function lstatRequired(candidate: string): fs.Stats {
  const stat = lstatOrNull(candidate);
  if (!stat) throw new WorkspaceSafetyError(`path does not exist: ${candidate}`);
  return stat;
}

function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error && error.code === code;
}

function isTerminalWorkspaceStatus(status: AttemptWorkspaceStatus): boolean {
  return status === 'PRESERVED' || status === 'REMOVED';
}

function snapshotParameters(
  row: AttemptWorkspaceRow,
): [
  AttemptWorkspaceStatus,
  string | null,
  string | null,
  string | null,
  string | null,
  string | null,
  string | null,
  string | null,
] {
  return [
    row.status,
    row.worktree_realpath,
    row.record_hash,
    row.base_tree,
    row.head_commit,
    row.tree_hash,
    row.preserved_at,
    row.removed_at,
  ];
}

function sameSnapshot(left: AttemptWorkspaceRow, right: AttemptWorkspaceRow): boolean {
  return (
    left.id === right.id &&
    left.attempt_id === right.attempt_id &&
    left.generation === right.generation &&
    left.repo_root_realpath === right.repo_root_realpath &&
    left.worktree_path === right.worktree_path &&
    left.branch === right.branch &&
    left.base_commit === right.base_commit &&
    snapshotParameters(left).every((value, index) => value === snapshotParameters(right)[index])
  );
}

function isValidCleanupAuthorization(
  authorization: IntegratedWorkspaceCleanupAuthorization | undefined,
  expectedHeadCommit: string,
): authorization is IntegratedWorkspaceCleanupAuthorization {
  return (
    authorization?.kind === 'integrated' &&
    authorization.headCommit === expectedHeadCommit &&
    /^sha256:[0-9a-f]{64}$/.test(authorization.evidenceBundleDigest) &&
    authorization.integrationEffectId.trim().length > 0
  );
}

function digestCleanupAuthorization(
  authorization: IntegratedWorkspaceCleanupAuthorization,
): string {
  return sha256Digest(
    JSON.stringify({
      kind: authorization.kind,
      headCommit: authorization.headCommit,
      evidenceBundleDigest: authorization.evidenceBundleDigest,
      integrationEffectId: authorization.integrationEffectId,
    }),
  );
}

function makeEffectIntent(input: {
  operation: WorkspaceGitEffectIntent['operation'];
  idempotencyKey: string;
  lease: AttemptLease;
  row: AttemptWorkspaceRow;
  expectedHeadCommit: string | null;
  cleanupAuthorizationDigest: string | null;
}): WorkspaceGitEffectIntent {
  const requestDigest = sha256Digest(
    JSON.stringify({
      operation: input.operation,
      workspaceId: input.row.id,
      workspaceGeneration: input.row.generation,
      workspaceRecordHash: input.operation === 'workspace.allocate' ? null : input.row.record_hash,
      baseTree: input.operation === 'workspace.allocate' ? null : input.row.base_tree,
      repoRootRealpath: input.row.repo_root_realpath,
      worktreePath: input.row.worktree_path,
      branch: input.row.branch,
      baseCommit: input.row.base_commit,
      expectedHeadCommit: input.expectedHeadCommit,
      cleanupAuthorizationDigest: input.cleanupAuthorizationDigest,
    }),
  );
  return {
    operation: input.operation,
    idempotencyKey: input.idempotencyKey,
    requestDigest,
    lease: input.lease,
    workspaceId: input.row.id,
    workspaceGeneration: input.row.generation,
    workspaceRecordHash: input.operation === 'workspace.allocate' ? null : input.row.record_hash,
    repoRootRealpath: input.row.repo_root_realpath,
    worktreePath: input.row.worktree_path,
    branch: input.row.branch,
    baseCommit: input.row.base_commit,
    baseTree: input.operation === 'workspace.allocate' ? null : input.row.base_tree,
    expectedHeadCommit: input.expectedHeadCommit,
    cleanupAuthorizationDigest: input.cleanupAuthorizationDigest,
  };
}

function matchesSinkRequest(
  intent: WorkspaceGitEffectIntent,
  request: WorkspaceGitEffectSinkRequest,
): boolean {
  return (
    request.operation === intent.operation &&
    request.idempotencyKey === intent.idempotencyKey &&
    request.requestDigest === intent.requestDigest
  );
}

function sinkOutcome(
  intent: WorkspaceGitEffectIntent,
  status: WorkspaceGitEffectSinkOutcome['status'],
  observation: WorkspaceGitObservation | null,
  reasonCode: string,
  error?: unknown,
): WorkspaceGitEffectSinkOutcome {
  return {
    operation: intent.operation,
    idempotencyKey: intent.idempotencyKey,
    requestDigest: intent.requestDigest,
    status,
    observation,
    reasonCode,
    ...(error === undefined ? {} : { error }),
  };
}

function assertSinkOutcome(
  intent: WorkspaceGitEffectIntent,
  outcome: WorkspaceGitEffectSinkOutcome,
): void {
  if (!matchesSinkRequest(intent, outcome)) {
    throw new WorkspaceSafetyError(
      'effect boundary returned an outcome for a different Git intent',
    );
  }
}

function throwSinkOutcome(outcome: WorkspaceGitEffectSinkOutcome): never {
  if (outcome.error instanceof Error) throw outcome.error;
  throw new WorkspaceSafetyError(
    `${outcome.operation} did not commit: ${outcome.status}/${outcome.reasonCode}`,
  );
}

function workspaceRecordHash(row: AttemptWorkspaceRow, worktreeRealpath: string): string {
  return deriveWorkspaceRecordHash({
    schemaVersion: 'beaver.workspace-identity/v1',
    workspaceId: row.id,
    generation: row.generation,
    pathFlavor: process.platform === 'win32' ? 'win32' : 'posix',
    rootRealpathHash: sha256Id(worktreeRealpath),
  });
}

function sha256Digest(value: string): string {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

function normalizeObjectId(value: string, label: string): string {
  const normalized = value.trim();
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(normalized)) {
    throw new WorkspaceSafetyError(`${label} is not a canonical Git object id`);
  }
  return normalized;
}

function toRecord(row: AttemptWorkspaceRow): AttemptWorkspaceRecord {
  return {
    id: row.id,
    attemptId: row.attempt_id,
    generation: row.generation,
    workspaceRecordHash: row.record_hash,
    repoRootRealpath: row.repo_root_realpath,
    worktreePath: row.worktree_path,
    worktreeRealpath: row.worktree_realpath,
    branch: row.branch,
    baseCommit: row.base_commit,
    baseTree: row.base_tree,
    headCommit: row.head_commit,
    treeHash: row.tree_hash,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    preservedAt: row.preserved_at,
    removedAt: row.removed_at,
  };
}

const GIT_TIMEOUT_MS = 30_000;
const GIT_OUTPUT_LIMIT_BYTES = 1024 * 1024;

interface GitResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function runGitCapture(cwd: string, args: string[]): Promise<string> {
  const result = await runGitResult(cwd, args);
  if (result.code !== 0) throw gitFailure(args, result);
  return result.stdout;
}

async function runGitVoid(cwd: string, args: string[]): Promise<void> {
  await runGitCapture(cwd, args);
}

function runGitResult(cwd: string, args: string[]): Promise<GitResult> {
  return new Promise<GitResult>((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      env: sanitizedGitEnvironment(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let limitError: Error | undefined;
    let settled = false;
    const timer = setTimeout(() => {
      limitError = new WorkspaceSafetyError(`git ${args[0] ?? '<unknown>'} timed out`);
      child.kill('SIGKILL');
    }, GIT_TIMEOUT_MS);

    const append = (target: Buffer[], chunk: Buffer, stream: 'stdout' | 'stderr'): void => {
      if (limitError) return;
      if (stream === 'stdout') stdoutBytes += chunk.length;
      else stderrBytes += chunk.length;
      if (stdoutBytes > GIT_OUTPUT_LIMIT_BYTES || stderrBytes > GIT_OUTPUT_LIMIT_BYTES) {
        limitError = new WorkspaceSafetyError(`git ${args[0] ?? '<unknown>'} output exceeded cap`);
        child.kill('SIGKILL');
        return;
      }
      target.push(chunk);
    };
    child.stdout?.on('data', (chunk: Buffer) => append(stdout, chunk, 'stdout'));
    child.stderr?.on('data', (chunk: Buffer) => append(stderr, chunk, 'stderr'));
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (limitError) {
        reject(limitError);
        return;
      }
      resolve({
        code: code ?? -1,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    });
  });
}

function gitFailure(args: string[], result: GitResult): Error {
  return new Error(`git ${args.join(' ')} exited ${result.code}: ${result.stderr.trim()}`);
}

function sanitizedGitEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(environment)) {
    if (key.startsWith('GIT_')) delete environment[key];
  }
  environment.GIT_TERMINAL_PROMPT = '0';
  environment.LC_ALL = 'C';
  environment.LANG = 'C';
  return environment;
}
