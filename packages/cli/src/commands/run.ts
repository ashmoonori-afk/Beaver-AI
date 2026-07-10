// `beaver run "<goal>"` — start a terminal-first run.
// One-active-run rule (D11): rejects if any RUNNING/PAUSED run exists.

import { Command } from 'commander';

import { Beaver } from 'beaver-ai';
import {
  closeDb,
  listRunsByProject,
  openDb,
  projectIdForRoot,
  updateRunStatus,
  type AgentEvent,
  type ModelRouteSelector,
} from '@beaver-ai/core';

import { color } from '../render/colors.js';
import { runCheckpointLoop } from '../terminal/checkpoint-loop.js';
import { printerr, println, resolveDbPath } from './_shared.js';

const ACTIVE = new Set(['RUNNING', 'PAUSED']);

function activeRunId(rootPath: string): string | null {
  const db = openDb({ path: resolveDbPath() });
  try {
    const rows = listRunsByProject(db, projectIdForRoot(rootPath));
    return rows.find((r) => ACTIVE.has(r.status))?.id ?? null;
  } catch {
    return null;
  } finally {
    closeDb(db);
  }
}

function abortRun(runId: string): void {
  const db = openDb({ path: resolveDbPath() });
  try {
    updateRunStatus(db, runId, 'ABORTED');
  } finally {
    closeDb(db);
  }
}

function agentText(event: AgentEvent): string | null {
  if (event.type !== 'agent.message') return null;
  if (typeof event.payload !== 'object' || event.payload === null) return null;
  const text = (event.payload as { text?: unknown }).text;
  return typeof text === 'string' && text.trim().length > 0 ? text.trim() : null;
}

export async function runRun(argv: string[]): Promise<number> {
  // Variadic <goal...> so users can type unquoted multi-word goals or
  // quoted goals where the shell may have split inner quotes. We rejoin
  // the positional args with single spaces.
  const cmd = new Command('run')
    .description('start a new run')
    .argument('<goal...>', 'natural-language goal (multi-word OK)')
    .option('--replace-active', 'abort an existing active run before starting')
    .option('--provider <provider>', 'run-wide provider override (claude-code or codex)')
    .option('--model <model>', 'run-wide exact model override')
    .option('--profile <profile-id>', 'run-wide model profile override')
    .option('--auto-approve', 'run non-interactively and approve human review gates')
    .option('--auto-approve-final-review', 'auto-approve the final-review checkpoint')
    .option(
      '--approve-model-routes',
      'approve the LLM-recommended model route set non-interactively',
    )
    .option(
      '--always-accept',
      'v0.2 M2.6 — skip the PRD reviewer (every coder iteration counts as pass)',
    )
    .exitOverride();
  try {
    cmd.parse(argv, { from: 'user' });
  } catch (e) {
    printerr(`run: ${(e as Error).message}`);
    return 2;
  }
  const opts = cmd.opts<{
    autoApprove?: boolean;
    autoApproveFinalReview?: boolean;
    approveModelRoutes?: boolean;
    replaceActive?: boolean;
    alwaysAccept?: boolean;
    provider?: string;
    model?: string;
    profile?: string;
  }>();
  const goal = cmd.args.join(' ').trim();
  if (!goal) {
    printerr('run: missing <goal>');
    return 2;
  }
  const cwd = process.cwd();
  const autoApprove = opts.autoApprove === true || opts.autoApproveFinalReview === true;
  const approveModelRoutes = opts.approveModelRoutes === true;
  if (opts.provider !== undefined && opts.provider !== 'claude-code' && opts.provider !== 'codex') {
    printerr(color.error(`run: unsupported provider '${opts.provider}'`));
    return 2;
  }
  if (opts.profile !== undefined && (opts.provider !== undefined || opts.model !== undefined)) {
    printerr(color.error('run: --profile cannot be combined with --provider or --model'));
    return 2;
  }
  const route: ModelRouteSelector | undefined =
    opts.profile !== undefined
      ? { profileId: opts.profile }
      : opts.provider !== undefined
        ? {
            provider: opts.provider,
            ...(opts.model !== undefined ? { model: opts.model } : {}),
          }
        : opts.model !== undefined
          ? { model: opts.model }
          : undefined;
  println(color.dim(`run: goal = ${goal}`));
  const active = activeRunId(cwd);
  if (active) {
    if (opts.replaceActive) {
      abortRun(active);
      println(color.warn(`run: aborted previous active run ${active}`));
    } else {
      printerr(
        color.error(
          `run: run already in progress (id=${active}); use 'beaver resume ${active}' or 'beaver abort ${active}'`,
        ),
      );
      return 1;
    }
  }
  if (!process.stdin.isTTY && (!autoApprove || !approveModelRoutes)) {
    printerr(
      color.error(
        'run: non-interactive execution requires both --auto-approve and --approve-model-routes',
      ),
    );
    return 2;
  }

  const dbPath = resolveDbPath();
  const checkpointSessions: Array<{ abort: AbortController; promise: Promise<void> }> = [];
  const runAbort = new AbortController();
  let currentRunId: string | null = null;
  let interrupted = false;
  const beaver = new Beaver({
    rootPath: cwd,
    dbPath,
    autoApproveFinalReview: autoApprove,
    autoApproveModelRoutes: approveModelRoutes,
    alwaysAccept: opts.alwaysAccept === true,
    onRunCreated: ({ runId, provider }) => {
      currentRunId = runId;
      println(color.dim(`run: ${runId} · provider: ${provider}`));
      if (autoApprove && approveModelRoutes) return;
      checkpointSessions.at(-1)?.abort.abort();
      const abort = new AbortController();
      const promise = runCheckpointLoop({ dbPath, runId, signal: abort.signal });
      checkpointSessions.push({ abort, promise });
    },
    onAgentEvent: (() => {
      let lastText = '';
      return (event: AgentEvent) => {
        const text = agentText(event);
        if (!text || text === lastText) return;
        lastText = text;
        println('');
        println(color.dim('agent:'));
        println(text);
      };
    })(),
  });
  const onSigint = (): void => {
    if (interrupted) return;
    interrupted = true;
    runAbort.abort();
    checkpointSessions.at(-1)?.abort.abort();
    if (currentRunId) {
      try {
        abortRun(currentRunId);
      } catch {
        // The orchestrator may be closing the ledger concurrently; its signal
        // path still records ABORTED when the provider returns.
      }
    }
    printerr(color.warn('run: interrupt received; aborting active provider and checkpoint waits'));
  };
  process.once('SIGINT', onSigint);
  try {
    println(color.dim('run: planning and dispatching agent...'));
    if (autoApprove) {
      println(color.dim('run: human review gates will be auto-approved'));
    }
    if (approveModelRoutes) {
      println(color.dim('run: the recommended model route set will be auto-approved'));
    }
    // Follow-up runs can supply a parent id through the environment.
    const parentRunId = process.env['BEAVER_PARENT_RUN_ID'];
    const result = await beaver.run({
      goal,
      signal: runAbort.signal,
      ...(parentRunId !== undefined && parentRunId.length > 0 ? { parentRunId } : {}),
      ...(route !== undefined ? { route } : {}),
    });
    println(color.dim(`run: provider = ${result.provider}`));
    if (result.routes.length > 0) {
      const renderedRoutes = result.routes
        .map(
          (item) =>
            `${item.role}${item.taskId ? `:${item.taskId}` : ''}=${item.provider}/${item.model}`,
        )
        .join(', ');
      println(color.dim(`run: routes = ${renderedRoutes}`));
    }
    println(color.success(`run: ${result.runId} → ${result.finalState}`));
    return interrupted ? 130 : result.finalState === 'COMPLETED' ? 0 : 1;
  } catch (e) {
    printerr(color.error(`run: ${(e as Error).message}`));
    return interrupted ? 130 : 1;
  } finally {
    process.removeListener('SIGINT', onSigint);
    for (const session of checkpointSessions) session.abort.abort();
    await Promise.allSettled(checkpointSessions.map((session) => session.promise));
  }
}
