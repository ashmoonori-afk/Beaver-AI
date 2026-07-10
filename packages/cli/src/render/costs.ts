import type { CostRow, RunRow } from '@beaver-ai/core';

export interface CostGroup {
  provider: string;
  model: string;
  calls: number;
  tokensIn: number;
  tokensOut: number;
  usd: number;
}

export interface CostSummary {
  runId: string;
  budgetUsd: number;
  spentUsd: number;
  remainingUsd: number;
  groups: CostGroup[];
}

export function summarizeCosts(run: RunRow, rows: CostRow[]): CostSummary {
  const groups = new Map<string, CostGroup>();
  for (const row of rows) {
    const key = `${row.provider}\0${row.model}`;
    const group = groups.get(key) ?? {
      provider: row.provider,
      model: row.model,
      calls: 0,
      tokensIn: 0,
      tokensOut: 0,
      usd: 0,
    };
    group.calls += 1;
    group.tokensIn += row.tokens_in;
    group.tokensOut += row.tokens_out;
    group.usd += row.usd;
    groups.set(key, group);
  }
  const spentUsd = rows.reduce((sum, row) => sum + row.usd, 0);
  return {
    runId: run.id,
    budgetUsd: run.budget_usd,
    spentUsd,
    remainingUsd: Math.max(0, run.budget_usd - spentUsd),
    groups: [...groups.values()].sort((a, b) =>
      `${a.provider}/${a.model}`.localeCompare(`${b.provider}/${b.model}`),
    ),
  };
}

export function renderCostSummary(summary: CostSummary, json = false): string {
  if (json) return JSON.stringify(summary);

  const lines = [`costs: run ${summary.runId}`];
  if (summary.groups.length === 0) {
    lines.push('  no metered provider calls');
  } else {
    lines.push('  provider / model                         calls    input   output        usd');
    for (const group of summary.groups) {
      const label = `${group.provider} / ${group.model}`.slice(0, 38).padEnd(38);
      lines.push(
        `  ${label} ${String(group.calls).padStart(5)} ${String(group.tokensIn).padStart(8)} ${String(group.tokensOut).padStart(8)} $${group.usd.toFixed(4).padStart(9)}`,
      );
    }
  }
  lines.push(
    `  total $${summary.spentUsd.toFixed(4)} / budget $${summary.budgetUsd.toFixed(2)} / remaining $${summary.remainingUsd.toFixed(4)}`,
  );
  return lines.join('\n');
}
