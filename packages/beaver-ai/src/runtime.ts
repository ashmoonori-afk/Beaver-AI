import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  CORE_EXECUTOR_KINDS,
  CompiledWorkflowIRV1Schema,
  WORKFLOW_API_VERSION,
  WORKFLOW_COMPILER_VERSION,
  answer as answerCheckpoint,
  canonicalJson,
  claimRunLease,
  classifyResumeMode,
  closeDb,
  compileWorkflowV1,
  coordinateDurableRun,
  createExecutorRegistry,
  deepFreeze,
  forkWorkflowRun,
  getCheckpoint,
  getProject,
  getRun,
  inspectRun,
  insertProject,
  listWorkflowEventsSince,
  openDb,
  persistCompiledWorkflowRun,
  projectIdForRoot,
  requestCancellation,
  runMigrations,
  sha256Id,
  acquireRecoveryLease,
  type CancellationRequestReceipt,
  type CommitPassingEvidence,
  type CompiledWorkflowBundleV1,
  type CompileWorkflowV1Input,
  type Db,
  type ExecutorRegistry,
  type ForkWorkflowRunResult,
  type MigrateResult,
  type ProjectRow,
  type RecoverySession,
  type RunCoordinatorReceipt,
  type RunInspection,
  type TrustedCheckpointActor,
  type WorkflowEventEnvelope,
} from '@beaver-ai/core';

const RUNTIME_SCHEMA_VERSION = 'beaver.headless-runtime/v1' as const;
const DEFAULT_BEAVER_DIR = '.beaver';
const DEFAULT_RUN_LEASE_TTL_MS = 30_000;
const DEFAULT_ATTEMPT_LEASE_TTL_MS = 30_000;
const DEFAULT_MAX_CONCURRENCY = 4;
const DEFAULT_MAX_TICKS = 1_000;
const REQUIRED_RUNTIME_MIGRATION = '012_terminal_event_guard';
const REQUIRED_RUNTIME_TABLES = Object.freeze([
  'projects',
  'workflow_definitions',
  'workflow_versions',
  'runs',
  'events',
  'node_runs',
  'node_attempts',
  'attempt_workspaces',
  'provider_invocations',
  'effect_receipts',
  'checkpoints',
  'evidence_bundles',
  'usage_observations',
  'workflow_forks',
] as const);

export type BeaverRuntimeErrorCode =
  | 'HEADLESS_INVALID_ARGUMENT'
  | 'HEADLESS_NOT_INITIALIZED'
  | 'HEADLESS_REGISTRY_INVALID'
  | 'HEADLESS_IDENTITY_CONFLICT'
  | 'HEADLESS_LEDGER_CORRUPT'
  | 'HEADLESS_EXECUTION_UNSUPPORTED'
  | 'HEADLESS_RESUME_MODE_MISMATCH';

export class BeaverRuntimeError extends Error {
  override readonly name = 'BeaverRuntimeError';

  constructor(
    readonly code: BeaverRuntimeErrorCode,
    readonly operation: string,
    readonly reason: string,
  ) {
    super(`${code}: ${operation}: ${reason}`);
  }
}

export interface BeaverRuntimeV1Options {
  /** Existing project directory. initialize() creates only its .beaver directory. */
  readonly rootPath?: string;
  /** Durable SQLite file. In-memory databases are deliberately unsupported. */
  readonly dbPath?: string;
  /** Exact six-kind registry; it is revalidated at this trust boundary. */
  readonly registry: ExecutorRegistry;
  /** Trusted atomic evidence gate supplied by the embedding host. */
  readonly commitPassingEvidence: CommitPassingEvidence;
  readonly now?: () => string;
  readonly ownerPrefix?: string;
  readonly runLeaseTtlMs?: number;
  readonly attemptLeaseTtlMs?: number;
  readonly maxConcurrency?: number;
  readonly maxTicks?: number;
}

export interface RuntimeInitializationReceipt {
  readonly schemaVersion: typeof RUNTIME_SCHEMA_VERSION;
  readonly project: ProjectRow;
  readonly rootPath: string;
  readonly dbPath: string;
  readonly migrations: MigrateResult;
}

export interface CompileCheckRequest extends CompileWorkflowV1Input {
  readonly mode: 'check-only';
}

export interface CompileCheckReport {
  readonly schemaVersion: 'beaver.compile-check/v1';
  readonly valid: true;
  readonly definitionName: string;
  readonly sourceHash: `sha256:${string}`;
  readonly policySnapshotHash: `sha256:${string}`;
  readonly irHash: `sha256:${string}`;
  readonly nodeCount: number;
  readonly topologicalOrder: readonly string[];
  readonly writes: {
    readonly runs: 0;
    readonly events: 0;
    readonly providerInvocations: 0;
    readonly usageObservations: 0;
    readonly workspaces: 0;
    readonly gitEffects: 0;
  };
}

export interface CompiledWorkflowCheck {
  readonly report: CompileCheckReport;
  readonly bundle: CompiledWorkflowBundleV1;
}

export interface RuntimeDriveOptions {
  readonly owner?: string;
  readonly runLeaseTtlMs?: number;
  readonly attemptLeaseTtlMs?: number;
  readonly maxConcurrency?: number;
  readonly maxTicks?: number;
}

export interface StartWorkflowRequest extends RuntimeDriveOptions {
  /** Unique start identity. Every reuse conflicts; inspect/resume the existing run instead. */
  readonly requestId: string;
  readonly goal: string;
  readonly bundle: CompiledWorkflowBundleV1;
}

export interface StartedWorkflowReceipt {
  readonly schemaVersion: typeof RUNTIME_SCHEMA_VERSION;
  readonly executionId: string;
  readonly runId: string;
  readonly workflowDefinitionId: string;
  readonly workflowVersionId: string;
  readonly irHash: `sha256:${string}`;
  readonly coordination: RunCoordinatorReceipt;
}

export type ResumeRequestMode = 'auto' | 'normal' | 'cancel-recovery';

export interface ResumeWorkflowRequest extends RuntimeDriveOptions {
  readonly runId: string;
  readonly mode?: ResumeRequestMode;
}

export interface ResumedWorkflowReceipt {
  readonly schemaVersion: typeof RUNTIME_SCHEMA_VERSION;
  readonly recovery: RecoverySession | FreshPendingRecoverySession;
  readonly coordination: RunCoordinatorReceipt;
}

export interface FreshPendingRecoverySession {
  readonly schemaVersion: 'beaver.fresh-pending-recovery/v1';
  readonly runId: string;
  readonly executionId: string;
  readonly workflowVersionId: string;
  readonly irHash: string;
  readonly mode: 'fresh-pending';
  readonly lease: ReturnType<typeof claimRunLease>;
  readonly recoveryPoint: {
    readonly runStatus: 'PENDING';
    readonly lastTypedEventId: number;
    readonly lastTypedEventType: WorkflowEventEnvelope['type'] | null;
  };
}

export interface ObserveWorkflowOptions {
  readonly afterEventId?: number;
  readonly pollMs?: number;
  readonly batchSize?: number;
  readonly signal?: AbortSignal;
}

export interface AnswerWorkflowCheckpointRequest {
  readonly checkpointId: string;
  readonly generation: number;
  readonly payloadDigest: string;
  readonly response: string;
  readonly actor: TrustedCheckpointActor;
}

export interface CheckpointDecisionReceipt {
  readonly schemaVersion: 'beaver.checkpoint-decision/v1';
  readonly checkpointId: string;
  readonly runId: string;
  readonly generation: number;
  readonly payloadDigest: string;
  readonly lifecycleState: 'DECIDED';
  readonly decidedAt: string;
  readonly decisionDigest: `sha256:${string}`;
}

export interface RequestAbortInput {
  readonly runId: string;
  readonly requestId: string;
  readonly actor: TrustedCheckpointActor;
  readonly reason?: string;
}

export interface ForkWorkflowRequest extends RuntimeDriveOptions {
  readonly sourceRunId: string;
  readonly atNodeKey: string;
  readonly idempotencyKey: string;
}

export interface HeadlessForkReceipt {
  readonly schemaVersion: typeof RUNTIME_SCHEMA_VERSION;
  readonly fork: ForkWorkflowRunResult;
  /** Null only for an idempotent replay whose child already left PENDING. */
  readonly coordination: RunCoordinatorReceipt | null;
}

interface ResolvedDriveOptions {
  readonly owner: string;
  readonly runLeaseTtlMs: number;
  readonly attemptLeaseTtlMs: number;
  readonly maxConcurrency: number;
  readonly maxTicks: number;
}

/**
 * Durable v1 headless facade.
 *
 * It composes the immutable workflow compiler/persistence, fenced leases,
 * scheduler coordinator, recovery, inspection, checkpoints, and fork lineage.
 * It intentionally never calls the legacy Beaver.run()/PRD dispatch path.
 */
export class BeaverRuntimeV1 {
  readonly rootPath: string;
  readonly dbPath: string;

  private readonly projectId: string;
  private readonly registry: ExecutorRegistry;
  private readonly commitPassingEvidence: CommitPassingEvidence;
  private readonly now: () => string;
  private readonly ownerPrefix: string;
  private readonly defaults: Omit<ResolvedDriveOptions, 'owner'>;
  private readonly activeControllers = new Map<string, AbortController>();

  constructor(options: BeaverRuntimeV1Options) {
    this.rootPath = canonicalizeExistingPath(path.resolve(options.rootPath ?? process.cwd()));
    if (options.dbPath === ':memory:') {
      throw runtimeError(
        'HEADLESS_INVALID_ARGUMENT',
        'constructor',
        'the durable v1 facade does not support in-memory databases',
      );
    }
    this.dbPath = path.resolve(
      options.dbPath ?? path.join(this.rootPath, DEFAULT_BEAVER_DIR, 'beaver.db'),
    );
    this.projectId = projectIdForRoot(this.rootPath);
    this.registry = normalizeRegistry(options.registry);
    if (typeof options.commitPassingEvidence !== 'function') {
      throw runtimeError(
        'HEADLESS_INVALID_ARGUMENT',
        'constructor',
        'commitPassingEvidence must be a function',
      );
    }
    this.commitPassingEvidence = options.commitPassingEvidence;
    this.now = options.now ?? (() => new Date().toISOString());
    this.ownerPrefix = nonEmpty(options.ownerPrefix ?? `headless:${process.pid}`, 'ownerPrefix');
    this.defaults = Object.freeze({
      runLeaseTtlMs: positiveInteger(
        options.runLeaseTtlMs ?? DEFAULT_RUN_LEASE_TTL_MS,
        'runLeaseTtlMs',
      ),
      attemptLeaseTtlMs: positiveInteger(
        options.attemptLeaseTtlMs ?? DEFAULT_ATTEMPT_LEASE_TTL_MS,
        'attemptLeaseTtlMs',
      ),
      maxConcurrency: positiveInteger(
        options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY,
        'maxConcurrency',
      ),
      maxTicks: positiveInteger(options.maxTicks ?? DEFAULT_MAX_TICKS, 'maxTicks'),
    });
  }

  initialize(): RuntimeInitializationReceipt {
    const stat = fs.statSync(this.rootPath, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) {
      throw runtimeError(
        'HEADLESS_INVALID_ARGUMENT',
        'initialize',
        `project root is not an existing directory: ${this.rootPath}`,
      );
    }
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    const db = openDb({ path: this.dbPath });
    try {
      const migrations = runMigrations(db);
      const canonicalRoot = fs.realpathSync.native(this.rootPath);
      if (canonicalRoot !== this.rootPath) {
        throw runtimeError(
          'HEADLESS_IDENTITY_CONFLICT',
          'initialize',
          'project root identity changed after runtime construction',
        );
      }
      const existing = getProject(db, this.projectId);
      if (existing && path.resolve(existing.root_path) !== canonicalRoot) {
        throw runtimeError(
          'HEADLESS_IDENTITY_CONFLICT',
          'initialize',
          `project '${this.projectId}' is pinned to another root`,
        );
      }
      const project =
        existing ??
        insertProject(db, {
          id: this.projectId,
          name: path.basename(canonicalRoot) || 'root',
          root_path: canonicalRoot,
          created_at: this.timestamp('initialize'),
        });
      return deepFreeze({
        schemaVersion: RUNTIME_SCHEMA_VERSION,
        project,
        rootPath: canonicalRoot,
        dbPath: this.dbPath,
        migrations,
      });
    } finally {
      closeDb(db);
    }
  }

  /** Pure validation/compilation. This method never opens the runtime DB. */
  compile(request: CompileCheckRequest): CompiledWorkflowCheck {
    if ((request as { mode?: unknown }).mode !== 'check-only') {
      throw runtimeError(
        'HEADLESS_EXECUTION_UNSUPPORTED',
        'compile',
        "only mode='check-only' is supported",
      );
    }
    const bundle = compileWorkflowV1(request);
    return deepFreeze({
      report: {
        schemaVersion: 'beaver.compile-check/v1',
        valid: true,
        definitionName: bundle.ir.definitionName,
        sourceHash: bundle.source.sourceHash,
        policySnapshotHash: bundle.policySnapshotHash,
        irHash: bundle.irHash,
        nodeCount: bundle.ir.nodes.length,
        topologicalOrder: bundle.ir.topologicalOrder,
        writes: {
          runs: 0,
          events: 0,
          providerInvocations: 0,
          usageObservations: 0,
          workspaces: 0,
          gitEffects: 0,
        },
      },
      bundle,
    });
  }

  async start(request: StartWorkflowRequest): Promise<StartedWorkflowReceipt> {
    const requestId = boundedIdentity(request.requestId, 'requestId');
    const goal = nonEmpty(request.goal, 'goal');
    const bundle = assertExecutableBundle(request.bundle, 'start');
    const identity = deriveStartIdentity(this.projectId, requestId, bundle);
    const drive = this.resolveDriveOptions(identity.runId, request);
    const db = this.openReadyDb();
    try {
      if (getRun(db, identity.runId)) {
        throw runtimeError(
          'HEADLESS_IDENTITY_CONFLICT',
          'start',
          `requestId is already bound to run '${identity.runId}'`,
        );
      }
      const startedAt = this.timestamp('start');
      const persisted = persistCompiledWorkflowRun(db, {
        projectId: this.projectId,
        definitionId: identity.definitionId,
        workflowVersionId: identity.workflowVersionId,
        workflowVersion: identity.workflowVersion,
        runId: identity.runId,
        executionId: identity.executionId,
        goal,
        startedAt,
        bundle,
      });
      const coordination = await this.driveFreshRun(db, identity.runId, drive);
      return deepFreeze({
        schemaVersion: RUNTIME_SCHEMA_VERSION,
        executionId: persisted.run.execution_id!,
        runId: persisted.run.id,
        workflowDefinitionId: persisted.definition.id,
        workflowVersionId: persisted.workflowVersion.id,
        irHash: bundle.irHash,
        coordination,
      });
    } finally {
      closeDb(db);
    }
  }

  async resume(request: ResumeWorkflowRequest): Promise<ResumedWorkflowReceipt> {
    const runId = boundedIdentity(request.runId, 'runId');
    const requestedMode = parseResumeMode((request as { mode?: unknown }).mode);
    const db = this.openReadyDb();
    try {
      const at = this.timestamp('resume');
      const run = getRun(db, runId);
      if (
        !run ||
        run.runtime_schema_version !== 'beaver.runtime/v1' ||
        run.execution_id === null ||
        run.workflow_version_id === null ||
        run.ir_hash === null
      ) {
        throw runtimeError(
          'HEADLESS_INVALID_ARGUMENT',
          'resume',
          `unknown or incomplete durable v1 run '${runId}'`,
        );
      }
      const drive = this.resolveDriveOptions(runId, request);
      if (run.status === 'PENDING') {
        if (requestedMode !== 'auto' && requestedMode !== 'normal') {
          throw runtimeError(
            'HEADLESS_RESUME_MODE_MISMATCH',
            'resume',
            `PENDING recovery requires 'normal' or 'auto', not '${requestedMode}'`,
          );
        }
        const lease = claimRunLease(db, {
          runId,
          owner: drive.owner,
          now: at,
          ttlMs: drive.runLeaseTtlMs,
          eligibleStatuses: ['PENDING'],
        });
        const events = listWorkflowEventsSince(db, runId, 0);
        const last = events.at(-1);
        const recovery: FreshPendingRecoverySession = deepFreeze({
          schemaVersion: 'beaver.fresh-pending-recovery/v1',
          runId,
          executionId: run.execution_id,
          workflowVersionId: run.workflow_version_id,
          irHash: run.ir_hash,
          mode: 'fresh-pending',
          lease,
          recoveryPoint: {
            runStatus: 'PENDING',
            lastTypedEventId: last?.id ?? 0,
            lastTypedEventType: last?.type ?? null,
          },
        });
        const coordination = await this.coordinate(db, lease, drive);
        return deepFreeze({ schemaVersion: RUNTIME_SCHEMA_VERSION, recovery, coordination });
      }
      const classification = classifyResumeMode(db, { runId, now: at });
      if (classification.mode === 'uncertainty-reconcile') {
        throw runtimeError(
          'HEADLESS_EXECUTION_UNSUPPORTED',
          'resume',
          'UNCERTAIN disposition reconciliation is not implemented by the durable core',
        );
      }
      const mode = requestedMode === 'auto' ? classification.mode : requestedMode;
      if (mode !== classification.mode) {
        throw runtimeError(
          'HEADLESS_RESUME_MODE_MISMATCH',
          'resume',
          `run requires '${classification.mode}', not '${mode}'`,
        );
      }
      const recovery = acquireRecoveryLease(db, {
        runId,
        mode,
        owner: drive.owner,
        now: at,
        ttlMs: drive.runLeaseTtlMs,
      });
      const coordination = await this.coordinate(db, recovery.lease, drive);
      return deepFreeze({ schemaVersion: RUNTIME_SCHEMA_VERSION, recovery, coordination });
    } finally {
      closeDb(db);
    }
  }

  async *observe(
    runIdInput: string,
    options: ObserveWorkflowOptions = {},
  ): AsyncIterable<WorkflowEventEnvelope> {
    const runId = boundedIdentity(runIdInput, 'runId');
    const afterEventId = nonNegativeInteger(options.afterEventId ?? 0, 'afterEventId');
    const pollMs = positiveInteger(options.pollMs ?? 100, 'pollMs');
    const batchSize = positiveInteger(options.batchSize ?? 500, 'batchSize');
    const db = this.openReadyDb(true);
    let cursor = afterEventId;
    try {
      while (!options.signal?.aborted) {
        const run = getRun(db, runId);
        if (!run || run.runtime_schema_version !== 'beaver.runtime/v1') {
          throw runtimeError(
            'HEADLESS_INVALID_ARGUMENT',
            'observe',
            `unknown durable v1 run '${runId}'`,
          );
        }
        const events = listWorkflowEventsSince(db, runId, cursor, batchSize);
        let observedTerminal = false;
        for (const event of events) {
          cursor = event.id;
          yield event;
          if (event.type === 'run.terminal') observedTerminal = true;
        }
        if (observedTerminal) {
          assertTerminalEventConsistency(db, runId);
          return;
        }
        if (isTerminalRunStatus(run.status)) {
          const terminalEventId = assertTerminalEventConsistency(db, runId);
          if (terminalEventId <= cursor) return;
          continue;
        }
        await waitForPoll(pollMs, options.signal);
      }
    } finally {
      closeDb(db);
    }
  }

  inspect(runIdInput: string): RunInspection {
    const runId = boundedIdentity(runIdInput, 'runId');
    const db = this.openReadyDb(true);
    try {
      const run = getRun(db, runId);
      if (run && isTerminalRunStatus(run.status)) {
        assertTerminalEventConsistency(db, runId);
      }
      return inspectRun(db, runId);
    } finally {
      closeDb(db);
    }
  }

  answer(request: AnswerWorkflowCheckpointRequest): CheckpointDecisionReceipt {
    const checkpointId = boundedIdentity(request.checkpointId, 'checkpointId');
    const db = this.openReadyDb();
    try {
      const checkpoint = getCheckpoint(db, checkpointId);
      if (!checkpoint || checkpoint.runtime_schema_version !== 'beaver.runtime/v1') {
        throw runtimeError(
          'HEADLESS_INVALID_ARGUMENT',
          'answer',
          `unknown durable v1 checkpoint '${checkpointId}'`,
        );
      }
      if (checkpoint.kind === 'effect-disposition') {
        throw runtimeError(
          'HEADLESS_EXECUTION_UNSUPPORTED',
          'answer',
          'effect-disposition requires the evidence-bound recovery reconciler',
        );
      }
      answerCheckpoint(db, checkpointId, request.response, {
        actor: request.actor,
        generation: nonNegativeInteger(request.generation, 'generation'),
        payloadDigest: nonEmpty(request.payloadDigest, 'payloadDigest'),
      });
      const decided = getCheckpoint(db, checkpointId);
      if (
        !decided ||
        decided.lifecycle_state !== 'DECIDED' ||
        decided.decided_at === null ||
        decided.decision_json === null
      ) {
        throw runtimeError(
          'HEADLESS_IDENTITY_CONFLICT',
          'answer',
          `checkpoint '${checkpointId}' did not converge to DECIDED`,
        );
      }
      return deepFreeze({
        schemaVersion: 'beaver.checkpoint-decision/v1',
        checkpointId,
        runId: decided.run_id,
        generation: decided.generation,
        payloadDigest: decided.payload_digest,
        lifecycleState: 'DECIDED',
        decidedAt: decided.decided_at,
        decisionDigest: sha256Id(decided.decision_json),
      });
    } finally {
      closeDb(db);
    }
  }

  requestAbort(request: RequestAbortInput): CancellationRequestReceipt {
    const runId = boundedIdentity(request.runId, 'runId');
    const db = this.openReadyDb();
    let receipt: CancellationRequestReceipt;
    try {
      receipt = requestCancellation(db, {
        runId,
        now: this.timestamp('requestAbort'),
        requestId: boundedIdentity(request.requestId, 'requestId'),
        actor: request.actor,
        ...(request.reason === undefined ? {} : { reason: request.reason }),
      });
    } finally {
      closeDb(db);
    }
    // The durable marker is committed before the local provider signal fires.
    this.activeControllers
      .get(runId)
      ?.abort(new Error(request.reason ?? `cancellation requested for ${runId}`));
    return receipt;
  }

  async fork(request: ForkWorkflowRequest): Promise<HeadlessForkReceipt> {
    const sourceRunId = boundedIdentity(request.sourceRunId, 'sourceRunId');
    const db = this.openReadyDb();
    try {
      const fork = forkWorkflowRun(db, {
        sourceRunId,
        atNodeKey: boundedIdentity(request.atNodeKey, 'atNodeKey'),
        idempotencyKey: boundedIdentity(request.idempotencyKey, 'idempotencyKey'),
        now: this.timestamp('fork'),
      });
      const child = getRun(db, fork.childRunId);
      if (!child || child.runtime_schema_version !== 'beaver.runtime/v1') {
        throw runtimeError(
          'HEADLESS_IDENTITY_CONFLICT',
          'fork',
          `fork child '${fork.childRunId}' is missing its v1 runtime identity`,
        );
      }
      const coordination =
        child.status === 'PENDING'
          ? await this.driveFreshRun(db, child.id, this.resolveDriveOptions(child.id, request))
          : null;
      return deepFreeze({ schemaVersion: RUNTIME_SCHEMA_VERSION, fork, coordination });
    } finally {
      closeDb(db);
    }
  }

  private openReadyDb(readOnlySurface = false): Db {
    if (!fs.existsSync(this.dbPath)) {
      throw runtimeError(
        'HEADLESS_NOT_INITIALIZED',
        readOnlySurface ? 'read' : 'write',
        'initialize() must complete before durable runtime access',
      );
    }
    let db: Db | undefined;
    try {
      if (readOnlySurface) {
        db = new DatabaseSync(this.dbPath, {
          readOnly: true,
          enableForeignKeyConstraints: true,
        });
        db.exec('PRAGMA query_only = ON');
        db.exec('PRAGMA busy_timeout = 5000');
        const queryOnly = db.prepare('PRAGMA query_only').get() as { query_only: number };
        if (queryOnly.query_only !== 1) throw new Error('query_only did not activate');
      } else {
        db = openDb({ path: this.dbPath });
      }
      assertCurrentRuntimeSchema(db);
      const project = getProject(db, this.projectId);
      if (!project) {
        throw runtimeError(
          'HEADLESS_NOT_INITIALIZED',
          readOnlySurface ? 'read' : 'write',
          `project '${this.projectId}' is not initialized`,
        );
      }
      return db;
    } catch (error) {
      if (db) closeDb(db);
      if (error instanceof BeaverRuntimeError) throw error;
      throw runtimeError(
        'HEADLESS_NOT_INITIALIZED',
        readOnlySurface ? 'read' : 'write',
        `runtime schema is unavailable or incomplete: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private async driveFreshRun(
    db: ReturnType<typeof openDb>,
    runId: string,
    drive: ResolvedDriveOptions,
  ): Promise<RunCoordinatorReceipt> {
    const at = this.timestamp('fresh-run-lease');
    const lease = claimRunLease(db, {
      runId,
      owner: drive.owner,
      now: at,
      ttlMs: drive.runLeaseTtlMs,
      eligibleStatuses: ['PENDING'],
    });
    return this.coordinate(db, lease, drive);
  }

  private async coordinate(
    db: ReturnType<typeof openDb>,
    lease: ReturnType<typeof claimRunLease>,
    drive: ResolvedDriveOptions,
  ): Promise<RunCoordinatorReceipt> {
    const controller = new AbortController();
    if (this.activeControllers.has(lease.runId)) {
      throw runtimeError(
        'HEADLESS_IDENTITY_CONFLICT',
        'coordinate',
        `run '${lease.runId}' already has an active in-process coordinator`,
      );
    }
    this.activeControllers.set(lease.runId, controller);
    try {
      return await coordinateDurableRun(db, {
        runLease: lease,
        registry: this.registry,
        commitPassingEvidence: this.commitPassingEvidence,
        workerOwner: `${drive.owner}:worker`,
        attemptTtlMs: drive.attemptLeaseTtlMs,
        maxConcurrency: drive.maxConcurrency,
        maxTicks: drive.maxTicks,
        now: () => this.timestamp('coordinate'),
        signal: controller.signal,
      });
    } finally {
      if (this.activeControllers.get(lease.runId) === controller) {
        this.activeControllers.delete(lease.runId);
      }
    }
  }

  private resolveDriveOptions(runId: string, overrides: RuntimeDriveOptions): ResolvedDriveOptions {
    return Object.freeze({
      owner: nonEmpty(overrides.owner ?? `${this.ownerPrefix}:${shortDigest(runId)}`, 'owner'),
      runLeaseTtlMs: positiveInteger(
        overrides.runLeaseTtlMs ?? this.defaults.runLeaseTtlMs,
        'runLeaseTtlMs',
      ),
      attemptLeaseTtlMs: positiveInteger(
        overrides.attemptLeaseTtlMs ?? this.defaults.attemptLeaseTtlMs,
        'attemptLeaseTtlMs',
      ),
      maxConcurrency: positiveInteger(
        overrides.maxConcurrency ?? this.defaults.maxConcurrency,
        'maxConcurrency',
      ),
      maxTicks: positiveInteger(overrides.maxTicks ?? this.defaults.maxTicks, 'maxTicks'),
    });
  }

  private timestamp(operation: string): string {
    const value = this.now();
    if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
      throw runtimeError(
        'HEADLESS_INVALID_ARGUMENT',
        operation,
        'clock must return an ISO-compatible timestamp',
      );
    }
    return new Date(Date.parse(value)).toISOString();
  }
}

function normalizeRegistry(registry: ExecutorRegistry): ExecutorRegistry {
  try {
    const kinds = [...registry.kinds];
    if (
      kinds.length !== CORE_EXECUTOR_KINDS.length ||
      kinds.some((kind, index) => kind !== CORE_EXECUTOR_KINDS[index])
    ) {
      throw new Error('registry kind order/content differs from the exact v1 core set');
    }
    return createExecutorRegistry(CORE_EXECUTOR_KINDS.map((kind) => registry.get(kind)));
  } catch (error) {
    throw runtimeError(
      'HEADLESS_REGISTRY_INVALID',
      'constructor',
      error instanceof Error ? error.message : String(error),
    );
  }
}

function canonicalizeExistingPath(candidate: string): string {
  try {
    return fs.realpathSync.native(candidate);
  } catch {
    return candidate;
  }
}

function assertCurrentRuntimeSchema(db: Db): void {
  const migrationsTable = db
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = '_migrations'")
    .get() as { present: number } | undefined;
  if (!migrationsTable) throw new Error('migration ledger is missing');
  const marker = db
    .prepare('SELECT 1 AS present FROM _migrations WHERE name = ?')
    .get(REQUIRED_RUNTIME_MIGRATION) as { present: number } | undefined;
  if (!marker) {
    throw new Error(`required migration '${REQUIRED_RUNTIME_MIGRATION}' is not applied`);
  }
  const tables = new Set(
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
        name: string;
      }>
    ).map((row) => row.name),
  );
  const missing = REQUIRED_RUNTIME_TABLES.filter((table) => !tables.has(table));
  if (missing.length > 0)
    throw new Error(`required runtime tables are missing: ${missing.join(', ')}`);
}

function assertTerminalEventConsistency(db: Db, runId: string): number {
  const run = getRun(db, runId);
  if (!run || !isTerminalRunStatus(run.status)) {
    throw runtimeError(
      'HEADLESS_LEDGER_CORRUPT',
      'terminal-consistency',
      `run '${runId}' has a terminal event without a terminal projection`,
    );
  }
  const rows = db
    .prepare(
      `SELECT id, payload_json
       FROM events
       WHERE run_id = ? AND spec_version = 'beaver.event/v1' AND type = 'run.terminal'
       ORDER BY id`,
    )
    .all(runId) as Array<{ id: number; payload_json: string | null }>;
  if (rows.length !== 1) {
    throw runtimeError(
      'HEADLESS_LEDGER_CORRUPT',
      'terminal-consistency',
      `run '${runId}' requires exactly one terminal event, observed ${rows.length}`,
    );
  }
  const terminal = rows[0]!;
  let terminalState: unknown;
  try {
    const stored = JSON.parse(terminal.payload_json ?? 'null') as {
      payload?: { state?: unknown };
    } | null;
    terminalState = stored?.payload?.state;
  } catch {
    terminalState = undefined;
  }
  const last = db.prepare('SELECT MAX(id) AS id FROM events WHERE run_id = ?').get(runId) as {
    id: number | null;
  };
  if (terminalState !== run.status || last.id !== terminal.id) {
    throw runtimeError(
      'HEADLESS_LEDGER_CORRUPT',
      'terminal-consistency',
      `run '${runId}' terminal event, projection, and last-event boundary disagree`,
    );
  }
  return terminal.id;
}

function assertExecutableBundle(
  candidate: CompiledWorkflowBundleV1,
  operation: string,
): CompiledWorkflowBundleV1 {
  try {
    if (candidate.compilerVersion !== WORKFLOW_COMPILER_VERSION) {
      throw new Error(`unsupported compiler version '${candidate.compilerVersion}'`);
    }
    if (
      candidate.adapter.id !== 'beaver.workflow-source' ||
      candidate.adapter.version !== WORKFLOW_API_VERSION
    ) {
      throw new Error(
        `unsupported source adapter '${candidate.adapter.id}@${candidate.adapter.version}'`,
      );
    }
    if (
      candidate.source.kind !== 'workflow' ||
      (candidate.source.format !== 'json' && candidate.source.format !== 'yaml')
    ) {
      throw new Error(
        `workflow-source adapter cannot execute '${candidate.source.kind}/${candidate.source.format}'`,
      );
    }
    const ir = CompiledWorkflowIRV1Schema.parse(candidate.ir);
    if (canonicalJson(ir) !== candidate.canonicalIrJson) {
      throw new Error('canonical IR JSON does not match the parsed IR');
    }
    if (sha256Id(candidate.source.bodyUtf8) !== candidate.source.sourceHash) {
      throw new Error('source body does not match sourceHash');
    }
    const normalizedDraftHash = sha256Id(
      canonicalJson({
        definitionName: ir.definitionName,
        inputs: ir.inputs,
        policy: ir.policy,
        nodes: ir.nodes,
      }),
    );
    if (candidate.adapter.normalizedDraftHash !== normalizedDraftHash) {
      throw new Error('source adapter normalized draft hash does not match the IR');
    }
    const recomputed = sha256Id(
      canonicalJson({
        compilerVersion: candidate.compilerVersion,
        policySnapshotHash: candidate.policySnapshotHash,
        adapter: candidate.adapter,
        ir,
      }),
    );
    if (recomputed !== candidate.irHash) throw new Error('IR hash does not match pinned inputs');
    for (const node of ir.nodes) {
      if (!CORE_EXECUTOR_KINDS.includes(node.kind as (typeof CORE_EXECUTOR_KINDS)[number])) {
        throw new Error(`node '${node.nodeKey}' uses unsupported kind '${node.kind}'`);
      }
      if (node.activation !== 'normal') {
        throw new Error(`node '${node.nodeKey}' uses unsupported activation '${node.activation}'`);
      }
    }
    return candidate;
  } catch (error) {
    throw runtimeError(
      'HEADLESS_EXECUTION_UNSUPPORTED',
      operation,
      error instanceof Error ? error.message : String(error),
    );
  }
}

function deriveStartIdentity(
  projectId: string,
  requestId: string,
  bundle: CompiledWorkflowBundleV1,
) {
  const definitionDigest = sha256Id(
    canonicalJson({ projectId, definitionName: bundle.ir.definitionName }),
  ).slice('sha256:'.length);
  const definitionId = `workflow-definition:${definitionDigest}`;
  const versionDigest = sha256Id(canonicalJson({ definitionId, irHash: bundle.irHash })).slice(
    'sha256:'.length,
  );
  const workflowVersion = Math.max(1, Number.parseInt(versionDigest.slice(0, 12), 16));
  return Object.freeze({
    definitionId,
    workflowVersionId: `workflow-version:${versionDigest}`,
    workflowVersion,
    executionId: deterministicIdentity('execution', projectId, requestId),
    runId: deterministicIdentity('run', projectId, requestId),
  });
}

function deterministicIdentity(kind: string, projectId: string, requestId: string): string {
  return `${kind}:${sha256Id(canonicalJson({ kind, projectId, requestId })).slice('sha256:'.length)}`;
}

function shortDigest(value: string): string {
  return sha256Id(value).slice('sha256:'.length, 'sha256:'.length + 16);
}

function parseResumeMode(value: unknown): ResumeRequestMode {
  const mode = value ?? 'auto';
  if (mode !== 'auto' && mode !== 'normal' && mode !== 'cancel-recovery') {
    throw runtimeError(
      'HEADLESS_EXECUTION_UNSUPPORTED',
      'resume',
      `unsupported resume mode '${String(mode)}'`,
    );
  }
  return mode;
}

function isTerminalRunStatus(status: string): boolean {
  return status === 'COMPLETED' || status === 'FAILED' || status === 'ABORTED';
}

function boundedIdentity(value: string, field: string): string {
  const parsed = nonEmpty(value, field);
  if (parsed.length > 255 || !/^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/.test(parsed)) {
    throw runtimeError(
      'HEADLESS_INVALID_ARGUMENT',
      field,
      'expected a bounded reference identifier',
    );
  }
  return parsed;
}

function nonEmpty(value: string, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw runtimeError('HEADLESS_INVALID_ARGUMENT', field, 'must be a non-empty string');
  }
  return value;
}

function positiveInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw runtimeError('HEADLESS_INVALID_ARGUMENT', field, 'must be a positive safe integer');
  }
  return value;
}

function nonNegativeInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw runtimeError('HEADLESS_INVALID_ARGUMENT', field, 'must be a non-negative safe integer');
  }
  return value;
}

function runtimeError(
  code: BeaverRuntimeErrorCode,
  operation: string,
  reason: string,
): BeaverRuntimeError {
  return new BeaverRuntimeError(code, operation, reason);
}

async function waitForPoll(pollMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, pollMs);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}
