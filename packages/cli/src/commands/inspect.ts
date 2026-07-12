import { Command } from 'commander';

import {
  inspectRun,
  listRunsByProject,
  projectIdForRoot,
  type RunInspection,
} from '@beaver-ai/core';

import {
  renderInspectionHuman,
  renderInspectionJson,
  selectInspectionView,
  type InspectionSection,
} from '../render/inspection.js';
import { color } from '../render/colors.js';
import { printerr, println, withReadonlyDb } from './_shared.js';
import { runModels } from './models.js';

const INSPECTION_SECTIONS = new Set<InspectionSection>([
  'all',
  'summary',
  'routes',
  'context',
  'evidence',
  'checkpoints',
  'cost',
  'events',
]);
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,254}$/;

export interface InspectionService {
  latestRunId(): Promise<string | null>;
  inspect(runId: string): Promise<RunInspection>;
}

export function createLedgerInspectionService(): InspectionService {
  return Object.freeze({
    latestRunId: () =>
      withReadonlyDb((db) => {
        const runs = listRunsByProject(db, projectIdForRoot(process.cwd()));
        return runs.at(-1)?.id ?? null;
      }),
    inspect: (runId: string) => withReadonlyDb((db) => inspectRun(db, runId)),
  });
}

export interface RunInspectDependencies {
  readonly service?: InspectionService;
}

export async function runInspect(
  argv: string[],
  dependencies: RunInspectDependencies = {},
): Promise<number> {
  const command = new Command('inspect')
    .description('read a canonical run projection')
    .argument('[run-id]', 'run id')
    .option('--latest', 'inspect the most recent run in this project')
    .option('--models', 'inspect the built-in model and prompt catalog')
    .option(
      '--section <section>',
      'all, summary, routes, context, evidence, checkpoints, cost, events',
    )
    .option('--json', 'machine-readable canonical projection')
    .exitOverride();
  try {
    command.parse(argv, { from: 'user' });
  } catch (error) {
    printerr(`inspect: ${(error as Error).message}`);
    return 2;
  }

  const explicitRunId = command.args[0];
  const options = command.opts<{
    latest?: boolean;
    models?: boolean;
    section?: string;
    json?: boolean;
  }>();
  const resourceCount =
    Number(explicitRunId !== undefined) +
    Number(options.latest === true) +
    Number(options.models === true);
  if (resourceCount !== 1) {
    printerr('inspect: require exactly one of <run-id>, --latest, or --models');
    return 2;
  }
  if (explicitRunId !== undefined && !RUN_ID_PATTERN.test(explicitRunId)) {
    printerr('inspect: <run-id> must be a bounded machine-readable id');
    return 2;
  }
  const requestedSection = options.section ?? 'all';
  if (options.models === true) {
    if (requestedSection !== 'all') {
      printerr('inspect: --models cannot be combined with --section');
      return 2;
    }
    return runModels(options.json === true ? ['--json'] : []);
  }
  if (!INSPECTION_SECTIONS.has(requestedSection as InspectionSection)) {
    printerr(`inspect: unsupported section '${requestedSection}'`);
    return 2;
  }

  const service = dependencies.service ?? createLedgerInspectionService();
  try {
    const runId = explicitRunId ?? (await service.latestRunId());
    if (runId === null) {
      printerr(color.error('inspect: no runs in this project'));
      return 1;
    }
    const inspection = await service.inspect(runId);
    const view = selectInspectionView(inspection, requestedSection as InspectionSection);
    println(options.json === true ? renderInspectionJson(view) : renderInspectionHuman(view));
    return 0;
  } catch (error) {
    printerr(color.error(`inspect: ${(error as Error).message}`));
    return 1;
  }
}
