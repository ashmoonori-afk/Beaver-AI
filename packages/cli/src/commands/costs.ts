// `beaver costs [<run-id>] [--json]` — auditable token and USD totals.

import { Command } from 'commander';

import { getRun, listCostsByRun, listRunsByProject, projectIdForRoot } from '@beaver-ai/core';

import { color } from '../render/colors.js';
import { renderCostSummary, summarizeCosts } from '../render/costs.js';
import { printerr, println, withDb } from './_shared.js';

export async function runCosts(argv: string[]): Promise<number> {
  const command = new Command('costs')
    .description('show metered token usage and USD cost for a run')
    .argument('[run-id]', 'run id (defaults to the most recent)')
    .option('--json', 'machine-readable JSON output')
    .exitOverride();
  try {
    command.parse(argv, { from: 'user' });
  } catch (error) {
    printerr(`costs: ${(error as Error).message}`);
    return 2;
  }

  const explicitRunId = command.args[0];
  const options = command.opts<{ json?: boolean }>();
  return withDb(async (db) => {
    let runId = explicitRunId;
    if (!runId) {
      const runs = listRunsByProject(db, projectIdForRoot(process.cwd()));
      if (runs.length === 0) {
        println(color.dim('costs: no runs in this project'));
        return 0;
      }
      runId = runs.at(-1)!.id;
    }

    const run = getRun(db, runId);
    if (!run) {
      printerr(color.error(`costs: no such run id='${runId}'`));
      return 1;
    }
    const summary = summarizeCosts(run, listCostsByRun(db, runId));
    println(renderCostSummary(summary, options.json ?? false));
    return 0;
  });
}
