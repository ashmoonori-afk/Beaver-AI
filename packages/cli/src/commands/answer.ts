// `beaver answer <id> <response>` — answer a durable checkpoint.

import { Command } from 'commander';

import { answer, getCheckpoint } from '@beaver-ai/core';

import {
  createNativeLocalTtyActorHost,
  deriveLocalTtyActor,
  type LocalTtyActorHost,
} from '../internal/local-tty-actor.js';
import { color } from '../render/colors.js';
import { printerr, println, withDb } from './_shared.js';

export const ANSWER_LOCAL_TTY_REQUIRED = 'ANSWER_LOCAL_TTY_REQUIRED' as const;

export interface RunAnswerDependencies {
  readonly host?: LocalTtyActorHost;
}

export async function runAnswer(
  argv: string[],
  dependencies: RunAnswerDependencies = {},
): Promise<number> {
  const command = new Command('answer')
    .description('answer a pending checkpoint')
    .argument('<id>', 'checkpoint id')
    .argument('<response>', 'response string (kind-specific)')
    .exitOverride();
  try {
    command.parse(argv, { from: 'user' });
  } catch (error) {
    printerr(`answer: ${(error as Error).message}`);
    return 2;
  }
  const id = command.args[0];
  const response = command.args[1];
  if (!id || response === undefined) {
    printerr('answer: missing arguments');
    return 2;
  }

  return withDb((db) => {
    try {
      const checkpoint = getCheckpoint(db, id);
      if (!checkpoint) throw new Error(`answer: no such checkpoint id='${id}'`);
      if (checkpoint.runtime_schema_version === 'beaver.runtime/v1') {
        const host = dependencies.host ?? createNativeLocalTtyActorHost();
        if (!host.isTty()) {
          printerr(
            color.error(
              `answer: ${ANSWER_LOCAL_TTY_REQUIRED}: runtime checkpoint answers require an authenticated local TTY`,
            ),
          );
          return 2;
        }
        answer(db, id, response, {
          actor: deriveLocalTtyActor(host),
          generation: checkpoint.generation,
          payloadDigest: checkpoint.payload_digest,
        });
      } else {
        // Compatibility only: legacy checkpoints predate bound actor context.
        answer(db, id, response);
      }
      println(color.success(`answer: ${id} ← ${response}`));
      return 0;
    } catch (error) {
      printerr(color.error(`answer: ${(error as Error).message}`));
      return 1;
    }
  });
}
