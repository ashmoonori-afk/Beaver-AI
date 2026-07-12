import { Command } from 'commander';

import { printerr } from './_shared.js';

const SUITE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

export const EVAL_RUNTIME_UNAVAILABLE = 'EVAL_RUNTIME_UNAVAILABLE' as const;

export async function runEval(argv: string[]): Promise<number> {
  const command = new Command('eval')
    .description('start a versioned evaluation workflow')
    .argument('<suite>', 'registered evaluation suite id')
    .option('--matrix <path>', 'provider/model matrix file')
    .option('--json', 'machine-readable error output')
    .exitOverride();
  try {
    command.parse(argv, { from: 'user' });
  } catch (error) {
    printerr(`eval: ${(error as Error).message}`);
    return 2;
  }

  const suiteId = command.args[0];
  const options = command.opts<{ matrix?: string; json?: boolean }>();
  if (!suiteId || !SUITE_ID_PATTERN.test(suiteId)) {
    printerr('eval: <suite> must be a bounded machine-readable id');
    return 2;
  }
  if (options.matrix !== undefined && options.matrix.trim().length === 0) {
    printerr('eval: --matrix path must be non-empty');
    return 2;
  }

  const message = 'the headless evaluation starter is not wired yet; no evaluation was started';
  if (options.json === true) {
    printerr(
      JSON.stringify({
        schemaVersion: 'beaver.cli-error/v1',
        code: EVAL_RUNTIME_UNAVAILABLE,
        command: 'eval',
        suiteId,
        message,
      }),
    );
  } else {
    printerr(`eval: ${EVAL_RUNTIME_UNAVAILABLE}: ${message}`);
  }
  return 2;
}
