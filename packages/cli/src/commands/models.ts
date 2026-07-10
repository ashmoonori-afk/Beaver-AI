// `beaver models [--json]` — inspect the built-in model and prompt routing catalog.

import { Command } from 'commander';

import { createDefaultModelRegistry, createDefaultPromptPresetRegistry } from '@beaver-ai/core';

import { renderModels, summarizeModelProfiles } from '../render/models.js';
import { printerr, println } from './_shared.js';

export async function runModels(argv: string[]): Promise<number> {
  const command = new Command('models')
    .description('list registered model profiles and resolved prompt presets')
    .option('--json', 'machine-readable JSON output')
    .exitOverride();
  try {
    command.parse(argv, { from: 'user' });
  } catch (error) {
    printerr(`models: ${(error as Error).message}`);
    return 2;
  }

  const options = command.opts<{ json?: boolean }>();
  const registry = createDefaultModelRegistry();
  const rows = summarizeModelProfiles(
    registry.list(),
    registry.defaultProfileId,
    createDefaultPromptPresetRegistry(),
  );
  println(renderModels(rows, options.json ?? false));
  return 0;
}
