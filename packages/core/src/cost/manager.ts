import type { AgentEvent } from '../types/event.js';
import {
  CostEstimateSchema,
  UsageSchema,
  cachedInputTokensOf,
  type CostEstimate,
  type Usage,
} from '../types/usage.js';
import { getAgent, type AgentRow } from '../workspace/dao/agents.js';
import { insertCost } from '../workspace/dao/costs.js';
import { insertCostTick } from '../workspace/dao/cost_ticks.js';
import { insertEvent } from '../workspace/dao/events.js';
import { getRun, type RunRow } from '../workspace/dao/runs.js';
import { getTask, type TaskRow } from '../workspace/dao/tasks.js';
import type { Db } from '../workspace/db.js';

let savepointSequence = 0;

export const COST_EVENT_TYPES = ['cost.usage.recorded', 'cost.accounting.failed'] as const;

export type CostEventType = (typeof COST_EVENT_TYPES)[number];

export interface CostUsageRecordedEvent extends AgentEvent {
  type: 'cost.usage.recorded';
  payload: {
    runId: string;
    taskId?: string;
    agentId?: string;
    provider: string;
    model: string;
    tokensIn: number;
    tokensOut: number;
    cachedInputTokens: number;
    costUsd: number;
  };
}

export interface CostAccountingFailedEvent extends AgentEvent {
  type: 'cost.accounting.failed';
  payload: { message: string };
}

export type CostEvent = CostUsageRecordedEvent | CostAccountingFailedEvent;
export type CostEventListener = (event: CostEvent) => void;

export class CostAccountingError extends Error {
  readonly code = 'COST_ACCOUNTING_FAILED';

  constructor(
    message: string,
    public readonly originalCause?: unknown,
  ) {
    super(message);
    this.name = 'CostAccountingError';
  }
}

export interface CostLedgerOptions {
  db: Db;
  runId: string;
  /** Optional task attribution. */
  taskId?: string;
  /** Optional agent attribution. Its task is derived and cross-checked. */
  agentId?: string;
  source?: string;
  now?: () => Date;
}

export interface CostReceipt {
  cost: CostEstimate;
  event: CostUsageRecordedEvent;
}

interface ResolvedContext {
  run: RunRow;
  task: TaskRow | null;
  agent: AgentRow | null;
}

/**
 * Ledger-backed cost accounting for one run/task/agent context.
 *
 * The append-only costs table is authoritative. Denormalized spent_usd
 * columns, live cost ticks, and the accounting event are synchronized in
 * the same savepoint as every cost row. This class never limits execution.
 */
export class CostLedger {
  private readonly db: Db;
  private readonly runId: string;
  private readonly requestedTaskId: string | undefined;
  private readonly agentId: string | undefined;
  private readonly source: string;
  private readonly now: () => Date;

  constructor(opts: CostLedgerOptions) {
    this.db = opts.db;
    this.runId = opts.runId;
    this.requestedTaskId = opts.taskId;
    this.agentId = opts.agentId;
    this.source = opts.source ?? opts.agentId ?? 'cost-ledger';
    this.now = opts.now ?? (() => new Date());
  }

  /** Validate run/task/agent attribution before a provider process starts. */
  verifyContext(onEvent?: CostEventListener): void {
    try {
      this.resolveContext();
    } catch (error) {
      throw this.accountingFailure('failed to resolve cost attribution', error, onEvent);
    }
  }

  /** Atomically append usage, synchronize rollups, and persist its event. */
  recordUsage(
    provider: string,
    usageInput: Usage,
    costInput: CostEstimate,
    onEvent?: CostEventListener,
  ): CostReceipt {
    try {
      const usage = UsageSchema.parse(usageInput);
      const cost = CostEstimateSchema.parse(costInput);
      if (cost.tokensIn !== usage.tokensIn || cost.tokensOut !== usage.tokensOut) {
        throw new Error('cost token totals do not match provider usage');
      }
      if (provider.trim().length === 0) throw new Error('provider name must not be empty');

      const savepoint = `beaver_cost_${++savepointSequence}`;
      this.db.exec(`SAVEPOINT ${savepoint}`);
      let event: CostUsageRecordedEvent;
      try {
        const context = this.resolveContext();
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

        event = {
          ts,
          source: this.source,
          type: 'cost.usage.recorded',
          payload: {
            runId: this.runId,
            ...(context.task !== null ? { taskId: context.task.id } : {}),
            ...(context.agent !== null ? { agentId: context.agent.id } : {}),
            provider,
            model: usage.model,
            tokensIn: usage.tokensIn,
            tokensOut: usage.tokensOut,
            cachedInputTokens: cachedInputTokensOf(usage),
            costUsd: cost.usd,
          },
        };
        this.insertCostEvent(event);
        this.db.exec(`RELEASE ${savepoint}`);
      } catch (error) {
        try {
          this.db.exec(`ROLLBACK TO ${savepoint}`);
        } finally {
          this.db.exec(`RELEASE ${savepoint}`);
        }
        throw error;
      }

      this.notify(event, onEvent);
      return { cost, event };
    } catch (error) {
      if (error instanceof CostAccountingError) throw error;
      throw this.accountingFailure('failed to record provider usage', error, onEvent);
    }
  }

  /** Convert ambiguous cost/usage failures into a persisted typed error. */
  accountingFailure(
    message: string,
    cause?: unknown,
    onEvent?: CostEventListener,
  ): CostAccountingError {
    const detail = cause instanceof Error ? `${message}: ${cause.message}` : message;
    const error = new CostAccountingError(detail, cause);
    const event: CostAccountingFailedEvent = {
      ts: this.nowIso(),
      source: this.source,
      type: 'cost.accounting.failed',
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
    if (!run) throw new Error(`cost run does not exist: ${this.runId}`);

    const agent = this.agentId === undefined ? null : getAgent(this.db, this.agentId);
    if (this.agentId !== undefined && !agent) {
      throw new Error(`cost agent does not exist: ${this.agentId}`);
    }

    const effectiveTaskId = this.requestedTaskId ?? agent?.task_id;
    const task = effectiveTaskId === undefined ? null : getTask(this.db, effectiveTaskId);
    if (effectiveTaskId !== undefined && !task) {
      throw new Error(`cost task does not exist: ${effectiveTaskId}`);
    }
    if (task !== null && task.run_id !== run.id) {
      throw new Error(`cost task ${task.id} does not belong to run ${run.id}`);
    }
    if (agent !== null && task !== null && agent.task_id !== task.id) {
      throw new Error(`cost agent ${agent.id} does not belong to task ${task.id}`);
    }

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

  private persistStandalone(event: CostEvent, onEvent?: CostEventListener): void {
    this.insertCostEvent(event);
    this.notify(event, onEvent);
  }

  private insertCostEvent(event: CostEvent): void {
    insertEvent(this.db, {
      run_id: this.runId,
      ts: event.ts,
      source: event.source,
      type: event.type,
      payload_json: JSON.stringify(event.payload),
    });
  }

  private notify(event: CostEvent, onEvent?: CostEventListener): void {
    if (onEvent === undefined) return;
    try {
      onEvent(event);
    } catch {
      // Observability callbacks cannot roll back already-durable accounting.
    }
  }

  private nowIso(): string {
    return this.now().toISOString();
  }
}
