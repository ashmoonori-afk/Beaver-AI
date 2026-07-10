import type { AgentEvent } from '../types/event.js';
import type { ProviderAdapter, RunOptions, RunResult, Capabilities } from '../types/provider.js';
import {
  CostEstimateSchema,
  UsageSchema,
  cachedInputTokensOf,
  type CostEstimate,
  type Usage,
} from '../types/usage.js';

import { BudgetManager, type BudgetEventListener, type BudgetReceipt } from './manager.js';

/** Provider decorator that makes every invocation budgeted and auditable. */
export class MeteredProviderAdapter implements ProviderAdapter {
  readonly name: string;
  readonly capabilities: Capabilities;

  constructor(
    private readonly delegate: ProviderAdapter,
    private readonly budgets: BudgetManager,
  ) {
    this.name = delegate.name;
    this.capabilities = delegate.capabilities;
  }

  cost(usage: Usage): CostEstimate {
    return this.delegate.cost(usage);
  }

  async run(opts: RunOptions): Promise<RunResult> {
    const budgetListener: BudgetEventListener | undefined = opts.onEvent;
    const prepared = this.budgets.prepareInvocation(opts.budget, budgetListener);
    let streamedUsage: Usage | null = null;
    let conflictingStreamModels = false;

    const onEvent = (event: AgentEvent): void => {
      if (event.type === 'agent.usage') {
        const parsed = UsageSchema.safeParse(event.payload);
        if (parsed.success) {
          if (streamedUsage !== null && streamedUsage.model !== parsed.data.model) {
            conflictingStreamModels = true;
          }
          streamedUsage = addUsage(streamedUsage, parsed.data);
        }
      }
      opts.onEvent?.(event);
    };

    let result: RunResult;
    try {
      result = await this.delegate.run({
        ...opts,
        budget: prepared.budget,
        onEvent,
      });
    } catch (runError) {
      if (streamedUsage !== null) {
        if (conflictingStreamModels) {
          throw this.budgets.accountingFailure(
            'provider failed after reporting usage for multiple models',
            runError,
            budgetListener,
          );
        }
        const cost = this.estimate(streamedUsage, budgetListener);
        this.budgets.recordUsage(this.name, streamedUsage, cost, budgetListener);
      }
      throw runError;
    }

    const usage = this.parseUsage(result.usage, budgetListener);
    const cost = this.estimate(usage, budgetListener);
    const receipt = this.budgets.recordUsage(this.name, usage, cost, budgetListener);
    return normalizeBudgetStatus(result, receipt);
  }

  private parseUsage(usage: Usage, onEvent?: BudgetEventListener): Usage {
    const parsed = UsageSchema.safeParse(usage);
    if (!parsed.success) {
      throw this.budgets.accountingFailure(
        `provider returned invalid usage: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
        parsed.error,
        onEvent,
      );
    }
    return parsed.data;
  }

  private estimate(usage: Usage, onEvent?: BudgetEventListener): CostEstimate {
    if (usage.tokensIn === 0 && usage.tokensOut === 0) {
      return {
        usd: 0,
        tokensIn: 0,
        tokensOut: 0,
        ...(usage.cachedInputTokens !== undefined
          ? { cachedInputTokens: cachedInputTokensOf(usage) }
          : {}),
      };
    }

    let raw: CostEstimate;
    try {
      raw = this.delegate.cost(usage);
    } catch (error) {
      throw this.budgets.accountingFailure(
        `provider cost lookup failed for ${this.name}/${usage.model}`,
        error,
        onEvent,
      );
    }
    const parsed = CostEstimateSchema.safeParse(raw);
    if (!parsed.success) {
      throw this.budgets.accountingFailure(
        `provider returned invalid cost: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
        parsed.error,
        onEvent,
      );
    }
    if (parsed.data.tokensIn !== usage.tokensIn || parsed.data.tokensOut !== usage.tokensOut) {
      throw this.budgets.accountingFailure(
        'provider cost token totals do not match usage',
        undefined,
        onEvent,
      );
    }
    return parsed.data;
  }
}

export function meterProviderAdapter(
  adapter: ProviderAdapter,
  budgets: BudgetManager,
): ProviderAdapter {
  return new MeteredProviderAdapter(adapter, budgets);
}

function addUsage(current: Usage | null, next: Usage): Usage {
  if (current === null) return next;
  const cachedInputTokens = cachedInputTokensOf(current) + cachedInputTokensOf(next);
  const reportedCostUsd = (current.reportedCostUsd ?? 0) + (next.reportedCostUsd ?? 0);
  return {
    tokensIn: current.tokensIn + next.tokensIn,
    tokensOut: current.tokensOut + next.tokensOut,
    ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
    ...(reportedCostUsd > 0 ? { reportedCostUsd } : {}),
    model: next.model,
  };
}

function normalizeBudgetStatus(result: RunResult, receipt: BudgetReceipt): RunResult {
  if (receipt.exceeded.length === 0) return result;
  const scopes = receipt.exceeded.map((limit) => limit.scope).join(', ');
  return {
    ...result,
    status: 'budget_exceeded',
    summary: `${result.summary}\nBudget exceeded: ${scopes}`,
  };
}
