import { createInterface } from 'node:readline/promises';

import {
  CheckpointKindSchema,
  answer,
  closeDb,
  getCheckpoint,
  getRun,
  openDb,
  pendingFor,
  type CheckpointKind,
} from '@beaver-ai/core';

import { color } from '../render/colors.js';
import { renderCheckpoint } from '../render/checkpoint.js';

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
