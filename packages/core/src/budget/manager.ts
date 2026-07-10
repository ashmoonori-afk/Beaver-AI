import { BUDGET_DEFAULTS } from './schema.js';
import { AgentBudgetSchema, type AgentBudget } from '../types/budget.js';
import type { AgentEvent } from '../types/event.js';
import {
  CostEstimateSchema,
  UsageSchema,
  cachedInputTokensOf,
  type CostEstimate,
  type Usage,
} from '../types/usage.js';
import { getAgent, type AgentRow } from '../workspace/dao/agents.js';
import {
  insertCost,
  sumCostsByAgent,
  sumCostsByRun,
  sumCostsByTask,
} from '../workspace/dao/costs.js';
import { insertCostTick } from '../workspace/dao/cost_ticks.js';
import { insertEvent } from '../workspace/dao/events.js';
import { getRun, type RunRow } from '../workspace/dao/runs.js';
import { getTask, type TaskRow } from '../workspace/dao/tasks.js';
import type { Db } from '../workspace/db.js';

const MONEY_EPSILON = 1e-9;
let savepointSequence = 0;

export const BUDGET_EVENT_TYPES = [
  'budget.usage.recorded',
  'budget.threshold.reached',
  'budget.exceeded',
  'budget.invocation.rejected',
  'budget.accounting.failed',
] as const;

export type BudgetEventType = (typeof BUDGET_EVENT_TYPES)[number];
export type BudgetScope = 'run' | 'task' | 'agent';

export interface BudgetLimitSnapshot {
  scope: BudgetScope;
  id: string;
  limitUsd: number;
  spentUsd: number;
  remainingUsd: number;
  utilizationPct: number;
}

export interface BudgetSnapshot {
  run: BudgetLimitSnapshot;
  task: BudgetLimitSnapshot | null;
  agent: BudgetLimitSnapshot | null;
}

export interface BudgetUsageRecordedEvent extends AgentEvent {
  type: 'budget.usage.recorded';
  payload: {
    provider: string;
    model: string;
    tokensIn: number;
    tokensOut: number;
    cachedInputTokens: number;
    costUsd: number;
    snapshot: BudgetSnapshot;
  };
}

export interface BudgetThresholdReachedEvent extends AgentEvent {
  type: 'budget.threshold.reached';
  payload: BudgetLimitSnapshot & { warnThresholdPct: number };
}

export interface BudgetExceededEvent extends AgentEvent {
  type: 'budget.exceeded';
  payload: BudgetLimitSnapshot & { overByUsd: number };
}

export interface BudgetInvocationRejectedEvent extends AgentEvent {
  type: 'budget.invocation.rejected';
  payload: BudgetLimitSnapshot;
}

export interface BudgetAccountingFailedEvent extends AgentEvent {
  type: 'budget.accounting.failed';
  payload: { message: string };
}

export type BudgetEvent =
  | BudgetUsageRecordedEvent
  | BudgetThresholdReachedEvent
  | BudgetExceededEvent
  | BudgetInvocationRejectedEvent
  | BudgetAccountingFailedEvent;

export type BudgetEventListener = (event: BudgetEvent) => void;

export class BudgetExceededError extends Error {
  readonly code = 'BUDGET_EXCEEDED';

  constructor(
    public readonly limit: BudgetLimitSnapshot,
    public readonly phase: 'preflight' | 'postflight' = 'preflight',
  ) {
    super(
      `${limit.scope} budget exhausted for ${limit.id}: ` +
        `$${limit.spentUsd.toFixed(6)} spent of $${limit.limitUsd.toFixed(6)}`,
    );
    this.name = 'BudgetExceededError';
  }
}

export class BudgetAccountingError extends Error {
  readonly code = 'BUDGET_ACCOUNTING_FAILED';

  constructor(
    message: string,
    public readonly originalCause?: unknown,
  ) {
    super(message);
    this.name = 'BudgetAccountingError';
  }
}

export interface BudgetManagerOptions {
  db: Db;
  runId: string;
  /** Optional task attribution. Null task budgets use defaultTaskBudgetUsd. */
  taskId?: string;
  /** Optional agent attribution. Its task is derived and cross-checked. */
  agentId?: string;
  defaultTaskBudgetUsd?: number;
  warnThresholdPct?: number;
  source?: string;
  now?: () => Date;
}

export interface BudgetPreparation {
  budget: AgentBudget;
  snapshot: BudgetSnapshot;
  limitingSource: BudgetScope | 'caller';
}

export interface BudgetReceipt {
  cost: CostEstimate;
  before: BudgetSnapshot;
  after: BudgetSnapshot;
  exhausted: readonly BudgetLimitSnapshot[];
  exceeded: readonly BudgetLimitSnapshot[];
  events: readonly BudgetEvent[];
}

interface ResolvedContext {
  run: RunRow;
  task: TaskRow | null;
  agent: AgentRow | null;
}

/**
 * Ledger-backed budget policy for one run/task/agent context.
 *
 * The append-only costs table is authoritative. The denormalized spent_usd
 * columns are synchronized in the same savepoint as every cost row and event.
 */
export class BudgetManager {
  private readonly db: Db;
  private readonly runId: string;
  private readonly requestedTaskId: string | undefined;
  private readonly agentId: string | undefined;
  private readonly defaultTaskBudgetUsd: number;
  private readonly warnThresholdPct: number;
  private readonly source: string;
  private readonly now: () => Date;

  constructor(opts: BudgetManagerOptions) {
    this.db = opts.db;
    this.runId = opts.runId;
    this.requestedTaskId = opts.taskId;
    this.agentId = opts.agentId;
    this.defaultTaskBudgetUsd = opts.defaultTaskBudgetUsd ?? BUDGET_DEFAULTS.perTaskUsd;
    this.warnThresholdPct = opts.warnThresholdPct ?? BUDGET_DEFAULTS.warnThresholdPct;
    this.source = opts.source ?? opts.agentId ?? 'budget-manager';
    this.now = opts.now ?? (() => new Date());

    if (!Number.isFinite(this.defaultTaskBudgetUsd) || this.defaultTaskBudgetUsd <= 0) {
      throw new BudgetAccountingError('defaultTaskBudgetUsd must be a positive finite number');
    }
    if (
      !Number.isInteger(this.warnThresholdPct) ||
      this.warnThresholdPct < 1 ||
      this.warnThresholdPct > 100
    ) {
      throw new BudgetAccountingError('warnThresholdPct must be an integer from 1 to 100');
    }
  }

  snapshot(): BudgetSnapshot {
    return this.snapshotFor(this.resolveContext());
  }

  /** Resolve the strictest remaining cap before any provider process starts. */
  prepareInvocation(
    requestedBudget?: AgentBudget,
    onEvent?: BudgetEventListener,
  ): BudgetPreparation {
    let requested: AgentBudget | undefined;
    if (requestedBudget !== undefined) {
      const parsed = AgentBudgetSchema.safeParse(requestedBudget);
      if (!parsed.success) {
        throw this.accountingFailure(
          `invalid invocation budget: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
          parsed.error,
          onEvent,
        );
      }
      requested = parsed.data;
    }

    let snapshot: BudgetSnapshot;
    try {
      snapshot = this.snapshot();
    } catch (error) {
      if (error instanceof BudgetAccountingError) throw error;
      throw this.accountingFailure('failed to read budget context', error, onEvent);
    }

    const exhausted = limitsOf(snapshot).find((limit) => limit.remainingUsd <= MONEY_EPSILON);
    if (exhausted) {
      const event: BudgetInvocationRejectedEvent = {
        ts: this.nowIso(),
        source: this.source,
        type: 'budget.invocation.rejected',
        payload: exhausted,
      };
      this.persistStandalone(event, onEvent);
      throw new BudgetExceededError(exhausted, 'preflight');
    }

    const caps: { source: BudgetScope | 'caller'; usd: number }[] = limitsOf(snapshot).map(
      (limit) => ({ source: limit.scope, usd: limit.remainingUsd }),
    );
    if (requested !== undefined) caps.push({ source: 'caller', usd: requested.usd });
    const limiting = caps.reduce((lowest, candidate) =>
      candidate.usd < lowest.usd ? candidate : lowest,
    );
    const warnThresholdPct = Math.min(
      this.warnThresholdPct,
      requested?.warnThresholdPct ?? this.warnThresholdPct,
    );

    return {
      budget: { usd: limiting.usd, warnThresholdPct },
      snapshot,
      limitingSource: limiting.source,
    };
  }

  /** Atomically append usage, synchronize rollups, and persist budget events. */
  recordUsage(
    provider: string,
    usageInput: Usage,
    costInput: CostEstimate,
    onEvent?: BudgetEventListener,
  ): BudgetReceipt {
    try {
      const usage = UsageSchema.parse(usageInput);
      const cost = CostEstimateSchema.parse(costInput);
      if (cost.tokensIn !== usage.tokensIn || cost.tokensOut !== usage.tokensOut) {
        throw new Error('cost token totals do not match provider usage');
      }
      if (provider.trim().length === 0) throw new Error('provider name must not be empty');

      const savepoint = `beaver_budget_${++savepointSequence}`;
      this.db.exec(`SAVEPOINT ${savepoint}`);
      let before: BudgetSnapshot;
      let after: BudgetSnapshot;
      const events: BudgetEvent[] = [];
      try {
        const context = this.resolveContext();
        before = this.snapshotFor(context);
        const ts = this.nowIso();

        insertCost(this.db, {
          run_id: this.runId,
          ...(context.task !== null ? { task_id: context.task.id } : {}),
          ...(context.agent !== null ? { agent_id: context.agent.id } : {}),
          provider,
          tokens_in: usage.tokensIn,
          tokens_out: usage.tokensOut,
          usd: cost.usd,
          model: usage.model,
          ts,
        });
        insertCostTick(this.db, {
          run_id: this.runId,
          ts,
          provider,
          model: usage.model,
          tokens_in: usage.tokensIn,
          tokens_out: usage.tokensOut,
          usd: cost.usd,
        });
        this.syncSpentColumns(context);
        after = this.snapshotFor(context);

        events.push({
          ts,
          source: this.source,
          type: 'budget.usage.recorded',
          payload: {
            provider,
            model: usage.model,
            tokensIn: usage.tokensIn,
            tokensOut: usage.tokensOut,
            cachedInputTokens: cachedInputTokensOf(usage),
            costUsd: cost.usd,
            snapshot: after,
          },
        });

        const beforeByScope = new Map(limitsOf(before).map((limit) => [limit.scope, limit]));
        for (const limit of limitsOf(after)) {
          const previous = beforeByScope.get(limit.scope);
          if (
            previous !== undefined &&
            previous.utilizationPct < this.warnThresholdPct &&
            limit.utilizationPct >= this.warnThresholdPct
          ) {
            events.push({
              ts,
              source: this.source,
              type: 'budget.threshold.reached',
              payload: { ...limit, warnThresholdPct: this.warnThresholdPct },
            });
          }
          if (limit.spentUsd > limit.limitUsd + MONEY_EPSILON) {
            events.push({
              ts,
              source: this.source,
              type: 'budget.exceeded',
              payload: { ...limit, overByUsd: limit.spentUsd - limit.limitUsd },
            });
          }
        }

        for (const event of events) this.insertBudgetEvent(event);
        this.db.exec(`RELEASE ${savepoint}`);
      } catch (error) {
        try {
          this.db.exec(`ROLLBACK TO ${savepoint}`);
        } finally {
          this.db.exec(`RELEASE ${savepoint}`);
        }
        throw error;
      }

      this.notify(events, onEvent);
      const exhausted = limitsOf(after).filter((limit) => limit.remainingUsd <= MONEY_EPSILON);
      const exceeded = limitsOf(after).filter(
        (limit) => limit.spentUsd > limit.limitUsd + MONEY_EPSILON,
      );
      return { cost, before, after, exhausted, exceeded, events };
    } catch (error) {
      if (error instanceof BudgetAccountingError) throw error;
      throw this.accountingFailure('failed to record provider usage', error, onEvent);
    }
  }

  /** Convert any ambiguous cost/usage failure into a persisted fail-closed error. */
  accountingFailure(
    message: string,
    cause?: unknown,
    onEvent?: BudgetEventListener,
  ): BudgetAccountingError {
    const detail = cause instanceof Error ? `${message}: ${cause.message}` : message;
    const error = new BudgetAccountingError(detail, cause);
    const event: BudgetAccountingFailedEvent = {
      ts: this.nowIso(),
      source: this.source,
      type: 'budget.accounting.failed',
      payload: { message: detail },
    };
    try {
      this.persistStandalone(event, onEvent);
    } catch {
      // The typed failure must still escape if the ledger itself is unavailable.
    }
    return error;
  }

  private resolveContext(): ResolvedContext {
    const run = getRun(this.db, this.runId);
    if (!run) throw new Error(`budget run does not exist: ${this.runId}`);

    const agent = this.agentId === undefined ? null : getAgent(this.db, this.agentId);
    if (this.agentId !== undefined && !agent) {
      throw new Error(`budget agent does not exist: ${this.agentId}`);
    }

    const effectiveTaskId = this.requestedTaskId ?? agent?.task_id;
    const task = effectiveTaskId === undefined ? null : getTask(this.db, effectiveTaskId);
    if (effectiveTaskId !== undefined && !task) {
      throw new Error(`budget task does not exist: ${effectiveTaskId}`);
    }
    if (task !== null && task.run_id !== run.id) {
      throw new Error(`budget task ${task.id} does not belong to run ${run.id}`);
    }
    if (agent !== null && task !== null && agent.task_id !== task.id) {
      throw new Error(`budget agent ${agent.id} does not belong to task ${task.id}`);
    }

    return { run, task, agent };
  }

  private snapshotFor(context: ResolvedContext): BudgetSnapshot {
    const run = limitSnapshot(
      'run',
      context.run.id,
      context.run.budget_usd,
      sumCostsByRun(this.db, context.run.id),
    );
    const task =
      context.task === null
        ? null
        : limitSnapshot(
            'task',
            context.task.id,
            context.task.budget_usd ?? this.defaultTaskBudgetUsd,
            sumCostsByTask(this.db, context.task.id),
          );
    const agent =
      context.agent === null
        ? null
        : limitSnapshot(
            'agent',
            context.agent.id,
            context.agent.budget_usd,
            sumCostsByAgent(this.db, context.agent.id),
          );
    return { run, task, agent };
  }

  private syncSpentColumns(context: ResolvedContext): void {
    this.db
      .prepare(
        `UPDATE runs
         SET spent_usd = (SELECT COALESCE(SUM(usd), 0) FROM costs WHERE run_id = ?)
         WHERE id = ?`,
      )
      .run(context.run.id, context.run.id);
    if (context.task !== null) {
      this.db
        .prepare(
          `UPDATE tasks
           SET spent_usd = (SELECT COALESCE(SUM(usd), 0) FROM costs WHERE task_id = ?)
           WHERE id = ?`,
        )
        .run(context.task.id, context.task.id);
    }
    if (context.agent !== null) {
      this.db
        .prepare(
          `UPDATE agents
           SET spent_usd = (SELECT COALESCE(SUM(usd), 0) FROM costs WHERE agent_id = ?)
           WHERE id = ?`,
        )
        .run(context.agent.id, context.agent.id);
    }
  }

  private persistStandalone(event: BudgetEvent, onEvent?: BudgetEventListener): void {
    this.insertBudgetEvent(event);
    this.notify([event], onEvent);
  }

  private insertBudgetEvent(event: BudgetEvent): void {
    insertEvent(this.db, {
      run_id: this.runId,
      ts: event.ts,
      source: event.source,
      type: event.type,
      payload_json: JSON.stringify(event.payload),
    });
  }

  private notify(events: readonly BudgetEvent[], onEvent?: BudgetEventListener): void {
    if (onEvent === undefined) return;
    for (const event of events) {
      try {
        onEvent(event);
      } catch {
        // Observability callbacks cannot roll back already-durable accounting.
      }
    }
  }

  private nowIso(): string {
    return this.now().toISOString();
  }
}

function limitSnapshot(
  scope: BudgetScope,
  id: string,
  limitUsd: number,
  spentUsd: number,
): BudgetLimitSnapshot {
  if (!Number.isFinite(limitUsd) || limitUsd <= 0) {
    throw new Error(`${scope} budget must be a positive finite number`);
  }
  if (!Number.isFinite(spentUsd) || spentUsd < 0) {
    throw new Error(`${scope} spend must be a non-negative finite number`);
  }
  return {
    scope,
    id,
    limitUsd,
    spentUsd,
    remainingUsd: Math.max(0, limitUsd - spentUsd),
    utilizationPct: (spentUsd / limitUsd) * 100,
  };
}

function limitsOf(snapshot: BudgetSnapshot): BudgetLimitSnapshot[] {
  return [
    snapshot.run,
    ...(snapshot.task === null ? [] : [snapshot.task]),
    ...(snapshot.agent === null ? [] : [snapshot.agent]),
  ];
}
