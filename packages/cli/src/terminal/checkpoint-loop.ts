import { createInterface } from 'node:readline/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';

import {
  CheckpointKindSchema,
  answer,
  closeDb,
  getCheckpoint,
  getRun,
  openDb,
  pendingFor,
  type CheckpointKind,
  type TrustedCheckpointActor,
  type WorkflowEventEnvelope,
  withTransaction,
} from '@beaver-ai/core';

import { color } from '../render/colors.js';
import { renderCheckpoint } from '../render/checkpoint.js';
import { runEventLoop } from './run-event-loop.js';

const TERMINAL_RUN_STATES = new Set(['COMPLETED', 'FAILED', 'ABORTED']);

export interface TerminalCheckpointIo {
  write(text: string): void;
  question(prompt: string, signal: AbortSignal): Promise<string>;
  close(): void;
}

export interface CheckpointLoopOptions {
  dbPath: string;
  runId: string;
  signal: AbortSignal;
  io?: TerminalCheckpointIo;
  pollMs?: number;
  actor?: TrustedCheckpointActor;
  /** Observation-only hook. It never receives the DB or an answer function. */
  onEvent?: (event: WorkflowEventEnvelope) => void;
  onHookError?: (error: unknown, event: WorkflowEventEnvelope) => void;
}

export function normalizeCheckpointResponse(kind: CheckpointKind, input: string): string {
  const response = input.trim();
  if (response.startsWith('comment ')) {
    return `comment:${response.slice('comment '.length).trim()}`;
  }
  if (response === 'comment') return 'comment:';
  return response;
}

export function createReadlineCheckpointIo(): TerminalCheckpointIo {
  const readline = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
  });
  return {
    write(text) {
      process.stdout.write(text);
    },
    question(prompt, signal) {
      return readline.question(prompt, { signal });
    },
    close() {
      readline.close();
    },
  };
}

function waitForPoll(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      signal.removeEventListener('abort', onAbort);
      clearTimeout(timer);
      resolve();
    }
    function onAbort(): void {
      done();
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === 'AbortError') ||
    (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ABORT_ERR')
  );
}

/**
 * Watch one run's ledger and answer every human checkpoint in the same
 * terminal. The orchestrator remains the source of truth; this loop is only
 * an interactive transport over the durable SQLite checkpoint rows.
 */
export async function runCheckpointLoop(options: CheckpointLoopOptions): Promise<void> {
  const io = options.io ?? createReadlineCheckpointIo();
  const pollMs = options.pollMs ?? 100;
  const db = openDb({ path: options.dbPath });
  try {
    const run = getRun(db, options.runId);
    if (run?.runtime_schema_version === 'beaver.runtime/v1') {
      await runV1CheckpointLoop(db, options, io, pollMs);
      return;
    }

    while (!options.signal.aborted) {
      const checkpoints = pendingFor(db, options.runId);
      for (const checkpoint of checkpoints) {
        const kind = CheckpointKindSchema.parse(checkpoint.kind);
        while (!options.signal.aborted) {
          const current = getCheckpoint(db, checkpoint.id);
          if (!current || current.status !== 'pending') break;

          const run = getRun(db, options.runId);
          const elapsedMs = run ? Date.now() - new Date(run.started_at).getTime() : 0;
          io.write(
            `\n${renderCheckpoint({
              kind,
              prompt: current.prompt,
              header: {
                runId: options.runId,
                spentUsd: run?.spent_usd ?? 0,
                elapsedMs,
                context: `id ${current.id}`,
              },
            })}\n`,
          );

          let raw: string;
          try {
            raw = await io.question(color.prompt('answer> '), options.signal);
          } catch (error) {
            if (options.signal.aborted || isAbortError(error)) return;
            throw error;
          }

          try {
            answer(db, current.id, normalizeCheckpointResponse(kind, raw));
            io.write(color.success(`checkpoint: ${current.id} answered`) + '\n');
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            io.write(color.error(`checkpoint: invalid response — ${message}`) + '\n');
          }
        }
      }

      const run = getRun(db, options.runId);
      if (
        run &&
        TERMINAL_RUN_STATES.has(run.status) &&
        pendingFor(db, options.runId).length === 0
      ) {
        return;
      }
      await waitForPoll(pollMs, options.signal);
    }
  } finally {
    closeDb(db);
    io.close();
  }
}

interface ActivePrompt {
  readonly checkpointId: string;
  readonly abort: AbortController;
}

interface LinkedAbortController {
  readonly controller: AbortController;
  dispose(): void;
}

/**
 * Runtime-v1 terminal transport. One ledger follower owns the event cursor;
 * one consumer serializes readline. The public hook remains observational,
 * while checkpoint answers use the separately attested local actor context.
 */
async function runV1CheckpointLoop(
  db: ReturnType<typeof openDb>,
  options: CheckpointLoopOptions,
  io: TerminalCheckpointIo,
  pollMs: number,
): Promise<void> {
  const queued: string[] = [];
  const queuedIds = new Set<string>();
  let active: ActivePrompt | null = null;
  let terminalSeen = false;
  let wake: (() => void) | undefined;

  const notify = (): void => {
    wake?.();
    wake = undefined;
  };
  const waitForNotification = (): Promise<void> =>
    new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(done, pollMs);
      const onAbort = (): void => done();
      function done(): void {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal.removeEventListener('abort', onAbort);
        if (wake === done) wake = undefined;
        resolve();
      }
      wake = done;
      if (options.signal.aborted) done();
      else options.signal.addEventListener('abort', onAbort, { once: true });
    });
  const enqueue = (checkpointId: string): void => {
    if (queuedIds.has(checkpointId) || active?.checkpointId === checkpointId) return;
    queuedIds.add(checkpointId);
    queued.push(checkpointId);
    notify();
  };
  const remove = (checkpointId: string): void => {
    if (active?.checkpointId === checkpointId) active.abort.abort();
    if (!queuedIds.delete(checkpointId)) return;
    const index = queued.indexOf(checkpointId);
    if (index >= 0) queued.splice(index, 1);
    notify();
  };

  // Read the canonical open set and its event high-water mark in one SQLite
  // snapshot. This closes the otherwise tiny pending-read/cursor-read gap.
  const initial = withTransaction(db, () => ({
    checkpoints: pendingFor(db, options.runId),
    cursor: (
      db
        .prepare('SELECT COALESCE(MAX(id), 0) AS id FROM events WHERE run_id = ?')
        .get(options.runId) as { id: number }
    ).id,
  }));
  for (const checkpoint of initial.checkpoints) enqueue(checkpoint.id);
  const followerAbort = linkedAbortController(options.signal);
  const follower = runEventLoop({
    dbPath: options.dbPath,
    runId: options.runId,
    signal: followerAbort.controller.signal,
    fromEventId: initial.cursor,
    pollMs,
    stopOnTerminal: true,
    onEvent: (event) => {
      if (event.type === 'checkpoint.opened') enqueue(checkpointIdFromEvent(event));
      if (
        event.type === 'checkpoint.decided' ||
        event.type === 'checkpoint.expired' ||
        event.type === 'checkpoint.cancelled'
      ) {
        remove(checkpointIdFromEvent(event));
      }
      if (event.type === 'run.terminal') {
        terminalSeen = true;
        notify();
      }
      try {
        options.onEvent?.(event);
      } catch (error) {
        try {
          options.onHookError?.(error, event);
        } catch {
          // Error reporting is observational too.
        }
      }
    },
    ...(options.onHookError === undefined ? {} : { onHookError: options.onHookError }),
  });

  const actor =
    options.actor ??
    ({
      principalId: os.userInfo().username,
      authenticationMethod: 'local-tty',
      sessionId: randomUUID(),
    } satisfies TrustedCheckpointActor);

  try {
    while (!options.signal.aborted) {
      const checkpointId = queued.shift();
      if (checkpointId === undefined) {
        const run = getRun(db, options.runId);
        if (
          queued.length === 0 &&
          (terminalSeen || (run !== null && TERMINAL_RUN_STATES.has(run.status)))
        ) {
          return;
        }
        await waitForNotification();
        continue;
      }
      queuedIds.delete(checkpointId);

      while (!options.signal.aborted) {
        const current = getCheckpoint(db, checkpointId);
        if (!current || current.lifecycle_state !== 'OPEN' || current.status !== 'pending') break;
        const kind = CheckpointKindSchema.parse(current.kind);
        const run = getRun(db, options.runId);
        const elapsedMs = run ? Date.now() - new Date(run.started_at).getTime() : 0;
        io.write(
          `\n${renderCheckpoint({
            kind,
            prompt: current.prompt,
            header: {
              runId: options.runId,
              spentUsd: run?.spent_usd ?? 0,
              elapsedMs,
              context: `id ${current.id}`,
            },
          })}\n`,
        );

        const promptAbort = linkedAbortController(options.signal);
        active = { checkpointId, abort: promptAbort.controller };
        let raw: string;
        try {
          raw = await io.question(color.prompt('answer> '), promptAbort.controller.signal);
        } catch (error) {
          if (options.signal.aborted) return;
          if (isAbortError(error) || promptAbort.controller.signal.aborted) break;
          throw error;
        } finally {
          if (active?.checkpointId === checkpointId) active = null;
          promptAbort.dispose();
        }

        const latest = getCheckpoint(db, checkpointId);
        if (!latest || latest.lifecycle_state !== 'OPEN' || latest.status !== 'pending') break;
        try {
          answer(db, latest.id, normalizeCheckpointResponse(kind, raw), {
            actor,
            generation: latest.generation,
            payloadDigest: latest.payload_digest,
          });
          io.write(color.success(`checkpoint: ${latest.id} answered`) + '\n');
          break;
        } catch (error) {
          const after = getCheckpoint(db, checkpointId);
          if (!after || after.lifecycle_state !== 'OPEN' || after.status !== 'pending') break;
          const message = error instanceof Error ? error.message : String(error);
          io.write(color.error(`checkpoint: invalid response — ${message}`) + '\n');
        }
      }
    }
  } finally {
    active?.abort.abort();
    followerAbort.controller.abort();
    followerAbort.dispose();
    await follower;
  }
}

function linkedAbortController(parent: AbortSignal): LinkedAbortController {
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  if (parent.aborted) controller.abort();
  else parent.addEventListener('abort', onAbort, { once: true });
  return {
    controller,
    dispose: () => parent.removeEventListener('abort', onAbort),
  };
}

function checkpointIdFromEvent(event: WorkflowEventEnvelope): string {
  const checkpointId = event.payload['checkpointId'];
  if (typeof checkpointId !== 'string' || checkpointId.length === 0) {
    throw new Error(`checkpoint lifecycle event ${event.id} has no checkpointId`);
  }
  return checkpointId;
}
