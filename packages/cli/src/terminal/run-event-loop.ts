import {
  closeDb,
  listWorkflowEventsSince,
  openDb,
  type WorkflowEventEnvelope,
} from '@beaver-ai/core';

export interface TerminalRunEventHook {
  (event: WorkflowEventEnvelope): unknown | Promise<unknown>;
}

export interface RunEventLoopOptions {
  dbPath: string;
  runId: string;
  signal: AbortSignal;
  onEvent: TerminalRunEventHook;
  onHookError?: (error: unknown, event: WorkflowEventEnvelope) => unknown | Promise<unknown>;
  fromEventId?: number;
  pollMs?: number;
  batchSize?: number;
  stopOnTerminal?: boolean;
}

export interface RunEventLoopResult {
  lastEventId: number;
  terminalSeen: boolean;
}

/**
 * The terminal's entire lifecycle surface: pull committed typed facts in event
 * id order and invoke a hook without handing it a database or mutation API.
 * Hook failures are observational failures and never affect the ledger.
 */
export async function runEventLoop(options: RunEventLoopOptions): Promise<RunEventLoopResult> {
  let cursor = options.fromEventId ?? 0;
  if (!Number.isSafeInteger(cursor) || cursor < 0) {
    throw new Error('runEventLoop: fromEventId must be a non-negative safe integer');
  }
  const pollMs = options.pollMs ?? 100;
  const batchSize = options.batchSize ?? 256;
  if (!Number.isSafeInteger(pollMs) || pollMs < 1) {
    throw new Error('runEventLoop: pollMs must be a positive safe integer');
  }
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 5_000) {
    throw new Error('runEventLoop: batchSize must be between 1 and 5000');
  }

  let terminalSeen = false;
  const db = openDb({ path: options.dbPath });
  try {
    while (!options.signal.aborted) {
      const events = listWorkflowEventsSince(db, options.runId, cursor, batchSize);
      for (const event of events) {
        // Advance before observer delivery: a bad renderer cannot trap the
        // follower on one durable fact forever.
        cursor = event.id;
        if (event.type === 'run.terminal') terminalSeen = true;
        try {
          await options.onEvent(event);
        } catch (error) {
          try {
            await options.onHookError?.(error, event);
          } catch {
            // Error reporting is also observational.
          }
        }
      }
      if (terminalSeen && options.stopOnTerminal !== false && events.length < batchSize) break;
      if (events.length === batchSize) continue;
      await waitForPoll(pollMs, options.signal);
    }
    return { lastEventId: cursor, terminalSeen };
  } finally {
    closeDb(db);
  }
}

function waitForPoll(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    const onAbort = (): void => done();
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve();
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
