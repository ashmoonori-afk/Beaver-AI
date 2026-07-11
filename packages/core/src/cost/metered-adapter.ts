import type { AgentEvent } from '../types/event.js';
import type {
  ProviderAdapter,
  RunOptions,
  RunResult,
  Capabilities,
  PromptDeliveryMode,
} from '../types/provider.js';
import {
  CostEstimateSchema,
  UsageSchema,
  cachedInputTokensOf,
  type CostEstimate,
  type Usage,
} from '../types/usage.js';

import { CostLedger, type CostEventListener } from './manager.js';

/** Provider decorator that records every invocation in the cost ledger. */
export class MeteredProviderAdapter implements ProviderAdapter {
  readonly name: string;
  readonly capabilities: Capabilities;
  readonly promptDeliveryMode?: PromptDeliveryMode;

  constructor(
    private readonly delegate: ProviderAdapter,
    private readonly ledger: CostLedger,
  ) {
    this.name = delegate.name;
    this.capabilities = delegate.capabilities;
    if (delegate.promptDeliveryMode !== undefined) {
      this.promptDeliveryMode = delegate.promptDeliveryMode;
    }
  }

  cost(usage: Usage): CostEstimate {
    return this.delegate.cost(usage);
  }

  async run(opts: RunOptions): Promise<RunResult> {
    const costListener: CostEventListener | undefined = opts.onEvent;
    this.ledger.verifyContext(costListener);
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
        onEvent,
      });
    } catch (runError) {
      if (streamedUsage !== null) {
        if (conflictingStreamModels) {
          throw this.ledger.accountingFailure(
            'provider failed after reporting usage for multiple models',
            runError,
            costListener,
          );
        }
        const cost = this.estimate(streamedUsage, costListener);
        this.ledger.recordUsage(this.name, streamedUsage, cost, costListener);
      }
      throw runError;
    }

    const usage = this.parseUsage(result.usage, costListener);
    const cost = this.estimate(usage, costListener);
    this.ledger.recordUsage(this.name, usage, cost, costListener);
    return result;
  }

  private parseUsage(usage: Usage, onEvent?: CostEventListener): Usage {
    const parsed = UsageSchema.safeParse(usage);
    if (!parsed.success) {
      throw this.ledger.accountingFailure(
        `provider returned invalid usage: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
        parsed.error,
        onEvent,
      );
    }
    return parsed.data;
  }

  private estimate(usage: Usage, onEvent?: CostEventListener): CostEstimate {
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
      throw this.ledger.accountingFailure(
        `provider cost lookup failed for ${this.name}/${usage.model}`,
        error,
        onEvent,
      );
    }
    const parsed = CostEstimateSchema.safeParse(raw);
    if (!parsed.success) {
      throw this.ledger.accountingFailure(
        `provider returned invalid cost: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
        parsed.error,
        onEvent,
      );
    }
    if (parsed.data.tokensIn !== usage.tokensIn || parsed.data.tokensOut !== usage.tokensOut) {
      throw this.ledger.accountingFailure(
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
  ledger: CostLedger,
): ProviderAdapter {
  return new MeteredProviderAdapter(adapter, ledger);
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
