// `beaver logs [<run-id>] [--follow] [--json]` — stream events table.
//
// v0.1: --follow polls the events table once per second. Real LISTEN/NOTIFY
// is deferred (sqlite has no built-in notify; busy-loop polling is fine for
// a single-user CLI).

import { Command } from 'commander';

import { getRun, listEventsSince, listRunsByProject, projectIdForRoot } from '@beaver-ai/core';

import { color } from '../render/colors.js';
import { renderLogs } from '../render/logs.js';
import { printerr, println, withDb } from './_shared.js';

const PAGE_SIZE = 5_000;

export async function runLogs(argv: string[]): Promise<number> {
  const cmd = new Command('logs')
    .description('print events for a run')
    .argument('[run-id]', 'run id (defaults to the most recent)')
    .option('--follow', 'tail the event log')
    .option('--json', 'NDJSON output')
    .exitOverride();
  try {
    cmd.parse(argv, { from: 'user' });
  } catch (e) {
    printerr(`logs: ${(e as Error).message}`);
    return 2;
  }
  const opts = cmd.opts<{ follow?: boolean; json?: boolean }>();
  const explicit = cmd.args[0];

  return withDb(async (db) => {
    let runId = explicit;
    if (!runId) {
      const rows = listRunsByProject(db, projectIdForRoot(process.cwd()));
      if (rows.length === 0) {
        println(color.dim('logs: no runs in this project'));
        return 0;
      }
      runId = rows[rows.length - 1]!.id;
    }
    if (!getRun(db, runId)) {
      printerr(color.error(`logs: no such run id='${runId}'`));
      return 1;
    }
    let cursor = 0;
    while (true) {
      const events = listEventsSince(db, runId, cursor, PAGE_SIZE);
      if (events.length > 0) {
        const rendered = renderLogs(events, { json: opts.json ?? false });
        if (rendered.length > 0) println(rendered);
        cursor = events.at(-1)!.id;
      }
      if (!opts.follow) return 0;

      const run = getRun(db, runId);
      const terminal =
        run?.status === 'COMPLETED' || run?.status === 'FAILED' || run?.status === 'ABORTED';
      if (terminal && events.length < PAGE_SIZE) return 0;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  });
}
