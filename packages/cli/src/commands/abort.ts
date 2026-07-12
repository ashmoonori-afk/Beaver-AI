// `beaver abort <run-id>` — request durable runtime cancellation.

import { Command } from 'commander';

import {
  canonicalJson,
  getRun,
  requestCancellation,
  sha256Id,
  type TrustedCheckpointActor,
} from '@beaver-ai/core';

import {
  createNativeLocalTtyActorHost,
  deriveLocalTtyActor,
  type LocalTtyActorHost,
} from '../internal/local-tty-actor.js';
import { color } from '../render/colors.js';
import { printerr, println, withDb } from './_shared.js';

export const ABORT_RUNTIME_UNSUPPORTED = 'ABORT_RUNTIME_UNSUPPORTED' as const;
export const ABORT_LOCAL_TTY_REQUIRED = 'ABORT_LOCAL_TTY_REQUIRED' as const;
const CLI_ABORT_REASON = 'cli.abort.requested';
const TERMINAL_RUN_STATES = new Set(['COMPLETED', 'FAILED', 'ABORTED']);

export interface AbortHost extends LocalTtyActorHost {
  now(): Date;
}

export interface RunAbortDependencies {
  readonly host?: AbortHost;
}

export async function runAbort(
  argv: string[],
  dependencies: RunAbortDependencies = {},
): Promise<number> {
  const command = new Command('abort')
    .description('request durable cancellation for a runtime run')
    .argument('<run-id>', 'run id')
    .exitOverride();
  try {
    command.parse(argv, { from: 'user' });
  } catch (error) {
    printerr(`abort: ${(error as Error).message}`);
    return 2;
  }
  const runId = command.args[0];
  if (!runId) {
    printerr('abort: missing <run-id>');
    return 2;
  }

  return withDb((db) => {
    const run = getRun(db, runId);
    if (!run) {
      printerr(color.error(`abort: no such run id='${runId}'`));
      return 1;
    }
    if (!hasCompleteRuntimeIdentity(run)) {
      printerr(
        color.error(
          `abort: ${ABORT_RUNTIME_UNSUPPORTED}: legacy or incomplete runs cannot be cancelled by the durable runtime`,
        ),
      );
      return 2;
    }
    if (TERMINAL_RUN_STATES.has(run.status)) {
      println(color.dim(`abort: ${runId} already terminal as '${run.status}'`));
      return 0;
    }

    const host = dependencies.host ?? createNativeAbortHost();
    if (!host.isTty()) {
      printerr(
        color.error(
          `abort: ${ABORT_LOCAL_TTY_REQUIRED}: runtime cancellation requires an authenticated local TTY`,
        ),
      );
      return 2;
    }

    try {
      const actor = deriveLocalTtyActor(host);
      const requestId = deriveAbortRequestId(runId, actor);
      const now = host.now();
      if (!Number.isFinite(now.getTime())) throw new Error('host clock returned an invalid time');
      const receipt = requestCancellation(db, {
        runId,
        requestId,
        actor,
        reason: CLI_ABORT_REASON,
        now: now.toISOString(),
      });
      println(
        color.warn(
          `abort: cancellation requested for ${runId} (event ${receipt.eventId}); recovery has not terminalized the run yet`,
        ),
      );
      return 3;
    } catch (error) {
      const code = runtimeErrorCode(error);
      printerr(color.error(`abort: ${code}: ${(error as Error).message}`));
      return 1;
    }
  });
}

export function deriveAbortRequestId(runId: string, actor: TrustedCheckpointActor): string {
  const digest = sha256Id(
    `beaver.cli-abort-request/v1\0${canonicalJson({
      schemaVersion: 'beaver.cli-abort-request/v1',
      command: 'abort',
      runId,
      principalId: actor.principalId,
      reasonCode: CLI_ABORT_REASON,
    })}`,
  );
  return `cli-abort:${digest.slice('sha256:'.length)}`;
}

function createNativeAbortHost(): AbortHost {
  const actorHost = createNativeLocalTtyActorHost();
  return Object.freeze({
    isTty: () => actorHost.isTty(),
    identity: () => actorHost.identity(),
    now: () => new Date(),
  });
}

function hasCompleteRuntimeIdentity(run: ReturnType<typeof getRun> & {}): boolean {
  return (
    run.runtime_schema_version === 'beaver.runtime/v1' &&
    run.execution_id !== null &&
    run.workflow_version_id !== null &&
    run.ir_hash !== null
  );
}

function runtimeErrorCode(error: unknown): string {
  if (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string' &&
    /^RECOVERY_[A-Z0-9_]+$/.test(error.code)
  ) {
    return error.code;
  }
  return 'ABORT_REQUEST_FAILED';
}
