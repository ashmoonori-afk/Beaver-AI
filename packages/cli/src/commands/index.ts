// The public terminal is intentionally small. Internal transports and legacy
// compatibility names are separate registries so neither can leak into help.

import { runAbort } from './abort.js';
import { runAnswer } from './answer.js';
import { runCheckpoints } from './checkpoints.js';
import { runCosts } from './costs.js';
import { runEval } from './eval.js';
import { runInit } from './init.js';
import { runInspect } from './inspect.js';
import { runInternalHook } from './internal-hook.js';
import { runLogs } from './logs.js';
import { runModels } from './models.js';
import { runRefine } from './refine.js';
import { runRun } from './run.js';
import { runStatus } from './status.js';
import { runWiki } from './wiki.js';

export type CommandHandler = (args: string[]) => Promise<number>;

export const PUBLIC_COMMANDS = Object.freeze({
  init: runInit,
  run: runRun,
  inspect: runInspect,
  answer: runAnswer,
  abort: runAbort,
  eval: runEval,
}) satisfies Readonly<Record<string, CommandHandler>>;

export type PublicCommandName = keyof typeof PUBLIC_COMMANDS;
export const PUBLIC_COMMAND_NAMES = Object.freeze(
  Object.keys(PUBLIC_COMMANDS) as PublicCommandName[],
);

export const INTERNAL_COMMANDS = Object.freeze({
  __hook: runInternalHook,
}) satisfies Readonly<Record<string, CommandHandler>>;

export interface CompatibilityAlias {
  readonly handler: CommandHandler;
  readonly replacement: string;
  readonly removeIn: string;
}

const resumeCompatibility: CommandHandler = async () => {
  process.stderr.write(
    'resume: RECOVERY_RUNTIME_UNAVAILABLE: use beaver run --resume once durable recovery is wired; no state was changed\n',
  );
  return 2;
};

export const COMPATIBILITY_ALIASES = Object.freeze({
  status: Object.freeze({
    handler: runStatus,
    replacement: 'inspect --latest --section summary',
    removeIn: '0.3.0',
  }),
  logs: Object.freeze({
    handler: runLogs,
    replacement: 'inspect <run-id> --section events',
    removeIn: '0.3.0',
  }),
  checkpoints: Object.freeze({
    handler: runCheckpoints,
    replacement: 'inspect <run-id> --section checkpoints',
    removeIn: '0.3.0',
  }),
  costs: Object.freeze({
    handler: runCosts,
    replacement: 'inspect <run-id> --section cost',
    removeIn: '0.3.0',
  }),
  models: Object.freeze({
    handler: runModels,
    replacement: 'inspect --models',
    removeIn: '0.3.0',
  }),
  refine: Object.freeze({
    handler: runRefine,
    replacement: 'run --file <workflow>',
    removeIn: '0.3.0',
  }),
  resume: Object.freeze({
    handler: resumeCompatibility,
    replacement: 'run --resume <run-id>',
    removeIn: '0.3.0',
  }),
  wiki: Object.freeze({
    handler: runWiki,
    replacement: 'a context-extension workflow',
    removeIn: '0.3.0',
  }),
}) satisfies Readonly<Record<string, CompatibilityAlias>>;

// Legacy programmatic exports remain during the compatibility window. bin.ts
// never uses them for help or internal dispatch.
export const COMMANDS: Readonly<Record<string, CommandHandler>> = Object.freeze({
  ...PUBLIC_COMMANDS,
  ...Object.fromEntries(
    Object.entries(COMPATIBILITY_ALIASES).map(([name, alias]) => [name, alias.handler]),
  ),
});
export const COMMAND_NAMES = Object.freeze(Object.keys(COMMANDS));
